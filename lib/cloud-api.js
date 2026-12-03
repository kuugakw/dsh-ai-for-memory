// @ts-check
/**
 * Cloud model APIs for the DSH host, not for this plugin's retrieval models.
 *
 * DSH already owns the `llm-pi-ai` adapter. This module only edits that
 * adapter's `providers` map through `configEditor`, and stores the API key in
 * DSH's credential store as the route's `apiKeyEnv` reference. It does not
 * implement another model adapter and never writes the profile patch directly.
 */

import { readCloudLimits, removeCloudLimit, saveCloudLimit } from './cloud-rate-limit.js';

const PI_AI_ENTRY = '@deepseek-ai/dsh-llm-pi-ai';
const PROVIDER_ID = /^[a-z0-9][a-z0-9-]*$/;
const API_PROTOCOLS = new Set([
  'openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai',
]);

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
  const limits = readCloudLimits(services.registryDir ?? '').providers;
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
      rpm: limits[id]?.rpm ?? 0,
      tpm: limits[id]?.tpm ?? 0,
    });
  }
  rows.sort((left, right) => String(left.provider).localeCompare(String(right.provider)));
  return { available: true, entry: PI_AI_ENTRY, providers: rows };
}

/**
 * Create or update one cloud provider under `llm-pi-ai`.
 * @param {{editor?: any, credentials?: any, registryDir?: string}} services
 * @param {any} input
 */
export async function saveCloudProvider(services, input) {
  const editor = services?.editor;
  if (!editor) throw new Error('当前 profile 没有 configEditor，无法保存 DSH 模型配置');
  const row = piAiEntry(editor);
  if (!row) throw new Error('当前 profile 没有挂载 llm-pi-ai，无法添加云端模型');
  const provider = normalizeProvider(input);
  const key = typeof input?.api_key === 'string' ? input.api_key.trim() : '';
  const existing = row.override?.providers?.[provider.id] ?? row.inherited?.providers?.[provider.id];
  const credentialRef = existing?.apiKeyEnv
    || credentialRefFor(provider.id);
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
  saveCloudLimit(services.registryDir ?? '', provider.id, {
    rpm: input?.rpm,
    tpm: input?.tpm,
  });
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
  removeCloudLimit(services.registryDir ?? '', id);
  return { removed: id };
}

/**
 * Ask one draft endpoint which models it advertises.
 * @param {{provider?: string, base_url: string, api?: string, api_key?: string}} input
 * @param {any} [fetchImpl]
 */
export async function probeCloudApi(input, fetchImpl = globalThis.fetch) {
  const provider = normalizeProvider({ ...input, provider: input?.provider ?? 'probe' }, false);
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
    response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(10000) });
  } catch (error) {
    return { ok: false, error: `无法连接 ${url}：${error instanceof Error ? error.message : String(error)}` };
  }
  if (!response.ok) {
    return { ok: false, error: `${url} 返回 HTTP ${response.status}`, status: response.status };
  }
  let body;
  try { body = await response.json(); } catch { return { ok: false, error: '响应不是 JSON' }; }
  const list = Array.isArray(body?.data) ? body.data
    : Array.isArray(body?.models) ? body.models
      : [];
  const models = list
    .map((/** @type {any} */ item) => String(item?.id ?? item?.name ?? '').replace(/^models\//, ''))
    .filter(Boolean);
  return { ok: true, models: [...new Set(models)].slice(0, 200), count: models.length };
}
