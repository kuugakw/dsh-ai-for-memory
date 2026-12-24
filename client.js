/**
 *
 * AI for Memory — Web panel.
 *
 * Registers a sidebar entry plus the matching main panel (`sidebar.panellist`
 * id and `main` key share the same id). Data comes from the Host HTTP API at
 * `/ai-for-memory/api/*`; the panel never reads files directly.
 */

window.__ModuleLoader__.load({
  id: 'dsh-ai-for-memory',
  factory(require) {
    const React = require('react');
    if (React === null || typeof React !== 'object' || typeof React.createElement !== 'function') {
      throw new Error('[ai-for-memory] 面板需要 DSH 宿主提供的 React 运行时（React 19）；当前 require(\'react\') 没有返回可用的模块。');
    }
    const h = React.createElement;
    const panelConfirmListeners = new Set();
    let activePanelConfirmListener = null;
    function requestPanelConfirm(message, title, confirmLabel) {
      const text = String(message ?? '');
      const listener = activePanelConfirmListener && panelConfirmListeners.has(activePanelConfirmListener)
        ? activePanelConfirmListener
        : panelConfirmListeners.values().next().value;
      if (!listener) {
        if (typeof globalThis.confirm === 'function') {
          try {
            return Promise.resolve(globalThis.confirm(text));
          } catch {
            return Promise.resolve(false);
          }
        }
        return Promise.resolve(false);
      }
      return new Promise((resolve) => {
        listener.enqueue({
          message: text,
          title: typeof title === 'string' ? title : '',
          confirmLabel: typeof confirmLabel === 'string' ? confirmLabel : '',
          resolve,
        });
      });
    }

    /** Why the lifecycle skipped auto-start for a runnable model, if known. */
    function engineSkipFor(data, id) {
      return (data?.localEngineSkips ?? []).find((row) => row.id === id) || null;
    }

    const API = '/ai-for-memory/api';
    const PANEL_ID = 'ai-for-memory';
    // The DSH page knows which conversation this tab is showing. The Host must
    // not infer it from process-wide activity: another tab may be newer.
    let panelSessionSource = null;
    let lastPanelSessionId = '';
    function currentPanelSessionId() {
      try {
        const key = panelSessionSource?.getSnapshot?.()?.key;
        if (typeof key === 'string' && key !== '') lastPanelSessionId = key;
      } catch {
        // A disposed Client generation may briefly reject the snapshot read.
      }
      return lastPanelSessionId;
    }
    function bindPanelSessionSource(clientCtx) {
      let source = null;
      try {
        const sessionScope = typeof clientCtx?.get === 'function'
          ? clientCtx.get('uiSession')
          : clientCtx?.uiSession;
        source = sessionScope?.adapter?.current ?? null;
        if (!source) {
          // `uiSession` is an internal adapter; the public `sessions` list also
          // records which conversation this tab currently keeps in the main
          // view. Use it as a fallback so the panel still knows its own tab.
          const sessions = typeof clientCtx?.get === 'function'
            ? clientCtx.get('sessions')
            : clientCtx?.sessions;
          const list = sessions?.list;
          if (list && typeof list.getSnapshot === 'function') {
            source = {
              getSnapshot() {
                const state = list.getSnapshot();
                const current = Object.entries(state?.byId ?? {})
                  .find(([, row]) => (row?.retainedBy?.mainView ?? 0) > 0);
                return { key: current?.[0] };
              },
              subscribe(listener) { return list.subscribe(listener); },
            };
          }
        }
      } catch {
        source = null;
      }
      if (!source || typeof source.getSnapshot !== 'function') return;
      panelSessionSource = source;
      currentPanelSessionId();
      if (typeof source.subscribe !== 'function') return;
      const subscribe = () => source.subscribe(() => { currentPanelSessionId(); });
      if (typeof clientCtx.effect === 'function') clientCtx.effect(subscribe);
      else subscribe();
    }
    const lang = (() => {
      const value = typeof navigator !== 'undefined' ? String(navigator.language || '') : '';
      return value.toLowerCase().startsWith('zh') ? 'zh' : 'en';
    })();

    // UI strings live in the package-local chunk client.locales.js, fetched with
    // require.async() so the split also works on hosts whose module system only
    // supports asynchronous chunks (0.2.x). apply() awaits it before registering
    // the slots, so no component renders before t is set.
    let t = null;

    // ---- motion system -----------------------------------------------------
    //
    // The panel renders with inline styles, which cannot declare keyframes, so
    // the shared motion vocabulary lives in one injected stylesheet. Every
    // effect is short (<= 260ms), uses the same easing, and is disabled under
    // `prefers-reduced-motion`.
    const MOTION_STYLE_ID = 'aim-motion-styles';
    const MOTION_CSS = `
@keyframes aim-fade-up { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: translateY(0); } }
@keyframes aim-fade { from { opacity: 0; } to { opacity: 1; } }
@keyframes aim-slide-down { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: translateY(0); } }
@keyframes aim-indicator-in { from { opacity: 0; transform: scaleX(.35); } to { opacity: 1; transform: scaleX(1); } }
@keyframes aim-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .45; } }

.aim-page { animation: none; }
.aim-nav-item { transition: background-color .14s ease, color .14s ease, border-color .14s ease; }
.aim-nav-item:focus,
.aim-nav-item:focus-visible,
.aim-nav-item.focus-visible {
  outline: none !important;
  box-shadow: none !important;
}
.aim-nav-item-on:focus,
.aim-nav-item-on:focus-visible,
.aim-nav-item-on.focus-visible {
  box-shadow: inset 3px 0 0 #4d6bfe !important;
}
.aim-nav-item:hover:not(.aim-nav-item-on) { background: rgba(127,127,127,.08); }
.aim-stat-card { transition: border-color .14s ease, box-shadow .14s ease; }
.aim-stat-card:hover { box-shadow: none; border-color: rgba(77,107,254,.35) !important; }
.aim-shell { min-height: 0; }
@media (max-width: 980px) {
  .aim-settings-shell { grid-template-columns: 1fr !important; }
  .aim-settings-nav { position: sticky !important; top: 0 !important; z-index: 2; display: flex !important; flex-direction: row !important; flex-wrap: wrap; gap: 12px !important; }
  .aim-overview-grid { grid-template-columns: 1fr !important; }
}
@media (max-width: 760px) {
  .aim-shell { flex-direction: column !important; overflow: auto !important; height: auto !important; }
  .aim-sidebar {
    width: auto !important; flex: none !important; flex-direction: row !important;
    flex-wrap: wrap; align-items: center; gap: 8px !important; padding: 10px 12px !important;
    border-right: 0 !important; border-bottom: 1px solid rgba(127,127,127,.22);
  }
  .aim-sidebar .aim-brand { padding: 0 8px 0 0 !important; }
  .aim-sidebar .aim-nav-group { flex-direction: row !important; flex-wrap: wrap; }
  .aim-sidebar .aim-nav-item { width: auto !important; flex: 0 0 auto; }
  .aim-sidebar .aim-nav-group-title { display: none; }
  .aim-sidebar .aim-sidebar-footer { display: none; }
  .aim-app-main { min-height: 0; }
}
.aim-fade-up { animation: aim-fade-up .22s cubic-bezier(.2,.7,.3,1) both; }
.aim-content { animation: aim-fade .24s ease-out both; }
.aim-notice { animation: aim-slide-down .2s cubic-bezier(.2,.7,.3,1) both; }
.aim-indicator { animation: aim-indicator-in .18s cubic-bezier(.2,.7,.3,1) both; transform-origin: left center; }
.aim-pulse { animation: aim-pulse 1.4s ease-in-out infinite; }

.aim-btn { transition: background-color .16s ease, border-color .16s ease, color .16s ease, box-shadow .16s ease, transform .09s ease; }
.aim-btn:hover:not(:disabled) { filter: brightness(1.05); }
.aim-btn:active:not(:disabled) { transform: scale(.97); }
.aim-btn:disabled { opacity: .6; cursor: default; }
.aim-btn:focus,
.aim-btn:focus-visible,
.aim-btn.focus-visible {
  outline: none !important;
  box-shadow: none !important;
}

/* Settings sub-navigation rows already have a clear selected state. Host and
   UA focus rings otherwise leave white rectangles behind after switching
   sections; keep only the selected-row bar and suppress all focus outlines. */
.aim-settings-nav .aim-btn,
.aim-settings-nav .aim-btn:hover,
.aim-settings-nav .aim-btn:focus,
.aim-settings-nav .aim-btn:focus-visible,
.aim-settings-nav .aim-btn.focus-visible,
.aim-settings-nav .aim-btn:active {
  outline: none !important;
  box-shadow: none !important;
}
.aim-settings-nav .aim-btn[aria-current="page"],
.aim-settings-nav .aim-btn[aria-current="page"]:focus,
.aim-settings-nav .aim-btn[aria-current="page"]:focus-visible,
.aim-settings-nav .aim-btn[aria-current="page"].focus-visible {
  box-shadow: inset 3px 0 0 #4d6bfe !important;
}

.aim-tab { transition: color .16s ease, opacity .16s ease, transform .09s ease; }
.aim-tab:hover { opacity: .9; }
.aim-tab:active { transform: translateY(1px); }

.aim-row, .aim-tile { transition: border-color .14s ease, background-color .14s ease; }
.aim-row:hover, .aim-tile:hover { box-shadow: none; border-color: rgba(77,107,254,.35); }

.aim-icon { transition: transform .2s cubic-bezier(.2,.7,.3,1); }
.aim-icon:hover { transform: translateY(-1px) scale(1.06); }

@media (prefers-reduced-motion: reduce) {
  .aim-page, .aim-fade-up, .aim-content, .aim-notice, .aim-indicator, .aim-pulse { animation: none !important; }
  .aim-btn, .aim-tab, .aim-row, .aim-tile, .aim-icon { transition: none !important; }
  .aim-row:hover, .aim-tile:hover, .aim-icon:hover, .aim-btn:active, .aim-tab:active { transform: none; }
}

/* Belt and braces for the layer tabs: whatever a host stylesheet does to
   buttons (focus ring underline, inherited border), the tab row never shows
   more than the one indicator element rendered by the selected tab. */
.aim-switch, .aim-switch:hover, .aim-switch:focus, .aim-switch:focus-visible, .aim-switch:active {
  text-decoration: none !important;
  border-bottom: none !important;
  outline: none !important;
}

/* The selected switch is marked by a dot drawn from aria-checked, so the
   label itself stays plain text that no background can swallow. */
.aim-switch[aria-checked="true"]::before {
  content: '●';
  font-size: 9px;
  margin-right: 4px;
  vertical-align: middle;
}

.aim-tabs, .aim-tabs button,
.aim-tabs button:hover, .aim-tabs button:focus, .aim-tabs button:focus-visible,
.aim-tabs button:active {
  text-decoration: none !important;
  border-bottom: none !important;
  outline: none !important;
}
`;

    /** Inject the shared motion stylesheet once per page. */
    function installMotionStyles() {
      const doc = globalThis.document;
      if (!doc || !doc.head) return () => {};
      if (doc.getElementById(MOTION_STYLE_ID)) return () => {};
      const style = doc.createElement('style');
      style.id = MOTION_STYLE_ID;
      style.textContent = MOTION_CSS;
      doc.head.append(style);
      return () => {
        const installed = doc.getElementById(MOTION_STYLE_ID);
        if (installed) installed.remove();
      };
    }

    // Every panel request stays same-origin. In an ordinary browser the page is
    // the Host's own origin already. In the Desktop shell the page is served
    // from `dsh-app://app`, and the shell forwards each application request to
    // the loopback Host while attaching its private credential; that forward
    // only happens for same-origin URLs. Writing the Host's absolute
    // `http://127.0.0.1:<port>` origin instead produces a cross-site request
    // that the Host's own browser-trust fence refuses (and downloads would be a
    // cross-site navigation), so there is exactly one spelling.
    function apiBase() {
      return '';
    }

    async function callApiAt(url, options) {
      const method = options?.method ?? 'GET';
      const headers = options?.body === undefined ? {} : { 'content-type': 'application/json' };
      const panelSessionId = currentPanelSessionId();
      if (panelSessionId !== '') headers['x-ai-for-memory-session'] = panelSessionId;
      const response = await fetch(url, {
        method,
        headers,
        body: options?.body === undefined ? undefined : JSON.stringify(options.body),
      });
      const text = await response.text();
      let payload;
      try {
        payload = text === '' ? null : JSON.parse(text);
      } catch {
        payload = null;
      }
      if (!response.ok) {
        const message = payload && typeof payload.error === 'string' ? payload.error : `HTTP ${response.status}`;
        throw new Error(message);
      }
      return payload ?? {};
    }

    async function callApi(path, options) {
      return callApiAt(apiBase() + API + path, options);
    }

    const colors = {
      label: 'var(--dsw-alias-label-primary, #1f2329)',
      secondary: 'var(--dsw-alias-label-secondary, #646a73)',
      border: 'var(--dsw-alias-border-l2, #dee0e3)',
      bg: 'var(--dsw-alias-bg-layer-1, #ffffff)',
      bg2: 'var(--dsw-alias-bg-layer-2, #f5f6f7)',
      brand: 'var(--dsw-alias-brand-primary, #4d6bfe)',
      accent: '#4d6bfe',
      error: 'var(--dsw-alias-state-error-primary, #d83931)',
      success: 'var(--dsw-alias-state-success-primary, #2ea121)',
      warn: 'var(--dsw-alias-state-warn-primary, #f59e0b)',
    };

    const styles = {
      shell: {
        display: 'flex', height: '100%', minHeight: 0, width: '100%',
        background: colors.bg2, color: colors.label, overflow: 'hidden',
        border: `1px solid ${colors.border}`, borderRadius: '10px',
      },
      sidebar: {
        width: '224px', flex: '0 0 224px', minHeight: 0, overflowY: 'auto',
        display: 'flex', flexDirection: 'column', gap: '14px',
        padding: '16px 10px 12px', borderRight: `1px solid ${colors.border}`,
        background: colors.bg, boxSizing: 'border-box',
      },
      brand: { display: 'flex', alignItems: 'center', gap: '9px', padding: '0 6px 14px' },
      brandTitle: { fontSize: '14px', fontWeight: 700, margin: 0, lineHeight: 1.25 },
      brandSub: { fontSize: '10.5px', color: colors.secondary, margin: '2px 0 0' },
      navGroup: { display: 'flex', flexDirection: 'column', gap: '3px' },
      navGroupTitle: {
        fontSize: '10.5px', color: colors.secondary, fontWeight: 600,
        letterSpacing: '.04em', padding: '0 10px 4px',
      },
      navItem: {
        display: 'flex', alignItems: 'center', gap: '9px', width: '100%', boxSizing: 'border-box',
        padding: '6px 9px', borderWidth: '1px', borderStyle: 'solid', borderColor: 'transparent',
        borderRadius: '6px',
        background: 'transparent', color: colors.label, font: 'inherit', fontSize: '12.5px',
        textAlign: 'left', cursor: 'pointer',
      },
      navItemOn: {
        background: 'rgba(77,107,254,.10)', borderColor: 'transparent',
        color: colors.accent, fontWeight: 650, boxShadow: 'inset 3px 0 0 #4d6bfe',
      },
      navBadge: {
        marginLeft: 'auto', fontSize: '10.5px', color: colors.secondary,
        fontVariantNumeric: 'tabular-nums',
      },
      sidebarFooter: { marginTop: 'auto', padding: '10px 10px 0', borderTop: `1px solid ${colors.border}` },
      appMain: { flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' },
      topbar: {
        display: 'flex', flexDirection: 'column', gap: '10px', flex: 'none',
        padding: '11px 22px 10px', borderBottom: `1px solid ${colors.border}`,
        background: colors.bg, boxSizing: 'border-box', zIndex: 5,
      },
      topbarTitleRow: { display: 'flex', alignItems: 'flex-start', gap: '12px', flexWrap: 'wrap' },
      topbarTitle: { display: 'flex', flexDirection: 'column', gap: '1px', marginRight: '4px' },
      topbarTitleText: { fontSize: '15px', fontWeight: 700, margin: 0, lineHeight: 1.3 },
      topbarSubText: { fontSize: '11.5px', color: colors.secondary, margin: 0 },
      topbarActions: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      topbarContext: {
        display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
        gap: '8px 10px', alignItems: 'end',
      },
      main: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '18px 22px 32px', boxSizing: 'border-box' },
      page: {
        display: 'flex', flexDirection: 'column', gap: '16px', color: colors.label,
        fontSize: '13px', lineHeight: '1.6', padding: 0,
        maxWidth: '1400px', margin: '0 auto', width: '100%', boxSizing: 'border-box',
        height: 'auto', overflow: 'visible',
      },
      hero: {
        display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap',
        border: `1px solid ${colors.border}`, borderRadius: '12px', background: colors.bg,
        padding: '16px 18px',
      },
      heroTitle: { fontSize: '20px', fontWeight: 700, margin: 0, lineHeight: 1.25 },
      heroSub: { margin: '3px 0 0', color: colors.secondary, fontSize: '12.5px' },
      overviewToolbar: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
      overviewPill: {
        display: 'inline-flex', alignItems: 'center', gap: '5px', padding: '3px 9px',
        border: `1px solid ${colors.border}`, borderRadius: '999px',
        color: colors.secondary, background: colors.bg, fontSize: '11.5px', whiteSpace: 'nowrap',
      },
      overviewSearch: { flex: '1 1 300px', minWidth: '220px' },
      overviewNote: {
        border: `1px solid ${colors.border}`, borderRadius: '10px', background: colors.bg,
        padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '4px',
      },
      overviewGrid: { display: 'grid', gridTemplateColumns: 'minmax(0, 1.4fr) minmax(260px, .8fr)', gap: '14px' },
      settingsShell: {
        display: 'grid', gridTemplateColumns: '196px minmax(0, 1fr)',
        gap: '20px', alignItems: 'start',
      },
      settingsNav: {
        display: 'flex', flexDirection: 'column', gap: '14px',
        position: 'sticky', top: 0, padding: '12px 10px',
        border: `1px solid ${colors.border}`, borderRadius: '8px',
        background: colors.bg, boxSizing: 'border-box',
      },
      settingsNavGroup: { display: 'flex', flexDirection: 'column', gap: '2px' },
      settingsNavItem: {
        display: 'block', width: '100%', boxSizing: 'border-box', padding: '6px 9px',
        borderWidth: '1px', borderStyle: 'solid', borderColor: 'transparent',
        borderRadius: '6px', background: 'transparent',
        color: colors.label, font: 'inherit', fontSize: '12.5px', textAlign: 'left', cursor: 'pointer',
        outline: 'none',
      },
      settingsNavItemOn: {
        background: 'rgba(77,107,254,.10)', borderColor: 'transparent',
        color: colors.accent, fontWeight: 650, boxShadow: 'inset 3px 0 0 #4d6bfe',
      },
      settingsBody: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '14px' },
      header: {
        display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: '10px',
        padding: '2px 0 12px', borderBottom: `1px solid ${colors.border}`,
        background: colors.bg2,
      },
      headerTitleRow: { display: 'flex', alignItems: 'flex-start', gap: '12px', flexWrap: 'wrap' },
      // Scope / workspace / conversation / root line up as one compact grid
      // instead of stretching the title row into a second toolbar.
      headerFields: {
        display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
        gap: '8px 10px', alignItems: 'end',
      },
      alertBar: {
        border: `1px solid ${colors.border}`, borderRadius: '10px', background: colors.bg,
        padding: '6px 10px', display: 'flex', flexDirection: 'column', gap: '6px',
      },
      alertToggle: {
        display: 'flex', alignItems: 'center', gap: '8px', width: '100%',
        background: 'transparent', border: 'none', padding: 0, margin: 0,
        color: colors.label, font: 'inherit', fontSize: '12px', textAlign: 'left', cursor: 'pointer',
      },
      alertDot: {
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        width: '16px', height: '16px', borderRadius: '999px', flex: 'none',
        background: 'rgba(245,158,11,.16)', color: colors.warn, fontSize: '11px', fontWeight: 700,
      },
      saveBar: {
        display: 'flex', alignItems: 'center', gap: '10px', justifyContent: 'flex-end',
        position: 'sticky', top: 0, zIndex: 1, background: colors.bg2,
        padding: '6px 0', borderBottom: `1px solid ${colors.border}`,
      },
      title: { fontSize: '18px', fontWeight: 650, margin: 0 },
      subtitle: { margin: '2px 0 0', color: colors.secondary, fontSize: '12.5px' },
      actions: { marginLeft: 'auto', display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' },
      card: {
        border: `1px solid ${colors.border}`, borderRadius: '8px', background: colors.bg,
        padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '8px',
      },
      cardTitle: { fontSize: '13px', fontWeight: 650, margin: 0 },
      hint: { color: colors.secondary, fontSize: '12px', margin: 0 },
      // A declaration people must read once: the token cap is a separate budget
      // aimed at small-window external models, not a share of the local window.
      budgetNote: {
        margin: 0, padding: '6px 10px', borderRadius: '8px',
        background: 'rgba(77,107,254,.07)', border: '1px solid rgba(77,107,254,.26)',
        color: colors.label, fontSize: '12px', lineHeight: 1.55,
      },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' },
      input: {
        font: 'inherit', fontSize: '13px', color: colors.label, background: colors.bg2,
        border: `1px solid ${colors.border}`, borderRadius: '6px', padding: '6px 9px',
        outline: 'none', minWidth: 0, width: '100%', boxSizing: 'border-box',
      },
      button: {
        font: 'inherit', fontSize: '12.5px', color: colors.label, background: colors.bg2,
        border: `1px solid ${colors.border}`, borderRadius: '6px', padding: '5px 12px',
        cursor: 'pointer', whiteSpace: 'nowrap',
      },
      primary: {
        font: 'inherit', fontSize: '12.5px', fontWeight: 600, color: colors.label,
        background: colors.bg2, border: `1px solid ${colors.accent}`, borderRadius: '6px',
        padding: '5px 14px', cursor: 'pointer', whiteSpace: 'nowrap',
      },
      pathRow: {
        display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap',
        border: `1px solid ${colors.border}`, borderRadius: '10px', padding: '8px 12px',
        background: colors.bg,
      },
      path: {
        flex: '1 1 320px', minWidth: 0, overflowWrap: 'anywhere',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: '12px', color: colors.secondary,
      },
      tiles: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: '10px' },
      tile: {
        border: `1px solid ${colors.border}`, borderRadius: '12px', background: colors.bg,
        padding: '14px 15px', display: 'flex', flexDirection: 'column', gap: '4px',
      },
      tileLabel: { fontSize: '12px', color: colors.secondary },
      tileValue: { fontSize: '26px', fontWeight: 700, fontVariantNumeric: 'tabular-nums' },
      tabs: { display: 'flex', gap: '4px', flexWrap: 'wrap', borderBottom: `1px solid ${colors.border}` },
      modeRow: {
        display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center',
        padding: '2px 0',
      },
      tab: {
        font: 'inherit', fontSize: '12.5px', color: colors.secondary, background: 'transparent',
        borderWidth: 0, borderStyle: 'solid', borderColor: 'transparent',
        borderBottomWidth: '2px', borderBottomStyle: 'solid', borderBottomColor: 'transparent',
        padding: '7px 10px',
        cursor: 'pointer', display: 'flex', gap: '6px', alignItems: 'center',
      },
      tabOn: { color: colors.label, borderBottomColor: colors.accent, fontWeight: 600 },
      // The six layer tabs draw their own active indicator element instead of
      // relying on a bottom border: a border can be inherited from a host
      // stylesheet and then two tabs look underlined at once.
      tabBar: {
        font: 'inherit', fontSize: '12.5px', color: colors.secondary, background: 'transparent',
        border: 'none', borderBottom: 'none', textDecoration: 'none', boxShadow: 'none',
        padding: '7px 10px 8px', cursor: 'pointer', position: 'relative',
        display: 'flex', gap: '6px', alignItems: 'center',
      },
      tabBarOn: { color: colors.label, fontWeight: 600 },
      // Settings switches: text only, no filled background and no border. The
      // selected option is brand-coloured, bold, and marked with a dot drawn by
      // CSS from aria-checked, so the label can never sit unreadable on top of
      // a background colour (light and dark themes both keep it readable).
      switchOption: {
        fontSize: '12px', lineHeight: '1.4', minHeight: '26px',
        color: colors.secondary, background: colors.bg2,
        borderWidth: '1px', borderStyle: 'solid', borderColor: colors.border,
        borderRadius: '999px', padding: '3px 11px', cursor: 'pointer',
        textDecoration: 'none', boxShadow: 'none', whiteSpace: 'nowrap',
      },
      switchOptionOn: {
        color: colors.accent, fontWeight: 650, background: colors.bg,
        borderColor: colors.accent, boxShadow: 'inset 0 0 0 1px rgba(77,107,254,.18)',
      },
      tabBarIndicator: {
        position: 'absolute', left: '8px', right: '8px', bottom: '-1px', height: '2px',
        borderRadius: '2px', background: colors.accent,
      },
      tabCount: {
        fontSize: '11px', color: colors.secondary, background: colors.bg2,
        border: `1px solid ${colors.border}`, borderRadius: '999px', padding: '0 6px',
        fontVariantNumeric: 'tabular-nums',
      },
      list: { display: 'flex', flexDirection: 'column', gap: '6px' },
      row: {
        border: `1px solid ${colors.border}`, borderRadius: '8px', background: colors.bg,
        padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: '4px',
      },
      rowHead: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' },
      // Collapsible log rows: header always visible, body rendered on demand.
      logHead: {
        display: 'flex', alignItems: 'flex-start', gap: '6px', width: '100%',
        background: 'transparent', border: 'none', padding: 0, margin: 0,
        color: 'inherit', font: 'inherit', textAlign: 'left', cursor: 'pointer',
      },
      logHeadMain: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', flex: 1 },
      logChevron: { color: colors.secondary, fontSize: '11px', lineHeight: '18px', width: '10px', flex: 'none' },
      logBody: { display: 'flex', flexDirection: 'column', gap: '4px' },
      logPreview: {
        margin: 0, color: colors.secondary, fontSize: '12px',
        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
      },
      logBar: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '8px' },
      groupHead: {
        display: 'flex', alignItems: 'center', gap: '6px', width: '100%',
        background: 'transparent', border: 'none', padding: 0, color: 'inherit',
        font: 'inherit', textAlign: 'left', cursor: 'pointer',
      },
      content: { margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: '12.5px' },
      meta: { color: colors.secondary, fontSize: '11.5px', display: 'flex', gap: '10px', flexWrap: 'wrap' },
      badge: {
        fontSize: '11px', borderRadius: '999px', padding: '0 7px', border: '1px solid',
        lineHeight: '17px',
      },
      notice: { borderRadius: '8px', padding: '7px 10px', fontSize: '12px', border: '1px solid' },
      confirmBackdrop: {
        position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(15,23,42,.42)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px',
      },
      confirmDialog: {
        width: 'min(430px, 100%)', background: colors.bg, border: `1px solid ${colors.border}`,
        borderRadius: '10px', padding: '18px', boxSizing: 'border-box',
        boxShadow: '0 18px 48px rgba(0,0,0,.22)', display: 'flex', flexDirection: 'column', gap: '12px',
      },
      confirmActions: { display: 'flex', justifyContent: 'flex-end', gap: '8px' },
      details: { borderTop: `1px solid ${colors.border}`, paddingTop: '6px' },
      summary: { cursor: 'pointer', fontWeight: 600, fontSize: '12.5px' },
      grid2: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' },
      label: { display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '12px', color: colors.secondary },
      pre: {
        margin: 0, padding: '8px 10px', background: colors.bg2, borderRadius: '8px',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: '11.5px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
      },
      empty: { color: colors.secondary, fontSize: '12.5px', margin: '4px 0' },
    };

    function badgeStyle(kind) {
      const map = {
        low: colors.success,
        medium: colors.warn,
        high: colors.error,
        approved: colors.success,
        rejected: colors.error,
        needs_more_info: colors.warn,
        pending: colors.secondary,
        pass: colors.success,
        fail: colors.error,
        skip: colors.secondary,
      };
      const color = map[kind] ?? colors.secondary;
      return { ...styles.badge, color, borderColor: color };
    }

    function formatTime(value) {
      const text = String(value ?? '');
      return text === '' ? '' : text.replace('T', ' ').slice(0, 19);
    }

    function provenanceLabel(doc, t) {
      if (doc?.provenance === 'user') return t.provUser;
      if (doc?.provenance === 'model') return doc.verified === true ? t.provModelConfirmed : t.provModel;
      return t.provAuthored;
    }

    function formatBytes(value) {
      const bytes = Number(value) || 0;
      if (bytes < 1024) return `${bytes} B`;
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
      if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
      return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    }

    function PanelIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 18;
      return h('svg', {
        viewBox: '0 0 24 24',
        width: size,
        height: size,
        'aria-hidden': true,
        className: 'aim-icon',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        style: { display: 'block' },
      },
      h('path', { d: 'M12 3 21 7.5 12 12 3 7.5 12 3Z' }),
      h('path', { d: 'M3 12.5 12 17l9-4.5' }),
      h('path', { d: 'M3 17.5 12 22l9-4.5' }));
    }

    function Empty(props) {
      return h('p', { style: styles.empty }, props.text);
    }

    /** One clipped preview line so a collapsed log row still says something. */
    function clipPreview(text, max = 120) {
      const value = String(text ?? '').replace(/\s+/g, ' ').trim();
      return value.length > max ? `${value.slice(0, max)}…` : value;
    }

    /**
     * A collapsible log row.
     *
     * Six layers of logs add up fast — a full process-record list is quickly
     * thousands of pixels tall. The header always renders; the body only renders
     * when the row is open. The owner of the open-key set decides what is open,
     * which is what lets "expand all / collapse all" work across a whole tab.
     */
    function LogRow(props) {
      const open = props.open === true;
      return h('div', { className: 'aim-log', style: { ...styles.row, gap: '6px' } },
        props.leading
          ? h('span', { key: 'leading', style: { display: 'flex', alignItems: 'center', paddingLeft: '2px' } }, props.leading)
          : null,
        h('button', {
          type: 'button',
          className: 'aim-log-head',
          'aria-expanded': open,
          title: open ? t.collapseRow : t.expandRow,
          onClick: () => props.onToggle(props.rowKey),
          style: styles.logHead,
        },
          h('span', { style: styles.logChevron, 'aria-hidden': true }, open ? '▾' : '▸'),
          h('span', { style: styles.logHeadMain }, props.head)),
        props.actions
          ? h('span', { key: 'row-actions', style: { display: 'flex', alignItems: 'center', gap: '4px' } }, props.actions)
          : null,
        open
          ? h('div', { style: styles.logBody }, props.children)
          : (props.preview ? h('p', { style: styles.logPreview }, clipPreview(props.preview)) : null));
    }

    function EntryRow(props) {
      const row = props.row;
      return h(LogRow, {
        rowKey: props.rowKey,
        open: props.open,
        onToggle: props.onToggle,
        head: [
          row.kind ? h('span', { key: 'kind', style: badgeStyle('pending') }, row.kind) : null,
          row.risk ? h('span', { key: 'risk', style: badgeStyle(row.risk) }, `${t.risk}: ${row.risk}`) : null,
          row.verify ? h('span', { key: 'verify', style: badgeStyle(row.verify) }, `verify: ${row.verify}`) : null,
          row.category ? h('span', { key: 'category', style: badgeStyle('pending') }, row.category) : null,
          props.showSession && row.session_label
            ? h('span', { key: 'session', style: badgeStyle('pending') }, row.session_label)
            : null,
          h('span', { key: 'time', style: { marginLeft: 'auto', color: colors.secondary, fontSize: '11.5px' } }, formatTime(row.timestamp)),
        ],
        preview: row.content,
        children: [
          h('p', { key: 'content', style: styles.content }, row.content ?? ''),
          row.source || row.dedup_id ? h('div', { key: 'meta', style: styles.meta },
            row.source ? h('span', null, `${t.source}: ${row.source}`) : null,
            row.dedup_id ? h('span', { style: styles.mono }, row.dedup_id.slice(0, 10)) : null,
            Number.isInteger(row.entry_index)
              ? h('span', { style: styles.mono }, `#${row.entry_index}`)
              : null) : null,
        ],
      });
    }

    /**
     * The panel is registered on the root-scoped `main` slot, so the renderer
     * hands it the root standard kit, including the `useSessions` selector hook
     * over the Session catalog. That catalog supplies conversation titles; the
     * Host API supplies the memory rows and which conversation is current.
     */
    /**
   * Cloud / local OpenAI-compatible presets. Picking one only fills the base URL
   * and the typical embedding/rerank model names; every field stays editable.
   */
  const EXTERNAL_PRESETS = [
    { id: 'custom', label: '自定义 / 本地', baseUrl: '', embedModel: '', rerankModel: '' },
    { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', embedModel: 'text-embedding-3-small', rerankModel: '' },
    { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', embedModel: '', rerankModel: '' },
    { id: 'siliconflow', label: 'SiliconFlow 硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', embedModel: 'BAAI/bge-m3', rerankModel: 'BAAI/bge-reranker-v2-m3' },
    { id: 'dashscope', label: '阿里云百炼（兼容模式）', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', embedModel: 'text-embedding-v3', rerankModel: '' },
    { id: 'zhipu', label: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', embedModel: 'embedding-3', rerankModel: 'rerank' },
    { id: 'moonshot', label: '月之暗面 Kimi', baseUrl: 'https://api.moonshot.cn/v1', embedModel: '', rerankModel: '' },
    { id: 'ark', label: '火山方舟', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', embedModel: 'doubao-embedding', rerankModel: '' },
    { id: 'cohere', label: 'Cohere', baseUrl: 'https://api.cohere.com/v1', embedModel: 'embed-multilingual-v3.0', rerankModel: 'rerank-multilingual-v3.0' },
    { id: 'jina', label: 'Jina AI', baseUrl: 'https://api.jina.ai/v1', embedModel: 'jina-embeddings-v3', rerankModel: 'jina-reranker-v2-base-multilingual' },
    { id: 'ollama', label: 'Ollama 本地', baseUrl: 'http://127.0.0.1:11434/v1', embedModel: 'nomic-embed-text', rerankModel: '' },
    { id: 'lmstudio', label: 'LM Studio 本地', baseUrl: 'http://127.0.0.1:1234/v1', embedModel: '', rerankModel: '' },
    { id: 'llamacpp', label: 'llama.cpp 本地', baseUrl: 'http://127.0.0.1:9931', embedModel: '', rerankModel: '' },
  ];

  /** One layer tab (staging / archive / snapshots / knowledge / decisions / contexts); the tree is built only for the active tab. */
  function LayersView(props) {
    const {
      actOnUserLayer,
      cappedNote,
      conversationName,
      conversationRows,
      contextClearArmed,
      contextPruneArmed,
      counts,
      data,
      deleteArmed,
      editKnowledgeDoc,
      exportFormat,
      exportOpen,
      exportSelected,
      exportTypes,
      forgetKnowledgeDoc,
      keyOf,
      knowledge,
      knowledgeBusy,
      knowledgeCategories,
      knowledgeCategory,
      knowledgeConflictOpen,
      knowledgeConflicts,
      knowledgeDraft,
      knowledgeEditingId,
      knowledgeRows,
      knowledgeSelectionKey,
      knowledgeSort,
      knowledgeSource,
      knowledgeSources,
      knowledgeStatus,
      listLimit,
      memoryAction,
      memoryName,
      memoryText,
      moreRow,
      panelSession,
      pendingBusy,
      query,
      resolvePendingUpdate,
      relationUi,
      restoreContextRow,
      restoreSnapshotRow,
      rowOpen,
      runContextAction,
      runMemoryAction,
      runSearch,
      scope,
      selectedKnowledge,
      selectedRoot,
      setExportFormat,
      setExportOpen,
      setKnowledgeCategory,
      setKnowledgeDraft,
      setKnowledgeEditingId,
      setKnowledgeSort,
      setKnowledgeSource,
      setKnowledgeStatus,
      setMemoryAction,
      setMemoryName,
      setMemoryText,
      setNotice,
      setQuery,
      setSelectedKnowledge,
      setSnapshotCompare,
      setSqlQuery,
      showSession,
      snapshotCompare,
      snapshotHref,
      sqlQuery,
      tab,
      toggleExportType,
      toggleRow,
      toolBusy,
      unverifyKnowledgeDoc,
      userLayer,
      userLayerBusy,
      userLayerView,
      setUserLayerView,
      verifyKnowledgeDoc,
      verifySelectedKnowledge,
      verifyingId,
    } = props;
    const [userShareDraft, setUserShareDraft] = React.useState(null);
    const [pendingEdit, setPendingEdit] = React.useState({ id: '', text: '' });
    const [snapshotImportPath, setSnapshotImportPath] = React.useState('');
    const [snapshotImportBusy, setSnapshotImportBusy] = React.useState('');
    const [snapshotImportStrategy, setSnapshotImportStrategy] = React.useState('skip');
    const importSnapshotFile = async (apply) => {
      const file = snapshotImportPath.trim();
      if (file === '') {
        setNotice({ kind: 'err', text: t.importNeedPath });
        return;
      }
      setSnapshotImportBusy(apply ? 'apply' : 'preview');
      setNotice(null);
      try {
        const payload = await callApi('/memory/import', {
          method: 'POST',
          body: {
            root: selectedRoot,
            scope: scope?.kind === 'all' ? 'all' : scope?.kind === 'shared' ? 'shared' : 'session',
            session: panelSession,
            path: file,
            strategy: snapshotImportStrategy,
            apply,
          },
        });
        const summary = payload?.result ?? payload;
        setNotice({
          kind: 'ok',
          text: apply
            ? t.importDone
            : `${t.importPreviewDone}${summary?.would_import ? `：${JSON.stringify(summary.would_import)}` : ''}`,
        });
      } catch (importError) {
        setNotice({ kind: 'err', text: `${t.importFailed}: ${String(importError?.message ?? importError)}` });
      } finally {
        setSnapshotImportBusy('');
      }
    };
    let content = null;
    if (tab === 'staging') {
      const rows = data?.staging ?? [];
      content = rows.length === 0
        ? h(Empty, { text: t.emptyStaging })
        : h('div', null,
          cappedNote(rows.length, counts.staging),
          h('div', { style: styles.list },
          ...rows.slice(0, listLimit).map((row) => {
            const key = keyOf(row.session_key, row.dedup_id);
            return h(EntryRow, {
              key,
              rowKey: key,
              open: rowOpen(key),
              onToggle: toggleRow,
              row,
              showSession,
            });
          }),
          rows.length > listLimit ? moreRow('more-staging', rows.length) : null));
    } else if (tab === 'archive') {
      const groups = data?.archive ?? [];
      content = groups.length === 0
        ? h(Empty, { text: t.emptyArchive })
        : h('div', { style: styles.list }, groups.map((group) => {
          const groupKey = `cat:${group.category}`;
          const groupOpen = rowOpen(groupKey);
          const entries = group.entries ?? [];
          return h('section', { key: group.category, style: styles.card },
            h('button', {
              type: 'button',
              style: styles.groupHead,
              'aria-expanded': groupOpen,
              onClick: () => toggleRow(groupKey),
            },
              h('span', { style: styles.logChevron, 'aria-hidden': true }, groupOpen ? '▾' : '▸'),
              h('h3', { style: { ...styles.cardTitle, margin: 0 } }, group.category),
              h('span', { style: styles.tabCount }, String(group.count ?? entries.length))),
            groupOpen
              ? h('div', { style: { ...styles.list, marginTop: '8px' } },
                ...(entries.length === 0
                  ? [h(Empty, { key: 'empty', text: t.emptyArchive })]
                  : entries.slice(0, listLimit).map((row) => {
                    const key = keyOf(row.session_key, row.dedup_id);
                    return h(EntryRow, {
                      key,
                      rowKey: key,
                      open: rowOpen(key),
                      onToggle: toggleRow,
                      row: { ...row, category: group.category },
                      showSession,
                    });
                  })),
                entries.length > listLimit ? moreRow(`more-${group.category}`, entries.length) : null)
              : null);
        }));
    } else if (tab === 'snapshots') {
      const rows = data?.snapshots ?? [];
      const comparePanel = h('div', { style: { ...styles.card, marginBottom: '8px' } },
        h('div', { style: styles.actions },
          h('select', {
            style: styles.input,
            value: snapshotCompare.left,
            onChange: (event) => setSnapshotCompare((prev) => ({ ...prev, left: event.target.value, result: null })),
          },
          h('option', { value: '' }, t.diagCompareLeft),
          rows.map((row) => h('option', { key: row.snapshot_id, value: row.snapshot_id }, row.snapshot_id))),
          h('select', {
            style: styles.input,
            value: snapshotCompare.right,
            onChange: (event) => setSnapshotCompare((prev) => ({ ...prev, right: event.target.value, result: null })),
          },
          h('option', { value: '' }, t.diagCompareRight),
          rows.map((row) => h('option', { key: row.snapshot_id, value: row.snapshot_id }, row.snapshot_id))),
          h('button', {
            type: 'button',
            className: 'aim-btn',
            style: styles.button,
            disabled: snapshotCompare.left === '' || snapshotCompare.right === '',
            onClick: async () => {
              try {
                const leftRow = rows.find((item) => item.snapshot_id === snapshotCompare.left);
                const compareScope = scope?.kind === 'all'
                  ? 'all'
                  : leftRow?.session_scope === 'shared' ? 'shared' : 'session';
                const result = await callApi('/snapshot/compare', {
                  method: 'POST',
                  body: {
                    root: selectedRoot,
                    scope: compareScope,
                    session: compareScope === 'session'
                      ? (leftRow?.session_id || leftRow?.session_key || panelSession)
                      : undefined,
                    left: snapshotCompare.left,
                    right: snapshotCompare.right,
                  },
                });
                setSnapshotCompare((prev) => ({ ...prev, result, error: '' }));
              } catch (compareError) {
                setSnapshotCompare((prev) => ({
                  ...prev,
                  result: null,
                  error: String(compareError?.message ?? compareError),
                }));
              }
            },
          }, t.diagCompareRun)),
        snapshotCompare.error ? h('p', { style: { color: colors.error } }, snapshotCompare.error) : null,
        snapshotCompare.result
          ? h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' } },
            h('pre', { style: { ...styles.pre, maxHeight: '220px' } }, JSON.stringify(snapshotCompare.result.left?.state ?? {}, null, 2)),
            h('pre', { style: { ...styles.pre, maxHeight: '220px' } }, JSON.stringify(snapshotCompare.result.right?.state ?? {}, null, 2)))
          : null);
      content = h('div', null,
        rows.length > 1 ? comparePanel : null,
        cappedNote(rows.length, counts.snapshots),
        rows.length === 0
          ? h(Empty, { text: t.emptySnapshots })
          : h('div', { style: styles.list },
            ...rows.slice(0, listLimit).map((row) => {
              const key = keyOf(row.session_key, row.snapshot_id);
              return h(LogRow, {
                key,
                rowKey: key,
                open: rowOpen(key),
                onToggle: toggleRow,
                actions: h('span', { style: { display: 'flex', gap: '4px' } },
                  h('button', {
                    type: 'button',
                    className: 'aim-btn',
                    style: { ...styles.primary, padding: '2px 8px', fontSize: '11.5px' },
                    disabled: toolBusy === `snapshot:${row.snapshot_id}`,
                    onClick: (event) => {
                      event.stopPropagation();
                      void restoreSnapshotRow(row);
                    },
                  }, toolBusy === `snapshot:${row.snapshot_id}` ? '…' : t.snapshotRestore),
                  h('button', {
                    type: 'button',
                    className: 'aim-btn',
                    style: { ...styles.button, padding: '2px 8px', fontSize: '11.5px' },
                    onClick: (event) => {
                      event.stopPropagation();
                      setSnapshotCompare((prev) => ({ ...prev, left: prev.left || row.snapshot_id, right: prev.right || '', result: null }));
                    },
                  }, t.diagCompare)),
                head: [
                  h('span', { key: 'id', style: { fontWeight: 600 } }, row.snapshot_id),
                  row.label ? h('span', { key: 'label', style: badgeStyle('pending') }, row.label) : null,
                  showSession && row.session_label
                    ? h('span', { key: 'session', style: badgeStyle('pending') }, row.session_label)
                    : null,
                  h('span', { key: 'size', style: styles.meta }, `${t.size}: ${formatBytes(row.state_size)}`),
                  h('span', { key: 'time', style: { ...styles.meta, marginLeft: 'auto' } }, formatTime(row.timestamp)),
                ],
                preview: row.state_text,
                children: [
                  h('pre', { key: 'state', style: styles.pre }, row.state_text),
                  h('div', { key: 'files', style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
                    h('button', {
                      type: 'button',
                      className: 'aim-btn',
                      style: styles.button,
                      onClick: (event) => {
                        event.stopPropagation();
                        void callApi('/reveal', {
                          method: 'POST',
                          body: { root: selectedRoot, scope: 'session', session: row.session_key || panelSession, kind: 'snapshot', id: row.snapshot_id },
                        }).catch((openError) => setNotice({ kind: 'err', text: String(openError?.message ?? openError) }));
                      },
                    }, t.diagOpenFile),
                    h('a', {
                      href: `/ai-for-memory/api/record/download?${new URLSearchParams({
                        root: selectedRoot, scope: 'session', session: row.session_key || panelSession,
                        identity: currentPanelSessionId(),
                        kind: 'snapshot', id: row.snapshot_id,
                      }).toString()}`,
                      target: '_blank',
                      rel: 'noreferrer',
                      className: 'aim-btn',
                      style: { ...styles.button, textDecoration: 'none' },
                      onClick: (event) => event.stopPropagation(),
                    }, t.diagDownload)),
                  h('div', { key: 'actions', style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
                    h('button', {
                      key: 'restore',
                      type: 'button',
                      className: 'aim-btn',
                      style: styles.primary,
                      disabled: toolBusy === `snapshot:${row.snapshot_id}`,
                      onClick: (event) => {
                        event.stopPropagation();
                        void restoreSnapshotRow(row);
                      },
                    }, toolBusy === `snapshot:${row.snapshot_id}` ? '…' : t.snapshotRestore),
                    h('button', {
                      key: 'compare-set',
                      type: 'button',
                      className: 'aim-btn',
                      style: styles.button,
                      onClick: (event) => {
                        event.stopPropagation();
                        setSnapshotCompare((prev) => ({ ...prev, left: row.snapshot_id, right: prev.right || '', result: null }));
                      },
                    }, t.diagCompare)),
                ],
              });
            }),
            rows.length > listLimit ? moreRow('more-snapshots', rows.length) : null));
    } else if (tab === 'knowledge') {
      const pending = Number(data?.knowledgePending ?? 0);
      content = h('div', { style: styles.list },
        h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
          h('input', {
            style: { ...styles.input, maxWidth: '320px' },
            placeholder: t.searchPlaceholder,
            value: query,
            onChange: (event) => setQuery(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') void runSearch(query);
            },
          }),
          h('button', {
            type: 'button',
            className: 'aim-btn',
            style: styles.primary,
            disabled: toolBusy === 'search',
            onClick: () => runSearch(query),
          }, toolBusy === 'search' ? t.searching : t.searchRun),
          query !== '' ? h('button', { type: 'button', className: 'aim-btn', style: styles.button, onClick: () => setQuery('') }, t.clearSearch) : null,
          h('button', {
            type: 'button',
            className: 'aim-btn aim-export-toggle',
            style: styles.button,
            onClick: () => setExportOpen((current) => !current),
          }, exportOpen ? t.exportClose : t.exportButton),
          h('a', {
            href: data?.capabilityExport === true ? snapshotHref() : '#',
            title: t.exportSnapshotHint,
            className: 'aim-btn',
            style: { ...styles.button, textDecoration: 'none' },
            onClick: (event) => {
              if (data?.capabilityExport !== true) {
                event.preventDefault();
                setNotice({ kind: 'err', text: t.exportDisabled });
              }
            },
          }, t.exportSnapshot)),
        h('input', {
          style: { ...styles.input, maxWidth: '260px' },
          placeholder: t.importSnapshotPlaceholder,
          title: t.importSnapshotHint,
          value: snapshotImportPath,
          onChange: (event) => setSnapshotImportPath(event.target.value),
        }),
        h('select', {
          style: { ...styles.input, width: 'auto' },
          value: snapshotImportStrategy,
          onChange: (event) => setSnapshotImportStrategy(event.target.value === 'overwrite' ? 'overwrite' : 'skip'),
        },
        h('option', { value: 'skip' }, t.importStrategySkip),
        h('option', { value: 'overwrite' }, t.importStrategyOverwrite)),
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.button,
          disabled: snapshotImportBusy !== '' || data?.capabilityForget !== true,
          onClick: () => void importSnapshotFile(false),
        }, snapshotImportBusy === 'preview' ? '…' : t.importPreview),
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: { ...styles.button, color: colors.error },
          disabled: snapshotImportBusy !== '' || data?.capabilityForget !== true || snapshotImportPath.trim() === '',
          onClick: () => void importSnapshotFile(true),
        }, snapshotImportBusy === 'apply' ? '…' : t.importApply),
        h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
          h('select', {
            style: { ...styles.input, width: 'auto', minWidth: '150px' }, value: knowledgeCategory,
            onChange: (event) => setKnowledgeCategory(event.target.value),
          },
          h('option', { value: 'all' }, `${t.filterCategory}: ${t.all}`),
          knowledgeCategories.map((category) => h('option', { key: category, value: category }, category))),
          h('select', {
            style: { ...styles.input, width: 'auto', minWidth: '130px' }, value: knowledgeSource,
            onChange: (event) => setKnowledgeSource(event.target.value),
          },
          h('option', { value: 'all' }, `${t.filterSource}: ${t.all}`),
          knowledgeSources.map((source) => h('option', { key: source, value: source }, source))),
          h('select', {
            style: { ...styles.input, width: 'auto', minWidth: '130px' }, value: knowledgeStatus,
            onChange: (event) => setKnowledgeStatus(event.target.value),
          },
          h('option', { value: 'all' }, `${t.filterStatus}: ${t.all}`),
          h('option', { value: 'unverified' }, t.unverified),
          h('option', { value: 'verified' }, t.verified)),
          h('select', {
            style: { ...styles.input, width: 'auto', minWidth: '140px' }, value: knowledgeSort,
            onChange: (event) => setKnowledgeSort(event.target.value),
          },
          h('option', { value: 'updated' }, t.sortUpdated),
          h('option', { value: 'confidence' }, t.sortConfidence),
          h('option', { value: 'hits' }, t.sortHits),
          h('option', { value: 'weight' }, t.sortWeight)),
          h('button', {
            type: 'button', className: 'aim-btn', style: styles.button,
            disabled: knowledge.length === 0,
            onClick: () => setSelectedKnowledge((prev) => {
              const next = new Set(prev);
              const allSelected = knowledge.every((doc) => next.has(knowledgeSelectionKey(doc)));
              for (const doc of knowledge) {
                const key = knowledgeSelectionKey(doc);
                if (allSelected) next.delete(key); else next.add(key);
              }
              return next;
            }),
          }, t.selectAll),
          h('button', {
            type: 'button', className: 'aim-btn', style: styles.primary,
            disabled: knowledgeBusy !== '' || selectedKnowledge.size === 0,
            onClick: verifySelectedKnowledge,
          }, knowledgeBusy === 'verify' ? '…' : `${t.batchVerify} (${selectedKnowledge.size})`),
          h('span', { style: { ...styles.meta, marginLeft: 'auto' } },
            `${t.loadedOf}: ${knowledge.length}/${data?.knowledgeTotal ?? knowledgeRows.length}`
              + (data?.knowledgeLimited
                ? `｜${t.cappedNotice.replace('{n}', String(data?.knowledgeLimit ?? 200))}`
                : ''))),
        h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
          h('input', {
            style: { ...styles.input, maxWidth: '520px' },
            placeholder: t.sqlPlaceholder,
            value: sqlQuery,
            onChange: (event) => setSqlQuery(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') void runSearch(sqlQuery, 'sql');
            },
          }),
          h('button', {
            type: 'button',
            className: 'aim-btn',
            style: styles.button,
            disabled: toolBusy === 'search',
            onClick: () => runSearch(sqlQuery || query, 'sql'),
          }, t.sqlRun)),
        h('div', {
          style: {
            padding: '8px 10px', border: '1px solid rgba(127,127,127,0.28)',
            borderRadius: '8px', display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center',
          },
        },
        h('span', { style: { fontSize: '12.5px', fontWeight: 600 } }, t.quickActions),
        h('select', {
          style: { ...styles.input, maxWidth: '150px' },
          value: memoryAction,
          onChange: (event) => setMemoryAction(event.target.value),
        },
        h('option', { value: 'stage' }, t.actionStage),
        h('option', { value: 'remember' }, t.actionRemember),
        h('option', { value: 'promote' }, t.actionPromote),
        h('option', { value: 'snapshot' }, t.actionSnapshot),
        h('option', { value: 'archive' }, t.actionArchive),
        h('option', { value: 'incident' }, t.actionIncident)),
        ['stage', 'remember', 'incident'].includes(memoryAction)
          ? h('textarea', {
            style: { ...styles.input, minWidth: '260px', minHeight: '34px', flex: '1 1 320px' },
            placeholder: t.memoryTextPlaceholder,
            value: memoryText,
            onChange: (event) => setMemoryText(event.target.value),
          })
          : null,
        ['snapshot', 'incident'].includes(memoryAction)
          ? h('input', {
            style: { ...styles.input, maxWidth: '220px' },
            placeholder: t.memoryNamePlaceholder,
            value: memoryName,
            onChange: (event) => setMemoryName(event.target.value),
          })
          : null,
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.button,
          disabled: toolBusy === `memory:${memoryAction}`,
          onClick: runMemoryAction,
        }, toolBusy === `memory:${memoryAction}` ? '…' : t.quickActions)),
        exportOpen
          ? h('div', {
            className: 'aim-export-panel',
            style: {
              display: 'flex', gap: '14px', flexWrap: 'wrap', alignItems: 'center',
              padding: '8px 10px', border: '1px solid rgba(127, 127, 127, 0.28)', borderRadius: '8px',
            },
          },
          h('label', { style: { display: 'inline-flex', gap: '4px', alignItems: 'center', fontSize: '12.5px' } },
            h('input', {
              type: 'checkbox',
              checked: exportTypes.includes('knowledge'),
              onChange: () => toggleExportType('knowledge'),
            }), t.exportKnowledge),
          h('label', { style: { display: 'inline-flex', gap: '4px', alignItems: 'center', fontSize: '12.5px' } },
            h('input', {
              type: 'checkbox',
              checked: exportTypes.includes('sql'),
              onChange: () => toggleExportType('sql'),
            }), t.exportSql),
          h('label', { style: { display: 'inline-flex', gap: '4px', alignItems: 'center', fontSize: '12.5px' } },
            h('input', {
              type: 'checkbox',
              checked: exportTypes.includes('rag'),
              onChange: () => toggleExportType('rag'),
            }), t.exportRag),
          exportTypes.includes('knowledge')
            ? h('label', { style: { display: 'inline-flex', gap: '6px', alignItems: 'center', fontSize: '12.5px' } },
              t.exportFormat,
              h('select', {
                style: { ...styles.input, width: 'auto', padding: '2px 6px' },
                value: exportFormat,
                onChange: (event) => setExportFormat(event.target.value),
              },
              h('option', { value: 'json' }, 'JSON'),
              h('option', { value: 'markdown' }, 'Markdown')))
            : null,
          h('button', {
            type: 'button',
            className: 'aim-btn',
            style: styles.button,
            disabled: exportTypes.length === 0,
            onClick: exportSelected,
          }, `${t.exportRun}（${exportTypes.length}）`))
          : null,
        h('p', { style: styles.hint }, t.exportHint),
        h('p', { style: styles.hint },
          pending > 0 ? `${t.knowledgePending}: ${pending}` : t.knowledgeHint),
        (data?.knowledgePendingUpdates ?? []).length > 0
          ? h('div', {
            style: {
              padding: '8px 10px', border: '1px solid #f59e0b', borderRadius: '8px',
              background: '#fffbeb', color: '#92400e', fontSize: '12.5px',
            },
          },
          h('div', { style: { fontWeight: 600 } },
            `⚠ ${t.pendingUpdates}：${data.knowledgePendingUpdates.length}`),
          h('div', { style: { margin: '4px 0' } }, t.pendingUpdatesHint),
          ...data.knowledgePendingUpdates.slice(0, 5).map((row) => h('div', {
            key: row.pending_id,
            style: { margin: '6px 0', paddingTop: '6px', borderTop: '1px dashed rgba(146,64,14,0.35)' },
          },
          h('div', { style: { fontWeight: 600 } },
            row.kind === 'candidate'
              ? t.pendingCandidate
              : `${t.pendingUpdateTarget}: ${row.update_of}`),
          row.kind === 'candidate' && row.tags?.length > 0
            ? h('div', { style: styles.meta }, row.tags.join(' · '))
            : null,
          pendingEdit.id === row.pending_id
            ? h('textarea', {
              style: { ...styles.input, width: '100%', minHeight: '64px', marginTop: '4px' },
              value: pendingEdit.text,
              onChange: (event) => setPendingEdit({ id: row.pending_id, text: event.target.value }),
            })
            : h('div', { style: { whiteSpace: 'pre-wrap' } }, clipPreview(row.text, 220)),
          h('div', { style: { opacity: 0.85, marginTop: '2px' } },
            `${row.reason || ''}${row.seen_count ? `｜见过 ${row.seen_count} 次` : ''}`
              + (row.first_seen_at ? `｜首次 ${formatTime(row.first_seen_at)}` : '')),
          (row.conflicts ?? []).length > 0
            ? h('div', { style: { marginTop: '3px', opacity: 0.9 } },
              `⚠ 冲突：${(row.conflicts ?? []).map((item) => item.text ?? item).join(' / ')}`)
            : null,
          row.origin_label ? h('div', { style: { opacity: 0.8 } }, `对话：${row.origin_label}`) : null,
          h('div', { style: { display: 'flex', gap: '6px', marginTop: '5px', flexWrap: 'wrap' } },
            row.kind === 'candidate'
              ? (pendingEdit.id === row.pending_id
                ? h('button', {
                  type: 'button',
                  className: 'aim-btn',
                  style: styles.primary,
                  disabled: pendingBusy === row.pending_id || pendingEdit.text.trim() === '',
                  onClick: (event) => {
                    event.stopPropagation();
                    resolvePendingUpdate(row, 'accept', pendingEdit.text);
                  },
                }, pendingBusy === row.pending_id ? '…' : t.pendingEditSave)
                : h('button', {
                  type: 'button',
                  className: 'aim-btn',
                  style: styles.button,
                  disabled: pendingBusy === row.pending_id,
                  onClick: (event) => {
                    event.stopPropagation();
                    setPendingEdit({ id: row.pending_id, text: row.text });
                  },
                }, t.pendingEdit))
              : null,
            h('button', {
              type: 'button',
              className: 'aim-btn',
              style: styles.primary,
              disabled: pendingBusy === row.pending_id,
              onClick: (event) => {
                event.stopPropagation();
                if (pendingEdit.id === row.pending_id) {
                  resolvePendingUpdate(row, 'accept', pendingEdit.text);
                } else {
                  resolvePendingUpdate(row, 'accept');
                }
              },
            }, pendingBusy === row.pending_id ? '…' : t.pendingAccept),
            pendingEdit.id === row.pending_id
              ? h('button', {
                type: 'button',
                className: 'aim-btn',
                style: styles.button,
                disabled: pendingBusy === row.pending_id,
                onClick: (event) => {
                  event.stopPropagation();
                  setPendingEdit({ id: '', text: '' });
                },
              }, t.pendingCancel)
              : null,
            h('button', {
              type: 'button',
              className: 'aim-btn',
              style: styles.button,
              disabled: pendingBusy === row.pending_id,
              onClick: (event) => {
                event.stopPropagation();
                resolvePendingUpdate(row, 'reject');
              },
            }, t.pendingReject)))))
          : null,
        knowledgeConflicts.length > 0
          ? h('div', {
            style: {
              padding: '8px 10px', border: '1px solid #f59e0b', borderRadius: '8px',
              background: '#fffbeb', color: '#92400e', fontSize: '12.5px',
            },
          },
          h('div', { style: { fontWeight: 600 } },
            `⚠ ${t.conflictsTitle}：${knowledgeConflictOpen} ${t.conflictsOpen}`),
          h('div', { style: { margin: '4px 0' } }, t.conflictsHint),
          ...knowledgeConflicts.slice(0, 5).map((row) => h('div', {
            key: row.conflict_id,
            style: { margin: '6px 0', paddingTop: '6px', borderTop: '1px dashed rgba(146,64,14,0.35)' },
          },
          h('div', { style: { fontWeight: 600 } },
            `${row.resolved ? t.conflictsResolved : t.conflictsOpen}｜${formatTime(row.at)}`
              + (row.category ? `｜${row.category}` : '')),
          h('div', { style: { whiteSpace: 'pre-wrap' } },
            `${t.conflictsIncoming}: ${clipPreview(row.text, 220)}`),
          (row.conflicts ?? []).length > 0
            ? h('div', { style: { marginTop: '3px', opacity: 0.9 } },
              `${t.conflictsTarget}: ${(row.conflicts ?? []).map((item) => clipPreview(item.text ?? '', 120)).join(' / ')}`)
            : null,
          row.origin_label ? h('div', { style: { opacity: 0.8 } }, `对话：${row.origin_label}`) : null,
          )))
          : null,
        h('section', { style: styles.card },
          h('h3', { style: styles.cardTitle }, t.relationsTitle),
          h('p', { style: styles.hint }, t.relationsHint),
          h('div', { style: styles.actions },
            h('select', {
              style: styles.input,
              value: relationUi.method,
              title: t.relationsMethodHint,
              onChange: (event) => relationUi.setMethod(event.target.value),
            },
            h('option', { value: 'lexical' }, t.relationsMethodLexical),
            h('option', { value: 'embedding' }, t.relationsMethodEmbedding),
            h('option', { value: 'llm' }, t.relationsMethodLlm)),
            h('button', {
              type: 'button', className: 'aim-btn', style: styles.button,
              disabled: relationUi.busy === 'discover',
              onClick: relationUi.discover,
            }, relationUi.busy === 'discover' ? t.relationsDiscovering : t.relationsDiscover)),
          relationUi.candidates.length > 0
            ? h('div', { style: { marginTop: '8px' } },
              h('div', { style: { fontSize: '12.5px', fontWeight: 600 } }, t.relationsCandidates),
              ...relationUi.candidates.slice(0, 10).map((candidate) => h('div', {
                key: `${candidate.from}:${candidate.to}:${candidate.type}`,
                style: { padding: '5px 0', borderTop: '1px dashed rgba(127,127,127,0.25)' },
              },
              h('div', { style: { fontSize: '12.5px' } },
                `${candidate.from_label || candidate.from} → [${candidate.type}] → ${candidate.to_label || candidate.to}`),
              h('div', { style: styles.meta },
                `权重 ${Number(candidate.weight).toFixed(2)}`
                  + (Array.isArray(candidate.evidence) && candidate.evidence.length > 0
                    ? `｜${candidate.evidence.join('；')}` : '')),
              h('div', { style: { display: 'flex', gap: '6px', marginTop: '4px' } },
                h('button', {
                  type: 'button', className: 'aim-btn', style: styles.primary,
                  disabled: relationUi.busy === 'accept',
                  onClick: () => void relationUi.acceptCandidate(candidate),
                }, t.relationAdd),
                h('button', {
                  type: 'button', className: 'aim-btn', style: styles.button,
                  onClick: () => relationUi.ignoreCandidate(candidate),
                }, t.relationIgnore)))))
            : null,
          h('div', { style: { ...styles.actions, marginTop: '8px' } },
            h('input', {
              style: { ...styles.input, minWidth: '180px' },
              placeholder: t.relationFrom,
              value: relationUi.from,
              onChange: (event) => relationUi.setFrom(event.target.value),
            }),
            h('input', {
              style: { ...styles.input, minWidth: '180px' },
              placeholder: t.relationTo,
              value: relationUi.to,
              onChange: (event) => relationUi.setTo(event.target.value),
            }),
            h('select', {
              style: { ...styles.input, width: 'auto' },
              value: relationUi.type,
              onChange: (event) => relationUi.setType(event.target.value),
            }, ...['related_to', 'part_of', 'depends_on', 'causes', 'contradicts', 'supersedes', 'example_of', 'sibling_of']
              .map((type) => h('option', { key: type, value: type }, type))),
            h('input', {
              style: { ...styles.input, width: '76px' },
              type: 'number', min: 0, max: 1, step: 0.05,
              title: t.relationWeight,
              value: relationUi.weight,
              onChange: (event) => relationUi.setWeight(event.target.value),
            })),
          h('div', { style: styles.actions },
            h('input', {
              style: { ...styles.input, minWidth: '260px', flex: '1 1 260px' },
              placeholder: t.relationEvidence,
              value: relationUi.evidence,
              onChange: (event) => relationUi.setEvidence(event.target.value),
            }),
            h('button', {
              type: 'button', className: 'aim-btn', style: styles.primary,
              disabled: relationUi.busy === 'add',
              onClick: relationUi.add,
            }, t.relationAdd)),
          relationUi.relations.length === 0
            ? h('p', { style: styles.hint }, t.relationsEmpty)
            : h('div', { style: styles.list },
              ...relationUi.relations.slice(0, 12).map((row) => {
                const relationId = row.relation_id || row.id;
                const rowKey = `${row.session_scope ?? ''}:${row.session_key ?? ''}:${relationId}`;
                return h('div', { key: rowKey, style: { padding: '6px 0', borderTop: '1px dashed rgba(127,127,127,0.25)' } },
                  h('div', { style: { fontSize: '12.5px' } },
                    `${row.from_label || row.from} → [${row.type}] → ${row.to_label || row.to}`),
                  h('div', { style: styles.meta },
                    `权重 ${Number(row.weight).toFixed(2)}｜${row.verified === true ? t.relationVerified : t.relationUnverified}`
                      + (row.source ? `｜${row.source}` : '')
                      + (Array.isArray(row.evidence) && row.evidence.length > 0 ? `｜${row.evidence.join('；')}` : '')),
                  h('div', { style: { display: 'flex', gap: '6px', marginTop: '4px' } },
                    h('button', {
                      type: 'button', className: 'aim-btn', style: styles.button,
                      disabled: relationUi.busy === `verify:${relationId}`,
                      onClick: () => void relationUi.verify(row),
                    }, row.verified === true ? t.relationUnverify : t.relationVerify),
                    h('button', {
                      type: 'button', className: 'aim-btn', style: styles.button,
                      disabled: relationUi.busy === `forget:${relationId}`,
                      onClick: () => void relationUi.forget(row),
                    }, t.relationForget)));
              })),
          relationUi.concepts.length > 0
            ? h('div', { style: { marginTop: '8px' } },
              h('div', { style: { fontSize: '12.5px', fontWeight: 600 } }, t.conceptsTitle),
              ...relationUi.concepts.slice(0, 20).map((concept) => h('div', {
                key: `${concept.origin_scope ?? ''}:${concept.origin_key ?? ''}:${concept.id}`,
                style: { display: 'flex', alignItems: 'center', gap: '8px', padding: '4px 0', borderTop: '1px dashed rgba(127,127,127,0.25)' },
              },
              h('span', { style: { fontSize: '12.5px', flex: '1 1 auto' } },
                `${concept.name}${Array.isArray(concept.aliases) && concept.aliases.length > 0 ? `（${concept.aliases.join('/')}）` : ''}`
                  + (concept.description ? `｜${concept.description}` : '')),
              h('button', {
                type: 'button', className: 'aim-btn', style: styles.button,
                disabled: relationUi.busy === `concept:${concept.id}`,
                onClick: () => void relationUi.forgetConcept(concept),
              }, relationUi.busy === `concept:${concept.id}` ? '…' : t.conceptForget))))
            : h('p', { style: styles.hint }, t.conceptsEmpty),
          h('div', { style: { ...styles.actions, marginTop: '8px' } },
            h('input', {
              style: { ...styles.input, minWidth: '240px', flex: '1 1 240px' },
              placeholder: t.relatedPlaceholder,
              value: relationUi.relatedInput,
              onChange: (event) => relationUi.setRelatedInput(event.target.value),
              onKeyDown: (event) => {
                if (event.key === 'Enter') void relationUi.runRelated();
              },
            }),
            h('button', {
              type: 'button', className: 'aim-btn', style: styles.button,
              disabled: relationUi.busy === 'related' || relationUi.relatedInput.trim() === '',
              onClick: relationUi.runRelated,
            }, relationUi.busy === 'related' ? t.relatedSearching : t.relatedRun)),
          relationUi.related.length === 0
            ? (relationUi.relatedInput.trim() === '' ? null : h('p', { style: styles.hint }, t.relatedEmpty))
            : h('div', { style: { marginTop: '8px' } },
              h('div', { style: { fontSize: '12.5px', fontWeight: 600 } }, t.relatedResults),
              ...relationUi.related.slice(0, 10).map((row) => h('div', {
                key: `${row.origin_scope ?? ''}:${row.origin_key ?? ''}:${row.doc_id}`,
                style: { padding: '5px 0', borderTop: '1px dashed rgba(127,127,127,0.25)' },
              },
              h('div', { style: { fontSize: '12.5px' } },
                `[${row.category}] ${row.doc_id}（${row.origin_label || ''}｜score=${Number(row.score).toFixed(2)}`
                  + `${row.verified === true ? `｜${t.relationVerified}` : ''}${row.auto === true ? '｜auto' : ''}）`),
              h('div', { style: { fontSize: '12.5px', whiteSpace: 'pre-wrap' } }, String(row.text ?? '')),
              Array.isArray(row.evidence) && row.evidence.length > 0
                ? h('div', { style: styles.meta }, row.evidence.join('；'))
                : null)))),
        knowledge.length === 0
          ? h(Empty, { text: query.trim() === '' ? t.emptyKnowledge : t.emptyKnowledgeSearch })
          : h('div', { style: styles.list },
            ...knowledge.slice(0, listLimit).map((doc) => {
              const key = keyOf(doc.session_key, doc.doc_id);
              const selectionKey = knowledgeSelectionKey(doc);
              const modelClaim = doc.provenance === 'model' && doc.verified !== true;
              return h(LogRow, {
                key,
                rowKey: key,
                open: rowOpen(key),
                onToggle: toggleRow,
                leading: h('input', {
                  type: 'checkbox',
                  checked: selectedKnowledge.has(selectionKey),
                  onClick: (event) => event.stopPropagation(),
                  onChange: (event) => setSelectedKnowledge((prev) => {
                    const next = new Set(prev);
                    if (event.target.checked) next.add(selectionKey); else next.delete(selectionKey);
                    return next;
                  }),
                }),
                head: [
                  h('span', { key: 'id', style: { fontWeight: 600 } }, doc.doc_id),
                  h('span', { key: 'cat', style: badgeStyle('pending') }, doc.category),
                  h('span', {
                    key: 'prov',
                    style: badgeStyle(doc.provenance === 'user' ? 'pass' : (doc.verified === true ? 'pending' : 'fail')),
                  }, provenanceLabel(doc, t)),
                  doc.source === 'mcp'
                    ? h('span', { key: 'mcp', style: { ...badgeStyle('pending'), background: '#eef2ff', color: '#4338ca' } }, 'MCP')
                    : null,
                  (doc.changes_count ?? 0) > 0
                    ? h('span', {
                      key: 'updated',
                      style: { ...badgeStyle('pending'), background: '#eff6ff', color: '#1d4ed8', borderColor: '#93c5fd' },
                    }, `⤴ ${t.updated} ×${doc.changes_count}`)
                    : null,
                  modelClaim
                    ? h('span', {
                      key: 'claim',
                      style: { ...badgeStyle('pending'), background: '#fef3c7', color: '#92400e', borderColor: '#f59e0b' },
                    }, `⚠ ${t.modelClaim}`)
                    : null,
                  doc.source ? h('span', { key: 'src', style: badgeStyle('pending') }, doc.source) : null,
                  h('span', { key: 'hits', style: styles.meta }, `${t.diagHits}: ${doc.hits ?? 0}`),
                  h('span', { key: 'weight', style: styles.meta }, `${t.diagWeight}: ${Number(doc.weight ?? 0).toFixed(2)}`),
                  h('span', { key: 'confidence', style: styles.meta },
                    `${t.confidence}: ${Number(doc.confidence ?? 0.8).toFixed(2)}`),
                  Number(doc.revision ?? 1) > 1
                    ? h('span', { key: 'revision', style: badgeStyle('pending') }, `r${doc.revision}`)
                    : null,
                  (doc.tags ?? []).map((tag) => h('span', { key: `tag-${tag}`, style: styles.meta }, `#${tag}`)),
                  showSession && doc.session_label
                    ? h('span', { key: 'session', style: badgeStyle('pending') }, doc.session_label)
                    : null,
                  h('span', { key: 'time', style: { ...styles.meta, marginLeft: 'auto' } },
                    `${t.evidence}: ${doc.evidence_count ?? 0}｜${formatTime(doc.updated_at || doc.created_at)}`),
                ],
                preview: doc.text,
                children: [
                  modelClaim
                    ? h('p', { key: 'claim-hint', style: { ...styles.hint, color: '#92400e' } },
                      `⚠ ${t.modelClaimHint}`)
                    : null,
                  knowledgeEditingId === doc.doc_id
                    ? h('div', {
                      key: 'edit',
                      style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' },
                    },
                    h('input', {
                      style: { ...styles.input, flex: '1 1 320px' },
                      value: knowledgeDraft,
                      onChange: (event) => setKnowledgeDraft(event.target.value),
                    }),
                    h('button', {
                      type: 'button',
                      className: 'aim-btn',
                      style: styles.primary,
                      disabled: verifyingId === doc.doc_id || knowledgeDraft.trim() === '',
                      onClick: (event) => {
                        event.stopPropagation();
                        void editKnowledgeDoc(doc);
                      },
                    }, verifyingId === doc.doc_id ? t.saving : t.knowledgeSaveAndVerify),
                    h('button', {
                      type: 'button',
                      className: 'aim-btn',
                      style: styles.button,
                      onClick: (event) => {
                        event.stopPropagation();
                        setKnowledgeEditingId('');
                        setKnowledgeDraft('');
                      },
                    }, t.knowledgeCancel))
                    : null,
                  modelClaim && knowledgeEditingId !== doc.doc_id
                    ? h('button', {
                      key: 'edit-btn',
                      type: 'button',
                      className: 'aim-btn',
                      style: styles.button,
                      disabled: verifyingId === doc.doc_id,
                      onClick: (event) => {
                        event.stopPropagation();
                        setKnowledgeEditingId(doc.doc_id);
                        setKnowledgeDraft(doc.text);
                      },
                    }, t.knowledgeEdit)
                    : null,
                  modelClaim
                    ? h('button', {
                      key: 'verify',
                      type: 'button',
                      className: 'aim-btn',
                      style: styles.primary,
                      disabled: verifyingId === doc.doc_id,
                      onClick: (event) => {
                        event.stopPropagation();
                        verifyKnowledgeDoc(doc);
                      },
                    }, verifyingId === doc.doc_id ? t.verifying : t.verifyClaim)
                    : null,
                  doc.verified === true && doc.source === 'user-confirmed'
                    ? h('button', {
                      key: 'unverify',
                      type: 'button',
                      className: 'aim-btn',
                      style: styles.button,
                      disabled: verifyingId === doc.doc_id,
                      onClick: (event) => {
                        event.stopPropagation();
                        void unverifyKnowledgeDoc(doc);
                      },
                    }, t.verifyUndo)
                    : null,
                  h('button', {
                    key: 'open-file',
                    type: 'button',
                    className: 'aim-btn',
                    style: styles.button,
                    onClick: (event) => {
                      event.stopPropagation();
                      void callApi('/reveal', {
                        method: 'POST',
                        body: {
                          root: selectedRoot,
                          scope: doc.session_scope === 'shared' ? 'shared' : 'session',
                          session: doc.session_key || panelSession,
                          kind: 'knowledge',
                          id: doc.doc_id,
                        },
                      }).catch((openError) => setNotice({ kind: 'err', text: String(openError?.message ?? openError) }));
                    },
                  }, t.diagOpenFile),
                  h('a', {
                    href: `/ai-for-memory/api/record/download?${new URLSearchParams({
                      root: selectedRoot,
                      scope: doc.session_scope === 'shared' ? 'shared' : 'session',
                      session: doc.session_key || panelSession || '',
                      identity: currentPanelSessionId(),
                      kind: 'knowledge',
                      id: doc.doc_id,
                    }).toString()}`,
                    target: '_blank',
                    rel: 'noreferrer',
                    className: 'aim-btn',
                    style: { ...styles.button, textDecoration: 'none' },
                    onClick: (event) => event.stopPropagation(),
                  }, t.diagDownload),
                  h('button', {
                    key: 'delete',
                    type: 'button',
                    className: 'aim-btn',
                    style: {
                      ...styles.button,
                      color: deleteArmed === doc.doc_id ? colors.error : undefined,
                    },
                    onClick: (event) => {
                      event.stopPropagation();
                      void forgetKnowledgeDoc(doc);
                    },
                  }, deleteArmed === doc.doc_id ? t.confirmDelete : t.delete),
                  h('p', { key: 'text', style: styles.content }, doc.text),
                  h('div', {
                    key: 'why',
                    style: { marginTop: '4px', padding: '8px 10px', borderRadius: '6px', background: 'rgba(127,127,127,0.07)' },
                  },
                  h('div', { style: { fontWeight: 600, marginBottom: '3px' } }, t.whyRemembered),
                  h('p', { style: styles.hint },
                    `${t.whyProvenance}: ${provenanceLabel(doc, t)}`
                      + (doc.session_label ? `｜${t.source}: ${doc.session_label}` : '')),
                  h('p', { style: styles.hint }, `${t.whyEvidence}: ${doc.evidence_count ?? 0}`),
                  (doc.evidence ?? []).length > 0
                    ? h('div', { style: styles.hint }, ...[...doc.evidence].map((item, index) => h('div', {
                      key: `evidence-${index}`,
                      style: { marginLeft: '10px' },
                    }, `- ${item.kind || 'evidence'}${item.ref ? `：${item.ref}` : ''}`)))
                    : h('p', { style: styles.hint }, t.whyNoEvidence),
                  h('p', { style: styles.hint },
                    (doc.changes_count ?? 0) > 0
                      ? `${t.whyChanges}: ${doc.last_change_kind || 'text'}`
                        + (doc.last_change_at ? ` ${formatTime(doc.last_change_at)}` : '')
                        + (doc.last_change_before || doc.last_change_after
                          ? `｜${doc.last_change_before || '—'} → ${doc.last_change_after || '—'}`
                          : (doc.previous_text ? `｜${t.previousText}: ${doc.previous_text}` : ''))
                      : t.whyNoChanges),
                  h('p', { style: styles.hint },
                    `${t.whyUsage}: ${t.whyHits} ${doc.hits ?? 0}`
                      + `｜${t.whyWeight} ${Number(doc.weight ?? 0).toFixed(2)}`
                      + `｜${t.whyLastUsed} ${formatTime(doc.last_used_at) || '—'}`)),
                  doc.url ? h('p', { key: 'url', style: styles.hint }, `${t.sourceUrl}: ${doc.url}`) : null,
                ],
              });
            }),
            knowledge.length > listLimit ? moreRow('more-knowledge', knowledge.length) : null));
    } else if (tab === 'decisions') {
      // /state keeps review rows and the automatic activity log in separate
      // arrays so the list endpoint stays bounded. The page needs both:
      // using only `decisions` made the Routine section permanently empty.
      const rows = [...(data?.decisions ?? []), ...(data?.decisionsAuto ?? [])]
        .sort((left, right) => String(right.timestamp ?? '').localeCompare(String(left.timestamp ?? '')));
      const outcomeSummary = Object.entries(data?.decisionsByOutcome ?? {})
        .map(([outcome, count]) => `${outcome}=${count}`).join('｜');
      // Routine records are observed turn activity; risk records are the
      // reviewed aim_decide decisions. They stay in one layer but are shown
      // as two sections so the original review path keeps its own place.
      const isRoutine = (row) => row.outcome === 'observed' || row.kind === 'turn-activity';
      const routineRows = rows.filter(isRoutine);
      const riskRows = rows.filter((row) => !isRoutine(row));
      const routineTotal = data?.counts?.decisionsAuto ?? routineRows.length;
      const riskTotal = data?.counts?.decisions ?? riskRows.length;
      const decisionCard = (row) => {
        const key = keyOf(row.session_key, row.decision_id);
        return h(LogRow, {
          key,
          rowKey: key,
          open: rowOpen(key),
          onToggle: toggleRow,
          head: [
            h('span', { key: 'outcome', style: badgeStyle(row.outcome) }, row.outcome),
            h('span', { key: 'review', style: badgeStyle(row.reviewed ? 'pending' : 'approved') },
              row.reviewed
                ? t.decisionReviewed
                : (row.outcome === 'observed' ? t.decisionObserved : t.decisionAuto)),
            h('span', { key: 'approved', style: badgeStyle(row.approved ? 'approved' : 'rejected') },
              row.approved ? t.decisionApproved : t.decisionRejected),
            h('span', { key: 'risk', style: badgeStyle(row.risk_level) }, `${t.risk}: ${row.risk_level}`),
            showSession && row.session_label
              ? h('span', { key: 'session', style: badgeStyle('pending') }, row.session_label)
              : null,
            h('span', { key: 'time', style: { ...styles.meta, marginLeft: 'auto' } }, formatTime(row.timestamp)),
          ],
          preview: row.decision,
          children: [
            h('p', { key: 'decision', style: styles.content }, row.decision),
            row.reason ? h('p', { key: 'reason', style: styles.hint }, `${t.reason}: ${row.reason}`) : null,
            row.thesis || row.antithesis
              ? h('div', { key: 'thesis', style: styles.meta },
                row.thesis ? h('span', null, `${t.thesis}: ${row.thesis}`) : null,
                row.antithesis ? h('span', null, `${t.antithesis}: ${row.antithesis}`) : null)
              : null,
            row.irreversible !== null && row.irreversible !== undefined
              ? h('p', { key: 'gate', style: styles.hint },
                `${t.decisionGate}: ${row.irreversible ? t.decisionIrreversible : t.decisionReversible}`
                  + (row.recoverable_via ? `｜${t.decisionRecoverable}: ${row.recoverable_via}` : ''))
              : null,
          ],
        });
      };
      const decisionSection = (label, total, list, emptyText, moreKey) => h('div', { key: `section-${moreKey}` },
        h('p', { style: { ...styles.hint, margin: '0 0 4px', fontWeight: 600 } }, `${label}（${total}）`),
        list.length === 0
          ? h('p', { style: { ...styles.hint, margin: '0 0 8px' } }, emptyText)
          : h('div', { style: styles.list },
            ...list.slice(0, listLimit).map((row) => decisionCard(row)),
            list.length > listLimit ? moreRow(moreKey, list.length) : null));
      content = h('div', null,
        outcomeSummary !== ''
          ? h('p', { style: { ...styles.hint, margin: '0 0 8px' } }, `${t.decisionStats}: ${outcomeSummary}`)
          : null,
        decisionSection(t.decisionRoutine, routineTotal, routineRows, t.emptyRoutine, 'more-routine'),
        decisionSection(t.risk, riskTotal, riskRows, t.emptyDecisions, 'more-decisions'));
    } else if (tab === 'contexts') {
      const rows = data?.contexts ?? [];
      content = h('div', null,
        h('div', { style: { ...styles.actions, marginBottom: '8px' } },
          h('button', {
            type: 'button',
            className: 'aim-btn',
            style: styles.primary,
            disabled: toolBusy === 'context:save',
            onClick: () => runContextAction('save'),
          }, toolBusy === 'context:save' ? '…' : t.contextSave),
          h('button', {
            type: 'button',
            className: 'aim-btn',
            style: { ...styles.button, color: contextClearArmed ? colors.error : undefined },
            disabled: toolBusy === 'context:clear',
            onClick: () => runContextAction('clear'),
          }, contextClearArmed ? t.contextClearConfirm : t.contextClear),
          h('button', {
            type: 'button',
            className: 'aim-btn',
            style: { ...styles.button, color: contextPruneArmed ? colors.error : undefined },
            disabled: toolBusy === 'context:prune',
            onClick: () => runContextAction('prune'),
          }, contextPruneArmed ? t.contextPruneConfirm : t.contextPrune)),
        cappedNote(rows.length, counts.contexts),
        rows.length === 0
        ? h(Empty, { text: t.emptyContexts })
        : h('div', { style: styles.list },
          ...rows.slice(0, listLimit).map((row) => {
            const key = keyOf(row.session_key, row.context_id);
            const rowScope = row.session_scope === 'shared' ? 'shared' : 'session';
            const rawCount = Number(row.raw_count ?? 0);
            const turnLabel = row.turn_count === 0 && rawCount > 0
              ? `0 轮（含 ${rawCount} 个步骤）` : `${row.turn_count} 轮`;
            const meta = `第 ${row.turn_from}-${row.turn_to} 轮｜${turnLabel}｜${row.chars} 字符`;
            return h(LogRow, {
              key,
              rowKey: key,
              open: rowOpen(key),
              onToggle: toggleRow,
              actions: h('button', {
                type: 'button',
                className: 'aim-btn',
                style: { ...styles.primary, padding: '2px 8px', fontSize: '11.5px' },
                disabled: toolBusy === `context:${row.context_id}`,
                onClick: (event) => {
                  event.stopPropagation();
                  void restoreContextRow(row);
                },
              }, toolBusy === `context:${row.context_id}` ? '…' : t.contextRestore),
              head: [
                h('span', { key: 'id', style: { fontWeight: 600 } }, row.context_id),
                h('span', { key: 'label', style: badgeStyle('pending') }, row.label),
                showSession && row.session_label
                  ? h('span', { key: 'session', style: badgeStyle('pending') }, row.session_label)
                  : null,
                h('span', { key: 'time', style: { ...styles.meta, marginLeft: 'auto' } }, formatTime(row.created_at)),
              ],
              preview: `${meta}｜${clipPreview(row.text ?? '', 80)}`,
              children: [
                h('div', { key: 'meta', style: styles.meta },
                  h('span', null, `第 ${row.turn_from}-${row.turn_to} 轮`),
                  h('span', null, turnLabel),
                  h('span', null, `${row.chars} 字符`)),
                row.model_summary
                  ? h('p', { key: 'summary', style: styles.hint }, row.model_summary)
                  : null,
                row.text ? h('pre', { key: 'text', style: styles.pre }, row.text) : null,
                h('div', { key: 'files', style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
                  h('button', {
                    type: 'button',
                    className: 'aim-btn',
                    style: styles.button,
                    onClick: (event) => {
                      event.stopPropagation();
                      void callApi('/reveal', {
                        method: 'POST',
                        body: { root: selectedRoot, scope: rowScope, session: row.session_key || panelSession, kind: 'context', id: row.context_id },
                      }).catch((openError) => setNotice({ kind: 'err', text: String(openError?.message ?? openError) }));
                    },
                  }, t.diagOpenFile),
                  h('a', {
                    href: `/ai-for-memory/api/record/download?${new URLSearchParams({
                      root: selectedRoot, scope: rowScope, session: row.session_key || panelSession,
                      identity: currentPanelSessionId(),
                      kind: 'context', id: row.context_id,
                    }).toString()}`,
                    target: '_blank',
                    rel: 'noreferrer',
                    className: 'aim-btn',
                    style: { ...styles.button, textDecoration: 'none' },
                    onClick: (event) => event.stopPropagation(),
                  }, t.diagDownload),
                  h('a', {
                    href: `/ai-for-memory/api/record/download?${new URLSearchParams({
                      root: selectedRoot, scope: rowScope, session: row.session_key || panelSession,
                      identity: currentPanelSessionId(),
                      kind: 'context', id: row.context_id, format: 'markdown',
                    }).toString()}`,
                    target: '_blank',
                    rel: 'noreferrer',
                    className: 'aim-btn',
                    style: { ...styles.button, textDecoration: 'none' },
                    onClick: (event) => event.stopPropagation(),
                  }, t.contextExportMarkdown)),
              ],
            });
          }),
          rows.length > listLimit ? moreRow('more-contexts', rows.length) : null));
    } else if (tab === 'user') {
      const entries = userLayer?.entries ?? [];
      const stats = userLayer?.stats ?? data?.userProfile ?? null;
      const labels = t.userCategoryLabels ?? {};
      const viewerRows = (Array.isArray(conversationRows) ? conversationRows : [])
        .filter((row) => row.key !== panelSession && row.sessionId !== panelSession);
      const viewerLabel = (row) => (typeof conversationName === 'function'
        ? conversationName(row) : (row.label || row.name || row.title || row.key));
      const scopeOf = (row) => (row.scope === 'shared' ? 'shared' : row.scope === 'viewers' ? 'viewers' : 'session');
      content = h('div', null,
        h('p', { style: styles.hint }, t.userLayerHint),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', margin: '4px 0 8px' } },
          h('label', { style: { ...styles.label, flexDirection: 'row', alignItems: 'center', gap: '8px', margin: 0 } },
            t.userLayerDisplayRange,
            h('select', {
              style: { ...styles.input, width: 'auto', minWidth: '180px' },
              value: userLayerView === 'all' ? 'all' : 'visible',
              onChange: (event) => {
                setUserShareDraft(null);
                setUserLayerView(event.target.value === 'all' ? 'all' : 'visible');
              },
            },
            h('option', { value: 'visible' }, t.userLayerDisplayVisible),
            h('option', { value: 'all' }, t.userLayerDisplayAll)))),
        h('p', { style: styles.meta },
          `${stats?.count ?? entries.length} ${t.userLayerCount}`
          + ` · ${t.userLayerShared} ${stats?.shared?.count ?? userLayer?.counts?.shared ?? 0}`
          + ` · ${t.userLayerSession} ${stats?.session?.count ?? userLayer?.counts?.session ?? 0}`
          + ((stats?.viewers ?? userLayer?.counts?.viewers ?? 0) > 0
            ? ` · ${t.userLayerViewers} ${stats?.viewers ?? userLayer?.counts?.viewers ?? 0}` : '')
          + ((stats?.other ?? 0) > 0
            ? ` · ${t.userLayerOtherConversations ?? '其他对话'} ${stats.other}` : '')
          + ` · ${t.userLayerVerified} ${stats?.verified ?? 0}`),
        entries.length === 0
          ? h(Empty, { text: t.emptyUser })
          : h('div', { style: styles.list },
            ...entries.map((row) => {
              const scope = scopeOf(row);
              const readOnly = row.readOnly === true || row.foreign === true;
              const editingShare = userShareDraft?.id === row.id;
              const selectScope = editingShare ? 'viewers' : scope;
              const draftViewers = editingShare ? userShareDraft.viewers : (Array.isArray(row.viewers) ? row.viewers : []);
              const badgeText = row.foreign && scope === 'session'
                ? t.userLayerPrivateOther
                : scope === 'session'
                  ? t.userLayerSession
                  : scope === 'viewers' ? t.userLayerViewers : t.userLayerShared;
              const scopeOptions = [
                ['session', t.userLayerScopeSession],
                ['shared', t.userLayerScopeShared],
                ['viewers', t.userLayerScopeViewers],
              ];
              return h('div', { key: row.id, style: styles.row },
                h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
                  h('span', { style: badgeStyle(scope === 'session' ? 'pass' : 'pending') }, badgeText),
                  row.foreign && scope !== 'session' ? h('span', { style: badgeStyle('low') }, t.userLayerForeign) : null,
                  h('span', { style: badgeStyle('pending') }, labels[row.category] ?? row.category),
                  row.verified
                    ? null
                    : h('span', { style: badgeStyle('low') }, t.userLayerUnverified),
                  h('span', { style: { ...styles.meta, marginLeft: 'auto' } }, formatTime(row.updated_at))),
                h('div', { style: { marginTop: '3px' } }, row.text),
                row.foreign && row.ownerLabel
                  ? h('p', { style: styles.hint }, t.userLayerFromOwner.replace('{name}', row.ownerLabel))
                  : null,
                readOnly
                  ? null
                  : h('div', { style: { marginTop: '6px', display: 'flex', flexDirection: 'column', gap: '4px' } },
                    h('label', { style: { ...styles.label, maxWidth: '360px' } },
                      t.userLayerScopeLabel,
                      h('select', {
                        style: { ...styles.input, width: 'auto', minWidth: '220px' },
                        value: selectScope,
                        disabled: userLayerBusy !== '',
                        onChange: (event) => {
                          const nextScope = event.target.value;
                          if (nextScope === 'viewers') {
                            setUserShareDraft({ id: row.id, viewers: [...(row.viewers ?? [])] });
                            return;
                          }
                          setUserShareDraft((draft) => (draft?.id === row.id ? null : draft));
                          void actOnUserLayer('visibility', row, { visibility: nextScope, viewers: [] });
                        },
                      }, ...scopeOptions.map(([value, label]) => h('option', { key: value, value }, label)))),
                    selectScope === 'viewers'
                      ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                        h('span', { style: styles.label }, t.userLayerViewersPick),
                        viewerRows.length === 0
                          ? h('span', { style: styles.hint }, t.userLayerViewersEmpty)
                          : viewerRows.map((candidate) => {
                            const id = candidate.sessionId || candidate.key;
                            const checked = draftViewers.includes(id) || draftViewers.includes(candidate.key);
                            return h('label', {
                              key: candidate.key,
                              style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '13px' },
                            }, h('input', {
                              type: 'checkbox',
                              checked,
                              onChange: () => {
                                setUserShareDraft((draft) => {
                                  const base = draft?.id === row.id ? [...draft.viewers] : [...(row.viewers ?? [])];
                                  if (base.includes(id) || base.includes(candidate.key)) {
                                    return { id: row.id, viewers: base.filter((value) => value !== id && value !== candidate.key) };
                                  }
                                  return { id: row.id, viewers: [...base, id] };
                                });
                              },
                            }), h('span', null, viewerLabel(candidate)));
                          }),
                        h('button', {
                          type: 'button',
                          className: 'aim-btn',
                          style: { ...styles.primary, alignSelf: 'flex-start', marginTop: '4px' },
                          disabled: userLayerBusy !== '' || draftViewers.length === 0,
                          onClick: async () => {
                            const ok = await actOnUserLayer('visibility', row, {
                              visibility: 'viewers',
                              viewers: draftViewers,
                            });
                            if (ok) setUserShareDraft((draft) => (draft?.id === row.id ? null : draft));
                          },
                        }, userLayerBusy === `visibility:${row.id}` ? '…' : t.userLayerViewersSave))
                      : null),
                readOnly
                  ? null
                  : h('div', { style: { display: 'flex', gap: '6px', marginTop: '4px' } },
                    row.verified
                      ? null
                      : h('button', {
                        type: 'button', className: 'aim-btn', style: styles.button,
                        disabled: userLayerBusy !== '',
                        onClick: () => void actOnUserLayer('verify', row),
                      }, userLayerBusy === `verify:${row.id}` ? '…' : t.userLayerVerify),
                    h('button', {
                      type: 'button', className: 'aim-btn',
                      style: { ...styles.button, color: colors.error },
                      disabled: userLayerBusy !== '',
                      onClick: () => void actOnUserLayer('delete', row),
                    }, userLayerBusy === `delete:${row.id}` ? '…' : t.userLayerDelete)));
            })));
    }
    return content;
  }

  /** Overview tab; extracted from Dashboard so the tree is built only when the view is shown. */
  function OverviewView(props) {
    const {
      activeRow,
      buildRag,
      busy,
      conversationName,
      copyPath,
      counts,
      data,
      firstRun,
      formKnowledgeMode,
      formNetworkEnabled,
      goDiagnostics,
      goLayer,
      goSettings,
      injectionSourceText,
      layerTiles,
      liveCacheText,
      liveHitRateText,
      liveInjectionText,
      liveItem,
      liveLastClearText,
      liveLatencyText,
      livePendingText,
      livePrefetchText,
      liveProfileText,
      liveToolsText,
      liveTriggerText,
      networkBusy,
      overviewQuery,
      ragBusy,
      ragFormReady,
      ragNeedsIndex,
      recentStaging,
      reveal,
      runNetwork,
      searchFromOverview,
      selectedRoot,
      setOverviewQuery,
      statusPills,
    } = props;
  return h('div', { className: 'aim-fade-up', style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
      h('section', { style: styles.card },
        h('div', { style: styles.overviewToolbar },
          h('span', { style: styles.overviewPill }, `● ${t.overviewLocalPill}`),
          data?.contextMeasuredPercent === null || data?.contextMeasuredPercent === undefined
            ? h('span', { style: styles.overviewPill }, `${t.overviewContextUsage}: —`)
            : h('span', { style: styles.overviewPill },
              `${t.overviewContextUsage}: ${Number(data.contextMeasuredPercent).toFixed(1)}% / `
                + `${Number(data?.contextUsagePercent ?? 50)}%`),
          h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', marginLeft: 'auto' } },
            h('button', { type: 'button', className: 'aim-btn', style: styles.button, onClick: copyPath }, t.copy),
            h('button', { type: 'button', className: 'aim-btn', style: styles.button, disabled: busy, onClick: reveal }, t.reveal),
            h('button', { type: 'button', className: 'aim-btn', style: styles.button, onClick: goDiagnostics }, t.navDiagnostics),
            h('button', { type: 'button', className: 'aim-btn', style: styles.primary, onClick: () => goSettings() }, t.openSettings))),
        h('div', { style: { display: 'flex', alignItems: 'baseline', gap: '8px', flexWrap: 'wrap' } },
          h('h3', { style: { ...styles.cardTitle, margin: 0 } },
            activeRow ? (conversationName(activeRow) || t.overviewSession) : t.overviewSessionEmpty),
          h('span', { style: styles.hint }, `${t.overviewRoot}：${selectedRoot || '—'}`)),
        h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
          statusPills.map((text) => h('span', { key: text, style: styles.overviewPill }, text))),
        ragNeedsIndex
          ? h('p', { style: { ...styles.hint, color: colors.warn, margin: '8px 0 0' } }, t.ragIndexMissingBanner)
          : null,
        firstRun
          ? h('p', { style: { ...styles.hint, margin: '8px 0 0' } }, t.onboardingHint)
          : null),

      h('section', { style: styles.card },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          h('h3', { style: styles.cardTitle }, t.overviewCards),
          h('span', { style: styles.hint }, t.navLayersHint)),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '10px' } }, layerTiles.map((item) => h('button', {
          key: item.id,
          type: 'button',
          className: 'aim-stat-card',
          style: { ...styles.tile, textAlign: 'left', cursor: 'pointer', font: 'inherit', color: 'inherit' },
          onClick: () => goLayer(item.id),
        },
        h('span', { style: styles.tileLabel }, item.label),
        h('span', { style: styles.tileValue }, String(item.value ?? 0)),
        h('span', { style: { ...styles.hint, fontSize: '11px', marginTop: '-2px' } }, t.layerShort?.[item.id] ?? ''))))),

      h('div', { className: 'aim-overview-grid', style: styles.overviewGrid },
        h('section', { style: styles.card },
          h('div', { style: { display: 'flex', alignItems: 'center' } },
            h('h3', { style: styles.cardTitle }, t.overviewRecent),
            h('button', {
              type: 'button', className: 'aim-btn', style: { ...styles.button, marginLeft: 'auto', padding: '2px 9px', fontSize: '11.5px' },
              onClick: () => goLayer('staging'),
            }, t.viewAll)),
          recentStaging.length === 0
            ? h(Empty, { text: t.overviewNoRecent })
            : h('div', { style: styles.list }, recentStaging.map((row) => h('div', {
              key: row.dedup_id,
              style: { ...styles.row, padding: '7px 9px' },
            },
            h('div', { style: styles.rowHead },
              row.kind ? h('span', { style: badgeStyle('pending') }, row.kind) : null,
              row.category ? h('span', { style: badgeStyle('pending') }, row.category) : null,
              h('span', { style: { ...styles.meta, marginLeft: 'auto' } }, formatTime(row.timestamp))),
            h('p', { style: styles.logPreview }, clipPreview(row.content, 150)))))),
        h('section', { style: styles.card },
          h('div', { style: { display: 'flex', alignItems: 'center' } },
            h('h3', { style: styles.cardTitle }, t.overviewRemembered),
            h('button', {
              type: 'button', className: 'aim-btn', style: { ...styles.button, marginLeft: 'auto', padding: '2px 9px', fontSize: '11.5px' },
              onClick: () => goLayer('knowledge'),
            }, t.viewKnowledge)),
          (data?.knowledge ?? []).length === 0
            ? h(Empty, { text: t.overviewRememberedEmpty })
            : h('div', { style: styles.list }, (data.knowledge ?? []).slice(0, 3).map((doc) => h('div', {
              key: doc.doc_id,
              style: { ...styles.row, padding: '7px 9px' },
            },
            h('div', { style: styles.rowHead },
              h('span', { style: badgeStyle('pending') }, doc.category),
              h('span', {
                style: badgeStyle(doc.provenance === 'user' ? 'pass' : (doc.verified === true ? 'pending' : 'fail')),
              }, provenanceLabel(doc, t)),
              h('span', { style: { ...styles.meta, marginLeft: 'auto' } }, formatTime(doc.updated_at || doc.created_at))),
            h('p', { style: styles.logPreview }, clipPreview(doc.text, 140)))))),
      ),

      h('section', { style: styles.card },
        h('h3', { style: styles.cardTitle }, t.overviewHealth),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '8px' } },
          liveItem(t.livePending, livePendingText),
          liveItem(t.liveLastClear, liveLastClearText),
          liveItem(t.livePrefetch, livePrefetchText),
          liveItem(t.liveTrigger, liveTriggerText),
          liveItem(t.liveHitRate, liveHitRateText),
          liveItem(t.liveLatency, liveLatencyText),
          liveItem(t.liveInjection, liveInjectionText),
          liveItem(t.liveInjectionSources, injectionSourceText),
          liveItem(t.liveCache, liveCacheText),
          liveItem(t.liveTools, liveToolsText, { gridColumn: '1 / -1' }),
          liveItem(t.liveProfile, liveProfileText, { gridColumn: '1 / -1' }))),


      h('section', { style: styles.card },
        h('h3', { style: styles.cardTitle }, t.overviewSearchTitle),
        h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
          h('input', {
            style: { ...styles.input, ...styles.overviewSearch },
            placeholder: t.overviewSearchPlaceholder,
            value: overviewQuery,
            onChange: (event) => setOverviewQuery(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Enter') searchFromOverview(); },
          }),
          h('button', { type: 'button', className: 'aim-btn', style: styles.button, onClick: searchFromOverview }, t.overviewSearch)),
        h('p', { style: styles.hint }, t.overviewSearchHint),
        h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
          h('button', { type: 'button', className: 'aim-btn', style: styles.button, onClick: () => goLayer('knowledge') }, `${t.tabKnowledge} · ${counts.knowledge ?? 0}`),
          h('button', { type: 'button', className: 'aim-btn', style: styles.button, onClick: () => goLayer('contexts') }, `${t.tabContexts} · ${counts.contexts ?? 0}`),
            h('button', { type: 'button', className: 'aim-btn', style: styles.button, onClick: () => goSettings('retrieval') }, t.retrievalTitle),
          h('button', { type: 'button', className: 'aim-btn', style: styles.button, onClick: () => goSettings('network') }, t.settingsNetwork),
          formKnowledgeMode !== 'local' && ragFormReady
            ? h('button', {
              type: 'button', className: 'aim-btn', style: styles.button,
              disabled: ragBusy, onClick: () => buildRag(false),
            }, ragBusy ? t.ragBuilding : t.ragBuild)
            : null,
          formNetworkEnabled
            ? h('button', {
              type: 'button', className: 'aim-btn', style: styles.button,
              disabled: networkBusy, onClick: () => runNetwork('push'),
            }, networkBusy ? t.networkBusy : t.networkUpload)
            : null)),

      h('details', { style: styles.overviewNote },
        h('summary', { style: styles.summary }, t.overviewContextBehavior),
        h('p', { style: { ...styles.hint, marginTop: '6px' } },
          t.overviewContextBehaviorText
            .replace('{n}', String(data?.contextUsagePercent ?? 50))
            .replace('{k}', String(data?.keepRecentTurns ?? 2)))),
      h('p', { style: { ...styles.hint, margin: 0 } },
        `${t.overviewGenerated}：${formatTime(data?.generatedAt)}`));
  }

  /** Diagnostics tab; extracted from Dashboard so the tree is built only when the view is shown. */
  function DiagnosticsView(props) {
    const {
      bulkBusy,
      bulkConversations,
      data,
      diagAudit,
      diagConversations,
      diagHealthRows,
      diagUsage,
      hitRateCard,
      injectionDiag,
      openRecord,
      panelSession,
      pluginHealthRows,
      scope,
      securityCheck,
      selectedConversations,
      selectedRoot,
      sessionLogCard,
      setSelectedConversations,
      setSnapshotCompare,
      snapshotCompare,
      storageHealth,
      workerModeLabel,
      workerRows,
      workers,
    } = props;
  return h('div', { className: 'aim-fade-up', style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
      h('details', { style: styles.card, open: true, },
        h('summary', { style: styles.summary }, t.diagHealth),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(220px,1fr))', gap: '6px' } },
          diagHealthRows.map(([label, value]) => h('div', {
            key: label,
            style: { display: 'flex', gap: '8px', fontSize: '12px', padding: '3px 0' },
          },
          h('span', { style: { color: colors.secondary, flex: '0 0 96px' } }, label),
          h('span', { style: { ...styles.mono, overflowWrap: 'anywhere' } }, String(value)))))),
      h('details', { style: styles.card, open: pluginHealthRows.length > 0 },
        h('summary', { style: styles.summary }, `${t.diagPluginHealth}${pluginHealthRows.length > 0 ? ` · ${pluginHealthRows.length}` : ''}`),
        h('p', { style: styles.hint }, t.diagPluginHealthHint),
        pluginHealthRows.length === 0
          ? h(Empty, { text: t.diagPluginHealthEmpty })
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            ...pluginHealthRows.slice().reverse().map((row, index) => h('div', {
              key: `${row.at}-${row.code}-${index}`,
              style: { display: 'flex', gap: '8px', flexWrap: 'wrap', fontSize: '12px', padding: '3px 0', borderTop: index === 0 ? 'none' : `1px solid ${colors.border}` },
            },
            h('span', { style: { flex: '0 0 120px', color: colors.error } }, row.code),
            h('span', { style: { ...styles.mono, overflowWrap: 'anywhere' } }, row.detail || '—'),
            row.at ? h('span', { style: styles.meta }, formatTime(row.at)) : null)))),
      workers === null ? null : h('details', { style: styles.card, open: true },
        h('summary', { style: styles.summary }, `${t.diagWorkers} · ${workerModeLabel}`),
        h('p', { style: styles.hint }, t.diagWorkersHint),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(220px,1fr))', gap: '6px' } },
          workerRows.map(([label, value]) => h('div', {
            key: label,
            style: { display: 'flex', gap: '8px', fontSize: '12px', padding: '3px 0' },
          },
          h('span', { style: { color: colors.secondary, flex: '0 0 96px' } }, label),
          h('span', { style: { ...styles.mono, overflowWrap: 'anywhere' } }, String(value)))))),
      injectionDiag === null ? null : h('details', { style: styles.card },
        h('summary', { style: styles.summary }, `${t.diagInjection} · ${injectionDiag.samples ?? 0} ${t.diagInjectionSamples}`),
        h('p', { style: styles.hint }, t.diagInjectionHint),
        injectionDiag.samples === 0
          ? h(Empty, { text: t.diagInjectionNoData })
          : h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(180px,1fr))', gap: '6px', marginBottom: '8px' } },
            h('div', { style: styles.tile }, h('span', { style: styles.tileLabel }, t.diagInjectionLast), h('span', { style: styles.tileValue }, `${injectionDiag.last?.tokens ?? 0} tokens`), h('span', { style: styles.hint }, `${injectionDiag.last?.chars ?? 0} chars · ${injectionDiag.last?.blocks ?? 0} blocks`)),
            h('div', { style: styles.tile }, h('span', { style: styles.tileLabel }, t.diagInjectionP95), h('span', { style: styles.tileValue }, `${injectionDiag.tokens?.p95 ?? '—'} tokens`), h('span', { style: styles.hint }, `max ${injectionDiag.tokens?.max ?? '—'}`)),
            h('div', { style: styles.tile }, h('span', { style: styles.tileLabel }, t.diagInjectionTotal), h('span', { style: styles.tileValue }, `${injectionDiag.tokens?.total ?? 0}`), h('span', { style: styles.hint }, `avg ${injectionDiag.tokens?.avg ?? 0}`)),
            h('div', { style: styles.tile }, h('span', { style: styles.tileLabel }, t.diagInjectionZero), h('span', { style: styles.tileValue }, `${injectionDiag.zeroTurns ?? 0}`))),
        h('h4', { style: { margin: '10px 0 4px' } }, t.diagInjectionRecent),
        h('div', { style: styles.list },
          ...(injectionDiag.recent ?? []).slice().reverse().slice(0, 12).map((row) => h('div', { key: `${row.turn}-${row.at}`, style: styles.row },
            h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
              h('span', { style: { fontFamily: 'ui-monospace, monospace', fontSize: '11.5px' } }, `T${row.turn ?? '—'} · ${row.tokens ?? 0} tokens`),
              h('span', { style: styles.meta }, `${row.chars ?? 0} chars · ${row.blocks ?? 0} blocks`),
              row.at ? h('span', { style: styles.meta }, formatTime(row.at)) : null),
            h('div', { style: { ...styles.meta, marginTop: '2px' } },
              Object.entries(row.bySource ?? {}).filter(([, source]) => Number(source?.tokens) > 0)
                .map(([source, value]) => `${source} ${value.tokens}`).join(' · ') || '—'))))),

      h('details', { style: styles.card, open: storageHealth !== null && storageHealth.healthy !== true, },
        h('summary', { style: styles.summary }, t.diagStorageIssues),
        h('p', { style: styles.hint }, t.diagStorageIssuesHint),
        storageHealth === null
          ? h(Empty, { text: t.diagUnavailable })
          : (storageHealth.issues ?? []).length === 0
            ? h(Empty, { text: t.diagStorageNoIssues })
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
              ...(storageHealth.issues ?? []).slice(0, 30).map((issue, index) => h('div', {
                key: `${issue.code}-${issue.path}-${index}`,
                style: { padding: '4px 0', borderTop: index === 0 ? 'none' : `1px solid ${colors.border}` },
              },
              h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
                h('span', { style: { color: issue.severity === 'critical' ? colors.error : colors.secondary, fontSize: '12px', fontWeight: 600 } },
                  issue.severity === 'critical' ? t.diagUnavailable : t.diagAvailable),
                h('span', { style: { ...styles.mono, fontSize: '11.5px' } }, `${issue.code} · ${issue.path}`)),
              h('div', { style: { ...styles.meta, marginTop: '2px' } }, issue.message),
              issue.hint ? h('div', { style: { ...styles.meta, marginTop: '2px' } }, issue.hint) : null)))),
      h('details', { style: styles.card, open: true, },
        h('summary', { style: styles.summary }, t.diagSecurityTitle),
        h('p', { style: styles.hint }, t.diagSecurityHint),
        securityCheck === null
          ? h(Empty, { text: t.diagSecurityEmpty })
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            h('p', { style: { ...styles.hint, color: securityCheck.ok ? colors.success : colors.error, margin: '0 0 4px' } },
              securityCheck.ok ? t.diagSecurityOk : t.diagSecurityFail),
            ...securityCheck.checks.map((check) => h('div', {
              key: check.id,
              style: { display: 'flex', gap: '8px', fontSize: '12px', padding: '3px 0', borderTop: `1px solid ${colors.border}` },
            },
            h('span', { style: { flex: '0 0 120px', color: check.ok ? colors.success : colors.error } },
              check.ok ? t.diagAvailable : t.diagUnavailable),
            h('span', { style: { ...styles.mono, overflowWrap: 'anywhere' } }, `${check.id}：${check.detail}`))))),
      hitRateCard,
      sessionLogCard(false),
      h('details', { style: styles.card, },
        h('summary', { style: styles.summary }, t.diagUsage),
        h('p', { style: styles.hint }, t.diagUsageHint),
        diagUsage.length === 0
          ? h(Empty, { text: t.diagNoUsage })
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
            diagUsage.slice(0, 60).map((row) => h('div', {
              key: `${row.scope}:${row.session}:${row.doc_id}`,
              style: { display: 'flex', alignItems: 'center', gap: '7px', padding: '4px 0', borderTop: `1px solid ${colors.border}`, fontSize: '12px' },
            },
            h('span', { style: { ...styles.mono, flex: '0 0 88px', color: colors.secondary } }, row.count === 0 ? t.diagDead : `${t.diagHits} ${row.count}`),
            h('span', { style: { ...styles.mono, flex: '0 0 54px' } }, Number(row.weight).toFixed(2)),
            h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: row.text }, row.text),
            h('button', {
              type: 'button', className: 'aim-btn', style: { ...styles.button, padding: '1px 7px', fontSize: '11px' },
              onClick: () => openRecord('knowledge', row.doc_id, row.scope, row.session),
            }, t.diagOpenFile))))),
      h('details', { style: styles.card, },
        h('summary', { style: styles.summary }, t.diagConversations),
        h('div', { style: { display: 'flex', gap: '6px', marginBottom: '6px' } },
          h('button', { type: 'button', className: 'aim-btn', style: styles.button, disabled: bulkBusy !== '' || selectedConversations.size === 0, onClick: () => bulkConversations('open') }, t.diagBulkOpen),
          h('button', { type: 'button', className: 'aim-btn', style: styles.button, disabled: bulkBusy !== '' || selectedConversations.size === 0, onClick: () => bulkConversations('close') }, t.diagBulkClose),
          h('span', { style: { ...styles.hint, marginLeft: 'auto' } }, `${selectedConversations.size}/${diagConversations.length}`)),
        diagConversations.length === 0
          ? h(Empty, { text: t.diagNoConversations })
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
            diagConversations.map((row) => h('label', {
              key: row.key,
              style: { display: 'flex', alignItems: 'center', gap: '7px', padding: '3px 0', borderTop: `1px solid ${colors.border}`, fontSize: '12px' },
            },
            h('input', {
              type: 'checkbox',
              checked: selectedConversations.has(row.key),
              onChange: (event) => setSelectedConversations((prev) => {
                const next = new Set(prev);
                if (event.target.checked) next.add(row.key); else next.delete(row.key);
                return next;
              }),
            }),
            h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, row.label || row.session_id || row.key),
            h('span', { style: { ...styles.mono, color: colors.secondary } }, `${row.public ? 'open' : 'closed'} · ${formatBytes(row.bytes)}`))))),
      h('details', { style: styles.card, },
        h('summary', { style: styles.summary }, t.diagAudit),
        diagAudit.length === 0
          ? h(Empty, { text: t.diagNoAudit })
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
            diagAudit.slice(0, 60).map((row, index) => h('div', {
              key: `${row.at}:${index}`,
              style: { display: 'flex', gap: '7px', fontSize: '12px', padding: '3px 0', borderTop: `1px solid ${colors.border}` },
            },
            h('span', { style: { ...styles.mono, flex: '0 0 132px', color: colors.secondary } }, formatTime(row.at)),
            h('span', { style: { flex: '0 0 150px' } }, row.action),
            h('span', { style: { ...styles.mono, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: row.detail }, row.detail))))),
      h('details', { style: styles.card, },
        h('summary', { style: styles.summary }, t.diagCompare),
        h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
          h('select', { style: styles.input, value: snapshotCompare.left, onChange: (event) => setSnapshotCompare((prev) => ({ ...prev, left: event.target.value, result: null })) },
            h('option', { value: '' }, t.diagCompareLeft),
            (data?.snapshots ?? []).map((row) => h('option', { key: row.snapshot_id, value: row.snapshot_id }, row.snapshot_id))),
          h('select', { style: styles.input, value: snapshotCompare.right, onChange: (event) => setSnapshotCompare((prev) => ({ ...prev, right: event.target.value, result: null })) },
            h('option', { value: '' }, t.diagCompareRight),
            (data?.snapshots ?? []).map((row) => h('option', { key: row.snapshot_id, value: row.snapshot_id }, row.snapshot_id))),
          h('button', {
            type: 'button', className: 'aim-btn', style: styles.button,
            disabled: snapshotCompare.left === '' || snapshotCompare.right === '',
            onClick: async () => {
              try {
                const leftRow = (data?.snapshots ?? []).find((row) => row.snapshot_id === snapshotCompare.left);
                const compareScope = scope?.kind === 'all'
                  ? 'all'
                  : leftRow?.session_scope === 'shared' ? 'shared' : 'session';
                const result = await callApi('/snapshot/compare', {
                  method: 'POST',
                  body: {
                    root: selectedRoot,
                    scope: compareScope,
                    session: compareScope === 'session'
                      ? (leftRow?.session_id || leftRow?.session_key || panelSession)
                      : undefined,
                    left: snapshotCompare.left,
                    right: snapshotCompare.right,
                  },
                });
                setSnapshotCompare((prev) => ({ ...prev, result, error: '' }));
              } catch (compareError) {
                setSnapshotCompare((prev) => ({ ...prev, result: null, error: String(compareError?.message ?? compareError) }));
              }
            },
          }, t.diagCompareRun)),
        snapshotCompare.error ? h('p', { style: { color: colors.error } }, snapshotCompare.error) : null,
        snapshotCompare.result
          ? h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', marginTop: '8px' } },
            h('pre', { style: styles.pre }, JSON.stringify(snapshotCompare.result.left?.state ?? {}, null, 2)),
            h('pre', { style: styles.pre }, JSON.stringify(snapshotCompare.result.right?.state ?? {}, null, 2)))
          : null));
  }

  /** Settings tab: nav, conversation scope and all settings sections. */
  function SettingsView(props) {
    const {
      applyLocalModel,
      askBusy,
      askDocs,
      askResult,
      askText,
      buildRag,
      cloudBusy,
      cloudCurrent,
      cloudDraft,
      cloudLimitKey,
      cloudModels,
      cloudNotice,
      cloudProviders,
      conversationName,
      conversationRows,
      counts,
      data,
      engineModelOptions,
      externalProbing,
      externalStatus,
      formAllowLocalValidatorWrite,
      formArchiveExternal,
      formAutoDecisionLog,
      formAutoDecisionRetention,
      formAutoKnowledge,
      formKnowledgeReviewQueue,
      formAutoKnowledgeLimit,
      formAutoSnapshot,
      formBackupRetention,
      formBm25B,
      formBm25K1,
      formCapabilityApi,
      formCapabilityExport,
      formCapabilityForget,
      formCapabilityMcp,
      formCapabilityRepair,
      formContextExternal,
      formContextExternalTimeout,
      formContextRetention,
      formDecisionRetention,
      formDefaultPublic,
      formDir,
      formEmbedBase,
      formEmbedKey,
      formEmbedModel,
      formEngineLifecycle,
      formEnginePreferredChat,
      formEnginePreferredEmbedding,
      formEnginePreferredRerank,
      formEngineStartCount,
      formEngineStartupTimeout,
      formExternalBase,
      formExternalKey,
      formExternalModel,
      formExternalTimeout,
      formState,
      formKeepRecent,
      formKeepSteps,
      formKnowledgeExternal,
      formKnowledgeMode,
      formLibraryCacheBytes,
      formLibraryCacheMinBytes,
      formLibraryCacheMinEntries,
      formLlmRewrite,
      formLocalLlamaServer,
      formLocalModelsRoot,
      formLocalRerank,
      formMaxClearChars,
      formMaxClearTurns,
      formMaxContent,
      formMaxContext,
      formMaxExportBytes,
      formMaxSnapshotBytes,
      formMaxTokens,
      formMcpEnabled,
      formMcpToken,
      formMcpTools,
      formMemoryTrigger,
      formMinClearChars,
      formMode,
      formName,
      formNetworkEnabled,
      formNetworkAuto,
      formNetworkAutoInterval,
      formNetworkGroup,
      formNetworkPaths,
      formNetworkRemote,
      formNetworkRole,
      formPrefetchContexts,
      formPrefetchDocs,
      formPrefetchEnabled,
      formPrefetchMiB,
      formPreset,
      formPublic,
      formQueryExpand,
      formRawBudgetBytes,
      formRecencyGapFill,
      formRecencyWeight,
      formRedactSecrets,
      formRequestAnchor,
      formRerankBase,
      formRerankKey,
      formRerankModel,
      formResetCooldown,
      formResetsPerTurn,
      formRestoreMax,
      formRestoreReasoning,
      formRetrievalMode,
      formRetrievalOverrides,
      formReviewHighRiskOnly,
      formRoot,
      formRounds,
      formSnapshotEvery,
      formSnapshotMax,
      formStagingRetention,
      formStorage,
      formSweepGrace,
      formSweepMax,
      formThreshold,
      formToolsMode,
      formEnabledTools,
      setFormEnabledTools,
      formDisabledFeatures,
      setFormDisabledFeatures,
      formTopK,
      formTopical,
      formTriggerBudget,
      formTriggerCue,
      formTriggerError,
      formTriggerMaxHits,
      formTriggerWrite,
      formTtlDays,
      formUsage,
      formUserProfileChars,
      formUserProfileDefaultScope,
      formUserProfileInject,
      formViewers,
      formWorkerMode,
      hasEmbedKey,
      hasExternalKey,
      hasRerankKey,
      importSkillFromPanel,
      isSettings,
      llamaBinary,
      llamaColumns,
      llamaCtx,
      llamaExtra,
      llamaKind,
      llamaModelId,
      llamaModelPath,
      llamaModels,
      llamaPooling,
      llamaPort,
      llamaSelected,
      llamaTimeout,
      loadSkills,
      localCtxDrafts,
      localModelBusy,
      localPathsBusy,
      mcpHasToken,
      mcpTokenFile,
      mcpUrl,
      mountSkillRoot,
      namePlaceholder,
      networkBusy,
      networkStatus,
      ragBusy,
      ragFormReady,
      ragIndex,
      readSkillFromPanel,
      removeCloudProvider,
      removeSkillFromPanel,
      retentionBusy,
      rotateMcpToken,
      runAskAction,
      runNetwork,
      runRetentionCleanup,
      saveCloudLimit,
      saveCloudProvider,
      saveConfig,
      saveConversation,
      saveLlamaConfig,
      saveLocalCtx,
      saveLocalKind,
      saveLocalPaths,
      saveNetwork,
      saving,
      selectCloudModel,
      selectedSession,
      sessionSaving,
      setAskDocs,
      setAskText,
      setCloudDraft,
      setCloudLimitKey,
      setCloudModels,
      setFormAllowLocalValidatorWrite,
      setFormArchiveExternal,
      setFormAutoDecisionLog,
      setFormAutoDecisionRetention,
      setFormAutoKnowledge,
      setFormKnowledgeReviewQueue,
      setFormAutoKnowledgeLimit,
      setFormAutoSnapshot,
      setFormBackupRetention,
      setFormBm25B,
      setFormBm25K1,
      setFormCapabilityApi,
      setFormCapabilityExport,
      setFormCapabilityForget,
      setFormCapabilityMcp,
      setFormCapabilityRepair,
      setFormContextExternal,
      setFormContextExternalTimeout,
      setFormContextRetention,
      setFormDecisionRetention,
      setFormDefaultPublic,
      setFormDir,
      setFormEmbedBase,
      setFormEmbedKey,
      setFormEmbedModel,
      setFormEngineLifecycle,
      setFormEnginePreferredChat,
      setFormEnginePreferredEmbedding,
      setFormEnginePreferredRerank,
      setFormEngineStartCount,
      setFormEngineStartupTimeout,
      setFormExternalBase,
      setFormExternalKey,
      setFormExternalModel,
      setFormExternalTimeout,
      setFormKeepRecent,
      setFormKeepSteps,
      setFormKnowledgeExternal,
      setFormLibraryCacheBytes,
      setFormLibraryCacheMinBytes,
      setFormLibraryCacheMinEntries,
      setFormLlmRewrite,
      setFormLocalLlamaServer,
      setFormLocalModelsRoot,
      setFormLocalRerank,
      setFormMaxClearChars,
      setFormMaxClearTurns,
      setFormMaxContent,
      setFormMaxContext,
      setFormMaxExportBytes,
      setFormMaxSnapshotBytes,
      setFormMaxTokens,
      setFormMcpEnabled,
      setFormMcpToken,
      setFormMcpTools,
      setFormMemoryTrigger,
      setFormMinClearChars,
      setFormMode,
      setFormName,
      setFormNetworkEnabled,
      setFormNetworkAuto,
      setFormNetworkAutoInterval,
      setFormNetworkGroup,
      setFormNetworkRemote,
      setFormNetworkRole,
      setFormPrefetchContexts,
      setFormPrefetchDocs,
      setFormPrefetchEnabled,
      setFormPrefetchMiB,
      setFormPreset,
      setFormPublic,
      setFormQueryExpand,
      setFormRawBudgetBytes,
      setFormRecencyGapFill,
      setFormRecencyWeight,
      setFormRedactSecrets,
      setFormRequestAnchor,
      setFormRerankBase,
      setFormRerankKey,
      setFormRerankModel,
      setFormResetCooldown,
      setFormResetsPerTurn,
      setFormRestoreMax,
      setFormRestoreReasoning,
      setFormRetrievalMode,
      setFormRetrievalOverrides,
      setFormReviewHighRiskOnly,
      setFormRoot,
      setFormRounds,
      setFormSnapshotEvery,
      setFormSnapshotMax,
      setFormStagingRetention,
      setFormStorage,
      setFormSweepGrace,
      setFormSweepMax,
      setFormThreshold,
      setFormToolsMode,
      setFormTopK,
      setFormTopical,
      setFormTriggerBudget,
      setFormTriggerCue,
      setFormTriggerError,
      setFormTriggerMaxHits,
      setFormTriggerWrite,
      setFormTtlDays,
      setFormUsage,
      setFormUserProfileChars,
      setFormUserProfileDefaultScope,
      setFormUserProfileInject,
      setFormViewers,
      setFormWorkerMode,
      setLlamaBinary,
      setLlamaCtx,
      setLlamaExtra,
      setLlamaKind,
      setLlamaModelId,
      setLlamaModelPath,
      setLlamaPooling,
      setLlamaPort,
      setLlamaTimeout,
      setLocalCtxDrafts,
      selectSettingsSection,
      setSkillImportName,
      setSkillImportSource,
      setSkillRootInput,
      settingsGroups,
      settingsSection,
      settingsSections,
      skillBusy,
      skillCatalog,
      skillImportName,
      skillImportSource,
      skillNotice,
      skillRead,
      skillRootInput,
      startLlamaModel,
      stopLlamaModel,
      stopLocalEngine,
      testCloudProvider,
      testExternal,
      toggleNetworkPath,
      toggleSkillFromPanel,
      unmountSkillRoot,
    } = props;
    if (!isSettings) return null;
    const capabilityRow = (label, value, setter) => h('div', { style: styles.modeRow },
      h('span', { style: { fontSize: '13px', fontWeight: 600 } }, label),
      h('button', {
        type: 'button', role: 'switch', 'aria-checked': value === true,
        className: 'aim-switch',
        style: { ...styles.switchOption, ...(value === true ? styles.switchOptionOn : {}) },
        onClick: () => setter(true),
      }, t.switchOn),
      h('button', {
        type: 'button', role: 'switch', 'aria-checked': value !== true,
        className: 'aim-switch',
        style: { ...styles.switchOption, ...(value !== true ? styles.switchOptionOn : {}) },
        onClick: () => setter(false),
      }, t.switchOff));
    return h('div', { className: 'aim-settings-shell', style: styles.settingsShell },
      h('nav', {
        className: 'aim-settings-nav',
        style: styles.settingsNav,
        'aria-label': t.settingsTitle,
      },
      ...settingsGroups.map((group) => h('div', {
        key: group.title,
        className: 'aim-settings-group',
        style: styles.settingsNavGroup,
      },
      h('div', { style: styles.navGroupTitle }, group.title),
      ...group.items.map((id) => {
        const item = settingsSections.find((row) => row.id === id);
        if (!item) return null;
        return h('button', {
          key: item.id,
          type: 'button',
          className: 'aim-btn',
          'aria-current': settingsSection === item.id ? 'page' : undefined,
          style: {
            ...styles.settingsNavItem,
            ...(settingsSection === item.id ? styles.settingsNavItemOn : {}),
          },
          onClick: (event) => {
            event.currentTarget.blur();
            selectSettingsSection(item.id);
          },
        }, item.label);
      })))),
      h('div', { className: 'aim-settings-body', style: styles.settingsBody },
      isSettings && ['general', 'tools', 'retrieval', 'injection', 'models', 'llama', 'api', 'mcp', 'externalApi', 'capabilities', 'advanced'].includes(settingsSection)
      ? h('div', { className: 'aim-settings-savebar', style: styles.saveBar },
        h('span', { style: styles.hint }, t.settingsSaveHint),
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.primary,
          disabled: saving || data === null,
          onClick: saveConfig,
        }, saving ? t.saving : t.save)) : null,
      isSettings && settingsSection === 'conversation' && selectedSession === null
      ? h('section', { style: styles.card },
        h('h3', { style: styles.cardTitle }, t.conversationSettings),
        h('p', { style: styles.hint }, t.overviewSessionEmpty))
      : null,
      isSettings && settingsSection === 'conversation' && selectedSession !== null
      ? h('section', { style: styles.card },
        h('h3', { style: styles.cardTitle }, t.conversationSettings),
        h('p', { style: styles.hint }, t.conversationHint),
        h('div', { style: styles.grid2 },
          h('label', { style: styles.label },
            t.conversationName,
            h('input', {
              style: styles.input,
              value: formName,
              placeholder: namePlaceholder,
              maxLength: 80,
              onChange: (event) => setFormName(event.target.value),
            })),
          h('div', { style: styles.label },
            t.conversationAccess,
            h('div', { style: styles.modeRow },
              h('button', {
                type: 'button',
                role: 'switch',
                'aria-checked': formPublic,
                className: 'aim-switch',
          style: { ...styles.switchOption, ...(formPublic ? styles.switchOptionOn : {}) },
                onClick: () => setFormPublic(true),
              }, t.conversationOpen),
              h('button', {
                type: 'button',
                role: 'switch',
                'aria-checked': !formPublic,
                className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formPublic ? styles.switchOptionOn : {}) },
                onClick: () => setFormPublic(false),
              }, t.conversationClosed)))),
        h('p', { style: styles.hint }, formPublic ? t.conversationOpenHintOn : t.conversationOpenHintOff),
        formPublic
          ? h('p', { style: styles.hint }, t.conversationViewersAll)
          : h('div', { style: styles.label },
            t.conversationViewers,
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
              conversationRows.filter((row) => row.key !== selectedSession.key).length === 0
                ? h('span', { style: styles.hint }, t.conversationViewersEmpty)
                : conversationRows
                  .filter((row) => row.key !== selectedSession.key)
                  .map((row) => {
                    // Grants are stored as Session ids; rows persisted before
                    // this feature may only carry a key, so accept both on read.
                    const id = row.sessionId || row.key;
                    const checked = formViewers.includes(id) || formViewers.includes(row.key);
                    return h('label', {
                      key: row.key,
                      style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '13px' },
                    }, h('input', {
                      type: 'checkbox',
                      checked,
                      onChange: () => setFormViewers((current) => {
                        const next = new Set(current);
                        if (next.has(id) || next.has(row.key)) {
                          next.delete(id);
                          next.delete(row.key);
                        } else {
                          next.add(id);
                        }
                        return [...next];
                      }),
                    }), h('span', null, conversationName(row)));
                  })),
            h('p', { style: styles.hint }, t.conversationViewersHint)),
        h('div', { style: styles.meta },
          h('span', { style: styles.mono }, `${t.conversationFolder}: sessions/${selectedSession.key}`),
          selectedSession.sessionId
            ? h('span', { style: styles.mono }, `id: ${String(selectedSession.sessionId).slice(0, 16)}…`)
            : null),
        h('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end' } },
          h('button', {
            type: 'button',
            className: 'aim-btn',
            style: styles.primary,
            disabled: sessionSaving,
            onClick: saveConversation,
          }, sessionSaving ? t.saving : t.saveConversation)))
      : null,
      isSettings && settingsSection === 'retrieval'
      ? h('section', { style: styles.card },
      h('h3', { style: styles.cardTitle }, t.retrievalTitle),
      h('p', { style: styles.hint }, t.retrievalHint),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.retrievalDefault),
        h('select', {
          style: { ...styles.input, width: 'auto', minWidth: '260px' },
          value: formRetrievalMode,
          onChange: (event) => setFormRetrievalMode(event.target.value),
        },
        h('option', { value: 'auto' }, t.ragModeAuto),
        h('option', { value: 'local' }, t.ragModeLocal),
        h('option', { value: 'embedding' }, t.ragModeEmbedding),
        h('option', { value: 'hybrid' }, t.ragModeHybrid))),
      h('p', { style: styles.hint },
        formRetrievalMode === 'local' ? t.ragModeHintLocal
          : formRetrievalMode === 'embedding' ? t.ragModeHintEmbedding
            : formRetrievalMode === 'hybrid' ? t.ragModeHintHybrid
              : t.ragModeHintAuto),
      h('div', { style: { ...styles.grid2, marginTop: '8px' } },
        h('label', { style: styles.label }, t.retrievalKnowledge,
          h('select', {
            style: styles.input,
            value: formRetrievalOverrides.knowledge ?? '',
            onChange: (event) => setFormRetrievalOverrides((prev) => ({ ...prev, knowledge: event.target.value })),
          },
          h('option', { value: '' }, t.retrievalInherit),
          h('option', { value: 'auto' }, t.ragModeAuto),
          h('option', { value: 'local' }, t.ragModeLocal),
          h('option', { value: 'embedding' }, t.ragModeEmbedding),
          h('option', { value: 'hybrid' }, t.ragModeHybrid))),
        h('label', { style: styles.label }, t.retrievalContext,
          h('select', {
            style: styles.input,
            value: formRetrievalOverrides.context ?? '',
            onChange: (event) => setFormRetrievalOverrides((prev) => ({ ...prev, context: event.target.value })),
          },
          h('option', { value: '' }, t.retrievalInherit),
          h('option', { value: 'auto' }, t.ragModeAuto),
          h('option', { value: 'local' }, t.ragModeLocal),
          h('option', { value: 'embedding' }, t.ragModeEmbedding)))),
      h('p', { style: styles.hint },
        `${t.retrievalKnowledge}：${t.retrievalKnowledgeHint} ${t.retrievalContext}：${t.retrievalContextHint}`),
      h('div', { style: { borderTop: `1px solid ${colors.border}`, margin: '10px 0' } }),
      h('h3', { style: styles.cardTitle }, t.ragIndexTitle),
      h('p', { style: styles.hint }, t.ragIndexHint),
      h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.button,
          disabled: ragBusy || formKnowledgeMode === 'local' || !ragFormReady,
          onClick: () => buildRag(false),
        }, ragBusy ? t.ragBuilding : t.ragBuild),
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.button,
          disabled: ragBusy || formKnowledgeMode === 'local' || !ragFormReady,
          onClick: () => {
            void requestPanelConfirm(t.ragFullConfirm).then((confirmed) => {
              if (confirmed) void buildRag(true);
            });
          },
        }, ragBusy ? t.ragBuilding : t.ragFullBuild),
        h('span', { style: styles.hint }, ragIndex?.built
          ? `${t.ragIndexed} ${ragIndex.docs} 篇 · ${t.ragConsidered} ${ragIndex.considered ?? ragIndex.docs} 篇 · `
            + `${t.ragDeduped} ${ragIndex.deduped ?? 0} 篇`
            + (Number(ragIndex.truncated) > 0 ? ` · ${t.ragTruncated} ${ragIndex.truncated} 篇` : '')
            + ` · ${ragIndex.dim}d · ${ragIndex.model || 'local'}`
          : t.ragNoIndex)),
      ragIndex?.stale
        ? h('p', { style: { ...styles.hint, color: '#c2410c', margin: '6px 0 0' } },
          `${t.ragStale}（${ragIndex.dim}d · ${ragIndex.model || 'local'} → ${ragIndex.current_model || 'local'}）`)
        : null,
      formKnowledgeMode !== 'local' && !ragFormReady
        ? h('p', { style: { ...styles.hint, color: '#c2410c' } },
          formKnowledgeMode === 'embedding' ? t.ragNeedEmbedding : t.ragNeedHybrid)
        : null,
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.queryExpandTitle),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formQueryExpand,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formQueryExpand ? styles.switchOptionOn : {}) },
          onClick: () => setFormQueryExpand(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formQueryExpand,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formQueryExpand ? styles.switchOptionOn : {}) },
          onClick: () => setFormQueryExpand(false),
        }, t.switchOff)),
      h('p', { style: styles.hint }, t.queryExpandHint),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.localRerankTitle),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formLocalRerank,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formLocalRerank ? styles.switchOptionOn : {}) },
          onClick: () => setFormLocalRerank(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formLocalRerank,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formLocalRerank ? styles.switchOptionOn : {}) },
          onClick: () => setFormLocalRerank(false),
        }, t.switchOff)),
      h('p', { style: styles.hint }, t.localRerankHint),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.llmRewriteTitle),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formLlmRewrite,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formLlmRewrite ? styles.switchOptionOn : {}) },
          onClick: () => setFormLlmRewrite(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formLlmRewrite,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formLlmRewrite ? styles.switchOptionOn : {}) },
          onClick: () => setFormLlmRewrite(false),
        }, t.switchOff)),
      h('p', { style: styles.hint }, t.llmRewriteHint),
      ) : null,
      isSettings && settingsSection === 'models'
      ? h('section', { style: styles.card },
        h('h3', { style: styles.cardTitle }, t.settingsModels),
        h('p', { style: styles.hint }, t.settingsModelsHint),
      h('div', { style: { borderTop: `1px solid ${colors.border}`, margin: '10px 0' } }),
      llamaColumns,
      h('h3', { style: styles.cardTitle }, t.externalTitle),
      h('p', { style: styles.hint }, t.externalHint),
      h('div', {
        style: {
          margin: '8px 0', padding: '8px 10px', border: `1px solid ${colors.border}`,
          borderRadius: '8px', background: colors.bg2,
        },
      },
      h('div', { style: { fontWeight: 600, fontSize: '12.5px' } }, t.localModelsTitle),
      h('p', { style: styles.hint }, t.localModelsHint),
      h('div', { style: styles.grid2 },
        h('label', { style: styles.label }, t.localModelsPath,
          h('input', {
            style: styles.input,
            value: formLocalModelsRoot,
            placeholder: (data?.localModels?.roots ?? []).find((row) => row.source === 'user')?.dir ?? '',
            onChange: (event) => setFormLocalModelsRoot(event.target.value),
          })),
        h('label', { style: styles.label }, t.localLlamaPath,
          h('input', {
            style: styles.input,
            value: formLocalLlamaServer,
            placeholder: 'llama-server',
            onChange: (event) => setFormLocalLlamaServer(event.target.value),
          }))),
      h('div', { style: { display: 'flex', gap: '7px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '4px' } },
        h('button', {
          type: 'button', className: 'aim-btn', style: styles.button,
          disabled: localPathsBusy, onClick: saveLocalPaths,
        }, localPathsBusy ? t.saving : t.localPathsSave),
        h('span', { style: styles.hint }, t.localModelsPathHint),
        h('span', { style: styles.hint }, t.localLlamaPathHint)),
      (data?.localModels?.roots ?? (data?.localModels?.root
        ? [{ dir: data.localModels.root }]
        : [])).length > 0
        ? h('p', { style: styles.meta }, `${t.localModelsRoot}: ${(data.localModels.roots
          ?? [{ dir: data.localModels.root }]).map((row) => row.dir).join(' · ')}`)
        : null,
      (data?.localModels?.categories ?? []).length === 0
        ? h('p', { style: styles.hint }, t.localModelsEmpty)
        : (data.localModels.categories.map((category) => h('div', {
          key: category.name,
          style: { marginTop: '6px' },
        },
        h('div', { style: { fontWeight: 600, fontSize: '12px' } }, category.name),
        category.models.length === 0
          ? h('p', { style: styles.hint }, t.localModelsEmpty)
          : category.models.map((model) => h('div', {
            key: model.id,
            style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', marginTop: '3px' },
          },
          h('span', { style: { fontSize: '12.5px' } }, model.label),
          h('span', { style: styles.hint },
            `${t.localModelKind}: ${model.kind || t.localModelKindUnknown}`
              + (model.kindSource === 'name' ? `（${t.localModelKindByName}）` : '')),
          category.name === 'Loose'
            ? h('span', { style: { display: 'flex', gap: '4px' } },
              h('button', {
                type: 'button',
                className: 'aim-btn',
                style: { ...styles.button, padding: '1px 7px', fontSize: '11px' },
                disabled: localModelBusy === model.id,
                onClick: () => saveLocalKind(model, 'Embedding'),
              }, t.localModelMarkEmbedding),
              h('button', {
                type: 'button',
                className: 'aim-btn',
                style: { ...styles.button, padding: '1px 7px', fontSize: '11px' },
                disabled: localModelBusy === model.id,
                onClick: () => saveLocalKind(model, 'Rerank'),
              }, t.localModelMarkRerank),
              h('button', {
                type: 'button',
                className: 'aim-btn',
                style: { ...styles.button, padding: '1px 7px', fontSize: '11px' },
                disabled: localModelBusy === model.id,
                onClick: () => saveLocalKind(model, 'Chat'),
              }, t.localModelMarkChat))
            : null,
          model.runnable
            ? h('span', { style: { display: 'flex', alignItems: 'center', gap: '4px' } },
              h('span', { style: styles.hint }, t.localModelCtx),
              h('input', {
                style: { ...styles.input, width: '78px', padding: '2px 5px', fontSize: '11.5px' },
                type: 'number',
                min: 256,
                max: 131072,
                step: 256,
                value: localCtxDrafts[model.id] ?? (model.ctxSize > 0 ? model.ctxSize : 2048),
                onChange: (event) => setLocalCtxDrafts((prev) => ({ ...prev, [model.id]: event.target.value })),
              }),
              h('button', {
                type: 'button',
                className: 'aim-btn',
                style: { ...styles.button, padding: '1px 7px', fontSize: '11px' },
                disabled: localModelBusy === model.id,
                onClick: () => saveLocalCtx(model),
              }, t.localModelCtxSave))
            : null,
          h('span', { style: styles.hint },
            model.runnable
              ? ((data?.localEngines ?? []).find((engine) => engine.id === model.id)?.ready
                ? `${(data?.localEngines ?? []).find((engine) => engine.id === model.id)?.stale
                  ? t.localModelStaleEngine
                  : (data?.localEngines ?? []).find((engine) => engine.id === model.id)?.adopted
                    ? t.localModelAdopted
                    : t.localModelEngineRunning}：${(data?.localEngines ?? []).find((engine) => engine.id === model.id)?.baseUrl ?? ''}`
                      + ((data?.localEngines ?? []).find((engine) => engine.id === model.id)?.buildInfo
                        ? ` · ${(data?.localEngines ?? []).find((engine) => engine.id === model.id)?.buildInfo}` : '')
                : (data?.localEngines ?? []).some((engine) => engine.id === model.id)
                  ? t.localModelEngineUnready
                  : (engineSkipFor(data, model.id)?.reason ?? t.localModelGguf))
              : (model.configured ? t.localModelReady : (model.error || t.localModelUnconfigured))),
          (model.runnable || model.configured)
            && (['Embedding', 'Rerank', 'Chat'].includes(category.name) || category.name === 'Loose')
            ? h('button', {
              type: 'button',
              className: 'aim-btn',
              style: { ...styles.button, padding: '2px 8px', fontSize: '11.5px' },
              disabled: localModelBusy === model.id,
              onClick: () => applyLocalModel(category.name, model),
            }, localModelBusy === model.id
              ? t.localModelStarting
              : (model.runnable ? t.localModelStart : t.localModelUse))
            : null,
          (data?.localEngines ?? []).some((engine) => engine.id === model.id)
            ? h('button', {
              type: 'button',
              className: 'aim-btn',
              style: { ...styles.button, padding: '2px 8px', fontSize: '11.5px' },
              disabled: localModelBusy === model.id,
              onClick: () => stopLocalEngine(model),
            }, t.localModelStop)
            : null)))),
      ((data?.localEngines ?? []).filter((engine) => engine.error).length > 0
        ? h('div', { style: { marginTop: '8px' } },
          h('div', { style: { fontWeight: 600, fontSize: '12px' } }, t.localModelDiagnostics),
          ...(data.localEngines ?? []).filter((engine) => engine.error).map((engine) => h('pre', {
            key: `engine-error-${engine.id}`,
            style: {
              margin: '4px 0 0',
              padding: '8px',
              maxHeight: '240px',
              overflow: 'auto',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              fontSize: '11px',
              lineHeight: 1.45,
              fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
              background: 'rgba(0, 0, 0, 0.04)',
              border: '1px solid rgba(0, 0, 0, 0.12)',
              borderRadius: '6px',
            },
          }, engine.error)))
        : null),
      h('p', { style: styles.hint }, t.localModelFuture))),
      h('div', {
        style: {
          margin: '10px 0', padding: '8px 10px', border: `1px solid ${colors.border}`,
          borderRadius: '8px', background: colors.bg2,
        },
      },
      h('div', { style: { fontWeight: 600, fontSize: '12.5px' } }, t.askTitle),
      h('p', { style: styles.hint }, t.askHint),
      h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', margin: '6px 0' } },
        h('button', { type: 'button', className: 'aim-btn', style: styles.button, disabled: askBusy, onClick: () => runAskAction('models') }, t.askModels),
        h('button', { type: 'button', className: 'aim-btn', style: styles.button, disabled: askBusy, onClick: () => runAskAction('probe') }, t.askProbe),
        h('button', { type: 'button', className: 'aim-btn', style: styles.button, disabled: askBusy, onClick: () => runAskAction('chat') }, t.askChat),
        h('button', { type: 'button', className: 'aim-btn', style: styles.button, disabled: askBusy, onClick: () => runAskAction('embed') }, t.askEmbed),
        h('button', { type: 'button', className: 'aim-btn', style: styles.button, disabled: askBusy, onClick: () => runAskAction('rerank') }, t.askRerank)),
      h('input', {
        style: styles.input,
        placeholder: t.askTextPlaceholder,
        value: askText,
        onChange: (event) => setAskText(event.target.value),
      }),
      h('textarea', {
        style: { ...styles.input, marginTop: '5px', minHeight: '48px' },
        placeholder: t.askDocsPlaceholder,
        value: askDocs,
        onChange: (event) => setAskDocs(event.target.value),
      }),
      askResult !== ''
        ? h('pre', { style: { ...styles.pre, maxHeight: '260px', marginTop: '6px' } }, askResult)
        : null),
      h('div', { style: styles.grid2 },
        h('label', { style: styles.label },
          t.externalPreset,
          h('select', {
            style: styles.input,
            value: formPreset,
            onChange: (event) => {
              const preset = EXTERNAL_PRESETS.find((row) => row.id === event.target.value);
              setFormPreset(event.target.value);
              if (!preset || preset.id === 'custom') return;
              setFormExternalBase(preset.baseUrl);
              setFormEmbedBase('');
              setFormRerankBase('');
              setFormEmbedModel(preset.embedModel);
              setFormRerankModel(preset.rerankModel);
            },
          }, EXTERNAL_PRESETS.map((preset) => h('option', {
            key: preset.id,
            value: preset.id,
          }, preset.label)))),
        h('label', { style: styles.label },
          t.externalApiKey,
          h('input', {
            style: styles.input,
            type: 'password',
            autoComplete: 'off',
            value: formExternalKey,
            placeholder: hasExternalKey ? t.externalKeySaved : t.externalKeyEmpty,
            onChange: (event) => setFormExternalKey(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalEmbedApiKey,
          h('input', {
            style: styles.input,
            type: 'password',
            autoComplete: 'off',
            value: formEmbedKey,
            placeholder: hasEmbedKey ? t.externalKeySaved : t.externalKeyEmpty,
            onChange: (event) => setFormEmbedKey(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalRerankApiKey,
          h('input', {
            style: styles.input,
            type: 'password',
            autoComplete: 'off',
            value: formRerankKey,
            placeholder: hasRerankKey ? t.externalKeySaved : t.externalKeyEmpty,
            onChange: (event) => setFormRerankKey(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalBase,
          h('input', {
            style: styles.input,
            type: 'url',
            value: formExternalBase,
            placeholder: 'http://127.0.0.1:9931',
            onChange: (event) => setFormExternalBase(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalModel,
          h('input', {
            style: styles.input,
            value: formExternalModel,
            placeholder: 'qwen2.5-7b-instruct',
            onChange: (event) => setFormExternalModel(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalTimeout,
          h('input', {
            style: styles.input,
            type: 'number',
            min: 1000,
            max: 600000,
            step: 1000,
            value: formExternalTimeout,
            onChange: (event) => setFormExternalTimeout(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalEmbedBase,
          h('input', {
            style: styles.input,
            type: 'url',
            value: formEmbedBase,
            placeholder: t.externalSameAs,
            onChange: (event) => setFormEmbedBase(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalEmbedModel,
          h('input', {
            style: styles.input,
            value: formEmbedModel,
            placeholder: 'bge-m3 / nomic-embed-text',
            onChange: (event) => setFormEmbedModel(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalRerankBase,
          h('input', {
            style: styles.input,
            type: 'url',
            value: formRerankBase,
            placeholder: t.externalSameAs,
            onChange: (event) => setFormRerankBase(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalRerankModel,
          h('input', {
            style: styles.input,
            value: formRerankModel,
            placeholder: 'qwen3-reranker-0.6b',
            onChange: (event) => setFormRerankModel(event.target.value),
          }))),
      h('p', { style: styles.hint }, t.externalCloudHint),
      h('div', { style: styles.actions },
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.button,
          disabled: externalProbing,
          onClick: testExternal,
        }, externalProbing ? t.externalTesting : t.externalTest),
        externalStatus !== '' ? h('span', { style: styles.hint }, externalStatus) : null),
      h('h3', { style: styles.cardTitle }, t.processingTitle),
      h('p', { style: styles.hint }, t.processingHint),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.modeArchive),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formArchiveExternal,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formArchiveExternal ? {} : styles.switchOptionOn) },
          onClick: () => setFormArchiveExternal(false),
        }, t.modeLocal),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formArchiveExternal,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formArchiveExternal ? styles.switchOptionOn : {}) },
          onClick: () => setFormArchiveExternal(true),
        }, t.modeExternal)),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.modeKnowledge),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formKnowledgeExternal,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formKnowledgeExternal ? {} : styles.switchOptionOn) },
          onClick: () => setFormKnowledgeExternal(false),
        }, t.modeLocal),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formKnowledgeExternal,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formKnowledgeExternal ? styles.switchOptionOn : {}) },
          onClick: () => setFormKnowledgeExternal(true),
        }, t.modeExternal)),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.modeContext),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formContextExternal,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formContextExternal ? {} : styles.switchOptionOn) },
          onClick: () => setFormContextExternal(false),
        }, t.modeLocal),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formContextExternal,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formContextExternal ? styles.switchOptionOn : {}) },
          onClick: () => setFormContextExternal(true),
        }, t.modeExternal)),
      h('p', { style: styles.hint }, t.modeHint),
      h('p', { style: styles.hint }, (formArchiveExternal || formKnowledgeExternal || formContextExternal)
        ? t.modeNeedsServer
        : t.modeLocalHint)) : null,
      isSettings && settingsSection === 'skills'
      ? h('section', { style: styles.card },
      h('h3', { style: styles.cardTitle }, t.skillsTitle),
      h('p', { style: styles.hint }, t.skillsHint),
      h('p', { style: styles.hint }, t.skillsToggleHint),
      skillNotice !== null
        ? h('div', {
          className: 'aim-notice',
          style: {
            ...styles.notice,
            color: skillNotice.kind === 'error' ? colors.error : colors.success,
            borderColor: skillNotice.kind === 'error' ? colors.error : colors.success,
          },
        }, skillNotice.text)
        : null,
      h('div', { style: { marginTop: '10px', fontSize: '12px' } },
        h('div', { style: { fontWeight: 600 } }, t.skillsManaged),
        h('div', { style: styles.path }, skillCatalog?.managed ?? '—')),
      h('div', { style: { marginTop: '12px', fontSize: '12px' } },
        h('div', { style: { fontWeight: 600 } }, t.skillsExternal),
        (skillCatalog?.skillDirs ?? []).length === 0
          ? h('p', { style: { ...styles.hint, margin: '2px 0 0' } }, '—')
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '4px' } },
            ...(skillCatalog?.skillDirs ?? []).map((dir) => h('div', {
              key: dir,
              style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
            },
            h('span', { style: { ...styles.path, flex: '1 1 320px' } }, dir),
            h('button', {
              type: 'button', style: styles.button, disabled: skillBusy,
              onClick: () => void unmountSkillRoot(dir),
            }, t.skillsRemove))))),
      h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '10px' } },
        h('input', {
          style: { ...styles.input, flex: '1 1 360px' },
          value: skillRootInput,
          placeholder: t.skillsRootPlaceholder,
          onChange: (event) => setSkillRootInput(event.target.value),
        }),
        h('button', {
          type: 'button', style: styles.primary, disabled: skillBusy,
          onClick: () => void mountSkillRoot(),
        }, t.skillsAddRoot)),
      h('div', { style: { marginTop: '14px', paddingTop: '12px', borderTop: `1px solid ${colors.border}` } },
        h('div', { style: { fontSize: '12px', fontWeight: 600 } }, t.skillsImport),
        h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '6px' } },
          h('input', {
            style: { ...styles.input, flex: '1 1 360px' },
            value: skillImportSource,
            placeholder: t.skillsImportPlaceholder,
            onChange: (event) => setSkillImportSource(event.target.value),
          }),
          h('input', {
            style: { ...styles.input, flex: '0 1 160px' },
            value: skillImportName,
            placeholder: t.skillsImportName,
            onChange: (event) => setSkillImportName(event.target.value),
          }),
          h('button', {
            type: 'button', style: styles.primary, disabled: skillBusy || skillImportSource.trim() === '',
            onClick: () => void importSkillFromPanel(),
          }, t.skillsImportButton))),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '16px' } },
        h('div', { style: { fontSize: '12px', fontWeight: 600, flex: 1 } },
          `${t.skillsTitle} · ${(skillCatalog?.skills ?? []).filter((skill) => skill.enabled !== false).length}`
          + ` / ${(skillCatalog?.skills ?? []).length}`),
        h('button', {
          type: 'button', style: styles.button, disabled: skillBusy,
          onClick: () => void loadSkills(),
        }, t.skillsReload)),
      (skillCatalog?.skills ?? []).length === 0
        ? h('p', { style: { ...styles.hint, marginTop: '8px' } }, t.skillsEmpty)
        : h('div', { style: { marginTop: '8px' } },
          ...(skillCatalog?.skills ?? []).map((skill) => h('div', {
            key: skill.name,
            style: {
              borderTop: `1px solid ${colors.border}`,
              padding: '10px 0',
              opacity: skill.enabled === false ? 0.55 : 1,
            },
          },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            h('strong', { style: { fontSize: '13px' } }, skill.name),
            h('span', { style: { fontSize: '11px', color: colors.secondary } },
              skill.source === 'managed' ? t.skillsSourceManaged : t.skillsSourceExternal),
            h('span', { style: { fontSize: '11px', color: skill.enabled === false ? colors.secondary : colors.success } },
              skill.enabled === false ? t.skillsDisabled : t.skillsEnabled),
            h('span', { style: { fontSize: '11px', color: colors.secondary } },
              `${skill.chars} ${t.skillsChars}`),
            h('span', { style: { flex: 1 } }),
            h('button', {
              type: 'button', style: styles.button, disabled: skillBusy,
              onClick: () => void toggleSkillFromPanel(skill),
            }, skill.enabled === false ? t.skillsEnable : t.skillsDisable),
            h('button', {
              type: 'button', style: styles.button, disabled: skillBusy || skill.enabled === false,
              onClick: () => void readSkillFromPanel(skill.name),
            }, skillRead?.name === skill.name ? t.skillsHide : t.skillsRead),
            skill.source === 'managed'
              ? h('button', {
                type: 'button', style: styles.button, disabled: skillBusy,
                onClick: () => void removeSkillFromPanel(skill.name),
              }, t.skillsRemove)
              : null),
          h('p', { style: { ...styles.hint, margin: '4px 0 0' } }, skill.description || ''),
          skillRead?.name === skill.name
            ? h('div', null,
              h('div', { style: { fontSize: '11px', color: colors.secondary, marginTop: '6px' } },
                t.skillsReadTitle),
              h('pre', {
                style: {
                  whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '360px',
                  overflow: 'auto', fontSize: '12px', background: colors.bg2,
                  border: `1px solid ${colors.border}`, borderRadius: '8px', padding: '10px',
                },
              }, skillRead.body),
              (skillRead.resources ?? []).length > 0
                ? h('p', { style: { ...styles.hint, margin: '4px 0 0' } },
                  (skillRead.resources ?? []).join(' · '))
                : null)
            : null))))
      : null,
      isSettings && settingsSection === 'network'
      ? h('section', { style: styles.card },
      h('h3', { style: styles.cardTitle }, t.networkTitle),
      h('p', { style: styles.hint }, t.networkHint),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.networkEnable),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formNetworkEnabled,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formNetworkEnabled ? styles.switchOptionOn : {}) },
          onClick: () => setFormNetworkEnabled(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formNetworkEnabled,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formNetworkEnabled ? {} : styles.switchOptionOn) },
          onClick: () => setFormNetworkEnabled(false),
        }, t.switchOff)),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.networkAuto),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': formNetworkAuto,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formNetworkAuto ? styles.switchOptionOn : {}) },
          onClick: () => setFormNetworkAuto(true),
        }, t.switchOn),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': !formNetworkAuto,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formNetworkAuto ? styles.switchOptionOn : {}) },
          onClick: () => setFormNetworkAuto(false),
        }, t.switchOff)),
      h('p', { style: { ...styles.hint, marginTop: '-4px' } }, t.networkAutoHint),
      formNetworkAuto
        ? h('label', { style: styles.label },
          t.networkAutoInterval,
          h('input', {
            style: styles.input, type: 'number', min: 1, max: 1440,
            value: formNetworkAutoInterval,
            onChange: (event) => setFormNetworkAutoInterval(event.target.value),
          }))
        : null,
      h('div', { style: styles.grid2 },
        h('label', { style: styles.label },
          t.networkRole,
          h('select', {
            style: styles.input,
            value: formNetworkRole,
            onChange: (event) => setFormNetworkRole(event.target.value),
          },
          h('option', { value: 'host' }, t.networkHost),
          h('option', { value: 'peer' }, t.networkPeer))),
        h('label', { style: styles.label },
          t.networkGroup,
          h('input', {
            style: styles.input,
            value: formNetworkGroup,
            placeholder: 'project-group',
            onChange: (event) => setFormNetworkGroup(event.target.value),
          }))),
      h('label', { style: styles.label },
        t.networkRemote,
        h('input', {
          style: styles.input,
          value: formNetworkRemote,
          placeholder: 'ssh://user@host/path/to/memory.git',
          onChange: (event) => setFormNetworkRemote(event.target.value),
        })),
      h('div', { style: styles.label },
        t.networkPaths,
        h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          ...[
            ['knowledge', t.networkPathKnowledge],
            ['user', t.networkPathUser],
            ['archive', t.networkPathArchive],
            ['decisions', t.networkPathDecisions],
            ['snapshots', t.networkPathSnapshots],
            ['staging', t.networkPathStaging],
            ['contexts', t.networkPathContexts],
            ['sessions', t.networkPathSessions],
          ].map(([id, label]) => h('label', {
            key: id,
            style: { display: 'inline-flex', gap: '4px', alignItems: 'center', fontSize: '12px' },
          },
          h('input', {
            type: 'checkbox',
            checked: formNetworkPaths.includes(id),
            onChange: () => toggleNetworkPath(id),
          }), label)))),
      h('div', { style: styles.logBar },
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.primary,
          disabled: networkBusy,
          onClick: saveNetwork,
        }, t.networkSave),
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.button,
          disabled: networkBusy || !formNetworkEnabled,
          onClick: () => runNetwork('init'),
        }, t.networkInit),
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.button,
          disabled: networkBusy || !formNetworkEnabled,
          onClick: () => runNetwork('commit'),
        }, t.networkCommit),
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.button,
          disabled: networkBusy || !formNetworkEnabled,
          onClick: () => runNetwork('push'),
        }, t.networkUpload),
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.button,
          disabled: networkBusy || !formNetworkEnabled,
          onClick: () => runNetwork('pull'),
        }, t.networkPull),
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.button,
          disabled: networkBusy || !formNetworkEnabled,
          onClick: () => runNetwork('scan'),
        }, t.networkScan)),
      networkStatus
        ? h('p', { style: styles.hint },
          networkStatus.error
            ? networkStatus.error
            : `${t.networkStatus}: ${networkStatus.initialized ? (networkStatus.branch || 'git') : t.networkNoRepo}`
              + (networkStatus.dirty > 0 ? `｜${t.networkDirty.replace('{n}', String(networkStatus.dirty))}` : `｜${t.networkClean}`)
              + (networkStatus.ahead > 0 ? `｜${t.networkAhead} ${networkStatus.ahead}` : '')
              + (networkStatus.behind > 0 ? `｜${t.networkBehind} ${networkStatus.behind}` : '')
              + (networkStatus.lastCommit ? `｜${networkStatus.lastCommit.hash} ${networkStatus.lastCommit.subject}` : '')
              + `｜${t.networkAutoLast}：${networkStatus.config?.autoLastAt
                ? `${formatTime(networkStatus.config.autoLastAt)} ${networkStatus.config.autoLastOk === true
                  ? t.networkAutoOk
                  : networkStatus.config.autoLastOk === false ? t.networkAutoFailed : ''}`
                  + (networkStatus.config.autoLastOk === false && networkStatus.config.autoLastError
                    ? `（${clipPreview(networkStatus.config.autoLastError, 100)}）` : '')
                : t.networkAutoNever}`)
        : null) : null,
      isSettings && settingsSection === 'api'
      ? h('section', { style: styles.card },
        h('h3', { style: styles.cardTitle }, t.apiTitle),
        h('p', { style: styles.hint }, t.apiHint),
        h('p', { style: styles.hint }, t.apiNeedCapability),
        capabilityRow(t.capabilityApiLabel, formCapabilityApi, setFormCapabilityApi),
        cloudNotice
          ? h('p', { style: { ...styles.hint, color: cloudNotice.kind === 'err' ? colors.error : colors.success } }, cloudNotice.text)
          : null,
        cloudProviders.length === 0
          ? h('p', { style: styles.hint }, t.apiEmpty)
          : h('div', { style: { display: 'grid', gap: '8px', margin: '8px 0' } },
            ...cloudProviders.map((row) => h('div', {
              key: row.provider,
              style: { border: `1px solid ${colors.border}`, borderRadius: '6px', padding: '8px 10px' },
            },
            h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
              h('strong', null, `${row.provider} · ${row.display_name}`),
              h('span', { style: styles.hint }, `${row.has_key ? t.apiKeySaved : t.apiKeyMissing}`),
            ),
            h('div', { style: styles.hint }, `${row.api} · ${row.base_url}`),
            h('div', { style: styles.hint }, `模型：${(row.models ?? []).join(', ') || '—'}`),
            h('button', {
              type: 'button',
              className: 'aim-btn',
              style: { ...styles.button, marginTop: '6px' },
              disabled: cloudBusy,
              onClick: () => removeCloudProvider(row.provider),
            }, t.apiDelete)))),
        h('div', { style: { margin: '12px 0', paddingTop: '10px', borderTop: `1px solid ${colors.border}` } },
          h('h4', { style: { margin: '0 0 6px', fontSize: '13px' } }, t.apiCurrent),
          h('select', {
            style: styles.input,
            value: cloudCurrent ? JSON.stringify([cloudCurrent.provider, cloudCurrent.model]) : '',
            disabled: cloudBusy || cloudModels.length === 0,
            onChange: (event) => {
              try {
                const [provider, model] = JSON.parse(event.target.value);
                if (provider && model) void selectCloudModel(provider, model);
              } catch { /* the empty option */ }
            },
          },
          h('option', { value: '' }, t.apiCurrentHint),
          cloudModels.map((row) => h('option', {
            key: `${row.provider}\u0000${row.model}`,
            value: JSON.stringify([row.provider, row.model]),
          }, `${row.provider} / ${row.model}${row.enabled ? ` · ${t.apiLimitOn}` : ''}`))),
          h('p', { style: styles.hint }, t.apiCurrentHint)),
        h('div', { style: { margin: '12px 0', paddingTop: '10px', borderTop: `1px solid ${colors.border}` } },
          h('h4', { style: { margin: '0 0 6px', fontSize: '13px' } }, t.apiModelLimits),
          h('p', { style: styles.hint }, t.apiModelLimitsHint),
          (() => {
            const rows = cloudModels.filter((row) => cloudProviders.some((provider) => provider.provider === row.provider));
            if (rows.length === 0) return h('p', { style: styles.hint }, t.apiNoModels);
            const active = rows.find((row) => `${row.provider}\u0000${row.model}` === cloudLimitKey) ?? rows[0];
            const activeKey = `${active.provider}\u0000${active.model}`;
            const fields = [
              [t.apiRpm, 'rpm', '50', 'number'],
              [t.apiRpd, 'rpd', '5000', 'text'],
              [t.apiTpm, 'tpm', '2000000 / 2M', 'text'],
              [t.apiTpd, 'tpd', '10000000', 'text'],
              [t.apiItpm, 'itpm', '1000000', 'text'],
              [t.apiOtpm, 'otpm', '200000', 'text'],
              [t.apiConcurrency, 'concurrency', '10', 'number'],
              [t.apiQps, 'qps', '5', 'number'],
              [t.apiContextWindow, 'context_window_override',
                active.context_window > 0 ? String(active.context_window) : '128k', 'text'],
            ];
            const update = (field, value) => setCloudModels((items) => items.map((item) => (
              item.provider === active.provider && item.model === active.model
                ? { ...item, [field]: value } : item
            )));
            return h('div', null,
              h('select', {
                style: styles.input,
                value: activeKey,
                onChange: (event) => setCloudLimitKey(event.target.value),
              },
              rows.map((row) => h('option', {
                key: `${row.provider}\u0000${row.model}`,
                value: `${row.provider}\u0000${row.model}`,
              }, `${row.provider} / ${row.model}${row.enabled ? ` · ${t.apiLimitOn}` : ''}`))),
              h('div', {
                style: { border: `1px solid ${colors.border}`, borderRadius: '6px', padding: '8px 10px', marginTop: '8px' },
              },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
                h('strong', null, `${active.provider} / ${active.model}`),
                h('span', { style: styles.hint }, active.enabled ? t.apiLimitOn : t.apiLimitOff)),
              h('div', { style: styles.grid2 },
                ...fields.map(([label, field, placeholder, type]) => h('label', { key: field, style: styles.label }, label,
                  h('input', {
                    style: styles.input,
                    type,
                    inputMode: type === 'number' ? undefined : 'numeric',
                    min: type === 'number' ? 0 : undefined,
                    placeholder,
                    value: active[field] ?? '',
                    onChange: (event) => update(field, event.target.value),
                  })))),
              h('p', { style: styles.hint }, t.apiLimitFieldHint),
              h('p', { style: styles.hint }, t.apiContextWindowHint),
              h('div', { style: { display: 'flex', gap: '8px', marginTop: '6px', flexWrap: 'wrap' } },
                h('button', {
                  type: 'button', className: 'aim-btn', style: styles.button, disabled: cloudBusy,
                  onClick: () => saveCloudLimit(active, {
                    enabled: active.enabled, rpm: active.rpm, rpd: active.rpd, tpm: active.tpm, tpd: active.tpd,
                    itpm: active.itpm, otpm: active.otpm, concurrency: active.concurrency, qps: active.qps,
                    context_window: active.context_window_override ?? 0,
                  }),
                }, t.apiSaveLimit),
                h('button', {
                  type: 'button', className: 'aim-btn',
                  style: { ...styles.button, ...(active.enabled ? {} : styles.primary) }, disabled: cloudBusy,
                  onClick: () => saveCloudLimit(active, {
                    enabled: !active.enabled, rpm: active.rpm, rpd: active.rpd, tpm: active.tpm, tpd: active.tpd,
                    itpm: active.itpm, otpm: active.otpm, concurrency: active.concurrency, qps: active.qps,
                    context_window: active.context_window_override ?? 0,
                  }),
                }, active.enabled ? t.apiDisable : t.apiEnable))));
          })()),
        h('div', { style: styles.grid2 },
          h('label', { style: styles.label }, t.apiProvider,
            h('input', {
              style: styles.input,
              value: cloudDraft.provider,
              placeholder: 'acme-gateway',
              onChange: (event) => setCloudDraft({ ...cloudDraft, provider: event.target.value }),
            })),
          h('label', { style: styles.label }, t.apiDisplay,
            h('input', {
              style: styles.input,
              value: cloudDraft.display_name,
              onChange: (event) => setCloudDraft({ ...cloudDraft, display_name: event.target.value }),
            })),
          h('label', { style: styles.label }, t.apiBase,
            h('input', {
              style: styles.input,
              value: cloudDraft.base_url,
              placeholder: 'https://gateway.example/v1',
              onChange: (event) => setCloudDraft({ ...cloudDraft, base_url: event.target.value }),
            })),
          h('label', { style: styles.label }, t.apiProtocol,
            h('select', {
              style: styles.input,
              value: cloudDraft.api,
              onChange: (event) => setCloudDraft({ ...cloudDraft, api: event.target.value }),
            },
            h('option', { value: 'openai-completions' }, 'OpenAI Chat Completions'),
            h('option', { value: 'openai-responses' }, 'OpenAI Responses'),
            h('option', { value: 'anthropic-messages' }, 'Anthropic Messages'),
            h('option', { value: 'google-generative-ai' }, 'Gemini API'))),
          h('label', { style: styles.label }, t.apiModels,
            h('textarea', {
              style: { ...styles.input, minHeight: '64px' },
              value: cloudDraft.models,
              onChange: (event) => setCloudDraft({ ...cloudDraft, models: event.target.value }),
            })),
          h('label', { style: styles.label }, t.apiKey,
            h('input', {
              style: styles.input,
              type: 'password',
              value: cloudDraft.api_key,
              onChange: (event) => setCloudDraft({ ...cloudDraft, api_key: event.target.value }),
            })),
        ),
        h('p', { style: styles.hint }, `${t.apiProviderHint} ${t.apiBaseHint} ${t.apiModelsHint}`),
        h('div', { style: { display: 'flex', gap: '8px', marginTop: '8px', flexWrap: 'wrap' } },
          h('button', {
            type: 'button', className: 'aim-btn', style: styles.primary,
            disabled: cloudBusy, onClick: saveCloudProvider,
          }, t.apiSave),
          h('button', {
            type: 'button', className: 'aim-btn', style: styles.button,
            disabled: cloudBusy, onClick: testCloudProvider,
          }, t.apiTest)))
      : null,
      isSettings && settingsSection === 'llama'
      ? h('section', { style: styles.card },
        h('h3', { style: styles.cardTitle }, t.llamaTuneTitle),
        h('p', { style: styles.hint }, t.llamaAdvancedHint),
        h('div', { style: { margin: '2px 0 10px' } },
          h('div', { style: { ...styles.label, marginBottom: '4px' } }, t.engineLifecycle),
          h('div', { style: { display: 'flex', gap: '16px', flexWrap: 'wrap' } },
            [['manual', t.engineLifecycleManual], ['always', t.engineLifecycleAlways],
              ['turn', t.engineLifecycleTurn]].map(([value, label]) => h('label', {
              key: value,
              style: { display: 'inline-flex', gap: '5px', alignItems: 'center', fontSize: '12.5px' },
            },
            h('input', {
              type: 'radio',
              name: 'aimEngineLifecycle',
              value,
              checked: formEngineLifecycle === value,
              onChange: () => setFormEngineLifecycle(value),
            }), label))),
          h('p', { style: { ...styles.hint, margin: '4px 0 0' } },
            formEngineLifecycle === 'manual' ? t.engineLifecycleManualHint
              : formEngineLifecycle === 'always' ? t.engineLifecycleAlwaysHint
                : t.engineLifecycleTurnHint),
          h('p', { style: { ...styles.hint, margin: '2px 0 0' } },
            llamaModels.length > 0 ? t.engineLifecycleDetected : t.engineLifecycleNone),
          h('p', { style: { ...styles.hint, margin: '2px 0 0' } }, t.engineLifecycleSaveNote)),
        h('div', {
          style: {
            display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(220px,1fr))',
            gap: '8px', marginTop: '10px',
          },
        },
        h('label', { style: styles.label }, t.enginePreferredEmbedding,
          h('select', {
            style: styles.input,
            value: formEnginePreferredEmbedding,
            onChange: (event) => setFormEnginePreferredEmbedding(event.target.value),
          }, engineModelOptions('embedding', formEnginePreferredEmbedding))),
        h('label', { style: styles.label }, t.enginePreferredRerank,
          h('select', {
            style: styles.input,
            value: formEnginePreferredRerank,
            onChange: (event) => setFormEnginePreferredRerank(event.target.value),
          }, engineModelOptions('rerank', formEnginePreferredRerank))),
        // Optional: empty keeps local chat off, so an external OpenAI-compatible
        // endpoint (or no rewrite at all) behaves exactly as before.
        h('label', { style: styles.label }, t.enginePreferredChat,
          h('select', {
            style: styles.input,
            value: formEnginePreferredChat,
            onChange: (event) => setFormEnginePreferredChat(event.target.value),
          }, engineModelOptions('chat', formEnginePreferredChat))),
        h('label', { style: styles.label }, t.engineStartCount,
          h('input', {
            style: styles.input, type: 'number', min: 0, max: 20, step: 1,
            value: formEngineStartCount,
            onChange: (event) => setFormEngineStartCount(event.target.value),
          })),
        h('label', { style: styles.label }, t.engineStartupTimeout,
          h('input', {
            style: styles.input, type: 'number', min: 1000, max: 600000, step: 1000,
            value: formEngineStartupTimeout,
            onChange: (event) => setFormEngineStartupTimeout(event.target.value),
          }))),
        h('p', { style: { ...styles.hint, margin: '4px 0 0' } }, t.enginePreferredHint),
        h('p', { style: { ...styles.hint, margin: '2px 0 0' } }, t.engineStartCountHint),
        h('p', { style: { ...styles.hint, margin: '2px 0 0' } }, t.engineStartupTimeoutHint),
        h('label', { style: styles.label },
          t.llamaSelectModel,
          h('select', {
            style: styles.input,
            value: llamaModelId,
            onChange: (event) => setLlamaModelId(event.target.value),
          },
          llamaModels.length === 0 ? h('option', { value: '' }, t.llamaNoModels) : null,
          llamaModels.map((model) => h('option', { key: model.id, value: model.id },
            `${model.label}（${model.kind || t.localModelKindUnknown}）`)))),
        llamaSelected
          ? h('div', {
            style: {
              marginTop: '12px', paddingTop: '12px',
              borderTop: '1px solid rgba(128,128,128,0.25)',
            },
          },
          h('h4', { style: styles.cardTitle }, t.llamaAdvancedTitle),
          h('p', { style: { ...styles.hint, margin: '0 0 8px' } },
            `${t.llamaConfigFile}：${llamaSelected.category === 'Loose'
              ? t.llamaConfigFileLoose
              : (llamaSelected.manifest || '—')}`),
          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(210px,1fr))', gap: '8px' } },
            h('label', { style: styles.label }, t.llamaKind,
              h('select', {
                style: styles.input, value: llamaKind,
                onChange: (event) => setLlamaKind(event.target.value),
              },
              h('option', { value: '' }, t.llamaKindAuto),
              ['Embedding', 'Rerank', 'Chat'].map((value) => h('option', { key: value, value }, value)))),
            h('label', { style: styles.label }, t.llamaModelPath,
              h('input', {
                style: styles.input, value: llamaModelPath,
                placeholder: llamaSelected.modelPath || '',
                disabled: llamaSelected.category === 'Loose',
                onChange: (event) => setLlamaModelPath(event.target.value),
              })),
            h('label', { style: styles.label }, t.llamaCtx,
              h('input', {
                style: styles.input, type: 'number', min: 256, max: 131072, step: 256,
                value: llamaCtx, onChange: (event) => setLlamaCtx(event.target.value),
              })),
            h('label', { style: styles.label }, t.llamaPort,
              h('input', {
                style: styles.input, type: 'number', min: 0, max: 65535,
                value: llamaPort, onChange: (event) => setLlamaPort(event.target.value),
              })),
            h('label', { style: styles.label }, t.llamaPooling,
              h('select', {
                style: styles.input, value: llamaPooling,
                onChange: (event) => setLlamaPooling(event.target.value),
              },
              h('option', { value: '' }, '—'),
              ['cls', 'mean', 'last', 'none', 'rank'].map((value) => h('option', { key: value, value }, value)))),
            h('label', { style: styles.label }, t.llamaTimeout,
              h('input', {
                style: styles.input, type: 'number', min: 1000, max: 600000, step: 1000,
                value: llamaTimeout, onChange: (event) => setLlamaTimeout(event.target.value),
              })),
            h('label', { style: styles.label }, t.llamaBinary,
              h('input', {
                style: styles.input, value: llamaBinary,
                placeholder: 'llama-server',
                onChange: (event) => setLlamaBinary(event.target.value),
              })),
            h('label', { style: { ...styles.label, gridColumn: '1 / -1' } }, t.llamaExtra,
              h('textarea', {
                style: { ...styles.input, minHeight: '62px', resize: 'vertical', fontFamily: 'ui-monospace, Consolas, monospace' },
                value: llamaExtra, onChange: (event) => setLlamaExtra(event.target.value),
              }))),
          h('p', { style: { ...styles.hint, margin: '6px 0 0' } }, t.llamaPoolingHint),
          h('p', { style: { ...styles.hint, margin: '6px 0 0' } }, t.llamaModelPathHint),
          h('p', { style: { ...styles.hint, margin: '2px 0 0' } }, t.llamaRestartHint))
          : null,
        h('div', { style: { display: 'flex', gap: '7px', flexWrap: 'wrap', marginTop: '9px', alignItems: 'center' } },
          h('button', {
            type: 'button', className: 'aim-btn', style: styles.primary,
            disabled: !llamaSelected || localModelBusy === llamaSelected.id,
            onClick: saveLlamaConfig,
          }, t.llamaSave),
          llamaSelected?.runnable
            ? h('button', {
              type: 'button', className: 'aim-btn', style: styles.button,
              disabled: localModelBusy === llamaSelected.id,
              onClick: () => startLlamaModel(),
            }, t.llamaStart)
            : null,
          llamaSelected && (data?.localEngines ?? []).some((engine) => engine.id === llamaSelected.id)
            ? h('button', {
              type: 'button', className: 'aim-btn', style: styles.button,
              disabled: localModelBusy === llamaSelected.id,
              onClick: () => stopLlamaModel(),
            }, t.llamaStop)
            : null,
          h('span', { style: { ...styles.hint, marginLeft: 'auto' } },
            llamaSelected
              ? `${t.llamaModel}：${llamaSelected.path}`
              : t.llamaNoModels)))
      : null,
      isSettings && settingsSection === 'advanced'
      ? h('section', { style: styles.card },
      h('h3', { style: styles.cardTitle }, t.settingsAdvanced),
      h('p', { style: styles.hint }, t.advancedHint),
      h('div', { style: { ...styles.modeRow, marginTop: '8px' } },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.workerModeTitle),
        h('select', {
          style: { ...styles.input, width: 'auto', minWidth: '260px' },
          value: formWorkerMode,
          onChange: (event) => setFormWorkerMode(event.target.value),
        },
        h('option', { value: 'auto' }, t.workerModeAuto),
        h('option', { value: 'off' }, t.workerModeOff),
        h('option', { value: 'max' }, t.workerModeMax))),
      h('p', { style: styles.hint }, t.workerModeHint),
      h('div', { style: styles.grid2 },
        h('label', { style: styles.label },
          t.maxContextChars,
          h('input', { style: styles.input, type: 'number', min: 1000, max: 200000, value: formMaxContext, onChange: (event) => setFormMaxContext(event.target.value) })),
        h('label', { style: styles.label },
          t.defaultTopK,
          h('input', { style: styles.input, type: 'number', min: 1, max: 50, value: formTopK, onChange: (event) => setFormTopK(event.target.value) })),
        h('label', { style: styles.label },
          t.maxContentChars,
          h('input', { style: styles.input, type: 'number', min: 1000, max: 200000, value: formMaxContent, onChange: (event) => setFormMaxContent(event.target.value) })),
        h('label', { style: styles.label },
          t.maxSnapshotBytes,
          h('input', { style: styles.input, type: 'number', min: 1024, max: 1000000000, step: 1024, value: formMaxSnapshotBytes, onChange: (event) => setFormMaxSnapshotBytes(event.target.value) })),
        h('label', { style: styles.label },
          t.maxClearTurns,
          h('input', { style: styles.input, type: 'number', min: 1, max: 50, value: formMaxClearTurns, onChange: (event) => setFormMaxClearTurns(event.target.value) })),
        h('label', { style: styles.label },
          t.minClearChars,
          h('input', { style: styles.input, type: 'number', min: 0, max: 20000, value: formMinClearChars, onChange: (event) => setFormMinClearChars(event.target.value) })),
        h('label', { style: styles.label },
          t.maxClearChars,
          h('input', { style: styles.input, type: 'number', min: 1000, max: 1000000, value: formMaxClearChars, onChange: (event) => setFormMaxClearChars(event.target.value) })),
        h('label', { style: styles.label },
          t.autoKnowledgeLimit,
          h('input', { style: styles.input, type: 'number', min: 1, max: 100, value: formAutoKnowledgeLimit, onChange: (event) => setFormAutoKnowledgeLimit(event.target.value) }))),
      // Runtime knobs that shipped only in config.json before: keep them
      // grouped and labelled with their units so the panel matches the code.
      h('h4', { style: { ...styles.cardTitle, marginTop: '14px' } }, t.runtimeTitle),
      h('p', { style: styles.hint }, t.runtimeHint),
      h('p', { style: styles.hint }, t.libraryCacheHint),
      h('div', { style: styles.grid2 },
        h('label', { style: styles.label },
          t.resetCooldown,
          h('input', { style: styles.input, type: 'number', min: 0, max: 2000, value: formResetCooldown, onChange: (event) => setFormResetCooldown(event.target.value) })),
        h('label', { style: styles.label },
          t.resetsPerTurn,
          h('input', { style: styles.input, type: 'number', min: 0, max: 100, value: formResetsPerTurn, onChange: (event) => setFormResetsPerTurn(event.target.value) })),
        h('label', { style: styles.label },
          t.contextExternalTimeout,
          h('input', { style: styles.input, type: 'number', min: 1000, max: 120000, step: 1000, value: formContextExternalTimeout, onChange: (event) => setFormContextExternalTimeout(event.target.value) })),
        h('label', { style: styles.label },
          t.rawBudgetBytes,
          h('input', { style: styles.input, type: 'number', min: 16384, max: 268435456, step: 16384, value: formRawBudgetBytes, onChange: (event) => setFormRawBudgetBytes(event.target.value) })),
        h('label', { style: styles.label },
          t.libraryCacheBytes,
          h('input', { style: styles.input, type: 'number', min: 1048576, max: 1073741824, step: 1048576, value: formLibraryCacheBytes, onChange: (event) => setFormLibraryCacheBytes(event.target.value) })),
        h('label', { style: styles.label },
          t.libraryCacheMinEntries,
          h('input', { style: styles.input, type: 'number', min: 1, max: 64, step: 1, value: formLibraryCacheMinEntries, onChange: (event) => setFormLibraryCacheMinEntries(event.target.value) })),
        h('label', { style: styles.label },
          t.libraryCacheMinBytes,
          h('input', { style: styles.input, type: 'number', min: 0, max: 268435456, step: 1048576, value: formLibraryCacheMinBytes, onChange: (event) => setFormLibraryCacheMinBytes(event.target.value) })),
        h('label', { style: styles.label },
          t.recencyWeight,
          h('input', { style: styles.input, type: 'number', min: 0, max: 2, step: 0.01, value: formRecencyWeight, onChange: (event) => setFormRecencyWeight(event.target.value) })),
        h('label', { style: styles.label },
          t.recencyGapFill,
          h('input', { style: styles.input, type: 'number', min: 0, max: 10, value: formRecencyGapFill, onChange: (event) => setFormRecencyGapFill(event.target.value) })),
        h('label', { style: styles.label },
          t.bm25K1,
          h('input', { style: styles.input, type: 'number', min: 0.1, max: 3, step: 0.05, value: formBm25K1, onChange: (event) => setFormBm25K1(event.target.value) })),
        h('label', { style: styles.label },
          t.bm25B,
          h('input', { style: styles.input, type: 'number', min: 0, max: 1, step: 0.05, value: formBm25B, onChange: (event) => setFormBm25B(event.target.value) })),
        h('label', { style: styles.label },
          t.ttlLabel,
          h('input', { style: styles.input, type: 'number', min: 0, max: 3650, value: formTtlDays, onChange: (event) => setFormTtlDays(event.target.value) })),
        h('label', { style: styles.label },
          t.sweepGrace,
          h('input', { style: styles.input, type: 'number', min: 0, max: 365, value: formSweepGrace, onChange: (event) => setFormSweepGrace(event.target.value) })),
        h('label', { style: styles.label },
          t.sweepMax,
          h('input', { style: styles.input, type: 'number', min: 1, max: 5000, value: formSweepMax, onChange: (event) => setFormSweepMax(event.target.value) })),
        h('label', { style: styles.label },
          t.maxExportBytes,
          h('input', { style: styles.input, type: 'number', min: 1048576, max: 1073741824, step: 1048576, value: formMaxExportBytes, onChange: (event) => setFormMaxExportBytes(event.target.value) }))),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.memoryTriggerLabel),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': formMemoryTrigger,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formMemoryTrigger ? styles.switchOptionOn : {}) },
          onClick: () => setFormMemoryTrigger(true),
        }, t.switchOn),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': !formMemoryTrigger,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formMemoryTrigger ? styles.switchOptionOn : {}) },
          onClick: () => setFormMemoryTrigger(false),
        }, t.switchOff)),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.redactSecretsLabel),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': formRedactSecrets,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formRedactSecrets ? styles.switchOptionOn : {}) },
          onClick: () => setFormRedactSecrets(true),
        }, t.switchOn),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': !formRedactSecrets,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formRedactSecrets ? styles.switchOptionOn : {}) },
          onClick: () => setFormRedactSecrets(false),
        }, t.switchOff)),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.reviewHighRiskOnly),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': formReviewHighRiskOnly,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formReviewHighRiskOnly ? styles.switchOptionOn : {}) },
          onClick: () => setFormReviewHighRiskOnly(true),
        }, t.switchOn),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': !formReviewHighRiskOnly,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formReviewHighRiskOnly ? styles.switchOptionOn : {}) },
          onClick: () => setFormReviewHighRiskOnly(false),
        }, t.switchOff)),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.autoKnowledge),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': formAutoKnowledge,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formAutoKnowledge ? styles.switchOptionOn : {}) },
          onClick: () => setFormAutoKnowledge(true),
        }, t.switchOn),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': !formAutoKnowledge,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formAutoKnowledge ? styles.switchOptionOn : {}) },
          onClick: () => setFormAutoKnowledge(false),
        }, t.switchOff)),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.knowledgeReviewQueue),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': formKnowledgeReviewQueue,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formKnowledgeReviewQueue ? styles.switchOptionOn : {}) },
          onClick: () => setFormKnowledgeReviewQueue(true),
        }, t.switchOn),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': !formKnowledgeReviewQueue,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formKnowledgeReviewQueue ? styles.switchOptionOn : {}) },
          onClick: () => setFormKnowledgeReviewQueue(false),
        }, t.switchOff)),
      h('p', { style: { ...styles.hint, marginTop: '-4px' } }, t.knowledgeReviewQueueHint),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.autoDecisionLog),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': formAutoDecisionLog,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formAutoDecisionLog ? styles.switchOptionOn : {}) },
          onClick: () => setFormAutoDecisionLog(true),
        }, t.switchOn),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': !formAutoDecisionLog,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formAutoDecisionLog ? styles.switchOptionOn : {}) },
          onClick: () => setFormAutoDecisionLog(false),
        }, t.switchOff)),
      h('p', { style: { ...styles.hint, marginTop: '-4px' } }, t.autoDecisionLogHint),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.requestAnchor),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': formRequestAnchor,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formRequestAnchor ? styles.switchOptionOn : {}) },
          onClick: () => setFormRequestAnchor(true),
        }, t.switchOn),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': !formRequestAnchor,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formRequestAnchor ? styles.switchOptionOn : {}) },
          onClick: () => setFormRequestAnchor(false),
        }, t.switchOff)),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.userProfileInject),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': formUserProfileInject,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formUserProfileInject ? styles.switchOptionOn : {}) },
          onClick: () => setFormUserProfileInject(true),
        }, t.switchOn),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': !formUserProfileInject,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formUserProfileInject ? styles.switchOptionOn : {}) },
          onClick: () => setFormUserProfileInject(false),
        }, t.switchOff)),
      h('p', { style: { ...styles.hint, marginTop: '-4px' } }, t.userProfileInjectHint),
      formUserProfileInject
        ? h('label', { style: styles.label },
          t.userProfileInjectChars,
          h('input', {
            style: styles.input, type: 'number', min: 0, max: 4000,
            value: formUserProfileChars,
            onChange: (event) => setFormUserProfileChars(event.target.value),
          }))
        : null,
      h('label', { style: styles.label },
        t.userProfileDefaultScope,
        h('select', {
          style: { ...styles.input, width: 'auto', minWidth: '220px' },
          value: formUserProfileDefaultScope === 'shared' ? 'shared' : 'session',
          onChange: (event) => setFormUserProfileDefaultScope(event.target.value === 'shared' ? 'shared' : 'session'),
        },
        h('option', { value: 'session' }, t.userLayerScopeSession),
        h('option', { value: 'shared' }, t.userLayerScopeShared))),
      h('p', { style: { ...styles.hint, marginTop: '-4px' } }, t.userProfileDefaultScopeHint),
      h('h4', { style: { ...styles.cardTitle, marginTop: '14px' } }, t.retentionTitle),
      h('div', { style: styles.grid2 },
        h('label', { style: styles.label },
          t.stagingRetentionDays,
          h('input', { style: styles.input, type: 'number', min: 0, max: 3650, value: formStagingRetention, onChange: (event) => setFormStagingRetention(event.target.value) })),
        h('label', { style: styles.label },
          t.contextRetentionDays,
          h('input', { style: styles.input, type: 'number', min: 0, max: 3650, value: formContextRetention, onChange: (event) => setFormContextRetention(event.target.value) })),
        h('label', { style: styles.label },
          t.decisionRetentionDays,
          h('input', { style: styles.input, type: 'number', min: 0, max: 3650, value: formDecisionRetention, onChange: (event) => setFormDecisionRetention(event.target.value) })),
        h('label', { style: styles.label },
          t.autoDecisionRetentionDays,
          h('input', { style: styles.input, type: 'number', min: 0, max: 3650, value: formAutoDecisionRetention, onChange: (event) => setFormAutoDecisionRetention(event.target.value) })),
        h('label', { style: styles.label },
          t.backupRetentionDays,
          h('input', { style: styles.input, type: 'number', min: 0, max: 3650, value: formBackupRetention, onChange: (event) => setFormBackupRetention(event.target.value) }))),
      h('p', { style: styles.hint }, t.retentionNever),
      h('p', { style: styles.hint },
        `${t.storageUsed}: ${formatBytes(data?.storage?.totalBytes ?? 0)}｜`
          + `${t.storageContexts}: ${counts.contexts ?? 0} 个 / ${formatBytes(data?.sessionStorage?.bytes?.contexts ?? data?.storage?.bytes?.contexts ?? 0)}｜`
          + `${t.tabDecisions}: ${counts.decisions ?? 0} 个 / ${formatBytes(data?.sessionStorage?.bytes?.decisions ?? data?.storage?.bytes?.decisions ?? 0)}`
          + `｜${t.storageBackups}: ${formatBytes(data?.storage?.bytes?.backups ?? 0)}`),
      h('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', flexWrap: 'wrap' } },
        h('button', {
          type: 'button', className: 'aim-btn', style: styles.button,
          disabled: retentionBusy, onClick: runRetentionCleanup,
        }, retentionBusy ? t.retentionCleaning : t.retentionCleanup))) : null,
      isSettings && settingsSection === 'injection'
      ? h('section', { style: styles.card },
        h('h3', { style: styles.cardTitle }, t.settingsInjection),
      // Hot-layer prefetch. Same switch shape as the snapshot row so the
      // panel reads consistently; the byte budget is edited in MiB.
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.prefetchTitle),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formPrefetchEnabled,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formPrefetchEnabled ? styles.switchOptionOn : {}) },
          onClick: () => setFormPrefetchEnabled(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formPrefetchEnabled,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formPrefetchEnabled ? styles.switchOptionOn : {}) },
          onClick: () => setFormPrefetchEnabled(false),
        }, t.switchOff)),
      h('p', { style: styles.hint }, t.prefetchHint),
      formPrefetchEnabled
        ? h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          h('label', { style: { ...styles.label, maxWidth: '200px' } },
            t.prefetchDocs,
            h('input', {
              style: styles.input,
              type: 'number',
              min: 0,
              max: 500,
              value: formPrefetchDocs,
              onChange: (event) => setFormPrefetchDocs(event.target.value),
            })),
          h('label', { style: { ...styles.label, maxWidth: '200px' } },
            t.prefetchContexts,
            h('input', {
              style: styles.input,
              type: 'number',
              min: 0,
              max: 20,
              value: formPrefetchContexts,
              onChange: (event) => setFormPrefetchContexts(event.target.value),
            })),
          h('label', { style: { ...styles.label, maxWidth: '220px' } },
            t.prefetchMiB,
            h('input', {
              style: styles.input,
              type: 'number',
              min: 0,
              max: 256,
              value: formPrefetchMiB,
              onChange: (event) => setFormPrefetchMiB(event.target.value),
            })))
        : null,
      // Deterministic read triggers: each one is an on/off choice plus one
      // shared per-injection budget, so a trigger can never flood a turn.
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.triggerTitle)),
      h('p', { style: styles.hint }, t.triggerHint),
      h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
        h('label', { style: { ...styles.label, maxWidth: '200px' } },
          t.triggerCue,
          h('select', {
            style: styles.input,
            value: formTriggerCue ? 'on' : 'off',
            onChange: (event) => setFormTriggerCue(event.target.value === 'on'),
          },
          h('option', { value: 'on' }, t.switchOn),
          h('option', { value: 'off' }, t.switchOff))),
        h('label', { style: { ...styles.label, maxWidth: '200px' } },
          t.triggerError,
          h('select', {
            style: styles.input,
            value: formTriggerError ? 'on' : 'off',
            onChange: (event) => setFormTriggerError(event.target.value === 'on'),
          },
          h('option', { value: 'on' }, t.switchOn),
          h('option', { value: 'off' }, t.switchOff))),
        h('label', { style: { ...styles.label, maxWidth: '200px' } },
          t.triggerWrite,
          h('select', {
            style: styles.input,
            value: formTriggerWrite ? 'on' : 'off',
            onChange: (event) => setFormTriggerWrite(event.target.value === 'on'),
          },
          h('option', { value: 'on' }, t.switchOn),
          h('option', { value: 'off' }, t.switchOff)))),
      h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
        h('label', { style: { ...styles.label, maxWidth: '220px' } },
          t.triggerMaxHits,
          h('input', {
            style: styles.input,
            type: 'number',
            min: 1,
            max: 5,
            value: formTriggerMaxHits,
            onChange: (event) => setFormTriggerMaxHits(event.target.value),
          })),
        h('label', { style: { ...styles.label, maxWidth: '240px' } },
          t.triggerBudget,
          h('input', {
            style: styles.input,
            type: 'number',
            min: 160,
            max: 2000,
            step: 40,
            value: formTriggerBudget,
            onChange: (event) => setFormTriggerBudget(event.target.value),
          }))),
      ) : null,
      isSettings && settingsSection === 'tools'
      ? h('section', { style: styles.card },
        h('h3', { style: styles.cardTitle }, t.settingsTools),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        h('div', { style: styles.modeRow },
          h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.modeToolsMode),
          h('select', {
            style: { ...styles.input, maxWidth: '260px' },
            value: formToolsMode,
            onChange: (event) => setFormToolsMode(event.target.value),
          },
          h('option', { value: 'core' }, t.modeToolsCore),
          h('option', { value: 'full' }, t.modeToolsFull))),
        h('p', { style: styles.hint }, t.modeToolsHint),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '6px' } },
          ...(Array.isArray(data?.toolNames) ? data.toolNames : []).map((name) => {
            const base = Array.isArray(formEnabledTools)
              ? formEnabledTools
              : (formToolsMode === 'full'
                ? (Array.isArray(data?.toolNames) ? data.toolNames : [])
                : (Array.isArray(data?.coreToolNames) ? data.coreToolNames : []));
            const featureOff = Array.isArray(formDisabledFeatures) && formDisabledFeatures.includes(name);
            const modelActive = !featureOff && base.includes(name);
            const core = Array.isArray(data?.coreToolNames) && data.coreToolNames.includes(name);
            return h('div', {
              key: name,
              style: {
                display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap',
                padding: '4px 6px', borderRadius: '6px',
                border: '1px solid rgba(127,127,127,0.22)',
                opacity: featureOff ? 0.62 : 1,
              },
            },
            h('span', { style: { flex: '1 1 150px', fontSize: '12.5px' }, title: core ? t.modeToolsCoreBadge : t.modeToolsFullBadge }, name),
            h('button', {
              type: 'button',
              className: 'aim-btn',
              'aria-pressed': modelActive,
              title: t.modeToolModelHint,
              disabled: featureOff,
              style: {
                ...styles.button,
                ...(modelActive ? styles.primary : {}),
                opacity: featureOff ? 0.45 : 1,
                fontSize: '12px',
                padding: '3px 8px',
              },
              onClick: () => setFormEnabledTools((current) => {
                const modelBase = Array.isArray(current)
                  ? current
                  : (formToolsMode === 'full'
                    ? (Array.isArray(data?.toolNames) ? data.toolNames : [])
                    : (Array.isArray(data?.coreToolNames) ? data.coreToolNames : []));
                if (modelBase.includes(name)) return modelBase.filter((value) => value !== name);
                return [...modelBase, name];
              }),
            }, `${modelActive ? '✓ ' : ''}${t.modeToolModel}`),
            h('button', {
              type: 'button',
              className: 'aim-btn',
              'aria-pressed': !featureOff,
              title: t.modeToolFeatureHint,
              style: {
                ...styles.button,
                ...(!featureOff ? styles.primary : {}),
                fontSize: '12px',
                padding: '3px 8px',
              },
              onClick: () => setFormDisabledFeatures((current) => {
                const list = Array.isArray(current) ? current : [];
                return list.includes(name)
                  ? list.filter((value) => value !== name)
                  : [...list, name];
              }),
            }, `${!featureOff ? '✓ ' : ''}${t.modeToolFeature}`));
          })),
        h('div', { style: { ...styles.actions, marginTop: '6px' } },
          h('span', { style: styles.meta },
            Array.isArray(formEnabledTools)
              ? t.modeToolsCustom : t.modeToolsDefault),
          Array.isArray(formDisabledFeatures) && formDisabledFeatures.length > 0
            ? h('span', { style: styles.meta }, `${t.modeToolsFeatureOff}：${formDisabledFeatures.join('、')}`)
            : null,
          h('button', {
            type: 'button',
            className: 'aim-btn',
            style: styles.button,
            disabled: formEnabledTools === null && (!Array.isArray(formDisabledFeatures) || formDisabledFeatures.length === 0),
            onClick: () => {
              setFormEnabledTools(null);
              setFormDisabledFeatures([]);
            },
          }, t.modeToolsReset))),
      ) : null,
      isSettings && settingsSection === 'general'
      ? h('section', { style: styles.card },
      h('h3', { style: styles.cardTitle }, t.storageSettings),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.autoMode),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formMode === 'auto',
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formMode === 'auto' ? styles.switchOptionOn : {}) },
          onClick: () => setFormMode('auto'),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formMode === 'manual',
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formMode === 'manual' ? styles.switchOptionOn : {}) },
          onClick: () => setFormMode('manual'),
        }, t.switchOff)),
      h('p', { style: styles.hint }, formMode === 'auto' ? t.modeHintAuto : t.modeHintManual),
      formMode === 'auto'
        ? h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          h('label', { style: { ...styles.label, maxWidth: '220px' } },
            t.modeRounds,
            h('input', {
              style: styles.input,
              type: 'number',
              min: 1,
              max: 100,
              value: formRounds,
              onChange: (event) => setFormRounds(event.target.value),
            })),
          h('label', { style: { ...styles.label, maxWidth: '220px' } },
            t.modeUsage,
            h('input', {
              style: styles.input,
              type: 'number',
              min: 1,
              max: 100,
              step: 5,
              value: formUsage,
              onChange: (event) => setFormUsage(event.target.value),
            })))
        : null,
      formMode === 'auto'
        ? h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          h('label', { style: { ...styles.label, maxWidth: '240px' } },
            t.modeMaxTokens,
            h('input', {
              style: styles.input,
              type: 'number',
              min: 0,
              max: 2000000,
              step: 1000,
              value: formMaxTokens,
              onChange: (event) => setFormMaxTokens(event.target.value),
            })),
          null)
        : null,
      h('p', { style: styles.hint }, t.modeBudgetHint),
      h('p', { style: styles.budgetNote }, t.modeBudgetNote),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.snapshotTitle),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formAutoSnapshot,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formAutoSnapshot ? styles.switchOptionOn : {}) },
          onClick: () => setFormAutoSnapshot(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formAutoSnapshot,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formAutoSnapshot ? styles.switchOptionOn : {}) },
          onClick: () => setFormAutoSnapshot(false),
        }, t.switchOff)),
      h('p', { style: styles.hint }, t.snapshotHint),
      formAutoSnapshot
        ? h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          h('label', { style: { ...styles.label, maxWidth: '220px' } },
            t.snapshotEvery,
            h('input', {
              style: styles.input,
              type: 'number',
              min: 1,
              max: 100,
              value: formSnapshotEvery,
              onChange: (event) => setFormSnapshotEvery(event.target.value),
            })),
          h('label', { style: { ...styles.label, maxWidth: '220px' } },
            t.snapshotMax,
            h('input', {
              style: styles.input,
              type: 'number',
              min: 1,
              max: 200,
              value: formSnapshotMax,
              onChange: (event) => setFormSnapshotMax(event.target.value),
            })))
        : null,
      h('p', { style: styles.hint }, t.storageBase),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.storageSqlTitle),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formStorage === 'sqlite',
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formStorage === 'sqlite' ? styles.switchOptionOn : {}) },
          onClick: () => setFormStorage('sqlite'),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formStorage === 'json',
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formStorage === 'json' ? styles.switchOptionOn : {}) },
          onClick: () => setFormStorage('json'),
        }, t.switchOff)),
      h('p', { style: styles.hint }, formStorage === 'sqlite' ? t.storageSqlOn : t.storageSqlOff),
      formStorage === 'sqlite' && data?.knowledgeStorage?.sqliteAvailable === false
        ? h('p', { style: styles.hint }, t.storageSqliteUnavailable)
        : null,
      formStorage === 'sqlite'
      && data?.knowledgeStorage?.sqliteAvailable !== false
      && data?.knowledgeStorage?.fts5Available === false
        ? h('p', { style: styles.hint }, t.storageFts5Unavailable)
        : null,
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.defaultPublic),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formDefaultPublic,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formDefaultPublic ? styles.switchOptionOn : {}) },
          onClick: () => setFormDefaultPublic(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formDefaultPublic,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formDefaultPublic ? styles.switchOptionOn : {}) },
          onClick: () => setFormDefaultPublic(false),
        }, t.switchOff)),
      h('p', { style: styles.hint }, t.defaultPublicHint),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.clearingTopic),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formTopical,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formTopical ? styles.switchOptionOn : {}) },
          onClick: () => setFormTopical(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formTopical,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formTopical ? styles.switchOptionOn : {}) },
          onClick: () => setFormTopical(false),
        }, t.switchOff)),
      h('p', { style: styles.hint }, t.clearingHint),
      formTopical
        ? h('div', { style: styles.grid2 },
          h('label', { style: styles.label },
            t.clearingThreshold,
            h('input', {
              style: styles.input,
              type: 'number',
              min: 0.01,
              max: 0.95,
              step: 0.01,
              value: formThreshold,
              onChange: (event) => setFormThreshold(event.target.value),
            })),
          h('label', { style: styles.label },
            t.clearingKeep,
            h('input', {
              style: styles.input,
              type: 'number',
              min: 1,
              max: 20,
              value: formKeepRecent,
              onChange: (event) => setFormKeepRecent(event.target.value),
            })),
          h('label', { style: styles.label },
            t.clearingKeepSteps,
            h('input', {
              style: styles.input,
              type: 'number',
              min: 1,
              max: 20,
              value: formKeepSteps,
              onChange: (event) => setFormKeepSteps(event.target.value),
            })))
        : null,
      h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
        h('label', { style: { ...styles.label, maxWidth: '220px' } },
          t.restoreBudget,
          h('input', {
            style: styles.input,
            type: 'number',
            min: 1000,
            max: 100000,
            step: 1000,
            value: formRestoreMax,
            onChange: (event) => setFormRestoreMax(event.target.value),
          })),
        h('label', { style: { ...styles.label, maxWidth: '260px' } },
          t.restoreReasoning,
          h('input', {
            style: styles.input,
            type: 'number',
            min: 0,
            max: 20000,
            step: 200,
            value: formRestoreReasoning,
            onChange: (event) => setFormRestoreReasoning(event.target.value),
          }))),
      h('p', { style: styles.hint }, t.restoreReasoningHint),
      h('p', { style: styles.hint }, t.storageHint),
      h('div', { style: styles.grid2 },
        h('label', { style: styles.label },
          t.fixedPath,
          h('input', {
            style: styles.input,
            value: formRoot,
            placeholder: 'D:\\ai\\工作区\\ai-for-memory-data',
            onChange: (event) => setFormRoot(event.target.value),
          })),
        h('label', { style: styles.label },
          t.dirName,
          h('input', {
            style: styles.input,
            value: formDir,
            onChange: (event) => setFormDir(event.target.value),
          }))),
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
      h('h4', { style: { ...styles.cardTitle, margin: '0 0 6px' } }, t.storageBackendTitle),
      h('p', { style: styles.hint }, t.storageBackendHint),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.storageBackendLabel),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formState.formStorageBackend !== 'network',
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formState.formStorageBackend !== 'network' ? styles.switchOptionOn : {}) },
          onClick: () => formState.setFormStorageBackend('local'),
        }, t.storageBackendLocal),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formState.formStorageBackend === 'network',
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formState.formStorageBackend === 'network' ? styles.switchOptionOn : {}) },
          onClick: () => formState.setFormStorageBackend('network'),
        }, t.storageBackendNetwork)),
      h('div', { style: styles.grid2 },
        h('label', { style: styles.label },
          t.networkLockStaleLabel,
          h('input', {
            style: styles.input,
            type: 'number',
            min: 5000,
            max: 600000,
            step: 1000,
            value: formState.formNetworkLockStale,
            onChange: (event) => formState.setFormNetworkLockStale(event.target.value),
          })),
        h('label', { style: styles.label },
          t.networkLockTimeoutLabel,
          h('input', {
            style: styles.input,
            type: 'number',
            min: 1000,
            max: 300000,
            step: 1000,
            value: formState.formNetworkLockTimeout,
            onChange: (event) => formState.setFormNetworkLockTimeout(event.target.value),
          }))),
      h('p', { style: styles.hint }, t.networkLockHint)),
      ) : null,
      isSettings && settingsSection === 'mcp'
      ? h('section', { style: styles.card },
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
      h('h3', { style: styles.cardTitle }, t.mcpTitle),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.mcpEnabledLabel),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formMcpEnabled,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formMcpEnabled ? styles.switchOptionOn : {}) },
          onClick: () => setFormMcpEnabled(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formMcpEnabled,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formMcpEnabled ? styles.switchOptionOn : {}) },
          onClick: () => setFormMcpEnabled(false),
        }, t.switchOff)),
      h('p', { style: styles.hint }, t.mcpHint),
      capabilityRow(t.capabilityMcpLabel, formCapabilityMcp, setFormCapabilityMcp),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.mcpToolsLabel),
        h('button', {
          type: 'button',
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formMcpTools.length === 0 ? styles.switchOptionOn : {}) },
          'aria-pressed': formMcpTools.length === 0,
          onClick: () => setFormMcpTools([]),
        }, t.mcpToolsAll)),
      h('p', { style: styles.hint }, t.mcpToolsHint),
      h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
        ...['aim_roots', 'aim_search', 'aim_remember', 'aim_status', 'aim_context_list', 'aim_context_restore']
          .map((name) => {
            const active = formMcpTools.length === 0 || formMcpTools.includes(name);
            return h('button', {
              key: name,
              type: 'button',
              className: 'aim-btn',
              'aria-pressed': active,
              style: {
                ...styles.button,
                opacity: active ? 1 : 0.55,
              },
              onClick: () => setFormMcpTools((current) => {
                if (current.length === 0) return [name];
                if (current.includes(name)) {
                  const next = current.filter((value) => value !== name);
                  return next.length === 0 ? [] : next;
                }
                return [...current, name];
              }),
            }, name);
          })),
      h('label', { style: styles.label },
        t.mcpUrlLabel,
        h('input', {
          style: styles.input,
          readOnly: true,
          value: mcpUrl,
          onFocus: (event) => event.target.select(),
        })),
      h('label', { style: styles.label },
        t.mcpTokenLabel,
        h('input', {
          style: styles.input,
          type: 'password',
          value: formMcpToken,
          placeholder: mcpHasToken ? t.mcpTokenSaved : t.mcpTokenNone,
          onChange: (event) => setFormMcpToken(event.target.value),
        })),
      mcpTokenFile
        ? h('p', { style: styles.hint }, `${t.mcpTokenAuto}: ${mcpTokenFile}`)
        : null,
      h('div', { style: styles.actions },
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.button,
          disabled: !formMcpEnabled,
          onClick: rotateMcpToken,
        }, t.mcpRotate))),
      ) : null,
      isSettings && settingsSection === 'externalApi'
      ? h('section', { style: styles.card },
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
      h('h3', { style: styles.cardTitle }, t.externalApiTitle),
      h('p', { style: styles.hint }, t.externalApiHint),
      capabilityRow(t.capabilityExternalApiLabel, formState.formCapabilityExternalApi, formState.setFormCapabilityExternalApi),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.externalApiEnabledLabel),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formState.formExternalApiEnabled,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formState.formExternalApiEnabled ? styles.switchOptionOn : {}) },
          onClick: () => formState.setFormExternalApiEnabled(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formState.formExternalApiEnabled,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formState.formExternalApiEnabled ? styles.switchOptionOn : {}) },
          onClick: () => formState.setFormExternalApiEnabled(false),
        }, t.switchOff)),
      h('div', { style: styles.grid2 },
        h('label', { style: styles.label },
          t.externalApiHostLabel,
          h('input', {
            style: styles.input,
            value: formState.formExternalApiHost,
            placeholder: '127.0.0.1',
            onChange: (event) => formState.setFormExternalApiHost(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalApiPortLabel,
          h('input', {
            style: styles.input,
            type: 'number',
            min: 1,
            max: 65535,
            value: formState.formExternalApiPort,
            onChange: (event) => formState.setFormExternalApiPort(event.target.value),
          }))),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.externalApiAllowRemoteLabel),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formState.formExternalApiAllowRemote,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formState.formExternalApiAllowRemote ? styles.switchOptionOn : {}) },
          onClick: () => formState.setFormExternalApiAllowRemote(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formState.formExternalApiAllowRemote,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formState.formExternalApiAllowRemote ? styles.switchOptionOn : {}) },
          onClick: () => formState.setFormExternalApiAllowRemote(false),
        }, t.switchOff)),
      h('p', { style: styles.hint }, t.externalApiAllowRemoteHint),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.externalApiAllowWritesLabel),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formState.formExternalApiAllowWrites,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formState.formExternalApiAllowWrites ? styles.switchOptionOn : {}) },
          onClick: () => formState.setFormExternalApiAllowWrites(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formState.formExternalApiAllowWrites,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formState.formExternalApiAllowWrites ? styles.switchOptionOn : {}) },
          onClick: () => formState.setFormExternalApiAllowWrites(false),
        }, t.switchOff)),
      h('p', { style: styles.hint }, t.externalApiAllowWritesHint),
      h('label', { style: styles.label },
        t.externalApiTokenLabel,
        h('input', {
          style: styles.input,
          type: 'password',
          value: formState.formExternalApiToken,
          placeholder: t.externalApiTokenPlaceholder,
          onChange: (event) => formState.setFormExternalApiToken(event.target.value),
        })),
      h('p', { style: styles.hint }, t.externalApiTokenHint)),
      h('label', { style: styles.label },
        t.externalApiReadTokenLabel,
        h('input', {
          style: styles.input,
          type: 'password',
          value: formState.formExternalApiReadToken,
          placeholder: t.externalApiReadTokenPlaceholder,
          onChange: (event) => formState.setFormExternalApiReadToken(event.target.value),
        })),
      h('p', { style: styles.hint }, t.externalApiReadTokenHint),
      h('label', { style: styles.label },
        t.externalApiAllowedRootsLabel,
        h('textarea', {
          style: { ...styles.input, minHeight: '64px' },
          value: formState.formExternalApiAllowedRoots,
          onChange: (event) => formState.setFormExternalApiAllowedRoots(event.target.value),
        })),
      h('p', { style: styles.hint }, t.externalApiAllowedRootsHint),
      h('label', { style: styles.label },
        t.externalApiReadRootsLabel,
        h('textarea', {
          style: { ...styles.input, minHeight: '64px' },
          value: formState.formExternalApiReadRoots,
          onChange: (event) => formState.setFormExternalApiReadRoots(event.target.value),
        })),
      h('p', { style: styles.hint }, t.externalApiReadRootsHint),
      h('div', { style: styles.grid2 },
        h('label', { style: styles.label },
          t.externalApiCategoryLabel,
          h('input', {
            style: styles.input,
            value: formState.formExternalApiCategory,
            placeholder: 'project_facts',
            onChange: (event) => formState.setFormExternalApiCategory(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalApiReadCategoryLabel,
          h('input', {
            style: styles.input,
            value: formState.formExternalApiReadCategory,
            placeholder: t.externalApiReadCategoryPlaceholder,
            onChange: (event) => formState.setFormExternalApiReadCategory(event.target.value),
          }))),
      h('p', { style: styles.hint }, t.externalApiCategoryHint),
      h('p', { style: styles.hint }, t.externalApiReadCategoryHint),
      h('div', { style: styles.grid2 },
        h('label', { style: styles.label },
          t.externalApiMaxTopKLabel,
          h('input', {
            style: styles.input,
            type: 'number',
            min: 1,
            max: 50,
            value: formState.formExternalApiMaxTopK,
            onChange: (event) => formState.setFormExternalApiMaxTopK(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalApiReadMaxTopKLabel,
          h('input', {
            style: styles.input,
            type: 'number',
            min: 1,
            max: 50,
            value: formState.formExternalApiReadMaxTopK,
            onChange: (event) => formState.setFormExternalApiReadMaxTopK(event.target.value),
          }))),
      h('p', { style: styles.hint }, t.externalApiMaxTopKHint),
      ) : null,
      isSettings && settingsSection === 'capabilities'
      ? h('section', { style: styles.card },
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
      h('h3', { style: styles.cardTitle }, t.capabilityTitle),
      h('p', { style: styles.hint }, t.capabilityHint),
      ...[
        [t.capabilityExportLabel, formCapabilityExport, setFormCapabilityExport],
        [t.capabilityForgetLabel, formCapabilityForget, setFormCapabilityForget],
        [t.capabilityRepairLabel, formCapabilityRepair, setFormCapabilityRepair],
      ].map(([label, value, setter], index) => h('div', { key: `capability-${index}`, style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, label),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': value === true,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(value === true ? styles.switchOptionOn : {}) },
          onClick: () => setter(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': value !== true,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(value !== true ? styles.switchOptionOn : {}) },
          onClick: () => setter(false),
        }, t.switchOff)))),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.allowLocalValidatorWriteLabel),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formAllowLocalValidatorWrite === true,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formAllowLocalValidatorWrite === true ? styles.switchOptionOn : {}) },
          onClick: () => setFormAllowLocalValidatorWrite(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formAllowLocalValidatorWrite !== true,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formAllowLocalValidatorWrite !== true ? styles.switchOptionOn : {}) },
          onClick: () => setFormAllowLocalValidatorWrite(false),
        }, t.switchOff)),
      h('p', { style: styles.hint }, t.allowLocalValidatorWriteHint)) : null)
    );
  }

  /**
   * Settings/session form state.
   *
   * Deliberately outside SettingsView: these values must survive a tab switch
   * (an unsaved edit is kept), so the state lives at panel scope while the
   * view only renders it. Loading, defaults and submission still live in
   * Dashboard; moving the settings actions in is the next slice.
   */
  function useSettingsFormState() {
    const [formRoot, setFormRoot] = React.useState('');
    const [formDir, setFormDir] = React.useState('.ai-for-memory');
    const [formMode, setFormMode] = React.useState('manual');
    const [formEngineLifecycle, setFormEngineLifecycle] = React.useState('manual');
    const [formEnginePreferredEmbedding, setFormEnginePreferredEmbedding] = React.useState('');
    const [formEnginePreferredRerank, setFormEnginePreferredRerank] = React.useState('');
    const [formEnginePreferredChat, setFormEnginePreferredChat] = React.useState('');
    const [formEngineStartCount, setFormEngineStartCount] = React.useState(1);
    const [formEngineStartupTimeout, setFormEngineStartupTimeout] = React.useState(120000);
    const [formLocalModelsRoot, setFormLocalModelsRoot] = React.useState('');
    const [formLocalLlamaServer, setFormLocalLlamaServer] = React.useState('');
    const [formRounds, setFormRounds] = React.useState(5);
    const [formAutoSnapshot, setFormAutoSnapshot] = React.useState(true);
    const [formSnapshotEvery, setFormSnapshotEvery] = React.useState(5);
    const [formSnapshotMax, setFormSnapshotMax] = React.useState(10);
    const [formUsage, setFormUsage] = React.useState(50);
    const [formMaxTokens, setFormMaxTokens] = React.useState(60000);
    const [formToolsMode, setFormToolsMode] = React.useState('core');
    const [formEnabledTools, setFormEnabledTools] = React.useState(null);
    const [formDisabledFeatures, setFormDisabledFeatures] = React.useState([]);
    const [formPrefetchEnabled, setFormPrefetchEnabled] = React.useState(true);
    const [formPrefetchDocs, setFormPrefetchDocs] = React.useState(24);
    const [formPrefetchContexts, setFormPrefetchContexts] = React.useState(2);
    const [formPrefetchMiB, setFormPrefetchMiB] = React.useState(8);
    const [formTriggerCue, setFormTriggerCue] = React.useState(true);
    const [formTriggerError, setFormTriggerError] = React.useState(true);
    const [formTriggerWrite, setFormTriggerWrite] = React.useState(true);
    const [formTriggerMaxHits, setFormTriggerMaxHits] = React.useState(3);
    const [formTriggerBudget, setFormTriggerBudget] = React.useState(480);
    const [formQueryExpand, setFormQueryExpand] = React.useState(true);
    const [formLocalRerank, setFormLocalRerank] = React.useState(false);
    const [formLlmRewrite, setFormLlmRewrite] = React.useState(false);
    const [formDefaultPublic, setFormDefaultPublic] = React.useState(false);
    const [formTopical, setFormTopical] = React.useState(true);
    const [formThreshold, setFormThreshold] = React.useState(0.05);
    const [formKeepRecent, setFormKeepRecent] = React.useState(2);
    const [formKeepSteps, setFormKeepSteps] = React.useState(3);
    const [formRestoreMax, setFormRestoreMax] = React.useState(12000);
    const [formRestoreReasoning, setFormRestoreReasoning] = React.useState(2000);
    const [formMemoryTrigger, setFormMemoryTrigger] = React.useState(true);
    const [formResetCooldown, setFormResetCooldown] = React.useState(20);
    const [formResetsPerTurn, setFormResetsPerTurn] = React.useState(3);
    const [formContextExternalTimeout, setFormContextExternalTimeout] = React.useState(20000);
    const [formRawBudgetBytes, setFormRawBudgetBytes] = React.useState(524288);
    const [formRecencyWeight, setFormRecencyWeight] = React.useState(0.35);
    const [formRecencyGapFill, setFormRecencyGapFill] = React.useState(2);
    const [formBm25K1, setFormBm25K1] = React.useState(1.2);
    const [formBm25B, setFormBm25B] = React.useState(0.2);
    const [formLibraryCacheBytes, setFormLibraryCacheBytes] = React.useState(67108864);
    const [formLibraryCacheMinEntries, setFormLibraryCacheMinEntries] = React.useState(1);
    const [formLibraryCacheMinBytes, setFormLibraryCacheMinBytes] = React.useState(0);
    const [formTtlDays, setFormTtlDays] = React.useState(0);
    const [formSweepGrace, setFormSweepGrace] = React.useState(7);
    const [formSweepMax, setFormSweepMax] = React.useState(50);
    const [formRedactSecrets, setFormRedactSecrets] = React.useState(true);
    const [formMaxExportBytes, setFormMaxExportBytes] = React.useState(67108864);
    const [formMaxContext, setFormMaxContext] = React.useState(30000);
    const [formTopK, setFormTopK] = React.useState(5);
    const [formReviewHighRiskOnly, setFormReviewHighRiskOnly] = React.useState(true);
    const [formMaxContent, setFormMaxContent] = React.useState(20000);
    const [formMaxSnapshotBytes, setFormMaxSnapshotBytes] = React.useState(262144);
    const [formMaxClearTurns, setFormMaxClearTurns] = React.useState(8);
    const [formMinClearChars, setFormMinClearChars] = React.useState(200);
    const [formMaxClearChars, setFormMaxClearChars] = React.useState(120000);
    const [formAutoKnowledge, setFormAutoKnowledge] = React.useState(true);
    const [formKnowledgeReviewQueue, setFormKnowledgeReviewQueue] = React.useState(false);
    const [formAutoKnowledgeLimit, setFormAutoKnowledgeLimit] = React.useState(10);
    const [formAutoDecisionLog, setFormAutoDecisionLog] = React.useState(true);
    const [formStagingRetention, setFormStagingRetention] = React.useState(30);
    const [formContextRetention, setFormContextRetention] = React.useState(0);
    const [formDecisionRetention, setFormDecisionRetention] = React.useState(0);
    const [formAutoDecisionRetention, setFormAutoDecisionRetention] = React.useState(90);
    const [formBackupRetention, setFormBackupRetention] = React.useState(0);
    const [formRequestAnchor, setFormRequestAnchor] = React.useState(true);
    const [formUserProfileInject, setFormUserProfileInject] = React.useState(false);
    const [formUserProfileChars, setFormUserProfileChars] = React.useState(400);
    const [formUserProfileDefaultScope, setFormUserProfileDefaultScope] = React.useState('session');
    const [formRetrievalMode, setFormRetrievalMode] = React.useState('auto');
    const [formWorkerMode, setFormWorkerMode] = React.useState('auto');
    const [formRetrievalOverrides, setFormRetrievalOverrides] = React.useState({});
    const [formMcpEnabled, setFormMcpEnabled] = React.useState(false);
    const [formCapabilityExport, setFormCapabilityExport] = React.useState(false);
    const [formCapabilityForget, setFormCapabilityForget] = React.useState(false);
    const [formCapabilityRepair, setFormCapabilityRepair] = React.useState(false);
    const [formAllowLocalValidatorWrite, setFormAllowLocalValidatorWrite] = React.useState(false);
    const [formCapabilityMcp, setFormCapabilityMcp] = React.useState(false);
    const [formCapabilityApi, setFormCapabilityApi] = React.useState(false);
    const [formMcpTools, setFormMcpTools] = React.useState([]);
    const [formMcpToken, setFormMcpToken] = React.useState('');
    const [formStorageBackend, setFormStorageBackend] = React.useState('local');
    const [formNetworkLockStale, setFormNetworkLockStale] = React.useState(60000);
    const [formNetworkLockTimeout, setFormNetworkLockTimeout] = React.useState(30000);
    const [formExternalApiEnabled, setFormExternalApiEnabled] = React.useState(false);
    const [formExternalApiHost, setFormExternalApiHost] = React.useState('127.0.0.1');
    const [formExternalApiPort, setFormExternalApiPort] = React.useState(8765);
    const [formExternalApiToken, setFormExternalApiToken] = React.useState('');
    const [formExternalApiReadToken, setFormExternalApiReadToken] = React.useState('');
    const [formExternalApiAllowedRoots, setFormExternalApiAllowedRoots] = React.useState('');
    const [formExternalApiReadRoots, setFormExternalApiReadRoots] = React.useState('');
    const [formExternalApiCategory, setFormExternalApiCategory] = React.useState('');
    const [formExternalApiReadCategory, setFormExternalApiReadCategory] = React.useState('');
    const [formExternalApiMaxTopK, setFormExternalApiMaxTopK] = React.useState(50);
    const [formExternalApiReadMaxTopK, setFormExternalApiReadMaxTopK] = React.useState(50);
    const [formExternalApiAllowRemote, setFormExternalApiAllowRemote] = React.useState(false);
    const [formExternalApiAllowWrites, setFormExternalApiAllowWrites] = React.useState(false);
    const [formCapabilityExternalApi, setFormCapabilityExternalApi] = React.useState(false);
    const [formStorage, setFormStorage] = React.useState('json');
    const [formNetworkEnabled, setFormNetworkEnabled] = React.useState(false);
    const [formNetworkAuto, setFormNetworkAuto] = React.useState(false);
    const [formNetworkAutoInterval, setFormNetworkAutoInterval] = React.useState(15);
    const [formNetworkRole, setFormNetworkRole] = React.useState('peer');
    const [formNetworkRemote, setFormNetworkRemote] = React.useState('');
    const [formNetworkGroup, setFormNetworkGroup] = React.useState('');
    const [formNetworkPaths, setFormNetworkPaths] = React.useState(['knowledge', 'archive', 'decisions', 'snapshots']);
    const [formExternalBase, setFormExternalBase] = React.useState('');
    const [formExternalModel, setFormExternalModel] = React.useState('');
    const [formExternalTimeout, setFormExternalTimeout] = React.useState(60000);
    const [formEmbedBase, setFormEmbedBase] = React.useState('');
    const [formEmbedModel, setFormEmbedModel] = React.useState('');
    const [formRerankBase, setFormRerankBase] = React.useState('');
    const [formRerankModel, setFormRerankModel] = React.useState('');
    const [formExternalKey, setFormExternalKey] = React.useState('');
    const [formEmbedKey, setFormEmbedKey] = React.useState('');
    const [formRerankKey, setFormRerankKey] = React.useState('');
    const [formPreset, setFormPreset] = React.useState('custom');
    const [formArchiveExternal, setFormArchiveExternal] = React.useState(false);
    const [formKnowledgeExternal, setFormKnowledgeExternal] = React.useState(false);
    const [formContextExternal, setFormContextExternal] = React.useState(false);
    const [formName, setFormName] = React.useState('');
    const [formPublic, setFormPublic] = React.useState(true);
    const [formViewers, setFormViewers] = React.useState([]);
    return {
      formRoot, setFormRoot, formDir,
      setFormDir, formMode, setFormMode,
      formEngineLifecycle, setFormEngineLifecycle, formEnginePreferredEmbedding,
      setFormEnginePreferredEmbedding, formEnginePreferredRerank, setFormEnginePreferredRerank,
      formEnginePreferredChat, setFormEnginePreferredChat, formEngineStartCount,
      setFormEngineStartCount, formEngineStartupTimeout, setFormEngineStartupTimeout,
      formLocalModelsRoot, setFormLocalModelsRoot, formLocalLlamaServer,
      setFormLocalLlamaServer, formRounds, setFormRounds,
      formAutoSnapshot, setFormAutoSnapshot, formSnapshotEvery,
      setFormSnapshotEvery, formSnapshotMax, setFormSnapshotMax,
      formUsage, setFormUsage, formMaxTokens,
      setFormMaxTokens, formToolsMode, setFormToolsMode, formEnabledTools, setFormEnabledTools,
      formDisabledFeatures, setFormDisabledFeatures,
      formPrefetchEnabled, setFormPrefetchEnabled, formPrefetchDocs,
      setFormPrefetchDocs, formPrefetchContexts, setFormPrefetchContexts,
      formPrefetchMiB, setFormPrefetchMiB, formTriggerCue,
      setFormTriggerCue, formTriggerError, setFormTriggerError,
      formTriggerWrite, setFormTriggerWrite, formTriggerMaxHits,
      setFormTriggerMaxHits, formTriggerBudget, setFormTriggerBudget,
      formQueryExpand, setFormQueryExpand, formLocalRerank,
      setFormLocalRerank, formLlmRewrite, setFormLlmRewrite,
      formDefaultPublic, setFormDefaultPublic, formTopical,
      setFormTopical, formThreshold, setFormThreshold,
      formKeepRecent, setFormKeepRecent, formKeepSteps,
      setFormKeepSteps, formRestoreMax, setFormRestoreMax,
      formRestoreReasoning, setFormRestoreReasoning, formMemoryTrigger,
      setFormMemoryTrigger, formResetCooldown, setFormResetCooldown,
      formResetsPerTurn, setFormResetsPerTurn, formContextExternalTimeout,
      setFormContextExternalTimeout, formRawBudgetBytes, setFormRawBudgetBytes,
      formRecencyWeight, setFormRecencyWeight, formRecencyGapFill,
      setFormRecencyGapFill, formBm25K1, setFormBm25K1,
      formBm25B, setFormBm25B, formLibraryCacheBytes,
      setFormLibraryCacheBytes, formLibraryCacheMinEntries, setFormLibraryCacheMinEntries,
      formLibraryCacheMinBytes, setFormLibraryCacheMinBytes, formTtlDays,
      setFormTtlDays, formSweepGrace, setFormSweepGrace,
      formSweepMax, setFormSweepMax, formRedactSecrets,
      setFormRedactSecrets, formMaxExportBytes, setFormMaxExportBytes,
      formMaxContext, setFormMaxContext, formTopK,
      setFormTopK, formReviewHighRiskOnly, setFormReviewHighRiskOnly,
      formMaxContent, setFormMaxContent, formMaxSnapshotBytes,
      setFormMaxSnapshotBytes, formMaxClearTurns, setFormMaxClearTurns,
      formMinClearChars, setFormMinClearChars, formMaxClearChars,
      setFormMaxClearChars, formAutoKnowledge, setFormAutoKnowledge,
      formKnowledgeReviewQueue, setFormKnowledgeReviewQueue,
      formAutoKnowledgeLimit, setFormAutoKnowledgeLimit, formAutoDecisionLog,
      setFormAutoDecisionLog, formStagingRetention, setFormStagingRetention,
      formContextRetention, setFormContextRetention, formDecisionRetention,
      setFormDecisionRetention, formAutoDecisionRetention, setFormAutoDecisionRetention,
      formBackupRetention, setFormBackupRetention, formRequestAnchor,
      setFormRequestAnchor, formUserProfileInject, setFormUserProfileInject,
      formUserProfileChars, setFormUserProfileChars,
      formUserProfileDefaultScope, setFormUserProfileDefaultScope, formRetrievalMode,
      setFormRetrievalMode, formWorkerMode, setFormWorkerMode,
      formRetrievalOverrides, setFormRetrievalOverrides, formMcpEnabled,
      setFormMcpEnabled, formCapabilityExport, setFormCapabilityExport,
      formCapabilityForget, setFormCapabilityForget, formCapabilityRepair,
      setFormCapabilityRepair, formAllowLocalValidatorWrite, setFormAllowLocalValidatorWrite,
      formCapabilityMcp, setFormCapabilityMcp, formCapabilityApi,
      setFormCapabilityApi, formMcpTools, setFormMcpTools,
      formMcpToken, setFormMcpToken, formStorageBackend, setFormStorageBackend,
      formNetworkLockStale, setFormNetworkLockStale, formNetworkLockTimeout,
      setFormNetworkLockTimeout, formExternalApiEnabled, setFormExternalApiEnabled,
      formExternalApiHost, setFormExternalApiHost, formExternalApiPort,
      setFormExternalApiPort, formExternalApiToken, setFormExternalApiToken,
      formExternalApiReadToken, setFormExternalApiReadToken,
      formExternalApiAllowedRoots, setFormExternalApiAllowedRoots,
      formExternalApiReadRoots, setFormExternalApiReadRoots,
      formExternalApiCategory, setFormExternalApiCategory,
      formExternalApiReadCategory, setFormExternalApiReadCategory,
      formExternalApiMaxTopK, setFormExternalApiMaxTopK,
      formExternalApiReadMaxTopK, setFormExternalApiReadMaxTopK,
      formExternalApiAllowRemote, setFormExternalApiAllowRemote,
      formExternalApiAllowWrites, setFormExternalApiAllowWrites,
      formCapabilityExternalApi, setFormCapabilityExternalApi, formStorage,
      setFormStorage, formNetworkEnabled, setFormNetworkEnabled,
      formNetworkAuto, setFormNetworkAuto,
      formNetworkAutoInterval, setFormNetworkAutoInterval,
      formNetworkRole, setFormNetworkRole, formNetworkRemote,
      setFormNetworkRemote, formNetworkGroup, setFormNetworkGroup,
      formNetworkPaths, setFormNetworkPaths, formExternalBase,
      setFormExternalBase, formExternalModel, setFormExternalModel,
      formExternalTimeout, setFormExternalTimeout, formEmbedBase,
      setFormEmbedBase, formEmbedModel, setFormEmbedModel,
      formRerankBase, setFormRerankBase, formRerankModel,
      setFormRerankModel, formExternalKey, setFormExternalKey,
      formEmbedKey, setFormEmbedKey, formRerankKey,
      setFormRerankKey, formPreset, setFormPreset,
      formArchiveExternal, setFormArchiveExternal, formKnowledgeExternal,
      setFormKnowledgeExternal, formContextExternal, setFormContextExternal,
      formName, setFormName, formPublic,
      setFormPublic, formViewers, setFormViewers,
    };
  }


  /**
   * Settings actions: config, network, local engines, retention and RAG build.
   *
   * Called after load() and showTool() exist, and before the views are built,
   * so the actions can be passed straight to SettingsView/OverviewView. The
   * function bodies are unchanged; shared panel state stays in Dashboard and
   * arrives through the named arguments.
   */
  function useSettingsActions({
    data,
    formState,
    load,
    markSettingsSaved,
    localCtxDrafts,
    scope,
    selectedRoot,
    setExternalProbing,
    setExternalStatus,
    setLocalCtxDrafts,
    setLocalModelBusy,
    setLocalPathsBusy,
    setNetworkBusy,
    setNetworkStatus,
    setNotice,
    setRagBusy,
    setRagIndex,
    setRetentionBusy,
    setSaving,
    showTool,
    cloudDraft,
    llamaBinary,
    llamaCtx,
    llamaExtra,
    llamaKind,
    llamaModelKind,
    llamaModelPath,
    llamaPooling,
    llamaPort,
    llamaSelected,
    llamaTimeout,
    settingsSection,
    setCloudBusy,
    setCloudCurrent,
    setCloudDraft,
    setCloudModels,
    setCloudNotice,
    setCloudProviders,
  }) {
    const {
      formAllowLocalValidatorWrite,
      formArchiveExternal,
      formAutoDecisionLog,
      formAutoDecisionRetention,
      formAutoKnowledge,
      formKnowledgeReviewQueue,
      formAutoKnowledgeLimit,
      formAutoSnapshot,
      formBackupRetention,
      formBm25B,
      formBm25K1,
      formCapabilityApi,
      formCapabilityExport,
      formCapabilityForget,
      formCapabilityMcp,
      formCapabilityRepair,
      formContextExternal,
      formContextExternalTimeout,
      formContextRetention,
      formDecisionRetention,
      formDefaultPublic,
      formDir,
      formEmbedBase,
      formEmbedKey,
      formEmbedModel,
      formEngineLifecycle,
      formEnginePreferredChat,
      formEnginePreferredEmbedding,
      formEnginePreferredRerank,
      formEngineStartCount,
      formEngineStartupTimeout,
      formExternalBase,
      formExternalKey,
      formExternalModel,
      formExternalTimeout,
      formKeepRecent,
      formKeepSteps,
      formKnowledgeExternal,
      formLibraryCacheBytes,
      formLibraryCacheMinBytes,
      formLibraryCacheMinEntries,
      formLlmRewrite,
      formLocalLlamaServer,
      formLocalModelsRoot,
      formLocalRerank,
      formMaxClearChars,
      formMaxClearTurns,
      formMaxContent,
      formMaxContext,
      formMaxExportBytes,
      formMaxSnapshotBytes,
      formMaxTokens,
      formMcpEnabled,
      formMcpToken,
      formMcpTools,
      formMemoryTrigger,
      formMinClearChars,
      formMode,
      formNetworkEnabled,
      formNetworkAuto,
      formNetworkAutoInterval,
      formNetworkGroup,
      formNetworkPaths,
      formNetworkRemote,
      formNetworkRole,
      formPrefetchContexts,
      formPrefetchDocs,
      formPrefetchEnabled,
      formPrefetchMiB,
      formQueryExpand,
      formRawBudgetBytes,
      formRecencyGapFill,
      formRecencyWeight,
      formRedactSecrets,
      formRequestAnchor,
      formRerankBase,
      formRerankKey,
      formRerankModel,
      formResetCooldown,
      formResetsPerTurn,
      formRestoreMax,
      formRestoreReasoning,
      formRetrievalMode,
      formRetrievalOverrides,
      formReviewHighRiskOnly,
      formRoot,
      formRounds,
      formSnapshotEvery,
      formSnapshotMax,
      formStagingRetention,
      formStorage,
      formSweepGrace,
      formSweepMax,
      formThreshold,
      formToolsMode,
      formEnabledTools,
      formDisabledFeatures,
      formTopK,
      formTopical,
      formTriggerBudget,
      formTriggerCue,
      formTriggerError,
      formTriggerMaxHits,
      formTriggerWrite,
      formTtlDays,
      formUsage,
      formUserProfileChars,
      formUserProfileDefaultScope,
      formUserProfileInject,
      formWorkerMode,
      setFormEmbedKey,
      setFormExternalKey,
      setFormMcpToken,
      setFormNetworkPaths,
      setFormRerankKey,

      setFormEmbedBase,
      setFormEmbedModel,
      setFormEnginePreferredChat,
      setFormRerankBase,
      setFormRerankModel,    } = formState;
    const saveConfig = async () => {
      setSaving(true);
      setNotice(null);
      // `Number('')` is 0, which is a valid value for several fields but not
      // the intended meaning of an emptied input. Treat blank as "use the
      // documented default"; an explicit 0 still survives.
      const numberOrDefault = (value, fallback) => {
        const text = String(value ?? '').trim();
        return text === '' ? fallback : Number(text);
      };
      const body = {
        root: formRoot.trim(),
        directoryName: formDir.trim(),
        autoEnabled: formMode === 'auto',
        autoEveryRounds: Number(formRounds) || 5,
        engineLifecycle: formEngineLifecycle,
        enginePreferredEmbedding: formEnginePreferredEmbedding.trim(),
        enginePreferredRerank: formEnginePreferredRerank.trim(),
        enginePreferredChat: formEnginePreferredChat.trim(),
        engineStartCount: Math.max(0, Math.min(20, Math.floor(Number(formEngineStartCount)) || 0)),
        engineStartupTimeoutMs: Math.max(1000, Math.min(600000, Math.floor(Number(formEngineStartupTimeout)) || 120000)),
        localModelsRoot: formLocalModelsRoot.trim(),
        localLlamaServer: formLocalLlamaServer.trim(),
        autoSnapshot: formAutoSnapshot,
        autoSnapshotEvery: Number(formSnapshotEvery) || 5,
        autoSnapshotMax: Number(formSnapshotMax) || 10,
        contextUsagePercent: Number(formUsage) || 50,
        // 0 is a valid value ("no absolute cap"), so it must survive the form
        // rather than fall back to the default the way an emptied field does.
        contextMaxTokens: formMaxTokens === ''
          ? 60000
          : Math.max(0, Math.floor(Number(formMaxTokens)) || 0),
        toolsMode: formToolsMode === 'full' ? 'full' : 'core',
        enabledTools: Array.isArray(formEnabledTools) ? formEnabledTools : null,
        disabledFeatures: Array.isArray(formDisabledFeatures) ? formDisabledFeatures : [],
        prefetchEnabled: formPrefetchEnabled,
        prefetchMaxDocs: numberOrDefault(formPrefetchDocs, 24),
        prefetchMaxContexts: numberOrDefault(formPrefetchContexts, 2),
        // The panel edits MiB; the config key counts bytes.
        prefetchMaxBytes: Math.max(0, Math.round(numberOrDefault(formPrefetchMiB, 8) * 1048576)),
        triggerOnCue: formTriggerCue,
        triggerOnError: formTriggerError,
        triggerOnWrite: formTriggerWrite,
        triggerMaxHits: numberOrDefault(formTriggerMaxHits, 3),
        triggerBudgetChars: numberOrDefault(formTriggerBudget, 480),
        defaultPublic: formDefaultPublic,
        topicalClear: formTopical,
        workerMode: formWorkerMode,
        retrievalMode: formRetrievalMode,
        retrievalOverrides: formRetrievalOverrides,
        mcpEnabled: formMcpEnabled,
        mcpToken: formMcpToken.trim(),
        capabilityExport: formCapabilityExport,
        capabilityForget: formCapabilityForget,
        capabilityRepair: formCapabilityRepair,
        allowLocalValidatorWrite: formAllowLocalValidatorWrite,
        capabilityMcp: formCapabilityMcp,
        capabilityApi: formCapabilityApi,
        mcpTools: formMcpTools,
        storageBackend: formState.formStorageBackend,
        networkLockStaleMs: Math.max(5000, Math.floor(numberOrDefault(formState.formNetworkLockStale, 60000)) || 60000),
        networkLockTimeoutMs: Math.max(1000, Math.floor(numberOrDefault(formState.formNetworkLockTimeout, 30000)) || 30000),
        externalApiEnabled: formState.formExternalApiEnabled,
        externalApiHost: formState.formExternalApiHost.trim(),
        externalApiPort: Math.max(1, Math.min(65535, Math.floor(numberOrDefault(formState.formExternalApiPort, 8765)) || 8765)),
        externalApiToken: formState.formExternalApiToken.trim(),
        externalApiReadToken: formState.formExternalApiReadToken.trim(),
        externalApiAllowedRoots: formState.formExternalApiAllowedRoots
          .split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
        externalApiReadRoots: formState.formExternalApiReadRoots
          .split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
        externalApiCategory: formState.formExternalApiCategory.trim(),
        externalApiReadCategory: formState.formExternalApiReadCategory.trim(),
        externalApiMaxTopK: Math.max(1, Math.min(50, Math.floor(numberOrDefault(formState.formExternalApiMaxTopK, 50)) || 50)),
        externalApiReadMaxTopK: Math.max(1, Math.min(50, Math.floor(numberOrDefault(formState.formExternalApiReadMaxTopK, 50)) || 50)),
        externalApiAllowRemote: formState.formExternalApiAllowRemote,
        externalApiAllowWrites: formState.formExternalApiAllowWrites,
        capabilityExternalApi: formState.formCapabilityExternalApi,
        knowledgeBackend: formStorage,
        similarityThreshold: Number(formThreshold) || 0.05,
        keepRecentTurns: Number(formKeepRecent) || 2,
        keepRecentSteps: Number(formKeepSteps) || 3,
        restoreMaxChars: Number(formRestoreMax) || 12000,
        // 0 is a valid value ("no excerpts"), so a blank field falls back to the
        // default instead of silently disabling them.
        restoreReasoningChars: Math.max(0, Math.floor(numberOrDefault(formRestoreReasoning, 2000)) || 0),
        memoryTrigger: formMemoryTrigger,
        contextResetCooldownSteps: Math.max(0, Math.floor(numberOrDefault(formResetCooldown, 20)) || 0),
        contextResetsPerTurn: Math.max(0, Math.floor(numberOrDefault(formResetsPerTurn, 3)) || 0),
        contextExternalTimeoutMs: Math.max(1000, Math.floor(numberOrDefault(formContextExternalTimeout, 20000)) || 20000),
        contextRawBudgetBytes: Math.max(16384, Math.floor(numberOrDefault(formRawBudgetBytes, 524288)) || 524288),
        recencyWeight: Math.max(0, numberOrDefault(formRecencyWeight, 0.35)),
        recencyGapFill: Math.max(0, Math.floor(numberOrDefault(formRecencyGapFill, 2)) || 0),
        bm25K1: Math.max(0.1, Math.min(3, numberOrDefault(formBm25K1, 1.2))),
        bm25B: Math.max(0, Math.min(1, numberOrDefault(formBm25B, 0.2))),
        libraryCacheBytes: Math.max(1048576, Math.floor(numberOrDefault(formLibraryCacheBytes, 67108864)) || 67108864),
        libraryCacheMinEntries: Math.max(1, Math.floor(numberOrDefault(formLibraryCacheMinEntries, 1)) || 1),
        libraryCacheMinBytes: Math.max(0, Math.floor(numberOrDefault(formLibraryCacheMinBytes, 0)) || 0),
        ttlDays: Math.max(0, Math.floor(numberOrDefault(formTtlDays, 0)) || 0),
        sweepGraceDays: Math.max(0, Math.floor(numberOrDefault(formSweepGrace, 7)) || 0),
        sweepMax: Math.max(1, Math.floor(numberOrDefault(formSweepMax, 50)) || 50),
        redactSecrets: formRedactSecrets,
        maxMemoryExportBytes: Math.max(1048576, Math.floor(numberOrDefault(formMaxExportBytes, 67108864)) || 67108864),
        maxContextChars: Number(formMaxContext) || 30000,
        defaultTopK: Number(formTopK) || 5,
        queryExpand: formQueryExpand,
        localRerank: formLocalRerank,
        llmRewrite: formLlmRewrite,
        reviewHighRiskOnly: formReviewHighRiskOnly,
        maxContentChars: Number(formMaxContent) || 20000,
        maxSnapshotBytes: Number(formMaxSnapshotBytes) || 262144,
        maxClearTurns: numberOrDefault(formMaxClearTurns, 8),
        minClearChars: numberOrDefault(formMinClearChars, 200),
        maxClearChars: numberOrDefault(formMaxClearChars, 120000),
        autoKnowledge: formAutoKnowledge,
        knowledgeReviewQueue: formKnowledgeReviewQueue,
        autoKnowledgeLimit: Number(formAutoKnowledgeLimit) || 10,
        autoDecisionLog: formAutoDecisionLog,
        stagingRetentionDays: numberOrDefault(formStagingRetention, 30),
        contextRetentionDays: numberOrDefault(formContextRetention, 0),
        decisionRetentionDays: numberOrDefault(formDecisionRetention, 0),
        autoDecisionRetentionDays: numberOrDefault(formAutoDecisionRetention, 30),
        backupRetentionDays: numberOrDefault(formBackupRetention, 0),
        requestAnchor: formRequestAnchor,
        userProfileInject: formUserProfileInject,
        userProfileInjectChars: numberOrDefault(formUserProfileChars, 400),
        userProfileDefaultScope: formUserProfileDefaultScope === 'shared' ? 'shared' : 'session',
        externalBaseUrl: formExternalBase.trim(),
        externalModel: formExternalModel.trim(),
        externalTimeoutMs: Number(formExternalTimeout) || 60000,
        externalEmbedBaseUrl: formEmbedBase.trim(),
        externalEmbedModel: formEmbedModel.trim(),
        externalRerankBaseUrl: formRerankBase.trim(),
        externalRerankModel: formRerankModel.trim(),
        // Empty = keep the stored key; "-" clears it; anything else sets it.
        externalApiKey: formExternalKey.trim(),
        externalEmbedApiKey: formEmbedKey.trim(),
        externalRerankApiKey: formRerankKey.trim(),
        archiveExternal: formArchiveExternal,
        knowledgeExternal: formKnowledgeExternal,
        contextExternal: formContextExternal,
      };
      // The config editor reconciles the profile before /config resolves, so
      // the next state read normally shows the new values. Poll briefly anyway:
      // a slow reload must not leave the panel displaying stale settings.
      const configMatches = (payload) => Boolean(payload)
        && payload.fixedRoot === body.root
        && payload.directoryName === body.directoryName
        && payload.autoEnabled === body.autoEnabled
        && payload.autoEveryRounds === body.autoEveryRounds
        && payload.engineLifecycle === body.engineLifecycle
        && payload.enginePreferredEmbedding === body.enginePreferredEmbedding
        && payload.enginePreferredRerank === body.enginePreferredRerank
        && payload.enginePreferredChat === body.enginePreferredChat
        && payload.engineStartCount === body.engineStartCount
        && payload.engineStartupTimeoutMs === body.engineStartupTimeoutMs
        && payload.localModelsRoot === body.localModelsRoot
        && payload.localLlamaServer === body.localLlamaServer
        && payload.autoSnapshot === body.autoSnapshot
        && payload.autoSnapshotEvery === body.autoSnapshotEvery
        && payload.autoSnapshotMax === body.autoSnapshotMax
        && payload.contextUsagePercent === body.contextUsagePercent
        && payload.contextMaxTokens === body.contextMaxTokens
        && payload.toolsMode === body.toolsMode
        && JSON.stringify(payload.enabledTools ?? null) === JSON.stringify(body.enabledTools ?? null)
        && JSON.stringify(payload.disabledFeatures ?? []) === JSON.stringify(body.disabledFeatures ?? [])
        && payload.prefetchEnabled === body.prefetchEnabled
        && payload.prefetchMaxDocs === body.prefetchMaxDocs
        && payload.prefetchMaxContexts === body.prefetchMaxContexts
        && payload.prefetchMaxBytes === body.prefetchMaxBytes
        && payload.triggerOnCue === body.triggerOnCue
        && payload.triggerOnError === body.triggerOnError
        && payload.triggerOnWrite === body.triggerOnWrite
        && payload.triggerMaxHits === body.triggerMaxHits
        && payload.triggerBudgetChars === body.triggerBudgetChars
        && payload.defaultPublic === body.defaultPublic
        && payload.topicalClear === body.topicalClear
        && payload.workerMode === body.workerMode
        && payload.retrievalModeConfigured === body.retrievalMode
        && JSON.stringify(payload.retrievalOverrides ?? {}) === JSON.stringify(body.retrievalOverrides ?? {})
        && payload.mcpEnabled === body.mcpEnabled
        && payload.capabilityExport === body.capabilityExport
        && payload.capabilityForget === body.capabilityForget
        && payload.capabilityRepair === body.capabilityRepair
        && payload.allowLocalValidatorWrite === body.allowLocalValidatorWrite
        && payload.capabilityMcp === body.capabilityMcp
        && payload.capabilityApi === body.capabilityApi
        && (body.mcpEnabled !== true || payload.mcpHasToken === true)
        && payload.knowledgeBackend === body.knowledgeBackend
        && payload.similarityThreshold === body.similarityThreshold
        && payload.keepRecentTurns === body.keepRecentTurns
        && payload.keepRecentSteps === body.keepRecentSteps
        && payload.restoreMaxChars === body.restoreMaxChars
        && payload.restoreReasoningChars === body.restoreReasoningChars
        && payload.memoryTrigger === body.memoryTrigger
        && payload.contextResetCooldownSteps === body.contextResetCooldownSteps
        && payload.contextResetsPerTurn === body.contextResetsPerTurn
        && payload.contextExternalTimeoutMs === body.contextExternalTimeoutMs
        && payload.contextRawBudgetBytes === body.contextRawBudgetBytes
        && payload.recencyWeight === body.recencyWeight
        && payload.recencyGapFill === body.recencyGapFill
        && payload.bm25K1 === body.bm25K1
        && payload.bm25B === body.bm25B
        && payload.libraryCacheBytes === body.libraryCacheBytes
        && payload.libraryCacheMinEntries === body.libraryCacheMinEntries
        && payload.libraryCacheMinBytes === body.libraryCacheMinBytes
        && payload.ttlDays === body.ttlDays
        && payload.sweepGraceDays === body.sweepGraceDays
        && payload.sweepMax === body.sweepMax
        && payload.redactSecrets === body.redactSecrets
        && payload.maxMemoryExportBytes === body.maxMemoryExportBytes
        && payload.maxContextChars === body.maxContextChars
        && payload.defaultTopK === body.defaultTopK
        && payload.queryExpand === body.queryExpand
        && payload.localRerank === body.localRerank
        && payload.llmRewrite === body.llmRewrite
        && payload.reviewHighRiskOnly === body.reviewHighRiskOnly
        && payload.maxContentChars === body.maxContentChars
        && payload.maxSnapshotBytes === body.maxSnapshotBytes
        && payload.maxClearTurns === body.maxClearTurns
        && payload.minClearChars === body.minClearChars
        && payload.maxClearChars === body.maxClearChars
        && payload.autoKnowledge === body.autoKnowledge
        && payload.knowledgeReviewQueue === body.knowledgeReviewQueue
        && payload.autoKnowledgeLimit === body.autoKnowledgeLimit
        && payload.autoDecisionLog === body.autoDecisionLog
        && payload.stagingRetentionDays === body.stagingRetentionDays
        && payload.contextRetentionDays === body.contextRetentionDays
        && payload.decisionRetentionDays === body.decisionRetentionDays
        && payload.autoDecisionRetentionDays === body.autoDecisionRetentionDays
        && payload.backupRetentionDays === body.backupRetentionDays
        && payload.requestAnchor === body.requestAnchor
        && payload.userProfileInject === body.userProfileInject
        && payload.userProfileInjectChars === body.userProfileInjectChars
        && payload.userProfileDefaultScope === body.userProfileDefaultScope
        && payload.externalBaseUrl === body.externalBaseUrl
        && payload.externalModel === body.externalModel
        && payload.externalTimeoutMs === body.externalTimeoutMs
        && payload.externalEmbedBaseUrl === body.externalEmbedBaseUrl
        && payload.externalEmbedModel === body.externalEmbedModel
        && payload.externalRerankBaseUrl === body.externalRerankBaseUrl
        && payload.externalRerankModel === body.externalRerankModel
        && payload.archiveExternal === body.archiveExternal
        && payload.knowledgeExternal === body.knowledgeExternal
        && payload.contextExternal === body.contextExternal;
      // Send only what actually changed. A full body would rewrite every
      // default into config.json, and after a failed /state read it would
      // write 98 defaults over the user's real settings. `root` and
      // `directoryName` always travel together with a rename.
      const snapshot = data ?? null;
      const patch = {};
      if (snapshot === null) {
        setNotice({ kind: 'err', text: t.settingsNeedLoad });
        setSaving(false);
        return;
      }
      {
        for (const [key, value] of Object.entries(body)) {
          if (key === 'root' || key === 'directoryName') {
            patch[key] = value;
            continue;
          }
          const current = snapshot[key];
          if (current === undefined) {
            // Secrets are never echoed by /state; send them only when typed.
            if (typeof value === 'string' && value !== '') patch[key] = value;
            continue;
          }
          const same = value !== null && typeof value === 'object'
            ? JSON.stringify(current) === JSON.stringify(value)
            : current === value;
          if (!same) patch[key] = value;
        }
      }
      try {
        if (Object.keys(patch).length === 0) {
          setNotice({ kind: 'ok', text: t.saved });
          return;
        }
        await callApi('/config', { method: 'POST', body: patch });
        setNotice({ kind: 'ok', text: t.saved });
        // Secret inputs are cleared only after a successful save, never by a
        // background /state load that may race while the user is typing.
        setFormMcpToken('');
        setFormExternalKey('');
        setFormEmbedKey('');
        setFormRerankKey('');
        const deadline = Date.now() + 8000;
        let refreshed = null;
        do {
          refreshed = await load(body.root, undefined, { forceForm: true });
          if (configMatches(refreshed)) {
            setNotice({ kind: 'ok', text: t.savedReloaded });
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 300));
        } while (Date.now() < deadline);
        setNotice({ kind: 'ok', text: t.savedPendingReload });
      } catch (saveError) {
        setNotice({ kind: 'err', text: `${t.saveFailed}: ${String(saveError?.message ?? saveError)}` });
      } finally {
        setSaving(false);
      }
    };

    /**
     * Save only the two path fields, so the models page does not need the
     * full settings form. The route merges partial patches into the current
     * config; no other setting is rewritten.
     */
    const saveLocalPaths = async () => {
      setLocalPathsBusy(true);
      setNotice(null);
      try {
        await callApi('/config', {
          method: 'POST',
          body: {
            localModelsRoot: formLocalModelsRoot.trim(),
            localLlamaServer: formLocalLlamaServer.trim(),
          },
        });
        setNotice({ kind: 'ok', text: t.localPathsSaved });
        markSettingsSaved(['formLocalModelsRoot', 'formLocalLlamaServer']);
        await load('');
      } catch (pathError) {
        setNotice({ kind: 'err', text: `${t.localPathsFailed}: ${String(pathError?.message ?? pathError)}` });
      } finally {
        setLocalPathsBusy(false);
      }
    };

    /** Ask the Host to probe the configured external model (any OpenAI-compatible API). */
    const testExternal = async () => {
      setExternalProbing(true);
      setExternalStatus('');
      try {
        // Save the form first so the probe tests exactly what the user typed
        // (an unsaved cloud key would otherwise be missing from the host).
        await callApi('/config', {
          method: 'POST',
          body: {
            externalBaseUrl: formExternalBase.trim(),
            externalModel: formExternalModel.trim(),
            externalTimeoutMs: Number(formExternalTimeout) || 60000,
            externalEmbedBaseUrl: formEmbedBase.trim(),
            externalEmbedModel: formEmbedModel.trim(),
            externalRerankBaseUrl: formRerankBase.trim(),
            externalRerankModel: formRerankModel.trim(),
            externalApiKey: formExternalKey.trim(),
            externalEmbedApiKey: formEmbedKey.trim(),
            externalRerankApiKey: formRerankKey.trim(),
          },
        });
        const payload = await callApi('/external?deep=1');
        const probe = payload?.probe ?? {};
        const parts = [probe.ok ? t.externalOk : t.externalFail];
        if (probe.detail) parts.push(probe.detail);
        if (probe.error) parts.push(probe.error);
        const caps = probe.capabilities;
        if (caps) {
          parts.push(`embeddings ${caps.embeddings.ok ? t.capOk : t.capMissing}`);
          parts.push(`rerank ${caps.rerank.ok ? t.capOk : t.capMissing}`);
        }
        setExternalStatus(parts.join(' | '));
      } catch (error) {
        setExternalStatus(`${t.externalFail}: ${String(error?.message ?? error)}`);
      } finally {
        setExternalProbing(false);
      }
    };
    /** Rotate the auto-generated MCP token; the old one stops working immediately. */
    const rotateMcpToken = async () => {
      try {
        const result = await callApi('/mcp/rotate', { method: 'POST', body: {} });
        setNotice({
          kind: 'ok',
          text: result?.tokenFile ? `${t.mcpRotated}：${result.tokenFile}` : t.mcpRotated,
        });
      } catch (error) {
        setNotice({ kind: 'err', text: `${t.mcpRotateFailed}：${String(error?.message ?? error)}` });
      }
    };
    /** Fill endpoint fields from a discovered model folder, starting the local engine when it has a GGUF. */
    const saveNetwork = async () => {
      setNetworkBusy(true);
      setNotice(null);
      try {
        const payload = await callApi('/network', {
          method: 'POST',
          body: {
            root: selectedRoot,
            enabled: formNetworkEnabled,
            auto: formNetworkAuto,
            autoIntervalMinutes: Number(formNetworkAutoInterval) || 15,
            role: formNetworkRole,
            remote: formNetworkRemote.trim(),
            group: formNetworkGroup.trim(),
            paths: formNetworkPaths,
          },
        });
        setNetworkStatus(payload.status ?? null);
        markSettingsSaved([
          'formNetworkEnabled',
          'formNetworkAuto',
          'formNetworkAutoInterval',
          'formNetworkRole',
          'formNetworkRemote',
          'formNetworkGroup',
          'formNetworkPaths',
        ]);
        setNotice({ kind: 'ok', text: t.networkSaved });
      } catch (error) {
        setNotice({ kind: 'err', text: `${t.networkFailed}: ${String(error?.message ?? error)}` });
      } finally {
        setNetworkBusy(false);
      }
    };
    const runNetwork = async (action) => {
      setNetworkBusy(true);
      setNotice(null);
      try {
        const payload = await callApi('/network/action', {
          method: 'POST',
          body: { root: selectedRoot, action, message: `AI for Memory sync ${new Date().toISOString()}` },
        });
        setNetworkStatus(payload.status ?? null);
        if (payload.ok === true) {
          const stopped = payload.result?.stopped === true;
          setNotice({
            kind: 'ok',
            text: stopped
              ? String(payload.result?.message ?? '已停止同步：没有勾选任何同步层')
              : `${t.networkDone}: ${action}`,
          });
        } else {
          const detail = payload.result?.error ?? payload.error ?? '';
          const conflict = /fast-forward|rejected|分叉|non-fast-forward/i.test(detail);
          setNotice({ kind: 'err', text: conflict ? t.networkConflict : `${t.networkFailed}: ${detail}` });
        }
      } catch (error) {
        setNotice({ kind: 'err', text: `${t.networkFailed}: ${String(error?.message ?? error)}` });
      } finally {
        setNetworkBusy(false);
      }
    };
    const toggleNetworkPath = (id) => {
      setFormNetworkPaths((current) => (current.includes(id)
        ? current.filter((item) => item !== id)
        : [...current, id]));
    };
    /** Build/refresh the RAG index for the currently visible scope. */
    const buildRag = async (full = false) => {
      if (scope?.kind === 'all') {
        setNotice({ kind: 'err', text: t.ragAllUnavailable });
        return;
      }
      setRagBusy(true);
      setNotice(null);
      try {
        const payload = await callApi('/rag/index', {
          method: 'POST',
          body: {
            root: selectedRoot,
            full: full === true,
            scope: scope?.kind === 'shared' ? 'shared' : 'session',
            // The scope picker is the target; the tab identity is only a
            // fallback and never the process-wide recent conversation.
            session: data?.selectedSession?.session_id
              || (scope?.kind === 'session' ? scope?.key : '')
              || currentPanelSessionId()
              || '',
          },
        });
        if (payload?.ok) {
          setRagIndex({
            built: true,
            docs: payload.docs ?? payload.indexed ?? 0,
            considered: payload.considered ?? payload.docs ?? payload.indexed ?? 0,
            truncated: payload.truncated ?? 0,
            deduped: payload.deduped ?? 0,
            dim: payload.dim ?? 0,
            model: payload.model ?? '',
            built_at: payload.built_at ?? '',
          });
          const capped = Number(payload.truncated) > 0
            ? `；${t.ragConsidered} ${payload.considered ?? 0} 篇，${t.ragTruncated} ${payload.truncated} 篇`
            : '';
          setNotice({
            kind: 'ok',
            text: `${full ? t.ragFullBuilt : t.ragBuilt} ${payload.indexed ?? payload.docs ?? 0} 篇${capped}`,
          });
          load(selectedRoot, scope);
        } else {
          setNotice({ kind: 'err', text: `${t.ragBuildFail}: ${payload?.error ?? ''}` });
        }
      } catch (error) {
        setNotice({ kind: 'err', text: `${t.ragBuildFail}: ${String(error?.message ?? error)}` });
      } finally {
        setRagBusy(false);
      }
    };
    /**
     * One export button, three optional types (knowledge / SQL / RAG index),
     * any combination. Each selected type is downloaded as its own file via
     * the API's `content-disposition: attachment`; the browser picks the
     * download folder, so nothing is written to the nearly-full memory disk.
     */
    const saveLocalKind = async (model, kind) => {
      setLocalModelBusy(model.id);
      setNotice(null);
      try {
        await callApi('/local-engine/config', {
          method: 'POST',
          body: { model: model.id, root: model.modelsRoot, kind },
        });
        setNotice({ kind: 'ok', text: t.localModelKindSaved });
        await load('');
      } catch (kindError) {
        setNotice({ kind: 'err', text: String(kindError?.message ?? kindError) });
      } finally {
        setLocalModelBusy('');
      }
    };

    const saveLocalCtx = async (model) => {
      const value = Number(localCtxDrafts[model.id] ?? (model.ctxSize > 0 ? model.ctxSize : 2048));
      if (!Number.isInteger(value) || value < 256 || value > 131072) {
        setNotice({ kind: 'err', text: t.localModelCtxInvalid });
        return;
      }
      setLocalModelBusy(model.id);
      setNotice(null);
      try {
        await callApi('/local-engine/config', {
          method: 'POST',
          body: { model: model.id, root: model.modelsRoot, ctxSize: value },
        });
        const nextDrafts = { ...localCtxDrafts };
        delete nextDrafts[model.id];
        setLocalCtxDrafts(nextDrafts);
        markSettingsSaved(['localCtxDrafts'], { localCtxDrafts: nextDrafts });
        setNotice({ kind: 'ok', text: t.localModelCtxSaved });
        await load('');
      } catch (ctxError) {
        setNotice({ kind: 'err', text: String(ctxError?.message ?? ctxError) });
      } finally {
        setLocalModelBusy('');
      }
    };

    const stopLocalEngine = async (model) => {
      if (!(await requestPanelConfirm(t.localModelStopConfirm))) return;
      setLocalModelBusy(model.id);
      setNotice(null);
      try {
        const stopPayload = await callApi('/local-engine/stop', { method: 'POST', body: { model: model.id } });
        setNotice({
          kind: 'ok',
          text: stopPayload?.stale ? t.localModelStaleLockStopped : t.localModelStopped,
        });
        await load('');
      } catch (stopError) {
        setNotice({ kind: 'err', text: `${t.localModelStopFailed}: ${String(stopError?.message ?? stopError)}` });
      } finally {
        setLocalModelBusy('');
      }
    };

    const runRetentionCleanup = async () => {
      if (!(await requestPanelConfirm(t.retentionConfirm))) return;
      setRetentionBusy(true);
      try {
        const payload = await callApi('/retention/cleanup', {
          method: 'POST',
          body: { root: selectedRoot, all: true },
        });
        showTool(t.retentionDone, JSON.stringify(payload, null, 2));
        setNotice({ kind: 'ok', text: t.retentionDone });
        await load(selectedRoot);
      } catch (cleanupError) {
        setNotice({ kind: 'err', text: `${t.retentionFailed}: ${String(cleanupError?.message ?? cleanupError)}` });
      } finally {
        setRetentionBusy(false);
      }
    };

    const loadCloudProviders = React.useCallback(async (silent = false) => {
      if (!silent) setCloudBusy(true);
      try {
        const payload = await callApi('/cloud-providers');
        setCloudProviders(Array.isArray(payload?.providers) ? payload.providers : []);
        if (!silent) setCloudModels(Array.isArray(payload?.dsh_models) ? payload.dsh_models : []);
        setCloudCurrent(payload?.current ?? null);
        if (payload?.available === false) {
          setCloudNotice({ kind: 'err', text: String(payload.error ?? t.apiNoEditor) });
        }
      } catch (error) {
        setCloudNotice({ kind: 'err', text: `${t.apiLoadFailed}: ${String(error?.message ?? error)}` });
      } finally {
        if (!silent) setCloudBusy(false);
      }
    }, []);
    const pollCloudSelection = React.useCallback(async () => {
      try {
        const payload = await callApi('/model-selection');
        setCloudCurrent(payload?.current ?? null);
      } catch { /* the selected model is still usable; retry on the next poll */ }
    }, []);
    React.useEffect(() => {
      if (settingsSection !== 'api') return undefined;
      void loadCloudProviders();
      const timer = setInterval(() => { void pollCloudSelection(); }, 2000);
      return () => clearInterval(timer);
    }, [settingsSection, loadCloudProviders, pollCloudSelection]);

    const selectCloudModel = async (provider, model) => {
      setCloudBusy(true);
      setCloudNotice(null);
      try {
        const result = await callApi('/cloud-providers', {
          method: 'POST',
          body: { action: 'select', provider, model },
        });
        setCloudCurrent(result?.current ?? { provider, model });
        setCloudNotice({ kind: 'ok', text: result?.handoff === true ? t.apiHandoff : `${t.apiCurrent}：${provider}/${model}` });
      } catch (error) {
        setCloudNotice({ kind: 'err', text: `${t.apiSelectFailed}: ${String(error?.message ?? error)}` });
      } finally {
        setCloudBusy(false);
      }
    };
    const saveCloudLimit = async (row, patch) => {
      setCloudBusy(true);
      setCloudNotice(null);
      try {
        await callApi('/cloud-providers', {
          method: 'POST',
          body: {
            action: 'limits',
            provider: row.provider,
            model: row.model,
            enabled: patch.enabled ?? row.enabled,
            rpm: patch.rpm ?? row.rpm,
            rpd: patch.rpd ?? row.rpd,
            tpm: patch.tpm ?? row.tpm,
            tpd: patch.tpd ?? row.tpd,
            itpm: patch.itpm ?? row.itpm,
            otpm: patch.otpm ?? row.otpm,
            concurrency: patch.concurrency ?? row.concurrency,
            qps: patch.qps ?? row.qps,
            context_window: patch.context_window ?? row.context_window_override ?? 0,
          },
        });
        setCloudModels((rows) => rows.map((item) => (
          item.provider === row.provider && item.model === row.model
            ? {
              ...item,
              ...patch,
              // The input reads this name (the server-side row field is
              // `context_window_override`, not `context_window`).
              context_window_override: patch.context_window ?? item.context_window_override,
            }
            : item
        )));
        setCloudNotice({ kind: 'ok', text: t.apiLimitSaved });
      } catch (error) {
        setCloudNotice({ kind: 'err', text: `${t.apiSaveFailed}: ${String(error?.message ?? error)}` });
      } finally {
        setCloudBusy(false);
      }
    };

    const saveCloudProvider = async () => {
      setCloudBusy(true);
      setCloudNotice(null);
      try {
        const models = cloudDraft.models.split(/[\n,]/).map((item) => item.trim()).filter(Boolean);
        const result = await callApi('/cloud-providers', {
          method: 'POST',
          body: {
            action: 'save',
            provider: cloudDraft.provider,
            display_name: cloudDraft.display_name,
            base_url: cloudDraft.base_url,
            api: cloudDraft.api,
            models,
            api_key: cloudDraft.api_key,
          },
        });
        setCloudNotice({ kind: 'ok', text: result?.has_key === false ? `${t.apiSaved}（${t.apiKeyMissing}）` : t.apiSaved });
        const emptyCloudDraft = {
          provider: '', display_name: '', base_url: '', api: 'openai-completions', models: '', api_key: '',
        };
        setCloudDraft(emptyCloudDraft);
        markSettingsSaved(['cloudDraft'], { cloudDraft: emptyCloudDraft });
        await loadCloudProviders();
      } catch (error) {
        setCloudNotice({ kind: 'err', text: `${t.apiSaveFailed}: ${String(error?.message ?? error)}` });
      } finally {
        setCloudBusy(false);
      }
    };
    const testCloudProvider = async () => {
      setCloudBusy(true);
      setCloudNotice(null);
      try {
        const models = cloudDraft.models.split(/[\n,]/).map((item) => item.trim()).filter(Boolean);
        const result = await callApi('/cloud-providers', {
          method: 'POST',
          body: {
            action: 'test',
            provider: cloudDraft.provider || 'probe',
            base_url: cloudDraft.base_url,
            api: cloudDraft.api,
            models,
            api_key: cloudDraft.api_key,
          },
        });
        setCloudNotice({ kind: 'ok', text: t.apiTested.replace('{n}', String(result?.count ?? 0)) });
      } catch (error) {
        setCloudNotice({ kind: 'err', text: String(error?.message ?? error) });
      } finally {
        setCloudBusy(false);
      }
    };
    const removeCloudProvider = async (provider) => {
      if (!(await requestPanelConfirm(t.apiDeleteConfirm))) return;
      setCloudBusy(true);
      setCloudNotice(null);
      try {
        await callApi('/cloud-providers', { method: 'POST', body: { action: 'remove', provider } });
        await loadCloudProviders();
      } catch (error) {
        setCloudNotice({ kind: 'err', text: `${t.apiSaveFailed}: ${String(error?.message ?? error)}` });
      } finally {
        setCloudBusy(false);
      }
    };





    const applyLocalModel = async (category, model) => {
      if (!model) return;
      const capability = String(category === 'Loose' ? model.kind : category ?? '').toLowerCase();
      if (capability.includes('chat')) {
        // Chat has a consumer (optional LLM rewrite via the local engine), but
        // "apply" must not overwrite the external chat endpoint: it only sets
        // the panel preference, and the feature stays off unless saved.
        setFormEnginePreferredChat(model.id);
        setNotice({ kind: 'ok', text: t.localModelChatApplied });
        return;
      }
      if (!capability.includes('embed') && !capability.includes('rerank')) {
        // Routing and future categories are discovery-only until the plugin
        // has a consumer for them. Do not silently stuff them into the chat
        // endpoint.
        setNotice({ kind: 'ok', text: t.localModelReserved });
        return;
      }
      const fill = (baseUrl, modelName) => {
        if (capability.includes('embed')) {
          setFormEmbedBase(baseUrl);
          setFormEmbedModel(modelName);
        } else {
          setFormRerankBase(baseUrl);
          setFormRerankModel(modelName);
        }
      };
      if (model.runnable === true) {
        setLocalModelBusy(model.id);
        setNotice({ kind: 'ok', text: t.localModelStarting });
        try {
          const payload = await callApi('/local-engine/start', {
            method: 'POST',
            body: { model: model.id, root: model.modelsRoot },
          });
          if (payload?.ok !== true || !payload?.endpoint) {
            setNotice({
              kind: 'err',
              text: payload?.stale === true
                ? t.localModelStale
                : `${t.localModelStartFailed}: ${clipPreview(payload?.error ?? '', 500)}`,
            });
            // Refresh the engine list so the persistent diagnostics block
            // below the model row keeps the stderr tail, not just a toast.
            await load('');
            return;
          }
          fill(payload.endpoint.baseUrl, payload.endpoint.model || model.model);
          setNotice({ kind: 'ok', text: t.localModelStarted });
        } catch (error) {
          setNotice({ kind: 'err', text: `${t.localModelStartFailed}: ${String(error?.message ?? error)}` });
        } finally {
          setLocalModelBusy('');
        }
        return;
      }
      if (model.configured !== true) {
        setNotice({ kind: 'err', text: model.error || t.localModelUnconfigured });
        return;
      }
      fill(model.baseUrl, model.model);
      setNotice({ kind: 'ok', text: t.localModelApplied });
    };
    /** Persist device-local Git sync settings; network stays idle until enabled. */




    const saveLlamaConfig = async () => {
      if (!llamaSelected) return;
      setLocalModelBusy(llamaSelected.id);
      setNotice(null);
      try {
        await callApi('/local-engine/config', {
          method: 'POST',
          body: {
            model: llamaSelected.id,
            root: llamaSelected.modelsRoot,
            kind: llamaKind,
            modelPath: llamaModelPath.trim(),
            ctxSize: Number(llamaCtx),
            port: Number(llamaPort),
            pooling: llamaPooling,
            startupTimeoutMs: Number(llamaTimeout),
            binary: llamaBinary.trim(),
            extraArgs: llamaExtra.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
          },
        });
        setNotice({ kind: 'ok', text: t.llamaSaved });
        markSettingsSaved([
          'llamaKind',
          'llamaModelPath',
          'llamaCtx',
          'llamaPort',
          'llamaPooling',
          'llamaTimeout',
          'llamaBinary',
          'llamaExtra',
        ]);
        await load('');
      } catch (llamaError) {
        setNotice({ kind: 'err', text: `${t.llamaSaveFailed}: ${String(llamaError?.message ?? llamaError)}` });
      } finally {
        setLocalModelBusy('');
      }
    };
    const startLlamaModel = async (model = llamaSelected) => {
      if (!model) return;
      setLocalModelBusy(model.id);
      setNotice({ kind: 'ok', text: t.localModelStarting });
      try {
        const payload = await callApi('/local-engine/start', {
          method: 'POST',
          body: { model: model.id, root: model.modelsRoot },
        });
        if (payload?.ok !== true) {
          setNotice({ kind: 'err', text: `${t.localModelStartFailed}: ${clipPreview(payload?.error ?? '', 500)}` });
        } else {
          const endpoint = payload.endpoint ?? {};
          const baseUrl = endpoint.baseUrl ?? '';
          const modelName = endpoint.model || model.model;
          if (llamaModelKind(model) === 'embedding') {
            setFormEmbedBase(baseUrl);
            setFormEmbedModel(modelName);
          } else if (llamaModelKind(model) === 'rerank') {
            setFormRerankBase(baseUrl);
            setFormRerankModel(modelName);
          } else if (llamaModelKind(model) === 'chat') {
            // Chat is opt-in: starting the engine here only fills the panel
            // preference. Nothing is routed until the settings are saved.
            setFormEnginePreferredChat(model.id);
          }
          setNotice({ kind: 'ok', text: t.localModelStarted });
        }
        await load('');
      } catch (startError) {
        setNotice({ kind: 'err', text: `${t.localModelStartFailed}: ${String(startError?.message ?? startError)}` });
      } finally {
        setLocalModelBusy('');
      }
    };
    const stopLlamaModel = async (model = llamaSelected) => {
      if (!model) return;
      if (!(await requestPanelConfirm(t.localModelStopConfirm))) return;
      setLocalModelBusy(model.id);
      try {
        const stopPayload = await callApi('/local-engine/stop', { method: 'POST', body: { model: model.id } });
        setNotice({
          kind: 'ok',
          text: stopPayload?.stale ? t.localModelStaleLockStopped : t.localModelStopped,
        });
        await load('');
      } catch (stopError) {
        setNotice({ kind: 'err', text: `${t.localModelStopFailed}: ${String(stopError?.message ?? stopError)}` });
      } finally {
        setLocalModelBusy('');
      }
    };




    return {
      saveConfig,
      saveLocalPaths,
      testExternal,
      rotateMcpToken,
      saveNetwork,
      runNetwork,
      toggleNetworkPath,
      saveLocalKind,
      saveLocalCtx,
      stopLocalEngine,
      runRetentionCleanup,
      buildRag,
      saveLlamaConfig,
      startLlamaModel,
      stopLlamaModel,
      applyLocalModel,
      loadCloudProviders,
      pollCloudSelection,
      selectCloudModel,
      saveCloudLimit,
      saveCloudProvider,
      testCloudProvider,
      removeCloudProvider,
    };
  }

  /**
   * Diagnostics data: the diagnostics/session-log states, their loaders and the
   * two effects that fetch them (diagnostics view and overview). Kept at panel
   * scope because sessionLogCard and the overview both read the same scan.
   */
  function useDiagnosticsState({
    view,
    selectedRoot,
    setNotice,
    setError,
  }) {
    const isDiagnostics = view === 'diagnostics';
    const isOverview = view === 'overview';
    const [diagnostics, setDiagnostics] = React.useState(null);
    const [diagnosticsBusy, setDiagnosticsBusy] = React.useState(false);
    const [securityCheck, setSecurityCheck] = React.useState(null);
    const [selectedConversations, setSelectedConversations] = React.useState(() => new Set());
    const [bulkBusy, setBulkBusy] = React.useState('');
    const [sessionLogScan, setSessionLogScan] = React.useState(null);
    const [sessionLogBusy, setSessionLogBusy] = React.useState('');
    const [sessionLogArmed, setSessionLogArmed] = React.useState('');
    const [sessionLogPreview, setSessionLogPreview] = React.useState(null);
    const [sessionLogResult, setSessionLogResult] = React.useState('');
    const [snapshotCompare, setSnapshotCompare] = React.useState({ left: '', right: '', result: null, error: '' });
    React.useEffect(() => {
      if (!isDiagnostics || selectedRoot === '') return undefined;
      let cancelled = false;
      setDiagnosticsBusy(true);
      void callApi(`/diagnostics?root=${encodeURIComponent(selectedRoot)}`)
        .then((payload) => {
          if (!cancelled) {
            setDiagnostics(payload ?? null);
            setSelectedConversations(new Set());
          }
        })
        .catch((diagError) => {
          if (!cancelled) setError(String(diagError?.message ?? diagError));
        })
        .finally(() => {
          if (!cancelled) setDiagnosticsBusy(false);
        });
      // Session logs live outside the memory root, so they are scanned on the
      // same visit but independently: a shallow scan only decodes headers.
      void callApi('/session-logs?deep=0')
        .then((payload) => { if (!cancelled) setSessionLogScan(payload ?? null); })
        .catch(() => {});
      return () => { cancelled = true; };
    }, [isDiagnostics, selectedRoot]);
    // Overview only needs the cheap header scan; the deep validator is an
    // explicit diagnostics action because it can inflate large logs.
    React.useEffect(() => {
      if (!isOverview) return undefined;
      let cancelled = false;
      void callApi('/session-logs?deep=0&limit=20')
        .then((payload) => { if (!cancelled) setSessionLogScan(payload ?? null); })
        .catch(() => {});
      return () => { cancelled = true; };
    }, [isOverview, selectedRoot]);
    const loadSessionLogs = async (deep) => {
      setSessionLogBusy(deep ? 'deep' : 'scan');
      setSessionLogPreview(null);
      setSessionLogArmed('');
      setSessionLogResult('');
      try {
        const payload = await callApi(`/session-logs?deep=${deep ? '1' : '0'}${deep ? '&limit=20' : ''}`);
        setSessionLogScan(payload ?? null);
      } catch (scanError) {
        setNotice({ kind: 'err', text: String(scanError?.message ?? scanError) });
      } finally {
        setSessionLogBusy('');
      }
    };
    const runSessionLogRepair = async (file, compact = false, apply = false) => {
      setSessionLogBusy(apply ? 'repair' : 'preview');
      setSessionLogResult('');
      try {
        const payload = await callApi('/session-logs/repair', {
          method: 'POST',
          body: { session: file, compact, apply },
        });
        const report = payload?.report ?? {};
        if (!apply) {
          setSessionLogPreview({
            file,
            text: String(payload?.text ?? ''),
            dropped: Number.isInteger(report.dropped) ? report.dropped : null,
            strategy: report.strategy ?? (compact ? 'compact' : 'auto'),
          });
          setSessionLogArmed(file);
          return;
        }
        setSessionLogArmed('');
        setSessionLogPreview(null);
        setSessionLogResult(String(payload?.text ?? t.diagSessionLogOk));
        await loadSessionLogs(true);
      } catch (repairError) {
        setSessionLogResult(String(repairError?.message ?? repairError));
        setSessionLogArmed('');
        setSessionLogPreview(null);
      } finally {
        setSessionLogBusy('');
      }
    };
    const sessionLogRow = (row) => {
      const torn = Array.isArray(row.anomalies) && row.anomalies.includes('torn-tail');
      const statusText = torn ? t.diagSessionLogTorn
        : row.status === 'ok' ? t.diagSessionLogOk
          : row.status === 'corrupt' ? t.diagSessionLogCorrupt
            : row.status === 'unreadable' ? t.diagSessionLogUnreadable
              : row.status === 'unsupported' ? t.diagSessionLogUnsupported
                : t.diagSessionLogUnknown;
      const broken = row.status === 'corrupt' || row.status === 'unreadable' || torn;
      const oversized = row.status === 'ok' && Array.isArray(row.anomalies) && row.anomalies.includes('oversized');
      const actionable = broken || oversized;
      const armed = sessionLogArmed === row.file;
      const preview = sessionLogPreview && sessionLogPreview.file === row.file ? sessionLogPreview : null;
      const sizeText = row.logicalBytes === null || row.logicalBytes === undefined
        ? formatBytes(row.physicalBytes)
        : `${formatBytes(row.logicalBytes)} / ${formatBytes(row.physicalBytes)}`;
      const confirmText = preview
        ? (preview.strategy === 'compact'
          ? t.diagSessionLogCompactConfirm
          : (preview.strategy === 'salvage'
            ? t.diagSessionLogRepairConfirm
            : t.diagSessionLogRepairConfirmDropped.replace('{n}', String(preview.dropped ?? 0))))
        : null;
      return h('div', {
        key: row.file,
        style: {
          display: 'flex', alignItems: 'center', gap: '7px', padding: '3px 0',
          borderTop: `1px solid ${colors.border}`, fontSize: '12px',
        },
      },
      h('span', {
        style: { ...styles.mono, flex: '1 1 180px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
        title: row.file,
      }, row.id),
      h('span', { style: { flex: '0 0 62px', color: broken ? colors.error : colors.secondary } }, statusText),
      h('span', { style: { ...styles.mono, flex: '0 0 132px', color: colors.secondary } }, sizeText),
      h('span', { style: { ...styles.mono, flex: '0 0 58px', color: colors.secondary } },
        row.events === null || row.events === undefined ? '—' : String(row.events)),
      h('button', {
        type: 'button',
        className: 'aim-btn',
        style: { ...styles.button, padding: '1px 7px', fontSize: '11px', marginLeft: 'auto' },
        disabled: sessionLogBusy !== '' || !actionable,
        onClick: () => {
          if (armed && preview) void runSessionLogRepair(row.file, oversized && !broken, true);
          else void runSessionLogRepair(row.file, oversized && !broken, false);
        },
      }, preview
        ? confirmText
        : (oversized && !broken ? t.diagSessionLogCompact : t.diagSessionLogRepair)));
    };
    /**
     * One card shared by the overview (compact: only problems) and the
     * diagnostics page (full list). Repair is a two-step button because it
     * rewrites a file on disk.
     */
    const refreshDiagnostics = async () => {
      if (selectedRoot === '') return;
      setDiagnosticsBusy(true);
      try {
        const payload = await callApi(`/diagnostics?root=${encodeURIComponent(selectedRoot)}`);
        setDiagnostics(payload ?? null);
        try {
          const checkPayload = await callApi(`/security/check?root=${encodeURIComponent(selectedRoot)}`);
          setSecurityCheck(checkPayload?.report ?? null);
        } catch {
          setSecurityCheck(null);
        }
      } catch (diagError) {
        setNotice({ kind: 'err', text: String(diagError?.message ?? diagError) });
      } finally {
        setDiagnosticsBusy(false);
      }
    };
    const openRecord = async (kind, id, scope, session) => {
      try {
        await callApi('/reveal', {
          method: 'POST',
          body: { root: selectedRoot, kind, id, scope, session },
        });
      } catch (revealError) {
        setNotice({ kind: 'err', text: String(revealError?.message ?? revealError) });
      }
    };
    
    const bulkConversations = async (action) => {
      if (selectedConversations.size === 0) return;
      setBulkBusy(action);
      try {
        const payload = await callApi('/conversations/bulk', {
          method: 'POST',
          body: { root: selectedRoot, action, keys: [...selectedConversations] },
        });
        setDiagnostics((prev) => (prev ? { ...prev, conversations: payload.conversations ?? [] } : prev));
        setSelectedConversations(new Set());
      } catch (bulkError) {
        setNotice({ kind: 'err', text: String(bulkError?.message ?? bulkError) });
      } finally {
        setBulkBusy('');
      }
    };
    return {
      diagnostics,
      diagnosticsBusy,
      securityCheck,
      selectedConversations,
      bulkBusy,
      sessionLogScan,
      sessionLogBusy,
      sessionLogArmed,
      sessionLogPreview,
      sessionLogResult,
      snapshotCompare,
      refreshDiagnostics,
      openRecord,
      bulkConversations,
      loadSessionLogs,
      runSessionLogRepair,
      sessionLogRow,
      setSnapshotCompare,
      setSelectedConversations,
    };
  }

  /**
   * Skill library and user layer: catalog, reads/imports, per-user entries and
   * the hit-rate detail shown in diagnostics. Kept at panel scope because
   * SettingsView, LayersView and DiagnosticsView all read parts of it.
   */
    function useSkillLibrary({
    view,
    tab,
    scope,
    panelSession,
    selectedRoot,
    settingsSection,
    setNotice,
    }) {
    const isSettings = view === 'settings';
    const [skillCatalog, setSkillCatalog] = React.useState(/** @type {any} */ (null));
    const [userLayer, setUserLayer] = React.useState(/** @type {any} */ (null));
    const [userLayerBusy, setUserLayerBusy] = React.useState('');
    const [userLayerView, setUserLayerView] = React.useState('visible');
    const [hitRateDetail, setHitRateDetail] = React.useState(/** @type {any} */ (null));
    const [hitRateBusy, setHitRateBusy] = React.useState(false);
    const [skillBusy, setSkillBusy] = React.useState(false);
    const [skillNotice, setSkillNotice] = React.useState(/** @type {any} */ (null));
    const [skillImportSource, setSkillImportSource] = React.useState('');
    const [skillImportName, setSkillImportName] = React.useState('');
    const [skillRootInput, setSkillRootInput] = React.useState('');
    const [skillRead, setSkillRead] = React.useState(/** @type {any} */ (null));
    const loadSkills = React.useCallback(async () => {
      if (selectedRoot === '') return;
      setSkillBusy(true);
      try {
        const payload = await callApi(`/skills?root=${encodeURIComponent(selectedRoot)}`);
        setSkillCatalog(payload ?? null);
        setSkillNotice(null);
      } catch (skillError) {
        setSkillNotice({ kind: 'error', text: String(skillError?.message ?? skillError) });
      } finally {
        setSkillBusy(false);
      }
    }, [selectedRoot]);
    React.useEffect(() => {
      if (!isSettings || settingsSection !== 'skills') return;
      void loadSkills();
    }, [isSettings, settingsSection, loadSkills]);
    const loadHitRate = React.useCallback(async () => {
      if (selectedRoot === '') return;
      setHitRateBusy(true);
      try {
        const params = new URLSearchParams({ root: selectedRoot });
        if (scope === 'shared') params.set('scope', 'shared');
        else if (panelSession) params.set('session', panelSession);
        const payload = await callApi(`/hit-rate?${params.toString()}`);
        setHitRateDetail(payload ?? null);
      } catch {
        setHitRateDetail(null);
      } finally {
        setHitRateBusy(false);
      }
    }, [selectedRoot, scope, panelSession]);
    React.useEffect(() => {
      if (view !== 'diagnostics') return;
      void loadHitRate();
    }, [view, loadHitRate]);
    const loadUserLayer = React.useCallback(async () => {
      if (selectedRoot === '') return;
      try {
        const payload = await callApi(`/user-profile?root=${encodeURIComponent(selectedRoot)}&session=${encodeURIComponent(panelSession)}${userLayerView === 'all' ? '&scope=all' : ''}`);
        setUserLayer(payload ?? null);
      } catch {
        setUserLayer(null);
      }
    }, [selectedRoot, panelSession, userLayerView]);
    React.useEffect(() => {
      if (view !== 'layer' || tab !== 'user') return;
      void loadUserLayer();
    }, [view, tab, loadUserLayer]);
    const actOnUserLayer = async (action, row, extra = {}) => {
      if (action === 'delete' && !(await requestPanelConfirm(t.userLayerDeleteConfirm))) return false;
      setUserLayerBusy(`${action}:${row.id}`);
      try {
        await callApi('/user-profile', {
          method: 'POST',
          body: {
            root: selectedRoot,
            session: panelSession,
            scope: row.storageScope ?? row.scope,
            action,
            doc_id: row.id,
            ...extra,
          },
        });
        await loadUserLayer();
        setNotice({
          kind: 'ok',
          text: action === 'delete'
            ? t.userLayerDeleted
            : action === 'visibility' ? t.userLayerScopeSaved : t.userLayerVerifiedDone,
        });
        return true;
      } catch (error) {
        setNotice({ kind: 'err', text: String(error?.message ?? error) });
        return false;
      } finally {
        setUserLayerBusy('');
      }
    };
    const skillOk = (text) => setSkillNotice({ kind: 'ok', text });
    const skillFail = (skillError) => setSkillNotice({ kind: 'error', text: String(skillError?.message ?? skillError) });
    const importSkillFromPanel = async () => {
      const source = skillImportSource.trim();
      if (source === '') return;
      setSkillBusy(true);
      try {
        const result = await callApi('/skills/import', {
          method: 'POST',
          body: { root: selectedRoot, source, name: skillImportName.trim() || undefined },
        });
        setSkillImportSource('');
        setSkillImportName('');
        await loadSkills();
        skillOk(`${t.skillsImported}：${result.name}`);
      } catch (skillError) {
        skillFail(skillError);
      } finally {
        setSkillBusy(false);
      }
    };
    const readSkillFromPanel = async (name) => {
      if (skillRead?.name === name) {
        setSkillRead(null);
        return;
      }
      setSkillBusy(true);
      try {
        const result = await callApi('/skills/read', {
          method: 'POST',
          body: { root: selectedRoot, name },
        });
        setSkillRead(result.skill ?? null);
      } catch (skillError) {
        skillFail(skillError);
      } finally {
        setSkillBusy(false);
      }
    };
    const removeSkillFromPanel = async (name) => {
      if (!(await requestPanelConfirm(`${t.skillsRemove} ${name}?`))) return;
      setSkillBusy(true);
      try {
        await callApi('/skills/remove', {
          method: 'POST',
          body: { root: selectedRoot, name, force: true },
        });
        if (skillRead?.name === name) setSkillRead(null);
        await loadSkills();
        skillOk(`${t.skillsRemoved}：${name}`);
      } catch (skillError) {
        skillFail(skillError);
      } finally {
        setSkillBusy(false);
      }
    };
    const toggleSkillFromPanel = async (skill) => {
      setSkillBusy(true);
      try {
        const result = await callApi('/skills/toggle', {
          method: 'POST',
          body: { root: selectedRoot, name: skill.name, enabled: skill.enabled === false },
        });
        if (result?.enabled === false && skillRead?.name === skill.name) setSkillRead(null);
        await loadSkills();
        skillOk(result?.enabled === false
          ? `${t.skillsDisabledDone}：${skill.name}`
          : `${t.skillsEnabledDone}：${skill.name}`);
      } catch (skillError) {
        skillFail(skillError);
      } finally {
        setSkillBusy(false);
      }
    };
    const mountSkillRoot = async () => {
      const dir = skillRootInput.trim();
      if (dir === '') return;
      setSkillBusy(true);
      try {
        const result = await callApi('/skills/roots', {
          method: 'POST',
          body: { root: selectedRoot, action: 'add', dir },
        });
        setSkillRootInput('');
        setSkillCatalog((previous) => ({
          ...(previous ?? {}),
          skillDirs: result.skillDirs ?? [],
          dirs: [...(previous?.dirs ?? []).filter((item) => item !== dir), dir],
        }));
        await loadSkills();
        skillOk(`${t.skillsRootMounted}：${dir}`);
      } catch (skillError) {
        skillFail(skillError);
      } finally {
        setSkillBusy(false);
      }
    };
    const unmountSkillRoot = async (dir) => {
      setSkillBusy(true);
      try {
        const result = await callApi('/skills/roots', {
          method: 'POST',
          body: { root: selectedRoot, action: 'remove', dir },
        });
        await loadSkills();
        setSkillNotice({ kind: 'ok', text: `${t.skillsRootUnmounted}：${dir}` });
        if (Array.isArray(result.skillDirs)) {
          setSkillCatalog((previous) => ({ ...(previous ?? {}), skillDirs: result.skillDirs }));
        }
      } catch (skillError) {
        skillFail(skillError);
      } finally {
        setSkillBusy(false);
      }
    };
    return {
      skillCatalog,
      userLayer,
      userLayerBusy,
      userLayerView,
      setUserLayerView,
      hitRateDetail,
      hitRateBusy,
      skillBusy,
      skillNotice,
      skillImportSource,
      skillImportName,
      skillRootInput,
      skillRead,
      loadSkills,
      loadHitRate,
      loadUserLayer,
      actOnUserLayer,
      skillOk,
      skillFail,
      importSkillFromPanel,
      readSkillFromPanel,
      removeSkillFromPanel,
      toggleSkillFromPanel,
      mountSkillRoot,
      unmountSkillRoot,
      setHitRateBusy,
      setHitRateDetail,
      setSkillImportName,
      setSkillImportSource,
      setSkillRootInput,
    };
  }

  /**
   * Search, context restore and ad-hoc memory/ask actions. The tool drawer is
   * kept in Dashboard because every settings action reports through it, so its
   * setters are passed in.
   */
  function useMemoryActions({
    selectedRoot,
    panelSession,
    panelScope,
    showTool,
    load,
    setNotice,
    setToolBusy,
  }) {
    const [, setAskAction] = React.useState('models');
    const [query, setQuery] = React.useState('');
    const [searchHitKeys, setSearchHitKeys] = React.useState(null);
    const [searchHitQuery, setSearchHitQuery] = React.useState('');
    const [sqlQuery, setSqlQuery] = React.useState('');
    const [deleteArmed, setDeleteArmed] = React.useState('');
    const [contextClearArmed, setContextClearArmed] = React.useState(false);
    const [contextPruneArmed, setContextPruneArmed] = React.useState(false);
    const [pendingBusy, setPendingBusy] = React.useState('');
    const [memoryAction, setMemoryAction] = React.useState('remember');
    const [memoryText, setMemoryText] = React.useState('');
    const [memoryName, setMemoryName] = React.useState('');
    const [askText, setAskText] = React.useState('ping');
    const [askDocs, setAskDocs] = React.useState('');
    const [askBusy, setAskBusy] = React.useState(false);
    const [askResult, setAskResult] = React.useState('');
    const runSearch = async (text, route = 'auto') => {
      const next = String(text ?? query).trim();
      if (next === '' || selectedRoot === '') return;
      setQuery(next);
      setToolBusy('search');
      showTool(t.searchResult, t.searching);
      try {
        const payload = await callApi('/search', {
          method: 'POST',
          body: {
            root: selectedRoot,
            session: panelSession,
            query: next,
            scope: panelScope,
            route,
            top_k: 10,
          },
        });
        showTool(route === 'sql' ? t.sqlResult : t.searchResult, payload.text ?? '');
        if (route === 'sql') {
          setSearchHitKeys(null);
          setSearchHitQuery('');
        } else {
          try {
            const structured = await callApi('/search/hits', {
              method: 'POST',
              body: {
                root: selectedRoot,
                session: panelSession,
                query: next,
                scope: panelScope,
                top_k: 10,
              },
            });
            setSearchHitKeys(Array.isArray(structured?.hits)
              ? structured.hits.map((hit) => `${String(hit.session_key ?? '')}:${String(hit.doc_id ?? '')}`)
              : []);
            setSearchHitQuery(next);
          } catch {
            // The text result is still useful; fall back to the local filter.
            setSearchHitKeys(null);
            setSearchHitQuery('');
          }
        }
      } catch (searchError) {
        setSearchHitKeys(null);
        setSearchHitQuery('');
        showTool(t.searchResult, `${t.searchFailed}: ${String(searchError?.message ?? searchError)}`);
      } finally {
        setToolBusy('');
      }
    };
    const runContextAction = async (action) => {
      if (action === 'clear' && !contextClearArmed) {
        setContextClearArmed(true);
        return;
      }
      if (action === 'prune' && !contextPruneArmed) {
        setContextPruneArmed(true);
        setNotice({ kind: 'warn', text: t.contextPruneConfirm });
        return;
      }
      setContextClearArmed(false);
      setContextPruneArmed(false);
      setToolBusy(`context:${action}`);
      try {
        const payload = await callApi('/context/action', {
          method: 'POST',
          body: {
            root: selectedRoot,
            session: panelSession,
            action,
            ...(action === 'prune' ? { confirm: true } : {}),
          },
        });
        showTool(action === 'save' ? t.contextSaveTitle : action === 'prune' ? t.contextPruneTitle : t.contextClearTitle, payload.text ?? '');
        setNotice({
          kind: 'ok',
          text: action === 'save' ? t.contextSaved : action === 'prune' ? t.contextPruned : t.contextClearQueued,
        });
        await load(selectedRoot);
      } catch (actionError) {
        setNotice({ kind: 'err', text: `${t.contextActionFailed}: ${String(actionError?.message ?? actionError)}` });
      } finally {
        setToolBusy('');
      }
    };
    const restoreContextRow = async (row) => {        setToolBusy(`context:${row.context_id}`);
      try {
        const payload = await callApi('/context/restore', {
          method: 'POST',
          body: {
            root: selectedRoot,
            // Injection happens into the live conversation, not into the
            // archive's source. The context id may live in any visible
            // conversation; the write target is still the current chat.
            session: currentPanelSessionId() || panelSession,
            context_id: row.context_id,
            scope: 'all',
          },
        });
        showTool(t.contextRestoreTitle, payload.text ?? '');
        setNotice({ kind: 'ok', text: t.contextRestored });
        await load(selectedRoot);
      } catch (restoreError) {
        setNotice({ kind: 'err', text: `${t.contextRestoreFailed}: ${String(restoreError?.message ?? restoreError)}` });
      } finally {
        setToolBusy('');
      }
    };
    const restoreSnapshotRow = async (row) => {
      setToolBusy(`snapshot:${row.snapshot_id}`);
      try {
        const payload = await callApi('/snapshot/restore', {
          method: 'POST',
          body: {
            root: selectedRoot,
            session: row.session_id || row.session_key || panelSession,
            snapshot_id: row.snapshot_id,
          },
        });
        showTool(t.snapshotRestoreTitle, payload.text ?? '');
      } catch (restoreError) {
        setNotice({ kind: 'err', text: `${t.snapshotRestoreFailed}: ${String(restoreError?.message ?? restoreError)}` });
      } finally {
        setToolBusy('');
      }
    };
    const resolvePendingUpdate = async (row, action, text) => {
      setPendingBusy(row.pending_id);
      setNotice(null);
      try {
        await callApi('/knowledge/pending/resolve', {
          method: 'POST',
          body: {
            root: selectedRoot,
            scope: row.origin_scope === 'shared' ? 'shared' : 'session',
            session: row.origin_key || panelSession,
            pending_id: row.pending_id,
            action,
            ...(typeof text === 'string' && text.trim() !== '' ? { text } : {}),
          },
        });
        setNotice({
          kind: 'ok',
          text: row.kind === 'candidate'
            ? (action === 'accept' ? t.pendingCandidateAccepted : t.pendingCandidateRejected)
            : (action === 'accept' ? t.pendingAccepted : t.pendingRejected),
        });
        await load(selectedRoot);
      } catch (resolveError) {
        setNotice({ kind: 'err', text: `${t.pendingResolveFailed}: ${String(resolveError?.message ?? resolveError)}` });
      } finally {
        setPendingBusy('');
      }
    };
    const forgetKnowledgeDoc = async (doc) => {
      if (deleteArmed !== doc.doc_id) {
        setDeleteArmed(doc.doc_id);
        return;
      }
      setDeleteArmed('');
      try {
        await callApi('/knowledge/forget', {
          method: 'POST',
          body: {
            root: selectedRoot,
            scope: doc.session_scope === 'shared' ? 'shared' : 'session',
            session: doc.session_key || doc.session_id || panelSession,
            doc_id: doc.doc_id,
          },
        });
        setNotice({ kind: 'ok', text: t.forgotten });
        await load(selectedRoot);
      } catch (forgetError) {
        setNotice({ kind: 'err', text: `${t.forgetFailed}: ${String(forgetError?.message ?? forgetError)}` });
      }
    };
    const runMemoryAction = async () => {
      const action = memoryAction;
      const body = {
        root: selectedRoot,
        session: panelSession,
        action,
        scope: panelScope,
      };
      if (action === 'stage') {
        if (memoryText.trim() === '') {
          setNotice({ kind: 'err', text: t.memoryTextRequired });
          return;
        }
        body.content = memoryText.trim();
        body.kind = 'action';
        body.source = 'gui';
        body.verify = 'pass';
      } else if (action === 'remember') {
        if (memoryText.trim() === '') {
          setNotice({ kind: 'err', text: t.memoryTextRequired });
          return;
        }
        body.text = memoryText.trim();
        body.category = 'project_facts';
      } else if (action === 'snapshot') {
        body.name = memoryName.trim() || `panel_${Date.now()}`;
        body.state = {};
      } else if (action === 'incident') {
        body.title = memoryName.trim() || memoryText.trim().split('\n')[0] || '面板记录的事故';
        body.what_happened = memoryText.trim();
        body.severity = 'medium';
      }
      setToolBusy(`memory:${action}`);
      try {
        const payload = await callApi('/memory/action', { method: 'POST', body });
        showTool(t.memoryActionResult, payload.text ?? '');
        setNotice({ kind: 'ok', text: t.memoryActionDone });
        setMemoryText('');
        await load(selectedRoot);
      } catch (memoryError) {
        setNotice({ kind: 'err', text: `${t.memoryActionFailed}: ${String(memoryError?.message ?? memoryError)}` });
      } finally {
        setToolBusy('');
      }
    };
    const runAskAction = async (action) => {
      setAskAction(action);
      setAskBusy(true);
      setAskResult('');
      const body = { root: selectedRoot, action };
      if (action === 'chat') body.prompt = askText.trim() || 'ping';
      else if (action === 'embed') body.text = askText.trim() || 'ping';
      else if (action === 'rerank') {
        body.query = askText.trim() || 'ping';
        body.documents = askDocs.split('\n').map((row) => row.trim()).filter(Boolean);
        if (body.documents.length === 0) body.documents = [askText.trim() || 'ping'];
      } else if (action === 'probe') body.deep = true;
      try {
        const payload = await callApi('/ask', { method: 'POST', body });
        setAskResult(payload.text ?? '');
      } catch (askError) {
        setAskResult(`${t.askFailed}: ${String(askError?.message ?? askError)}`);
      } finally {
        setAskBusy(false);
      }
    };
    return {
      query,
      searchHitKeys,
      searchHitQuery,
      sqlQuery,
      deleteArmed,
      contextClearArmed,
      contextPruneArmed,
      pendingBusy,
      memoryAction,
      memoryText,
      memoryName,
      askText,
      askDocs,
      askBusy,
      askResult,
      runSearch,
      runContextAction,
      restoreContextRow,
      restoreSnapshotRow,
      resolvePendingUpdate,
      forgetKnowledgeDoc,
      runMemoryAction,
      runAskAction,
      setQuery,
      setSearchHitKeys,
      setSearchHitQuery,
      setSqlQuery,
      setDeleteArmed,
      setContextClearArmed,
      setContextPruneArmed,
      setPendingBusy,
      setMemoryAction,
      setMemoryText,
      setMemoryName,
      setAskText,
      setAskDocs,
      setAskBusy,
      setAskResult,
    };
  }

  const renderSessionLogCard = ({
    compact, sessionLogScan, sessionLogBusy, loadSessionLogs, goDiagnostics,
    sessionLogResult, sessionLogPreview, sessionLogRow,
  }) => {
        const scan = sessionLogScan;
        const logs = Array.isArray(scan?.logs) ? scan.logs : [];
        const unavailable = scan?.unavailable === true;
        const shallow = scan !== null && scan?.deep !== true;
        const actionable = logs.filter((row) => row.status === 'corrupt' || row.status === 'unreadable'
          || (Array.isArray(row.anomalies) && row.anomalies.includes('torn-tail'))
          || (row.status === 'ok' && Array.isArray(row.anomalies) && row.anomalies.includes('oversized')));
        const brokenRows = logs.filter((row) => row.status === 'corrupt' || row.status === 'unreadable'
          || (Array.isArray(row.anomalies) && row.anomalies.includes('torn-tail')));
        const oversizedRows = logs.filter((row) => row.status === 'ok'
          && Array.isArray(row.anomalies) && row.anomalies.includes('oversized'));
        const danger = !shallow && brokenRows.length > 0;
        const oversized = !danger && !shallow && oversizedRows.length > 0;
        const visible = compact ? actionable : logs;
        const summary = !scan
          ? '—'
          : shallow
            ? t.sessionLogShallowSummary.replace('{n}', String(logs.length))
            : t.sessionLogSummary.replace('{n}', String(logs.length)).replace('{m}', String(actionable.length));
        return h('section', {
          style: {
            ...styles.card,
            ...(danger ? { borderColor: colors.error, background: 'rgba(216,57,49,.06)' } : {}),
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            h('h3', { style: { ...styles.cardTitle, color: danger ? colors.error : undefined } },
              compact ? t.sessionLogTitle : t.diagSessionLogs),
            h('span', { style: { ...styles.hint, marginLeft: 'auto', color: danger ? colors.error : undefined } }, summary)),
          h('p', { style: styles.hint }, compact ? t.sessionLogHint : t.diagSessionLogsHint),
          scan?.deep === true && scan?.validator?.note
            ? h('p', { style: { ...styles.hint, marginTop: 0 } },
              `${t.diagValidator}: ${scan.validator.note}`)
            : null,
          unavailable
            ? h('p', { style: { color: colors.error, fontWeight: 600, margin: '4px 0' } }, scan.error ?? t.sessionLogUnavailable)
            : null,
          danger
            ? h('p', { style: { color: colors.error, fontWeight: 600, margin: '4px 0' } }, t.sessionLogDanger)
            : (shallow
              ? h('p', { style: { color: colors.warning ?? '#b45309', fontWeight: 600, margin: '4px 0' } },
                t.sessionLogShallowWarning)
              : (oversized
                ? h('p', { style: { color: colors.warning ?? '#b45309', fontWeight: 600, margin: '4px 0' } },
                  t.sessionLogOversizedWarning)
                : null)),
          h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', margin: '6px 0' } },
            h('button', {
              type: 'button',
              className: 'aim-btn',
              style: styles.button,
              disabled: sessionLogBusy !== '' || unavailable,
              onClick: () => loadSessionLogs(false),
            }, sessionLogBusy === 'scan' ? t.diagSessionLogBusy : t.diagSessionLogScan),
            h('button', {
              type: 'button',
              className: 'aim-btn',
              style: styles.button,
              disabled: sessionLogBusy !== '' || unavailable,
              onClick: () => loadSessionLogs(true),
            }, sessionLogBusy === 'deep' ? t.diagSessionLogBusy : t.diagSessionLogDeep),
            compact
              ? h('button', {
                type: 'button',
                className: 'aim-btn',
                style: { ...styles.button, marginLeft: 'auto' },
                onClick: () => {
                  goDiagnostics();
                  void loadSessionLogs(false);
                },
              }, t.sessionLogOpenDiagnostics)
              : null),
          sessionLogResult !== ''
            ? h('pre', {
              style: { ...styles.pre, maxHeight: '200px', overflow: 'auto', whiteSpace: 'pre-wrap', marginBottom: '6px' },
            }, sessionLogResult)
            : null,
          sessionLogPreview && sessionLogPreview.text !== ''
            ? h('pre', {
              style: { ...styles.pre, maxHeight: '200px', overflow: 'auto', whiteSpace: 'pre-wrap', marginBottom: '6px', borderColor: colors.warning ?? '#b45309' },
            }, sessionLogPreview.text)
            : null,
          !scan
            ? h(Empty, { text: t.sessionLogIdle })
            : visible.length === 0
              ? h('p', {
                style: {
                  ...styles.hint,
                  color: compact && !shallow ? colors.success : colors.secondary,
                  margin: 0,
                },
              }, compact
                ? (shallow ? t.sessionLogShallowHint : t.sessionLogAllOk)
                : t.diagSessionLogNoLogs)
              : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
                visible.map((row) => sessionLogRow(row))));
      };

  const renderHitRateCard = ({
    data, hitRateDetail, hitRateBusy, setHitRateDetail, setHitRateBusy, setNotice,
    selectedRoot, scope, panelSession, loadHitRate,
  }) => h('details', { style: styles.card, open: true },
        h('summary', { style: styles.summary }, t.hitRateTitle),
        h('p', { style: styles.hint }, t.hitRateSummary),
        h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', margin: '6px 0' } },
          h('button', {
            type: 'button', className: 'aim-btn', style: styles.button,
            disabled: hitRateBusy, onClick: () => void loadHitRate(),
          }, hitRateBusy ? '…' : t.hitRateRefresh),
          h('button', {
            type: 'button', className: 'aim-btn', style: { ...styles.button, color: colors.error },
            disabled: hitRateBusy,
            onClick: async () => {
              if (!(await requestPanelConfirm(t.hitRateResetConfirm))) return;
              setHitRateBusy(true);
              try {
                const payload = await callApi('/hit-rate', {
                  method: 'POST',
                  body: {
                    root: selectedRoot,
                    scope: scope === 'shared' ? 'shared' : 'session',
                    session: panelSession,
                  },
                });
                setHitRateDetail(payload ?? null);
                setNotice({ kind: 'ok', text: t.hitRateResetDone });
              } catch (resetError) {
                setNotice({ kind: 'err', text: String(resetError?.message ?? resetError) });
              } finally {
                setHitRateBusy(false);
              }
            },
          }, t.hitRateReset)),
        (() => {
          const detail = hitRateDetail;
          const summary = detail?.summary ?? data?.live?.hitRate ?? null;
          const kinds = summary?.kinds ?? {};
          const kindLabel = { cue: t.hitRateKindCue, error: t.hitRateKindError, write: t.hitRateKindWrite };
          const pct = (/** @type {number} */ value) => `${Math.round((Number(value) || 0) * 100)}%`;
          const signatureRows = detail?.signatures ?? [];
          const documentRows = detail?.docs ?? [];
          return h('div', null,
            h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '8px', margin: '8px 0' } },
              ...['cue', 'error', 'write'].map((kind) => h('div', { key: kind, style: styles.tile },
                h('span', { style: styles.tileLabel }, kindLabel[kind] ?? kind),
                h('span', { style: styles.tileValue }, pct(kinds?.[kind]?.deliveryRate ?? 0)),
                h('span', { style: styles.hint },
                  `${t.hitRateAttempts} ${kinds?.[kind]?.attempts ?? 0} · ${t.hitRateInjected} ${kinds?.[kind]?.injected ?? 0}`
                  + ((kinds?.[kind]?.suppressed ?? 0) > 0 ? ` · ${t.hitRatePaused} ${kinds[kind].suppressed}` : ''))))),
            (() => {
              const counterfactual = detail?.counterfactual;
              const signature = counterfactual?.signature;
              const cold = counterfactual?.cold;
              const rate = (/** @type {number|null|undefined} */ value) => (value === null || value === undefined ? '—' : pct(value));
              return h('div', { style: { ...styles.hint, margin: '8px 0', display: 'flex', flexDirection: 'column', gap: '2px' } },
                h('span', null,
                  `${t.hitRateCounterfactual}：${signature?.probes ?? 0} ${t.hitRateProbes}`
                  + ` · ${t.hitRateMisSuppression} ${rate(signature?.misSuppressionRate)}`
                  + (signature?.reliable === false ? `（${t.hitRateCounterfactualLowSample}）` : '')
                  + ` · ${t.hitRateColdRecovery} ${rate(cold?.recoveryRate)}`),
                h('span', { style: { opacity: 0.8 } }, t.hitRateCounterfactualHint));
            })(),
            h('h4', { style: { margin: '10px 0 4px' } }, `${t.hitRateSignatures} · ${signatureRows.length}`),
            signatureRows.length === 0
              ? h(Empty, { text: t.hitRateNoSigs })
              : h('div', { style: styles.list },
                ...signatureRows.slice(0, 30).map((row) => h('div', { key: row.key, style: styles.row },
                  h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
                    h('span', { style: badgeStyle(row.kind === 'error' ? 'fail' : 'pending') }, kindLabel[row.kind] ?? row.kind),
                    h('span', { style: { fontFamily: 'ui-monospace, monospace', fontSize: '11.5px' } }, clipPreview(row.key, 70)),
                    row.suppressedUntil ? h('span', { style: badgeStyle('pending') }, `${t.hitRatePaused} → ${formatTime(row.suppressedUntil)}`) : null),
                  h('div', { style: { ...styles.meta, marginTop: '2px' } },
                    `${t.hitRateAttempts} ${row.attempts} · ${t.hitRateInjected} ${row.injected} · ${t.hitRateRate} ${pct(row.deliveryRate)}`)))),
            h('h4', { style: { margin: '10px 0 4px' } }, `${t.hitRateDocs} · ${documentRows.length}`),
            documentRows.length === 0
              ? h(Empty, { text: t.hitRateNoDocs })
              : h('div', { style: styles.list },
                ...documentRows.slice(0, 30).map((row) => h('div', { key: row.docId, style: styles.row },
                  h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
                    h('span', { style: { fontFamily: 'ui-monospace, monospace', fontSize: '11.5px' } }, row.docId),
                    row.cold ? h('span', { style: badgeStyle('fail') }, t.hitRateCold) : null),
                  h('div', { style: { ...styles.meta, marginTop: '2px' } },
                    `${t.hitRateRetrieved} ${row.retrieved} · ${t.hitRateInjected} ${row.injected} · ${t.hitRateDocRate} ${pct(row.deliveryRate)}`)))));
        })());

  /**
   * Panel shell state: data, navigation, notices, exports and the tool drawer.
   */
  function usePanelShellState() {
      const [data, setData] = React.useState(null);
      const [error, setError] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [view, setView] = React.useState('overview');
      const [tab, setTab] = React.useState('staging');
      const [scope, setScopeState] = React.useState(null);
      const [notice, setNotice] = React.useState(null);
      const [openRows, setOpenRows] = React.useState(() => new Set());
      const [listLimit, setListLimit] = React.useState(8);
      const [alertsOpen, setAlertsOpen] = React.useState(false);
      const [engineNotice, setEngineNotice] = React.useState('');
      const [settingsSection, setSettingsSection] = React.useState('general');
      const [overviewQuery, setOverviewQuery] = React.useState('');
      const [toolTitle, setToolTitle] = React.useState('');
      const [toolText, setToolText] = React.useState('');
      const [toolBusy, setToolBusy] = React.useState('');
      const [retentionBusy, setRetentionBusy] = React.useState(false);
      const [exportOpen, setExportOpen] = React.useState(false);
      const [exportTypes, setExportTypes] = React.useState(['knowledge']);
      const [exportFormat, setExportFormat] = React.useState('json');
      const [saving, setSaving] = React.useState(false);
      const [sessionSaving, setSessionSaving] = React.useState(false);
    return {
      data,
      setData,
      error,
      setError,
      busy,
      setBusy,
      view,
      setView,
      tab,
      setTab,
      scope,
      setScopeState,
      notice,
      setNotice,
      openRows,
      setOpenRows,
      listLimit,
      setListLimit,
      alertsOpen,
      setAlertsOpen,
      engineNotice,
      setEngineNotice,
      settingsSection,
      setSettingsSection,
      overviewQuery,
      setOverviewQuery,
      toolTitle,
      setToolTitle,
      toolText,
      setToolText,
      toolBusy,
      setToolBusy,
      retentionBusy,
      setRetentionBusy,
      exportOpen,
      setExportOpen,
      exportTypes,
      setExportTypes,
      exportFormat,
      setExportFormat,
      saving,
      setSaving,
      sessionSaving,
      setSessionSaving,
    };
  }

  /**
   * Settings-side state: MCP, RAG, network, external providers, local models and cloud.
   */
  function useSettingsPanelState() {
      const [localPathsBusy, setLocalPathsBusy] = React.useState(false);
      const [mcpHasToken, setMcpHasToken] = React.useState(false);
      const [mcpTokenFile, setMcpTokenFile] = React.useState('');
      const [ragIndex, setRagIndex] = React.useState({
        built: false, docs: 0, considered: 0, truncated: 0, deduped: 0, dim: 0, model: '', built_at: '',
      });
      const [ragBusy, setRagBusy] = React.useState(false);
      const [networkStatus, setNetworkStatus] = React.useState(null);
      const [networkBusy, setNetworkBusy] = React.useState(false);
      const [hasExternalKey, setHasExternalKey] = React.useState(false);
      const [hasEmbedKey, setHasEmbedKey] = React.useState(false);
      const [hasRerankKey, setHasRerankKey] = React.useState(false);
      const [externalProbing, setExternalProbing] = React.useState(false);
      const [externalStatus, setExternalStatus] = React.useState('');
      const [localModelBusy, setLocalModelBusy] = React.useState('');
      const [localCtxDrafts, setLocalCtxDrafts] = React.useState({});
      const [llamaModelId, setLlamaModelId] = React.useState('');
      const [llamaCtx, setLlamaCtx] = React.useState(2048);
      const [llamaKind, setLlamaKind] = React.useState('');
      const [llamaModelPath, setLlamaModelPath] = React.useState('');
      const [llamaPort, setLlamaPort] = React.useState(0);
      const [llamaPooling, setLlamaPooling] = React.useState('');
      const [llamaTimeout, setLlamaTimeout] = React.useState(120000);
      const [llamaBinary, setLlamaBinary] = React.useState('');
      const [llamaExtra, setLlamaExtra] = React.useState('');
      const [cloudProviders, setCloudProviders] = React.useState([]);
      const [cloudModels, setCloudModels] = React.useState([]);
      const [cloudCurrent, setCloudCurrent] = React.useState(null);
      const [cloudLimitKey, setCloudLimitKey] = React.useState('');
      const [cloudNotice, setCloudNotice] = React.useState(null);
      const [cloudBusy, setCloudBusy] = React.useState(false);
      const [cloudDraft, setCloudDraft] = React.useState({
        provider: '', display_name: '', base_url: '', api: 'openai-completions', models: '', api_key: '',
      });
    return {
      localPathsBusy,
      setLocalPathsBusy,
      mcpHasToken,
      setMcpHasToken,
      mcpTokenFile,
      setMcpTokenFile,
      ragIndex,
      setRagIndex,
      ragBusy,
      setRagBusy,
      networkStatus,
      setNetworkStatus,
      networkBusy,
      setNetworkBusy,
      hasExternalKey,
      setHasExternalKey,
      hasEmbedKey,
      setHasEmbedKey,
      hasRerankKey,
      setHasRerankKey,
      externalProbing,
      setExternalProbing,
      externalStatus,
      setExternalStatus,
      localModelBusy,
      setLocalModelBusy,
      localCtxDrafts,
      setLocalCtxDrafts,
      llamaModelId,
      setLlamaModelId,
      llamaCtx,
      setLlamaCtx,
      llamaKind,
      setLlamaKind,
      llamaModelPath,
      setLlamaModelPath,
      llamaPort,
      setLlamaPort,
      llamaPooling,
      setLlamaPooling,
      llamaTimeout,
      setLlamaTimeout,
      llamaBinary,
      setLlamaBinary,
      llamaExtra,
      setLlamaExtra,
      cloudProviders,
      setCloudProviders,
      cloudModels,
      setCloudModels,
      cloudCurrent,
      setCloudCurrent,
      cloudLimitKey,
      setCloudLimitKey,
      cloudNotice,
      setCloudNotice,
      cloudBusy,
      setCloudBusy,
      cloudDraft,
      setCloudDraft,
    };
  }

  /**
   * Knowledge selection, verification and inline edit state.
   */
  function useKnowledgeState() {
      const [knowledgeCategory, setKnowledgeCategory] = React.useState('all');
      const [knowledgeSource, setKnowledgeSource] = React.useState('all');
      const [knowledgeStatus, setKnowledgeStatus] = React.useState('all');
      const [knowledgeSort, setKnowledgeSort] = React.useState('updated');
      const [selectedKnowledge, setSelectedKnowledge] = React.useState(() => new Set());
      const [knowledgeBusy, setKnowledgeBusy] = React.useState('');
      const [verifyingId, setVerifyingId] = React.useState('');
      const [knowledgeEditingId, setKnowledgeEditingId] = React.useState('');
      const [knowledgeDraft, setKnowledgeDraft] = React.useState('');
      const [relationBusy, setRelationBusy] = React.useState('');
      const [relationMethod, setRelationMethod] = React.useState('lexical');
      const [relationCandidates, setRelationCandidates] = React.useState(/** @type {any[]} */ ([]));
      const [relatedRows, setRelatedRows] = React.useState(/** @type {any[]} */ ([]));
      const [relatedInput, setRelatedInput] = React.useState('');
      const [relationFrom, setRelationFrom] = React.useState('');
      const [relationTo, setRelationTo] = React.useState('');
      const [relationType, setRelationType] = React.useState('related_to');
      const [relationWeight, setRelationWeight] = React.useState('0.5');
      const [relationEvidence, setRelationEvidence] = React.useState('');
    return {
      knowledgeCategory,
      setKnowledgeCategory,
      knowledgeSource,
      setKnowledgeSource,
      knowledgeStatus,
      setKnowledgeStatus,
      knowledgeSort,
      setKnowledgeSort,
      selectedKnowledge,
      setSelectedKnowledge,
      knowledgeBusy,
      setKnowledgeBusy,
      verifyingId,
      setVerifyingId,
      knowledgeEditingId,
      setKnowledgeEditingId,
      knowledgeDraft,
      setKnowledgeDraft,
      relationBusy,
      setRelationBusy,
      relationMethod,
      setRelationMethod,
      relationCandidates,
      setRelationCandidates,
      relatedRows,
      setRelatedRows,
      relatedInput,
      setRelatedInput,
      relationFrom,
      setRelationFrom,
      relationTo,
      setRelationTo,
      relationType,
      setRelationType,
      relationWeight,
      setRelationWeight,
      relationEvidence,
      setRelationEvidence,
    };
  }

  function Dashboard(props) {
    const {
      data,
      setData,
      error,
      setError,
      busy,
      setBusy,
      view,
      setView,
      tab,
      setTab,
      scope,
      setScopeState,
      notice,
      setNotice,
      openRows,
      setOpenRows,
      listLimit,
      setListLimit,
      alertsOpen,
      setAlertsOpen,
      engineNotice,
      setEngineNotice,
      settingsSection,
      setSettingsSection,
      overviewQuery,
      setOverviewQuery,
      toolTitle,
      setToolTitle,
      toolText,
      setToolText,
      toolBusy,
      setToolBusy,
      retentionBusy,
      setRetentionBusy,
      exportOpen,
      setExportOpen,
      exportTypes,
      setExportTypes,
      exportFormat,
      setExportFormat,
      saving,
      setSaving,
      sessionSaving,
      setSessionSaving,
    } = usePanelShellState();

    const {
      localPathsBusy,
      setLocalPathsBusy,
      mcpHasToken,
      setMcpHasToken,
      mcpTokenFile,
      setMcpTokenFile,
      ragIndex,
      setRagIndex,
      ragBusy,
      setRagBusy,
      networkStatus,
      setNetworkStatus,
      networkBusy,
      setNetworkBusy,
      hasExternalKey,
      setHasExternalKey,
      hasEmbedKey,
      setHasEmbedKey,
      hasRerankKey,
      setHasRerankKey,
      externalProbing,
      setExternalProbing,
      externalStatus,
      setExternalStatus,
      localModelBusy,
      setLocalModelBusy,
      localCtxDrafts,
      setLocalCtxDrafts,
      llamaModelId,
      setLlamaModelId,
      llamaCtx,
      setLlamaCtx,
      llamaKind,
      setLlamaKind,
      llamaModelPath,
      setLlamaModelPath,
      llamaPort,
      setLlamaPort,
      llamaPooling,
      setLlamaPooling,
      llamaTimeout,
      setLlamaTimeout,
      llamaBinary,
      setLlamaBinary,
      llamaExtra,
      setLlamaExtra,
      cloudProviders,
      setCloudProviders,
      cloudModels,
      setCloudModels,
      cloudCurrent,
      setCloudCurrent,
      cloudLimitKey,
      setCloudLimitKey,
      cloudNotice,
      setCloudNotice,
      cloudBusy,
      setCloudBusy,
      cloudDraft,
      setCloudDraft,
    } = useSettingsPanelState();

    const {
      knowledgeCategory,
      setKnowledgeCategory,
      knowledgeSource,
      setKnowledgeSource,
      knowledgeStatus,
      setKnowledgeStatus,
      knowledgeSort,
      setKnowledgeSort,
      selectedKnowledge,
      setSelectedKnowledge,
      knowledgeBusy,
      setKnowledgeBusy,
      verifyingId,
      setVerifyingId,
      knowledgeEditingId,
      setKnowledgeEditingId,
      knowledgeDraft,
      setKnowledgeDraft,
      relationBusy,
      setRelationBusy,
      relationMethod,
      setRelationMethod,
      relationCandidates,
      setRelationCandidates,
      relatedRows,
      setRelatedRows,
      relatedInput,
      setRelatedInput,
      relationFrom,
      setRelationFrom,
      relationTo,
      setRelationTo,
      relationType,
      setRelationType,
      relationWeight,
      setRelationWeight,
      relationEvidence,
      setRelationEvidence,
    } = useKnowledgeState();






      // Top-level page: overview / one memory layer / the plugin's own settings.

      // Notices (model reminder, gitignore warning) collapse into one strip:
      // full-width banners on every page were the loudest part of the panel.




      // Document keys returned by /search/hits for the last submitted query.
      // `null` means "no structured result yet": fall back to the local
      // substring filter while the user is typing.


      // Overview search is a shortcut into the knowledge layer, not a second
      // independent filter: pressing Enter opens the same filtered list.

      // Server-side retrieval / debug / maintenance output. `toolText` is a
      // shared result card so search, SQL and memory actions do not need four
      // different inline renderers.








      // Compact memory-action form (stage/remember/promote/snapshot/archive/incident).








      // Diagnostics is a separate top-level page: health, usage weights,
      // conversation bytes and the panel action audit in one place.











      // Knowledge filters and multi-select. Filters operate on the rows already
      // returned by /state; the total/returned metadata is shown so a capped
      // list never looks like data loss.





      // doc_id is only unique inside one conversation: the same knowledge id can
      // appear in several sessions. Include the scope/session in the selection
      // key so checking one row never checks its namesake elsewhere.
      const knowledgeSelectionKey = (doc) => `${doc?.session_scope ?? ''}:${doc?.session_key ?? ''}:${doc?.doc_id ?? ''}`;

      // Log lists collapse: `openRows` holds the row keys the user opened and
      // `listLimit` how many rows each list shows before "show more".



      // One reminder per panel open: the panel must not nag again after the
      // user stops an engine on purpose, but a fresh open (or a reloaded page
      // after a DSH restart) should still say that the model is not running.
      const engineReminder = React.useRef({ checked: false, text: '' });
      const formState = useSettingsFormState();
      const settingsDraftValues = {};
      for (const [key, value] of Object.entries(formState)) {
        if (key.startsWith('form')) settingsDraftValues[key] = value;
      }
      Object.assign(settingsDraftValues, {
        llamaKind,
        llamaModelPath,
        llamaCtx,
        llamaPort,
        llamaPooling,
        llamaTimeout,
        llamaBinary,
        llamaExtra,
        cloudDraft,
        localCtxDrafts,
      });
      const settingsDraftSnapshot = JSON.stringify(
        Object.fromEntries(Object.entries(settingsDraftValues)
          .sort(([left], [right]) => left.localeCompare(right))),
      );
      const [settingsDraftBaselineTick, setSettingsDraftBaselineTick] = React.useState(0);
      const settingsDraftBaseline = React.useRef({ tick: 0, snapshot: settingsDraftSnapshot });
      if (settingsDraftBaseline.current.tick !== settingsDraftBaselineTick) {
        settingsDraftBaseline.current = { tick: settingsDraftBaselineTick, snapshot: settingsDraftSnapshot };
      }
      const settingsDraftSnapshotRef = React.useRef(settingsDraftSnapshot);
      settingsDraftSnapshotRef.current = settingsDraftSnapshot;
      const [, forceSettingsDraftRender] = React.useState(0);
      const [llamaDraftSyncTick, setLlamaDraftSyncTick] = React.useState(0);
      const discardSettingsDraft = React.useCallback(() => {
        settingsDraftBaseline.current = {
          ...settingsDraftBaseline.current,
          snapshot: settingsDraftSnapshotRef.current,
        };
        forceSettingsDraftRender((value) => value + 1);
        setLlamaDraftSyncTick((value) => value + 1);
      }, []);
      const markSettingsSaved = React.useCallback((keys, overrides = {}) => {
        const current = JSON.parse(settingsDraftSnapshotRef.current);
        const baseline = JSON.parse(settingsDraftBaseline.current.snapshot);
        let changed = false;
        for (const key of keys) {
          const next = Object.prototype.hasOwnProperty.call(overrides, key)
            ? overrides[key]
            : current[key];
          if (next === undefined) continue;
          if (JSON.stringify(baseline[key]) !== JSON.stringify(next)) {
            baseline[key] = next;
            changed = true;
          }
        }
        if (!changed) return;
        settingsDraftBaseline.current = {
          ...settingsDraftBaseline.current,
          snapshot: JSON.stringify(baseline),
        };
        forceSettingsDraftRender((value) => value + 1);
      }, []);
      const {        formRoot, setFormRoot, formDir,
        setFormDir, formMode, setFormMode,
        formEngineLifecycle, setFormEngineLifecycle, formEnginePreferredEmbedding,
        setFormEnginePreferredEmbedding, formEnginePreferredRerank, setFormEnginePreferredRerank,
        formEnginePreferredChat, setFormEnginePreferredChat, formEngineStartCount,
        setFormEngineStartCount, formEngineStartupTimeout, setFormEngineStartupTimeout,
        formLocalModelsRoot, setFormLocalModelsRoot, formLocalLlamaServer,
        setFormLocalLlamaServer, formRounds, setFormRounds,
        formAutoSnapshot, setFormAutoSnapshot, formSnapshotEvery,
        setFormSnapshotEvery, formSnapshotMax, setFormSnapshotMax,
        formUsage, setFormUsage, formMaxTokens,
        setFormMaxTokens, formToolsMode, setFormToolsMode, formEnabledTools, setFormEnabledTools,
        formDisabledFeatures, setFormDisabledFeatures,
        formPrefetchEnabled, setFormPrefetchEnabled, formPrefetchDocs,
        setFormPrefetchDocs, formPrefetchContexts, setFormPrefetchContexts,
        formPrefetchMiB, setFormPrefetchMiB, formTriggerCue,
        setFormTriggerCue, formTriggerError, setFormTriggerError,
        formTriggerWrite, setFormTriggerWrite, formTriggerMaxHits,
        setFormTriggerMaxHits, formTriggerBudget, setFormTriggerBudget,
        formQueryExpand, setFormQueryExpand, formLocalRerank,
        setFormLocalRerank, formLlmRewrite, setFormLlmRewrite,
        formDefaultPublic, setFormDefaultPublic, formTopical,
        setFormTopical, formThreshold, setFormThreshold,
        formKeepRecent, setFormKeepRecent, formKeepSteps,
        setFormKeepSteps, formRestoreMax, setFormRestoreMax,
        formRestoreReasoning, setFormRestoreReasoning, formMemoryTrigger,
        setFormMemoryTrigger, formResetCooldown, setFormResetCooldown,
        formResetsPerTurn, setFormResetsPerTurn, formContextExternalTimeout,
        setFormContextExternalTimeout, formRawBudgetBytes, setFormRawBudgetBytes,
        formRecencyWeight, setFormRecencyWeight, formRecencyGapFill,
        setFormRecencyGapFill, formBm25K1, setFormBm25K1,
        formBm25B, setFormBm25B, formLibraryCacheBytes,
        setFormLibraryCacheBytes, formLibraryCacheMinEntries, setFormLibraryCacheMinEntries,
        formLibraryCacheMinBytes, setFormLibraryCacheMinBytes, formTtlDays,
        setFormTtlDays, formSweepGrace, setFormSweepGrace,
        formSweepMax, setFormSweepMax, formRedactSecrets,
        setFormRedactSecrets, formMaxExportBytes, setFormMaxExportBytes,
        formMaxContext, setFormMaxContext, formTopK,
        setFormTopK, formReviewHighRiskOnly, setFormReviewHighRiskOnly,
        formMaxContent, setFormMaxContent, formMaxSnapshotBytes,
        setFormMaxSnapshotBytes, formMaxClearTurns, setFormMaxClearTurns,
        formMinClearChars, setFormMinClearChars, formMaxClearChars,
        setFormMaxClearChars, formAutoKnowledge, setFormAutoKnowledge,
        formKnowledgeReviewQueue, setFormKnowledgeReviewQueue,
        formAutoKnowledgeLimit, setFormAutoKnowledgeLimit, formAutoDecisionLog,
        setFormAutoDecisionLog, formStagingRetention, setFormStagingRetention,
        formContextRetention, setFormContextRetention, formDecisionRetention,
        setFormDecisionRetention, formAutoDecisionRetention, setFormAutoDecisionRetention,
        formBackupRetention, setFormBackupRetention, formRequestAnchor,
        setFormRequestAnchor, formUserProfileInject, setFormUserProfileInject,
        formUserProfileChars, setFormUserProfileChars,
        formUserProfileDefaultScope, setFormUserProfileDefaultScope, formRetrievalMode,
        setFormRetrievalMode, formWorkerMode, setFormWorkerMode,
        formRetrievalOverrides, setFormRetrievalOverrides, formMcpEnabled,
        setFormMcpEnabled, formCapabilityExport, setFormCapabilityExport,
        formCapabilityForget, setFormCapabilityForget, formCapabilityRepair,
        setFormCapabilityRepair, formAllowLocalValidatorWrite, setFormAllowLocalValidatorWrite,
        formCapabilityMcp, setFormCapabilityMcp, formCapabilityApi,
        setFormCapabilityApi, formMcpTools, setFormMcpTools,
        formMcpToken, setFormMcpToken, formStorage,
        setFormStorage, formNetworkEnabled, setFormNetworkEnabled,
        formNetworkAuto, setFormNetworkAuto,
        formNetworkAutoInterval, setFormNetworkAutoInterval,
        formNetworkRole, setFormNetworkRole, formNetworkRemote,
        setFormNetworkRemote, formNetworkGroup, setFormNetworkGroup,
        formNetworkPaths, setFormNetworkPaths, formExternalBase,
        setFormExternalBase, formExternalModel, setFormExternalModel,
        formExternalTimeout, setFormExternalTimeout, formEmbedBase,
        setFormEmbedBase, formEmbedModel, setFormEmbedModel,
        formRerankBase, setFormRerankBase, formRerankModel,
        setFormRerankModel, formExternalKey, setFormExternalKey,
        formEmbedKey, setFormEmbedKey, formRerankKey,
        setFormRerankKey, formPreset, setFormPreset,
        formArchiveExternal, setFormArchiveExternal, formKnowledgeExternal,
        setFormKnowledgeExternal, formContextExternal, setFormContextExternal,
        formName, setFormName, formPublic,
        setFormPublic, formViewers, setFormViewers,
      } = formState;
      // Empty means "no local chat engine": the external endpoint path stays
      // untouched, so this new kind never changes behaviour for existing users.

      // Automatic snapshots: independent of automatic tidying, on by default,
      // every N turns, capped at M entries (near-duplicates pruned by similarity).
      // Percentage of the context window that also triggers a tidy, next to the
      // every-N-rounds trigger (both coexist; default 50%).
      // Absolute per-request input cap in tokens; independent of the window size,
      // so a 1M-token model cannot turn "70% of the window" into 700k tokens.
      // 0 disables the cap.
      // Which tool schemas are registered for the model: 'core' (4 tools) or
      // 'full' (11). Schemas ride on every request, so this is a real cost knob.
      // Hot-layer prefetch: parse what this conversation is likely to read again
      // before the next read. The byte budget is edited in MiB in the panel and
      // stored in bytes, matching the config key.
      // Deterministic memory recall: read points that do not wait for the model
      // to decide to call a search tool (cue / failed step / pending write).
      // Expand a referential short question with terms from the preceding turns
      // ("上次那个 bug"). Deterministic, local, fill-only.
      // Send local BM25 candidates to the configured rerank model. Off by
      // default: the local path promises not to leave the machine.
      // Ask the chat model for alternative queries when recall is thin. Only
      // the query is sent; off by default.
      // One export button with three selectable, multi-pick types.



      // Runtime knobs that used to exist only in config.json. They are grouped in
      // one "runtime parameters" block so the panel stops hiding them.
      // Library index/vector cache budget (llama.cpp retrieval): production
      // knobs for what used to be test-only hooks.
      // Skill library (settings → retrieval → skills). Catalog only; bodies are
      // fetched by an explicit read and dropped when another skill is opened.











      // User layer injection: opt-in, because an accumulated profile can steer
      // ordinary work with stale preferences.
      // RAG is mounted on the knowledge layer: the switch decides whether
      // aim_search uses the vector index; building the index is a separate click.
      // MCP egress for other local tools. The token is write-only: state only
      // reports whether one is stored, never the value.











      // Knowledge storage backend: 'json' (files) or 'sqlite' (queryable db).
      // Git network sync is device-local and off by default.


      // Cloud keys are write-only: the panel only knows whether one is stored.















  // Session ids this conversation is open to when it is not public. Kept next to
  // the open/closed switch because both are saved by the same card.



      // Correcting an AI-written knowledge sentence before confirming it.



      // `useSessions` is a Hook supplied as a prop by the slot renderer. The
      // renderer always binds it for the root kit, so this branch is stable for
      // the page lifetime; when a future shell omits it, labels fall back to ids.
      const useSessions = props?.useSessions;
      const catalog = typeof useSessions === 'function'
        ? useSessions((state) => (state && state.byId ? state.byId : null))
        : null;

      const titles = React.useMemo(() => {
        const map = {};
        for (const [id, row] of Object.entries(catalog ?? {})) {
          if (row && typeof row.title === 'string' && row.title !== '') map[id] = row.title;
        }
        return map;
      }, [catalog]);

      // DSH knows every conversation; the memory store only knows the ones that
      // already got a folder. Merging the catalog lets "Scope" list a brand-new
      // conversation before its folder exists; choosing it creates the folder.
      const catalogRows = React.useMemo(() => {
        if (!catalog) return [];
        return Object.entries(catalog)
          .map(([sessionId, row]) => ({
            sessionId,
            title: row && typeof row.title === 'string' ? row.title : '',
            updatedAt: Number(row?.updatedAt) || 0,
          }))
          .sort((left, right) => right.updatedAt - left.updatedAt)
          .slice(0, 40);
      }, [catalog]);

      const scopeRef = React.useRef(null);
      // Monotonic request id for /state: a slower response for the previous
      // scope must not overwrite the newer scope's data when it lands.
      const stateRequestSeq = React.useRef(0);

      const applyScope = React.useCallback((next) => {
        scopeRef.current = next;
        setScopeState(next);
      }, []);

      const load = React.useCallback(async (root, nextScope, options = {}) => {
        const requestId = stateRequestSeq.current + 1;
        stateRequestSeq.current = requestId;
        setBusy(true);
        try {
          const active = nextScope ?? scopeRef.current;
          const kind = active?.kind ?? 'session';
          const params = new URLSearchParams();
          if (typeof root === 'string' && root !== '') params.set('root', root);
          params.set('scope', kind);
          if (kind === 'session' && active?.key) params.set('session', active.key);
          const payload = await callApi(`/state?${params.toString()}`);
          if (stateRequestSeq.current !== requestId) return null;
          setData(payload);
          setError(null);
          const dirtyNow = settingsDraftBaseline.current.snapshot !== settingsDraftSnapshotRef.current;
          const overwriteForm = options?.forceForm === true || !dirtyNow;
          if (overwriteForm) {
          if (typeof payload.fixedRoot === 'string') setFormRoot(payload.fixedRoot);
          if (typeof payload.directoryName === 'string') setFormDir(payload.directoryName);
          if (typeof payload.autoEnabled === 'boolean') setFormMode(payload.autoEnabled ? 'auto' : 'manual');
          else if (payload.mode === 'manual' || payload.mode === 'auto') setFormMode(payload.mode);
          if (['manual', 'always', 'turn'].includes(payload.engineLifecycle)) setFormEngineLifecycle(payload.engineLifecycle);
          if (typeof payload.enginePreferredEmbedding === 'string') setFormEnginePreferredEmbedding(payload.enginePreferredEmbedding);
          if (typeof payload.enginePreferredRerank === 'string') setFormEnginePreferredRerank(payload.enginePreferredRerank);
          if (typeof payload.enginePreferredChat === 'string') setFormEnginePreferredChat(payload.enginePreferredChat);
          if (Number.isInteger(payload.engineStartCount)) setFormEngineStartCount(payload.engineStartCount);
          if (Number.isInteger(payload.engineStartupTimeoutMs)) setFormEngineStartupTimeout(payload.engineStartupTimeoutMs);
          if (typeof payload.localModelsRoot === 'string') setFormLocalModelsRoot(payload.localModelsRoot);
          if (typeof payload.localLlamaServer === 'string') setFormLocalLlamaServer(payload.localLlamaServer);
          if (Number.isInteger(payload.autoEveryRounds)) setFormRounds(payload.autoEveryRounds);
          if (typeof payload.autoSnapshot === 'boolean') setFormAutoSnapshot(payload.autoSnapshot);
          if (Number.isInteger(payload.autoSnapshotEvery)) setFormSnapshotEvery(payload.autoSnapshotEvery);
          if (Number.isInteger(payload.autoSnapshotMax)) setFormSnapshotMax(payload.autoSnapshotMax);
          if (Number.isInteger(payload.contextUsagePercent)) setFormUsage(payload.contextUsagePercent);
        if (Number.isInteger(payload.contextMaxTokens)) setFormMaxTokens(payload.contextMaxTokens);
        if (payload.toolsMode === 'core' || payload.toolsMode === 'full') setFormToolsMode(payload.toolsMode);
          if (Array.isArray(payload.enabledTools)) setFormEnabledTools(payload.enabledTools);
          else setFormEnabledTools(null);
          if (Array.isArray(payload.disabledFeatures)) setFormDisabledFeatures(payload.disabledFeatures);
          else setFormDisabledFeatures([]);
          if (typeof payload.prefetchEnabled === 'boolean') setFormPrefetchEnabled(payload.prefetchEnabled);
          if (Number.isInteger(payload.prefetchMaxDocs)) setFormPrefetchDocs(payload.prefetchMaxDocs);
          if (Number.isInteger(payload.prefetchMaxContexts)) setFormPrefetchContexts(payload.prefetchMaxContexts);
          if (Number.isInteger(payload.prefetchMaxBytes)) {
            setFormPrefetchMiB(Math.max(0, Math.round(payload.prefetchMaxBytes / 1048576)));
          }
          if (typeof payload.triggerOnCue === 'boolean') setFormTriggerCue(payload.triggerOnCue);
          if (typeof payload.triggerOnError === 'boolean') setFormTriggerError(payload.triggerOnError);
          if (typeof payload.triggerOnWrite === 'boolean') setFormTriggerWrite(payload.triggerOnWrite);
          if (Number.isInteger(payload.triggerMaxHits)) setFormTriggerMaxHits(payload.triggerMaxHits);
          if (Number.isInteger(payload.triggerBudgetChars)) setFormTriggerBudget(payload.triggerBudgetChars);
          if (typeof payload.defaultPublic === 'boolean') setFormDefaultPublic(payload.defaultPublic);
          if (typeof payload.topicalClear === 'boolean') setFormTopical(payload.topicalClear);
          if (payload.workerMode === 'off' || payload.workerMode === 'max') setFormWorkerMode(payload.workerMode);
          else setFormWorkerMode('auto');
          if (typeof payload.retrievalModeConfigured === 'string') setFormRetrievalMode(payload.retrievalModeConfigured);
          else if (typeof payload.ragModeConfigured === 'string') setFormRetrievalMode(payload.ragModeConfigured);
          if (payload.retrievalOverrides && typeof payload.retrievalOverrides === 'object'
            && !Array.isArray(payload.retrievalOverrides)) setFormRetrievalOverrides(payload.retrievalOverrides);
          if (typeof payload.mcpEnabled === 'boolean') setFormMcpEnabled(payload.mcpEnabled);
          if (typeof payload.capabilityExport === 'boolean') setFormCapabilityExport(payload.capabilityExport);
          if (typeof payload.capabilityForget === 'boolean') setFormCapabilityForget(payload.capabilityForget);
      if (typeof payload.capabilityRepair === 'boolean') setFormCapabilityRepair(payload.capabilityRepair);
      if (typeof payload.allowLocalValidatorWrite === 'boolean') setFormAllowLocalValidatorWrite(payload.allowLocalValidatorWrite);
      if (typeof payload.capabilityMcp === 'boolean') setFormCapabilityMcp(payload.capabilityMcp);
      if (typeof payload.capabilityApi === 'boolean') setFormCapabilityApi(payload.capabilityApi);
      if (typeof payload.storageBackend === 'string') formState.setFormStorageBackend(payload.storageBackend);
      if (payload.networkLockStaleMs !== undefined) formState.setFormNetworkLockStale(payload.networkLockStaleMs);
      if (payload.networkLockTimeoutMs !== undefined) formState.setFormNetworkLockTimeout(payload.networkLockTimeoutMs);
      if (typeof payload.externalApiEnabled === 'boolean') formState.setFormExternalApiEnabled(payload.externalApiEnabled);
      if (typeof payload.externalApiHost === 'string') formState.setFormExternalApiHost(payload.externalApiHost);
      if (payload.externalApiPort !== undefined) formState.setFormExternalApiPort(payload.externalApiPort);
      if (typeof payload.externalApiAllowRemote === 'boolean') formState.setFormExternalApiAllowRemote(payload.externalApiAllowRemote);
      if (typeof payload.externalApiAllowWrites === 'boolean') formState.setFormExternalApiAllowWrites(payload.externalApiAllowWrites);
      if (typeof payload.capabilityExternalApi === 'boolean') formState.setFormCapabilityExternalApi(payload.capabilityExternalApi);
      if (Array.isArray(payload.externalApiAllowedRoots)) {
        formState.setFormExternalApiAllowedRoots(payload.externalApiAllowedRoots.join('\n'));
      }
      if (Array.isArray(payload.externalApiReadRoots)) {
        formState.setFormExternalApiReadRoots(payload.externalApiReadRoots.join('\n'));
      }
      if (typeof payload.externalApiCategory === 'string') formState.setFormExternalApiCategory(payload.externalApiCategory);
      if (typeof payload.externalApiReadCategory === 'string') formState.setFormExternalApiReadCategory(payload.externalApiReadCategory);
      if (payload.externalApiMaxTopK !== undefined) formState.setFormExternalApiMaxTopK(payload.externalApiMaxTopK);
      if (payload.externalApiReadMaxTopK !== undefined) formState.setFormExternalApiReadMaxTopK(payload.externalApiReadMaxTopK);
          setFormMcpTools(Array.isArray(payload.mcpTools) ? payload.mcpTools : []);
          setMcpHasToken(payload.mcpHasToken === true);
          setMcpTokenFile(typeof payload.mcpTokenFile === 'string' ? payload.mcpTokenFile : '');
          // Do not wipe a token/key the user typed but has not saved yet; the
          // periodic /state refresh must not destroy in-progress input. Clear
          // them explicitly after a successful save instead.
          if (payload.ragIndex && typeof payload.ragIndex === 'object') setRagIndex(payload.ragIndex);
          if (payload.knowledgeBackend === 'sqlite' || payload.knowledgeBackend === 'json') {
            setFormStorage(payload.knowledgeBackend);
          }
          if (payload.network && typeof payload.network === 'object') {
            setFormNetworkEnabled(payload.network.enabled === true);
            formState.setFormNetworkAuto(payload.network.auto === true);
            formState.setFormNetworkAutoInterval(Number.isInteger(payload.network.autoIntervalMinutes)
              ? payload.network.autoIntervalMinutes : 15);
            setFormNetworkRole(payload.network.role === 'host' ? 'host' : 'peer');
            setFormNetworkRemote(typeof payload.network.remote === 'string' ? payload.network.remote : '');
            setFormNetworkGroup(typeof payload.network.group === 'string' ? payload.network.group : '');
            if (Array.isArray(payload.network.paths)) setFormNetworkPaths(payload.network.paths);
          }
          if (typeof payload.similarityThreshold === 'number') setFormThreshold(payload.similarityThreshold);
          if (Number.isInteger(payload.keepRecentTurns)) setFormKeepRecent(payload.keepRecentTurns);
          if (Number.isInteger(payload.keepRecentSteps)) setFormKeepSteps(payload.keepRecentSteps);
          if (Number.isInteger(payload.restoreMaxChars)) setFormRestoreMax(payload.restoreMaxChars);
          if (Number.isInteger(payload.restoreReasoningChars)) setFormRestoreReasoning(payload.restoreReasoningChars);
          if (typeof payload.memoryTrigger === 'boolean') setFormMemoryTrigger(payload.memoryTrigger);
          if (Number.isInteger(payload.contextResetCooldownSteps)) setFormResetCooldown(payload.contextResetCooldownSteps);
          if (Number.isInteger(payload.contextResetsPerTurn)) setFormResetsPerTurn(payload.contextResetsPerTurn);
          if (Number.isInteger(payload.contextExternalTimeoutMs)) setFormContextExternalTimeout(payload.contextExternalTimeoutMs);
          if (Number.isInteger(payload.contextRawBudgetBytes)) setFormRawBudgetBytes(payload.contextRawBudgetBytes);
          if (typeof payload.recencyWeight === 'number') setFormRecencyWeight(payload.recencyWeight);
          if (Number.isInteger(payload.recencyGapFill)) setFormRecencyGapFill(payload.recencyGapFill);
          if (typeof payload.bm25K1 === 'number') setFormBm25K1(payload.bm25K1);
          if (typeof payload.bm25B === 'number') setFormBm25B(payload.bm25B);
          if (Number.isInteger(payload.libraryCacheBytes)) setFormLibraryCacheBytes(payload.libraryCacheBytes);
          if (Number.isInteger(payload.libraryCacheMinEntries)) setFormLibraryCacheMinEntries(payload.libraryCacheMinEntries);
          if (Number.isInteger(payload.libraryCacheMinBytes)) setFormLibraryCacheMinBytes(payload.libraryCacheMinBytes);
          if (Number.isInteger(payload.ttlDays)) setFormTtlDays(payload.ttlDays);
          if (Number.isInteger(payload.sweepGraceDays)) setFormSweepGrace(payload.sweepGraceDays);
          if (Number.isInteger(payload.sweepMax)) setFormSweepMax(payload.sweepMax);
          if (typeof payload.redactSecrets === 'boolean') setFormRedactSecrets(payload.redactSecrets);
          if (Number.isInteger(payload.maxMemoryExportBytes)) setFormMaxExportBytes(payload.maxMemoryExportBytes);
          if (Number.isInteger(payload.maxContextChars)) setFormMaxContext(payload.maxContextChars);
          if (Number.isInteger(payload.defaultTopK)) setFormTopK(payload.defaultTopK);
        if (typeof payload.queryExpand === 'boolean') setFormQueryExpand(payload.queryExpand);
        if (typeof payload.localRerank === 'boolean') setFormLocalRerank(payload.localRerank);
        if (typeof payload.llmRewrite === 'boolean') setFormLlmRewrite(payload.llmRewrite);
          if (typeof payload.reviewHighRiskOnly === 'boolean') setFormReviewHighRiskOnly(payload.reviewHighRiskOnly);
          if (Number.isInteger(payload.maxContentChars)) setFormMaxContent(payload.maxContentChars);
          if (Number.isInteger(payload.maxSnapshotBytes)) setFormMaxSnapshotBytes(payload.maxSnapshotBytes);
          if (Number.isInteger(payload.maxClearTurns)) setFormMaxClearTurns(payload.maxClearTurns);
          if (Number.isInteger(payload.minClearChars)) setFormMinClearChars(payload.minClearChars);
          if (Number.isInteger(payload.maxClearChars)) setFormMaxClearChars(payload.maxClearChars);
          if (typeof payload.autoKnowledge === 'boolean') setFormAutoKnowledge(payload.autoKnowledge);
          if (typeof payload.knowledgeReviewQueue === 'boolean') setFormKnowledgeReviewQueue(payload.knowledgeReviewQueue);
          if (Number.isInteger(payload.autoKnowledgeLimit)) setFormAutoKnowledgeLimit(payload.autoKnowledgeLimit);
          if (typeof payload.autoDecisionLog === 'boolean') setFormAutoDecisionLog(payload.autoDecisionLog);
          if (Number.isInteger(payload.stagingRetentionDays)) setFormStagingRetention(payload.stagingRetentionDays);
          if (Number.isInteger(payload.contextRetentionDays)) setFormContextRetention(payload.contextRetentionDays);
          if (Number.isInteger(payload.decisionRetentionDays)) setFormDecisionRetention(payload.decisionRetentionDays);
          if (Number.isInteger(payload.autoDecisionRetentionDays)) setFormAutoDecisionRetention(payload.autoDecisionRetentionDays);
          if (Number.isInteger(payload.backupRetentionDays)) setFormBackupRetention(payload.backupRetentionDays);
          if (typeof payload.requestAnchor === 'boolean') setFormRequestAnchor(payload.requestAnchor);
        if (typeof payload.userProfileInject === 'boolean') setFormUserProfileInject(payload.userProfileInject);
        if (Number.isInteger(payload.userProfileInjectChars)) setFormUserProfileChars(payload.userProfileInjectChars);
        if (payload.userProfileDefaultScope === 'shared' || payload.userProfileDefaultScope === 'session') {
          setFormUserProfileDefaultScope(payload.userProfileDefaultScope);
        }
          if (typeof payload.externalBaseUrl === 'string') setFormExternalBase(payload.externalBaseUrl);
          if (typeof payload.externalModel === 'string') setFormExternalModel(payload.externalModel);
          if (Number.isInteger(payload.externalTimeoutMs)) setFormExternalTimeout(payload.externalTimeoutMs);
          if (typeof payload.externalEmbedBaseUrl === 'string') setFormEmbedBase(payload.externalEmbedBaseUrl);
          if (typeof payload.externalEmbedModel === 'string') setFormEmbedModel(payload.externalEmbedModel);
          if (typeof payload.externalRerankBaseUrl === 'string') setFormRerankBase(payload.externalRerankBaseUrl);
          if (typeof payload.externalRerankModel === 'string') setFormRerankModel(payload.externalRerankModel);
          setHasExternalKey(payload.externalHasApiKey === true);
          setHasEmbedKey(payload.externalEmbedHasApiKey === true);
          setHasRerankKey(payload.externalRerankHasApiKey === true);
          if (typeof payload.archiveExternal === 'boolean') setFormArchiveExternal(payload.archiveExternal);
          if (typeof payload.knowledgeExternal === 'boolean') setFormKnowledgeExternal(payload.knowledgeExternal);
          if (typeof payload.contextExternal === 'boolean') setFormContextExternal(payload.contextExternal);
          const selected = payload?.selectedSession ?? null;
          setFormName(selected?.label ?? '');
          setFormPublic(selected?.public === true);
          setFormViewers(Array.isArray(selected?.viewers) ? [...selected.viewers] : []);
          }
          // Non-form state still follows the server even when an in-progress
          // settings draft is protected from being overwritten.
          setMcpHasToken(payload.mcpHasToken === true);
          setMcpTokenFile(typeof payload.mcpTokenFile === 'string' ? payload.mcpTokenFile : '');
          if (payload.ragIndex && typeof payload.ragIndex === 'object') setRagIndex(payload.ragIndex);
          setHasExternalKey(payload.externalHasApiKey === true);
          setHasEmbedKey(payload.externalEmbedHasApiKey === true);
          setHasRerankKey(payload.externalRerankHasApiKey === true);
          applyScope({
            kind: typeof payload.scope === 'string' ? payload.scope : kind,
            key: payload?.selectedSession?.key ?? (kind === 'session' ? (active?.key ?? null) : null),
          });
          if (overwriteForm) setSettingsDraftBaselineTick((value) => value + 1);
          return payload;
        } catch (fetchError) {
          if (stateRequestSeq.current !== requestId) return null;
          setError(String(fetchError?.message ?? fetchError));
          return null;
        } finally {
          if (stateRequestSeq.current === requestId) setBusy(false);
        }
      }, [applyScope]);

      React.useEffect(() => { load(); }, [load]);

      React.useEffect(() => {
        if (data == null) return;
        const reminder = typeof data.localEngineReminder === 'string' ? data.localEngineReminder : '';
        if (!engineReminder.current.checked) {
          engineReminder.current.checked = true;
          if (reminder !== '') {
            engineReminder.current.text = reminder;
            setEngineNotice(reminder);
          }
          return;
        }
        // The engines caught up (for example, started from another tab or the
        // CLI): drop the stale line, but never a notice from another action.
        if (reminder === '' && engineReminder.current.text !== '') {
          engineReminder.current.text = '';
          setEngineNotice('');
        }
      }, [data]);

      const selectedRoot = data?.selectedRoot ?? '';

      // A scope/root switch invalidates document keys from the previous store.
      React.useEffect(() => {
        setSearchHitKeys(null);
        setSearchHitQuery('');
      }, [scope?.kind, scope?.key, selectedRoot]);

      const localModelRows = (data?.localModels?.categories ?? [])
        .flatMap((category) => (category.models ?? []).map((model) => ({ ...model, category: category.name })));
      const llamaModelKind = (model) => String(model?.kind ?? '').toLowerCase();
      const llamaModels = localModelRows.filter((model) => {
        if (model.engine !== '' && model.engine !== 'llama.cpp') return false;
        if (['Embedding', 'Rerank', 'Chat'].includes(model.category)) return String(model.modelPath ?? '') !== '';
        return model.category === 'Loose' && String(model.modelPath ?? '').toLowerCase().endsWith('.gguf');
      });
      const engineModelOptions = (kind, current) => {
        const value = String(current ?? '').trim();
        const rows = llamaModels.filter((model) => llamaModelKind(model) === kind);
        const hasCurrent = value !== '' && rows.some((model) => model.id === value);
        return [
          h('option', { key: 'auto', value: '' }, t.enginePreferredAuto),
          ...rows.map((model) => h('option', { key: model.id, value: model.id },
            `${model.label}（${model.kind || t.localModelKindUnknown}）`)),
          // Keep a saved id visible when the model directory is not mounted right
          // now. Saving it again must not silently erase the preference.
          ...(value !== '' && !hasCurrent
            ? [h('option', { key: 'current', value }, `${value}（当前配置）`)]
            : []),
        ];
      };
      const llamaSelected = llamaModels.find((model) => model.id === llamaModelId) ?? null;
      React.useEffect(() => {
        if (llamaModelId === '' && llamaModels.length > 0) setLlamaModelId(llamaModels[0].id);
      }, [llamaModelId, localModelRows.length]);
      // Sync the editable fields only when the selected model's stored config
      // actually changes. Depending on `data.localModels` reset the form on every
      // /state reload, discarding edits that had not been saved yet.
      const llamaConfigKey = llamaSelected ? [
        llamaSelected.id,
        llamaSelected.kind ?? '',
        llamaSelected.configuredModelPath ?? '',
        llamaSelected.ctxSize,
        llamaSelected.port,
        llamaSelected.pooling ?? '',
        llamaSelected.startupTimeoutMs,
        llamaSelected.binary ?? '',
        Array.isArray(llamaSelected.extraArgs) ? llamaSelected.extraArgs.join('\n') : '',
      ].join('\u0000') : '';
      const llamaDraftKeys = [
        'llamaKind', 'llamaModelPath', 'llamaCtx', 'llamaPort', 'llamaPooling',
        'llamaTimeout', 'llamaBinary', 'llamaExtra',
      ];
      const llamaBaselineValues = JSON.parse(settingsDraftBaseline.current.snapshot);
      const llamaDraftDirty = llamaDraftKeys.some((key) => (
        JSON.stringify(settingsDraftValues[key]) !== JSON.stringify(llamaBaselineValues[key])
      ));
      const lastLlamaSyncRef = React.useRef({ key: '', model: '', tick: 0 });
      React.useEffect(() => {
        if (!llamaSelected) {
          lastLlamaSyncRef.current = { key: '', model: llamaModelId, tick: llamaDraftSyncTick };
          return;
        }
        const last = lastLlamaSyncRef.current;
        const keyChanged = last.key !== llamaConfigKey;
        const modelChanged = last.model !== llamaModelId;
        const forced = last.tick !== llamaDraftSyncTick;
        if (!keyChanged && !modelChanged && !forced) return;
        // A /state refresh that changes this model's stored config must not
        // overwrite unsaved llama.cpp edits. A confirmed discard bumps the
        // sync tick, and selecting another model is an explicit user switch.
        if (keyChanged && !modelChanged && !forced && last.key !== '' && llamaDraftDirty) return;
        lastLlamaSyncRef.current = { key: llamaConfigKey, model: llamaModelId, tick: llamaDraftSyncTick };
        const next = {
          llamaKind: llamaSelected.kind
            ? `${String(llamaSelected.kind)[0].toUpperCase()}${String(llamaSelected.kind).slice(1).toLowerCase()}`
            : '',
          llamaModelPath: llamaSelected.configuredModelPath ?? '',
          llamaCtx: llamaSelected.ctxSize > 0 ? llamaSelected.ctxSize : 2048,
          llamaPort: llamaSelected.port > 0 ? llamaSelected.port : 0,
          llamaPooling: llamaSelected.pooling ?? '',
          llamaTimeout: llamaSelected.startupTimeoutMs > 0 ? llamaSelected.startupTimeoutMs : 120000,
          llamaBinary: llamaSelected.binary ?? '',
          llamaExtra: Array.isArray(llamaSelected.extraArgs) ? llamaSelected.extraArgs.join('\n') : '',
        };
        setLlamaKind(next.llamaKind);
        setLlamaModelPath(next.llamaModelPath);
        setLlamaCtx(next.llamaCtx);
        setLlamaPort(next.llamaPort);
        setLlamaPooling(next.llamaPooling);
        setLlamaTimeout(next.llamaTimeout);
        setLlamaBinary(next.llamaBinary);
        setLlamaExtra(next.llamaExtra);
        markSettingsSaved(llamaDraftKeys, next);
      }, [llamaConfigKey, llamaModelId, llamaDraftSyncTick]);
      const roots = Array.isArray(data?.roots) ? data.roots : [];
      const gitignoreWarning = typeof data?.gitignore?.warning === 'string' ? data.gitignore.warning : '';
      const gitignoreState = data?.gitignore?.state ?? '';
      const gitignoreText = data?.gitignore === null || data?.gitignore === undefined
        ? t.gitignoreNotApplicable
        : ({
          ignored: t.gitignoreIgnored,
          'no-gitignore': t.gitignoreNoFile,
          'not-ignored': t.gitignoreNotIgnored,
          'already-created': t.gitignoreAlready,
          'custom-root': t.gitignoreCustom,
          'invalid-directory': t.gitignoreInvalid,
          error: t.gitignoreError,
        }[gitignoreState] ?? gitignoreState)
      const counts = data?.counts ?? {};
      const sessions = Array.isArray(data?.sessions) ? data.sessions : [];
      const showSession = data?.scope === 'all';

      const optionRows = React.useMemo(() => {
        const known = new Set();
        for (const row of sessions) {
          if (row.sessionId) known.add(row.sessionId);
        }
        const extras = [];
        for (const item of catalogRows) {
          if (known.has(item.sessionId)) continue;
          extras.push({
            key: '',
            sessionId: item.sessionId,
            label: '',
            title: item.title,
            name: item.title,
            public: true,
            current: false,
            updatedAt: item.updatedAt ? new Date(item.updatedAt).toISOString() : '',
            counts: { staging: 0, archive: 0, snapshots: 0, knowledge: 0, decisions: 0, contexts: 0 },
          });
        }
        return [...sessions, ...extras];
      }, [sessions, catalogRows]);

      // Scope is a two-level directory: memory folders live inside the
      // workspace that produced them, so the picker groups by workspace first
      // instead of listing every conversation in one flat blob.
      const workspaceGroups = React.useMemo(() => {
        const groups = new Map();
        for (const row of optionRows) {
          // Rows without a folder key cannot be selected as a scope target.
          if (!row.key) continue;
          const workspace = typeof row.workspace === 'string' ? row.workspace : '';
          if (!groups.has(workspace)) groups.set(workspace, []);
          groups.get(workspace).push(row);
        }
        return [...groups.entries()]
          .map(([workspace, rows]) => ({
            workspace,
            short: workspace === ''
              ? t.scopeNoWorkspace
              : (workspace.split(/[\\/]/).filter(Boolean).pop() || workspace),
            rows,
          }))
          .sort((left, right) => {
            if (left.workspace === right.workspace) return 0;
            if (left.workspace === '') return 1;
            if (right.workspace === '') return -1;
            return left.workspace.localeCompare(right.workspace);
          });
      }, [optionRows, t]);

      const titleOf = (row) => titles[row?.sessionId] ?? '';
      const conversationName = (row) => {
        if (!row) return '';
        // An explicit panel name wins, then the live DSH title, then the title
        // snapshotted by the Host, then a short id.
        const name = row.label || titleOf(row) || row.title || '';
        if (name !== '') return name;
        const id = String(row.sessionId || row.key || '');
        if (id === '') return '';
        // Keys and ids share a long prefix; the tail is what distinguishes
        // conversations in the picker.
        return id.length > 12 ? id.slice(-8) : id.slice(0, 8);
      };
      const selectedSession = data?.selectedSession ?? null;
      const namePlaceholder = selectedSession
        ? (titleOf(selectedSession) || selectedSession.title || t.conversationNamePlaceholder)
        : t.conversationNamePlaceholder;
      const scopeHint = scope?.kind === 'all'
        ? t.scopeHintAll
        : scope?.kind === 'shared'
          ? t.scopeHintShared
          : (data?.sessionUnknown ? t.scopeHintUnknown : t.scopeHintSession);
      const hasNothingHere = ['staging', 'archive', 'snapshots', 'knowledge', 'decisions', 'contexts']
        .every((key) => (counts[key] ?? 0) === 0);
      // Mode-specific readiness: embedding-only needs one model, hybrid needs
      // both, local needs none. Auto may be satisfied by live local engines.
      const formKnowledgeMode = formRetrievalOverrides.knowledge || formRetrievalMode;
      const hasLocalEmbed = Boolean(data?.localModelRouting?.embedding);
      const hasLocalRerank = Boolean(data?.localModelRouting?.rerank);
      const ragFormReady = formKnowledgeMode === 'local'
        ? true
        : formKnowledgeMode === 'embedding'
          ? formEmbedModel.trim() !== '' || hasLocalEmbed
          : formKnowledgeMode === 'hybrid'
            ? (formEmbedModel.trim() !== '' || hasLocalEmbed) && (formRerankModel.trim() !== '' || hasLocalRerank)
            : (formEmbedModel.trim() !== '' || hasLocalEmbed) && data?.ragModelsReady === true;
      const sharedNote = scope?.kind === 'session' && hasNothingHere && data?.shared?.hasData
        ? `${t.scopeShared}：过程记录 ${data.shared.counts?.staging ?? 0} 条，知识库 ${data.shared.counts?.knowledge ?? 0} 篇。`
        : '';
      const scopeIsSession = scope == null || scope.kind === 'session';
      const currentKey = scope?.kind === 'session' ? (scope.key ?? null) : null;
      const activeRow = (currentKey !== null
        ? optionRows.find((row) => row.key === currentKey)
        : optionRows.find((row) => row.current))
        ?? null;
      const activeWorkspace = typeof activeRow?.workspace === 'string' ? activeRow.workspace : '';
      const conversationRows = workspaceGroups.find((group) => group.workspace === activeWorkspace)?.rows ?? [];
      const pickConversation = (row) => {
        if (!row || !row.key) return;
        const next = { kind: 'session', key: row.key };
        applyScope(next);
        load(selectedRoot, next);
      };
      // 'auto' keeps the Host-decided current conversation; 'pick' jumps into
      // the workspace/conversation selects below.
      const scopeValue = scope == null
        ? 'auto'
        : scope.kind === 'all' ? 'all'
          : scope.kind === 'shared' ? 'shared'
            : (scope.key ? 'pick' : 'auto');

      const copyPath = async () => {
        if (selectedRoot === '') return;
        try {
          await navigator.clipboard.writeText(selectedRoot);
          setNotice({ kind: 'ok', text: t.copied });
        } catch {
          setNotice({ kind: 'err', text: t.copyFailed });
        }
      };

      const reveal = async () => {
        if (selectedRoot === '') return;
        setBusy(true);
        try {
          await callApi('/reveal', { method: 'POST', body: { root: selectedRoot } });
          setNotice({ kind: 'ok', text: t.revealed });
        } catch (revealError) {
          setNotice({ kind: 'err', text: String(revealError?.message ?? revealError) });
        } finally {
          setBusy(false);
        }
      };









      const toggleExportType = (type) => {
        setExportTypes((current) => (current.includes(type)
          ? current.filter((item) => item !== type)
          : [...current, type]));
      };
      const snapshotHref = () => {
        const params = new URLSearchParams();
        if (selectedRoot) params.set('root', selectedRoot);
        params.set('scope', scope?.kind === 'shared' ? 'shared' : scope?.kind === 'all' ? 'all' : 'session');
        const session = data?.selectedSession?.session_id
          || (scope?.kind === 'session' ? scope?.key : '')
          || currentPanelSessionId()
          || '';
        if (scope?.kind !== 'all' && session) params.set('session', session);
        if (currentPanelSessionId() !== '') params.set('identity', currentPanelSessionId());
        return `${apiBase()}/ai-for-memory/api/memory/export?${params.toString()}`;
      };
      const exportSelected = () => {
        if (data?.capabilityExport !== true) {
          setNotice({ kind: 'err', text: t.exportDisabled });
          return;
        }
        if (exportTypes.length === 0) {
          setNotice({ kind: 'err', text: t.exportPick });
          return;
        }
        if (scope?.kind === 'all' && exportTypes.some((type) => type !== 'knowledge')) {
          setNotice({ kind: 'err', text: t.exportAllKnowledgeOnly });
          return;
        }
        const params = new URLSearchParams();
        if (selectedRoot) params.set('root', selectedRoot);
        params.set('scope', scope?.kind === 'shared' ? 'shared' : scope?.kind === 'all' ? 'all' : 'session');
        const session = data?.selectedSession?.session_id
          || (scope?.kind === 'session' ? scope?.key : '')
          || currentPanelSessionId()
          || '';
        if (scope?.kind !== 'all' && session) params.set('session', session);
        if (currentPanelSessionId() !== '') params.set('identity', currentPanelSessionId());
        params.set('format', exportFormat);
        const base = apiBase();
        exportTypes.forEach((type, index) => {
          setTimeout(() => {
            const anchor = document.createElement('a');
            anchor.href = `${base}/ai-for-memory/api/knowledge/export?${params.toString()}&type=${type}`;
            anchor.rel = 'noopener';
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
          }, index * 250);
        });
        setNotice({ kind: 'ok', text: t.exportStarted.replace('{n}', String(exportTypes.length)) });
      };
      const saveConversation = async () => {
        if (!selectedSession) return;
        setSessionSaving(true);
        setNotice(null);
        try {
          await callApi('/session', {
            method: 'POST',
            body: {
              root: selectedRoot,
              session: selectedSession.key,
              label: formName.trim(),
              public: formPublic,
              viewers: formPublic ? [] : formViewers,
            },
          });
          setNotice({ kind: 'ok', text: t.conversationSaved });
          markSettingsSaved(['formName', 'formPublic', 'formViewers']);
          await load(selectedRoot);
        } catch (saveError) {
          setNotice({ kind: 'err', text: `${t.conversationSaveFailed}: ${String(saveError?.message ?? saveError)}` });
        } finally {
          setSessionSaving(false);
        }
      };

      /** User confirmation for a model-authored claim: clear the yellow badge without changing its text/id. */
      const verifyKnowledgeDoc = async (doc) => {
        setVerifyingId(doc.doc_id);
        setNotice(null);
        const docScope = doc.session_scope === 'shared' ? 'shared' : 'session';
        const docSession = doc.session_key
          || (docScope === 'session' ? (currentPanelSessionId() || scope?.key || '') : '');
        try {
          await callApi('/knowledge/verify', {
            method: 'POST',
            body: {
              root: selectedRoot,
              scope: docScope,
              session: docSession,
              doc_id: doc.doc_id,
            },
          });
          setNotice({ kind: 'ok', text: t.verified });
          await load(selectedRoot);
        } catch (verifyError) {
          setNotice({ kind: 'err', text: `${t.verifyFailed}: ${String(verifyError?.message ?? verifyError)}` });
        } finally {
          setVerifyingId('');
        }
      };

      /** Correct a model claim and confirm the corrected sentence in one step. */
      const editKnowledgeDoc = async (doc) => {
        const text = knowledgeDraft.trim();
        if (text === '') return;
        setVerifyingId(doc.doc_id);
        setNotice(null);
        const docScope = doc.session_scope === 'shared' ? 'shared' : 'session';
        const docSession = doc.session_key
          || (docScope === 'session' ? (currentPanelSessionId() || scope?.key || '') : '');
        try {
          await callApi('/knowledge/edit', {
            method: 'POST',
            body: {
              root: selectedRoot,
              scope: docScope,
              session: docSession,
              doc_id: doc.doc_id,
              text,
            },
          });
          setNotice({ kind: 'ok', text: t.knowledgeEdited });
          setKnowledgeEditingId('');
          setKnowledgeDraft('');
          await load(selectedRoot);
        } catch (editError) {
          setNotice({ kind: 'err', text: `${t.knowledgeEditFailed}: ${String(editError?.message ?? editError)}` });
        } finally {
          setVerifyingId('');
        }
      };

      const verifySelectedKnowledge = async () => {
        const chosen = (data?.knowledge ?? []).filter((doc) => selectedKnowledge.has(knowledgeSelectionKey(doc)));
        if (chosen.length === 0) return;
        setKnowledgeBusy('verify');
        setNotice(null);
        try {
          const groups = new Map();
          for (const doc of chosen) {
            const scopeKind = doc.session_scope === 'shared' ? 'shared' : 'session';
            const session = doc.session_key
              || (scopeKind === 'session' ? (currentPanelSessionId() || scope?.key || '') : '');
            const key = `${scopeKind}:${session}`;
            if (!groups.has(key)) groups.set(key, { scope: scopeKind, session, ids: [] });
            groups.get(key).ids.push(doc.doc_id);
          }
          let verified = 0;
          for (const group of groups.values()) {
            const result = await callApi('/knowledge/verify/batch', {
              method: 'POST',
              body: { root: selectedRoot, scope: group.scope, session: group.session, doc_ids: group.ids },
            });
            verified += Number(result?.verified ?? 0);
          }
          setNotice({ kind: 'ok', text: `${t.verified} ${verified}/${chosen.length}` });
          setSelectedKnowledge(new Set());
          await load(selectedRoot);
        } catch (batchError) {
          setNotice({ kind: 'err', text: `${t.verifyFailed}: ${String(batchError?.message ?? batchError)}` });
        } finally {
          setKnowledgeBusy('');
        }
      };

      const unverifyKnowledgeDoc = async (doc) => {
        setVerifyingId(doc.doc_id);
        setNotice(null);
        try {
          await callApi('/knowledge/unverify', {
            method: 'POST',
            body: {
              root: selectedRoot,
              scope: doc.session_scope === 'shared' ? 'shared' : 'session',
              session: doc.session_key || panelSession,
              doc_id: doc.doc_id,
            },
          });
          setNotice({ kind: 'ok', text: t.verifyUndone });
          await load(selectedRoot);
        } catch (undoError) {
          setNotice({ kind: 'err', text: `${t.verifyUndoFailed}: ${String(undoError?.message ?? undoError)}` });
        } finally {
          setVerifyingId('');
        }
      };

      // The panel scope is the target. The tab's own session is only a
      // fallback when the user did not pick a conversation in the selector.
      const panelSession = data?.selectedSession?.session_id
        || (scope?.kind === 'session' ? scope?.key : '')
        || currentPanelSessionId()
        || '';
      const panelScope = scope?.kind === 'shared'
        ? 'shared'
        : scope?.kind === 'all' ? 'all' : 'session';
      const relationStoreScope = panelScope === 'shared' ? 'shared' : 'session';
      const relationBody = (extra = {}) => ({
        root: selectedRoot,
        scope: relationStoreScope,
        session: panelSession,
        ...extra,
      });
      const relationRowBody = (row, extra = {}) => ({
        root: selectedRoot,
        scope: row?.session_scope === 'shared' ? 'shared' : 'session',
        session: row?.session_scope === 'shared' ? '' : (row?.session_key || panelSession),
        ...extra,
      });
      const discoverKnowledgeRelations = async () => {
        setRelationBusy('discover');
        setNotice(null);
        try {
          const result = await callApi('/knowledge/relations/discover', {
            method: 'POST',
            body: relationBody({ limit: 20, method: relationMethod }),
          });
          const candidates = Array.isArray(result?.candidates) ? result.candidates : [];
          setRelationCandidates(candidates);
          setNotice({
            kind: 'ok',
            text: candidates.length > 0
              ? `${t.relationFound}${result?.note ? `：${result.note}` : ''}`
              : t.relationNoCandidates,
          });
        } catch (relationError) {
          setNotice({ kind: 'err', text: `${t.relationRunFailed}: ${String(relationError?.message ?? relationError)}` });
        } finally {
          setRelationBusy('');
        }
      };
      const acceptRelationCandidate = async (candidate) => {
        setRelationBusy('accept');
        setNotice(null);
        try {
          await callApi('/knowledge/relations', {
            method: 'POST',
            body: relationBody({
              from: candidate.from,
              to: candidate.to,
              relation: candidate.type,
              weight: candidate.weight,
              evidence: candidate.evidence,
              source: 'auto',
              verified: true,
            }),
          });
          setRelationCandidates((prev) => prev.filter((row) => !(row.from === candidate.from && row.to === candidate.to && row.type === candidate.type)));
          setNotice({ kind: 'ok', text: t.relationAdded });
          await load(selectedRoot);
        } catch (relationError) {
          setNotice({ kind: 'err', text: `${t.relationRunFailed}: ${String(relationError?.message ?? relationError)}` });
        } finally {
          setRelationBusy('');
        }
      };
      const verifyRelationRow = async (row) => {
        const relationId = row?.relation_id || row?.id;
        if (!relationId) return;
        setRelationBusy(`verify:${relationId}`);
        setNotice(null);
        try {
          await callApi('/knowledge/relations/verify', {
            method: 'POST',
            body: relationRowBody(row, { relation_id: relationId, verified: row.verified !== true }),
          });
          setNotice({ kind: 'ok', text: row.verified === true ? t.relationUnverified : t.relationVerified });
          await load(selectedRoot);
        } catch (relationError) {
          setNotice({ kind: 'err', text: `${t.relationVerifyFailed}: ${String(relationError?.message ?? relationError)}` });
        } finally {
          setRelationBusy('');
        }
      };
      const forgetRelationRow = async (row) => {
        const relationId = row?.relation_id || row?.id;
        if (!relationId) return;
        if (!(await requestPanelConfirm(t.relationDeleteConfirm))) return;
        setRelationBusy(`forget:${relationId}`);
        setNotice(null);
        try {
          await callApi('/knowledge/relations/forget', {
            method: 'POST',
            body: relationRowBody(row, { relation_id: relationId }),
          });
          setNotice({ kind: 'ok', text: t.relationForgetDone });
          await load(selectedRoot);
        } catch (relationError) {
          setNotice({ kind: 'err', text: `${t.relationRunFailed}: ${String(relationError?.message ?? relationError)}` });
        } finally {
          setRelationBusy('');
        }
      };
      const forgetConceptRow = async (concept) => {
        const conceptId = concept?.id;
        if (!conceptId) return;
        if (!(await requestPanelConfirm(t.conceptDeleteConfirm))) return;
        setRelationBusy(`concept:${conceptId}`);
        setNotice(null);
        try {
          await callApi('/knowledge/concepts/delete', {
            method: 'POST',
            body: relationBody({ concept_id: conceptId }),
          });
          setNotice({ kind: 'ok', text: t.conceptDeleted });
          await load(selectedRoot);
        } catch (relationError) {
          setNotice({ kind: 'err', text: `${t.relationRunFailed}: ${String(relationError?.message ?? relationError)}` });
        } finally {
          setRelationBusy('');
        }
      };
      const addManualRelation = async () => {
        if (relationFrom.trim() === '' || relationTo.trim() === '') {
          setNotice({ kind: 'err', text: t.relationEndpointsRequired });
          return;
        }
        setRelationBusy('add');
        setNotice(null);
        const weight = Number(relationWeight);
        try {
          await callApi('/knowledge/relations', {
            method: 'POST',
            body: relationBody({
              from: relationFrom.trim(),
              to: relationTo.trim(),
              relation: relationType,
              weight: Number.isFinite(weight) ? weight : 0.5,
              evidence: relationEvidence.split(/[\n;；]+/).map((item) => item.trim()).filter(Boolean),
              source: 'manual',
              // A person typing the edge in the panel is the confirmation;
              // model/MCP/auto-candidate writes stay unverified until review.
              verified: true,
            }),
          });
          setRelationFrom('');
          setRelationTo('');
          setRelationEvidence('');
          setNotice({ kind: 'ok', text: t.relationAdded });
          await load(selectedRoot);
        } catch (relationError) {
          setNotice({ kind: 'err', text: `${t.relationRunFailed}: ${String(relationError?.message ?? relationError)}` });
        } finally {
          setRelationBusy('');
        }
      };
      const runRelatedQuery = async () => {
        const value = relatedInput.trim();
        if (value === '') return;
        setRelationBusy('related');
        setNotice(null);
        const body = relationBody({ depth: 3, limit: 10, include_auto: true });
        if (value.startsWith('concept:')) body.concept = value.slice('concept:'.length).trim();
        else if (value.startsWith('doc:')) body.doc_id = value.slice('doc:'.length).trim();
        else body.doc_id = value;
        try {
          const result = await callApi('/knowledge/related', { method: 'POST', body });
          setRelatedRows(Array.isArray(result?.hits) ? result.hits : []);
        } catch (relatedError) {
          setNotice({ kind: 'err', text: `${t.relatedFailed}: ${String(relatedError?.message ?? relatedError)}` });
        } finally {
          setRelationBusy('');
        }
      };
      const relationUi = {
        busy: relationBusy,
        method: relationMethod,
        setMethod: setRelationMethod,
        candidates: relationCandidates,
        related: relatedRows,
        relatedInput,
        setRelatedInput,
        from: relationFrom,
        to: relationTo,
        type: relationType,
        weight: relationWeight,
        evidence: relationEvidence,
        setFrom: setRelationFrom,
        setTo: setRelationTo,
        setType: setRelationType,
        setWeight: setRelationWeight,
        setEvidence: setRelationEvidence,
        discover: discoverKnowledgeRelations,
        acceptCandidate: acceptRelationCandidate,
        ignoreCandidate: (candidate) => setRelationCandidates((prev) => prev.filter((row) => !(row.from === candidate.from && row.to === candidate.to && row.type === candidate.type))),
        verify: verifyRelationRow,
        forget: forgetRelationRow,
        forgetConcept: forgetConceptRow,
        add: addManualRelation,
        runRelated: runRelatedQuery,
        concepts: Array.isArray(data?.knowledgeConcepts) ? data.knowledgeConcepts : [],
        relations: Array.isArray(data?.knowledgeRelations) ? data.knowledgeRelations : [],
      };
      const showTool = (title, text) => {
        setToolTitle(title);
        setToolText(String(text ?? ''));
      };
      const closeTool = () => {
        setToolTitle('');
        setToolText('');
      };




















      const {
        query,
        searchHitKeys,
        searchHitQuery,
        sqlQuery,
        deleteArmed,
        contextClearArmed,
        contextPruneArmed,
        pendingBusy,
        memoryAction,
        memoryText,
        memoryName,
        askText,
        askDocs,
        askBusy,
        askResult,
        runSearch,
        runContextAction,
        restoreContextRow,
        restoreSnapshotRow,
        resolvePendingUpdate,
        forgetKnowledgeDoc,
        runMemoryAction,
        runAskAction,
        setQuery,
        setSearchHitKeys,
        setSearchHitQuery,
        setSqlQuery,
        setMemoryAction,
        setMemoryText,
        setMemoryName,
        setAskText,
        setAskDocs,
      } = useMemoryActions({
        selectedRoot,
        panelSession,
        panelScope,
        showTool,
        load,
        setNotice,
        setToolBusy,
      });

      const {
        saveConfig,
        saveLocalPaths,
        testExternal,
        rotateMcpToken,
        saveNetwork,
        runNetwork,
        toggleNetworkPath,
        saveLocalKind,
        saveLocalCtx,
        stopLocalEngine,
        runRetentionCleanup,
        buildRag,
        saveLlamaConfig,
        startLlamaModel,
        stopLlamaModel,
        applyLocalModel,
        selectCloudModel,
        saveCloudLimit,
        saveCloudProvider,
        testCloudProvider,
        removeCloudProvider,
      } = useSettingsActions({
        data,
        formState,
        load,
        markSettingsSaved,
        localCtxDrafts,
        scope,
        selectedRoot,
        setExternalProbing,
        setExternalStatus,
        setLocalCtxDrafts,
        setLocalModelBusy,
        setLocalPathsBusy,
        setNetworkBusy,
        setNetworkStatus,
        setNotice,
        setRagBusy,
        setRagIndex,
        setRetentionBusy,
        setSaving,
        showTool,
        cloudDraft,
        llamaBinary,
        llamaCtx,
        llamaExtra,
        llamaKind,
        llamaModelKind,
        llamaModelPath,
        llamaPooling,
        llamaPort,
        llamaSelected,
        llamaTimeout,
        settingsSection,
        setCloudBusy,
        setCloudCurrent,
        setCloudDraft,
        setCloudModels,
        setCloudNotice,
        setCloudProviders,
      });
      const tabs = [
        { id: 'staging', label: t.tabStaging, count: counts.staging },
        { id: 'archive', label: t.tabArchive, count: counts.archive },
        { id: 'snapshots', label: t.tabSnapshots, count: counts.snapshots },
        { id: 'knowledge', label: t.tabKnowledge, count: counts.knowledge },
        { id: 'decisions', label: t.tabDecisions, count: counts.decisions },
        { id: 'contexts', label: t.tabContexts, count: counts.contexts },
        { id: 'user', label: t.tabUser, count: counts.user },
      ];

      const settingsSections = [
        { id: 'general', label: t.settingsGeneral },
        { id: 'tools', label: t.settingsTools },
        { id: 'conversation', label: t.settingsConversation },
        { id: 'retrieval', label: t.settingsRetrieval },
        { id: 'injection', label: t.settingsInjection },
        { id: 'skills', label: t.settingsSkills },
        { id: 'models', label: t.settingsModels },
        { id: 'llama', label: t.settingsLlama },
        { id: 'api', label: t.settingsApi },
        { id: 'mcp', label: t.settingsMcp },
        { id: 'externalApi', label: t.settingsExternalApi },
        { id: 'network', label: t.settingsNetwork },
        { id: 'advanced', label: t.settingsAdvanced },
        { id: 'capabilities', label: t.settingsCapabilities },
      ];
      // Sub-navigation grouped by intent instead of storage order, so "where do
      // I change the model path" is a category, not a hunt through seven pills.
      const settingsGroups = [
        { title: t.settingsGroupBasic, items: ['general', 'tools', 'conversation'] },
        { title: t.settingsGroupRetrieval, items: ['retrieval', 'injection', 'skills'] },
        { title: t.settingsGroupModels, items: ['models', 'llama', 'api'] },
        { title: t.settingsGroupData, items: ['mcp', 'externalApi', 'network'] },
        { title: t.settingsGroupAdvanced, items: ['advanced', 'capabilities'] },
      ];
      const activeLayer = tabs.find((item) => item.id === tab) ?? tabs[0];
      const isOverview = view === 'overview';
      const isSettings = view === 'settings';
      const isDiagnostics = view === 'diagnostics';
      const activeSettingsSection = settingsSections.find((row) => row.id === settingsSection);

















      React.useEffect(() => {
        if (!isSettings || settingsSection !== 'network' || selectedRoot === '') return undefined;
        let cancelled = false;
        void callApi(`/network/status?root=${encodeURIComponent(selectedRoot)}`)
          .then((payload) => {
            if (!cancelled) setNetworkStatus(payload?.status ?? null);
          })
          .catch(() => {});
        return () => { cancelled = true; };
      }, [isSettings, settingsSection, selectedRoot]);
      const goOverview = () => setView('overview');
      const goLayer = (id) => {
        setTab(id);
        setView('layer');
        setOpenRows(new Set());
        setListLimit(8);
      };
      const goSettings = (section) => {
        setSettingsSection(section || settingsSection);
        setView('settings');
      };
      const goDiagnostics = () => {
        setView('diagnostics');
      };
      const searchFromOverview = () => {
        const next = overviewQuery.trim();
        if (next !== '') setQuery(next);
        goLayer('knowledge');
        if (next !== '') void runSearch(next);
      };
      const navIcon = (id) => {
        const glyphs = {
          overview: '▦', staging: '≡', archive: '▤', snapshots: '◫',
          knowledge: '◇', decisions: '⌘', contexts: '▧', user: '◉', settings: '⚙', diagnostics: '▣',
        };
        return h('span', {
          key: 'icon',
          'aria-hidden': true,
          style: { width: '16px', textAlign: 'center', color: 'inherit', opacity: 0.9, fontSize: '13px' },
        }, glyphs[id] ?? '•');
      };
      const navItem = (item, active, onClick) => h('button', {
        key: item.id,
        type: 'button',
        'aria-current': active ? 'page' : undefined,
        className: active ? 'aim-nav-item aim-nav-item-on' : 'aim-nav-item',
        style: {
          ...styles.navItem,
          borderColor: active ? 'rgba(77,107,254,.55)' : 'transparent',
          ...(active ? styles.navItemOn : {}),
        },
        onClick: (event) => {
          event.currentTarget.blur();
          onClick();
        },
      },
      navIcon(item.id),
      h('span', null, item.label),
      item.count === undefined ? null : h('span', { style: styles.navBadge }, String(item.count ?? 0)));

      const knowledgeRows = data?.knowledge ?? [];
      const knowledgeConflicts = Array.isArray(data?.knowledgeConflicts) ? data.knowledgeConflicts : [];
      const knowledgeConflictOpen = Number(data?.knowledgeConflictOpen ?? 0);
      const knowledgeCategories = [...new Set(knowledgeRows.map((doc) => String(doc.category ?? '')).filter(Boolean))].sort();
      const knowledgeSources = [...new Set(knowledgeRows.flatMap((doc) => [
        String(doc.source ?? 'unknown'),
        String(doc.provenance ?? ''),
      ]).filter(Boolean))].sort();
      const useStructuredHits = query.trim() !== '' && searchHitQuery === query.trim() && searchHitKeys !== null;
      const structuredHitSet = new Set(useStructuredHits ? searchHitKeys : []);
      const knowledge = knowledgeRows
        .filter((doc) => {
          if (knowledgeCategory !== 'all' && String(doc.category ?? '') !== knowledgeCategory) return false;
          if (knowledgeSource !== 'all' && String(doc.source ?? 'unknown') !== knowledgeSource
            && String(doc.provenance ?? '') !== knowledgeSource) return false;
          if (knowledgeStatus === 'verified' && doc.verified !== true) return false;
          if (knowledgeStatus === 'unverified' && doc.verified === true) return false;
          if (query.trim() === '') return true;
          if (useStructuredHits) {
            return structuredHitSet.has(`${String(doc.session_key ?? '')}:${String(doc.doc_id)}`);
          }
          const needle = query.trim().toLowerCase();
          return String(doc.doc_id).toLowerCase().includes(needle)
            || String(doc.category ?? '').toLowerCase().includes(needle)
            || String(doc.source ?? '').toLowerCase().includes(needle)
            || (Array.isArray(doc.tags) ? doc.tags.join(' ') : '').toLowerCase().includes(needle)
            || String(doc.url ?? '').toLowerCase().includes(needle)
            || String(doc.text ?? '').toLowerCase().includes(needle);
        })
        .sort((left, right) => {
          if (knowledgeSort === 'confidence') return Number(right.confidence ?? 0) - Number(left.confidence ?? 0);
          if (knowledgeSort === 'hits') return Number(right.hits ?? 0) - Number(left.hits ?? 0);
          if (knowledgeSort === 'weight') return Number(right.weight ?? 0) - Number(left.weight ?? 0);
          return String(right.updated_at ?? '').localeCompare(String(left.updated_at ?? ''));
        });
      const keyOf = (sessionKey, id) => `${sessionKey ?? ''}:${id}`;
      const rowOpen = (key) => openRows.has(key);
      const toggleRow = (key) => setOpenRows((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
      const openAll = (keys) => setOpenRows(new Set(keys));
      const collapseAll = () => setOpenRows(new Set());
      const moreRow = (key, total) => h('button', {
        key,
        type: 'button',
        className: 'aim-btn',
        style: styles.button,
        onClick: () => setListLimit((value) => value + 8),
      }, `${t.showMore}（${Math.min(listLimit, total)}/${total}）`);
      // `/state` caps some layers before the client's listLimit is reached. Tell
      // the user instead of letting a capped feed look like the whole history.
      const cappedNote = (shown, total) => (total > shown
        ? h('p', { style: { ...styles.hint, margin: '0 0 6px' } },
          `${t.loadedOf}: ${shown}/${total}｜${t.cappedNotice.replace('{n}', String(shown))}`)
        : null);

      // Every row key of the current tab, for "expand all".
      const tabKeys = tab === 'staging'
        ? (data?.staging ?? []).map((row) => keyOf(row.session_key, row.dedup_id))
        : tab === 'archive'
          ? (data?.archive ?? []).flatMap((group) => group.entries.map((row) => keyOf(row.session_key, row.dedup_id)))
          : tab === 'snapshots'
            ? (data?.snapshots ?? []).map((row) => keyOf(row.session_key, row.snapshot_id))
            : tab === 'knowledge'
              ? knowledge.map((doc) => keyOf(doc.session_key, doc.doc_id))
              : tab === 'decisions'
                ? (data?.decisions ?? []).map((row) => keyOf(row.session_key, row.decision_id))
                : (data?.contexts ?? []).map((row) => keyOf(row.session_key, row.context_id));

      const {
        diagnostics,
        diagnosticsBusy,
        securityCheck,
        selectedConversations,
        bulkBusy,
        sessionLogScan,
        sessionLogBusy,
        sessionLogPreview,
        sessionLogResult,
        snapshotCompare,
        refreshDiagnostics,
        openRecord,
        bulkConversations,
        loadSessionLogs,
        sessionLogRow,
              setSnapshotCompare,
        setSelectedConversations,
} = useDiagnosticsState({
        view,
        selectedRoot,
        setNotice,
        setError,
      });

      const {
        skillCatalog,
        userLayer,
        userLayerBusy,
        userLayerView,
        setUserLayerView,
        hitRateDetail,
        hitRateBusy,
        skillBusy,
        skillNotice,
        skillImportSource,
        skillImportName,
        skillRootInput,
        skillRead,
        loadSkills,
        loadHitRate,
        actOnUserLayer,
        importSkillFromPanel,
        readSkillFromPanel,
        removeSkillFromPanel,
        toggleSkillFromPanel,
        mountSkillRoot,
        unmountSkillRoot,
        setHitRateBusy,
        setHitRateDetail,
        setSkillImportName,
        setSkillImportSource,
        setSkillRootInput,
      } = useSkillLibrary({
        view,
        tab,
        scope,
        panelSession,
        selectedRoot,
        settingsSection,
        setNotice,
      });

      const content = h(LayersView, {
        actOnUserLayer,
        cappedNote,
        conversationName,
        conversationRows,
        contextClearArmed,
        contextPruneArmed,
        counts,
        data,
        deleteArmed,
        editKnowledgeDoc,
        exportFormat,
        exportOpen,
        exportSelected,
        exportTypes,
        forgetKnowledgeDoc,
        keyOf,
        knowledge,
        knowledgeBusy,
        knowledgeCategories,
        knowledgeCategory,
        knowledgeConflictOpen,
        knowledgeConflicts,
        knowledgeDraft,
        knowledgeEditingId,
        knowledgeRows,
        knowledgeSelectionKey,
        knowledgeSort,
        knowledgeSource,
        knowledgeSources,
        knowledgeStatus,
        listLimit,
        memoryAction,
        memoryName,
        memoryText,
        moreRow,
        panelSession,
        pendingBusy,
        query,
        relationUi,
        resolvePendingUpdate,
        restoreContextRow,
        restoreSnapshotRow,
        rowOpen,
        runContextAction,
        runMemoryAction,
        runSearch,
        scope,
        selectedKnowledge,
        selectedRoot,
        setExportFormat,
        setExportOpen,
        setKnowledgeCategory,
        setKnowledgeDraft,
        setKnowledgeEditingId,
        setKnowledgeSort,
        setKnowledgeSource,
        setKnowledgeStatus,
        setMemoryAction,
        setMemoryName,
        setMemoryText,
        setNotice,
        setQuery,
        setSelectedKnowledge,
        setSnapshotCompare,
        setSqlQuery,
        showSession,
        snapshotCompare,
        snapshotHref,
        sqlQuery,
        tab,
        toggleExportType,
        toggleRow,
        toolBusy,
        unverifyKnowledgeDoc,
        userLayer,
        userLayerBusy,
        userLayerView,
        setUserLayerView,
        verifyKnowledgeDoc,
        verifySelectedKnowledge,
        verifyingId,
      });



      const sessionLogCard = (compact) => renderSessionLogCard({
        compact,
        sessionLogScan,
        sessionLogBusy,
        loadSessionLogs,
        goDiagnostics,
        sessionLogResult,
        sessionLogPreview,
        sessionLogRow,
      });
      const recentStaging = (data?.staging ?? []).slice(0, 5);
      const mcpUrl = `${typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:PORT'}`
        + `${data?.mcpPath ?? '/ai-for-memory/mcp'}`;
      const llamaColumnCard = (kind, title, hint = '') => {
        const models = llamaModels.filter((model) => llamaModelKind(model) === kind);
        return h('section', { key: kind, style: styles.card },
          h('h3', { style: styles.cardTitle }, title),
          hint === '' ? null : h('p', { style: styles.hint }, hint),
          models.length === 0
            ? h('p', { style: styles.hint }, t.llamaNoModels)
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '7px' } },
              models.map((model) => {
                const engine = (data?.localEngines ?? []).find((row) => row.id === model.id);
                const running = engine?.ready === true;
                return h('div', {
                  key: model.id,
                  style: { borderTop: `1px solid ${colors.border}`, paddingTop: '6px' },
                },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                  h('span', { style: { fontSize: '12.5px', fontWeight: 600 } }, model.label),
                  h('span', { style: { ...styles.hint, marginLeft: 'auto' } },
                    running ? `${t.llamaRunning}：${engine.baseUrl}${engine.buildInfo ? ` · ${engine.buildInfo}` : ''}` : t.llamaNotRunning)),
                h('div', { style: { display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap', marginTop: '4px' } },
                  h('span', { style: styles.hint }, t.localModelCtx),
                  h('input', {
                    style: { ...styles.input, width: '76px', padding: '2px 5px', fontSize: '11.5px' },
                    type: 'number',
                    min: 256,
                    max: 131072,
                    step: 256,
                    value: localCtxDrafts[model.id] ?? (model.ctxSize > 0 ? model.ctxSize : 2048),
                    onChange: (event) => setLocalCtxDrafts((prev) => ({ ...prev, [model.id]: event.target.value })),
                  }),
                  h('button', {
                    type: 'button', className: 'aim-btn', style: { ...styles.button, padding: '1px 7px', fontSize: '11px' },
                    disabled: localModelBusy === model.id,
                    onClick: () => saveLocalCtx(model),
                  }, t.localModelCtxSave),
                  model.runnable && !running
                    ? h('button', {
                      type: 'button', className: 'aim-btn', style: styles.primary,
                      disabled: localModelBusy === model.id,
                      onClick: () => startLlamaModel(model),
                    }, localModelBusy === model.id ? t.localModelStarting : t.localModelStart)
                    : null,
                  running
                    ? h('button', {
                      type: 'button', className: 'aim-btn', style: styles.button,
                      disabled: localModelBusy === model.id,
                      onClick: () => stopLlamaModel(model),
                    }, t.localModelStop)
                    : null));
              })));
      };
      const llamaColumns = h('div', {
        className: 'aim-overview-grid',
        style: { ...styles.overviewGrid, marginBottom: '10px' },
      },
      llamaColumnCard('embedding', t.llamaEmbeddingColumn),
      llamaColumnCard('rerank', t.llamaRerankColumn),
      // Listed for discovery; the hint explains why a present chat GGUF stays
      // stopped unless the user names it as the default chat model.
      llamaColumnCard('chat', t.llamaChatColumn, t.llamaChatHint));

      const layerTiles = [
        { id: 'staging', label: t.tabStaging, value: counts.staging },
        { id: 'archive', label: t.tabArchive, value: counts.archive },
        { id: 'snapshots', label: t.tabSnapshots, value: counts.snapshots },
        { id: 'knowledge', label: t.tabKnowledge, value: counts.knowledge },
        { id: 'decisions', label: t.tabDecisions, value: counts.decisions },
        { id: 'contexts', label: t.tabContexts, value: counts.contexts },
        { id: 'user', label: t.tabUser, value: counts.user },
      ];
      const firstRun = layerTiles.every((item) => Number(item.value ?? 0) === 0);
      const statusPills = [
        `${t.overviewBackend}: ${data?.knowledgeBackend === 'sqlite' ? 'SQLite' : 'JSON'}`,
        `${t.overviewRag}: ${formKnowledgeMode !== 'local' ? (ragIndex?.built ? `${ragIndex.docs} 篇` : t.overviewOn) : t.overviewOff}`,
        `${t.overviewGitignore}: ${gitignoreText}`,
        `${t.overviewLimits}: ${data?.maxContentChars ?? 30000} 字符`,
        `${t.overviewClear}: ${data?.contextUsagePercent ?? 50}%`,
        `${t.overviewUserProfile}: ${data?.userProfileInject === true
          ? `${data?.userProfile?.count ?? 0} 条`
          : ((data?.userProfile?.count ?? 0) > 0 ? `关（${data.userProfile.count} 条）` : '关')}`,
        `${t.overviewSessions}: ${data?.sessionsTotal ?? sessions.length} 个`,
        `${t.overviewNetwork}: ${formNetworkEnabled ? t.overviewOn : t.overviewOff}`,
      ];
      // Overview is a dashboard with three zones: status + shortcuts, the six
      // layers, then recent activity. The session-log repair card lives on the
      // diagnostics page only; it used to dominate this page.
      // Overview live status: the runtime facts that used to be visible only
      // through `aim_context status` or the console log.
      const live = data?.live ?? null;
      const lastClear = live?.lastClear ?? null;
      const prefetchRun = live?.prefetch ?? null;
      const triggerRun = live?.trigger ?? null;
      const liveItem = (label, value, style) => h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', ...(style ?? {}) } },
        h('span', { style: styles.hint }, label),
        h('span', { style: { fontSize: '12.5px' } }, value));
      const livePendingText = live?.pending
        ? (live.pending.mode === 'immediate' ? t.livePendingImmediate : t.livePendingTurnEnd)
        : t.liveNone;
      const liveLastClearText = lastClear && typeof lastClear === 'object'
        ? [formatTime(lastClear.at), lastClear.state,
          lastClear.turns ? `清出 ${lastClear.turns} 轮` : '',
          lastClear.cleared ? `${lastClear.cleared} 条` : ''].filter(Boolean).join(' · ')
        : '—';
      const livePrefetchText = !prefetchRun ? '—'
        : prefetchRun.queued ? t.liveQueued
          : prefetchRun.at
            ? `${formatTime(prefetchRun.at)} · ${t.livePrefetchCounts
              .replace('{d}', String(prefetchRun.docs ?? 0))
              .replace('{c}', String(prefetchRun.contexts ?? 0))
              .replace('{b}', formatBytes(prefetchRun.bytes ?? 0))
              .replace('{ms}', String(prefetchRun.elapsedMs ?? 0))}`
            : t.liveNever;
      const liveTriggerText = triggerRun
        ? `${t.liveTriggerCounts
          .replace('{cue}', String(triggerRun.cue ?? 0))
          .replace('{err}', String(triggerRun.error ?? 0))
          .replace('{wr}', String(triggerRun.write ?? 0))}`
          + (triggerRun.lastAt ? ` · ${formatTime(triggerRun.lastAt)}` : '')
        : t.liveNone;
      const hitRun = live?.hitRate ?? null;
      const hitKinds = hitRun?.kinds ?? null;
      const hitAttempts = hitKinds
        ? Object.values(hitKinds).reduce((sum, row) => sum + (Number(row?.attempts) || 0), 0) : 0;
      const hitInjected = hitKinds
        ? Object.values(hitKinds).reduce((sum, row) => sum + (Number(row?.injected) || 0), 0) : 0;
      const liveHitRateText = hitAttempts > 0
        ? `${Math.round((hitInjected / hitAttempts) * 100)}%（${hitInjected}/${hitAttempts}）`
          + ((hitRun?.coldDocs ?? 0) > 0 ? ` · ${t.hitRateColdDocs} ${hitRun.coldDocs}` : '')
          + ((hitRun?.coldSignatures ?? 0) > 0 ? ` · ${t.hitRatePaused} ${hitRun.coldSignatures}` : '')
        : (hitRun ? '0 / 0' : '—');
      const cacheRun = live?.cache ?? null;
      const cacheTotal = cacheRun ? (Number(cacheRun.hits) || 0) + (Number(cacheRun.misses) || 0) : 0;
      const liveCacheText = cacheRun && cacheTotal > 0
        ? `${Math.round((Number(cacheRun.rate) || 0) * 100)}%（${cacheRun.hits}/${cacheTotal}）`
          + ((cacheRun.swaps ?? 0) > 0 ? ` · ${t.cacheSwaps} ${cacheRun.swaps}` : '')
        : '—';
      const latencyRun = live?.latency ?? null;
      const latencyStatus = latencyRun?.status === 'breach' ? t.liveLatencyBreach
        : latencyRun?.status === 'ok' ? t.liveLatencyOk
          : latencyRun?.status === 'insufficient' ? t.liveLatencyInsufficient
            : t.liveLatencyNoData;
      const liveLatencyText = !latencyRun || latencyRun.samples === 0
        ? t.liveLatencyNoData
        : t.liveLatencyText
          .replace('{p95}', String(Math.round(Number(latencyRun.preStep?.p95) || 0)))
          .replace('{budget}', String(Math.round(Number(latencyRun.slo?.preStepP95Ms) || 0)))
          .replace('{tokens}', latencyRun.preStepTokens?.count
            ? String(Math.round(Number(latencyRun.preStepTokens?.p95) || 0)) : '—')
          .replace('{tokenBudget}', String(Math.round(Number(latencyRun.slo?.preStepTokensP95) || 0)))
          .replace('{status}', latencyStatus);
      const injectionRun = live?.injection ?? null;
      const liveInjectionText = !injectionRun || injectionRun.samples === 0
        ? t.liveInjectionNoData
        : t.liveInjectionText
          .replace('{tokens}', String(Math.round(Number(injectionRun.last?.tokens) || 0)))
          .replace('{chars}', String(Math.round(Number(injectionRun.last?.chars) || 0)))
          .replace('{p95}', injectionRun.tokens?.p95 === null ? '—' : String(Math.round(Number(injectionRun.tokens?.p95) || 0)))
          .replace('{n}', String(injectionRun.samples ?? 0));
      const injectionSourceText = !injectionRun || !injectionRun.bySource
        ? '—'
        : Object.entries(injectionRun.bySource)
          .filter(([, row]) => Number(row?.tokens) > 0)
          .sort((left, right) => Number(right[1].tokens) - Number(left[1].tokens))
          .slice(0, 4)
          .map(([source, row]) => `${source} ${Math.round(Number(row.tokens) || 0)}`)
          .join(' · ') || '—';
      const toolsRun = live?.tools ?? null;
      const toolCounts = toolsRun && toolsRun.byTool && typeof toolsRun.byTool === 'object'
        ? Object.entries(toolsRun.byTool).sort((left, right) => Number(right[1]) - Number(left[1])).slice(0, 4)
        : [];
      const liveToolsText = toolsRun
        ? `${t.liveToolsTotal
          .replace('{n}', String(toolsRun.total ?? 0))
          .replace('{f}', String(toolsRun.failed ?? 0))}`
          + (toolCounts.length > 0 ? ` · ${toolCounts.map(([tool, count]) => `${tool} ${count}`).join('、')}` : '')
          + (toolsRun.lastTool
            ? ` · ${t.liveToolsRecent
              .replace('{tool}', toolsRun.lastTool)
              .replace('{action}', toolsRun.lastAction || '—')
              .replace('{t}', formatTime(toolsRun.lastAt))}`
            : '')
        : t.liveNone;
      const profileRun = data?.userProfile ?? null;
      const profileEnabled = data?.userProfileInject === true;
      const liveProfileText = !profileEnabled
        ? (profileRun && Number(profileRun.count) > 0
          ? t.liveProfileOffCount.replace('{n}', String(profileRun.count ?? 0))
          : t.liveProfileOff)
        : profileRun && Number(profileRun.count) > 0
          ? `${t.liveProfileCount
            .replace('{n}', String(profileRun.count ?? 0))
            .replace('{v}', String(profileRun.verified ?? 0))}`
            + (profileRun.top?.[0]?.text ? ` · ${clipPreview(profileRun.top[0].text, 40)}` : '')
          : t.liveProfileEmpty;
      const ragNeedsIndex = data?.ragModelsReady === true && data?.ragIndex?.built !== true;
      const overview = h(OverviewView, {
        activeRow,
        buildRag,
        busy,
        conversationName,
        copyPath,
        counts,
        data,
        firstRun,
        formKnowledgeMode,
        formNetworkEnabled,
        goDiagnostics,
        goLayer,
        goSettings,
        injectionSourceText,
        layerTiles,
        liveCacheText,
        liveHitRateText,
        liveInjectionText,
        liveItem,
        liveLastClearText,
        liveLatencyText,
        livePendingText,
        livePrefetchText,
        liveProfileText,
        liveToolsText,
        liveTriggerText,
        networkBusy,
        overviewQuery,
        ragBusy,
        ragFormReady,
        ragNeedsIndex,
        recentStaging,
        reveal,
        runNetwork,
        searchFromOverview,
        selectedRoot,
        setOverviewQuery,
        statusPills,
      });



      const diag = diagnostics ?? {};
      const storageHealth = diag.storageHealth ?? null;
      const diagHealthRows = [
        [t.diagNode, diag.node ?? '—'],
        [t.diagSqlite, diag.sqlite === true ? t.diagAvailable : t.diagUnavailable],
        [t.diagFts5, diag.fts5 == null
          ? '—'
          : diag.fts5.available === true
            ? t.diagAvailable
            : `${t.diagUnavailable}${diag.fts5.reason ? `（${diag.fts5.reason}）` : ''}`],
        [t.diagGit, diag.git?.available === true ? t.diagAvailable : t.diagUnavailable],
        [t.diagLlama, diag.llamaServer ?? t.diagUnavailable],
        [t.diagModels, diag.models?.root ?? '—'],
        [t.diagWritable, diag.writable === true ? t.diagAvailable : t.diagUnavailable],
        [t.diagGitignore, diag.gitignore?.state ?? '—'],
        [t.diagStorage, formatBytes(diag.storage?.totalBytes ?? 0)],
        [t.diagStorageHealth, storageHealth === null
          ? '—'
          : storageHealth.healthy
            ? t.diagStorageHealthy
            : `${storageHealth.issues?.length ?? 0} ${t.diagStorageIssueCount}`],
        [t.diagSessionRepair, diag.sessionRepairAvailable === true
          ? t.diagAvailable
          : `${t.diagUnavailable}（${diag.sessionRepairNeed ?? 'Node 22.15+'}，当前 ${diag.node ?? '?'}）`],
      ];
      const workers = diag.workers ?? null;
      const workerModeLabel = workers === null
        ? '—'
        : (workers.effectiveMode ?? workers.workerMode) === 'off'
          ? t.workerModeOff
          : (workers.effectiveMode ?? workers.workerMode) === 'max'
            ? t.workerModeMax
            : t.workerModeAuto;
      const workerRows = workers === null ? [] : [
        [t.diagWorkerMachine, `${workers.logicalCpus ?? '?'} 核 / ${Number(workers.totalMemoryGb ?? 0).toFixed(1)} GB`],
        [t.workerModeTitle, workerModeLabel],
        [t.diagWorkerHeavy, `${workers.heavy?.active ?? 0}/${workers.heavy?.limit ?? workers.heavyWorkers ?? 0}（${t.diagWorkerQueue} ${workers.heavy?.queued ?? 0}/${workers.queueMax ?? 0} · ${formatBytes(workers.heavy?.queuedBytes ?? 0)}/${formatBytes(workers.heavy?.queueBytes ?? workers.queueBytes ?? 0)}）`],
        [t.diagWorkerSqlite, `${workers.sqlite?.workers ?? 0}/${workers.sqlite?.limit ?? workers.sqliteWorkers ?? 0}`],
        [t.diagWorkerIo, String(workers.ioParallelism ?? '—')],
        [t.diagWorkerIdle, `${Math.round(Number(workers.idleMs ?? 0) / 1000)}s`],
      ];
      const injectionDiag = diag.injection ?? null;
      const diagUsage = Array.isArray(diag.usage) ? diag.usage : [];
      const diagConversations = Array.isArray(diag.conversations) ? diag.conversations : [];
      const diagAudit = Array.isArray(diag.audit) ? diag.audit : [];
      const hitRateCard = renderHitRateCard({
        data,
        hitRateDetail,
        hitRateBusy,
        setHitRateDetail,
        setHitRateBusy,
        setNotice,
        selectedRoot,
        scope,
        panelSession,
        loadHitRate,
      });

      const pluginHealthRows = Array.isArray(data?.pluginHealth) ? data.pluginHealth : [];
      const diagPage = h(DiagnosticsView, {
        bulkBusy,
        bulkConversations,
        data,
        diagAudit,
        diagConversations,
        diagHealthRows,
        diagUsage,
        hitRateCard,
        injectionDiag,
        openRecord,
        panelSession,
        pluginHealthRows,
        scope,
        securityCheck,
        selectedConversations,
        selectedRoot,
        sessionLogCard,
        setSelectedConversations,
        setSnapshotCompare,
        snapshotCompare,
        storageHealth,
        workerModeLabel,
        workerRows,
        workers,
      });


      const alertItems = [
        engineNotice,
        gitignoreWarning === '' ? '' : `⚠ ${gitignoreWarning}`,
      ].filter((text) => text !== '');
      const mainRef = React.useRef(null);
      const selectSettingsSection = (id) => {
        setSettingsSection(id);
        if (mainRef.current) mainRef.current.scrollTop = 0;
      };
      const settingsFormDirty = settingsDraftBaseline.current.snapshot !== settingsDraftSnapshot;
      const [panelConfirmRequest, setPanelConfirmRequest] = React.useState(null);
      const panelConfirmQueueRef = React.useRef([]);
      const panelConfirmCurrentRef = React.useRef(null);
      const panelConfirmListenerRef = React.useRef(null);
      const panelConfirmDialogRef = React.useRef(null);
      const showNextPanelConfirm = React.useCallback(() => {
        const next = panelConfirmQueueRef.current.shift() ?? null;
        panelConfirmCurrentRef.current = next;
        setPanelConfirmRequest(next);
      }, []);
      const settlePanelConfirm = React.useCallback((confirmed) => {
        const current = panelConfirmCurrentRef.current;
        panelConfirmCurrentRef.current = null;
        if (current && typeof current.resolve === 'function') current.resolve(confirmed === true);
        showNextPanelConfirm();
      }, [showNextPanelConfirm]);
      React.useEffect(() => {
        const listener = {
          enqueue(request) {
            panelConfirmQueueRef.current.push(request);
            if (panelConfirmCurrentRef.current === null) showNextPanelConfirm();
          },
          dispose() {
            const current = panelConfirmCurrentRef.current;
            panelConfirmCurrentRef.current = null;
            if (current && typeof current.resolve === 'function') current.resolve(false);
            for (const queued of panelConfirmQueueRef.current.splice(0)) {
              if (queued && typeof queued.resolve === 'function') queued.resolve(false);
            }
            setPanelConfirmRequest(null);
            if (activePanelConfirmListener === listener) activePanelConfirmListener = null;
          },
        };
        panelConfirmListenerRef.current = listener;
        panelConfirmListeners.add(listener);
        if (activePanelConfirmListener === null) activePanelConfirmListener = listener;
        return () => {
          panelConfirmListeners.delete(listener);
          listener.dispose();
          if (panelConfirmListenerRef.current === listener) panelConfirmListenerRef.current = null;
        };
      }, [showNextPanelConfirm]);
      const requestSettingsAction = (run, revert) => {
        if (!settingsFormDirty) {
          run();
          return;
        }
        if (typeof revert === 'function') revert();
        void requestPanelConfirm(
          t.settingsDiscardConfirm,
          t.settingsDiscardTitle,
          t.settingsDiscardContinue,
        ).then((confirmed) => {
          if (!confirmed) return;
          discardSettingsDraft();
          run();
        });
      };
      React.useEffect(() => {
        if (panelConfirmRequest === null) return undefined;
        const doc = globalThis.document;
        const dialog = panelConfirmDialogRef.current;
        const previous = doc?.activeElement ?? null;
        const focusables = () => (dialog && typeof dialog.querySelectorAll === 'function'
          ? [...dialog.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
            .filter((element) => element.disabled !== true && element.tabIndex !== -1)
          : []);
        const first = focusables()[0] ?? dialog;
        if (first && typeof first.focus === 'function') first.focus();
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            settlePanelConfirm(false);
            return;
          }
          if (event.key !== 'Tab') return;
          const items = focusables();
          if (items.length === 0) {
            event.preventDefault();
            if (dialog && typeof dialog.focus === 'function') dialog.focus();
            return;
          }
          const index = items.indexOf(doc?.activeElement);
          if (event.shiftKey) {
            if (index <= 0) {
              event.preventDefault();
              items[items.length - 1].focus();
            }
          } else if (index === -1 || index === items.length - 1) {
            event.preventDefault();
            items[0].focus();
          }
        };
        doc?.addEventListener?.('keydown', onKeyDown, true);
        return () => {
          doc?.removeEventListener?.('keydown', onKeyDown, true);
          if (previous && previous.isConnected && typeof previous.focus === 'function') {
            try { previous.focus(); } catch { /* focus restoration is best effort */ }
          }
        };
      }, [panelConfirmRequest, settlePanelConfirm]);
      React.useEffect(() => {
        if (!exportOpen) return undefined;
        const doc = globalThis.document;
        if (!doc || typeof doc.addEventListener !== 'function') return undefined;
        const onPointerDown = (event) => {
          const target = event.target;
          if (target && typeof target.closest === 'function'
            && target.closest('.aim-export-panel') === null
            && target.closest('.aim-export-toggle') === null) {
            setExportOpen(false);
          }
        };
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setExportOpen(false);
        };
        doc.addEventListener('pointerdown', onPointerDown);
        doc.addEventListener('keydown', onKeyDown);
        return () => {
          doc.removeEventListener('pointerdown', onPointerDown);
          doc.removeEventListener('keydown', onKeyDown);
        };
      }, [exportOpen, setExportOpen]);
      React.useEffect(() => {
        if (!settingsFormDirty) return undefined;
        const beforeUnload = (event) => {
          event.preventDefault();
          event.returnValue = '';
        };
        globalThis.addEventListener?.('beforeunload', beforeUnload);
        return () => globalThis.removeEventListener?.('beforeunload', beforeUnload);
      }, [settingsFormDirty]);

      return h('div', {
        className: 'aim-shell',
        style: styles.shell,
        onPointerDown: () => {
          if (panelConfirmListenerRef.current !== null) {
            activePanelConfirmListener = panelConfirmListenerRef.current;
          }
        },
        onKeyDownCapture: () => {
          if (panelConfirmListenerRef.current !== null) {
            activePanelConfirmListener = panelConfirmListenerRef.current;
          }
        },
        onMouseDown: (event) => {
          if (panelConfirmListenerRef.current !== null) {
            activePanelConfirmListener = panelConfirmListenerRef.current;
          }
          const target = event.target;
          if (!target || typeof target.closest !== 'function') return;
          if (target.closest('button, [role="button"], a.aim-btn') === null) return;
          const active = globalThis.document?.activeElement;
          if (active && typeof active.blur === 'function') active.blur();
          // Keep mouse clicks from leaving a persistent focus ring on buttons;
          // keyboard navigation still reaches every control.
          event.preventDefault();
        },
      },
        h('aside', {
          className: 'aim-sidebar',
          style: styles.sidebar,
          inert: panelConfirmRequest !== null,
          'aria-hidden': panelConfirmRequest !== null ? true : undefined,
        },
          h('div', { className: 'aim-brand', style: styles.brand },
            h(PanelIcon, { size: 24 }),
            h('div', null,
              h('h1', { style: styles.brandTitle }, t.title),
              h('p', { style: styles.brandSub }, t.navLayersHint))),
          h('div', { className: 'aim-nav-group', style: styles.navGroup },
            h('div', { className: 'aim-nav-group-title', style: styles.navGroupTitle }, t.navWorkspace),
            navItem({ id: 'overview', label: t.navOverview }, isOverview, goOverview)),
          h('div', { className: 'aim-nav-group', style: styles.navGroup },
            h('div', { className: 'aim-nav-group-title', style: styles.navGroupTitle }, t.navAssets),
            ...tabs.filter((item) => item.id === 'knowledge' || item.id === 'user')
              .map((item) => navItem(item, view === 'layer' && tab === item.id, () => goLayer(item.id)))),
          h('div', { className: 'aim-nav-group', style: styles.navGroup },
            h('div', { className: 'aim-nav-group-title', style: styles.navGroupTitle }, t.navRuns),
            ...tabs.filter((item) => item.id !== 'knowledge' && item.id !== 'user')
              .map((item) => navItem(item, view === 'layer' && tab === item.id, () => goLayer(item.id)))),
          h('div', { className: 'aim-nav-group', style: styles.navGroup },
            h('div', { className: 'aim-nav-group-title', style: styles.navGroupTitle }, t.navSystem),
            navItem({ id: 'settings', label: t.navSettings }, isSettings, () => goSettings()),
            navItem({ id: 'diagnostics', label: t.navDiagnostics }, isDiagnostics, () => goDiagnostics())),
          h('div', { className: 'aim-sidebar-footer', style: styles.sidebarFooter },
            h('p', { style: { ...styles.hint, fontSize: '10.5px' } }, t.sidebarFooter))),
        h('div', {
          className: 'aim-app-main',
          style: styles.appMain,
          inert: panelConfirmRequest !== null,
          'aria-hidden': panelConfirmRequest !== null ? true : undefined,
        },
          h('header', { className: 'aim-topbar', style: styles.topbar },
            h('div', { className: 'aim-topbar-title-row', style: styles.topbarTitleRow },
              h('div', { style: styles.topbarTitle },
                h('h2', { style: styles.topbarTitleText }, isSettings
                  ? `${t.settingsTitle}${activeSettingsSection ? ` · ${activeSettingsSection.label}` : ''}`
                : (isDiagnostics ? t.diagTitle : (isOverview ? t.overviewTitle : (activeLayer?.label ?? t.title)))),
              h('p', { style: styles.topbarSubText }, isSettings
                ? t.settingsSubtitle
                : (isDiagnostics ? t.diagSubtitle
                  : (isOverview ? t.overviewSubtitle : ((t.layerShort && t.layerShort[tab]) || t.subtitle))))),
            h('div', { style: styles.topbarActions },
              isSettings ? h('button', {
                type: 'button',
                className: 'aim-btn',
                style: styles.button,
                onClick: goOverview,
              }, t.settingsBack) : null,
              isDiagnostics ? h('button', {
                type: 'button',
                className: 'aim-btn',
                style: styles.button,
                disabled: diagnosticsBusy,
                onClick: refreshDiagnostics,
              }, diagnosticsBusy ? '…' : t.diagRefresh) : null,
              h('button', {
                type: 'button',
                className: busy ? 'aim-btn aim-pulse' : 'aim-btn',
                style: styles.button,
                disabled: busy,
                onClick: () => requestSettingsAction(() => load(selectedRoot, undefined, { forceForm: true })),
              }, busy ? '…' : t.refresh))),
          h('div', { className: 'aim-topbar-context', style: styles.topbarContext },
            h('label', { style: { ...styles.label, minWidth: '190px' } },
              t.scopeLabel,
              h('select', {
                style: styles.input,
                value: scopeValue,
                onChange: (event) => {
                  const value = event.target.value;
                  requestSettingsAction(() => {
                    if (value === 'all' || value === 'shared') {
                      const next = { kind: value };
                      applyScope(next);
                      load(selectedRoot, next, { forceForm: true });
                      return;
                    }
                    if (value === 'auto') {
                      const next = { kind: 'session', key: null };
                      applyScope(next);
                      load(selectedRoot, next, { forceForm: true });
                      return;
                    }
                    // "pick": stay on the current conversation when one is known,
                    // otherwise start from the first saved conversation.
                    pickConversation(activeRow ?? conversationRows[0] ?? null);
                  }, () => { event.target.value = scopeValue; });
                },
              },
              h('option', { value: 'auto' }, t.scopeAuto),
              h('option', { value: 'pick' }, t.scopePick),
              h('option', { value: 'all' }, t.scopeAll),
              h('option', { value: 'shared' }, t.scopeShared))),
            scopeIsSession
              ? h('label', { style: { ...styles.label, minWidth: '190px' } },
                t.scopeWorkspace,
                h('select', {
                  style: styles.input,
                  value: workspaceGroups.some((group) => group.workspace === activeWorkspace)
                    ? activeWorkspace
                    : (workspaceGroups[0]?.workspace ?? ''),
                  onChange: (event) => {
                    const value = event.target.value;
                    requestSettingsAction(() => {
                      const group = workspaceGroups.find((item) => item.workspace === value);
                      pickConversation(group?.rows.find((row) => row.current) ?? group?.rows[0] ?? null);
                    }, () => {
                      event.target.value = workspaceGroups.some((group) => group.workspace === activeWorkspace)
                        ? activeWorkspace
                        : (workspaceGroups[0]?.workspace ?? '');
                    });
                  },
                },
                workspaceGroups.map((group) => h('option', {
                  key: group.workspace,
                  value: group.workspace,
                  title: group.workspace === '' ? t.scopeNoWorkspace : group.workspace,
                }, `${group.short}（${group.rows.length}）`))))
              : null,
            scopeIsSession
              ? h('label', { style: { ...styles.label, minWidth: '210px' } },
                t.scopeConversation,
                h('select', {
                  style: styles.input,
                  value: currentKey ?? '',
                  onChange: (event) => {
                    const value = event.target.value;
                    requestSettingsAction(
                      () => pickConversation(conversationRows.find((row) => row.key === value) ?? null),
                      () => { event.target.value = currentKey ?? ''; },
                    );
                  },
                },
                h('option', { value: '' }, conversationRows.length === 0 ? t.scopeNoConversation : t.scopeChooseConversation),
                conversationRows.map((row) => h('option', {
                  key: row.key,
                  value: row.key,
                }, `${conversationName(row)}${row.current ? `（${t.scopeCurrent}）` : ''}${row.public !== true ? `（${t.privateBadge}）` : ''}`))))
              : null,
            h('label', { style: { ...styles.label, minWidth: '200px' } },
              t.root,
              h('select', {
                style: styles.input,
                value: selectedRoot ?? '',
                // A conversation key belongs to one root; switching roots must
                // fall back to "let the Host decide the current conversation".
                onChange: (event) => {
                  const value = event.target.value;
                  requestSettingsAction(
                    () => load(value, { kind: 'session', key: null }, { forceForm: true }),
                    () => { event.target.value = selectedRoot ?? ''; },
                  );
                },
              },
              roots.length === 0 ? h('option', { value: '' }, t.noRootShort) : null,
              roots.map((row) => h('option', {
                key: row.root,
                value: row.root,
              }, `${row.fixed ? t.fixedRoot : row.label}${row.root === selectedRoot ? '' : ` — ${row.root}`}`)))))),
          h('main', { className: 'aim-main', style: styles.main, ref: mainRef },
            h('div', { className: 'aim-page', style: styles.page },

        alertItems.length > 0
          ? h('div', { style: styles.alertBar },
            h('button', {
              type: 'button',
              style: styles.alertToggle,
              'aria-expanded': alertsOpen,
              onClick: () => setAlertsOpen((open) => !open),
            },
            h('span', { style: styles.alertDot }, '!'),
            h('span', { style: { fontWeight: 600 } }, t.alertsSummary.replace('{n}', String(alertItems.length))),
            h('span', {
              style: { ...styles.hint, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            }, alertsOpen ? '' : alertItems[0]),
            h('span', { style: { ...styles.hint, marginLeft: 'auto' } }, alertsOpen ? t.alertsCollapse : t.alertsExpand)),
            alertsOpen
              ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                alertItems.map((text, index) => h('div', {
                  key: `${index}:${text.slice(0, 12)}`,
                  style: { ...styles.notice, color: colors.warn, borderColor: colors.warn },
                }, text)))
              : null)
          : null,

        notice !== null
          ? h('div', {
            className: 'aim-notice',
            style: {
              ...styles.notice,
              color: notice.kind === 'err' ? colors.error : notice.kind === 'warn' ? colors.warn : colors.success,
              borderColor: notice.kind === 'err' ? colors.error : notice.kind === 'warn' ? colors.warn : colors.success,
            },
          }, notice.text)
          : null,

        toolText !== ''
          ? h('section', { style: styles.card },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
              h('h3', { style: { ...styles.cardTitle, margin: 0 } }, toolTitle || t.searchResult),
              h('button', {
                type: 'button',
                className: 'aim-btn',
                style: { ...styles.button, marginLeft: 'auto' },
                onClick: closeTool,
              }, t.closePanel)),
            h('pre', { style: styles.pre }, toolText))
          : null,

        error !== null
          ? h('div', { style: styles.card },
            h('p', { style: styles.hint }, `${t.loadFailed}: ${error}`),
            h('button', {
              type: 'button', className: 'aim-btn', style: styles.button,
              onClick: () => requestSettingsAction(() => load(selectedRoot, undefined, { forceForm: true })),
            }, t.retry))
          : null,

        !isSettings && !isOverview
          ? (selectedRoot === ''
            ? h('div', { style: styles.card }, h('p', { style: styles.hint }, t.noRoot))
            : h('div', { style: styles.pathRow },
              h('code', { style: styles.path }, selectedRoot),
              h('button', { type: 'button', className: 'aim-btn', style: styles.button, onClick: copyPath }, t.copy),
              h('button', { type: 'button', className: 'aim-btn', style: styles.button, disabled: busy, onClick: reveal }, t.reveal)))
          : null,

        !isSettings && !isOverview ? h('p', { style: styles.hint }, scopeHint) : null,

        !isSettings && !isOverview && sharedNote !== '' ? h('p', { style: styles.hint }, sharedNote) : null,

        isDiagnostics ? diagPage : null,

        isOverview ? overview : null,

        isSettings ? h(SettingsView, {
          applyLocalModel,
          askBusy,
          askDocs,
          askResult,
          askText,
          buildRag,
          cloudBusy,
          cloudCurrent,
          cloudDraft,
          cloudLimitKey,
          cloudModels,
          cloudNotice,
          cloudProviders,
          conversationName,
          conversationRows,
          counts,
          data,
          engineModelOptions,
          externalProbing,
          externalStatus,
          formState,
          formAllowLocalValidatorWrite,
          formArchiveExternal,
          formAutoDecisionLog,
          formAutoDecisionRetention,
          formAutoKnowledge,
          formKnowledgeReviewQueue,
          formAutoKnowledgeLimit,
          formAutoSnapshot,
          formBackupRetention,
          formBm25B,
          formBm25K1,
          formCapabilityApi,
          formCapabilityExport,
          formCapabilityForget,
          formCapabilityMcp,
          formCapabilityRepair,
          formContextExternal,
          formContextExternalTimeout,
          formContextRetention,
          formDecisionRetention,
          formDefaultPublic,
          formDir,
          formEmbedBase,
          formEmbedKey,
          formEmbedModel,
          formEngineLifecycle,
          formEnginePreferredChat,
          formEnginePreferredEmbedding,
          formEnginePreferredRerank,
          formEngineStartCount,
          formEngineStartupTimeout,
          formExternalBase,
          formExternalKey,
          formExternalModel,
          formExternalTimeout,
          formKeepRecent,
          formKeepSteps,
          formKnowledgeExternal,
          formKnowledgeMode,
          formLibraryCacheBytes,
          formLibraryCacheMinBytes,
          formLibraryCacheMinEntries,
          formLlmRewrite,
          formLocalLlamaServer,
          formLocalModelsRoot,
          formLocalRerank,
          formMaxClearChars,
          formMaxClearTurns,
          formMaxContent,
          formMaxContext,
          formMaxExportBytes,
          formMaxSnapshotBytes,
          formMaxTokens,
          formMcpEnabled,
          formMcpToken,
          formMcpTools,
          formMemoryTrigger,
          formMinClearChars,
          formMode,
          formName,
          formNetworkEnabled,
          formNetworkAuto,
          formNetworkAutoInterval,
          formNetworkGroup,
          formNetworkPaths,
          formNetworkRemote,
          formNetworkRole,
          formPrefetchContexts,
          formPrefetchDocs,
          formPrefetchEnabled,
          formPrefetchMiB,
          formPreset,
          formPublic,
          formQueryExpand,
          formRawBudgetBytes,
          formRecencyGapFill,
          formRecencyWeight,
          formRedactSecrets,
          formRequestAnchor,
          formRerankBase,
          formRerankKey,
          formRerankModel,
          formResetCooldown,
          formResetsPerTurn,
          formRestoreMax,
          formRestoreReasoning,
          formRetrievalMode,
          formRetrievalOverrides,
          formReviewHighRiskOnly,
          formRoot,
          formRounds,
          formSnapshotEvery,
          formSnapshotMax,
          formStagingRetention,
          formStorage,
          formSweepGrace,
          formSweepMax,
          formThreshold,
          formToolsMode,
          formEnabledTools,
          setFormEnabledTools,
          formDisabledFeatures,
          setFormDisabledFeatures,
          formTopK,
          formTopical,
          formTriggerBudget,
          formTriggerCue,
          formTriggerError,
          formTriggerMaxHits,
          formTriggerWrite,
          formTtlDays,
          formUsage,
          formUserProfileChars,
          formUserProfileDefaultScope,
          formUserProfileInject,
          formViewers,
          formWorkerMode,
          hasEmbedKey,
          hasExternalKey,
          hasRerankKey,
          importSkillFromPanel,
          isSettings,
          llamaBinary,
          llamaColumns,
          llamaCtx,
          llamaExtra,
          llamaKind,
          llamaModelId,
          llamaModelPath,
          llamaModels,
          llamaPooling,
          llamaPort,
          llamaSelected,
          llamaTimeout,
          loadSkills,
          localCtxDrafts,
          localModelBusy,
          localPathsBusy,
          mcpHasToken,
          mcpTokenFile,
          mcpUrl,
          mountSkillRoot,
          namePlaceholder,
          networkBusy,
          networkStatus,
          ragBusy,
          ragFormReady,
          ragIndex,
          readSkillFromPanel,
          removeCloudProvider,
          removeSkillFromPanel,
          retentionBusy,
          rotateMcpToken,
          runAskAction,
          runNetwork,
          runRetentionCleanup,
          saveCloudLimit,
          saveCloudProvider,
          saveConfig,
          saveConversation,
          saveLlamaConfig,
          saveLocalCtx,
          saveLocalKind,
          saveLocalPaths,
          saveNetwork,
          saving,
          selectCloudModel,
          selectedSession,
          selectSettingsSection,
          sessionSaving,
          setAskDocs,
          setAskText,
          setCloudDraft,
          setCloudLimitKey,
          setCloudModels,
          setFormAllowLocalValidatorWrite,
          setFormArchiveExternal,
          setFormAutoDecisionLog,
          setFormAutoDecisionRetention,
          setFormAutoKnowledge,
          setFormKnowledgeReviewQueue,
          setFormAutoKnowledgeLimit,
          setFormAutoSnapshot,
          setFormBackupRetention,
          setFormBm25B,
          setFormBm25K1,
          setFormCapabilityApi,
          setFormCapabilityExport,
          setFormCapabilityForget,
          setFormCapabilityMcp,
          setFormCapabilityRepair,
          setFormContextExternal,
          setFormContextExternalTimeout,
          setFormContextRetention,
          setFormDecisionRetention,
          setFormDefaultPublic,
          setFormDir,
          setFormEmbedBase,
          setFormEmbedKey,
          setFormEmbedModel,
          setFormEngineLifecycle,
          setFormEnginePreferredChat,
          setFormEnginePreferredEmbedding,
          setFormEnginePreferredRerank,
          setFormEngineStartCount,
          setFormEngineStartupTimeout,
          setFormExternalBase,
          setFormExternalKey,
          setFormExternalModel,
          setFormExternalTimeout,
          setFormKeepRecent,
          setFormKeepSteps,
          setFormKnowledgeExternal,
          setFormLibraryCacheBytes,
          setFormLibraryCacheMinBytes,
          setFormLibraryCacheMinEntries,
          setFormLlmRewrite,
          setFormLocalLlamaServer,
          setFormLocalModelsRoot,
          setFormLocalRerank,
          setFormMaxClearChars,
          setFormMaxClearTurns,
          setFormMaxContent,
          setFormMaxContext,
          setFormMaxExportBytes,
          setFormMaxSnapshotBytes,
          setFormMaxTokens,
          setFormMcpEnabled,
          setFormMcpToken,
          setFormMcpTools,
          setFormMemoryTrigger,
          setFormMinClearChars,
          setFormMode,
          setFormName,
          setFormNetworkEnabled,
          setFormNetworkAuto,
          setFormNetworkAutoInterval,
          setFormNetworkGroup,
          setFormNetworkRemote,
          setFormNetworkRole,
          setFormPrefetchContexts,
          setFormPrefetchDocs,
          setFormPrefetchEnabled,
          setFormPrefetchMiB,
          setFormPreset,
          setFormPublic,
          setFormQueryExpand,
          setFormRawBudgetBytes,
          setFormRecencyGapFill,
          setFormRecencyWeight,
          setFormRedactSecrets,
          setFormRequestAnchor,
          setFormRerankBase,
          setFormRerankKey,
          setFormRerankModel,
          setFormResetCooldown,
          setFormResetsPerTurn,
          setFormRestoreMax,
          setFormRestoreReasoning,
          setFormRetrievalMode,
          setFormRetrievalOverrides,
          setFormReviewHighRiskOnly,
          setFormRoot,
          setFormRounds,
          setFormSnapshotEvery,
          setFormSnapshotMax,
          setFormStagingRetention,
          setFormStorage,
          setFormSweepGrace,
          setFormSweepMax,
          setFormThreshold,
          setFormToolsMode,
          setFormTopK,
          setFormTopical,
          setFormTriggerBudget,
          setFormTriggerCue,
          setFormTriggerError,
          setFormTriggerMaxHits,
          setFormTriggerWrite,
          setFormTtlDays,
          setFormUsage,
          setFormUserProfileChars,
          setFormUserProfileDefaultScope,
          setFormUserProfileInject,
          setFormViewers,
          setFormWorkerMode,
          setLlamaBinary,
          setLlamaCtx,
          setLlamaExtra,
          setLlamaKind,
          setLlamaModelId,
          setLlamaModelPath,
          setLlamaPooling,
          setLlamaPort,
          setLlamaTimeout,
          setLocalCtxDrafts,
          setSkillImportName,
          setSkillImportSource,
          setSkillRootInput,
          settingsGroups,
          settingsSection,
          settingsSections,
          skillBusy,
          skillCatalog,
          skillImportName,
          skillImportSource,
          skillNotice,
          skillRead,
          skillRootInput,
          startLlamaModel,
          stopLlamaModel,
          stopLocalEngine,
          testCloudProvider,
          testExternal,
          toggleNetworkPath,
          toggleSkillFromPanel,
          unmountSkillRoot,
        }) : null,

        view === 'layer'
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
              h('p', {
                style: {
                  ...styles.hint, flex: '1 1 320px', margin: 0,
                  overflow: 'hidden', display: '-webkit-box',
                  WebkitLineClamp: 2, WebkitBoxOrient: 'vertical',
                },
                title: (t.tabHints && t.tabHints[tab]) || '',
              }, (t.tabHints && t.tabHints[tab]) || ''),
              h('button', { type: 'button', className: 'aim-btn', style: styles.button, onClick: () => openAll(tabKeys) }, t.expandAll),
              h('button', { type: 'button', className: 'aim-btn', style: styles.button, onClick: collapseAll }, t.collapseAll),
              h('span', { style: styles.hint }, `${t.listShown}：${Math.min(listLimit, tabKeys.length)}/${tabKeys.length}`),
              tabKeys.length > listLimit
                ? h('button', {
                  type: 'button',
                  className: 'aim-btn',
                  style: styles.button,
                  onClick: () => setListLimit((value) => value + 8),
                }, t.showMore)
                : null),
            h('div', { key: tab, className: 'aim-content', style: styles.card }, content))
          : null
      )
          )
        ),
        panelConfirmRequest !== null
          ? h('div', {
            className: 'aim-confirm-backdrop',
            style: styles.confirmBackdrop,
            role: 'presentation',
            onClick: () => settlePanelConfirm(false),
          },
          h('div', {
            className: 'aim-confirm-dialog',
            style: styles.confirmDialog,
            ref: panelConfirmDialogRef,
            role: 'dialog',
            tabIndex: -1,
            'aria-modal': 'true',
            'aria-label': panelConfirmRequest.title || t.confirmTitle,
            onClick: (event) => event.stopPropagation(),
          },
          h('h3', { style: { ...styles.cardTitle, margin: 0 } }, panelConfirmRequest.title || t.confirmTitle),
          h('p', { style: { ...styles.hint, lineHeight: 1.6 } }, panelConfirmRequest.message),
          h('div', { style: styles.confirmActions },
            h('button', {
              type: 'button',
              className: 'aim-btn',
              style: styles.button,
              autoFocus: true,
              onClick: () => settlePanelConfirm(false),
            }, t.cancel),
            h('button', {
              type: 'button',
              className: 'aim-btn',
              style: styles.primary,
              onClick: () => settlePanelConfirm(true),
            }, panelConfirmRequest.confirmLabel || t.confirmAction))))
          : null
      );
    }

    return {
      inject: ['slots', 'sessions'],
      async apply(clientCtx) {
        try {
          t = (await require.async('./client.locales.js')).STRINGS[lang];
        } catch (error) {
          throw new Error(`[ai-for-memory] 面板文案加载失败：${error?.message ?? error}`, { cause: error });
        }
        bindPanelSessionSource(clientCtx);
        if (typeof clientCtx.effect === 'function') {
          clientCtx.effect(() => installMotionStyles());
        } else {
          installMotionStyles();
        }
        clientCtx.slots.inject('sidebar.panellist', () => clientCtx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 45,
          label: () => t.nav,
        }, (props) => h(PanelIcon, props)));

        clientCtx.slots.inject('main', () => clientCtx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, Dashboard));
      },
    };
  },
});
