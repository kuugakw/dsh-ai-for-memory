/**
 * MemoryStore context layer.
 *
 * Methods for the context layer, mixed into the store through inheritance
 * (see store.js for the final class).
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { hash40, listJsonFiles, nowIso, pad, readJson, redactDeep, writeJson, errorCode, errorMessage, withFileLock, withFileLockSync, tryFileLockSync } from './util.js';
import { isAutoSnapshot } from './snapshot.js';
import { estimateHotBytes, hotDataCache, isPlainFileId, nextCreationTick } from './store-core.js';
import { MemoryStoreSnapshot } from './store-snapshot.js';
import { fitRawEvents } from './context.js';
import { search as searchDocs } from './retrieval.js';
import { RETRIEVAL_DEFAULTS } from './retrieval-defaults.js';
import { WORKER_POLICY } from './worker-policy.js';
import { mapLimit } from './parallel.js';
import { parseJsonTextsOnWorker } from './cpu-pool.js';
import { normalizeWorkState } from './work-state.js';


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

/** Hard cap for the episodic search index; newest episodes win. */
export const EPISODE_MAX_DOCS = 4000;

/** Internal metadata attached to one save result, never serialized. */
const CONTEXT_SAVE_META = Symbol('contextSaveMeta');

/**
 * Characters of the archive body a listing row carries.
 *
 * A row is rendered by the panel and by `context_list`, never fed back into a
 * request, so a preview is enough. The full body is read by `loadContext`.
 */
export const CONTEXT_LIST_TEXT_CHARS = 1200;

/**
 * Turn a stored context archive into searchable episode documents.
 *
 * Kept as a pure function so the per-archive hot cache can reuse the result
 * without touching the store.
 *
 * @param {any} record
 * @returns {any[]}
 */
function episodeDocsOf(record) {
  /** @type {any[]} */
  const docs = [];
  const turns = Array.isArray(record?.turns) ? record.turns : [];
  if (turns.length === 0) {
    if (typeof record?.text === 'string' && record.text.trim() !== '') {
      docs.push({
        doc_id: `${record.context_id}#text`,
        text: record.text,
        category: 'context',
        source: 'context',
        updated_at: record.created_at ?? '',
        kind: 'context',
        context_id: record.context_id,
        turn: 0,
        session_id: record.session_id ?? '',
        label: record.label ?? '',
        created_at: record.created_at ?? '',
        turn_from: record.turn_from ?? 0,
        turn_to: record.turn_to ?? 0,
      });
    }
    return docs;
  }
  for (const turn of turns) {
    const rendered = [
      turn?.user ? `[用户] ${String(turn.user)}` : '',
      turn?.assistant ? `[助手] ${String(turn.assistant)}` : '',
      !turn?.user && !turn?.assistant && turn?.text ? String(turn.text) : '',
    ].filter(Boolean).join('\n');
    if (rendered.trim() === '') continue;
    docs.push({
      doc_id: `${record.context_id}#turn${turn.turn ?? 0}`,
      text: rendered,
      category: 'context',
      source: 'context',
      updated_at: record.created_at ?? '',
      kind: 'context',
      context_id: record.context_id,
      turn: Number.isInteger(turn.turn) ? turn.turn : 0,
      session_id: record.session_id ?? '',
      label: record.label ?? '',
      created_at: record.created_at ?? '',
      turn_from: record.turn_from ?? 0,
      turn_to: record.turn_to ?? 0,
    });
  }
  return docs;
}

/**
 * A step-level pressure reset can produce an archive with no complete turns and
 * no text; its raw events are only the clear notices that later resets wrote.
 * Such a shell has nothing to restore. Archives that still contain tool calls
 * or developer messages are deliberately kept, even when turn_count is 0.
 *
 * @param {any} record
 * @returns {boolean}
 */
function isEmptyContextShell(record) {
  if (!record) return false;
  if (Array.isArray(record.turns) && record.turns.length > 0) return false;
  if (Number(record.turn_count ?? 0) > 0 || Number(record.chars ?? 0) > 0) return false;
  const text = String(record.text ?? '').trim();
  // Never treat unknown body text as disposable. The only text a shell may
  // carry is the partial-reset placeholder.
  if (text !== '' && !/^（第 \d+ 轮进行中/.test(text)) return false;
  const raw = Array.isArray(record.raw_events) ? record.raw_events : [];
  if (raw.length === 0) return true;
  return raw.every((/** @type {any} */ event) => event?.type === 'user/message'
    && event?.data?.source?.kind === 'ai-for-memory');
}

export class MemoryStoreContext extends MemoryStoreSnapshot {
  /**
   * `session|turnFrom|turnTo` -> the archive that owns that window, or `null`
   * until the first archive write loads it (see `_loadContextRanges`).
   *
   * @type {Record<string, any> | null}
   */
  _contextRanges = null;
  /** Directory/aggregate identity when the in-process range cache was loaded. @type {{dirMtimeMs:number|null,dirCtimeMs:number|null,dirIno:number|null,rootMtimeMs:number|null,rootCtimeMs:number|null,rootIno:number|null}|null} */
  _contextRangesMeta = null;

  /**
   * Index of `session|turnFrom|turnTo` → the one archive that owns that window.
   *
   * A window that is cleared again must update its archive instead of writing a
   * new one: a long task re-enters the same range many times as it grows, and
   * one file per reset turns a single conversation into thousands of near copies
   * (hundreds of megabytes) that every listing has to parse.
   *
   * @returns {string}
   */
  contextRangesFile() {
    return path.join(this.root, 'context-ranges.json');
  }

  /**
   * Metadata sidecar for the archive directory: `{version, files: {name: row}}`.
   *
   * It is a cache, never a source of truth — every entry is validated by the
   * file's mtime + size, so a stale entry only costs one re-parse.
   * @returns {string}
   */
  contextIndexFile() {
    return path.join(this.root, 'context-index.json');
  }

  /** Per-session range shards; the legacy root file is only an aggregate. */
  contextRangesDir() {
    return path.join(this.root, 'context-ranges.d');
  }

  /** Per-session metadata-index shards. */
  contextIndexDir() {
    return path.join(this.root, 'context-index.d');
  }

  /** @param {string} sessionId */
  contextShardKey(sessionId) {
    return hash40(sessionId || 'shared').slice(0, 16);
  }

  /** @param {string} sessionId */
  contextRangesShardFile(sessionId) {
    return path.join(this.contextRangesDir(), `${this.contextShardKey(sessionId)}.json`);
  }

  /** @param {string} sessionId */
  contextIndexShardFile(sessionId) {
    return path.join(this.contextIndexDir(), `${this.contextShardKey(sessionId)}.json`);
  }

  /** Merged ranges: legacy root file + every per-session shard. */
  contextRanges() {
    return this._loadContextRanges();
  }

  /** @returns {{dirMtimeMs:number|null,dirCtimeMs:number|null,dirIno:number|null,rootMtimeMs:number|null,rootCtimeMs:number|null,rootIno:number|null}} */
  _contextRangesMetaOf() {
    /** @type {{mtimeMs:number|null,ctimeMs:number|null,ino:number|null}} */
    const dir = { mtimeMs: null, ctimeMs: null, ino: null };
    /** @type {{mtimeMs:number|null,ctimeMs:number|null,ino:number|null}} */
    const root = { mtimeMs: null, ctimeMs: null, ino: null };
    try {
      const stat = fs.statSync(this.contextRangesDir());
      dir.mtimeMs = stat.mtimeMs;
      dir.ctimeMs = stat.ctimeMs;
      dir.ino = Number(stat.ino);
    } catch { /* no shards */ }
    try {
      const stat = fs.statSync(this.contextRangesFile());
      root.mtimeMs = stat.mtimeMs;
      root.ctimeMs = stat.ctimeMs;
      root.ino = Number(stat.ino);
    } catch { /* no aggregate */ }
    return {
      dirMtimeMs: dir.mtimeMs,
      dirCtimeMs: dir.ctimeMs,
      dirIno: dir.ino,
      rootMtimeMs: root.mtimeMs,
      rootCtimeMs: root.ctimeMs,
      rootIno: root.ino,
    };
  }

  /** A per-session save writes both its shard and the aggregate; any identity field changing is enough. */
  _contextRangesMetaFresh() {
    const current = this._contextRangesMetaOf();
    const cached = this._contextRangesMeta;
    return cached !== null
      && current.dirMtimeMs === cached.dirMtimeMs
      && current.dirCtimeMs === cached.dirCtimeMs
      && current.dirIno === cached.dirIno
      && current.rootMtimeMs === cached.rootMtimeMs
      && current.rootCtimeMs === cached.rootCtimeMs
      && current.rootIno === cached.rootIno;
  }

  /** @type {{version: number, files: Record<string, any>} | null} */
  _contextIndex = null;

  /**
   * Metadata of one archive, read from the file head only.
   *
   * `saveContext` writes every metadata field before `turns`/`text`/`raw_events`,
   * so the first 8 KiB of a 20 MB archive carries the whole header. The rebuild
   * path must not parse bodies: on this machine 208 archives hold 155 MB, and
   * doing that on the first save after an upgrade blocks a pre-step reset for
   * tens of seconds.
   *
   * @param {string} file
   * @returns {Record<string, any> | null}
   */
  _contextHeadOf(file) {
    let head = '';
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.allocUnsafe(8192);
        const read = fs.readSync(fd, buf, 0, buf.length, 0);
        head = buf.subarray(0, read).toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return null;
    }
    /** @param {string} name */
    const field = (name) => {
      const match = new RegExp(`"${name}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*"|-?\\d+(?:\\.\\d+)?|null|true|false)`)
        .exec(head);
      if (!match) return null;
      try {
        return JSON.parse(match[1]);
      } catch {
        return null;
      }
    };
    const id = field('context_id');
    if (typeof id !== 'string') return null;
    const from = Number(field('turn_from'));
    const to = Number(field('turn_to'));
    return {
      context_id: id,
      session_id: typeof field('session_id') === 'string' ? field('session_id') : '',
      label: typeof field('label') === 'string' ? field('label') : '',
      created_at: typeof field('created_at') === 'string' ? field('created_at') : '',
      turn_from: Number.isFinite(from) ? from : null,
      turn_to: Number.isFinite(to) ? to : null,
      turn_count: Number(field('turn_count')) || 0,
      chars: Number(field('chars')) || 0,
    };
  }

  /**
   * Rebuild `context-ranges.json` from the archives on disk, reading headers only.
   *
   * The newest archive of a window wins: it is the copy a later reset keeps
   * updating, and the older ones are the near-duplicates `scripts/dedupe-contexts.mjs`
   * removes.
   * @returns {number} number of windows indexed
   */
  rebuildContextRanges() {
    /** @type {Record<string, any>} */
    const ranges = {};
    for (const file of listJsonFiles(this.contextDir)) {
      const head = this._contextHeadOf(file);
      if (head === null || head.turn_from === null || head.turn_to === null) continue;
      const key = `${head.session_id}|${head.turn_from}|${head.turn_to}`;
      const previous = ranges[key];
      if (previous && String(previous.created_at) >= String(head.created_at)) continue;
      ranges[key] = {
        context_id: head.context_id,
        raw: 0,
        turns: head.turn_count,
        chars: head.chars,
        label: head.label,
        created_at: head.created_at,
      };
    }
    this._saveContextRanges(ranges);
    return Object.keys(ranges).length;
  }

  /** @returns {Record<string, any>} */
  _loadContextRanges() {
    if (this._contextRanges && typeof this._contextRanges === 'object'
      && this._contextRangesMetaFresh()) return this._contextRanges;
    /** @type {Record<string, any>} */
    let ranges = {};
    try {
      const parsed = readJson(this.contextRangesFile());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ranges = parsed;
    } catch {
      ranges = {};
    }
    for (const file of listJsonFiles(this.contextRangesDir())) {
      const shard = readJson(file);
      if (shard && typeof shard === 'object' && !Array.isArray(shard)) Object.assign(ranges, shard);
    }
    // First run after the upgrade: rebuild from the archives already on disk so
    // an existing window coalesces onto its newest copy instead of gaining
    // another duplicate.
    if (Object.keys(ranges).length === 0 && listJsonFiles(this.contextDir).length > 0) {
      try {
        this.rebuildContextRanges();
        ranges = this._contextRanges ?? {};
      } catch {
        ranges = {};
      }
    }
    this._contextRanges = ranges;
    this._contextRangesMeta = this._contextRangesMetaOf();
    return ranges;
  }

  /**
   * Rewrite the range aggregate from a caller's view, without treating an
   * unseen session as deleted.
   *
   * A prune pass can load ranges at T0 while another process saves session C at
   * T1. Deleting every shard absent from the T0 map would erase C's live range
   * even though its archive exists. Only entries whose archive is actually gone
   * are removed; live shard entries are merged back into the aggregate.
   *
   * @param {Record<string, any>} ranges
   */
  _saveContextRanges(ranges) {
    try {
      const merged = withFileLockSync(this._contextRangesLockFile(), () => (
        this._mergeContextRangesLocked(ranges)
      ));
      this._contextRanges = merged;
      this._contextRangesMeta = this._contextRangesMetaOf();
    } catch {
      this._contextRanges = null;
      this._contextRangesMeta = null;
    }
  }

  /** Async twin for prune/read-adjacent callers. @param {Record<string, any>} ranges */
  async _saveContextRangesAsync(ranges) {
    try {
      const merged = await withFileLock(this._contextRangesLockFile(), () => (
        this._mergeContextRangesLocked(ranges)
      ));
      this._contextRanges = merged;
      this._contextRangesMeta = this._contextRangesMetaOf();
    } catch {
      this._contextRanges = null;
      this._contextRangesMeta = null;
    }
  }

  /** Merge the caller's view with live shards; caller already holds the aggregate lock. @param {Record<string, any>} ranges @returns {Record<string, any>} */
  _mergeContextRangesLocked(ranges) {
    /** @type {Record<string, any>} */
    const next = {};
    // Start from the current aggregate so a concurrent per-session save is
    // not dropped by a caller whose view predates it.
    try {
      const current = readJson(this.contextRangesFile());
      if (current && typeof current === 'object' && !Array.isArray(current)) {
        Object.assign(next, current);
      }
    } catch { /* no aggregate yet */ }
    // The aggregate itself may still carry a stale key (for example when a
    // reader crashed between shard and root writes); drop only the keys
    // whose archive is gone.
    for (const [key, entry] of Object.entries(next)) {
      const contextId = entry && typeof entry.context_id === 'string' ? entry.context_id : '';
      if (!this._archiveExists(contextId)) {
        delete next[key];
      }
    }
    for (const file of listJsonFiles(this.contextRangesDir())) {
      let shard;
      try { shard = readJson(file); } catch { continue; }
      if (!shard || typeof shard !== 'object' || Array.isArray(shard)) continue;
      /** @type {Record<string, any>} */
      const kept = {};
      let changed = false;
      for (const [key, entry] of Object.entries(shard)) {
        const contextId = entry && typeof entry.context_id === 'string' ? entry.context_id : '';
        if (!this._archiveExists(contextId)) {
          changed = true;
          continue;
        }
        kept[key] = entry;
        next[key] = entry;
      }
      if (!changed) continue;
      if (Object.keys(kept).length === 0) fs.rmSync(file, { force: true });
      else writeJson(file, kept, { durable: false });
    }
    // The caller's entries are authoritative for keys it still knows, but a
    // key whose archive vanished must not come back from its stale view.
    for (const [key, entry] of Object.entries(ranges)) {
      const contextId = entry && typeof entry.context_id === 'string' ? entry.context_id : '';
      if (this._archiveExists(contextId)) {
        next[key] = entry;
      } else {
        delete next[key];
      }
    }
    // The shards are canonical on read; do not rewrite shards the caller
    // did not see. The aggregate is the compatibility fallback and the only
    // file a full rebuild needs to publish.
    writeJson(this.contextRangesFile(), next, { durable: false });
    return next;
  }

  /**
   * Ranges for one session: its shard plus any legacy root entries that have
   * not been migrated yet. No root lock is involved, so two sessions never
   * serialize on this read.
   *
   * @param {string} sessionId
   * @returns {Record<string, any>}
   */
  _loadContextRangesForSession(sessionId) {
    /** @type {Record<string, any>} */
    const out = {};
    const merged = this._loadContextRanges();
    const prefix = `${sessionId}|`;
    for (const [key, entry] of Object.entries(merged)) {
      if (key.startsWith(prefix)) out[key] = entry;
    }
    try {
      const shard = readJson(this.contextRangesShardFile(sessionId));
      if (shard && typeof shard === 'object' && !Array.isArray(shard)) Object.assign(out, shard);
    } catch { /* no shard yet */ }
    return out;
  }

  /** @returns {string} */
  _contextRangesLockFile() {
    return `${this.contextRangesFile()}.lock`;
  }

  /**
   * Does the archive file for one context id still exist?
   *
   * Both sidecars are pruned against the filesystem (retention and the dedupe
   * script delete archives outside `saveContext`), so "id given but archive
   * gone" is a state every purge path has to test.
   *
   * @param {any} contextId
   */
  _archiveExists(contextId) {
    const id = typeof contextId === 'string' ? contextId : '';
    return id !== '' && fs.existsSync(path.join(this.contextDir, `${id}.json`));
  }

  /** Publish one session's ranges into the compatibility aggregate. @param {string} sessionId @param {Record<string, any>} ranges */
  _publishContextRangesAggregate(sessionId, ranges) {
    /** @type {Record<string, any>} */
    let global;
    try { global = readJson(this.contextRangesFile()) ?? {}; } catch { global = {}; }
    const prefix = `${sessionId}|`;
    for (const key of Object.keys(global)) {
      if (key.startsWith(prefix)) delete global[key];
    }
    Object.assign(global, ranges);
    writeJson(this.contextRangesFile(), global, { durable: false });
  }

  /** @param {string} sessionId @param {Record<string, any>} ranges */
  _updateContextRangesCacheForSession(sessionId, ranges) {
    if (this._contextRanges) {
      const prefix = `${sessionId}|`;
      for (const key of Object.keys(this._contextRanges)) {
        if (key.startsWith(prefix)) delete this._contextRanges[key];
      }
      Object.assign(this._contextRanges, ranges);
    }
    this._contextRangesMeta = this._contextRangesMetaOf();
  }

  /** Write one session's range shard; callers already hold its save lock. @param {string} sessionId @param {Record<string, any>} ranges */
  _saveContextRangesForSession(sessionId, ranges) {
    writeJson(this.contextRangesShardFile(sessionId), ranges, { durable: false });
    // The shard is canonical, but the aggregate still needs the same short
    // root lock as a full rebuild: otherwise a stale rebuild can publish an
    // aggregate without this session and shadow a live shard.
    try {
      withFileLockSync(this._contextRangesLockFile(), () => {
        this._publishContextRangesAggregate(sessionId, ranges);
      });
    } catch { /* aggregate only */ }
    this._updateContextRangesCacheForSession(sessionId, ranges);
  }

  /** Async twin used by saveContextAsync: waiting for the aggregate lock must not park the event loop. @param {string} sessionId @param {Record<string, any>} ranges */
  async _saveContextRangesForSessionAsync(sessionId, ranges) {
    writeJson(this.contextRangesShardFile(sessionId), ranges, { durable: false });
    try {
      await withFileLock(this._contextRangesLockFile(), () => {
        this._publishContextRangesAggregate(sessionId, ranges);
      });
    } catch { /* aggregate only */ }
    this._updateContextRangesCacheForSession(sessionId, ranges);
  }

  /**
   * Metadata sidecar for the archive directory.
   *
   * Every listing used to parse every archive body. A long task leaves hundreds
   * of archives holding ~150 MB, far more than `fileJsonCache` can keep, so each
   * listing re-parsed the whole directory (observed: 51 s for 1151 files). The
   * body is only needed for lineage, so the row is cached against the file's
   * mtime + size and the body is parsed only when that pair changes.
   * @returns {{version: number, files: Record<string, {mtimeMs: number, size: number, row: Record<string, any>}>}}
   */
  _loadContextIndex() {
    if (this._contextIndex) return this._contextIndex;
    let index = { version: 1, files: /** @type {Record<string, any>} */ ({}) };
    try {
      const raw = JSON.parse(fs.readFileSync(this.contextIndexFile(), 'utf8'));
      if (raw && raw.version === 1 && raw.files && typeof raw.files === 'object') index = raw;
    } catch {
      // A missing or torn index only costs one rebuild.
    }
    for (const file of listJsonFiles(this.contextIndexDir())) {
      try {
        const shard = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (shard && shard.version === 1 && shard.files && typeof shard.files === 'object') {
          Object.assign(index.files, shard.files);
        }
      } catch { /* a bad shard only costs one re-parse */ }
    }
    this._contextIndex = index;
    return index;
  }

  /** @returns {string} */
  _contextIndexLockFile() {
    return path.join(this.root, '.context-index.lock');
  }

  /** Serialize index shard/root rewrites so a rebuild cannot delete a concurrent shard. @template T @param {() => T} fn @returns {T} */
  _withContextIndexLock(fn) {
    return withFileLockSync(this._contextIndexLockFile(), fn, {
      timeoutMs: 5000,
      staleMs: 30000,
    });
  }

  /** @param {{version: number, files: Record<string, any>}} index @param {{bestEffort?: boolean}} [options] */
  _saveContextIndex(index, options = {}) {
    try {
      if (options.bestEffort === true) {
        const attempt = tryFileLockSync(this._contextIndexLockFile(), () => {
          this._saveContextIndexLocked(index);
        });
        if (!attempt.acquired) this._contextIndex = index;
        return;
      }
      this._withContextIndexLock(() => this._saveContextIndexLocked(index));
    } catch {
      this._contextIndex = null;
    }
  }

  /** Async twin for callers that must not park the event loop. @param {{version: number, files: Record<string, any>}} index */
  async _saveContextIndexAsync(index) {
    try {
      await withFileLock(this._contextIndexLockFile(), () => {
        this._saveContextIndexLocked(index);
      }, { timeoutMs: 5000, staleMs: 30000 });
    } catch {
      this._contextIndex = null;
    }
  }

  /** @param {{version: number, files: Record<string, any>}} index */
  _saveContextIndexLocked(index) {
    this._contextIndex = index;
    try {
      // A concurrent save may have added a row after this rebuild loaded the
      // index. Its archive still exists, so preserve that row instead of
      // letting the full rewrite delete the shard that carries it.
      for (const file of listJsonFiles(this.contextIndexDir())) {
        try {
          const shard = readJson(file);
          if (!shard || shard.version !== 1 || !shard.files || typeof shard.files !== 'object') continue;
          for (const [name, entry] of Object.entries(shard.files)) {
            if (index.files[name]) continue;
            if (!fs.existsSync(path.join(this.contextDir, name))) continue;
            index.files[name] = entry;
          }
        } catch { /* a bad shard only costs one re-parse */ }
      }
      /** @type {Map<string, Record<string, any>>} */
      const groups = new Map();
      for (const [name, entry] of Object.entries(index.files)) {
        const sessionId = typeof entry?.row?.session_id === 'string' && entry.row.session_id !== ''
          ? entry.row.session_id : 'shared';
        const group = groups.get(sessionId) ?? { version: 1, files: {} };
        group.files[name] = entry;
        groups.set(sessionId, group);
      }
      // Shards are canonical on read, so publish them before the aggregate and
      // remove only shards whose session disappeared; never wipe the directory.
      const keep = new Set();
      for (const [sessionId, group] of groups) {
        const file = this.contextIndexShardFile(sessionId);
        keep.add(path.basename(file));
        writeJson(file, group, { durable: false });
      }
      try {
        for (const name of fs.readdirSync(this.contextIndexDir())) {
          if (!name.endsWith('.json') || keep.has(name)) continue;
          fs.rmSync(path.join(this.contextIndexDir(), name), { force: true });
        }
      } catch { /* directory may not exist yet */ }
      writeJson(this.contextIndexFile(), index, { durable: false });
    } catch {
      this._contextIndex = null;
    }
  }

  /** Locked body of {@link _saveContextIndexRowForSession}. @param {string} sessionId @param {any} record @param {string} file */
  _saveContextIndexRowForSessionLocked(sessionId, record, file) {
    const stat = fs.statSync(file);
    const meta = {
      mtimeMs: stat.mtimeMs, size: stat.size, ctimeMs: stat.ctimeMs, gen: this._statOf(file)?.gen ?? 0,
    };
    const row = this._contextRowOf(record);
    if (!row) return;
    const name = path.basename(file);
    /** @type {any} */
    let shard = null;
    try { shard = readJson(this.contextIndexShardFile(sessionId)); } catch { /* new shard */ }
    if (!shard || shard.version !== 1 || !shard.files || typeof shard.files !== 'object') {
      shard = { version: 1, files: {} };
    }
    shard.files[name] = { ...this._cacheMetaOf(file, meta), row };
    writeJson(this.contextIndexShardFile(sessionId), shard, { durable: false });
    // Same compatibility aggregate as the range shard. The shard is
    // canonical; a lost race only costs one list rebuild.
    try {
      /** @type {any} */
      let global = null;
      try { global = readJson(this.contextIndexFile()); } catch { global = null; }
      if (!global || global.version !== 1 || !global.files || typeof global.files !== 'object') {
        global = { version: 1, files: {} };
      }
      for (const [oldName, entry] of Object.entries(global.files)) {
        if (entry?.row?.session_id === (sessionId || 'shared')) delete global.files[oldName];
      }
      global.files[name] = shard.files[name];
      writeJson(this.contextIndexFile(), global, { durable: false });
    } catch { /* aggregate only */ }
    this._contextIndex = null;
  }

  /** Update one session's index shard without touching the root aggregate. @param {string} sessionId @param {any} record @param {string} file */
  _saveContextIndexRowForSession(sessionId, record, file) {
    try {
      this._withContextIndexLock(() => {
        this._saveContextIndexRowForSessionLocked(sessionId, record, file);
      });
    } catch {
      // A cache miss only costs one re-parse.
    }
  }

  /** Async twin for saveContextAsync. @param {string} sessionId @param {any} record @param {string} file */
  async _saveContextIndexRowForSessionAsync(sessionId, record, file) {
    try {
      await withFileLock(this._contextIndexLockFile(), () => {
        this._saveContextIndexRowForSessionLocked(sessionId, record, file);
      }, { timeoutMs: 5000, staleMs: 30000 });
    } catch {
      // A cache miss only costs one re-parse.
    }
  }

  /**
   * Which sidecar entries point at an archive file that is gone.
   *
   * Pure scan, no write: the sync and async purge below differ only in which
   * save variant they call, so the filesystem walk lives here once.
   *
   * @returns {{ranges: Record<string, any>, rangesDirty: boolean,
   *   index: any, indexDirty: boolean}}
   */
  _contextIndexGaps() {
    const ranges = this._loadContextRanges();
    let rangesDirty = false;
    for (const [key, entry] of Object.entries(ranges)) {
      if (!entry || typeof entry.context_id !== 'string') continue;
      if (this._archiveExists(entry.context_id)) continue;
      delete ranges[key];
      rangesDirty = true;
    }
    const index = this._loadContextIndex();
    let indexDirty = false;
    for (const name of Object.keys(index.files)) {
      if (fs.existsSync(path.join(this.contextDir, name))) continue;
      delete index.files[name];
      indexDirty = true;
    }
    return { ranges, rangesDirty, index, indexDirty };
  }

  /**
   * Forget sidecar entries whose archive file is gone.
   *
   * Retention and `scripts/dedupe-contexts.mjs` delete archive files outside
   * `saveContext`, so both indexes have to be pruned against the filesystem
   * rather than against what they remember. A stale range entry is the
   * dangerous half: it makes the next reset believe an existing window still
   * owns an id that no longer resolves.
   */
  _dropContextIndexGaps() {
    try {
      const gaps = this._contextIndexGaps();
      if (gaps.rangesDirty) this._saveContextRanges(gaps.ranges);
      if (gaps.indexDirty) this._saveContextIndex(gaps.index);
    } catch {
      // Sidecars are caches: losing one costs a single rebuild.
    }
  }

  /** Async twin of {@link _dropContextIndexGaps}. */
  async _dropContextIndexGapsAsync() {
    try {
      const gaps = this._contextIndexGaps();
      if (gaps.rangesDirty) await this._saveContextRangesAsync(gaps.ranges);
      if (gaps.indexDirty) await this._saveContextIndexAsync(gaps.index);
    } catch {
      // Sidecars are caches: losing one costs a single rebuild.
    }
  }

  /** @param {any} data @returns {Record<string, any> | null} */
  _contextRowOf(data) {
    if (!data || typeof data.context_id !== 'string') return null;
    return {
      context_id: data.context_id,
      session_id: data.session_id ?? null,
      label: data.label ?? '',
      created_at: data.created_at ?? '',
      turn_from: data.turn_from ?? null,
      turn_to: data.turn_to ?? null,
      turn_count: data.turn_count ?? 0,
      chars: data.chars ?? 0,
      // A step-level reset may have no complete turns but still hold useful
      // tool calls in raw_events. Keep the count on the listing row so the UI
      // can show "0 turns (N step events)" instead of a misleading 0/0.
      raw_count: Array.isArray(data.raw_events) ? data.raw_events.length : 0,
      model_summary: String(data.model_summary ?? '').slice(0, 600),
      // Listing is a preview, not a payload: the full text stays in the archive
      // file and is what `loadContext`/restore reads. Keeping 6000 chars here
      // made the metadata index as large as the archives it was meant to avoid
      // parsing (21 MB of index for 89 MB of archives), so the preview is short.
      text: String(data.text ?? '').slice(0, CONTEXT_LIST_TEXT_CHARS),
      // Persist the prune decision on the listing row. A pruning pass can then
      // skip every archive that still has turns/text/step events without
      // reading its body; rows written before this field existed stay
      // `undefined` and fall back to one parse.
      empty_shell: isEmptyContextShell(data),
    };
  }

  /**
   * Store one archived conversation window.
   *
   * @param {{label?: string, sessionId?: string, turnFrom: number, turnTo: number,
   *   turns: Array<object>, text: string, chars: number, [key: string]: any}} input
   */
  saveContext(input) {
    this.init();
    const { sessionId, gate, saveLock } = this._contextSaveLocks(input);
    return withFileLockSync(gate, () => withFileLockSync(saveLock, () => {
      // Both sidecars are sharded by session, so this lock is the only shared
      // wait: another conversation never queues behind this body or these
      // writes. The legacy root files are aggregates rebuilt separately.
      const ranges = this._loadContextRangesForSession(sessionId);
      const result = this._saveContextLocked(input, ranges);
      return this._commitContextSave(sessionId, ranges, result);
    }, {
      timeoutMs: 10000,
      staleMs: 30000,
    }), { timeoutMs: 30000, staleMs: 30000 });
  }

  /**
   * Async twin of {@link saveContext}. Waiting for the per-session lock no
   * longer parks the event loop; the archive body itself is still written
   * synchronously under the lock (one file, already in memory).
   *
   * @param {any} input
   */
  async saveContextAsync(input) {
    this.init();
    const { sessionId, gate, saveLock } = this._contextSaveLocks(input);
    return withFileLock(gate, () => withFileLock(saveLock, async () => {
      const ranges = this._loadContextRangesForSession(sessionId);
      const result = this._saveContextLocked(input, ranges);
      return this._commitContextSaveAsync(sessionId, ranges, result);
    }, {
      timeoutMs: 10000,
      staleMs: 30000,
    }), { timeoutMs: 30000, staleMs: 30000 });
  }

  /**
   * Lock names for one save. Archive bodies from different conversations are
   * independent and both sidecars are sharded by session, so the save never
   * takes a root lock; the directory gate exists because a migration rewrites
   * these same context files under it.
   *
   * @param {any} input
   */
  _contextSaveLocks(input) {
    const sessionId = typeof input?.sessionId === 'string' ? input.sessionId : '';
    return {
      sessionId,
      gate: path.join(this.contextDir, '.write.lock'),
      saveLock: path.join(this.contextDir, `.save-${hash40(sessionId || 'shared').slice(0, 16)}.lock`),
    };
  }

  /**
   * The ranges row a save would write, without touching disk.
   *
   * @param {Record<string, any>} ranges
   * @param {any} meta
   */
  _nextContextRanges(ranges, meta) {
    const fresh = { ...ranges };
    if (meta.hasRange && meta.rangeKey !== '') {
      fresh[meta.rangeKey] = {
        context_id: meta.record.context_id,
        raw: meta.rawCount,
        turns: meta.record.turn_count,
        chars: meta.record.chars,
        label: meta.record.label,
        created_at: meta.record.created_at,
      };
    }
    return fresh;
  }

  /**
   * Persist the sidecars of a completed save and refresh the in-process views.
   * Sync flavour; {@link _commitContextSaveAsync} mirrors it for awaited code.
   *
   * @param {string} sessionId
   * @param {Record<string, any>} ranges
   * @param {any} result
   */
  _commitContextSave(sessionId, ranges, result) {
    const meta = /** @type {any} */ (result)[CONTEXT_SAVE_META];
    if (meta && meta.record) {
      if (meta.hasRange && meta.rangeKey !== '') {
        this._saveContextRangesForSession(sessionId, this._nextContextRanges(ranges, meta));
      }
      this._saveContextIndexRowForSession(sessionId, meta.record, meta.file);
    }
    this._bumpEpoch();
    this._invalidateContexts();
    delete /** @type {any} */ (result)[CONTEXT_SAVE_META];
    return result;
  }

  /**
   * @param {string} sessionId
   * @param {Record<string, any>} ranges
   * @param {any} result
   */
  async _commitContextSaveAsync(sessionId, ranges, result) {
    const meta = /** @type {any} */ (result)[CONTEXT_SAVE_META];
    if (meta && meta.record) {
      if (meta.hasRange && meta.rangeKey !== '') {
        await this._saveContextRangesForSessionAsync(sessionId, this._nextContextRanges(ranges, meta));
      }
      await this._saveContextIndexRowForSessionAsync(sessionId, meta.record, meta.file);
    }
    this._bumpEpoch();
    this._invalidateContexts();
    delete /** @type {any} */ (result)[CONTEXT_SAVE_META];
    return result;
  }

  /** Add one archive row to the shared metadata sidecar under its lock. @param {any} record @param {string} file */
  /** The locked body of {@link saveContext}. @param {any} input @param {any} ranges */
  _saveContextLocked(input, ranges) {
    const turnsInput = Array.isArray(input.turns) ? input.turns : [];
    let rawCount = Array.isArray(input.raw_events) ? input.raw_events.length : 0;
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId : '';
    // Only a window with real bounds can share an archive with an earlier one.
    // Callers that omit the range (ad-hoc archives) keep a file per call.
    const hasRange = Number.isInteger(Number(input.turnFrom)) && Number.isInteger(Number(input.turnTo));
    const rangeKey = hasRange ? `${sessionId}|${Number(input.turnFrom)}|${Number(input.turnTo)}` : '';
    const previous = hasRange && rangeKey !== '' ? ranges[rangeKey] : undefined;
    /** @type {any} */
    let reused = null;
    /** @type {any[] | null} */
    let mergedRawEvents = null;
    if (previous && typeof previous === 'object'
      && isPlainFileId(previous.context_id)
      && this._archiveExists(previous.context_id)) {
      const previousFile = path.join(this.contextDir, `${previous.context_id}.json`);
      const stored = readJson(previousFile);
      const previousRaw = Array.isArray(stored?.raw_events) ? stored.raw_events : [];
      const incomingRaw = Array.isArray(input.raw_events) ? input.raw_events : [];
      const previousTurnCount = Number(stored?.turn_count ?? previous.turns ?? 0);
      const previousChars = Number(stored?.chars ?? previous.chars ?? 0);
      const previousText = String(stored?.text ?? '');
      const previousSummary = String(stored?.model_summary ?? '');
      const incomingText = String(input.text ?? '');
      const incomingSummary = String(input.model_summary ?? '');
      // The seq set is not the whole archive. A completed turn, rendered text
      // or a refreshed model summary can grow while every incoming raw event
      // seq is already stored; returning early in that case silently drops the
      // new recoverable content.
      const bodyGrew = turnsInput.length > previousTurnCount
        || Number(input.chars ?? 0) > previousChars
        || incomingText.length > previousText.length
        || (incomingSummary !== '' && incomingSummary !== previousSummary);
      const seqOf = (/** @type {any} */ event) => (
        event && Number.isInteger(event.seq) ? event.seq : null
      );
      const seqsComplete = (/** @type {any[]} */ events) => events.length > 0
        && events.every((event) => seqOf(event) !== null);
      if (seqsComplete(previousRaw) && seqsComplete(incomingRaw)) {
        // Partial (mid-turn) pressure resets clear disjoint step batches that
        // share the same turn bounds. Comparing row counts treated a new batch
        // as "no growth" (dropped) or "growth" (replaced the old one), so only
        // one batch ever survived. Union by event `seq` keeps every cleared
        // step, while a re-clear of the same steps still overwrites in place.
        //
        // `seq` is an identity, not an order: archives have held [20, 10]
        // because the surface seq is non-monotonic. A numeric sort here turned
        // a repeat save into [10, 20] and changed how restore rendered tool
        // calls and results. Map insertion order preserves the previous
        // archive's order; unseen incoming rows are appended in input order.
        const merged = new Map();
        for (const event of previousRaw) merged.set(seqOf(event), event);
        for (const event of incomingRaw) merged.set(seqOf(event), event);
        const mergedEvents = [...merged.values()];
        if (mergedEvents.length === previousRaw.length && !bodyGrew) {
          // Every incoming seq is already stored and the rendered body did not
          // grow: the archive already holds this batch, so leave it alone.
          return {
            context_id: previous.context_id,
            label: String(previous.label ?? input.label ?? 'manual'),
            created_at: String(previous.created_at ?? ''),
            turn_from: input.turnFrom,
            turn_to: input.turnTo,
            turn_count: Number(previous.turns ?? 0),
            chars: Number(previous.chars ?? 0),
            file: this.relative(path.join(this.contextDir, `${previous.context_id}.json`)),
          };
        }
        mergedRawEvents = mergedEvents;
        reused = previous;
      } else {
        // No seq metadata (older logs or ad-hoc archives): fall back to row
        // counts and refuse to shrink an archive that already holds more.
        const hasMoreRaw = rawCount > Number(previous.raw ?? 0);
        if (!hasMoreRaw && !bodyGrew) {
          return {
            context_id: previous.context_id,
            label: String(previous.label ?? input.label ?? 'manual'),
            created_at: String(previous.created_at ?? ''),
            turn_from: input.turnFrom,
            turn_to: input.turnTo,
            turn_count: Number(previous.turns ?? 0),
            chars: Number(previous.chars ?? 0),
            file: this.relative(path.join(this.contextDir, `${previous.context_id}.json`)),
          };
        }
        // Keep the already archived raw rows as well: this branch exists
        // because at least one side lacks seq metadata, not because the older
        // rows are disposable.
        if (previousRaw.length > 0) {
          const merged = [...previousRaw];
          const seen = new Set(previousRaw.map(seqOf)
            .filter(/** @param {any} seq */ (seq) => Number.isInteger(seq)));
          for (const event of incomingRaw) {
            const seq = seqOf(event);
            if (seq !== null && seen.has(seq)) continue;
            merged.push(event);
            if (seq !== null) seen.add(seq);
          }
          mergedRawEvents = merged;
        }
        reused = previous;
      }
    }
    const effectiveRawEvents = mergedRawEvents
      ?? (Array.isArray(input.raw_events) ? input.raw_events : []);
    rawCount = effectiveRawEvents.length;
    // Same reason as snapshots: `created_at` is what `listContexts` sorts by and
    // what an id-prefix restore resolves ties with, so it must not repeat. An
    // updated archive keeps its original tick: it is the same archive.
    const now = reused !== null && typeof reused.created_at === 'string' && reused.created_at !== ''
      ? new Date(reused.created_at)
      : new Date(nextCreationTick(Date.now()));
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
      + `_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    let contextId = reused !== null
      ? String(reused.context_id)
      : `context_${stamp}_${randomUUID().slice(0, 8)}`;
    while (reused === null && this._archiveExists(contextId)) {
      contextId = `context_${stamp}_${randomUUID().slice(0, 8)}`;
    }

    /** @type {any} */
    const record = {
      context_id: contextId,
      label: typeof input.label === 'string' && input.label.trim() !== '' ? input.label.trim() : 'manual',
      session_id: sessionId,
      created_at: nowIso(now),
      turn_from: input.turnFrom,
      turn_to: input.turnTo,
      turn_count: turnsInput.length,
      chars: input.chars ?? 0,
      turns: this.redactValue(turnsInput),
      text: this.redactText(input.text ?? ''),
    };
    // Raw event rows preserve the original event payloads, including
    // tool/call arguments and developer messages. The rendered `turns`/`text`
    // fields are display-shaped; restore applies its own budget and tool-result
    // cap when reading these rows.
    if (effectiveRawEvents.length > 0) {
      // Conversation archives hold whatever was pasted into the chat; redact
      // the deep copy so restore shows [REDACTED:...] instead of the secret.
      // The size cap runs first: an archive with hundreds of megabytes of
      // tool output must not be deep-copied and redacted in full.
      const raws = fitRawEvents(effectiveRawEvents, this.contextRawBudgetBytes);
      record.raw_events = this.redactValue(raws);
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
    const contextFile = path.join(this.contextDir, `${contextId}.json`);
    writeJson(contextFile, record);
    const saved = {
      context_id: record.context_id,
      label: record.label,
      created_at: record.created_at,
      turn_from: record.turn_from,
      turn_to: record.turn_to,
      turn_count: record.turn_count,
      chars: record.chars,
      file: this.relative(path.join(this.contextDir, `${contextId}.json`)),
    };
    /** @type {any} */ (saved)[CONTEXT_SAVE_META] = {
      record,
      file: contextFile,
      rawCount,
      hasRange,
      rangeKey,
    };
    return saved;
  }

  /**
   * The prefix replacement note ("续接包") that a hard reset writes into the
   * window.
   *
   * Rebuilding that note from the current window on every reset made the same
   * task read differently after each reset — the kept assistant message moved,
   * the anchor fell back to a follow-up, and the model's behavior drifted with
   * it. The note is therefore persisted next to the archives and reused
   * verbatim while its task anchor is unchanged; only a new substantive
   * request replaces it.
   *
   * @returns {string}
   */
  prefixNoteFile() {
    return path.join(this.contextDir, 'prefix-note.json');
  }

  /** @returns {{text: string, anchor: string, saved_at: string} | null} */
  loadPrefixNote() {
    try {
      const parsed = readJson(this.prefixNoteFile());
      if (!parsed || typeof parsed.text !== 'string' || parsed.text.trim() === '') return null;
      return {
        text: parsed.text,
        anchor: typeof parsed.anchor === 'string' ? parsed.anchor : '',
        saved_at: typeof parsed.saved_at === 'string' ? parsed.saved_at : '',
      };
    } catch {
      return null;
    }
  }

  /**
   * @param {{text: string, anchor?: string}} note
   * @returns {{text: string, anchor: string, saved_at: string}}
   */
  savePrefixNote(note) {
    this.init();
    const record = {
      text: String(note?.text ?? '').trim(),
      anchor: String(note?.anchor ?? ''),
      saved_at: nowIso(),
    };
    return withFileLockSync(path.join(this.contextDir, '.write.lock'), () => {
      writeJson(this.prefixNoteFile(), record);
      return record;
    }, { timeoutMs: 30000, staleMs: 30000 });
  }

  /**
   * Durable task state for one conversation.
   *
   * The task anchor used to live only in a process-local Map. A plugin reload
   * or DSH restart mid-task then lost it, and the next short follow-up could
   * overwrite the only remaining brief with "继续". This file keeps the task
   * identity and the latest progress across process lifetimes; the brief text
   * itself is still recomputed when the surface is cleared.
   *
   * @returns {string}
   */
  taskStateFile() {
    return path.join(this.contextDir, 'task-state.json');
  }

  /** @returns {{task: string, task_turn: number|null, progress: string, progress_turn: number|null, saved_at: string} | null} */
  loadTaskState() {
    try {
      const parsed = readJson(this.taskStateFile());
      if (!parsed || typeof parsed.task !== 'string' || parsed.task.trim() === '') return null;
      return {
        task: parsed.task.trim(),
        task_turn: Number.isInteger(parsed.task_turn) ? parsed.task_turn : null,
        progress: typeof parsed.progress === 'string' ? parsed.progress : '',
        progress_turn: Number.isInteger(parsed.progress_turn) ? parsed.progress_turn : null,
        saved_at: typeof parsed.saved_at === 'string' ? parsed.saved_at : '',
      };
    } catch {
      return null;
    }
  }

  /**
   * @param {{task?: string, task_turn?: number|null, progress?: string, progress_turn?: number|null}} state
   * @returns {{task: string, task_turn: number|null, progress: string, progress_turn: number|null, saved_at: string}}
   */
  saveTaskState(state) {
    this.init();
    const taskTurn = typeof state?.task_turn === 'number' && Number.isInteger(state.task_turn)
      ? state.task_turn : null;
    const progressTurn = typeof state?.progress_turn === 'number' && Number.isInteger(state.progress_turn)
      ? state.progress_turn : null;
    const record = {
      task: String(state?.task ?? '').trim(),
      task_turn: taskTurn,
      progress: String(state?.progress ?? '').trim(),
      progress_turn: progressTurn,
      saved_at: nowIso(),
    };
    return withFileLockSync(path.join(this.contextDir, '.write.lock'), () => {
      writeJson(this.taskStateFile(), record);
      return record;
    }, { timeoutMs: 30000, staleMs: 30000 });
  }

  /**
   * Structured working set for one conversation. Kept separate from
   * task-state.json so existing task-anchor hydration and its process-local
   * caches stay untouched; work-state.json is local run state, not a synced
   * memory layer.
   *
   * @returns {string}
   */
  workStateFile() {
    return path.join(this.contextDir, 'work-state.json');
  }

  /** @returns {any} */
  loadWorkState() {
    try {
      const parsed = readJson(this.workStateFile());
      return parsed && typeof parsed === 'object' ? normalizeWorkState(parsed) : null;
    } catch {
      return null;
    }
  }

  /** @param {any} state */
  saveWorkState(state) {
    this.init();
    const record = redactDeep(normalizeWorkState({ ...state, updated_at: nowIso() }));
    return withFileLockSync(path.join(this.contextDir, '.write.lock'), () => {
      writeJson(this.workStateFile(), record);
      return record;
    }, { timeoutMs: 30000, staleMs: 30000 });
  }

  /** Drop the local working set when the conversation starts a new task. */
  clearWorkState() {
    try {
      fs.rmSync(this.workStateFile(), { force: true });
    } catch {
      // Best effort; a stale working set must never fail task anchoring.
    }
  }

  /** Context archive metadata, newest first. */
  listContexts() {
    if (this._cacheFresh(this._contextsCache)) return this._contextsCache.rows.slice();
    const rows = [];
    const index = this._loadContextIndex();
    let indexDirty = false;
    const seen = new Set();
    for (const file of listJsonFiles(this.contextDir)) {
      const meta = this._statOf(file);
      if (meta === null) continue;
      const name = path.basename(file);
      seen.add(name);
      // The sidecar row is valid while the file's mtime + size are unchanged.
      // This is what keeps a listing cheap: the archive body (the bulk of the
      // bytes) is read only when the pair does not match.
      const cached = index.files[name];
      // Rows written before `raw_count` existed are re-parsed once so the
      // listing can distinguish a 0/0 shell from a step archive.
      if (this._cacheEntryFresh(file, meta, cached, { generation: false })
        && cached.row && cached.row.raw_count !== undefined) {
        rows.push(cached.row);
        continue;
      }
      const data = this._readJsonCached(file, meta);
      const row = this._contextRowOf(data);
      if (!row) continue;
      index.files[name] = { ...this._cacheMetaOf(file, meta), row };
      indexDirty = true;
      rows.push(row);
    }
    for (const name of Object.keys(index.files)) {
      if (!seen.has(name)) {
        delete index.files[name];
        indexDirty = true;
      }
    }
    if (indexDirty) this._saveContextIndex(index, { bestEffort: true });
    rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    this._contextsCache = { at: Date.now(), epoch: this._epoch(), rows };
    return rows.slice();
  }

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

  /**
   * Searchable episodes: archived conversation turns plus process records.
   *
   * Knowledge documents are deliberately curated and lossy. This is the raw
   * layer's read path: it lets a caller find "that thing we discussed in turn
   * 12" without knowing the archive id first. The result still points at the
   * source archive/turn so a caller can restore or cite it.
   *
   * @param {string} query
   * @param {{topK?: number, mode?: 'bm25'|'vector'|'hybrid'}} [options]
   * @returns {Array<any>}
   */
  searchEpisodes(query, options = /** @type {any} */ ({})) {
    const text = typeof query === 'string' ? query.trim() : '';
    if (text === '') return [];
    const requestedTopK = Number(options?.topK);
    const topK = Number.isInteger(requestedTopK) && requestedTopK > 0
      ? Math.min(50, requestedTopK)
      : RETRIEVAL_DEFAULTS.topK;
    const requestedMode = String(options?.mode ?? RETRIEVAL_DEFAULTS.mode);
    const mode = requestedMode === 'vector'
      ? 'vector'
      : requestedMode === 'hybrid' ? 'hybrid' : 'bm25';
    const docs = this.episodeDocuments();
    if (docs.length === 0) return [];
    const hits = searchDocs(docs, text, {
      mode,
      topK,
      detail: 'full',
      cacheScope: `${this.root}\u0000episodes`,
      recencyWeight: 0,
    });
    const byId = new Map(docs.map((doc) => [doc.doc_id, doc]));
    return hits.map((hit) => {
      const doc = byId.get(hit.doc_id);
      if (!doc) return null;
      return {
        ...hit,
        kind: doc.kind,
        context_id: doc.context_id,
        turn: doc.turn,
        session_id: doc.session_id,
        label: doc.label,
        created_at: doc.created_at,
        turn_from: doc.turn_from,
        turn_to: doc.turn_to,
        staging_kind: doc.staging_kind,
        verify: doc.verify,
        // Keep the source text; the tool clips it for display.
        source_text: String(doc.text),
      };
    }).filter(Boolean);
  }

  /**
   * Count matching episodes without formatting them. Useful for "how many
   * times did we discuss X" questions where top_k is the wrong shape.
   *
   * @param {string} query
   * @param {{mode?: 'bm25'|'vector'|'hybrid'}} [options]
   * @returns {{total: number, contexts: number, staging: number}}
   */
  countEpisodes(query, options = /** @type {any} */ ({})) {
    const text = typeof query === 'string' ? query.trim() : '';
    if (text === '') return { total: 0, contexts: 0, staging: 0 };
    const docs = this.episodeDocuments();
    if (docs.length === 0) return { total: 0, contexts: 0, staging: 0 };
    const requestedMode = String(options?.mode ?? 'bm25');
    const mode = requestedMode === 'vector'
      ? 'vector'
      : requestedMode === 'hybrid' ? 'hybrid' : 'bm25';
    const hits = searchDocs(docs, text, {
      mode,
      topK: docs.length,
      detail: 'full',
      cacheScope: `${this.root}\u0000episodes`,
      recencyWeight: 0,
    });
    const contextIds = new Set();
    let staging = 0;
    const byId = new Map(docs.map((doc) => [doc.doc_id, doc]));
    for (const hit of hits) {
      const doc = byId.get(hit.doc_id);
      if (doc?.kind === 'staging') staging += 1;
      else if (doc?.context_id) contextIds.add(doc.context_id);
    }
    return { total: hits.length, contexts: contextIds.size, staging };
  }

  /**
   * Build the episodic corpus. Context turns are one document each so the
   * result can name the exact turn; process records are one document each.
   * Archive/ is a derived view of staging/ and is skipped to avoid duplicates.
   */
  episodeDocuments() {
    /** @type {any[]} */
    const docs = [];
    for (const meta of this.listContexts()) {
      const file = path.join(this.contextDir, `${meta.context_id}.json`);
      const stat = this._statOf(file);
      const hotKey = `episode-docs:${file}`;
      const hot = stat === null ? undefined : hotDataCache.get(hotKey);
      if (this._cacheEntryFresh(file, stat, hot)) {
        for (const doc of hot.docs) docs.push(doc);
        continue;
      }
      const record = this.loadContext(meta.context_id);
      if (!record) continue;
      const built = episodeDocsOf(record);
      if (stat !== null) {
        hotDataCache.set(hotKey, {
          ...this._cacheMetaOf(file, stat),
          docs: built,
          bytes: estimateHotBytes(built),
        });
      }
      for (const doc of built) docs.push(doc);
    }
    for (const record of this.stagingRecords()) {
      const content = String(record?.content ?? '').trim();
      if (content === '') continue;
      const id = String(record?.dedup_id ?? record?.id ?? '').trim();
      if (id === '') continue;
      docs.push({
        doc_id: `staging:${id}`,
        text: content,
        category: 'staging',
        source: 'staging',
        updated_at: String(record?.timestamp ?? record?.at ?? ''),
        kind: 'staging',
        context_id: '',
        turn: 0,
        session_id: '',
        label: '',
        created_at: String(record?.timestamp ?? record?.at ?? ''),
        turn_from: 0,
        turn_to: 0,
        staging_kind: String(record?.kind ?? ''),
        verify: String(record?.verify ?? ''),
      });
    }
    // The index is bounded. Newest first keeps current work reachable; older
    // archives remain recoverable by id even when they fall outside the cap.
    docs.sort((left, right) => String(right.updated_at ?? '').localeCompare(String(left.updated_at ?? '')));
    return docs.slice(0, EPISODE_MAX_DOCS);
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
}
