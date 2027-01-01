/**
 * Memory, knowledge and session API routes.
 *
 * Registered by installApi(); handlers receive the shared api context.
 */
import { PREFIX, currentRequestSessionId, rootOrReply } from './api-core.js';
import fs from 'node:fs';
import path from 'node:path';
import { isSessionKey, sessionKey } from './scopes.js';
import { resolveRegisteredRoot } from './registry.js';
import { formatContextMarkdown } from './context.js';
import { createScopes } from './memory-context.js';
import { queryVariantHitsAsync } from './retrieval-orchestrator.js';
import { WORKER_POLICY } from './worker-policy.js';
import { appendAudit } from './audit.js';
import { redactArtifact, redactArtifactBytes } from './artifact-egress.js';
import { scheduleLocalRagRefresh } from './rag-auto.js';
import { errorMessage } from './errors.js';
import { requireMethod } from './http-utils.js';
import { auditCapability, capabilityDenied } from './config.js';
import { registerDiagnosticsRoutes } from './api-routes-diagnostics.js';
import { registerExportRoutes } from './api-routes-export.js';
import { registerKnowledgeRoutes } from './api-routes-knowledge.js';
import { writeScopeOf, runOnStore, scopedWriteOrReplyFor } from './api-routes-shared.js';

/**
 * @param {(routePath: string, handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => any, options?: any) => any} register
 * @param {any} api
 */
export function registerMemoryRoutes(register, api) {
  const { deps, sendJson, storageSummary, conversationRows, currentScopeKey, requireSessionAccess, recordFile, readJson, openInFileManager, sessionRow, fixedRoots, storeForScope, runPanelTool, readPost } = api;
  // Direct-store routes bypass runPanelTool, so their owning feature must be
  // declared at registration. Routes that invoke a tool are gated there.
  /** @type {typeof register} */
  const registerMemoryAdmin = (routePath, handler) => register(routePath, handler, { feature: 'aim_memory_admin' });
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
  const scopedWriteOrReply = (response, rootPath, scope, session) =>
    scopedWriteOrReplyFor(storeForScope, sendJson, response, rootPath, scope, session);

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
          const scopes = createScopes(rootPath, deps.config, deps);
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
        const sourceConcurrency = Math.max(1, WORKER_POLICY.heavyWorkers);
        for (let batchStart = 0; batchStart < entries.length; batchStart += sourceConcurrency) {
          const batch = entries.slice(batchStart, batchStart + sourceConcurrency);
          const batchFound = await Promise.all(batch.map(async (entry) => ({
            entry,
            found: /** @type {any[]} */ (await queryVariantHitsAsync(entry.store, query, {
              category: body?.category ?? null,
              mode,
              topK: Math.max(topK, 10),
              detail: 'full',
              tagText: true,
            })),
          })));
          for (const { entry, found } of batchFound) {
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
    }, { feature: 'aim_search' });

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

  registerMemoryAdmin(`${PREFIX}/snapshot/restore`, async (request, response) => {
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

  registerMemoryAdmin(`${PREFIX}/knowledge/forget`, async (request, response) => {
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

  registerMemoryAdmin(`${PREFIX}/knowledge/pending/resolve`, async (request, response) => {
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

  registerMemoryAdmin(`${PREFIX}/retention/cleanup`, async (request, response) => {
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
        const scopes = createScopes(rootPath, deps.config, deps);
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

        const scopes = createScopes(rootPath, deps.config, deps);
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

  registerDiagnosticsRoutes(register, api);
  registerExportRoutes(register, api);
  registerKnowledgeRoutes(register, api);
}
