/**
 * Memory, knowledge, sessions and diagnostics API routes.
 *
 * Registered by installApi(); handlers receive the shared api context.
 */
import { PREFIX, currentRequestSessionId, rootOrReply } from './api-core.js';
import fs from 'node:fs';
import path from 'node:path';
import { isSessionKey, sessionKey } from './scopes.js';
import { isSessionActive } from './activity.js';
import { resolveRegisteredRoot } from './registry.js';
import { defaultMemoryDirIgnoreStatus } from './gitignore.js';
import { exportArtifactAsync, knowledgeExportPayloadAll, normalizeExportType, snapshotExportPayload, snapshotExportPayloadAll } from './export.js';
import { syncStatus } from './git-sync.js';
import { listLocalModelsCached } from './model-catalog.js';
import { localEngineStatus, waitForLocalAdoption } from './local-engine.js';
import { runSecurityCheck } from './security-check.js';
import { diagnoseStorage } from './storage-doctor.js';
import { dshSessionsDir } from './dsh-workspace.js';
import { formatRepairReport, repairSessionLog, resolveSessionLogTarget, scanSessionLogs, zstdAvailable } from './session-repair.js';
import { formatContextMarkdown } from './context.js';
import { createScopes, queryVariantHits } from './tool-core.js';
import { fts5Probe, sqliteAvailable } from './knowledge-sqlite.js';
import { appendAudit, readAudit } from './audit.js';
import { isTextArtifactMime, redactArtifact, redactArtifactBytes } from './artifact-egress.js';
import { workerBudgetSnapshot } from './worker-budget.js';
import { scheduleLocalRagRefresh } from './rag-auto.js';
import { importSnapshotFile } from './memory-import.js';
import { errorMessage, requireMethod } from './util.js';
import { discoverRelationsForStore } from './relation-discovery.js';
import { auditCapability, capabilityDenied } from './config.js';
import { WORKER_POLICY } from './worker-policy.js';
import { injectionStats } from './injection-metrics.js';
import { citationStats } from './citation-metrics.js';
import { workerLimiterStats } from './worker-limiter.js';
import { sqliteWorkerStats } from './sqlite-async.js';

/**
 * Normalize an untrusted `scope` value for a write route.
 *
 * Writes only ever target the shared layer or one session; anything else
 * (missing, `all`, a typo) means the caller's own conversation.
 *
 * @param {any} value
 * @returns {'shared'|'session'}
 */
function writeScopeOf(value) {
  return value === 'shared' ? 'shared' : 'session';
}

/**
 * Run a store operation through its async twin when the store has one.
 *
 * HTTP/MCP handlers live on the async path; the sync method keeps older store
 * instances and direct callers working. One dispatch point means a renamed
 * async method degrades to synchronous work here instead of per-call probing.
 *
 * @param {any} store
 * @param {string} name
 * @param {...any} args
 * @returns {Promise<any>}
 */
async function runOnStore(store, name, ...args) {
  const asyncFn = store?.[`${name}Async`];
  if (typeof asyncFn === 'function') return asyncFn.call(store, ...args);
  return store[name](...args);
}

/**
 * @param {(routePath: string, handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => any, options?: any) => any} register
 * @param {any} api
 */
export function registerMemoryRoutes(register, api) {
  const { deps, sendJson, storageSummary, findExecutable, usageRows, conversationRows, currentScopeKey, requireSessionAccess, resolveExportSession, recordFile, readJson, openInFileManager, sessionRow, fixedRoots, storeForScope, runPanelTool, readPost } = api;

  /**
   * Resolve the write target for a route, or reply 400.
   *
   * The write routes repeated the same storeForScope + null check; read paths
   * (search, reveal, download) answer 404 with their own messages and keep
   * their own lookup.
   *
   * @param {any} response
   * @param {string} rootPath
   * @param {any} scope
   * @param {any} session
   * @returns {any | null} the resolved scope, or null once a reply was sent
   */
  function scopedWriteOrReply(response, rootPath, scope, session) {
    const resolved = storeForScope(rootPath, scope, session, { write: true });
    if (resolved === null) {
      sendJson(response, 400, { ok: false, error: '当前没有可用的对话' });
      return null;
    }
    return resolved;
  }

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
      scopes: createScopes(rootPath, deps.config),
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

    register(`${PREFIX}/search`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      try {
        const text = await runPanelTool('aim_search', {
          query: body?.query,
          scope: body?.scope,
          include_shared: body?.include_shared,
          category: body?.category,
          route: body?.route,
          mode: body?.mode,
          top_k: body?.top_k,
        }, body);
        sendJson(response, 200, { ok: true, text: String(text ?? '') });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
      }
    });

    /**
     * Structured companion to `/search`: the panel table needs document keys,
     * not just the model-facing text. This is deliberately a read-only BM25/
     * hash-vector query over the visible stores; RAG ranking stays in `/search`.
     */
    register(`${PREFIX}/search/hits`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      const query = String(body?.query ?? '').trim();
      if (query === '') {
        sendJson(response, 400, { ok: false, error: 'query 必须为非空字符串' });
        return;
      }
      const rootPath = rootOrReply(api, response, body?.root);
      if (rootPath === '') return;
      try {
        const scope = body?.scope === 'shared' ? 'shared' : body?.scope === 'all' ? 'all' : 'session';
        const scopes = createScopes(rootPath, deps.config);
        /** @type {Array<any>} */
        let entries;
        if (scope === 'all') {
          const currentKey = currentScopeKey(scopes, deps);
          const currentSessionId = currentRequestSessionId();
          entries = conversationRows(scopes, currentKey, currentSessionId).map((/** @type {any} */ row) => ({
            store: scopes.sessionStore(row.key),
            key: row.key,
            label: row.label || row.key,
            scope: 'session',
            sessionId: row.session_id || '',
          }));
          // Match the tool-side `scope=all` contract: shared project rules
          // are included by default; only an explicit false excludes them.
          if (body?.include_shared !== false) {
            entries.unshift({ store: scopes.sharedStore(), key: 'shared', label: '共享层', scope: 'shared', sessionId: '' });
          }
        } else if (scope === 'shared') {
          entries = [{ store: scopes.sharedStore(), key: 'shared', label: '共享层', scope: 'shared', sessionId: '' }];
        } else {
          const resolved = storeForScope(rootPath, 'session', body?.session);
          if (!resolved) {
            sendJson(response, 404, { ok: false, error: '对话未登记' });
            return;
          }
          const sessionId = String(body?.session ?? '');
          const key = isSessionKey(sessionId)
            ? sessionId
            : (scopes.resolve(sessionId)?.key || sessionKey(sessionId) || '');
          entries = [{
            store: resolved.store,
            key,
            label: sessionId,
            scope: 'session',
            sessionId,
          }];
        }
        const topK = Number.isInteger(body?.top_k) && body.top_k > 0 ? Math.min(50, body.top_k) : deps.config.defaultTopK;
        const mode = ['bm25', 'vector', 'hybrid'].includes(body?.mode) ? body.mode : 'bm25';
        const hits = [];
        for (const entry of entries) {
          const found = queryVariantHits(entry.store, query, {
            category: body?.category ?? null,
            mode,
            topK: Math.max(topK, 10),
            detail: 'full',
            tagText: true,
          });
          for (const hit of found) {
            hits.push({
              doc_id: hit.doc_id,
              session_key: entry.key,
              session_label: entry.label,
              session_scope: entry.scope,
              score: Number(hit.score) || 0,
              category: hit.category,
              text: hit.text,
              verified: hit.verified === true,
            });
          }
        }
        const seen = new Set();
        const merged = hits
          .filter((hit) => {
            const key = `${hit.session_key}:${hit.doc_id}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          })
          .sort((left, right) => right.score - left.score)
          .slice(0, topK);
        sendJson(response, 200, { ok: true, query, scope, hits: merged });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
      }
    });

    register(`${PREFIX}/ask`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      try {
        const text = await runPanelTool('aim_ask', body, body);
        sendJson(response, 200, { ok: true, text: String(text ?? '') });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
      }
    });

    register(`${PREFIX}/memory/action`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      const action = typeof body?.action === 'string' ? body.action : '';
      const allowed = new Set(['stage', 'archive', 'snapshot', 'remember', 'promote', 'incident']);
      if (!allowed.has(action)) {
        sendJson(response, 400, { ok: false, error: '不支持的记忆动作' });
        return;
      }
      try {
        // snapshot/promote live in aim_memory_admin after the schema split.
        // Calling aim_memory for them is rejected by schema validation, which
        // the panel previously reported as a successful no-op.
        const toolName = action === 'snapshot' || action === 'promote' ? 'aim_memory_admin' : 'aim_memory';
        const text = await runPanelTool(toolName, { ...body, action }, body, { write: true });
        sendJson(response, 200, { ok: true, text: String(text ?? '') });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
      }
    });

    register(`${PREFIX}/context/action`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      const action = typeof body?.action === 'string' ? body.action : '';
      if (!['save', 'clear', 'prune'].includes(action)) {
        sendJson(response, 400, { ok: false, error: '不支持的上下文动作' });
        return;
      }
      if (action === 'prune' && body?.confirm === true && deps.config.capabilityForget !== true) {
        sendJson(response, 403, {
          ok: false,
          error: '删除上下文存档需要 capabilityForget=true（设置里开启「允许删除」）。',
        });
        return;
      }
      try {
        const text = await runPanelTool('aim_context', { ...body, action }, body, { write: true });
        appendAudit(deps.registryDir, { action: `context.${action}`, root: body?.root, detail: body?.context_id ?? '' });
        sendJson(response, 200, { ok: true, text: String(text ?? '') });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
      }
    });

    register(`${PREFIX}/context/restore`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      if (typeof body?.context_id !== 'string' || body.context_id.trim() === '') {
        sendJson(response, 400, { ok: false, error: '需要 context_id' });
        return;
      }
      try {
        const text = await runPanelTool('aim_context', {
          action: 'restore',
          context_id: body.context_id,
          scope: body.scope,
        }, body, { write: true });
        appendAudit(deps.registryDir, { action: 'context.restore', root: body?.root, detail: body.context_id });
        sendJson(response, 200, { ok: true, text: String(text ?? '') });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
      }
    });

    register(`${PREFIX}/snapshot/restore`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      if (typeof body?.snapshot_id !== 'string' || body.snapshot_id.trim() === '') {
        sendJson(response, 400, { ok: false, error: '需要 snapshot_id' });
        return;
      }
      try {
        // Reading a snapshot does not mutate the target conversation; a public
        // conversation's snapshots stay inspectable like its other layers.
        // `restore` is an admin action after the schema split.
        const text = await runPanelTool('aim_memory_admin', {
          action: 'restore',
          snapshot_id: body.snapshot_id,
        }, body);
        appendAudit(deps.registryDir, { action: 'snapshot.restore', root: body?.root, detail: body.snapshot_id });
        sendJson(response, 200, { ok: true, text: String(text ?? '') });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
      }
    });

    register(`${PREFIX}/knowledge/forget`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      const denied = capabilityDenied(deps.config, 'forget');
      if (denied !== '') {
        sendJson(response, 403, { ok: false, error: denied });
        return;
      }
      const rootPath = rootOrReply(api, response, body?.root);
      if (rootPath === '') return;
      const scope = writeScopeOf(body?.scope);
      const resolved = scopedWriteOrReply(response, rootPath, scope, body?.session);
      if (resolved === null) return;
      const result = await runOnStore(resolved.store, 'forgetKnowledge', body?.doc_id);
      if (result.deleted !== true) {
        sendJson(response, 404, { ok: false, error: result.reason ?? '知识不存在' });
        return;
      }
      appendAudit(deps.registryDir, { action: 'knowledge.forget', root: rootPath, detail: result.doc_id ?? body?.doc_id });
      sendJson(response, 200, { ok: true, ...result });
    });

    register(`${PREFIX}/knowledge/pending/resolve`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      const action = body?.action;
      if (action !== 'accept' && action !== 'reject') {
        sendJson(response, 400, { ok: false, error: 'action 必须是 accept 或 reject' });
        return;
      }
      const rootPath = rootOrReply(api, response, body?.root);
      if (rootPath === '') return;
      const scope = writeScopeOf(body?.scope);
      const resolved = scopedWriteOrReply(response, rootPath, scope, body?.session);
      if (resolved === null) return;
      const pending = /** @type {any[]} */ (resolved.store.pendingPromotions())
        .find((row) => row.pending_id === body?.pending_id);
      if (!pending) {
        sendJson(response, 404, { ok: false, error: '待确认更新不存在' });
        return;
      }
      if (pending.kind === 'candidate') {
        if (action === 'reject') {
          const removed = await runOnStore(resolved.store, 'removePendingPromotionById', pending.pending_id);
          appendAudit(deps.registryDir, { action: 'knowledge.candidate.reject', root: rootPath, detail: pending.pending_id });
          sendJson(response, 200, { ok: true, action, removed });
          return;
        }
        const text = typeof body?.text === 'string' && body.text.trim() !== ''
          ? body.text.trim()
          : pending.text;
        const doc = await runOnStore(resolved.store, 'remember', {
          text,
          category: pending.category,
          source: pending.source || 'candidate',
          tags: pending.tags ?? [],
          url: pending.url ?? '',
          confidence: pending.confidence,
          provenance: 'user',
          verified: true,
          evidence: [{
            kind: 'candidate',
            ref: pending.source_ref || pending.pending_id,
            at: new Date().toISOString(),
          }],
        }, { confirm: true });
        if (!doc?.doc_id) {
          sendJson(response, 500, { ok: false, error: '候选知识写入失败' });
          return;
        }
        if (pending.source_ref) {
          await runOnStore(resolved.store, 'markPromoted', [{ ref: pending.source_ref, doc_id: doc.doc_id }]);
        }
        await runOnStore(resolved.store, 'removePendingPromotionById', pending.pending_id);
        appendAudit(deps.registryDir, { action: 'knowledge.candidate.accept', root: rootPath, detail: doc.doc_id });
        scheduleLocalRagRefresh(deps.config, resolved.store);
        sendJson(response, 200, { ok: true, action, doc_id: doc.doc_id, revision: doc.revision ?? null });
        return;
      }
      if (action === 'reject') {
        const removed = await runOnStore(resolved.store, 'clearPendingPromotionFor', pending.update_of, pending.text);
        appendAudit(deps.registryDir, { action: 'knowledge.pending.reject', root: rootPath, detail: pending.update_of });
        sendJson(response, 200, { ok: true, action, removed });
        return;
      }
      const doc = await runOnStore(resolved.store, 'remember', {
        doc_id: pending.update_of,
        text: pending.text,
        category: pending.category,
        source: pending.source,
        tags: [],
        // The user has just accepted this pending update in the panel; keep
        // that decision in the document instead of re-labelling it as an
        // unconfirmed model claim.
        provenance: 'user',
        verified: true,
      }, { confirm: true });
      await runOnStore(resolved.store, 'clearPendingPromotionFor', pending.update_of, pending.text);
      appendAudit(deps.registryDir, { action: 'knowledge.pending.accept', root: rootPath, detail: pending.update_of });
      sendJson(response, 200, {
        ok: true,
        action,
        doc_id: doc?.doc_id ?? pending.update_of,
        revision: doc?.revision ?? null,
      });
    });

    register(`${PREFIX}/retention/cleanup`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      const rootPath = rootOrReply(api, response, body?.root);
      if (rootPath === '') return;
      // Retention cleanup deletes staging/context/decision/backup data across
      // every conversation in the root. That is at least as destructive as one
      // `forget`, so it must not be available while the forget capability is off.
      const denied = capabilityDenied(deps.config, 'forget');
      if (denied !== '') {
        sendJson(response, 403, { ok: false, error: denied });
        return;
      }
      const scopes = createScopes(rootPath, deps.config);
      // The panel's explicit "all conversations" action passes `all:true`.
      // A bare/scripted call defaults to the current conversation only, so an
      // accidental request cannot delete every conversation's archives.
      const all = body?.all === true;
      let stores;
      if (all) {
        stores = [scopes.sharedStore(), ...scopes.listSessions().map((row) => scopes.sessionStore(row.key))];
      } else {
        const requested = typeof body?.session === 'string' && body.session.trim() !== '';
        const target = storeForScope(rootPath, 'session', body?.session, { write: true });
        if (target === null && requested) {
          sendJson(response, 403, { ok: false, error: '无权清理该对话的记忆' });
          return;
        }
        stores = target
          ? [target.scopes.sharedStore(), target.store]
          : [scopes.sharedStore()];
      }
      const removed = { staging: 0, contexts: 0, decisions: 0, autoDecisions: 0, backups: 0 };
      for (const store of stores) {
        const result = store.pruneRetention();
        removed.staging += result.staging ?? 0;
        removed.contexts += result.contexts ?? 0;
        removed.decisions += result.decisions ?? 0;
        removed.autoDecisions += result.autoDecisions ?? 0;
        removed.backups += (result.backups ?? []).length;
      }
      appendAudit(deps.registryDir, {
        action: 'retention.cleanup',
        root: rootPath,
        detail: JSON.stringify(removed),
      });
      sendJson(response, 200, {
        ok: true,
        removed,
        storage: storageSummary(rootPath),
      });
    });

    register(`${PREFIX}/security/check`, async (request, response) => {
      if (!requireMethod(request, response, 'GET')) return;
      const url = new URL(request.url ?? '/', 'http://localhost');
      const selected = resolveRegisteredRoot(
        url.searchParams.get('root'),
        deps.registryDir,
        fixedRoots(),
      );
      if (selected === null) {
        sendJson(response, 400, { ok: false, error: '无法解析记忆目录' });
        return;
      }
      sendJson(response, 200, {
        ok: true,
        report: runSecurityCheck({ root: selected, config: deps.config, registryDir: deps.registryDir }),
      });
    });

    register(`${PREFIX}/diagnostics`, async (request, response) => {
      if (!requireMethod(request, response, 'GET')) return;
      const url = new URL(request.url ?? '/', 'http://localhost');
      const rootPath = rootOrReply(api, response, url.searchParams.get('root'));
      if (rootPath === '') return;
      await waitForLocalAdoption();
      const scopes = createScopes(rootPath, deps.config);
      const models = listLocalModelsCached('', 5000, deps.config.localModelsRoot);
      const llamaServer = findExecutable(deps.config.localLlamaServer || process.env.DSH_LLAMA_SERVER || process.env.LLAMA_SERVER || 'llama-server');
      let writable;
      try {
        fs.accessSync(rootPath, fs.constants.W_OK);
        writable = true;
      } catch {
        writable = false;
      }
      let sync;
      try {
        sync = await syncStatus(rootPath);
      } catch {
        sync = null;
      }
      const gitignore = defaultMemoryDirIgnoreStatus(
        rootPath,
        path.dirname(rootPath),
        deps.config.directoryName,
      );
      const usage = usageRows(scopes);
      const conversations = conversationRows(
        scopes,
        currentScopeKey(scopes, deps),
        currentRequestSessionId(),
      );
      sendJson(response, 200, {
        ok: true,
        generatedAt: new Date().toISOString(),
        root: rootPath,
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        workers: {
          ...WORKER_POLICY,
          heavy: workerLimiterStats(),
          sqlite: sqliteWorkerStats(),
          budget: workerBudgetSnapshot(),
        },
        injection: injectionStats(rootPath),
        citation: citationStats(rootPath),
        sqlite: sqliteAvailable(),
        fts5: fts5Probe(),
        sessionRepairAvailable: zstdAvailable(),
        sessionRepairNeed: 'Node 22.15+',
        git: {
          available: sync?.gitAvailable === true,
          version: sync?.gitAvailable === true ? 'available' : '',
          status: sync,
        },
        llamaServer,
        models: {
          root: models.root,
          roots: models.roots,
          categories: models.categories,
        },
        writable,
        gitignore,
        storage: storageSummary(rootPath),
        storageHealth: diagnoseStorage(rootPath),
        engines: localEngineStatus(),
        usage,
        conversations,
        audit: readAudit(deps.registryDir, 100),
      });
    });

    /**
     * Session-log health. This is deliberately independent of a memory root:
     * it reads DSH's own `sessions` directory, which is where an unloadable
     * conversation actually lives. Shallow scans only decode the header frame,
     * so the panel can list a 150 MiB log without reading it.
     */

    register(`${PREFIX}/session-logs`, async (request, response) => {
      if (!requireMethod(request, response, 'GET')) return;
      const url = new URL(request.url ?? '/', 'http://localhost');
      const deep = ['1', 'true', 'yes'].includes(String(url.searchParams.get('deep') ?? '').toLowerCase());
      const limitRaw = Number(url.searchParams.get('limit'));
      if (!zstdAvailable()) {
        sendJson(response, 200, {
          ok: false,
          unavailable: true,
          error: `会话日志修复需要 Node 22.15+；当前是 ${process.version}`,
          node: process.version,
        });
        return;
      }
      try {
        const scan = await scanSessionLogs(dshSessionsDir(), {
          deep,
          limit: Number.isInteger(limitRaw) && limitRaw > 0 ? limitRaw : undefined,
        });
        sendJson(response, 200, { ok: true, ...scan });
      } catch (error) {
        sendJson(response, 500, { ok: false, error: String(errorMessage(error)) });
      }
    });

    /**
     * Repair one artifact. `apply=false` only previews; the panel requires a
     * second click before it sends `apply=true`. The live conversation is
     * refused because DSH is still appending to its log.
     */

    register(`${PREFIX}/session-logs/repair`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      if (body?.apply === true) {
        const denied = capabilityDenied(deps.config, 'repair');
        if (denied !== '') {
          sendJson(response, 403, { ok: false, error: denied });
          return;
        }
      }
      let target;
      try {
        target = resolveSessionLogTarget(dshSessionsDir(), body?.session);
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      const current = currentRequestSessionId().replace(/^session-/, '');
      const currentMatch = current !== '' && target.id.replace(/^session-/, '') === current;
      // The request identity names the conversation this browser tab is
      // showing. A conversation streaming in another tab is in `activeTurns`;
      // repairing it would overwrite the events DSH appends after the planning
      // read. The repair path also re-checks the file fingerprint before writing.
      const running = isSessionActive(deps.runtime, target.id);
      if (body?.apply === true && (running || currentMatch)) {
        sendJson(response, 409, {
          ok: false,
          error: running
            ? '这个对话仍在进行中（DSH 正在追加日志），不能就地修复。请等它结束后重试。'
            : '当前对话仍被 DSH 打开，不能就地修复。请切换到其他对话，或修复后重新打开这个对话。',
        });
        return;
      }
      try {
        const report = /** @type {any} */ (await repairSessionLog(target.file, {
          strategy: typeof body?.strategy === 'string' ? body.strategy : 'auto',
          compact: body?.compact === true,
          apply: body?.apply === true,
          allowLocalValidatorWrite: deps.config.allowLocalValidatorWrite === true,
        }));
        if (report.conflict === true) {
          sendJson(response, 409, {
            ok: false,
            error: report.error,
            report,
            text: formatRepairReport(report),
          });
          return;
        }
        if (report.repaired === true) {
          appendAudit(deps.registryDir, {
            action: body?.compact === true ? 'session-logs.compact' : 'session-logs.repair',
            root: target.file,
            detail: `${target.id} · ${report.strategy} · dropped ${report.dropped}`,
          });
        }
        sendJson(response, 200, { ok: true, report, text: formatRepairReport(report) });
      } catch (error) {
        sendJson(response, 500, { ok: false, error: String(errorMessage(error)) });
      }
    });

    register(`${PREFIX}/conversations/bulk`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      const action = body?.action;
      if (action !== 'open' && action !== 'close') {
        sendJson(response, 400, { ok: false, error: 'action 必须是 open 或 close' });
        return;
      }
      const rootPath = rootOrReply(api, response, body?.root);
      if (rootPath === '') return;
      const scopes = createScopes(rootPath, deps.config);
      const keys = [...new Set(/** @type {any[]} */ (Array.isArray(body?.keys) ? body.keys : [])
        .map((key) => String(key ?? '')).filter((key) => isSessionKey(key)))];
      if (keys.length === 0) {
        sendJson(response, 400, { ok: false, error: '没有可操作的对话' });
        return;
      }
      // Validate the whole batch before mutating: a later hidden key must not
      // leave the earlier keys half-applied.
      for (const key of keys) {
        // Opening/closing and editing viewers is a write, not a read. A
        // public/viewers grant must not let another conversation change them.
        if (!requireSessionAccess(scopes, deps, key, { write: true }).ok) {
          sendJson(response, 403, { ok: false, error: '无权修改该对话' });
          return;
        }
      }
      for (const key of keys) {
        await scopes.setPublic(key, action === 'open');
        // Closing means private: a stale viewer list would keep the conversation
        // readable by the ones it was once shared with.
        if (action !== 'open') await scopes.setViewers(key, []);
      }
      appendAudit(deps.registryDir, {
        action: action === 'open' ? 'conversations.open' : 'conversations.close',
        root: rootPath,
        detail: `${keys.length} conversation(s)`,
      });
      sendJson(response, 200, {
        ok: true,
        action,
        changed: keys.length,
        conversations: conversationRows(
          scopes,
          currentScopeKey(scopes, deps),
          currentRequestSessionId(),
        ),
      });
    });

    register(`${PREFIX}/session`, async (request, response) => {
      if (!requireMethod(request, response, 'POST')) return;
      // 与 register() 的统一门重复（已关闭，保留作为语义标记）：
      // if (!isTrustedRequest(request)) {
      //   sendJson(response, 403, { ok: false, error: '请求来源不受信任' });
      //   return;
      // }
      const body = await readJson(request);
      const rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      if (rootPath === null) {
        sendJson(response, 404, { ok: false, error: '记忆目录未登记' });
        return;
      }
      const target = String(body?.session ?? '').trim();
      if (target === '') {
        sendJson(response, 400, { ok: false, error: '缺少对话标识' });
        return;
      }
      let label;
      if (body?.label !== undefined) {
        if (typeof body.label !== 'string') {
          sendJson(response, 400, { ok: false, error: '对话名称必须是字符串' });
          return;
        }
        label = body.label.trim();
        if (label.length > 80) {
          sendJson(response, 400, { ok: false, error: '对话名称最多 80 个字符' });
          return;
        }
      }
      let isPublic;
      if (body?.public !== undefined) {
        if (typeof body.public !== 'boolean') {
          sendJson(response, 400, { ok: false, error: '开放状态必须是布尔值' });
          return;
        }
        isPublic = body.public;
      }
      let viewers;
      if (body?.viewers !== undefined) {
        if (!Array.isArray(body.viewers)) {
          sendJson(response, 400, { ok: false, error: '开放对象必须是对话 id 数组' });
          return;
        }
        const viewerList = /** @type {any[]} */ (body.viewers);
        if (viewerList.length > 50
          || !viewerList.every((id) => typeof id === 'string' && id.length <= 100)) {
          sendJson(response, 400, { ok: false, error: '开放对象最多 50 个，每个不超过 100 个字符' });
          return;
        }
        viewers = viewerList;
      }
      if (label === undefined && isPublic === undefined && viewers === undefined) {
        sendJson(response, 400, { ok: false, error: '没有要修改的设置' });
        return;
      }

      const scopes = createScopes(rootPath, deps.config);
      const resolved = scopes.resolve(target);
      if (!resolved) {
        sendJson(response, 404, { ok: false, error: '对话未登记' });
        return;
      }
      const access = requireSessionAccess(scopes, deps, resolved.key, { write: true });
      if (!access.ok) {
        sendJson(response, 403, { ok: false, error: access.reason === 'hidden' ? '无权修改该对话' : '对话未登记' });
        return;
      }

      const patch = {};
      if (label !== undefined) patch.label = label;
      if (isPublic !== undefined) patch.public = isPublic;
      await scopes.touchAsync(resolved.key, patch);
      if (isPublic === true) {
        // `public` opens the conversation to everyone, so a named list would be
        // dead weight; turning it on clears the list instead of hiding it.
        await scopes.setViewers(resolved.key, []);
      } else if (viewers !== undefined) {
        await scopes.setViewers(resolved.key, viewers);
      }

      // Keep the DSH sidebar title in sync when this conversation is live; a
      // closed/archived conversation keeps the name in session.json only.
      if (label !== undefined && label !== '') {
        try {
          const agents = deps.getService?.('agents');
          const session = agents?.get?.(resolved.sessionId)?.session;
          const titles = deps.getService?.('sessionTitle');
          if (session && titles && typeof titles.rename === 'function') {
            titles.rename(session, label);
          }
        } catch {
          // The memory-side name is already persisted; sidebar sync is optional.
        }
      }

      const row = scopes.listSessions().find((candidate) => candidate.key === resolved.key);
      sendJson(response, 200, {
        ok: true,
        saved: {
          key: resolved.key,
          label: label ?? row?.label ?? '',
          public: isPublic ?? row?.public === true,
          viewers: row?.viewers ?? [],
        },
        session: row ? sessionRow(row, scopes.counts(row.key), false) : null,
      });
    });

    register(`${PREFIX}/reveal`, async (request, response) => {
      if (!requireMethod(request, response, 'POST')) return;
      // 与 register() 的统一门重复（已关闭，保留作为语义标记）：
      // if (!isTrustedRequest(request)) {
      //   sendJson(response, 403, { ok: false, error: '请求来源不受信任' });
      //   return;
      // }
      const body = await readJson(request);
      const target = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      if (target === null) {
        sendJson(response, 404, { ok: false, error: '记忆目录未登记' });
        return;
      }
      // Optional single-record reveal: the JSON file is the review point, so
      // send the user to the exact file instead of only the memory root.
      const kind = String(body?.kind ?? '');
      const id = String(body?.id ?? '');
      if (kind !== '' && id !== '') {
        const resolved = storeForScope(target, body?.scope, body?.session);
        if (!resolved) {
          sendJson(response, 404, { ok: false, error: '对话或范围未登记' });
          return;
        }
        const file = recordFile(resolved.store, kind, id);
        if (!file) {
          sendJson(response, 404, { ok: false, error: '记录文件不存在' });
          return;
        }
        const opened = await openInFileManager(file);
        if (!opened.ok) {
          sendJson(response, 500, { ok: false, error: opened.error });
          return;
        }
        sendJson(response, 200, { ok: true, file });
        return;
      }
      // The fixed root may not have been used yet; create it so "open folder" works.
      fs.mkdirSync(target, { recursive: true, mode: 0o700 });
      const opened = await openInFileManager(target);
      if (!opened.ok) {
        sendJson(response, 500, { ok: false, error: opened.error });
        return;
      }
      sendJson(response, 200, { ok: true, root: target });
    });

    register(`${PREFIX}/record/download`, async (request, response) => {
      if (!requireMethod(request, response, 'GET')) return;
      // A record download is memory content leaving the panel: it must obey the
      // same capability as export/forget, not be reachable as a bare GET.
      const denied = capabilityDenied(deps.config, 'export');
      if (denied !== '') {
        auditCapability('export', false, 'record/download', deps.registryDir);
        sendJson(response, 403, { ok: false, error: denied });
        return;
      }
      const url = new URL(request.url ?? '/', 'http://localhost');
      const target = resolveRegisteredRoot(url.searchParams.get('root'), deps.registryDir, fixedRoots());
      if (target === null) {
        sendJson(response, 404, { ok: false, error: '记忆目录未登记' });
        return;
      }
      const resolved = storeForScope(
        target,
        url.searchParams.get('scope'),
        url.searchParams.get('session'),
        { sessionId: String(url.searchParams.get('identity') ?? '').trim() },
      );
      if (!resolved) {
        sendJson(response, 404, { ok: false, error: '对话或范围未登记' });
        return;
      }
      const kind = String(url.searchParams.get('kind') ?? '');
      const id = String(url.searchParams.get('id') ?? '');
      const format = String(url.searchParams.get('format') ?? '').toLowerCase();
      if (kind === 'context' && format === 'markdown') {
        const record = resolved.store.loadContext(id);
        if (!record) {
          sendJson(response, 404, { ok: false, error: '上下文存档不存在' });
          return;
        }
        const markdown = redactArtifact(deps.config, formatContextMarkdown(record));
        response.writeHead(200, {
          'content-type': 'text/markdown; charset=utf-8',
          'content-disposition': `attachment; filename="${record.context_id}.md"`,
          'cache-control': 'no-store',
        });
        response.end(markdown);
        return;
      }
      const file = recordFile(resolved.store, kind, id);
      if (!file) {
        sendJson(response, 404, { ok: false, error: '记录文件不存在' });
        return;
      }
      try {
        // Exit-time redaction: a document stored before `redactSecrets` was
        // enabled is still plaintext on disk, and this route hands out the
        // stored bytes verbatim.
        const data = redactArtifactBytes(deps.config, fs.readFileSync(file));
        response.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': `attachment; filename="${path.basename(file)}"`,
          'cache-control': 'no-store',
        });
        response.end(data);
      } catch (error) {
        sendJson(response, 500, { ok: false, error: String(errorMessage(error)) });
      }
    });

    register(`${PREFIX}/snapshot/compare`, async (request, response) => {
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
        const scopes = createScopes(target, deps.config);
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

    register(`${PREFIX}/knowledge/export`, async (request, response) => {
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

    register(`${PREFIX}/memory/export`, async (request, response) => {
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

    register(`${PREFIX}/memory/import`, async (request, response) => {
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
      const scopes = createScopes(rootPath, deps.config);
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
      sendJson(response, 200, { ok: true, ...result });
    });

    /** Confirm an existing model-authored knowledge document. */

    register(`${PREFIX}/knowledge/verify`, async (request, response) => {
      if (!requireMethod(request, response, 'POST')) return;
      // 与 register() 的统一门重复（已关闭，保留作为语义标记）：
      // if (!isTrustedRequest(request)) {
      //   sendJson(response, 403, { ok: false, error: '请求来源不受信任' });
      //   return;
      // }
      const body = await readJson(request);
      const rootPath = rootOrReply(api, response, body?.root);
      if (rootPath === '') return;
      const scope = writeScopeOf(body?.scope);
      const resolved = scopedWriteOrReply(response, rootPath, scope, body?.session);
      if (resolved === null) return;
      const result = await runOnStore(resolved.store, 'verifyKnowledge', body?.doc_id);
      if (result.verified !== true) {
        sendJson(response, 404, { ok: false, error: result.reason ?? '知识不存在' });
        return;
      }
      appendAudit(deps.registryDir, { action: 'knowledge.verify', root: rootPath, detail: result.doc_id ?? body?.doc_id });
      scheduleLocalRagRefresh(deps.config, resolved.store);
      sendJson(response, 200, { ok: true, ...result });
    });

    /** Correct a model-written document and confirm the corrected sentence. */
    register(`${PREFIX}/knowledge/edit`, async (request, response) => {
      if (!requireMethod(request, response, 'POST')) return;
      const body = await readJson(request);
      const rootPath = rootOrReply(api, response, body?.root);
      if (rootPath === '') return;
      const desiredScope = writeScopeOf(body?.scope);
      // A correction may target a document in a closed conversation, so the
      // write permission is checked for the supplied session, not the current one.
      const resolved = scopedWriteOrReply(response, rootPath, desiredScope, body?.session);
      if (resolved === null) return;
      const result = await runOnStore(resolved.store, 'editKnowledge', body?.doc_id, {
        text: body?.text,
        category: body?.category,
      });
      if (result.verified !== true) {
        sendJson(response, 404, { ok: false, error: result.reason ?? '知识不存在' });
        return;
      }
      appendAudit(deps.registryDir, {
        action: 'knowledge.edit',
        root: rootPath,
        detail: `${result.doc_id}: ${String(body?.text ?? '').slice(0, 80)}`,
      });
      scheduleLocalRagRefresh(deps.config, resolved.store);
      sendJson(response, 200, { ok: true, ...result });
    });

    register(`${PREFIX}/knowledge/verify/batch`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      const rootPath = rootOrReply(api, response, body?.root);
      if (rootPath === '') return;
      const resolved = scopedWriteOrReply(response, rootPath, body?.scope, body?.session);
      if (resolved === null) return;
      const ids = /** @type {any[]} */ (Array.isArray(body?.doc_ids) ? body.doc_ids : [])
        .map((id) => String(id ?? '')).filter((id) => id !== '').slice(0, 500);
      if (ids.length === 0) {
        sendJson(response, 400, { ok: false, error: '没有选择知识' });
        return;
      }
      /** @type {any[]} */
      const results = [];
      for (const id of ids) {
        results.push(await runOnStore(resolved.store, 'verifyKnowledge', id));
      }
      const verified = results.filter((row) => row.verified === true).length;
      appendAudit(deps.registryDir, {
        action: 'knowledge.verify.batch',
        root: rootPath,
        detail: `${verified}/${ids.length}`,
      });
      if (verified > 0) scheduleLocalRagRefresh(deps.config, resolved.store);
      sendJson(response, 200, { ok: true, verified, total: ids.length, results });
    });

    register(`${PREFIX}/knowledge/unverify`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      const rootPath = rootOrReply(api, response, body?.root);
      if (rootPath === '') return;
      const resolved = scopedWriteOrReply(response, rootPath, body?.scope, body?.session);
      if (resolved === null) return;
      const result = await runOnStore(resolved.store, 'unverifyKnowledge', body?.doc_id);
      if (result.undone !== true) {
        sendJson(response, 400, { ok: false, error: result.reason ?? '不能撤销' });
        return;
      }
      appendAudit(deps.registryDir, { action: 'knowledge.unverify', root: rootPath, detail: result.doc_id });
      scheduleLocalRagRefresh(deps.config, resolved.store);
      sendJson(response, 200, { ok: true, ...result });
    });

    /** Read/write knowledge association graph. The graph lives in the same
     * store as its documents, so all routes use the same scope/session checks
     * and write target as knowledge verify/edit. */
    const relationScopeOf = (/** @type {any} */ value) => (value === 'shared' ? 'shared' : 'session');
    /** @param {any} body @param {import('node:http').ServerResponse} response */
    const relationWriteStoreOrReply = (body, response) => {
      const rootPath = rootOrReply(api, response, body?.root);
      if (rootPath === '') return null;
      const resolved = scopedWriteOrReply(response, rootPath, relationScopeOf(body?.scope), body?.session);
      return resolved === null ? null : { rootPath, resolved };
    };
    /** @param {any} body @param {import('node:http').ServerResponse} response */
    const relationReadStoreOrReply = (body, response) => {
      const rootPath = rootOrReply(api, response, body?.root);
      if (rootPath === '') return null;
      const resolved = storeForScope(rootPath, relationScopeOf(body?.scope), body?.session);
      if (resolved === null) {
        sendJson(response, 404, { ok: false, error: '当前没有可读取的记忆范围' });
        return null;
      }
      return { rootPath, resolved };
    };

    register(`${PREFIX}/knowledge/relations`, async (request, response) => {
      if (!requireMethod(request, response, 'POST')) return;
      const body = await readJson(request);
      const target = relationWriteStoreOrReply(body, response);
      if (target === null) return;
      try {
        const result = await runOnStore(target.resolved.store, 'relate', {
          from: body?.from,
          to: body?.to,
          type: body?.relation ?? body?.type,
          weight: body?.weight,
          evidence: body?.evidence,
          source: typeof body?.source === 'string' && body.source !== '' ? body.source : 'manual',
          verified: body?.verified === true,
        });
        appendAudit(deps.registryDir, {
          action: 'knowledge.relation.add',
          root: target.rootPath,
          detail: `${result.relation?.relation_id ?? ''}: ${body?.from ?? ''} -> ${body?.to ?? ''}`,
        });
        sendJson(response, 200, { ...result });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: errorMessage(error) });
      }
    });

    register(`${PREFIX}/knowledge/relations/verify`, async (request, response) => {
      if (!requireMethod(request, response, 'POST')) return;
      const body = await readJson(request);
      const target = relationWriteStoreOrReply(body, response);
      if (target === null) return;
      try {
        const result = await runOnStore(target.resolved.store, 'verifyRelation', body?.relation_id, body?.verified !== false);
        if (result.ok !== true) {
          sendJson(response, 404, { ok: false, error: result.error ?? '关系不存在' });
          return;
        }
        appendAudit(deps.registryDir, {
          action: 'knowledge.relation.verify',
          root: target.rootPath,
          detail: String(body?.relation_id ?? ''),
        });
        sendJson(response, 200, { ok: true, ...result });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: errorMessage(error) });
      }
    });

    register(`${PREFIX}/knowledge/relations/forget`, async (request, response) => {
      if (!requireMethod(request, response, 'POST')) return;
      const body = await readJson(request);
      const target = relationWriteStoreOrReply(body, response);
      if (target === null) return;
      try {
        const result = await runOnStore(target.resolved.store, 'removeRelation', body?.relation_id);
        if (result.ok !== true) {
          sendJson(response, 404, { ok: false, error: result.error ?? '关系不存在' });
          return;
        }
        appendAudit(deps.registryDir, {
          action: 'knowledge.relation.forget',
          root: target.rootPath,
          detail: String(body?.relation_id ?? ''),
        });
        sendJson(response, 200, { ok: true, ...result });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: errorMessage(error) });
      }
    });

    register(`${PREFIX}/knowledge/relations/discover`, async (request, response) => {
      if (!requireMethod(request, response, 'POST')) return;
      const body = await readJson(request);
      const target = relationReadStoreOrReply(body, response);
      if (target === null) return;
      try {
        const method = ['lexical', 'embedding', 'llm'].includes(body?.method) ? body.method : 'lexical';
        const result = await discoverRelationsForStore(target.resolved.store, deps.config, {
          method,
          ...(Number.isInteger(body?.limit) ? { limit: body.limit } : {}),
          ...(typeof body?.minScore === 'number' ? { minScore: body.minScore } : {}),
          ...(typeof body?.min_score === 'number' ? { minScore: body.min_score } : {}),
          ...(typeof body?.category === 'string' && body.category.trim() !== '' ? { category: body.category.trim() } : {}),
        });
        if (result.ok !== true) {
          sendJson(response, 400, { ok: false, error: result.error ?? '关系发现失败' });
          return;
        }
        sendJson(response, 200, { ...result });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: errorMessage(error) });
      }
    });

    register(`${PREFIX}/knowledge/related`, async (request, response) => {
      if (!requireMethod(request, response, 'POST')) return;
      const body = await readJson(request);
      const target = relationReadStoreOrReply(body, response);
      if (target === null) return;
      try {
        const result = await runOnStore(target.resolved.store, 'relatedDocs', {
          ...(typeof body?.doc_id === 'string' ? { doc_id: body.doc_id } : {}),
          ...(typeof body?.concept === 'string' ? { concept: body.concept } : {}),
          ...(typeof body?.category === 'string' && body.category.trim() !== '' ? { category: body.category.trim() } : {}),
          ...(Number.isInteger(body?.depth) ? { depth: body.depth } : {}),
          ...(Number.isInteger(body?.limit) ? { limit: body.limit } : {}),
          ...(body?.include_auto !== undefined ? { include_auto: body.include_auto === true } : {}),
        });
        if (result.ok !== true) {
          sendJson(response, 404, { ok: false, error: result.error ?? '没有找到关联' });
          return;
        }
        sendJson(response, 200, { ok: true, ...result });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: errorMessage(error) });
      }
    });

    register(`${PREFIX}/knowledge/concepts`, async (request, response) => {
      if (!requireMethod(request, response, 'POST')) return;
      const body = await readJson(request);
      const target = relationWriteStoreOrReply(body, response);
      if (target === null) return;
      try {
        const result = await runOnStore(target.resolved.store, 'upsertConcept', {
          name: body?.name,
          aliases: body?.aliases,
          description: body?.description,
          concept_id: body?.concept_id,
        });
        appendAudit(deps.registryDir, {
          action: 'knowledge.concept.upsert',
          root: target.rootPath,
          detail: String(result.concept?.id ?? body?.name ?? ''),
        });
        sendJson(response, 200, { ok: true, ...result });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: errorMessage(error) });
      }
    });

    register(`${PREFIX}/knowledge/concepts/delete`, async (request, response) => {
      if (!requireMethod(request, response, 'POST')) return;
      const body = await readJson(request);
      const target = relationWriteStoreOrReply(body, response);
      if (target === null) return;
      try {
        const result = await runOnStore(target.resolved.store, 'removeConcept', body?.concept_id ?? body?.name);
        if (result.ok !== true) {
          sendJson(response, 404, { ok: false, error: result.error ?? '概念不存在' });
          return;
        }
        appendAudit(deps.registryDir, {
          action: 'knowledge.concept.delete',
          root: target.rootPath,
          detail: `${result.concept?.id ?? ''} (${result.removed_relations} edges)`,
        });
        sendJson(response, 200, { ok: true, ...result });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: errorMessage(error) });
      }
    });

}
