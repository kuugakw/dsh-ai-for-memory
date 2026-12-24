/**
 * MemoryStore knowledge layer.
 *
 * Methods for the knowledge layer, mixed into the store through inheritance
 * (see store.js for the final class).
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { noteMemoryRead, tagMemory } from './egress.js';
import { CATEGORIES, SCHEMA_VERSION, appendJsonLine, ensureDir, hash40, hash8, listJsonFiles, listJsonlFiles, nowIso, readJson, readJsonl, safeStem, writeJson, withFileLock, withFileLockSync, tryFileLockSync, clip } from './util.js';
import { USAGE_MAX_ENTRIES, recencyWeight } from './usage.js';
import { applyDisclosure, search as searchDocs } from './retrieval.js';
import { importanceOf as computeImportance, expiresAtFor, isExpired } from './importance.js';
import { EXTRACTION_VERSION, candidatesFromDecision, candidatesFromRecord, candidatesFromTurn, clipKnowledgeText, findConflicts, findDuplicate, findDuplicateMatch, materialChange, knowledgeKey, normalizeKnowledge, normalizeProvenance, normalizeSource, normalizeText, withTokens } from './knowledge.js';
import { tokenizeTextsOnWorker } from './cpu-pool.js';
import { searchFtsAsync } from './sqlite-async.js';
import { WORKER_POLICY } from './worker-policy.js';
import { searchOnWorker } from './retrieval-async.js';
import { START_MARKER, estimateHotBytes, freezeDocument, hotDataCache, moveFilePreserving } from './store-core.js';
import { MemoryStoreDecisions } from './store-decisions.js';
import { RETRIEVAL_DEFAULTS } from './retrieval-defaults.js';
import { corpusWorkerKey, workerCorpusDocs } from './corpus-key.js';


export class MemoryStoreKnowledge extends MemoryStoreDecisions {
  /** @type {Map<string, {text: any, tokens: Set<string>}> | null} */
  _knowledgeTokens = null;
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

  /**
   * Conversation-scoped usage log: `doc_id -> { at, count }`.
   *
   * Kept per store, so the same document can be "recently used" in one
   * conversation and "long unused" in another; ranking reads only its own log.
   */
  knowledgeUsage() {
    const data = readJson(this.knowledgeUsageFile);
    const raw = data && typeof data.docs === 'object' && data.docs !== null ? data.docs : {};
    // Cross-conversation search used to record foreign doc_ids here. Drop them
    // on read: a usage log must only describe documents this store owns, or the
    // 1000-entry cap evicts the caller's own real usage with foreign IDs.
    const owned = this._ownedDocIds();
    /** @type {Record<string, any>} */
    const docs = {};
    let removed = 0;
    for (const [docId, entry] of Object.entries(raw)) {
      if (owned.has(docId)) docs[docId] = entry;
      else removed += 1;
    }
    if (removed > 0) {
      // Re-read under the lock: another writer (panel, MCP client, another
      // session) may have pruned or recorded in between; writing this copy
      // would silently drop its update.
      withFileLockSync(this.knowledgeUsageFile, () => {
        const fresh = readJson(this.knowledgeUsageFile);
        const freshRaw = fresh && typeof fresh.docs === 'object' && fresh.docs !== null ? fresh.docs : {};
        /** @type {Record<string, any>} */
        const kept = {};
        for (const [docId, entry] of Object.entries(freshRaw)) {
          if (owned.has(docId)) kept[docId] = entry;
        }
        ensureDir(this.knowledgeDir);
        writeJson(this.knowledgeUsageFile, {
          version: 1,
          updated_at: nowIso(),
          docs: kept,
        }, { durable: false });
      });
    }
    return docs;
  }

  /**
   * Record that this conversation explicitly read the given knowledge
   * documents now.
   *
   * This is the non-circular usage signal: a document enters the log when a
   * search, tool read or write actually returns/touches it. Automatic trigger
   * injection deliberately does not call this method — placing text in the
   * context is exposure, not proof that the model used it, and counting it here
   * made injected documents look "recently used" and rank themselves up again.
   *
   * Async because search runs it on every hit: a sync lock here competes with
   * panel writes and blocks the event loop while another holder finishes.
   * @param {any} docIds
   * @param {any} [options]
   */
  async recordKnowledgeUsage(docIds, options = /** @type {any} */ ({})) {
    const requested = (Array.isArray(docIds) ? docIds : [docIds])
      .map((value) => String(value ?? '').trim())
      .filter((value) => value !== '');
    if (requested.length === 0) return;
    // Only documents in this store can be "used by this conversation". A search
    // hit from another conversation must not enter this usage log.
    const owned = this._ownedDocIds();
    const list = requested.filter((docId) => owned.has(docId));
    if (list.length === 0) return;
    const at = typeof options.at === 'string' && options.at !== '' ? options.at : nowIso();
    await withFileLock(this.knowledgeUsageFile, () => {
      // Read inside the lock: the in-memory copy may be older than another
      // process's last write, and a blind write-back would erase it.
      const data = readJson(this.knowledgeUsageFile);
      const usage = data && typeof data.docs === 'object' && data.docs !== null ? { ...data.docs } : {};
      for (const docId of new Set(list)) {
        const previous = usage[docId];
        const count = (Number.isInteger(previous?.count) ? previous.count : 0) + 1;
        // `first` is the moment this conversation first read the document; it
        // never moves, so retrieval cannot refresh a document's own recency.
        // `at` stays the latest read for the decay/importance weights.
        const first = typeof previous?.first === 'string' && previous.first !== ''
          ? previous.first : at;
        usage[docId] = {
          first,
          at,
          count,
        };
      }
      const kept = Object.entries(usage)
        .sort((left, right) => String(right[1]?.at ?? '').localeCompare(String(left[1]?.at ?? '')))
        .slice(0, USAGE_MAX_ENTRIES);
      ensureDir(this.knowledgeDir);
      writeJson(this.knowledgeUsageFile, {
        version: 1,
        updated_at: at,
        docs: Object.fromEntries(kept),
      }, { durable: false });
    });
  }

  /**
   * Drop one document's recency entry under the usage-file lock. Reading the
   * cached usage and writing the whole map from the knowledge lock would erase
   * another process's just-recorded increment.
   * @param {string} docId
   */
  _removeKnowledgeUsage(docId) {
    withFileLockSync(this.knowledgeUsageFile, () => {
      const data = readJson(this.knowledgeUsageFile);
      const docs = data && typeof data.docs === 'object' && data.docs !== null ? { ...data.docs } : {};
      if (!Object.hasOwn(docs, docId)) return;
      delete docs[docId];
      ensureDir(this.knowledgeDir);
      writeJson(this.knowledgeUsageFile, {
        version: 1,
        updated_at: nowIso(),
        docs,
      }, { durable: false });
    });
  }

  /** All recency weights for this store in one read (doc_id -> 0..1). @param {number} [now] */
  knowledgeWeights(now = Date.now()) {
    const usage = this.knowledgeUsage();
    /** @type {Record<string, number>} */
    const weights = {};
    for (const [docId, entry] of Object.entries(usage)) {
      weights[docId] = recencyWeight(entry?.at, now);
    }
    return weights;
  }

  /** Recency weight for one document in this conversation (0..1). @param {any} docId @param {number} [now] */
  knowledgeWeight(docId, now = Date.now()) {
    const entry = this.knowledgeUsage()[docId];
    return recencyWeight(entry?.at, now);
  }

  /**
   * Record one incident as a separately labeled knowledge type.
   *
   * Incidents are dated evidence, not claims about the project, so they bypass
   * the conflict gate: a new incident never asks for confirmation and never
   * overwrites a fact. The text is a fixed template so every incident stays
   * readable and searchable in the same shape.
   */
  recordIncident(input = /** @type {any} */ ({})) {
    /** @param {any} value */
    const field = (value) => String(value ?? '').trim();
    const title = field(input.title);
    if (title === '') throw new Error('incident 需要 title');
    const severity = ['low', 'medium', 'high'].includes(input.severity) ? input.severity : 'medium';
    const status = ['open', 'mitigated', 'resolved'].includes(input.status) ? input.status : 'open';
    const occurredAt = field(input.occurred_at) !== '' ? field(input.occurred_at) : nowIso();
    const details = [];
    for (const [label, value] of [
      ['发生了什么', input.what_happened],
      ['影响', input.impact],
      ['原因', input.cause],
      ['处理', input.fix],
      ['预防', input.prevention],
    ]) {
      const text = field(value);
      if (text !== '') details.push(`${label}：${text}`);
    }
    // Incidents are model prose, not verified facts. Keep one compact sentence
    // (the knowledge layer's invariant) instead of a six-line template that
    // dominates BM25 and the panel.
    const text = `[事故] ${title}${details.length > 0 ? `：${details.join('；')}` : ''}`
      + `（严重度：${severity}；状态：${status}；发生时间：${occurredAt}）`;
    const tags = [...new Set([
      'incident', severity, status,
      ...(Array.isArray(input.tags) ? /** @type {any[]} */ (input.tags).map((tag) => field(tag)).filter(Boolean) : []),
    ])].slice(0, 8);
    return this.remember({
      doc_id: field(input.doc_id) !== '' ? field(input.doc_id) : undefined,
      text,
      category: 'incidents',
      source: 'incident',
      tags,
      // Model prose: low confidence and needs a user confirmation before it
      // stops carrying the unverified badge.
      confidence: 0.55,
      provenance: 'model',
      verified: false,
      evidence: [{ kind: 'incident', ref: field(input.source) || 'incident', at: occurredAt }],
    }, { confirm: true });
  }

  /**
   * Upsert one knowledge document.
   *
   * The id is derived from the text when the caller does not name one, so
   * writing the same fact twice merges into one document instead of creating a
   * second copy. Updates keep the original `created_at` and append provenance
   * instead of replacing it.
   *
   * A fact that *disagrees* with what is already stored is not written: when a
   * related document exists with a different wording, the call returns
   * `needs_confirm` and the caller has to ask the user, then retry with
   * `{ confirm: true }`. Programmatic mining uses `preserveText: true` instead:
   * it may add evidence to an existing fact, but it must never rewrite the
   * sentence the user already confirmed.
   *
   * An explicit `doc_id` that already exists names the document to rewrite. It
   * needs the same confirmation as a detected conflict; with `confirm: true`
   * the new text replaces that document's body (the old text stays in
   * `changes`), which is how a confirmed "use the new value" is applied.
   *
   * @param {{doc_id?: string, text: string, category?: string, source?: string,
   *   tags?: string[], url?: string, confidence?: number, evidence?: object[], [key: string]: any}} input
   * @param {{confirm?: boolean, preserveText?: boolean, [key: string]: any}} [options]
   */
  remember(input, options = /** @type {any} */ ({})) {
    return this._withKnowledgeLock(() => this._rememberLocked(input, options));
  }

  /**
   * Async wait variant used by HTTP/MCP write handlers.
   * @param {any} input
   * @param {any} [options]
   */
  async rememberAsync(input, options = /** @type {any} */ ({})) {
    await this._warmKnowledgeTokensAsync();
    return this._withKnowledgeLockMirroredAsync(() => this._rememberLocked(input, options));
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

  /** Sidecar generation updated on every successful knowledge mutation. */
  knowledgeGenerationFile() {
    return path.join(this.knowledgeDir, '.generation');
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
      const file = this.knowledgeFilePath(doc.doc_id);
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
    if (!fs.existsSync(snapshotFile)) return null;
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
      const ledger = path.basename(this.promotedLedgerFile);
      const names = new Set(fs.readdirSync(this.knowledgeDir)
        .filter((name) => name.endsWith('.json') && name !== ledger));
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
        const doc = this.normalizeStoredDoc(entry.doc);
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
   * Warm the token cache for the current corpus on a worker before taking the
   * knowledge write lock. `_rememberLocked()` still compares the text when it
   * reads each cache entry, so a concurrent writer cannot make stale tokens
   * authoritative; this only moves the expensive first tokenization.
   */
  async _warmKnowledgeTokensAsync() {
    this.init();
    const docs = this.documents();
    const cache = this._knowledgeTokens instanceof Map ? this._knowledgeTokens : new Map();
    /** @type {Array<{id: string, text: string}>} */
    const missing = [];
    let chars = 0;
    for (const doc of docs) {
      const id = String(doc?.doc_id ?? '');
      const text = String(doc?.text ?? '');
      const cached = cache.get(id);
      if (cached && cached.text === text) continue;
      missing.push({ id, text });
      chars += text.length;
    }
    if (chars < WORKER_POLICY.workerMinChars) return;
    try {
      const lists = await tokenizeTextsOnWorker(missing.map((item) => item.text));
      if (!Array.isArray(lists) || lists.length !== missing.length) return;
      missing.forEach((item, index) => {
        if (Array.isArray(lists[index])) {
          cache.set(item.id, { text: item.text, tokens: new Set(lists[index]) });
        }
      });
      while (cache.size > 8000) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      this._knowledgeTokens = cache;
    } catch {
      // Worker failure leaves the synchronous tokenizer in place.
    }
  }

  /**
   * Reuse tokens for documents whose text did not change. `remember()` runs on
   * every fact write; re-tokenizing the whole corpus for each one made write
   * cost grow with corpus size even though most documents were untouched.
   *
   * @param {any[]} docs
   * @returns {any[]}
   */
  _docsWithTokens(docs) {
    /** @type {Map<string, {text: any, tokens: Set<string>}>} */
    const cache = this._knowledgeTokens instanceof Map ? this._knowledgeTokens : new Map();
    const out = [];
    for (const doc of docs) {
      const id = String(doc.doc_id ?? '');
      const cached = cache.get(id);
      const tokens = cached && cached.text === doc.text
        ? cached.tokens
        : withTokens([doc])[0].tokens;
      if (!cached || cached.text !== doc.text) {
        cache.delete(id);
        cache.set(id, { text: doc.text, tokens });
      }
      out.push({ ...doc, tokens });
    }
    while (cache.size > 8000) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    this._knowledgeTokens = cache;
    return out;
  }

  /** @param {any} input @param {any} [options] */
  _rememberLocked(input, options = /** @type {any} */ ({})) {
    const doc = normalizeKnowledge(input, this.maxContentChars);
    if (this.redactSecrets) doc.doc_id = this.redactText(doc.doc_id);
    // Knowledge is the most exported layer (JSON/Markdown/SQLite/MCP); scrub
    // credentials before they ever reach the doc text.
    doc.text = this.redactText(doc.text);
    const incomingText = doc.text;
    if (doc.text.length > this.maxContentChars) doc.text = clipKnowledgeText(doc.text, this.maxContentChars);

    this.init();
    const existingDocs = this._docsWithTokens(this.documents());
    // A caller-supplied doc_id is a naming convenience, not a second dedupe
    // namespace. The same text under a different custom id must land in the
    // existing document. An id that is already taken by different text is an
    // explicit rewrite target: it is never silently written over, but it may be
    // overwritten with `confirm: true`.
    const explicitId = typeof input?.doc_id === 'string' ? input.doc_id.trim() : '';
    const explicitDoc = explicitId === ''
      ? null
      : existingDocs.find((item) => item.doc_id === explicitId) ?? null;
    const incomingTokens = withTokens([{ text: doc.text }])[0].tokens;
    const incomingTokenList = [...incomingTokens];
    // Both duplicate and conflict detection need at least one shared content
    // token. Filtering by the incoming token set keeps the common case (a new
    // fact unrelated to most of the corpus) from computing Jaccard against every
    // document. The explicit id is always included so a rewrite target with an
    // unusual wording is still found.
    const candidateDocs = existingDocs.filter((item) => item.doc_id === explicitId
      || incomingTokenList.some((token) => item.tokens?.has(token)));
    const duplicateMatch = findDuplicateMatch(doc.text, candidateDocs, { tokens: incomingTokens });
    const duplicateDoc = duplicateMatch?.doc ?? null;
    // An explicit id with different text names a document the caller wants to
    // rewrite. That is never silent: without confirm it is a proposed update,
    // and with confirm the body is replaced (audited in `changes`).
    const explicitRewrite = explicitDoc !== null && explicitDoc.text !== doc.text;
    // Near-duplicates are normally merged silently. A changed value is not a
    // restatement though: "端口 8080" → "端口 8081" has >0.85 token overlap and
    // would otherwise bypass the conflict gate and overwrite the old value with
    // no visible signal. materialChange() turns that into an explicit update.
    const targetDoc = explicitRewrite ? explicitDoc : duplicateDoc;
    const change = targetDoc ? materialChange(targetDoc.text, doc.text) : null;
    // A near-duplicate is not automatically a safe restatement. The token
    // threshold cannot distinguish "短生命周期" from "长生命周期", and a
    // verified/user-confirmed target must not be rewritten (while inheriting
    // its confirmed state) without an explicit confirmation. `preserveText`
    // mining never rewrites the sentence, so it can still merge evidence.
    const targetTrusted = Boolean(targetDoc && (
      targetDoc.confirmed === true
      || targetDoc.verified === true
      || normalizeProvenance(targetDoc.provenance, targetDoc.source) !== 'model'
    ));
    const duplicateTextChanged = Boolean(duplicateDoc
      && normalizeText(duplicateDoc.text) !== normalizeText(doc.text));
    const duplicateNeedsConfirm = duplicateTextChanged && targetTrusted && !change;
    if (targetDoc) {
      doc.doc_id = targetDoc.doc_id;
    } else if (existingDocs.some((item) => item.doc_id === doc.doc_id)) {
      doc.doc_id = knowledgeKey(doc.text);
    }
    // Mining is not a user edit. It may add evidence to an existing fact, but a
    // different sentence (even a paraphrase) must not replace the stored one.
    // A material value/URL/polarity change is stronger: it is a proposed update,
    // reported to the caller but never written.
    const preserveText = options.preserveText === true;
    const preservedText = preserveText && targetDoc && targetDoc.text !== incomingText;
    if (preserveText && targetDoc && change) {
      const update = {
        doc_id: targetDoc.doc_id,
        text: targetDoc.text,
        category: typeof targetDoc.category === 'string' ? targetDoc.category : '',
        similarity: Number((duplicateMatch?.score ?? 1).toFixed(3)),
        update: true,
        change,
      };
      return this.reportConflict({
        needs_confirm: true,
        kind: 'update',
        pending: { doc_id: targetDoc.doc_id, text: incomingText, category: doc.category, update_of: targetDoc.doc_id },
        conflicts: [update],
      });
    }
    if (preservedText) {
      // Keep the confirmed wording; the new evidence is merged below.
      doc.text = targetDoc.text;
    }
    // Incident records may skip the gate only when they are new. Reusing
    // `category: incidents` to rewrite an existing fact must not bypass the
    // confirm-before-overwrite rule (and must not inherit its verified state).
    const newIncident = doc.category === 'incidents' && targetDoc === null;
    if (options.confirm !== true && !newIncident && !preserveText) {
      const conflicts = findConflicts(doc.text, candidateDocs);
      if (explicitRewrite) {
        const similarity = explicitDoc.doc_id === duplicateDoc?.doc_id
          ? Number((duplicateMatch?.score ?? 0).toFixed(3))
          : 0;
        return this.reportConflict({
          needs_confirm: true,
          kind: 'update',
          pending: { doc_id: doc.doc_id, text: doc.text, category: doc.category, update_of: explicitDoc.doc_id },
          conflicts: [{
            doc_id: explicitDoc.doc_id,
            text: explicitDoc.text,
            category: typeof explicitDoc.category === 'string' ? explicitDoc.category : '',
            similarity,
            update: true,
            change: change ?? { kind: 'text', before: [explicitDoc.text], after: [doc.text] },
          }, ...conflicts].slice(0, 3),
        });
      }
      if (duplicateDoc && (change || duplicateNeedsConfirm)) {
        const detected = change ?? {
          kind: 'text',
          before: [duplicateDoc.text],
          after: [doc.text],
        };
        const update = {
          doc_id: duplicateDoc.doc_id,
          text: duplicateDoc.text,
          category: typeof duplicateDoc.category === 'string' ? duplicateDoc.category : '',
          similarity: Number((duplicateMatch?.score ?? 1).toFixed(3)),
          update: true,
          change: detected,
        };
        return this.reportConflict({
          needs_confirm: true,
          kind: 'update',
          pending: { doc_id: doc.doc_id, text: doc.text, category: doc.category, update_of: duplicateDoc.doc_id },
          conflicts: [update, ...conflicts].slice(0, 3),
        });
      }
      if (conflicts.length > 0) {
        return this.reportConflict({
          needs_confirm: true,
          kind: 'conflict',
          pending: { doc_id: doc.doc_id, text: doc.text, category: doc.category },
          conflicts,
        });
      }
    }
    const { file, previous, data } = this._mergeStoredKnowledge(doc, change);
    const sqlite = this.knowledgeStore();
    // Tags, url and evidence are caller-supplied too (tool, panel and MCP all
    // accept them), so the whole record is redacted at the write boundary, not
    // just the sentence. doc_id stays stable: it is identity, not content.
    if (this.redactSecrets) {
      Object.assign(data, this.redactValue(data));
      data.doc_id = doc.doc_id;
    }
    writeJson(file, data);
    this._queueKnowledgeMutation('upsert', file, data);
    this._bumpEpoch();
    this._rememberInDocumentsCache(data);
    this._knowledgeStatsCache = null;
    this._pendingKnowledgeCache = null;
    this._pendingPromotionsCache = null;
    // A confirmed update resolves any legacy review item for the same target.
    // Only an explicit user confirmation counts; a preserved mining merge is
    // not a resolution. New runs never enqueue, but old items may still exist.
    if (options.confirm === true && targetDoc && !preservedText) {
      this.clearPendingPromotionFor(targetDoc.doc_id, incomingText);
      // The user made the call; close the matching conflict report so the audit
      // trail does not keep the write in the "unconfirmed" count.
      this._settleConflicts(targetDoc.doc_id);
    }
    // Dual-write in SQLite mode: SQLite is the read path, the JSON file stays as
    // a mirror so switching back to the JSON backend loses nothing. This is a
    // derived write: it must never turn an already-durable JSON write into a
    // failure (the caller would retry and report a conflict that does not
    // exist). A failed upsert only costs a full re-import on the next open.
    this._mirrorWrite(() => sqlite?.upsert(data));
    return {
      ...data,
      merged: Boolean(previous),
      preserved_text: preservedText === true,
      file: this.relative(file),
    };
  }

  /**
   * Merge an incoming document with whatever is already stored under its id.
   *
   * Pure read + compute: resolves the canonical file (JSON first — a hand edit
   * must win over a lagging SQLite mirror), derives revision/TTL, and folds
   * evidence, changes, tags, provenance and confirmation state from the old
   * record. It never writes; `_rememberLocked` owns the durable step.
   *
   * @param {any} doc - the normalized, redacted incoming document
   * @param {any} change - the material change detected against the target, if any
   * @returns {{file: string, previous: any, data: any}}
   */
  _mergeStoredKnowledge(doc, change) {
    const file = this.knowledgeFilePath(doc.doc_id);
    const sqlite = this.knowledgeStore();
    // JSON is canonical. A hand-edited JSON body must win over the derived
    // SQLite row; the mirror may lag (or be stale after a crash), and using it
    // first would roll the user's correction back into the mirror.
    const previous = readJson(file) ?? (sqlite ? sqlite.getById(doc.doc_id) : null);
    const now = nowIso();
    const data = {
      ...doc,
      created_at: typeof previous?.created_at === 'string' ? previous.created_at : now,
      updated_at: now,
      // Revision tracks sentence changes, not evidence counts. A preserved
      // mining merge must not look like a user edit in the panel.
      revision: previous
        ? (typeof previous.text === 'string' && previous.text !== doc.text
          ? (Number.isInteger(previous.revision) ? previous.revision + 1 : 1)
          : (Number.isInteger(previous.revision) ? previous.revision : 1))
        : 1,
    };
    // TTL is derived at write time from the document's standing: confirmed facts
    // get no expiry, an unconfirmed note gets the configured lifetime scaled by
    // its importance (see lib/importance.js). A rewrite of the same document
    // re-derives it from the new text, which is the point of the score.
    if (this.ttlDays > 0) {
      const scored = computeImportance(data, { now: Date.now(), usage: this.knowledgeUsage() });
      const expires = expiresAtFor(data, { ttlDays: this.ttlDays, importance: scored.score, now: Date.now() });
      if (expires !== '') data.expires_at = expires;
      else delete data.expires_at;
    } else if (typeof data.expires_at === 'string') {
      // Turning TTL off must not leave a stale deadline behind.
      delete data.expires_at;
    }
    if (previous) {
      // Provenance accumulates: the same fact confirmed in another layer is
      // stronger evidence, not a replacement. The first producer stays the
      // named source; later producers show up in the evidence trail.
      const evidence = [...(Array.isArray(previous.evidence) ? previous.evidence : [])];
      for (const item of /** @type {any[]} */ (doc.evidence)) evidence.push(item);
      data.evidence = evidence.slice(-20);
      // Keep a short audit trail when the stored sentence itself changes.
      // `revision` alone cannot tell a restatement from a real value update.
      const changes = /** @type {any[]} */ (Array.isArray(previous.changes) ? previous.changes : [])
        .filter((item) => item && typeof item === 'object')
        .slice(-4);
      if (typeof previous.text === 'string' && previous.text !== doc.text) {
        const detected = change ?? { kind: 'text', before: [previous.text], after: [doc.text] };
        changes.push({
          at: now,
          kind: detected.kind,
          before: detected.before,
          after: detected.after,
          previous_text: previous.text,
        });
      }
      if (changes.length > 0) data.changes = changes.slice(-5);
      const tags = [...new Set([
        ...(Array.isArray(previous.tags) ? previous.tags : []),
        ...doc.tags,
      ])].slice(0, 8);
      data.tags = tags;
      if (doc.url === '' && typeof previous.url === 'string') data.url = previous.url;
      const previousSource = typeof previous.source === 'string' ? previous.source : '';
      data.source = previousSource !== '' && previousSource !== 'unknown' ? previousSource : doc.source;
      // Never let a model claim downgrade a user/verified fact that happens to
      // share the same text. Provenance only moves up this ladder.
      /** @type {Record<string, number>} */
      const rank = { model: 0, authored: 1, user: 2 };
      const previousProvenance = normalizeProvenance(previous.provenance, previousSource);
      const previousConfirmed = previous.confirmed === true
        || (Array.isArray(previous.evidence)
          && /** @type {any[]} */ (previous.evidence).some((item) => item && item.kind === 'user-confirm'))
        || (normalizeSource(previousSource) === 'user-confirmed' && previous.verified === true);
      const previousVerified = typeof previous.verified === 'boolean'
        ? previous.verified
        : previousProvenance !== 'model';
      if ((rank[doc.provenance] ?? 0) < (rank[previousProvenance] ?? 0)) {
        data.provenance = previousProvenance;
      }
      data.confirmed = previousConfirmed || doc.confirmed === true;
      data.verified = data.confirmed || previousVerified || doc.verified === true;
      if (typeof previous.confidence === 'number') {
        data.confidence = Math.max(previous.confidence, doc.confidence);
      }
    }
    return { file, previous, data };
  }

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
    if (!this._knowledgeIndexInvalid) return;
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
    for (const file of listJsonFiles(this.knowledgeDir)) {
      if (path.basename(file) === path.basename(this.promotedLedgerFile)) continue;
      // The relation graph is authored memory data too, but it is not a
      // knowledge document: it has no doc_id/text and must not enter BM25/RAG.
      if (path.basename(file) === '_graph.json') continue;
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

  /** Set of doc ids this store owns, cached with the documents() cache. */
  _ownedDocIds() {
    const cache = this._documentsCache;
    if (this._cacheFresh(cache) && cache.ids) return cache.ids;
    const ids = new Set(/** @type {any[]} */ (this.documents()).map((doc) => doc.doc_id));
    if (this._cacheFresh(cache)) cache.ids = ids;
    return ids;
  }

  /**
   * Map raw FTS5 rows to the knowledge hit shape. Shared by the synchronous
   * path and `searchAsync` so orphan filtering stays identical.
   *
   * @param {any[]} rows
   * @param {Map<string, any>} byId
   */
  _ftsMapRows(rows, byId) {
    return rows.map((/** @type {any} */ row, /** @type {number} */ index) => {
      const doc = byId.get(row.doc_id);
      if (!doc) return null;
      const text = String(doc.text ?? '');
      const provenance = typeof doc.provenance === 'string' ? doc.provenance : 'authored';
      const verified = doc.verified === true;
      const confidence = Number.isFinite(doc.confidence)
        ? Math.min(1, Math.max(0, doc.confidence))
        : 0.8;
      // FTS5's bm25() is negative (more negative = better). Keep a positive
      // evidence score here: the LLM-rewrite adoption path treats a finite
      // 0 as "no evidence" and used to drop every rewrite when this was 0.
      const ftsRank = Math.abs(Number(row.rank));
      const bm25Score = Number.isFinite(ftsRank) && ftsRank > 0 ? ftsRank : 1 / (index + 1);
      return {
        doc_id: doc.doc_id,
        category: doc.category,
        text,
        text_chars: text.length,
        text_truncated: false,
        disclosure: 'full',
        chunked: false,
        chunk_index: null,
        chunk_start: null,
        chunk_chars: null,
        source: typeof doc.source === 'string' ? doc.source : '',
        url: typeof doc.url === 'string' ? doc.url : '',
        tags: Array.isArray(doc.tags) ? doc.tags : [],
        provenance,
        verified,
        unverified: provenance === 'model' && !verified,
        confidence,
        changes_count: Array.isArray(doc.changes) ? doc.changes.length : 0,
        score: 1 / (index + 1),
        bm25_score: bm25Score,
        vector_score: 0,
        bm25_rank: index + 1,
        vector_rank: null,
        recency_rank: null,
        recency_only: false,
        updated_at: typeof doc.updated_at === 'string' ? doc.updated_at : '',
        created_at: typeof doc.created_at === 'string' ? doc.created_at : '',
      };
    }).filter(Boolean);
  }

  /** Search knowledge documents; see `retrieval.search`. @param {any} query @param {any} [options] */
  search(query, options = /** @type {any} */ ({})) {
    // Reading the store marks the current tool invocation so the exit wrapper
    // can wrap a long result that forgot its explicit boundary.
    noteMemoryRead();
    const topK = options.topK ?? this.defaultTopK ?? RETRIEVAL_DEFAULTS.topK;
    const mode = options.mode ?? RETRIEVAL_DEFAULTS.mode;
    const category = options.category ?? null;
    const detail = options.detail === 'full' ? 'full' : 'summary';
    const cacheMode = ['auto', 'library', 'document'].includes(options.cacheMode)
      ? options.cacheMode : 'auto';
    // The time channel ranks activity, and a usage write is activity without a
    // knowledge write. Include the usage file's stat in the cache key so a
    // search right after `recordKnowledgeUsage()` cannot reuse the old order.
    const usage = this.knowledgeUsage();
    const usageStat = this._statOf(this.knowledgeUsageFile);
    // The cache key must describe what this call actually uses, not just the
    // store defaults: callers may override the three recency knobs per call
    // (docs advertise `recencyWeight: 0` as "pure relevance").
    const recencyWeight = options.recencyWeight ?? this.recencyWeight;
    const recencyWindowHours = options.recencyWindowHours ?? this.recencyWindowHours;
    const recencyGapFill = options.recencyGapFill ?? this.recencyGapFill;
    const bm25K1 = options.bm25K1 ?? this.bm25K1;
    const bm25B = options.bm25B ?? this.bm25B;
    const key = JSON.stringify([query, topK, mode, category, detail, cacheMode,
      bm25K1, bm25B, recencyWeight, recencyWindowHours, recencyGapFill, usageStat]);
    const cached = this._searchCache.get(key);
    if (cached && this._cacheFresh(cached)) return this._taggedHits(cached.hits.slice(), options);
    /** @type {Record<string, string>} */
    const recencyAt = {};
    for (const [docId, entry] of Object.entries(usage)) {
      // First read only: a document re-read on every search must not keep
      // refreshing its own activity time (that turned "read once" into a
      // permanent recency lead). Entries from older versions have no `first`;
      // they fall back to `updated_at` until the next read records one.
      if (entry && typeof entry.first === 'string' && entry.first !== '') recencyAt[docId] = entry.first;
    }
    const docs = this.documents();
    const byId = new Map(/** @type {any[]} */ (docs).map((doc) => [doc.doc_id, doc]));
    /** @type {any[]} */
    let hits;
    if (mode === 'fts5') {
      const sqlite = this.knowledgeStore();
      if (!sqlite || sqlite.fts5 !== true || typeof sqlite.searchFts !== 'function') {
        throw new Error('FTS5 检索需要 knowledgeBackend=sqlite，且当前 Node 的 SQLite 要编译了 FTS5。');
      }
      // A JSON document deleted while this process held the SQLite handle can
      // still occupy a mirror row until the next open reconciliation. Fetch a
      // wider window than the caller asked for, and grow it if every returned
      // row was an orphan: filtering after a bare top-K made a valid hit at
      // rank K+1 disappear entirely.
      const wanted = topK * (this.ttlDays > 0 ? 2 : 1);
      let fetchLimit = Math.max(wanted * 4, wanted + 20);
      /** @type {any[]} */
      let rows;
      /** @type {any[]} */
      let mapped;
      for (;;) {
        rows = sqlite.searchFts(query, { topK: fetchLimit, category });
        mapped = this._ftsMapRows(rows, byId);
        if (mapped.length >= wanted || rows.length < fetchLimit || fetchLimit >= 2000) break;
        fetchLimit = Math.min(fetchLimit * 4, 2000);
      }
      hits = mapped;
    } else {
      hits = searchDocs(docs, query, {
        topK: topK * (this.ttlDays > 0 ? 2 : 1), category, mode, detail, cacheMode,
        cacheScope: this.root, trustedRevision: true,
        bm25K1,
        bm25B,
        recencyWeight,
        recencyWindowHours,
        recencyGapFill,
        recencyAt,
      });
    }
    // The BM25 path already applies disclosure inside retrieval.search(); the
    // FTS5 path bypasses it, so honor detail here as well. Direct store.search()
    // callers must not receive full bodies when they asked for a summary.
    if (mode === 'fts5') hits = applyDisclosure(hits, query, detail);
    // Importance and TTL are knowledge-layer concerns: the retrieval module
    // scores relevance, this layer knows what the document is worth and whether
    // it has outlived its lifetime. Expired documents stay readable (nothing is
    // hidden silently) but rank below fresh ones; `sweepExpired` is what moves
    // them to the archive, and only when asked to.
    const now = Date.now();
    const annotated = this._annotateHits(hits, { byId, usage, now, topK });
    this._searchCache.set(key, { at: Date.now(), epoch: this._epoch(), hits: annotated });
    if (this._searchCache.size > 16) {
      this._searchCache.delete(this._searchCache.keys().next().value);
    }
    return this._taggedHits(annotated.slice(), options);
  }

  /**
   * Async FTS5 read used by HTTP/MCP search handlers. Non-FTS modes keep the
   * synchronous retrieval path; FTS5 is the one read that runs inside SQLite on
   * the main thread and can wait on `busy_timeout`.
   *
   * @param {any} query
   * @param {any} [options]
   * @returns {Promise<any[]>}
   */
  async searchAsync(query, options = /** @type {any} */ ({})) {
    const mode = options.mode ?? RETRIEVAL_DEFAULTS.mode;
    if (mode !== 'fts5') return this._searchOnWorkerAsync(query, options);
    if (this.knowledgeBackend !== 'sqlite') {
      throw new Error('FTS5 检索需要 knowledgeBackend=sqlite，且当前 Node 的 SQLite 要编译了 FTS5。');
    }
    noteMemoryRead();
    this.init();
    const topK = options.topK ?? this.defaultTopK ?? RETRIEVAL_DEFAULTS.topK;
    const detail = options.detail === 'full' ? 'full' : 'summary';
    const category = options.category ?? null;
    const usage = this.knowledgeUsage();
    const docs = this.documents();
    const byId = new Map(/** @type {any[]} */ (docs).map((doc) => [doc.doc_id, doc]));
    const wanted = topK * (this.ttlDays > 0 ? 2 : 1);
    let fetchLimit = Math.max(wanted * 4, wanted + 20);
    /** @type {any[]} */
    let hits;
    try {
      for (;;) {
        const rows = await searchFtsAsync(this.root, query, { topK: fetchLimit, category });
        const mapped = this._ftsMapRows(rows, byId);
        if (mapped.length >= wanted || rows.length < fetchLimit || fetchLimit >= 2000) {
          hits = mapped;
          break;
        }
        fetchLimit = Math.min(fetchLimit * 4, 2000);
      }
    } catch (error) {
      const code = /** @type {any} */ (error)?.code;
      if (code === 'WORKER_TIMEOUT' || code === 'WORKER_BUSY') throw error;
      // Worker startup failure: keep the bounded synchronous read as fallback.
      return this.search(query, options);
    }
    hits = applyDisclosure(hits, query, detail);
    const now = Date.now();
    const annotated = this._annotateHits(hits, { byId, usage, now, topK });
    return this._taggedHits(annotated, options);
  }

  /**
   * BM25/vector search on the retrieval worker. The first query for one
   * generation sends the corpus; later queries only send the query/options.
   * Any worker failure falls back to the synchronous path unchanged.
   *
   * @param {any} query
   * @param {any} options
   * @returns {Promise<any[]>}
   */
  async _searchOnWorkerAsync(query, options) {
    noteMemoryRead();
    this.init();
    const topK = options.topK ?? this.defaultTopK ?? RETRIEVAL_DEFAULTS.topK;
    const mode = options.mode ?? RETRIEVAL_DEFAULTS.mode;
    const detail = options.detail === 'full' ? 'full' : 'summary';
    const category = options.category ?? null;
    const cacheMode = typeof options.cacheMode === 'string' && ['auto', 'library', 'document'].includes(options.cacheMode)
      ? options.cacheMode : 'auto';
    const usage = this.knowledgeUsage();
    /** @type {Record<string, string>} */
    const recencyAt = {};
    for (const [docId, entry] of Object.entries(usage)) {
      if (entry && typeof entry.first === 'string' && entry.first !== '') recencyAt[docId] = entry.first;
    }
    const docs = this.documents();
    const byId = new Map(/** @type {any[]} */ (docs).map((doc) => [doc.doc_id, doc]));
    const key = corpusWorkerKey(this.root, this._knowledgeGeneration, docs);
    const workerOptions = {
      topK: topK * (this.ttlDays > 0 ? 2 : 1),
      category,
      mode,
      detail,
      cacheMode,
      cacheScope: this.root,
      trustedRevision: true,
      bm25K1: options.bm25K1 ?? this.bm25K1,
      bm25B: options.bm25B ?? this.bm25B,
      recencyWeight: options.recencyWeight ?? this.recencyWeight,
      recencyWindowHours: options.recencyWindowHours ?? this.recencyWindowHours,
      recencyGapFill: options.recencyGapFill ?? this.recencyGapFill,
      recencyAt,
    };
    let hits;
    try {
      hits = await searchOnWorker(key, workerCorpusDocs(docs), query, workerOptions);
    } catch (error) {
      const code = /** @type {any} */ (error)?.code;
      if (code === 'WORKER_TIMEOUT' || code === 'WORKER_BUSY') throw error;
      return this.search(query, options);
    }
    const now = Date.now();
    const annotated = this._annotateHits(hits, { byId, usage, now, topK });
    return this._taggedHits(annotated, options);
  }

  /**
   * Score importance, expiry and the tie-break modifier on a hit list.
   *
   * The sync search, the FTS5 read and the worker read all post-process hits
   * the same way; a step missing in one path made the same document rank
   * differently depending on which path answered the query.
   *
   * @param {any[]} hits
   * @param {{byId: Map<string, any>, usage: any, now: number, topK: number}} input
   * @returns {any[]}
   */
  _annotateHits(hits, { byId, usage, now, topK }) {
    return hits.map((hit) => {
      const doc = byId.get(hit.doc_id) ?? hit;
      const scored = computeImportance(doc, { now, usage });
      const expired = isExpired(doc, now);
      return {
        ...hit,
        importance: scored.score,
        importance_factors: scored.factors,
        expires_at: typeof doc.expires_at === 'string' ? doc.expires_at : '',
        expired,
        // Ranking stays relevance-first; expiry only tips a near-tie.
        score: expired ? hit.score * 0.5 : hit.score,
      };
    }).sort((left, right) => right.score - left.score).slice(0, topK);
  }

  /**
   * Importance score of one stored document (0..1) plus its factors.
   *
   * Ranking uses it as a bounded modifier and the TTL derives from it, so the
   * panel and the sweep can show the same number the search used.
   * @param {any} doc
   */
  importanceOf(doc) {
    return computeImportance(doc, { now: Date.now(), usage: this.knowledgeUsage() });
  }

  /**
   * Knowledge documents whose TTL has passed.
   *
   * Eligibility is deliberately narrow: only `provenance: model` claims are
   * eligible. The user's own words (provenance `user`) and imported facts
   * (`authored`) never get a deadline, so a small `ttlDays` cannot quietly move
   * user knowledge out of the active library. Confirmed documents are excluded
   * too. Rows inside the grace window are returned with `within_grace: true`;
   * `sweepExpired` refuses to move those.
   *
   * @param {{graceDays?: number}} [options]
   */
  expiredKnowledge(options = /** @type {any} */ ({})) {
    const now = Date.now();
    const graceDays = Number.isFinite(options.graceDays)
      ? Math.max(0, Number(options.graceDays))
      : this.sweepGraceDays;
    const graceMs = graceDays * 86400000;
    const usage = this.knowledgeUsage();
    const rows = [];
    for (const doc of /** @type {any[]} */ (this.documents())) {
      if (String(doc.provenance ?? '') !== 'model' || doc.verified === true || doc.confirmed === true) continue;
      if (!isExpired(doc, now)) continue;
      rows.push({
        doc_id: doc.doc_id,
        category: doc.category,
        updated_at: doc.updated_at,
        expires_at: doc.expires_at,
        importance: computeImportance(doc, { now, usage }).score,
        within_grace: !isExpired(doc, now - graceMs),
        text: doc.text,
      });
    }
    return rows;
  }

  /**
   * Move expired documents into the archive, or restore them.
   *
   * A dry run (the default) lists what would move and how many are still inside
   * the grace window. `apply: true` moves only documents that have been expired
   * for at least `graceDays`, and refuses to move more than `max` files unless
   * `force: true` — one typo in `ttlDays` must not empty the knowledge base in
   * a single command. `restore: true` moves the archived files back.
   *
   * The body is preserved on disk in every path: an expired memory is archived,
   * never deleted, and the ledger records where each one went.
   *
   * @param {{apply?: boolean, force?: boolean, restore?: boolean, graceDays?: number, max?: number}} [options]
   */
  sweepExpired(options = /** @type {any} */ ({})) {
    if (options.restore === true) return this.restoreExpired();
    return this._withKnowledgeLock(() => {
      // Another process may have confirmed/edited a document while this store
      // was idle; its epoch bump lives in that process, so reload from disk
      // inside the lock before deciding what is expired.
      this._documentsCache = null;
      this._knowledgeStatsCache = null;
      const result = this._sweepExpiredLocked(options);
      if (options.apply === true && result.moved > 0) this._queueKnowledgeMutation('reset');
      return result;
    });
  }

  /** @param {any} options */
  _sweepExpiredLocked(options = /** @type {any} */ ({})) {
    const all = this.expiredKnowledge({ graceDays: options.graceDays });
    const due = all.filter((row) => !row.within_grace);
    const withinGrace = all.length - due.length;
    if (options.apply !== true) {
      return { ok: true, dryRun: true, moved: 0, due, grace: withinGrace };
    }
    const cap = Number.isInteger(options.max) && (options.max ?? 0) > 0 ? options.max : this.sweepMax;
    if (due.length > cap && options.force !== true) {
      return {
        ok: false,
        refused: 'batch',
        moved: 0,
        due,
        grace: withinGrace,
        cap,
        message: `本次要归档 ${due.length} 篇，超过上限 ${cap}；确认无误后传 force=true。`,
      };
    }
    const archiveDir = path.join(this.archiveDir, 'knowledge-expired');
    ensureDir(archiveDir);
    const ledgerFile = path.join(this.knowledgeDir, '_expired.json');
    const ledger = readJson(ledgerFile);
    const rows = Array.isArray(ledger?.rows) ? ledger.rows : [];
    const moved = [];
    for (const row of due) {
      const file = this.knowledgeFilePath(row.doc_id);
      if (!fs.existsSync(file)) continue;
      // The read path already applies safeStem. The write path must use the
      // same stem: a doc_id is data, not a path segment, and may contain `..`
      // or separators after a manual edit / git sync. A document can expire
      // again after a restore: never reuse the first archive path, or the
      // second body would replace the only copy of the first.
      const stem = safeStem(row.doc_id, 'doc');
      let target = path.join(archiveDir, `${stem}.json`);
      if (fs.existsSync(target)) {
        target = path.join(archiveDir, `${stem}.${Date.now()}-${randomUUID().slice(0, 8)}.json`);
      }
      // A different volume cannot be renamed across; copy + unlink keeps the
      // body, and a failed copy aborts this row instead of losing it.
      if (!moveFilePreserving(file, target)) continue;
      const sqlite = this.knowledgeStore();
      this._mirrorWrite(() => { if (sqlite) sqlite.remove?.(row.doc_id); });
      rows.push({ doc_id: row.doc_id, archived_at: nowIso(), expires_at: row.expires_at ?? '', importance: row.importance, file: path.relative(this.root, target) });
      moved.push(row);
    }
    if (moved.length > 0) {
      writeJson(ledgerFile, { version: 1, updated_at: nowIso(), rows: rows.slice(-500) });
      this._bumpEpoch();
      this._knowledgeStatsCache = null;
    }
    return { ok: true, dryRun: false, moved: moved.length, due: moved, skipped: due.length - moved.length, grace: withinGrace };
  }

  /**
   * Move archived expired knowledge back into the active knowledge directory.
   *
   * `sweep` is reversible by design: a mistaken `ttlDays` should be a restore
   * command, not a lost corpus. Existing active files are never overwritten.
   */
  restoreExpired() {
    return this._withKnowledgeLock(() => {
      this._documentsCache = null;
      this._knowledgeStatsCache = null;
      const result = this._restoreExpiredLocked();
      if (result.restored > 0) this._queueKnowledgeMutation('reset');
      return result;
    });
  }

  /** @returns {any} */
  _restoreExpiredLocked() {
    const archiveDir = path.join(this.archiveDir, 'knowledge-expired');
    if (!fs.existsSync(archiveDir)) return { ok: true, dryRun: false, restored: 0, doc_ids: [] };
    const sqlite = this.knowledgeStore();
    /** @type {string[]} */
    const restored = [];
    for (const file of listJsonFiles(archiveDir)) {
      const data = readJson(file);
      if (!data || typeof data.doc_id !== 'string') continue;
      const target = this.knowledgeFilePath(data.doc_id);
      if (fs.existsSync(target)) continue;
      if (!moveFilePreserving(file, target)) continue;
      // Both the SQL row and the FTS tokens are derived from JSON, so a
      // restore is not complete until the mirror sees the document again.
      // A mirror failure must not lose the restored JSON; the next store open
      // reconciles it from the canonical file.
      try {
    this._mirrorWrite(() => { if (sqlite) sqlite.upsert(this.normalizeStoredDoc(data)); });
      } catch {
        // Derived view only; keep the JSON restore successful.
      }
      restored.push(data.doc_id);
    }
    if (restored.length > 0) {
      const ledgerFile = path.join(this.knowledgeDir, '_expired.json');
      const ledger = readJson(ledgerFile);
      const rows = Array.isArray(ledger?.rows) ? ledger.rows : [];
      writeJson(ledgerFile, {
        version: 1,
        updated_at: nowIso(),
        rows: rows.filter((/** @type {any} */ row) => !restored.includes(row?.doc_id)),
      });
      this._bumpEpoch();
      this._knowledgeStatsCache = null;
    }
    return { ok: true, dryRun: false, restored: restored.length, doc_ids: restored };
  }

  /**
   * Tag the text fields of search hits at the store boundary.
   *
   * With `tagText`, hit.title/hit.text become memory tags: template
   * interpolation throws, so a formatter that forgets taggedText() fails at
   * that line instead of emitting store text as if it were its own. The panel
   * calls search() without the flag and keeps plain JSON.
   * @param {any[]} hits
   * @param {any} options
   */
  _taggedHits(hits, options) {
    if (options?.tagText !== true) return hits;
    return hits.map((hit) => ({
      ...hit,
      ...(typeof hit.title === 'string'
        ? { title: tagMemory('knowledge/search/title', hit.title) } : {}),
      ...(typeof hit.text === 'string'
        ? { text: tagMemory('knowledge/search/text', hit.text) } : {}),
    }));
  }

  /**
   * Resolve an exact doc id or a unique prefix to the stored record.
   *
   * Every write-by-id action (verify/edit/unverify/forget) started with the
   * same sixteen lines. Keeping it in one place means a new ambiguity rule or
   * message cannot drift between them.
   *
   * @param {any} idOrPrefix
   * @returns {{ok: true, docId: string, file: string, current: any}
   *   | {ok: false, reason: 'empty'|'not-found'|'ambiguous', value: string, count?: number}}
   */
  _locateKnowledgeDoc(idOrPrefix) {
    const value = String(idOrPrefix ?? '').trim();
    if (value === '') return { ok: false, reason: 'empty', value };
    let docId = value;
    let file = this.knowledgeFilePath(value);
    if (!fs.existsSync(file)) {
      const matches = /** @type {any[]} */ (this.documents()).filter((doc) => doc.doc_id.startsWith(value));
      if (matches.length === 0) return { ok: false, reason: 'not-found', value };
      if (matches.length > 1) return { ok: false, reason: 'ambiguous', value, count: matches.length };
      docId = matches[0].doc_id;
      file = this.knowledgeFilePath(docId);
    }
    const current = this._readJsonCached(file);
    if (!current || typeof current.doc_id !== 'string') return { ok: false, reason: 'not-found', value };
    return { ok: true, docId, file, current };
  }

  /**
   * Persist one mutated knowledge document and keep every derived view in step.
   *
   * verify/edit/unverify shared the identical nine-line tail (queue the index
   * mutation, bump the epoch, refresh the documents cache, drop three caches,
   * mirror into SQLite). A mutation that forgets one of those steps used to be
   * a silent stale-read bug.
   *
   * @param {string} file
   * @param {any} doc
   */
  _persistKnowledgeDoc(file, doc) {
    writeJson(file, doc);
    this._queueKnowledgeMutation('upsert', file, doc);
    this._bumpEpoch();
    this._rememberInDocumentsCache(doc);
    this._knowledgeStatsCache = null;
    this._pendingKnowledgeCache = null;
    this._pendingPromotionsCache = null;
    const sqlite = this.knowledgeStore();
    this._mirrorWrite(() => { if (sqlite) sqlite.upsert(this.normalizeStoredDoc(doc)); });
  }

  /**
   * Confirm an existing knowledge document without changing its text.
   *
   * This is the missing lifecycle step for model-authored claims: the user can
   * say "yes, this is right" and clear the unverified badge while keeping the
   * same doc_id and evidence chain.
   *
   * @param {string} idOrPrefix
   * @returns {{verified: boolean, doc_id?: string, already?: boolean, reason?: string}}
   */
  verifyKnowledge(idOrPrefix) {
    return this._withKnowledgeLock(() => this._verifyKnowledgeLocked(idOrPrefix));
  }

  /** Async wait variant used by HTTP/MCP write handlers. @param {any} idOrPrefix */
  async verifyKnowledgeAsync(idOrPrefix) {
    return this._withKnowledgeLockMirroredAsync(() => this._verifyKnowledgeLocked(idOrPrefix));
  }

  /** @param {any} idOrPrefix */
  _verifyKnowledgeLocked(idOrPrefix) {
    const located = this._locateKnowledgeDoc(idOrPrefix);
    if (!located.ok) {
      const reason = located.reason === 'empty' ? '需要 doc_id'
        : located.reason === 'ambiguous'
          ? `${located.value} 命中 ${located.count} 篇，请给出更完整的 id`
          : `未找到知识：${located.value}`;
      return { verified: false, reason };
    }
    const { docId, file, current } = located;
    if (current.verified === true && normalizeSource(current.source) !== 'unknown') {
      return { verified: true, doc_id: docId, already: true };
    }
    const now = nowIso();
    const updated = {
      ...current,
      // A user confirmation is a traceable source of its own. Leaving
      // `source: unknown` while writing verified:true made every later read
      // normalize the flag back to false; the panel then looked like a no-op.
      source: 'user-confirmed',
      provenance: 'user',
      confirmed: true,
      verified: true,
      updated_at: now,
      evidence: [
        ...(Array.isArray(current.evidence) ? current.evidence : []),
        { kind: 'user-confirm', ref: `source:${current.source ?? 'unknown'}`, at: now },
      ].slice(-20),
    };
    // A confirmed fact never rots: drop the derived deadline so a later TTL
    // sweep cannot archive what the user just vouched for.
    delete updated.expires_at;
    this._persistKnowledgeDoc(file, updated);
    return { verified: true, doc_id: docId, already: false };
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
   * Undo a user confirmation: remove the confirmation evidence and restore the
   * source captured in its ref. Only documents with a real `user-confirm`
   * evidence row are eligible, so authored/verified facts cannot be demoted by
   * accident.
   * @param {any} idOrPrefix
   */
  /**
   * User correction: replace the sentence of one knowledge document, then mark
   * it as a user-confirmed fact. This is the "wrong but useful" path — the
   * model's inference is kept as the base, the user fixes the wording, and the
   * result becomes verified. The doc_id is preserved so links, pending updates
   * and usage weights keep pointing at the same document.
   *
   * @param {any} idOrPrefix
   * @param {{text?: string, category?: string}} [input]
   */
  editKnowledge(idOrPrefix, input = {}) {
    return this._withKnowledgeLock(() => this._editKnowledgeLocked(idOrPrefix, input));
  }

  /** Async wait variant used by HTTP/MCP write handlers. @param {any} idOrPrefix @param {any} [input] */
  async editKnowledgeAsync(idOrPrefix, input = {}) {
    return this._withKnowledgeLockMirroredAsync(() => this._editKnowledgeLocked(idOrPrefix, input));
  }

  /** @param {any} idOrPrefix @param {{text?: string, category?: string}} input */
  _editKnowledgeLocked(idOrPrefix, input = {}) {
    const value = String(idOrPrefix ?? '').trim();
    const text = String(input?.text ?? '').trim();
    if (value === '') return { verified: false, edited: false, reason: '需要 doc_id' };
    if (text === '') return { verified: false, edited: false, reason: 'text 不能为空' };
    const located = this._locateKnowledgeDoc(idOrPrefix);
    if (!located.ok) {
      const reason = located.reason === 'ambiguous'
        ? `${located.value} 命中 ${located.count} 篇，请给出更完整的 id`
        : `未找到知识：${located.value}`;
      return { verified: false, edited: false, reason };
    }
    const { docId, file, current } = located;
    const requestedCategory = typeof input?.category === 'string' ? input.category.trim() : '';
    if (requestedCategory !== '' && !CATEGORIES.includes(requestedCategory)) {
      return { verified: false, edited: false, reason: `未知分类：${requestedCategory}` };
    }
    const now = nowIso();
    const evidence = Array.isArray(current.evidence) ? current.evidence : [];
    const updated = {
      ...current,
      text: clipKnowledgeText(this.redactText(text), this.maxContentChars),
      category: requestedCategory !== '' ? requestedCategory : current.category,
      // A user correction is a confirmation: the corrected sentence is what the
      // user vouches for, no second click needed.
      source: 'user-confirmed',
      provenance: 'user',
      confirmed: true,
      verified: true,
      updated_at: now,
      evidence: [
        ...evidence,
        { kind: 'user-confirm', ref: `source:${current.source ?? 'unknown'}`, at: now },
        { kind: 'user-edit', ref: 'panel', at: now },
      ].slice(-20),
    };
    // A confirmed fact never rots: same rule as verifyKnowledge.
    delete updated.expires_at;
    this._persistKnowledgeDoc(file, updated);
    return { verified: true, edited: true, doc_id: docId, text: updated.text, category: updated.category };
  }

  /** @param {any} idOrPrefix */
  unverifyKnowledge(idOrPrefix) {
    return this._withKnowledgeLock(() => this._unverifyKnowledgeLocked(idOrPrefix));
  }

  /** Async wait variant used by HTTP/MCP write handlers. @param {any} idOrPrefix */
  async unverifyKnowledgeAsync(idOrPrefix) {
    return this._withKnowledgeLockMirroredAsync(() => this._unverifyKnowledgeLocked(idOrPrefix));
  }

  /** @param {any} idOrPrefix */
  _unverifyKnowledgeLocked(idOrPrefix) {
    const located = this._locateKnowledgeDoc(idOrPrefix);
    if (!located.ok) {
      if (located.reason === 'empty') return { verified: true, reason: '需要 doc_id' };
      return { verified: true, reason: `未找到唯一知识：${located.value}` };
    }
    const { docId, file, current } = located;
    const evidence = Array.isArray(current.evidence) ? current.evidence : [];
    const confirmations = /** @type {any[]} */ (evidence).filter((item) => item && item.kind === 'user-confirm');
    if (confirmations.length === 0) {
      return { verified: true, reason: '这条不是通过面板确认写入的，不能撤销' };
    }
    const firstRef = String(confirmations[0]?.ref ?? '');
    const restoredSource = firstRef.startsWith('source:') ? firstRef.slice('source:'.length) : 'unknown';
    const now = nowIso();
    const updated = {
      ...current,
      source: restoredSource || 'unknown',
      provenance: 'model',
      confirmed: false,
      verified: false,
      updated_at: now,
      evidence: /** @type {any[]} */ (evidence).filter((item) => !(item && item.kind === 'user-confirm')).slice(-20),
    };
    this._persistKnowledgeDoc(file, updated);
    return { verified: false, doc_id: docId, undone: true };
  }

  /**
   * Delete one knowledge document by id (or id prefix).
   *
   * A wrong fact is worse than a missing one, so the corpus needs a way out;
   * the deletion is reported instead of silently succeeding.
   *
   * @param {string} idOrPrefix
   * @returns {{deleted: boolean, doc_id?: string, reason?: string}}
   */
  forgetKnowledge(idOrPrefix) {
    return this._withKnowledgeLock(() => this._forgetKnowledgeLocked(idOrPrefix));
  }

  /** Async wait variant used by HTTP/MCP write handlers. @param {any} idOrPrefix */
  async forgetKnowledgeAsync(idOrPrefix) {
    return this._withKnowledgeLockMirroredAsync(() => this._forgetKnowledgeLocked(idOrPrefix), { remove: true });
  }

  /** @param {any} idOrPrefix */
  _forgetKnowledgeLocked(idOrPrefix) {
    const value = String(idOrPrefix ?? '').trim();
    if (value === '') return { deleted: false, reason: '需要 doc_id' };
    const remove = (/** @type {any} */ docId) => {
      const file = this.knowledgeFilePath(docId);
      if (fs.existsSync(file)) fs.rmSync(file);
      this._queueKnowledgeMutation('remove', file, null, docId);
      this._fileCache.delete(file);
      this._bumpEpoch();
      this._removeFromDocumentsCache(docId);
      this._knowledgeStatsCache = null;
      this._pendingKnowledgeCache = null;
      this._pendingPromotionsCache = null;
      const sqlite = this.knowledgeStore();
    this._mirrorWrite(() => { if (sqlite) sqlite.remove(docId); });
      // Drop its recency entry too, so a forgotten document cannot rank.
      this._removeKnowledgeUsage(docId);
      // Forget the mining ledger entry too, so a corrected extraction can
      // re-mine the same layer item instead of being blocked forever. The
      // merge happens under the ledger lock, not under the knowledge lock.
      this._removePromotedForDoc(docId);
      // An edge to a removed document would be a dangling path. Prune it in
      // the same lock that deleted the document; the final store class owns
      // this optional hook.
      const prune = /** @type {any} */ (this)._pruneGraphNodeLocked;
      if (typeof prune === 'function') prune.call(this, `doc:${docId}`);
      this._bumpEpoch();
      this._promotedLedgerCache = null;
    };
    // Deletion only needs the path, not a readable record: a corrupt file is
    // exactly when the user needs the way out, so do not route this through
    // _locateKnowledgeDoc (which validates the record).
    const direct = this.knowledgeFilePath(value);
    if (fs.existsSync(direct)) {
      remove(value);
      return { deleted: true, doc_id: value };
    }
    const matches = /** @type {any[]} */ (this.documents()).filter((doc) => doc.doc_id.startsWith(value));
    if (matches.length === 0) return { deleted: false, reason: `未找到知识：${value}` };
    if (matches.length > 1) {
      return { deleted: false, reason: `${value} 命中 ${matches.length} 篇，请给出更完整的 id` };
    }
    remove(matches[0].doc_id);
    return { deleted: true, doc_id: matches[0].doc_id };
  }

  /** `{documents, categories, sources}` for the knowledge layer. */
  knowledgeStats() {
    if (this._cacheFresh(this._knowledgeStatsCache)) {
      return {
        ...this._knowledgeStatsCache.value,
        categories: { ...this._knowledgeStatsCache.value.categories },
        sources: { ...this._knowledgeStatsCache.value.sources },
      };
    }
    const docs = this.documents();
    /** @type {Record<string, number>} */
    const categories = {};
    /** @type {Record<string, number>} */
    const sources = {};
    for (const doc of docs) {
      categories[doc.category] = (categories[doc.category] ?? 0) + 1;
      sources[doc.source] = (sources[doc.source] ?? 0) + 1;
    }
    const value = { documents: docs.length, categories, sources, pendingUpdates: this.pendingPromotions().length };
    this._knowledgeStatsCache = { at: Date.now(), epoch: this._epoch(), value };
    return value;
  }

  /** Ledger of layer items already mined into knowledge. */
  promotedLedger() {
    if (this._cacheFresh(this._promotedLedgerCache)) {
      return { ...this._promotedLedgerCache.value, refs: { ...this._promotedLedgerCache.value.refs } };
    }
    const data = this._readJsonCached(this.promotedLedgerFile);
    // A ledger written by an older extractor is stale: re-evaluate the corpus
    // with the current rules instead of trusting the previous pass.
    if (!data || data.version !== EXTRACTION_VERSION) {
      const empty = { updated_at: '', refs: {} };
      this._promotedLedgerCache = { at: Date.now(), epoch: this._epoch(), value: empty };
      return { ...empty, refs: {} };
    }
    const refs = typeof data.refs === 'object' && data.refs !== null ? data.refs : {};
    const value = { updated_at: typeof data.updated_at === 'string' ? data.updated_at : '', refs };
    this._promotedLedgerCache = { at: Date.now(), epoch: this._epoch(), value };
    return { ...value, refs: { ...refs } };
  }

  /**
   * Remove every mined ref owned by one document, merging against the on-disk
   * ledger so a concurrent promote cannot lose its newly marked refs.
   * @param {string} docId
   */
  _removePromotedForDoc(docId) {
    withFileLockSync(this.promotedLedgerFile, () => {
      const data = readJson(this.promotedLedgerFile);
      const refs = data && data.version === EXTRACTION_VERSION && data.refs && typeof data.refs === 'object'
        ? { ...data.refs }
        : {};
      const parentRefs = new Set();
      let touched = false;
      for (const [ref, entry] of Object.entries(refs)) {
        if (!entry || entry.doc_id !== docId) continue;
        const cut = ref.lastIndexOf('#');
        if (cut > 0) parentRefs.add(ref.slice(0, cut));
        delete refs[ref];
        touched = true;
      }
      for (const parent of parentRefs) {
        if (Object.hasOwn(refs, parent)) {
          delete refs[parent];
          touched = true;
        }
      }
      if (!touched) return;
      writeJson(this.promotedLedgerFile, {
        version: EXTRACTION_VERSION,
        schema_version: SCHEMA_VERSION,
        updated_at: nowIso(),
        refs,
      }, { durable: false });
      this._bumpEpoch();
      this._promotedLedgerCache = null;
    });
  }

  /** Record mined refs so `promote` never re-derives the same fact twice. @param {any[]} entries */
  markPromoted(entries) {
    if (!Array.isArray(entries) || entries.length === 0) return;
    const now = nowIso();
    withFileLockSync(this.promotedLedgerFile, () => {
      // Merge against what is on disk now, not the cached copy: two sessions
      // mining at once would otherwise overwrite each other's refs.
      const data = readJson(this.promotedLedgerFile);
      const refs = data && data.version === EXTRACTION_VERSION && data.refs && typeof data.refs === 'object'
        ? { ...data.refs }
        : {};
      for (const entry of entries) {
        if (!entry || typeof entry.ref !== 'string' || entry.ref === '') continue;
        refs[entry.ref] = { at: now, doc_id: String(entry.doc_id ?? '') };
      }
      // Do not evict old refs: dropping one makes its source item look fresh and
      // promote re-mines the whole lifetime again. Refs are small; correctness and
      // bounded work matter more than a few hundred KB of ledger.
      writeJson(this.promotedLedgerFile, {
        version: EXTRACTION_VERSION,
        schema_version: SCHEMA_VERSION,
        updated_at: now,
        refs,
      }, { durable: false });
      this._bumpEpoch();
      this._promotedLedgerCache = {
        at: Date.now(),
        epoch: this._epoch(),
        value: { updated_at: now, refs: { ...refs } },
      };
    });
    this._pendingKnowledgeCache = null;
  }

  /**
   * Rough count of layer items not yet mined. Used for the "待提炼" line: it is
   * an upper bound (one item can yield no candidate at all), not a promise.
   */
  pendingKnowledge() {
    if (this._cacheFresh(this._pendingKnowledgeCache)) return this._pendingKnowledgeCache.value;
    const ledger = this.promotedLedger();
    const mined = Object.keys(ledger.refs).length;
    // staging and archive are the same evidence (archive is derived), so count
    // each record once: raw rows first, then only archive rows with no raw copy
    // (those appear after the hourly staging file is pruned).
    const staged = this.stagingRecords();
    /** @type {Set<string>} */
    const stagedIds = new Set(staged.map((/** @type {any} */ row) => String(row.dedup_id ?? '')).filter(Boolean));
    let total = staged.length;
    const counted = new Set(stagedIds);
    for (const category of CATEGORIES) {
      const file = this.categoryFile(category);
      if (!fs.existsSync(file)) continue;
      for (const row of /** @type {any[]} */ (this._readJsonlCached(file))) {
        if (!row || row.type === START_MARKER) continue;
        const id = row.dedup_id ? String(row.dedup_id) : '';
        if (id !== '' && counted.has(id)) continue;
        if (id !== '') counted.add(id);
        total += 1;
      }
    }
    for (const row of this.listContexts()) total += Number(row.turn_count ?? 0);
    // The activity log is instrumentation and is never mined, so it is not
    // "pending knowledge" either.
    total += this.decisionStats().byOrigin?.review ?? 0;
    const value = Math.max(0, total - mined);
    this._pendingKnowledgeCache = { at: Date.now(), epoch: this._epoch(), value };
    return value;
  }

  /**
   * Legacy review queue: proposals written by older versions that a mining run
   * wanted to apply to an existing document.
   *
   * New runs no longer enqueue anything: a conflict or value change is reported
   * in the tool result, and the user's "use the new value" is applied with
   * `remember(..., { confirm: true })` plus the target `doc_id`. These readers
   * stay so already-queued items can still be reviewed or ignored.
   *
   * They live under pending/, not knowledge/, because an unconfirmed proposal is
   * not a fact: it must never appear in search or in `documents()`.
   */
  pendingPromotions() {
    if (this._cacheFresh(this._pendingPromotionsCache)) return this._pendingPromotionsCache.items.slice();
    const data = this._readJsonCached(this.knowledgePendingFile);
    const items = Array.isArray(data?.items)
      ? /** @type {any[]} */ (data.items).filter((item) => item && typeof item.pending_id === 'string')
      : [];
    this._pendingPromotionsCache = { at: Date.now(), epoch: this._epoch(), items };
    return items.slice();
  }

  /** Legacy only: record one queued proposal (older mining runs called this). @param {any} item */
  recordPendingPromotion(item) {
    this.init();
    const target = typeof item?.update_of === 'string' ? item.update_of : '';
    const text = typeof item?.text === 'string' ? item.text : '';
    if (target === '' || text === '') return null;
    const pendingId = `pending_${hash40(`${target}\n${text}`).slice(0, 12)}`;
    const now = nowIso();
    /** @type {any} */ let next;
    withFileLockSync(this.knowledgePendingFile, () => {
      // The queue is written by mining, confirmation and the panel; read it
      // inside the lock so a concurrent writer's item is not dropped.
      const data = readJson(this.knowledgePendingFile);
      const items = /** @type {any[]} */ (data && Array.isArray(data.items) ? data.items : []);
      const existing = items.find((row) => row.pending_id === pendingId);
      next = {
        pending_id: pendingId,
        kind: 'update',
        update_of: target,
        text,
        category: typeof item.category === 'string' ? item.category : '',
        source: typeof item.source === 'string' ? item.source : '',
        source_ref: typeof item.source_ref === 'string' ? item.source_ref : '',
        provenance: typeof item.provenance === 'string' ? item.provenance : 'model',
        verified: item.verified === true,
        reason: typeof item.reason === 'string' ? item.reason : 'update',
        conflicts: Array.isArray(item.conflicts) ? item.conflicts.slice(0, 3) : [],
        first_seen_at: existing?.first_seen_at ?? now,
        last_seen_at: now,
        seen_count: Number.isInteger(existing?.seen_count) ? existing.seen_count + 1 : 1,
      };
      const rest = items.filter((row) => row.pending_id !== pendingId);
      rest.unshift(next);
      writeJson(this.knowledgePendingFile, {
        version: 1,
        updated_at: now,
        items: rest.slice(0, 30),
      }, { durable: false });
    });
    this._bumpEpoch();
    this._pendingPromotionsCache = null;
    this._knowledgeStatsCache = null;
    return next;
  }

  /**
   * Queue a blocked create/update proposal for the panel's unified pending
   * list. This is deliberately separate from `knowledge/conflicts.jsonl`
   * (audit only): a later user decision must still find the proposal after
   * the turn that produced it has ended.
   * @param {any} item
   */
  queueKnowledgeProposal(item) {
    const target = typeof item?.update_of === 'string' && item.update_of !== ''
      ? item.update_of
      : (Array.isArray(item?.conflicts)
        ? item.conflicts.find((/** @type {any} */ row) => row && typeof row.doc_id === 'string')?.doc_id ?? ''
        : '');
    if (target === '' || typeof item?.text !== 'string' || item.text.trim() === '') return null;
    return this.recordPendingPromotion({ ...item, update_of: target });
  }

  /**
   * Queue a newly mined fact for human review instead of writing it into the
   * knowledge base immediately. The item uses the same pending file as legacy
   * update proposals, but `kind: 'candidate'` tells the panel that accepting
   * means "create a new verified fact", not "overwrite update_of".
   *
   * @param {any} item
   */
  queueKnowledgeCandidate(item) {
    this.init();
    const text = typeof item?.text === 'string' ? item.text.trim() : '';
    const sourceRef = typeof item?.source_ref === 'string' ? item.source_ref : '';
    if (text === '' || sourceRef === '') return null;
    const pendingId = `cand_${hash40(`${sourceRef}\n${text}`).slice(0, 12)}`;
    const now = nowIso();
    /** @type {any} */ let next;
    withFileLockSync(this.knowledgePendingFile, () => {
      const data = readJson(this.knowledgePendingFile);
      const items = /** @type {any[]} */ (data && Array.isArray(data.items) ? data.items : []);
      const existing = items.find((row) => row.pending_id === pendingId);
      next = {
        pending_id: pendingId,
        kind: 'candidate',
        update_of: '',
        text,
        category: typeof item.category === 'string' ? item.category : '',
        source: typeof item.source === 'string' ? item.source : '',
        source_ref: sourceRef,
        tags: Array.isArray(item.tags) ? item.tags.slice(0, 8) : [],
        url: typeof item.url === 'string' ? item.url : '',
        confidence: Number.isFinite(Number(item.confidence)) ? Number(item.confidence) : 0.8,
        provenance: typeof item.provenance === 'string' ? item.provenance : 'model',
        verified: item.verified === true,
        reason: 'candidate',
        conflicts: [],
        first_seen_at: existing?.first_seen_at ?? now,
        last_seen_at: now,
        seen_count: Number.isInteger(existing?.seen_count) ? existing.seen_count + 1 : 1,
      };
      const rest = items.filter((row) => row.pending_id !== pendingId);
      rest.unshift(next);
      writeJson(this.knowledgePendingFile, {
        version: 1,
        updated_at: now,
        items: rest.slice(0, 50),
      }, { durable: false });
    });
    this._bumpEpoch();
    this._pendingPromotionsCache = null;
    this._knowledgeStatsCache = null;
    return next;
  }

  /** Remove one pending item (candidate or legacy update) by id. @param {any} pendingId */
  _removePendingPromotionLocked(pendingId) {
    const data = readJson(this.knowledgePendingFile);
    const items = /** @type {any[]} */ (data && Array.isArray(data.items) ? data.items : []);
    const kept = items.filter((row) => row.pending_id !== pendingId);
    const removed = items.length - kept.length;
    if (removed > 0) {
      writeJson(this.knowledgePendingFile, {
        version: 1,
        updated_at: nowIso(),
        items: kept,
      }, { durable: false });
    }
    return removed;
  }

  /** @param {any} pendingId */
  removePendingPromotionById(pendingId) {
    const removed = withFileLockSync(this.knowledgePendingFile, () => (
      this._removePendingPromotionLocked(pendingId)
    ));
    this._notePendingRemoval(removed);
    return removed;
  }

  /** Async twin for the panel route. @param {any} pendingId */
  async removePendingPromotionByIdAsync(pendingId) {
    const removed = await withFileLock(this.knowledgePendingFile, () => (
      this._removePendingPromotionLocked(pendingId)
    ));
    this._notePendingRemoval(removed);
    return removed;
  }

  /**
   * Remove one pending promotion under the pending-file lock.
   *
   * The sync and async entry points share this body: the HTTP path must not
   * block the event loop waiting for the cross-process lock, while the sync
   * path keeps tools and tests working unchanged.
   *
   * @param {any} target
   * @param {any} text
   * @returns {number}
   */
  _clearPendingPromotionLocked(target, text) {
    const data = readJson(this.knowledgePendingFile);
    const items = /** @type {any[]} */ (data && Array.isArray(data.items) ? data.items : []);
    const kept = items.filter((row) => !(row.update_of === target && row.text === text));
    const removed = items.length - kept.length;
    if (removed > 0) {
      writeJson(this.knowledgePendingFile, {
        version: 1,
        updated_at: nowIso(),
        items: kept,
      }, { durable: false });
    }
    return removed;
  }

  /** Drop a proposal once the user confirms (or deletes) the target fact. @param {any} target @param {any} text */
  clearPendingPromotionFor(target, text) {
    const removed = withFileLockSync(this.knowledgePendingFile, () => (
      this._clearPendingPromotionLocked(target, text)
    ));
    this._notePendingRemoval(removed);
    return removed;
  }

  /** Async twin for the panel API; waiting for the lock must not park the loop. @param {any} target @param {any} text */
  async clearPendingPromotionForAsync(target, text) {
    const removed = await withFileLock(this.knowledgePendingFile, () => (
      this._clearPendingPromotionLocked(target, text)
    ));
    this._notePendingRemoval(removed);
    return removed;
  }

  /** @param {number} removed */
  _notePendingRemoval(removed) {
    if (!(removed > 0)) return;
    this._bumpEpoch();
    this._pendingPromotionsCache = null;
    this._knowledgeStatsCache = null;
  }

  /**
   * Recent conflict reports, newest first, each with a computed `resolved` flag.
   *
   * This is an audit trail, not a queue: a report is never applied and never
   * appears in `documents()` or search. `resolved` means a later
   * `remember(..., { confirm: true })` wrote the same target document.
   */
  conflictLog(limit = 20) {
    const max = Number.isInteger(limit) && limit > 0 ? limit : 20;
    if (this._cacheFresh(this._conflictsCache)) {
      const cached = this._conflictsCache.value;
      return { ...cached, items: cached.items.slice(0, max) };
    }
    const lines = readJsonl(this.conflictsFile);
    const resolvedIds = new Set();
    for (const line of lines) {
      if (line?.type === 'resolved' && typeof line.conflict_id === 'string') {
        resolvedIds.add(line.conflict_id);
      }
    }
    const items = [];
    for (const line of lines) {
      if (line?.type !== 'conflict') continue;
      items.push({
        conflict_id: typeof line.conflict_id === 'string' ? line.conflict_id : '',
        at: typeof line.at === 'string' ? line.at : '',
        kind: typeof line.kind === 'string' ? line.kind : 'conflict',
        doc_id: typeof line.doc_id === 'string' ? line.doc_id : '',
        text: typeof line.text === 'string' ? line.text : '',
        category: typeof line.category === 'string' ? line.category : '',
        conflicts: Array.isArray(line.conflicts) ? line.conflicts.slice(0, 3) : [],
        resolved: typeof line.conflict_id === 'string' && resolvedIds.has(line.conflict_id),
      });
    }
    items.reverse();
    const value = {
      items,
      open: items.filter((row) => !row.resolved).length,
      total: items.length,
    };
    this._conflictsCache = { at: Date.now(), epoch: this._epoch(), value };
    return { ...value, items: items.slice(0, max) };
  }

  /**
   * Record one blocked write in `knowledge/conflicts.jsonl` and return the
   * result unchanged. Logging is best effort: the gate must still work when the
   * audit file cannot be written.
   * @param {any} result
   */
  reportConflict(result) {
    if (!result || result.needs_confirm !== true) return result;
    const conflicts = /** @type {any[]} */ (Array.isArray(result.conflicts) ? result.conflicts.slice(0, 3) : []);
    const target = conflicts.find((row) => row && typeof row === 'object'
      && typeof row.doc_id === 'string');
    const text = typeof result.pending?.text === 'string' ? result.pending.text : '';
    const docId = typeof target?.doc_id === 'string' ? target.doc_id : '';
    const at = nowIso();
    const record = {
      type: 'conflict',
      conflict_id: `conf_${hash40(`${docId}\n${text}\n${at}`).slice(0, 12)}`,
      at,
      kind: typeof result.kind === 'string' ? result.kind : 'conflict',
      doc_id: docId,
      text,
      category: typeof result.pending?.category === 'string' ? result.pending.category : '',
      // Only what a user needs to judge: the old fact and the detected delta.
      conflicts: conflicts.map((row) => ({
        doc_id: row.doc_id,
        text: row.text,
        category: row.category,
        similarity: row.similarity,
        update: row.update === true,
        change: row.change ?? null,
      })),
    };
    try {
      appendJsonLine(this.conflictsFile, record, { baseDir: this.root });
    } catch {
      return result;
    }
    // Keep the blocked write in the same review queue as auto-mined proposals.
    // conflicts.jsonl remains the audit trail; the queue lets the user resolve
    // it later without the model having to remember the turn.
    const pending = result.pending && typeof result.pending === 'object' ? result.pending : {};
    this.queueKnowledgeProposal({
      ...pending,
      update_of: pending.update_of ?? target?.doc_id ?? '',
      reason: typeof result.kind === 'string' ? result.kind : 'conflict',
      conflicts,
    });
    this._bumpEpoch();
    this._conflictsCache = null;
    return result;
  }

  /** Mark earlier reports for this document resolved after a confirmed write. @param {any} docId */
  _settleConflicts(docId) {
    if (typeof docId !== 'string' || docId === '') return;
    const open = /** @type {any[]} */ (this.conflictLog(200).items)
      .filter((row) => row.doc_id === docId && !row.resolved);
    if (open.length === 0) return;
    const at = nowIso();
    let wrote = false;
    for (const row of open.slice(0, 20)) {
      try {
        appendJsonLine(this.conflictsFile, {
          type: 'resolved',
          conflict_id: row.conflict_id,
          at,
          doc_id: docId,
        }, { baseDir: this.root });
        wrote = true;
      } catch { /* audit only */ }
    }
    if (wrote) {
      this._bumpEpoch();
      this._conflictsCache = null;
    }
  }

  /**
   * Mine the three layers for knowledge and write it.
   *
   * Sources: the process log, the categorized archive, archived conversation
   * contexts (user-stated rules only) and decision reviews. Each mined item is
   * deduplicated against existing knowledge and remembered in a ledger, so a
   * second run adds nothing.
   *
   * @param {{dryRun?: boolean, limit?: number, queue?: boolean, [key: string]: any}} [options]
   * @returns {{dryRun: boolean, scanned: any, added: any[], merged: any[],
   *   pending: any[], skipped: number, skippedUnverified?: any, remaining: number, [key: string]: any}}
   */
  promoteKnowledge(options = /** @type {any} */ ({})) {
    const dryRun = options.dryRun === true;
    const queue = options.queue === true;
    const limit = typeof options.limit === 'number' && Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 60;
    this.init();

    const ledger = this.promotedLedger();
    const already = new Set(Object.keys(ledger.refs));
    const candidates = [];
    const refs = [];
    const scanned = { staging: 0, archive: 0, contexts: 0, decisions: 0 };
    const skippedUnverified = { staging: 0, archive: 0 };
    // staging/ and archive/ hold the same evidence (archive is the derived view),
    // so a record must be mined once. Collect the raw ids first and skip the
    // archive copy, otherwise the same sentence becomes two candidates.
    const seenRecords = new Set();

    for (const row of this.stagingRecords()) {
      if (row.dedup_id) seenRecords.add(String(row.dedup_id));
      // Unverified records are the model talking to itself. Leave them pending
      // (do not consume their refs), so they cannot be laundered into knowledge
      // and can still be mined after a real verification step.
      if (row.verify !== 'pass') {
        skippedUnverified.staging += 1;
        continue;
      }
      scanned.staging += 1;
      const ref = `staging:${String(row.dedup_id ?? '')}`;
      if (already.has(ref)) continue;
      refs.push(ref);
      for (const candidate of candidatesFromRecord(row, 'staging')) candidates.push(candidate);
    }
    for (const category of CATEGORIES) {
      // Page backwards instead of looking only at the newest 500 rows. With
      // autoArchive, an old un-mined row would otherwise never reach promote
      // even though pendingKnowledge() still counted it.
      for (let offset = 0; ; offset += 500) {
        const page = this.archiveEntries(category, 500, offset);
        if (page.length === 0) break;
        for (const row of page) {
          if (row.dedup_id && seenRecords.has(String(row.dedup_id))) continue;
          if (row.verify !== 'pass') {
            skippedUnverified.archive += 1;
            continue;
          }
          scanned.archive += 1;
          const ref = `archive:${String(row.dedup_id ?? '')}`;
          if (already.has(ref)) continue;
          refs.push(ref);
          for (const candidate of candidatesFromRecord(row, 'archive')) candidates.push(candidate);
        }
        if (page.length < 500) break;
      }
    }
    for (const meta of this.listContexts()) {
      const count = Number(meta.turn_count ?? 0);
      const contextId = String(meta.context_id);
      // Sequential turn refs let us skip an already mined context without
      // parsing its full turns again. Non-sequential numbering falls through to
      // the normal safe path.
      if (Number.isInteger(count) && count > 0) {
        let covered = true;
        for (let turn = 1; turn <= count; turn += 1) {
          if (!already.has(`context:${contextId}#turn${turn}`)) {
            covered = false;
            break;
          }
        }
        if (covered) continue;
      }
      const record = this.loadContext(meta.context_id);
      if (!record) continue;
      for (const turn of Array.isArray(record.turns) ? record.turns : []) {
        const ref = `context:${record.context_id}#turn${turn?.turn ?? '?'}`;
        if (already.has(ref)) continue;
        scanned.contexts += 1;
        refs.push(ref);
        for (const candidate of candidatesFromTurn(turn, record.context_id)) candidates.push(candidate);
      }
    }
    for (const row of this.decisionRecords(500)) {
      const ref = `decision:${String(row.decision_id ?? '')}`;
      if (already.has(ref)) continue;
      scanned.decisions += 1;
      refs.push(ref);
      for (const candidate of candidatesFromDecision(row)) candidates.push(candidate);
    }

    const fresh = candidates.filter((candidate) => !already.has(candidate.source_ref));
    const work = withTokens(this.documents());
    const added = [];
    const merged = [];
    const pending = [];
    const queued = [];
    const processedRefs = new Set();
    const promotedEntries = [];
    let skipped = 0;

    for (const candidate of fresh) {
      if (added.length + merged.length >= limit) break;
      const duplicate = findDuplicate(candidate.text, work);
      const record = {
        doc_id: duplicate ? duplicate.doc_id : knowledgeKey(candidate.text),
        text: candidate.text,
        category: candidate.category,
        source: candidate.source,
        tags: candidate.tags,
        url: candidate.url,
        confidence: candidate.confidence,
        provenance: candidate.provenance ?? 'model',
        verified: candidate.verified === true,
        evidence: [{ kind: candidate.source_ref.split(':')[0], ref: candidate.source_ref, at: new Date().toISOString() }],
      };

      if (dryRun) {
        // Preview only: report a material change as a pending update instead of
        // pretending it would silently merge.
        const change = duplicate ? materialChange(/** @type {any} */ (duplicate).text, candidate.text) : null;
        if (duplicate && change) {
          pending.push({
            update_of: duplicate.doc_id,
            text: candidate.text,
            category: candidate.category,
            source: candidate.source,
            source_ref: candidate.source_ref,
            reason: 'update',
            change,
          });
          skipped += 1;
          continue;
        }
        processedRefs.add(candidate.source_ref);
        if (duplicate) {
          merged.push({
            doc_id: duplicate.doc_id,
            text: /** @type {any} */ (duplicate).text,
            proposed_text: candidate.text,
            source_ref: candidate.source_ref,
            provenance: candidate.provenance ?? 'model',
            verified: candidate.verified === true,
            preserved: /** @type {any} */ (duplicate).text !== candidate.text,
          });
        } else {
          added.push({
            doc_id: record.doc_id,
            text: candidate.text,
            category: candidate.category,
            source: candidate.source,
            provenance: candidate.provenance ?? 'model',
            verified: candidate.verified === true,
          });
          work.push(withTokens([record])[0]);
        }
        continue;
      }

      // Automatic tidy can queue new facts for review instead of creating
      // unverified documents. Existing facts still follow the normal
      // merge/conflict path so stale updates cannot silently overwrite them.
      if (queue) {
        const queuedItem = this.queueKnowledgeCandidate({
          ...record,
          source_ref: candidate.source_ref,
        });
        if (queuedItem) {
          queued.push({
            pending_id: queuedItem.pending_id,
            text: queuedItem.text,
            category: queuedItem.category,
            source: queuedItem.source,
            source_ref: queuedItem.source_ref,
          });
        }
        processedRefs.add(candidate.source_ref);
        promotedEntries.push({ ref: candidate.source_ref, doc_id: '' });
        continue;
      }

      // Mining may support an existing fact, but it may not rewrite it. A
      // material change comes back as `needs_confirm`; report it in `pending`
      // and queue it for human review, leaving the source ref unconsumed until
      // the user decides.
      const saved = this.remember(record, { preserveText: true });
      if (saved?.needs_confirm) {
        const item = {
          ...(saved.pending ?? {
            doc_id: duplicate?.doc_id ?? record.doc_id,
            text: candidate.text,
            category: candidate.category,
          }),
          update_of: saved.pending?.update_of ?? duplicate?.doc_id ?? '',
          source: candidate.source,
          source_ref: candidate.source_ref,
          provenance: candidate.provenance ?? 'model',
          verified: candidate.verified === true,
          reason: saved.kind ?? 'update',
          conflicts: Array.isArray(saved.conflicts) ? saved.conflicts : [],
        };
        pending.push(item);
        if (!dryRun) this.queueKnowledgeProposal(item);
        skipped += 1;
        continue;
      }
      processedRefs.add(candidate.source_ref);
      if (saved?.merged) {
        merged.push({
          doc_id: saved.doc_id,
          text: saved.text,
          proposed_text: candidate.text,
          source_ref: candidate.source_ref,
          provenance: candidate.provenance ?? 'model',
          verified: candidate.verified === true,
          preserved: saved.preserved_text === true,
        });
      } else {
        added.push({
          doc_id: saved.doc_id,
          text: saved.text,
          category: saved.category,
          source: saved.source,
          provenance: saved.provenance,
          verified: saved.verified === true,
        });
        work.push(withTokens([saved])[0]);
      }
      if (!dryRun) promotedEntries.push({ ref: candidate.source_ref, doc_id: saved.doc_id });
    }

    // Batch ledger writes: a per-candidate write re-serialized the whole ledger
    // for every mined fact.
    if (!dryRun && promotedEntries.length > 0) this.markPromoted(promotedEntries);

    // An item that produced no candidate can never produce one later, so it is
    // consumed as well — otherwise "待提炼" would never reach zero. Candidate
    // refs left over the per-run budget stay pending for the next run.
    //
    // Free-text and per-turn candidates append `#<n>` to the item ref, so the
    // item ref is a prefix, not a member. Consume the base only when every
    // candidate derived from it is already in the ledger or was processed in
    // this run; a pending proposal (or one skipped by the budget) must keep the
    // base pending.
    const candidateRefs = candidates.map((candidate) => candidate.source_ref);
    if (!dryRun) {
      const consumed = [];
      for (const ref of refs) {
        if (already.has(ref)) continue;
        const prefix = `${ref}#`;
        const unresolved = candidateRefs.some((candidateRef) => (
          (candidateRef === ref || candidateRef.startsWith(prefix))
          && !processedRefs.has(candidateRef)
          && !already.has(candidateRef)
        ));
        if (unresolved) continue;
        consumed.push({ ref, doc_id: '' });
      }
      if (consumed.length > 0) this.markPromoted(consumed);
    }

    return {
      dryRun,
      scanned,
      added,
      merged,
      pending,
      queued,
      skipped,
      skippedUnverified,
      remaining: Math.max(0, fresh.length - processedRefs.size),
    };
  }

  // ---- decisions ---------------------------------------------------------

  /** Model-facing summary of every layer. */
  status() {
    const stagingFiles = listJsonlFiles(this.stagingDir);
    const staged = this.stagingRecords();
    const snapshots = this.listSnapshots();
    const knowledge = this.knowledgeStats();
    const decisions = this.decisionStats();
    const recent = /** @type {any[]} */ (staged).slice(-5).map((row) => ({
      kind: row.kind,
      content: clip(row.content, 120),
      timestamp: row.timestamp,
    }));

    return {
      root: this.root,
      staging: { files: stagingFiles.length, entries: staged.length },
      archive: this.archiveStats(),
      archiveHealth: this.archiveHealth(),
      snapshots: {
        count: snapshots.length,
        latest: snapshots.length > 0 ? snapshots[snapshots.length - 1].snapshot_id : null,
      },
      knowledge: {
        documents: knowledge.documents,
        categories: knowledge.categories,
        sources: knowledge.sources,
        pending: this.pendingKnowledge(),
        pendingUpdates: this.pendingPromotions().length,
        conflicts: this.conflictLog(5),
        relations: typeof (/** @type {any} */ (this).relationStats) === 'function'
          ? /** @type {any} */ (this).relationStats() : { concepts: 0, relations: 0, unverified: 0 },
      },
      decisions,
      contexts: this.listContexts().length,
      recent,
    };
  }
}
