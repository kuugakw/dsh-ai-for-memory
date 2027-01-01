/**
 * MemoryStore archive layer.
 *
 * Methods for the archive layer, composed into the flat store prototype by
 * store.js (no inheritance between layers).
 */

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CATEGORIES, CATEGORY_MAP, KINDS, RISKS, VERIFIES } from './memory-constants.js';
import { appendJsonLine, countPhysicalLines, listJsonlFiles, readJsonl, writeJsonl } from './file-io.js';
import { hash40, hourKey, nowIso } from './ids.js';
import { withFileLockSync } from './file-locks.js';
import { START_MARKER, ARCHIVE_ENTRY } from './store-core.js';
import { clipKnowledgeText } from './knowledge.js';

/**
 * @template {new (...args: any[]) => import('./store-core.js').MemoryStoreCore} T
 * @param {T} Base
 */
export function withArchive(Base) {
  return class MemoryStoreArchive extends Base {
  /**
   * Append one working-log record.
   *
   * @param {{content: string, kind?: string, source?: string, risk?: string, verify?: string, [key: string]: any}} input
   * @returns {any} the stored record plus its resolved category.
   */
  stage(input) {
    this.init();
    // A pasted key must not become a permanent staging line.
    const content = clipKnowledgeText(this.redactText(input?.content ?? ''), this.maxContentChars);
    if (content.trim() === '') throw new Error('content 必须为非空字符串');

    const kind = input?.kind ?? 'action';
    if (!KINDS.includes(kind)) throw new Error(`kind 必须是 ${KINDS.join(' / ')}，收到：${kind}`);
    const risk = input?.risk ?? 'low';
    if (!RISKS.includes(risk)) throw new Error(`risk 必须是 ${RISKS.join(' / ')}，收到：${risk}`);
    const verify = input?.verify ?? 'pending';
    if (!VERIFIES.includes(verify)) {
      throw new Error(`verify 必须是 ${VERIFIES.join(' / ')}，收到：${verify}`);
    }

    const file = path.join(this.stagingDir, `staging_${hourKey()}.jsonl`);
    const sourceFile = this.relative(file);
    // Count and append must be one critical section across processes. Counting
    // outside the lock let two DSH instances mint the same dedup_id; the second
    // archive entry then vanished and pruneStaging deleted the whole file.
    // source_file + entry_index is only unique inside one root: two devices can
    // write their first record in the same local hour and collide after a
    // manual merge. Mint a per-record nonce and persist it in the record so the
    // id stays stable for archive retries while distinct occurrences stay
    // distinct across roots. The archive lock is separate: appendJsonLine still
    // owns the file lock.
    const record = withFileLockSync(path.join(this.stagingDir, '.write.lock'), () => {
      const entryIndex = countPhysicalLines(file);
      const next = {
        dedup_id: hash40(`${sourceFile}\n${entryIndex}\n${randomUUID()}\n`),
        source_file: sourceFile,
        entry_index: entryIndex,
        timestamp: nowIso(),
        kind,
        content,
        source: this.redactText(String(input?.source ?? '')),
        risk,
        verify,
      };
      appendJsonLine(file, next, { durable: true, baseDir: this.root });
      return next;
    }, { timeoutMs: 30000, staleMs: 30000 });
    this._bumpEpoch();
    this._invalidateStaging();
    const category = /** @type {Record<string, string>} */ (CATEGORY_MAP)[kind];
    // Materialise the categorized view in the same call. Staging is the raw
    // WAL and is fsynced first; the archive is a derived view, so it may use
    // the cheaper append. archive() can backfill it after a crash.
    let archived = false;
    if (this.autoArchive) {
      try {
        archived = this._materializeArchive(record, category) !== null;
      } catch (error) {
        archived = false;
        this._recordArchiveFailure(error);
      }
    }
    return { ...record, category, archived };
  }

  /**
   * Append one archive entry for a staged record, idempotently.
   *
   * This is a separate writer from archive(), so it takes the same
   * `.write.lock`: the check-then-append sequence below would otherwise race a
   * concurrent stage()/archive() and write the same dedup_id twice.
   *
   * @param {any} record
   * @param {string} [category] override (defaults to the kind-based route)
   * @returns {string|null} the category written, or null when it was already there
   */
  _materializeArchive(record, category) {
    if (!record?.dedup_id) return null;
    return withFileLockSync(path.join(this.archiveDir, '.write.lock'), () => {
      const target = category && CATEGORIES.includes(category)
        ? category
        : /** @type {Record<string, string>} */ (CATEGORY_MAP)[record.kind] ?? 'action_logs';
      const ids = this._archiveIdsFor(target);
      if (ids.has(record.dedup_id)) return null;
      appendJsonLine(this.categoryFile(target), {
        type: ARCHIVE_ENTRY,
        dedup_id: record.dedup_id,
        source_file: record.source_file,
        entry_index: record.entry_index,
        timestamp: record.timestamp,
        kind: record.kind,
        content: record.content,
        source: record.source,
        risk: record.risk,
        verify: record.verify,
        archived_at: nowIso(),
      }, { durable: false, baseDir: this.root });
      ids.add(record.dedup_id);
      // Keep the per-category dedup cache warm instead of re-reading the file.
      const meta = this._statOf(this.categoryFile(target));
      if (meta !== null) {
        this._cache.archiveIds.set(target, { ...this._cacheMetaOf(this.categoryFile(target), meta), ids });
      } else {
        this._cache.archiveIds.delete(target);
      }
      this._invalidateArchive();
      return target;
    }, { timeoutMs: 30000, staleMs: 30000 });
  }

  /** Read every staging record, oldest file first. */
  stagingRecords() {
    if (this._cacheFresh(this._stagingCache)) return this._stagingCache.records.slice();
    const records = [];
    for (const file of listJsonlFiles(this.stagingDir)) records.push(...this._readJsonlCached(file));
    this._stagingCache = { at: Date.now(), epoch: this._epoch(), records };
    return records.slice();
  }

  // ---- archive -----------------------------------------------------------

  /**
   * Move staged records into categorized archive files.
   *
   * Idempotent: an entry whose `dedup_id` already exists in the target file is
   * skipped, so a retry after a crash only fills the missing pieces.
   *
   * @param {{category?: string|null, [key: string]: any}} [options]
   */
  archive(options = /** @type {any} */ ({})) {
    this.init();
    return withFileLockSync(path.join(this.archiveDir, '.write.lock'), () => this._archiveLocked(options), {
      timeoutMs: 30000,
      staleMs: 30000,
    });
  }

  /** @param {any} options */
  _archiveLocked(options = /** @type {any} */ ({})) {
    this.init();
    const forced = options.category ?? null;
    if (forced !== null && !CATEGORIES.includes(forced)) {
      throw new Error(`category 必须是 ${CATEGORIES.join(' / ')}，收到：${forced}`);
    }

    const stats = { archived: 0, skipped: 0, failed: 0, reclassified: 0, categories: /** @type {string[]} */ ([]) };
    const staged = this.stagingRecords();

    const processed = new Map();
    /** @param {any} category */
    const processedFor = (category) => {
      if (!processed.has(category)) processed.set(category, this._archiveIdsFor(category));
      return processed.get(category);
    };

    // Optional per-record categories (dedup_id → category), produced by the
    // external classifier. Unknown values fall back to the kind-based route so a
    // bad model answer can never lose a record.
    const overrides = options.categories && typeof options.categories === 'object'
      ? options.categories
      : null;
    /** @param {any} dedupId */
    const pickOverride = (dedupId) => {
      const value = overrides?.[dedupId];
      return typeof value === 'string' && CATEGORIES.includes(value) ? value : null;
    };

    // `categories`/`category` means "route this record to exactly one file".
    // Since autoArchive writes the kind-based copy at stage() time, appending
    // the override alone would leave a permanent stale copy behind. Reclassify
    // under the archive lock by removing the old categories and appending the
    // target only when it is missing.
    if (forced !== null || (overrides && Object.keys(overrides).length > 0)) {
      return this._archiveReclassifyLocked(staged, forced, overrides, stats);
    }

    const pending = [];
    for (const record of staged) {
      if (!record.dedup_id) {
        stats.failed += 1;
        continue;
      }
      const targets = forced !== null
        ? [forced]
        : [pickOverride(record.dedup_id) ?? /** @type {Record<string, string>} */ (CATEGORY_MAP)[record.kind] ?? 'action_logs'];
      if (targets.every((category) => processedFor(category).has(record.dedup_id))) {
        stats.skipped += 1;
        continue;
      }
      pending.push({ record, targets });
    }
    if (pending.length === 0) return stats;

    const sourceFiles = [...new Set(pending.map(({ record }) => record.source_file))].sort();
    const touched = [...new Set(pending.flatMap(({ targets }) => targets))].sort();
    for (const category of touched) {
      appendJsonLine(this.categoryFile(category), {
        type: START_MARKER,
        batch_id: Math.random().toString(16).slice(2, 14),
        timestamp: nowIso(),
        source_files: sourceFiles,
        category,
      }, { baseDir: this.root });
    }

    for (const { record, targets } of pending) {
      for (const category of targets) {
        if (processedFor(category).has(record.dedup_id)) continue;
        appendJsonLine(this.categoryFile(category), {
          type: ARCHIVE_ENTRY,
          dedup_id: record.dedup_id,
          source_file: record.source_file,
          entry_index: record.entry_index,
          timestamp: record.timestamp,
          kind: record.kind,
          content: record.content,
          source: record.source,
          risk: record.risk,
          verify: record.verify,
          archived_at: nowIso(),
        }, { baseDir: this.root });
        processedFor(category).add(record.dedup_id);
        stats.archived += 1;
      }
    }

    stats.categories = touched;
    // Keep the per-category dedup sets incremental: update their file signature
    // instead of throwing them away and re-reading every archive file.
    for (const category of touched) {
      const meta = this._statOf(this.categoryFile(category));
      if (meta !== null) {
        this._cache.archiveIds.set(category, {
          ...this._cacheMetaOf(this.categoryFile(category), meta),
          ids: processedFor(category),
        });
      }
    }
    this._bumpEpoch();
    this._invalidateArchive();
    if (stats.failed === 0) this._clearArchiveFailure();
    return stats;
  }

  /**
   * Reclassify records under the archive lock.
   *
   * `autoArchive` writes the kind-based copy during stage(); an explicit
   * `category`/`categories` request must therefore move the record, not append
   * a second tag. The index is built once and every rewrite is atomic.
   *
   * @param {any[]} staged
   * @param {string|null} forced
   * @param {Record<string, any>|null} overrides
   * @param {any} stats
   */
  _archiveReclassifyLocked(staged, forced, overrides, stats) {
    /** @type {Map<string, {row: any, categories: Set<string>}>} */
    const index = new Map();
    for (const category of CATEGORIES) {
      for (const row of /** @type {any[]} */ (readJsonl(this.categoryFile(category)))) {
        if (!row || row.type === START_MARKER || typeof row.dedup_id !== 'string') continue;
        let entry = index.get(row.dedup_id);
        if (!entry) {
          entry = { row, categories: new Set() };
          index.set(row.dedup_id, entry);
        }
        entry.categories.add(category);
      }
    }

    /** @type {Map<string, {record: any, explicit: boolean}>} */
    const candidates = new Map();
    for (const record of staged) {
      if (!record?.dedup_id) {
        stats.failed += 1;
        continue;
      }
      const override = typeof overrides?.[record.dedup_id] === 'string'
        && CATEGORIES.includes(overrides[record.dedup_id])
        ? overrides[record.dedup_id]
        : null;
      candidates.set(record.dedup_id, { record, explicit: forced !== null || override !== null });
    }
    // `categories` can also name a record whose hourly staging file was pruned;
    // the archive row is the only remaining copy, so reclassify it in place.
    for (const [dedupId, value] of Object.entries(overrides ?? {})) {
      if (candidates.has(dedupId) || !CATEGORIES.includes(value)) continue;
      const existing = index.get(dedupId);
      if (existing) candidates.set(dedupId, { record: existing.row, explicit: true });
    }

    /** @type {Map<string, Set<string>>} */
    const removals = new Map();
    /** @type {string[]} */
    const touched = [];
    for (const [dedupId, candidate] of candidates) {
      const record = candidate.record;
      const override = typeof overrides?.[dedupId] === 'string'
        && CATEGORIES.includes(overrides[dedupId])
        ? overrides[dedupId]
        : null;
      const target = forced !== null
        ? forced
        : (override ?? /** @type {Record<string, string>} */ (CATEGORY_MAP)[record.kind] ?? 'action_logs');
      const existing = index.get(dedupId)?.categories ?? new Set();
      // Only explicit routing moves a record. A plain archive() backfill keeps
      // any additional category tags an older caller may have created.
      if (candidate.explicit) {
        for (const category of existing) {
          if (category === target) continue;
          if (!removals.has(category)) removals.set(category, new Set());
          removals.get(category)?.add(dedupId);
          stats.reclassified += 1;
          if (!touched.includes(category)) touched.push(category);
        }
      }
      if (existing.has(target)) {
        stats.skipped += 1;
        continue;
      }
      appendJsonLine(this.categoryFile(target), {
        type: ARCHIVE_ENTRY,
        dedup_id: dedupId,
        source_file: record.source_file,
        entry_index: record.entry_index,
        timestamp: record.timestamp,
        kind: record.kind,
        content: record.content,
        source: record.source,
        risk: record.risk,
        verify: record.verify,
        archived_at: nowIso(),
      }, { durable: false, baseDir: this.root });
      if (!index.has(dedupId)) index.set(dedupId, { row: record, categories: new Set() });
      index.get(dedupId)?.categories.add(target);
      stats.archived += 1;
      if (!touched.includes(target)) touched.push(target);
    }

    for (const [category, ids] of removals) {
      const file = this.categoryFile(category);
      const rows = /** @type {any[]} */ (readJsonl(file))
        .filter((row) => row?.type === START_MARKER || !ids.has(row?.dedup_id));
      writeJsonl(file, rows, { baseDir: this.root });
    }

    stats.categories = touched.sort();
    this._cache.archiveIds.clear();
    this._bumpEpoch();
    this._invalidateArchive();
    if (stats.failed === 0) this._clearArchiveFailure();
    return stats;
  }

  /** Cached dedup-id set for one archive category, keyed by file mtime + size. @param {any} category */
  _archiveIdsFor(category) {
    const file = this.categoryFile(category);
    const meta = this._statOf(file);
    if (meta === null) return new Set();
    const hit = this._cache.archiveIds.get(category);
    if (this._cacheEntryFresh(file, meta, hit)) return hit.ids;
    const ids = new Set(
      /** @type {any[]} */ (this._readJsonlCached(file))
        .filter((row) => row.type !== START_MARKER && row.dedup_id)
        .map((row) => row.dedup_id),
    );
    this._cache.archiveIds.set(category, { ...this._cacheMetaOf(file, meta), ids });
    return ids;
  }

  /** Absolute path of one category file. @param {any} category */
  categoryFile(category) {
    if (!CATEGORIES.includes(category)) throw new Error(`未知归档分类：${category}`);
    return path.join(this.archiveDir, `${category}.jsonl`);
  }

  /**
   * Number of archive entries (markers excluded), globally or per category.
   *
   * A record may carry more than one category tag (kind-based route plus an
   * explicit override), so the global count deduplicates by `dedup_id`: one
   * record is still one item, categories are labels.
   *
   * @param {any} [category]
   */
  archivedCount(category = null) {
    /** @param {any} file */
    const rowsOf = (file) => /** @type {any[]} */ (this._readJsonlCached(file))
      .filter((row) => row.type !== START_MARKER);
    if (category !== null) return rowsOf(this.categoryFile(category)).length;
    const seen = new Set();
    let total = 0;
    for (const file of listJsonlFiles(this.archiveDir)) {
      for (const row of rowsOf(file)) {
        const id = row.dedup_id ? String(row.dedup_id) : '';
        if (id !== '' && seen.has(id)) continue;
        if (id !== '') seen.add(id);
        total += 1;
      }
    }
    return total;
  }

  /** Recent archive entries of one category, newest first. @param {any} category @param {number} [limit] @param {number} [offset] */
  archiveEntries(category, limit = 50, offset = 0) {
    const file = this.categoryFile(category);
    const meta = this._statOf(file);
    if (meta === null) return [];
    const cache = this._cache.archiveEntries;
    let entry = cache.get(file);
    if (!entry || !this._cacheEntryFresh(file, meta, entry)) {
      const rows = /** @type {any[]} */ (this._readJsonlCached(file))
        .filter((row) => row.type !== START_MARKER);
      entry = { ...this._cacheMetaOf(file, meta), rows };
      cache.set(file, entry);
    }
    const rows = /** @type {any[]} */ (entry.rows);
    const end = Math.max(0, rows.length - Math.max(0, offset));
    const start = Math.max(0, end - limit);
    return rows.slice(start, end).reverse().map((row) => ({
      dedup_id: row.dedup_id,
      content: row.content,
      kind: row.kind,
      risk: row.risk,
      verify: row.verify,
      source: row.source,
      timestamp: row.timestamp,
    }));
  }

  /** `{category: entryCount}` for every existing archive file. */
  archiveStats() {
    if (this._cacheFresh(this._archiveStatsCache)) return { ...this._archiveStatsCache.stats };
    /** @type {Record<string, number>} */
    const stats = {};
    for (const file of listJsonlFiles(this.archiveDir)) {
      const category = path.basename(file, '.jsonl');
      stats[category] = /** @type {any[]} */ (this._readJsonlCached(file)).filter((row) => row.type !== START_MARKER).length;
    }
    this._archiveStatsCache = { at: Date.now(), epoch: this._epoch(), stats };
    return { ...stats };
  }
  };
}
