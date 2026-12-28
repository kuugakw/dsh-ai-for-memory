/**
 * `aim_ask`: call the configured OpenAI-compatible endpoint
 * (chat/embed/rerank/models/probe).
 *
 * Self-contained: it only talks to the configured endpoint through
 * `external.js` and does not read or write memory. Chat sources are numbered so
 * the model can cite `[n]`, and the trace tells the caller which sources were
 * actually cited.
 */

import {
  chat as externalChat,
  describeEndpoint,
  embed as externalEmbed,
  listModels as externalListModels,
  probe as externalProbe,
  rerank as externalRerank,
} from './external.js';
import { clip } from './text.js';
import { clearCitationHits } from './citations.js';
import {
  buildChatSourcePrompt,
  externalEndpointOf,
  formatChatTrace,
  normalizeChatSources,
} from './tool-format.js';

/**
 * @param {any} config
 * @param {any} deps
 * @param {any} runtime
 * @returns {any} the model-facing tool definition
 */
export function createAskTool(config, deps, runtime) {
  return {
    name: 'aim_ask',
    description:
      '调用插件配置的 OpenAI 兼容外部服务：chat/embed/rerank/models/probe。'
      + 'chat 可带 sources 并用 [n] 标注；只连配置地址，不写记忆。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['chat', 'embed', 'rerank', 'models', 'probe'],
        description: 'chat/embed/rerank/models/probe。',
      },
      prompt: { type: 'string', description: 'chat：单条输入。' },
      system: { type: 'string', description: 'chat：系统提示。' },
      messages: {
        type: 'array',
        items: { type: 'object', additionalProperties: true },
        description: 'chat：[{role,content}]，与 prompt 二选一。',
      },
      sources: {
        type: 'array',
        items: { type: 'object', additionalProperties: true },
        description: 'chat：来源 [{id?, text, url?}]；会编号并要求用 [n] 引用。',
      },
      temperature: { type: 'number', description: 'chat：0~2。' },
      max_tokens: { type: 'integer', description: 'chat：最大输出 token。' },
      json: { type: 'boolean', description: 'chat：要求 JSON 输出。' },
      text: { type: 'string', description: 'embed：单条文本。' },
      texts: {
        type: 'array',
        items: { type: 'string' },
        description: 'embed：多条文本，返回等量向量。',
      },
      query: { type: 'string', description: 'rerank：查询语句。' },
      documents: {
        type: 'array',
        items: { type: 'string' },
        description: 'rerank：候选文档，最多 64 条。',
      },
      top_n: { type: 'integer', description: 'rerank：返回前 N 条。' },
      deep: { type: 'boolean', description: 'probe：深探测 embed/rerank。' },
    },
    /** @param {any} args @param {any} exec */
    async execute(args, exec) {
      const endpoint = externalEndpointOf(config);
      const action = typeof args?.action === 'string' ? args.action : 'chat';

      if (action === 'probe') {
        const result = /** @type {any} */ (await externalProbe(endpoint, undefined, { deep: args?.deep === true }));
        const lines = [
          result.ok ? `外部模型可用：${result.detail}` : `外部模型不可用：${result.error}`,
          describeEndpoint(endpoint),
        ];
        if (result.capabilities) {
          /** @param {string} name */
          const cap = (name) => (result.capabilities[name].ok
            ? '可用'
            : `不可用（${result.capabilities[name].error}）`);
          lines.push(`embeddings：${cap('embeddings')}`, `rerank：${cap('rerank')}`);
        }
        return lines.join('\n');
      }

      if (action === 'models') {
        const result = /** @type {any} */ (await externalListModels(endpoint));
        if (!result.ok) return `列出模型失败：${result.error}`;
        if (result.models.length === 0) return `接口在线，但没有列出模型。\n${describeEndpoint(endpoint)}`;
        return `可用模型（${result.models.length}）：\n- ${result.models.join('\n- ')}\n${describeEndpoint(endpoint)}`;
      }

      if (action === 'embed') {
        const input = Array.isArray(args?.texts) && args.texts.length > 0 ? args.texts : args?.text;
        const result = await externalEmbed(endpoint, input);
        if (!result.ok) return `取向量失败：${result.error}`;
        const dimension = result.vectors[0]?.length ?? 0;
        const head = /** @type {any[]} */ (result.vectors[0] ?? []).slice(0, 6).map((value) => Number(value.toFixed(4)));
        return [
          `已取到 ${result.vectors.length} 个向量，维度 ${dimension}。`,
          head.length > 0 ? `首个向量前 6 维：${head.join(', ')}…` : '',
          `这批向量可以逐条存进 knowledge 的索引里，供之后的 RAG 检索。`,
          describeEndpoint(endpoint),
        ].filter(Boolean).join('\n');
      }

      if (action === 'rerank') {
        const documents = Array.isArray(args?.documents) ? args.documents.slice(0, 64) : [];
        const result = /** @type {any} */ (await externalRerank(endpoint, {
          query: args?.query,
          documents,
          topN: Number.isInteger(args?.top_n) ? args.top_n : documents.length,
        }));
        if (!result.ok) return `rerank 失败：${result.error}`;
        const rows = /** @type {any[]} */ (result.results).map((row, index) => {
          const score = Number(row.score);
          const shown = Number.isFinite(score) && score !== 0 && Math.abs(score) < 0.001
            ? score.toExponential(3)
            : (Number.isFinite(score) ? score.toFixed(4) : String(row.score));
          return `${index + 1}. 分数 ${shown}｜文档 #${row.index}：`
            + clip(String(documents[row.index] ?? ''), 120);
        });
        return [`rerank 排序（query：${clip(String(args?.query ?? ''), 80)}）：`, ...rows, describeEndpoint(endpoint)].join('\n');
      }

      if (action !== 'chat') throw new Error(`未知 action：${String(action)}`);
      const citationSession = String(exec?.agent?.session?.id ?? exec?.session?.id ?? '');
      const sources = normalizeChatSources(args?.sources);
      // Only an answer grounded in ask sources can introduce its own numeric
      // labels. A plain chat call must not discard the memory citation ledger.
      if (sources.length > 0 && citationSession !== '') clearCitationHits(runtime, citationSession);
      const sourcePrompt = buildChatSourcePrompt(sources, { json: args?.json === true });
      const system = [typeof args?.system === 'string' ? args.system : '', sourcePrompt]
        .filter((part) => part !== '').join('\n\n');
      let messages = args?.messages;
      if (sources.length > 0 && Array.isArray(messages) && messages.length > 0) {
        const copied = messages
          .filter((message) => message && typeof message.content === 'string')
          .map((message) => ({ ...message }));
        if (copied[0] && copied[0].role === 'system') {
          copied[0].content = `${sourcePrompt}\n\n${copied[0].content}`;
        } else {
          copied.unshift({ role: 'system', content: sourcePrompt });
        }
        messages = copied;
      }
      const inputText = Array.isArray(messages) && messages.length > 0
        ? messages.map((message) => `${message.role ?? 'user'}: ${message.content}`).join('\n')
        : `${system}\n${String(args?.prompt ?? '')}`;
      const result = await externalChat(endpoint, {
        messages,
        prompt: args?.prompt,
        system,
        temperature: args?.temperature,
        maxTokens: args?.max_tokens,
        json: args?.json === true,
      });
      if (!result.ok) return `调用外部模型失败：${result.error}`;
      const output = clip(result.text, 4000);
      const truncated = output.length < result.text.length;
      const cited = new Set();
      for (const match of result.text.matchAll(/\[(\d{1,2})\]|【(\d{1,2})】/g)) {
        const index = Number(match[1] ?? match[2]);
        if (index >= 1 && index <= sources.length) cited.add(index);
      }
      const sourceLines = sources.length > 0
        ? [`— 来源对照：传入 ${sources.length} 条，模型引用 ${cited.size} 条`]
          .concat(sources.map((source, index) => (
            `[${index + 1}] ${cited.has(index + 1) ? '✓ 已引用' : '· 未引用'}`
            + `｜${source.id}${source.url ? `｜${source.url}` : ''}`
          )))
        : [];
      return [
        output,
        '',
        formatChatTrace({ endpoint, result, inputText, output, truncated }),
        ...sourceLines,
      ].join('\n');
    },
  };
}
