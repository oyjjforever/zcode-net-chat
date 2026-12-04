// Host capabilities over the loopback, so the one LAN service can act for either host.
//
// The ZCode plugin and the DeepSeek Harness plugin share one LAN service on a machine: whichever
// starts first owns it, and the other's panel borrows it. But "list my projects" and "open a
// session" are things only a host can do for itself — the owner's host would answer with the
// owner's projects and start sessions in the owner. So every process that has a host opens a
// small loopback endpoint exposing that host, and publishes its address under its label in the
// records directory. A call carries the caller's label; the service then uses that host —
// through this bridge when it is another process's — for everything bound to the task.
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

import { fetchJson } from "./util.mjs";

/** The host methods the service uses; the bridge refuses anything else. */
export const BRIDGED_METHODS = ["listProjects", "listModels", "listSessions", "createSession", "renameSession", "openSession", "sendToSession", "readSession", "sessionInfo", "visibleSessions"];

const newToken = () => Array.from({ length: 32 }, () => Math.floor(Math.random() * 256).toString(16).padStart(2, "0")).join("");

/**
 * Serves a host on the loopback. `dataDir` is where the address is published, under
 * `hosts/<label>.json`, so another process can find it by label alone — a task remembers the
 * label, not the port, which changes with every restart.
 */
export async function serveHost({ host, label, dataDir, logger = console }) {
  const token = newToken();
  const server = createServer((req, res) => {
    void (async () => {
      const reply = (status, body) => {
        res.writeHead(status, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify(body));
      };
      if (req.method !== "POST" || req.headers.authorization !== `Bearer ${token}`) return reply(403, { ok: false });
      const method = decodeURIComponent((req.url ?? "").replace(/^\/__host\//, ""));
      if (!BRIDGED_METHODS.includes(method) || typeof host[method] !== "function") return reply(404, { ok: false, error: `not bridged: ${method}` });
      let raw = "";
      for await (const chunk of req) raw += chunk;
      if (raw.length > 8 * 1024 * 1024) return reply(413, { ok: false });
      try {
        const { args } = raw ? JSON.parse(raw) : {};
        const result = await host[method](...(Array.isArray(args) ? args : []));
        return reply(200, { ok: true, result });
      } catch (error) {
        // The error's code and extras travel too: callers turn them into NetChat errors as before.
        const { code, message, ...extra } = error ?? {};
        return reply(200, { ok: false, error: { code: code ?? "host_error", message: message ?? String(error), ...extra } });
      }
    })().catch((error) => logger.warn?.(`host bridge: ${error?.message ?? error}`));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  const dir = join(dataDir, "hosts");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${label}.json`);
  // What this host actually has, so a borrower's capabilities for it are true (a host without
  // `listModels` must not show as offering a model picker, see capabilitiesOf in netchat.mjs).
  writeFileSync(file, JSON.stringify({ port, token, label, pid: process.pid, methods: BRIDGED_METHODS.filter((method) => typeof host[method] === "function") }));
  const close = () => new Promise((resolve) => {
    server.close(() => resolve());
    try {
      // Only the file this process wrote is removed; a restarted process may have replaced it.
      if (JSON.parse(readFileSync(file, "utf8")).pid === process.pid) unlinkSync(file);
    } catch {
      // Already gone.
    }
  });
  return { label, port, token, close };
}

/**
 * A host reached through another process's bridge, with the same methods as a local one. Only
 * the methods the other host said it has are put on (its address file lists them); one it lacks
 * is absent here too, which is how the service tells what that host can do.
 */
export function bridgedHost({ label, port, token, methods }) {
  const call = (method) => async (...args) => {
    const outcome = await fetchJson(`http://127.0.0.1:${port}/__host/${method}`, {
      method: "POST",
      body: JSON.stringify({ args }),
      headers: { authorization: `Bearer ${token}` },
      timeoutMs: 120_000,
    }).catch((error) => {
      throw Object.assign(new Error(`host "${label}" is not reachable: ${error?.message ?? error}`), { code: "host_unreachable" });
    });
    const data = outcome.data;
    if (!data?.ok) {
      // The served end refuses a method it does not carry with a plain string (`not bridged: x`).
      const error = typeof data?.error === "string" ? { message: data.error } : (data?.error ?? {});
      const { code, message, ...extra } = error;
      throw Object.assign(new Error(message ?? `host "${label}" failed`), { code: code ?? "host_error", ...extra });
    }
    return data.result;
  };
  const offered = Array.isArray(methods) ? BRIDGED_METHODS.filter((method) => methods.includes(method)) : BRIDGED_METHODS;
  return { label, bridged: true, ...Object.fromEntries(offered.map((method) => [method, call(method)])) };
}

/**
 * The host named by a label: this process's own when it is, otherwise its bridge found by label.
 * Returns null for a label that is not around any more, so the caller can say so.
 */
export function hostByLabel(label, { dataDir, ownLabel, ownHost }) {
  if (!label) return ownHost;
  if (label === ownLabel) return ownHost;
  try {
    const info = JSON.parse(readFileSync(join(dataDir, "hosts", `${label}.json`), "utf8"));
    return Number.isInteger(info.port) && typeof info.token === "string" ? bridgedHost(info) : null;
  } catch {
    return null;
  }
}
