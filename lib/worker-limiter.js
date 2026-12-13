/**
 * Process-wide slot limiter for heavy worker tasks.
 *
 * The CPU, retrieval and RAG workers remain separate threads, but only
 * `WORKER_POLICY.heavyWorkers` tasks may run at once. Excess work queues up to
 * a bounded size instead of multiplying CPU contention or memory copies.
 */
import { WORKER_POLICY } from './worker-policy.js';

let active = 0;
/** @type {Array<() => void>} */
const waiters = [];

function acquire() {
  if (WORKER_POLICY.workerMode === 'off') {
    const error = new Error('workerMode=off：worker 已关闭');
    /** @type {any} */ (error).code = 'WORKER_DISABLED';
    return Promise.reject(error);
  }
  if (active < WORKER_POLICY.heavyWorkers) {
    active += 1;
    return Promise.resolve();
  }
  if (waiters.length >= WORKER_POLICY.queueMax) {
    const error = new Error('记忆检索繁忙，请稍后重试');
    /** @type {any} */ (error).code = 'WORKER_BUSY';
    return Promise.reject(error);
  }
  return new Promise((resolve) => waiters.push(/** @type {() => void} */ (resolve)));
}

function release() {
  const next = waiters.shift();
  if (next) {
    next();
    return;
  }
  active = Math.max(0, active - 1);
}

export function workerLimiterStats() {
  return {
    limit: WORKER_POLICY.workerMode === 'off' ? 0 : WORKER_POLICY.heavyWorkers,
    active,
    queued: waiters.length,
  };
}

/**
 * Run one heavy worker task under the process-wide slot budget.
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withHeavyWorkerSlot(fn) {
  await acquire();
  try {
    return await fn();
  } finally {
    release();
  }
}
