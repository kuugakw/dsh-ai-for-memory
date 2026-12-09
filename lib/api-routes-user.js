/**
 * User-layer API routes for the panel.
 *
 * The user layer is the only place a *person* confirms what the model inferred:
 * `aim_user` writes pending entries, and only these routes (driven by explicit
 * panel clicks) set `verified`. Keeping the write/verify split here is the
 * whole point — a model-facing tool must not be able to promote its own guess.
 */
import { PREFIX } from './api-core.js';
import { resolveRegisteredRoot } from './registry.js';
import { capabilityDenied } from './config.js';
import { UserProfile, USER_CATEGORIES, USER_CATEGORY_LABELS } from './user-profile.js';
import { appendAudit } from './audit.js';
import { errorMessage } from './util.js';

/**
 * One entry as the panel sees it (text included: this is the user's own data,
 * shown only to a same-origin panel request).
 *
 * @param {any} row
 */
function entryOf(row) {
  return {
    id: row.id,
    text: row.text,
    category: row.category,
    category_label: /** @type {Record<string, string>} */ (USER_CATEGORY_LABELS)[row.category] ?? row.category,
    confidence: row.confidence,
    verified: row.verified === true,
    source: row.source,
    tags: row.tags,
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * @param {(routePath: string, handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => any, options?: any) => any} register
 * @param {any} api
 */
export function registerUserRoutes(register, api) {
  const { deps, fixedRoots, sendJson, readPost } = api;

  /** @param {any} body @param {any} response */
  const rootOf = (body, response) => {
    let rootPath;
    try {
      rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
    } catch (error) {
      sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
      return null;
    }
    if (typeof rootPath !== 'string' || rootPath === '') {
      sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
      return null;
    }
    return rootPath;
  };

  register(`${PREFIX}/user/profile`, async (request, response) => {
    if (request.method !== 'GET') {
      response.writeHead(405, { allow: 'GET' });
      response.end();
      return;
    }
    const url = new URL(request.url ?? '/', 'http://localhost');
    const rootPath = rootOf({ root: url.searchParams.get('root') }, response);
    if (rootPath === null) return;
    try {
      const profile = new UserProfile(rootPath);
      const stats = profile.stats();
      sendJson(response, 200, {
        ok: true,
        enabled: deps.config.userProfileInject === true,
        profileFile: 'user/profile.json',
        stats,
        categories: USER_CATEGORIES.map((key) => ({ key, label: /** @type {Record<string, string>} */ (USER_CATEGORY_LABELS)[key] })),
        entries: profile.list({ includeRetired: true }).map(entryOf),
      });
    } catch (error) {
      sendJson(response, 500, { ok: false, error: String(errorMessage(error)) });
    }
  });

  register(`${PREFIX}/user/profile/action`, async (request, response) => {
    const body = await readPost(request, response);
    if (body === null) return;
    const action = body?.action;
    if (action !== 'verify' && action !== 'update' && action !== 'forget') {
      sendJson(response, 400, { ok: false, error: 'action 必须是 verify / update / forget' });
      return;
    }
    const rootPath = rootOf(body, response);
    if (rootPath === null) return;
    const id = String(body?.id ?? '').trim();
    if (id === '') {
      sendJson(response, 400, { ok: false, error: '缺少条目 id' });
      return;
    }
    const profile = new UserProfile(rootPath);
    if (action === 'forget') {
      const denied = capabilityDenied(deps.config, 'forget');
      if (denied !== '') {
        sendJson(response, 403, { ok: false, error: denied });
        return;
      }
      if (!profile.forget(id)) {
        sendJson(response, 404, { ok: false, error: `用户层没有条目 ${id}` });
        return;
      }
      appendAudit(deps.registryDir, { action: 'user.forget', root: rootPath, detail: id });
      sendJson(response, 200, { ok: true, id, deleted: true });
      return;
    }
    if (action === 'update') {
      const text = typeof body?.text === 'string' ? body.text.trim() : '';
      if (text === '') {
        sendJson(response, 400, { ok: false, error: 'text 不能为空' });
        return;
      }
      const updated = profile.update(id, {
        text,
        category: typeof body?.category === 'string' ? body.category : undefined,
        confidence: body?.confidence,
      });
      if (!updated) {
        sendJson(response, 404, { ok: false, error: `用户层没有条目 ${id}` });
        return;
      }
      appendAudit(deps.registryDir, { action: 'user.update', root: rootPath, detail: id });
      sendJson(response, 200, { ok: true, entry: entryOf(updated) });
      return;
    }
    // verify: the only path that promotes a pending entry. A model tool cannot
    // reach it, and the route requires an explicit click in the panel.
    const updated = profile.update(id, { verified: true });
    if (!updated) {
      sendJson(response, 404, { ok: false, error: `用户层没有条目 ${id}` });
      return;
    }
    appendAudit(deps.registryDir, { action: 'user.verify', root: rootPath, detail: id });
    sendJson(response, 200, { ok: true, entry: entryOf(updated) });
  });
}
