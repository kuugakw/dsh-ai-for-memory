/**
 * Knowledge prewarm for large JSON corpora.
 *
 * `documents()` is synchronous and must parse every file on the first open of
 * a directory without a snapshot. Callers that know the memory root in advance
 * can pay that cost here (for example before starting the host) so the first
 * panel/search only validates the published snapshot. The plugin activation can
 * also schedule the same work in an unref'd worker for an explicitly configured
 * large root without a snapshot; the worker never changes the canonical JSON
 * files and is cancelled with the activation lifecycle.
 */
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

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

/** Delay before an activation-triggered worker starts; the host gets time to settle first. */
export const KNOWLEDGE_PREWARM_DELAY_MS = 2000;
/** Do not spawn a worker for small cold roots; their scan is already short. */
export const KNOWLEDGE_PREWARM_MIN_FILES = 1000;

/**
 * Schedule a background snapshot build for a large root that has no snapshot.
 * The caller owns the returned handle and must cancel it on plugin teardown.
 * Roots that already have a snapshot, are small, or are missing are skipped
 * synchronously without starting a worker.
 *
 * @param {string} root
 * @param {{delayMs?: number, minFiles?: number, unref?: boolean}} [options]
 * @returns {{cancel: () => void, done: Promise<any>, active: boolean}}
 */
export function scheduleKnowledgePrewarm(root, options = {}) {
  const resolvedRoot = path.resolve(String(root ?? ''));
  const knowledgeDir = path.join(resolvedRoot, 'knowledge');
  const requestedDelay = options.delayMs;
  const delayMs = typeof requestedDelay === 'number' && Number.isFinite(requestedDelay) && requestedDelay >= 0
    ? requestedDelay : KNOWLEDGE_PREWARM_DELAY_MS;
  const requestedMinFiles = options.minFiles;
  const minFiles = typeof requestedMinFiles === 'number' && Number.isInteger(requestedMinFiles) && requestedMinFiles >= 0
    ? requestedMinFiles : KNOWLEDGE_PREWARM_MIN_FILES;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  /** @type {Worker | null} */
  let worker = null;
  let cancelled = false;
  /** @type {((value: any) => void) | null} */
  let finish = null;
  const done = new Promise((/** @type {(value: any) => void} */ resolve) => { finish = resolve; });
  const complete = (/** @type {any} */ value) => {
    if (typeof finish !== 'function') return;
    const resolve = finish;
    finish = null;
    resolve(value);
  };
  const cancel = () => {
    cancelled = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  if (worker) {
      const current = worker;
      worker = null;
      void current.terminate().catch(() => {});
    }
    complete(null);
  };
  const handle = (/** @type {boolean} */ active) => ({ cancel, done, active });
  try {
    if (!fs.existsSync(knowledgeDir)
      || fs.existsSync(path.join(knowledgeDir, '.index-snapshot'))) {
      complete(null);
      return handle(false);
    }
    let files = 0;
    for (const name of fs.readdirSync(knowledgeDir)) {
      if (name.endsWith('.json') && name !== '_graph.json') files += 1;
    }
    if (files < minFiles) {
      complete(null);
      return handle(false);
    }
  } catch {
    complete(null);
    return handle(false);
  }
  timer = setTimeout(() => {
    timer = null;
    if (cancelled) return;
    try {
      const next = new Worker(new URL('./knowledge-prewarm.js', import.meta.url), {
        workerData: { prewarmRoot: resolvedRoot },
      });
      worker = next;
      if (options.unref !== false) next.unref();
      next.once('message', (/** @type {any} */ message) => {
        complete(message?.ok === true ? message.result : null);
      });
      next.once('error', () => complete(null));
      next.once('exit', () => {
        if (worker === next) worker = null;
        complete(null);
      });
    } catch {
      complete(null);
    }
  }, delayMs);
  if (options.unref !== false) timer.unref?.();
  return handle(true);
}

if (!isMainThread && workerData && typeof workerData.prewarmRoot === 'string') {
  try {
    const result = warmKnowledge(workerData.prewarmRoot);
    parentPort?.postMessage({ ok: true, result });
  } catch (error) {
    parentPort?.postMessage({
      ok: false,
      error: String(/** @type {any} */ (error)?.message ?? error),
    });
  }
}
