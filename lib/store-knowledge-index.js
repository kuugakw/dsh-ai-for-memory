/**
 * Derived knowledge index sidecar and generation tracking.
 *
 * The JSON documents stay canonical; the snapshot plus mutation log and the
 * generation marker let a fresh process validate the corpus with stat calls
 * instead of re-reading every document. This mixin owns that derived layer.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readJson, writeJson } from './file-io.js';
import { hash8, nowIso, safeStem } from './ids.js';
import { withFileLock, withFileLockSync } from './file-locks.js';
import { freezeDocument } from './store-core.js';

/**
 * @template {ReturnType<typeof import('./store-knowledge-usage.js').withKnowledgeUsage>} T
 * @param {T} Base
 */
export function withKnowledgeIndex(Base) {
  return class MemoryStoreKnowledgeIndex extends Base {
  /** @type {string | null} */
  _knowledgeGeneration = null;
  /** Monotonic sequence written with the generation marker. */
  _knowledgeGenerationSeq = 0;
  /** Mutations accumulated inside one write lock, applied to the sidecar log. @type {any[]} */
  _knowledgePendingMutations = [];
  /** True when the parsed index is known stale and must be rebuilt from disk. */
  _knowledgeIndexInvalid = false;
  /** `{mtimeMs,size,ctimeMs,ino}` of the cross-process generation marker when the cache was built. @type {{mtimeMs:number,size:number,ctimeMs:number,ino:number}|null} */
  _knowledgeGenerationMeta = null;
  /** True when the derived SQLite mirror is known stale. */
  _knowledgeMirrorDirty = false;

  /** Sidecar generation updated on every successful knowledge mutation. */
  knowledgeGenerationFile() {
    return path.join(this.knowledgeDir, '.generation');
  }

  /**
   * JSON files in `knowledge/` that are sidecars, not knowledge documents.
   * The cold scan and the snapshot validator must agree on this set, otherwise
   * an existing relation graph or usage log invalidates every snapshot load.
   *
   * @returns {Set<string>}
   */
  _knowledgeSidecarNames() {
    return new Set([
      path.basename(this.promotedLedgerFile),
      path.basename(this.knowledgeUsageFile),
      '_graph.json',
    ]);
  }

  /** @returns {{token: string, seq: number, meta: {mtimeMs:number,size:number,ctimeMs:number,ino:number}|null}} */
  _readKnowledgeGenerationData() {
    const file = this.knowledgeGenerationFile();
    let meta = null;
    try {
      const stat = fs.statSync(file);
      meta = { mtimeMs: stat.mtimeMs, size: stat.size, ctimeMs: stat.ctimeMs, ino: Number(stat.ino) };
    } catch { /* no marker yet */ }
    try {
      const data = readJson(file);
      return {
        token: data && typeof data.token === 'string' ? data.token : '',
        seq: data && Number.isInteger(data.seq) ? data.seq : 0,
        meta,
      };
    } catch {
      return { token: '', seq: 0, meta };
    }
  }

  /** @returns {{mtimeMs:number,size:number,ctimeMs:number,ino:number}|null} */
  _knowledgeGenerationMetaOf() {
    try {
      const stat = fs.statSync(this.knowledgeGenerationFile());
      return { mtimeMs: stat.mtimeMs, size: stat.size, ctimeMs: stat.ctimeMs, ino: Number(stat.ino) };
    } catch {
      return null;
    }
  }

  /**
   * Cheap cross-process freshness check for a hot documents cache. Statting the
   * generation marker is far cheaper than a directory scan, and a token change
   * is visible immediately instead of waiting for the 10 s TTL.
   */
  _knowledgeGenerationUnchanged() {
    const current = this._knowledgeGenerationMetaOf();
    if (current === null && this._knowledgeGenerationMeta === null) return true;
    return current !== null
      && this._knowledgeGenerationMeta !== null
      && current.mtimeMs === this._knowledgeGenerationMeta.mtimeMs
      && current.size === this._knowledgeGenerationMeta.size
      && current.ctimeMs === this._knowledgeGenerationMeta.ctimeMs
      && current.ino === this._knowledgeGenerationMeta.ino;
  }

  /** @returns {string} */
  _readKnowledgeGeneration() {
    return this._readKnowledgeGenerationData().token;
  }

  /** Persist the generation token and its monotonic sequence. @param {number} seq */
  _writeKnowledgeGeneration(seq) {
    const token = `${Date.now().toString(36)}-${randomUUID()}`;
    writeJson(this.knowledgeGenerationFile(), { token, seq, at: nowIso() }, { durable: false });
    this._knowledgeGeneration = token;
    this._knowledgeGenerationSeq = seq;
    this._knowledgeGenerationMeta = this._knowledgeGenerationMetaOf();
  }

  /** Parsed-document snapshot. Deliberately not `*.json`: documents() owns that glob. */
  knowledgeIndexFile() {
    return path.join(this.knowledgeDir, '.index-snapshot');
  }

  /** Append-only mutations since the snapshot, one JSON object per line. */
  knowledgeIndexLogFile() {
    return path.join(this.knowledgeDir, '.index-log');
  }

  /** Drop the derived index; the next read scans and the next write rebuilds it. */
  _clearKnowledgeIndex() {
    for (const file of [this.knowledgeIndexFile(), this.knowledgeIndexLogFile()]) {
      try { fs.rmSync(file, { force: true }); } catch { /* best effort */ }
    }
    this._knowledgeIndexInvalid = false;
  }

  /** @param {any} doc @param {string} file */
  _knowledgeIndexEntry(doc, file) {
    try {
      const stat = fs.statSync(file);
      return {
        file: path.basename(file),
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        doc,
      };
    } catch {
      return null;
    }
  }

  /** Write the whole derived index for the current parsed corpus. @param {any[]} docs @param {number} seq */
  _writeKnowledgeIndexSnapshot(docs, seq) {
    const entries = [];
    let refreshedBody = false;
    for (const doc of Array.isArray(docs) ? docs : []) {
      if (!doc || typeof doc.doc_id !== 'string') continue;
      // Reuse the path resolved during the scan. knowledgeFilePath() has to
      // read candidate JSON files to deal with case-variant ids, which would
      // turn the cold-scan snapshot publication into a second full read.
      const file = typeof doc._file_path === 'string' ? doc._file_path : this.knowledgeFilePath(doc.doc_id);
      let stat;
      try { stat = fs.statSync(file); } catch { continue; }
      // The cache can be older than a hand-edited file inside the TTL window.
      // Never persist a body whose mtime/size no longer matches the file: read
      // the current JSON instead, or skip the row so the next load rescans.
      let snapshotDoc = doc;
      if (doc._file_mtime !== stat.mtimeMs || doc._file_size !== stat.size) {
        let latest;
        try { latest = readJson(file); } catch { latest = null; }
        if (!latest || typeof latest.doc_id !== 'string' || typeof latest.text !== 'string') continue;
        snapshotDoc = this.normalizeStoredDoc(latest);
        Object.defineProperty(snapshotDoc, '_file_mtime', { value: stat.mtimeMs, enumerable: false });
        Object.defineProperty(snapshotDoc, '_file_size', { value: stat.size, enumerable: false });
        refreshedBody = true;
      }
      entries.push({
        file: path.basename(file),
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        // The snapshot is written from already-normalized documents. Marking
        // the row lets a warm load skip re-normalizing every document; older
        // snapshots without the marker and mutation-log upserts still take
        // the normalizeStoredDoc path.
        normalized: true,
        doc: snapshotDoc,
      });
    }
    writeJson(this.knowledgeIndexFile(), {
      version: 1,
      seq,
      at: nowIso(),
      docs: entries,
    }, { durable: false });
    fs.writeFileSync(this.knowledgeIndexLogFile(), '', 'utf8');
    this._knowledgeIndexInvalid = false;
    // The in-memory docs still carry the pre-edit body; drop them so the next
    // read takes the snapshot we just corrected instead of serving it for the
    // remainder of the TTL.
    if (refreshedBody) {
      this._documentsCache = null;
      this._knowledgeStatsCache = null;
    }
  }

  /**
   * Remember one write for the derived index. The wrapper flushes after the
   * callback has completed and the generation has advanced.
   *
   * @param {'upsert'|'remove'|'reset'} op
   * @param {string} [file]
   * @param {any} [doc]
   * @param {string} [docId]
   */
  _queueKnowledgeMutation(op, file = '', doc = null, docId = '') {
    /** @type {any} */
    const entry = { op };
    if (op === 'upsert' && file !== '') {
      const indexed = this._knowledgeIndexEntry(doc, file);
      if (indexed) Object.assign(entry, indexed);
    } else if (op === 'remove' && (file !== '' || docId !== '')) {
      if (file !== '') entry.file = path.basename(file);
      entry.doc_id = docId || path.basename(file, '.json');
    }
    this._knowledgePendingMutations.push(entry);
  }

  /**
   * Run a derived SQLite mirror write. The JSON document is already durable;
   * a mirror failure only marks the store for a full re-import on the next
   * open and must not surface as a failed memory operation.
   * @param {() => void} fn
   */
  _mirrorWrite(fn) {
    try {
      fn();
    } catch {
      this._knowledgeMirrorDirty = true;
    }
  }

  /**
   * Apply the accumulated mutations to the sidecar and publish the generation.
   * The JSON documents stay canonical; this only avoids re-reading all of them
   * on the next process (after a cheap stat validation).
   */
  _flushKnowledgeMutations() {
    const pending = this._knowledgePendingMutations;
    this._knowledgePendingMutations = [];
    if (pending.length === 0) return;
    try {
      const current = this._readKnowledgeGenerationData();
      const seq = (Number.isInteger(current.seq) ? current.seq : 0) + 1;
      const reset = pending.some((entry) => entry.op === 'reset');
      if (reset) {
        this._clearKnowledgeIndex();
      } else if (this._knowledgeIndexInvalid || !fs.existsSync(this.knowledgeIndexFile())) {
        this._clearKnowledgeIndex();
        if (this._documentsCache) this._writeKnowledgeIndexSnapshot(this._documentsCache.docs, seq);
      } else {
        const lines = pending
          .filter((entry) => entry.op === 'upsert' || entry.op === 'remove')
          .map((entry) => JSON.stringify(entry));
        if (lines.length > 0) fs.appendFileSync(this.knowledgeIndexLogFile(), `${lines.join('\n')}\n`, 'utf8');
        try {
          if (this._documentsCache
            && fs.statSync(this.knowledgeIndexLogFile()).size > 1024 * 1024) {
            this._writeKnowledgeIndexSnapshot(this._documentsCache.docs, seq);
          }
        } catch { /* the log is still usable */ }
      }
      this._writeKnowledgeGeneration(seq);
    } catch {
      // Losing the sidecar only costs one scan; never keep a half-written view.
      this._knowledgeGeneration = null;
      this._knowledgeGenerationSeq = 0;
      this._documentsCache = null;
      this._knowledgeStatsCache = null;
      this._knowledgeIndexInvalid = true;
    }
  }

  /**
   * Load the derived index if it still describes the files on disk. Every file
   * is stat-checked (not re-read): a hand edit changes mtime/size and falls back
   * to a full scan, while a normal write is already in the snapshot/log.
   *
   * @returns {{docs: any[], token: string, seq: number, meta: {mtimeMs:number,size:number,ctimeMs:number,ino:number}|null} | null}
   */
  _loadKnowledgeIndex() {
    if (this._knowledgeIndexInvalid) return null;
    const snapshotFile = this.knowledgeIndexFile();
    if (!fs.existsSync(snapshotFile)) {
      // A directory created outside the write path (import, sync, manual copy)
      // has canonical JSON but no derived snapshot. Mark the index invalid so
      // the full scan can publish one under the writer lock; the next process
      // then uses the stat-validated snapshot instead of scanning again.
      this._knowledgeIndexInvalid = true;
      return null;
    }
    try {
      const snapshot = readJson(snapshotFile);
      const generation = this._readKnowledgeGenerationData();
      if (!snapshot || snapshot.version !== 1 || !Number.isInteger(snapshot.seq)
        || !Array.isArray(snapshot.docs) || snapshot.seq > generation.seq) {
        this._knowledgeIndexInvalid = true;
        return null;
      }
      /** @type {Map<string, any>} */
      const map = new Map();
      for (const entry of snapshot.docs) {
        if (!entry || typeof entry.file !== 'string' || !entry.doc || typeof entry.doc.doc_id !== 'string') continue;
        map.set(entry.doc.doc_id, entry);
      }
      try {
        const log = fs.readFileSync(this.knowledgeIndexLogFile(), 'utf8');
        for (const line of log.split('\n')) {
          if (line.trim() === '') continue;
          let entry;
          try { entry = JSON.parse(line); } catch { this._knowledgeIndexInvalid = true; return null; }
          if (!entry || entry.op === 'reset') { this._knowledgeIndexInvalid = true; return null; }
          if (entry.op === 'upsert' && entry.doc && typeof entry.doc.doc_id === 'string') {
            map.set(entry.doc.doc_id, entry);
          } else if (entry.op === 'remove' && typeof entry.doc_id === 'string') {
            map.delete(entry.doc_id);
          }
        }
      } catch { /* no log is normal */ }
      const ignored = this._knowledgeSidecarNames();
      const names = new Set(fs.readdirSync(this.knowledgeDir)
        .filter((name) => name.endsWith('.json') && !ignored.has(name)));
      for (const [docId, entry] of map) {
        if (entry && typeof entry.file === 'string' && ignored.has(entry.file)) map.delete(docId);
      }
      if (names.size !== map.size) { this._knowledgeIndexInvalid = true; return null; }
      const docs = [];
      for (const entry of map.values()) {
        if (typeof entry.file !== 'string' || !names.has(entry.file)) {
          this._knowledgeIndexInvalid = true;
          return null;
        }
        let stat;
        try { stat = fs.statSync(path.join(this.knowledgeDir, entry.file)); }
        catch { this._knowledgeIndexInvalid = true; return null; }
        if (stat.mtimeMs !== entry.mtimeMs || stat.size !== entry.size) {
          this._knowledgeIndexInvalid = true;
          return null;
        }
        const doc = entry.normalized === true ? entry.doc : this.normalizeStoredDoc(entry.doc);
        Object.defineProperty(doc, '_file_mtime', { value: stat.mtimeMs, enumerable: false });
        Object.defineProperty(doc, '_file_size', { value: stat.size, enumerable: false });
        docs.push(freezeDocument(doc));
      }
      docs.sort((left, right) => String(right.updated_at).localeCompare(String(left.updated_at)));
      this._knowledgeIndexInvalid = false;
      return { docs, token: generation.token, seq: generation.seq, meta: generation.meta };
    } catch {
      this._knowledgeIndexInvalid = true;
      return null;
    }
  }

  /**
   * Keep the parsed document view across writes while another process has not
   * changed the store. The generation sidecar is written under the same lock as
   * the document, so a cross-process write is visible immediately; the 10 s TTL
   * remains the fallback for hand edits outside the plugin.
   *
   * @returns {boolean} true when the cache was dropped
   */
  _refreshKnowledgeCacheForWrite() {
    const generation = this._readKnowledgeGenerationData();
    if (generation.token === this._knowledgeGeneration && this._cacheFresh(this._documentsCache)) {
      return false;
    }
    this._knowledgeGeneration = generation.token;
    this._knowledgeGenerationSeq = generation.seq;
    this._knowledgeGenerationMeta = generation.meta;
    this._documentsCache = null;
    this._knowledgeStatsCache = null;
    return true;
  }

  /**
   * Resolve the JSON file for one knowledge id without letting two ids that
   * differ only by case share a path on Windows/macOS.
   *
   * `safeStem` deliberately keeps pure letters as-is, so `Foo` and `foo` both
   * name `foo.json` on a case-insensitive filesystem. If the plain path already
   * holds a different id, route this id to a deterministic sibling
   * (`<safeStem>_<hash8(id)>.json`) instead. The sibling is stable across
   * processes and both JSON and SQLite keep distinct records.
   *
   * @param {any} docId
   * @returns {string}
   */
  knowledgeFilePath(docId) {
    const raw = String(docId ?? '');
    const stem = safeStem(raw, 'doc');
    const plain = path.join(this.knowledgeDir, `${stem}.json`);
    const sibling = path.join(this.knowledgeDir, `${stem}_${hash8(raw)}.json`);
    const plainDoc = readJson(plain);
    // The exact legacy/new file is authoritative when it contains this id.
    if (plainDoc && typeof plainDoc.doc_id === 'string' && plainDoc.doc_id === raw) return plain;
    const siblingDoc = readJson(sibling);
    if (siblingDoc && typeof siblingDoc.doc_id === 'string' && siblingDoc.doc_id === raw) return sibling;
    // If the plain path exists at all, it belongs to something else (the other
    // case on Windows/macOS, or an unrelated/corrupt file). Never overwrite it.
    if (fs.existsSync(plain)) return sibling;
    return plain;
  }

  /** Run a knowledge read-modify-write under one per-store lock. @param {() => any} fn */
  _withKnowledgeLock(fn) {
    this.init();
    return withFileLockSync(path.join(this.knowledgeDir, '.write.lock'), () => {
      // Another process may have written a case-variant id or confirmed a row
      // while this store was idle. The generation sidecar tells us whether a
      // full reload is actually needed; same-process writes keep the parsed
      // corpus and only update the affected row.
      this._refreshKnowledgeCacheForWrite();
      let result;
      try {
        result = fn();
      } catch (error) {
        this._knowledgePendingMutations = [];
        throw error;
      }
      // The fact is durable once fn() returned; the derived index is
      // best-effort and must not turn that success into an exception.
      this._flushKnowledgeMutations();
      return result;
    }, {
      timeoutMs: 30000,
      staleMs: 30000,
    });
  }

  /**
   * Async twin of {@link _withKnowledgeLock} for HTTP/MCP write handlers.
   *
   * Waiting for another writer must not park the event loop: the sync path uses
   * `Atomics.wait`, which freezes HTTP, MCP and streaming tokens for the whole
   * wait. The callback body is still synchronous under the lock (the JSON corpus
   * is the critical section), but the wait itself yields.
   *
   * @template T
   * @param {() => T} fn
   * @returns {Promise<T>}
   */
  async _withKnowledgeLockAsync(fn) {
    this.init();
    return withFileLock(path.join(this.knowledgeDir, '.write.lock'), () => {
      this._refreshKnowledgeCacheForWrite();
      let result;
      try {
        result = fn();
      } catch (error) {
        this._knowledgePendingMutations = [];
        throw error;
      }
      this._flushKnowledgeMutations();
      return result;
    }, {
      timeoutMs: 30000,
      staleMs: 30000,
    });
  }



  /**
   * Run an async write under the knowledge lock and, when the SQLite worker is
   * available, defer the synchronous mirror inside the lock and submit the
   * derived row after release.
   *
   * @param {() => any} fn
   * @param {{remove?: boolean}} [options]
   */
  async _withKnowledgeLockMirroredAsync(fn, options = {}) {
    let asyncMirror = false;
    let skipMirror = false;
    try {
      asyncMirror = await this.prepareKnowledgeMirrorAsync();
    } catch (error) {
      const code = /** @type {any} */ (error)?.code;
      if (code !== 'WORKER_TIMEOUT' && code !== 'WORKER_BUSY') throw error;
      // The JSON write must still proceed, but do not fall back to the
      // synchronous SQLite mirror under load. Skip it; the next async write
      // retries the full reconciliation.
      asyncMirror = true;
      skipMirror = true;
    }
    const result = await this._withKnowledgeLockAsync(() => {
      const previous = /** @type {any} */ (this)._deferSyncSqlite;
      /** @type {any} */ (this)._deferSyncSqlite = asyncMirror;
      try {
        return fn();
      } finally {
        /** @type {any} */ (this)._deferSyncSqlite = previous;
      }
    });
    if (asyncMirror && !skipMirror && result && result.needs_confirm !== true && typeof result.doc_id === 'string') {
      if (options.remove === true) await this.mirrorKnowledgeRemovalAsync(result.doc_id);
      else await this.mirrorKnowledgeDocAsync(result.doc_id);
    }
    return result;
  }
  };
}
