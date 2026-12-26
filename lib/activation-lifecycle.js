/**
 * One owner for one plugin activation's process-level defaults and cleanup.
 *
 * Modules still hold their own process singletons, but the entry no longer
 * hand-writes a separate undo list and effect teardown for each one. Every
 * default is paired with its undo here, background timers are cancelled in
 * reverse order, and worker threads are disposed through the same lifecycle.
 */

import { errorMessage } from './errors.js';
import { setEngineParallelSlotsDefault, setEngineStartupTimeoutDefault } from './local-engine-config.js';
import { applyNetworkStorageLock } from './network-storage.js';
import { cancelHotPrefetch } from './prefetch.js';
import { cancelRagRefresh } from './rag-auto.js';
import { configureLibraryCache } from './retrieval.js';
import { configureReadCaches } from './store-core.js';
import { configureWorkerMode } from './worker-policy.js';
import { disposeWorkers } from './worker-supervisor.js';
import { clearProcessCaches } from './process-cache.js';

/**
 * @param {{resolved: any, recordHealth?: (code: string, detail: string) => void}} input
 */
export function createActivationLifecycle({ resolved, recordHealth = () => {} }) {
  /** @type {Array<() => void>} */
  const undo = [];
  /** @type {Array<{label: string, dispose: () => void}>} */
  const cleanups = [];
  let disposed = false;

  /** @param {string} label @param {() => any} action */
  const attempt = (label, action) => {
    try {
      return action();
    } catch (error) {
      try {
        recordHealth(label, errorMessage(error));
      } catch {
        // Health reporting must not make teardown throw into the host either.
      }
      return undefined;
    }
  };

  attempt('process-defaults', () => {
    const previousMode = configureWorkerMode(resolved.workerMode);
    undo.push(() => configureWorkerMode(previousMode));
    undo.push(configureLibraryCache({
      maxBytes: resolved.libraryCacheBytes,
      minEntries: resolved.libraryCacheMinEntries,
      minBytes: resolved.libraryCacheMinBytes,
    }));
    undo.push(configureReadCaches({
      fileBytes: resolved.fileCacheBytes,
      hotBytes: resolved.hotCacheBytes,
    }));
    const previousStartup = setEngineStartupTimeoutDefault(resolved.engineStartupTimeoutMs);
    undo.push(() => setEngineStartupTimeoutDefault(previousStartup));
    const previousSlots = setEngineParallelSlotsDefault(resolved.engineParallelSlots);
    undo.push(() => setEngineParallelSlotsDefault(previousSlots));
    undo.push(applyNetworkStorageLock(resolved));
  });

  /**
   * Register one cleanup for this activation. Returns an idempotent remover.
   * Registering after dispose runs the cleanup immediately so a late feature
   * cannot silently outlive its activation.
   *
   * @param {string} label
   * @param {() => void} dispose
   */
  const addCleanup = (label, dispose) => {
    if (disposed) {
      attempt(`unload:${label}`, dispose);
      return () => {};
    }
    const entry = { label, dispose };
    cleanups.push(entry);
    return () => {
      const index = cleanups.indexOf(entry);
      if (index >= 0) cleanups.splice(index, 1);
    };
  };

  // Background timers and workers are process-level singletons; every one of
  // them must be quiet before the next activation can own the same files.
  addCleanup('workers', () => { void disposeWorkers(); });
  addCleanup('rag-auto', () => cancelRagRefresh());
  addCleanup('prefetch', () => cancelHotPrefetch());

  /** Idempotent teardown: cleanups in reverse registration order, then defaults. */
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const entry of cleanups.slice().reverse()) {
      cleanups.pop();
      attempt(`unload:${entry.label}`, entry.dispose);
    }
    for (const restore of undo.slice().reverse()) {
      attempt('process-defaults', restore);
    }
    attempt('process-caches', () => clearProcessCaches());
    undo.length = 0;
  };

  return { addCleanup, dispose };
}
