/**
 * Process-wide cache registry.
 *
 * Modules used to keep independent module-level Maps. A plugin reload can leave
 * an old closure or a shared module instance owning those Maps, so the new
 * activation either inherited stale entries or the old activation could keep
 * using them after unload. Caches now live in one process registry; the
 * activation lifecycle clears every registered Map in place, so existing
 * references stay valid and the next activation starts from empty caches.
 */

const REGISTRY_KEY = Symbol.for('dsh-ai-for-memory.process-cache-registry.v1');
const CLEANUP_KEY = Symbol.for('dsh-ai-for-memory.process-cache-cleanups.v1');

/** @returns {Map<string, Map<any, any>>} */
function registry() {
  const global = /** @type {any} */ (globalThis);
  if (!(global[REGISTRY_KEY] instanceof Map)) global[REGISTRY_KEY] = new Map();
  return global[REGISTRY_KEY];
}

/** @returns {Map<string, () => void>} */
function cleanupRegistry() {
  const global = /** @type {any} */ (globalThis);
  if (!(global[CLEANUP_KEY] instanceof Map)) global[CLEANUP_KEY] = new Map();
  return global[CLEANUP_KEY];
}

/**
 * The named process cache, created on first use. The returned Map is stable
 * for the lifetime of the process; activation teardown clears it in place
 * rather than replacing it.
 *
 * @param {string} name
 * @returns {Map<any, any>}
 */
export function processCache(name) {
  if (typeof name !== 'string' || name === '') throw new TypeError('processCache: name 必须是非空字符串');
  const caches = registry();
  let cache = caches.get(name);
  if (!(cache instanceof Map)) {
    cache = new Map();
    caches.set(name, cache);
  }
  return /** @type {Map<any, any>} */ (cache);
}

/**
 * Register the reset function for a single-value cache that cannot be
 * represented as a shared Map (model catalog, workspace index, version, ...).
 * Registering the same name again replaces the old closure so a reload does
 * not clear through a stale module instance.
 *
 * @param {string} name
 * @param {() => void} cleanup
 * @returns {() => void} idempotent unregister
 */
export function registerProcessCacheCleanup(name, cleanup) {
  if (typeof name !== 'string' || name === '') throw new TypeError('registerProcessCacheCleanup: name 必须是非空字符串');
  if (typeof cleanup !== 'function') throw new TypeError('registerProcessCacheCleanup: cleanup 必须是函数');
  const cleanups = cleanupRegistry();
  cleanups.set(name, cleanup);
  return () => {
    if (cleanups.get(name) === cleanup) cleanups.delete(name);
  };
}

/** Clear every registered process cache in place and run slot cleanups. Safe to call repeatedly. */
export function clearProcessCaches() {
  for (const cache of registry().values()) cache.clear();
  for (const cleanup of cleanupRegistry().values()) {
    try {
      cleanup();
    } catch {
      // One broken cache reset must not stop the remaining teardown.
    }
  }
}

/** Names of every registered cache, sorted for diagnostics/tests. */
export function processCacheNames() {
  return [...new Set([...registry().keys(), ...cleanupRegistry().keys()])].sort();
}
