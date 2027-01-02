/**
 * Dashboard state API routes.
 *
 * Registered by installApi(); handlers receive the shared api context.
 */
import { PREFIX, currentRequestSessionId, storageSummaryCached } from './api-core.js';

import path from 'node:path';
import { isSessionKey, sessionKey, shortSessionId } from './scopes.js';
import { recentSessionId } from './activity.js';
import { buildUiState } from './ui-state.js';
import { createScopes } from './memory-context.js';
import { listRootRows, resolveRegisteredRoot, samePath } from './registry.js';
import { defaultMemoryDirIgnoreStatus } from './gitignore.js';
import { normalizeExternal } from './external.js';
import { embeddingIdentity, ragModeStatus, ragStats, sameEmbeddingSpace } from './rag.js';
import { CONTEXT_RAG_DIR } from './context-rag.js';
import { readSyncConfig } from './git-sync.js';
import { RETRIEVAL_DEFAULTS } from './retrieval-defaults.js';
import { listLocalModelsCached } from './model-catalog.js';
import { autoStartSkips, localEngineStatus, missingLocalEngineKinds, waitForLocalAdoption } from './local-engine.js';
import { MCP_PATH } from './mcp.js';
import { zstdAvailable } from './session-repair.js';

import { formatPressure, usagePercentOf } from './pressure.js';
import { hitRateStats } from './hit-rate.js';
import { latencyStats } from './latency.js';
import { injectionStats } from './injection-metrics.js';
import { citationStats } from './citation-metrics.js';
import { cacheHitStats } from './store-core.js';
import { hotPrefetchStatus } from './prefetch.js';
import { startKnowledgePrewarmIfIdle, waitForKnowledgePrewarm } from './knowledge-prewarm.js';
import { listUserLayer, resolveUserProfiles, userLayerStats } from './user-profile.js';
import { effectivePluginConfig, localModelRouting } from './model-routing.js';
import { resolveContextProfile } from './context-model-profile.js';
import { CORE_TOOL_NAMES, MEMORY_TOOL_NAMES } from './tool-names.js';

/**
 * Find the registered memory root that owns one session. The panel may open
 * with only `session=<id>` and no `root`; defaulting to the newest root would
 * show another workspace's contexts/storage.
 *
 * @param {any[]} roots
 * @param {string} session
 * @param {any} config
 * @param {any} [deps]
 * @returns {string|null}
 */
function rootForSession(roots, session, config, deps = {}) {
  if (typeof session !== 'string' || session.trim() === '') return null;
  for (const row of roots) {
    if (!row || typeof row.root !== 'string' || row.root === '') continue;
    try {
      const scopes = createScopes(row.root, config, deps);
      if (scopes.resolve(session) !== null) return row.root;
    } catch {
      // A missing/invalid root must not prevent the remaining roots from being
      // considered.
    }
  }
  return null;
}

/**
 * @param {(routePath: string, handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => any, options?: any) => any} register
 * @param {any} api
 */
export function registerStateRoutes(register, api) {
  const { deps, ZERO_COUNTS, sendJson, rowVisibleTo, currentScopeKey, requireSessionAccess, sessionRow, fixedRoots } = api;
    register(`${PREFIX}/state`, async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      const url = new URL(request.url ?? '/', 'http://localhost');
      const roots = listRootRows(deps.registryDir, deps.config.root);
      const requestedRoot = url.searchParams.get('root');
      const requestedSession = String(url.searchParams.get('session') ?? '').trim();
      const sessionHint = requestedSession || currentRequestSessionId() || recentSessionId(deps.runtime) || '';
      const selected = requestedRoot !== null
        ? resolveRegisteredRoot(requestedRoot, deps.registryDir, fixedRoots())
        : (rootForSession(roots, sessionHint, deps.config, deps)
          ?? resolveRegisteredRoot(undefined, deps.registryDir, fixedRoots()));
      // The panel's first render must already see engines adopted from the
      // previous plugin process, not an empty list that invites a second start.
      await waitForLocalAdoption();
      // Activation starts a background snapshot build for large cold roots.
      // Let the panel's first read use that snapshot instead of racing the
      // worker with a duplicate synchronous cold scan.
      if (selected !== null) {
        // Activation prewarms at most three registered roots. If the panel
        // selects another large cold root, start the same bounded worker on
        // demand instead of falling back to a duplicate synchronous scan.
        if (deps.config.prefetchEnabled !== false) startKnowledgePrewarmIfIdle(selected);
        await waitForKnowledgePrewarm(selected);
      }
      const selectedRow = selected === null
        ? null
        : /** @type {any[]} */ (roots).find((row) => samePath(row.root, selected)) ?? null;
      const inferredWorkspace = selected !== null
        && path.basename(selected) === deps.config.directoryName
        ? path.dirname(selected)
        : '';
      const gitignore = selected === null || selectedRow?.fixed === true
        ? null
        : defaultMemoryDirIgnoreStatus(
          selected,
          selectedRow?.workspace ?? inferredWorkspace,
          deps.config.directoryName,
        );
      const effectiveConfig = effectivePluginConfig(deps.config);
      // One snapshot of the disk/lifecycle state for the three related fields.
      const localModels = listLocalModelsCached('', 5000, deps.config.localModelsRoot);
      const localEngines = localEngineStatus();
      const localEngineSkips = autoStartSkips();
      const missingLocalEngines = missingLocalEngineKinds(localModels, localEngines);
      const base = {
        ok: true,
        generatedAt: new Date().toISOString(),
        // Registration failures are recorded at activation time; without this
        // the panel shows a working plugin that silently lost its tools.
        pluginHealth: Array.isArray(deps.runtime?.health) ? deps.runtime.health.slice(-20) : [],
        roots,
        gitignore,
        storage: selected ? storageSummaryCached(selected) : null,
        fixedRoot: deps.config.root ?? '',
        directoryName: deps.config.directoryName,
        mode: deps.config.autoEnabled ? 'auto' : 'manual',
        autoEnabled: deps.config.autoEnabled,
        autoEveryRounds: deps.config.autoEveryRounds,
        // Local engine lifecycle: manual (panel only), always, or per-turn.
        engineLifecycle: ['manual', 'always', 'turn'].includes(deps.config.engineLifecycle)
          ? deps.config.engineLifecycle : 'manual',
        enginePreferredEmbedding: deps.config.enginePreferredEmbedding ?? '',
        enginePreferredRerank: deps.config.enginePreferredRerank ?? '',
        enginePreferredChat: deps.config.enginePreferredChat ?? '',
        engineStartCount: Number.isInteger(deps.config.engineStartCount)
          ? deps.config.engineStartCount : 1,
        engineStartupTimeoutMs: Number.isInteger(deps.config.engineStartupTimeoutMs)
          ? deps.config.engineStartupTimeoutMs : 120000,
        engineRuntime: deps.config.engineRuntime === 'docker'
          ? 'docker' : (deps.config.engineRuntime === 'isolated' ? 'isolated' : 'local'),
        engineDockerImage: deps.config.engineDockerImage ?? '',
        engineDockerBinary: deps.config.engineDockerBinary || 'llama-server',
        engineDockerRunArgs: Array.isArray(deps.config.engineDockerRunArgs)
          ? deps.config.engineDockerRunArgs : [],
        // Library index/vector cache budget (llama.cpp retrieval). These were
        // test hooks only; the panel now shows the same values it saves.
        libraryCacheBytes: Number.isInteger(deps.config.libraryCacheBytes)
          ? deps.config.libraryCacheBytes : 64 * 1024 * 1024,
        libraryCacheMinEntries: Number.isInteger(deps.config.libraryCacheMinEntries)
          ? deps.config.libraryCacheMinEntries : 1,
        libraryCacheMinBytes: Number.isInteger(deps.config.libraryCacheMinBytes)
          ? deps.config.libraryCacheMinBytes : 0,
        localModelsRoot: deps.config.localModelsRoot ?? '',
        localLlamaServer: deps.config.localLlamaServer ?? '',
        // Automatic snapshots are independent from automatic tidying.
        autoSnapshot: deps.config.autoSnapshot !== false,
        autoSnapshotEvery: deps.config.autoSnapshotEvery ?? 5,
        autoSnapshotMax: deps.config.autoSnapshotMax ?? 10,
        contextUsagePercent: deps.config.contextUsagePercent ?? 50,
        contextMaxTokens: deps.config.contextMaxTokens ?? 60000,
        contextModelMode: deps.config.contextModelMode === 'cloud' || deps.config.contextModelMode === 'local'
          ? deps.config.contextModelMode : 'auto',
        localContextUsagePercent: deps.config.localContextUsagePercent ?? 85,
        localContextMaxTokens: deps.config.localContextMaxTokens ?? 0,
        localContextAutoEveryRounds: deps.config.localContextAutoEveryRounds ?? 0,
        localContextKeepRecentTurns: deps.config.localContextKeepRecentTurns ?? 4,
        localContextKeepRecentSteps: deps.config.localContextKeepRecentSteps ?? 6,
        localContextRestoreMaxChars: deps.config.localContextRestoreMaxChars ?? 24000,
        localContextRestoreReasoningChars: deps.config.localContextRestoreReasoningChars ?? 4000,
        toolsMode: deps.config.toolsMode === 'full' ? 'full' : 'core',
        enabledTools: Array.isArray(deps.config.enabledTools) ? deps.config.enabledTools : null,
        disabledFeatures: Array.isArray(deps.config.disabledFeatures) ? deps.config.disabledFeatures : [],
        effectiveTools: (Array.isArray(deps.config.enabledTools)
          ? deps.config.enabledTools
          : (deps.config.toolsMode === 'full' ? MEMORY_TOOL_NAMES : CORE_TOOL_NAMES))
          .filter((/** @type {any} */ name) => !(Array.isArray(deps.config.disabledFeatures) ? deps.config.disabledFeatures : []).includes(name)),
        toolNames: MEMORY_TOOL_NAMES,
        coreToolNames: CORE_TOOL_NAMES,
        workerMode: deps.config.workerMode === 'off' || deps.config.workerMode === 'max'
          ? deps.config.workerMode
          : 'auto',
        // Hot-layer prefetch: the panel shows the on/off switch and the budget
        // so it can be tuned without editing the plugin config by hand.
        prefetchEnabled: deps.config.prefetchEnabled !== false,
        prefetchMaxDocs: deps.config.prefetchMaxDocs ?? 24,
        prefetchMaxContexts: deps.config.prefetchMaxContexts ?? 2,
        prefetchMaxBytes: deps.config.prefetchMaxBytes ?? 8 * 1024 * 1024,
        // Deterministic read triggers: cue in the request, a failed step, and a
        // pending write (conventions filed under the file about to change).
        triggerOnCue: deps.config.triggerOnCue !== false,
        triggerOnError: deps.config.triggerOnError !== false,
        triggerOnWrite: deps.config.triggerOnWrite !== false,
        triggerMaxHits: deps.config.triggerMaxHits ?? 3,
        triggerBudgetChars: deps.config.triggerBudgetChars ?? 480,
        defaultPublic: deps.config.defaultPublic === true,
        topicalClear: deps.config.topicalClear !== false,
        similarityThreshold: deps.config.similarityThreshold,
        keepRecentTurns: deps.config.keepRecentTurns,
        keepRecentSteps: deps.config.keepRecentSteps ?? 3,
        maxClearTurns: deps.config.maxClearTurns ?? 8,
        minClearChars: deps.config.minClearChars ?? 200,
        maxClearChars: deps.config.maxClearChars ?? 120000,
        maxContentChars: deps.config.maxContentChars ?? 30000,
        maxSnapshotBytes: deps.config.maxSnapshotBytes ?? 262144,
        maxMemoryExportBytes: deps.config.maxMemoryExportBytes ?? 67108864,
        defaultTopK: deps.config.defaultTopK ?? RETRIEVAL_DEFAULTS.topK,
        // These five are read back by the panel's settings form. They used to
        // live only in the MemoryScopes options below, so the form always saw
        // its initializer and any save silently reset a non-default value.
        recencyWeight: deps.config.recencyWeight,
        recencyGapFill: deps.config.recencyGapFill,
        bm25K1: deps.config.bm25K1,
        bm25B: deps.config.bm25B,
        ttlDays: deps.config.ttlDays,
        queryExpand: deps.config.queryExpand !== false,
        localRerank: deps.config.localRerank === true,
        llmRewrite: deps.config.llmRewrite === true,
        maxContextChars: deps.config.maxContextChars ?? 30000,
        reviewHighRiskOnly: deps.config.reviewHighRiskOnly !== false,
        autoKnowledge: deps.config.autoKnowledge !== false,
        knowledgeReviewQueue: deps.config.knowledgeReviewQueue === true,
        autoKnowledgeLimit: deps.config.autoKnowledgeLimit ?? 10,
        autoDecisionLog: deps.config.autoDecisionLog !== false,
        stagingRetentionDays: deps.config.stagingRetentionDays ?? 30,
        contextRetentionDays: deps.config.contextRetentionDays ?? 0,
        decisionRetentionDays: deps.config.decisionRetentionDays ?? 0,
        autoDecisionRetentionDays: deps.config.autoDecisionRetentionDays ?? 30,
        backupRetentionDays: deps.config.backupRetentionDays ?? 0,
        requestAnchor: deps.config.requestAnchor !== false,
        userProfileInject: deps.config.userProfileInject === true,
        userProfileInjectChars: deps.config.userProfileInjectChars ?? 400,
        userProfileDefaultScope: deps.config.userProfileDefaultScope === 'shared' ? 'shared' : 'session',
        restoreMaxChars: deps.config.restoreMaxChars ?? 12000,
        restoreReasoningChars: deps.config.restoreReasoningChars ?? 2000,
        // Runtime knobs that used to be config-only (the panel now edits them).
        memoryTrigger: deps.config.memoryTrigger !== false,
        contextResetCooldownSteps: deps.config.contextResetCooldownSteps ?? 20,
        contextResetsPerTurn: deps.config.contextResetsPerTurn ?? 3,
        contextExternalTimeoutMs: deps.config.contextExternalTimeoutMs ?? 20000,
        contextRawBudgetBytes: deps.config.contextRawBudgetBytes ?? 524288,
        sweepGraceDays: deps.config.sweepGraceDays ?? 7,
        sweepMax: deps.config.sweepMax ?? 50,
        redactSecrets: deps.config.redactSecrets !== false,
        // External model endpoint (never the API key) so the panel can show and
        // edit the address without keeping a secret in the browser.
        externalBaseUrl: deps.config.externalBaseUrl ?? '',
        externalModel: deps.config.externalModel ?? '',
        externalTimeoutMs: deps.config.externalTimeoutMs ?? 60000,
        externalEmbedBaseUrl: effectiveConfig.externalEmbedBaseUrl ?? '',
        externalEmbedModel: effectiveConfig.externalEmbedModel ?? '',
        externalRerankBaseUrl: effectiveConfig.externalRerankBaseUrl ?? '',
        externalRerankModel: effectiveConfig.externalRerankModel ?? '',
        configuredExternalEmbedBaseUrl: deps.config.externalEmbedBaseUrl ?? '',
        configuredExternalEmbedModel: deps.config.externalEmbedModel ?? '',
        configuredExternalRerankBaseUrl: deps.config.externalRerankBaseUrl ?? '',
        configuredExternalRerankModel: deps.config.externalRerankModel ?? '',
        localModelRouting: localModelRouting(deps.config),
        // User-provided model folders inside the plugin. These are manifests for
        // local API servers; the plugin never loads model weights itself. Scan
        // once: the reminder and the two payload fields share the same snapshot.
        localModels,
        localEngines,
        // Why a runnable model was not auto-started (for example a usable
        // configured embedding endpoint already answers). The panel shows this
        // next to the model so "engine never starts" has a visible reason.
        localEngineSkips,
        // A reminder, not an auto-start: the panel must not spawn a model just
        // because it exists on disk. Empty string means "nothing to say", which
        // also clears the reminder after the user starts the engine.
        localEngineReminder: missingLocalEngines.length === 0
          ? ''
          : `检测到 ${missingLocalEngines
            .map((kind) => (kind === 'rerank' ? 'Rerank' : 'Embedding')).join(' / ')}`
            + ' 模型，但还没有开启模型；到「设置 → 模型」启动。',
        // Device-local Git sync settings. No network action runs unless enabled.
        network: selected ? readSyncConfig(selected) : null,
        // Cloud keys never leave the host: the panel only learns whether one is
        // stored, so a saved token cannot be read back from the browser.
        externalHasApiKey: (deps.config.externalApiKey ?? '') !== '',
        externalEmbedHasApiKey: (deps.config.externalEmbedApiKey ?? '') !== '',
        externalRerankHasApiKey: (deps.config.externalRerankApiKey ?? '') !== '',
        // Per-layer mode: false = deterministic (offline), true = external model.
        archiveExternal: deps.config.archiveExternal === true,
        knowledgeExternal: deps.config.knowledgeExternal === true,
        contextExternal: deps.config.contextExternal === true,
        // Knowledge storage backend: 'json' files (default) or 'sqlite'.
        knowledgeBackend: deps.config.knowledgeBackend ?? 'json',
        // Memory-root storage. Network means an OS-mounted SMB/NFS share with
        // the longer stale window; the root path itself stays a normal path.
        storageBackend: deps.config.storageBackend ?? 'local',
        networkRoot: /^[\\/]{2}/.test(String(deps.config.root ?? '').trim()),
        networkLockStaleMs: deps.config.networkLockStaleMs ?? 60000,
        networkLockTimeoutMs: deps.config.networkLockTimeoutMs ?? 30000,
        // RAG mount switch (manual): the index is built by /rag/index or the
        // action=index tool; this only decides whether search uses it.
        ragMount: effectiveConfig.ragMount === true,
        ragMountConfigured: deps.config.ragMount === true,
        retrievalMode: effectiveConfig.retrievalMode,
        retrievalModeConfigured: deps.config.retrievalMode,
        retrievalModes: effectiveConfig.retrievalModes,
        retrievalOverrides: deps.config.retrievalOverrides ?? {},
        ragMode: effectiveConfig.ragMode,
        ragModeConfigured: deps.config.ragMode,
        // MCP egress: the endpoint is on the same loopback listener as the panel.
        mcpEnabled: deps.config.mcpEnabled === true,
        capabilityExport: deps.config.capabilityExport === true,
        capabilityForget: deps.config.capabilityForget === true,
        capabilityRepair: deps.config.capabilityRepair === true,
        allowLocalValidatorWrite: deps.config.allowLocalValidatorWrite === true,
        capabilityMcp: deps.config.capabilityMcp === true,
        capabilityApi: deps.config.capabilityApi === true,
        mcpTools: Array.isArray(deps.config.mcpTools) ? deps.config.mcpTools : [],
        mcpPath: MCP_PATH,
        mcpHasToken: (deps.mcpToken ?? deps.config.mcpToken ?? '') !== '',
        mcpTokenFile: deps.mcpTokenFile ?? '',
        // External NAS API: the panel only needs the non-secret switch/bind
        // state; the token is reported as present/absent, never echoed.
        externalApiEnabled: deps.config.externalApiEnabled === true,
        externalApiHost: deps.config.externalApiHost ?? '127.0.0.1',
        externalApiPort: deps.config.externalApiPort ?? 8765,
        externalApiAllowRemote: deps.config.externalApiAllowRemote === true,
        externalApiAllowWrites: deps.config.externalApiAllowWrites === true,
        capabilityExternalApi: deps.config.capabilityExternalApi === true,
        externalApiHasToken: (deps.externalApiToken ?? deps.config.externalApiToken ?? '') !== '',
        externalApiTokenFile: deps.externalApiTokenFile ?? '',
        externalApiAllowedRoots: Array.isArray(deps.config.externalApiAllowedRoots)
          ? deps.config.externalApiAllowedRoots
          : [],
        externalApiReadRoots: Array.isArray(deps.config.externalApiReadRoots)
          ? deps.config.externalApiReadRoots
          : [],
        externalApiCategory: deps.config.externalApiCategory ?? '',
        externalApiReadCategory: deps.config.externalApiReadCategory ?? '',
        externalApiMaxTopK: deps.config.externalApiMaxTopK ?? 50,
        externalApiReadMaxTopK: deps.config.externalApiReadMaxTopK ?? 50,
        // Both models are mandatory for RAG: embedding indexes, rerank reorders.
        ragModelsReady: ragModeStatus(effectiveConfig, effectiveConfig.ragMode).ready,
        ragModelsMissing: ragModeStatus(effectiveConfig, effectiveConfig.ragMode).missing,
        sessionRepairAvailable: zstdAvailable(),
        sessionRepairNeed: 'Node 22.15+',
      };
      if (selected === null) {
        sendJson(response, 200, {
          ...base,
          selectedRoot: null,
          scope: 'session',
          sessionUnknown: true,
          currentSessionId: currentRequestSessionId() || recentSessionId(deps.runtime),
          selectedSession: null,
          sessions: [],
          sessionsTotal: 0,
          shared: { counts: { ...ZERO_COUNTS }, hasData: false },
          counts: { ...ZERO_COUNTS },
          decisionsByOutcome: {},
          staging: [],
          archive: [],
          snapshots: [],
          knowledge: [],
          decisions: [],
          contexts: [],
          userProfile: null,
        });
        return;
      }

        const scopes = createScopes(selected, deps.config, deps);
      const requestSessionId = currentRequestSessionId();
      // Recent activity is only a display default. Identity for visibility and
      // writes comes solely from the browser tab's explicit request header.
      const currentSessionId = requestSessionId || recentSessionId(deps.runtime);
      const currentKey = currentScopeKey(scopes, deps);
      // Recent activity may suggest a root, but it must not select a private
      // conversation for data reads. Without an explicit request identity only
      // an explicitly requested (public/authorized) session is opened.
      const wantedSession = requestedSession || requestSessionId;
      const requestedKey = requestedSession === ''
        ? ''
        : (scopes.resolve(requestedSession)?.key
          ?? (isSessionKey(requestedSession) ? requestedSession : sessionKey(requestedSession)) ?? '');
      if (requestedKey !== '' && requestedKey !== currentKey) {
        const access = requireSessionAccess(scopes, deps, requestedKey);
        if (!access.ok) {
          sendJson(response, 403, { ok: false, error: access.reason === 'hidden' ? '无权查看该对话' : '对话不存在' });
          return;
        }
      }
      const resolved = wantedSession === '' ? null : scopes.resolve(wantedSession);
      // An unanswered conversation-key (for example after switching memory roots)
      // must not be hashed into a brand-new empty conversation.
      const unknownKey = resolved === null && isSessionKey(wantedSession);
      const selectedKey = resolved?.key ?? (wantedSession === '' || unknownKey ? null : sessionKey(wantedSession));
      const selectedSessionId = resolved?.sessionId ?? (unknownKey ? '' : wantedSession);
      let contextProfile = null;
      try {
        const resolvedProfile = resolveContextProfile(
          deps.config,
          { id: selectedSessionId },
          { runtime: deps.runtime, getService: deps.getService },
        );
        contextProfile = {
          mode: resolvedProfile.mode,
          kind: resolvedProfile.kind,
          source: resolvedProfile.source,
          model: resolvedProfile.model,
        };
      } catch {
        // A missing model/provider must not break the dashboard state.
      }

      // Measured context pressure belongs to the live session, not to the
      // configured threshold. Keep both: `contextUsagePercent` is the setting,
      // `contextMeasuredPercent` is what the meter reports right now.
      let measuredPressure = null;
      try {
        const agents = deps.getService?.('agents');
        const liveAgent = selectedSessionId && typeof agents?.get === 'function'
          ? agents.get(selectedSessionId)
          : undefined;
        const liveSession = liveAgent?.session;
        const meter = deps.getService?.('tokenMeter');
        if (liveSession && meter && typeof meter.contextPressure === 'function') {
          measuredPressure = meter.contextPressure(liveSession) ?? null;
        }
      } catch {
        measuredPressure = null;
      }
      const contextMeasuredPercent = usagePercentOf(measuredPressure);
      const contextMeasuredText = measuredPressure === null
        ? '未知（还没有测量数据）'
        : formatPressure(measuredPressure);

      // A conversation that has never written memory still gets a metadata row,
      // so the picker can show "current conversation" with empty counts.
      if (selectedKey !== null && selectedKey !== undefined && !resolved && selectedKey === currentKey) {
        scopes.ensureSession(selectedSessionId, {});
      }

      const allRows = /** @type {any[]} */ (scopes.listSessions())
        .filter((row) => rowVisibleTo(row, currentKey, requestSessionId));
      const MAX_ROWS = 40;
      const trimmed = allRows.length > MAX_ROWS && !allRows.slice(0, MAX_ROWS).some((row) => row.key === selectedKey);
      const visibleRows = trimmed
        ? [...allRows.slice(0, MAX_ROWS), ...allRows.filter((row) => row.key === selectedKey)]
        : allRows.slice(0, MAX_ROWS);
      const rows = visibleRows.map((row) => {
        const counts = scopes.counts(row.key);
        return {
          ...sessionRow(row, counts, row.key === selectedKey),
          owned: row.key === currentKey,
        };
      });
      if (selectedKey && !rows.some((row) => row.key === selectedKey) && selectedKey === currentKey) {
        rows.unshift(sessionRow({
          key: selectedKey,
          sessionId: selectedSessionId,
          public: deps.config.defaultPublic === true,
          createdAt: '',
          updatedAt: '',
        }, { ...ZERO_COUNTS }, true));
      }
      rows.sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));

      const requestedScope = String(url.searchParams.get('scope') ?? '');
      const scope = ['session', 'all', 'shared'].includes(requestedScope) ? requestedScope : 'session';

      const sharedCounts = scopes.sharedCounts();
      const sharedHasData = Object.values(sharedCounts).some((count) => count > 0);
      const sharedSource = {
        store: scopes.sharedStore(),
        scope: 'shared',
        key: '',
        sessionId: '',
        label: '共享',
        owned: true,
      };

      let sources;
      if (scope === 'shared') {
        sources = [sharedSource];
      } else if (scope === 'all') {
        // Closed conversations are invisible to everyone except themselves, and
        // a named viewer list is invisible to everyone it does not name.
        sources = allRows
          .map((row) => ({
            store: scopes.sessionStore(row.key),
            scope: 'session',
            key: row.key,
            sessionId: row.sessionId,
            label: row.key === currentKey
              ? '本对话'
              : `对话 ${row.name || row.label || row.title || shortSessionId(row.sessionId)}`,
            owned: row.key === currentKey,
          }));
        if (sharedHasData) sources.push(sharedSource);
      } else {
        const own = rows.find((row) => row.key === selectedKey);
        sources = own
          ? [{
            store: scopes.sessionStore(own.key),
            scope: 'session',
            key: own.key,
            sessionId: own.sessionId,
            label: '本对话',
            owned: own.key === currentKey,
          }]
          : [sharedSource];
      }

      /** @type {Record<string, any>} */
      const knowledgeOptions = {
        knowledgeOffset: url.searchParams.get('knowledgeOffset') ?? undefined,
        knowledgeLimit: url.searchParams.get('knowledgeLimit') ?? undefined,
        knowledgeCategory: url.searchParams.get('knowledgeCategory') ?? undefined,
        knowledgeSource: url.searchParams.get('knowledgeSource') ?? undefined,
        knowledgeStatus: url.searchParams.get('knowledgeStatus') ?? undefined,
        knowledgeSort: url.searchParams.get('knowledgeSort') ?? undefined,
        knowledgeQuery: url.searchParams.get('knowledgeQuery') ?? undefined,
      };
      const knowledgeKeysRaw = url.searchParams.get('knowledgeKeys');
      if (knowledgeKeysRaw !== null) {
        try {
          const parsedKeys = JSON.parse(knowledgeKeysRaw);
          if (Array.isArray(parsedKeys)) knowledgeOptions.knowledgeKeys = parsedKeys.slice(0, 200);
        } catch {
          // An invalid hit-key set must not turn into an unfiltered result.
          knowledgeOptions.knowledgeKeys = [];
        }
      }
      const state = buildUiState(sources, knowledgeOptions);
      // The panel shows whether the current scope has a RAG index yet; the
      // build itself happens through POST /rag/index. The index also records
      // which embedding space it was built for, so switching provider/model
      // can be surfaced before a search falls back.
      const currentEmbedding = embeddingIdentity(normalizeExternal({
        baseUrl: effectiveConfig.externalBaseUrl,
        model: effectiveConfig.externalModel,
        embedBaseUrl: effectiveConfig.externalEmbedBaseUrl,
        embedModel: effectiveConfig.externalEmbedModel,
        apiKey: effectiveConfig.externalApiKey,
        timeoutMs: effectiveConfig.externalTimeoutMs,
      }));
      const stats = sources.length > 0
        ? ragStats(sources[0].store.root)
        : { built: false, docs: 0, considered: 0, truncated: 0, deduped: 0, dim: 0, model: '', endpoint: '', built_at: '' };
      const ragIndex = {
        ...stats,
        current_model: currentEmbedding.model,
        current_endpoint: currentEmbedding.endpoint,
        stale: stats.built === true && !sameEmbeddingSpace(stats, currentEmbedding),
        // The context semantic index is a separate namespace. Expose it beside
        // the knowledge stats so the panel can show/build either corpus without
        // conflating their counts or staleness.
        context: (() => {
          const contextStats = sources.length > 0
            ? ragStats(sources[0].store.root, CONTEXT_RAG_DIR)
            : { built: false, docs: 0, considered: 0, truncated: 0, deduped: 0, dim: 0, model: '', endpoint: '', built_at: '' };
          return {
            ...contextStats,
            current_model: currentEmbedding.model,
            current_endpoint: currentEmbedding.endpoint,
            stale: contextStats.built === true && !sameEmbeddingSpace(contextStats, currentEmbedding),
          };
        })(),
      };
      // Which backend actually serves the knowledge rows (SQLite may have
      // downgraded to JSON on an old Node), plus the file shown in the panel.
      const knowledgeStorage = sources.length > 0
        ? sources[0].store.knowledgeBackendInfo()
        : {
          backend: deps.config.knowledgeBackend ?? 'json',
          file: '',
          sqliteAvailable: false,
          fts5Available: false,
          fts5Index: false,
          error: '',
        };
      // Live runtime state for the overview card: what the clear queue holds for
      // this conversation, what the last clear did, what the hot layer prefetched
      // and how many read triggers fired in this process. Counts only — no
      // memory text and no memory paths beyond the one root the panel already
      // shows.
      const liveStore = sources.length > 0 ? sources[0].store : null;
      // User layer (the seventh layer, aimed at the AI, not one of the six
      // accuracy layers): counts and a short preview for the overview card.
      // Editing happens through aim_user, not this payload.
      let userProfile = null;
      try {
        const profiles = resolveUserProfiles(scopes, scopes.root, selectedSessionId || selectedKey || '');
        const stats = userLayerStats(profiles.shared, profiles.session, profiles);
        userProfile = {
          count: stats.count,
          sharedCount: stats.shared.count,
          sessionCount: stats.session.count,
          viewersCount: stats.viewers,
          verified: stats.verified,
          categories: stats.categories,
          updated_at: stats.updated_at,
          // Entry text leaves the store only when the layer is on; a disabled
          // layer reports counts, not content.
          top: deps.config.userProfileInject === true
            ? listUserLayer(profiles.shared, profiles.session, { ...profiles, limit: 4 }).map((/** @type {any} */ row) => ({
              id: row.id,
              scope: row.scope,
              text: row.text,
              category: row.category,
              verified: row.verified,
            }))
            : [],
        };
      } catch {
        // A corrupt profile must not take the dashboard down with it.
      }
      let pendingClear = null;
      try {
        const request = selectedSessionId
          ? deps.runtime?.pending?.get?.(String(selectedSessionId))
          : null;
        if (request && typeof request === 'object') {
          pendingClear = { mode: request.mode === 'immediate' ? 'immediate' : 'turn-end' };
        }
      } catch {
        pendingClear = null;
      }
      let lastClear = null;
      try {
        lastClear = liveStore?.readCompactionStatus?.() ?? null;
      } catch {
        // A corrupt/unsupported status file must not break the dashboard.
      }
      let prefetch = null;
      try {
        const status = hotPrefetchStatus();
        const runs = Array.isArray(status?.runs) ? status.runs : [];
        const mine = runs.find((/** @type {any} */ row) => samePath(String(row?.root ?? ''), scopes.root)) ?? null;
        prefetch = {
          queued: Array.isArray(status?.pending)
            && status.pending.some((/** @type {any} */ root) => samePath(String(root ?? ''), scopes.root)),
          at: mine?.at ?? null,
          docs: mine?.docs ?? 0,
          contexts: mine?.contexts ?? 0,
          bytes: mine?.bytes ?? 0,
          elapsedMs: mine?.elapsedMs ?? 0,
        };
      } catch {
        // Prefetch bookkeeping is process-local and must never block state.
      }
      const triggerStats = deps.runtime?.triggerStats ?? null;
      const toolStats = deps.runtime?.toolStats ?? null;
      const hitRateRun = hitRateStats(sources.map((source) => source.store.root));
      const live = {
        pending: pendingClear,
        lastClear,
        prefetch,
        // Persistent trigger funnel (survives restarts) and the process-local
        // read-cache rates next to it: one is "did the trigger earn its note",
        // the other is "did the read hit the parse cache".
        hitRate: hitRateRun,
        latency: latencyStats(liveStore?.root ?? selected ?? ''),
        injection: injectionStats(liveStore?.root ?? selected ?? ''),
        citation: citationStats(liveStore?.root ?? selected ?? ''),
        cache: cacheHitStats(),
        trigger: triggerStats && typeof triggerStats === 'object'
          ? {
            cue: Number(triggerStats.cue ?? 0),
            error: Number(triggerStats.error ?? 0),
            write: Number(triggerStats.write ?? 0),
            topic: Number(triggerStats.topic ?? 0),
            lastAt: typeof triggerStats.lastAt === 'string' ? triggerStats.lastAt : null,
            lastKind: typeof triggerStats.lastKind === 'string' ? triggerStats.lastKind : null,
          }
          : null,
        // Invocation counters: names, actions, success/failure and timestamps
        // only. No arguments and no output ever reach the dashboard.
        tools: toolStats && typeof toolStats === 'object'
          ? {
            total: Number(toolStats.total ?? 0),
            failed: Number(toolStats.failed ?? 0),
            byTool: toolStats.byTool && typeof toolStats.byTool === 'object' ? toolStats.byTool : {},
            byAction: toolStats.byAction && typeof toolStats.byAction === 'object' ? toolStats.byAction : {},
            lastAt: typeof toolStats.lastAt === 'string' ? toolStats.lastAt : null,
            lastTool: typeof toolStats.lastTool === 'string' ? toolStats.lastTool : null,
            lastAction: typeof toolStats.lastAction === 'string' ? toolStats.lastAction : null,
            lastOk: toolStats.lastOk !== false,
          }
          : null,
      };
      sendJson(response, 200, {
        ...base,
        ...state,
        // The user layer is root-wide (shared by every conversation), so its
        // count cannot come from the per-session scopes; it is the seventh
        // layer and is deliberately separate from the six accuracy layers.
        counts: { ...state.counts, user: userProfile?.count ?? 0 },
        // The compact layer line pairs a per-conversation count with bytes.
        // `storage` is the whole memory root, so using it for both made
        // "上下文 39 个 / 169 MB" compare one conversation with every
        // conversation. Keep the root total and add the selected scope.
          sessionStorage: selectedKey ? storageSummaryCached(scopes.sessionDir(selectedKey)) : null,
        contextMeasuredPercent,
        contextMeasuredText,
        contextProfile,
        ragIndex,
        knowledgeStorage,
        live,
        userProfile,
        selectedRoot: scopes.root,
        // Explicit scope wins over the merged view's inferred one.
        scope,
        sessionUnknown: selectedKey === null || selectedKey === undefined,
        currentSessionId,
        selectedSession: rows.find((row) => row.current) ?? null,
        sessions: rows,
        sessionsTotal: allRows.length,
        shared: { counts: sharedCounts, hasData: sharedHasData },
      });
    });
}
