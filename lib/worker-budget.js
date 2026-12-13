/**
 * One ledger for every bounded resource the memory plugin owns.
 *
 * The limits used to live in five places (worker-policy, worker-limiter,
 * sqlite-async, the retrieval library cache, the per-root RAG caches), each
 * exposing its own ad-hoc counters. `workerBudgetSnapshot()` reports the limit
 * and the live usage side by side, so diagnostics can answer "what is actually
 * consuming the budget" instead of "what did each module happen to print".
 *
 * This module deliberately only reads: it holds no state and never changes a
 * limit. Limits stay owned by worker-policy; usage stays owned by the module
 * that enforces it.
 */

import { WORKER_POLICY } from './worker-policy.js';
import { workerLimiterStats } from './worker-limiter.js';
import { sqliteWorkerStats } from './sqlite-async.js';
import { __retrievalCacheStats } from './retrieval.js';

/**
 * @returns {{
 *   mode: string,
 *   limits: Record<string, number>,
 *   usage: Record<string, number>,
 *   cache: Record<string, number>,
 * }}
 */
export function workerBudgetSnapshot() {
  const heavy = workerLimiterStats();
  const sqlite = sqliteWorkerStats();
  const cache = __retrievalCacheStats();
  return {
    mode: WORKER_POLICY.effectiveMode,
    limits: {
      heavyWorkers: WORKER_POLICY.workersDisabled ? 0 : WORKER_POLICY.heavyWorkers,
      sqliteWorkers: WORKER_POLICY.workersDisabled ? 0 : WORKER_POLICY.sqliteWorkers,
      ioParallelism: WORKER_POLICY.ioParallelism,
      queueMax: WORKER_POLICY.queueMax,
      queueBytes: WORKER_POLICY.queueBytes,
      taskTimeoutMs: WORKER_POLICY.taskTimeoutMs,
      workerMinChars: WORKER_POLICY.workerMinChars,
      corpusCacheEntries: WORKER_POLICY.corpusCacheEntries,
      cacheBytes: Number(cache?.budget ?? 0),
      cacheEntries: Number(cache?.indexEntries ?? 0) + Number(cache?.vectorEntries ?? 0),
    },
    usage: {
      heavyActive: Number(heavy?.active ?? 0),
      heavyQueued: Number(heavy?.queued ?? 0),
      heavyQueuedBytes: Number(heavy?.queuedBytes ?? 0),
      sqliteClients: Number(sqlite?.workers ?? 0),
      sqlitePending: Number(sqlite?.pending ?? 0),
      cacheIndexEntries: Number(cache?.indexEntries ?? 0),
      cacheIndexBytes: Number(cache?.indexBytes ?? 0),
      cacheVectorEntries: Number(cache?.vectorEntries ?? 0),
      cacheVectorBytes: Number(cache?.vectorBytes ?? 0),
    },
    cache: {
      indexBytes: Number(cache?.indexBytes ?? 0),
      vectorBytes: Number(cache?.vectorBytes ?? 0),
      totalBytes: Number(cache?.indexBytes ?? 0) + Number(cache?.vectorBytes ?? 0),
      budgetBytes: Number(cache?.budget ?? 0),
      minBytes: Number(cache?.minBytes ?? 0),
      minEntries: Number(cache?.minEntries ?? 0),
      swaps: Number(cache?.swaps ?? 0),
    },
  };
}
