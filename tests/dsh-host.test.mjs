import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

// The dsh host adapter: the hooks `core/netchat.mjs` calls, implemented over a fake
// `ctx` shaped like the real DeepSeek Harness services. This pins the translation
// between dsh's session/workspace API and the contract `core/` expects, without
// needing a running dsh.
// The package reaches the core through its `shared/` mirror (see scripts/shared.mjs), which is
// not tracked; refresh it before the first import below.
const { ensureShared } = await import("./helpers/env.mjs");
ensureShared();
const { createHost } = await import(new URL("../plugins/dsh-netchat/lib/host.mjs", import.meta.url));
const { errorResult } = await import(new URL("../plugins/zcode-net-chat/core/ops.mjs", import.meta.url));

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const deepFreeze = (value) => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
};

/**
 * A fake dsh host. Every call is recorded under `calls`. Workspaces are the two
 * rows below. `sess-1` already exists (a task started earlier); new sessions get
 * ids in order from `sess-2`. Steer to `sess-1` is accepted (its next input
 * opportunity), steer to anything else that exists is refused as busy.
 */
function fakeDsh({ workspaces = DEFAULT_WORKSPACES, renameFails = false, catalog = DEFAULT_CATALOG, selectModelFails = false } = {}) {
  const calls = [];
  const record = (name, args) => calls.push([name, args]);
  let nextSession = 2;
  const sessions = new Map([["sess-1", "ws-app"]]);

  const controller = deepFreeze({
    create: async (request) => {
      record("create", request);
      if (request.workspaceId && !workspaces.some((w) => w.id === request.workspaceId)) {
        throw Object.assign(new Error("workspace not found"), { code: "workspace/not-found" });
      }
      const sessionId = `sess-${nextSession++}`;
      sessions.set(sessionId, request.workspaceId ?? null);
      return { sessionId };
    },
    // Shaped like the host's own model picker's calls: a catalog of provider groups, and a
    // per-session selection that the host also remembers as its default (as it does from the UI).
    modelCatalog: async () => {
      record("modelCatalog");
      return catalog;
    },
    selectModel: async (request) => {
      record("selectModel", request);
      if (!sessions.has(request.sessionId)) throw Object.assign(new Error("no such session"), { code: "session/not-found" });
      if (selectModelFails) throw Object.assign(new Error("not available"), { code: "session/model-unavailable" });
      return { selected: { provider: request.provider, model: request.model } };
    },
    prompt: async (request, signal) => {
      record("prompt", request);
      assert.ok(signal instanceof AbortSignal, "prompt is given an abort signal");
      if (!sessions.has(request.sessionId)) throw Object.assign(new Error("no such session"), { code: "session/not-found" });
      if (request.mode === "steer" && request.sessionId !== "sess-1") {
        throw Object.assign(new Error("busy"), { code: "session/agent-busy" });
      }
      return { accepted: true };
    },
    rename: async (request) => {
      record("rename", request);
      if (renameFails) throw new Error("title refused");
      return { title: request.title, seq: 1 };
    },
    list: async () => ({
      items: [
        { sessionId: "sess-1", title: "[NetChat] 补分页参数", cwd: "D:/work/app", running: true, blank: false, updatedAt: 3, agentAvailable: true },
        { sessionId: "sess-9", title: "排查登录跳转", cwd: "D:/work/lib", running: false, blank: false, updatedAt: 2, agentAvailable: true },
        { sessionId: "sess-8", title: "", cwd: "D:/work/app", running: false, blank: true, updatedAt: 1, agentAvailable: false },
      ],
    }),
    events: async (request, signal) => {
      record("events", request);
      assert.ok(signal instanceof AbortSignal, "events is given an abort signal");
      const older = request.beforeSeq !== undefined;
      return {
        hasMore: !older,
        records: older
          ? [
              { type: "event", event: { type: "user/message", seq: 1, data: { role: "user", content: [{ type: "text", text: "最早的问题" }] } } },
            ]
          : [
              { type: "event", event: { type: "turn/start", seq: 2, data: {} } },
              { type: "event", event: { type: "user/message", seq: 3, data: { role: "user", content: [{ type: "text", text: "最近的" }, { type: "text", text: "提问" }] } } },
              { type: "event", event: { type: "assistant/message", seq: 4, data: { role: "assistant", content: [{ type: "reasoning", text: "忽略" }, { type: "text", text: "回答" }] } } },
            ],
      };
    },
  });

  const registry = deepFreeze({
    list: () => workspaces,
    get: (id) => workspaces.find((w) => w.id === id),
  });

  const ctx = { get: (name) => ({ sessionController: controller, workspaceRegistry: registry })[name] };
  return { ctx, calls, controller, registry };
}

const DEFAULT_WORKSPACES = deepFreeze([
  { id: "ws-app", title: "app", path: "D:/work/app", sessionIds: ["sess-1", "sess-8"] },
  { id: "ws-lib", title: "lib", path: "D:/work/lib", sessionIds: ["sess-9"] },
]);

/** The host's catalog as `modelCatalog()` gives it: provider groups, the default, and a provider that failed. */
const DEFAULT_CATALOG = deepFreeze({
  default: { provider: "deepseek", model: "deepseek-chat" },
  routableProviders: ["deepseek", "acme"],
  groups: [
    { id: "deepseek", name: "DeepSeek", models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }, { id: "deepseek-reasoner", name: "DeepSeek Reasoner" }] },
    { id: "acme", name: "Acme", models: [{ id: "quick", name: "Quick" }] },
    { id: "empty", name: "Empty provider", models: [] },
  ],
  failures: [{ id: "broken", name: "Broken", message: "timed out" }],
});

test("listProjects offers one project per workspace and hands the workspace id back to createSession", async () => {
  const dsh = fakeDsh();
  const host = createHost(dsh.ctx);
  assert.equal(host.label, "dsh");
  const result = await host.listProjects();
  assert.deepEqual(
    result.projects.map((p) => p.projectId),
    ["ws-app", "ws-lib"],
  );
  assert.equal(result.projects[0].title, "app");
  assert.equal(result.projects[0].project.workspaceId, "ws-app", "the project row carries what createSession needs");
});

test("createSession creates the session in the workspace, queues the task prompt, then names it", async () => {
  const dsh = fakeDsh();
  const host = createHost(dsh.ctx);
  const result = await host.createSession({ project: { workspaceId: "ws-app" }, prompt: "你收到了一条通过 NetChat 发来的任务", title: "[NetChat] 补分页参数" });
  assert.deepEqual(result, { creation: "created", session: { sessionId: "sess-2" } }, "core/ reads creation and session.sessionId");
  const [create, prompt, rename] = dsh.calls;
  assert.deepEqual(create, ["create", { workspaceId: "ws-app" }]);
  assert.equal(prompt[1].sessionId, "sess-2");
  assert.equal(prompt[1].mode, "queue");
  assert.deepEqual(prompt[1].content, [{ type: "text", text: "你收到了一条通过 NetChat 发来的任务" }]);
  assert.match(prompt[1].requestId, /^[0-9a-f-]{36}$/, "every prompt carries a fresh request id for dsh's own retry dedupe");
  assert.deepEqual(rename, ["rename", { sessionId: "sess-2", title: "[NetChat] 补分页参数" }]);
});

test("createSession falls back to a bare session when no workspace is named and survives a refused title", async () => {
  const dsh = fakeDsh({ renameFails: true });
  const host = createHost(dsh.ctx);
  const result = await host.createSession({ project: null, prompt: "做点事", title: "t" });
  assert.equal(result.creation, "created");
  assert.deepEqual(dsh.calls[0], ["create", {}]);
  assert.equal(dsh.calls.filter(([name]) => name === "rename").length, 1, "the title was attempted");
});

test("listModels flattens the host's catalog into provider/model ids, leaving out empty groups and failed providers", async () => {
  const dsh = fakeDsh();
  const host = createHost(dsh.ctx);
  const result = await host.listModels();
  assert.deepEqual(result, {
    models: [
      { id: "deepseek/deepseek-chat", label: "DeepSeek · DeepSeek Chat", provider: "DeepSeek" },
      { id: "deepseek/deepseek-reasoner", label: "DeepSeek · DeepSeek Reasoner", provider: "DeepSeek" },
      { id: "acme/quick", label: "Acme · Quick", provider: "Acme" },
    ],
  }, "ids are provider/model, the shape ZCode's host uses too, so the setting needs no host of its own");
  assert.deepEqual(dsh.calls.map(([name]) => name), ["modelCatalog"], "listing asks the catalog once and selects nothing");
});

test("createSession selects the model on the new session before the task's prompt is queued", async () => {
  const dsh = fakeDsh();
  const host = createHost(dsh.ctx);
  const result = await host.createSession({ project: { workspaceId: "ws-app" }, prompt: "p", title: "t", model: "acme/quick" });
  assert.deepEqual(result, { creation: "created", session: { sessionId: "sess-2" } });
  assert.deepEqual(dsh.calls.map(([name]) => name), ["create", "selectModel", "prompt", "rename"], "the model is set before the first prompt, so that prompt runs with it");
  assert.deepEqual(dsh.calls[1], ["selectModel", { sessionId: "sess-2", provider: "acme", model: "quick" }], "the id is split into what selectModel takes");
  assert.equal(dsh.calls[2][1].sessionId, "sess-2");
});

test("createSession without a model leaves the session on the host's own default", async () => {
  const dsh = fakeDsh();
  const host = createHost(dsh.ctx);
  await host.createSession({ project: { workspaceId: "ws-app" }, prompt: "p", title: "t" });
  assert.ok(!dsh.calls.some(([name]) => name === "selectModel"), "nothing is selected, so nothing is saved as the host's default either");
});

test("a model the host refuses, or one not of its shape, fails the start with create_failed", async () => {
  const refused = fakeDsh({ selectModelFails: true });
  const host = createHost(refused.ctx);
  await assert.rejects(host.createSession({ project: { workspaceId: "ws-app" }, prompt: "p", title: "t", model: "deepseek/deepseek-chat" }), (error) => {
    assert.equal(error.code, "create_failed");
    assert.match(error.message, /默认模型/);
    return true;
  });
  assert.ok(!refused.calls.some(([name]) => name === "prompt"), "the task's prompt is not queued into a session on the wrong model");

  const dsh = fakeDsh();
  const other = createHost(dsh.ctx);
  // An id of another shape (no provider) could never be selected here; the session is created
  // but nothing further happens with it.
  await assert.rejects(other.createSession({ project: { workspaceId: "ws-app" }, prompt: "p", title: "t", model: "just-a-model" }), { code: "create_failed" });
  assert.ok(!dsh.calls.some(([name]) => name === "selectModel" || name === "prompt"));
});

test("without a model catalog the host lists no models, which the sheet shows as the host's own default", async () => {
  const bare = { get: () => undefined };
  assert.deepEqual(await createHost(bare).listModels(), { models: [] });
  const old = { get: (name) => (name === "sessionController" ? deepFreeze({ create: async () => ({ sessionId: "sess-9" }) }) : undefined) };
  assert.deepEqual(await createHost(old).listModels(), { models: [] }, "a controller without modelCatalog is not asked");
});

test("sendToSession steers the running session and reports the admission", async () => {
  const dsh = fakeDsh();
  const host = createHost(dsh.ctx);
  const result = await host.sendToSession({ sessionId: "sess-1", prompt: "<<<NETCHAT_MESSAGE\n5\nNETCHAT_MESSAGE>>>" });
  assert.deepEqual(result, { admission: "accepted", delivery: "steer" });
  const [, request] = dsh.calls[0];
  assert.equal(request.mode, "steer");
  assert.equal(request.content[0].text, "<<<NETCHAT_MESSAGE\n5\nNETCHAT_MESSAGE>>>");
});

test("sendToSession in queue mode is for a new piece of work put into a session: it waits for the next turn", async () => {
  const dsh = fakeDsh();
  const host = createHost(dsh.ctx);
  const result = await host.sendToSession({ sessionId: "sess-1", prompt: "一项新任务", mode: "queue" });
  assert.deepEqual(result, { admission: "accepted", delivery: "queued" });
  assert.equal(dsh.calls[0][1].mode, "queue", "a note on the current work steers; new work queues");
});

test("listSessions offers the sessions of one workspace, by the registry's own record of what belongs to it", async () => {
  const dsh = fakeDsh();
  const host = createHost(dsh.ctx);
  const inApp = await host.listSessions({ project: { projectId: "ws-app", workspaceId: "ws-app" } });
  assert.deepEqual(inApp, {
    sessions: [
      { sessionId: "sess-1", title: "[NetChat] 补分页参数", status: "running", running: true },
      { sessionId: "sess-8", title: "", status: "idle", running: false },
    ],
  }, "sess-9 is in lib, not app");
  const inLib = await host.listSessions({ project: { projectId: "ws-lib", workspaceId: "ws-lib" } });
  assert.deepEqual(inLib.sessions.map((entry) => entry.sessionId), ["sess-9"]);
  const all = await host.listSessions({});
  assert.equal(all.sessions.length, 3, "without a project every session is offered");
  const unknown = await host.listSessions({ project: { projectId: "ws-gone", workspaceId: "ws-gone" } });
  assert.deepEqual(unknown.sessions, [], "a workspace the registry does not know has no sessions to offer");
  assert.ok(dsh.calls.every(([name]) => name === "list"), "listing reads the list only");
});

test("dsh's error codes reach core/ as codes the panel already explains", async () => {
  const dsh = fakeDsh();
  const host = createHost(dsh.ctx);
  // A session that does not exist is `not_found`; a busy one refuses the steer and the
  // adapter turns `session/agent-busy` into `input_rejected`, which feedSession reports.
  await assert.rejects(host.sendToSession({ sessionId: "sess-none", prompt: "x" }), { code: "not_found" });
  const { session } = await host.createSession({ project: { workspaceId: "ws-lib" }, prompt: "p", title: "t" });
  const result = errorResult(await host.sendToSession({ sessionId: session.sessionId, prompt: "x" }).catch((error) => error));
  assert.equal(result.structuredContent.error.code, "input_rejected");
});

test("readSession pages backwards and keeps only the user and assistant text", async () => {
  const dsh = fakeDsh();
  const host = createHost(dsh.ctx);
  const latest = await host.readSession("sess-1", { limit: 200 });
  assert.deepEqual(latest.messages, [
    { role: "user", text: "最近的\n提问" },
    { role: "assistant", text: "回答" },
  ], "turn markers and reasoning blocks are left out, text parts are joined");
  assert.equal(latest.nextCursor, "2", "the page's first seq is where the next (older) page starts");
  const older = await host.readSession("sess-1", { cursor: latest.nextCursor, limit: 200 });
  assert.deepEqual(older.messages, [{ role: "user", text: "最早的问题" }]);
  assert.equal(older.nextCursor, undefined);
  assert.equal(dsh.calls.at(-1)[1].beforeSeq, 2);
});

test("sessionInfo finds the session's title and directory in the list", async () => {
  const host = createHost(fakeDsh().ctx);
  assert.deepEqual(await host.sessionInfo("sess-1"), { title: "[NetChat] 补分页参数", workspacePath: "D:/work/app" });
  assert.deepEqual(await host.sessionInfo("sess-none"), { title: "", workspacePath: "" });
});

test("without the session service the hooks fail with extension_required, which the panel explains", async () => {
  const bare = { get: () => undefined };
  const host = createHost(bare);
  assert.deepEqual(await host.listProjects(), { projects: [] });
  await assert.rejects(host.createSession({ project: null, prompt: "x" }), { code: "extension_required" });
  await assert.rejects(host.readSession("sess-1"), { code: "extension_required" });
});

test("the adapter never mutates the host services it is given", async () => {
  const dsh = fakeDsh();
  const host = createHost(dsh.ctx);
  await host.listProjects();
  await host.listModels();
  await host.listSessions({ project: { projectId: "ws-lib", workspaceId: "ws-lib" } });
  await host.createSession({ project: { workspaceId: "ws-lib" }, prompt: "p", title: "t", model: "acme/quick" });
  await host.sendToSession({ sessionId: "sess-1", prompt: "s" });
  await host.readSession("sess-1");
  await host.sessionInfo("sess-1");
  await host.renameSession("sess-1", "n");
  await host.openSession("sess-1");
  assert.ok(Object.isFrozen(dsh.controller) && Object.isFrozen(dsh.registry));
});
