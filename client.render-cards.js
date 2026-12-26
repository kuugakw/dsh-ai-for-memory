/**
 * AI for Memory — panel render cards.
 *
 * A package-local chunk of client.js holding the two pure render helpers.
 * They receive all their data through arguments; shared UI tokens come from
 * create(deps).
 */
/** @type {any} */ (window).__ModuleLoader__.load({
  id: 'dsh-ai-for-memory',
  chunk: 'client.render-cards.js',
  factory() {
    return {
      create(/** @type {import('./client.types').PanelRenderCardDeps} */ deps) {
        const { Empty, badgeStyle, callApi, clipPreview, colors, formatTime, h, requestPanelConfirm, styles, t } = deps;

/** @param {any} args */
const renderSessionLogCard = (args) => {
  const {
    compact, sessionLogScan, sessionLogBusy, loadSessionLogs, goDiagnostics,
    sessionLogResult, sessionLogPreview, sessionLogRow,
  } = args;
        const scan = sessionLogScan;
        const logs = Array.isArray(scan?.logs) ? scan.logs : [];
        const unavailable = scan?.unavailable === true;
        const shallow = scan !== null && scan?.deep !== true;
        const actionable = logs.filter((/** @type {any} */ row) => row.status === 'corrupt' || row.status === 'unreadable'
          || (Array.isArray(row.anomalies) && row.anomalies.includes('torn-tail'))
          || (row.status === 'ok' && Array.isArray(row.anomalies) && row.anomalies.includes('oversized')));
        const brokenRows = logs.filter((/** @type {any} */ row) => row.status === 'corrupt' || row.status === 'unreadable'
          || (Array.isArray(row.anomalies) && row.anomalies.includes('torn-tail')));
        const oversizedRows = logs.filter((/** @type {any} */ row) => row.status === 'ok'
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
                visible.map((/** @type {any} */ row) => sessionLogRow(row))));
      };

/** @param {any} args */
const renderHitRateCard = (args) => {
  const {
    data, hitRateDetail, hitRateBusy, setHitRateDetail, setHitRateBusy, setNotice,
    selectedRoot, scope, panelSession, loadHitRate, refreshState,
  } = args;
  const scopeKind = typeof scope === 'string' ? scope : scope?.kind;
  return h('details', { style: styles.card, open: true },
        h('summary', { style: styles.summary }, t.hitRateTitle),
        h('p', { style: styles.hint }, t.hitRateSummary),
        h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', margin: '6px 0' } },
          h('button', {
            type: 'button', className: 'aim-btn', style: styles.button,
            disabled: hitRateBusy, onClick: () => void loadHitRate(),
          }, hitRateBusy ? '…' : t.hitRateRefresh),
          h('button', {
            type: 'button', className: 'aim-btn', style: { ...styles.button, color: colors.error },
            disabled: hitRateBusy || scopeKind === 'all',
            title: scopeKind === 'all' ? t.hitRateResetAllDisabled : undefined,
            onClick: async () => {
              if (!(await requestPanelConfirm(t.hitRateResetConfirm))) return;
              setHitRateBusy(true);
              try {
                const payload = await callApi('/hit-rate', {
                  method: 'POST',
                  body: {
                    root: selectedRoot,
                    scope: scopeKind === 'shared' ? 'shared' : scopeKind === 'all' ? 'all' : 'session',
                    session: panelSession,
                  },
                });
                setHitRateDetail(payload ?? null);
                if (typeof refreshState === 'function') void refreshState();
                setNotice({ kind: 'ok', text: t.hitRateResetDone });
              } catch (resetError) {
                setNotice({ kind: 'err', text: String(/** @type {any} */ (resetError)?.message ?? resetError) });
              } finally {
                setHitRateBusy(false);
              }
            },
          }, t.hitRateReset)),
        scopeKind === 'all' ? h('p', { style: styles.hint }, t.hitRateResetAllDisabled) : null,
        (() => {
          const detail = hitRateDetail;
          const summary = detail?.summary ?? data?.live?.hitRate ?? null;
          const kinds = summary?.kinds ?? {};
          /** @type {Record<string, string>} */
          const kindLabel = { cue: t.hitRateKindCue, error: t.hitRateKindError, write: t.hitRateKindWrite };
          const pct = (/** @type {number} */ value) => `${Math.round((Number(value) || 0) * 100)}%`;
          const signatureRows = detail?.signatures ?? [];
          const documentRows = detail?.docs ?? [];
          return h('div', null,
            h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '8px', margin: '8px 0' } },
              ...['cue', 'error', 'write'].map((kind) => {
                const attempts = Number(kinds?.[kind]?.attempts) || 0;
                const injected = Number(kinds?.[kind]?.injected) || 0;
                const suppressed = Number(kinds?.[kind]?.suppressed) || 0;
                return h('div', { key: kind, style: styles.tile },
                h('span', { style: styles.tileLabel }, kindLabel[kind] ?? kind),
                h('span', { style: styles.tileValue }, attempts > 0 ? pct(kinds?.[kind]?.deliveryRate ?? 0) : '—'),
                h('span', { style: styles.hint },
                  `${t.hitRateAttempts} ${attempts} · ${t.hitRateInjected} ${injected}`
                  + (suppressed > 0 ? ` · ${t.hitRateSuppressed} ${suppressed}` : '')));
              })),
            (() => {
              const counterfactual = detail?.counterfactual;
              const signature = counterfactual?.signature;
              const cold = counterfactual?.cold;
              const rate = (/** @type {number|null|undefined} */ value) => (value === null || value === undefined ? '—' : pct(value));
              return h('div', { style: { ...styles.hint, margin: '8px 0', display: 'flex', flexDirection: 'column', gap: '2px' } },
                h('span', null,
                  `${t.hitRateCounterfactual}: ${signature?.probes ?? 0} ${t.hitRateProbes}`
                  + ` · ${t.hitRateMisSuppression} ${rate(signature?.misSuppressionRate)}`
                  + (signature?.reliable === false ? `（${t.hitRateCounterfactualLowSample}）` : '')
                  + ` · ${t.hitRateColdRecovery} ${rate(cold?.recoveryRate)}`),
                h('span', { style: { opacity: 0.8 } }, t.hitRateCounterfactualHint));
            })(),
            h('h4', { style: { margin: '10px 0 4px' } }, `${t.hitRateSignatures} · ${summary?.signatures ?? signatureRows.length}`),
            signatureRows.length === 0
              ? h(Empty, { text: t.hitRateNoSigs })
              : h('div', { style: styles.list },
                ...signatureRows.slice(0, 30).map((/** @type {any} */ row) => h('div', { key: `${row.root ?? ''}:${row.key}`, style: styles.row },
                  h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
                    h('span', { style: badgeStyle(row.kind === 'error' ? 'fail' : 'pending') }, kindLabel[row.kind] ?? row.kind),
                    h('span', { style: { fontFamily: 'ui-monospace, monospace', fontSize: '11.5px' } }, clipPreview(row.key, 70)),
                    row.suppressedUntil ? h('span', { style: badgeStyle('pending') }, `${t.hitRatePaused} → ${formatTime(row.suppressedUntil)}`) : null),
                  h('div', { style: { ...styles.meta, marginTop: '2px' } },
                    `${t.hitRateAttempts} ${row.attempts} · ${t.hitRateInjected} ${row.injected} · ${t.hitRateRate} ${pct(row.deliveryRate)}`)))),
            h('h4', { style: { margin: '10px 0 4px' } }, `${t.hitRateDocs} · ${summary?.docs ?? documentRows.length}`),
            documentRows.length === 0
              ? h(Empty, { text: t.hitRateNoDocs })
              : h('div', { style: styles.list },
                ...documentRows.slice(0, 30).map((/** @type {any} */ row) => h('div', { key: `${row.root ?? ''}:${row.docId}`, style: styles.row },
                  h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
                    h('span', { style: { fontFamily: 'ui-monospace, monospace', fontSize: '11.5px' } }, row.docId),
                    row.cold ? h('span', { style: badgeStyle('fail') }, t.hitRateCold) : null),
                  h('div', { style: { ...styles.meta, marginTop: '2px' } },
                    `${t.hitRateRetrieved} ${row.retrieved} · ${t.hitRateInjected} ${row.injected} · ${t.hitRateDocRate} ${pct(row.deliveryRate)}`)))));
        })());
};

        return { renderSessionLogCard, renderHitRateCard };
      },
    };
  },
});
