/**
 * Panel API installer: mounts the exact routes under /ai-for-memory/api,
 * enforces the loopback trust guard and delegates handler bodies to the
 * api-routes-* modules.
 */

import path from 'node:path';
import { isSessionKey, sessionKey } from './scopes.js';
import { createScopes } from './tool-core.js';
import { listRootRows, pruneTestRoots, resolveRegisteredRoot, samePath } from './registry.js';
import { appendAudit } from './audit.js';
import { errorMessage } from './util.js';
import { PREFIX, applyCors, ZERO_COUNTS, sendJson, storageSummary, findExecutable, usageRows, conversationRows, rowVisibleTo, currentScopeKey, currentRequestSessionId, requireSessionAccess, resolveExportSession, recordFile, isTrustedRequest, bearerMatches, readJson, openInFileManager, sessionRow, withRequestSession } from './api-core.js';
import { registerSettingsRoutes } from './api-routes-settings.js';
import { registerMemoryRoutes } from './api-routes-memory.js';
import { registerStateRoutes } from './api-routes-state.js';
import { registerSkillRoutes } from './api-routes-skills.js';
import { registerHitRateRoutes } from './api-routes-hit-rate.js';
import { registerUserRoutes } from './api-routes-user.js';
import { isFeatureDisabled } from './tool-names.js';

export { isTrustedRequest, openInFileManager } from './api-core.js';

/**
 * Which whole-feature switch owns one panel route. Routes that invoke a tool
 * are already gated in runMcpTool; these are the direct-store management
 * routes that otherwise bypass it.
 * @param {string} routePath
 * @param {string} method
 * @returns {string}
 */
function routeFeatureOf(routePath, method) {
  const path = String(routePath ?? '');
  const verb = String(method ?? '').toUpperCase();
  if (path.includes('/knowledge/relations') || path.endsWith('/knowledge/related')
    || path.includes('/knowledge/concepts')) return 'aim_related';
  if (path.startsWith(`${PREFIX}/skills`)) return 'aim_skill';
  if (path === `${PREFIX}/user-profile` && verb === 'POST') return 'aim_user';
  if ((path === `${PREFIX}/cloud-providers` || path === `${PREFIX}/model-selection`) && verb === 'POST') return 'aim_api';
  if (path === `${PREFIX}/session-logs/repair` && verb === 'POST') return 'aim_repair';
  if ([
    `${PREFIX}/knowledge/forget`,
    `${PREFIX}/knowledge/pending/resolve`,
    `${PREFIX}/knowledge/export`,
    `${PREFIX}/memory/export`,
    `${PREFIX}/snapshot/compare`,
    `${PREFIX}/snapshot/restore`,
    `${PREFIX}/retention/cleanup`,
  ].includes(path)) return 'aim_memory_admin';
  if ([
    `${PREFIX}/knowledge/verify`,
    `${PREFIX}/knowledge/edit`,
    `${PREFIX}/knowledge/verify/batch`,
    `${PREFIX}/knowledge/unverify`,
  ].includes(path)) return 'aim_memory';
  return '';
}

/**
 * Register the panel API.
 *
 * @param {any} ctx - plugin context.
 * @param {{config: any, entry: any|undefined, editor: any|undefined,
 *   registryDir: string, runtime?: object, [key: string]: any}} deps
 */
export function installApi(ctx, deps) {
  if (typeof ctx?.inject !== 'function') return;
  const inject = /** @type {(names: string[], callback: (webCtx: any) => any) => any} */ (ctx.inject);
  inject(['webServer'], (webCtx) => {
    /** @type {{register: (spec: {kind: string, path: string, handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => any}) => any} | undefined} */
    const server = webCtx.webServer ?? (typeof webCtx.get === 'function' ? webCtx.get('webServer') : undefined);
    if (!server || typeof server.register !== 'function') return undefined;

    // Registry cleanup belongs to startup, not to a GET. A panel poll must not
    // write roots.json; doing so raced concurrent rememberRoot() writes: the
    // prune read the list before taking the lock and then wrote its stale
    // `kept` array over a root registered in between.
    try {
      const pruned = pruneTestRoots(deps.registryDir);
      if (pruned > 0) {
        appendAudit(deps.registryDir, { action: 'registry.prune', root: deps.registryDir, detail: `${pruned} test root(s)` });
      }
    } catch {
      // Registry cleanup is best effort and must never block the API.
    }

    // Read-heavy panel routes (state, export, search) are independent but share
    // one event loop. A small bound keeps a burst from stacking dozens of
    // full-corpus scans; queued requests still run, but the queue has a ceiling
    // so overload reports 503 instead of growing without bound.
    const API_CONCURRENCY = 8;
    const API_QUEUE_MAX = 32;
    let apiActive = 0;
    /** @type {Array<() => void>} */
    const apiWaiters = [];
    const acquireApiSlot = () => {
      if (apiActive < API_CONCURRENCY) {
        apiActive += 1;
        return Promise.resolve();
      }
      if (apiWaiters.length >= API_QUEUE_MAX) {
        const error = new Error('面板请求过多，请稍后重试');
        /** @type {any} */ (error).status = 503;
        return Promise.reject(error);
      }
      return new Promise((resolve) => { apiWaiters.push(() => resolve(undefined)); });
    };
    const releaseApiSlot = () => {
      const next = apiWaiters.shift();
      if (next) {
        // Hand the slot directly to the next waiter; apiActive stays unchanged.
        next();
        return;
      }
      apiActive = Math.max(0, apiActive - 1);
    };

    /**
     * Register one exact route. The explicit handler type gives every route
     * callback contextual request/response types under noImplicitAny instead of
     * 40 separate `(request, response)` annotations.
     *
     * @type {(routePath: string,
     *   handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => any,
     *   options?: any) => any}
     */
    const register = (routePath, handler, options = {}) => webCtx.effect(
      () => server.register({
        kind: 'exact',
        path: routePath,
        handler: async (request, response) => {
          // Enforce the loopback Host/Origin guard on every method, including
          // GET and OPTIONS. CORS headers alone cannot stop DNS rebinding:
          // the rebinding page is same-origin with its own Host name.
          if (!isTrustedRequest(request, options)) {
            sendJson(response, 403, { ok: false, error: '请求来源不受信任' });
            return;
          }
          applyCors(request, response);
          if (request.method === 'OPTIONS') {
            response.writeHead(204);
            response.end();
            return;
          }
          const feature = routeFeatureOf(routePath, String(request.method ?? ''));
          if (feature !== '' && isFeatureDisabled(deps.config, feature)) {
            sendJson(response, 403, { ok: false, error: `功能已整体关闭：${feature}` });
            return;
          }
          let slotHeld = false;
          try {
            await acquireApiSlot();
            slotHeld = true;
            await withRequestSession(request, () => handler(request, response));
          } catch (error) {
            if (!response.headersSent) {
              sendJson(response, Number(/** @type {any} */ (error)?.status) || 500, { ok: false, error: String(errorMessage(error)) });
            } else if (!response.writableEnded) {
              // A handler that threw after writeHead cannot send JSON, but it
              // must still terminate the response or the client waits forever.
              try { response.end(); } catch { /* already closed */ }
            }
          } finally {
            if (slotHeld) releaseApiSlot();
          }
        },
      }),
      `ai-for-memory: route ${routePath}`,
    );

    const fixedRoots = () => (deps.config.root ? [path.resolve(deps.config.root)] : []);

    // Cheap selection read for the panel's two-way sync. This deliberately does
    // not enumerate providers/models, so polling it cannot trigger a long model
    // catalog response or a Config reload.

    /**
     * Resolve one store for a panel action. Read is the default; mutating routes
     * pass `{write:true}` so a public/viewers grant cannot be used to write.
     * @param {string} rootPath
     * @param {any} scope
     * @param {any} session
     * @param {{write?: boolean, sessionId?: string}} [options]
     */
    const storeForScope = (rootPath, scope, session, options = {}) => {
      const identity = String(options.sessionId || currentRequestSessionId()).trim();
      const scopes = createScopes(rootPath, deps.config);
      if (scope === 'shared') return { store: scopes.sharedStore(), scopes };
      const value = String(session ?? '').trim() || identity;
      if (value === '') return null;
      const key = isSessionKey(value) ? value : (scopes.resolve(value)?.key || sessionKey(value) || '');
      if (key === '') return null;
      // A session id supplied by the panel is not an authorization grant. The
      // same self/public/viewers rule used by export and state must gate every
      // writable action, otherwise a hidden conversation is readable by URL.
      if (!requireSessionAccess(scopes, deps, key, { write: options.write === true, sessionId: identity }).ok) return null;
      return { store: scopes.sessionStore(key), scopes };
    };

    /**
     * Resolve a panel-selected root and live conversation for a tool call.
     * @param {any} body
     * @param {{write?: boolean, sessionId?: string}} [options]
     */
    const panelTarget = (body, options = {}) => {
      const rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      if (typeof rootPath !== 'string' || rootPath === '') {
        throw new Error('记忆根目录不可用');
      }
      const row = /** @type {any[]} */ (listRootRows(deps.registryDir, deps.config.root))
        .find((candidate) => samePath(candidate.root, rootPath));
      const sessionId = typeof body?.session === 'string' ? body.session.trim() : '';
      if (sessionId !== '') {
        // The panel chooses a conversation by id, but that id is not an
        // authorization grant. Every panel tool resolves the target session
        // through this function, so enforce the same self/public/viewers rule
        // here instead of trusting `agents.get(sessionId)` downstream.
        const scopes = createScopes(rootPath, deps.config);
        const key = isSessionKey(sessionId) ? sessionId : (scopes.resolve(sessionId)?.key || sessionKey(sessionId));
        const access = requireSessionAccess(scopes, deps, key, {
          write: options.write === true,
          sessionId: options.sessionId,
        });
        if (!access.ok) {
          throw new Error(access.reason === 'hidden' ? '无权访问该对话' : '对话未登记');
        }
      }
      return {
        root: rootPath,
        workspace: row?.workspace ?? rootPath,
        sessionId: sessionId === '' ? undefined : sessionId,
      };
    };

    /**
     * @param {string} toolName
     * @param {any} args
     * @param {any} body
     */
    const runPanelTool = async (toolName, args, body, options = {}) => {
      if (typeof deps.runMcpTool !== 'function') throw new Error('当前运行环境没有可调用的记忆工具');
      // Route handlers often spell out optional fields with `body?.x`, which is
      // `undefined` when the panel omits them. JSON.stringify drops those keys
      // on a real browser request, but the server-side argument object still
      // owns them; the tool schema then reports a type error. Drop undefined
      // keys here so "absent" means "use the default".
      const cleanArgs = Object.fromEntries(
        Object.entries(args ?? {}).filter(([, value]) => value !== undefined),
      );
      return deps.runMcpTool(toolName, cleanArgs, panelTarget(body, options));
    };

    /**
     * @param {import('node:http').IncomingMessage} request
     * @param {import('node:http').ServerResponse} response
     */
    const readPost = async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return null;
      }
      if (!isTrustedRequest(request, { allowNonBrowser: true })) {
        sendJson(response, 403, { ok: false, error: '请求来源不受信任' });
        return null;
      }
      try {
        return await readJson(request);
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return null;
      }
    };

    const api = { deps, ctx, fixedRoots, storeForScope, panelTarget, runPanelTool, readPost, ZERO_COUNTS, sendJson, storageSummary, findExecutable, usageRows, conversationRows, rowVisibleTo, currentScopeKey, requireSessionAccess, resolveExportSession, recordFile, isTrustedRequest, bearerMatches, readJson, openInFileManager, sessionRow };
    registerSettingsRoutes(register, api);
    registerMemoryRoutes(register, api);
    registerStateRoutes(register, api);
    registerSkillRoutes(register, api);
    registerHitRateRoutes(register, api);
    registerUserRoutes(register, api);
  });
}
