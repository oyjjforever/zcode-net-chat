#!/usr/bin/env node
// Bump the version, verify, commit and package, in one step.
//
//   node scripts/release.mjs             patch: 0.2.1 -> 0.2.2
//   node scripts/release.mjs minor       minor: 0.2.1 -> 0.3.0
//   node scripts/release.mjs major       major: 0.2.1 -> 1.0.0
//   node scripts/release.mjs --no-pack   everything except writing the zip
//   node scripts/release.mjs --no-test   everything except running the test suite
//
// What it does, in order, stopping at the first failure:
//   1. refuse if nothing changed since the last commit (there would be nothing to release)
//   2. run the test suite on shifted ports, so it never touches a NetChat that is running
//      (skipped with --no-test; the commit message then says so)
//   3. bump the version in the four places that declare it, keeping them in step
//   4. commit everything that changed together with the version, as one commit
//   5. write the installable zip under dist/
//
// A release is "the work plus its version number", so step 4 commits the whole working tree
// rather than the version files alone. Runtime data (identity, settings, peers, inbox, outbox,
// the control token, logs) is kept out of the repository by .gitignore, which also ignores the
// plugin's default data directory as a whole; step 4 checks that nothing under it was staged.
//
// It never pushes. Zero dependencies (node:* only), like the rest of the project.

import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TEST_DIR = join(ROOT, "tests");

// The version is declared in five files: [file, how to rewrite its text].
// The README and the skill name versions in prose ("0.2.0 changed the protocol"); those stay.
const VERSION_SOURCES = [
  ["plugins/marketplace.json", (text, next, current) => replaceOnce(text, `"version": "${current}"`, `"version": "${next}"`)],
  ["plugins/zcode-net-chat/.zcode-plugin/plugin.json", (text, next, current) => replaceOnce(text, `"version": "${current}"`, `"version": "${next}"`)],
  ["plugins/dsh-netchat/package.json", (text, next, current) => replaceOnce(text, `"version": "${current}"`, `"version": "${next}"`)],
  ["plugins/zcode-net-chat/core/consts.mjs", (text, next, current) => replaceOnce(text, `export const VERSION = "${current}";`, `export const VERSION = "${next}";`)],
  ["plugins/zcode-net-chat/ui/panel.html", (text, next, current) => replaceOnce(text, `version: "${current}" };`, `version: "${next}" };`)],
];

// Each plugin writes its runtime data here when no data directory is set for it.
const DATA_DIRS = ["plugins/zcode-net-chat/.data/", "plugins/dsh-netchat/.data/"];

function fail(message) {
  console.error(`release: ${message}`);
  process.exit(1);
}

function git(...gitArgs) {
  return execFileSync("git", gitArgs, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Replaces a substring that must occur exactly once, so a silent no-op or a double edit is impossible. */
function replaceOnce(text, from, to) {
  const hits = text.split(from).length - 1;
  if (hits !== 1) fail(`expected exactly one ${JSON.stringify(from)} but found ${hits}`);
  return text.replace(from, to);
}

function bump(version, part) {
  const parts = version.split(".");
  const [major, minor, patch] = parts.map(Number);
  if (parts.length !== 3 || [major, minor, patch].some(Number.isNaN)) fail(`${JSON.stringify(version)} is not a major.minor.patch version`);
  const next = part === "major" ? [major + 1, 0, 0] : part === "minor" ? [major, minor + 1, 0] : [major, minor, patch + 1];
  return next.join(".");
}

const args = process.argv.slice(2);
const known = ["patch", "minor", "major", "--no-pack", "--no-test"];
const unknown = args.filter((arg) => !known.includes(arg));
if (unknown.length) fail(`unknown argument(s): ${unknown.join(", ")}. Use patch | minor | major, and optionally --no-pack / --no-test.`);
const levels = args.filter((arg) => arg !== "--no-pack" && arg !== "--no-test");
if (levels.length > 1) fail(`choose one of patch, minor or major, not ${levels.join(" and ")}`);
const PART = levels[0] ?? "patch";
const PACK = !args.includes("--no-pack");
const RUN_TESTS = !args.includes("--no-test");

// ---- 1. there must be something to release -----------------------------------------------------------------

const manifest = relative(ROOT, join(ROOT, VERSION_SOURCES[1][0]));
const current = JSON.parse(readFileSync(join(ROOT, manifest), "utf8")).version;
if (git("status", "--porcelain").length === 0) {
  console.log(`release: nothing to do. The working tree is clean, so there is nothing to release; the version stays ${current}.`);
  process.exit(0);
}

// Every file that declares the version must agree before the bump, or the bump would paper over a mistake.
const disagreement = VERSION_SOURCES.flatMap(([file]) => {
  const text = readFileSync(join(ROOT, file), "utf8");
  const found = text.match(/(?:"version": "|VERSION = "|version: ")([0-9]+\.[0-9]+\.[0-9]+)/)?.[1] ?? null;
  return found === current ? [] : [`${found} in ${file}`];
});
if (disagreement.length) fail(`the version is ${current} in ${manifest} but ${disagreement.join(", ")}. Fix that by hand first.`);
const next = bump(current, PART);

// ---- 2. the tests must pass before the version moves -------------------------------------------------------

const testFiles = readdirSync(TEST_DIR).filter((name) => name.endsWith(".test.mjs")).sort();
if (RUN_TESTS && !testFiles.length) fail("no test files found under tests/");
console.log(`release: ${current} -> ${next} (${PART}). ${RUN_TESTS ? `Running ${testFiles.length} test files first...` : "Not running the test suite (--no-test)."}`);
if (RUN_TESTS) {
  let output = "";
  try {
    output = execFileSync(process.execPath, ["--test", "--test-concurrency=1", ...testFiles.map((name) => join("tests", name))], {
      cwd: ROOT,
      encoding: "utf8",
      // Shifted ports: the suite refuses to run without this, and must never touch a real installation.
      env: { ...process.env, NETCHAT_TEST_PORTS: process.env.NETCHAT_TEST_PORTS ?? "-10000" },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const text = `${error.stdout ?? ""}${error.stderr ?? ""}`;
    const lines = text.split("\n").filter((line) => /^not ok|^\s+(error|message):/.test(line)).slice(0, 12);
    fail(`the test suite failed; nothing was bumped and nothing was committed.\n${lines.join("\n") || text.slice(-600)}`);
  }
  console.log("release: " + output.split("\n").filter((line) => /^# (tests|pass|fail|cancelled|skipped) /.test(line)).join(", "));
  if (!/^# fail 0$/m.test(output) || !/^# pass [1-9]/m.test(output) || /^# cancelled [1-9]/m.test(output)) {
    fail("the test suite did not pass cleanly; nothing was bumped and nothing was committed.");
  }
}

// ---- 3. check what would be committed, before anything is changed ------------------------------------------
//
// The version is only rewritten once it is certain the commit can go ahead. Otherwise a refused
// commit would leave the working tree saying 0.2.2 while nothing was released.

// Remember what was staged before this script touched anything, so that a refusal puts it back.
const stagedBefore = git("diff", "--cached", "--name-only").split("\n").filter(Boolean);
// This is the one git call allowed to fail: `git add --all` exits non-zero when an ignored file
// is already in the index, which is the very case checked for next. What could be staged was
// staged, so the check below refuses it with a message in words instead of git's hint.
spawnSync("git", ["add", "--all", "--", "."], { cwd: ROOT, encoding: "utf8" });
const staged = git("diff", "--cached", "--name-only").split("\n").filter(Boolean);
// The one thing to catch: a plugin's runtime data. Those directories are ignored, so this only
// fires if a rule is removed or bypassed with `git add -f` — which is exactly when it is needed.
// Anything under them counts, whatever the files are called.
const underDataDir = (name) => {
  const file = name.replaceAll("\\", "/");
  return DATA_DIRS.some((dir) => file.startsWith(dir));
};
const leaked = staged.filter(underDataDir);
if (leaked.length) {
  // Undo this script's staging and restore what was staged before, except the files being refused
  // (staging one of those again is what `git add` refuses to do); change nothing on disk.
  git("reset", "-q");
  const restore = stagedBefore.filter((name) => !underDataDir(name));
  if (restore.length) git("add", "--", ...restore);
  fail(`refusing to commit a plugin's runtime data: ${leaked.join(", ")}. It does not belong in the repository; nothing was changed.`);
}

// ---- 4. bump the version, and commit it with the work -------------------------------------------------------

for (const [file, rewrite] of VERSION_SOURCES) {
  const path = join(ROOT, file);
  writeFileSync(path, rewrite(readFileSync(path, "utf8"), next, current));
}
console.log(`release: version set to ${next} in ${VERSION_SOURCES.length} files`);
git("add", "--", ...VERSION_SOURCES.map(([file]) => file));

// The message says which it was, so that a release made without the suite is never mistaken for
// one that passed it.
const how = RUN_TESTS ? "after the test suite passed" : "WITHOUT running the test suite (--no-test)";
git("commit", "-q", "-m", `Release ${next}\n\n${PART} version bump, made by scripts/release.mjs ${how}.`);
const committed = git("show", "--stat", "--format=", "HEAD").split("\n").filter((line) => line.includes("|")).length;
console.log(`release: committed ${git("rev-parse", "--short", "HEAD")} (${committed} file${committed === 1 ? "" : "s"}, including the version)`);

// ---- 5. package ---------------------------------------------------------------------------------------------

if (PACK) {
  execFileSync(process.execPath, [join(ROOT, "scripts", "pack.mjs")], { cwd: ROOT, stdio: "inherit" });
} else {
  console.log("release: skipped packaging (--no-pack)");
}
console.log(`release: done. ${next} is committed locally; it has not been pushed.`);
