// @ts-check
/**
 * Debounced, local-only RAG refresh.
 *
 * Auto-indexing is deliberately limited to loopback embedding endpoints: a
 * local llama.cpp/Ollama model costs only CPU/GPU on this machine, while a
 * cloud endpoint would silently upload newly written memory. External RAG
 * indexes remain an explicit `action=index` / panel action.
 */

import { externalConfigFrom, isLoopbackBase } from './external.js';
import { effectivePluginConfig } from './model-routing.js';
import { buildRagIndex, embeddingIdentity, ragModeStatus, ragStats } from './rag.js';

const AUTO_INDEX_DELAY_MS = 7000;
/**
 * Retry delays after a failed auto refresh: 30s, 2m, 5m.
 *
 * A debounce that only logs on failure leaves the index stale until the next
 * knowledge write, which is exactly what happens when a local Ollama/LM Studio
 * server restarts. A few retries with growing backoff recover from a blip;
 * after the last delay it gives up, so an endpoint that is genuinely down is not
 * hammered forever, and the next write starts a fresh cycle.
 */
export const AUTO_INDEX_RETRY_MS = Object.freeze([30000, 120000, 300000]);

/** @type {Map<string, {timer: any, store: any, config: any, attempt: number, force: boolean}>} */
const timers = new Map();

/**
 * Delay before the next attempt, or `0` when the retry budget is spent.
 * @param {number} attempt - 0-based index into the schedule
 * @param {readonly number[]} [schedule]
 * @returns {number}
 */
export function retryDelayFor(attempt, schedule = AUTO_INDEX_RETRY_MS) {
  const list = Array.isArray(schedule) && schedule.length > 0 ? schedule : AUTO_INDEX_RETRY_MS;
  const index = Number.isInteger(attempt) && attempt >= 0 ? attempt : 0;
  const delay = list[index];
  return Number.isFinite(delay) && Number(delay) > 0 ? Number(delay) : 0;
}

/**
 * The endpoint an automatic rebuild may use right now, or `null`.
 *
 * Recomputed for every attempt instead of being frozen at schedule time: a
 * config change (RAG disabled, endpoint moved off loopback) must stop pending
 * retries, and a stale endpoint object must not be reused.
 *
 * @param {any} config
 * @returns {any | null}
 */
function automaticEndpoint(config) {
  try {
    const effective = effectivePluginConfig(config);
    if (effective.ragMount !== true) return null;
    const mode = effective.ragMode;
    if (mode === 'local') return null;
    const models = ragModeStatus(effective, mode);
    if (!models.ready) return null;
    const endpoint = externalConfigFrom(effective);
    const identity = embeddingIdentity(endpoint);
    // Only loopback/local models are automatic. A cloud endpoint requires the
    // explicit index action so memory text is not uploaded by a write.
    if (!isLoopbackBase(identity.endpoint) && !identity.space.startsWith('local:')) return null;
    return endpoint;
  } catch {
    return null;
  }
}

/**
 * Schedule one rebuild for an existing local RAG index.
 *
 * @param {any} config
 * @param {any} store
 * @param {{delayMs?: number, force?: boolean, buildImpl?: Function, retryDelays?: number[]}} [options]
 *   `buildImpl` / `retryDelays` exist for tests; production always uses
 *   {@link buildRagIndex} and {@link AUTO_INDEX_RETRY_MS}.
 * @returns {boolean} whether a refresh was scheduled
 */
export function scheduleLocalRagRefresh(config, store, options = /** @type {any} */ ({})) {
  try {
    if (!store || typeof store.root !== 'string' || store.root === '') return false;
    if (automaticEndpoint(config) === null) return false;
    // Do not create a brand-new index as a side effect of a write; an existing
    // index is what can silently go stale. The first build stays explicit.
    if (ragStats(store.root).built !== true) return false;
    const delay = Number.isFinite(options.delayMs) && Number(options.delayMs) >= 0
      ? Number(options.delayMs)
      : AUTO_INDEX_DELAY_MS;
    // A new write supersedes any pending debounce or retry: the index will be
    // rebuilt from the newest documents anyway, so the attempt counter restarts.
    armTimer(store.root, config, store, delay, 0, options);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} root
 * @param {any} config
 * @param {any} store
 * @param {number} delay
 * @param {number} attempt
 * @param {any} options
 */
function armTimer(root, config, store, delay, attempt, options) {
  const previous = timers.get(root);
  if (previous) clearTimeout(previous.timer);
  /** @type {any} */
  const entry = { timer: null, store, config, attempt, force: options?.force === true };
  const timer = setTimeout(() => {
    timers.delete(root);
    void runAttempt(root, entry, options);
  }, Math.max(0, delay));
  timer.unref?.();
  entry.timer = timer;
  timers.set(root, entry);
}

/**
 * @param {string} root
 * @param {any} entry
 * @param {any} options
 */
async function runAttempt(root, entry, options) {
  const endpoint = automaticEndpoint(entry.config);
  if (endpoint === null) return;
  const build = typeof options?.buildImpl === 'function' ? options.buildImpl : buildRagIndex;
  let error;
  let ok = false;
  try {
    const result = await build(entry.store, {
      ...endpoint,
      timeoutMs: Math.min(endpoint.timeoutMs, 60000),
    }, { force: entry.force === true, maxDocs: entry.config.ragMaxDocs });
    ok = result?.ok === true;
    error = String(result?.error ?? '');
  } catch (thrown) {
    error = String(/** @type {any} */ (thrown)?.message ?? thrown);
  }
  if (ok) return;
  console.warn(`[ai-for-memory] 自动 RAG 索引刷新失败：${error || '未知错误'}`);
  const retryDelay = retryDelayFor(entry.attempt, options?.retryDelays);
  if (retryDelay <= 0) return;
  armTimer(root, entry.config, entry.store, retryDelay, entry.attempt + 1, options);
}

/** Run a pending auto refresh now (tests / graceful shutdown). @param {string} root */
export async function flushRagRefresh(root) {
  const pending = timers.get(root);
  if (!pending) return false;
  clearTimeout(pending.timer);
  timers.delete(root);
  const endpoint = automaticEndpoint(pending.config);
  if (endpoint === null) return false;
  try {
    const result = await buildRagIndex(pending.store, {
      ...endpoint,
      timeoutMs: Math.min(endpoint.timeoutMs, 60000),
    }, { force: pending.force === true, maxDocs: pending.config.ragMaxDocs });
    return result?.ok === true;
  } catch {
    return false;
  }
}

/** Cancel all pending refreshes. */
export function cancelRagRefresh() {
  for (const { timer } of timers.values()) clearTimeout(timer);
  timers.clear();
}
