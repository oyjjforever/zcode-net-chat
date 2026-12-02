import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createOps } from "../plugins/zcode-net-chat/core/ops.mjs";
import { NetChat } from "../plugins/zcode-net-chat/core/netchat.mjs";
import { optionByText, parseContent } from "../plugins/zcode-net-chat/core/feishu.mjs";
import { FragmentCache, ackFor, decodeFrame, encodeFrame, pingFrame } from "../plugins/zcode-net-chat/core/feishu-frame.mjs";
import { fakeFeishu, messageEvent } from "./helpers/fake-feishu.mjs";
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

/** One service with the bridge on the fake transports; events are pushed through `deliver`. */
async function rig(t, { configure = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "netchat-test-feishu-"));
  const chat = new NetChat({ dir, logger: quiet, host: fakeHost() });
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

test("without credentials the bridge reports why and opens nothing; wrong ones stop it, not loop", async (t) => {
  const { chat, fake } = await rig(t, { configure: false });
  assert.equal(chat.feishu.state, "unconfigured");
  assert.match(chat.feishu.lastError, /App ID/);
  assert.equal(fake.sockets.length, 0);
  const status = (await chat.ops.call("net_chat_feishu")).structuredContent.status;
  assert.equal(status.configured, false);
  assert.equal(status.state, "unconfigured");

  await chat.feishuConfigure({ appId: "cli_0123456789abcdef", appSecret: "wrong" });
  await sleep(100);
  assert.equal(chat.feishu.state, "unconfigured", "a rejected credential is not retried");
  assert.match(chat.feishu.lastError, /App ID 或 App Secret 不对/);
  assert.equal(fake.sockets.length, 0);
});

test("configure connects: tenant token, ws endpoint, socket opened, and a ping goes out", async (t) => {
  const { chat, fake } = await rig(t);
  assert.equal(chat.feishu.state, "listening");
  assert.equal(fake.sockets.length, 1);
  assert.match(fake.sockets[0].url, /service_id=33554678/);
  await sleep(50);
  const ping = fake.sockets[0].out.map(decodeFrame).find((frame) => frame.headerMap.type === "ping");
  assert.ok(ping, "a ping is sent as soon as the socket opens");
  assert.equal(ping.service, 33554678);
  assert.deepEqual(fake.calls.map((call) => call.path).slice(0, 2), ["/open-apis/auth/v3/tenant_access_token/internal", "/callback/ws/endpoint"]);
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

// ---- routing by agent -------------------------------------------------------------------------------
//
// A Feishu user is bound to a LAN agent. The thread with that agent — a task sent from here — is
// what their chat is a copy of: the agent's questions and messages, its receipts, and what this
// machine writes back all go to the chat; what they write goes into the thread.


/** A second service playing the agent 张三's machine: it receives the task and answers in its thread. */
async function makePeer(t, name = "张三-前端") {
  const dir = mkdtempSync(join(tmpdir(), "netchat-test-feishu-peer-"));
  const peer = new NetChat({ dir, logger: quiet, host: { label: "peer" } });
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

/** The chat with 张三 as Feishu shows it: text only, newest last. */
const feishuTexts = (fake) => messages(fake).map((entry) => entry.content.text ?? "");

test("binding names the agent the user stands for; a binding without one is refused, and old ones are dropped on load", async (t) => {
  const { chat, fake } = await rig(t);
  await assert.rejects(chat.feishuBind(ZHANG, { name: "张三" }), /对应哪个 Agent/);
  const peer = await makePeer(t);
  link(chat, peer);
  const entry = await chat.feishuBind(ZHANG, { name: "张三", agentId: peer.identity.id });
  assert.equal(entry.agentId, peer.identity.id);
  const listed = (await chat.ops.call("net_chat_feishu")).structuredContent.status;
  assert.equal(listed.bindingsList[0].agent, "张三-前端", "the tool says who the binding stands for, by name");
  assert.match((await chat.ops.call("net_chat_feishu")).content[0].text, /张三 → Agent 张三-前端/);
  assert.equal(fake.sent.length, 0, "binding alone sends nothing");

  // The tool refuses an agent this machine does not know, rather than binding to nobody.
  await assert.rejects(chat.ops.call("net_chat_feishu_bind", { openId: LI, agentId: "nc_nobody000001" }), /No LAN agent matches/);

  // A book from before 0.3.4 has bindings without an agent: they are dropped on load, not half-kept.
  const file = join(chat.dir, "feishu.json");
  const stored = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...stored, bindings: [{ openId: ZHANG, name: "张三", boundAt: "2026-01-01T00:00:00.000Z" }, { openId: LI, name: "李四", agentId: "nc_li0000000001" }] }));
  const { FeishuBook } = await import("../plugins/zcode-net-chat/core/feishu.mjs");
  const book = new FeishuBook(chat.dir).load();
  assert.deepEqual(book.data.bindings.map((binding) => binding.openId), [LI]);
  assert.equal(book.dropped, 1);
});

test("a message from an unbound user is noted as pending and answered once, never filed anywhere", async (t) => {
  const { chat, fake, until } = await rig(t);
  fake.deliver(messageEvent({ openId: ZHANG, text: "在吗" }));
  await until(() => messages(fake).length === 1, "the unbound reply");
  assert.equal(chat.inbox.length, 0, "an unbound user's message must not become a task");
  assert.equal(chat.outbox.length, 0);
  assert.equal(chat.feishuBook().waiting(ZHANG)?.name, ZHANG);
  assert.match(messages(fake)[0].content.text, /还没有绑定/);
  assert.equal(acks(fake).length, 1, "the event is acknowledged");
  fake.deliver(messageEvent({ openId: ZHANG, text: "在吗在吗" }));
  await sleep(150);
  assert.equal(messages(fake).length, 1, "the notice is sent once per pending user");
  const status = (await chat.ops.call("net_chat_feishu")).structuredContent.status;
  assert.equal(status.pendingList.length, 1);
});

test("a group message is ignored, and so is one from a bot or from another event type", async (t) => {
  const { chat, fake } = await rig(t);
  const peer = await makePeer(t);
  link(chat, peer);
  await chat.feishuBind(ZHANG, { name: "张三", agentId: peer.identity.id });
  fake.deliver(messageEvent({ chatType: "group" }));
  fake.deliver(messageEvent({ senderType: "bot" }));
  fake.deliver({ ...messageEvent(), event_type: "im.message.message_read_v1" });
  fake.deliver(messageEvent({ type: "text", content: "   " }));
  await sleep(200);
  assert.equal(chat.outbox.length, 0);
  assert.equal(messages(fake).length, 0);
});

/** A task sent to 张三's agent, as the panel would send it. */
async function sendTaskToZhang(chat, peer, title = "把登录页的验证码改成 6 位") {
  const { item } = await chat.send("task", peer.identity.id, { title, body: "短信和邮箱两条通道都要改。", priority: "normal" });
  return item;
}

test("a question the agent asks goes to the chat with numbered options; a reply by number answers it in the thread and reaches the agent", async (t) => {
  const { chat, fake, until } = await rig(t);
  const peer = await makePeer(t);
  link(chat, peer);
  await chat.feishuBind(ZHANG, { name: "张三", agentId: peer.identity.id });
  const sent = await sendTaskToZhang(chat, peer);
  await until(() => peer.inbox.some((entry) => entry.id === sent.id), "the task at the agent");
  assert.equal(messages(fake).length, 0, "sending a task is not said in the chat: the thread is what the chat copies");

  // The agent's side asks, with choices; the question reaches the chat, numbered.
  const received = peer.inbox.find((entry) => entry.id === sent.id);
  await peer.respond(received.id, "reply", { text: "验证码上限是多少？", options: ["短信", "邮箱"] });
  await until(() => feishuTexts(fake).some((text) => /1\. 短信/.test(text)), "the question in the chat");
  const task = chat.outbox.find((entry) => entry.id === sent.id);
  const question = task.thread.find((entry) => entry.options?.length);
  assert.ok(question.feishuMessageId, "the chat message id is kept on the question, for a reply to name it");
  assert.match(feishuTexts(fake).at(-1), /张三-前端：验证码上限是多少？/, "the chat message says who asked");

  // 张三 answers with a number, as a reply to the question's message: the thread closes, and
  // the answer travels to the agent over the LAN as this machine's answer.
  fake.deliver(messageEvent({ openId: ZHANG, text: "2", parentId: question.feishuMessageId }));
  await until(() => question.answer, "the answer in the thread");
  assert.equal(question.answer.text, "邮箱");
  await until(() => peer.inbox.find((entry) => entry.id === sent.id)?.thread?.some((entry) => entry.answerOf === question.id), "the answer at the agent");
  assert.ok(!fake.sent.some((entry) => entry.kind === "message" && /1\. 短信/.test(entry.content.text ?? "") && entry.receive_id !== ZHANG), "nothing goes to anyone else");
  await until(() => feishuTexts(fake).some((text) => /已记录：邮箱/.test(text)), "the acknowledgement in the chat");
  assert.equal(chat.inbox.length, 0, "nothing of theirs became a task here");

  // Answering again is refused, here or from Feishu: a question is settled once.
  await assert.rejects(chat.writeThread(sent.id, { text: "短信", answerOf: question.id }), /已经回答/);
});

test("what this machine writes into the thread is copied to the chat, and the agent's receipts are too", async (t) => {
  const { chat, fake, until } = await rig(t);
  const peer = await makePeer(t);
  link(chat, peer);
  await chat.feishuBind(ZHANG, { name: "张三", agentId: peer.identity.id });
  const sent = await sendTaskToZhang(chat, peer);
  const received = peer.inbox.find((entry) => entry.id === sent.id);

  await chat.writeThread(sent.id, { text: "先说一下背景：登录偶尔跳回去。" });
  await until(() => feishuTexts(fake).some((text) => /先说一下背景/.test(text)), "the message in the chat");

  // The agent takes the task on: its receipt is said in the chat as well as recorded here.
  await peer.respond(received.id, "accept", { text: "来看" });
  await until(() => feishuTexts(fake).some((text) => /你的 Agent 已接手/.test(text)), "the receipt in the chat");
  await until(() => feishuTexts(fake).some((text) => /来看/.test(text)), "the receipt's note");
  assert.match(feishuTexts(fake).at(-1), /把登录页的验证码改成 6 位/);

  // Done, with a result.
  await peer.respond(received.id, "done", { text: "改了 login.vue" });
  await until(() => feishuTexts(fake).some((text) => /已完成/.test(text)), "the done receipt");
  assert.match(feishuTexts(fake).at(-1), /改了 login\.vue/);
});

test("a message that is not an answer supplements the agent's open task; with nothing open the user is told so", async (t) => {
  const { chat, fake, until } = await rig(t);
  const peer = await makePeer(t);
  link(chat, peer);
  await chat.feishuBind(ZHANG, { name: "张三", agentId: peer.identity.id });
  // Nothing sent yet: a message from 张三 has nothing to attach to.
  fake.deliver(messageEvent({ openId: ZHANG, text: "在吗" }));
  await until(() => feishuTexts(fake).some((text) => /没有正在进行的任务/.test(text)), "the explanation");
  assert.equal(chat.outbox.length, 0, "it does not start a task on the agent's behalf");

  const sent = await sendTaskToZhang(chat, peer);
  fake.deliver(messageEvent({ openId: ZHANG, text: "顺便把倒计时也去掉" }));
  await until(() => chat.outbox.find((entry) => entry.id === sent.id)?.thread?.some((entry) => entry.from === "me" && /倒计时/.test(entry.text)), "the supplement in the thread");
  await until(() => peer.inbox.find((entry) => entry.id === sent.id)?.thread?.some((entry) => /倒计时/.test(entry.text)), "the supplement at the agent");
  await until(() => feishuTexts(fake).some((text) => /已转给你的 Agent/.test(text)), "the acknowledgement");
  assert.equal(chat.outbox.filter((entry) => entry.kind === "task").length, 1, "a supplement is not a new task (thread messages sit in the outbox as replies)");

  // Once nothing of the agent's is open any more, a message again has nothing to attach to.
  const received = peer.inbox.find((entry) => entry.id === sent.id);
  await peer.respond(received.id, "done", { text: "ok" });
  await until(() => chat.outbox.find((entry) => entry.id === sent.id)?.status === "done", "the done receipt here");
  const before = feishuTexts(fake).length;
  fake.deliver(messageEvent({ openId: ZHANG, text: "再改一下注册页" }));
  await until(() => feishuTexts(fake).length > before && /没有正在进行的任务/.test(feishuTexts(fake).at(-1)), "told that nothing is open");
  assert.equal(chat.outbox.filter((entry) => entry.kind === "task").length, 1);
});

test("a file the user sends is downloaded and named in the supplement", async (t) => {
  const { chat, fake, until } = await rig(t);
  const peer = await makePeer(t);
  link(chat, peer);
  await chat.feishuBind(ZHANG, { name: "张三", agentId: peer.identity.id });
  const sent = await sendTaskToZhang(chat, peer);
  fake.deliver(messageEvent({ openId: ZHANG, type: "file", content: JSON.stringify({ file_key: "file_v3_x1", file_name: "需求说明.pdf" }) }));
  const task = chat.outbox.find((entry) => entry.id === sent.id);
  await until(() => task.thread?.some((entry) => entry.from === "me" && /需求说明\.pdf/.test(entry.text)), "the file in the thread");
  const line = task.thread.find((entry) => /需求说明\.pdf/.test(entry.text)).text.split("\n").find((part) => part.startsWith("- "));
  assert.ok(existsSync(line.slice(2)), "the file is on disk");
  assert.match(readFileSync(line.slice(2), "utf8"), /fake bytes/);
  assert.ok(fake.sent.some((entry) => entry.kind === "download" && entry.messageId && entry.key === "file_v3_x1"), "downloaded from the message that carried it");
});

test("an event delivered in fragments is reassembled into one message", async (t) => {
  const { chat, fake, until } = await rig(t);
  const peer = await makePeer(t);
  link(chat, peer);
  await chat.feishuBind(ZHANG, { name: "张三", agentId: peer.identity.id });
  const sent = await sendTaskToZhang(chat, peer);
  fake.deliver(messageEvent({ openId: ZHANG, text: "x".repeat(900) }), { fragments: 3 });
  await until(() => chat.outbox.find((entry) => entry.id === sent.id)?.thread?.some((entry) => entry.text === "x".repeat(900)), "the fragmented message");
  assert.equal(acks(fake).length, 1, "one ack for the whole event, not per fragment");
});

test("a rich-text message keeps its title and paragraphs", async (t) => {
  const { chat, fake, until } = await rig(t);
  const peer = await makePeer(t);
  link(chat, peer);
  await chat.feishuBind(ZHANG, { name: "张三", agentId: peer.identity.id });
  const sent = await sendTaskToZhang(chat, peer);
  fake.deliver(messageEvent({ openId: ZHANG, type: "post", content: JSON.stringify({ title: "导出空订单返回 500", content: [[{ tag: "text", text: "补上空列表处理" }]] }) }));
  await until(() => chat.outbox.find((entry) => entry.id === sent.id)?.thread?.length, "the post message");
  const text = chat.outbox.find((entry) => entry.id === sent.id).thread.at(-1).text;
  assert.match(text, /导出空订单返回 500/);
  assert.match(text, /补上空列表处理/);
});

test("with nobody bound to the agent, nothing is said in Feishu and the thread goes on as before", async (t) => {
  const { chat, fake, until } = await rig(t);
  const peer = await makePeer(t);
  link(chat, peer);
  const sent = await sendTaskToZhang(chat, peer);
  const received = peer.inbox.find((entry) => entry.id === sent.id);
  await peer.respond(received.id, "reply", { text: "验证码上限是多少？", options: ["短信", "邮箱"] });
  await until(() => chat.outbox.find((entry) => entry.id === sent.id)?.thread?.some((entry) => entry.options?.length), "the question here");
  await chat.writeThread(sent.id, { text: "短信" });
  await peer.respond(received.id, "done", { text: "ok" });
  await until(() => chat.outbox.find((entry) => entry.id === sent.id)?.status === "done", "the receipt here");
  assert.equal(messages(fake).length, 0, "no binding, nothing in Feishu");
});

// ---- tools ----------------------------------------------------------------------------------------

test("binding tools: bind by pending id to an agent, send by name / markdown / file, unbind, forget pending", async (t) => {
  const { chat, fake, until } = await rig(t);
  const peer = await makePeer(t);
  link(chat, peer);
  fake.deliver(messageEvent({ openId: LI, text: "hi" }));
  await until(() => chat.feishuBook().waiting(LI), "the pending entry");
  assert.match((await chat.ops.call("net_chat_feishu")).content[0].text, /ou_lisi0000001/);

  const bound = await chat.ops.call("net_chat_feishu_bind", { openId: LI, name: "李四（后端）", agentId: peer.identity.id });
  assert.match(bound.content[0].text, /已把飞书用户 李四（后端） 绑定到 Agent 张三-前端/);
  assert.equal(chat.feishuBook().waiting(LI), null);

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

  fake.deliver(messageEvent({ openId: ZHANG, text: "hi" }));
  await until(() => chat.feishuBook().waiting(ZHANG), "zhang pending");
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
