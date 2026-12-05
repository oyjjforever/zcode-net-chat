import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ensureSharedRecords, legacyDataDirs, RECORD_FILES, sharedDataDir } from "../plugins/zcode-net-chat/core/datadir.mjs";
import { requireTestMode } from "./helpers/env.mjs";

// Refuses to run unless NETCHAT_TEST_PORTS has moved the suite off the real installation.
requireTestMode();

// The records live in one directory whoever runs the service. Two hosts used to keep one each,
// and whichever started first showed the panel its own — empty, for a host just installed, so
// the history looked gone. These tests stand in for the user's home directory with a temp one.

/** A fake home: the two older locations, each with the given number of tasks. In the suite the
 *  older locations carry the same "-test" suffix as the shared directory, so a test never
 *  matches a real installation's records. */
function fakeHome(t, { zcode = 0, dsh = 0 } = {}) {
  const home = mkdtempSync(join(tmpdir(), "netchat-test-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const write = (dir, count, tag) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "inbox.json"), JSON.stringify(Array.from({ length: count }, (_, index) => ({ id: `msg_${tag}${index}`, kind: "task" }))));
    writeFileSync(join(dir, "outbox.json"), JSON.stringify([{ id: `msg_out_${tag}`, kind: "task" }]));
    writeFileSync(join(dir, "identity.json"), JSON.stringify({ id: `nc_${tag}`, name: tag }));
    writeFileSync(join(dir, "control.json"), JSON.stringify({ token: `${tag}-token` }));
  };
  // The ZCode plugin's data path as the host names it: the plugin id with the marketplace.
  const zcodeDir = join(home, ".zcode", "cli", "plugins", "data", "zcode-net-chat@dev-market-test");
  if (zcode) write(zcodeDir, zcode, "z");
  if (dsh) write(join(home, ".dsh", "netchat-test"), dsh, "d");
  return { home, zcodeDir };
}

const records = (dir) => JSON.parse(readFileSync(join(dir, "inbox.json"), "utf8"));

test("the records have one directory, the same for every host, apart from the suite's own", () => {
  // In the suite the directory is a separate one, so a test never touches a real ~/.netchat.
  assert.match(sharedDataDir(), /\.netchat-test$/);
});

test("with nothing older to copy, the shared directory is simply created empty", (t) => {
  const { home } = fakeHome(t);
  const dir = join(home, "shared");
  const result = ensureSharedRecords(dir, home);
  assert.equal(result.migratedFrom, null);
  assert.ok(existsSync(dir));
  assert.equal(existsSync(join(dir, "inbox.json")), false);
});

test("a host that finds no records copies them from the ZCode plugin's directory, leaving it in place", (t) => {
  const { home, zcodeDir } = fakeHome(t, { zcode: 3 });
  const dir = join(home, "shared");
  const result = ensureSharedRecords(dir, home);
  assert.equal(result.migratedFrom, zcodeDir);
  assert.equal(records(dir).length, 3, "the inbox came across");
  assert.equal(JSON.parse(readFileSync(join(dir, "identity.json"), "utf8")).id, "nc_z", "the identity came across too: it is who this machine is");
  assert.equal(existsSync(join(dir, "control.json")), false, "the control token is per process and starts anew");
  assert.equal(records(zcodeDir).length, 3, "the old files are copied, not moved");
});

test("when both older locations have records, the one with more tasks is taken", (t) => {
  const { home } = fakeHome(t, { zcode: 2, dsh: 5 });
  const dir = join(home, "shared");
  const result = ensureSharedRecords(dir, home);
  assert.equal(result.migratedFrom, join(home, ".dsh", "netchat-test"));
  assert.equal(records(dir).length, 5);
});

test("once the shared directory has records, nothing is copied over them", (t) => {
  const { home } = fakeHome(t, { zcode: 4 });
  const dir = join(home, "shared");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "inbox.json"), JSON.stringify([{ id: "msg_mine", kind: "task" }]));
  const result = ensureSharedRecords(dir, home);
  assert.equal(result.migratedFrom, null);
  assert.deepEqual(records(dir).map((item) => item.id), ["msg_mine"]);
});

test("only this plugin's directories are looked at, under either name the ZCode host gives", (t) => {
  const { home } = fakeHome(t, { zcode: 1 });
  const data = join(home, ".zcode", "cli", "plugins", "data");
  mkdirSync(join(data, "other-plugin@market"));
  mkdirSync(join(data, "other-plugin@market-test"));
  mkdirSync(join(data, "zcode-net-chat-test"));
  // A real installation's directory, without the suite's suffix: in the suite it is not ours to touch.
  mkdirSync(join(data, "zcode-net-chat@dev-real"));
  const found = legacyDataDirs(home).map((dir) => dir.slice(home.length));
  assert.ok(found.includes(join("/.zcode/cli/plugins/data/zcode-net-chat@dev-market-test")), "the marketplace-qualified name");
  assert.ok(found.includes(join("/.zcode/cli/plugins/data/zcode-net-chat-test")), "the plain name");
  assert.ok(!found.some((dir) => dir.includes("other-plugin")), "another plugin's directory is not ours");
  assert.ok(!found.some((dir) => dir.endsWith("zcode-net-chat@dev-real")), "a real installation's directory is left alone by the suite");
  assert.equal(RECORD_FILES.includes("control.json"), false);
  // The names directories go by are records too: they are what the next start reads.
  for (const name of ["hidden.json", "projects.json"]) assert.ok(RECORD_FILES.includes(name), `${name} is one of the records`);
});
