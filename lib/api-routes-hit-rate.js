/**
 * Hit-rate auxiliary API: read the learned trigger/document counters, the
 * counterfactual probe stats, or clear the learned ledgers. Read returns ids
 * and counters only — never memory text.
 *
 * Registered by installApi(); handlers receive the shared api context.
 */

import { PREFIX, currentRequestSessionId } from './api-core.js';
import { createScopes } from './memory-context.js';
import { resolveRegisteredRoot } from './registry.js';
import { hitRateDetail, resetHitRate } from './hit-rate.js';
import { counterfactualStatsMany, resetCounterfactual } from './counterfactual.js';
import { errorMessage } from './errors.js';

/**
 * @param {(routePath: string, handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => any, options?: any) => any} register
 * @param {any} api
 */
export function registerHitRateRoutes(register, api) {
  const {
    deps, sendJson, readPost, fixedRoots, storeForScope,
    rowVisibleTo, currentScopeKey,
  } = api;

  /** @param {any} value @returns {'session'|'shared'|'all'} */
  const scopeOf = (value) => (value === 'shared' ? 'shared' : value === 'all' ? 'all' : 'session');

  /**
   * Resolve the ledger roots for one panel scope. All-scope aggregation walks
   * only sessions visible to the current tab. All-scope writes are rejected by
   * the POST handler because visibility is not permission to mutate every
   * conversation's learned ledger.
   *
   * @param {any} raw @param {string} scope @param {string} session @param {boolean} write
   * @returns {{root: string, roots: string[]}|null}
   */
  const rootsOf = (raw, scope, session, write) => {
    try {
      const rootPath = resolveRegisteredRoot(raw, deps.registryDir, fixedRoots());
      if (typeof rootPath !== 'string' || rootPath === '') return null;
      if (scope === 'shared') {
        const shared = storeForScope(rootPath, 'shared');
        return shared?.store?.root ? { root: shared.store.root, roots: [shared.store.root] } : null;
      }
      if (scope !== 'all') {
        // Per-conversation ledger, like the other six layers. A missing or
        // unauthorized conversation must fail closed; falling back to the shared
        // root would reset the global counters for an unrelated target.
        const resolved = storeForScope(rootPath, 'session', session, { write });
        return resolved?.store?.root ? { root: resolved.store.root, roots: [resolved.store.root] } : null;
      }
      // "All conversations" is the same visible set the state route builds,
      // not every folder on disk. Closed/private conversations stay hidden.
        const scopes = createScopes(rootPath, deps.config, deps);
      const requestSessionId = currentRequestSessionId();
      const currentKey = currentScopeKey(scopes, deps);
      const rows = scopes.listSessions().filter((row) => rowVisibleTo(row, currentKey, requestSessionId));
      const roots = [];
      for (const row of rows) {
        const store = scopes.sessionStore(row.key);
        if (typeof store?.root === 'string' && store.root !== '') roots.push(store.root);
      }
      const shared = scopes.sharedStore();
      const sharedHasData = Object.values(scopes.sharedCounts()).some((value) => Number(value) > 0);
      if (typeof shared?.root === 'string' && shared.root !== '' && (sharedHasData || roots.length === 0)) roots.push(shared.root);
      const unique = [...new Set(roots)];
      return unique.length > 0 ? { root: rootPath, roots: unique } : null;
    } catch {
      return null;
    }
  };

  register(`${PREFIX}/hit-rate`, async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (request.method === 'GET') {
      const resolved = rootsOf(
        url.searchParams.get('root') ?? '',
        scopeOf(url.searchParams.get('scope')),
        String(url.searchParams.get('session') ?? ''),
        false,
      );
      if (resolved === null) {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      sendJson(response, 200, {
        ok: true,
        root: resolved.root,
        ...hitRateDetail(resolved.roots),
        counterfactual: counterfactualStatsMany(resolved.roots),
      });
      return;
    }
    if (request.method === 'POST') {
      const body = await readPost(request, response);
      if (body === null) return;
      const requestedScope = scopeOf(body?.scope ?? url.searchParams.get('scope'));
      if (requestedScope === 'all') {
        sendJson(response, 400, { ok: false, error: '全部对话范围不能批量清空，请选择具体对话或共享层' });
        return;
      }
      const resolved = rootsOf(
        body?.root ?? url.searchParams.get('root') ?? '',
        requestedScope,
        String(body?.session ?? url.searchParams.get('session') ?? ''),
        true,
      );
      if (resolved === null) {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      try {
        for (const root of resolved.roots) {
          resetHitRate(root);
          resetCounterfactual(root);
        }
        sendJson(response, 200, {
          ok: true,
          root: resolved.root,
          ...hitRateDetail(resolved.roots),
          counterfactual: counterfactualStatsMany(resolved.roots),
        });
      } catch (error) {
        sendJson(response, 500, { ok: false, error: errorMessage(error) });
      }
      return;
    }
    response.writeHead(405, { allow: 'GET, POST' });
    response.end();
  });
}
