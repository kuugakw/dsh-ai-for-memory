/**
 * Explicit knowledge prewarm for large JSON corpora.
 *
 * `documents()` is synchronous and must parse every file on the first open of
 * a directory without a snapshot. Callers that know the memory root in advance
 * can pay that cost here (for example before starting the host) so the first
 * panel/search only validates the published snapshot. This is a preload, not a
 * background daemon: it never runs automatically and never changes the
 * canonical JSON files.
 */
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { MemoryStore } from './store.js';

/**
 * @param {string} root
 * @param {{storeOptions?: any}} [options]
 * @returns {{root: string, docs: number, snapshot: boolean, elapsedMs: number}}
 */
export function warmKnowledge(root, options = {}) {
  const resolvedRoot = path.resolve(String(root ?? ''));
  const started = performance.now();
  const store = new MemoryStore(resolvedRoot, options.storeOptions).init();
  const docs = store.documents();
  const snapshot = store.knowledgeIndexFile();
  return {
    root: resolvedRoot,
    docs: docs.length,
    snapshot: fs.existsSync(snapshot),
    elapsedMs: performance.now() - started,
  };
}
