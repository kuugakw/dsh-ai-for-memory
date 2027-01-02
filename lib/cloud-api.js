// @ts-check
/**
 * Cloud model APIs for the DSH host, not for this plugin's retrieval models.
 *
 * DSH already owns the `llm-pi-ai` adapter. This module only edits that
 * adapter's `providers` map through `configEditor`, and stores the API key in
 * DSH's credential store as the route's `apiKeyEnv` reference. It does not
 * implement another model adapter and never writes the profile patch directly.
 */

import { readCloudLimits, removeProviderLimits, saveModelLimit } from './cloud-rate-limit.js';
import { checkPublicTarget } from './net-guard.js';

const PI_AI_ENTRY = '@deepseek-ai/dsh-llm-pi-ai';
const PROVIDER_ID = /^[a-z0-9][a-z0-9-]*$/;
const API_PROTOCOLS = new Set([
  'openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai',
]);

/** A model catalogue is metadata, not a download: never buffer an unbounded body. */
export const MAX_CLOUD_MODELS_RESPONSE_BYTES = 2 * 1024 * 1024;

/**
 * Parse a JSON response with a byte ceiling.
 *
 * `response.json()` buffers whatever the endpoint sends, and a malicious
 * endpoint can stream forever. Consume the stream with a running total and
 * abort as soon as the cap is crossed. Test doubles that only implement
 * `json()` remain supported, but a declared Content-Length over the cap is
 * rejected before that call.
 *
 * @param {any} response
 * @param {number} maxBytes
 * @returns {Promise<{ok: true, value: any} | {ok: false, error: string}>}
 */
async function readBoundedJson(response, maxBytes) {
  const declared = Number(response?.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, error: `响应体过大（${declared} 字节，上限 ${maxBytes}）` };
  }
  let text;
  if (response?.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            try { await reader.cancel(); } catch { /* best effort */ }
            return { ok: false, error: `响应体超过上限 ${maxBytes} 字节` };
          }
          chunks.push(Buffer.from(value));
        }
      }
      text = Buffer.concat(chunks).toString('utf8');
    } finally {
      try { reader.releaseLock(); } catch { /* best effort */ }
    }
  } else if (typeof response?.arrayBuffer === 'function') {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxBytes) {
      return { ok: false, error: `响应体超过上限 ${maxBytes} 字节` };
    }
    text = Buffer.from(buffer).toString('utf8');
  } else if (typeof response?.text === 'function') {
    text = String(await response.text());
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      return { ok: false, error: `响应体超过上限 ${maxBytes} 字节` };
    }
  } else if (typeof response?.json === 'function') {
    // Legacy test double: no body stream to bound, so only the declared length
    // above can protect this path.
    try {
      const value = await response.json();
      // A test double has no stream, but still report an oversized value
      // instead of silently accepting a multi-megabyte catalogue.
      const bytes = Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
      if (bytes > maxBytes) return { ok: false, error: `响应体超过上限 ${maxBytes} 字节` };
      return { ok: true, value };
    } catch {
      return { ok: false, error: '响应不是 JSON' };
    }
  } else {
    return { ok: false, error: '响应无法读取' };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, error: '响应不是 JSON' };
  }
}

/**
 * The server identity a credential belongs to.
 *
 * A key is stored per provider route, but it only belongs to the origin it was
 * entered for: keeping `apiKeyEnv` while pointing `baseURL` at another origin
 * silently forwards the user's key to whoever controls that host. Path changes
 * are allowed (`/v1` → `/v2` stays the same server); scheme/host/port changes
 * are not, because they change who receives the `Authorization` header.
 *
 * @param {any} baseURL
 * @returns {string} empty when the value is not a usable URL
 */
function endpointKey(baseURL) {
  try {
    return new URL(String(baseURL ?? '').trim()).origin;
  } catch {
    return '';
  }
}

/** @param {any} entry */
function entryName(entry) {
  return String(entry?.options?.name ?? entry?.name ?? '');
}

/** @param {any} editor */
function piAiEntry(editor) {
  const rows = typeof editor?.configuration === 'function' ? editor.configuration() : [];
  const row = Array.isArray(rows)
    ? rows.find((item) => entryName(item?.entry) === PI_AI_ENTRY) ?? null
    : null;
  if (row !== null) return row;
  const entries = typeof editor?.entries === 'function' ? editor.entries() : [];
  const entry = Array.isArray(entries) ? entries.find((item) => entryName(item) === PI_AI_ENTRY) : null;
  return entry ? { entry, inherited: {}, override: {} } : null;
}

/**
 * Read one configured provider's base URL without exposing credentials.
 * Returns `''` when the editor has no llm-pi-ai entry or the provider is not
 * in that entry (for example a built-in provider route).
 * @param {any} editor
 * @param {string} providerId
 * @returns {string}
 */
export function providerBaseUrlFromEditor(editor, providerId) {
  const id = String(providerId ?? '').trim();
  if (id === '') return '';
  const row = piAiEntry(editor);
  if (!row) return '';
  const config = { ...(row.inherited ?? {}), ...(row.override ?? {}) };
  const providers = config?.providers && typeof config.providers === 'object' ? config.providers : {};
  const value = providers[id];
  if (!value || typeof value !== 'object') return '';
  const raw = typeof value.baseURL === 'string'
    ? value.baseURL
    : (typeof value.baseUrl === 'string' ? value.baseUrl : '');
  return raw.trim();
}

/** @param {any} ref @param {any} credentials */
async function credentialInfo(ref, credentials) {
  if (typeof ref !== 'string' || ref === '' || !credentials || typeof credentials.describe !== 'function') {
    return { configured: false, masked: '', writable: false };
  }
  try {
    const info = await credentials.describe(ref);
    return {
      configured: info?.configured === true,
      masked: typeof info?.masked === 'string' ? info.masked : '',
      writable: info?.writable === true,
    };
  } catch {
    return { configured: false, masked: '', writable: false };
  }
}

/** @param {string} id */
function credentialRefFor(id) {
  return `AIM_CLOUD_${id.replace(/[^a-z0-9]+/gi, '_').toUpperCase()}`;
}

/** @param {any} input @param {boolean} [requireModels] */
function normalizeProvider(input, requireModels = true) {
  const id = String(input?.provider ?? input?.id ?? '').trim().toLowerCase();
  if (!PROVIDER_ID.test(id)) throw new Error('provider 只能包含小写字母、数字和连字符');
  const baseURL = String(input?.base_url ?? input?.baseURL ?? '').trim();
  if (baseURL === '') throw new Error('缺少 base_url');
  let parsed;
  try { parsed = new URL(baseURL); } catch { throw new Error('base_url 不是合法 URL'); }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('base_url 只支持 http/https');
  }
  const api = String(input?.api ?? 'openai-completions').trim();
  if (!API_PROTOCOLS.has(api)) throw new Error(`不支持的 api 协议：${api}`);
  const displayName = String(input?.display_name ?? input?.displayName ?? id).trim() || id;
  const models = (Array.isArray(input?.models) ? input.models : [])
    .map((/** @type {any} */ item) => (typeof item === 'string' ? item : item?.id))
    .map((/** @type {any} */ item) => String(item ?? '').trim())
    .filter(Boolean);
  if (requireModels && models.length === 0) throw new Error('至少填写一个模型 id');
  return { id, baseURL, api, displayName, models: [...new Set(models)] };
}

/**
 * List the cloud providers configured in DSH's pi-ai adapter.
 * @param {{editor?: any, credentials?: any, registryDir?: string}} services
 */
export async function listCloudProviders(services = /** @type {any} */ ({})) {
  const editor = services.editor;
  if (!editor) throw new Error('当前 profile 没有 configEditor，无法读取 DSH 模型配置');
  const row = piAiEntry(editor);
  if (!row) return { available: false, providers: [], error: '当前 profile 没有挂载 llm-pi-ai' };
  const config = { ...(row.inherited ?? {}), ...(row.override ?? {}) };
  const providers = config?.providers && typeof config.providers === 'object' ? config.providers : {};
  const rows = [];
  for (const [id, value] of Object.entries(providers)) {
    if (!value || typeof value !== 'object') continue;
    const ref = typeof value.apiKeyEnv === 'string' ? value.apiKeyEnv : '';
    const keyInfo = await credentialInfo(ref, services.credentials);
    rows.push({
      provider: id,
      display_name: value.displayName ?? id,
      base_url: value.baseURL ?? '',
      api: value.api ?? 'openai-completions',
      models: Array.isArray(value.models) ? value.models.map((/** @type {any} */ model) => model?.id ?? model).filter(Boolean) : [],
      credential_ref: ref,
      has_key: keyInfo.configured,
      key_masked: keyInfo.masked,
    });
  }
  rows.sort((left, right) => String(left.provider).localeCompare(String(right.provider)));
  return { available: true, entry: PI_AI_ENTRY, providers: rows };
}

/**
 * The live Agent for the current panel request, if any.
 * @param {{agents?: any, agent?: any, sessionId?: string}} services
 */
function liveAgentFor(services) {
  if (services?.agent) return services.agent;
  const agents = services?.agents;
  if (!agents) return undefined;
  try {
    const sessionId = String(services?.sessionId ?? '').trim();
    if (sessionId !== '' && typeof agents.get === 'function') {
      const agent = agents.get(sessionId);
      if (agent) return agent;
    }
    if (typeof agents.currentInitiator === 'function') {
      const agent = agents.currentInitiator();
      if (agent) return agent;
    }
    if (typeof agents.list === 'function') {
      const list = agents.list();
      if (Array.isArray(list) && list.length > 0) return list[list.length - 1];
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Models exposed by DSH's own model bar, with this plugin's per-model limits.
 * `enabled` is false unless the user turned that exact model on.
 * @param {{llm?: any, agentDefaultModel?: any, agents?: any, agent?: any, sessionId?: string, registryDir?: string}} services
 */
export async function listDshModels(services = /** @type {any} */ ({})) {
  const llm = services.llm;
  if (!llm || typeof llm.listProviders !== 'function') {
    return { available: false, current: null, models: [], error: '当前 profile 没有 llm 服务' };
  }
  const limits = new Map(readCloudLimits(services.registryDir ?? '').models
    .map((row) => [`${row.provider}\u0000${row.model}`, row]));
  const rows = [];
  let providers;
  try { providers = llm.listProviders(); } catch { providers = []; }
  for (const provider of Array.isArray(providers) ? providers : []) {
    let models;
    try { models = await llm.listModels(provider.id); } catch { models = []; }
    for (const model of Array.isArray(models) ? models : []) {
      const limit = limits.get(`${provider.id}\u0000${model.id}`);
      rows.push({
        provider: provider.id,
        model: model.id,
        name: model.name ?? model.id,
        context_window: model.context?.contextWindow ?? 0,
        enabled: limit?.enabled === true,
        rpm: limit?.rpm ?? 0,
        rpd: limit?.rpd ?? 0,
        tpm: limit?.tpm ?? 0,
        tpd: limit?.tpd ?? 0,
        itpm: limit?.itpm ?? 0,
        otpm: limit?.otpm ?? 0,
        concurrency: limit?.concurrency ?? 0,
        qps: limit?.qps ?? 0,
        // The plugin-side override used for context-pressure decisions; 0 means
        // "use whatever DSH reports for this model".
        context_window_override: limit?.contextWindow ?? 0,
      });
      if (rows.length >= 500) break;
    }
    if (rows.length >= 500) break;
  }
  rows.sort((left, right) => `${left.provider}/${left.model}`.localeCompare(`${right.provider}/${right.model}`));
  let current = null;
  try {
    const agent = liveAgentFor(services);
    if (agent?.model && typeof agent.model.current === 'function') {
      current = agent.model.current() ?? null;
    }
  } catch {
    current = null;
  }
  if (!current) {
    try {
      if (services.agentDefaultModel && typeof services.agentDefaultModel.currentSelection === 'function') {
        current = services.agentDefaultModel.currentSelection();
      }
    } catch {
      current = null;
    }
  }
  return { available: true, current, models: rows };
}

/**
 * Read only the live/default selection; used for cheap two-way polling.
 * @param {{agents?: any, sessionId?: string, agentDefaultModel?: any}} services
 */
export function currentDshModel(services) {
  try {
    const agent = liveAgentFor(services);
    if (agent?.model && typeof agent.model.current === 'function') {
      const current = agent.model.current();
      if (current) return current;
    }
  } catch { /* fall through */ }
  try {
    if (services?.agentDefaultModel && typeof services.agentDefaultModel.currentSelection === 'function') {
      return services.agentDefaultModel.currentSelection();
    }
  } catch { /* unavailable */ }
  return null;
}

/**
 * Switch the DSH default model selection from the plugin panel/tool.
 * @param {{agent?: any, agents?: any, sessionId?: string, agentDefaultModel?: any, runtime?: any}} services
 * @param {any} input
 */
export async function selectDshModel(services, input) {
  const provider = String(input?.provider ?? '').trim();
  const model = String(input?.model ?? '').trim();
  if (provider === '' || model === '') throw new Error('provider 和 model 都必须提供');
  /** @type {any} */
  const next = { provider, model };
  if (typeof input?.reasoning_effort === 'string' && input.reasoning_effort !== '') {
    next.reasoningEffort = input.reasoning_effort;
  }
  // A live Agent owns the current session's selection. Changing that is an
  // in-memory operation and takes effect from the next unprepared step; it
  // must not rewrite the profile or wait for a Config reload.
  const agent = liveAgentFor(services);
  if (agent?.model && typeof agent.model.select === 'function') {
    let before = null;
    try {
      if (typeof agent.model.current === 'function') before = agent.model.current() ?? null;
    } catch { /* treat as an unknown previous selection */ }
    await agent.model.select(next);
    let current = next;
    try {
      if (typeof agent.model.current === 'function') current = agent.model.current() ?? next;
    } catch { /* keep submitted value */ }
    const changed = !before || before.provider !== provider || before.model !== model;
    const sessionId = String(services?.sessionId ?? agent?.session?.id ?? '').trim();
    if (changed && sessionId !== '' && services?.runtime) {
      if (!(services.runtime.modelSwitchHandoffs instanceof Set)) {
        services.runtime.modelSwitchHandoffs = new Set();
      }
      services.runtime.modelSwitchHandoffs.add(sessionId);
    }
    return { current, source: 'session', handoff: changed && sessionId !== '' };
  }
  // No live session: fall back to the deployment default. This path does
  // write the profile and is intentionally not used by the normal panel flow.
  const service = services?.agentDefaultModel;
  if (!service || typeof service.saveSelection !== 'function') {
    throw new Error('当前没有可用的会话模型或 agentDefaultModel，无法切换模型');
  }
  await service.saveSelection(next);
  return { current: next, source: 'default' };
}

/**
 * Save one exact model's rate-limit row. Disabled by default; turning it on is
 * the only way this model is ever delayed.
 * @param {{registryDir?: string}} services
 * @param {any} input
 */
export function saveModelRateLimit(services, input) {
  const provider = String(input?.provider ?? '').trim();
  const model = String(input?.model ?? '').trim();
  if (provider === '' || model === '') throw new Error('provider 和 model 都必须提供');
  /** @type {any} */
  const partial = { provider, model };
  if (input?.enabled !== undefined) partial.enabled = input.enabled === true;
  for (const key of ['rpm', 'rpd', 'tpm', 'tpd', 'itpm', 'otpm', 'concurrency', 'qps', 'context_window', 'contextWindow']) {
    if (input?.[key] !== undefined) partial[key] = input[key];
  }
  const saved = saveModelLimit(services?.registryDir ?? '', provider, model, partial);
  if (saved === null) throw new Error('无法保存模型限额：缺少注册目录');
  return {
    provider,
    model,
    enabled: saved.enabled,
    context_window: saved.contextWindow,
  };
}

/**
 * Create or update one cloud provider under `llm-pi-ai`.
 * @param {{editor?: any, credentials?: any, registryDir?: string}} services
 * @param {any} input
 * @param {{allowPrivate?: boolean, lookup?: (host: string, options: {all: true}) => Promise<any>}} [options]
 */
export async function saveCloudProvider(services, input, options = /** @type {any} */ ({})) {
  const editor = services?.editor;
  if (!editor) throw new Error('当前 profile 没有 configEditor，无法保存 DSH 模型配置');
  const row = piAiEntry(editor);
  if (!row) throw new Error('当前 profile 没有挂载 llm-pi-ai，无法添加云端模型');
  const provider = normalizeProvider(input);
  // Saving is reachable from the model-facing tool; unlike the panel, it must
  // not persist a provider that would send the next API key to a private or
  // metadata address. Do this before touching credentials or the profile.
  if (options.allowPrivate !== true) {
    const target = await checkPublicTarget(provider.baseURL, { lookup: options.lookup });
    if (target.ok !== true) {
      throw new Error(`拒绝保存该地址：${target.error}`);
    }
  }
  const key = typeof input?.api_key === 'string' ? input.api_key.trim() : '';
  const existing = row.override?.providers?.[provider.id] ?? row.inherited?.providers?.[provider.id];
  const credentialRef = existing?.apiKeyEnv
    || credentialRefFor(provider.id);
  // The credential reference belongs to the *endpoint* it was saved for, not to
  // the provider id alone. Reusing it while rewriting `baseURL` would send the
  // user's key to whichever host the new address names — and a model can call
  // this tool after reading a web page. Changing the address therefore requires
  // the key to be supplied again; the same applies when a leftover reference is
  // resurrected for a new provider with the same derived name.
  if (key === '') {
    const previousEndpoint = endpointKey(existing?.baseURL);
    const nextEndpoint = endpointKey(provider.baseURL);
    if (previousEndpoint !== nextEndpoint) {
      const stored = await credentialInfo(credentialRef, services.credentials);
      if (stored.configured) {
        throw new Error(`provider ${provider.id} 已保存 API Key（${credentialRef}），`
          + `但 base_url 将从「${String(existing?.baseURL ?? '未设置')}」变为「${provider.baseURL}」，换到了另一个服务器。`
          + '凭据绑定在保存时的地址上，换 scheme/host/端口必须先重新填写 api_key；'
          + '本次没有写入任何配置，原 Key 仍只对原地址有效。');
      }
    }
  }
  let previousKey = '';
  if (key !== '') {
    if (!services.credentials || typeof services.credentials.set !== 'function') {
      throw new Error('当前 profile 没有 credentials 服务，无法保存 API Key');
    }
    try {
      const resolved = typeof services.credentials.resolve === 'function'
        ? await services.credentials.resolve(credentialRef)
        : undefined;
      previousKey = typeof resolved?.value === 'string' ? resolved.value : '';
    } catch {
      previousKey = '';
    }
    await services.credentials.set(credentialRef, key);
  }
  const previous = existing && typeof existing === 'object' ? existing : {};
  const next = {
    ...previous,
    displayName: provider.displayName,
    api: provider.api,
    baseURL: provider.baseURL,
    apiKeyEnv: credentialRef,
    models: provider.models.map((id) => ({ ...(Array.isArray(previous.models)
      ? previous.models.find((/** @type {any} */ model) => model?.id === id) ?? {}
      : {}), id })),
  };
  try {
    await editor.edit(row.entry, (/** @type {any} */ current) => ({
      ...current,
      providers: { ...(current.providers ?? {}), [provider.id]: next },
    }));
  } catch (error) {
    if (key !== '') {
      try {
        if (previousKey !== '') await services.credentials?.set?.(credentialRef, previousKey);
        else await services.credentials?.unset?.(credentialRef);
      } catch { /* keep original error */ }
    }
    throw error;
  }
  return {
    provider: provider.id,
    credential_ref: credentialRef,
    has_key: key !== '' || (await credentialInfo(credentialRef, services.credentials)).configured,
  };
}

/**
 * Remove one provider from `llm-pi-ai` and drop its stored key.
 * @param {{editor?: any, credentials?: any, registryDir?: string}} services
 * @param {any} providerId
 */
export async function removeCloudProvider(services, providerId) {
  const editor = services?.editor;
  if (!editor) throw new Error('当前 profile 没有 configEditor，无法修改 DSH 模型配置');
  const row = piAiEntry(editor);
  if (!row) throw new Error('当前 profile 没有挂载 llm-pi-ai');
  const id = String(providerId ?? '').trim().toLowerCase();
  if (!PROVIDER_ID.test(id)) throw new Error('provider 不合法');
  const existing = row.override?.providers?.[id] ?? row.inherited?.providers?.[id];
  if (!existing) throw new Error(`没有找到云端 provider：${id}`);
  if (!row.override?.providers?.[id]) {
    throw new Error(`provider ${id} 来自 DSH 内置目录，不能在这里删除；请在 DSH 模型设置里停用`);
  }
  const ref = typeof existing.apiKeyEnv === 'string' ? existing.apiKeyEnv : '';
  await editor.edit(row.entry, (/** @type {any} */ current) => {
    const providers = { ...(current.providers ?? {}) };
    delete providers[id];
    return { ...current, providers };
  });
  if (ref !== '') {
    try { await services.credentials?.unset?.(ref); } catch { /* provider is already removed */ }
  }
  removeProviderLimits(services.registryDir ?? '', id);
  return { removed: id };
}

/**
 * Ask one draft endpoint which models it advertises.
 *
 * `base_url` here is attacker-reachable (a model can call the `test` action with
 * any string), so the target is checked before anything is dialled: only
 * http/https, never a loopback / RFC1918 / link-local / CGNAT / ULA address or
 * a name that resolves to one, and a redirect is refused instead of followed.
 * The panel passes `allowPrivate` because a human may point DSH at a local
 * OpenAI-compatible server; the tool path never does.
 *
 * @param {{provider?: string, base_url: string, api?: string, api_key?: string}} input
 * @param {any} [fetchImpl]
 * @param {{allowPrivate?: boolean, lookup?: (host: string, options: {all: true}) => Promise<any>}} [options]
 */
export async function probeCloudApi(input, fetchImpl = globalThis.fetch, options = /** @type {any} */ ({})) {
  const provider = normalizeProvider({ ...input, provider: input?.provider ?? 'probe' }, false);
  if (options.allowPrivate !== true) {
    const target = await checkPublicTarget(provider.baseURL, { lookup: options.lookup });
    if (target.ok !== true) {
      return { ok: false, error: `拒绝探测该地址：${target.error}` };
    }
  }
  const key = String(input?.api_key ?? '').trim();
  const url = `${provider.baseURL.replace(/\/+$/, '')}/models`;
  /** @type {Record<string, string>} */
  const headers = {};
  if (provider.api === 'anthropic-messages') {
    headers['anthropic-version'] = '2023-06-01';
    if (key !== '') headers['x-api-key'] = key;
  } else if (provider.api === 'google-generative-ai') {
    if (key !== '') headers['x-goog-api-key'] = key;
  } else if (key !== '') {
    headers.authorization = `Bearer ${key}`;
  }
  let response;
  try {
    response = await fetchImpl(url, {
      headers,
      // Never follow a redirect: an endpoint must not be able to bounce the
      // probe to another host and have its body read back through the tool.
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
    });
  } catch (error) {
    return { ok: false, error: `无法连接 ${url}：${error instanceof Error ? error.message : String(error)}` };
  }
  if (response.status >= 300 && response.status < 400) {
    return {
      ok: false,
      status: response.status,
      error: `${url} 返回重定向 HTTP ${response.status}，已拒绝跟随；请直接填写最终地址`,
    };
  }
  if (!response.ok) {
    return { ok: false, error: `${url} 返回 HTTP ${response.status}`, status: response.status };
  }
  const parsed = await readBoundedJson(response, MAX_CLOUD_MODELS_RESPONSE_BYTES);
  if (parsed.ok !== true) return { ok: false, error: parsed.error };
  const body = parsed.value;
  const list = Array.isArray(body?.data) ? body.data
    : Array.isArray(body?.models) ? body.models
      : [];
  const models = list
    .map((/** @type {any} */ item) => String(item?.id ?? item?.name ?? '').replace(/^models\//, ''))
    .filter(Boolean);
  return { ok: true, models: [...new Set(models)].slice(0, 200), count: models.length };
}
