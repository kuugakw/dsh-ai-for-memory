/**
 * Cached `session.ownEvents()` per session.
 *
 * One turn triggers several hooks (retention, anchor, decision log, tidy) and
 * each used to copy the whole event list. `ownEvents()` concatenates the
 * in-memory tail with the persisted log, so a long conversation paid that copy
 * once per hook — tens of milliseconds and a large temporary allocation on
 * every turn. The event array only grows or is truncated, so the length is a
 * sufficient cache key; nothing the plugin does mutates it in place.
 */

/** @type {WeakMap<object, { length: number, events: any[] }>} */
const snapshots = new WeakMap();

/**
 * @param {any} session
 * @returns {any[]}
 */
export function ownEventsOf(session) {
  if (!session || typeof session !== 'object' || typeof session.ownEvents !== 'function') return [];
  const length = Array.isArray(session.events) ? session.events.length : -1;
  if (length < 0) return session.ownEvents() ?? [];
  const hit = snapshots.get(session);
  if (hit && hit.length === length) return hit.events;
  let events;
  try {
    events = session.ownEvents() ?? [];
  } catch {
    return [];
  }
  snapshots.set(session, { length, events });
  return events;
}
