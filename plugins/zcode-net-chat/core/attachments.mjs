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
 * What a file is, read off its name: the last extension, lower-cased, and the MIME type that
 * goes with it. A name that ends in something else is not a file we take. A name with two
 * extensions where the last is taken but the one before is an executable's ("report.pdf.exe"
 * is not a pdf) is refused outright rather than judged by its last part.
 */
export function typeOfName(name) {
  const parts = String(name ?? "").toLowerCase().trim().split(".").filter(Boolean);
  if (parts.length < 2) return { extension: null, mime: null };
  const extension = parts.at(-1);
  const mime = C.ATTACHMENT_EXTENSIONS[extension] ?? null;
  // What never goes, whatever it is called after: see consts.mjs.
  const executable = ["exe", "bat", "cmd", "com", "msi", "scr", "vbs", "ps1", "sh", "jar", "dll", "app", "run", "lnk"].includes(parts.at(-2));
  return executable ? { extension, mime: null, executable: true } : { extension, mime };
}

const LISTED_TYPES = () => [...new Set(Object.values(C.ATTACHMENT_EXTENSIONS).map((mime) => mime.split("/")[1]))].join("、");

/**
 * Writes `bytes` as a new attachment under `dir`/attachments and says what it is.
 * The file is written beside its name and renamed, so a half-written attachment is never
 * mistaken for a whole one (as Feishu downloads are, see FeishuBridge.download). On disk the
 * file goes by its id; the name it was given is kept in names.json beside it, so a message
 * that names the file later (keptFilesOf) still says what the sender called it.
 * `limit` is the most bytes this way in takes (the panel's base64 call or an agent's path).
 */
export function storeAttachment(dir, bytes, { name, mime, limit = C.MAX_ATTACHMENT_BYTES }) {
  const { extension, mime: byName, executable } = typeOfName(name);
  if (executable) throw new NetChatError("unsupported_attachment", `不收可执行文件：${name}`);
  // What it is follows its name. A name with an extension decides: the extension must be one
  // of the taken ones, and what the caller said of the type must agree with it (a "a.pdf" that
  // the caller calls a png is neither). Only a name with no extension is judged by `mime`.
  let keptAs;
  let keptMime;
  if (extension) {
    if (!byName) throw new NetChatError("unsupported_attachment", `不支持的附件类型：${name}。目前可以是 ${LISTED_TYPES()}`);
    if (mime && mime !== byName) throw new NetChatError("unsupported_attachment", `${name} 的类型应为 ${byName}，不是 ${mime}`);
    keptAs = extension;
    keptMime = byName;
  } else {
    keptAs = C.ATTACHMENT_TYPES[mime];
    keptMime = keptAs ? mime : null;
    if (!keptAs) throw new NetChatError("unsupported_attachment", `不支持的附件类型：${name || mime}。目前可以是 ${LISTED_TYPES()}`);
  }
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new NetChatError("invalid_attachment", "附件内容为空");
  if (bytes.length > limit) {
    throw new NetChatError("too_large", `附件超过 ${limit / 1024 / 1024} MB 的上限`);
  }
  const id = newId("att");
  const folder = join(dir, "attachments");
  mkdirSync(folder, { recursive: true });
  const path = join(folder, `${id}.${keptAs}`);
  writeFileSync(`${path}.part`, bytes);
  renameSync(`${path}.part`, path);
  const keptName = safeName(name) || `${id}.${keptAs}`;
  rememberName(folder, id, keptName);
  return { id, name: keptName, mime: keptMime, size: bytes.length, path, fetched: true };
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

/**
 * The panel's upload: the bytes as base64, as the bridge carries them. The type is taken from
 * the file's name, not from what the browser said of it (`mime` is only a fallback for a name
 * without an extension, and must then be one of the taken types).
 */
export function uploadAttachment(dir, { name, mime, dataBase64 }) {
  if (typeof dataBase64 !== "string" || !dataBase64.length) throw new NetChatError("invalid_input", "dataBase64 is required");
  // A base64 body is about four thirds of the bytes; what comes out of it is what is checked.
  const bytes = Buffer.from(dataBase64, "base64");
  if (bytes.length > C.MAX_ATTACHMENT_BYTES) throw new NetChatError("too_large", `附件超过 ${C.MAX_ATTACHMENT_BYTES / 1024 / 1024} MB 的上限`);
  return storeAttachment(dir, bytes, { name: name || "", mime: typeof mime === "string" ? mime : "" });
}

/**
 * An agent's upload: a file on this machine, by absolute path. Its type is read off its
 * extension, and only the kinds store() takes are accepted — an executable named like a picture
 * is still refused, because its extension is what it is read as. Larger than the panel's way
 * in: these bytes do not pass through a base64 call.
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
  const { mime, executable } = typeOfName(basename(path));
  if (executable) throw new NetChatError("unsupported_attachment", `不收可执行文件：${basename(path)}`);
  if (!mime) throw new NetChatError("unsupported_attachment", `不支持的文件类型：${basename(path)}。目前可以是 ${LISTED_TYPES()}`);
  if (stats.size > C.MAX_ATTACHMENT_PATH_BYTES) throw new NetChatError("too_large", `${basename(path)} 超过 ${C.MAX_ATTACHMENT_PATH_BYTES / 1024 / 1024} MB 的上限`);
  return storeAttachment(dir, readFileSync(path), { name: basename(path), mime, limit: C.MAX_ATTACHMENT_PATH_BYTES });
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
  if (stats.size > C.MAX_ATTACHMENT_PATH_BYTES) throw new NetChatError("too_large", "附件超过上限");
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
  return (message.attachments ?? []).map((file) => {
    // Which tool the session reads it with: pictures by the image tool, everything else that
    // is a document or code by the file tool; an archive it has to unpack first.
    const mime = String(file.mime ?? "");
    const archive = /^(application\/(zip|x-7z-compressed|vnd\.rar|gzip|x-tar))$/.test(mime);
    const how = mime.startsWith("image/") ? "用读图工具查看" : archive ? "用解压工具解开后再读" : "用读文件工具查看";
    return file.fetched && file.path
      ? `【附件】${file.name}（${mime}，${Math.max(1, Math.round((file.size ?? 0) / 1024))} KB），已保存到本地：${file.path}。${how}。`
      : `【附件】${file.name}（${mime}）——未能取回到本机${file.error ? `：${file.error}` : ""}。请让对方重新发一次。`;
  });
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
