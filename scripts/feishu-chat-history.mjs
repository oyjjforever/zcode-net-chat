// Fetch one month of a Feishu group chat's history through the open platform API and write it
// to a JSON file plus a readable Markdown file. Read-only: it never opens the long connection
// and writes nothing to ~/.netchat.
//
//   node scripts/feishu-chat-history.mjs <chat_id> [YYYY-MM] [--out file.json] [--limit N]
//
// The credentials come from ~/.netchat/feishu.json (the ones the plugin's own bot uses).
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { feishuRequest, FEISHU_FILE } from "../plugins/zcode-net-chat/core/feishu.mjs";

// Options start with "--" and take the next argument; everything else is positional, so the
// month is optional without `--out` having to come after it.
const args = process.argv.slice(2);
const positional = [];
const options = {};
for (let i = 0; i < args.length; i += 1) {
  if (args[i].startsWith("--")) { options[args[i]] = args[i + 1]; i += 1; } else positional.push(args[i]);
}
const [chatId, month] = positional;
if (!chatId) {
  console.error("用法: node scripts/feishu-chat-history.mjs <chat_id> [YYYY-MM] [--out file] [--limit N]");
  process.exit(2);
}
const outFile = options["--out"];
const limit = Number(options["--limit"]);
const now = new Date();
const [year, monthNo] = (month ?? `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`).split("-").map(Number);
if (!Number.isInteger(year) || !Number.isInteger(monthNo) || monthNo < 1 || monthNo > 12) {
  console.error(`月份要写成 YYYY-MM，收到的是「${month}」`);
  process.exit(2);
}

// The month in this machine's local time zone; Feishu takes seconds.
const start = Math.floor(new Date(year, monthNo - 1, 1).getTime() / 1000);
const end = Math.floor(new Date(year, monthNo, 1).getTime() / 1000) - 1;

const { appId, appSecret } = JSON.parse(readFileSync(join(homedir(), ".netchat", FEISHU_FILE), "utf8"));
if (!appId || !appSecret) {
  console.error(`~/.netchat/${FEISHU_FILE} 里没有 App ID / App Secret`);
  process.exit(2);
}

const token = (await feishuRequest("/open-apis/auth/v3/tenant_access_token/internal", {
  body: { app_id: appId, app_secret: appSecret },
})).tenant_access_token;

let pageToken;
const messages = [];
let pages = 0;
do {
  const data = await feishuRequest("/open-apis/im/v1/messages", {
    method: "GET",
    token,
    query: {
      container_id_type: "chat",
      container_id: chatId,
      start_time: String(start),
      end_time: String(end),
      sort_type: "ByCreateTimeAsc",
      page_size: "50",
      ...(pageToken ? { page_token: pageToken } : {}),
    },
  });
  messages.push(...(data.items ?? []));
  pages += 1;
  if (limit && messages.length >= limit) break;
  pageToken = data.has_more ? data.page_token : undefined;
} while (pageToken);

/**
 * The readable text of a message: rich text (`post`) and plain text become their words, a system
 * message has its template filled in, everything else is described. Mentions are replaced by the
 * name Feishu gives for them.
 */
function messageText(message) {
  const raw = message.body?.content ?? "";
  let content;
  try { content = JSON.parse(raw); } catch { return raw; }
  const mentionName = (key) => message.mentions?.find((item) => item.key === key)?.name ?? key;
  if (message.msg_type === "text") return String(content.text ?? "").replace(/@_user_\d+/g, mentionName);
  if (message.msg_type === "post") {
    const lines = (content.content ?? []).map((line) =>
      line.map((node) => {
        if (node.tag === "text" || node.tag === "md") return node.text ?? "";
        if (node.tag === "at") return mentionName(node.user_id);
        if (node.tag === "a") return `${node.text ?? ""}(${node.href ?? ""})`;
        if (node.tag === "img") return "[图片]";
        if (node.tag === "media") return "[视频]";
        if (node.tag === "emotion") return node.text ?? "[表情]";
        return "";
      }).join(""));
    return [content.title, ...lines].filter(Boolean).join("\n");
  }
  if (message.msg_type === "system") {
    const fill = (key) => (content[key] ?? []).map((item) => typeof item === "string" ? item : item.name ?? JSON.stringify(item)).join("、");
    return String(content.template ?? "").replace(/\{(\w+)\}/g, (_, key) => fill(key));
  }
  const KNOWN = { image: "[图片]", file: "[文件]", audio: "[语音]", media: "[视频]", sticker: "[表情]", interactive: "[卡片]", share_chat: "[群分享]", share_user: "[名片]", merge_forward: "[合并转发]", location: "[位置]" };
  return KNOWN[message.msg_type] ?? `[${message.msg_type}]`;
}

// Sender names are not in the messages; they are looked up per sender (needs the contact scope;
// without it the open_id is shown instead).
const names = {};
for (const id of [...new Set(messages.filter((m) => m.sender?.id).map((m) => m.sender.id))]) {
  try {
    const info = await feishuRequest(`/open-apis/contact/v3/users/${id}`, { method: "GET", token, query: { user_id_type: "open_id" } });
    names[id] = info.user?.name ?? id;
  } catch { names[id] = id; }
}

const pad = (n) => String(n).padStart(2, "0");
const time = (ms) => { const d = new Date(Number(ms)); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const out = outFile ?? join(process.cwd(), `feishu-history-${chatId}-${year}-${pad(monthNo)}.json`);
const readable = out.replace(/\.json$/i, "") + ".md";
writeFileSync(out, JSON.stringify({ chatId, year, month: monthNo, fetchedAt: new Date().toISOString(), messages }, null, 2), "utf8");
const lines = [`# 飞书群 ${chatId} · ${year}-${pad(monthNo)} 聊记录`, "", `共 ${messages.length} 条，抓取于 ${new Date().toISOString()}`, ""];
for (const m of messages) {
  const who = m.sender?.sender_type === "app" ? `[机器人] ${names[m.sender.id] ?? m.sender.id}` : names[m.sender?.id] ?? m.sender?.id ?? "系统";
  const text = m.deleted ? "（已撤回）" : messageText(m);
  lines.push(`## ${time(m.create_time)} · ${who}`, "", text, "");
}
writeFileSync(readable, lines.join("\n"), "utf8");
console.log(`${messages.length} 条消息，${pages} 页，已写入 ${out}`);
console.log(`可读版：${readable}`);
