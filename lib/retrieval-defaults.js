/**
 * One source of truth for user-visible retrieval defaults.
 *
 * The plugin has several retrieval entry points (local BM25/vector/hybrid,
 * SQLite FTS5, SQL plans, RAG, and the context-search path). They intentionally
 * use different candidate widths internally, but the default result set should
 * agree: five results, BM25-first when no model path is selected, and the same
 * follow-up recency knobs.
 *
 * Keep this module dependency-free: config, stores and retrieval all import it,
 * so adding a service dependency here would create a cycle.
 */
export const RETRIEVAL_DEFAULTS = Object.freeze({
  /** Product default for a local search with no explicit mode. */
  mode: 'bm25',
  /** Query router default: let the deterministic classifier choose SQL/local/RAG. */
  route: 'auto',
  /** Default number of returned hits (SQL list plans keep their own display default). */
  topK: 5,
  /** Recency RRF weight; the channel is gated to follow-up queries. */
  recencyWeight: 0.35,
  /** Follow-up recency candidates are limited to this activity window. */
  recencyWindowHours: 72,
  /** Follow-ups may admit this many recent documents with no term overlap. */
  recencyGapFill: 2,
  /** Local hybrid RRF channel weights: the hash vector is a tie-breaker. */
  hybridBm25Weight: 1,
  hybridVectorWeight: 0.1,
  /** Local hybrid RRF k; separate from the cross-channel RAG RRF. */
  hybridRrfK: 10,
  /** Total candidates kept when one search fans out across many conversations. */
  crossSourceCandidateBudget: 120,
});

/**
 * Default context-similarity threshold: below it a turn counts as a different
 * topic. Calibrated on long, realistic Chinese turns: same-topic pairs score
 * well above 0.05, lexically disjoint pairs score 0.00.
 */
export const SIMILARITY_DEFAULT = 0.05;
