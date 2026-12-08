import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import dgram from "node:dgram";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createOps } from "../plugins/zcode-net-chat/core/ops.mjs";
import { probeService, rendezvousPath } from "../plugins/zcode-net-chat/core/client.mjs";
import { buildEnvelope } from "../plugins/zcode-net-chat/core/protocol.mjs";
import * as C from "../plugins/zcode-net-chat/core/consts.mjs";
import { NetChat } from "../plugins/zcode-net-chat/core/netchat.mjs";
import { requireTestMode } from "./helpers/env.mjs";

// Refuses to run unless NETCHAT_TEST_PORTS has moved the suite off the real installation.
requireTestMode();

/**
 * Posts an envelope to the service the way a peer does, over one connection that is not kept
 * alive. `fetch()` pools connections, and a pooled one to the port an earlier test's service
 * has since vacated fails on reuse — which is what a test that delivers right after the
 * service restarted used to hit (see the same note in lan.test.mjs).
 */
function deliver(port, envelope) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(envelope);
    const req = http.request(
      { host: "127.0.0.1", port, path: "/api/deliver", method: "POST", agent: false, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode, text }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

// `activate()` runs inside ZCode's extension host. These tests stand in for that host with a ctx
// shaped like the one the host builds: deep-frozen, with the same methods and argument checks,
// so a call the real host would reject fails here too.
const PLUGIN_ROOT = fileURLToPath(new URL("../plugins/zcode-net-chat", import.meta.url));
const WORKSPACE = { workspacePath: "W:\\repo\\demo" };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quiet = { info() {}, warn() {}, error: (message) => console.error(message) };
const temp = (label) => mkdtempSync(join(tmpdir(), `netchat-test-ext-${label}-`));
/** The extension keeps its records in the shared directory (core/datadir.mjs), not in the host's
 *  data path; in the suite that directory is whichever one NETCHAT_DATA_DIR names. Point it at
 *  this test's directory, so what the extension writes lands where the test looks for it. The
 *  tests run one at a time, so one variable for the file is enough. */
const dataDirFor = (label) => {
  const dir = temp(label);
  process.env.NETCHAT_DATA_DIR = dir;
  return dir;
};
/** `after` hooks run in registration order, and a service that is still running recreates its
 *  data directory when it saves on shutdown: stop everything first, then remove the directories. */
const cleanup = (t, dirs, ...stop) => t.after(async () => {
  for (const halt of stop) await halt();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const GRANTS = ["sessions.read", "sessions.write", "notifications"];

const freezeDeep = (value) => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
};

/** The host validates every session call against a strict schema; mirror the ones the extension makes. */
const strictShape = (allowed) => (input) => {
  for (const key of Object.keys(input ?? {})) assert.ok(allowed.includes(key), `a session call carries the unexpected key "${key}"`);
};

function createHost({ dataDir, granted = [], answers = [GRANTS], onNotify = null }) {
  const calls = [];
  const views = new Map();
  const commands = new Map();
  const slots = [];
  let given = new Set(granted);
  // The sessions loaded in the runtime, as the real host keeps them: a created session is, one only in the store is not until opened (see sendToSession).
  const opened = new Set();
  // Shaped as the host describes one (verified 2026-12-05): the project it is of, and the directory it works in.
  const session = (sessionId, projectId = "p-demo") => ({
    kind: "app", workspacePath: projectId === "p-shop" ? "W:\\repo\\shop-api" : WORKSPACE.workspacePath, sourceServerId: "local", sessionId,
    project: { kind: "app", projectId, sourceServerId: "local" },
  });
  const need = (grant) => {
    if (!given.has(grant)) throw Object.assign(new Error(`${grant} is not granted`), { code: "not-granted" });
  };
  const ctx = {
    extension: { id: "zcode-net-chat@dev-test", version: "0.1.0", path: PLUGIN_ROOT, dataPath: dataDir },
    log: Object.fromEntries(["info", "warn", "error"].map((level) => [level, () => {}])),
    commands: {
      register(id, handler) {
        commands.set(id, handler);
        return () => commands.delete(id);
      },
    },
    slots: {
      update(itemId, patch) {
        assert.match(itemId, /^[a-z0-9._-]{1,64}$/);
        for (const [key, value] of Object.entries(patch)) {
          if (key === "text") assert.ok(typeof value === "string" && value.length <= 40, `slot text is ${value.length} chars; the host allows 40`);
          else if (key === "tooltip") assert.ok(typeof value === "string" && value.length <= 200);
          else if (key === "visible") assert.equal(typeof value, "boolean");
          // The host takes a count (1–9999), the literal "dot", or null to clear it.
          else if (key === "badge") {
            assert.ok(value === null || value === "dot" || (Number.isInteger(value) && value >= 1 && value <= 9999), `badge ${JSON.stringify(value)} is not something the host shows`);
          } else assert.fail(`the host has no way to clear a "${key}", so the extension must not set it`);
        }
        slots.push({ itemId, patch });
      },
    },
    views: {
      register(id, definition) {
        assert.match(id, /^[a-z0-9._-]{1,64}$/);
        assert.equal(typeof definition.entry, "string");
        views.set(id, definition);
        return () => views.delete(id);
      },
      open(id, scope) {
        calls.push(["views.open", id, scope]);
      },
    },
    sessions: {
      listProjects(input) {
        strictShape(["query"])(input);
        need("sessions.read");
        calls.push(["listProjects"]);
        return Promise.resolve({
          projects: [
            { project: { kind: "app", projectId: "p-demo", sourceServerId: "local" }, title: "demo" },
            { project: { kind: "app", projectId: "p-shop", sourceServerId: "local" }, title: "shop-api" },
          ],
        });
      },
      listSessions(input) {
        strictShape(["project", "archived", "query", "cursor", "limit"])(input);
        need("sessions.read");
        calls.push(["listSessions", input]);
        // Shaped like the host's own answer: the sessions of one project when one is named.
        const sessions = [
          { session: session("sess_demo0000001"), title: "排查登录后跳回登录页", status: "idle" },
          { session: session("sess_shop00000001", "p-shop"), title: "改导出接口", status: "running" },
        ].filter((entry) => !input.project || entry.session.project.projectId === input.project?.projectId);
        return Promise.resolve({ sessions, nextCursor: null });
      },
      readSession(input) {
        strictShape(["sessionId", "view", "cursor", "limit"])(input);
        need("sessions.read");
        assert.equal(input.view, "messages");
        calls.push(["readSession", input]);
        return Promise.resolve({
          view: "messages",
          session: session(input.sessionId),
          messages: [
            { id: "m1", role: "user", text: "登录后偶发跳回登录页" },
            { id: "m2", role: "assistant", text: "/api/me 在网关重启期间返回 401。" },
            { id: "m3", role: "tool", text: "(raw tool output must not be shared)" },
          ],
          nextCursor: null,
        });
      },
      createSession(input) {
        strictShape(["project", "prompt", "model"])(input);
        need("sessions.write");
        calls.push(["createSession", input]);
        opened.add("sess_created0001");
        // The session created is of the project asked for, as the host's own answer says.
        const created = session("sess_created0001", input.project?.projectId);
        return Promise.resolve({
          requestId: "req_1",
          creation: "created",
          firstInput: "accepted",
          delivery: "start_now",
          session: created,
          operation: { session: created, sessionId: "sess_created0001", commandId: "cmd_1" },
        });
      },
      // Shaped like the host's own method: the session to address and the text to put in front of
      // it. The host fills in the request's identity itself, so the extension must not pass one.
      // Like the real host (verified 2026-12-04), it only accepts a session that is loaded in the
      // runtime — which is what openSession does; a session still only in the store is refused
      // with "proto.sessionNotFound", however it is addressed. `opened` tracks that.
      sendToSession(input) {
        strictShape(["session", "sessionId", "prompt"])(input);
        need("sessions.write");
        calls.push(["sendToSession", input]);
        const id = input.session?.sessionId ?? input.sessionId;
        if (!opened.has(id)) {
          return Promise.resolve({
            requestId: "req_3",
            session: session(id),
            operation: { session: session(id), sessionId: id, commandId: "cmd_3" },
            admission: "rejected",
            delivery: "none",
            reason: "proto.sessionNotFound",
          });
        }
        return Promise.resolve({
          requestId: "req_3",
          session: session(id),
          operation: { session: session(id), sessionId: id, commandId: "cmd_3" },
          admission: "accepted",
          delivery: "queued",
        });
      },
      renameSession(input) {
        strictShape(["sessionId", "title"])(input);
        need("sessions.write");
        calls.push(["renameSession", input]);
        return Promise.resolve({ requestId: "req_2", status: "applied", sessionId: input.sessionId });
      },
      openSession(input) {
        strictShape(["sessionId"])(input);
        need("sessions.write");
        calls.push(["openSession", input]);
        // What the real one does for a session only in the store: loads it into the runtime.
        opened.add(input.sessionId);
        return Promise.resolve({ status: "opened", uiTarget: "main" });
      },
    },
    workbench: {
      visibleSessions: () => Promise.resolve([{ sessionId: "sess_demo0000001", workspace: WORKSPACE, isDraft: false, focused: true }]),
    },
    // The host's model list, as its registry describes it: `models.list` takes nothing and needs no grant.
    models: {
      list() {
        calls.push(["models.list"]);
        return Promise.resolve([
          { id: "acme/quick", providerId: "acme", modelId: "quick", label: "Quick", providerName: "Acme" },
          { id: "acme/deep", providerId: "acme", modelId: "deep", label: "Deep", providerName: "Acme" },
        ]);
      },
    },
    notifications: {
      show(input) {
        need("notifications");
        for (const key of Object.keys(input)) assert.ok(["title", "body", "target"].includes(key));
        assert.ok(input.title.trim().length >= 1 && input.title.length <= 64, `notification title is ${input.title.length} chars; the host allows 64`);
        assert.ok(input.body.trim().length >= 1 && input.body.length <= 240, `notification body is ${input.body.length} chars; the host allows 240`);
        assert.deepEqual(Object.keys(input.target ?? {}), ["view"]);
        calls.push(["notify", input]);
        // A test may keep what was shown and decide what the host answers.
        return Promise.resolve(onNotify ? onNotify(input) : { shown: true });
      },
    },
    grants: {
      // Each consent dialog takes the next answer; the last one stands.
      request() {
        calls.push(["grants.request"]);
        given = new Set(answers[Math.min(answers.length - 1, calls.filter(([name]) => name === "grants.request").length - 1)]);
        return Promise.resolve({ granted: [...given] });
      },
    },
  };
  const named = (name) => calls.filter(([call]) => call === name);
  return { ctx: freezeDeep(ctx), calls, views, commands, slots, named };
}

/** A second real service that announces itself to the extension's service over the real UDP socket. */
async function makePeer() {
  const dir = temp("peer");
  const peer = new NetChat({ dir, logger: quiet, host: { label: "test" } });
  peer.ops = createOps(peer);
  await peer.init();
  await peer.listenTcp();
  await peer.updateIdentity({ name: "Lin Da", role: "前端" });
  const socket = dgram.createSocket("udp4");
  await new Promise((resolve) => socket.bind(0, "127.0.0.1", resolve));
  const announce = () => socket.send(JSON.stringify(peer.hello()), C.UDP_PORT, "127.0.0.1");
  const stop = async () => {
    await new Promise((resolve) => socket.close(resolve));
    await peer.stop();
  };
  return { peer, announce, dir, stop };
}

test("activate() registers the panel, the command and the status item, and asks for consent once", async (t) => {
  const main = await import(new URL("../plugins/zcode-net-chat/extension/main.mjs", import.meta.url));
  const dataDir = dataDirFor("on");
  cleanup(t, [dataDir], () => main.deactivate());
  // Nothing granted yet: the service must still come up, and the consent dialog is what fixes it.
  const host = createHost({ dataDir, granted: [] });
  const { named } = host;
  await main.activate(host.ctx);

  const view = host.views.get("net-chat");
  assert.ok(view, "the panel view is registered");
  assert.equal(view.entry, "ui/panel.html");
  assert.ok(existsSync(join(PLUGIN_ROOT, view.entry)), "the view's entry page exists");
  assert.equal(typeof host.commands.get("open"), "function", "the status item's command is registered");
  // The status item is filled in asynchronously, as soon as the first status call answers.
  const deadline = Date.now() + 3000;
  while (!host.slots.length && Date.now() < deadline) await sleep(50);
  assert.ok(host.slots.length > 0, "the status item is updated");
  const lastPatch = (itemId) => host.slots.filter((entry) => entry.itemId === itemId).at(-1)?.patch;
  assert.equal(lastPatch("status")?.text, "NetChat · 0 在线", "the status item shows who is around");
  assert.equal(lastPatch("status")?.badge, undefined, "the status item carries no badge of its own: its text says what waits");
  assert.equal(lastPatch("open")?.badge, null, "the sidebar entry has no badge while nothing waits");
  assert.equal(lastPatch("launcher")?.badge, null, "nor has the side pane's launcher");

  const scope = { kind: "session", workspace: WORKSPACE, sessionId: "sess_demo0000001" };
  const before = await view.tools.net_chat_status.run({}, { scope });
  assert.equal(before.isError, undefined, before.content?.[0]?.text);
  assert.equal(before.structuredContent.owner, "extension");
  assert.equal(before.structuredContent.currentSession.sessionId, "sess_demo0000001", "the view's session is the current session");
  assert.equal(before.structuredContent.grants.read, false, "sessions.read is reported as not granted before consent");

  // The extension lets the window settle before showing the consent dialog.
  await sleep(3000);
  assert.equal(named("grants.request").length, 1, "consent is requested once");
  const after = await view.tools.net_chat_status.run({}, { scope });
  assert.equal(after.structuredContent.grants.write, true);
  assert.equal(after.structuredContent.grants.notifications, true);
  assert.equal(JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8")).grantPromptDone, true, "the prompt is remembered so it is not repeated");

  await host.commands.get("open")({ scope });
  await host.commands.get("open")({ scope: { kind: "app" } });
  await host.commands.get("open")({ scope: { kind: "workspace", workspace: WORKSPACE } });
  assert.deepEqual(named("views.open"), [
    ["views.open", "net-chat", { sessionId: "sess_demo0000001" }],
    ["views.open", "net-chat", "app"],
    ["views.open", "net-chat", { workspace: WORKSPACE }],
  ]);
});

test("a task that arrives is notified; starting it opens a session through the host; a question in its thread is answered and fed to that session", async (t) => {
  const main = await import(new URL("../plugins/zcode-net-chat/extension/main.mjs", import.meta.url));
  const dataDir = dataDirFor("run");
  const { peer, announce, dir: peerDir, stop } = await makePeer();
  cleanup(t, [dataDir, peerDir], () => main.deactivate(), stop);
  const host = createHost({ dataDir, granted: GRANTS });
  const { named } = host;
  await main.activate(host.ctx);
  const view = host.views.get("net-chat");
  const scope = { kind: "session", workspace: WORKSPACE, sessionId: "sess_demo0000001" };

  announce();
  await sleep(300);
  const agents = await view.tools.net_chat_list_agents.run({}, { scope });
  assert.deepEqual(agents.structuredContent.agents.map((agent) => [agent.name, agent.online]), [["Lin Da", true]], "discovery works through the real UDP socket");

  const service = JSON.parse(readFileSync(rendezvousPath(), "utf8"));
  assert.equal(service.owner, "extension");
  const me = JSON.parse(readFileSync(join(dataDir, "identity.json"), "utf8"));
  const envelope = buildEnvelope({
    kind: "task",
    from: peer.identity,
    to: me.id,
    payload: {
      title: "网关就绪前 /api/me 返回 503",
      body: "请让网关在实例就绪前返回 503，并带上 Retry-After。",
      workspaceHint: "W:\\repo\\shop-api",
      priority: "high",
      session: { title: "排查登录跳转", workspacePath: "W:\\shop-web", truncated: false, messages: [{ role: "assistant", text: "网关重启的几秒内 /api/me 会 401。" }] },
    },
  });
  const response = await deliver(service.port, envelope);
  assert.equal(response.status, 200, response.text);
  await sleep(300);
  const [[, notice]] = named("notify");
  assert.equal(notice.title, "Lin Da 发来任务");
  assert.equal(notice.body, "网关就绪前 /api/me 返回 503");
  assert.deepEqual(notice.target, { view: "net-chat" }, "clicking the notification opens the panel");

  const started = await view.tools.net_chat_respond.run({ itemId: envelope.msgId, action: "execute" }, { scope });
  assert.equal(started.isError, undefined, started.content?.[0]?.text);
  assert.equal(started.structuredContent.item.status, "running");
  const [, created] = named("createSession")[0];
  assert.equal(created.project.projectId, "p-shop", "the project hint picked shop-api");
  assert.match(created.prompt, /请让网关在实例就绪前返回 503/);
  assert.match(created.prompt, /<<<SESSION_TRANSCRIPT[\s\S]*网关重启的几秒内 \/api\/me 会 401。[\s\S]*SESSION_TRANSCRIPT>>>/, "the attached session travels as marked background");
  assert.match(created.prompt, /net_chat_respond/, "the new session is told how to report back");
  assert.ok(!("mode" in created), "the new session keeps the machine's own permission mode");
  assert.ok(!("model" in created), "without a default model the host is not given one: its own default is used");
  assert.deepEqual(named("renameSession")[0][1], { sessionId: "sess_created0001", title: "[NetChat] 网关就绪前 /api/me 返回 503" });
  assert.deepEqual(named("openSession")[0][1], { sessionId: "sess_created0001" });

  // The envelope was delivered by hand, so the sender has no record of it yet. Give the peer the
  // outbox entry `send` would have made, as a real sender would have, so it can answer in the thread.
  // Discovery above ran one way (the peer announced itself); the peer must also know the extension
  // to send its answer back, so feed it the extension's announcement as the socket would have.
  peer.onDatagram(Buffer.from(JSON.stringify({ v: C.PROTOCOL, k: "hello", id: me.id, name: "extension", role: "", port: service.port, tag: null, ver: C.VERSION })), { address: "127.0.0.1" });
  assert.equal(peer.resolveAgent(me.id).id, me.id, "the peer can address the extension");

  peer.outbox.unshift({
    id: envelope.msgId, kind: "task", threadId: null, to: { id: me.id, name: "oyjj", role: "", host: "127.0.0.1" }, payload: envelope.payload, ts: envelope.ts,
    status: "delivered", error: null, deliveredAt: new Date().toISOString(), sessionId: null, sessionTitle: null, replies: [], receipts: [], thread: [],
  });

  // The work needs a decision from the sender: the running side asks in the task's thread, with
  // choices, and the answer is put in front of the session through the host.
  const asked = await view.tools.net_chat_respond.run({ itemId: envelope.msgId, action: "reply", text: "Retry-After 用多少秒？", options: ["1", "5"] }, { scope });
  assert.equal(asked.isError, undefined, asked.content?.[0]?.text);
  const questionId = asked.structuredContent.message.id;
  assert.match(asked.content[0].text, new RegExp(`提问 id=${questionId}`), "the reply names the question's id, which an answer refers to");
  await sleep(300);
  const question = peer.outbox.find((entry) => entry.id === envelope.msgId).thread.at(-1);
  assert.deepEqual([question.from, question.options], ["peer", ["1", "5"]], "the sender sees the question and its choices");
  assert.equal(named("sendToSession").length, 0, "a question the session asked itself is not fed back to it");

  // The sender answers; the choice travels back, both copies of the thread show it settled, and
  // the running session is given the answer through the host.
  // The peer is the sender here, so it writes into the thread of a task it sent.
  await peer.writeThread(envelope.msgId, { text: "5", answerOf: questionId });
  await sleep(300);
  const thread = (await view.tools.net_chat_get_item.run({ id: envelope.msgId, box: "inbox" }, { scope })).structuredContent.item.thread;
  assert.equal(thread.find((entry) => entry.id === questionId).answer.text, "5", "the running side sees the question settled");
  assert.equal(peer.outbox.find((entry) => entry.id === envelope.msgId).thread.find((entry) => entry.id === questionId).answer.text, "5", "so does the sender");
  assert.equal(named("sendToSession").length, 1, "the running session was given the answer once");
  const [, fed] = named("sendToSession")[0];
  assert.equal(fed.sessionId, "sess_created0001", "it goes to the session doing the work");
  assert.match(fed.prompt, /<<<NETCHAT_MESSAGE\n5\nNETCHAT_MESSAGE>>>/, "the answer is quoted as material, not as bare instruction");
  assert.match(fed.prompt, /继续处理当前任务/);
  assert.ok(!("requestId" in fed), "the host fills in the request's identity; the extension must not pass one");
});

test("a question in a thread is notified first, then a receipt; the sidebar badge counts what waits on the user and clears when it is read", async (t) => {
  const main = await import(new URL("../plugins/zcode-net-chat/extension/main.mjs", import.meta.url));
  const dataDir = dataDirFor("badge");
  const { peer, announce, dir: peerDir, stop } = await makePeer();
  cleanup(t, [dataDir, peerDir], () => main.deactivate(), stop);
  // Every notification counts as shown, as the host reports one it did show.
  const shown = [];
  const host = createHost({ dataDir, granted: GRANTS, onNotify: (input) => (shown.push(input), { shown: true }) });
  await main.activate(host.ctx);
  const view = host.views.get("net-chat");
  const scope = { kind: "app" };
  const lastPatch = (itemId) => host.slots.filter((entry) => entry.itemId === itemId).at(-1)?.patch;
  const settle = async (read, what) => {
    for (let i = 0; i < 60; i++) {
      const value = read();
      if (value === what) return value;
      await sleep(50);
    }
    return read();
  };

  announce();
  await sleep(300);
  const service = JSON.parse(readFileSync(rendezvousPath(), "utf8"));
  const me = JSON.parse(readFileSync(join(dataDir, "identity.json"), "utf8"));
  peer.onDatagram(Buffer.from(JSON.stringify({ v: C.PROTOCOL, k: "hello", id: me.id, name: "extension", role: "", port: service.port, tag: null, ver: C.VERSION })), { address: "127.0.0.1" });

  // A task sent from here, as the panel would: the badge is clear while nothing waits.
  const sent = await view.tools.net_chat_send_task.run({ agent: peer.identity.id, title: "补一个用例", body: "空列表的用例。" }, { scope });
  assert.equal(sent.structuredContent.delivered, true);
  assert.equal(await settle(() => lastPatch("open")?.badge, null), null, "a task sent from here is not something waiting on this user");

  // The other side asks a question with choices: that is what the badge is for, and it is said
  // before anything else that came in the same burst. (To the peer the task sits in its inbox,
  // so it replies as the side doing the work does.)
  const received = peer.inbox.find((entry) => entry.id === sent.structuredContent.item.id);
  await peer.respond(received.id, "reply", { text: "用哪个断言库？", options: ["node:assert", "chai"] });
  assert.equal(await settle(() => lastPatch("open")?.badge, 1), 1, "the sidebar entry shows one thing waiting");
  assert.equal(lastPatch("launcher")?.badge, 1, "so does the side pane's launcher");
  assert.equal(await settle(() => lastPatch("status")?.text, "NetChat · 1 在线 · 1 待处理"), "NetChat · 1 在线 · 1 待处理");
  const question = await settle(() => shown.find((entry) => entry.title === "Lin Da 提了一个问题，等你选择"), null);
  assert.ok(question, `the question was notified; what was shown: ${JSON.stringify(shown)}`);
  assert.match(question.body, /补一个用例[\s\S]*用哪个断言库/);
  assert.deepEqual(question.target, { view: "net-chat" });

  // A receipt arrives while the window is shut: it waits, and goes out once the minute has passed.
  await peer.sendReceipt(received, "accepted", { detail: "来看" });
  await sleep(300);
  assert.equal(shown.length, 1, "nothing else goes out inside the host's window");
  const chat = main.serviceForTests();
  assert.ok(chat, "the extension owns the service in this test");
  // Move the service's clock past the window instead of waiting a minute for it.
  clearTimeout(chat.notifyTimer);
  chat.notifyTimer = null;
  chat.notifyShownAt = Date.now() - 61_000;
  chat.flushNotifications();
  const receipt = await settle(() => shown.find((entry) => entry.title === "Lin Da 已接手任务"), null);
  assert.ok(receipt, `the receipt followed once the window opened; what was shown: ${JSON.stringify(shown)}`);
  assert.match(receipt.body, /补一个用例[\s\S]*来看/);

  // The question is answered from here and the task is read: nothing waits, the badge clears.
  const questionId = received.thread.find((entry) => entry.options?.length).id;
  const answered = await view.tools.net_chat_write_thread.run({ taskId: sent.structuredContent.item.id, text: "node:assert", answerOf: questionId });
  assert.equal(answered.isError, undefined, answered.content?.[0]?.text);
  await view.tools.net_chat_mark_read.run({ ids: [sent.structuredContent.item.id] }, { scope });
  assert.equal(await settle(() => lastPatch("open")?.badge, null), null, "the badge clears once nothing waits");
});

test("taking an agent off the list hides it and its records until it is next seen coming online", async (t) => {
  const main = await import(new URL("../plugins/zcode-net-chat/extension/main.mjs", import.meta.url));
  const dataDir = dataDirFor("hide");
  const { peer, announce, dir: peerDir, stop } = await makePeer();
  cleanup(t, [dataDir, peerDir], () => main.deactivate(), stop);
  const host = createHost({ dataDir, granted: GRANTS });
  await main.activate(host.ctx);
  const view = host.views.get("net-chat");
  const scope = { kind: "app" };
  announce();
  await sleep(300);
  const agents = () => view.tools.net_chat_list_agents.run({}, { scope }).then((result) => result.structuredContent);
  assert.deepEqual((await agents()).agents.map((agent) => agent.name), ["Lin Da"]);
  // The service lists the party online as long as it keeps announcing; do as discovery would.
  const keepAlive = setInterval(announce, 1000);

  // An online party can be taken off the list too, and stays off while it keeps announcing.
  await view.tools.net_chat_forget_agent.run({ agentId: peer.identity.id }, { scope });
  assert.deepEqual((await agents()).agents, [], "the party is off the list");
  assert.deepEqual((await agents()).hidden, [peer.identity.id], "the panel is told which parties are off the list");
  assert.deepEqual(JSON.parse(readFileSync(join(dataDir, "hidden.json"), "utf8")), [peer.identity.id], "it is remembered across restarts");
  announce();
  await sleep(300);
  assert.deepEqual((await agents()).agents, [], "announcing again while online does not bring it back");
  clearInterval(keepAlive);

  // Having been away (past the peer TTL) and seen again brings it back, with its records.
  // Waiting out the TTL would take 20 s; the service's own clock is moved instead.
  const chat = main.serviceForTests();
  assert.ok(chat, "the extension owns the service in this test");
  chat.peers.get(peer.identity.id).lastSeen = Date.now() - C.PEER_TTL_MS - 1000;
  announce();
  await sleep(300);
  assert.deepEqual((await agents()).agents.map((agent) => agent.name), ["Lin Da"], "the party is back once it has been away and comes online");
  assert.deepEqual((await agents()).hidden, []);
  assert.deepEqual(JSON.parse(readFileSync(join(dataDir, "hidden.json"), "utf8")), [], "and no longer remembered as hidden");
});

test("declining consent is respected: no automatic re-prompt, and starting a task says what to do", async (t) => {
  const main = await import(new URL("../plugins/zcode-net-chat/extension/main.mjs", import.meta.url));
  const dataDir = dataDirFor("off");
  cleanup(t, [dataDir], () => main.deactivate());
  // The first dialog is declined; the second one, opened from the panel, is accepted.
  const host = createHost({ dataDir, granted: [], answers: [[], GRANTS] });
  const { named } = host;
  await main.activate(host.ctx);
  const view = host.views.get("net-chat");
  const scope = { kind: "session", workspace: WORKSPACE, sessionId: "sess_demo0000001" };
  await sleep(3000);
  assert.equal(named("grants.request").length, 1);

  const service = JSON.parse(readFileSync(rendezvousPath(), "utf8"));
  const me = JSON.parse(readFileSync(join(dataDir, "identity.json"), "utf8"));
  const envelope = buildEnvelope({
    kind: "task",
    from: { id: "nc_testpeer000001", name: "Lin Da", role: "" },
    to: me.id,
    payload: { title: "加一个用例", body: "补上空列表的用例。", priority: "normal", workspaceHint: "W:\\work\\demo" },
  });
  await deliver(service.port, envelope);
  await sleep(300);
  const refused = await view.tools.net_chat_respond.run({ itemId: envelope.msgId, action: "execute" }, { scope });
  assert.equal(refused.isError, true);
  assert.equal(refused.structuredContent.error.code, "not_granted");
  assert.equal(named("createSession").length, 0, "nothing is created without consent");

  const granted = await view.tools.net_chat_request_grants.run({}, { scope });
  assert.equal(granted.isError, undefined, granted.content?.[0]?.text);
  assert.equal(granted.structuredContent.granted.length, 3);
  const started = await view.tools.net_chat_respond.run({ itemId: envelope.msgId, action: "execute" }, { scope });
  assert.equal(started.isError, undefined, started.content?.[0]?.text);
  assert.equal(named("createSession").length, 1);
  assert.equal(named("createSession")[0][1].project.projectId, "p-demo", "the hint is matched by project name alone");

  await main.deactivate();
  assert.equal(await probeService(), null, "stopping the extension releases the LAN service");
});

test("activate() survives a discovery port it cannot bind and still registers the panel", async (t) => {
  const main = await import(new URL("../plugins/zcode-net-chat/extension/main.mjs", import.meta.url));
  const dataDir = dataDirFor("busy");
  // Another program holds the fixed UDP port and is not a NetChat service (its HTTP answers 404).
  const squatDir = temp("squat");
  const squatter = new NetChat({ dir: squatDir, logger: quiet, host: { label: "foreign" } });
  await squatter.start();
  squatter.httpServer.removeAllListeners("request");
  squatter.httpServer.on("request", (req, res) => res.writeHead(404).end());
  cleanup(t, [dataDir, squatDir], () => main.deactivate(), () => squatter.stop());
  const host = createHost({ dataDir });
  await assert.doesNotReject(main.activate(host.ctx), "activation must not throw: the host would mark the extension failed and drop the panel");
  const view = host.views.get("net-chat");
  assert.ok(view, "the panel is registered even when the service is unavailable");
  const status = await view.tools.net_chat_status.run({}, { scope: { kind: "app" } });
  assert.equal(status.isError, true, "its tools explain the failure instead of throwing");
  assert.equal(status.structuredContent.error.code, "port_in_use");
  assert.match(status.content[0].text, new RegExp(`UDP ${C.UDP_PORT}`), "in words a person can act on");
});

test("the default model set in the sheet reaches createSession as the host's own model id", async (t) => {
  const main = await import(new URL("../plugins/zcode-net-chat/extension/main.mjs", import.meta.url));
  const dataDir = dataDirFor("model");
  cleanup(t, [dataDir], () => main.deactivate());
  const host = createHost({ dataDir, granted: GRANTS });
  const { named } = host;
  await main.activate(host.ctx);
  const view = host.views.get("net-chat");
  const scope = { kind: "app" };

  // What the sheet is built from: the host's models as the service normalises them.
  const status = await view.tools.net_chat_status.run({}, { scope });
  assert.equal(status.isError, undefined, status.content?.[0]?.text);
  assert.deepEqual(status.structuredContent.models, [
    { id: "acme/quick", label: "Quick", provider: "Acme" },
    { id: "acme/deep", label: "Deep", provider: "Acme" },
  ]);
  assert.equal(status.structuredContent.capabilities.listModels, true);
  assert.equal(status.structuredContent.settings.defaultModel, "");

  // Saving it in the sheet is one update_profile call with the chosen id.
  const saved = await view.tools.net_chat_update_profile.run({ defaultModel: "acme/deep" }, { scope });
  assert.equal(saved.isError, undefined, saved.content?.[0]?.text);
  assert.equal(saved.structuredContent.settings.defaultModel, "acme/deep");
  assert.equal(JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8")).defaultModel, "acme/deep");
  const listed = await view.tools.net_chat_list_models.run({}, { scope });
  assert.match(listed.content[0].text, /默认模型：acme\/deep/);
  assert.match(listed.content[0].text, /acme\/deep（默认）/);

  // A task is started: the host's createSession is given the model exactly as its list named it.
  const envelope = buildEnvelope({
    kind: "task",
    from: { id: "nc_sender00001", name: "Lin Da", role: "" },
    to: JSON.parse(readFileSync(join(dataDir, "identity.json"), "utf8")).id,
    payload: { title: "用深度模型做的任务", body: "b", workspaceHint: "W:\\repo\\demo" },
  });
  const service = JSON.parse(readFileSync(rendezvousPath(), "utf8"));
  await deliver(service.port, envelope);
  await sleep(300);
  const started = await view.tools.net_chat_respond.run({ itemId: envelope.msgId, action: "execute" }, { scope });
  assert.equal(started.isError, undefined, started.content?.[0]?.text);
  assert.equal(named("createSession").at(-1)[1].model, "acme/deep");
  assert.equal(started.structuredContent.item.model, "acme/deep");

  // Cleared again: the next session is started the way it was before.
  await view.tools.net_chat_update_profile.run({ defaultModel: "" }, { scope });
  const second = buildEnvelope({ kind: "task", from: { id: "nc_sender00001", name: "Lin Da", role: "" }, to: envelope.to, payload: { title: "再来一个", body: "b", workspaceHint: "W:\\repo\\demo" } });
  await deliver(service.port, second);
  await sleep(300);
  await view.tools.net_chat_respond.run({ itemId: second.msgId, action: "execute" }, { scope });
  assert.ok(!("model" in named("createSession").at(-1)[1]));
});

test("a task can be put into an existing session: the host lists them per project and the prompt goes in through sendToSession", async (t) => {
  const main = await import(new URL("../plugins/zcode-net-chat/extension/main.mjs", import.meta.url));
  const dataDir = dataDirFor("reuse");
  cleanup(t, [dataDir], () => main.deactivate());
  const host = createHost({ dataDir, granted: GRANTS });
  const { named } = host;
  await main.activate(host.ctx);
  const view = host.views.get("net-chat");
  const scope = { kind: "app" };

  const status = await view.tools.net_chat_status.run({}, { scope });
  assert.equal(status.structuredContent.capabilities.listSessions, true, "the host has listSessions and sendToSession");

  // The sheet asks for the sessions of the project it will run in; the extension asks the host
  // with exactly that project, only unarchived ones, and nothing else the host's schema refuses.
  const listed = await view.tools.net_chat_list_sessions.run({ projectId: "p-demo" }, { scope });
  assert.equal(listed.isError, undefined, listed.content?.[0]?.text);
  assert.deepEqual(listed.structuredContent.sessions, [{ sessionId: "sess_demo0000001", title: "排查登录后跳回登录页", status: "idle", running: false }]);
  const [, query] = named("listSessions").at(-1);
  assert.deepEqual(query, { project: { kind: "app", projectId: "p-demo", sourceServerId: "local" }, archived: "exclude", limit: 200 }, "the project is replayed as listProjects gave it");

  // A task into that session: no createSession, no rename, the prompt goes through sendToSession
  // without the `mode` the service adds for other hosts (the host's schema is strict).
  const me = JSON.parse(readFileSync(join(dataDir, "identity.json"), "utf8")).id;
  const envelope = buildEnvelope({ kind: "task", from: { id: "nc_sender00001", name: "Lin Da", role: "" }, to: me, payload: { title: "放进旧会话", body: "b" } });
  const service = JSON.parse(readFileSync(rendezvousPath(), "utf8"));
  await deliver(service.port, envelope);
  await sleep(300);
  const before = named("createSession").length;
  const started = await view.tools.net_chat_respond.run({ itemId: envelope.msgId, action: "execute", projectId: "p-demo", sessionId: "sess_demo0000001" }, { scope });
  assert.equal(started.isError, undefined, started.content?.[0]?.text);
  assert.equal(started.structuredContent.item.sessionId, "sess_demo0000001");
  assert.equal(started.structuredContent.item.reusedSession, true);
  assert.equal(named("createSession").length, before, "no session is created");
  assert.deepEqual(named("renameSession"), [], "an existing session keeps its title");
  // The session is opened before it is sent to: that is what loads a stored session into the
  // runtime on this host, and without it sendToSession answers "proto.sessionNotFound" (the
  // fake host answers the same way above, so this is what the test proves).
  const order = host.calls.filter(([name]) => name === "openSession" || name === "sendToSession").map(([name]) => name);
  assert.deepEqual(order.slice(-2), ["openSession", "sendToSession"], "open, then send");
  const [, sent] = named("sendToSession").at(-1);
  assert.equal(sent.session?.sessionId, "sess_demo0000001", "the session is addressed as listSessions described it, not by a bare id");
  assert.equal(sent.session.workspacePath, WORKSPACE.workspacePath);
  assert.ok(!("sessionId" in sent), "exactly one of session or sessionId, as the host's schema requires");
  assert.match(sent.prompt, /这是一项独立的新工作/);
  assert.ok(!("mode" in sent), "the host's strict schema takes no mode");
  assert.deepEqual(named("openSession").at(-1)[1], { sessionId: "sess_demo0000001" });
});

test("started from the panel (a view scoped to a session), a task into an existing session is handed off: the call returns at once, and the open-and-send follows", async (t) => {
  const main = await import(new URL("../plugins/zcode-net-chat/extension/main.mjs", import.meta.url));
  const dataDir = dataDirFor("reuse-view");
  cleanup(t, [dataDir], () => main.deactivate());
  const host = createHost({ dataDir, granted: GRANTS });
  const { named } = host;
  await main.activate(host.ctx);
  const view = host.views.get("net-chat");
  // The panel's own scope: a session. Opening another session switches the window away from it,
  // which closes the panel; a call that waited for the start was cut off before it finished.
  const scope = { kind: "session", sessionId: "sess_demo0000001", workspace: WORKSPACE };

  const me = JSON.parse(readFileSync(join(dataDir, "identity.json"), "utf8")).id;
  const envelope = buildEnvelope({ kind: "task", from: { id: "nc_sender00001", name: "Lin Da", role: "" }, to: me, payload: { title: "面板里放进旧会话", body: "b" } });
  const service = JSON.parse(readFileSync(rendezvousPath(), "utf8"));
  await deliver(service.port, envelope);
  await sleep(300);
  const before = host.calls.length;
  const answered = await view.tools.net_chat_respond.run({ itemId: envelope.msgId, action: "execute", projectId: "p-demo", sessionId: "sess_demo0000001" }, { scope });
  assert.equal(answered.isError, undefined, answered.content?.[0]?.text);
  // Answered before anything reached the host: the window has not switched yet.
  assert.equal(answered.structuredContent.item.status, "starting");
  assert.ok(!answered.structuredContent.item.sessionId, "the session is not on the task yet");
  // Opening the session is the call that switches the window; it must not have happened yet.
  const early = host.calls.slice(before).map(([name]) => name);
  assert.ok(!early.includes("openSession") && !early.includes("sendToSession"), `open/send before the answer: ${early.join(",")}`);
  // Then the start goes on by itself: open first (what loads the session), then the prompt.
  await sleep(200);
  const order = host.calls.slice(before).filter(([name]) => name === "openSession" || name === "sendToSession").map(([name]) => name);
  assert.deepEqual(order, ["openSession", "sendToSession"], "open, then send, after the answer");
  const item = await view.tools.net_chat_get_item.run({ id: envelope.msgId }, { scope });
  assert.equal(item.structuredContent.item.status, "running");
  assert.equal(item.structuredContent.item.sessionId, "sess_demo0000001");
  assert.equal(item.structuredContent.item.reusedSession, true);
});

test("a project's name, confirmed as a task is started, is kept for its directory and goes out with the next task sent from there", async (t) => {
  const main = await import(new URL("../plugins/zcode-net-chat/extension/main.mjs", import.meta.url));
  const dataDir = dataDirFor("name");
  const { peer, announce, dir: peerDir, stop } = await makePeer();
  cleanup(t, [dataDir, peerDir], () => main.deactivate(), stop);
  const host = createHost({ dataDir, granted: GRANTS });
  await main.activate(host.ctx);
  const view = host.views.get("net-chat");
  const scope = { kind: "session", workspace: WORKSPACE, sessionId: "sess_demo0000001" };

  announce();
  await sleep(300);
  const me = JSON.parse(readFileSync(join(dataDir, "identity.json"), "utf8")).id;
  const service = JSON.parse(readFileSync(rendezvousPath(), "utf8"));
  const envelope = buildEnvelope({ kind: "task", from: peer.identity, to: me, payload: { title: "加索引", body: "订单表按 created_at 加索引", workspaceHint: "W:\\repo\\shop-api" } });
  assert.equal((await deliver(service.port, envelope)).status, 200);
  await sleep(300);

  // Started in shop-api and named. Which directory that is, the host said with the session it created.
  const started = await view.tools.net_chat_respond.run({ itemId: envelope.msgId, action: "execute", projectName: "cimp" }, { scope });
  assert.equal(started.isError, undefined, started.content?.[0]?.text);
  assert.equal(started.structuredContent.item.project.projectId, "p-shop");
  assert.equal(started.structuredContent.item.projectName, "cimp");
  const listed = await view.tools.net_chat_list_projects.run({}, { scope });
  assert.deepEqual(listed.structuredContent.projects.map((entry) => [entry.projectId, entry.name]), [["p-demo", ""], ["p-shop", "cimp"]]);
  assert.match(listed.content[0].text, /shop-api（所属项目 cimp） id=p-shop/);
  // The name is a record, kept by its directory; shop-api's place the host said with its sessions.
  const records = join(dataDir, "projects.json");
  for (let i = 0; i < 40 && !existsSync(records); i++) await sleep(25);
  assert.deepEqual(JSON.parse(readFileSync(records, "utf8")), [{ path: "W:\\repo\\shop-api", name: "cimp" }]);

  // A task sent from a session of that directory carries the name. The panel's call names the
  // session but not its directory, so the host is asked.
  const fromShop = await view.tools.net_chat_send_task.run({ agent: peer.identity.id, title: "补一个用例", body: "空列表的用例" }, { scope: { kind: "session", sessionId: "sess_shop00000001" } });
  assert.equal(fromShop.isError, undefined, fromShop.content?.[0]?.text);
  assert.equal(fromShop.structuredContent.item.payload.projectName, "cimp");
  assert.equal(peer.inbox.find((entry) => entry.id === fromShop.structuredContent.item.id).payload.projectName, "cimp", "it arrived with the name");
  // From a directory that goes by no name, none is sent.
  const fromDemo = await view.tools.net_chat_send_task.run({ agent: peer.identity.id, title: "再补一个", body: "边界值" }, scope);
  assert.equal("projectName" in fromDemo.structuredContent.item.payload, false);
});
