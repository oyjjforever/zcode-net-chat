import assert from "node:assert/strict";
import { test } from "node:test";
import * as C from "../plugins/zcode-net-chat/core/consts.mjs";
import { buildEnvelope, signEnvelope, teamTag, validateEnvelope, verifySignature } from "../plugins/zcode-net-chat/core/protocol.mjs";

const from = { id: "nc_alice0001", name: "alice", role: "后端" };
const to = "nc_bob000001";

function task(overrides = {}) {
  return buildEnvelope({ kind: "task", from, to, payload: { title: "接口联调", body: "请补充分页参数", priority: "normal" }, ...overrides });
}

test("a well formed task envelope validates and is byte-stable under signing", () => {
  const envelope = task({ teamKey: "team-secret" });
  assert.equal(validateEnvelope(envelope), null);
  assert.match(envelope.sig, /^[a-f0-9]{64}$/);
  assert.equal(verifySignature("team-secret", envelope), true);
  assert.equal(verifySignature("other-secret", envelope), false);
  assert.equal(verifySignature("", envelope), false);
});

test("any edit to a signed envelope breaks the signature", () => {
  const envelope = task({ teamKey: "team-secret" });
  const tampered = JSON.parse(JSON.stringify(envelope));
  tampered.payload.body = "删掉生产数据库";
  assert.equal(validateEnvelope(tampered), null, "shape is still valid");
  assert.equal(verifySignature("team-secret", tampered), false);
  const resigned = { ...tampered, sig: signEnvelope("team-secret", tampered) };
  assert.equal(verifySignature("team-secret", resigned), true, "only a holder of the key can re-sign");
});

test("unsigned envelopes carry no signature and verify as untrusted", () => {
  const envelope = task();
  assert.equal("sig" in envelope, false);
  assert.equal(validateEnvelope(envelope), null);
  assert.equal(verifySignature("team-secret", envelope), false);
});

test("malformed envelopes are rejected with a reason", () => {
  const cases = [
    [{ ...task(), v: 2 }, "unsupported protocol version: 2"],
    [{ ...task(), kind: "exec" }, "unknown kind"],
    [{ ...task(), msgId: "short" }, "invalid msgId"],
    [{ ...task(), ts: "yesterday" }, "invalid ts"],
    [{ ...task(), from: { id: "nc_bob000001", name: "x" } }, "self addressed envelope"],
    [{ ...task(), payload: { title: "   ", body: "x" } }, "invalid task.title"],
    [{ ...task(), payload: { title: "t", body: "x".repeat(C.MAX_BODY_CHARS + 1) } }, "invalid task.body"],
    [{ ...task(), payload: { title: "t", body: "b", priority: "urgent" } }, "invalid task.priority"],
    [{ ...task(), payload: { title: "t", body: "b", session: { title: "s", messages: [{ role: "system", text: "x" }] } } }, "invalid task.session"],
    [{ ...task(), payload: { title: "t", body: "b", projectName: "   " } }, "invalid task.projectName"],
    [{ ...task(), payload: { title: "t", body: "b", projectName: "p".repeat(C.MAX_PROJECT_NAME_CHARS + 1) } }, "invalid task.projectName"],
    [{ ...task(), kind: "receipt", threadId: "msg_thread00001", payload: { status: "finished" } }, "invalid receipt.status"],
    [{ ...task(), kind: "receipt", threadId: "msg_thread00001", payload: { status: "started", projectName: 7 } }, "invalid receipt.projectName"],
    [{ ...task(), kind: "reply", threadId: "msg_thread00001", payload: { text: 42 } }, "invalid reply.text"],
    [null, "envelope must be an object"],
    [[], "envelope must be an object"],
  ];
  for (const [envelope, reason] of cases) {
    const actual = validateEnvelope(envelope);
    assert.ok(actual === null ? false : actual.startsWith(reason), `"${actual}" should start with "${reason}"`);
  }
});

test("a task and a receipt may each name the project they belong to, and the name is signed with the rest", () => {
  const named = { ...task({ teamKey: "team-secret" }), payload: { ...task().payload, projectName: "cimp" } };
  assert.equal(validateEnvelope(named), null);
  assert.equal(named.payload.projectName, "cimp");
  const receipt = { ...named, kind: "receipt", threadId: "msg_thread00001", payload: { status: "started", projectName: "cimp" } };
  // Signed again for what it now is: the signature covers the payload, as it does for a task.
  receipt.sig = signEnvelope("team-secret", receipt);
  assert.equal(validateEnvelope(receipt), null);
  assert.equal(verifySignature("team-secret", receipt), true);
  const renamed = { ...named, payload: { ...named.payload, projectName: "something else" } };
  assert.equal(validateEnvelope(renamed), null, "shape is still valid");
  assert.equal(verifySignature("team-secret", renamed), false, "a name changed on the way breaks the signature");
});

test("only tasks, thread messages, receipts, withdrawals and the three Feishu hand-ons exist; the removed kinds are refused", () => {
  assert.deepEqual(C.KINDS, ["task", "reply", "receipt", "withdraw", "feishu_claim", "feishu_route", "feishu_card"]);
  // A task is the only content that can arrive on its own.
  assert.equal(validateEnvelope(task()), null);
  assert.equal(validateEnvelope({ ...task(), kind: "message", payload: { text: "hi" } }), "unknown kind: message");
  assert.equal(validateEnvelope({ ...task(), kind: "session_share", payload: { session: { title: "s", messages: [] } } }), "unknown kind: session_share");
});


test("a claim needs no thread, carries a code, an account and the message it came in, and is signed for the one it is asked of", () => {
  const claim = (overrides) => buildEnvelope({ kind: "feishu_claim", from, to, payload: { code: "ABCD23", openId: "ou_someone0001", messageId: "om_message00001" }, ...overrides });
  assert.equal(validateEnvelope(claim()), null, "no thread: a claim is not feedback on a task");
  assert.equal(validateEnvelope(claim({ payload: { code: "AB", openId: "ou_someone0001", messageId: "om_message00001" } })), "invalid feishu_claim.code", "a code is at least six characters");
  assert.equal(validateEnvelope(claim({ payload: { code: "ABCD23", openId: "not-an-open-id", messageId: "om_message00001" } })), "invalid feishu_claim.openId");
  assert.equal(validateEnvelope(claim({ payload: { code: "ABCD23", openId: "ou_someone0001", messageId: "" } })), "invalid feishu_claim.messageId");
  // What the account wrote is passed on as it came; the answering side reads the code out of it.
  assert.equal(validateEnvelope(claim({ payload: { code: "这是我的码 ABCD23 谢谢", openId: "ou_someone0001", messageId: "om_message00001" } })), null);
  // Signed like everything else, over who it is for: the signature on one addressed to A does
  // not do for the same question addressed to B.
  const forAlice = claim({ to: "nc_alice0001", teamKey: "team-secret" });
  const forBob = claim({ to: "nc_bob0000001", teamKey: "team-secret" });
  assert.equal(verifySignature("team-secret", forAlice), true);
  assert.equal(verifySignature("team-secret", { ...forAlice, to: "nc_bob0000001" }), false, "re-addressed, the signature no longer holds");
  assert.equal(verifySignature("team-secret", forBob), true);
});

test("a card press needs no thread, and carries who pressed, the message and what the element sent, as Feishu gave it", () => {
  const press = { tag: "button", value: { t: "msg_task0000001", f: "nc_alice0001", a: "execute", p: "p-demo" }, form_value: { session: "sess_old1" } };
  const card = (overrides) => buildEnvelope({ kind: "feishu_card", from, to, payload: { openId: "ou_someone0001", messageId: "om_message00001", action: press }, ...overrides });
  assert.equal(validateEnvelope(card()), null, "no thread: a press is not feedback on a task");
  // A dropdown's own callback comes with the option in place of a form's values, and a card may
  // put a string on an element: both are taken as they are.
  assert.equal(validateEnvelope(card({ payload: { openId: "ou_someone0001", messageId: "om_message00001", action: { tag: "select_static", value: { a: "project" }, option: "p-shop" } } })), null);
  assert.equal(validateEnvelope(card({ payload: { openId: "ou_someone0001", messageId: "om_message00001", action: { tag: "button", value: "ok" } } })), null);
  assert.equal(validateEnvelope(card({ payload: { openId: "not-an-open-id", messageId: "om_message00001", action: press } })), "invalid feishu_card.openId");
  assert.equal(validateEnvelope(card({ payload: { openId: "ou_someone0001", messageId: "", action: press } })), "invalid feishu_card.messageId");
  assert.equal(validateEnvelope(card({ payload: { openId: "ou_someone0001", messageId: "om_message00001" } })), "invalid feishu_card.action");
  assert.equal(validateEnvelope(card({ payload: { openId: "ou_someone0001", messageId: "om_message00001", action: "button" } })), "invalid feishu_card.action");
  assert.equal(validateEnvelope(card({ payload: { openId: "ou_someone0001", messageId: "om_message00001", action: { value: press.value } } })), "invalid feishu_card.action.tag");
  assert.equal(validateEnvelope(card({ payload: { openId: "ou_someone0001", messageId: "om_message00001", action: { tag: "button", value: 7 } } })), "invalid feishu_card.action.value");
  assert.equal(validateEnvelope(card({ payload: { openId: "ou_someone0001", messageId: "om_message00001", action: { tag: "select_static", option: 2 } } })), "invalid feishu_card.action.option");
  assert.equal(validateEnvelope(card({ payload: { openId: "ou_someone0001", messageId: "om_message00001", action: { tag: "button", form_value: [] } } })), "invalid feishu_card.action.form_value");
  const signed = card({ teamKey: "team-secret" });
  assert.equal(verifySignature("team-secret", signed), true, "signed like everything else, over who it is for");
});

test("a withdrawal belongs to a task's thread and carries nothing but an optional note", () => {
  const withdraw = (overrides) => buildEnvelope({ kind: "withdraw", from, to, payload: {}, threadId: "msg_thread00001", ...overrides });
  assert.equal(validateEnvelope(withdraw()), null, "no note is fine");
  assert.equal(validateEnvelope(withdraw({ payload: { note: "发错了" } })), null);
  assert.equal(validateEnvelope(withdraw({ payload: { note: "" } })), null, "an empty note is as good as none");
  assert.equal(validateEnvelope(withdraw({ payload: { note: "x".repeat(C.MAX_WITHDRAW_NOTE_CHARS + 1) } })), "invalid withdraw.note");
  assert.equal(validateEnvelope(withdraw({ payload: { note: 42 } })), "invalid withdraw.note");
  assert.equal(validateEnvelope(buildEnvelope({ kind: "withdraw", from, to, payload: {} })), "threadId is required", "it must name the task taken back");
  // The executor's answer is a receipt, with a new status; a refused one says so.
  const receipt = (payload) => validateEnvelope(buildEnvelope({ kind: "receipt", from, to, payload: { status: "withdrawn", ...payload }, threadId: "msg_thread00001" }));
  assert.equal(receipt({}), null);
  assert.equal(receipt({ refused: true, detail: "对方已经接手" }), null);
  assert.equal(C.RECEIPT_STATUSES.includes("withdrawn"), true);
});

test("feedback must name the task it belongs to", () => {
  const reply = (overrides) => buildEnvelope({ kind: "reply", from, to, payload: { text: "ok" }, threadId: "msg_thread00001", ...overrides });
  assert.equal(validateEnvelope(reply()), null);
  assert.equal(validateEnvelope(buildEnvelope({ kind: "reply", from, to, payload: { text: "ok" } })), "threadId is required");
  assert.equal(validateEnvelope(buildEnvelope({ kind: "receipt", from, to, payload: { status: "done" } })), "threadId is required");
  assert.equal(validateEnvelope(reply({ threadId: "bad id" })), "invalid threadId");
});

test("a question offers a short list of distinct choices; an answer names its question", () => {
  const reply = (payload) => validateEnvelope(buildEnvelope({ kind: "reply", from, to, payload: { text: "上限是多少？", ...payload }, threadId: "msg_thread00001" }));
  assert.equal(reply({ options: ["50", "100"] }), null);
  assert.equal(reply({ options: ["50"], answerOf: "msg_question001" }), null);
  assert.equal(reply({ options: [] }), "invalid reply.options", "an empty list is not a question");
  assert.equal(reply({ options: ["a", "a"] }), "invalid reply.options", "choices must differ");
  assert.equal(reply({ options: [" padded "] }), "invalid reply.options", "choices are stored trimmed");
  assert.equal(reply({ options: ["   "] }), "invalid reply.options", "a blank is not a choice");
  assert.equal(reply({ options: ["x".repeat(C.MAX_OPTION_CHARS + 1)] }), "invalid reply.options");
  assert.equal(reply({ options: Array.from({ length: C.MAX_OPTION_COUNT + 1 }, (_, i) => `o${i}`) }), "invalid reply.options");
  assert.equal(reply({ options: "yes" }), "invalid reply.options", "a single string is not a list");
  assert.equal(reply({ answerOf: 7 }), "invalid reply.answerOf");
});

test("a reply may carry files by reference, and nothing of their bytes; alone they are a message", () => {
  const png = { id: "att_0123456789abcdef", name: "error.png", mime: "image/png", size: 1234 };
  const reply = (payload) => validateEnvelope(buildEnvelope({ kind: "reply", from, to, payload: { text: "看这个报错", ...payload }, threadId: "msg_thread00001" }));
  assert.equal(reply({ attachments: [png] }), null, "a well formed reference goes through");
  assert.equal(reply({ attachments: [png, { ...png, id: "att_fedcba9876543210", name: "after.png" }] }), null, "a few at a time");
  assert.equal(reply({ attachments: [] }), "invalid reply.attachments", "an empty list is not a reference");
  assert.equal(reply({ attachments: [png, png] }), "invalid reply.attachments", "one file once");
  assert.equal(reply({ attachments: [{ ...png, id: "bad id" }] }), "invalid reply.attachments");
  // Documents, archives and source code go as files do (0.12.0); each must be named for what it is.
  const pdf = { id: "att_pdf456789abcdef01", name: "spec.pdf", mime: "application/pdf", size: 50_000 };
  const zip = { id: "att_zip456789abcdef01", name: "bundle.zip", mime: "application/zip", size: 20_000 };
  const py = { id: "att_py456789abcdef001", name: "main.py", mime: "text/x-python", size: 900 };
  assert.equal(reply({ attachments: [pdf, zip, py] }), null, "a pdf, a zip and a script of source travel");
  assert.equal(reply({ attachments: [{ ...pdf, name: "spec.exe", mime: "application/octet-stream" }] }), "invalid reply.attachments", "not executables");
  assert.equal(reply({ attachments: [{ ...pdf, name: "run.sh", mime: "text/x-sh" }] }), "invalid reply.attachments", "nor shell scripts");
  assert.equal(reply({ attachments: [{ ...pdf, mime: "image/tiff" }] }), "invalid reply.attachments", "a type the service does not keep");
  assert.equal(reply({ attachments: [{ ...pdf, name: "spec.txt" }] }), "invalid reply.attachments", "a name that says another type than the mime does");
  assert.equal(reply({ attachments: [{ ...pdf, name: "noext" }] }), "invalid reply.attachments", "a file is known by its extension");
  assert.equal(reply({ attachments: [{ ...pdf, name: "report.pdf.exe", mime: "application/x-msdownload" }] }), "invalid reply.attachments", "two extensions, the last one an executable's");
  assert.equal(reply({ attachments: [{ ...png, size: 0 }] }), "invalid reply.attachments");
  // The larger way in (an agent's path, 20 MB) is what the receiver can be asked to fetch.
  assert.equal(reply({ attachments: [{ ...zip, size: C.MAX_ATTACHMENT_BYTES + 1 }] }), null, "past the panel's limit, within the path's");
  assert.equal(reply({ attachments: [{ ...zip, size: C.MAX_ATTACHMENT_PATH_BYTES + 1 }] }), "invalid reply.attachments");
  assert.equal(reply({ attachments: Array.from({ length: C.MAX_ATTACHMENTS_PER_MESSAGE + 1 }, (_, index) => ({ ...png, id: `att_${index}23456789abcdef` })) }), "invalid reply.attachments", "not more than a few");
  assert.equal(reply({ attachments: "error.png" }), "invalid reply.attachments", "a name is not a reference");
  // With a file, the text may be left out or empty: a screenshot alone is a message. Without one, it may not.
  const bare = (payload) => validateEnvelope(buildEnvelope({ kind: "reply", from, to, payload, threadId: "msg_thread00001" }));
  assert.equal(bare({ attachments: [png] }), null, "no text at all");
  assert.equal(reply({ text: "", attachments: [png] }), null, "empty text");
  assert.equal(reply({ text: "" }), "invalid reply.text", "no text and no file is nothing");
  assert.equal(bare({ text: "", attachments: [{ ...png, mime: "image/tiff" }] }), "invalid reply.attachments", "a bad file is refused before the text is missed");
});

test("a transcript within limits is accepted and past them is not", () => {
  const messages = Array.from({ length: 10 }, (_, index) => ({ role: index % 2 ? "assistant" : "user", text: "m".repeat(C.MAX_TRANSCRIPT_TEXT_CHARS) }));
  const session = { title: "s", workspacePath: "W:\\x", messages, truncated: false };
  assert.equal(validateEnvelope(task({ payload: { title: "t", body: "b", session } })), null);
  const oversized = { ...session, messages: [...messages, { role: "user", text: "x".repeat(C.MAX_TRANSCRIPT_TEXT_CHARS + 1) }] };
  assert.equal(validateEnvelope(task({ payload: { title: "t", body: "b", session: oversized } })), "invalid task.session", "oversized single message");
  const tooManyChars = { ...session, messages: Array.from({ length: Math.ceil(C.MAX_TRANSCRIPT_CHARS / C.MAX_TRANSCRIPT_TEXT_CHARS) + 2 }, () => ({ role: "user", text: "x".repeat(C.MAX_TRANSCRIPT_TEXT_CHARS) })) };
  assert.equal(validateEnvelope(task({ payload: { title: "t", body: "b", session: tooManyChars } })), "invalid task.session", "oversized total");
  const tooMany = { ...session, messages: Array.from({ length: C.MAX_TRANSCRIPT_MESSAGES + 1 }, () => ({ role: "user", text: "x" })) };
  assert.equal(validateEnvelope(task({ payload: { title: "t", body: "b", session: tooMany } })), "invalid task.session");
});

test("team tags are short, stable fingerprints of the key", () => {
  assert.match(teamTag("team-secret"), /^[a-f0-9]{8}$/);
  assert.equal(teamTag("team-secret"), teamTag("team-secret"));
  assert.notEqual(teamTag("team-secret"), teamTag("team-secreT"));
  assert.equal(teamTag(""), null);
});
