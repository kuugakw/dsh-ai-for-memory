import { errorMessage } from './lib/util.js';
/**
 * AI for Memory — layered project memory for DeepSeek Harness.
 *
 * Rewritten from the Python project `ai-game-for-memory` (originally
 * MemoryLayer): a rolling process log, an idempotent categorized archive,
 * exact state snapshots, a local BM25 + hashing-vector knowledge search, and
 * risk-reviewed decisions.
 *
 * On top of that, this plugin connects to DSH's `compaction` service so a
 * conversation can be archived, compacted out of the live window, and later
 * restored through `agent.inject()`.
 *
 * The runtime surface stays small: Node builtins, one native config-schema
 * dependency (Schemastery), and the plugin's own modules. Tools are plain
 * definition objects registered on `ctx.tools`, so the store still tests with
 * `node --test` without booting the Harness.
 */


import { defaultRegistryDir, listRootRows } from './lib/registry.js';
import { runSecurityCheck } from './lib/security-check.js';
import { wrapMemoryData } from './lib/egress.js';
import { installApi } from './lib/api.js';
import { installExternalApi } from './lib/external-api.js';
import { applyNetworkStorageLock } from './lib/network-storage.js';
import { ensureCloudRateLimit } from './lib/cloud-rate-limit.js';

// The boundary implementation lives in lib/egress.js; re-exported for the
// existing callers and tests that import it from the plugin entry point.
export { wrapMemoryData };
import { restoreLocalEngines } from './lib/local-engine.js';
import { setEngineParallelSlotsDefault, setEngineStartupTimeoutDefault } from './lib/local-engine-config.js';
import { configureWorkerMode } from './lib/worker-policy.js';
import { disposeWorkers } from './lib/worker-supervisor.js';
import { configureLibraryCache } from './lib/retrieval.js';
import { configureReadCaches } from './lib/store-core.js';
import { defaultModelRoots } from './lib/model-paths.js';
import { ensureExternalApiToken, ensureMcpToken } from './lib/mcp-token.js';
import { packageVersion } from './lib/version.js';
import { createRuntimeState } from './lib/runtime-state.js';
import { featureRuntimeConfig, isFeatureDisabled } from './lib/tool-names.js';
import { createAutoSync } from './lib/auto-sync.js';
import { writeSyncConfig } from './lib/git-sync.js';
import { installSessionWriteRetry } from './lib/session-write-retry.js';

export const name = 'dsh-ai-for-memory';

/** Only the tool registry is required; workspace comes from each call. */
export const inject = ['tools'];

// A config save re-runs `apply` in the same process (the loader swaps the
// entry). Startup-only work is skipped on that second activation; the rest of
// apply is idempotent by construction (undone by the effect registered below).
let activatedOnce = false;

// Configuration lives in lib/config.js; re-exported here for existing callers.
import { auditCapability, normalizeConfig } from './lib/config.js';
export { Config, DEFAULTS, NUMERIC_BOUNDS, PROMOTE_BOUNDARY_NOTE, normalizeConfig } from './lib/config.js';
export {
  CORE_TOOL_NAMES, MEMORY_TOOL_NAMES, closedConversationCount, compileParameterSchema, createTools, memoryContext, memorySources,
  readableConversations, scopeVisibleTo, searchWithRag, selectTools, workspaceOf,
} from './lib/tools.js';

// Tool definitions live in lib/tools.js; re-exported here for existing callers.
import { createTools, selectTools, toRegistrableTool } from './lib/tools.js';

// Context management lives in lib/context-management.js; re-exported here.
import { installContextManagement } from './lib/context-management.js';
export { installContextManagement, planPrefixReset } from './lib/context-management.js';

/**
 * @param {any} ctx
 * @param {any} config
 */
export function apply(ctx, config) {
  const resolved = normalizeConfig(config);
  const runtimeConfig = featureRuntimeConfig(resolved);
  const reloading = activatedOnce;
  activatedOnce = true;
  // An in-process HMR update re-runs apply() while other sessions may still be
  // mid-turn. Keep the live per-session maps under a stable memory-scope key so
  // pending clears, counters, trigger state and task anchors survive the swap.
  // A process restart still starts cold and relies on the persisted files.
  const runtimeScope = typeof resolved.root === 'string' && resolved.root.trim() !== ''
    ? `root:${resolved.root.trim()}`
    : `profile:${process.env.DSH_PROFILE_DIR ?? process.env.DSH_PROFILE ?? process.cwd()}|${resolved.directoryName}`;
  const runtime = createRuntimeState(runtimeScope);
  /** @param {string} code @param {string} detail */
  const recordHealth = (code, detail) => {
    runtime.health.push({ code, detail: String(detail ?? ''), at: new Date().toISOString() });
  };
  // Worker threads and their idle timers are process-level singletons. Without
  // a teardown, a reload leaves the old activation's worker alive to write (or
  // stop) through files the new activation owns.
  try {
    if (typeof ctx?.effect === 'function') {
      ctx.effect(() => () => { void disposeWorkers(); });
    }
  } catch (error) {
    recordHealth('workers', errorMessage(error));
  }
  // Process-level defaults are module singletons shared by every store and
  // cache in this process. A panel save re-runs `apply` in the same process, so
  // every mutation here is paired with an undo: without it the previous
  // profile's limits leak into the new activation (and into the next plugin).
  /** @type {Array<() => void>} */
  const processDefaultsUndo = [];
  try {
    const previousMode = configureWorkerMode(resolved.workerMode);
    processDefaultsUndo.push(() => configureWorkerMode(previousMode));
    // Production entries for values that used to be hardcoded or test-only:
    // a larger working set (and a slower disk) must be tunable without patching.
    processDefaultsUndo.push(configureLibraryCache({
      maxBytes: resolved.libraryCacheBytes,
      minEntries: resolved.libraryCacheMinEntries,
      minBytes: resolved.libraryCacheMinBytes,
    }));
    processDefaultsUndo.push(configureReadCaches({
      fileBytes: resolved.fileCacheBytes,
      hotBytes: resolved.hotCacheBytes,
    }));
    const previousStartup = setEngineStartupTimeoutDefault(resolved.engineStartupTimeoutMs);
    processDefaultsUndo.push(() => setEngineStartupTimeoutDefault(previousStartup));
    const previousSlots = setEngineParallelSlotsDefault(resolved.engineParallelSlots);
    processDefaultsUndo.push(() => setEngineParallelSlotsDefault(previousSlots));
    processDefaultsUndo.push(applyNetworkStorageLock(resolved));
  } catch (error) {
    // Cache/engine tuning must never prevent the plugin from loading.
    recordHealth('process-defaults', errorMessage(error));
  }
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => {
      for (const undo of processDefaultsUndo.reverse()) {
        try {
          undo();
        } catch {
          // An undo must not mask the unload.
        }
      }
    });
  }
  let workingDirectory;
  try {
    workingDirectory = typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : undefined;
  } catch {
    workingDirectory = undefined;
  }
  const registryDir = defaultRegistryDir();
  /** @param {string} serviceName */
  const getService = (serviceName) => {
    try {
      return typeof ctx?.get === 'function' ? ctx.get(serviceName) : undefined;
    } catch {
      return undefined;
    }
  };
  /** @type {any} */
  const deps = { workingDirectory, registryDir, getService };
  // DSH flushes its JSONL log before model work. A short Windows sharing
  // violation while a scanner holds that file must not fail the whole turn.
  try {
    const sessionWriteRetry = installSessionWriteRetry(getService('sessionPersistence'));
    if (sessionWriteRetry.installed) {
      if (typeof ctx?.effect === 'function') ctx.effect(() => sessionWriteRetry.undo);
    } else if (sessionWriteRetry.reason) {
      recordHealth('session-write-retry', sessionWriteRetry.reason);
    }
  } catch (error) {
    recordHealth('session-write-retry', errorMessage(error));
  }
  const autoSync = createAutoSync({
    listRoots: () => listRootRows(registryDir, resolved.root).map((row) => row.root).filter(Boolean),
    canSync: () => resolved.capabilityExport === true,
    onResult: (root, result) => {
      if (result?.skipped !== true) {
        try {
          writeSyncConfig(root, {
            autoLastAt: new Date().toISOString(),
            autoLastOk: result?.ok === true,
            autoLastStage: String(result?.stage ?? ''),
            autoLastError: String(result?.error ?? result?.message ?? '').slice(0, 500),
          });
        } catch {
          // Status recording must not turn a background sync into a crash.
        }
      }
      if (result?.ok !== true && result?.skipped !== true) {
        console.warn(`[ai-for-memory] 自动同步失败（${root}，${result?.stage ?? 'unknown'}）：${result?.error ?? '未知错误'}`);
      }
    },
    intervalMs: 60000,
  });
  deps.requestAutoSync = (/** @type {string} */ root) => {
    void autoSync.requestNow(root);
  };
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => autoSync.stop());
  }
  // Only intercept the host's model waterfall when some model actually has
  // throttling enabled: a plugin that never throttles must not sit on every
  // request. A panel save calls ensureCloudRateLimit again to install it.
  if (!isFeatureDisabled(resolved, 'aim_api')) {
    ensureCloudRateLimit(ctx, registryDir, { maxWaitMs: resolved.cloudLimitMaxWaitMs });
  }
  // Startup self-check, only when the memory root is fixed in the config: a
  // failing check is reported once and never blocks the plugin. The panel can
  // re-run it at any time through GET /ai-for-memory/api/security/check.
  if (!reloading && typeof resolved.root === 'string' && resolved.root !== '') {
    try {
      const report = runSecurityCheck({ root: resolved.root, config: resolved, registryDir });
      if (!report.ok) {
        const failed = report.checks.filter((check) => !check.ok).map((check) => check.id).join(', ');
        console.error(`[ai-for-memory] 安全体检未通过：${failed}（面板查看 /api/security/check）`);
        recordHealth('security-check', failed);
        auditCapability('self-check', false, failed, registryDir);
      }
    } catch {
      // A read-only inspection must never prevent startup.
    }
  }

  // Enabling MCP is itself a capability: it opens a second HTTP surface on the
  // loopback listener. Requesting it without the grant keeps it off (and says
  // so), instead of silently exposing the surface.
  if (resolved.mcpEnabled === true && resolved.capabilityMcp !== true) {
    resolved.mcpEnabled = false;
    auditCapability('mcp', false, 'mcpEnabled=true 但没有 capabilityMcp', registryDir);
    console.error('[ai-for-memory] MCP 出口未启用：capabilityMcp 未授权（在配置里设 capabilityMcp: true 后才生效）。');
  }
  if (resolved.externalApiEnabled === true && resolved.capabilityExternalApi !== true) {
    resolved.externalApiEnabled = false;
    auditCapability('external-api', false, 'externalApiEnabled=true 但没有 capabilityExternalApi', registryDir);
    console.error('[ai-for-memory] 外部 API 未启用：capabilityExternalApi 未授权（在配置里设 capabilityExternalApi: true 后才生效）。');
  }

  /** @type {Map<string, any[]>} */
  const mcpToolCache = new Map();

  /**
   * Run one existing memory tool for an MCP caller. The caller supplies a
   * registered root; the synthetic session is only a carrier for the root and
   * never a real DSH conversation.
   *
   * @param {string} toolName
   * @param {any} args
   * @param {any} [target]
   */
  const runMcpTool = async (toolName, args, target = {}) => {
    if (typeof toolName !== 'string' || toolName === '') throw new Error('缺少工具名');
    if (isFeatureDisabled(resolved, toolName)) throw new Error(`功能已整体关闭：${toolName}`);
    const root = typeof target.root === 'string' && target.root !== ''
      ? target.root
      : resolved.root;
    const workspace = typeof target.workspace === 'string' && target.workspace !== ''
      ? target.workspace
      : root;
    // The MCP allowlist is enforced in mcp.js against MCP tool names
    // (`aim_status`, `aim_context_restore`, …) before dispatch; `toolName`
    // here is the internal tool (`aim_memory`), so checking it against that
    // list would reject every allowed tool.
    // MCP and panel calls go through the same wrapper as registered tools:
    // schema validation and SQLite scope cleanup must not be bypassed just
    // because the caller is not the DSH tool dispatcher.
    const tools = mcpToolCache.get(root)
      ?? createTools({ ...resolved, root }, deps, runtime).map(toRegistrableTool);
    mcpToolCache.set(root, tools);
    if (mcpToolCache.size > 32) {
      const oldest = mcpToolCache.keys().next().value;
      if (typeof oldest === 'string') mcpToolCache.delete(oldest);
    }
    const tool = tools.find((candidate) => candidate.name === toolName);
    if (!tool || typeof tool.execute !== 'function') throw new Error(`未知工具：${toolName}`);
    let liveAgent = target.agent;
    if (!liveAgent && typeof target.sessionId === 'string' && target.sessionId !== '') {
      const agents = getService('agents');
      if (agents && typeof agents.get === 'function') liveAgent = agents.get(target.sessionId);
    }
    const liveSession = liveAgent?.session
      ?? (target.session || null)
      ?? {
        id: `mcp-${process.pid}`,
        header: { cwd: workspace },
      };
    let injected = null;
    /**
     * @type {{agent: {session: any, whenIdle: any, inject: (payload: any) => Promise<void>}}}
     */
    const exec = {
      agent: {
        session: liveSession,
        whenIdle: typeof liveAgent?.whenIdle === 'function' ? liveAgent.whenIdle.bind(liveAgent) : undefined,
        inject: async (payload) => {
          const text = Array.isArray(payload?.content)
            ? (/** @type {any[]} */ (payload.content)).map((item) => item?.text ?? '').filter(Boolean).join('\n')
            : '';
          if (text !== '') injected = text;
          if (liveAgent && typeof liveAgent.inject === 'function') await liveAgent.inject(payload);
        },
      },
    };
    const output = await tool.execute(args ?? {}, exec);
    return injected ?? output;
  };
  const listMcpRoots = () => listRootRows(registryDir, resolved.root);

  try {
  installContextManagement(ctx, runtimeConfig, deps, runtime);
  } catch (error) {
    console.error(`[ai-for-memory] 上下文管理注册失败：${errorMessage(error)}`);
    recordHealth('context-management', errorMessage(error));
  }

  // Tool schemas are re-sent on every request of every step. `toolsMode: 'core'`
  // (the default) registers only the four a normal turn uses; the administrative
  // tools stay available opt-in through `toolsMode: 'full'`.
  for (const raw of selectTools(createTools(resolved, deps, runtime), resolved.toolsMode, resolved.enabledTools, resolved.disabledFeatures)) {
    const tool = toRegistrableTool(raw);
    try {
      if (typeof ctx?.effect === 'function') {
        ctx.effect(() => ctx.tools.register(tool));
      } else {
        ctx.tools.register(tool);
      }
    } catch (error) {
      console.error(`[ai-for-memory] 工具 ${tool.name} 注册失败：${errorMessage(error)}`);
      recordHealth(`tool:${tool.name}`, errorMessage(error));
    }
  }

  // Adopt llama-server processes left by a previous DSH/plugin process before
  // the panel can offer a start button; otherwise a reload can spawn a second
  // server on a new port while the survivor keeps its VRAM. Adoption never
  // starts or stops a model; lifecycle is an explicit user action.
  try {
    void restoreLocalEngines({
      modelsRoots: [
        ...(resolved.localModelsRoot ? [resolved.localModelsRoot] : []),
        ...defaultModelRoots(),
      ],
      scanProcesses: true,
    }).catch(console.error);
  } catch (error) {
    console.error(`[ai-for-memory] 本地引擎接管失败：${errorMessage(error)}`);
    recordHealth('local-engine', errorMessage(error));
  }

  // The Web panel reads the same store over a small same-origin HTTP API.
  let editor;
  try {
    editor = typeof ctx?.get === 'function' ? ctx.get('configEditor') : undefined;
  } catch {
    editor = undefined;
  }
  /** @type {{token: string, file: string}} */
  let externalAccess = { token: '', file: '' };
  try {
    // Only mint the token file when the egress surface is actually enabled:
    // a disabled MCP must not leave a credential on disk.
    const mcpAccess = resolved.mcpEnabled === true
      ? ensureMcpToken(registryDir, resolved.mcpToken)
      : { token: '', file: '' };
    externalAccess = resolved.externalApiEnabled === true
      ? ensureExternalApiToken(registryDir, resolved.externalApiToken)
      : { token: '', file: '' };
    installApi(ctx, {
      config: resolved,
      entry: ctx?.fiber?.entry,
      editor,
      registryDir,
      runtime,
      getService,
      credentials: getService('credentials'),
      llm: getService('llm'),
      agentDefaultModel: getService('agentDefaultModel'),
      runMcpTool,
      listMcpRoots,
      version: packageVersion(),
      mcpToken: mcpAccess.token,
      mcpTokenFile: mcpAccess.file,
      externalApiToken: externalAccess.token,
      externalApiTokenFile: externalAccess.file,
    });
  } catch (error) {
    console.error(`[ai-for-memory] 面板 API 注册失败：${errorMessage(error)}`);
    recordHealth('panel-api', errorMessage(error));
  }
  try {
    installExternalApi(ctx, {
      config: resolved,
      token: externalAccess.token,
      root: resolved.root,
      registryDir,
      version: packageVersion(),
      listRoots: listMcpRoots,
      runTool: runMcpTool,
      recordHealth,
    });
  } catch (error) {
    console.error(`[ai-for-memory] 外部 API 注册失败：${errorMessage(error)}`);
    recordHealth('external-api', errorMessage(error));
  }
}
