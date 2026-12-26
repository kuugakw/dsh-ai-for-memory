/**
 * Compatibility facade for the former monolithic util module.
 *
 * Callers should import from the domain module they need: memory-constants,
 * ids, errors, fs-primitives, file-locks, file-io, http-utils, redaction,
 * text or async-utils. This facade remains only so tests and
 * external callers keep working.
 */

export { KINDS, RISKS, VERIFIES, SCHEMA_VERSION, CATEGORIES, CATEGORY_MAP } from './memory-constants.js';
export { pad, nowIso, hourKey, hash40, hash8, safeStem } from './ids.js';
export { ensureDir, dshHome, renameWithRetry } from './fs-primitives.js';
export { configureNetworkLockPolicy, fileLockPath, lockOwnerMatchesHost, MAX_SYNC_BLOCKING_WAIT_MS, tryFileLockSync, withFileLockSync, withFileLock } from './file-locks.js';
export { readJsonl, countPhysicalLines, fileWriteGeneration, appendJsonLine, writeJson, writeFileAtomic, writeJsonl, hardenTreePermissions, readJson, readJsonState, listJsonFiles, listJsonlFiles } from './file-io.js';
export { requireMethod } from './http-utils.js';
export { errorMessage, errorCode } from './errors.js';
export { redactSecrets, redactDeep } from './redaction.js';
export { clip, clipBoth } from './text.js';
export { sleep } from './async-utils.js';

/**
 * Insertion-ordered LRU with an entry cap and an optional weight budget.
 *
 * Retained here as a compatibility export: it was part of the original util
 * module but is not used by the production module graph.
 */
export class BoundedCache {
  /** @param {{maxEntries?: number, maxBytes?: number, [key: string]: any}} [options] */
  constructor(options = /** @type {any} */ ({})) {
    const maxEntries = Number(options.maxEntries ?? 1000);
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new TypeError('BoundedCache: maxEntries 必须是正整数');
    }
    const maxBytes = Number(options.maxBytes ?? 0);
    if (!Number.isFinite(maxBytes) || maxBytes < 0) {
      throw new TypeError('BoundedCache: maxBytes 必须是非负数');
    }
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this._bytes = 0;
    this._map = new Map();
  }

  get size() { return this._map.size; }

  get bytes() { return this._bytes; }

  /** The cached value, refreshed as most-recently-used; undefined when absent.
   * @param {any} key */
  get(key) {
    const entry = this._map.get(key);
    if (entry === undefined) return undefined;
    // Map iteration follows insertion order: re-insert to mark it as used.
    this._map.delete(key);
    this._map.set(key, entry);
    return entry.value;
  }

  /** Store one value; `weight` is excluded from the budget when not positive.
   * @param {any} key
   * @param {any} value
   * @param {number} [weight] */
  set(key, value, weight = 0) {
    const size = Number.isFinite(weight) && weight > 0 ? weight : 0;
    this.delete(key);
    if (this.maxBytes > 0 && size > this.maxBytes) return this;
    this._map.set(key, { value, weight: size });
    this._bytes += size;
    this._trim();
    return this;
  }

  /** @param {any} key
   * @returns {boolean} */
  delete(key) {
    const entry = this._map.get(key);
    if (entry === undefined) return false;
    this._map.delete(key);
    this._bytes = Math.max(0, this._bytes - entry.weight);
    return true;
  }

  clear() {
    this._map.clear();
    this._bytes = 0;
  }

  _trim() {
    while (this._map.size > this.maxEntries
      || (this.maxBytes > 0 && this._bytes > this.maxBytes)) {
      const oldest = this._map.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
  }
}
