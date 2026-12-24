// The host bridge: MCP Apps JSON-RPC over postMessage to the parent window. The panel has no
// network of its own (connect-src 'none'); every tool call goes to the host, which forwards it
// to the NetChat service.
//
// Also the one notification the other direction: the dsh shell sends `netchat/openTask` when a
// task is picked in the board above the panel. Whoever wants it registers a listener.

const pending = new Map();
let nextId = 1;
const send = (message) => window.parent.postMessage(message, "*");

/** Called with the taskId of a `netchat/openTask` notification from the host. */
let onOpenTask = null;
export const setOpenTaskHandler = (handler) => { onOpenTask = handler; };

window.addEventListener("message", (event) => {
  if (event.source !== window.parent) return;
  const message = event.data;
  if (!message || message.jsonrpc !== "2.0") return;
  if (message.method && message.id !== undefined) {
    // A host -> app request. We implement nothing beyond the acknowledgements below.
    const known = message.method === "ping" || message.method === "ui/message";
    send({ jsonrpc: "2.0", id: message.id, ...(known ? { result: {} } : { error: { code: -32601, message: `Unsupported method: ${message.method}` } }) });
    return;
  }
  if (message.method) {
    if (message.method === "netchat/openTask" && typeof message.params?.taskId === "string") onOpenTask?.(message.params.taskId);
    return;
  }
  const entry = pending.get(message.id);
  if (!entry) return;
  pending.delete(message.id);
  clearTimeout(entry.timer);
  if (message.error) entry.reject(Object.assign(new Error(message.error.message ?? "Host error"), { code: "host_error" }));
  else entry.resolve(message.result);
});

export const bridge = {
  request(method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Object.assign(new Error("timeout"), { code: "timeout" }));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      send({ jsonrpc: "2.0", id, method, params });
    });
  },
  notify(method, params) {
    send({ jsonrpc: "2.0", method, ...(params ? { params } : {}) });
  },
};

export const CALL_TIMEOUT_MS = 90_000;
export const POLL_TIMEOUT_MS = 60_000;

/** Runs one of the plugin's tools on the host side; throws an Error carrying the tool's error code. */
export async function call(name, args = {}, timeoutMs = CALL_TIMEOUT_MS) {
  const result = await bridge.request("tools/call", { name, arguments: args }, timeoutMs);
  if (result?.isError) {
    const info = result.structuredContent?.error;
    const text = (result.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\n");
    throw Object.assign(new Error(info?.message ?? text ?? "error"), { code: info?.code ?? "error", extra: info });
  }
  return result?.structuredContent ?? {};
}
