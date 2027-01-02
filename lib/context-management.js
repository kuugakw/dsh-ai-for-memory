/**
 * Context management: archive/clear the conversation window and restore it.
 *
 * Split out of index.js. The tool layer (index.js) re-imports these functions;
 * the helpers this module needs live in their own lib modules (or in index.js
 * for the source/scoping helpers), so the entry point only wires it up.
 */

import { clearRetrievalMode } from './retrieval-session.js';

import { noteLiveSession } from './activity.js';
import { cancelRagRefresh, scheduleLocalRagRefresh } from './rag-auto.js';
import { cancelHotPrefetch } from './prefetch.js';
import { createEngineLifecycle } from './context-engine.js';
import { clearCitationHits } from './citations.js';
import { createTopicalClear } from './context-topical-clear.js';
import { createContextTaskState } from './context-task-state.js';
import { createContextTurnMetrics } from './context-turn-metrics.js';
import { createContextSurface } from './context-surface.js';
import { createContextSessionAccess } from './context-session-access.js';
import { createContextTrigger } from './context-trigger.js';
import { createContextClearFlow } from './context-clear-flow.js';
import { createContextNotices } from './context-notices.js';
import { createTurnEndMaintenance } from './context-turn-end.js';
import { createContextPreStep } from './context-pre-step.js';
import { createContextSessionHooks } from './context-session-hooks.js';
import { deriveTaskAnchor } from './context-turn-helpers.js';

export { planPrefixReset, selectTurnsByEmbedding } from './context-reset-plan.js';

/** @param {any} ctx @param {any} config @param {any} deps @param {any} runtime */
export function installContextManagement(ctx, config, deps, runtime) {
  const counters = runtime?.counters ?? new Map();
  const pending = runtime?.pending ?? new Map();
  const latencyTurns = runtime?.latencyTurns instanceof Map ? runtime.latencyTurns : new Map();
  if (runtime && typeof runtime === 'object' && !(runtime.latencyTurns instanceof Map)) {
    runtime.latencyTurns = latencyTurns;
  }
  const injectionTurns = runtime?.injectionTurns instanceof Map ? runtime.injectionTurns : new Map();
  if (runtime && typeof runtime === 'object' && !(runtime.injectionTurns instanceof Map)) {
    runtime.injectionTurns = injectionTurns;
  }
  const retentionChecked = runtime?.retentionChecked ?? new Map();
  const anchorState = runtime?.anchorState ?? new Map();
  /** Current task anchor per session: the newest real task, not an acknowledgement. */
  const taskAnchors = runtime?.taskAnchors ?? new Map();
  /** Turn in which the current task anchor was set. */
  const taskTurns = runtime?.taskTurns ?? new Map();
  /** Latest task progress per session, persisted alongside the anchor. */
  const taskProgress = runtime?.taskProgress ?? new Map();
  /** Latest substantive user follow-up inside the current task. */
  const taskLatest = runtime?.taskLatest ?? new Map();
  /** One interrupted-task snapshot, enough to resume a long task after a short side task. */
  const taskPrevious = runtime?.taskPrevious ?? new Map();
  const pressureResets = runtime?.pressureResets ?? new Map();
  const clearQueues = runtime?.clearQueues instanceof Map ? runtime.clearQueues : new Map();
  const turnEndChains = runtime?.turnEndChains instanceof Map ? runtime.turnEndChains : new Map();
  // Keep every per-session map reachable from the runtime bag: an in-process
  // HMR reload reuses that bag, so maps left only in this closure would be lost
  // while the rest of the runtime survived.
  if (runtime && typeof runtime === 'object') {
    runtime.counters = counters;
    runtime.pending = pending;
    runtime.retentionChecked = retentionChecked;
    runtime.anchorState = anchorState;
    runtime.taskAnchors = taskAnchors;
    runtime.taskTurns = taskTurns;
    runtime.taskProgress = taskProgress;
    runtime.taskLatest = taskLatest;
    runtime.taskPrevious = taskPrevious;
    runtime.pressureResets = pressureResets;
    runtime.clearQueues = clearQueues;
    runtime.turnEndChains = turnEndChains;
  }
  let disposed = false;
  const getService = deps.getService ?? (/** @returns {undefined} */ () => undefined);
  const registryDir = typeof deps.registryDir === 'string' ? deps.registryDir : '';
  // The auto-promotion path used to stop at the knowledge write. The manual
  // promote path schedules the local RAG refresh; keep one seam here so the
  // automatic path does the same, and tests can observe the call.
  const scheduleRagRefresh = typeof deps.scheduleRagRefresh === 'function'
    ? deps.scheduleRagRefresh : scheduleLocalRagRefresh;

  const {
    activeTurns,
    ensure: ensureLocalEngines,
    clearTurnIdleStop,
    scheduleTurnIdleStop,
    bumpTurnGeneration,
    dispose: disposeEngineLifecycle,
  } = createEngineLifecycle(config, runtime);
  const {
    contextPressureOf,
    contextConfigOf,
    rememberConversation,
    storeOfSession,
    sharedStoreOfSession,
    relatedMemoryLines,
  } = createContextSessionAccess({ config, deps, runtime, registryDir, getService });

  /**
   * Diagnostics sink for the last clear/compaction attempt.
   *
   * @param {any} store
   * @returns {any}
   */
  const recorderOf = (store) => (/** @param {any} data */ (data) => {
    try {
      store?.writeCompactionStatus(data);
    } catch {
      // Status is diagnostics only; never fail clearing because of it.
    }
  });


  const {
    taskStateOf,
    taskAnchorOf,
    noteTaskAnchor,
    noteTaskProgress,
  } = createContextTaskState({
    taskAnchors, taskTurns, taskProgress, taskLatest, taskPrevious,
    storeOfSession, deriveTaskAnchor,
  });
  const {
    priceOfNode,
    finishTurnInjection,
    turnCostOf,
    noteInjectedText,
    notePreStepLatency,
    finishTurnLatency,
  } = createContextTurnMetrics({
    latencyTurns, injectionTurns, storeOfSession, getService,
  });

  const {
    maybeInjectUserProfile,
    appendNotice,
    replaceOwnNotice,
    maybeAnchorRequest,
    maybeLongStepAnchor,
  } = createContextNotices({
    config, deps, runtime, anchorState, taskStateOf, storeOfSession, noteInjectedText,
  });
  const { surfaceIndex, groupRuns, clearRun } = createContextSurface({ appendNotice, noteInjectedText, priceOfNode });
  const { triggerStateOf, maybeTriggerRecall } = createContextTrigger({
    config, runtime, storeOfSession, appendNotice, noteInjectedText, isDisposed: () => disposed,
  });

  const runTopicalClear = createTopicalClear({
    config,
    contextConfigOf,
    getService,
    storeOfSession,
    recorderOf,
    sharedStoreOfSession,
    relatedMemoryLines,
    clearRun,
    groupRuns,
    surfaceIndex,
    turnCost: turnCostOf,
    taskStateOf,
    taskAnchorOf,
    noteTaskAnchor,
    noteTaskProgress,
    replaceOwnNotice,
    isDisposed: () => disposed,
    clearQueues,
  });

  const { pressureResetKey, maybePressureReset, runClear } = createContextClearFlow({
    config, pending, turnEndChains, pressureResets, contextPressureOf, contextConfigOf, runTopicalClear,
    getService, storeOfSession, recorderOf, isDisposed: () => disposed,
  });

  /**
   * At the model-request boundary, a window already over the configured usage
   * threshold gets a hard reset: archive every completed turn, remove it, then
   * reload a tiny task brief (current request + latest progress). This is the
   * "delete all, reload the active task" path. The current in-flight turn is
   * excluded because its tool call/result pair is not committed yet.
   */

  const snapshotCounters = runtime.snapshotCounters instanceof Map
    ? runtime.snapshotCounters
    : new Map();
  runtime.snapshotCounters = snapshotCounters;
  const shouldRunHotPrefetch = () => activeTurns.size === 0;

  const { scheduleTurnEndMaintenance } = createTurnEndMaintenance({
    config, contextConfigOf, deps, counters, pending, snapshotCounters, retentionChecked, turnEndChains,
    storeOfSession, contextPressureOf, runClear, scheduleRagRefresh,
    shouldRunHotPrefetch, finishTurnInjection, isDisposed: () => disposed,
  });

  const { onPreStep } = createContextPreStep({
    config, runtime, pending, latencyTurns, pressureResets, pressureResetKey,
    maybePressureReset, runTopicalClear, notePreStepLatency, noteTaskAnchor,
    ensureLocalEngines, maybeAnchorRequest, maybeLongStepAnchor, maybeInjectUserProfile,
    maybeTriggerRecall, isDisposed: () => disposed,
  });

  const { onSessionEvent } = createContextSessionHooks({
    config, runtime, activeTurns, latencyTurns, injectionTurns, storeOfSession,
    triggerStateOf, finishTurnLatency, finishTurnInjection, scheduleTurnEndMaintenance,
    ensureLocalEngines, clearTurnIdleStop, scheduleTurnIdleStop, bumpTurnGeneration,
    rememberConversation, isDisposed: () => disposed,
  });

  ctx.effect(() => () => {
    disposed = true;
    clearTurnIdleStop();
    // The engine lifecycle owns two timers (idle stop and a failed-stop retry).
    // Without this, a plugin reload leaves the old closure able to stop the new
    // instance's local engines.
    disposeEngineLifecycle();
    // A plugin reload must not leave a prefetch timer holding the old config
    // and store; the next turn re-arms one.
    cancelHotPrefetch();
    // The same applies to deferred auto-RAG refreshes scheduled after a write:
    // a retry may be minutes away and must not run under the next activation.
    cancelRagRefresh();
    // Do NOT clear snapshotCounters/pressureResets here: the runtime bag is
    // intentionally reused by the next activation so a running session does
    // not get an extra automatic clear just because the plugin was reloaded.
  });
  ctx.effect(() => ctx.on('agent/pre-step', onPreStep));
  ctx.effect(() => ctx.on('session/event', onSessionEvent));
  ctx.effect(() => ctx.on('session/disposed', /** @param {any} session */ (session) => {
    const id = String(session?.id);
    clearCitationHits(runtime, id);
    snapshotCounters.delete(id);
    pressureResets.delete(id);
    latencyTurns.delete(id);
    injectionTurns.delete(id);
    counters.delete(id);
    pending.delete(id);
    anchorState.delete(id);
    taskAnchors.delete(id);
    taskTurns.delete(id);
    taskProgress.delete(id);
    taskLatest.delete(id);
    taskPrevious.delete(id);
    clearRetrievalMode(id);
    // A disposed session will never emit its turn/end; drop it so a per-turn
    // stop is not blocked forever by a stale active-turn entry.
    const wasActive = activeTurns.delete(id);
    noteLiveSession(id, false);
    // Closing the last main session is an idle moment exactly like turn/end:
    // without this, a `turn`-started engine would stay resident until some
    // unrelated turn ended or DSH exited, and nothing explained the VRAM.
    if (wasActive && !session?.header?.parentSession
      && config.engineLifecycle === 'turn' && activeTurns.size === 0) {
      scheduleTurnIdleStop();
    }
  }));
  ctx.effect(() => ctx.on('session/created', /** @param {any} session */ (session) => {
    if (!session || Boolean(session.header?.parentSession)) return;
    rememberConversation(session, { initLayers: true });
  }));

  // `always`: bring the runnable local models up at plugin load. A manual
  // "stop" in the panel still wins until the next turn's pre-step re-ensures
  // them; the panel start/stop buttons are never gated by this mode.
  if (config.engineLifecycle === 'always') void ensureLocalEngines('always');
}

/**
 * Wait for every background turn-end maintenance chain and pending surface
 * clear started by this runtime. Tests use it instead of sleeping; production
 * code never needs to block on these tasks.
 * @param {any} runtime
 */
export async function drainContextMaintenance(runtime) {
  if (!runtime || typeof runtime !== 'object') return;
  for (let round = 0; round < 100; round += 1) {
    const chains = runtime.turnEndChains instanceof Map ? [...runtime.turnEndChains.values()] : [];
    const clears = runtime.clearQueues instanceof Map ? [...runtime.clearQueues.values()] : [];
    if (chains.length === 0 && clears.length === 0) return;
    await Promise.allSettled([...chains, ...clears]);
  }
}

/**
 * Register the three tools on the plugin's context.
 *
 * Each registration goes through `ctx.effect` so unloading the plugin removes
 * it; a failure for one tool (for example a future name clash) must not take
 * the other two down with it.
 */
