/**
 *
 * AI for Memory — Web panel.
 *
 * Registers a sidebar entry plus the matching main panel (`sidebar.panellist`
 * id and `main` key share the same id). Data comes from the Host HTTP API at
 * `/ai-for-memory/api/*`; the panel never reads files directly.
 */

/** @type {any} */ (window).__ModuleLoader__.load({
  id: 'dsh-ai-for-memory',
  factory(/** @type {any} */ require) {
    // @ts-expect-error -- React is provided by the DSH host module loader at runtime.
    const React = require('react');
    if (React === null || typeof React !== 'object' || typeof React.createElement !== 'function') {
      throw new Error('[ai-for-memory] 面板需要 DSH 宿主提供的 React 运行时（React 19）；当前 require(\'react\') 没有返回可用的模块。');
    }
    const h = React.createElement;
    // Core helpers and the same-origin API wrapper arrive from client.core.js
    // during apply(). Components capture these factory-scope bindings, so the
    // host must finish apply() before the panel renders.
    let engineSkipFor;
    let settingsPayload;
    let hydrateSettings;
    let settingsMatch;
    let apiBase;
    let callApi;
    let formatTime;
    let provenanceLabel;
    let formatBytes;
    let clipPreview;
    /** @type {any} */
    let colors;
    /** @type {any} */
    let styles;
    /** @type {any} */
    let badgeStyle;
    /** @type {any} */
    let installMotionStyles;
    // A shared mutable holder: requestPanelConfirm() lives in this entry while
    // Dashboard lives in client.dashboard.js. Passing a plain value would copy
    // the active listener and break the write-back on pointer/keyboard focus.
    /** @type {{ listeners: Set<any>, active: any }} */
    const panelConfirmState = { listeners: new Set(), active: null };
    function requestPanelConfirm(/** @type {any} */ message, /** @type {any} */ title, /** @type {any} */ confirmLabel) {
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
    /** @type {any} */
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
    function bindPanelSessionSource(/** @type {any} */ clientCtx) {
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
              subscribe(/** @type {any} */ listener) { return list.subscribe(listener); },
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
    /** @type {any} */
    let t = null;

    return {
      inject: ['slots', 'sessions'],
      async apply(/** @type {any} */ clientCtx) {
        let core;
        let theme;
        let motion;
        /** @type {import('./client.types').ComponentsChunk} */
        let loadedComponents;
        /** @type {import('./client.types').RenderCardsChunk} */
        let loadedRenderCards;
        /** @type {import('./client.types').HookSettingsChunk} */
        let loadedHookSettings;
        /** @type {import('./client.types').HookDiagnosticsChunk} */
        let loadedHookDiagnostics;
        /** @type {import('./client.types').HookSkillsChunk} */
        let loadedHookSkills;
        /** @type {import('./client.types').HookMemoryChunk} */
        let loadedHookMemory;
        /** @type {import('./client.types').HookPanelChunk} */
        let loadedHookPanel;
        /** @type {import('./client.types').HookKnowledgeChunk} */
        let loadedHookKnowledge;
        /** @type {import('./client.types').DashboardConfirmChunk} */
        let loadedDashboardConfirm;
        /** @type {import('./client.types').DashboardChunk} */
        let loadedDashboard;
        try {
          const localeFile = lang === 'zh' ? './client.locales.zh.js' : './client.locales.en.js';
          // Four view chunks are fetched on first view render by lazyView();
          // everything needed to register the panel and its shell is here.
          const [locales, coreChunk, themeChunk, motionChunk, componentsChunk, renderCardsChunk, hookSettingsChunk, hookDiagnosticsChunk, hookSkillsChunk, hookMemoryChunk, hookPanelChunk, hookKnowledgeChunk, dashboardConfirmChunk, dashboardChunk] = await Promise.all([
            require.async(localeFile),
            require.async('./client.core.js'),
            require.async('./client.theme.js'),
            require.async('./client.motion.js'),
            require.async('./client.components.js'),
            require.async('./client.render-cards.js'),
            require.async('./client.hooks-settings.js'),
            require.async('./client.hooks-diagnostics.js'),
            require.async('./client.hooks-skills.js'),
            require.async('./client.hooks-memory.js'),
            require.async('./client.hooks-panel.js'),
            require.async('./client.hooks-knowledge.js'),
            require.async('./client.dashboard-confirm.js'),
            require.async('./client.dashboard.js'),
          ]);
          t = locales.STRINGS[lang];
          core = coreChunk;
          theme = themeChunk;
          motion = motionChunk;
          loadedComponents = componentsChunk;
          loadedRenderCards = renderCardsChunk;
          loadedHookSettings = hookSettingsChunk;
          loadedHookDiagnostics = hookDiagnosticsChunk;
          loadedHookSkills = hookSkillsChunk;
          loadedHookMemory = hookMemoryChunk;
          loadedHookPanel = hookPanelChunk;
          loadedHookKnowledge = hookKnowledgeChunk;
          loadedDashboardConfirm = dashboardConfirmChunk;
          loadedDashboard = dashboardChunk;
        } catch (error) {
          throw new Error(`[ai-for-memory] 面板分片加载失败：${String(/** @type {any} */ (error)?.message ?? error)}`, { cause: error });
        }
        ({ engineSkipFor, settingsPayload, hydrateSettings, settingsMatch, formatTime, provenanceLabel, formatBytes, clipPreview } = core);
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
          settingsPayload, hydrateSettings, settingsMatch,
          currentPanelSessionId, requestPanelConfirm, panelConfirmState,
        };
        const components = loadedComponents.create({ ...base });
        /**
         * Load one view chunk on first render and cache its component. The
         * entry keeps require.async, so the host's async-only chunk protocol is
         * unchanged; only the four views are deferred until their tab opens.
         * @param {string} name
         * @param {() => Promise<any>} loadChunk
         */
        const lazyView = (name, loadChunk) => {
          /** @type {any} */
          let Loaded = null;
          /** @type {Promise<any> | null} */
          let loading = null;
          let failure = '';
          const start = () => {
            if (Loaded || loading || failure !== '') return loading;
            loading = loadChunk().then((chunk) => {
              const created = chunk?.create?.({ ...base, ...components });
              const component = created?.[name];
              if (typeof component !== 'function') {
                failure = `${name} missing`;
                return null;
              }
              Loaded = component;
              return component;
            }).catch((error) => {
              failure = String(error?.message ?? error);
              return null;
            }).finally(() => { loading = null; });
            return loading;
          };
          /** @param {any} props */
          const LazyView = (props) => {
            const [, rerender] = React.useState(0);
            start();
            React.useEffect(() => {
              let active = true;
              const pending = start();
              if (pending) pending.then(() => { if (active) rerender((/** @type {number} */ value) => value + 1); });
              return () => { active = false; };
            }, []);
            if (Loaded) return h(Loaded, props);
            if (failure !== '') {
              return h('div', { className: 'aim-view-loading', style: { padding: '32px 24px', color: colors.secondary, fontSize: '12px' } },
                `${t.loadFailed ?? '加载失败'}：${failure} `,
                h('button', {
                  type: 'button',
                  className: 'aim-btn',
                  onClick: () => {
                    failure = '';
                    const retry = start();
                    if (retry) {
                      void retry.then(() => rerender((/** @type {number} */ value) => value + 1));
                    } else {
                      rerender((/** @type {number} */ value) => value + 1);
                    }
                  },
                }, t.retry ?? 'Retry'));
            }
            return h('div', { className: 'aim-view-loading', style: { padding: '32px 24px', color: colors.secondary, fontSize: '12px' } },
              t.loading ?? '加载中…');
          };
          return LazyView;
        };
        const views = {
          LayersView: lazyView('LayersView', () => require.async('./client.view-layers.js')),
          OverviewView: lazyView('OverviewView', () => require.async('./client.view-overview.js')),
          DiagnosticsView: lazyView('DiagnosticsView', () => require.async('./client.view-diagnostics.js')),
          SettingsView: lazyView('SettingsView', () => require.async('./client.view-settings.js')),
        };
        const renderCards = loadedRenderCards.create({ ...base, ...components });
        const hooks = {
          ...renderCards,
          ...loadedHookSettings.create({ ...base, ...components }),
          ...loadedHookDiagnostics.create({ ...base, ...components }),
          ...loadedHookSkills.create({ ...base, ...components }),
          ...loadedHookMemory.create({ ...base, ...components }),
          ...loadedHookPanel.create({ ...base, ...components }),
          ...loadedHookKnowledge.create({ ...base, ...components }),
        };
        const dashboardConfirm = loadedDashboardConfirm.create({ ...base, ...components });
        const Dashboard = loadedDashboard.create({ ...base, ...components, ...views, ...hooks, ...dashboardConfirm }).Dashboard;
        clientCtx.slots.inject('sidebar.panellist', () => clientCtx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 45,
          label: () => t.nav,
        }, (/** @type {any} */ props) => h(components.PanelIcon, props)));

        clientCtx.slots.inject('main', () => clientCtx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, Dashboard));
      },
    };
  },
});
