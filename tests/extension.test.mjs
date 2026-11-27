import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import dgram from "node:dgram";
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

function createHost({ dataDir, granted = [], answers = [GRANTS] }) {
  const calls = [];
  const views = new Map();
  const commands = new Map();
  const slots = [];
  let given = new Set(granted);
  const session = (sessionId) => ({ kind: "app", workspacePath: WORKSPACE.workspacePath, sourceServerId: "local", sessionId });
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
          else assert.fail(`the host has no way to clear a "${key}", so the extension must not set it`);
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
        return Promise.resolve({ sessions: [{ session: session("sess_demo0000001"), title: "排查登录后跳回登录页", status: "idle" }] });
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
        strictShape(["project", "prompt"])(input);
        need("sessions.write");
        calls.push(["createSession", input]);
        return Promise.resolve({
          requestId: "req_1",
          creation: "created",
          firstInput: "accepted",
          delivery: "start_now",
          session: session("sess_created0001"),
          operation: { session: session("sess_created0001"), sessionId: "sess_created0001", commandId: "cmd_1" },
        });
      },
      // Shaped like the host's own method: the session to address and the text to put in front of
      // it. The host fills in the request's identity itself, so the extension must not pass one.
      sendToSession(input) {
        strictShape(["sessionId", "prompt"])(input);
        need("sessions.write");
        calls.push(["sendToSession", input]);
        return Promise.resolve({
          requestId: "req_3",
          session: session(input.sessionId),
          operation: { session: session(input.sessionId), sessionId: input.sessionId, commandId: "cmd_3" },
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
        return Promise.resolve({ status: "opened", uiTarget: "main" });
      },
    },
    workbench: {
      visibleSessions: () => Promise.resolve([{ sessionId: "sess_demo0000001", workspace: WORKSPACE, isDraft: false, focused: true }]),
    },
    notifications: {
      show(input) {
        need("notifications");
        for (const key of Object.keys(input)) assert.ok(["title", "body", "target"].includes(key));
        assert.ok(input.title.trim().length >= 1 && input.title.length <= 64, `notification title is ${input.title.length} chars; the host allows 64`);
        assert.ok(input.body.trim().length >= 1 && input.body.length <= 240, `notification body is ${input.body.length} chars; the host allows 240`);
        assert.deepEqual(Object.keys(input.target ?? {}), ["view"]);
        calls.push(["notify", input]);
        return Promise.resolve({ shown: true });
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
  assert.deepEqual(
    host.slots.map(({ itemId, patch }) => [itemId, patch.text]),
    [["status", "NetChat · 0 在线"]],
    "the status item shows who is around",
  );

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
  const response = await fetch(`http://127.0.0.1:${service.port}/api/deliver`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(envelope) });
  assert.equal(response.status, 200, await response.text());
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
  await fetch(`http://127.0.0.1:${service.port}/api/deliver`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(envelope) });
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
