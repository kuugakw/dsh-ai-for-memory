/**
 * Main-thread facade for the RAG cosine worker. Same corpus-cache contract as
 * the retrieval worker: first search for a key sends documents, later searches
 * send only the query vector and options.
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
/** @type {Set<string>} */
const sentKeys = new Set();

/** @param {any} error */
function failPending(error) {
  for (const task of pending.values()) task.reject(error);
  pending.clear();
}

function dispose() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  const old = worker;
  worker = null;
  sentKeys.clear();
  if (!old) return;
  try { old.terminate(); } catch { /* already gone */ }
}

function ensureWorker() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  if (worker) return worker;
  const created = new Worker(new URL('./rag-worker.js', import.meta.url));
  created.on('message', (message) => {
    const task = message && pending.get(message.id);
    if (!task) return;
    pending.delete(message.id);
    if (!message.ok) task.reject(new Error(String(message.error ?? 'RAG worker failed')));
    else task.resolve(message);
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
    sentKeys.clear();
    failPending(new Error('RAG worker exited'));
  });
  worker = created;
  created.unref();
  return created;
}

/** @param {string} key @param {any[]|null} docs @param {string} root @param {any} queryVector @param {any} options */
function call(key, docs, root, queryVector, options) {
  const created = ensureWorker();
  const id = ++workerId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!pending.has(id)) return;
      pending.delete(id);
      const error = new Error('RAG worker timed out');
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
      created.postMessage({ id, type: 'rag', key, docs, root, queryVector, options });
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      if (pending.size === 0) created.unref();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
    if (docs !== null) sentKeys.add(key);
  });
}

/**
 * Score one store's RAG index on the worker.
 *
 * @param {string} key
 * @param {any} root
 * @param {any[]|null} docs
 * @param {any} queryVector
 * @param {any} options
 * @returns {Promise<any>}
 */
export async function ragCandidatesOnWorker(key, root, docs, queryVector, options) {
  let bytes = 0;
  if (Array.isArray(docs)) {
    for (const doc of docs) bytes += String(doc?.text ?? '').length * 2;
  }
  const epoch = shutdownEpoch;
  return withHeavyWorkerSlot(() => {
    if (epoch !== shutdownEpoch) {
      const error = new Error('RAG worker 已关闭');
      /** @type {any} */ (error).code = 'WORKER_DISABLED';
      throw error;
    }
    return ragCandidatesOnWorkerInner(key, root, docs, queryVector, options);
  }, bytes);
}

/**
 * @param {string} key
 * @param {any} root
 * @param {any[]|null} docs
 * @param {any} queryVector
 * @param {any} options
 */
async function ragCandidatesOnWorkerInner(key, root, docs, queryVector, options) {
  const send = docs !== null && !sentKeys.has(key) ? docs : null;
  let result = await call(key, send, root, queryVector, options);
  if (result.missing) {
    sentKeys.delete(key);
    if (docs === null) throw new Error('RAG worker lost an unsent corpus');
    result = await call(key, docs, root, queryVector, options);
  }
  return result.result;
}

/** Stop the worker; tests and shutdown use this. */
export function shutdownRagWorker() {
  shutdownEpoch += 1;
  flushHeavyWorkerQueue();
  failPending(new Error('RAG worker shut down'));
  dispose();
}
