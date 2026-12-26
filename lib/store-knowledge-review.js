/**
 * Knowledge promoted ledger, pending review queue and conflict audit.
 *
 * These methods own the review sidecars: what has already been mined, what is
 * waiting for a user decision, and the conflict audit trail. They run before
 * the knowledge layer so core reads and writes can consult the queue without
 * importing another store layer.
 */
import fs from 'node:fs';
import { appendJsonLine, readJson, readJsonl, writeJson } from './file-io.js';
import { CATEGORIES, SCHEMA_VERSION } from './memory-constants.js';
import { hash40, nowIso } from './ids.js';
import { withFileLock, withFileLockSync } from './file-locks.js';
import { EXTRACTION_VERSION } from './knowledge.js';
import { START_MARKER } from './store-core.js';

/**
 * @template {ReturnType<typeof import('./store-knowledge-index.js').withKnowledgeIndex>} T
 * @param {T} Base
 */
export function withKnowledgeReview(Base) {
  return class MemoryStoreKnowledgeReview extends Base {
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
  };
}
