// The panel's state and everything that changes it. The components read `state` (a reactive
// object) and call the actions; nothing here knows about the DOM beyond the toast, which is
// the one piece of feedback that is not part of any one view.
//
// What is kept in the state is what the old panel kept: the four lists as the service sent them
// (status, agents, inbox, outbox), which conversation and task are open, the drafts typed in the
// boxes, the per-task execution state of the "start" dialog, and the detail fetched when a
// drawer opens.
import { reactive, computed, ref } from "vue";
import { call, bridge, POLL_TIMEOUT_MS, setOpenTaskHandler } from "./bridge.js";
import { t, explain, pickLang, pickHost, setLang, setHostName } from "./text.js";
import { buildConversations, visibleConversations, threadOf, projectToOpenOn, projectNameOf, projectNameKey } from "./conversations.js";
import { APP } from "../version.js";
import { toast } from "./toast.js";

export const state = reactive({
  booted: false,
  busy: false,
  status: null,
  agents: [],
  // Parties the user took off the list (see the service's forgetAgent); their records stay.
  hidden: [],
  inbox: [],
  outbox: [],
  // Which conversation is open (its key), which task the drawer shows, the search in the list,
  // and which task the "start" dialog is asking a project for.
  conversation: null,
  drawer: null,
  convQuery: "",
  executeDialog: null,
  // The task being drafted in each conversation.
  taskDrafts: new Map(),
  // How tall the user dragged each box ("task" for the task box, "thread" for the drawer's reply box).
  inputHeights: new Map(),
  // The focusKey of the reply box a message is being sent from, so that one box alone is locked meanwhile.
  sendingThread: null,
  // The conversation whose "more" menu is open (its key), and the thread message whose own
  // menu is open (its id): one of each at a time.
  menuOpen: null,
  messageMenu: null,
  settingsOpen: false,
  // Set when the sheet is opened, cleared once it has taken the focus.
  settingsJustOpened: false,
  form: null,
  projects: null,
  openDetails: new Set(),
  detail: new Map(),
  drafts: new Map(),
  exec: new Map(),
  decline: new Set(),
  // Sent tasks whose "take it back" confirmation is open in the drawer.
  withdraw: new Set(),
  forgetConfirm: null,
  // The image shown large over everything (see ImageLightbox): `{ file, dataUrl }`, or null.
  lightbox: null,
  seq: 0,
});

// ---- derived ----------------------------------------------------------------------------------------

/** The conversations built from what is loaded: every party discovered or in the records, with history first. */
export const conversations = computed(() =>
  buildConversations({
    inbox: state.inbox,
    outbox: state.outbox,
    me: state.status?.identity ?? {},
    agents: state.agents,
    hidden: state.hidden,
    t,
  }));
// The list is never filtered: finished conversations stay beside open ones, and only the
// search narrows it.
export const listOptions = () => ({ filter: "all", query: state.convQuery, direction: "all" });
export const shownConversations = computed(() => visibleConversations(conversations.value, listOptions()));
/** The conversation to show when none is chosen: the first one the search leaves, or nothing. */
export const defaultConversation = () => shownConversations.value[0]?.key ?? null;
export const currentConversation = computed(() => conversations.value.find((conversation) => conversation.key === state.conversation) ?? null);
/** The task the drawer shows, with its conversation. */
export const openEntry = computed(() => {
  const conversation = currentConversation.value;
  return conversation?.tasks.find((entry) => entry.task.id === state.drawer) ?? null;
});
/** The item the "start" dialog is asking about. */
export const executeItemOfDialog = computed(() => [...state.inbox, ...state.outbox].find((item) => item.id === state.executeDialog) ?? null);

// ---- loading ----------------------------------------------------------------------------------------

/**
 * What of the Feishu state the open settings sheet has to be redrawn for: whether the
 * bridge runs, who is bound, and whether an invitation is out. How long is left on that
 * invitation is left out — it changes with every poll and nothing on the sheet depends
 * on it but a number that is fine a few seconds stale.
 */
function feishuSignature(feishu) {
  if (!feishu) return "none";
  return JSON.stringify({
    state: feishu.state,
    lastError: feishu.lastError ?? null,
    configured: feishu.configured,
    hasSecret: feishu.hasSecret,
    bindings: (feishu.bindingsList ?? []).map((entry) => entry.openId),
    invitation: feishu.invitation?.code ?? null,
    notify: feishu.feishuNotify === true,
    autoAnswer: feishu.autoAnswer,
  });
}

export async function refresh({ silent = false } = {}) {
  if (!silent) state.busy = true;
  try {
    const [status, agents] = await Promise.all([call("net_chat_status"), call("net_chat_list_agents")]);
    // Always load both: a conversation is built from what was sent and what was received,
    // and the unread badge on the tab counts the inbox even while another tab is shown.
    const [inbox, outbox] = await Promise.all([
      call("net_chat_inbox", { limit: 100, includeHandled: true }),
      call("net_chat_outbox", { limit: 100 }),
    ]);
    state.inbox = inbox.items ?? [];
    state.outbox = outbox.items ?? [];
    state.status = status;
    state.agents = agents.agents ?? [];
    // Older services do not report it; nothing is hidden then.
    state.hidden = Array.isArray(agents.hidden) ? agents.hidden : [];
  } catch (error) {
    if (error.code !== "timeout") toast(explain(error), true);
    if (!state.status) fatal.value = { title: t("fatalTitle"), message: explain(error) };
  } finally {
    if (!silent) state.busy = false;
  }
}

/** The page to show instead of the panel when the service cannot be reached; null once it can. */
export const fatal = ref(null);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Long-polls the service; every event (peer up/down, new mail, receipts) triggers one refresh. */
export async function pollLoop() {
  let backoff = 1000;
  for (;;) {
    try {
      const result = await call("net_chat_poll", { since: state.seq }, POLL_TIMEOUT_MS);
      state.seq = result.seq ?? state.seq;
      if (result.events?.length) {
        // A project's name was given, changed or taken away: the project list carries the
        // names, so it is loaded afresh the next time it is needed.
        if (result.events.some((event) => event.type === "projects")) state.projects = null;
        await refresh({ silent: true });
      }
      backoff = 1000;
    } catch (error) {
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 15_000);
    }
  }
}

// ---- conversations ----------------------------------------------------------------------------------

/**
 * Opens a conversation. On a wide panel the list stays beside it; on a narrow one the
 * conversation replaces the list until the user goes back.
 */
export async function openConversation(key) {
  state.conversation = key;
  state.drawer = null;
  state.menuOpen = null;
  state.forgetConfirm = null;
  await refresh();
}

/** Back from a conversation to the list; on a wide panel the list was never hidden. */
export function closeConversation() {
  state.conversation = null;
  state.drawer = null;
  state.menuOpen = null;
}

/**
 * Takes the party of a conversation off the list. The service remembers it (and its old
 * records stay), so the row is gone until the party is next seen coming online; a
 * conversation that was open moves back to the list rather than showing someone removed.
 */
export async function forgetAgent(conversation) {
  state.menuOpen = null;
  state.forgetConfirm = null;
  const wasOpen = state.conversation === conversation.key;
  if (wasOpen) {
    state.conversation = null;
    state.drawer = null;
  }
  try {
    await call("net_chat_forget_agent", { agentId: conversation.peer.id });
    toast(t("removedToast", { name: conversation.peer.name }));
  } catch (error) {
    toast(explain(error), true);
  }
  await refresh({ silent: true });
  if (wasOpen) {
    const first = defaultConversation();
    if (first) await openConversation(first);
  }
}

// ---- tasks: sending ---------------------------------------------------------------------------------

export const MAX_TASK_TITLE = 80;

/**
 * The box's text as the task the service is sent. The whole text is the request; the title
 * is its first line, cut to the length a session title may have. The title is what lists and
 * session tabs show, so it only has to be recognisable.
 */
export function taskFromText(text) {
  const body = text.trim();
  const firstLine = body.split(/\r?\n/)[0].trim();
  const title = firstLine.length > MAX_TASK_TITLE ? `${firstLine.slice(0, MAX_TASK_TITLE - 1)}…` : firstLine;
  return { title, body };
}

/** The text typed for a task in one conversation, kept while the panel is open so switching does not lose it. */
export function taskDraft(conversation) {
  let draft = reactive(state.taskDrafts.get(conversation.key) ?? { text: "", busy: false });
  if (!state.taskDrafts.has(conversation.key)) state.taskDrafts.set(conversation.key, draft);
  return draft;
}

/** Sends the task typed for this conversation to its other party. The text is kept if sending fails. */
export async function sendTaskFromConversation(conversation) {
  const draft = taskDraft(conversation);
  if (!draft.text.trim()) return toast(t("needText"), true);
  draft.busy = true;
  try {
    const result = await call("net_chat_send_task", { agent: conversation.peer.id, ...taskFromText(draft.text) });
    const delivered = result.delivered === true;
    toast(t(delivered ? "sentOk" : "sentFail", { name: conversation.peer.name }), !delivered);
    state.taskDrafts.delete(conversation.key);
    await refresh({ silent: true });
    return true;
  } catch (error) {
    toast(explain(error), true);
    draft.busy = false;
    return false;
  }
}

// A task this machine received sits in the inbox; the read mark is what tells them apart
// when both lists happen to hold the same id.
export const isReceived = (task) => state.inbox.some((item) => item.id === task.id);

// ---- drawer -----------------------------------------------------------------------------------------

export function openDrawer(taskId) {
  state.drawer = taskId;
  const task = [...state.inbox, ...state.outbox].find((item) => item.id === taskId) ?? null;
  if (!state.detail.has(taskId)) {
    // The whole text and the transcript are fetched only when they are looked at.
    void loadDetail(taskId, task && isReceived(task) ? "inbox" : "outbox");
  }
  // Opening the task is what looks at it: the task itself and everything said in its thread
  // so far. The service keeps that, so it is still true after the panel is reopened. The
  // loaded copy is updated first so the count is gone in the render that follows.
  if (task) {
    task.readAt = task.readAt ?? new Date().toISOString();
    task.seenThread = threadOf(task).filter((entry) => entry.from !== "me").length;
  }
  state.drawerJustOpened = true;
  void call("net_chat_mark_read", { ids: [taskId] }).then(() => refresh({ silent: true }), () => {});
}

export function closeDrawer() {
  state.drawer = null;
}

/**
 * Shows one task wherever it is: the conversation that holds it, with its drawer open.
 * For the host's `netchat/openTask` notification, which may arrive before the list has
 * the task (the panel has just loaded), so the list is brought up to date first. A
 * task nobody has in the end is left alone.
 */
export async function showTask(taskId) {
  if (!conversations.value.some((conversation) => conversation.tasks.some((entry) => entry.task.id === taskId))) {
    await refresh({ silent: true }).catch(() => {});
  }
  const conversation = conversations.value.find((entry) => entry.tasks.some((item) => item.task.id === taskId));
  if (!conversation) return;
  await openConversation(conversation.key);
  openDrawer(taskId);
}

/**
 * The list item is always the fresh one; the detail fetched when the drawer was opened only
 * contributes what lists leave out (the whole text, the transcript). Status, receipts and
 * session must come from the list, or a started task would still offer "start".
 */
export function withDetail(item) {
  const detail = state.detail.get(item.id)?.item;
  if (!detail) return item;
  // Spreading a missing session would yield `{}`, which reads as "has a transcript".
  const session = detail.payload?.session ?? item.payload?.session;
  return {
    ...detail,
    ...item,
    payload: { ...detail.payload, ...(session ? { session: { ...detail.payload.session, ...item.payload.session } } : {}) },
  };
}

export function toggleTaskDetail(itemId) {
  const key = `task:${itemId}`;
  if (state.openDetails.has(key)) state.openDetails.delete(key);
  else state.openDetails.add(key);
  state.drawerJustOpened = false;
}

/** Lists carry teasers; the whole item, plus a window of its transcript, is fetched when the drawer opens. */
export async function loadDetail(id, box, offset = 0) {
  const entry = state.detail.get(id) ?? reactive({ item: null, messages: [], total: 0, loading: false, error: null });
  state.detail.set(id, entry);
  entry.loading = true;
  try {
    const item = (await call("net_chat_get_item", { id, box, offset, limit: 50 })).item;
    const session = item.payload.session;
    entry.item = offset ? entry.item : item;
    entry.messages = offset && session ? entry.messages.concat(session.messages) : session?.messages ?? [];
    entry.total = session?.total ?? 0;
    entry.error = null;
  } catch (error) {
    entry.error = error.message;
  }
  entry.loading = false;
}

// ---- thread messages --------------------------------------------------------------------------------

/** Puts a message into a task's thread from this machine, whichever side of it this machine is. */
export function writeIntoThread(task, payload) {
  return isReceived(task)
    ? call("net_chat_respond", { itemId: task.id, action: "reply", ...payload })
    : call("net_chat_write_thread", { taskId: task.id, ...payload });
}

/**
 * Sends the message typed for a task, with the image picked for it (if any). The image's bytes
 * go up first (net_chat_upload_attachment: the sandboxed frame can reach the service in no
 * other way than through a call), and the message then names what came back.
 */
export async function sendThreadMessage(task, { attachments = [] } = {}) {
  const key = `thread:${task.id}`;
  const text = (state.drafts.get(key) ?? "").trim();
  if (!text && !attachments.length) return toast(t("needText"), true);
  const focusKey = `thread.${task.id}`;
  state.sendingThread = focusKey;
  try {
    const attachmentIds = [];
    for (const file of attachments) {
      const { attachment } = await call("net_chat_upload_attachment", { taskId: task.id, name: file.name, mime: file.mime, dataBase64: file.dataBase64 });
      attachmentIds.push(attachment.id);
    }
    await writeIntoThread(task, { text, ...(attachmentIds.length ? { attachmentIds } : {}) });
    state.drafts.delete(key);
  } catch (error) {
    toast(explain(error), true);
    state.sendingThread = null;
    return false;
  }
  state.sendingThread = null;
  await refresh({ silent: true });
  state.threadStickToEnd = true;
  return true;
}

// ---- attachments: showing them -------------------------------------------------------------------------

/** The most the panel sends in one file, as the service accepts it from the panel (core/consts.mjs). */
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
/** How many files one message may carry, as the service enforces it (core/consts.mjs). */
export const MAX_ATTACHMENTS_PER_MESSAGE = 3;
/**
 * The extensions the service takes (core/consts.mjs, ATTACHMENT_EXTENSIONS), for judging a
 * picked file by its name — browsers report no type for many of these. Kept in step by hand;
 * the service refuses what is not on its own table, so a stray entry here only costs a toast.
 */
export const ATTACHMENT_EXTENSIONS = new Set((
  "png jpg jpeg gif webp svg bmp pdf doc docx xls xlsx ppt pptx odt ods txt md markdown csv json xml html htm yaml yml toml log ini "
  + "zip 7z rar gz tgz tar py java js mjs ts jsx tsx c h cpp cc hpp cs go rs sql css scss less"
).split(" "));
export const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"]);
const extensionOf = (name) => (String(name ?? "").toLowerCase().trim().split(".").at(-1) || "");

/** Reads a file the owner picked as the object the message carries: name, type and base64 bytes. */
export function readAttachmentFile(file) {
  return new Promise((resolve, reject) => {
    const extension = extensionOf(file.name);
    if (!ATTACHMENT_EXTENSIONS.has(extension)) return reject(new Error(t("attachType")));
    if (file.size > MAX_ATTACHMENT_BYTES) return reject(new Error(t("attachTooLarge", { mb: MAX_ATTACHMENT_BYTES / 1024 / 1024 })));
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(t("attachUnreadable")));
    reader.onload = () => resolve({ name: file.name, extension, mime: file.type || "", dataBase64: String(reader.result).split(",")[1] ?? "", size: file.size });
    reader.readAsDataURL(file);
  });
}
/** Whether a kept attachment shows as a picture (thumbnail) rather than a file card. */
export const isImageAttachment = (file) => IMAGE_EXTENSIONS.has(extensionOf(file?.name)) || String(file?.mime ?? "").startsWith("image/");

const dataUrls = new Map();
/**
 * The bytes of an attachment this machine has, as a data URL for an <img>. The frame cannot
 * fetch, so the bytes come back through a call; each file is read once and kept.
 */
export function attachmentDataUrl(file) {
  if (!file?.path || !file.fetched) return Promise.resolve(null);
  let pending = dataUrls.get(file.path);
  if (!pending) {
    pending = call("net_chat_read_attachment", { path: file.path })
      .then((result) => `data:${result.mime};base64,${result.dataBase64}`)
      .catch((error) => {
        dataUrls.delete(file.path);
        throw error;
      });
    dataUrls.set(file.path, pending);
  }
  return pending;
}

/** Answers the other party's question with one of its choices. */
export async function answerQuestion(task, option, questionId) {
  const ex = executionOf(task.id);
  ex.busy = true;
  try {
    await writeIntoThread(task, { text: option, answerOf: questionId });
  } catch (error) {
    toast(explain(error), true);
  }
  ex.busy = false;
  await refresh({ silent: true });
  state.threadStickToEnd = true;
}

// ---- received tasks: start, decline -----------------------------------------------------------------

export function executionOf(itemId) {
  let ex = state.exec.get(itemId);
  if (!ex) {
    ex = reactive({});
    state.exec.set(itemId, ex);
  }
  return ex;
}

export async function declineItem(item) {
  const key = `decline:${item.id}`;
  try {
    await call("net_chat_respond", { itemId: item.id, action: "decline", text: (state.drafts.get(key) ?? "").trim() });
    state.drafts.delete(key);
    state.decline.delete(item.id);
    toast(t("stDeclined"));
  } catch (error) {
    toast(explain(error), true);
  }
  await refresh({ silent: true });
}

export async function openSession(sessionId) {
  try {
    await call("net_chat_open_session", { sessionId });
  } catch (error) {
    toast(explain(error), true);
  }
}

/**
 * Puts one message of a task's thread in front of the session doing that task, at the owner's
 * ask (the message row's menu). Only a task this machine is doing has a session here, and only
 * once it has been started; the service says so otherwise, and that is shown.
 */
export async function insertIntoSession(task, message) {
  try {
    // A receipt is named by its time ("receipt:<ts>"); a message by its id.
    const result = await call("net_chat_insert_into_session", { itemId: task.id, messageId: message.type === "receipt" ? `receipt:${message.ts}` : message.id });
    toast(t("insertedIntoSession", { how: result.delivery === "queued" ? t("insertQueued") : t("insertNow") }));
    return true;
  } catch (error) {
    toast(explain(error), true);
    return false;
  }
}

/**
 * Whether the message menu can offer to insert into the session. Which session depends on
 * which side of the task this machine is: a task it is doing has the session doing it (once
 * started; finished counts, the session is still there to ask more of); a task it sent has the
 * session it was sent from, when an agent sent it (one sent from the panel has none).
 */
export const canInsertIntoSession = (task) =>
  Boolean(task) && (isReceived(task) ? Boolean(task.sessionId) : Boolean(task.originSessionId));

// ---- sent tasks: withdraw, resend -------------------------------------------------------------------

/** Whether a sent task can still be taken back: delivered, and not yet taken on over there. */
export const canWithdraw = (item) => item.status === "delivered";

/** Takes a sent task back before the other side has started it; the service tells them. */
export async function withdrawItem(item) {
  const key = `withdraw:${item.id}`;
  const note = (state.drafts.get(key) ?? "").trim();
  try {
    await call("net_chat_withdraw_task", { taskId: item.id, ...(note ? { note } : {}) });
    state.withdraw.delete(item.id);
    state.drafts.delete(key);
    toast(t("withdrawnToast", { title: item.payload.title ?? "" }));
  } catch (error) {
    toast(explain(error), true);
  }
  await refresh({ silent: true });
}

export async function resendItem(item) {
  try {
    const result = await call("net_chat_resend", { itemId: item.id });
    toast(t(result.item.status === "delivered" ? "sentOk" : "sentFail", { name: item.to.name }), result.item.status !== "delivered");
  } catch (error) {
    toast(explain(error), true);
  }
  await refresh({ silent: true });
}

// ---- starting a task: the dialog --------------------------------------------------------------------

// The project chosen last time, so the dialog opens on it: "start" is usually the same
// choice again. The string "none" is the "not in a project" option.
let lastProjectChoice = null;
// The sessions of one project as the host lists them, fetched when the dialog first asks
// for that project and kept for the panel's life ("" = every project). Each entry is
// `{ sessions, failed }`.
export const sessionsOfProject = reactive(new Map());
export const MAX_SESSION_OPTIONS = 50;

/**
 * The sessions the host offers for a project, loaded once per project. A failure is kept
 * as such: the dialog then offers a new session only and says why, rather than retrying
 * on every render.
 */
export async function loadSessions(projectChoice) {
  const key = projectChoice === "none" ? "none" : projectChoice || "";
  if (sessionsOfProject.has(key)) return sessionsOfProject.get(key);
  const entry = reactive({ sessions: [], failed: false, loading: true });
  sessionsOfProject.set(key, entry);
  try {
    const project = (state.projects ?? []).find((candidate) => candidate.projectId === key) ?? null;
    const result = await call("net_chat_list_sessions", project ? { projectId: project.projectId } : {});
    entry.sessions = Array.isArray(result.sessions) ? result.sessions : [];
  } catch (error) {
    entry.failed = true;
  }
  entry.loading = false;
  return entry;
}

/**
 * The project the execute dialog opens on for a task (see projectToOpenOn): "" when the
 * task names a project that none of this machine's goes by, so that one has to be chosen.
 * What was chosen before is `previous` if the dialog was already open for this task, else
 * last time's choice, else the first one listed.
 */
export function defaultProjectChoice(item, projects, previous) {
  return projectToOpenOn(item, projects, previous ?? lastProjectChoice ?? projects[0]?.projectId ?? "");
}

/**
 * What the name field of the execute dialog holds: what the owner typed, else the name the
 * task came with, else the name the project shown already goes by. A task that names its
 * project keeps that name in the field whichever project is shown: it is what the executor
 * is asked to confirm (see projectNameChanges for when that would rename the project).
 */
export function projectNameField(item, ex, projects) {
  if (ex.projectNameTyped) return ex.projectName;
  const choice = ex.projectChoice ?? lastProjectChoice ?? "";
  const shown = (projects ?? []).find((entry) => entry.projectId === choice) ?? null;
  return projectNameOf(item) || shown?.name || "";
}

/**
 * Asks which local project to run the task in, and whether in a new session or one that
 * already exists, then starts it. One dialog for both places a task is started from (the
 * drawer and the bubble in the chat), so the choice is made the same way wherever the
 * button is. The dialog offers "not in a project" as well.
 */
export function openExecuteDialog(item) {
  const ex = executionOf(item.id);
  ex.loadingProjects = true;
  // A session is never preselected: putting a task into an old one is a choice, not a default.
  ex.sessionChoice = "";
  // The name field starts over: what was typed last time was for the project shown then.
  ex.projectName = "";
  ex.projectNameTyped = false;
  ex.projectNameEditing = false;
  // The project the dialog opens on (see defaultProjectChoice). Fixed here rather than
  // left to the select's own first option, so the session list is loaded for the project
  // actually shown.
  if (state.projects) ex.projectChoice = defaultProjectChoice(item, state.projects, ex.projectChoice);
  state.executeDialog = item.id;
  // The focus goes to the project pick once, on the render that shows the dialog.
  state.executeDialogJustOpened = true;
  void (async () => {
    if (state.status?.capabilities?.listProjects && state.projects === null) {
      try {
        state.projects = (await call("net_chat_list_projects")).projects ?? [];
      } catch (error) {
        toast(explain(error), true);
        state.projects = [];
      }
      ex.projectChoice = defaultProjectChoice(item, state.projects, null);
    }
    ex.loadingProjects = false;
    // The sessions of the project the dialog opens on, so the second choice is there at once
    // (none to load while no project is chosen).
    if (state.status?.capabilities?.listSessions && ex.projectChoice) void loadSessions(ex.projectChoice);
    // Only if the dialog is still the one asking about this task (it may have been closed).
    state.executeDialogRev = (state.executeDialogRev ?? 0) + 1;
  })();
}

export function closeExecuteDialog() {
  const id = state.executeDialog;
  state.executeDialog = null;
  state.executeDialogJustOpened = false;
  state.executeDialogRev = (state.executeDialogRev ?? 0) + 1;
  if (id) {
    const ex = state.exec.get(id);
    if (ex) ex.loadingProjects = false;
  }
}

/** The project the dialog shows, as the host lists projects: [] while they are not loaded. */
export const dialogProjects = computed(() => (state.status?.capabilities?.listProjects ? (state.projects ?? []) : []));

/**
 * Starts the task in the project chosen in the dialog ("none" = not in a project), in a
 * new session or, when `session` names one, in that existing session. `projectName` is the
 * name the dialog confirmed for the project (see projectNameField): the service keeps it
 * for the project's directory and tells the sender.
 */
export async function executeItem(item, projectChoice, session = "", projectName = undefined) {
  const ex = executionOf(item.id);
  ex.busy = true;
  try {
    const result = await call("net_chat_respond", {
      itemId: item.id,
      action: "execute",
      // Into an existing session: the project is sent too, so the service checks the
      // session among that project's. Otherwise the project choice says where to start.
      ...(session
        ? { sessionId: session, ...(projectChoice && projectChoice !== "none" ? { projectId: projectChoice } : {}) }
        : projectChoice === "none" ? { noProject: true } : projectChoice ? { projectId: projectChoice } : {}),
      ...(projectName === undefined ? {} : { projectName }),
    });
    const title = result.item?.payload?.title ?? "";
    // Into an existing session the service hands the start off and answers at once (the
    // window switches to that session, which closes this view): the session's title is
    // not in the answer yet, so the toast goes by what was picked.
    const picked = session ? (sessionsOfProject.get(projectChoice)?.sessions ?? []).find((entry) => entry.sessionId === session) : null;
    toast(session ? t("reusedToast", { title, session: picked?.title ?? session }) : t("startedToast", { title }));
    // The names are part of the project list: it is loaded afresh when it is next needed.
    state.projects = null;
  } catch (error) {
    toast(explain(error), true);
  }
  ex.busy = false;
  await refresh({ silent: true });
}

// ---- settings ---------------------------------------------------------------------------------------

export async function openSettings() {
  const status = state.status;
  if (!status) return;
  const who = status.identity ?? {};
  const settings = status.settings ?? {};
  state.form = reactive({
    name: who.name ?? "", role: who.role ?? "", teamKey: "", autoExecute: settings.autoExecute ?? "off", autoAnswer: settings.autoAnswer ?? "off",
    defaultProject: settings.defaultProject ?? "", defaultModel: settings.defaultModel ?? "", announce: settings.announce !== false,
  });
  state.settingsOpen = true;
  state.settingsJustOpened = true;
  if (state.projects === null && status.capabilities?.listProjects) {
    state.projects = [];
    try {
      state.projects = (await call("net_chat_list_projects")).projects ?? [];
    } catch (error) {
      toast(explain(error), true);
    }
  }
}

export function closeSettings() {
  state.settingsOpen = false;
}

export async function requestGrants() {
  try {
    const result = await call("net_chat_request_grants");
    toast(result.granted?.length ? `${t("grant")}：${result.granted.join(", ")}` : t("unknown"));
  } catch (error) {
    toast(explain(error), true);
  }
  await refresh({ silent: true });
}

export async function saveSettings() {
  const f = state.form;
  const who = state.status?.identity ?? {};
  const settings = state.status?.settings ?? {};
  if (!f.name.trim()) return toast(t("displayName"), true);
  const patch = {};
  if (f.name.trim() !== who.name) patch.name = f.name.trim();
  if (f.role.trim() !== (who.role ?? "")) patch.role = f.role.trim();
  if (f.teamKey.trim()) patch.teamKey = f.teamKey.trim();
  if (f.autoExecute !== settings.autoExecute) patch.autoExecute = f.autoExecute;
  if (f.autoAnswer !== (settings.autoAnswer ?? "off")) patch.autoAnswer = f.autoAnswer;
  if (f.defaultProject !== (settings.defaultProject ?? "")) patch.defaultProject = f.defaultProject;
  if (f.defaultModel !== (settings.defaultModel ?? "")) patch.defaultModel = f.defaultModel;
  if (f.announce !== settings.announce) patch.announce = f.announce;
  try {
    if (Object.keys(patch).length) await call("net_chat_update_profile", patch);
    closeSettings();
    toast(t("saved"));
  } catch (error) {
    toast(explain(error), true);
  }
  await refresh({ silent: true });
}

export async function clearTeamKey() {
  try {
    await call("net_chat_update_profile", { teamKey: "" });
    closeSettings();
    toast(t("saved"));
  } catch (error) {
    toast(explain(error), true);
  }
  await refresh({ silent: true });
}

// ---- Feishu (settings) ------------------------------------------------------------------------------
// One section of the settings sheet: the bridge's state, who is waiting to be bound, and
// who is bound. Everything it shows comes from status.feishu, which every refresh carries.

export const feishu = computed(() => state.status?.feishu ?? {});

/** The form holds what is typed, so the sheet can be redrawn while it is open (the Feishu
 * state may change from the bot's side) without putting the saved value back over an edit. */
export const feishuForm = reactive({ appId: undefined, secret: "" });

/** Saves the credentials typed in the sheet; only the fields that were touched go. */
export async function feishuSaveCredentials() {
  const appId = String(feishuForm.appId ?? "").trim();
  const secret = feishuForm.secret ?? "";
  if (!appId) return toast(t("feishuAppId"), true);
  if (!secret && !state.status?.feishu?.hasSecret) return toast(t("feishuAppSecret"), true);
  // What was saved is what the form holds from now on, set before the sheet is redrawn
  // with the answer; the secret field is emptied.
  feishuForm.appId = appId;
  feishuForm.secret = "";
  await feishuAction("net_chat_feishu_configure", { appId, ...(secret ? { appSecret: secret } : {}) }, t("saved"));
}

export async function feishuReconnect() {
  await feishuAction("net_chat_feishu_configure", { appId: state.status?.feishu?.appId ?? "" }, t("feishuReconnect"));
}

export async function feishuAction(name, args, okText) {
  try {
    const result = await call(name, args);
    // okText may go by what came back: the binding says whether reminders were turned on.
    toast(typeof okText === "function" ? okText(result) : okText);
  } catch (error) {
    toast(explain(error), true);
  }
  await refresh({ silent: true });
}

export async function feishuUnbind(openId) {
  await feishuAction("net_chat_feishu_unbind", { openId }, t("feishuUnbind"));
}

/** The Feishu reminder switch; refused by the service while auto-answer is on. */
export async function setFeishuNotify(on) {
  await feishuAction("net_chat_update_profile", { feishuNotify: on }, on ? t("feishuNotifyOn") : t("feishuNotifyOff"));
}

/** Makes the code the owner sends to the bot to bind their Feishu to this machine. */
export async function feishuMakeInvitation() {
  try {
    await call("net_chat_feishu_invite");
  } catch (error) {
    toast(explain(error), true);
  }
  await refresh({ silent: true });
}

// ---- boot -------------------------------------------------------------------------------------------

/**
 * Shakes hands with the host, loads everything, opens the conversation with the newest
 * activity and starts polling. Nothing is shown until the host has answered.
 */
export async function boot() {
  try {
    if (window.parent === window) throw Object.assign(new Error(t("noHostBody")), { code: "no_host" });
    const init = await bridge.request(
      "ui/initialize",
      { appInfo: { name: APP.name, version: APP.version }, appCapabilities: {}, protocolVersion: APP.protocol },
      8000,
    );
    setLang(pickLang(init?.hostContext?.locale));
    setHostName(pickHost(init?.hostContext?.host));
    bridge.notify("ui/notifications/initialized");
    setOpenTaskHandler((taskId) => void showTask(taskId));
    await refresh();
    // Open the conversation with the newest activity, unless there is none to open.
    const first = defaultConversation();
    if (first) await openConversation(first);
    state.booted = true;
    void pollLoop();
  } catch (error) {
    fatal.value = { title: error.code === "no_host" ? t("noHostTitle") : t("fatalTitle"), message: explain(error) };
  }
}
