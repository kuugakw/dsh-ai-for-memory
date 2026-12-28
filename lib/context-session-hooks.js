/**
 * Session-event hook: turn lifecycle, citation use, model-switch marking,
 * write/failure trigger intents and turn-end cleanup dispatch.
 */
import { effectivePluginConfig } from './model-routing.js';
import { clearRetrievalMode, freezeRetrievalMode } from './retrieval-session.js';
import { markActivity, noteLiveSession } from './activity.js';
import { scheduleHotPrefetch } from './prefetch.js';
import { citedDocIds, clearCitationHits } from './citations.js';
import { recordCitationUse } from './citation-metrics.js';
import { textOfMessage } from './auto.js';
import { noteFailure, noteWriteIntent, writeTargetOf } from './trigger.js';
import { toolResultText } from './context-turn-helpers.js';
import { isFeatureDisabled } from './tool-names.js';

/**
 * @param {{
 *   config: any,
 *   runtime: any,
 *   activeTurns: Set<string>,
 *   latencyTurns: Map<string, any>,
 *   injectionTurns: Map<string, any>,
 *   storeOfSession: (session: any) => any,
 *   triggerStateOf: (id: string) => any,
 *   finishTurnLatency: (session: any, event: any) => void,
 *   finishTurnInjection: (session: any, event: any) => void,
 *   scheduleTurnEndMaintenance: (args: any) => void,
 *   ensureLocalEngines: (mode: any) => any,
 *   clearTurnIdleStop: () => void,
 *   scheduleTurnIdleStop: () => void,
 *   bumpTurnGeneration: () => void,
 *   rememberConversation: (session: any, options?: any) => any,
 *   isDisposed: () => boolean,
 * }} input
 */
export function createContextSessionHooks(input) {
  const {
    config, runtime, activeTurns, latencyTurns, injectionTurns, storeOfSession,
    triggerStateOf, finishTurnLatency, finishTurnInjection, scheduleTurnEndMaintenance,
    ensureLocalEngines, clearTurnIdleStop, scheduleTurnIdleStop, bumpTurnGeneration,
    rememberConversation, isDisposed,
  } = input;

  /**
   * @param {any} session
   * @param {any} event
   */
  const onSessionEvent = (session, event) => {
    if (isDisposed() || !session || !event) return;
    const id = String(session.id);
    const isSubagent = Boolean(session.header?.parentSession);
    const turnEngine = !isSubagent && config.engineLifecycle === 'turn';
    if (turnEngine && event.type !== 'turn/start' && event.type !== 'turn/end') {
      // Re-arm the idle window on every observable step. If the engine was
      // released during a quiet period, ensure() brings it back before the next
      // search; if it is still warm this is a cheap status check.
      void ensureLocalEngines('turn');
      scheduleTurnIdleStop();
    }
    if (event.type === 'turn/start') {
      if (!isSubagent) {
        clearCitationHits(runtime, id);
        latencyTurns.delete(id);
        injectionTurns.delete(id);
        activeTurns.add(id);
        noteLiveSession(id, true);
        freezeRetrievalMode(id, effectivePluginConfig(config).ragMode);
        // A new turn cancels the idle release; consecutive short turns keep one
        // warm model instead of cold-starting it again after every turn.
        clearTurnIdleStop();
        bumpTurnGeneration();
        void ensureLocalEngines(config.engineLifecycle);
        scheduleTurnIdleStop();
        // Warm the hot layer while the model is still thinking about step 1:
        // the last thing this conversation read is overwhelmingly the first
        // thing the first tool call searches again. Deferred, debounced and
        // budgeted in lib/prefetch.js, so this is a hint, not a cost.
        const store = storeOfSession(session);
        if (store) scheduleHotPrefetch(store, config, { delayMs: 1000 });
      }
      return;
    }
    // DSH's own model bar and this plugin both commit `model/selection` on a
    // session switch. Remember it here so the next real user input gets the
    // context handoff, no matter which UI initiated the switch.
    if (event.type === 'assistant/message' && !isSubagent) {
      const message = event.data?.message ?? event.data ?? null;
      const text = textOfMessage(message);
      const cited = citedDocIds(runtime, id, text);
      if (cited.length > 0) {
        const store = storeOfSession(session);
        try {
          // Citation is the actual-use signal; injection/retrieval alone is
          // exposure. Do not block the event loop on the usage write.
          recordCitationUse(store?.root, cited, { session: id, source: 'assistant' });
          void Promise.resolve(store?.recordKnowledgeUsage(cited)).catch(() => {});
        } catch {
          // A citation from a disposed/foreign store is not an error.
        }
      }
      return;
    }
    if (event.type === 'turn/end') clearCitationHits(runtime, id);
    if (event.type === 'model/selection') {
      if (isFeatureDisabled(config, 'aim_context')) {
        runtime.modelSwitchHandoffs?.delete?.(id);
        return;
      }
      if (!isSubagent) {
        const data = event.data ?? {};
        const key = `${String(data.provider ?? '')}\u0000${String(data.model ?? '')}`;
        if (!(runtime.modelSelections instanceof Map)) runtime.modelSelections = new Map();
        const previous = runtime.modelSelections.get(id);
        runtime.modelSelections.set(id, key);
        if ((key !== '\u0000' && previous !== key)
          || (key === '\u0000' && !runtime.modelSwitchHandoffs?.has(id))) {
          if (!(runtime.modelSwitchHandoffs instanceof Set)) runtime.modelSwitchHandoffs = new Set();
          runtime.modelSwitchHandoffs.add(id);
        }
      }
      return;
    }
    // A write is the other moment memory must be read: the next step builds on
    // the file, so conventions and past decisions filed under it have to be in
    // view before a second edit locks the wrong shape in. Record the target
    // here (arguments only, no results) and let the next pre-step search.
    if (event.type === 'tool/call') {
      if (!isSubagent && config.memoryTrigger !== false && config.triggerOnWrite !== false) {
        const data = event.data ?? {};
        const target = writeTargetOf(data.name, data.arguments);
        if (target !== '') noteWriteIntent(triggerStateOf(id), target);
      }
      return;
    }
    // A failed tool step is the strongest recall cue there is: the model is
    // about to retry, and the wall it just hit was usually hit before. Record it
    // cheaply here; the next pre-step decides whether memory can answer it.
    if (event.type === 'tool/result') {
      if (!isSubagent && config.memoryTrigger !== false && config.triggerOnError !== false) {
        noteFailure(triggerStateOf(id), toolResultText(event.data ?? {}));
      }
      return;
    }
    if (event.type !== 'turn/end') return;
    if (!isSubagent) {
      finishTurnLatency(session, event);
      finishTurnInjection(session, event);
      activeTurns.delete(id);
      noteLiveSession(id, false);
      clearRetrievalMode(id);
    }

    // `turn`: release the engines this mode started only after the conversation
    // has been quiet for TURN_IDLE_STOP_MS. Stopping at turn/end would SIGTERM
    // models that are still loading (short turns) and burn a cold start between
    // every two turns. A model the user started by hand (or one adopted from a
    // previous DSH process) is not in `engineTurnStarted`, so switching modes
    // never kills a manual run.
    if (turnEngine) {
      scheduleTurnIdleStop();
    }

    // Conversations are the unit of independence, so activity is recorded for
    // every one of them; the panel uses it to default to "the conversation in use".
    if (!isSubagent) {
      markActivity(runtime, id);
      // Fallback for conversations that predate this plugin load: ensure the
      // directory exists and refresh the generated title.
      rememberConversation(session);
    }

    scheduleTurnEndMaintenance({ session, event, isSubagent });
  };

  return { onSessionEvent };
}
