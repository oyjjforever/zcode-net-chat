import { existsSync, readFileSync, unlinkSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import * as C from "./consts.mjs";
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

  async function startOwner({ takeover = false } = {}) {
    let displaced = null;
    const existing = await probeService();
    if (existing) {
      if (!(takeover && existing.owner === "mcp" && role === "extension")) {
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
          remote = winner;
          logger.warn(`service is owned by another process (pid ${winner.pid}); acting as a client`);
          return false;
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

  async function call(name, args = {}, meta = {}, options = {}) {
    await ensure();
    try {
      return owner
        ? await owner.ops.call(name, args, meta, options)
        : await localCall(remote, name, args, meta, options.timeoutMs ?? C.LOCAL_TIMEOUT_MS);
    } catch (error) {
      // A client that lost its service re-elects once before giving up.
      if (error.code !== "service_unavailable" || stopped) throw error;
      remote = null;
      await ensure();
      return owner
        ? owner.ops.call(name, args, meta, options)
        : localCall(remote, name, args, meta, options.timeoutMs ?? C.LOCAL_TIMEOUT_MS);
    }
  }

  return {
    role,
    call,
    ensure,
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
    },
  };
}

function metaFromView(view) {
  const session = view?.scope?.kind === "session" ? view.scope : null;
  return { sessionId: session?.sessionId ?? "", workspacePath: session?.workspace?.workspacePath ?? "" };
}
