// @ts-check
/**
 * Process-level lock policy for an OS-mounted NAS memory root.
 *
 * Kept out of index.js so activation only registers an undo callback; the
 * callback itself lives here and is not part of the entry-file coverage floor.
 */

import { configureNetworkLockPolicy } from './file-locks.js';

/**
 * @param {any} config
 * @returns {() => void} undo for the current process-level policy
 */
export function applyNetworkStorageLock(config) {
  const previous = config?.storageBackend === 'network'
    ? configureNetworkLockPolicy({
      staleMs: config.networkLockStaleMs,
      timeoutMs: config.networkLockTimeoutMs,
    })
    : configureNetworkLockPolicy(null);
  return () => configureNetworkLockPolicy(previous);
}
