import { existsSync, readFileSync, unlinkSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import * as C from "./consts.mjs";
import { serveHost } from "./hostbridge.mjs";
import { NetChat } from "./netchat.mjs";
import { createOps, errorResult, toolDefinitions } from "./ops.mjs";
import { NetChatError, describeError, fetchJson, writeJsonAtomic } from "./util.mjs";

/**
 * Wherever the service is, the other processes on this machine find it through a file in the
 * temp directory: both the extension host and the MCP servers can locate it without assuming
 * they were handed the same data directory.
 */
export function rendezvousPath() {
  const who = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  // Tests keep their own rendezvous file, so they cannot displace a real installation's service.
  return join(os.tmpdir(), `zcode-net-chat-${who}${C.TEST_MODE ? "-test" : ""}`, "service.json");
}

export function readRendezvous() {
  try {
    const info = JSON.parse(readFileSync(rendezvousPath(), "utf8"));
    return Number.isInteger(info?.port) && typeof info.token === "string" ? info : null;
  } catch {
    return null;
  }
}

export async function probeService(timeoutMs = 1500) {
  const info = readRendezvous();
  if (!info) return null;
  const outcome = await fetchJson(`http://127.0.0.1:${info.port}/__local/health`, {
    headers: { authorization: `Bearer ${info.token}` },
    timeoutMs,
    retries: 1,
  }).catch(() => null);
  return outcome?.ok && outcome.data?.ok === true ? { ...outcome.data, token: info.token } : null;
}

export function removeRendezvous() {
  try {
    const info = readRendezvous();
    if (info?.pid === process.pid && existsSync(rendezvousPath())) unlinkSync(rendezvousPath());
  } catch {
    // A stale file is harmless: the next probe fails and it gets overwritten.
  }
}

async function requestTakeover(target) {
  const outcome = await fetchJson(`http://127.0.0.1:${target.port}/__local/takeover`, {
    method: "POST",
    body: JSON.stringify({ role: "extension" }),
    headers: { authorization: `Bearer ${target.token}` },
    timeoutMs: 3000,
    retries: 1,
  }).catch(() => null);
  if (!outcome?.ok) {
    throw new NetChatError("takeover_refused", `当前的服务进程拒绝了接管${outcome ? `（${outcome.status}）` : ""}`);
  }
}

  async function isAlive(target) {
    const outcome = await fetchJson(`http://127.0.0.1:${target.port}/__local/health`, {
      headers: { authorization: `Bearer ${target.token}` },
      timeoutMs: 1200,
      retries: 1,
    }).catch(() => null);
    return outcome?.ok === true;
  }

  /** Asks an MCP server's service to step aside; false when that did not take. */
  async function askTakeover(target) {
    try {
      await requestTakeover(target);
      return true;
    } catch (error) {
      logger.warn(`takeover from pid ${target.pid}: ${describeError(error)}`);
      return false;
    }
  }

/** A raw `bind EADDRINUSE 0.0.0.0:47921` helps nobody reading the panel; say what it means. */
function describeBindFailure(error) {
  const port = String(error?.port ?? "");
  const what = port === String(C.UDP_PORT) ? `局域网发现端口 UDP ${C.UDP_PORT}` : `NetChat 的网络端口 ${port || "（未知）"}`;
  if (error?.code === "EADDRINUSE") {
    return new NetChatError("port_in_use", `${what} 已被其他程序占用，本机暂时无法加入局域网。换一个网络或关闭占用该端口的程序后，重启 ZCode 即可。`);
  }
  if (error?.code === "EACCES" || error?.code === "EPERM") {
    return new NetChatError("port_denied", `${what} 被系统保留或无权监听（${error.code}），本机暂时无法加入局域网。`);
  }
  return error;
}

/**
 * Owns the LAN service or borrows the one another process already owns.
 *
 * The extension host is the preferred owner because it is a single long-lived process with
 * access to sessions. MCP servers are per-session, so they only step in when no extension is
 * running, and hand the service back when the extension asks.
 */
export async function createRuntime({ role, dataDir, logger, host = {} }) {
  let owner = null;
  let remote = null;
  let acquiring = null;
  let stopped = false;
  // Who this process's host is, for the service to use when a call names no host. An MCP server
  // has no host of its own: it is started by one (ZCode's extension or dsh's plugin), which is
  // the host its calls are for — dsh passes its label in NETCHAT_HOST_LABEL, ZCode's is the
  // default. Only a process with a real host speaks in its own name.
  const hostLabel = role === "mcp" ? process.env.NETCHAT_HOST_LABEL || "extension" : host.label || "extension";
  let bridge = null;

  /** Opens this process's host to the service when another process owns it (see hostbridge.mjs). */
  async function openBridge() {
    if (bridge || stopped) return bridge;
    if (typeof host.listProjects !== "function" && typeof host.createSession !== "function") return null;
    bridge = await serveHost({ host, label: hostLabel, dataDir, logger });
    return bridge;
  }

  async function startOwner({ takeover = false } = {}) {
    let displaced = null;
    // Whether this process asks `service` to step aside instead of borrowing it.
    const takesOver = (service) => takeover && service.owner === "mcp" && role === "extension";
    const existing = await probeService();
    if (existing) {
      if (!takesOver(existing)) {
        remote = existing;
        return false;
      }
      await requestTakeover(existing);
      displaced = existing.pid;
    }
    const netChat = new NetChat({ dir: dataDir, logger, host });
    netChat.ops = createOps(netChat);
    // The fixed UDP port allows exactly one owner. A displaced process releases its sockets a
    // moment after acknowledging, so keep trying; if some other process wins the race fairly,
    // borrow its service instead.
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        await netChat.start();
        break;
      } catch (error) {
        await netChat.stop().catch(() => {});
        if (error?.code !== "EADDRINUSE" || Date.now() > deadline) throw describeBindFailure(error);
        const winner = await probeService(800);
        if (winner && winner.pid !== displaced) {
          // Another process got there first, before this one's own probe saw it — which is how
          // an extension host meets an MCP server when both start at once (a plugin update
          // restarts the first and relaunches the second). That one is asked to step aside as it
          // would have been above: the extension used to borrow it here instead, and went on
          // borrowing it for as long as that server lived. The Feishu bridge belongs to whoever
          // owns the service, so its cards were made by a process with no host behind it — no
          // project in the dropdown, no session to start (seen 2026-12-18). Asked and not given
          // way (it went away in between): borrowed after all.
          if (!takesOver(winner) || !(await askTakeover(winner))) {
            remote = winner;
            logger.warn(`service is owned by another process (pid ${winner.pid}); acting as a client`);
            return false;
          }
          displaced = winner.pid;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    owner = netChat;
    netChat.onTakeover = () => void release("takeover");
    await writeJsonAtomic(rendezvousPath(), {
      port: netChat.port,
      token: netChat.token,
      owner: role,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    }).catch(() => {});
    logger.info(`service owned by ${role} (pid ${process.pid}, http ${netChat.port})`);
    return true;
  }

  async function release(reason) {
    const netChat = owner;
    owner = null;
    remote = null;
    if (!netChat) return;
    removeRendezvous();
    await netChat.stop().catch((error) => logger.warn(`stop: ${describeError(error)}`));
    logger.info(`service released (${reason})`);
  }

  /** Makes sure a service exists and this runtime can reach it. Resolves to true when this process owns it. */
  async function ensure() {
    if (stopped) throw new NetChatError("stopped", "NetChat 服务已停止");
    if (owner) return true;
    if (!acquiring) {
      acquiring = (async () => {
        if (remote && (await isAlive(remote))) return false;
        remote = null;
        return startOwner({ takeover: role === "extension" });
      })().finally(() => {
        acquiring = null;
      });
    }
    return acquiring;
  }

  async function localCall(target, name, args, meta, timeoutMs) {
    let outcome;
    try {
      // Deliberately not retried: the operation may already have run when the connection drops.
      outcome = await fetchJson(`http://127.0.0.1:${target.port}/__local/call`, {
        method: "POST",
        body: JSON.stringify({ op: name, args, meta }),
        headers: { authorization: `Bearer ${target.token}` },
        timeoutMs,
      });
    } catch (error) {
      // Forget the service so the next call elects a new owner.
      remote = null;
      if (error instanceof NetChatError) throw error;
      throw new NetChatError("service_unavailable", `NetChat 服务暂不可用：${describeError(error)}`);
    }
    const data = outcome.data;
    if (!outcome.ok || data?.ok !== true) {
      if (outcome.status === 401) remote = null;
      if (data?.error?.code && data.error.message) {
        const { code, message, ...extra } = data.error;
        throw new NetChatError(code, message, extra);
      }
      throw new NetChatError("local_call_failed", `本地 NetChat 服务返回 ${outcome.status}`);
    }
    return data.result;
  }

  /**
   * The meta a call goes out with: the caller's own, plus this process's host label where none is
   * named — but only when the call travels to another process. A call the owner handles itself
   * carries no label: the service then uses its own host, which is the right one for a caller
   * that did not say otherwise.
   */
  const withHost = (meta, local) => {
    if (local) return meta;
    return { ...meta, hostLabel: typeof meta.hostLabel === "string" && meta.hostLabel ? meta.hostLabel : hostLabel };
  };

  async function call(name, args = {}, meta = {}, options = {}) {
    await ensure();
    // Another process may own the service; it reaches this process's host through the bridge.
    if (!owner) await openBridge();
    const callMeta = withHost(meta, Boolean(owner));
    try {
      return owner
        ? await owner.ops.call(name, args, callMeta, options)
        : await localCall(remote, name, args, callMeta, options.timeoutMs ?? C.LOCAL_TIMEOUT_MS);
    } catch (error) {
      // A client that lost its service re-elects once before giving up.
      if (error.code !== "service_unavailable" || stopped) throw error;
      remote = null;
      await ensure();
      const retryMeta = withHost(meta, Boolean(owner));
      return owner
        ? await owner.ops.call(name, args, retryMeta, options)
        : await localCall(remote, name, args, retryMeta, options.timeoutMs ?? C.LOCAL_TIMEOUT_MS);
    }
  }

  return {
    role,
    call,
    ensure,
    /** Opens this process's host to the service now, so another process's owner can reach it
     *  before this one makes a call (an MCP server started by this host may call first). */
    expose: openBridge,
    get owner() {
      return owner;
    },
    get mode() {
      return owner ? "owner" : remote ? "client" : "none";
    },
    get serviceOwner() {
      return owner ? role : (remote?.owner ?? null);
    },
    /** Tools for the extension view: same operations, routed like any other caller. */
    viewTools() {
      const table = toolDefinitions().filter((tool) => tool.visibility.includes("app"));
      return Object.fromEntries(
        table.map((tool) => [
          tool.name,
          {
            description: tool.description,
            inputSchema: tool.inputSchema,
            run: async (args, view) => {
              try {
                return await call(tool.name, args ?? {}, metaFromView(view));
              } catch (error) {
                return errorResult(error);
              }
            },
          },
        ]),
      );
    },
    async stop() {
      stopped = true;
      // A start may still be under way (the panel's first call acquires the service, and the
      // plugin can be stopped before that finishes). Setting `stopped` does not undo it: the
      // start would complete afterwards and leave a service running that nobody owns. So wait
      // for it, then release what it started.
      if (acquiring) await acquiring.catch(() => {});
      await release("stop");
      // The bridge goes with the process: its address file names this pid and is removed with it.
      await bridge?.close();
      bridge = null;
    },
    get hostLabel() {
      return hostLabel;
    },
  };
}

function metaFromView(view) {
  const session = view?.scope?.kind === "session" ? view.scope : null;
  // fromView: the call came from a panel scoped to a session. Opening another session switches
  // the window away from that one, which closes the panel and cuts the call short (see
  // NetChat.executeDeferred). A panel opened on the app as a whole has no session to switch from.
  return { sessionId: session?.sessionId ?? "", workspacePath: session?.workspace?.workspacePath ?? "", ...(session ? { fromView: true } : {}) };
}
