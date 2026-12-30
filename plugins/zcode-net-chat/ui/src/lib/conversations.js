// Everything here works on plain data and touches no DOM, so the tests run it on their own
// (tests/panel.test.mjs). It turns the inbox and the outbox — two lists of tasks, each carrying
// its own thread — into conversations: one per other party, holding that party's tasks, oldest
// first. What was said about a task stays with that task; it is shown in the task's drawer, not
// beside the tasks.

/**
 * The key is `peer:<id>` rather than the bare id so that a later `group:<id>` fits the same
 * shape without changing how conversations are keyed, listed or sorted.
 */
export const conversationKey = (peerId) => `peer:${peerId}`;

/**
 * The states in which a task still counts as open. A received task runs new -> accepted ->
 * starting -> running; one sent from here runs sending -> delivered -> accepted -> running.
 * Both are open until the other side finishes, declines or fails.
 */
export const OPEN_TASK_STATUSES = new Set(["new", "accepted", "starting", "running", "sending", "delivered"]);
export const taskIsOpen = (task) => OPEN_TASK_STATUSES.has(task.status);

// Threads were once stored as plain `replies`; read either shape.
export const threadOf = (item) => (Array.isArray(item.thread) ? item.thread : (item.replies ?? []).map((entry, index) => ({ id: `legacy_${index}`, text: entry.text, from: entry.to ? "me" : "peer", fromName: entry.from ?? entry.to ?? "", ts: entry.ts })));

/**
 * What the timeline is sorted by. A real ISO timestamp compares correctly as text; a
 * missing or malformed one sorts before every real one, so one odd record cannot drag an
 * item to the wrong place the way the text "undefined" would.
 */
export const orderKey = (item) => (Number.isFinite(Date.parse(item.ts)) ? String(item.ts) : "");
// Within one timestamp: the task, then what was said about it, then the receipts.
export const rankOf = (item) => (item.type === "task" ? 0 : item.type === "message" ? 1 : 2);

/** A message of a task's thread, with who wrote it settled: "me" is this machine, anything else the other party. */
export function threadMessage(task, entry, mine) {
  return {
    id: entry.id ?? `${task.id}:${entry.ts}`,
    ts: entry.ts,
    text: String(entry.text ?? ""),
    // Files by reference, as the service keeps them: `path` and `fetched` say whether this
    // machine has the bytes (see net_chat_read_attachment), `error` why it does not.
    attachments: Array.isArray(entry.attachments) ? entry.attachments.map((file) => ({ ...file })) : [],
    options: Array.isArray(entry.options) ? entry.options : [],
    answer: entry.answer ? { text: entry.answer.text, ts: entry.answer.ts } : null,
    answerOf: entry.answerOf ?? null,
    mine,
    // A message this machine wrote that never reached the other side.
    failed: mine && entry.delivery === "failed",
    error: mine ? (entry.error ?? null) : null,
  };
}

/**
 * Everything that happened around one task, oldest first: the task itself, the messages
 * exchanged about it and the receipts the other side sent. This is what the drawer shows.
 */
export function taskTimeline(task, mine) {
  const items = [{ type: "task", ts: task.ts, task }];
  for (const entry of threadOf(task)) {
    items.push({ type: "message", ...threadMessage(task, entry, entry.from === "me") });
  }
  // Receipts exist only on a task this machine sent: they are the other side's progress. They
  // have no id of their own; "receipt:<ts>" is what the panel names them by (see threadEntryById).
  for (const receipt of task.receipts ?? []) {
    items.push({ type: "receipt", id: `receipt:${receipt.ts ?? ""}`, ts: receipt.ts, status: receipt.status, detail: receipt.detail ?? "", fed: receipt.fed ?? null });
  }
  items.sort((a, b) => orderKey(a).localeCompare(orderKey(b)) || rankOf(a) - rankOf(b) || String(a.id ?? "").localeCompare(String(b.id ?? "")));
  return items;
}

/** How many of the other side's messages in this task's thread have been looked at. */
export function seenThreadOf(task) {
  return Math.min(Number.isInteger(task.seenThread) ? task.seenThread : 0, threadOf(task).filter((entry) => entry.from !== "me").length);
}

/**
 * One task as the chat shows it: the task itself, which side it is on, and what is new in it.
 * `mine` means this machine sent it.
 */
export function taskEntry(task, mine) {
  const messages = threadOf(task).map((entry) => threadMessage(task, entry, entry.from === "me"));
  const theirs = messages.filter((message) => !message.mine);
  // A question only waits while the task does: on a task that is over (withdrawn, declined,
  // finished) an unanswered one is history, not something to come back for.
  const over = ["withdrawn", "withdrawing", "declined", "done", "failed"].includes(task.status);
  const openQuestions = over ? [] : theirs.filter((message) => message.options.length > 0 && !message.answer);
  return {
    id: task.id,
    ts: task.ts,
    task,
    mine,
    // The newest thing that happened around the task decides where it sits and how it is listed.
    lastTs: taskTimeline(task, mine).at(-1)?.ts ?? task.ts,
    // Messages from the other side that have not been looked at yet. What has been looked
    // at is kept by the service as a count on the task (seenThread), so it is still true
    // after the panel is closed and reopened. Opening the task's drawer is what looks at
    // them; a question is counted here too until it is looked at, and separately below
    // until it is answered.
    unseen: Math.max(0, theirs.length - seenThreadOf(task)),
    openQuestions: openQuestions.length,
  };
}

/**
 * Builds the conversations from both lists, one per other party.
 *
 * `agents` are the parties discovered on the LAN. Each gets a conversation even before there
 * is anything in it, so that a first task can be sent to someone new. For a party that is
 * both discovered and in the records, what discovery reports wins for the name and role,
 * because it is the fresher of the two.
 *
 * `hidden` are the parties the user took off the list. Their records are kept, but not shown:
 * the party comes back by itself when it is next seen online (the service drops it from the
 * list then), which is also what brings its old tasks back into the list.
 *
 * `t` is the panel's text function; it is passed in so this module stays free of the DOM.
 */
export function buildConversations({ inbox, outbox, me, agents = [], hidden = [], t = (key) => key }) {
  const byKey = new Map();
  const hiddenKeys = new Set(hidden.map((id) => conversationKey(id)));
  const conversationFor = (peer) => {
    const key = conversationKey(peer.id);
    let conversation = byKey.get(key);
    if (!conversation) {
      conversation = { key, peer: { id: peer.id, name: peer.name ?? "?", role: peer.role ?? "" }, tasks: [] };
      byKey.set(key, conversation);
    }
    return conversation;
  };
  // Discovered parties come first, so they set the name and role the list shows. One the user
  // took off the list is left out even while it is still online: it comes back when it has
  // been away and is seen again, which is when the service stops listing it as hidden.
  for (const agent of agents) {
    if (!agent?.id || hiddenKeys.has(conversationKey(agent.id))) continue;
    conversationFor(agent);
  }
  const add = (task, mine) => {
    // The other party of a task is whoever is not this machine.
    if (hiddenKeys.has(conversationKey(mine ? task.to.id : task.from.id))) return;
    const conversation = conversationFor(mine ? task.to : task.from);
    conversation.tasks.push(taskEntry(task, mine));
  };
  for (const task of outbox) if (task.kind === "task") add(task, true);
  for (const task of inbox) if (task.kind === "task") add(task, false);
  for (const conversation of byKey.values()) {
    // Oldest first, newest last, the way a chat is read: the newest task sits at the bottom.
    conversation.tasks.sort((a, b) => orderKey(a).localeCompare(orderKey(b)));
    const newest = conversation.tasks.at(-1);
    conversation.lastTs = newest?.lastTs ?? "";
    // The list row is the newest task's title; "任务：" in front tells it from a message.
    conversation.lastText = newest ? `${t("lastMessage")}：${newest.task.payload.title ?? ""}` : "";
    // A conversation with nothing in it yet: there is someone to talk to, but no task so far.
    conversation.fresh = conversation.tasks.length === 0;
    conversation.unread = conversation.tasks.reduce((sum, entry) => sum + entry.unseen + (!entry.task.readAt && !entry.mine ? 1 : 0), 0);
    conversation.openQuestions = conversation.tasks.reduce((sum, entry) => sum + entry.openQuestions, 0);
    conversation.sent = conversation.tasks.filter((entry) => entry.mine).length;
    conversation.received = conversation.tasks.length - conversation.sent;
  }
  return [...byKey.values()].sort((a, b) => String(b.lastTs).localeCompare(String(a.lastTs)));
}

/** The timeline of one task of a conversation, built when its drawer is opened. */
export const timelineOf = (entry) => (entry?.task ? taskTimeline(entry.task, entry.mine) : []);

/** Whether the conversation still has a task that is not finished. */
export const conversationIsLive = (conversation) => conversation.tasks.some((entry) => taskIsOpen(entry.task));

/**
 * Conversations as the list shows them. `direction` keeps the conversations that have a
 * task in that direction; the conversation itself is always shown whole, because cutting
 * the other side's tasks out of a dialogue would make it unreadable.
 */
export function visibleConversations(conversations, { filter = "open", query = "", direction = "all" } = {}) {
  const needle = query.trim().toLowerCase();
  return conversations.filter((conversation) => {
    if (filter === "open" && !conversationIsLive(conversation)) return false;
    if (direction === "sent" && !conversation.sent) return false;
    if (direction === "mine" && !conversation.received) return false;
    if (needle && !`${conversation.peer.name} ${conversation.peer.role}`.toLowerCase().includes(needle)) return false;
    return true;
  });
}

// ---- projects -------------------------------------------------------------------------------------
// What a directory goes by among teammates' machines (the service keeps the names, one
// record per directory). Everything here works on plain data, like the rest of this module.

/** The name a task's project goes by: what the executor last confirmed, else what the task was sent with; "" when it has none. */
export const projectNameOf = (item) => String((item?.projectName ?? item?.payload?.projectName) ?? "").trim();

/** What two names must share to be the same project: case and stray whitespace do not count. */
export const projectNameKey = (name) => String(name ?? "").trim().replace(/\s+/g, " ").toLowerCase();

/**
 * The one project of this machine that goes by a name, or null when none or two of them do:
 * which of two is the owner's to pick. `projects` are as net_chat_list_projects lists them.
 */
export function projectByName(projects, name) {
  const wanted = projectNameKey(name);
  if (!wanted) return null;
  const found = (projects ?? []).filter((entry) => projectNameKey(entry?.name) === wanted);
  return found.length === 1 ? found[0] : null;
}

/**
 * The local project the "start" dialog opens on for a task ("" = on none, to be chosen),
 * as net_chat_list_projects lists them. A task that names its project opens on the one of
 * this machine that goes by that name, and on none when none or two of them do: which of
 * the directories here is that project is the owner's to say, not whichever was used
 * last. A task that names no project opens on `previous`, what was used before.
 */
export const projectToOpenOn = (item, projects, previous) => {
  const named = projectByName(projects, projectNameOf(item));
  return named ? named.projectId : projectNameOf(item) ? "" : previous;
};
