// The dsh package's entry, applied the way dsh applies it, against the staged package.
//
// Run by scripts/pack.mjs on dist/stage/dsh-netchat-v<version>/package: the staged files, not the
// repository, so `shared/` resolves the way it will after `dsh plugin add`. Importing the entry
// only runs its top level (that used to be the whole probe, and a release whose apply() referred
// to a name it no longer imported went out that way); this calls apply() and takes the plugin down
// again, with the smallest ctx dsh hands a plugin.
//
// usage: node scripts/pack-probe.mjs <staged package directory>
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [stage] = process.argv.slice(2);
assert.ok(stage, "the staged package directory is required");
// The suite's port shift and a private records directory: the probe must not touch the LAN
// presence or the records of a NetChat that is running on this machine.
process.env.NETCHAT_TEST_PORTS ??= "-10000";
const dataDir = mkdtempSync(join(tmpdir(), "netchat-pack-probe-"));
process.env.NETCHAT_DATA_DIR = dataDir;
const version = JSON.parse(readFileSync(join(stage, "package.json"), "utf8")).version;

const disposals = [];
const registered = [];
const routes = new Map();
// Behaves like dsh's web server on the one point that matters: registering the same path twice throws.
const webServer = { exact: routes, register: (route) => { if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`); routes.set(route.path, route); return () => routes.delete(route.path); } };
const mcpManager = { register: (...args) => { registered.push(args); return () => {}; } };
const logs = [];
const ctx = {
  logger: { info: (m) => logs.push(["info", m]), warn: (m) => logs.push(["warn", m]), error: (m) => logs.push(["error", m]) },
  webServer,
  get: (name) => (name === "mcpManager" ? mcpManager : undefined),
  effect: (setup) => { disposals.push(setup()); return () => {}; },
  inject: (needs, callback) => callback({ effect: (setup) => { disposals.push(setup()); return () => {}; }, mcpManager }),
};

/** One POST to the bridge route, shaped like the browser half's request. */
async function call(name, args = {}) {
  const res = { headers: {}, status: 0, body: "", setHeader(k, v) { this.headers[k] = v; }, writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers); }, end(body) { this.body = body ?? ""; } };
  await routes.get(CALL_ROUTE).handler(
    { method: "POST", headers: { host: "127.0.0.1:3080", "content-type": "application/json" }, socket: { remoteAddress: "127.0.0.1" }, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ name, arguments: args })); } },
    res,
  );
  return { status: res.status, body: JSON.parse(res.body) };
}
let CALL_ROUTE;

try {
  const entry = await import(pathToFileURL(join(stage, "lib", "index.js")).href);
  ({ CALL_ROUTE } = entry);
  await entry.apply(ctx);
  assert.deepEqual([...routes.keys()].sort(), [entry.PANEL_ROUTE, CALL_ROUTE].sort(), "apply() mounts the two routes");
  assert.equal(registered.length, 1, "apply() registers the stdio MCP server");

  // The bridge answers a status call through the runtime apply() created: the service starts, and
  // the core that runs it is this package's — which is what a hot upgrade used to get wrong.
  const status = await call("net_chat_status");
  assert.equal(status.status, 200);
  assert.ok(!status.body.isError, `status call failed: ${JSON.stringify(status.body).slice(0, 300)}`);
  assert.equal(status.body.structuredContent?.version, version, "the service that answers is the staged version");

  // What dsh does on a reload: dispose the plugin. The routes go with it.
  for (const dispose of disposals.splice(0).reverse()) await dispose?.();
  assert.equal(routes.size, 0, "disposing the plugin takes its routes down");
  console.log(`pack: apply() ok in the staged package (service ${version})`);
} finally {
  // The host runs disposers in reverse order; the service's returns nothing (it is `void`), so
  // a failure in one is logged and the rest still run.
  for (const dispose of disposals.splice(0).reverse()) {
    try { await dispose?.(); } catch (error) { console.error("pack-probe: a disposer failed:", error?.message ?? error); }
  }
  rmSync(dataDir, { recursive: true, force: true });
}
