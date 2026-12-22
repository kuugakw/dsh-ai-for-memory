/**
 * Process-local conversation activity.
 *
 * The plugin cannot ask DSH "which conversation is the user looking at", so it
 * keeps a small in-memory map of conversations that actually did something
 * (a finished turn or a memory tool call). The panel uses the newest entry as
 * the default conversation; nothing here is persisted. The live-turn set is
 * process-wide and survives an in-process plugin reload, but not a restart.
 *
 * Activity is display metadata only. It is never an authorization identity:
 * panel requests carry their own conversation in `SESSION_HEADER`, so several
 * tabs can interleave without a newer turn granting access to another tab.
 */

const ACTIVITY_CAP = 200;

/**
 * Process-wide live turns. `doctorSessions()` can be called without the plugin
 * runtime (tests, scripts, a direct import), but a conversation streaming in
 * this same process must still never be repaired. The context manager keeps
 * this set in sync with `turn/start` / `turn/end`.
 */
const LIVE_TURNS = (() => {
  const key = Symbol.for('dsh-ai-for-memory.live-turns.v1');
  const host = /** @type {any} */ (globalThis);
  if (!(host[key] instanceof Set)) host[key] = new Set();
  return /** @type {Set<string>} */ (host[key]);
})();

/** @param {any} sessionId @param {boolean} active */
export function noteLiveSession(sessionId, active) {
  const id = String(sessionId ?? '').trim().replace(/^session-/, '');
  if (id === '') return;
  if (active) {
    LIVE_TURNS.delete(id);
    LIVE_TURNS.add(id);
    if (LIVE_TURNS.size > 1000) {
      const oldest = LIVE_TURNS.values().next().value;
      if (typeof oldest === 'string') LIVE_TURNS.delete(oldest);
    }
  } else {
    LIVE_TURNS.delete(id);
  }
}

/** Live session ids, without the `session-` prefix. @returns {Set<string>} */
export function liveSessionIds() {
  return new Set(LIVE_TURNS);
}

/** Remember that a conversation was active. Never throws, never touches disk. */
/**
 * @param {any} runtime
 * @param {string} sessionId
 */
export function markActivity(runtime, sessionId) {
  if (!runtime || typeof sessionId !== 'string' || sessionId === '') return;
  if (!(runtime.activity instanceof Map)) runtime.activity = new Map();
  const map = runtime.activity;
  map.delete(sessionId);
  map.set(sessionId, Date.now());
  if (map.size > ACTIVITY_CAP) {
    for (const id of [...map.keys()].slice(0, map.size - ACTIVITY_CAP)) map.delete(id);
  }
}

/** Session id with the newest recorded activity, or `''`. */
/** @param {any} runtime */
export function recentSessionId(runtime) {
  const map = runtime?.activity;
  if (!(map instanceof Map) || map.size === 0) return '';
  let best = '';
  let bestTime = -1;
  for (const [id, time] of map) {
    if (time > bestTime) {
      best = id;
      bestTime = time;
    }
  }
  return best;
}

/**
 * True while a main conversation is running a turn in this DSH process.
 *
 * `activity` records finished turns, so it cannot answer "is this conversation
 * still writing its log". `installContextManagement` keeps that live set on the
 * runtime; the panel checks it before repairing an artifact, because a
 * conversation streaming in another tab is not the "recent" one.
 *
 * @param {any} runtime
 * @param {any} sessionId
 */
export function isSessionActive(runtime, sessionId) {
  const id = String(sessionId ?? '').trim().replace(/^session-/, '');
  if (id === '') return false;
  const active = runtime?.activeTurns;
  if (active instanceof Set) {
    for (const candidate of active) {
      if (String(candidate ?? '').trim().replace(/^session-/, '') === id) return true;
    }
  }
  return LIVE_TURNS.has(id);
}
