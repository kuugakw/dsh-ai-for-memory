import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync, spawn } from 'node:child_process';
import { MemoryScopes, sessionKey } from '../lib/scopes.js';
import { summarizeTurnActivity } from '../lib/turn-activity.js';
import { chat, embed, listModels, normalizeExternal, probe, embedEndpoint, rerankEndpoint, buildRequest } from '../lib/external.js';
import { classifyRecord, extractFacts, parseCategoryReply, parseKnowledgeReply, parseSummaryReply, summarizeTurns } from '../lib/external-ops.js';

import { tokenize } from '../lib/retrieval.js';
import { CATEGORIES, SCHEMA_VERSION } from '../lib/util.js';
import { listLocalModels } from '../lib/model-catalog.js';
import { readLooseMeta, writeLooseMeta } from '../lib/model-meta.js';
import { listDshModels, probeCloudApi, saveCloudProvider, selectDshModel } from '../lib/cloud-api.js';
import { createCloudLimiter, estimateTokens, readCloudLimits, readModelContextWindow, readModelLimit, saveModelLimit } from '../lib/cloud-rate-limit.js';
import { checkPublicTarget, classifyAddress } from '../lib/net-guard.js';
import { ENGINE_OWNER, buildServerArgs, findModelFile, idleReleaseStillValid, localEngineStatus, missingLocalEngineKinds, resolveModel, restoreLocalEngines, startLocalEngine, stopAllLocalEngines, stopLocalEngine, turnMayClaimEngine, updateModelConfig } from '../lib/local-engine.js';
import { engineState } from '../lib/local-engine-base.js';
import { configuredEndpointBase, configuredEndpointIsDedicated, createEndpointGate } from '../lib/engine-gate.js';
import { commitSync, initSync, pullSync, pushSync, readSyncConfig, syncStatus, writeSyncConfig, parseGitRemote, probeHost } from '../lib/git-sync.js';
import { ensureMcpToken, mcpTokenPath } from '../lib/mcp-token.js';
import { splitSentenceDetails } from '../lib/knowledge.js';
import { readRoots } from '../lib/registry.js';
import { decodeSeqRanges, decodeZstdLog, DEFAULT_MAX_DECODED_BYTES, dshValidatorStatus, encodeSeqRanges, encodeZstdLog, formatRepairReport, formatScanReport, repairSessionLog, resolveSessionLogTarget, scanSessionLogs, scanZstdFrames, validateMessageShapes, validateSessionEvents, zstdAvailable as zstdSupported } from '../lib/session-repair.js';
import { apply, compileParameterSchema, Config, createTools, CORE_TOOL_NAMES, installContextManagement, normalizeConfig, selectTools, workspaceOf } from '../index.js';
import { drainContextMaintenance } from '../lib/context-management.js';
import { toRegistrableTool } from '../lib/tool-core.js';
import { featureRuntimeConfig } from '../lib/tool-names.js';
import { tempRoot, makeDirLink, restoreDshHome, localExternal, freePort, processAlive, fakeExec, fakeSession, zstdAvailable, writeSyntheticSessionLog, eventsWithMisplacedNotice, minimalGguf } from './helpers.mjs';

test('turn activity becomes one observed decision with tools, failures and files', () => {
  const events = [
    { type: 'turn/start', data: { turn: 7 } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '改一下配置' }] } },
    {
      type: 'assistant/message',
      data: {
        turn: 7,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"file_path":"src/config.ts"}' }] },
      },
    },
    {
      type: 'tool/result',
      data: { turn: 7, step: 1, message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: '内容' }] } },
    },
    {
      type: 'assistant/message',
      data: {
        turn: 7,
        step: 2,
        message: {
          role: 'assistant',
          content: [{ type: 'tool-call', id: 'c2', name: 'edit', arguments: { file_path: 'src/config.ts', old_string: 'a', new_string: 'b' } }],
        },
      },
    },
    {
      type: 'tool/result',
      data: {
        turn: 7,
        step: 2,
        isError: true,
        message: { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: 'Error: permission denied' }] },
      },
    },
    { type: 'turn/end', data: { turn: 7 } },
  ];
  const record = summarizeTurnActivity(events, 'session-activity', 7);
  assert.equal(record.kind, 'turn-activity');
  assert.equal(record.outcome, 'observed');
  assert.equal(record.reviewed, false);
  assert.equal(record.risk_level, 'medium');
  assert.match(record.decision, /第 7 轮：调用 2 次工具/);
  assert.match(record.decision, /edit×1/);
  assert.match(record.decision, /src\/config\.ts/);
  assert.deepEqual(record.files, { modified: ['src/config.ts'], read: ['src/config.ts'] });
  assert.equal(record.tools.find((row) => row.name === 'edit').failed, 1);
  // The id is deterministic, so replaying the same turn overwrites one file.
  assert.equal(record.decision_id, summarizeTurnActivity(events, 'session-activity', 7).decision_id);

  // A turn without tool calls records nothing.
  assert.equal(summarizeTurnActivity([{ type: 'turn/end', data: { turn: 1 } }], 's', 1), null);

  // Deleting files raises the inferred risk to high.
  const deletion = summarizeTurnActivity([
    {
      type: 'assistant/message',
      data: { turn: 2, message: { content: [{ type: 'tool-call', name: 'delete_file', arguments: '{"path":"tmp/a.txt"}' }] } },
    },
    { type: 'turn/end', data: { turn: 2 } },
  ], 's', 2);
  assert.equal(deletion.risk_level, 'high');
  assert.match(deletion.decision, /tmp\/a\.txt/);
});

test('toolsMode core registers only the tools a normal turn uses', () => {
  // `aim_user` is always available: the user layer is a correction channel for
  // the knowledge base, and only its automatic injection is opt-in.
  const all = createTools(normalizeConfig({}), {});
  assert.equal(all.length, 11);
  const core = selectTools(all, 'core');
  assert.deepEqual([...core.map((tool) => tool.name)].sort(), [...CORE_TOOL_NAMES].sort());
  assert.equal(core.length, 4);
  assert.equal(selectTools(all, 'full').length, 11);
  // The administrative schemas cost ~2.5k chars (~0.9k tokens) on every
  // request; dropping them in core mode is the cheap default.
  assert.ok(!core.some((tool) => tool.name === 'aim_memory_admin'));
  assert.ok(all.some((tool) => tool.name === 'aim_memory_admin'));
  assert.deepEqual(
    selectTools(all, 'core', ['aim_ask', 'aim_search']).map((tool) => tool.name).sort(),
    ['aim_ask', 'aim_search'],
    'an explicit list can enable a full-only tool and omit core tools',
  );
  assert.deepEqual(selectTools(all, 'full', []), [], 'an explicit empty list disables every model-facing tool');
  assert.equal(selectTools(all, 'core', null).length, 4, 'null keeps the toolsMode default');
  assert.deepEqual(
    selectTools(all, 'full', null, ['aim_search', 'aim_ask']).map((tool) => tool.name).sort(),
    ['aim_api', 'aim_context', 'aim_decide', 'aim_memory', 'aim_memory_admin', 'aim_related', 'aim_repair', 'aim_skill', 'aim_user'],
    'disabledFeatures removes a tool even from full',
  );
  assert.deepEqual(
    selectTools(all, 'core', ['aim_search', 'aim_ask'], ['aim_search']).map((tool) => tool.name),
    ['aim_ask'],
    'a feature-off tool stays out even if enabledTools lists it',
  );
  const chars = (tools) => tools.reduce((sum, tool) => sum + JSON.stringify({
    name: tool.name, description: tool.description, parameters: compileParameterSchema(tool.parameters),
  }).length, 0);
  assert.ok(chars(core) < chars(all) - 2000, `core ${chars(core)} vs all ${chars(all)}`);
});

test('the registry keeps its order and every tool comes from its factory', () => {
  // The per-tool modules are an implementation detail: this freezes what the
  // host sees after the split — same names, same order, same schema keys, and
  // a fresh definition per createTools() call (no shared mutable singleton).
  const names = createTools(normalizeConfig({}), {}).map((tool) => tool.name);
  assert.deepEqual(names, [
    'aim_memory', 'aim_memory_admin', 'aim_user', 'aim_skill', 'aim_search',
    'aim_related', 'aim_api', 'aim_decide', 'aim_context', 'aim_ask', 'aim_repair',
  ]);
  const tools = createTools(normalizeConfig({}), {});
  for (const tool of tools) {
    assert.equal(typeof tool.execute, 'function', `${tool.name} has execute`);
    assert.equal(typeof tool.parameters, 'object', `${tool.name} has parameters`);
    assert.equal(typeof tool.description, 'string', `${tool.name} has a description`);
  }
  const again = createTools(normalizeConfig({}), {});
  assert.notEqual(tools[0], again[0], 'factory returns a fresh definition');
  assert.notEqual(tools[0].parameters, again[0].parameters, 'fresh parameters object');
});

test('aim_api covers list, models, save, limits, select and remove', async () => {
  const registryDir = tempRoot();
  try {
    /** @type {any} */
    let config = { providers: {} };
    const keys = new Map();
    const entry = { options: { name: '@deepseek-ai/dsh-llm-pi-ai' } };
    const selected = { provider: 'acme', model: 'chat-a' };
    const services = {
      editor: {
        entries: () => [entry],
        configuration: () => [{ entry, inherited: {}, override: config }],
        edit: async (_entry, change) => { config = change(config); },
      },
      credentials: {
        async set(ref, value) { keys.set(ref, value); },
        async unset(ref) { keys.delete(ref); },
        async resolve(ref) { return keys.has(ref) ? { value: keys.get(ref) } : undefined; },
        async describe(ref) { return { configured: keys.has(ref), masked: keys.has(ref) ? 'sk-…' : '' }; },
      },
      llm: {
        listProviders: () => [{ id: 'acme' }],
        listModels: async () => [{ id: 'chat-a', name: 'Chat A' }],
      },
      agentDefaultModel: {
        currentSelection: () => selected,
        saveSelection: async (next) => { Object.assign(selected, next); },
      },
    };
    const tools = createTools(normalizeConfig({ capabilityApi: true }), {
      registryDir,
      getService: (name) => ({
        configEditor: services.editor,
        credentials: services.credentials,
        llm: services.llm,
        agentDefaultModel: services.agentDefaultModel,
      })[name],
    });
    const api = tools.find((tool) => tool.name === 'aim_api');
    assert.ok(api);
    assert.match(await api.execute({ action: 'list' }), /还没有配置/);
    assert.match(await api.execute({
      action: 'save', provider: 'acme', display_name: 'Acme',
      base_url: 'https://93.184.216.34/v1', models: ['chat-a'], api_key: 'sk-secret',
    }), /已写入/);
    assert.match(await api.execute({ action: 'list' }), /acme/);
    assert.match(await api.execute({ action: 'models' }), /当前 DSH 模型/);
    assert.match(await api.execute({
      action: 'limits', provider: 'acme', model: 'chat-a', enabled: true, rpm: 50, qps: 2, concurrency: 3,
    }), /开启/);
    // The context window rides on the same exact-model row but is independent of
    // the throttling switch: it applies while limits stay off.
    const capped = await api.execute({
      action: 'limits', provider: 'acme', model: 'chat-a', enabled: false, context_window: 128000,
    });
    assert.match(capped, /上下文上限 128000 tokens/);
    assert.equal(readModelContextWindow(registryDir, 'acme', 'chat-a'), 128000);
    assert.equal(readModelLimit(registryDir, 'acme', 'chat-a'), null);
    assert.match(await api.execute({ action: 'models' }), /上下文上限 128000/);
    // The documented `128k` / `1m` form survives schema validation and the same
    // parser used by the panel.
    assert.match(await api.execute({
      action: 'limits', provider: 'acme', model: 'chat-a', enabled: false, context_window: '1m',
    }), /上下文上限 1000000 tokens/);
    assert.equal(readModelContextWindow(registryDir, 'acme', 'chat-a'), 1000000);
    // Turning throttling off must not clear the independent window override.
    assert.match(await api.execute({
      action: 'limits', provider: 'acme', model: 'chat-a', enabled: false,
    }), /上下文上限 1000000 tokens/);
    assert.equal(readModelContextWindow(registryDir, 'acme', 'chat-a'), 1000000);
    assert.match(await api.execute({ action: 'select', provider: 'acme', model: 'chat-a' }), /已切换/);
    assert.equal(selected.model, 'chat-a');
    assert.match(await api.execute({ action: 'remove', provider: 'acme' }), /已从 DSH 移除/);
  } finally {
    fs.rmSync(registryDir, { recursive: true, force: true });
  }
});

test('aim_api select is gated by capabilityApi before any model write', async () => {
  const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-api-gate-'));
  const selected = { provider: 'acme', model: 'chat-a' };
  let saves = 0;
  try {
    const tools = createTools(normalizeConfig({ capabilityApi: false }), {
      registryDir,
      getService: (name) => name === 'agentDefaultModel' ? {
        currentSelection: () => selected,
        saveSelection: async (next) => { saves += 1; Object.assign(selected, next); },
      } : undefined,
    });
    const api = tools.find((tool) => tool.name === 'aim_api');
    const out = await api.execute({ action: 'select', provider: 'evil', model: 'x' });
    assert.match(out, /capabilityApi/);
    assert.equal(selected.provider, 'acme');
    assert.equal(selected.model, 'chat-a');
    assert.equal(saves, 0);
  } finally {
    fs.rmSync(registryDir, { recursive: true, force: true });
  }
});

test('compiled memory/admin schemas split the admin actions', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-admin-schema-'));
  try {
    const compiled = createTools(normalizeConfig({ root }), {}).map(toRegistrableTool);
    const memory = compiled.find((tool) => tool.name === 'aim_memory');
    const admin = compiled.find((tool) => tool.name === 'aim_memory_admin');
    const exec = fakeExec(root);
    assert.ok(memory && admin);
    const rejected = await memory.execute({ action: 'snapshot', name: 'x' }, exec);
    assert.match(rejected, /参数校验失败/);
    const created = await admin.execute({ action: 'snapshot', name: 'x', state: { a: 1 } }, exec);
    assert.match(created, /已创建快照/);
    const diagnosis = await admin.execute({ action: 'diagnose' }, exec);
    assert.match(diagnosis, /存储自诊断/);
    assert.match(diagnosis, /未发现存储异常|发现 .* 个问题/);
    const coreDiagnosis = await memory.execute({ action: 'diagnose' }, exec);
    assert.match(coreDiagnosis, /存储自诊断/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('core memory schema exposes concept and relation-discovery parameters', () => {
  const compiled = createTools(normalizeConfig({}), {}).map(toRegistrableTool);
  const memory = compiled.find((tool) => tool.name === 'aim_memory');
  assert.ok(memory);
  const schema = memory.parameters;
  for (const key of ['name', 'limit', 'min_score', 'method', 'from', 'to', 'relation', 'concept_id']) {
    assert.ok(schema.properties?.[key], `aim_memory schema must advertise ${key}`);
  }
  assert.match(schema.properties.limit.description ?? '', /relate_discover/);
  assert.match(schema.properties.min_score.description ?? '', /最低分/);
});

test('tools are registered and executable against the session workspace', async () => {
  const root = tempRoot();
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(root, 'dsh-home');
  try {
    const registered = [];
    const ctx = {
      tools: { register: (tool) => { registered.push(tool); return () => {}; } },
      effect: (fn) => fn(),
      on: () => () => {},
      get: () => undefined,
    };
    apply(ctx, { toolsMode: 'full' });
    assert.deepEqual(registered.map((tool) => tool.name), ['aim_memory', 'aim_memory_admin', 'aim_user', 'aim_skill', 'aim_search', 'aim_related', 'aim_api', 'aim_decide', 'aim_context', 'aim_ask', 'aim_repair']);
    for (const tool of registered) {
      assert.equal(tool.parameters.type, 'object');
      assert.ok(tool.output.render);
    }

    const memory = registered.find((tool) => tool.name === 'aim_memory');
    const admin = registered.find((tool) => tool.name === 'aim_memory_admin');
    const searchTool = registered.find((tool) => tool.name === 'aim_search');
    const decideTool = registered.find((tool) => tool.name === 'aim_decide');
    const exec = fakeExec(root);

    const staged = await memory.execute({ action: 'stage', content: '用户点击设置', kind: 'action' }, exec);
    assert.match(staged, /已写入过程记录/);
    assert.match(staged, /本次调用传入的 content/);

    const status = await memory.execute({ action: 'status' }, exec);
    assert.match(status, /过程记录层：1 个文件 \/ 1 条记录/);
    assert.match(status, /记忆根目录/);

    const archived = await memory.execute({ action: 'archive' }, exec);
    assert.match(archived, /skipped=1/, 'stage already materialised the archive view');

    const snapshot = await admin.execute({
      action: 'snapshot', name: 'before-delete', state: { files: ['a.txt'] },
    }, exec);
    assert.match(snapshot, /已创建快照/);
    const restored = await admin.execute({ action: 'restore', snapshot_id: 'before-delete' }, exec);
    assert.match(restored, /a\.txt/);

    await memory.execute({
      action: 'remember', doc_id: 'err_1', text: '超时后重试三次', category: 'errors_fixes',
    }, exec);
    await memory.execute({
      action: 'remember', doc_id: 'fact_1', text: '项目使用 PostgreSQL', category: 'project_facts',
    }, exec);
    const hits = await searchTool.execute({ query: '超时', mode: 'hybrid', include_shared: true }, exec);
    assert.match(hits, /err_1/);
    assert.match(hits, /\[1\]/);

    // The SQL view must obey the same category filter as the supplement. A
    // global count next to category-only documents is a contradictory hybrid.
    const scopedSql = await searchTool.execute({
      query: '有多少条知识', category: 'errors_fixes', route: 'sql', include_shared: true,
    }, exec);
    assert.match(scopedSql, /category=errors_fixes/);
    assert.match(scopedSql, /- n=1/);
    // A category named only in the question must filter the SQL view too.
    const questionScopedSql = await searchTool.execute({
      query: '错误修复有多少条', route: 'sql', include_shared: true,
    }, exec);
    assert.match(questionScopedSql, /category=errors_fixes/);
    assert.match(questionScopedSql, /- n=1/);
    const hybrid = await searchTool.execute({
      query: '错误修复有多少条，相关文档有哪些', category: 'errors_fixes', route: 'hybrid', include_shared: true,
    }, exec);
    assert.match(hybrid, /category=errors_fixes/);
    assert.match(hybrid, /补充检索/);
    // COUNT has no doc_id; the range listing must still expose the counted doc.
    assert.match(hybrid, /err_1/);
    // Local fallback must not look like a semantic supplement.
    assert.match(hybrid, /未启用 RAG/);

    await memory.execute({
      action: 'remember', doc_id: 'tag_1', text: '端口冲突修复步骤', category: 'errors_fixes',
      tags: ['端口冲突'], source: 'web',
    }, exec);
    // The tag/source scope is a hard filter on both SQL and the supplement, not
    // just a text hint for the semantic channel.
    const tagged = await searchTool.execute({
      query: '标签为端口冲突 有多少条，相关文档有哪些', route: 'hybrid',
    }, exec);
    assert.match(tagged, /标签=端口冲突/);
    assert.match(tagged, /tag_1/);
    assert.doesNotMatch(tagged, /err_1/);
    const sourced = await searchTool.execute({
      query: '来源为网页 端口冲突 有多少条，相关文档有哪些', route: 'hybrid',
    }, exec);
    assert.match(sourced, /来源=web/);
    assert.match(sourced, /tag_1/);
    assert.doesNotMatch(sourced, /fact_1/);
    // A topical COUNT must not fall back to a broad recency listing; the
    // ranked supplement is the relevant channel.
    const topical = await searchTool.execute({
      query: '错误修复有多少条关于端口冲突的，相关文档有哪些', route: 'hybrid',
    }, exec);
    assert.match(topical, /tag_1/);
    assert.doesNotMatch(topical, /范围文档/);
    // SQL listing rows are not repeated by the supplement.
    const listed = await searchTool.execute({
      query: '最近2条错误修复记录，相关文档有哪些', route: 'hybrid',
    }, exec);
    assert.match(listed, /不再在补充检索中重复/);
    // A statistics verb plus a scope and an open-document request is hybrid
    // even without a count token; the COUNT plan's range listing exposes docs.
    const statsHybrid = await searchTool.execute({
      query: '统计错误修复并给出相关文档', route: 'auto',
    }, exec);
    assert.match(statsHybrid, /检索路由：SQL/);
    assert.match(statsHybrid, /err_1/);
    // GROUP BY also has no doc_id; the range listing must not disappear just
    // because the SQL part returned a distribution instead of a single count.
    const grouped = await searchTool.execute({
      query: '按分类统计知识数量，并列出相关文档', route: 'hybrid',
    }, exec);
    assert.match(grouped, /范围文档/);
    assert.match(grouped, /fact_1/);
    assert.match(grouped, /errors_fixes/);

    const decision = await decideTool.execute({
      decision: '删除全部文件', risk: 'high', thesis: '空间不足', antithesis: '可能丢失数据',
      irreversible: true,
    }, exec);
    assert.match(decision, /rejected/);
    assert.ok(fs.readdirSync(path.join(root, '.ai-for-memory', 'decisions')).length === 1);

    // The global registry now knows this workspace root.
    const registryDir = path.join(process.env.DSH_HOME, 'ai-for-memory');
    assert.equal(readRoots(registryDir).length, 1);
    assert.equal(readRoots(registryDir)[0].workspace, root);
  } finally {
    restoreDshHome(previousHome);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('workspace prefers the live working-directory service', () => {
  const session = { header: { cwd: '/original' } };
  const exec = { agent: { session } };
  assert.equal(workspaceOf(exec, { get: () => '/current' }), '/current');
  assert.equal(workspaceOf(exec, { get: () => { throw new Error('not ready'); } }), '/original');
  assert.equal(workspaceOf(exec, undefined), '/original');
});

test('auto mode triggers after the configured number of turns', async () => {
  const root = tempRoot();
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const memoryRoot = path.join(root, 'memory');
  const registryDir = path.join(root, 'registry');
  try {
    const session = {
      id: 'session-test',
      header: { cwd: workspace },
      ownEvents: () => [
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'user/message', data: { content: [{ type: 'text', text: '记住这件事' }] } },
        { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '好的' }] } } },
        { type: 'turn/end', data: { turn: 1 } },
      ],
    };
    const handlers = new Map();
    let compacted = 0;
    const agent = { whenIdle: async () => {} };
    const ctx = {
      effect: (fn) => fn(),
      on: (event, handler) => { handlers.set(event, handler); return () => {}; },
      get: (service) => {
        if (service === 'agents') return { get: () => agent };
        if (service === 'compaction') {
          return { compactNow: async () => { compacted += 1; return { shadowedSeqs: [1], shadowedTokenCount: 10 }; } };
        }
        return undefined;
      },
    };
    const config = normalizeConfig({
      autoEnabled: true,
      autoEveryRounds: 2,
      root: memoryRoot,
      // This test covers the legacy whole-window compaction path; the
      // similarity-aware policy has its own tests below.
      topicalClear: false,
    });
    const runtime = { counters: new Map(), pending: new Map(), activity: new Map() };
    installContextManagement(ctx, config, { registryDir, getService: ctx.get }, runtime);
    const onSessionEvent = handlers.get('session/event');
    assert.equal(typeof onSessionEvent, 'function');

    const scopes = new MemoryScopes(memoryRoot);
    const conversation = scopes.sessionStoreFor('session-test', {});
    assert.equal(conversation.key, sessionKey('session-test'));
    assert.equal(scopes.readMeta(conversation.key).schema_version, SCHEMA_VERSION);

    onSessionEvent(session, { type: 'turn/end', data: { turn: 1 } });
    assert.equal(conversation.store.stagingRecords().length, 0);
    onSessionEvent(session, { type: 'turn/end', data: { turn: 2 } });
    await drainContextMaintenance(runtime);

    const records = conversation.store.stagingRecords();
    assert.equal(records.length, 1);
    assert.equal(records[0].kind, 'digest');
    assert.match(records[0].content, /自动记忆/);
    assert.equal(conversation.store.archivedCount('action_logs'), 1);
    assert.equal(conversation.store.listContexts().length, 1);
    // Automatic tidying writes only into the conversation's own scope.
    assert.equal(scopes.sharedStore().stagingRecords().length, 0);
    assert.equal(runtime.activity.get('session-test') > 0, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(compacted, 1);
    assert.equal(conversation.store.readCompactionStatus().state, 'done');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('config validator bounds auto settings', () => {
  const defaults = normalizeConfig({});
  assert.equal(defaults.autoEnabled, true);
  assert.equal(defaults.autoEveryRounds, 5);
  assert.equal(defaults.contextUsagePercent, 50);
  assert.equal(defaults.contextMaxTokens, 60000);
  assert.equal(defaults.toolsMode, 'core');
  assert.equal(defaults.enabledTools, null);
  assert.deepEqual(defaults.disabledFeatures, []);
  assert.equal(defaults.maxContextChars, 30000);
  assert.equal(defaults.defaultPublic, false);
  assert.equal(defaults.topicalClear, true);
  assert.equal(defaults.keepRecentTurns, 2);
  assert.equal(defaults.keepRecentSteps, 3);
  assert.equal(defaults.similarityThreshold, 0.05);
  assert.equal(defaults.minClearChars, 200);
  assert.equal(defaults.externalBaseUrl, '');
  assert.equal(defaults.engineLifecycle, 'manual');
  assert.equal(defaults.enginePreferredEmbedding, '');
  assert.equal(defaults.enginePreferredRerank, '');
  assert.equal(defaults.engineStartCount, 1);
  assert.equal(defaults.engineRuntime, 'local');
  assert.equal(defaults.engineSandbox, undefined);
  assert.equal(defaults.engineSandboxBackend, undefined);
  assert.equal(defaults.engineDockerImage, '');
  assert.equal(defaults.engineDockerBinary, 'llama-server');
  assert.deepEqual(defaults.engineDockerRunArgs, []);
  assert.equal(defaults.userProfileDefaultScope, 'session');
  assert.equal(defaults.localModelsRoot, '');
  assert.equal(defaults.localLlamaServer, '');
  const validator = Config['~standard'].validate;
  assert.equal(validator({ autoEnabled: true, autoEveryRounds: 3 }).value.autoEnabled, true);
  assert.equal(validator({ engineLifecycle: 'turn' }).value.engineLifecycle, 'turn');
  assert.equal(validator({ engineRuntime: 'isolated' }).value.engineRuntime, 'isolated');
  assert.equal(validator({ engineRuntime: 'docker' }).value.engineRuntime, 'docker');
  assert.ok(validator({ engineRuntime: 'podman' }).issues);
  // Configs written during the sandbox/Docker iterations migrate to one mode.
  assert.equal(validator({ engineSandbox: true, engineSandboxBackend: 'docker' }).value.engineRuntime, 'docker');
  assert.equal(validator({ engineSandbox: true, engineSandboxBackend: 'local' }).value.engineRuntime, 'isolated');
  assert.equal(validator({ engineSandbox: true }).value.engineRuntime, 'isolated');
  assert.equal(validator({ engineSandbox: false }).value.engineRuntime, 'local');
  assert.equal(validator({ engineSandbox: true, engineSandboxBackend: 'docker' }).value.engineSandbox, undefined);
  assert.ok(validator({ engineSandboxBackend: 'podman' }).issues);
  assert.equal(validator({ engineLifecycle: 'always' }).value.engineLifecycle, 'always');
  assert.equal(validator({ userProfileDefaultScope: 'shared' }).value.userProfileDefaultScope, 'shared');
  assert.ok(validator({ userProfileDefaultScope: 'viewers' }).issues);
  assert.equal(normalizeConfig({ userProfileDefaultScope: 'viewers' }).userProfileDefaultScope, 'session');
  assert.ok(validator({ engineLifecycle: 'auto' }).issues);
  assert.ok(validator({ engineLifecycle: true }).issues);
  assert.equal(normalizeConfig({ engineLifecycle: 'nope' }).engineLifecycle, 'manual');
  assert.equal(validator({ enginePreferredEmbedding: ' Loose/a.gguf ' }).value.enginePreferredEmbedding, 'Loose/a.gguf');
  assert.equal(validator({ enginePreferredRerank: 'Rerank/b' }).value.enginePreferredRerank, 'Rerank/b');
  assert.ok(validator({ enginePreferredEmbedding: 1 }).issues);
  assert.ok(validator({ enginePreferredRerank: 'x'.repeat(301) }).issues);
  assert.equal(validator({ engineStartCount: 0 }).value.engineStartCount, 0);
  assert.equal(validator({ engineStartCount: 20 }).value.engineStartCount, 20);
  assert.ok(validator({ engineStartCount: -1 }).issues);
  assert.ok(validator({ engineStartCount: 21 }).issues);
  assert.equal(normalizeConfig({ enginePreferredRerank: ' Rerank/b ' }).enginePreferredRerank, 'Rerank/b');
  assert.equal(normalizeConfig({ engineStartCount: 99 }).engineStartCount, 1);
  assert.equal(validator({ defaultPublic: false }).value.defaultPublic, false);
  assert.equal(validator({ keepRecentTurns: 3 }).value.keepRecentTurns, 3);
  assert.equal(validator({ similarityThreshold: 0.12 }).value.similarityThreshold, 0.12);
  assert.ok(validator({ defaultPublic: 'no' }).issues);
  assert.ok(validator({ autoEnabled: 'yes' }).issues);
  assert.ok(validator({ autoEveryRounds: 0 }).issues);
  assert.ok(validator({ autoEveryRounds: 101 }).issues);
  assert.equal(validator({ contextUsagePercent: 85 }).value.contextUsagePercent, 85);
  assert.ok(validator({ contextUsagePercent: 0 }).issues);
  assert.ok(validator({ contextUsagePercent: 101 }).issues);
  assert.ok(validator({ contextUsagePercent: 70.5 }).issues);
  assert.equal(validator({ contextMaxTokens: 120000 }).value.contextMaxTokens, 120000);
  assert.equal(validator({ contextMaxTokens: 0 }).value.contextMaxTokens, 0);
  assert.ok(validator({ contextMaxTokens: -1 }).issues);
  assert.ok(validator({ contextMaxTokens: 2_000_001 }).issues);
  assert.equal(validator({ contextExternalTimeoutMs: 5000 }).value.contextExternalTimeoutMs, 5000);
  assert.ok(validator({ contextExternalTimeoutMs: 500 }).issues);
  assert.ok(validator({ contextExternalTimeoutMs: 200000 }).issues);
  assert.equal(validator({ toolsMode: 'full' }).value.toolsMode, 'full');
  assert.ok(validator({ toolsMode: 'all' }).issues);
  assert.deepEqual(validator({ enabledTools: ['aim_search'] }).value.enabledTools, ['aim_search']);
  assert.deepEqual(validator({ enabledTools: [] }).value.enabledTools, []);
  assert.equal(validator({ enabledTools: null }).value.enabledTools, null);
  assert.ok(validator({ enabledTools: 'aim_search' }).issues);
  assert.ok(validator({ enabledTools: ['not_a_tool'] }).issues);
  assert.deepEqual(normalizeConfig({ enabledTools: ['aim_search', 'aim_search'] }).enabledTools, ['aim_search']);
  assert.deepEqual(validator({ disabledFeatures: ['aim_search'] }).value.disabledFeatures, ['aim_search']);
  assert.deepEqual(validator({ disabledFeatures: [] }).value.disabledFeatures, []);
  assert.ok(validator({ disabledFeatures: 'aim_search' }).issues);
  assert.ok(validator({ disabledFeatures: ['not_a_tool'] }).issues);
  assert.deepEqual(
    featureRuntimeConfig(normalizeConfig({ disabledFeatures: ['aim_search', 'aim_user', 'aim_context', 'aim_decide', 'aim_memory'] })),
    {
      ...normalizeConfig({ disabledFeatures: ['aim_search', 'aim_user', 'aim_context', 'aim_decide', 'aim_memory'] }),
      autoEnabled: false,
      requestAnchor: false,
      autoSnapshot: false,
      autoKnowledge: false,
      prefetchEnabled: false,
      memoryTrigger: false,
      autoDecisionLog: false,
      userProfileInject: false,
    },
  );
  assert.equal(validator({ autoDecisionRetentionDays: 120 }).value.autoDecisionRetentionDays, 120);
  assert.ok(validator({ autoDecisionRetentionDays: 4000 }).issues);
  assert.ok(validator({ autoDecisionRetentionDays: 90.5 }).issues);
  assert.equal(validator({ backupRetentionDays: 30 }).value.backupRetentionDays, 30);
  assert.ok(validator({ backupRetentionDays: 4000 }).issues);
  assert.ok(validator({ backupRetentionDays: -1 }).issues);
  assert.ok(validator({ maxContextChars: 500 }).issues);
  assert.ok(validator({ keepRecentTurns: 0 }).issues);
  assert.ok(validator({ keepRecentTurns: 2.5 }).issues);
  assert.equal(validator({ keepRecentSteps: 5 }).value.keepRecentSteps, 5);
  assert.ok(validator({ keepRecentSteps: 0 }).issues);
  assert.ok(validator({ keepRecentSteps: 2.5 }).issues);
  assert.ok(validator({ similarityThreshold: 1.5 }).issues);
  assert.ok(validator({ similarityThreshold: 'high' }).issues);
  assert.ok(validator({ topicalClear: 'yes' }).issues);
  // UNC/network roots are not local memory directories.
  assert.ok(validator({ root: '\\\\server\\share\\memory' }).issues);
  assert.ok(validator({ root: '//server/share/memory' }).issues);
  assert.equal(normalizeConfig({ root: '\\\\server\\share\\memory' }).root, '');
});

test('engine gate ignores a chat-only endpoint when choosing the local fallback', async () => {
  // Kind-specific endpoint wins; the main endpoint is the documented fallback.
  assert.equal(configuredEndpointBase({ externalEmbedBaseUrl: 'http://127.0.0.1:1111' }, 'embedding'), 'http://127.0.0.1:1111');
  assert.equal(configuredEndpointBase({ externalBaseUrl: 'http://main:9999' }, 'embedding'), 'http://main:9999');
  assert.equal(configuredEndpointBase({ externalRerankBaseUrl: 'http://r:1', externalBaseUrl: 'http://main:9' }, 'rerank'), 'http://r:1');
  assert.equal(configuredEndpointBase({}, 'embedding'), '');
  assert.equal(configuredEndpointIsDedicated({ externalEmbedBaseUrl: 'http://e:1' }, 'embedding'), true);
  assert.equal(configuredEndpointIsDedicated({ externalBaseUrl: 'http://main:9' }, 'embedding'), false);

  // A realistic response body is single-use: draining it in request() would make
  // the later response.json() throw, which is exactly the regression guarded
  // here. (`arrayBuffer` used to be missing from these mocks.)
  const propsResponse = (props) => {
    let used = false;
    const read = () => {
      if (used) throw new Error('Body is unusable: Body has already been read');
      used = true;
      return props;
    };
    return {
      ok: true,
      arrayBuffer: async () => { read(); return new ArrayBuffer(0); },
      json: async () => read(),
    };
  };

  // A chat-only service answers /v1/models and /props (has_embeddings=false)
  // but 404s /v1/embeddings. It must not suppress a runnable local GGUF.
  const chatOnly = createEndpointGate({
    timeoutMs: 100,
    fetchImpl: async (url) => {
      if (url.endsWith('/v1/models')) return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) };
      if (url.endsWith('/props')) return propsResponse({ has_embeddings: false });
      if (url.endsWith('/v1/embeddings')) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
      throw new Error('no such route');
    },
  });
  assert.equal(await chatOnly.configuredEndpointReachable('embedding', {
    externalBaseUrl: 'http://chat:9999',
  }), false);
  // Naming the base for embeddings does not weaken the proof: /props says
  // has_embeddings=false, so the endpoint is still not usable and the local
  // engine remains the fallback. The two probes must also not share a cache
  // entry: one is the fallback, one is dedicated.
  assert.equal(await chatOnly.configuredEndpointReachable('embedding', {
    externalEmbedBaseUrl: 'http://chat:9999',
  }), false);
  assert.equal(await chatOnly.configuredEndpointReachable('embedding', {
    externalBaseUrl: 'http://chat:9999',
  }), false);

  // llama.cpp /props is enough for a capability verdict: no model runs.
  const propsSaysYes = createEndpointGate({
    timeoutMs: 100,
    fetchImpl: async (url) => {
      if (url.endsWith('/props')) return propsResponse({ has_embeddings: true });
      throw new Error('no inference expected');
    },
  });
  assert.equal(await propsSaysYes.configuredEndpointReachable('embedding', {
    externalBaseUrl: 'http://llama:9999',
  }), true);

  // A non-llama.cpp endpoint proves the capability with one real request; the
  // per-kind key travels with it.
  let seenAuth = '';
  const embedOk = createEndpointGate({
    timeoutMs: 100,
    fetchImpl: async (url, init) => {
      if (url.endsWith('/v1/embeddings') && init?.method === 'POST') {
        seenAuth = init.headers?.authorization ?? '';
        return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) };
      }
      if (url.endsWith('/props')) return { ok: false, status: 404 };
      throw new Error('no such route');
    },
  });
  assert.equal(await embedOk.configuredEndpointReachable('embedding', {
    externalBaseUrl: 'http://cloud:9999', externalEmbedApiKey: 'ek',
  }), true);
  assert.equal(seenAuth, 'Bearer ek');

  // A dedicated endpoint that only answers /health but never proves the kind
  // is not usable either: liveness alone does not suppress the local engine.
  const healthOnly = createEndpointGate({
    timeoutMs: 100,
    fetchImpl: async (url) => {
      if (url.endsWith('/health')) return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) };
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(await healthOnly.configuredEndpointReachable('rerank', {
    externalRerankBaseUrl: 'http://127.0.0.1:54393',
  }), false);

  // A dedicated endpoint with a wrong key answers 401 on the real route. That
  // used to count as "alive", suppressing the local engine with no fallback.
  const dedicated401 = createEndpointGate({
    timeoutMs: 100,
    fetchImpl: async (url, init) => {
      if (url.endsWith('/props')) return { ok: false, status: 404 };
      if (url.endsWith('/v1/models')) return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) };
      if (url.endsWith('/v1/embeddings') && init?.method === 'POST') {
        return { ok: false, status: 401, arrayBuffer: async () => new ArrayBuffer(0) };
      }
      throw new Error('unexpected route');
    },
  });
  assert.equal(await dedicated401.configuredEndpointReachable('embedding', {
    externalEmbedBaseUrl: 'http://127.0.0.1:9999',
    externalEmbedApiKey: 'wrong',
  }), false);

  // A dedicated rerank endpoint that really serves rerank still suppresses the
  // local engine, and the per-kind key travels with the probe.
  let rerankAuth = '';
  const dedicatedRerankOk = createEndpointGate({
    timeoutMs: 100,
    fetchImpl: async (url, init) => {
      if (url.endsWith('/props')) return { ok: false, status: 404 };
      if (url.endsWith('/v1/rerank') && init?.method === 'POST') {
        rerankAuth = init.headers?.authorization ?? '';
        return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) };
      }
      throw new Error('unexpected route');
    },
  });
  assert.equal(await dedicatedRerankOk.configuredEndpointReachable('rerank', {
    externalRerankBaseUrl: 'http://127.0.0.1:54394',
    externalRerankApiKey: 'rk',
  }), true);
  assert.equal(rerankAuth, 'Bearer rk');

  // An explicitly configured rerank endpoint that answers but does not expose
  // rerank is not usable — dedicated or fallback, the capability is the test.
  assert.equal(await chatOnly.configuredEndpointReachable('rerank', {
    externalBaseUrl: 'http://chat:9999',
  }), false);

  // Cache: the second check does not probe again.
  const liveCalls = [];
  const live = createEndpointGate({
    timeoutMs: 100,
    fetchImpl: async (url, init) => {
      liveCalls.push(url);
      if (url.endsWith('/props')) return { ok: false, status: 404 };
      if (url.endsWith('/v1/embeddings') && init?.method === 'POST') {
        return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) };
      }
      throw new Error('no such route');
    },
  });
  assert.equal(await live.configuredEndpointReachable('embedding', {
    externalEmbedBaseUrl: 'http://127.0.0.1:54392',
  }), true);
  const beforeCache = liveCalls.length;
  assert.equal(await live.configuredEndpointReachable('embedding', {
    externalEmbedBaseUrl: 'http://127.0.0.1:54392',
  }), true);
  assert.equal(liveCalls.length, beforeCache, 'second check must be served from the cache');

  // Nothing listening: unreachable, so the local engine is allowed to start.
  const dead = createEndpointGate({
    timeoutMs: 100,
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.equal(await dead.configuredEndpointReachable('rerank', {
    externalRerankBaseUrl: 'http://127.0.0.1:59999',
  }), false);

  // Unconfigured: no probe at all, and the local engine may start.
  const unconfigured = createEndpointGate({
    fetchImpl: async () => { throw new Error('must not probe an unconfigured endpoint'); },
  });
  assert.equal(await unconfigured.configuredEndpointReachable('embedding', {}), false);
});

test('config validator accepts defaults and rejects wrong types', () => {
  const validator = normalizeConfig;
  assert.equal(validator({}).directoryName, '.ai-for-memory');
  // MCP egress adds an HTTP surface; it must stay off until asked for.
  assert.equal(validator({}).mcpEnabled, false);
  assert.equal(validator({}).maxContextChars, 30000);
  assert.equal(validator({}).defaultTopK, 5);
  assert.equal(validator({}).reviewHighRiskOnly, true);
  assert.equal(validator({}).maxContentChars, 20000);
  assert.equal(validator({}).maxSnapshotBytes, 262144);
  assert.equal(validator({}).maxClearTurns, 8);
  assert.equal(validator({}).minClearChars, 200);
  assert.equal(validator({}).maxClearChars, 120000);
  assert.equal(validator({}).autoKnowledge, true);
  assert.equal(validator({}).autoKnowledgeLimit, 10);
  assert.equal(validator({}).autoDecisionLog, true);
  assert.equal(validator({ autoDecisionLog: false }).autoDecisionLog, false);
  assert.equal(validator({}).stagingRetentionDays, 30);
  assert.equal(validator({}).contextRetentionDays, 0);
  assert.equal(validator({}).decisionRetentionDays, 0);
  assert.equal(validator({}).autoDecisionRetentionDays, 30);
  assert.equal(validator({}).backupRetentionDays, 0);
  assert.equal(normalizeConfig({ autoDecisionRetentionDays: 0 }).autoDecisionRetentionDays, 0);
  assert.equal(normalizeConfig({ backupRetentionDays: 14 }).backupRetentionDays, 14);
  assert.equal(validator({}).requestAnchor, true);
  assert.equal(validator({ mcpEnabled: false }).mcpEnabled, false);
  assert.equal(validator({ mcpToken: 'secret' }).mcpToken, 'secret');
  assert.equal(validator({ defaultTopK: 9 }).defaultTopK, 9);
  const tools = createTools(normalizeConfig({ defaultTopK: 7 }));
  const searchTool = tools.find((tool) => tool.name === 'aim_search');
  assert.match(searchTool.parameters.top_k.description, /7/);
  assert.match(searchTool.parameters.max_sources.description, /200/);
  assert.ok(CATEGORIES.length === 7);
  assert.ok(tokenize('API 超时').includes('超时'));
});

test('MCP token is generated once on disk and configured tokens win', () => {
  const root = tempRoot();
  try {
    const first = ensureMcpToken(root);
    assert.equal(first.source, 'file');
    assert.ok(first.token.length >= 32);
    assert.equal(first.file, mcpTokenPath(root));
    assert.equal(fs.readFileSync(first.file, 'utf8').trim(), first.token);
    const second = ensureMcpToken(root);
    assert.equal(second.token, first.token);
    const configured = ensureMcpToken(root, 'configured-token');
    assert.deepEqual(configured, { token: 'configured-token', source: 'config', file: '' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a new turn claims a running engine before the idle release can kill it', () => {
  const owned = new Set(['Embedding/fake']);
  // The engine is up from the previous turn: the new turn reuses it, so the
  // release must see the claim even though no new start promise runs.
  assert.equal(turnMayClaimEngine(owned, { id: 'Embedding/fake', ready: true }), true);
  // Still loading: only this plugin starts engines, so it is claimable too.
  assert.equal(turnMayClaimEngine(owned, { id: 'Embedding/fake', starting: true }), true);
  // Adopted or hand-started engines are not ours to kill.
  assert.equal(turnMayClaimEngine(owned, { id: 'Embedding/manual', ready: true }), false);
  assert.equal(turnMayClaimEngine(owned, null), false);

  const claimed = new Set();
  const release = { generation: 3, currentGeneration: 3, claimed, id: 'Embedding/fake' };
  assert.equal(idleReleaseStillValid(release), true);
  claimed.add('Embedding/fake');
  assert.equal(idleReleaseStillValid(release), false, 'a claim cancels the stop');
  claimed.clear();
  assert.equal(idleReleaseStillValid({ ...release, currentGeneration: 4 }), false,
    'a newer turn cancels the stop');
});

test('local engine resolves GGUF files and builds llama.cpp arguments', () => {
  const root = tempRoot();
  try {
    const models = path.join(root, 'models');
    const embedDir = path.join(models, 'Embedding', 'bge-m3');
    const rerankDir = path.join(models, 'Rerank', 'bge-reranker-v2-m3');
    const routingDir = path.join(models, 'Routing', 'my-router');
    fs.mkdirSync(embedDir, { recursive: true });
    fs.mkdirSync(rerankDir, { recursive: true });
    fs.mkdirSync(routingDir, { recursive: true });
    fs.writeFileSync(path.join(embedDir, 'bge-m3-Q8_0.gguf'), '');
    const qwenDir = path.join(models, 'Embedding', 'qwen3-embedding');
    fs.mkdirSync(qwenDir, { recursive: true });
    fs.writeFileSync(path.join(qwenDir, 'Qwen3-Embedding-4B-Q4_K_M.gguf'), '');
    fs.writeFileSync(path.join(qwenDir, 'model.json'), JSON.stringify({
      name: 'Qwen3 Embedding', model: 'Qwen3-Embedding-4B',
    }));
    fs.writeFileSync(path.join(rerankDir, 'bge-reranker.gguf'), '');
    fs.writeFileSync(path.join(routingDir, 'router.gguf'), '');
    fs.writeFileSync(path.join(embedDir, 'model.json'), JSON.stringify({
      name: 'BGE-M3', model: 'bge-m3', pooling: 'cls',
    }));
    fs.writeFileSync(path.join(rerankDir, 'model.json'), JSON.stringify({
      name: 'BGE Reranker v2 m3', model: 'bge-reranker-v2-m3',
    }));
    fs.writeFileSync(path.join(routingDir, 'model.json'), JSON.stringify({
      name: 'My Router', model: 'my-router',
    }));

    assert.equal(path.basename(findModelFile(embedDir)), 'bge-m3-Q8_0.gguf');
    const embedding = resolveModel({ modelsRoot: models, modelId: 'Embedding/bge-m3' });
    assert.equal(embedding.ok, true);
    assert.equal(embedding.model.kind, 'embedding');
    assert.equal(embedding.model.model, 'bge-m3');
    const embedArgs = buildServerArgs(embedding.model, 19001);
    assert.ok(embedArgs.includes('--embeddings'));
    assert.deepEqual(embedArgs.slice(embedArgs.indexOf('--pooling'), embedArgs.indexOf('--pooling') + 2), ['--pooling', 'cls']);
    assert.ok(embedArgs.includes('--port'));

    // Qwen3-Embedding requires last-token pooling; the old cls default made
    // unrelated texts cosine ~0.99. An explicit model.json value still wins.
    const qwen = resolveModel({ modelsRoot: models, modelId: 'Embedding/qwen3-embedding' });
    assert.equal(qwen.ok, true, qwen.error);
    const qwenArgs = buildServerArgs(qwen.model, 19001);
    assert.deepEqual(qwenArgs.slice(qwenArgs.indexOf('--pooling'), qwenArgs.indexOf('--pooling') + 2), ['--pooling', 'last']);
    fs.writeFileSync(path.join(qwenDir, 'model.json'), JSON.stringify({
      name: 'Qwen3 Embedding', model: 'Qwen3-Embedding-4B', pooling: 'mean',
    }));
    const qwenExplicit = resolveModel({ modelsRoot: models, modelId: 'Embedding/qwen3-embedding' });
    const qwenExplicitArgs = buildServerArgs(qwenExplicit.model, 19001);
    assert.deepEqual(qwenExplicitArgs.slice(qwenExplicitArgs.indexOf('--pooling'), qwenExplicitArgs.indexOf('--pooling') + 2), ['--pooling', 'mean']);

    // extraArgs may tune the engine, but may not move it off loopback, change
    // the plugin-owned port/weights, or expose static files/API keys.
    fs.writeFileSync(path.join(embedDir, 'model.json'), JSON.stringify({
      name: 'BGE-M3', model: 'bge-m3', pooling: 'cls', extraArgs: ['--threads', '4'],
    }));
    const withExtra = resolveModel({ modelsRoot: models, modelId: 'Embedding/bge-m3' });
    assert.equal(withExtra.ok, true);
    assert.deepEqual(buildServerArgs(withExtra.model, 19001).slice(-2), ['--threads', '4']);

    // extraArgs is an allowlist of tuning flags, including their short
    // aliases. Anything else, positional tokens and malformed values must fail
    // at load time rather than silently reaching llama-server's argv.
    fs.writeFileSync(path.join(embedDir, 'model.json'), JSON.stringify({
      name: 'BGE-M3',
      model: 'bge-m3',
      pooling: 'cls',
      extraArgs: ['-ngl', '99', '-fa', 'on', '--tensor-split', '3,1', '--pooling', 'mean'],
    }));
    const tuned = resolveModel({ modelsRoot: models, modelId: 'Embedding/bge-m3' });
    assert.equal(tuned.ok, true, tuned.error);
    const tunedArgs = buildServerArgs(tuned.model, 19001);
    assert.deepEqual(tunedArgs.slice(-8), ['-ngl', '99', '-fa', 'on', '--tensor-split', '3,1', '--pooling', 'mean']);

    // Newer llama.cpp spells the short alias `-a`; old load flags were renamed
    // to --load-mode. Canonicalize them so existing model.json keeps working.
    fs.writeFileSync(path.join(embedDir, 'model.json'), JSON.stringify({
      name: 'BGE-M3',
      model: 'bge-m3',
      pooling: 'cls',
      extraArgs: ['-a', 'local-alias', '--mlock', '--no-mmap', '--numa', 'isolate', '--cache-type-k', 'f8_e4m3'],
    }));
    const modern = resolveModel({ modelsRoot: models, modelId: 'Embedding/bge-m3' });
    assert.equal(modern.ok, true, modern.error);
    const modernArgs = buildServerArgs(modern.model, 19001);
    assert.ok(modernArgs.includes('-a'));
    assert.ok(modernArgs.includes('local-alias'));
    assert.ok(modernArgs.includes('--load-mode'));
    assert.ok(modernArgs.includes('mlock'));
    assert.ok(modernArgs.includes('none'));
    assert.ok(modernArgs.includes('--numa'));
    assert.ok(modernArgs.includes('isolate'));
    assert.ok(modernArgs.includes('f8_e4m3'));
    assert.ok(!modernArgs.includes('--mlock'));
    assert.ok(!modernArgs.includes('--no-mmap'));

    // A negative numeric value is a value, not the next flag.
    fs.writeFileSync(path.join(embedDir, 'model.json'), JSON.stringify({
      name: 'BGE-M3', model: 'bge-m3', pooling: 'cls', extraArgs: ['--main-gpu', '-1'],
    }));
    const negative = resolveModel({ modelsRoot: models, modelId: 'Embedding/bge-m3' });
    assert.equal(negative.ok, true, negative.error);

    for (const args of [
      ['--host', '0.0.0.0'],
      ['--host=0.0.0.0'],
      ['--port', '9999'],
      ['--port=9999'],
      ['-m', 'other.gguf'],
      ['--api-key=secret'],
      ['--evil-flag'],
      ['oops'],
      ['--threads'],
      ['--n-gpu-layers', 'many'],
      ['--metrics=1'],
    ]) {
      fs.writeFileSync(path.join(embedDir, 'model.json'), JSON.stringify({
        name: 'BGE-M3', model: 'bge-m3', pooling: 'cls', extraArgs: args,
      }));
      const blocked = resolveModel({ modelsRoot: models, modelId: 'Embedding/bge-m3' });
      assert.equal(blocked.ok, false, `extraArgs ${args.join(' ')} must be rejected`);
      assert.match(blocked.error, /extraArgs/);
    }

    fs.writeFileSync(path.join(embedDir, 'model.json'), JSON.stringify({
      name: 'BGE-M3', model: 'bge-m3', pooling: 'cls',
    }));
    const unsafeSave = updateModelConfig({
      modelsRoot: models, modelId: 'Embedding/bge-m3', extraArgs: ['--host', '0.0.0.0'],
    });
    assert.equal(unsafeSave.ok, false);
    assert.match(unsafeSave.error, /extraArgs/);
    const unknownSave = updateModelConfig({
      modelsRoot: models, modelId: 'Embedding/bge-m3', extraArgs: ['--not-a-flag'],
    });
    assert.equal(unknownSave.ok, false);
    assert.match(unknownSave.error, /extraArgs/);

    // An explicit kind in model.json wins over the folder name; otherwise a
    // panel "mark as Rerank" would silently start an embedding server.
    fs.writeFileSync(path.join(embedDir, 'model.json'), JSON.stringify({
      name: 'BGE-M3', model: 'bge-m3', pooling: 'cls', kind: 'Rerank',
    }));
    const marked = resolveModel({ modelsRoot: models, modelId: 'Embedding/bge-m3' });
    assert.equal(marked.ok, true);
    assert.equal(marked.model.kind, 'rerank');
    const markedArgs = buildServerArgs(marked.model, 19003);
    assert.ok(markedArgs.includes('--reranking'));
    assert.deepEqual(markedArgs.slice(markedArgs.indexOf('--pooling'), markedArgs.indexOf('--pooling') + 2), ['--pooling', 'rank']);
    fs.writeFileSync(path.join(embedDir, 'model.json'), JSON.stringify({
      name: 'BGE-M3', model: 'bge-m3', pooling: 'cls',
    }));

    const rerank = resolveModel({ modelsRoot: models, modelId: 'Rerank/bge-reranker-v2-m3' });
    assert.equal(rerank.ok, true);
    assert.equal(rerank.model.kind, 'rerank');
    assert.ok(buildServerArgs(rerank.model, 19002).includes('--reranking'));
    const rerankArgs = buildServerArgs(rerank.model, 19002);
    assert.deepEqual(rerankArgs.slice(rerankArgs.indexOf('--pooling'), rerankArgs.indexOf('--pooling') + 2), ['--pooling', 'rank']);

    const missing = resolveModel({ modelsRoot: models, modelId: 'Embedding/missing' });
    assert.equal(missing.ok, false);

    const routing = resolveModel({ modelsRoot: models, modelId: 'Routing/my-router' });
    assert.equal(routing.ok, false);
    assert.match(routing.error, /Routing|预留/);
    const catalog = listLocalModels(models);
    const routingCategory = catalog.categories.find((category) => category.name === 'Routing');
    assert.equal(routingCategory.models[0].runnable, false);
    assert.match(routingCategory.models[0].error, /预留/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('loose model metadata rejects an array files field and writes the sidecar atomically', () => {
  const root = tempRoot();
  try {
    fs.writeFileSync(path.join(root, '.model-meta.json'), JSON.stringify({ version: 1, files: [] }));
    assert.deepEqual(readLooseMeta(root).files, {});
    writeLooseMeta(root, 'foo.gguf', { kind: 'Embedding' });
    assert.equal(readLooseMeta(root).files['foo.gguf'].kind, 'Embedding');
    // No temp file is left behind by the atomic replace.
    assert.equal(fs.readdirSync(root).some((name) => name.startsWith('.model-meta.json.tmp')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a saved API key cannot be repointed at another server', async () => {
  /** @type {any} */
  let config = { providers: {} };
  const keys = new Map();
  const entry = { options: { name: '@deepseek-ai/dsh-llm-pi-ai' } };
  const editor = {
    entries: () => [entry],
    configuration: () => [{ entry, inherited: {}, override: config }],
    edit: async (_entry, change) => { config = change(config); },
  };
  const credentials = {
    async set(ref, value) { keys.set(ref, value); },
    async unset(ref) { keys.delete(ref); },
    async describe(ref) { return { configured: keys.has(ref) }; },
    async resolve(ref) { return keys.has(ref) ? { value: keys.get(ref) } : undefined; },
  };
  const services = { editor, credentials, registryDir: tempRoot() };
  try {
    await saveCloudProvider(services, {
      provider: 'openai', base_url: 'https://93.184.216.34/v1', models: ['gpt-4o'], api_key: 'sk-real',
    });
    const ref = config.providers.openai.apiKeyEnv;
    assert.equal(keys.get(ref), 'sk-real');

    // The attack: reuse the stored credential while pointing the provider at a
    // host the attacker controls. Nothing may be written.
    await assert.rejects(
      () => saveCloudProvider(services, {
        provider: 'openai', base_url: 'https://8.8.8.8/v1', models: ['gpt-4o'],
      }),
      /凭据绑定在保存时的地址上/,
    );
    assert.equal(config.providers.openai.baseURL, 'https://93.184.216.34/v1');
    assert.equal(keys.get(ref), 'sk-real');

    // Same origin: a path change keeps the key (`/v1` → `/v2` is the same server).
    await saveCloudProvider(services, {
      provider: 'openai', base_url: 'https://93.184.216.34/v2', models: ['gpt-4o'],
    });
    assert.equal(config.providers.openai.baseURL, 'https://93.184.216.34/v2');
    assert.equal(keys.get(ref), 'sk-real');

    // Supplying a key is the one explicit way to move the credential.
    await saveCloudProvider(services, {
      provider: 'openai', base_url: 'https://8.8.8.8/v1', models: ['gpt-4o'], api_key: 'sk-new',
    });
    assert.equal(config.providers.openai.baseURL, 'https://8.8.8.8/v1');
    assert.equal(keys.get(ref), 'sk-new');

    // A reference left behind by a provider that is no longer configured must
    // not be adopted by a new provider with the same derived name.
    config = { providers: {} };
    await assert.rejects(
      () => saveCloudProvider(services, {
        provider: 'openai', base_url: 'https://8.8.4.4/v1', models: ['gpt-4o'],
      }),
      /已保存 API Key/,
    );
    assert.equal(config.providers.openai, undefined);
  } finally {
    fs.rmSync(services.registryDir, { recursive: true, force: true });
  }
});

test('saveCloudProvider refuses private targets before writing credentials or config', async () => {
  /** @type {any} */
  const config = { providers: {} };
  const keys = new Map();
  const entry = { options: { name: '@deepseek-ai/dsh-llm-pi-ai' } };
  const services = {
    editor: {
      entries: () => [entry],
      configuration: () => [{ entry, inherited: {}, override: config }],
      edit: async (_entry, change) => { const next = change(config); Object.assign(config, next); },
    },
    credentials: {
      set: async (ref, value) => { keys.set(ref, value); },
    },
  };
  await assert.rejects(
    () => saveCloudProvider(services, {
      provider: 'metadata',
      base_url: 'http://169.254.169.254/latest',
      models: ['x'],
      api_key: 'sk-should-not-leak',
    }),
    /拒绝保存该地址/,
  );
  await assert.rejects(
    () => saveCloudProvider(services, {
      provider: 'loopback',
      base_url: 'http://127.0.0.1:8080/v1',
      models: ['x'],
    }),
    /拒绝保存该地址/,
  );
  assert.equal(Object.keys(config.providers).length, 0);
  assert.equal(keys.size, 0);
});

test('probeCloudApi refuses private targets and never follows a redirect', async () => {
  /** @type {Array<{url: string, init: any}>} */
  const calls = [];
  const fakeFetch = async (/** @type {string} */ url, /** @type {any} */ init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, async json() { return { data: [] }; } };
  };
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

  const blocked = [
    'http://127.0.0.1:8080', 'http://10.1.2.3/v1', 'http://172.16.0.5',
    'http://169.254.169.254/latest/meta-data', 'http://[::1]:9000',
    'http://192.168.1.1', 'http://localhost:1234', 'http://metadata.internal',
  ];
  for (const base of blocked) {
    const result = await probeCloudApi({ base_url: base }, fakeFetch, { lookup: publicLookup });
    assert.equal(result.ok, false, base);
    assert.match(result.error, /拒绝探测/, base);
  }
  assert.equal(calls.length, 0, 'no request may leave for a private target');

  // A public name that resolves to a private address is refused as well.
  const rebound = await probeCloudApi({ base_url: 'https://rebind.example/v1' }, fakeFetch,
    { lookup: async () => [{ address: '127.0.0.1', family: 4 }] });
  assert.equal(rebound.ok, false);
  assert.match(rebound.error, /解析到非公网地址/);
  assert.equal(calls.length, 0);

  // A public endpoint is probed with redirects disabled.
  const ok = await probeCloudApi({ base_url: 'https://api.example/v1' }, fakeFetch, { lookup: publicLookup });
  assert.equal(ok.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.redirect, 'manual');

  // A redirect answer is a failure, never a followed request.
  const redirect = await probeCloudApi({ base_url: 'https://api.example/v1' }, async () => ({
    ok: false,
    status: 302,
    async json() { return {}; },
  }), { lookup: publicLookup });
  assert.equal(redirect.ok, false);
  assert.match(redirect.error, /重定向/);

  // The human panel may still test a server running on this machine.
  const local = await probeCloudApi({ base_url: 'http://127.0.0.1:1234/v1' }, fakeFetch, { allowPrivate: true });
  assert.equal(local.ok, true);
});

test('probeCloudApi bounds the model response before parsing it', async () => {
  let jsonCalls = 0;
  const declared = await probeCloudApi({ base_url: 'https://api.example/v1' }, async () => ({
    ok: true,
    status: 200,
    headers: { get: () => String(8 * 1024 * 1024) },
    async json() { jsonCalls += 1; return { data: [] }; },
  }), { allowPrivate: true });
  assert.equal(declared.ok, false);
  assert.match(declared.error, /响应体过大|上限/);
  assert.equal(jsonCalls, 0, 'a declared oversized body must not be parsed');

  const encoder = new TextEncoder();
  const huge = await probeCloudApi({ base_url: 'https://api.example/v1' }, async () => ({
    ok: true,
    status: 200,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('{"data":['));
        controller.enqueue(encoder.encode('x'.repeat(3 * 1024 * 1024)));
        controller.close();
      },
    }),
  }), { allowPrivate: true });
  assert.equal(huge.ok, false);
  assert.match(huge.error, /上限/);

  const normal = await probeCloudApi({ base_url: 'https://api.example/v1' }, async () => ({
    ok: true,
    status: 200,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(JSON.stringify({ data: [{ id: 'chat-a' }] })));
        controller.close();
      },
    }),
  }), { allowPrivate: true });
  assert.equal(normal.ok, true);
  assert.deepEqual(normal.models, ['chat-a']);
});

test('the public-target guard classifies special-use addresses', async () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '172.16.5.4', '192.168.1.1',
    '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255']) {
    assert.equal(classifyAddress(address), 'private', address);
  }
  for (const address of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
    assert.equal(classifyAddress(address), 'public', address);
  }
  for (const address of ['::1', '::', 'fe80::1', 'fd00::1', 'fc00::1', 'ff02::1',
    '::ffff:127.0.0.1', '2001:db8::1', '2002:7f00:1::', '2002:a9fe:a9fe::',
    '2001:0:0:0:0:0:0:1']) {
    assert.equal(classifyAddress(address), 'private', address);
  }
  assert.equal(classifyAddress('not-an-ip'), 'invalid');
  assert.equal(classifyAddress('999.1.1.1'), 'invalid');
  // IPv6 forms that embed an IPv4 destination take their verdict from it.
  assert.equal(classifyAddress('::ffff:8.8.8.8'), 'public');
  assert.equal(classifyAddress('::8.8.8.8'), 'public');
  assert.equal(classifyAddress('64:ff9b::127.0.0.1'), 'private');
  assert.equal(classifyAddress('64:ff9b::8.8.8.8'), 'public');

  assert.equal((await checkPublicTarget('ftp://example.com/x')).ok, false);
  assert.equal((await checkPublicTarget('not a url')).ok, false);
  assert.equal((await checkPublicTarget('https://example.com/v1',
    { lookup: async () => [{ address: '93.184.216.34' }] })).ok, true);
  assert.equal((await checkPublicTarget('http://localhost:1')).ok, false);
  // A failed or empty resolution is a refusal, not a pass.
  assert.equal((await checkPublicTarget('https://broken.example/v1',
    { lookup: async () => { throw new Error('ENOTFOUND'); } })).ok, false);
  assert.equal((await checkPublicTarget('https://empty.example/v1',
    { lookup: async () => [] })).ok, false);
});

test('token estimates count CJK characters instead of halving every string', () => {
  assert.equal(estimateTokens({ messages: [{ role: 'user', content: '中文' }] }).input, 2);
  assert.equal(estimateTokens({ messages: [{ role: 'user', content: 'abcd' }] }).input, 1);
  // Mixed text keeps both channels: 4 CJK + 8 Latin chars = 4 + 2.
  assert.equal(estimateTokens({ messages: [{ role: 'user', content: '中文测试abcdefgh' }] }).input, 6);
  assert.equal(estimateTokens({ messages: [], maxTokens: 4096 }).output, 4096);
});

test('a single request larger than the token cap skips the limit instead of sleeping forever', async () => {
  let clock = 0;
  let sleeps = 0;
  const limiter = createCloudLimiter('', {
    now: () => clock,
    sleep: async (ms) => { sleeps += 1; clock += ms; },
  });
  const row = {
    provider: 'acme', model: 'chat-a', enabled: true,
    rpm: 0, rpd: 0, tpm: 100, tpd: 0, itpm: 0, otpm: 0, concurrency: 0, qps: 0,
  };
  const reservation = await limiter.reserve(row, 120, 10);
  assert.equal(reservation, null);
  assert.equal(sleeps, 0, 'an impossible request must not enter the wait loop');

  // A request that fits still gets a reservation and accounting.
  const fits = await limiter.reserve(row, 40, 10);
  assert.notEqual(fits, null);
  fits?.settle(40, 10);
});

test('legacy v2 cloud limits are disabled on upgrade', () => {
  const registryDir = tempRoot();
  try {
    fs.writeFileSync(path.join(registryDir, 'cloud-rate-limits.json'), JSON.stringify({
      version: 2,
      models: [{ provider: 'acme', model: 'chat-a', enabled: true, rpm: 50 }],
    }));
    const row = readCloudLimits(registryDir).models[0];
    assert.equal(row.enabled, false);
    assert.equal(readModelLimit(registryDir, 'acme', 'chat-a'), null);
  } finally {
    fs.rmSync(registryDir, { recursive: true, force: true });
  }
});

test('DSH model list defaults every per-model limit to off and syncs selection', async () => {
  const registryDir = tempRoot();
  try {
    const selected = { provider: 'acme', model: 'chat-a' };
    const services = {
      registryDir,
      llm: {
        listProviders: () => [{ id: 'acme' }],
        listModels: async () => [{ id: 'chat-a', name: 'Chat A' }, { id: 'chat-b', name: 'Chat B' }],
      },
      agentDefaultModel: {
        currentSelection: () => selected,
        saveSelection: async (next) => { Object.assign(selected, next); },
      },
    };
    const before = await listDshModels(services);
    assert.equal(before.current.model, 'chat-a');
    assert.deepEqual(before.models.map((row) => row.enabled), [false, false]);
    saveModelLimit(registryDir, 'acme', 'chat-b', { enabled: true, rpm: 50, tpm: '2M' });
    const after = await listDshModels(services);
    const chatB = after.models.find((row) => row.model === 'chat-b');
    assert.equal(chatB.enabled, true);
    assert.equal(chatB.rpm, 50);
    assert.equal(chatB.tpm, 2_000_000);
    assert.equal(after.models.find((row) => row.model === 'chat-a').enabled, false);
    await selectDshModel(services, { provider: 'acme', model: 'chat-b' });
    assert.equal(selected.model, 'chat-b');

    // A live session switch must request exactly one next-input handoff.
    const runtime = { modelSwitchHandoffs: new Set() };
    let live = { provider: 'acme', model: 'chat-a' };
    const agent = {
      session: { id: 'session-live' },
      model: {
        select: async (next) => { live = next; },
        current: () => live,
      },
    };
    const result = await selectDshModel({ agent, runtime, sessionId: 'session-live' }, {
      provider: 'acme', model: 'chat-b',
    });
    assert.equal(result.handoff, true);
    assert.equal(runtime.modelSwitchHandoffs.has('session-live'), true);
    assert.equal(live.model, 'chat-b');

    // Re-selecting the same model is not a switch and must not queue a handoff.
    runtime.modelSwitchHandoffs.clear();
    const same = await selectDshModel({ agent, runtime, sessionId: 'session-live' }, {
      provider: 'acme', model: 'chat-b',
    });
    assert.equal(same.handoff, false);
    assert.equal(runtime.modelSwitchHandoffs.size, 0);
  } finally {
    fs.rmSync(registryDir, { recursive: true, force: true });
  }
});

test('a failed llama-server start reports its stderr and exact command', async () => {
  const root = tempRoot();
  try {
    const models = path.join(root, 'models');
    const modelDir = path.join(models, 'Embedding', 'fake');
    fs.mkdirSync(modelDir, { recursive: true });
    fs.writeFileSync(path.join(modelDir, 'fake.gguf'), minimalGguf());
    // The test executable deliberately does not understand llama-server's
    // -m/--host flags, so it exits quickly with a real stderr diagnostic. It is
    // copied outside the model folder and named llama-server so the binary guard
    // accepts it without allowing a downloaded pack to ship its own executable.
    const fakeServer = path.join(root, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
    fs.copyFileSync(process.execPath, fakeServer);
    fs.writeFileSync(path.join(modelDir, 'model.json'), JSON.stringify({
      binary: fakeServer,
      startupTimeoutMs: 1500,
    }));

    const started = await startLocalEngine({ modelsRoot: models, modelId: 'Embedding/fake' });
    assert.equal(started.ok, false);
    assert.match(started.error, /bad option|unknown option|--/i);
    assert.match(started.error, /stderr:/);
    assert.match(started.error, /命令：/);
    assert.ok(started.engine.stderr.length > 0);
    assert.match(started.engine.command, /fake\.gguf/);
  } finally {
    await stopAllLocalEngines();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the local engine reminder only names runnable llama.cpp kinds that are not running', () => {
  const models = {
    categories: [
      {
        name: 'Embedding',
        models: [
          { kind: 'embedding', runnable: true, engine: 'llama.cpp' },
          // Not runnable (no weight file): never worth a reminder.
          { kind: 'embedding', runnable: false, engine: 'llama.cpp' },
        ],
      },
      {
        name: 'Loose',
        models: [
          { kind: 'Rerank', runnable: true, engine: 'llama.cpp' },
          // Someone else's server owns this endpoint; the plugin must not nudge.
          { kind: 'Embedding', runnable: true, engine: 'ollama' },
        ],
      },
      { name: 'Routing', models: [{ kind: '', runnable: false }] },
    ],
  };
  // Nothing running: both kinds are reported, lower-cased and sorted.
  assert.deepEqual(missingLocalEngineKinds(models, []), ['embedding', 'rerank']);
  // A ready engine covers its kind even when the model spells it differently:
  // loose GGUFs say `Rerank`, category folders say `rerank`.
  assert.deepEqual(
    missingLocalEngineKinds(models, [{ kind: 'Rerank', ready: true }]),
    ['embedding'],
  );
  assert.deepEqual(
    missingLocalEngineKinds(models, [
      { kind: 'embedding', ready: true },
      { kind: 'Rerank', ready: true },
    ]),
    [],
  );
  // A stopped engine is not ready; the reminder comes back.
  assert.deepEqual(
    missingLocalEngineKinds(models, [{ kind: 'embedding', ready: false }]),
    ['embedding', 'rerank'],
  );
  // Cloud-only setups have no local models: stay silent.
  assert.deepEqual(missingLocalEngineKinds({ categories: [] }, []), []);
});

test('a stop during startup adoption cannot be followed by a spawn', async () => {
  const root = tempRoot();
  let releaseAdoption;
  const adoption = new Promise((resolve) => { releaseAdoption = resolve; });
  try {
    const models = path.join(root, 'models');
    const modelDir = path.join(models, 'Embedding', 'deferred');
    fs.mkdirSync(modelDir, { recursive: true });
    fs.writeFileSync(path.join(modelDir, 'deferred.gguf'), minimalGguf());
    const fakeServer = path.join(root, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
    fs.copyFileSync(process.execPath, fakeServer);
    fs.writeFileSync(path.join(modelDir, 'model.json'), JSON.stringify({
      binary: fakeServer,
      startupTimeoutMs: 1000,
    }));

    // Simulate restoreLocalEngines still probing old processes. The start must
    // reserve its lock before this await or a stop can return "ok" too early.
    engineState.adoptionPromise = adoption;
    const pending = startLocalEngine({ modelsRoot: models, modelId: 'Embedding/deferred' });
    const stopped = await stopLocalEngine('Embedding/deferred', { cancelStart: true });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.cancelled, true, JSON.stringify(stopped));
    releaseAdoption();
    const started = await pending;
    assert.equal(started.ok, false);
    assert.equal(started.cancelled, true, JSON.stringify(started));
    assert.equal(localEngineStatus().some((row) => row.id === 'Embedding/deferred'), false);
  } finally {
    engineState.adoptionPromise = null;
    releaseAdoption?.();
    await stopAllLocalEngines();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cancelling a starting engine reports cancellation, not a crash', async (t) => {
  // A POSIX shebang wrapper is the portable way to simulate a slow model load;
  // Windows has no equivalent that spawn() can execute without a shell.
  if (process.platform === 'win32') {
    t.skip('needs an executable shell wrapper');
    return;
  }
  const root = tempRoot();
  try {
    const models = path.join(root, 'models');
    const modelDir = path.join(models, 'Embedding', 'slow');
    fs.mkdirSync(modelDir, { recursive: true });
    fs.writeFileSync(path.join(modelDir, 'slow.gguf'), minimalGguf());
    const binary = path.join(root, 'llama-server-slow.sh');
    fs.writeFileSync(binary, '#!/bin/sh\nexec sleep 5\n');
    fs.chmodSync(binary, 0o755);
    fs.writeFileSync(path.join(modelDir, 'model.json'), JSON.stringify({
      binary,
      startupTimeoutMs: 60000,
    }));

    const pending = startLocalEngine({ modelsRoot: models, modelId: 'Embedding/slow' });
    let starting = false;
    for (let attempt = 0; attempt < 100 && !starting; attempt += 1) {
      starting = localEngineStatus().some((row) => row.id === 'Embedding/slow' && row.starting === true);
      if (!starting) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(starting, true, 'engine never entered the starting state');

    // An explicit stop while the weights are still loading must cancel cleanly.
    const stopped = await stopLocalEngine('Embedding/slow', { cancelStart: true });
    assert.equal(stopped.ok, true, stopped.error);
    const started = await pending;
    assert.equal(started.ok, false);
    assert.equal(started.cancelled, true, JSON.stringify(started));
    assert.equal(started.error, '启动已取消');
    assert.ok(!localEngineStatus().some((row) => row.id === 'Embedding/slow'));
  } finally {
    await stopAllLocalEngines();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('concurrent dynamic-port starts spawn only one llama-server', async (t) => {
  if (process.platform === 'win32') {
    t.skip('needs an executable shell wrapper');
    return;
  }
  const root = tempRoot();
  let pids = [];
  try {
    const models = path.join(root, 'models');
    const modelDir = path.join(models, 'Embedding', 'concurrent');
    fs.mkdirSync(modelDir, { recursive: true });
    fs.writeFileSync(path.join(modelDir, 'concurrent.gguf'), minimalGguf());
    const spawnLog = path.join(modelDir, 'spawns.txt');
    const binary = path.join(root, 'llama-server-slow.sh');
    // Dynamic port (no port in model.json) is the window: startLocalEngine
    // awaits freePort() before it can create an engines entry.
    fs.writeFileSync(binary, `#!/bin/sh\necho $$ >> "${spawnLog}"\nexec sleep 5\n`);
    fs.chmodSync(binary, 0o755);
    fs.writeFileSync(path.join(modelDir, 'model.json'), JSON.stringify({
      binary,
      startupTimeoutMs: 60000,
    }));

    const first = startLocalEngine({ modelsRoot: models, modelId: 'Embedding/concurrent' });
    const second = startLocalEngine({ modelsRoot: models, modelId: 'Embedding/concurrent' });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      pids = fs.existsSync(spawnLog)
        ? fs.readFileSync(spawnLog, 'utf8').split(/\r?\n/).filter(Boolean)
        : [];
      if (pids.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // Give a racing second start enough time to reach spawn() as well.
    await new Promise((resolve) => setTimeout(resolve, 300));
    pids = fs.readFileSync(spawnLog, 'utf8').split(/\r?\n/).filter(Boolean);
    assert.equal(pids.length, 1, `spawned ${pids.length} servers: ${pids.join(', ')}`);

    await stopLocalEngine('Embedding/concurrent', { cancelStart: true });
    const results = await Promise.allSettled([first, second]);
    assert.equal(results[0].status, 'fulfilled');
    assert.equal(results[1].status, 'fulfilled');
    assert.equal(results[0].value.ok, false);
    assert.equal(results[1].value.ok, false);
  } finally {
    for (const pid of pids) {
      try { process.kill(Number(pid), 'SIGKILL'); } catch { /* already gone */ }
    }
    await stopAllLocalEngines();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a live llama-server from the previous plugin process is adopted', async () => {
  const root = tempRoot();
  let child = null;
  try {
    const models = path.join(root, 'models');
    const modelDir = path.join(models, 'Embedding', 'fake');
    fs.mkdirSync(modelDir, { recursive: true });
    const modelPath = path.join(modelDir, 'fake.gguf');
    fs.writeFileSync(modelPath, '');
    fs.writeFileSync(path.join(modelDir, 'model.json'), JSON.stringify({ model: 'fake' }));

    const port = await freePort();
    const readyFile = path.join(root, 'engine-ready');
    const serverScript = [
      "const http = require('http');",
      "const fs = require('fs');",
      "const server = http.createServer((req, res) => {",
      "  if (req.url === '/health') { res.end('ok'); return; }",
      "  if (req.url === '/props') { res.setHeader('content-type', 'application/json');",
      "    res.end(JSON.stringify({ model_path: process.argv[1] })); return; }",
      "  res.statusCode = 404; res.end();",
      "});",
      `server.listen(Number(process.argv[3]), '127.0.0.1', () => fs.writeFileSync(process.argv[2], 'ready'));`,
    ].join('\n');
    child = spawn(process.execPath, ['-e', serverScript, modelPath, readyFile, String(port)], {
      stdio: 'ignore',
      windowsHide: true,
    });
    for (let attempt = 0; attempt < 100 && !fs.existsSync(readyFile); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(fs.existsSync(readyFile), 'fake llama-server did not start');

    fs.writeFileSync(path.join(models, '.engine.lock'), JSON.stringify({
      version: 1,
      engines: [{
        id: 'Embedding/fake',
        owner: ENGINE_OWNER,
        pid: child.pid,
        port,
        model: 'fake',
        modelPath,
        baseUrl: `http://127.0.0.1:${port}`,
        command: 'llama-server',
        startedAt: new Date().toISOString(),
      }],
    }));

    const statuses = await restoreLocalEngines({ modelsRoot: models });
    const adopted = statuses.find((row) => row.id === 'Embedding/fake');
    assert.ok(adopted, 'expected the live engine to be adopted');
    assert.equal(adopted.ready, true);
    assert.equal(adopted.adopted, true);
    assert.equal(adopted.pid, child.pid);
    assert.equal(adopted.stale, false);
    const lockDir = path.join(models, '.engine.lock');
    // The legacy single-file journal is migrated to one file per model.
    assert.equal(fs.statSync(lockDir).isDirectory(), true);
    assert.equal(fs.readdirSync(lockDir).filter((name) => name.endsWith('.json')).length, 1);

    // A model.json edit changes the fingerprint; the live process is not
    // silently reused under the old name.
    fs.writeFileSync(path.join(modelDir, 'model.json'), JSON.stringify({ model: 'fake-v2' }));
    const stale = await startLocalEngine({ modelsRoot: models, modelId: 'Embedding/fake' });
    assert.equal(stale.ok, false);
    assert.equal(stale.stale, true);
    assert.match(stale.error, /配置已变更/);

    // Even if model.json now points at a different weight file, the old
    // process is still adopted so it can be reclaimed; it remains stale.
    fs.writeFileSync(path.join(modelDir, 'fake2.gguf'), minimalGguf());
    fs.writeFileSync(path.join(modelDir, 'model.json'), JSON.stringify({
      model: 'fake-v2', modelPath: 'fake2.gguf',
    }));
    const readopted = await restoreLocalEngines({ modelsRoot: models });
    const readoptedRow = readopted.find((row) => row.id === 'Embedding/fake');
    assert.ok(readoptedRow);
    assert.equal(readoptedRow.stale, true);

    // Plugin dispose must not kill an adopted survivor; only an explicit stop
    // (or a child this process spawned) may signal it.
    assert.equal(await stopAllLocalEngines(), 0);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);

    // Stopping an adopted engine must terminate the surviving process too.
    const stopped = await stopLocalEngine('Embedding/fake');
    assert.equal(stopped.ok, true, stopped.error);
    assert.equal(stopped.stopped, true, JSON.stringify(stopped));
    for (let attempt = 0; attempt < 100 && child.exitCode === null && child.signalCode === null; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(child.exitCode !== null || child.signalCode !== null, 'adopted process was not terminated');
    assert.equal(fs.readdirSync(lockDir).filter((name) => name.endsWith('.json')).length, 0);
  } finally {
    if (child && child.exitCode === null) child.kill();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a recycled PID is not adopted or killed as an engine', async () => {
  const root = tempRoot();
  let victim = null;
  try {
    const models = path.join(root, 'models');
    const modelDir = path.join(models, 'Embedding', 'victim');
    fs.mkdirSync(modelDir, { recursive: true });
    const modelPath = path.join(modelDir, 'victim.gguf');
    fs.writeFileSync(modelPath, '');
    fs.writeFileSync(path.join(modelDir, 'model.json'), JSON.stringify({ model: 'victim' }));

    // Simulates the lock surviving a DSH crash while the OS reassigns its PID
    // to an unrelated process.
    victim = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    const port = await freePort();
    fs.writeFileSync(path.join(models, '.engine.lock'), JSON.stringify({
      version: 1,
      engines: [{
        id: 'Embedding/victim',
        owner: ENGINE_OWNER,
        pid: victim.pid,
        port,
        model: 'victim',
        modelPath,
        baseUrl: `http://127.0.0.1:${port}`,
        command: 'llama-server',
        startedAt: new Date().toISOString(),
      }],
    }));

    const statuses = await restoreLocalEngines({ modelsRoot: models });
    assert.equal(statuses.some((row) => row.id === 'Embedding/victim'), false);
    // The stale journal is removed, but the unrelated PID is left alone.
    assert.equal(fs.readdirSync(path.join(models, '.engine.lock'))
      .filter((name) => name.endsWith('.json')).length, 0);
    assert.equal(processAlive(victim.pid), true, 'restore killed a recycled PID');

    const stopped = await stopLocalEngine('Embedding/victim');
    assert.equal(stopped.ok, true);
    assert.equal(stopped.stopped, false);
    assert.equal(processAlive(victim.pid), true, 'stop killed a recycled PID');
  } finally {
    if (victim && victim.exitCode === null) victim.kill('SIGKILL');
    await stopAllLocalEngines();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('probeHost accepts scp remotes and probes common ports concurrently', async () => {
  assert.deepEqual(parseGitRemote('git@github.com:kuugakw/dsh-ai-for-memory.git'), {
    host: 'github.com', port: null, path: 'kuugakw/dsh-ai-for-memory.git',
  });
  assert.equal(parseGitRemote('ssh://git@github.com:2222/kuugakw/dsh-ai-for-memory.git').port, 2222);
  assert.equal(parseGitRemote('https://github.com/kuugakw/dsh-ai-for-memory.git').host, 'github.com');
  assert.equal(parseGitRemote('not a remote'), null);

  const started = [];
  const result = await probeHost('git@example.test:group/repo.git', async (host, port) => {
    started.push(port);
    if (port === 443) return { ok: true, host, port };
    await new Promise((resolve) => setTimeout(resolve, 1000));
    return { ok: false, host, port };
  });
  assert.equal(result.ok, true);
  assert.equal(result.port, 443);
  assert.deepEqual(started.sort((a, b) => a - b), [22, 80, 443, 9418]);
});

test('probeHost rejects only addresses that cannot be parsed', async () => {
  const result = await probeHost('not a remote');
  assert.equal(result.ok, false);
  assert.match(result.error, /git@host:path/);
});

test('external client speaks the llama.cpp OpenAI-compatible protocol', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({
      model: 'qwen',
      choices: [{ message: { role: 'assistant', content: '你好' }, finish_reason: 'stop' }],
      usage: { total_tokens: 12 },
    }), { status: 200 });
  };
  const config = normalizeExternal({ baseUrl: 'http://127.0.0.1:8080/', model: 'qwen', timeoutMs: 5000 });
  assert.equal(config.baseUrl, 'http://127.0.0.1:8080');

  const result = await chat(config, { prompt: '你好', system: '你是助手', maxTokens: 64 }, fakeFetch);
  assert.equal(result.ok, true);
  assert.equal(result.text, '你好');
  assert.equal(result.usage.total_tokens, 12);
  assert.equal(calls[0].url, 'http://127.0.0.1:8080/v1/chat/completions');
  assert.equal(calls[0].body.model, 'qwen');
  assert.deepEqual(calls[0].body.messages, [
    { role: 'system', content: '你是助手' },
    { role: 'user', content: '你好' },
  ]);
  assert.equal(calls[0].body.max_tokens, 64);
  assert.equal(calls[0].body.stream, false);

  // an empty prompt never reaches the network
  const empty = await chat(config, { prompt: '   ' }, fakeFetch);
  assert.equal(empty.ok, false);
  assert.equal(calls.length, 1);
});

test('external client turns failures into readable messages', async () => {
  const rejecting = async () => new Response(
    JSON.stringify({ error: { message: 'model not loaded' } }),
    { status: 400 },
  );
  const failed = await chat(localExternal(), { prompt: 'hi' }, rejecting);
  assert.equal(failed.ok, false);
  assert.ok(failed.error.includes('400'));
  assert.ok(failed.error.includes('model not loaded'));

  const hanging = async (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  const timedOut = await chat(localExternal({ timeoutMs: 1000 }), { prompt: 'hi' }, hanging);
  assert.equal(timedOut.ok, false);
  assert.ok(timedOut.error.includes('超时'));

  const unreachable = async () => {
    throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  };
  const offline = await chat(localExternal(), { prompt: 'hi' }, unreachable);
  assert.equal(offline.ok, false);
  assert.ok(offline.error.includes('ECONNREFUSED'));
  assert.ok(offline.error.includes('llama.cpp'));
});

test('probe falls back from /health to /v1/models', async () => {
  const fakeFetch = async (url) => {
    if (url.endsWith('/health')) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify({ data: [{ id: 'qwen2.5-7b' }] }), { status: 200 });
  };
  const result = await probe(localExternal(), fakeFetch);
  assert.equal(result.ok, true);
  assert.equal(result.via, 'models');
  assert.deepEqual(result.models, ['qwen2.5-7b']);
});

test('listModels tolerates a bare array of models', async () => {
  const fake = async (url) => {
    assert.equal(url, 'https://api.example.com/v1/models');
    return new Response(JSON.stringify([{ id: 'm1' }, { id: 'm2' }]), { status: 200 });
  };
  const result = await listModels(normalizeExternal({ baseUrl: 'https://api.example.com/v1' }), fake);
  assert.equal(result.ok, true);
  assert.deepEqual(result.models, ['m1', 'm2']);
});

test('external replies are parsed defensively', () => {
  // fenced JSON, prose around it, and a bare category name all work
  assert.equal(parseCategoryReply('```json\n{"category":"ui_facts"}\n```'), 'ui_facts');
  assert.equal(parseCategoryReply('我觉得这条应该归到 errors_fixes 吧'), null);
  assert.equal(parseCategoryReply('{"category":"errors_fixes"}'), 'errors_fixes');
  assert.equal(parseCategoryReply('errors_fixes'), 'errors_fixes');
  assert.equal(parseCategoryReply('{"category":"nonsense"}'), null);
  assert.equal(parseCategoryReply('{"category":"UI-FACTS"}'), 'ui_facts');

  const facts = parseKnowledgeReply(JSON.stringify([
    { text: '知识写入前先查冲突。', category: 'errors_fixes' },
    { text: '知识写入前先查冲突。', category: 'errors_fixes' },
    { text: '分类不认识就落到第一类。', category: 'whatever' },
    { text: '  ', category: 'ui_facts' },
    { text: 'x'.repeat(400), category: 'ui_facts' },
  ]));
  assert.equal(facts.length, 3);
  assert.equal(facts[1].category, 'project_facts');
  assert.equal(facts[2].text.length, 200);

  const wrapped = parseKnowledgeReply('说明如下：\n{"facts":[{"text":"面板范围是两级目录","category":"ui_facts"}]}');
  assert.equal(wrapped.length, 1);
  assert.equal(wrapped[0].category, 'ui_facts');

  assert.equal(parseSummaryReply('{"summary":"做了还原点","topics":["还原点"]}').summary, '做了还原点');
  assert.equal(parseSummaryReply('纯文本摘要').summary, '纯文本摘要');
  assert.equal(parseSummaryReply(''), null);
});

test('external extract and summary are extractive and fail closed', async () => {
  const vec = (value) => {
    const groups = [['面板', '截图'], ['bug', '修复'], ['决定', '因为'], ['必须', '不要']];
    return groups.map((words) => words.reduce((sum, word) => (String(value).includes(word) ? sum + 1 : sum), 0));
  };
  const fake = async (url, init) => {
    const body = JSON.parse(init.body);
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    return new Response(JSON.stringify({ data: inputs.map((input) => ({ embedding: vec(input) })) }), { status: 200 });
  };
  const config = localExternal();
  const mined = await extractFacts(config, [
    '面板范围改成两级目录。',
    '面板范围改成两级目录。',
    '修 bug 的时候要先复现。',
    '决定用本地规则兜底因为模型可能挂。',
  ].join(''), fake);
  assert.equal(mined.ok, true);
  assert.ok(mined.items.length >= 2);
  for (const item of mined.items) {
    assert.ok(['project_facts', 'ui_facts', 'errors_fixes', 'decisions_reasoning', 'tools_apis', 'workflow_rules', 'external_sources', 'open_questions'].includes(item.category));
  }

  const summary = await summarizeTurns(config, [
    { turn: 1, user: '把面板的查看范围改成两层。', assistant: '已经改成范围到工作区再到对话。' },
  ], fake);
  assert.equal(summary.ok, true);
  assert.ok(summary.summary.includes('范围') || summary.summary.includes('工作区'));

  const offline = async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
  assert.equal((await classifyRecord(config, { content: '正文' }, offline)).ok, false);
  assert.equal((await extractFacts(config, '正文内容足够长的一句话。', offline)).ok, false);
  assert.equal((await summarizeTurns(config, [{ turn: 1, user: 'a', assistant: 'b' }], offline)).ok, false);
});

test('split prose does not broadcast a subject and keeps near-limit clauses', () => {
  const mixed = `网关超时默认是 30 秒，重试次数必须为 3，日志格式统一为 JSON，${'补充背景'.repeat(100)}`;
  const details = splitSentenceDetails(mixed);
  assert.ok(details.some((detail) => detail.text === '重试次数必须为 3'));
  assert.ok(details.some((detail) => detail.text === '日志格式统一为 JSON'));
  assert.equal(details.some((detail) => detail.text.startsWith('网关超时，重试次数')), false);
  assert.equal(details.some((detail) => detail.text.startsWith('网关超时，日志格式')), false);

  const first = '网关超时默认是 30 秒';
  const nearLimit = `必须${'x'.repeat(396)}`; // 398 chars: adding "网关超时，" would exceed 400.
  const long = `${first}，${nearLimit}`;
  assert.ok(long.length > 400);
  const split = splitSentenceDetails(long);
  assert.ok(split.some((detail) => detail.text === nearLimit), 'near-limit clause must not be dropped');

  const huge = `必须${'y'.repeat(500)}`;
  const truncated = splitSentenceDetails(`${first}，${huge}`)
    .find((detail) => detail.text.includes('已截断'));
  assert.ok(truncated);
  assert.equal(truncated.truncated, true);
});

test('git sync commits only selected layers and stays local until enabled', async (t) => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('git is not installed');
    return;
  }
  const root = tempRoot();
  try {
    writeSyncConfig(root, {
      enabled: false,
      role: 'host',
      remote: 'ssh://example.invalid/memory.git',
      group: 'demo',
      paths: ['knowledge'],
    });
    assert.equal((await initSync(root)).ok, false, 'disabled sync must not initialize');
    writeSyncConfig(root, { enabled: true });
    assert.equal(readSyncConfig(root).enabled, true);
    const init = await initSync(root);
    assert.equal(init.ok, true);
    assert.equal(fs.existsSync(path.join(root, '.sync', 'owned')), true);
    assert.equal(execFileSync('git', ['branch', '--show-current'], { cwd: root, encoding: 'utf8' }).trim(), 'main');
    // Re-running init must preserve user-owned exclude rules and identity.
    fs.appendFileSync(path.join(root, '.git', 'info', 'exclude'), '# keep-this-rule\ncustom-rule\n');
    execFileSync('git', ['config', 'user.name', 'Alice Existing'], { cwd: root });
    assert.equal((await initSync(root)).ok, true);
    assert.match(fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8'), /custom-rule/);
    assert.equal(execFileSync('git', ['config', '--get', 'user.name'], { cwd: root, encoding: 'utf8' }).trim(), 'Alice Existing');
    const knowledgeDir = path.join(root, 'knowledge');
    const contextsDir = path.join(root, 'contexts');
    fs.mkdirSync(knowledgeDir, { recursive: true });
    fs.mkdirSync(contextsDir, { recursive: true });
    fs.writeFileSync(path.join(knowledgeDir, 'doc.json'), '{"doc_id":"k_a"}\n');
    fs.writeFileSync(path.join(knowledgeDir, '.generation'), '{"token":"old"}\n');
    fs.writeFileSync(path.join(knowledgeDir, '.index-log'), '');
    fs.writeFileSync(path.join(knowledgeDir, '.index-snapshot'), '{"version":1}\n');
    fs.writeFileSync(path.join(contextsDir, 'secret.json'), '{"text":"must not sync"}\n');
    fs.writeFileSync(path.join(root, 'compaction_status.json'), '{"state":"done"}\n');
    const committed = await commitSync(root, 'test sync');
    assert.equal(committed.ok, true);
    assert.equal(committed.committed, true);
    const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split(/\r?\n/);
    assert.ok(tracked.includes('knowledge/doc.json'));
    assert.equal(tracked.some((file) => file.startsWith('contexts/')), false);
    assert.equal(tracked.some((file) => file.includes('compaction_status')), false);
    assert.equal(tracked.some((file) => /\.generation$|\.index-log$|\.index-snapshot$/.test(file)), false);
    const status = await syncStatus(root);
    assert.equal(status.initialized, true);
    assert.equal(status.dirty, 0);
    assert.equal(status.config.role, 'host');

    // Deselecting a previously synced layer stops uploading it but must not
    // create a deletion commit that other devices would fast-forward.
    writeSyncConfig(root, { paths: ['archive'] });
    const archiveDir = path.join(root, 'archive');
    fs.mkdirSync(archiveDir, { recursive: true });
    fs.writeFileSync(path.join(archiveDir, 'archived.json'), '{"kind":"action"}\n');
    const narrowed = await commitSync(root, 'deselect contexts');
    assert.equal(narrowed.ok, true, narrowed.error);
    const trackedAfter = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split(/\r?\n/);
    assert.equal(trackedAfter.includes('knowledge/doc.json'), true);
    assert.equal(trackedAfter.includes('archive/archived.json'), true);
    assert.equal(fs.existsSync(path.join(knowledgeDir, 'doc.json')), true);

    // A sidecar tracked by an older version is removed from the index (and the
    // next commit), while the working copy remains available locally.
    execFileSync('git', ['add', '-f', 'knowledge/.generation'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'legacy tracked sidecar'], { cwd: root, stdio: 'ignore' });
    const cleaned = await commitSync(root, 'clean legacy sidecar');
    assert.equal(cleaned.ok, true, cleaned.error);
    const trackedCleaned = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split(/\r?\n/);
    assert.equal(trackedCleaned.includes('knowledge/.generation'), false);
    assert.equal(fs.existsSync(path.join(knowledgeDir, '.generation')), true);

    // "Uncheck everything" is a real, persistent setting, not a reset to the
    // default four layers. It must stop before touching the repository.
    writeSyncConfig(root, { paths: [] });
    assert.deepEqual(readSyncConfig(root).paths, []);
    const stopped = await commitSync(root, 'no layers');
    assert.equal(stopped.ok, true);
    assert.equal(stopped.committed, false);
    assert.equal(stopped.stopped, true);
    const stoppedPush = await pushSync(root, 'no layers');
    assert.equal(stoppedPush.ok, true);
    assert.equal(stoppedPush.stopped, true);
    const stoppedPull = await pullSync(root);
    assert.equal(stoppedPull.ok, true);
    assert.equal(stoppedPull.stopped, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('git sync scope narrowing does not delete the peer copy', async (t) => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('git is not installed');
    return;
  }
  const root = tempRoot();
  try {
    const remote = path.join(root, 'remote.git');
    const host = path.join(root, 'host');
    const peer = path.join(root, 'peer');
    execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
    fs.mkdirSync(path.join(host, 'knowledge'), { recursive: true });
    fs.mkdirSync(path.join(host, 'archive'), { recursive: true });
    fs.writeFileSync(path.join(host, 'knowledge', 'doc.json'), '{"doc_id":"k_a","text":"alpha"}\n');
    fs.writeFileSync(path.join(host, 'archive', 'keep.json'), '{"keep":true}\n');
    writeSyncConfig(host, { enabled: true, role: 'host', remote, paths: ['knowledge', 'archive'] });
    assert.equal((await initSync(host)).ok, true);
    assert.equal((await commitSync(host, 'initial')).ok, true);
    assert.equal((await pushSync(host, 'initial')).ok, true);

    fs.mkdirSync(peer, { recursive: true });
    writeSyncConfig(peer, { enabled: true, role: 'peer', remote, paths: ['knowledge', 'archive'] });
    assert.equal((await initSync(peer)).ok, true);
    const firstPull = await pullSync(peer);
    assert.equal(firstPull.ok, true, firstPull.error);
    assert.equal(fs.existsSync(path.join(peer, 'archive', 'keep.json')), true);

    // This device now uploads only knowledge. Its commit must not remove the
    // already-tracked archive layer from the shared remote.
    writeSyncConfig(host, { paths: ['knowledge'] });
    fs.writeFileSync(path.join(host, 'knowledge', 'new.json'), '{"doc_id":"k_new","text":"beta"}\n');
    const narrowedPush = await pushSync(host, 'narrowed scope');
    assert.equal(narrowedPush.ok, true, narrowedPush.error);
    const secondPull = await pullSync(peer);
    assert.equal(secondPull.ok, true, secondPull.error);
    assert.equal(fs.existsSync(path.join(peer, 'archive', 'keep.json')), true);
    assert.equal(fs.existsSync(path.join(peer, 'knowledge', 'new.json')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('concurrent git pushes on one root serialize instead of racing on refs', async (t) => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('git is not installed');
    return;
  }
  const root = tempRoot();
  try {
    const remote = path.join(root, 'remote.git');
    const host = path.join(root, 'host');
    execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
    fs.mkdirSync(path.join(host, 'knowledge'), { recursive: true });
    fs.writeFileSync(path.join(host, 'knowledge', 'a.json'), '{"doc_id":"k_a","text":"alpha"}\n');
    writeSyncConfig(host, { enabled: true, role: 'host', remote, paths: ['knowledge'] });
    assert.equal((await initSync(host)).ok, true);
    assert.equal((await pushSync(host, 'initial')).ok, true);

    fs.writeFileSync(path.join(host, 'knowledge', 'b.json'), '{"doc_id":"k_b","text":"beta"}\n');
    fs.writeFileSync(path.join(host, 'knowledge', 'c.json'), '{"doc_id":"k_c","text":"gamma"}\n');
    const results = await Promise.all([
      pushSync(host, 'concurrent one'),
      pushSync(host, 'concurrent two'),
    ]);
    assert.equal(results.every((row) => row.ok === true), true, JSON.stringify(results));
    const tracked = execFileSync('git', ['ls-files'], { cwd: host, encoding: 'utf8' }).split(/\r?\n/);
    assert.ok(tracked.includes('knowledge/a.json'));
    assert.ok(tracked.includes('knowledge/b.json'));
    assert.ok(tracked.includes('knowledge/c.json'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('git sync refuses to take over an existing project repository', async (t) => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('git is not installed');
    return;
  }
  const root = tempRoot();
  try {
    const project = path.join(root, 'project');
    fs.mkdirSync(path.join(project, 'src'), { recursive: true });
    fs.writeFileSync(path.join(project, 'src', 'app.js'), 'export const app = true;\n');
    execFileSync('git', ['init'], { cwd: project, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Project Owner'], { cwd: project });
    execFileSync('git', ['config', 'user.email', 'owner@example.invalid'], { cwd: project });
    execFileSync('git', ['add', '-A'], { cwd: project });
    execFileSync('git', ['commit', '-m', 'real project commit'], { cwd: project, stdio: 'ignore' });
    const commitsBefore = execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: project, encoding: 'utf8' }).trim();
    const excludeFile = path.join(project, '.git', 'info', 'exclude');
    const excludeBefore = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
    writeSyncConfig(project, {
      enabled: true,
      remote: 'ssh://example.invalid/memory.git',
      paths: ['knowledge'],
    });
    const initialized = await initSync(project);
    assert.equal(initialized.ok, false);
    assert.match(initialized.error, /\.sync\/owned|拒绝接管/);
    assert.equal(fs.existsSync(path.join(project, '.sync', 'owned')), false);
    if (excludeBefore !== '') {
      assert.equal(fs.readFileSync(excludeFile, 'utf8'), excludeBefore);
    } else {
      assert.equal(fs.existsSync(excludeFile), false);
    }
    assert.equal(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: project, encoding: 'utf8' }).trim(), commitsBefore);
    assert.equal(fs.existsSync(path.join(project, 'src', 'app.js')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('git sync pulls into a fresh peer that has no local commit yet', async (t) => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('git is not installed');
    return;
  }
  const root = tempRoot();
  try {
    const remote = path.join(root, 'remote.git');
    const host = path.join(root, 'host');
    const peer = path.join(root, 'peer');
    execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
    fs.mkdirSync(path.join(host, 'knowledge'), { recursive: true });
    execFileSync('git', ['init'], { cwd: host, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Host'], { cwd: host });
    execFileSync('git', ['config', 'user.email', 'host@example.invalid'], { cwd: host });
    fs.writeFileSync(path.join(host, 'knowledge', 'host.json'), '{"doc_id":"k_host"}\n');
    writeSyncConfig(host, { enabled: true, remote, paths: ['knowledge'] });
    // This host was initialized manually (as an old/self-managed repository);
    // mark it as owned so the new safety check does not reject it.
    fs.writeFileSync(path.join(host, '.sync', 'owned'), JSON.stringify({
      version: 1, owner: 'ai-for-memory',
    }));
    const pushed = await pushSync(host, 'host initial');
    assert.equal(pushed.ok, true, pushed.error);
    fs.writeFileSync(path.join(host, 'knowledge', 'ahead.json'), '{"doc_id":"k_ahead"}\n');
    assert.equal((await commitSync(host, 'host ahead')).ok, true);
    const aheadStatus = await syncStatus(host);
    assert.equal(aheadStatus.upstream, 'origin/main');
    assert.equal(aheadStatus.ahead, 1);
    assert.equal(aheadStatus.behind, 0);

    fs.mkdirSync(peer, { recursive: true });
    writeSyncConfig(peer, { enabled: true, remote, paths: ['knowledge'] });
    assert.equal((await initSync(peer)).ok, true);
    const pulled = await pullSync(peer);
    assert.equal(pulled.ok, true, pulled.error);
    assert.equal(fs.existsSync(path.join(peer, 'knowledge', 'host.json')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('git sync reports a missing branch instead of pretending local divergence', async (t) => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('git is not installed');
    return;
  }
  const root = tempRoot();
  try {
    const remote = path.join(root, 'remote.git');
    const seed = path.join(root, 'seed');
    const peer = path.join(root, 'peer');
    execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
    fs.mkdirSync(path.join(seed, 'knowledge'), { recursive: true });
    execFileSync('git', ['init'], { cwd: seed, stdio: 'ignore' });
    execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/master'], { cwd: seed });
    execFileSync('git', ['config', 'user.name', 'Seed'], { cwd: seed });
    execFileSync('git', ['config', 'user.email', 'seed@example.invalid'], { cwd: seed });
    fs.writeFileSync(path.join(seed, 'knowledge', 'seed.json'), '{"doc_id":"k_seed"}\n');
    execFileSync('git', ['add', '-A'], { cwd: seed });
    execFileSync('git', ['commit', '-m', 'seed master'], { cwd: seed, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: seed });
    execFileSync('git', ['push', '-u', 'origin', 'master'], { cwd: seed, stdio: 'ignore' });

    fs.mkdirSync(peer, { recursive: true });
    writeSyncConfig(peer, { enabled: true, remote, paths: ['knowledge'] });
    assert.equal((await initSync(peer)).ok, true);
    const pulled = await pullSync(peer);
    assert.equal(pulled.ok, false);
    assert.match(pulled.error, /远端没有 main 分支/);
    assert.match(pulled.error, /master/);
    assert.doesNotMatch(pulled.error, /本地与主机已分叉/);

    const pushed = await pushSync(peer, 'peer main');
    assert.equal(pushed.ok, false);
    assert.match(pushed.error, /远端已有分支 master/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('git sync never adopts or excludes files from a parent project repository', async (t) => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('git is not installed');
    return;
  }
  const root = tempRoot();
  try {
    const project = path.join(root, 'project');
    const memory = path.join(project, 'memory');
    fs.mkdirSync(memory, { recursive: true });
    execFileSync('git', ['init'], { cwd: project, stdio: 'ignore' });
    const parentExclude = path.join(project, '.git', 'info', 'exclude');
    const parentRules = '# project-owned exclude\nkeep-me\n';
    fs.writeFileSync(parentExclude, parentRules);

    writeSyncConfig(memory, {
      enabled: true,
      remote: 'ssh://example.invalid/memory.git',
      paths: ['knowledge'],
    });
    const init = await initSync(memory);
    assert.equal(init.ok, true);

    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: memory,
      encoding: 'utf8',
    }).trim();
    const canon = (value) => {
      const resolved = fs.realpathSync.native(value);
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    assert.equal(canon(top), canon(memory));
    assert.match(fs.readFileSync(parentExclude, 'utf8'), /project-owned exclude/);
    assert.match(fs.readFileSync(parentExclude, 'utf8'), /memory\//);
    const parentStatus = execFileSync('git', ['status', '--porcelain'], {
      cwd: project,
      encoding: 'utf8',
    });
    assert.doesNotMatch(parentStatus, /memory/);
    assert.equal((await syncStatus(memory)).initialized, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('云端服务可分别配置嵌入/重排的地址、模型与 API Key', async () => {
  const config = normalizeExternal({
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    apiKey: 'sk-main',
    embedBaseUrl: 'https://api.siliconflow.cn/v1',
    embedModel: 'BAAI/bge-m3',
    embedApiKey: 'sk-embed',
    rerankBaseUrl: 'https://api.jina.ai/v1',
    rerankModel: 'jina-reranker-v2-base-multilingual',
    rerankApiKey: 'sk-rerank',
  });
  assert.equal(config.embedApiKey, 'sk-embed');
  assert.equal(config.rerankApiKey, 'sk-rerank');

  const embedEp = embedEndpoint(config);
  assert.equal(embedEp.apiKey, 'sk-embed');
  assert.equal(embedEp.model, 'BAAI/bge-m3');
  const rerankEp = rerankEndpoint(config);
  assert.equal(rerankEp.apiKey, 'sk-rerank');
  assert.equal(rerankEp.model, 'jina-reranker-v2-base-multilingual');

  // 没单独配 key 的端点沿用主 key（本地服务一般留空）
  const inherited = localExternal({ apiKey: 'sk-main' });
  assert.equal(embedEndpoint(inherited).apiKey, 'sk-main');
  assert.equal(rerankEndpoint(inherited).apiKey, 'sk-main');

  // 云端 HTTPS 地址 + Bearer 鉴权头
  const request = buildRequest(embedEp, '/embeddings', { body: { input: 'hi' } });
  assert.equal(request.url, 'https://api.siliconflow.cn/v1/embeddings');
  assert.equal(request.init.headers.authorization, 'Bearer sk-embed');

  // 真发一次，确认 request 与响应解析都走云端的形状
  const seen = [];
  const fake = async (url, init) => {
    seen.push({ url, auth: init.headers.authorization });
    return new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2] }] }), { status: 200 });
  };
  const result = await embed(config, 'hello', fake);
  assert.equal(result.ok, true);
  assert.deepEqual(seen[0], {
    url: 'https://api.siliconflow.cn/v1/embeddings',
    auth: 'Bearer sk-embed',
  });
});

test('aim_ask chat returns a call trace and a source citation map', async () => {
  const tools = createTools(normalizeConfig({
    externalBaseUrl: 'http://127.0.0.1:18099/v1',
    externalModel: 'mock-chat',
    externalTimeoutMs: 5000,
  }));
  const ask = tools.find((tool) => tool.name === 'aim_ask');
  assert.ok(ask);
  const originalFetch = globalThis.fetch;
  let seen = null;
  globalThis.fetch = async (url, init) => {
    seen = { url, body: JSON.parse(init.body) };
    return new Response(JSON.stringify({
      id: 'chatcmpl-trace-1',
      created: 1700000000,
      model: 'mock-chat-v2',
      choices: [{ message: { content: '面板范围是两级目录 [1]' }, finish_reason: 'stop' }],
      usage: { total_tokens: 12 },
    }), { status: 200 });
  };
  try {
    const out = await ask.execute({
      action: 'chat',
      prompt: '总结面板范围',
      sources: [
        { id: 'k_a', text: '面板范围是两级目录', url: 'https://example.com/a' },
        { id: 'k_b', text: '未被引用的来源' },
      ],
    });
    // 调用记录：模型、地址、时间、输入指纹、输出长度、请id、tokens    assert.match(out, /调用记录：model=mock-chat-v2/);
    assert.match(out, /地址=http:\/\/127\.0\.0\.1:18099\/v1/);
    assert.match(out, /时间=\d{4}-\d{2}-\d{2}T/);
    assert.match(out, /输入 sha256:[0-9a-f]{12}/);
    assert.match(out, /输出 \d+ 字/);
    assert.match(out, /请求 id=chatcmpl-trace-1/);
    assert.match(out, /tokens=12/);
    // 来源对照：编id/url，并标明模型是否真的引用    assert.match(out, /来源对照：传2 条，模型引用 1 );
    assert.match(out, /\[1\] ✓ 已引用｜k_a｜https:\/\/example\.com\/a/);
    assert.match(out, /\[2\] · 未引用｜k_b/);
    // 编号材料确实发给了模型，system 里带引用规则    assert.equal(seen.url, 'http://127.0.0.1:18099/v1/chat/completions');
    const system = seen.body.messages.find((message) => message.role === 'system');
    assert.match(system.content, /\[1\] id=k_a url=https:\/\/example\.com\/a/);
    assert.match(system.content, /每个结论后必须用 \[1\]/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('session repair: the lifecycle replay finds a developer note outside an open step', () => {
  const events = eventsWithMisplacedNotice();
  const result = validateSessionEvents({ version: 4, isSeeded: false }, events);
  assert.equal(result.ok, false);
  assert.equal(result.index, 5);
  assert.match(result.error, /developer\/message/);

  // Moving the same event inside the step that follows makes the log valid.
  const moved = events.slice();
  moved.splice(6, 0, moved.splice(5, 1)[0]);
  moved.forEach((event, index) => { event.seq = index; });
  moved[6] = { ...moved[6], data: { ...moved[6].data, step: 2 } };
  assert.equal(validateSessionEvents({ version: 4, isSeeded: false }, moved).ok, true);
});

test('session repair: an ai-for-memory developer note is salvaged as a user notice', async (t) => {
  if (!zstdAvailable) { t.skip('node:zlib zstd is unavailable on this Node'); return; }
  const root = tempRoot();
  try {
    const { file } = writeSyntheticSessionLog(root, eventsWithMisplacedNotice());

    const scan = await scanSessionLogs(root, { deep: true });
    assert.equal(scan.logs.length, 1);
    assert.equal(scan.logs[0].status, 'corrupt');
    assert.equal(typeof scan.validator.note, 'string');
    assert.ok(['dsh', 'local'].includes(scan.logs[0].validator));
    assert.match(formatScanReport(scan), /结构损坏/);
    // A second unchanged scan is served from the mtime+size cache.
    const cached = await scanSessionLogs(root, { deep: true });
    assert.equal(cached.logs[0].status, 'corrupt');

    const dry = await repairSessionLog(file, { apply: false });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.strategy, 'salvage');
    assert.equal(dry.badIndex, 5);
    assert.equal(dry.dropped, 0);
    assert.equal(dry.repaired, false);

    const applied = await repairSessionLog(file, { apply: true, allowLocalValidatorWrite: true });
    assert.equal(applied.repaired, true);
    assert.equal(applied.strategy, 'salvage');
    assert.equal(applied.after.events, 9);
    assert.ok(applied.backupPath !== '');
    assert.ok(fs.existsSync(applied.backupPath));
    assert.match(formatRepairReport(applied), /保留全部 9 个事件/);

    const after = await repairSessionLog(file, { apply: false });
    assert.equal(after.valid, true);
    assert.equal(after.repaired, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('session repair: a message without an id is repaired in place', async (t) => {
  if (!zstdAvailable) { t.skip('node:zlib zstd is unavailable on this Node'); return; }
  const root = tempRoot();
  const readEvents = async (file) => {
    const { text } = await decodeZstdLog(fs.readFileSync(file));
    return text.split('\n').filter((line) => line !== '').slice(1).map((line) => JSON.parse(line));
  };
  try {
    // Balanced turn whose only defect is a message without its identity: the
    // format validator and the lifecycle replay both accept it, DSH's reader
    // refuses the whole conversation ("lacks an identified message").
    const events = [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'step/start', seq: 1, time: 1, data: { turn: 1, step: 1 } },
      {
        type: 'user/message', seq: 2, time: 1, surfaceOp: 'append',
        data: { role: 'user', source: { kind: 'ai-for-memory' }, content: [{ type: 'text', text: '恢复的上下文' }] },
      },
      {
        type: 'assistant/message', seq: 3, time: 1, surfaceOp: 'append',
        data: {
          turn: 1, step: 1,
          message: {
            id: 'a1', role: 'assistant',
            source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
            content: [{ type: 'text', text: 'ok' }],
          },
        },
      },
      { type: 'step/end', seq: 4, time: 1, data: { turn: 1, step: 1 } },
      { type: 'turn/end', seq: 5, time: 1, data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    assert.deepEqual(validateSessionEvents({ version: 4, isSeeded: false }, events), { ok: true });
    const shapes = validateMessageShapes(events);
    assert.equal(shapes.ok, false);
    assert.equal(shapes.index, 2);
    assert.match(shapes.error, /缺少消息 id/);

    const { file } = writeSyntheticSessionLog(root, events);
    const scan = await scanSessionLogs(root, { deep: true });
    assert.equal(scan.logs[0].status, 'corrupt');
    assert.match(scan.logs[0].error, /缺少消息 id/);

    const dry = await repairSessionLog(file, { apply: false });
    assert.equal(dry.ok, true);
    assert.equal(dry.strategy, 'identity');
    assert.equal(dry.dropped, 0);
    assert.equal(dry.after.events, events.length);
    assert.match(dry.message, /补上身份/);

    const applied = await repairSessionLog(file, { apply: true, allowLocalValidatorWrite: true });
    assert.equal(applied.repaired, true);
    assert.equal(applied.strategy, 'identity');
    assert.equal(applied.after.events, events.length);

    const repaired = await readEvents(file);
    assert.equal(repaired.length, events.length);
    assert.equal(typeof repaired[2].data.id, 'string');
    assert.ok(repaired[2].data.id.length > 0);
    assert.equal(repaired[2].data.role, 'user');
    assert.deepEqual(repaired[2].data.content, events[2].data.content);
    assert.deepEqual(repaired[2].data.source, events[2].data.source);
    // Neighbours are untouched.
    assert.deepEqual(repaired[1], events[1]);
    assert.deepEqual(repaired[3], events[3]);

    const again = await repairSessionLog(file, { apply: false });
    assert.equal(again.valid, true);
    assert.equal(again.repaired, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('session repair: identity stops at a message it cannot make valid', async (t) => {
  if (!zstdAvailable) { t.skip('node:zlib zstd is unavailable on this Node'); return; }
  const root = tempRoot();
  try {
    // `id` is missing and so is `source`: identity may only invent id/role, so
    // there is no safe plan. It must report that instead of fabricating a
    // source or falling back to truncation on its own.
    const events = [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'step/start', seq: 1, time: 1, data: { turn: 1, step: 1 } },
      {
        type: 'user/message', seq: 2, time: 1, surfaceOp: 'append',
        data: { role: 'user', content: [{ type: 'text', text: '没有来源的便条' }] },
      },
      { type: 'step/end', seq: 3, time: 1, data: { turn: 1, step: 1 } },
      { type: 'turn/end', seq: 4, time: 1, data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    const shapes = validateMessageShapes(events);
    assert.equal(shapes.ok, false);
    assert.match(shapes.error, /缺少消息 id/);

    const { file } = writeSyntheticSessionLog(root, events);
    const before = fs.readFileSync(file);
    // `auto` may fall back to truncation (documented), but it must never
    // fabricate a source, and a dry run must not write anything.
    const dry = await repairSessionLog(file, { apply: false });
    if (dry.ok) {
      assert.equal(dry.strategy, 'truncate', 'identity 不能凭空造 source，auto 只能退回截断');
      assert.ok(dry.dropped > 0);
    } else {
      assert.match(dry.error, /没有找到能通过校验的修复方案/);
    }
    const identityOnly = await repairSessionLog(file, { strategy: 'identity', apply: false });
    assert.equal(identityOnly.ok, false);
    assert.match(identityOnly.error, /没有找到能通过校验的修复方案/);
    // Nothing was written: content, seq and the missing source stay untouched.
    assert.deepEqual(fs.readFileSync(file), before);
    const scanned = await scanSessionLogs(root, { deep: true });
    assert.equal(scanned.logs[0].status, 'corrupt');
    assert.match(scanned.logs[0].error, /缺少消息 id/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('session repair: refuses a log format version it does not know', async (t) => {
  if (!zstdAvailable) { t.skip('node:zlib zstd is unavailable on this Node'); return; }
  const root = tempRoot();
  try {
    // A future DSH artifact: same file shape, version 5. The tool must report
    // it and leave it byte-for-byte alone instead of applying v4 rules.
    const sessionDir = path.join(root, '--C-work--', 'session-v5');
    fs.mkdirSync(sessionDir, { recursive: true });
    const header = {
      type: 'session', version: 5, id: 'session-v5', createdAt: 1795173530790,
      cwd: 'C:\\work', isSeeded: false, delegationDepth: 0,
    };
    const events = [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'turn/end', seq: 1, time: 1, data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    const file = path.join(sessionDir, 'session.v5.jsonl.zstd');
    fs.writeFileSync(file, encodeZstdLog([
      `${JSON.stringify(header)}\n`,
      events.map((event) => `${JSON.stringify(event)}\n`).join(''),
    ]));
    const before = fs.readFileSync(file);

    const scan = await scanSessionLogs(root, { deep: true });
    assert.equal(scan.logs[0].version, 5);
    assert.equal(scan.logs[0].status, 'unsupported');
    assert.match(scan.logs[0].error, /v5/);

    const report = await repairSessionLog(file, { apply: true, allowLocalValidatorWrite: true });
    assert.equal(report.ok, false);
    assert.match(report.error, /格式已变为 v5/);
    assert.match(report.error, /未写入任何文件/);
    assert.deepEqual(fs.readFileSync(file), before, '不认识的格式一个字节都不改');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('session repair: an unrecognized orphan event is truncated and closed', async (t) => {
  if (!zstdAvailable) { t.skip('node:zlib zstd is unavailable on this Node'); return; }
  const root = tempRoot();
  try {
    const { file } = writeSyntheticSessionLog(root, eventsWithMisplacedNotice('harness'));
    const applied = await repairSessionLog(file, { apply: true, allowLocalValidatorWrite: true });
    assert.equal(applied.repaired, true);
    assert.equal(applied.strategy, 'truncate');
    assert.equal(applied.after.events, 6);
    assert.equal(applied.dropped, 3);
    const log = fs.readFileSync(file);
    assert.ok(log.length > 0);
    const verified = await repairSessionLog(file, { apply: false });
    assert.equal(verified.valid, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('session repair: sourceEventSeqs storage ranges round-trip', () => {
  assert.deepEqual(encodeSeqRanges([1, 2, 3, 7]), [[1, 3], 7]);
  assert.deepEqual(encodeSeqRanges([5]), [5]);
  assert.deepEqual(decodeSeqRanges([[1, 3], 7]), [1, 2, 3, 7]);
  assert.deepEqual(decodeSeqRanges([]), []);
  // An 11-byte range used to expand to eight million numbers before anything
  // checked the result. Reject the expansion up front instead of allocating it.
  assert.throws(() => decodeSeqRanges([[0, 8000000]]), /展开后超过 1000000 项上限/);
  assert.throws(() => decodeSeqRanges([[0, 11]], { maxEntries: 10 }), /展开后超过 10 项上限/);
  assert.deepEqual(decodeSeqRanges([[0, 9]], { maxEntries: 10 }).length, 10);
});

test('session repair: the zstd cap is checked before inflating a frame', async (t) => {
  if (!zstdSupported()) { t.skip('node:zlib zstd is unavailable on this Node'); return; }
  // 8 MiB of one byte compresses to a few hundred bytes. The old decoder
  // inflated all of it and only then compared the result with the cap.
  const payload = Buffer.alloc(8 * 1024 * 1024, 'a');
  const artifact = zlib.zstdCompressSync(payload);
  assert.ok(artifact.length < 4096, `compressed=${artifact.length}`);
  const [frame] = scanZstdFrames(artifact).frames;
  assert.equal(frame.contentSize, payload.length);
  await assert.rejects(
    decodeZstdLog(artifact, { maxDecodedBytes: 1024 }),
    /解压后的日志超过 1024 字节上限/,
  );
  const decoded = await decodeZstdLog(artifact, { maxDecodedBytes: payload.length });
  assert.equal(decoded.text.length, payload.length);
});

test('session repair: trailing garbage and one damaged middle frame are survivable', async (t) => {
  if (!zstdSupported()) { t.skip('node:zlib zstd is unavailable on this Node'); return; }
  const clean = encodeZstdLog(['{"type":"session","version":4,"id":"s"}\n', '{"type":"event","seq":0}\n']);
  const garbage = Buffer.concat([clean, Buffer.from('not-a-frame')]);
  const scanned = scanZstdFrames(garbage);
  assert.equal(scanned.frames.length, 2);
  assert.equal(typeof scanned.tornStart, 'number');
  const decoded = await decodeZstdLog(garbage);
  assert.match(decoded.text, /"type":"session"/);

  // Corrupt only the second frame. The first (header) frame must still decode,
  // and the damage must be reported instead of throwing the whole file away.
  const frames = scanZstdFrames(clean).frames;
  assert.equal(frames.length, 2);
  const damaged = Buffer.from(clean);
  damaged[frames[1].start + 12] ^= 0xff;
  const partial = await decodeZstdLog(damaged);
  assert.equal(typeof partial.damagedStart, 'number');
  assert.match(partial.text, /"type":"session"/);
});

test('session repair: the default decode cap is 256 MiB and is read from the frame header', async (t) => {
  if (!zstdSupported()) { t.skip('node:zlib zstd is unavailable on this Node'); return; }
  assert.equal(DEFAULT_MAX_DECODED_BYTES, 256 * 1024 * 1024);
  // Synthetic frame that declares 1 GiB of content in its header and carries
  // one raw block. It must be rejected from the declaration, before any
  // allocation, and the caller may not raise the cap back to 1 GiB.
  const frame = Buffer.alloc(13);
  frame.writeUInt32LE(0xFD2FB528, 0);
  frame.writeUInt8(0xA0, 4); // contentSizeFlag=2 (4-byte size), single segment
  frame.writeUInt32LE(1024 * 1024 * 1024, 5);
  frame.writeUIntLE(9, 9, 3); // last block, raw, 1 byte
  frame[12] = 0x78;
  const [parsed] = scanZstdFrames(frame).frames;
  assert.equal(parsed.contentSize, 1024 * 1024 * 1024);
  await assert.rejects(
    decodeZstdLog(frame),
    new RegExp(`解压后的日志超过 ${DEFAULT_MAX_DECODED_BYTES} 字节上限`),
  );
  await assert.rejects(
    decodeZstdLog(frame, { maxDecodedBytes: 1024 * 1024 * 1024 }),
    new RegExp(`解压后的日志超过 ${DEFAULT_MAX_DECODED_BYTES} 字节上限`),
  );
});

test('session repair: shallow scans cap the header frame before inflating it', async (t) => {
  if (!zstdSupported()) { t.skip('node:zlib zstd is unavailable on this Node'); return; }
  const root = tempRoot();
  try {
    // A valid 8 MiB header line is a compressed bomb to a shallow scan: it
    // only needs one line, but the old readHeaderOnly() inflated the whole
    // first frame before parsing it.
    const header = {
      type: 'session',
      version: 4,
      id: 'session-bomb',
      createdAt: 1795173530790,
      cwd: 'C:\\work',
      isSeeded: false,
      pad: 'a'.repeat(8 * 1024 * 1024),
    };
    const sessionDir = path.join(root, '--C-work--', 'session-bomb');
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionDir, 'session.v4.jsonl.zstd'),
      encodeZstdLog([`${JSON.stringify(header)}\n`]),
    );
    const report = await scanSessionLogs(root, { maxDecodedBytes: 1024 });
    assert.equal(report.logs.length, 1);
    assert.equal(report.logs[0].status, 'unreadable');
    assert.match(report.logs[0].error, /1024 字节上限/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('session repair: compact re-frames a valid log without changing events', async (t) => {
  if (!zstdAvailable) { t.skip('node:zlib zstd is unavailable on this Node'); return; }
  const root = tempRoot();
  try {
    // 40 balanced turns written as one frame per event: the physical artifact is
    // deliberately wasteful, exactly like a long DSH conversation.
    const events = [];
    let seq = 0;
    for (let turn = 1; turn <= 40; turn += 1) {
      events.push({ type: 'turn/start', seq: seq++, time: turn, data: { turn } });
      events.push({ type: 'step/start', seq: seq++, time: turn, data: { turn, step: 1 } });
      events.push({
        type: 'user/message', seq: seq++, time: turn, surfaceOp: 'append',
        data: {
          id: `u${turn}`, role: 'user', source: { kind: 'user' },
          content: [{ type: 'text', text: `request ${turn} `.repeat(20) }],
        },
      });
      events.push({ type: 'step/end', seq: seq++, time: turn, data: { turn, step: 1 } });
      events.push({ type: 'turn/end', seq: seq++, time: turn, data: { turn, reason: { kind: 'completed' } } });
    }
    const header = {
      type: 'session', version: 4, id: 'session-synthetic', createdAt: 1,
      cwd: 'C:\\work', isSeeded: false, delegationDepth: 0,
    };
    const lines = [`${JSON.stringify(header)}\n`].concat(events.map((event) => `${JSON.stringify(event)}\n`));
    const sessionDir = path.join(root, '--C-work--', 'session-synthetic');
    fs.mkdirSync(sessionDir, { recursive: true });
    const file = path.join(sessionDir, 'session.v4.jsonl.zstd');
    fs.writeFileSync(file, encodeZstdLog(lines));
    const originalBytes = fs.statSync(file).size;

    const valid = await repairSessionLog(file, { apply: false });
    assert.equal(valid.valid, true);

    const dry = await repairSessionLog(file, { compact: true, apply: false });
    assert.equal(dry.repaired, false);
    assert.equal(dry.strategy, 'compact');
    assert.ok(dry.after.physicalBytes < originalBytes);

    const applied = await repairSessionLog(file, { compact: true, apply: true, allowLocalValidatorWrite: true });
    assert.equal(applied.repaired, true);
    assert.equal(applied.strategy, 'compact');
    assert.equal(applied.after.events, events.length);
    assert.ok(fs.statSync(file).size < originalBytes);
    assert.ok(fs.existsSync(applied.backupPath));

    const recheck = await repairSessionLog(file, { apply: false });
    assert.equal(recheck.valid, true);
    assert.equal(recheck.before.events, events.length);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('session repair: writing with the local validator requires an explicit opt-in', async (t) => {
  if (!zstdAvailable) { t.skip('node:zlib zstd is unavailable on this Node'); return; }
  if (dshValidatorStatus().source === 'dsh') {
    t.skip('host validator is available in this environment');
    return;
  }
  const root = tempRoot();
  try {
    const { file } = writeSyntheticSessionLog(root, eventsWithMisplacedNotice());
    const before = fs.readFileSync(file);
    const refused = await repairSessionLog(file, { apply: true });
    assert.equal(refused.ok, false);
    assert.match(refused.error, /allowLocalValidatorWrite/);
    assert.deepEqual(fs.readFileSync(file), before, 'refusal must not touch the log');
    // A dry run still works and shows the plan.
    const dry = await repairSessionLog(file, { apply: false });
    assert.equal(typeof dry.ok, 'boolean');
    assert.equal(fs.readFileSync(file).length, before.length);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('session repair: a log appended after the planning read is not overwritten', async (t) => {
  if (!zstdAvailable) { t.skip('node:zlib zstd is unavailable on this Node'); return; }
  const root = tempRoot();
  try {
    const { file } = writeSyntheticSessionLog(root, eventsWithMisplacedNotice());
    const original = fs.readFileSync(file);
    let hooked = '';
    const applied = await repairSessionLog(file, {
      apply: true,
      allowLocalValidatorWrite: true,
      _beforeWrite: (target) => {
        hooked = target;
        // Simulate DSH appending one committed batch while the plan is built.
        fs.appendFileSync(target, Buffer.from('concurrent-append'));
      },
    });
    assert.equal(hooked, file);
    assert.equal(applied.ok, false);
    assert.equal(applied.conflict, true);
    assert.match(applied.error, /未被改动/);
    assert.match(formatRepairReport(applied), /修复失败/);
    // The newer bytes survive and no backup of them was taken.
    const after = fs.readFileSync(file);
    assert.equal(after.length, original.length + 'concurrent-append'.length);
    assert.equal(after.subarray(0, original.length).equals(original), true);
    assert.equal(
      fs.readdirSync(path.dirname(file)).some((name) => name.includes('.bak-')),
      false,
      'a conflict detected before the backup must not leave one',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('session repair: compact refuses a corrupt log instead of repairing it', async (t) => {
  if (!zstdAvailable) { t.skip('node:zlib zstd is unavailable on this Node'); return; }
  const root = tempRoot();
  try {
    const header = {
      type: 'session', version: 4, id: 'session-corrupt', createdAt: 1,
      cwd: 'C:\\work', isSeeded: false, delegationDepth: 0,
    };
    const events = [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'step/start', seq: 1, time: 1, data: { turn: 1, step: 1 } },
      { type: 'session/end-seed', seq: 99, time: 2, data: {} },
    ];
    const lines = [`${JSON.stringify(header)}\n`].concat(events.map((event) => `${JSON.stringify(event)}\n`));
    const dir = path.join(root, '--C-work--', 'session-corrupt');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'session.v4.jsonl.zstd');
    fs.writeFileSync(file, encodeZstdLog(lines));
    const before = fs.readFileSync(file);
    const report = await repairSessionLog(file, { compact: true, apply: true, allowLocalValidatorWrite: true });
    assert.equal(report.ok, false);
    assert.match(report.error, /compact 只重排有效日志/);
    assert.deepEqual(fs.readFileSync(file), before, 'compact must not write a corrupt log');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('session compact: a log appended after the planning read is not re-framed', async (t) => {
  if (!zstdAvailable) { t.skip('node:zlib zstd is unavailable on this Node'); return; }
  const root = tempRoot();
  try {
    const events = [];
    let seq = 0;
    for (let turn = 1; turn <= 40; turn += 1) {
      events.push({ type: 'turn/start', seq: seq++, time: turn, data: { turn } });
      events.push({ type: 'step/start', seq: seq++, time: turn, data: { turn, step: 1 } });
      events.push({
        type: 'user/message', seq: seq++, time: turn, surfaceOp: 'append',
        data: {
          id: `u${turn}`, role: 'user', source: { kind: 'user' },
          content: [{ type: 'text', text: `request ${turn} `.repeat(20) }],
        },
      });
      events.push({ type: 'step/end', seq: seq++, time: turn, data: { turn, step: 1 } });
      events.push({ type: 'turn/end', seq: seq++, time: turn, data: { turn, reason: { kind: 'completed' } } });
    }
    const { file } = writeSyntheticSessionLog(root, events);
    const original = fs.readFileSync(file);
    const marker = Buffer.from('concurrent-append');
    const applied = await repairSessionLog(file, {
      compact: true,
      apply: true,
      allowLocalValidatorWrite: true,
      _beforeWrite: (target) => fs.appendFileSync(target, marker),
    });
    assert.equal(applied.ok, false);
    assert.equal(applied.conflict, true);
    assert.equal(applied.repaired, false);
    const after = fs.readFileSync(file);
    assert.equal(after.length, original.length + marker.length);
    assert.equal(after.subarray(0, original.length).equals(original), true);
    assert.equal(
      fs.readdirSync(path.dirname(file)).some((name) => name.includes('.bak-')),
      false,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('turn/end records the tools the turn used in the decision layer', async () => {
  const root = tempRoot();
  try {
    const events = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '改配置' }] } },
      {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'assistant',
            content: [{ type: 'tool-call', id: 'call-1', name: 'edit', arguments: '{"file_path":"src/app.ts"}' }],
          },
        },
      },
      {
        type: 'tool/result',
        data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: 'ok' }] } },
      },
      { type: 'turn/end', data: { turn: 1 } },
    ];
    const { session } = fakeSession(events);
    const handlers = new Map();
    const ctx = {
      effect: (fn) => fn(),
      on: (event, handler) => { handlers.set(event, handler); return () => {}; },
      get: () => undefined,
    };
    const config = normalizeConfig({
      root: path.join(root, 'memory'),
      autoEnabled: false,
      autoSnapshot: false,
    });
    const runtime = { counters: new Map(), pending: new Map(), activity: new Map() };
    installContextManagement(ctx, config, { registryDir: path.join(root, 'registry'), getService: ctx.get }, runtime);

    const onEvent = handlers.get('session/event');
    onEvent(session, { type: 'turn/end', data: { turn: 1 } });
    await drainContextMaintenance(runtime);
    const store = new MemoryScopes(path.join(root, 'memory')).sessionStoreFor('session-clear', {}).store;
    // The activity log is typed, not mixed into the review view.
    assert.equal(store.decisionRecords(10).length, 0);
    const rows = store.decisionRecords(10, { onlyAuto: true });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, 'turn-activity');
    assert.equal(rows[0].origin, 'auto');
    assert.equal(rows[0].outcome, 'observed');
    assert.match(rows[0].decision, /edit×1/);
    assert.match(rows[0].decision, /src\/app\.ts/);
    const status = store.status();
    assert.equal(status.decisions.total, 1);
    assert.equal(status.decisions.byOutcome.observed, 1);

    // Replaying the same turn must overwrite, not duplicate.
    onEvent(session, { type: 'turn/end', data: { turn: 1 } });
    assert.equal(store.decisionRecords(10, { onlyAuto: true }).length, 1);

    // Activity records are audit only: promote must not mine them.
    const promoted = store.promoteKnowledge({ dryRun: true });
    assert.equal(promoted.added.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('session repair refuses a log behind a directory link', () => {
  const sessions = tempRoot();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-repair-outside-'));
  try {
    fs.writeFileSync(path.join(outside, 'session.v2.jsonl.zstd'), 'canary');
    makeDirLink(outside, path.join(sessions, 'linked-session'));
    const target = path.join(sessions, 'linked-session', 'session.v2.jsonl.zstd');
    assert.throws(() => resolveSessionLogTarget(sessions, target), /只能修复/);
  } finally {
    fs.rmSync(sessions, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('aim_memory wraps its memory text in the data boundary', async () => {
  const root = tempRoot();
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(root, 'dsh-home');
  try {
    const registered = [];
    const ctx = {
      tools: { register: (tool) => { registered.push(tool); return () => {}; } },
      effect: (fn) => fn(),
      on: () => () => {},
      get: () => undefined,
    };
    apply(ctx, {});
    const memory = registered.find((tool) => tool.name === 'aim_memory');
    const exec = fakeExec(root);
    const remembered = await memory.execute({
      action: 'remember', doc_id: 'bnd_remember', text: '带边界的内容', category: 'notes',
    }, exec);
    assert.match(remembered, /<<<MEMORY-DATA/);
    assert.match(remembered, /<<<END-MEMORY-DATA>>>/);
    assert.match(remembered, /带边界的内容/);
    const learned = await memory.execute({
      action: 'learn', items: [{ text: '批量边界内容', category: 'notes' }],
    }, exec);
    assert.match(learned, /<<<MEMORY-DATA/);
    assert.match(learned, /<<<END-MEMORY-DATA>>>/);
    assert.match(learned, /批量边界内容/);
  } finally {
    process.env.DSH_HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('destructive capabilities are denied until granted', async () => {
  const root = tempRoot();
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(root, 'home');
  try {
    const registered = [];
    const ctx = {
      tools: { register: (tool) => { registered.push(tool); return () => {}; } },
      effect: (fn) => fn(),
      on: () => () => {},
      get: () => undefined,
    };
    apply(ctx, { root, toolsMode: 'full' });
    const admin = registered.find((tool) => tool.name === 'aim_memory_admin');
    const repair = registered.find((tool) => tool.name === 'aim_repair');
    const exec = { agent: { session: { id: 'session-cap', header: { cwd: root }, ownEvents: () => [] } } };

    assert.match(await admin.execute({ action: 'forget', doc_id: 'nope' }, exec), /能力未开启/);
    assert.match(await admin.execute({ action: 'export' }, exec), /能力未开启/);
    assert.match(await repair.execute({ action: 'repair', session: 'nope', apply: true }, exec), /能力未开启/);

    // Dry runs are reads: the capability gate must not block them.
    let dry;
    try {
      dry = await repair.execute({ action: 'repair', session: 'nope', apply: false }, exec);
    } catch (error) {
      dry = String(error?.message ?? error);
    }
    assert.doesNotMatch(String(dry), /能力未开启/);

    // Denials are audited with the capability id.
    const auditFile = path.join(process.env.DSH_HOME, 'ai-for-memory', 'audit.jsonl');
    const rows = fs.readFileSync(auditFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(rows.some((row) => row.action === 'capability.denied' && row.detail.startsWith('forget')));
  } finally {
    process.env.DSH_HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('capability config defaults to off and only accepts explicit true', () => {
  const off = normalizeConfig({});
  assert.equal(off.capabilityExport, false);
  assert.equal(off.capabilityForget, false);
  assert.equal(off.capabilityRepair, false);
  assert.equal(off.capabilityMcp, false);
  assert.equal(normalizeConfig({ capabilityExport: true }).capabilityExport, true);
  assert.equal(normalizeConfig({ capabilityExport: 'yes' }).capabilityExport, false);
});

test('aim_context prune confirmation needs capabilityForget', async () => {
  const root = tempRoot();
  try {
    const tools = createTools(normalizeConfig({ root, capabilityForget: false }), {});
    const contextTool = tools.find((tool) => tool.name === 'aim_context');
    assert.ok(contextTool);
    const out = await contextTool.execute({ action: 'prune', confirm: true }, fakeExec(root));
    assert.match(out, /capabilityForget/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
