/**
 * Export/import API routes for the panel.
 *
 * Registered by registerMemoryRoutes(); handlers receive the shared api context.
 */
import { PREFIX, currentRequestSessionId, rootOrReply } from './api-core.js';
import { resolveRegisteredRoot } from './registry.js';
import { exportArtifactAsync, knowledgeExportPayloadAll, normalizeExportType, snapshotExportPayload, snapshotExportPayloadAll } from './export.js';
import { createScopes } from './memory-context.js';
import { appendAudit } from './audit.js';
import { isTextArtifactMime, redactArtifactBytes } from './artifact-egress.js';
import { scheduleLocalRagRefresh } from './rag-auto.js';
import { importSnapshotFile } from './memory-import.js';
import { requireMethod } from './http-utils.js';
import { capabilityDenied } from './config.js';
import { writeScopeOf, scopedWriteOrReplyFor } from './api-routes-shared.js';

/**
 * @param {(routePath: string, handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => any, options?: any) => any} register
 * @param {any} api
 */
export function registerExportRoutes(register, api) {
  const { deps, sendJson, readJson, fixedRoots, storeForScope, resolveExportSession, conversationRows, currentScopeKey } = api;
  /** @type {typeof register} */
  const registerMemoryAdmin = (routePath, handler) => register(routePath, handler, { feature: 'aim_memory_admin' });
  /**
   * @param {any} response
   * @param {string} rootPath
   * @param {any} scope
   * @param {any} session
   */
  const scopedWriteOrReply = (response, rootPath, scope, session) =>
    scopedWriteOrReplyFor(storeForScope, sendJson, response, rootPath, scope, session);

  /**
   * Send one export payload as an attachment.
   *
   * The filename may be Chinese, and a raw non-ASCII byte in a header throws:
   * the header carries an ASCII fallback plus the RFC 5987 form. Text bodies are
   * redacted at exit; binary ones pass through untouched.
   *
   * @param {any} response
   * @param {any} payload
   */
  function sendArtifact(response, payload) {
    const asciiName = String(payload.filename).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    const encodedName = encodeURIComponent(String(payload.filename));
    response.writeHead(200, {
      'content-type': payload.mime,
      'content-disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
      'cache-control': 'no-store',
    });
    const body = payload.buffer ?? payload.content;
    response.end(isTextArtifactMime(payload.mime) ? redactArtifactBytes(deps.config, body) : body);
  }

  /**
   * Shared preamble of the two GET export routes.
   *
   * Both resolve the same URL query into one target: the registered root, the
   * requested scope, the link identity (download links cannot set a header) and
   * the session the caller named. A reply may already have been sent.
   *
   * @param {import('node:http').IncomingMessage} request
   * @param {import('node:http').ServerResponse} response
   * @returns {{url: URL, rootPath: string, scope: string, linkIdentity: string,
   *   scopes: any, session: string} | null}
   */
  function exportRequestOf(request, response) {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const rootPath = rootOrReply(api, response, url.searchParams.get('root'));
    if (rootPath === '') return null;
    const requestedScope = url.searchParams.get('scope');
    const scope = requestedScope === 'shared' ? 'shared' : requestedScope === 'all' ? 'all' : 'session';
    // Download links cannot set the tab header. They carry the same explicit
    // identity in a query parameter; an absent value still uses the header.
    const linkIdentity = String(url.searchParams.get('identity') ?? '').trim()
      || currentRequestSessionId();
    return {
      url,
      rootPath,
      scope,
      linkIdentity,
        scopes: createScopes(rootPath, deps.config, deps),
      session: String(url.searchParams.get('session') ?? '').trim(),
    };
  }

  /**
   * Every store an `all` export covers: the shared layer plus one entry per
   * conversation. Both export types walk the same list.
   *
   * @param {any} scopes
   * @param {string} linkIdentity
   */
  function allExportEntries(scopes, linkIdentity) {
    const currentKey = currentScopeKey(scopes, deps, linkIdentity);
    return [
      { store: scopes.sharedStore(), key: 'shared', label: '共享层', scope: 'shared', sessionId: '' },
      ...conversationRows(scopes, currentKey, linkIdentity).map((/** @type {any} */ row) => ({
        store: scopes.sessionStore(row.key),
        key: row.key,
        label: row.label || row.key,
        scope: 'session',
        sessionId: row.session_id || '',
      })),
    ];
  }

  registerMemoryAdmin(`${PREFIX}/snapshot/compare`, async (request, response) => {
      if (!requireMethod(request, response, 'POST')) return;
      const body = await readJson(request);
      const target = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      if (target === null) {
        sendJson(response, 404, { ok: false, error: '记忆目录未登记' });
        return;
      }
      let stores = [];
      if (body?.scope === 'all') {
        // The "all conversations" view can select snapshots from different
        // visible stores. Resolve both ids independently instead of assuming
        // one session.
          const scopes = createScopes(target, deps.config, deps);
        const currentKey = currentScopeKey(scopes, deps);
        const currentSessionId = currentRequestSessionId();
        stores = [scopes.sharedStore(), ...conversationRows(scopes, currentKey, currentSessionId)
          .map((/** @type {any} */ row) => scopes.sessionStore(row.key))];
      } else {
        const resolved = storeForScope(target, body?.scope, body?.session);
        if (!resolved) {
          sendJson(response, 404, { ok: false, error: '对话或范围未登记' });
          return;
        }
        stores = [resolved.store];
      }
      /** @param {any} id */
      const find = (id) => {
        for (const store of stores) {
          const state = store.loadSnapshot(String(id ?? ''));
          if (state !== null) return state;
        }
        return null;
      };
      const left = find(body?.left);
      const right = find(body?.right);
      if (!left || !right) {
        sendJson(response, 404, { ok: false, error: '快照不存在' });
        return;
      }
      sendJson(response, 200, { ok: true, left, right });
    });

    /** Connectivity check for the external model (any OpenAI-compatible API). */

  registerMemoryAdmin(`${PREFIX}/knowledge/export`, async (request, response) => {
      if (!requireMethod(request, response, 'GET')) return;
      const denied = capabilityDenied(deps.config, 'export');
      if (denied !== '') {
        sendJson(response, 403, { ok: false, error: denied });
        return;
      }
      // 与 register() 的统一门重复（已关闭，保留作为语义标记）：
      // if (!isTrustedRequest(request)) {
      //   sendJson(response, 403, { ok: false, error: '请求来源不受信任' });
      //   return;
      // }
      const target = exportRequestOf(request, response);
      if (target === null) return;
      const { url, scope, linkIdentity, scopes } = target;
      let session = target.session;
      let payload;
      if (scope === 'all') {
        const type = normalizeExportType(url.searchParams.get('type') ?? 'knowledge');
        if (type !== 'knowledge') {
          sendJson(response, 400, { ok: false, error: '全部对话只支持 knowledge 导出；SQL/RAG 请选择单个对话或共享层。' });
          return;
        }
        payload = knowledgeExportPayloadAll(allExportEntries(scopes, linkIdentity), {
          format: url.searchParams.get('format') ?? 'json',
          label: '全部对话',
          maxBytes: deps.config.maxMemoryExportBytes,
        });
      } else {
        let store;
        if (scope === 'shared') {
          store = scopes.sharedStore();
        } else {
          const target = resolveExportSession(scopes, deps, session, { sessionId: linkIdentity });
          if (target.ok !== true) {
            sendJson(response, target.status, { ok: false, error: target.error });
            return;
          }
          store = target.store;
          session = target.sessionId;
        }
        payload = /** @type {any} */ (await exportArtifactAsync(store, {
          type: url.searchParams.get('type') ?? 'knowledge',
          scope,
          label: scope === 'shared' ? '共享' : session,
          sessionId: session,
          format: url.searchParams.get('format') ?? 'json',
          maxBytes: deps.config.maxMemoryExportBytes,
        }));
      }
      if (payload.ok !== true) {
        sendJson(response, payload.status ?? 400, { ok: false, error: payload.error });
        return;
      }
      sendArtifact(response, payload);
    });

    /**
     * One-click JSON snapshot of all six memory layers for the selected scope.
     * Unlike `knowledge/export` this keeps raw JSON/JSONL records and is meant
     * to be readable without this plugin or its schema.
     */

  registerMemoryAdmin(`${PREFIX}/memory/export`, async (request, response) => {
      if (!requireMethod(request, response, 'GET')) return;
      const denied = capabilityDenied(deps.config, 'export');
      if (denied !== '') {
        sendJson(response, 403, { ok: false, error: denied });
        return;
      }
      const target = exportRequestOf(request, response);
      if (target === null) return;
      const { scope, linkIdentity, scopes } = target;
      let session = target.session;
      let payload;
      if (scope === 'all') {
        payload = snapshotExportPayloadAll(allExportEntries(scopes, linkIdentity), {
          maxBytes: deps.config.maxMemoryExportBytes,
        });
      } else {
        let store;
        if (scope === 'shared') {
          store = scopes.sharedStore();
        } else {
          const target = resolveExportSession(scopes, deps, session, { sessionId: linkIdentity });
          if (target.ok !== true) {
            sendJson(response, target.status, { ok: false, error: target.error });
            return;
          }
          store = target.store;
          session = target.sessionId;
        }
        payload = snapshotExportPayload(store, {
          scope,
          label: scope === 'shared' ? '共享' : session,
          sessionId: session,
          maxBytes: deps.config.maxMemoryExportBytes,
        });
      }
      if (payload.ok !== true) {
        sendJson(response, payload.status ?? 500, { ok: false, error: payload.error });
        return;
      }
      sendArtifact(response, payload);
    });

    /**
     * Import a portable full snapshot from a local JSON file. The panel sends
     * only the path (body limit is 64 KiB); the host reads and validates the
     * file. A write capability is required because import can merge/overwrite
     * memory layers.
     */

    registerMemoryAdmin(`${PREFIX}/memory/import`, async (request, response) => {
      if (!requireMethod(request, response, 'POST')) return;
      const denied = capabilityDenied(deps.config, 'forget');
      if (denied !== '') {
        sendJson(response, 403, { ok: false, error: denied });
        return;
      }
      const body = await readJson(request);
      const rootPath = rootOrReply(api, response, body?.root);
      if (rootPath === '') return;
      const requested = body?.scope === 'all' ? 'all' : writeScopeOf(body?.scope);
        const scopes = createScopes(rootPath, deps.config, deps);
      /** @type {'all'|'session'|'shared'} */ let scope = requested;
      let session = typeof body?.session === 'string' && body.session.trim() !== ''
        ? body.session
        : currentRequestSessionId();
      if (requested !== 'all') {
        const resolved = scopedWriteOrReply(response, rootPath, requested, body?.session);
        if (resolved === null) return;
        session = session || '';
      }
      const result = /** @type {any} */ (await importSnapshotFile(body?.path ?? body?.file, rootPath, scopes, {
        scope,
        session,
        dryRun: body?.apply !== true || body?.dry_run === true,
        strategy: body?.strategy === 'overwrite' ? 'overwrite' : 'skip',
        maxBytes: deps.config.maxMemoryExportBytes,
      }));
      if (!result.ok) {
        sendJson(response, 400, { ok: false, error: result.error });
        return;
      }
      appendAudit(deps.registryDir, {
        action: 'memory.import',
        root: rootPath,
        detail: `${scope}:${body?.apply === true && body?.dry_run !== true ? 'apply' : 'preview'}`,
      });
      if (scope !== 'all' && result.imported?.knowledge > 0) {
        const target = storeForScope(rootPath, scope, session);
        if (target) scheduleLocalRagRefresh(deps.config, target.store);
      }
      if (scope === 'all' && result.dryRun !== true) {
        for (const row of Array.isArray(result.results) ? result.results : []) {
          if (!(row?.imported?.knowledge > 0)) continue;
          const target = row.scope === 'shared'
            ? { store: scopes.sharedStore() }
            : { store: scopes.sessionStore(row.key) };
          scheduleLocalRagRefresh(deps.config, target.store);
        }
      }
      sendJson(response, 200, { ok: true, ...result });
    });

}
