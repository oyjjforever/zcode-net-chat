// Serves the real panel next to a real NetChat service so it can be exercised in a browser.
// The parent page stands in for the ZCode host: it answers the MCP Apps handshake and forwards
// tools/call to the service, exactly as the extension view host does.
// A second real NetChat instance plays "Lin Da", a teammate on the LAN, so the whole round trip
// (send -> delivered -> peer starts -> asks -> answer -> receipts flow back) can be driven from
// the side panel.
// usage: node tests/harness/server.mjs [port]
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// This is a development fixture, so it stays off the real installation's ports by default: it
// must not take over the LAN presence of a NetChat that is actually running, nor announce a fake
// agent to real colleagues. The plugin modules read the variable as they load, hence the dynamic
// import after it is set.
// A different shift from the test suite (tests/helpers/env.mjs suggests -10000), so the harness can
// stay up while the suite runs.
process.env.NETCHAT_TEST_PORTS ??= "-9000";
const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "plugins", "zcode-net-chat");
// The picture Lin Da sends when asked to (see /peer with attachImage): written here on start, so
// the harness needs no binary of its own in the repository.
const HARNESS_DIR = dirname(fileURLToPath(import.meta.url));
const SAMPLE_IMAGE = join(HARNESS_DIR, "sample.png");
// A small pdf beside it, for trying a file that is not a picture (see /peer with attachFile).
const SAMPLE_PDF = join(HARNESS_DIR, "sample.pdf");
writeFileSync(SAMPLE_PDF, Buffer.concat([Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n"), Buffer.alloc(1800, 0x20)]));
writeFileSync(SAMPLE_IMAGE, Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAHUlEQVR4nGNgYGB4yMjIwMRAwMDw8PDAAwMDw8PAAGeNAH1mZqWQAAAAAElFTkSuQmCC",
  "base64",
));
const load = (file) => import(pathToFileURL(join(PLUGIN_ROOT, file)).href);
const { createOps } = await load("core/ops.mjs");
const C = await load("core/consts.mjs");
const { NetChat } = await load("core/netchat.mjs");
const PORT = Number(process.argv[2]) || 47999;
/** One fixed directory per role, wiped on start, however often the harness is run or killed. */
const dataDir = (role) => {
  const dir = join(tmpdir(), "netchat-harness", role);
  rmSync(dir, { recursive: true, force: true });
  return dir;
};
const logger = { info: (m) => console.log(m), warn: (m) => console.warn(m), error: (m) => console.error(m) };
const quiet = { info() {}, warn: (m) => console.warn(m), error: (m) => console.error(m) };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const project = (projectId, title) => ({ project: { kind: "app", projectId, sourceServerId: "local" }, title });
// Sessions the fake hosts have loaded into their runtime, as the real one does on openSession / createSession.
const loadedSessions = new Set(["sess_running0001"]);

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
      sendToSession: async ({ sessionId, prompt }) => {
        console.log(`[Lin Da] fed into session ${sessionId}:\n${prompt.split("\n").map((line) => `    ${line}`).join("\n")}`);
        return { admission: "accepted", delivery: "queued", session: { sessionId }, operation: {} };
      },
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
    // Shaped like the host's `models.list` (see extension/main.mjs): ids are "providerId/modelId".
    listModels: async () => ({
      models: [
        { id: "acme/quick", providerId: "acme", modelId: "quick", label: "Quick", providerName: "Acme" },
        { id: "acme/deep", providerId: "acme", modelId: "deep", label: "Deep", providerName: "Acme" },
        { id: "zai/glm-5.3", providerId: "zai", modelId: "glm-5.3", label: "GLM-5.3", providerName: "Z.ai" },
      ],
    }),
    // Shaped like the host's `sessions.listSessions`: the sessions of one project when one is
    // named, else every one. Each says the project it is of and the directory it works in, as the
    // host describes a session — which is how the service learns where a project is kept.
    listSessions: async ({ project }) => {
      const known = [
        { projectId: "p-shop-web", folder: "W:\\repo\\shop-web", sessions: [
          { sessionId: "sess_web_1", title: "排查登录后跳回登录页", status: "idle" },
          { sessionId: "sess_web_2", title: "改购物车结算逻辑", status: "running" },
        ] },
        { projectId: "p-shop-api", folder: "W:\\repo\\shop-api", sessions: [{ sessionId: "sess_api_1", title: "给订单导出加索引", status: "idle" }] },
      ];
      return {
        sessions: known
          .filter((entry) => !project || entry.projectId === project.projectId)
          .flatMap((entry) => entry.sessions.map((session) => ({
            ...session,
            target: { kind: "app", workspacePath: entry.folder, sourceServerId: "local", sessionId: session.sessionId, project: { kind: "app", projectId: entry.projectId, sourceServerId: "local" } },
          }))),
      };
    },
    createSession: async ({ project, prompt, title, model }) => {
      console.log(`[me] created session "${title}"${model ? ` with model ${model}` : " with the host's default model"}\n${prompt.split("\n").map((line) => `    ${line}`).join("\n")}`);
      loadedSessions.add("sess_started0001");
      // The session created is of the project asked for, and works in that project's directory.
      return { creation: "created", session: { kind: "app", workspacePath: project?.projectId === "p-shop-web" ? "W:\\repo\\shop-web" : "W:\\repo\\shop-api", sourceServerId: "local", sessionId: "sess_started0001" } };
    },
    renameSession: async (sessionId, title) => ({ sessionId, title }),
    openSession: async (sessionId) => (loadedSessions.add(sessionId), console.log(`[me] openSession ${sessionId}`), { status: "opened" }),
    sendToSession: async ({ sessionId, prompt, mode }) => {
      // Like the real ZCode host: a session that was not opened first (not loaded into the
      // runtime) cannot be sent to.
      if (!loadedSessions.has(sessionId)) return { admission: "rejected", delivery: "none", reason: "proto.sessionNotFound" };
      console.log(`[me] ${mode === "queue" ? "queued new work into" : "fed into"} session ${sessionId}:\n${prompt.split("\n").map((line) => `    ${line}`).join("\n")}`);
      return { admission: "accepted", delivery: mode === "queue" ? "queued" : "steer", session: { sessionId }, operation: {} };
    },
    notify: async (note) => (console.log(`[me] notification: ${note.title} / ${note.body}`), { shown: true }),
    requestGrants: async () => ({ granted: ["sessions.read", "sessions.write", "notifications"] }),
  },
});
chat.ops = createOps(chat);
await chat.start();
await chat.updateIdentity({ name: "oyjj@DESKTOP-WORK01", role: "后端" });
// Both projects go by a name, as they do once anyone has named one: the execute dialog's
// "所属项目" field then offers them (a datalist arrow on the field) and retyping a name shows
// the "will be renamed" note.
chat.setProjectName("W:\\repo\\shop-web", "shop");
chat.setProjectName("W:\\repo\\shop-api", "shop");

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

// Zhang San and Wang Wu have records; Li Lei is only discovered, with nothing exchanged yet, so
// the panel can be seen listing someone a first task could be sent to.
for (const [id, name, role] of [["nc_harnesspeer02", "Zhang San", "后端"], ["nc_harnesspeer03", "Wang Wu", "测试"], ["nc_harnesspeer04", "Li Lei", "前端"]]) {
  chat.onDatagram(Buffer.from(JSON.stringify({ v: 1, k: "hello", id, name, role, port: chat.port, tag: null, ver: C.VERSION })), { address: "10.0.0.23" });
  chat.peers.get(id).lastSeen = 0;
}

const base = { threadId: null, receivedAt: new Date().toISOString(), readAt: null, sessionTitle: null, project: null, executedAt: null, finishedAt: null, result: null, replies: [], thread: [], error: null };
chat.inbox.push(
  { ...base, id: "msg_inboxtask0002", kind: "task", from: { id: "nc_harnesspeer02", name: "Zhang San", role: "后端" }, trusted: true, status: "running", sessionId: "sess_running0001", sessionTitle: "[NetChat] 补充订单导出的单元测试", executedAt: new Date().toISOString(), ts: new Date(Date.now() - 40 * 60_000).toISOString(),
    payload: { title: "补充订单导出的单元测试", body: "orders/export 目录下缺少边界用例。", priority: "normal" } },
);
// A sent task that never arrived, so the panel shows what "send again" is for.
chat.outbox.push(
  { id: "msg_outboxtask001", kind: "task", threadId: null, to: { id: "nc_harnesspeer03", name: "Wang Wu", role: "测试", host: "10.0.0.23" }, ts: new Date(Date.now() - 3 * 60_000).toISOString(), status: "failed", error: "Could not reach Wang Wu at 10.0.0.23: fetch failed", deliveredAt: null, sessionId: null, sessionTitle: null,
    payload: { title: "回归一下登录流程", body: "改了守卫之后麻烦跑一遍登录流程。", priority: "normal" }, replies: [], receipts: [], thread: [] },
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
// A task whose background is a session, as a sender hands over what was already found out.
const handed = await lin.send("task", chat.identity.id, {
  title: "网关就绪前 /api/me 返回 503",
  body: "请让网关在实例就绪前返回 503，并带上 Retry-After。\n\n验收：网关滚动重启期间前端不再跳回登录页。",
  workspaceHint: "W:\\repo\\shop-api",
  priority: "high",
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
});
// Lin Da has already asked something here and is waiting: the card shows the choices to click.
await pause(200);
await lin.writeThread(handed.item.id, { text: "Retry-After 你们希望是多少秒？", options: ["1", "5", "30"] });
await pause(200);

// Feishu, as the bridge would have it: the real bridge on the suite's fake transports (nothing
// reaches Feishu). 张三 is bound to this machine with reminders on, so a question on a task sent
// to Lin Da is announced in his chat; 李四 has written and waits with a pairing code.
const { fakeFeishu, messageEvent } = await import(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "helpers", "fake-feishu.mjs")).href);
const feishuFake = fakeFeishu();
await chat.startFeishu({ transport: { fetchImpl: feishuFake.fetchImpl, connect: feishuFake.connect } });
await chat.feishuConfigure({ appId: feishuFake.appId, appSecret: feishuFake.appSecret });
// 张三 bound the way the owner does now: an invitation made here, its code sent from his Feishu.
{
  const { code } = await chat.feishuInvite();
  feishuFake.deliver(messageEvent({ openId: "ou_zhangsan001", text: code }));
  await pause(200);
  await chat.feishuBook().update((data) => {
    const entry = data.bindings.find((item) => item.openId === "ou_zhangsan001");
    if (entry) entry.name = "张三";
  });
}
await chat.updateSettings({ feishuNotify: true });
// A task sent from here to Lin Da, on which her side asks a question: with reminders on, that
// question is announced in 张三's chat.
const toLin = await chat.send("task", lin.identity.id, { title: "补一个订单导出的空数据用例", body: "导出空订单时接口返回 500，麻烦在 shop-api 里补上空列表的处理并加一个用例。\n验收：空订单导出返回 200 与仅含表头的 CSV。", priority: "normal" });
await pause(300);
const linReceived = lin.inbox.find((entry) => entry.id === toLin.item.id);
if (linReceived) await lin.respond(linReceived.id, "reply", { text: "空列表时 CSV 要带表头吗？", options: ["带表头", "空文件"] });
await pause(300);

const page = `<!doctype html>
<html><head><meta charset="utf-8"><title>NetChat harness</title>
<style>html,body{margin:0;height:100%;background:#2b2b30;color:#ddd;font:12px system-ui}#wrap{display:flex;height:100%}iframe{display:block;border:0;background:#fff}#side{padding:12px;width:420px;overflow:auto}#side button{margin:2px 0}textarea{width:100%;height:44px}pre{white-space:pre-wrap}</style></head>
<body><div id="wrap"><iframe id="frame" title="panel" src="/panel.html" style="width:${process.env.PANEL_WIDTH ?? 520}px;height:100%"></iframe>
<div id="side"><b>NetChat panel harness</b>
<p>The frame is the real panel under the plugin sandbox CSP. This page plays the ZCode host.</p>
<p><b>Act as Lin Da</b> (a second real NetChat service) on the newest task in Lin Da's inbox. <b>回复并发图</b> sends the reply with a picture, as an agent would by path (attachFiles). <b>发任务给我</b> sends a task of her own to this machine, so this machine is the one doing the work:</p>
<textarea id="text" placeholder="reply text / result note"></textarea>
<button data-act="send">发任务给我</button>
<button data-act="say-sent">补充一句（她发的任务）</button>
<button data-act="say-sent" data-file="1">补充并发个 pdf（她发的任务）</button>
<button data-act="execute">开始执行</button>
<button data-act="accept">接手</button>
<button data-act="decline">拒绝</button>
<button data-act="reply">回复</button>
<button data-act="reply" data-attach="1">回复并发图</button>
<button data-act="done">完成</button>
<button data-act="failed">失败</button>
<pre id="peer"></pre>
<hr>
<p><b>Act as someone on Feishu</b>: the message reaches the real bridge as the socket would deliver it. A stranger (李四) is not answered: this machine has its owner. The bound 张三 is told to answer in the panel, and a question waiting on you is announced in his chat (reminders are on). To see a binding happen, press 生成邀请码 in the panel and send its code here as 李四.</p>
<select id="fwho"><option value="ou_zhangsan001">张三 (bound)</option><option value="ou_lisi0000001">李四 (stranger)</option><option value="ou_wangwu000001">王五 (never wrote)</option></select>
<textarea id="ftext" placeholder="anything; e.g. an invitation code">你好</textarea>
<label><input type="checkbox" id="freply"> 回复最新的提醒（相当于飞书里点“回复”）</label>
<button id="fsend">发到飞书</button>
<pre id="feishu"></pre>
<hr><pre id="log" style="white-space:pre-wrap"></pre></div></div>
<script>
const frame = document.getElementById("frame"); const log = document.getElementById("log"); const peerBox = document.getElementById("peer"); const feishuBox = document.getElementById("feishu");
const note = (line) => { log.textContent += line + "\\n"; };
window.addEventListener("message", async (event) => {
  if (event.source !== frame.contentWindow) return;
  const msg = event.data; if (!msg) return;
  // The panel's own word on a render error (app.config.errorHandler in ui/src/main.js): the
  // frame's console is nobody's, so an error that unmounted a component would otherwise just
  // make a part of the panel vanish. Logged here, where the person driving the harness reads.
  if (msg.source === "netchat-error") { note("PANEL ERROR " + (msg.component ?? "") + ": " + msg.message + (msg.stack ? "\\n    " + msg.stack.split("\\n").slice(1, 4).join("\\n    ") : "")); return; }
  if (msg.jsonrpc !== "2.0") return;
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
for (const button of document.querySelectorAll("#side button[data-act]")) button.onclick = async () => {
  const res = await fetch("/peer", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: button.dataset.act, text: document.getElementById("text").value, attachImage: button.dataset.attach === "1", attachFile: button.dataset.file === "1" }) });
  peerBox.textContent = JSON.stringify(await res.json(), null, 1);
};
const refreshFeishu = async () => { const res = await fetch("/feishu"); feishuBox.textContent = JSON.stringify(await res.json(), null, 1); };
document.getElementById("fsend").onclick = async () => {
  const res = await fetch("/feishu", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: document.getElementById("ftext").value, openId: document.getElementById("fwho").value, replyTo: document.getElementById("freply").checked ? "latest" : "" }) });
  feishuBox.textContent = JSON.stringify(await res.json(), null, 1);
};
refreshPeer(); setInterval(refreshPeer, 2000);
refreshFeishu(); setInterval(refreshFeishu, 2000);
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
  // Lin Da's side of the thread of her newest inbox task, as her service keeps it: to see what
  // she sent (attachments and all) when the panel on this machine shows less.
  if (req.url === "/peer-thread" && req.method === "GET") {
    const item = lin.inbox.find((entry) => entry.kind === "task") ?? null;
    return json(res, 200, { task: item?.id ?? null, thread: item?.thread ?? [], attachmentsDir: join(lin.dir, "attachments") });
  }
  if (req.url === "/peer" && req.method === "POST") {
    const { action, text, options = null, itemId = null, attachImage = false, attachFile = false } = JSON.parse(await readBody(req));
    // Lin Da sends a task of her own to this machine: the panel gets a new arrival, and Feishu —
    // with reminders on — its card (see NetChat.feishuArrived).
    if (action === "send") {
      const { item } = await lin.send("task", chat.identity.id, { title: text || "林达新发的任务", body: "从夹具 /peer 发来的任务，用来试飞书卡片。", priority: "normal", workspaceHint: "W:\\repo\\shop-web" });
      await pause(600);
      return json(res, 200, { ok: true, itemId: item.id });
    }
    // say-sent: Lin Da writes into the thread of the newest task SHE sent (the one this machine
    // is doing), as a sender adds to their request — net_chat_write_thread's way, the other
    // direction from the reply below. Options and a picture go along as for a reply.
    if (action === "say-sent") {
      const sent = lin.outbox.find((entry) => entry.kind === "task");
      if (!sent) return json(res, 200, { error: "Lin Da's outbox is empty" });
      try {
        await lin.writeThread(sent.id, { text: text ?? "", options, attachFiles: attachImage ? [join(HARNESS_DIR, "sample.png")] : attachFile ? [SAMPLE_PDF] : undefined });
        return json(res, 200, { ok: true, itemId: sent.id });
      } catch (error) {
        return json(res, 200, { error: `${error.code}: ${error.message}` });
      }
    }
    const workActions = ["execute", "accept", "decline", "done", "failed"];
    const item = (itemId ? lin.inbox.find((entry) => entry.id === itemId) : null) ?? (workActions.includes(action) ? lin.inbox.find((entry) => entry.kind === "task") : null) ?? lin.inbox[0];
    if (!item) return json(res, 200, { error: "Lin Da's inbox is empty" });
    // With attachImage, Lin Da plays an agent sending a screenshot of her own by path: the way
    // net_chat_write_thread's attachFiles does it, which the panel on this machine then shows.
    const attachFiles = attachImage ? [join(HARNESS_DIR, "sample.png")] : undefined;
    console.log(`[harness] /peer ${action} attachImage=${attachImage} attachFiles=${JSON.stringify(attachFiles)}`);
    try {
      await lin.respond(item.id, action, { text: text ?? "", options, attachFiles, open: false });
      return json(res, 200, { ok: true });
    } catch (error) {
      return json(res, 200, { error: `${error.code}: ${error.message}`, candidates: error.candidates });
    }
  }
  // Someone on Feishu writes to the bot: the event reaches the real bridge as the socket would
  // deliver it. An unbound user gets a pairing code; a bound one is told to answer in the panel.
  if (req.url === "/feishu" && req.method === "POST") {
    const { text, openId = "ou_zhangsan001", replyTo = "" } = JSON.parse(await readBody(req));
    // replyTo "latest" = the user pressed 回复 on the newest reminder, as Feishu would carry it.
    // The outbox is newest first, so the newest question is the first one; replyTo may also name a message id.
    const parentId = replyTo === "latest" ? chat.openSentQuestions().map(({ question }) => question.feishuMessageId).find(Boolean) ?? null : replyTo || null;
    feishuFake.deliver(messageEvent({ openId, text: text ?? "", parentId: parentId ?? undefined }));
    await pause(300);
    return json(res, 200, { ok: true, parentId });
  }
  // Someone presses a button on a card, or picks an option on one of its dropdowns (see
  // tests/helpers/fake-feishu.mjs pressCard): the press reaches the real bridge as the socket
  // would deliver it, and the answer Feishu would show — the toast and the card as it now
  // reads — comes back here.
  if (req.url === "/feishu-press" && req.method === "POST") {
    const { openId = "ou_zhangsan001", messageId, value, formValue, tag, option } = JSON.parse(await readBody(req));
    const { pressCard } = await import(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "helpers", "fake-feishu.mjs")).href);
    const answer = await pressCard(feishuFake, { openId, messageId, value, formValue, tag, option });
    await pause(300);
    return json(res, 200, answer);
  }
  if (req.url === "/feishu") {
    const book = chat.feishuBook();
    const task = chat.outbox.find((entry) => entry.kind === "task" && entry.to?.id === lin.identity.id);
    return json(res, 200, {
      // A card as Feishu holds it now: the one it was last replaced with (see
      // FeishuBridge.updateCard), else as it was sent.
      sent: feishuFake.sent.filter((entry) => entry.kind === "message").slice(-12).map((entry) =>
        entry.msg_type === "interactive"
          ? { card: feishuFake.sent.filter((update) => update.kind === "update" && update.message_id === entry.message_id).at(-1)?.content ?? entry.content }
          : (entry.content?.text ?? "")
      ),
      invitation: chat.feishuStatus().invitation,
      pending: book.data.pending.map((entry) => ({ name: entry.name, code: entry.code })),
      bindings: book.data.bindings.map((entry) => entry.name),
      notify: chat.settings.feishuNotify,
      autoAnswer: chat.settings.autoAnswer,
      thread: task?.thread?.map((entry) => ({ from: entry.from, text: entry.text, options: entry.options, answer: entry.answer?.text, feishuMessageId: entry.feishuMessageId })) ?? [],
      open: chat.openSentQuestions().map(({ task: t, question }) => ({ task: t.payload.title, question: question.text, feishuMessageId: question.feishuMessageId })),
    });
  }
  // Lin Da writes into the thread of a task it sent (the sender's side of a thread), as a reply
  // from the requester would arrive while the executor's panel is open on that task.
  if (req.url === "/peer-write" && req.method === "POST") {
    const { text, options = null } = JSON.parse(await readBody(req));
    const item = lin.outbox.find((entry) => entry.kind === "task");
    if (!item) return json(res, 200, { error: "Lin Da's outbox is empty" });
    try {
      await lin.writeThread(item.id, { text, options });
      return json(res, 200, { ok: true });
    } catch (error) {
      return json(res, 200, { error: `${error.code}: ${error.message}` });
    }
  }
  // What Lin Da has sent, with each task's thread: shows whether an answer settled the question on the sender's side.
  if (req.url === "/peer-outbox") {
    return json(res, 200, lin.outbox.filter((entry) => entry.kind === "task").map((entry) => ({ id: entry.id, title: entry.payload.title, status: entry.status, thread: (entry.thread ?? []).map((m) => ({ from: m.from, text: m.text, options: m.options, answer: m.answer?.text })) })));
  }
  if (req.url === "/peer") {
    return json(res, 200, lin.inbox.filter((entry) => entry.kind !== "receipt").map((entry) => ({ id: entry.id, kind: entry.kind, status: entry.status, title: entry.payload.title, sessionId: entry.sessionId, error: entry.error })));
  }
  res.writeHead(404).end();
});
server.listen(PORT, "127.0.0.1", () => console.log(`[harness] panel at http://127.0.0.1:${PORT}/ (me ${chat.port}, Lin Da ${lin.port})`));
