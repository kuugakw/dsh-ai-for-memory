/**
 * User-layer API: the seventh layer, aimed at the AI's behaviour rather than
 * at project accuracy. Read-only here; edits go through `aim_user` so every
 * write keeps the model-inferred/verified provenance.
 *
 * Registered by installApi(); handlers receive the shared api context.
 */

import { PREFIX } from './api-core.js';
import { resolveRegisteredRoot } from './registry.js';
import { UserProfile } from './user-profile.js';

/**
 * @param {(routePath: string, handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => any, options?: any) => any} register
 * @param {any} api
 */
export function registerUserRoutes(register, api) {
  const { deps, sendJson, fixedRoots } = api;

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
      root = null;
    }
    if (typeof root !== 'string' || root === '') {
      sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
      return;
    }
    try {
      const profile = new UserProfile(root);
      const rows = profile.list({ limit: 500 });
      sendJson(response, 200, {
        ok: true,
        root,
        stats: profile.stats(),
        entries: rows.map((/** @type {any} */ row) => ({
          id: row.id,
          text: row.text,
          category: row.category,
          confidence: row.confidence,
          verified: row.verified === true,
          updated_at: row.updated_at,
        })),
      });
    } catch {
      sendJson(response, 500, { ok: false, error: '读取用户层失败' });
    }
  });
}
