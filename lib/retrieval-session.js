/**
 * Per-turn retrieval-mode snapshot.
 *
 * `auto` normally resolves from live local-engine status. With
 * `engineLifecycle: 'turn'`, engine startup is fire-and-forget, so without a
 * snapshot the first search of a turn can be `local` and the second `hybrid`.
 * The context layer freezes the resolved mode at `turn/start` and clears it at
 * `turn/end`; tools then read the snapshot instead of probing again mid-turn.
 */

import { processCache } from './process-cache.js';

/** @type {Map<string, string>} */
const modes = processCache('retrieval-session.modes');

/** @param {string} sessionId @param {string} mode */
export function freezeRetrievalMode(sessionId, mode) {
  if (sessionId === '' || !['local', 'embedding', 'hybrid'].includes(mode)) return;
  modes.set(sessionId, mode);
}

/** @param {string} sessionId @returns {string|null} */
export function retrievalModeForSession(sessionId) {
  return modes.get(sessionId) ?? null;
}

/** @param {string} sessionId */
export function clearRetrievalMode(sessionId) {
  modes.delete(sessionId);
}
