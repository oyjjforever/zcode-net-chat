import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { buildIndex, readPublished } from "../scripts/dsh-market.mjs";

// Packaging checks: what the ZCode plugin loader and extension host require of the plugin
// before any of its code runs. Each rule below was read off the shipped loader.
const PLUGIN = fileURLToPath(new URL("../plugins/zcode-net-chat", import.meta.url));
const manifest = JSON.parse(readFileSync(join(PLUGIN, ".zcode-plugin", "plugin.json"), "utf8"));

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

test("every script parses, including the panel's inline script", () => {
  // The panel's sources (.vue and .js under ui/src) are checked by tests/harness/check-panel.mjs,
  // which runs before the suite; here it is the product that is looked at: one module script,
  // inlined, that parses.
  const sources = walk(PLUGIN).filter((file) => file.endsWith(".mjs"));
  assert.ok(sources.length >= 8, `expected the core, MCP and extension modules, found ${sources.length}`);
  for (const file of sources) {
    const check = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
    assert.equal(check.status, 0, `${relative(PLUGIN, file)} does not parse:\n${check.stderr}`);
  }
  const html = readFileSync(join(PLUGIN, "ui", "panel.html"), "utf8");
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script, "panel.html has one inline module script");
  assert.doesNotThrow(() => new vm.Script(script, { filename: "panel.html" }), "the panel's inline script has a syntax error");
  assert.ok(!/<script(?![^>]*type="module")[^>]*>/.test(html), "panel.html holds no other script tag");
});

test("the manifest satisfies the plugin loader's rules", () => {
  assert.equal(manifest.name, "zcode-net-chat", "the manifest name must match the plugin directory");
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);

  const servers = Object.keys(manifest.mcpServers ?? {});
  assert.ok(servers.length > 0);
  for (const server of servers) {
    const entry = manifest.mcpServers[server];
    assert.equal(entry.type, "stdio");
    for (const arg of entry.args ?? []) {
      // Template tokens other than the plugin root would need a session the server cannot assume at start.
      const tokens = [...arg.matchAll(/\$\{([^}]+)\}/g)].map((match) => match[1]);
      for (const token of tokens) assert.ok(token === "ZCODE_PLUGIN_ROOT" || token === "CLAUDE_PLUGIN_ROOT", `${server}: unexpected template \${${token}}`);
    }
  }

  for (const surface of manifest.ui?.surfaces ?? []) {
    assert.match(surface.id, /^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
    assert.ok(surface.id.length <= 128);
    assert.ok(servers.includes(surface.server), `surface ${surface.id} names an undeclared MCP server`);
    assert.ok(surface.resourceUri.startsWith("ui://") && surface.resourceUri.length <= 2048);
    assert.equal(surface.availability, "session", "the only availability the loader accepts");
    const title = surface.title;
    assert.ok(typeof title === "string" ? title.trim() : (title && Object.values(title).every((value) => typeof value === "string" && value.trim())));
  }

  const extension = manifest.extension;
  assert.match(extension.engines.zcode, /^(\^)?\d+\.\d+\.\d+$/, "engines.zcode must look like ^1.4.0");
  assert.ok(!/^([a-zA-Z]:|[\\/])/.test(extension.main) && !extension.main.split(/[\\/]+/).includes(".."), "main must stay inside the plugin root");
  for (const event of extension.activationEvents ?? []) {
    assert.match(event, /^(onAvailable|onCommand:[a-z0-9._-]{1,64}|onView:[a-z0-9._-]{1,64})$/);
  }
  for (const grant of extension.grants ?? []) {
    assert.ok(["sessions.read", "sessions.write", "sessions.fullAccess", "notifications"].includes(grant), `unknown grant ${grant}`);
  }
  const ID = /^[a-z0-9._-]{1,64}$/;
  const TITLE = (value) => assert.ok(typeof value === "string" ? value.length >= 1 && value.length <= 80 : Object.values(value ?? {}).every((text) => typeof text === "string" && text.length <= 80));
  const commands = (extension.contributes?.commands ?? []).map((command) => command.id);
  const views = (extension.contributes?.views ?? []).map((view) => view.id);
  for (const id of [...commands, ...views]) assert.match(id, ID);
  for (const item of [...(extension.contributes?.commands ?? []), ...(extension.contributes?.views ?? [])]) TITLE(item.title);
  for (const view of extension.contributes?.views ?? []) assert.ok(!view.icon || /^[a-z0-9-]{1,48}$/.test(view.icon), `view icon ${view.icon}`);

  const SLOTS = {
    "composer.status": { targets: ["command"], max: 1 },
    "sidePane.launcher": { targets: ["view"], max: 5 },
    "nav.primary": { targets: ["view", "surface"], max: 1 },
    "file.viewer": { targets: ["view", "surface"], max: 5 },
    "composer.mention": { targets: ["command", "tool"], max: 3 },
  };
  const seen = new Set();
  for (const [slot, items] of Object.entries(manifest.slots ?? {})) {
    assert.ok(slot in SLOTS, `unknown slot ${slot} would be ignored`);
    assert.ok(Array.isArray(items) && items.length <= SLOTS[slot].max, `${slot} accepts at most ${SLOTS[slot].max} item(s)`);
    for (const item of items) {
      assert.match(item.id, ID);
      assert.ok(!seen.has(item.id), `duplicate slot item id ${item.id}`);
      seen.add(item.id);
      assert.equal(Object.keys(item.target).length, 1, "a slot target is exactly one of view, command, surface, tool");
      const [kind, id] = Object.entries(item.target)[0];
      assert.ok(SLOTS[slot].targets.includes(kind), `${slot} does not accept a ${kind} target`);
      if (kind === "view") assert.ok(views.includes(id), `${slot}: view ${id} is not declared`);
      if (kind === "command") assert.ok(commands.includes(id), `${slot}: command ${id} is not declared`);
      if (item.title !== undefined) TITLE(item.title);
      assert.ok(!item.icon || /^[a-z0-9-]{1,48}$/.test(item.icon), `slot icon ${item.icon}`);
    }
  }
});

test("everything the manifest declares exists inside the plugin", () => {
  for (const [name, server] of Object.entries(manifest.mcpServers)) {
    const target = server.args.find((arg) => arg.endsWith(".mjs"));
    const file = join(PLUGIN, target.replace("${ZCODE_PLUGIN_ROOT}/", ""));
    assert.ok(existsSync(file), `${name}: ${target} does not exist`);
  }
  assert.ok(existsSync(join(PLUGIN, manifest.extension.main)), "extension.main does not exist");
  assert.ok(existsSync(join(PLUGIN, "ui", "panel.html")), "the extension view's entry page does not exist");
  const skillDirs = readdirSync(join(PLUGIN, manifest.skills), { withFileTypes: true }).filter((entry) => entry.isDirectory());
  assert.ok(skillDirs.length > 0, "the plugin declares a skills directory but ships none");
  for (const dir of skillDirs) {
    const skill = readFileSync(join(PLUGIN, manifest.skills, dir.name, "SKILL.md"), "utf8");
    // Frontmatter is read without assuming how the file's lines end: a fresh checkout on Windows
    // has CRLF, and a pattern written for `\n` alone finds nothing there.
    assert.equal(skill.match(/^---\r?\n[\s\S]*?^name:[ \t]*(.+?)[ \t]*\r?$/m)?.[1].trim(), dir.name, "a skill's frontmatter name must match its directory");
    assert.match(skill, /^description:\s*\S/m, "a skill needs a description to be triggered");
  }
  const html = readFileSync(join(PLUGIN, "ui", "panel.html"), "utf8");
  assert.ok(!/<script[^>]+src=|<link[^>]+href=|@import\s/i.test(html), "the plugin sandbox CSP forbids external resources and eval");
  assert.ok(!/\beval\s*\(|new\s+Function\s*\(/.test(html), "the plugin sandbox CSP forbids eval");
});

// The two catalogs a marketplace can be added from. ZCode finds the catalog of a directory by trying
// `<dir>/.claude-plugin/marketplace.json` then `<dir>/marketplace.json`, and of a GitHub repository
// the same names at its root (read off the shipped loader). So the repository root needs one whose
// entry reaches the plugin from there, and the packed zip needs one beside the plugin.
test("both marketplaces list this version of the plugin, from where each of them sits", () => {
  const ROOT = join(PLUGIN, "..", "..");
  const ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;
  for (const [file, source, stableName] of [
    // The repository root, read when the repository is added as a GitHub marketplace: its name is part
    // of the plugin id on every machine that adds it, so it must be the same everywhere.
    [join(ROOT, "marketplace.json"), "./plugins/zcode-net-chat", true],
    // The packed zip's catalog, added as a local directory: ZCode names that marketplace itself when
    // the zip is unpacked ("dev-…"), so the file's own name only has to be a valid id.
    [join(ROOT, "plugins", "marketplace.json"), "./zcode-net-chat", false],
  ]) {
    const catalog = JSON.parse(readFileSync(file, "utf8"));
    assert.match(catalog.name, ID, `${relative(ROOT, file)}: the marketplace name must be a valid id`);
    if (stableName) assert.ok(!catalog.name.startsWith("dev-"), `${relative(ROOT, file)}: a "dev-" name is what ZCode gives a local test marketplace; the published one must be stable so the plugin id is the same everywhere`);
    const entries = catalog.plugins.filter((p) => p.name === manifest.name);
    assert.equal(entries.length, 1, `${relative(ROOT, file)}: exactly one entry for ${manifest.name}`);
    assert.equal(entries[0].source, source, `${relative(ROOT, file)}: the entry must point at the plugin from where this file sits`);
    assert.equal(entries[0].version, manifest.version, `${relative(ROOT, file)}: the listed version must be the manifest's`);
    const target = join(file, "..", source);
    assert.ok(existsSync(join(target, ".zcode-plugin", "plugin.json")), `${relative(ROOT, file)}: source does not lead to a plugin manifest`);
  }
});

// dsh's Discover page reads dsh-market/index.json (plugin market index format 1). The rules here are
// the ones its validator enforces; scripts/release.mjs regenerates the file, and this catches a hand
// edit or a generator change that would make dsh reject the whole index.
test("the dsh market index is format 1, lists this version, and says where each version installs from", () => {
  const ROOT = join(PLUGIN, "..", "..");
  const text = readFileSync(join(ROOT, "dsh-market", "index.json"), "utf8");
  assert.ok(text.endsWith("\n") && !text.includes("\r"), "index.json is written with LF line endings");
  const index = JSON.parse(text);
  assert.equal(index.format, 1);
  const LANGUAGE = /^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/;
  for (const [where, value] of [["title", index.title], ["description", index.description]]) {
    assert.ok(value && typeof value === "object", `$.${where} must be localized text`);
    assert.ok(value.en, `$.${where} must contain en`);
    for (const language of Object.keys(value)) assert.match(language, LANGUAGE, `$.${where}.${language}: language keys are lower-case`);
  }
  for (const category of Object.values(index.metadata?.categories ?? {})) {
    assert.ok(category.title.en, "a category title must contain en");
    for (const language of Object.keys(category.title)) assert.match(language, LANGUAGE, `category title key ${language} must be lower-case`);
  }
  assert.equal(index.plugins.length, 1);
  const plugin = index.plugins[0];
  assert.equal(plugin.name, "dsh-netchat");
  assert.equal(plugin.metadata?.category && Object.hasOwn(index.metadata.categories, plugin.metadata.category), true, "the plugin's category must be declared");
  const dshManifest = JSON.parse(readFileSync(join(ROOT, "plugins", "dsh-netchat", "package.json"), "utf8"));
  // Which versions are on npm is the record's say (scripts/publish-npm.mjs writes it); none before the first publish.
  const onNpm = readPublished(join(ROOT, "dsh-market", "npm.json"));
  const versions = plugin.versions;
  assert.ok(versions.length > 0);
  // Newest first, no duplicates, every version an exact SemVer. Compared as three numbers, not as
  // text — and number by number: arrays compared with `>` become strings, where "0,3,10" is less
  // than "0,3,9", which is how this check came to fail on the release after 0.3.9.
  const newer = (a, b) => {
    const left = a.split(".").map(Number);
    const right = b.split(".").map(Number);
    for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
      if ((left[i] ?? 0) !== (right[i] ?? 0)) return (left[i] ?? 0) > (right[i] ?? 0);
    }
    return false;
  };
  assert.ok(versions.every((v, i) => i === 0 || newer(versions[i - 1].version, v.version)), `versions must be newest first and unique: ${versions.map((v) => v.version).join(" ")}`);
  assert.ok(versions[0].version === dshManifest.version, `the newest listed version must be the current one (${dshManifest.version})`);
  const COMMIT = /^[0-9a-f]{40}$/;
  for (const entry of versions) {
    assert.match(entry.version, /^\d+\.\d+\.\d+$/, `${entry.version}: exact SemVer`);
    assert.ok(Number.isInteger(entry.publishTimestamp) && entry.publishTimestamp >= 0, `${entry.version}: publishTimestamp is Unix seconds`);
    if (Object.hasOwn(onNpm, entry.version)) {
      // By name alone: dsh then asks the registry it is configured with, a mirror included.
      assert.deepEqual(entry.source, { type: "npm" }, `${entry.version}: on npm, so listed as an npm package`);
    } else {
      assert.equal(entry.source.type, "git");
      assert.equal(entry.source.url, "https://github.com/oyjjforever/zcode-net-chat");
      assert.match(entry.source.commit, COMMIT, `${entry.version}: pinned to a full commit SHA`);
      assert.equal(entry.source.path, "plugins/dsh-netchat");
    }
    assert.ok(!("engines" in entry) || typeof entry.engines.dsh === "string", `${entry.version}: engines.dsh is a range`);
  }
  // The index is generated from the record, so a recorded version that is missing from it means it was not regenerated.
  for (const version of Object.keys(onNpm)) assert.ok(versions.some((entry) => entry.version === version), `${version} is recorded as on npm but not listed (run node scripts/dsh-market.mjs)`);
  // The newest entry is the current release. Listed from Git, its commit is the one that carries this manifest.
  if (versions[0].source.type === "git") {
    const listed = versions[0].source.commit;
    const head = execFileSync("git", ["log", "--format=%H", "--grep=^Release " + dshManifest.version + "$", "-E"], { cwd: ROOT, encoding: "utf8" }).trim().split("\n")[0];
    if (head) assert.equal(listed, head, "the newest entry must point at this version's release commit (run node scripts/dsh-market.mjs)");
  }
});

// A version that is on npm is installed by name, which is the only kind dsh's plugin manager checks
// for newer versions and updates by itself (see scripts/publish-npm.mjs).
test("the dsh market lists a version that is on npm as an npm package, and every other version by its Git commit", () => {
  const releases = [
    { version: "0.3.19", commit: "a".repeat(40), time: "2026-12-05T10:00:00+08:00", engines: ">=0.2.2-rc.5 <0.3.0" },
    { version: "0.3.18", commit: "b".repeat(40), time: "2026-12-04T10:00:00+08:00", engines: ">=0.2.2-rc.5 <0.3.0" },
  ];
  const sources = (published) => buildIndex(releases, published).plugins[0].versions.map((entry) => entry.source);
  const fromGit = (commit) => ({ type: "git", url: "https://github.com/oyjjforever/zcode-net-chat", commit, path: "plugins/dsh-netchat" });
  // Nothing recorded, as before the first publish: every version from its release commit.
  assert.deepEqual(sources(), [fromGit("a".repeat(40)), fromGit("b".repeat(40))]);
  assert.deepEqual(sources({}), [fromGit("a".repeat(40)), fromGit("b".repeat(40))]);
  assert.deepEqual(sources({ "0.3.19": "2026-12-05T02:05:00.000Z" }), [{ type: "npm" }, fromGit("b".repeat(40))], "the newest from npm, the one before it from Git, as the record says");
  // A record that names a version this index does not have changes nothing for the versions it has.
  assert.deepEqual(sources({ "9.9.9": "2026-12-05T02:05:00.000Z" }), [fromGit("a".repeat(40)), fromGit("b".repeat(40))]);
  // Wherever a version installs from, the rest of its entry is the same.
  const [newest] = buildIndex(releases, { "0.3.19": "2026-12-05T02:05:00.000Z" }).plugins[0].versions;
  assert.deepEqual(Object.keys(newest).sort(), ["engines", "publishTimestamp", "source", "version"]);
  assert.equal(newest.publishTimestamp, Date.parse("2026-12-05T10:00:00+08:00") / 1000);
  assert.deepEqual(newest.engines, { dsh: ">=0.2.2-rc.5 <0.3.0" });
});

test("the record of what is on npm is read when it is there, and one that cannot be understood is an error", () => {
  const dir = mkdtempSync(join(tmpdir(), "netchat-npm-record-"));
  const file = join(dir, "npm.json");
  try {
    assert.deepEqual(readPublished(file), {}, "no record yet, so nothing is on npm");
    writeFileSync(file, JSON.stringify({ package: "dsh-netchat", registry: "https://registry.npmjs.org/", published: { "0.3.19": "2026-12-05T02:05:00.000Z" } }));
    assert.deepEqual(readPublished(file), { "0.3.19": "2026-12-05T02:05:00.000Z" });
    // Going on without a record that is there but not understood would list what is on npm from Git again.
    for (const [text, why] of [
      ["{", "not JSON"],
      [JSON.stringify({ package: "some-other-package", published: {} }), "another package's record"],
      [JSON.stringify({ package: "dsh-netchat" }), "no published member"],
      [JSON.stringify({ package: "dsh-netchat", published: [] }), "published is a list"],
      [JSON.stringify({ package: "dsh-netchat", published: { "0.3.19": 1733309100000 } }), "a time that is not a string"],
      [JSON.stringify({ package: "dsh-netchat", published: { "0.3.19": " " } }), "a blank time"],
    ]) {
      writeFileSync(file, text);
      assert.throws(() => readPublished(file), Error, why);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
