/**
 * Panel API installer: mounts the exact routes under /ai-for-memory/api,
 * enforces the loopback trust guard and delegates handler bodies to the
 * api-routes-* modules.
 */

import path from 'node:path';
import { MemoryScopes, isSessionKey, sessionKey } from './scopes.js';
import { recentSessionId } from './activity.js';
import { listRootRows, pruneTestRoots, resolveRegisteredRoot, samePath } from './registry.js';
import { appendAudit } from './audit.js';
import { errorMessage } from './util.js';
import { applyCors, ZERO_COUNTS, sendJson, storageSummary, findExecutable, usageRows, conversationRows, rowVisibleTo, currentScopeKey, requireSessionAccess, resolveExportSession, recordFile, isTrustedRequest, bearerMatches, readJson, openInFileManager, sessionRow } from './api-core.js';
import { registerSettingsRoutes } from './api-routes-settings.js';
import { registerMemoryRoutes } from './api-routes-memory.js';
import { registerStateRoutes } from './api-routes-state.js';

export { isTrustedRequest, openInFileManager } from './api-core.js';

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
          try {
            await handler(request, response);
          } catch (error) {
            if (!response.headersSent) {
              sendJson(response, Number(/** @type {any} */ (error)?.status) || 500, { ok: false, error: String(errorMessage(error)) });
            } else if (!response.writableEnded) {
              // A handler that threw after writeHead cannot send JSON, but it
              // must still terminate the response or the client waits forever.
              try { response.end(); } catch { /* already closed */ }
            }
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
     * Resolve one writable store for a panel action.
     * @param {string} rootPath
     * @param {any} scope
     * @param {any} session
     */
    const storeForScope = (rootPath, scope, session) => {
      const scopes = new MemoryScopes(rootPath, {
        maxContentChars: deps.config.maxContentChars,
        maxSnapshotBytes: deps.config.maxSnapshotBytes,
        defaultTopK: deps.config.defaultTopK,
        recencyWeight: deps.config.recencyWeight,
        recencyGapFill: deps.config.recencyGapFill,
        ttlDays: deps.config.ttlDays,
        stagingRetentionDays: deps.config.stagingRetentionDays,
        contextRetentionDays: deps.config.contextRetentionDays,
        decisionRetentionDays: deps.config.decisionRetentionDays,
        autoDecisionRetentionDays: deps.config.autoDecisionRetentionDays,
        backupRetentionDays: deps.config.backupRetentionDays,
        redactSecrets: deps.config.redactSecrets,
      });
      if (scope === 'shared') return { store: scopes.sharedStore(), scopes };
      const value = String(session ?? recentSessionId(deps.runtime) ?? '').trim();
      if (value === '') return null;
      const key = isSessionKey(value) ? value : (scopes.resolve(value)?.key || sessionKey(value) || '');
      if (key === '') return null;
      // A session id supplied by the panel is not an authorization grant. The
      // same self/public/viewers rule used by export and state must gate every
      // writable action, otherwise a hidden conversation is readable by URL.
      if (!requireSessionAccess(scopes, deps, key).ok) return null;
      return { store: scopes.sessionStore(key), scopes };
    };

    /**
     * Resolve a panel-selected root and live conversation for a tool call.
     * @param {any} body
     */
    const panelTarget = (body) => {
      const rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      if (typeof rootPath !== 'string' || rootPath === '') {
        throw new Error('记忆根目录不可用');
      }
      const row = /** @type {any[]} */ (listRootRows(deps.registryDir, deps.config.root))
        .find((candidate) => samePath(candidate.root, rootPath));
      return {
        root: rootPath,
        workspace: row?.workspace ?? rootPath,
        sessionId: typeof body?.session === 'string' ? body.session : undefined,
      };
    };

    /**
     * @param {string} toolName
     * @param {any} args
     * @param {any} body
     */
    const runPanelTool = async (toolName, args, body) => {
      if (typeof deps.runMcpTool !== 'function') throw new Error('当前运行环境没有可调用的记忆工具');
      return deps.runMcpTool(toolName, args, panelTarget(body));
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
  });
}
