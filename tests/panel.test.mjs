import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

// The panel is one self-contained page, so its conversation logic lives inside an inline script.
// The part between the two __CHAT_LOGIC__ marks works on plain data only; it is cut out and run on
// its own here, with the two helpers it leans on supplied in the same shape the panel has them.

const html = readFileSync(new URL("../plugins/zcode-net-chat/ui/panel.html", import.meta.url), "utf8");
const start = html.indexOf("// __CHAT_LOGIC_START__");
const end = html.indexOf("// __CHAT_LOGIC_END__");
assert.ok(start > 0 && end > start, "panel.html must mark its conversation logic with __CHAT_LOGIC_START__ / __CHAT_LOGIC_END__");
const source = html.slice(start + "// __CHAT_LOGIC_START__".length, end);

function load() {
  const context = vm.createContext({
    // The two helpers from the panel that the logic calls; same behaviour as the originals.
    threadOf: (item) => (Array.isArray(item.thread) ? item.thread : (item.replies ?? []).map((entry, index) => ({ id: `legacy_${index}`, text: entry.text, from: entry.to ? "me" : "peer", fromName: entry.from ?? entry.to ?? "", ts: entry.ts }))),
    t: (key) => key,
  });
  vm.runInContext(`${source}\nglobalThis.logic = { buildConversations, visibleConversations, conversationIsLive, conversationKey, taskIsOpen, streamPreview };`, context);
  // Arrays and objects made inside the context carry that realm's prototypes, which a strict deep
  // comparison reports as different even when the values are identical. Pass results through
  // JSON so the tests compare values, not realms.
  const plain = (value) => JSON.parse(JSON.stringify(value));
  const { buildConversations, visibleConversations, ...rest } = context.logic;
  return {
    ...rest,
    buildConversations: (input) => plain(buildConversations(input)),
    visibleConversations: (list, options) => plain(visibleConversations(list, options)),
  };
}

const ME = { id: "nc_me000000001", name: "me", role: "" };
const LIN = { id: "nc_lin000000001", name: "Lin Da", role: "前端" };
const ZHANG = { id: "nc_zhang000001", name: "Zhang San", role: "后端" };

/** A task as the service stores it, with whichever thread it has. */
function task(id, { from = LIN, to = ME, ts, status = "new", readAt = null, title = id, mine = false, thread = [] } = {}) {
  return mine
    ? { id, kind: "task", from: ME, to, ts, status, readAt, payload: { title, body: "b" }, thread }
    : { id, kind: "task", from, to: ME, ts, status, readAt, payload: { title, body: "b" }, thread };
}
const said = (id, ts, text, from, extra = {}) => ({ id, ts, text, from, fromName: from === "me" ? "me" : "Lin Da", ...extra });

test("a conversation is one per other party, with sent and received tasks in the same stream", () => {
  const { buildConversations } = load();
  const conversations = buildConversations({
    me: ME,
    inbox: [task("msg_from_lin001", { from: LIN, ts: "2026-01-01T10:00:00.000Z" })],
    outbox: [task("msg_to_lin00001", { to: LIN, ts: "2026-01-01T09:00:00.000Z", mine: true }), task("msg_to_zhang001", { to: ZHANG, ts: "2026-01-01T08:00:00.000Z", mine: true })],
  });
  assert.deepEqual(conversations.map((c) => [c.key, c.peer.name]), [["peer:nc_lin000000001", "Lin Da"], ["peer:nc_zhang000001", "Zhang San"]], "two parties, newest first");
  const lin = conversations[0];
  assert.equal(lin.sent, 1);
  assert.equal(lin.received, 1);
  assert.deepEqual(lin.events.map((e) => [e.id, e.mine]), [["msg_to_lin00001", true], ["msg_from_lin001", false]], "oldest first, and the side is whether this machine sent it");
});

test("thread messages sit in the stream in time order, on the side of whoever wrote them", () => {
  const { buildConversations } = load();
  const received = task("msg_task0000001", {
    ts: "2026-01-01T10:00:00.000Z",
    thread: [
      said("msg_q0000000001", "2026-01-01T10:05:00.000Z", "上限是多少？", "me", { options: ["50", "100"] }),
      said("msg_a0000000001", "2026-01-01T10:06:00.000Z", "100", "peer", { answerOf: "msg_q0000000001" }),
    ],
  });
  const [lin] = buildConversations({ me: ME, inbox: [received], outbox: [] });
  assert.deepEqual(
    lin.events.map((e) => [e.type, e.mine, e.who.name]),
    [
      ["task", false, "Lin Da"],
      ["message", true, "me"],
      ["message", false, "Lin Da"],
    ],
    "a task I received is on their side; my reply is on mine, even though it lives in the inbox",
  );
  assert.equal(lin.openQuestions, 0, "the question was answered");
});

test("a task comes before a message written in the same millisecond", () => {
  const { buildConversations } = load();
  const at = "2026-01-01T10:00:00.000Z";
  const received = task("msg_zztask00001", { ts: at, thread: [said("msg_aaearly001", at, "same instant", "peer")] });
  const [lin] = buildConversations({ me: ME, inbox: [received], outbox: [] });
  assert.deepEqual(lin.events.map((e) => e.type), ["task", "message"]);
});

test("unread counts tasks without a read mark; open questions count theirs that I have not answered", () => {
  const { buildConversations } = load();
  const received = task("msg_task0000002", {
    ts: "2026-01-01T10:00:00.000Z",
    readAt: null,
    thread: [said("msg_q0000000002", "2026-01-01T10:05:00.000Z", "哪个？", "peer", { options: ["甲", "乙"] }), said("msg_q0000000003", "2026-01-01T10:07:00.000Z", "这个呢？", "peer", { options: ["丙"] })],
  });
  const read = task("msg_task0000003", { ts: "2026-01-01T09:00:00.000Z", readAt: "2026-01-01T11:00:00.000Z" });
  const [lin] = buildConversations({ me: ME, inbox: [received, read], outbox: [] });
  assert.equal(lin.unread, 1);
  assert.equal(lin.openQuestions, 2);
  assert.match(lin.lastText, /这个呢/);
});

test("my own unanswered question is not counted as one waiting for me", () => {
  const { buildConversations } = load();
  const sent = task("msg_task0000004", { mine: true, ts: "2026-01-01T10:00:00.000Z", thread: [said("msg_q0000000004", "2026-01-01T10:05:00.000Z", "用哪个？", "me", { options: ["a", "b"] })] });
  const [lin] = buildConversations({ me: ME, inbox: [], outbox: [sent] });
  assert.equal(lin.openQuestions, 0, "I asked it; it is not waiting on me");
});

test("the list preview is the newest message, or the task title when the task is newest", () => {
  const { buildConversations } = load();
  const quiet = task("msg_task0000005", { ts: "2026-01-01T10:00:00.000Z", title: "补分页参数" });
  const [a] = buildConversations({ me: ME, inbox: [quiet], outbox: [] });
  assert.equal(a.lastText, "lastMessage：补分页参数");
  const chatty = task("msg_task0000006", { ts: "2026-01-01T10:00:00.000Z", thread: [said("msg_m0000000006", "2026-01-01T10:01:00.000Z", "好的，在改", "peer")] });
  const [b] = buildConversations({ me: ME, inbox: [chatty], outbox: [] });
  assert.equal(b.lastText, "好的，在改");
});

test("filtering: open keeps only conversations with unfinished work; direction keeps those with a task that way", () => {
  const { buildConversations, visibleConversations } = load();
  const conversations = buildConversations({
    me: ME,
    inbox: [
      task("msg_task0000007", { from: LIN, ts: "2026-01-03T10:00:00.000Z", status: "running" }),
      task("msg_task0000008", { from: ZHANG, ts: "2026-01-02T10:00:00.000Z", status: "done" }),
    ],
    outbox: [task("msg_task0000009", { to: LIN, ts: "2026-01-01T10:00:00.000Z", mine: true, status: "delivered" })],
  });
  assert.deepEqual(visibleConversations(conversations).map((c) => c.peer.name), ["Lin Da"], "default is open work only");
  assert.deepEqual(visibleConversations(conversations, { filter: "all" }).map((c) => c.peer.name), ["Lin Da", "Zhang San"]);
  assert.deepEqual(visibleConversations(conversations, { filter: "all", direction: "sent" }).map((c) => c.peer.name), ["Lin Da"], "only Lin has a task I sent");
  assert.deepEqual(visibleConversations(conversations, { filter: "all", direction: "mine" }).map((c) => c.peer.name), ["Lin Da", "Zhang San"], "both have a task I am running");
  assert.deepEqual(visibleConversations(conversations, { filter: "all", query: "后端" }).map((c) => c.peer.name), ["Zhang San"], "search matches the role too");
  assert.deepEqual(visibleConversations(conversations, { filter: "all", query: "nobody" }), []);
});

test("a conversation keyed for a group would sit beside peer ones without changing the key shape", () => {
  const { conversationKey } = load();
  assert.equal(conversationKey("nc_lin000000001"), "peer:nc_lin000000001");
});


// ---- discovered agents -------------------------------------------------------------------------------------
// With the agent list and the conversation list merged, everyone discovered on the LAN has a
// conversation, including people nothing has been exchanged with yet.

const WANG = { id: "nc_wang000000001", name: "Wang Wu", role: "测试" };
/** An agent as discovery reports it. */
const discovered = (peer, { online = true } = {}) => ({ id: peer.id, name: peer.name, role: peer.role, host: "10.0.0.9", port: 47920, online, lastSeenAgo: online ? 1000 : null, trust: "open", verified: false });

test("a discovered agent has a conversation before any task exists, so a first task can be sent", () => {
  const { buildConversations } = load();
  const conversations = buildConversations({ me: ME, inbox: [], outbox: [], agents: [discovered(WANG)] });
  assert.deepEqual(conversations.map((c) => [c.key, c.peer.name]), [["peer:nc_wang000000001", "Wang Wu"]]);
  const [wang] = conversations;
  assert.equal(wang.fresh, true, "marked as a conversation with nothing in it yet");
  assert.deepEqual(wang.events, []);
  assert.equal(wang.unread, 0);
  assert.equal(wang.openQuestions, 0);
  assert.equal(wang.lastText, "");
});

test("an agent that is both discovered and in the records is one conversation, named as discovery reports it", () => {
  const { buildConversations } = load();
  // The record still carries the name Lin Da used before; discovery has the current one.
  const old = { ...LIN, name: "Lin Da (old)", role: "" };
  const conversations = buildConversations({
    me: ME,
    inbox: [task("msg_task0000010", { from: old, ts: "2026-01-01T10:00:00.000Z" })],
    outbox: [],
    agents: [discovered({ ...LIN, name: "Lin Da", role: "前端" })],
  });
  assert.equal(conversations.length, 1, "not one conversation for the record and another for the agent");
  assert.deepEqual([conversations[0].peer.name, conversations[0].peer.role], ["Lin Da", "前端"], "discovery is the fresher source for who someone is");
  assert.equal(conversations[0].fresh, false);
  assert.equal(conversations[0].tasks.length, 1);
});

test("conversations with history come before ones that are still empty", () => {
  const { buildConversations } = load();
  const conversations = buildConversations({
    me: ME,
    inbox: [task("msg_task0000011", { from: LIN, ts: "2026-01-02T10:00:00.000Z" })],
    outbox: [task("msg_task0000012", { to: ZHANG, mine: true, ts: "2026-01-03T10:00:00.000Z" })],
    agents: [discovered(WANG), discovered(LIN), discovered(ZHANG)],
  });
  assert.deepEqual(
    conversations.map((c) => [c.peer.name, c.fresh]),
    [["Zhang San", false], ["Lin Da", false], ["Wang Wu", true]],
    "newest history first, and the one with nothing in it last",
  );
});

test("a party in the records that is no longer discovered keeps its conversation, under the name it had", () => {
  const { buildConversations } = load();
  const conversations = buildConversations({ me: ME, inbox: [task("msg_task0000013", { from: WANG, ts: "2026-01-01T10:00:00.000Z" })], outbox: [], agents: [discovered(LIN)] });
  assert.deepEqual(conversations.map((c) => [c.peer.name, Boolean(c.fresh)]), [["Wang Wu", false], ["Lin Da", true]], "history outranks an empty conversation, discovered or not");
});

test("without the discovered agents nothing changes: conversations only for parties in the records", () => {
  const { buildConversations } = load();
  const conversations = buildConversations({ me: ME, inbox: [task("msg_task0000014", { from: LIN, ts: "2026-01-01T10:00:00.000Z" })], outbox: [] });
  assert.deepEqual(conversations.map((c) => c.peer.name), ["Lin Da"]);
  assert.equal(conversations[0].fresh, false);
});

test("a malformed entry among the discovered agents is skipped rather than breaking the list", () => {
  const { buildConversations } = load();
  const conversations = buildConversations({ me: ME, inbox: [], outbox: [], agents: [null, {}, { name: "no id" }, discovered(WANG)] });
  assert.deepEqual(conversations.map((c) => c.peer.name), ["Wang Wu"]);
});

// ---- a task sent from here is open until the other side is done with it ------------------------------------
// Its statuses are not the ones a received task has: sending -> delivered -> accepted -> running.

test("a task just sent, not yet picked up by the other side, is open, so a message can go under it", () => {
  const { buildConversations, taskIsOpen } = load();
  const sent = task("msg_task0000020", { mine: true, ts: "2026-01-01T10:00:00.000Z", status: "delivered" });
  assert.equal(taskIsOpen(sent), true, "delivered means sent and waiting, not finished");
  assert.equal(taskIsOpen({ status: "sending" }), true);
  for (const status of ["done", "failed", "declined"]) assert.equal(taskIsOpen({ status }), false, status);
  const [lin] = buildConversations({ me: ME, inbox: [], outbox: [sent] });
  assert.equal(lin.fresh, false);
  assert.equal(lin.tasks.length, 1, "it is in the conversation, so it can be the one a message is replied to");
});

test("a first task sent to someone new makes their conversation one a message can go into", () => {
  const { buildConversations } = load();
  // Before: only discovered, nothing in it. After: one task sent, still just delivered.
  const [before] = buildConversations({ me: ME, inbox: [], outbox: [], agents: [discovered(WANG)] });
  assert.equal(before.fresh, true);
  const [after] = buildConversations({
    me: ME,
    inbox: [],
    outbox: [task("msg_task0000021", { to: WANG, mine: true, ts: "2026-01-01T10:00:00.000Z", status: "delivered" })],
    agents: [discovered(WANG)],
  });
  assert.equal(after.fresh, false);
  assert.equal(after.lastText, "lastMessage：msg_task0000021");
});
