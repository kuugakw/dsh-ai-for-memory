import { errorCode, sleep, writeFileAtomic } from './util.js';
import { hashTextsOnWorker, parseJsonTextsOnWorker } from './cpu-pool.js';
import { cosine } from './vector.js';
/**
 * RAG over the knowledge layer.
 *
 * Storage is **sharded**, not one big JSON file:
 *
 *   rag/manifest.json        meta + shard directory (written last, atomically)
 *   rag/shard-<category>.json  one independent file per knowledge category
 *   rag/.lock                short-lived writer lock
 *
 * Why:
 * - a rebuild only rewrites the shards whose content changed (unchanged shards
 *   keep their old file, verified by a content hash in the manifest);
 * - a search reads only the shards it needs (`category` filter) and never has
 *   to parse the whole corpus;
 * - every file is written to `<file>.tmp` then renamed, so a reader sees the
 *   old file or the new one, never a half-written one;
 * - readers retry once on a transient read error and tolerate a missing shard,
 *   while writers serialize through `<root>/rag/.lock` (stale locks expire).
 *
 * Each shard entry caches the document text plus its category/source, so a
 * search does not need to scan every knowledge JSON file to score vectors.
 * The old single-file `rag/index.json` format has been removed: only the
 * sharded layout is read, and any leftover legacy file is deleted on rebuild.
 */

import crypto from 'node:crypto';
import { RETRIEVAL_DEFAULTS } from './retrieval-defaults.js';
import fs from 'node:fs';
import path from 'node:path';

import { embed, embedEndpoint, isLoopbackBase, rerank } from './external.js';
import { normalizeProvenance } from './knowledge.js';
import { realPathInside, resolveRelativeWithin } from './safe-path.js';
import { WORKER_POLICY } from './worker-policy.js';
import { mapLimit } from './parallel.js';
import { isLongText, splitText } from './chunking.js';

export { cosine };

export const RAG_LAYOUT = 'sharded';
// 4 added per-chunk vectors for long documents. Version 3 shards stay readable;
// the next rebuild upgrades them, so a plugin update does not blank the index.
const MANIFEST_VERSION = 4;
const LEGACY_MANIFEST_VERSIONS = new Set([3]);
const LOCK_STALE_MS = 60_000;
const LOCK_WAIT_MS = 3_000;

export const RAG_DEFAULTS = Object.freeze({
  // One embedding request per batch; large corpora stay under provider limits.
  // Four chunks (roughly 360 characters each plus the metadata context) fit a
  // 2k-token local embedding context. Sixteen was fine for short API inputs but
  // llama.cpp/Qwen returned HTTP 400 once long Chinese chunks were batched that
  // way; a smaller batch is slower but actually usable against a local model.
  batchSize: 4,
  // Candidates read from the index before the optional rerank pass.
  maxCandidates: 20,
  // Knowledge documents kept in one index (newest first).
  maxDocs: 500,
  // Cosine similarity at which two documents of the same category are treated
  // as near-duplicates. Only one of them is indexed (the newest one wins).
  dedupeSimilarity: 0.95,
});

/**
 * Readiness for one RAG mode.
 *
 * `embedding` needs only the embedding model; `hybrid` needs both. `local`
 * needs nothing (the caller should not build/use an index). `auto` is resolved
 * by `effectivePluginConfig` before reaching here; if it is still present, treat
 * it like hybrid so a missing reranker is reported instead of silently ignored.
 *
 * @param {any} config
 * @param {'local'|'embedding'|'hybrid'|'auto'} [mode]
 */
export function ragModeStatus(config = /** @type {any} */ ({}), mode = 'hybrid') {
  const resolvedMode = ['local', 'embedding', 'hybrid', 'auto'].includes(mode) ? mode : 'hybrid';
  const embedModel = String(config.externalEmbedModel ?? '').trim();
  const rerankModel = String(config.externalRerankModel ?? '').trim();
  const embedBase = String(config.externalEmbedBaseUrl ?? '').trim();
  const rerankBase = String(config.externalRerankBaseUrl ?? '').trim();
  if (resolvedMode === 'local') {
    return { ready: true, mode: resolvedMode, embedModel, rerankModel, missing: [] };
  }
  const missing = [];
  if (embedModel === '') missing.push('Embedding 模型（externalEmbedModel）');
  if (embedBase === '') missing.push('Embedding 服务地址（externalEmbedBaseUrl）');
  if ((resolvedMode === 'hybrid' || resolvedMode === 'auto') && rerankModel === '') {
    missing.push('Rerank 模型（externalRerankModel）');
  }
  if ((resolvedMode === 'hybrid' || resolvedMode === 'auto') && rerankBase === '') {
    missing.push('Rerank 服务地址（externalRerankBaseUrl）');
  }
  return {
    ready: missing.length === 0,
    mode: resolvedMode,
    embedModel,
    rerankModel,
    missing,
  };
}

/**
 * Legacy check: the original RAG mode is embedding + rerank.
 *
 * @param {any} config
 */
export function ragModelStatus(config = /** @type {any} */ ({})) {
  return ragModeStatus(config, 'hybrid');
}

/** Path of the sharded manifest. @param {any} root */
export function ragManifestPath(root) {
  return path.join(root, 'rag', 'manifest.json');
}

/** Stable content hash used to skip unchanged documents and shards. @param {any} text */
export function textHash(text) {
  return crypto.createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 24);
}

// `ragCandidates()` validates every indexed document against its current body
// on every query (and every query variant). The parsed document objects are
// stable for the lifetime of the store view cache, so a WeakMap removes the
// repeated SHA-256 work without retaining documents past that cache.
const docTextHashCache = new WeakMap();
const docEmbedHashCache = new WeakMap();
const chunkHashCache = new WeakMap();

/**
 * A store document is frozen and carries the file mtime it was loaded from.
 * That makes `doc_id + _file_mtime` a cheap identity: a hit avoids rebuilding
 * the context-prefixed string (the expensive part) before comparing text.
 * Documents without the marker still take the old exact-text path.
 *
 * @param {any} cached
 * @param {any} doc
 * @returns {boolean}
 */
function hashCacheMatches(cached, doc) {
  return Boolean(cached)
    && typeof doc?._file_mtime === 'number'
    && cached.mtime === doc._file_mtime;
}

/** @param {any} doc */
function docTextHash(doc) {
  const cached = docTextHashCache.get(doc);
  const text = String(doc?.text ?? '');
  // mtime is the cheap ticket; the raw text check still catches an in-place
  // rewrite that preserved the timestamp (tests and hand-fixed files).
  if (hashCacheMatches(cached, doc) && cached.text === text) return cached.hash;
  if (cached && cached.text === text) {
    cached.mtime = doc?._file_mtime;
    return cached.hash;
  }
  const hash = textHash(text);
  docTextHashCache.set(doc, { text, hash, mtime: doc?._file_mtime });
  return hash;
}

/** @param {any} doc */
function docEmbedHash(doc) {
  const cached = docEmbedHashCache.get(doc);
  const source = String(doc?.text ?? '');
  if (hashCacheMatches(cached, doc) && cached.source === source) return cached.hash;
  const text = `${chunkContext(doc)}\n${source}`;
  if (cached && cached.text === text) {
    cached.mtime = doc?._file_mtime;
    cached.source = source;
    return cached.hash;
  }
  const hash = textHash(text);
  docEmbedHashCache.set(doc, { text, hash, mtime: doc?._file_mtime, source });
  return hash;
}

/** @param {any} doc @param {any} chunk */
function chunkContentHash(doc, chunk) {
  const cached = chunkHashCache.get(chunk);
  const source = String(chunk?.text ?? '');
  if (cached
    && cached.docId === doc?.doc_id
    && hashCacheMatches(cached, doc)
    && cached.source === source) return cached.hash;
  const text = `${chunkContext(doc)}\n${source}`;
  if (cached && cached.text === text) {
    cached.mtime = doc?._file_mtime;
    cached.docId = doc?.doc_id;
    cached.source = source;
    return cached.hash;
  }
  const hash = textHash(text);
  chunkHashCache.set(chunk, { text, hash, mtime: doc?._file_mtime, docId: doc?.doc_id, source });
  return hash;
}

/** Small synchronous sleep; only used for transient file read retries. @param {any} ms */
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* busy fallback */ }
  }
}

/** @param {any} pid */
function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
}

/** @param {any} file */
function readLockOwner(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      pid: Number.isInteger(data?.pid) ? data.pid : null,
      at: typeof data?.at === 'string' ? Date.parse(data.at) : NaN,
    };
  } catch {
    return { pid: null, at: NaN };
  }
}

/** Read file text, retrying once for a transient sharing/partial-read error. @param {any} file */
function readTextRetry(file) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      if (attempt === 1) return null;
      sleepSync(15);
    }
  }
  return null;
}

/** Read JSON, retrying once for a transient sharing/partial-read error. @param {any} file */
function readJsonRetry(file) {
  const raw = readTextRetry(file);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Atomic write: temp file + fsync + rename, so readers never see a partial file. @param {any} file @param {any} data */
function writeJsonAtomic(file, data) {
  writeFileAtomic(file, data);
}

/** Category -> safe shard id (all current categories are already safe). @param {any} category */
function shardIdOf(category) {
  const id = String(category ?? '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
  return id !== '' ? id : 'misc';
}

/**
 * A shard name is a single JSON basename written by this module. Reject
 * separators, drive letters and `..` before the name ever reaches `path.join`;
 * the realpath check in `resolveRagShardPath` then catches symlinks.
 *
 * @param {any} file
 */
function isSafeShardFile(file) {
  if (typeof file !== 'string' || file === '') return false;
  if (file === '.' || file === '..') return false;
  if (file.includes('/') || file.includes('\\') || file.includes(':')) return false;
  if (path.isAbsolute(file) || /^[a-zA-Z]:/.test(file)) return false;
  return file.endsWith('.json');
}

/**
 * Resolve one manifest shard inside `<root>/rag`, or null when it is absolute,
 * traverses out, or is a symlink whose real target leaves the directory.
 *
 * The returned path is the realpath, so a later check cannot be defeated by
 * swapping the symlink between validation and read.
 *
 * @param {any} root
 * @param {any} file
 * @returns {string|null}
 */
export function resolveRagShardPath(root, file) {
  const dir = path.join(root, 'rag');
  const resolved = resolveRelativeWithin(dir, file);
  if (resolved.ok !== true) return null;
  let real;
  try {
    real = fs.realpathSync(resolved.full);
  } catch {
    return null;
  }
  return realPathInside(dir, real) ? real : null;
}

/** Validate the parsed manifest shape (both layouts' schema version and shards). @param {any} data */
function parseRagManifest(data) {
  if (!data || (!LEGACY_MANIFEST_VERSIONS.has(data.version) && data.version !== MANIFEST_VERSION)
    || data.layout !== RAG_LAYOUT
    || !Array.isArray(data.shards)) return null;
  if (typeof data.dim !== 'number' || data.dim <= 0) return null;
  // A manifest is only usable when every shard stays a direct file in rag/.
  // Rejecting the whole manifest is intentionally fail-closed: a bad entry must
  // not be silently skipped into a smaller index that looks valid.
  if (!data.shards.every((/** @type {any} */ shard) => shard && isSafeShardFile(shard.file))) return null;
  return data;
}

/**
 * Every vector that belongs to one entry (the document vector or its chunks).
 *
 * @param {any} entry
 * @returns {any[]}
 */
function entryVectors(entry) {
  /** @type {any[]} */
  const vectors = [];
  if (Array.isArray(entry?.vector) && entry.vector.length > 0) vectors.push(entry.vector);
  for (const chunk of Array.isArray(entry?.chunks) ? entry.chunks : []) {
    if (chunk && Array.isArray(chunk.vector) && chunk.vector.length > 0) vectors.push(chunk.vector);
  }
  return vectors;
}

/**
 * True when every expected vector of the entry is present.
 *
 * @param {any} entry
 * @returns {boolean}
 */
function entryComplete(entry) {
  if (Array.isArray(entry?.chunks) && entry.chunks.length > 0) {
    return entry.chunks.every((/** @type {any} */ chunk) => chunk && Array.isArray(chunk.vector) && chunk.vector.length > 0);
  }
  return Array.isArray(entry?.vector) && entry.vector.length > 0;
}

/**
 * One vector or a chunked long document's per-section vectors.
 *
 * @param {any} entry
 * @returns {boolean}
 */
function entryHasVector(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (Array.isArray(entry.vector) && entry.vector.length > 0) return true;
  return Array.isArray(entry.chunks)
    && entry.chunks.some((/** @type {any} */ chunk) => chunk && Array.isArray(chunk.vector) && chunk.vector.length > 0);
}

/**
 * A single vector representing the whole document for semantic dedupe.
 * Chunked documents use the normalized mean of their section vectors; this is
 * only a duplicate-detection summary, not what search scores.
 *
 * @param {any} entry
 * @returns {Float64Array | number[] | null}
 */
function representativeVector(entry) {
  if (Array.isArray(entry?.vector) && entry.vector.length > 0) return entry.vector;
  const vectors = (Array.isArray(entry?.chunks) ? entry.chunks : [])
    .map((/** @type {any} */ chunk) => chunk?.vector)
    .filter((/** @type {any} */ vector) => Array.isArray(vector) && vector.length > 0);
  if (vectors.length === 0) return null;
  const dim = vectors[0].length;
  if (vectors.some((/** @type {any} */ vector) => vector.length !== dim)) return null;
  const mean = new Array(dim).fill(0);
  for (const vector of vectors) {
    for (let index = 0; index < dim; index += 1) mean[index] += Number(vector[index]) || 0;
  }
  let norm = 0;
  for (const value of mean) norm += value * value;
  norm = Math.sqrt(norm);
  if (norm > 0) for (let index = 0; index < dim; index += 1) mean[index] /= norm;
  return mean;
}

/**
 * Read the manifest plus the raw bytes it was parsed from. The raw text is the
 * generation identity for the read cache: it records `built_at` and every shard
 * hash, so a rebuild changes it even when the filesystem's mtime clock is too
 * coarse to tell two writes apart.
 *
 * @param {any} root
 */
function readManifestRecord(root) {
  const raw = readTextRetry(ragManifestPath(root));
  if (raw === null) return null;
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const manifest = parseRagManifest(data);
  if (!manifest) return null;
  return { manifest, raw };
}

/** Read the manifest when it is a valid sharded index. @param {any} root */
function readManifest(root) {
  return readManifestRecord(root)?.manifest ?? null;
}

// Two rebuilds can finish within the same millisecond. Keep `built_at` strictly
// increasing inside one process so each published generation has a distinct
// identity (and the read-cache signature always changes on a rebuild).
let lastBuiltAtMs = 0;
function nextBuiltAt() {
  lastBuiltAtMs = Math.max(Date.now(), lastBuiltAtMs + 1);
  return new Date(lastBuiltAtMs).toISOString();
}

/**
 * Identity of one embedding space: the provider endpoint plus the model name.
 *
 * Vectors are only comparable inside the same space. A different provider can
 * use the same model name with another dimension (or another vector space), so
 * the index records both and a rebuild never mixes old and new vectors.
 *
 * @param {any} endpoint
 */
export function embeddingIdentity(endpoint) {
  const resolved = embedEndpoint(endpoint);
  const model = resolved.model !== '' ? resolved.model : 'local';
  // A local llama.cpp engine gets a new ephemeral port on every restart. Its
  // embedding space follows the model, not the port, so keep a stable `space`
  // for loopback endpoints; `endpoint` stays the real address for diagnostics.
  return {
    endpoint: resolved.apiBase,
    model,
    space: isLoopbackBase(resolved.apiBase) ? `local:${model}` : resolved.apiBase,
  };
}

/** Whether an index was built in the same embedding space as `identity`. @param {any} index @param {any} identity */
export function sameEmbeddingSpace(index, identity) {
  if (!index || typeof identity !== 'object' || identity === null) return false;
  if (String(index.model ?? '') !== String(identity.model ?? '')) return false;
  const indexSpace = typeof index.space === 'string' ? index.space : '';
  const currentSpace = String(identity.space ?? '');
  if (indexSpace !== '' && currentSpace !== '') return indexSpace === currentSpace;
  const indexEndpoint = typeof index.endpoint === 'string' ? index.endpoint : '';
  const currentEndpoint = String(identity.endpoint ?? '');
  if (indexEndpoint === currentEndpoint) return true;
  return currentSpace.startsWith('local:')
    && (indexEndpoint.startsWith('local:') || isLoopbackBase(indexEndpoint));
}

/** @param {Record<string, any>} docs @param {any} data */
function mergeShardDocs(docs, data) {
  if (!data || typeof data.docs !== 'object' || data.docs === null) return;
  for (const [docId, entry] of Object.entries(data.docs)) {
    if (entryHasVector(entry)) docs[docId] = entry;
  }
}

/** @param {any} manifest @param {Record<string, any>} docs */
function indexShape(manifest, docs) {
  return {
    model: typeof manifest.model === 'string' ? manifest.model : '',
    endpoint: typeof manifest.endpoint === 'string' ? manifest.endpoint : '',
    space: typeof manifest.space === 'string' ? manifest.space : '',
    dim: Number(manifest.dim) || 0,
    built_at: typeof manifest.built_at === 'string' ? manifest.built_at : '',
    docs,
  };
}

/** Keep the sync and async readers on one cache. @param {string} key @param {string} signature @param {any} index */
function cacheRagIndex(key, signature, index) {
  ragIndexCache.delete(key);
  ragIndexCache.set(key, { signature, index });
  while (ragIndexCache.size > RAG_INDEX_CACHE_LIMIT) {
    ragIndexCache.delete(ragIndexCache.keys().next().value);
  }
}

/** @param {any} root @param {any} manifest */
function mergeShards(root, manifest) {
  /** @type {Record<string, any>} */
  const docs = {};
  for (const shard of manifest.shards) {
    if (!shard || typeof shard.file !== 'string') continue;
    const file = resolveRagShardPath(root, shard.file);
    // A symlink that escapes rag/ is a bad manifest, not a shard to skip:
    // returning a smaller index would hide the boundary violation.
    if (file === null) return null;
    mergeShardDocs(docs, readJsonRetry(file));
  }
  return indexShape(manifest, docs);
}

/**
 * Parse a batch of shard bodies, using the CPU worker when the batch is large.
 * A failed item maps to null, matching the old per-shard try/catch.
 *
 * @param {Array<string | null>} raws
 * @returns {Promise<Array<any | null>>}
 */
async function parseJsonShardBatch(raws) {
  const texts = raws.filter((raw) => typeof raw === 'string');
  const total = texts.reduce((sum, raw) => sum + raw.length, 0);
  const parseOne = (/** @type {any} */ raw) => {
    if (typeof raw !== 'string') return null;
    try { return JSON.parse(raw); } catch { return null; }
  };
  if (total < WORKER_POLICY.workerMinChars) return raws.map(parseOne);
  try {
    const results = await parseJsonTextsOnWorker(texts);
    if (!Array.isArray(results) || results.length !== texts.length) return raws.map(parseOne);
    let index = 0;
    return raws.map((raw) => {
      if (typeof raw !== 'string') return null;
      const result = results[index++];
      return result && result.ok ? result.value : null;
    });
  } catch {
    return raws.map(parseOne);
  }
}

/**
 * Async variant of {@link readRagIndex} for export paths and cross-store
 * prefetch. Shard reads run with a bounded concurrency; results are merged in
 * manifest order so a later shard still wins when two shards contain the same
 * doc id. The merged index is put in the same cache `readRagIndex()` uses, so a
 * caller that prefetches and then scores synchronously does not read the shards
 * a second time.
 *
 * @param {any} root
 * @returns {Promise<any|null>}
 */
export async function readRagIndexAsync(root) {
  let raw;
  try {
    raw = await fs.promises.readFile(ragManifestPath(root), 'utf8');
  } catch {
    return null;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const manifest = parseRagManifest(data);
  if (!manifest) return null;
  const key = path.resolve(root);
  const signature = textHash(raw);
  const cached = ragIndexCache.get(key);
  if (cached?.signature === signature) return cached.index;
  /** @type {Array<{file: string}>} */
  const descriptors = [];
  for (const shard of manifest.shards) {
    if (!shard || typeof shard.file !== 'string') continue;
    const file = resolveRagShardPath(root, shard.file);
    if (file === null) return null;
    descriptors.push({ file });
  }
  const raws = await mapLimit(descriptors, WORKER_POLICY.ioParallelism, async (descriptor) => {
    try {
      return await fs.promises.readFile(descriptor.file, 'utf8');
    } catch {
      return null;
    }
  });
  const parts = await parseJsonShardBatch(raws);
  /** @type {Record<string, any>} */
  const docs = {};
  for (const part of parts) mergeShardDocs(docs, part);
  const index = indexShape(manifest, docs);
  cacheRagIndex(key, signature, index);
  return index;
}

/**
 * Read one sharded index into the merged shape, or `null` when none exists.
 * Single-file indexes are no longer supported.
 *
 * Shard entries cache the full document text, so parsing every shard on every
 * query is expensive. The manifest content *is* the generation identity: it
 * records `built_at` and every shard hash, and shards are only rewritten when
 * their content hash changes. Hashing the raw manifest bytes (rather than
 * `stat.mtimeMs`) is robust on coarse filesystem clocks (FAT/exFAT, network
 * shares), where two rebuilds can report the same mtime.
 */
const ragIndexCache = new Map();
const RAG_INDEX_CACHE_LIMIT = 32;

/** @param {any} root */
export function readRagIndex(root) {
  const record = readManifestRecord(root);
  if (!record) {
    ragIndexCache.delete(path.resolve(root));
    return null;
  }
  const key = path.resolve(root);
  const signature = textHash(record.raw);
  const cached = ragIndexCache.get(key);
  if (cached?.signature === signature) return cached.index;
  const index = mergeShards(root, record.manifest);
  cacheRagIndex(key, signature, index);
  return index;
}

/** Compact index metadata for the panel and `aim_memory action=status`. @param {any} root */
export function ragStats(root) {
  const manifest = readManifest(root);
  if (!manifest) {
    return {
      built: false, docs: 0, considered: 0, truncated: 0, deduped: 0, dim: 0,
      model: '', endpoint: '', built_at: '', shards: 0, layout: '',
    };
  }
  // Status stays metadata-only (no shard JSON parse), but it still resolves
  // shard paths: a manifest with an escaping symlink is not a usable index.
  // Returning built=true there contradicts readRagIndex() and hides a boundary
  // violation from the panel/status output.
  for (const shard of manifest.shards) {
    if (!shard || typeof shard.file !== 'string'
      || resolveRagShardPath(root, shard.file) === null) {
      return {
        built: false, docs: 0, considered: 0, truncated: 0, deduped: 0, dim: 0,
        model: '', endpoint: '', built_at: '', shards: 0, layout: '',
      };
    }
  }
  const count = Number(manifest.count) || 0;
  const deduped = Number(manifest.deduped) || 0;
  const truncated = Number(manifest.truncated) || 0;
  // Manifests written before `considered` existed cannot know how many docs
  // were dropped by maxDocs. Report the number they demonstrably considered,
  // never a fake total.
  const considered = Number.isFinite(manifest.considered)
    ? Number(manifest.considered)
    : count + deduped + truncated;
  return {
    built: true,
    docs: count,
    considered,
    truncated,
    deduped,
    dim: Number(manifest.dim) || 0,
    model: typeof manifest.model === 'string' ? manifest.model : '',
    endpoint: typeof manifest.endpoint === 'string' ? manifest.endpoint : '',
    space: typeof manifest.space === 'string' ? manifest.space : '',
    built_at: typeof manifest.built_at === 'string' ? manifest.built_at : '',
    shards: manifest.shards.length,
    layout: RAG_LAYOUT,
  };
}

/** Yield to the host event loop between CPU-heavy dedupe comparisons. */
const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

/** Unit-normalize once; dedupe compares are then dot products only. @param {any} vector */
function unitVector(vector) {
  const unit = new Float64Array(vector.length);
  let norm = 0;
  for (let index = 0; index < vector.length; index += 1) {
    const value = Number(vector[index]);
    if (!Number.isFinite(value)) return new Float64Array(vector.length);
    unit[index] = value;
    norm += value * value;
  }
  if (norm === 0) return unit;
  const scale = 1 / Math.sqrt(norm);
  for (let index = 0; index < unit.length; index += 1) unit[index] *= scale;
  return unit;
}

/** @param {any} left @param {any} right */
function dotProduct(left, right) {
  let dot = 0;
  for (let index = 0; index < left.length; index += 1) dot += left[index] * right[index];
  return dot;
}

/** Cross-process writer lock; returns an async release function. @param {any} root */
async function acquireIndexLock(root) {
  const dir = path.join(root, 'rag');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '.lock');
  const started = Date.now();
  for (;;) {
    try {
      const fd = fs.openSync(file, 'wx');
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      } finally {
        fs.closeSync(fd);
      }
      return () => { try { fs.unlinkSync(file); } catch { /* already gone */ } };
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
      const owner = readLockOwner(file);
      const age = Date.now() - (Number.isFinite(owner.at) ? owner.at : 0);
      // A killed build leaves the lock behind for LOCK_STALE_MS. If the owner
      // pid is demonstrably dead, reclaim it after a short grace period instead
      // of making the next click wait a full minute.
      if (owner.pid !== null && !processAlive(owner.pid) && age > 2_000) {
        try { fs.unlinkSync(file); } catch { /* someone already reclaimed it */ }
        continue;
      }
      // Age alone is not proof of death: a live build may legitimately exceed
      // LOCK_STALE_MS on a large corpus. Only reclaim an owner-less lock by age;
      // a live pid always keeps it until the wait times out.
      try {
        if (owner.pid === null) {
          const stat = fs.statSync(file);
          if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
            fs.unlinkSync(file);
            continue;
          }
        }
      } catch { /* lock disappeared between checks */ }
      if (Date.now() - started > LOCK_WAIT_MS) {
        throw new Error('等待 RAG 索引写锁超时（另一个进程正在写索引）', { cause: error });
      }
      // Never Atomics.wait here: this is called from an async panel request,
      // and blocking the event loop freezes every other route for 3 seconds.
      await sleep(20);
    }
  }
}

/**
 * Serialize builds per store inside this process; the file lock covers other
 * processes. Embedding happens before the lock is taken so a slow model does
 * not block readers for long.
 */
const buildQueues = new Map();

/**
 * Build or refresh one store's RAG index.
 *
 * Unchanged documents reuse their stored vector; unchanged shards reuse their
 * whole file. Any embedding failure aborts without touching the previous index.
 * `force: true` ignores all stored vectors and re-embeds every document/chunk
 * (used when the same model/endpoint was upgraded in place).
 *
 * @param {any} store @param {any} endpoint
 */
export async function buildRagIndex(store, endpoint, options = /** @type {any} */ ({})) {
  const root = store.root;
  const previous = buildQueues.get(root) ?? Promise.resolve();
  const task = previous.catch(() => {}).then(() => buildRagIndexInner(store, endpoint, options));
  buildQueues.set(root, task);
  try {
    return await task;
  } finally {
    if (buildQueues.get(root) === task) buildQueues.delete(root);
  }
}

/**
 * Deterministic chunk context. Anthropic's Contextual Retrieval uses an LLM to
 * generate this prefix; here the document metadata is already available and
 * costs no model call. It keeps category/tags/source attached to every chunk,
 * so a chunk that loses its subject still has stable retrieval context.
 *
 * @param {any} doc
 */
function chunkContext(doc) {
  const bits = [`分类=${doc.category || '未分类'}`];
  if (Array.isArray(doc.tags) && doc.tags.length > 0) bits.push(`标签=${doc.tags.join(',')}`);
  bits.push(`来源=${doc.source || 'unknown'}`);
  return `[${bits.join('；')}]`;
}

/**
 * The text that was embedded for one chunk.
 *
 * The indexed body is already stored twice (`entry.text` plus every chunk's
 * `text`); persisting `embed_text` as well made a long-document shard roughly
 * twice the size of the knowledge it indexes. The prefix is one short string
 * per chunk, so it stays and the full copy is rebuilt on demand.
 *
 * @param {any} chunk
 * @returns {string}
 */
function chunkEmbeddingText(chunk) {
  const context = typeof chunk?.context === 'string' ? chunk.context : '';
  const text = typeof chunk?.text === 'string' ? chunk.text : '';
  return context === '' ? text : `${context}\n${text}`;
}

/**
 * Precompute the two document-level hashes on a worker when the corpus is large
 * enough. Chunk hashes stay synchronous: they are created after splitting, and
 * the document pass is the bulk of a rebuild's hashing cost.
 *
 * @param {any[]} docs
 * @returns {Promise<Map<string, {context: string, hash: string, embeddingHash: string,
 *   chunkHashes: string[]}> | null>}
 */
async function precomputeDocHashes(docs) {
  let chars = 0;
  for (const doc of docs) chars += String(doc?.text ?? '').length;
  if (chars < WORKER_POLICY.workerMinChars) return null;
  const inputs = [];
  /** @type {Array<{context: string, hashStart: number, chunkStart: number, chunkCount: number}>} */
  const layout = [];
  for (const doc of docs) {
    const context = chunkContext(doc);
    const chunks = isLongText(doc.text) ? splitText(doc.text) : [];
    layout.push({
      context,
      hashStart: inputs.length,
      chunkStart: inputs.length + 2,
      chunkCount: chunks.length,
    });
    inputs.push(String(doc?.text ?? ''), `${context}\n${String(doc?.text ?? '')}`);
    for (const chunk of chunks) inputs.push(`${context}\n${chunk.text}`);
  }
  try {
    const hashes = await hashTextsOnWorker(inputs);
    if (!Array.isArray(hashes) || hashes.length !== inputs.length) return null;
    const out = new Map();
    for (let index = 0; index < docs.length; index += 1) {
      const doc = docs[index];
      const entry = layout[index];
      out.set(doc.doc_id, {
        context: entry.context,
        hash: hashes[entry.hashStart],
        embeddingHash: hashes[entry.hashStart + 1],
        chunkHashes: hashes.slice(entry.chunkStart, entry.chunkStart + entry.chunkCount),
      });
    }
    return out;
  } catch {
    // A worker failure must not make a rebuild fail: just hash synchronously.
    return null;
  }
}

/** @param {any} store @param {any} endpoint */
async function buildRagIndexInner(store, endpoint, options = /** @type {any} */ ({})) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const force = options.force === true;
  const maxDocs = Number.isInteger(options.maxDocs) && options.maxDocs > 0
    ? options.maxDocs : RAG_DEFAULTS.maxDocs;
  const allDocs = /** @type {any[]} */ (store.documents());
  const considered = allDocs.length;
  const docs = allDocs.slice(0, maxDocs);
  const truncated = Math.max(0, considered - docs.length);
  const identity = embeddingIdentity(endpoint);
  const previousManifest = readManifest(store.root);
  // Commit token: the build plans against this snapshot. If another process
  // commits while we embed, the manifest sequence moves and our plan is stale;
  // writing it anyway would overwrite the newer index with older documents.
  const startSeq = Number(previousManifest?.seq) || 0;
  const previous = readRagIndex(store.root);
  const previousDocs = previous && previous.docs ? previous.docs : {};
  // Vectors are only comparable inside one embedding space. Reuse is disabled
  // when the provider endpoint or model changed, because the new service may
  // return another dimension (or another vector space for the same name), and
  // disabled completely for an explicit full rebuild.
  const reusable = Boolean(!force
    && previousManifest
    && Number(previousManifest.dim) > 0
    && sameEmbeddingSpace(previousManifest, identity));
  const expectedDim = reusable ? Number(previousManifest.dim) : 0;
  const changed = force || (previousManifest !== null
    && (!reusable || Number(previousManifest.version) < MANIFEST_VERSION));
  const hashedDocs = await precomputeDocHashes(docs);
  const next = new Map(); // doc_id -> full entry (text cached for fast search)
  /** @type {any[]} */
  let pending = [];

  /** @param {any} doc @param {any} entry */
  const queueMissing = (doc, entry) => {
    if (Array.isArray(entry.chunks) && entry.chunks.length > 0) {
      for (const chunk of entry.chunks) {
        if (Array.isArray(chunk.vector) && chunk.vector.length === expectedDim) continue;
        pending.push({
          docId: doc.doc_id,
          entry,
          chunk,
          text: chunk.embed_text ?? chunkEmbeddingText(chunk),
          hash: chunk.hash,
        });
      }
      return;
    }
    if (Array.isArray(entry.vector) && entry.vector.length === expectedDim) return;
    pending.push({
      docId: doc.doc_id,
      entry,
      chunk: null,
      text: entry.embed_text ?? `${chunkContext(doc)}\n${doc.text}`,
      hash: entry.embed_hash ?? entry.hash,
    });
  };

  for (const doc of docs) {
    const prehashed = hashedDocs?.get(doc.doc_id);
    const hash = prehashed ? prehashed.hash : textHash(doc.text);
    const cached = previousDocs[doc.doc_id];
    /** @type {any} */
    const context = prehashed ? prehashed.context : chunkContext(doc);
    // Short documents used to embed only raw text while long chunks carried a
    // metadata prefix, so category/tag/source could not help semantic recall on
    // the common one-sentence fact. Both paths now share the same prefix.
    const embeddingHash = prehashed
      ? prehashed.embeddingHash
      : textHash(`${context}\n${doc.text}`);
    /** @type {any} */
    const entry = {
      hash,
      embed_hash: embeddingHash,
      // No `embed_text`: the body lives in `text` and the context is rebuilt on
      // demand. A persisted copy doubled every long-document shard.
      vector: null,
      text: doc.text,
      category: doc.category,
      source: doc.source,
      provenance: normalizeProvenance(doc.provenance, doc.source),
      verified: doc.verified === true,
      confidence: Number.isFinite(doc.confidence) ? doc.confidence : 0.8,
      changes_count: Array.isArray(doc.changes) ? doc.changes.length : 0,
      updated_at: doc.updated_at ?? '',
    };
    const sameBody = reusable && cached && (
      cached.embed_hash === embeddingHash
      // Before short docs grew a metadata prefix, long docs already hashed their
      // contextualized chunks; keep those vectors instead of rebuilding a whole
      // large index on upgrade.
      || (isLongText(doc.text) && !cached.embed_hash && cached.hash === hash)
    );
    if (isLongText(doc.text)) {
      const prehashedChunks = prehashed?.chunkHashes ?? [];
      entry.chunks = splitText(doc.text).map((chunk, index) => {
        const chunkText = `${context}\n${chunk.text}`;
        return {
          index,
          // Hash the embedded text, not only the raw chunk: adding context
          // invalidates the old vector and forces a re-embed on the next build.
          hash: prehashedChunks[index] ?? textHash(chunkText),
          text: chunk.text,
          context,
          start: chunk.start,
          end: chunk.end,
          vector: null,
        };
      });
      if (sameBody && Array.isArray(cached.chunks) && cached.chunks.length === entry.chunks.length) {
        for (const chunk of entry.chunks) {
          const old = cached.chunks.find((/** @type {any} */ candidate) => candidate?.hash === chunk.hash
            && Array.isArray(candidate.vector) && candidate.vector.length === expectedDim);
          if (old) chunk.vector = old.vector;
        }
      }
    } else if (sameBody && Array.isArray(cached.vector) && cached.vector.length === expectedDim) {
      entry.vector = cached.vector;
    }
    next.set(doc.doc_id, entry);
    queueMissing(doc, entry);
  }

  /** @param {any[]} rows */
  const embedRows = async (rows) => {
    for (let start = 0; start < rows.length; start += RAG_DEFAULTS.batchSize) {
      const batch = rows.slice(start, start + RAG_DEFAULTS.batchSize);
      const result = await embed(endpoint, batch.map((row) => row.text), fetchImpl);
      if (!result.ok) return result;
      batch.forEach((row, offset) => {
        if (row.chunk) row.chunk.vector = result.vectors[offset];
        else row.entry.vector = result.vectors[offset];
      });
    }
    return { ok: true };
  };
  /** @param {any} error */
  const fail = (error) => ({
    ok: false,
    error,
    indexed: [...next.values()].filter((entry) => entryHasVector(entry)).length,
    pending: new Set(pending.map((row) => row.docId)).size,
    considered,
    truncated,
  });
  const firstDim = () => {
    for (const entry of next.values()) {
      const vectors = entryVectors(entry);
      if (vectors.length > 0) return vectors[0].length;
    }
    return 0;
  };

  let embedded = new Set(pending.map((row) => row.docId)).size;
  let embeddedChunks = pending.length;
  if (pending.length > 0) {
    const result = await embedRows(pending);
    if (!result.ok) return fail(result.error);
  }

  let dim = firstDim();
  // A server can change its output dimension even when the configured model
  // name stayed the same. Never write an index that mixes dimensions: re-embed
  // every document and chunk once at the observed dimension.
  const dimensionMismatch = () => [...next.values()].some((entry) => {
    const vectors = entryVectors(entry);
    return vectors.length === 0 || vectors.some((vector) => vector.length !== dim);
  });
  if (dim > 0 && dimensionMismatch()) {
    for (const entry of next.values()) {
      entry.vector = null;
      for (const chunk of Array.isArray(entry.chunks) ? entry.chunks : []) chunk.vector = null;
    }
    pending = [];
    for (const doc of docs) queueMissing(doc, next.get(doc.doc_id));
    embedded = new Set(pending.map((row) => row.docId)).size;
    embeddedChunks = pending.length;
    const result = await embedRows(pending);
    if (!result.ok) return fail(result.error);
    dim = firstDim();
  }
  const missing = [...next.values()].filter((entry) => !entryComplete(entry));
  if (missing.length > 0) {
    return fail(`嵌入结果不完整：${missing.length} 篇没有完整向量，索引未更新（旧的索引保持不变）`);
  }
  const inconsistent = [...next.values()].some((entry) => entryVectors(entry)
    .some((vector) => vector.length !== dim));
  if (dim > 0 && inconsistent) {
    return fail(`嵌入维度不一致：同一索引里出现了 ${dim}d 与其他维度的向量，索引未更新`);
  }

  // Semantic de-duplication: knowledge docs are short one-line conclusions, so
  // near-identical wording from different turns/scopes is common. Compare each
  // document with the already-kept documents of the same category and keep only
  // the newest representative. This is an index-level filter: the knowledge
  // base itself is untouched, and BM25 still sees every document.
  const deduped = [];
  const keptByCategory = new Map();
  const keptHashByCategory = new Map();
  const units = new Map();
  let comparisons = 0;
  for (const [docId, entry] of [...next.entries()]) {
    const categoryId = shardIdOf(entry.category);
    const kept = keptByCategory.get(categoryId) ?? [];
    const keptHashes = keptHashByCategory.get(categoryId) ?? new Map();
    const chunked = Array.isArray(entry.chunks) && entry.chunks.length > 0;
    let duplicateOf = '';
    let bestScore = 0;
    // Exact-text duplicates are common after promote/repeat and cost zero
    // embedding comparisons.
    if (entry.hash && keptHashes.has(entry.hash)) {
      duplicateOf = keptHashes.get(entry.hash);
      bestScore = 1;
    }
    // A long report's mean vector is dominated by its boilerplate, so it can
    // look ~0.95 similar to an unrelated short note and be dropped. Section
    // vectors are for ranking, not document identity: long docs participate in
    // exact-hash dedupe only.
    if (duplicateOf === '' && !chunked) {
      const unit = unitVector(representativeVector(entry));
      units.set(docId, unit);
      for (const candidate of kept) {
        const score = dotProduct(unit, candidate.unit);
        comparisons += 1;
        if (score > bestScore) bestScore = score;
        if (score >= RAG_DEFAULTS.dedupeSimilarity) {
          duplicateOf = candidate.doc_id;
          break;
        }
        // A 500-doc category can otherwise occupy the event loop for seconds
        // with no await point. Keep the index build responsive.
        if (comparisons % 2048 === 0) await yieldToEventLoop();
      }
    }
    if (duplicateOf !== '') {
      deduped.push({
        doc_id: docId,
        duplicate_of: duplicateOf,
        similarity: Number(bestScore.toFixed(4)),
      });
      next.delete(docId);
    } else {
      if (!chunked) {
        kept.push({ doc_id: docId, unit: units.get(docId) ?? unitVector(representativeVector(entry)) });
        keptByCategory.set(categoryId, kept);
      }
      if (entry.hash) keptHashes.set(entry.hash, docId);
      keptHashByCategory.set(categoryId, keptHashes);
    }
    if (comparisons > 0 && comparisons % 2048 === 0) await yieldToEventLoop();
  }

  // Group entries into one shard per category.
  const shards = new Map();
  for (const [docId, entry] of next) {
    const id = shardIdOf(entry.category);
    if (!shards.has(id)) shards.set(id, { id, docs: {} });
    shards.get(id).docs[docId] = entry;
  }

  const release = await acquireIndexLock(store.root);
  try {
    const previousManifest = readManifest(store.root);
    const currentSeq = Number(previousManifest?.seq) || 0;
    if (currentSeq !== startSeq) {
      return {
        ok: false,
        stale: true,
        changed: false,
        docs: 0,
        dim: 0,
        shards: 0,
        error: '索引在这一轮构建期间已被另一个进程更新，本次未提交；重试会基于最新索引继续。',
      };
    }
    const previousShards = new Map(
      /** @type {any[]} */ (previousManifest?.shards ?? []).map((shard) => [shard.id, shard]),
    );
    const manifestShards = [];
    const dir = path.join(store.root, 'rag');
    for (const [id, shard] of shards) {
      const payload = JSON.stringify({ id, version: MANIFEST_VERSION, docs: shard.docs });
      const hash = textHash(payload);
      const file = `shard-${id}.json`;
      const old = previousShards.get(id);
      if (!old || old.hash !== hash) {
        writeJsonAtomic(path.join(dir, file), payload);
      }
      manifestShards.push({ id, file, docs: Object.keys(shard.docs).length, hash });
    }
    const manifest = {
      version: MANIFEST_VERSION,
      // Monotonic commit token for cross-process compare-and-set.
      seq: startSeq + 1,
      layout: RAG_LAYOUT,
      model: identity.model,
      endpoint: identity.endpoint,
      space: identity.space,
      dim,
      built_at: nextBuiltAt(),
      count: next.size,
      // `considered` is the whole knowledge base before maxDocs; `truncated`
      // is the part the cap silently dropped before dedupe. Both are persisted
      // so the panel can explain `count + deduped + truncated === considered`.
      considered,
      truncated,
      maxDocs,
      deduped: deduped.length,
      shards: manifestShards,
    };
    writeJsonAtomic(ragManifestPath(store.root), JSON.stringify(manifest));
    // Only after the new manifest is durable: deleting first let a concurrent
    // reader see the old manifest pointing at shards that no longer exist.
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!name.startsWith('shard-') || !name.endsWith('.json')) continue;
        if (!manifestShards.some((shard) => shard.file === name)) {
          fs.rmSync(path.join(dir, name), { force: true });
        }
      }
    } catch { /* a missing dir cannot happen here; keep going */ }
    // The single-file layout is gone for good; remove any leftover file.
    try { fs.rmSync(path.join(store.root, 'rag', 'index.json'), { force: true }); } catch { /* optional */ }
  } finally {
    release();
  }
  return {
    ok: true,
    indexed: next.size,
    considered,
    truncated,
    maxDocs,
    embedded,
    embedded_chunks: embeddedChunks,
    deduped: deduped.length,
    duplicates: deduped.slice(0, 20),
    removed: Object.keys(previousDocs).filter((docId) => !next.has(docId)).length,
    dim,
    model: identity.model,
    endpoint: identity.endpoint,
    space: identity.space,
    changed,
    shards: shards.size,
  };
}

/**
 * Score one store's indexed knowledge against a precomputed query vector.
 *
 * Entries carry their own text/category, so no knowledge-file scan is needed
 * for the common case; legacy entries fall back to `store.documents()`.
 *
 * @param {any} store @param {any} queryVector
 */
export function ragCandidates(store, queryVector, options = /** @type {any} */ ({})) {
  const index = readRagIndex(store.root);
  if (!index) return { ok: false, reason: 'no-index', candidates: /** @type {any[]} */ ([]) };
  const queryDim = Array.isArray(queryVector) ? queryVector.length : 0;
  if (queryDim === 0) return { ok: false, reason: 'empty-query', candidates: /** @type {any[]} */ ([]) };
  const indexDim = Number(index.dim) || 0;
  // A provider switch can change the embedding dimension. Comparing vectors of
  // different lengths is meaningless (cosine returns 0), so report the mismatch
  // instead of silently returning an empty/arbitrary result.
  if (indexDim > 0 && indexDim !== queryDim) {
    return {
      ok: false,
      reason: 'dim-mismatch',
      indexDim,
      queryDim,
      indexModel: typeof index.model === 'string' ? index.model : '',
      indexEndpoint: typeof index.endpoint === 'string' ? index.endpoint : '',
      candidates: /** @type {any[]} */ ([]),
    };
  }
  if (options.model !== undefined) {
    const indexModel = typeof index.model === 'string' ? index.model : '';
    if (indexModel !== String(options.model)) {
      return {
        ok: false,
        reason: 'model-mismatch',
        indexModel,
        currentModel: String(options.model),
        candidates: /** @type {any[]} */ ([]),
      };
    }
  }
  if (options.endpoint !== undefined) {
    const indexEndpoint = typeof index.endpoint === 'string' ? index.endpoint : '';
    const currentEndpoint = String(options.endpoint);
    const indexSpace = typeof index.space === 'string' ? index.space : '';
    const currentSpace = String(options.space ?? '');
    const sameSpace = indexSpace !== '' && currentSpace !== '' && indexSpace === currentSpace;
    const sameLocalSpace = (currentSpace.startsWith('local:') || currentEndpoint.startsWith('local:'))
      && (indexSpace.startsWith('local:') || indexEndpoint.startsWith('local:') || isLoopbackBase(indexEndpoint))
      && String(index.model ?? '') === String(options.model ?? '');
    // Older manifests predate the endpoint/space fields; keep them searchable
    // and let the next rebuild fill them in (dimension/model checks still run).
    if (indexEndpoint !== '' && indexEndpoint !== currentEndpoint && !sameSpace && !sameLocalSpace) {
      return {
        ok: false,
        reason: 'endpoint-mismatch',
        indexEndpoint,
        currentEndpoint,
        candidates: /** @type {any[]} */ ([]),
      };
    }
  }
  const limit = Number.isInteger(options.topK) && options.topK > 0 ? options.topK : RAG_DEFAULTS.maxCandidates;
  const category = typeof options.category === 'string' && options.category !== '' ? options.category : null;
  const tag = typeof options.tag === 'string' && options.tag !== '' ? options.tag : '';
  const source = typeof options.source === 'string' && options.source !== '' ? options.source : '';
  /** @type {Map<string, any> | null} */
  let docMap = typeof store?.documentsById === 'function' ? store.documentsById() : null;
  /** @param {any} docId */
  const lookupDoc = (docId) => {
    if (docMap === null) docMap = new Map(/** @type {any[]} */ (store.documents()).map((doc) => [doc.doc_id, doc]));
    return docMap.get(docId);
  };
  const scored = [];
  let skipped = 0;
  let staleDocs = 0;
  let dimensionMismatch = 0;
  for (const [docId, entry] of Object.entries(index.docs)) {
    if (!entryHasVector(entry)) {
      skipped += 1;
      continue;
    }
    // The shard is a cache, not the source of truth: a forgotten document must
    // disappear, and an edited/confirmed one must use its current text and
    // verified state instead of the snapshot captured at index time.
    const stored = lookupDoc(docId);
    if (!stored) {
      skipped += 1;
      continue;
    }
    const doc = stored;
    if (category !== null && doc.category !== category) continue;
    if (source !== '' && String(doc.source ?? '') !== source) continue;
    if (tag !== '' && !(Array.isArray(doc.tags) && doc.tags.some((/** @type {any} */ value) => String(value) === tag))) continue;
    // A shard entry can outlive an edit: the document still exists, but its
    // cached vector belongs to the old body. Do not score stale text at all;
    // the next build will embed the new hash.
    const stale = typeof entry.embed_hash === 'string'
      ? entry.embed_hash !== docEmbedHash(doc)
      : (typeof entry.hash === 'string' && entry.hash !== docTextHash(doc));
    if (stale) {
      skipped += 1;
      staleDocs += 1;
      continue;
    }
    // A chunked long document has no document-level vector. Score every
    // section and keep the best one; the parent document is returned once.
    let bestScore = 0;
    /** @type {any} */
    let matchedChunk = null;
    if (Array.isArray(entry.vector) && entry.vector.length !== queryVector.length) {
      dimensionMismatch += 1;
    } else if (Array.isArray(entry.vector) && entry.vector.length === queryVector.length) {
      bestScore = cosine(queryVector, entry.vector);
    }
    for (const chunk of Array.isArray(entry.chunks) ? entry.chunks : []) {
      if (!chunk || !Array.isArray(chunk.vector)) continue;
      if (chunk.vector.length !== queryVector.length) {
        dimensionMismatch += 1;
        continue;
      }
      // The chunk hash includes the document context prefix; a tag/category
      // change invalidates its old embedding even when the body is unchanged.
      if (typeof chunk.hash === 'string'
        && chunk.hash !== chunkContentHash(doc, chunk)) {
        continue;
      }
      const score = cosine(queryVector, chunk.vector);
      if (score > bestScore || (score === bestScore && matchedChunk === null)) {
        bestScore = score;
        matchedChunk = chunk;
      }
    }
    if (bestScore <= 0) continue;
    scored.push({
      doc,
      score: bestScore,
      matched_chunk: matchedChunk
        ? {
          index: matchedChunk.index,
          start: matchedChunk.start,
          end: matchedChunk.end,
          chars: matchedChunk.text.length,
          text: matchedChunk.text,
          rerank_text: chunkEmbeddingText(matchedChunk),
        }
        : null,
    });
  }
  if (skipped > 0 && scored.length === 0 && dimensionMismatch > 0) {
    return { ok: false, reason: 'dim-mismatch', indexDim, queryDim, skipped, candidates: /** @type {any[]} */ ([]) };
  }
  // Missing/forgotten/stale documents are not a dimension error: an empty
  // corpus must report "no matches", not "维度不一致".
  scored.sort((left, right) => right.score - left.score);
  return {
    ok: true,
    candidates: scored.slice(0, limit),
    skipped,
    stale: staleDocs,
    truncated: Number(index.truncated) || 0,
  };
}

/**
 * Optional rerank pass over candidates collected from one or more stores.
 * Falls back to the embedding order when the service is unavailable.
 *
 * @param {any} endpoint @param {any} query @param {any[]} candidates
 */
export async function rerankCandidates(endpoint, query, candidates, options = /** @type {any} */ ({})) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const topK = Number.isInteger(options.topK) && options.topK > 0 ? options.topK : RETRIEVAL_DEFAULTS.topK;
  if (candidates.length === 0) return { ok: true, hits: [], via: 'embedding' };
  // Rerank the matched section, not the whole page: a 2,000-character report
  // sent as one document is usually truncated by the reranker before the
  // relevant paragraph, and the unused tail only dilutes the relevance score.
  // A short document has no matched chunk, but it was embedded (and should be
  // reranked) with the same deterministic context prefix; dropping it here made
  // "按分类/标签/来源描述" queries rerank against bare text only.
  const documents = candidates.map((row) => row.matched_chunk?.rerank_text
    ?? row.matched_chunk?.text
    ?? `${chunkContext(row.doc)}\n${String(row.doc?.text ?? '')}`);
  /** @type {Array<{endpoint: any, label: string}>} */
  const attempts = [{ endpoint, label: '' }];
  for (const fallback of Array.isArray(options.fallbacks) ? options.fallbacks : []) {
    if (!fallback || String(fallback?.rerankBaseUrl ?? '').trim() === '') continue;
    const base = String(fallback.rerankBaseUrl).trim().replace(/\/+$/, '');
    if (base === String(endpoint?.rerankBaseUrl ?? '').trim().replace(/\/+$/, '')) continue;
    attempts.push({ endpoint: fallback, label: String(fallback.rerankModel ?? fallback.baseUrl ?? '本地 Rerank') });
  }
  let lastError = '';
  for (let attemptIndex = 0; attemptIndex < attempts.length; attemptIndex += 1) {
    const attempt = attempts[attemptIndex];
    const reranked = await rerank(attempt.endpoint, {
      query,
      documents,
      topN: Math.min(candidates.length, topK),
    }, fetchImpl);
    if (!reranked.ok) {
      lastError = reranked.error;
      continue;
    }
    const hits = /** @type {any[]} */ (reranked.results)
      .filter((row) => Number.isInteger(row.index) && candidates[row.index])
      .map((row) => ({ ...candidates[row.index], score: row.score }));
    // A listwise/cross-encoder server can answer 200 with scores collapsed to
    // ~1e-10 (wrong pooling, unsupported reranker, or a bad conversion). Those
    // scores still sort, so using them silently inverts the ranking. Treat a
    // page whose strongest score is numerically dead as unavailable; the caller
    // may pass another local reranker as a fallback.
    const strongest = hits.reduce((max, row) => Math.max(max, Math.abs(Number(row.score) || 0)), 0);
    if (hits.length === 0 || strongest < 1e-4) {
      lastError = 'Rerank 返回了全零/退化分数（检查模型的 pooling、转换和 llama.cpp 是否支持该 reranker）';
      continue;
    }
    return {
      ok: true,
      hits,
      via: 'rerank',
      ...(attemptIndex === 0 ? {} : {
        rerankFallback: `主 Rerank 不可用或退化，已改用 ${attempt.label}。`,
      }),
    };
  }
  return {
    ok: true,
    hits: candidates.slice(0, topK).map((row) => ({ ...row, score: row.score })),
    via: 'embedding',
    rerankError: lastError,
  };
}
