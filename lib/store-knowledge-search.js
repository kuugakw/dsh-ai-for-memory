/**
 * Knowledge search: token cache, FTS/semantic paths, hit annotations and
 * importance scoring. Search reads JSON-backed documents through the catalog.
 */
import { noteMemoryRead, tagMemory } from './egress.js';
import { applyDisclosure, search as searchDocs } from './retrieval.js';
import { importanceOf as computeImportance, isExpired } from './importance.js';
import { withTokens } from './knowledge.js';
import { tokenizeTextsOnWorker } from './cpu-pool.js';
import { searchFtsAsync } from './sqlite-async.js';
import { WORKER_POLICY } from './worker-policy.js';
import { searchOnWorker } from './retrieval-async.js';
import { RETRIEVAL_DEFAULTS } from './retrieval-defaults.js';
import { corpusWorkerKey, workerCorpusDocs } from './corpus-key.js';
import { watchFreshnessFields } from './knowledge-watch.js';

/**
 * @template {ReturnType<typeof import('./store-knowledge-ttl.js').withKnowledgeTtl>} T
 * @param {T} Base
 */
export function withKnowledgeSearch(Base) {
  return class MemoryStoreKnowledgeSearch extends Base {
  /** @type {Map<string, {text: any, tokens: Set<string>}> | null} */
  _knowledgeTokens = null;
  /**
   * Tokens follow the frozen document object. Unchanged documents keep the
   * same object across writes, so this cache survives the write that
   * `_rememberInDocumentsCache` rebuilds, without a size cap that re-tokenizes
   * the whole corpus once the corpus grows past a fixed entry limit. It is
   * created lazily because field initializers are shallow-copied by the
   * composed store constructor.
   * @type {WeakMap<object, Set<string>> | null}
   */
  _knowledgeTokensByDoc = null;

  /** @returns {WeakMap<object, Set<string>>} */
  _tokensByDocCache() {
    if (!(this._knowledgeTokensByDoc instanceof WeakMap)) {
      this._knowledgeTokensByDoc = new WeakMap();
    }
    return this._knowledgeTokensByDoc;
  }

  /**
   * Tokens for one document, memoized by its frozen object identity.
   * @param {any} doc
   * @returns {Set<string>}
   */
  _tokensForDoc(doc) {
    const byDoc = this._tokensByDocCache();
    const existing = byDoc.get(doc);
    if (existing !== undefined) return existing;
    const tokens = /** @type {Set<string>} */ (withTokens([doc])[0].tokens);
    byDoc.set(doc, tokens);
    return tokens;
  }

  /**
   * Warm tokens for the current corpus on a worker before taking the knowledge
   * write lock. Tokens follow the frozen document object, so unchanged docs
   * keep their tokens across cache rebuilds; writing one fact never
   * re-tokenizes the whole corpus after this first warm-up.
   */
  async _warmKnowledgeTokensAsync() {
    this.init();
    const docs = this.documents();
    const cache = this._knowledgeTokens instanceof Map ? this._knowledgeTokens : new Map();
    const byDoc = this._tokensByDocCache();
    /** @type {Array<{id: string, text: string, doc: any}>} */
    const missing = [];
    let chars = 0;
    for (const doc of docs) {
      const id = String(doc?.doc_id ?? '');
      const text = String(doc?.text ?? '');
      const cachedByDoc = byDoc.get(doc);
      if (cachedByDoc !== undefined) {
        const cachedLegacy = cache.get(id);
        if ((!cachedLegacy || cachedLegacy.text !== text) && cache.size < 8000) {
          cache.set(id, { text, tokens: cachedByDoc });
        }
        continue;
      }
      const cached = cache.get(id);
      if (cached && cached.text === text) {
        byDoc.set(doc, cached.tokens);
        continue;
      }
      missing.push({ id, text, doc });
      chars += text.length;
    }
    const trimLegacyCache = () => {
      while (cache.size > 8000) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      this._knowledgeTokens = cache;
    };
    trimLegacyCache();
    if (chars < WORKER_POLICY.workerMinChars) return;
    try {
      const lists = await tokenizeTextsOnWorker(missing.map((item) => item.text));
      if (!Array.isArray(lists) || lists.length !== missing.length) {
        trimLegacyCache();
        return;
      }
      missing.forEach((item, index) => {
        if (Array.isArray(lists[index])) {
          const tokens = new Set(lists[index]);
          cache.set(item.id, { text: item.text, tokens });
          byDoc.set(item.doc, tokens);
        }
      });
      trimLegacyCache();
    } catch {
      // Worker failure leaves the synchronous tokenizer in place.
      trimLegacyCache();
    }
  }

  /**
   * Attach memoized tokens to a document list; unchanged frozen documents reuse
   * the same token set by object identity.
   *
   * @param {any[]} docs
   * @returns {any[]}
   */
  _docsWithTokens(docs) {
    return (docs ?? []).map((doc) => ({ ...doc, tokens: this._tokensForDoc(doc) }));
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
    if (cached && this._cacheFresh(cached)) {
      return this._taggedHits(this._withWatchFreshness(cached.hits.slice()), options);
    }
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
    return this._taggedHits(this._withWatchFreshness(annotated.slice()), options);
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
    return this._taggedHits(this._withWatchFreshness(annotated), options);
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
    return this._taggedHits(this._withWatchFreshness(annotated), options);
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
   * Attach file freshness outside the search-result cache: the files can change
   * while the knowledge corpus stays untouched, so caching this flag would
   * keep showing "fresh" after a source file was edited.
   *
   * @param {any[]} hits
   */
  _withWatchFreshness(hits) {
    if (!Array.isArray(hits) || hits.length === 0) return hits;
    const docs = this.documents();
    const byId = new Map(/** @type {any[]} */ (docs).map((doc) => [doc.doc_id, doc]));
    return hits.map((hit) => {
      const doc = byId.get(hit.doc_id);
      return doc ? { ...hit, ...watchFreshnessFields(doc) } : hit;
    });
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
  };
}
