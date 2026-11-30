// Feishu (飞书) as a way to reach this machine's agents from outside the LAN.
//
// Everything here goes through the official `lark-cli` (npm i -g @larksuite/cli), run as a child
// process: no Feishu protocol, no SDK, no dependency. The CLI owns the app credentials, the
// tokens and the WebSocket long connection; NetChat only reads what it prints and tells it what
// to send.
//
// The model is a direct chat between a Feishu user and the bot, one user at a time:
//
//   - A user writes to the bot in a p2p chat. The first time, that only puts them on the
//     "pending" list: binding is explicit, done by this machine's owner (panel or tool).
//     Once bound, every text they send becomes a task in the inbox, from "飞书:<name>".
//   - Receipts and questions on that task are sent back to the user's p2p chat. A reply that
//     answers a question (by `reply_to`, or by being the next message from that user) is filed
//     into the task's thread, so the executing session continues.
//   - Files and images they send are downloaded next to the records and named in the task body.
//
// Group chats are ignored on purpose: a group is many people, and a task has one author.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

import * as C from "./consts.mjs";
import { NetChatError, clip, describeError, nowIso, readJson, writeJsonAtomic } from "./util.mjs";

export const FEISHU_EVENT = "im.message.receive_v1";
export const FEISHU_FILE = "feishu.json";
/** Where a Feishu user appears in `from.name`; the open_id is in `from.id`. */
export const FEISHU_ROLE = "飞书";
const OPEN_ID = /^ou_[A-Za-z0-9]+$/;
const MESSAGE_ID = /^om_[A-Za-z0-9]+$/;
const RESOURCE_KEY = /^(img|file)_[A-Za-z0-9_]+$/;
const SEEN_LIMIT = 4000;

/** The message types whose `content` is a plain text body; everything else carries a resource or a summary. */
const TEXT_TYPES = new Set(["text", "post"]);

export function larkCliCommand(env = process.env) {
  // A test substitutes the binary; everything else runs the installed one.
  return env.NETCHAT_LARK_CLI?.trim() || "lark-cli";
}

/** The first executable named `command` on PATH, with its PATHEXT tried in order; null when none. */
function which(command, env) {
  const path = env?.PATH ?? env?.Path ?? process.env.PATH ?? "";
  const exts = process.platform === "win32" ? (env?.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean) : [""];
  for (const dir of path.split(process.platform === "win32" ? ";" : ":")) {
    for (const ext of exts) {
      const candidate = join(dir, `${command}${ext}`);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // Not there.
      }
    }
  }
  return null;
}

/** `spawn` arguments for the CLI: a script (a test's stand-in, or a wrapper) runs under this node. */
function larkSpawn(command, args, env) {
  if (/\.(mjs|cjs|js)$/i.test(command)) return { file: process.execPath, args: [command, ...args] };
  const found = which(command, env);
  if (found && !/\.(cmd|bat)$/i.test(found)) return { file: found, args };
  // A .cmd shim (npm's on Windows) needs a shell; so does a bare name that was not found.
  return { file: found ?? command, args, options: { shell: true } };
}

/** Runs lark-cli once and returns its parsed JSON, or the error envelope on stderr. */
export async function runLark(args, { cwd, timeoutMs = 30_000, input, env = process.env } = {}) {
  const command = larkCliCommand(env);
  return new Promise((resolve, reject) => {
    const { file, args: argv, options } = larkSpawn(command, args, env);
    const child = spawn(file, argv, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, ...(options ?? {}) });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new NetChatError("feishu_timeout", `lark-cli ${args.join(" ")} 没有在 ${timeoutMs / 1000}s 内返回`));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new NetChatError("feishu_cli_missing", `无法运行 lark-cli（${command}）：${describeError(error)}。请先执行 npx @larksuite/cli@latest install`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const parse = (text) => {
        try {
          return JSON.parse(text);
        } catch {
          return null;
        }
      };
      const out = parse(stdout.trim());
      const err = parse(stderr.trim());
      if (code === 0 && out && out.ok !== false) return resolve(out);
      const detail = err?.error ?? out?.error;
      reject(
        new NetChatError(
          detail?.subtype === "not_configured" ? "feishu_not_configured" : "feishu_cli_failed",
          detail?.message ?? (stderr.trim() || stdout.trim() || `lark-cli 退出码 ${code}`),
          detail ? { subtype: detail.subtype, hint: detail.hint } : {},
        ),
      );
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

/** What the CLI answers about the current setup, or why it cannot. */
export async function larkCliStatus(env = process.env) {
  try {
    const result = await runLark(["auth", "status", "--json"], { env, timeoutMs: 15_000 });
    return { cli: "ok", configured: result.ok !== false, detail: result };
  } catch (error) {
    if (error.code === "feishu_cli_missing") return { cli: "missing", configured: false, detail: error.message };
    if (error.code === "feishu_not_configured") return { cli: "ok", configured: false, detail: error.message };
    return { cli: "error", configured: false, detail: describeError(error) };
  }
}

/**
 * The records: who is bound, who is waiting to be, and which message ids were handled.
 * Kept in one file next to the other records, written atomically like them.
 */
export class FeishuBook {
  constructor(dir) {
    this.file = join(dir, FEISHU_FILE);
    this.data = { bindings: [], pending: [], seen: [] };
  }

  load() {
    const stored = readJson(this.file, null);
    if (stored && typeof stored === "object") {
      this.data = {
        bindings: Array.isArray(stored.bindings) ? stored.bindings.filter((entry) => OPEN_ID.test(entry?.openId ?? "")) : [],
        pending: Array.isArray(stored.pending) ? stored.pending.filter((entry) => OPEN_ID.test(entry?.openId ?? "")) : [],
        seen: Array.isArray(stored.seen) ? stored.seen.filter((id) => typeof id === "string") : [],
      };
    }
    return this;
  }

  save() {
    return writeJsonAtomic(this.file, this.data).catch((error) => console.error(`save feishu: ${describeError(error)}`));
  }

  bound(openId) {
    return this.data.bindings.find((entry) => entry.openId === openId) ?? null;
  }

  waiting(openId) {
    return this.data.pending.find((entry) => entry.openId === openId) ?? null;
  }

  /** Puts a user on the pending list, or refreshes their name if they are already there. */
  async notePending(openId, name) {
    const existing = this.waiting(openId);
    if (existing) {
      if (name && existing.name !== name) existing.name = name;
      return false;
    }
    this.data.pending.unshift({ openId, name: clip(name, C.MAX_NAME_CHARS) || openId, firstSeenAt: nowIso(), lastSeenAt: nowIso() });
    await this.save();
    return true;
  }

  async bind(openId, name = "") {
    const clean = clip(String(name ?? "").trim(), C.MAX_NAME_CHARS);
    const previous = this.bound(openId);
    const pending = this.waiting(openId);
    const entry = {
      openId,
      name: clean || previous?.name || pending?.name || openId,
      boundAt: previous?.boundAt ?? nowIso(),
      lastMessageAt: previous?.lastMessageAt ?? null,
    };
    this.data.bindings = [entry, ...this.data.bindings.filter((item) => item.openId !== openId)];
    this.data.pending = this.data.pending.filter((item) => item.openId !== openId);
    await this.save();
    return entry;
  }

  async unbind(openId) {
    const before = this.data.bindings.length;
    this.data.bindings = this.data.bindings.filter((item) => item.openId !== openId);
    this.data.pending = this.data.pending.filter((item) => item.openId !== openId);
    await this.save();
    return this.data.bindings.length < before;
  }

  async forgetPending(openId) {
    const before = this.data.pending.length;
    this.data.pending = this.data.pending.filter((item) => item.openId !== openId);
    if (this.data.pending.length !== before) await this.save();
    return this.data.pending.length < before;
  }

  seen(id) {
    return this.data.seen.includes(id);
  }

  remember(id) {
    if (this.data.seen.includes(id)) return false;
    this.data.seen.push(id);
    if (this.data.seen.length > SEEN_LIMIT) this.data.seen.splice(0, this.data.seen.length - SEEN_LIMIT);
    return true;
  }

  /** Resolves an open_id, or a bound name that matches exactly one binding. */
  resolve(query) {
    const needle = String(query ?? "").trim();
    if (!needle) throw new NetChatError("invalid_input", "需要飞书用户的 open_id 或已绑定的名字");
    const byId = this.data.bindings.find((entry) => entry.openId === needle);
    if (byId) return byId;
    const matches = this.data.bindings.filter((entry) => entry.name === needle || entry.name.toLowerCase() === needle.toLowerCase());
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new NetChatError("ambiguous_agent", `"${needle}" 匹配到 ${matches.length} 个飞书用户`, {
        candidates: matches.map((entry) => ({ openId: entry.openId, name: entry.name })),
      });
    }
    throw new NetChatError("not_found", `"${needle}" 不是已绑定的飞书用户`, {
      bindings: this.data.bindings.map((entry) => ({ openId: entry.openId, name: entry.name })),
    });
  }

  publicView() {
    const hide = (openId) => (openId.length > 10 ? `${openId.slice(0, 6)}…${openId.slice(-4)}` : openId);
    return {
      bindings: this.data.bindings.map((entry) => ({ openId: entry.openId, maskedOpenId: hide(entry.openId), name: entry.name, boundAt: entry.boundAt, lastMessageAt: entry.lastMessageAt })),
      pending: this.data.pending.map((entry) => ({ openId: entry.openId, maskedOpenId: hide(entry.openId), name: entry.name, firstSeenAt: entry.firstSeenAt })),
    };
  }
}

/**
 * Parses the `content` of a message event. The CLI renders most types to readable text; for a
 * file or an image the raw JSON with the resource key is kept so it can be downloaded.
 */
export function parseContent(messageType, content) {
  if (typeof content !== "string" || !content.trim()) return { text: "", resources: [] };
  if (TEXT_TYPES.has(messageType)) return { text: content.trim(), resources: [] };
  let parsed = null;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { text: content.trim(), resources: [] };
  }
  if (!parsed || typeof parsed !== "object") return { text: content.trim(), resources: [] };
  // A file names `file_key`; an image (and a sticker, which is an image) names `image_key`.
  const key = parsed.file_key ?? parsed.image_key;
  const name = parsed.file_name ?? "";
  const type = parsed.image_key ? "image" : parsed.file_key ? (/^img_/.test(parsed.file_key) || messageType === "image" || messageType === "sticker" ? "image" : "file") : null;
  const resources = key && RESOURCE_KEY.test(key) && type ? [{ key, type, name: typeof name === "string" ? name : "" }] : [];
  // A rendered description for non-text types comes as `title` / `text` in some shapes; keep what is there.
  const text = [parsed.title, parsed.text, parsed.caption].filter((part) => typeof part === "string" && part.trim()).join("\n").trim();
  return { text, resources };
}

/** Text of a question as the user reads it in Feishu, with the choices numbered. */
export function questionText(task, question) {
  const lines = [question.text];
  if (question.options?.length) {
    lines.push("", "回复编号或原文：");
    question.options.forEach((option, index) => lines.push(`${index + 1}. ${option}`));
  }
  return lines.join("\n");
}

/** Matches a user's reply to a numbered choice; a plain number picks that option. */
export function optionByText(text, options) {
  const needle = String(text ?? "").trim();
  if (!needle || !options?.length) return null;
  const exact = options.find((option) => option.trim().toLowerCase() === needle.toLowerCase());
  if (exact) return exact;
  if (/^\d{1,2}$/.test(needle)) {
    const index = Number(needle) - 1;
    if (index >= 0 && index < options.length) return options[index];
  }
  return null;
}

/**
 * The bridge: one `lark-cli event consume` child process, its events turned into inbox tasks.
 * It is owned by whoever owns the LAN service, so there is exactly one per machine.
 */
export class FeishuBridge {
  constructor({ dir, logger, onTask, onUnknown, onReply, onEvent, env = process.env }) {
    this.dir = dir;
    this.logger = logger;
    this.onTask = onTask;
    this.onUnknown = onUnknown;
    this.onReply = onReply;
    this.onEvent = onEvent;
    this.env = env;
    this.book = new FeishuBook(dir).load();
    this.child = null;
    this.state = "stopped";
    this.lastError = null;
    this.startedAt = null;
    this.restartTimer = null;
    this.stopping = false;
  }

  get attachmentsDir() {
    const dir = join(this.dir, "attachments");
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Sends a text / markdown / file message to a bound user's p2p chat as the bot. */
  async send(openId, { text = "", markdown = "", file = null } = {}) {
    if (!OPEN_ID.test(openId ?? "")) throw new NetChatError("invalid_input", "open_id 必须是 ou_ 开头的 id");
    const args = ["im", "+messages-send", "--as", "bot", "--user-id", openId];
    let cwd;
    if (file) {
      // The CLI refuses absolute local paths for --file; it accepts one relative to its cwd, and
      // paths under the user's home are within its allowed roots.
      cwd = join(file, "..");
      args.push("--file", file.slice(cwd.length + 1));
    } else if (markdown) {
      args.push("--markdown", "@-");
    } else {
      args.push("--text", "@-");
    }
    const input = file ? undefined : markdown || text;
    const result = await runLark(args, { cwd, input, env: this.env, timeoutMs: 60_000 });
    return { messageId: result?.data?.message_id ?? result?.message_id ?? null, raw: result };
  }

  /** Downloads a file or image from a message into the attachments directory. Returns the absolute path. */
  async download({ messageId, key, type, name }) {
    if (!MESSAGE_ID.test(messageId ?? "") || !RESOURCE_KEY.test(key ?? "")) return null;
    const safe = String(name ?? "").replace(/[\\/:*?"<>|\r\n]+/g, "_").slice(0, 80) || key;
    const output = join(this.attachmentsDir, `${messageId}_${safe}`);
    await runLark(
      ["im", "+messages-resources-download", "--as", "bot", "--message-id", messageId, "--file-key", key, "--type", type, "--output", output],
      { env: this.env, timeoutMs: 60_000 },
    );
    return output;
  }

  async start() {
    if (this.child || this.stopping) return;
    const status = await larkCliStatus(this.env);
    if (status.cli !== "ok") {
      this.state = "unavailable";
      this.lastError = status.detail;
      this.onEvent?.("feishu");
      return;
    }
    if (!status.configured) {
      this.state = "unconfigured";
      this.lastError = "lark-cli 尚未配置飞书应用：请运行 lark-cli config init";
      this.onEvent?.("feishu");
      return;
    }
    this.stopping = false;
    this.spawnConsumer();
  }

  spawnConsumer() {
    const { file, args: argv, options } = larkSpawn(larkCliCommand(this.env), ["event", "consume", FEISHU_EVENT, "--as", "bot"], this.env);
    const child = spawn(file, argv, { env: this.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, ...(options ?? {}) });
    this.child = child;
    this.state = "starting";
    this.lastError = null;
    this.startedAt = nowIso();
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      // The ready line is the signal that the subscription is live; it is also the only place
      // the CLI reports a missing scope or a console without the event enabled.
      const text = chunk.toString("utf8");
      if (/\[event\]\s+ready/.test(text)) {
        this.state = "listening";
        this.onEvent?.("feishu");
        this.logger?.info?.("feishu: listening");
      }
      if (stderr.length > 16_000) stderr = stderr.slice(-8_000);
    });
    createInterface({ input: child.stdout }).on("line", (line) => {
      try {
        this.handleLine(line);
      } catch (error) {
        this.logger?.warn?.(`feishu event: ${describeError(error)}`);
      }
    });
    child.on("error", (error) => {
      this.state = "unavailable";
      this.lastError = `无法运行 lark-cli：${describeError(error)}`;
      this.child = null;
      this.onEvent?.("feishu");
    });
    child.on("close", (code, signal) => {
      this.child = null;
      if (this.stopping) {
        this.state = "stopped";
        this.onEvent?.("feishu");
        return;
      }
      // Not configured / missing scope are reported as an auth error envelope with exit code 3.
      const envelope = stderr.match(/\{[\s\S]*"ok"\s*:\s*false[\s\S]*\}/);
      const message = envelope ? (JSON.parse(envelope[0]).error?.message ?? null) : null;
      this.state = message ? "unconfigured" : "reconnecting";
      this.lastError = message ?? `lark-cli event consume 退出（${code ?? signal}）`;
      this.logger?.warn?.(`feishu: ${this.lastError}`);
      this.onEvent?.("feishu");
      if (!message) this.restartTimer = setTimeout(() => void this.spawnConsumer(), 5000);
    });
  }

  handleLine(line) {
    const text = line.trim();
    if (!text) return;
    let event;
    try {
      event = JSON.parse(text);
    } catch {
      return;
    }
    if (!event || typeof event !== "object") return;
    void this.handleEvent(event).catch((error) => this.logger?.warn?.(`feishu: ${describeError(error)}`));
  }

  async handleEvent(event) {
    if (event.type && event.type !== FEISHU_EVENT) return;
    if (event.sender_type && event.sender_type !== "user") return;
    // Group chats are out of scope by design (see the top of this file).
    if (event.chat_type && event.chat_type !== "p2p") return;
    const openId = String(event.sender_id ?? "");
    const messageId = String(event.message_id ?? event.id ?? "");
    if (!OPEN_ID.test(openId) || !MESSAGE_ID.test(messageId)) return;
    if (this.book.seen(messageId)) return;
    const { text, resources } = parseContent(event.message_type, event.content);
    // A sticker, audio or a merge-forward summary with no text and nothing to download is not a task.
    if (!text && !resources.length) return;
    this.book.remember(messageId);
    const bound = this.book.bound(openId);
    const content = { text, resources, messageId, openId, replyTo: event.reply_to ? String(event.reply_to) : null, ts: event.create_time ?? event.timestamp ?? null };

    if (!bound) {
      const added = await this.book.notePending(openId, event.sender_name ?? "");
      if (added) {
        this.onEvent?.("feishu");
        // Say so once, not on every message: the user needs to be bound on the machine, not to keep writing.
        await this.send(openId, { text: "这台机器的 NetChat 还没有绑定你的飞书账号。请让机器的主人 在 NetChat 面板 → 设置 → 飞书 里确认绑定，然后再发一次。" }).catch((error) => this.logger?.warn?.(`feishu: ${describeError(error)}`));
      }
      return;
    }
    bound.lastMessageAt = nowIso();
    await this.book.save();

    // A reply to one of our messages, or any message while a task of theirs is open, belongs to
    // that task's thread rather than starting a new one. The service decides which: it knows
    // which questions are outstanding.
    const handled = await this.onReply?.(content).catch((error) => this.logger?.warn?.(`feishu reply: ${describeError(error)}`));
    if (handled) {
      this.onEvent?.("inbox");
      return;
    }
    if (!text) {
      // Nothing but a file and no task to attach it to: it becomes the task itself.
      await this.onTask({ ...content, text: `（发送了${resources[0].type === "image" ? "图片" : "文件"}）` });
      return;
    }
    await this.onTask(content);
    this.onEvent?.("inbox");
  }

  async stop() {
    this.stopping = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    const child = this.child;
    this.child = null;
    if (!child) {
      this.state = "stopped";
      return;
    }
    // Closing stdin is the CLI's documented way to end an unbounded consume; SIGTERM is next.
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill();
        resolve();
      }, 4000);
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.stdin.end();
      } catch {
        child.kill();
      }
    });
    this.state = "stopped";
  }

  status() {
    return {
      state: this.state,
      lastError: this.lastError,
      startedAt: this.startedAt,
      bindings: this.book.data.bindings.length,
      pending: this.book.data.pending.length,
      cli: larkCliCommand(this.env),
    };
  }
}
