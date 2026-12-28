/**
 * Per-turn injection and latency telemetry for context management.
 *
 * The runtime maps are owned by the orchestrator; this module only accumulates
 * samples and flushes them to the session store at turn end.
 */
import { recordTurnInjection } from './injection-metrics.js';
import { estimateTextTokens, recordTurnLatency } from './latency.js';

/**
 * @param {{
 *   latencyTurns: Map<string, any>,
 *   injectionTurns: Map<string, any>,
 *   storeOfSession: (session: any) => any,
 *   getService: (name: string) => any,
 * }} deps
 */
export function createContextTurnMetrics(deps) {
  const { latencyTurns, injectionTurns, storeOfSession, getService } = deps;

  /**
   * Heuristic token price of one shadowed surface node.
   *
   * @param {any} session
   * @param {any} seq
   * @returns {number}
   */
  const priceOfNode = (session, seq) => {
    try {
      const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined;
      if (!event) return 0;
      const message = typeof session.deriveEventMessage === 'function'
        ? session.deriveEventMessage(event) : null;
      if (!message) return 0;
      const meter = getService('tokenMeter');
      if (meter && typeof meter.estimateMessage === 'function') {
        const estimated = Number(meter.estimateMessage(message)) || 0;
        if (estimated > 0) return estimated;
      }
      return Math.ceil(JSON.stringify(message.content ?? '').length / 4);
    } catch {
      return 0;
    }
  };

  /**
   * Record the independent per-turn injection ledger. Unlike the latency
   * sample this runs even when the turn contributed zero tokens, so the panel
   * can show "0" turns instead of silently omitting them.
   *
   * @param {any} session
   * @param {any} event
   * @param {{onlyIfPresent?: boolean, merge?: boolean}} [options]
   */
  const finishTurnInjection = (session, event, options = {}) => {
    try {
      if (!session?.id || session.header?.parentSession) return;
      const id = String(session.id);
      const ledger = injectionTurns.get(id);
      if (options.onlyIfPresent === true && (!ledger || (Number(ledger.blocks) || 0) <= 0)) return;
      injectionTurns.delete(id);
      const store = storeOfSession(session);
      if (!store?.root) return;
      recordTurnInjection(store.root, {
        at: new Date().toISOString(),
        turn: Number.isFinite(Number(event?.data?.turn))
          ? Number(event.data.turn)
          : (ledger?.turn ?? null),
        session: id,
        tokens: Number(ledger?.tokens) || 0,
        chars: Number(ledger?.chars) || 0,
        blocks: Number(ledger?.blocks) || 0,
        bySource: ledger?.bySource ?? {},
        merge: options.merge === true,
      });
    } catch {
      // Injection telemetry must never fail a turn.
    }
  };

  /**
   * Estimated token price of one completed turn, used only to decide whether
   * the "always keep" turns alone exceed the absolute pressure budget. Display
   * `chars` clips each message to 4000 and is not a budget signal.
   *
   * @param {any} turn
   * @param {any} session
   */
  const turnCostOf = (turn, session) => {
    const seqs = Array.isArray(turn?.surfaceSeqs) ? turn.surfaceSeqs
      : (Array.isArray(turn?.seqs) ? turn.seqs : []);
    if (seqs.length === 0) return 0;
    return seqs.reduce((/** @type {number} */ sum, /** @type {number} */ seq) =>
      sum + priceOfNode(session, seq), 0);
  };

  /**
   * Count one model-visible text block the plugin is about to append. The
   * token estimate is attributed to the current pre-step; `notePreStepLatency`
   * moves it into the step's token array when the plugin calls `next()`.
   *
   * @param {any} session
   * @param {string} text
   * @param {string} [source]
   */
  const noteInjectedText = (session, text, source = 'other') => {
    try {
      if (!session?.id) return;
      const value = String(text ?? '');
      if (value === '') return;
      const id = String(session.id);
      const tokens = estimateTextTokens(value, getService('tokenMeter'));
      const entry = latencyTurns.get(id);
      if (entry) {
        entry.pendingTokens = (Number(entry.pendingTokens) || 0) + tokens;
        entry.chars = (Number(entry.chars) || 0) + value.length;
        latencyTurns.set(id, entry);
      }
      const ledger = injectionTurns.get(id) ?? {
        turn: Number.isFinite(Number(entry?.turn)) ? Number(entry.turn) : null,
        tokens: 0,
        chars: 0,
        blocks: 0,
        bySource: {},
      };
      if (ledger.turn === null && Number.isFinite(Number(entry?.turn))) ledger.turn = Number(entry.turn);
      ledger.tokens += tokens;
      ledger.chars += value.length;
      ledger.blocks += 1;
      const key = ['profile', 'anchor', 'trigger', 'reset'].includes(source) ? source : 'other';
      const bucket = ledger.bySource[key] ?? { tokens: 0, chars: 0, blocks: 0 };
      bucket.tokens += tokens;
      bucket.chars += value.length;
      bucket.blocks += 1;
      ledger.bySource[key] = bucket;
      injectionTurns.set(id, ledger);
    } catch {
      // Token telemetry must never affect the step.
    }
  };

  /**
   * Accumulate the synchronous plugin cost of one pre-step into its turn. The
   * sample is written at turn/end, so the hot path pays only an array push.
   *
   * @param {any} payload
   * @param {number} ms
   */
  const notePreStepLatency = (payload, ms) => {
    try {
      const session = payload?.agent?.session;
      if (!session?.id || session.header?.parentSession || !Number.isFinite(ms) || ms < 0) return;
      const id = String(session.id);
      const entry = latencyTurns.get(id) ?? {
        turn: Number.isFinite(Number(payload?.turn)) ? Number(payload.turn) : null,
        session: id,
        steps: [],
        stepTokens: [],
        totalMs: 0,
        chars: 0,
        pendingTokens: 0,
      };
      if (entry.turn === null && Number.isFinite(Number(payload?.turn))) entry.turn = Number(payload.turn);
      entry.steps.push(ms);
      entry.stepTokens.push(Number(entry.pendingTokens) || 0);
      entry.pendingTokens = 0;
      entry.totalMs += ms;
      if (entry.steps.length > 200) {
        entry.steps.shift();
        entry.stepTokens.shift();
      }
      latencyTurns.set(id, entry);
    } catch {
      // Latency telemetry must never affect the step.
    }
  };

  /**
   * Close one turn's latency sample. Called before the turn/end handler starts
   * its own work, so the sample describes the pre-steps, not this cleanup.
   *
   * @param {any} session
   * @param {any} event
   */
  const finishTurnLatency = (session, event) => {
    try {
      if (!session?.id || session.header?.parentSession) return;
      const id = String(session.id);
      const entry = latencyTurns.get(id);
      if (!entry) return;
      latencyTurns.delete(id);
      if (!Array.isArray(entry.steps) || entry.steps.length === 0) return;
      const store = storeOfSession(session);
      if (!store?.root) return;
      const stepTokens = Array.isArray(entry.stepTokens) ? entry.stepTokens : [];
      const turnTokens = stepTokens.reduce((/** @type {number} */ sum, /** @type {any} */ value) => sum + (Number(value) || 0), 0);
      recordTurnLatency(store.root, {
        at: new Date().toISOString(),
        turn: Number.isFinite(Number(event?.data?.turn)) ? Number(event.data.turn) : entry.turn,
        session: id,
        steps: entry.steps,
        stepTokens,
        totalMs: entry.totalMs,
        tokens: turnTokens,
        chars: Number(entry.chars) || 0,
      });
    } catch {
      // Never fail a turn because its latency sample could not be written.
    }
  };

  return { priceOfNode, finishTurnInjection, turnCostOf, noteInjectedText, notePreStepLatency, finishTurnLatency };
}
