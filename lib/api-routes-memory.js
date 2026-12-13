/**
 * Memory, knowledge, sessions and diagnostics API routes.
 *
 * Registered by installApi(); handlers receive the shared api context.
 */
import { PREFIX, currentRequestSessionId } from './api-core.js';
import fs from 'node:fs';
import path from 'node:path';
import { MemoryScopes, isSessionKey, sessionKey } from './scopes.js';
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
import { queryVariantHits } from './tool-core.js';
import { fts5Probe, sqliteAvailable } from './knowledge-sqlite.js';
import { appendAudit, readAudit } from './audit.js';
import { scheduleLocalRagRefresh } from './rag-auto.js';
import { errorMessage } from './util.js';
import { auditCapability, capabilityDenied } from './config.js';
import { WORKER_POLICY } from './worker-policy.js';
import { injectionStats } from './injection-metrics.js';
import { workerLimiterStats } from './worker-limiter.js';
import { sqliteWorkerStats } from './sqlite-async.js';
/**
 * @param {(routePath: string, handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => any, options?: any) => any} register
 * @param {any} api
 */
export function registerMemoryRoutes(register, api) {
  const { deps, sendJson, storageSummary, findExecutable, usageRows, conversationRows, currentScopeKey, requireSessionAccess, resolveExportSession, recordFile, readJson, openInFileManager, sessionRow, fixedRoots, storeForScope, runPanelTool, readPost } = api;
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
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      try {
        const scope = body?.scope === 'shared' ? 'shared' : body?.scope === 'all' ? 'all' : 'session';
        const scopes = new MemoryScopes(rootPath, {
          maxContentChars: deps.config.maxContentChars,
          maxSnapshotBytes: deps.config.maxSnapshotBytes,
          defaultTopK: deps.config.defaultTopK,
          recencyWeight: deps.config.recencyWeight,
          recencyGapFill: deps.config.recencyGapFill,
          ttlDays: deps.config.ttlDays,
        });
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
          // Match the tool-side `scope=all` contract: shared data is opt-in.
          // Callers with no visible conversation still get shared as a
          // fallback, otherwise their search would always be empty.
          if (body?.include_shared === true || entries.length === 0) {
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
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      const scope = body?.scope === 'shared' ? 'shared' : 'session';
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      const resolved = storeForScope(rootPath, scope, body?.session, { write: true });
      if (resolved === null) {
        sendJson(response, 400, { ok: false, error: '当前没有可用的对话' });
        return;
      }
      const result = typeof resolved.store.forgetKnowledgeAsync === 'function'
        ? await resolved.store.forgetKnowledgeAsync(body?.doc_id)
        : resolved.store.forgetKnowledge(body?.doc_id);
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
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      const scope = body?.scope === 'shared' ? 'shared' : 'session';
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      const resolved = storeForScope(rootPath, scope, body?.session, { write: true });
      if (resolved === null) {
        sendJson(response, 400, { ok: false, error: '当前没有可用的对话' });
        return;
      }
      const pending = /** @type {any[]} */ (resolved.store.pendingPromotions())
        .find((row) => row.pending_id === body?.pending_id);
      if (!pending) {
        sendJson(response, 404, { ok: false, error: '待确认更新不存在' });
        return;
      }
      if (action === 'reject') {
        const removed = resolved.store.clearPendingPromotionFor(pending.update_of, pending.text);
        appendAudit(deps.registryDir, { action: 'knowledge.pending.reject', root: rootPath, detail: pending.update_of });
        sendJson(response, 200, { ok: true, action, removed });
        return;
      }
      const remember = typeof resolved.store.rememberAsync === 'function'
        ? (/** @type {any} */ input, /** @type {any} */ options) => resolved.store.rememberAsync(input, options)
        : (/** @type {any} */ input, /** @type {any} */ options) => resolved.store.remember(input, options);
      const doc = await remember({
        doc_id: pending.update_of,
        text: pending.text,
        category: pending.category,
        source: pending.source,
        tags: [],
        provenance: 'model',
        verified: false,
      }, { confirm: true });
      resolved.store.clearPendingPromotionFor(pending.update_of, pending.text);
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
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      // Retention cleanup deletes staging/context/decision/backup data across
      // every conversation in the root. That is at least as destructive as one
      // `forget`, so it must not be available while the forget capability is off.
      const denied = capabilityDenied(deps.config, 'forget');
      if (denied !== '') {
        sendJson(response, 403, { ok: false, error: denied });
        return;
      }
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
      });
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
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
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
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      const url = new URL(request.url ?? '/', 'http://localhost');
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(url.searchParams.get('root'), deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      await waitForLocalAdoption();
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
      });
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
        },
        injection: injectionStats(rootPath),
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
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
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
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      const scopes = new MemoryScopes(rootPath, {
        maxContentChars: deps.config.maxContentChars,
        maxSnapshotBytes: deps.config.maxSnapshotBytes,
        defaultTopK: deps.config.defaultTopK,
        recencyWeight: deps.config.recencyWeight,
        recencyGapFill: deps.config.recencyGapFill,
        ttlDays: deps.config.ttlDays,
      });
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
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return;
      }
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

      const scopes = new MemoryScopes(rootPath, {
        maxContentChars: deps.config.maxContentChars,
        maxSnapshotBytes: deps.config.maxSnapshotBytes,
        defaultTopK: deps.config.defaultTopK,
        recencyWeight: deps.config.recencyWeight,
        recencyGapFill: deps.config.recencyGapFill,
        ttlDays: deps.config.ttlDays,
      });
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
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return;
      }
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
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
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
        const markdown = formatContextMarkdown(record);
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
        const data = fs.readFileSync(file);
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
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return;
      }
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
        const scopes = new MemoryScopes(target, {
          maxContentChars: deps.config.maxContentChars,
          maxSnapshotBytes: deps.config.maxSnapshotBytes,
          defaultTopK: deps.config.defaultTopK,
          recencyWeight: deps.config.recencyWeight,
          recencyGapFill: deps.config.recencyGapFill,
          ttlDays: deps.config.ttlDays,
        });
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
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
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
      const url = new URL(request.url ?? '/', 'http://localhost');
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(url.searchParams.get('root'), deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      const requestedScope = url.searchParams.get('scope');
      const scope = requestedScope === 'shared' ? 'shared' : requestedScope === 'all' ? 'all' : 'session';
      // Download links cannot set the tab header. They carry the same explicit
      // identity in a query parameter; an absent value still uses the header.
      const linkIdentity = String(url.searchParams.get('identity') ?? '').trim()
        || currentRequestSessionId();
      const scopes = new MemoryScopes(rootPath, {
        maxContentChars: deps.config.maxContentChars,
        maxSnapshotBytes: deps.config.maxSnapshotBytes,
        defaultTopK: deps.config.defaultTopK,
        recencyWeight: deps.config.recencyWeight,
        recencyGapFill: deps.config.recencyGapFill,
        ttlDays: deps.config.ttlDays,
      });
      let session = String(url.searchParams.get('session') ?? '').trim();
      let payload;
      if (scope === 'all') {
        const type = normalizeExportType(url.searchParams.get('type') ?? 'knowledge');
        if (type !== 'knowledge') {
          sendJson(response, 400, { ok: false, error: '全部对话只支持 knowledge 导出；SQL/RAG 请选择单个对话或共享层。' });
          return;
        }
        const currentKey = currentScopeKey(scopes, deps, linkIdentity);
        const currentSessionId = linkIdentity;
        const entries = [
          { store: scopes.sharedStore(), key: 'shared', label: '共享层', scope: 'shared', sessionId: '' },
          ...conversationRows(scopes, currentKey, currentSessionId).map((/** @type {any} */ row) => ({
            store: scopes.sessionStore(row.key),
            key: row.key,
            label: row.label || row.key,
            scope: 'session',
            sessionId: row.session_id || '',
          })),
        ];
        payload = knowledgeExportPayloadAll(entries, {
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
      const asciiName = payload.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
      const encodedName = encodeURIComponent(payload.filename);
      response.writeHead(200, {
        'content-type': payload.mime,
        // ASCII fallback for old clients + RFC 5987 for the real (possibly
        // Chinese) name; raw non-ASCII bytes in a header would throw here.
        'content-disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
        'cache-control': 'no-store',
      });
      response.end(payload.buffer ?? payload.content);
    });

    /**
     * One-click JSON snapshot of all six memory layers for the selected scope.
     * Unlike `knowledge/export` this keeps raw JSON/JSONL records and is meant
     * to be readable without this plugin or its schema.
     */

    register(`${PREFIX}/memory/export`, async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      const denied = capabilityDenied(deps.config, 'export');
      if (denied !== '') {
        sendJson(response, 403, { ok: false, error: denied });
        return;
      }
      const url = new URL(request.url ?? '/', 'http://localhost');
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(url.searchParams.get('root'), deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      const requestedScope = url.searchParams.get('scope');
      const scope = requestedScope === 'shared' ? 'shared' : requestedScope === 'all' ? 'all' : 'session';
      // Download links cannot set the tab header. They carry the same explicit
      // identity in a query parameter; an absent value still uses the header.
      const linkIdentity = String(url.searchParams.get('identity') ?? '').trim()
        || currentRequestSessionId();
      const scopes = new MemoryScopes(rootPath, {
        maxContentChars: deps.config.maxContentChars,
        maxSnapshotBytes: deps.config.maxSnapshotBytes,
        defaultTopK: deps.config.defaultTopK,
        recencyWeight: deps.config.recencyWeight,
        recencyGapFill: deps.config.recencyGapFill,
        ttlDays: deps.config.ttlDays,
      });
      let session = String(url.searchParams.get('session') ?? '').trim();
      let payload;
      if (scope === 'all') {
        const currentKey = currentScopeKey(scopes, deps, linkIdentity);
        const currentSessionId = linkIdentity;
        const entries = [
          { store: scopes.sharedStore(), key: 'shared', label: '共享层', scope: 'shared', sessionId: '' },
          ...conversationRows(scopes, currentKey, currentSessionId).map((/** @type {any} */ row) => ({
            store: scopes.sessionStore(row.key),
            key: row.key,
            label: row.label || row.key,
            scope: 'session',
            sessionId: row.session_id || '',
          })),
        ];
        payload = snapshotExportPayloadAll(entries, {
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
      const ready = /** @type {any} */ (payload);
      const asciiName = ready.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
      const encodedName = encodeURIComponent(ready.filename);
      response.writeHead(200, {
        'content-type': ready.mime,
        'content-disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
        'cache-control': 'no-store',
      });
      response.end(ready.content);
    });

    /** Confirm an existing model-authored knowledge document. */

    register(`${PREFIX}/knowledge/verify`, async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return;
      }
      // 与 register() 的统一门重复（已关闭，保留作为语义标记）：
      // if (!isTrustedRequest(request)) {
      //   sendJson(response, 403, { ok: false, error: '请求来源不受信任' });
      //   return;
      // }
      const body = await readJson(request);
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      const scope = body?.scope === 'shared' ? 'shared' : 'session';
      const resolved = storeForScope(rootPath, scope, body?.session, { write: true });
      if (resolved === null) {
        sendJson(response, 400, { ok: false, error: '当前没有可用的对话' });
        return;
      }
      const result = typeof resolved.store.verifyKnowledgeAsync === 'function'
        ? await resolved.store.verifyKnowledgeAsync(body?.doc_id)
        : resolved.store.verifyKnowledge(body?.doc_id);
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
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return;
      }
      const body = await readJson(request);
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      const desiredScope = body?.scope === 'shared' ? 'shared' : 'session';
      // A correction may target a document in a closed conversation, so the
      // write permission is checked for the supplied session, not the current one.
      const resolved = storeForScope(rootPath, desiredScope, body?.session, { write: true });
      if (resolved === null) {
        sendJson(response, 400, { ok: false, error: '当前没有可用的对话' });
        return;
      }
      const result = typeof resolved.store.editKnowledgeAsync === 'function'
        ? await resolved.store.editKnowledgeAsync(body?.doc_id, {
          text: body?.text,
          category: body?.category,
        })
        : resolved.store.editKnowledge(body?.doc_id, {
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
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      const resolved = storeForScope(rootPath, body?.scope, body?.session, { write: true });
      if (!resolved) {
        sendJson(response, 400, { ok: false, error: '当前没有可用的对话' });
        return;
      }
      const ids = /** @type {any[]} */ (Array.isArray(body?.doc_ids) ? body.doc_ids : [])
        .map((id) => String(id ?? '')).filter((id) => id !== '').slice(0, 500);
      if (ids.length === 0) {
        sendJson(response, 400, { ok: false, error: '没有选择知识' });
        return;
      }
      /** @type {any[]} */
      const results = [];
      for (const id of ids) {
        results.push(typeof resolved.store.verifyKnowledgeAsync === 'function'
          ? await resolved.store.verifyKnowledgeAsync(id)
          : resolved.store.verifyKnowledge(id));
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
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      const resolved = storeForScope(rootPath, body?.scope, body?.session, { write: true });
      if (!resolved) {
        sendJson(response, 400, { ok: false, error: '当前没有可用的对话' });
        return;
      }
      const result = typeof resolved.store.unverifyKnowledgeAsync === 'function'
        ? await resolved.store.unverifyKnowledgeAsync(body?.doc_id)
        : resolved.store.unverifyKnowledge(body?.doc_id);
      if (result.undone !== true) {
        sendJson(response, 400, { ok: false, error: result.reason ?? '不能撤销' });
        return;
      }
      appendAudit(deps.registryDir, { action: 'knowledge.unverify', root: rootPath, detail: result.doc_id });
      scheduleLocalRagRefresh(deps.config, resolved.store);
      sendJson(response, 200, { ok: true, ...result });
    });

    /** Read one root's device-local sync settings and likely Git state. */
}
