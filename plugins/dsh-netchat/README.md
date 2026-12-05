# NetChat for DeepSeek Harness（dsh-netchat）

把需求转交给局域网内同事的 Agent。装了 NetChat 的每台机器（DeepSeek Harness 或 ZCode）都会把自己广播到局域网；你可以把一项任务发给其中任何一个，对方在他机器上新建会话执行，执行过程中双方在这条任务的线程里对话。

这个包与 ZCode 插件 `zcode-net-chat` 共用同一套核心：协议、局域网服务、面板、MCP server 和技能都是同一份文件，只是外面换了一层宿主适配。

## 安装

需要 DeepSeek Harness 0.2.2-rc.5 到 0.3.0 之前（`package.json` 的 `dsh.engines.dsh`）。

### 从插件市场安装（推荐）

在 dsh 的 **发现**（Discover）页 → **索引来源**（Index sources）→ 添加：

```
https://raw.githubusercontent.com/oyjjforever/zcode-net-chat/main/dsh-market/index.json
```

然后就能在列表里看到 **NetChat 局域网 Agent**，点安装。

从 0.3.19 起，索引把这些版本列为 npm 包（`dsh-netchat@<版本>`），更新由 dsh 的插件管理器负责：在**插件**页打开 NetChat 的页面会查一次有没有新版本，也可以点「重新检查」；有新版本时卡片标「可更新」，页面顶部有「更新到 x.y.z」，点它就换成新版本，有热重载时直接生效，否则提示需要重启，更新失败时会装回原来的版本。0.3.18 及更早的版本在索引里钉的是 Release 提交，dsh 不为它们查更新，见下面的「升级」。索引文件是 `dsh-market/index.json`（dsh 插件市场索引格式 1），由发布脚本生成。

### 手动安装

**从 npm 按包名装**（0.3.19 起）。这样装的和从市场装的是同一份，能在**插件**页里更新：

```bash
dsh plugin --profile web add dsh-netchat@<version>
```

下面两种装法（tgz、Git 地址）仍然可用，但 dsh 不为它们查更新，升级要卸载后重装。

**Web / CLI**：

```bash
dsh plugin --profile web add <path-to>/dsh-netchat-v<version>.tgz
dsh web
```

**桌面版**：桌面版的 profile 由 Electron 应用独占管理，要先**完全退出** DeepSeek Harness，再装：

```bash
dsh plugin --profile desktop add <path-to>/dsh-netchat-v<version>.tgz
```

也可以不下载 tgz，直接从 GitHub 仓库装（`dsh plugin add` 是 pnpm 的转发，任何 pnpm 接受的来源都行）：

```bash
dsh plugin --profile web add "git+https://github.com/oyjjforever/zcode-net-chat.git#<commit SHA>&path:/plugins/dsh-netchat"
```

`<commit SHA>` 是某个 `Release x.y.z` 提交的完整 40 位哈希（见 `dsh-market/index.json`）。

然后重新启动桌面版，左侧栏会多一个“局域网 Agent”入口；主页右侧的侧栏（指南页）里会多一张“未完成任务”卡片；有未完成的任务时，会话头部的面板切换按钮（`Ctrl+Alt+B` 右侧那个）上有一个小圆点，打开它能看到“未完成任务”区块。

### 升级

**0.3.19 及之后的版本**：在**插件**页更新，见上一节。

**从 0.3.18 及更早的版本升上来**：那一次要手动做。旧版本是从 Git 提交装的，dsh 不为它查更新，**插件**页里也没有「更新」按钮；在**插件**页卸载它，再到**发现**页（或用上面的 npm 包名）重新安装一次即可。记录在 `~/.netchat` 里，不在包内，卸载不会动它们。

**从 0.3.10 起可以在运行中升级**：不退出 DeepSeek Harness，直接更新，新版本随 dsh 的热重载生效。

**从 0.3.9 及更早的版本升上来，那一次要先完全退出 DeepSeek Harness**，升级后再启动。原因在旧版本自己身上，新版本管不到：0.3.9 及之前的宿主半用动态 `import()` 加载共享的核心代码，而 dsh 的热重载只沿着静态导入关系替换模块，所以运行中升级时，新的入口文件被重新加载了，旧的核心代码却还留在进程缓存里，插件激活失败（`TypeError: runtime.expose is not a function`）。更麻烦的是旧版本启动服务在前、登记清理在后，激活失败后服务成了孤儿：它占着局域网端口、以旧版本的身份继续广播，禁用插件也停不掉，只能退出整个应用。0.3.10 起核心代码改为静态导入，热重载时连同入口一起替换；清理也改为先于启动登记，激活中途出错会自己把服务停掉。

如果升级后看到 `netchat (dsh-netchat): TypeError: runtime.expose is not a function`，或面板提示端口被占用而插件显示为未运行，就是撞上了上面这种情况：完全退出 DeepSeek Harness（包括托盘里的进程）再启动即可。

**技能**：dsh 只从固定目录发现技能（`~/.dsh/skills`、`<项目>/.dsh/skills`、`~/.agents/skills` 等），不会扫描插件包内部。要让 Agent 在对话里也会用 NetChat，把包里的 `shared/skills/net-chat` 复制或链接到其中一个目录：

```bash
mkdir -p ~/.dsh/skills && cp -r <安装目录>/dsh-netchat/shared/skills/net-chat ~/.dsh/skills/
```

装了技能之后，对 Agent 说“看一下局域网里有哪些 Agent”即可。工具在 dsh 里的名字是 `mcp__net-chat__<tool>`（如 `mcp__net-chat__net_chat_send_task`）。

## 与 ZCode 版的差异

| | ZCode | DeepSeek Harness |
|---|---|---|
| 面板 | 侧栏面板（插件沙箱 iframe） | 左侧栏的“局域网 Agent”面板；同一个 `panel.html`，由一个 React 壳放进沙箱 iframe 运行 |
| 未完成任务页 | 无 | 右侧栏的一个页面，指南页上的卡片“未完成任务”打开：上方是任务板，下方是同一个面板（dsh 0.2.3 起） |
| 会话面板里的“未完成任务” | 无 | 会话头部的面板切换按钮打开的面板（和“环境”并列的一块）：本机未完成的任务和发给同事、对方还没做完的各占一行，行首的圆点分两色——主色是本机未完成，琥珀色是对方未执行；点一行跳到对应会话（任务有本机会话时），然后打开左侧栏的“局域网 Agent”面板——占满整个主区域，不是右侧栏的一小条——面板切到这个任务并打开它的抽屉，浮层模式下点完会话面板自动收起。没有未完成任务时整块隐藏；面板收着时切换按钮上有一个圆点（同样按两色取一，本机有未完成的优先）（dsh 0.2.3 起） |
| 新建会话 / 送进会话 | `sessions.createSession` / `sendToSession` | `sessionController.create` + `prompt` / `prompt({mode:'steer'})` |
| 项目列表 | ZCode 项目 | dsh 工作区（每个工作区一个项目） |
| 默认执行模型（设置里选） | `models.list` 列出；`createSession({ model })` 传入 | `sessionController.modelCatalog()` 列出（按「提供方 · 模型」）；新建会话后 `selectModel({ sessionId, provider, model })`，与界面上下拉框选是同一个调用——宿主会顺带把它记成自己的默认 |
| 把任务放进已有会话（执行弹窗第二个下拉） | `sessions.listSessions({ project })` 列出；`sendToSession` 投递（忙则排队） | `sessionController.list()` 列出、按工作区的 `sessionIds` 归到项目；`prompt({ mode: 'queue' })` 排到下一轮（补充/修正当前任务仍用 `steer`） |
| 收到任务 / 提问 / 回执的通知 | 系统通知（提问优先，受宿主每分钟一条、每天二十条的限额） | 无（dsh 没有通用通知接口）；任务照常进收件箱，面板显示未读 |
| 页面标题上的数字 | 有：未读任务 + 待回答的提问 | “未完成任务”这一页的标题是“未完成任务 (N)”，N 是未完成任务数（dsh 0.2.3 起）。右栏折叠或还没打开这一页时不显示数字；会话面板的切换按钮上是一个圆点，不是数字 |
| 任务板 | 无 | “未完成任务”页的上方：列出本机未完成的任务和发给同事、对方还没做完的。点一行做两件事：跳到该任务的会话，下方面板同时切到这个任务所在的会话并打开它的抽屉（详情、往来消息、回复框）。任务所属会话不在这台机器上的行不跳会话，只在面板里打开（dsh 0.2.3 起） |
| 在面板里发任务 | 发起会话随任务记下 | 右侧栏这一页里的面板属于它所在的会话，在这里发任务，任务记下这个会话：以后从任务板、会话面板点它都能跳回来，详情抽屉里也有“打开会话”。左侧栏的面板不属于任何会话，在那里发的任务不记会话（dsh 0.2.3 起） |
| 任务列表 | 无 | 会话面板的“未完成任务”区块：和任务板同一份任务，按会话面板自己的行样式显示，本机未完成的排在前面；点一行做三件事：跳到对应会话（有本机会话时），打开左侧栏的“局域网 Agent”面板（占满整个主区域），面板打开这条任务的抽屉（详情、往来消息、回复框）。任务没有本机会话的行只打开面板，每一行都能点。想回到会话，点左侧栏里的会话（dsh 0.2.3 起） |
| 抽屉里的“打开会话” | — | 收到的任务（有本机执行会话时）和发出去的任务（有发起会话时）的详情抽屉里都有“打开会话”按钮，用的是同一个 `net_chat_open_session`（dsh 侧由宿主打开会话） |
| 当前会话上下文 | 能附带当前会话 | 面板不附带（dsh 的 MCP 客户端不传会话 id） |
| 技能 | 随插件安装 | 需手动放到 `~/.dsh/skills`（见上） |

## 工作方式

```
浏览器（dsh 页面）                                宿主进程（dsh 插件）
┌──────────────────────────────────┐            ┌──────────────────────────────────┐
│ client/client.js（浏览器半）      │            │ lib/index.js（宿主半）             │
│   · 左侧栏“局域网 Agent”面板        │            │   · createRuntime：持有 LAN 服务    │
│   · 右侧栏页“未完成任务”：任务板    │  tools/call │   · lib/host.mjs：dsh 会话/工作区 →  │
│     （未完成的任务，可跳转）+ 标题  │ ─────────▶ │     core 的宿主契约                 │
│   · 会话面板“未完成任务”区块 +      │            │                                    │
│     切换按钮上的圆点（同一份任务；  │            │                                    │
│     点行打开左侧栏的面板）          │            │                                    │
│   · 三处里两处各 = 一个沙箱 iframe   │            │                                    │
│   · 充当 MCP Apps 宿主（桥）      │ ◀───────── │   · /__netchat/panel、/__netchat/call│
└──────────────────────────────────┘  JSON-RPC  │   · mcpManager 注册 mcp/server.mjs  │
                                                └──────────────────────────────────┘
```

- **面板不用改**：`panel.html` 对宿主的唯一依赖是“向 `window.parent` 发 JSON-RPC 的 `tools/call`”。浏览器半渲染 `<iframe sandbox="allow-scripts">`，应答 `ui/initialize`，把 `tools/call` 转发到宿主半的 HTTP 路由，路由里调同一个 `runtime.call()`。ZCode 侧走的是它自己的 MCP Apps 桥——两边同一个面板、同一套操作。
- **宿主名由宿主告诉面板**：浏览器半在 `ui/initialize` 的 `hostContext.host.label` 里报上自己的名字，面板里提到宿主的文案（“请确认同事的 X 也安装了 NetChat”）据此措辞；ZCode 的宿主不传这个字段，文案仍是 ZCode。
- **桌面版的回退**：桌面版页面从 `file://` 加载，iframe 的 `http://127.0.0.1` 地址可能不通。浏览器半先试 `src`，面板 4 秒内没有打招呼就改用 `srcDoc` 把页面内联进去——这条路不依赖任何地址。
- **服务的唯一持有者**：固定 UDP 端口决定一台机器只有一个持有者。ZCode 和 dsh 同时运行时，先启动的持有服务，另一个通过同一个会合文件借用，所以局域网里只广播一次。

## 安全

- `tools/call` 路由是插件自己注册的 exact 路由，不经过 dsh 的 `/api` 信任栅栏，所以自带一道：只接受回环地址的连接、`Host` 必须是回环、拒绝跨站 `Origin`。没有用户级鉴权——和 dsh 自带的 `dsh-prompt-enhance` 等插件一样，本机任何进程都能调它。
- 其余（HMAC 团队密钥、自动执行的双重授权、信封校验等）与 ZCode 版完全相同，见 `zcode-net-chat/README.md` 的“安全模型”。

## 已知限制

- **桌面版的 Electron 壳未实测**。面板的 `srcDoc` 回退为此准备，只在 web profile（`dsh web`）上端到端验证过。运行中升级（见“升级”）验证的是桌面版自带的同一套运行时和热重载组件（DeepSeek Harness 0.2.2-rc.5 的 dsh、Loader 与 dsh-hmr），通过 `dsh web` 驱动；桌面壳里插件管理器的那条路径没有点过。
- **未完成任务页和会话面板里的区块要 dsh 0.2.3 起**：右侧栏（`sidebarRightTabs`、`sidebar.right.pane.tab` 槽位）、会话面板（`conversation.session.panel.section`、`conversation.session.panel.indicator` 槽位）和 `uiWorkspace.openSession`、`uiSession.sessionStatus` 都是 0.2.3 加的，`dsh.client.inject` 里的 `@deepseek-ai/dsh-client-ui-sidebar-right`、`@deepseek-ai/dsh-client-ui-session-panel` 也只有 0.2.3 才有，所以 0.2.3 之前的 dsh 上这两处都不会出现（左侧栏的面板、MCP 工具和局域网服务不受影响）。右栏布局按会话各自保存：每个会话第一次要到指南页点一次“未完成任务”卡片，之后这个会话会记住这一页。
- 会话面板里一行只放得下标题和“来自谁 · 状态”，详情由点击打开的左侧栏面板显示（会话面板本身不展开）。切换按钮上只有一个圆点的位置，两类任务都有时显示本机未完成的那一色。
- 从会话面板点一行会离开会话视图，换成占满主区域的“局域网 Agent”面板；要回会话，点左侧栏里的会话。右侧栏的“未完成任务”页不受影响，仍是任务板加面板的小条视图，适合边聊边看。
- 只在右侧栏那一页里发的任务记发起会话：左侧栏的面板不属于任何会话，Agent 通过 MCP 工具发任务时 dsh 也不告诉它当前会话，这两处发的任务没有会话可跳，但点它的行照样打开面板里的任务详情。
- dsh 没有通用通知接口，收到任务时没有系统提醒。
- dsh 处于开发者预览，插件接口可能有破坏性变更；`engines.dsh` 把范围限在 `0.2.x`。
- “附带当前会话”在面板里不可用；Agent 通过技能发任务时仍可用 `net_chat_read_session` 读取。

## 目录

```
package.json          dsh 清单：bundle patch、client 声明、engines
cordis.patch.yml      往 profile 里插入 netchat 一行
lib/index.js          宿主半：服务、路由、MCP 注册
lib/host.mjs          dsh 的会话/工作区 API → core 的宿主契约
lib/shared.mjs        共享目录 shared/ 的位置（面板页面、MCP server 的路径）
lib/runtime.mjs       core/client.mjs 的 createRuntime
client/client.js      浏览器半：左侧栏的面板、右侧栏页的类型/标题/任务板、会话面板的区块与圆点、iframe 壳、MCP Apps 桥
shared/               core/ mcp/ ui/ skills/，与 ZCode 插件是同一份文件
```

**`shared/` 与静态导入**：`lib/` 对共享核心的每一处引用都是静态 `import`，指向包内的 `shared/`。这不是风格问题：dsh 的热重载沿静态导入关系找到要替换的模块，核心代码必须在入口的导入图里，升级时才会连同入口一起换掉（见上面的“升级”）。仓库里 `shared/` 不入库，测试和打包前由 `scripts/shared.mjs` 从 `plugins/zcode-net-chat/` 重新生成；打包时会检查 `lib/` 里没有动态导入。
