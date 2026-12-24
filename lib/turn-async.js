/**
 * Main-thread facade for the turn-end maintenance worker.
 *
 * One worker keeps filesystem and SQLite work off the session event loop. The
 * process-wide heavy-worker slot limiter still applies; when workers are
 * explicitly disabled the task runs inline as the compatibility fallback.
 */
import { Worker } from 'node:worker_threads';
import { flushHeavyWorkerQueue, withHeavyWorkerSlot } from './worker-limiter.js';
import { WORKER_POLICY } from './worker-policy.js';
import { runTurnMaintenanceTask } from './turn-task.js';

/** @type {Worker | null} */
let worker = null;
let workerId = 0;
let shutdownEpoch = 0;
/** @type {any} */
let idleTimer = null;
/** @type {Map<number, {resolve: (value: any) => void, reject: (error: Error) => void}>} */
const pending = new Map();

/** @param {any} error */
function failPending(error) {
  for (const task of pending.values()) task.reject(error);
  pending.clear();
}

function dispose() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  const old = worker;
  worker = null;
  if (!old) return;
  try { old.terminate(); } catch { /* already gone */ }
}

function ensureWorker() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  if (worker) return worker;
  const created = new Worker(new URL('./turn-worker.js', import.meta.url));
  created.on('message', (message) => {
    const task = message && pending.get(message.id);
    if (!task) return;
    pending.delete(message.id);
    if (!message.ok) task.reject(new Error(String(message.error ?? 'turn maintenance worker failed')));
    else task.resolve(message.result);
    if (pending.size === 0) {
      created.unref();
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (worker === created && pending.size === 0) dispose();
      }, WORKER_POLICY.idleMs);
      idleTimer.unref?.();
    }
  });
  created.on('error', (error) => {
    if (worker !== created) return;
    failPending(error instanceof Error ? error : new Error(String(error)));
    dispose();
  });
  created.on('exit', () => {
    if (worker !== created) return;
    worker = null;
    failPending(new Error('turn maintenance worker exited'));
  });
  worker = created;
  created.unref();
  return created;
}

/** @param {any} task */
function call(task) {
  const created = ensureWorker();
  const id = ++workerId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!pending.has(id)) return;
      pending.delete(id);
      const error = new Error('turn maintenance worker timed out');
      /** @type {any} */ (error).code = 'WORKER_TIMEOUT';
      failPending(error);
      dispose();
      reject(error);
    }, WORKER_POLICY.taskTimeoutMs);
    timer.unref();
    pending.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    created.ref();
    try {
      created.postMessage({ id, type: 'turn-maintenance', task });
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      if (pending.size === 0) created.unref();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/**
 * Run one bounded turn-end maintenance batch off the main event loop.
 * @param {any} task
 * @returns {Promise<any>}
 */
export async function runTurnMaintenance(task) {
  if (WORKER_POLICY.workersDisabled) {
    return runTurnMaintenanceTask(task);
  }
  const epoch = shutdownEpoch;
  return withHeavyWorkerSlot(() => {
    if (epoch !== shutdownEpoch) {
      const error = new Error('turn maintenance worker 已关闭');
      /** @type {any} */ (error).code = 'WORKER_DISABLED';
      throw error;
    }
    return call(task);
  }, 0);
}

/** Stop the worker; tests and shutdown use this. */
export function shutdownTurnWorker() {
  shutdownEpoch += 1;
  flushHeavyWorkerQueue();
  failPending(new Error('turn maintenance worker shut down'));
  dispose();
}
