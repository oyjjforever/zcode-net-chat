import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

// The panel is one self-contained page, so its conversation logic lives inside an inline script.
// The part between the two __CHAT_LOGIC__ marks works on plain data only; it is cut out and run on
// its own here, with the helpers it leans on supplied in the same shape the panel has them.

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
  vm.runInContext(`${source}\nglobalThis.logic = { buildConversations, visibleConversations, conversationKey, taskIsOpen, taskTimeline, projectNameOf, projectByName, projectToOpenOn };`, context);
  // Arrays and objects made inside the context carry that realm's prototypes, which a strict deep
  // comparison reports as different even when the values are identical. Pass results through
  // JSON so the tests compare values, not realms.
  const plain = (value) => JSON.parse(JSON.stringify(value));
  const { buildConversations, visibleConversations, taskTimeline, ...rest } = context.logic;
  return {
    ...rest,
    buildConversations: (input) => plain(buildConversations(input)),
    visibleConversations: (list, options) => plain(visibleConversations(list, options)),
    taskTimeline: (task, mine) => plain(taskTimeline(task, mine)),
  };
}

const ME = { id: "nc_me000000001", name: "me", role: "" };
const LIN = { id: "nc_lin000000001", name: "Lin Da", role: "前端" };
const ZHANG = { id: "nc_zhang000001", name: "Zhang San", role: "后端" };
const WANG = { id: "nc_wang000000001", name: "Wang Wu", role: "测试" };
/** An agent as discovery reports it. */
const discovered = (peer) => ({ id: peer.id, name: peer.name, role: peer.role, host: "10.0.0.9", port: 47920, online: true, lastSeenAgo: 1000, trust: "open", verified: false });

/** A task as the service stores it. `mine` means this machine sent it. */
function task(id, { from = LIN, to = ME, ts, status, readAt = null, seenThread, title = id, mine = false, thread = [], receipts = [] } = {}) {
  // The two lists name "still going on" differently; use whichever fits unless told.
  const state = status ?? (mine ? "delivered" : "running");
  return { id, kind: "task", from: mine ? ME : from, to: mine ? to : ME, ts, status: state, readAt, ...(seenThread === undefined ? {} : { seenThread }), payload: { title, body: "b" }, thread, receipts };
}
/** A message in a task's thread. `from` is "me" or "peer", as the panel stores it. */
const said = (id, ts, text, from, extra = {}) => ({ id, ts, text, from, fromName: from === "me" ? "me" : "Lin Da", ...extra });
/** A question with choices. */
const asked = (id, ts, text, from = "peer") => said(id, ts, text, from, { options: ["a", "b"] });
/** The single task of a conversation that has exactly one. */
const only = (conversation) => {
  assert.equal(conversation.tasks.length, 1, "the conversation should hold exactly one task");
  return conversation.tasks[0];
};
/** A timeline as [type, minute, what]: short enough to read in a failure. */
// Every row has all four entries: an array that ends in `undefined` prints without it,
// which hid what a failure was about.
const shape = (timeline) => timeline.map((item) => [item.type, item.ts.slice(11, 16), item.mine === true ? "me" : item.mine === false ? "peer" : "-", String(item.status ?? item.text ?? "")]);

// ---- the conversation is its tasks -----------------------------------------------------------------------

test("a conversation is one per other party, holding the tasks sent and received, oldest first", () => {
  const { buildConversations } = load();
  const conversations = buildConversations({
    me: ME,
    inbox: [task("msg_from_lin001", { ts: "2026-01-01T10:00:00.000Z" })],
    outbox: [task("msg_to_lin00001", { to: LIN, mine: true, ts: "2026-01-01T09:00:00.000Z" }), task("msg_to_zhang001", { to: ZHANG, mine: true, ts: "2026-01-01T08:00:00.000Z" })],
  });
  assert.deepEqual(
    conversations.map((c) => [c.key, c.peer.name]),
    [["peer:nc_lin000000001", "Lin Da"], ["peer:nc_zhang000001", "Zhang San"]],
    "two parties, the one with the newer task first",
  );
  const lin = conversations[0];
  assert.deepEqual(lin.tasks.map((entry) => [entry.id, entry.mine]), [["msg_to_lin00001", true], ["msg_from_lin001", false]], "oldest task first and newest last, the way a chat is read; `mine` says which side it is on");
  assert.deepEqual([lin.sent, lin.received], [1, 1]);
  assert.ok(!("events" in lin), "there is no mixed stream any more: messages stay with their task");
});

test("messages are not in the conversation; they are with their task, in time order, on the side of whoever wrote them", () => {
  const { buildConversations, taskTimeline } = load();
  const received = task("msg_task0000001", {
    ts: "2026-01-01T10:00:00.000Z",
    thread: [said("msg_q0000000001", "2026-01-01T10:05:00.000Z", "上限是多少？", "me", { options: ["50", "100"] }), said("msg_a0000000001", "2026-01-01T10:06:00.000Z", "100", "peer", { answerOf: "msg_q0000000001" })],
  });
  const [lin] = buildConversations({ me: ME, inbox: [received], outbox: [] });
  assert.equal(only(lin).task.thread.length, 2, "the thread is still on the task record, where the drawer reads it");
  assert.deepEqual(
    shape(taskTimeline(only(lin).task, false)),
    [["task", "10:00", "-", ""], ["message", "10:05", "me", "上限是多少？"], ["message", "10:06", "peer", "100"]],
    "the task, then what was said about it oldest first; a reply I wrote is mine even though the task sits in the inbox",
  );
});

test("a message written in the same millisecond as its task comes after the task", () => {
  const { buildConversations, taskTimeline } = load();
  const at = "2026-01-01T10:00:00.000Z";
  const [lin] = buildConversations({ me: ME, inbox: [task("msg_task0000002", { ts: at, thread: [said("msg_early0000001", at, "same instant", "peer")] })], outbox: [] });
  assert.deepEqual(taskTimeline(only(lin).task, false).map((item) => item.type), ["task", "message"]);
});

test("receipts take their place in the timeline of a task this machine sent", () => {
  const { buildConversations, taskTimeline } = load();
  const sent = task("msg_task0000003", {
    to: LIN,
    mine: true,
    ts: "2026-01-01T09:00:00.000Z",
    thread: [asked("msg_q0000000003", "2026-01-01T09:03:00.000Z", "哪个字段？")],
    receipts: [{ status: "accepted", ts: "2026-01-01T09:01:00.000Z" }, { status: "started", ts: "2026-01-01T09:02:00.000Z", sessionId: "sess_1" }],
  });
  const [lin] = buildConversations({ me: ME, inbox: [], outbox: [sent] });
  assert.deepEqual(
    shape(taskTimeline(only(lin).task, true)),
    [["task", "09:00", "-", ""], ["receipt", "09:01", "-", "accepted"], ["receipt", "09:02", "-", "started"], ["message", "09:03", "peer", "哪个字段？"]],
    "the task, then receipts and messages as they happened",
  );
});

// ---- what the marks on a task count ----------------------------------------------------------------------
// "Looked at" is a count the service keeps on the task (seenThread): how many of the other side's
// messages in its thread have been seen. A count, not a set of ids in the panel, because the panel
// is rebuilt whenever it is reopened — a set there came back empty and every message counted again.

test("a task counts the other side's messages not looked at yet; looking at them clears the count", () => {
  const { buildConversations } = load();
  const thread = [said("msg_m0000000004", "2026-01-01T10:05:00.000Z", "在改了", "peer"), said("msg_m0000000005", "2026-01-01T10:06:00.000Z", "快好了", "peer")];
  const build = (seenThread) => only(buildConversations({ me: ME, inbox: [task("msg_task0000004", { ts: "2026-01-01T10:00:00.000Z", thread, seenThread })], outbox: [] })[0]).unseen;
  assert.equal(build(undefined), 2);
  assert.equal(build(1), 1, "one has been looked at");
  assert.equal(build(2), 0);
  assert.equal(build(9), 0, "a count past the end is clamped, not negative");
});

test("what has been looked at stays looked at when the list is loaded again from the service", () => {
  // The whole point: the panel keeps nothing between openings, so the count must come with the task.
  const { buildConversations } = load();
  const stored = { ...task("msg_task0000010", { ts: "2026-01-01T10:00:00.000Z", thread: [said("msg_m0000000010", "2026-01-01T10:05:00.000Z", "在改", "peer")] }), readAt: "2026-01-01T11:00:00.000Z", seenThread: 1 };
  const [fresh] = buildConversations({ me: ME, inbox: [JSON.parse(JSON.stringify(stored))], outbox: [] });
  assert.deepEqual([only(fresh).unseen, fresh.unread], [0, 0], "a reopened panel shows nothing new for a task that was looked at");
  // A reply that arrives after that is news again: two messages now, one seen.
  stored.thread.push(said("msg_m0000000011", "2026-01-01T12:00:00.000Z", "改好了", "peer"));
  const [again] = buildConversations({ me: ME, inbox: [stored], outbox: [] });
  assert.equal(only(again).unseen, 1);
});

test("an ordinary message stops counting once looked at; it does not have to be answered", () => {
  const { buildConversations } = load();
  const received = { ...task("msg_task0000005", { ts: "2026-01-01T10:00:00.000Z", thread: [said("msg_m0000000006", "2026-01-01T10:05:00.000Z", "收到", "peer")] }), seenThread: 1 };
  const [lin] = buildConversations({ me: ME, inbox: [received], outbox: [] });
  assert.equal(only(lin).unseen, 0);
});

test("a question the other side asked keeps counting as open until it is answered, looked at or not", () => {
  const { buildConversations } = load();
  const counts = (thread, seenThread) => {
    const [lin] = buildConversations({ me: ME, inbox: [{ ...task("msg_task0000006", { ts: "2026-01-01T10:00:00.000Z", thread }), seenThread }], outbox: [] });
    return [only(lin).unseen, only(lin).openQuestions];
  };
  const question = asked("msg_q0000000006", "2026-01-01T10:05:00.000Z", "用哪个？");
  assert.deepEqual(counts([question], undefined), [1, 1]);
  assert.deepEqual(counts([question], 1), [0, 1], "looked at, but still waiting for an answer");
  assert.deepEqual(counts([{ ...question, answer: { text: "a", ts: "2026-01-01T10:06:00.000Z" } }], undefined), [1, 0], "answered: still one message not looked at, but no question waiting");
});

test("my own messages and my own questions are not counted as waiting for me", () => {
  const { buildConversations } = load();
  const sent = task("msg_task0000007", { mine: true, ts: "2026-01-01T10:00:00.000Z", thread: [asked("msg_q0000000007", "2026-01-01T10:05:00.000Z", "用哪个？", "me"), said("msg_m0000000007", "2026-01-01T10:06:00.000Z", "在等", "me")] });
  const [lin] = buildConversations({ me: ME, inbox: [], outbox: [sent] });
  assert.deepEqual([only(lin).unseen, only(lin).openQuestions], [0, 0]);
});

test("the conversation's counts are the sums over its tasks, and an unread task counts as one", () => {
  const { buildConversations } = load();
  const read = task("msg_task0000008", { ts: "2026-01-01T10:00:00.000Z", readAt: "2026-01-01T11:00:00.000Z", thread: [asked("msg_q0000000008", "2026-01-01T10:05:00.000Z", "哪个？")] });
  const unread = task("msg_task0000009", { ts: "2026-01-01T11:00:00.000Z", thread: [said("msg_m0000000008", "2026-01-01T11:05:00.000Z", "在改", "peer")] });
  const [lin] = buildConversations({ me: ME, inbox: [read, unread], outbox: [] });
  assert.equal(lin.unread, 3, "one unread task, plus two messages not looked at");
  assert.equal(lin.openQuestions, 1);
});

// ---- the list row ----------------------------------------------------------------------------------------

test("the list shows the newest task's title, and a task is placed by the newest thing that happened in it", () => {
  const { buildConversations } = load();
  const [quiet] = buildConversations({ me: ME, inbox: [task("msg_task0000010", { ts: "2026-01-01T10:00:00.000Z", title: "补分页参数" })], outbox: [] });
  assert.equal(quiet.lastText, "lastMessage：补分页参数");
  const [chatty] = buildConversations({ me: ME, inbox: [task("msg_task0000011", { ts: "2026-01-01T10:00:00.000Z", title: "加索引", thread: [said("msg_m0000000009", "2026-01-01T10:01:00.000Z", "好的，在改", "peer")] })], outbox: [] });
  assert.equal(chatty.lastText, "lastMessage：加索引", "the row is the task's title, not the latest message");
  assert.equal(only(chatty).lastTs, "2026-01-01T10:01:00.000Z", "but the task is placed by its latest message");
});

test("filtering: open keeps only conversations with unfinished work; direction keeps those with a task that way", () => {
  const { buildConversations, visibleConversations } = load();
  const conversations = buildConversations({
    me: ME,
    inbox: [task("msg_task0000012", { from: LIN, ts: "2026-01-03T10:00:00.000Z", status: "running" }), task("msg_task0000013", { from: ZHANG, ts: "2026-01-02T10:00:00.000Z", status: "done" })],
    outbox: [task("msg_task0000014", { to: LIN, mine: true, ts: "2026-01-01T10:00:00.000Z", status: "delivered" })],
  });
  const names = (options) => visibleConversations(conversations, options).map((c) => c.peer.name);
  assert.deepEqual(names(), ["Lin Da"], "default is open work only");
  assert.deepEqual(names({ filter: "all" }), ["Lin Da", "Zhang San"]);
  assert.deepEqual(names({ filter: "all", direction: "sent" }), ["Lin Da"], "only Lin has a task I sent");
  assert.deepEqual(names({ filter: "all", direction: "mine" }), ["Lin Da", "Zhang San"], "both have a task I am running");
  assert.deepEqual(names({ filter: "all", query: "后端" }), ["Zhang San"], "search matches the role too");
  assert.deepEqual(names({ filter: "all", query: "nobody" }), []);
});

test("a conversation keyed for a group would sit beside peer ones without changing the key shape", () => {
  const { conversationKey } = load();
  assert.equal(conversationKey("nc_lin000000001"), "peer:nc_lin000000001");
});

// ---- discovered agents -------------------------------------------------------------------------------------

test("a discovered agent has a conversation before any task exists, so a first task can be sent", () => {
  const { buildConversations } = load();
  const conversations = buildConversations({ me: ME, inbox: [], outbox: [], agents: [discovered(WANG)] });
  assert.deepEqual(conversations.map((c) => [c.key, c.peer.name]), [["peer:nc_wang000000001", "Wang Wu"]]);
  const [wang] = conversations;
  assert.equal(wang.fresh, true, "marked as a conversation with nothing in it yet");
  assert.deepEqual(wang.tasks, []);
  assert.deepEqual([wang.unread, wang.openQuestions, wang.lastText], [0, 0, ""]);
});

test("an agent that is both discovered and in the records is one conversation, named as discovery reports it", () => {
  const { buildConversations } = load();
  // The record still carries the name Lin Da used before; discovery has the current one.
  const conversations = buildConversations({
    me: ME,
    inbox: [task("msg_task0000015", { from: { ...LIN, name: "Lin Da (old)", role: "" }, ts: "2026-01-01T10:00:00.000Z" })],
    outbox: [],
    agents: [discovered(LIN)],
  });
  assert.equal(conversations.length, 1, "not one conversation for the record and another for the agent");
  assert.deepEqual([conversations[0].peer.name, conversations[0].peer.role], ["Lin Da", "前端"], "discovery is the fresher source for who someone is");
  assert.deepEqual([conversations[0].fresh, conversations[0].tasks.length], [false, 1]);
});

test("conversations with history come before ones that are still empty", () => {
  const { buildConversations } = load();
  const conversations = buildConversations({
    me: ME,
    inbox: [task("msg_task0000016", { from: LIN, ts: "2026-01-02T10:00:00.000Z" })],
    outbox: [task("msg_task0000017", { to: ZHANG, mine: true, ts: "2026-01-03T10:00:00.000Z" })],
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
  const conversations = buildConversations({ me: ME, inbox: [task("msg_task0000018", { from: WANG, ts: "2026-01-01T10:00:00.000Z" })], outbox: [], agents: [discovered(LIN)] });
  assert.deepEqual(conversations.map((c) => [c.peer.name, Boolean(c.fresh)]), [["Wang Wu", false], ["Lin Da", true]], "history outranks an empty conversation, discovered or not");
});

test("without the discovered agents nothing changes: conversations only for parties in the records", () => {
  const { buildConversations } = load();
  const conversations = buildConversations({ me: ME, inbox: [task("msg_task0000019", { from: LIN, ts: "2026-01-01T10:00:00.000Z" })], outbox: [] });
  assert.deepEqual(conversations.map((c) => [c.peer.name, c.fresh]), [["Lin Da", false]]);
});

test("a malformed entry among the discovered agents is skipped rather than breaking the list", () => {
  const { buildConversations } = load();
  const conversations = buildConversations({ me: ME, inbox: [], outbox: [], agents: [null, {}, { name: "no id" }, discovered(WANG)] });
  assert.deepEqual(conversations.map((c) => c.peer.name), ["Wang Wu"]);
});

// ---- a task sent from here is open until the other side is done with it ------------------------------------

test("a task just sent, not yet picked up by the other side, is open", () => {
  const { taskIsOpen } = load();
  assert.equal(taskIsOpen({ status: "delivered" }), true, "delivered means sent and waiting, not finished");
  assert.equal(taskIsOpen({ status: "sending" }), true);
  for (const status of ["done", "failed", "declined"]) assert.equal(taskIsOpen({ status }), false, status);
});

test("a first task sent to someone new makes their conversation one with something in it", () => {
  const { buildConversations } = load();
  const [after] = buildConversations({
    me: ME,
    inbox: [],
    outbox: [task("msg_task0000020", { to: WANG, mine: true, ts: "2026-01-01T10:00:00.000Z", status: "delivered" })],
    agents: [discovered(WANG)],
  });
  assert.deepEqual([after.fresh, after.lastText], [false, "lastMessage：msg_task0000020"]);
});

// ---- a party taken off the list stays off, records and all, until it comes back online ------------------

test("a hidden party has no conversation: neither its empty row nor the records with it are listed", () => {
  const { buildConversations } = load();
  const conversations = buildConversations({
    me: ME,
    inbox: [task("msg_task0000021", { from: LIN, ts: "2026-01-01T10:00:00.000Z" }), task("msg_task0000022", { from: ZHANG, ts: "2026-01-01T09:00:00.000Z" })],
    outbox: [task("msg_task0000023", { to: LIN, mine: true, ts: "2026-01-01T08:00:00.000Z" })],
    agents: [discovered(LIN), discovered(WANG)],
    hidden: [LIN.id],
  });
  assert.deepEqual(conversations.map((c) => c.peer.name), ["Zhang San", "Wang Wu"], "Lin Da's tasks and empty row are both gone; nobody else is affected");
});

test("a party in the records only, never discovered, can be hidden too: that is the 'not on the LAN' row", () => {
  const { buildConversations } = load();
  const without = buildConversations({ me: ME, inbox: [task("msg_task0000024", { from: WANG, ts: "2026-01-01T10:00:00.000Z" })], outbox: [], hidden: [] });
  assert.deepEqual(without.map((c) => c.peer.name), ["Wang Wu"]);
  const withHidden = buildConversations({ me: ME, inbox: [task("msg_task0000024", { from: WANG, ts: "2026-01-01T10:00:00.000Z" })], outbox: [], hidden: [WANG.id] });
  assert.deepEqual(withHidden, [], "the record-only party is not shown while hidden");
});

test("without a hidden list nothing changes: a service that does not report one shows every party", () => {
  const { buildConversations } = load();
  const conversations = buildConversations({ me: ME, inbox: [task("msg_task0000025", { from: LIN, ts: "2026-01-01T10:00:00.000Z" })], outbox: [], agents: [discovered(LIN)] });
  assert.deepEqual(conversations.map((c) => c.peer.name), ["Lin Da"]);
});

// ---- the project a task belongs to -----------------------------------------------------------------------

test("a task's project name is what the executor last confirmed, else what the task was sent with", () => {
  const { projectNameOf } = load();
  assert.equal(projectNameOf({ payload: { title: "t" } }), "", "a task that names no project");
  assert.equal(projectNameOf({ payload: { projectName: "cimp" } }), "cimp", "what the task was sent with");
  assert.equal(projectNameOf({ projectName: "cimp2", payload: { projectName: "cimp" } }), "cimp2", "what the executor confirmed last wins");
  assert.equal(projectNameOf({ projectName: "", payload: { projectName: "cimp" } }), "", "a name the executor took away is shown by no one, though the task came with one");
  assert.equal(projectNameOf(null), "");
});

test("the one project going by a task's project name is found whatever the case; two going by it are the owner's to pick", () => {
  const { projectByName } = load();
  const projects = [
    { projectId: "p1", title: "cimp-backend", name: "CIMP" },
    { projectId: "p2", title: "tools", name: "" },
    { projectId: "p3", title: "cimp-client", name: "cimp" },
  ];
  assert.equal(projectByName(projects.slice(0, 2), " cimp ")?.projectId, "p1", "case and stray whitespace do not count");
  assert.equal(projectByName(projects, "cimp"), null, "two of this machine's projects go by it");
  assert.equal(projectByName(projects, "shop"), null, "none goes by it");
  assert.equal(projectByName(projects, ""), null, "the task names no project");
  assert.equal(projectByName(null, "cimp"), null, "nor has the host listed any");
});

test("the start dialog opens on the project going by the task's name, and on none, to be chosen, when no project here does", () => {
  const { projectToOpenOn } = load();
  const projects = [
    { projectId: "p1", title: "cimp-backend", name: "CIMP" },
    { projectId: "p2", title: "tools", name: "" },
    { projectId: "p3", title: "cimp-client", name: "cimp" },
  ];
  const named = (projectName) => ({ payload: { title: "t", projectName } });
  // The name decides, whatever was used last.
  assert.equal(projectToOpenOn(named("cimp"), projects.slice(0, 2), "p2"), "p1", "the project going by that name, however the name is typed");
  assert.equal(projectToOpenOn({ projectName: "cimp", payload: {} }, projects.slice(0, 2), "p2"), "p1", "and the name confirmed last counts the same");
  // A name that none of this machine's projects goes by: nothing is chosen for the owner, so that
  // confirming cannot give it to whichever project happened to be shown.
  assert.equal(projectToOpenOn(named("portal"), projects, "p2"), "", "not the one used last");
  assert.equal(projectToOpenOn(named("portal"), projects.slice(0, 1), "p1"), "", "not even the one chosen before for this very task");
  assert.equal(projectToOpenOn(named("cimp"), projects, "p2"), "", "nor one of two projects that go by it");
  assert.equal(projectToOpenOn(named("portal"), [], "p2"), "", "nor when no project can be listed");
  // A task that names no project opens on what was used before, as it always did.
  assert.equal(projectToOpenOn({ payload: { title: "t" } }, projects, "p2"), "p2");
  assert.equal(projectToOpenOn(named("   "), projects, "p3"), "p3", "a blank name is no name");
});
