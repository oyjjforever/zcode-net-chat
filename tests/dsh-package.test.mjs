import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { requireTestMode } from "./helpers/env.mjs";

// The package reaches the core through its `shared/` mirror (see scripts/shared.mjs), which is not
// tracked; refresh it before anything below imports the package.
const { ensureShared } = await import("./helpers/env.mjs");
ensureShared();

// The DeepSeek Harness package: what `dsh plugin add` and dsh's loader require of it, plus the
// bridge routes the browser half depends on. The rules were read off dsh 0.2.2-rc.5's app-boot
// (engines check), client-modules (dsh.client) and host-webserver (exact routes).
const PLUGIN = fileURLToPath(new URL("../plugins/dsh-netchat", import.meta.url));
const ZCODE_PLUGIN = fileURLToPath(new URL("../plugins/zcode-net-chat", import.meta.url));
const manifest = JSON.parse(readFileSync(join(PLUGIN, "package.json"), "utf8"));

test("the dsh manifest declares what dsh's loader looks for", () => {
  assert.equal(manifest.name, "dsh-netchat");
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.type, "module", "the host half is an ES module, as the dsh loader imports it");
  assert.match(manifest.dsh.engines.dsh, /^\s*>=0\.2\.2-rc\.5\s*<0\.4\.0\s*$/, "engines.dsh names the dsh releases this was built against");
  assert.equal(manifest.dsh.bundle.patch, "./cordis.patch.yml");
  assert.equal(manifest.dsh.client.platform, "web");
  assert.equal(manifest.dsh.client.immediately, true, "without this the browser half stays lazy and never registers the panel");
  assert.ok(manifest.dsh.client.inject.includes("react-dom"), "the browser half requires React from the shared module table");
  assert.equal(manifest.exports["."], "./lib/index.js");
  assert.equal(manifest.exports["./client"], "./client/client.js");
  // app-boot: with engines.dsh declared, peer ranges are ignored for the version check, so a
  // peer on cordis is documentation only and must not pin a release dsh would refuse.
  assert.match(manifest.peerDependencies["@deepseek-ai/cordis"], /^~/);
});

test("everything the manifest declares exists, and the patch inserts the row it names", () => {
  for (const file of [manifest.main, manifest.exports["./client"], manifest.dsh.bundle.patch]) {
    assert.ok(existsSync(join(PLUGIN, file)), `${file} does not exist`);
  }
  const patch = readFileSync(join(PLUGIN, manifest.dsh.bundle.patch), "utf8");
  assert.match(patch, /- id:\s*netchat\s*\r?\n\s*name:\s*dsh-netchat/, "the patch must insert the plugin under its package name");
});

test("the shared tree is the package's own shared/, a mirror of the ZCode plugin, in the repository as when packed", async () => {
  // One layout for both: the core is imported statically from ../shared/... (see the next test),
  // and a static import cannot choose between layouts at run time. In the repository shared/ is a
  // mirror that the suite rebuilds before it loads the package (scripts/shared.mjs); it is not
  // tracked, so a fresh clone has none until then.
  const shared = await import(new URL("../plugins/dsh-netchat/lib/shared.mjs", import.meta.url));
  assert.equal(shared.SHARED_ROOT, join(PLUGIN, "shared"));
  assert.ok(existsSync(shared.PANEL_HTML), "panel.html is reachable through the resolver");
  assert.ok(existsSync(shared.MCP_SERVER), "mcp/server.mjs is reachable through the resolver");
  assert.equal(shared.PANEL_HTML, join(PLUGIN, "shared", "ui", "panel.html"));
  assert.equal(shared.MCP_SERVER, join(PLUGIN, "shared", "mcp", "server.mjs"));
  const { sharedFiles, SHARED } = await import(new URL("../scripts/shared.mjs", import.meta.url));
  assert.equal(SHARED, join(PLUGIN, "shared"));
  assert.ok(sharedFiles().length > 0, "the ZCode plugin holds the shared tree");
  for (const [name, file] of sharedFiles()) {
    assert.ok(existsSync(join(SHARED, name)), `shared/${name} is mirrored`);
    assert.ok(readFileSync(join(SHARED, name)).equals(readFileSync(file)), `shared/${name} is the source as it is now`);
  }
});

test("the host half reaches the core only through static imports, so a hot upgrade replaces them together", () => {
  // dsh's hot reload (dsh-hmr) finds the modules to replace by walking static import edges from a
  // changed file up to the plugin entry, evicts them, and lets the Loader import the entry again.
  // A module loaded through a dynamic `import()` is not on any such edge: when the core changed
  // under a running Desktop, the entry was re-evaluated while lib/runtime.mjs stayed cached with
  // the core of the previous version, and apply() died on `runtime.expose is not a function`
  // (0.2.17 -> 0.3.9). So every path under shared/core that the host half names has to be named
  // by a static import or re-export.
  const strip = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const hostHalf = ["lib/index.js", "lib/host.mjs", "lib/runtime.mjs", "lib/shared.mjs"];
  for (const file of hostHalf) {
    const code = strip(readFileSync(join(PLUGIN, file), "utf8"));
    assert.doesNotMatch(code, /\bsharedUrl\b/, `${file}: sharedUrl was the run-time resolver behind the dynamic imports`);
    const statics = code.match(/^\s*(?:import|export)\s+(?:[\s\S]*?\sfrom\s+)?["']([^"']+)["']/gm) ?? [];
    const named = [...code.matchAll(/["'`]([^"'`]*shared[\\/]core[\\/][^"'`]+)["'`]/g)].map((match) => match[1].replaceAll("\\", "/"));
    for (const path of named) {
      assert.ok(statics.some((statement) => statement.includes(`"${path}"`) || statement.includes(`'${path}'`)), `${file}: ${path} is named outside a static import or re-export`);
    }
  }
  // The entry itself: statically linked to the core, through runtime.mjs or directly.
  const entry = strip(readFileSync(join(PLUGIN, "lib/index.js"), "utf8"));
  assert.match(entry, /from\s+["']\.\/runtime\.mjs["']/, "the entry statically imports the core's createRuntime");
  assert.match(entry, /from\s+["']\.\.\/shared\/core\/(?:util|ops|datadir)\.mjs["']/, "the entry statically imports the core modules it uses directly");
  // And the chain is unbroken down to the core: each link of it a static import.
  const runtime = strip(readFileSync(join(PLUGIN, "lib/runtime.mjs"), "utf8"));
  assert.match(runtime, /(?:import|export)\s+(?:[\s\S]*?\sfrom\s+)?["']\.\.\/shared\/core\/client\.mjs["']/, "runtime.mjs statically links to core/client.mjs");
  const host = strip(readFileSync(join(PLUGIN, "lib/host.mjs"), "utf8"));
  assert.match(host, /import\s+[\s\S]*?\sfrom\s+["']\.\.\/shared\/core\/util\.mjs["']/, "host.mjs statically links to core/util.mjs");
});

test("every script parses, and the browser half uses the module-loader form", () => {
  for (const file of ["lib/index.js", "lib/host.mjs", "lib/shared.mjs", "lib/runtime.mjs", "client/client.js"]) {
    const check = spawnSync(process.execPath, ["--check", join(PLUGIN, file)], { encoding: "utf8" });
    assert.equal(check.status, 0, `${file} does not parse:\n${check.stderr}`);
  }
  const client = readFileSync(join(PLUGIN, "client", "client.js"), "utf8");
  assert.match(client, /window\.__ModuleLoader__\.load\(\{\s*id:\s*['"]dsh-netchat['"]/, "client bundles register themselves with the loader");
  // The right Sidebar's page is a type of that Sidebar: its guide card is what opens it.
  assert.match(client, /sidebarRightTabs\.register\(/, "the page needs a tab type in the right Sidebar's registry or it has no guide card");
  assert.match(client, /sandbox:\s*['"]allow-scripts['"]/, "the panel runs sandboxed, as it does on ZCode");
  // Only the shared module table may be required; anything else would be an unresolvable request.
  const requires = [...client.matchAll(/require\((['"])([^'"]+)\1\)/g)].map((match) => match[2]);
  assert.deepEqual([...new Set(requires)], ["react"]);
  // The manifest lists the packages whose services the browser half injects, so dsh loads them
  // first; a missing one is a service the browser half would wait on forever.
  const inject = manifest.dsh.client.inject;
  for (const pkg of [
    "@deepseek-ai/dsh-client-ui-sidebar",
    "@deepseek-ai/dsh-client-ui-sidebar-right",
    "@deepseek-ai/dsh-client-ui-workspace",
    "@deepseek-ai/dsh-client-ui-session",
    "@deepseek-ai/dsh-client-ui-session-status",
    "@deepseek-ai/dsh-client-ui-session-panel",
  ]) {
    assert.ok(inject.includes(pkg), `dsh.client.inject must list ${pkg}: its service is injected`);
  }
});

test("the browser half opens sessions through the workspace service, keeps the left Sidebar's panel and adds a right-Sidebar page for open tasks", () => {
  const client = readFileSync(join(PLUGIN, "client", "client.js"), "utf8");
  // The jump: `uiWorkspace.openSession` is what brings a session into the main column.
  assert.match(client, /ctx\.uiWorkspace\??\.openSession\(/, "clicking a task must open its session through uiWorkspace.openSession");
  // The panel stays where it has always been: a main panel and its entry in the left
  // Sidebar's list. Its page holds the iframe alone — the board belongs to the right.
  assert.match(client, /ctx\.slots\.inject\('main', function\* \(\) \{/, "the panel keeps its main panel in the left Sidebar");
  assert.match(client, /ctx\.slots\.register\(\{ name: 'main', key: PANEL_ID \}/, "the main panel is registered under the panel's id");
  assert.match(client, /inject\('sidebar\.panellist', \(\) =>\s*ctx\.slots\.register\(\{ name: 'sidebar\.panellist', id: PANEL_ID, order: PANEL_ORDER, label: \(\) => text\(LABELS, locale\) \}, PanelIcon\)/, "the panel keeps its entry in the left Sidebar's list, with its icon");
  const panelPage = client.match(/function PanelPage\([^)]*\)\s*\{([\s\S]*?)\n    \}/)?.[1] ?? "";
  assert.match(panelPage, /h\(PanelFrame,/, "the left panel's page holds the panel's iframe");
  assert.doesNotMatch(panelPage, /TaskBoard/, "the left panel's page carries no task board: the board is the right Sidebar page's");
  // The right Sidebar's page: its type first, then the body and the live title that hang under its id.
  assert.match(client, /ctx\.sidebarRightTabs\.register\(\{\s*id: TAB_TYPE_ID,\s*kind: TAB_KIND/, "the page's type goes into the right Sidebar's registry first");
  const typeId = client.match(/const TAB_TYPE_ID = ['"]([^'"]+)['"]/)?.[1];
  assert.ok(typeId, "the tab type's id is the one key its body and title are registered under");
  const seat = (name) => new RegExp(`inject\\('${name.replaceAll(".", "\\.")}', \\(\\) =>\\s*ctx\\.slots\\.register\\(\\{ name: '${name.replaceAll(".", "\\.")}', key: TAB_TYPE_ID \\}`);
  assert.match(client, seat("sidebar.right.pane.tab"), "the page's body goes into the right Sidebar's tab seat");
  assert.match(client, seat("sidebar.right.pane.tab.title"), "the live title with the count goes into the title seat under the same key");
  // The guide card names the kind the type registered, so the card opens the page.
  assert.match(client, new RegExp(`guide: \\[\\{ id: GUIDE_ENTRY_ID, order: GUIDE_ORDER,`), "the type brings its guide card");
  const taskPage = client.match(/function TaskPage\([^)]*\)\s*\{([\s\S]*?)\n    \}/)?.[1] ?? "";
  assert.match(taskPage, /h\(TaskBoard,/, "the right page's body carries the task board");
  assert.match(taskPage, /h\(PanelFrame,/, "the right page's body carries the panel's iframe under the board");
  assert.match(client, /net_chat_open_tasks/, "the board is fed by net_chat_open_tasks");
  assert.match(client, /net_chat_poll/, "the board follows events through net_chat_poll");
  // What the browser half injects must all be services the manifest loads first.
  const injectList = client.match(/inject:\s*\[([^\]]*)\]/)?.[1] ?? "";
  const services = [...injectList.matchAll(/['"]([^'"]+)['"]/g)].map((match) => match[1]);
  for (const service of ["sidebarRightTabs", "uiWorkspace", "uiSession", "layout"]) {
    assert.ok(services.includes(service), `the browser half must inject ${service} to reach it as ctx.${service}`);
  }
  // `uiSession.sessionStatus` must stay out of that list. dsh 0.2.2 never provides the name
  // (its table is a plain member of `uiSession`), and a fiber waiting for a service never
  // applies: with the name in the list, 0.3.18 and 0.3.19 showed no entry in either Sidebar
  // there. On dsh 0.2.3, where the table is that service, a fiber of its own binds it; on
  // 0.2.2 that fiber only stays pending.
  assert.ok(!services.includes("uiSession.sessionStatus"), "the plugin's own inject list must not wait on uiSession.sessionStatus");
  assert.match(
    client,
    /ctx\.inject\(\['uiSession\.sessionStatus'\], \(statusCtx\) => \{\s*taskStore\.sessionStatus = statusCtx\.uiSession\.sessionStatus;/,
    "the status table is bound by a fiber of its own, which injects the name",
  );
  // Where the host does provide the name, Cordis rejects the member read from a fiber that
  // does not inject it, so that read is made only where the name is not a service.
  assert.match(
    client,
    /if \(!\('uiSession\.sessionStatus' in ctx\)\) \{\s*const sessionStatus = ctx\.uiSession\?\.sessionStatus;/,
    "the table is read as a member only on a host where it is not a service",
  );
  const packagesByService = {
    sidebarRightTabs: "@deepseek-ai/dsh-client-ui-sidebar-right",
    uiWorkspace: "@deepseek-ai/dsh-client-ui-workspace",
  };
  for (const [service, pkg] of Object.entries(packagesByService)) {
    assert.ok(manifest.dsh.client.inject.includes(pkg), `injecting ${service} needs ${pkg} in dsh.client.inject`);
  }
});

test("the browser half adds a Session-panel section and its indicator for open tasks", () => {
  const client = readFileSync(join(PLUGIN, "client", "client.js"), "utf8");
  // The section: registered in the Session panel's section list, under its own id and after
  // subagents (200), with the title the panel draws for it.
  assert.match(
    client,
    /ctx\.slots\.inject\('conversation\.session\.panel\.section', \(\) =>\s*ctx\.slots\.register\(\{ name: 'conversation\.session\.panel\.section', id: SECTION_ID, order: SECTION_ORDER, label: \(\) => text\(TASKS_LABEL, locale\) \},\s*\(props\) => h\(NetchatSection, \{ locale, openSession: \(sessionId\) => openSessionWith\(ctx, sessionId\), openTask: \(taskId\) => openTaskPanel\(ctx, taskId\), \.\.\.props \}\)/,
    "the section goes into the Session panel's section list, opens sessions through the shared jump and tasks in the left Sidebar's panel",
  );
  // The indicator: the dot on the toggle, hidden while the panel is shown.
  assert.match(
    client,
    /ctx\.slots\.inject\('conversation\.session\.panel\.indicator', \(\) =>\s*ctx\.slots\.register\(\{ name: 'conversation\.session\.panel\.indicator', id: INDICATOR_ID, order: INDICATOR_ORDER \},\s*\(props\) => h\(NetchatIndicator, \{ locale, \.\.\.props \}\)/,
    "the indicator goes into the toggle's indicator list",
  );
  const section = client.match(/function NetchatSection\([^)]*\)\s*\{([\s\S]*?)\n    \}/)?.[1] ?? "";
  // While nothing is open, the section renders nothing, which the panel takes as a section to hide.
  assert.match(section, /if \(tasks\.length === 0\) return null;/, "an empty section must render nothing so the panel hides it");
  // The rows follow the panel's own row markup, so they get its frame, hover and focus ring.
  assert.match(section, /'data-session-panel-row': ''/, "a row is a panel row");
  assert.match(section, /'data-row-part': 'body'/, "the row's body is the button that opens the task");
  // Every row is a button: a task without a session on this host is still shown in the panel.
  // Before, such a row was disabled, and with every task sent from the left panel, nothing could be clicked.
  assert.doesNotMatch(section, /disabled/, "a task without a session on this host still has a row that can be clicked");
  assert.match(section, /DOT_COLORS\[kind\]/, "the dot's colour tells this machine's work from the other side's");
  assert.match(section, /if \(presentation === 'overlay'\) dismissOverlay\(\);/, "a click in the floating panel closes it after opening the task");
  // A click opens the task's session when it has one here, then the left Sidebar's panel with the task.
  const pick = section.match(/const pick = \(\) => \{([\s\S]*?)\n          \};/)?.[1] ?? "";
  const jump = pick.indexOf("if (model.canJump) openSession(entry.sessionId);");
  const open = pick.indexOf("openTask(entry.id);");
  const close = pick.indexOf("if (presentation === 'overlay') dismissOverlay();");
  assert.ok(jump >= 0, "a click opens the task's session when it has one here");
  assert.ok(open >= 0, "a click opens the task in the left Sidebar's panel");
  assert.ok(jump < open && open < close, "the session opens first, then the task's panel, and the floating panel closes last");
  // The panel is the whole main column, which is what the right Sidebar's page, a strip of it, is not.
  assert.match(section, /SECTION_HINTS/, "the row's tooltip names where the task is shown");
  // The indicator while the panel is shown renders nothing: the rows are in view already.
  const indicator = client.match(/function NetchatIndicator\([^)]*\)\s*\{([\s\S]*?)\n    \}/)?.[1] ?? "";
  assert.match(indicator, /if \(panelShown\) return null;/, "the toggle's dot is not drawn while the panel is shown");
  assert.match(indicator, /DOT_COLORS\[kind\]/, "the toggle's dot is the colour of what is open");
  const order = (name) => new RegExp(`const ${name} = (\\d+)`).exec(client)?.[1];
  assert.equal(order("SECTION_ORDER"), "250", "the section follows subagents (200) and leads background jobs (300)");
  assert.equal(order("INDICATOR_ORDER"), "90", "the indicator stacks below the change requests' attention mark (100)");
  assert.ok(manifest.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-session-panel"), "the Session panel's slots belong to a package that must be loaded first");
});

// The panel is written in Vue (plugins/zcode-net-chat/ui/src) and built into one minified
// panel.html; the behaviour these tests pin is read from the sources, where it is still in words.
const PANEL_SRC = (file) => readFileSync(join(ZCODE_PLUGIN, "ui", "src", file), "utf8");
const PANEL_STORE = PANEL_SRC("lib/store.js");
const PANEL_BRIDGE = PANEL_SRC("lib/bridge.js");
const PANEL_DRAWER = PANEL_SRC("components/TaskDrawer.vue");
const PANEL_BUBBLE = PANEL_SRC("components/TaskBubble.vue");

test("the panel answers the host's netchat/openTask by showing the task", () => {
  assert.match(PANEL_BRIDGE, /netchat\/openTask/, "the panel must know the notification the dsh shell posts");
  assert.match(PANEL_STORE, /export async function showTask\(taskId\)/, "the notification is fed to the conversation and drawer that hold the task");
});

test("a click on a row of the right page's board opens the session and shows the task in the panel", () => {
  const client = readFileSync(join(PLUGIN, "client", "client.js"), "utf8");
  // The row does two things, in this order: the session first, then the panel's task.
  const board = client.match(/function TaskBoard\([^)]*\)\s*\{([\s\S]*?)\n    \}/)?.[1] ?? "";
  const pick = board.match(/const pick = \(\) => \{([\s\S]*?)\n        \};/)?.[1] ?? "";
  const jump = pick.indexOf("openSession(entry.sessionId)");
  const show = pick.indexOf("showTask(entry.id)");
  assert.ok(jump >= 0, "a click opens the task's session when it has one here");
  assert.ok(show >= 0, "a click shows the task in the panel below");
  assert.ok(jump < show, "the session opens first, then the panel shows the task");
  // What the row says about itself: a task with a session here also jumps to it; one without is opened in the panel alone.
  assert.match(board, /text\(canJump \? BOARD_HINTS\.jump : BOARD_HINTS\.local, locale\)/, "the row's tooltip tells the two cases apart");
  // The message to the panel names the task. It cannot name an origin: the frame is sandboxed
  // without same-origin, so its origin is opaque, and a message addressed to any origin is
  // dropped before it gets there. The task id is all it carries, and the panel acts only on
  // messages from its parent's window.
  const showTask = client.match(/function useShowTask\([^)]*\)\s*\{([\s\S]*?)\n    \}/)?.[1] ?? "";
  assert.match(showTask, /method: 'netchat\/openTask', params: \{ taskId \}/, "the panel is told which task to show");
  assert.match(showTask, /postMessage\(\{[^\n]*\}, '\*'\);/, "the message is addressed with '*', which is the only address a sandboxed frame accepts");
  assert.match(client, /sandbox: 'allow-scripts',/, "the frame is sandboxed without same-origin, which is why its origin is opaque");
  assert.doesNotMatch(client, /sandbox: 'allow-scripts allow-same-origin'/, "the panel keeps no access to the page's origin");
  // The panel's side of it: the conversation that holds the task, then the task's drawer.
  const showTaskBody = PANEL_STORE.match(/export async function showTask\(taskId\) \{([\s\S]*?)\n\}/)?.[1] ?? "";
  assert.match(showTaskBody, /await openConversation\(conversation\.key\);/, "the panel opens the conversation that holds the task");
  assert.match(showTaskBody, /openDrawer\(taskId\);/, "then the task's drawer");
  assert.match(PANEL_BRIDGE, /if \(message\.method === "netchat\/openTask" && typeof message\.params\?\.taskId === "string"\) onOpenTask\?\.\(message\.params\.taskId\);/, "the notification is what starts it");
  assert.match(PANEL_STORE, /setOpenTaskHandler\(\(taskId\) => void showTask\(taskId\)\);/, "and what it starts is showTask");
});

test("the panel of a session sends that session with its calls, so a task sent there can be jumped back to", () => {
  const client = readFileSync(join(PLUGIN, "client", "client.js"), "utf8");
  // The right Sidebar's page sits in a session's column, and the slot hands it that session.
  const taskPage = client.match(/function TaskPage\([^)]*\)\s*\{([\s\S]*?)\n    \}/)?.[1] ?? "";
  assert.match(taskPage, /sessionProp\(sessionId\)/, "the page takes the session of its column and hands it to the iframe");
  assert.match(taskPage, /h\(PanelFrame, \{ origin, locale, openSession, frameRef, session, onLive \}\)/, "the iframe is told which session's column it is in, and reports when the panel is up");
  // The left Sidebar's page belongs to no session, and says so by sending none. It reports when
  // the panel is up, since a task asked for from the Session panel's section waits for that.
  const panelPage = client.match(/function PanelPage\([^)]*\)\s*\{([\s\S]*?)\n    \}/)?.[1] ?? "";
  assert.match(panelPage, /h\(PanelFrame, \{ origin, locale, openSession, frameRef, onLive \}\)/, "the left panel's iframe is given no session");
  // Every call the iframe forwards is marked with that session and this host's label, as the MCP
  // server marks its own calls: that is what the core reads to remember where a task was sent from.
  const frame = client.match(/function PanelFrame\([^)]*\)\s*\{([\s\S]*?)\n    \}/)?.[1] ?? "";
  assert.match(frame, /const meta = session\.sessionId \? \{ sessionId: session\.sessionId, hostLabel: HOST_LABEL \} : undefined;/, "a call from a session's panel carries that session and the host's label");
  assert.match(frame, /JSON\.stringify\(\{ name, arguments: args, \.\.\.\(meta \? \{ meta \} : \{\}\) \}\)/, "and nothing else about the caller is added to the call");
  // The core's side of it, in a call: the task remembers the session it was sent from.
  const sendTask = readFileSync(join(ZCODE_PLUGIN, "core", "ops.mjs"), "utf8").match(/\n  net_chat_send_task: \{([\s\S]*?)\n  \},/)?.[1] ?? "";
  assert.match(sendTask, /const originSessionId = \(await netChat\.currentSession\(meta\)\.catch\(\(\) => null\)\)\?\.sessionId \?\? null;/, "the task is recorded with the session of the call");
  assert.match(sendTask, /netChat\.send\("task", agent\.id, payload, \{ originSessionId, meta \}\)/, "and that session travels with what was sent");
  // The drawer of a sent task offers the way back: a button that opens the session it was sent from,
  // for a task that has one, next to the way to send a failed one again.
  assert.match(PANEL_DRAWER, /<template v-else-if="item\.status === 'failed' \|\| item\.originSessionId \|\| canWithdraw\(item\)">/, "the actions show for a failed task, one sent from a session, and one that can still be taken back");
  assert.match(PANEL_DRAWER, /<button v-if="item\.originSessionId" class="btn" @click="openSession\(item\.originSessionId\)">/, "a task that was sent from a session can be jumped back to from its drawer");
});

test("a sent task can be taken back from the panel while the other side has not started it", () => {
  // The same panel the ZCode plugin ships: the dsh package mirrors it when packed.
  assert.match(PANEL_STORE, /export const canWithdraw = \(item\) => item\.status === "delivered";/, "only a delivered, not yet accepted task can be withdrawn");
  assert.match(PANEL_STORE, /await call\("net_chat_withdraw_task", \{ taskId: item\.id/, "the panel withdraws through the tool, by task id");
  // Both ways in: the bubble's own button, and the drawer's.
  assert.match(PANEL_BUBBLE, /<button v-if="mine && canWithdraw\(task\)"/, "the bubble offers it for this machine's own task");
  assert.match(PANEL_DRAWER, /<button v-if="canWithdraw\(item\) && !withdrawing" class="btn danger"/, "and so does the drawer, until its confirmation is open");
});

test("a task opened from outside the page reaches the panel once the panel is up", () => {
  const client = readFileSync(join(PLUGIN, "client", "client.js"), "utf8");
  // The way in: the right Sidebar's page is opened with the task as the open's params, for the
  // session on screen. The page is unique per column, so opening it again only brings it to the
  // front, with a new navigation each time.
  const taskPage = client.match(/function TaskPage\([^)]*\)\s*\{([\s\S]*?)\n    \}/)?.[1] ?? "";
  assert.match(taskPage, /const navigation = hooks\?\.tabInfo\?\.\(\)\.tab\.navigation;/, "the page reads the tab's navigation, which the seat binds to it");
  assert.match(taskPage, /navigation\?\.params\?\.\[TASK_PARAM\]/, "the task is the open's params");
  assert.match(taskPage, /navigation\?\.revision/, "the navigation's revision tells one open from the next, even with the same task");
  const onLive = taskPage.match(/const onLive = useCallback\(\(\) => \{([\s\S]*?)\n      \}, \[mark, pending, showTask\]\);/)?.[1] ?? "";
  assert.match(onLive, /if \(typeof pending === 'string' && pending\) showTask\(pending\);/, "the task is shown when the panel is up");
  assert.match(taskPage, /h\(PanelFrame, \{ origin, locale, openSession, frameRef, session, onLive \}\)/, "the frame is handed the callback");
  // The frame's side: the callback runs when the panel has said hello, after the reply it waits for.
  const frame = client.match(/function PanelFrame\([^)]*\)\s*\{([\s\S]*?)\n    \}/)?.[1] ?? "";
  const hello = frame.match(/if \(message\.method === 'ui\/initialize'\) \{([\s\S]*?)\n              return;/)?.[1] ?? "";
  const reply = hello.indexOf("reply({ jsonrpc: '2.0', id: message.id");
  const live = hello.indexOf("onLiveRef.current?.();");
  assert.ok(reply >= 0, "the hello is answered with the panel's host context");
  assert.ok(live > reply, "the callback runs after the reply, which the panel reads its host context from");
});

test("a task opened from the Session panel's section opens the left Sidebar's panel with it", () => {
  const client = readFileSync(join(PLUGIN, "client", "client.js"), "utf8");
  // The way in: the panel, which fills the main column, is chosen in the layout, as its entry in
  // the Sidebar's list chooses it. That choice carries no navigation, so the task is left where
  // the panel finds it.
  const openPanel = client.match(/function openTaskPanel\([^)]*\)\s*\{([\s\S]*?)\n    \}/)?.[1] ?? "";
  const leave = openPanel.indexOf("requestPanelTask(taskId);");
  const select = openPanel.indexOf("ctx.layout.selectPanel(PANEL_ID);");
  assert.ok(leave >= 0, "the task is left for the panel before anything else, so the panel finds it whatever happens next");
  assert.ok(select > leave, "then the panel is brought to the front, whole, where the right Sidebar's page is a strip");
  assert.match(openPanel, /if \(typeof ctx\.layout\?\.selectPanel !== 'function'\) \{/, "a host without the layout's panel choice is not thrown on: the task is still left for a panel that is up");
  const request = client.match(/function requestPanelTask\([^)]*\)\s*\{([\s\S]*?)\n    \}/)?.[1] ?? "";
  assert.match(request, /panelTask\.id = taskId;/, "the task last asked for is what a panel that comes up is shown");
  assert.match(request, /for \(const listener of panelTask\.listeners\) listener\(taskId\);/, "a panel that is already up is told at once");
  // The panel's side. The ask that brings the panel to the front is made before the panel mounts:
  // left first, then chosen in the layout. So nothing of the panel's own state can stand for
  // "an ask is waiting" — the panel would have to be born already knowing it, and a state that
  // starts from the ask's own count starts as caught up, and the ask is never shown. The panel
  // does not tell one ask from another then: it shows the task last asked for each time its
  // frame says hello, the frame being a fresh document each time, and asks while it is up go
  // straight to the frame.
  const panelPage = client.match(/function PanelPage\([^)]*\)\s*\{([\s\S]*?)\n    \}/)?.[1] ?? "";
  assert.doesNotMatch(panelPage, /useState\(/, "the page keeps no state of its own about the asks: none could be right for the one made before it mounted");
  const live = panelPage.match(/const onLive = useCallback\(\(\) => \{([\s\S]*?)\n      \}, \[showTask\]\);/)?.[1] ?? "";
  assert.match(live, /if \(panelTask\.id\) showTask\(panelTask\.id\);/, "once the panel is up, it is shown the task last asked for, which is the one that brought it here");
  // An ask while the page is up is shown at once, the frame being up with it. `showTask` is one
  // function for the page's life, so it is the listener itself: nothing wraps it to no end.
  const listener = panelPage.match(/useEffect\(\(\) => \{([\s\S]*?)\n      \}, \[showTask\]\);/)?.[1] ?? "";
  assert.match(listener, /panelTask\.listeners\.add\(showTask\);/, "an ask while the page is up is shown at once");
  assert.match(listener, /return \(\) => panelTask\.listeners\.delete\(showTask\);/, "and it stops listening when it is gone, so a page that is not up is not told");
  assert.doesNotMatch(panelPage, /const show = /, "no second name for `showTask`: it is already the same function for the page's life");
  // Every registration lives inside its own effect, so each is undone with the plugin.
  const injects = [...client.matchAll(/ctx\.slots\.inject\(/g)].length;
  const wrapped = [...client.matchAll(/ctx\.effect\(\(\) => ctx\.slots\.inject\(/g)].length;
  assert.ok(injects > 0 && injects === wrapped, "every slot registration is wrapped in an effect, so it is undone with the plugin");
  // The right Sidebar's page keeps its own way in: its open's params.
  assert.doesNotMatch(client, /function openTaskPage\(/, "the right Sidebar's page is no longer opened from the section, so nothing is left that does it");
});

/** A web server that records registrations; a runtime that records calls and can be told to fail.
 *  It behaves like dsh's on the one point that matters here: registering the same (kind, path)
 *  twice throws, and what register returns is what takes the route down. */
function fakeServer(runtime) {
  const routes = new Map();
  const server = {
    routes,
    // dsh's WebServer keeps its exact routes in a Map on the instance; the plugin reads it to
    // take over a route an earlier instance of itself left behind.
    exact: routes,
    register(route) {
      assert.equal(route.kind, "exact", "dsh's /api fence is a prefix; an exact route must bring its own gate");
      if (routes.has(route.path)) throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`);
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
  };
  return server;
}

const request = (overrides = {}) => ({
  method: "POST",
  headers: { host: "127.0.0.1:3080", "content-type": "application/json" },
  socket: { remoteAddress: "127.0.0.1" },
  async *[Symbol.asyncIterator]() {
    if (overrides.body) yield Buffer.from(overrides.body);
  },
  ...overrides,
});

const response = () => {
  const res = { headers: {}, status: 0, body: "", setHeader(k, v) { this.headers[k] = v }, writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers) }, end(body) { this.body = body ?? "" } };
  return res;
};

test("the bridge routes forward tools/call to the runtime and gate who may call them", async () => {
  const { registerRoutes, PANEL_ROUTE, CALL_ROUTE } = await import(new URL("../plugins/dsh-netchat/lib/index.js", import.meta.url));
  const calls = [];
  const runtime = {
    async call(name, args, meta) {
      calls.push([name, args, meta]);
      return { content: [{ type: "text", text: "ok" }], structuredContent: { echo: args, meta } };
    },
  };
  const server = fakeServer(runtime);
  registerRoutes(server, runtime);
  assert.deepEqual([...server.routes.keys()].sort(), [CALL_ROUTE, PANEL_ROUTE].sort());

  const ok = response();
  await server.routes.get(CALL_ROUTE).handler(request({ body: JSON.stringify({ name: "net_chat_status", arguments: { a: 1 } }) }), ok);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.connection, "close", "one connection per call: a long poll holds the socket for up to 25 s");
  assert.deepEqual(JSON.parse(ok.body).structuredContent.echo, { a: 1 });
  assert.deepEqual(calls[0].slice(0, 2), ["net_chat_status", { a: 1 }]);

  const panel = response();
  await server.routes.get(PANEL_ROUTE).handler(request({ method: "GET" }), panel);
  assert.equal(panel.status, 200);
  assert.match(panel.headers["content-type"], /text\/html/);
  assert.ok(panel.body.includes('<script type="module">'), "the panel page is served whole");

  // A refused op comes back as the MCP error result, not as an HTTP error the bridge cannot read.
  const failing = { async call() { throw Object.assign(new Error("nope"), { code: "not_granted" }) } };
  const failingServer = fakeServer(failing);
  registerRoutes(failingServer, failing);
  const refused = response();
  await failingServer.routes.get(CALL_ROUTE).handler(request({ body: JSON.stringify({ name: "net_chat_send_task", arguments: {} }) }), refused);
  assert.equal(refused.status, 200);
  assert.equal(JSON.parse(refused.body).isError, true);
  assert.equal(JSON.parse(refused.body).structuredContent.error.code, "not_granted");
});

test("the call route refuses what dsh's own /api fence would have refused", async () => {
  const { registerRoutes, CALL_ROUTE } = await import(new URL("../plugins/dsh-netchat/lib/index.js", import.meta.url));
  const server = fakeServer({ async call() { throw new Error("must not be reached") } });
  registerRoutes(server, { call: async () => ({ content: [] }) });
  const route = server.routes.get(CALL_ROUTE);

  const cases = [
    [request({ socket: { remoteAddress: "10.0.0.5" } }), 403, "a non-loopback peer"],
    [request({ headers: { host: "evil.example:3080", "content-type": "application/json" } }), 403, "a Host that is not loopback (DNS rebinding)"],
    [request({ headers: { host: "127.0.0.1:3080", "content-type": "application/json", "sec-fetch-site": "cross-site" } }), 403, "a cross-site request"],
    [request({ method: "GET" }), 405, "a method other than POST"],
    [request({ headers: { host: "127.0.0.1:3080", "content-type": "text/plain" } }), 415, "a body that is not JSON"],
    [request({ body: "{not json" }), 413, "a body that does not parse"],
    [request({ body: JSON.stringify({ arguments: {} }) }), 400, "a call without a tool name"],
  ];
  for (const [req, status, why] of cases) {
    const res = response();
    await route.handler(req, res);
    assert.equal(res.status, status, why);
  }

  // The body limit is the service's own (8 MiB): a call that carries an image the panel is
  // sending (base64, see net_chat_upload_attachment) goes through both, and must not be cut
  // off here first.
  const seen = [];
  registerRoutes(server, { call: async (name, args) => (seen.push([name, args]), { content: [] }) });
  const big = { name: "net_chat_upload_attachment", arguments: { dataBase64: "A".repeat(2 * 1024 * 1024) } };
  const ok = response();
  await server.routes.get(CALL_ROUTE).handler(request({ body: JSON.stringify(big) }), ok);
  assert.equal(ok.status, 200, "a 2 MiB call passes the bridge");
  assert.deepEqual(seen[0], ["net_chat_upload_attachment", big.arguments], "and reaches the runtime whole");
  const tooBig = response();
  await server.routes.get(CALL_ROUTE).handler(request({ body: JSON.stringify({ name: "x", arguments: { dataBase64: "A".repeat(9 * 1024 * 1024) } }) }), tooBig);
  assert.equal(tooBig.status, 413, "a body past the limit is refused");
});

test("apply() runs to the end under dsh: nothing it touches is left undefined", async (t) => {
  // The loader reported "ReferenceError: join is not defined" on a release whose entry had lost
  // an import. Parsing is not enough to catch that: the name was used inside a function. So the
  // plugin is activated here, against the smallest ctx dsh hands a plugin, with the suite's ports
  // and a private records directory.
  requireTestMode();
  const dir = mkdtempSync(join(tmpdir(), "netchat-test-dsh-apply-"));
  const previous = process.env.NETCHAT_DATA_DIR;
  process.env.NETCHAT_DATA_DIR = dir;
  t.after(async () => {
    for (const dispose of disposals.splice(0).reverse()) await dispose();
    if (previous === undefined) delete process.env.NETCHAT_DATA_DIR;
    else process.env.NETCHAT_DATA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const disposals = [];
  const { apply, CALL_ROUTE, PANEL_ROUTE } = await import(new URL("../plugins/dsh-netchat/lib/index.js", import.meta.url));
  const registered = [];
  const mcpManager = { register: (...args) => { registered.push(args); return () => {}; } };
  const server = fakeServer(null);
  const ctx = {
    logger: { info() {}, warn() {}, error: (message) => console.error(message) },
    webServer: server,
    get: (name) => (name === "mcpManager" ? mcpManager : undefined),
    effect: (setup) => { disposals.push(setup()); return () => {}; },
    inject: (needs, callback) => callback({ effect: (setup) => { disposals.push(setup()); return () => {}; }, mcpManager }),
  };
  await apply(ctx);
  assert.ok(server.routes.has(CALL_ROUTE), "the routes were registered, which is the last step before the mcp server");
  assert.equal(registered.length, 1, "the stdio MCP server was registered under the plugin's lifecycle");
  assert.equal(registered[0][1].env.NETCHAT_DATA_DIR, undefined, "the server finds the records by itself; only the port shift travels");
  assert.equal(registered[0][1].env.ZCODE_PLUGIN_DATA, undefined);
  // The bridge answers a status call through the runtime apply() created.
  const res = response();
  await server.routes.get(CALL_ROUTE).handler(request({ body: JSON.stringify({ name: "net_chat_status", arguments: {} }) }), res);
  assert.equal(res.status, 200);
  assert.ok(!JSON.parse(res.body).isError, `status call failed: ${res.body.slice(0, 200)}`);

  // What dsh does on a reload: dispose the plugin, then apply it again on the same web server.
  // The routes must have gone with the first instance, or the second one collides.
  for (const dispose of disposals.splice(0)) await dispose();
  assert.equal(server.routes.size, 0, "disposing the plugin takes its routes down");
  await apply(ctx);
  assert.ok(server.routes.has(CALL_ROUTE), "the reloaded plugin registered them again without a collision");

  // The case the upgrade hit: a dsh that was running while the plugin was upgraded from a
  // version that never took its routes down. The old routes are still in the table, and the
  // new instance must take them over rather than fail to start.
  for (const dispose of disposals.splice(0)) await dispose();
  const stale = new Map();
  for (const path of [PANEL_ROUTE, CALL_ROUTE]) stale.set(path, { kind: "exact", path, handler: () => {} });
  const upgradedServer = fakeServer(null);
  upgradedServer.routes.set(PANEL_ROUTE, stale.get(PANEL_ROUTE));
  upgradedServer.routes.set(CALL_ROUTE, stale.get(CALL_ROUTE));
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => warnings.push(String(message));
  try {
    await apply({ ...ctx, webServer: upgradedServer });
  } finally {
    console.warn = originalWarn;
  }
  assert.deepEqual(warnings, [], "nothing to warn about: the stale routes were this plugin's own");
  assert.notEqual(upgradedServer.routes.get(CALL_ROUTE), stale.get(CALL_ROUTE), "the stale route was replaced by the new one");
  const upgraded = response();
  await upgradedServer.routes.get(CALL_ROUTE).handler(request({ body: JSON.stringify({ name: "net_chat_status", arguments: {} }) }), upgraded);
  assert.ok(!JSON.parse(upgraded.body).isError, "and it is the new instance that answers");

  // A host whose route table is not reachable: the taken route is skipped with a warning, and
  // the rest of the plugin (the other route, the tools, the service) still comes up.
  for (const dispose of disposals.splice(0)) await dispose();
  const opaqueServer = fakeServer(null);
  opaqueServer.exact = undefined;
  opaqueServer.routes.set(PANEL_ROUTE, { kind: "exact", path: PANEL_ROUTE, handler: () => {} });
  console.warn = (message) => warnings.push(String(message));
  try {
    await apply({ ...ctx, webServer: opaqueServer });
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warnings.length, 1, "the route that could not be replaced is reported");
  assert.match(warnings[0], /cannot be replaced/);
  assert.ok(opaqueServer.routes.has(CALL_ROUTE), "the route that was free is mounted all the same");
});

/** The smallest ctx again, with a switch on `effect`: the call numbered `failAtEffect` throws, as the
 *  host does when a registration is refused. Everything registered before that is kept, as cordis
 *  keeps the effects of a plugin whose apply() fails and disposes them in reverse order. */
function ctxThatFailsAt(failAtEffect) {
  const disposals = [];
  const routes = new Map();
  const server = {
    routes,
    exact: routes,
    register(route) {
      if (routes.has(route.path)) throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`);
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
  };
  let effects = 0;
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    webServer: server,
    get: () => undefined,
    effect: (setup) => {
      if (++effects === failAtEffect) throw new Error("effect refused by the host");
      disposals.push(setup());
      return () => {};
    },
    inject: (_needs, callback) => callback({ effect: (setup) => { disposals.push(setup()); return () => {}; } }),
  };
  return { ctx, disposals, routes };
}

/** Whether the suite's UDP port can be bound right now: it cannot while a service holds it. */
async function udpPortIsFree() {
  const dgram = await import("node:dgram");
  const C = await import("../plugins/zcode-net-chat/core/consts.mjs");
  return new Promise((resolve) => {
    const socket = dgram.createSocket({ type: "udp4", reuseAddr: false });
    socket.once("error", () => resolve(false));
    socket.bind(C.UDP_PORT, () => socket.close(() => resolve(true)));
  });
}

test("a runtime of another version is refused by name, before anything starts", async () => {
  // On a running Desktop the hot upgrade re-evaluated the new entry against the core of the old
  // one, and apply() died on `runtime.expose is not a function` — after the old core's ensure()
  // had already started the service. What the user saw was a TypeError and a plugin that showed
  // as failed while its service kept the ports.
  const { activate } = await import(new URL("../plugins/dsh-netchat/lib/index.js", import.meta.url));
  const started = [];
  const old = { call: async () => ({}), ensure: async () => { started.push("ensure"); return true; }, stop: async () => { started.push("stop"); } };
  const { ctx } = ctxThatFailsAt(Infinity);
  await assert.rejects(activate(ctx, old), (error) => {
    assert.match(error.message, /gives no expose/);
    assert.match(error.message, /quit DeepSeek Harness completely and start it again/);
    return true;
  }, "the missing function is named, with what to do about it");
  assert.deepEqual(started, [], "nothing was started, so nothing is left to clean up");
});

// The timeout matters: under the order this test is about, the orphaned service kept the event loop
// alive and the test runner never returned — the suite hung instead of failing.
test("when a step of activation fails after the service started, the service is taken down", { timeout: 30000 }, async (t) => {
  // 0.2.17 -> 0.3.9: apply() registered its cleanup after ensure(). The step in between threw, the
  // cleanup was never registered, and the service stayed up inside the dsh process — holding the LAN
  // ports, announcing the old version, beyond the reach of "disable" and of a takeover (409) — until
  // the user quit DeepSeek Harness altogether.
  requireTestMode();
  const dir = mkdtempSync(join(tmpdir(), "netchat-test-dsh-orphan-"));
  const previous = process.env.NETCHAT_DATA_DIR;
  process.env.NETCHAT_DATA_DIR = dir;
  const C = await import("../plugins/zcode-net-chat/core/consts.mjs");
  const { removeRendezvous } = await import("../plugins/zcode-net-chat/core/client.mjs");
  const runtimes = [];
  t.after(async () => {
    // Whatever the test found, leave no service behind for the tests that follow.
    for (const runtime of runtimes) await runtime.stop().catch(() => {});
    removeRendezvous();
    if (previous === undefined) delete process.env.NETCHAT_DATA_DIR;
    else process.env.NETCHAT_DATA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const { createRuntime } = await import(new URL("../plugins/dsh-netchat/lib/runtime.mjs", import.meta.url));
  const { activate } = await import(new URL("../plugins/dsh-netchat/lib/index.js", import.meta.url));
  const { createHost } = await import(new URL("../plugins/dsh-netchat/lib/host.mjs", import.meta.url));
  const { FileLogger } = await import(new URL("../plugins/dsh-netchat/shared/core/util.mjs", import.meta.url));
  assert.ok(await udpPortIsFree(), "the UDP port is free before the test takes it");

  // A real runtime: the service really starts. The host refuses the second effect, which is the
  // one that mounts the routes — the first step after the service was told to start.
  const logger = new FileLogger(join(dir, "netchat.log"));
  const runtime = await createRuntime({ role: "extension", dataDir: dir, logger, host: createHost({ get: () => undefined }) });
  runtimes.push(runtime);
  const { ctx, disposals, routes } = ctxThatFailsAt(2);
  await assert.rejects(activate(ctx, runtime), /effect refused by the host/);
  assert.equal(routes.size, 0, "no route was mounted by the failed activation");
  assert.equal(disposals.length, 1, "the service's cleanup was registered first, before anything started");

  // The port is released without the host having disposed anything: `disposals` is still pending.
  assert.ok(await udpPortIsFree(), "the service did not survive the failed activation");
  assert.equal(runtime.mode, "none", "and the runtime knows it owns nothing");
  for (const dispose of disposals.splice(0)) await dispose?.();

  // The same once the host does dispose: nothing double-stops, and the port stays free.
  const again = await createRuntime({ role: "extension", dataDir: dir, logger, host: createHost({ get: () => undefined }) });
  runtimes.push(again);
  const second = ctxThatFailsAt(2);
  await assert.rejects(activate(second.ctx, again), /effect refused by the host/);
  for (const dispose of second.disposals.splice(0).reverse()) await dispose?.();
  await again.stop();
  assert.ok(await udpPortIsFree(), "the port is free after the host's own disposal too");
  assert.equal(C.TEST_MODE, true);
});
