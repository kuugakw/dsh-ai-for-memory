/**
 * Context archive reads: listing helpers for pruning, unified restore points,
 * archive loading and compaction status diagnostics.
 */
import fs from 'node:fs';
import path from 'node:path';
import { nowIso } from './ids.js';
import { writeJson } from './file-io.js';
import { errorCode, errorMessage } from './errors.js';
import { isAutoSnapshot } from './snapshot.js';
import { hotDataCache, isPlainFileId } from './store-core.js';
import { WORKER_POLICY } from './worker-policy.js';
import { mapLimit } from './parallel.js';
import { parseJsonTextsOnWorker } from './cpu-pool.js';
import { isEmptyContextShell } from './context-record.js';

/**
 * Parse one large archive body on the CPU worker, falling back to the main
 * thread for small or malformed bodies. The caller keeps its existing
 * try/catch semantics.
 *
 * @param {string} raw
 * @returns {Promise<any>}
 */
async function parseArchiveJson(raw) {
  if (raw.length < WORKER_POLICY.workerMinChars) return JSON.parse(raw);
  try {
    const results = await parseJsonTextsOnWorker([raw]);
    const result = Array.isArray(results) ? results[0] : null;
    if (result && result.ok) return result.value;
  } catch {
    // Fall through to the synchronous parser.
  }
  return JSON.parse(raw);
}

/**
 * @template {ReturnType<typeof import('./store-context.js').withContext>} T
 * @param {T} Base
 */
export function withContextRead(Base) {
  return class MemoryStoreContextRead extends Base {
  /**
   * Delete the candidate rows and normalize the receipt shape. Shared by the
   * sync and async prune passes so both report ENOENT/EACCES identically.
   *
   * @param {any[]} candidates
   * @param {boolean} dryRun
   */
  _finishPruneEmptyContexts(candidates, dryRun) {
    const deleted = [];
    const missing = [];
    const failed = [];
    if (!dryRun) {
      for (const row of candidates) {
        try {
          fs.unlinkSync(path.join(this.contextDir, `${row.context_id}.json`));
          deleted.push(row);
        } catch (error) {
          // ENOENT means a concurrent retention pass won the race. Other
          // errors (EPERM/EACCES/EBUSY) must be reported, not silently shown
          // as a successful deletion.
          if (errorCode(error) === 'ENOENT') missing.push(row);
          else failed.push({ ...row, error: errorMessage(error) });
        }
      }
      if (deleted.length > 0 || missing.length > 0) {
        this._invalidateContexts();
        this._dropContextIndexGaps();
      }
    }
    return { dryRun, candidates, deleted, missing, failed };
  }

  /** Async twin of {@link _finishPruneEmptyContexts}. @param {any[]} candidates @param {boolean} dryRun */
  async _finishPruneEmptyContextsAsync(candidates, dryRun) {
    const deleted = [];
    const missing = [];
    const failed = [];
    if (!dryRun) {
      for (const row of candidates) {
        try {
          fs.unlinkSync(path.join(this.contextDir, `${row.context_id}.json`));
          deleted.push(row);
        } catch (error) {
          if (errorCode(error) === 'ENOENT') missing.push(row);
          else failed.push({ ...row, error: errorMessage(error) });
        }
      }
      if (deleted.length > 0 || missing.length > 0) {
        this._invalidateContexts();
        await this._dropContextIndexGapsAsync();
      }
    }
    return { dryRun, candidates, deleted, missing, failed };
  }

  /** @param {any} row */
  _pruneCandidateOf(row) {
    return {
      context_id: row.context_id,
      label: row.label,
      created_at: row.created_at,
      turn_from: row.turn_from,
      turn_to: row.turn_to,
    };
  }

  /**
   * Find and optionally delete context archives that hold no restorable content.
   *
   * Only "shell" archives are removed: no turns, no characters, and no raw
   * events except the plugin's own clear notices. A zero-turn archive with tool
   * calls is useful through restore, so it is kept.
   *
   * @param {{dryRun?: boolean}} [options]
   * @returns {{dryRun: boolean, candidates: any[], deleted: any[], missing: any[], failed: any[]}}
   */
  pruneEmptyContexts(options = {}) {
    this.init();
    const dryRun = options.dryRun !== false;
    const candidates = [];
    for (const row of this.listContexts()) {
      // Sidecar rows written by this version carry the decision. Only legacy
      // rows need the body read, and only a shell is worth keeping.
      if (row.empty_shell === false) continue;
      if (row.empty_shell !== true) {
        const record = this.loadContext(row.context_id);
        if (!isEmptyContextShell(record)) continue;
      }
      candidates.push(this._pruneCandidateOf(row));
    }
    return this._finishPruneEmptyContexts(candidates, dryRun);
  }

  /**
   * Async pruning pass: legacy rows without a cached `empty_shell` decision are
   * read and parsed with bounded concurrency, so a large archive directory does
   * not serialize one full body read per file. New rows already carry the
   * decision and need no read at all.
   *
   * @param {{dryRun?: boolean}} [options]
   * @returns {Promise<{dryRun: boolean, candidates: any[], deleted: any[], missing: any[], failed: any[]}>}
   */
  async pruneEmptyContextsAsync(options = {}) {
    this.init();
    const dryRun = options.dryRun !== false;
    const suspects = this.listContexts().filter((/** @type {any} */ row) => row.empty_shell !== false);
    const kept = await mapLimit(suspects, WORKER_POLICY.ioParallelism, async (/** @type {any} */ row) => {
      if (row.empty_shell === true) return row;
      try {
        const raw = await fs.promises.readFile(path.join(this.contextDir, `${row.context_id}.json`), 'utf8');
        if (!isEmptyContextShell(JSON.parse(raw))) return null;
      } catch {
        // Missing/unreadable: the sync path also treats it as "not a shell".
        return null;
      }
      return row;
    });
    /** @type {any[]} */
    const candidates = [];
    for (const row of kept) {
      if (row) candidates.push(this._pruneCandidateOf(row));
    }
    return this._finishPruneEmptyContextsAsync(candidates, dryRun);
  }

  /**
   * 统一恢复点：快照（结构化 state）与上下文归档（对话轮次）放在一条时间线上。
   *
   * 恢复时不该先判断「该找快照还是上下文」：这里按时间倒序给一张表，`kind`
   * 只是载荷类型（state / 对话），调用方拿到 id 再走各自的 restore 路径。
   *
   * @param {number} [limit]
   */
  restorePoints(limit = 50) {
    /** @type {any[]} */
    const rows = [];
    for (const snapshotRow of this.listSnapshots()) {
      rows.push({
        kind: 'snapshot',
        id: snapshotRow.snapshot_id,
        label: snapshotRow.name,
        created_at: snapshotRow.timestamp,
        size: snapshotRow.state_size,
        size_unit: 'bytes',
        auto: isAutoSnapshot(snapshotRow),
      });
    }
    for (const contextRow of this.listContexts()) {
      rows.push({
        kind: 'context',
        id: contextRow.context_id,
        label: contextRow.label,
        created_at: contextRow.created_at,
        size: contextRow.chars,
        size_unit: 'chars',
        turns: contextRow.turn_count,
        auto: false,
      });
    }
    // Missing/empty timestamps must not win a descending lexicographic sort:
    // String(undefined) === 'undefined', which is newer than every ISO stamp.
    const timeOf = (/** @type {any} */ row) => {
      const value = Date.parse(String(row?.created_at ?? ''));
      return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
    };
    rows.sort((left, right) => {
      const leftTime = timeOf(left);
      const rightTime = timeOf(right);
      if (leftTime === rightTime) return 0;
      if (leftTime === Number.NEGATIVE_INFINITY) return 1;
      if (rightTime === Number.NEGATIVE_INFINITY) return -1;
      return rightTime - leftTime;
    });
    return rows.slice(0, limit);
  }

  /** Load one archived context by exact id or id prefix. @param {any} idOrPrefix */
  loadContext(idOrPrefix) {
    const value = String(idOrPrefix ?? '').trim();
    if (value === '') return null;
    let exact = null;
    if (isPlainFileId(value)) {
      const file = path.join(this.contextDir, `${value}.json`);
      const meta = this._statOf(file);
      const hotKey = `context-record:${file}`;
      const hot = meta === null ? undefined : hotDataCache.get(hotKey);
      if (this._cacheEntryFresh(file, meta, hot)) {
        exact = hot.record;
      } else {
        exact = this._readJsonCached(file, meta);
        if (exact && meta !== null) {
          hotDataCache.set(hotKey, {
            ...this._cacheMetaOf(file, meta),
            record: exact,
            // The raw event rows can be much larger than `text`; use the file
            // size as a conservative weight for the parsed record.
            bytes: meta.size,
          });
        }
      }
    }
    if (exact) return exact;
    let match = null;
    for (const row of this.listContexts()) {
      if (!row.context_id.startsWith(value)) continue;
      // Newest wins; the id breaks a tie so two archives written inside the same
      // coarse clock tick still resolve deterministically.
      const newer = !match
        || String(row.created_at) > String(match.created_at)
        || (String(row.created_at) === String(match.created_at)
          && String(row.context_id) > String(match.context_id));
      if (newer) match = row;
    }
    if (!match || !isPlainFileId(match.context_id)) return null;
    return this._readJsonCached(path.join(this.contextDir, `${match.context_id}.json`));
  }

  /**
   * Async exact-id load used when several stores are probed at once. The body
   * read and parse move off the synchronous path; prefix resolution still falls
   * back to {@link loadContext} because it needs the listing index.
   *
   * @param {any} idOrPrefix
   * @returns {Promise<any>}
   */
  async loadContextAsync(idOrPrefix) {
    this.init();
    const value = String(idOrPrefix ?? '').trim();
    if (value === '') return null;
    if (isPlainFileId(value)) {
      const file = path.join(this.contextDir, `${value}.json`);
      const meta = this._statOf(file);
      if (meta !== null) {
        const hotKey = `context-record:${file}`;
        const hot = hotDataCache.get(hotKey);
        if (this._cacheEntryFresh(file, meta, hot)) return hot.record;
        try {
          const record = await parseArchiveJson(await fs.promises.readFile(file, 'utf8'));
          if (record && typeof record === 'object') {
            hotDataCache.set(hotKey, {
              ...this._cacheMetaOf(file, meta),
              record,
              bytes: meta.size,
            });
            return record;
          }
        } catch {
          // Missing/torn file: the prefix path below can still resolve it.
        }
      }
    }
    return this.loadContext(value);
  }


  /** Record the last compaction attempt so the panel and status can show it. @param {any} input */
  writeCompactionStatus(input) {
    this.init();
    writeJson(this.compactionStatusFile, { at: nowIso(), ...input }, { durable: false });
  }

  /** Last compaction attempt, or null when none has run. */
  readCompactionStatus() {
    return this._readJsonCached(this.compactionStatusFile);
  }

  // ---- overview ----------------------------------------------------------
  };
}
