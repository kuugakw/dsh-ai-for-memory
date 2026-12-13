/**
 * In-memory hot-swap cache for derived retrieval indexes.
 *
 * The cache is an LRU with two independent limits (entry count and estimated
 * bytes) plus a guaranteed resident floor. The floor is deliberate: when the
 * configured budget is smaller than one useful index, evicting the active
 * library would make every search rebuild the whole inverted index. The floor
 * wins over the budget; the entry-count cap still keeps the map finite.
 *
 * "Swap" here is in-memory only. An evicted entry is dropped (the JSON source
 * remains authoritative) and the next search rebuilds it from documents. This
 * keeps the hot path fast without adding a second on-disk index format.
 */

/** @typedef {{entries: number, bytes: number, maxEntries: number, maxBytes: number, minEntries: number, minBytes: number, hits: number, misses: number, swaps: number, lastEvicted: string}} HotSwapStats */

/**
 * @param {any} value
 * @param {number} fallback
 * @returns {number}
 */
function limit(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
}

export class HotSwapCache {
  /**
   * @param {{
   *   name?: string,
   *   maxEntries?: number,
   *   maxBytes?: number,
   *   minEntries?: number,
   *   minBytes?: number,
   *   estimate?: (value: any) => number,
   *   onSwapOut?: ((key: string, value: any, bytes: number) => void) | null,
   * }} [options]
   */
  constructor(options = {}) {
    this.name = String(options.name ?? 'hot-swap');
    this.maxEntries = limit(options.maxEntries, 12);
    this.maxBytes = limit(options.maxBytes, 64 * 1024 * 1024);
    // A cache must keep at least the entry it was just asked to hold. Callers
    // can raise this floor for a multi-library working set.
    this.minEntries = Math.max(1, limit(options.minEntries, 1));
    this.minBytes = limit(options.minBytes, 0);
    this.estimate = typeof options.estimate === 'function' ? options.estimate : () => 0;
    this.onSwapOut = typeof options.onSwapOut === 'function' ? options.onSwapOut : null;
    /** @type {Map<string, any>} */
    this.map = new Map();
    /** @type {WeakMap<object, number>} */
    this.entryBytes = new WeakMap();
    this.bytes = 0;
    this.hits = 0;
    this.misses = 0;
    this.swaps = 0;
    this.lastEvicted = '';
  }

  get size() {
    return this.map.size;
  }

  /**
   * @param {string} key
   * @returns {any}
   */
  get(key) {
    if (!this.map.has(key)) {
      this.misses += 1;
      return undefined;
    }
    const value = this.map.get(key);
    // Refresh LRU order. The newest (active) entry is what the resident floor
    // protects during eviction.
    this.map.delete(key);
    this.map.set(key, value);
    this.hits += 1;
    return value;
  }

  /**
   * Look one entry up without touching the hit/miss counters or the LRU order.
   *
   * Prefetch uses this to decide whether a warm-up is needed: a probe is not a
   * use, and counting it would make `stats()` describe the prefetcher instead
   * of the read path.
   *
   * @param {string} key
   * @returns {any}
   */
  peek(key) {
    return this.map.get(key);
  }

  /**
   * @param {string} key
   * @param {any} value
   * @returns {any}
   */
  set(key, value) {
    const previous = this.map.get(key);
    if (previous !== undefined) {
      this.bytes -= this.entryBytes.get(previous) ?? 0;
      this.map.delete(key);
    }
    this.map.set(key, value);
    const bytes = this.weigh(value);
    this.entryBytes.set(value, bytes);
    this.bytes += bytes;
    this.evict();
    return value;
  }

  /**
   * Update the accounting after an entry was mutated in place.
   *
   * @param {string} key
   */
  reweigh(key) {
    const value = this.map.get(key);
    if (value === undefined) return;
    const before = this.entryBytes.get(value) ?? 0;
    const after = this.weigh(value);
    this.entryBytes.set(value, after);
    this.bytes += after - before;
    this.evict();
  }

  /**
   * @param {string} key
   * @returns {boolean}
   */
  delete(key) {
    const value = this.map.get(key);
    if (value === undefined) return false;
    this.bytes -= this.entryBytes.get(value) ?? 0;
    this.map.delete(key);
    return true;
  }

  clear() {
    this.map.clear();
    this.bytes = 0;
    this.lastEvicted = '';
  }

  /**
   * Replace limits and immediately apply them. A floor is allowed to sit above
   * the budget; the cache keeps at least the floor and reports the overage in
   * `stats().bytes`.
   *
   * @param {{
   *   maxEntries?: number,
   *   maxBytes?: number,
   *   minEntries?: number,
   *   minBytes?: number,
   * }} [limits]
   */
  setLimits(limits = {}) {
    if (limits.maxEntries !== undefined) this.maxEntries = limit(limits.maxEntries, this.maxEntries);
    if (limits.maxBytes !== undefined) this.maxBytes = limit(limits.maxBytes, this.maxBytes);
    if (limits.minEntries !== undefined) {
      this.minEntries = Math.max(1, limit(limits.minEntries, this.minEntries));
    }
    if (limits.minBytes !== undefined) this.minBytes = limit(limits.minBytes, this.minBytes);
    this.evict();
  }

  /**
   * Current resolved limits. Callers snapshot this before applying a config so
   * a plugin unload can put the process-wide cache back where it was instead of
   * leaking one profile's budget into the next.
   *
   * @returns {{maxEntries: number, maxBytes: number, minEntries: number, minBytes: number}}
   */
  limits() {
    return {
      maxEntries: this.maxEntries,
      maxBytes: this.maxBytes,
      minEntries: this.minEntries,
      minBytes: this.minBytes,
    };
  }

  /** @returns {HotSwapStats} */
  stats() {
    return {
      entries: this.map.size,
      bytes: this.bytes,
      maxEntries: this.maxEntries,
      maxBytes: this.maxBytes,
      minEntries: this.minEntries,
      minBytes: this.minBytes,
      hits: this.hits,
      misses: this.misses,
      swaps: this.swaps,
      lastEvicted: this.lastEvicted,
    };
  }

  /**
   * A malformed estimate must never make a search fail; a zero estimate only
   * means this entry cannot force byte eviction on its own.
   *
   * @param {any} value
   * @returns {number}
   */
  weigh(value) {
    try {
      return Math.max(0, Number(this.estimate(value)) || 0);
    } catch {
      return 0;
    }
  }

  evict() {
    while (this.map.size > 1
      && (this.map.size > this.maxEntries || this.bytes > this.maxBytes)) {
      if (this.map.size <= this.minEntries) break;
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey);
      const bytes = this.entryBytes.get(oldest) ?? 0;
      // A byte floor is a guarantee, not a target: do not perform an eviction
      // that would leave the cache below it. If the remaining entry alone is
      // above the cap, keep it (same reason as the single-entry protection).
      if (this.minBytes > 0 && this.bytes - bytes < this.minBytes) break;
      this.map.delete(oldestKey);
      this.bytes -= bytes;
      this.swaps += 1;
      this.lastEvicted = oldestKey;
      if (this.onSwapOut) {
        try {
          this.onSwapOut(oldestKey, oldest, bytes);
        } catch {
          // Diagnostics must not break retrieval.
        }
      }
    }
  }
}
