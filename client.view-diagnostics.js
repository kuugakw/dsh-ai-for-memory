/**
 * AI for Memory — panel diagnostics view.
 *
 * A package-local chunk of client.js. Dashboard locals arrive through props;
 * only the stable UI helpers come from create(deps).
 */
/** @type {any} */ (window).__ModuleLoader__.load({
  id: 'dsh-ai-for-memory',
  chunk: 'client.view-diagnostics.js',
  factory() {
    return {
      create(/** @type {import('./client.types').PanelViewDeps} */ deps) {
        const { Empty, callApi, colors, formatBytes, formatTime, h, styles, t } = deps;

function DiagnosticsView(/** @type {any} */ props) {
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
          diagHealthRows.map((/** @type {any} */ [label, value]) => h('div', {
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
            ...pluginHealthRows.slice().reverse().map((/** @type {any} */ row, /** @type {number} */ index) => h('div', {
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
          workerRows.map((/** @type {any} */ [label, value]) => h('div', {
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
          ...(injectionDiag.recent ?? []).slice().reverse().slice(0, 12).map((/** @type {any} */ row) => h('div', { key: `${row.turn}-${row.at}`, style: styles.row },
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
              ...(storageHealth.issues ?? []).slice(0, 30).map((/** @type {any} */ issue, /** @type {number} */ index) => h('div', {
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
            ...securityCheck.checks.map((/** @type {any} */ check) => h('div', {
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
            diagUsage.slice(0, 60).map((/** @type {any} */ row) => h('div', {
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
            diagConversations.map((/** @type {any} */ row) => h('label', {
              key: row.key,
              style: { display: 'flex', alignItems: 'center', gap: '7px', padding: '3px 0', borderTop: `1px solid ${colors.border}`, fontSize: '12px' },
            },
            h('input', {
              type: 'checkbox',
              checked: selectedConversations.has(row.key),
              onChange: (/** @type {any} */ event) => setSelectedConversations((/** @type {any} */ prev) => {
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
            diagAudit.slice(0, 60).map((/** @type {any} */ row, /** @type {number} */ index) => h('div', {
              key: `${row.at}:${index}`,
              style: { display: 'flex', gap: '7px', fontSize: '12px', padding: '3px 0', borderTop: `1px solid ${colors.border}` },
            },
            h('span', { style: { ...styles.mono, flex: '0 0 132px', color: colors.secondary } }, formatTime(row.at)),
            h('span', { style: { flex: '0 0 150px' } }, row.action),
            h('span', { style: { ...styles.mono, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: row.detail }, row.detail))))),
      h('details', { style: styles.card, },
        h('summary', { style: styles.summary }, t.diagCompare),
        h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
          h('select', { style: styles.input, value: snapshotCompare.left, onChange: (/** @type {any} */ event) => setSnapshotCompare((/** @type {any} */ prev) => ({ ...prev, left: event.target.value, result: null })) },
            h('option', { value: '' }, t.diagCompareLeft),
            (data?.snapshots ?? []).map((/** @type {any} */ row) => h('option', { key: row.snapshot_id, value: row.snapshot_id }, row.snapshot_id))),
          h('select', { style: styles.input, value: snapshotCompare.right, onChange: (/** @type {any} */ event) => setSnapshotCompare((/** @type {any} */ prev) => ({ ...prev, right: event.target.value, result: null })) },
            h('option', { value: '' }, t.diagCompareRight),
            (data?.snapshots ?? []).map((/** @type {any} */ row) => h('option', { key: row.snapshot_id, value: row.snapshot_id }, row.snapshot_id))),
          h('button', {
            type: 'button', className: 'aim-btn', style: styles.button,
            disabled: snapshotCompare.left === '' || snapshotCompare.right === '',
            onClick: async () => {
              try {
                const leftRow = (data?.snapshots ?? []).find((/** @type {any} */ row) => row.snapshot_id === snapshotCompare.left);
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
                setSnapshotCompare((/** @type {any} */ prev) => ({ ...prev, result, error: '' }));
              } catch (compareError) {
                setSnapshotCompare((/** @type {any} */ prev) => ({ ...prev, result: null, error: String(/** @type {any} */ (compareError)?.message ?? compareError) }));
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

        return { DiagnosticsView };
      },
    };
  },
});
