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

import { KNOWLEDGE_SIDECAR_FILENAMES } from './memory-constants.js';
import { MemoryStore } from './store.js';

const SESSIONS_DIR = 'sessions';
const SIDECAR_FILES = new Set(KNOWLEDGE_SIDECAR_FILENAMES);

/** @type {Map<string, {done: Promise<any>}>} */
const activePrewarms = new Map();

/**
 * Count knowledge JSON files only when the root has no published snapshot.
 * Returns null for a missing directory or an already-published snapshot so
 * callers can skip without starting work.
 *
 * @param {string} root
 * @returns {number | null}
 */
function coldJsonFiles(root) {
  const knowledgeDir = path.join(path.resolve(root), 'knowledge');
  try {
    if (!fs.existsSync(knowledgeDir)
      || fs.existsSync(path.join(knowledgeDir, '.index-snapshot'))) return null;
    let files = 0;
    for (const name of fs.readdirSync(knowledgeDir)) {
      if (name.endsWith('.json') && !SIDECAR_FILES.has(name)) files += 1;
    }
    return files;
  } catch {
    return null;
  }
}

/**
 * True when at least one session knowledge directory is large enough to pay
 * for a snapshot build and does not have one yet.
 *
 * @param {string} root
 * @param {number} minFiles
 */
function hasColdSession(root, minFiles) {
  /** @type {import('node:fs').Dirent[]} */
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, SESSIONS_DIR), { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('s_')) continue;
    const files = coldJsonFiles(path.join(root, SESSIONS_DIR, entry.name));
    if (files !== null && files >= minFiles) return true;
  }
  return false;
}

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

/**
 * Warm the shared store and large cold session stores under one memory root.
 * Session stores that already have a snapshot or are below the threshold are
 * left for their normal foreground path.
 *
 * @param {string} root
 * @param {{storeOptions?: any, minFiles?: number}} [options]
 */
export function warmKnowledgeTree(root, options = {}) {
  const resolvedRoot = path.resolve(String(root ?? ''));
  const requestedMinFiles = options.minFiles;
  const minFiles = typeof requestedMinFiles === 'number' && Number.isInteger(requestedMinFiles) && requestedMinFiles >= 0
    ? requestedMinFiles : KNOWLEDGE_PREWARM_MIN_FILES;
  const shared = warmKnowledge(resolvedRoot, options);
  /** @type {any[]} */
  const sessions = [];
  /** @type {import('node:fs').Dirent[]} */
  let entries = [];
  try {
    entries = fs.readdirSync(path.join(resolvedRoot, SESSIONS_DIR), { withFileTypes: true });
  } catch {
    // No session store tree is a normal root.
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('s_')) continue;
    const sessionRoot = path.join(resolvedRoot, SESSIONS_DIR, entry.name);
    const files = coldJsonFiles(sessionRoot);
    if (files === null || files < minFiles) continue;
    try {
      const warmed = warmKnowledge(sessionRoot, options);
      if (warmed.snapshot) sessions.push(warmed);
    } catch {
      // A session that cannot be warmed must not stop the shared prewarm.
    }
  }
  return { ...shared, sessions };
}

/** Start on the next event-loop turn; worker startup itself is asynchronous. */
export const KNOWLEDGE_PREWARM_DELAY_MS = 0;
/** Do not spawn a worker for small cold roots; their scan is already short. */
export const KNOWLEDGE_PREWARM_MIN_FILES = 1000;
/** A waiting panel gives up on an unusually long prewarm and scans itself. */
export const KNOWLEDGE_PREWARM_WAIT_MS = 30000;

/**
 * Schedule a background snapshot build for a root with a large cold shared or
 * session knowledge directory that has no snapshot.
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
  const entry = { done };
  const complete = (/** @type {any} */ value) => {
    if (activePrewarms.get(resolvedRoot) === entry) activePrewarms.delete(resolvedRoot);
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
  const files = coldJsonFiles(resolvedRoot);
  const sharedCold = files !== null && files >= minFiles;
  if (!sharedCold && !hasColdSession(resolvedRoot, minFiles)) {
    complete(null);
    return handle(false);
  }
  activePrewarms.set(resolvedRoot, entry);
  timer = setTimeout(() => {
    timer = null;
    if (cancelled) return;
    try {
      const next = new Worker(new URL('./knowledge-prewarm.js', import.meta.url), {
        workerData: { prewarmRoot: resolvedRoot, minFiles },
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

/**
 * Wait for a prewarm that is already running for this root. Returns null when
 * none is active (or when the wait budget expires), so a foreground caller can
 * proceed with its own synchronous scan instead of hanging forever.
 *
 * @param {string} root
 * @param {{timeoutMs?: number}} [options]
 * @returns {Promise<any>}
 */
export async function waitForKnowledgePrewarm(root, options = {}) {
  const resolvedRoot = path.resolve(String(root ?? ''));
  const entry = activePrewarms.get(resolvedRoot);
  if (!entry) return null;
  const requestedTimeout = options.timeoutMs;
  const timeoutMs = typeof requestedTimeout === 'number' && Number.isFinite(requestedTimeout) && requestedTimeout >= 0
    ? requestedTimeout : KNOWLEDGE_PREWARM_WAIT_MS;
  if (timeoutMs === 0) return entry.done;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  try {
    return await Promise.race([
      entry.done,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Start a prewarm for a root that has no active worker yet, or report that
 * one is already running. Returns false when the root has no sufficiently
 * large cold knowledge directory, so the caller can keep its synchronous
 * fallback without spawning a worker unnecessarily.
 *
 * @param {string} root
 * @param {{delayMs?: number, minFiles?: number, unref?: boolean}} [options]
 * @returns {boolean}
 */
export function startKnowledgePrewarmIfIdle(root, options = {}) {
  const resolvedRoot = path.resolve(String(root ?? ''));
  if (activePrewarms.has(resolvedRoot)) return true;
  return scheduleKnowledgePrewarm(resolvedRoot, options).active;
}

if (!isMainThread && workerData && typeof workerData.prewarmRoot === 'string') {
  try {
    const requestedMinFiles = workerData.minFiles;
    const minFiles = typeof requestedMinFiles === 'number' && Number.isInteger(requestedMinFiles) && requestedMinFiles >= 0
      ? requestedMinFiles : KNOWLEDGE_PREWARM_MIN_FILES;
    const result = warmKnowledgeTree(workerData.prewarmRoot, { minFiles });
    parentPort?.postMessage({ ok: true, result });
  } catch (error) {
    parentPort?.postMessage({
      ok: false,
      error: String(/** @type {any} */ (error)?.message ?? error),
    });
  }
}
