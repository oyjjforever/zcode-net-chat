/**
 * Connects the LAN service to the sessions and workspaces of this DeepSeek Harness.
 *
 * `core/netchat.mjs` talks to its host only through the hooks this module returns
 * (`createSession`, `sendToSession`, `readSession`, ...), the same contract the
 * ZCode extension implements in `extension/main.mjs`. Nothing in `core/` knows
 * which host it is running on.
 *
 * The dsh services (`sessionController`, `workspaceRegistry`) arrive lazily: the
 * plugin's `inject` lists only `webServer`, and the rest is read from `ctx.get`
 * at call time, so a composition without them still boots the panel.
 */
import { randomUUID } from "node:crypto";

// Static, like every import of the shared core (see lib/shared.mjs).
import { NetChatError } from "../shared/core/util.mjs";

/** Service failures in dsh's vocabulary, in the codes `core/` and the panel already understand. */
const HOST_ERRORS = {
  "session/not-found": ["not_found", "会话已不存在"],
  "workspace/not-found": ["project_not_found", "工作区已不存在"],
  "session/agent-busy": ["input_rejected", "会话正忙，没有接受这条输入"],
  "session/model-unavailable": ["create_failed", "所选模型当前不可用：请在 DeepSeek Harness 里确认模型配置，或在 NetChat 设置里换一个默认模型"],
  "session/provider-models-unavailable": ["create_failed", "没有可用的模型：请先在 DeepSeek Harness 里配置模型"],
  "session/provider-credentials-unavailable": ["create_failed", "模型凭据不可用：请先在 DeepSeek Harness 里登录或配置 API key"],
  "session/workspace-attach-failed": ["create_failed", "会话已创建，但没能加入工作区"],
  "gateway/bad-request": ["invalid_input", "请求无效"],
};

function translate(error) {
  const mapped = HOST_ERRORS[error?.code];
  return mapped ? new NetChatError(mapped[0], mapped[1]) : error;
}

const wrap =
  (action) =>
  async (...args) => {
    try {
      return await action(...args);
    } catch (error) {
      throw translate(error);
    }
  };

const textOf = (content) =>
  (Array.isArray(content) ? content : [])
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");

/** A fresh request id per prompt; dsh uses it to make a retried prompt idempotent. */
const newRequestId = () => randomUUID();

/**
 * How a model is named across NetChat: `provider/model`, the same shape ZCode's host uses, so
 * the setting and the panel need not care which host they are for.
 */
const modelIdOf = (provider, model) => `${provider}/${model}`;

/** Splits a model id back into what dsh's selectModel takes; null when it is not of that shape. */
const selectionOf = (id) => {
  const text = String(id ?? "");
  const at = text.indexOf("/");
  const provider = text.slice(0, at);
  const model = text.slice(at + 1);
  return at > 0 && model ? { provider, model } : null;
};

/**
 * @param ctx - the dsh plugin context; `sessionController` and `workspaceRegistry` are read on demand.
 */
export function createHost(ctx) {
  const service = (name) => {
    const value = ctx.get?.(name);
    return value === undefined ? null : value;
  };
  const sessions = () => service("sessionController");
  const workspaces = () => service("workspaceRegistry");

  /** One row per workspace. Sessions may also be created from a bare cwd, which `execute` falls back to. */
  async function listProjects() {
    const registry = workspaces();
    if (!registry) return { projects: [] };
    return {
      projects: registry.list().map((workspace) => ({
        projectId: workspace.id,
        sourceServerId: "dsh",
        title: workspace.title || workspace.path,
        // `execute` hands this object straight back to createSession.
        project: { projectId: workspace.id, sourceServerId: "dsh", workspaceId: workspace.id, path: workspace.path },
      })),
    };
  }

  /**
   * The models a session can be started with, from the host's own catalog (what its model
   * picker shows). Providers that fail to answer are left out, as they are there; the group's
   * name is kept as the provider, and the label shows it before the model's own name so two
   * providers offering the same model id stay apart.
   */
  async function listModels() {
    const controller = sessions();
    if (!controller || typeof controller.modelCatalog !== "function") return { models: [] };
    const catalog = await controller.modelCatalog();
    const models = [];
    for (const group of Array.isArray(catalog?.groups) ? catalog.groups : []) {
      for (const model of Array.isArray(group?.models) ? group.models : []) {
        if (typeof model?.id !== "string" || !model.id || typeof group.id !== "string" || !group.id) continue;
        models.push({ id: modelIdOf(group.id, model.id), label: `${group.name || group.id} · ${model.name || model.id}`, provider: String(group.name || group.id) });
      }
    }
    return { models };
  }

  /** The prompt that starts a task, or continues a session, as one text part. */
  const promptRequest = (sessionId, mode, prompt) => ({
    requestId: newRequestId(),
    sessionId,
    mode,
    content: [{ type: "text", text: prompt }],
  });

  return {
    label: "dsh",

    listProjects: wrap(listProjects),
    listModels: wrap(listModels),

    readSession: wrap(async (sessionId, { cursor, limit } = {}) => {
      const controller = sessions();
      if (!controller) throw new NetChatError("extension_required", "读取会话需要 DeepSeek Harness 的会话服务");
      // dsh pages backwards from the end of the log; `beforeSeq` is where the previous page started.
      const page = await controller.events(
        {
          address: { kind: "session", sessionId },
          ...(cursor ? { beforeSeq: Number(cursor) } : {}),
          ...(limit ? { maxMessages: limit } : {}),
        },
        new AbortController().signal,
      );
      const messages = [];
      for (const record of Array.isArray(page?.records) ? page.records : []) {
        const event = record?.event;
        if (event?.type === "user/message" && event.data?.role === "user") {
          messages.push({ role: "user", text: textOf(event.data.content) });
        } else if (event?.type === "assistant/message" && event.data?.role === "assistant") {
          messages.push({ role: "assistant", text: textOf(event.data.content) });
        }
      }
      const first = page?.records?.[0]?.event?.seq;
      return {
        messages,
        ...(page?.hasMore && Number.isInteger(first) ? { nextCursor: String(first) } : {}),
      };
    }),

    sessionInfo: wrap(async (sessionId) => {
      const controller = sessions();
      if (!controller) return { title: "" };
      const result = await controller.list();
      const hit = (Array.isArray(result?.items) ? result.items : []).find((item) => item.sessionId === sessionId);
      return { title: hit ? String(hit.title ?? "") : "", workspacePath: hit?.cwd ?? "" };
    }),

    /**
     * The sessions a task could be run in. dsh lists every session at once, newest first; the
     * ones of one workspace are told apart by the registry's own record of which sessions belong
     * to it (the same list its sidebar shows). A project the registry does not know gives none.
     */
    listSessions: wrap(async ({ project }) => {
      const controller = sessions();
      if (!controller || typeof controller.list !== "function") return { sessions: [] };
      const result = await controller.list();
      const items = Array.isArray(result?.items) ? result.items : [];
      const wanted = project?.workspaceId ? workspaces()?.get(project.workspaceId) : null;
      const ofProject = project ? (wanted ? new Set(wanted.sessionIds ?? []) : new Set()) : null;
      return {
        sessions: items
          .filter((item) => item?.sessionId && (!ofProject || ofProject.has(item.sessionId)))
          .map((item) => ({
            sessionId: item.sessionId,
            title: String(item.title ?? ""),
            status: item.running ? "running" : "idle",
            running: item.running === true,
          })),
      };
    }),

    createSession: wrap(async ({ project, prompt, title, model }) => {
      const controller = sessions();
      if (!controller) throw new NetChatError("extension_required", "执行任务需要 DeepSeek Harness 的会话服务");
      const workspaceId = project?.workspaceId;
      const created = await controller.create(workspaceId ? { workspaceId } : {});
      const sessionId = created?.sessionId;
      if (!sessionId) throw new NetChatError("create_failed", "DeepSeek Harness 没有返回新会话的 id");
      // The model is chosen per session in dsh, and must be set before the first prompt is
      // queued for that prompt to run with it. This is the host's own picker's call; as there,
      // the host also remembers the choice as its default. An id of another shape (one meant for
      // another host) is refused before the session is touched, as selectModel would reject it anyway.
      if (model) {
        const selection = selectionOf(model);
        if (!selection || typeof controller.selectModel !== "function") {
          throw new NetChatError("create_failed", `DeepSeek Harness 不能用模型「${model}」：请在 NetChat 设置里重新选择默认模型`);
        }
        await controller.selectModel({ sessionId, ...selection });
      }
      await controller.prompt(promptRequest(sessionId, "queue", prompt), new AbortController().signal);
      // The title is cosmetic; a host that refuses it must not fail the task.
      if (title) await controller.rename({ sessionId, title }).catch(() => {});
      return { creation: "created", session: { sessionId } };
    }),

    // Puts a message in front of a session that already exists. `steer` (the default) delivers it
    // at a running session's next input opportunity, for a message about the task it is on; `queue`
    // waits for its next turn, for a new piece of work put into it (see core's executeInSession).
    // Either keeps the session's own model and mode.
    sendToSession: wrap(async ({ sessionId, prompt, mode = "steer" }) => {
      const controller = sessions();
      if (!controller) throw new NetChatError("extension_required", "需要 DeepSeek Harness 的会话服务");
      const result = await controller.prompt(promptRequest(sessionId, mode === "queue" ? "queue" : "steer", prompt), new AbortController().signal);
      return { admission: result?.accepted === true ? "accepted" : "unknown", delivery: mode === "queue" ? "queued" : "steer" };
    }),

    renameSession: wrap(async (sessionId, title) => {
      const controller = sessions();
      if (!controller) return;
      await controller.rename({ sessionId, title });
    }),

    // The host half has no window. The browser half sees this call go past on the bridge
    // (`net_chat_open_session`) and navigates to the session itself; here, success is the answer.
    openSession: wrap(async (sessionId) => ({ sessionId })),
  };
}
