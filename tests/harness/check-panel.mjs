// Panel checks on the sources under plugins/zcode-net-chat/ui/src: every script and <script> block
// parses, every t("key") the panel calls exists in both language tables, the two tables have the
// same keys, and the built ui/panel.html is what the sources build to.
//
// The build itself (scripts/build-panel.mjs) refuses a product with eval or an external resource,
// so those are not looked for here; tests/package.test.mjs looks for them in the product.
import { readdirSync, readFileSync, statSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const SRC = fileURLToPath(new URL("../../plugins/zcode-net-chat/ui/src/", import.meta.url));
const BUILD = fileURLToPath(new URL("../../scripts/build-panel.mjs", import.meta.url));

/** Every file under `dir` whose name ends with one of `extensions`. */
function walk(dir, extensions, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, extensions, out);
    else if (extensions.some((ext) => name.endsWith(ext))) out.push(full);
  }
  return out;
}

const files = walk(SRC, [".js", ".vue"]);
const sources = files.map((file) => {
  const text = readFileSync(file, "utf8");
  // A .vue file: the <script setup> block is what parses; the template is compiled by Vite.
  const script = file.endsWith(".vue") ? text.match(/<script[^>]*>([\s\S]*?)<\/script>/)?.[1] ?? "" : text;
  return { file, text, script };
});

// 1. every script parses. A .vue file's <script setup> block is checked as a module in its own
//    right: node --check takes a file, so the block goes into a temporary .mjs.
const scratch = mkdtempSync(join(tmpdir(), "netchat-check-"));
try {
  for (const { file, script } of sources) {
    if (!script.trim()) continue;
    const target = file.endsWith(".vue") ? join(scratch, `${Buffer.from(file).toString("hex").slice(-40)}.mjs`) : file;
    if (target !== file) writeFileSync(target, script);
    const check = spawnSync(process.execPath, ["--check", target], { encoding: "utf8" });
    if (check.status !== 0) {
      console.error(`${file} does not parse:\n${check.stderr}`);
      process.exit(1);
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
console.log(`scripts parse (${sources.length} files)`);

// 2. the language tables. strings.js is data with no imports, so it is loaded as it is.
const stringsFile = sources.find((entry) => entry.file.endsWith("strings.js"));
if (!stringsFile) throw new Error("src/lib/strings.js not found");
const { STRINGS } = await import(pathToFileURL(stringsFile.file).href);
const zh = new Set(Object.keys(STRINGS.zh));
const en = new Set(Object.keys(STRINGS.en));
console.log(`keys zh=${zh.size} en=${en.size}`);
const onlyZh = [...zh].filter((k) => !en.has(k));
const onlyEn = [...en].filter((k) => !zh.has(k));
console.log("only in zh:", onlyZh.join(", ") || "(none)");
console.log("only in en:", onlyEn.join(", ") || "(none)");

// 3. every t("key") the sources call exists
const used = new Set();
for (const { text } of sources) {
  if (text === stringsFile.text) continue;
  for (const match of text.matchAll(/\bt\("([A-Za-z_][\w]*)"/g)) used.add(match[1]);
}
const missZh = [...used].filter((k) => !zh.has(k));
const missEn = [...used].filter((k) => !en.has(k));
console.log("used, missing in zh:", missZh.join(", ") || "(none)");
console.log("used, missing in en:", missEn.join(", ") || "(none)");

// Dynamic keys built by template: t(`feishuState${Capitalised}`) — check all states exist.
for (const state of ["off", "stopped", "connecting", "listening", "reconnecting", "unconfigured"]) {
  const key = `feishuState${state[0].toUpperCase()}${state.slice(1)}`;
  if (!zh.has(key) || !en.has(key)) console.log("MISSING state key:", key);
}

// 3b. a name the script or template uses must be imported or defined there. One that is neither
//     is a ReferenceError at run time, and in the panel that unmounts the component silently (see
//     app.config.errorHandler) — 0.12.0 shipped one (readImageFile, renamed in store.js and not in
//     TaskDrawer.vue), and nothing here noticed. Checked: calls in the script blocks, and the
//     expressions inside {{ }} and @event / :prop / v-* bindings in the templates, against what
//     the script imports and declares. Object-literal method shorthands (`request(method) { }`)
//     and destructured parameters count as declared. A heuristic, with strings and comments
//     stripped; what it lists is worth a look, not a verdict.
{
  const GLOBALS = new Set(["if", "for", "while", "switch", "catch", "function", "return", "typeof", "new", "await", "async", "export", "import", "void", "throw", "delete", "yield", "in", "of", "instanceof", "else", "do", "try", "const", "let", "var", "class", "extends", "super", "this",
    "String", "Number", "Boolean", "Array", "Object", "JSON", "Math", "Date", "Promise", "Set", "Map", "WeakMap", "Error", "TypeError", "RangeError", "RegExp", "Symbol", "Intl",
    "fetch", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "parseInt", "parseFloat", "isNaN", "encodeURIComponent", "decodeURIComponent", "requestAnimationFrame",
    "structuredClone", "queueMicrotask", "atob", "btoa", "FileReader", "FormData", "Blob", "File", "ClipboardEvent", "DragEvent", "DataTransfer", "Event", "CustomEvent", "Node", "Element", "HTMLElement",
    "getComputedStyle", "ResizeObserver", "MutationObserver", "IntersectionObserver", "AbortController", "URL", "Uint8Array", "ArrayBuffer", "TextEncoder", "TextDecoder", "console", "window", "document", "parent", "navigator",
    "defineProps", "defineEmits", "defineExpose", "withDefaults", "true", "false", "null", "undefined", "$event", "$emit", "$refs", "$props", "$nextTick", "$el"]);
  const strip = (code) => code
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "")
    .replace(/`(?:\$\{[^}]*\}|\\.|[^`\\])*`/g, "``")
    .replace(/'(?:\\.|[^'\\\n])*'/g, "''")
    .replace(/"(?:\\.|[^"\\\n])*"/g, '""');
  const unresolved = [];
  for (const { file, script, text } of sources) {
    if (!script.trim()) continue
    const scope = new Set(GLOBALS);
    const declare = (id) => { const name = id.trim().split(/\s+as\s+/).at(-1).trim().split(":").at(-1).trim().split("=")[0].trim().replace(/^\.\.\./, ""); if (/^[A-Za-z_$][\w$]*$/.test(name)) scope.add(name); };
    for (const match of script.matchAll(/import\s+(?:[\w$]+\s*,\s*)?(?:\{([^}]*)\}|([\w$]+)|\*\s+as\s+([\w$]+))/g)) {
      if (match[1]) for (const name of match[1].split(",")) declare(name);
      if (match[2]) scope.add(match[2]);
      if (match[3]) scope.add(match[3]);
    }
    // Every declaration anywhere in the script (top-level or inside a function), parameters, and
    // object-literal method shorthands and their parameters.
    for (const match of script.matchAll(/(?:^|[^\w$.])(?:const|let|var|function|class)\s+(\{[^}]*\}|\[[^\]]*\]|[\w$]+)/g)) for (const id of match[1].replace(/[{}[\]]/g, "").split(",")) declare(id);
    for (const match of script.matchAll(/function\s*\*?\s*([\w$]+)?\s*\(([^)]*)\)/g)) { if (match[1]) scope.add(match[1]); for (const id of match[2].split(",")) declare(id); }
    for (const match of script.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(([^()]*)\)\s*\{/g)) { scope.add(match[1]); for (const id of match[2].split(",")) declare(id); }
    for (const match of script.matchAll(/\(([^()]*)\)\s*=>/g)) for (const id of match[1].split(",")) declare(id);
    for (const match of script.matchAll(/([\w$]+)\s*=>/g)) scope.add(match[1]);
    const check = (code, where) => {
      for (const match of strip(code).matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g)) if (!scope.has(match[1])) unresolved.push(`${file}: ${match[1]}() ${where}`);
    };
    check(script, "(script)");
    if (file.endsWith(".vue")) {
      const template = text.match(/<template>([\s\S]*)<\/template>/)?.[1] ?? "";
      // Only the expressions: {{ … }}, and the values of @event / :prop / v-… bindings.
      const expressions = [...template.matchAll(/\{\{([^}]*)\}\}/g)].map((m) => m[1])
        .concat([...template.matchAll(/(?:^|\s)(?:@[\w.:-]+|:[\w.-]+|v-[\w:-]+)(?:\.[\w]+)*="([^"]*)"/g)].map((m) => m[1]));
      check(expressions.join("\n"), "(template)");
    }
  }
  if (unresolved.length) {
    console.error("check-panel: names called but neither imported nor defined:");
    for (const line of unresolved) console.error("  " + line);
    process.exit(1);
  }
  console.log("every name the scripts and templates call is imported or defined");
}

// 4. the product is what the sources build to
const build = spawnSync(process.execPath, [BUILD, "--check"], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stdout, build.stderr);
  process.exit(1);
}

const bad = onlyZh.length || onlyEn.length || missZh.length || missEn.length;
if (bad) {
  console.error("check-panel: the language tables and the keys used do not agree");
  process.exit(1);
}
console.log("check-panel: ok");
