/**
 * Worker-thread BM25/vector scoring.
 *
 * The corpus is sent once per generation and kept in a small LRU; each query
 * then ships only the query, options and a short key. `retrieval.search()`
 * keeps its existing incremental caches inside the worker, so repeated searches
 * do not rebuild postings.
 */
import { parentPort } from 'node:worker_threads';
import { search } from './retrieval.js';
import { WORKER_POLICY } from './worker-policy.js';

/** @type {Map<string, any[]>} */
const corpora = new Map();
const MAX_CORPORA = WORKER_POLICY.corpusCacheEntries;

/** @param {string} key @param {any[]} docs */
function storeCorpus(key, docs) {
  corpora.delete(key);
  corpora.set(key, docs);
  while (corpora.size > MAX_CORPORA) {
    const oldest = corpora.keys().next().value;
    if (oldest === undefined) break;
    corpora.delete(oldest);
  }
}

parentPort?.on('message', (/** @type {any} */ message) => {
  if (!message || message.type !== 'search' || typeof message.id !== 'number') return;
  try {
    const key = String(message.key ?? '');
    if (Array.isArray(message.docs)) storeCorpus(key, message.docs);
    const docs = corpora.get(key);
    if (!docs) {
      parentPort?.postMessage({ id: message.id, ok: true, missing: true });
      return;
    }
    const hits = search(docs, String(message.query ?? ''), message.options ?? {});
    parentPort?.postMessage({ id: message.id, ok: true, hits });
  } catch (error) {
    parentPort?.postMessage({
      id: message.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
