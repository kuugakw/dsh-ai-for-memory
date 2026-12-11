/**
 * Hit-rate auxiliary API: read the learned trigger/document counters, the
 * counterfactual probe stats, or clear the learned ledgers. Read returns ids
 * and counters only — never memory text.
 *
 * Registered by installApi(); handlers receive the shared api context.
 */

import { PREFIX } from './api-core.js';
import { resolveRegisteredRoot } from './registry.js';
import { hitRateDetail, resetHitRate } from './hit-rate.js';
import { counterfactualStats, resetCounterfactual } from './counterfactual.js';
import { errorMessage } from './util.js';

/**
 * @param {(routePath: string, handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => any, options?: any) => any} register
 * @param {any} api
 */
export function registerHitRateRoutes(register, api) {
  const { deps, sendJson, readPost, fixedRoots, storeForScope } = api;

  /** @param {any} raw @param {string} scope @param {string} session @param {boolean} write @returns {string|null} */
  const rootOf = (raw, scope, session, write) => {
    try {
      const root = resolveRegisteredRoot(raw, deps.registryDir, fixedRoots());
      if (typeof root !== 'string' || root === '') return null;
      if (scope === 'shared') return storeForScope(root, 'shared')?.store?.root ?? null;
      // Per-conversation ledger, like the other six layers. A missing or
      // unauthorized conversation must fail closed; falling back to the shared
      // root would reset the global counters for an unrelated target.
      const resolved = storeForScope(root, 'session', session, { write });
      return resolved?.store?.root ?? null;
    } catch {
      return null;
    }
  };

  register(`${PREFIX}/hit-rate`, async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (request.method === 'GET') {
      const root = rootOf(
        url.searchParams.get('root') ?? '',
        url.searchParams.get('scope') === 'shared' ? 'shared' : 'session',
        String(url.searchParams.get('session') ?? ''),
        false,
      );
      if (root === null) {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      sendJson(response, 200, { ok: true, root, ...hitRateDetail(root), counterfactual: counterfactualStats(root) });
      return;
    }
    if (request.method === 'POST') {
      const body = await readPost(request, response);
      if (body === null) return;
      const root = rootOf(
        body?.root ?? url.searchParams.get('root') ?? '',
        body?.scope === 'shared' ? 'shared' : 'session',
        String(body?.session ?? url.searchParams.get('session') ?? ''),
        true,
      );
      if (root === null) {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      try {
        resetHitRate(root);
        resetCounterfactual(root);
        sendJson(response, 200, { ok: true, root, ...hitRateDetail(root), counterfactual: counterfactualStats(root) });
      } catch (error) {
        sendJson(response, 500, { ok: false, error: errorMessage(error) });
      }
      return;
    }
    response.writeHead(405, { allow: 'GET, POST' });
    response.end();
  });
}
