/**
 * Retrieval orchestration: local channels, RAG candidates, RRF fusion, query
 * rewriting/reranking and conflict annotations. This is a domain service shared
 * by tools and context code; it is not a tool adapter.
 */

import { clip } from './text.js';
import { taggedText } from './egress.js';
import { buildContextSnapshot } from './context.js';
import { chat as externalChat, embed as externalEmbed, externalConfigFrom, rerank as externalRerank } from './external.js';
import { embeddingIdentity, ragCandidates, ragModeStatus, rerankCandidates } from './rag.js';
import { ragCandidatesOnWorker } from './rag-async.js';
import { effectivePluginConfig, localModelRouting, localRerankFallbacks } from './model-routing.js';
import { retrievalModeForSession, freezeRetrievalMode } from './retrieval-session.js';
import { RRF_K, applyDisclosure, reciprocalRankFusion } from './retrieval.js';
import { RETRIEVAL_DEFAULTS } from './retrieval-defaults.js';
import { WORKER_POLICY } from './worker-policy.js';
import { corpusWorkerKey, workerCorpusDocs } from './corpus-key.js';
import { detectPolarityConflicts } from './polarity.js';
import { detectClaimConflicts } from './claims.js';
import {
  contentCoverageOf, expandQueryWithContext, isStrongContentCoverage,
  isVariantConfirmedCoverage, queryVariants, shouldPreferLocalQuery,
} from './query-understanding.js';
import { USAGE_BOOST, feedbackPrior } from './usage.js';
import { processCache } from './process-cache.js';
import { foldDuplicateHits, formatHits, externalOpEndpointFrom } from './tool-format.js';
import { watchFreshnessFields } from './knowledge-watch.js';
import { scheduleLocalRagRefresh } from './rag-auto.js';

const RAG_EMBED_RETRY_MS = 30_000;
// Query embeddings are deterministic for one embedding space and variant set.
// A large task repeats the same follow-up wording across steps; caching the
// successful vectors avoids paying cloud latency/queue budget again without
// caching document text. A miss or a new embedding space simply refetches.
const QUERY_EMBED_CACHE_MS = 120_000;
const QUERY_EMBED_CACHE_MAX = 64;
const queryEmbedCache = processCache('retrieval-orchestrator.query-embeddings');
// A dead embedding endpoint used to be retried on every search, so one broken
// local service produced a fresh ECONNREFUSED warning and a timeout on every
// query. Remember the failure per embedding space and fall back immediately for
// a short window; a successful call clears it.
const ragEmbedFailureUntil = processCache('retrieval-orchestrator.rag-embed-failures');

/**
 * RAG path for `aim_search`, used only while the manual mount switch is on.
 *
 * The query is embedded once, every selected store's index is scored locally,
 * and only the merged candidates go through one optional rerank call. Any
 * failure returns a note so the caller can fall back to local retrieval.
 */
/**
 * Score rows that came from several stores on one comparable scale.
 *
 * BM25 is not comparable across corpora: its IDF grows with the store size, so
 * the same relevant document scores several times higher in a 1000-document
 * store than in a 3-document one. Dividing every store by a single global max
 * therefore promoted the biggest store systematically — a strong hit in a small
 * conversation lost to a mediocre one in a large one. Ranks are scale-free, the
 * same reason the RAG/local fusion uses RRF; the within-store normalized
 * strength only separates rows that share a rank.
 *
 * A single store keeps the original `raw / max` normalization, so the common
 * case (one conversation, or its own layer) is byte-identical to before.
 *
 * @param {Array<{raw: number, sourceKey: string}>} rows
 * @returns {number[]} one score per row, in [0, 1]
 */
/** Same constant as the fused retrieval: one RRF scale, one definition. */
export const STORE_RRF_K = RRF_K;

/**
 * Bound a cross-source candidate list while preserving the best rows from
 * every source. Without this cap a search over hundreds of conversations
 * merged `sources × 10..40` rows, then sorted and reranked all of them even
 * though only `topK` can ever be returned.
 *
 * The selection score mirrors `normalizedAcrossStores`: within-source
 * normalization plus a small per-source rank term. The kept entries are
 * returned in their original input order so downstream stable sorting and
 * tie-breaking do not depend on the budget.
 *
 * @param {any[]} entries
 * @param {number} [budget]
 * @param {(entry: any) => number} [rawOf]
 * @returns {any[]}
 */
export function boundCrossSourceEntries(
  entries,
  budget = RETRIEVAL_DEFAULTS.crossSourceCandidateBudget,
  rawOf = (entry) => entry.raw,
) {
  const limit = Number.isInteger(budget) && budget > 0
    ? budget : RETRIEVAL_DEFAULTS.crossSourceCandidateBudget;
  if (!Array.isArray(entries)) return [];
  if (entries.length <= limit) return entries.slice();
  /** @type {Map<string, Array<{entry: any, index: number, raw: number}>>} */
  const groups = new Map();
  entries.forEach((entry, index) => {
    const key = String(entry?.sourceKey ?? '');
    const raw = Math.max(0, Number(rawOf(entry)) || 0);
    const group = groups.get(key) ?? [];
    group.push({ entry, index, raw });
    groups.set(key, group);
  });
  const multiSource = groups.size > 1;
  /** @type {Array<{entry: any, index: number, raw: number, score: number}>} */
  const scored = [];
  for (const group of groups.values()) {
    const sourceMax = group.reduce((max, item) => (item.raw > max ? item.raw : max), 0);
    const ordered = [...group].sort((left, right) => (right.raw - left.raw) || (left.index - right.index));
    ordered.forEach((item, position) => {
      const within = sourceMax > 0 ? item.raw / sourceMax : 0;
      const score = multiSource
        ? ((STORE_RRF_K + 1) / (STORE_RRF_K + position + 1)) * (0.85 + 0.15 * within)
        : within;
      scored.push({ ...item, score });
    });
  }
  scored.sort((left, right) => (right.score - left.score) || (left.index - right.index));
  return scored.slice(0, limit)
    .sort((left, right) => left.index - right.index)
    .map((item) => item.entry);
}
/** @param {Array<{raw: number, sourceKey: string}>} rows */
export function normalizedAcrossStores(rows) {
  if (rows.length === 0) return [];
  /** @type {Map<string, number>} */
  const maxBySource = new Map();
  for (const row of rows) {
    const current = maxBySource.get(row.sourceKey) ?? 0;
    if (row.raw > current) maxBySource.set(row.sourceKey, row.raw);
  }
  const globalMax = [...maxBySource.values()].reduce((max, value) => (value > max ? value : max), 0);
  if (globalMax <= 0) return rows.map(() => 0);
  // Ranks inside each store, assigned from the raw score (ties keep input order).
  const ranks = new Array(rows.length).fill(1);
  if (maxBySource.size > 1) {
    const order = rows.map((_row, index) => index)
      .sort((left, right) => rows[right].raw - rows[left].raw);
    /** @type {Map<string, number>} */
    const seen = new Map();
    for (const index of order) {
      const key = rows[index].sourceKey;
      const next = (seen.get(key) ?? 0) + 1;
      seen.set(key, next);
      ranks[index] = next;
    }
  }
  return rows.map((row, index) => {
    const sourceMax = maxBySource.get(row.sourceKey) ?? 0;
    const within = sourceMax > 0 ? row.raw / sourceMax : 0;
    if (maxBySource.size <= 1) return within;
    return ((STORE_RRF_K + 1) / (STORE_RRF_K + ranks[index])) * (0.85 + 0.15 * within);
  });
}

/**
 * Exported for tests: the cross-store merge must be verifiable without standing
 * up two full memory stores.
 * @param {Array<{raw: number, sourceKey: string}>} rows
 * @returns {number[]}
 */
export function __normalizedAcrossStores(rows) {
  return normalizedAcrossStores(rows);
}

/**
 * Ranked local channel for RRF. BM25 is deliberately used instead of hybrid:
 * the point of fusion is to complement the semantic RAG channel with a lexical
 * channel, not to reproduce the same ranking twice.
 */
/**
 * Apply score-based priors inside one channel, before RRF sees it.
 *
 * RRF only consumes rank, and its scores live at 1/(k+rank) — rank 1 and rank 5
 * differ by ~0.001. Multiplying the *fused* score by 1.25 (usage) or 0.35
 * (unverified) therefore moves four or more places and destroys the rank
 * signal. Put those priors where they belong: reorder the channel first, then
 * let RRF fuse ranks only.
 * @param {any[]} rows
 * @param {Record<string, any>} weights
 * @param {any} [owner]
 */
export function rankChannelWithPriors(rows, weights, owner = null, options = /** @type {any} */ ({})) {
  const unverifiedPenalty = Number.isFinite(options.unverifiedPenalty)
    ? Math.min(1, Math.max(0, options.unverifiedPenalty))
    : 0.35;
  return (Array.isArray(rows) ? rows : []).map((row) => {
    const owned = owner === null || (
      (row.origin_key ?? '') === (owner.key ?? '')
      && (row.origin_scope ?? 'session') === (owner.scope ?? 'session')
    );
    const usage = owned && Number.isFinite(weights[row.doc_id]) ? weights[row.doc_id] : 0;
    const feedback = owned && options.feedback && typeof options.feedback === 'object'
      ? options.feedback[row.doc_id]
      : null;
    const provenance = typeof row.provenance === 'string' ? row.provenance : 'authored';
    const unverified = row.unverified === true || (provenance === 'model' && row.verified !== true);
    const confidence = Number.isFinite(row.confidence)
      ? Math.min(1, Math.max(0, row.confidence))
      : 0.8;
    const prior = 1 + USAGE_BOOST * usage;
    // Quality belongs inside the channel, before ranks are fused. Applying it
    // only after RRF made an unverified rank-1 item lose to a verified hit
    // that only appeared in one weak channel.
    const quality = (0.85 + 0.15 * confidence)
      * (unverified ? unverifiedPenalty : 1)
      * feedbackPrior(feedback);
    const base = Number.isFinite(row.local_score) ? row.local_score : (Number.isFinite(row.score) ? row.score : 0);
    return {
      ...row,
      provenance,
      unverified,
      confidence,
      usage_weight: usage,
      channel_prior: prior,
      channel_quality: quality,
      channel_score: base * prior * quality,
    };
  }).sort((left, right) => right.channel_score - left.channel_score);
}

/**
 * Apply the same hard tag/source scope to local and semantic candidates.
 * `store.search` only understands category; tag/source are post-filters so a
 * hybrid supplement cannot drift outside the SQL filter it is paired with.
 *
 * @param {any} row
 * @param {any} [options]
 */
export function matchesKnowledgeScope(row, options = {}) {
  const tag = typeof options.tag === 'string' ? options.tag.trim() : '';
  const source = typeof options.source === 'string' ? options.source.trim() : '';
  if (source !== '' && String(row?.source ?? '') !== source) return false;
  if (tag !== '') {
    const tags = Array.isArray(row?.tags) ? row.tags : [];
    if (!tags.some((/** @type {any} */ value) => String(value) === tag)) return false;
  }
  return true;
}

/**
 * @param {any[]} sources
 * @param {string} query
 * @param {any} [options]
 */
/**
 * Search a store with the deterministic query variants and keep the best hit
 * per document. Used by the local `aim_search` path so query understanding is
 * not limited to RAG mode.
 *
 * @param {any} store
 * @param {string} query
 * @param {any} options
 */
export function queryVariantHits(store, query, options) {
  const variants = queryVariants(query);
  const expansion = typeof options.expansion === 'string' ? options.expansion.trim() : '';
  if (expansion !== '' && expansion !== query && !variants.includes(expansion)) {
    variants.push(expansion);
  }
  const base = /** @type {any[]} */ (store.search(query, options))
    .filter((hit) => matchesKnowledgeScope(hit, options));
  if (variants.length <= 1) return base;
  const topK = Number.isInteger(options.topK) && options.topK > 0 ? options.topK : RETRIEVAL_DEFAULTS.topK;
  // A filled window is not enough to skip variants: on a Chinese bigram index
  // ten weak same-topic rows can fill it while the synonym query would find a
  // strong match. Skip only when the original query filled the window with
  // lexically grounded rows.
  const baseIsStrong = base.length >= topK
    && base.slice(0, topK).every((hit) => isStrongContentCoverage(contentCoverageOf(query, hit)));
  if (baseIsStrong) return base;
  // Work on copies: marking an already-present weak row as synonym-confirmed
  // must not mutate an object held by the store's search cache.
  const baseRows = base.map((hit) => ({ ...hit }));
  const seen = new Map(baseRows.map((hit) => [`${hit.origin_key ?? ''}:${hit.doc_id}`, hit]));
  const expanded = [];
  for (const variant of variants.slice(1)) {
    const expandedQuery = variant === expansion ? query : variant;
    const confirmSynonym = variant !== expansion;
    for (const hit of store.search(variant, options)) {
      if (!matchesKnowledgeScope(hit, options)) continue;
      const key = `${hit.origin_key ?? ''}:${hit.doc_id}`;
      const existing = seen.get(key);
      if (existing) {
        // A weak base row can still be the right answer; if a synonym variant
        // grounds it strongly, keep the row and judge its coverage against
        // that variant. Strong base rows are never overridden.
        const variantCoverage = contentCoverageOf(expandedQuery, hit);
        if (existing.expanded_query === undefined
          && !isStrongContentCoverage(contentCoverageOf(query, existing))
          && isStrongContentCoverage(variantCoverage)
          && (!confirmSynonym || isVariantConfirmedCoverage(variantCoverage))) {
          existing.expanded = true;
          existing.expanded_query = expandedQuery;
        }
        continue;
      }
      const variantCoverage = contentCoverageOf(expandedQuery, hit);
      if (confirmSynonym && !isVariantConfirmedCoverage(variantCoverage)) continue;
      // Variants only fill empty slots. Halve the score and sort them after
      // the original-query rows so an expansion can never displace a document
      // the user actually asked for.
      const row = {
        ...hit,
        score: (Number(hit.score) || 0) * 0.5,
        expanded: true,
        // Coverage for a synonym/particle variant must be judged against the
        // variant that actually retrieved it; context expansion is judged
        // against the original question (and bypasses noise trimming anyway).
        expanded_query: expandedQuery,
      };
      seen.set(key, row);
      expanded.push(row);
    }
  }
  expanded.sort((left, right) => (Number(right.score) || 0) - (Number(left.score) || 0));
  return [...baseRows, ...expanded];
}

/**
 * Async twin of {@link queryVariantHits}. Uses `store.searchAsync` when the
 * store provides it (FTS5 reads then run in the SQLite worker); other modes
 * fall back to the existing synchronous search inside that method.
 *
 * @param {any} store
 * @param {string} query
 * @param {any} options
 */
export async function queryVariantHitsAsync(store, query, options) {
  const variants = queryVariants(query);
  const expansion = typeof options.expansion === 'string' ? options.expansion.trim() : '';
  if (expansion !== '' && expansion !== query && !variants.includes(expansion)) {
    variants.push(expansion);
  }
  const run = (/** @type {string} */ text) => (typeof store.searchAsync === 'function'
    ? store.searchAsync(text, options)
    : Promise.resolve(store.search(text, options)));
  const base = /** @type {any[]} */ (await run(query))
    .filter((hit) => matchesKnowledgeScope(hit, options));
  if (variants.length <= 1) return base;
  const topK = Number.isInteger(options.topK) && options.topK > 0 ? options.topK : RETRIEVAL_DEFAULTS.topK;
  const baseIsStrong = base.length >= topK
    && base.slice(0, topK).every((hit) => isStrongContentCoverage(contentCoverageOf(query, hit)));
  if (baseIsStrong) return base;
  const baseRows = base.map((hit) => ({ ...hit }));
  const seen = new Map(baseRows.map((hit) => [`${hit.origin_key ?? ''}:${hit.doc_id}`, hit]));
  const expanded = [];
  // Variant searches are independent once the base query has run: the base
  // call has already warmed the worker's corpus cache, so running the variants
  // together removes round-trip latency. Merge in the original variant order
  // below so scores and expanded_query attribution stay deterministic.
  const variantResults = await Promise.all(variants.slice(1).map(async (variant) => ({
    variant,
    expandedQuery: variant === expansion ? query : variant,
    hits: /** @type {any[]} */ (await run(variant)),
  })));
  for (const { variant, expandedQuery, hits } of variantResults) {
    const confirmSynonym = variant !== expansion;
    for (const hit of hits) {
      if (!matchesKnowledgeScope(hit, options)) continue;
      const key = `${hit.origin_key ?? ''}:${hit.doc_id}`;
      const existing = seen.get(key);
      if (existing) {
        const variantCoverage = contentCoverageOf(expandedQuery, hit);
        if (existing.expanded_query === undefined
          && !isStrongContentCoverage(contentCoverageOf(query, existing))
          && isStrongContentCoverage(variantCoverage)
          && (!confirmSynonym || isVariantConfirmedCoverage(variantCoverage))) {
          existing.expanded = true;
          existing.expanded_query = expandedQuery;
        }
        continue;
      }
      const variantCoverage = contentCoverageOf(expandedQuery, hit);
      if (confirmSynonym && !isVariantConfirmedCoverage(variantCoverage)) continue;
      const row = {
        ...hit,
        score: (Number(hit.score) || 0) * 0.5,
        expanded: true,
        expanded_query: expandedQuery,
      };
      seen.set(key, row);
      expanded.push(row);
    }
  }
  expanded.sort((left, right) => (Number(right.score) || 0) - (Number(left.score) || 0));
  return [...baseRows, ...expanded];
}

/**
 * Build the deterministic query variant list used by the local RRF channel.
 * @param {string} query
 * @param {any} options
 */
function localRrfVariants(query, options) {
  const variants = queryVariants(query);
  const expansion = typeof options.expansion === 'string' ? options.expansion.trim() : '';
  if (expansion !== '' && expansion !== query && !variants.includes(expansion)) {
    variants.push(expansion);
  }
  return { variants, expansion };
}

/** @param {any} options */
function localRrfSearchOptions(options) {
  return {
    category: options.category ?? null,
    mode: 'bm25',
    topK: 40,
    detail: 'full',
    tagText: true,
    ...(Number.isFinite(options.recencyWeight) && options.recencyWeight > 0
      ? {
        recencyWeight: options.recencyWeight,
        recencyWindowHours: options.recencyWindowHours,
        recencyGapFill: options.recencyGapFill,
      }
      : {}),
  };
}

/**
 * Weak same-topic rows can fill the candidate window on a unigram/bigram
 * index. Only skip variants when the window is filled with grounded rows.
 * @param {string} query
 * @param {any[]} base
 */
function localRrfBaseIsStrong(query, base) {
  return base.length >= 40
    && base.slice(0, 40).every((hit) => isStrongContentCoverage(contentCoverageOf(query, hit)));
}

/**
 * Merge one variant's hits after the base query. Expanded docs enter below the
 * original-query candidates and carry half the raw score, so a synonym cannot
 * promote a document.
 * @param {any[]} found
 * @param {Set<string>} seen
 * @param {any[]} hits
 * @param {string} variant
 * @param {string} expansion
 * @param {string} query
 * @param {any} sourceKey
 */
function appendLocalRrfVariantHits(found, seen, hits, variant, expansion, query, sourceKey) {
  for (const hit of hits) {
    const key = `${hit.doc_id}:${hit.origin_key ?? sourceKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const raw = Number.isFinite(hit.bm25_score) ? hit.bm25_score : hit.score;
    found.push({
      ...hit,
      bm25_score: (Number(raw) || 0) * 0.5,
      expanded: true,
      expanded_query: variant === expansion ? query : variant,
    });
  }
}

/**
 * Rank already-collected local findings per source and across sources. Shared
 * by the sync and async channels so both produce identical rows and ordering.
 * @param {any[]} sources
 * @param {any[][]} foundBySource
 * @param {any} options
 */
function rankLocalRrfRows(sources, foundBySource, options) {
  /** @type {Array<{row: any, raw: number, sourceKey: string}>} */
  const entries = [];
  for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex += 1) {
    const source = sources[sourceIndex];
    const found = foundBySource[sourceIndex] ?? [];
    // `hit.score` already carries confidence/unverified penalties from local
    // retrieval. Two signals rank a row here: lexical BM25 and recency. They
    // are fused with the same RRF every other channel uses, instead of adding
    // the recency bonus to the raw BM25 value — that made the time signal's
    // weight depend on the magnitude of the BM25 score, so the same
    // `recencyWeight` meant something different here than in the local path.
    /** @param {any} hit */
    const lexical = (hit) => {
      const base = Number.isFinite(hit.bm25_score) ? hit.bm25_score : hit.score;
      return Number(base) || 0;
    };
    const recencyWeight = Number(options.recencyWeight);
    const recencyRanked = Number.isFinite(recencyWeight) && recencyWeight > 0
      ? found.filter((hit) => Number.isInteger(hit.recency_rank))
        .sort((left, right) => left.recency_rank - right.recency_rank)
      : [];
    let fusedLocalScores = null;
    if (recencyRanked.length > 0) {
      // Equal lexical scores are ordered by recency: with the old additive
      // formula a tie was won by the newer row, and that is the ordering RRF
      // must see too (otherwise the tie-break alone decides the fusion).
      const tieRank = /** @param {any} hit */ (hit) => (Number.isInteger(hit.recency_rank)
        ? hit.recency_rank : Number.MAX_SAFE_INTEGER);
      const lexicalRanked = [...found].sort((left, right) => (lexical(right) - lexical(left))
        || (tieRank(left) - tieRank(right)));
      fusedLocalScores = new Map(reciprocalRankFusion([
        { name: 'local', rows: lexicalRanked, weight: 1 },
        { name: 'recency', rows: recencyRanked, weight: recencyWeight },
      ], { k: RRF_K, keyOf: /** @param {any} row */ (row) => String(row.doc_id) })
        .map(/** @param {any} row */ (row) => [String(row.doc_id), row.rrf_score]));
    }
    for (const hit of found) {
      const fused = fusedLocalScores?.get(String(hit.doc_id));
      entries.push({
        row: {
          ...hit,
          local_score: 0,
          origin_label: source.label,
          origin_key: source.key,
          origin_scope: source.scope,
        },
        raw: Math.max(0, fused ?? lexical(hit)),
        sourceKey: String(sourceIndex),
      });
    }
  }
  // Each store is ranked on its own scale; the source index is the grouping key,
  // so two layers that happen to share a key are still separate corpora.
  const boundedEntries = boundCrossSourceEntries(entries, RETRIEVAL_DEFAULTS.crossSourceCandidateBudget);
  const scores = normalizedAcrossStores(boundedEntries.map((entry) => ({ raw: entry.raw, sourceKey: entry.sourceKey })));
  const rows = boundedEntries.map((entry, index) => ({ ...entry.row, local_score: scores[index] }));
  rows.sort((left, right) => right.local_score - left.local_score);
  return rows;
}

/**
 * @param {any[]} sources
 * @param {string} query
 * @param {any} [options]
 */
export function localRrfRows(sources, query, options = /** @type {any} */ ({})) {
  const { variants, expansion } = localRrfVariants(query, options);
  const searchOptions = localRrfSearchOptions(options);
  const foundBySource = sources.map((source) => {
    const base = /** @type {any[]} */ (source.store.search(query, searchOptions))
      .filter((hit) => matchesKnowledgeScope(hit, options));
    const seen = new Set();
    /** @type {any[]} */
    const found = [];
    for (const hit of base) {
      seen.add(`${hit.doc_id}:${hit.origin_key ?? source.key}`);
      found.push(hit);
    }
    if (!localRrfBaseIsStrong(query, base)) {
      for (const variant of variants.slice(1)) {
        const variantHits = /** @type {any[]} */ (source.store.search(variant, searchOptions))
          .filter((hit) => matchesKnowledgeScope(hit, options));
        appendLocalRrfVariantHits(found, seen, variantHits, variant, expansion, query, source.key);
      }
    }
    return found;
  });
  return rankLocalRrfRows(sources, foundBySource, options);
}

/**
 * Async twin of {@link localRrfRows}. Sources and their remaining query
 * variants run concurrently when a store provides `searchAsync`; results are
 * still merged in source and variant order before ranking.
 * @param {any[]} sources
 * @param {string} query
 * @param {any} [options]
 */
export async function localRrfRowsAsync(sources, query, options = /** @type {any} */ ({})) {
  const { variants, expansion } = localRrfVariants(query, options);
  const searchOptions = localRrfSearchOptions(options);
  const foundBySource = await Promise.all(sources.map(async (source) => {
    const search = (/** @type {string} */ text) => (typeof source.store.searchAsync === 'function'
      ? source.store.searchAsync(text, searchOptions)
      : Promise.resolve(source.store.search(text, searchOptions)));
    const base = /** @type {any[]} */ (await search(query))
      .filter((hit) => matchesKnowledgeScope(hit, options));
    const seen = new Set();
    /** @type {any[]} */
    const found = [];
    for (const hit of base) {
      seen.add(`${hit.doc_id}:${hit.origin_key ?? source.key}`);
      found.push(hit);
    }
    if (!localRrfBaseIsStrong(query, base)) {
      const variantResults = await Promise.all(variants.slice(1).map(async (variant) => ({
        variant,
        hits: /** @type {any[]} */ (await search(variant))
          .filter((hit) => matchesKnowledgeScope(hit, options)),
      })));
      for (const { variant, hits } of variantResults) {
        appendLocalRrfVariantHits(found, seen, hits, variant, expansion, query, source.key);
      }
    }
    return found;
  }));
  return rankLocalRrfRows(sources, foundBySource, options);
}

/**
 * Expand a referential question ("上次那个 bug") with terms from the turns
 * that preceded it. The model calling aim_search has the conversation, so no
 * extra model call is needed; the expansion is appended and later merged as a
 * fill-only variant, never replacing the original words.
 *
 * @param {any} config
 * @param {any} exec
 * @param {string} query
 * @returns {string} '' when expansion is off or the question is not referential
 */
export function sessionQueryExpansion(config, exec, query) {
  if (config.queryExpand === false) return '';
  const session = exec?.agent?.session;
  if (!session || typeof session.ownEvents !== 'function') return '';
  try {
    const built = buildContextSnapshot(session.ownEvents(), { maxChars: 4000 });
    return expandQueryWithContext(query, built?.text ?? '') ?? '';
  } catch {
    return '';
  }
}

/**
 * Ask the configured chat model for a few alternative search queries.
 *
 * Only the query text leaves the process — never memory content. Replies are
 * validated and capped; a missing endpoint, a timeout, or an unparsable reply
 * simply yields no rewrites, so the caller keeps the original results.
 *
 * @param {any} config
 * @param {string} query
 * @returns {Promise<string[]>}
 */
export async function llmQueryRewrites(config, query, timeoutMs = 4000) {
  // The rewrite is a ceiling layer: keep its wait short so a slow chat model
  // cannot turn an already-computed BM25 result into a multi-second stall.
  const endpoint = externalOpEndpointFrom(effectivePluginConfig(config), Math.max(1000, Math.min(12000, timeoutMs)));
  const result = await externalChat(endpoint, {
    messages: [
      {
        role: 'system',
        content: '你是检索查询改写器。只输出一个 JSON 字符串数组，最多 3 条简短检索查询，保持原语言；'
          + '补全同义词、缩写和可能的术语，不要解释，不要编造事实。',
      },
      { role: 'user', content: `原查询：${query}` },
    ],
    temperature: 0,
    maxTokens: 200,
  });
  if (result.ok !== true) return [];
  return parseRewriteList(result.text, query);
}

/**
 * Parse the rewrite reply leniently: a JSON array is expected, but a model that
 * wraps it in prose or code fences still yields its quoted strings.
 *
 * @param {unknown} text
 * @param {string} query
 * @returns {string[]}
 */
export function parseRewriteList(text, query) {
  const cleaned = String(text ?? '').replace(/```(?:json)?/gi, '').trim();
  const original = query.trim();
  let items = [];
  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) items = parsed;
  } catch {
    // Fall through to the quoted-string scan.
  }
  if (items.length === 0) {
    items = [...cleaned.matchAll(/"([^"\n]{2,100})"/g)].map((match) => match[1]);
  }
  const seen = new Set([original]);
  const rewrites = [];
  for (const raw of items) {
    const value = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (value.length < 2 || value.length > 100) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    rewrites.push(value);
    if (rewrites.length >= 3) break;
  }
  return rewrites;
}

/**
 * Optional final-stage rerank for the local BM25 path.
 *
 * The default path is untouched: nothing leaves the process unless a rerank
 * model is configured (and either `localRerank` / hybrid retrieval asked for
 * it, or the caller passes a fallback list). Candidates outside the reranked
 * window keep their order after it, so a flaky server can only reorder the
 * head, never erase hits.
 *
 * A primary reranker can answer 200 with all-zero / all-identical scores (some
 * llama.cpp builds load a modal that is not a usable cross-encoder). When that
 * happens, try another ready local rerank engine before falling back to BM25;
 * this is what lets a Qwen3 reranker cover a jina reranker that returns noise.
 *
 * @param {any} endpoint
 * @param {string} query
 * @param {any[]} rows
 * @param {Array<{baseUrl: string, model: string, id?: string}>} [fallbacks]
 * @returns {Promise<{rows: any[], applied: boolean, note: string}>}
 */
export async function rerankLocalCandidates(endpoint, query, rows, fallbacks = []) {
  const window = rows.slice(0, 24);
  if (window.length < 2) return { rows, applied: false, note: '' };
  const documents = window.map((hit) => clip(taggedText(hit.text), 1200));
  /** @type {Array<{endpoint: any, label: string}>} */
  const attempts = [{ endpoint, label: '' }];
  for (const fallback of Array.isArray(fallbacks) ? fallbacks : []) {
    if (!fallback || typeof fallback.baseUrl !== 'string' || fallback.baseUrl.trim() === '') continue;
    const baseUrl = fallback.baseUrl.trim().replace(/\/+$/, '');
    if (baseUrl === String(endpoint?.rerankBaseUrl ?? '').trim().replace(/\/+$/, '')) continue;
    attempts.push({
      endpoint: externalConfigFrom({
        externalRerankBaseUrl: baseUrl,
        externalRerankModel: fallback.model,
        externalTimeoutMs: endpoint?.timeoutMs,
      }),
      label: String(fallback.model ?? fallback.id ?? '本地 Rerank'),
    });
  }

  let failure = '';
  for (let attemptIndex = 0; attemptIndex < attempts.length; attemptIndex += 1) {
    const attempt = attempts[attemptIndex];
    const result = await externalRerank(attempt.endpoint, { query, documents, topN: window.length });
    if (!result.ok) {
      failure = `本地重排不可用（${result.error}）`;
      continue;
    }
    const scored = [];
    let strongest = 0;
    for (const row of result.results ?? []) {
      if (!Number.isInteger(row.index) || !window[row.index]) continue;
      const score = Number(row.score);
      if (!Number.isFinite(score)) continue;
      strongest = Math.max(strongest, Math.abs(score));
      scored.push({ ...window[row.index], rerank_score: score, score });
    }
    // Cross-encoder probabilities normally occupy a human-scale range; a
    // loaded model that returns 1e-8..1e-5 is the signature of an incompatible
    // rerank template, not a valid near-zero ranking. Keep the BM25 order for
    // those, then try the next local reranker.
    const distinct = new Set(scored.map((row) => row.rerank_score.toPrecision(12))).size;
    if (scored.length === 0 || strongest < 1e-4 || distinct < 2) {
      failure = '本地重排返回了全零/退化分数';
      continue;
    }
    scored.sort((left, right) => right.rerank_score - left.rerank_score);
    const prefix = attemptIndex === 0
      ? ''
      : `主 Rerank 不可用或退化，已改用 ${attempt.label}。`;
    return {
      rows: [...scored, ...rows.slice(window.length)],
      applied: true,
      note: prefix,
    };
  }
  return {
    rows,
    applied: false,
    note: failure === '' ? '本地重排没有返回可用结果，按 BM25 顺序返回。' : `${failure}，按 BM25 顺序返回。`,
  };
}

/**
 * Mark contradictory top candidates and build the shared warning text. Both
 * the RAG path and the default zero-model local path call this, so a trap query
 * cannot look trustworthy only because RAG is disabled.
 *
 * @param {any[]} rows
 * @param {string} query
 * @returns {{polarityConflicts: any[], claimConflicts: any[], note: string}}
 */
export function annotateConflictFlags(rows, query) {
  const list = Array.isArray(rows) ? rows : [];
  const polarityConflicts = detectPolarityConflicts(list, query);
  if (polarityConflicts.length > 0) {
    const conflicted = new Set(polarityConflicts.flatMap((item) => [item.left, item.right]));
    for (const row of list) {
      if (conflicted.has(row.doc_id)) row.polarity_conflict = true;
    }
  }
  // A polarity warning only fires for yes/no queries. The verified-but-wrong
  // trap is broader: same subject, opposite claim, no fixed antonym. Mark those
  // rows too; this is a provenance signal, not a truth oracle.
  const claimConflicts = detectClaimConflicts(list);
  if (claimConflicts.length > 0) {
    const conflicted = new Set(claimConflicts.flatMap((item) => [item.left, item.right]));
    for (const row of list) {
      if (conflicted.has(row.doc_id)) row.claim_conflict = true;
    }
  }
  const polarityNote = polarityConflicts.length === 0
    ? ''
    : `\n⚠ 极性冲突：${polarityConflicts
      .slice(0, 3)
      .map((item) => `${item.left || '?'} ↔ ${item.right || '?'}`)
      .join('；')}。这些候选在默认开关/是否需要/唯一性等状态上互相矛盾；top-1 不是事实裁决，请核对来源与证据后再回答。`;
  const claimNote = claimConflicts.length === 0
    ? ''
    : `\n⚠ 语义冲突：${claimConflicts
      .slice(0, 3)
      .map((item) => `${item.left || '?'} ↔ ${item.right || '?'}（${item.type}）`)
      .join('；')}。这些候选 Subject 相同但断言相反；verified 只能说明“曾被确认”，不能证明这条文本是对的。请当作未解决的冲突，不要直接按排名选边。`;
  return { polarityConflicts, claimConflicts, note: `${polarityNote}${claimNote}` };
}

/**
 * @param {any} config
 * @param {any[]} sources
 * @param {string} query
 * @param {any} [options]
 */
export async function searchWithRag(config, sources, query, options = /** @type {any} */ ({})) {
  const effective = effectivePluginConfig(config);
  // Exact/policy queries are better served by the local lexical path; the
  // caller uses this to avoid paying for embedding + rerank and, more
  // importantly, to keep a correct exact hit from being reordered by a
  // topical cross-encoder. The benchmark arm can opt out with
  // `respectLocalFirst: false`.
  if (options.respectLocalFirst === true && shouldPreferLocalQuery(query)) {
    return { ok: false, note: '' };
  }
  const excludeDocIds = options.excludeDocIds instanceof Set
    ? options.excludeDocIds
    : new Set(Array.isArray(options.excludeDocIds) ? options.excludeDocIds.map(String) : []);
  const sessionId = options.sessionId ?? '';
  // MCP uses a synthetic `mcp-<pid>` session that never emits DSH turn/end, so
  // freezing its mode would make a later config change (for example to local,
  // to stop external egress) stay invisible for the life of the process.
  const freezable = sessionId !== '' && !sessionId.startsWith('mcp-');
  let frozenMode = freezable ? retrievalModeForSession(sessionId) : null;
  if (frozenMode === null) {
    // The turn/start event normally freezes this first. A direct tool call
    // (older host, MCP, benchmark) can arrive before that event; freeze the
    // resolved value lazily so the second call in the same context cannot pick
    // a different mode.
    const resolvedMode = String(effective.ragMode ?? 'local');
    if (freezable) freezeRetrievalMode(sessionId, resolvedMode);
    frozenMode = resolvedMode;
  }
  const mode = /** @type {'local'|'embedding'|'hybrid'} */ (frozenMode ?? 'local');
  if (mode === 'local') {
    return {
      ok: false,
      note: '当前 RAG 模式是「本地算法」：aim_search 默认只用 BM25；需要语义召回时，把模式切到「Embedding 语义」或「Embedding + Rerank」。',
    };
  }
  const models = ragModeStatus(effective, mode);
  if (!models.ready) {
    return {
      ok: false,
      note: `${mode === 'embedding' ? 'Embedding 语义' : 'Embedding + Rerank'} 模式缺少：${models.missing.join('、')}。`
        + '\n请在面板「外部模型」里补齐后重试；已回退本地检索。',
    };
  }
  const endpoint = externalOpEndpointFrom(effective, 30000);
  const identity = embeddingIdentity(endpoint);
  // Knowledge search lazily creates its first local semantic index, mirroring
  // context search's local-only first build. Require an engine this process
  // actually knows is ready, not merely a loopback URL: hand-configured
  // Ollama/LM Studio endpoints (and mock test servers) keep their explicit
  // index semantics. Cloud endpoints never reach this path.
  const localEmbeddingEngine = localModelRouting(effective).embedding;
  const localEngineBase = String(localEmbeddingEngine?.baseUrl ?? '').replace(/\/+$/, '');
  const localEngineUsed = localEngineBase !== ''
    && identity.space.startsWith('local:')
    && localEngineBase === String(identity.endpoint).replace(/\/+$/, '');
  const retryAt = ragEmbedFailureUntil.get(identity.space) ?? 0;
  if (retryAt > Date.now()) {
    return {
      ok: false,
      note: `语义检索刚刚连接失败，${Math.ceil((retryAt - Date.now()) / 1000)} 秒内先走本地检索；`
        + '如需语义检索，请检查外部模型服务后重启插件或等待冷却结束。',
    };
  }
  const variants = queryVariants(query);
  const embedCacheKey = `${identity.space}\u0000${variants.join('\u0000')}`;
  const cachedEmbed = queryEmbedCache.get(embedCacheKey);
  const embedded = cachedEmbed && Date.now() - cachedEmbed.at <= QUERY_EMBED_CACHE_MS
    ? { ok: true, vectors: cachedEmbed.vectors }
    : await externalEmbed(endpoint, variants);
  if (embedded.ok) {
    if (!cachedEmbed || cachedEmbed.vectors !== embedded.vectors) {
      queryEmbedCache.delete(embedCacheKey);
      queryEmbedCache.set(embedCacheKey, { at: Date.now(), vectors: embedded.vectors });
      while (queryEmbedCache.size > QUERY_EMBED_CACHE_MAX) {
        queryEmbedCache.delete(queryEmbedCache.keys().next().value);
      }
    }
  }
  if (!embedded.ok) {
    ragEmbedFailureUntil.set(identity.space, Date.now() + RAG_EMBED_RETRY_MS);
    return {
      ok: false,
      note: `RAG 已挂载，但查询嵌入失败：${embedded.error}\n已回退本地检索；`
        + `${RAG_EMBED_RETRY_MS / 1000} 秒内后续查询会直接使用本地检索。`,
    };
  }
  ragEmbedFailureUntil.delete(identity.space);
  const vectors = embedded.vectors;
  // The RAG worker reads each store's sharded index itself; pre-parsing every
  // shard here would duplicate that work on the main thread. The synchronous
  // fallback still reads through the shared index cache when the worker fails.
  const candidates = [];
  let indexedStores = 0;
  let unindexedStores = 0;
  let staleStores = 0;
  /** @type {any[]} */
  const unindexedSources = [];
  /** @type {any[]} */
  const staleSources = [];
  let staleCandidates = 0;
  let truncatedCandidates = 0;
  let staleDetail = '';
  let workerBusy = false;
  /** @param {any} row */
  const describeStale = (row) => {
    if (row.reason === 'dim-mismatch') {
      return `索引维度 ${row.indexDim}d，当前查询维度 ${row.queryDim}d`;
    }
    if (row.reason === 'model-mismatch') {
      return `索引模型 ${row.indexModel || '未知'}，当前模型 ${row.currentModel}`;
    }
    if (row.reason === 'endpoint-mismatch') {
      return `索引地址 ${row.indexEndpoint || '未知'}，当前地址 ${row.currentEndpoint}`;
    }
    if (row.reason === 'worker-timeout') return '检索 worker 繁忙或超时';
    return '';
  };
  const ragSourceConcurrency = Math.max(1, WORKER_POLICY.heavyWorkers);
  for (let batchStart = 0; batchStart < sources.length; batchStart += ragSourceConcurrency) {
    const batch = sources.slice(batchStart, batchStart + ragSourceConcurrency);
    const collected = await Promise.all(batch.map(async (source) => {
      // Merge variants at the document level: keep the best cosine for each doc,
      // then let the reranker see one row per document. This is multi-query
      // retrieval without letting a synonym variant replace the original query.
      const merged = new Map();
      let sourceIndexed = false;
      let sourceStale = 0;
      let sourceTruncated = 0;
      let lastFailure = null;
      let sourceWorkerBusy = false;
      const sourceDocs = /** @type {any[]} */ (source.store.documents());
      const workerKey = corpusWorkerKey(source.store.root, source.store._knowledgeGeneration, sourceDocs);
      const workerDocs = workerCorpusDocs(sourceDocs);
      for (const vector of vectors) {
        let result;
        try {
          result = await ragCandidatesOnWorker(workerKey, source.store.root, workerDocs, vector, {
            topK: 40,
            category: options.category ?? null,
            tag: options.tag ?? '',
            source: options.source ?? '',
            model: identity.model,
            endpoint: identity.endpoint,
            space: identity.space,
          });
        } catch (error) {
          const code = /** @type {any} */ (error)?.code;
          if (code === 'WORKER_TIMEOUT' || code === 'WORKER_BUSY') {
            lastFailure = { ok: false, reason: 'worker-timeout' };
            sourceWorkerBusy = true;
            continue;
          }
          result = ragCandidates(source.store, vector, {
            topK: 40,
            category: options.category ?? null,
            tag: options.tag ?? '',
            source: options.source ?? '',
            model: identity.model,
            endpoint: identity.endpoint,
            space: identity.space,
          });
        }
        if (!result.ok) {
          lastFailure = result;
          continue;
        }
        sourceIndexed = true;
        sourceStale = Math.max(sourceStale, Number(result.stale) || 0);
        sourceTruncated = Math.max(sourceTruncated, Number(result.truncated) || 0);
        for (const row of result.candidates) {
          const key = row.doc.doc_id;
          const existing = merged.get(key);
          if (!existing || row.score > existing.score) merged.set(key, { ...row, source });
        }
      }
      return { source, merged, sourceIndexed, sourceStale, sourceTruncated, lastFailure, sourceWorkerBusy };
    }));
    for (const outcome of collected) {
      const { source, merged, sourceIndexed, sourceStale, sourceTruncated, lastFailure, sourceWorkerBusy } = outcome;
      if (sourceWorkerBusy) workerBusy = true;
      if (!sourceIndexed) {
        if (lastFailure?.reason === 'no-index') {
          unindexedStores += 1;
          unindexedSources.push(source);
        } else {
          staleStores += 1;
          staleSources.push(source);
          if (staleDetail === '' && lastFailure) staleDetail = describeStale(lastFailure);
        }
        continue;
      }
      indexedStores += 1;
      staleCandidates += sourceStale;
      truncatedCandidates += sourceTruncated;
      for (const row of merged.values()) candidates.push(row);
      // Keep the semantic channel's merge window bounded as well. Cosine scores
      // are comparable across stores, so retaining the best rows cannot hide a
      // higher-ranked candidate from the final top-50/rerank window.
      if (candidates.length > RETRIEVAL_DEFAULTS.crossSourceCandidateBudget) {
        candidates.sort((left, right) => right.score - left.score);
        candidates.length = RETRIEVAL_DEFAULTS.crossSourceCandidateBudget;
      }
    }
  }
  let localIndexScheduled = false;
  if (localEngineUsed && !workerBusy && (unindexedSources.length > 0 || staleSources.length > 0)) {
    for (const source of [...unindexedSources, ...staleSources]) {
      if (scheduleLocalRagRefresh(effective, source.store, { allowCreate: true, delayMs: 0 })) {
        localIndexScheduled = true;
      }
    }
  }
  if (indexedStores === 0) {
    if (workerBusy) {
      return {
        ok: false,
        note: 'RAG 检索 worker 繁忙或超时，本轮不执行同线程重算；请稍后重试。',
      };
    }
    if (staleStores > 0) {
      return {
        ok: false,
        note: `RAG 索引与当前嵌入配置不一致（${staleDetail}）——`
          + (localIndexScheduled
            ? '本机 Embedding 已就绪，正在后台重建本地索引；本次先回退本地检索，完成后再次检索即可。'
            : '换 provider / 模型后索引需要重建：请在面板点「建立/更新索引」，或运行 aim_memory action=index。\n已回退本地检索。'),
      };
    }
    return {
      ok: false,
      note: `RAG 已挂载，但所选范围还没有索引（${unindexedStores} 个存储）——`
        + (localIndexScheduled
          ? '本机 Embedding 已就绪，正在后台建立语义索引；本次先回退本地检索，完成后再次检索即可。'
          : '先运行 aim_memory action=index。\n已回退本地检索。'),
    };
  }
  candidates.sort((left, right) => right.score - left.score);
  let ragLabel = mode === 'embedding' ? 'Embedding 语义' : 'Embedding + Rerank';
  /** @type {any[]} */
  let ragHits;
  let ragVia = mode === 'embedding' ? 'embedding' : 'rerank';
  let ragFallbackNote = '';
  // Keep 50 candidates for RRF. Cutting the semantic channel at 20 made
  // `top_k > 20` impossible and hid ranks 21–40 from the reranker, exactly
  // where cosine-only matches tend to sit.
  const ragCandidateLimit = 50;
  if (mode === 'embedding') {
    // Embedding-only mode keeps cosine order; no rerank model is required.
    ragHits = candidates.slice(0, ragCandidateLimit).map((row) => ({ ...row, score: row.score }));
  } else {
    const rerankFallbacks = localRerankFallbacks(effective).map((fallback) => externalConfigFrom({
      externalRerankBaseUrl: fallback.baseUrl,
      externalRerankModel: fallback.model,
      externalTimeoutMs: effective.externalTimeoutMs,
    }));
    const reranked = /** @type {any} */ (await rerankCandidates(endpoint, query, candidates.slice(0, ragCandidateLimit), {
      topK: Math.min(candidates.length, ragCandidateLimit),
      fallbacks: rerankFallbacks,
    }));
    if (reranked.ok !== true || reranked.via !== 'rerank') {
      // A flaky reranker must not erase the semantic channel. Fall back to the
      // embedding order and say so, instead of silently reverting to BM25.
      ragHits = candidates.slice(0, ragCandidateLimit);
      ragVia = 'embedding-fallback';
      ragLabel = 'Embedding（Rerank 不可用，按余弦）';
      ragFallbackNote = `Rerank 不可用（${reranked.rerankError ?? reranked.error ?? '未配置或请求失败'}），`
        + '已保留 Embedding 余弦通道。';
    } else {
      ragHits = /** @type {any[]} */ (reranked.hits);
      if (typeof reranked.rerankFallback === 'string' && reranked.rerankFallback !== '') {
        ragFallbackNote = reranked.rerankFallback;
      }
    }
  }
  const covers = `范围：${sources.map((source) => source.label).join(' + ')}`
    + (unindexedStores > 0 ? `（${unindexedStores} 个存储还没有 RAG 索引，只参与本地 BM25 通道）` : '')
    + (staleStores > 0 ? `（${staleStores} 个存储的 RAG 索引与当前嵌入配置不一致，已跳过 RAG 通道；仍参与本地 BM25）` : '')
    + (staleCandidates > 0
      ? `（${staleCandidates} 篇文档的索引向量已过期，未参与 RAG；本地 BM25 仍覆盖，建议重建索引）`
      : '')
    + (truncatedCandidates > 0
      ? `（${truncatedCandidates} 篇旧文档超出 RAG maxDocs，只参与本地 BM25；语义通道看不到它们）`
      : '')
    + (localIndexScheduled ? '（本机 Embedding 正在后台补建缺失/过期索引，完成后重新检索可用）' : '');
  // RRF needs both channels on the same result page. RAG is the semantic
  // channel; local BM25 is the lexical channel. The local channel sees every
  // JSON knowledge document, including those the index-level semantic dedupe
  // deliberately left out, so the two paths no longer disagree about existence.
  const callerStore = options.store ?? null;
  const callerOwner = options.owner && typeof options.owner === 'object' ? options.owner : null;
  const weights = callerStore && typeof callerStore.knowledgeWeights === 'function'
    ? callerStore.knowledgeWeights()
    : {};
  const feedback = callerStore && typeof callerStore.knowledgeFeedback === 'function'
    ? callerStore.knowledgeFeedback()
    : {};
  const ragRows = /** @type {any[]} */ (ragHits).filter((row) => !excludeDocIds.has(String(row.doc?.doc_id ?? ''))).map((row, index) => {
    const provenance = typeof row.doc.provenance === 'string' ? row.doc.provenance : 'authored';
    const matched = row.matched_chunk;
    return {
      doc_id: row.doc.doc_id,
      text: row.doc.text,
      category: row.doc.category,
      source: row.doc.source,
      url: row.doc.url,
      provenance,
      unverified: provenance === 'model' && row.doc.verified !== true,
      confidence: Number.isFinite(row.doc.confidence)
        ? Math.min(1, Math.max(0, row.doc.confidence))
        : 0.8,
      changes_count: Number.isInteger(row.doc.changes_count)
        ? row.doc.changes_count
        : (Array.isArray(row.doc.changes) ? row.doc.changes.length : 0),
      // The RAG channel reranks one section, not the whole page. Carry its
      // offset so the summary opens at the evidence instead of character zero.
      chunked: Boolean(matched),
      chunk_index: matched ? matched.index : null,
      chunk_start: matched ? matched.start : null,
      chunk_chars: matched ? matched.chars : null,
      score: row.score,
      rag_rank: index + 1,
      ...watchFreshnessFields(row.doc),
      origin_label: row.source.label,
      origin_key: row.source.key,
      origin_scope: row.source.scope,
    };
  });
  const denseOnly = effective.ragFusion === 'dense';
  const localRows = denseOnly ? [] : (await localRrfRowsAsync(sources, query, {
    category: options.category ?? null,
    tag: options.tag ?? '',
    source: options.source ?? '',
    expansion: options.expansion,
    recencyWeight: effective.recencyWeight,
    recencyWindowHours: effective.recencyWindowHours,
    recencyGapFill: effective.recencyGapFill,
  })).filter((row) => !excludeDocIds.has(String(row.doc_id ?? '')));
  // Priors belong inside a channel, not on top of the fused RRF score. This also
  // makes `RAG#` / `BM25#` in the output describe the order RRF actually saw.
  const ragChannel = rankChannelWithPriors(ragRows, weights, callerOwner, { ...options, feedback });
  let ranked;
  if (denseOnly) {
    // `ragFusion=dense`: the semantic channel is the complete ranking. Priors
    // (usage, confirmation, confidence) still run inside the channel; the raw
    // JSON lexical fallback is intentionally not mixed in. The local-first
    // guard above still protects exact/policy queries before we get here.
    ranked = ragChannel.map((row, index) => ({
      ...row,
      rag_rank: index + 1,
      rrf_ranks: { rag: index + 1 },
      rrf_score_raw: row.channel_score,
      rrf_score: row.channel_score,
      score: row.channel_score,
      post_rrf_prior: 1,
    }));
  } else {
    const localChannel = rankChannelWithPriors(localRows, weights, callerOwner, { ...options, feedback });
    // Optional experiment knob: the semantic channel can be weighted more than
    // the lexical one. The default remains 1:1, so existing callers are unchanged.
    const ragWeight = Number.isFinite(options.ragWeight) && options.ragWeight > 0
      ? options.ragWeight
      : 1;
    const localWeight = Number.isFinite(options.localWeight) && options.localWeight > 0
      ? options.localWeight
      : 1;
    const fused = reciprocalRankFusion([
      { name: 'rag', rows: ragChannel, weight: ragWeight },
      { name: 'local', rows: localChannel, weight: localWeight },
    ], { k: RRF_K });
    ranked = fused
      .map((row) => {
        // A document present in only one channel has one strong signal; a
        // document present in both may be mediocre in each. With k=10, two
        // mediocre ranks 11 cost 2/21≈0.095, which still loses to a single-
        // channel rank 1 (1/11≈0.091) — close, hence the normalization below.
        // Normalize by the number of channels that actually matched: a
        // two-channel top hit still wins, but a merely mediocre two-channel hit
        // no longer buries a semantic rank 1.
        const channelCount = row.rrf_ranks && typeof row.rrf_ranks === 'object'
          ? Object.keys(row.rrf_ranks).length
          : 1;
        const rrfScore = row.rrf_score / Math.sqrt(Math.max(1, channelCount));
        return {
          ...row,
          rrf_score_raw: row.rrf_score,
          rrf_score: rrfScore,
          // Usage/confidence/unverified priors already reordered each channel;
          // applying them again here would double-penalize a single-channel hit.
          score: rrfScore,
          post_rrf_prior: 1,
        };
      })
      .sort((left, right) => right.score - left.score);
  }
  const { polarityConflicts, claimConflicts, note: conflictNote } = annotateConflictFlags(ranked, query);
  if (ranked.length === 0) {
    return {
      ok: true,
      empty: true,
      resolved_mode: mode,
      resolved_fusion: denseOnly ? 'dense' : 'rrf',
      text: denseOnly
        ? `Dense 语义排序（语义通道 ${ragRows.length} 条（${ragLabel}））没有命中「${query}」。\n${covers}`
        : `RRF 融合（RAG ${ragRows.length} 条（${ragLabel}）+ 本地 BM25 ${localRows.length} 条）没有命中「${query}」。\n${covers}`,
    };
  }
  const topK = Number.isInteger(options.topK) && options.topK > 0 ? options.topK : config.defaultTopK;
  const detail = options.detail === 'full' ? 'full' : 'summary';
  const { hits, folded } = foldDuplicateHits(ranked, topK);
  const disclosed = /** @type {any[]} */ (applyDisclosure(hits, query, detail));
  if (callerStore && typeof callerStore.recordKnowledgeUsage === 'function') {
    const ownedHits = disclosed.filter((hit) => callerOwner === null || (
      (hit.origin_key ?? '') === (callerOwner.key ?? '')
      && (hit.origin_scope ?? 'session') === (callerOwner.scope ?? 'session')
    ));
    await callerStore.recordKnowledgeUsage(ownedHits.map((hit) => hit.doc_id));
  }
  const channelSummary = denseOnly
    ? `语义通道 ${ragRows.length} 条（${ragLabel}，未融合本地 BM25）`
    : `RAG ${ragRows.length} 条（${ragLabel}）+ 本地 BM25 ${localRows.length} 条 → RRF(k=${RRF_K})`;
  return {
    ok: true,
    empty: false,
    resolved_mode: mode,
    resolved_fusion: denseOnly ? 'dense' : 'rrf',
    rag_via: ragVia,
    // Programmatic callers (the recall benchmark, diagnostics) need the final
    // ranked rows, not only the rendered text. `bench_hits` is deliberately
    // named: applyDisclosure has already stripped the memory boundary from
    // hit.text, so this is not a safe shape to expose through a tool result.
    bench_hits: disclosed,
    polarity_conflicts: polarityConflicts,
    claim_conflicts: claimConflicts,
    // Plain text: aim_search applies the memory boundary once at its single exit
    // so the SQL part, the vector part and the notes are covered together.
    text: `检索方式：${denseOnly ? 'Dense 语义排序' : 'RRF 融合'}（${channelSummary}）｜${covers}\n`
      + taggedText(formatHits(query, disclosed, denseOnly ? 'dense' : 'rrf', folded, detail))
      + (denseOnly
        ? '\n（已启用 ragFusion=dense：只用真实语义通道排序，不融合本地 BM25；需要词面补救时切回 rrf，或切到「本地算法」。）'
        : `\n（${ragVia === 'embedding-fallback'
          ? ragFallbackNote
          : mode === 'embedding'
            ? 'Embedding 语义通道只用 Embedding 余弦排序，不需要 Rerank；精度低于双模型模式。'
            : 'RAG 通道先用 Embedding 召回，再经 Rerank 重排；Rerank 不可用时保留余弦通道。'}）`)
      + (denseOnly
        ? '索引会按语义去重；被索引去重掉的旧文档不会出现在本模式的结果里（切回 rrf/local 可由 BM25 召回）。'
        : '索引会按语义去重；被索引去重掉的旧文档仍由本地 BM25 通道带回，不再出现“知识库里有、RAG 里没有”的两套结论。')
      + (denseOnly
        ? 'Dense 排序先按使用率、确认状态和置信度重排语义通道，再取语义名次。'
        : 'RAG#/BM25# 是通道内先按使用率、确认状态和置信度重排后的名次；RRF 只融合名次，最终分不再乘先验。')
      + '切到「本地算法」则只走本地 BM25。'
      + conflictNote,
  };
}

/** Format one `promote` result for the model. */
/**
 * Collect the raw text the external knowledge extractor reads.
 *
 * The extractor clips to ~12k chars. A single concatenated list let staging
 * consume that whole budget, so contexts/decisions were silently unreachable.
 * Keep four source groups and round-robin one bounded chunk from each.
 *
 * @param {any} store
 * @param {number} [maxChars]
 */
