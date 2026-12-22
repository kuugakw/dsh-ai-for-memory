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
 * @property {{cue: number, error: number, write: number, lastAt: string, lastKind: string}} [triggerStats] - live trigger counters for the panel
 * @property {Map<string, number>} [snapshotCounters] - turns since the last automatic snapshot
 * @property {Map<string, any>} [citationLedger] - injected document ids per session (citations)
 * @property {{total: number, failed: number, byTool: Record<string, number>, byAction: Record<string, number>, lastAt: string, lastTool: string, lastAction: string, lastOk: boolean}} [toolStats] - per-tool counters for the panel
 * @property {Set<string>} [userProfileInjected] - sessions whose profile block was already paid for
 */

/**
 * Create the runtime bag for one activation.
 *
 * @returns {RuntimeState}
 */
const RUNTIME_REGISTRY = Symbol.for('dsh-ai-for-memory.runtime.v1');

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
  };
  if (key !== '') registry.set(key, fresh);
  return fresh;
}
