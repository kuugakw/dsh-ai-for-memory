/**
 * Main-thread facade for the RAG cosine worker. Same corpus-cache contract as
 * the retrieval worker: first search for a key sends documents, later searches
 * send only the query vector and options.
 */
import { createWorkerClient } from './worker-client.js';
import { withHeavyWorkerSlot } from './worker-limiter.js';

/** @type {Set<string>} */
const sentKeys = new Set();
const OWNER = 'rag';
const client = createWorkerClient({
  label: 'RAG worker',
  url: new URL('./rag-worker.js', import.meta.url),
  owner: OWNER,
  resolveMessage: (message) => (message?.ok
    ? { ok: true, value: message }
    : { ok: false, error: String(message?.error ?? 'RAG worker failed') }),
  onReset: () => sentKeys.clear(),
});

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
  const epoch = client.epoch;
  return withHeavyWorkerSlot(() => {
    if (epoch !== client.epoch) {
      const error = new Error('RAG worker 已关闭');
      /** @type {any} */ (error).code = 'WORKER_DISABLED';
      throw error;
    }
    return ragCandidatesOnWorkerInner(key, root, docs, queryVector, options);
  }, bytes, OWNER);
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
  let result = await client.call(
    { type: 'rag', key, docs: send, root, queryVector, options },
    () => { if (send !== null) sentKeys.add(key); },
  );
  if (result.missing) {
    sentKeys.delete(key);
    if (docs === null) throw new Error('RAG worker lost an unsent corpus');
    result = await client.call(
      { type: 'rag', key, docs, root, queryVector, options },
      () => { sentKeys.add(key); },
    );
  }
  return result.result;
}

/** Stop the worker; tests and shutdown use this. */
export function shutdownRagWorker() {
  client.shutdown();
}
