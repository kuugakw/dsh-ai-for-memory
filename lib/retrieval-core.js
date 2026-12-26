/**
 * Local knowledge retrieval: BM25 keywords + a hashing-trick vector space.
 *
 * This mirrors the retrieval layer of AI for Memory: no network, no
 * embedding service, deterministic across processes. It is a bag-of-words
 * vector, not a semantic model — that limitation is documented in the README.
 */

/** Vector width used by both documents and queries. */
export const VECTOR_DIM = 128;

import { splitText } from './chunking.js';
import { HotSwapCache } from './hot-swap-cache.js';
import { registerProcessCacheCleanup } from './process-cache.js';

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
export function dedupeDocs(docs) {
  const byId = new Map();
  for (const doc of docs) byId.set(doc.doc_id, doc);
  return [...byId.values()];
}

export const K1 = 1.2;
export const B = 0.2;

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

registerProcessCacheCleanup('retrieval.caches', () => {
  TOKEN_CACHE.clear();
  VECTOR_CACHE.clear();
  CHUNK_CACHE.clear();
  INDEX_CACHE.clear();
  LIBRARY_VECTOR_CACHE.clear();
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
export function indexFor(docs, category, scope, trustedRevision = false) {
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
export function libraryVectorsFor(docs, category, scope, trustedRevision = false) {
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
export function vectorFor(doc, scope, trustedRevision = false) {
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
export function chunksFor(doc, scope, trustedRevision = false) {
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
