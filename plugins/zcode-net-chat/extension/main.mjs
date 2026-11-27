import { join } from "node:path";
import { ensureSharedRecords } from "../core/datadir.mjs";
import { createRuntime } from "../core/client.mjs";
import { FileLogger, NetChatError, clip, describeError } from "../core/util.mjs";

// Local ids: the host prefixes them with the plugin id to get the global ones.
export const VIEW_ID = "net-chat";
export const COMMAND_OPEN = "open";
export const SLOT_STATUS = "status";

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
    visibleSessions: wrap(() => ctx.workbench.visibleSessions()),
    createSession: wrap(({ project, prompt }) => sessions.createSession({ project, prompt })),
    // Only offered when the host has it, so the service can tell whether a running session can be fed.
    ...(typeof sessions.sendToSession === "function"
      ? {
          // Puts a message in front of a session that is already working on a task. The host queues
          // it when the session is busy and keeps the session's own model, mode and permissions.
          sendToSession: wrap(({ sessionId, prompt }) => sessions.sendToSession({ sessionId, prompt })),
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

/** The composer status item: who is around and whether anything is waiting. */
async function refreshStatusSlot(state) {
  const { ctx, runtime } = state;
  if (state.slotUnavailable || !runtime) return;
  try {
    const status = (await runtime.call("net_chat_status")).structuredContent;
    const text = clip(["NetChat", `${status.online} 在线`, ...(status.unread ? [`${status.unread} 新`] : [])].join(" · "), 40);
    const tooltip = clip(
      status.unread ? `${status.unread} 条未读，点击查看` : `局域网内 ${status.online} 个 Agent 在线，点击打开`,
      200,
    );
    ctx.slots.update(SLOT_STATUS, { text, tooltip, visible: true });
  } catch (error) {
    // A host that rejected the update once will reject it again; stop trying rather than spam the log.
    state.slotUnavailable = true;
    ctx.log.warn(`NetChat status item unavailable: ${describeError(error)}`);
  }
}

/** Keeps the status item current while the extension is active. */
async function watchEvents(state) {
  const chat = state.runtime?.owner;
  if (!chat) return;
  let since = chat.seq;
  try {
    while (state.alive) {
      await chat.waitEvents(since, 30_000);
      if (!state.alive) return;
      since = chat.seq;
      await refreshStatusSlot(state);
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
