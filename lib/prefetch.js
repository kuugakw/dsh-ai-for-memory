// @ts-check
/**
 * Behavior-driven prefetch into the volatile hot layer.
 *
 * The hot layer (`hotDataCache`) only ever fills on demand: the first search
 * after a process start, and the first read after an eviction, pay for every
 * JSON parse. The plugin already records what each conversation actually used
 * (`knowledge/_usage.json`) and which context window it archived most recently
 * (`context-ranges.json`), so the next read can be predicted instead of waited
 * for. This module warms exactly those entries ahead of time:
 *
 * - knowledge documents ranked by conversation usage (recent first, repeated
 *   reads before one-off reads), never "all documents";
 * - the newest context archives, which are the ones a continued task restores
 *   or reopens;
 * - nothing else. The cache stays bounded by the same byte budget plus a
 *   per-run cap, entries are still validated by file `mtime` + `size` on every
 *   later read, and JSON remains authoritative — a wrong guess costs memory,
 *   never correctness.
 *
 * Prefetch is deliberately deferred (once per turn end, after a short delay)
 * and re-runs only when the behavior fingerprint changed or a refresh window
 * passed. That keeps a burst of turns from re-parsing the same files.
 */
import path from 'node:path';

import { estimateHotBytes, freezeDocument, hotDataCache } from './store-core.js';
import { recencyWeight } from './usage.js';
import { readJson } from './file-io.js';
import { safeStem } from './ids.js';
import { processCache } from './process-cache.js';

/** Default per-run budget; config keys override each one. */
export const PREFETCH_LIMITS = Object.freeze({
  maxDocs: 24,
  maxContexts: 2,
  maxBytes: 8 * 1024 * 1024,
  maxEntryBytes: 2 * 1024 * 1024,
});

/** Idle delay after a turn ends before the synchronous parse starts. */
export const PREFETCH_DELAY_MS = 1500;

/**
 * Even when the behavior fingerprint is unchanged, refresh this often: heavy
 * unrelated activity can evict the warmed entries, and a stale fingerprint
 * alone must not keep them out forever.
 */
export const PREFETCH_REFRESH_MS = 5 * 60 * 1000;

/**
 * @typedef {Object} PrefetchLimits
 * @property {boolean} enabled
 * @property {number} maxDocs
 * @property {number} maxContexts
 * @property {number} maxBytes
 * @property {number} maxEntryBytes
 */

/**
 * @typedef {Object} PrefetchSummary
 * @property {boolean} ok
 * @property {string} at
 * @property {number} docs
 * @property {number} contexts
 * @property {number} warm
 * @property {number} skipped
 * @property {number} bytes
 * @property {number} elapsedMs
 * @property {string} [reason]
 */

/** @param {any} value @param {number} fallback @returns {number} */
function count(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
}

/**
 * Resolve the run limits from plugin config. `prefetchEnabled: false` or an
 * all-zero budget disables the run without deleting the schedule.
 *
 * @param {any} config
 * @returns {PrefetchLimits}
 */
export function prefetchLimitsFromConfig(config) {
  const maxDocs = count(config?.prefetchMaxDocs, PREFETCH_LIMITS.maxDocs);
  const maxContexts = count(config?.prefetchMaxContexts, PREFETCH_LIMITS.maxContexts);
  const maxBytes = count(config?.prefetchMaxBytes, PREFETCH_LIMITS.maxBytes);
  return {
    enabled: config?.prefetchEnabled !== false && (maxDocs > 0 || maxContexts > 0) && maxBytes > 0,
    maxDocs,
    maxContexts,
    maxBytes,
    maxEntryBytes: PREFETCH_LIMITS.maxEntryBytes,
  };
}

/**
 * Ranking score for one usage entry: recency weight times a saturating
 * frequency factor. Reading the same fact three times in a row says more than
 * reading it once, but the factor stops at 3 so a legacy hot entry cannot
 * outrank the fact the conversation used five minutes ago.
 *
 * @param {any} entry - `{ at, count }` from `_usage.json`
 * @param {number} [now]
 * @returns {number}
 */
export function prefetchScore(entry, now = Date.now()) {
  const weight = recencyWeight(entry?.at, now);
  if (!(weight > 0)) return 0;
  const used = count(entry?.count, 0);
  return weight * Math.min(3, 1 + Math.log1p(used));
}

/**
 * Cheap fingerprint of the behavior inputs. Only stats are read: sorting the
 * usage log itself is part of the prefetch, which this check must avoid when
 * nothing changed.
 *
 * @param {any} store
 * @returns {string}
 */
export function prefetchSignature(store) {
  /** @param {string} file */
  const meta = (file) => {
    try {
      return store?._statOf(file) ?? null;
    } catch {
      return null;
    }
  };
  const usage = typeof store?.knowledgeUsageFile === 'string'
    ? meta(store.knowledgeUsageFile) : null;
  const ranges = typeof store?.contextRangesFile === 'function'
    ? meta(store.contextRangesFile()) : null;
  /** @param {{mtimeMs: number, size: number} | null} value */
  const part = (value) => (value === null ? '-' : `${value.mtimeMs}:${value.size}`);
  return `${part(usage)}|${part(ranges)}`;
}

/**
 * Read the raw usage map without the ownership filter.
 *
 * `store.knowledgeUsage()` calls `documents()` to decide which ids belong to
 * this conversation — that is exactly the full parse prefetch exists to avoid.
 * Reading the file directly and validating each candidate by file existence and
 * `doc_id` gives the same safety with no directory scan, and a stale or foreign
 * id only costs one skipped candidate.
 *
 * @param {any} store
 * @returns {Record<string, any>}
 */
function rawUsage(store) {
  try {
    const parsed = typeof store?._readJsonCached === 'function'
      ? store._readJsonCached(store.knowledgeUsageFile)
      : readJson(store.knowledgeUsageFile);
    const docs = parsed && typeof parsed.docs === 'object' && parsed.docs !== null ? parsed.docs : {};
    return docs;
  } catch {
    return {};
  }
}

/**
 * Context archive ids ranked by "most recently written window first".
 *
 * `context-ranges.json` is already maintained by `saveContext` and holds one
 * row per cleared window; the newest few are what a continued task restores
 * (the continuation package names one of them) or reopens through the list.
 * Reading the sidecar avoids the archive directory scan `listContexts()` does
 * on a cold sidecar.
 *
 * @param {any} store
 * @param {number} limit
 * @returns {string[]}
 */
function recentContextIds(store, limit) {
  if (limit <= 0) return [];
  try {
    const ranges = typeof store?.contextRanges === 'function'
      ? store.contextRanges()
      : readJson(store.contextRangesFile());
    if (!ranges || typeof ranges !== 'object' || Array.isArray(ranges)) return [];
    const seen = new Set();
    /** @type {Array<{ id: string, createdAt: string }>} */
    const rows = [];
    for (const entry of Object.values(ranges)) {
      const id = typeof entry?.context_id === 'string' ? entry.context_id : '';
      if (id === '' || seen.has(id)) continue;
      seen.add(id);
      rows.push({ id, createdAt: typeof entry?.created_at === 'string' ? entry.created_at : '' });
    }
    rows.sort((left, right) => {
      const byTime = right.createdAt.localeCompare(left.createdAt);
      return byTime !== 0 ? byTime : right.id.localeCompare(left.id);
    });
    return rows.slice(0, limit).map((row) => row.id);
  } catch {
    return [];
  }
}

/**
 * Warm the hot layer from recorded behavior. Synchronous by design: the caller
 * schedules it away from the request path (turn end / explicit flush), and a
 * fire-and-forget promise would make the byte accounting racy.
 *
 * @param {any} store - a MemoryStore (or a compatible stand-in for tests).
 * @param {Partial<PrefetchLimits> & {now?: number}} [options]
 * @returns {PrefetchSummary}
 */
export function prefetchHotLayer(store, options = {}) {
  const started = Date.now();
  /** @type {PrefetchSummary} */
  const summary = {
    ok: false,
    at: new Date(started).toISOString(),
    docs: 0,
    contexts: 0,
    warm: 0,
    skipped: 0,
    bytes: 0,
    elapsedMs: 0,
  };
  if (!store || typeof store.root !== 'string' || store.root === ''
    || typeof store._statOf !== 'function' || typeof store._readJsonCached !== 'function') {
    summary.reason = 'no-store';
    return summary;
  }
  const maxDocs = count(options.maxDocs, PREFETCH_LIMITS.maxDocs);
  const maxContexts = count(options.maxContexts, PREFETCH_LIMITS.maxContexts);
  const maxBytes = count(options.maxBytes, PREFETCH_LIMITS.maxBytes);
  const maxEntryBytes = count(options.maxEntryBytes, PREFETCH_LIMITS.maxEntryBytes);
  if (maxBytes <= 0 || (maxDocs <= 0 && maxContexts <= 0)) {
    summary.reason = 'disabled';
    summary.ok = true;
    return summary;
  }
  const now = Number.isFinite(options.now) ? Number(options.now) : started;
  let usedBytes = 0;
  try {
    if (maxDocs > 0) {
      const usage = rawUsage(store);
      const ranked = Object.entries(usage)
        .map(([docId, entry]) => ({ docId, score: prefetchScore(entry, now) }))
        .filter((row) => row.docId !== '' && row.score > 0)
        // Deterministic order: score first, doc_id breaks a tie so two runs over
        // the same corpus warm the same files.
        .sort((left, right) => (right.score - left.score) || left.docId.localeCompare(right.docId))
        .slice(0, maxDocs);
      for (const row of ranked) {
        const file = typeof store.knowledgeFilePath === 'function'
          ? store.knowledgeFilePath(row.docId)
          : path.join(store.knowledgeDir, `${safeStem(row.docId, 'doc')}.json`);
        const meta = store._statOf(file);
        if (meta === null) {
          summary.skipped += 1;
          continue;
        }
        if (meta.size > maxEntryBytes) {
          summary.skipped += 1;
          continue;
        }
        const hotKey = `knowledge:${file}`;
        const hot = hotDataCache.peek(hotKey);
        if (store._cacheEntryFresh(file, meta, hot)) {
          summary.warm += 1;
          continue;
        }
        const data = store._readJsonCached(file, meta);
        // A usage id can be stale (the document was forgotten) or collide with
        // a different file after a rename; only the exact id is a hit.
        if (!data || data.doc_id !== row.docId || typeof data.text !== 'string') {
          summary.skipped += 1;
          continue;
        }
        const doc = store.normalizeStoredDoc(data);
        Object.defineProperty(doc, '_file_mtime', { value: meta.mtimeMs, enumerable: false });
        freezeDocument(doc);
        const bytes = estimateHotBytes(doc);
        if (usedBytes + bytes > maxBytes) break;
        hotDataCache.set(hotKey, {
          ...store._cacheMetaOf(file, meta),
          doc,
          bytes,
        });
        usedBytes += bytes;
        summary.docs += 1;
      }
    }
    for (const contextId of recentContextIds(store, maxContexts)) {
      const file = path.join(store.contextDir, `${contextId}.json`);
      const meta = store._statOf(file);
      if (meta === null || meta.size > maxEntryBytes) {
        summary.skipped += 1;
        continue;
      }
      if (usedBytes + meta.size > maxBytes) break;
      const hotKey = `context-record:${file}`;
      const hot = hotDataCache.peek(hotKey);
      if (store._cacheEntryFresh(file, meta, hot)) {
        summary.warm += 1;
        continue;
      }
      const record = store._readJsonCached(file, meta);
      if (!record || record.context_id !== contextId) {
        summary.skipped += 1;
        continue;
      }
      hotDataCache.set(hotKey, {
        ...store._cacheMetaOf(file, meta),
        record,
        // The raw event rows dominate the parsed record; the file size is the
        // conservative weight the read path itself uses.
        bytes: meta.size,
      });
      usedBytes += meta.size;
      summary.contexts += 1;
    }
    summary.ok = true;
  } catch (error) {
    summary.reason = `error: ${String(/** @type {any} */ (error)?.message ?? error)}`;
  }
  summary.bytes = usedBytes;
  summary.elapsedMs = Date.now() - started;
  return summary;
}

/** @type {Map<string, {timer: any, store: any, config: any}>} */
const timers = new Map();
/** @type {Map<string, {signature: string, at: number, summary: PrefetchSummary}>} */
const lastRuns = processCache('prefetch.last-runs');
/** Keep the diagnostics map bounded: one row per root ever used in the process. */
const LAST_RUNS_MAX = 64;

/**
 * @param {string} root
 * @param {{signature: string, at: number, summary: PrefetchSummary}} row
 */
function rememberLastRun(root, row) {
  if (lastRuns.has(root)) lastRuns.delete(root);
  lastRuns.set(root, row);
  while (lastRuns.size > LAST_RUNS_MAX) {
    const oldest = lastRuns.keys().next().value;
    if (typeof oldest !== 'string') break;
    lastRuns.delete(oldest);
  }
}

/**
 * Schedule one deferred prefetch for a store's memory root.
 *
 * A later schedule for the same root replaces the pending timer (one run per
 * idle period, not one per turn step). The run re-reads the config when the
 * timer fires, so a panel save that disables prefetch also cancels a pending
 * run.
 *
 * @param {any} store
 * @param {any} config
 * @param {{delayMs?: number, shouldRun?: () => boolean}} [options]
 * @returns {boolean} whether a run was armed
 */
export function scheduleHotPrefetch(store, config, options = {}) {
  try {
    if (!prefetchLimitsFromConfig(config).enabled) return false;
    if (!store || typeof store.root !== 'string' || store.root === '') return false;
    const push = /** @type {any} */ (store);
    const root = String(store.root);
    const delay = Number.isFinite(options.delayMs) && Number(options.delayMs) >= 0
      ? Number(options.delayMs) : PREFETCH_DELAY_MS;
    const previous = timers.get(root);
    if (previous) clearTimeout(previous.timer);
    /** @type {{timer: any, store: any, config: any}} */
    const entry = { timer: null, store: push, config };
    const timer = setTimeout(() => {
      timers.delete(root);
      try {
        if (typeof options.shouldRun === 'function' && options.shouldRun() === false) return;
        const limits = prefetchLimitsFromConfig(entry.config);
        if (!limits.enabled) return;
        const signature = prefetchSignature(entry.store);
        const last = lastRuns.get(root);
        if (last && last.signature === signature && Date.now() - last.at < PREFETCH_REFRESH_MS) return;
        const summary = prefetchHotLayer(entry.store, limits);
        rememberLastRun(root, { signature, at: Date.now(), summary });
        // Warm-ups are rare (fingerprint + refresh window), so one line is the
        // only way to tell "prefetch is working" from "prefetch is a no-op".
        if (summary.ok && summary.docs + summary.contexts > 0) {
          console.info(`[ai-for-memory] 热层预取：知识 ${summary.docs} 篇、上下文 ${summary.contexts} 份`
            + `（${Math.round(summary.bytes / 1024)} KB，${summary.elapsedMs}ms）`);
        }
      } catch {
        // Prefetch is an accelerator: a failure must never surface in a turn.
      }
    }, delay);
    timer.unref?.();
    entry.timer = timer;
    timers.set(root, entry);
    return true;
  } catch {
    return false;
  }
}

/**
 * Run the pending prefetch for one root now (tests, graceful shutdown, an
 * explicit "warm now" button later). Returns the summary, or `null` when
 * nothing was pending.
 *
 * @param {string} root
 * @returns {PrefetchSummary | null}
 */
export function flushHotPrefetch(root) {
  const pending = timers.get(String(root));
  if (!pending) return null;
  clearTimeout(pending.timer);
  timers.delete(String(root));
  const limits = prefetchLimitsFromConfig(pending.config);
  if (!limits.enabled) return null;
  const signature = prefetchSignature(pending.store);
  const summary = prefetchHotLayer(pending.store, limits);
  rememberLastRun(String(root), { signature, at: Date.now(), summary });
  return summary;
}

/** Cancel every pending timer (plugin unload). */
export function cancelHotPrefetch() {
  for (const { timer } of timers.values()) clearTimeout(timer);
  timers.clear();
}

/**
 * Diagnostics: pending roots and the last run per root. The summary carries
 * counts only — never memory text.
 *
 * @returns {{pending: string[], runs: Array<{root: string, at: string, docs: number, contexts: number, warm: number, skipped: number, bytes: number, elapsedMs: number}>}}
 */
export function hotPrefetchStatus() {
  /** @type {Array<any>} */
  const runs = [];
  for (const [root, row] of lastRuns) {
    runs.push({
      root,
      at: row.summary.at,
      docs: row.summary.docs,
      contexts: row.summary.contexts,
      warm: row.summary.warm,
      skipped: row.summary.skipped,
      bytes: row.summary.bytes,
      elapsedMs: row.summary.elapsedMs,
    });
  }
  return { pending: [...timers.keys()], runs };
}

/** Test hook: drop process-wide timers and last-run bookkeeping. */
export function __resetPrefetchState() {
  cancelHotPrefetch();
  lastRuns.clear();
}
