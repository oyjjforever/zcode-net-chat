// The panel's text: two language tables and the fill that puts parameters and the host's name
// into them. Everything the user reads goes through t(), so the two tables have the same keys.
//
// The tables are data: they live in ./strings.js so that the checks (tests/harness/check-panel.mjs)
// can read them without loading anything else.

import { STRINGS } from "./strings.js";

/** The language the panel shows: "zh" or "en", decided once from the host's locale. */
let lang = "zh";
/** The host the panel runs in, named by the host itself in ui/initialize (hostContext.host.label).
 * ZCode's MCP Apps host sends nothing there, so its name stays the default; the DeepSeek Harness
 * shell sends its own. Copy that mentions the host says `{host}`. */
let hostName = "ZCode";

export const setLang = (next) => { if (next === "zh" || next === "en") lang = next; };
export const getLang = () => lang;
export const setHostName = (next) => { hostName = next; };

/** The language for a host locale: Chinese for a Chinese one, English for any other, and the
 * browser's own when the host says nothing. */
export const pickLang = (locale) => (/^zh\b/i.test(String(locale ?? "")) ? "zh" : locale ? "en" : (/^zh/i.test(navigator.language) ? "zh" : "en"));
/** The host's name as the panel says it: its label, or the default. */
export const pickHost = (host) => (typeof host?.label === "string" && host.label.trim() ? host.label.trim().slice(0, 40) : "ZCode");

export function fill(text, params) {
  let out = text.split("{host}").join(hostName);
  if (params) for (const [name, value] of Object.entries(params)) out = out.split(`{${name}}`).join(String(value));
  return out;
}

export const t = (key, params) => fill((STRINGS[lang] ?? STRINGS.zh)[key] ?? STRINGS.zh[key] ?? key, params);

/** Tool error codes that deserve a sentence of their own; anything else shows the server's message. */
const ERROR_HINTS = {
  not_granted: ["尚未授予 NetChat 会话权限。打开右上角的设置 → 权限 → “授予权限”。", "NetChat has not been granted session access. Open Settings → Permissions → Grant."],
  extension_required: ["本机的宿主没有提供会话能力，无法在这里新建会话或读取会话；收发任务和线程消息不受影响。", "This host offers no session access here, so sessions cannot be started or read from the panel; sending tasks and thread messages still works."],
  // The code does not change until the person is bound, so "get a new one" would not have
  // helped. With ZCode and DeepSeek Harness both running NetChat, the bot may have answered
  // from the other one; its reply names the machine and host the code belongs to.
  code_not_found: ["这里没有正在等待绑定的绑定码。请看机器人最新那条回复的开头写的是哪台机器、哪个宿主（如「〈机器名〉的 ZCode」），绑定码要贴到它的面板里；如果写的正是这里，把那条回复整条复制过来再贴一次（码在绑定成功前不会变）；如果对方还没给机器人发过话，先发一句（比如“绑定”）。", "No one is waiting here with a code from what you pasted. The bot's latest reply opens with the machine and host its code belongs to (e.g. “〈machine〉’s ZCode”): paste the code into that one's panel. If it names this one, copy the reply whole and paste it again (a code stays the same until the person is bound); if they have not written to the bot yet, have them send it anything (e.g. “bind”)."],
  // More than one waiting code is in what was pasted: the panel has no list of who is
  // waiting, so it points at the agent.
  ambiguous_code: ["贴过来的内容里能对上不止一个等待绑定的码，所以没有绑任何人。请让 Agent 用 net_chat_feishu 看一下等待绑定的人、确认是哪位后再绑。", "More than one waiting code is in what you pasted, so nobody was bound. Ask the agent to list who is waiting with net_chat_feishu, confirm who it is, and bind that person."],
};

/** An error from call() as a sentence for the owner. */
export const explain = (error) => {
  const hint = ERROR_HINTS[error.code];
  return fill(hint ? hint[lang === "zh" ? 0 : 1] : error.message);
};

export function ago(iso) {
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return "";
  return agoMs(ms);
}
export function agoMs(ms) {
  if (ms === null || ms === undefined) return t("never");
  if (ms < 60_000) return lang === "zh" ? "刚刚" : "just now";
  if (ms < 3_600_000) return lang === "zh" ? `${Math.round(ms / 60_000)} 分钟前` : `${Math.round(ms / 60_000)} min ago`;
  if (ms < 86_400_000) return lang === "zh" ? `${Math.round(ms / 3_600_000)} 小时前` : `${Math.round(ms / 3_600_000)} h ago`;
  return new Date(Date.now() - ms).toLocaleDateString();
}
export function clock(iso) {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString(undefined, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}
/** A party's name with its role in brackets when it has one. */
export const roleText = (who) => (who?.role ? `${who.name}（${who.role}）` : who?.name ?? "");

export const clipText = (text, max) => {
  const value = String(text ?? "");
  return value.length > max ? `${value.slice(0, max)}…` : value;
};
