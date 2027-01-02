/**
 * AI for Memory — panel core helpers.
 *
 * A package-local chunk of client.js, loaded with require.async() alongside
 * client.locales.js. Keeping the pure formatting helpers and the same-origin
 * API wrapper here gives them a unit-testable boundary and keeps the panel
 * entry from growing. The chunk has no React or DOM dependency.
 */
/** @param {any} data @param {any} id */
function engineSkipFor(data, id) {
  /** @type {any[]} */
  const rows = Array.isArray(data?.localEngineSkips) ? data.localEngineSkips : [];
  return rows.find((row) => row.id === id) || null;
}

const MEBIBYTE = 1048576;

/**
 * @param {string} formKey
 * @param {string} configKey
 * @param {string} kind
 * @param {Record<string, any>} [options]
 */
function settingField(formKey, configKey, kind, options = {}) {
  return { formKey, configKey, kind, ...options };
}

/** @param {any} value @param {number} fallback */
function settingNumberOrDefault(value, fallback) {
  const text = String(value ?? '').trim();
  return text === '' ? fallback : Number(text);
}

/**
 * Single client-side map for the panel-editable settings. Save, hydration and
 * save-verification all derive from this list, so adding a config field no
 * longer means repeating it in three separate manual blocks. The server config
 * remains authoritative; this mirrors its keys and form transformations.
 *
 * @type {ReadonlyArray<any>}
 */
const SETTINGS_FIELDS = Object.freeze([
  // Identity / mode / engine.
  settingField('formRoot', 'root', 'string', { loadKey: 'fixedRoot', compareKey: 'fixedRoot', fallback: '' }),
  settingField('formDir', 'directoryName', 'string', { fallback: '' }),
  settingField('formMode', 'autoEnabled', 'custom', {
    save: (/** @type {any} */ form) => form.formMode === 'auto',
    load: (/** @type {any} */ payload) => {
      if (typeof payload.autoEnabled === 'boolean') return payload.autoEnabled ? 'auto' : 'manual';
      if (payload.mode === 'manual' || payload.mode === 'auto') return payload.mode;
      return undefined;
    },
  }),
  settingField('formEngineLifecycle', 'engineLifecycle', 'enum', {
    values: ['manual', 'always', 'turn'], fallback: 'manual',
  }),
  settingField('formEnginePreferredEmbedding', 'enginePreferredEmbedding', 'string', { fallback: '' }),
  settingField('formEnginePreferredRerank', 'enginePreferredRerank', 'string', { fallback: '' }),
  settingField('formEnginePreferredChat', 'enginePreferredChat', 'string', { fallback: '' }),
  settingField('formEngineStartCount', 'engineStartCount', 'integer', { fallback: 0, min: 0, max: 20 }),
  settingField('formEngineStartupTimeout', 'engineStartupTimeoutMs', 'integer', {
    fallback: 120000, min: 1000, max: 600000,
  }),
  settingField('formEngineRuntime', 'engineRuntime', 'enum', {
    values: ['local', 'isolated', 'docker'], fallback: 'local',
  }),
  settingField('formEngineDockerImage', 'engineDockerImage', 'string', { fallback: '' }),
  settingField('formEngineDockerBinary', 'engineDockerBinary', 'string', { fallback: 'llama-server' }),
  settingField('formEngineDockerRunArgs', 'engineDockerRunArgs', 'lines'),
  settingField('formLocalModelsRoot', 'localModelsRoot', 'string', { fallback: '' }),
  settingField('formLocalLlamaServer', 'localLlamaServer', 'string', { fallback: '' }),

  // Retention / automatic lifecycle.
  settingField('formRounds', 'autoEveryRounds', 'integer', { fallback: 5 }),
  settingField('formAutoSnapshot', 'autoSnapshot', 'bool'),
  settingField('formSnapshotEvery', 'autoSnapshotEvery', 'integer', { fallback: 5 }),
  settingField('formSnapshotMax', 'autoSnapshotMax', 'integer', { fallback: 10 }),
  settingField('formUsage', 'contextUsagePercent', 'integer', { fallback: 50 }),
  settingField('formMaxTokens', 'contextMaxTokens', 'custom', {
    save: (/** @type {any} */ form) => {
      const raw = String(form.formMaxTokens ?? '').trim();
      return raw === '' ? 60000 : Math.max(0, Math.floor(Number(raw)) || 0);
    },
    load: (/** @type {any} */ payload) => (
      Number.isInteger(payload.contextMaxTokens) ? payload.contextMaxTokens : undefined
    ),
  }),
  settingField('formContextModelMode', 'contextModelMode', 'enum', {
    values: ['auto', 'cloud', 'local'], fallback: 'auto',
  }),
  settingField('formLocalContextUsagePercent', 'localContextUsagePercent', 'integer', {
    fallback: 85, min: 1, max: 100,
  }),
  settingField('formLocalContextMaxTokens', 'localContextMaxTokens', 'integer', {
    fallback: 0, zeroAllowed: true, min: 0, max: 2000000,
  }),
  settingField('formLocalContextAutoEveryRounds', 'localContextAutoEveryRounds', 'integer', {
    fallback: 0, zeroAllowed: true, min: 0, max: 100,
  }),
  settingField('formLocalContextKeepRecentTurns', 'localContextKeepRecentTurns', 'integer', {
    fallback: 4, min: 1, max: 20,
  }),
  settingField('formLocalContextKeepRecentSteps', 'localContextKeepRecentSteps', 'integer', {
    fallback: 6, min: 1, max: 20,
  }),
  settingField('formLocalContextRestoreMaxChars', 'localContextRestoreMaxChars', 'integer', {
    fallback: 24000, min: 1000, max: 100000,
  }),
  settingField('formLocalContextRestoreReasoningChars', 'localContextRestoreReasoningChars', 'integer', {
    fallback: 4000, zeroAllowed: true, min: 0, max: 20000,
  }),

  // Tools / retrieval triggers.
  settingField('formToolsMode', 'toolsMode', 'enum', { values: ['core', 'full'], fallback: 'core' }),
  settingField('formEnabledTools', 'enabledTools', 'array', {
    fallback: null, loadFallback: null, compareFallback: null,
  }),
  settingField('formDisabledFeatures', 'disabledFeatures', 'array', {
    fallback: [], loadFallback: [], compareFallback: [],
  }),
  settingField('formPrefetchEnabled', 'prefetchEnabled', 'bool'),
  settingField('formPrefetchDocs', 'prefetchMaxDocs', 'integer', { fallback: 24, zeroAllowed: true }),
  settingField('formPrefetchContexts', 'prefetchMaxContexts', 'integer', { fallback: 2, zeroAllowed: true }),
  settingField('formPrefetchMiB', 'prefetchMaxBytes', 'custom', {
    save: (/** @type {any} */ form) => Math.max(
      0, Math.round(settingNumberOrDefault(form.formPrefetchMiB, 8) * MEBIBYTE),
    ),
    load: (/** @type {any} */ payload) => (
      Number.isInteger(payload.prefetchMaxBytes)
        ? Math.max(0, Math.round(payload.prefetchMaxBytes / MEBIBYTE))
        : undefined
    ),
  }),
  settingField('formTriggerCue', 'triggerOnCue', 'bool'),
  settingField('formTriggerError', 'triggerOnError', 'bool'),
  settingField('formTriggerWrite', 'triggerOnWrite', 'bool'),
  settingField('formTriggerTopic', 'triggerOnTopic', 'bool'),
  settingField('formAutoCaptureExplicit', 'autoCaptureExplicit', 'bool'),
  settingField('formTriggerMaxHits', 'triggerMaxHits', 'integer', { fallback: 3, zeroAllowed: true }),
  settingField('formTriggerBudget', 'triggerBudgetChars', 'integer', { fallback: 480, zeroAllowed: true }),
  settingField('formDefaultPublic', 'defaultPublic', 'bool'),
  settingField('formTopical', 'topicalClear', 'bool'),
  settingField('formWorkerMode', 'workerMode', 'enum', {
    values: ['auto', 'off', 'max'], fallback: 'auto', loadFallback: 'auto',
  }),
  settingField('formRetrievalMode', 'retrievalMode', 'string', {
    trim: false, fallback: 'auto',
    loadKeys: ['retrievalModeConfigured', 'ragModeConfigured'], compareKey: 'retrievalModeConfigured',
  }),
  settingField('formRagFusion', 'ragFusion', 'string', {
    trim: false, fallback: 'rrf',
  }),
  settingField('formRetrievalOverrides', 'retrievalOverrides', 'object', {
    fallback: {}, compareFallback: {},
  }),

  // MCP / capabilities / storage.
  settingField('formMcpEnabled', 'mcpEnabled', 'bool'),
  settingField('formMcpToken', 'mcpToken', 'string', { load: false, compare: false }),
  settingField('formCapabilityExport', 'capabilityExport', 'bool'),
  settingField('formCapabilityForget', 'capabilityForget', 'bool'),
  settingField('formCapabilityRepair', 'capabilityRepair', 'bool'),
  settingField('formAllowLocalValidatorWrite', 'allowLocalValidatorWrite', 'bool'),
  settingField('formCapabilityMcp', 'capabilityMcp', 'bool'),
  settingField('formCapabilityApi', 'capabilityApi', 'bool'),
  settingField('formMcpTools', 'mcpTools', 'array', {
    fallback: [], loadFallback: [], compare: false,
  }),
  settingField('formStorageBackend', 'storageBackend', 'string', {
    trim: false, fallback: 'local', compare: false,
  }),
  settingField('formNetworkLockStale', 'networkLockStaleMs', 'integer', {
    fallback: 60000, min: 5000, compare: false,
  }),
  settingField('formNetworkLockTimeout', 'networkLockTimeoutMs', 'integer', {
    fallback: 30000, min: 1000, compare: false,
  }),
  settingField('formExternalApiEnabled', 'externalApiEnabled', 'bool', { compare: false }),
  settingField('formExternalApiHost', 'externalApiHost', 'string', { compare: false }),
  settingField('formExternalApiPort', 'externalApiPort', 'integer', {
    fallback: 8765, min: 1, max: 65535, compare: false,
  }),
  settingField('formExternalApiToken', 'externalApiToken', 'string', { load: false, compare: false }),
  settingField('formExternalApiReadToken', 'externalApiReadToken', 'string', {
    load: false, compare: false,
  }),
  settingField('formExternalApiAllowedRoots', 'externalApiAllowedRoots', 'lines', { compare: false }),
  settingField('formExternalApiReadRoots', 'externalApiReadRoots', 'lines', { compare: false }),
  settingField('formExternalApiCategory', 'externalApiCategory', 'string', { compare: false }),
  settingField('formExternalApiReadCategory', 'externalApiReadCategory', 'string', { compare: false }),
  settingField('formExternalApiMaxTopK', 'externalApiMaxTopK', 'integer', {
    fallback: 50, min: 1, max: 50, compare: false,
  }),
  settingField('formExternalApiReadMaxTopK', 'externalApiReadMaxTopK', 'integer', {
    fallback: 50, min: 1, max: 50, compare: false,
  }),
  settingField('formExternalApiAllowRemote', 'externalApiAllowRemote', 'bool', { compare: false }),
  settingField('formExternalApiAllowWrites', 'externalApiAllowWrites', 'bool', { compare: false }),
  settingField('formCapabilityExternalApi', 'capabilityExternalApi', 'bool', { compare: false }),
  settingField('formStorage', 'knowledgeBackend', 'enum', {
    values: ['json', 'sqlite'], fallback: 'json',
  }),

  // Context / retrieval parameters.
  settingField('formThreshold', 'similarityThreshold', 'float', { fallback: 0.05 }),
  settingField('formKeepRecent', 'keepRecentTurns', 'integer', { fallback: 2 }),
  settingField('formKeepSteps', 'keepRecentSteps', 'integer', { fallback: 3 }),
  settingField('formRestoreMax', 'restoreMaxChars', 'integer', { fallback: 12000 }),
  settingField('formRestoreReasoning', 'restoreReasoningChars', 'integer', {
    fallback: 2000, min: 0, zeroAllowed: true, invalidAsZero: true,
  }),
  settingField('formMemoryTrigger', 'memoryTrigger', 'bool'),
  settingField('formResetCooldown', 'contextResetCooldownSteps', 'integer', {
    fallback: 20, min: 0, zeroAllowed: true, invalidAsZero: true,
  }),
  settingField('formResetsPerTurn', 'contextResetsPerTurn', 'integer', {
    fallback: 0, min: 0, zeroAllowed: true, invalidAsZero: true,
  }),
  settingField('formContextExternalTimeout', 'contextExternalTimeoutMs', 'integer', {
    fallback: 20000, min: 1000, zeroAllowed: true,
  }),
  settingField('formRawBudgetBytes', 'contextRawBudgetBytes', 'integer', {
    fallback: 524288, min: 16384, zeroAllowed: true,
  }),
  settingField('formRecencyWeight', 'recencyWeight', 'float', {
    fallback: 0.35, min: 0, zeroAllowed: true,
  }),
  settingField('formRecencyGapFill', 'recencyGapFill', 'integer', {
    fallback: 2, min: 0, zeroAllowed: true, invalidAsZero: true,
  }),
  settingField('formBm25K1', 'bm25K1', 'float', {
    fallback: 1.2, min: 0.1, max: 3, zeroAllowed: true,
  }),
  settingField('formBm25B', 'bm25B', 'float', {
    fallback: 0.2, min: 0, max: 1, zeroAllowed: true,
  }),
  settingField('formLibraryCacheBytes', 'libraryCacheBytes', 'integer', {
    fallback: 67108864, min: 1048576,
  }),
  settingField('formLibraryCacheMinEntries', 'libraryCacheMinEntries', 'integer', {
    fallback: 1, min: 1,
  }),
  settingField('formLibraryCacheMinBytes', 'libraryCacheMinBytes', 'integer', {
    fallback: 0, min: 0, zeroAllowed: true, invalidAsZero: true,
  }),
  settingField('formTtlDays', 'ttlDays', 'integer', {
    fallback: 0, min: 0, zeroAllowed: true, invalidAsZero: true,
  }),
  settingField('formSweepGrace', 'sweepGraceDays', 'integer', {
    fallback: 7, min: 0, zeroAllowed: true, invalidAsZero: true,
  }),
  settingField('formSweepMax', 'sweepMax', 'integer', { fallback: 50, min: 1 }),
  settingField('formRedactSecrets', 'redactSecrets', 'bool'),
  settingField('formMaxExportBytes', 'maxMemoryExportBytes', 'integer', {
    fallback: 67108864, min: 1048576,
  }),
  settingField('formMaxContext', 'maxContextChars', 'integer', { fallback: 30000 }),
  settingField('formTopK', 'defaultTopK', 'integer', { fallback: 5 }),
  settingField('formQueryExpand', 'queryExpand', 'bool'),
  settingField('formLocalRerank', 'localRerank', 'bool'),
  settingField('formLlmRewrite', 'llmRewrite', 'bool'),
  settingField('formReviewHighRiskOnly', 'reviewHighRiskOnly', 'bool'),
  settingField('formMaxContent', 'maxContentChars', 'integer', { fallback: 20000 }),
  settingField('formMaxSnapshotBytes', 'maxSnapshotBytes', 'integer', { fallback: 262144 }),
  settingField('formMaxClearTurns', 'maxClearTurns', 'integer', { fallback: 8, zeroAllowed: true }),
  settingField('formMinClearChars', 'minClearChars', 'integer', { fallback: 200, zeroAllowed: true }),
  settingField('formMaxClearChars', 'maxClearChars', 'integer', { fallback: 120000, zeroAllowed: true }),
  settingField('formAutoKnowledge', 'autoKnowledge', 'bool'),
  settingField('formKnowledgeReviewQueue', 'knowledgeReviewQueue', 'bool'),
  settingField('formAutoKnowledgeLimit', 'autoKnowledgeLimit', 'integer', { fallback: 10 }),
  settingField('formAutoDecisionLog', 'autoDecisionLog', 'bool'),
  settingField('formStagingRetention', 'stagingRetentionDays', 'integer', {
    fallback: 30, zeroAllowed: true,
  }),
  settingField('formContextRetention', 'contextRetentionDays', 'integer', {
    fallback: 0, zeroAllowed: true,
  }),
  settingField('formDecisionRetention', 'decisionRetentionDays', 'integer', {
    fallback: 0, zeroAllowed: true,
  }),
  settingField('formAutoDecisionRetention', 'autoDecisionRetentionDays', 'integer', {
    fallback: 30, zeroAllowed: true,
  }),
  settingField('formBackupRetention', 'backupRetentionDays', 'integer', {
    fallback: 0, zeroAllowed: true,
  }),

  // User profile / external endpoints.
  settingField('formRequestAnchor', 'requestAnchor', 'bool'),
  settingField('formUserProfileInject', 'userProfileInject', 'bool'),
  settingField('formUserProfileChars', 'userProfileInjectChars', 'integer', {
    fallback: 400, zeroAllowed: true,
  }),
  settingField('formUserProfileDefaultScope', 'userProfileDefaultScope', 'enum', {
    values: ['session', 'shared'], fallback: 'session',
  }),
  settingField('formExternalBase', 'externalBaseUrl', 'string', { fallback: '' }),
  settingField('formExternalModel', 'externalModel', 'string', { fallback: '' }),
  settingField('formExternalTimeout', 'externalTimeoutMs', 'integer', { fallback: 60000 }),
  settingField('formEmbedBase', 'externalEmbedBaseUrl', 'string', { fallback: '' }),
  settingField('formEmbedModel', 'externalEmbedModel', 'string', { fallback: '' }),
  settingField('formRerankBase', 'externalRerankBaseUrl', 'string', { fallback: '' }),
  settingField('formRerankModel', 'externalRerankModel', 'string', { fallback: '' }),
  settingField('formExternalKey', 'externalApiKey', 'string', { load: false, compare: false, fallback: '' }),
  settingField('formEmbedKey', 'externalEmbedApiKey', 'string', { load: false, compare: false, fallback: '' }),
  settingField('formRerankKey', 'externalRerankApiKey', 'string', { load: false, compare: false, fallback: '' }),
  settingField('formArchiveExternal', 'archiveExternal', 'bool'),
  settingField('formKnowledgeExternal', 'knowledgeExternal', 'bool'),
  settingField('formContextExternal', 'contextExternal', 'bool'),
]);

/** @param {any} field @param {any} form */
function settingSaveValue(field, form) {
  if (typeof field.save === 'function') return field.save(form);
  const raw = form[field.formKey];
  if (field.kind === 'bool') return raw === true;
  if (field.kind === 'enum') {
    return Array.isArray(field.values) && field.values.includes(raw) ? raw : field.fallback;
  }
  if (field.kind === 'integer' || field.kind === 'float') {
    const text = String(raw ?? '').trim();
    let value = text === '' ? field.fallback : Number(text);
    if (!Number.isFinite(value)) value = field.invalidAsZero === true ? 0 : field.fallback;
    if (field.kind === 'integer') value = Math.floor(value);
    if (field.zeroAllowed !== true && value === 0) value = field.fallback;
    const minimum = typeof field.min === 'number' ? field.min : Number.NEGATIVE_INFINITY;
    const maximum = typeof field.max === 'number' ? field.max : Number.POSITIVE_INFINITY;
    return Math.max(minimum, Math.min(maximum, value));
  }
  if (field.kind === 'lines') {
    return String(raw ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  }
  if (field.kind === 'array') return Array.isArray(raw) ? raw : field.fallback;
  if (field.kind === 'object') {
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : (field.fallback ?? {});
  }
  const text = field.trim === false ? String(raw ?? '') : String(raw ?? '').trim();
  return text === '' && typeof field.fallback === 'string' ? field.fallback : text;
}

/** @param {any} field @param {any} payload */
function settingLoadValue(field, payload) {
  if (field.load === false) return undefined;
  if (typeof field.load === 'function') return field.load(payload);
  let value;
  if (Array.isArray(field.loadKeys)) {
    const key = field.loadKeys.find((/** @type {any} */ candidate) => typeof payload[candidate] === 'string');
    if (key === undefined) return undefined;
    value = payload[key];
  } else {
    value = payload[field.loadKey ?? field.configKey];
  }
  if (field.kind === 'bool') return typeof value === 'boolean' ? value : undefined;
  if (field.kind === 'enum') {
    if (Array.isArray(field.values) && field.values.includes(value)) return value;
    return field.loadFallback !== undefined ? field.loadFallback : undefined;
  }
  if (field.kind === 'integer') return Number.isInteger(value) ? value : undefined;
  if (field.kind === 'float') {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  }
  if (field.kind === 'lines') return Array.isArray(value) ? value.join('\n') : undefined;
  if (field.kind === 'array') {
    if (Array.isArray(value)) return value;
    return field.loadFallback !== undefined ? field.loadFallback : undefined;
  }
  if (field.kind === 'object') {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  }
  return typeof value === 'string' ? value : undefined;
}

/** @param {any} formState */
function settingsPayload(formState) {
  const form = formState ?? {};
  /** @type {Record<string, any>} */
  const body = {};
  for (const field of SETTINGS_FIELDS) body[field.configKey] = settingSaveValue(field, form);
  return body;
}

/** @param {any} payload @param {any} formState */
function hydrateSettings(payload, formState) {
  if (!payload || !formState || typeof formState !== 'object') return;
  for (const field of SETTINGS_FIELDS) {
    const setterName = `set${field.formKey[0].toUpperCase()}${field.formKey.slice(1)}`;
    const setter = formState[setterName];
    if (typeof setter !== 'function') continue;
    const value = settingLoadValue(field, payload);
    if (value !== undefined) setter(value);
  }
}

/** @param {any} payload @param {any} body */
function settingsMatch(payload, body) {
  if (!payload || !body) return false;
  for (const field of SETTINGS_FIELDS) {
    if (field.compare === false) continue;
    if (typeof field.compare === 'function') {
      if (!field.compare(payload, body)) return false;
      continue;
    }
    const expected = body[field.configKey];
    const actual = payload[field.compareKey ?? field.configKey];
    if (field.kind === 'lines') {
      if (JSON.stringify(actual ?? []) !== JSON.stringify(expected ?? [])) return false;
    } else if (field.kind === 'array') {
      const fallback = field.compareFallback ?? null;
      if (JSON.stringify(actual ?? fallback) !== JSON.stringify(expected ?? fallback)) return false;
    } else if (field.kind === 'object') {
      const fallback = field.compareFallback ?? {};
      if (JSON.stringify(actual ?? fallback) !== JSON.stringify(expected ?? fallback)) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  return true;
}

/** @param {string} value */
function formatTime(value) {
  const text = String(value ?? '');
  return text === '' ? '' : text.replace('T', ' ').slice(0, 19);
}

/** @param {any} doc @param {any} t */
function provenanceLabel(doc, t) {
  if (doc?.provenance === 'user') return t.provUser;
  if (doc?.provenance === 'model') return doc.verified === true ? t.provModelConfirmed : t.provModel;
  return t.provAuthored;
}

/** @param {any} value */
function formatBytes(value) {
  const bytes = Number(value) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** @param {any} text @param {number} [max] */
function clipPreview(text, max = 120) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/**
 * Build the same-origin panel API wrapper for one client generation.
 *
 * @param {{ getSessionId?: () => string, prefix?: string }} [options]
 */
function createClientApi(options = {}) {
  const prefix = typeof options.prefix === 'string' && options.prefix !== ''
    ? options.prefix
    : '/ai-for-memory/api';
  const getSessionId = typeof options.getSessionId === 'function'
    ? options.getSessionId
    : () => '';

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

  /** @param {string} url @param {any} [options] */
  async function callApiAt(url, options) {
    const method = options?.method ?? 'GET';
    /** @type {Record<string, string>} */
    const headers = options?.body === undefined ? {} : { 'content-type': 'application/json' };
    const panelSessionId = String(getSessionId() ?? '');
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

  /** @param {string} path @param {any} [options] */
  async function callApi(path, options) {
    return callApiAt(apiBase() + prefix + path, options);
  }

  return { apiBase, callApiAt, callApi };
}

/** @type {any} */ (window).__ModuleLoader__.load({
  id: 'dsh-ai-for-memory',
  chunk: 'client.core.js',
  factory() {
    return {
      engineSkipFor,
      settingsPayload,
      hydrateSettings,
      settingsMatch,
      formatTime,
      provenanceLabel,
      formatBytes,
      clipPreview,
      createClientApi,
    };
  },
});
