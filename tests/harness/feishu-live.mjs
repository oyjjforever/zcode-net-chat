// Real-environment check of the Feishu bridge: the real core, the real protocol, the real app.
// Runs in test mode (shifted ports, no LAN sockets bound) with its own data directory, takes the
// credentials from LARK_APP_ID / LARK_APP_SECRET the way the configure tool does, binds the
// user's open_id, and prints every state change and every outbound send. Messages the user
// sends in Feishu should appear as inbox tasks, with receipts and a numbered question going back.
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.NETCHAT_TEST_PORTS ??= "-9100";
const ROOT = new URL("../../plugins/zcode-net-chat/core/", import.meta.url);
const { NetChat } = await import(new URL("netchat.mjs", ROOT));
const { createOps } = await import(new URL("ops.mjs", ROOT));

const USER = process.env.LARK_USER || "ou_551a459dcbf4938bf16bbb01fd453e0c"; // 欧阳俊杰, as the NetChat app sees them
const dir = mkdtempSync(join(tmpdir(), "netchat-feishu-live-"));
const LOG = process.env.LIVE_LOG ?? "";
// Everything goes to a file when LIVE_LOG is set: a piped stdout is block-buffered and would
// hold the whole run's output until exit, which is useless to watch.
const say = (...parts) => {
  if (LOG) appendFileSync(LOG, `${parts.map(String).join(" ")}\n`);
};
const log = [];
const logger = {
  info: (m) => log.push(`[info] ${m}`),
  warn: (m) => { log.push(`[warn] ${m}`); say(`[warn] ${m}`); },
  error: (m) => { log.push(`[error] ${m}`); say(`[error] ${m}`); },
};
const chat = new NetChat({
  dir,
  logger,
  host: {
    label: "live",
    listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: "p-demo", sourceServerId: "local" }, title: "demo" }] }),
    createSession: async ({ prompt }) => ({ creation: "created", session: { sessionId: `sess_${Date.now()}` } }),
    renameSession: async () => {},
    sendToSession: async ({ prompt }) => { say(`[session] got: ${prompt.split("\n")[0]}`); return { admission: "accepted" }; },
    notify: async () => {},
  },
});
chat.ops = createOps(chat);
await chat.init();
// The real transport, named explicitly because the suite's default is "no transport, no bridge".
await chat.startFeishu({ transport: { fetchImpl: fetch } });
say("configure:", JSON.stringify(await chat.feishuConfigure({ appId: process.env.LARK_APP_ID, appSecret: process.env.LARK_APP_SECRET })));
// configure() restarts the bridge through the service; the new one is what to watch and wrap.
const live = chat.feishu;
const realSend = live.send.bind(live);
live.send = async (openId, payload) => {
  const result = await realSend(openId, payload);
  say(`SEND → ${openId} (${payload.text ? "text" : payload.markdown ? "markdown" : "file"}): ${(payload.text ?? payload.markdown ?? payload.file ?? "").split("\n")[0]}  [${result.messageId ?? "no id"}]`);
  return result;
};
for (let i = 0; i < 40 && live.state !== "listening" && live.state !== "unconfigured"; i++) await new Promise((r) => setTimeout(r, 500));
say("bridge state:", live.state, live.lastError ?? "");
if (live.state !== "listening") { say(log.join("\n")); process.exit(1); }
await chat.feishuBind(USER, "欧阳俊杰");
say("bound:", JSON.stringify(chat.feishuBook().bound(USER)));
say("READY — send messages to the NetChat bot in Feishu now. (6 minutes)\n");

const seen = new Set();
const timer = setInterval(async () => {
  for (const item of chat.inbox) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    say(`\nINBOX  ← ${item.from.name}: ${item.payload.title}  [${item.status}]`);
    say(`        id=${item.id} via=${item.via} trusted=${item.trusted} body=${JSON.stringify(item.payload.body)}`);
    try {
      await chat.respond(item.id, "execute", { project: { projectId: "p-demo" }, open: false });
      say("       executed (started receipt sent)");
      await chat.respond(item.id, "reply", { text: "这是桥接的真实测试：收到你的消息了。请回复 1 或 2", options: ["继续", "停止"] });
      say("       asked a numbered question");
    } catch (error) {
      say("       respond failed:", error.message);
    }
  }
  for (const item of chat.inbox) {
    for (const entry of item.thread ?? []) {
      if (entry.from === "peer" && !entry.__shown) {
        entry.__shown = true;
        say(`THREAD ← ${entry.fromName}: ${entry.text}${entry.answerOf ? `  (answers ${entry.answerOf})` : ""}`);
      }
    }
  }
}, 1500);

setTimeout(async () => {
  clearInterval(timer);
  say("\n--- summary ---");
  say("inbox:", chat.inbox.length, "state:", chat.feishu?.state ?? live.state);
  await chat.stopFeishu();
  await chat.stop().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
  process.exit(0);
}, 6 * 60 * 1000);
