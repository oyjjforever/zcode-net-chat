#!/usr/bin/env node
// Pack the NetChat plugin into an installable zip for the ZCode local test marketplace.
//
// The archive unzips into a single directory:
//
//   zcode-net-chat-v<version>/
//     marketplace.json          test market catalog
//     zcode-net-chat/           the plugin itself
//
// That directory is what the user pastes into 插件市场 → 添加 → 添加插件市场.
// Zero dependencies (node:* only), matching the runtime.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGINS = join(ROOT, "plugins");
const PLUGIN = join(PLUGINS, "zcode-net-chat");
const DIST = join(ROOT, "dist");

const manifest = JSON.parse(readFileSync(join(PLUGIN, ".zcode-plugin", "plugin.json"), "utf8"));
const VERSION = manifest.version;
const PACKAGE_NAME = `zcode-net-chat-v${VERSION}`;
const STAGE = join(DIST, "stage", PACKAGE_NAME);
const ZIP = join(DIST, `${PACKAGE_NAME}.zip`);

// ---------- stage the package ----------

rmSync(join(DIST, "stage"), { recursive: true, force: true });
mkdirSync(STAGE, { recursive: true });

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

// Copy marketplace.json + the whole plugin directory into the stage.
const staged = [];
for (const file of [join(PLUGINS, "marketplace.json"), ...walk(PLUGIN)]) {
  const dest = join(STAGE, relative(PLUGINS, file));
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, readFileSync(file));
  staged.push({ name: `${PACKAGE_NAME}/${relative(PLUGINS, file).replaceAll("\\", "/")}`, file });
}

// ---------- checks the loader runs before any code executes ----------

const failures = [];
for (const file of walk(PLUGIN).filter((f) => f.endsWith(".mjs"))) {
  const check = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (check.status !== 0) failures.push(`${relative(PLUGIN, file)} does not parse:\n${check.stderr}`);
}

const catalog = JSON.parse(readFileSync(join(PLUGINS, "marketplace.json"), "utf8"));
const entry = catalog.plugins.find((p) => p.name === manifest.name);
if (!entry || entry.source !== "./zcode-net-chat") failures.push("marketplace.json entry must point at ./zcode-net-chat");
if (entry && entry.version !== VERSION) failures.push(`marketplace version ${entry.version} != manifest version ${VERSION}`);

for (const [name, server] of Object.entries(manifest.mcpServers ?? {})) {
  const target = (server.args ?? []).find((arg) => arg.endsWith(".mjs"))?.replace("${ZCODE_PLUGIN_ROOT}/", "");
  if (!target || !statSync(join(PLUGIN, target)).isFile()) failures.push(`${name}: MCP entry script missing`);
}
for (const must of [manifest.extension?.main, "ui/panel.html"]) {
  if (!must || !statSync(join(PLUGIN, must)).isFile()) failures.push(`declared file missing: ${must}`);
}
const skillDirs = readdirSync(join(PLUGIN, manifest.skills), { withFileTypes: true }).filter((e) => e.isDirectory());
if (skillDirs.length === 0) failures.push("no skills shipped");

if (failures.length > 0) {
  console.error("pack: refusing to package, the following checks failed:");
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}

// ---------- minimal zip writer (store, no compression) ----------

const CRC_TABLE = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

function crc32(buf) {
  let crc = -1;
  for (const byte of buf) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 0xff];
  return (crc ^ -1) >>> 0;
}
// 0o100644 << 16 overflows int32 in JS; write the equivalent unsigned value instead.
const UNIX_FILE_ATTRS = 0o100644 * 0x10000;

// DOS date/time from the file's mtime so rebuilds are reproducible for unchanged sources.
function dosDateTime(mtime) {
  const time = ((mtime.getHours() & 0x1f) << 11) | ((mtime.getMinutes() & 0x3f) << 5) | ((mtime.getSeconds() / 2) & 0x1f);
  const date = (((mtime.getFullYear() - 1980) & 0x7f) << 9) | (((mtime.getMonth() + 1) & 0xf) << 5) | (mtime.getDate() & 0x1f);
  return { time, date };
}

function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const data = readFileSync(entry.file);
    const { time, date } = dosDateTime(statSync(entry.file).mtime);
    const crc = crc32(data);
    const name = Buffer.from(entry.name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 file names
    local.writeUInt16LE(0, 8); // method: store
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28); // extra len
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10); // method: store
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30); // extra len
    central.writeUInt16LE(0, 32); // comment len
    central.writeUInt16LE(0, 34); // disk number
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(UNIX_FILE_ATTRS, 38); // external attrs: -rw-r--r--
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + data.length;
  }
  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk with central directory
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment len
  return Buffer.concat([...locals, centralDir, eocd]);
}

mkdirSync(DIST, { recursive: true });
rmSync(ZIP, { force: true });
const archive = zip(staged);
writeFileSync(ZIP, archive);

const sha256 = createHash("sha256").update(archive).digest("hex");
console.log(`pack: ${relative(ROOT, ZIP)}`);
console.log(`  ${staged.length} files, ${(archive.length / 1024).toFixed(1)} KiB, sha256 ${sha256.slice(0, 16)}…`);
console.log(`  unzip it, then add the folder ${PACKAGE_NAME}/ as a plugin marketplace in ZCode`);
