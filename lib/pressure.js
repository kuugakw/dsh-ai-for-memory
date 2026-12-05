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

/** One human-readable line for tool output and the compaction log. */
/** @param {any} pressure */
export function formatPressure(pressure) {  const percent = usagePercentOf(pressure);
  if (percent === null) return '未知（还没有请求记录）';
  return `${percent}%（${Math.round(Number(pressure.pressureTokens))}/${Math.round(Number(pressure.contextWindow))} tokens）`;
}
