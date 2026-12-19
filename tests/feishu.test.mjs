import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as C from "../plugins/zcode-net-chat/core/consts.mjs";
import { createOps } from "../plugins/zcode-net-chat/core/ops.mjs";
import { NetChat } from "../plugins/zcode-net-chat/core/netchat.mjs";
import { FEISHU_FILE, FeishuBridge, optionByText, parseContent } from "../plugins/zcode-net-chat/core/feishu.mjs";
import { FragmentCache, ackFor, decodeFrame, encodeFrame, pingFrame } from "../plugins/zcode-net-chat/core/feishu-frame.mjs";
import { fakeFeishu, messageEvent, pressCard } from "./helpers/fake-feishu.mjs";
import { requireTestMode } from "./helpers/env.mjs";

// Refuses to run unless NETCHAT_TEST_PORTS has moved the suite off the real installation.
requireTestMode();

// The Feishu side is reached over two transports, both replaced here (tests/helpers/fake-feishu.mjs):
// HTTPS calls go to a scripted fetch, the long connection to an in-process socket that is fed real
// protobuf frames. Nothing in this file opens a connection to Feishu.
const ZHANG = "ou_zhangsan001";
const LI = "ou_lisi0000001";
const quiet = { info() {}, warn() {}, error: (message) => console.error(message) };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const messages = (fake) => fake.sent.filter((entry) => entry.kind === "message");
const acks = (fake) => fake.sockets.flatMap((socket) => socket.out).map(decodeFrame).filter((frame) => frame.method === 1 && frame.headerMap.biz_rt !== undefined);

/** A host that can start sessions, so a task can be executed and fed. */
function fakeHost() {
  const calls = [];
  let next = 1;
  return {
    label: "test",
    calls,
    listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "p-demo", sourceServerId: "local" }, title: "demo" }] }),
    createSession: async ({ prompt, title }) => {
      calls.push(["createSession", { prompt, title }]);
      return { creation: "created", session: { sessionId: `sess_${next++}` } };
    },
    renameSession: async () => {},
    openSession: async () => ({ status: "opened" }),
    sendToSession: async ({ sessionId, prompt }) => {
      calls.push(["sendToSession", { sessionId, prompt }]);
      return { admission: "accepted", delivery: "queued" };
    },
    notify: async () => {},
  };
}

/**
 * fakeHost() as a host that can also say which sessions exist, so a task could be put in one of
 * them: three projects, and three sessions — two the host says the project of, one it does not.
 * Asked for a project's sessions, it answers with that project's alone; asked for none, with all.
 */
function fakeHostWithSessions() {
  const host = fakeHost();
  const known = [
    { sessionId: "sess_old1", title: "排查登录跳转", status: "idle", running: false, target: { sessionId: "sess_old1", project: { kind: "app", projectId: "p-demo" } } },
    { sessionId: "sess_busy", title: "正在改导出", status: "running", running: true, target: { sessionId: "sess_busy", project: { kind: "app", projectId: "p-shop" } } },
    { sessionId: "sess_other", title: "别的项目里的", status: "idle", running: false },
  ];
  host.listProjects = async () => ({
    projects: [
      { project: { kind: "app", projectId: "p-demo", sourceServerId: "local" }, title: "demo" },
      { project: { kind: "app", projectId: "p-shop", sourceServerId: "local" }, title: "shop" },
      { project: { kind: "app", projectId: "p-empty", sourceServerId: "local" }, title: "empty" },
    ],
  });
  host.listSessions = async ({ project }) => {
    host.calls.push(["listSessions", project?.projectId ?? null]);
    return { sessions: project?.projectId ? known.filter((entry) => entry.target?.project?.projectId === project.projectId) : known };
  };
  return host;
}

/** One service with the bridge on the fake transports; events are pushed through `deliver`. */
async function rig(t, { configure = true, host = fakeHost(), logger = quiet } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "netchat-test-feishu-"));
  const chat = new NetChat({ dir, logger, host });
  chat.ops = createOps(chat);
  await chat.init();
  // Listening, not started: a peer's replies have to reach this service over HTTP, but the fixed
  // discovery port belongs to whichever test holds it; discovery is injected by hand instead.
  await chat.listenTcp();
  const fake = fakeFeishu();
  await chat.startFeishu({ transport: { fetchImpl: fake.fetchImpl, connect: fake.connect } });
  t.after(async () => {
    await chat.stopFeishu();
    await chat.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  if (configure) await chat.feishuConfigure({ appId: fake.appId, appSecret: fake.appSecret });
  /** Waits until `predicate` holds, so no test sleeps on a guess. */
  const until = async (predicate, what) => {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return;
      await sleep(50);
    }
    assert.fail(`timed out waiting for ${what}`);
  };
  return { chat, dir, fake, until };
}

// ---- the wire format ------------------------------------------------------------------------------

test("a frame encodes and decodes with every field intact, and unknown fields are skipped", () => {
  const payload = Buffer.from("hello", "utf8");
  const bytes = encodeFrame({ SeqID: 5, LogID: 6, service: 33554678, method: 1, headers: [{ key: "type", value: "event" }, { key: "sum", value: "2" }], payload });
  const frame = decodeFrame(bytes);
  assert.deepEqual([frame.SeqID, frame.LogID, frame.service, frame.method], [5, 6, 33554678, 1]);
  assert.deepEqual(frame.headers, [{ key: "type", value: "event" }, { key: "sum", value: "2" }]);
  assert.equal(frame.payload.toString("utf8"), "hello");
  assert.equal(frame.headerMap.type, "event");
  // A field the decoder does not know (here: payloadEncoding, field 6) must not break the rest.
  const withUnknown = Buffer.concat([bytes.subarray(0, 4), Buffer.from([0x32, 0x02, 0x75, 0x38]), bytes.subarray(4)]);
  const decoded = decodeFrame(withUnknown);
  assert.equal(decoded.payload.toString("utf8"), "hello");
  assert.equal(decoded.service, 33554678);
});

test("ping frames are control frames with only a type header; acks mirror the event frame with a code", () => {
  const ping = decodeFrame(pingFrame(33554678));
  assert.equal(ping.method, 0);
  assert.equal(ping.service, 33554678);
  assert.deepEqual(ping.headers, [{ key: "type", value: "ping" }]);
  const event = decodeFrame(encodeFrame({ SeqID: 9, LogID: 10, service: 33554678, method: 1, headers: [{ key: "type", value: "event" }, { key: "message_id", value: "m1" }], payload: Buffer.from("{}") }));
  const ack = decodeFrame(ackFor(event, 200));
  assert.deepEqual([ack.SeqID, ack.LogID, ack.service, ack.method], [9, 10, 33554678, 1]);
  assert.equal(ack.headerMap.biz_rt, "0");
  assert.deepEqual(JSON.parse(ack.payload.toString("utf8")), { code: 200 });
});

test("fragmented events are reassembled in order; malformed metadata and stale fragments are rejected", () => {
  const cache = new FragmentCache();
  assert.equal(cache.merge({ messageId: "a", sum: 2, seq: 1, data: Buffer.from("bc") }), null);
  assert.equal(cache.merge({ messageId: "a", sum: 2, seq: 0, data: Buffer.from("a") }).toString(), "abc");
  assert.throws(() => cache.merge({ messageId: "b", sum: 0, seq: 0, data: Buffer.alloc(0) }), /invalid fragment/);
  assert.throws(() => cache.merge({ messageId: "b", sum: 2, seq: 2, data: Buffer.alloc(0) }), /invalid fragment/);
  cache.merge({ messageId: "c", sum: 2, seq: 0, data: Buffer.from("x") });
  assert.throws(() => cache.merge({ messageId: "c", sum: 3, seq: 1, data: Buffer.from("y") }), /sum changed/);
  cache.merge({ messageId: "d", sum: 2, seq: 0, data: Buffer.from("x") });
  cache.parts.get("d").at -= 10 * 60_000;
  cache.prune();
  assert.equal(cache.parts.has("d"), false);
});

test("parseContent reads the raw event JSON for text, post, file, image and sticker", () => {
  assert.deepEqual(parseContent("text", '{"text":"  hello "}'), { text: "hello", resources: [] });
  assert.equal(parseContent("post", JSON.stringify({ title: "标题", content: [[{ tag: "text", text: "第一段" }], [{ tag: "text", text: "第二段" }, { tag: "at", user_id: "ou_1" }]] })).text, "标题\n第一段\n第二段@ou_1");
  assert.deepEqual(parseContent("file", '{"file_key":"file_v3_abc","file_name":"需求.pdf"}'), { text: "", resources: [{ key: "file_v3_abc", type: "file", name: "需求.pdf" }] });
  assert.deepEqual(parseContent("image", '{"image_key":"img_v3_xy"}'), { text: "", resources: [{ key: "img_v3_xy", type: "image", name: "" }] });
  assert.deepEqual(parseContent("sticker", '{"file_key":"img_v3_sticker"}'), { text: "", resources: [{ key: "img_v3_sticker", type: "image", name: "" }] });
  // Not JSON at all: kept as text; nothing to download.
  assert.deepEqual(parseContent("text", "plain"), { text: "plain", resources: [] });
});

test("optionByText accepts the option's own text or its number, nothing else", () => {
  const options = ["短信", "邮箱验证"];
  assert.equal(optionByText("2", options), "邮箱验证");
  assert.equal(optionByText("邮箱验证", options), "邮箱验证");
  assert.equal(optionByText(" 邮箱验证 ", options), "邮箱验证");
  assert.equal(optionByText("3", options), null);
  assert.equal(optionByText("电话", options), null);
  assert.equal(optionByText("", options), null);
  assert.equal(optionByText("1", []), null);
});

// ---- connecting -----------------------------------------------------------------------------------

test("a fresh installation is connected with the app this build ships; cleared credentials report why and open nothing; wrong ones stop it, not loop", async (t) => {
  // No feishu.json in the rig's directory: the shipped app is what connects, without anyone
  // having typed credentials. (The fake transports stand in for Feishu, so nothing is reached.)
  const { chat, fake } = await rig(t, { configure: false });
  assert.equal(chat.feishu.book.configured, true, "configured from the shipped app");
  assert.equal(chat.feishu.book.data.appId, "cli_ab87a01065f89c1e");
  const status = (await chat.ops.call("net_chat_feishu")).structuredContent.status;
  assert.equal(status.configured, true);
  assert.equal(status.hasSecret, true, "the secret is reported as present, never shown");
  assert.ok(!JSON.stringify(status).includes("Uj4v"), "the secret itself is in no answer");

  // Cleared on purpose: empty strings saved mean "no app", and the bridge is stopped and says so.
  await chat.feishuConfigure({ appId: "", appSecret: "" });
  assert.equal(chat.feishuBook().configured, false, "empty strings saved stay empty: the default is not forced back on");
  const cleared = (await chat.ops.call("net_chat_feishu")).structuredContent.status;
  assert.equal(cleared.configured, false);
  assert.equal(cleared.hasSecret, false);
  assert.notEqual(cleared.state, "listening");
  assert.equal(chat.feishu, null, "nothing is left connecting");
  const before = fake.sockets.length;

  await chat.feishuConfigure({ appId: "cli_0123456789abcdef", appSecret: "wrong" });
  await sleep(100);
  assert.equal(chat.feishu.state, "unconfigured", "a rejected credential is not retried");
  assert.match(chat.feishu.lastError, /App ID 或 App Secret 不对/);
  assert.equal(fake.sockets.length, before, "nothing opened for wrong credentials");
});

test("configure connects: tenant token, ws endpoint, socket opened, and a ping goes out", async (t) => {
  // Start from cleared credentials so that connecting is configure's doing, not the default's.
  const { chat, fake } = await rig(t, { configure: false });
  await chat.feishuConfigure({ appId: "", appSecret: "" });
  fake.calls.length = 0;
  fake.sockets.length = 0;
  await chat.feishuConfigure({ appId: fake.appId, appSecret: fake.appSecret });
  await sleep(100);
  assert.equal(chat.feishu.state, "listening");
  assert.equal(fake.sockets.length, 1);
  assert.match(fake.sockets[0].url, /service_id=33554678/);
  await sleep(50);
  const ping = fake.sockets[0].out.map(decodeFrame).find((frame) => frame.headerMap.type === "ping");
  assert.ok(ping, "a ping is sent as soon as the socket opens");
  assert.equal(ping.service, 33554678);
  assert.deepEqual(fake.calls.map((call) => call.path).slice(0, 2), ["/open-apis/auth/v3/tenant_access_token/internal", "/callback/ws/endpoint"]);
  assert.ok(fake.calls.slice(0, 2).every((call) => call.body?.AppID === fake.appId || call.body?.app_id === fake.appId), "with the configured app, not the shipped one");
  // The token is fetched once and reused for sends.
  await chat.feishuSend(ZHANG, { text: "x" });
  assert.equal(fake.calls.filter((call) => call.path.includes("tenant_access_token")).length, 1);
});

test("the credentials live in feishu.json and the secret is never reported back", async (t) => {
  const { chat, dir } = await rig(t);
  const stored = JSON.parse(readFileSync(join(dir, "feishu.json"), "utf8"));
  assert.equal(stored.appId, "cli_0123456789abcdef");
  assert.equal(stored.appSecret, "secret-secret-secret");
  const status = (await chat.ops.call("net_chat_feishu")).structuredContent.status;
  assert.equal(status.appId, "cli_0123456789abcdef");
  assert.equal(status.hasSecret, true);
  assert.ok(!JSON.stringify(status).includes("secret-secret"), "the secret must not be in any status");
});

// ---- binding by pairing code, and reminders --------------------------------------------------------
//
// The owner writes to the bot from their own Feishu, gets a pairing code, and types it into the
// panel. With "notify Feishu" on, a question that waits on a choice in a task this machine sent is
// announced in the chat; the answer is given in the panel. Feishu never carries the answer.

/** A second service playing the other side: it receives the task and asks in its thread. */
async function makePeer(t, name = "张三-前端", host = { label: "peer" }) {
  const dir = mkdtempSync(join(tmpdir(), "netchat-test-feishu-peer-"));
  const peer = new NetChat({ dir, logger: quiet, host });
  peer.ops = createOps(peer);
  await peer.init();
  await peer.listenTcp();
  await peer.updateIdentity({ name, role: "前端" });
  t.after(async () => {
    await peer.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  return peer;
}

/** Discovery by hand, as the socket would have it: each side is told the other exists. */
function link(chat, peer) {
  chat.onDatagram(Buffer.from(JSON.stringify(peer.hello())), { address: "127.0.0.1" });
  peer.onDatagram(Buffer.from(JSON.stringify(chat.hello())), { address: "127.0.0.1" });
}

/** The chat as Feishu shows it: text only, newest last. */
const feishuTexts = (fake) => messages(fake).map((entry) => entry.content.text ?? "");
/** The cards sent so far, parsed: `content` of every `interactive` message is the card's JSON. */
const cards = (fake) => messages(fake).filter((entry) => entry.msg_type === "interactive").map((entry) => entry.content);
/** The cards a message now carries — sent, or replaced in place (see FeishuBridge.updateCard) — newest last. */
const cardsOfMessage = (fake, messageId) => fake.sent.filter((entry) => entry.message_id === messageId).map((entry) => entry.content);
/** Every element among these, those inside forms and columns included. */
const nested = (elements) =>
  elements.flatMap(function walk(element) {
    return [element, ...(element.elements ?? []).flatMap(walk), ...(element.columns ?? []).flatMap((column) => (column.elements ?? []).flatMap(walk))];
  });
/** Every element of a card, those inside its form and columns included. */
const elementsOf = (card) => nested(card?.body?.elements ?? []);
/** A card's dropdown inside its form, by the name its value comes back under. */
const dropdown = (card, name) => elementsOf(card).find((element) => element.tag === "select_static" && element.name === name);
/** A task card's project dropdown, which stands outside the form (see NetChat.taskCard). */
const projectDropdown = (card) => elementsOf(card).find((element) => element.tag === "select_static" && element.behaviors?.[0]?.value?.a === "project");
const buttonsOf = (card) => elementsOf(card).filter((element) => element.tag === "button");
/** The value a card's button sends when pressed, as Feishu hands it back: what names the task, the act and what the act is for. */
const buttonValue = (card, act) => buttonsOf(card).find((button) => button.behaviors?.[0]?.value?.a === act)?.behaviors[0].value;
/** The value of "a new session" in a task card's session dropdown (see NetChat.taskCard). */
const NEW_SESSION = "__new__";
/**
 * The card a press was answered with, as Feishu shows it. On the wire the card is wrapped,
 * `card: { type: "raw", data }`: the card's JSON in its place is a response body Feishu refuses
 * — 200672 on the user's screen — while the press had already taken effect (seen on "decline").
 */
const shownCard = (response) => {
  assert.equal(response?.card?.type, "raw", "the card comes in Feishu's wrapping");
  return response.card.data;
};
/** The code as the bot writes it: a line of its own, the six characters and nothing else. */
const CODE_LINE = /^([A-Z2-9]{6})$/m;

/** Reads the pairing code off the bot's last message, as a copy of its code line would hold it. */
const codeFrom = (fake) => feishuTexts(fake).at(-1)?.match(CODE_LINE)?.[1] ?? null;

/**
 * Binds a Feishu account to the machine the way the owner does: an invitation code is made in
 * the panel, and the account sends it to the bot. Returns the code that was sent.
 */
async function bindByInvitation(r, openId, name = "") {
  const { code } = await r.chat.feishuInvite();
  const before = messages(r.fake).length;
  r.fake.deliver(messageEvent({ openId, text: name ? `${code} ${name}` : code }));
  await r.until(() => Boolean(r.chat.feishuBook().bound(openId)), `${openId} bound`);
  await r.until(() => messages(r.fake).length > before, "the bot's confirmation");
  return code;
}

test("binding is by invitation: a code made here, sent to the bot from the account to be bound", async (t) => {
  const { chat, fake, until } = await rig(t);
  // Nothing is said to a stranger who merely writes: a machine with nobody bound and no
  // invitation out tells them where the code comes from, and gives none.
  fake.deliver(messageEvent({ openId: ZHANG, text: "你好" }));
  await until(() => messages(fake).length === 1, "the way in is pointed out");
  const said = feishuTexts(fake).at(-1);
  assert.match(said, /生成邀请码/, "they are told to make an invitation code in the panel");
  assert.ok(!CODE_LINE.test(said), "and no code is given here: one given here could only name this machine");
  assert.equal(chat.feishuBook().waiting(ZHANG), null, "nobody is put on a pending list");
  assert.equal(chat.feishuBook().bound(ZHANG), null);

  // The owner makes an invitation and sends its code from their own account.
  const { code, expiresInMs } = await chat.feishuInvite();
  assert.match(code, /^[A-Z2-9]{6}$/, "six characters without the confusing ones");
  assert.doesNotMatch(code, /[8526VIO01]/, "no character that is read as another one");
  assert.ok(expiresInMs > 9 * 60_000 && expiresInMs <= C.FEISHU_INVITE_TTL_MS, "good for about ten minutes");
  // Asked again before it is used, the same code: the owner may come back to the panel for it.
  assert.equal((await chat.feishuInvite()).code, code, "the same invitation while it lives");
  assert.equal(chat.feishuStatus().invitation?.code, code, "the panel's status carries it");

  const before = messages(fake).length;
  // Copied off a phone, the code may come with text around it.
  fake.deliver(messageEvent({ openId: ZHANG, text: `这是我的码 ${code} 谢谢` }));
  await until(() => messages(fake).length === before + 1, "the bot confirms");
  assert.equal(chat.feishuBook().bound(ZHANG)?.name, ZHANG, "bound, the open_id standing in for a name");
  assert.match(feishuTexts(fake).at(-1), /已绑定到「[^」]+」/, "and says which machine it is bound to");
  assert.equal(chat.settings.feishuNotify, true, "reminders are turned on with the binding");
  assert.equal(chat.feishuStatus().invitation, null, "the invitation is used up");
  assert.equal(chat.feishuBook().waiting(ZHANG), null, "nothing was ever pending");

  // The code does not work twice: it was an invitation for one binding.
  const used = before + 1;
  fake.deliver(messageEvent({ openId: LI, text: code }));
  await sleep(300);
  assert.equal(chat.feishuBook().bound(LI), null, "a used code binds nobody else");
  assert.equal(messages(fake).length, used, "and nothing is said: this machine has its owner");
});

test("a group message is ignored, and so is one from a bot or from another event type", async (t) => {
  const { chat, fake } = await rig(t);
  fake.deliver(messageEvent({ chatType: "group" }));
  fake.deliver(messageEvent({ senderType: "bot" }));
  fake.deliver({ ...messageEvent(), event_type: "im.message.message_read_v1" });
  await sleep(200);
  assert.equal(messages(fake).length, 0);
  assert.equal(chat.feishuBook().data.pending.length, 0);
});

test("the old way in still works for a code the bot once gave: the right one binds, a wrong one is refused, and so does the open_id path", async (t) => {
  const { chat, fake } = await rig(t);
  // Before 0.4.2 the bot itself gave a code to anyone who wrote to it. Nobody is given one now
  // (see the invitation test), but someone who got one then is still on the pending list.
  const { entry } = await chat.feishuBook().notePending(ZHANG, "");
  const code = entry.code;
  await assert.rejects(chat.ops.call("net_chat_feishu_bind", { code: "ZZZZZZ" }), (error) => {
    assert.equal(error.code, "code_not_found", "a code that names nobody has its own error code");
    return true;
  });
  assert.equal(chat.feishuBook().waiting(ZHANG)?.code, code, "a wrong code does not consume the pending entry");
  const bound = await chat.ops.call("net_chat_feishu_bind", { code, name: "张三（后端）" });
  assert.match(bound.content[0].text, /已绑定飞书用户 张三（后端）/);
  assert.equal(chat.feishuBook().bound(ZHANG)?.name, "张三（后端）");
  assert.equal(chat.feishuBook().waiting(ZHANG), null);
  assert.equal(chat.feishuBook().bound(ZHANG).agentId, undefined, "a binding names nobody but its user");
  await assert.rejects(chat.ops.call("net_chat_feishu_bind", { code }), (error) => error.code === "code_not_found", "a code is used once");

  // A pending entry binds by open_id too, without a code.
  await chat.feishuUnbind(ZHANG);
  await chat.feishuBook().notePending(LI, "");
  await chat.ops.call("net_chat_feishu_bind", { openId: LI });
  assert.equal(chat.feishuBook().bound(LI)?.name, LI, "no name given: the open_id stands in until one is");

  // A book from before 0.3.5 bound users to an agent; the agent is forgotten, the user kept.
  const file = join(chat.dir, FEISHU_FILE);
  const stored = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...stored, bindings: [{ openId: ZHANG, name: "张三", agentId: "nc_x", boundAt: "2026-01-01T00:00:00.000Z" }, { openId: "ou_old000000001", name: "旧", boundAt: null }] }));
  const { FeishuBook } = await import("../plugins/zcode-net-chat/core/feishu.mjs");
  const book = new FeishuBook(chat.dir).load();
  assert.deepEqual(book.data.bindings, [{ openId: ZHANG, name: "张三", boundAt: "2026-01-01T00:00:00.000Z" }]);
  assert.equal(book.dropped, 1, "a pre-0.3.4 binding (no boundAt) is dropped");
});

test("binding turns the reminders on, unless the agent is answering questions itself", async (t) => {
  const r = await rig(t);
  const { chat } = r;
  assert.equal(chat.settings.feishuNotify, false, "reminders start off");
  await bindByInvitation(r, ZHANG);
  assert.equal(chat.settings.feishuNotify, true, "on with the binding made through the bot");
  const stored = JSON.parse(readFileSync(join(chat.dir, "settings.json"), "utf8"));
  assert.equal(stored.feishuNotify, true, "saved, not just in memory");
  // And the same from the panel's own binding of a pending entry.
  await chat.updateSettings({ feishuNotify: false });
  await chat.feishuUnbind(ZHANG);
  await chat.feishuBook().notePending(ZHANG, "");
  const bound = await chat.ops.call("net_chat_feishu_bind", { openId: ZHANG, name: "张三" });
  assert.equal(chat.settings.feishuNotify, true, "on with that binding too");
  assert.equal(bound.structuredContent.binding.feishuNotify, true, "and the answer says so");
  assert.match(bound.content[0].text, /提醒会发到他的飞书/);

  // With the agent answering questions by itself, reminders stay off: the two exclude each other,
  // and that setting was chosen on purpose.
  const other = await rig(t);
  await other.chat.updateSettings({ autoAnswer: "on" });
  await bindByInvitation(other, ZHANG);
  assert.equal(other.chat.settings.feishuNotify, false, "not turned on under auto-answer");
  assert.equal(other.chat.feishuBook().bound(ZHANG)?.name, ZHANG, "the binding itself is done all the same");

  // Reminders turned off after one binding go on again with the next: a binding is each time a
  // request for them, whoever is being bound. Someone who wants them off turns them off after.
  await chat.updateSettings({ feishuNotify: false });
  await chat.feishuUnbind(ZHANG);
  await bindByInvitation(r, LI);
  assert.equal(chat.settings.feishuNotify, true, "on again with the next binding");
});

/** A task sent to the peer, as the panel would send it; the peer then asks a question with choices. */
async function askFromPeer(chat, peer, { options = ["短信", "邮箱"], text = "验证码上限是多少？" } = {}) {
  const { item } = await chat.send("task", peer.identity.id, { title: "把登录页的验证码改成 6 位", body: "短信和邮箱两条通道都要改。", priority: "normal" });
  await sleep(300);
  const received = peer.inbox.find((entry) => entry.id === item.id);
  await peer.respond(received.id, "reply", { text, options });
  return { item };
}

/** Binds 张三 and turns reminders on, so questions reach Feishu and answers come back. `peerHost` is the other side's host: one that can start sessions, when a task is to be begun there. */
async function boundWithNotify(t, { host = fakeHost(), peerHost = { label: "peer" }, logger = quiet } = {}) {
  const r = await rig(t, { host, logger });
  const peer = await makePeer(t, "张三-前端", peerHost);
  link(r.chat, peer);
  await bindByInvitation(r, ZHANG, "张三");
  await r.chat.feishuBook().update((data) => {
    const entry = data.bindings.find((item) => item.openId === ZHANG);
    if (entry) entry.name = "张三";
  });
  await r.chat.updateSettings({ feishuNotify: true });
  return { ...r, peer };
}

test("with notify off nothing goes to Feishu; with it on, a question waiting on a choice is announced, numbered, with the reminder's id kept", async (t) => {
  const { chat, fake, until, peer } = await boundWithNotify(t);
  await chat.updateSettings({ feishuNotify: false });
  const before = messages(fake).length;
  await askFromPeer(chat, peer);
  await until(() => chat.outbox.find((entry) => entry.kind === "task")?.thread?.some((entry) => entry.options?.length), "the question here");
  assert.equal(messages(fake).length, before, "notify off: Feishu is not told");

  await chat.updateSettings({ feishuNotify: true });
  const { item } = await askFromPeer(chat, peer, { text: "空列表时 CSV 要带表头吗？", options: ["带表头", "空文件"] });
  // The reminder is a card (see NetChat.questionCard): the question and one button per choice.
  await until(() => cards(fake).some((card) => /空列表时 CSV 要带表头吗？/.test(card.body.elements[0].content)), "the reminder");
  const card = cards(fake).at(-1);
  assert.equal(card.header.title.content, "❓ 等你选择");
  assert.match(card.header.subtitle.content, /把登录页的验证码改成 6 位/, "the task it is about");
  const buttons = card.body.elements.filter((element) => element.tag === "button");
  const question = chat.outbox.find((entry) => entry.id === item.id).thread.find((entry) => entry.options?.length);
  assert.deepEqual(buttons.map((button) => button.text.content), ["带表头", "空文件"], "the choices, one button each");
  assert.deepEqual(buttons.map((button) => button.behaviors[0].value.o), [0, 1], "each says which option it is");
  assert.ok(buttons.every((button) => button.behaviors[0].value.t === item.id && button.behaviors[0].value.a === "answer" && button.behaviors[0].value.q === question.id), "and which task, which question, and that it is an answer (see onFeishuCard)");
  assert.ok(question.feishuMessageId, "the reminder's message id is kept on the question, for a reply to name it");
  assert.equal(messages(fake).at(-1).message_id, question.feishuMessageId, "and it is the id Feishu gave that message");
  // A reply to it by number still answers (see feishuAnswer): the card is the quick way, not the only one.
  const answer = async () => {
    fake.deliver(messageEvent({ openId: ZHANG, text: "2", parentId: question.feishuMessageId }));
    for (let i = 0; i < 40 && !question.answer; i += 1) await sleep(50);
    return question.answer?.text;
  };
  assert.equal(await answer(), "空文件", "replying with the number answers");
});

test("work that finished is told on Feishu: done or failed, with all the session said, once per task", async (t) => {
  // The result is sent whole. It used to be cut to 100 characters, and what the session reported
  // — the thing the person was waiting to read — was the part that gave.
  const { chat, fake, until, peer } = await boundWithNotify(t);
  const sendTask = async (title) => {
    const { item } = await chat.send("task", peer.identity.id, { title, body: "b", priority: "normal" });
    await sleep(300);
    return { item, received: peer.inbox.find((entry) => entry.id === item.id) };
  };

  // Done, with a short result: the notice names who and what, then the result.
  const first = await sendTask("给订单表加索引");
  await peer.respond(first.received.id, "done", { text: "orders 表加了 created_at 索引，补了迁移脚本。" });
  await until(() => chat.outbox.find((entry) => entry.id === first.item.id)?.feishuDoneMessageId, "the done notice sent");
  const doneText = feishuTexts(fake).at(-1);
  assert.match(doneText, /^✅ 张三-前端 已完成「给订单表加索引」\n结果：orders 表加了 created_at 索引，补了迁移脚本。$/, "who, what, and the result, nothing else");
  const done = chat.outbox.find((entry) => entry.id === first.item.id);
  assert.equal(messages(fake).at(-1).message_id, done.feishuDoneMessageId, "the notice's message id is kept on the task");

  // A long result goes out whole, well past the old hundred characters; the first line stays.
  const longResult = "改了 Login.vue、sms.ts、email.ts、countdown.ts 四个文件，补了六个用例，跑通了全部单测，还顺手把旧的 4 位校验删掉了。".repeat(3);
  const second = await sendTask("把登录页的验证码改成 6 位并且支持邮箱通道的重新发送以及倒计时");
  await peer.respond(second.received.id, "done", { text: longResult });
  await until(() => chat.outbox.find((entry) => entry.id === second.item.id)?.feishuDoneMessageId, "the second notice sent");
  const longText = feishuTexts(fake).at(-1);
  assert.ok(longText.length > 100, `a long result is not cut: ${longText.length} characters`);
  assert.ok(longText.endsWith(`结果：${longResult}`), "the result is there in full, to its last character");
  assert.ok(!longText.includes("…"), "and nothing is elided");

  // Failed, with why.
  const third = await sendTask("修导出空列表的 500");
  await peer.respond(third.received.id, "failed", { text: "没有可用的测试库，跑不了。" });
  await until(() => chat.outbox.find((entry) => entry.id === third.item.id)?.feishuDoneMessageId, "the failed notice sent");
  const failedText = feishuTexts(fake).at(-1);
  assert.match(failedText, /^❌ 张三-前端 未能完成「修导出空列表的 500」\n原因：没有可用的测试库，跑不了。$/);

  // A decline is not a finish: nothing is sent for it.
  const before = messages(fake).length;
  const fourth = await sendTask("不做的任务");
  await peer.respond(fourth.received.id, "decline", { text: "没空" });
  await sleep(300);
  assert.equal(messages(fake).length, before, "a decline is not announced on Feishu");

  // Announced once per task: a second finish receipt for it is not sent again.
  const fifth = await sendTask("再来一个");
  await peer.respond(fifth.received.id, "done", { text: "好了" });
  await until(() => chat.outbox.find((entry) => entry.id === fifth.item.id)?.feishuDoneMessageId, "the fifth notice sent");
  const count = messages(fake).length;
  await peer.send("receipt", chat.identity.id, { status: "done", detail: "再说一遍" }, { threadId: fifth.item.id });
  await sleep(300);
  assert.equal(messages(fake).length, count, "a second finish receipt for the same task is not announced again");

  // With reminders off, nothing is told.
  await chat.updateSettings({ feishuNotify: false });
  const sixth = await sendTask("关掉提醒后的任务");
  await peer.respond(sixth.received.id, "done", { text: "好了" });
  await sleep(300);
  assert.equal(messages(fake).length, count, "notify off: Feishu is not told of finishes either");

  // A reply to the notice is not an answer: even with a question open, it settles nothing.
  await chat.updateSettings({ feishuNotify: true });
  const { item } = await askFromPeer(chat, peer, { text: "要不要带表头？", options: ["带", "不带"] });
  await until(() => chat.openSentQuestions().length === 1 && chat.openSentQuestions()[0].question.feishuMessageId, "the question reminder");
  const question = chat.openSentQuestions()[0].question;
  const said = messages(fake).length;
  fake.deliver(messageEvent({ openId: ZHANG, text: "好的", parentId: done.feishuDoneMessageId }));
  await sleep(300);
  assert.equal(question.answer, undefined, "a reply to the finish notice answers no question");
  assert.equal(messages(fake).length, said, "and nothing is said back");
});

test("work the other party has begun is told on Feishu, once per task: for a task sent from the panel it is the first word about it there, and the rest is said under it", async (t) => {
  // The start of work sent from here was told to the host alone, as a system notification. On
  // Feishu the task was silent until a question, a note or the finish — and as a task sent from
  // the panel had no first message, there was nothing yet for those to be grouped under
  // (owner's request: tell it).
  const peerHost = fakeHostWithSessions();
  // A session says where it works; from that the project's name is confirmed, and carried back
  // on the start receipt (see execute).
  let opened = 0;
  peerHost.createSession = async () => ({ creation: "created", session: { sessionId: `sess_new_${++opened}`, workspacePath: "W:\\shop-api" } });
  const { chat, fake, until, peer } = await boundWithNotify(t, { peerHost });
  const said = () => messages(fake);
  const taskOf = (sent) => chat.outbox.find((entry) => entry.id === sent.id);
  const sendTask = async (title) => {
    const { item } = await chat.send("task", peer.identity.id, { title, body: "b", priority: "normal" });
    await sleep(300);
    return peer.inbox.find((entry) => entry.id === item.id);
  };

  // Begun in a project, in a session the task opened for itself: who began what, and the project.
  // The session is not named: it is called after the task, as the first line says.
  const first = await sendTask("给订单表加索引");
  await peer.respond(first.id, "execute", { project: { projectId: "p-shop" }, projectName: "shop-api", open: false });
  await until(() => taskOf(first)?.feishuStartedMessageId, "the start notice sent");
  const start = said().at(-1);
  assert.equal(start.content.text, "▶ 张三-前端 开始执行「给订单表加索引」\n所属项目：shop-api");
  assert.equal(start.reply_to, undefined, "nothing was said about the task before: the notice is its first message");
  assert.equal(fake.calls.at(-1).path, "/open-apis/im/v1/messages", "so it goes into the chat, not as a reply");
  assert.equal(taskOf(first).feishuStartedMessageId, start.message_id, "the notice's message id is kept on the task");
  assert.deepEqual(taskOf(first).feishuAnchors, { [ZHANG]: start.message_id }, "as what the rest are replies to");
  assert.equal(taskOf(first).status, "running", "and the task reads as begun");

  // Everything said about the task afterwards is a reply to it: a question, a note, the finish.
  await peer.respond(first.id, "reply", { text: "加在 created_at 上？", options: ["是", "否"] });
  await until(() => taskOf(first).thread.some((entry) => entry.feishuMessageId), "the question's card");
  assert.equal(said().at(-1).reply_to, start.message_id, "the question's card is under the start notice");
  await peer.respond(first.id, "reply", { text: "补充：迁移脚本也写上。" });
  await until(() => taskOf(first).thread.some((entry) => entry.feishuNoteMessageId), "the note said");
  assert.equal(said().at(-1).reply_to, start.message_id, "so is the note");
  await peer.respond(first.id, "done", { text: "加好了。" });
  await until(() => taskOf(first).feishuDoneMessageId, "the finish notice");
  assert.equal(said().at(-1).reply_to, start.message_id, "and the finish");
  assert.match(said().at(-1).content.text, /^✅ 张三-前端 已完成「给订单表加索引」/);

  // Begun in a session that was there before, in a project nobody named: the session is named,
  // and there is no project to name.
  const second = await sendTask("修导出空列表的 500");
  await peer.respond(second.id, "execute", { sessionId: "sess_old1", project: { projectId: "p-demo" }, open: false });
  await until(() => taskOf(second)?.feishuStartedMessageId, "the second notice sent");
  assert.equal(said().at(-1).content.text, "▶ 张三-前端 开始执行「修导出空列表的 500」\n会话：排查登录跳转");

  // Taken on but not begun, or declined: neither is announced. The start is what is told.
  const before = said().length;
  const third = await sendTask("先放着的");
  await peer.respond(third.id, "accept", { text: "稍后做" });
  const fourth = await sendTask("不做的");
  await peer.respond(fourth.id, "decline", { text: "没空" });
  await sleep(300);
  assert.equal(said().length, before, "neither a task taken on nor one declined is announced");

  // Announced once per task: a second start receipt for it is not sent again.
  await peer.send("receipt", chat.identity.id, { status: "started", sessionId: "sess_new_1", sessionTitle: "[NetChat] 给订单表加索引" }, { threadId: first.id });
  await sleep(300);
  assert.equal(said().length, before, "a second start receipt for the same task is not announced again");

  // With reminders off, nothing is told: the work is begun all the same.
  await chat.updateSettings({ feishuNotify: false });
  const fifth = await sendTask("关掉提醒后的任务");
  await peer.respond(fifth.id, "execute", { project: { projectId: "p-shop" }, open: false });
  await until(() => taskOf(fifth)?.status === "running", "begun all the same");
  await sleep(300);
  assert.equal(said().length, before, "notify off: Feishu is not told of a start either");
  assert.equal(taskOf(fifth).feishuStartedMessageId, undefined, "and nothing is kept as sent");
});

test("a reply to the start notice is about that task, as a reply to anything said about it is: it answers a question of that task's, never one open in another", async (t) => {
  // Asked before it was begun: the start notice is a reply to the question's card, not the task's
  // first message — so it is only known to be about the task by the id kept on it (see feishuSaidAbout).
  const peerHost = fakeHostWithSessions();
  peerHost.createSession = async () => ({ creation: "created", session: { sessionId: "sess_new_1", workspacePath: "W:\\shop-api" } });
  const { chat, fake, until, peer } = await boundWithNotify(t, { peerHost });
  const said = () => messages(fake);
  const taskOf = (sent) => chat.outbox.find((entry) => entry.id === sent.id);
  const questionOf = (sent) => taskOf(sent).thread.find((entry) => entry.options?.length);
  const sendTask = async (title) => {
    const { item } = await chat.send("task", peer.identity.id, { title, body: "b", priority: "normal" });
    await sleep(300);
    return peer.inbox.find((entry) => entry.id === item.id);
  };
  const begun = (sent) => peer.respond(sent.id, "execute", { project: { projectId: "p-shop" }, open: false });

  const a = await sendTask("先问再做的");
  const b = await sendTask("另一个提问的");
  await peer.respond(a.id, "reply", { text: "改哪一端？", options: ["前端", "后端"] });
  await peer.respond(b.id, "reply", { text: "要不要带表头？", options: ["带", "不带"] });
  await until(() => [a, b].every((sent) => taskOf(sent).thread.some((entry) => entry.feishuMessageId)), "both questions' cards");
  const firstSaid = questionOf(a).feishuMessageId;
  await begun(a);
  await until(() => taskOf(a)?.feishuStartedMessageId, "the start notice");
  assert.equal(said().at(-1).reply_to, firstSaid, "a reply to the task's first message, not a first message itself");
  const start = taskOf(a).feishuStartedMessageId;
  assert.notEqual(start, firstSaid);

  // A question open in each task: a reply to the start notice answers its own task's.
  fake.deliver(messageEvent({ openId: ZHANG, text: "前端", parentId: start }));
  await until(() => questionOf(a).answer?.text === "前端", "the first task's question answered from a reply to the start notice");
  assert.equal(questionOf(b).answer, undefined, "and not the other task's");

  // The same again, with nothing waiting in that task and one question open in the other: nothing
  // is settled on the strength of it, and the owner is told why.
  const saidBefore = feishuTexts(fake).length;
  fake.deliver(messageEvent({ openId: ZHANG, text: "带", parentId: start }));
  await until(() => feishuTexts(fake).length > saidBefore, "told");
  assert.equal(feishuTexts(fake).at(-1), "「先问再做的」没有等你选择的提问。要给对方带话，请到 NetChat 面板里的任务详情里发。");
  assert.equal(questionOf(b).answer, undefined, "the other task's question is still open");
});

test("with reminders on for Feishu the host is told nothing — each event goes to Feishu alone — and with them off the host is told again", async (t) => {
  // The owner asked for one place, not two: with 通知飞书 on, the same events were still shown as
  // ZCode's own notifications.
  const { chat, fake, until, peer } = await boundWithNotify(t);
  const shown = [];
  chat.host.notify = async (input) => (shown.push(input), { shown: true });
  const said = () => messages(fake).length;
  const sent = (anItem) => chat.outbox.find((entry) => entry.id === anItem.id);

  // Work sent from here, from question to finish: said on Feishu, not to the host.
  const { item } = await askFromPeer(chat, peer);
  await until(() => chat.openSentQuestions()[0]?.question.feishuMessageId, "the question's card");
  await peer.respond(item.id, "reply", { text: "补充：只改导出接口。" });
  await until(() => sent(item).thread.some((entry) => entry.feishuNoteMessageId), "the note said");
  await peer.respond(item.id, "done", { text: "改好了。" });
  await until(() => sent(item)?.feishuDoneMessageId, "the finish notice");
  // A task that arrives and will not start by itself: its card on Feishu, nothing to the host.
  const arrived = await peer.send("task", chat.identity.id, { title: "起不来的", body: "x", priority: "normal" });
  await until(() => chat.inbox.find((entry) => entry.id === arrived.item.id)?.feishuArrivedMessageId, "the task's card");
  // A receipt Feishu does not carry, a decline: the host is not told of it either while Feishu is.
  const declined = await chat.send("task", peer.identity.id, { title: "被拒绝的", body: "b", priority: "normal" });
  await sleep(300);
  await peer.respond(declined.item.id, "decline", { text: "没空" });
  await sleep(400);
  assert.equal(shown.length, 0, "the host is told nothing while Feishu is");
  assert.ok(said() >= 4, "while Feishu was told of each of them");

  // Reminders off: Feishu is told nothing, and the host is told as before.
  await chat.updateSettings({ feishuNotify: false });
  const before = said();
  const again = await peer.send("task", chat.identity.id, { title: "关掉提醒后收到的", body: "x", priority: "normal" });
  await until(() => chat.inbox.some((entry) => entry.id === again.item.id), "the task here");
  await until(() => shown.length === 1, "the host told");
  assert.equal(shown[0].title, "张三-前端 发来任务");
  assert.equal(said(), before, "and Feishu nothing");
});

test("the finish notice keeps its first line short and sends the result whole, as one paragraph", () => {
  // Only the name and the title are cut, so the first line stays a line; the result is not.
  const task = (over) => ({ status: "done", to: { name: "名".repeat(60) }, payload: { title: "题".repeat(200) }, receipts: [{ status: "done", detail: "长".repeat(500) }], ...over });
  const notice = NetChat.doneNotice(task({}));
  assert.match(notice, /^✅ 名{20} 已完成「题{40}」\n结果：长{500}$/, "the whole of the result, nothing elided");
  const bare = NetChat.doneNotice(task({ receipts: [] }));
  assert.equal(bare, "✅ " + "名".repeat(20) + " 已完成「" + "题".repeat(40) + "」", "nothing to report: the first line alone");
  // A result with line breaks is one paragraph: the breaks would run into the labels around them.
  const multiline = NetChat.doneNotice(task({ receipts: [{ status: "done", detail: "第一行\n第二行\n第三行" }] }));
  assert.equal(multiline.split("\n").length, 2, "one line for the task, one for the result");
  assert.ok(multiline.endsWith("结果：第一行 第二行 第三行"), "and nothing of it lost");
});

test("the start notice says who began what, and where as far as the start receipt said; only the name and the title are cut", () => {
  const task = (over) => ({ status: "running", to: { name: "名".repeat(60) }, payload: { title: "题".repeat(200) }, ...over });
  const head = `▶ ${"名".repeat(20)} 开始执行「${"题".repeat(40)}」`;
  // Nothing came back about where it runs: the first line alone.
  assert.equal(NetChat.startedNotice(task({})), head);
  // A project the side doing it named, and the session the task opened for itself — called after
  // the task (see execute): the project is named, the session is not.
  assert.equal(NetChat.startedNotice(task({ projectName: "shop-api", sessionTitle: `[NetChat] ${"题".repeat(70)}` })), `${head}\n所属项目：shop-api`);
  // A session that was there before is named, on a line of its own, with the project or without.
  assert.equal(NetChat.startedNotice(task({ sessionTitle: "排查登录跳转" })), `${head}\n会话：排查登录跳转`);
  assert.equal(NetChat.startedNotice(task({ projectName: "shop-api", sessionTitle: "排查登录跳转" })), `${head}\n所属项目：shop-api\n会话：排查登录跳转`);
  // A task with no title: the session is named, whatever it is called.
  assert.equal(NetChat.startedNotice(task({ payload: {}, sessionTitle: "[NetChat] " })), `▶ ${"名".repeat(20)} 开始执行「」\n会话：[NetChat]`);
});

test("an answer is a reply to the reminder: it names the question even when several tasks have one open, and it reaches the agent", async (t) => {
  const { chat, fake, until, peer } = await boundWithNotify(t);
  const first = await askFromPeer(chat, peer, { text: "第一个任务的提问？", options: ["甲", "乙"] });
  await until(() => chat.openSentQuestions().length === 1 && chat.openSentQuestions()[0].question.feishuMessageId, "the first reminder");
  const second = await askFromPeer(chat, peer, { text: "第二个任务的提问？", options: ["丙", "丁"] });
  await until(() => chat.openSentQuestions().length === 2 && chat.openSentQuestions().every(({ question }) => question.feishuMessageId), "the second reminder");
  assert.equal(chat.openSentQuestions().length, 2, "two tasks, two open questions");

  // A reply to the second reminder answers the second task's question, not the first.
  const secondQuestion = chat.outbox.find((entry) => entry.id === second.item.id).thread.find((entry) => entry.options?.length);
  const firstQuestion = chat.outbox.find((entry) => entry.id === first.item.id).thread.find((entry) => entry.options?.length);
  const before = messages(fake).length;
  fake.deliver(messageEvent({ openId: ZHANG, text: "1", parentId: secondQuestion.feishuMessageId }));
  await until(() => secondQuestion.answer, "the answer filed");
  assert.equal(secondQuestion.answer.text, "丙");
  assert.equal(firstQuestion.answer, undefined, "the other task's question is untouched");
  await until(() => peer.inbox.find((entry) => entry.id === second.item.id)?.thread?.some((entry) => entry.answerOf === secondQuestion.id), "the answer at the agent");
  await until(() => feishuTexts(fake).some((text) => /已记录：丙/.test(text)), "the acknowledgement");
  assert.ok(feishuTexts(fake).slice(before).every((text) => /已记录：丙/.test(text)), "nothing else was said");

  // With one question left open, a bare message is enough: it can only mean that one.
  fake.deliver(messageEvent({ openId: ZHANG, text: "乙" }));
  await until(() => firstQuestion.answer, "the bare answer filed");
  assert.equal(firstQuestion.answer.text, "乙");
  assert.equal(peer.inbox.find((entry) => entry.id === first.item.id).thread.find((entry) => entry.id === firstQuestion.id)?.answer?.text, "乙", "and it reached the agent");
});

test("a bare message while several questions are open gets the list back and answers nothing; a reply to an answered reminder is refused", async (t) => {
  const { chat, fake, until, peer } = await boundWithNotify(t);
  await askFromPeer(chat, peer, { text: "第一个？", options: ["甲", "乙"] });
  await until(() => chat.openSentQuestions().length === 1 && chat.openSentQuestions()[0].question.feishuMessageId, "the first reminder");
  await askFromPeer(chat, peer, { text: "第二个？", options: ["丙", "丁"] });
  await until(() => chat.openSentQuestions().length === 2, "the second reminder");
  const before = messages(fake).length;
  fake.deliver(messageEvent({ openId: ZHANG, text: "1" }));
  await until(() => messages(fake).length > before, "the clarification");
  const clarify = feishuTexts(fake).at(-1);
  assert.match(clarify, /现在有 2 个提问等你选择/);
  assert.match(clarify, /第一个？/);
  assert.match(clarify, /第二个？/);
  assert.match(clarify, /回复/, "told to reply to the one they mean");
  assert.ok(chat.openSentQuestions().every(({ question }) => !question.answer), "nothing was answered by guessing");

  // Answer one of them, then reply to that same reminder again: refused, not applied elsewhere.
  const [{ question }] = chat.openSentQuestions();
  fake.deliver(messageEvent({ openId: ZHANG, text: "甲", parentId: question.feishuMessageId }));
  await until(() => question.answer, "the answer");
  const afterAnswer = messages(fake).length;
  fake.deliver(messageEvent({ openId: ZHANG, text: "乙", parentId: question.feishuMessageId }));
  await until(() => messages(fake).length > afterAnswer, "the refusal");
  assert.match(feishuTexts(fake).at(-1), /已经答过了/);
  assert.equal(question.answer.text, "甲", "the first answer stands");
  assert.equal(chat.openSentQuestions().length, 1, "and the other question is still open");

  // With reminders off, Feishu is not a way in at all.
  await chat.updateSettings({ feishuNotify: false });
  const [{ question: open }] = chat.openSentQuestions();
  const count = messages(fake).length;
  fake.deliver(messageEvent({ openId: ZHANG, text: "丙", parentId: open.feishuMessageId }));
  await until(() => messages(fake).length > count, "told it is off");
  assert.match(feishuTexts(fake).at(-1), /没有开“通知飞书”/);
  assert.equal(open.answer, undefined);
});

test("with nothing open, a message from the bound user is told so; a file is not fetched", async (t) => {
  const { chat, fake, until } = await boundWithNotify(t);
  const before = messages(fake).length;
  fake.deliver(messageEvent({ openId: ZHANG, text: "1" }));
  await until(() => messages(fake).length > before, "the reply");
  assert.match(feishuTexts(fake).at(-1), /没有等你选择的提问/);
  const files = messages(fake).length;
  fake.deliver(messageEvent({ openId: ZHANG, type: "file", content: JSON.stringify({ file_key: "file_v3_x1", file_name: "需求说明.pdf" }) }));
  await sleep(300);
  assert.equal(messages(fake).length, files, "a file with no text is not an answer and is not answered");
  assert.ok(!fake.sent.some((entry) => entry.kind === "download"), "and it is not fetched");
});

test("an event delivered in fragments is reassembled", async (t) => {
  const { chat, fake, until } = await rig(t);
  const { code } = await chat.feishuInvite();
  // Long enough to come in several fragments, with the code inside.
  fake.deliver(messageEvent({ openId: ZHANG, text: `${"x".repeat(900)} ${code}` }), { fragments: 3 });
  await until(() => Boolean(chat.feishuBook().bound(ZHANG)), "bound from the reassembled message");
  assert.equal(acks(fake).length, 1, "one ack for the whole event, not per fragment");
});

// ---- tools ----------------------------------------------------------------------------------------

test("binding tools: invite, bind by code, send by name / markdown / file, unbind, forget pending", async (t) => {
  const { chat, fake, until } = await rig(t);
  // The invitation tool makes the code and says what to do with it.
  const invited = await chat.ops.call("net_chat_feishu_invite");
  const code = invited.structuredContent.invitation.code;
  assert.match(code, /^[A-Z2-9]{6}$/);
  assert.match(invited.content[0].text, new RegExp(`邀请码 ${code}（10 分钟内有效）`), "the tool reads the code out for the owner");
  const listed = (await chat.ops.call("net_chat_feishu")).content[0].text;
  assert.match(listed, new RegExp(`邀请码 ${code}`), "and so does the status");
  assert.match(listed, /还没有绑定任何飞书用户。要绑定：net_chat_feishu_invite/);
  assert.match(listed, /通知飞书：关；自动回答：关/);

  // Someone the bot once gave a code to (before 0.4.2) is still on the pending list.
  const { entry } = await chat.feishuBook().notePending(LI, "");
  const bound = await chat.ops.call("net_chat_feishu_bind", { code: entry.code, name: "李四（后端）" });
  assert.match(bound.content[0].text, /已绑定飞书用户 李四（后端）/);
  assert.equal(chat.feishuBook().waiting(LI), null);
  await assert.rejects(chat.ops.call("net_chat_feishu_bind", {}), /至少给一个/);

  await chat.ops.call("net_chat_send_feishu", { user: "李四（后端）", text: "这是结论" });
  await until(() => messages(fake).at(-1)?.receive_id === LI, "the text send");
  await chat.ops.call("net_chat_send_feishu", { user: LI, markdown: "# 结论\n改好了" });
  await until(() => messages(fake).at(-1)?.msg_type === "post", "the markdown send");
  assert.equal(messages(fake).at(-1).content.zh_cn.content[0][0].tag, "md");

  const file = join(chat.dir, "note.txt");
  writeFileSync(file, "hello");
  await chat.ops.call("net_chat_send_feishu", { user: LI, file });
  await until(() => messages(fake).at(-1)?.msg_type === "file", "the file send");
  assert.deepEqual(messages(fake).at(-1).content, { file_key: "file_v3_test" });

  await assert.rejects(chat.ops.call("net_chat_send_feishu", { user: "王五", text: "x" }), /不是已绑定的飞书用户/);
  await assert.rejects(chat.ops.call("net_chat_send_feishu", { user: LI }), /至少给一个/);

  await chat.ops.call("net_chat_feishu_unbind", { openId: LI });
  assert.equal(chat.feishuBook().bound(LI), null);
  await assert.rejects(chat.ops.call("net_chat_feishu_unbind", { openId: LI }), /没有绑定/);

  await chat.feishuBook().notePending(ZHANG, "");
  await chat.ops.call("net_chat_feishu_forget", { openId: ZHANG });
  assert.equal(chat.feishuBook().waiting(ZHANG), null);
});

test("configure tool: validates the id shape, reports what is saved, restarts the connection", async (t) => {
  const { chat, fake } = await rig(t);
  await assert.rejects(chat.ops.call("net_chat_feishu_configure", { appId: "nope", appSecret: "long-enough-secret" }), /cli_/);
  const before = fake.sockets.length;
  const result = await chat.ops.call("net_chat_feishu_configure", { appId: "cli_0123456789abcdef" });
  assert.match(result.content[0].text, /已保存飞书应用/);
  await sleep(100);
  assert.equal(fake.sockets.length, before + 1, "saving reconnects with the current credentials");
  assert.equal(chat.feishu.state, "listening");
});

// ---- the connection itself ------------------------------------------------------------------------

test("when the server closes the socket the bridge reconnects on its own", async (t) => {
  const { chat, fake, until } = await rig(t);
  const first = fake.sockets[0];
  first.serverCloses(1006, "gone");
  await sleep(50);
  assert.equal(chat.feishu.state, "reconnecting");
  // The retry is scheduled ReconnectInterval (90 s) out; fire it now rather than wait.
  clearTimeout(chat.feishu.reconnectTimer);
  chat.feishu.reconnectTimer = null;
  void chat.feishu.openConnection();
  await until(() => fake.sockets.length === 2 && chat.feishu.state === "listening", "the reconnect");
  assert.notEqual(fake.sockets[1], first);
});

test("stop closes the socket and nothing reconnects afterwards", async (t) => {
  const { chat, fake } = await rig(t);
  const socket = fake.sockets[0];
  await chat.stopFeishu();
  assert.equal(socket.closed, true);
  assert.equal(chat.feishu, null);
  socket.serverCloses(1006);
  await sleep(100);
  assert.equal(fake.sockets.length, 1, "no reconnect after stop");
});

test("a pairing code with a misread look-alike character still binds; one that could name two people binds neither", async (t) => {
  // Codes issued before 0.3.11 were drawn from an alphabet with both halves of each look-alike pair
  // in it (B/8, S/5, Z/2, G/6, U/V): 89% of them held at least one such character, the match was
  // exact, and the person at the panel was told the code was wrong or had expired — so binding
  // took several tries (a user reported the fourth). Those codes are still out there.
  const { chat, fake, until } = await rig(t);
  const WANG = "ou_wangwu00001";
  const ZHAO = "ou_zhaoliu0001";
  const book = () => chat.feishuBook();
  const bind = (code) => chat.ops.call("net_chat_feishu_bind", { code });
  // Onto the pending list by the front door, then given the codes an older build would have
  // issued. These two differ only by a look-alike pair.
  // Onto the pending list as someone the bot once gave a code to would be.
  await book().notePending(WANG, "");
  await book().notePending(ZHAO, "");
  Object.assign(book().waiting(WANG), { code: "BUVSZG" });
  Object.assign(book().waiting(ZHAO), { code: "8UVSZG" });
  await book().save();

  // "8UVSZG" is the second person's code exactly — and read with look-alikes the first person's
  // too. Whoever typed it may have been reading the first person's code and misread B as 8.
  // Binding is an authorisation, so an exact match is not preferred over a look-alike one: a code
  // that could be either person's binds neither. (Preferring the exact match would quietly bind
  // the second person.)
  for (const typed of ["8UVSZG", "BUVSZG"]) {
    await assert.rejects(bind(typed), (error) => {
      assert.equal(error.code, "ambiguous_code", `"${typed}" could be either person's, misread`);
      assert.deepEqual(error.candidates.map((entry) => entry.openId).sort(), [WANG, ZHAO].sort(), "it says who it could be");
      return true;
    });
  }
  assert.equal(book().bound(WANG), null);
  assert.equal(book().bound(ZHAO), null);
  assert.equal(book().waiting(WANG)?.code, "BUVSZG", "a refused code leaves both entries as they were");

  // With one of them gone, the same misreading names one person and binds them.
  await chat.feishuForgetPending(ZHAO);
  const bound = await bind("8UV5Z6");
  assert.equal(bound.structuredContent.binding.openId, WANG, "BUVSZG typed as 8UV5Z6 — B as 8, S as 5, G as 6, three characters misread — still binds the person whose code it is");
  assert.equal(book().bound(WANG)?.name, WANG, "no name given: the open_id stands in until one is");

  // The tolerance is for look-alikes only, one character or several; it does not make the match loose.
  await book().notePending(ZHAO, "");
  Object.assign(book().waiting(ZHAO), { code: "G6UVB8" });
  await book().save();
  // A character changed where no look-alike applies is not a misreading, and the code has to be
  // all there: these name nobody.
  for (const wrong of ["X6UVB8", "G6UVBX", "G6UVBA", "G6UVB", "GBUVB8", "GGUV68", "G6UV28"]) {
    await assert.rejects(bind(wrong), (error) => error.code === "code_not_found", `"${wrong}" is not the code read with look-alikes confused`);
  }
  // And several characters misread at once, in both directions, still name the one person.
  const again = await bind("66UVBB");
  assert.equal(again.structuredContent.binding.openId, ZHAO, "G6UVB8 typed as 66UVBB — G as 6, 8 as B — binds the person whose code it is");
  assert.equal(book().waiting(ZHAO), null, "and the pending entry is used up");

  // What is pasted may carry more than the code: it is found inside (see the next test), so a
  // character too many before or after does not refuse it. (WANG is bound by now, and a bound
  // user's messages are no longer pairing requests, so this is someone new.)
  const SUN = "ou_sunqi0000001";
  await book().notePending(SUN, "");
  Object.assign(book().waiting(SUN), { code: "G6UVB8" });
  await book().save();
  const carried = await bind("绑定码：G6UVB89");
  assert.equal(carried.structuredContent.binding.openId, SUN, "the code with its label before it and one character too many after it");
});

test("a code is read as it comes: on its own, with the text around it, copied with gaps or full width; anything else binds nobody", async (t) => {
  // The code is copied or typed into Feishu, not into a panel field: it may sit inside a sentence,
  // come with a label or the next line's first character, be typed full width or lower case, or
  // carry a no-break, zero-width or ideographic space from a CJK keyboard. Each shape is a
  // message the account sends to the bot, and each binds — while a message that is not the code
  // binds nobody, and nothing is said.
  const { chat, fake, until } = await rig(t);
  const bound = (openId) => chat.feishuBook().bound(openId)?.openId;
  const spaced = (c) => [...c].join(" ");
  const fullWidth = (c) => c.toLowerCase().replace(/[0-9]/g, (d) => "０１２３４５６７８９"[Number(d)]);
  const shapes = [
    ["the code alone", (c) => c],
    ["inside a sentence", (c) => `这是我的码 ${c} 麻烦了`],
    ["with the blank lines a copy may take", (c) => `\n\n${c}\n\n`],
    ["with the label and the full-width colon before it", (c) => `邀请码：${c}`],
    ["written with gaps between the characters", spaced],
    ["with the first character of the next line", (c) => `${c}\n谢`],
    ["with a no-break space after the first two characters", (c) => `${c.slice(0, 2)}\u00a0${c.slice(2)}`],
    ["with a zero-width space in the middle", (c) => `${c.slice(0, 3)}\u200b${c.slice(3)}`],
    ["with an ideographic space, as a CJK input leaves", (c) => `${c.slice(0, 4)}\u3000${c.slice(4)}`],
    ["with a tab in the middle", (c) => `${c.slice(0, 2)}\t${c.slice(2)}`],
    ["full width, lower case, a byte-order mark in front", (c) => `\ufeff${fullWidth(c)}`],
    ["pasted twice", (c) => `${c}  ${c}`],
    ["one character too many after it", (c) => `${c}9`],
  ];
  for (const [index, [what, make]] of shapes.entries()) {
    // One machine, one owner: unbound each time, a fresh invitation for each shape.
    if (index > 0) await chat.feishuUnbind(`ou_shape${String(index).padStart(6, "0")}`);
    const { code } = await chat.feishuInvite();
    const openId = `ou_shape${String(index + 1).padStart(6, "0")}`;
    const before = messages(fake).length;
    fake.deliver(messageEvent({ openId, text: make(code) }));
    await until(() => messages(fake).length > before, `${what}: answered`);
    assert.equal(bound(openId), openId, what);
    assert.match(feishuTexts(fake).at(-1), /已绑定到「[^」]+」/, `${what}: and told it is bound`);
  }

  // What must not bind: a message that is not this machine's code. Nothing is said either — the
  // machine has its owner, so a stranger's words are not answered.
  const before = messages(fake).length;
  const ZHAO = "ou_zhaoliu0001";
  const { code: live } = await chat.feishuInvite();
  for (const [what, text] of [
    ["one character wrong", live.replace(/.$/, live.endsWith("X") ? "Y" : "X")],
    ["one character short", live.slice(0, 5)],
    ["a code nobody made", "ZZZZZZ"],
    ["a port number that shares digits with it", "端口 47920"],
    ["just a greeting", "你好"],
  ]) {
    fake.deliver(messageEvent({ openId: ZHAO, text }));
    await sleep(150);
    assert.equal(bound(ZHAO), undefined, `${what}: nobody was bound`);
  }
  assert.equal(messages(fake).length, before, "and nothing was said to any of them");

  // A code that was made and has expired binds nobody either.
  await chat.feishuBook().update((data) => {
    data.invitations = data.invitations.map((entry) => ({ ...entry, createdAt: new Date(Date.now() - C.FEISHU_INVITE_TTL_MS - 1000).toISOString() }));
  });
  fake.deliver(messageEvent({ openId: ZHAO, text: live }));
  await sleep(200);
  assert.equal(bound(ZHAO), undefined, "an expired code binds nobody");
});

test("an invitation made from one host is there for the other: the Feishu records belong to the service, not to a process", async (t) => {
  // ZCode and DeepSeek Harness can both run NetChat on one machine, and either may own the LAN
  // service — and with it the Feishu bridge — at any time. Each NetChat kept its own copy of
  // feishu.json in memory: the bridge's from when it was started, the others from each time one
  // was read off disk. A host whose bridge had started BEFORE the other host noted a waiting
  // person held a copy without that person, and the next time it saved — any message handled, a
  // binding made or removed — it wrote that copy back over the file. The pairing code the person
  // was holding was gone, and the panel said no one was waiting with it (reported: binding took
  // four tries). The records have to be one copy, kept by whoever owns the service.
  const dir = mkdtempSync(join(tmpdir(), "netchat-test-feishu-two-hosts-"));
  const started = [];
  const stopped = [];
  t.after(async () => {
    for (const chat of started) await chat.stopFeishu().catch(() => {});
    for (const chat of started) await chat.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  /** A host: a NetChat with a bridge on the fake transports, as ZCode's extension and dsh each run one. */
  const host = async (name) => {
    const chat = new NetChat({ dir, logger: quiet, host: fakeHost() });
    chat.ops = createOps(chat);
    await chat.init();
    await chat.listenTcp();
    const fake = fakeFeishu();
    await chat.startFeishu({ transport: { fetchImpl: fake.fetchImpl, connect: fake.connect } });
    await chat.feishuConfigure({ appId: fake.appId, appSecret: fake.appSecret });
    started.push(chat);
    stopped.push(name);
    return { chat, fake };
  };
  const ZHANG2 = "ou_zhangsan002";
  const bookOnDisk = () => JSON.parse(readFileSync(join(dir, FEISHU_FILE), "utf8"));
  /** Waits until the predicate holds; the records are written in the background, so nothing here may read the file at a guess. */
  const until = async (predicate, what) => {
    for (let i = 0; i < 100; i += 1) {
      if (predicate()) return;
      await sleep(50);
    }
    assert.fail(`timed out waiting for ${what}`);
  };

  // Host B (ZCode) starts first and its bridge loads the records: nobody is waiting yet.
  const b = await host("ZCode");
  assert.deepEqual(bookOnDisk().pending, [], "nobody is waiting when the first host starts");

  // Host A (dsh) starts after it. Its owner makes an invitation in its panel: the code is on
  // disk for whichever host's bridge Feishu delivers the answer to.
  const a = await host("dsh");
  const invited = await a.chat.feishuInvite();
  const code = invited.code;
  assert.match(code, /^[A-Z2-9]{6}$/, "an invitation was made");
  await until(() => bookOnDisk().invitations?.some((entry) => entry.code === code), "the invitation to reach the file");

  // Host B writes the records afterwards, as its owner's panel makes it: saving the app
  // credentials (the same ones again) goes through the same book as everything else.
  const saved = await b.chat.ops.call("net_chat_feishu_configure", { appId: b.fake.appId, appSecret: b.fake.appSecret });
  assert.ok(!saved.isError, `host B saved the credentials: ${saved.content[0].text}`);
  // That is the moment a record used to be lost: host B wrote its copy of the records, which it
  // had read before host A wrote its own.
  await until(() => readFileSync(join(dir, FEISHU_FILE), "utf8").includes(b.fake.appId), "host B's save to reach the file");
  assert.ok(bookOnDisk().invitations?.some((entry) => entry.code === code), "the invitation is still on disk after host B saved the credentials");
  // And host B handles a message of its own, as any message it receives makes it do.
  await b.chat.feishuBook().remember("om_hostbmessage1");
  await until(() => bookOnDisk().seen?.includes("om_hostbmessage1"), "host B's write to reach the file");

  // The invitation must still be there, and good for host B: the account sends the code, and it
  // is host B's bridge that Feishu hands the message to.
  assert.ok(bookOnDisk().invitations?.some((entry) => entry.code === code), "the invitation is still on disk after the other host wrote the records");
  const seen = await b.chat.ops.call("net_chat_feishu");
  assert.equal(seen.structuredContent.status.invitation?.code, code, "host B's status carries the invitation host A made");
  b.fake.deliver(messageEvent({ openId: ZHANG2, text: code }));
  await until(() => Boolean(b.chat.feishuBook().bound(ZHANG2)), "bound through host B's bridge");
  // Used up, not gone: the code is kept for a while so the next one is not made to read like it.
  assert.equal(b.chat.feishuBook().liveInvitations().length, 0, "the invitation is used up");
  assert.equal(bookOnDisk().invitations.length, 1, "and its record stays, marked used");
  assert.ok(bookOnDisk().invitations[0].usedAt, "marked used, so it cannot be taken up again");
  assert.equal(bookOnDisk().seen?.includes("om_hostbmessage1"), true, "and host B's own write survived the binding");

  // The other way round: a message to host A's bridge now finds the person bound — its records
  // are read again for each message — instead of handing out a second code.
  a.fake.deliver(messageEvent({ openId: ZHANG2, text: "在吗" }));
  const saidTo = (fake, openId) => fake.sent.filter((entry) => entry.kind === "message" && entry.receive_id === openId);
  for (let i = 0; i < 100 && !saidTo(a.fake, ZHANG2).some((entry) => !String(entry.content.text ?? "").includes("绑定码")); i += 1) await sleep(50);
  const lastToZhang = saidTo(a.fake, ZHANG2).at(-1);
  assert.ok(lastToZhang && !String(lastToZhang.content.text ?? "").includes("绑定码"), "host A's bridge no longer treats the person as unbound");
  assert.equal(bookOnDisk().pending.length, 0, "and nobody is waiting any more");
});

test("machines share one bot: a code reaches whichever holds the connection, and the one that made it is found", async (t) => {
  // The Feishu app is often the same on every machine on a LAN — the build ships one — and Feishu
  // hands each message to one of them at random (its documents call it cluster mode: not a
  // broadcast, a random one of up to fifty). So a code sent to the bot reaches the wrong machine
  // as often as the right one. It used to be that any message from an unbound account was
  // answered with a pairing code, by every machine that got it: a stranger's "hello" was answered
  // by somebody else's computer, with a code that pasted into nothing (reported).
  // The code is made by the machine that is to be bound. The machine Feishu hands it to looks
  // for it among its own invitations first, and — when it is not there — asks the others; the one
  // that made it binds the account, and the machine that got the message says so on its behalf.
  const dirOf = (name) => mkdtempSync(join(tmpdir(), `netchat-test-feishu-${name}-`));
  const dirs = [];
  const chats = [];
  t.after(async () => {
    for (const chat of chats) await chat.stopFeishu().catch(() => {});
    for (const chat of chats) await chat.stop().catch(() => {});
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  const sleep_ = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (predicate, what) => {
    for (let i = 0; i < 100; i += 1) {
      if (predicate()) return;
      await sleep_(50);
    }
    assert.fail(`timed out waiting for ${what}`);
  };
  /** A machine: its own records, its own bridge, the same app as the other one. */
  const machine = async (name) => {
    const dir = dirOf(name);
    dirs.push(dir);
    const chat = new NetChat({ dir, logger: quiet, host: fakeHost() });
    chat.ops = createOps(chat);
    await chat.init();
    await chat.listenTcp();
    const fake = fakeFeishu();
    await chat.startFeishu({ transport: { fetchImpl: fake.fetchImpl, connect: fake.connect } });
    await chat.feishuConfigure({ appId: fake.appId, appSecret: fake.appSecret });
    chats.push(chat);
    return { chat, fake, until };
  };
  const machines = [];
  const make = async (name) => {
    const made = await machine(name);
    machines.push(made);
    return made;
  };
  /** Discovery by hand, as the socket would have it: every machine knows every other. */
  const discoverAll = async () => {
    for (let round = 0; round < 3; round += 1) {
      for (const a of machines) for (const b of machines) {
        if (a === b) continue;
        a.chat.onDatagram(Buffer.from(JSON.stringify(b.chat.hello())), { address: "127.0.0.1" });
      }
      await sleep_(60);
    }
  };

  const ME = "ou_mine00000001";
  const COLLEAGUE = "ou_colleague001";
  const STRANGER = "ou_stranger0001";

  // My colleague's machine, bound to them; and a new one of mine with an invitation out.
  const other = await make("other");
  await bindByInvitation(other, COLLEAGUE);
  const mine = await make("mine");
  const { code } = await mine.chat.feishuInvite();
  await discoverAll();
  assert.equal(other.chat.peers.get(mine.chat.identity.id)?.host, "127.0.0.1", "the colleague's machine knows of mine");

  // I send the code — and it is the OTHER machine's bridge Feishu hands it to. I am not its
  // owner and the code is not its; it asks the others, mine knows the code and binds me, and it
  // is the colleague's machine that tells me so, naming mine.
  const otherBefore = messages(other.fake).length;
  other.fake.deliver(messageEvent({ openId: ME, text: code }));
  await until(() => Boolean(mine.chat.feishuBook().bound(ME)), "bound on the machine that made the code");
  assert.equal(other.chat.feishuBook().bound(ME), null, "the machine that got the message binds nobody");
  assert.equal(other.chat.feishuBook().waiting(ME), null, "and puts nobody on a pending list");
  await until(() => messages(other.fake).length === otherBefore + 1, "the machine that got the message says it is bound");
  const said = feishuTexts(other.fake).at(-1);
  assert.match(said, /^已绑定到「[^」]+」。/, "and it says which machine it is bound to");
  // Spoken for another machine: it names that machine and no host of its own (all the test
  // machines share one hostname, so "which host" is what tells the two wordings apart).
  assert.ok(!/」的 (ZCode|DeepSeek Harness)/.test(said), "not as if it were its own host");
  assert.equal(mine.chat.feishuBook().liveInvitations().length, 0, "the invitation is used up where it was made");
  assert.equal(mine.chat.settings.feishuNotify, true, "and the reminders went on there");

  // The same message handed to the machine that made the code afterwards — Feishu redelivering,
  // or the account sending it again. By then the account is that machine's owner, so what it
  // wrote is read as an answer to a question (none is open, and it is told so), and it is bound
  // once: there is one binding, and the used code is not taken up again.
  const bindingsBefore = mine.chat.feishuBook().users().length;
  mine.fake.deliver(messageEvent({ openId: ME, text: code, messageId: "om_again00000001" }));
  await sleep_(400);
  assert.equal(mine.chat.feishuBook().users().length, bindingsBefore, "a used code binds nobody a second time");
  assert.equal(mine.chat.feishuBook().liveInvitations().length, 0, "and no invitation is left to take up");
  assert.ok(!feishuTexts(mine.fake).some((text) => /已绑定到/.test(text) && text !== said), "and it is not told it is bound again");

  // A third person's greeting reaches each bound machine: nobody answers, and nobody is handed
  // a code that names some other machine.
  for (const target of [other, mine]) {
    const before = messages(target.fake).length;
    target.fake.deliver(messageEvent({ openId: STRANGER, text: "你好" }));
    await sleep_(300);
    assert.equal(messages(target.fake).length, before, "a bound machine does not answer a stranger");
  }

  // Only a machine with nobody bound and no invitation out says where the way in is — and it
  // gives no code, so there is nothing to paste into the wrong machine. It asks the others too,
  // since it cannot tell a code from a greeting; nobody knows this one.
  const empty = await make("empty");
  await discoverAll();
  empty.fake.deliver(messageEvent({ openId: STRANGER, text: "你好" }));
  await until(() => messages(empty.fake).length === 1, "the empty machine points the way in");
  const pointed = feishuTexts(empty.fake).at(-1);
  assert.match(pointed, /生成邀请码/, "they are told to make a code in the panel");
  assert.ok(!/^[A-Z2-9]{6}$/m.test(pointed), "and given none here");

  // With nobody else on the LAN, a code still binds on the machine that made it: the others are
  // asked, and there are none to answer.
  const alone = await make("alone");
  const solo = await alone.chat.feishuInvite();
  alone.fake.deliver(messageEvent({ openId: "ou_alone0000001", text: solo.code }));
  await until(() => Boolean(alone.chat.feishuBook().bound("ou_alone0000001")), "bound with no other machine to ask");
  assert.match(feishuTexts(alone.fake).at(-1), /已绑定到「[^」]+」的 /, "and it names its own host");
});
test("a new code does not read like the one before it", async (t) => {
  const r = await rig(t);
  const { chat } = r;
  // The first code is used up; the second must not be within one character of it — someone still
  // holding the old one could send it, misread, and be bound on the strength of the new one.
  const first = await chat.feishuInvite();
  r.fake.deliver(messageEvent({ openId: "ou_first0000001", text: first.code }));
  await r.until(() => Boolean(chat.feishuBook().bound("ou_first0000001")), "the first code taken up");
  const second = await chat.feishuInvite();
  assert.notEqual(second.code, first.code, "a new code, not the used one");
  const differs = [...second.code].filter((character, index) => character !== first.code[index]).length;
  assert.ok(differs >= 2, `the new code differs from the old in ${differs} positions, not one: a misreading of the old cannot name it`);
  assert.equal(chat.feishuBook().invitation(first.code), null, "the old code binds nobody");
  assert.equal(chat.feishuBook().invitation(second.code)?.code, second.code, "the new one does");
});

test("a bound account's words are handed on to the machine they are bound on: announced as hashes, routed by lookup", async (t) => {
  // Feishu gives each message to one installation at random. With three or more machines on one
  // bot, most of what a bound account writes lands on the wrong one — and an answer to a
  // reminder that lands elsewhere was lost without a word. Where each account is bound is in
  // the announcements, as hashes; the machine that got the message looks it up and hands the
  // message on with one request, to that machine alone.
  const dirOf = (name) => mkdtempSync(join(tmpdir(), `netchat-test-feishu-${name}-`));
  const dirs = [];
  const chats = [];
  t.after(async () => {
    for (const chat of chats) await chat.stopFeishu().catch(() => {});
    for (const chat of chats) await chat.stop().catch(() => {});
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  const sleep_ = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (predicate, what) => {
    for (let i = 0; i < 100; i += 1) {
      if (predicate()) return;
      await sleep_(50);
    }
    assert.fail(`timed out waiting for ${what}`);
  };
  /** A machine: its own records, its own bridge, the same app. The first binds the UDP port. */
  const machine = async (name, discover = true) => {
    const dir = dirOf(name);
    dirs.push(dir);
    const chat = new NetChat({ dir, logger: quiet, host: { ...fakeHost(), ...(discover ? {} : {}) } });
    chat.ops = createOps(chat);
    if (discover) await chat.start();
    else {
      await chat.init();
      await chat.listenTcp();
    }
    const fake = fakeFeishu();
    await chat.startFeishu({ transport: { fetchImpl: fake.fetchImpl, connect: fake.connect } });
    await chat.feishuConfigure({ appId: fake.appId, appSecret: fake.appSecret });
    chats.push(chat);
    return { chat, fake, until };
  };
  const made = [];
  const make = async (name, discover = true) => {
    const m = await machine(name, discover);
    made.push(m);
    return m;
  };
  /** Discovery by hand, as the socket would have it: every machine hears every other. */
  const discoverAll = async () => {
    for (let round = 0; round < 3; round += 1) {
      for (const a of made) for (const b of made) {
        if (a !== b) a.chat.onDatagram(Buffer.from(JSON.stringify(b.chat.hello())), { address: "127.0.0.1" });
      }
      await sleep_(60);
    }
  };

  const ME = "ou_mine00000001";
  // My machine: I am bound here, and a task of mine has a question waiting on me.
  const mine = await make("rt-mine");
  await bindByInvitation(mine, ME, "张三");
  const peer = await makePeer(t, "Lin Da-前端");
  link(mine.chat, peer);
  await askFromPeer(mine.chat, peer);
  await until(() => mine.chat.openSentQuestions().length === 1, "the question to reach me");
  // A colleague's machine, and a third one: both share the bot.
  const other = await make("rt-other", false);
  const third = await make("rt-third", false);
  await discoverAll();

  // What the announcements carry: my account as a hash, on my machine only, and never the
  // account itself — which machine has whose Feishu is not the LAN's to read.
  const hello = mine.chat.hello();
  assert.equal(hello.fb.length, 1, "my machine announces one bound account");
  assert.match(hello.fb[0], /^[0-9a-f]{16}$/, "as a sixteen-hex-digit hash");
  assert.ok(!JSON.stringify(hello).includes(ME), "and the account itself is nowhere in it");
  assert.deepEqual(other.chat.hello().fb, [], "the colleague's machine announces none");
  assert.equal(other.chat.peers.get(mine.chat.identity.id)?.feishu?.length, 1, "and the colleague's machine has learned it");
  assert.equal(other.chat.feishuOwnerOf(ME)?.id, mine.chat.identity.id, "so it knows whose account it is");

  // I answer on Feishu — replying to the reminder — and Feishu hands it to the colleague's
  // machine. Not a code, and I am not bound there: it is sent on to mine, which files the
  // answer and acknowledges it itself.
  const reminder = mine.chat.openSentQuestions()[0].question.feishuMessageId;
  other.fake.deliver(messageEvent({ openId: ME, text: "短信", messageId: "om_route00000001", parentId: reminder }));
  await until(() => mine.chat.outbox.find((entry) => entry.kind === "task")?.thread?.some((entry) => entry.answer?.text === "短信"), "the answer filed on my machine");
  await until(() => feishuTexts(mine.fake).some((text) => text === "已记录：短信"), "and acknowledged from my machine");
  assert.equal(messages(other.fake).length, 0, "the colleague's machine said nothing: it only handed the message on");
  // The answer reached the session doing the work, as one typed in the panel would have.
  // The peer is the one doing the work: the task is in its inbox, and the answer reaches it there.
  await until(() => peer.inbox.find((entry) => entry.kind === "task")?.thread?.some((entry) => entry.answer?.text === "短信"), "the answer to reach the other side");

  // A second answer to the same reminder — Feishu redelivering it to the third machine — is
  // handed on too, and refused there as already answered rather than taken as a second answer.
  const saidBefore = feishuTexts(mine.fake).length;
  third.fake.deliver(messageEvent({ openId: ME, text: "邮箱", messageId: "om_route00000002", parentId: reminder }));
  await sleep_(700);
  assert.ok(feishuTexts(mine.fake).slice(saidBefore).some((text) => /已经答过/.test(text)), "and my machine says it was already answered");
  assert.ok(!mine.chat.outbox.find((entry) => entry.kind === "task")?.thread?.some((entry) => entry.answer?.text === "邮箱"), "the second answer is not filed");

  // Unbound, I am nobody's: my words are no longer handed on.
  await mine.chat.feishuUnbind(ME);
  await discoverAll();
  assert.equal(other.chat.feishuOwnerOf(ME), null, "no machine claims the account any more");
  const mineSaid = feishuTexts(mine.fake).length;
  third.fake.deliver(messageEvent({ openId: ME, text: "在吗", messageId: "om_route00000003" }));
  await sleep_(600);
  assert.equal(feishuTexts(mine.fake).length, mineSaid, "my old machine is not asked any more: nobody hands my words on to it");
  // The third machine has nobody bound and no invitation out, so it points the way in — as it
  // would to any stranger — and gives no code. That is the whole of what is said.
  const pointed = feishuTexts(third.fake).at(-1) ?? "";
  assert.match(pointed, /生成邀请码/, "the empty machine points the way in, to anyone");
  assert.ok(!/^[A-Z2-9]{6}$/m.test(pointed), "and gives no code");

  // An older build announces no accounts. From the colleague's machine, mine then claims
  // nothing: a message of mine landing there is not handed on — no worse than before, when it
  // was not handed on either, and the same as my machine being off.
  await bindByInvitation(mine, ME, "张三");
  await discoverAll();
  assert.equal(other.chat.feishuOwnerOf(ME)?.id, mine.chat.identity.id, "bound again, and known again");
  const asOldBuild = { ...other.chat.peers.get(mine.chat.identity.id), feishu: undefined };
  other.chat.peers.set(mine.chat.identity.id, asOldBuild);
  assert.equal(other.chat.feishuOwnerOf(ME), null, "a peer that announces nothing claims nothing");
});

test("everything from the bot goes through the forwarding interceptor first, and only what is this machine's goes on to the processing interceptors", async (t) => {
  // Feishu gives each interaction to one installation of the app at random. So the first thing
  // done with anything that arrives is to ask whose it is (FEISHU_FORWARDING), and what is this
  // machine's is then dealt with by the processing interceptors, in order (FEISHU_PROCESSING).
  // Recorded here as the order the two go in, for a word of the owner's, a stranger's, and a press.
  const { chat, fake, until, peer } = await boundWithNotify(t);
  const calls = [];
  for (const name of ["feishuForward", "feishuTakeCode", "feishuTakeAnswer", "onFeishuCard", "feishuPointTheWay"]) {
    const real = chat[name].bind(chat);
    chat[name] = async (item) => {
      calls.push(`${name}(${item.kind})`);
      return real(item);
    };
  }

  // A word of the owner's: this machine's, so nothing is forwarded; an answer to a question.
  fake.deliver(messageEvent({ openId: ZHANG, text: "在吗" }));
  await until(() => calls.includes("feishuTakeAnswer(message)"), "the word dealt with");
  assert.deepEqual(calls, ["feishuForward(message)", "feishuTakeAnswer(message)"]);

  // A stranger's: no installation's — no code of anyone's, the account bound nowhere — so the
  // forwarding lets it through, and a machine with somebody bound says nothing.
  calls.length = 0;
  fake.deliver(messageEvent({ openId: LI, text: "你好" }));
  await until(() => calls.includes("feishuPointTheWay(message)"), "the stranger's word seen to");
  assert.deepEqual(calls, ["feishuForward(message)", "feishuTakeCode(message)", "feishuPointTheWay(message)"]);

  // A press on a card of this machine's: its own, and dealt with as a press.
  calls.length = 0;
  const { item } = await peer.send("task", chat.identity.id, { title: "先转发后处理", body: "x", priority: "normal" });
  await until(() => chat.inbox.find((entry) => entry.id === item.id)?.feishuArrivedMessageId, "the card");
  const messageId = chat.inbox.find((entry) => entry.id === item.id).feishuArrivedMessageId;
  await pressCard(fake, { messageId, openId: ZHANG, value: { t: item.id, a: "decline" } });
  assert.deepEqual(calls, ["feishuForward(press)", "onFeishuCard(press)"]);
});

test("a press Feishu gives to the wrong machine is handed on to the one that sent the card, and what it answered is what Feishu is shown", async (t) => {
  // A card is sent by one installation, and Feishu gives the press on it to whichever machine
  // holds a connection. Every element of the card names the machine that sent it, so the machine
  // that got the press hands it straight back; that one deals with it as if Feishu had given it
  // the press, and its toast and card go back in the press's own answer. It used to be dealt with
  // where it landed: nothing happened for an account not bound there, and for one bound on both
  // machines the card was declared gone and replaced.
  const dirs = [];
  const chats = [];
  t.after(async () => {
    for (const chat of chats) await chat.stopFeishu().catch(() => {});
    for (const chat of chats) await chat.stop().catch(() => {});
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  const until = async (predicate, what) => {
    for (let i = 0; i < 100; i += 1) {
      if (predicate()) return;
      await sleep(50);
    }
    assert.fail(`timed out waiting for ${what}`);
  };
  /** A machine: its own records, its own bridge, the same app. Listening for the others, not discovering them. */
  const machine = async (name, logger = quiet) => {
    const dir = mkdtempSync(join(tmpdir(), `netchat-test-feishu-${name}-`));
    dirs.push(dir);
    const chat = new NetChat({ dir, logger, host: fakeHost() });
    chat.ops = createOps(chat);
    await chat.init();
    await chat.listenTcp();
    const fake = fakeFeishu();
    await chat.startFeishu({ transport: { fetchImpl: fake.fetchImpl, connect: fake.connect } });
    await chat.feishuConfigure({ appId: fake.appId, appSecret: fake.appSecret });
    chats.push(chat);
    return { chat, fake, until };
  };
  const made = [];
  const make = async (name, logger) => {
    const m = await machine(name, logger);
    made.push(m);
    return m;
  };
  /** Discovery by hand, as the socket would have it: every machine hears every other. */
  const discoverAll = async () => {
    for (let round = 0; round < 3; round += 1) {
      for (const a of made) for (const b of made) if (a !== b) a.chat.onDatagram(Buffer.from(JSON.stringify(b.chat.hello())), { address: "127.0.0.1" });
      await sleep(60);
    }
  };
  const taskOf = (m, id) => m.chat.inbox.find((entry) => entry.id === id);
  const cardOf = (m, id) => cards(m.fake).find((card) => buttonsOf(card).some((element) => element.behaviors?.[0]?.value.t === id));
  const said = (m) => messages(m.fake).length;

  const ME = "ou_mine00000001";
  const mine = await make("fx-mine");
  await bindByInvitation(mine, ME, "张三");
  const lin = await makePeer(t, "Lin Da-前端");
  link(mine.chat, lin);
  const lines = [];
  const other = await make("fx-other", { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) });
  const third = await make("fx-third");
  await discoverAll();

  // "start" on a task card of mine, pressed on the colleague's machine, where the account is not
  // bound: handed back, and the task starts here — on the machine the card came from.
  const { item } = await lin.send("task", mine.chat.identity.id, { title: "落在别人电脑上的点击", body: "x", priority: "normal" });
  await until(() => cardOf(mine, item.id), "the task's card");
  const messageId = taskOf(mine, item.id).feishuArrivedMessageId;
  const start = buttonValue(cardOf(mine, item.id), "execute");
  assert.equal(start.f, mine.chat.identity.id, "every element of the card names the machine that sent it");
  const pressed = await pressCard(other.fake, { messageId, openId: ME, value: start });
  assert.deepEqual(pressed.response?.toast, { type: "info", content: "正在开始执行…" }, "the press is answered with what my machine answered");
  assert.match(shownCard(pressed.response)?.body?.elements?.at(-1)?.content ?? "", /状态：\*\*正在启动/, "and with my machine's card");
  await until(() => taskOf(mine, item.id).status === "running", "the task started on my machine");
  assert.equal(taskOf(mine, item.id).reusedSession, undefined);
  assert.equal(said(other), 0, "the colleague's machine said nothing: it only handed the press on");
  assert.ok(lines.some((line) => /handed on to/.test(line)), "and wrote in its log where the press went");
  await until(() => /执行中/.test(cardsOfMessage(mine.fake, messageId).at(-1)?.body?.elements?.at(-1)?.content ?? ""), "and the card on the message reads as it is");

  // "decline" likewise: declined here, told to the sender as from the panel.
  const second = await lin.send("task", mine.chat.identity.id, { title: "再一个", body: "x", priority: "normal" });
  await until(() => cardOf(mine, second.item.id), "the second task's card");
  const declined = await pressCard(other.fake, { messageId: taskOf(mine, second.item.id).feishuArrivedMessageId, openId: ME, value: buttonValue(cardOf(mine, second.item.id), "decline") });
  assert.equal(declined.response?.toast?.content, "已拒绝");
  assert.equal(taskOf(mine, second.item.id).status, "declined", "declined on my machine");
  await until(() => lin.outbox.find((entry) => entry.id === second.item.id)?.receipts?.some((entry) => entry.status === "declined"), "and the sender is told");

  // A card from before elements named a machine: every installation is asked, and the one that
  // has what the card is about takes the press.
  const old = await lin.send("task", mine.chat.identity.id, { title: "旧卡片", body: "x", priority: "normal" });
  await until(() => cardOf(mine, old.item.id), "the third task's card");
  const { f, ...fromBefore } = buttonValue(cardOf(mine, old.item.id), "decline");
  assert.ok(f, "the card names its machine; taken off, it is a card from before");
  await pressCard(third.fake, { messageId: taskOf(mine, old.item.id).feishuArrivedMessageId, openId: ME, value: fromBefore });
  await until(() => taskOf(mine, old.item.id).status === "declined", "declined on my machine, asked of every installation");

  // A question's card: the option pressed on the colleague's machine is the answer, filed here.
  const { item: asked } = await askFromPeer(mine.chat, lin, { text: "先改哪一端？", options: ["前端", "后端"] });
  await until(() => mine.chat.outbox.find((entry) => entry.id === asked.id)?.thread?.some((entry) => entry.feishuMessageId), "the question's card");
  const question = mine.chat.outbox.find((entry) => entry.id === asked.id).thread.find((entry) => entry.options?.length);
  const questionCard = cards(mine.fake).find((card) => card.header.title.content === "❓ 等你选择");
  const picked = await pressCard(other.fake, { messageId: question.feishuMessageId, openId: ME, value: buttonsOf(questionCard).find((button) => button.text.content === "后端").behaviors[0].value });
  assert.equal(picked.response?.toast?.content, "已记录：后端");
  assert.equal(question.answer?.text, "后端", "answered on my machine");
  await until(() => lin.inbox.find((entry) => entry.id === asked.id)?.thread?.some((entry) => entry.answer?.text === "后端"), "and the answer reached the agent");

  // The same account bound on both machines: the press still goes to the machine that sent the
  // card. It is not "already gone" there, and the card is not replaced.
  await bindByInvitation(other, ME, "张三");
  await discoverAll();
  const both = await lin.send("task", mine.chat.identity.id, { title: "两台都绑了", body: "x", priority: "normal" });
  await until(() => cardOf(mine, both.item.id), "the fourth task's card");
  const shared = await pressCard(other.fake, { messageId: taskOf(mine, both.item.id).feishuArrivedMessageId, openId: ME, value: buttonValue(cardOf(mine, both.item.id), "execute") });
  assert.deepEqual(shared.response?.toast, { type: "info", content: "正在开始执行…" }, "not told the task is gone");
  assert.doesNotMatch(shownCard(shared.response)?.body?.elements?.at(-1)?.content ?? "", /已不在/, "and the card is not replaced with one that says so");
  await until(() => taskOf(mine, both.item.id).status === "running", "the task started on my machine");
  assert.equal(taskOf(other, both.item.id), undefined, "the other machine never had the task");

  // A card that names a machine which is not answering: it is that machine's to declare gone or
  // not, so the card is left as it is and the press says so.
  const waiting = await lin.send("task", mine.chat.identity.id, { title: "发卡片的电脑没开", body: "x", priority: "normal" });
  await until(() => cardOf(mine, waiting.item.id), "the fifth task's card");
  other.chat.peers.get(mine.chat.identity.id).lastSeen = 0;
  const saidBefore = said(other);
  const silent = await pressCard(other.fake, { messageId: taskOf(mine, waiting.item.id).feishuArrivedMessageId, openId: ME, value: buttonValue(cardOf(mine, waiting.item.id), "decline") });
  assert.match(silent.response?.toast?.content ?? "", /现在没有应答/);
  assert.equal(silent.response?.card, undefined, "the card is left as it is");
  assert.equal(taskOf(mine, waiting.item.id).status, "new", "and nothing was done with the task");
  assert.equal(said(other), saidBefore, "and nothing was said in the chat");
});

test("everything said about a task on Feishu is under its first message: every notice after it is a reply to it", async (t) => {
  // Feishu used to be shown one card and one notice at a time, each on its own in the chat: a
  // question, what the other party wrote in the thread, the finish — and with a few tasks going
  // at once, nothing to tell which belonged to which (reported: too scattered). The first message
  // about a task is now what the rest reply to: Feishu shows each what it refers to and counts
  // them under that one. Each is still a new message, so each still draws the eye as before.
  const { chat, fake, until, peer } = await boundWithNotify(t);
  const said = () => messages(fake);

  // A task this machine sent: the first thing said about it is a question's card.
  const { item } = await askFromPeer(chat, peer, { text: "先改哪一端？", options: ["前端", "后端"] });
  const task = () => chat.outbox.find((entry) => entry.id === item.id);
  await until(() => task().thread.some((entry) => entry.feishuMessageId), "the question's card");
  const first = task().thread.find((entry) => entry.feishuMessageId).feishuMessageId;
  assert.equal(said().at(-1).reply_to, undefined, "the first message about the task is no reply");
  assert.equal(fake.calls.at(-1).path, "/open-apis/im/v1/messages", "and goes into the chat");
  assert.deepEqual(task().feishuAnchors, { [ZHANG]: first }, "it is kept as what the rest are replies to");

  // What the other party writes in the thread: a reply to it.
  await peer.respond(item.id, "reply", { text: "补充：只改导出接口。" });
  await until(() => task().thread.some((entry) => entry.feishuNoteMessageId), "the note said");
  assert.equal(said().at(-1).reply_to, first, "the note is a reply to the first message");
  assert.match(said().at(-1).content.text, /^💬 /);
  // Posted through Feishu's reply endpoint, to the chat that message is in: no recipient named.
  assert.equal(fake.calls.at(-1).path, `/open-apis/im/v1/messages/${first}/reply`);
  assert.equal(fake.calls.at(-1).body.receive_id, undefined);

  // A second question in the same task, and the finish: replies to the first message as well.
  fake.deliver(messageEvent({ openId: ZHANG, text: "后端", parentId: first }));
  await until(() => task().thread.find((entry) => entry.feishuMessageId)?.answer?.text === "后端", "the first question answered");
  await peer.respond(item.id, "reply", { text: "接口加分页吗？", options: ["加", "不加"] });
  await until(() => task().thread.filter((entry) => entry.feishuMessageId).length === 2, "the second question's card");
  assert.equal(said().at(-1).reply_to, first, "the second question's card is a reply to it");
  await peer.respond(item.id, "done", { text: "改好了。" });
  await until(() => task().feishuDoneMessageId, "the finish notice");
  assert.equal(said().at(-1).reply_to, first, "and so is the finish");
  assert.match(said().at(-1).content.text, /^✅ .*已完成「/);

  // A task nothing was said about before it finished: the finish is the first message, and is
  // what anything said about it afterwards replies to.
  const { item: bare } = await chat.send("task", peer.identity.id, { title: "一次说完的", body: "x", priority: "normal" });
  await sleep(300);
  await peer.respond(peer.inbox.find((entry) => entry.id === bare.id).id, "done", { text: "好了" });
  await until(() => chat.outbox.find((entry) => entry.id === bare.id)?.feishuDoneMessageId, "its finish notice");
  assert.equal(said().at(-1).reply_to, undefined, "a first message of its own");
  assert.deepEqual(chat.outbox.find((entry) => entry.id === bare.id).feishuAnchors, { [ZHANG]: said().at(-1).message_id }, "kept as the first message all the same");
});

test("for a task that arrived, the card that announced it is what the rest reply to; a first message that was recalled is replaced", async (t) => {
  const { chat, fake, until, peer } = await boundWithNotify(t);
  const said = () => messages(fake);
  const { item } = await peer.send("task", chat.identity.id, { title: "起不来的", body: "x", priority: "normal" });
  await until(() => chat.inbox.find((entry) => entry.id === item.id)?.feishuArrivedMessageId, "the task's card");
  const task = () => chat.inbox.find((entry) => entry.id === item.id);
  const card = task().feishuArrivedMessageId;
  assert.deepEqual(task().feishuAnchors, { [ZHANG]: card }, "the card that announced it is the first message");

  // A start that does not work: the reason is said under the card, as a reply to it.
  const host = chat.host;
  const realCreate = host.createSession;
  host.createSession = async () => {
    throw new Error("磁盘已满");
  };
  const press = () => pressCard(fake, { messageId: card, openId: ZHANG, value: { t: item.id, a: "execute", p: "p-demo" } });
  const saidBefore = said().length;
  await press();
  await until(() => said().length > saidBefore, "the reason said");
  assert.equal(said().at(-1).reply_to, card, "a reply to the card that announced the task");
  assert.match(said().at(-1).content.text, /^❗ 没能开始「起不来的」/);

  // The card recalled by the owner: it cannot be replied to any more. What is said about the
  // task goes out on its own and takes its place, and what comes after is a reply to that.
  said().find((entry) => entry.message_id === card).recalled = true;
  await until(() => task().status === "new", "the task back to waiting");
  await press();
  await until(() => said().length > saidBefore + 1, "the reason said again");
  const onItsOwn = said().at(-1);
  assert.equal(onItsOwn.reply_to, undefined, "sent on its own: the first message cannot be replied to");
  await until(() => task().status === "new", "the task back to waiting");
  await press();
  await until(() => said().length > saidBefore + 2, "and a third time");
  assert.equal(said().at(-1).reply_to, onItsOwn.message_id, "a reply to the message that took its place");
  assert.deepEqual(task().feishuAnchors, { [ZHANG]: onItsOwn.message_id }, "which is kept instead of it");
  host.createSession = realCreate;
});

test("each account is sent a first message of its own, and what follows is a reply to that one: a message sent in one chat cannot be replied to in another", async (t) => {
  const { chat, fake, until, peer } = await boundWithNotify(t);
  await bindByInvitation({ chat, fake, until }, LI, "李四");
  const { item } = await askFromPeer(chat, peer, { text: "先改哪一端？", options: ["前端", "后端"] });
  const task = () => chat.outbox.find((entry) => entry.id === item.id);
  await until(() => messages(fake).filter((entry) => entry.msg_type === "interactive").length >= 2 && task().feishuAnchors?.[LI], "the question's card sent to both");
  // By account: the bindings are kept newest first, so the order they are sent in is not one to lean on.
  const cardTo = Object.fromEntries(messages(fake).filter((entry) => entry.msg_type === "interactive").slice(-2).map((entry) => [entry.receive_id, entry]));
  const toZhang = cardTo[ZHANG];
  const toLi = cardTo[LI];
  assert.deepEqual(
    [toZhang, toLi].map((entry) => entry.reply_to ?? null),
    [null, null],
    "each a first message: no reply, since there was nothing of theirs to reply to",
  );
  assert.deepEqual(task().feishuAnchors, { [ZHANG]: toZhang.message_id, [LI]: toLi.message_id }, "one first message per account");
  await peer.respond(item.id, "reply", { text: "补充：只改导出接口。" });
  await until(() => task().thread.some((entry) => entry.feishuNoteMessageId) && messages(fake).filter((entry) => entry.reply_to).length >= 2, "the note said to both");
  assert.deepEqual(
    Object.fromEntries(messages(fake).filter((entry) => entry.reply_to).map((entry) => [entry.receive_id, entry.reply_to])),
    { [ZHANG]: toZhang.message_id, [LI]: toLi.message_id },
    "and each account's note replies to the first message in their own chat",
  );
});

test("a reply to anything said about a task is about that task: it answers a question of that task's, never one open in another", async (t) => {
  // Everything about a task is under its first message now, so the owner answers from inside
  // that thread. A reply used to be matched to the reminder of a question alone; anything else
  // it replied to made it a bare message, which — with one question open in another task — was
  // taken for that one's answer.
  const { chat, fake, until, peer } = await boundWithNotify(t);
  const a = await askFromPeer(chat, peer, { text: "先改哪一端？", options: ["前端", "后端"] });
  const b = await askFromPeer(chat, peer, { text: "要不要带表头？", options: ["带", "不带"] });
  const taskOf = (sent) => chat.outbox.find((entry) => entry.id === sent.item.id);
  await until(() => [a, b].every((sent) => taskOf(sent).thread.some((entry) => entry.feishuMessageId)), "both questions' cards");
  const questionOf = (sent) => taskOf(sent).thread.find((entry) => entry.options?.length);

  // The other party writes in the first task's thread, and the owner answers from there —
  // replying to the note, with a question open in each task: the first task's question is answered.
  await peer.respond(a.item.id, "reply", { text: "补充：只改导出接口。" });
  await until(() => taskOf(a).thread.some((entry) => entry.feishuNoteMessageId), "the note said");
  const note = taskOf(a).thread.find((entry) => entry.feishuNoteMessageId).feishuNoteMessageId;
  fake.deliver(messageEvent({ openId: ZHANG, text: "后端", parentId: note }));
  await until(() => questionOf(a).answer?.text === "后端", "the first task's question answered from its thread");
  assert.equal(questionOf(b).answer, undefined, "and not the other task's");

  // The same again, with nothing waiting in that task and one question open in the other: the
  // other task's question is not answered on the strength of it, and the owner is told why.
  const saidBefore = feishuTexts(fake).length;
  fake.deliver(messageEvent({ openId: ZHANG, text: "带", parentId: note }));
  await until(() => feishuTexts(fake).length > saidBefore, "told");
  assert.equal(feishuTexts(fake).at(-1), "「把登录页的验证码改成 6 位」没有等你选择的提问。要给对方带话，请到 NetChat 面板里的任务详情里发。");
  assert.equal(questionOf(b).answer, undefined, "the other task's question is still open");
  // A bare message still answers it: one question is open, and nothing was replied to.
  fake.deliver(messageEvent({ openId: ZHANG, text: "带" }));
  await until(() => questionOf(b).answer?.text === "带", "answered by a bare message");
});

test("a task that arrives and will not start by itself is told on Feishu; one that starts is not", async (t) => {
  // Feishu is where the owner is when they are not at the panel. A task that sits waiting for
  // them — automatic execution off, or the sender not trusted, or it was to start and could not
  // — is announced, with the first of what it asks and where to act. A task that starts on its
  // own is not: it is running, and its finish is told when it finishes.
  const { chat, fake, until } = await rig(t);
  const peer = await makePeer(t, "Lin Da-前端");
  link(chat, peer);
  await bindByInvitation({ chat, fake, until }, ZHANG, "张三");
  await chat.updateSettings({ feishuNotify: true });
  // A task that waits is told as a card (see NetChat.taskCard): the request, the project to run
  // it in, "start" and "decline". The plain notice goes only when the card cannot be made.
  const notes = () => messages(fake).filter((entry) => entry.msg_type === "interactive");
  const plain = () => messages(fake).filter((entry) => /^📥/.test(String(entry.content?.text ?? "")));
  const settle = async (id) => {
    for (let i = 0; i < 40; i += 1) {
      const entry = chat.inbox.find((candidate) => candidate.id === id);
      if (entry?.autoExecuted || entry?.error || entry?.feishuArrivedMessageId) return entry;
      await sleep(50);
    }
    return chat.inbox.find((entry) => entry.id === id);
  };

  // Automatic execution off: the task waits, and the owner is told.
  const waiting = await peer.send("task", chat.identity.id, { title: "补一个空数据用例", body: "导出空订单时接口返回 500，补上空列表的处理并加一个用例。", priority: "normal" });
  const waited = await settle(waiting.item.id);
  assert.equal(waited.status, "new", "it waits for the owner");
  await until(() => notes().length === 1, "the arrival told on Feishu");
  const card = notes()[0].content;
  assert.equal(card.schema, "2.0", "a JSON 2.0 card");
  assert.equal(card.header.title.content, "📥 Lin Da-前端 发来任务", "who sent it");
  assert.match(card.body.elements[0].content, /^\*\*补一个空数据用例\*\*$/, "the title");
  assert.match(card.body.elements[1].content, /^导出空订单时接口返回 500/, "the first of what it asks");
  const select = projectDropdown(card);
  assert.deepEqual(select.options.map((option) => option.value), ["p-demo", "none"], "the project to run it in, and not in a project");
  const buttons = buttonsOf(card);
  assert.deepEqual(buttons.map((button) => button.behaviors[0].value.a), ["execute", "decline", "refresh"], "start, decline, and refresh on the card");
  assert.ok(buttons.every((button) => button.behaviors[0].value.t === waited.id), "each names the task");
  // The buttons are one form's, and its submit buttons: that is what makes a press carry what
  // the form's dropdown holds. The project dropdown is not in the form — its choice has to come
  // back the moment it is made, and a dropdown in a form only speaks when the form is submitted
  // (see NetChat.taskCard). This host cannot take input for a session that exists, so no session
  // is offered: a press starts a new one.
  const form = card.body.elements.find((element) => element.tag === "form");
  assert.ok(form && select && buttons.every((button) => nested(form.elements).includes(button)), "the buttons inside the form");
  assert.ok(!nested(form.elements).includes(select), "the project dropdown outside it");
  assert.ok(buttons.every((button) => button.form_action_type === "submit" && button.name), "each a submit button, named");
  assert.equal(dropdown(card, "session"), undefined, "no session dropdown where none can be run in");
  assert.equal(waited.feishuArrivedMessageId, messages(fake).at(-1).message_id, "the card's message id is kept on the task");
  assert.equal(plain().length, 0, "and no plain notice beside it");

  // Told once: the task is still waiting after the next refresh of the inbox.
  chat.emit("inbox");
  await sleep(200);
  assert.equal(notes().length, 1, "not told again while it goes on waiting");

  // Automatic execution on, from a verified sender, and the project known: it starts by itself
  // and nothing is announced.
  const started = [];
  const autoChat = new NetChat({
    dir: mkdtempSync(join(tmpdir(), "netchat-test-feishu-auto-")),
    logger: quiet,
    host: {
      label: "extension",
      listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "p-api", sourceServerId: "local" }, title: "shop-api" }] }),
      createSession: async ({ prompt }) => {
        started.push(prompt);
        return { creation: "created", session: { kind: "app", workspacePath: "W:\\shop-api", sourceServerId: "local", sessionId: "sess_auto_feishu" } };
      },
      renameSession: async (sessionId, title) => ({ sessionId, title }),
      openSession: async (sessionId) => ({ status: "opened", sessionId }),
      notify: async () => ({ shown: true }),
    },
  });
  t.after(async () => {
    await autoChat.stopFeishu().catch(() => {});
    await autoChat.stop().catch(() => {});
  });
  autoChat.ops = createOps(autoChat);
  await autoChat.init();
  await autoChat.listenTcp();
  const autoFake = fakeFeishu();
  await autoChat.startFeishu({ transport: { fetchImpl: autoFake.fetchImpl, connect: autoFake.connect } });
  await autoChat.feishuConfigure({ appId: autoFake.appId, appSecret: autoFake.appSecret });
  await autoChat.updateIdentity({ name: "自动机", role: "测试" });
  await autoChat.updateSettings({ teamKey: "team-secret", autoExecute: "trusted", defaultProject: "p-api", feishuNotify: true });
  const autoPeer = await makePeer(t, "已验证的同事-后端");
  await autoPeer.updateSettings({ teamKey: "team-secret" });
  link(autoChat, autoPeer);
  const { code } = await autoChat.feishuInvite();
  autoFake.deliver(messageEvent({ openId: ZHANG, text: code }));
  await sleep(400);
  const autoNotes = () => messages(autoFake).filter((entry) => /^📥/.test(String(entry.content?.text ?? "")));
  const settleAuto = async (id) => {
    for (let i = 0; i < 40; i += 1) {
      const entry = autoChat.inbox.find((candidate) => candidate.id === id);
      if (entry?.autoExecuted || entry?.error) return entry;
      await sleep(50);
    }
    return autoChat.inbox.find((entry) => entry.id === id);
  };
  const ran = await autoPeer.send("task", autoChat.identity.id, { title: "加一个索引", body: "订单表按 created_at 加索引。", priority: "normal" });
  const ranItem = await settleAuto(ran.item.id);
  assert.equal(ranItem.autoExecuted, true, "it started by itself");
  assert.equal(started.length, 1);
  await sleep(300);
  assert.equal(autoNotes().length, 0, "nothing is announced for a task that started on its own");

  // And one that was to start and could not — the default project taken away, so none can be
  // chosen — is announced, saying that it was meant to start.
  await autoChat.updateSettings({ defaultProject: "" });
  const unplaced = await autoPeer.send("task", autoChat.identity.id, { title: "还是没有项目", body: "x", priority: "normal" });
  const unplacedItem = await settleAuto(unplaced.item.id);
  assert.ok(unplacedItem.error, "it could not start");
  assert.equal(unplacedItem.status, "new", "and is back to waiting");
  await until(() => autoNotes().length === 1, "the owner is told of the one that could not start");
  assert.match(autoNotes()[0].content.text, /^📥 已验证的同事-后端 发来任务「还是没有项目」，本想自动开始，但没能起来：/, "and that it was meant to start");
});

test("a card's buttons do what they say: start with the chosen project, decline, answer a question — and the card is replaced by what became of it", async (t) => {
  // The press comes back over the long connection as card.action.trigger (see
  // FeishuBridge.answerCardAction) and is answered in the same frame with a toast and, where the
  // card is now out of date, the card as it should read — wrapped as Feishu takes it (shownCard);
  // the one on the message is replaced too (updateCard), so that a card does not go on offering
  // "start" for a task that is running.
  const { chat, fake, until, peer } = await boundWithNotify(t);
  const cardFor = (id) => cards(fake).find((card) => buttonsOf(card).some((element) => element.behaviors?.[0]?.value.t === id));

  // A task arrives: a card with the project chosen to begin with, "start" and "decline". A task
  // that names a project (its workspace hint) has that one chosen to begin with, as the panel's
  // dialog would; one that names none has "not in a project".
  const { item } = await peer.send("task", chat.identity.id, { title: "补一个空数据用例", body: "导出空订单时接口返回 500。", priority: "normal", workspaceHint: "W:\\demo" });
  await until(() => cardFor(item.id), "the task's card");
  const arrived = chat.inbox.find((entry) => entry.id === item.id);
  const messageId = arrived.feishuArrivedMessageId;
  assert.equal(projectDropdown(cardFor(item.id)).initial_option, "p-demo", "the project the task names is chosen to begin with");

  // "not in a project" picked on the dropdown: the card comes back with it chosen, and "start"
  // on that card — its value carries the project — is answered at once, opening a session taking
  // longer than Feishu waits for an answer, with the card saying the task is starting; the task
  // then runs in no project, and the card on the message is replaced with it as it is.
  const changed = await pressCard(fake, { messageId, openId: ZHANG, tag: "select_static", value: { t: item.id, a: "project" }, option: "none" });
  const card = shownCard(changed.response);
  assert.equal(projectDropdown(card)?.initial_option, "none", "the card came back with the project picked on it");
  const started = await pressCard(fake, { messageId, openId: ZHANG, value: buttonValue(card, "execute") });
  assert.equal(started.code, 200);
  assert.deepEqual(started.response?.toast, { type: "info", content: "正在开始执行…" }, "the press is answered at once");
  assert.match(shownCard(started.response)?.body?.elements?.at(-1)?.content ?? "", /状态：\*\*正在启动/, "and the card says the task is starting");
  await until(() => chat.inbox.find((entry) => entry.id === item.id).status === "running", "the task started from Feishu");
  const running = chat.inbox.find((entry) => entry.id === item.id);
  assert.equal(running.project?.projectId, null, "in no project, as chosen on the card");
  await until(
    () => /执行中/.test(fake.sent.filter((entry) => entry.kind === "update" && entry.message_id === messageId).at(-1)?.content?.body?.elements?.at(-1)?.content ?? ""),
    "the card on the message replaced, with the task as it is",
  );

  // Pressing "start" again on the old card (a press that was already on its way): nothing runs
  // twice; the press is told the task is already running.
  const again = await pressCard(fake, { messageId, openId: ZHANG, value: { t: item.id, a: "execute", p: "p-demo" } });
  assert.equal(again.response?.toast?.type, "info");
  assert.match(again.response?.toast?.content, /执行中/);
  assert.match(shownCard(again.response)?.body?.elements?.at(-1)?.content ?? "", /执行中/, "and shown the card as it is");
  assert.equal(chat.host.calls.filter(([name]) => name === "createSession").length, 1, "one session, not two");

  // Another task: "decline" on its card declines it, and the sender is told as from the panel.
  const second = await peer.send("task", chat.identity.id, { title: "再补一个", body: "x", priority: "normal" });
  await until(() => cardFor(second.item.id), "the second task's card");
  const secondId = chat.inbox.find((entry) => entry.id === second.item.id).feishuArrivedMessageId;
  const declined = await pressCard(fake, { messageId: secondId, openId: ZHANG, value: { t: second.item.id, a: "decline" } });
  assert.equal(chat.inbox.find((entry) => entry.id === second.item.id).status, "declined", "declined from Feishu");
  assert.equal(declined.response?.toast?.type, "success");
  await until(() => peer.outbox.find((entry) => entry.id === second.item.id)?.receipts?.some((entry) => entry.status === "declined"), "and the sender is told");
  // Decline answers in time where "start" does not, so this is the card Feishu used to be handed
  // bare — and refused with 200672 on the user's screen, after the decline had already taken.
  assert.match(shownCard(declined.response)?.body?.elements?.at(-1)?.content ?? "", /已拒绝/, "the card reads declined");

  // A question's options are buttons: one press answers, as a reply by number would (and the
  // question's card turns into "chosen", with the answer on it).
  const { item: asked } = await askFromPeer(chat, peer, { text: "先改哪一端？", options: ["前端", "后端"] });
  await until(() => cards(fake).some((card) => card.header.title.content === "❓ 等你选择"), "the question's card");
  const question = chat.outbox.find((entry) => entry.id === asked.id).thread.find((entry) => entry.options?.length);
  const picked = await pressCard(fake, { messageId: question.feishuMessageId, openId: ZHANG, value: { t: asked.id, a: "answer", q: question.id, o: 1 } });
  assert.equal(question.answer?.text, "后端", "answered by the press");
  assert.equal(picked.response?.toast?.content, "已记录：后端");
  const chosen = shownCard(picked.response);
  assert.equal(chosen?.header?.title?.content, "✅ 已选择", "the card now says it is answered");
  // ...shows which option was picked, and offers nothing more to press.
  assert.deepEqual(buttonsOf(chosen).map((button) => [button.text.content, button.type, button.disabled]), [["前端", "default", true], ["后端", "primary_filled", true]], "the option picked is the filled one, and every button is disabled");
  assert.match(chosen.body.elements.at(-1).content, /\*\*已选：\*\*后端/, "with the answer under them");
  // The card on the message is replaced as well (see feishuRefreshQuestionCard).
  await until(() => cardsOfMessage(fake, question.feishuMessageId).at(-1)?.header.title.content === "✅ 已选择", "the question's card on the message replaced");
  await until(() => peer.inbox.find((entry) => entry.id === asked.id)?.thread?.some((entry) => entry.answer?.text === "后端"), "and the answer reached the agent");

  // Pressing an option on the answered question's card again answers nothing more.
  const stale = await pressCard(fake, { messageId: question.feishuMessageId, openId: ZHANG, value: { t: asked.id, a: "answer", q: question.id, o: 0 } });
  assert.match(stale.response?.toast?.content ?? "", /已经答过/);
  assert.equal(question.answer?.text, "后端", "the first answer stands");

  // A stranger's press does nothing: the cards name tasks, and those are not theirs to act on.
  const stranger = await pressCard(fake, { messageId, openId: "ou_stranger0001", value: { t: item.id, a: "execute" } });
  assert.equal(stranger.response, null, "nothing is shown, nothing is done");

  // With reminders off, Feishu is not a way in: the press is told so and nothing is done.
  await chat.updateSettings({ feishuNotify: false });
  const third = await peer.send("task", chat.identity.id, { title: "第三个", body: "x", priority: "normal" });
  await sleep(300);
  const off = await pressCard(fake, { messageId: secondId, openId: ZHANG, value: { t: third.item.id, a: "decline" } });
  assert.equal(chat.inbox.find((entry) => entry.id === third.item.id).status, "new", "not declined");
  assert.match(off.response?.toast?.content ?? "", /没有开“通知飞书”/);
});

test("a task card follows its project dropdown: the sessions it offers are the chosen project's, and a press puts the task in the one picked, in that project", async (t) => {
  // The panel's "start" dialog has a second choice — a new session, or one of the project's
  // sessions — and so does the card. Which sessions there are depends on the project, so the
  // project dropdown stands outside the form and its choice comes back the moment it is made (a
  // dropdown in a form only speaks when the form is submitted): the card then comes back listing
  // that project's sessions, as the panel's dialog lists them once a project is picked.
  const { chat, fake, until, peer } = await boundWithNotify(t, { host: fakeHostWithSessions() });
  const cardFor = (id) => cards(fake).find((card) => buttonsOf(card).some((element) => element.behaviors?.[0]?.value.t === id));
  const messageOf = (id) => chat.inbox.find((entry) => entry.id === id).feishuArrivedMessageId;
  const taskOf = (id) => chat.inbox.find((entry) => entry.id === id);
  const formOf = (card) => card.body.elements.find((element) => element.tag === "form");
  const sessionLine = (card) => formOf(card)?.elements[0].content;
  const sessionChoices = (card) => dropdown(card, "session")?.options.map((option) => [option.value, option.text.content]);
  // The projects whose sessions the host was asked for. (It is also asked for all of them, with
  // no project, when it lists its projects: that is where it says which directory each is.)
  const askedFor = () => chat.host.calls.filter(([name, project]) => name === "listSessions" && project).map(([, project]) => project);
  const arrive = async (title) => {
    const { item } = await peer.send("task", chat.identity.id, { title, body: "x", priority: "normal", workspaceHint: "W:\\demo" });
    await until(() => cardFor(item.id), `${title}'s card`);
    return item;
  };
  /** Picks a project on the card's dropdown, as Feishu reports it: the element's own callback, the option in `option`. Returns what the press was answered with. */
  const pick = (id, option) => pressCard(fake, { messageId: messageOf(id), openId: ZHANG, tag: "select_static", value: { t: id, a: "project" }, option });

  // To begin with the project the task names is chosen, and its sessions are what is offered.
  const { id } = await arrive("补一个空数据用例");
  const card = cardFor(id);
  const project = projectDropdown(card);
  assert.deepEqual(project.options.map((option) => option.value), ["p-demo", "p-shop", "p-empty", "none"]);
  assert.equal(project.initial_option, "p-demo", "the project the task names is chosen to begin with");
  assert.deepEqual(project.behaviors, [{ type: "callback", value: { t: id, f: chat.identity.id, a: "project" } }], "a change on it is a press of its own, and the value names the machine that sent the card");
  assert.deepEqual(sessionChoices(card), [[NEW_SESSION, "新建会话"], ["sess_old1", "排查登录跳转（空闲）"]], "a new session, then the chosen project's sessions, and no other project's");
  assert.equal(dropdown(card, "session").initial_option, NEW_SESSION, "a new session is what a press starts, as in the panel's dialog");
  assert.equal(sessionLine(card), "**在哪个会话里执行**（demo）", "the line over them names the project they are of");
  assert.deepEqual(askedFor(), ["p-demo"], "the host was asked for that project's sessions alone");
  // The project dropdown stands outside the form; the session dropdown and the buttons are in it,
  // and the buttons are its submit buttons: a press carries what the session dropdown holds.
  const form = formOf(card);
  const buttons = nested(form.elements).filter((element) => element.tag === "button");
  assert.ok(!nested(form.elements).includes(project), "the project dropdown outside the form");
  assert.deepEqual(nested(form.elements).filter((element) => element.tag === "select_static").map((element) => element.name), ["session"], "the session dropdown in it, by the name its value comes back under");
  assert.ok(buttons.length === 3 && buttons.every((button) => button.form_action_type === "submit" && button.name), "and the buttons, each a named submit button");
  // Feishu tells the parts of a form apart by name, and wants each name the card's only one:
  // two alike, and what a press carries is lost.
  const names = elementsOf(card).map((element) => element.name).filter(Boolean);
  assert.deepEqual(names, ["task", "session", "start", "decline", "refresh"], "the form, its dropdown and its three buttons");
  assert.equal(new Set(names).size, names.length, "no two alike");
  // "start" carries the project the card was made for: the one its session list is of.
  assert.deepEqual(buttonValue(card, "execute"), { t: id, f: chat.identity.id, a: "execute", p: "p-demo" });

  // Another project picked on the dropdown: the card comes back with that project's sessions under
  // it, and nothing is started by the choosing.
  const reshowed = shownCard((await pick(id, "p-shop")).response);
  assert.equal(projectDropdown(reshowed).initial_option, "p-shop", "the card comes back with the project picked");
  assert.deepEqual(sessionChoices(reshowed), [[NEW_SESSION, "新建会话"], ["sess_busy", "正在改导出（运行中）"]], "and that project's sessions under it");
  assert.equal(sessionLine(reshowed), "**在哪个会话里执行**（shop）", "named as that project's");
  assert.deepEqual(buttonValue(reshowed, "execute"), { t: id, f: chat.identity.id, a: "execute", p: "p-shop" }, "and start now carries the project picked");
  assert.deepEqual(askedFor().at(-1), "p-shop", "the host was asked for that project's");
  assert.equal(taskOf(id).status, "new", "nothing is started by choosing a project");

  // "start" on the card as it now reads, with one of its sessions picked: the task is put in
  // that session, in the project the card listed it under. The press is answered at once; the
  // task runs a moment later.
  const picked = await pressCard(fake, { messageId: messageOf(id), openId: ZHANG, value: buttonValue(reshowed, "execute"), formValue: { session: "sess_busy" } });
  assert.equal(picked.response?.toast?.content, "正在开始执行…");
  await until(() => taskOf(id).status === "running", "started from Feishu");
  assert.equal(taskOf(id).sessionId, "sess_busy");
  assert.equal(taskOf(id).reusedSession, true, "in the session that already exists");
  assert.deepEqual(taskOf(id).project, { projectId: "p-shop", title: "shop" }, "in the project the card was made for");
  assert.deepEqual(chat.host.calls.filter(([name]) => name === "createSession"), [], "no session is created");
  assert.equal(chat.host.calls.find(([name]) => name === "sendToSession")?.[1].sessionId, "sess_busy", "the prompt goes to that session");

  // A session of another project than the card's — a press made to name one — is refused before
  // anything is sent to it, as it is from the panel (see executeInSession), and the task is put
  // back to waiting as any start that does not work is.
  const other = await arrive("别的项目里的会话");
  const forged = await pressCard(fake, { messageId: messageOf(other.id), openId: ZHANG, value: { t: other.id, a: "execute", p: "p-demo" }, formValue: { session: "sess_busy" } });
  assert.equal(forged.response?.toast?.content, "正在开始执行…");
  await until(() => taskOf(other.id).status === "new" && taskOf(other.id).error, "refused, and the task back to waiting");
  assert.match(taskOf(other.id).error, /not available on this host/);

  // A project with no sessions has no session dropdown — nothing to pick — and a press starts a
  // new session in it.
  const empty = await arrive("没有会话的项目");
  const bare = shownCard((await pick(empty.id, "p-empty")).response);
  assert.equal(projectDropdown(bare).initial_option, "p-empty");
  assert.equal(dropdown(bare, "session"), undefined, "no session dropdown");
  assert.deepEqual(askedFor().at(-1), "p-empty", "the host was asked, and had none");
  const created = await pressCard(fake, { messageId: messageOf(empty.id), openId: ZHANG, value: buttonValue(bare, "execute") });
  await until(() => taskOf(empty.id).status === "running", "started from Feishu");
  assert.equal(taskOf(empty.id).reusedSession, undefined, "a session of its own");
  assert.deepEqual(taskOf(empty.id).project, { projectId: "p-empty", title: "empty" }, "in the project picked for it");

  // "Not in a project" likewise: no session is offered, and a press starts a new one in no project.
  const loose = await arrive("不在项目里");
  const asked = askedFor().length;
  const none = shownCard((await pick(loose.id, "none")).response);
  assert.equal(dropdown(none, "session"), undefined, "no session dropdown");
  assert.equal(askedFor().length, asked, "the host is not asked for the sessions of no project");
  await pressCard(fake, { messageId: messageOf(loose.id), openId: ZHANG, value: buttonValue(none, "execute") });
  await until(() => taskOf(loose.id).status === "running", "started from Feishu");
  assert.deepEqual(taskOf(loose.id).project, { projectId: null, title: "" }, "in no project");
  assert.equal(chat.host.calls.filter(([name]) => name === "createSession").length, 2, "a new session each time");

  // The project picked on a card stays picked: "refresh" — and any card made for the task after
  // that — opens on it, not on the one the task names.
  const kept = await arrive("刷新");
  await pick(kept.id, "p-shop");
  const refreshed = await pressCard(fake, { messageId: messageOf(kept.id), openId: ZHANG, value: buttonValue(cardFor(kept.id), "refresh") });
  assert.equal(projectDropdown(shownCard(refreshed.response)).initial_option, "p-shop", "still the project picked on the card");

  // An option the dropdown does not offer is no choice: the card comes back on the project picked before.
  const odd = shownCard((await pick(kept.id, "p-nope")).response);
  assert.equal(projectDropdown(odd).initial_option, "p-shop", "the project picked before stands");

  // On the dropdown of a card for a task that no longer waits, the change is told so, as any press is.
  const late = await pick(id, "p-shop");
  assert.deepEqual(late.response?.toast, { type: "info", content: "这条任务已经是「执行中」了。" });
  assert.match(shownCard(late.response)?.body?.elements?.at(-1)?.content ?? "", /执行中/, "and shown the card as it is");

  // A host that cannot say just then: the change is acknowledged and the card stays as it was —
  // the project can be picked again.
  const realList = chat.host.listProjects;
  chat.host.listProjects = async () => {
    throw new Error("宿主忙");
  };
  const stuck = await pick(kept.id, "p-demo");
  chat.host.listProjects = realList;
  assert.deepEqual(stuck, { code: 200, response: {} }, "acknowledged, with no card to show");
  assert.equal(taskOf(kept.id).status, "new", "and nothing started");
});

test("a question's card is answered on the message whatever became of the press's own answer: a slow reply, or an answer given in the panel", async (t) => {
  // The new card rides back with the press only when the service answers within Feishu's three
  // seconds, and an answer goes on to the other party first, which can take longer. The card on
  // the message is replaced regardless (feishuRefreshQuestionCard) — it used to stay as it was,
  // buttons and all, whenever the press's answer was dropped (reported: nothing highlighted,
  // nothing disabled).
  const { chat, fake, until, peer } = await boundWithNotify(t);
  const openQuestion = async (text) => {
    const { item } = await askFromPeer(chat, peer, { text, options: ["前端", "后端"] });
    for (let i = 0; i < 40; i += 1) {
      const question = chat.outbox.find((entry) => entry.id === item.id)?.thread?.find((entry) => entry.options?.length);
      if (question?.feishuMessageId) return { item, question };
      await sleep(50);
    }
    assert.fail(`timed out waiting for the card of "${text}"`);
  };

  // The other party is slow to take the answer: the press is acknowledged with nothing to show.
  const slow = await openQuestion("先改哪一端？");
  const send = chat.send.bind(chat);
  chat.send = async (...args) => {
    await sleep(3500);
    return send(...args);
  };
  const pressed = await pressCard(fake, { messageId: slow.question.feishuMessageId, openId: ZHANG, value: { t: slow.item.id, a: "answer", q: slow.question.id, o: 1 } });
  assert.equal(pressed.code, 200, "the frame went back in time");
  assert.equal(pressed.response, null, "with nothing to show: the answer was not in yet");
  for (let i = 0; i < 100 && slow.question.answer?.text !== "后端"; i += 1) await sleep(50);
  assert.equal(slow.question.answer?.text, "后端", "the press still answered the question");
  delete chat.send;
  // ...and the card on the message is replaced once the answer is in.
  await until(() => cardsOfMessage(fake, slow.question.feishuMessageId).at(-1)?.header.title.content === "✅ 已选择", "the question's card on the message replaced");
  const answered = cardsOfMessage(fake, slow.question.feishuMessageId).at(-1);
  assert.deepEqual(buttonsOf(answered).map((button) => [button.text.content, button.type, button.disabled]), [["前端", "default", true], ["后端", "primary_filled", true]], "the option picked is the filled one, and every button is disabled");

  // Answered in the panel, not on Feishu: the card there reads the same.
  const panel = await openQuestion("先改哪一端（面板）？");
  await chat.writeThread(panel.item.id, { text: "前端", answerOf: panel.question.id });
  await until(() => cardsOfMessage(fake, panel.question.feishuMessageId).at(-1)?.header.title.content === "✅ 已选择", "the card replaced for an answer given in the panel");
  assert.deepEqual(buttonsOf(cardsOfMessage(fake, panel.question.feishuMessageId).at(-1)).map((button) => [button.text.content, button.type, button.disabled]), [["前端", "primary_filled", true], ["后端", "default", true]], "the option picked is the filled one, and every button is disabled");
});

test("what a press is answered with is in Feishu's form: the card wrapped as { type: raw, data }, or nothing to wrap", async (t) => {
  // Feishu refuses a response body it does not recognise — 200672 on the user's screen. The
  // service gives the card as its JSON; the bridge wraps it for the wire, here on its own.
  const fake = fakeFeishu();
  const dir = mkdtempSync(join(tmpdir(), "netchat-test-feishu-bridge-"));
  const card = { schema: "2.0", body: { elements: [{ tag: "markdown", content: "已拒绝" }] } };
  const bridge = new FeishuBridge({
    dir,
    logger: quiet,
    fetchImpl: fake.fetchImpl,
    connect: fake.connect,
    // Only the bridge is under test here, so the service's interceptors stand in as one function.
    onInbound: async ({ action }) =>
      action.value.a === "decline"
        ? { toast: { type: "success", content: "已拒绝" }, card }
        : action.value.a === "refresh"
          ? { card }
          : action.value.a === "execute"
            ? { toast: { type: "info", content: "已经在执行了" } }
            : action.value.a === "slow"
              ? (await sleep(3500), { toast: { type: "success", content: "太晚了" } })
              : null,
  });
  t.after(async () => {
    await bridge.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  await bridge.book.configure({ appId: fake.appId, appSecret: fake.appSecret });
  await bridge.start();
  assert.equal(bridge.state, "listening");

  const declined = await pressCard(fake, { messageId: "om_card_declined", value: { a: "decline" } });
  assert.deepEqual(declined, { code: 200, response: { toast: { type: "success", content: "已拒绝" }, card: { type: "raw", data: card } } }, "a toast and the card, the card under { type: raw, data }");
  // What Feishu reads off the frame itself, not through the helper: `data` is base64 of that JSON.
  const frame = fake.sockets.at(-1).out.map(decodeFrame).find((entry) => entry.headerMap.biz_rt !== undefined);
  assert.equal(frame.headerMap.biz_rt, "0");
  assert.deepEqual(JSON.parse(Buffer.from(JSON.parse(frame.payload.toString("utf8")).data, "base64").toString("utf8")), declined.response);

  const refreshed = await pressCard(fake, { messageId: "om_card_declined", value: { a: "refresh" } });
  assert.deepEqual(refreshed, { code: 200, response: { card: { type: "raw", data: card } } }, "a card on its own is wrapped the same way");
  const running = await pressCard(fake, { messageId: "om_card_declined", value: { a: "execute" } });
  assert.deepEqual(running, { code: 200, response: { toast: { type: "info", content: "已经在执行了" } } }, "a toast alone is not touched");
  const unanswered = await pressCard(fake, { messageId: "om_card_declined", value: { a: "unknown" } });
  assert.deepEqual(unanswered, { code: 200, response: null }, "a press the service has nothing to say to carries the code alone");
  // Feishu drops an answer later than three seconds: the service is given less than that, and a
  // press it is still working on goes back with the code alone — the press still took effect.
  const late = await pressCard(fake, { messageId: "om_card_declined", value: { a: "slow" } });
  assert.deepEqual(late, { code: 200, response: null }, "acknowledged in time, with nothing to show");
});

test("every press that reaches the machine is in the log as it arrives and with what it was answered, and so is one from an account not bound here", async (t) => {
  // A press that nothing happened for on the user's screen may never have reached this machine:
  // Feishu hands a callback to one of the app's clients. Whether it did is the first thing the
  // log has to answer. It held only the presses the service answered, so of "start only takes
  // after several presses" (reported) it could say how fast each press that arrived was dealt
  // with, and nothing about the rest.
  const lines = [];
  const { chat, fake, until, peer } = await boundWithNotify(t, { logger: { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) } });
  const { item } = await peer.send("task", chat.identity.id, { title: "记下来的", body: "x", priority: "normal" });
  await until(() => chat.inbox.find((entry) => entry.id === item.id)?.feishuArrivedMessageId, "the card");
  const messageId = chat.inbox.find((entry) => entry.id === item.id).feishuArrivedMessageId;
  const cardLines = () => lines.filter((line) => line.startsWith("feishu card:")).map((line) => line.replace(/in \d+ms/, "in Nms"));

  // A dropdown's change: which element, which option, and that it was answered with a card.
  await pressCard(fake, { messageId, openId: ZHANG, tag: "select_static", value: { t: item.id, a: "project" }, option: "none" });
  assert.deepEqual(cardLines(), [`feishu card: select_static none on ${messageId} by ou_zhang…`, `feishu card: select_static none on ${messageId} by ou_zhang… answered in Nms with a card`]);

  // A press from the owner on a card of theirs that no longer waits: the act is on the line.
  await chat.respond(item.id, "decline", { text: "在面板里拒绝" });
  lines.length = 0;
  await pressCard(fake, { messageId, openId: ZHANG, value: { t: item.id, a: "execute", p: "none" } });
  assert.deepEqual(cardLines(), [`feishu card: button execute on ${messageId} by ou_zhang…`, `feishu card: button execute on ${messageId} by ou_zhang… answered in Nms with a card`]);

  // A press of someone not bound here is logged as that, by the service: on another machine of
  // the same bot, this is what a press Feishu handed to the wrong installation looks like.
  lines.length = 0;
  await pressCard(fake, { messageId, openId: "ou_stranger0001", value: { t: item.id, a: "execute", p: "none" } });
  assert.deepEqual(cardLines(), [
    `feishu card: button execute on ${messageId} by ou_stran…`,
    `feishu card: button execute on ${messageId} is from an account not bound here; nothing done`,
    `feishu card: button execute on ${messageId} by ou_stran… answered in Nms with nothing to show`,
  ]);
});

test("start on a card is answered at once even while the host is slow to open the session, and a second press meanwhile starts nothing twice", async (t) => {
  // Opening a session can take longer than Feishu's three seconds. The press used to be answered
  // when it was open — past the limit, so nothing showed and the press was pressed again.
  const { chat, fake, until, peer } = await boundWithNotify(t);
  const { item } = await peer.send("task", chat.identity.id, { title: "慢的", body: "x", priority: "normal" });
  await until(() => chat.inbox.find((entry) => entry.id === item.id)?.feishuArrivedMessageId, "the card");
  const messageId = chat.inbox.find((entry) => entry.id === item.id).feishuArrivedMessageId;
  // Make the host slow on purpose: it takes longer than Feishu waits to open a session.
  const host = chat.host;
  const realCreate = host.createSession;
  host.createSession = async (args) => {
    await sleep(3500);
    return realCreate(args);
  };
  const pressed = await pressCard(fake, { messageId, openId: ZHANG, value: { t: item.id, a: "execute", p: "p-demo" } });
  assert.equal(pressed.code, 200);
  assert.equal(pressed.response?.toast?.content, "正在开始执行…", "answered at once, whatever the host is doing");
  assert.match(shownCard(pressed.response)?.body?.elements?.at(-1)?.content ?? "", /状态：\*\*正在启动/, "and the card says the task is starting");
  // Pressed again while the host is still at it: told it is already starting.
  const again = await pressCard(fake, { messageId, openId: ZHANG, value: { t: item.id, a: "execute", p: "p-demo" } });
  assert.deepEqual(again.response?.toast, { type: "info", content: "这条任务已经是「正在启动」了。" });
  assert.match(shownCard(again.response)?.body?.elements?.at(-1)?.content ?? "", /正在启动/);
  // The session is opened after the slow host answers — once.
  for (let i = 0; i < 200 && chat.inbox.find((entry) => entry.id === item.id)?.status !== "running"; i += 1) await sleep(50);
  assert.equal(chat.inbox.find((entry) => entry.id === item.id)?.status, "running", "the first press took effect");
  assert.equal(host.calls.filter(([name]) => name === "createSession").length, 1, "one session, not two");
  await until(
    () => /执行中/.test(fake.sent.filter((entry) => entry.kind === "update" && entry.message_id === messageId).at(-1)?.content?.body?.elements?.at(-1)?.content ?? ""),
    "and the card on the message says so",
  );
  host.createSession = realCreate;
});

test("a start from a card that does not work puts the card back and says why, as that press was answered already", async (t) => {
  const { chat, fake, until, peer } = await boundWithNotify(t, { host: fakeHostWithSessions() });
  const cardFor = (id) => cards(fake).find((card) => buttonsOf(card).some((element) => element.behaviors?.[0]?.value.t === id));
  const messageOf = (id) => chat.inbox.find((entry) => entry.id === id).feishuArrivedMessageId;
  const cardOnMessage = (id) => cardsOfMessage(fake, messageOf(id)).at(-1);
  const said = () => feishuTexts(fake).at(-1) ?? "";
  const arrive = async (title) => {
    const { item } = await peer.send("task", chat.identity.id, { title, body: "x", priority: "normal", workspaceHint: "W:\\demo" });
    await until(() => cardFor(item.id), `${title}'s card`);
    return item;
  };

  // The host cannot make the session. The press could not know that: it is answered as any start
  // is. What then: the task is back to waiting with what went wrong on it, as a start from the
  // panel leaves it; the card offers "start" again; and the reason is said in the chat, the
  // press's own toast having been spent on "starting".
  const host = chat.host;
  const realCreate = host.createSession;
  host.createSession = async () => {
    throw new Error("磁盘已满");
  };
  const { id } = await arrive("建不出会话");
  const pressed = await pressCard(fake, { messageId: messageOf(id), openId: ZHANG, value: { t: id, a: "execute", p: "p-demo" } });
  assert.equal(pressed.response?.toast?.content, "正在开始执行…");
  await until(() => chat.inbox.find((entry) => entry.id === id).status === "new", "the task is back to waiting");
  assert.equal(chat.inbox.find((entry) => entry.id === id).error, "磁盘已满", "with what went wrong on it");
  await until(() => buttonsOf(cardOnMessage(id)).length === 3, "the card on the message offers start again");
  await until(() => /^❗ 没能开始「/.test(said()), "the reason said in the chat");
  assert.equal(said(), "❗ 没能开始「建不出会话」：磁盘已满\n可以在卡片上再试一次，或到 NetChat 面板里操作。");
  host.createSession = realCreate;

  // A start refused before it began — a session the card offered that the host no longer has —
  // is put back the same way rather than left "starting" for good.
  const gone = await arrive("会话没了");
  const refused = await pressCard(fake, { messageId: messageOf(gone.id), openId: ZHANG, value: { t: gone.id, a: "execute", p: "p-demo" }, formValue: { session: "sess_gone" } });
  assert.equal(refused.response?.toast?.content, "正在开始执行…");
  await until(() => chat.inbox.find((entry) => entry.id === gone.id).status === "new", "not left starting");
  assert.match(chat.inbox.find((entry) => entry.id === gone.id).error ?? "", /not available on this host/);
  await until(() => buttonsOf(cardOnMessage(gone.id)).length === 3, "the card offers start again");
  assert.match(said(), /^❗ 没能开始「会话没了」：.*not available on this host\n可以在卡片上再试一次，或到 NetChat 面板里操作。$/);
});

test("what the other party writes in a task's thread is pointed to on Feishu, in a hundred characters", async (t) => {
  // The note is a pointer, not the message: who said what, in a task's thread, cut to a
  // hundred characters with where to read it all. (A question with choices is the reminder it
  // always was, and is not also a note.)
  const { chat, fake, until, peer } = await boundWithNotify(t);
  const { item } = await chat.send("task", peer.identity.id, { title: "改购物车结算逻辑", body: "b", priority: "normal" });
  await sleep(300);
  const received = peer.inbox.find((entry) => entry.id === item.id);
  const notes = () => messages(fake).filter((entry) => /^💬/.test(String(entry.content?.text ?? "")));

  await peer.respond(received.id, "reply", { text: "结算金额要四舍五入到分。" });
  await until(() => notes().length === 1, "the note sent");
  const short = notes()[0].content.text;
  assert.equal(short, "💬 张三-前端 在任务「改购物车结算逻辑」里说：\n结算金额要四舍五入到分。\n\n全文在 NetChat 面板的任务详情里；回复请到面板里发。", "who, in which task, what they said, and where to read it");
  // Whether it went out, and which Feishu message it was, is kept on the message: nothing is
  // matched to it, but "was it told?" has to be answerable afterwards.
  const noted = chat.outbox.find((entry) => entry.id === item.id).thread.find((entry) => entry.text === "结算金额要四舍五入到分。");
  assert.ok(noted.feishuNotedAt, "when it was noted");
  assert.equal(noted.feishuNoteMessageId, notes()[0].message_id, "and the id Feishu gave that note");
  assert.equal(noted.feishuNoteFailed, null, "and no failure recorded");

  // A long one is cut to a hundred characters, with an ellipsis; the task line stays whole.
  const long = "这一条很长。".repeat(40);
  await peer.respond(received.id, "reply", { text: long });
  await until(() => notes().length === 2, "the long note sent");
  const cut = notes()[1].content.text;
  const shown = cut.split("\n")[1];
  assert.equal(shown.length, C.FEISHU_NOTE_CHARS, `the message part is ${shown.length} characters`);
  assert.ok(shown.endsWith("…"), "cut, and saying so");
  assert.ok(cut.startsWith("💬 张三-前端 在任务「改购物车结算逻辑」里说：\n"), "the task line stays whole");
  assert.ok(cut.endsWith("\n\n全文在 NetChat 面板的任务详情里；回复请到面板里发。"), "and says where to read it all");

  // A question with choices is the reminder, not a note: nothing with 💬 for it.
  const before = notes().length;
  await peer.respond(received.id, "reply", { text: "用银行家舍入吗？", options: ["是", "否"] });
  await until(() => chat.openSentQuestions().length === 1, "the question to arrive");
  await sleep(200);
  assert.equal(notes().length, before, "a question is the reminder, not also a note");
  // The reminder is a card with the choices as buttons (see NetChat.questionCard).
  assert.equal(cards(fake).at(-1)?.header?.title?.content, "❓ 等你选择", "it is the reminder");
  assert.ok(!feishuTexts(fake).at(-1)?.includes("💬"), "and not a note");

  // With reminders off, nothing is pointed to.
  await chat.updateSettings({ feishuNotify: false });
  const off = notes().length;
  await peer.respond(received.id, "reply", { text: "关掉提醒之后说的" });
  await sleep(300);
  assert.equal(notes().length, off, "notify off: no notes either");
});
