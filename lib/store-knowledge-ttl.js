/**
 * Knowledge TTL: expiry eligibility, safe archival sweep and reversible restore.
 *
 * Expired facts are moved to the archive, never deleted; every move is
 * recorded in the expiry ledger and reflected in the SQLite mirror.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { nowIso, safeStem } from './ids.js';
import { ensureDir } from './fs-primitives.js';
import { listJsonFiles, readJson, writeJson } from './file-io.js';
import { importanceOf as computeImportance, isExpired } from './importance.js';
import { moveFilePreserving } from './store-core.js';

/**
 * @template {ReturnType<typeof import('./store-knowledge-lifecycle.js').withKnowledgeLifecycle>} T
 * @param {T} Base
 */
export function withKnowledgeTtl(Base) {
  return class MemoryStoreKnowledgeTtl extends Base {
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
  };
}
