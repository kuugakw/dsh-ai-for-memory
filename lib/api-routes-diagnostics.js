/**
 * Diagnostics, session-log repair and conversation visibility API routes.
 *
 * Registered by registerMemoryRoutes(); handlers receive the shared api context.
 */
import fs from 'node:fs';
import path from 'node:path';
import { PREFIX, currentRequestSessionId, rootOrReply } from './api-core.js';
import { isSessionKey } from './scopes.js';
import { isSessionActive } from './activity.js';
import { resolveRegisteredRoot } from './registry.js';
import { defaultMemoryDirIgnoreStatus } from './gitignore.js';
import { syncStatus } from './git-sync.js';
import { listLocalModelsCached } from './model-catalog.js';
import { localEngineStatus, waitForLocalAdoption } from './local-engine.js';
import { runSecurityCheck } from './security-check.js';
import { diagnoseStorage } from './storage-doctor.js';
import { dshSessionsDir } from './dsh-workspace.js';
import { formatRepairReport, repairSessionLog, resolveSessionLogTarget, scanSessionLogs, zstdAvailable } from './session-repair.js';
import { createScopes } from './memory-context.js';
import { fts5Probe, sqliteAvailable } from './knowledge-sqlite.js';
import { appendAudit, readAudit } from './audit.js';
import { workerBudgetSnapshot } from './worker-budget.js';
import { errorMessage } from './errors.js';
import { requireMethod } from './http-utils.js';
import { capabilityDenied } from './config.js';
import { WORKER_POLICY } from './worker-policy.js';
import { injectionStats } from './injection-metrics.js';
import { citationStats } from './citation-metrics.js';
import { workerLimiterStats } from './worker-limiter.js';
import { sqliteWorkerStats } from './sqlite-async.js';

/**
 * @param {(routePath: string, handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => any, options?: any) => any} register
 * @param {any} api
 */
export function registerDiagnosticsRoutes(register, api) {
  const { deps, sendJson, storageSummary, findExecutable, usageRows, conversationRows, currentScopeKey, requireSessionAccess, readPost, fixedRoots } = api;
  /** @type {typeof register} */
  const registerRepair = (routePath, handler) => register(routePath, handler, {
    feature: (/** @type {import('node:http').IncomingMessage} */ request) => request.method === 'POST' ? 'aim_repair' : '',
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
        const scopes = createScopes(rootPath, deps.config, deps);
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
      const usage = usageRows(scopes, 300, {
        currentKey: currentScopeKey(scopes, deps),
        currentSessionId: currentRequestSessionId(),
      });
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

  registerRepair(`${PREFIX}/session-logs/repair`, async (request, response) => {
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
        const scopes = createScopes(rootPath, deps.config, deps);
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
}
