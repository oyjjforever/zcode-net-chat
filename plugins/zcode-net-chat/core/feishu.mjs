// Feishu (飞书) as the way to reach a teammate who is away from their machine.
//
// This talks to Feishu directly, with no SDK and no CLI: the long connection is the WebSocket
// protocol the official SDK uses (handshake at /callback/ws/endpoint, protobuf frames — see
// feishu-frame.mjs — over a small WebSocket client in wsstream.mjs), and sending, uploading and
// downloading are plain HTTPS calls with a tenant token. Everything is node:*.
//
// The model: a Feishu user is bound to a LAN agent — the party behind a task sent from this
// machine. What happens in the thread with that agent is then also said in the user's p2p chat,
// and what they write there goes back into that thread:
//
//   - A user writes to the bot in a p2p chat. The first time, that only puts them on the
//     "pending" list: binding is explicit, done by this machine's owner (panel or tool), and
//     names the agent the user stands for.
//   - When that agent asks a question in a task's thread, or sends a message, or reports
//     progress, it is sent to the user's p2p chat too. A question carries its choices as a
//     numbered list; a reply by number or by the option's text answers it in the thread.
//   - Anything else they write goes into the thread of the agent's open task as a supplement,
//     or starts a new task to that agent when none is open.
//   - Files and images they send are downloaded next to the records and named in the task body.
//
// Group chats are ignored on purpose: a group is many people, and a task has one author.
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import * as C from "./consts.mjs";
import { FragmentCache, MESSAGE_EVENT, MESSAGE_PING, MESSAGE_PONG, METHOD_DATA, ackFor, decodeFrame, encodeFrame, headerKeys, pingFrame } from "./feishu-frame.mjs";
import { NetChatError, clip, describeError, nowIso, readJson, writeJsonAtomic } from "./util.mjs";
import { WsConnection } from "./wsstream.mjs";

export const FEISHU_EVENT = "im.message.receive_v1";
export const FEISHU_FILE = "feishu.json";
/** Where a Feishu user appears in `from.name`; the open_id is in `from.id`. */
export const FEISHU_ROLE = "飞书";
export const FEISHU_DOMAIN = "https://open.feishu.cn";
const OPEN_ID = /^ou_[A-Za-z0-9]+$/;
const MESSAGE_ID = /^om_[A-Za-z0-9]+$/;
const RESOURCE_KEY = /^(img|file)_[A-Za-z0-9_]+$/;
const SEEN_LIMIT = 4000;
/** Feishu caps a file message at 30 MB; refusing before the upload saves the round trip. */
const MAX_UPLOAD_BYTES = 30 * 1024 * 1024;
const APP_ID = /^cli_[0-9a-fA-F]{16}$/;

// ---- records ------------------------------------------------------------------------------------

/**
 * The records: the app credentials, who is bound to which agent, who is waiting to be, and
 * which message ids were handled. Kept in one file next to the other records, written atomically
 * like them. The secret never leaves this machine through any API: `publicView` reports only
 * that there is one.
 */
export class FeishuBook {
  constructor(dir) {
    this.file = join(dir, FEISHU_FILE);
    this.data = { appId: "", appSecret: "", bindings: [], pending: [], seen: [] };
    /** Set by load() when bindings from before the agent model were dropped, for the log. */
    this.dropped = 0;
  }

  load() {
    const stored = readJson(this.file, null);
    if (stored && typeof stored === "object") {
      const bindings = Array.isArray(stored.bindings) ? stored.bindings.filter((entry) => OPEN_ID.test(entry?.openId ?? "")) : [];
      // Before 0.3.4 a binding was a Feishu user whose messages became tasks on this machine.
      // That model is gone: a binding now names the LAN agent the user stands for, and one that
      // names none is dropped rather than half-kept (the owner was told to bind again).
      const kept = bindings.filter((entry) => typeof entry.agentId === "string" && entry.agentId);
      this.dropped = bindings.length - kept.length;
      this.data = {
        appId: typeof stored.appId === "string" ? stored.appId : "",
        appSecret: typeof stored.appSecret === "string" ? stored.appSecret : "",
        bindings: kept,
        pending: Array.isArray(stored.pending) ? stored.pending.filter((entry) => OPEN_ID.test(entry?.openId ?? "")) : [],
        seen: Array.isArray(stored.seen) ? stored.seen.filter((id) => typeof id === "string") : [],
      };
    }
    return this;
  }

  save() {
    return writeJsonAtomic(this.file, this.data).catch((error) => console.error(`save feishu: ${describeError(error)}`));
  }

  get configured() {
    return APP_ID.test(this.data.appId) && this.data.appSecret.length > 0;
  }

  /** Sets (or clears, with empty strings) the app credentials. Returns whether they are complete. */
  async configure({ appId, appSecret }) {
    // Validated before anything is written: a rejected change must leave the book as it was.
    const nextId = appId !== undefined ? String(appId ?? "").trim() : this.data.appId;
    const nextSecret = appSecret !== undefined ? String(appSecret ?? "").trim() : this.data.appSecret;
    if (nextId && !APP_ID.test(nextId)) {
      throw new NetChatError("invalid_input", "App ID 应形如 cli_ 开头的 16 位十六进制");
    }
    this.data.appId = nextId;
    this.data.appSecret = nextSecret;
    await this.save();
    return this.configured;
  }

  bound(openId) {
    return this.data.bindings.find((entry) => entry.openId === openId) ?? null;
  }

  /** Everyone bound to an agent, so a message to the agent's party reaches them all. */
  forAgent(agentId) {
    return this.data.bindings.filter((entry) => entry.agentId === agentId);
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

  /**
   * Binds a user to an agent. The agent is what the binding is: without one there is nothing for
   * the user's messages to go to and nothing of the agent's to be told to them.
   */
  async bind(openId, { name = "", agentId }) {
    const agent = String(agentId ?? "").trim();
    if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(agent)) {
      throw new NetChatError("invalid_input", "绑定需要指明对应哪个 Agent（agentId）");
    }
    const clean = clip(String(name ?? "").trim(), C.MAX_NAME_CHARS);
    const previous = this.bound(openId);
    const pending = this.waiting(openId);
    const entry = {
      openId,
      name: clean || previous?.name || pending?.name || openId,
      agentId: agent,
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
      configured: this.configured,
      appId: this.data.appId,
      hasSecret: this.data.appSecret.length > 0,
      bindings: this.data.bindings.map((entry) => ({ openId: entry.openId, maskedOpenId: hide(entry.openId), name: entry.name, agentId: entry.agentId, boundAt: entry.boundAt, lastMessageAt: entry.lastMessageAt })),
      pending: this.data.pending.map((entry) => ({ openId: entry.openId, maskedOpenId: hide(entry.openId), name: entry.name, firstSeenAt: entry.firstSeenAt })),
    };
  }
}

// ---- event content ------------------------------------------------------------------------------

/**
 * Parses the `content` of a message event. In the raw event `content` is a JSON string for
 * every type: `{"text": …}` for text, `{"title","content":[…]}` for post, `{"file_key","file_name"}`
 * for a file, `{"image_key"}` for an image. Returns readable text plus any resource to fetch.
 */
export function parseContent(messageType, content) {
  if (typeof content !== "string" || !content.trim()) return { text: "", resources: [] };
  let parsed = null;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { text: content.trim(), resources: [] };
  }
  if (!parsed || typeof parsed !== "object") return { text: content.trim(), resources: [] };

  const key = parsed.file_key ?? parsed.image_key;
  const name = parsed.file_name ?? "";
  // A file names `file_key`; an image (and a sticker, which is an image) names `image_key`.
  const type = parsed.image_key ? "image" : parsed.file_key ? (/^img_/.test(parsed.file_key) || messageType === "image" || messageType === "sticker" ? "image" : "file") : null;
  const resources = key && RESOURCE_KEY.test(key) && type ? [{ key, type, name: typeof name === "string" ? name : "" }] : [];

  // Rich text (post) is a title plus paragraphs of segments; flatten what is readable.
  const postText = () => {
    const lines = [];
    if (typeof parsed.title === "string" && parsed.title.trim()) lines.push(parsed.title.trim());
    const paragraphs = Array.isArray(parsed.content) ? parsed.content : Object.values(parsed.content ?? {}).flat();
    for (const paragraph of Array.isArray(paragraphs) ? paragraphs : []) {
      const line = (Array.isArray(paragraph) ? paragraph : [])
        .map((segment) => (typeof segment?.text === "string" ? segment.text : typeof segment?.user_id === "string" ? `@${segment.user_id}` : ""))
        .join("");
      if (line.trim()) lines.push(line);
    }
    return lines.join("\n").trim();
  };

  const text =
    typeof parsed.text === "string"
      ? parsed.text.trim()
      : messageType === "post"
        ? postText()
        : [parsed.title, parsed.caption].filter((part) => typeof part === "string" && part.trim()).join("\n").trim();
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

/** The message types whose content can be turned into a file message's upload type. */
const FILE_TYPES = new Map([
  ["pdf", "pdf"], ["doc", "doc"], ["docx", "doc"], ["xls", "xls"], ["xlsx", "xls"], ["ppt", "ppt"], ["pptx", "ppt"],
  ["mp4", "mp4"], ["mp3", "opus"], ["opus", "opus"], ["ogg", "opus"], ["txt", "stream"], ["csv", "stream"], ["json", "stream"], ["md", "stream"],
]);
const IMAGE_TYPES = new Set(["png", "jpg", "jpeg", "gif", "bmp", "webp", "heic", "tif", "tiff"]);

// ---- HTTPS to the open platform -------------------------------------------------------------------

/** JSON over HTTPS with a timeout; Feishu's envelope `{code, msg, data}` is checked here. */
export async function feishuRequest(path, { method = "POST", token, body, query, timeoutMs = 20_000, fetchImpl = fetch } = {}) {
  const url = new URL(`${FEISHU_DOMAIN}${path}`);
  for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method,
      signal: controller.signal,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || (data.code !== undefined && data.code !== 0)) {
      const code = data?.code ?? response.status;
      // The two errors a user can act on get their own words; the rest carry Feishu's message.
      const known = { 99991663: "飞书应用的 App ID 或 App Secret 不对", 99991672: "飞书应用没有开通所需权限", 230001: "飞书应用的事件订阅没有生效", 230013: "飞书应用没有开启机器人能力", 230006: "Bot ability is not activated" };
      // The Feishu code goes under `feishuCode`: NetChatError spreads its extras onto itself, and
      // a `code` there would replace this error's own code.
      throw new NetChatError("feishu_api", known[code] ?? data?.msg ?? `飞书接口返回 ${code}`, { feishuCode: code, path });
    }
    return data.data ?? data;
  } catch (error) {
    if (error instanceof NetChatError) throw error;
    if (controller.signal.aborted) throw new NetChatError("feishu_timeout", `飞书接口没有在 ${timeoutMs / 1000}s 内响应`);
    throw new NetChatError("feishu_network", `连不上飞书：${describeError(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Multipart upload of one file or image; returns the resource key. */
async function feishuUpload(path, { token, fileType, fileName, filePath, fetchImpl = fetch }) {
  // Read into memory rather than hand over a stream: Feishu caps a message file well below this,
  // and a stream left to the request body would keep a handle open past the send.
  const bytes = await readFile(filePath);
  if (bytes.length > MAX_UPLOAD_BYTES) throw new NetChatError("too_large", `文件超过 ${MAX_UPLOAD_BYTES / 1024 / 1024} MB，飞书不支持发送`);
  const form = new FormData();
  form.append("file_type", fileType);
  form.append("file_name", fileName);
  form.append("file", new Blob([bytes]), fileName);
  const response = await fetchImpl(`${FEISHU_DOMAIN}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form }).catch((error) => {
    throw new NetChatError("feishu_network", `上传失败：${describeError(error)}`);
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data || data.code !== 0) throw new NetChatError("feishu_api", data?.msg ?? `上传返回 ${response.status}`, { feishuCode: data?.code, path });
  return data.data?.file_key ?? data.data?.image_key;
}

/**
 * The bridge: one long connection to Feishu, its events handed to `onMessage`, and the HTTPS
 * calls to send back. It is owned by whoever owns the LAN service, so there is exactly one per
 * machine. `fetchImpl` and `connect` are injectable so the suite never touches Feishu.
 */
export class FeishuBridge {
  constructor({ dir, logger, onMessage, onEvent, fetchImpl = fetch, connect = (url) => new WsConnection(url), now = () => Date.now() }) {
    this.dir = dir;
    this.logger = logger;
    this.onMessage = onMessage;
    this.onEvent = onEvent;
    this.fetchImpl = fetchImpl;
    this.connect = connect;
    this.now = now;
    this.book = new FeishuBook(dir).load();
    this.ws = null;
    this.state = "stopped";
    this.lastError = null;
    this.startedAt = null;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.stopping = false;
    this.generation = 0;
    this.fragments = new FragmentCache();
    this.token = null;
    this.tokenExpiresAt = 0;
    this.tokenPromise = null;
  }

  get attachmentsDir() {
    const dir = join(this.dir, "attachments");
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** A tenant token, fetched once and reused until two minutes before it expires. */
  async tenantToken() {
    if (this.token && this.now() < this.tokenExpiresAt - 120_000) return this.token;
    this.tokenPromise ??= (async () => {
      const data = await feishuRequest("/open-apis/auth/v3/tenant_access_token/internal", {
        body: { app_id: this.book.data.appId, app_secret: this.book.data.appSecret },
        fetchImpl: this.fetchImpl,
      });
      // The token endpoint answers at the top level: {code, msg, tenant_access_token, expire}.
      if (!data?.tenant_access_token) throw new NetChatError("feishu_api", "飞书没有返回 tenant_access_token", { feishuCode: data?.code });
      this.token = data.tenant_access_token;
      this.tokenExpiresAt = this.now() + Math.max(60, Number(data.expire) || 7200) * 1000;
      return this.token;
    })().finally(() => {
      this.tokenPromise = null;
    });
    return this.tokenPromise;
  }

  /** The credentials are checked by asking Feishu for a token with them. */
  async verifyCredentials() {
    this.token = null;
    this.tokenExpiresAt = 0;
    await this.tenantToken();
    return true;
  }

  /** Sends a text / markdown / file message to a user's p2p chat as the bot. Returns the message id. */
  async send(openId, { text = "", markdown = "", file = null } = {}) {
    if (!OPEN_ID.test(openId ?? "")) throw new NetChatError("invalid_input", "open_id 必须是 ou_ 开头的 id");
    const token = await this.tenantToken();
    let msgType = "text";
    let content;
    if (file) {
      const extension = String(file).split(".").pop().toLowerCase();
      if (IMAGE_TYPES.has(extension)) {
        msgType = "image";
        const key = await feishuUpload("/open-apis/im/v1/images", { token, fileType: "image", fileName: String(file).split(/[\\/]/).pop(), filePath: file, fetchImpl: this.fetchImpl });
        content = { image_key: key };
      } else {
        msgType = "file";
        const key = await feishuUpload("/open-apis/im/v1/files", { token, fileType: FILE_TYPES.get(extension) ?? "stream", fileName: String(file).split(/[\\/]/).pop(), filePath: file, fetchImpl: this.fetchImpl });
        content = { file_key: key };
      }
    } else if (markdown) {
      // Feishu "post" is rich text; markdown is rendered into paragraphs. Line breaks survive as
      // paragraphs so code blocks and lists stay readable, if plainly.
      msgType = "post";
      content = { zh_cn: { title: "", content: [[{ tag: "md", text: markdown }]] } };
    } else {
      content = { text };
    }
    const data = await feishuRequest("/open-apis/im/v1/messages", {
      token,
      query: { receive_id_type: "open_id" },
      body: { receive_id: openId, msg_type: msgType, content: JSON.stringify(content) },
      fetchImpl: this.fetchImpl,
    });
    return { messageId: data?.message_id ?? null, raw: data };
  }

  /** Downloads a file or image from a message into the attachments directory. Returns the absolute path. */
  async download({ messageId, key, type, name }) {
    if (!MESSAGE_ID.test(messageId ?? "") || !RESOURCE_KEY.test(key ?? "")) return null;
    const token = await this.tenantToken();
    const safe = String(name ?? "").replace(/[\\/:*?"<>|\r\n]+/g, "_").slice(0, 80) || key;
    const output = join(this.attachmentsDir, `${messageId}_${safe}`);
    const response = await this.fetchImpl(`${FEISHU_DOMAIN}/open-apis/im/v1/messages/${messageId}/resources/${key}?type=${type}`, {
      headers: { authorization: `Bearer ${token}` },
    }).catch((error) => {
      throw new NetChatError("feishu_network", `下载失败：${describeError(error)}`);
    });
    if (!response.ok) {
      // A binary endpoint reports errors as JSON; read it so the reason is not lost.
      const data = await response.json().catch(() => null);
      throw new NetChatError("feishu_api", data?.msg ?? `下载返回 ${response.status}`, { feishuCode: data?.code });
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    // Written beside the target and renamed, so a half-written attachment is never mistaken for a whole one.
    writeFileSync(`${output}.part`, bytes);
    renameSync(`${output}.part`, output);
    return output;
  }

  async start() {
    if (this.ws || this.stopping) return;
    if (!this.book.configured) {
      this.state = "unconfigured";
      this.lastError = "还没有填写飞书应用的 App ID 和 App Secret";
      this.onEvent?.("feishu");
      return;
    }
    this.stopping = false;
    await this.openConnection();
  }

  /** Handshake for a ws url, then the connection itself. Failures set the state and schedule a retry. */
  async openConnection() {
    const generation = ++this.generation;
    this.state = "connecting";
    try {
      const token = await this.tenantToken();
      const config = await feishuRequest("/callback/ws/endpoint", {
        body: { AppID: this.book.data.appId, AppSecret: this.book.data.appSecret },
        fetchImpl: this.fetchImpl,
        timeoutMs: 15_000,
      });
      // The endpoint answers {URL, ClientConfig} without the usual envelope; feishuRequest returns it as is.
      const url = config?.URL;
      if (!url) throw new NetChatError("feishu_api", "飞书没有返回长连接地址", { config });
      const service = Number(new URL(url).searchParams.get("service_id")) || 0;
      const clientConfig = config?.ClientConfig ?? {};
      const pingIntervalMs = Math.max(10, Number(clientConfig.PingInterval) || 120) * 1000;
      if (generation !== this.generation) return;
      const ws = this.connect(url);
      this.ws = ws;
      ws.on("binary", (buffer) => this.onFrame(buffer, service));
      ws.on("text", (text) => this.onFrame(Buffer.from(text, "utf8"), service));
      ws.on("error", (error) => this.logger?.warn?.(`feishu ws: ${describeError(error)}`));
      ws.on("close", (code, reason) => {
        if (this.ws !== ws) return;
        this.ws = null;
        clearInterval(this.pingTimer);
        this.pingTimer = null;
        if (this.stopping) {
          this.state = "stopped";
          this.onEvent?.("feishu");
          return;
        }
        this.state = "reconnecting";
        this.lastError = `连接断开（${code}${reason ? ` ${reason}` : ""}），${Math.round(((Number(clientConfig.ReconnectInterval) || 90)))} 秒后重连`;
        this.logger?.warn?.(`feishu: ${this.lastError}`);
        this.onEvent?.("feishu");
        this.scheduleReconnect(Math.max(5, Number(clientConfig.ReconnectInterval) || 90) * 1000);
      });
      await ws.connect();
      if (generation !== this.generation) {
        ws.close();
        return;
      }
      this.state = "listening";
      this.lastError = null;
      this.startedAt = nowIso();
      this.onEvent?.("feishu");
      this.logger?.info?.("feishu: connected");
      // The server expects a ping every PingInterval seconds; the pong carries new intervals.
      const ping = () => {
        if (this.ws !== ws) return;
        ws.send(pingFrame(service));
        this.pingTimer = setTimeout(ping, pingIntervalMs);
      };
      ping();
    } catch (error) {
      if (generation !== this.generation) return;
      this.ws = null;
      // Bad credentials or missing scopes do not fix themselves: stop retrying and say so.
      const fatal = error.code === "feishu_api" && [99991663, 99991672].includes(error.feishuCode);
      this.lastError = describeError(error);
      this.state = fatal ? "unconfigured" : "reconnecting";
      this.logger?.warn?.(`feishu: ${this.lastError}`);
      this.onEvent?.("feishu");
      if (!fatal && !this.stopping) this.scheduleReconnect(15_000);
    }
  }

  scheduleReconnect(delayMs) {
    if (this.reconnectTimer || this.stopping) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopping) void this.openConnection();
    }, delayMs);
  }

  /** One protobuf frame from the connection. */
  onFrame(buffer, service) {
    let frame;
    try {
      frame = decodeFrame(buffer);
    } catch (error) {
      this.logger?.warn?.(`feishu frame: ${describeError(error)}`);
      return;
    }
    const headers = frame.headerMap;
    if (headers[headerKeys.handshakeStatus] && headers[headerKeys.handshakeStatus] !== "0") {
      this.lastError = `飞书拒绝了长连接握手：${headers["handshake-msg"] ?? headers[headerKeys.handshakeStatus]}`;
      this.logger?.warn?.(`feishu: ${this.lastError}`);
      return;
    }
    if (frame.method === METHOD_DATA && headers[headerKeys.type] === MESSAGE_EVENT) {
      const messageId = headers[headerKeys.messageId];
      let whole;
      try {
        whole = this.fragments.merge({
          messageId,
          sum: Number(headers[headerKeys.sum] ?? 1),
          seq: Number(headers[headerKeys.seq] ?? 0),
          data: frame.payload ?? Buffer.alloc(0),
        });
      } catch (error) {
        this.logger?.warn?.(`feishu fragments: ${describeError(error)}`);
        // Still acknowledge, or Feishu keeps redelivering a fragment set we cannot use.
        this.ws?.send(ackFor(frame, 200));
        return;
      }
      if (!whole) return;
      // Acknowledge before handling: the handler may take as long as it likes, and the
      // server only needs to know the frame was received within three seconds.
      this.ws?.send(ackFor(frame, 200));
      let event;
      try {
        event = JSON.parse(whole.toString("utf8"));
      } catch {
        this.logger?.warn?.("feishu event: not JSON");
        return;
      }
      void this.handleEvent(event).catch((error) => this.logger?.warn?.(`feishu event: ${describeError(error)}`));
      return;
    }
    if (frame.method === METHOD_DATA && headers[headerKeys.type] === MESSAGE_PING) {
      // A server-initiated ping on the data channel: answer with the same frame, type pong.
      this.ws?.send(encodeFrame({ SeqID: frame.SeqID, LogID: frame.LogID, service: frame.service, method: METHOD_DATA, headers: frame.headers.map((h) => (h.key === headerKeys.type ? { key: h.key, value: MESSAGE_PONG } : h)), payload: Buffer.from("{}") }));
    }
    // Control frames (our pong, their pong) need nothing: liveness is the ping loop's.
  }

  async handleEvent(event) {
    // The v2 envelope puts the message under `event`; older shapes may arrive flat.
    const body = event?.event ?? event;
    const message = body?.message;
    if (!message) return;
    if (event?.event_type && event.event_type !== FEISHU_EVENT) return;
    if (body.sender?.sender_type && body.sender.sender_type !== "user") return;
    // Group chats are out of scope by design (see the top of this file).
    if (message.chat_type && message.chat_type !== "p2p") return;
    const openId = String(body.sender?.sender_id?.open_id ?? "");
    const messageId = String(message.message_id ?? "");
    if (!OPEN_ID.test(openId) || !MESSAGE_ID.test(messageId)) return;
    if (this.book.seen(messageId)) return;
    const { text, resources } = parseContent(message.message_type, message.content);
    // A sticker, audio or a merge-forward summary with no text and nothing to download is not a task.
    if (!text && !resources.length) return;
    this.book.remember(messageId);
    const bound = this.book.bound(openId);
    const content = { text, resources, messageId, openId, replyTo: message.parent_id ?? message.root_id ?? null, ts: message.create_time ? String(message.create_time) : null };

    if (!bound) {
      const added = await this.book.notePending(openId, "");
      if (added) {
        this.onEvent?.("feishu");
        // Say so once, not on every message: the user needs to be bound on the machine, not to keep writing.
        await this.send(openId, { text: "这台机器的 NetChat 还没有绑定你的飞书账号。请让机器的主人 在 NetChat 面板 → 设置 → 飞书 里确认绑定，然后再发一次。" }).catch((error) => this.logger?.warn?.(`feishu: ${describeError(error)}`));
      }
      return;
    }
    bound.lastMessageAt = nowIso();
    await this.book.save();

    // What the user wrote goes to the service, which knows what is open with the agent they
    // stand for: an answer to a question, a supplement to a running task, or a new task.
    const delivered = await this.onMessage?.({ ...content, agentId: bound.agentId, binding: bound }).catch((error) => this.logger?.warn?.(`feishu message: ${describeError(error)}`));
    this.onEvent?.("outbox");
    if (delivered === false) {
      // Nothing of that agent's is open: said so, rather than leaving the message unread.
      await this.send(openId, { text: "你的 Agent 这边没有正在进行的任务。先在这台机器的 NetChat 面板里发一项任务，之后在这里回的消息就会跟到那项任务上。" }).catch((error) => this.logger?.warn?.(`feishu: ${describeError(error)}`));
    }
  }

  async stop() {
    this.stopping = true;
    this.generation += 1;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    clearInterval(this.pingTimer);
    this.pingTimer = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) ws.close(1000, "bye");
    this.state = "stopped";
    this.onEvent?.("feishu");
  }

  status() {
    return {
      state: this.state,
      lastError: this.lastError,
      startedAt: this.startedAt,
      bindings: this.book.data.bindings.length,
      pending: this.book.data.pending.length,
      appId: this.book.data.appId,
    };
  }
}
