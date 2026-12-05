// The host bridge: one process's host served over the loopback for the process that owns the
// shared LAN service. Verified on its own, then through two real runtimes the way ZCode's plugin
// and dsh's share one service on a machine.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bridgedHost, hostByLabel, serveHost } from "../plugins/zcode-net-chat/core/hostbridge.mjs";
import { createRuntime } from "../plugins/zcode-net-chat/core/client.mjs";
import { requireTestMode } from "./helpers/env.mjs";

// Refuses to run unless NETCHAT_TEST_PORTS has moved the suite off the real installation.
requireTestMode();

const quiet = { info() {}, warn() {}, error: (message) => console.error(message) };
const temp = (label) => mkdtempSync(join(tmpdir(), `netchat-test-bridge-${label}-`));

test("a host is served under its label, and reached from elsewhere with its errors intact", async (t) => {
  const dir = temp("serve");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const host = {
    label: "dsh",
    listProjects: async () => ({ projects: [{ projectId: "dsh-ws", title: "dsh workspace" }] }),
    createSession: async ({ project, prompt }) => {
      calls.push({ project, prompt });
      return { creation: "created", session: { sessionId: "sess_dsh_1" } };
    },
    readSession: async () => {
      throw Object.assign(new Error("not granted"), { code: "not_granted" });
    },
  };
  const served = await serveHost({ host, label: "dsh", dataDir: dir, logger: quiet });
  t.after(() => served.close());

  const found = hostByLabel("dsh", { dataDir: dir, ownLabel: "extension", ownHost: { label: "extension" } });
  assert.ok(found?.bridged, "the address is published under the label and found again");
  assert.deepEqual(await found.listProjects(), { projects: [{ projectId: "dsh-ws", title: "dsh workspace" }] });
  const created = await found.createSession({ project: { workspaceId: "dsh-ws" }, prompt: "p" });
  assert.equal(created.session.sessionId, "sess_dsh_1");
  assert.equal(calls[0].project.workspaceId, "dsh-ws", "arguments travel as they were given");
  await assert.rejects(found.readSession("x"), (error) => error.code === "not_granted", "the host's own error code comes back");
  // Only what the service uses is reachable, and the token is required.
  assert.equal(typeof found.notify, "undefined", "a method the bridge does not carry is not there");
  // What this host does not have is not put on either, so the service can tell what it can do:
  // this one lists no models, so its panels must not offer a model picker.
  assert.equal(typeof found.listModels, "undefined", "a bridged method the host lacks is absent on the bridge too");
  assert.equal(typeof found.listSessions, "undefined");
  assert.equal(typeof found.sendToSession, "undefined");
  assert.equal(typeof found.listProjects, "function");
  // An address file from before the method list was written (0.3.13 and earlier) still works: every
  // bridged method is offered, as it always was.
  const legacy = bridgedHost({ label: "dsh", port: served.port, token: served.token });
  assert.equal(typeof legacy.listModels, "function");
  const legacyModels = await legacy.listModels().catch((error) => error);
  assert.match(String(legacyModels?.message ?? ""), /not bridged/, "and the served end says it has no such method");  const unauthenticated = await fetch(`http://127.0.0.1:${served.port}/__host/listProjects`, { method: "POST" }).then((r) => r.json());
  assert.equal(unauthenticated.ok, false, "without the token nothing is served");
  const notBridged = await fetch(`http://127.0.0.1:${served.port}/__host/notify`, { method: "POST", headers: { authorization: `Bearer ${served.token}` } }).then((r) => r.json());
  assert.equal(notBridged.ok, false, "a method outside the list is refused even with the token");
  // A label that is not around gives null, so the caller can say so rather than guess.
  assert.equal(hostByLabel("gone", { dataDir: dir, ownLabel: "extension", ownHost: {} }), null);
  // One's own label is one's own host, not a bridge to oneself.
  const own = { label: "extension" };
  assert.equal(hostByLabel("extension", { dataDir: dir, ownLabel: "extension", ownHost: own }), own);
});

test("two runtimes sharing one service: a call from the one that does not own it uses that one's host", async (t) => {
  // ZCode's extension owns the service (it started first); dsh's plugin borrows it. A task
  // started from dsh's panel must be started in dsh's workspace by dsh's host, not ZCode's.
  const dir = temp("share");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const previous = process.env.NETCHAT_DATA_DIR;
  process.env.NETCHAT_DATA_DIR = dir;
  t.after(() => { if (previous === undefined) delete process.env.NETCHAT_DATA_DIR; else process.env.NETCHAT_DATA_DIR = previous; });

  const zcodeSessions = [];
  const dshSessions = [];
  const zcode = await createRuntime({
    role: "extension", dataDir: dir, logger: quiet,
    host: {
      label: "extension",
      listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "zcode-p", sourceServerId: "local" }, title: "zcode project" }] }),
      // As ZCode says where a project is: not with the project, but with each of its sessions.
      listSessions: async () => ({ sessions: [{ sessionId: "sess_zcode_1", title: "t", status: "idle", target: { kind: "app", workspacePath: "W:\\work\\cimp-backend", sourceServerId: "local", sessionId: "sess_zcode_1", project: { kind: "app", projectId: "zcode-p", sourceServerId: "local" } } }] }),
      createSession: async ({ project, prompt }) => { zcodeSessions.push({ project, prompt }); return { creation: "created", session: { sessionId: `sess_zcode_${zcodeSessions.length}` } }; },
    },
  });
  assert.equal(await zcode.ensure(), true, "ZCode's runtime owns the service");

  const dsh = await createRuntime({
    role: "extension", dataDir: dir, logger: quiet,
    host: {
      label: "dsh",
      // As dsh says it: with the project itself. The same folder as ZCode's project, under another id.
      listProjects: async () => ({ projects: [{ project: { projectId: "dsh-ws", sourceServerId: "dsh", workspaceId: "dsh-ws", path: "W:\\work\\cimp-backend" }, title: "dsh workspace" }] }),
      createSession: async ({ project, prompt }) => { dshSessions.push({ project, prompt }); return { creation: "created", session: { sessionId: `sess_dsh_${dshSessions.length}` } }; },
    },
  });
  // The borrower is stopped before the owner, and both are awaited: a service left running
  // holds the ports the next test needs.
  t.after(async () => { await dsh.stop(); await zcode.stop(); });
  await dsh.ensure();
  assert.equal(dsh.mode, "client", "dsh's runtime borrows ZCode's service");

  // What each panel sees: its own host's projects, through the one service.
  const fromDsh = await dsh.call("net_chat_list_projects", {});
  const fromZcode = await zcode.call("net_chat_list_projects", {});
  assert.deepEqual(fromZcode.structuredContent.projects.map((p) => p.projectId), ["zcode-p"]);
  assert.deepEqual(fromDsh.structuredContent.projects.map((p) => p.projectId), ["dsh-ws"], "dsh's panel lists dsh's workspaces, though ZCode owns the service");

  // A task arriving on the machine, started from dsh's panel: the session is dsh's.
  const task = { id: "msg_bridge000001", kind: "task", status: "new", from: { id: "nc_peer", name: "peer" }, payload: { title: "from dsh", body: "b" }, thread: [], receipts: [] };
  // Both runtimes see one inbox, so the task is put there through the owner.
  zcode.owner.inbox.unshift(task);
  const started = await dsh.call("net_chat_respond", { itemId: task.id, action: "execute", projectId: "dsh-ws" });
  assert.equal(started.structuredContent.item.status, "running");
  assert.equal(dshSessions.length, 1, "dsh's host created the session");
  assert.equal(zcodeSessions.length, 0, "ZCode's host was not asked");
  assert.equal(started.structuredContent.item.sessionId, "sess_dsh_1");
  assert.equal(started.structuredContent.item.hostLabel, "dsh", "the task remembers which host runs it");
  // The same task from ZCode's panel would have been ZCode's: the host follows the caller.
  const other = { id: "msg_bridge000002", kind: "task", status: "new", from: { id: "nc_peer", name: "peer" }, payload: { title: "from zcode", body: "b" }, thread: [], receipts: [] };
  zcode.owner.inbox.unshift(other);
  await zcode.call("net_chat_respond", { itemId: other.id, action: "execute", projectId: "zcode-p" });
  assert.equal(zcodeSessions.length, 1);
  assert.equal(dshSessions.length, 1);

  // A name given to a directory is the directory's, whichever host gave it: the records are kept
  // per directory (see setProjectName). dsh's side names the folder its workspace is...
  zcode.owner.inbox.unshift({ id: "msg_bridge000003", kind: "task", status: "new", from: { id: "nc_peer", name: "peer" }, payload: { title: "from dsh, named", body: "b" }, thread: [], receipts: [] });
  const named = await dsh.call("net_chat_respond", { itemId: "msg_bridge000003", action: "execute", projectId: "dsh-ws", projectName: "cimp" });
  assert.equal(named.structuredContent.item.projectName, "cimp");
  assert.equal((await dsh.call("net_chat_list_projects", {})).structuredContent.projects[0].name, "cimp");
  // ...and ZCode's side, which reaches the same folder through another project id, lists the same name.
  assert.equal((await zcode.call("net_chat_list_projects", {})).structuredContent.projects[0].name, "cimp", "the same directory goes by the same name for the other host");

  // Each panel is told what its own host can do, not what the owner's can.
  const dshStatus = (await dsh.call("net_chat_status", {})).structuredContent;
  assert.equal(dshStatus.host, "dsh");
  assert.equal(dshStatus.capabilities.execute, true);
});
