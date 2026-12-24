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
    // Core helpers and the same-origin API wrapper arrive from client.core.js
    // during apply(). Components capture these factory-scope bindings, so the
    // host must finish apply() before the panel renders.
    let engineSkipFor;
    let apiBase;
    let callApi;
    let formatTime;
    let provenanceLabel;
    let formatBytes;
    let clipPreview;
    let colors;
    let styles;
    let badgeStyle;
    let installMotionStyles;
    // A shared mutable holder: requestPanelConfirm() lives in this entry while
    // Dashboard lives in client.dashboard.js. Passing a plain value would copy
    // the active listener and break the write-back on pointer/keyboard focus.
    const panelConfirmState = { listeners: new Set(), active: null };
    function requestPanelConfirm(message, title, confirmLabel) {
      const text = String(message ?? '');
      const listener = panelConfirmState.active && panelConfirmState.listeners.has(panelConfirmState.active)
        ? panelConfirmState.active
        : panelConfirmState.listeners.values().next().value;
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

    return {
      inject: ['slots', 'sessions'],
      async apply(clientCtx) {
        let core;
        let theme;
        let motion;
        let loadedComponents;
        let loadedViews;
        let loadedHooks;
        let loadedDashboard;
        try {
          const [locales, coreChunk, themeChunk, motionChunk, componentsChunk, viewsChunk, hooksChunk, dashboardChunk] = await Promise.all([
            require.async('./client.locales.js'),
            require.async('./client.core.js'),
            require.async('./client.theme.js'),
            require.async('./client.motion.js'),
            require.async('./client.components.js'),
            require.async('./client.views.js'),
            require.async('./client.hooks.js'),
            require.async('./client.dashboard.js'),
          ]);
          t = locales.STRINGS[lang];
          core = coreChunk;
          theme = themeChunk;
          motion = motionChunk;
          loadedComponents = componentsChunk;
          loadedViews = viewsChunk;
          loadedHooks = hooksChunk;
          loadedDashboard = dashboardChunk;
        } catch (error) {
          throw new Error(`[ai-for-memory] 面板分片加载失败：${error?.message ?? error}`, { cause: error });
        }
        ({ engineSkipFor, formatTime, provenanceLabel, formatBytes, clipPreview } = core);
        ({ colors, styles, badgeStyle } = theme);
        installMotionStyles = motion.installMotionStyles;
        const api = core.createClientApi({ getSessionId: currentPanelSessionId });
        apiBase = api.apiBase;
        callApi = api.callApi;
        bindPanelSessionSource(clientCtx);
        if (typeof clientCtx.effect === 'function') {
          clientCtx.effect(() => installMotionStyles());
        } else {
          installMotionStyles();
        }

        const base = {
          React, h, t, styles, colors, badgeStyle, apiBase, callApi,
          formatTime, provenanceLabel, formatBytes, clipPreview, engineSkipFor,
          currentPanelSessionId, requestPanelConfirm, panelConfirmState,
        };
        const components = loadedComponents.create({ ...base });
        const views = loadedViews.create({ ...base, ...components });
        const hooks = loadedHooks.create({ ...base, ...components });
        const Dashboard = loadedDashboard.create({ ...base, ...components, ...views, ...hooks }).Dashboard;
        clientCtx.slots.inject('sidebar.panellist', () => clientCtx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 45,
          label: () => t.nav,
        }, (props) => h(components.PanelIcon, props)));

        clientCtx.slots.inject('main', () => clientCtx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, Dashboard));
      },
    };
  },
});
