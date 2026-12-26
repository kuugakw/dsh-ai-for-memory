/**
 * Shared helpers for the split panel API route modules.
 */

/**
 * Normalize an untrusted `scope` value for a write route.
 *
 * Writes only ever target the shared layer or one session; anything else
 * (missing, `all`, a typo) means the caller's own conversation.
 *
 * @param {any} value
 * @returns {'shared'|'session'}
 */
export function writeScopeOf(value) {
  return value === 'shared' ? 'shared' : 'session';
}

/**
 * Run a store operation through its async twin when the store has one.
 *
 * HTTP/MCP handlers live on the async path; the sync method keeps older store
 * instances and direct callers working. One dispatch point means a renamed
 * async method degrades to synchronous work here instead of per-call probing.
 *
 * @param {any} store
 * @param {string} name
 * @param {...any} args
 * @returns {Promise<any>}
 */
export async function runOnStore(store, name, ...args) {
  const asyncFn = store?.[`${name}Async`];
  if (typeof asyncFn === 'function') return asyncFn.call(store, ...args);
  return store[name](...args);
}

/**
 * Resolve the write target for a route, or reply 400.
 *
 * @param {any} storeForScope
 * @param {any} sendJson
 * @param {any} response
 * @param {string} rootPath
 * @param {any} scope
 * @param {any} session
 * @returns {any | null} the resolved scope, or null once a reply was sent
 */
export function scopedWriteOrReplyFor(storeForScope, sendJson, response, rootPath, scope, session) {
  const resolved = storeForScope(rootPath, scope, session, { write: true });
  if (resolved === null) {
    sendJson(response, 400, { ok: false, error: '当前没有可用的对话' });
    return null;
  }
  return resolved;
}
