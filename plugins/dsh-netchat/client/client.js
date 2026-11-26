// NetChat for DeepSeek Harness, browser half.
//
// Written in the module-loader form dsh's client bundles use (the same shape as
// the official `decoration` template): no bundler, `require` only reaches the
// shared module table (React). It contributes two things:
//
//   1. The **NetChat** entry in the sidebar's panel list.
//   2. The main panel: a sandboxed iframe running the shared `ui/panel.html`,
//      with this module acting as the MCP Apps host the panel already speaks
//      to (JSON-RPC over postMessage). `tools/call` is forwarded to the host
//      half's `/__netchat/call` route, so the panel runs unmodified.
//
// The Desktop build loads its page from `file://` and bridges `fetch` over IPC,
// where an `http://127.0.0.1` iframe src may not resolve. The panel therefore
// starts with a `src` and, if the panel never says hello, retries once with the
// page inline as `srcDoc`, which needs no origin at all.
window.__ModuleLoader__.load({
  id: 'dsh-netchat',
  factory(require) {
    const React = require('react');
    const { useEffect, useRef, useState, useCallback } = React;
    const h = React.createElement;

    const PANEL_ID = 'netchat';
    const HELLO_TIMEOUT_MS = 4000;
    const LABELS = { zh: '局域网 Agent', en: 'LAN Agents' };
    const log = (...args) => console.info('[netchat]', ...args);

    function language(locale) {
      const value = String(locale ?? '');
      return /^zh\b/i.test(value) ? 'zh' : value ? 'en' : (/^zh/i.test(navigator.language) ? 'zh' : 'en');
    }

    /** The sidebar's icon for this panel; the sidebar owns the button and the label around it. */
    function PanelIcon({ size }) {
      return h('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M8 9h8M8 13h5' }),
        h('path', { d: 'M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v9a1.5 1.5 0 0 1-1.5 1.5H9l-4 4v-4H5.5A1.5 1.5 0 0 1 4 14.5z' }));
    }

    /**
     * The iframe and its bridge. Exactly one message source is trusted: the
     * iframe's own window. Everything the panel sends is a request or a
     * notification; everything it needs back is the MCP CallToolResult.
     */
    function PanelFrame({ origin, locale, openSession }) {
      const frameRef = useRef(null);
      const [mode, setMode] = useState('src');
      const [inline, setInline] = useState(null);

      useEffect(() => {
        const frame = frameRef.current;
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
          const frame = frameRef.current;
          if (!frame || !frame.contentWindow || event.source !== frame.contentWindow) return;
          const message = event.data;
          if (!message || message.jsonrpc !== '2.0') return;
          const reply = (body) => frame.contentWindow.postMessage(body, '*');

          if (message.method !== undefined && message.id !== undefined) {
            // A request from the panel: only two exist.
            if (message.method === 'ui/initialize') {
              setMode('live');
              reply({ jsonrpc: '2.0', id: message.id, result: { hostContext: { locale, host: { name: 'dsh', label: 'DeepSeek Harness' } } } });
              return;
            }
            if (message.method === 'tools/call') {
              const name = message.params?.name;
              const args = message.params?.arguments ?? {};
              fetch(`${origin}/__netchat/call`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ name, arguments: args }),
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
        [origin, locale, openSession],
      );

      useEffect(() => {
        window.addEventListener('message', onMessage);
        return () => window.removeEventListener('message', onMessage);
      }, [onMessage]);

      const common = {
        ref: frameRef,
        title: LABELS[locale] ?? LABELS.zh,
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

    /** Opens a session in the main column through the client's session service, when it is there. */
    function useOpenSession(ctx) {
      return useCallback(
        (sessionId) => {
          try {
            const sessions = ctx.get('sessions');
            if (sessions?.retain) {
              sessions.retain(sessionId);
              return;
            }
          } catch (error) {
            log('open session failed', error);
          }
          log('no session service to open', sessionId);
        },
        [ctx],
      );
    }

    function PanelPage({ ctx, locale }) {
      const origin = `${window.location.protocol}//${window.location.host}`;
      const openSession = useOpenSession(ctx);
      // On Desktop the page origin is not the web server's; the host half's route is
      // reached through the same fetch bridge either way, so the page origin is used as is.
      return h('div', { style: { height: '100%', minHeight: 0 } }, h(PanelFrame, { origin, locale, openSession }));
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const locale = language(ctx.get('locale')?.resolved ?? navigator.language);
        ctx.slots.inject('main', function* () {
          const component = function MainPanel(props) {
            return h(PanelPage, { ctx, locale, ...props });
          };
          yield ctx.slots.register({ name: 'main', key: PANEL_ID }, component);
        });
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 5, label: () => LABELS[locale] ?? LABELS.zh }, PanelIcon),
        );
        log('browser half applied');
      },
    };
  },
});
