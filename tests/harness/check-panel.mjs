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
