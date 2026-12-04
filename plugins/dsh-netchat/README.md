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

然后就能在列表里看到 **NetChat 局域网 Agent**，点安装。更新时列表会显示新版本，点更新即可——索引里每个版本都钉到一个具体的 commit，所以更新到的就是那个 Release 的代码。索引文件是 `dsh-market/index.json`（dsh 插件市场索引格式 1），由发布脚本从 git 历史生成。

### 手动安装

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

然后重新启动桌面版，左侧栏会出现“局域网 Agent”面板。

### 升级

**从 0.3.10 起可以在运行中升级**：不退出 DeepSeek Harness，直接在插件管理器里更新，新版本随 dsh 的热重载生效。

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
| 面板 | 侧栏面板（插件沙箱 iframe） | 左侧栏主面板；同一个 `panel.html`，由一个 React 壳放进沙箱 iframe 运行 |
| 新建会话 / 送进会话 | `sessions.createSession` / `sendToSession` | `sessionController.create` + `prompt` / `prompt({mode:'steer'})` |
| 项目列表 | ZCode 项目 | dsh 工作区（每个工作区一个项目） |
| 默认执行模型（设置里选） | `models.list` 列出；`createSession({ model })` 传入 | `sessionController.modelCatalog()` 列出（按「提供方 · 模型」）；新建会话后 `selectModel({ sessionId, provider, model })`，与界面上下拉框选是同一个调用——宿主会顺带把它记成自己的默认 |
| 把任务放进已有会话（执行弹窗第二个下拉） | `sessions.listSessions({ project })` 列出；`sendToSession` 投递（忙则排队） | `sessionController.list()` 列出、按工作区的 `sessionIds` 归到项目；`prompt({ mode: 'queue' })` 排到下一轮（补充/修正当前任务仍用 `steer`） |
| 收到任务 / 提问 / 回执的通知 | 系统通知（提问优先，受宿主每分钟一条、每天二十条的限额） | 无（dsh 没有通用通知接口）；任务照常进收件箱，面板显示未读 |
| 侧栏入口的数字角标 | 有（未读任务 + 待回答的提问） | 无（dsh 的侧栏面板列表不接受角标）；顶栏的未读数与 ZCode 一致 |
| 授权弹窗 | 首次启动申请 | 无需授权；会话能力随宿主提供 |
| 当前会话上下文 | 能附带当前会话 | 面板不附带（dsh 的 MCP 客户端不传会话 id） |
| 技能 | 随插件安装 | 需手动放到 `~/.dsh/skills`（见上） |

## 工作方式

```
浏览器（dsh 页面）                                宿主进程（dsh 插件）
┌──────────────────────────────────┐            ┌──────────────────────────────────┐
│ client/client.js（浏览器半）       │            │ lib/index.js（宿主半）             │
│   · 侧栏“局域网 Agent”入口         │            │   · createRuntime：持有 LAN 服务    │
│   · main 面板 = 沙箱 iframe        │  tools/call │   · lib/host.mjs：dsh 会话/工作区 →  │
│     └─ ui/panel.html 原样运行      │ ─────────▶ │     core 的宿主契约                 │
│   · 充当 MCP Apps 宿主（桥）       │ ◀───────── │   · /__netchat/panel、/__netchat/call│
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
client/client.js      浏览器半：侧栏入口、iframe 壳、MCP Apps 桥
shared/               core/ mcp/ ui/ skills/，与 ZCode 插件是同一份文件
```

**`shared/` 与静态导入**：`lib/` 对共享核心的每一处引用都是静态 `import`，指向包内的 `shared/`。这不是风格问题：dsh 的热重载沿静态导入关系找到要替换的模块，核心代码必须在入口的导入图里，升级时才会连同入口一起换掉（见上面的“升级”）。仓库里 `shared/` 不入库，测试和打包前由 `scripts/shared.mjs` 从 `plugins/zcode-net-chat/` 重新生成；打包时会检查 `lib/` 里没有动态导入。
