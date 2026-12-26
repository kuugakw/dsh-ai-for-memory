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

import { PREFIX, resolveRootQuiet } from './api-core.js';
import {
  listAllUserLayer,
  listUserLayer,
  normalizeUserViewers,
  resolveUserProfiles,
  setUserEntryVisibility,
  userLayerStats,
  UserProfile,
} from './user-profile.js';

/**
 * @param {(routePath: string, handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => any, options?: any) => any} register
 * @param {any} api
 */
export function registerUserRoutes(register, api) {
  const { deps, sendJson, storeForScope, readPost } = api;
  // Reads stay available; mutations are the direct user-layer write surface.
  /** @type {typeof register} */
  const registerUserWrite = (routePath, handler) => register(routePath, handler, {
    feature: (/** @type {import('node:http').IncomingMessage} */ request) => request.method === 'POST' ? 'aim_user' : '',
  });

  /** @param {any} body @param {import('node:http').ServerResponse} response */
  const handleUserAction = async (body, response) => {
    const root = resolveRootQuiet(api, body?.root);
    if (root === '') {
      sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
      return;
    }
    const action = String(body?.action ?? '');
    const scope = body?.scope === 'shared' ? 'shared' : 'session';
    const docId = String(body?.doc_id ?? '').trim();
    if (!['verify', 'delete', 'visibility'].includes(action) || docId === '') {
      sendJson(response, 400, { ok: false, error: 'action 必须是 verify/delete/visibility，且需要 doc_id' });
      return;
    }
    if (action === 'delete' && deps.config.capabilityForget !== true) {
      sendJson(response, 403, { ok: false, error: '「forget」能力未开启' });
      return;
    }
    if (action === 'visibility'
      && !['session', 'shared', 'viewers'].includes(String(body?.visibility ?? ''))) {
      sendJson(response, 400, { ok: false, error: 'visibility 必须是 session/shared/viewers' });
      return;
    }
    if (action === 'visibility' && body?.viewers !== undefined
      && (!Array.isArray(body.viewers) || body.viewers.some((/** @type {any} */ item) => typeof item !== 'string'))) {
      sendJson(response, 400, { ok: false, error: 'viewers 必须是对话 id 或 key 的字符串数组' });
      return;
    }
    try {
      if (action === 'visibility') {
        // Changing visibility moves the entry between this conversation's
        // profile and the shared profile. Both require ownership of the
        // current conversation, not merely a read grant.
        const owned = storeForScope(root, 'session', body?.session, { write: true });
        if (!owned) {
          sendJson(response, 400, { ok: false, error: '只能修改当前对话的用户画像共享范围' });
          return;
        }
        const profiles = resolveUserProfiles(owned.scopes, root, String(body?.session ?? ''));
        const result = setUserEntryVisibility(
          profiles,
          docId,
          /** @type {'session'|'shared'|'viewers'} */ (body.visibility),
          body?.viewers === undefined ? [] : normalizeUserViewers(body.viewers),
        );
        if (!result.ok) {
          sendJson(response, /没有条目/.test(result.error) ? 404 : 400, { ok: false, error: result.error });
          return;
        }
        sendJson(response, 200, {
          ok: true,
          action,
          doc_id: docId,
          scope: result.scope,
          visibility: result.scope,
          viewers: result.entry?.viewers ?? [],
        });
        return;
      }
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

  registerUserWrite(`${PREFIX}/user-profile`, async (request, response) => {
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
    const root = resolveRootQuiet(api, url.searchParams.get('root') ?? '');
    if (root === '') {
      sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
      return;
    }
    const session = String(url.searchParams.get('session') ?? '').trim();
    try {
      const sharedResolved = storeForScope(root, 'shared');
      const scopes = sharedResolved?.scopes;
      // A stale/unknown conversation key must not hide the shared half.
      let readableSession = '';
      if (session !== '') {
        try {
          const resolved = storeForScope(root, 'session', session);
          if (resolved?.store?.root) readableSession = session;
        } catch {
          readableSession = '';
        }
      }
      const profiles = resolveUserProfiles(scopes, root, readableSession);
      const allMode = url.searchParams.get('scope') === 'all';
      const sharedStats = profiles.shared.stats();
      const sessionStats = profiles.session?.stats() ?? { count: 0, verified: 0, categories: {}, updated_at: '', viewers: 0 };
      const merged = userLayerStats(profiles.shared, profiles.session, { ...profiles, all: allMode });
      const listed = allMode
        ? listAllUserLayer(profiles, { limit: 500 })
        : listUserLayer(profiles.shared, profiles.session, { ...profiles, limit: 500 });
      const entries = listed.map((/** @type {any} */ row) => ({
        id: row.id,
        scope: row.scope,
        storageScope: row.storageScope,
        visibility: row.visibility,
        viewers: Array.isArray(row.viewers) ? [...row.viewers] : [],
        ownerKey: row.ownerKey ?? '',
        ownerSessionId: row.ownerSessionId ?? '',
        ownerLabel: row.ownerLabel ?? '',
        foreign: row.foreign === true,
        readOnly: row.readOnly === true,
        text: row.text,
        category: row.category,
        confidence: row.confidence,
        verified: row.verified === true,
        tags: Array.isArray(row.tags) ? [...row.tags] : [],
        status: row.status,
        updated_at: row.updated_at,
      }));
      sendJson(response, 200, {
        ok: true,
        root,
        sessionId: session,
        counts: {
          shared: entries.filter((row) => row.scope === 'shared').length,
          session: entries.filter((row) => row.scope === 'session').length,
          viewers: entries.filter((row) => row.scope === 'viewers').length,
          effective: entries.length,
        },
        displayScope: allMode ? 'all' : 'visible',
        stats: merged,
        shared: { stats: sharedStats, entries: entries.filter((row) => row.scope === 'shared') },
        session: {
          stats: sessionStats,
          entries: entries.filter((row) => row.storageScope === 'session' && !row.foreign && row.scope === 'session'),
        },
        granted: { entries: entries.filter((row) => row.foreign) },
        entries,
      });
    } catch {
      sendJson(response, 500, { ok: false, error: '读取用户层失败' });
    }
  });
}
