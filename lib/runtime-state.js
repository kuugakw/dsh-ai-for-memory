/**
 * The mutable runtime bag shared by the plugin's hook layer, tools and panel
 * API. One activation creates it in `apply()` and passes it to every module
 * that needs process-level state.
 *
 * Why a plain object: the plugin runs inside the DSH host, where a config save
 * or HMR plugin update re-runs `apply()` in the same process. State that must
 * survive an in-process reload (pending clears, model-switch handoff, round
 * counters, trigger debounce, task anchors, the latency ledger) lives in a
 * process-level registry keyed by memory scope, outside the reloaded modules.
 *
 * Only the fields every activation needs are created up front. The optional
 * fields are installed lazily by their owning module, so a missing key means
 * "that feature has not run in this activation yet", never "not supported".
 *
 * @typedef {Object} RuntimeState
 * @property {Map<string, any>} counters - per-session counters (turn counts, …)
 * @property {Map<string, any>} pending - queued manual context-clears, one per session
 * @property {Map<string, any>} activity - last-seen activity per session
 * @property {Set<string>} modelSwitchHandoffs - sessions owed a provider-switch reset
 * @property {Map<string, string>} modelSelections - last `provider\0model` per session
 * @property {Array<{code: string, detail: string, at: string}>} health - startup/registration failures shown by the panel
 * @property {Set<string>} [activeTurns] - sessions with a turn in progress (context-engine)
 * @property {Map<string, any>} [latencyTurns] - per-turn latency sample ledger (context-management)
 * @property {Map<string, any>} [injectionTurns] - per-turn injection ledger (context-management)
 * @property {Map<string, any>} [triggerStates] - trigger debounce state per session
 * @property {{cue: number, error: number, write: number, topic?: number, lastAt: string, lastKind: string}} [triggerStats] - live trigger counters for the panel
 * @property {Map<string, number>} [snapshotCounters] - turns since the last automatic snapshot
 * @property {Map<string, any>} [citationLedger] - injected document ids per session (citations)
 * @property {{total: number, failed: number, byTool: Record<string, number>, byAction: Record<string, number>, lastAt: string, lastTool: string, lastAction: string, lastOk: boolean}} [toolStats] - per-tool counters for the panel
 * @property {Set<string>} [userProfileInjected] - sessions whose profile block was already paid for
 * @property {number} [__scopeTouchedAt] - last activation timestamp used by the scope reclaimer
 */

/**
 * Create the runtime bag for one activation.
 *
 * @returns {RuntimeState}
 */
const RUNTIME_REGISTRY = Symbol.for('dsh-ai-for-memory.runtime.v1');
const RUNTIME_IDLE_MS = 24 * 60 * 60 * 1000;
const RUNTIME_MAX_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
const RUNTIME_MAX_SCOPES = 32;

/**
 * Whether a runtime bag still carries work that must not be evicted while it
 * is merely over the registry cap. Long-idle bags are still reclaimed after
 * RUNTIME_MAX_IDLE_MS so an abandoned session cannot pin the scope forever.
 *
 * @param {any} state
 * @returns {boolean}
 */
function hasLiveRuntimeWork(state) {
  if (!state || typeof state !== 'object') return false;
  for (const key of [
    'activeTurns', 'pending', 'clearQueues', 'turnEndChains',
    'latencyTurns', 'injectionTurns', 'pressureResets', 'citationLedger', 'modelSwitchHandoffs',
  ]) {
    const value = state[key];
    if (value && typeof value.size === 'number' && value.size > 0) return true;
  }
  return false;
}

/**
 * Reclaim runtime bags for memory scopes that are no longer being used.
 * Runs on every keyed activation, so a process that visits many roots does
 * not retain every historical session map forever.
 *
 * @param {{keep?: string, now?: number, idleMs?: number, maxIdleMs?: number, maxEntries?: number}} [options]
 * @returns {string[]} evicted scope keys
 */
export function pruneRuntimeStates(options = {}) {
  const host = /** @type {any} */ (globalThis);
  const registry = host[RUNTIME_REGISTRY];
  if (!(registry instanceof Map)) return [];
  const keep = String(options.keep ?? '');
  const now = Number.isFinite(options.now) ? /** @type {number} */ (options.now) : Date.now();
  const idleMs = Number.isFinite(options.idleMs) ? /** @type {number} */ (options.idleMs) : RUNTIME_IDLE_MS;
  const maxIdleMs = Number.isFinite(options.maxIdleMs)
    ? /** @type {number} */ (options.maxIdleMs) : RUNTIME_MAX_IDLE_MS;
  const maxEntries = Number.isInteger(options.maxEntries) && /** @type {number} */ (options.maxEntries) > 0
    ? /** @type {number} */ (options.maxEntries) : RUNTIME_MAX_SCOPES;
  const candidates = [];
  for (const [key, state] of registry) {
    if (key === keep || !state || typeof state !== 'object') continue;
    const touched = Number(state.__scopeTouchedAt);
    const age = now - (Number.isFinite(touched) ? touched : 0);
    candidates.push({ key, state, age });
  }
  candidates.sort((a, b) => b.age - a.age);
  const evicted = [];
  for (const candidate of candidates) {
    const hardStale = candidate.age >= maxIdleMs;
    const idle = candidate.age >= idleMs && !hasLiveRuntimeWork(candidate.state);
    const overCap = registry.size > maxEntries && !hasLiveRuntimeWork(candidate.state);
    if (hardStale || idle || overCap) {
      registry.delete(candidate.key);
      evicted.push(candidate.key);
    }
  }
  return evicted;
}

/**
 * @param {string} [scopeKey] stable across in-process reloads of one memory root
 * @returns {RuntimeState}
 */
export function createRuntimeState(scopeKey = '') {
  const key = String(scopeKey ?? '');
  const host = /** @type {any} */ (globalThis);
  /** @type {Map<string, RuntimeState>} */
  const registry = host[RUNTIME_REGISTRY] instanceof Map
    ? host[RUNTIME_REGISTRY]
    : (host[RUNTIME_REGISTRY] = new Map());
  if (key !== '') {
    const existing = registry.get(key);
    if (existing && typeof existing === 'object') {
      // Startup diagnostics belong to the new activation; everything else is
      // the live state a running session still depends on.
      existing.health = [];
      existing.__scopeTouchedAt = Date.now();
      pruneRuntimeStates({ keep: key });
      return existing;
    }
  }
  const fresh = {
    counters: new Map(),
    pending: new Map(),
    activity: new Map(),
    modelSwitchHandoffs: new Set(),
    modelSelections: new Map(),
    clearQueues: new Map(),
    health: [],
    __scopeTouchedAt: Date.now(),
  };
  if (key !== '') {
    registry.set(key, fresh);
    pruneRuntimeStates({ keep: key });
  }
  return fresh;
}
