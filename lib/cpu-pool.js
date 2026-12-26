/**
 * Lazy worker-thread pool for CPU-bound text work (hashing, tokenization).
 *
 * It is deliberately single-worker: the tasks are batches, not streams, and
 * one worker keeps memory bounded. When a worker cannot start, callers fall
 * back to the synchronous implementation.
 */
import { createWorkerClient } from './worker-client.js';
import { withHeavyWorkerSlot } from './worker-limiter.js';

const OWNER = 'cpu';
const client = createWorkerClient({
  label: 'CPU worker',
  url: new URL('./cpu-worker.js', import.meta.url),
  owner: OWNER,
  resolveMessage: (message) => {
    if (message?.error) return { ok: false, error: String(message.error) };
    return { ok: true, value: message?.results ?? message?.hashes ?? message?.tokens };
  },
});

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
  const epoch = client.epoch;
  return withHeavyWorkerSlot(() => {
    if (epoch !== client.epoch) {
      const error = new Error('CPU worker 已关闭');
      /** @type {any} */ (error).code = 'WORKER_DISABLED';
      throw error;
    }
    return requestInner(type, texts);
  }, bytes, OWNER);
}

/**
 * @param {string} type
 * @param {string[]} texts
 * @returns {Promise<any[]>}
 */
function requestInner(type, texts) {
  const list = Array.isArray(texts) ? texts.map((text) => String(text ?? '')) : [];
  if (list.length === 0) return Promise.resolve([]);
  return client.call({ type, texts: list });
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
  client.shutdown();
}
