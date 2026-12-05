// NetChat for DeepSeek Harness, browser half.
//
// Written in the module-loader form dsh's client bundles use (the same shape as
// the official `decoration` template): no bundler, `require` only reaches the
// shared module table (React). It contributes three things to the window:
//
//   1. The **局域网 Agent / LAN Agents** panel in the left Sidebar, as it has
//      always been: a main panel holding the panel's iframe and nothing else.
//   2. One page type to the right Sidebar, in two stages as every
//      tab type does: the **未完成任务 / Open tasks** entry in that Sidebar's
//      guide, and the page it opens — the list of open tasks above the same
//      panel's iframe, the page's title carrying the count. A click on a row
//      opens the task's session and has the panel below show the task.
//   3. One section in the Session panel (dsh 0.2.3), the fold-out panel the
//      Session header's toggle opens: the open tasks as panel rows, this
//      machine's unfinished work and the tasks the other side has not finished
//      yet marked by dots of two colours. A dot on the toggle says so while the
//      panel is closed. A click opens the task's session, then the left
//      Sidebar's panel — the whole main column, not a strip of it — with the
//      task, since the panel fills the window where a Sidebar page only takes
//      a share.
//
// The two panels hold the same iframe: a sandboxed frame running the shared
// `ui/panel.html`, with this module acting as the MCP Apps host the panel
// already speaks to (JSON-RPC over postMessage). `tools/call` is forwarded to
// the host half's `/__netchat/call` route, so the panel runs unmodified.
//
// The Desktop build loads its page from `file://` and bridges `fetch` over IPC,
// where an `http://127.0.0.1` iframe src may not resolve. The panel therefore
// starts with a `src` and, if the panel never says hello, retries once with the
// page inline as `srcDoc`, which needs no origin at all.
window.__ModuleLoader__.load({
  id: 'dsh-netchat',
  factory(require) {
    const React = require('react');
    const { useEffect, useRef, useState, useCallback, useMemo } = React;
    const h = React.createElement;

    /** The left Sidebar's main panel: the key it is registered under, and its id in the Sidebar's list. */
    const PANEL_ID = 'netchat';
    /** Where the panel sits in the left Sidebar's list. */
    const PANEL_ORDER = 5;
    /** The tab type's id: the registry key, and the key its body and title are registered under. */
    const TAB_TYPE_ID = 'dsh-netchat';
    /** The kind `openTab` names; one page per pane. */
    const TAB_KIND = 'netchat';
    /**
     * The name the task to show is passed to the right Sidebar's page under: `openTab(kind, { params })`
     * hands `params` to the page as its navigation, which it reads when the panel has said hello.
     */
    const TASK_PARAM = 'taskId';
    /** Where the card sits in the guide: after the terminal (20). */
    const GUIDE_ORDER = 30;
    const GUIDE_ENTRY_ID = 'tasks';
    const HELLO_TIMEOUT_MS = 4000;
    /** What the host half calls this host; it goes with a call's meta, as the MCP server sends it. */
    const HOST_LABEL = 'dsh';
    const LABELS = { zh: '局域网 Agent', en: 'LAN Agents' };
    const TASKS_LABEL = { zh: '未完成任务', en: 'Open tasks' };
    const TASKS_DESCRIPTION = { zh: '局域网任务：收到的和发出去的，点一行跳到对应会话', en: 'LAN tasks, received and sent; a row opens its session' };
    /** The section's id in the Session panel, and where it sits: after subagents (200), before background jobs (300). */
    const SECTION_ID = 'netchat';
    const SECTION_ORDER = 250;
    /** The toggle's dot: its id in the Session panel, and where it stacks: below change requests' attention mark (100). */
    const INDICATOR_ID = 'netchat.open';
    const INDICATOR_ORDER = 90;
    const log = (...args) => console.info('[netchat]', ...args);

    function language(locale) {
      const value = String(locale ?? '');
      return /^zh\b/i.test(value) ? 'zh' : value ? 'en' : (/^zh/i.test(navigator.language) ? 'zh' : 'en');
    }

    const text = (table, locale) => table[locale] ?? table.zh;

    /** The left Sidebar's icon for the panel; the Sidebar owns the button and the label around it. */
    function PanelIcon({ size }) {
      return h('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M8 9h8M8 13h5' }),
        h('path', { d: 'M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v9a1.5 1.5 0 0 1-1.5 1.5H9l-4 4v-4H5.5A1.5 1.5 0 0 1 4 14.5z' }));
    }

    // ---- open tasks ----------------------------------------------------------------------------------
    //
    // The page title, the task board and the Session panel's section and dot all read one
    // module-level store, so the tasks are fetched once however many places show them. It polls the host half's read-only
    // `net_chat_open_tasks` op and follows `net_chat_poll` for changes in between; the
    // first subscriber starts it and the last one gone stops it.

    const POLL_INTERVAL_MS = 30_000;
    const BADGE_MAX = 99;

    const taskStore = {
      listeners: new Set(),
      tasks: [],
      loaded: false,
      origin: null,
      timer: null,
      polling: false,
      getSnapshot: () => taskStore.tasks,
      subscribe(listener) {
        taskStore.listeners.add(listener);
        if (!taskStore.origin) return () => taskStore.listeners.delete(listener);
        taskStore.start();
        return () => {
          taskStore.listeners.delete(listener);
          if (taskStore.listeners.size === 0) taskStore.stop();
        };
      },
      start() {
        if (taskStore.timer !== null) return;
        taskStore.refresh();
        taskStore.timer = setInterval(() => taskStore.refresh(), POLL_INTERVAL_MS);
        // A long poll alongside: it returns as soon as anything changes, so the badge is
        // usually right within a moment rather than waiting for the interval.
        taskStore.follow();
      },
      stop() {
        if (taskStore.timer !== null) clearInterval(taskStore.timer);
        taskStore.timer = null;
      },
      emit() {
        for (const listener of taskStore.listeners) listener();
      },
      async call(name, args = {}) {
        const response = await fetch(`${taskStore.origin}/__netchat/call`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name, arguments: args }),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
      },
      async refresh() {
        if (!taskStore.origin) return;
        try {
          const result = await taskStore.call('net_chat_open_tasks');
          const tasks = Array.isArray(result?.structuredContent?.tasks) ? result.structuredContent.tasks : [];
          taskStore.set(tasks);
        } catch (error) {
          log('open tasks failed', error);
        }
      },
      /**
       * One long poll at a time. Each call waits for an event newer than the last one
       * seen (or the 20 s timeout), then the list is read again and the next call
       * follows, so the badge is right within a moment of any change and reads the
       * list three times a minute at most while nothing happens.
       */
      async follow() {
        if (!taskStore.origin) return;
        if (taskStore.polling) return;
        taskStore.polling = true;
        let since = 0;
        try {
          while (taskStore.timer !== null) {
            try {
              const result = await taskStore.call('net_chat_poll', { since });
              if (result?.isError) break;
              // The cursor is kept so the next call waits instead of returning the
              // whole log again at once; the list is re-read on every return, since
              // a timeout may hide a change that landed just before it.
              const seq = result?.structuredContent?.seq;
              if (Number.isInteger(seq) && seq >= since) since = seq;
              await taskStore.refresh();
            } catch (error) {
              log('poll failed', error);
              break;
            }
          }
        } finally {
          taskStore.polling = false;
        }
      },
      set(tasks) {
        taskStore.tasks = tasks;
        taskStore.loaded = true;
        taskStore.emit();
      },
      attach(origin) {
        taskStore.origin = origin;
      },
    };

    /**
     * The task the left Sidebar's panel was last asked to show, and the pages of it that are
     * up. The panel is no session's, so the layout's `selectPanel` carries no navigation to
     * hand it a task, as the right Sidebar's open does; the task is left here instead. A page
     * that is up shows the ask at once. One that is not — the same click brings the panel to
     * the front — shows it once the frame in it has said hello: a message posted before then
     * is lost, the panel listening only from its hello on, and it starts blank each time it
     * loads, so the last ask is what it is shown then.
     */
    const panelTask = { id: null, listeners: new Set() };

    /** Asks the left Sidebar's panel to show `taskId`: now where it is up, else when it comes up. */
    function requestPanelTask(taskId) {
      if (typeof taskId !== 'string' || !taskId) return;
      panelTask.id = taskId;
      for (const listener of panelTask.listeners) listener(taskId);
    }

    /** The open tasks, fetched while anything shows them. Returns `[tasks, loaded]`. */
    function useOpenTasks() {
      const tasks = React.useSyncExternalStore(taskStore.subscribe, taskStore.getSnapshot, taskStore.getSnapshot);
      return [tasks, taskStore.loaded];
    }

    /**
     * The page's title as its chip (and a floating panel's header) shows it: the name and,
     * while anything is open, the count. A type with a live title registers here and reads its
     * own store; the chip re-renders when the store changes.
     */
    function TaskTitle({ locale }) {
      const [tasks] = useOpenTasks();
      if (tasks.length === 0) return text(LABELS, locale);
      const count = tasks.length > BADGE_MAX ? `${BADGE_MAX}+` : String(tasks.length);
      return `${text(TASKS_LABEL, locale)} (${count})`;
    }

    const ROW_STYLE = { display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', border: 0, borderRadius: 6, background: 'transparent', textAlign: 'left', cursor: 'pointer', width: '100%', color: 'inherit', font: 'inherit' };
    const ROW_TITLE_STYLE = { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };

    // The Session panel sizes and places the toggle's dot itself (a 6px disc at the button's top right
    // corner); a dot only names its colour, by what the task waits on: this machine's work, or the
    // other side's. The row's dot is the same colour in a 16px box the panel gives the icon.
    const DOT_COLORS = { in: 'var(--dsw-alias-state-business-primary)', out: 'var(--dsw-alias-state-warn-primary)' };
    const DOT_STYLE = { width: 6, height: 6, borderRadius: '50%' };
    /** Readable by assistive technology only; the visible row carries the same words in its text. */
    const HIDDEN_TEXT_STYLE = { position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' };
    const DOT_LABELS = {
      in: { zh: '本机未完成', en: 'open here' },
      out: { zh: '对方未执行', en: 'sent, not done' },
    };
    /** The toggle's dot, named for assistive technology by what is open and how many. */
    const INDICATOR_TEXT = {
      in: (count, locale) => (locale === 'zh' ? `有 ${count} 个任务本机还没做完` : `${count} tasks open on this machine`),
      out: (count, locale) => (locale === 'zh' ? `有 ${count} 个任务对方还没做完` : `${count} tasks the other side has not finished`),
    };

    /**
     * Re-render when the host's session status table changes, so a task's running mark follows
     * the session. The table is read through the store, which `apply` binds to the service.
     */
    function useSessionStatus() {
      const status = taskStore.sessionStatus;
      const subscribe = useCallback((listener) => (status?.subscribe ? status.subscribe(listener) : () => {}), [status]);
      const getSnapshot = useCallback(() => status?.getSnapshot?.() ?? null, [status]);
      return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    }

    /**
     * What both task lists say of one open task. `peer`: who it is from or to; `state`: the
     * words for its state; `canJump`: its session lives on this host, so a click can open it.
     */
    function taskRowModel(entry, status, locale) {
      const lang = locale === 'zh' ? 'zh' : 'en';
      const state = entry.questions > 0
        ? STATE_LABELS[lang].waiting
        : sessionRunning(status, entry.sessionId)
          ? STATE_LABELS[lang].running
          : STATE_LABELS[lang][entry.state] ?? entry.state;
      return {
        peer: modelPeer(entry, locale),
        state,
        // The session opens only when it lives on this host: an inbox task's session was
        // started here; a sent task's is the one it was sent from. Both are this host's.
        canJump: typeof entry.sessionId === 'string' && !!entry.sessionId,
      };
    }

    /** Who the task is from or to, in the reader's language. */
    function modelPeer(entry, locale) {
      return entry.direction === 'in'
        ? (locale === 'zh' ? `来自 ${entry.peer}` : `from ${entry.peer}`)
        : (locale === 'zh' ? `发给 ${entry.peer}` : `to ${entry.peer}`);
    }

    /**
     * What a row's tooltip says. A task with a session here also jumps to it; one without is
     * shown in the panel alone. The two lists name where the task is shown differently: the
     * board is above its own frame, a section's row opens the left Sidebar's panel, which
     * fills the main column.
     */
    const BOARD_HINTS = {
      jump: { zh: '打开会话，并在面板里显示这个任务', en: 'Open the session and show the task in the panel' },
      local: { zh: '在面板里显示这个任务', en: 'Show the task in the panel' },
    };
    const SECTION_HINTS = {
      jump: { zh: '打开会话，并在“局域网 Agent”面板里显示这个任务', en: 'Open the session and show the task in the LAN Agents panel' },
      local: { zh: '在“局域网 Agent”面板里显示这个任务', en: 'Show the task in the LAN Agents panel' },
    };

    /**
     * The open tasks above the page's iframe: this machine's unfinished work and the tasks
     * sent from here that the other side has not finished. A click does two things: it opens
     * the task's session in the main column, and it has the panel below show the task — the
     * conversation that holds it, with the task's drawer open. A row whose task has no session
     * on this host still opens the task in the panel, so every row is a button.
     */
    function TaskBoard({ locale, openSession, showTask }) {
      const [tasks, loaded] = useOpenTasks();
      const status = useSessionStatus();
      const zh = locale === 'zh';
      const rows = tasks.map((entry) => {
        const { peer, state, canJump } = taskRowModel(entry, status, locale);
        const pick = () => {
          if (canJump) openSession(entry.sessionId);
          showTask(entry.id);
        };
        const content = [
          h('span', { key: 'title', style: ROW_TITLE_STYLE, title: entry.title }, entry.title),
          h('span', { key: 'peer', style: { flex: 'none', opacity: 0.7 } }, `${peer} · ${state}`),
        ];
        return h(
          'button',
          {
            key: entry.id,
            type: 'button',
            style: canJump ? ROW_STYLE : { ...ROW_STYLE, cursor: 'default' },
            title: text(canJump ? BOARD_HINTS.jump : BOARD_HINTS.local, locale),
            onClick: pick,
          },
          content,
        );
      });
      return h('section', { style: { flex: 'none', maxHeight: '40%', overflowY: 'auto', borderBottom: '1px solid var(--dsw-alias-border, rgba(127,127,127,0.3))' } },
        h('div', { style: { padding: '8px 10px 4px', fontSize: 11, opacity: 0.6, letterSpacing: 0.2 } }, text(TASKS_LABEL, locale)),
        rows.length > 0
          ? rows
          : h('div', { style: { padding: '4px 10px 10px', fontSize: 12, opacity: 0.5 } }, loaded ? (zh ? '没有未完成的任务' : 'Nothing open') : (zh ? '加载中…' : 'Loading…')),
      );
    }

    /** The words for a task's state, by the reader's language. `waiting` and `running` stand before the task's own state. */
    const STATE_LABELS = {
      zh: { waiting: '等你选择', running: '执行中', new: '待处理', accepted: '已接手', starting: '启动中', delivered: '已送达', done: '已完成', declined: '已拒绝', failed: '失败' },
      en: { waiting: 'waiting for you', running: 'running', new: 'new', accepted: 'accepted', starting: 'starting', delivered: 'delivered', done: 'done', declined: 'declined', failed: 'failed' },
    };

    /** `true` while the session `id` is running, from the host's status table; false when unknown. */
    function sessionRunning(status, id) {
      return !!id && !!status && status.get?.(id)?.running === true;
    }

    /**
     * The section in the Session panel: the open tasks as the panel's own rows, this machine's
     * unfinished work first, then the tasks sent from here that the other side has not finished,
     * each keeping its place in the list. A row's dot tells the two apart by colour. A click
     * opens the task's session when it has one on this host, then the left Sidebar's panel —
     * the whole main column — with the task, and in the floating panel, which covers the
     * conversation, closes the panel as well. Nothing is shown — the title with the rest —
     * while nothing is open: the panel hides an empty section.
     */
    function NetchatSection({ locale, openSession, openTask, presentation, dismissOverlay }) {
      const [tasks] = useOpenTasks();
      const status = useSessionStatus();
      if (tasks.length === 0) return null;
      const rows = tasks
        .map((entry) => ({ entry, kind: entry.direction === 'in' ? 'in' : 'out', model: taskRowModel(entry, status, locale) }))
        .sort((a, b) => Number(b.kind === 'in') - Number(a.kind === 'in'))
        .map(({ entry, kind, model }) => {
          const pick = () => {
            if (model.canJump) openSession(entry.sessionId);
            openTask(entry.id);
            if (presentation === 'overlay') dismissOverlay();
          };
          return h('div', { key: entry.id, 'data-session-panel-row': '' },
            h('button', { type: 'button', 'data-row-part': 'body', title: text(model.canJump ? SECTION_HINTS.jump : SECTION_HINTS.local, locale), onClick: pick },
              h('span', { 'data-row-part': 'icon', 'aria-hidden': true },
                h('span', { style: { ...DOT_STYLE, background: DOT_COLORS[kind] } })),
              h('span', { 'data-row-part': 'lines' },
                h('span', { 'data-row-part': 'content', title: entry.title }, `${text(DOT_LABELS[kind], locale)} · ${entry.title}`),
                h('span', { 'data-row-part': 'detail' }, `${model.peer} · ${model.state}`))));
        });
      return h('div', null, rows);
    }

    /**
     * The dot on the Session panel's toggle while the panel is closed and anything is open. The
     * toggle places every dot at one spot, so one stands for all: this machine's work when any
     * waits here, else the other side's. The dot is hidden while the panel is shown, where the
     * rows themselves are in view.
     */
    function NetchatIndicator({ locale, panelShown }) {
      const [tasks] = useOpenTasks();
      if (panelShown) return null;
      const open = { in: 0, out: 0 };
      for (const entry of tasks) {
        if (entry.direction === 'in') open.in += 1;
        else open.out += 1;
      }
      const kind = open.in > 0 ? 'in' : open.out > 0 ? 'out' : null;
      if (kind === null) return null;
      return h('span', { style: { background: DOT_COLORS[kind] } },
        h('span', { style: HIDDEN_TEXT_STYLE }, INDICATOR_TEXT[kind](open[kind], locale)));
    }

    /** No session: what a frame outside every session's column knows about where it is. */
    const NO_SESSION = Object.freeze({ sessionId: null });

    /** The session a frame's column shows, as the stable object `PanelFrame` reads it by. */
    function sessionProp(sessionId) {
      return typeof sessionId === 'string' && sessionId ? { sessionId } : NO_SESSION;
    }

    /**
     * The iframe and its bridge. Exactly one message source is trusted: the
     * iframe's own window. Everything the panel sends is a request or a
     * notification; everything it needs back is the MCP CallToolResult.
     * `session` is the session whose column holds the frame, when there is one.
     * `onLive` runs once the panel has said hello, which is the first moment it
     * listens: a message posted before it is lost, frame windows not queueing.
     */
    function PanelFrame({ origin, locale, openSession, frameRef, session = NO_SESSION, onLive }) {
      const ownRef = useRef(null);
      // The frame's window is handed out to the page (the board posts `netchat/openTask`
      // to it), so the ref may come from the caller.
      const ref = frameRef ?? ownRef;
      const [mode, setMode] = useState('src');
      const [inline, setInline] = useState(null);
      // Kept in a ref: the panel says hello from a message event between renders, and
      // the callback it should reach then is the one of the latest render.
      const onLiveRef = useRef(onLive);
      onLiveRef.current = onLive;

      useEffect(() => {
        const frame = ref.current;
        if (!frame || mode !== 'src') return undefined;
        const controller = new AbortController();
        // Fetched now so the srcDoc retry is immediate if the src never says hello.
        fetch(`${origin}/__netchat/panel`, { signal: controller.signal })
          .then((response) => (response.ok ? response.text() : Promise.reject(new Error(String(response.status)))))
          .then(setInline)
          .catch(() => {});
        const timer = setTimeout(() => setMode((current) => (current === 'src' ? 'srcdoc' : current)), HELLO_TIMEOUT_MS);
        return () => {
          clearTimeout(timer);
          controller.abort();
        };
      }, [origin, mode]);

      const onMessage = useCallback(
        (event) => {
          const frame = ref.current;
          if (!frame || !frame.contentWindow || event.source !== frame.contentWindow) return;
          const message = event.data;
          if (!message || message.jsonrpc !== '2.0') return;
          const reply = (body) => frame.contentWindow.postMessage(body, '*');

          if (message.method !== undefined && message.id !== undefined) {
            // A request from the panel: only two exist.
            if (message.method === 'ui/initialize') {
              setMode('live');
              reply({ jsonrpc: '2.0', id: message.id, result: { hostContext: { locale, host: { name: 'dsh', label: 'DeepSeek Harness' } } } });
              // The reply first: the panel reads its host context from it before it acts on anything else.
              onLiveRef.current?.();
              return;
            }
            if (message.method === 'tools/call') {
              const name = message.params?.name;
              const args = message.params?.arguments ?? {};
              // The session whose column holds this frame goes with every call as the call's
              // meta: a task sent from the panel is then recorded as sent from that session, the
              // way one sent from the chat is, so the lists can jump back to it. The left
              // Sidebar's panel is outside every session's column and sends none.
              const meta = session.sessionId ? { sessionId: session.sessionId, hostLabel: HOST_LABEL } : undefined;
              fetch(`${origin}/__netchat/call`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ name, arguments: args, ...(meta ? { meta } : {}) }),
              })
                .then((response) => response.json())
                .then((result) => {
                  // Opening a session is the one op the host half cannot do: it has no window.
                  if (name === 'net_chat_open_session' && !result?.isError && args?.sessionId) openSession(args.sessionId);
                  reply({ jsonrpc: '2.0', id: message.id, result });
                })
                .catch((error) => reply({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: String(error?.message ?? error) } }));
              return;
            }
            reply({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Unsupported method: ${message.method}` } });
          }
          // Notifications from the panel (`ui/notifications/initialized`) need no answer.
        },
        [origin, locale, openSession, session],
      );

      useEffect(() => {
        window.addEventListener('message', onMessage);
        return () => window.removeEventListener('message', onMessage);
      }, [onMessage]);

      const common = {
        ref,
        title: text(LABELS, locale),
        sandbox: 'allow-scripts',
        'data-netchat-frame': '',
        style: { display: 'block', width: '100%', height: '100%', border: 0, background: 'transparent' },
      };
      if (mode === 'srcdoc') {
        return inline === null
          ? h('div', { style: { padding: 16, opacity: 0.7 } }, locale === 'zh' ? 'NetChat 面板加载中…' : 'Loading NetChat…')
          : h('iframe', { ...common, key: 'srcdoc', srcDoc: inline });
      }
      return h('iframe', { ...common, key: 'src', src: `${origin}/__netchat/panel` });
    }

    /**
     * Opens a session in the main column and brings the conversation back into view.
     * `uiWorkspace.openSession` retains the session and, with the reveal it does,
     * clears the layout's main panel, so the conversation is what the jump lands on.
     */
    function openSessionWith(ctx, sessionId) {
      if (typeof sessionId !== 'string' || !sessionId) return;
      try {
        if (typeof ctx.uiWorkspace?.openSession === 'function') {
          ctx.uiWorkspace.openSession(sessionId);
          ctx.layout?.selectPanel(null);
          return;
        }
      } catch (error) {
        log('open session failed', error);
      }
      try {
        ctx.get('sessions')?.retain?.(sessionId);
      } catch (error) {
        log('open session failed', error);
      }
    }

    function useOpenSession(ctx) {
      return useCallback((sessionId) => openSessionWith(ctx, sessionId), [ctx]);
    }

    /**
     * Opens the left Sidebar's panel with a task: the panel, which fills the main column,
     * is brought to the front with the task for the panel to show when its frame is up. It
     * is the whole window's width where the right Sidebar's page takes a strip, which is
     * what a row of the Session panel's section asks for; the right Sidebar's page stays as
     * it was. A host without the layout's panel choice only gets the task shown, in whatever
     * panel of this plugin is up.
     */
    function openTaskPanel(ctx, taskId) {
      requestPanelTask(taskId);
      if (typeof ctx.layout?.selectPanel !== 'function') {
        log('the layout is absent: the panel cannot be brought to the front', taskId);
        return;
      }
      try {
        ctx.layout.selectPanel(PANEL_ID);
      } catch (error) {
        log('open task panel failed', error);
      }
    }

    /**
     * Sends the panel one `netchat/openTask` notification: show that task with its drawer open.
     *
     * The message is addressed with `'*'` because the frame cannot be addressed any other way:
     * it runs under `sandbox="allow-scripts"` without `allow-same-origin`, which makes its
     * origin opaque, and a `postMessage` whose targetOrigin names an origin never reaches a
     * window with an opaque one — it is dropped without a word. That costs nothing here: the
     * message goes to one window, the frame's, and carries nothing but a task id. The panel
     * for its part only acts on messages whose source is its parent's window.
     */
    function useShowTask() {
      const frameRef = useRef(null);
      const showTask = useCallback((taskId) => {
        const frame = frameRef.current;
        if (!frame?.contentWindow || typeof taskId !== 'string' || !taskId) return;
        frame.contentWindow.postMessage({ jsonrpc: '2.0', method: 'netchat/openTask', params: { taskId } }, '*');
      }, []);
      return [frameRef, showTask];
    }

    /**
     * The left Sidebar's panel: the panel's iframe, and nothing else. The outer box is
     * a full-height block so the iframe fills the panel. The panel is no session's, so a
     * task sent here is recorded without a session, as before.
     *
     * A task asked for from elsewhere (see `requestPanelTask`) is shown here: at once where
     * the page is up when it is asked for, else from the frame's `onLive`. The frame loads
     * with the page, and the panel in it listens only from its hello on, so an ask that
     * comes while it loads is posted into a frame that drops it, and is posted again then.
     */
    function PanelPage({ ctx, locale }) {
      const origin = `${window.location.protocol}//${window.location.host}`;
      const openSession = useOpenSession(ctx);
      const [frameRef, showTask] = useShowTask();
      // An ask while the page is up is shown at once. `showTask` is the same function for the
      // page's life, so it can be the listener itself.
      useEffect(() => {
        panelTask.listeners.add(showTask);
        return () => panelTask.listeners.delete(showTask);
      }, [showTask]);
      // The frame says hello each time it loads: with the page, and again on the srcDoc retry.
      const onLive = useCallback(() => {
        if (panelTask.id) showTask(panelTask.id);
      }, [showTask]);
      return h('div', { style: { height: '100%', minHeight: 0 } }, h(PanelFrame, { origin, locale, openSession, frameRef, onLive }));
    }

    /**
     * The right Sidebar page's body: the task board over the same iframe. The outer box the
     * Sidebar wraps around every tab body is already a full-height flex column, so this one
     * only splits it: the board takes what it needs (capped), the iframe the rest.
     *
     * `hooks.tabInfo` is the hook the seat binds to this tab; what it returns carries the
     * tab's navigation, where the task the page was opened with arrives (`openTab(kind, { params })`).
     * The page keeps the task it has not shown yet and shows it from the frame's `onLive`,
     * since the frame loads with the page and the panel in it listens only from its hello on.
     */
    function TaskPage({ ctx, locale, sessionId, hooks }) {
      const origin = `${window.location.protocol}//${window.location.host}`;
      const openSession = useOpenSession(ctx);
      const [frameRef, showTask] = useShowTask();
      const session = useMemo(() => sessionProp(sessionId), [sessionId]);
      // `navigation.revision` counts the opens and re-opens of this tab, so the same task
      // asked for twice is shown twice; `-1` stands for no open yet.
      const navigation = hooks?.tabInfo?.().tab.navigation;
      const mark = `${navigation?.revision ?? -1}:${navigation?.params?.[TASK_PARAM] ?? ''}`;
      // What the latest render has in store; written between renders too, so it is a ref.
      const seen = useRef(mark);
      const pending = seen.current === mark ? null : (navigation?.params?.[TASK_PARAM] ?? null);
      const onLive = useCallback(() => {
        // Shown once: a re-render that reads the same navigation must not show it again.
        seen.current = mark;
        if (typeof pending === 'string' && pending) showTask(pending);
      }, [mark, pending, showTask]);
      return h('div', { style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' } },
        h(TaskBoard, { locale, openSession, showTask }),
        h('div', { style: { flex: 1, minHeight: 0 } }, h(PanelFrame, { origin, locale, openSession, frameRef, session, onLive })),
      );
    }

    return {
      // `layout` is optional at run time (see useOpenSession), but it is injected so the plugin
      // is applied after the layout exists. `uiSession.sessionStatus` stays out of the list on
      // purpose: see the status wiring in `apply`.
      inject: ['slots', 'sidebarRightTabs', 'uiWorkspace', 'uiSession', 'layout'],
      apply(ctx) {
        const locale = language(ctx.get('locale')?.resolved ?? navigator.language);
        // The board reads running marks from the host's session status table; without the
        // table rows keep the task's own state. dsh 0.2.2 keeps the table as a plain member of
        // the session service. dsh 0.2.3 moves it into a service of its own,
        // `uiSession.sessionStatus`, which a fiber may read only when it injects that name:
        // there the member read would throw, so the table is bound by a fiber of its own. That
        // fiber only stays pending on 0.2.2, where nothing provides the name. The name is kept
        // out of the plugin's own list for the same reason: there it held the whole plugin
        // pending, and the panel had no entry in either Sidebar.
        if (!('uiSession.sessionStatus' in ctx)) {
          const sessionStatus = ctx.uiSession?.sessionStatus;
          if (sessionStatus && typeof sessionStatus.getSnapshot === 'function') {
            taskStore.sessionStatus = sessionStatus;
          }
        }
        ctx.inject(['uiSession.sessionStatus'], (statusCtx) => {
          taskStore.sessionStatus = statusCtx.uiSession.sessionStatus;
          statusCtx.effect(() => () => { taskStore.sessionStatus = undefined; }, 'netchat: session status');
        });
        // The title shows the count from the moment the page opens, so the store knows the
        // host half's origin from the start. On Desktop the page origin is not the web
        // server's, but the route is reached through the same fetch bridge either way.
        taskStore.attach(`${window.location.protocol}//${window.location.host}`);
        // The left Sidebar's panel, as before the right Sidebar's page existed: the panel's
        // iframe under its own entry, kept free of the task board.
        ctx.effect(() => ctx.slots.inject('main', function* () {
          const component = function MainPanel(props) {
            return h(PanelPage, { ctx, locale, ...props });
          };
          yield ctx.slots.register({ name: 'main', key: PANEL_ID }, component);
        }), 'netchat: main panel');
        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: PANEL_ORDER, label: () => text(LABELS, locale) }, PanelIcon),
        ), 'netchat: panel list entry');
        // The right Sidebar's page. The type goes into the registry first, so its guide card
        // is there from the first paint; the body and the title then hang off it under the
        // same id.
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: TAB_TYPE_ID,
          kind: TAB_KIND,
          title: () => text(TASKS_LABEL, locale),
          guide: [{ id: GUIDE_ENTRY_ID, order: GUIDE_ORDER, title: () => text(TASKS_LABEL, locale), description: () => text(TASKS_DESCRIPTION, locale) }],
        }), 'netchat: tab type');
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () =>
          ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_TYPE_ID }, (props) => h(TaskPage, { ctx, locale, ...props })),
        ), 'netchat: tab body');
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () =>
          ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_TYPE_ID }, () => h(TaskTitle, { locale })),
        ), 'netchat: tab title');
        // The Session panel's section and the toggle's dot. The panel draws each section's
        // title and rows' frame; the components fill the rows in, or nothing while no task is
        // open, which the panel takes as a section to hide. A row's click opens the left
        // Sidebar's panel with the task, after the task's session when it has one here.
        ctx.effect(() => ctx.slots.inject('conversation.session.panel.section', () =>
          ctx.slots.register({ name: 'conversation.session.panel.section', id: SECTION_ID, order: SECTION_ORDER, label: () => text(TASKS_LABEL, locale) },
            (props) => h(NetchatSection, { locale, openSession: (sessionId) => openSessionWith(ctx, sessionId), openTask: (taskId) => openTaskPanel(ctx, taskId), ...props })),
        ), 'netchat: session panel section');
        ctx.effect(() => ctx.slots.inject('conversation.session.panel.indicator', () =>
          ctx.slots.register({ name: 'conversation.session.panel.indicator', id: INDICATOR_ID, order: INDICATOR_ORDER },
            (props) => h(NetchatIndicator, { locale, ...props })),
        ), 'netchat: session panel indicator');
        log('browser half applied');
      },
    };
  },
});
