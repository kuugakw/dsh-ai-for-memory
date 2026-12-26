/**
 * Main-thread facade for the turn-end maintenance worker.
 *
 * One worker keeps filesystem and SQLite work off the session event loop. The
 * process-wide heavy-worker slot limiter still applies; when workers are
 * explicitly disabled the task runs inline as the compatibility fallback.
 */
import { createWorkerClient } from './worker-client.js';
import { withHeavyWorkerSlot } from './worker-limiter.js';
import { WORKER_POLICY } from './worker-policy.js';
import { runTurnMaintenanceTask } from './turn-task.js';

const OWNER = 'turn';
const client = createWorkerClient({
  label: 'turn maintenance worker',
  url: new URL('./turn-worker.js', import.meta.url),
  owner: OWNER,
  resolveMessage: (message) => (message?.ok
    ? { ok: true, value: message.result }
    : { ok: false, error: String(message?.error ?? 'turn maintenance worker failed') }),
});

/**
 * Run one bounded turn-end maintenance batch off the main event loop.
 * @param {any} task
 * @returns {Promise<any>}
 */
export async function runTurnMaintenance(task) {
  if (WORKER_POLICY.workersDisabled) {
    return runTurnMaintenanceTask(task);
  }
  const epoch = client.epoch;
  return withHeavyWorkerSlot(() => {
    if (epoch !== client.epoch) {
      const error = new Error('turn maintenance worker 已关闭');
      /** @type {any} */ (error).code = 'WORKER_DISABLED';
      throw error;
    }
    return client.call({ type: 'turn-maintenance', task });
  }, 0, OWNER);
}

/** Stop the worker; tests and shutdown use this. */
export function shutdownTurnWorker() {
  client.shutdown();
}
