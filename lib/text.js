/**
 * Bounded text presentation helpers for summaries and model-facing output.
 */

/** Truncate long text for model-facing summaries.
 * @param {any} text
 * @param {number} [limit]
 * @returns {string} */
export function clip(text, limit = 400) {
  const value = String(text ?? '');
  return value.length <= limit ? value : `${value.slice(0, limit)}…`;
}

/**
 * Truncate long text from the middle, keeping both ends.
 *
 * A digest line or a "recent progress" note usually opens with the request and
 * closes with the conclusion (or vice versa for tool output). Keeping only the
 * head silently drops the answer — the exact decay a long conversation shows —
 * so the head gets 60% of the budget and the tail 40%, joined by a marker.
 *
 * @param {any} text
 * @param {number} [limit]
 * @returns {string}
 */
export function clipBoth(text, limit = 400) {
  const value = String(text ?? '');
  const budget = Number.isFinite(limit) && Number(limit) > 8 ? Math.floor(Number(limit)) : 400;
  if (value.length <= budget) return value;
  const marker = '…（中段省略）…';
  const room = Math.max(2, budget - marker.length);
  const head = Math.ceil(room * 0.6);
  const tail = Math.max(1, room - head);
  return `${value.slice(0, head)}${marker}${value.slice(-tail)}`;
}
