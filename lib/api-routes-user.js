/**
 * User-layer API: the seventh layer, aimed at the AI's behaviour rather than
 * at project accuracy. It has two halves like the accuracy layers: a shared
 * profile at `<root>/user/profile.json` and a per-conversation profile at
 * `<root>/sessions/<key>/user/profile.json`.
 *
 * Read-only here; edits go through `aim_user` so every write keeps the
 * model-inferred/verified provenance and an explicit scope.
 *
 * Registered by installApi(); handlers receive the shared api context.
 */

import { PREFIX } from './api-core.js';
import { resolveRegisteredRoot } from './registry.js';
import { listUserLayer, userLayerStats, UserProfile } from './user-profile.js';

/**
 * @param {(routePath: string, handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => any, options?: any) => any} register
 * @param {any} api
 */
export function registerUserRoutes(register, api) {
  const { deps, sendJson, fixedRoots, storeForScope } = api;

  register(`${PREFIX}/user-profile`, async (request, response) => {
    if (request.method !== 'GET') {
      response.writeHead(405, { allow: 'GET' });
      response.end();
      return;
    }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    let root;
    try {
      root = resolveRegisteredRoot(url.searchParams.get('root') ?? '', deps.registryDir, fixedRoots());
    } catch {
      root = undefined;
    }
    if (typeof root !== 'string' || root === '') {
      sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
      return;
    }
    const session = String(url.searchParams.get('session') ?? '').trim();
    try {
      const shared = new UserProfile(root);
      let sessionProfile = null;
      if (session !== '') {
        try {
          const resolved = storeForScope(root, 'session', session);
          if (resolved?.store?.root) sessionProfile = new UserProfile(resolved.store.root);
        } catch {
          // A stale/unknown conversation key must not hide the shared half.
          sessionProfile = null;
        }
      }
      const sharedStats = shared.stats();
      const sessionStats = sessionProfile?.stats() ?? { count: 0, verified: 0, categories: {}, updated_at: '' };
      const merged = userLayerStats(shared, sessionProfile);
      const entries = listUserLayer(shared, sessionProfile, { limit: 500 }).map((/** @type {any} */ row) => ({
        id: row.id,
        scope: row.scope,
        text: row.text,
        category: row.category,
        confidence: row.confidence,
        verified: row.verified === true,
        updated_at: row.updated_at,
      }));
      sendJson(response, 200, {
        ok: true,
        root,
        sessionId: session,
        counts: { shared: sharedStats.count, session: sessionStats.count, effective: merged.count },
        stats: merged,
        shared: { stats: sharedStats, entries: entries.filter((row) => row.scope === 'shared') },
        session: { stats: sessionStats, entries: entries.filter((row) => row.scope === 'session') },
        entries,
      });
    } catch {
      sendJson(response, 500, { ok: false, error: '读取用户层失败' });
    }
  });
}
