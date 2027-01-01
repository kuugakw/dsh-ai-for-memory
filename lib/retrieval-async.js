/**
 * Main-thread facade for the BM25/vector worker.
 *
 * Retrieval uses a small hash-sharded worker pool: one worker keeps a single
 * source's LRU cache warm, while different sources can search in parallel up to
 * the process-wide heavy-worker budget. Corpora are keyed by a version string
 * supplied by the store; a worker may evict a corpus, in which case the facade
 * resends once.
 */
import { createWorkerClient } from './worker-client.js';
import { withHeavyWorkerSlot } from './worker-limiter.js';
import { WORKER_POLICY } from './worker-policy.js';

const OWNER = 'retrieval';
/** @typedef {{ client: ReturnType<typeof createWorkerClient>, sentKeys: Set<string> }} RetrievalSlot */
/** @type {RetrievalSlot[]} */
const slots = [];

/** @returns {RetrievalSlot} */
function createSlot() {
  /** @type {Set<string>} */
  const sentKeys = new Set();
  return {
    sentKeys,
    client: createWorkerClient({
      label: 'retrieval worker',
      url: new URL('./retrieval-worker.js', import.meta.url),
      owner: OWNER,
      resolveMessage: (message) => (message?.ok
        ? { ok: true, value: message }
        : { ok: false, error: String(message?.error ?? 'retrieval worker failed') }),
      onReset: () => sentKeys.clear(),
    }),
  };
}

/**
 * Keep a source on one shard so its corpus stays cached across queries, while
 * distinct sources spread across the available heavy-worker slots.
 * @param {string} key
 * @returns {RetrievalSlot}
 */
function slotFor(key) {
  const wanted = Math.max(1, WORKER_POLICY.heavyWorkers);
  while (slots.length < wanted) slots.push(createSlot());
  let hash = 2166136261;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return slots[(hash >>> 0) % wanted];
}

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
  const slot = slotFor(key);
  const epoch = slot.client.epoch;
  return withHeavyWorkerSlot(() => {
    if (epoch !== slot.client.epoch) {
      const error = new Error('retrieval worker 已关闭');
      /** @type {any} */ (error).code = 'WORKER_DISABLED';
      throw error;
    }
    return searchOnWorkerInner(slot, key, docs, query, options);
  }, bytes, OWNER);
}

/**
 * @param {RetrievalSlot} slot
 * @param {string} key
 * @param {any[]|null} docs
 * @param {string} query
 * @param {any} options
 */
async function searchOnWorkerInner(slot, key, docs, query, options) {
  const send = docs !== null && !slot.sentKeys.has(key) ? docs : null;
  let result = await slot.client.call(
    { type: 'search', key, docs: send, query, options },
    () => { if (send !== null) slot.sentKeys.add(key); },
  );
  if (result.missing) {
    slot.sentKeys.delete(key);
    if (docs === null) throw new Error('retrieval worker lost an unsent corpus');
    result = await slot.client.call(
      { type: 'search', key, docs, query, options },
      () => { slot.sentKeys.add(key); },
    );
  }
  return Array.isArray(result.hits) ? result.hits : [];
}

/** Stop the worker; tests and shutdown use this. */
export function shutdownRetrievalWorker() {
  for (const slot of slots) slot.client.shutdown();
}
