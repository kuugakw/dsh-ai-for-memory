// @ts-check
/**
 * Automatic snapshot retention.
 *
 * `aim_memory action=snapshot` stores exact state objects in `snapshots/`.
 * The automatic pass stores the newest context window there every N turns, so
 * a conversation always has recent checkpoints. When the number grows past the
 * configured cap, retention removes the **most similar** older snapshots first:
 * near-duplicates add little, while a snapshot that covers a genuinely
 * different topic is worth keeping.
 *
 * The functions here are pure so the pruning policy can be tested without a
 * filesystem. `lib/store.js` does the actual deletion.
 */

import { topicSimilarity } from './similarity.js';

export const AUTO_SNAPSHOT_PREFIX = 'auto-snapshot-';

/** Snapshots at or above this similarity are treated as near-duplicates. */
export const AUTO_SNAPSHOT_SIMILARITY = 0.82;

/** True when a snapshot row was created by the automatic turn trigger. */
/** @param {any} row */
export function isAutoSnapshot(row) {
  if (!row || typeof row !== 'object') return false;
  if (typeof row.name === 'string' && row.name.startsWith(AUTO_SNAPSHOT_PREFIX)) return true;
  return row.metadata?.kind === 'auto-snapshot';
}

/** The text used for similarity: the archived window, or the state as JSON. */
/** @param {any} row */
export function snapshotText(row) {
  const state = row?.state;
  if (state && typeof state.text === 'string') return state.text;
  if (typeof row?.text === 'string') return row.text;
  return JSON.stringify(state ?? {});
}

/**
 * Decide which automatic snapshots to delete so at most `max` remain.
 *
 * Entries must be oldest-first. While over the cap:
 *  - find the most similar pair; if its similarity reaches `threshold`, delete
 *    the older member and keep the newer one (the old state is superseded);
 *  - otherwise delete the oldest entry, because even a diverse snapshot cannot
 *    stay once the hard cap is reached.
 *
 * @param {Array<{snapshot_id: string, text: string}>} entries oldest first
 * @param {{max?: number, threshold?: number, [key: string]: any}} [options]
 * @returns {{keep: any[], removed: Array<any & {similarity: number,
 *   reason: 'similar'|'oldest'}>}}
 */
export function planSnapshotPrune(entries, options = /** @type {any} */ ({})) {
  const max = typeof options.max === 'number' && Number.isInteger(options.max) && options.max > 0 ? options.max : 10;
  const threshold = typeof options.threshold === 'number'
    && Number.isFinite(options.threshold) ? options.threshold : AUTO_SNAPSHOT_SIMILARITY;
  const list = Array.isArray(entries)
    ? entries.filter((entry) => entry && typeof entry === 'object').slice()
    : [];
  /** @type {any[]} */
  const removed = [];
  if (list.length <= max) return { keep: list, removed };

  // Similarity is immutable, so build the matrix once. The old loop recomputed
  // every pair after each deletion (O(n^3)); with 200 auto snapshots that
  // blocked turn/end for seconds.
  const texts = list.map((entry) => snapshotText(entry));
  const scores = Array.from({ length: list.length }, () => new Float64Array(list.length));
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      scores[i][j] = topicSimilarity(texts[i], texts[j]);
      scores[j][i] = scores[i][j];
    }
  }
  const active = list.map((_, index) => index);

  while (active.length > max) {
    let best = null;
    for (let i = 0; i < active.length; i += 1) {
      for (let j = i + 1; j < active.length; j += 1) {
        const left = active[i];
        const right = active[j];
        const score = scores[left][right];
        if (!best || score > best.score) best = { left, right, score };
      }
    }
    if (best && best.score >= threshold && best.left !== undefined) {
      // Delete the older member: the newer state supersedes it.
      const older = best.left;
      active.splice(active.indexOf(older), 1);
      removed.push({
        ...list[older],
        similarity: Number(Math.min(1, best.score).toFixed(4)),
        reason: 'similar',
      });
    } else {
      const oldest = active.shift();
      if (oldest === undefined) break;
      removed.push({ ...list[oldest], similarity: 0, reason: 'oldest' });
    }
  }

  return {
    keep: active.map((index) => list[index]),
    removed,
  };
}
