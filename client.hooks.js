/**
 * AI for Memory — panel hooks and small render helpers.
 *
 * A package-local chunk of client.js. UI state and callbacks are injected
 * through create(deps) so this file never reads the entry factory scope
 * directly; the entry builds it only after every sibling chunk has arrived.
 */
window.__ModuleLoader__.load({
  id: 'dsh-ai-for-memory',
  chunk: 'client.hooks.js',
  factory() {
    return {
      create(deps) {
        const { Empty, React, badgeStyle, callApi, clipPreview, colors, currentPanelSessionId, formatBytes, formatTime, h, requestPanelConfirm, styles, t } = deps;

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

        return { renderSessionLogCard, renderHitRateCard, useSettingsFormState, useSettingsActions, useDiagnosticsState, useSkillLibrary, useMemoryActions, usePanelShellState, useSettingsPanelState, useKnowledgeState };
      },
    };
  },
});
