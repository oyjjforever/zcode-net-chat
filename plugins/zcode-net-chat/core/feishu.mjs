// Feishu (飞书) as this machine's owner's own channel, when they are away from the machine.
//
// This talks to Feishu directly, with no SDK and no CLI: the long connection is the WebSocket
// protocol the official SDK uses (handshake at /callback/ws/endpoint, protobuf frames — see
// feishu-frame.mjs — over a small WebSocket client in wsstream.mjs), and sending, uploading and
// downloading are plain HTTPS calls with a tenant token. Everything is node:*.
//
// The model: each machine binds its own owner's Feishu account (the binding is done on that
// machine, by its owner, for themselves). With "notify Feishu" on for a binding, what happens in
// the threads of tasks this machine sent — the other side's questions, messages and receipts, and
// what is written back — is also said in that chat, and what the owner writes there goes back
// into the thread. So a question can be answered from the panel or from Feishu, whichever is at
// hand:
//
//   - A user writes to the bot in a p2p chat. The first time, that only puts them on the
//     "pending" list: binding is explicit, done by this machine's owner (panel or tool).
//   - When the other side asks a question in a task's thread, or sends a message, or reports
//     progress, it is sent to the chat of every binding with notify on. A question carries its
//     choices as a numbered list; a reply by number or by the option's text answers it in the thread.
//   - Anything else they write goes into the thread of the open task as a supplement; with
//     nothing open, the bridge says so rather than starting anything.
//   - Files and images they send are downloaded next to the records and named in the message.
//
// Group chats are ignored on purpose: a group is many people, and a task has one author.
import { randomInt } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import * as C from "./consts.mjs";
import { FragmentCache, MESSAGE_EVENT, MESSAGE_PING, MESSAGE_PONG, METHOD_DATA, ackFor, decodeFrame, encodeFrame, headerKeys, pingFrame } from "./feishu-frame.mjs";
import { NetChatError, clip, describeError, nowIso, readJson, writeJsonAtomic } from "./util.mjs";
import { WsConnection } from "./wsstream.mjs";

export const FEISHU_EVENT = "im.message.receive_v1";
/** The event a press on a card comes as, over the same long connection as messages. */
export const FEISHU_CARD_EVENT = "card.action.trigger";
export const FEISHU_FILE = "feishu.json";
/** Where a Feishu user appears in `from.name`; the open_id is in `from.id`. */
export const FEISHU_ROLE = "飞书";
export const FEISHU_DOMAIN = "https://open.feishu.cn";
const OPEN_ID = /^ou_[A-Za-z0-9_]+$/;
// An underscore too: Feishu's ids are hex, but the fakes in the suite use om_sent_1, and the
// protocol's own check (see protocol.mjs) already takes one — the two must not differ, or a
// message id the service accepted is refused where it is used (seen: every card press dropped).
const MESSAGE_ID = /^om_[A-Za-z0-9_]+$/;
/** Less than the three seconds Feishu waits for a card's answer: room for the frame to go back. */
const CARD_ANSWER_MS = 2_500;

/** Whether an event from the long connection is a press on a card (see FeishuBridge.answerCardAction). */
export function isCardAction(event) {
  return Boolean(event && typeof event === "object" && event.header?.event_type === FEISHU_CARD_EVENT);
}

/**
 * What a press on a card was, for the log: the element, and what it was for — the act named on
 * a button's value, the option chosen on a dropdown.
 */
export function cardActionName(action) {
  if (!action || typeof action !== "object") return "a press";
  const tag = String(action.tag ?? "?");
  if (tag === "select_static") return `select_static ${String(action.option ?? "?").slice(0, 40)}`;
  const act = action.value && typeof action.value === "object" ? action.value.a : undefined;
  return typeof act === "string" && act ? `${tag} ${act}` : tag;
}
const RESOURCE_KEY = /^(img|file)_[A-Za-z0-9_]+$/;
const SEEN_LIMIT = 4000;
/** Feishu caps a file message at 30 MB; refusing before the upload saves the round trip. */
const MAX_UPLOAD_BYTES = 30 * 1024 * 1024;
const APP_ID = /^cli_[0-9a-fA-F]{16}$/;
/**
 * The app this build ships with, used when the records hold no credentials of their own: a fresh
 * installation is connected without the owner having to create an app first. Anything saved in
 * feishu.json replaces it, and clearing it there (empty strings saved) turns the bridge off.
 */
export const DEFAULT_APP = Object.freeze({ appId: "cli_ab87a01065f89c1e", appSecret: "Uj4vZHyaCQw3Udg9ulAv7fZKi58YqyPC" });

// ---- records ------------------------------------------------------------------------------------

/**
 * Per file, the last change still being written by this process (see FeishuBook.update): a change
 * waits for it, so that two read-modify-write cycles on one file cannot interleave here.
 */
const writeFeishuChains = new Map();

/**
 * The records: the app credentials, whose Feishu is bound on this machine (its owner's) and
 * whether each is told what happens in the threads, who is waiting to be, and which message ids
 * were handled. Kept in one file next to the other records, written atomically like them. The
 * secret never leaves this machine through any API: `publicView` reports only that there is one.
 */
export class FeishuBook {
  constructor(dir) {
    this.file = join(dir, FEISHU_FILE);
    this.data = { ...DEFAULT_APP, bindings: [], pending: [], invitations: [], seen: [] };
    /** Set by load() when bindings from before 0.3.4 were dropped, for the log. */
    this.dropped = 0;
  }

  /**
   * Reads the records as they are on disk now, replacing what this book holds.
   *
   * More than one process has a book on the same file: ZCode's extension and DeepSeek Harness
   * can both run NetChat on a machine, and either may own the service, and with it the Feishu
   * bridge, at any time. So what a book holds in memory is only what was true when it last read,
   * and a change is applied to a fresh copy (see `update`), never written over the file from
   * memory alone — a host whose bridge had started before the other noted a waiting person
   * wrote its copy back, and that person's pairing code was gone (0.3.12 and before).
   */
  load() {
    const read = this.readFromDisk();
    this.data = read.data;
    this.dropped = read.dropped;
    return this;
  }

  /** Refreshes what the book holds from the file, as `load()` does, keeping the log count. */
  refresh() {
    const dropped = this.dropped;
    this.load();
    this.dropped = dropped;
    return this;
  }

  /** The records as the file has them, without touching this book. */
  readFromDisk() {
    const stored = readJson(this.file, null);
    const empty = { ...DEFAULT_APP, bindings: [], pending: [], invitations: [], seen: [] };
    if (!stored || typeof stored !== "object") return { data: empty, dropped: 0 };
    const bindings = Array.isArray(stored.bindings) ? stored.bindings.filter((entry) => OPEN_ID.test(entry?.openId ?? "")) : [];
    // Before 0.3.4 a binding was a Feishu user whose messages became tasks on this machine; that
    // model is gone and such a binding names nobody, so it is dropped rather than half-kept.
    // 0.3.4 bound users to a LAN agent; 0.3.5 binds them to this machine, and the agent they
    // were bound to is simply forgotten.
    const kept = [];
    for (const entry of bindings) {
      if (!entry.boundAt) continue;
      const { agentId: _dropped, ...rest } = entry;
      kept.push(rest);
    }
    // Credentials never saved at all (an older file without them) fall back to the shipped app;
    // ones saved as empty strings are the owner's choice to have none, and stay empty.
    const data = {
      appId: typeof stored.appId === "string" ? stored.appId : DEFAULT_APP.appId,
      appSecret: typeof stored.appSecret === "string" ? stored.appSecret : DEFAULT_APP.appSecret,
      bindings: kept,
      pending: Array.isArray(stored.pending) ? stored.pending.filter((entry) => OPEN_ID.test(entry?.openId ?? "")).map((entry) => ({ ...entry, code: typeof entry.code === "string" ? entry.code : pairingCode() })) : [],
      // Invitations this machine issued (see invite): a code, when it stops working, and when it
      // was used — a used one is kept for an hour so the next code does not read like it.
      invitations: Array.isArray(stored.invitations)
        ? stored.invitations
            .filter((entry) => typeof entry?.code === "string" && typeof entry.createdAt === "string")
            .map((entry) => ({ code: entry.code, createdAt: entry.createdAt, ...(typeof entry.usedAt === "string" ? { usedAt: entry.usedAt } : {}) }))
        : [],
      seen: Array.isArray(stored.seen) ? stored.seen.filter((id) => typeof id === "string") : [],
    };
    return { data, dropped: bindings.length - kept.length };
  }

  save() {
    return writeJsonAtomic(this.file, this.data).catch((error) => console.error(`save feishu: ${describeError(error)}`));
  }

  /**
   * Applies one change to the records as they are on disk now, and writes that back.
   *
   * `mutate(data)` alters the records it is given; whatever it returns is `update`'s result.
   * The change is made to a fresh copy of the file, so a change another process wrote in the
   * meantime survives it; this book then holds what was written. Writes are queued per file
   * (`writeJsonAtomic`), and a change waits for the one before it, here and in any other book
   * of this process, so two of them cannot interleave.
   */
  async update(mutate) {
    await writeFeishuChains.get(this.file)?.catch(() => {});
    const read = this.readFromDisk();
    const result = await mutate(read.data);
    const written = writeJsonAtomic(this.file, read.data);
    writeFeishuChains.set(this.file, written);
    written.finally(() => {
      if (writeFeishuChains.get(this.file) === written) writeFeishuChains.delete(this.file);
    }, () => {});
    await written.catch((error) => console.error(`save feishu: ${describeError(error)}`));
    this.data = read.data;
    this.dropped = read.dropped;
    return result;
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
    return this.update((data) => {
      data.appId = nextId;
      data.appSecret = nextSecret;
      return APP_ID.test(data.appId) && data.appSecret.length > 0;
    });
  }

  bound(openId) {
    return this.data.bindings.find((entry) => entry.openId === openId) ?? null;
  }

  /** Everyone bound on this machine: the owner's accounts, told when something waits on them. */
  users() {
    return this.data.bindings;
  }

  waiting(openId) {
    return this.data.pending.find((entry) => entry.openId === openId) ?? null;
  }

  /**
   * The pending entries a pairing code names. What the owner pastes is not necessarily the six
   * characters and nothing else: the code comes in a message, and copying it off a phone selects
   * the colon or the label before it, the first character of the next line, or the whole message;
   * text copied out of Feishu can carry no-break, zero-width or ideographic spaces. So everything
   * that is not a letter or a digit is dropped first (full-width folded to half-width, lower case
   * raised), and a waiting code is named when it occurs in what is left — as the six characters,
   * with gaps, or inside the message it came in.
   *
   * A pasted code is also read with look-alike characters treated as each other (B/8, S/5, Z/2,
   * G/6, U/V — see LOOK_ALIKE) when the person typed it rather than pasted it. What comes back
   * are the candidates: one means bind it, more than one means the code cannot say who is meant,
   * and none means it names nobody.
   *
   * An exact match is not preferred over a look-alike one. With two people waiting whose codes
   * differ by a look-alike pair — possible only for codes issued before 0.3.11 — a code typed
   * exactly as one of them may be the other's, misread; preferring the exact match would bind
   * that other person without a word. So every entry the code could name is returned, and the
   * caller refuses the ambiguous ones.
   */
  byCode(code) {
    const pasted = lettersAndDigits(code);
    if (!pasted) return [];
    const folded = foldLookAlike(pasted);
    return this.data.pending.filter((entry) => {
      const issued = lettersAndDigits(entry.code);
      return pasted.includes(issued) || folded.includes(foldLookAlike(issued));
    });
  }

  /**
   * Puts a user on the pending list with a fresh pairing code, or refreshes their name if they
   * are already there. The code is what the owner pastes into the panel to bind them: it proves
   * the person at the panel is the one the chat is with, which the open_id alone would not.
   * Applied to the records as they are on disk, so a person another host noted is kept.
   */
  async notePending(openId, name) {
    const firstSeenAt = nowIso();
    return this.update((data) => {
      const existing = data.pending.find((entry) => entry.openId === openId);
      if (existing) {
        if (name && existing.name !== name) existing.name = name;
        existing.lastSeenAt = nowIso();
        return { entry: existing, added: false };
      }
      // A code no one else is waiting with. Two people are never given the same one: a paste that
      // named both could then bind neither.
      let code = pairingCode();
      while (data.pending.some((entry) => entry.code === code)) code = pairingCode();
      const entry = { openId, code, name: clip(name, C.MAX_NAME_CHARS) || openId, firstSeenAt, lastSeenAt: firstSeenAt };
      data.pending.unshift(entry);
      return { entry, added: true };
    });
  }

  /** The invitations that can still be taken up, oldest first; expired ones are left out. */
  /** An invitation that can still be taken up: not used, and not run out. */
  liveInvitations() {
    const now = Date.now();
    return this.data.invitations.filter((entry) => !entry.usedAt && now - Date.parse(entry.createdAt) < C.FEISHU_INVITE_TTL_MS);
  }

  /**
   * Makes an invitation to bind this machine's Feishu: a code the owner sends to the bot from
   * the account they want bound, and that only this machine can take up (see redeem). The code
   * is made here, not by whoever gets the message, which is what tells the machines apart when
   * several of them share one bot: a code sent to the bot reaches all of them, and each looks
   * for it among its own invitations — only the one that made it finds it.
   * A live invitation is returned again rather than a second one made, so the owner can come
   * back to the panel and find the same code; a new one replaces those that have expired.
   */
  invite() {
    return this.update((data) => {
      const now = Date.now();
      const fresh = (entry) => !entry.usedAt && now - Date.parse(entry.createdAt) < C.FEISHU_INVITE_TTL_MS;
      // The code that was out before this one is kept in mind for an hour after it is gone (used
      // up or run out): a new one is not made that reads like it. Someone still holding the old
      // code could send it, misread by one character, and be bound on the strength of the new.
      const last = data.invitations.find((entry) => !fresh(entry) && now - Date.parse(entry.createdAt) < C.FEISHU_INVITE_TTL_MS + 60 * 60_000) ?? null;
      data.invitations = data.invitations.filter((entry) => fresh(entry) || now - Date.parse(entry.createdAt) < C.FEISHU_INVITE_TTL_MS + 60 * 60_000);
      let current = data.invitations.find(fresh) ?? null;
      if (!current) {
        // Two codes read alike when they differ in at most one position (look-alike characters
        // are already kept out of the alphabet).
        const tooClose = (a, b) => Boolean(a) && Boolean(b) && [...a].filter((character, index) => character !== b[index]).length <= 1;
        let code = pairingCode();
        // Not the same as a code someone is waiting with on this machine either (see notePending):
        // a paste that named both an invitation and a waiting person could bind the wrong one.
        while (data.pending.some((entry) => entry.code === code) || tooClose(code, last?.code)) code = pairingCode();
        current = { code, createdAt: nowIso() };
        data.invitations.unshift(current);
      }
      // Clamped to the TTL: the clock may tick between `now` and `createdAt`.
      const expiresInMs = Math.max(0, Math.min(C.FEISHU_INVITE_TTL_MS, C.FEISHU_INVITE_TTL_MS - (now - Date.parse(current.createdAt))));
      return { code: current.code, createdAt: current.createdAt, expiresInMs };
    });
  }

  /**
   * The live invitation a message names, read as loosely as a pasted code (see byCode): the
   * six characters on their own, with text around them, or typed with a look-alike character.
   * Null when it names none — which, on a machine that did not make the code, is all there is
   * to say: the message was for another machine, and nothing is answered.
   */
  invitation(text) {
    const pasted = lettersAndDigits(text);
    if (!pasted) return null;
    const folded = foldLookAlike(pasted);
    const found = this.liveInvitations().filter((entry) => {
      const issued = lettersAndDigits(entry.code);
      return pasted.includes(issued) || folded.includes(foldLookAlike(issued));
    });
    // One code is live at a time (see invite), so one that matches is the one.
    return found[0] ?? null;
  }

  /**
   * Binds the account that sent an invitation's code to this machine, and uses the invitation
   * up. Returns the binding, or null when the code names no live invitation.
   */
  async redeem(code, openId) {
    return this.update((data) => {
      const now = Date.now();
      const invitation = data.invitations.find((entry) => !entry.usedAt && entry.code === code && now - Date.parse(entry.createdAt) < C.FEISHU_INVITE_TTL_MS);
      if (!invitation) return null;
      // Not taken out: marked used, and dropped an hour later (see invite). The code stays
      // known for that hour so the next one is not made to read like it.
      invitation.usedAt = nowIso();
      const previous = data.bindings.find((entry) => entry.openId === openId);
      const entry = {
        openId,
        name: previous?.name || openId,
        boundAt: previous?.boundAt ?? nowIso(),
        lastMessageAt: previous?.lastMessageAt ?? null,
      };
      data.bindings = [entry, ...data.bindings.filter((item) => item.openId !== openId)];
      data.pending = data.pending.filter((item) => item.openId !== openId);
      return entry;
    });
  }

  /**
   * Binds a user to this machine: from the pairing code the bot gave them (pasted into the panel
   * as it was copied — the code alone or with the message around it), or — for the panel's own
   * list — from the open_id of a pending entry. Returns the binding, or null when the code names
   * nobody waiting. Throws `ambiguous_code` when what was pasted names more than one person
   * waiting: binding is an authorisation, and it must not go to whichever came first.
   *
   * The waiting list the code is looked for in is the one on disk now, so a code the other host's
   * bridge gave a moment ago is found here.
   */
  async bind({ code = "", openId = "", name = "" } = {}) {
    const pasted = lettersAndDigits(code);
    const folded = pasted ? foldLookAlike(pasted) : "";
    const namedBy = (pending) => pending.filter((entry) => {
      const issued = lettersAndDigits(entry.code);
      return (pasted && pasted.includes(issued)) || (folded && folded.includes(foldLookAlike(issued)));
    });
    const outcome = await this.update((data) => {
      const byCode = namedBy(data.pending);
      if (byCode.length > 1) {
        throw new NetChatError("ambiguous_code", `贴过来的内容里能对上 ${byCode.length} 个等待绑定的人的绑定码（${byCode.map((entry) => entry.name).join("、")}），分不出是哪位`, {
          candidates: byCode.map((entry) => ({ openId: entry.openId, name: entry.name })),
        });
      }
      const pending = byCode[0] ?? (openId ? data.pending.find((entry) => entry.openId === openId) ?? null : null);
      if (!pending) return null;
      const previous = data.bindings.find((entry) => entry.openId === pending.openId);
      const clean = clip(String(name ?? "").trim(), C.MAX_NAME_CHARS);
      const entry = {
        openId: pending.openId,
        name: clean || previous?.name || pending.name || pending.openId,
        boundAt: previous?.boundAt ?? nowIso(),
        lastMessageAt: previous?.lastMessageAt ?? null,
      };
      data.bindings = [entry, ...data.bindings.filter((item) => item.openId !== entry.openId)];
      data.pending = data.pending.filter((item) => item.openId !== entry.openId);
      return entry;
    });
    // Nothing was bound: the file was still rewritten with what it held, which is harmless, but
    // the book's memory should say what it said.
    if (outcome === null) this.load();
    return outcome;
  }

  async unbind(openId) {
    return this.update((data) => {
      const before = data.bindings.length;
      data.bindings = data.bindings.filter((item) => item.openId !== openId);
      data.pending = data.pending.filter((item) => item.openId !== openId);
      return data.bindings.length < before;
    });
  }

  async forgetPending(openId) {
    return this.update((data) => {
      const before = data.pending.length;
      data.pending = data.pending.filter((item) => item.openId !== openId);
      return data.pending.length < before;
    });
  }

  seen(id) {
    return this.data.seen.includes(id);
  }

  /**
   * Notes a message as handled, and writes that down: another host's bridge holds the records
   * next, and must not handle the same message again. Returns whether it was new.
   */
  async remember(id) {
    return this.update((data) => {
      if (data.seen.includes(id)) return false;
      data.seen.push(id);
      if (data.seen.length > SEEN_LIMIT) data.seen.splice(0, data.seen.length - SEEN_LIMIT);
      return true;
    });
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
      bindings: this.data.bindings.map((entry) => ({ openId: entry.openId, maskedOpenId: hide(entry.openId), name: entry.name, boundAt: entry.boundAt, lastMessageAt: entry.lastMessageAt })),
      pending: this.data.pending.map((entry) => ({ openId: entry.openId, maskedOpenId: hide(entry.openId), name: entry.name, code: entry.code, firstSeenAt: entry.firstSeenAt })),
    };
  }
}

/**
 * Characters that read as each other off a screen, as pairs: the first is what a code is made
 * of, the second is what it gets typed as. Codes used to be drawn from an alphabet with both
 * of each pair in it, and a code with at least one of these characters came up 89% of the time;
 * the match was exact, so one misread character was "this code is wrong or has expired", and
 * binding took several tries (reported: the fourth).
 */
const LOOK_ALIKE = Object.freeze([["B", "8"], ["S", "5"], ["Z", "2"], ["G", "6"], ["U", "V"]]);
/** Letters and digits left out altogether, each for reading as another one. */
const UNREADABLE = "IO01";

/**
 * The characters a pairing code is made of: capital letters and digits, without the unreadable
 * ones and with only the first of each look-alike pair, so that no two characters of a code can
 * be mistaken for each other. Derived from the two tables above rather than written out, so it
 * cannot drift from them.
 */
const CODE_ALPHABET = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"].filter((character) => !UNREADABLE.includes(character) && !LOOK_ALIKE.some(([, misread]) => misread === character)).join("");

/** A code with every look-alike character replaced by the first of its pair: what it reads as. */
export function foldLookAlike(code) {
  const fold = new Map(LOOK_ALIKE.flatMap(([kept, misread]) => [
    [kept, kept],
    [misread, kept],
  ]));
  return [...String(code ?? "")].map((character) => fold.get(character) ?? character).join("");
}

/**
 * What is left of a text once everything that is not a letter or a digit is gone: the code
 * without the spaces, punctuation and line breaks that came along with it. Full-width letters
 * and digits (as a CJK input method or a rich-text copy produces) fold to their half-width
 * forms first, and lower case is raised.
 */
export function lettersAndDigits(text) {
  return String(text ?? "").normalize("NFKC").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** A short code the owner can read off Feishu and type into the panel: no confusing characters. */
function pairingCode() {
  let code = "";
  for (let i = 0; i < 6; i += 1) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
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
 * The bridge: one long connection to Feishu that hands out pairing codes to the unbound and
 * hands the bound's messages to `onMessage`, plus the HTTPS calls to send reminders. It is owned by whoever
 * owns the LAN service, so there is exactly one per machine. `fetchImpl` and `connect` are
 * injectable so the suite never touches Feishu.
 */
export class FeishuBridge {
  constructor({ dir, logger, onMessage, onEvent, onClaim, onRoute, onCardAction, sayOutcome, machineName = "", hostName = "NetChat", fetchImpl = fetch, connect = (url) => new WsConnection(url), now = () => Date.now() }) {
    this.dir = dir;
    this.logger = logger;
    this.onMessage = onMessage;
    this.onEvent = onEvent;
    // Called with what an unbound account wrote to the bot; returns which machine's
    // invitation code it was ({ machine, mine }) so that machine's binding is announced here,
    // or null when no installation knows the code (see NetChat.claimFeishuCode).
    this.onClaim = onClaim;
    // Called with what an unbound account wrote when no code is in it; returns whether the
    // message was handed on to the installation the account is bound on (see
    // NetChat.routeFeishuMessage), in which case nothing more is said here.
    this.onRoute = onRoute;
    // Called with a press on a card sent from here (see handleCardAction): who pressed, what
    // the element's value said, which message the card is, and what the form around it held.
    // Returns what Feishu is to show for the press — a toast, a card in place of the old one,
    // or both — which goes back in the answer frame within three seconds, or null when the
    // press took longer than that (then only the code is answered, as for any event).
    this.onCardAction = onCardAction;
    // Says to the account what became of what they wrote, in the words for that outcome.
    this.sayOutcome = sayOutcome;
    // Said in the pairing message: a code has to be pasted into the host that gave it, and with
    // ZCode and DeepSeek Harness both running NetChat that is not always the one at hand.
    this.machineName = clip(String(machineName ?? "").trim(), 40) || "这台机器";
    this.hostName = clip(String(hostName ?? "").trim(), 40) || "NetChat";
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

  /**
   * Sends an interactive card (JSON 2.0) to an account. `card` is the card as an object; it is
   * sent as `interactive` with the JSON in `content`, as Feishu wants. Returns the message id,
   * which a later press names (see handleCardAction) and which updates the card (see updateCard).
   */
  async sendCard(openId, card) {
    if (!OPEN_ID.test(openId ?? "")) throw new NetChatError("invalid_input", "open_id 必须是 ou_ 开头的 id");
    const token = await this.tenantToken();
    const data = await feishuRequest("/open-apis/im/v1/messages", {
      token,
      query: { receive_id_type: "open_id" },
      body: { receive_id: openId, msg_type: "interactive", content: JSON.stringify(card) },
      fetchImpl: this.fetchImpl,
    });
    return { messageId: data?.message_id ?? null, raw: data };
  }

  /**
   * Replaces the card of a message already sent, for every reader: a task card that offered
   * "start" shows "started" once it has been. By message id rather than by the token a press
   * carries: the token lasts half an hour and twice, and a task may outlive both.
   */
  async updateCard(messageId, card) {
    if (!MESSAGE_ID.test(messageId ?? "")) throw new NetChatError("invalid_input", "message_id 必须是 om_ 开头的 id");
    const token = await this.tenantToken();
    await feishuRequest(`/open-apis/im/v1/messages/${messageId}`, {
      token,
      method: "PATCH",
      body: { content: JSON.stringify(card) },
      fetchImpl: this.fetchImpl,
    });
  }

  /**
   * A press on a card, answered in the frame it came in. Feishu wants the answer within three
   * seconds; the service is given less than that, and when it has not answered by then the
   * frame goes back with the code alone — the press still took effect, it just shows nothing
   * (a later update of the card, see updateCard, says what became of it). A press that no
   * installation answers for (no handler, a stranger, a card this machine does not know) is
   * acknowledged with nothing to show, like any event.
   *
   * The service gives the card to show as its JSON (`{ toast, card }`); on the wire Feishu takes
   * it wrapped, `card: { type: "raw", data }` — the JSON itself there is a response body it
   * refuses with 200672 on the user's screen, though the press had already taken effect (seen:
   * "decline", which answers in time where "start" does not).
   *
   * Every press is logged as it arrives, and again with what it was answered. Whether a press
   * that nothing happened for reached this machine at all is the first thing to know: Feishu
   * hands a callback to one of the app's clients, which need not be this one.
   */
  async answerCardAction(frame, event) {
    const body = event?.event ?? {};
    const openId = String(body?.operator?.open_id ?? "");
    const action = body?.action && typeof body.action === "object" ? body.action : null;
    const messageId = String(body?.context?.open_message_id ?? "");
    const where = ` on ${messageId || "?"} by ${openId ? `${openId.slice(0, 8)}…` : "?"}`;
    const answerable = action && OPEN_ID.test(openId) && MESSAGE_ID.test(messageId) && typeof this.onCardAction === "function";
    this.logger?.info?.(`feishu card: ${cardActionName(action)}${where}${answerable ? "" : " — nothing here can answer it"}`);
    let response = null;
    if (answerable) {
      const started = this.now();
      try {
        response = await Promise.race([
          this.onCardAction({ openId, messageId, action }),
          new Promise((resolve) => setTimeout(() => resolve("__late__"), CARD_ANSWER_MS)),
        ]);
        if (response === "__late__") {
          response = null;
          this.logger?.warn?.(`feishu card: the press on ${messageId} was not answered within ${CARD_ANSWER_MS}ms; it shows nothing`);
        }
      } catch (error) {
        this.logger?.warn?.(`feishu card: ${describeError(error)}`);
        response = { toast: { type: "error", content: "没处理成功，请到 NetChat 面板里操作" } };
      }
      if (response?.card) response = { ...response, card: { type: "raw", data: response.card } };
      this.logger?.info?.(`feishu card: ${cardActionName(action)}${where} answered in ${this.now() - started}ms with ${response?.card ? "a card" : response?.toast ? "a toast" : "nothing to show"}`);
    }
    this.ws?.send(ackFor(frame, 200, response));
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
      let event;
      try {
        event = JSON.parse(whole.toString("utf8"));
      } catch {
        // Not JSON: nothing can be done with it, but it is acknowledged or Feishu redelivers it.
        this.ws?.send(ackFor(frame, 200));
        this.logger?.warn?.("feishu event: not JSON");
        return;
      }
      // A press on a card is answered in the same frame with what to show for it (a toast, a
      // card in place of the old one), so the answer has to wait for the service — but only
      // until Feishu gives up on it. Everything else is acknowledged at once: the handler may
      // take as long as it likes, and the server only needs the frame counted within three seconds.
      if (isCardAction(event)) {
        void this.answerCardAction(frame, event);
        return;
      }
      this.ws?.send(ackFor(frame, 200));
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
    // The records as they are now, not as they were when this bridge started: the other host on
    // this machine may have bound this person, or handled this very message, a moment ago.
    this.book.refresh();
    if (this.book.seen(messageId)) return;
    const { text, resources } = parseContent(message.message_type, message.content);
    // A sticker, audio or a merge-forward summary with no text and nothing to download is not a task.
    if (!text && !resources.length) return;
    // Written down before anything else, so the other host's bridge does not handle it as well;
    // false means it already has.
    if (!(await this.book.remember(messageId))) return;
    const bound = this.book.bound(openId);

    if (!bound) {
      // Not bound here — yet. The way in is an invitation: the owner makes a code in the panel
      // of the machine to be bound and sends it to the bot from the account to be bound. The bot
      // is shared by every installation that was given the same app, and Feishu hands each
      // message to whichever of them holds the connection at that moment — so the code reaches
      // one machine, and not necessarily the one that made it. The service is asked, which looks
      // for the code on this machine first and then on the others (see NetChat.claimFeishuCode);
      // whoever's code it is binds the account. (It used to be the other way round: any message
      // from an unbound account was answered with a pairing code, by every machine that got it —
      // so a stranger's "hello" was answered by somebody else's computer, with a code that
      // pasted into nothing.)
      const claim = await this.onClaim?.(text, openId, messageId).catch((error) => {
        this.logger?.warn?.(`feishu claim: ${describeError(error)}`);
        return null;
      });
      if (claim) {
        // Said by the machine that got the message, on behalf of the one that bound: the account
        // is told which machine it is bound to, and that is not necessarily this one.
        const where = claim.mine ? `「${this.machineName}」的 ${this.hostName}` : `「${claim.machine}」`;
        await this.send(openId, { text: `已绑定到${where}。之后有等你选择的提问、你发出的任务完成，都会发到这里；直接回复提醒就能作答。` }).catch((error) => this.logger?.warn?.(`feishu: ${describeError(error)}`));
        return;
      }
      // Not a code. The account may still be somebody's — bound on another installation, which
      // is what happens to most of a bound account's words when several machines share one bot:
      // Feishu gives each message to one of them at random, and this one is not it. The service
      // looks the account up in the announcements and hands the message on to where it is bound
      // (see NetChat.routeFeishuMessage); that machine answers, and nothing is said here.
      const handedOn = await this.onRoute?.({ text, openId, messageId, parentId: message.parent_id ?? message.root_id ?? null }).catch((error) => {
        this.logger?.warn?.(`feishu route: ${describeError(error)}`);
        return false;
      });
      if (handedOn) return;
      // No installation knows the account and no code is in it: a stranger's words. Nothing is
      // said — except by a machine that has nobody and is inviting nobody, which is the one case
      // where the person may be looking for the way in. Then they are told where the code comes
      // from, and no code is given here: one given here could only be pasted into this very
      // machine, and they may be at a different one.
      if (this.book.publicView().bindings.length || this.book.liveInvitations().length) return;
      await this.send(openId, { text: `这台机器（「${this.machineName}」）还没有绑定飞书。要绑定，请在你要用的那台电脑上打开 NetChat 面板 → 设置 → 飞书 → 「生成邀请码」，把码发给我。` }).catch((error) => this.logger?.warn?.(`feishu: ${describeError(error)}`));
      return;
    }
    await this.book.update((data) => {
      const entry = data.bindings.find((item) => item.openId === openId);
      if (entry) entry.lastMessageAt = nowIso();
    });
    // What they wrote is an answer to a question waiting on a choice, when it can be told which
    // one (a reply to the reminder names it; a bare message does when only one is open). The
    // service decides and says what it did; here it is only passed on.
    const outcome = await this.onMessage?.({ text, openId, parentId: message.parent_id ?? message.root_id ?? null }).catch((error) => {
      this.logger?.warn?.(`feishu answer: ${describeError(error)}`);
      return null;
    });
    if (!outcome) return;
    // The words for each outcome are the service's, so that a message handed on from another
    // installation (see feishu_route) is answered in exactly the same way as one that arrived here.
    await this.sayOutcome?.(openId, outcome);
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
