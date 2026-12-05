// Where NetChat keeps its records on this machine, whichever host is running it.
//
// The ZCode plugin and the DeepSeek Harness plugin share one LAN service (one fixed port, one
// rendezvous file), so they must share one set of records too. Each used to pick a directory of
// its own: the ZCode plugin one under its own data path, the dsh plugin ~/.dsh/netchat. Whichever
// host started first owned the service and showed the panel its own directory — which, for the
// one that had just been installed, was empty, and the user's history looked gone.
//
// So the directory is now fixed and belongs to neither host: ~/.netchat. The first time a host
// finds it without records, it copies them from wherever an older version left them (copy, not
// move: the old files stay in place, so nothing is lost if this goes wrong).
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import * as C from "./consts.mjs";

/** The files that make up the records. The control token and the log are not among them. */
export const RECORD_FILES = ["identity.json", "settings.json", "peers.json", "hidden.json", "inbox.json", "outbox.json", "seen.json", "projects.json"];

/**
 * Where the records live. Tests get a directory of their own, like their ports, and the suite
 * can point a process at a private one with NETCHAT_DATA_DIR — read only in test mode, so no
 * setting can pull a real installation's records somewhere else.
 */
export function sharedDataDir() {
  if (C.TEST_MODE) return process.env.NETCHAT_DATA_DIR?.trim() || join(homedir(), ".netchat-test");
  return join(homedir(), ".netchat");
}

/**
 * Where earlier versions kept the records: the dsh plugin's own directory, and every ZCode
 * plugin data directory that carries this plugin's name (the name carries the marketplace it
 * was installed from, so it is matched by prefix). `home` is the user's home directory.
 *
 * In the suite only directories ending in "-test" are considered, as the shared directory does:
 * a test makes its own under that name and never finds — let alone copies — a real
 * installation's records.
 */
export function legacyDataDirs(home = homedir()) {
  const dirs = [join(home, ".dsh", C.TEST_MODE ? "netchat-test" : "netchat")];
  const zcodeData = join(home, ".zcode", "cli", "plugins", "data");
  if (existsSync(zcodeData)) {
    // The plain name, with or without the suite's suffix, or the marketplace-qualified one.
    const ours = (name) => name === "zcode-net-chat" || name === "zcode-net-chat-test" || name.startsWith("zcode-net-chat@");
    for (const name of readdirSync(zcodeData)) {
      if (!ours(name)) continue;
      if (C.TEST_MODE && !name.endsWith("-test")) continue;
      if (existsSync(join(zcodeData, name))) dirs.push(join(zcodeData, name));
    }
  }
  return dirs;
}

const countRecords = (dir) => {
  let count = 0;
  for (const name of ["inbox.json", "outbox.json"]) {
    try {
      const items = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (Array.isArray(items)) count += items.length;
    } catch {
      // Missing or unreadable: counts as nothing.
    }
  }
  return count;
};

/**
 * Makes sure the shared directory holds records, copying them from an older location the first
 * time. Returns what was done, for the log.
 *
 * Nothing is copied once the shared directory has an inbox: from then on it is the one that
 * counts, and the older copies are left behind (they only go stale).
 */
export function ensureSharedRecords(dir = sharedDataDir(), home = homedir()) {
  mkdirSync(dir, { recursive: true });
  if (existsSync(join(dir, "inbox.json"))) return { dir, migratedFrom: null };
  // A directory the suite named is that test's own; it is not filled from anywhere.
  if (C.TEST_MODE && process.env.NETCHAT_DATA_DIR?.trim() === dir) return { dir, migratedFrom: null };
  const candidates = legacyDataDirs(home).filter((legacy) => existsSync(join(legacy, "inbox.json")));
  if (!candidates.length) return { dir, migratedFrom: null };
  // Both older locations can have records (a machine that ran both hosts for a while). The one
  // with more tasks is taken; they are not merged, as the same task can be in both.
  const source = candidates.map((legacy) => ({ legacy, count: countRecords(legacy) })).sort((a, b) => b.count - a.count)[0].legacy;
  for (const name of RECORD_FILES) {
    const from = join(source, name);
    const target = join(dir, name);
    // Never overwrite: the directory held no inbox, but a file may exist all the same.
    if (existsSync(from) && !existsSync(target)) copyFileSync(from, target);
  }
  return { dir, migratedFrom: source };
}
