import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";

export class NetChatError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "NetChatError";
    this.code = code;
    Object.assign(this, extra);
  }
}

export const nowIso = () => new Date().toISOString();

export function newId(prefix) {
  return `${prefix}_${randomUUID().replace(/-/g, "")}`;
}

export function hmacHex(key, data) {
  return createHmac("sha256", key).update(data, "utf8").digest("hex");
}

export function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JSON with sorted object keys, so both sides sign byte-identical text. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isPlainObject(value)) {
    const body = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",");
    return `{${body}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

const writeChains = new Map();

/** Serialized per file, tmp + rename, with a short retry for Windows file locks. */
export function writeJsonAtomic(file, data) {
  const previous = writeChains.get(file) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, file);
        return;
      } catch (error) {
        if (attempt >= 20) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  });
  writeChains.set(file, next);
  next.finally(() => {
    if (writeChains.get(file) === next) writeChains.delete(file);
  }, () => {});
  return next;
}

export function clip(text, max) {
  const value = String(text ?? "");
  return value.length > max ? value.slice(0, max) : value;
}

export function baseName(path) {
  const normalized = String(path ?? "").replace(/[\\/]+$/, "");
  return basename(normalized.replace(/\\/g, "/"));
}

export function normalizePath(path) {
  return String(path ?? "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function timingSafeHexEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function newToken() {
  return randomBytes(32).toString("hex");
}

/**
 * JSON request with a timeout, retried once when the connection itself fails. A keep-alive
 * connection that the server already closed fails instantly and is only worth another try;
 * a timeout means the other side is slow or gone and is reported as `timeout`.
 * Only use `retries` for requests the receiver treats idempotently.
 */
export async function fetchJson(url, { method = "GET", headers = {}, body, timeoutMs = 8000, retries = 0 } = {}) {
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        method,
        headers: { "content-type": "application/json", ...headers },
        ...(body === undefined ? {} : { body }),
        signal: controller.signal,
      });
      const data = await response.json().catch(() => null);
      return { status: response.status, ok: response.ok, data };
    } catch (error) {
      if (controller.signal.aborted) throw new NetChatError("timeout", `No answer within ${timeoutMs / 1000}s`);
      if (attempt >= retries) throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * A GET that expects bytes (an attachment, see NetChat.fetchAttachment). The body is read up to
 * `maxBytes` and no further: a response larger than that is refused as `too_large` rather than
 * buffered whole. A binary endpoint reports its refusals as JSON, so that is what a non-2xx
 * answer is parsed as, for the reason to be passed on.
 */
export async function fetchBytes(url, { headers = {}, timeoutMs = 30_000, maxBytes = Infinity } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { method: "GET", headers, signal: controller.signal });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new NetChatError("attachment_refused", data?.message ?? data?.reason ?? `HTTP ${response.status}`, { status: response.status });
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) throw new NetChatError("too_large", `The attachment is larger than ${maxBytes} bytes`);
    const mime = String(response.headers.get("content-type") ?? "").split(";")[0].trim();
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxBytes) {
        controller.abort();
        throw new NetChatError("too_large", `The attachment is larger than ${maxBytes} bytes`);
      }
      chunks.push(chunk);
    }
    return { bytes: Buffer.concat(chunks), mime };
  } catch (error) {
    if (controller.signal.aborted && !(error instanceof NetChatError)) throw new NetChatError("timeout", `No answer within ${timeoutMs / 1000}s`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function abortError(signal) {
  return signal?.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted", "AbortError");
}

export function describeError(error) {
  return error instanceof Error ? error.message : String(error);
}

/** Append-only log in the plugin data directory, rotated once when it grows. */
export class FileLogger {
  constructor(file, maxBytes = 256 * 1024) {
    this.file = file;
    this.maxBytes = maxBytes;
  }

  log(level, message) {
    const line = `${new Date().toISOString()} [${level}] ${message}\n`;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      // Only a file that is there has a size. statSync on one that is not throws, and the throw
      // was caught by the catch below: nothing was ever written to a log that did not exist yet,
      // so an installation whose data directory was made afresh had no log at all (seen: the
      // service's log missing on the machine whose Feishu cards were failing).
      if (existsSync(this.file) && statSync(this.file).size > this.maxBytes) {
        try {
          renameSync(this.file, `${this.file}.1`);
        } catch {
          // A failed rotation only means the log keeps growing.
        }
      }
      appendFileSync(this.file, line, "utf8");
    } catch {
      // Logging must never break the plugin.
    }
  }

  info(message) {
    this.log("info", message);
  }

  warn(message) {
    this.log("warn", message);
  }

  error(message) {
    this.log("error", message);
  }
}
