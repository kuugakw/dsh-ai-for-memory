import { errorMessage } from './errors.js';
/**
 * MCP egress: expose the memory store to other MCP clients over the DSH Web
 * server's loopback HTTP listener.
 *
 * The transport is stateless Streamable HTTP JSON-RPC: POST a single request (or
 * a batch) and receive JSON. No DSH agent or browser session is required, so
 * Claude Desktop / Cursor / a local script can read the same knowledge base.
 *
 * Security: the transport itself has no authentication. This build generates a
 * per-install bearer token by default (`mcp-token.js`); if no token is present
 * or configured, any local process that can reach the loopback port can read
 * the whole knowledge base and write the shared layer. That is acceptable only
 * because DSH binds 127.0.0.1. Set `mcpToken` when the listener is reachable
 * through a local reverse proxy; never expose it on a public interface.
 *
 * Tools are intentionally a small, explicit surface:
 *   aim_roots, aim_search, aim_related, aim_remember, aim_relate, aim_status,
 *   aim_context_list, aim_context_restore
 *
 * `aim_context_restore` returns the archived text; it does not inject anything
 * into a live DSH conversation.
 */

import { samePath } from './registry.js';
import { validateArgumentsMessage } from './schema.js';
import { packageVersion } from './version.js';

export const MCP_PATH = '/ai-for-memory/mcp';

const PROTOCOL_VERSIONS = Object.freeze(['2024-11-05', '2025-03-26', '2025-06-18']);
const LATEST_PROTOCOL = '2025-06-18';

const ROOT_PROPERTY = Object.freeze({
  type: 'string',
  description: '必填：已登记的记忆根目录。先调用 aim_roots 获取列表；MCP 不会猜测默认根。',
});

const READ_ONLY = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

const WRITE_ONLY = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
});

const TOOL_DEFS = Object.freeze([
  {
    name: 'aim_roots',
    description: '列出 AI for Memory 已登记的记忆根目录，供后续工具选择 root。',
    annotations: READ_ONLY,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'aim_search',
    description: '检索 AI for Memory 知识库（默认跨对话 + 共享层），返回带出处和置信度的条目。',
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索词或自然语言问题。' },
        root: ROOT_PROPERTY,
        scope: { type: 'string', enum: ['all', 'session', 'shared'], description: '默认 all。' },
        category: { type: 'string', description: '只检索某个知识分类。' },
        top_k: { type: 'integer', minimum: 1, maximum: 50, description: '返回条数，默认 5。' },
        mode: { type: 'string', enum: ['bm25', 'vector', 'hybrid'], description: '检索模式。' },
        route: { type: 'string', enum: ['auto', 'sql', 'vector', 'hybrid'], description: '查询路由。' },
      },
      required: ['query', 'root'],
      additionalProperties: false,
    },
  },
  {
    name: 'aim_related',
    description: '知识联想：从知识、概念或主题出发，沿显式关系和标签/词面关联返回相关知识、概念、关系路径与证据。',
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        root: ROOT_PROPERTY,
        doc_id: { type: 'string', description: '起点知识 id，支持唯一前缀。' },
        concept: { type: 'string', description: '起点概念 id、名称或别名。' },
        query: { type: 'string', description: '起点主题或问题；用本地检索取前几条作为起点。' },
        scope: { type: 'string', enum: ['all', 'session', 'shared'], description: '默认 all。' },
        category: { type: 'string', description: '只返回该知识分类的关联结果。' },
        depth: { type: 'integer', minimum: 1, maximum: 4, description: '关系跳数，默认 3。' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回条数，默认 10。' },
        include_auto: { type: 'boolean', description: '是否包含基于共同标签/词面/出处的自动关联。' },
      },
      required: ['root'],
      additionalProperties: false,
    },
  },
  {
    name: 'aim_relate',
    description: '创建或更新一条知识关联；MCP 写入固定进共享层，关系默认待确认。to/from 可用概念:名称 自动创建概念。',
    annotations: WRITE_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        root: ROOT_PROPERTY,
        from: { type: 'string', description: '起点 doc_id 或 concept:名称。' },
        to: { type: 'string', description: '终点 doc_id 或 concept:名称。' },
        type: {
          type: 'string',
          enum: ['related_to', 'part_of', 'depends_on', 'causes', 'contradicts', 'supersedes', 'example_of', 'sibling_of'],
          description: '关系类型，默认 related_to。',
        },
        weight: { type: 'number', minimum: 0, maximum: 1, description: '关系权重 0~1。' },
        evidence: { type: 'array', items: { type: 'string' }, description: '关系证据。' },
      },
      required: ['root', 'from', 'to'],
      additionalProperties: false,
    },
  },
  {
    name: 'aim_remember',
    description: '向共享知识库写入一条一句式结论。MCP 写入固定进共享层，避免落到临时会话。',
    annotations: WRITE_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '一条可复用的结论。' },
        root: ROOT_PROPERTY,
        category: { type: 'string', description: '知识分类，默认 project_facts。' },
        tags: { type: 'array', items: { type: 'string' }, description: '最多 8 个标签。' },
        url: { type: 'string', description: '出处链接。' },
        doc_id: { type: 'string', description: '可自定义稳定 id。' },
        confidence: { type: 'number', description: '0~1，默认 0.8。' },
      },
      required: ['text', 'root'],
      additionalProperties: false,
    },
  },
  {
    name: 'aim_status',
    description: '查看一个记忆根目录的分层统计（过程记录、归档、快照、知识、上下文）。',
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: { root: ROOT_PROPERTY },
      required: ['root'],
      additionalProperties: false,
    },
  },
  {
    name: 'aim_context_list',
    description: '列出上下文存档（可按本对话/共享/全部范围筛选），用于找到可恢复的 context_id。',
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        root: ROOT_PROPERTY,
        scope: { type: 'string', enum: ['all', 'session', 'shared'], description: '默认 all。' },
      },
      required: ['root'],
      additionalProperties: false,
    },
  },
  {
    name: 'aim_context_restore',
    description: '按 context_id 读取上下文存档并返回文本；只返回内容，不注入任何在线对话。',
    annotations: READ_ONLY,
    inputSchema: {
      type: 'object',
      properties: {
        context_id: { type: 'string', description: '存档 id（支持 id 前缀）。' },
        root: ROOT_PROPERTY,
      },
      required: ['context_id', 'root'],
      additionalProperties: false,
    },
  },
]);

/**
 * @param {any} id
 * @param {number} code
 * @param {string} message
 */
function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

/**
 * @param {any} text
 * @param {boolean} [isError]
 */
function textResult(text, isError = false) {
  return { content: [{ type: 'text', text: String(text ?? '') }], isError };
}

/** @param {any} deps */
function listRoots(deps) {
  const rows = typeof deps?.listRoots === 'function' ? deps.listRoots() : [];
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => row && typeof row.root === 'string' && row.root !== '')
    .map((row) => ({
      root: row.root,
      workspace: row.workspace ?? null,
      label: row.label || row.root,
      fixed: row.fixed === true,
      updatedAt: row.updatedAt ?? '',
    }));
}

/** @param {any[]} roots */
function rootChoices(roots) {
  const shown = roots.slice(0, 8).map((row) => row.root);
  return shown.join('、') + (roots.length > shown.length ? `…（共 ${roots.length} 个，调用 aim_roots 查看全部）` : '');
}

/**
 * @param {any} deps
 * @param {any} requested
 */
function pickRoot(deps, requested) {
  const roots = listRoots(deps);
  if (roots.length === 0) throw new Error('还没有已登记的记忆根目录；先在 DSH 里使用一次 AI for Memory。');
  const wanted = typeof requested === 'string' ? requested.trim() : '';
  if (wanted === '') {
    throw new Error(`必须显式提供 root。先调用 aim_roots 获取列表；可选：${rootChoices(roots)}`);
  }
  const match = roots.find((row) => samePath(row.root, wanted))
    ?? roots.find((row) => typeof row.workspace === 'string' && samePath(row.workspace, wanted));
  if (!match) {
    throw new Error(`没有登记这个记忆根目录：${wanted}。可选：${rootChoices(roots)}`);
  }
  return match;
}

/**
 * @param {string} name
 * @param {any} args
 * @param {any} deps
 */
async function callTool(name, args, deps) {
  if (name === 'aim_roots') {
    return JSON.stringify({ roots: listRoots(deps) }, null, 2);
  }
  if (typeof deps?.runTool !== 'function') throw new Error('当前运行环境没有可调用的记忆工具。');
  const row = pickRoot(deps, args?.root);
  const target = { root: row.root, workspace: row.workspace ?? row.root };
  const clean = { ...args };
  delete clean.root;

  if (name === 'aim_search') {
    return deps.runTool('aim_search', clean, target);
  }
  if (name === 'aim_related') {
    return deps.runTool('aim_related', clean, target);
  }
  if (name === 'aim_relate') {
    return deps.runTool('aim_memory', {
      action: 'relate',
      from: clean.from,
      to: clean.to,
      relation: clean.type,
      ...(clean.weight !== undefined ? { weight: clean.weight } : {}),
      ...(Array.isArray(clean.evidence) ? { evidence: clean.evidence } : {}),
      scope: 'shared',
      source: 'mcp',
    }, target);
  }
  if (name === 'aim_remember') {
    return deps.runTool('aim_memory', {
      ...clean,
      action: 'remember',
      scope: 'shared',
      category: clean.category || 'project_facts',
      // MCP is a separate writer path; keep it auditable without pretending it
      // came from a DSH conversation.
      source: 'mcp',
    }, target);
  }
  if (name === 'aim_status') {
    return deps.runTool('aim_memory', { action: 'status' }, target);
  }
  if (name === 'aim_context_list') {
    return deps.runTool('aim_context', { action: 'list', scope: clean.scope || 'all' }, target);
  }
  if (name === 'aim_context_restore') {
    return deps.runTool('aim_context', {
      action: 'restore',
      context_id: clean.context_id,
      scope: 'all',
    }, target);
  }
  throw Object.assign(new Error(`未知的 MCP 工具：${name}`), { code: -32602 });
}

/**
 * Hard cap on one JSON-RPC batch. A batch is fanned out with `Promise.all`, so
 * an unbounded array turns one HTTP request into hundreds of concurrent
 * `aim_search` calls (each holding the MCP token) and can starve the host.
 */
export const MCP_MAX_BATCH = 20;

/**
 * Handle one JSON-RPC message or a batch.
 *
 * @param {any} message
 * @param {any} [deps]
 * @returns {Promise<object|Array<any>|null>} a response, a batch response, or null for
 *   notifications (which must not be answered).
 */
export async function handleMcpMessage(message, deps = /** @type {any} */ ({})) {
  if (Array.isArray(message)) {
    if (message.length === 0) return rpcError(null, -32600, 'JSON-RPC 批次为空');
    if (message.length > MCP_MAX_BATCH) {
      return rpcError(null, -32600, `JSON-RPC 批次最多 ${MCP_MAX_BATCH} 条`);
    }
    const replies = (await Promise.all(message.map((item) => (
      // JSON-RPC forbids nested batches; treating one as a request would recurse
      // and multiply the per-batch budget.
      Array.isArray(item)
        ? rpcError(null, -32600, 'JSON-RPC 批次不能嵌套')
        : handleMcpMessage(item, deps)
    )))).filter((reply) => reply !== null);
    return replies.length === 0 ? null : replies;
  }
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return rpcError(null, -32600, 'JSON-RPC 请求必须是对象');
  }
  if (message.jsonrpc !== '2.0') return rpcError(message.id, -32600, 'jsonrpc 必须是 2.0');
  if (typeof message.method !== 'string' || message.method === '') {
    return rpcError(message.id, -32600, '缺少 method');
  }
  const hasId = Object.hasOwn(message, 'id') && message.id !== undefined;
  const id = hasId ? message.id : null;

  try {
    if (message.method === 'initialize') {
      const requested = message.params?.protocolVersion;
      const protocolVersion = PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'ai-for-memory', version: deps.version || packageVersion() },
          instructions: 'AI for Memory：可以检索知识库、写入共享知识、查看统计和上下文存档。'
            + '先调用 aim_roots 选择记忆根目录；aim_context_restore 只返回文本，不会注入 DSH 对话。',
        },
      };
    }
    if (message.method === 'notifications/initialized' || message.method === 'notifications/cancelled') {
      return null;
    }
    if (message.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (message.method === 'tools/list') {
      const allowed = Array.isArray(deps.allowedTools) ? new Set(deps.allowedTools) : null;
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: allowed ? TOOL_DEFS.filter((tool) => allowed.has(tool.name)) : TOOL_DEFS },
      };
    }
    if (message.method === 'resources/list') {
      return { jsonrpc: '2.0', id, result: { resources: [] } };
    }
    if (message.method === 'prompts/list') {
      return { jsonrpc: '2.0', id, result: { prompts: [] } };
    }
    if (message.method === 'tools/call') {
      // A notification must not execute side-effecting tools. JSON-RPC has no
      // response for a notification, so return null without calling runTool.
      if (!hasId) return null;
      const name = message.params?.name;
      if (typeof name !== 'string' || name === '') {
        return rpcError(id, -32602, 'tools/call 缺少 name');
      }
      const toolDef = TOOL_DEFS.find((tool) => tool.name === name);
      if (!toolDef) {
        return rpcError(id, -32602, `未知工具：${name}`);
      }
      if (Array.isArray(deps.allowedTools) && !deps.allowedTools.includes(name)) {
        return rpcError(id, -32602, `MCP 未授权工具：${name}`);
      }
      const args = message.params?.arguments && typeof message.params.arguments === 'object'
        && !Array.isArray(message.params.arguments)
        ? message.params.arguments
        : {};
      // Missing `root` is a routing error with a helpful message from the MCP
      // layer itself (it lists the registered roots), so validates types and the
      // other required fields here but leaves root to that check.
      const declaredRequired = Array.isArray(toolDef.inputSchema.required)
        ? toolDef.inputSchema.required.filter((key) => key !== 'root') : [];
      const checkSchema = { ...toolDef.inputSchema, required: declaredRequired };
      const invalid = validateArgumentsMessage(checkSchema, args, `MCP 工具 ${name} 参数`);
      if (invalid !== '') return rpcError(id, -32602, invalid);
      try {
        const output = await callTool(name, args, deps);
        return { jsonrpc: '2.0', id, result: textResult(output) };
      } catch (error) {
        return { jsonrpc: '2.0', id, result: textResult(`错误：${errorMessage(error)}`, true) };
      }
    }
    return rpcError(id, -32601, `未知方法：${message.method}`);
  } catch (error) {
    if (!hasId) return null;
    return rpcError(id, -32603, String(errorMessage(error)));
  }
}

export function mcpToolNames() {
  return TOOL_DEFS.map((tool) => tool.name);
}
