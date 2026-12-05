/**
 * Filesystem-backed three-layer memory store.
 *
 * Layout under the memory root:
 *
 *   staging/staging_<hour>.jsonl     append-only working log
 *   archive/<category>.jsonl         idempotent categorized archive
 *   snapshots/<name>_<ts>.json       exact state snapshots
 *   knowledge/<doc_id>.json          searchable knowledge documents
 *   decisions/<decision_id>.json     reviewed decisions
 *
 * The store is deliberately synchronous: files are small, tool calls are
 * already serialized, and synchronous code makes crash behavior easy to reason
 * about (append one line, then return).
 */

import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { noteMemoryRead, tagMemory } from './egress.js';
import { migrateStore } from './migrate.js';

import {
  CATEGORIES, CATEGORY_MAP, KINDS, RISKS, SCHEMA_VERSION, VERIFIES, appendJsonLine, countPhysicalLines, ensureDir, hash40, hourKey, listJsonFiles, listJsonlFiles, nowIso, pad, readJson, readJsonl, safeStem, writeJson, writeJsonl, withFileLock, withFileLockSync, redactDeep, redactSecrets, hardenTreePermissions, clip, BoundedCache, errorMessage } from './util.js';
import { USAGE_FILE, USAGE_MAX_ENTRIES, recencyWeight } from './usage.js';
import { search as searchDocs } from './retrieval.js';
import { importanceOf as computeImportance, expiresAtFor, isExpired } from './importance.js';
import { DECISION_ORIGIN, isAutoDecision } from './decision.js';
import { isAutoSnapshot } from './snapshot.js';
import {
  knowledgeDatabasePath,
  openKnowledgeDatabase,
  sqliteAvailable,
} from './knowledge-sqlite.js';
import {
  EXTRACTION_VERSION,
  candidatesFromDecision,
  candidatesFromRecord,
  candidatesFromTurn,
  findConflicts,
  findDuplicate,
  findDuplicateMatch,
  materialChange,
  knowledgeKey,
  normalizeCategory,
  normalizeKnowledge,
  normalizeProvenance,
  normalizeSource,
  normalizeText,
  withTokens,
} from './knowledge.js';

const START_MARKER = 'START_MARKER';

// Hard bound for per-turn instrumentation: one auto decision per turn adds up
// to thousands of files over a long-lived project, and the oldest ones are the
// least useful. Age retention still applies on top of this.
const AUTO_DECISION_MAX = 2000;
const ARCHIVE_ENTRY = 'ARCHIVE_ENTRY';

/**
 * Copy a knowledge file when `rename` cannot cross a file-system boundary.
 *
 * The archive lives under the same memory root in practice, but a symlinked or
 * mounted archive should degrade to copy+unlink instead of failing the sweep.
 * @param {string} from
 * @param {string} to
 */
function copyFilePreserving(from, to) {
  try {
    fs.copyFileSync(from, to);
    return true;
  } catch {
    return false;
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
function isPlainFileId(value) {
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
const cacheEpochs = new Map();
const ROOT_CACHE_MAX = 64;

/** Normalize a root for process-wide caches (Windows paths are case-insensitive).
 * @param {string} root */
function rootCacheKey(root) {
  const resolved = path.resolve(root);
  let canonical = resolved;
  try { canonical = fs.realpathSync.native(resolved); } catch { /* not created yet */ }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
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
function nextCreationTick(nowMs) {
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
function snapshotCreatedAt(data, fallback = 0) {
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
function compareSnapshots(left, right) {
  if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
  const leftId = String(left.data?.snapshot_id ?? path.basename(left.file, '.json'));
  const rightId = String(right.data?.snapshot_id ?? path.basename(right.file, '.json'));
  return leftId.localeCompare(rightId);
}

/** @param {Map<string, any>} map @param {string} key @param {any} value */
function setBoundedRoot(map, key, value) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= ROOT_CACHE_MAX) {
    const oldest = map.keys().next().value;
    if (typeof oldest === 'string') map.delete(oldest);
  }
  map.set(key, value);
}

/** @param {Map<string, any>} map @param {string} key */
function getFreshRoot(map, key) {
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
 * the file size as a cheap proxy for the parsed value; one oversized file (for
 * example a very large context archive) is parsed but not retained.
 */
const fileJsonCache = new BoundedCache({ maxEntries: 2000, maxBytes: 8 * 1024 * 1024 });
const fileJsonlCache = new BoundedCache({ maxEntries: 256, maxBytes: 16 * 1024 * 1024 });

/** Derived views are per root, also shared by every store instance. */
const rootViewCaches = new Map();

/** @param {string} root */
function rootViewCache(root) {
  let cache = getFreshRoot(rootViewCaches, root);
  if (!cache) {
    cache = {
      documents: null,
      knowledgeStats: null,
      search: new Map(),
      staging: null,
      archiveStats: null,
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
function freezeDocument(doc) {
  if (Array.isArray(doc.tags)) Object.freeze(doc.tags);
  if (Array.isArray(doc.evidence)) Object.freeze(doc.evidence);
  if (Array.isArray(doc.changes)) Object.freeze(doc.changes);
  return Object.freeze(doc);
}

export class MemoryStore {
  /**
   * @param {string} root - absolute memory directory.
   * @param {{maxContentChars?: number, maxSnapshotBytes?: number, defaultTopK?: number, [key: string]: any}} [options]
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
    this.defaultTopK = options.defaultTopK ?? 5;
    // Dual-channel recall: the semantic channel wins by relevance, the recency
    // channel keeps what the conversation just discussed in the result set.
    // 0 disables it (pure relevance), which is also the default for a bare
    // `new MemoryStore()` so benchmarks and unit tests stay deterministic.
    this.recencyWeight = Number.isFinite(options.recencyWeight) && options.recencyWeight >= 0
      ? options.recencyWeight : 0;
    this.recencyWindowHours = Number.isFinite(options.recencyWindowHours) && options.recencyWindowHours > 0
      ? options.recencyWindowHours : undefined;
    this.recencyGapFill = Number.isInteger(options.recencyGapFill) && options.recencyGapFill >= 0
      ? options.recencyGapFill : undefined;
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
    this.knowledgeBackend = options.knowledgeBackend === 'sqlite' && sqliteAvailable()
      ? 'sqlite'
      : 'json';
    this.knowledgeDbFile = knowledgeDatabasePath(this.root);
    this.knowledgeSql = null;
    this.knowledgeFallbackError = '';
    // Repeated readers (aim_search fan-out, panel /state, promote) call the
    // same layer several times per operation. Keep short-lived derived views
    // and a per-file parse cache; writes invalidate the affected view, and the
    // TTL bounds staleness for files edited outside the plugin.
    this._cacheTtlMs = Number.isFinite(options.cacheTtlMs) && options.cacheTtlMs >= 0
      ? options.cacheTtlMs
      : 1000;
    this._cacheKey = rootCacheKey(this.root);
    this._cache = rootViewCache(this._cacheKey);
    this._fileCache = fileJsonCache;
    this._jsonlCache = fileJsonlCache;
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
      return { mtimeMs: stat.mtimeMs, size: stat.size };
    } catch {
      return null;
    }
  }

  /** Parse a JSON file only when its mtime/size changed. @param {any} file */
  _readJsonCached(file) {
    const meta = this._statOf(file);
    if (meta === null) return null;
    const hit = this._fileCache.get(file);
    if (hit !== undefined && hit.mtimeMs === meta.mtimeMs && hit.size === meta.size) return hit.value;
    const value = readJson(file);
    this._fileCache.set(file, { ...meta, value }, meta.size);
    return value;
  }

  /** Parse a JSONL file only when its mtime/size changed. @param {any} file */
  _readJsonlCached(file) {
    const meta = this._statOf(file);
    if (meta === null) return [];
    const hit = this._jsonlCache.get(file);
    if (hit !== undefined && hit.mtimeMs === meta.mtimeMs && hit.size === meta.size) return hit.value;
    const value = readJsonl(file);
    this._jsonlCache.set(file, { ...meta, value }, meta.size);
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
    const docs = /** @type {any[]} */ (this._documentsCache.docs).filter((item) => item.doc_id !== doc.doc_id);
    docs.push(freezeDocument(this.normalizeStoredDoc(doc)));
    docs.sort((left, right) => String(right.updated_at).localeCompare(String(left.updated_at)));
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
    if (this.knowledgeBackend !== 'sqlite') return null;
    if (this.knowledgeSql) return this.knowledgeSql;
    try {
      this.knowledgeSql = openKnowledgeDatabase(this.root);
    } catch (error) {
      this.knowledgeBackend = 'json';
      this.knowledgeFallbackError = String(errorMessage(error));
      this.knowledgeSql = null;
      return null;
    }
    for (const file of listJsonFiles(this.knowledgeDir)) {
      if (path.basename(file) === path.basename(this.promotedLedgerFile)) continue;
      const data = readJson(file);
      if (!data || typeof data.doc_id !== 'string' || typeof data.text !== 'string') continue;
      // Rows already in SQL are newer than the JSON mirror; do not downgrade them.
      if (this.knowledgeSql.getById(data.doc_id)) continue;
      this.knowledgeSql.upsert(this.normalizeStoredDoc(data));
    }
    return this.knowledgeSql;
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

  /**
   * Append one working-log record.
   *
   * @param {{content: string, kind?: string, source?: string, risk?: string, verify?: string, [key: string]: any}} input
   * @returns {any} the stored record plus its resolved category.
   */
  stage(input) {
    this.init();
    // A pasted key must not become a permanent staging line.
    const content = this.redactText(input?.content ?? '');
    if (content.trim() === '') throw new Error('content 必须为非空字符串');
    if (content.length > this.maxContentChars) {
      throw new Error(`content 过长（${content.length} 字符，上限 ${this.maxContentChars}）`);
    }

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
    // The archive lock is separate: appendJsonLine still owns the file lock.
    const record = withFileLockSync(path.join(this.stagingDir, '.write.lock'), () => {
      const entryIndex = countPhysicalLines(file);
      const next = {
        dedup_id: hash40(`${sourceFile}\n${entryIndex}\n`),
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
        this._cache.archiveIds.set(target, { mtimeMs: meta.mtimeMs, size: meta.size, ids });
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
          mtimeMs: meta.mtimeMs,
          size: meta.size,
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
    if (hit && hit.mtimeMs === meta.mtimeMs && hit.size === meta.size) return hit.ids;
    const ids = new Set(
      /** @type {any[]} */ (this._readJsonlCached(file))
        .filter((row) => row.type !== START_MARKER && row.dedup_id)
        .map((row) => row.dedup_id),
    );
    this._cache.archiveIds.set(category, { mtimeMs: meta.mtimeMs, size: meta.size, ids });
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
    const rows = /** @type {any[]} */ (this._readJsonlCached(this.categoryFile(category)))
      .filter((row) => row.type !== START_MARKER);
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
    let names;
    try { names = fs.readdirSync(dir); } catch { return []; }
    const cutoff = Date.now() - days * 86400000;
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
    let removed = 0;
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
      if (!records.every((row) => row && typeof row.dedup_id === 'string' && archived.has(row.dedup_id))) continue;
      try {
        fs.rmSync(file);
        this._jsonlCache.delete(file);
        removed += 1;
      } catch {
        // A concurrent reader/writer keeps the file; retry on the next pass.
      }
    }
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
    let removed = 0;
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
        removed += 1;
      } catch {
        // Keep it and try again later.
      }
    }
    if (removed > 0) {
      this._bumpEpoch();
      this._invalidateContexts();
    }
    return removed;
  }

  /** Opt-in age retention for decision audit records. Default disabled. */
  pruneDecisions(days = this.decisionRetentionDays) {
    if (!(Number.isFinite(days) && days > 0)) return 0;
    const cutoff = Date.now() - days * 86400000;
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
  }

  /**
   * Age retention for auto-logged turn activity only (`decision_auto_*`).
   *
   * Those records are per-turn instrumentation, not review conclusions, so a
   * bounded default keeps the decision layer fast without touching the audit
   * trail written by `aim_decide` (that one stays in pruneDecisions, opt-in).
   */
  pruneAutoDecisions(days = this.autoDecisionRetentionDays, max = AUTO_DECISION_MAX) {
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

  /**
   * Store an exact state snapshot.
   *
   * @param {{name: string, state?: object, metadata?: any, [key: string]: any}} input
   */
  snapshot(input) {
    if (typeof input?.name !== 'string' || input.name.trim() === '') {
      throw new Error('name 必须为非空字符串');
    }
    const state = input.state ?? {};
    if (state === null || typeof state !== 'object' || Array.isArray(state)) {
      throw new Error('state 必须为对象');
    }
    const serialized = JSON.stringify(state);
    if (Buffer.byteLength(serialized, 'utf8') > this.maxSnapshotBytes) {
      throw new Error(`state 过大（上限 ${this.maxSnapshotBytes} 字节）`);
    }

    this.init();
    // One monotonically increasing tick per snapshot: the id must sort by
    // creation time on its own, because mtime is unusable on coarse filesystems
    // and the random suffix is not an ordering signal.
    const now = new Date(nextCreationTick(Date.now()));
    const timestamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
      + `_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const snapshotName = this.redactText(input.name);
    const baseId = `${safeStem(snapshotName, 'snapshot')}_${timestamp}`;
    // A random suffix makes the "choose an id" and "write the file" steps
    // collision-free without a lock: two processes snapshotting in the same
    // millisecond do not overwrite each other's restore point. It sits after the
    // millisecond segment, so it never decides which snapshot is the newest.
    const millisecond = String(now.getMilliseconds()).padStart(3, '0');
    const snapshotId = `${baseId}_${millisecond}_${randomUUID().slice(0, 8)}`;

    /** @type {any} */
    const data = {
      snapshot_id: snapshotId,
      name: snapshotName,
      timestamp: nowIso(now),
      state,
    };
    if (input.metadata && typeof input.metadata === 'object') data.metadata = input.metadata;
    // A snapshot is an exact restore point, but `state` is free-form and often
    // holds environment/config values. Redact it like every other layer; keep
    // the generated identity fields stable.
    if (this.redactSecrets) {
      Object.assign(data, this.redactValue(data));
      data.snapshot_id = snapshotId;
      data.name = snapshotName;
    }
    writeJson(path.join(this.snapshotDir, `${snapshotId}.json`), data);

    return {
      snapshot_id: snapshotId,
      name: snapshotName,
      timestamp: data.timestamp,
      state_size: serialized.length,
      file: this.relative(path.join(this.snapshotDir, `${snapshotId}.json`)),
    };
  }

  /** Look up a snapshot by exact id, then name, then id prefix. @param {any} idOrName */
  loadSnapshot(idOrName) {
    if (typeof idOrName !== 'string' || idOrName.trim() === '') return null;
    // Only an id shaped like a file stem may hit the exact-path fast path.
    // Lateral names (`../knowledge/x`) are still usable as a by-name lookup
    // below, but never as a path.
    const exact = isPlainFileId(idOrName)
      ? readJson(path.join(this.snapshotDir, `${idOrName}.json`))
      : null;
    if (exact) return exact;

    let byName = null;
    let byPrefix = null;
    for (const file of listJsonFiles(this.snapshotDir)) {
      const data = readJson(file);
      if (!data) continue;
      let mtime;
      try { mtime = fs.statSync(file).mtimeMs; } catch { continue; }
      const row = { data, file, createdAt: snapshotCreatedAt(data, mtime) };
      if (data.name === idOrName && (!byName || compareSnapshots(row, byName) > 0)) {
        byName = row;
      }
      if (typeof data.snapshot_id === 'string' && data.snapshot_id.startsWith(idOrName)
        && (!byPrefix || compareSnapshots(row, byPrefix) > 0)) {
        byPrefix = row;
      }
    }
    const chosen = byName ?? byPrefix;
    return chosen ? chosen.data : null;
  }

  /** Restore the `state` object from a snapshot, or null. @param {any} idOrName */
  restoreSnapshot(idOrName) {
    const data = this.loadSnapshot(idOrName);
    return data ? data.state : null;
  }

  /** Snapshot metadata, oldest first. */
  listSnapshots() {
    const rows = [];
    for (const file of listJsonFiles(this.snapshotDir)) {
      const data = readJson(file);
      if (!data) continue;
      let mtime;
      try { mtime = fs.statSync(file).mtimeMs; } catch { continue; }
      rows.push({
        data,
        file,
        createdAt: snapshotCreatedAt(data, mtime),
      });
    }
    rows.sort(compareSnapshots);
    return rows.map(({ data, file, createdAt: _createdAt }) => ({
      snapshot_id: data.snapshot_id ?? path.basename(file, '.json'),
      name: data.name ?? '',
      timestamp: data.timestamp ?? '',
      state_size: JSON.stringify(data.state ?? {}).length,
    }));
  }

  /**
   * Delete one snapshot file by exact id, name or id prefix.
   *
   * Automatic retention uses this for near-duplicate pruning. It never touches
   * context archives (`contexts/`) or other layers.
   * @param {any} idOrName
   */
  removeSnapshot(idOrName) {
    const data = this.loadSnapshot(idOrName);
    if (!data || typeof data.snapshot_id !== 'string') return false;
    // The record's own id is untrusted too: a crafted file must not turn a
    // delete into a path outside `snapshots/`.
    if (!isPlainFileId(data.snapshot_id)) return false;
    const file = path.join(this.snapshotDir, `${data.snapshot_id}.json`);
    if (!fs.existsSync(file)) return false;
    fs.rmSync(file);
    return true;
  }

  // ---- knowledge ---------------------------------------------------------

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
   * Record that this conversation used the given knowledge documents now.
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
        usage[docId] = {
          at,
          count: (Number.isInteger(previous?.count) ? previous.count : 0) + 1,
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

  /** @param {any} input @param {any} [options] */
  _rememberLocked(input, options = /** @type {any} */ ({})) {
    const doc = normalizeKnowledge(input);
    if (this.redactSecrets) doc.doc_id = this.redactText(doc.doc_id);
    // Knowledge is the most exported layer (JSON/Markdown/SQLite/MCP); scrub
    // credentials before they ever reach the doc text.
    doc.text = this.redactText(doc.text);
    const incomingText = doc.text;
    if (doc.text.length > this.maxContentChars) {
      throw new Error(`text 过长（${doc.text.length} 字符，上限 ${this.maxContentChars}）`);
    }

    this.init();
    const existingDocs = withTokens(this.documents());
    // A caller-supplied doc_id is a naming convenience, not a second dedupe
    // namespace. The same text under a different custom id must land in the
    // existing document. An id that is already taken by different text is an
    // explicit rewrite target: it is never silently written over, but it may be
    // overwritten with `confirm: true`.
    const explicitId = typeof input?.doc_id === 'string' ? input.doc_id.trim() : '';
    const explicitDoc = explicitId === ''
      ? null
      : existingDocs.find((item) => item.doc_id === explicitId) ?? null;
    const duplicateMatch = findDuplicateMatch(doc.text, existingDocs);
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
      const conflicts = findConflicts(doc.text, existingDocs);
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
    const file = path.join(this.knowledgeDir, `${safeStem(doc.doc_id, 'doc')}.json`);
    const sqlite = this.knowledgeStore();
    const previous = (sqlite ? sqlite.getById(doc.doc_id) : null) ?? readJson(file);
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
    // Tags, url and evidence are caller-supplied too (tool, panel and MCP all
    // accept them), so the whole record is redacted at the write boundary, not
    // just the sentence. doc_id stays stable: it is identity, not content.
    if (this.redactSecrets) {
      Object.assign(data, this.redactValue(data));
      data.doc_id = doc.doc_id;
    }
    writeJson(file, data);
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
    // a mirror so switching back to the JSON backend loses nothing.
    sqlite?.upsert(data);
    return {
      ...data,
      merged: Boolean(previous),
      preserved_text: preservedText === true,
      file: this.relative(file),
    };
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
    if (this._cacheFresh(this._documentsCache)) return this._documentsCache.docs.slice();
    const docs = [];
    for (const file of listJsonFiles(this.knowledgeDir)) {
      if (path.basename(file) === path.basename(this.promotedLedgerFile)) continue;
      const data = this._readJsonCached(file);
      if (!data || typeof data.doc_id !== 'string' || typeof data.text !== 'string') continue;
      docs.push(freezeDocument(this.normalizeStoredDoc(data)));
    }
    docs.sort((left, right) => String(right.updated_at).localeCompare(String(left.updated_at)));
    this._documentsCache = { at: Date.now(), epoch: this._epoch(), docs };
    return docs.slice();
  }

  /** Set of doc ids this store owns, cached with the documents() cache. */
  _ownedDocIds() {
    const cache = this._documentsCache;
    if (this._cacheFresh(cache) && cache.ids) return cache.ids;
    const ids = new Set(/** @type {any[]} */ (this.documents()).map((doc) => doc.doc_id));
    if (this._cacheFresh(cache)) cache.ids = ids;
    return ids;
  }

  /** Search knowledge documents; see `retrieval.search`. @param {any} query @param {any} [options] */
  search(query, options = /** @type {any} */ ({})) {
    // Reading the store marks the current tool invocation so the exit wrapper
    // can wrap a long result that forgot its explicit boundary.
    noteMemoryRead();
    const topK = options.topK ?? this.defaultTopK;
    const mode = options.mode ?? 'hybrid';
    const category = options.category ?? null;
    const detail = options.detail === 'full' ? 'full' : 'summary';
    const cacheMode = ['auto', 'library', 'document'].includes(options.cacheMode)
      ? options.cacheMode : 'auto';
    const key = JSON.stringify([query, topK, mode, category, detail, cacheMode,
      this.recencyWeight, this.recencyWindowHours, this.recencyGapFill]);
    const cached = this._searchCache.get(key);
    if (cached && this._cacheFresh(cached)) return this._taggedHits(cached.hits.slice(), options);
    const docs = this.documents();
    const hits = searchDocs(docs, query, {
      topK: topK * (this.ttlDays > 0 ? 2 : 1), category, mode, detail, cacheMode,
      cacheScope: this.root, trustedRevision: true,
      recencyWeight: options.recencyWeight ?? this.recencyWeight,
      recencyWindowHours: options.recencyWindowHours ?? this.recencyWindowHours,
      recencyGapFill: options.recencyGapFill ?? this.recencyGapFill,
    });
    // Importance and TTL are knowledge-layer concerns: the retrieval module
    // scores relevance, this layer knows what the document is worth and whether
    // it has outlived its lifetime. Expired documents stay readable (nothing is
    // hidden silently) but rank below fresh ones; `sweepExpired` is what moves
    // them to the archive, and only when asked to.
    const now = Date.now();
    const usage = this.knowledgeUsage();
    const byId = new Map(/** @type {any[]} */ (docs).map((doc) => [doc.doc_id, doc]));
    const annotated = hits.map((hit) => {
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
    this._searchCache.set(key, { at: Date.now(), epoch: this._epoch(), hits: annotated });
    if (this._searchCache.size > 16) {
      this._searchCache.delete(this._searchCache.keys().next().value);
    }
    return this._taggedHits(annotated.slice(), options);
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
      const file = path.join(this.knowledgeDir, `${safeStem(row.doc_id, 'doc')}.json`);
      if (!fs.existsSync(file)) continue;
      const target = path.join(archiveDir, `${row.doc_id}.json`);
      try {
        fs.renameSync(file, target);
      } catch {
        // A different volume cannot be renamed across; copy + unlink keeps the
        // body, and a failed copy aborts this row instead of losing it.
        if (!copyFilePreserving(file, target)) continue;
        fs.rmSync(file, { force: true });
      }
      const sqlite = this.knowledgeStore();
      if (sqlite) sqlite.remove?.(row.doc_id);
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
    const archiveDir = path.join(this.archiveDir, 'knowledge-expired');
    if (!fs.existsSync(archiveDir)) return { ok: true, dryRun: false, restored: 0, doc_ids: [] };
    /** @type {string[]} */
    const restored = [];
    for (const file of listJsonFiles(archiveDir)) {
      const data = readJson(file);
      if (!data || typeof data.doc_id !== 'string') continue;
      const target = path.join(this.knowledgeDir, `${safeStem(data.doc_id, 'doc')}.json`);
      if (fs.existsSync(target)) continue;
      try {
        fs.renameSync(file, target);
      } catch {
        if (!copyFilePreserving(file, target)) continue;
        fs.rmSync(file, { force: true });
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

  /** @param {any} idOrPrefix */
  _verifyKnowledgeLocked(idOrPrefix) {
    const value = String(idOrPrefix ?? '').trim();
    if (value === '') return { verified: false, reason: '需要 doc_id' };
    let docId;
    let file = path.join(this.knowledgeDir, `${safeStem(value, 'doc')}.json`);
    if (fs.existsSync(file)) {
      docId = value;
    } else {
      const matches = /** @type {any[]} */ (this.documents()).filter((doc) => doc.doc_id.startsWith(value));
      if (matches.length === 0) return { verified: false, reason: `未找到知识：${value}` };
      if (matches.length > 1) {
        return { verified: false, reason: `${value} 命中 ${matches.length} 篇，请给出更完整的 id` };
      }
      docId = matches[0].doc_id;
      file = path.join(this.knowledgeDir, `${safeStem(docId, 'doc')}.json`);
    }
    const current = this._readJsonCached(file);
    if (!current || typeof current.doc_id !== 'string') {
      return { verified: false, reason: `未找到知识：${docId}` };
    }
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
    writeJson(file, updated);
    this._bumpEpoch();
    this._rememberInDocumentsCache(updated);
    this._knowledgeStatsCache = null;
    this._pendingKnowledgeCache = null;
    this._pendingPromotionsCache = null;
    const sqlite = this.knowledgeStore();
    if (sqlite) sqlite.upsert(this.normalizeStoredDoc(updated));
    return { verified: true, doc_id: docId, already: false };
  }

  /** Run a knowledge read-modify-write under one per-store lock. @param {() => any} fn */
  _withKnowledgeLock(fn) {
    this.init();
    return withFileLockSync(path.join(this.knowledgeDir, '.write.lock'), fn, {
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
  unverifyKnowledge(idOrPrefix) {
    return this._withKnowledgeLock(() => this._unverifyKnowledgeLocked(idOrPrefix));
  }

  /** @param {any} idOrPrefix */
  _unverifyKnowledgeLocked(idOrPrefix) {
    const value = String(idOrPrefix ?? '').trim();
    if (value === '') return { verified: true, reason: '需要 doc_id' };
    let docId;
    let file = path.join(this.knowledgeDir, `${safeStem(value, 'doc')}.json`);
    if (fs.existsSync(file)) {
      docId = value;
    } else {
      const matches = /** @type {any[]} */ (this.documents()).filter((doc) => doc.doc_id.startsWith(value));
      if (matches.length !== 1) return { verified: true, reason: `未找到唯一知识：${value}` };
      docId = matches[0].doc_id;
      file = path.join(this.knowledgeDir, `${safeStem(docId, 'doc')}.json`);
    }
    const current = this._readJsonCached(file);
    if (!current || typeof current.doc_id !== 'string') {
      return { verified: true, reason: `未找到知识：${docId}` };
    }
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
    writeJson(file, updated);
    this._bumpEpoch();
    this._rememberInDocumentsCache(updated);
    this._knowledgeStatsCache = null;
    this._pendingKnowledgeCache = null;
    this._pendingPromotionsCache = null;
    const sqlite = this.knowledgeStore?.();
    if (sqlite) sqlite.upsert(this.normalizeStoredDoc(updated));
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

  /** @param {any} idOrPrefix */
  _forgetKnowledgeLocked(idOrPrefix) {
    const value = String(idOrPrefix ?? '').trim();
    if (value === '') return { deleted: false, reason: '需要 doc_id' };
    const remove = (/** @type {any} */ docId) => {
      const file = path.join(this.knowledgeDir, `${safeStem(docId, 'doc')}.json`);
      if (fs.existsSync(file)) fs.rmSync(file);
      this._fileCache.delete(file);
      this._bumpEpoch();
      this._removeFromDocumentsCache(docId);
      this._knowledgeStatsCache = null;
      this._pendingKnowledgeCache = null;
      this._pendingPromotionsCache = null;
      const sqlite = this.knowledgeStore();
      if (sqlite) sqlite.remove(docId);
      // Drop its recency entry too, so a forgotten document cannot rank.
      this._removeKnowledgeUsage(docId);
      // Forget the mining ledger entry too, so a corrected extraction can
      // re-mine the same layer item instead of being blocked forever. The
      // merge happens under the ledger lock, not under the knowledge lock.
      this._removePromotedForDoc(docId);
      this._bumpEpoch();
      this._promotedLedgerCache = null;
    };
    const direct = path.join(this.knowledgeDir, `${safeStem(value, 'doc')}.json`);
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
    let next;
    withFileLockSync(this.knowledgePendingFile, () => {
      // The queue is written by mining, confirmation and the panel; read it
      // inside the lock so a concurrent writer's item is not dropped.
      const data = readJson(this.knowledgePendingFile);
      const items = /** @type {any[]} */ (data && Array.isArray(data.items) ? data.items : []);
      const existing = items.find((row) => row.pending_id === pendingId);
      next = {
        pending_id: pendingId,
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

  /** Drop a proposal once the user confirms (or deletes) the target fact. @param {any} target @param {any} text */
  clearPendingPromotionFor(target, text) {
    let removed = 0;
    withFileLockSync(this.knowledgePendingFile, () => {
      const data = readJson(this.knowledgePendingFile);
      const items = /** @type {any[]} */ (data && Array.isArray(data.items) ? data.items : []);
      const kept = items.filter((row) => !(row.update_of === target && row.text === text));
      removed = items.length - kept.length;
      if (removed > 0) {
        writeJson(this.knowledgePendingFile, {
          version: 1,
          updated_at: nowIso(),
          items: kept,
        }, { durable: false });
      }
    });
    if (removed > 0) {
      this._bumpEpoch();
      this._pendingPromotionsCache = null;
      this._knowledgeStatsCache = null;
    }
    return removed;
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
   * @param {{dryRun?: boolean, limit?: number, [key: string]: any}} [options]
   * @returns {{dryRun: boolean, scanned: any, added: any[], merged: any[],
   *   pending: any[], skipped: number, skippedUnverified?: any, remaining: number, [key: string]: any}}
   */
  promoteKnowledge(options = /** @type {any} */ ({})) {
    const dryRun = options.dryRun === true;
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

      // Mining may support an existing fact, but it may not rewrite it. A
      // material change comes back as `needs_confirm`; report it in `pending`
      // for the caller to confirm, and leave the source ref unconsumed so a
      // later review still sees it. Nothing is queued in pending/ anymore.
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
      skipped,
      skippedUnverified,
      remaining: Math.max(0, fresh.length - processedRefs.size),
    };
  }

  // ---- decisions ---------------------------------------------------------

  /** Persist one decision review record. @param {any} result */
  recordDecision(result) {
    this.init();
    const file = path.join(this.decisionDir, `${safeStem(result.decision_id, 'decision')}.json`);
    // Stamp the type here so every persisted decision carries it, whatever path
    // produced it. `aim_decide` conclusions are reviews; the turn logger passes
    // its own `origin: 'auto'` and keeps it.
    const record = {
      origin: DECISION_ORIGIN.REVIEW,
      record_type: 'review',
      ...result,
    };
    // Decisions quote command lines and reasoning; scrub secrets the same way
    // as the other persisted layers.
    writeJson(file, this.redactValue(record));
    // Only the decision views depend on this file. Bumping the global epoch
    // here made every auto-logged turn invalidate the knowledge/staging views
    // too, so the next status re-scanned layers that had not changed.
    this._invalidateDecisions();
    return { file: this.relative(file) };
  }

  /** `{outcome: count}` and totals, split by origin. */
  decisionStats() {
    if (this._cacheFresh(this._decisionsCache?.stats)) {
      return { ...this._decisionsCache.stats.value };
    }
    /** @type {Record<string, number>} */
    const byOutcome = {};
    const byOrigin = { review: 0, auto: 0 };
    let total = 0;
    for (const file of listJsonFiles(this.decisionDir)) {
      const data = this._readJsonCached(file);
      if (!data || typeof data.outcome !== 'string') continue;
      total += 1;
      byOutcome[data.outcome] = (byOutcome[data.outcome] ?? 0) + 1;
      byOrigin[isAutoDecision(data) ? 'auto' : 'review'] += 1;
    }
    const value = { total, byOutcome, byOrigin };
    this._decisionsCache = { ...(this._decisionsCache ?? {}), stats: { at: Date.now(), epoch: this._epoch(), value } };
    return { ...value };
  }

  /**
   * Recent decision records, newest first.
   *
   * Reviews are the default view: the per-turn activity log is instrumentation,
   * not a conclusion, and every caller that asked for "decisions" wanted the
   * reviews. Pass `includeAuto` to see both; `onlyAuto` for the log alone.
   *
   * @param {number} [limit]
   * @param {{includeAuto?: boolean, onlyAuto?: boolean}} [options]
   */
  decisionRecords(limit = 100, options = {}) {
    const includeAuto = options.includeAuto === true;
    const onlyAuto = options.onlyAuto === true;
    const cache = this._decisionsCache?.rows;
    if (cache && cache.limit >= limit && cache.includeAuto === includeAuto
      && cache.onlyAuto === onlyAuto && this._cacheFresh(cache)) {
      return cache.rows.slice(0, limit);
    }
    const rows = [];
    for (const file of listJsonFiles(this.decisionDir)) {
      const data = this._readJsonCached(file);
      if (!data || typeof data.decision_id !== 'string') continue;
      const auto = isAutoDecision(data);
      if (!includeAuto && !onlyAuto && auto) continue;
      if (onlyAuto && !auto) continue;
      rows.push({
        decision_id: data.decision_id,
        decision: data.decision,
        kind: typeof data.kind === 'string' ? data.kind : 'review',
        origin: auto ? DECISION_ORIGIN.AUTO : DECISION_ORIGIN.REVIEW,
        risk_level: data.risk_level,
        outcome: data.outcome,
        approved: data.approved === true,
        reviewed: data.reviewed === true,
        irreversible: typeof data.irreversible === 'boolean' ? data.irreversible : null,
        recoverable_via: typeof data.recoverable_via === 'string' ? data.recoverable_via : '',
        thesis: data.thesis,
        antithesis: data.antithesis,
        reason: data.reason,
        timestamp: data.timestamp,
      });
    }
    rows.sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
    this._decisionsCache = {
      ...(this._decisionsCache ?? {}),
      rows: { at: Date.now(), epoch: this._epoch(), limit, includeAuto, onlyAuto, rows },
    };
    return rows.slice(0, limit);
  }

  // ---- contexts (archived conversation windows) -------------------------

  /**
   * Store one archived conversation window.
   *
   * @param {{label?: string, sessionId?: string, turnFrom: number, turnTo: number,
   *   turns: Array<object>, text: string, chars: number, [key: string]: any}} input
   */
  saveContext(input) {
    this.init();
    // Same reason as snapshots: `created_at` is what `listContexts` sorts by and
    // what an id-prefix restore resolves ties with, so it must not repeat.
    const now = new Date(nextCreationTick(Date.now()));
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
      + `_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    let contextId = `context_${stamp}_${Math.random().toString(16).slice(2, 6)}`;
    while (fs.existsSync(path.join(this.contextDir, `${contextId}.json`))) {
      contextId = `context_${stamp}_${Math.random().toString(16).slice(2, 6)}`;
    }

    /** @type {any} */
    const record = {
      context_id: contextId,
      label: typeof input.label === 'string' && input.label.trim() !== '' ? input.label.trim() : 'manual',
      session_id: typeof input.sessionId === 'string' ? input.sessionId : '',
      created_at: nowIso(now),
      turn_from: input.turnFrom,
      turn_to: input.turnTo,
      turn_count: Array.isArray(input.turns) ? input.turns.length : 0,
      chars: input.chars ?? 0,
      turns: this.redactValue(Array.isArray(input.turns) ? input.turns : []),
      text: this.redactText(input.text ?? ''),
    };
    // Raw event rows preserve the original event payloads, including
    // tool/call arguments and developer messages. The rendered `turns`/`text`
    // fields are display-shaped; restore applies its own budget and tool-result
    // cap when reading these rows.
    if (Array.isArray(input.raw_events) && input.raw_events.length > 0) {
      // Conversation archives hold whatever was pasted into the chat; redact
      // the deep copy so restore shows [REDACTED:...] instead of the secret.
      record.raw_events = this.redactValue(input.raw_events);
    }
    if (typeof input.model_summary === 'string' && input.model_summary.trim() !== '') {
      record.model_summary = input.model_summary.trim();
    }
    // The summary and label are frequently copied from the last user message,
    // which is exactly where a pasted key lives. Redact the whole record so the
    // fields added outside the turns/text paths cannot bypass the boundary.
    if (this.redactSecrets) {
      Object.assign(record, this.redactValue(record));
      record.context_id = contextId;
    }
    writeJson(path.join(this.contextDir, `${contextId}.json`), record);
    this._bumpEpoch();
    this._invalidateContexts();
    return {
      context_id: record.context_id,
      label: record.label,
      created_at: record.created_at,
      turn_from: record.turn_from,
      turn_to: record.turn_to,
      turn_count: record.turn_count,
      chars: record.chars,
      file: this.relative(path.join(this.contextDir, `${contextId}.json`)),
    };
  }

  /** Context archive metadata, newest first. */
  listContexts() {
    if (this._cacheFresh(this._contextsCache)) return this._contextsCache.rows.slice();
    const rows = [];
    for (const file of listJsonFiles(this.contextDir)) {
      const data = this._readJsonCached(file);
      if (!data || typeof data.context_id !== 'string') continue;
      rows.push({
        context_id: data.context_id,
        label: data.label ?? '',
        session_id: data.session_id ?? '',
        created_at: data.created_at ?? '',
        turn_from: data.turn_from ?? 0,
        turn_to: data.turn_to ?? 0,
        turn_count: data.turn_count ?? 0,
        chars: data.chars ?? 0,
        // The panel renders the archived text inside a collapsible row, so the
        // list carries a capped copy; the full text stays in contexts/<id>.json.
        text: typeof data.text === 'string' ? data.text.slice(0, 6000) : '',
        model_summary: typeof data.model_summary === 'string' ? data.model_summary.slice(0, 600) : '',
      });
    }
    rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    this._contextsCache = { at: Date.now(), epoch: this._epoch(), rows };
    return rows.slice();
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
  loadContext(idOrPrefix) {    const value = String(idOrPrefix ?? '').trim();
    if (value === '') return null;
    const exact = isPlainFileId(value)
      ? this._readJsonCached(path.join(this.contextDir, `${value}.json`))
      : null;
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

  /** Record the last compaction attempt so the panel and status can show it. @param {any} input */
  writeCompactionStatus(input) {
    this.init();
    writeJson(this.compactionStatusFile, { at: nowIso(), ...input }, { durable: false });
  }

  /** Last compaction attempt, or null when none has run. */
  readCompactionStatus() {
    return readJson(this.compactionStatusFile);
  }

  // ---- overview ----------------------------------------------------------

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
      },
      decisions,
      contexts: this.listContexts().length,
      recent,
    };
  }
}
