/**
 * Local engine lifecycle for context management: per-turn start, idle release
 * and the active-turn bookkeeping the panel and session disposal share.
 *
 * Split out of context-management.js.
 */

import { createEndpointGate, configuredEndpointBase, configuredEndpointIsDedicated } from './engine-gate.js';
import { clearAutoStartSkip, idleReleaseStillValid, localEngineStatus, noteAutoStartSkip, startLocalEngine, stopLocalEngine, turnMayClaimEngine } from './local-engine.js';
import { errorMessage } from './errors.js';
import { listLocalModelsCached } from './model-catalog.js';

/**
 * Pick at most one runnable model per kind.
 *
 * A model directory can contain several embeddings or rerankers (the owner may
 * keep an alternate quant next to the active one). Starting every runnable file
 * spends a second process, port and copy of the weights for no benefit: the
 * plugin only ever resolves one Embedding and one Rerank endpoint. An explicit
 * default wins; without one, prefer an engine that is already ready/starting,
 * then the model named by the endpoint config, then catalog order.
 *
 * @param {Array<{id: string, kind: string, modelsRoot?: string}>} models
 * @param {{embedding?: string, rerank?: string, chat?: string}} [preferred]
 * @param {Map<string, any>} [statuses]
 * @param {number} [limit] - max models per kind; 0 disables automatic starts
 * @returns {Array<{id: string, kind: string, modelsRoot?: string}>}
 */
export function selectEngineModels(models, preferred = {}, statuses = new Map(), limit = 1) {
  const groups = new Map();
  for (const model of Array.isArray(models) ? models : []) {
    if (!model || typeof model.id !== 'string' || model.id === '') continue;
    const kind = String(model.kind ?? '').toLowerCase();
    if (kind !== 'embedding' && kind !== 'rerank' && kind !== 'chat') continue;
    // Chat is opt-in: a chat GGUF on disk must never be started just because it
    // exists, so installs without an explicit `enginePreferredChat` keep their
    // previous endpoints untouched.
    if (kind === 'chat' && String((/** @type {any} */ (preferred ?? {})).chat ?? '').trim() === '') continue;
    const list = groups.get(kind) ?? [];
    list.push(model);
    groups.set(kind, list);
  }
  const max = Number.isInteger(limit) ? Math.max(0, Math.min(20, limit)) : 1;
  if (max === 0) return [];
  const selected = [];
  for (const [kind, list] of groups) {
    // `kind` comes from a Map iteration and is not narrowed here, so index the
    // preference through a plain string record instead of the literal shape.
    const preferredByKind = /** @type {Record<string, string | undefined>} */ (preferred);
    const wanted = String(preferredByKind[kind] ?? '').trim().toLowerCase();
    const rank = (/** @type {any} */ model) => {
      const status = statuses.get(model.id);
      const active = status?.ready === true || status?.starting === true ? 1 : 0;
      const id = String(model.id).toLowerCase();
      const match = wanted !== '' && (id.includes(wanted) || wanted.includes(id)) ? 2 : 0;
      // An explicit default must beat an already-running alternate; otherwise
      // changing the default would never take effect while the old model is
      // still up. With no preference, keeping the live engine avoids a churn.
      return match * 2 + active;
    };
    list.sort((/** @type {any} */ left, /** @type {any} */ right) => rank(right) - rank(left));
    selected.push(...list.slice(0, max));
  }
  return selected;
}

const DEFAULT_ENGINE_API = {
  clearAutoStartSkip,
  idleReleaseStillValid,
  localEngineStatus,
  noteAutoStartSkip,
  startLocalEngine,
  stopLocalEngine,
  turnMayClaimEngine,
};

/**
 * Create the engine lifecycle bound to one plugin config/runtime pair.
 *
 * @param {any} config
 * @param {any} runtime
 * @param {{ engineApi?: any, runnableModels?: any, endpointGate?: any, retryStopMs?: number, turnIdleStopMs?: number }} [options]
 */
export function createEngineLifecycle(config, runtime, options = /** @type {{engineApi?: any, runnableModels?: any, endpointGate?: any, retryStopMs?: number, turnIdleStopMs?: number}} */ ({})) {
  const engineApi = options.engineApi ?? DEFAULT_ENGINE_API;
  const modelsFor = options.runnableModels ?? (() => runnableEngineModels());
  const endpointGate = options.endpointGate ?? createEndpointGate();
  // ---- local engine lifecycle ---------------------------------------------
  // The three modes are deliberately narrow: they only ever touch runnable
  // llama.cpp models that the catalog discovered on disk. A missing GGUF
  // binary, an unreachable service or a model without `llama-server` support
  // produces one warning and a 60s cooldown instead of a start attempt every
  // turn.
  const ENGINE_START_COOLDOWN_MS = 60000;
  const engineStartFailures = new Map();
  // Last base URL that made us skip a model, so the "why didn't it start?"
  // notice is logged once per reason instead of every turn.
  const engineSkipLogged = new Map();
  const engineTurnStarted = new Set();
  // Engines this plugin started itself (never adopted ones). Only these may be
  // claimed by a new turn again; an engine the user started by hand must survive
  // the per-turn idle release.
  const engineOwned = new Set();
  // Stop attempts that failed or threw. Clearing the claim group must not lose
  // these ids: otherwise the process keeps holding VRAM forever because no
  // later idle pass knows it still has to be stopped.
  const engineStopPending = new Set();
  /** @type {any} */
  let engineStopRetryTimer = null;
  const configuredRetryMs = Number(options?.retryStopMs);
  const ENGINE_STOP_RETRY_MS = Number.isFinite(configuredRetryMs) && configuredRetryMs > 0
    ? configuredRetryMs : 30000;
  const configuredIdleMs = Number(options?.turnIdleStopMs);
  // Bumped on every main-session turn start. A release scheduled before the
  // bump must abort: the turn it worked for is no longer the current one.
  let turnGeneration = 0;
  // Set while an idle release is running, so a turn that starts meanwhile waits
  // for it instead of racing a stopLocalEngine it cannot see.
  /** @type {any} */
  let idleStopInFlight = null;
  // `turn` keeps engines warm across consecutive turns instead of killing a
  // model that may still be reading weights when a short turn ends. The idle
  // window also makes the mode do what it is actually good for: release VRAM
  // after a quiet period, not cold-start 1.3 GB between every two turns.
  const TURN_IDLE_STOP_MS = Number.isFinite(configuredIdleMs) && configuredIdleMs > 0
    ? configuredIdleMs : 120000;
  /** @type {any} */
  let turnIdleStopTimer = null;
  const clearTurnIdleStop = () => {
    if (turnIdleStopTimer !== null) {
      clearTimeout(turnIdleStopTimer);
      turnIdleStopTimer = null;
    }
  };
  const scheduleTurnIdleStop = () => {
    clearTurnIdleStop();
    // Capture the generation the release is for. A turn that starts after this
    // point bumps it and the release must not stop engines for a dead window.
    const generation = turnGeneration;
    turnIdleStopTimer = setTimeout(() => {
      turnIdleStopTimer = null;
      if (config.engineLifecycle !== 'turn') return;
      // Another main conversation may still be working through a long tool
      // call that emits no session events. Keep the engines warm and re-check
      // later instead of killing them under that session.
      if (activeTurns.size > 0) {
        scheduleTurnIdleStop();
        return;
      }
      // An active turn is not itself proof that the engine is in use: a long
      // tool call or a thinking step emits no session events. The timer is
      // re-armed on every event, so firing here means the conversation has been
      // quiet for the whole idle window. A later event re-ensures the engine.
      void stopTurnLocalEngines(generation);
    }, TURN_IDLE_STOP_MS);
    // A pending idle stop must never keep the plugin process alive.
    turnIdleStopTimer.unref?.();
  };
  // Main-session turns currently running. A per-turn stop waits until this is
  // empty so one conversation ending cannot kill an engine another one uses.
  // Reuse the set carried by the runtime: an in-process HMR update while
  // another session is mid-turn must not forget that the session is active.
  const activeTurns = runtime?.activeTurns instanceof Set ? runtime.activeTurns : new Set();
  // The panel API shares this runtime; exposing the live set lets it refuse a
  // repair for a conversation streaming in another tab, not just the newest
  // finished one.
  if (runtime && typeof runtime === 'object') runtime.activeTurns = activeTurns;

  const runnableEngineModels = () => {
    let catalog;
    try {
      catalog = listLocalModelsCached('', 5000, config.localModelsRoot);
    } catch {
      return [];
    }
    const models = [];
    for (const category of catalog?.categories ?? []) {
      for (const model of category?.models ?? []) {
        if (model?.runnable !== true) continue;
        const kind = String(model.kind ?? '').toLowerCase();
        if (kind === 'chat') {
          // Chat is opt-in: without an explicit `enginePreferredChat` the
          // external endpoint path stays exactly as before and chat GGUFs
          // sitting on disk are never started.
          if (String(config.enginePreferredChat ?? '').trim() === '') continue;
        } else if (kind !== 'embedding' && kind !== 'rerank') continue;
        if (model.engine !== '' && model.engine !== 'llama.cpp') continue;
        models.push({ id: model.id, kind, modelsRoot: model.modelsRoot });
      }
    }
    return models;
  };

  /**
   * Start the runnable local models that are not already up.
   *
   * A configured endpoint wins when it answers: the local engine is the
   * fallback for "no service configured" and "configured service is down", so a
   * reachable endpoint (the usual manually managed llama-server, or a cloud
   * provider) must not be duplicated by a second process on another port.
   *
   * @param {any} mode
   */
  const ensureLocalEngines = async (mode) => {
    if (mode !== 'always' && mode !== 'turn') return;
    // A turn that starts while an idle release is running must wait for the
    // release to settle: otherwise ensure sees a `ready`/`starting` engine that
    // the release is about to kill, skips the start, and the turn runs without
    // embedding/rerank while the release kills the model underneath it.
    if (mode === 'turn' && idleStopInFlight !== null) {
      try {
        await idleStopInFlight;
      } catch {
        // The release swallows its own per-engine errors; nothing to redo.
      }
    }
    const statuses = new Map(engineApi.localEngineStatus().map((/** @type {any} */ engine) => [engine.id, engine]));
    const models = selectEngineModels(modelsFor(), {
      // The explicit panel preference wins; the configured cloud/local endpoint
      // name remains the fallback for older profiles that never set it.
      embedding: config.enginePreferredEmbedding || config.externalEmbedModel,
      rerank: config.enginePreferredRerank || config.externalRerankModel,
      // No local fallback: chat engines start only when the panel names one.
      chat: config.enginePreferredChat,
    }, statuses, Number.isInteger(config.engineStartCount) ? config.engineStartCount : 1);
    if (models.length === 0) return;
    for (const model of models) {
      const { id, kind } = model;
      const status = statuses.get(id);
      if (status?.ready === true || status?.starting === true) {
        // Claim the engine before returning: it may already be up from the
        // previous turn, in which case there is no start promise to add the id.
        // Only engines this plugin started are claimable, so a hand-started or
        // adopted process is never killed by the per-turn release.
        if (mode === 'turn' && engineApi.turnMayClaimEngine(engineOwned, status)) {
          engineTurnStarted.add(id);
          engineStopPending.delete(id);
        }
        // Already up (or coming up): any old "skipped" note is stale.
        engineApi.clearAutoStartSkip(id);
        engineSkipLogged.delete(id);
        continue;
      }
      if ((engineStartFailures.get(id) ?? 0) > Date.now()) continue;
      if (await endpointGate.configuredEndpointReachable(kind, config)) {
        // The configured service already serves this kind; do not start a
        // second one. Record why, so a model that stays down can explain itself
        // in the panel instead of looking broken.
        const base = configuredEndpointBase(config, kind);
        const label = kind === 'embedding' ? 'Embedding' : kind === 'rerank' ? 'Rerank' : 'Chat';
        const reason = `检测到已配置的 ${label} 端点 ${base} 可用，已跳过本地自动启动`;
        engineApi.noteAutoStartSkip(id, {
          kind,
          base,
          dedicated: configuredEndpointIsDedicated(config, kind),
          reason,
        });
        if (engineSkipLogged.get(id) !== base) {
          engineSkipLogged.set(id, base);
          console.info(`[ai-for-memory] ${reason}：${id}`);
        }
        continue;
      }
      engineApi.clearAutoStartSkip(id);
      engineSkipLogged.delete(id);
      // Record before the async start: if the turn ends while the model is
      // still loading, the idle release must know it owns that process.
      if (mode === 'turn') {
        engineTurnStarted.add(id);
        engineStopPending.delete(id);
      }
      void engineApi.startLocalEngine({
        modelId: id,
        modelsRoot: model.modelsRoot,
        defaultBinary: config.localLlamaServer,
        engineRuntime: config.engineRuntime,
        dockerImage: config.engineDockerImage,
        dockerBinary: config.engineDockerBinary,
        dockerRunArgs: config.engineDockerRunArgs,
      }).then((/** @type {any} */ result) => {
        if (result?.cancelled === true) {
          // A stop that raced the load (explicit panel stop) must not leave a
          // cooldown or a scary warning behind: it was never a startup failure.
          engineStartFailures.delete(id);
          engineTurnStarted.delete(id);
          engineOwned.delete(id);
          engineStopPending.delete(id);
          return;
        }
        if (result?.ok === true) {
          engineStartFailures.delete(id);
          // An adopted process (left over from before this plugin load) is not
          // owned by this turn; never stop it just because a turn ended.
          if (result.engine?.adopted === true) {
            engineTurnStarted.delete(id);
            engineOwned.delete(id);
            return;
          }
          engineOwned.add(id);
          return;
        }
        engineStartFailures.set(id, Date.now() + ENGINE_START_COOLDOWN_MS);
        console.warn(`[ai-for-memory] 本地引擎自动启动失败：${id}：${result?.error ?? '未知错误'}`);
      }).catch((/** @type {any} */ error) => {
        engineStartFailures.set(id, Date.now() + ENGINE_START_COOLDOWN_MS);
        console.warn(`[ai-for-memory] 本地引擎自动启动失败：${id}：${errorMessage(error)}`);
      });
      // Do not await the model load: the pre-step caller must never wait for
      // it, and the next ensure sees `starting` and skips the duplicate.
    }
  };

  const clearEngineStopRetry = () => {
    if (engineStopRetryTimer !== null) {
      clearTimeout(engineStopRetryTimer);
      engineStopRetryTimer = null;
    }
  };

  /** @param {string} id */
  const attemptStopEngine = async (id) => {
    try {
      // Idle stop means "release the GPU now": cancel an in-flight load
      // instead of waiting for the weights and CUDA context to settle, which
      // is the very thing this stop exists to free.
      const stopped = await engineApi.stopLocalEngine(id, { cancelStart: true });
      if (stopped?.ok === true) {
        engineOwned.delete(id);
        engineStopPending.delete(id);
        console.info(`[ai-for-memory] 每轮模式空闲，已释放本地引擎 ${id}`);
        return true;
      }
      console.warn(`[ai-for-memory] 每轮模式停止本地引擎未完成：${id}：${stopped?.error ?? '未知原因'}`);
    } catch (error) {
      console.warn(`[ai-for-memory] 每轮模式停止本地引擎失败：${id}：${errorMessage(error)}`);
    }
    // Keep ownership and the id: a later retry can still stop this process.
    engineStopPending.add(id);
    return false;
  };

  const scheduleEngineStopRetry = () => {
    if (engineStopRetryTimer !== null || engineStopPending.size === 0) return;
    engineStopRetryTimer = setTimeout(() => {
      engineStopRetryTimer = null;
      if (engineStopPending.size > 0) void retryPendingEngineStops();
    }, ENGINE_STOP_RETRY_MS);
    engineStopRetryTimer.unref?.();
  };

  const retryPendingEngineStops = async () => {
    if (engineStopPending.size === 0) return;
    // Do not fight an active turn for a process it may be using, and do not
    // overlap another stop pass. Both cases keep the ids for a later retry.
    if (activeTurns.size > 0 || idleStopInFlight !== null) {
      scheduleEngineStopRetry();
      return;
    }
    // The timed retry is an idle release too. Setting the same in-flight
    // promise as the normal idle path makes ensure() wait for it: without this,
    // a turn that starts while stopLocalEngine is awaiting would claim a ready
    // engine, then the retry would kill the process the turn just adopted.
    const run = (async () => {
      const ids = [...engineStopPending];
      engineStopPending.clear();
      for (const id of ids) {
        // A new turn may have claimed the engine after the failed stop.
        if (engineTurnStarted.has(id)) continue;
        await attemptStopEngine(id);
      }
      if (engineStopPending.size > 0) scheduleEngineStopRetry();
    })();
    idleStopInFlight = run;
    try {
      await run;
    } finally {
      if (idleStopInFlight === run) idleStopInFlight = null;
    }
  };

  /**
   * @param {any} generation
   */
  const stopTurnLocalEngines = async (generation) => {
    const run = (async () => {
      // Any turn that started after the release was scheduled cancels it: that
      // turn owns the engines now.
      if (generation !== turnGeneration) {
        console.info('[ai-for-memory] 新一轮已开始，取消本地引擎空闲释放');
        return;
      }
      const ids = [...engineTurnStarted, ...engineStopPending];
      engineTurnStarted.clear();
      engineStopPending.clear();
      for (const id of ids) {
        // A new turn may have claimed the engine again (or bumped the generation)
        // while we were awaiting a previous stop; killing it then would leave
        // that turn without RAG.
        if (!engineApi.idleReleaseStillValid({
          generation, currentGeneration: turnGeneration, claimed: engineTurnStarted, id,
        })) continue;
        await attemptStopEngine(id);
      }
      // A failed stop keeps its id and is retried even if no further turn ends.
      if (engineStopPending.size > 0) scheduleEngineStopRetry();
    })();
    idleStopInFlight = run;
    try {
      await run;
    } finally {
      if (idleStopInFlight === run) idleStopInFlight = null;
    }
  };


  return {
    activeTurns,
    ensure: ensureLocalEngines,
    clearTurnIdleStop,
    scheduleTurnIdleStop,
    bumpTurnGeneration: () => { turnGeneration += 1; },
    stop: stopTurnLocalEngines,
    dispose: () => { clearTurnIdleStop(); clearEngineStopRetry(); },
  };
}
