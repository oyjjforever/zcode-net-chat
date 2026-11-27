import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { requireTestMode } from "./helpers/env.mjs";

// The DeepSeek Harness package: what `dsh plugin add` and dsh's loader require of it, plus the
// bridge routes the browser half depends on. The rules were read off dsh 0.2.2-rc.5's app-boot
// (engines check), client-modules (dsh.client) and host-webserver (exact routes).
const PLUGIN = fileURLToPath(new URL("../plugins/dsh-netchat", import.meta.url));
const ZCODE_PLUGIN = fileURLToPath(new URL("../plugins/zcode-net-chat", import.meta.url));
const manifest = JSON.parse(readFileSync(join(PLUGIN, "package.json"), "utf8"));

test("the dsh manifest declares what dsh's loader looks for", () => {
  assert.equal(manifest.name, "dsh-netchat");
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.type, "module", "the host half uses top-level await");
  assert.match(manifest.dsh.engines.dsh, /^\s*>=0\.2\.2-rc\.5\s*<0\.3\.0\s*$/, "engines.dsh names the dsh releases this was built against");
  assert.equal(manifest.dsh.bundle.patch, "./cordis.patch.yml");
  assert.equal(manifest.dsh.client.platform, "web");
  assert.equal(manifest.dsh.client.immediately, true, "without this the browser half stays lazy and never registers the panel");
  assert.ok(manifest.dsh.client.inject.includes("react-dom"), "the browser half requires React from the shared module table");
  assert.equal(manifest.exports["."], "./lib/index.js");
  assert.equal(manifest.exports["./client"], "./client/client.js");
  // app-boot: with engines.dsh declared, peer ranges are ignored for the version check, so a
  // peer on cordis is documentation only and must not pin a release dsh would refuse.
  assert.match(manifest.peerDependencies["@deepseek-ai/cordis"], /^~/);
});

test("everything the manifest declares exists, and the patch inserts the row it names", () => {
  for (const file of [manifest.main, manifest.exports["./client"], manifest.dsh.bundle.patch]) {
    assert.ok(existsSync(join(PLUGIN, file)), `${file} does not exist`);
  }
  const patch = readFileSync(join(PLUGIN, manifest.dsh.bundle.patch), "utf8");
  assert.match(patch, /- id:\s*netchat\s*\r?\n\s*name:\s*dsh-netchat/, "the patch must insert the plugin under its package name");
});

test("in the repository the shared tree resolves to the ZCode plugin; packed, it resolves to shared/", async () => {
  const shared = await import(new URL("../plugins/dsh-netchat/lib/shared.mjs", import.meta.url));
  const packed = existsSync(join(PLUGIN, "shared", "core", "consts.mjs"));
  assert.equal(shared.SHARED_ROOT, packed ? join(PLUGIN, "shared") : ZCODE_PLUGIN);
  assert.ok(existsSync(shared.PANEL_HTML), "panel.html is reachable through the resolver");
  assert.ok(existsSync(shared.MCP_SERVER), "mcp/server.mjs is reachable through the resolver");
  assert.match(shared.sharedUrl("core", "util.mjs"), /^file:\/\/\//, "ESM imports need a file URL, not a bare Windows path");
});

test("every script parses, and the browser half uses the module-loader form", () => {
  for (const file of ["lib/index.js", "lib/host.mjs", "lib/shared.mjs", "lib/runtime.mjs", "client/client.js"]) {
    const check = spawnSync(process.execPath, ["--check", join(PLUGIN, file)], { encoding: "utf8" });
    assert.equal(check.status, 0, `${file} does not parse:\n${check.stderr}`);
  }
  const client = readFileSync(join(PLUGIN, "client", "client.js"), "utf8");
  assert.match(client, /window\.__ModuleLoader__\.load\(\{\s*id:\s*['"]dsh-netchat['"]/, "client bundles register themselves with the loader");
  assert.match(client, /sidebar\.panellist/, "the panel needs a sidebar entry or it cannot be opened");
  assert.match(client, /sandbox:\s*['"]allow-scripts['"]/, "the panel runs sandboxed, as it does on ZCode");
  // Only the shared module table may be required; anything else would be an unresolvable request.
  const requires = [...client.matchAll(/require\((['"])([^'"]+)\1\)/g)].map((match) => match[2]);
  assert.deepEqual([...new Set(requires)], ["react"]);
});

/** A web server that records registrations; a runtime that records calls and can be told to fail.
 *  It behaves like dsh's on the one point that matters here: registering the same (kind, path)
 *  twice throws, and what register returns is what takes the route down. */
function fakeServer(runtime) {
  const routes = new Map();
  const server = {
    routes,
    // dsh's WebServer keeps its exact routes in a Map on the instance; the plugin reads it to
    // take over a route an earlier instance of itself left behind.
    exact: routes,
    register(route) {
      assert.equal(route.kind, "exact", "dsh's /api fence is a prefix; an exact route must bring its own gate");
      if (routes.has(route.path)) throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`);
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
  };
  return server;
}

const request = (overrides = {}) => ({
  method: "POST",
  headers: { host: "127.0.0.1:3080", "content-type": "application/json" },
  socket: { remoteAddress: "127.0.0.1" },
  async *[Symbol.asyncIterator]() {
    if (overrides.body) yield Buffer.from(overrides.body);
  },
  ...overrides,
});

const response = () => {
  const res = { headers: {}, status: 0, body: "", setHeader(k, v) { this.headers[k] = v }, writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers) }, end(body) { this.body = body ?? "" } };
  return res;
};

test("the bridge routes forward tools/call to the runtime and gate who may call them", async () => {
  const { registerRoutes, PANEL_ROUTE, CALL_ROUTE } = await import(new URL("../plugins/dsh-netchat/lib/index.js", import.meta.url));
  const calls = [];
  const runtime = {
    async call(name, args, meta) {
      calls.push([name, args, meta]);
      return { content: [{ type: "text", text: "ok" }], structuredContent: { echo: args, meta } };
    },
  };
  const server = fakeServer(runtime);
  registerRoutes(server, runtime);
  assert.deepEqual([...server.routes.keys()].sort(), [CALL_ROUTE, PANEL_ROUTE].sort());

  const ok = response();
  await server.routes.get(CALL_ROUTE).handler(request({ body: JSON.stringify({ name: "net_chat_status", arguments: { a: 1 } }) }), ok);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.connection, "close", "one connection per call: a long poll holds the socket for up to 25 s");
  assert.deepEqual(JSON.parse(ok.body).structuredContent.echo, { a: 1 });
  assert.deepEqual(calls[0].slice(0, 2), ["net_chat_status", { a: 1 }]);

  const panel = response();
  await server.routes.get(PANEL_ROUTE).handler(request({ method: "GET" }), panel);
  assert.equal(panel.status, 200);
  assert.match(panel.headers["content-type"], /text\/html/);
  assert.ok(panel.body.includes("<script>"), "the panel page is served whole");

  // A refused op comes back as the MCP error result, not as an HTTP error the bridge cannot read.
  const failing = { async call() { throw Object.assign(new Error("nope"), { code: "not_granted" }) } };
  const failingServer = fakeServer(failing);
  registerRoutes(failingServer, failing);
  const refused = response();
  await failingServer.routes.get(CALL_ROUTE).handler(request({ body: JSON.stringify({ name: "net_chat_send_task", arguments: {} }) }), refused);
  assert.equal(refused.status, 200);
  assert.equal(JSON.parse(refused.body).isError, true);
  assert.equal(JSON.parse(refused.body).structuredContent.error.code, "not_granted");
});

test("the call route refuses what dsh's own /api fence would have refused", async () => {
  const { registerRoutes, CALL_ROUTE } = await import(new URL("../plugins/dsh-netchat/lib/index.js", import.meta.url));
  const server = fakeServer({ async call() { throw new Error("must not be reached") } });
  registerRoutes(server, { call: async () => ({ content: [] }) });
  const route = server.routes.get(CALL_ROUTE);

  const cases = [
    [request({ socket: { remoteAddress: "10.0.0.5" } }), 403, "a non-loopback peer"],
    [request({ headers: { host: "evil.example:3080", "content-type": "application/json" } }), 403, "a Host that is not loopback (DNS rebinding)"],
    [request({ headers: { host: "127.0.0.1:3080", "content-type": "application/json", "sec-fetch-site": "cross-site" } }), 403, "a cross-site request"],
    [request({ method: "GET" }), 405, "a method other than POST"],
    [request({ headers: { host: "127.0.0.1:3080", "content-type": "text/plain" } }), 415, "a body that is not JSON"],
    [request({ body: "{not json" }), 413, "a body that does not parse"],
    [request({ body: JSON.stringify({ arguments: {} }) }), 400, "a call without a tool name"],
  ];
  for (const [req, status, why] of cases) {
    const res = response();
    await route.handler(req, res);
    assert.equal(res.status, status, why);
  }
});

test("apply() runs to the end under dsh: nothing it touches is left undefined", async (t) => {
  // The loader reported "ReferenceError: join is not defined" on a release whose entry had lost
  // an import. Parsing is not enough to catch that: the name was used inside a function. So the
  // plugin is activated here, against the smallest ctx dsh hands a plugin, with the suite's ports
  // and a private records directory.
  requireTestMode();
  const dir = mkdtempSync(join(tmpdir(), "netchat-test-dsh-apply-"));
  const previous = process.env.NETCHAT_DATA_DIR;
  process.env.NETCHAT_DATA_DIR = dir;
  t.after(async () => {
    for (const dispose of disposals.splice(0).reverse()) await dispose();
    if (previous === undefined) delete process.env.NETCHAT_DATA_DIR;
    else process.env.NETCHAT_DATA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const disposals = [];
  const { apply, CALL_ROUTE, PANEL_ROUTE } = await import(new URL("../plugins/dsh-netchat/lib/index.js", import.meta.url));
  const registered = [];
  const mcpManager = { register: (...args) => { registered.push(args); return () => {}; } };
  const server = fakeServer(null);
  const ctx = {
    logger: { info() {}, warn() {}, error: (message) => console.error(message) },
    webServer: server,
    get: (name) => (name === "mcpManager" ? mcpManager : undefined),
    effect: (setup) => { disposals.push(setup()); return () => {}; },
    inject: (needs, callback) => callback({ effect: (setup) => { disposals.push(setup()); return () => {}; }, mcpManager }),
  };
  await apply(ctx);
  assert.ok(server.routes.has(CALL_ROUTE), "the routes were registered, which is the last step before the mcp server");
  assert.equal(registered.length, 1, "the stdio MCP server was registered under the plugin's lifecycle");
  assert.equal(registered[0][1].env.NETCHAT_DATA_DIR, undefined, "the server finds the records by itself; only the port shift travels");
  assert.equal(registered[0][1].env.ZCODE_PLUGIN_DATA, undefined);
  // The bridge answers a status call through the runtime apply() created.
  const res = response();
  await server.routes.get(CALL_ROUTE).handler(request({ body: JSON.stringify({ name: "net_chat_status", arguments: {} }) }), res);
  assert.equal(res.status, 200);
  assert.ok(!JSON.parse(res.body).isError, `status call failed: ${res.body.slice(0, 200)}`);

  // What dsh does on a reload: dispose the plugin, then apply it again on the same web server.
  // The routes must have gone with the first instance, or the second one collides.
  for (const dispose of disposals.splice(0)) await dispose();
  assert.equal(server.routes.size, 0, "disposing the plugin takes its routes down");
  await apply(ctx);
  assert.ok(server.routes.has(CALL_ROUTE), "the reloaded plugin registered them again without a collision");

  // The case the upgrade hit: a dsh that was running while the plugin was upgraded from a
  // version that never took its routes down. The old routes are still in the table, and the
  // new instance must take them over rather than fail to start.
  for (const dispose of disposals.splice(0)) await dispose();
  const stale = new Map();
  for (const path of [PANEL_ROUTE, CALL_ROUTE]) stale.set(path, { kind: "exact", path, handler: () => {} });
  const upgradedServer = fakeServer(null);
  upgradedServer.routes.set(PANEL_ROUTE, stale.get(PANEL_ROUTE));
  upgradedServer.routes.set(CALL_ROUTE, stale.get(CALL_ROUTE));
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => warnings.push(String(message));
  try {
    await apply({ ...ctx, webServer: upgradedServer });
  } finally {
    console.warn = originalWarn;
  }
  assert.deepEqual(warnings, [], "nothing to warn about: the stale routes were this plugin's own");
  assert.notEqual(upgradedServer.routes.get(CALL_ROUTE), stale.get(CALL_ROUTE), "the stale route was replaced by the new one");
  const upgraded = response();
  await upgradedServer.routes.get(CALL_ROUTE).handler(request({ body: JSON.stringify({ name: "net_chat_status", arguments: {} }) }), upgraded);
  assert.ok(!JSON.parse(upgraded.body).isError, "and it is the new instance that answers");

  // A host whose route table is not reachable: the taken route is skipped with a warning, and
  // the rest of the plugin (the other route, the tools, the service) still comes up.
  for (const dispose of disposals.splice(0)) await dispose();
  const opaqueServer = fakeServer(null);
  opaqueServer.exact = undefined;
  opaqueServer.routes.set(PANEL_ROUTE, { kind: "exact", path: PANEL_ROUTE, handler: () => {} });
  console.warn = (message) => warnings.push(String(message));
  try {
    await apply({ ...ctx, webServer: opaqueServer });
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warnings.length, 1, "the route that could not be replaced is reported");
  assert.match(warnings[0], /cannot be replaced/);
  assert.ok(opaqueServer.routes.has(CALL_ROUTE), "the route that was free is mounted all the same");
});
