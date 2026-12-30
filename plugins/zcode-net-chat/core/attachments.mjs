// Attachments: files a thread message carries by reference. The bytes live on disk under the
// data directory on each side; the envelope names them (see validateEnvelope), and the side
// that receives a message fetches what it does not have yet (NetChat.fetchAttachment).
//
// Two ways in: the panel uploads bytes it read from a file picker (upload, base64 over the
// bridge), and an agent names a file on this machine by path (fromPath) — the way it would
// read the file itself. Both end in store(), which is the one place that writes.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import * as C from "./consts.mjs";
import { NetChatError, newId } from "./util.mjs";

/** What a file may be called when kept: no path separators, no control characters, not endless. */
const safeName = (name) => String(name ?? "").replace(/[\\/:*?"<>|\r\n]+/g, "_").trim().slice(0, 80) || "attachment";

/**
 * Writes `bytes` as a new attachment under `dir`/attachments and says what it is.
 * The file is written beside its name and renamed, so a half-written attachment is never
 * mistaken for a whole one (as Feishu downloads are, see FeishuBridge.download). On disk the
 * file goes by its id; the name it was given is kept in names.json beside it, so a message
 * that names the file later (keptFilesOf) still says what the sender called it.
 */
export function storeAttachment(dir, bytes, { name, mime }) {
  const extension = C.ATTACHMENT_TYPES[mime];
  if (!extension) throw new NetChatError("unsupported_attachment", `不支持的附件类型：${mime}。目前可以是 ${Object.keys(C.ATTACHMENT_TYPES).join("、")}`);
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new NetChatError("invalid_attachment", "附件内容为空");
  if (bytes.length > C.MAX_ATTACHMENT_BYTES) {
    throw new NetChatError("too_large", `附件超过 ${C.MAX_ATTACHMENT_BYTES / 1024 / 1024} MB 的上限`);
  }
  const id = newId("att");
  const folder = join(dir, "attachments");
  mkdirSync(folder, { recursive: true });
  const path = join(folder, `${id}.${extension}`);
  writeFileSync(`${path}.part`, bytes);
  renameSync(`${path}.part`, path);
  const keptName = safeName(name) || `${id}.${extension}`;
  rememberName(folder, id, keptName);
  return { id, name: keptName, mime, size: bytes.length, path, fetched: true };
}

/** names.json under the attachments directory: the name each kept file was given, by id. */
function rememberName(folder, id, name) {
  const file = join(folder, "names.json");
  const names = existsSync(file) ? JSON.parse(readFileSync(file, "utf8") || "{}") : {};
  names[id] = name;
  writeFileSync(file, JSON.stringify(names));
}

function keptName(folder, id) {
  const file = join(folder, "names.json");
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8") || "{}")[id] ?? null;
  } catch {
    return null;
  }
}

/** The panel's upload: the bytes as base64, as the bridge carries them. */
export function uploadAttachment(dir, { name, mime, dataBase64 }) {
  if (typeof dataBase64 !== "string" || !dataBase64.length) throw new NetChatError("invalid_input", "dataBase64 is required");
  if (typeof mime !== "string" || !C.ATTACHMENT_TYPES[mime]) {
    throw new NetChatError("unsupported_attachment", `不支持的附件类型：${String(mime)}。目前可以是 ${Object.keys(C.ATTACHMENT_TYPES).join("、")}`);
  }
  // A base64 body is about four thirds of the bytes; what comes out of it is what is checked.
  const bytes = Buffer.from(dataBase64, "base64");
  if (bytes.length > C.MAX_ATTACHMENT_BYTES) throw new NetChatError("too_large", `附件超过 ${C.MAX_ATTACHMENT_BYTES / 1024 / 1024} MB 的上限`);
  return storeAttachment(dir, bytes, { name: name || "image", mime });
}

/**
 * An agent's upload: a file on this machine, by absolute path. Its type is read off its
 * extension, and only the kinds store() takes are accepted — an executable named like a picture
 * is still refused, because its extension is what it is read as.
 */
export function attachmentFromPath(dir, filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) throw new NetChatError("invalid_input", "attachFiles 里要是文件的绝对路径");
  const path = resolve(filePath);
  if (!isAbsolute(filePath)) throw new NetChatError("invalid_input", `attachFiles 要绝对路径：${filePath}`);
  let stats;
  try {
    stats = statSync(path);
  } catch {
    throw new NetChatError("not_found", `找不到文件：${path}`);
  }
  if (!stats.isFile()) throw new NetChatError("invalid_input", `不是文件：${path}`);
  const mime = C.ATTACHMENT_EXTENSIONS[extname(path).slice(1).toLowerCase()];
  if (!mime) throw new NetChatError("unsupported_attachment", `不支持的文件类型：${basename(path)}。目前可以是 ${Object.keys(C.ATTACHMENT_EXTENSIONS).join("、")}`);
  if (stats.size > C.MAX_ATTACHMENT_BYTES) throw new NetChatError("too_large", `${basename(path)} 超过 ${C.MAX_ATTACHMENT_BYTES / 1024 / 1024} MB 的上限`);
  return storeAttachment(dir, readFileSync(path), { name: basename(path), mime });
}

/**
 * The attachment `id` as kept under `dir`/attachments, or null when there is none. The id is
 * the file's name before its extension, so it is looked for by exactly that and nothing else
 * of the directory is readable through it.
 */
export function findAttachment(dir, id) {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{8,80}$/.test(id)) return null;
  const folder = join(dir, "attachments");
  if (!existsSync(folder)) return null;
  const file = readdirSync(folder).find((name) => name.startsWith(`${id}.`) && !name.endsWith(".part") && name !== "names.json");
  if (!file) return null;
  const path = join(folder, file);
  const mime = C.ATTACHMENT_EXTENSIONS[file.slice(id.length + 1).toLowerCase()];
  if (!mime) return null;
  return { id, name: keptName(folder, id) ?? file, mime, size: statSync(path).size, path, fetched: true };
}

/**
 * Reads an attachment back for the panel, which can reach its bytes in no other way (the
 * sandboxed frame cannot fetch). Only a file under `dir`/attachments is readable through this:
 * the path is resolved first, so `..` in it leads nowhere else.
 */
export function readAttachment(dir, path) {
  if (typeof path !== "string" || !path.trim()) throw new NetChatError("invalid_input", "path is required");
  const folder = resolve(dir, "attachments");
  const target = resolve(path);
  if (target !== folder && !target.startsWith(folder + "\\") && !target.startsWith(folder + "/")) {
    throw new NetChatError("not_found", "只能读取本机 attachments 目录里的附件");
  }
  if (!existsSync(target)) throw new NetChatError("not_found", "附件文件不在了");
  const mime = C.ATTACHMENT_EXTENSIONS[extname(target).slice(1).toLowerCase()];
  if (!mime) throw new NetChatError("unsupported_attachment", "不是附件的类型");
  const stats = statSync(target);
  if (stats.size > C.MAX_ATTACHMENT_BYTES) throw new NetChatError("too_large", "附件超过上限");
  return { mime, dataBase64: readFileSync(target).toString("base64") };
}

/** What goes into the envelope for a kept attachment: no path, which is this machine's business. */
export const attachmentReference = ({ id, name, mime, size }) => ({ id, name, mime, size });

/**
 * The lines a thread message's attachments take wherever the model reads the thread — in the
 * prompt a session is fed (continuationPrompt, buildPrompt) and in net_chat_get_item: where
 * each file is on this machine, so it is read with the session's own tools. A file that could
 * not be fetched is named as missing, so the session asks again rather than guesses.
 */
export function attachmentLines(message) {
  return (message.attachments ?? []).map((file) =>
    file.fetched && file.path
      ? `【附件】${file.name}（${file.mime}），已保存到本地：${file.path}。用读文件/读图工具查看。`
      : `【附件】${file.name}（${file.mime}）——未能取回到本机${file.error ? `：${file.error}` : ""}。请让对方重新发一次。`,
  );
}

/**
 * The bytes of a kept attachment, for the other side to fetch. `id` is matched against the
 * directory's own files only (see findAttachment), so nothing elsewhere is served.
 */
export function attachmentBytes(dir, id) {
  const found = findAttachment(dir, id);
  if (!found) return null;
  return { mime: found.mime, bytes: readFileSync(found.path) };
}
