/**
 * One owner for the plugin's worker threads.
 *
 * Each async module used to keep its own singleton worker with an idle timer
 * and an `unref()`ed handle: unref only means "does not keep the process
 * alive", not "cancelled". After a plugin reload the old closure could still
 * wake up and write (or stop) through a worker the new activation owns. This
 * module gives the activation a single teardown point.
 */

import { shutdownCpuWorker } from './cpu-pool.js';
import { shutdownRagWorker } from './rag-async.js';
import { shutdownRetrievalWorker } from './retrieval-async.js';
import { shutdownTurnWorker } from './turn-async.js';
import { closeAllSqliteAsync } from './sqlite-async.js';

/** Dispose every singleton worker. Safe to call when nothing was started. */
export async function disposeWorkers() {
  for (const stop of [shutdownCpuWorker, shutdownRagWorker, shutdownRetrievalWorker, shutdownTurnWorker]) {
    try {
      stop();
    } catch {
      // A worker that never started has nothing to stop.
    }
  }
  try {
    await closeAllSqliteAsync();
  } catch {
    // Same: never let teardown throw into the host.
  }
}
