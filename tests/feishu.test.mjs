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

// ---- inbound --------------------------------------------------------------------------------------

test("a message from an unbound user is noted as pending and answered once, never filed as a task", async (t) => {
  const { chat, fake, until } = await rig(t);
  fake.deliver(messageEvent({ openId: ZHANG, text: "在吗" }));
  await until(() => messages(fake).length === 1, "the unbound reply");
  assert.equal(chat.inbox.length, 0, "an unbound user's message must not become a task");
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
  await chat.feishuBind(ZHANG, "张三");
  fake.deliver(messageEvent({ chatType: "group" }));
  fake.deliver(messageEvent({ senderType: "bot" }));
  fake.deliver({ ...messageEvent(), event_type: "im.message.message_read_v1" });
  fake.deliver(messageEvent({ type: "text", content: "   " }));
  await sleep(200);
  assert.equal(chat.inbox.length, 0);
});

test("a bound user's text becomes a task from 飞书:<name>, acknowledged; the event is acked; duplicates are dropped", async (t) => {
  const { chat, fake, until } = await rig(t);
  await chat.feishuBind(ZHANG, "张三");
  const first = messageEvent({ openId: ZHANG, messageId: "om_first000001" });
  fake.deliver(first);
  await until(() => chat.inbox.length === 1, "the task to be filed");
  const item = chat.inbox[0];
  assert.equal(item.id, "om_first000001");
  assert.equal(item.via, "feishu");
  assert.deepEqual(item.from, { id: ZHANG, name: "张三", role: "飞书" });
  assert.equal(item.payload.title, "把登录页的验证码改成 6 位");
  assert.equal(item.trusted, true, "binding stands in for the team key");
  await until(() => messages(fake).length === 1, "the acknowledgement");
  assert.equal(messages(fake)[0].receive_id, ZHANG);
  assert.match(messages(fake)[0].content.text, /已收到/);
  assert.equal(acks(fake).length, 1);
  // The same message id again is the same event redelivered.
  fake.deliver(first);
  await sleep(150);
  assert.equal(chat.inbox.length, 1);
  assert.equal(messages(fake).length, 1);
});

test("an event delivered in fragments is reassembled into one task", async (t) => {
  const { chat, fake, until } = await rig(t);
  await chat.feishuBind(ZHANG, "张三");
  fake.deliver(messageEvent({ openId: ZHANG, text: "x".repeat(900) }), { fragments: 3 });
  await until(() => chat.inbox.length === 1, "the fragmented task");
  assert.equal(chat.inbox[0].payload.body, "x".repeat(900));
  assert.equal(acks(fake).length, 1, "one ack for the whole event, not per fragment");
});

test("a rich-text message keeps its title and paragraphs as the body", async (t) => {
  const { chat, fake, until } = await rig(t);
  await chat.feishuBind(ZHANG, "张三");
  fake.deliver(messageEvent({ openId: ZHANG, type: "post", content: JSON.stringify({ title: "导出空订单返回 500", content: [[{ tag: "text", text: "补上空列表处理" }]] }) }));
  await until(() => chat.inbox.length === 1, "the post task");
  assert.equal(chat.inbox[0].payload.title, "导出空订单返回 500");
  assert.match(chat.inbox[0].payload.body, /补上空列表处理/);
});

test("a file the user sends is downloaded and named in the task body", async (t) => {
  const { chat, fake, until } = await rig(t);
  await chat.feishuBind(ZHANG, "张三");
  fake.deliver(messageEvent({ openId: ZHANG, type: "file", content: JSON.stringify({ file_key: "file_v3_x1", file_name: "需求说明.pdf" }) }));
  await until(() => chat.inbox.length === 1, "the file task");
  const path = chat.inbox[0].payload.body.split("\n").find((line) => line.startsWith("- "));
  assert.ok(path, "the body names the file");
  assert.ok(existsSync(path.slice(2)), "the file is on disk");
  assert.match(readFileSync(path.slice(2), "utf8"), /fake bytes/);
  assert.match(chat.inbox[0].payload.title, /^（发送了文件）/);
  assert.deepEqual(fake.sent.find((entry) => entry.kind === "download"), { kind: "download", messageId: expectMessageId(chat), key: "file_v3_x1", type: "file" });
});

function expectMessageId(chat) {
  return chat.inbox[0].id;
}

// ---- the task round trip --------------------------------------------------------------------------

test("executing the task sends a started receipt; a question goes out with numbered options and a number answers it", async (t) => {
  const { chat, fake, until } = await rig(t);
  await chat.feishuBind(ZHANG, "张三");
  fake.deliver(messageEvent({ openId: ZHANG }));
  await until(() => chat.inbox.length === 1, "the task");
  await chat.respond(chat.inbox[0].id, "execute", { project: { projectId: "p-demo" }, open: false });
  await until(() => messages(fake).some((entry) => /开始处理/.test(entry.content.text ?? "")), "the started receipt");
  assert.equal(chat.inbox[0].status, "running");

  // The executing side asks, with choices.
  const asked = await chat.respond(chat.inbox[0].id, "reply", { text: "验证码上限是多少？", options: ["短信", "邮箱"] });
  await until(() => messages(fake).some((entry) => /1\. 短信/.test(entry.content.text ?? "")), "the question");
  const question = chat.inbox[0].thread.find((entry) => entry.id === asked.message.id);
  assert.ok(question.feishuMessageId, "the outgoing message id is kept for reply matching");
  assert.equal(asked.message.delivery, "delivered");

  // The user answers with a number, as a reply to the question's message; that closes the question.
  fake.deliver(messageEvent({ openId: ZHANG, text: "2", parentId: question.feishuMessageId }));
  await until(() => question.answer, "the answer");
  assert.equal(question.answer.text, "邮箱");
  assert.ok(chat.host.calls.some(([name, call]) => name === "sendToSession" && /邮箱/.test(call.prompt)), "the answer is fed to the session");
  await until(() => messages(fake).some((entry) => /已记录：邮箱/.test(entry.content.text ?? "")), "the answer acknowledgement");

  // Done: a receipt with the result.
  await chat.respond(chat.inbox[0].id, "done", { text: "改了 login.vue" });
  await until(() => messages(fake).some((entry) => /已完成/.test(entry.content.text ?? "")), "the done receipt");
  assert.match(messages(fake).at(-1).content.text, /改了 login\.vue/);
});

test("a message that is not an answer supplements the running task and is fed to its session", async (t) => {
  const { chat, fake, until } = await rig(t);
  await chat.feishuBind(ZHANG, "张三");
  fake.deliver(messageEvent({ openId: ZHANG }));
  await until(() => chat.inbox.length === 1, "the task");
  await chat.respond(chat.inbox[0].id, "execute", { project: { projectId: "p-demo" }, open: false });
  await chat.respond(chat.inbox[0].id, "reply", { text: "先说一下背景" });
  fake.deliver(messageEvent({ openId: ZHANG, text: "顺便把倒计时也去掉" }));
  await until(() => chat.inbox[0].thread.some((entry) => entry.from === "peer" && /倒计时/.test(entry.text)), "the supplement");
  assert.ok(chat.host.calls.some(([name, call]) => name === "sendToSession" && /倒计时/.test(call.prompt)));
  assert.equal(chat.inbox.length, 1, "a supplement is not a new task");
});

test("after the task is finished the next message is a new task", async (t) => {
  const { chat, fake, until } = await rig(t);
  await chat.feishuBind(ZHANG, "张三");
  fake.deliver(messageEvent({ openId: ZHANG }));
  await until(() => chat.inbox.length === 1, "the first task");
  await chat.respond(chat.inbox[0].id, "done", { text: "ok" });
  fake.deliver(messageEvent({ openId: ZHANG, text: "再改一下注册页" }));
  await until(() => chat.inbox.length === 2, "the second task");
  assert.equal(chat.inbox[0].payload.title, "再改一下注册页");
});

// ---- tools ----------------------------------------------------------------------------------------

test("binding tools: list, bind by pending id, send by name / markdown / file, unbind, forget pending", async (t) => {
  const { chat, fake, until } = await rig(t);
  fake.deliver(messageEvent({ openId: LI, text: "hi" }));
  await until(() => chat.feishuBook().waiting(LI), "the pending entry");
  assert.match((await chat.ops.call("net_chat_feishu")).content[0].text, /ou_lisi0000001/);

  const bound = await chat.ops.call("net_chat_feishu_bind", { openId: LI, name: "李四（后端）" });
  assert.match(bound.content[0].text, /已绑定飞书用户 李四（后端）/);
  assert.equal(chat.feishuBook().waiting(LI), null);

  await chat.ops.call("net_chat_send_feishu", { user: "李四（后端）", text: "这是结论" });
  await until(() => messages(fake).at(-1)?.receive_id === LI, "the text send");
  assert.deepEqual([messages(fake).at(-1).msg_type, messages(fake).at(-1).content], ["text", { text: "这是结论" }]);

  await chat.ops.call("net_chat_send_feishu", { user: LI, markdown: "# 结论\n改好了" });
  await until(() => messages(fake).at(-1)?.msg_type === "post", "the markdown send");
  assert.equal(messages(fake).at(-1).content.zh_cn.content[0][0].tag, "md");

  const file = join(chat.dir, "note.txt");
  writeFileSync(file, "hello");
  await chat.ops.call("net_chat_send_feishu", { user: LI, file });
  await until(() => messages(fake).at(-1)?.msg_type === "file", "the file send");
  assert.deepEqual(messages(fake).at(-1).content, { file_key: "file_v3_test" });
  assert.ok(fake.sent.some((entry) => entry.kind === "upload" && entry.path === "/open-apis/im/v1/files"));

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
