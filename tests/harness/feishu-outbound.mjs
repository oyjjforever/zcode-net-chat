// Real-app check of the outbound paths after the encoder fix: send a text, a markdown, and a
// file through the bridge; then listen for one inbound message to confirm acks still land.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.NETCHAT_TEST_PORTS ??= "-9100";
const LOG = "C:/Users/63061/AppData/Local/Temp/live-outbound.log";
const { appendFileSync, unlinkSync } = await import("node:fs");
try { unlinkSync(LOG); } catch {}
const say = (...parts) => appendFileSync(LOG, `${new Date().toISOString().slice(11, 19)} ${parts.map(String).join(" ")}\n`);

const ROOT = new URL("../../plugins/zcode-net-chat/core/", import.meta.url);
const { NetChat } = await import(new URL("netchat.mjs", ROOT));
const { createOps } = await import(new URL("ops.mjs", ROOT));
const USER = process.env.LARK_USER || "ou_551a459dcbf4938bf16bbb01fd453e0c";
const dir = mkdtempSync(join(tmpdir(), "netchat-feishu-outbound-"));
const chat = new NetChat({ dir, logger: { info: (m) => say("i", m), warn: (m) => say("w", m), error: (m) => say("e", m) }, host: { label: "live" } });
chat.ops = createOps(chat);
await chat.init();
await chat.startFeishu({ transport: { fetchImpl: fetch } });
await chat.feishuConfigure({ appId: process.env.LARK_APP_ID, appSecret: process.env.LARK_APP_SECRET });
for (let i = 0; i < 40 && chat.feishu?.state !== "listening" && chat.feishu?.state !== "unconfigured"; i++) await new Promise((r) => setTimeout(r, 500));
say("state:", chat.feishu?.state, chat.feishu?.lastError ?? "");
if (chat.feishu?.state !== "listening") process.exit(1);
await chat.feishuBind(USER, "欧阳俊杰");

say("text   →", JSON.stringify(await chat.feishuSend(USER, { text: "出向测试 1/3：文本" }).then((r) => r.messageId)));
say("markdown →", JSON.stringify(await chat.feishuSend(USER, { markdown: "**出向测试 2/3**：markdown\n第二行" }).then((r) => r.messageId)));
const file = join(dir, "netchat-测试.txt");
writeFileSync(file, "hello from NetChat (zero-dependency bridge)\n");
say("file   →", JSON.stringify(await chat.feishuSend(USER, { file }).then((r) => r.messageId)));

// One inbound message to prove the fixed ack bytes are accepted (no redelivery on a good ack).
const seen = [];
const timer = setInterval(() => {
  for (const item of chat.inbox) if (!seen.includes(item.id)) { seen.push(item.id); say("INBOX ←", item.payload.title); }
}, 500);
say("READY — reply with anything; listening 5 minutes");
setTimeout(async () => {
  clearInterval(timer);
  say("done; inbox", chat.inbox.length);
  await chat.stopFeishu();
  await chat.stop().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
  process.exit(0);
}, 5 * 60 * 1000);
