/**
 * AI for Memory — panel settings hooks.
 *
 * A package-local chunk of client.js. State and callbacks are injected
 * through create(deps); this chunk returns only its own hooks.
 */
/** @type {any} */ (window).__ModuleLoader__.load({
  id: 'dsh-ai-for-memory',
  chunk: 'client.hooks-settings.js',
  factory() {
    return {
      create(/** @type {import('./client.types').PanelHookDeps} */ deps) {
        const { React, callApi, clipPreview, currentPanelSessionId, requestPanelConfirm, settingsMatch, settingsPayload, t } = deps;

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
    const [formEngineRuntime, setFormEngineRuntime] = React.useState('local');
    const [formEngineDockerImage, setFormEngineDockerImage] = React.useState('');
    const [formEngineDockerBinary, setFormEngineDockerBinary] = React.useState('llama-server');
    const [formEngineDockerRunArgs, setFormEngineDockerRunArgs] = React.useState('');
    const [formLocalModelsRoot, setFormLocalModelsRoot] = React.useState('');
    const [formLocalLlamaServer, setFormLocalLlamaServer] = React.useState('');
    const [formRounds, setFormRounds] = React.useState(5);
    const [formAutoSnapshot, setFormAutoSnapshot] = React.useState(true);
    const [formSnapshotEvery, setFormSnapshotEvery] = React.useState(5);
    const [formSnapshotMax, setFormSnapshotMax] = React.useState(10);
    const [formUsage, setFormUsage] = React.useState(50);
    const [formMaxTokens, setFormMaxTokens] = React.useState(60000);
    const [formContextModelMode, setFormContextModelMode] = React.useState('auto');
    const [formLocalContextUsagePercent, setFormLocalContextUsagePercent] = React.useState(85);
    const [formLocalContextMaxTokens, setFormLocalContextMaxTokens] = React.useState(0);
    const [formLocalContextAutoEveryRounds, setFormLocalContextAutoEveryRounds] = React.useState(0);
    const [formLocalContextKeepRecentTurns, setFormLocalContextKeepRecentTurns] = React.useState(4);
    const [formLocalContextKeepRecentSteps, setFormLocalContextKeepRecentSteps] = React.useState(6);
    const [formLocalContextRestoreMaxChars, setFormLocalContextRestoreMaxChars] = React.useState(24000);
    const [formLocalContextRestoreReasoningChars, setFormLocalContextRestoreReasoningChars] = React.useState(4000);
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
    const [formTriggerTopic, setFormTriggerTopic] = React.useState(true);
    const [formAutoCaptureExplicit, setFormAutoCaptureExplicit] = React.useState(true);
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
  const [formResetsPerTurn, setFormResetsPerTurn] = React.useState(0);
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
    const [formRagFusion, setFormRagFusion] = React.useState('rrf');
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
      formEngineRuntime, setFormEngineRuntime,
      formEngineDockerImage, setFormEngineDockerImage,
      formEngineDockerBinary, setFormEngineDockerBinary,
      formEngineDockerRunArgs, setFormEngineDockerRunArgs,
      formLocalModelsRoot, setFormLocalModelsRoot, formLocalLlamaServer,
      setFormLocalLlamaServer, formRounds, setFormRounds,
      formAutoSnapshot, setFormAutoSnapshot, formSnapshotEvery,
      setFormSnapshotEvery, formSnapshotMax, setFormSnapshotMax,
      formUsage, setFormUsage, formMaxTokens,
      setFormMaxTokens, formToolsMode, setFormToolsMode, formEnabledTools, setFormEnabledTools,
      formContextModelMode, setFormContextModelMode,
      formLocalContextUsagePercent, setFormLocalContextUsagePercent,
      formLocalContextMaxTokens, setFormLocalContextMaxTokens,
      formLocalContextAutoEveryRounds, setFormLocalContextAutoEveryRounds,
      formLocalContextKeepRecentTurns, setFormLocalContextKeepRecentTurns,
      formLocalContextKeepRecentSteps, setFormLocalContextKeepRecentSteps,
      formLocalContextRestoreMaxChars, setFormLocalContextRestoreMaxChars,
      formLocalContextRestoreReasoningChars, setFormLocalContextRestoreReasoningChars,
      formDisabledFeatures, setFormDisabledFeatures,
      formPrefetchEnabled, setFormPrefetchEnabled, formPrefetchDocs,
      setFormPrefetchDocs, formPrefetchContexts, setFormPrefetchContexts,
      formPrefetchMiB, setFormPrefetchMiB, formTriggerCue,
      setFormTriggerCue, formTriggerError, setFormTriggerError,
      formTriggerWrite, setFormTriggerWrite, formTriggerTopic, setFormTriggerTopic,
      formAutoCaptureExplicit, setFormAutoCaptureExplicit, formTriggerMaxHits,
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
      formRagFusion, setFormRagFusion,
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

function useSettingsActions(/** @type {any} */ {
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
    setEngineModeBusy,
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
      formLocalModelsRoot,
      formLocalLlamaServer,
      formExternalBase,
      formExternalModel,
      formExternalTimeout,
      formEmbedBase,
      formEmbedModel,
      formRerankBase,
      formRerankModel,
      formExternalKey,
      formEmbedKey,
      formRerankKey,
      formNetworkEnabled,
      formNetworkAuto,
      formNetworkAutoInterval,
      formNetworkRole,
      formNetworkRemote,
      formNetworkGroup,
      formNetworkPaths,
      setFormEngineRuntime,
      setFormEmbedKey,
      setFormExternalKey,
      setFormMcpToken,
      setFormExternalApiToken,
      setFormExternalApiReadToken,
      setFormNetworkPaths,
      setFormRerankKey,

      setFormEmbedBase,
      setFormEmbedModel,
      setFormEnginePreferredChat,
      setFormRerankBase,
      setFormRerankModel,
    } = formState;
    const saveConfig = async () => {
      setSaving(true);
      setNotice(null);
      const body = settingsPayload(formState);
      // The config editor reconciles the profile before /config resolves, so
      // the next state read normally shows the new values. Poll briefly anyway:
      // a slow reload must not leave the panel displaying stale settings.
      const configMatches = (/** @type {any} */ payload) => Boolean(payload)
        && settingsMatch(payload, body)
        && (body.mcpEnabled !== true || payload.mcpHasToken === true);
      // Send only what actually changed. A full body would rewrite every
      // default into config.json, and after a failed /state read it would
      // write 98 defaults over the user's real settings. `root` and
      // `directoryName` always travel together with a rename.
      const snapshot = data ?? null;
      /** @type {Record<string, any>} */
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
        setFormExternalApiToken('');
        setFormExternalApiReadToken('');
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
        setNotice({ kind: 'err', text: `${t.saveFailed}: ${String(/** @type {any} */ (saveError)?.message ?? saveError)}` });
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
        setNotice({ kind: 'err', text: `${t.localPathsFailed}: ${String(/** @type {any} */ (pathError)?.message ?? pathError)}` });
      } finally {
        setLocalPathsBusy(false);
      }
    };

    /**
     * Fast runtime choice from the settings pages: save only engineRuntime so
     * switching mode does not rewrite unrelated settings. The server treats
     * local/isolated/docker as one canonical launch mode.
     */
    const saveEngineQuickMode = async (/** @type {any} */ mode) => {
      const runtime = mode === 'docker' ? 'docker' : (mode === 'isolated' ? 'isolated' : 'local');
      const next = { engineRuntime: runtime };
      setEngineModeBusy(mode);
      setNotice(null);
      try {
        await callApi('/config', { method: 'POST', body: next });
        setFormEngineRuntime(runtime);
        markSettingsSaved(['formEngineRuntime']);
        setNotice({
          kind: 'ok',
          text: runtime === 'docker' ? t.engineModeDockerSaved
            : (runtime === 'isolated' ? t.engineModeIsolatedSaved : t.engineModeLocalSaved),
        });
        await load('');
      } catch (modeError) {
        setNotice({ kind: 'err', text: `${t.engineModeSaveFailed}: ${String(/** @type {any} */ (modeError)?.message ?? modeError)}` });
      } finally {
        setEngineModeBusy('');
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
        setExternalStatus(`${t.externalFail}: ${String(/** @type {any} */ (error)?.message ?? error)}`);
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
        setNotice({ kind: 'err', text: `${t.mcpRotateFailed}：${String(/** @type {any} */ (error)?.message ?? error)}` });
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
        setNotice({ kind: 'err', text: `${t.networkFailed}: ${String(/** @type {any} */ (error)?.message ?? error)}` });
      } finally {
        setNetworkBusy(false);
      }
    };
    const runNetwork = async (/** @type {any} */ action) => {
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
        setNotice({ kind: 'err', text: `${t.networkFailed}: ${String(/** @type {any} */ (error)?.message ?? error)}` });
      } finally {
        setNetworkBusy(false);
      }
    };
    const toggleNetworkPath = (/** @type {any} */ id) => {
      setFormNetworkPaths((/** @type {any} */ current) => (current.includes(id)
        ? current.filter((/** @type {any} */ item) => item !== id)
        : [...current, id]));
    };
    /** Build/refresh the RAG index for the currently visible scope. */
    const buildRag = async (full = false, target = 'knowledge') => {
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
            target: target === 'context' ? 'context' : 'knowledge',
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
          const next = {
            built: true,
            docs: payload.docs ?? payload.indexed ?? 0,
            considered: payload.considered ?? payload.docs ?? payload.indexed ?? 0,
            truncated: payload.truncated ?? 0,
            deduped: payload.deduped ?? 0,
            dim: payload.dim ?? 0,
            model: payload.model ?? '',
            built_at: payload.built_at ?? '',
          };
          if (target === 'context') {
            setRagIndex((/** @type {any} */ prev) => ({ ...prev, context: next }));
            setNotice({
              kind: 'ok',
              text: `${full ? t.contextRagFullBuilt : t.contextRagBuilt} ${payload.indexed ?? payload.docs ?? 0} 条`,
            });
          } else {
            setRagIndex((/** @type {any} */ prev) => ({ ...next, context: prev?.context }));
            const capped = Number(payload.truncated) > 0
              ? `；${t.ragConsidered} ${payload.considered ?? 0} 篇，${t.ragTruncated} ${payload.truncated} 篇`
              : '';
            setNotice({
              kind: 'ok',
              text: `${full ? t.ragFullBuilt : t.ragBuilt} ${payload.indexed ?? payload.docs ?? 0} 篇${capped}`,
            });
          }
          load(selectedRoot, scope);
        } else {
          setNotice({ kind: 'err', text: `${t.ragBuildFail}: ${payload?.error ?? ''}` });
        }
      } catch (error) {
        setNotice({ kind: 'err', text: `${t.ragBuildFail}: ${String(/** @type {any} */ (error)?.message ?? error)}` });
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
    const saveLocalKind = async (/** @type {any} */ model, /** @type {any} */ kind) => {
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
        setNotice({ kind: 'err', text: String(/** @type {any} */ (kindError)?.message ?? kindError) });
      } finally {
        setLocalModelBusy('');
      }
    };

    const saveLocalCtx = async (/** @type {any} */ model) => {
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
        setNotice({ kind: 'err', text: String(/** @type {any} */ (ctxError)?.message ?? ctxError) });
      } finally {
        setLocalModelBusy('');
      }
    };

    const stopLocalEngine = async (/** @type {any} */ model) => {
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
        setNotice({ kind: 'err', text: `${t.localModelStopFailed}: ${String(/** @type {any} */ (stopError)?.message ?? stopError)}` });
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
        setNotice({ kind: 'err', text: `${t.retentionFailed}: ${String(/** @type {any} */ (cleanupError)?.message ?? cleanupError)}` });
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
        setCloudNotice({ kind: 'err', text: `${t.apiLoadFailed}: ${String(/** @type {any} */ (error)?.message ?? error)}` });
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

    const selectCloudModel = async (/** @type {any} */ provider, /** @type {any} */ model) => {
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
        setCloudNotice({ kind: 'err', text: `${t.apiSelectFailed}: ${String(/** @type {any} */ (error)?.message ?? error)}` });
      } finally {
        setCloudBusy(false);
      }
    };
    const saveCloudLimit = async (/** @type {any} */ row, /** @type {any} */ patch) => {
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
        setCloudModels((/** @type {any} */ rows) => rows.map((/** @type {any} */ item) => (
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
        setCloudNotice({ kind: 'err', text: `${t.apiSaveFailed}: ${String(/** @type {any} */ (error)?.message ?? error)}` });
      } finally {
        setCloudBusy(false);
      }
    };

    const saveCloudProvider = async () => {
      setCloudBusy(true);
      setCloudNotice(null);
      try {
        const models = cloudDraft.models.split(/[\n,]/).map((/** @type {any} */ item) => item.trim()).filter(Boolean);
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
        setCloudNotice({ kind: 'err', text: `${t.apiSaveFailed}: ${String(/** @type {any} */ (error)?.message ?? error)}` });
      } finally {
        setCloudBusy(false);
      }
    };
    const testCloudProvider = async () => {
      setCloudBusy(true);
      setCloudNotice(null);
      try {
        const models = cloudDraft.models.split(/[\n,]/).map((/** @type {any} */ item) => item.trim()).filter(Boolean);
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
        setCloudNotice({ kind: 'err', text: String(/** @type {any} */ (error)?.message ?? error) });
      } finally {
        setCloudBusy(false);
      }
    };
    const removeCloudProvider = async (/** @type {any} */ provider) => {
      if (!(await requestPanelConfirm(t.apiDeleteConfirm))) return;
      setCloudBusy(true);
      setCloudNotice(null);
      try {
        await callApi('/cloud-providers', { method: 'POST', body: { action: 'remove', provider } });
        await loadCloudProviders();
      } catch (error) {
        setCloudNotice({ kind: 'err', text: `${t.apiSaveFailed}: ${String(/** @type {any} */ (error)?.message ?? error)}` });
      } finally {
        setCloudBusy(false);
      }
    };





    const applyLocalModel = async (/** @type {any} */ category, /** @type {any} */ model) => {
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
      const fill = (/** @type {any} */ baseUrl, /** @type {any} */ modelName) => {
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
          setNotice({ kind: 'err', text: `${t.localModelStartFailed}: ${String(/** @type {any} */ (error)?.message ?? error)}` });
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
            extraArgs: llamaExtra.split(/\r?\n/).map((/** @type {any} */ line) => line.trim()).filter(Boolean),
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
        setNotice({ kind: 'err', text: `${t.llamaSaveFailed}: ${String(/** @type {any} */ (llamaError)?.message ?? llamaError)}` });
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
        setNotice({ kind: 'err', text: `${t.localModelStartFailed}: ${String(/** @type {any} */ (startError)?.message ?? startError)}` });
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
        setNotice({ kind: 'err', text: `${t.localModelStopFailed}: ${String(/** @type {any} */ (stopError)?.message ?? stopError)}` });
      } finally {
        setLocalModelBusy('');
      }
    };




    return {
      saveConfig,
      saveLocalPaths,
      saveEngineQuickMode,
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

        return { useSettingsFormState, useSettingsActions };
      },
    };
  },
});
