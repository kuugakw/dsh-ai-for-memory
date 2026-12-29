import { errorCode } from './errors.js';
import { sleep } from './async-utils.js';
import { hashTextsOnWorker } from './cpu-pool.js';
import { cosine } from './vector.js';
import {
  RAG_LAYOUT, RAG_DEFAULTS, MANIFEST_VERSION,
  LOCK_STALE_MS, LOCK_WAIT_MS, ragManifestPath, textHash, chunkContext,
  embeddingIdentity, sameEmbeddingSpace, readRagIndex,
  RAG_INDEX_DIRS, normalizeRagIndexDir,
  processAlive, readLockOwner, writeJsonAtomic, shardIdOf, entryVectors,
  entryComplete, entryHasVector, representativeVector, readManifest, nextBuiltAt,
  docTextHash, docEmbedHash, chunkContentHash,
} from './rag-index.js';
export {
  RAG_LAYOUT, RAG_DEFAULTS, ragManifestPath, textHash, resolveRagShardPath,
  embeddingIdentity, sameEmbeddingSpace, readRagIndexAsync, readRagIndex, ragStats,
  RAG_INDEX_DIRS,
} from './rag-index.js';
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

import { RETRIEVAL_DEFAULTS } from './retrieval-defaults.js';
import fs from 'node:fs';
import path from 'node:path';

import { embed, isLoopbackBase, rerank } from './external.js';
import { normalizeProvenance } from './knowledge.js';
import { WORKER_POLICY } from './worker-policy.js';
import { isLongText, splitText } from './chunking.js';

export { cosine };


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

/** Cross-process writer lock; returns an async release function. @param {any} root @param {any} [indexDir] */
async function acquireIndexLock(root, indexDir = RAG_INDEX_DIRS.knowledge) {
  const dir = path.join(root, normalizeRagIndexDir(indexDir));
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
  const indexDir = normalizeRagIndexDir(options.indexDir);
  const queueKey = `${root}\u0000${indexDir}`;
  const previous = buildQueues.get(queueKey) ?? Promise.resolve();
  const task = previous.catch(() => {}).then(() => buildRagIndexInner(store, endpoint, options));
  buildQueues.set(queueKey, task);
  try {
    return await task;
  } finally {
    if (buildQueues.get(queueKey) === task) buildQueues.delete(queueKey);
  }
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
  const indexDir = normalizeRagIndexDir(options.indexDir);
  const dedupe = options.dedupe !== false;
  const force = options.force === true;
  const maxDocs = Number.isInteger(options.maxDocs) && options.maxDocs > 0
    ? options.maxDocs : RAG_DEFAULTS.maxDocs;
  const allDocs = /** @type {any[]} */ (Array.isArray(options.documents) ? options.documents.slice() : store.documents());
  const considered = allDocs.length;
  const docs = allDocs.slice(0, maxDocs);
  const truncated = Math.max(0, considered - docs.length);
  const identity = embeddingIdentity(endpoint);
  const previousManifest = readManifest(store.root, indexDir);
  // Commit token: the build plans against this snapshot. If another process
  // commits while we embed, the manifest sequence moves and our plan is stale;
  // writing it anyway would overwrite the newer index with older documents.
  const startSeq = Number(previousManifest?.seq) || 0;
  const previous = readRagIndex(store.root, indexDir);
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

  // Context archives contain raw conversation text. Their vectors are enough
  // for ranking, so do not copy the body into the derived context-rag shards;
  // deletion/retention of contexts/ then does not leave a second text copy
  // behind in the vector cache. Knowledge RAG keeps text for rerank snippets.
  if (options.stripText === true) {
    for (const entry of next.values()) {
      entry.text = '';
      for (const chunk of Array.isArray(entry.chunks) ? entry.chunks : []) {
        chunk.text = '';
        delete chunk.context;
      }
    }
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
  for (const [docId, entry] of (dedupe ? [...next.entries()] : [])) {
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

  const release = await acquireIndexLock(store.root, indexDir);
  try {
    const previousManifest = readManifest(store.root, indexDir);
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
    const dir = path.join(store.root, indexDir);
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
    writeJsonAtomic(ragManifestPath(store.root, indexDir), JSON.stringify(manifest));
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
    try { fs.rmSync(path.join(store.root, indexDir, 'index.json'), { force: true }); } catch { /* optional */ }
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
  const indexDir = normalizeRagIndexDir(options.indexDir);
  const index = readRagIndex(store.root, indexDir);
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
  const lookupOverride = typeof options.lookupDocs === 'function' ? options.lookupDocs : null;
  /** @type {Map<string, any> | null} */
  let docMap = lookupOverride === null && typeof store?.documentsById === 'function' ? store.documentsById() : null;
  /** @param {any} docId */
  const lookupDoc = (docId) => {
    if (lookupOverride !== null) return lookupOverride(docId);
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
        && typeof chunk.text === 'string' && chunk.text !== ''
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
