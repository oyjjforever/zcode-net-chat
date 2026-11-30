import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createOps } from "../plugins/zcode-net-chat/core/ops.mjs";
import { NetChat } from "../plugins/zcode-net-chat/core/netchat.mjs";
import { optionByText, parseContent } from "../plugins/zcode-net-chat/core/feishu.mjs";
import { requireTestMode } from "./helpers/env.mjs";

// Refuses to run unless NETCHAT_TEST_PORTS has moved the suite off the real installation.
requireTestMode();

// The Feishu side is the official lark-cli run as a child process. Here that is tests/helpers/
// fake-lark-cli.mjs, which prints the same shapes the real one does (read off its --help and
// skill docs): events arrive as NDJSON on stdout, sends are recorded in a file.
const FAKE_CLI = fileURLToPath(new URL("./helpers/fake-lark-cli.mjs", import.meta.url));
const ZHANG = "ou_zhangsan001";
const LI = "ou_lisi0000001";
const quiet = { info() {}, warn() {}, error: (message) => console.error(message) };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A host that can start sessions, so a task can be executed and fed. */
function fakeHost(label = "test") {
  const calls = [];
  let next = 1;
  return {
    label,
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

/** One service with the Feishu bridge on the fake CLI; events are pushed through `emit`. */
async function rig(t, { configured = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "netchat-test-feishu-"));
  const larkDir = mkdtempSync(join(tmpdir(), "netchat-test-lark-"));
  const chat = new NetChat({ dir, logger: quiet, host: fakeHost() });
  chat.ops = createOps(chat);
  // Identity and records are loaded the way start() loads them; the LAN sockets are not bound here.
  await chat.init();
  const env = { ...process.env, NETCHAT_LARK_CLI: FAKE_CLI, FAKE_LARK_DIR: larkDir };
  if (configured) writeFileSync(join(larkDir, "configured"), "");
  await chat.startFeishu({ env });
  t.after(async () => {
    await chat.stopFeishu();
    // No sockets were bound (init only), so stop() returns at once; it is called for the records.
    await chat.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
    rmSync(larkDir, { recursive: true, force: true });
  });
  const emit = (event) => appendFileSync(join(larkDir, "events.ndjson"), `${JSON.stringify({ type: "im.message.receive_v1", sender_type: "user", chat_type: "p2p", ...event })}\n`);
  const sent = () => (existsSync(join(larkDir, "sent.ndjson")) ? readFileSync(join(larkDir, "sent.ndjson"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
  /** Waits until the consumer is live, which is the CLI's ready line on stderr. */
  const listening = async () => {
    for (let i = 0; i < 100 && chat.feishu.state !== "listening"; i++) await sleep(50);
    assert.equal(chat.feishu.state, "listening", `bridge state is ${chat.feishu.state}: ${chat.feishu.lastError}`);
  };
  /** Waits until `predicate` holds on the service's state, so the test does not sleep on guesses. */
  const until = async (predicate, what) => {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return;
      await sleep(50);
    }
    assert.fail(`timed out waiting for ${what}`);
  };
  return { chat, dir, emit, sent, listening, until };
}

const message = (overrides = {}) => ({
  message_id: `om_${Math.random().toString(36).slice(2, 10)}`,
  sender_id: ZHANG,
  sender_name: "张三",
  message_type: "text",
  content: "把登录页的验证码改成 6 位",
  create_time: String(Date.now()),
  ...overrides,
});

test("parseContent keeps text as is and lifts the resource key out of a file or image", () => {
  assert.deepEqual(parseContent("text", "  hello "), { text: "hello", resources: [] });
  assert.deepEqual(parseContent("file", '{"file_key":"file_v3_abc","file_name":"需求.pdf"}'), { text: "", resources: [{ key: "file_v3_abc", type: "file", name: "需求.pdf" }] });
  assert.deepEqual(parseContent("image", '{"image_key":"img_v3_xy"}'), { text: "", resources: [{ key: "img_v3_xy", type: "image", name: "" }] });
  // A merge-forward or sticker that is not JSON is just text; nothing to download.
  assert.deepEqual(parseContent("merge_forward", "[聊天记录]"), { text: "[聊天记录]", resources: [] });
  assert.deepEqual(parseContent("sticker", '{"file_key":"img_v3_sticker"}'), { text: "", resources: [{ key: "img_v3_sticker", type: "image", name: "" }] });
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

test("without lark-cli configured the bridge reports why and does not listen", async (t) => {
  const { chat } = await rig(t, { configured: false });
  await sleep(300);
  assert.equal(chat.feishu.state, "unconfigured");
  assert.match(chat.feishu.lastError, /config init/);
  const status = await chat.ops.call("net_chat_feishu");
  assert.match(status.content[0].text, /还没有配置飞书应用/);
});

test("a message from an unbound user is noted as pending and answered once, never filed as a task", async (t) => {
  const { chat, emit, sent, listening, until } = await rig(t);
  await listening();
  emit(message({ content: "在吗" }));
  await until(() => sent().length >= 1, "the unbound reply");
  assert.equal(chat.inbox.length, 0, "an unbound user's message must not become a task");
  assert.equal(chat.feishu.book.waiting(ZHANG)?.name, "张三");
  const first = sent()[0];
  assert.equal(first.userId, ZHANG);
  assert.match(first.text, /还没有绑定/);
  // A second message from the same unbound user does not repeat the notice.
  emit(message({ content: "在吗在吗" }));
  await sleep(300);
  assert.equal(sent().length, 1, "the notice is sent once per pending user");
  const status = (await chat.ops.call("net_chat_feishu")).structuredContent.status;
  assert.equal(status.pendingList.length, 1);
  assert.equal(status.pendingList[0].openId, ZHANG);
});

test("a group message is ignored, and so is one from a bot", async (t) => {
  const { chat, emit, listening } = await rig(t);
  await listening();
  await chat.feishuBind(ZHANG, "张三");
  emit(message({ chat_type: "group" }));
  emit(message({ sender_type: "bot" }));
  emit(message({ content: "" }));
  await sleep(300);
  assert.equal(chat.inbox.length, 0);
});

test("a bound user's text becomes a task from 飞书:<name>, acknowledged once; duplicates are dropped", async (t) => {
  const { chat, emit, sent, listening, until } = await rig(t);
  await listening();
  await chat.feishuBind(ZHANG, "张三");
  const first = message();
  emit(first);
  await until(() => chat.inbox.length === 1, "the task to be filed");
  const item = chat.inbox[0];
  assert.equal(item.via, "feishu");
  assert.equal(item.id, first.message_id);
  assert.deepEqual(item.from, { id: ZHANG, name: "张三", role: "飞书" });
  assert.equal(item.payload.title, "把登录页的验证码改成 6 位");
  assert.equal(item.payload.body, "把登录页的验证码改成 6 位");
  assert.equal(item.trusted, true, "binding stands in for the team key");
  assert.equal(item.status, "new");
  await until(() => sent().length >= 1, "the acknowledgement");
  assert.equal(sent()[0].userId, ZHANG);
  assert.match(sent()[0].text, /已收到/);
  // The same message id again is the same event redelivered.
  emit(first);
  await sleep(300);
  assert.equal(chat.inbox.length, 1);
  assert.equal(sent().length, 1);
  // The records survive a restart: bindings and seen ids are in feishu.json.
  const stored = JSON.parse(readFileSync(join(chat.dir, "feishu.json"), "utf8"));
  assert.equal(stored.bindings[0].openId, ZHANG);
  assert.ok(stored.seen.includes(first.message_id));
});

test("a file the user sends is downloaded and named in the task body", async (t) => {
  const { chat, emit, listening, until } = await rig(t);
  await listening();
  await chat.feishuBind(ZHANG, "张三");
  emit(message({ message_type: "file", content: JSON.stringify({ file_key: "file_v3_x1", file_name: "需求说明.pdf" }) }));
  await until(() => chat.inbox.length === 1, "the file task");
  const item = chat.inbox[0];
  const path = chat.inbox[0].payload.body.split("\n").find((line) => line.startsWith("- "));
  assert.ok(path, "the body names the file");
  assert.ok(existsSync(path.slice(2)), "the file is on disk");
  assert.match(item.payload.title, /^（发送了文件）/);
});

test("executing the task sends a started receipt to the chat; a question goes out with numbered options and a number answers it", async (t) => {
  const { chat, emit, sent, listening, until } = await rig(t);
  await listening();
  await chat.feishuBind(ZHANG, "张三");
  emit(message());
  await until(() => chat.inbox.length === 1, "the task");
  await chat.respond(chat.inbox[0].id, "execute", { project: { projectId: "p-demo" }, open: false });
  await until(() => sent().some((entry) => /开始处理/.test(entry.text ?? "")), "the started receipt");
  assert.equal(chat.inbox[0].status, "running");

  // The executing side asks, with choices.
  const asked = await chat.respond(chat.inbox[0].id, "reply", { text: "验证码上限是多少？", options: ["短信", "邮箱"] });
  await until(() => sent().some((entry) => /1\. 短信/.test(entry.text ?? "")), "the question");
  const question = chat.inbox[0].thread.find((entry) => entry.id === asked.message.id);
  assert.ok(question.feishuMessageId, "the outgoing message id is kept for reply_to matching");
  assert.equal(asked.message.delivery, "delivered");

  // The user answers with a number; that closes the question and reaches the session.
  emit(message({ content: "2", reply_to: question.feishuMessageId }));
  await until(() => question.answer, "the answer");
  assert.equal(question.answer.text, "邮箱");
  await until(() => chat.host.calls.some(([name, call]) => name === "sendToSession" && /邮箱/.test(call.prompt)), "the answer fed to the session");
  await until(() => sent().some((entry) => /已记录：邮箱/.test(entry.text ?? "")), "the answer acknowledgement");

  // Done: a receipt with the result.
  await chat.respond(chat.inbox[0].id, "done", { text: "改了 login.vue" });
  await until(() => sent().some((entry) => /已完成/.test(entry.text ?? "")), "the done receipt");
  assert.match(sent().at(-1).text, /改了 login\.vue/);
});

test("a message that is not an answer supplements the running task and is fed to its session", async (t) => {
  const { chat, emit, listening, until } = await rig(t);
  await listening();
  await chat.feishuBind(ZHANG, "张三");
  emit(message());
  await until(() => chat.inbox.length === 1, "the task");
  await chat.respond(chat.inbox[0].id, "execute", { project: { projectId: "p-demo" }, open: false });
  await chat.respond(chat.inbox[0].id, "reply", { text: "先说一下背景" });
  emit(message({ content: "顺便把倒计时也去掉" }));
  await until(() => chat.inbox[0].thread.some((entry) => entry.from === "peer" && /倒计时/.test(entry.text)), "the supplement");
  assert.ok(chat.host.calls.some(([name, call]) => name === "sendToSession" && /倒计时/.test(call.prompt)));
  assert.equal(chat.inbox.length, 1, "a supplement is not a new task");
});

test("after the task is finished the next message is a new task", async (t) => {
  const { chat, emit, listening, until } = await rig(t);
  await listening();
  await chat.feishuBind(ZHANG, "张三");
  emit(message());
  await until(() => chat.inbox.length === 1, "the first task");
  await chat.respond(chat.inbox[0].id, "done", { text: "ok" });
  emit(message({ content: "再改一下注册页" }));
  await until(() => chat.inbox.length === 2, "the second task");
  assert.equal(chat.inbox[0].payload.title, "再改一下注册页");
});

test("binding tools: list, bind by pending id, send by name, unbind, forget pending", async (t) => {
  const { chat, emit, sent, listening, until } = await rig(t);
  await listening();
  emit(message({ sender_id: LI, sender_name: "李四", content: "hi" }));
  await until(() => chat.feishu.book.waiting(LI), "the pending entry");
  const listed = (await chat.ops.call("net_chat_feishu")).content[0].text;
  assert.match(listed, /李四/);

  const bound = await chat.ops.call("net_chat_feishu_bind", { openId: LI, name: "李四（后端）" });
  assert.match(bound.content[0].text, /已绑定飞书用户 李四（后端）/);
  assert.equal(chat.feishu.book.waiting(LI), null);

  // Sending to a binding by name, with the transcript attached, and as a file.
  await chat.ops.call("net_chat_send_feishu", { user: "李四（后端）", text: "这是结论" });
  const text = sent().at(-1);
  assert.equal(text.userId, LI);
  assert.match(text.text, /这是结论/);
  const file = join(chat.dir, "note.txt");
  writeFileSync(file, "hello");
  await chat.ops.call("net_chat_send_feishu", { user: LI, file });
  await until(() => sent().at(-1)?.file, "the file send");
  assert.equal(sent().at(-1).file, "note.txt", "the path is relative to the file's directory, as the CLI requires");

  await assert.rejects(chat.ops.call("net_chat_send_feishu", { user: "王五", text: "x" }), /不是已绑定的飞书用户/);
  await assert.rejects(chat.ops.call("net_chat_send_feishu", { user: LI }), /至少给一个/);

  await chat.ops.call("net_chat_feishu_unbind", { openId: LI });
  assert.equal(chat.feishu.book.bound(LI), null);
  await assert.rejects(chat.ops.call("net_chat_feishu_unbind", { openId: LI }), /没有绑定/);

  emit(message({ sender_id: ZHANG, sender_name: "张三", content: "hi" }));
  await until(() => chat.feishu.book.waiting(ZHANG), "zhang pending");
  await chat.ops.call("net_chat_feishu_forget", { openId: ZHANG });
  assert.equal(chat.feishu.book.waiting(ZHANG), null);
});

test("the bridge is restarted when the consumer dies, and stops cleanly", async (t) => {
  const { chat, listening } = await rig(t);
  await listening();
  chat.feishu.child.kill();
  await sleep(200);
  assert.equal(chat.feishu.state, "reconnecting");
  // The restart timer is 5s; fire it now rather than waiting.
  clearTimeout(chat.feishu.restartTimer);
  chat.feishu.spawnConsumer();
  await listening();
  await chat.stopFeishu();
  assert.equal(chat.feishu, null);
});
