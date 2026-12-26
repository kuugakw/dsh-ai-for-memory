/**
 * `aim_api`: manage DSH cloud model providers and per-model rate limits.
 *
 * Self-contained: it talks to the DSH services through `cloud-api.js` and only
 * needs the plugin config for the capability check. Kept out of tools.js like
 * the other single-surface tools.
 */

import { capabilityDenied } from './config.js';
import {
  listCloudProviders,
  listDshModels,
  probeCloudApi,
  removeCloudProvider,
  saveCloudProvider,
  saveModelRateLimit,
  selectDshModel,
} from './cloud-api.js';
import { TEXT_OUTPUT } from './tool-adapter.js';

/**
 * @param {any} config
 * @param {any} deps
 * @param {any} runtime
 * @returns {any} the model-facing tool definition
 */
export function createApiTool(config, deps, runtime) {
  return {
    name: 'aim_api',
    description: '管理 DSH 本体云端模型 API 与逐模型限额：list/models/save/remove/limits/select/test。',
    parameters: {
      action: {
        type: 'string',
        enum: ['list', 'models', 'save', 'remove', 'limits', 'select', 'test'],
        description: '动作，默认 list。',
      },
      provider: { type: 'string', description: 'provider id 或路由名。' },
      model: { type: 'string', description: '精确模型 id。' },
      display_name: { type: 'string', description: '显示名。' },
      base_url: { type: 'string', description: 'API 地址，如 https://x/v1。' },
      api: {
        type: 'string',
        enum: ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'],
        description: '协议，默认 openai-completions。',
      },
      models: {
        type: 'array',
        items: { type: 'string' },
        description: '模型 id；save 至少一个。',
      },
      api_key: { type: 'string', description: '可选 API Key。' },
      enabled: { type: 'boolean', description: 'limits：是否启用，默认 false。' },
      rpm: { type: 'number', description: '每分钟请求数。' },
      rpd: { type: 'number', description: '每日请求数。' },
      tpm: { type: 'number', description: '每分钟 Token（输入+输出）。' },
      tpd: { type: 'number', description: '每日 Token。' },
      itpm: { type: 'number', description: '每分钟输入 Token。' },
      otpm: { type: 'number', description: '每分钟输出 Token。' },
      concurrency: { type: 'number', description: '同时在飞请求数。' },
      qps: { type: 'number', description: '每秒请求数。' },
      context_window: {
        // The panel accepts `128k` / `1m`; the tool path uses the same parser,
        // so the schema must not reject the documented string form.
        type: ['number', 'string'],
        description: '该模型的上下文上限（tokens，支持 128k/1m）；0=跟随 DSH。只影响本插件判断上下文占用，不改变服务端上限。',
      },
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => false,
    /** @param {any} args */
    presentCall: (args) => ({
      card: 'generic',
      title: 'AI for Memory · cloud API',
      kind: 'config',
      rawInput: args,
    }),
    /** @param {any} args @param {any} exec */
    async execute(args, exec) {
      const action = typeof args?.action === 'string' ? args.action : 'list';
      const services = {
        editor: deps.getService?.('configEditor'),
        credentials: deps.getService?.('credentials'),
        registryDir: deps.registryDir,
        llm: deps.getService?.('llm'),
        agentDefaultModel: deps.getService?.('agentDefaultModel'),
        agents: deps.getService?.('agents'),
        agent: exec?.agent,
        sessionId: exec?.agent?.session?.id,
        runtime,
      };
      if (action === 'list') {
        const result = await listCloudProviders(services);
        if (result.available !== true) return result.error;
        if (result.providers.length === 0) {
          return 'DSH 还没有配置云端模型 API。用 aim_api action=save 添加，或在面板「API」页添加。';
        }
        return [
          `DSH 云端模型 API（${result.providers.length}）：`,
          ...result.providers.map((row) => `- ${row.provider}｜${row.display_name}｜${row.api}｜${row.base_url}`
            + `｜模型 ${row.models.length} 个${row.has_key ? '｜Key 已保存' : '｜无 Key'}`),
        ].join('\n');
      }
      if (action === 'models') {
        const result = await listDshModels(services);
        if (result.available !== true) return result.error;
        const current = result.current ? `${result.current.provider}/${result.current.model}` : '未选择';
        // `models` promises the DSH model list, not only the throttled subset.
        const rows = result.models.slice(0, 100);
        return [`当前 DSH 模型：${current}`, `已启用限额的模型：${result.models.filter((row) => row.enabled).length}`,
          ...rows.map((row) => `- ${row.provider}/${row.model}｜${row.enabled ? `RPM ${row.rpm || '不限'}｜TPM ${row.tpm || '不限'}` : '限额关闭'}`
            + (row.context_window_override > 0
              ? `｜上下文上限 ${row.context_window_override}`
              : (row.context_window > 0 ? `｜DSH 上下文 ${row.context_window}` : ''))),
          result.models.length > rows.length ? `… 其余 ${result.models.length - rows.length} 个模型未展开（最多显示 100 个）` : '']
          .filter((line) => line !== '').join('\n');
      }
      // Selecting a model writes DSH's profile/session configuration, so it
      // needs the same grant as save/remove. Checking after the select branch
      // let a caller change the model while capabilityApi was off.
      const denied = capabilityDenied(config, 'api');
      if (action === 'select') {
        if (denied !== '') return denied;
        const result = await selectDshModel(services, { provider: args?.provider, model: args?.model });
        return `已切换 DSH 模型：${result.current.provider}/${result.current.model}`;
      }
      if (action === 'test') {
        if (denied !== '') return denied;
        const result = await probeCloudApi({
          provider: args?.provider ?? 'probe',
          base_url: args?.base_url,
          api: args?.api,
          api_key: args?.api_key,
        });
        if (result.ok !== true) return `探测失败：${result.error}`;
        return `端点可用，发现 ${result.count} 个模型：${(result.models ?? []).slice(0, 30).join(', ')}`
          + ((result.models ?? []).length > 30 ? '…' : '');
      }
      if (denied !== '') return denied;
      if (action === 'limits') {
        /** @type {any} */
        const partial = { provider: args?.provider, model: args?.model };
        // A missing field must preserve the stored value, not reset it to 0.
        for (const key of ['enabled', 'rpm', 'rpd', 'tpm', 'tpd', 'itpm', 'otpm', 'concurrency', 'qps', 'context_window']) {
          if (args?.[key] !== undefined) partial[key] = args[key];
        }
        const result = saveModelRateLimit(services, partial);
        return `模型限额已保存：${result.provider}/${result.model}｜${result.enabled ? '开启' : '关闭'}`
          + (result.context_window > 0
            ? `｜上下文上限 ${result.context_window} tokens`
            : '｜上下文上限跟随 DSH');
      }
      if (action === 'save') {
        const result = await saveCloudProvider(services, {
          provider: args?.provider,
          display_name: args?.display_name,
          base_url: args?.base_url,
          api: args?.api,
          models: args?.models,
          api_key: args?.api_key,
        });
        return `已写入 DSH 云端模型：${result.provider}（${result.has_key ? 'Key 已保存' : '未设置 Key'}）。`
          + '\n保存后模型会出现在 DSH 的模型选择器；调用仍由 DSH 的 llm-pi-ai 适配器完成。';
      }
      if (action === 'remove') {
        const result = await removeCloudProvider(services, args?.provider);
        return `已从 DSH 移除云端模型：${result.removed}`;
      }
      throw new Error(`未知 action：${String(action)}`);
    },
  };
}
