/**
 * Worker-thread RAG cosine scoring.
 *
 * The shard index is read by the worker itself (same `readRagIndex` cache), so
 * the main thread only ships the knowledge snapshot once per generation and a
 * small query vector per search. `ragCandidates` still owns the stale-hash
 * checks, filtering and cosine scoring.
 */
import { parentPort } from 'node:worker_threads';
import { ragCandidates } from './rag.js';
import { WORKER_POLICY } from './worker-policy.js';

/** @type {Map<string, {docs: any[], byId: Map<string, any>}>} */
const corpora = new Map();
const MAX_CORPORA = WORKER_POLICY.corpusCacheEntries;

/** @param {string} key @param {any[]} docs */
function storeCorpus(key, docs) {
  corpora.delete(key);
  corpora.set(key, { docs, byId: new Map(docs.map((doc) => [doc.doc_id, doc])) });
  while (corpora.size > MAX_CORPORA) {
    const oldest = corpora.keys().next().value;
    if (oldest === undefined) break;
    corpora.delete(oldest);
  }
}

parentPort?.on('message', (/** @type {any} */ message) => {
  if (!message || message.type !== 'rag' || typeof message.id !== 'number') return;
  try {
    const key = String(message.key ?? '');
    if (Array.isArray(message.docs)) storeCorpus(key, message.docs);
    const corpus = corpora.get(key);
    if (!corpus) {
      parentPort?.postMessage({ id: message.id, ok: true, missing: true });
      return;
    }
    const store = {
      root: String(message.root ?? ''),
      documents: () => corpus.docs,
      documentsById: () => corpus.byId,
    };
    const result = ragCandidates(store, message.queryVector, message.options ?? {});
    parentPort?.postMessage({ id: message.id, ok: true, result });
  } catch (error) {
    parentPort?.postMessage({
      id: message.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
