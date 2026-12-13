/**
 * Settings, models, network, MCP and local-engine API routes.
 *
 * Registered by installApi(); handlers receive the shared api context.
 */
import { PREFIX, currentRequestSessionId } from './api-core.js';
import fs from 'node:fs';
import path from 'node:path';
import { MemoryScopes, isSessionKey, sessionKey } from './scopes.js';
import { resolveRegisteredRoot } from './registry.js';
import { externalConfigFrom, probe as probeExternal } from './external.js';
import { buildRagIndex, ragModeStatus, ragStats } from './rag.js';
import { ensureMcpToken, mcpTokenPath } from './mcp-token.js';
import { commitSync, initSync, probeHost, pullSync, pushSync, readSyncConfig, syncStatus, writeSyncConfig } from './git-sync.js';
import { listLocalModelsCached, resetLocalModelsCache } from './model-catalog.js';
import { localEngineStatus, startLocalEngine, stopLocalEngine, updateModelConfig, waitForLocalAdoption } from './local-engine.js';
import { MCP_PATH, handleMcpMessage } from './mcp.js';
import { appendAudit } from './audit.js';
import { effectivePluginConfig } from './model-routing.js';
import { currentDshModel, listCloudProviders, listDshModels, probeCloudApi, removeCloudProvider, saveCloudProvider, saveModelRateLimit, selectDshModel } from './cloud-api.js';
import { ensureCloudRateLimit } from './cloud-rate-limit.js';
import { errorMessage, errorCode } from './util.js';
import { DEFAULTS, auditCapability, capabilityDenied, validateConfig } from './config.js';
import { configureWorkerMode } from './worker-policy.js';
/**
 * @param {(routePath: string, handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => any, options?: any) => any} register
 * @param {any} api
 */
export function registerSettingsRoutes(register, api) {
  const { deps, ctx, sendJson, bearerMatches, readJson, fixedRoots, readPost, requireSessionAccess } = api;
    register(`${PREFIX}/model-selection`, async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      const current = currentDshModel({
        agents: deps.getService?.('agents'),
        agentDefaultModel: deps.getService?.('agentDefaultModel'),
        sessionId: currentRequestSessionId(),
      });
      sendJson(response, 200, { ok: true, current });
    });

    // Cloud model APIs for DSH itself. These edit the llm-pi-ai provider map,
    // not this plugin's retrieval endpoints. Reads are always available; writes
    // need capabilityApi because they change host-level model configuration.

    register(`${PREFIX}/cloud-providers`, async (request, response) => {
      const services = {
        editor: deps.editor,
        credentials: deps.credentials,
        registryDir: deps.registryDir,
        llm: deps.llm,
        agentDefaultModel: deps.agentDefaultModel,
        agents: deps.getService?.('agents'),
        sessionId: currentRequestSessionId(),
        runtime: deps.runtime,
      };
      if (request.method === 'GET') {
        try {
          /** @type {any} */
          let providers = { available: false, providers: [], error: '' };
          try {
            providers = await listCloudProviders(services);
          } catch (error) {
            providers = { available: false, providers: [], error: String(errorMessage(error)) };
          }
          const dsh = await listDshModels(services);
          sendJson(response, 200, {
            ok: true,
            ...providers,
            current: dsh.current,
            dsh_models: dsh.models,
            dsh_available: dsh.available,
          });
        } catch (error) {
          sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        }
        return;
      }
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'GET, POST' });
        response.end();
        return;
      }
      const body = await readPost(request, response);
      if (body === null) return;
      const action = String(body?.action ?? '');
      if (action === 'select') {
        // A model selection writes DSH's profile/session configuration. The
        // panel path has the same capability gate as the tool path; otherwise
        // it bypasses `capabilityApi=false` by selecting directly.
        const denied = capabilityDenied(deps.config, 'api');
        if (denied !== '') {
          sendJson(response, 403, { ok: false, error: denied });
          return;
        }
        try {
          const result = await selectDshModel(services, body);
          sendJson(response, 200, { ok: true, ...result });
        } catch (error) {
          sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        }
        return;
      }
      // `test` sends a request to a caller-supplied address, so it needs the
      // same grant as save/remove: the documentation promises that, and a
      // local page or process must not be able to use the panel as an egress
      // proxy merely because the capability was never granted.
      if (action === 'test') {
        const denied = capabilityDenied(deps.config, 'api');
        if (denied !== '') {
          sendJson(response, 403, { ok: false, error: denied });
          return;
        }
        try {
          // A human at the local panel may point DSH at a server on this
          // machine (LM Studio, llama.cpp); the model-facing tool path keeps
          // the strict public-only check.
          const result = await probeCloudApi(body, undefined, { allowPrivate: true });
          sendJson(response, result.ok === true ? 200 : 400, result);
        } catch (error) {
          sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        }
        return;
      }
      if (action !== 'save' && action !== 'remove' && action !== 'limits') {
        sendJson(response, 400, { ok: false, error: 'action 必须是 save/remove/limits/select/test' });
        return;
      }
      const denied = capabilityDenied(deps.config, 'api');
      if (denied !== '') {
        sendJson(response, 403, { ok: false, error: denied });
        return;
      }
      try {
        const result = action === 'save'
          ? await saveCloudProvider(services, body)
          : action === 'remove'
            ? await removeCloudProvider(services, body?.provider)
            : saveModelRateLimit(services, body);
        // A panel save is the moment throttling can start for the first time.
        // Startup skipped the listener when nothing was enabled, so install it
        // now instead of waiting for a plugin reload.
        if (action === 'limits') ensureCloudRateLimit(ctx, deps.registryDir, { maxWaitMs: deps.config?.cloudLimitMaxWaitMs });
        sendJson(response, 200, { ok: true, ...result });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
      }
    });

    // MCP egress. Streamable HTTP JSON-RPC is stateless here: POST a request,
    // receive a JSON response. MCP clients are not browsers (Claude Desktop,
    // Cursor or curl send no Origin/Sec-Fetch-Site), so this route opts out of
    // the browser fetch-metadata requirement; the loopback Host check still
    // applies and the bearer token is the gate. A browser request that does
    // arrive with an Origin must still be same-origin.
    register(MCP_PATH, async (request, response) => {
      if (deps.config.mcpEnabled !== true) {
        sendJson(response, 404, { ok: false, error: 'MCP 出口未启用' });
        return;
      }
      // The startup rewrite of mcpEnabled is not a capability check: a config
      // reload must not leave the HTTP surface open without the explicit grant.
      if (deps.config.capabilityMcp !== true) {
        sendJson(response, 404, { ok: false, error: 'MCP 能力未授权（capabilityMcp=false）' });
        return;
      }
      const token = typeof deps.mcpToken === 'string' && deps.mcpToken !== ''
        ? deps.mcpToken
        : (deps.config.mcpToken ?? '');
      if (token === '') {
        // An empty token is not "auth disabled"; it means setup is incomplete.
        sendJson(response, 503, { ok: false, error: 'MCP 访问令牌尚未生成，请先在面板轮换令牌' });
        return;
      }
      const auth = String(request.headers?.authorization ?? '');
      if (!bearerMatches(auth, token)) {
        response.setHeader('www-authenticate', 'Bearer');
        sendJson(response, 401, { ok: false, error: 'MCP 访问令牌不正确' });
        return;
      }
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return;
      }
      let body;
      try {
        body = await readJson(request, { allowArray: true });
      } catch (error) {
        sendJson(response, 200, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: String(errorMessage(error)) },
        });
        return;
      }
      const reply = await handleMcpMessage(body, {
        /** @param {string} name @param {any} args @param {any} [target] */
        runTool: (name, args, target) => deps.runMcpTool(name, args, target),
        listRoots: deps.listMcpRoots,
        version: deps.version,
        allowedTools: Array.isArray(deps.config?.mcpTools) && deps.config.mcpTools.length > 0
          ? deps.config.mcpTools : null,
      });
      if (reply === null) {
        response.writeHead(202);
        response.end();
        return;
      }
      sendJson(response, 200, reply);
    }, { allowNonBrowser: true });

    // Rotate the auto-generated MCP bearer token. The old value stops working
    // immediately: the file is rewritten and `deps.mcpToken` (read per MCP
    // request) is replaced in place. A configured `mcpToken` is user-managed,
    // so the panel refuses to rotate it here.

    register(`${PREFIX}/mcp/rotate`, async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return;
      }
      if (deps.config?.mcpEnabled !== true) {
        sendJson(response, 400, { ok: false, error: 'MCP 出口未启用' });
        return;
      }
      if (deps.config?.capabilityMcp !== true) {
        sendJson(response, 403, { ok: false, error: '没有 capabilityMcp，不能轮换 MCP 令牌' });
        return;
      }
      if (typeof deps.config?.mcpToken === 'string' && deps.config.mcpToken.trim() !== '') {
        sendJson(response, 400, { ok: false, error: '当前使用配置里的 mcpToken；请在设置里修改它，面板不轮换自定义令牌' });
        return;
      }
      const file = mcpTokenPath(deps.registryDir);
      try {
        fs.unlinkSync(file);
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
      }
      const access = ensureMcpToken(deps.registryDir, '');
      let persisted;
      try {
        persisted = fs.readFileSync(access.file, 'utf8').trim();
      } catch {
        persisted = '';
      }
      if (persisted === '' || persisted !== access.token) {
        sendJson(response, 500, { ok: false, error: '无法把新的 MCP 令牌写入本机文件；请检查 registry 目录权限后重试' });
        return;
      }
      deps.mcpToken = access.token;
      deps.mcpTokenFile = access.file;
      appendAudit(deps.registryDir, { action: 'mcp.rotate', root: deps.registryDir, detail: 'token rotated' });
      // The token itself is never echoed: read it from the file on this host.
      sendJson(response, 200, { ok: true, tokenFile: access.file });
    });

    register(`${PREFIX}/external`, async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      const effective = effectivePluginConfig(deps.config);
      const endpoint = externalConfigFrom(effective);
      const deep = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams.get('deep') === '1';
      const result = await probeExternal(endpoint, undefined, { deep });
      sendJson(response, 200, {
        ok: true,
        probe: result,
        endpoint: {
          baseUrl: endpoint.baseUrl,
          model: endpoint.model,
          embedBaseUrl: endpoint.embedBaseUrl,
          embedModel: endpoint.embedModel,
          rerankBaseUrl: endpoint.rerankBaseUrl,
          rerankModel: endpoint.rerankModel,
          timeoutMs: endpoint.timeoutMs,
          hasApiKey: endpoint.apiKey !== '',
        },
      });
    });
    /** Build/refresh the RAG index over one scope's knowledge layer. */

    register(`${PREFIX}/rag/index`, async (request, response) => {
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
      if (body?.scope === 'all') {
        sendJson(response, 400, {
          ok: false,
          error: 'RAG 索引按对话构建，scope=all 不支持；请选择单个对话或 shared。',
        });
        return;
      }
      const scope = body?.scope === 'shared' ? 'shared' : 'session';
      const scopes = new MemoryScopes(rootPath, {
        maxContentChars: deps.config.maxContentChars,
        maxSnapshotBytes: deps.config.maxSnapshotBytes,
        defaultTopK: deps.config.defaultTopK,
        recencyWeight: deps.config.recencyWeight,
        recencyGapFill: deps.config.recencyGapFill,
        ttlDays: deps.config.ttlDays,
      });
      const session = String(body?.session || currentRequestSessionId() || '').trim();
      let store;
      if (scope === 'shared') {
        store = scopes.sharedStore();
      } else {
        if (session === '') {
          sendJson(response, 400, { ok: false, error: '当前没有可用的对话；请先发一条消息，或改用 shared 范围' });
          return;
        }
        // The panel may send either a raw session id or an internal key.
        const key = isSessionKey(session) ? session : (scopes.resolve(session)?.key || sessionKey(session) || '');
        // Building an index reads the knowledge layer and writes derived
        // vectors into that conversation's directory. A public/viewers grant is
        // read-only, so require ownership just like the other write routes.
        const access = requireSessionAccess(scopes, deps, key, { write: true });
        if (!access.ok) {
          sendJson(response, access.reason === 'hidden' ? 403 : 404, {
            ok: false,
            error: access.reason === 'hidden' ? '无权为该对话建立索引' : '对话未登记',
          });
          return;
        }
        store = scopes.sessionStore(key);
      }
      const effective = effectivePluginConfig(deps.config);
      const mode = effective.ragMode;
      if (mode === 'local') {
        sendJson(response, 400, { ok: false, error: '当前是「本地算法」模式，不需要也没有 RAG 索引；直接把模式切到 Embedding 或 Embedding + Rerank。' });
        return;
      }
      const models = ragModeStatus(effective, mode);
      if (!models.ready) {
        sendJson(response, 400, {
          ok: false,
          error: `${mode === 'embedding' ? 'Embedding 语义' : 'Embedding + Rerank'} 模式缺少：${models.missing.join('、')}`,
        });
        return;
      }
      const endpoint = externalConfigFrom(effective);
      const full = body?.full === true || body?.force === true;
      const built = await buildRagIndex(store, endpoint, { force: full, maxDocs: deps.config.ragMaxDocs });
      if (!built.ok) {
        sendJson(response, 200, { ok: false, error: built.error, indexed: built.indexed, pending: built.pending });
        return;
      }
      appendAudit(deps.registryDir, {
        action: 'rag.index',
        root: rootPath,
        detail: `scope=${scope}${full ? ' full=1' : ''} indexed=${built.indexed ?? 0}`,
      });
      sendJson(response, 200, { ok: true, full, ...built, ...ragStats(store.root) });
    });

    /**
     * Whole knowledge-base export as a download.
     *
     * GET is intentional: the panel links to it and the browser saves the file
     * directly, which is the point when the disk is full — the export can land
     * on another disk without the Host writing it to the full one first.
     */

    register(`${PREFIX}/network/status`, async (request, response) => {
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
      sendJson(response, 200, { ok: true, status: await syncStatus(rootPath) });
    });

    /** Save the device-local Git sync settings (enabled/path scope/remote). */

    register(`${PREFIX}/network`, async (request, response) => {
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
      const config = writeSyncConfig(rootPath, {
        enabled: body?.enabled,
        role: body?.role,
        remote: body?.remote,
        group: body?.group,
        paths: body?.paths,
      });
      sendJson(response, 200, { ok: true, network: config, status: await syncStatus(rootPath) });
    });

    /** One explicit Git action: init/commit/push/pull/scan/status. */

    register(`${PREFIX}/network/action`, async (request, response) => {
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
      const action = String(body?.action ?? '');
      // Repo creation and push/pull are egress-class actions: they upload
      // memory content (sessions/contexts are in SYNC_PATHS) to a remote. They
      // must obey a capability, not just a `sync.enabled` flag.
      if (action === 'init' || action === 'commit' || action === 'push' || action === 'pull') {
        const denied = capabilityDenied(deps.config, 'export');
        if (denied !== '') {
          auditCapability('export', false, `network:${action}`, deps.registryDir);
          sendJson(response, 403, { ok: false, error: denied });
          return;
        }
      }
      let result;
      if (action === 'init') result = await initSync(rootPath);
      else if (action === 'commit') result = await commitSync(rootPath, body?.message);
      else if (action === 'push') result = await pushSync(rootPath, body?.message);
      else if (action === 'pull') result = await pullSync(rootPath);
      else if (action === 'scan') {
        const syncConfig = readSyncConfig(rootPath);
        result = syncConfig.enabled
          ? await probeHost(syncConfig.remote)
          : { ok: false, error: '网络同步未启用：先保存并打开网络同步。' };
      } else if (action === 'status') result = { ok: true };
      else {
        sendJson(response, 400, { ok: false, error: '未知网络操作' });
        return;
      }
      sendJson(response, 200, {
        ok: result.ok === true,
        action,
        result,
        status: await syncStatus(rootPath),
      });
      appendAudit(deps.registryDir, {
        action: `network.${action}`,
        root: rootPath,
        detail: result.ok === true ? 'ok' : String(result.error ?? 'failed').slice(0, 300),
      });
    });

    /**
     * Local inference engine: start/stop one llama.cpp server declared by a
     * models/<category>/<folder>/model.json. No weights are downloaded; the
     * request fails until the user puts a GGUF file in that folder.
     */

    register(`${PREFIX}/local-engine`, async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      await waitForLocalAdoption();
      sendJson(response, 200, { ok: true, engines: localEngineStatus() });
    });

    register(`${PREFIX}/local-engine/start`, async (request, response) => {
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
      const model = typeof body?.model === 'string' ? body.model.trim() : '';
      if (model === '') {
        sendJson(response, 400, { ok: false, error: '缺少模型 id（分类/文件夹）' });
        return;
      }
      try {
        const result = await startLocalEngine({
          modelId: model,
          modelsRoot: typeof body?.root === 'string' ? body.root.trim() : deps.config.localModelsRoot,
          defaultBinary: deps.config.localLlamaServer,
        });
        if (!result.ok) {
          sendJson(response, 200, {
            ok: false,
            stale: result.stale === true,
            error: result.error,
            engine: result.engine ?? null,
            engines: localEngineStatus(),
          });
          return;
        }
        sendJson(response, 200, {
          ok: true,
          endpoint: result.endpoint,
          engine: result.engine,
          engines: localEngineStatus(),
        });
      } catch (error) {
        sendJson(response, 500, { ok: false, error: String(errorMessage(error)), engines: localEngineStatus() });
      }
    });

    register(`${PREFIX}/local-engine/stop`, async (request, response) => {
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
      const model = typeof body?.model === 'string' ? body.model.trim() : '';
      try {
        // The user clicked stop: cancel an in-flight load immediately instead
        // of making them wait for a multi-second model load to finish.
        const result = await stopLocalEngine(model, { cancelStart: true });
        sendJson(response, 200, { ...result, engines: localEngineStatus() });
      } catch (error) {
        sendJson(response, 500, { ok: false, error: String(errorMessage(error)), engines: localEngineStatus() });
      }
    });

    register(`${PREFIX}/local-engine/config`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      const model = typeof body?.model === 'string' ? body.model.trim() : '';
      if (model === '') {
        sendJson(response, 400, { ok: false, error: '缺少模型 id（分类/文件夹）' });
        return;
      }
      const result = updateModelConfig({
        modelId: model,
        modelsRoot: typeof body?.root === 'string' ? body.root.trim() : deps.config.localModelsRoot,
        kind: body?.kind,
        modelPath: body?.modelPath,
        ctxSize: body?.ctxSize,
        port: body?.port,
        pooling: body?.pooling,
        startupTimeoutMs: body?.startupTimeoutMs,
        binary: body?.binary,
        extraArgs: body?.extraArgs,
      });
      if (result.ok !== true) {
        sendJson(response, 400, { ok: false, error: result.error });
        return;
      }
      resetLocalModelsCache();
      appendAudit(deps.registryDir, {
        action: 'local-engine.config',
        root: result.model,
        detail: `ctxSize=${result.ctxSize} port=${result.port} modelPath=${result.modelPath}`,
      });
      sendJson(response, 200, { ok: true, ...result, localModels: listLocalModelsCached('', 5000, deps.config.localModelsRoot) });
    });

    register(`${PREFIX}/config`, async (request, response) => {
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
      const body = await readJson(request) ?? {};
      const current = deps.config ?? {};
      /**
       * @param {any} raw
       * @param {any} existing
       */
      const mergeSecret = (raw, existing) => {
        if (raw === undefined) return existing ?? '';
        if (typeof raw !== 'string') return null;
        if (raw === '') return existing ?? '';
        const text = raw.trim();
        if (text === '-') return '';
        return text.slice(0, 500);
      };
      // One validator for the panel and the loader: DEFAULTS/Config owns the
      // types and bounds. This route only merges the form and keeps the
      // write-only secrets (empty keeps the stored value, "-" clears it).
      /** @type {Record<string, any>} */
      const patch = {};
      for (const key of Object.keys(DEFAULTS)) {
        if (key === 'root' || key === 'directoryName') continue;
        if (body?.[key] !== undefined) patch[key] = body[key];
      }
      if (typeof body?.root === 'string') patch.root = body.root.trim();
      if (typeof body?.directoryName === 'string') patch.directoryName = body.directoryName.trim();
      patch.mcpToken = mergeSecret(body?.mcpToken, current.mcpToken);
      patch.externalApiKey = mergeSecret(body?.externalApiKey, current.externalApiKey);
      patch.externalEmbedApiKey = mergeSecret(body?.externalEmbedApiKey, current.externalEmbedApiKey);
      patch.externalRerankApiKey = mergeSecret(body?.externalRerankApiKey, current.externalRerankApiKey);
      if ([patch.mcpToken, patch.externalApiKey, patch.externalEmbedApiKey, patch.externalRerankApiKey]
        .some((value) => value === null)) {
        sendJson(response, 400, { ok: false, error: '密钥字段必须是字符串（空字符串保留原值，- 表示清除）' });
        return;
      }
      // Legacy clients still send only the boolean mount flag or ragMode.
      // Translate them to the canonical retrievalMode before validation; an
      // explicit retrievalMode wins.
      if (body?.retrievalMode === undefined) {
        if (body?.ragMode !== undefined) {
          patch.retrievalMode = body.ragMode;
        } else if (body?.ragMount !== undefined) {
          patch.retrievalMode = body.ragMount === true ? 'hybrid' : 'local';
        }
      }
      const validated = validateConfig({ ...current, ...patch });
      if (validated.ok !== true) {
        sendJson(response, 400, {
          ok: false,
          error: validated.issues?.[0]?.message ?? '配置不合法',
          issues: validated.issues,
        });
        return;
      }
      const resolved = validated.value;
      // A blank secret means "keep the stored key", but only for the endpoint
      // that key was entered for. Reusing it after the origin changes would
      // send provider A's Authorization header to provider B. Compare the
      // effective endpoint (including embed/rerank falling back to the main
      // URL) and reject the save when a retained key would cross origins.
      const endpointOrigin = (/** @type {any} */ value) => {
        const text = String(value ?? '').trim();
        try {
          return new URL(text).origin;
        } catch {
          // An unparsable endpoint cannot be attributed to a known server;
          // compare the raw text so changing it still cannot retain a key.
          return text.toLowerCase();
        }
      };
      const keyBindings = [
        {
          label: '主地址', field: 'externalApiKey', raw: body?.externalApiKey,
          oldBase: current.externalBaseUrl,
          newBase: resolved.externalBaseUrl,
          oldKey: current.externalApiKey,
          newKey: resolved.externalApiKey,
        },
        {
          label: 'Embedding 地址', field: 'externalEmbedApiKey', raw: body?.externalEmbedApiKey,
          oldBase: current.externalEmbedBaseUrl || current.externalBaseUrl,
          newBase: resolved.externalEmbedBaseUrl || resolved.externalBaseUrl,
          oldKey: current.externalEmbedApiKey || current.externalApiKey,
          newKey: resolved.externalEmbedApiKey || resolved.externalApiKey,
        },
        {
          label: 'Rerank 地址', field: 'externalRerankApiKey', raw: body?.externalRerankApiKey,
          oldBase: current.externalRerankBaseUrl || current.externalBaseUrl,
          newBase: resolved.externalRerankBaseUrl || resolved.externalBaseUrl,
          oldKey: current.externalRerankApiKey || current.externalApiKey,
          newKey: resolved.externalRerankApiKey || resolved.externalApiKey,
        },
      ];
      for (const binding of keyBindings) {
        const supplied = typeof binding.raw === 'string'
          ? binding.raw.trim()
          : '';
        // "-" clears the layer key, but a layer with an empty key inherits the
        // main key. Clearing an embed/rerank key while the inherited main key
        // belongs to another origin would still send that key cross-origin.
        if (supplied === '-' && binding.field !== 'externalApiKey') {
          const inherited = String(resolved.externalApiKey ?? '').trim();
          const target = String(binding.newBase ?? '').trim();
          if (inherited !== '' && target !== ''
            && endpointOrigin(target) !== endpointOrigin(resolved.externalBaseUrl)) {
            sendJson(response, 400, {
              ok: false,
              error: `${binding.label}换到了「${endpointOrigin(binding.newBase) || '未设置'}」，`
                + `清除 ${binding.field} 后会回退到主 Key；主 Key 属于另一个地址，`
                + '不能跟着发送。请填入这一层自己的 Key，或同时清除/更换主 Key。',
            });
            return;
          }
          continue;
        }
        // An explicitly supplied key is the user's decision; only a retained
        // key needs the origin check.
        if (supplied !== '' && supplied !== '-') continue;
        const oldKey = String(binding.oldKey ?? '').trim();
        const newKey = String(binding.newKey ?? '').trim();
        if (oldKey === '' || newKey !== oldKey) continue;
        // Disabling the endpoint sends nothing; the retained key can stay
        // dormant and is checked again when an address is entered.
        if (String(binding.newBase ?? '').trim() === '') continue;
        const oldOrigin = endpointOrigin(binding.oldBase);
        const newOrigin = endpointOrigin(binding.newBase);
        if (oldOrigin === newOrigin) continue;
        sendJson(response, 400, {
          ok: false,
          error: `${binding.label}从「${oldOrigin || '未设置'}」换到了「${newOrigin || '未设置'}」，`
            + `但 ${binding.field} 留空会沿用旧 Key；为避免把旧地址的 Key 发给新地址，`
            + '请重新填写这个 Key；填 - 只清除本层，嵌入/重排仍可能回退到主 Key，'
            + '跨地址时请确认主 Key 不会跟着发送。',
        });
        return;
      }
      const { root, directoryName } = resolved;
      if (root !== '' && !path.isAbsolute(root)) {
        sendJson(response, 400, { ok: false, error: '记忆地址必须是绝对路径，或留空跟随项目' });
        return;
      }
      if (/^[\\/]{2}/.test(root)) {
        sendJson(response, 400, { ok: false, error: '记忆地址不能是 UNC/网络路径；请使用本机绝对路径' });
        return;
      }
      if (root.length > 1000 || root.includes('\0')) {
        sendJson(response, 400, { ok: false, error: '记忆地址不合法' });
        return;
      }
      if (directoryName === '' || directoryName.length > 100
        || directoryName === '.' || directoryName === '..' || /[/\\]/.test(directoryName)) {
        sendJson(response, 400, { ok: false, error: '目录名必须是单段名称（不含路径分隔符）' });
        return;
      }
      for (const [key, value] of [
        ['localModelsRoot', resolved.localModelsRoot],
        ['localLlamaServer', resolved.localLlamaServer],
      ]) {
        if (value.length > 2000 || value.includes('\0')) {
          sendJson(response, 400, { ok: false, error: `${key} 路径不合法` });
          return;
        }
        // A model root is always an absolute directory. The executable may be
        // a PATH command name (llama-server), otherwise it must be absolute.
        if (value !== '' && key === 'localModelsRoot' && !path.isAbsolute(value)) {
          sendJson(response, 400, { ok: false, error: '模型目录必须是绝对路径' });
          return;
        }
        if (value !== '' && key === 'localLlamaServer' && !path.isAbsolute(value)
          && /[/\\]/.test(value)) {
          sendJson(response, 400, { ok: false, error: 'llama-server 路径必须是绝对路径，或 PATH 上的命令名' });
          return;
        }
      }
      const effectiveRag = effectivePluginConfig(resolved);
      if (effectiveRag.ragMode !== 'local') {
        const models = ragModeStatus(effectiveRag, effectiveRag.ragMode);
        if (!models.ready) {
          sendJson(response, 400, {
            ok: false,
            error: `${effectiveRag.ragMode === 'embedding' ? 'Embedding 语义' : 'Embedding + Rerank'} 模式缺少：${models.missing.join('、')}`,
          });
          return;
        }
      }
      for (const [name, value] of [
        ['externalEmbedBaseUrl', resolved.externalEmbedBaseUrl],
        ['externalRerankBaseUrl', resolved.externalRerankBaseUrl],
      ]) {
        if (value === '') continue;
        let parsed;
        try {
          parsed = new URL(value);
        } catch {
          parsed = null;
        }
        if (parsed === null || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
          sendJson(response, 400, { ok: false, error: `${name} 必须是 http(s) URL，或留空沿用主地址` });
          return;
        }
      }
      if (!deps.editor || typeof deps.editor.edit !== 'function' || !deps.entry) {
        sendJson(response, 503, { ok: false, error: '当前运行环境不允许从面板保存配置' });
        return;
      }

      try {
        const mergeExisting = /** @type {(existing: any) => any} */ ((existing) => ({
          ...(existing ?? {}),
          ...resolved,
        }));
        await deps.editor.edit(deps.entry, mergeExisting);
      } catch (error) {
        sendJson(response, 500, { ok: false, error: `保存配置失败：${errorMessage(error)}` });
        return;
      }
      configureWorkerMode(resolved.workerMode);
      appendAudit(deps.registryDir, { action: 'config.save', root, detail: directoryName });
      // A path change must show up on the next model scan, not after the 5s
      // cache TTL. Other config saves are harmless to reset here too.
      resetLocalModelsCache();
      // Never echo the write-only secrets. `validateConfig` returns the full
      // effective config; returning it here sent API keys and a custom MCP
      // bearer token back to the browser after any config save.
      const saved = { ...resolved };
      delete saved.externalApiKey;
      delete saved.externalEmbedApiKey;
      delete saved.externalRerankApiKey;
      delete saved.mcpToken;
      sendJson(response, 200, { ok: true, saved });
    });
}
