/**
 * Dedicated CPU worker for SHA-256 text hashing.
 *
 * The main thread already runs retrieval, parsing and HTTP handlers; hashing a
 * large RAG corpus there is pure CPU with no I/O to overlap. This worker only
 * receives strings and returns short digests, so the structured-clone cost is
 * bounded by the input text the main thread already holds.
 */
import { parentPort } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { contentTokens } from './similarity.js';

/** Same shape as rag.js `textHash()`. @param {string} text */
function textHash(text) {
  return createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 24);
}

parentPort?.on('message', (/** @type {any} */ message) => {
  if (!message || !Array.isArray(message.texts)) return;
  try {
    if (message.type === 'hashTexts') {
      const hashes = message.texts.map((/** @type {any} */ text) => textHash(text));
      parentPort?.postMessage({ id: message.id, hashes });
      return;
    }
    if (message.type === 'tokenizeTexts') {
      const tokens = message.texts.map((/** @type {any} */ text) => [...contentTokens(text)]);
      parentPort?.postMessage({ id: message.id, tokens });
      return;
    }
    if (message.type === 'parseJsonTexts') {
      const results = message.texts.map((/** @type {any} */ text) => {
        try {
          return { ok: true, value: JSON.parse(text) };
        } catch {
          return { ok: false };
        }
      });
      parentPort?.postMessage({ id: message.id, results });
    }
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    parentPort?.postMessage({ id: message.id, error: text });
  }
});
