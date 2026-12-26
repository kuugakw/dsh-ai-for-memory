/**
 * MemoryStore retention layer.
 *
 * Methods for the retention layer, composed into the flat store prototype by
 * store.js (no inheritance between layers).
 */

import fs from 'node:fs';
import path from 'node:path';
import { CATEGORIES } from './memory-constants.js';
import { countPhysicalLines, listJsonFiles, listJsonlFiles } from './file-io.js';
import { withFileLockSync } from './file-locks.js';
import { isAutoDecision } from './decision.js';
import { AUTO_DECISION_MAX } from './store-core.js';
import { schemaFilePath } from './migrate.js';

/**
 * @template {ReturnType<typeof import('./store-archive.js').withArchive>} T
 * @param {T} Base
 */
export function withRetention(Base) {
  return class MemoryStoreRetention extends Base {
  /**
   * Delete migration backups older than `days`.
   *
   * A schema migration copies the whole corpus (and whatever plaintext secrets
   * it had) into `backups/schema-v<from>-<stamp>` directories. Nothing pruned
   * those, so disk usage silently doubled after every upgrade. Opt-in (0 = keep
   * every backup): the backup is the only rollback path, so the default stays
   * "keep".
   */
  pruneBackups(days = this.backupRetentionDays) {
    if (!(Number.isFinite(days) && days > 0)) return [];
    const dir = path.join(this.root, 'backups');
    const cutoff = Date.now() - days * 86400000;
    // Migration rewrites the whole store under the schema lock and keeps its
    // backup until it commits; pruning under the same target cannot race it.
    return withFileLockSync(schemaFilePath(this.root), () => {
      let names;
      try { names = fs.readdirSync(dir); } catch { return []; }
      const removed = [];
      for (const name of names) {
        if (!/^schema-v\d+-/.test(name)) continue;
        const full = path.join(dir, name);
        let stat;
        try { stat = fs.statSync(full); } catch { continue; }
        if (stat.mtimeMs > cutoff) continue;
        try {
          fs.rmSync(full, { recursive: true, force: true });
          removed.push(name);
        } catch {
          // Best effort: a backup we cannot delete must not break the sweep.
        }
      }
      return removed;
    }, { timeoutMs: 5000, staleMs: 30000 });
  }

  /**
   * Delete hourly staging files that are old enough and fully archived.
   *
   * A file is only removed when every record in it already exists in archive/.
   * Unarchived records stay forever, regardless of age.
   */
  pruneStaging(days = this.stagingRetentionDays) {    if (!(Number.isFinite(days) && days > 0)) return 0;
    const cutoff = Date.now() - days * 86400000;
    const archived = new Set();
    for (const file of listJsonlFiles(this.archiveDir)) {
      const category = path.basename(file, '.jsonl');
      if (!CATEGORIES.includes(category)) continue;
      for (const id of this._archiveIdsFor(category)) archived.add(id);
    }
    // stage() appends to the same hourly file under this lock. Deleting without
    // it can remove a file another process is appending to right now.
    const removed = withFileLockSync(path.join(this.stagingDir, '.write.lock'), () => {
      let count = 0;
      for (const file of listJsonlFiles(this.stagingDir)) {
        let stat;
        try {
          stat = fs.statSync(file);
        } catch {
          continue;
        }
        if (stat.mtimeMs > cutoff) continue;
        const records = /** @type {any[]} */ (this._readJsonlCached(file));
        if (records.length === 0) continue;
        // readJsonl skips malformed/non-object lines. Those lines are not
        // archived evidence, so a file is only removable when every physical
        // non-blank line produced a record; otherwise keep it for manual repair.
        if (countPhysicalLines(file) !== records.length) continue;
        if (!records.every((row) => row && typeof row.dedup_id === 'string' && archived.has(row.dedup_id))) continue;
        try {
          fs.rmSync(file);
          this._jsonlCache.delete(file);
          count += 1;
        } catch {
          // A concurrent reader/writer keeps the file; retry on the next pass.
        }
      }
      return count;
    }, { timeoutMs: 5000, staleMs: 30000 });
    if (removed > 0) {
      this._bumpEpoch();
      this._invalidateStaging();
      this._invalidateArchive();
    }
    return removed;
  }

  /** Opt-in age retention for context archives. Default disabled: restorable means kept. */
  pruneContexts(days = this.contextRetentionDays) {
    if (!(Number.isFinite(days) && days > 0)) return 0;
    const cutoff = Date.now() - days * 86400000;
    // saveContext and migration both write these files under the directory
    // gate; a sweep that skipped it could delete an archive being written.
    const removed = withFileLockSync(path.join(this.contextDir, '.write.lock'), () => {
      let count = 0;
      for (const file of listJsonFiles(this.contextDir)) {
        let stat;
        try {
          stat = fs.statSync(file);
        } catch {
          continue;
        }
        if (stat.mtimeMs > cutoff) continue;
        try {
          fs.rmSync(file);
          this._fileCache.delete(file);
          count += 1;
        } catch {
          // Keep it and try again later.
        }
      }
      return count;
    }, { timeoutMs: 5000, staleMs: 30000 });
    if (removed > 0) {
      this._bumpEpoch();
      this._invalidateContexts();
      // Retention deletes files behind the sidecar indexes; drop their entries
      // so the next reset cannot reuse an id that no longer resolves. The
      // helper lives in the context layer, which every store instance mixes in.
      /** @type {any} */ (this)._dropContextIndexGaps?.();
    }
    return removed;
  }

  /** Opt-in age retention for decision audit records. Default disabled. */
  pruneDecisions(days = this.decisionRetentionDays) {
    if (!(Number.isFinite(days) && days > 0)) return 0;
    const cutoff = Date.now() - days * 86400000;
    return withFileLockSync(path.join(this.decisionDir, '.write.lock'), () => {
      let removed = 0;
      for (const file of listJsonFiles(this.decisionDir)) {
        // Auto-logged turn activity has its own bounded retention
        // (pruneAutoDecisions) and is not a review conclusion: a user opting into
        // decision retention must not silently lose the per-turn activity log.
        // Check the row's explicit origin first, then the legacy filename prefix.
        const row = this._readJsonCached(file);
        if (row && isAutoDecision(row)) continue;
        if (path.basename(file).startsWith('decision_auto_')) continue;
        let stat;
        try {
          stat = fs.statSync(file);
        } catch {
          continue;
        }
        if (stat.mtimeMs > cutoff) continue;
        try {
          fs.rmSync(file);
          this._fileCache.delete(file);
          removed += 1;
        } catch {
          // Keep it and try again later.
        }
      }
      if (removed > 0) {
        this._bumpEpoch();
        this._invalidateDecisions();
      }
      return removed;
    }, { timeoutMs: 30000, staleMs: 30000 });
  }

  /**
   * Age retention for auto-logged turn activity only (`decision_auto_*`).
   *
   * Those records are per-turn instrumentation, not review conclusions, so a
   * bounded default keeps the decision layer fast without touching the audit
   * trail written by `aim_decide` (that one stays in pruneDecisions, opt-in).
   */
  pruneAutoDecisions(days = this.autoDecisionRetentionDays, max = AUTO_DECISION_MAX) {
    return withFileLockSync(path.join(this.decisionDir, '.write.lock'), () => {
      const files = listJsonFiles(this.decisionDir)
        .filter((file) => path.basename(file).startsWith('decision_auto_'));
      if (files.length === 0) return 0;
      const cutoff = Number.isFinite(days) && days > 0 ? Date.now() - days * 86400000 : null;
      const kept = [];
      let removed = 0;
      for (const file of files) {
        let stat;
        try {
          stat = fs.statSync(file);
        } catch {
          continue;
        }
        if (cutoff !== null && stat.mtimeMs <= cutoff) {
          try {
            fs.rmSync(file);
            this._fileCache.delete(file);
            removed += 1;
          } catch {
            // Keep it and try again later.
          }
          continue;
        }
        kept.push({ file, mtimeMs: stat.mtimeMs });
      }
      // Hard cap regardless of retention: one record per turn fills the decision
      // directory quickly, and the oldest instrumentation is the first to go.
      if (kept.length > max) {
        kept.sort((left, right) => right.mtimeMs - left.mtimeMs);
        for (const row of kept.slice(max)) {
          try {
            fs.rmSync(row.file);
            this._fileCache.delete(row.file);
            removed += 1;
          } catch {
            // Keep it and try again later.
          }
        }
      }
      if (removed > 0) {
        this._bumpEpoch();
        this._invalidateDecisions();
      }
      return removed;
    }, { timeoutMs: 30000, staleMs: 30000 });
  }

  /** Run every configured retention pass; returns per-layer removed counts. */
  pruneRetention() {
    return {
      staging: this.pruneStaging(),
      contexts: this.pruneContexts(),
      decisions: this.pruneDecisions(),
      autoDecisions: this.pruneAutoDecisions(),
      backups: this.pruneBackups(),
    };
  }

  // ---- snapshots ---------------------------------------------------------
  };
}
