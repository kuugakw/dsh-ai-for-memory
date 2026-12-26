/**
 * Main-thread facade for the BM25/vector worker.
 *
 * One worker keeps retrieval's LRU caches warm. Corpora are keyed by a version
 * string supplied by the store; the worker may evict a corpus, in which case
 * the facade resends once.
 */
import { createWorkerClient } from './worker-client.js';
import { withHeavyWorkerSlot } from './worker-limiter.js';

/** @type {Set<string>} */
const sentKeys = new Set();
const OWNER = 'retrieval';
const client = createWorkerClient({
  label: 'retrieval worker',
  url: new URL('./retrieval-worker.js', import.meta.url),
  owner: OWNER,
  resolveMessage: (message) => (message?.ok
    ? { ok: true, value: message }
    : { ok: false, error: String(message?.error ?? 'retrieval worker failed') }),
  onReset: () => sentKeys.clear(),
});

/**
 * Search a corpus on the worker.
 *
 * @param {string} key
 * @param {any[]|null} docs - required on the first call for a key
 * @param {string} query
 * @param {any} options
 * @returns {Promise<any[]>}
 */
export async function searchOnWorker(key, docs, query, options) {
  let bytes = 0;
  if (Array.isArray(docs)) {
    for (const doc of docs) bytes += String(doc?.text ?? '').length * 2;
  }
  const epoch = client.epoch;
  return withHeavyWorkerSlot(() => {
    if (epoch !== client.epoch) {
      const error = new Error('retrieval worker 已关闭');
      /** @type {any} */ (error).code = 'WORKER_DISABLED';
      throw error;
    }
    return searchOnWorkerInner(key, docs, query, options);
  }, bytes, OWNER);
}

/**
 * @param {string} key
 * @param {any[]|null} docs
 * @param {string} query
 * @param {any} options
 */
async function searchOnWorkerInner(key, docs, query, options) {
  const send = docs !== null && !sentKeys.has(key) ? docs : null;
  let result = await client.call(
    { type: 'search', key, docs: send, query, options },
    () => { if (send !== null) sentKeys.add(key); },
  );
  if (result.missing) {
    sentKeys.delete(key);
    if (docs === null) throw new Error('retrieval worker lost an unsent corpus');
    result = await client.call(
      { type: 'search', key, docs, query, options },
      () => { sentKeys.add(key); },
    );
  }
  return Array.isArray(result.hits) ? result.hits : [];
}

/** Stop the worker; tests and shutdown use this. */
export function shutdownRetrievalWorker() {
  client.shutdown();
}
