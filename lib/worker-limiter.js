/**
 * Process-wide slot limiter for heavy worker tasks.
 *
 * The CPU, retrieval and RAG workers remain separate threads, but only
 * `WORKER_POLICY.heavyWorkers` tasks may run at once. Excess work queues up to
 * a bounded task count and a bounded byte estimate instead of multiplying CPU
 * contention or memory copies.
 */
import { WORKER_POLICY } from './worker-policy.js';

let active = 0;
let queuedBytes = 0;
/** @type {Array<{resolve: () => void, reject: (error: Error) => void, bytes: number}>} */
const waiters = [];

/** @param {number} bytes */
function busy(bytes) {
  const error = new Error('记忆检索繁忙，请稍后重试');
  /** @type {any} */ (error).code = 'WORKER_BUSY';
  /** @type {any} */ (error).bytes = bytes;
  return error;
}

/** @param {number} [bytes] */
function acquire(bytes = 0) {
  if (WORKER_POLICY.workersDisabled) {
    const error = new Error('workerMode=off：worker 已关闭');
    /** @type {any} */ (error).code = 'WORKER_DISABLED';
    return Promise.reject(error);
  }
  if (active < WORKER_POLICY.heavyWorkers) {
    active += 1;
    return Promise.resolve();
  }
  if (bytes > WORKER_POLICY.queueBytes) return Promise.reject(busy(bytes));
  if (waiters.length >= WORKER_POLICY.queueMax
    || queuedBytes + bytes > WORKER_POLICY.queueBytes) {
    return Promise.reject(busy(bytes));
  }
  return new Promise((resolve, reject) => {
    queuedBytes += bytes;
    waiters.push({ resolve: /** @type {() => void} */ (resolve), reject, bytes });
  });
}

/**
 * Reject every queued slot waiter. Teardown calls this before disposing a
 * worker so a rejected active task's release() cannot start an old closure.
 * @param {Error} [reason]
 */
export function flushHeavyWorkerQueue(reason = new Error('heavy worker shut down')) {
  const error = reason instanceof Error ? reason : new Error(String(reason));
  const tagged = /** @type {any} */ (error);
  if (!tagged.code) tagged.code = 'WORKER_DISABLED';
  const pending = waiters.splice(0);
  queuedBytes = 0;
  for (const waiter of pending) waiter.reject(error);
}

function release() {
  const next = waiters.shift();
  if (next) {
    queuedBytes = Math.max(0, queuedBytes - next.bytes);
    next.resolve();
    return;
  }
  active = Math.max(0, active - 1);
}

export function workerLimiterStats() {
  return {
    limit: WORKER_POLICY.workersDisabled ? 0 : WORKER_POLICY.heavyWorkers,
    active,
    queued: waiters.length,
    queuedBytes,
    queueBytes: WORKER_POLICY.queueBytes,
  };
}

/**
 * Run one heavy worker task under the process-wide slot budget.
 * @template T
 * @param {() => Promise<T>} fn
 * @param {number} [bytes] rough payload size used for the queue byte cap
 * @returns {Promise<T>}
 */
export async function withHeavyWorkerSlot(fn, bytes = 0) {
  await acquire(bytes);
  try {
    return await fn();
  } finally {
    release();
  }
}
