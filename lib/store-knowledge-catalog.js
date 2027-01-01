/**
 * Canonical knowledge catalog: scanning, normalization cache and doc-id map.
 *
 * JSON files remain the source of truth; this mixin publishes the read view
 * from the derived index when valid and falls back to a directory scan. It
 * runs before the knowledge layer so search and write methods can reuse it.
 */
import path from 'node:path';
import { noteMemoryRead } from './egress.js';
import { listJsonFiles } from './file-io.js';
import { tryFileLockSync } from './file-locks.js';
import { estimateHotBytes, freezeDocument, hotDataCache } from './store-core.js';

/**
 * @template {ReturnType<typeof import('./store-knowledge-review.js').withKnowledgeReview>} T
 * @param {T} Base
 */
export function withKnowledgeCatalog(Base) {
  return class MemoryStoreKnowledgeCatalog extends Base {
  /**
   * A hand edit outside the plugin invalidates the derived index, but the read
   * path cannot repair it without the knowledge write lock: another process may
   * be appending to the log. Make one non-blocking attempt; when it is free,
   * and the generation did not move while we scanned, publish the snapshot so the
   * next TTL expiry reuses it instead of scanning the directory again.
   *
   * @param {any[]} docs
   */
  _maybeRepairKnowledgeIndex(docs) {
    if (!this._knowledgeIndexInvalid || !Array.isArray(docs) || docs.length === 0) return;
    const before = this._readKnowledgeGenerationData();
    try {
      // One try, never `withFileLockSync`: its foreign-lock deadline is
      // `max(timeoutMs, staleMs)`, which would let a shared-disk owner park the
      // event loop for ~30 s even though this repair is optional.
      tryFileLockSync(path.join(this.knowledgeDir, '.write.lock'), () => {
        const current = this._readKnowledgeGenerationData();
        if (current.token !== before.token || current.seq !== before.seq) return;
        this._writeKnowledgeIndexSnapshot(docs, current.seq);
      });
    } catch {
      // A busy writer or an unwritable sidecar only costs another scan later.
    }
  }

  /**
   * Every knowledge document, newest first — always read from the JSON files.
   *
   * JSON is the canonical base: writes land there first so they can be inspected
   * and corrected, and SQL / RAG are derived views that never override it. The
   * SQLite mirror may lag or be edited externally without changing what the
   * knowledge base actually contains.
   */
  documents() {
    // A cache hit still counts as a read of store text for the tool wrapper.
    noteMemoryRead();
    if (this._cacheFresh(this._documentsCache)) {
      if (this._knowledgeGenerationUnchanged()) return this._documentsCache.docs.slice();
      // Another process wrote while this cache was still inside its TTL.
      this._documentsCache = null;
      this._knowledgeStatsCache = null;
    }
    const indexed = this._loadKnowledgeIndex();
    if (indexed) {
      this._knowledgeGeneration = indexed.token;
      this._knowledgeGenerationSeq = indexed.seq;
      this._knowledgeGenerationMeta = indexed.meta;
      this._documentsCache = { at: Date.now(), epoch: this._epoch(), docs: indexed.docs };
      return indexed.docs.slice();
    }
    const docs = [];
    const sidecars = this._knowledgeSidecarNames();
    for (const file of listJsonFiles(this.knowledgeDir)) {
      // The relation graph, usage log and promoted ledger are authored/derived
      // sidecars, not knowledge documents; they must not enter BM25/RAG or the
      // snapshot file-count check.
      if (sidecars.has(path.basename(file))) continue;
      const meta = this._statOf(file);
      if (meta === null) continue;
      const hotKey = `knowledge:${file}`;
      const hot = hotDataCache.get(hotKey);
      if (this._cacheEntryFresh(file, meta, hot)) {
        docs.push(hot.doc);
        continue;
      }
      const data = this._readJsonCached(file, meta);
      if (!data || typeof data.doc_id !== 'string' || typeof data.text !== 'string') continue;
      const doc = this.normalizeStoredDoc(data);
      // A hand-edited JSON file can change the body without changing
      // updated_at/revision. The token cache uses this non-enumerable mtime as
      // an extra version component, so the production `trustedRevision` fast
      // path cannot serve tokens for the old body.
      Object.defineProperty(doc, '_file_mtime', { value: meta.mtimeMs, enumerable: false });
      Object.defineProperty(doc, '_file_size', { value: meta.size, enumerable: false });
      Object.defineProperty(doc, '_file_path', { value: file, enumerable: false });
      freezeDocument(doc);
      hotDataCache.set(hotKey, {
        ...this._cacheMetaOf(file, meta),
        doc,
        bytes: estimateHotBytes(doc),
      });
      docs.push(doc);
    }
    docs.sort((left, right) => String(right.updated_at).localeCompare(String(left.updated_at)));
    // Never delete the derived index from the read path: another process may
    // be appending to its log. Mark it invalid and let the next writer rebuild
    // it under the knowledge write lock.
    this._maybeRepairKnowledgeIndex(docs);
    this._knowledgeGenerationMeta = this._knowledgeGenerationMetaOf();
    this._documentsCache = { at: Date.now(), epoch: this._epoch(), docs };
    return docs.slice();
  }

  /**
   * Documents keyed by `doc_id`, reused with the documents() cache.
   *
   * `ragCandidates` needs the map on every query. Rebuilding it from a fresh
   * `documents()` slice per query made each semantic search repeat an O(N)
   * map construction even when the corpus had not changed.
   *
   * @returns {Map<string, any>}
   */
  documentsById() {
    const cache = this._documentsCache;
    if (cache && this._cacheFresh(cache) && this._knowledgeGenerationUnchanged()) {
      if (cache.byId && cache.byIdSource === cache.docs) return cache.byId;
      const byId = new Map(/** @type {any[]} */ (cache.docs).map((doc) => [doc.doc_id, doc]));
      cache.byId = byId;
      cache.byIdSource = cache.docs;
      return byId;
    }
    const docs = this.documents();
    const fresh = this._documentsCache;
    if (fresh) {
      const byId = new Map(/** @type {any[]} */ (fresh.docs).map((/** @type {any} */ doc) => [doc.doc_id, doc]));
      fresh.byId = byId;
      fresh.byIdSource = fresh.docs;
      return byId;
    }
    return new Map(docs.map((/** @type {any} */ doc) => [doc.doc_id, doc]));
  }

  /** Set of doc ids this store owns, cached with the documents() cache. */
  _ownedDocIds() {
    const cache = this._documentsCache;
    if (this._cacheFresh(cache) && cache.ids) return cache.ids;
    const ids = new Set(/** @type {any[]} */ (this.documents()).map((doc) => doc.doc_id));
    if (this._cacheFresh(cache)) cache.ids = ids;
    return ids;
  }
  };
}
