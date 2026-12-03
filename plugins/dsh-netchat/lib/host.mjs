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
  "session/model-unavailable": ["create_failed", "尚未选择模型：请先在 DeepSeek Harness 里选一个模型"],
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
      const result = await controller.list({});
      const hit = (Array.isArray(result?.items) ? result.items : []).find((item) => item.sessionId === sessionId);
      return { title: hit ? String(hit.title ?? "") : "", workspacePath: hit?.cwd ?? "" };
    }),

    createSession: wrap(async ({ project, prompt, title }) => {
      const controller = sessions();
      if (!controller) throw new NetChatError("extension_required", "执行任务需要 DeepSeek Harness 的会话服务");
      const workspaceId = project?.workspaceId;
      const created = await controller.create(workspaceId ? { workspaceId } : {});
      const sessionId = created?.sessionId;
      if (!sessionId) throw new NetChatError("create_failed", "DeepSeek Harness 没有返回新会话的 id");
      await controller.prompt(promptRequest(sessionId, "queue", prompt), new AbortController().signal);
      // The title is cosmetic; a host that refuses it must not fail the task.
      if (title) await controller.rename({ sessionId, title }).catch(() => {});
      return { creation: "created", session: { sessionId } };
    }),

    // Puts a message in front of a session that is already working on a task. Steer
    // delivers it at the session's next input opportunity and keeps its own model and mode.
    sendToSession: wrap(async ({ sessionId, prompt }) => {
      const controller = sessions();
      if (!controller) throw new NetChatError("extension_required", "需要 DeepSeek Harness 的会话服务");
      const result = await controller.prompt(promptRequest(sessionId, "steer", prompt), new AbortController().signal);
      return { admission: result?.accepted === true ? "accepted" : "unknown", delivery: "steer" };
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
