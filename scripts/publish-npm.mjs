#!/usr/bin/env node
// Publish the dsh package to npm, and list the version in the dsh market as an npm package.
//
//   node scripts/publish-npm.mjs            publish this version, record it, regenerate the index
//   node scripts/publish-npm.mjs --check    say whether this version is on npm; change nothing
//
// scripts/release.mjs calls this right after a release is committed and packed, unless told
// --no-publish. Run it by hand for a release that went out without the publish: nobody was logged in
// to npm at the time, or there was no network.
//
// Why npm. dsh's plugin manager checks for newer versions, and offers "更新到 x.y.z", only for a
// package it installed from a registry by name: it asks the registry itself. A version installed
// from a Git commit, which is how the market listed every version before npm, only shows as outdated
// in "发现", and is upgraded by installing another version from the entry page by hand. So a version
// that is on npm is listed as `dsh-netchat@<version>`, and dsh does the checking and the updating.
//
// What is published: the copy scripts/pack.mjs staged under dist/stage/, so that `shared/` is in it;
// and only for a version whose "Release x.y.z" commit exists and whose sources are unchanged since,
// because npm keeps what it is given. What goes out is what the release commit holds.
//
// npm is addressed at its own registry whatever this machine's npm is configured to use: a mirror
// such as npmmirror only serves what npm already has.
//
// A publish that succeeded is recorded in dsh-market/npm.json, and the market index is regenerated
// from that record. One that failed records nothing: the version stays listed from its Git commit and
// installs as before, and running this again picks up where it stopped.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { PACKAGE, PUBLISHED, readPublished } from "./dsh-market.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/** npm's own registry; the login for it is kept apart from whatever registry npm here uses by default. */
const REGISTRY = "https://registry.npmjs.org/";
/** What the package is made of: the dsh plugin, and the parts of the ZCode plugin copied into shared/. */
const SOURCES = ["plugins/dsh-netchat", ...["core", "mcp", "ui", "skills"].map((part) => `plugins/zcode-net-chat/${part}`)];

/** Why the version could not be published, in words for the person releasing. */
export class PublishError extends Error {}

function git(...gitArgs) {
  return execFileSync("git", gitArgs, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Runs npm. On Windows npm is a .cmd, which starts only through a shell; there its arguments with spaces are quoted. */
function npm(args, { interactive = false } = {}) {
  const windows = process.platform === "win32";
  return spawnSync(windows ? "npm.cmd" : "npm", windows ? args.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)) : args, {
    cwd: ROOT, encoding: "utf8", shell: windows, stdio: interactive ? "inherit" : ["ignore", "pipe", "pipe"],
  });
}

/** The last lines of what a command printed, which is where it says why it failed. */
function tailOf(output) {
  return output.trim().split("\n").slice(-5).join("\n");
}

const currentVersion = () => JSON.parse(readFileSync(join(ROOT, "plugins", "dsh-netchat", "package.json"), "utf8")).version;

/** The directory scripts/pack.mjs staged for `version`, once it is seen to be this package at that version. */
function stagedPackage(version) {
  const dir = join(ROOT, "dist", "stage", `${PACKAGE}-v${version}`, "package");
  if (!existsSync(join(dir, "package.json"))) throw new PublishError(`nothing is staged for ${version} under ${relative(ROOT, dir)}: run node scripts/pack.mjs first`);
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  if (manifest.name !== PACKAGE || manifest.version !== version) throw new PublishError(`the staged package is ${manifest.name}@${manifest.version}, not ${PACKAGE}@${version}: run node scripts/pack.mjs again`);
  return dir;
}

/** Whether `version` of the package is on the registry. */
function onNpm(version) {
  const view = npm(["view", `${PACKAGE}@${version}`, "version", "--registry", REGISTRY]);
  if (view.status === 0 && view.stdout.trim() !== "") return true;
  // E404 is npm's answer for a version that is not there. Anything else means npm could not ask.
  if (/\bE404\b/.test(view.stderr)) return false;
  throw new PublishError(`npm could not look up ${PACKAGE}@${version} on ${REGISTRY}:\n${tailOf(view.stderr || view.stdout)}`);
}

/** Rewrites dsh-market/index.json from the record, so that `version` is listed from npm. */
function regenerate(version) {
  const run = spawnSync(process.execPath, [join(ROOT, "scripts", "dsh-market.mjs")], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (run.status !== 0) throw new PublishError(`${PACKAGE}@${version} is on ${REGISTRY}, but dsh-market/index.json could not be regenerated:\n${tailOf(run.stderr || run.stdout)}\nRun node scripts/dsh-market.mjs when it is fixed.`);
  console.log(`publish: ${run.stdout.trim()}`);
}

/**
 * Publishes this version of the dsh package, records it, and regenerates the market index. Says what
 * it found in `state`: "published" (put on npm now), "already" (was on npm, and is only recorded
 * now), or "recorded" (there was nothing to do). Throws a PublishError when the version could not go
 * out; nothing is recorded then.
 */
export function publishNpm() {
  const version = currentVersion();
  const dir = stagedPackage(version);
  const release = git("log", "--format=%H", `--grep=^Release ${version}$`, "-E").split("\n")[0];
  if (!release) throw new PublishError(`there is no "Release ${version}" commit yet: a version goes to npm only once it is released (node scripts/release.mjs)`);
  const changed = git("diff", "--name-only", release, "--", ...SOURCES).split("\n").filter(Boolean);
  if (changed.length) {
    throw new PublishError(`the package's sources differ from the release commit ${release.slice(0, 7)}:\n${changed.map((file) => `  ${file}`).join("\n")}\nWhat goes to npm must be what the release holds. Commit or undo the change first.`);
  }

  const record = readPublished();
  let state = "recorded";
  if (!Object.hasOwn(record, version)) {
    const who = npm(["whoami", "--registry", REGISTRY]);
    if (who.status !== 0 || who.stdout.trim() === "") {
      throw new PublishError(`not logged in to ${REGISTRY}. Log in first:\n\n  npm login --registry ${REGISTRY}\n\nThe login is kept for that registry alone; the npm in use day to day is not changed.`);
    }
    if (onNpm(version)) {
      state = "already";
    } else {
      // Shown as it happens: npm asks for a one-time code here when the account has one.
      const publish = npm(["publish", dir, "--registry", REGISTRY, "--access", "public"], { interactive: true });
      if (publish.status !== 0) throw new PublishError("npm publish did not succeed. Nothing is recorded: the version stays listed from its Git commit, and installs as before.");
      state = "published";
    }
    record[version] = new Date().toISOString();
    writeFileSync(PUBLISHED, `${JSON.stringify({ package: PACKAGE, registry: REGISTRY, published: record }, null, 2)}\n`);
    console.log(`publish: recorded ${version} in ${relative(ROOT, PUBLISHED)}`);
  }
  regenerate(version);
  return { version, state };
}

if (process.argv[1] && join(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.includes("--check")) {
      const version = currentVersion();
      const listed = Object.hasOwn(readPublished(), version) ? "npm" : "its Git commit";
      const on = onNpm(version);
      console.log(`publish: ${PACKAGE}@${version} ${on ? "is" : "is not"} on ${REGISTRY}; the market lists it from ${listed}`);
      process.exit(on && listed === "npm" ? 0 : 1);
    }
    const { version, state } = publishNpm();
    const said = {
      published: `published ${PACKAGE}@${version} to ${REGISTRY}`,
      already: `${PACKAGE}@${version} was on ${REGISTRY} already; it is recorded now`,
      recorded: `${PACKAGE}@${version} is on ${REGISTRY}, and recorded as such`,
    };
    console.log(`publish: ${said[state]}`);
  } catch (error) {
    console.error(`publish: ${error instanceof PublishError ? error.message : (error.stack ?? String(error))}`);
    process.exit(1);
  }
  // Run by hand, this commits what it changed. scripts/release.mjs, which calls it, commits for it.
  if (git("status", "--porcelain", "--", "dsh-market") !== "") {
    git("add", "--", "dsh-market");
    git("commit", "-q", "-m", `dsh market: list ${currentVersion()} from npm\n\n${PACKAGE}@${currentVersion()} is on ${REGISTRY}; recorded by scripts/publish-npm.mjs.`);
    console.log(`publish: committed ${git("rev-parse", "--short", "HEAD")}. It has not been pushed.`);
  }
}
