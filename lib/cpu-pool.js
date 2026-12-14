/**
 * Lazy worker-thread pool for CPU-bound text work (hashing, tokenization).
 *
 * It is deliberately single-worker: the tasks are batches, not streams, and
 * one worker keeps memory bounded. When a worker cannot start, callers fall
 * back to the synchronous implementation.
 */
import { Worker } from 'node:worker_threads';
import { flushHeavyWorkerQueue, withHeavyWorkerSlot } from './worker-limiter.js';
import { WORKER_POLICY } from './worker-policy.js';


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

function disposeWorker() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  const old = worker;
  worker = null;
  if (!old) return;
  try { old.terminate(); } catch { /* already gone */ }
}

function ensureWorker() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  if (worker !== null) return worker;
  const created = new Worker(new URL('./cpu-worker.js', import.meta.url));
  created.on('message', (message) => {
    const task = message && pending.get(message.id);
    if (!task) return;
    pending.delete(message.id);
    if (message.error) task.reject(new Error(String(message.error)));
    else task.resolve(message.results ?? message.hashes ?? message.tokens);
    if (pending.size === 0) {
      created.unref();
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (worker === created && pending.size === 0) disposeWorker();
      }, WORKER_POLICY.idleMs);
      idleTimer.unref?.();
    }
  });
  created.on('error', (error) => {
    if (worker !== created) return;
    failPending(error instanceof Error ? error : new Error(String(error)));
    disposeWorker();
  });
  created.on('exit', () => {
    // An old worker terminated by shutdown() may exit after a replacement has
    // already accepted tasks; it must not reject the new worker's requests.
    if (worker !== created) return;
    worker = null;
    failPending(new Error('CPU worker exited'));
  });
  worker = created;
  created.unref();
  return created;
}

/**
 * Send one batch task to the worker.
 *
 * @param {string} type
 * @param {string[]} texts
 * @returns {Promise<any[]>}
 */
function request(type, texts) {
  let bytes = 0;
  for (const text of texts) bytes += String(text ?? '').length * 2;
  const epoch = shutdownEpoch;
  return withHeavyWorkerSlot(() => {
    if (epoch !== shutdownEpoch) {
      const error = new Error('CPU worker 已关闭');
      /** @type {any} */ (error).code = 'WORKER_DISABLED';
      throw error;
    }
    return requestInner(type, texts);
  }, bytes);
}

/**
 * @param {string} type
 * @param {string[]} texts
 * @returns {Promise<any[]>}
 */
function requestInner(type, texts) {
  const list = Array.isArray(texts) ? texts.map((text) => String(text ?? '')) : [];
  if (list.length === 0) return Promise.resolve([]);
  let created;
  try {
    created = ensureWorker();
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
  const id = ++workerId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!pending.has(id)) return;
      pending.delete(id);
      const error = new Error('CPU worker timed out');
      failPending(error);
      disposeWorker();
      reject(error);
    }, WORKER_POLICY.taskTimeoutMs);
    timer.unref();
    pending.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    created.ref();
    try {
      created.postMessage({ id, type, texts: list });
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      if (pending.size === 0) created.unref();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/**
 * Hash text on a worker thread.
 * @param {string[]} texts
 * @returns {Promise<string[]>}
 */
export function hashTextsOnWorker(texts) {
  return request('hashTexts', texts);
}

/**
 * Tokenize text on a worker thread; each result is a token array.
 * @param {string[]} texts
 * @returns {Promise<string[][]>}
 */
export function tokenizeTextsOnWorker(texts) {
  return request('tokenizeTexts', texts);
}

/**
 * Parse JSON texts on a worker thread. Each item reports success separately so
 * one corrupt shard does not fail the whole batch.
 * @param {string[]} texts
 * @returns {Promise<Array<{ok: boolean, value?: any}>>}
 */
export function parseJsonTextsOnWorker(texts) {
  return request('parseJsonTexts', texts);
}

/** Stop the worker; tests and process shutdown use this. */
export function shutdownCpuWorker() {
  shutdownEpoch += 1;
  flushHeavyWorkerQueue();
  failPending(new Error('CPU worker shut down'));
  disposeWorker();
}
