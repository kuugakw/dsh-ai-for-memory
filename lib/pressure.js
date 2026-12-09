/**
 * Context-pressure helpers.
 *
 * DSH's `tokenMeter` service reports the latest logged provider prompt size
 * (`pressureTokens`) together with the routed model's capacity (`contextWindow`).
 * Both fields stay absent until a real request has been recorded, so every helper
 * here treats "not measured yet" as `null` rather than as 0%: an unmeasured
 * conversation must never look like an empty one.
 */

/** Percentage of the window in use (one decimal), or `null` when unmeasured. */
/** @param {any} pressure */
export function usagePercentOf(pressure) {
  const used = Number(pressure?.pressureTokens);
  const capacity = Number(pressure?.contextWindow);
  if (!Number.isFinite(used) || !Number.isFinite(capacity) || capacity <= 0 || used < 0) return null;
  return Math.round((used / capacity) * 1000) / 10;
}

/**
 * True when the measured usage has reached `percent` of the context window.
 * An unmeasured session or a non-positive threshold never triggers.
 *
 * Compare the raw token counts instead of the display percentage: 69950 /
 * 100000 is 69.95%, which rounds to 70 for display but is still below a 70%
 * threshold. Rounding here fired a full context clear before the real limit.
 */
/** @param {any} pressure @param {any} percent */
export function exceedsUsageThreshold(pressure, percent) {
  const used = Number(pressure?.pressureTokens);
  const capacity = Number(pressure?.contextWindow);
  if (!Number.isFinite(used) || !Number.isFinite(capacity) || capacity <= 0 || used < 0) return false;
  const threshold = Number(percent);
  if (!Number.isFinite(threshold) || threshold <= 0) return false;
  return used * 100 >= threshold * capacity;
}

/**
 * Absolute token cap: the provider prompt itself may not exceed `maxTokens`.
 *
 * A percentage alone is a poor budget on large-window models: 70% of a 1M
 * window is 700k tokens on every request of a long task. The absolute cap keeps
 * the per-request input bounded regardless of how large the window is.
 * @param {any} pressure
 * @param {any} maxTokens
 */
export function exceedsMaxTokens(pressure, maxTokens) {
  const used = Number(pressure?.pressureTokens);
  const cap = Number(maxTokens);
  if (!Number.isFinite(used) || used < 0) return false;
  if (!Number.isFinite(cap) || cap <= 0) return false;
  return used > cap;
}

/**
 * Either budget spent: the configured share of the window or the absolute cap.
 * @param {any} pressure
 * @param {any} percent
 * @param {any} maxTokens
 */
export function overBudget(pressure, percent, maxTokens) {
  return exceedsUsageThreshold(pressure, percent) || exceedsMaxTokens(pressure, maxTokens);
}

/**
 * Whether a measured over-budget window may clear again.
 *
 * One user turn of a real task runs over hundreds of tool steps and stays over
 * the token budget for all of them, so "over budget" alone cannot mean "clear
 * now": that fired on every step, wrote one growing archive per step and made a
 * 300-step turn archive 300 times. A window that is still the *same* window
 * (same turn and same request) may clear again only after the step cooldown and
 * at most `contextResetsPerTurn` times. A new turn or a new request is a new
 * window and clears immediately.
 *
 * @param {{turn?: number, seq?: number, step?: number}} window
 * @param {any} previous the window recorded by the last successful reset
 * @param {{contextResetCooldownSteps?: number, contextResetsPerTurn?: number}} config
 */
export function allowPressureReset(window, previous, config) {
  if (!previous || typeof previous !== 'object') return true;
  if (previous.turn !== window.turn || previous.seq !== window.seq) return true;
  const resets = Number(previous.count ?? 0);
  const cap = Number(config?.contextResetsPerTurn);
  if (Number.isFinite(cap) && cap > 0 && resets >= cap) return false;
  const cooldown = Number(config?.contextResetCooldownSteps);
  if (Number.isFinite(cooldown) && cooldown > 0) {
    const step = Number(window.step);
    const last = Number(previous.step);
    // An unrecorded step cannot prove the cooldown elapsed, so it never blocks:
    // the alternative would freeze every reset until step 20 of a session.
    if (Number.isFinite(step) && Number.isFinite(last) && step - last < cooldown) return false;
  }
  return true;
}

/** One human-readable line for tool output and the compaction log. */
/** @param {any} pressure */
export function formatPressure(pressure) {  const percent = usagePercentOf(pressure);
  if (percent === null) return '未知（还没有请求记录）';
  return `${percent}%（${Math.round(Number(pressure.pressureTokens))}/${Math.round(Number(pressure.contextWindow))} tokens）`;
}
