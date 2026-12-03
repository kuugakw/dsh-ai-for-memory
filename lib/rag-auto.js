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
/** @type {Map<string, {timer: any, store: any, endpoint: any}>} */
const timers = new Map();

/**
 * Schedule one rebuild for an existing local RAG index.
 *
 * @param {any} config
 * @param {any} store
 * @param {{delayMs?: number, force?: boolean}} [options]
 * @returns {boolean} whether a refresh was scheduled
 */
export function scheduleLocalRagRefresh(config, store, options = /** @type {any} */ ({})) {
  try {
    if (!store || typeof store.root !== 'string' || store.root === '') return false;
    const effective = effectivePluginConfig(config);
    if (effective.ragMount !== true) return false;
    const mode = effective.ragMode;
    if (mode === 'local') return false;
    const models = ragModeStatus(effective, mode);
    if (!models.ready) return false;
    const endpoint = externalConfigFrom(effective);
    const identity = embeddingIdentity(endpoint);
    // Only loopback/local models are automatic. A cloud endpoint requires the
    // explicit index action so memory text is not uploaded by a write.
    if (!isLoopbackBase(identity.endpoint) && !identity.space.startsWith('local:')) return false;
    // Do not create a brand-new index as a side effect of a write; an existing
    // index is what can silently go stale. The first build stays explicit.
    if (ragStats(store.root).built !== true) return false;
    const key = store.root;
    const previous = timers.get(key);
    if (previous) clearTimeout(previous.timer);
    const delay = Number.isFinite(options.delayMs) && Number(options.delayMs) >= 0
      ? Number(options.delayMs)
      : AUTO_INDEX_DELAY_MS;
    const timer = setTimeout(() => {
      timers.delete(key);
      void buildRagIndex(store, {
        ...endpoint,
        timeoutMs: Math.min(endpoint.timeoutMs, 60000),
      }, { force: options.force === true }).then((result) => {
        if (result?.ok !== true) {
          console.warn(`[ai-for-memory] 自动 RAG 索引刷新失败：${result?.error ?? '未知错误'}`);
        }
      }).catch((error) => {
        console.warn(`[ai-for-memory] 自动 RAG 索引刷新失败：${String(error?.message ?? error)}`);
      });
    }, delay);
    timer.unref?.();
    timers.set(key, { timer, store, endpoint });
    return true;
  } catch {
    return false;
  }
}

/** Run a pending auto refresh now (tests / graceful shutdown). @param {string} root */
export async function flushRagRefresh(root) {
  const pending = timers.get(root);
  if (!pending) return false;
  clearTimeout(pending.timer);
  timers.delete(root);
  try {
    const result = await buildRagIndex(pending.store, {
      ...pending.endpoint,
      timeoutMs: Math.min(pending.endpoint.timeoutMs, 60000),
    }, {});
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
