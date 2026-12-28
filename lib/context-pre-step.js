/**
 * Pre-step orchestration: provider-switch handoff, pressure reset, manual
 * clear queue and the ordered notice injection sequence.
 */
import { errorMessage } from './errors.js';
import { incomingRequestText } from './context-turn-helpers.js';
import { isFeatureDisabled } from './tool-names.js';

/**
 * @param {{
 *   config: any,
 *   runtime: any,
 *   pending: Map<string, any>,
 *   latencyTurns: Map<string, any>,
 *   pressureResets: Map<string, any>,
 *   pressureResetKey: (session: any, step?: number) => any,
 *   maybePressureReset: (session: any, payload: any) => Promise<boolean>,
 *   runTopicalClear: (session: any, options?: any) => any,
 *   notePreStepLatency: (payload: any, ms: number) => void,
 *   noteTaskAnchor: (session: any, text: string, turn?: number | null) => void,
 *   ensureLocalEngines: (mode: any) => any,
 *   maybeAnchorRequest: (session: any, payload: any) => Promise<any>,
 *   maybeLongStepAnchor: (session: any, payload: any) => Promise<any>,
 *   maybeInjectUserProfile: (session: any, payload: any) => Promise<any>,
 *   maybeTriggerRecall: (session: any, payload: any) => Promise<any>,
 *   isDisposed: () => boolean,
 * }} input
 */
export function createContextPreStep(input) {
  const {
    config, runtime, pending, latencyTurns, pressureResets, pressureResetKey,
    maybePressureReset, runTopicalClear, notePreStepLatency, noteTaskAnchor,
    ensureLocalEngines, maybeAnchorRequest, maybeLongStepAnchor, maybeInjectUserProfile,
    maybeTriggerRecall, isDisposed,
  } = input;

  /**
   * Finish a pending provider-switch handoff before anything else in the step.
   *
   * Switching model providers does not carry the conversation to the new
   * server, so the old window must be cleared first. A handoff that cannot
   * complete cleanly throws (the request is aborted, the handoff stays queued
   * for the next user request); an abort lets this step proceed untouched.
   *
   * @param {any} session
   * @param {any} payload
   * @param {string} id
   * @returns {Promise<{aborted: boolean, switched: boolean}>}
   */
  const finishModelSwitchHandoff = async (session, payload, id) => {
    const requestText = incomingRequestText(payload);
    const step = Number(payload?.step ?? 1);
    // A switch is only safe to finish at a fresh user request. If a previous
    // attempt failed, later tool steps must not fall through and send the old
    // window to the new provider just because there is no new user text to
    // anchor a reset.
    if (step > 1 || requestText === '') {
      if (payload.signal?.aborted) return { aborted: true, switched: false };
      throw new Error('模型切换前的上下文清理尚未完成，已中止本次请求，避免把旧窗口发给新服务商；请发送新的用户消息以触发重试。');
    }
    const forcedKey = pressureResetKey(session);
    let switched;
    try {
      switched = (await runTopicalClear(session, {
        label: 'model-switch-handoff',
        hardReset: true,
        hardReload: true,
        immediate: true,
        // A failed clear must not be mistaken for "nothing to clear":
        // proceeding would send the old window to the new provider.
        throwOnError: true,
        signal: payload.signal,
        taskRequest: requestText,
      })) === true;
    } catch (error) {
      if (payload.signal?.aborted) return { aborted: true, switched: false };
      // Keep `modelSwitchHandoffs` intact: the next user request retries the
      // hard reset instead of silently leaking the old context.
      throw new Error(`模型切换前的上下文清理失败，已中止本次请求；handoff 保留到下一次重试：${errorMessage(error)}`, { cause: error });
    }
    // An abort raced the clear; leave the handoff queued for the next usable
    // request rather than consuming it without a replacement.
    if (isDisposed()) return { aborted: true, switched: false };
    if (payload.signal?.aborted) return { aborted: true, switched: false };
    runtime.modelSwitchHandoffs.delete(id);
    // Do not let the next tool step repeat the usage-pressure reset against
    // the measurement that was taken before this handoff.
    if (switched) pressureResets.set(id, forcedKey);
    return { aborted: false, switched };
  };

  /**
   * @param {any} payload
   * @param {any} next
   */
  const onPreStep = async (payload, next) => {
    const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const baseProceed = typeof next === 'function' ? next : (/** @returns {undefined} */ () => undefined);
    let measured = false;
    // Measure only up to the point the plugin relinquishes the request. The
    // model call itself is outside the plugin's SLO.
    const proceed = (/** @type {any[]} */ ...args) => {
      if (!measured) {
        measured = true;
        notePreStepLatency(payload, (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt);
      }
      return baseProceed(...args);
    };
    const session = payload?.agent?.session;
    if (!session || !session.id) return proceed();
    if (isDisposed()) return proceed();
    const id = String(session.id);
    if (!session.header?.parentSession && !latencyTurns.has(id)) {
      latencyTurns.set(id, {
        turn: Number.isFinite(Number(payload?.turn)) ? Number(payload.turn) : null,
        session: id,
        steps: [],
        stepTokens: [],
        totalMs: 0,
        chars: 0,
        pendingTokens: 0,
      });
    }
    // Remember the task this session is working on, so a hard reset mid-turn
    // can restate it and search memory with it instead of a follow-up word.
    if (!isFeatureDisabled(config, 'aim_context') && Number(payload?.step ?? 1) <= 1) {
      noteTaskAnchor(session, incomingRequestText(payload), Number(payload?.turn));
    }
    const request = pending.get(id);
    // `turn` and `always` modes start runnable local models before the first
    // model request of a turn; the start is fire-and-forget so a slow model
    // load never delays the request (evidence/RAG falls back until it is up).
    // A configured endpoint that already answers suppresses the start entirely.
    if (!session.header?.parentSession) void ensureLocalEngines(config.engineLifecycle);
    // Switching to another model provider does not carry this session's
    // context to that server. On the next real user input, force the same
    // hard-reset + task-brief reload used by the usage-pressure path, even
    // when the measured pressure is below the configured threshold.
    let switched = false;
    if (isFeatureDisabled(config, 'aim_context')) runtime.modelSwitchHandoffs?.delete?.(id);
    const handoff = !isFeatureDisabled(config, 'aim_context')
      && runtime.modelSwitchHandoffs instanceof Set
      && runtime.modelSwitchHandoffs.has(id);
    // Independent of autoEnabled: switching providers must not send the old
    // conversation to the new server just because automatic tidying is off.
    // This runs before the manual-clear branch too: a queued manual clear must
    // never become a path around a pending provider switch.
    if (handoff) {
      const outcome = await finishModelSwitchHandoff(session, payload, id);
      if (isDisposed()) {
        // Do not leak the old window to a new provider after an upgrade. Keep
        // the handoff in the (shared) runtime so the next activation retries.
        if (handoff) {
          throw new Error('插件升级中断了模型切换前的上下文清理，已中止本次请求；handoff 保留到新插件重试。');
        }
        return proceed();
      }
      if (outcome.aborted) return proceed();
      switched = outcome.switched;
    }
    if (!request || typeof request !== 'object' || request.mode !== 'immediate') {
      if (!switched) await maybePressureReset(session, payload);
      if (isDisposed()) return proceed();
      await injectStepNotices(session, payload);
      return proceed();
    }
    // An aborted step must not rewrite the surface; leave the request for the
    // next usable boundary.
    if (payload.signal?.aborted) return proceed();
    try {
      await runTopicalClear(session, {
        label: 'before-clear',
        immediate: true,
        signal: payload.signal,
      });
    } finally {
      // Only consume the exact request this handler started with; a newer
      // manual request queued meanwhile must survive. If this step aborted
      // while the clear was running, keep the request for the next usable
      // boundary instead of silently dropping it.
      if (!isDisposed() && payload.signal?.aborted !== true && pending.get(id) === request) pending.delete(id);
    }
    if (isDisposed()) return proceed();
    await injectStepNotices(session, payload);
    return proceed();
  };

  /**
   * The notice sequence that runs before the request is built.
   *
   * Order matters: the anchor restates the running task, the profile adjusts
   * the answer's tone, and the trigger note is delivered last so it lands in
   * this exact step. Both pre-step branches use it, once with and once without
   * a clear in between.
   *
   * @param {any} session
   * @param {any} payload
   */
  const injectStepNotices = async (session, payload) => {
    if (isDisposed()) return;
    await maybeAnchorRequest(session, payload);
    if (isDisposed()) return;
    await maybeLongStepAnchor(session, payload);
    if (isDisposed()) return;
    await maybeInjectUserProfile(session, payload);
    if (isDisposed()) return;
    await maybeTriggerRecall(session, payload);
  };

  return { onPreStep };
}
