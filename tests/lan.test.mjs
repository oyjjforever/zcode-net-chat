import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createOps } from "../plugins/zcode-net-chat/core/ops.mjs";
import { NetChat, broadcastAddresses } from "../plugins/zcode-net-chat/core/netchat.mjs";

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

function messageEnvelope(fromId, toId, msgId, text = "hi") {
  return { v: 1, kind: "message", msgId, ts: new Date().toISOString(), from: { id: fromId, name: "sender" }, to: toId, payload: { text } };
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
  assert.equal(sent.replies[0].text, "page_size 上限是多少？");
  assert.equal(received.replies.length, 1);
});

test("a redelivery of the same envelope is a no-op", async (t) => {
  const { make } = rig(t);
  const a = await make("dup-a");
  const b = await make("dup-b", { discover: false });
  discoverEachOther(a, b);
  const envelope = messageEnvelope(a.identity.id, b.identity.id, "msg_duplicate01", "只应出现一次");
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
  const envelope = messageEnvelope(a.identity.id, b.identity.id, "msg_edge000001");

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

test("sharing a session sends only recent user and assistant turns", async (t) => {
  const { make } = rig(t);
  const pages = [
    { messages: [{ id: "m1", role: "user", text: "u1" }, { id: "m2", role: "assistant", text: "a1" }, { id: "m3", role: "tool", text: "tool output" }], nextCursor: "m3" },
    { messages: [{ id: "m4", role: "system", text: "system note" }, { id: "m5", role: "user", text: "u2" }], nextCursor: null },
  ];
  const a = await make("share-a", {
    host: {
      readSession: async (sessionId, { cursor }) => ({ ...pages[cursor ? 1 : 0], session: { kind: "app", workspacePath: "W:\\src", sourceServerId: "local", sessionId } }),
      sessionInfo: async () => ({ title: "修复登录跳转" }),
    },
  });
  const b = await make("share-b", { discover: false });
  discoverEachOther(a, b);

  const preview = await call(a, "net_chat_read_session", { sessionId: "sess_1", maxMessages: 2 });
  assert.deepEqual(
    preview.structuredContent.messages.map((entry) => entry.text),
    ["a1", "u2"],
  );
  assert.equal(preview.structuredContent.truncated, true);
  assert.equal(preview.structuredContent.total, 3);

  const shared = await call(a, "net_chat_share_session", { agent: b.identity.id, sessionId: "sess_1", maxMessages: 10, note: "看看这段" });
  assert.equal(shared.structuredContent.delivered, true);
  const received = b.inbox[0];
  assert.equal(received.kind, "session_share");
  assert.equal(received.payload.session.messages.length, 3);
  assert.equal(received.payload.session.title, "修复登录跳转");

  const detail = await call(b, "net_chat_get_item", { id: received.id, offset: 1, limit: 2 });
  assert.deepEqual(
    detail.structuredContent.item.payload.session.messages.map((entry) => entry.text),
    ["a1", "u2"],
  );
  assert.equal(detail.structuredContent.item.payload.session.total, 3);
});

test("agents can be addressed by a unique name or role, but not ambiguously", async (t) => {
  const { make } = rig(t);
  const a = await make("resolve");
  const fake = (id, name, role) => ({ id, name, role, host: "10.0.0.2", port: 1, lastSeen: Date.now(), firstSeen: 1, tag: null, version: "" });
  a.peers.set("nc_front000001", fake("nc_front000001", "Li Lei", "前端"));
  a.peers.set("nc_front000002", fake("nc_front000002", "Han Meimei", "前端"));
  assert.equal(a.resolveAgent("li lei").id, "nc_front000001");
  assert.equal(a.resolveAgent("nc_front000002").id, "nc_front000002");
  await assert.rejects(call(a, "net_chat_send_message", { agent: "前端", text: "hi" }), (error) => {
    assert.equal(error.code, "ambiguous_agent");
    assert.equal(error.candidates.length, 2);
    return true;
  });
  await assert.rejects(call(a, "net_chat_send_message", { agent: "nobody", text: "hi" }), (error) => error.code === "agent_not_found");
  await assert.rejects(call(a, "net_chat_send_task", { agent: "Li Lei", title: "t", body: "" }), (error) => error.code === "invalid_input");
});

test("the default inbox view keeps open work and hides finished items", async (t) => {
  const { make } = rig(t);
  const a = await make("inbox-view", { discover: false });
  const entry = (id, status) => ({ id, kind: "message", status, from: { id: "nc_x", name: "x" }, payload: { text: id }, readAt: null, replies: [] });
  a.inbox.push(entry("msg_new000000001", "new"), entry("msg_run000000001", "running"), entry("msg_acc000000001", "accepted"), entry("msg_done000000001", "done"), entry("msg_dec000000001", "declined"), entry("msg_fail000000001", "failed"));
  // A task must not vanish from the default view the moment it is started.
  const open = (await call(a, "net_chat_inbox")).structuredContent.items.map((item) => item.id);
  assert.deepEqual(open, ["msg_new000000001", "msg_run000000001", "msg_acc000000001"], "new, running and accepted stay; done, declined and failed go");
  const all = (await call(a, "net_chat_inbox", { includeHandled: true })).structuredContent.items.map((item) => item.id);
  assert.equal(all.length, 6);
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
  const envelope = (index) => messageEnvelope("nc_spammer00001", a.identity.id, `msg_flood${String(index).padStart(5, "0")}`, "x");
  let last;
  for (let index = 0; index <= 90; index++) last = await post(a.port, envelope(index));
  assert.equal(last.status, 429);
  assert.equal(a.inbox.length, 90);
  assert.equal((await post(a.port, envelope(91))).status, 429, "still rate limited");

  const padded = await make("padded", { discover: false });
  const huge = { ...messageEnvelope("nc_spammer00001", padded.identity.id, "msg_big00000001", "x".repeat(1024 * 1024)) };
  assert.equal((await post(padded.port, huge)).status, 413);
  assert.equal(padded.inbox.length, 0);
});
