import { createHmac, timingSafeEqual } from "node:crypto";
import * as C from "./consts.mjs";
import { canonicalJson, newId, nowIso } from "./util.mjs";

const ID_PATTERN = /^[A-Za-z0-9_.:-]{8,80}$/;
const HEX_64 = /^[a-f0-9]{64}$/;

/** Short public fingerprint of the team key, so peers can label each other without leaking the key. */
export function teamTag(teamKey) {
  if (!teamKey) return null;
  return createHmac("sha256", teamKey).update("netchat/tag/v1", "utf8").digest("hex").slice(0, 8);
}

function signingText(envelope) {
  return [
    envelope.msgId,
    envelope.ts,
    envelope.kind,
    envelope.from.id,
    envelope.from.name,
    envelope.to,
    envelope.threadId ?? "",
    canonicalJson(envelope.payload),
  ].join("\n");
}

export function signEnvelope(teamKey, envelope) {
  if (!teamKey) return undefined;
  return createHmac("sha256", teamKey).update(signingText(envelope), "utf8").digest("hex");
}

export function verifySignature(teamKey, envelope) {
  if (!teamKey || typeof envelope.sig !== "string" || !HEX_64.test(envelope.sig)) return false;
  const expected = signEnvelope(teamKey, envelope);
  return timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(envelope.sig, "utf8"));
}

export function buildEnvelope({ kind, from, to, payload, threadId = null, teamKey = "" }) {
  const envelope = {
    v: C.PROTOCOL,
    kind,
    msgId: newId("msg"),
    ts: nowIso(),
    from: { id: from.id, name: from.name, role: from.role ?? "" },
    to,
    ...(threadId ? { threadId } : {}),
    payload: JSON.parse(JSON.stringify(payload)),
  };
  const sig = signEnvelope(teamKey, envelope);
  return sig ? { ...envelope, sig } : envelope;
}

const text = (value, max, { allowEmpty = false } = {}) =>
  typeof value === "string" && value.length <= max && (allowEmpty || value.trim().length > 0);

function validTranscript(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (typeof value.title !== "string" || value.title.length > C.MAX_SESSION_TITLE_CHARS * 4) return false;
  if (!Array.isArray(value.messages) || value.messages.length > C.MAX_TRANSCRIPT_MESSAGES) return false;
  let chars = 0;
  for (const entry of value.messages) {
    if (!entry || (entry.role !== "user" && entry.role !== "assistant")) return false;
    if (typeof entry.text !== "string") return false;
    chars += entry.text.length;
    if (entry.text.length > C.MAX_TRANSCRIPT_TEXT_CHARS || chars > C.MAX_TRANSCRIPT_CHARS) return false;
  }
  return true;
}

/** Choices offered with a question: a short list of short, distinct, non-blank labels. */
function validOptions(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > C.MAX_OPTION_COUNT) return false;
  const seen = new Set();
  for (const option of value) {
    if (!text(option, C.MAX_OPTION_CHARS) || option.trim() !== option || seen.has(option)) return false;
    seen.add(option);
  }
  return true;
}

/**
 * The files a message carries, by reference: each names an attachment the sender has on disk,
 * and nothing of its bytes travels here. The receiver fetches it (see NetChat.fetchAttachment).
 */
function validAttachments(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > C.MAX_ATTACHMENTS_PER_MESSAGE) return false;
  const seen = new Set();
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    if (typeof entry.id !== "string" || !ID_PATTERN.test(entry.id) || seen.has(entry.id)) return false;
    if (!text(entry.name, C.MAX_ATTACHMENT_NAME_CHARS)) return false;
    if (typeof entry.mime !== "string" || !C.ATTACHMENT_TYPES[entry.mime]) return false;
    // The larger of the two ways in: a file an agent named by path may be 20 MB, and the
    // receiver does not know which way it came in. The name is checked too, so a sender cannot
    // name a file into being taken ("x.exe" with a picture's type).
    if (!Number.isInteger(entry.size) || entry.size < 1 || entry.size > C.MAX_ATTACHMENT_PATH_BYTES) return false;
    if (typeof entry.name !== "string" || !/\.[A-Za-z0-9]{1,8}$/.test(entry.name)) return false;
    if (C.ATTACHMENT_EXTENSIONS[entry.name.split(".").at(-1).toLowerCase()] !== entry.mime) return false;
    seen.add(entry.id);
  }
  return true;
}

/**
 * Kinds that name no thread: a task, which is what a thread is about, and the three that are not
 * feedback on any task — a claim asks whether an invitation code is this machine's, a route
 * hands on a Feishu message for an account bound here, a card hands on a press on a card sent
 * from here.
 */
const THREADLESS_KINDS = new Set(["task", "feishu_claim", "feishu_route", "feishu_card"]);
const object = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Strict shape check of an inbound envelope. Returns the reason when rejected. */
export function validateEnvelope(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "envelope must be an object";
  if (input.v !== C.PROTOCOL) return `unsupported protocol version: ${String(input.v)}`;
  if (!C.KINDS.includes(input.kind)) return `unknown kind: ${String(input.kind)}`;
  if (typeof input.msgId !== "string" || !ID_PATTERN.test(input.msgId)) return "invalid msgId";
  if (typeof input.ts !== "string" || input.ts.length > 40 || Number.isNaN(Date.parse(input.ts))) return "invalid ts";
  if (typeof input.to !== "string" || !ID_PATTERN.test(input.to)) return "invalid to";
  if (input.threadId !== undefined && (typeof input.threadId !== "string" || !ID_PATTERN.test(input.threadId))) {
    return "invalid threadId";
  }
  // Feedback on a task only exists inside that task's thread. A claim is not feedback on
  // anything: it is one installation asking the others whether a Feishu invitation code is theirs.
  if (!THREADLESS_KINDS.has(input.kind) && input.threadId === undefined) return "threadId is required";
  if (input.sig !== undefined && (typeof input.sig !== "string" || !HEX_64.test(input.sig))) return "invalid sig";
  const from = input.from;
  if (!from || typeof from !== "object") return "invalid from";
  if (typeof from.id !== "string" || !ID_PATTERN.test(from.id)) return "invalid from.id";
  if (!text(from.name, C.MAX_NAME_CHARS)) return "invalid from.name";
  if (from.role !== undefined && !text(from.role, C.MAX_ROLE_CHARS, { allowEmpty: true })) return "invalid from.role";
  if (from.id === input.to) return "self addressed envelope";

  const payload = input.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return "invalid payload";
  if (input.kind === "task") {
    if (!text(payload.title, C.MAX_TITLE_CHARS)) return "invalid task.title";
    if (!text(payload.body, C.MAX_BODY_CHARS)) return "invalid task.body";
    if (payload.workspaceHint !== undefined && !text(payload.workspaceHint, C.MAX_HINT_CHARS)) return "invalid task.workspaceHint";
    if (payload.priority !== undefined && !C.PRIORITIES.includes(payload.priority)) return "invalid task.priority";
    if (payload.session != null && !validTranscript(payload.session)) return "invalid task.session";
    if (payload.projectName !== undefined && !text(payload.projectName, C.MAX_PROJECT_NAME_CHARS)) return "invalid task.projectName";
  } else if (input.kind === "reply") {
    // A question may offer choices; an answer names the question it answers. A message may carry
    // files by reference — and may then say nothing, or leave the text out: a screenshot alone
    // is a message. Otherwise the text is what the message is.
    if (payload.attachments !== undefined && !validAttachments(payload.attachments)) return "invalid reply.attachments";
    if (payload.attachments?.length) {
      if (payload.text !== undefined && (typeof payload.text !== "string" || payload.text.length > C.MAX_REPLY_CHARS)) return "invalid reply.text";
    } else if (!text(payload.text, C.MAX_REPLY_CHARS)) return "invalid reply.text";
    if (payload.options !== undefined && !validOptions(payload.options)) return "invalid reply.options";
    if (payload.answerOf !== undefined && !text(payload.answerOf, 80)) return "invalid reply.answerOf";
  } else if (input.kind === "receipt") {
    if (!C.RECEIPT_STATUSES.includes(payload.status)) return "invalid receipt.status";
    if (payload.sessionId !== undefined && !text(payload.sessionId, 200)) return "invalid receipt.sessionId";
    if (payload.sessionTitle !== undefined && !text(payload.sessionTitle, 400, { allowEmpty: true })) return "invalid receipt.sessionTitle";
    if (payload.detail !== undefined && !text(payload.detail, C.MAX_NOTE_CHARS, { allowEmpty: true })) return "invalid receipt.detail";
    // The name of the project a task was done in, as its executor confirmed it (see execute).
    if (payload.projectName !== undefined && !text(payload.projectName, C.MAX_PROJECT_NAME_CHARS)) return "invalid receipt.projectName";
  } else if (input.kind === "withdraw") {
    // The sender takes a task back: only the task's own thread, and nothing but an optional note.
    if (payload.note !== undefined && !text(payload.note, C.MAX_WITHDRAW_NOTE_CHARS, { allowEmpty: true })) return "invalid withdraw.note";
  } else if (input.kind === "feishu_claim") {
    // Which machine made this invitation code: it goes to every installation, and the one whose
    // code it is binds the account and answers Feishu itself. What the account wrote is passed
    // on as it came (the answering side reads a code out of it as loosely as a pasted one), so
    // only that it is short and not empty is checked here.
    if (!text(payload.code, 200) || payload.code.length < 6) return "invalid feishu_claim.code";
    if (!/^ou_[A-Za-z0-9_]+$/.test(String(payload.openId ?? ""))) return "invalid feishu_claim.openId";
    if (!/^om_[A-Za-z0-9_]+$/.test(String(payload.messageId ?? ""))) return "invalid feishu_claim.messageId";
  } else if (input.kind === "feishu_route") {
    // A Feishu message of an account bound on another installation, handed on to it. The text
    // is what the account wrote, and the id of the message and of the one it replies to are what
    // the answer is matched by there.
    if (typeof payload.text !== "string" || payload.text.length > C.MAX_REPLY_CHARS) return "invalid feishu_route.text";
    if (!/^ou_[A-Za-z0-9_]+$/.test(String(payload.openId ?? ""))) return "invalid feishu_route.openId";
    if (!/^om_[A-Za-z0-9_]+$/.test(String(payload.messageId ?? ""))) return "invalid feishu_route.messageId";
    if (payload.parentId !== undefined && payload.parentId !== null && !/^om_[A-Za-z0-9_]+$/.test(String(payload.parentId))) return "invalid feishu_route.parentId";
  } else if (input.kind === "feishu_card") {
    // A press on a card, handed on to the installation that sent the card (see
    // NetChat.feishuHandPress): who pressed, which message the card is, and what the element
    // sent — as Feishu gave it, so that it is dealt with there exactly as if Feishu had given
    // that installation the press.
    if (!/^ou_[A-Za-z0-9_]+$/.test(String(payload.openId ?? ""))) return "invalid feishu_card.openId";
    if (!/^om_[A-Za-z0-9_]+$/.test(String(payload.messageId ?? ""))) return "invalid feishu_card.messageId";
    const action = payload.action;
    if (!object(action)) return "invalid feishu_card.action";
    if (typeof action.tag !== "string" || !action.tag) return "invalid feishu_card.action.tag";
    // What the card put on the element: an object on these cards, a string on others.
    if (action.value !== undefined && !(typeof action.value === "string" || object(action.value))) return "invalid feishu_card.action.value";
    if (action.option !== undefined && typeof action.option !== "string") return "invalid feishu_card.action.option";
    if (action.form_value !== undefined && !object(action.form_value)) return "invalid feishu_card.action.form_value";
  }
  for (const key of Object.keys(payload)) {
    if (JSON.stringify(payload[key]) === undefined) return `payload.${key} is not JSON serializable`;
  }
  return null;
}

export function envelopeBytes(envelope) {
  return Buffer.byteLength(JSON.stringify(envelope), "utf8");
}
