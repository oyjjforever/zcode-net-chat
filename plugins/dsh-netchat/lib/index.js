/**
 * NetChat for DeepSeek Harness, host half.
 *
 * Same shape as the ZCode extension (`extension/main.mjs`), on dsh's plugin
 * contract: `createRuntime()` owns the LAN service, `createHost()` adapts dsh's
 * session and workspace services to the hooks `core/` calls, and two exact routes
 * on the web server carry the panel and its bridge:
 *
 *   GET  /__netchat/panel   the panel page, run by the browser half inside a sandboxed iframe
 *   POST /__netchat/call    `{ name, arguments }` -> the MCP `CallToolResult` of that op
 *
 * The browser half (`client/client.js`) is the iframe's parent and acts as the
 * MCP Apps host the panel already speaks to; it forwards `tools/call` here.
 *
 * `webServer` is the only hard dependency. The session services arrive later
 * (`createHost` reads them on demand) and the MCP manager is optional: a
 * composition without it still runs the panel, the model just sees no tools.
 *
 * Runtime data lives under `<DSH_HOME>/netchat/`, like other plugins' data. The
 * fixed UDP port lets exactly one process on the machine own the LAN presence;
 * when ZCode and dsh are both running, the first one up owns it and the other
 * borrows it through the same rendezvous file the ZCode extension and its MCP
 * servers already share.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { createRuntime } from "./runtime.mjs";
import { createHost } from "./host.mjs";
import { MCP_SERVER, PANEL_HTML, SHARED_ROOT, sharedUrl } from "./shared.mjs";

const { FileLogger, isPlainObject } = await import(sharedUrl("core", "util.mjs"));
const { errorResult } = await import(sharedUrl("core", "ops.mjs"));
const { ensureSharedRecords } = await import(sharedUrl("core", "datadir.mjs"));

export const name = "netchat";
export const inject = ["webServer"];

export const PANEL_ROUTE = "/__netchat/panel";
export const CALL_ROUTE = "/__netchat/call";
const CALL_BODY_LIMIT = 1024 * 1024;

function send(res, status, headers, body) {
  res.writeHead(status, { "cache-control": "no-store", ...headers });
  res.end(body);
}

const json = (res, status, value) =>
  send(res, status, { "content-type": "application/json; charset=utf-8" }, JSON.stringify(value));

/**
 * The route is an exact registration, which dsh's own `/api` browser-trust fence never
 * sees (it matches a prefix), so the fence is applied here: loopback peers only, a
 * Host that is loopback, and no cross-site Origin.
 */
function admitted(req) {
  const address = String(req.socket.remoteAddress ?? "").replace(/^::ffff:/i, "");
  if (address !== "127.0.0.1" && address !== "::1") return false;
  const host = String(req.headers.host ?? "").toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  if (host && !/^(localhost|127\.0\.0\.1|::1)$/.test(host)) return false;
  return req.headers["sec-fetch-site"] !== "cross-site";
}

async function readJsonBody(req, limit) {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    return null;
  }
}

/**
 * Registers one route, taking the path over from an earlier instance of this plugin if it left
 * a route there. dsh refuses a second registration of the same path — rightly, as a collision
 * is a misconfiguration — but this plugin before 0.2.16 never took its routes down, so on a dsh
 * that kept running while the plugin was upgraded, the old routes are still in the table and
 * the new instance would fail to start at all. Both paths are this plugin's own namespace, so
 * whatever is on them is ours to replace. If the table cannot be reached (another host
 * version), the route is skipped with a warning and the rest of the plugin still comes up.
 */
function mount(webServer, route) {
  try {
    return webServer.register(route);
  } catch (error) {
    if (!/duplicate .* route/.test(String(error?.message ?? error))) throw error;
  }
  const table = webServer.exact;
  if (!(table instanceof Map) || !table.has(route.path)) {
    console.warn(`netchat: route ${route.path} is already taken and cannot be replaced; it is not mounted`);
    return () => {};
  }
  table.set(route.path, route);
  return () => { if (table.get(route.path) === route) table.delete(route.path); };
}

/** Mounts the panel and bridge routes on a web server; exposed for the tests.
 *  Returns what takes them down again, so a reloaded plugin does not register them twice. */
export function registerRoutes(webServer, runtime) {
  const disposers = [];
  disposers.push(
    mount(webServer, {
      kind: "exact",
      path: PANEL_ROUTE,
      handler: (req, res) => {
        if (!admitted(req)) return send(res, 403, { "content-type": "text/plain; charset=utf-8" }, "forbidden");
        // Read per request so an edited panel shows up on reload during development.
        let html;
        try {
          html = readFileSync(PANEL_HTML, "utf8");
        } catch (error) {
          return send(res, 500, { "content-type": "text/plain; charset=utf-8" }, `panel missing: ${error.message}`);
        }
        return send(res, 200, { "content-type": "text/html; charset=utf-8" }, html);
      },
    }),
  );

  disposers.push(
    mount(webServer, {
      kind: "exact",
      path: CALL_ROUTE,
      handler: async (req, res) => {
        // One connection per call: a long poll holds the socket for up to 25 s, and the
        // service may move to another process between calls.
        res.setHeader("connection", "close");
        if (!admitted(req)) return json(res, 403, { ok: false, reason: "forbidden" });
        if (req.method !== "POST") return json(res, 405, { ok: false, reason: "method_not_allowed" });
        if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
          return json(res, 415, { ok: false, reason: "unsupported_media_type" });
        }
        const body = await readJsonBody(req, CALL_BODY_LIMIT);
        if (body === null) return json(res, 413, { ok: false, reason: "too_large_or_invalid_json" });
        if (!isPlainObject(body) || typeof body.name !== "string" || !body.name) {
          return json(res, 400, { ok: false, reason: "invalid_call" });
        }
        try {
          // Already an MCP CallToolResult; the bridge hands it back as the JSON-RPC result.
          return json(res, 200, await runtime.call(body.name, body.arguments ?? {}, body.meta ?? {}));
        } catch (error) {
          return json(res, 200, errorResult(error));
        }
      },
    }),
  );
  // A disposer that calls back whatever the registrations returned, in case a host gives none.
  return () => { for (const dispose of disposers.splice(0)) dispose?.(); };
}

export async function apply(ctx) {
  // One directory for the records, whoever runs the service (see core/datadir.mjs). The first
  // run copies what ~/.dsh/netchat or the ZCode plugin's directory already holds.
  const { dir: dataDir, migratedFrom } = ensureSharedRecords();
  if (migratedFrom) ctx.logger.info(`netchat: records copied from ${migratedFrom} to ${dataDir}`);
  const logger = new FileLogger(join(dataDir, "netchat.log"));
  const runtime = await createRuntime({ role: "extension", dataDir, logger, host: createHost(ctx) });
  // The panel's first call acquires the service; a port conflict must not keep the panel from opening.
  runtime.ensure().catch((error) => ctx.logger.warn(`netchat: service did not start: ${error.message}`));
  // Let the other host on this machine (ZCode's plugin) use dsh's workspaces and sessions when it
  // owns the shared service; and the other way round, dsh's panel uses ZCode's through its bridge.
  runtime.expose().catch((error) => ctx.logger.warn(`netchat: host bridge: ${error?.message ?? error}`));
  ctx.effect(() => () => void runtime.stop(), "netchat: service");
  // The routes go with the plugin: a reload applies this again, and a second registration of the
  // same path is refused by the host ("duplicate exact route").
  ctx.effect(() => registerRoutes(ctx.webServer, runtime), "netchat: routes");

  // The same stdio server ZCode runs, so the model gets the same net_chat_* tools.
  // Registered under the plugin's lifecycle: disabling the plugin withdraws them.
  ctx.inject(["mcpManager"], (managerCtx) => {
    // The server finds the records by itself (core/datadir.mjs); only the test port shift is
    // passed on, so the suite can run both hosts on shifted ports.
    // The server is started by dsh, so its calls are for dsh's host; it finds that out from this.
    const env = { NETCHAT_HOST_LABEL: "dsh" };
    if (process.env.NETCHAT_TEST_PORTS) env.NETCHAT_TEST_PORTS = process.env.NETCHAT_TEST_PORTS;
    managerCtx.effect(
      () => managerCtx.mcpManager.register("net-chat", { transport: "stdio", command: process.execPath, args: [MCP_SERVER], env }),
      "netchat: mcp server",
    );
  });

  ctx.logger.info(`netchat: ready (shared root ${SHARED_ROOT})`);
}
