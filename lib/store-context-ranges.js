/**
 * Context archive range/index sidecars used by the context layer.
 *
 * The range map deduplicates a re-cleared turn window into one archive; the
 * per-session index shards keep listings and lookups off the full body. These
 * methods only manipulate sidecar files and caches, so they live in a mixin
 * that the main context layer composes on top of.
 */
import fs from 'node:fs';
import path from 'node:path';
import { hash40 } from './ids.js';
import { listJsonFiles, readJson, writeJson } from './file-io.js';
import { withFileLock, withFileLockSync } from './file-locks.js';

/**
 * @template {ReturnType<typeof import('./store-snapshot.js').withSnapshot>} T
 * @param {T} Base
 */
export function withContextRanges(Base) {
  return class MemoryStoreContextRanges extends Base {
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

  };
}
