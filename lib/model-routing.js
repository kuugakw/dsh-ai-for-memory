/**
 * Route embedding/rerank work to a running local llama.cpp engine when the
 * corresponding configured endpoint is absent (or still points at an old
 * loopback port). A configured cloud endpoint always wins.
 *
 * This is intentionally a read-time fallback: starting/stopping an engine
 * changes the next call without rewriting the user's profile.
 */

import { isLoopbackBase } from './external.js';
import { normalizeRetrievalOverrides, resolveRagMode } from './config.js';
import { localEngineStatus } from './local-engine.js';
import { knownEngineBaseUrls } from './local-engine-lock.js';

/** Normalize one base URL for origin comparison. @param {string} value */
function baseKey(value) {
  return String(value ?? '').trim().replace(/\/+$/, '').toLowerCase();
}

/**
 * Whether an explicit loopback base is a local-engine address this install
 * previously wrote. Ollama/LM Studio endpoints (11434, 1234, …) are loopback
 * too, but they are not in the engine journal; do not silently replace them
 * with a different port/model.
 *
 * @param {string} configuredBase
 * @param {{active?: any[], known?: string[]}} [options]
 */
export function isOwnedEngineBase(configuredBase, options = {}) {
  const base = baseKey(configuredBase);
  if (base === '' || !isLoopbackBase(configuredBase)) return false;
  const known = new Set([
    ...(options.known ?? []).map(baseKey),
    ...(options.active ?? []).map((engine) => baseKey(engine?.baseUrl)),
  ]);
  return known.has(base);
}


/**
 * @param {string} kind
 * @param {string} [preferred]
 */
function statusFor(kind, preferred = '') {
  const ready = localEngineStatus().filter((engine) => engine.ready === true
    && String(engine.kind ?? '').toLowerCase() === kind);
  const wanted = String(preferred ?? '').trim().toLowerCase();
  if (wanted !== '') {
    const match = ready.find((engine) => {
      const id = String(engine.id ?? '').toLowerCase();
      return id === wanted || id.includes(wanted) || wanted.includes(id);
    });
    if (match) return match;
  }
  return ready[0] ?? null;
}

/** @param {any} [config] */
export function localModelRouting(config = {}) {
  const embedding = statusFor('embedding', config?.enginePreferredEmbedding);
  const rerank = statusFor('rerank', config?.enginePreferredRerank);
  // Chat is opt-in: without an explicit `enginePreferredChat` a ready chat
  // engine is never routed to, so existing installs keep using whatever
  // external endpoint they configured (or none).
  const chatPreferred = String(config?.enginePreferredChat ?? '').trim();
  const chat = chatPreferred === '' ? null : statusFor('chat', chatPreferred);
  return {
    embedding: embedding ? { baseUrl: embedding.baseUrl, model: embedding.model, id: embedding.id } : null,
    rerank: rerank ? { baseUrl: rerank.baseUrl, model: rerank.model, id: rerank.id } : null,
    chat: chat ? { baseUrl: chat.baseUrl, model: chat.model, id: chat.id } : null,
  };
}

/**
 * Other ready local rerank engines, for when the primary one returns
 * all-zero/identical scores. A llama.cpp build can load several rerankers;
 * picking the first one is not the same as picking a usable one. Only local
 * engines are returned, so a cloud endpoint failure never silently starts
 * sending memory text to a different provider.
 *
 * @param {any} [effective]
 */
export function localRerankFallbacks(effective = {}) {
  const primaryBase = String(effective?.externalRerankBaseUrl ?? '').trim().replace(/\/+$/, '');
  return localEngineStatus()
    .filter((engine) => engine.ready === true
      && String(engine.kind ?? '').toLowerCase() === 'rerank'
      && String(engine.baseUrl ?? '').replace(/\/+$/, '') !== primaryBase)
    .map((engine) => ({ baseUrl: engine.baseUrl, model: engine.model, id: engine.id }));
}

/**
 * @param {any} base
 * @param {any} model
 * @param {any} local
 * @param {{active?: any[], known?: string[]}} [ownership]
 * @returns {any}
 */
function pick(base, model, local, ownership = {}) {
  const configuredBase = String(base ?? '').trim();
  if (!local) return { base, model };
  if (configuredBase === ''
    || isOwnedEngineBase(configuredBase, ownership)) {
    return { base: local.baseUrl, model: local.model };
  }
  return { base, model };
}

/**
 * Keep an API key only when the endpoint is the one it was configured for.
 *
 * `effectivePluginConfig` swaps in a live local engine's `127.0.0.1:<port>`
 * base at call time; carrying the cloud key along sends it to an origin the
 * user never bound it to (the local engine does not check it, and a future
 * remote endpoint at that address would).
 *
 * @param {string} key
 * @param {string} configuredBase
 * @param {string} pickedBase
 * @returns {string}
 */
export function routedKey(key, configuredBase, pickedBase) {
  if (typeof key !== 'string' || key === '') return key;
  return String(configuredBase ?? '').trim() === String(pickedBase ?? '').trim() ? key : '';
}

/** Return a config whose Embedding/Rerank endpoint fields prefer live local engines.
 * @param {any} config */
export function effectivePluginConfig(config) {
  const routing = localModelRouting(config);
  const ownership = {
    active: localEngineStatus(),
    known: knownEngineBaseUrls(config?.localModelsRoot),
  };
  const embed = pick(config.externalEmbedBaseUrl, config.externalEmbedModel, routing.embedding, ownership);
  const rerank = pick(config.externalRerankBaseUrl, config.externalRerankModel, routing.rerank, ownership);
  // A routed chat engine replaces the main endpoint only when it is actually
  // configured for chat; otherwise stdlib's pick() returns the config as-is.
  const chat = pick(config.externalBaseUrl, config.externalModel, routing.chat, ownership);
  // When both local engines are live and the user has not configured a
  // separate endpoint, RAG is the enhancement they started the models for.
  const configuredEndpoint = String(config.externalEmbedBaseUrl ?? '').trim() !== ''
    || String(config.externalRerankBaseUrl ?? '').trim() !== '';
  const configuredMode = resolveRagMode(config);
  let autoMode = configuredMode;
  if (configuredMode === 'auto') {
    // Preserve the old auto behaviour for local engines, and allow the new
    // embedding-only tier when only an embedding engine is running.
    if (routing.embedding && routing.rerank && !configuredEndpoint) autoMode = 'hybrid';
    else if (routing.embedding && !configuredEndpoint) autoMode = 'embedding';
    else autoMode = 'local';
  }
  const resolveMode = (/** @type {any} */ value) => (
    value === 'auto' ? autoMode : (['local', 'embedding', 'hybrid'].includes(value) ? value : autoMode)
  );
  const overrides = normalizeRetrievalOverrides(config.retrievalOverrides);
  const retrievalModes = {
    knowledge: resolveMode(overrides.knowledge || configuredMode),
    context: resolveMode(overrides.context || configuredMode),
  };
  return {
    ...config,
    externalBaseUrl: chat.base,
    externalApiKey: routedKey(config.externalApiKey, config.externalBaseUrl, chat.base),
    externalModel: chat.model || config.externalModel,
    externalEmbedBaseUrl: embed.base,
    externalEmbedApiKey: routedKey(config.externalEmbedApiKey, config.externalEmbedBaseUrl, embed.base),
    externalEmbedModel: embed.model || config.externalEmbedModel,
    externalRerankBaseUrl: rerank.base,
    externalRerankApiKey: routedKey(config.externalRerankApiKey, config.externalRerankBaseUrl, rerank.base),
    externalRerankModel: rerank.model || config.externalRerankModel,
    retrievalMode: resolveMode(configuredMode),
    retrievalModes,
    ragMode: retrievalModes.knowledge,
    ragMount: retrievalModes.knowledge !== 'local',
  };
}

/** The resolved retrieval mode for one feature. @param {any} config @param {string} feature */
export function retrievalModeFor(config, feature) {
  const effective = effectivePluginConfig(config);
  return effective.retrievalModes?.[feature] ?? effective.retrievalMode;
}
