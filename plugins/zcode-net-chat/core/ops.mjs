import * as C from "./consts.mjs";
import { NetChatError, clip } from "./util.mjs";

const s = (description) => ({ type: "string", description });
const i = (description, min, max) => ({ type: "integer", minimum: min, maximum: max, description });
const b = (description) => ({ type: "boolean", description });
const idList = { type: "array", items: { type: "string" }, description: "要标记的条目 id" };

function ok(structured, text) {
  return { content: [{ type: "text", text }], structuredContent: structured };
}

/** Inbox items still waiting on this machine; everything else counts as handled. */
const OPEN_STATUSES = new Set(["new", "accepted", "starting", "running"]);

/** Uniform failure shape for the model, the panel and the loopback client. */
export function errorResult(error) {
  if (!(error instanceof NetChatError)) {
    const code = typeof error?.code === "string" ? error.code : "internal_error";
    const message = error instanceof Error ? error.message : String(error);
    return { isError: true, content: [{ type: "text", text: `[${code}] ${message}` }], structuredContent: { error: { code, message } } };
  }
  const { code, message, name, stack, ...extra } = error;
  return { isError: true, content: [{ type: "text", text: `[${code}] ${message}` }], structuredContent: { error: { code, message, ...extra } } };
}

/** One tool: what the model sees, whether the panel may call it, and how it runs. */
const TOOLS = {
  net_chat_status: {
    description: "查看 NetChat 服务状态：本机身份、在线 Agent 数量、未读数、可用能力与已授予的权限。",
    input: {},
    visibility: ["model", "app"],
    readOnly: true,
    async run(netChat, args, meta) {
      const status = await netChat.status();
      const current = await netChat.currentSession(meta).catch(() => null);
      const result = { ...status, currentSession: current };
      const ability = Object.entries(status.capabilities)
        .filter(([, enabled]) => enabled)
        .map(([name]) => name)
        .join(", ");
      return ok(
        result,
        [
          `NetChat 运行中（${status.owner}，端口 ${status.port}）。`,
          `本机：${status.identity.name}${status.identity.role ? `（${status.identity.role}）` : ""}，id=${status.identity.id}。`,
          `在线 Agent ${status.online} 个（已知 ${status.known} 个），未读 ${status.unread} 条。`,
          `能力：${ability || "无"}。权限：读取=${status.grants.read ?? "未知"}，写入=${status.grants.write ?? "未知"}。`,
          current ? `当前会话：${current.sessionId}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      );
    },
  },

  net_chat_list_agents: {
    description:
      "列出局域网内已发现、装有 NetChat 插件的 ZCode Agent（通常是同事的机器）：名称、角色、在线状态与是否通过团队密钥验证。发任务前先用它确认目标。",
    input: {},
    visibility: ["model", "app"],
    readOnly: true,
    async run(netChat) {
      const agents = netChat.listAgents();
      if (agents.length === 0) {
        return ok({ agents }, "还没有发现任何局域网 Agent。请确认同事的 ZCode 已安装并启用 NetChat，且在同一个网络内。");
      }
      const lines = agents.map((agent) => {
        const state = agent.online ? "在线" : `离线（${ago(agent.lastSeenAgo)}）`;
        const trust = agent.trust === "team" ? "已验证" : agent.trust === "foreign" ? "未验证（非同组）" : "未验证（未设置团队密钥）";
        return `- ${agent.name}${agent.role ? `（${agent.role}）` : ""} id=${agent.id} ${agent.host} ${state} ${trust}`;
      });
      return ok({ agents }, lines.join("\n"));
    },
  },

  net_chat_send_task: {
    description:
      "把一项开发需求（例如需要前端或后端同事修改的功能）发送给局域网内指定的 Agent 去执行。这是对外发送的操作：发送前必须先把标题、正文和目标 Agent 念给用户确认。body 中写清背景、要改什么、涉及文件与验收标准；attachSession 会把最近几轮会话记录作为背景一并发送。",
    input: {
      agent: s("目标 Agent 的 id 或名称"),
      title: s("一句话标题（不超过 200 字）"),
      body: s("需求说明：背景、要改什么、涉及文件、验收标准"),
      workspaceHint: s("发起方机器上的项目路径或名称，帮助对方选择本地项目"),
      priority: s("normal 或 high"),
      attachSession: b("是否附带会话记录作为背景"),
      sessionId: s("要附带的会话 id；默认使用当前会话"),
      sessionMessages: i("附带最近多少条消息", 1, 200),
    },
    required: ["agent", "title", "body"],
    visibility: ["model", "app"],
    readOnly: false,
    async run(netChat, args, meta) {
      const agent = netChat.resolveAgent(args.agent);
      const title = text(args.title, "title", 1, C.MAX_TITLE_CHARS);
      const payload = {
        title,
        body: text(args.body, "body", 1, C.MAX_BODY_CHARS),
        priority: optionalEnum(args.priority, "priority", C.PRIORITIES, "normal"),
      };
      if (args.workspaceHint !== undefined && args.workspaceHint !== "") {
        payload.workspaceHint = text(args.workspaceHint, "workspaceHint", 1, C.MAX_HINT_CHARS);
      }
      if (args.attachSession === true) {
        const sessionId = args.sessionId ?? (await netChat.currentSession(meta))?.sessionId;
        if (!sessionId) {
          throw new NetChatError("session_required", "没有可附带的会话：请提供 sessionId，或在没有打开会话时不要设置 attachSession");
        }
        payload.session = await netChat.readTranscript(sessionId, {
          maxMessages: int(args.sessionMessages, 1, 200, 20),
          title: (await sessionInfo(netChat, sessionId)).title,
        });
      }
      const { item, delivered } = await netChat.send("task", agent.id, payload);
      const target = `${agent.name}${agent.role ? `（${agent.role}）` : ""}`;
      return ok(
        { item: netChat.publicSentItem(item), delivered },
        delivered
          ? `任务已送达 ${target}：「${title}」。对方确认或开始执行后，可用 net_chat_outbox 查看进度。任务 id=${item.id}`
          : `任务未能送达 ${target}：「${title}」。原因：${item.error}。可稍后用 net_chat_resend 重试。任务 id=${item.id}`,
      );
    },
  },

  net_chat_send_message: {
    description: "给局域网内指定的 Agent 发一条简短消息（不是任务）。threadId 用于回复某个已发送的任务。发送前先把内容念给用户确认。",
    input: { agent: s("目标 Agent 的 id 或名称"), text: s("消息内容（不超过 8000 字）"), threadId: s("要回复的任务 id") },
    required: ["agent", "text"],
    visibility: ["model", "app"],
    readOnly: false,
    async run(netChat, args) {
      const agent = netChat.resolveAgent(args.agent);
      const { item, delivered } = await netChat.send("message", agent.id, { text: text(args.text, "text", 1, C.MAX_MESSAGE_CHARS) }, {
        threadId: optionalText(args.threadId, 80),
      });
      return ok(
        { item: netChat.publicSentItem(item), delivered },
        delivered ? `消息已送达 ${agent.name}。` : `消息未能送达 ${agent.name}：${item.error}`,
      );
    },
  },

  net_chat_share_session: {
    description:
      "把一个本地 ZCode 会话的记录（用户消息与助手回复）分享给局域网内指定的 Agent，供对方参考或接手。内容会发到另一台机器：发送前必须让用户确认分享哪个会话以及多少条消息。",
    input: { agent: s("目标 Agent 的 id 或名称"), sessionId: s("要分享的会话 id；默认使用当前会话"), note: s("附言"), maxMessages: i("最近多少条消息", 1, 200) },
    required: ["agent"],
    visibility: ["model", "app"],
    readOnly: false,
    async run(netChat, args, meta) {
      const agent = netChat.resolveAgent(args.agent);
      const sessionId = args.sessionId ?? (await netChat.currentSession(meta))?.sessionId;
      if (!sessionId) throw new NetChatError("session_required", "没有可分享的会话：请提供 sessionId");
      const info = await sessionInfo(netChat, sessionId);
      const session = await netChat.readTranscript(sessionId, { maxMessages: int(args.maxMessages, 1, 200, 20), title: info.title });
      const note = args.note === undefined ? "" : clip(String(args.note), C.MAX_NOTE_CHARS);
      const { item, delivered } = await netChat.send("session_share", agent.id, { session, note });
      const target = `${agent.name}${agent.role ? `（${agent.role}）` : ""}`;
      return ok(
        { item: netChat.publicSentItem(item), delivered, session: sessionSummaryOf(session) },
        delivered
          ? `会话已分享给 ${target}：${session.messages.length} 条消息${session.truncated ? "（已截断，仅保留最近部分）" : ""}。`
          : `会话未能分享给 ${target}：${item.error}`,
      );
    },
  },

  net_chat_read_session: {
    description: "预览一个本地会话最近的用户消息与助手回复，以便在分享前确认将发出什么内容。",
    input: { sessionId: s("会话 id；默认使用当前会话"), maxMessages: i("最近多少条消息", 1, 200) },
    visibility: ["model", "app"],
    readOnly: true,
    async run(netChat, args, meta) {
      const sessionId = args.sessionId ?? (await netChat.currentSession(meta))?.sessionId;
      if (!sessionId) throw new NetChatError("session_required", "没有可读取的会话：请提供 sessionId");
      const session = await netChat.readTranscript(sessionId, { maxMessages: int(args.maxMessages, 1, 200, 20), title: "" });
      const rendered = session.messages.map((entry) => `[${entry.role === "user" ? "用户" : "助手"}] ${entry.text}`).join("\n\n");
      const header = `会话 ${sessionId}：共 ${session.total} 条，显示最近 ${session.messages.length} 条${session.truncated ? "（已截断）" : ""}。\n\n`;
      return ok({ sessionId, ...session }, header + clip(rendered, 200_000));
    },
  },

  net_chat_inbox: {
    description: "查看本机通过 NetChat 收到的任务、消息和会话分享。默认只看未完成的（待处理、已接手、执行中）；需要包含已完成、已拒绝的记录时设 includeHandled。",
    input: { limit: i("最多返回多少条", 1, 100), includeHandled: b("是否包含已完成、已拒绝、已失败的条目") },
    visibility: ["model", "app"],
    readOnly: true,
    async run(netChat, args) {
      const items = netChat.inbox.filter((item) => args.includeHandled === true || OPEN_STATUSES.has(item.status)).slice(0, int(args.limit, 1, 100, 20));
      const lines = items.map((item) => `- [${item.kind}] ${labelOf(item)} 来自 ${item.from.name}（${item.status}）id=${item.id}`);
      return ok({ items: items.map((item) => netChat.publicInboxItem(item)) }, items.length ? lines.join("\n") : "没有未完成的事项。");
    },
  },

  net_chat_outbox: {
    description: "查看本机通过 NetChat 发出的任务、消息和会话分享，以及对方的回执与回复。",
    input: { limit: i("最多返回多少条", 1, 100) },
    visibility: ["model", "app"],
    readOnly: true,
    async run(netChat, args) {
      const items = netChat.outbox.filter((item) => item.kind !== "receipt").slice(0, int(args.limit, 1, 100, 20));
      const lines = items.map((item) => {
        const last = item.receipts.at(-1);
        const state = last ? `${item.status}${last.detail ? `：${last.detail}` : ""}` : item.status === "failed" ? `发送失败：${item.error}` : item.status;
        return `- [${item.kind}] ${labelOf(item)} 发给 ${item.to.name}（${state}）${item.replies.length ? ` ${item.replies.length} 条回复` : ""} id=${item.id}`;
      });
      return ok({ items: items.map((item) => netChat.publicSentItem(item)) }, items.length ? lines.join("\n") : "还没有发送过任何内容。");
    },
  },

  net_chat_get_item: {
    description: "查看一条收件或发件记录的完整内容，包括附带的会话记录（分页返回）。",
    input: { id: s("条目 id"), box: s("inbox（收件）或 outbox（发件）"), offset: i("会话记录的起始下标", 0), limit: i("返回多少条会话消息", 1, 200) },
    required: ["id"],
    visibility: ["model", "app"],
    readOnly: true,
    async run(netChat, args) {
      const id = text(args.id, "id", 1, 80);
      const item =
        optionalEnum(args.box, "box", ["inbox", "outbox"], "inbox") === "outbox"
          ? sentDetail(netChat.outbox, id, args)
          : netChat.inboxDetail(id, { offset: args.offset, limit: args.limit });
      return ok({ item }, describeDetail(item));
    },
  },

  net_chat_respond: {
    description:
      "处理收到的一条记录。action：execute=在本机新建会话开始执行（任务或会话分享）；accept=接手并在当前会话处理；decline=拒绝；reply=回复对方；done / failed=完成或无法完成，并在 text 里说明结果。除 reply 外都会给发起方发送回执。",
    input: {
      itemId: s("收件箱条目 id"),
      action: s("execute、accept、decline、reply、done 或 failed"),
      text: s("回复内容或结果说明"),
      projectId: s("execute 时指定本地项目 id；不填则按项目提示或默认项目选择"),
      open: b("execute 时是否打开新会话（默认 true）"),
    },
    required: ["itemId", "action"],
    visibility: ["model", "app"],
    readOnly: false,
    async run(netChat, args) {
      const itemId = text(args.itemId, "itemId", 1, 80);
      const action = enumValue(args.action, "action", ["execute", "accept", "decline", "reply", "done", "failed"]);
      const item = await netChat.respond(itemId, action, {
        text: args.text === undefined ? "" : clip(String(args.text), C.MAX_REPLY_CHARS),
        project: args.projectId ? { projectId: text(args.projectId, "projectId", 1, 200) } : null,
        open: args.open !== false,
      });
      const message = {
        execute: item.sessionId ? `已在本机新建会话并开始执行：${item.sessionTitle ?? ""}（${item.sessionId}）` : "已开始执行。",
        accept: "已接手，并已通知发起方。",
        decline: "已拒绝，并已通知发起方。",
        reply: "回复已发送。",
        done: "已标记为完成，并已通知发起方。",
        failed: "已标记为无法完成，并已通知发起方。",
      }[action];
      return ok({ item }, message);
    },
  },

  net_chat_resend: {
    description: "重发一条发送失败的任务、消息或会话分享。",
    input: { itemId: s("发件箱条目 id") },
    required: ["itemId"],
    visibility: ["model", "app"],
    readOnly: false,
    async run(netChat, args) {
      const item = await netChat.resend(text(args.itemId, "itemId", 1, 80));
      return ok({ item }, item.status === "delivered" ? `已重新送达 ${item.to.name}。` : `仍然未能送达 ${item.to.name}：${item.error}`);
    },
  },

  net_chat_list_projects: {
    description: "列出本机 ZCode 中可用的项目，用于为收到的任务选择执行项目。",
    input: {},
    visibility: ["model", "app"],
    readOnly: true,
    async run(netChat) {
      const projects = (await netChat.listProjects()).map(({ project, ...rest }) => rest);
      return ok(
        { projects },
        projects.length ? projects.map((entry) => `- ${entry.title} id=${entry.projectId}`).join("\n") : "没有可用的项目（或尚未授予会话读取权限）。",
      );
    },
  },

  net_chat_update_profile: {
    description:
      "修改本机在局域网中的显示名称、角色（如“前端”“后端”）与 NetChat 设置。teamKey 是团队共享密钥：双方一致时相互标记为已验证。autoExecute 为 trusted 时，已验证发件人发来的任务会自动新建会话执行——改动前先征得用户同意。",
    input: {
      name: s("显示名称"),
      role: s("角色标签"),
      teamKey: s("团队共享密钥（空字符串表示关闭验证）"),
      autoExecute: s("off 或 trusted"),
      defaultProject: s("收到任务时默认使用的项目 id"),
      announce: b("是否在局域网中广播自己的存在"),
    },
    visibility: ["model", "app"],
    readOnly: false,
    async run(netChat, args) {
      const touched = Object.keys(args).filter((key) => args[key] !== undefined);
      const identity = await netChat.updateIdentity({ name: args.name, role: args.role });
      const settings = await netChat.updateSettings({
        teamKey: args.teamKey,
        autoExecute: args.autoExecute,
        defaultProject: args.defaultProject,
        announce: args.announce,
      });
      return ok({ identity, settings }, `已更新：${touched.join(", ") || "无改动"}。`);
    },
  },

  net_chat_mark_read: {
    description: "把收件箱中的条目标记为已读。",
    input: { ids: idList, all: b("标记全部") },
    visibility: ["app"],
    readOnly: false,
    async run(netChat, args) {
      const ids = Array.isArray(args.ids) ? args.ids.filter((id) => typeof id === "string") : null;
      return ok(netChat.markRead({ ids, all: args.all === true }), "ok");
    },
  },

  net_chat_poll: {
    description: "等待 NetChat 状态变化（长轮询），返回 since 之后的事件。",
    input: { since: i("上次看到的事件序号", 0) },
    visibility: ["app"],
    readOnly: true,
    async run(netChat, args, meta, { pollMs = 20_000, signal } = {}) {
      return ok(await netChat.waitEvents(args.since, pollMs, signal), "ok");
    },
  },

  net_chat_request_grants: {
    description: "请求用户授予 NetChat 扩展读取会话、创建会话与发送通知的权限。",
    input: {},
    visibility: ["app"],
    readOnly: false,
    async run(netChat) {
      if (!netChat.can.requestGrants) throw new NetChatError("extension_required", "需要启用 NetChat 扩展后才能请求权限");
      const result = await netChat.host.requestGrants();
      const granted = Array.isArray(result?.granted) ? result.granted : [];
      netChat.grantState = {
        read: granted.includes("sessions.read") ? true : netChat.grantState.read,
        write: granted.includes("sessions.write"),
        notifications: granted.includes("notifications"),
      };
      await netChat.updateSettings({ grantPromptDone: true });
      return ok({ granted, grants: netChat.grantState }, granted.length ? `已授予：${granted.join(", ")}` : "尚未授予权限。");
    },
  },

  net_chat_open_session: {
    description: "在界面中打开某个本地会话。",
    input: { sessionId: s("会话 id") },
    required: ["sessionId"],
    visibility: ["app"],
    readOnly: false,
    async run(netChat, args) {
      if (!netChat.can.openSession) throw new NetChatError("extension_required", "需要启用 NetChat 扩展后才能打开会话");
      const sessionId = text(args.sessionId, "sessionId", 1, 200);
      await netChat.host.openSession(sessionId);
      return ok({ sessionId }, "ok");
    },
  },

  net_chat_forget_agent: {
    description: "从列表中移除一个 Agent。",
    input: { agentId: s("Agent id") },
    required: ["agentId"],
    visibility: ["app"],
    readOnly: false,
    async run(netChat, args) {
      const agentId = text(args.agentId, "agentId", 1, 80);
      await netChat.forgetAgent(agentId);
      return ok({ forgotten: agentId }, "ok");
    },
  },
};

function text(value, name, min, max) {
  if (typeof value !== "string" || value.trim().length < min || value.length > max) {
    throw new NetChatError("invalid_input", `${name} 必须是 ${min}-${max} 个字符的文本`);
  }
  return value;
}

function optionalText(value, max) {
  if (value === undefined || value === null || value === "") return null;
  return text(value, "threadId", 1, max);
}

function enumValue(value, name, allowed) {
  if (!allowed.includes(value)) throw new NetChatError("invalid_input", `${name} 必须是 ${allowed.join(" / ")}`);
  return value;
}

function optionalEnum(value, name, allowed, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  return enumValue(value, name, allowed);
}

function int(value, min, max, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw new NetChatError("invalid_input", `取值必须是 ${min}-${max} 的整数`);
  return value;
}

function ago(ms) {
  if (ms === null || ms === undefined) return "从未上线";
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} 秒前`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} 分钟前`;
  return `${Math.round(ms / 3_600_000)} 小时前`;
}

function labelOf(item) {
  if (item.kind === "task") return `「${item.payload.title}」`;
  if (item.kind === "session_share") return `会话分享「${item.payload.session?.title || "无标题"}」`;
  return `「${clip(item.payload.text, 40)}」`;
}

function sessionSummaryOf(session) {
  const { messages, ...rest } = session;
  return { ...rest, messageCount: messages.length };
}

/** A sent item with a window of its transcript, for the detail view. */
function sentDetail(source, id, args) {
  const item = source.find((entry) => entry.id === id);
  if (!item) throw new NetChatError("not_found", "找不到这条记录");
  const messages = Array.isArray(item.payload?.session?.messages) ? item.payload.session.messages : [];
  const start = Math.max(0, Math.min(args.offset ?? 0, messages.length));
  const count = Math.max(1, Math.min(args.limit ?? 50, 200));
  const detail = { ...item, payload: { ...item.payload } };
  if (item.payload?.session) {
    const { messages: _dropped, ...rest } = item.payload.session;
    detail.payload.session = { ...rest, offset: start, total: messages.length, messages: messages.slice(start, start + count) };
  }
  return detail;
}

function describeDetail(item) {
  const who = item.from ? `来自 ${item.from.name}` : `发给 ${item.to.name}`;
  const lines = [`[${item.kind}] ${labelOf(item)} ${who}，状态 ${item.status}。`];
  if (item.payload.body) lines.push("", "需求说明：", item.payload.body);
  if (item.payload.text) lines.push("", item.payload.text);
  if (item.payload.note) lines.push("", "附言：", item.payload.note);
  if (item.error) lines.push("", `错误：${item.error}`);
  if (item.result) lines.push("", `结果：${item.result}`);
  for (const entry of item.replies ?? []) lines.push("", `回复（${entry.ts}）：${entry.text}`);
  for (const entry of item.receipts ?? []) lines.push("", `回执 ${entry.status}${entry.detail ? `：${entry.detail}` : ""}`);
  for (const entry of item.payload.session?.messages ?? []) lines.push("", `[${entry.role === "user" ? "用户" : "助手"}] ${entry.text}`);
  return lines.join("\n");
}

async function sessionInfo(netChat, sessionId) {
  if (typeof netChat.host.sessionInfo !== "function") return { title: "" };
  return (await netChat.host.sessionInfo(sessionId).catch(() => null)) ?? { title: "" };
}

/** Tool table in MCP shape; `visibility` is ZCode's `_meta.ui.visibility`. */
export function toolDefinitions() {
  return Object.entries(TOOLS).map(([name, tool]) => ({
    name,
    description: tool.description,
    inputSchema: {
      type: "object",
      properties: tool.input,
      ...(tool.required ? { required: tool.required } : {}),
      additionalProperties: false,
    },
    annotations: { readOnlyHint: tool.readOnly },
    visibility: tool.visibility,
  }));
}

export function createOps(netChat) {
  return {
    async call(name, args = {}, meta = {}, options = {}) {
      const tool = TOOLS[name];
      if (!tool) throw new NetChatError("unknown_op", `Unknown operation: ${name}`);
      if (typeof args !== "object" || args === null || Array.isArray(args)) throw new NetChatError("invalid_input", "arguments must be an object");
      const result = await tool.run(netChat, args, meta ?? {}, options);
      return result ?? ok({}, "ok");
    },
  };
}
