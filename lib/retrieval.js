/**
 * Local knowledge retrieval: BM25 keywords + a hashing-trick vector space.
 *
 * This mirrors the retrieval layer of AI for Memory: no network, no
 * embedding service, deterministic across processes. It is a bag-of-words
 * vector, not a semantic model — that limitation is documented in the README.
 */

/** Vector width used by both documents and queries. */
export const VECTOR_DIM = 128;

import { taggedText } from './egress.js';
import { isLongText, splitText } from './chunking.js';
import { HotSwapCache } from './hot-swap-cache.js';
import { RETRIEVAL_DEFAULTS } from './retrieval-defaults.js';

const HAN = '\\u3400-\\u9fff\\uf900-\\ufaff';
const TOKEN_RE = new RegExp(`([${HAN}]+)|([a-z0-9_]+)`, 'g');

/**
 * Tokenize text into Latin words and Chinese uni/bi-grams.
 *
 * NFKC folds full-width digits/punctuation (`２０２６` -> `2026`) before the
 * regex; pure digit runs also get a canonical form with leading zeros removed
 * (`07` -> `7`). Dates in prose and in ISO stamps otherwise miss each other:
 * "2026年12月7日" and "2026-12-07" share tokens only if `07` and `7` meet.
 *
 * Uni-grams keep recall acceptable when the user types a single character;
 * bi-grams keep precision for normal words. Both are cheap and deterministic.
 *
 * @param {any} text
 * @returns {string[]}
 */
export function tokenize(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const tokens = [];
  // NFKD + combining-mark removal folds accents (`café` -> `cafe`) so a user
  // typing the unaccented spelling still matches; NFKC alone leaves é intact
  // and the Latin token regex would only keep `caf`.
  const input = text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
  TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = TOKEN_RE.exec(input)) !== null) {
    if (match[1]) {
      const run = match[1];
      for (const ch of run) tokens.push(ch);
      for (let i = 0; i + 1 < run.length; i += 1) tokens.push(run.slice(i, i + 2));
    } else {
      tokens.push(match[2]);
      if (/^\d+$/.test(match[2])) {
        const canonical = match[2].replace(/^0+(?=\d)/, '');
        if (canonical !== match[2]) tokens.push(canonical);
      }
    }
  }
  return tokens;
}

/**
 * FNV-1a 32-bit hash: stable across processes and platforms.
 *
 * @param {string} text
 * @returns {number}
 */
function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * TF vector over already-tokenized input; L2 normalized.
 *
 * @param {string[]} tokens
 * @returns {Float64Array}
 */
export function buildVectorFromTokens(tokens) {
  const vec = new Float64Array(VECTOR_DIM);
  for (const token of tokens) {
    vec[fnv1a(token) % VECTOR_DIM] += 1;
  }
  let norm = 0;
  for (let i = 0; i < VECTOR_DIM; i += 1) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < VECTOR_DIM; i += 1) vec[i] /= norm;
  }
  return vec;
}

/**
 * TF vector with L2 normalization.
 *
 * @param {any} text
 * @returns {Float64Array}
 */
export function buildVector(text) {
  return buildVectorFromTokens(tokenize(text));
}

/**
 * Cosine similarity; `0` when either side is empty.
 *
 * @param {any} a
 * @param {any} b
 * @returns {number}
 */
export function cosineFixed(a, b) {
  if (!a || !b) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < VECTOR_DIM; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** A fresh mutable index entry (postings + per-document bookkeeping). */
function newIndexEntry() {
  return {
    postings: new Map(),
    lengths: new Map(),
    n: 0,
    totalLength: 0,
    avgLength: 0,
    // Snapshot used to update the index incrementally: one write removes and
    // re-adds that document's postings instead of rebuilding the whole library.
    versions: new Map(),
    docTokens: new Map(),
  };
}

/**
 * @param {any} entry
 * @param {any} doc
 * @param {any} [scope]
 */
function addIndexDoc(entry, doc, scope, trustedRevision = false) {
  const tokens = tokensFor(doc, scope, trustedRevision);
  const id = doc.doc_id;
  entry.docTokens.set(id, tokens);
  entry.versions.set(id, docVersion(doc, scope, trustedRevision));
  entry.lengths.set(id, tokens.length);
  entry.n += 1;
  entry.totalLength += tokens.length;
  for (const token of tokens) {
    let posting = entry.postings.get(token);
    if (!posting) {
      posting = new Map();
      entry.postings.set(token, posting);
    }
    posting.set(id, (posting.get(id) ?? 0) + 1);
  }
}

/**
 * @param {any} entry
 * @param {any} id
 */
function removeIndexDoc(entry, id) {
  const tokens = entry.docTokens.get(id);
  if (!tokens) return;
  for (const token of tokens) {
    const posting = entry.postings.get(token);
    if (!posting) continue;
    const freq = posting.get(id);
    if (freq === undefined) continue;
    if (freq <= 1) {
      posting.delete(id);
      if (posting.size === 0) entry.postings.delete(token);
    } else {
      posting.set(id, freq - 1);
    }
  }
  entry.lengths.delete(id);
  entry.totalLength -= tokens.length;
  entry.n -= 1;
  entry.docTokens.delete(id);
  entry.versions.delete(id);
}

/**
 * @param {any} entry
 * @param {any[]} docs
 * @param {any} scope
 * @returns {number}
 */
function applyIndexDocs(entry, docs, scope, trustedRevision = false) {
  const current = new Map();
  for (const doc of docs) current.set(doc.doc_id, doc);
  let changed = 0;
  // Remove changed/deleted documents first, so a rewrite is one removal plus
  // one addition, not a full rebuild.
  for (const [id, version] of [...entry.versions]) {
    const doc = current.get(id);
    if (!doc || docVersion(doc, scope, trustedRevision) !== version) {
      removeIndexDoc(entry, id);
      changed += 1;
    }
  }
  for (const doc of docs) {
    if (entry.versions.get(doc.doc_id) !== docVersion(doc, scope, trustedRevision)) {
      addIndexDoc(entry, doc, scope, trustedRevision);
      changed += 1;
    }
  }
  entry.avgLength = entry.n > 0 ? entry.totalLength / entry.n : 0;
  return changed;
}

/**
 * Build an in-memory BM25 index from knowledge documents.
 *
 * @param {any[]} docs
 */
export function buildIndex(docs) {
  const entry = newIndexEntry();
  for (const doc of dedupeDocs(docs)) addIndexDoc(entry, doc);
  entry.avgLength = entry.n > 0 ? entry.totalLength / entry.n : 0;
  return {
    postings: entry.postings,
    lengths: entry.lengths,
    n: entry.n,
    avgLength: entry.avgLength,
  };
}

/**
 * One document per `doc_id`, last occurrence wins.
 *
 * `search()` and `buildIndex()` are public and may receive a hand-merged list.
 * Indexing the same id twice would double `index.n`, accumulate term
 * frequencies and inflate BM25/idf for every caller; the incremental index
 * already treats the last document for an id as current, so the vector and
 * keyword channels must see that same single document.
 *
 * @param {any[]} docs
 * @returns {any[]}
 */
function dedupeDocs(docs) {
  const byId = new Map();
  for (const doc of docs) byId.set(doc.doc_id, doc);
  return [...byId.values()];
}

const K1 = 1.2;
const B = 0.2;

/**
 * Four caches, all LRU:
 * - per-document tokens/vectors: a write only recomputes the changed document;
 * - the inverted index is mutable and updated in place (see applyIndexDocs), so
 *   one write removes and re-adds that document's postings instead of
 *   rebuilding the whole library;
 * - the library vector map is the fast path over those per-document vectors.
 *
 * LRU matters here: `lruGet` refreshes insertion order, so a hot library index
 * survives a burst of one-off lookups. Plain `map.delete(map.keys().next())`
 * would evict the hot entry first.
 */
const TOKEN_CACHE = new Map();
const VECTOR_CACHE = new Map();
const CHUNK_CACHE = new Map();
const CACHE_MAX = 4000;
const CHUNK_CACHE_MAX = 1000;
const LIBRARY_CACHE_MAX = 12;
/**
 * Byte budget for the two per-library caches. The entry-count cap alone does
 * not bound memory: one conversation with 100k documents counts as a single
 * entry, so twelve "libraries" could pin gigabytes. The estimate is rough on
 * purpose — it only has to be monotone in document size to make eviction safe.
 */
const LIBRARY_CACHE_BYTES = 64 * 1024 * 1024;
// One active library is always resident. Raising `minEntries` keeps a larger
// working set hot; the cache then reports bytes above the budget instead of
// silently rebuilding the current index on every search.
const LIBRARY_CACHE_MIN_ENTRIES = 1;

/**
 * @param {any} entry
 * @returns {number}
 */
function estimateIndexBytes(entry) {
  const docTokens = entry.docTokens ?? new Map();
  let tokenBytes = 0;
  for (const tokens of docTokens.values()) tokenBytes += tokens.length * 8;
  // totalLength is the same token count as tokenBytes (sum of tokens.length),
  // so counting it again doubled the token share of the estimate.
  return entry.postings.size * 32
    + entry.lengths.size * 16
    + entry.n * 64
    + docTokens.size * 48
    + tokenBytes;
}

/**
 * @param {any} entry
 * @returns {number}
 */
function estimateVectorsBytes(entry) {
  let vectorBytes = 0;
  for (const vector of entry.vectors.values()) vectorBytes += vector.length * 8;
  return vectorBytes + entry.versions.size * 64 + entry.vectors.size * 48;
}

// The hot-swap layer keeps the active library resident even when it alone is
// larger than the byte budget. The count cap and byte budget still bound every
// colder entry; an evicted library is rebuilt from JSON on the next search.
const INDEX_CACHE = new HotSwapCache({
  name: 'library-index',
  maxEntries: LIBRARY_CACHE_MAX,
  maxBytes: LIBRARY_CACHE_BYTES,
  minEntries: LIBRARY_CACHE_MIN_ENTRIES,
  estimate: estimateIndexBytes,
});
const LIBRARY_VECTOR_CACHE = new HotSwapCache({
  name: 'library-vectors',
  maxEntries: LIBRARY_CACHE_MAX,
  maxBytes: LIBRARY_CACHE_BYTES,
  minEntries: LIBRARY_CACHE_MIN_ENTRIES,
  estimate: estimateVectorsBytes,
});

/**
 * @param {any} map
 * @param {any} key
 * @returns {any}
 */
function lruGet(map, key) {
  if (!map.has(key)) return undefined;
  const value = map.get(key);
  map.delete(key);
  map.set(key, value);
  return value;
}

/**
 * @param {any} map
 * @param {any} key
 * @param {any} value
 * @param {number} max
 */
function lruSet(map, key, value, max) {
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}

/**
 * Read-through LRU cache: return the cached value, or compute, store and return
 * it. The three per-document caches (tokens/vectors/chunks) all repeated this
 * get/compute/set sequence; a short-circuit miss must not store a falsy value,
 * so the hit test uses `lruGet`'s undefined rather than a truthiness check.
 *
 * @template T
 * @param {any} cache
 * @param {any} key
 * @param {number} max
 * @param {() => T} compute
 * @returns {T}
 */
function cachedByKey(cache, key, max, compute) {
  const hit = lruGet(cache, key);
  if (hit !== undefined) return hit;
  const value = compute();
  lruSet(cache, key, value, max);
  return value;
}

/**
 * Cache key: one library (store root) per category. Without the scope, two
 * independent stores with the same category would remove and re-add each
 * other's documents on every search.
 *
 * @param {any} category
 * @param {any} scope
 * @returns {string}
 */
function libraryKey(category, scope) {
  return JSON.stringify([String(scope ?? ''), category ?? null]);
}

/**
 * @param {any[]} docs
 * @param {any} category
 * @param {any} scope
 */
function indexFor(docs, category, scope, trustedRevision = false) {
  const key = libraryKey(category, scope);
  let entry = INDEX_CACHE.get(key);
  if (!entry) {
    entry = newIndexEntry();
    INDEX_CACHE.set(key, entry);
  }
  const changed = applyIndexDocs(entry, docs, scope, trustedRevision);
  // Re-weigh only when the entry actually changed: a search over unchanged
  // documents must not re-walk every token array just to update the budget.
  if (changed > 0) INDEX_CACHE.reweigh(key);
  return entry;
}

/**
 * @param {any[]} docs
 * @param {any} category
 * @param {any} scope
 */
function libraryVectorsFor(docs, category, scope, trustedRevision = false) {
  const key = libraryKey(category, scope);
  let entry = LIBRARY_VECTOR_CACHE.get(key);
  if (!entry) {
    entry = { vectors: new Map(), versions: new Map() };
    LIBRARY_VECTOR_CACHE.set(key, entry);
  }
  let changed = 0;
  const current = new Map();
  for (const doc of docs) current.set(doc.doc_id, doc);
  for (const [id, version] of [...entry.versions]) {
    const doc = current.get(id);
    if (!doc || docVersion(doc, scope, trustedRevision) !== version) {
      entry.vectors.delete(id);
      entry.versions.delete(id);
      changed += 1;
    }
  }
  for (const doc of docs) {
    const version = docVersion(doc, scope, trustedRevision);
    if (entry.versions.get(doc.doc_id) !== version) {
      entry.vectors.set(doc.doc_id, vectorFor(doc, scope, trustedRevision));
      entry.versions.set(doc.doc_id, version);
      changed += 1;
    }
  }
  if (changed > 0) LIBRARY_VECTOR_CACHE.reweigh(key);
  return entry.vectors;
}

/**
 * Cache accounting for tests and diagnostics.
 *
 * @returns {{indexEntries: number, indexBytes: number, vectorEntries: number,
 *   vectorBytes: number, budget: number, minEntries: number, minBytes: number,
 *   swaps: number, indexStats: any, vectorStats: any}}
 */
export function __retrievalCacheStats() {
  const index = INDEX_CACHE.stats();
  const vector = LIBRARY_VECTOR_CACHE.stats();
  return {
    indexEntries: index.entries,
    indexBytes: index.bytes,
    vectorEntries: vector.entries,
    vectorBytes: vector.bytes,
    budget: index.maxBytes,
    minEntries: index.minEntries,
    minBytes: index.minBytes,
    swaps: index.swaps + vector.swaps,
    indexStats: index,
    vectorStats: vector,
  };
}

/**
 * Production entry: apply the configured resident budget/floor to the library
 * caches. Called once per plugin activation, so a config change (and the reload
 * that follows a panel save) takes effect without restarting DSH.
 *
 * Returns an undo that restores the previous limits; the plugin registers it
 * with `ctx.effect`, otherwise a reload leaves the next profile with this one's
 * budget.
 *
 * @param {{maxBytes?: number, minEntries?: number, minBytes?: number}} [limits]
 * @returns {() => void}
 */
export function configureLibraryCache(limits = {}) {
  const previous = [INDEX_CACHE.limits(), LIBRARY_VECTOR_CACHE.limits()];
  const maxBytes = Number(limits.maxBytes);
  const minEntries = Number(limits.minEntries);
  const minBytes = Number(limits.minBytes);
  const next = {
    maxBytes: Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : undefined,
    minEntries: Number.isInteger(minEntries) && minEntries > 0 ? minEntries : undefined,
    minBytes: Number.isFinite(minBytes) && minBytes >= 0 ? Math.floor(minBytes) : undefined,
  };
  for (const cache of [INDEX_CACHE, LIBRARY_VECTOR_CACHE]) {
    cache.setLimits({
      ...(next.maxBytes !== undefined ? { maxBytes: next.maxBytes } : {}),
      ...(next.minEntries !== undefined ? { minEntries: next.minEntries } : {}),
      ...(next.minBytes !== undefined ? { minBytes: next.minBytes } : {}),
    });
  }
  return () => {
    INDEX_CACHE.setLimits(previous[0]);
    LIBRARY_VECTOR_CACHE.setLimits(previous[1]);
  };
}

/**
 * Test hook: lower the byte budget so eviction can be exercised cheaply.
 *
 * @param {number} bytes
 */
export function __setLibraryCacheBudget(bytes) {
  const budget = Math.max(0, Number(bytes) || 0);
  INDEX_CACHE.setLimits({ maxBytes: budget });
  LIBRARY_VECTOR_CACHE.setLimits({ maxBytes: budget });
}

/**
 * Test hook: raise/lower the resident floor without changing the byte budget.
 *
 * @param {{minEntries?: number, minBytes?: number}} [floor]
 */
export function __setLibraryCacheFloor(floor = {}) {
  INDEX_CACHE.setLimits({
    minEntries: floor.minEntries,
    minBytes: floor.minBytes,
  });
  LIBRARY_VECTOR_CACHE.setLimits({
    minEntries: floor.minEntries,
    minBytes: floor.minBytes,
  });
}

/**
 * Metadata that stays searchable even when the body never repeats it: a fact
 * filed under `errors_fixes` with tag `端口冲突` must be recalled by either
 * term without going through the SQL tag route first.
 *
 * @param {any} doc
 * @returns {string}
 */
function metadataTextOf(doc) {
  const tags = Array.isArray(doc?.tags)
    ? doc.tags.filter((/** @type {any} */ tag) => typeof tag === 'string' && tag.trim() !== '')
    : [];
  return [String(doc?.category ?? ''), tags.join(' '), String(doc?.source ?? '')]
    .map((bit) => bit.trim())
    .filter((bit) => bit !== '')
    .join(' ');
}

/**
 * Body tokens plus the metadata terms the body does not already contain.
 *
 * Counting a tag a second time inflated BM25 for documents that repeat the
 * term in prose ("llama-server" tagged and written) and pushed stronger
 * factual matches down. Metadata is here to add recall, not weight: a term
 * present in the body keeps its original frequency, a term only present in
 * metadata enters once.
 *
 * @param {string} text
 * @param {string} metaText
 * @returns {string[]}
 */
function tokensWithMetadata(text, metaText) {
  const tokens = tokenize(text);
  if (metaText === '') return tokens;
  const seen = new Set(tokens);
  for (const token of tokenize(metaText)) {
    if (seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
  }
  return tokens;
}

/**
 * @param {any} doc
 * @param {any} [scope]
 * @returns {string}
 */
function docVersion(doc, scope, trustedRevision = false) {
  const stamp = String(doc.updated_at ?? '');
  // Metadata participates in the version too: retagging or recategorizing a
  // document must invalidate its cached tokens even when a caller forgot to
  // bump a revision.
  const meta = fnv1a(metadataTextOf(doc));
  // A store passes trustedRevision (its writes bump revision), so the cache
  // can use the cheap stamp+revision pair. Public callers that only pass
  // cacheScope still get a full-text hash; same stamp/revision must never hide
  // a changed body.
  if (trustedRevision && scope !== undefined && stamp !== '' && Number.isInteger(doc.revision)) {
    // `_file_mtime` is attached non-enumerably by MemoryStore.documents().
    // Without it a hand-edited body with the same updated_at/revision reused
    // stale tokens; direct callers without the metadata keep the old key.
  const mtime = Number.isFinite(doc._file_mtime) ? `:${doc._file_mtime}` : '';
  const size = Number.isFinite(doc._file_size) ? `:${doc._file_size}` : '';
  return `${stamp}:${doc.revision}${mtime}${size}:${meta}`;
  }
  const textHash = `h:${String(doc.text ?? '').length}:${fnv1a(String(doc.text ?? ''))}`;
  if (stamp !== '' && Number.isInteger(doc.revision)) {
    return `${stamp}:${doc.revision}:${textHash}:${meta}`;
  }
  return `${textHash}:${meta}`;
}

/**
 * Per-document cache key. The scope is part of it because doc ids are only
 * unique inside one memory store: two conversations may hold the same doc_id
 * with the same updated_at/revision but different text.
 *
 * @param {any} doc
 * @param {any} scope
 * @returns {string}
 */
function docCacheKey(doc, scope, trustedRevision = false) {
  return `${String(scope ?? '')}\u0000${doc.doc_id}\u0000${docVersion(doc, scope, trustedRevision)}`;
}

/**
 * @param {any} doc
 * @param {any} scope
 * @returns {string[]}
 */
function tokensFor(doc, scope, trustedRevision = false) {
  const key = docCacheKey(doc, scope, trustedRevision);
  return cachedByKey(TOKEN_CACHE, key, CACHE_MAX,
    () => tokensWithMetadata(String(doc.text ?? ''), metadataTextOf(doc)));
}

/**
 * @param {any} doc
 * @param {any} scope
 * @returns {Float64Array}
 */
function vectorFor(doc, scope, trustedRevision = false) {
  const key = docCacheKey(doc, scope, trustedRevision);
  // The BM25 index already tokenized this document; reuse that cache instead of
  // walking the text a second time for the vector channel. On a 30k-doc corpus
  // the duplicate tokenize dominated the first hybrid query.
  return cachedByKey(VECTOR_CACHE, key, CACHE_MAX,
    () => buildVectorFromTokens(tokensFor(doc, scope, trustedRevision)));
}

/**
 * Chunks for one long document, tokenized once and cached with the same body
 * version as the index. Short documents never reach this path.
 *
 * @param {any} doc
 * @param {any} scope
 * @returns {Array<{text: string, start: number, end: number, tokens: string[],
 *   vector: Float64Array | null}>}
 */
function chunksFor(doc, scope, trustedRevision = false) {
  const key = docCacheKey(doc, scope, trustedRevision);
  // Each chunk carries the metadata terms it does not already contain, so a
  // tag/category match can still score after the body is split; this mirrors
  // what RAG embeds without inflating repeated terms.
  return cachedByKey(CHUNK_CACHE, key, CHUNK_CACHE_MAX, () => {
    const meta = metadataTextOf(doc);
    return splitText(doc.text).map((chunk, index) => ({
      ...chunk,
      index,
      tokens: tokensWithMetadata(chunk.text, meta),
      vector: null,
    }));
  });
}

/**
 * BM25 over a token bag whose length is independent of the parent document.
 * Used for one chunk; document-level IDF still comes from the shared index.
 *
 * @param {any} index
 * @param {string[]} queryTokens
 * @param {string[]} tokens
 * @returns {number}
 */
export function bm25ScoreForTokens(index, queryTokens, tokens, params = /** @type {any} */ ({})) {
  const k1 = Number.isFinite(params.k1) ? Number(params.k1) : K1;
  const b = Number.isFinite(params.b) ? Math.min(1, Math.max(0, Number(params.b))) : B;
  const length = tokens.length;
  if (length === 0 || queryTokens.length === 0) return 0;
  const queryTerms = new Set(queryTokens);
  /** @type {Map<string, number>} */
  const tf = new Map();
  for (const token of tokens) {
    if (queryTerms.has(token)) tf.set(token, (tf.get(token) ?? 0) + 1);
  }
  if (tf.size === 0) return 0;
  const avg = Number.isFinite(params.avgLength) && Number(params.avgLength) > 0
    ? Number(params.avgLength)
    : (index.avgLength || 1);
  let score = 0;
  for (const [term, count] of tf) {
    const posting = index.postings.get(term);
    const df = posting ? posting.size : 0;
    if (df === 0) continue;
    const idf = Math.log(1 + (index.n - df + 0.5) / (df + 0.5));
    score += idf * ((count * (k1 + 1)) / (count + k1 * (1 - b + b * (length / avg))));
  }
  return score;
}

/**
 * Pick the chunk that best answers the query. BM25 and cosine prefer different
 * sections; selecting once keeps `bm25_score` and `vector_score` on the same
 * evidence instead of combining a strong keyword section with a vector hit from
 * a different section.
 *
 * @param {any} index
 * @param {any[]} chunks
 * @param {string[]} queryTokens
 * @param {Float64Array | null} queryVector
 * @param {'bm25'|'vector'|'hybrid'} mode
 */
function bestChunkMatch(index, chunks, queryTokens, queryVector, mode, bm25Params = /** @type {any} */ ({})) {
  let best = null;
  // Chunk BM25 must normalize against chunk lengths, not the parent document's
  // average. Using the document average systematically deflated every chunk of
  // a long page (a one-fact chunk in a long doc scored about half as high).
  const chunkAvg = chunks.reduce((sum, chunk) => sum + chunk.tokens.length, 0)
    / Math.max(1, chunks.length);
  const chunkParams = { ...bm25Params, avgLength: chunkAvg };
  for (const chunk of chunks) {
    const keyword = mode === 'vector' ? 0 : bm25ScoreForTokens(index, queryTokens, chunk.tokens, chunkParams);
    let vector = 0;
    if (queryVector) {
      if (!chunk.vector) chunk.vector = buildVectorFromTokens(chunk.tokens);
      vector = cosineFixed(queryVector, chunk.vector);
    }
    const combined = mode === 'vector' ? vector : keyword + vector;
    if (!best || combined > best.combined) {
      best = { keyword, vector, combined, chunk };
    }
  }
  return best;
}

/**
 * A short, query-centered excerpt. The full text stays behind doc_id.
 *
 * @param {any} text
 * @param {any} query
 * @param {number} [maxChars]
 * @param {number | null} [anchorStart] - chunk offset chosen by retrieval
 * @param {number | null} [anchorChars] - length of that chunk
 * @returns {string}
 */
export function snippetOf(text, query, maxChars = 240, anchorStart = null, anchorChars = null) {
  const value = String(text ?? '');
  if (value.length <= maxChars) return value;
  const tokens = tokenize(String(query ?? ''));
  const lower = value.toLowerCase();
  /**
   * @param {any[]} candidates
   * @param {number} [from]
   * @param {number} [to]
   * @returns {number}
   */
  const findFirst = (candidates, from = 0, to = value.length) => {
    let at = -1;
    for (const token of candidates) {
      const found = lower.indexOf(token.toLowerCase(), from);
      if (found >= 0 && found < to && (at < 0 || found < at)) at = found;
    }
    return at;
  };
  // A chunked hit knows exactly where the matching section starts. Starting
  // there is better than the first query token in the document: on a long page
  // the first occurrence is often a table of contents or an earlier, unrelated
  // mention. Within the chunk, center the query token so a match near the end
  // of a 360-character section is still visible in a 240-character preview.
  if (Number.isInteger(anchorStart) && Number(anchorStart) >= 0 && Number(anchorStart) < value.length) {
    const anchor = Number(anchorStart);
    const rangeEnd = Number.isInteger(anchorChars) && Number(anchorChars) > 0
      ? Math.min(value.length, anchor + Number(anchorChars))
      : Math.min(value.length, anchor + maxChars * 3);
    const precise = tokens.filter((token) => token.length >= 2);
    let at = precise.length > 0 ? findFirst(precise, anchor, rangeEnd) : -1;
    if (at < 0) at = findFirst(tokens, anchor, rangeEnd);
    const start = at < 0 ? anchor : Math.max(anchor, at - Math.floor(maxChars * 0.35));
    const end = Math.min(value.length, start + maxChars);
    return `${start > 0 ? '…' : ''}${value.slice(start, end)}${end < value.length ? '…' : ''}`;
  }
  // Chinese single characters are excellent recall terms but terrible
  // snippet anchors: 网/时 almost always appear before the actual phrase.
  // Prefer bigrams/Latin words; only fall back to single characters when no
  // multi-character token occurs.
  const precise = tokens.filter((token) => token.length >= 2);
  let at = precise.length > 0 ? findFirst(precise) : -1;
  if (at < 0) at = findFirst(tokens);
  const start = at < 0 ? 0 : Math.max(0, at - Math.floor(maxChars * 0.35));
  const end = Math.min(value.length, start + maxChars);
  return `${start > 0 ? '…' : ''}${value.slice(start, end)}${end < value.length ? '…' : ''}`;
}

/**
 * The single summary implementation. `search()` and `applyDisclosure()` both
 * call it, so there is no second preview path that can drift.
 *
 * @param {any} hits
 * @param {any} query
 * @returns {any[]}
 */
function summarizeHits(hits, query) {
  return (Array.isArray(hits) ? hits : []).map((hit) => {
    const full = taggedText(hit.text ?? '');
    // A summary hit keeps text_chars (the original length) but only the
    // preview; re-slicing it would overwrite text_chars with the preview
    // length and make text_truncated permanently false.
    if (hit.disclosure === 'summary'
      || (Number.isInteger(hit.text_chars) && hit.text_chars > full.length)) {
      return hit;
    }
    const preview = snippetOf(
      full,
      query,
      240,
      Number.isInteger(hit.chunk_start) ? hit.chunk_start : null,
      Number.isInteger(hit.chunk_chars) ? hit.chunk_chars : null,
    );
    return {
      ...hit,
      text: preview,
      text_chars: full.length,
      // Length alone cannot answer this: a 241-char body becomes 240 chars +
      // an ellipsis (241 characters), so `preview.length < full.length` was
      // false. Compare the preview with the original instead.
      text_truncated: preview !== full,
      disclosure: 'summary',
    };
  });
}

/**
 * Downgrade full-text hits to query-centered previews.
 *
 * `detail: 'full'` is a pass-through, not an upgrade: a summary hit keeps only
 * the preview and `text_chars`, never the original text, so it cannot be
 * expanded here. Call `search(..., { detail: 'full' })` when full text is
 * required.
 *
 * @param {any} hits
 * @param {any} query
 * @param {string} [detail]
 * @returns {any[]}
 */
export function applyDisclosure(hits, query, detail = 'summary') {
  if (detail === 'full') return hits;
  return summarizeHits(hits, query);
}

/**
 * BM25 score of one document for already-tokenized query terms.
 *
 * @param {any} index
 * @param {any} queryTokens
 * @param {any} docId
 * @returns {number}
 */
export function bm25Score(index, queryTokens, docId, params = /** @type {any} */ ({})) {
  const k1 = Number.isFinite(params.k1) ? Number(params.k1) : K1;
  const b = Number.isFinite(params.b) ? Math.min(1, Math.max(0, Number(params.b))) : B;
  const length = index.lengths.get(docId) ?? 0;
  if (length === 0 || queryTokens.length === 0) return 0;
  const avg = index.avgLength || 1;
  let score = 0;
  const queryTerms = new Set(queryTokens);
  for (const term of queryTerms) {
    const posting = index.postings.get(term);
    if (!posting) continue;
    const tf = posting.get(docId) ?? 0;
    if (tf === 0) continue;
    const df = posting.size;
    const idf = Math.log(1 + (index.n - df + 0.5) / (df + 0.5));
    score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (length / avg))));
  }
  return score;
}

/**
 * Default weight of the recency channel; 0 disables it.
 *
 * The channel is gated by an explicit follow-up cue (`刚才/上次说/…`): a normal
 * query is answered by relevance alone. Follow-ups are the case where relevance
 * cannot work — "刚才说的那个上限" names no term from the document it means —
 * so a follow-up may rely on time. This is why the weight can stay meaningful:
 * it never taxes the common query path.
 *
 * The weight is on the same RRF scale as BM25 (1.0) with k = 10, so it is NOT
 * "one rank-1 slot": 0.35 / 11 ≈ 0.032, which is worth about 21 BM25 ranks.
 * Ranking uses first-use time, not last-use, so reading a document never
 * refreshes its recency (see `activityOf`).
 */
export const RECENCY_WEIGHT = RETRIEVAL_DEFAULTS.recencyWeight;
/** Documents older than this never enter the recency ranking. */
export const RECENCY_WINDOW_HOURS = RETRIEVAL_DEFAULTS.recencyWindowHours;
/** How many recent documents a follow-up question may recall without any term overlap. */
export const RECENCY_GAP_FILL = RETRIEVAL_DEFAULTS.recencyGapFill;

/**
 * Questions that point at what was just discussed.
 *
 * A follow-up like "刚才说的那个上限" may share almost no term with the document
 * it refers to, so the postings-only candidate set can never recall it. Only an
 * explicit cue may widen the candidate set, and only to the newest few documents
 * in the window, so an unrelated recent note cannot leak into a normal query.
 */
const FOLLOW_UP_RE = /(?:刚才|刚刚|前面|上面|刚才说|刚刚说|刚说|刚聊|前面说|前面提到|前面提到过|上一轮|上次说|之前说|接着说|继续说)/;

/**
 * Parse a timestamp; invalid or missing values become 0 so `Math.max` can use
 * the other evidence source.
 *
 * @param {any} value
 * @returns {number}
 */
function timestampOf(value) {
  const at = Date.parse(String(value ?? ''));
  return Number.isFinite(at) && at > 0 ? at : 0;
}

/**
 * Pick the first-read time of one document.
 *
 * `updated_at` says when the document was written or corrected; the usage log
 * says when this conversation first read it. First use, not last: using the
 * latest read would let a document refresh its own recency every time it is
 * retrieved ("read once, top forever"). A document discussed a minute ago but
 * written last month is still the thing "刚才那个" refers to, and its first read
 * is exactly that moment; later reads do not move it.
 *
 * @param {any} doc
 * @param {Map<string, any>|Record<string, any>|null|undefined} recencyAt
 * @returns {{id: string, at: number}}
 */
function activityOf(doc, recencyAt) {
  const id = String(doc.doc_id);
  let used = 0;
  if (recencyAt instanceof Map) used = timestampOf(recencyAt.get(id));
  else if (recencyAt && typeof recencyAt === 'object') used = timestampOf(recencyAt[id]);
  return { id, at: Math.max(timestampOf(doc.updated_at), used) };
}

/**
 * Rank documents by activity time, newest first, within the window.
 *
 * `limit` is the gap-fill/top-K path: it keeps at most that many rows and never
 * sorts the whole input. The unbounded form is used only for the candidate set,
 * which is already bounded by postings, so a 30k-document store does not pay a
 * library-wide sort for every search.
 *
 * @param {any[]} docs
 * @param {number} windowHours
 * @param {number} nowMs
 * @param {Map<string, any>|Record<string, any>|null|undefined} [recencyAt]
 * @param {number} [limit] - `Infinity` keeps the old full-sort behavior.
 * @returns {Array<{id: string, at: number}>}
 */
function recentDocuments(docs, windowHours, nowMs, recencyAt, limit = Infinity) {
  const windowMs = windowHours * 3600 * 1000;
  // A timestamp far in the future is corrupt data (clock skew, hand-edited
  // JSON, a synced peer), not proof that the document is the newest forever.
  // Keep a small tolerance for ordinary clock drift; reject the rest.
  const futureSkewMs = 5 * 60 * 1000;
  /** @param {any} doc */
  const rowOf = (doc) => activityOf(doc, recencyAt);
  /** @param {{id: string, at: number}} row */
  const inWindow = (row) => row.at > 0 && row.at <= nowMs + futureSkewMs && nowMs - row.at <= windowMs;
  /** @param {{id: string, at: number}} left @param {{id: string, at: number}} right */
  const newer = (left, right) => right.at - left.at || left.id.localeCompare(right.id);

  if (limit === Infinity) {
    return docs.map(rowOf).filter(inWindow).sort(newer);
  }
  if (!(limit > 0)) return [];
  const wanted = Math.floor(limit);
  /** @type {Array<{id: string, at: number}>} */
  const top = [];
  for (const doc of docs) {
    const row = rowOf(doc);
    if (!inWindow(row)) continue;
    // Insertion into a tiny top-K array; K is the gap-fill count (normally 2),
    // so this stays O(N·K) instead of O(N log N).
    let index = top.length;
    while (index > 0 && newer(top[index - 1], row) > 0) index -= 1;
    if (index >= wanted) continue;
    top.splice(index, 0, row);
    if (top.length > wanted) top.pop();
  }
  return top;
}

/**
 * 1-based ranks of the documents a channel actually scored (positive only).
 *
 * @param {Map<string, number>} scores
 * @returns {Map<string, number>}
 */
function ranksOf(scores) {
  return new Map([...scores.entries()]
    .filter(([, value]) => value > 0)
    .sort((left, right) => right[1] - left[1])
    .map(([id], index) => [id, index + 1]));
}

/**
 * Search knowledge documents.
 *
 * @param {Array<{doc_id: string, text: string, category: string}>} docs
 * @param {string} query
 * @param {{topK?: number, category?: string|null, mode?: 'bm25'|'vector'|'hybrid',
 *   cacheScope?: string, cacheMode?: 'auto'|'library'|'document',
 *   hybridBm25Weight?: number, hybridVectorWeight?: number, hybridRrfK?: number,
 *   bm25K1?: number, bm25B?: number,
 *   recencyAt?: Map<string, any>|Record<string, any>,
 *   [key: string]: any}} options
 *   `cacheScope` separates the incremental indexes of independent stores.
 * @returns {Array<any>} hits sorted by score, zero-score documents removed.
 *   The hashing vector channel only scores documents that share at least one
 *   token with the query, so a document whose only similarity comes from a
 *   dimension collision stays at zero and cannot enter hybrid results.
 */
export function search(docs, query, options = /** @type {any} */ ({})) {
  const topK = typeof options.topK === 'number' && Number.isInteger(options.topK) && options.topK > 0
    ? options.topK : RETRIEVAL_DEFAULTS.topK;
  const mode = options.mode ?? RETRIEVAL_DEFAULTS.mode;
  const detail = options.detail === 'full' ? 'full' : 'summary';
  const cacheMode = typeof options.cacheMode === 'string' && ['auto', 'library', 'document'].includes(options.cacheMode)
    ? options.cacheMode : 'auto';
  if (!['bm25', 'vector', 'hybrid'].includes(mode)) {
    throw new Error(`mode 必须是 bm25 / vector / hybrid，收到：${mode}`);
  }
  if (typeof query !== 'string' || query.trim() === '') return [];

  const filtered = dedupeDocs(options.category
    ? docs.filter((doc) => doc.category === options.category)
    : docs);
  if (filtered.length === 0) return [];

  const category = options.category ?? null;
  // Every mode uses the incremental index: a single write only touches that
  // document's postings. `document` mode skips only the library-level vector
  // map and reads the per-document vector cache instead.
  const index = indexFor(filtered, category, options.cacheScope, options.trustedRevision === true);
  // `auto` used to pre-build a vector for every document in the library before
  // scoring, even though only candidates sharing a query token are scored. At
  // 30k docs that turned the first hybrid query into a ~18s warm-up. Build
  // vectors only for the scored candidates; `library` keeps the eager table for
  // callers that explicitly ask for it.
  const libraryVectors = mode !== 'bm25' && cacheMode === 'library'
    ? libraryVectorsFor(filtered, category, options.cacheScope, options.trustedRevision === true)
    : null;
  const queryTokens = tokenize(query);
  const queryTokenSet = new Set(queryTokens);
  const queryVector = mode === 'bm25' ? null : buildVector(query);
  // Local hash-vector fusion is deliberately weak: the hash channel is only a
  // tie-breaker. On BEIR SciFact (300 queries, 5,183 docs) vector weight 0.6
  // dropped R@1 to 38.5% vs 48.5% for BM25; at 0.1 the hybrid matches BM25 at
  // 48.5% R@1 and reaches 78.5% R@10. This is separate from `RRF_K=60` used
  // for the cross-channel RAG fusion.
  const fusionK = typeof options.hybridRrfK === 'number' && Number.isInteger(options.hybridRrfK) && options.hybridRrfK > 0
    ? options.hybridRrfK : RETRIEVAL_DEFAULTS.hybridRrfK;
  const rawBm25Weight = Number(options.hybridBm25Weight);
  const rawVectorWeight = Number(options.hybridVectorWeight);
  // Zero is a real setting: callers use it to disable one channel and keep
  // the other. Only undefined/NaN falls back to the defaults; the old
  // `> 0` check silently re-enabled a channel the caller had switched off.
  const bm25Weight = Number.isFinite(rawBm25Weight) && rawBm25Weight >= 0
    ? rawBm25Weight : RETRIEVAL_DEFAULTS.hybridBm25Weight;
  const vectorWeight = Number.isFinite(rawVectorWeight) && rawVectorWeight >= 0
    ? rawVectorWeight : RETRIEVAL_DEFAULTS.hybridVectorWeight;

  // Dual-channel recall. The semantic channel (BM25 + hash vector) answers
  // "what matches"; a recency channel answers "what was just discussed". Rank
  // fusion over postings alone drops the second one: a follow-up question is
  // pulled to an older passage that happens to share more terms, even though
  // the conversation has since moved on. The recency channel is weak on
  // purpose — one rank-1 slot of the same RRF scale — so a stale-but-exact
  // match still wins a near-tie, while a recent document takes the next slot.
  const rawRecencyWeight = Number(options.recencyWeight);
  // `vector` mode stays a pure semantic read for evaluation; the two modes the
  // plugin actually runs (bm25 for the zero-model path, hybrid for the fused
  // path) both get the recency channel.
  const recencyWeight = mode === 'vector'
    ? 0
    : Number.isFinite(rawRecencyWeight) && rawRecencyWeight >= 0
      ? rawRecencyWeight
      : RETRIEVAL_DEFAULTS.recencyWeight;
  const rawRecencyWindow = Number(options.recencyWindowHours);
  const recencyWindowHours = Number.isFinite(rawRecencyWindow) && rawRecencyWindow > 0
    ? rawRecencyWindow : RECENCY_WINDOW_HOURS;
  const rawGapFill = Number(options.recencyGapFill);
  const recencyGapFill = Number.isInteger(rawGapFill) && rawGapFill >= 0 ? rawGapFill : RECENCY_GAP_FILL;
  // Candidate set from the inverted index. BM25 and the vector token gate both
  // only look at documents that share a token with the query, so scoring the
  // whole corpus was O(N) work for a result set that postings can name
  // directly. `filtered` may be much larger than the hits (a 5000-doc store).
  const candidates = new Set();
  for (const token of queryTokenSet) {
    const posting = index.postings.get(token);
    if (posting) for (const id of posting.keys()) candidates.add(id);
  }
  const isFollowUp = FOLLOW_UP_RE.test(query);
  // Only a follow-up may rely on time. Gating here (not just in the gap-fill
  // branch) is what keeps a normal query purely relevance-ranked: the channel
  // is a fallback for "刚才那个", not a standing tax on every search.
  const recencyActive = isFollowUp && recencyWeight > 0;
  const needsGapFill = recencyActive && recencyGapFill > 0;
  // No lexical/vector candidate and no follow-up recall: return before sorting
  // the whole corpus for the recency channel. A cold 30k store can otherwise
  // spend the full window sort on a query that cannot return anything.
  if (candidates.size === 0 && !needsGapFill) return [];

  /** @type {Map<string, number>} */
  const recencyRank = new Map();
  /** @type {Map<string, string>} */
  const recencyAtById = new Map();
  /** @type {Set<string>} */
  const gapIds = new Set();
  const recencyAt = options.recencyAt && typeof options.recencyAt === 'object'
    ? options.recencyAt : null;
  // A question about the recent context may name no term from the document it
  // means ("刚才说的那个上限"), so it is recalled by time. The cue is required,
  // otherwise every query would get unrelated recent notes mixed in. Only the
  // requested top-K is selected; the whole window is never sorted.
  if (recencyActive && needsGapFill) {
    for (const row of recentDocuments(filtered, recencyWindowHours, Date.now(), recencyAt, recencyGapFill)) {
      gapIds.add(row.id);
    }
  }
  const scored = filtered.filter((doc) => candidates.has(doc.doc_id) || gapIds.has(doc.doc_id));
  if (scored.length === 0) return [];
  if (recencyActive) {
    // Rank only documents that can actually be scored. The recency channel's
    // RRF value cares about order among the returned candidates; ranking the
    // other 30k recent notes changed nothing except the cost.
    const recent = recentDocuments(scored, recencyWindowHours, Date.now(), recencyAt);
    recent.forEach((row, index) => {
      recencyRank.set(row.id, index + 1);
      recencyAtById.set(row.id, new Date(row.at).toISOString());
    });
  }

  const rawBm25K1 = Number(options.bm25K1);
  const bm25Params = {
    k1: Number.isFinite(rawBm25K1) && rawBm25K1 > 0 ? rawBm25K1 : K1,
    b: Number.isFinite(options.bm25B) ? Number(options.bm25B) : B,
  };
  const bm25 = new Map();
  const vectorScores = new Map();
  /** @type {Map<string, any>} */
  const chunkMatches = new Map();
  for (const doc of scored) {
    // A long document is scored section by section. The document-level index
    // still supplies candidates (the term exists somewhere in the body), but
    // BM25 length normalization and cosine are computed on the best chunk, so
    // one relevant paragraph is not diluted by the rest of the page.
    if (isLongText(doc.text)) {
      const best = bestChunkMatch(index, chunksFor(doc, options.cacheScope, options.trustedRevision === true), queryTokens, queryVector, mode, bm25Params);
      bm25.set(doc.doc_id, best?.keyword ?? 0);
      vectorScores.set(doc.doc_id, best?.vector ?? 0);
      if (best) chunkMatches.set(doc.doc_id, best);
      continue;
    }
    bm25.set(doc.doc_id, bm25Score(index, queryTokens, doc.doc_id, bm25Params));
    if (!queryVector) {
      vectorScores.set(doc.doc_id, 0);
    } else {
      // TF vectors over a 128-dimension hashing space give unrelated text a
      // small positive cosine whenever a dimension collides, even with zero
      // shared terms. That is noise, not a weak match: only documents that
      // share a token with the query get a vector score. The posting set above
      // is exactly that overlap, so no per-document token scan is needed.
      const vector = libraryVectors ? libraryVectors.get(doc.doc_id) : vectorFor(doc, options.cacheScope, options.trustedRevision === true);
      vectorScores.set(doc.doc_id, cosineFixed(queryVector, vector));
    }
  }

  // Hybrid is rank fusion, not min-max weighted addition: BM25 has a long tail
  // and a single high score would otherwise dominate the normalized channel.
  const bm25Rank = ranksOf(bm25);
  const vectorRank = ranksOf(vectorScores);

  /** @param {Map<string, number>} rankMap */
  const rowsOf = (rankMap) => [...rankMap.entries()]
    .sort((left, right) => left[1] - right[1])
    .map(([id]) => ({ doc_id: id }));

  // Every channel goes through the same RRF implementation: a document earns a
  // channel's weight only when that channel actually ranked it. Hand-rolling
  // `weight / (k + (rank ?? 0))` looked equivalent but scored a document the
  // channel never saw as if it had been rank 1 — a gap-filled follow-up hit
  // outranked a real BM25 match in `bm25` mode.
  const fused = new Map();
  if (mode === 'hybrid' || (mode === 'bm25' && recencyActive)) {
    const lists = [];
    if (bm25Rank.size > 0) lists.push({ name: 'bm25', rows: rowsOf(bm25Rank), weight: bm25Weight });
    if (mode === 'hybrid' && vectorRank.size > 0) {
      lists.push({ name: 'vector', rows: rowsOf(vectorRank), weight: vectorWeight });
    }
    if (recencyActive && recencyRank.size > 0) {
      lists.push({ name: 'recency', rows: rowsOf(recencyRank), weight: recencyWeight });
    }
    for (const row of reciprocalRankFusion(lists, { k: fusionK, keyOf: /** @param {any} item */ (item) => item.doc_id })) {
      fused.set(row.doc_id, row.rrf_score);
    }
  }

  const hits = [];
  for (const doc of scored) {
    const keyword = bm25.get(doc.doc_id) ?? 0;
    const vector = vectorScores.get(doc.doc_id) ?? 0;
    const confidence = Number.isFinite(doc.confidence)
      ? Math.min(1, Math.max(0, doc.confidence))
      : 0.8;
    // `vector` and a recency-free `bm25` read stay raw scores; every fused read
    // takes its score from the RRF result above.
    const baseScore = mode === 'vector' ? vector
      : (mode === 'bm25' && !recencyActive ? keyword : (fused.get(doc.doc_id) ?? 0));
    // Confidence remains a bounded modifier after rank fusion. The unverified
    // penalty is applied again after cross-channel RRF in searchWithRag, where
    // pure rank can otherwise erase it.
    let score = baseScore * (0.85 + 0.15 * confidence);
    const provenance = typeof doc.provenance === 'string' ? doc.provenance : 'authored';
    const verified = doc.verified === true;
    const unverified = provenance === 'model' && !verified;
    if (unverified) score *= 0.35;
    if (score > 0) {
      const fullText = String(doc.text ?? '');
      const match = chunkMatches.get(doc.doc_id);
      hits.push({
        doc_id: doc.doc_id,
        category: doc.category,
        text: fullText,
        text_chars: fullText.length,
        text_truncated: false,
        disclosure: 'full',
        // Present only when the best evidence is one chunk of a long document.
        // `chunk_start` lets the summary open at that section; `chunk_chars`
        // tells the caller how much of the body that section covers.
        chunked: Boolean(match),
        chunk_index: match ? match.chunk.index : null,
        chunk_start: match ? match.chunk.start : null,
        chunk_chars: match ? match.chunk.text.length : null,
        source: typeof doc.source === 'string' ? doc.source : '',
        url: typeof doc.url === 'string' ? doc.url : '',
        tags: Array.isArray(doc.tags) ? doc.tags : [],
        provenance,
        verified,
        unverified,
        confidence,
        changes_count: Array.isArray(doc.changes) ? doc.changes.length : 0,
        score,
        bm25_score: keyword,
        vector_score: vector,
        bm25_rank: bm25Rank.get(doc.doc_id) ?? null,
        vector_rank: vectorRank.get(doc.doc_id) ?? null,
        // The recency channel's contribution is visible per hit, so a caller can
        // tell "matched the words" from "was just discussed" (and the panel can
        // show which channel put a row where).
        recency_rank: recencyRank.get(doc.doc_id) ?? null,
        recency_only: gapIds.has(doc.doc_id) && !candidates.has(doc.doc_id),
        // Latest of `updated_at` and the conversation's usage log; the value
        // the time channel actually ranked. Distinguishes "written recently"
        // from "read recently" when debugging a surprising order.
        recency_at: recencyAtById.get(doc.doc_id) ?? null,
        updated_at: typeof doc.updated_at === 'string' ? doc.updated_at : '',
      });
    }
  }

  hits.sort((a, b) => b.score - a.score);
  const top = hits.slice(0, topK);
  return detail === 'full' ? top : summarizeHits(top, query);
}

/**
 * Reciprocal-rank-fusion constant for the cross-channel merge.
 *
 * The original RRF paper uses 60, but 60 makes rank fusion nearly linear over
 * the observed rank range: to beat a single-channel rank 1, a two-channel
 * document must place within the top 26 of both channels, so a mediocre row
 * that happens to appear twice still buries the semantic rank 1. k = 10
 * (matching the local hybrid fusion) tightens that to rank 5 and is the value
 * this store's own benchmarks exercise; 60 was never measured on the SciFact
 * path, only cited.
 */
export const RRF_K = RETRIEVAL_DEFAULTS.hybridRrfK;

/**
 * One channel's RRF contribution for a 1-based rank.
 *
 * Every place that has to weigh a rank before fusion (the recency prior in the
 * RAG path, the local recency channel) uses this instead of re-deriving
 * `weight / (k + rank)`: the two spellings drifted apart in the past, and only
 * one of them was reviewed.
 *
 * @param {number} rank 1-based position; invalid values count as rank 1
 * @param {number} [k]
 * @returns {number}
 */
export function rrfScore(rank, k = RRF_K) {
  const position = Math.max(1, Math.trunc(Number(rank)) || 1);
  return 1 / (k + position);
}

/**
 * Fuse several ranked channels with Reciprocal Rank Fusion.
 *
 * RRF only looks at ranks, so a channel whose scores are on a different scale
 * (cosine vs BM25) cannot dominate by accident. A document present in only one
 * channel still gets a score, which is how a document that was deduplicated out
 * of the RAG index remains reachable through the local BM25 channel.
 *
 * @param {Array<{name: string, rows: any[], weight?: number}>} lists - ranked, best first.
 * @param {{k?: number, keyOf?: (row: any) => string, [key: string]: any}} [options]
 * @returns {any[]} fused rows sorted by `rrf_score`, with `rrf_ranks`.
 */
export function reciprocalRankFusion(lists, options = /** @type {any} */ ({})) {
  const k = typeof options.k === 'number' && Number.isInteger(options.k) && options.k > 0 ? options.k : RRF_K;
  const keyOf = typeof options.keyOf === 'function'
    ? options.keyOf
    : /** @param {any} row */ (row) => `${row?.origin_key ?? ''}:${row?.doc_id ?? ''}`;
  const fused = new Map();
  for (const list of Array.isArray(lists) ? lists : []) {
    const name = typeof list?.name === 'string' && list.name !== '' ? list.name : 'channel';
    const rows = Array.isArray(list?.rows) ? list.rows : [];
    // Optional channel weight. The default keeps every historical caller at
    // 1.0; a benchmark can ask whether the semantic channel should count more
    // than the lexical one without changing the production default.
    const rawWeight = Number(list?.weight);
    // Zero is an explicit "disable this channel"; only missing/NaN uses 1.
    const weight = Number.isFinite(rawWeight) && rawWeight >= 0 ? rawWeight : 1;
    rows.forEach((row, index) => {
      if (!row || typeof row !== 'object') return;
      const key = keyOf(row);
      if (key === '' || key === ':') return;
      let entry = fused.get(key);
      if (!entry) {
        entry = { ...row, rrf_score: 0, rrf_ranks: {} };
        fused.set(key, entry);
      } else {
        // Keep the first row's text/metadata, but do not lose fields the other
        // channel carries (changes_count, provenance, ...).
        for (const [field, value] of Object.entries(row)) {
          if (entry[field] === undefined) entry[field] = value;
        }
      }
      entry.rrf_score += weight * rrfScore(index + 1, k);
      entry.rrf_ranks[name] = index + 1;
      if (name === 'rag' && Number.isFinite(row.score)) entry.rag_score = row.score;
      if (name === 'local' && Number.isFinite(row.score)) entry.local_score = row.score;
    });
  }
  return [...fused.values()].sort((left, right) => right.rrf_score - left.rrf_score);
}
