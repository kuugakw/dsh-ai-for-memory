/**
 * User-layer API: the seventh layer, aimed at the AI's behaviour rather than
 * at project accuracy. It has two halves like the accuracy layers: a shared
 * profile at `<root>/user/profile.json` and a per-conversation profile at
 * `<root>/sessions/<key>/user/profile.json`.
 *
 * Read-only listing plus the two user actions that cannot be expressed through
 * `aim_user` safely: confirming an inferred preference and deleting one. The
 * model tool never sets `verified`.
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
  const { deps, sendJson, fixedRoots, storeForScope, readPost } = api;

  /** @param {any} body @param {import('node:http').ServerResponse} response */
  const handleUserAction = async (body, response) => {
    const rawRoot = String(body?.root ?? '');
    let root;
    try {
      root = resolveRegisteredRoot(rawRoot, deps.registryDir, fixedRoots());
    } catch {
      root = undefined;
    }
    if (typeof root !== 'string' || root === '') {
      sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
      return;
    }
    const action = String(body?.action ?? '');
    const scope = body?.scope === 'session' ? 'session' : 'shared';
    const docId = String(body?.doc_id ?? '').trim();
    if ((action !== 'verify' && action !== 'delete') || docId === '') {
      sendJson(response, 400, { ok: false, error: 'action 必须是 verify/delete，且需要 doc_id' });
      return;
    }
    if (action === 'delete' && deps.config.capabilityForget !== true) {
      sendJson(response, 403, { ok: false, error: '「forget」能力未开启' });
      return;
    }
    try {
      let profile = null;
      if (scope === 'shared') {
        profile = new UserProfile(root);
      } else {
        const resolved = storeForScope(root, 'session', body?.session, { write: true });
        if (resolved?.store?.root) profile = new UserProfile(resolved.store.root);
      }
      if (!profile) {
        sendJson(response, 400, { ok: false, error: '对应范围的用户层不可用' });
        return;
      }
      if (action === 'verify') {
        if (!profile.update(docId, { verified: true })) {
          sendJson(response, 404, { ok: false, error: `用户层没有条目 ${docId}` });
          return;
        }
      } else if (!profile.forget(docId)) {
        sendJson(response, 404, { ok: false, error: `用户层没有条目 ${docId}` });
        return;
      }
      sendJson(response, 200, { ok: true, action, doc_id: docId, scope });
    } catch {
      sendJson(response, 500, { ok: false, error: '更新用户层失败' });
    }
  };

  register(`${PREFIX}/user-profile`, async (request, response) => {
    if (request.method === 'POST') {
      const body = await readPost(request, response);
      if (body === null) return;
      await handleUserAction(body, response);
      return;
    }
    if (request.method !== 'GET') {
      response.writeHead(405, { allow: 'GET, POST' });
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
