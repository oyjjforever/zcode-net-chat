import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileLogger } from "../plugins/zcode-net-chat/core/util.mjs";

test("the log is written from its first line, rotated once it grows, and never breaks what it logs for", async (t) => {
  // The size check came before the first write, on a file that was not there yet: statSync threw,
  // the throw was swallowed as every logging failure is, and nothing was ever written. So an
  // installation whose data directory was made afresh had no netchat.log at all (seen
  // 2026-12-18, on the machine whose Feishu cards were failing: there was nothing to read).
  const dir = mkdtempSync(join(tmpdir(), "netchat-test-logger-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "logs", "netchat.log");
  const logger = new FileLogger(file, 200);
  logger.info("service owned by extension");
  assert.ok(existsSync(file), "the file is there after the first line");
  assert.match(readFileSync(file, "utf8"), /^.+ \[info\] service owned by extension\n$/);

  // Then more lines than the limit holds: what does not fit is moved beside, and the log goes on.
  for (let i = 0; i < 20; i += 1) logger.info(`line ${i}`);
  assert.ok(existsSync(`${file}.1`), "rotated once it grew past the limit");
  assert.match(readFileSync(`${file}.1`, "utf8"), /\[info\] line \d+\n$/, "an earlier part of the log");
  assert.match(readFileSync(file, "utf8"), /line 19\n$/, "and it keeps being written after");

  // Where nothing can be written, the call still returns: logging is never what stops the plugin.
  new FileLogger(join(dir, "no<such>dir", "netchat.log")).error("cannot be written");
});
