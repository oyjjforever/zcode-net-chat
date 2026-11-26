// Serves the real panel next to a real NetChat service so it can be exercised in a browser.
// The parent page stands in for the ZCode host: it answers the MCP Apps handshake and forwards
// tools/call to the service, exactly as the extension view host does.
// A second real NetChat instance plays "Lin Da", a teammate on the LAN, so the whole round trip
// (send -> delivered -> peer starts -> receipts flow back) can be driven from the side panel.
// usage: node tests/harness/server.mjs [port]
import { readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createOps } from "../../plugins/zcode-net-chat/core/ops.mjs";
import { NetChat } from "../../plugins/zcode-net-chat/core/netchat.mjs";

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "plugins", "zcode-net-chat");
const PORT = Number(process.argv[2]) || 47999;
/** One fixed directory per role, wiped on start, however often the harness is run or killed. */
const dataDir = (role) => {
  const dir = join(tmpdir(), "netchat-harness", role);
  rmSync(dir, { recursive: true, force: true });
  return dir;
};
const logger = { info: (m) => console.log(m), warn: (m) => console.warn(m), error: (m) => console.error(m) };
const quiet = { info() {}, warn: (m) => console.warn(m), error: (m) => console.error(m) };

const project = (projectId, title) => ({ project: { kind: "app", projectId, sourceServerId: "local" }, title });

async function makePeer() {
  const chat = new NetChat({
    dir: dataDir("lin"),
    logger: quiet,
    host: {
      label: "extension",
      listProjects: async () => ({ projects: [project("p-mobile", "shop-mobile")] }),
      readSession: async (sessionId) => ({ messages: [], nextCursor: null, session: { kind: "app", workspacePath: "W:\\mobile", sourceServerId: "local", sessionId } }),
      sessionInfo: async () => ({ title: "" }),
      visibleSessions: async () => [],
      createSession: async ({ prompt, title }) => {
        console.log(`[Lin Da] created session "${title}"\n${prompt.split("\n").map((line) => `    ${line}`).join("\n")}`);
        return { creation: "created", session: { kind: "app", workspacePath: "W:\\mobile", sourceServerId: "local", sessionId: "sess_lin_started1" } };
      },
      renameSession: async () => ({}),
      openSession: async () => ({ status: "opened" }),
      notify: async (note) => (console.log(`[Lin Da] notification: ${note.title} / ${note.body}`), { shown: true }),
      requestGrants: async () => ({ granted: [] }),
    },
  });
  chat.ops = createOps(chat);
  // Two services cannot share the fixed discovery port on one machine: skip UDP, inject discovery.
  await chat.init();
  await chat.listenTcp();
  await chat.updateIdentity({ name: "Lin Da", role: "前端" });
  await chat.updateSettings({ defaultProject: "p-mobile" });
  return chat;
}

const chat = new NetChat({
  dir: dataDir("me"),
  logger,
  host: {
    label: "extension",
    listProjects: async () => ({ projects: [project("p-shop-web", "shop-web"), project("p-shop-api", "shop-api")] }),
    readSession: async (sessionId, { cursor }) => {
      const pages = [
        { messages: [
          { id: "m1", role: "user", text: "登录成功后偶尔会跳回登录页，帮我排查一下。" },
          { id: "m2", role: "assistant", text: "我先看一下登录态是怎么存的，以及路由守卫的判断条件。" },
          { id: "m3", role: "tool", text: "(tool output skipped)" },
          { id: "m4", role: "assistant", text: "原因找到了：/api/me 偶发 401，前端守卫收到 401 就清空 token 并跳回登录页。后端网关在实例重启的几秒内会返回 401。\n\n建议后端在网关就绪前返回 503 并让客户端重试，前端这边我先把守卫改成仅对“明确的 401 响应体”做登出。" },
        ], nextCursor: cursor ? null : "m4" },
        { messages: [{ id: "m5", role: "user", text: "好，那后端这部分你发给网关的同事吧。" }], nextCursor: null },
      ];
      return { ...pages[cursor ? 1 : 0], session: { kind: "app", workspacePath: "W:\\repo\\shop-web", sourceServerId: "local", sessionId } };
    },
    sessionInfo: async () => ({ title: "排查登录后跳回登录页", workspacePath: "W:\\repo\\shop-web" }),
    visibleSessions: async () => [{ sessionId: "sess_demo0000001", workspace: { workspacePath: "W:\\repo\\shop-web" }, isDraft: false, focused: true }],
    createSession: async ({ prompt, title }) => {
      console.log(`[me] created session "${title}"\n${prompt.split("\n").map((line) => `    ${line}`).join("\n")}`);
      return { creation: "created", session: { kind: "app", workspacePath: "W:\\repo\\shop-api", sourceServerId: "local", sessionId: "sess_started0001" } };
    },
    renameSession: async (sessionId, title) => ({ sessionId, title }),
    openSession: async (sessionId) => (console.log(`[me] openSession ${sessionId}`), { status: "opened" }),
    notify: async (note) => (console.log(`[me] notification: ${note.title} / ${note.body}`), { shown: true }),
    requestGrants: async () => ({ granted: ["sessions.read", "sessions.write", "notifications"] }),
  },
});
chat.ops = createOps(chat);
await chat.start();
await chat.updateIdentity({ name: "oyjj@DESKTOP-WORK01", role: "后端" });

const lin = await makePeer();
/** Feeds each service the other's announcement, as the discovery socket would have. */
const inject = (target, source, address) => target.onDatagram(Buffer.from(JSON.stringify(source.hello())), { address });
const keepLinked = () => {
  // Both services live on this machine, so the address each learns must be reachable: loopback.
  inject(chat, lin, "127.0.0.1");
  inject(lin, chat, "127.0.0.1");
};
keepLinked();
// Keep both sides "online" past the 20 s expiry, without touching the real discovery socket.
setInterval(keepLinked, 5000).unref();

for (const [id, name, role] of [["nc_harnesspeer02", "Zhang San", "后端"], ["nc_harnesspeer03", "Wang Wu", "测试"]]) {
  chat.onDatagram(Buffer.from(JSON.stringify({ v: 1, k: "hello", id, name, role, port: chat.port, tag: null, ver: "0.1.0" })), { address: "10.0.0.23" });
  chat.peers.get(id).lastSeen = 0;
}

const base = { threadId: null, receivedAt: new Date().toISOString(), readAt: null, sessionTitle: null, project: null, executedAt: null, finishedAt: null, result: null, replies: [], error: null };
chat.inbox.push(
  { ...base, id: "msg_inboxtask0002", kind: "task", from: { id: "nc_harnesspeer02", name: "Zhang San", role: "后端" }, trusted: true, status: "running", sessionId: "sess_running0001", sessionTitle: "[NetChat] 补充订单导出的单元测试", executedAt: new Date().toISOString(), ts: new Date(Date.now() - 40 * 60_000).toISOString(),
    payload: { title: "补充订单导出的单元测试", body: "orders/export 目录下缺少边界用例。", priority: "normal" } },
);
chat.outbox.push(
  { id: "msg_outboxmsg0001", kind: "message", threadId: null, to: { id: "nc_harnesspeer03", name: "Wang Wu", role: "测试", host: "10.0.0.23" }, ts: new Date(Date.now() - 3 * 60_000).toISOString(), status: "failed", error: "Could not reach Wang Wu at 10.0.0.23: fetch failed", deliveredAt: null, sessionId: null, sessionTitle: null,
    payload: { text: "回归一下登录流程～" }, replies: [], receipts: [] },
);

// Real deliveries from Lin Da, so the inbox shows what a teammate's task looks like.
await lin.send(
  "task",
  chat.identity.id,
  {
    title: "补一个订单导出的空数据用例",
    body: "导出空订单时接口返回 500，麻烦在 shop-api 里补上空列表的处理并加一个用例。\n\n验收：空订单导出返回 200 与仅含表头的 CSV。",
    workspaceHint: "W:\\repo\\shop-api",
    priority: "normal",
  },
);
await lin.send("session_share", chat.identity.id, {
  session: {
    title: "排查登录后跳回登录页",
    workspacePath: "W:\\shop-web",
    truncated: false,
    messages: [
      { role: "user", text: "登录成功后偶尔会跳回登录页，帮我排查一下。" },
      { role: "assistant", text: "/api/me 在网关实例重启的几秒内偶发 401，守卫收到 401 就清空 token。" },
      { role: "user", text: "那后端这部分你来跟进吧。" },
    ],
  },
  note: "排查结论给你，网关那边麻烦你跟进一下。",
});

const page = `<!doctype html>
<html><head><meta charset="utf-8"><title>NetChat harness</title>
<style>html,body{margin:0;height:100%;background:#2b2b30;color:#ddd;font:12px system-ui}#wrap{display:flex;height:100%}iframe{display:block;border:0;background:#fff}#side{padding:12px;width:420px;overflow:auto}#side button{margin:2px 0}textarea{width:100%;height:44px}pre{white-space:pre-wrap}</style></head>
<body><div id="wrap"><iframe id="frame" title="panel" src="/panel.html" style="width:${process.env.PANEL_WIDTH ?? 520}px;height:100%"></iframe>
<div id="side"><b>NetChat panel harness</b>
<p>The frame is the real panel under the plugin sandbox CSP. This page plays the ZCode host.</p>
<p><b>Act as Lin Da</b> (a second real NetChat service) on the newest task or share in Lin Da's inbox:</p>
<textarea id="text" placeholder="reply text / result note"></textarea>
<button data-act="execute">开始执行</button>
<button data-act="accept">接手</button>
<button data-act="decline">拒绝</button>
<button data-act="reply">回复</button>
<button data-act="done">完成</button>
<button data-act="failed">失败</button>
<pre id="peer"></pre>
<hr><pre id="log" style="white-space:pre-wrap"></pre></div></div>
<script>
const frame = document.getElementById("frame"); const log = document.getElementById("log"); const peerBox = document.getElementById("peer");
const note = (line) => { log.textContent += line + "\\n"; };
window.addEventListener("message", async (event) => {
  if (event.source !== frame.contentWindow) return;
  const msg = event.data; if (!msg || msg.jsonrpc !== "2.0") return;
  const reply = (body) => frame.contentWindow.postMessage(body, "*");
  if (msg.id === undefined || msg.id === null || !msg.method) return;
  if (msg.method === "ui/initialize") {
    note("ui/initialize");
    return reply({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2026-01-26", hostInfo: { name: "harness", version: "0" }, hostCapabilities: {}, hostContext: { theme: "light", locale: "zh-CN", displayMode: "fullscreen", platform: "desktop", styles: {} } } });
  }
  if (msg.method === "tools/call") {
    note(new Date().toLocaleTimeString() + " call " + msg.params.name);
    // Same-origin on purpose: the service itself sends no CORS headers, as in production.
    try {
      const res = await fetch("/call", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ op: msg.params.name, args: msg.params.arguments }) });
      const data = await res.json();
      return reply({ jsonrpc: "2.0", id: msg.id, result: data.ok ? data.result : { isError: true, content: [{ type: "text", text: "[" + data.error.code + "] " + data.error.message }], structuredContent: { error: data.error } } });
    } catch (error) { return reply({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(error) } }); }
  }
  reply({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unsupported: " + msg.method } });
});
const refreshPeer = async () => { const res = await fetch("/peer"); peerBox.textContent = JSON.stringify(await res.json(), null, 1); };
for (const button of document.querySelectorAll("#side button")) button.onclick = async () => {
  const res = await fetch("/peer", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: button.dataset.act, text: document.getElementById("text").value }) });
  peerBox.textContent = JSON.stringify(await res.json(), null, 1);
};
refreshPeer(); setInterval(refreshPeer, 2000);
</script></body></html>`;

// Mirrors buildPluginSandboxCsp of the ZCode host for a plugin UI without extra relaxations.
const CSP = "default-src 'none'; script-src 'self' 'unsafe-inline' blob: data:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; frame-src 'none'; base-uri 'self'; worker-src 'self' blob:; object-src 'none'; form-action 'none'";

const json = (res, status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
const readBody = (req) => new Promise((resolve) => { let raw = ""; req.on("data", (chunk) => (raw += chunk)); req.on("end", () => resolve(raw)); });

const server = http.createServer(async (req, res) => {
  if (req.url === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(page);
  }
  if (req.url === "/panel.html") {
    // Read per request so panel edits show up on a reload without restarting the harness.
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": CSP });
    return res.end(readFileSync(join(PLUGIN_ROOT, "ui", "panel.html"), "utf8"));
  }
  if (req.url === "/call" && req.method === "POST") {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (error) {
      return json(res, 200, { ok: false, error: { code: "invalid_json", message: error.message } });
    }
    const { op, args } = body ?? {};
    try {
      const result = await chat.ops.call(op, args ?? {}, { sessionId: "sess_demo0000001", workspacePath: "W:\\repo\\shop-web" }, { pollMs: 8000 });
      return json(res, 200, { ok: true, result });
    } catch (error) {
      // Carry the error's extra fields (candidate projects, agents) like the real loopback API does.
      const { code, message, name, stack, ...extra } = error;
      return json(res, 200, { ok: false, error: { code: code ?? "internal_error", message, ...extra } });
    }
  }
  if (req.url === "/peer" && req.method === "POST") {
    const { action, text } = JSON.parse(await readBody(req));
    const workActions = ["execute", "accept", "decline", "done", "failed"];
    const item = (workActions.includes(action) ? lin.inbox.find((entry) => entry.kind === "task" || entry.kind === "session_share") : null) ?? lin.inbox[0];
    if (!item) return json(res, 200, { error: "Lin Da's inbox is empty" });
    try {
      await lin.respond(item.id, action, { text: text ?? "", open: false });
    } catch (error) {
      return json(res, 200, { error: `${error.code}: ${error.message}`, candidates: error.candidates });
    }
  }
  if (req.url === "/peer") {
    return json(res, 200, lin.inbox.filter((entry) => entry.kind !== "receipt").map((entry) => ({ id: entry.id, kind: entry.kind, status: entry.status, title: entry.payload.title ?? entry.payload.session?.title ?? entry.payload.text, sessionId: entry.sessionId, error: entry.error })));
  }
  res.writeHead(404).end();
});
server.listen(PORT, "127.0.0.1", () => console.log(`[harness] panel at http://127.0.0.1:${PORT}/ (me ${chat.port}, Lin Da ${lin.port})`));
