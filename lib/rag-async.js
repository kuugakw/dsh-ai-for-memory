/**
 * Main-thread facade for the RAG cosine worker pool. Same corpus-cache contract
 * as the retrieval worker: first search for a key sends documents, later
 * searches send only the query vector and options. Keys are hash-sharded across
 * the heavy-worker budget so distinct source stores can score in parallel.
 */
import { createWorkerClient } from './worker-client.js';
import { withHeavyWorkerSlot } from './worker-limiter.js';
import { WORKER_POLICY } from './worker-policy.js';

const OWNER = 'rag';
/** @typedef {{ client: ReturnType<typeof createWorkerClient>, sentKeys: Set<string> }} RagSlot */
/** @type {RagSlot[]} */
const slots = [];

/** @returns {RagSlot} */
function createSlot() {
  /** @type {Set<string>} */
  const sentKeys = new Set();
  return {
    sentKeys,
    client: createWorkerClient({
      label: 'RAG worker',
      url: new URL('./rag-worker.js', import.meta.url),
      owner: OWNER,
      resolveMessage: (message) => (message?.ok
        ? { ok: true, value: message }
        : { ok: false, error: String(message?.error ?? 'RAG worker failed') }),
      onReset: () => sentKeys.clear(),
    }),
  };
}

/**
 * @param {string} key
 * @returns {RagSlot}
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
  const slot = slotFor(key);
  const epoch = slot.client.epoch;
  return withHeavyWorkerSlot(() => {
    if (epoch !== slot.client.epoch) {
      const error = new Error('RAG worker 已关闭');
      /** @type {any} */ (error).code = 'WORKER_DISABLED';
      throw error;
    }
    return ragCandidatesOnWorkerInner(slot, key, root, docs, queryVector, options);
  }, bytes, OWNER);
}

/**
 * @param {RagSlot} slot
 * @param {string} key
 * @param {any} root
 * @param {any[]|null} docs
 * @param {any} queryVector
 * @param {any} options
 */
async function ragCandidatesOnWorkerInner(slot, key, root, docs, queryVector, options) {
  const send = docs !== null && !slot.sentKeys.has(key) ? docs : null;
  let result = await slot.client.call(
    { type: 'rag', key, docs: send, root, queryVector, options },
    () => { if (send !== null) slot.sentKeys.add(key); },
  );
  if (result.missing) {
    slot.sentKeys.delete(key);
    if (docs === null) throw new Error('RAG worker lost an unsent corpus');
    result = await slot.client.call(
      { type: 'rag', key, docs, root, queryVector, options },
      () => { slot.sentKeys.add(key); },
    );
  }
  return result.result;
}

/** Stop the worker; tests and shutdown use this. */
export function shutdownRagWorker() {
  for (const slot of slots) slot.client.shutdown();
}
