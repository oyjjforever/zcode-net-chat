import { join } from "node:path";
import { ensureSharedRecords } from "../core/datadir.mjs";
import { createRuntime } from "../core/client.mjs";
import { FileLogger, NetChatError, clip, describeError } from "../core/util.mjs";

// Local ids: the host prefixes them with the plugin id to get the global ones.
export const VIEW_ID = "net-chat";
export const COMMAND_OPEN = "open";
export const SLOT_STATUS = "status";
// The sidebar entry (nav.primary) and the side pane's launcher item both open the panel; they
// carry the badge so that something waiting is seen without the panel open.
export const SLOT_LAUNCHER = "launcher";
export const SLOT_NAV = "open";

const GRANT_ERRORS = {
  "not-granted": ["not_granted", "尚未授予 NetChat 会话权限：请在 NetChat 面板中点击“授予权限”"],
  "host-unavailable": ["host_unavailable", "ZCode 窗口尚未就绪，请稍后重试"],
  unavailable: ["host_unavailable", "当前无法访问 ZCode 会话"],
};

function translate(error) {
  const mapped = GRANT_ERRORS[error?.code];
  return mapped ? new NetChatError(mapped[0], mapped[1]) : error;
}

/** Connects the LAN service to the sessions, notifications and consent APIs of this ZCode. */
function createHost(ctx) {
  const sessions = ctx.sessions;
  const wrap = (action) => async (...args) => {
    try {
      return await action(...args);
    } catch (error) {
      throw translate(error);
    }
  };
  return {
    label: "extension",
    listProjects: wrap(() => sessions.listProjects({})),
    readSession: wrap((sessionId, { cursor, limit }) =>
      sessions.readSession({ sessionId, view: "messages", ...(cursor ? { cursor } : {}), limit }),
    ),
    sessionInfo: wrap(async (sessionId) => {
      const result = await sessions.listSessions({ archived: "include", limit: 200 });
      const hit = (Array.isArray(result?.sessions) ? result.sessions : []).find((entry) => entry.session?.sessionId === sessionId);
      return { title: hit?.title ?? "", workspacePath: hit?.session?.workspacePath ?? "" };
    }),
    // The models a new session can be started with. The host's `models.list` takes nothing and
    // needs no grant; its id ("providerId/modelId") is what createSession takes back as `model`.
    // Only offered when the host has it, so the service can tell whether a model can be chosen.
    ...(typeof ctx.models?.list === "function"
      ? {
          listModels: wrap(async () => {
            const models = await ctx.models.list();
            return {
              models: (Array.isArray(models) ? models : []).map((model) => ({
                id: String(model?.id ?? ""),
                label: String(model?.label ?? model?.id ?? ""),
                provider: String(model?.providerName ?? ""),
              })),
            };
          }),
        }
      : {}),
    visibleSessions: wrap(() => ctx.workbench.visibleSessions()),
    // The sessions a task could be run in, as the host lists them: the ones of one project when
    // a project is given, otherwise every one. Only offered when the host has the method, so the
    // service can tell whether a task can be run in an existing session here (see sendToSession).
    // `target` is the host's own description of the session (workspace, source, id), opaque to the
    // service: sendToSession needs it whole, as a bare id does not say which workspace it is of.
    listSessions: wrap(async ({ project }) => {
      const result = await sessions.listSessions({ ...(project ? { project } : {}), archived: "exclude", limit: 200 });
      return {
        sessions: (Array.isArray(result?.sessions) ? result.sessions : [])
          .filter((entry) => entry?.session?.sessionId)
          .map((entry) => ({
            sessionId: entry.session.sessionId,
            title: String(entry.title ?? ""),
            status: String(entry.status ?? "unknown"),
            running: entry.status === "running",
            target: entry.session,
          })),
      };
    }),
    createSession: wrap(({ project, prompt, model }) => sessions.createSession({ project, prompt, ...(model ? { model } : {}) })),
    // Only offered when the host has it, so the service can tell whether a running session can be fed.
    ...(typeof sessions.sendToSession === "function"
      ? {
          // Puts a message in front of a session that already exists. The host queues it when the
          // session is busy and keeps the session's own model, mode and permissions. The target is
          // given as the session object listSessions returned (the host resolves it by workspace
          // and id; a bare id alone it answers with proto.sessionNotFound), falling back to the id.
          // (The service may add a `mode` for other hosts; the host's schema is strict, so it is
          // left out here.)
          sendToSession: wrap(({ sessionId, target, prompt }) =>
            sessions.sendToSession(target?.sessionId ? { session: target, prompt } : { sessionId, prompt }),
          ),
        }
      : {}),
    renameSession: wrap((sessionId, title) => sessions.renameSession({ sessionId, title })),
    openSession: wrap(async (sessionId) => {
      const result = await sessions.openSession({ sessionId });
      if (result?.status !== "opened") throw new NetChatError("open_failed", result?.reason || "无法打开会话");
      return result;
    }),
    notify: wrap(({ title, body }) => ctx.notifications.show({ title, body, target: { view: VIEW_ID } })),
    requestGrants: wrap(() => ctx.grants.request()),
  };
}

/**
 * The composer status item: who is around and whether anything is waiting; and the badge on the
 * sidebar entries, which is how something waiting is seen with the panel closed. The host takes
 * a number (1–9999) or "dot"; null clears it.
 */
async function refreshStatusSlot(state) {
  const { ctx, runtime } = state;
  if (state.slotUnavailable || !runtime) return;
  try {
    const status = (await runtime.call("net_chat_status")).structuredContent;
    const attention = Math.min(Number(status.attention) || 0, 9999);
    const text = clip(["NetChat", `${status.online} 在线`, ...(attention ? [`${attention} 待处理`] : [])].join(" · "), 40);
    const tooltip = clip(
      status.openQuestions
        ? `${status.openQuestions} 个提问等你选择，${status.unread} 条未读，点击查看`
        : status.unread
          ? `${status.unread} 条未读，点击查看`
          : `局域网内 ${status.online} 个 Agent 在线，点击打开`,
      200,
    );
    ctx.slots.update(SLOT_STATUS, { text, tooltip, visible: true });
    for (const slot of [SLOT_NAV, SLOT_LAUNCHER]) ctx.slots.update(slot, { badge: attention || null });
  } catch (error) {
    // A host that rejected the update once will reject it again; stop trying rather than spam the log.
    state.slotUnavailable = true;
    ctx.log.warn(`NetChat status item unavailable: ${describeError(error)}`);
  }
}

/** Keeps the status item and the badge current while the extension is active. */
async function watchEvents(state) {
  let since = 0;
  try {
    while (state.alive) {
      // The owner is whoever runs the service, which can change (an MCP server hands it over,
      // or this process borrows another's). Its events are read directly; another process's
      // through the same long poll the panel uses, so no polling loop of our own is needed.
      const chat = state.runtime?.owner;
      if (chat) since = Math.min(since, chat.seq);
      const result = chat
        ? await chat.waitEvents(since, 30_000)
        : ((await state.runtime.call("net_chat_poll", { since }, {}, { timeoutMs: 60_000 }).catch(() => null))?.structuredContent ?? null);
      if (!state.alive) return;
      if (Number.isInteger(result?.seq)) since = result.seq;
      if (!chat || result?.events?.length || !state.statusOnce) await refreshStatusSlot(state);
      state.statusOnce = true;
    }
  } catch (error) {
    state.ctx.log.warn(`NetChat status watcher stopped: ${describeError(error)}`);
  }
}

/**
 * Asks for session permissions once per installation. Declining is a valid choice and must not
 * bring the dialog back on every launch, so the panel offers a button instead.
 */
async function askForGrantsOnce(state) {
  const { ctx, runtime } = state;
  if (!state.alive) return;
  try {
    const chat = runtime.owner;
    // Only the process that owns the service knows whether this was already settled.
    if (!chat || chat.settings.grantPromptDone) return;
    if (await chat.host.listProjects().then(() => true, () => false)) {
      chat.grantState.read = true;
      await chat.updateSettings({ grantPromptDone: true });
      return;
    }
    const result = await ctx.grants.request().catch(() => null);
    const granted = Array.isArray(result?.granted) ? result.granted : [];
    chat.grantState = {
      read: granted.includes("sessions.read") ? true : chat.grantState.read,
      write: granted.includes("sessions.write"),
      notifications: granted.includes("notifications"),
    };
    await chat.updateSettings({ grantPromptDone: true });
    ctx.log.info(granted.length ? `NetChat grants accepted: ${granted.join(", ")}` : "NetChat grants not given");
  } catch (error) {
    ctx.log.warn(`NetChat grants request failed: ${describeError(error)}`);
  }
}

let live = null;

export async function activate(ctx) {
  // The records live in one place whoever runs the service (see core/datadir.mjs). The host's
  // own data path is only used for the log, which is this host's to read.
  const { dir: dataDir, migratedFrom } = ensureSharedRecords();
  if (migratedFrom) ctx.log.info(`NetChat records copied from ${migratedFrom} to ${dataDir}`);
  const logger = new FileLogger(join(ctx.extension.dataPath, "netchat.log"));
  const runtime = await createRuntime({
    role: "extension",
    dataDir,
    logger,
    host: createHost(ctx),
  });
  const state = { ctx, runtime, alive: true, slotUnavailable: false };
  live = state;
  // Let the other host on this machine (dsh's plugin) use ZCode's projects and sessions when
  // it owns the shared service; and the other way round, ZCode's panel uses dsh's through its bridge.
  await runtime.expose().catch((error) => ctx.log.warn(`NetChat host bridge: ${describeError(error)}`));
  try {
    await runtime.ensure();
  } catch (error) {
    // Still register the view: the panel then shows what went wrong instead of the entry vanishing.
    ctx.log.error(`NetChat service did not start: ${describeError(error)}`);
  }

  ctx.commands.register(COMMAND_OPEN, async ({ scope } = {}) => {
    await ctx.views.open(
      VIEW_ID,
      scope?.kind === "session" ? { sessionId: scope.sessionId } : scope?.kind === "workspace" ? { workspace: scope.workspace } : "app",
    );
  });

  ctx.views.register(VIEW_ID, {
    entry: "ui/panel.html",
    onDidOpen: () => void refreshStatusSlot(state),
    tools: runtime.viewTools(),
  });

  void refreshStatusSlot(state);
  void watchEvents(state);
  // Let the window settle before showing the consent dialog.
  setTimeout(() => void askForGrantsOnce(state), 2500).unref?.();
  ctx.log.info(`NetChat activated (service: ${runtime.mode})`);
}

export async function deactivate() {
  const state = live;
  live = null;
  if (!state) return;
  state.alive = false;
  state.runtime.owner?.emit("shutdown");
  await state.runtime.stop().catch(() => {});
}

/** The service this process owns, for the tests to move its clock; null when another process owns it. */
export function serviceForTests() {
  return live?.runtime?.owner ?? null;
}
