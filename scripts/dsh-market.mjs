#!/usr/bin/env node
// Write the DeepSeek Harness plugin market index: dsh-market/index.json
//
//   node scripts/dsh-market.mjs            regenerate from the git history
//   node scripts/dsh-market.mjs --check    verify the committed file is current, change nothing
//
// dsh's "Discover" page reads one JSON file per market (format 1 of the plugin market index, validated by
// @deepseek-ai/dsh-plugin-market-index). Every plugin version names where to install it from: an npm
// package, or a Git repository pinned to a full 40-hex commit SHA, with an optional `path` for a package
// that lives in a subdirectory.
//
// Which of the two a version gets is dsh-market/npm.json. It lists the versions that are on npm, written
// by scripts/publish-npm.mjs as each one is published; every other version is one "Release x.y.z" commit
// of this repository, pinned by its SHA, with path plugins/dsh-netchat. The difference is what dsh can do
// with the plugin afterwards: its plugin manager checks for newer versions, and offers "更新到 x.y.z",
// only for a package it installed from a registry by name. A version installed from a Git commit can be
// detected as outdated, and upgraded only by installing another version by hand.
//
// The record fails safe: a version is listed from npm only once its publish has succeeded. Until then it
// is listed from its commit and installs as it always did.
//
// The SHA of a release only exists once that release is committed, so the index is always one step behind:
// scripts/release.mjs commits the release first, then runs this script and commits the index as a second
// commit ("dsh market: list x.y.z"). A version whose commit is not on the remote yet is listed all the
// same; it installs once the push lands, which the release does right after.
//
// Zero dependencies (node:* only), like the rest of the project.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const INDEX = join(ROOT, "dsh-market", "index.json");
/** The versions that are on npm, `{ version: time }`, under the package's name. Absent before the first publish. */
const PUBLISHED = join(ROOT, "dsh-market", "npm.json");
const PACKAGE_DIR = "plugins/dsh-netchat";
const PACKAGE = "dsh-netchat";
const REPOSITORY_URL = "https://github.com/oyjjforever/zcode-net-chat";
/**
 * The oldest version the market lists. A "Release x.y.z" commit is made for every version cut
 * locally, but only some of them are published: a tag, a GitHub Release and a pushed commit. An
 * entry whose commit is not on the remote cannot be installed, and one nobody published should not
 * be offered. 0.3.13 is the first release published after 0.2.20 (which the market predates, and
 * which carried no dsh package anyone installs from Git); 0.3.0 to 0.3.12 were never published.
 */
const FIRST_LISTED = "0.3.13";

function git(...gitArgs) {
  return execFileSync("git", gitArgs, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** The releases that carry the dsh package, newest first: `{ version, commit, time, engines }`. */
function releases() {
  // %x01 separates fields so a subject containing a space or a tab cannot shift the columns.
  const lines = git("log", "--format=%H%x01%cI%x01%s", "--grep=^Release [0-9]", "-E").split("\n").filter(Boolean);
  const found = [];
  for (const line of lines) {
    const [commit, time, subject] = line.split("\x01");
    const version = subject.match(/^Release (\d+\.\d+\.\d+)/)?.[1];
    if (!version) continue;
    // Only a release that carries the dsh package can be installed from it. The package exists since
    // 0.2.11; listing an earlier commit would offer an entry that fails on install. Its engine range
    // is read from that commit's own manifest, so an old entry keeps saying what it accepted then.
    let manifest;
    try {
      manifest = JSON.parse(git("show", `${commit}:${PACKAGE_DIR}/package.json`));
    } catch {
      continue;
    }
    found.push({ commit, time, version, engines: manifest.dsh?.engines?.dsh });
  }
  // Only what was published (see FIRST_LISTED).
  const listed = found.filter((release) => compareVersions(release.version, FIRST_LISTED) >= 0);
  if (!listed.length) {
    throw new Error(`dsh-market: no release at or above ${FIRST_LISTED} carries the dsh package; nothing to list`);
  }
  // git log walks from the newest commit; a version can be released out of order only by hand, and
  // then the version number, not the commit time, is what "newest" means to a reader.
  return listed.sort((a, b) => compareVersions(b.version, a.version));
}

/** Numeric comparison of two `major.minor.patch` versions. */
function compareVersions(a, b) {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] - right[i];
  return 0;
}

/** Unix seconds, which is what the index's `publishTimestamp` is. */
const unixSeconds = (iso) => Math.floor(Date.parse(iso) / 1000);

/**
 * The versions that are on npm, `{ version: time }` (see the header). `{}` when there is no record
 * yet. A record that is there but cannot be read stops everything: going on without it would list
 * every version from Git again, and a version that is on npm must not go back to that.
 */
function readPublished(file = PUBLISHED) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw new Error(`dsh-market: ${file} cannot be read: ${error.message}`);
  }
  let record;
  try {
    record = JSON.parse(text);
  } catch (error) {
    throw new Error(`dsh-market: ${file} is not JSON: ${error.message}`);
  }
  const published = record?.published;
  if (record?.package !== PACKAGE || !published || typeof published !== "object" || Array.isArray(published)
    || !Object.values(published).every((time) => typeof time === "string" && time.trim() !== "")) {
    throw new Error(`dsh-market: ${file} must be {"package": "${PACKAGE}", "published": {"<version>": "<time>"}}`);
  }
  return published;
}

export function buildIndex(releaseList, published = {}) {
  // One entry per version, newest first, which is the order the format expects and what a reader wants;
  // dsh sorts by SemVer precedence itself as well.
  const versions = releaseList.map((release) => ({
    version: release.version,
    publishTimestamp: unixSeconds(release.time),
    // From npm once it is there, which is what makes the plugin updatable in dsh; from its commit before.
    source: Object.hasOwn(published, release.version) ? { type: "npm" } : { type: "git", url: REPOSITORY_URL, commit: release.commit, path: PACKAGE_DIR },
    ...(release.engines ? { engines: { dsh: release.engines } } : {}),
  }));
  return {
    format: 1,
    title: { "zh-cn": "NetChat 局域网 Agent", en: "NetChat LAN Agents" },
    description: {
      "zh-cn": "发现同一局域网里的同事 Agent，把任务转交过去；对方在本机新建会话执行，执行中的提问在线程里往返。与 ZCode 版 NetChat 互通。",
      en: "Discover other agents on your LAN and hand tasks to them; each runs in a new session on the recipient's machine, with questions and answers in the task's thread. Interoperates with the ZCode NetChat plugin.",
    },
    metadata: {
      categories: { collaboration: { title: { "zh-cn": "协作", en: "Collaboration" } } },
    },
    plugins: [
      {
        name: PACKAGE,
        title: { "zh-cn": "NetChat 局域网 Agent", en: "NetChat LAN Agents" },
        description: {
          "zh-cn": "把需求转交给局域网内同事的 Agent：发现、发任务、在任务线程里问答。与 ZCode 版 NetChat 共用核心，两边互相可见、互发任务。",
          en: "Hand work to other agents on the LAN: discover them, send tasks, and ask and answer questions in each task's thread. Shares its core with the ZCode NetChat plugin; the two see and message each other.",
        },
        author: "zcode-net-chat contributors",
        homepage: REPOSITORY_URL,
        repository: { url: REPOSITORY_URL, directory: PACKAGE_DIR },
        metadata: { category: "collaboration", keywords: ["lan", "agents", "局域网", "协作", "netchat"] },
        versions,
      },
    ],
  };
}

if (process.argv[1] && join(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes("--check");
  const releaseList = releases();
  if (!releaseList.length) {
    console.error("dsh-market: no \"Release x.y.z\" commits found; nothing to list");
    process.exit(1);
  }
  const published = readPublished();
  const text = `${JSON.stringify(buildIndex(releaseList, published), null, 2)}\n`;
  if (check) {
    const current = readFileSync(INDEX, "utf8");
    if (current !== text) {
      console.error(`dsh-market: ${join("dsh-market", "index.json")} is out of date; run node scripts/dsh-market.mjs`);
      process.exit(1);
    }
    console.log(`dsh-market: index is current (${releaseList.length} versions)`);
  } else {
    writeFileSync(INDEX, text);
    const onNpm = releaseList.filter((release) => Object.hasOwn(published, release.version)).length;
    console.log(`dsh-market: wrote dsh-market/index.json (${releaseList.length} versions, latest ${releaseList[0].version} at ${releaseList[0].commit.slice(0, 7)}; ${onNpm} from npm)`);
  }
}

export { INDEX, PUBLISHED, REPOSITORY_URL, PACKAGE, PACKAGE_DIR, readPublished };
