import * as C from "./consts.mjs";
import { attachmentLines } from "./attachments.mjs";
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
      const status = await netChat.status(meta);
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
          `在线 Agent ${status.online} 个（已知 ${status.known} 个），未读 ${status.unread} 条${status.openQuestions ? `，待回答的提问 ${status.openQuestions} 个` : ""}。`,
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
      "列出局域网内已发现、装有 NetChat 插件的 ZCode Agent（通常是同事的机器）：名称、角色、在线状态、插件版本与是否通过团队密钥验证。发任务前先用它确认目标。",
    input: {},
    visibility: ["model", "app"],
    readOnly: true,
    async run(netChat) {
      const agents = netChat.listAgents();
      // The parties the user took off the list travel with the answer: the panel builds its list
      // from old records too, and has to leave those off as well.
      const hidden = netChat.hiddenAgents();
      if (agents.length === 0) {
        return ok({ agents, hidden }, hidden.length ? "已发现的 Agent 都被移除了；它们再次上线时会重新出现。" : "还没有发现任何局域网 Agent。请确认同事的 ZCode 已安装并启用 NetChat，且在同一个网络内。");
      }
      // The version is named, since what the other side can do depends on it; the measured round
      // trip (`rtt`, in the structured result) is a moment's number the panel shows, not a fact
      // to plan by.
      const lines = agents.map((agent) => {
        const state = agent.online ? "在线" : `离线（${ago(agent.lastSeenAgo)}）`;
        const trust = agent.trust === "team" ? "已验证" : agent.trust === "foreign" ? "未验证（非同组）" : "未验证（未设置团队密钥）";
        return `- ${agent.name}${agent.role ? `（${agent.role}）` : ""} id=${agent.id} ${agent.host} ${state}${agent.version ? ` v${agent.version}` : ""} ${trust}`;
      });
      return ok({ agents, hidden }, lines.join("\n"));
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
          meta,
          maxMessages: int(args.sessionMessages, 1, 200, 20),
          title: (await netChat.sessionInfo(sessionId, meta)).title,
        });
      }
      // The task remembers which session sent it, so a question about it can come back here.
      const originSessionId = (await netChat.currentSession(meta).catch(() => null))?.sessionId ?? null;
      // The directory that session works in goes by a name, once the owner gave it one (see
      // setProjectName): the party doing the task then opens on the directory of theirs that goes
      // by the same name.
      const originWorkspacePath = originSessionId ? await netChat.sessionWorkspacePath(originSessionId, meta).catch(() => "") : "";
      const projectName = netChat.nameForPath(originWorkspacePath);
      if (projectName) payload.projectName = projectName;
      const { item, delivered } = await netChat.send("task", agent.id, payload, { originSessionId, meta });
      const target = `${agent.name}${agent.role ? `（${agent.role}）` : ""}`;
      return ok(
        { item: netChat.publicSentItem(item), delivered },
        delivered
          ? `任务已送达 ${target}：「${title}」。对方确认或开始执行后，可用 net_chat_outbox 查看进度。任务 id=${item.id}`
          : `任务未能送达 ${target}：「${title}」。原因：${item.error}。可稍后用 net_chat_resend 重试。任务 id=${item.id}`,
      );
    },
  },

  net_chat_read_session: {
    description: "预览一个本地会话最近的用户消息与助手回复，以便在把会话作为任务背景附上之前确认将发出什么内容。",
    input: { sessionId: s("会话 id；默认使用当前会话"), maxMessages: i("最近多少条消息", 1, 200) },
    visibility: ["model", "app"],
    readOnly: true,
    async run(netChat, args, meta) {
      const sessionId = args.sessionId ?? (await netChat.currentSession(meta))?.sessionId;
      if (!sessionId) throw new NetChatError("session_required", "没有可读取的会话：请提供 sessionId");
      const session = await netChat.readTranscript(sessionId, { maxMessages: int(args.maxMessages, 1, 200, 20), title: "", meta });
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
      const items = netChat.inbox.filter((item) => item.kind === "task" && (args.includeHandled === true || OPEN_STATUSES.has(item.status))).slice(0, int(args.limit, 1, 100, 20));
      const lines = items.map((item) => `- ${projectTag(item)}${labelOf(item)} 来自 ${item.from.name}（${item.status}）${threadSummary(item)} id=${item.id}`);
      return ok({ items: items.map((item) => netChat.publicInboxItem(item)) }, items.length ? lines.join("\n") : "没有未完成的任务。");
    },
  },

  net_chat_outbox: {
    description: "查看本机通过 NetChat 发出的任务，以及对方的回执和任务线程里的往来消息。",
    input: { limit: i("最多返回多少条", 1, 100) },
    visibility: ["model", "app"],
    readOnly: true,
    async run(netChat, args) {
      // Thread messages and receipts are kept with their task; only the tasks themselves are listed.
      const items = netChat.outbox.filter((item) => item.kind === "task").slice(0, int(args.limit, 1, 100, 20));
      const lines = items.map((item) => {
        const last = item.receipts.at(-1);
        const state = last ? `${item.status}${last.detail ? `：${last.detail}` : ""}` : item.status === "failed" ? `发送失败：${item.error}` : item.status;
        return `- ${projectTag(item)}${labelOf(item)} 发给 ${item.to.name}（${state}）${threadSummary(item)} id=${item.id}`;
      });
      return ok({ items: items.map((item) => netChat.publicSentItem(item)) }, items.length ? lines.join("\n") : "还没有发送过任何任务。");
    },
  },

  net_chat_open_tasks: {
    description: "查看当前仍未完成的 NetChat 任务一览（本机执行的 + 本机发出的），每条带可跳转的本地会话 id。供面板角标与列表使用。",
    input: {},
    visibility: ["app"],
    readOnly: true,
    async run(netChat) {
      const tasks = openTasks(netChat);
      const lines = tasks.map((entry) => {
        const where = entry.direction === "in" ? `来自 ${entry.peer}` : `发给 ${entry.peer}`;
        const session = entry.sessionId ? ` sessionId=${entry.sessionId}` : "";
        return `- [${entry.state}] ${entry.title}（${where}）${session} id=${entry.id}`;
      });
      return ok({ tasks, total: tasks.length }, tasks.length ? lines.join("\n") : "没有未完成的任务。");
    },
  },

  net_chat_get_item: {
    description: "查看一条任务的完整内容：需求说明、附带的会话记录（分页返回）以及任务线程里的全部消息。",
    input: { id: s("任务 id"), box: s("inbox（本机执行的）或 outbox（本机发起的）"), offset: i("会话记录的起始下标", 0), limit: i("返回多少条会话消息", 1, 200) },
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
      "处理收到的一条任务。action：execute=在本机新建会话开始执行；accept=接手并在当前会话处理；decline=拒绝；done / failed=完成或无法完成，并在 text 里说明结果。" +
      "reply=在任务线程里给发起人发消息：需要对方做选择时在 options 里给出选项；回答对方的提问时在 answerOf 里带上那条提问的 id。除 reply 外都会给发起方发送回执。",
    input: {
      itemId: s("收件箱里的任务 id"),
      action: s("execute、accept、decline、reply、done 或 failed"),
      text: s("回复内容、提问内容或结果说明"),
      options: { type: "array", items: { type: "string" }, description: `仅 reply：让对方从中选择的选项（1-${C.MAX_OPTION_COUNT} 个）`, maxItems: C.MAX_OPTION_COUNT },
      answerOf: s("仅 reply：要回答的那条消息的 id"),
      attachFiles: {
        type: "array",
        items: { type: "string" },
        maxItems: C.MAX_ATTACHMENTS_PER_MESSAGE,
        description: `仅 reply，可选。随回复发给发起人的本机文件的绝对路径（图片、pdf/office/文本文档、压缩包、源代码，单个 ≤${C.MAX_ATTACHMENT_PATH_BYTES / 1024 / 1024} MB；不收可执行文件和脚本）。把报错截图、结果文档、打包发给发起人用这个`,
      },
      attachmentIds: { type: "array", items: { type: "string" }, maxItems: C.MAX_ATTACHMENTS_PER_MESSAGE, description: "仅 reply，可选。net_chat_upload_attachment 返回的附件 id（面板用）" },
      projectId: s("execute 时指定本地项目 id；不填则按项目提示或默认项目选择"),
      model: s("execute 时指定这次新建会话所用的模型 id（见 net_chat_list_models）；不填则用设置里的默认模型，再没有就用宿主自己的默认"),
      sessionId: s("execute 时把任务放进这个已有会话执行（见 net_chat_list_sessions），而不是新建会话；会话保留自己的标题和模型"),
      noProject: b("execute 时不指定项目，让 ZCode 在 NetChat 插件自己的项目里执行（用户选择“不在项目中执行”时用）"),
      projectName: s("execute 时确认这个本地项目所属的项目名。确认后会记到执行所用的本地项目上，并随回执带给发起人：任务带了所属项目（net_chat_get_item 能看到）就原样传它；任务没带时传用户给的名字；传空字符串表示去掉该项目的名字。不传则不改"),
      open: b("execute 时是否打开新会话（默认 true）"),
    },
    required: ["itemId", "action"],
    visibility: ["model", "app"],
    readOnly: false,
    async run(netChat, args, meta) {
      const itemId = text(args.itemId, "itemId", 1, 80);
      const action = enumValue(args.action, "action", ["execute", "accept", "decline", "reply", "done", "failed"]);
      const item = await netChat.respond(itemId, action, {
        text: args.text === undefined ? "" : clip(String(args.text), C.MAX_REPLY_CHARS),
        options: args.options ?? null,
        answerOf: optionalText(args.answerOf, 80),
        // Files to send with a reply: the panel's uploads by id, an agent's by path.
        attachmentIds: args.attachmentIds,
        attachFiles: args.attachFiles,
        project: args.noProject === true ? { none: true } : args.projectId ? { projectId: text(args.projectId, "projectId", 1, 200) } : null,
        model: optionalText(args.model, C.MAX_MODEL_ID_CHARS),
        sessionId: optionalText(args.sessionId, 200),
        // May be empty, which takes the project's name away; left out, which leaves it as it is.
        projectName: args.projectName === undefined ? undefined : text(args.projectName, "projectName", 0, C.MAX_PROJECT_NAME_CHARS),
        open: args.open !== false,
        meta,
      });
      const sent = item.message;
      const message = {
        execute: item.sessionId
          ? item.reusedSession
            ? `已把任务放进已有会话执行：${item.sessionTitle ?? ""}（${item.sessionId}）`
            : `已在本机新建会话并开始执行：${item.sessionTitle ?? ""}（${item.sessionId}）`
          : "已开始执行。",
        accept: "已接手，并已通知发起方。",
        decline: "已拒绝，并已通知发起方。",
        // Name the message's id: it is what an answer and a wait refer to.
        reply: sent?.options?.length
          ? `提问已发送给 ${item.from.name}，提问 id=${sent.id}。对方回答后可用 net_chat_wait_answer（questionId 填这个 id）等待，或用 net_chat_get_item 查看。`
          : sent
            ? `消息已发送给 ${item.from.name}，消息 id=${sent.id}${sent.attachments?.length ? `，附了 ${sent.attachments.length} 个文件（对方的面板会显示，对方的 Agent 会拿到文件在本机的路径）` : ""}。`
            : "消息已发送。",
        done: "已标记为完成，并已通知发起方。",
        failed: "已标记为无法完成，并已通知发起方。",
      }[action];
      return ok(sent ? { item, message: sent } : { item }, message);
    },
  },

  net_chat_write_thread: {
    description:
      "在一条已有任务的线程里给对方发消息：补充或修正需求、回答对方在执行中提出的问题（answerOf 填那条提问的 id，text 填所选选项或说明）、或向对方提问（在 options 里给出选项）。" +
      "可以附上文件（attachFiles 给本机文件的绝对路径：图片、文档 pdf/office/文本、压缩包、源代码，单个 ≤20 MB；不收可执行文件和脚本）：比如把报错截图、需求文档、打包好的代码发给对方；对方的面板会显示，对方的 Agent 会拿到文件在本机的路径去读。" +
      "消息只在任务线程内传递，不能脱离任务单独发送。对方正在执行的任务会直接收到这条消息并据此继续。",
    input: {
      taskId: s("任务 id（本机发起的或本机执行的）"),
      text: s("消息内容；只发图片时可以不填"),
      options: { type: "array", items: { type: "string" }, description: `让对方从中选择的选项（1-${C.MAX_OPTION_COUNT} 个），不填则是普通消息`, maxItems: C.MAX_OPTION_COUNT },
      answerOf: s("要回答的那条提问的 id"),
      attachFiles: {
        type: "array",
        items: { type: "string" },
        maxItems: C.MAX_ATTACHMENTS_PER_MESSAGE,
        description: `可选。要随消息发给对方的本机文件的绝对路径（图片、pdf/office/文本文档、压缩包、源代码，单个 ≤${C.MAX_ATTACHMENT_PATH_BYTES / 1024 / 1024} MB，最多 ${C.MAX_ATTACHMENTS_PER_MESSAGE} 个；不收可执行文件和脚本）。把截图、需求文档、打包发给对方用这个`,
      },
      attachmentIds: { type: "array", items: { type: "string" }, maxItems: C.MAX_ATTACHMENTS_PER_MESSAGE, description: "可选。net_chat_upload_attachment 返回的附件 id（面板用）" },
    },
    required: ["taskId"],
    visibility: ["model", "app"],
    readOnly: false,
    async run(netChat, args) {
      const taskId = text(args.taskId, "taskId", 1, 80);
      const textValue = args.text === undefined || args.text === null ? "" : text(args.text, "text", 0, C.MAX_REPLY_CHARS);
      const answerOf = optionalText(args.answerOf, 80);
      const attachments = { attachmentIds: args.attachmentIds, attachFiles: args.attachFiles };
      // The task is this machine's own when it arrived here; otherwise it was sent from here.
      const message = netChat.inbox.some((item) => item.id === taskId && item.kind === "task")
        ? await netChat.respond(taskId, "reply", { text: textValue, options: args.options ?? null, answerOf, ...attachments })
        : await netChat.writeThread(taskId, { text: textValue, options: args.options ?? null, answerOf, ...attachments });
      const task = netChat.inbox.find((item) => item.id === taskId) ?? netChat.outbox.find((item) => item.id === taskId);
      const other = task.from?.name ?? task.to?.name;
      const files = message.attachments?.length ? `，附了 ${message.attachments.length} 个文件` : "";
      return ok(
        { message, task: netChat.publicSentItem(task) },
        message.delivery === "failed"
          ? `消息未能送达 ${other}：${message.error}`
          : message.options?.length
            ? `提问已发送给 ${other}，提问 id=${message.id}。对方回答后可用 net_chat_get_item 查看。`
            : `消息已送达 ${other} 的任务线程${files}。`,
      );
    },
  },

  net_chat_upload_attachment: {
    description:
      "面板用：把一个文件（base64，图片/文档/压缩包/源代码，≤5 MB）存到本机的附件目录，得到附件 id；再用 net_chat_write_thread 的 attachmentIds 随消息发给对方。Agent 要发本机文件请直接用 net_chat_write_thread 的 attachFiles（按路径，≤20 MB），不必经过这里。",
    input: {
      taskId: s("要发到哪条任务的线程里（任务 id）；只用来确认有这么一条线程"),
      name: s(`文件名（最多 ${C.MAX_ATTACHMENT_NAME_CHARS} 个字符）`),
      mime: s(`图片类型：${Object.keys(C.ATTACHMENT_TYPES).join(" / ")}`),
      dataBase64: s("图片内容的 base64"),
    },
    required: ["taskId", "mime", "dataBase64"],
    visibility: ["app"],
    readOnly: false,
    async run(netChat, args) {
      const taskId = text(args.taskId, "taskId", 1, 80);
      const name = optionalText(args.name, C.MAX_ATTACHMENT_NAME_CHARS) ?? "image";
      const mime = text(args.mime, "mime", 1, 64);
      const dataBase64 = text(args.dataBase64, "dataBase64", 1, Math.ceil((C.MAX_ATTACHMENT_BYTES * 4) / 3) + 4);
      const attachment = netChat.uploadAttachment({ taskId, name, mime, dataBase64 });
      return ok({ attachment }, `图片已存好，附件 id=${attachment.id}。`);
    },
  },

  net_chat_read_attachment: {
    description: "面板用：读取本机附件目录里一个附件的内容（base64），用来显示图片。只能读附件目录里的文件。",
    input: { path: s("附件在本机的路径（线程消息里 attachment.path）") },
    required: ["path"],
    visibility: ["app"],
    readOnly: true,
    async run(netChat, args) {
      const file = netChat.readAttachment(text(args.path, "path", 1, 1024));
      return ok(file, "ok");
    },
  },

  net_chat_wait_answer: {
    description:
      "等待自己在某条任务线程里提出的提问被对方回答。执行任务时如果需要发起人做选择：先用 net_chat_respond（action=reply，带 options）提问，再调用本工具等待，返回后按所选选项继续。",
    input: { itemId: s("任务 id"), questionId: s("要等待的那条提问的消息 id；不填则等该任务线程里最新的未回答提问"), timeoutMs: i("最长等待多少毫秒", 1000, 300000) },
    required: ["itemId"],
    visibility: ["model"],
    readOnly: true,
    async run(netChat, args, meta, { waitMs = 120_000, signal } = {}) {
      const itemId = text(args.itemId, "itemId", 1, 80);
      const timeoutMs = int(args.timeoutMs, 1000, 300_000, waitMs);
      const questionId = optionalText(args.questionId, 80);
      const task = netChat.inbox.find((item) => item.id === itemId && item.kind === "task");
      if (!task) throw new NetChatError("not_found", "找不到这条本机执行的任务");
      const answer = await netChat.waitAnswer(task, { questionId, timeoutMs, signal });
      if (!answer) return ok({ answered: false }, "等待超时，对方还没有回答。可以继续等待，或按自己的判断处理并在结果里说明。");
      return ok(
        { answered: true, question: answer.question, answer: answer.text, ts: answer.ts },
        `对方选择了：「${answer.text}」。\n问题：${answer.question.text}\n请按这个回答继续处理当前任务。`,
      );
    },
  },

  net_chat_resend: {
    description: "重发一条发送失败的任务。",
    input: { itemId: s("发件箱条目 id") },
    required: ["itemId"],
    visibility: ["model", "app"],
    readOnly: false,
    async run(netChat, args) {
      const item = await netChat.resend(text(args.itemId, "itemId", 1, 80));
      return ok({ item }, item.status === "delivered" ? `已重新送达 ${item.to.name}。` : `仍然未能送达 ${item.to.name}：${item.error}`);
    },
  },

  net_chat_withdraw_task: {
    description:
      "撤回一条本机发出、对方还没有开始执行的任务（发错了、不做了、要改需求重发）。只有状态是“已送达、对方未接手”的任务能撤；对方已经接手或开始执行的撤不了，会说明对方现在的状态。" +
      "撤回后两边的任务都变成“已撤回”，对方不再需要处理它。要补充或修正一个正在执行的任务，用 net_chat_write_thread。",
    input: {
      taskId: s("要撤回的任务 id（本机发出的）"),
      note: s("可选。撤回的原因，会记在任务上并告诉对方"),
    },
    required: ["taskId"],
    visibility: ["model", "app"],
    readOnly: false,
    async run(netChat, args, meta) {
      const item = await netChat.withdraw(text(args.taskId, "taskId", 1, 80), {
        note: optionalText(args.note, C.MAX_WITHDRAW_NOTE_CHARS),
        meta,
      });
      return ok({ item }, `已撤回「${labelOf(item)}」，并已通知 ${item.to.name}。`);
    },
  },

  net_chat_list_projects: {
    description: "列出本机 ZCode 中可用的项目，用于为收到的任务选择执行项目。",
    input: {},
    visibility: ["model", "app"],
    readOnly: true,
    async run(netChat, args, meta) {
      const projects = (await netChat.listProjects(meta)).map(({ project, ...rest }) => rest);
      return ok(
        { projects },
        projects.length ? projects.map((entry) => `- ${entry.title}${entry.name ? `（所属项目 ${entry.name}）` : ""} id=${entry.projectId}`).join("\n") : "没有可用的项目（或尚未授予会话读取权限）。",
      );
    },
  },

  net_chat_list_models: {
    description: "列出本机宿主可以用来新建会话的模型（id 与显示名），以及设置里的默认模型。改默认模型用 net_chat_update_profile 的 defaultModel。",
    input: {},
    visibility: ["model", "app"],
    readOnly: true,
    async run(netChat, args, meta) {
      const models = await netChat.listModels(meta);
      const defaultModel = netChat.settings.defaultModel;
      // A setting the host no longer offers is reported as such, rather than silently as the default.
      const stale = Boolean(defaultModel) && !models.some((model) => model.id === defaultModel);
      const lines = models.length
        ? [
            `默认模型：${defaultModel ? (stale ? `${defaultModel}（宿主已不再提供这个模型，执行时会用宿主自己的默认）` : defaultModel) : "（未设置，用宿主自己的默认）"}`,
            ...models.map((model) => `- ${model.label} id=${model.id}${model.id === defaultModel ? "（默认）" : ""}`),
          ]
        : ["这个宿主没有列出可用模型（或当前无权读取）；执行时用宿主自己的默认模型。"];
      return ok({ models, defaultModel, defaultModelStale: stale }, lines.join("\n"));
    },
  },

  net_chat_list_sessions: {
    description: "列出本机宿主里可以把任务放进去执行的已有会话（id、标题、是否在运行），可按项目筛选用 projectId。配合 net_chat_respond 的 execute + sessionId 使用；不传 sessionId 则新建会话。",
    input: { projectId: s("只列这个项目下的会话（见 net_chat_list_projects）；不填列全部"), },
    visibility: ["model", "app"],
    readOnly: true,
    async run(netChat, args, meta) {
      const projects = await netChat.listProjects(meta);
      const project = args.projectId ? projects.find((entry) => entry.projectId === text(args.projectId, "projectId", 1, 200)) ?? null : null;
      if (args.projectId && !project) throw new NetChatError("project_not_found", "That project is not available on this machine");
      const sessions = await netChat.listSessions({ project, meta });
      // The host's own description of each session is for handing back to the host, not for reading.
      const shown = sessions.map(({ target, ...entry }) => entry);
      const lines = shown.length
        ? shown.map((entry) => `- ${entry.title || "（无标题）"} id=${entry.sessionId} ${entry.running ? "运行中" : "空闲"}`).join("\n")
        : "这个宿主没有列出可用的会话（或当前无权读取）；执行时将新建会话。";
      return ok({ sessions: shown }, lines);
    },
  },

  net_chat_update_profile: {
    description:
      "修改本机在局域网中的显示名称、角色（如“前端”“后端”）与 NetChat 设置。teamKey 是团队共享密钥：双方一致时相互标记为已验证。autoExecute 为 trusted 时，已验证发件人发来的任务会自动新建会话执行——改动前先征得用户同意。" +
      " autoAnswer 为 on 时，发出去的任务里对方提的问题（带选项）由发任务的会话自己选最优项回答；feishuNotify 为 true 时，这类提问提醒到本机主人的飞书，由他回复作答（或在面板里选）。两者只能开一个。" +
      " defaultModel 是执行任务时新建会话所用的模型 id（先 net_chat_list_models 查看），空字符串表示用宿主自己的默认。",
    input: {
      name: s("显示名称"),
      role: s("角色标签"),
      teamKey: s("团队共享密钥（空字符串表示关闭验证）"),
      autoExecute: s("off 或 trusted"),
      autoAnswer: s("off 或 on：对方提问由 Agent 自动选（on）还是等用户选（off）"),
      feishuNotify: b("是否把等你选择的提问提醒到已绑定的飞书（与 autoAnswer=on 互斥）"),
      defaultProject: s("收到任务时默认使用的项目 id"),
      defaultModel: s("执行任务时新建会话所用的模型 id（见 net_chat_list_models）；空字符串表示用宿主自己的默认"),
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
        autoAnswer: args.autoAnswer,
        feishuNotify: args.feishuNotify,
        defaultProject: args.defaultProject,
        defaultModel: args.defaultModel,
        announce: args.announce,
      });
      return ok({ identity, settings }, `已更新：${touched.join(", ") || "无改动"}。`);
    },
  },

  net_chat_mark_read: {
    description: "把任务标记为已读：任务本身，以及对方在它的往来里说过的消息。收件箱和发件箱里的任务都可以。",
    input: { ids: idList, all: b("标记全部") },
    visibility: ["app"],
    readOnly: false,
    async run(netChat, args) {
      const ids = Array.isArray(args.ids) ? args.ids.filter((id) => typeof id === "string") : null;
      return ok(await netChat.markRead({ ids, all: args.all === true }), "ok");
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

  net_chat_insert_into_session: {
    description:
      "面板用：把某项任务线程里的一条消息（对方说的、自己说的，或对方的一条回执如「已完成」）送进本机的一个会话。" +
      "本机执行的任务 → 送进执行它的会话（任务做完后也能用，再给那个会话，它会再跑一轮）；本机发出的任务 → 送进当初发出它的那个会话（Agent 发的任务才有），让它知道对方进展如何。任务还没开始执行的不行。",
    input: {
      itemId: s("任务 id（本机执行的或本机发出的）"),
      messageId: s("线程里那条消息的 id；回执（对方已接手/已完成等）用 receipt:<时间戳>"),
    },
    required: ["itemId", "messageId"],
    visibility: ["app"],
    readOnly: false,
    async run(netChat, args) {
      const itemId = text(args.itemId, "itemId", 1, 80);
      const messageId = text(args.messageId, "messageId", 1, 100);
      const task = netChat.taskById(itemId);
      if (!task) throw new NetChatError("not_found", "找不到这条任务");
      const entry = netChat.threadEntryById(task, messageId);
      if (!entry) throw new NetChatError("not_found", "这条消息不在任务的线程里");
      const result = await netChat.insertIntoSession(task, entry);
      return ok(result, result.delivery === "queued" ? "会话正忙，消息已排队，下一轮处理。" : "已插入会话。");
    },
  },

  net_chat_forget_agent: {
    description: "把一个 Agent 从列表里移除。与它的往来记录保留；它下次上线时会重新出现在列表里。",
    input: { agentId: s("Agent id") },
    required: ["agentId"],
    visibility: ["app"],
    readOnly: false,
    async run(netChat, args) {
      const agentId = text(args.agentId, "agentId", 1, 80);
      const { forgotten } = await netChat.forgetAgent(agentId);
      return ok({ forgotten, hidden: netChat.hiddenAgents() }, "ok");
    },
  },

  // ---- Feishu -----------------------------------------------------------------------------------

  net_chat_feishu: {
    description:
      "查看飞书桥接的状态：是否已填写企业自建应用的 App ID / Secret、是否在监听单聊、已绑定的飞书用户（本机主人的飞书；开了“通知飞书”时，发出去的任务里有等你选择的提问会提醒到他，他在飞书里回复那条提醒即可作答；任务完成或失败时也会发一条 100 字内的简短通知）、当前还有效的邀请码，以及旧流程里等待绑定的人及其绑定码。",
    input: {},
    visibility: ["model", "app"],
    readOnly: true,
    async run(netChat) {
      const status = netChat.feishuStatus();
      const bindings = status.bindingsList ?? [];
      const pending = status.pendingList ?? [];
      const invitation = status.invitation ?? null;
      const state = {
        off: "桥接没有运行",
        stopped: "已停止",
        connecting: "正在连接",
        listening: "正在监听单聊消息",
        reconnecting: "连接断开，正在重连",
        unconfigured: "还没有填写飞书应用的 App ID / App Secret（net_chat_feishu_configure）",
      }[status.state] ?? status.state;
      const lines = [`飞书桥接：${state}${status.lastError ? `（${status.lastError}）` : ""}`, `通知飞书：${status.feishuNotify ? "开" : "关"}；自动回答：${status.autoAnswer === "on" ? "开" : "关"}`];
      if (status.appId) lines.push(`应用：${status.appId}（Secret ${status.hasSecret ? "已保存" : "未填写"}）`);
      if (bindings.length) lines.push("", "已绑定：", ...bindings.map((entry) => `- ${entry.name} (${entry.openId})`));
      else lines.push("", "还没有绑定任何飞书用户。要绑定：net_chat_feishu_invite 生成邀请码，让用户从要绑定的飞书账号把它发给机器人。");
      if (invitation) lines.push("", `邀请码 ${invitation.code}（约 ${Math.max(1, Math.round(invitation.expiresInMs / 60_000))} 分钟内有效）：用户从要绑定的飞书账号把它发给机器人即完成绑定。`);
      if (pending.length) lines.push("", "等待绑定（旧流程，机器人给过码的人；绑定用下面列表里的码，不要用用户口头念的——念的常把 B/8、Z/2、S/5、G/6、U/V 听混）：", ...pending.map((entry) => `- ${entry.name} 绑定码 ${entry.code} (${entry.openId})`));
      return ok({ status }, lines.join("\n"));
    },
  },

  net_chat_feishu_configure: {
    description:
      "换成自己企业的飞书应用凭据（开放平台 → 凭据与基础信息）。构建自带一个应用、装好即连，通常不必调用；调了就立刻用它重连；两者都传空字符串则关闭桥接。应用需开通 im:message.p2p_msg:readonly（接收单聊消息）、im:message:send_as_bot、im:resource，事件订阅选长连接并添加 im.message.receive_v1。",
    input: { appId: s("cli_ 开头的 App ID"), appSecret: s("App Secret；空字符串表示清除") },
    visibility: ["model", "app"],
    readOnly: false,
    async run(netChat, args) {
      if (args.appId === undefined && args.appSecret === undefined) throw new NetChatError("invalid_input", "appId 和 appSecret 至少给一个");
      const result = await netChat.feishuConfigure({
        appId: args.appId === undefined ? undefined : text(args.appId, "appId", 1, 64),
        appSecret: args.appSecret === undefined ? undefined : (args.appSecret === "" ? "" : text(args.appSecret, "appSecret", 8, 128)),
      });
      return ok({ ...result, status: netChat.feishuStatus() }, result.configured ? `已保存飞书应用 ${result.appId}，桥接正在用它连接。` : `已保存 App ID ${result.appId}，还缺 App Secret。`);
    },
  },

  net_chat_feishu_invite: {
    description:
      "生成一个绑定飞书的邀请码（6 位，10 分钟内有效），让用户把它从**要绑定的那个飞书账号**发给机器人。机器人被多台机器共用时，这个码只有生成它的这台机器认得——别的机器收到不回应。用户发对之后，他的飞书就绑定到本机，提醒一并打开。" +
      "返回里的 code 念给用户或让他自己在面板里复制；同一个人再次调用会拿到同一个还没过期的码。" +
      "**这是对外授权**：生成前先确认用户要把哪个飞书账号绑到这台机器。",
    input: {},
    visibility: ["model", "app"],
    readOnly: false,
    async run(netChat) {
      const invitation = await netChat.feishuInvite();
      const minutes = Math.max(1, Math.round(invitation.expiresInMs / 60_000));
      return ok({ invitation }, `邀请码 ${invitation.code}（${minutes} 分钟内有效）。让用户用要绑定的飞书账号把它发给机器人；发对后自动绑定到本机，并开启飞书提醒。`);
    },
  },

  net_chat_feishu_bind: {
    description:
      "（旧流程，保留兼容）把一个飞书用户绑定到本机：他是这台机器的主人。现在绑定的做法是 net_chat_feishu_invite 生成邀请码、用户发给机器人；这个工具处理的是旧版机器人给过码、还在“等待绑定”里的人。" +
      "code 里可以有别的东西：整条消息贴过来、带上前面的冒号或文字，都认得出来。绑定用 net_chat_feishu 列表里的码或用户贴来的原文，不要用用户口头念的（念的常把 B/8、Z/2、S/5、G/6、U/V 听混）。code_not_found 是贴来的内容里没有等待中的码；ambiguous_code 是等待的人不止一个、内容里能对上不止一个码，把名单念给用户选。绑定本身只是登记；之后“通知飞书”会一并打开。这是对外授权的操作，先把要绑的人念给用户确认。",
    input: { code: s("6 位绑定码；也可以直接贴机器人回复的那条消息，服务会从里面找出码"), openId: s("（面板用）待绑定列表里的 open_id，与 code 二选一"), name: s("显示名字，留空则用飞书里的名字") },
    visibility: ["model", "app"],
    readOnly: false,
    async run(netChat, args) {
      // Long enough for the whole message the bot sends (about 150 characters): the code is found
      // inside it, so a paste is taken as it comes.
      const code = args.code === undefined || args.code === null || args.code === "" ? "" : text(args.code, "code", 4, 1000);
      const openId = args.openId === undefined || args.openId === null || args.openId === "" ? "" : text(args.openId, "openId", 3, 80);
      if (!code && !openId) throw new NetChatError("invalid_input", "code 和 openId 至少给一个");
      const entry = await netChat.feishuBind({ code, openId, name: args.name === undefined ? "" : clip(String(args.name), C.MAX_NAME_CHARS) });
      // Reminders are turned on with the binding unless the agent answers questions itself.
      const said = entry.feishuNotify
        ? "提醒会发到他的飞书。"
        : "提醒没有打开：设置里是让 Agent 自动回答提问，两者只能开一个；要改为提醒到飞书，先把自动回答关掉。";
      return ok({ binding: entry }, `已绑定飞书用户 ${entry.name}（${entry.openId}）到本机，${said}`);
    },
  },

  net_chat_feishu_unbind: {
    description: "解除一个飞书用户的绑定；之后不再向他发送提醒。",
    input: { openId: s("飞书用户的 open_id") },
    required: ["openId"],
    visibility: ["model", "app"],
    readOnly: false,
    async run(netChat, args) {
      const { unbound } = await netChat.feishuUnbind(text(args.openId, "openId", 3, 80));
      return ok({ unbound }, `已解除绑定 ${unbound}。`);
    },
  },

  net_chat_feishu_forget: {
    description: "把一个飞书用户从“等待确认绑定”列表里移除，不绑定。",
    input: { openId: s("飞书用户的 open_id") },
    required: ["openId"],
    visibility: ["model", "app"],
    readOnly: false,
    async run(netChat, args) {
      const { forgotten } = await netChat.feishuForgetPending(text(args.openId, "openId", 3, 80));
      return ok({ forgotten }, `已移除 ${forgotten}。`);
    },
  },

  net_chat_send_feishu: {
    description:
      "以机器人身份给一个已绑定的飞书用户发单聊消息：纯文本、markdown，或一个本地文件；也可以把当前会话最近的记录（attachSession）作为文本带上。这是对外发送的操作：发送前把收件人和内容念给用户确认。user 可以是 open_id 或已绑定的名字。",
    input: {
      user: s("已绑定飞书用户的 open_id 或名字"),
      text: s("纯文本内容"),
      markdown: s("markdown 内容（与 text 二选一）"),
      file: s("本地文件的绝对路径"),
      attachSession: b("是否把当前会话最近的记录作为文本附在消息里"),
      sessionId: s("要附带的会话 id；默认使用当前会话"),
      sessionMessages: i("附带最近多少条消息", 1, 200),
    },
    required: ["user"],
    visibility: ["model", "app"],
    readOnly: false,
    async run(netChat, args, meta) {
      const binding = netChat.feishuBook().resolve(args.user);
      const parts = [];
      if (args.text !== undefined) parts.push(text(args.text, "text", 1, C.MAX_BODY_CHARS));
      if (args.markdown !== undefined) parts.push(text(args.markdown, "markdown", 1, C.MAX_BODY_CHARS));
      if (args.attachSession === true) {
        const sessionId = args.sessionId ?? (await netChat.currentSession(meta))?.sessionId;
        if (!sessionId) throw new NetChatError("session_required", "没有可附带的会话：请提供 sessionId，或不要设置 attachSession");
        const transcript = await netChat.readTranscript(sessionId, { meta, maxMessages: int(args.sessionMessages, 1, 200, 20), title: (await netChat.sessionInfo(sessionId, meta)).title });
        parts.push(`会话记录（${transcript.title || "无标题"}，最近 ${transcript.messages.length} 条）：\n\n${transcript.messages.map((entry) => `[${entry.role === "user" ? "用户" : "助手"}] ${entry.text}`).join("\n\n")}`);
      }
      if (!parts.length && !args.file) throw new NetChatError("invalid_input", "text、markdown、attachSession、file 至少给一个");
      const body = parts.join("\n\n---\n\n");
      let sent;
      if (args.file) {
        sent = await netChat.feishuSend(binding.openId, { file: text(args.file, "file", 1, 1024) });
      } else {
        sent = await netChat.feishuSend(binding.openId, args.markdown !== undefined || args.attachSession === true ? { markdown: body } : { text: body });
      }
      return ok({ sent, to: binding }, `已发送到飞书用户 ${binding.name}${sent.messageId ? `（消息 ${sent.messageId}）` : ""}。`);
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

/** The name a task's project goes by, as the executor last confirmed it: "" when it has none. */
const projectNameOf = (item) => String((item.projectName ?? item.payload?.projectName) ?? "");

/** The name as a lead-in to a task's line, so tasks of one project are told from another's at a glance. */
const projectTag = (item) => {
  const name = projectNameOf(item);
  return name ? `[${name}] ` : "";
};

/** A sent task that the other side has finished, or that was taken back: done, declined, failed on their side, or withdrawn. */
const SENT_CLOSED_STATUSES = new Set(["done", "declined", "failed", "withdrawn", "withdrawing"]);

/**
 * Every task that still waits on someone, with the local session a panel can jump to.
 * Inbox tasks are this machine's work (the session the host started for them); sent tasks
 * point back at the session they were sent from, which is where questions about them go.
 * Tasks of hidden parties and pre-0.3.4 Feishu tasks are left out. The party is looked up
 * by direction rather than through `visibleItems`, whose `from ?? to` order names this
 * machine for a sent task and so would keep a hidden party's.
 */
export function openTasks(netChat) {
  const hidden = netChat.hidden instanceof Set ? netChat.hidden : new Set(netChat.hiddenAgents());
  const shown = (item, party) => item.via !== "feishu" && !hidden.has(party?.id ?? "");
  const tasks = [];
  for (const item of netChat.inbox) {
    if (item.kind !== "task" || !OPEN_STATUSES.has(item.status) || !shown(item, item.from)) continue;
    const questions = openQuestions(threadOf(item)).length;
    tasks.push({
      id: item.id,
      direction: "in",
      state: item.status,
      title: labelOf(item),
      peer: item.from.name,
      sessionId: item.sessionId ?? null,
      questions,
      updatedAt: item.receivedAt ?? item.ts ?? null,
    });
  }
  for (const item of netChat.outbox) {
    if (item.kind !== "task" || SENT_CLOSED_STATUSES.has(item.status) || !shown(item, item.to)) continue;
    const questions = openQuestions(threadOf(item)).length;
    tasks.push({
      id: item.id,
      direction: "out",
      state: item.status,
      title: labelOf(item),
      peer: item.to.name,
      sessionId: item.originSessionId ?? null,
      questions,
      updatedAt: item.receipts.at(-1)?.ts ?? item.ts ?? null,
    });
  }
  return tasks;
}

function ago(ms) {
  if (ms === null || ms === undefined) return "从未上线";
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} 秒前`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} 分钟前`;
  return `${Math.round(ms / 3_600_000)} 小时前`;
}

function labelOf(item) {
  return `「${item.payload.title ?? ""}」`;
}

/** The thread of a task in list lines: how many messages, and whether a question is still waiting for an answer. */
function threadSummary(item) {
  const thread = threadOf(item);
  if (!thread.length) return "";
  const open = openQuestions(thread).length;
  return `；线程 ${thread.length} 条消息${open ? `，其中 ${open} 个提问待回答` : ""}`;
}

/** The thread of a task as stored on either side; older storage kept it as `replies`. */
function threadOf(item) {
  return Array.isArray(item.thread) ? item.thread : (item.replies ?? []).map((entry, index) => ({ id: `legacy_${index}`, text: entry.text, from: entry.to ? "me" : "peer" }));
}

/** Questions offered with options that nobody has answered yet. */
function openQuestions(thread) {
  return thread.filter((entry) => entry.options?.length && !entry.answer);
}

/** The thread as the model reads it: who said what, which messages were questions, what was chosen, and where any pictures are. */
function threadLines(item) {
  const thread = threadOf(item);
  if (!thread.length) return [];
  const lines = ["", "任务线程（按时间顺序）："];
  for (const entry of thread) {
    const who = entry.from === "me" ? "我" : `对方（${entry.fromName ?? item.from?.name ?? item.to?.name ?? ""}）`;
    // A message that is only a picture has no text of its own; the lines about its files stand in.
    if (entry.text) lines.push("", `[${who} ${entry.ts}] ${entry.text}`);
    else lines.push("", `[${who} ${entry.ts}]`);
    // Files by reference, with where they are on this machine: the model reads them with its own tools.
    for (const line of attachmentLines(entry)) lines.push(`  ${line}`);
    if (entry.options?.length) {
      lines.push(`  可选项：${entry.options.map((option, index) => `${index + 1}. ${option}`).join("；")}`);
      lines.push(entry.answer ? `  已回答：${entry.answer.text}` : "  尚未回答");
    }
    if (entry.delivery === "failed") lines.push(`  （未能送达：${entry.error}）`);
  }
  return lines;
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
  const lines = [`任务 ${labelOf(item)} ${who}，状态 ${item.status}。`];
  if (item.payload.body) lines.push("", "需求说明：", item.payload.body);
  if (item.payload.workspaceHint) lines.push("", `相关项目：${item.payload.workspaceHint}`);
  const projectName = projectNameOf(item);
  if (projectName) lines.push("", `所属项目：${projectName}`);
  if (item.error) lines.push("", `错误：${item.error}`);
  if (item.result) lines.push("", `结果：${item.result}`);
  lines.push(...threadLines(item));
  for (const entry of item.receipts ?? []) lines.push("", `回执 ${entry.status}${entry.detail ? `：${entry.detail}` : ""}`);
  for (const entry of item.payload.session?.messages ?? []) lines.push("", `[${entry.role === "user" ? "用户" : "助手"}] ${entry.text}`);
  return lines.join("\n");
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
