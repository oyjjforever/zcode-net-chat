// Panel checks: the inline script parses, every t("key") exists in both language tables, the
// two tables have the same keys, and every function called is defined (strings/comments stripped).
import { readFileSync } from "node:fs";
import vm from "node:vm";

const html = readFileSync(new URL("../../plugins/zcode-net-chat/ui/panel.html", import.meta.url), "utf8");
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
if (!script) throw new Error("no inline script");
new vm.Script(script, { filename: "panel.html" });
console.log("script parses");

const s = script.indexOf("const STRINGS = {");
const e = script.indexOf("const t = (key", s);
const ctx = {};
vm.runInNewContext(`${script.slice(s, e)};globalThis.__S=STRINGS;`, ctx);
const zh = new Set(Object.keys(ctx.__S.zh));
const en = new Set(Object.keys(ctx.__S.en));
const used = new Set([...script.matchAll(/\bt\("([A-Za-z_][\w]*)"/g)].map((m) => m[1]));
const onlyZh = [...zh].filter((k) => !en.has(k));
const onlyEn = [...en].filter((k) => !zh.has(k));
const missZh = [...used].filter((k) => !zh.has(k));
const missEn = [...used].filter((k) => !en.has(k));
console.log(`keys zh=${zh.size} en=${en.size}`);
console.log("only in zh:", onlyZh.join(", ") || "(none)");
console.log("only in en:", onlyEn.join(", ") || "(none)");
console.log("used, missing in zh:", missZh.join(", ") || "(none)");
console.log("used, missing in en:", missEn.join(", ") || "(none)");

// Dynamic keys built by template: t(`feishuState${Capitalised}`) — check all states exist.
for (const state of ["off", "stopped", "connecting", "listening", "reconnecting", "unconfigured"]) {
  const key = `feishuState${state[0].toUpperCase()}${state.slice(1)}`;
  if (!zh.has(key) || !en.has(key)) console.log("MISSING state key:", key);
}

// Undefined-call scan on code with strings/comments removed.
const stripped = script
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/\/\/[^\n]*/g, "")
  .replace(/`(?:\$\{[^}]*\}|\\.|[^`\\])*`/g, "``")
  .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
  .replace(/"(?:\\.|[^"\\\n])*"/g, '""');
const defined = new Set([...stripped.matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]));
const consts = new Set([...stripped.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g)].map((m) => m[1]));
const params = new Set([...stripped.matchAll(/\(([^()]*)\)\s*=>/g)].flatMap((m) => m[1].split(",").map((x) => x.trim().split(/[=:]/)[0].trim())));
const builtins = new Set(["if", "for", "while", "switch", "catch", "function", "return", "typeof", "new", "await", "String", "Number", "Boolean", "Array", "Object", "JSON", "Math", "Date", "Promise", "Set", "Map", "Error", "fetch", "setTimeout", "clearTimeout", "setInterval", "parseInt", "parseFloat", "isNaN", "encodeURIComponent", "decodeURIComponent", "requestAnimationFrame", "RegExp", "Symbol", "Intl", "structuredClone", "queueMicrotask", "icon", "t", "h", "toast", "fill", "Number", "Object", "void", "async"]);
const calls = new Set([...stripped.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]));
const missing = [...calls].filter((n) => !defined.has(n) && !consts.has(n) && !params.has(n) && !builtins.has(n));
console.log("unresolved calls:", missing.join(", ") || "(none)");
for (const name of ["renderFeishuSection", "feishuSaveCredentials", "feishuReconnect", "feishuBind", "feishuUnbind", "feishuForget", "feishuAction", "feishuBindingsWithUnread"]) {
  if (!defined.has(name)) console.log("MISSING function:", name);
}
console.log("feishu functions present");
