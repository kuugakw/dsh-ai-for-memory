/**
 * AI for Memory — panel Dashboard composition.
 *
 * A package-local chunk of client.js. UI state and callbacks are injected
 * through create(deps) so this file never reads the entry factory scope
 * directly; the entry builds it only after every sibling chunk has arrived.
 */
window.__ModuleLoader__.load({
  id: 'dsh-ai-for-memory',
  chunk: 'client.dashboard.js',
  factory() {
    return {
      create(deps) {
        const { DiagnosticsView, LayersView, OverviewView, PanelIcon, React, SettingsView, apiBase, callApi, clipPreview, colors, currentPanelSessionId, formatBytes, formatTime, h, panelConfirmState, renderHitRateCard, renderSessionLogCard, requestPanelConfirm, styles, t, useDiagnosticsState, useKnowledgeState, useMemoryActions, usePanelShellState, useSettingsActions, useSettingsFormState, useSettingsPanelState, useSkillLibrary } = deps;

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
            if (panelConfirmState.active === listener) panelConfirmState.active = null;
          },
        };
        panelConfirmListenerRef.current = listener;
        panelConfirmState.listeners.add(listener);
        if (panelConfirmState.active === null) panelConfirmState.active = listener;
        return () => {
          panelConfirmState.listeners.delete(listener);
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
            panelConfirmState.active = panelConfirmListenerRef.current;
          }
        },
        onKeyDownCapture: () => {
          if (panelConfirmListenerRef.current !== null) {
            panelConfirmState.active = panelConfirmListenerRef.current;
          }
        },
        onMouseDown: (event) => {
          if (panelConfirmListenerRef.current !== null) {
            panelConfirmState.active = panelConfirmListenerRef.current;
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

        return { Dashboard };
      },
    };
  },
});
