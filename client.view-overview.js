/**
 * AI for Memory — panel overview view.
 *
 * A package-local chunk of client.js. Dashboard locals arrive through props;
 * only the stable UI helpers come from create(deps).
 */
/** @type {any} */ (window).__ModuleLoader__.load({
  id: 'dsh-ai-for-memory',
  chunk: 'client.view-overview.js',
  factory() {
    return {
      create(/** @type {import('./client.types').PanelViewDeps} */ deps) {
        const { Empty, badgeStyle, clipPreview, colors, formatTime, h, provenanceLabel, styles, t } = deps;

function OverviewView(/** @type {any} */ props) {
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
  const contextProfile = data?.contextProfile ?? null;
  const contextPolicy = contextProfile?.policy ?? {};
  const contextUsage = Number(contextPolicy.contextUsagePercent ?? data?.contextUsagePercent ?? 50);
  const contextKeepTurns = Number(contextPolicy.keepRecentTurns ?? data?.keepRecentTurns ?? 2);
  const contextPeriodicRounds = Number(contextPolicy.autoEveryRounds ?? data?.autoEveryRounds ?? 5);
  const contextProfileLabel = contextProfile
    ? (contextProfile.kind === 'local' ? t.contextProfileLocal : t.contextProfileCloud)
    : '';
  const contextPeriodicLabel = contextPeriodicRounds > 0
    ? t.overviewContextPeriodicEvery.replace('{n}', String(contextPeriodicRounds))
    : t.overviewContextPeriodicOff;
  return h('div', { className: 'aim-fade-up', style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
      h('section', { style: styles.card },
        h('div', { style: styles.overviewToolbar },
          h('span', { style: styles.overviewPill }, `● ${t.overviewLocalPill}`),
          data?.contextMeasuredPercent === null || data?.contextMeasuredPercent === undefined
            ? h('span', { style: styles.overviewPill }, `${t.overviewContextUsage}: —`)
            : h('span', { style: styles.overviewPill },
              `${t.overviewContextUsage}: ${Number(data.contextMeasuredPercent).toFixed(1)}% / `
                + `${contextUsage}%`),
          contextProfile
            ? h('span', { key: 'context-profile', style: styles.overviewPill },
              `${t.overviewContextProfile}: ${contextProfileLabel}`
              + (contextProfile.mode === 'local'
                ? ` · ${t.contextProfileForcedLocal}`
                : (contextProfile.mode === 'cloud' ? ` · ${t.contextProfileForcedCloud}` : '')))
            : null,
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
          statusPills.map((/** @type {any} */ text) => h('span', { key: text, style: styles.overviewPill }, text))),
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
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '10px' } }, layerTiles.map((/** @type {any} */ item) => h('button', {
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
            : h('div', { style: styles.list }, recentStaging.map((/** @type {any} */ row) => h('div', {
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
            : h('div', { style: styles.list }, (data.knowledge ?? []).slice(0, 3).map((/** @type {any} */ doc) => h('div', {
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
            onChange: (/** @type {any} */ event) => setOverviewQuery(event.target.value),
            onKeyDown: (/** @type {any} */ event) => { if (event.key === 'Enter') searchFromOverview(); },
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
          contextProfile
            ? t.overviewContextBehaviorProfileText
              .replace('{profile}', contextProfileLabel)
              .replace('{n}', String(contextUsage))
              .replace('{k}', String(contextKeepTurns))
              .replace('{periodic}', contextPeriodicLabel)
            : t.overviewContextBehaviorText
              .replace('{n}', String(contextUsage))
              .replace('{k}', String(contextKeepTurns)))),
      h('p', { style: { ...styles.hint, margin: 0 } },
        `${t.overviewGenerated}：${formatTime(data?.generatedAt)}`));
  }

        return { OverviewView };
      },
    };
  },
});
