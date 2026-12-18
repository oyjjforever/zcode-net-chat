import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createRuntime, readRendezvous, rendezvousPath } from "../plugins/zcode-net-chat/core/client.mjs";
import { toolDefinitions } from "../plugins/zcode-net-chat/core/ops.mjs";
import { NetChat } from "../plugins/zcode-net-chat/core/netchat.mjs";
import { requireTestMode } from "./helpers/env.mjs";

// Refuses to run unless NETCHAT_TEST_PORTS has moved the suite off the real installation.
requireTestMode();

// These tests start the real MCP server as a child process, the way the ZCode plugin host does
// (`import(file)` then `main()`), and talk to it over stdio in the order ZCode's client does.
const SERVER = fileURLToPath(new URL("../plugins/zcode-net-chat/mcp/server.mjs", import.meta.url));
const quiet = { info() {}, warn() {}, error: (message) => console.error(message) };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function startServer(dir) {
  // NETCHAT_DATA_DIR is honoured only in test mode (see core/datadir.mjs): it keeps this server's
  // records in the test's own directory instead of the shared one.
  const child = spawn(process.execPath, [SERVER], { env: { ...process.env, NETCHAT_DATA_DIR: dir }, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const pending = new Map();
  const unsolicited = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const entry = pending.get(message.id);
    if (!entry) {
      unsolicited.push(message);
      return;
    }
    pending.delete(message.id);
    if (message.error) entry.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
    else entry.resolve(message.result);
  });
  let nextId = 1;
  const write = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const request = (method, params) => {
    const id = nextId++;
    const promise = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      write({ jsonrpc: "2.0", id, method, params });
    });
    return Object.assign(promise, { id });
  };
  return {
    child,
    request,
    unsolicited,
    stderr: () => stderr,
    notify: (method, params) => write({ jsonrpc: "2.0", method, ...(params ? { params } : {}) }),
    exited: new Promise((resolve) => child.on("exit", resolve)),
    close: () => child.stdin.end(),
  };
}

const status = (server) => server.request("tools/call", { name: "net_chat_status", arguments: {} });

async function until(predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await predicate();
    if (last) return last;
    await sleep(250);
  }
  return last;
}

const tempDir = (prefix) => mkdtempSync(join(tmpdir(), `netchat-test-${prefix}-`));

/** `after` hooks run in registration order, and a service that is still running recreates its
 *  data directory when it saves on shutdown: stop everything first, then remove the directories. */
function cleanup(t, dirs, ...stop) {
  t.after(async () => {
    for (const halt of stop) await halt();
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
}

test("the stdio server speaks the handshake ZCode negotiates", async (t) => {
  const dir = tempDir("mcp");
  const server = startServer(dir);
  cleanup(t, [dir], async () => {
    server.close();
    await server.exited;
  });

  // ZCode probes for the 2026 protocol first and falls back when told the method is unknown.
  await assert.rejects(server.request("server/discover", {}), (error) => error.code === -32601);
  const clientInfo = { name: "zcode-test", version: "0" };
  const initialized = await server.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo });
  assert.equal(initialized.protocolVersion, "2025-11-25");
  assert.equal(initialized.serverInfo.name, "net-chat");
  assert.ok(initialized.capabilities.tools);
  server.notify("notifications/initialized");
  assert.deepEqual(await server.request("ping"), {});
  assert.equal((await server.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo })).protocolVersion, "2025-06-18", "older clients keep their version");
  assert.equal((await server.request("initialize", { protocolVersion: "2099-01-01", capabilities: {}, clientInfo })).protocolVersion, "2025-11-25", "unknown versions get ours");

  const { tools } = await server.request("tools/list", {});
  assert.deepEqual(
    tools.map((tool) => tool.name),
    toolDefinitions().map((tool) => tool.name),
  );
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, "object", tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
    assert.ok(Array.isArray(tool._meta.ui.visibility), tool.name);
    assert.equal(typeof tool.annotations.readOnlyHint, "boolean", tool.name);
  }
  assert.deepEqual(tools.find((tool) => tool.name === "net_chat_poll")._meta.ui.visibility, ["app"], "panel-only tools stay out of the model's list");
  assert.ok(tools.find((tool) => tool.name === "net_chat_send_task")._meta.ui.visibility.includes("model"));

  const page = await server.request("resources/read", { uri: "ui://net-chat/panel.html" });
  assert.equal(page.contents[0].mimeType, "text/html;profile=mcp-app");
  assert.match(page.contents[0].text, /^<!doctype html>/i);
  assert.ok(!/<script[^>]+src=|<link[^>]+href=/i.test(page.contents[0].text), "the panel must be self-contained: the sandbox forbids external resources");
  assert.equal((await server.request("resources/list", {})).resources[0].uri, "ui://net-chat/panel.html");
  await assert.rejects(server.request("resources/read", { uri: "ui://net-chat/other" }), (error) => error.code === -32602);
  await assert.rejects(server.request("no/such/method", {}), (error) => error.code === -32601);

  // The host names the calling session in _meta; the panel and the model both rely on that.
  const mine = await server.request("tools/call", {
    name: "net_chat_status",
    arguments: {},
    _meta: { session_id: "sess_test0000001", workspace_path: "W:\\repo\\demo" },
  });
  assert.equal(mine.isError, undefined);
  assert.equal(mine.structuredContent.running, true);
  assert.equal(mine.structuredContent.owner, "mcp");
  assert.equal(mine.structuredContent.currentSession.sessionId, "sess_test0000001");

  const rejected = await server.request("tools/call", { name: "net_chat_send_task", arguments: { agent: "nobody", title: "t", body: "" } });
  assert.equal(rejected.isError, true);
  assert.equal(rejected.structuredContent.error.code, "agent_not_found");
  const unknownTool = await server.request("tools/call", { name: "net_chat_nope", arguments: {} });
  assert.equal(unknownTool.isError, true);
  assert.equal(unknownTool.structuredContent.error.code, "unknown_op");

  // Cancelling a long poll must not leave it hanging until the timeout.
  const started = Date.now();
  const poll = server.request("tools/call", { name: "net_chat_poll", arguments: { since: 0 } });
  await sleep(200);
  server.notify("notifications/cancelled", { requestId: poll.id });
  await poll;
  assert.ok(Date.now() - started < 8000, "cancellation ends the poll early");

  server.child.stdin.write("{not json}\n");
  const parseError = await until(() => server.unsolicited.find((message) => message.error?.code === -32700));
  assert.equal(parseError.id, null);
  assert.equal(server.stderr(), "", "an MCP server must keep stdout for protocol only and stay quiet on stderr");
});

test("a second MCP server borrows the first one's service and takes it over when the first exits", async (t) => {
  const dirA = tempDir("mcpa");
  const dirB = tempDir("mcpb");
  // B's records are written before it starts: when it comes up second it borrows A's service and
  // never initialises its own, so its identity file would exist only if it happened to lose the
  // race for the UDP port. Seeded here, both processes read the same identity whatever the timing.
  await new NetChat({ dir: dirB, logger: quiet }).init();
  const first = startServer(dirA);
  const second = startServer(dirB);
  cleanup(t, [dirA, dirB], async () => {
    first.close();
    second.close();
    await Promise.all([first.exited, second.exited]);
  });

  const a = (await status(first)).structuredContent;
  const b = (await status(second)).structuredContent;
  const ownB = JSON.parse(readFileSync(join(dirB, "identity.json"), "utf8")).id;
  assert.notEqual(a.identity.id, ownB);
  assert.equal(a.owner, "mcp");
  assert.equal(b.identity.id, a.identity.id, "a borrowing server reports the service's identity");
  assert.equal(readRendezvous().owner, "mcp");

  first.close();
  await first.exited;
  const taken = await until(async () => {
    const result = (await status(second)).structuredContent;
    return result.identity.id === ownB ? result : null;
  });
  assert.equal(taken?.owner, "mcp", "the surviving server re-elects itself");
});

test("the extension takes the service over from an MCP server and hands it back on stop", async (t) => {
  const dir = tempDir("takeover");
  const server = startServer(dir);
  cleanup(t, [dir], async () => {
    server.close();
    await server.exited;
    rmSync(rendezvousPath(), { force: true });
  });
  assert.equal((await status(server)).structuredContent.owner, "mcp");

  const extension = await createRuntime({
    role: "extension",
    dataDir: dir,
    logger: quiet,
    host: {
      label: "extension",
      listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "p1", sourceServerId: "local" }, title: "demo" }] }),
      requestGrants: async () => ({ granted: [] }),
    },
  });
  assert.equal(await extension.ensure(), true);
  assert.equal(extension.mode, "owner");
  const hosted = (await status(server)).structuredContent;
  assert.equal(hosted.owner, "extension");
  assert.equal(hosted.capabilities.listProjects, true);
  assert.equal(hosted.capabilities.execute, false, "no createSession hook: tasks cannot start sessions here");
  assert.equal(hosted.grants.read, true);

  // The extension view calls the same operations, and failures come back as tool errors, not throws.
  const tools = extension.viewTools();
  assert.ok(tools.net_chat_poll, "panel-only tools are exposed to the view");
  const viewed = await tools.net_chat_status.run({}, { scope: { kind: "session", sessionId: "sess_view0000001", workspace: { workspacePath: "W:\\v" } } });
  assert.equal(viewed.structuredContent.currentSession.sessionId, "sess_view0000001");
  const failed = await tools.net_chat_respond.run({ itemId: "msg_missing000001", action: "done" }, {});
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent.error.code, "not_found");

  await extension.stop();
  const returned = await until(async () => {
    const result = (await status(server)).structuredContent;
    return result.owner === "mcp" ? result : null;
  });
  assert.ok(returned, "the MCP server owns the service again once the extension lets go");
});

test("an extension that loses the race for the ports to an MCP server takes the service over from it all the same", async (t) => {
  // Seen on 2026-12-18, after a plugin update: the extension host restarted and an MCP server
  // was relaunched in the same instant. The server got the ports first, and the extension's own
  // probe had seen nothing — it found the server only by failing to bind, and on that path it
  // borrowed the service instead of asking for it. It then stayed a client of a service with no
  // host behind it for as long as that server lived: the Feishu bridge goes with the service, so
  // its cards listed no project and nothing could be started from them.
  const dir = tempDir("race");
  const file = rendezvousPath();
  const away = `${file}.away`;
  const server = startServer(dir);
  cleanup(t, [dir], async () => {
    server.close();
    await server.exited;
    rmSync(away, { force: true });
    rmSync(file, { force: true });
  });
  assert.equal((await status(server)).structuredContent.owner, "mcp");

  // The extension's first probe sees no service: the rendezvous file is away while it is made,
  // and put back before the extension gets as far as failing to bind.
  renameSync(file, away);
  const extension = await createRuntime({
    role: "extension",
    dataDir: dir,
    logger: quiet,
    host: {
      label: "extension",
      listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "p1", sourceServerId: "local" }, title: "demo" }] }),
    },
  });
  const starting = extension.ensure();
  renameSync(away, file);
  assert.equal(await starting, true, "the extension ends up owning the service, not borrowing it");
  assert.equal(extension.mode, "owner");
  // Asked through the server, whose service it now is: the extension's host answers.
  const hosted = await until(async () => {
    const result = (await status(server)).structuredContent;
    return result.owner === "extension" ? result : null;
  });
  assert.equal(hosted?.capabilities.listProjects, true);
  assert.equal(hosted?.owner, "extension");
  await extension.stop();
});

test("a runtime stopped while its service is still starting leaves no service behind", async (t) => {
  // The panel's first call acquires the service, and a plugin can be disabled before that
  // finishes. Stop used to look only at what was already owned, so the start completed
  // afterwards and a service nobody owned kept the port.
  const dir = tempDir("early-stop");
  cleanup(t, [dir], () => rmSync(rendezvousPath(), { force: true }));
  const runtime = await createRuntime({ role: "extension", dataDir: dir, logger: quiet, host: { label: "extension" } });
  const starting = runtime.ensure();
  const stopped = runtime.stop();
  await Promise.all([starting.catch(() => {}), stopped]);
  assert.equal(runtime.owner, null, "nothing is owned after stop");
  assert.equal(readRendezvous(), null, "and nothing answers for it either");
  // What the start may have opened is closed: a fresh runtime can take the same ports.
  const again = await createRuntime({ role: "extension", dataDir: dir, logger: quiet, host: { label: "extension" } });
  t.after(() => again.stop());
  assert.equal(await again.ensure(), true);
});
