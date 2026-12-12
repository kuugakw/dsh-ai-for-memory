/**
 * Lazy worker-thread pool for CPU-bound hashing.
 *
 * It is deliberately single-worker: RAG builds are serialized per root, the
 * task is a batch (not a stream), and one worker keeps memory bounded. When a
 * worker cannot start, callers fall back to the synchronous hasher.
 */
import { Worker } from 'node:worker_threads';

/** Hashing a batch should never hold a rebuild open indefinitely. */
const HASH_TIMEOUT_MS = 30_000;

/** @type {Worker | null} */
let worker = null;
let workerId = 0;
/** @type {Map<number, {resolve: (value: any) => void, reject: (error: Error) => void}>} */
const pending = new Map();

/** @param {any} error */
function failPending(error) {
  for (const task of pending.values()) task.reject(error);
  pending.clear();
}

function disposeWorker() {
  const old = worker;
  worker = null;
  if (!old) return;
  try { old.terminate(); } catch { /* already gone */ }
}

function ensureWorker() {
  if (worker !== null) return worker;
  const created = new Worker(new URL('./cpu-worker.js', import.meta.url));
  created.on('message', (message) => {
    const task = message && pending.get(message.id);
    if (!task) return;
    pending.delete(message.id);
    if (message.error) task.reject(new Error(String(message.error)));
    else task.resolve(message.hashes);
    if (pending.size === 0) created.unref();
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
 * Hash text on a worker thread.
 *
 * @param {string[]} texts
 * @returns {Promise<string[]>}
 */
export function hashTextsOnWorker(texts) {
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
    }, HASH_TIMEOUT_MS);
    timer.unref();
    pending.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    created.ref();
    try {
      created.postMessage({ id, type: 'hashTexts', texts: list });
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      if (pending.size === 0) created.unref();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/** Stop the worker; tests and process shutdown use this. */
export function shutdownCpuWorker() {
  failPending(new Error('CPU worker shut down'));
  disposeWorker();
}
