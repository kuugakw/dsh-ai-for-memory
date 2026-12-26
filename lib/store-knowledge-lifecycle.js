/**
 * Knowledge document lifecycle: locate, persist, verify, edit, unverify, forget.
 *
 * Every write-by-id action shares the same lock, JSON persistence, SQLite
 * mirror and cache invalidation path; this mixin owns that path.
 */
import fs from 'node:fs';
import { nowIso } from './ids.js';
import { writeJson } from './file-io.js';
import { CATEGORIES } from './memory-constants.js';
import { clipKnowledgeText, normalizeSource } from './knowledge.js';

/**
 * @template {ReturnType<typeof import('./store-knowledge-catalog.js').withKnowledgeCatalog>} T
 * @param {T} Base
 */
export function withKnowledgeLifecycle(Base) {
  return class MemoryStoreKnowledgeLifecycle extends Base {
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
  };
}
