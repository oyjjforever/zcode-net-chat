#!/usr/bin/env node
// Bump the version, verify, commit, package and publish, in one step.
//
//   node scripts/release.mjs -m "<what changed>"   patch: 0.2.1 -> 0.2.2
//   node scripts/release.mjs -m "<what changed>" minor
//   node scripts/release.mjs -m "<what changed>" major
//   node scripts/release.mjs --no-pack -m "..."    everything except writing the archives
//   node scripts/release.mjs --no-test -m "..."    everything except running the test suite
//   node scripts/release.mjs --no-publish -m "..." everything except putting the dsh package on npm
//
// What it does, in order, stopping at the first failure:
//   1. refuse if nothing changed since the last commit (there would be nothing to release)
//   2. run the test suite on shifted ports, so it never touches a NetChat that is running
//      (skipped with --no-test; the commit message then says so)
//   3. bump the version in the six places that declare it, keeping them in step
//   4. commit everything that changed together with the version, as one commit whose message says
//      what the release does (-m); a release without a description is refused
//   5. write the installable archives under dist/
//   6. publish the dsh package to npm (scripts/publish-npm.mjs), which records the version in
//      dsh-market/npm.json
//   7. regenerate dsh-market/index.json so it lists this release — from npm where it was published,
//      from its release commit otherwise — and commit that
//
// Step 6 is the only one whose failure does not stop the release, and the only one that needs the
// network and a login to npm. A version that did not get out is listed from its Git commit, which is
// how every version was listed before npm, and still installs; `node scripts/publish-npm.mjs` finishes
// it once the cause is fixed.
//
// The commit message matters as much as the code: "Release 0.2.20" alone tells nobody what changed, so
// the description is required. It goes under the version line, and the release commit's subject stays
// "Release x.y.z" because scripts/dsh-market.mjs and the tag both find releases by that subject.
//
// A release is "the work plus its version number", so step 4 commits the whole working tree rather
// than the version files alone. Runtime data (identity, settings, peers, inbox, outbox, the control
// token, logs) is kept out of the repository by .gitignore, which also ignores the plugin's default
// data directory as a whole; step 4 checks that nothing under it was staged.
//
// It never pushes. Zero dependencies (node:* only), like the rest of the project.

import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { PACKAGE } from "./dsh-market.mjs";
import { PublishError, publishNpm } from "./publish-npm.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TEST_DIR = join(ROOT, "tests");

// The version is declared in six files: [file, how to rewrite its text].
// The README and the skill name versions in prose ("0.2.0 changed the protocol"); those stay.
// Root marketplace.json is the catalog ZCode reads when the repository is added as a GitHub
// marketplace; plugins/marketplace.json is the one packed into the local zip. They must agree.
const VERSION_SOURCES = [
  ["plugins/marketplace.json", (text, next, current) => replaceOnce(text, `"version": "${current}"`, `"version": "${next}"`)],
  ["marketplace.json", (text, next, current) => replaceOnce(text, `"version": "${current}"`, `"version": "${next}"`)],
  ["plugins/zcode-net-chat/.zcode-plugin/plugin.json", (text, next, current) => replaceOnce(text, `"version": "${current}"`, `"version": "${next}"`)],
  ["plugins/dsh-netchat/package.json", (text, next, current) => replaceOnce(text, `"version": "${current}"`, `"version": "${next}"`)],
  ["plugins/zcode-net-chat/core/consts.mjs", (text, next, current) => replaceOnce(text, `export const VERSION = "${current}";`, `export const VERSION = "${next}";`)],
  // The panel's version is in its source; the built ui/panel.html follows it (rebuilt below).
  ["plugins/zcode-net-chat/ui/src/version.js", (text, next, current) => replaceOnce(text, `version: "${current}"`, `version: "${next}"`)],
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
const known = ["patch", "minor", "major", "--no-pack", "--no-test", "--no-publish"];
// The argument after -m / --message is the description, whatever it says; it is checked below.
const messageAt = args.findIndex((arg) => arg === "-m" || arg === "--message");
const isDescription = (arg, index) => index === messageAt + 1;
const isSwitch = (arg) => ["--no-pack", "--no-test", "--no-publish"].includes(arg);
const unknown = args.filter((arg, index) => !known.includes(arg) && arg !== "-m" && arg !== "--message" && !isDescription(arg, index));
if (unknown.length) fail(`unknown argument(s): ${unknown.join(", ")}. Use patch | minor | major, -m "<description>", and optionally --no-pack / --no-test / --no-publish.`);
const levels = args.filter((arg, index) => !isSwitch(arg) && arg !== "-m" && arg !== "--message" && !isDescription(arg, index));
if (levels.length > 1) fail(`choose one of patch, minor or major, not ${levels.join(" and ")}`);
const PART = levels[0] ?? "patch";
const PACK = !args.includes("--no-pack");
const RUN_TESTS = !args.includes("--no-test");
// What goes to npm is what the packer stages, so without the pack there is nothing to publish.
const PUBLISH = PACK && !args.includes("--no-publish");

// What the release does, in the user's words. Read before anything is touched, so a missing one is
// refused before the test suite runs.
if (messageAt === -1) {
  fail(`say what this release changes: node scripts/release.mjs -m "<description>". The commit message is the record of what a version did, and "Release x.y.z" alone says nothing.`);
}
const DESCRIPTION = (args[messageAt + 1] ?? "").trim();
if (!DESCRIPTION || DESCRIPTION.startsWith("-")) {
  fail("-m needs the description right after it, in quotes: node scripts/release.mjs -m \"<description>\"");
}

// ---- 1. there must be something to release -----------------------------------------------------------------

const manifest = relative(ROOT, join(ROOT, "plugins", "zcode-net-chat", ".zcode-plugin", "plugin.json"));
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
// The panel is built from ui/src into the one ui/panel.html both hosts ship; it carries the
// version, so it is built again now that the version moved. node_modules has to be there
// (npm install at the repository root); a missing one stops the release before anything is committed.
execFileSync(process.execPath, [join(ROOT, "scripts", "build-panel.mjs")], { cwd: ROOT, stdio: "inherit" });
git("add", "--", ...VERSION_SOURCES.map(([file]) => file), "plugins/zcode-net-chat/ui/panel.html");

// The message says which it was, so that a release made without the suite is never mistaken for
// one that passed it. The subject stays "Release x.y.z" (the dsh market script and the tags find
// releases by it); what the release does goes under it.
const how = RUN_TESTS ? "" : "\n\nMade WITHOUT running the test suite (--no-test).";
git("commit", "-q", "-m", `Release ${next}\n\n${DESCRIPTION}${how}`);
const releaseCommit = git("rev-parse", "HEAD");
const committed = git("show", "--stat", "--format=", "HEAD").split("\n").filter((line) => line.includes("|")).length;
console.log(`release: committed ${releaseCommit.slice(0, 7)} (${committed} file${committed === 1 ? "" : "s"}, including the version)`);

// ---- 5. package ---------------------------------------------------------------------------------------------

if (PACK) {
  execFileSync(process.execPath, [join(ROOT, "scripts", "pack.mjs")], { cwd: ROOT, stdio: "inherit" });
} else {
  console.log("release: skipped packaging (--no-pack), and with it the npm publish");
}

// ---- 6. publish to npm --------------------------------------------------------------------------------------
//
// The one step whose failure does not stop the release. A version that is not on npm is listed from
// its Git commit, which is how every version was listed before npm, and installs just the same; what
// is missing until scripts/publish-npm.mjs has run is dsh's own update check for this version.
let fromNpm = false;
if (PUBLISH) {
  try {
    const { state } = publishNpm();
    fromNpm = true;
    console.log(`release: ${PACKAGE}@${next} ${state === "already" ? "was on npm already, and is recorded now" : "is on npm"}`);
  } catch (error) {
    console.error(`release: NOT published to npm: ${error instanceof PublishError ? error.message : (error.stack ?? String(error))}`);
    console.error("release: the version is listed from its Git commit instead. Once the cause is fixed, node scripts/publish-npm.mjs publishes it and lists it from npm.");
  }
} else {
  console.log(`release: skipped the npm publish (--no-publish); ${next} is listed from its Git commit`);
}

// ---- 7. list the release in the dsh plugin market -----------------------------------------------------------
//
// The index pins each version to its release commit, which only exists now. The index is a second
// commit on purpose: the release commit is what the tag and the index point at, so it must not
// contain the index that points at it.
if (spawnSync(process.execPath, [join(ROOT, "scripts", "dsh-market.mjs")], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).status !== 0) {
  fail(`release ${next} is committed, but dsh-market/index.json could not be regenerated; run node scripts/dsh-market.mjs and commit it by hand.`);
}
// The record of what is on npm (scripts/publish-npm.mjs) is committed with the index it decides.
if (git("status", "--porcelain", "--", "dsh-market") !== "") {
  git("add", "--", "dsh-market");
  git("commit", "-q", "-m", `dsh market: list ${next}\n\nRegenerated by scripts/dsh-market.mjs: ${next} ${fromNpm ? `on npm as ${PACKAGE}@${next}` : `pinned to release commit ${releaseCommit}`}.`);
  console.log(`release: dsh market index lists ${next}${fromNpm ? " from npm" : ""} (${git("rev-parse", "--short", "HEAD")})`);
}

console.log(`release: done. ${next} is committed locally${fromNpm ? " and on npm" : ""}; it has not been pushed.`);
