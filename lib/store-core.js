/**
 * MemoryStore core: constructor, caches and layer-independent helpers.
 *
 * Split out of store.js. Every other store layer extends this class; the
 * top-level caches/helpers stay here so all layers share one instance.
 */

import fs from 'node:fs';
import path from 'node:path';
import { migrateStore } from './migrate.js';
import { SCHEMA_VERSION } from './memory-constants.js';
import { ensureDir } from './fs-primitives.js';
import { listJsonFiles, readJson, readJsonState, readJsonl, writeJson, hardenTreePermissions, fileWriteGeneration } from './file-io.js';
import { nowIso, hash40 } from './ids.js';
import { redactDeep, redactSecrets } from './redaction.js';
import { clip } from './text.js';
import { errorMessage } from './errors.js';
import { HotSwapCache } from './hot-swap-cache.js';
import { USAGE_FILE } from './usage.js';
import { fts5Available, knowledgeDatabasePath, openKnowledgeDatabase, sqliteAvailable } from './knowledge-sqlite.js';
import { closeSqliteAsync, ensureSqliteAsync, removeSqliteAsync, syncSqliteAsync, upsertSqliteAsync } from './sqlite-async.js';
import { normalizeCategory, normalizeProvenance, normalizeSource } from './knowledge.js';
import { RETRIEVAL_DEFAULTS } from './retrieval-defaults.js';
import { registerProcessCacheCleanup } from './process-cache.js';

export const START_MARKER = 'START_MARKER';

// Hard bound for per-turn instrumentation: one auto decision per turn adds up
// to thousands of files over a long-lived project, and the oldest ones are the
// least useful. Age retention still applies on top of this.
export const AUTO_DECISION_MAX = 2000;
export const ARCHIVE_ENTRY = 'ARCHIVE_ENTRY';

/**
 * Copy a knowledge file when `rename` cannot cross a file-system boundary.
 *
 * The archive lives under the same memory root in practice, but a symlinked or
 * mounted archive should degrade to copy+unlink instead of failing the sweep.
 * @param {string} from
 * @param {string} to
 */
export function copyFilePreserving(from, to) {
  try {
    fs.copyFileSync(from, to);
    return true;
  } catch {
    return false;
  }
}

/**
 * Move one file, falling back to copy + unlink across a volume boundary.
 *
 * Archive and restore both move knowledge files out of (or back into) the
 * knowledge directory. A rename across a mounted or symlinked archive throws,
 * and a failed copy must leave the source in place so the caller skips that row
 * instead of losing the only copy.
 *
 * @param {string} from
 * @param {string} to
 * @returns {boolean} true when the file now lives at `to`
 */
export function moveFilePreserving(from, to) {
  try {
    fs.renameSync(from, to);
    return true;
  } catch {
    if (!copyFilePreserving(from, to)) return false;
    fs.rmSync(from, { force: true });
    return true;
  }
}

/**
 * Whether a value can be joined as one file name inside a layer directory.
 *
 * Snapshot and context ids are generated from safe stems, but the loaders also
 * accept a user-supplied id, name or prefix. Reject separators and drive
 * components before `path.join`: `../knowledge/k_secret` would otherwise escape
 * the layer and allow reading or deleting an arbitrary JSON file.
 * @param {any} value
 */
export function isPlainFileId(value) {
  const id = String(value ?? '').trim();
  if (id === '' || id === '.' || id === '..') return false;
  return !/[/\\:\0]/.test(id);
}

/**
 * Per-root mutation counter shared by every store instance in this process.
 * The plugin can hold more than one MemoryStore for the same directory (the
 * tool context and the panel each build their own scopes), so local cache
 * invalidation is not enough: a write through instance A must invalidate a view
 * cached by instance B.
 */
export const cacheEpochs = new Map();
export const ROOT_CACHE_MAX = 64;

/** Normalize a root for process-wide caches (Windows paths are case-insensitive).
 * @param {string} root */
export function rootCacheKey(root) {
  const resolved = path.resolve(root);
  let canonical = resolved;
  try { canonical = fs.realpathSync.native(resolved); } catch { /* not created yet */ }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

/** @type {Map<string, Set<WeakRef<any>>>} */
const liveStoreRefs = new Map();

/** @param {string} root @param {any} store */
export function registerLiveStore(root, store) {
  const key = rootCacheKey(root);
  let set = liveStoreRefs.get(key);
  if (!set) {
    set = new Set();
    liveStoreRefs.set(key, set);
  }
  set.add(new WeakRef(store));
}

/** @param {string} root @param {any} store */
export function unregisterLiveStore(root, store) {
  const set = liveStoreRefs.get(rootCacheKey(root));
  if (!set) return;
  for (const ref of [...set]) {
    const value = ref.deref();
    if (value === undefined || value === store) set.delete(ref);
  }
  if (set.size === 0) liveStoreRefs.delete(rootCacheKey(root));
}

/**
 * A Git pull changed files under this memory root. Invalidate every live store
 * rooted there (including per-conversation stores) and rebuild the derived
 * SQLite/FTS mirror, so an already-open process stops serving stale reads.
 * @param {string} root
 */
export async function refreshLiveStores(root) {
  const base = rootCacheKey(root);
  const prefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`;
  const tasks = [];
  /** @type {Array<{root: string, error: string}>} */
  const failures = [];
  for (const [key, set] of [...liveStoreRefs.entries()]) {
    if (key !== base && !key.startsWith(prefix)) continue;
    for (const ref of [...set]) {
      const store = ref.deref();
      if (store === undefined) {
        set.delete(ref);
        continue;
      }
      if (typeof store.refreshAfterExternalChange === 'function') {
        tasks.push(Promise.resolve()
          .then(() => store.refreshAfterExternalChange())
          .catch((error) => {
            failures.push({ root: key, error: errorMessage(error) });
          }));
      }
    }
    if (set.size === 0) liveStoreRefs.delete(key);
  }
  await Promise.all(tasks);
  if (failures.length > 0) {
    const error = new Error(`刷新本地索引失败：${failures.map((failure) => failure.error).join('；')}`);
    /** @type {any} */ (error).failures = failures;
    throw error;
  }
}

/**
 * Last millisecond handed to a generated record id or timestamp.
 *
 * Snapshot ids are the only creation-order signal a coarse filesystem leaves
 * behind, so they must increase strictly: two records taken inside one
 * millisecond get consecutive ticks instead of the same stamp. The clock is
 * process-wide (every store for this profile shares it) and never goes
 * backwards, which also keeps ordering sane if the system clock is adjusted.
 */
let creationClock = 0;

/**
 * The next strictly increasing creation tick, in milliseconds.
 * @param {number} nowMs
 * @returns {number}
 */
export function nextCreationTick(nowMs) {
  const base = Number.isFinite(nowMs) ? Math.floor(nowMs) : 0;
  creationClock = Math.max(base, creationClock + 1);
  return creationClock;
}

/**
 * Creation time of one snapshot record.
 *
 * The record's own ISO `timestamp` is authoritative. Filesystem mtime is the
 * one signal that coarse filesystems (tmpfs, network/synced mounts, FAT32,
 * some container volumes) report at whole-second granularity, so two snapshots
 * written in the same tick can share it exactly. Every released version has
 * written `timestamp`, so it is only a fallback for a hand-edited file.
 *
 * @param {any} data
 * @param {number} [fallback] - file mtime, used only when the record has none
 * @returns {number}
 */
export function snapshotCreatedAt(data, fallback = 0) {
  const raw = typeof data?.timestamp === 'string' ? data.timestamp.trim() : '';
  const parsed = raw === '' ? Number.NaN : Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Deterministic snapshot order, oldest first.
 *
 * `mtime` cannot be the primary key (see {@link snapshotCreatedAt}), and the id
 * is the final tie-breaker: it carries its own millisecond segment, so it sorts
 * chronologically and "the last one wins" no longer depends on which random
 * suffix the filename order happened to put last.
 *
 * @param {{createdAt: number, file: string, data: any}} left
 * @param {{createdAt: number, file: string, data: any}} right
 * @returns {number}
 */
export function compareSnapshots(left, right) {
  if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
  const leftId = String(left.data?.snapshot_id ?? path.basename(left.file, '.json'));
  const rightId = String(right.data?.snapshot_id ?? path.basename(right.file, '.json'));
  return leftId.localeCompare(rightId);
}

/** @param {Map<string, any>} map @param {string} key @param {any} value */
export function setBoundedRoot(map, key, value) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= ROOT_CACHE_MAX) {
    const oldest = map.keys().next().value;
    if (typeof oldest === 'string') map.delete(oldest);
  }
  map.set(key, value);
}

/** @param {Map<string, any>} map @param {string} key */
export function getFreshRoot(map, key) {
  const value = map.get(key);
  if (value === undefined) return undefined;
  map.delete(key);
  map.set(key, value);
  return value;
}

/**
 * File parse caches are process-wide: an absolute path is a unique key and the
 * same file is shared by every MemoryScopes/MemoryStore created for a panel
 * request. This is what lets the panel reuse work across HTTP requests.
 *
 * They must stay bounded. A long-running DSH process reads files from every
 * memory root and conversation it ever opens, so an unbounded map would keep
 * every parsed knowledge doc, archive and context forever. The byte budget uses
 * the file size as a cheap proxy for the parsed value.
 *
 * The hot layer is deliberately volatile: it only accelerates reads. Every
 * value is rebuilt from the JSON/JSONL file on a miss, so a crash or power cut
 * loses nothing but the cache.
 */
/**
 * Largest file whose content digest is cheap enough to check on every cache
 * hit. Knowledge documents and sidecars are far below this; session logs and
 * large archives fall back to metadata + write generation.
 */
export const FILE_DIGEST_LIMIT_BYTES = 64 * 1024;

/**
 * Content identity of one small file, used only when metadata is ambiguous.
 *
 * @param {any} file
 * @returns {string}
 */
export function fileDigest(file) {
  try {
    return hash40(fs.readFileSync(file, 'utf8'));
  } catch {
    return '';
  }
}

/**
 * Whether cache metadata is ambiguous enough to require a content digest.
 *
 * On Windows `ctimeMs` is the creation time, so a rewrite does not move it;
 * a same-length rewrite can also leave `mtime` unchanged on a coarse clock.
 * Metadata alone therefore is not identity for small files — the digest is.
 * Large files keep the stat fast path: reading a session log or a big archive
 * on every hit would cost more than the parse it saves, and equal-length
 * rewrites of those are rare (the write generation still covers our own).
 *
 * @param {any} meta
 * @returns {boolean}
 */
function needsDigest(meta) {
  if (!meta || typeof meta.size !== 'number') return false;
  return meta.size <= FILE_DIGEST_LIMIT_BYTES;
}

export const fileJsonCache = new HotSwapCache({
  name: 'file-json',
  maxEntries: 2000,
  maxBytes: 32 * 1024 * 1024,
  minEntries: 8,
  estimate: (entry) => Number(entry?.size) || 0,
});
export const fileJsonlCache = new HotSwapCache({
  name: 'file-jsonl',
  maxEntries: 256,
  maxBytes: 32 * 1024 * 1024,
  minEntries: 2,
  estimate: (entry) => Number(entry?.size) || 0,
});

/**
 * Derived records that are expensive to rebuild from JSON: parsed knowledge
 * documents, context archive metadata and the episodic corpus. They are kept
 * separately from the raw file cache so a large context archive cannot evict
 * the small, frequently used knowledge documents.
 *
 * This is the read-acceleration layer, not a source of truth. Entries are
 * validated by mtime + size on every read; a miss rebuilds from disk.
 */
export const hotDataCache = new HotSwapCache({
  name: 'hot-data',
  maxEntries: 4000,
  maxBytes: 64 * 1024 * 1024,
  minEntries: 8,
  estimate: (entry) => Number(entry?.bytes) || 0,
});

/**
 * Apply production read-cache budgets. The file caches and the hot-data cache
 * are global per process (not per root), so a multi-project session can evict
 * its own working set; these knobs let a large install raise them without
 * patching the module.
 *
 * Returns an undo that restores the previous limits; the plugin registers it
 * with `ctx.effect` so a reload cannot leak one profile's budget into the next.
 *
 * @param {{fileBytes?: number, hotBytes?: number}} [limits]
 * @returns {() => void}
 */
export function configureReadCaches(limits = {}) {
  const previous = {
    fileJson: fileJsonCache.limits(),
    fileJsonl: fileJsonlCache.limits(),
    hotData: hotDataCache.limits(),
  };
  const fileBytes = Number(limits.fileBytes);
  const hotBytes = Number(limits.hotBytes);
  if (Number.isFinite(fileBytes) && fileBytes > 0) {
    fileJsonCache.setLimits({ maxBytes: Math.floor(fileBytes) });
    fileJsonlCache.setLimits({ maxBytes: Math.floor(fileBytes) });
  }
  if (Number.isFinite(hotBytes) && hotBytes > 0) {
    hotDataCache.setLimits({ maxBytes: Math.floor(hotBytes) });
  }
  return () => {
    fileJsonCache.setLimits(previous.fileJson);
    fileJsonlCache.setLimits(previous.fileJsonl);
    hotDataCache.setLimits(previous.hotData);
  };
}

/** Rough memory weight for one parsed record. Text dominates. @param {any} value */
export function estimateHotBytes(value) {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'string') return value.length * 2 + 64;
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + estimateHotBytes(item), 64);
  if (typeof value !== 'object') return 16;
  let bytes = 128;
  if (typeof value.text === 'string') bytes += value.text.length * 2;
  if (Array.isArray(value.turns)) bytes += value.turns.length * 32;
  if (Array.isArray(value.tags)) bytes += value.tags.length * 24;
  return bytes;
}

/** @returns {ReturnType<HotSwapCache['stats']>} */
export function __hotDataCacheStats() {
  return hotDataCache.stats();
}

/**
 * Process-local read-cache rates for diagnostics. A low hit rate here means
 * repeated parses (not a memory-quality problem); the counters are reset by a
 * restart and never written to the memory root.
 *
 * @returns {{caches: Record<string, any>, hits: number, misses: number, rate: number, swaps: number}}
 */
export function cacheHitStats() {
  /** @type {Record<string, any>} */
  const caches = {};
  let hits = 0;
  let misses = 0;
  let swaps = 0;
  for (const cache of [fileJsonCache, fileJsonlCache, hotDataCache]) {
    const stats = cache.stats();
    const total = stats.hits + stats.misses;
    caches[cache.name] = {
      entries: stats.entries,
      bytes: stats.bytes,
      hits: stats.hits,
      misses: stats.misses,
      swaps: stats.swaps,
      rate: total === 0 ? 0 : stats.hits / total,
    };
    hits += stats.hits;
    misses += stats.misses;
    swaps += stats.swaps;
  }
  const total = hits + misses;
  return { caches, hits, misses, swaps, rate: total === 0 ? 0 : hits / total };
}

/** Derived views are per root, also shared by every store instance. */
export const rootViewCaches = new Map();
registerProcessCacheCleanup('store-core.read-caches', () => {
  cacheEpochs.clear();
  rootViewCaches.clear();
  fileJsonCache.clear();
  fileJsonlCache.clear();
  hotDataCache.clear();
});

/** @param {string} root */
export function rootViewCache(root) {
  let cache = getFreshRoot(rootViewCaches, root);
  if (!cache) {
    cache = {
      documents: null,
      knowledgeStats: null,
      search: new Map(),
      staging: null,
      archiveStats: null,
      archiveEntries: new Map(),
      archiveIds: new Map(),
      contexts: null,
      decisions: null,
      pendingKnowledge: null,
      pendingPromotions: null,
      promotedLedger: null,
      conflicts: null,
    };
    setBoundedRoot(rootViewCaches, root, cache);
  }
  return cache;
}

/** Freeze the cached document and its arrays so callers cannot poison the view. @param {any} doc */
export function freezeDocument(doc) {
  if (Array.isArray(doc.tags)) Object.freeze(doc.tags);
  if (Array.isArray(doc.evidence)) Object.freeze(doc.evidence);
  if (Array.isArray(doc.changes)) Object.freeze(doc.changes);
  return Object.freeze(doc);
}

export class MemoryStoreCore {
  /**
   * @param {string} root - absolute memory directory.
   * @param {{maxContentChars?: number, maxSnapshotBytes?: number, contextRawBudgetBytes?: number, defaultTopK?: number, [key: string]: any}} [options]
   */
  constructor(root, options = /** @type {any} */ ({})) {
    this.root = path.resolve(root);
    // Migration hooks: production uses the registry in lib/migrate.js; tests
    // inject a synthetic 1→2 step to exercise the pipeline.
    this._migrations = Array.isArray(options.migrations) ? options.migrations : null;
    this._schemaVersion = Number.isInteger(options.schemaVersion) ? options.schemaVersion : null;
    this.stagingDir = path.join(this.root, 'staging');
    this.archiveDir = path.join(this.root, 'archive');
    this.snapshotDir = path.join(this.root, 'snapshots');
    this.knowledgeDir = path.join(this.root, 'knowledge');
    this.decisionDir = path.join(this.root, 'decisions');
    this.contextDir = path.join(this.root, 'contexts');
    this.archiveStatusFile = path.join(this.root, 'archive-status.json');
    /** @type {{ok: boolean, at?: string, error?: string} | null} */
    this._archiveHealthCache = null;
    // Proposals that would rewrite an existing fact. They are deliberately kept
    // outside knowledge/ so they never become searchable facts before a user
    // confirms them.
    this.pendingDir = path.join(this.root, 'pending');
    this.knowledgePendingFile = path.join(this.pendingDir, 'knowledge.json');
    this.compactionStatusFile = path.join(this.root, 'compaction_status.json');
    this.promotedLedgerFile = path.join(this.knowledgeDir, '_promoted.json');
    // Per-conversation recency log: doc_id -> { at, count }. Rolled into the
    // ranking only for this store, so A's usage never changes B's order.
    this.knowledgeUsageFile = path.join(this.knowledgeDir, USAGE_FILE);
    // Audit trail for the conflict gate: every blocked write is one line here.
    // It is not a queue: nothing in this file is ever applied automatically, and
    // it is not read by documents() or search.
    this.conflictsFile = path.join(this.knowledgeDir, 'conflicts.jsonl');
    this.maxContentChars = options.maxContentChars ?? 20000;
    this.maxSnapshotBytes = options.maxSnapshotBytes ?? 262144;
    this.contextRawBudgetBytes = options.contextRawBudgetBytes ?? 524288;
    this.defaultTopK = options.defaultTopK ?? RETRIEVAL_DEFAULTS.topK;
    // BM25 knobs are per-store so a benchmark or a long-lived memory root can
    // override them without changing the module defaults.
    this.bm25K1 = Number.isFinite(options.bm25K1) && options.bm25K1 > 0
      ? options.bm25K1 : 1.2;
    this.bm25B = Number.isFinite(options.bm25B) && options.bm25B >= 0 && options.bm25B <= 1
      ? options.bm25B : 0.2;
    // Dual-channel recall: the semantic channel wins by relevance, the recency
    // channel keeps what the conversation just discussed in the result set.
    // 0 disables it (pure relevance). The no-option path uses the same defaults
    // as the tool and the panel, so a bare store cannot silently rank
    // differently from a configured one.
    this.recencyWeight = Number.isFinite(options.recencyWeight) && options.recencyWeight >= 0
      ? options.recencyWeight : RETRIEVAL_DEFAULTS.recencyWeight;
    this.recencyWindowHours = Number.isFinite(options.recencyWindowHours) && options.recencyWindowHours > 0
      ? options.recencyWindowHours : RETRIEVAL_DEFAULTS.recencyWindowHours;
    this.recencyGapFill = Number.isInteger(options.recencyGapFill) && options.recencyGapFill >= 0
      ? options.recencyGapFill : RETRIEVAL_DEFAULTS.recencyGapFill;
    // Time-to-live for knowledge: 0 keeps everything forever (the default). A
    // positive value gives each unconfirmed document an `expires_at` scaled by
    // its importance; user-confirmed facts never expire.
    this.ttlDays = Number.isFinite(options.ttlDays) && options.ttlDays > 0 ? options.ttlDays : 0;
    // Expiry only becomes actionable after a grace period, and a batch limit
    // keeps one bad `ttlDays` from moving the whole knowledge base at once.
    this.sweepGraceDays = Number.isFinite(options.sweepGraceDays) && options.sweepGraceDays >= 0
      ? options.sweepGraceDays : 7;
    this.sweepMax = Number.isInteger(options.sweepMax) && options.sweepMax > 0 ? options.sweepMax : 50;
    // 0.5.7 redacts credentials on write. It is on by default (a pasted key must
    // not become a permanent memory), but a user who deliberately records a
    // configuration line can turn it off; the migration respects the same flag.
    this.redactSecrets = options.redactSecrets !== false;
    // Staging files are a raw working log; once every record is in archive/,
    // the hourly file is redundant. Retention only removes fully archived files
    // older than N days, so an unarchived record can never be lost here.
    this.stagingRetentionDays = Number.isFinite(options.stagingRetentionDays)
      ? Math.max(0, options.stagingRetentionDays)
      : 30;
    // Archive is a derived view of the raw working log. Materialising it at
    // stage() time keeps the two in sync (no "triage later" queue); archive()
    // stays as the backfill for older records and forced categories.
    this.autoArchive = options.autoArchive !== false;
    // Context archives are restorable by design; deleting them is opt-in.
    this.contextRetentionDays = Number.isFinite(options.contextRetentionDays)
      ? Math.max(0, options.contextRetentionDays)
      : 0;
    this.decisionRetentionDays = Number.isFinite(options.decisionRetentionDays)
      ? Math.max(0, options.decisionRetentionDays)
      : 0;
    // Routine per-turn activity (`decision_auto_*`) is instrumentation, like the
    // staging log: bounded by default so status does not grow into an O(10k
    // files) scan. Reviewed decisions keep the opt-in decisionRetentionDays
    // policy above and are never removed by this window.
    this.autoDecisionRetentionDays = Number.isFinite(options.autoDecisionRetentionDays)
      ? Math.max(0, options.autoDecisionRetentionDays)
      : 90;
    // Migration backups are a full copy of the corpus, including pre-redaction
    // plaintext. They are the only rollback path, so pruning is opt-in: 0 keeps
    // every backup, a positive number removes backups older than that.
    this.backupRetentionDays = Number.isFinite(options.backupRetentionDays)
      ? Math.max(0, options.backupRetentionDays)
      : 0;
    // Knowledge storage backend: 'json' (one file per document, the default) or
    // 'sqlite' (a single queryable database, mirrored back to JSON files).
    // A Node build without node:sqlite silently stays on JSON.
    this.storageBackend = options.storageBackend === 'network' ? 'network' : 'local';
    this.knowledgeBackend = options.knowledgeBackend === 'sqlite' && sqliteAvailable()
      && this.storageBackend !== 'network'
      ? 'sqlite'
      : 'json';
    this.knowledgeDbFile = knowledgeDatabasePath(this.root);
    this.knowledgeSql = null;
    this._sqliteAsyncReady = false;
    /** @type {Promise<boolean> | null} */
    this._sqliteAsyncPreparing = null;
    this._deferSyncSqlite = false;
    this.knowledgeFallbackError = '';
    // Repeated readers (aim_search fan-out, panel /state, promote) call the
    // same layer several times per operation. Keep short-lived derived views
    // and a per-file parse cache; writes invalidate the affected view, and the
    // TTL bounds staleness for files edited outside the plugin.
    //
    // 1 s was shorter than the interval between steps in a large task, so every
    // injection/trigger paid a full directory scan. 10 s keeps the same bound
    // for hand edits while letting a normal step reuse the parsed corpus; an
    // explicit write still bumps the epoch and invalidates immediately.
    this._cacheTtlMs = Number.isFinite(options.cacheTtlMs) && options.cacheTtlMs >= 0
      ? options.cacheTtlMs
      : 10000;
    this._cacheKey = rootCacheKey(this.root);
    this._cache = rootViewCache(this._cacheKey);
    this._fileCache = fileJsonCache;
    this._jsonlCache = fileJsonlCache;
    registerLiveStore(this.root, this);
  }

  get _documentsCache() { return this._cache.documents; }
  set _documentsCache(value) { this._cache.documents = value; }
  get _knowledgeStatsCache() { return this._cache.knowledgeStats; }
  set _knowledgeStatsCache(value) { this._cache.knowledgeStats = value; }
  get _searchCache() { return this._cache.search; }
  get _stagingCache() { return this._cache.staging; }
  set _stagingCache(value) { this._cache.staging = value; }
  get _archiveStatsCache() { return this._cache.archiveStats; }
  set _archiveStatsCache(value) { this._cache.archiveStats = value; }
  get _contextsCache() { return this._cache.contexts; }
  set _contextsCache(value) { this._cache.contexts = value; }
  get _decisionsCache() { return this._cache.decisions; }
  set _decisionsCache(value) { this._cache.decisions = value; }
  get _pendingKnowledgeCache() { return this._cache.pendingKnowledge; }
  set _pendingKnowledgeCache(value) { this._cache.pendingKnowledge = value; }
  get _pendingPromotionsCache() { return this._cache.pendingPromotions; }
  set _pendingPromotionsCache(value) { this._cache.pendingPromotions = value; }
  get _promotedLedgerCache() { return this._cache.promotedLedger; }
  set _promotedLedgerCache(value) { this._cache.promotedLedger = value; }
  get _conflictsCache() { return this._cache.conflicts; }
  set _conflictsCache(value) { this._cache.conflicts = value; }

  /* ---- derived-value cache ------------------------------------------------ */

  /** @param {any} cache */
  _cacheFresh(cache) {
    return cache !== null && cache !== undefined
      && cache.epoch === this._epoch()
      && Date.now() - cache.at <= this._cacheTtlMs;
  }

  _epoch() {
    return cacheEpochs.get(this._cacheKey) ?? 0;
  }

  _bumpEpoch() {
    setBoundedRoot(cacheEpochs, this._cacheKey, this._epoch() + 1);
  }

  /** @param {any} file */
  _statOf(file) {
    try {
      const stat = fs.statSync(file);
      return {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        // ctime moves on a rewrite even when the file has the same length, and
        // on fine-grained filesystems it is the second line of defence after
        // mtime. The write generation below covers coarse clocks for writes
        // made by this process; the digest covers external edits.
        ctimeMs: stat.ctimeMs,
        gen: fileWriteGeneration(file),
      };
    } catch {
      return null;
    }
  }

  /**
   * Validate one cache entry against the file's current metadata.
   *
   * `mtime + size` alone is not identity: a whole-second mtime (network/synced
   * mounts) plus an equal-length rewrite leaves both unchanged, and the cache
   * would keep serving the previous parse. The write generation catches every
   * write this process made; for small files (knowledge documents, sidecars,
   * small JSON) a content digest catches writes from other processes too.
   *
   * @param {any} file
   * @param {any} meta
   * @param {any} entry
   * @param {{generation?: boolean}} [options] persisted sidecars set `generation: false`
   * @returns {boolean}
   */
  _cacheEntryFresh(file, meta, entry, options = {}) {
    if (entry === undefined || entry === null || meta === null || meta === undefined) return false;
    if (entry.mtimeMs !== meta.mtimeMs || entry.size !== meta.size) return false;
    if (entry.ctimeMs !== meta.ctimeMs) return false;
    if (options.generation !== false && entry.gen !== meta.gen) return false;
    if (!needsDigest(meta)) return true;
    return entry.digest === fileDigest(file);
  }

  /** @param {any} file @param {any} meta */
  _cacheMetaOf(file, meta) {
    // A caller that just read this file already has its fresh content digest.
    // Re-hashing the same bytes turns a cold directory scan into three reads per
    // document (parse + file cache metadata + hot-data metadata), which dominates
    // large knowledge bases. Only reuse when the stat identity still matches.
    const cached = this._fileCache.get(file) ?? this._jsonlCache.get(file);
    if (cached
      && cached.mtimeMs === meta.mtimeMs
      && cached.size === meta.size
      && cached.ctimeMs === meta.ctimeMs
      && cached.gen === meta.gen) {
      return {
        mtimeMs: meta.mtimeMs,
        size: meta.size,
        ctimeMs: meta.ctimeMs,
        gen: meta.gen,
        digest: typeof cached.digest === 'string' ? cached.digest : '',
      };
    }
    return {
      mtimeMs: meta.mtimeMs,
      size: meta.size,
      ctimeMs: meta.ctimeMs,
      gen: meta.gen,
      digest: needsDigest(meta) ? fileDigest(file) : '',
    };
  }

  /**
   * Parse a JSON file only when its content identity changed.
   *
   * @param {any} file
   * @param {any} [knownMeta] caller already stated it
   */
  _readJsonCached(file, knownMeta) {
    const meta = knownMeta === undefined ? this._statOf(file) : knownMeta;
    if (meta === null) return null;
    const hit = this._fileCache.get(file);
    if (this._cacheEntryFresh(file, meta, hit)) return hit.value;
    // Read the bytes once: the parsed value and its content digest come from the
    // same buffer. Reading again through fileDigest() doubled cold-scan I/O.
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      value = null;
    }
    this._fileCache.set(file, {
      mtimeMs: meta.mtimeMs,
      size: meta.size,
      ctimeMs: meta.ctimeMs,
      gen: meta.gen,
      digest: needsDigest(meta) ? hash40(raw) : '',
      value,
    });
    return value;
  }

  /** Parse a JSONL file only when its content identity changed. @param {any} file */
  _readJsonlCached(file) {
    const meta = this._statOf(file);
    if (meta === null) return [];
    const hit = this._jsonlCache.get(file);
    if (this._cacheEntryFresh(file, meta, hit)) return hit.value;
    const value = readJsonl(file);
    this._jsonlCache.set(file, { ...this._cacheMetaOf(file, meta), value });
    return value;
  }

  _invalidateKnowledge() {
    this._documentsCache = null;
    this._knowledgeStatsCache = null;
    this._searchCache.clear();
    this._pendingKnowledgeCache = null;
    this._pendingPromotionsCache = null;
    this._promotedLedgerCache = null;
  }

  _invalidateStaging() {
    this._stagingCache = null;
    this._pendingKnowledgeCache = null;
  }

  _invalidateArchive() {
    this._archiveStatsCache = null;
    this._cache.archiveEntries.clear();
    this._pendingKnowledgeCache = null;
  }

  /** Best-effort persisted marker so a silent stage()->archive failure is visible in /state. @param {any} error */
  _recordArchiveFailure(error) {
    const health = {
      ok: false,
      at: nowIso(),
      error: clip(errorMessage(error), 300),
    };
    this._archiveHealthCache = health;
    try {
      writeJson(this.archiveStatusFile, health, { durable: false });
    } catch {
      // The failure may be disk-full or permission-denied; do not turn the
      // original stage() success into a second failure just because the health
      // marker itself could not be written.
    }
  }

  /** Mark the archive view healthy after a successful backfill. */
  _clearArchiveFailure() {
    this._archiveHealthCache = { ok: true, at: nowIso() };
    try {
      fs.rmSync(this.archiveStatusFile, { force: true });
    } catch {
      // Best effort only.
    }
  }

  /** Current archive health, persisted across process restarts. @returns {{ok: boolean, at?: string, error?: string}} */
  archiveHealth() {
    if (this._archiveHealthCache !== null) return { ...this._archiveHealthCache };
    const stored = readJson(this.archiveStatusFile);
    if (stored && typeof stored === 'object' && stored.ok === false) {
      return {
        ok: false,
        at: typeof stored.at === 'string' ? stored.at : '',
        error: typeof stored.error === 'string' ? stored.error : '归档写入失败',
      };
    }
    return { ok: true };
  }

  /**
   * JSON files in `knowledge/` that are sidecars, not knowledge documents.
   * Cold scans, snapshot validation and the SQLite mirror rebuild must agree
   * on this set.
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

  _invalidateContexts() {
    this._contextsCache = null;
    this._pendingKnowledgeCache = null;
  }

  _invalidateDecisions() {
    this._decisionsCache = null;
    this._pendingKnowledgeCache = null;
  }

  /** Keep an already-built documents view current after a single write. @param {any} doc */
  _rememberInDocumentsCache(doc) {
    this._searchCache.clear();
    if (this._documentsCache === null) return;
    const updated = freezeDocument(this.normalizeStoredDoc(doc));
    const updatedAt = String(updated.updated_at ?? '');
    /** @type {any[]} */
    const docs = [];
    let inserted = false;
    for (const item of /** @type {any[]} */ (this._documentsCache.docs)) {
      if (item.doc_id === updated.doc_id) continue;
      // Keep the newest-first order with one linear pass instead of sorting the
      // whole corpus on every write. Equal timestamps keep the existing order,
      // matching a stable descending sort of the old filter/push/array.
      if (!inserted && updatedAt.localeCompare(String(item.updated_at ?? '')) > 0) {
        docs.push(updated);
        inserted = true;
      }
      docs.push(item);
    }
    if (!inserted) docs.push(updated);
    this._documentsCache = { at: Date.now(), epoch: this._epoch(), docs };
  }

  /** @param {any} docId */
  _removeFromDocumentsCache(docId) {
    this._searchCache.clear();
    if (this._documentsCache === null) return;
    const docs = /** @type {any[]} */ (this._documentsCache.docs).filter((item) => item.doc_id !== docId);
    this._documentsCache = { at: Date.now(), epoch: this._epoch(), docs };
  }

  // ---- paths -------------------------------------------------------------

  /** Ensure every directory exists. */
  init() {
    for (const dir of [
      this.root,
      this.stagingDir,
      this.archiveDir,
      this.snapshotDir,
      this.knowledgeDir,
      this.decisionDir,
      this.contextDir,
      this.pendingDir,
    ]) {
      ensureDir(dir);
    }
    // One-time: files written by older builds are 0644; make the existing
    // corpus private as well, not just new writes.
    hardenTreePermissions(this.root);
    // Data-version gate: a store written by a newer build is refused, an older
    // one is migrated forward (files are backed up first, see lib/migrate.js).
    migrateStore(/** @type {any} */ (this));
    return this;
  }

  /** Close the optional SQLite handle. Safe to call more than once. */
  close() {
    const sqlite = this.knowledgeSql;
    this.knowledgeSql = null;
    if (sqlite && typeof sqlite.close === 'function') {
      try { sqlite.close(); } catch { /* already closed */ }
    }
    this._sqliteAsyncReady = false;
    unregisterLiveStore(this.root, this);
    void closeSqliteAsync(this.root);
  }

  /**
   * A sibling process or Git pull changed the canonical files. Drop every
   * process-wide view, then rebuild the worker-owned SQLite/FTS mirror before
   * the next read; this store remains usable without a plugin reload.
   * @returns {Promise<void>}
   */
  async refreshAfterExternalChange() {
    this._invalidateKnowledge();
    this._invalidateStaging();
    this._invalidateArchive();
    this._invalidateContexts();
    this._invalidateDecisions();
    this._bumpEpoch();
    const sqlite = this.knowledgeSql;
    this.knowledgeSql = null;
    if (sqlite && typeof sqlite.close === 'function') {
      try { sqlite.close(); } catch { /* already closed */ }
    }
    this._sqliteAsyncReady = false;
    this._sqliteAsyncPreparing = null;
    if (this.knowledgeBackend === 'sqlite') {
      await closeSqliteAsync(this.root);
      const ready = await this.prepareKnowledgeMirrorAsync();
      if (!ready) {
        throw new Error(`SQLite/FTS 镜像刷新失败${this.knowledgeFallbackError ? `：${this.knowledgeFallbackError}` : ''}`);
      }
    }
    this._bumpEpoch();
  }

  /**
   * Drop every process-local derived view without rebuilding the SQLite
   * mirror. A worker-thread task calls this before reading canonical files so
   * its caches cannot miss writes another isolate committed since its last run.
   */
  invalidateCachedViews() {
    this._invalidateKnowledge();
    this._invalidateStaging();
    this._invalidateArchive();
    this._invalidateContexts();
    this._invalidateDecisions();
    this._bumpEpoch();
  }

  // ---- redaction ---------------------------------------------------------

  /** Redact one string when the config allows it. @param {any} text */
  redactText(text) {
    const value = String(text ?? '');
    return this.redactSecrets ? redactSecrets(value) : value;
  }

  /** Redact every string in a JSON value when the config allows it. @param {any} value */
  redactValue(value) {
    return this.redactSecrets ? redactDeep(value) : value;
  }

  // ---- knowledge storage -------------------------------------------------

  /**
   * SQLite handle for the knowledge base, or `null` in JSON mode.
   *
   * Opening the database also performs a one-time import of existing JSON
   * documents, so switching backends never hides facts written earlier. A
   * failure downgrades the store to JSON for the rest of its life instead of
   * taking the memory layer down.
   */
  knowledgeStore() {
    if (this.knowledgeBackend !== 'sqlite' || this._deferSyncSqlite) return null;
    if (this.knowledgeSql) return this.knowledgeSql;
    try {
      this.knowledgeSql = openKnowledgeDatabase(this.root);
    } catch (error) {
      this.knowledgeBackend = 'json';
      this.knowledgeFallbackError = String(errorMessage(error));
      this.knowledgeSql = null;
      return null;
    }
    const canonicalIds = new Set();
    let unreadable = 0;
    const sidecars = this._knowledgeSidecarNames();
    for (const file of listJsonFiles(this.knowledgeDir)) {
      if (sidecars.has(path.basename(file))) continue;
      const state = readJsonState(file);
      if (!state.ok) {
        // A missing file is only a stale mirror row; an unreadable one is a
        // live document we cannot see right now. Never prune on the latter.
        if (state.reason === 'unreadable') unreadable += 1;
        continue;
      }
      const data = state.value;
      if (!data || typeof data.doc_id !== 'string' || typeof data.text !== 'string') {
        unreadable += 1;
        continue;
      }
      // JSON is canonical. Re-upsert every JSON document, not only the ones
      // missing from SQL: an older mirror row may have stale text after a
      // hand edit or a pre-transaction crash, and skipping it would keep the
      // derived view wrong until that document is written again.
      canonicalIds.add(data.doc_id);
      this.knowledgeSql.upsert(this.normalizeStoredDoc(data));
    }
    // The import is a mirror rebuild, not an append. Rows whose JSON file was
    // deleted outside `forgetKnowledge` (manual delete, git checkout, a failed
    // archive write) used to survive here forever and take FTS top-K slots from
    // documents that still exist.
    if (unreadable === 0) this.knowledgeSql.pruneMissing(canonicalIds);
    return this.knowledgeSql;
  }

  /**
   * Open the worker-owned SQLite mirror and reconcile it from the canonical
   * JSON documents. Returns false when SQLite is unavailable or the worker
   * cannot start, in which case the synchronous mirror remains the fallback.
   *
   * @returns {Promise<boolean>}
   */
  async prepareKnowledgeMirrorAsync() {
    if (this.knowledgeBackend !== 'sqlite') return false;
    if (this._sqliteAsyncReady) return true;
    if (this._sqliteAsyncPreparing) return this._sqliteAsyncPreparing;
    this._sqliteAsyncPreparing = (async () => {
      this.init();
      try {
        await ensureSqliteAsync(this.root);
        const docs = /** @type {any[]} */ (/** @type {any} */ (this).documents())
          .map((/** @type {any} */ doc) => this.normalizeStoredDoc(doc));
        await syncSqliteAsync(this.root, docs, docs.map((doc) => doc.doc_id));
        this._sqliteAsyncReady = true;
        return true;
      } catch (error) {
        const code = /** @type {any} */ (error)?.code;
        if (code === 'WORKER_TIMEOUT' || code === 'WORKER_BUSY') throw error;
        this.knowledgeFallbackError = String(errorMessage(error));
        return false;
      } finally {
        this._sqliteAsyncPreparing = null;
      }
    })();
    return this._sqliteAsyncPreparing;
  }

  /**
   * Mirror one canonical JSON document after an async write. Best effort: a
   * mirror failure must not fail the write, and the next open reconciles it.
   *
   * @param {string} docId
   */
  async mirrorKnowledgeDocAsync(docId) {
    if (this.knowledgeBackend !== 'sqlite' || typeof docId !== 'string' || docId === '') return;
    try {
      const data = readJson((/** @type {any} */ (this)).knowledgeFilePath(docId));
      if (!data) return;
      await upsertSqliteAsync(this.root, this.normalizeStoredDoc(data));
    } catch {
      // Retry a full reconciliation on the next async write.
      this._sqliteAsyncReady = false;
    }
  }

  /**
   * Remove one document from the worker-owned mirror. Best effort, same as the
   * upsert path; a failure asks the next async write to reconcile from JSON.
   *
   * @param {string} docId
   */
  async mirrorKnowledgeRemovalAsync(docId) {
    if (this.knowledgeBackend !== 'sqlite' || typeof docId !== 'string' || docId === '') return;
    try {
      await removeSqliteAsync(this.root, docId);
    } catch {
      this._sqliteAsyncReady = false;
    }
  }

  /** Backend description for status lines and the panel. */
  /**
   * Backend description for status lines and the panel.
   *
   * `source` is always `json`: that is the canonical, reviewable base. The
   * `sqlite` backend only adds a derived read-only mirror for SQL tooling; it
   * never replaces JSON as the write or read source.
   */
  knowledgeBackendInfo() {
    this.knowledgeStore();
    return {
      source: 'json',
      backend: this.knowledgeBackend,
      sqlMirror: this.knowledgeBackend === 'sqlite',
      file: this.knowledgeBackend === 'sqlite' ? this.relative(this.knowledgeDbFile) : '',
      sqliteAvailable: sqliteAvailable(),
      fts5Available: fts5Available(),
      fts5Index: this.knowledgeBackend === 'sqlite' && this.knowledgeSql?.fts5 === true,
      error: this.knowledgeFallbackError,
    };
  }

  /** Normalize a stored JSON document or SQLite row into one shape. @param {any} data */
  normalizeStoredDoc(data) {
    const source = typeof data.source === 'string' ? data.source : 'unknown';
    const provenance = normalizeProvenance(data.provenance, source);
    const evidence = Array.isArray(data.evidence) ? data.evidence : [];
    // Explicit confirmation is its own fact, not a guess derived from source.
    // New documents write `confirmed`; documents confirmed before this field
    // existed are recognized by the user-confirm evidence they already carry.
    const confirmed = data.confirmed === true
      || /** @type {any[]} */ (evidence).some((item) => item && item.kind === 'user-confirm');
    const untraceable = normalizeSource(source) === 'unknown' && provenance === 'model';
    return {
      doc_id: data.doc_id,
      schema_version: Number.isInteger(data.schema_version) ? data.schema_version : SCHEMA_VERSION,
      text: data.text,
      // Legacy documents may carry a pre-taxonomy category; reading through
      // the normalizer keeps the corpus in one closed set.
      category: normalizeCategory(data.category),
      source,
      tags: Array.isArray(data.tags) ? /** @type {any[]} */ (data.tags).filter((tag) => typeof tag === 'string') : [],
      url: typeof data.url === 'string' ? data.url : '',
      confidence: typeof data.confidence === 'number' ? data.confidence : 0.8,
      provenance,
      confirmed,
      // Source inference may lower a model claim to unverified, but it can
      // never veto an explicit confirmation.
      verified: confirmed ? true : (untraceable ? false : (typeof data.verified === 'boolean' ? data.verified : provenance !== 'model')),
      evidence,
      changes: Array.isArray(data.changes) ? /** @type {any[]} */ (data.changes).filter((item) => item && typeof item === 'object') : [],
      created_at: typeof data.created_at === 'string' ? data.created_at : '',
      updated_at: typeof data.updated_at === 'string' ? data.updated_at : '',
      revision: Number.isInteger(data.revision) ? data.revision : 1,
      ...(Array.isArray(data.watch_paths)
        ? {
          watch_paths: /** @type {any[]} */ (data.watch_paths)
            .filter((/** @type {any} */ item) => typeof item === 'string')
            .slice(0, 8),
          watch_state: (Array.isArray(data.watch_state) ? /** @type {any[]} */ (data.watch_state) : [])
            .filter((/** @type {any} */ item) => item && typeof item.path === 'string')
            .slice(0, 8)
            .map((/** @type {any} */ item) => ({
              path: item.path,
              exists: item.exists === true,
              file: item.file === true,
              mtimeMs: Number(item.mtimeMs) || 0,
              size: Number(item.size) || 0,
            })),
          watch_checked_at: typeof data.watch_checked_at === 'string' ? data.watch_checked_at : '',
        }
        : {}),
      // TTL is derived from the stored score. The key only appears when a
      // deadline exists, so documents without TTL keep their previous shape.
      ...(typeof data.expires_at === 'string' && data.expires_at !== ''
        ? { expires_at: data.expires_at }
        : {}),
    };
  }

  /** POSIX-relative path used inside dedup ids and records. @param {any} file */
  relative(file) {
    return path.relative(this.root, file).split(path.sep).join('/');
  }

  // ---- staging -----------------------------------------------------------
}
