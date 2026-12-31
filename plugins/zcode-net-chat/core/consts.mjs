// Shared constants for the NetChat plugin.
export const PROTOCOL = 1;
export const VERSION = "0.12.3";

// The test suite shifts every port by a fixed amount so that it never binds the ports a real
// installation on this machine owns, and never announces itself to real installations on the LAN.
// A value that is not a usable shift throws: silently falling back to the real ports is exactly
// what this must prevent.
const REAL_UDP_PORT = 47921;
const REAL_HTTP_PORT = 47920;
const HTTP_PORT_SPAN = 12;
const rawShift = Number(process.env.NETCHAT_TEST_PORTS ?? 0);
const TEST_SHIFT = Number.isInteger(rawShift) && rawShift !== 0 ? rawShift : 0;
if (process.env.NETCHAT_TEST_PORTS !== undefined && TEST_SHIFT === 0) {
  throw new Error(`NETCHAT_TEST_PORTS must be a non-zero integer, got ${JSON.stringify(process.env.NETCHAT_TEST_PORTS)}`);
}
if (TEST_SHIFT) {
  const lowest = Math.min(REAL_UDP_PORT, REAL_HTTP_PORT) + TEST_SHIFT;
  const highest = Math.max(REAL_UDP_PORT, REAL_HTTP_PORT) + TEST_SHIFT + HTTP_PORT_SPAN - 1;
  if (lowest < 1024 || highest > 65535) {
    throw new Error(`NETCHAT_TEST_PORTS=${TEST_SHIFT} puts the ports outside ${lowest}..${highest}; choose a shift that keeps them within 1024..65535`);
  }
}
export const TEST_MODE = TEST_SHIFT !== 0;

// Fixed discovery port is the single-owner marker; the HTTP port may drift when occupied.
export const UDP_PORT = REAL_UDP_PORT + TEST_SHIFT;
export const HTTP_PORT = REAL_HTTP_PORT + TEST_SHIFT;
export const HTTP_PORT_ATTEMPTS = HTTP_PORT_SPAN;

export const PEER_TTL_MS = 20_000;
export const ANNOUNCE_INTERVAL_MS = 5_000;
export const GOSSIP_INTERVAL_MS = 15_000;
export const PRUNE_INTERVAL_MS = 3_000;
// How long a round trip to a peer took, for the panel to show: asked every so often, since a peer
// one has not written to lately still has a number next to it. Short, because a machine that does
// not answer in that time is one the number would mislead about.
export const MEASURE_INTERVAL_MS = 10_000;
export const MEASURE_TIMEOUT_MS = 2_000;

export const MAX_ENVELOPE_BYTES = 768 * 1024;
export const MAX_DATAGRAM_BYTES = 2048;
export const MAX_ID_CHARS = 80;
export const MAX_NAME_CHARS = 60;
export const MAX_ROLE_CHARS = 40;
export const MAX_TITLE_CHARS = 200;
export const MAX_BODY_CHARS = 60_000;
export const MAX_REPLY_CHARS = 16_000;
export const MAX_OPTION_COUNT = 12;
export const MAX_OPTION_CHARS = 100;
export const MAX_NOTE_CHARS = 4_000;
export const MAX_HINT_CHARS = 1_024;
// What a directory goes by among teammates' machines (core/netchat.mjs, setProjectName).
export const MAX_PROJECT_NAME_CHARS = 60;
export const MAX_TRANSCRIPT_MESSAGES = 2_000;
export const MAX_TRANSCRIPT_CHARS = 300_000;
export const MAX_TRANSCRIPT_TEXT_CHARS = 8_000;
export const MAX_SESSION_TITLE_CHARS = 80;
// A model as the host names it: the id is opaque here (ZCode's is "provider/model"), the label is what the sheet shows.
export const MAX_MODEL_ID_CHARS = 200;
export const MAX_MODEL_LABEL_CHARS = 120;
// How long the Feishu note that someone wrote in a task's thread may be, in characters. It is
// a pointer, not the message: what was said is read in the agent, where the thread is.
export const FEISHU_NOTE_CHARS = 100;
// How long an invitation to bind this machine's Feishu stays good, from when it was made: long
// enough to type it into another device, short enough that one left on screen is not a key.
export const FEISHU_INVITE_TTL_MS = 10 * 60_000;

export const INBOX_LIMIT = 500;
export const OUTBOX_LIMIT = 500;
export const SEEN_LIMIT = 4_000;
export const DELIVER_TIMEOUT_MS = 8_000;
export const LOCAL_TIMEOUT_MS = 120_000;
export const RATE_LIMIT_WINDOW_MS = 60_000;
export const RATE_LIMIT_MAX = 90;

// A task is the only content an agent can receive; replies, receipts and withdrawals are feedback
// on a task. A withdrawal is the sender taking the task back before it has been started.
// The three Feishu kinds are none of these: they are an interaction with the bot — a code, a
// message, a press on a card — that Feishu gave to one installation and is handed on to the one
// it is for, because the bot is shared and each goes to whichever holds a connection.
export const KINDS = ["task", "reply", "receipt", "withdraw", "feishu_claim", "feishu_route", "feishu_card"];
// How long an installation that got something from Feishu waits for another to say it is its own.
export const FEISHU_HANDON_TIMEOUT_MS = 2_500;
// Less than that for a press on a card: Feishu waits three seconds for what to show, and the
// answer has to come back and go out in that time (see FeishuBridge.answerCardAction).
export const FEISHU_CARD_HANDON_TIMEOUT_MS = 2_000;
// How often one installation may ask another whether a code is its own. A person binds by hand,
// one code at a time; an installation asking more often than that is guessing at codes.
export const FEISHU_CLAIM_RATE_MAX = 20;
// "withdrawn" is the executor's answer to a withdrawal: the task was taken back.
export const RECEIPT_STATUSES = ["accepted", "started", "declined", "failed", "done", "withdrawn"];
// What a withdrawal carries: why the sender took the task back, for the record.
export const MAX_WITHDRAW_NOTE_CHARS = 500;
export const PRIORITIES = ["normal", "high"];

// Attachments travel by reference: the file is written under the data directory on each side,
// and the envelope carries only its id, name, type and size. ATTACHMENT_TYPES is both the list
// of accepted MIME types and what each is kept as on disk; ATTACHMENT_EXTENSIONS the same the
// other way round, for a file an agent names by path (see attachmentFromPath) or one the panel
// reads from a picker (browsers often report no type for those). Documents, archives, source
// code and images: what the other side's agent can read. Executables and scripts are not taken
// — nothing over there runs them, and a file that lands on a machine unasked should not be one
// that runs when touched.
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
// A file an agent names by path does not go through the panel's base64 call, so it may be larger.
export const MAX_ATTACHMENT_PATH_BYTES = 20 * 1024 * 1024;
// One table, by extension: the extension is what a file is kept as on disk and what an agent's
// path or a panel upload is judged by. The MIME type is derived from it — browsers report none
// for many, and a file's "type" is its name's last part, not what the sender's system thought.
// Documents, archives, source code and images: what the other side's agent can read. No
// executables, no shell/batch, no server-side scripts: nothing over there runs them, and a
// file that lands on a machine unasked should not be one that runs when touched.
export const ATTACHMENT_EXTENSIONS = Object.freeze({
  // pictures
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp",
  // documents
  pdf: "application/pdf", doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text", ods: "application/vnd.oasis.opendocument.spreadsheet",
  txt: "text/plain", md: "text/markdown", markdown: "text/markdown", csv: "text/csv", json: "application/json", xml: "application/xml",
  html: "text/html", htm: "text/html", yaml: "application/yaml", yml: "application/yaml", toml: "application/toml", log: "text/plain", ini: "text/plain",
  // archives
  zip: "application/zip", "7z": "application/x-7z-compressed", rar: "application/vnd.rar", gz: "application/gzip", tgz: "application/gzip", tar: "application/x-tar",
  // source code an agent may read (no shell, batch or server-side scripts)
  py: "text/x-python", java: "text/x-java", js: "text/javascript", mjs: "text/javascript", ts: "text/typescript", jsx: "text/javascript", tsx: "text/typescript",
  c: "text/x-c", h: "text/x-c", cpp: "text/x-c++", cc: "text/x-c++", hpp: "text/x-c++", cs: "text/x-csharp", go: "text/x-go", rs: "text/rust",
  sql: "application/sql", css: "text/css", scss: "text/css", less: "text/css",
});
/** The MIME types taken, each kept as the extension named first for it above. */
export const ATTACHMENT_TYPES = Object.freeze(Object.fromEntries(Object.entries(ATTACHMENT_EXTENSIONS).map(([ext, mime]) => [mime, ext]).reverse()));
/** Extensions a picture goes by, for the panel (a thumbnail rather than a file card). */
export const IMAGE_EXTENSIONS = Object.freeze(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"]);
export const MAX_ATTACHMENT_NAME_CHARS = 120;
// How many files one message may carry. One is the usual case; a few cover "before and after".
export const MAX_ATTACHMENTS_PER_MESSAGE = 3;
// Fetching one from the other machine: a large one over a slow link takes a while, and the
// message is in the thread meanwhile (see NetChat.fetchAttachments).
export const ATTACHMENT_TIMEOUT_MS = 60_000;
