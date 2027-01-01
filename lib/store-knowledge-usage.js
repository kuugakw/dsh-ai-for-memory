/**
 * Conversation-scoped knowledge usage log: id -> {first, at, count}.
 *
 * Kept as its own store mixin so cross-conversation ownership filtering and
 * recency weights do not live in the knowledge read/write implementation.
 */
import { readJson, writeJson } from './file-io.js';
import { ensureDir } from './fs-primitives.js';
import { nowIso } from './ids.js';
import { withFileLock, withFileLockSync } from './file-locks.js';
import { USAGE_MAX_ENTRIES, feedbackCounts, recencyWeight } from './usage.js';

/**
 * @template {ReturnType<typeof import('./store-decisions.js').withDecisions>} T
 * @param {T} Base
 */
export function withKnowledgeUsage(Base) {
  return class MemoryStoreKnowledgeUsage extends Base {
  /**
   * Conversation-scoped usage log: `doc_id -> { at, count }`.
   *
   * Kept per store, so the same document can be "recently used" in one
   * conversation and "long unused" in another; ranking reads only its own log.
   */
  knowledgeUsage() {
    // Usage is read by search, trigger and panel state several times per step;
    // reuse the stat-validated JSON parse. Writers still read/write directly
    // under the file lock below so concurrent updates cannot be lost.
    const data = this._readJsonCached(this.knowledgeUsageFile);
    const raw = data && typeof data.docs === 'object' && data.docs !== null ? data.docs : {};
    // Cross-conversation search used to record foreign doc_ids here. Drop them
    // on read: a usage log must only describe documents this store owns, or the
    // 1000-entry cap evicts the caller's own real usage with foreign IDs.
    const owned = /** @type {any} */ (this)._ownedDocIds();
    const cached = /** @type {any} */ (this)._knowledgeUsageOwnedCache;
    if (cached && cached.parsed === data && cached.owned === owned) return cached.docs;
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
    if (removed === 0) {
      /** @type {any} */ (this)._knowledgeUsageOwnedCache = { parsed: data, owned, docs };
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
    const owned = /** @type {any} */ (this)._ownedDocIds();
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
        const counts = feedbackCounts(previous);
        /** @type {Record<string, any>} */
        const feedback = counts.helpful > 0 || counts.unhelpful > 0
          ? { helpful: counts.helpful, unhelpful: counts.unhelpful }
          : {};
        if (typeof previous?.last_feedback === 'string' && previous.last_feedback !== '') {
          feedback.last_feedback = previous.last_feedback;
        }
        if (typeof previous?.feedback_at === 'string' && previous.feedback_at !== '') {
          feedback.feedback_at = previous.feedback_at;
        }
        usage[docId] = {
          first,
          at,
          count,
          ...feedback,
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
   * Record an explicit useful/useless verdict for one owned knowledge document.
   * Feedback is kept beside the usage counters instead of replacing them, so
   * searches and feedback both survive later reads. `clear` removes only the
   * feedback fields; the ordinary usage counters stay intact.
   *
   * @param {string} docId
   * @param {'helpful'|'unhelpful'|'clear'} signal
   * @param {{at?: string}} [options]
   * @returns {Promise<{doc_id: string, helpful: number, unhelpful: number}>}
   */
  async recordKnowledgeFeedback(docId, signal, options = /** @type {any} */ ({})) {
    const id = String(docId ?? '').trim();
    if (id === '') throw new Error('doc_id 必须为非空字符串');
    const action = signal === 'helpful' || signal === 'unhelpful' || signal === 'clear'
      ? signal : '';
    if (action === '') throw new Error('feedback 必须是 helpful、unhelpful 或 clear');
    const owned = /** @type {any} */ (this)._ownedDocIds();
    if (!owned.has(id)) {
      throw new Error(`未找到可反馈的知识文档：${id}（只能对当前对话或共享层自己的文档反馈）`);
    }
    const at = typeof options.at === 'string' && options.at !== '' ? options.at : nowIso();
    let result = { helpful: 0, unhelpful: 0 };
    await withFileLock(this.knowledgeUsageFile, () => {
      const data = readJson(this.knowledgeUsageFile);
      const usage = data && typeof data.docs === 'object' && data.docs !== null ? { ...data.docs } : {};
      const previous = usage[id] && typeof usage[id] === 'object' ? { ...usage[id] } : {};
      if (action === 'clear') {
        delete previous.helpful;
        delete previous.unhelpful;
        delete previous.last_feedback;
        delete previous.feedback_at;
        const hasUsage = Number.isInteger(previous.count)
          || typeof previous.first === 'string'
          || typeof previous.at === 'string';
        if (hasUsage || Object.keys(previous).length > 0) usage[id] = previous;
        else delete usage[id];
        result = feedbackCounts(previous);
      } else {
        const counts = feedbackCounts(previous);
        counts[action] = Math.min(10000, counts[action] + 1);
        previous.helpful = counts.helpful;
        previous.unhelpful = counts.unhelpful;
        previous.last_feedback = action;
        previous.feedback_at = at;
        usage[id] = previous;
        result = counts;
      }
      const kept = Object.entries(usage)
        .sort((left, right) => String(right[1]?.feedback_at ?? right[1]?.at ?? '')
          .localeCompare(String(left[1]?.feedback_at ?? left[1]?.at ?? '')))
        .slice(0, USAGE_MAX_ENTRIES);
      ensureDir(this.knowledgeDir);
      writeJson(this.knowledgeUsageFile, {
        version: 1,
        updated_at: at,
        docs: Object.fromEntries(kept),
      }, { durable: false });
    });
    return { doc_id: id, ...result };
  }

  /**
   * Feedback counts for this store's owned documents, ready for the retrieval
   * prior. Documents without explicit feedback are omitted.
   * @returns {Record<string, {helpful: number, unhelpful: number}>}
   */
  knowledgeFeedback() {
    /** @type {Record<string, {helpful: number, unhelpful: number}>} */
    const feedback = {};
    for (const [docId, entry] of Object.entries(this.knowledgeUsage())) {
      const counts = feedbackCounts(entry);
      if (counts.helpful > 0 || counts.unhelpful > 0) feedback[docId] = counts;
    }
    return feedback;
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
  };
}
