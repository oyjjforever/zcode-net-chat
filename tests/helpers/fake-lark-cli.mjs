// A stand-in for `lark-cli`, enough of it for the Feishu bridge tests. It speaks the same
// command line and prints the same shapes as the real CLI (checked against `--help` and the
// lark-im / lark-event skill docs), driven by three files in FAKE_LARK_DIR:
//
//   configured      present → `auth status` says configured; absent → the not_configured envelope
//   events.ndjson   lines appended here are emitted by `event consume` as they arrive
//   sent.ndjson     every `+messages-send` is appended here as {userId, text, markdown, file}
import { appendFileSync, existsSync, readFileSync, watchFile } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const dir = process.env.FAKE_LARK_DIR;
const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const out = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const fail = (subtype, message, hint) => {
  process.stderr.write(`${JSON.stringify({ ok: false, error: { type: "config", subtype, message, hint } })}\n`);
  process.exit(3);
};
const configured = () => Boolean(dir) && existsSync(join(dir, "configured"));
const readStdin = () =>
  new Promise((resolve) => {
    let text = "";
    createInterface({ input: process.stdin })
      .on("line", (line) => (text += `${line}\n`))
      .on("close", () => resolve(text));
  });

if (args[0] === "auth" && args[1] === "status") {
  if (!configured()) fail("not_configured", "not configured", "run `lark-cli config init --new` in the background");
  out({ ok: true, data: { brand: "feishu", identity: "bot" } });
} else if (args[0] === "event" && args[1] === "consume") {
  if (!configured()) fail("not_configured", "not configured");
  const file = join(dir, "events.ndjson");
  let offset = existsSync(file) ? readFileSync(file).length : 0;
  process.stderr.write(`[event] ready event_key=${args[2]}\n`);
  const poll = () => {
    if (!existsSync(file)) return;
    const text = readFileSync(file, "utf8");
    if (text.length <= offset) return;
    const fresh = text.slice(offset);
    offset = text.length;
    for (const line of fresh.split("\n")) if (line.trim()) process.stdout.write(`${line.trim()}\n`);
  };
  watchFile(file, { interval: 100 }, poll);
  setInterval(poll, 100);
  // The real CLI treats stdin EOF as the end of an unbounded consume.
  createInterface({ input: process.stdin }).on("close", () => process.exit(0));
} else if (args[0] === "im" && args[1] === "+messages-send") {
  const wantsStdin = (value) => value === "@-";
  const stdin = wantsStdin(flag("--text")) || wantsStdin(flag("--markdown")) ? await readStdin() : "";
  const record = {
    userId: flag("--user-id"),
    text: wantsStdin(flag("--text")) ? stdin : flag("--text"),
    markdown: wantsStdin(flag("--markdown")) ? stdin : flag("--markdown"),
    file: flag("--file"),
  };
  appendFileSync(join(dir, "sent.ndjson"), `${JSON.stringify(record)}\n`);
  out({ ok: true, data: { message_id: `om_sent_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` } });
} else if (args[0] === "im" && args[1] === "+messages-resources-download") {
  const output = flag("--output");
  if (output) appendFileSync(output, `fake ${flag("--file-key")}`);
  out({ ok: true, data: { path: output } });
} else {
  fail("invalid_argument", `fake lark-cli does not know ${args.join(" ")}`);
}
