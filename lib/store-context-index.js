/**
 * Context archive metadata index: sharded listing rows, generation-safe
 * rewrites and pruning of entries whose archive file has disappeared.
 */
import fs from 'node:fs';
import path from 'node:path';
import { listJsonFiles, readJson, writeJson } from './file-io.js';
import { withFileLock, withFileLockSync, tryFileLockSync } from './file-locks.js';
import { CONTEXT_LIST_TEXT_CHARS, isEmptyContextShell } from './context-record.js';

/**
 * @template {ReturnType<typeof import('./store-context-ranges.js').withContextRanges>} T
 * @param {T} Base
 */
export function withContextIndex(Base) {
  return class MemoryStoreContextIndex extends Base {
  /** @type {{version: number, files: Record<string, any>} | null} */
  _contextIndex = null;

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
  };
}
