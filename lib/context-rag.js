// @ts-check
/**
 * Optional semantic index over archived context turns and process records.
 *
 * The lexical episode search is always available. This module reuses the same
 * embedding identity, chunking and query-vector validation as knowledge RAG,
 * but stores its index under `context-rag/` so the two corpora can be rebuilt
 * independently. It is opt-in through the normal retrieval mode settings.
 */
import { embed, externalConfigFrom, isLoopbackBase } from './external.js';
import { effectivePluginConfig } from './model-routing.js';
import {
  buildRagIndex, embeddingIdentity, ragCandidates, ragModeStatus, ragStats,
} from './rag.js';
import { RAG_INDEX_DIRS } from './rag-index.js';

export const CONTEXT_RAG_DIR = RAG_INDEX_DIRS.context;
/** Below this cosine the result is still shown by explicit context search, but
 * it is weak enough that it must not rescue an empty knowledge search. */
export const CONTEXT_SEMANTIC_WEAK_SCORE = 0.3;
const QUERY_VECTOR_CACHE_MS = 5 * 60 * 1000;
const EMBED_RETRY_MS = 60 * 1000;
const queryVectorCache = new Map();
const embedFailureUntil = new Map();

/**
 * Resolve whether the context feature has a usable semantic path.
 * Requires knowledge RAG-style embedding settings, but follows the context
 * override independently of the knowledge retrieval mode.
 *
 * @param {any} config
 */
export function contextSemanticPlan(config) {
  const effective = effectivePluginConfig(config ?? {});
  const mode = effective.retrievalModes?.context ?? effective.retrievalMode ?? 'local';
  if (mode === 'local') {
    return {
      mode, enabled: false, ready: false, local: false,
      reason: '上下文检索方式为本地算法（BM25），未启用语义索引。',
    };
  }
  const models = ragModeStatus(effective, mode);
  if (!models.ready) {
    return {
      mode, enabled: true, ready: false, local: false,
      missing: models.missing,
      reason: `上下文语义检索缺少：${models.missing.join('、')}。`,
    };
  }
  const endpoint = externalConfigFrom(effective);
  const identity = embeddingIdentity(endpoint);
  return {
    mode,
    enabled: true,
    ready: true,
    local: isLoopbackBase(identity.endpoint) || identity.space.startsWith('local:'),
    missing: [],
    reason: '',
    endpoint,
    identity,
    model: identity.model,
  };
}

/**
 * Build the episodic index. Every archived turn is kept; unlike knowledge
 * cards, older turns are not collapsed by semantic deduplication.
 *
 * @param {any} store
 * @param {any} endpoint
 * @param {{force?: boolean, maxDocs?: number, fetchImpl?: any, documents?: any[]}} [options]
 */
export function buildContextRagIndex(store, endpoint, options = /** @type {any} */ ({})) {
  const documents = Array.isArray(options.documents) ? options.documents : store.episodeDocuments();
  return buildRagIndex(store, endpoint, {
    ...options,
    documents,
    stripText: true,
    // Cross-episode dedupe would drop earlier turns that happen to be similar;
    // for the raw context layer every turn remains independently searchable.
    dedupe: false,
    indexDir: CONTEXT_RAG_DIR,
  });
}

/** @param {any} endpoint */
function queryEndpoint(endpoint) {
  return { ...endpoint, timeoutMs: Math.min(Number(endpoint?.timeoutMs) || 30000, 30000) };
}

/**
 * Embed one context query, with a small short-lived cache so fan-out across
 * several conversation stores does not call the model once per store.
 *
 * @param {any} plan
 * @param {string} query
 * @param {any} [fetchImpl]
 */
async function queryVector(plan, query, fetchImpl) {
  const key = `${plan.identity.space}\u0000${query}`;
  const cached = queryVectorCache.get(key);
  if (cached && Date.now() - cached.at <= QUERY_VECTOR_CACHE_MS) return cached.result;
  const retryAt = embedFailureUntil.get(plan.identity.space) ?? 0;
  if (retryAt > Date.now()) {
    return { ok: false, error: `语义检索刚连接失败，${Math.ceil((retryAt - Date.now()) / 1000)} 秒内先走词面检索。` };
  }
  let result;
  try {
    result = await embed(queryEndpoint(plan.endpoint), [query], fetchImpl ?? globalThis.fetch);
  } catch (error) {
    result = { ok: false, error: String(/** @type {any} */ (error)?.message ?? error) };
  }
  if (!result?.ok) {
    embedFailureUntil.set(plan.identity.space, Date.now() + EMBED_RETRY_MS);
    return { ok: false, error: String(result?.error ?? '查询嵌入失败') };
  }
  embedFailureUntil.delete(plan.identity.space);
  const value = { ok: true, vectors: result.vectors };
  queryVectorCache.delete(key);
  queryVectorCache.set(key, { at: Date.now(), result: value });
  while (queryVectorCache.size > 64) {
    queryVectorCache.delete(queryVectorCache.keys().next().value);
  }
  return value;
}

/**
 * Score one store's episodic index against a text query.
 *
 * Returns `ok: false` with a reason for every unavailable path so callers can
 * fall back to BM25 with an honest note instead of silently returning empty.
 *
 * @param {any} store
 * @param {string} query
 * @param {any} plan
 * @param {{topK?: number, fetchImpl?: any}} [options]
 */
export async function searchContextSemantic(store, query, plan, options = /** @type {any} */ ({})) {
  if (!plan?.ready) return { ok: false, reason: plan?.reason || 'not-ready', hits: /** @type {any[]} */ ([]) };
  const text = String(query ?? '').trim();
  if (text === '') return { ok: true, hits: [], stats: ragStats(store.root, CONTEXT_RAG_DIR) };
  const stats = ragStats(store.root, CONTEXT_RAG_DIR);
  if (stats.built !== true) {
    return { ok: false, reason: 'no-index', hits: /** @type {any[]} */ ([]), stats };
  }
  const docs = store.episodeDocuments();
  if (docs.length === 0) return { ok: true, hits: [], stats };
  const embedded = await queryVector(plan, text, options.fetchImpl);
  if (!embedded.ok) return { ok: false, reason: embedded.error, hits: /** @type {any[]} */ ([]), stats };
  const vector = embedded.vectors?.[0];
  if (!Array.isArray(vector) || vector.length === 0) {
    return { ok: false, reason: 'empty-query-vector', hits: /** @type {any[]} */ ([]), stats };
  }
  const byId = new Map(docs.map((/** @type {any} */ doc) => [doc.doc_id, doc]));
  const requestedTopK = Number(options.topK);
  const topK = Number.isInteger(requestedTopK) && requestedTopK > 0 ? requestedTopK : 20;
  const result = ragCandidates(store, vector, {
    indexDir: CONTEXT_RAG_DIR,
    topK,
    model: plan.identity.model,
    endpoint: plan.identity.endpoint,
    space: plan.identity.space,
    lookupDocs: (/** @type {string} */ id) => byId.get(id),
  });
  if (!result.ok) {
    return { ok: false, reason: result.reason || 'index-error', hits: /** @type {any[]} */ ([]), stats };
  }
  const hits = result.candidates.map((/** @type {any} */ row) => {
    const doc = row.doc;
    return {
      ...doc,
      score: Number(row.score) || 0,
      text: String(doc.text ?? ''),
      source_text: String(doc.text ?? ''),
      ...(row.matched_chunk
        ? { chunk_start: row.matched_chunk.start, chunk_chars: row.matched_chunk.chars }
        : {}),
    };
  });
  return {
    ok: true,
    used: 'semantic',
    hits,
    stats,
    model: plan.identity.model,
    skipped: result.skipped ?? 0,
    stale: result.stale ?? 0,
    truncated: result.truncated ?? 0,
  };
}
