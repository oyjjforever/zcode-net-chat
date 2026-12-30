#!/usr/bin/env node
// Pack NetChat into installable archives:
//
//   dist/zcode-net-chat-v<version>.zip    for the ZCode local test marketplace. Unzips into
//                                          one directory:
//     zcode-net-chat-v<version>/
//       marketplace.json          test market catalog
//       zcode-net-chat/           the plugin itself
//   dist/dsh-netchat-v<version>.tgz       for DeepSeek Harness (`dsh plugin add <tgz>`). A npm
//                                          package directory rolled into a tarball:
//     package/
//       package.json  cordis.patch.yml  lib/  client/   the dsh plugin (its own code)
//       shared/                                          core/, mcp/, ui/, skills/ copied from the
//                                                       ZCode plugin so the package is self-contained
//
// Zero dependencies (node:* only), matching the runtime. The tarball is written by this
// script too (ustar + gzip), so no `tar` binary is needed.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { sharedFiles, syncShared } from "./shared.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGINS = join(ROOT, "plugins");
const PLUGIN = join(PLUGINS, "zcode-net-chat");
const DSH_PLUGIN = join(PLUGINS, "dsh-netchat");
const DIST = join(ROOT, "dist");

const manifest = JSON.parse(readFileSync(join(PLUGIN, ".zcode-plugin", "plugin.json"), "utf8"));
const VERSION = manifest.version;
const PACKAGE_NAME = `zcode-net-chat-v${VERSION}`;
const STAGE = join(DIST, "stage", PACKAGE_NAME);
const ZIP = join(DIST, `${PACKAGE_NAME}.zip`);

// ---------- stage the package ----------

rmSync(join(DIST, "stage"), { recursive: true, force: true });
mkdirSync(STAGE, { recursive: true });

// What the plugin ships. The panel's sources (ui/src, ui/index.html, ui/vite.config.mjs) are
// not among them: both hosts ship the one built ui/panel.html and neither runs a build. The
// sources are in the repository for whoever changes the panel; ui/.build, left by an
// interrupted build, is never shipped either. Nothing else is left out: .zcode-plugin/ is the
// manifest the loader reads first, whatever its name starts with.
const shipped = (file) => {
  const name = relative(PLUGIN, file).replaceAll("\\", "/");
  return !name.startsWith("ui/src/") && name !== "ui/index.html" && name !== "ui/vite.config.mjs" && name !== "ui/.build" && !name.startsWith("ui/.build/");
};

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}
const pluginFiles = walk(PLUGIN).filter(shipped);

// Copy marketplace.json + the plugin directory into the stage.
const staged = [];
for (const file of [join(PLUGINS, "marketplace.json"), ...pluginFiles]) {
  const dest = join(STAGE, relative(PLUGINS, file));
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, readFileSync(file));
  staged.push({ name: `${PACKAGE_NAME}/${relative(PLUGINS, file).replaceAll("\\", "/")}`, file });
}

// ---------- checks the loader runs before any code executes ----------

const failures = [];
for (const file of pluginFiles.filter((f) => f.endsWith(".mjs"))) {
  const check = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (check.status !== 0) failures.push(`${relative(PLUGIN, file)} does not parse:\n${check.stderr}`);
}

const catalog = JSON.parse(readFileSync(join(PLUGINS, "marketplace.json"), "utf8"));
const entry = catalog.plugins.find((p) => p.name === manifest.name);
if (!entry || entry.source !== "./zcode-net-chat") failures.push("marketplace.json entry must point at ./zcode-net-chat");
if (entry && entry.version !== VERSION) failures.push(`marketplace version ${entry.version} != manifest version ${VERSION}`);

// The root catalog is what ZCode reads when the repository is added as a GitHub marketplace: it
// clones the repo and looks for marketplace.json at its root. Its entry points into the tree from
// there, so the path is one level deeper than in the packed catalog.
const rootCatalog = JSON.parse(readFileSync(join(ROOT, "marketplace.json"), "utf8"));
const rootEntry = (rootCatalog.plugins ?? []).find((p) => p.name === manifest.name);
if (!rootEntry || rootEntry.source !== "./plugins/zcode-net-chat") failures.push("root marketplace.json entry must point at ./plugins/zcode-net-chat");
if (rootEntry && rootEntry.version !== VERSION) failures.push(`root marketplace version ${rootEntry.version} != manifest version ${VERSION}`);
// A marketplace's name is part of every plugin id installed from it (name@marketplace), so it must be
// stable: the same repository added on two machines has to give the same id or they are two plugins.
if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(rootCatalog.name ?? "")) failures.push("root marketplace.json needs a stable, valid marketplace name");

for (const [name, server] of Object.entries(manifest.mcpServers ?? {})) {
  const target = (server.args ?? []).find((arg) => arg.endsWith(".mjs"))?.replace("${ZCODE_PLUGIN_ROOT}/", "");
  if (!target || !statSync(join(PLUGIN, target)).isFile()) failures.push(`${name}: MCP entry script missing`);
}
for (const must of [manifest.extension?.main, "ui/panel.html"]) {
  if (!must || !statSync(join(PLUGIN, must)).isFile()) failures.push(`declared file missing: ${must}`);
}
// What is staged must be installable: the loader reads the manifest first, then the entry it
// names, then the view's page. All three have to be in the archive, not only on disk — a filter
// that dropped dot-directories once took .zcode-plugin/ out of the zip (0.10.0, caught before push).
const stagedNames = new Set(staged.map((entry) => entry.name.replace(`${PACKAGE_NAME}/zcode-net-chat/`, "")));
for (const must of [".zcode-plugin/plugin.json", manifest.extension?.main, "ui/panel.html"]) {
  if (!stagedNames.has(must)) failures.push(`not staged (the archive could not be installed): ${must}`);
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

// ---------- the DeepSeek Harness package ----------
//
// A self-contained npm package: the dsh plugin's own files plus, under shared/, the
// core/mcp/ui/skills it borrows from the ZCode plugin in the repository. The package imports them
// statically from ../shared/ (the one layout in the repository and in the package alike, see
// plugins/dsh-netchat/lib/shared.mjs), so the mirror is rebuilt from the source first and staged
// like that — never from whatever copy was lying there.

const DSH_NAME = `dsh-netchat-v${VERSION}`;
const DSH_STAGE = join(DIST, "stage", DSH_NAME, "package");
const DSH_TGZ = join(DIST, `${DSH_NAME}.tgz`);

const dshManifest = JSON.parse(readFileSync(join(DSH_PLUGIN, "package.json"), "utf8"));
const dshFailures = [];
if (dshManifest.version !== VERSION) dshFailures.push(`dsh package version ${dshManifest.version} != ${VERSION}`);
if (!dshManifest.dsh?.bundle?.patch || !dshManifest.dsh?.client) dshFailures.push("dsh package.json must declare dsh.bundle.patch and dsh.client");
if (!dshManifest.dsh?.engines?.dsh) dshFailures.push("dsh package.json must declare dsh.engines.dsh");

rmSync(join(DIST, "stage", DSH_NAME), { recursive: true, force: true });
mkdirSync(DSH_STAGE, { recursive: true });

/** Copies the plugin's own files; `shared/` is rebuilt below and `.data/` is runtime state. */
function copyPluginFiles(source, dest) {
  const files = [];
  for (const name of readdirSync(source)) {
    if (name === "shared" || name === ".data") continue;
    const full = join(source, name);
    if (statSync(full).isDirectory()) files.push(...copyPluginFiles(full, join(dest, name)));
    else {
      mkdirSync(dirname(join(dest, name)), { recursive: true });
      copyFileSync(full, join(dest, name));
      files.push(join(dest, name));
    }
  }
  return files;
}

const dshFiles = copyPluginFiles(DSH_PLUGIN, DSH_STAGE);
syncShared();
for (const [name, file] of sharedFiles()) {
  const target = join(DSH_STAGE, "shared", name);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(file, target);
  dshFiles.push(target);
}
for (const file of dshFiles.filter((f) => f.endsWith(".mjs") || f.endsWith(".js"))) {
  const check = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (check.status !== 0) dshFailures.push(`${relative(DSH_STAGE, file)} does not parse:\n${check.stderr}`);
}
// Parsing is not loading, and loading is not applying. The staged entry is applied once in a
// child process (scripts/pack-probe.mjs), against the staged files rather than the repository:
// that resolves shared/ the way the package will after `dsh plugin add`, runs apply() to its end,
// and answers one call through the service it started. A release whose apply() referred to a name
// it no longer imported went out while the probe only imported the entry.
{
  const probe = spawnSync(process.execPath, [join(ROOT, "scripts", "pack-probe.mjs"), DSH_STAGE], { encoding: "utf8", env: { ...process.env, NETCHAT_TEST_PORTS: process.env.NETCHAT_TEST_PORTS ?? "-10000" } });
  if (probe.status !== 0) dshFailures.push(`the staged package does not apply cleanly (scripts/pack-probe.mjs):\n${(probe.stdout + probe.stderr).trim()}`);
}
// The host half reaches the core only through static imports. dsh's hot reload replaces a changed
// module together with the modules that statically import it; a module loaded through a dynamic
// `import()` stays cached with its old version while the entry is evaluated against it, which is
// how 0.2.17 -> 0.3.9 failed on a running Desktop with `runtime.expose is not a function`.
//
// Judged on the import statements themselves rather than by searching for `import(`: a comment
// that explains all this would trip a text search. Each path under shared/core that a module of
// the host half names at all has to be named by a static `import` or `export ... from` there.
// This is a text check over comments stripped, and is meant for the one mistake that caused the
// failure: reaching the core with `await import(sharedUrl(...))` again. A dynamic import of
// something else is not caught here; the probe above is what loads and runs the entry.
for (const file of dshFiles.filter((f) => /lib[\\/][^\\/]+\.(?:mjs|js)$/.test(f))) {
  const source = readFileSync(file, "utf8");
  // Comments are dropped first: shared.mjs explains, in prose, why sharedUrl and dynamic imports
  // are gone, and that explanation must not read as a use.
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  if (/\bsharedUrl\b/.test(code)) dshFailures.push(`${relative(DSH_STAGE, file)} names sharedUrl, the run-time core resolver that was replaced by static imports (see plugins/dsh-netchat/lib/shared.mjs)`);
  const statics = code.match(/^\s*(?:import|export)\s+(?:[\s\S]*?\sfrom\s+)?["']([^"']+)["']/gm) ?? [];
  const named = [...code.matchAll(/["'`]([^"'`]*shared[\\/]core[\\/][^"'`]+)["'`]/g)].map((match) => match[1].replaceAll("\\", "/"));
  for (const path of named) {
    const imported = statics.some((statement) => statement.includes(`"${path}"`) || statement.includes(`'${path}'`));
    if (!imported) dshFailures.push(`${relative(DSH_STAGE, file)} names ${path} outside a static import or re-export; the core must be imported statically for dsh's hot reload`);
  }
}
for (const must of ["package.json", "cordis.patch.yml", "lib/index.js", "lib/host.mjs", "lib/shared.mjs", "client/client.js", "shared/ui/panel.html", "shared/mcp/server.mjs"]) {
  if (!statSync(join(DSH_STAGE, must)).isFile()) dshFailures.push(`dsh package is missing ${must}`);
}
if (dshFailures.length) {
  console.error("pack: refusing to package the dsh build, the following checks failed:");
  for (const failure of dshFailures) console.error(`  - ${failure}`);
  process.exit(1);
}

// Minimal ustar archive: fixed 512-byte headers, no PAX/GNU extensions. Names stay under
// 100 chars and files under 8 GiB, which a plugin package never approaches.
function ustar(entries) {
  const blocks = [];
  let size = 0;
  const octal = (value, length) => value.toString(8).padStart(length - 1, "0") + "\0";
  for (const entry of entries) {
    const data = readFileSync(entry.file);
    const name = Buffer.from(entry.name, "utf8");
    if (name.length > 100) throw new Error(`tar entry name too long: ${entry.name}`);
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, 100, "utf8");
    header.write(octal(0o100644, 8), 100); // mode: regular file, rw-r--r--
    header.write(octal(0, 8), 108); // uid
    header.write(octal(0, 8), 116); // gid
    header.write(octal(data.length, 12), 124);
    header.write(octal(0, 12), 136); // mtime: fixed, so rebuilds are reproducible
    header.write("        ", 148); // checksum placeholder
    header.write("0", 156); // type: regular file
    header.write("ustar\0", 257);
    header.write("00", 263);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    const padding = (512 - (data.length % 512)) % 512;
    blocks.push(header, data, Buffer.alloc(padding));
    size += 512 + data.length + padding;
  }
  // Two zero blocks end the archive; pad to a 10 KiB record boundary like tar does.
  const end = Buffer.alloc(1024, 0);
  const tail = (10240 - ((size + end.length) % 10240)) % 10240;
  return Buffer.concat([...blocks, end, Buffer.alloc(tail)]);
}

const dshEntries = dshFiles.map((file) => ({ name: `package/${relative(DSH_STAGE, file).replaceAll("\\", "/")}`, file }));
const dshTar = ustar(dshEntries);
rmSync(DSH_TGZ, { force: true });
writeFileSync(DSH_TGZ, gzipSync(dshTar, { level: 9, mtime: 0 }));
const dshSha = createHash("sha256").update(readFileSync(DSH_TGZ)).digest("hex");
console.log(`pack: ${relative(ROOT, DSH_TGZ)}`);
console.log(`  ${dshEntries.length} files, ${(statSync(DSH_TGZ).size / 1024).toFixed(1)} KiB, sha256 ${dshSha.slice(0, 16)}…`);
console.log(`  install with: dsh plugin --profile <name> add ${relative(ROOT, DSH_TGZ)}`);
