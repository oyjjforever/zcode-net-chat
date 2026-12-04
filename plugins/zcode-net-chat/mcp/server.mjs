import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRuntime } from "../core/client.mjs";
import * as C from "../core/consts.mjs";
import { ensureSharedRecords } from "../core/datadir.mjs";
import { errorResult, toolDefinitions } from "../core/ops.mjs";
import { FileLogger, describeError, isPlainObject } from "../core/util.mjs";

const SERVER_NAME = "net-chat";
const SURFACE_ID = "net-chat";
const PANEL_URI = `ui://${SURFACE_ID}/panel.html`;
const HTML_MIME = "text/html;profile=mcp-app";
const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];
const MCP_POLL_MS = 12_000;
const INSTRUCTIONS = [
  "NetChat 把需求转交给局域网内其他装了本插件的 ZCode（通常是同事的机器）。对方在任务线程里提的问题（带选项），要么由发任务的会话自己选（自动回答），要么等用户选——可以提醒到用户绑定过的飞书，他在飞书里回复那条提醒即作答，面板里选也行。发出去的任务完成或失败时，也会给他的飞书发一条 100 字内的简短通知。",
  "发送任务、消息或会话记录之前，先把目标和内容念给用户确认；分享会话等于把对话发到另一台机器。把一个飞书用户绑定到本机是对外授权的操作：用他念给你的绑定码，并先把人念给用户确认。",
].join("\n");

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const methodNotFound = (method) => Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
const invalidParams = (message) => Object.assign(new Error(message), { code: -32602 });

function toMcpTool(tool) {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: tool.annotations,
    _meta: { ui: { visibility: tool.visibility } },
  };
}

function metaFromParams(params) {
  const meta = isPlainObject(params._meta) ? params._meta : {};
  const nested = isPlainObject(meta["com.zcode/request-context"]) ? meta["com.zcode/request-context"] : {};
  const sessionId = meta.session_id ?? meta.root_session_id ?? nested.session_id ?? nested.root_session_id;
  const workspacePath = meta.workspace_path ?? nested.workspace_path;
  return {
    sessionId: typeof sessionId === "string" ? sessionId : "",
    workspacePath: typeof workspacePath === "string" ? workspacePath : "",
  };
}

/**
 * Minimal MCP server over stdio (JSON-RPC 2.0, one message per line) written against the
 * 2025-era protocol, so the plugin needs no bundled SDK. ZCode's client first probes with
 * `server/discover`; answering that with "method not found" tells it to use this handshake.
 */
class StdioMcpServer {
  constructor({ runtime, logger, panelHtml }) {
    this.runtime = runtime;
    this.logger = logger;
    this.panelHtml = panelHtml;
    this.inflight = new Map();
    this.lines = null;
    this.closed = false;
  }

  start() {
    this.lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    this.lines.on("line", (line) => this.onLine(line));
  }

  stop() {
    this.closed = true;
    for (const controller of this.inflight.values()) controller.abort();
    this.inflight.clear();
    this.lines?.close();
  }

  write(message) {
    if (this.closed) return;
    try {
      process.stdout.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      this.logger.warn(`stdout: ${describeError(error)}`);
    }
  }

  error(id, code, message, data) {
    this.write({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } });
  }

  onLine(line) {
    const text = line.trim();
    if (!text) return;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      this.error(null, -32700, "Parse error");
      return;
    }
    this.dispatch(message).catch((error) => this.logger.warn(`dispatch: ${describeError(error)}`));
  }

  async dispatch(message) {
    if (Array.isArray(message)) {
      for (const entry of message) await this.dispatch(entry);
      return;
    }
    if (!isPlainObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      if (message?.id !== undefined) this.error(message.id ?? null, -32600, "Invalid Request");
      return;
    }
    if (message.id === undefined || message.id === null) return this.onNotification(message);
    try {
      const result = await this.onRequest(message);
      this.write({ jsonrpc: "2.0", id: message.id, result });
    } catch (error) {
      const code = Number.isInteger(error?.code) && error.code <= -32000 && error.code >= -32700 ? error.code : -32603;
      this.error(message.id, code, describeError(error), errorResult(error).structuredContent);
    }
  }

  onNotification(message) {
    if (message.method === "notifications/cancelled") {
      const target = isPlainObject(message.params) ? message.params.requestId : undefined;
      const controller = this.inflight.get(target);
      if (controller) controller.abort();
    }
  }

  async onRequest(message) {
    const params = isPlainObject(message.params) ? message.params : {};
    switch (message.method) {
      case "initialize": {
        const requested = params.protocolVersion;
        return {
          protocolVersion: LEGACY_VERSIONS.includes(requested) ? requested : LEGACY_VERSIONS[0],
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: SERVER_NAME, version: C.VERSION },
          instructions: INSTRUCTIONS,
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return { tools: toolDefinitions().map(toMcpTool) };
      case "tools/call": {
        if (typeof params.name !== "string" || !params.name) throw invalidParams("tools/call requires params.name");
        const controller = new AbortController();
        this.inflight.set(message.id, controller);
        try {
          const args = isPlainObject(params.arguments) ? params.arguments : {};
          return await this.runtime.call(params.name, args, metaFromParams(params), { signal: controller.signal, pollMs: MCP_POLL_MS });
        } catch (error) {
          return errorResult(error);
        } finally {
          this.inflight.delete(message.id);
        }
      }
      case "resources/list":
        return { resources: [{ uri: PANEL_URI, name: SURFACE_ID, mimeType: HTML_MIME }] };
      case "resources/templates/list":
        return { resourceTemplates: [] };
      case "resources/read": {
        if (params.uri !== PANEL_URI) throw invalidParams(`Unknown resource: ${String(params.uri)}`);
        return { contents: [{ uri: PANEL_URI, mimeType: HTML_MIME, text: this.panelHtml }] };
      }
      case "resources/subscribe":
      case "resources/unsubscribe":
        return {};
      default:
        throw methodNotFound(message.method);
    }
  }
}

/** Entry point the ZCode plugin host calls after importing this module. */
export async function main() {
  // One directory for the records, whoever runs the service (see core/datadir.mjs). The data
  // directory the host hands in is not used for them: it differs per host, and that is what
  // made a second host show an empty history. The log goes beside the records.
  const { dir: dataDir, migratedFrom } = ensureSharedRecords();
  const logger = new FileLogger(join(dataDir, "netchat.log"));
  if (migratedFrom) logger.info(`records copied from ${migratedFrom}`);
  const runtime = await createRuntime({ role: "mcp", dataDir, logger, host: { label: "mcp" } });
  // The handshake must not wait for the LAN service: the first tool call acquires it.
  void runtime.ensure().catch((error) => logger.warn(`start: ${describeError(error)}`));

  let panelHtml = "";
  try {
    panelHtml = readFileSync(join(PLUGIN_ROOT, "ui", "panel.html"), "utf8");
  } catch (error) {
    logger.error(`panel: ${describeError(error)}`);
  }

  const server = new StdioMcpServer({ runtime, logger, panelHtml });
  let closing = null;
  // stdin closing is how the host retires an MCP server; release the LAN service right away
  // so another instance can take over instead of waiting for a probe to time out.
  const shutdown = () => {
    closing ??= (async () => {
      server.stop();
      await runtime.stop().catch(() => {});
    })();
    return closing;
  };
  process.stdin.once("end", shutdown);
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  server.start();
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
