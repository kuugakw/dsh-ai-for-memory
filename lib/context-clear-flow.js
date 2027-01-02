/**
 * Context pressure reset and clear policy orchestration.
 *
 * The actual surface rewrite and archive live in context-topical-clear; this
 * factory decides when usage pressure or round policy asks for a clear and
 * keeps the legacy compaction path behind topicalClear:false.
 */
import { errorMessage } from './errors.js';
import { ownEventsOf } from './own-events.js';
import { latestTurnStart } from './turn-activity.js';
import { incomingRequestText, latestUserSeq } from './context-turn-helpers.js';
import { allowPressureReset, overBudget, usagePercentOf } from './pressure.js';

/**
 * @param {{
 *   config: any,
 *   pending: Map<string, any>,
 *   turnEndChains: Map<string, any>,
 *   pressureResets: Map<string, any>,
 *   contextPressureOf: (session: any) => any,
 *   contextConfigOf: (session: any) => any,
 *   runTopicalClear: (session: any, options?: any) => any,
 *   getService: (name: string) => any,
 *   storeOfSession: (session: any) => any,
 *   recorderOf: (store: any) => (data: any) => void,
 *   isDisposed: () => boolean,
 * }} input
 */
export function createContextClearFlow(input) {
  const { config, pending, turnEndChains, pressureResets, contextPressureOf, contextConfigOf, runTopicalClear, getService, storeOfSession, recorderOf, isDisposed } = input;

  /**
   * The identity of one measured context window: the newest turn and the user
   * message that started it. The measured token count is deliberately *not* part
   * of the identity — it moves on every model step, which made every step of one
   * long turn look like a brand-new over-budget window and archive + clear again.
   * A forced handoff records the same key after it succeeds, so a later step
   * cannot immediately repeat the usage-pressure reset against the pre-handoff
   * measurement.
   *
   * @param {any} session
   * @param {number} [step]
   */
  const pressureResetKey = (session, step = 0) => {
    const events = ownEventsOf(session);
    // A tail scan is enough: the pressure key only needs the newest turn, and
    // building rendered turns here would re-render and JSON-roundtrip the whole
    // history before every pre-step check on long conversations.
    const latest = latestTurnStart(events);
    return {
      turn: latest?.turn ?? 0,
      seq: latestUserSeq(events),
      step: Number.isInteger(step) && step > 0 ? step : 0,
    };
  };

  /**
   * @param {any} session
   * @param {any} payload
   */
  const maybePressureReset = async (session, payload) => {
    if (!session || typeof session.ownEvents !== 'function') return false;
    if (session.header?.parentSession) return false;
    if (pending.has(String(session.id)) || turnEndChains.has(String(session.id))) return false;
    const policy = contextConfigOf ? contextConfigOf(session) : config;
    if (policy.autoEnabled !== true || payload?.signal?.aborted) return false;
    const pressure = contextPressureOf(session);
    // Either the share of the window or the absolute token cap triggers.
    if (!overBudget(pressure, policy.contextUsagePercent, policy.contextMaxTokens)) return false;
    const id = String(session.id);
    const step = Number(payload?.step ?? 0);
    const previous = pressureResets.get(id);
    const resetKey = pressureResetKey(session, step);
    // A completed turn that is over budget resets once; a single long turn that
    // stays over budget may reset again only after the cooldown (in steps) and at
    // most `contextResetsPerTurn` times. Both counters restart with the next user
    // turn, so the first reset of every turn is always allowed.
    if (!allowPressureReset(resetKey, previous, policy)) return false;
    const percent = usagePercentOf(pressure);
    const cleared = await runTopicalClear(session, {
      label: `auto-pressure-${percent}pct`,
      hardReset: true,
      hardReload: true,
      immediate: true,
      signal: payload.signal,
      taskRequest: incomingRequestText(payload),
      // The measured pressure is over budget; a fixed keep count must not make
      // the reset a no-op when the recent turns alone exceed the cap.
      pressureTrim: true,
    });
    // Only suppress another reset for this request when something was actually
    // removed. A skipped attempt must be allowed to retry at the next step.
    if (cleared !== true) return false;
    // Count the resets of this turn so the per-turn cap can keep a long task
    // from archiving on every step of its own working set.
    const sameTurn = previous && typeof previous === 'object' && previous.turn === resetKey.turn;
    pressureResets.set(id, {
      ...resetKey,
      count: (sameTurn ? Number(previous.count ?? 0) : 0) + 1,
    });
    return true;
  };

  /**
   * Legacy whole-window compaction, kept behind `topicalClear: false`.
   *
   * @param {any} session
   */
  const runCompaction = (session) => {
    const agents = getService('agents');
    const agent = agents && typeof agents.get === 'function' ? agents.get(session.id) : undefined;
    const compaction = getService('compaction');
    const record = recorderOf(storeOfSession(session));
    if (!agent || !compaction || typeof compaction.compactNow !== 'function') {
      record({ state: 'unavailable', error: 'compaction 服务不可用' });
      console.warn('[ai-for-memory] 上下文已归档，但当前 profile 未启用 compaction，无法清理会话上下文');
      return;
    }
    void (async () => {
      let statusStarted = false;
      const cancelStarted = () => {
        if (!statusStarted) return;
        try {
          if (storeOfSession(session)?.readCompactionStatus?.()?.state !== 'started') return;
        } catch {
          // The local flag still says this activation started it.
        }
        record({ state: 'skipped', reason: 'disposed' });
      };
      try {
        if (isDisposed()) return;
        record({ state: 'started', session: String(session.id) });
        statusStarted = true;
        if (typeof agent.whenIdle === 'function') await agent.whenIdle();
        if (isDisposed()) { cancelStarted(); return; }
        const result = await compaction.compactNow(agent, new AbortController().signal);
        if (isDisposed()) { cancelStarted(); return; }
        record({
          state: 'done',
          session: String(session.id),
          compacted: result ? (result.shadowedSeqs?.length ?? 0) : 0,
          tokens: result ? (result.shadowedTokenCount ?? 0) : 0,
          noop: result === null,
        });
        if (result) {
          console.info(`[ai-for-memory] 上下文已压缩：${result.shadowedSeqs?.length ?? 0} 条历史，约 ${result.shadowedTokenCount ?? 0} tokens`);
        }
      } catch (error) {
        if (isDisposed()) { cancelStarted(); return; }
        record({ state: 'error', session: String(session.id), error: String(errorMessage(error)) });
        console.error(`[ai-for-memory] 上下文压缩失败：${errorMessage(error)}`);
      }
    })();
  };

  /**
   * Run the configured clear policy for one conversation.
   *
   * @param {any} session
   * @param {string} [kind]
   * @param {any} [meta]
   */
  const runClear = (session, kind = 'auto', meta = /** @type {any} */ ({})) => {
    const policy = contextConfigOf ? contextConfigOf(session) : config;
    if (policy.topicalClear === false && meta.reason !== 'usage') {
      return runCompaction(session);
    }
    const label = kind === 'manual'
      ? 'before-clear'
      : meta.reason === 'usage'
        ? `auto-usage-${meta.percent ?? policy.contextUsagePercent}pct`
        : `auto-${policy.autoEveryRounds}rounds`;
    const usageReset = kind === 'auto' && meta.reason === 'usage';
    return runTopicalClear(session, {
      label,
      // Usage pressure is a hard reset: the whole completed window is archived
      // and removed. Pre-step resets reload a task brief; turn/end resets are
      // the "task is ending" case and leave no old context behind.
      hardReset: usageReset,
      hardReload: false,
      // Every-N-rounds is also a scheduled pass: if topic similarity rejects
      // everything, clear the oldest completed turns instead of silently
      // deferring the trigger.
      pressureFallback: kind === 'auto',
      pressureTrim: usageReset,
      // Even a turn-end clear must leave the running task restated; otherwise
      // the original goal disappears behind only an archive pointer.
      preserveTaskBrief: kind !== 'manual',
    });
  };

  return { pressureResetKey, maybePressureReset, runClear };
}
