import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { errorCode } from './errors.js';
import { registerProcessCacheCleanup } from './process-cache.js';
import { writeFileAtomic } from './file-io.js';
import { parseJsonTextsOnWorker } from './cpu-pool.js';
import { embedEndpoint, isLoopbackBase } from './external.js';
import { realPathInside, resolveRelativeWithin } from './safe-path.js';
import { WORKER_POLICY } from './worker-policy.js';
import { mapLimit } from './parallel.js';

export const RAG_LAYOUT = 'sharded';
// Derived index directories live next to the authoritative JSON layers. The
// knowledge index keeps the historical `rag/` name; episodic context has its
// own namespace so a rebuild of one corpus can never invalidate the other.
export const RAG_INDEX_DIRS = Object.freeze({
  knowledge: 'rag',
  context: 'context-rag',
});

// 4 added per-chunk vectors for long documents. Version 3 shards stay readable;
// the next rebuild upgrades them, so a plugin update does not blank the index.
export const MANIFEST_VERSION = 4;
export const LEGACY_MANIFEST_VERSIONS = new Set([3]);
export const LOCK_STALE_MS = 60_000;
export const LOCK_WAIT_MS = 3_000;

/**
 * Deterministic chunk context. Anthropic's Contextual Retrieval uses an LLM to
 * generate this prefix; here the document metadata is already available and
 * costs no model call. It keeps category/tags/source attached to every chunk,
 * so a chunk that loses its subject still has stable retrieval context.
 *
 * @param {any} doc
 */
export function chunkContext(doc) {
  const bits = [`分类=${doc.category || '未分类'}`];
  if (Array.isArray(doc.tags) && doc.tags.length > 0) bits.push(`标签=${doc.tags.join(',')}`);
  bits.push(`来源=${doc.source || 'unknown'}`);
  return `[${bits.join('；')}]`;
}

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

/** Keep index directory names inside the memory root. @param {any} indexDir */
export function normalizeRagIndexDir(indexDir) {
  const value = String(indexDir ?? '');
  if (value === RAG_INDEX_DIRS.context) return value;
  return RAG_INDEX_DIRS.knowledge;
}

/** Path of the sharded manifest. @param {any} root @param {any} [indexDir] */
export function ragManifestPath(root, indexDir = RAG_INDEX_DIRS.knowledge) {
  return path.join(root, normalizeRagIndexDir(indexDir), 'manifest.json');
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
export function hashCacheMatches(cached, doc) {
  return Boolean(cached)
    && typeof doc?._file_mtime === 'number'
    && cached.mtime === doc._file_mtime;
}

/** @param {any} doc */
export function docTextHash(doc) {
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
export function docEmbedHash(doc) {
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
export function chunkContentHash(doc, chunk) {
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
export function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* busy fallback */ }
  }
}

/** @param {any} pid */
export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
}

/** @param {any} file */
export function readLockOwner(file) {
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
export function readTextRetry(file) {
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
export function readJsonRetry(file) {
  const raw = readTextRetry(file);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Atomic write: temp file + fsync + rename, so readers never see a partial file. @param {any} file @param {any} data */
export function writeJsonAtomic(file, data) {
  writeFileAtomic(file, data);
}

/** Category -> safe shard id (all current categories are already safe). @param {any} category */
export function shardIdOf(category) {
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
export function isSafeShardFile(file) {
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
 * @param {any} [indexDir]
 * @returns {string|null}
 */
export function resolveRagShardPath(root, file, indexDir = RAG_INDEX_DIRS.knowledge) {
  const dir = path.join(root, normalizeRagIndexDir(indexDir));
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
export function parseRagManifest(data) {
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
export function entryVectors(entry) {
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
export function entryComplete(entry) {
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
export function entryHasVector(entry) {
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
export function representativeVector(entry) {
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
 * @param {any} [indexDir]
 */
export function readManifestRecord(root, indexDir = RAG_INDEX_DIRS.knowledge) {
  const raw = readTextRetry(ragManifestPath(root, indexDir));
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

/** Read the manifest when it is a valid sharded index. @param {any} root @param {any} [indexDir] */
export function readManifest(root, indexDir = RAG_INDEX_DIRS.knowledge) {
  return readManifestRecord(root, indexDir)?.manifest ?? null;
}

// Two rebuilds can finish within the same millisecond. Keep `built_at` strictly
// increasing inside one process so each published generation has a distinct
// identity (and the read-cache signature always changes on a rebuild).
let lastBuiltAtMs = 0;
export function nextBuiltAt() {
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
export function mergeShardDocs(docs, data) {
  if (!data || typeof data.docs !== 'object' || data.docs === null) return;
  for (const [docId, entry] of Object.entries(data.docs)) {
    if (entryHasVector(entry)) docs[docId] = entry;
  }
}

/** @param {any} manifest @param {Record<string, any>} docs */
export function indexShape(manifest, docs) {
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
export function cacheRagIndex(key, signature, index) {
  ragIndexCache.delete(key);
  ragIndexCache.set(key, { signature, index });
  while (ragIndexCache.size > RAG_INDEX_CACHE_LIMIT) {
    ragIndexCache.delete(ragIndexCache.keys().next().value);
  }
}

/** @param {any} root @param {any} manifest @param {any} [indexDir] */
export function mergeShards(root, manifest, indexDir = RAG_INDEX_DIRS.knowledge) {
  /** @type {Record<string, any>} */
  const docs = {};
  for (const shard of manifest.shards) {
    if (!shard || typeof shard.file !== 'string') continue;
    const file = resolveRagShardPath(root, shard.file, indexDir);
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
export async function parseJsonShardBatch(raws) {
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
 * @param {any} [indexDir]
 * @returns {Promise<any|null>}
 */
export async function readRagIndexAsync(root, indexDir = RAG_INDEX_DIRS.knowledge) {
  let raw;
  try {
    raw = await fs.promises.readFile(ragManifestPath(root, indexDir), 'utf8');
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
  const dir = normalizeRagIndexDir(indexDir);
  const key = `${path.resolve(root)}\u0000${dir}`;
  const signature = textHash(raw);
  const cached = ragIndexCache.get(key);
  if (cached?.signature === signature) return cached.index;
  /** @type {Array<{file: string}>} */
  const descriptors = [];
  for (const shard of manifest.shards) {
    if (!shard || typeof shard.file !== 'string') continue;
    const file = resolveRagShardPath(root, shard.file, dir);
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
registerProcessCacheCleanup('rag.index', () => ragIndexCache.clear());
const RAG_INDEX_CACHE_LIMIT = 32;

/** @param {any} root @param {any} [indexDir] */
export function readRagIndex(root, indexDir = RAG_INDEX_DIRS.knowledge) {
  const dir = normalizeRagIndexDir(indexDir);
  const record = readManifestRecord(root, dir);
  if (!record) {
    ragIndexCache.delete(`${path.resolve(root)}\u0000${dir}`);
    return null;
  }
  const key = `${path.resolve(root)}\u0000${dir}`;
  const signature = textHash(record.raw);
  const cached = ragIndexCache.get(key);
  if (cached?.signature === signature) return cached.index;
  const index = mergeShards(root, record.manifest, dir);
  cacheRagIndex(key, signature, index);
  return index;
}

/** Compact index metadata for the panel and `aim_memory action=status`. @param {any} root @param {any} [indexDir] */
export function ragStats(root, indexDir = RAG_INDEX_DIRS.knowledge) {
  const dir = normalizeRagIndexDir(indexDir);
  const manifest = readManifest(root, dir);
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
      || resolveRagShardPath(root, shard.file, dir) === null) {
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
