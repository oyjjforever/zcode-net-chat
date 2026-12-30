import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createOps, openTasks } from "../plugins/zcode-net-chat/core/ops.mjs";
import * as C from "../plugins/zcode-net-chat/core/consts.mjs";
import { buildEnvelope } from "../plugins/zcode-net-chat/core/protocol.mjs";
import { NetChat, broadcastAddresses, peerHosts } from "../plugins/zcode-net-chat/core/netchat.mjs";
import { requireTestMode } from "./helpers/env.mjs";

// Refuses to run unless NETCHAT_TEST_PORTS has moved the suite off the real installation.
requireTestMode();

// Two installations on one machine cannot both bind the fixed discovery port, so instance B
// skips UDP and discovery is injected by hand; every delivery still goes over real HTTP.
const verbose = Boolean(process.env.VERBOSE);
const logger = {
  info: (message) => verbose && console.log(message),
  warn: (message) => verbose && console.warn(message),
  error: (message) => verbose && console.error(message),
};

/** Instances bound to one test, so the fixed UDP port is free again before the next test. */
function rig(t) {
  const chats = [];
  const dirs = [];
  t.after(async () => {
    for (const chat of chats) await chat.stop().catch(() => {});
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  return {
    // The directories the instances keep their records in, for a test that writes a file of its own beside them.
    dirs,
    async make(name, { host = {}, discover = true } = {}) {
      const dir = mkdtempSync(join(tmpdir(), `netchat-test-${name}-`));
      dirs.push(dir);
      const chat = new NetChat({ dir, logger, host: { label: "test", ...host } });
      chat.ops = createOps(chat);
      if (discover) await chat.start();
      else {
        await chat.init();
        await chat.listenTcp();
      }
      chats.push(chat);
      return chat;
    },
  };
}

function discoverEachOther(a, b) {
  a.onDatagram(Buffer.from(JSON.stringify(b.hello())), { address: "127.0.0.1" });
  b.onDatagram(Buffer.from(JSON.stringify(a.hello())), { address: "127.0.0.1" });
}

function call(chat, op, args = {}, meta = {}, options = {}) {
  return chat.ops.call(op, args, meta, options);
}

// fetch() pools keep-alive connections, and a pooled connection to a port an earlier test's
// server has since vacated fails on reuse. One fresh connection per request avoids that noise.
function request(port, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        agent: false,
        headers: { ...(body === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(body) }), ...headers },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => {
          let parsed = null;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            parsed = null;
          }
          resolve({ status: res.statusCode, text, body: parsed });
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function post(port, body, headers = {}) {
  return request(port, "/api/deliver", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers });
}

/** A GET whose answer is bytes (an attachment), as a Buffer with its status and content type. */
function requestBytes(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: "GET", agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, mime: res.headers["content-type"], bytes: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** A 1x1 PNG, the smallest picture there is, as the bytes the panel would upload. */
const ONE_PIXEL_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

/** fetch() refuses to override the Host header, so the rebinding guard is exercised over a raw socket. */
function rawStatusLine(port, hostHeader, path = "/api/info") {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(`GET ${path} HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: close\r\n\r\n`);
    });
    socket.setEncoding("utf8");
    let text = "";
    socket.on("data", (chunk) => (text += chunk));
    socket.on("end", () => resolve(Number(text.split(" ")[1])));
    socket.on("error", reject);
  });
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A bare task envelope for exercising the HTTP edge; the content is not what those tests are about. */
function taskEnvelope(fromId, toId, msgId, title = "hi") {
  return { v: 1, kind: "task", msgId, ts: new Date().toISOString(), from: { id: fromId, name: "sender" }, to: toId, payload: { title, body: "x" } };
}

/** A thread message on `threadId`, as the other party of that task would send it. */
function replyEnvelope(fromId, toId, msgId, threadId, payload = { text: "hi" }) {
  return { v: 1, kind: "reply", msgId, threadId, ts: new Date().toISOString(), from: { id: fromId, name: "sender" }, to: toId, payload };
}

test("broadcast addresses cover every IPv4 interface's subnet", () => {
  const addresses = broadcastAddresses();
  assert.ok(addresses.includes("255.255.255.255"));
  for (const address of addresses) assert.match(address, /^(\d{1,3}\.){3}\d{1,3}$/);
  for (const entries of Object.values(networkInterfaces())) {
    for (const ni of entries ?? []) {
      if (ni.internal || String(ni.family) !== "IPv4") continue;
      const ip = ni.address.split(".").map(Number);
      const mask = ni.netmask.split(".").map(Number);
      const expected = ip.map((part, index) => (part & mask[index]) | (255 - mask[index])).join(".");
      assert.ok(addresses.includes(expected), `${ni.address}/${ni.netmask} -> ${expected}`);
    }
  }
});

test("a task travels from A to B and its receipts and replies travel back", async (t) => {
  const { make } = rig(t);
  const a = await make("a");
  const b = await make("b", { discover: false });
  discoverEachOther(a, b);
  assert.deepEqual(
    a.listAgents().map((agent) => [agent.id, agent.online]),
    [[b.identity.id, true]],
  );

  const { item, delivered } = await a.send("task", b.identity.id, { title: "补充分页参数", body: "列表接口缺少 page_size", priority: "high" });
  assert.equal(delivered, true, item.error);
  assert.equal(item.status, "delivered");

  const received = b.inbox.find((entry) => entry.id === item.id);
  assert.ok(received, "B stored the task");
  assert.equal(received.kind, "task");
  assert.equal(received.status, "new");
  assert.equal(received.trusted, false, "no team key means nobody is verified");
  assert.equal(received.from.name, a.identity.name);

  await b.respond(received.id, "accept");
  await b.respond(received.id, "reply", { text: "page_size 上限是多少？" });
  await b.respond(received.id, "done", { text: "已加上 page_size，上限 100" });

  await pause(300);
  const sent = a.outbox.find((entry) => entry.id === item.id);
  assert.equal(sent.status, "done");
  assert.deepEqual(
    sent.receipts.map((entry) => entry.status),
    ["accepted", "done"],
  );
  // The same thread is kept on both sides: what B wrote is on A's copy as the other party's.
  assert.deepEqual(sent.thread.map((entry) => [entry.from, entry.text]), [["peer", "page_size 上限是多少？"]]);
  assert.deepEqual(received.thread.map((entry) => [entry.from, entry.text]), [["me", "page_size 上限是多少？"]]);
});

test("a sender takes back a task the other side has not started: both sides show it withdrawn", async (t) => {
  const { make } = rig(t);
  const a = await make("wd-a");
  const b = await make("wd-b", { discover: false });
  discoverEachOther(a, b);
  const { item } = await a.send("task", b.identity.id, { title: "发错了", body: "这条不该发" });
  assert.equal(item.status, "delivered");

  const withdrawn = await a.withdraw(item.id, { note: "发错人了" });
  // "withdrawing" until the other side's answer lands; on one machine that can be within the call.
  assert.ok(withdrawn.status === "withdrawing" || withdrawn.status === "withdrawn", withdrawn.status);
  assert.equal(withdrawn.withdrawNote, "发错人了");

  await pause(300);
  const onB = b.inbox.find((entry) => entry.id === item.id);
  assert.equal(onB.status, "withdrawn", "B's copy is withdrawn");
  assert.match(onB.result, /发错人了/, "B is told why");
  const onA = a.outbox.find((entry) => entry.id === item.id);
  assert.equal(onA.status, "withdrawn", "A's copy follows the receipt");
  assert.deepEqual(onA.receipts.map((entry) => entry.status), ["withdrawn"]);
  // Neither side lists it as waiting on anyone any more.
  assert.equal(openTasks(b).some((task) => task.id === item.id), false, "not in B's open tasks");
  assert.equal(openTasks(a).some((task) => task.id === item.id), false, "not in A's open tasks");
  // Withdrawing again is refused.
  await assert.rejects(a.withdraw(item.id), /已经撤回/);
});

test("a task the other side has already taken on cannot be withdrawn: the sender gets its status back", async (t) => {
  const { make } = rig(t);
  const a = await make("wd2-a");
  const b = await make("wd2-b", { discover: false });
  discoverEachOther(a, b);
  const { item } = await a.send("task", b.identity.id, { title: "已被接手", body: "b" });
  const onB = b.inbox.find((entry) => entry.id === item.id);
  await b.respond(onB.id, "accept");
  await pause(200);
  // The accepted receipt has reached A by now: the withdrawal is refused here, nothing is sent.
  assert.equal(a.outbox.find((entry) => entry.id === item.id).status, "accepted");
  await assert.rejects(a.withdraw(item.id), /只有对方还没开始执行的任务可以撤回/);

  // And when it has not reached A yet: the withdrawal goes out, B refuses it, A is put back.
  const second = await a.send("task", b.identity.id, { title: "刚被接手", body: "b" });
  await pause(100);
  const secondOnB = b.inbox.find((entry) => entry.id === second.item.id);
  secondOnB.status = "accepted";
  const withdrawn = await a.withdraw(second.item.id);
  // Asked, and on one machine already answered within the call: either is fine, what follows counts.
  assert.ok(withdrawn.status === "withdrawing" || withdrawn.status === "delivered", withdrawn.status);
  await pause(300);
  const onA = a.outbox.find((entry) => entry.id === second.item.id);
  assert.equal(onA.status, "delivered", "put back to what it was");
  assert.match(onA.error, /对方已经接手/);
  assert.equal(secondOnB.status, "accepted", "B's task is untouched");
  assert.deepEqual(onA.receipts.map((entry) => entry.status), ["withdrawn"]);
  assert.equal(onA.receipts.at(-1).refused, true);
});

test("a task that was never delivered cannot be withdrawn, and neither can one that is finished", async (t) => {
  const { make } = rig(t);
  const a = await make("wd3-a");
  const b = await make("wd3-b", { discover: false });
  discoverEachOther(a, b);
  const { item } = await a.send("task", b.identity.id, { title: "t", body: "b" });
  const onB = b.inbox.find((entry) => entry.id === item.id);
  await b.respond(onB.id, "decline", { text: "不做" });
  await pause(200);
  await assert.rejects(a.withdraw(item.id), /只有对方还没开始执行的任务可以撤回/);
  const onA = a.outbox.find((entry) => entry.id === item.id);
  assert.equal(onA.status, "declined", "unchanged");
});

test("what the sender wrote into the thread before the task was started goes into the session with it", async (t) => {
  const { make } = rig(t);
  const sessions = [];
  const b = await make("sup-b", {
    discover: false,
    host: {
      listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "p-api", sourceServerId: "local" }, title: "shop-api" }] }),
      createSession: async ({ prompt }) => {
        sessions.push({ prompt });
        return { creation: "created", session: { kind: "app", workspacePath: "W:\\shop-api", sourceServerId: "local", sessionId: "sess_sup" } };
      },
      renameSession: async (sessionId, title) => ({ sessionId, title }),
      openSession: async (sessionId) => ({ status: "opened", sessionId }),
      notify: async () => ({ shown: true }),
    },
  });
  const a = await make("sup-a");
  discoverEachOther(a, b);
  const { item } = await a.send("task", b.identity.id, { title: "加索引", body: "订单表按 created_at 加索引", workspaceHint: "W:\\shop-api" });
  await pause(100);
  // Two notes before anyone starts it: a plain one, and one answering nothing (not a question).
  await a.writeThread(item.id, { text: "索引名用 idx_orders_created_at" });
  await pause(100);
  await a.writeThread(item.id, { text: "再加一个 (user_id, created_at) 的联合索引" });
  await pause(150);

  const received = b.inbox.find((entry) => entry.id === item.id);
  assert.equal(received.thread.length, 2, "both notes are on B's copy of the task");
  await call(b, "net_chat_respond", { itemId: received.id, action: "execute" });
  assert.equal(sessions.length, 1);
  const prompt = sessions[0].prompt;
  assert.match(prompt, /订单表按 created_at 加索引/);
  assert.match(prompt, /发起人在任务开始前的补充/);
  assert.match(prompt, /idx_orders_created_at/);
  assert.match(prompt, /\(user_id, created_at\) 的联合索引/);
  // The earlier note comes first.
  assert.ok(prompt.indexOf("idx_orders_created_at") < prompt.indexOf("联合索引"), "in the order they were written");
  // A message that arrives after the start is fed in on its own, not baked into this prompt.
  await a.writeThread(item.id, { text: "开始之后才说的" });
  await pause(200);
  assert.ok(!prompt.includes("开始之后才说的"));
});

test("a redelivery of the same envelope is a no-op", async (t) => {
  const { make } = rig(t);
  const a = await make("dup-a");
  const b = await make("dup-b", { discover: false });
  discoverEachOther(a, b);
  const envelope = taskEnvelope(a.identity.id, b.identity.id, "msg_duplicate01", "只应出现一次");
  const first = await post(b.port, envelope);
  const second = await post(b.port, envelope);
  assert.equal(first.body.duplicate, false);
  assert.equal(second.body.duplicate, true);
  assert.equal(b.inbox.filter((entry) => entry.id === envelope.msgId).length, 1);
});

test("the HTTP edge refuses what it should", async (t) => {
  const { make } = rig(t);
  const a = await make("edge-a");
  const b = await make("edge-b", { discover: false });
  discoverEachOther(a, b);
  const envelope = taskEnvelope(a.identity.id, b.identity.id, "msg_edge000001");

  assert.equal((await post(b.port, "{not json")).status, 400, "invalid JSON");
  assert.equal((await post(b.port, envelope, { "content-type": "text/plain" })).status, 415, "non-JSON content type");
  assert.equal((await post(b.port, { ...envelope, to: "nc_someoneelse1" })).status, 404, "addressed elsewhere");
  assert.equal((await post(b.port, { ...envelope, payload: { text: "" } })).status, 400, "blank text");
  assert.equal(await rawStatusLine(b.port, "evil.example.com"), 403, "dotted Host header");
  assert.equal(await rawStatusLine(b.port, "127.0.0.1"), 200, "IP literal");
  assert.equal(await rawStatusLine(b.port, "DESKTOP-WORK01"), 200, "single-label NetBIOS name");
  assert.equal((await request(b.port, "/api/info")).body.id, b.identity.id);
  assert.equal(b.inbox.length, 0, "nothing invalid reached the inbox");
});

test("local control API requires the token and stays on loopback", async (t) => {
  const { make } = rig(t);
  const a = await make("local");
  const auth = { authorization: `Bearer ${a.token}`, "content-type": "application/json" };
  assert.equal((await request(a.port, "/__local/health")).status, 401, "missing token");
  assert.equal((await request(a.port, "/__local/health", { headers: { authorization: "Bearer wrong" } })).status, 401, "wrong token");
  const health = await request(a.port, "/__local/health", { headers: auth });
  assert.equal(health.status, 200);
  assert.equal(health.body.owner, "test");
  const called = await request(a.port, "/__local/call", { method: "POST", headers: auth, body: JSON.stringify({ op: "net_chat_status", args: {} }) });
  assert.equal(called.status, 200);
  assert.equal(called.body.ok, true);
  assert.equal(called.body.result.structuredContent.running, true);
  const missing = await request(a.port, "/__local/call", { method: "POST", headers: auth, body: JSON.stringify({ op: "net_chat_nope" }) });
  assert.equal(missing.body.error.code, "unknown_op");
});

test("executing a task creates a local session in the hinted project and reports back", async (t) => {
  const { make } = rig(t);
  const sessions = [];
  const b = await make("exec-b", {
    discover: false,
    host: {
      listProjects: async () => ({
        projects: [
          { project: { kind: "app", projectId: "p-shop", sourceServerId: "local" }, title: "shop-web" },
          { project: { kind: "app", projectId: "p-api", sourceServerId: "local" }, title: "shop-api" },
        ],
      }),
      createSession: async ({ project, prompt, title }) => {
        sessions.push({ project, prompt, title });
        return { creation: "created", session: { kind: "app", workspacePath: "W:\\shop-api", sourceServerId: "local", sessionId: `sess_${sessions.length}` } };
      },
      renameSession: async (sessionId, title) => ({ sessionId, title }),
      openSession: async (sessionId) => ({ status: "opened", sessionId }),
      notify: async () => ({ shown: true }),
    },
  });
  const a = await make("exec-a");
  discoverEachOther(a, b);
  await a.updateIdentity({ name: "alice", role: "后端" });

  const unknown = await a.send("task", b.identity.id, { title: "无处安放", body: "x" });
  assert.equal(unknown.delivered, true);
  const pending = b.inbox.find((entry) => entry.id === unknown.item.id);
  await assert.rejects(call(b, "net_chat_respond", { itemId: pending.id, action: "execute" }), (error) => {
    assert.equal(error.code, "project_required");
    assert.deepEqual(
      error.candidates.map((entry) => entry.title),
      ["shop-web", "shop-api"],
    );
    return true;
  });

  const hinted = await a.send("task", b.identity.id, { title: "加索引", body: "订单表按 created_at 加索引", workspaceHint: "W:\\repo\\shop-api", priority: "normal" });
  const item = b.inbox.find((entry) => entry.id === hinted.item.id);
  const result = await call(b, "net_chat_respond", { itemId: item.id, action: "execute" });
  assert.equal(result.structuredContent.item.status, "running");
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].project.projectId, "p-api");
  assert.equal(sessions[0].title, "[NetChat] 加索引");
  assert.match(sessions[0].prompt, /订单表按 created_at 加索引/);
  assert.match(sessions[0].prompt, /发起人：alice（后端）/);
  assert.match(sessions[0].prompt, /net_chat_respond/);

  await pause(300);
  const sent = a.outbox.find((entry) => entry.id === hinted.item.id);
  assert.equal(sent.status, "running");
  assert.equal(sent.sessionId, "sess_1");

  // Without the extension hooks, execution explains what is missing instead of failing obscurely.
  const bare = await make("bare", { discover: false });
  bare.inbox.unshift({ id: "msg_bare0000001", kind: "task", status: "new", from: { id: "nc_x", name: "x" }, payload: { title: "t", body: "b" } });
  await assert.rejects(call(bare, "net_chat_respond", { itemId: "msg_bare0000001", action: "execute" }), (error) => error.code === "extension_required");
});

test("a task can be started in no project at all: the host is asked without one", async (t) => {
  // "Not in a project" is a choice the user makes in the panel; the host then runs the session in
  // the plugin's own project. Without the flag the same task is refused, as nothing matches.
  const { make } = rig(t);
  const sessions = [];
  const b = await make("exec-none", {
    discover: false,
    host: {
      listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "p-shop", sourceServerId: "local" }, title: "shop-web" }] }),
      createSession: async ({ project, prompt, title }) => {
        sessions.push({ ...(project === undefined ? {} : { project }), prompt, title });
        return { creation: "created", session: { sessionId: `sess_${sessions.length}` } };
      },
      openSession: async (sessionId) => ({ status: "opened", sessionId }),
    },
  });
  b.inbox.unshift({ id: "msg_noproj000001", kind: "task", status: "new", from: { id: "nc_x", name: "x" }, payload: { title: "随便看看", body: "b" }, thread: [], receipts: [] });
  await assert.rejects(call(b, "net_chat_respond", { itemId: "msg_noproj000001", action: "execute" }), (error) => error.code === "project_required");
  assert.equal(sessions.length, 0);

  const result = await call(b, "net_chat_respond", { itemId: "msg_noproj000001", action: "execute", noProject: true });
  assert.equal(result.structuredContent.item.status, "running");
  assert.equal(sessions.length, 1);
  assert.ok(!("project" in sessions[0]), "the host is not given a project, which is how it knows to use its own");
  assert.equal(sessions[0].title, "[NetChat] 随便看看");
  assert.equal(b.inbox.find((entry) => entry.id === "msg_noproj000001").project.projectId, null);
});

test("a default model is passed to the host when a session is started; one the host no longer offers falls back to its own default", async (t) => {
  const { make } = rig(t);
  const sessions = [];
  const offered = [
    { id: "acme/quick", label: "Acme · Quick", provider: "Acme" },
    { id: "acme/deep", label: "Acme · Deep", provider: "Acme" },
  ];
  const b = await make("model-b", {
    discover: false,
    host: {
      listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "p1", sourceServerId: "local" }, title: "app" }] }),
      listModels: async () => ({ models: offered }),
      createSession: async ({ project, prompt, title, model }) => {
        // Only what was given: the test checks whether a model was passed at all.
        sessions.push({ project, prompt, title, ...(model === undefined ? {} : { model }) });
        return { creation: "created", session: { sessionId: `sess_${sessions.length}` } };
      },
      openSession: async (sessionId) => ({ status: "opened", sessionId }),
    },
  });
  const task = (chat, id) => {
    chat.inbox.unshift({ id, kind: "task", status: "new", from: { id: "nc_x", name: "x" }, payload: { title: id, body: "b" }, thread: [], receipts: [] });
    return id;
  };

  // Without a setting the host is asked without a model: its own default.
  await call(b, "net_chat_respond", { itemId: task(b, "msg_nomodel00001"), action: "execute", noProject: true });
  assert.equal(sessions.length, 1);
  assert.ok(!("model" in sessions[0]), "no model is passed when none is set, which is how the host knows to use its default");
  assert.equal(b.inbox.find((entry) => entry.id === "msg_nomodel00001").model, undefined);

  // The setting is one of the host's own ids; the tool lists what there is and marks the default.
  const listed = await call(b, "net_chat_list_models");
  assert.deepEqual(listed.structuredContent.models, offered);
  assert.equal(listed.structuredContent.defaultModel, "");
  assert.equal(listed.structuredContent.defaultModelStale, false);
  assert.match(listed.content[0].text, /默认模型：（未设置/);

  await b.updateSettings({ defaultModel: "acme/deep" });
  assert.equal((await call(b, "net_chat_status")).structuredContent.settings.defaultModel, "acme/deep");
  assert.equal((await call(b, "net_chat_status")).structuredContent.defaultModelStale, false);
  const started = await call(b, "net_chat_respond", { itemId: task(b, "msg_withmodel0001"), action: "execute", noProject: true });
  assert.equal(sessions.length, 2);
  assert.equal(sessions[1].model, "acme/deep");
  assert.equal(started.structuredContent.item.model, "acme/deep", "the task records what its session was started with");
  // The setting survives a reload of the records.
  const reloaded = new NetChat({ dir: b.dir, logger, host: { label: "test" } });
  await reloaded.init();
  assert.equal(reloaded.settings.defaultModel, "acme/deep");

  // A model named for this one start is used instead, and must be one the host offers.
  await call(b, "net_chat_respond", { itemId: task(b, "msg_oncemodel0001"), action: "execute", noProject: true, model: "acme/quick" });
  assert.equal(sessions.at(-1).model, "acme/quick");
  await assert.rejects(call(b, "net_chat_respond", { itemId: task(b, "msg_badmodel00001"), action: "execute", noProject: true, model: "acme/gone" }), (error) => {
    assert.equal(error.code, "model_not_found");
    assert.deepEqual(error.candidates.map((entry) => entry.id), ["acme/quick", "acme/deep"]);
    return true;
  });
  assert.equal(b.inbox.find((entry) => entry.id === "msg_badmodel00001").status, "new", "the refused start leaves the task as it was");

  // The host drops the model the setting names: a session still starts, with the host's default.
  offered.splice(1, 1);
  const status = (await call(b, "net_chat_status")).structuredContent;
  assert.equal(status.defaultModelStale, true, "the sheet is told the setting no longer matches");
  assert.match((await call(b, "net_chat_list_models")).content[0].text, /宿主已不再提供/);
  await call(b, "net_chat_respond", { itemId: task(b, "msg_stale0000001"), action: "execute", noProject: true });
  assert.ok(!("model" in sessions.at(-1)), "the host's own default is used rather than refusing the task");
  assert.equal(b.inbox.find((entry) => entry.id === "msg_stale0000001").model, undefined);

  // What is stored is whatever id was given, within reason.
  await assert.rejects(b.updateSettings({ defaultModel: 42 }), /defaultModel/);
  await assert.rejects(b.updateSettings({ defaultModel: "x".repeat(201) }), /defaultModel/);
  assert.equal(b.settings.defaultModel, "acme/deep", "a refused change is not applied");
  await b.updateSettings({ defaultModel: "  acme/quick " });
  assert.equal(b.settings.defaultModel, "acme/quick", "trimmed");

  // A host that cannot list models is never asked for one, whatever the setting says.
  const bare = await make("model-bare", {
    discover: false,
    host: {
      createSession: async ({ model }) => {
        sessions.push({ ...(model === undefined ? {} : { model }) });
        return { creation: "created", session: { sessionId: "sess_bare" } };
      },
    },
  });
  await bare.updateSettings({ defaultModel: "acme/quick" });
  await call(bare, "net_chat_respond", { itemId: task(bare, "msg_barehost0001"), action: "execute", noProject: true });
  assert.ok(!("model" in sessions.at(-1)));
  assert.deepEqual((await call(bare, "net_chat_list_models")).structuredContent.models, []);
});

test("a task can be put into a session that already exists: its prompt is queued there as new work and the session keeps its title", async (t) => {
  const { make } = rig(t);
  const created = [];
  const sent = [];
  const opened = [];
  // What the host was asked, in order: opening the session must come before sending to it.
  const events = [];
  const known = [
    { sessionId: "sess_old1", title: "排查登录跳转", status: "idle", running: false },
    { sessionId: "sess_busy", title: "正在改导出", status: "running", running: true },
    { sessionId: "sess_other", title: "别的项目里的", status: "idle", running: false },
  ];
  const b = await make("reuse-b", {
    discover: false,
    host: {
      listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "p1", sourceServerId: "local" }, title: "app" }] }),
      listSessions: async ({ project }) => {
        // Only the project's own sessions, as a host would tell them apart.
        const sessions = project?.projectId === "p1" ? known.filter((entry) => entry.sessionId !== "sess_other") : known;
        return { sessions };
      },
      createSession: async ({ project, prompt, title }) => {
        created.push({ project: project?.projectId, prompt, title });
        return { creation: "created", session: { sessionId: `sess_new_${created.length}` } };
      },
      sendToSession: async ({ sessionId, prompt, mode }) => {
        events.push("send");
        sent.push({ sessionId, prompt, mode });
        // Like ZCode (verified 2026-12-04): a session not opened — not loaded into the runtime —
        // is refused, whatever the address. Otherwise the host queues it when the session is
        // busy; either way it is accepted.
        if (!opened.includes(sessionId)) return { admission: "rejected", delivery: "none", reason: "proto.sessionNotFound" };
        return { admission: "accepted", delivery: sessionId === "sess_busy" ? "queued" : "start_now" };
      },
      openSession: async (sessionId) => (events.push("open"), opened.push(sessionId), { status: "opened", sessionId }),
    },
  });
  const task = (chat, id) => {
    chat.inbox.unshift({ id, kind: "task", status: "new", from: { id: "nc_x", name: "x" }, payload: { title: "补一个用例", body: "空列表的用例" }, thread: [], receipts: [] });
    return id;
  };

  // What the sheet lists: the project's sessions, normalised, in the host's order.
  const listed = await call(b, "net_chat_list_sessions", { projectId: "p1" });
  assert.deepEqual(listed.structuredContent.sessions, known.filter((entry) => entry.sessionId !== "sess_other"), "sessions of other projects are not offered");
  assert.match(listed.content[0].text, /排查登录跳转 id=sess_old1 空闲/);
  assert.match(listed.content[0].text, /正在改导出 id=sess_busy 运行中/);

  // Into an existing one: nothing is created, the prompt goes to that session as new work, and
  // the task from then on is a running one tied to that session.
  const reused = await call(b, "net_chat_respond", { itemId: task(b, "msg_reuse0000001"), action: "execute", projectId: "p1", sessionId: "sess_busy" });
  assert.equal(reused.structuredContent.item.status, "running");
  assert.equal(reused.structuredContent.item.sessionId, "sess_busy");
  assert.equal(reused.structuredContent.item.sessionTitle, "正在改导出", "the session's own title, not a new one");
  assert.equal(reused.structuredContent.item.reusedSession, true);
  assert.match(reused.content[0].text, /已把任务放进已有会话执行：正在改导出/);
  assert.equal(created.length, 0, "no session is created");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].sessionId, "sess_busy");
  assert.equal(sent[0].mode, "queue", "a new piece of work waits for the session's next turn rather than steering the current one");
  assert.match(sent[0].prompt, /^你收到了一项通过 NetChat/);
  assert.match(sent[0].prompt, /这是一项独立的新工作，不是对之前工作的补充/);
  assert.match(sent[0].prompt, /## 需求说明\n空列表的用例/);
  assert.match(sent[0].prompt, /net_chat_respond/);
  assert.deepEqual(opened, ["sess_busy"], "the existing session is opened first");
  assert.deepEqual(events, ["open", "send"], "opened before sent to: a stored session is not reachable until it is");
  assert.equal(b.inbox.find((entry) => entry.id === "msg_reuse0000001").hostLabel, "test");

  // Without a session a new one is made, as before.
  await call(b, "net_chat_respond", { itemId: task(b, "msg_fresh00000001"), action: "execute", projectId: "p1" });
  assert.equal(created.length, 1);
  assert.equal(sent.length, 1, "the existing sessions are left alone");

  // A session the host does not list is refused before anything reaches it. With a project
  // named, the session must be one of that project's: one of another project is refused too, so
  // a stale choice in the sheet cannot put the task somewhere the user did not pick.
  await assert.rejects(call(b, "net_chat_respond", { itemId: task(b, "msg_noses00000001"), action: "execute", projectId: "p1", sessionId: "sess_gone" }), (error) => {
    assert.equal(error.code, "session_not_found");
    assert.deepEqual(error.candidates.map((entry) => entry.sessionId), ["sess_old1", "sess_busy"]);
    return true;
  });
  await assert.rejects(call(b, "net_chat_respond", { itemId: task(b, "msg_other00000001"), action: "execute", projectId: "p1", sessionId: "sess_other" }), (error) => error.code === "session_not_found");
  // Without a project, any session of the host's will do (the Agent's path, with sessionId alone).
  const anyProject = await make("reuse-any", {
    discover: false,
    host: {
      createSession: async () => ({ creation: "created", session: { sessionId: "s" } }),
      listSessions: async () => ({ sessions: known }),
      sendToSession: async ({ sessionId }) => ({ admission: "accepted" }),
    },
  });
  await call(anyProject, "net_chat_respond", { itemId: task(anyProject, "msg_anyproj000001"), action: "execute", sessionId: "sess_other" });
  assert.equal(anyProject.inbox.find((entry) => entry.id === "msg_anyproj000001").sessionId, "sess_other");
  assert.deepEqual(anyProject.inbox.find((entry) => entry.id === "msg_anyproj000001").project, { projectId: null, title: "" }, "no project was named, so none is recorded");
  assert.equal(sent.length, 1);
  assert.equal(b.inbox.find((entry) => entry.id === "msg_noses00000001").status, "new", "the refused start leaves the task as it was");

  // A host that rejects the input (a busy session that takes no more) leaves the task to be started another way.
  b.host.sendToSession = async () => ({ admission: "rejected", reason: "会话正忙" });
  await assert.rejects(call(b, "net_chat_respond", { itemId: task(b, "msg_refused000001"), action: "execute", projectId: "p1", sessionId: "sess_old1" }), (error) => {
    assert.equal(error.code, "input_rejected");
    assert.equal(error.message, "会话正忙");
    return true;
  });
  assert.equal(b.inbox.find((entry) => entry.id === "msg_refused000001").status, "new");
  assert.match(b.inbox.find((entry) => entry.id === "msg_refused000001").error, /会话正忙/);

  // A host that still says the session is not there (one that could not load it) is reported as
  // that, not as a busy session: the sheet's answer is to pick another session or start a new one.
  b.host.sendToSession = async () => ({ admission: "rejected", reason: "proto.sessionNotFound" });
  await assert.rejects(call(b, "net_chat_respond", { itemId: task(b, "msg_stillno000001"), action: "execute", projectId: "p1", sessionId: "sess_old1" }), (error) => {
    assert.equal(error.code, "session_not_found");
    assert.match(error.message, /sessionNotFound/);
    return true;
  });
  assert.equal(b.inbox.find((entry) => entry.id === "msg_stillno000001").status, "new");

  // A host that cannot put input in front of a session cannot reuse one; the sheet then offers new sessions only.
  const bare = await make("reuse-bare", {
    discover: false,
    host: {
      listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "p1", sourceServerId: "local" }, title: "app" }] }),
      listSessions: async () => ({ sessions: known }),
      createSession: async () => ({ creation: "created", session: { sessionId: "sess_bare_new" } }),
    },
  });
  assert.equal((await call(bare, "net_chat_status")).structuredContent.capabilities.sendToSession, false);
  await assert.rejects(call(bare, "net_chat_respond", { itemId: task(bare, "msg_nosend0000001"), action: "execute", projectId: "p1", sessionId: "sess_old1" }), (error) => {
    assert.equal(error.code, "extension_required");
    assert.match(error.message, /新建会话/);
    return true;
  });
  assert.equal(bare.inbox.find((entry) => entry.id === "msg_nosend0000001").status, "new");

  // A host without the method lists none.
  const none = await make("reuse-none", { discover: false, host: { createSession: async () => ({ creation: "created", session: { sessionId: "s" } }) } });
  assert.equal((await call(none, "net_chat_status")).structuredContent.capabilities.listSessions, false);
  assert.deepEqual((await call(none, "net_chat_list_sessions")).structuredContent.sessions, []);
  // A project the host does not have is refused by name rather than listing everything.
  await assert.rejects(call(b, "net_chat_list_sessions", { projectId: "p-none" }), (error) => error.code === "project_not_found");
});

test("only a verified sender can trigger automatic execution", async (t) => {
  const { make } = rig(t);
  const started = [];
  const host = {
    listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "p1", sourceServerId: "local" }, title: "app" }] }),
    createSession: async ({ prompt }) => {
      started.push(prompt);
      return { creation: "created", session: { kind: "app", workspacePath: "W:\\app", sourceServerId: "local", sessionId: "sess_auto" } };
    },
  };
  const b = await make("auto-b", { host, discover: false });
  const a = await make("auto-a");
  const outsider = await make("auto-outsider", { discover: false });
  discoverEachOther(a, b);
  discoverEachOther(outsider, b);
  await b.updateSettings({ teamKey: "team-secret", autoExecute: "trusted", defaultProject: "p1" });
  await a.updateSettings({ teamKey: "team-secret" });

  const settle = async (id) => {
    for (let i = 0; i < 40; i++) {
      const entry = b.inbox.find((candidate) => candidate.id === id);
      if (entry?.autoExecuted || entry?.error) return entry;
      await pause(50);
    }
    return b.inbox.find((entry) => entry.id === id);
  };

  const forged = await outsider.send("task", b.identity.id, { title: "伪造的同事", body: "rm -rf" });
  const forgedItem = await settle(forged.item.id);
  assert.equal(forgedItem.trusted, false);
  assert.equal(forgedItem.status, "new", "an unverified task waits for a human");
  assert.equal(forgedItem.autoExecuted, undefined);
  assert.equal(started.length, 0);
  assert.equal(b.trustOf(b.peers.get(outsider.identity.id)), "foreign");

  const genuine = await a.send("task", b.identity.id, { title: "已验证的同事", body: "补一个测试" });
  const genuineItem = await settle(genuine.item.id);
  assert.equal(genuineItem.trusted, true);
  assert.equal(genuineItem.status, "running");
  assert.equal(genuineItem.autoExecuted, true);
  assert.equal(started.length, 1);
  assert.equal(b.listAgents().find((agent) => agent.id === a.identity.id).verified, true);
});

test("a task can carry a session as background, and sends only recent user and assistant turns", async (t) => {
  const { make } = rig(t);
  const pages = [
    { messages: [{ id: "m1", role: "user", text: "u1" }, { id: "m2", role: "assistant", text: "a1" }, { id: "m3", role: "tool", text: "tool output" }], nextCursor: "m3" },
    { messages: [{ id: "m4", role: "system", text: "system note" }, { id: "m5", role: "user", text: "u2" }], nextCursor: null },
  ];
  const a = await make("attach-a", {
    host: {
      readSession: async (sessionId, { cursor }) => ({ ...pages[cursor ? 1 : 0], session: { kind: "app", workspacePath: "W:\\src", sourceServerId: "local", sessionId } }),
      sessionInfo: async () => ({ title: "修复登录跳转" }),
    },
  });
  const b = await make("attach-b", { discover: false });
  discoverEachOther(a, b);

  const preview = await call(a, "net_chat_read_session", { sessionId: "sess_1", maxMessages: 2 });
  assert.deepEqual(
    preview.structuredContent.messages.map((entry) => entry.text),
    ["a1", "u2"],
  );
  assert.equal(preview.structuredContent.truncated, true);
  assert.equal(preview.structuredContent.total, 3);

  const sent = await call(a, "net_chat_send_task", {
    agent: b.identity.id, title: "修复登录跳转的网关重试", body: "请补上 Retry-After。", sessionId: "sess_1", attachSession: true, sessionMessages: 10,
  });
  assert.equal(sent.structuredContent.delivered, true);
  const received = b.inbox[0];
  // It is a task like any other; the session is background on it, not content of its own.
  assert.equal(received.kind, "task");
  assert.equal(received.payload.title, "修复登录跳转的网关重试");
  assert.equal(received.payload.body, "请补上 Retry-After。");
  assert.equal(received.payload.session.messages.map((entry) => entry.role).join(","), "user,assistant,user", "tool and system turns are not sent");
  assert.equal(received.payload.session.title, "修复登录跳转");

  const detail = await call(b, "net_chat_get_item", { id: received.id, offset: 1, limit: 2 });
  assert.deepEqual(
    detail.structuredContent.item.payload.session.messages.map((entry) => entry.text),
    ["a1", "u2"],
  );
  assert.equal(detail.structuredContent.item.payload.session.total, 3);
});

test("the question and answer that keep a task moving travel in both directions", async (t) => {
  const { make } = rig(t);
  const fed = [];
  const b = await make("thread-b", {
    discover: false,
    host: {
      listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "p1", sourceServerId: "local" }, title: "app" }] }),
      createSession: async () => ({ creation: "created", session: { kind: "app", workspacePath: "W:\\app", sourceServerId: "local", sessionId: "sess_1" } }),
      sendToSession: async ({ sessionId, prompt }) => {
        fed.push({ sessionId, prompt });
        return { admission: "accepted", delivery: "queued", session: { sessionId }, operation: {} };
      },
    },
  });
  const a = await make("thread-a");
  discoverEachOther(a, b);
  await a.updateIdentity({ name: "alice" });

  const { item } = await a.send("task", b.identity.id, { title: "补分页参数", body: "列表接口缺少 page_size", workspaceHint: "app" });
  const taskB = b.inbox.find((entry) => entry.id === item.id);
  const taskA = () => a.outbox.find((entry) => entry.id === item.id);

  // Before the task is started the thread still works; nothing is fed to a session that does not exist.
  const note = await a.writeThread(item.id, { text: "顺便把排序也加上" });
  assert.equal(note.delivery, "delivered");
  await pause(200);
  assert.deepEqual(taskB.thread.map((entry) => [entry.from, entry.text]), [["peer", "顺便把排序也加上"]]);
  assert.equal(fed.length, 0, "no session yet, so nothing to feed");

  // B starts the task and asks A to choose.
  await b.respond(taskB.id, "execute", { open: false });
  const question = await b.respond(taskB.id, "reply", { text: "page_size 上限是多少？", options: ["50", "100", "200"] });
  await pause(200);
  const asked = taskA().thread.at(-1);
  assert.deepEqual([asked.from, asked.options], ["peer", ["50", "100", "200"]]);
  assert.equal(asked.answer, undefined);
  // The question was already in the session's context when B asked it; only what arrives later is fed.
  assert.equal(fed.length, 0);

  // A answers by choosing; both copies of the thread show the question settled.
  const waiting = b.waitAnswer(taskB, { questionId: asked.id, timeoutMs: 5000 });
  await a.writeThread(item.id, { text: "100", answerOf: asked.id });
  assert.equal((await waiting)?.text, "100", "the waiting side resumes with the choice");
  await pause(300);
  assert.equal(taskA().thread.find((entry) => entry.id === asked.id).answer.text, "100");
  assert.equal(taskB.thread.find((entry) => entry.id === asked.id).answer.text, "100");
  // ...and the answer is put in front of B's running session.
  assert.equal(fed.length, 1);
  assert.equal(fed[0].sessionId, "sess_1");
  assert.match(fed[0].prompt, /<<<NETCHAT_MESSAGE\n100\nNETCHAT_MESSAGE>>>/);
  assert.match(fed[0].prompt, /发起人 alice 在任务「补分页参数」里发来了新消息/);
  assert.equal(taskB.thread.at(-1).fed?.delivery, "queued", "the thread records that the session took it");

  // A plain message from A is fed the same way.
  await a.writeThread(item.id, { text: "另外加个 created_at 倒序" });
  await pause(300);
  assert.equal(fed.length, 2);
  assert.match(fed[1].prompt, /created_at 倒序/);
});

test("a sender is never fed into the session the other machine is running", async (t) => {
  const { make } = rig(t);
  const fed = { a: [], b: [] };
  const hostFor = (side) => ({
    listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "p1", sourceServerId: "local" }, title: "app" }] }),
    createSession: async () => ({ creation: "created", session: { kind: "app", workspacePath: "W:\\app", sourceServerId: "local", sessionId: `sess_${side}` } }),
    sendToSession: async ({ sessionId, prompt }) => {
      fed[side].push({ sessionId, prompt });
      return { admission: "accepted", delivery: "start_now", session: { sessionId }, operation: {} };
    },
  });
  const a = await make("feed-a", { host: hostFor("a") });
  const b = await make("feed-b", { host: hostFor("b"), discover: false });
  discoverEachOther(a, b);

  const { item } = await a.send("task", b.identity.id, { title: "t", body: "b", workspaceHint: "app" });
  const taskA = () => a.outbox.find((entry) => entry.id === item.id);
  const taskB = () => b.inbox.find((entry) => entry.id === item.id);
  await b.respond(item.id, "execute", { open: false });
  await pause(300);
  // B is running it, and A has learned B's session id from the receipt.
  assert.equal(taskB().status, "running");
  assert.equal(taskA().status, "running");
  assert.equal(taskA().sessionId, "sess_b", "the sender knows the session id, but it lives on the other machine");

  // B writes into the thread: A must keep it in the thread and not offer it to its own host.
  await b.respond(item.id, "reply", { text: "正在改，稍等" });
  await pause(300);
  assert.equal(taskA().thread.at(-1).text, "正在改，稍等", "the message is on the sender's copy of the thread");
  assert.deepEqual(fed.a, [], "the sender never feeds a session it does not have");
  assert.equal(taskA().thread.at(-1).fed, undefined);
  assert.equal(taskA().thread.at(-1).feedError, undefined);

  // The other direction is the whole point: what A sends reaches B's running session.
  await a.writeThread(item.id, { text: "顺便加个索引" });
  await pause(300);
  assert.equal(fed.b.length, 1);
  assert.equal(fed.b[0].sessionId, "sess_b");
  assert.match(fed.b[0].prompt, /顺便加个索引/);
  assert.equal(taskB().thread.at(-1).fed?.delivery, "start_now");
});

test("an image sent from the panel travels by reference and lands as a file on the other side", async (t) => {
  // The panel uploads the bytes (base64) and the message names what came back; the envelope
  // carries only the reference, and B fetches the file from A. What B's session is told is
  // where the file is on B's machine.
  const { make } = rig(t);
  const prompts = [];
  const b = await make("attach-b", {
    discover: false,
    host: {
      listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "p1", sourceServerId: "local" }, title: "app" }] }),
      // The task is started after the picture arrived, so the picture is in the prompt the
      // session is created with, under the sender's notes before the start.
      createSession: async ({ prompt }) => {
        prompts.push(prompt);
        return { creation: "created", session: { kind: "app", workspacePath: "W:\\app", sourceServerId: "local", sessionId: "sess_1" } };
      },
      sendToSession: async ({ sessionId, prompt }) => {
        prompts.push(prompt);
        return { admission: "accepted", delivery: "queued", session: { sessionId }, operation: {} };
      },
    },
  });
  const a = await make("attach-a");
  discoverEachOther(a, b);
  const { item } = await a.send("task", b.identity.id, { title: "看看这个报错", body: "登录后白屏", workspaceHint: "app" });
  await pause(100);

  // The panel's way in: the task id only checks there is a thread to send into.
  const uploaded = a.uploadAttachment({ taskId: item.id, name: "error.png", mime: "image/png", dataBase64: ONE_PIXEL_PNG.toString("base64") });
  assert.match(uploaded.id, /^att_/);
  assert.equal(uploaded.size, ONE_PIXEL_PNG.length);
  assert.ok(uploaded.path.endsWith(".png") && uploaded.path.includes("attachments"), "kept under the data directory");
  assert.throws(() => a.uploadAttachment({ taskId: item.id, name: "x.exe", mime: "application/octet-stream", dataBase64: "TVo=" }), /不支持的附件类型/);
  assert.throws(() => a.uploadAttachment({ taskId: "msg_nosuchtask1", name: "x.png", mime: "image/png", dataBase64: ONE_PIXEL_PNG.toString("base64") }), /no longer exists/);

  // The message may say nothing and only carry the picture.
  const message = await a.writeThread(item.id, { text: "", attachmentIds: [uploaded.id] });
  assert.equal(message.delivery, "delivered");
  assert.deepEqual(message.attachments.map((file) => [file.id, file.fetched]), [[uploaded.id, true]], "the sender's copy knows where the file is");
  await pause(400);

  const taskB = b.inbox.find((entry) => entry.id === item.id);
  const got = taskB.thread.at(-1).attachments[0];
  assert.equal(got.id, uploaded.id);
  assert.equal(got.fetched, true, `B fetched the file from A (error: ${got.error})`);
  assert.ok(got.path && got.path.endsWith(".png"), "and kept it under its own attachments directory");
  assert.deepEqual(readFileSync(got.path), ONE_PIXEL_PNG, "byte for byte");

  // The envelope carried no bytes: the thread's own record of the message is small.
  const outbound = a.outbox.find((entry) => entry.kind === "reply" && entry.id === message.id);
  assert.deepEqual(outbound.payload.attachments, [{ id: uploaded.id, name: "error.png", mime: "image/png", size: ONE_PIXEL_PNG.length }], "only the reference travels");

  // A serves only what it has itself, for a task it has; the id alone reads nothing.
  const portA = a.port;
  const served = await requestBytes(portA, `/api/attachment?id=${uploaded.id}&taskId=${item.id}`);
  assert.equal(served.status, 200);
  assert.equal(served.mime, "image/png");
  assert.deepEqual(served.bytes, ONE_PIXEL_PNG);
  assert.equal((await requestBytes(portA, `/api/attachment?id=${uploaded.id}&taskId=msg_othertask1`)).status, 404, "another task's id does not open it");
  assert.equal((await requestBytes(portA, `/api/attachment?id=att_notmine00001&taskId=${item.id}`)).status, 404, "nor does an id this machine does not have");

  // What the session doing the work is told: the file, and where it is on its machine.
  await b.respond(taskB.id, "execute", { open: false });
  await pause(200);
  // The message arrived before the start, so it is in the prompt the session was created with.
  const prompt = prompts.at(-1) ?? "";
  assert.match(prompt, /发起人在任务开始前的补充/, "the picture's message is among the sender's notes");
  assert.match(prompt, /【附件】error\.png（image\/png，\d+ KB），已保存到本地：.+\.png/, "the session is told where the picture is");
  assert.match(prompt, /用读图工具查看/, "a picture is read with the image tool");

  // Reading it back, as the panel does to show it: only from the attachments directory.
  const read = b.readAttachment(got.path);
  assert.equal(read.mime, "image/png");
  assert.equal(read.dataBase64, ONE_PIXEL_PNG.toString("base64"));
  assert.throws(() => b.readAttachment(join(b.dir, "inbox.json")), /attachments/);
});

test("an agent attaches an image by path, and it reaches the other side the same way", async (t) => {
  const { make, dirs } = rig(t);
  const a = await make("attach-path-a");
  const b = await make("attach-path-b", {
    discover: false,
    host: {
      listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "p1", sourceServerId: "local" }, title: "app" }] }),
      createSession: async () => ({ creation: "created", session: { kind: "app", workspacePath: "W:\app", sourceServerId: "local", sessionId: "sess_1" } }),
    },
  });
  discoverEachOther(a, b);
  const { item } = await a.send("task", b.identity.id, { title: "分页参数", body: "列表接口缺少 page_size", workspaceHint: "app" });
  await pause(100);
  const taskB = b.inbox.find((entry) => entry.id === item.id);
  await b.respond(taskB.id, "execute", { open: false });

  // A file on B's machine, named by its absolute path: what an agent has when it says "send this screenshot".
  const scratch = mkdtempSync(join(tmpdir(), "netchat-attach-"));
  dirs.push(scratch);
  const picture = join(scratch, "报错截图.PNG");
  writeFileSync(picture, ONE_PIXEL_PNG);
  const exe = join(scratch, "tool.png.exe");
  writeFileSync(exe, "MZ fake");
  const text = join(scratch, "notes.txt");
  writeFileSync(text, "not a picture");

  const refused = async (files, pattern) => {
    await assert.rejects(call(b, "net_chat_respond", { itemId: taskB.id, action: "reply", text: "x", attachFiles: files }), pattern);
  };
  await refused([join(scratch, "missing.png")], /找不到文件/);
  await refused(["relative.png"], /绝对路径/);
  await refused([exe], /不支持的文件类型/);
  writeFileSync(join(scratch, "noext"), "nothing");
  await refused([join(scratch, "noext")], /不支持的文件类型/);
  await refused([picture, picture, picture, picture], /最多带 3 个附件/);

  const result = await call(b, "net_chat_respond", { itemId: taskB.id, action: "reply", text: "报错截图", attachFiles: [picture] });
  assert.match(result.content[0].text, /附了 1 个文件/, "the agent is told the picture went along");
  const sent = result.structuredContent.message;
  assert.equal(sent.attachments[0].name, "报错截图.PNG", "the file goes by its own name");
  assert.ok(sent.attachments[0].path, "kept under B's attachments directory");
  assert.ok(existsSync(sent.attachments[0].path), "the copy is there");

  await pause(400);
  const got = a.outbox.find((entry) => entry.id === item.id).thread.at(-1);
  assert.equal(got.text, "报错截图");
  assert.equal(got.attachments[0].fetched, true, `A fetched it from B (error: ${got.attachments[0].error})`);
  assert.deepEqual(readFileSync(got.attachments[0].path), ONE_PIXEL_PNG);
  assert.equal(got.attachments[0].name, "报错截图.PNG", "and knows it by the name the agent's file had");

  // With nothing to say and nothing attached, a message is refused; an unknown attachment id too.
  await assert.rejects(a.writeThread(item.id, { text: "   " }), /text is required/);
  await assert.rejects(a.writeThread(item.id, { text: "", attachmentIds: ["att_notkept000001"] }), /不在本机的附件目录里/);
});

test("documents, archives and source travel as files do; executables do not travel at all", async (t) => {
  // 0.12.0: the attachment layer is for any file the other side's agent can read. A pdf and a
  // zip go from the panel's upload and by an agent's path, land byte for byte, and the session is
  // told to read them with the file tool rather than the image tool. An executable is refused on
  // every way in, whatever it is called or typed as; a file named for one type and typed as
  // another is refused too.
  const { make } = rig(t);
  const fed = [];
  const b = await make("file-b", {
    discover: false,
    host: {
      listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "p1", sourceServerId: "local" }, title: "app" }] }),
      createSession: async ({ prompt }) => {
        fed.push({ sessionId: "sess_1", prompt });
        return { creation: "created", session: { kind: "app", workspacePath: "W:\\app", sourceServerId: "local", sessionId: "sess_1" } };
      },
      sendToSession: async ({ sessionId, prompt }) => {
        fed.push({ sessionId, prompt });
        return { admission: "accepted", delivery: "queued", session: { sessionId }, operation: {} };
      },
    },
  });
  const a = await make("file-a");
  discoverEachOther(a, b);
  const { item } = await a.send("task", b.identity.id, { title: "看这个 pdf", body: "需求见附件", workspaceHint: "app" });
  await pause(100);

  // The panel's upload: a pdf the browser reported no type for (common), judged by its name.
  const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF");
  const uploaded = a.uploadAttachment({ taskId: item.id, name: "需求说明.pdf", mime: "", dataBase64: PDF.toString("base64") });
  assert.equal(uploaded.mime, "application/pdf");
  assert.ok(uploaded.path.endsWith(".pdf"), "kept as a pdf");
  // An executable by the panel's way in: as "x.exe", as "x.pdf.exe", and as a pdf that is typed a png.
  assert.throws(() => a.uploadAttachment({ taskId: item.id, name: "tool.exe", mime: "application/octet-stream", dataBase64: "TVo=" }), /不支持的附件类型：tool.exe/);
  assert.throws(() => a.uploadAttachment({ taskId: item.id, name: "report.pdf.exe", mime: "application/pdf", dataBase64: "TVo=" }), /不支持的附件类型/);
  assert.throws(() => a.uploadAttachment({ taskId: item.id, name: "a.pdf", mime: "image/png", dataBase64: "TVo=" }), /类型应为 application\/pdf/);
  assert.throws(() => a.uploadAttachment({ taskId: item.id, name: "run.sh", mime: "text/x-sh", dataBase64: "bHM=" }), /不收可执行文件/);
  assert.throws(() => a.uploadAttachment({ taskId: item.id, name: "noext", mime: "", dataBase64: "TVo=" }), /不支持的附件类型/);

  // Sent with nothing said: the pdf alone is the message.
  await a.writeThread(item.id, { text: "", attachmentIds: [uploaded.id] });
  await pause(400);
  const taskB = b.inbox.find((entry) => entry.id === item.id);
  const got = taskB.thread.at(-1).attachments[0];
  assert.equal(got.fetched, true, "B fetched the pdf");
  assert.equal(got.mime, "application/pdf");
  assert.deepEqual(readFileSync(got.path), PDF, "byte for byte");

  // B starts the task: the session is told to read the pdf with the file tool, not the image tool.
  await b.respond(taskB.id, "execute", { open: false });
  await pause(200);
  const prompt = fed.at(-1).prompt;
  const pdfLine = prompt.split("\n").find((line) => line.includes("【附件】"));
  assert.match(pdfLine ?? "", /^【附件】需求说明\.pdf（application\/pdf，\d+ KB），已保存到本地：.+\.pdf。用读文件工具查看。$/, "the pdf line as written: " + pdfLine);

  // An agent's path: a zip and a python file go; a 6 MB zip goes (within the path's 20 MB, past the panel's 5 MB).
  const scratch = mkdtempSync(join(tmpdir(), "netchat-files-"));
  const zip = join(scratch, "bundle.zip");
  writeFileSync(zip, Buffer.alloc(6 * 1024 * 1024, 0x50));
  const py = join(scratch, "solve.py");
  writeFileSync(py, "print('hi')");
  const exe = join(scratch, "solver.exe");
  writeFileSync(exe, "MZ");
  const sh = join(scratch, "run.sh");
  writeFileSync(sh, "echo hi");
  await assert.rejects(call(b, "net_chat_respond", { itemId: taskB.id, action: "reply", text: "x", attachFiles: [exe] }), /不支持的文件类型：solver.exe/);
  await assert.rejects(call(b, "net_chat_respond", { itemId: taskB.id, action: "reply", text: "x", attachFiles: [sh] }), /不收可执行文件：run.sh/);
  const result = await call(b, "net_chat_respond", { itemId: taskB.id, action: "reply", text: "附上脚本和打包", attachFiles: [zip, py] });
  assert.match(result.content[0].text, /附了 2 个文件/, "the agent is told two files went along");
  // A 6 MB file takes a moment to fetch; wait for both to land rather than guess.
  const gotA = a.outbox.find((entry) => entry.id === item.id).thread.at(-1);
  for (let i = 0; i < 40 && gotA.attachments.some((file) => !file.fetched && !file.error); i++) await pause(250);
  assert.deepEqual(gotA.attachments.map((file) => [file.name, file.fetched, file.error ?? null]), [["bundle.zip", true, null], ["solve.py", true, null]]);
  assert.equal(statSync(gotA.attachments[0].path).size, 6 * 1024 * 1024, "the 6 MB zip came whole");
  rmSync(scratch, { recursive: true, force: true });
});

test("a thread message can be put in front of the session doing the task, at the owner's ask", async (t) => {
  // The panel's "插入会话" (net_chat_insert_into_session): the message goes to the session as
  // feedSession would send it, but on request — again if it was already fed — and only for a task
  // this machine is doing that has been started and is not over.
  const { make } = rig(t);
  const fed = [];
  const b = await make("insert-b", {
    discover: false,
    host: {
      listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "p1", sourceServerId: "local" }, title: "app" }] }),
      createSession: async ({ prompt }) => {
        fed.push({ sessionId: "sess_1", prompt });
        return { creation: "created", session: { kind: "app", workspacePath: "W:\\app", sourceServerId: "local", sessionId: "sess_1" } };
      },
      sendToSession: async ({ sessionId, prompt }) => {
        fed.push({ sessionId, prompt });
        return { admission: "accepted", delivery: "queued", session: { sessionId }, operation: {} };
      },
    },
  });
  const a = await make("insert-a");
  discoverEachOther(a, b);
  const { item } = await a.send("task", b.identity.id, { title: "分页参数", body: "列表接口缺少 page_size", workspaceHint: "app" });
  await pause(100);
  const taskB = b.inbox.find((entry) => entry.id === item.id);
  // A says something before B starts: it is in the thread, fed to no session yet.
  await a.writeThread(item.id, { text: "默认给 20 条" });
  await pause(200);
  const note = taskB.thread.at(-1);
  assert.equal(note.text, "默认给 20 条");
  assert.equal(note.fed, undefined, "nothing was fed: there is no session yet");

  const insert = (messageId) => call(b, "net_chat_insert_into_session", { itemId: taskB.id, messageId });
  // Not started: there is no session to insert into.
  await assert.rejects(insert(note.id), /还没有开始执行/);
  // A task this machine sent is not one it can insert into: its session is on the other side.
  // From A the task is not in the inbox at all, which is how the tool puts it.
  await assert.rejects(call(a, "net_chat_insert_into_session", { itemId: item.id, messageId: note.id }), /不是从会话发出的/);
  // A message that is not in the thread.
  await assert.rejects(insert("msg_notinthethread1"), /不在任务的线程里/);

  await b.respond(taskB.id, "execute", { open: false });
  await pause(100);
  // The notes before the start went in with the prompt; now a later one arrives and is fed on its own.
  await a.writeThread(item.id, { text: "上限 100" });
  await pause(300);
  const later = taskB.thread.at(-1);
  assert.equal(later.fed?.delivery, "queued", "fed on arrival, as before");
  const fedBefore = fed.length;

  // The owner asks for it again: it goes to the session once more, and the thread says it was the owner.
  const result = await insert(later.id);
  assert.deepEqual(result.structuredContent, { sessionId: "sess_1", delivery: "queued" });
  assert.equal(fed.length, fedBefore + 1, "sent to the session again");
  assert.match(fed.at(-1).prompt, /<<<NETCHAT_MESSAGE\n上限 100\nNETCHAT_MESSAGE>>>/, "quoted as material, as feedSession does");
  assert.match(fed.at(-1).prompt, /发起人 .* 在任务「分页参数」里发来了新消息/);
  assert.equal(later.fed.by, "owner", "the thread remembers it was the owner's ask");
  // And an earlier message, never fed, can be inserted too.
  await insert(note.id);
  assert.equal(note.fed.by, "owner");
  assert.match(fed.at(-1).prompt, /默认给 20 条/);

  // Once the task is over, its session is still there to be asked more of: the owner can take
  // a message back to it, and the session runs another turn on it.
  await b.respond(taskB.id, "done", { text: "done" });
  const fedBeforeDone = fed.length;
  const again = await insert(later.id);
  assert.equal(again.structuredContent.sessionId, "sess_1", "a finished task still inserts into its session");
  assert.equal(fed.length, fedBeforeDone + 1);
  assert.match(fed.at(-1).prompt, /上限 100/);
});

test("a receipt of a task sent from a session can be taken back to that session, so it learns how the work stands", async (t) => {
  // The other way round: the task was sent by A's agent from a session; B takes it on and
  // finishes it. The owner has A's panel put B's receipt ("done: …") in front of the session that
  // asked for the work, which is told how the work stands in the other side's words.
  const { make } = rig(t);
  const fedA = [];
  const a = await make("receipt-a", {
    host: {
      sendToSession: async ({ sessionId, prompt }) => {
        fedA.push({ sessionId, prompt });
        return { admission: "accepted", delivery: "queued", session: { sessionId }, operation: {} };
      },
    },
  });
  const b = await make("receipt-b", {
    discover: false,
    host: {
      listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "p1", sourceServerId: "local" }, title: "app" }] }),
      createSession: async () => ({ creation: "created", session: { kind: "app", workspacePath: "W:\\app", sourceServerId: "local", sessionId: "sess_b" } }),
    },
  });
  discoverEachOther(a, b);
  // Sent from a session of A's (an agent's task): that is the session a receipt goes back to.
  const { item } = await a.send("task", b.identity.id, { title: "加索引", body: "订单表按 created_at 加索引", workspaceHint: "app" }, { originSessionId: "sess_asker" });
  await pause(100);
  const taskB = b.inbox.find((entry) => entry.id === item.id);
  await b.respond(taskB.id, "execute", { open: false });
  await pause(150);
  await b.respond(taskB.id, "done", { text: "改了 migration/003.sql" });
  await pause(400);
  const taskA = a.outbox.find((entry) => entry.id === item.id);
  // "execute" reports started at once (no separate accepted), then done.
  assert.deepEqual(taskA.receipts.map((receipt) => receipt.status), ["started", "done"], "the receipts came back");

  // A receipt is named by its time; the panel says "receipt:<ts>".
  const done = taskA.receipts.at(-1);
  const result = await call(a, "net_chat_insert_into_session", { itemId: item.id, messageId: `receipt:${done.ts}` });
  assert.deepEqual(result.structuredContent, { sessionId: "sess_asker", delivery: "queued" }, "it went to the session that asked for the work");
  assert.equal(fedA.length, 1);
  assert.match(fedA[0].prompt, /你通过 NetChat 发给 .* 的任务「加索引」有了进展/);
  assert.match(fedA[0].prompt, /<<<NETCHAT_RECEIPT/, "it is told as the other side's receipt, not as a message");
  assert.match(fedA[0].prompt, /已完成：改了 migration\/003.sql/);
  assert.equal(done.fed?.by, "owner", "the receipt remembers it was the owner's ask");

  // A thread message of the same task goes to that session too, quoted as material.
  const said = await a.writeThread(item.id, { text: "顺便把排序也加上" });
  await pause(150);
  const r2 = await call(a, "net_chat_insert_into_session", { itemId: item.id, messageId: said.id });
  assert.equal(r2.structuredContent.sessionId, "sess_asker");
  assert.match(fedA.at(-1).prompt, /<<<NETCHAT_MESSAGE\n顺便把排序也加上\nNETCHAT_MESSAGE>>>/);

  // A task sent from the panel has no session to go back to; an unknown receipt time is nothing.
  const { item: bare } = await a.send("task", b.identity.id, { title: "面板发的", body: "x", workspaceHint: "app" });
  await pause(100);
  await assert.rejects(call(a, "net_chat_insert_into_session", { itemId: bare.id, messageId: `receipt:${new Date().toISOString()}` }), /不在任务的线程里/);
  await b.respond(b.inbox.find((entry) => entry.id === bare.id).id, "execute", { open: false });
  await pause(150);
  await b.respond(b.inbox.find((entry) => entry.id === bare.id).id, "done", { text: "ok" });
  await pause(400);
  const bareDone = a.outbox.find((entry) => entry.id === bare.id).receipts.at(-1);
  await assert.rejects(call(a, "net_chat_insert_into_session", { itemId: bare.id, messageId: `receipt:${bareDone.ts}` }), /不是从会话发出的/);
});

test("a session is addressed by what the host lists of it, not by the bare id: ZCode's cold-session refusal", async (t) => {
  // On ZCode, sendToSession with a bare id answers "proto.sessionNotFound" for a session that is
  // in the store but not loaded — reported on 2026-12-30 for "插入会话". The call therefore
  // looks the session up in listSessions first and hands the host its own description (target)
  // of it, as executeInSession does. A session the host no longer lists is said to be gone.
  const { make } = rig(t);
  const sent = [];
  const listed = [{ sessionId: "sess_cold0000001", title: "cold one", status: "idle", target: { kind: "app", workspacePath: "W:\\app", sourceServerId: "local", sessionId: "sess_cold0000001" } }];
  const b = await make("cold-b", {
    discover: false,
    host: {
      listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "p1", sourceServerId: "local" }, title: "app" }] }),
      createSession: async () => ({ creation: "created", session: { kind: "app", workspacePath: "W:\\app", sourceServerId: "local", sessionId: "sess_cold0000001" } }),
      listSessions: async () => ({ sessions: listed }),
      // The host of the report: an id alone is a session it does not know.
      sendToSession: async ({ sessionId, target }) => {
        if (!target) return { admission: "rejected", reason: "proto.sessionNotFound: " + sessionId };
        sent.push({ sessionId, target });
        return { admission: "accepted", delivery: "queued", session: { sessionId }, operation: {} };
      },
    },
  });
  const a = await make("cold-a");
  discoverEachOther(a, b);
  const { item } = await a.send("task", b.identity.id, { title: "冷会话", body: "x", workspaceHint: "app" });
  await pause(100);
  const taskB = b.inbox.find((entry) => entry.id === item.id);
  await a.writeThread(item.id, { text: "一条要插进去的消息" });
  await pause(200);
  const note = taskB.thread.at(-1);
  await b.respond(taskB.id, "execute", { open: false });
  await pause(150);

  const result = await call(b, "net_chat_insert_into_session", { itemId: taskB.id, messageId: note.id });
  assert.equal(result.structuredContent.sessionId, "sess_cold0000001");
  assert.equal(sent.length, 1, "the host took it");
  assert.deepEqual(sent[0].target, listed[0].target, "addressed by the host's own description of the session, not the bare id");

  // The session gone from the host's list: said so, and nothing is sent.
  listed.length = 0;
  await assert.rejects(call(b, "net_chat_insert_into_session", { itemId: taskB.id, messageId: note.id }), /已经不在了/);
  assert.equal(sent.length, 1);
});

test("a question from the side doing the work is put to the session that asked for it, and that session answers", async (t) => {
  // The requester's agent answers for the user: the question goes to the session the task was sent
  // from (or a new one), with the ids needed to answer; the answer travels back and unblocks the asker.
  const { make } = rig(t);
  const delivered = { a: [], b: [] };
  const created = [];
  const hostFor = (side) => ({
    listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "p1", sourceServerId: "local" }, title: "app" }] }),
    createSession: async ({ prompt, title }) => {
      if (side === "a") created.push({ prompt, title });
      return { creation: "created", session: { kind: "app", workspacePath: "W:\\app", sourceServerId: "local", sessionId: `sess_${side}_${side === "a" ? created.length : 1}` } };
    },
    sendToSession: async ({ sessionId, prompt }) => {
      delivered[side === "a" ? "a" : "b"].push({ sessionId, prompt });
      return { admission: "accepted", delivery: "start_now", session: { sessionId }, operation: {} };
    },
  });
  const a = await make("ask-a", { host: hostFor("a") });
  const b = await make("ask-b", { host: hostFor("b"), discover: false });
  discoverEachOther(a, b);
  await a.updateSettings({ teamKey: "team-secret", autoExecute: "trusted", autoAnswer: "on", defaultProject: "p1" });
  await b.updateSettings({ teamKey: "team-secret", defaultProject: "p1" });

  // A sends from one of its sessions: that is where a question should come back to.
  const { item } = await a.send("task", b.identity.id, { title: "加索引", body: "给订单表加索引" }, { originSessionId: "sess_origin" });
  assert.equal(a.outbox.find((entry) => entry.id === item.id).originSessionId, "sess_origin");
  await b.respond(item.id, "execute", { open: false });
  await pause(200);

  const asked = await b.respond(item.id, "reply", { text: "唯一索引还是普通索引？", options: ["唯一", "普通"] });
  const questionId = asked.message.id;
  const settle = async () => {
    for (let i = 0; i < 40; i++) {
      const entry = a.outbox.find((candidate) => candidate.id === item.id)?.thread.find((m) => m.id === questionId);
      if (entry?.fed || entry?.feedError) return entry;
      await pause(50);
    }
    return a.outbox.find((candidate) => candidate.id === item.id)?.thread.find((m) => m.id === questionId);
  };
  const onA = await settle();
  assert.equal(delivered.a.length, 1, "the question was put to A's session");
  assert.equal(delivered.a[0].sessionId, "sess_origin", "to the session the task was sent from, which knows the work");
  assert.match(delivered.a[0].prompt, /唯一索引还是普通索引/);
  assert.match(delivered.a[0].prompt, /net_chat_write_thread/);
  assert.match(delivered.a[0].prompt, new RegExp(questionId), "the question's id, which the answer must name");
  assert.match(delivered.a[0].prompt, new RegExp(item.id), "the task's id");
  assert.equal(created.length, 0, "no new session while the originating one is known");
  assert.equal(onA.fed?.to, "origin");
  assert.equal(delivered.b.length, 0, "nothing is fed to the session doing the work by this");

  // A question already put to the session is not put again when the thread is re-read or re-saved.
  await a.answerQuestionFor(a.outbox.find((entry) => entry.id === item.id), onA);
  assert.equal(delivered.a.length, 1);

  // The requester's agent answers as it was told; B, waiting on the question, gets the choice.
  await a.writeThread(item.id, { text: "唯一", answerOf: questionId });
  await pause(300);
  const answerOnB = b.inbox.find((entry) => entry.id === item.id).thread.find((m) => m.id === questionId);
  assert.equal(answerOnB.answer.text, "唯一");
  assert.equal(delivered.b.length, 1, "and the answer reaches the session doing the work");
  assert.match(delivered.b[0].prompt, /唯一/);
});

test("a question starts a session when the task was sent from the panel, and the next goes to it; the sender being unverified does not matter", async (t) => {
  const { make } = rig(t);
  const created = [];
  const fed = [];
  const host = {
    listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "p1", sourceServerId: "local" }, title: "app" }] }),
    createSession: async ({ prompt, title }) => {
      created.push({ prompt, title });
      return { creation: "created", session: { sessionId: `sess_answer_${created.length}` } };
    },
    sendToSession: async ({ sessionId, prompt }) => {
      fed.push({ sessionId, prompt });
      return { admission: "accepted", delivery: "start_now" };
    },
  };
  const a = await make("panel-a", { host });
  // B's own host: its session for doing the work is not the one answering questions.
  const bHost = {
    ...host,
    createSession: async () => ({ creation: "created", session: { sessionId: "sess_b_work" } }),
  };
  const b = await make("panel-b", { host: bHost, discover: false });
  discoverEachOther(a, b);
  // No team key at all: automatic answering is the owner's choice and does not depend on who asks.
  await a.updateSettings({ autoAnswer: "on" });
  await b.updateSettings({ defaultProject: "p1" });

  // From the panel there is no session: the first question starts one, and the next goes to it.
  const { item } = await a.send("task", b.identity.id, { title: "面板发的", body: "b" });
  await b.respond(item.id, "execute", { open: false });
  await pause(200);
  const first = await b.respond(item.id, "reply", { text: "哪个分支？", options: ["main", "dev"] });
  const settle = async (questionId) => {
    for (let i = 0; i < 40; i++) {
      const entry = a.outbox.find((candidate) => candidate.id === item.id)?.thread.find((m) => m.id === questionId);
      if (entry?.fed || entry?.feedError || a.outbox.find((candidate) => candidate.id === item.id)?.answerSessionId) return entry;
      await pause(50);
    }
    return a.outbox.find((candidate) => candidate.id === item.id)?.thread.find((m) => m.id === questionId);
  };
  await settle(first.message.id);
  assert.equal(created.length, 1, "a session was started for the question");
  assert.match(created[0].title, /回答：面板发的/);
  assert.match(created[0].prompt, /net_chat_write_thread/);
  const taskA = a.outbox.find((entry) => entry.id === item.id);
  assert.ok(taskA.answerSessionId, "the task remembers the session that answers for it");
  assert.equal(taskA.thread.find((entry) => entry.id === first.message.id)?.trusted, false, "the sender is not verified, and the question is answered all the same");
  const second = await b.respond(item.id, "reply", { text: "再问一个？", options: ["是", "否"] });
  await settle(second.message.id);
  assert.equal(created.length, 1, "the second question goes to that session rather than starting another");
  assert.equal(fed.length, 1);
  assert.equal(fed[0].sessionId, taskA.answerSessionId);

  // Off again: the next question waits for the owner.
  await a.updateSettings({ autoAnswer: "off" });
  const third = await b.respond(item.id, "reply", { text: "再来？", options: ["是", "否"] });
  await pause(300);
  assert.equal(fed.length, 1, "nothing put to the session with auto-answer off");
  const entry = a.outbox.find((candidate) => candidate.id === item.id).thread.find((m) => m.id === third.message.id);
  assert.equal(entry.fed, undefined, "and nothing marked as fed: it is the owner's to answer now");
});

test("auto-answer and Feishu reminders exclude each other: whichever is turned on second is refused", async (t) => {
  const { make } = rig(t);
  const a = await make("excl", { discover: false });
  assert.equal((await a.status()).settings.autoAnswer, "off", "off by default: the owner picks");
  assert.equal((await a.status()).settings.feishuNotify, false);
  await a.updateSettings({ autoAnswer: "on" });
  await assert.rejects(a.updateSettings({ feishuNotify: true }), /只能开一个/);
  assert.equal(a.settings.feishuNotify, false, "the refused change is not applied");
  await a.updateSettings({ autoAnswer: "off", feishuNotify: true });
  await assert.rejects(a.updateSettings({ autoAnswer: "on" }), /只能开一个/);
  assert.equal(a.settings.autoAnswer, "off");
  // Both in one patch, when they would combine, is refused as well; both off in one patch is fine.
  await assert.rejects(a.updateSettings({ autoAnswer: "on", feishuNotify: true }), /只能开一个/);
  await a.updateSettings({ autoAnswer: "off", feishuNotify: false });
  assert.deepEqual([a.settings.autoAnswer, a.settings.feishuNotify], ["off", false]);
  await assert.rejects(a.updateSettings({ autoAnswer: "yes" }), /off or on/);
  // What survives a restart is what was saved.
  await a.updateSettings({ feishuNotify: true });
  const reloaded = new NetChat({ dir: a.dir, logger, host: { label: "test" } });
  await reloaded.init();
  t.after(() => reloaded.stop().catch(() => {}));
  assert.equal(reloaded.settings.feishuNotify, true);
  assert.equal(reloaded.settings.autoAnswer, "off");
});

test("a machine heard from two addresses is reached on whichever answers: both are kept, and the one that works goes first", async (t) => {
  // A machine with a wired and a wireless interface announces on each, so its hellos arrive from
  // two addresses. The table used to keep only the latest, which made the address flip every
  // few seconds — and whenever it held the one this machine cannot reach, nothing got through
  // to a peer that was there all along.
  const { make } = rig(t);
  const b = await make("dual-b", { host: { label: "extension" } });
  await b.updateSettings({ announce: false });
  const WIRED = "192.0.2.72";
  const WIFI = "192.0.2.148";
  // What A's hello would carry; `port` is filled in per target below.
  const helloFrom = (port) => ({ v: C.PROTOCOL, k: "hello", id: "nc_dualhome00001", name: "双网卡", role: "", port, tag: null, ver: C.VERSION });

  // Heard from the wired address, then the wireless one, as the datagrams come in turn.
  b.onDatagram(Buffer.from(JSON.stringify(helloFrom(1))), { address: WIRED });
  b.onDatagram(Buffer.from(JSON.stringify(helloFrom(1))), { address: WIFI });
  let peer = b.peers.get("nc_dualhome00001");
  assert.equal(peer.host, WIRED, "the first address heard stays what everything else shows");
  assert.deepEqual(peer.hosts, [WIRED, WIFI], "and both are kept");

  // Three more rounds of the two, in either order: the address does not flip, and the panel is
  // not told about it each time.
  let seq = b.seq;
  for (let i = 0; i < 3; i += 1) {
    b.onDatagram(Buffer.from(JSON.stringify(helloFrom(1))), { address: WIFI });
    b.onDatagram(Buffer.from(JSON.stringify(helloFrom(1))), { address: WIRED });
  }
  peer = b.peers.get("nc_dualhome00001");
  assert.equal(peer.host, WIRED, "still the first address after more hellos from both");
  assert.equal(b.seq, seq, "and nothing was announced to the panel: the machine has not moved");

  // The address is also what is remembered across a restart of the records.
  await b.savePeers();
  const stored = JSON.parse(readFileSync(join(b.dir, "peers.json"), "utf8")).find((entry) => entry.id === "nc_dualhome00001");
  assert.deepEqual(stored.hosts, [WIRED, WIFI], "both addresses are on disk");

  // Now a real machine to deliver to, heard from on two addresses: one that nothing answers
  // on (not this machine's), and loopback, which is where it really is. The table keeps both in
  // the order heard, unreachable one first.
  const a = await make("dual-a", { host: { label: "extension" }, discover: false });
  await a.updateSettings({ announce: false });
  const LINK_LOCAL = "127.0.0.1";
  b.onDatagram(Buffer.from(JSON.stringify(a.hello())), { address: WIFI });
  b.onDatagram(Buffer.from(JSON.stringify(a.hello())), { address: LINK_LOCAL });
  peer = b.peers.get(a.identity.id);
  assert.deepEqual(peer.hosts, [WIFI, LINK_LOCAL], "heard on both: the unreachable one first, as it came");
  assert.equal(peer.host, WIFI);
  const envelope = () => buildEnvelope({ kind: "task", from: b.identity, to: a.identity.id, payload: { title: "双网卡", body: "b" } });
  const result = await b.deliver(peer, envelope(), { timeoutMs: 400, retries: 0 });
  assert.equal(result.ok, true, "delivered, on the second address tried");
  assert.equal(a.inbox.length, 1, "and it arrived once");
  // The address that answered goes to the front, so the next delivery starts there.
  peer = b.peers.get(a.identity.id);
  assert.equal(peer.host, LINK_LOCAL, "the address that answered is now first");
  assert.deepEqual(peer.hosts, [LINK_LOCAL, WIFI], "and the other is kept after it");
  // The next one is not even tried on the address that does not answer: it goes straight there.
  const before = a.inbox.length;
  await b.deliver(peer, buildEnvelope({ kind: "task", from: b.identity, to: a.identity.id, payload: { title: "再来", body: "b" } }), { timeoutMs: 400, retries: 0 });
  assert.equal(a.inbox.length, before + 1, "and the next delivery arrives too");

  // When none of the addresses answers, the error says all that were tried.
  peer.hosts = [WIRED, WIFI];
  peer.host = WIRED;
  await assert.rejects(
    b.deliver(peer, envelope(), { timeoutMs: 300, retries: 0 }),
    // Whether an unreachable address refuses the connection at once or lets the request run out
    // time depends on the network, so either report is right; what must hold is that every
    // address tried is named.
    (error) => ["delivery_failed", "delivery_timeout"].includes(error.code) && error.message.includes(WIRED) && error.message.includes(WIFI),
    "nothing reached on either address, and the error names both",
  );
  assert.equal(a.inbox.length, before + 1, "and nothing arrived");
  // Where they do not answer in time rather than refuse the connection, it is reported as a
  // timeout, naming every address waited for.
  await assert.rejects(
    b.deliver({ ...peer, hosts: ["10.255.255.1", "10.255.255.2"], host: "10.255.255.1" }, envelope(), { timeoutMs: 250, retries: 0 }),
    (error) => error.code === "delivery_timeout" && error.message.includes("10.255.255.1") && error.message.includes("10.255.255.2"),
    "a timeout on every address is one timeout, with them all named",
  );

  // A refusal is an answer: it is not retried on another address, which would say the same.
  await assert.rejects(
    // Addressed to someone else: the receiver refuses it outright.
    b.deliver({ ...peer, hosts: [LINK_LOCAL, WIFI] }, buildEnvelope({ kind: "task", from: b.identity, to: "nc_someoneelse01", payload: { title: "t", body: "b" } }), { timeoutMs: 400, retries: 0 }),
    (error) => error.code === "delivery_rejected",
    "a refusal is reported as one",
  );

  // A record from before addresses were kept has the one it holds: that is its whole list,
  // and a second is added when the machine is next heard from on another.
  const legacy = { id: "nc_legacy0000001", name: "旧记录", role: "", host: WIFI, port: 47920, lastSeen: 0, firstSeen: 0, tag: null, version: "", verified: false };
  assert.deepEqual(peerHosts(legacy, null), [WIFI], "the one address it has");
  assert.deepEqual(peerHosts(legacy, WIRED), [WIFI, WIRED], "and another when it is heard from one");
});

test("saying goodbye is honoured from any of a machine's addresses, not only the first", async (t) => {
  const { make } = rig(t);
  const b = await make("bye-b", { host: { label: "extension" } });
  await b.updateSettings({ announce: false });
  const WIRED = "192.0.2.72";
  const WIFI = "192.0.2.148";
  const hello = { v: C.PROTOCOL, k: "hello", id: "nc_dualbye000001", name: "双网卡", role: "", port: 47920, tag: null, ver: C.VERSION };
  b.onDatagram(Buffer.from(JSON.stringify(hello)), { address: WIRED });
  b.onDatagram(Buffer.from(JSON.stringify(hello)), { address: WIFI });
  assert.equal(b.isOnline(b.peers.get("nc_dualbye000001")), true);
  // It goes away from its other address.
  b.onDatagram(Buffer.from(JSON.stringify({ v: C.PROTOCOL, k: "bye", id: "nc_dualbye000001" })), { address: WIFI });
  assert.equal(b.isOnline(b.peers.get("nc_dualbye000001")), false, "heard from the second address, and taken as gone");
});

test("how long a round trip to each peer takes is measured now and then, and shown with its version; a peer that does not answer has none", async (t) => {
  const { make } = rig(t);
  const a = await make("rtt-a", { host: { label: "extension" } });
  const b = await make("rtt-b", { host: { label: "extension" }, discover: false });
  await a.updateSettings({ announce: false });
  discoverEachOther(a, b);
  // Before any round of measuring there is no number, and the panel is told so rather than shown a stale one.
  let shown = a.listAgents().find((agent) => agent.id === b.identity.id);
  assert.equal(shown.online, true);
  assert.equal(shown.version, C.VERSION, "the version comes from the announcement");
  assert.equal(shown.rtt, null, "nothing measured yet");
  await a.measurePeers();
  shown = a.listAgents().find((agent) => agent.id === b.identity.id);
  assert.equal(Number.isFinite(shown.rtt) && shown.rtt >= 0, true, `a round trip in milliseconds (${shown.rtt})`);
  assert.ok(shown.rtt < C.MEASURE_TIMEOUT_MS, "and within what was waited");
  // Announcements come five times as often as measurements, and each one rebuilds the record: the
  // reading must survive them, or the panel would see a number one moment in ten (it did).
  a.onDatagram(Buffer.from(JSON.stringify(b.hello())), { address: "127.0.0.1" });
  assert.equal(Number.isFinite(a.listAgents().find((agent) => agent.id === b.identity.id).rtt), true, "still there after the next announcement");
  // A peer that is announced but answers on none of its addresses gets null, not a number.
  const UNREACHABLE = "192.0.2.148";
  a.onDatagram(Buffer.from(JSON.stringify({ ...b.hello(), id: "nc_rttgone000001", name: "不应答", port: 1 })), { address: UNREACHABLE });
  const gone = a.peers.get("nc_rttgone000001");
  gone.hosts = [UNREACHABLE];
  gone.host = UNREACHABLE;
  // The unreachable one is waited for in full, and the whole file before this test took a while
  // too: announced again, as it would be every five seconds, so that b is still online.
  a.onDatagram(Buffer.from(JSON.stringify(b.hello())), { address: "127.0.0.1" });
  a.onDatagram(Buffer.from(JSON.stringify({ ...b.hello(), id: "nc_rttgone000001", name: "不应答", port: 1 })), { address: UNREACHABLE });
  const measuring = Date.now();
  await a.measurePeers();
  // Waiting for the unreachable one is bounded, connecting included: a machine whose cable was
  // pulled is still announced for a while, and the kernel keeps trying to reach it for far
  // longer than the probe's limit if the probe does not stop it (seen: 20 s, which ran the
  // online peer's own announcement out in the meantime).
  assert.ok(Date.now() - measuring < C.MEASURE_TIMEOUT_MS * 3, `one probe waits no longer than its limit (${Date.now() - measuring} ms)`);
  assert.equal(a.listAgents().find((agent) => agent.id === "nc_rttgone000001").rtt, null, "no answer: no number");
  assert.equal(Number.isFinite(a.listAgents().find((agent) => agent.id === b.identity.id).rtt), true, "the others keep theirs");
  // Heard from two addresses, the one that answers goes first, as with a delivery.
  const real = a.peers.get(b.identity.id);
  real.hosts = [UNREACHABLE, ...real.hosts];
  real.host = UNREACHABLE;
  await a.measurePeers();
  assert.equal(real.host, real.hosts.find((host) => host !== UNREACHABLE), "the address that answered is now first");
  // The number is a moment's reading, not a record: it is not written to the table on disk.
  await a.savePeers();
  const stored = JSON.parse(readFileSync(join(a.dir, "peers.json"), "utf8")).find((entry) => entry.id === b.identity.id);
  assert.equal("rtt" in stored, false, "rtt is not kept with the peer");
  // And once the peer is gone, the panel is not shown a number for it.
  a.onDatagram(Buffer.from(JSON.stringify({ v: C.PROTOCOL, k: "bye", id: b.identity.id })), { address: "127.0.0.1" });
  assert.equal(a.listAgents().find((agent) => agent.id === b.identity.id).rtt, null, "offline: no number");
});

test("a Feishu code is claimed across the LAN: signed for each machine asked, and not asked of one machine too often", async (t) => {
  const { make } = rig(t);
  const a = await make("fc-a", { host: { label: "extension" } });
  const b = await make("fc-b", { host: { label: "extension" }, discover: false });
  discoverEachOther(a, b);
  await a.updateSettings({ teamKey: "team-secret" });
  await b.updateSettings({ teamKey: "team-secret" });
  discoverEachOther(a, b);

  // The code is B's. A asks B whether it is — the envelope is signed with the team key, for B.
  const { code } = await b.feishuInvite();
  const ask = (from, n, text = code) => buildEnvelope({ kind: "feishu_claim", from: { id: from.identity.id, name: from.identity.name, role: "" }, to: b.identity.id, payload: { code: text, openId: "ou_claim0000001", messageId: `om_claim${String(n).padStart(8, "0")}` }, teamKey: "team-secret" });
  const answer = await post(b.port, ask(a, 1));
  assert.equal(answer.body.ok, true, JSON.stringify(answer.body));
  assert.equal(answer.body.claimed, true, "B knows its own code and binds the account");
  assert.equal(b.feishuBook().bound("ou_claim0000001")?.openId, "ou_claim0000001");
  assert.equal(b.settings.feishuNotify, true, "and the reminders went on with the binding, as with any other");

  // A question is answered whoever signs it, as a task is delivered whoever signs it: the
  // signature says who to trust with automatic execution, not who may be spoken to. What keeps
  // a code from being guessed is that it is six characters of thirty, lives ten minutes and is
  // asked about a limited number of times (below) — not the signature on the question.
  const { code: second } = await b.feishuInvite();
  const unsigned = buildEnvelope({ kind: "feishu_claim", from: { id: a.identity.id, name: a.identity.name, role: "" }, to: b.identity.id, payload: { code: second, openId: "ou_claim0000002", messageId: "om_claim00000002" } });
  const answered = await post(b.port, unsigned);
  assert.equal(answered.body.claimed, true, "the code is B's, whoever asks");
  assert.equal(b.feishuBook().bound("ou_claim0000002")?.openId, "ou_claim0000002");

  // Past the limit, a question is refused whatever it holds: one installation asking more often
  // than a person can bind is guessing at codes.
  for (let i = 4; i <= C.FEISHU_CLAIM_RATE_MAX + 1; i += 1) await post(b.port, ask(a, i, "ZZZZZZ"));
  const oneTooMany = await post(b.port, ask(a, 99, "ZZZZZZ"));
  assert.equal(oneTooMany.body.ok, false, "past the limit the question is refused");
  assert.equal(oneTooMany.body.reason, "rate_limited");
});

test("feedback that names no shared task is dropped, never filed as content", async (t) => {
  const { make } = rig(t);
  const a = await make("stray-a");
  const b = await make("stray-b", { discover: false });
  discoverEachOther(a, b);
  const stranger = { id: "nc_stranger0001", name: "stranger" };

  const strayReply = await post(b.port, replyEnvelope(stranger.id, b.identity.id, "msg_strayreply01", "msg_nosuchtask01"));
  assert.equal(strayReply.body.ignored, true);
  assert.equal(b.inbox.length, 0, "a thread message with no thread is not content");

  // Even from the right peer, a task id that does not exist here is not a thread.
  const unknownTask = await post(b.port, replyEnvelope(a.identity.id, b.identity.id, "msg_strayreply02", "msg_notask00001"));
  assert.equal(unknownTask.body.ignored, true);
  assert.equal(b.inbox.length, 0);

  // A thread message is only accepted from the other party of that task.
  const { item } = await a.send("task", b.identity.id, { title: "t", body: "b" });
  const impostor = await post(b.port, replyEnvelope(stranger.id, b.identity.id, "msg_strayreply03", item.id));
  assert.equal(impostor.body.ignored, true, "a stranger cannot write into someone else's thread");
  assert.equal(b.inbox[0].thread, undefined);
  const own = await post(b.port, replyEnvelope(a.identity.id, b.identity.id, "msg_strayreply04", item.id));
  assert.equal(own.body.duplicate, false);
  assert.equal(b.inbox[0].thread.length, 1);
});

test("without the host hook a message waits in the thread and the waiter can time out", async (t) => {
  const { make } = rig(t);
  const b = await make("nofeed-b", {
    discover: false,
    host: {
      listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "p1", sourceServerId: "local" }, title: "app" }] }),
      createSession: async () => ({ creation: "created", session: { sessionId: "sess_1" } }),
      // No sendToSession: an older host, or the MCP fallback process.
    },
  });
  const a = await make("nofeed-a");
  discoverEachOther(a, b);
  assert.equal((await call(b, "net_chat_status")).structuredContent.capabilities.sendToSession, false);

  const { item } = await a.send("task", b.identity.id, { title: "t", body: "b", workspaceHint: "app" });
  const taskB = b.inbox[0];
  await b.respond(taskB.id, "execute", { open: false });
  const question = await b.respond(taskB.id, "reply", { text: "哪个？", options: ["甲", "乙"] });
  await pause(200);
  await a.writeThread(item.id, { text: "甲", answerOf: question.message.id });
  await pause(200);
  // The answer is on the thread, so the session can still read it, even though it could not be fed.
  assert.equal(taskB.thread.find((entry) => entry.id === question.message.id).answer.text, "甲");
  assert.equal(taskB.thread.at(-1).fed, undefined);

  const unanswered = await b.respond(taskB.id, "reply", { text: "再问一个", options: ["丙", "丁"] });
  const started = Date.now();
  const result = await call(b, "net_chat_wait_answer", { itemId: taskB.id, timeoutMs: 1100 }, {}, { waitMs: 1100 });
  assert.ok(Date.now() - started >= 1000, "the wait lasts its timeout");
  assert.equal(result.structuredContent.answered, false);
  assert.equal(unanswered.message.options.length, 2, "the reply returns the message it sent, with its id");
  assert.equal(unanswered.message.delivery, "delivered");
});

test("questions and answers are validated before anything is sent", async (t) => {
  const { make } = rig(t);
  const a = await make("input-a");
  const b = await make("input-b", { discover: false });
  discoverEachOther(a, b);
  const { item } = await a.send("task", b.identity.id, { title: "t", body: "b" });
  const taskB = b.inbox[0];

  await assert.rejects(call(b, "net_chat_respond", { itemId: taskB.id, action: "reply", text: "", options: ["a"] }), (error) => error.code === "invalid_input");
  await assert.rejects(call(b, "net_chat_respond", { itemId: taskB.id, action: "reply", text: "q", options: ["a", "a"] }), (error) => error.code === "invalid_input");
  await assert.rejects(call(b, "net_chat_respond", { itemId: taskB.id, action: "reply", text: "q", options: [] }), (error) => error.code === "invalid_input");
  await assert.rejects(call(b, "net_chat_respond", { itemId: taskB.id, action: "reply", text: "q", answerOf: "msg_notthere0001" }), (error) => error.code === "not_found");
  await assert.rejects(call(b, "net_chat_write_thread", { taskId: "msg_notthere0001", text: "hi" }), (error) => error.code === "not_found");
  await assert.rejects(call(b, "net_chat_wait_answer", { itemId: "msg_notthere0001" }), (error) => error.code === "not_found");
  assert.equal(b.outbox.length, 0, "nothing was sent for the refused calls");

  const question = await b.respond(taskB.id, "reply", { text: "q", options: ["a", " b "] });
  assert.deepEqual(question.message.options, ["a", "b"], "choices are trimmed before they travel");
  await pause(200);
  // The sender side checks the answer against the questions it has received.
  await assert.rejects(a.writeThread(item.id, { text: "x", answerOf: "msg_notthere0001" }), (error) => error.code === "not_found");
  const answered = await call(a, "net_chat_write_thread", { taskId: item.id, text: "b", answerOf: question.message.id });
  assert.equal(answered.structuredContent.task.thread.find((entry) => entry.id === question.message.id).answer.text, "b", "the answer is recorded against the question");
  assert.match(answered.content[0].text, /已送达/);
});

test("agents can be addressed by a unique name or role, but not ambiguously", async (t) => {
  const { make } = rig(t);
  const a = await make("resolve");
  const fake = (id, name, role) => ({ id, name, role, host: "10.0.0.2", port: 1, lastSeen: Date.now(), firstSeen: 1, tag: null, version: "" });
  a.peers.set("nc_front000001", fake("nc_front000001", "Li Lei", "前端"));
  a.peers.set("nc_front000002", fake("nc_front000002", "Han Meimei", "前端"));
  assert.equal(a.resolveAgent("li lei").id, "nc_front000001");
  assert.equal(a.resolveAgent("nc_front000002").id, "nc_front000002");
  await assert.rejects(call(a, "net_chat_send_task", { agent: "前端", title: "t", body: "b" }), (error) => {
    assert.equal(error.code, "ambiguous_agent");
    assert.equal(error.candidates.length, 2);
    return true;
  });
  await assert.rejects(call(a, "net_chat_send_task", { agent: "nobody", title: "t", body: "b" }), (error) => error.code === "agent_not_found");
  await assert.rejects(call(a, "net_chat_send_task", { agent: "Li Lei", title: "t", body: "" }), (error) => error.code === "invalid_input");
});

test("the default inbox view keeps open work and hides finished items", async (t) => {
  const { make } = rig(t);
  const a = await make("inbox-view", { discover: false });
  const entry = (id, status) => ({ id, kind: "task", status, from: { id: "nc_x", name: "x" }, payload: { title: id, body: "b" }, readAt: null, thread: [] });
  a.inbox.push(entry("msg_new000000001", "new"), entry("msg_run000000001", "running"), entry("msg_acc000000001", "accepted"), entry("msg_done000000001", "done"), entry("msg_dec000000001", "declined"), entry("msg_fail000000001", "failed"));
  // A task must not vanish from the default view the moment it is started.
  const open = (await call(a, "net_chat_inbox")).structuredContent.items.map((item) => item.id);
  assert.deepEqual(open, ["msg_new000000001", "msg_run000000001", "msg_acc000000001"], "new, running and accepted stay; done, declined and failed go");
  const all = (await call(a, "net_chat_inbox", { includeHandled: true })).structuredContent.items.map((item) => item.id);
  assert.equal(all.length, 6);
});

test("the open-tasks view lists this machine's unfinished work and the sent tasks still waiting on the other side", async (t) => {
  const { make } = rig(t);
  const a = await make("open-tasks", { discover: false });
  const peer = { id: "nc_lin000000001", name: "Lin Da", role: "前端" };
  const hiddenPeer = { id: "nc_hid000000001", name: "Hidden", role: "" };
  const me = a.identity;
  const received = (id, status, from = peer, extra = {}) => ({ id, kind: "task", status, from, to: me, receivedAt: "2026-12-03T10:00:00.000Z", ts: "2026-12-03T10:00:00.000Z", readAt: null, payload: { title: id, body: "b" }, thread: [], ...extra });
  const sent = (id, status, extra = {}) => ({ id, kind: "task", status, from: me, to: peer, ts: "2026-12-03T10:00:00.000Z", originSessionId: `sess_${id}`, payload: { title: id, body: "b" }, thread: [], receipts: [], ...extra });
  a.inbox.push(
    received("msg_run000000001", "running", peer, { sessionId: "sess_inbox_run001" }),
    received("msg_new000000001", "new", peer, { thread: [{ id: "q1", text: "Which?", from: "peer", fromName: "Lin Da", options: ["a", "b"] }] }),
    received("msg_done000000001", "done", peer, { sessionId: "sess_inbox_done01" }),
    received("msg_hid000000001", "running", hiddenPeer, { sessionId: "sess_inbox_hid001" }),
    { id: "msg_feishu0000001", kind: "task", via: "feishu", status: "new", from: { id: "nc_feishu0000001", name: "Feishu" }, to: me, receivedAt: "2026-12-03T10:00:00.000Z", ts: "2026-12-03T10:00:00.000Z", readAt: null, payload: { title: "feishu", body: "b" }, thread: [] },
    { id: "msg_note00000001", kind: "message", status: "new", from: peer, to: me, receivedAt: "2026-12-03T10:00:00.000Z", ts: "2026-12-03T10:00:00.000Z", readAt: null, payload: { text: "hi" }, thread: [] },
  );
  a.outbox.push(
    sent("msg_out_deliv0001", "delivered"),
    sent("msg_out_acc000001", "accepted"),
    sent("msg_out_run000001", "running", { receipts: [{ status: "started", ts: "2026-12-03T10:05:00.000Z" }], thread: [{ id: "q2", text: "Retry?", from: "peer", fromName: "Lin Da", options: ["1", "5"] }] }),
    sent("msg_out_done00001", "done", { receipts: [{ status: "done", ts: "2026-12-03T10:05:00.000Z" }] }),
    sent("msg_out_decl00001", "declined"),
    sent("msg_out_fail00001", "failed", { error: "offline" }),
    sent("msg_out_nosess001", "delivered", { originSessionId: null }),
    { ...sent("msg_out_hid000001", "running"), to: hiddenPeer },
  );
  a.hidden = new Set([hiddenPeer.id]);

  const { tasks, total } = (await call(a, "net_chat_open_tasks")).structuredContent;
  assert.equal(total, tasks.length);
  assert.deepEqual(tasks.map((entry) => [entry.id, entry.direction, entry.state, entry.sessionId, entry.questions]), [
    // Inbox work first, in stored order; the session the host started is where to jump.
    ["msg_run000000001", "in", "running", "sess_inbox_run001", 0],
    ["msg_new000000001", "in", "new", null, 1],
    // Sent tasks point back at the session they were sent from; done, declined and failed are left out.
    ["msg_out_deliv0001", "out", "delivered", "sess_msg_out_deliv0001", 0],
    ["msg_out_acc000001", "out", "accepted", "sess_msg_out_acc000001", 0],
    ["msg_out_run000001", "out", "running", "sess_msg_out_run000001", 1],
    ["msg_out_nosess001", "out", "delivered", null, 0],
  ], "inbox work and unfinished sent tasks only; the hidden party and the Feishu task stay out");
  assert.equal(tasks.some((entry) => ["msg_hid000000001", "msg_out_hid000001", "msg_feishu0000001", "msg_note00000001", "msg_out_done00001", "msg_out_decl00001", "msg_out_fail00001"].includes(entry.id)), false, "hidden parties, Feishu tasks, plain messages and finished sent tasks are not listed");
  assert.match((await call(a, "net_chat_open_tasks")).content[0].text, /sessionId=sess_inbox_run001/);
});

test("a task sent from the panel of a session is recorded as sent from that session, and keeps it when sent again", async (t) => {
  const { make } = rig(t);
  const a = await make("panel-origin", { discover: false });
  const b = await make("panel-origin-b", { discover: false });
  discoverEachOther(a, b);
  // The dsh shell forwards the panel's calls with the session whose column holds the panel as
  // the call's meta; a call without it is one from the left Sidebar's panel, which is no session's.
  const fromSession = await call(a, "net_chat_send_task", { agent: b.identity.id, title: "补一个用例", body: "空列表的用例。" }, { sessionId: "sess_panel", hostLabel: "dsh" });
  const fromPanel = await call(a, "net_chat_send_task", { agent: b.identity.id, title: "再补一个", body: "边界值。" });
  assert.equal(fromSession.structuredContent.item.originSessionId, "sess_panel", "the task remembers the session the panel sat in");
  assert.equal(fromSession.structuredContent.item.originHostLabel, "dsh");
  assert.equal(fromPanel.structuredContent.item.originSessionId, null, "the left Sidebar's panel is no session's, so its task has none to point back at");
  assert.equal(fromSession.structuredContent.item.status, "delivered");
  assert.equal(fromPanel.structuredContent.item.status, "delivered");
  // The list jumps back to that session, and to no other, for the two tasks.
  const listed = new Map((await call(a, "net_chat_open_tasks")).structuredContent.tasks.map((entry) => [entry.id, entry.sessionId]));
  assert.equal(listed.get(fromSession.structuredContent.item.id), "sess_panel");
  assert.equal(listed.get(fromPanel.structuredContent.item.id), null);
  // Sent again, the task keeps the session and the host it was sent from the first time: the
  // party has gone offline, so there is something to send again.
  a.peers.get(b.identity.id).port = 1; // nobody's: every delivery fails, and fast
  const { item: failed } = await a.send("task", b.identity.id, { title: "没送到的", body: "b" }, { originSessionId: "sess_again" });
  assert.equal(failed.status, "failed");
  assert.equal(failed.originHostLabel, "test");
  a.peers.get(b.identity.id).port = b.port; // back online, under a name the outbox entry does not know
  a.peers.get(b.identity.id).name = "Renamed peer";
  const again = await call(a, "net_chat_resend", { itemId: failed.id });
  assert.equal(again.structuredContent.item.status, "delivered", "sent again, and this time it arrives");
  assert.equal(again.structuredContent.item.originSessionId, "sess_again", "a task sent again still points at the session it came from");
  assert.equal(again.structuredContent.item.originHostLabel, "test");
  assert.equal(a.outbox.filter((entry) => entry.id === failed.id).length, 0, "the failed attempt leaves the outbox");
});

test("the poll tool blocks until something happens, then reports the new events", async (t) => {
  const { make } = rig(t);
  const a = await make("poll", { discover: false });
  const started = Date.now();
  const idle = await call(a, "net_chat_poll", { since: a.seq }, {}, { pollMs: 250 });
  assert.ok(Date.now() - started >= 200, "an idle poll waits for its timeout instead of returning at once");
  assert.equal(idle.structuredContent.seq, a.seq, "the result carries the sequence number the caller must send back");
  assert.deepEqual(idle.structuredContent.events, []);

  const waiting = call(a, "net_chat_poll", { since: a.seq }, {}, { pollMs: 5000 });
  await pause(50);
  a.onDatagram(Buffer.from(JSON.stringify({ v: 1, k: "hello", id: "nc_pollpeer00001", name: "Peer", role: "", port: 47920 })), { address: "10.0.0.9" });
  const woken = await waiting;
  assert.ok(Date.now() - started < 5000, "an event wakes the poll early");
  assert.deepEqual(woken.structuredContent.events.map((event) => event.type), ["peers"]);
});

test("inbound bursts are rate limited and oversized bodies are cut off", async (t) => {
  const { make } = rig(t);
  const a = await make("flood");
  const envelope = (index) => taskEnvelope("nc_spammer00001", a.identity.id, `msg_flood${String(index).padStart(5, "0")}`, "x");
  let last;
  for (let index = 0; index <= 90; index++) last = await post(a.port, envelope(index));
  assert.equal(last.status, 429);
  assert.equal(a.inbox.length, 90);
  assert.equal((await post(a.port, envelope(91))).status, 429, "still rate limited");

  const padded = await make("padded", { discover: false });
  // A well formed task whose body alone is past the envelope limit.
  const huge = { ...taskEnvelope("nc_spammer00001", padded.identity.id, "msg_big00000001"), payload: { title: "x", body: "x".repeat(1024 * 1024) } };
  assert.equal((await post(padded.port, huge)).status, 413);
  assert.equal(padded.inbox.length, 0);
});

test("a process that gives up the service does not write its older copy of the inbox over the file", async (t) => {
  // The MCP server and the extension host each load the inbox into their own memory, and either
  // may own the service for a while. When the owner changes, the one stepping down used to save
  // its copy as it stopped — putting back tasks the new owner had since marked read.
  const dir = mkdtempSync(join(tmpdir(), "netchat-test-handover-"));
  const entry = (id) => ({ id, kind: "task", status: "new", from: { id: "nc_x", name: "x" }, payload: { title: id, body: "b" }, readAt: null, thread: [] });
  const started = [];
  t.after(async () => {
    for (const chat of started) await chat.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  // Each one listens on its own port (the listen steps to the next when one is taken), as the
  // two processes on a real machine do not — but the file they share is what matters here.
  const open = async (listen) => {
    const chat = new NetChat({ dir, logger, host: { label: "test" } });
    chat.ops = createOps(chat);
    await chat.init();
    if (listen) await chat.listenTcp();
    started.push(chat);
    return chat;
  };

  const first = await open(true);
  first.inbox.push(entry("msg_handover0001"));
  await first.saveInbox();
  assert.equal((await first.status()).unread, 1);

  // The second instance loads the same file, then marks the task read, as the panel does.
  const second = await open(true);
  await call(second, "net_chat_mark_read", { ids: ["msg_handover0001"] });
  assert.equal((await second.status()).unread, 0);
  assert.equal(JSON.parse(readFileSync(join(dir, "inbox.json"), "utf8"))[0].readAt !== null, true, "the mark is on disk by the time the call returns");

  // The first instance steps down after that. What it has in memory still says unread.
  assert.equal(first.inbox[0].readAt, null);
  await first.stop();

  // A process started now loads the file: the task must still be read.
  const third = await open(false);
  assert.equal((await third.status()).unread, 0, "stopping a former owner must not bring read tasks back as unread");
});

test("looking at a task remembers how much of its thread was seen, on either side, so a reopened panel shows no news", async (t) => {
  // The panel used to keep the messages it had seen in its own memory, which is gone when it is
  // closed: every reply then counted as news again. The count now lives on the task.
  const { make } = rig(t);
  const a = await make("seen-thread", { discover: false });
  const entry = (id, thread) => ({ id, kind: "task", status: "running", from: { id: "nc_x", name: "x" }, payload: { title: id, body: "b" }, readAt: null, thread, receipts: [] });
  const reply = (id, from) => ({ id, ts: "2026-01-01T10:05:00.000Z", text: "hi", from });
  a.inbox.push(entry("msg_seen00000001", [reply("msg_r0000000001", "peer"), reply("msg_r0000000002", "me")]));
  a.outbox.push({ ...entry("msg_seen00000002", [reply("msg_r0000000003", "peer")]), status: "delivered", to: { id: "nc_x", name: "x" } });
  await Promise.all([a.saveInbox(), a.saveOutbox()]);

  await call(a, "net_chat_mark_read", { ids: ["msg_seen00000001", "msg_seen00000002"] });
  const inbox = (await call(a, "net_chat_inbox", { includeHandled: true })).structuredContent.items.find((item) => item.id === "msg_seen00000001");
  const outbox = (await call(a, "net_chat_outbox")).structuredContent.items.find((item) => item.id === "msg_seen00000002");
  assert.equal(inbox.seenThread, 1, "one of the two messages is the other side's");
  assert.ok(inbox.readAt, "the task itself is read as well");
  assert.equal(outbox.seenThread, 1, "a task this machine sent keeps the count too: its replies can be news");

  // What is on disk carries the same, so a process that loads it again agrees.
  const reloaded = new NetChat({ dir: a.dir, logger, host: { label: "test" } });
  reloaded.ops = createOps(reloaded);
  await reloaded.init();
  t.after(() => reloaded.stop().catch(() => {}));
  assert.equal(reloaded.outbox.find((item) => item.id === "msg_seen00000002").seenThread, 1);
  assert.equal((await reloaded.status()).unread, 0);

  // A reply that arrives after that is news again until the task is looked at once more.
  const fresh = reloaded.outbox.find((item) => item.id === "msg_seen00000002");
  fresh.thread.push(reply("msg_r0000000004", "peer"));
  await call(reloaded, "net_chat_mark_read", { ids: ["msg_seen00000002"] });
  assert.equal(reloaded.outbox.find((item) => item.id === "msg_seen00000002").seenThread, 2, "looking again covers the new message");
  // Marking what was already seen changes nothing and saves nothing.
  const before = reloaded.outbox.find((item) => item.id === "msg_seen00000002").seenThread;
  assert.deepEqual(await reloaded.markRead({ ids: ["msg_seen00000002"] }), { marked: false });
  assert.equal(reloaded.outbox.find((item) => item.id === "msg_seen00000002").seenThread, before);
});

// ---- notifications: what is said, and in what order, within what the host allows -------------------------

/** Waits until the service has no notification timer or debounce armed, so the next step starts from rest. */
async function quiesce(chat) {
  for (let i = 0; i < 60; i++) {
    if (!chat.notifyTimer && !chat.notifyDebounce) return;
    await pause(50);
  }
  assert.fail("notifications did not come to rest");
}

/** Waits until `read()` returns `count` entries (up to 3 s), so no test sleeps on a guess about a timer. */
async function untilCount(count, read, what) {
  for (let i = 0; i < 60; i++) {
    if (read().length >= count) return read();
    await pause(50);
  }
  assert.fail(`timed out waiting for ${what}; got ${JSON.stringify(read().map((entry) => entry.body ?? entry.title))}`);
}

test("notifications go out one a minute, most urgent first, and a question outranks a task and a receipt", async (t) => {
  const { make } = rig(t);
  const shown = [];
  const a = await make("notify", { host: { notify: async (input) => (shown.push(input), { shown: true }) } });
  const task = (id, title) => ({ id, kind: "task", status: "new", readAt: null, from: { id: "nc_peer00000001", name: "Lin Da" }, payload: { title, body: "b" }, thread: [], receipts: [] });
  const first = task("msg_ntf00000001", "加一个用例");
  // The host's minute is waited out by moving the service's clock, not the test's.
  const openWindow = () => {
    clearTimeout(a.notifyTimer);
    a.notifyTimer = null;
    a.notifyShownAt = Date.now() - 61_000;
    a.flushNotifications();
  };

  // Four things arrive in one breath: a receipt, a task, a question and a plain message. The
  // most urgent of them is said at once; the others wait for the host's window.
  a.outbox.unshift({ ...task("msg_ntf00000002", "旧的活"), to: { id: "nc_peer00000001", name: "Lin Da" }, status: "delivered", receipts: [] });
  a.notifyOf("receipt", a.outbox[0], { status: "done", detail: "好了" });
  a.notifyOf("task", first);
  a.notifyOf("question", first, { text: "用哪个断言库？" });
  a.notifyOf("reply", first, { text: "顺便说一下" });
  // What arrives together is gathered for a moment before the most urgent of it is picked.
  await untilCount(1, () => shown, "the question to go out");
  assert.deepEqual(shown.map((entry) => entry.title), ["Lin Da 提了一个问题，等你选择"], "the question goes first, and nothing else in the same minute");
  assert.match(shown[0].body, /加一个用例[\s\S]*用哪个断言库/);

  // The window opens again and again: what is left goes out in order of urgency, one a minute.
  openWindow();
  await pause(50);
  assert.equal(shown.at(-1).title, "Lin Da 发来任务", "the task next");
  openWindow();
  await pause(50);
  assert.equal(shown.at(-1).title, "Lin Da 发来消息", "then the plain message");
  openWindow();
  await pause(50);
  assert.equal(shown.at(-1).title, "Lin Da 已完成任务", "the receipt last");
  assert.equal(shown.length, 4);
  assert.equal(a.notifyQueue.length, 0, "nothing is left waiting");
});

test("a notification the host did not show does not close the window, and one that fails is not lost twice", async (t) => {
  const { make } = rig(t);
  const answers = [{ shown: false, reason: "focused" }, { shown: true }, new Error("boom"), { shown: true }];
  const shown = [];
  const a = await make("notify-skip", { host: { notify: async (input) => {
    shown.push(input);
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return next;
  } } });
  // The default gap after a skipped one is two seconds; the test has no time for that.
  a.notifyBurstGapMs = 20;
  const task = { id: "msg_ntf00000011", kind: "task", status: "new", from: { id: "nc_peer00000001", name: "Lin Da" }, payload: { title: "t", body: "b" } };
  a.notifyOf("task", task);
  a.notifyOf("task", { ...task, payload: { title: "第二个", body: "b" } });
  await untilCount(2, () => shown, "the skipped one not to close the window");
  // Both were queued in one breath, and within a kind the newest goes first, so their order
  // between them is not what this is about; that the second went out without a minute's wait is.
  assert.deepEqual(shown.map((entry) => entry.body).sort(), ["t", "第二个"].sort(), "the panel was in front, so the window stayed open and the next one went out at once");
  // The second one was shown, so the window is shut. Let the service come to rest first (the
  // answer to the last one arrives asynchronously and may still be re-arming its timer), then
  // open the window, and the host fails on what goes out.
  await quiesce(a);
  a.notifyShownAt = Date.now() - 61_000;
  a.notifyOf("task", { ...task, payload: { title: "第三个", body: "b" } });
  a.notifyOf("task", { ...task, payload: { title: "第四个", body: "b" } });
  await untilCount(4, () => shown, "the ones after the host error to go out");
  // Within a kind the newest goes first, and two queued in the same breath may share a millisecond,
  // so their order between them is not what this is about; both going out without a minute's wait is.
  assert.deepEqual(shown.slice(0, 2).map((entry) => entry.body).sort(), ["t", "第二个"].sort());
  assert.deepEqual(shown.slice(2).map((entry) => entry.body).sort(), ["第三个", "第四个"].sort(), "a host error does not keep the one after it waiting a minute either");
});

test("with reminders going to Feishu the host is told nothing: not while it is on, nor what had been waiting before it was turned on", async (t) => {
  // The owner asked for one place, not two: with 通知飞书 on, the same events were still shown as
  // the host's own notifications.
  const { make } = rig(t);
  const shown = [];
  const a = await make("notify-feishu", { host: { notify: async (input) => (shown.push(input), { shown: true }) } });
  const task = { id: "msg_ntf00000021", kind: "task", status: "new", from: { id: "nc_peer00000001", name: "Lin Da" }, payload: { title: "t", body: "b" } };
  const openWindow = () => {
    clearTimeout(a.notifyTimer);
    a.notifyTimer = null;
    a.notifyShownAt = Date.now() - 61_000;
    a.flushNotifications();
  };

  // On: nothing is asked of the host, and nothing is queued behind its minute.
  await a.updateSettings({ feishuNotify: true });
  a.notifyOf("task", task);
  a.notifyOf("question", task, { text: "用哪个断言库？" });
  a.notifyOf("receipt", task, { status: "declined", detail: "没空" });
  await pause(400);
  assert.equal(shown.length, 0, "the host is not told");
  assert.equal(a.notifyQueue.length, 0, "and nothing waits to be told");

  // Off: as before — the most urgent goes at once, the rest wait for the window.
  await a.updateSettings({ feishuNotify: false });
  a.notifyOf("task", task);
  a.notifyOf("question", task, { text: "用哪个断言库？" });
  await untilCount(1, () => shown, "the question to go out while reminders were off");
  assert.equal(shown[0].title, "Lin Da 提了一个问题，等你选择");
  assert.equal(a.notifyQueue.length, 1, "the task waits for the window");

  // Turned on before the window opens: what waited is dropped, not shown after it.
  await a.updateSettings({ feishuNotify: true });
  openWindow();
  await pause(100);
  assert.equal(shown.length, 1, "the one that waited is not shown now that Feishu is told");
  assert.equal(a.notifyQueue.length, 0, "and nothing is left");

  // Off again: the host is told as before.
  await a.updateSettings({ feishuNotify: false });
  openWindow();
  a.notifyOf("receipt", { ...task, to: { id: "nc_peer00000001", name: "Lin Da" } }, { status: "started" });
  await untilCount(2, () => shown, "the host told again once reminders are off");
  assert.equal(shown.at(-1).title, "Lin Da 开始执行任务");
});

test("what waits on the user is counted for the badge: unread tasks plus the other side's unanswered questions", async (t) => {
  const { make } = rig(t);
  const a = await make("attention", { discover: false });
  const entry = (id, mine, extra = {}) => ({ id, kind: "task", status: mine ? "delivered" : "running", readAt: null, from: { id: "nc_peer00000001", name: "Lin Da" }, to: { id: "nc_peer00000001", name: "Lin Da" }, payload: { title: "t", body: "b" }, thread: [], receipts: [], ...extra });
  let status = await a.status();
  assert.deepEqual([status.unread, status.openQuestions, status.attention], [0, 0, 0]);

  a.inbox.push(entry("msg_att00000001", false));
  a.inbox.push(entry("msg_att00000002", false, { readAt: "2026-01-01T00:00:00.000Z" }));
  a.outbox.push(entry("msg_att00000003", true, { readAt: "2026-01-01T00:00:00.000Z", thread: [{ id: "q1", from: "peer", options: ["a", "b"] }, { id: "q2", from: "peer", options: ["a", "b"], answer: { text: "a" } }, { id: "q3", from: "me", options: ["a", "b"] }] }));
  status = await a.status();
  assert.deepEqual([status.unread, status.openQuestions, status.attention], [1, 1, 2], "one unread task, one question still open on a task already read; answered and own questions do not count");
});

test("a party taken off the list takes its tasks out of the unread count and the badge number", async (t) => {
  const { make } = rig(t);
  const a = await make("attention-hidden", { discover: false });
  const entry = (id, from) => ({ id, kind: "task", status: "new", readAt: null, from, payload: { title: "t", body: "b" }, thread: [], receipts: [] });
  const lin = { id: "nc_lin000000001", name: "Lin Da" };
  const zhang = { id: "nc_zhang000001", name: "Zhang San" };
  a.inbox.push(entry("msg_hid00000001", lin), { ...entry("msg_hid00000002", lin), thread: [{ id: "q", from: "peer", options: ["a"] }] }, entry("msg_hid00000003", zhang));
  let status = await a.status();
  assert.deepEqual([status.unread, status.openQuestions, status.attention], [3, 1, 4]);
  await a.forgetAgent(lin.id);
  status = await a.status();
  assert.deepEqual([status.unread, status.openQuestions, status.attention], [1, 0, 1], "Lin Da's two tasks and her question no longer count; Zhang San's task still does");
  // What the model reads is not filtered: the records are there and a running task is still a task.
  const inbox = await call(a, "net_chat_inbox", { includeHandled: true });
  assert.equal(inbox.structuredContent.items.length, 3, "the inbox tool still lists every record; hiding is a view of the panel's list, not a deletion");
});

test("the badge number is unread received tasks plus open questions: a task sent from here is not unread, however new its replies", async (t) => {
  const { make } = rig(t);
  const a = await make("attention-sent", { discover: false });
  const lin = { id: "nc_lin000000001", name: "Lin Da" };
  a.inbox.push({ id: "msg_att00000021", kind: "task", status: "new", readAt: null, from: lin, payload: { title: "t", body: "b" }, thread: [], receipts: [] });
  a.outbox.push({ id: "msg_att00000022", kind: "task", status: "delivered", from: undefined, to: lin, payload: { title: "s", body: "b" }, thread: [{ id: "q", from: "peer", text: "?", options: ["a"] }], receipts: [] });
  const status = await a.status();
  assert.deepEqual([status.unread, status.openQuestions, status.attention], [1, 1, 2], "the sent task is not unread (it has no readAt either way); its open question is what counts");
});

/**
 * A host shaped like ZCode's (verified 2026-12-05): its listProjects gives a project's id and
 * title but not its path, while each session it lists says both the project and the directory it
 * works in. One project, in `folder`; `sessions` are the sessions it lists, `[sessionId, of]`,
 * and grow as it creates them; `created` collects what it was asked to create.
 */
function zcodeLikeHost({ projectId, title, folder, sessions = [], created = [] }) {
  const describe = (sessionId, of) => ({
    kind: "app",
    workspacePath: folder,
    sourceServerId: "local",
    sessionId,
    project: { kind: "app", projectId: of, sourceServerId: "local" },
  });
  return {
    label: "extension",
    listProjects: async () => ({ projects: [{ project: { kind: "app", projectId, sourceServerId: "local" }, title }] }),
    listSessions: async () => ({ sessions: sessions.map(([sessionId, of]) => ({ sessionId, title: `会话 ${sessionId}`, status: "idle", target: describe(sessionId, of) })) }),
    createSession: async ({ project, prompt, title: name }) => {
      const sessionId = `sess_${created.length + 1}`;
      created.push({ project, prompt, title: name });
      sessions.push([sessionId, project.projectId]);
      return { creation: "created", session: describe(sessionId, project.projectId) };
    },
    visibleSessions: async () => sessions.slice(-1).map(([sessionId, of]) => ({ sessionId, isDraft: false, focused: true, workspace: { workspacePath: folder } })),
    renameSession: async (sessionId, name) => ({ sessionId, title: name }),
    openSession: async (sessionId) => ({ status: "opened", sessionId }),
    notify: async () => ({ shown: true }),
  };
}

test("the executor's name for a project comes back with the receipt, goes out with the next task, and is kept by whoever executes that", async (t) => {
  // Three directories of one project, one on each machine, as a frontend, a backend and a client
  // would keep them. Nothing says they belong together but the name the first executor gives.
  const { make } = rig(t);
  const built = { a: [], b: [], c: [] };
  const a = await make("name-a", { discover: false, host: zcodeLikeHost({ projectId: "p-api", title: "cimp-backend", folder: "W:\\work\\cimp-backend", created: built.a }) });
  const b = await make("name-b", { discover: false, host: zcodeLikeHost({ projectId: "p-front", title: "cimp-frontend", folder: "D:\\code\\cimp-frontend", sessions: [["sess_b1", "p-front"]], created: built.b }) });
  const c = await make("name-c", { discover: false, host: zcodeLikeHost({ projectId: "p-client", title: "cimp-client", folder: "/home/c/cimp-client", created: built.c }) });
  discoverEachOther(a, b);
  discoverEachOther(b, c);
  const sendFromB = (agent, title) => call(b, "net_chat_send_task", { agent: agent.identity.id, title, body: "b" }, { sessionId: "sess_b1" });
  const names = async (chat) => (await call(chat, "net_chat_list_projects")).structuredContent.projects.map((entry) => entry.name);

  // Nothing is named yet: the task says which directory it came from, and nothing more.
  const first = await sendFromB(a, "加索引");
  assert.equal("projectName" in first.structuredContent.item.payload, false);
  assert.equal(first.structuredContent.item.originWorkspacePath, "D:\\code\\cimp-frontend", "the directory is asked of the host, as the call named only the session");

  // The executor names the project the task runs in. That is the directory's name from now on,
  // and the receipt takes it to the directory the task was sent from.
  const started = await call(a, "net_chat_respond", { itemId: first.structuredContent.item.id, action: "execute", open: false, projectId: "p-api", projectName: "  CIMP  " });
  assert.equal(started.structuredContent.item.project.projectId, "p-api");
  assert.equal(started.structuredContent.item.projectName, "CIMP", "kept as typed, without the stray whitespace");
  assert.deepEqual(await names(a), ["CIMP"]);
  assert.ok(a.events.some((event) => event.type === "projects"), "a name given is an event: a panel then lists the projects afresh");
  await pause(300);
  const sent = b.outbox.find((entry) => entry.id === first.structuredContent.item.id);
  assert.equal(sent.status, "running");
  assert.equal(sent.receipts.at(-1).projectName, "CIMP", "the receipt carries the name");
  assert.equal(sent.projectName, "CIMP", "so the sender's card shows it");
  assert.deepEqual(await names(b), ["CIMP"], "and the directory the task was sent from goes by it");

  // The next task sent from that directory carries the name. The one executing it picks the
  // project and confirms the name, which is the directory's there too.
  const second = await sendFromB(c, "补一个用例");
  assert.equal(second.structuredContent.item.payload.projectName, "CIMP");
  const done = await call(c, "net_chat_respond", { itemId: second.structuredContent.item.id, action: "execute", open: false, projectId: "p-client", projectName: "cimp" });
  assert.equal(done.structuredContent.item.projectName, "cimp");
  assert.deepEqual(await names(c), ["cimp"]);
  assert.match(built.c[0].prompt, /所属项目：CIMP/, "the session is told the project it works for");

  // From here on nobody picks: the one directory going by the task's name opens selected, whatever the case.
  for (const [agent, title, projectId, sessions] of [[c, "再来一个", "p-client", built.c], [a, "还有一个", "p-api", built.a]]) {
    const next = await sendFromB(agent, title);
    const ran = await call(agent, "net_chat_respond", { itemId: next.structuredContent.item.id, action: "execute", open: false });
    assert.equal(ran.structuredContent.item.project.projectId, projectId, `"${title}" runs in the directory going by the task's name`);
    assert.equal(sessions.length, 2);
  }

  // A name the executor changes is the name from then on, on the sender's side too.
  const renamed = await sendFromB(a, "换个名字");
  await call(a, "net_chat_respond", { itemId: renamed.structuredContent.item.id, action: "execute", open: false, projectName: "cimp2" });
  await pause(300);
  assert.equal(b.nameForPath("D:\\code\\cimp-frontend"), "cimp2", "the receipt renamed the sender's directory");
  assert.equal((await sendFromB(c, "带新名字")).structuredContent.item.payload.projectName, "cimp2");

  // The names are records, kept by directory: they are what the next start reads.
  await Promise.all([a.saveProjectRecords(), b.saveProjectRecords(), c.saveProjectRecords()]);
  assert.deepEqual(JSON.parse(readFileSync(join(a.dir, "projects.json"), "utf8")), [{ path: "W:\\work\\cimp-backend", name: "cimp2" }]);
  assert.deepEqual(JSON.parse(readFileSync(join(b.dir, "projects.json"), "utf8")), [{ path: "D:\\code\\cimp-frontend", name: "cimp2" }]);
  assert.deepEqual(JSON.parse(readFileSync(join(c.dir, "projects.json"), "utf8")), [{ path: "/home/c/cimp-client", name: "cimp" }]);
});

test("a project name is the owner's to give: two directories going by one are not chosen, an empty one takes it away, and automatic execution writes none", async (t) => {
  const { make } = rig(t);
  const created = [];
  const folders = { p1: "W:\\work\\cimp-backend", p2: "W:\\work\\cimp2-backend" };
  const taskIn = (chat, id, payload) => chat.inbox.unshift({ id, kind: "task", status: "new", from: { id: "nc_x", name: "x" }, payload, thread: [], receipts: [] });
  const b = await make("name-rules", {
    discover: false,
    host: {
      label: "extension",
      listProjects: async () => ({ projects: Object.keys(folders).map((projectId) => ({ project: { kind: "app", projectId, sourceServerId: "local" }, title: projectId })) }),
      listSessions: async () => ({
        sessions: [["sess_1", "p1"], ["sess_2", "p2"]].map(([sessionId, of]) => ({
          sessionId, title: sessionId, status: "idle",
          target: { kind: "app", workspacePath: folders[of], sourceServerId: "local", sessionId, project: { kind: "app", projectId: of, sourceServerId: "local" } },
        })),
      }),
      createSession: async ({ project }) => {
        created.push(project?.projectId ?? null);
        return { creation: "created", session: { sessionId: `sess_${created.length}`, workspacePath: folders[project?.projectId] } };
      },
      openSession: async (sessionId) => ({ status: "opened", sessionId }),
    },
  });
  const names = async () => (await call(b, "net_chat_list_projects")).structuredContent.projects.map((entry) => [entry.projectId, entry.name]);
  taskIn(b, "msg_name_two00001", { title: "t", body: "b", projectName: "cimp" });
  taskIn(b, "msg_name_one0001", { title: "t", body: "b", projectName: "cimp" });
  taskIn(b, "msg_name_none001", { title: "t", body: "b" });
  taskIn(b, "msg_name_loose01", { title: "t", body: "b" });

  // Two of this machine's directories go by the name, in different cases: which one a task of
  // that project belongs in is not for the service to say.
  b.setProjectName(folders.p1, "CIMP");
  b.setProjectName(folders.p2, "cimp");
  assert.deepEqual(await names(), [["p1", "CIMP"], ["p2", "cimp"]]);
  await assert.rejects(call(b, "net_chat_respond", { itemId: "msg_name_two00001", action: "execute" }), (error) => error.code === "project_required");

  // An empty name takes the directory's away. The other one is then the one going by it.
  const cleared = await call(b, "net_chat_respond", { itemId: "msg_name_one0001", action: "execute", open: false, projectId: "p1", projectName: "" });
  assert.equal(cleared.structuredContent.item.projectName, "", "the card is told the name is gone");
  assert.deepEqual(await names(), [["p1", ""], ["p2", "cimp"]]);
  const picked = await call(b, "net_chat_respond", { itemId: "msg_name_two00001", action: "execute", open: false });
  assert.equal(picked.structuredContent.item.project.projectId, "p2", "case does not count");

  // A start that says nothing about the name leaves it, and so does one outside any project.
  const silent = await call(b, "net_chat_respond", { itemId: "msg_name_none001", action: "execute", open: false, projectId: "p1" });
  assert.equal("projectName" in silent.structuredContent.item, false);
  assert.deepEqual(await names(), [["p1", ""], ["p2", "cimp"]]);
  const loose = await call(b, "net_chat_respond", { itemId: "msg_name_loose01", action: "execute", open: false, noProject: true, projectName: "cimp" });
  assert.equal("projectName" in loose.structuredContent.item, false, "with no project there is no directory to name");
  assert.equal(created.length, 4);

  // A receipt from before names were carried (0.3.18 and earlier) changes nothing.
  b.setProjectName(folders.p1, "kept");
  b.outbox.unshift({ id: "msg_oldreceipt001", kind: "task", to: { id: "nc_peer00001", name: "p" }, originSessionId: "sess_1", originWorkspacePath: folders.p1, payload: { title: "t", body: "b" }, receipts: [] });
  assert.equal(b.acceptReceipt({ threadId: "msg_oldreceipt001", from: { id: "nc_peer00001", name: "p" }, ts: new Date().toISOString(), payload: { status: "started", sessionId: "sess_9" } }).ok, true);
  assert.equal("projectName" in b.outbox[0], false);
  assert.equal(b.nameForPath(folders.p1), "kept", "a receipt without a name leaves the directory's as it was");

  // Automatic execution chooses by name where it can, but writes no name: nothing is kept on the
  // executor's behalf that nobody there said.
  const auto = [];
  const runner = await make("name-auto", {
    discover: false,
    host: {
      listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "p9", sourceServerId: "local" }, title: "other" }] }),
      createSession: async ({ project }) => {
        auto.push(project.projectId);
        return { creation: "created", session: { sessionId: "sess_auto", workspacePath: "W:\\other" } };
      },
    },
  });
  const sender = await make("name-auto-sender");
  discoverEachOther(runner, sender);
  await runner.updateSettings({ teamKey: "team-secret", autoExecute: "trusted", defaultProject: "p9" });
  await sender.updateSettings({ teamKey: "team-secret" });
  const sent = await sender.send("task", runner.identity.id, { title: "t", body: "b", projectName: "cimp" });
  for (let i = 0; i < 40 && !runner.inbox.find((entry) => entry.id === sent.item.id)?.autoExecuted; i++) await pause(50);
  assert.deepEqual(auto, ["p9"], "no directory here goes by that name, so the default project runs it");
  assert.equal(runner.nameForPath("W:\\other"), "", "and no name is written for it");
  const receipt = sender.outbox.find((entry) => entry.id === sent.item.id).receipts.at(-1);
  assert.equal(receipt.status, "started");
  assert.equal("projectName" in receipt, false, "the receipt names nothing");
});

test("a host whose sessions say no directory (as dsh's) is asked for the session's own info, and its projects place themselves", async (t) => {
  const { make } = rig(t);
  const created = [];
  const b = await make("name-dsh", {
    discover: false,
    host: {
      label: "dsh",
      // dsh says where a project is with the project itself; its sessions say neither project nor directory.
      listProjects: async () => ({ projects: [{ projectId: "ws-1", sourceServerId: "dsh", title: "cimp-backend", project: { projectId: "ws-1", sourceServerId: "dsh", workspaceId: "ws-1", path: "/srv/cimp-backend" } }] }),
      listSessions: async () => ({ sessions: [{ sessionId: "sess_1", title: "t", status: "idle", running: false }] }),
      sessionInfo: async () => ({ title: "t", workspacePath: "/srv/cimp-backend" }),
      createSession: async ({ project, prompt }) => {
        created.push({ project, prompt });
        return { creation: "created", session: { sessionId: "sess_2" } };
      },
    },
  });
  b.inbox.unshift({ id: "msg_dshname00001", kind: "task", status: "new", from: { id: "nc_x", name: "x" }, payload: { title: "t", body: "b" }, thread: [], receipts: [] });
  // The project's path says where it is; the session it created says nothing.
  const started = await call(b, "net_chat_respond", { itemId: "msg_dshname00001", action: "execute", open: false, projectId: "ws-1", projectName: "cimp" }, { hostLabel: "dsh" });
  assert.equal(started.structuredContent.item.projectName, "cimp");
  assert.equal(b.nameForPath("/srv/cimp-backend"), "cimp");
  assert.equal(created.length, 1);

  // A task sent from a session there carries the name: the session is asked where it works, as
  // its listing does not say.
  const a = await make("name-dsh-peer", { discover: false });
  discoverEachOther(a, b);
  const sent = await call(b, "net_chat_send_task", { agent: a.identity.id, title: "t", body: "b" }, { sessionId: "sess_1", hostLabel: "dsh" });
  assert.equal(sent.structuredContent.item.payload.projectName, "cimp");
  assert.equal(sent.structuredContent.item.originWorkspacePath, "/srv/cimp-backend");
});
