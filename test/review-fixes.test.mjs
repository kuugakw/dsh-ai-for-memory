import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { MemoryStore } from '../lib/store.js';
import { MemoryScopes } from '../lib/scopes.js';
import { normalizeConfig } from '../lib/config.js';
import { createTools } from '../lib/tools.js';
import { formatConflict } from '../lib/tool-core.js';
import { deriveWorkState, formatWorkState, normalizeWorkState } from '../lib/work-state.js';
import { evaluateDecision } from '../lib/decision.js';
import { drainContextMaintenance, installContextManagement } from '../lib/context-management.js';
import { readTurnInjection } from '../lib/injection-metrics.js';
import { fakeSession, tempRoot } from './helpers.mjs';

function execWith(events, id = 'session-review', root = tempRoot()) {
  return {
    agent: {
      session: {
        id,
        header: { cwd: root },
        ownEvents: () => events,
      },
    },
  };
}

test('user_stated writes user-confirmed knowledge only after matching the current user message', async () => {
  const root = tempRoot();
  try {
    const config = normalizeConfig({ root });
    const tools = createTools(config, {});
    const memory = tools.find((tool) => tool.name === 'aim_memory');
    const user = tools.find((tool) => tool.name === 'aim_user');
    const exec = execWith([
      {
        seq: 1,
        type: 'user/message',
        data: {
          source: { kind: 'user' },
          content: [{ type: 'text', text: '记住：部署端口是 8080，测试前先备份。' }],
        },
      },
    ], 'session-user-stated', root);

    const confirmed = await memory.execute({
      action: 'remember',
      text: '部署端口是 8080',
      category: 'project_facts',
      user_stated: true,
    }, exec);
    assert.match(confirmed, /已确认/);
    const store = new MemoryScopes(root).sessionStoreFor('session-user-stated', {}).store;
    const doc = store.documents().find((row) => row.text === '部署端口是 8080');
    assert.equal(doc.verified, true);
    assert.equal(doc.provenance, 'user');
    assert.equal(doc.evidence?.[0]?.kind, 'user-message');

    // The model cannot turn an invented sentence into a user-confirmed fact by
    // setting the flag: it falls back to the unverified model path.
    const unverified = await memory.execute({
      action: 'remember',
      text: '团队使用 pnpm 管理依赖',
      category: 'project_facts',
      user_stated: true,
    }, exec);
    assert.match(unverified, /未确认/);
    assert.match(unverified, /未按用户确认写入/);
    const guessed = store.documents().find((row) => row.text === '团队使用 pnpm 管理依赖');
    assert.equal(guessed.verified, false);
    assert.equal(guessed.provenance, 'model');

    // Auto-inference is the normal path: an explicit false opts out, and an
    // unmarked call that matches the user message upgrades the same row.
    const forcedModel = await memory.execute({
      action: 'remember',
      text: '测试前先备份',
      category: 'workflow_rules',
      user_stated: false,
    }, exec);
    assert.match(forcedModel, /未确认/);
    const autoConfirmed = await memory.execute({
      action: 'remember',
      text: '测试前先备份',
      category: 'workflow_rules',
    }, exec);
    assert.match(autoConfirmed, /已确认/);
    const automatic = store.documents().find((row) => row.text === '测试前先备份');
    assert.equal(automatic.verified, true);
    assert.equal(automatic.provenance, 'user');

    const profile = await user.execute({
      action: 'remember',
      entries: [{ text: '部署端口是 8080', category: 'environment', user_stated: true }],
    }, exec);
    assert.match(profile, /用户确认/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('default all-scope search includes shared knowledge and reports hidden conversations', async () => {
  const root = tempRoot();
  try {
    const scopes = new MemoryScopes(root);
    const own = scopes.sessionStoreFor('session-search-a', { name: 'A' });
    own.store.remember({
      doc_id: 'local_fact',
      text: '项目使用 PostgreSQL 数据库',
      category: 'project_facts',
    });
    scopes.sharedStore().remember({
      doc_id: 'shared_rule',
      text: '项目规则：发布前必须运行完整测试',
      category: 'workflow_rules',
    });
    scopes.sessionStoreFor('session-search-b', { name: 'B' });
    own.store.queueKnowledgeProposal({
      update_of: 'local_fact',
      text: '项目使用 MySQL 数据库',
    });

    const config = normalizeConfig({ root });
    const search = createTools(config, {}).find((tool) => tool.name === 'aim_search');
    const exec = execWith([], 'session-search-a', root);
    const result = await search.execute({ query: '项目', mode: 'bm25' }, exec);
    assert.match(result, /shared_rule/);
    assert.match(result, /范围提示：另有 1 个对话未对外开放/);
    assert.match(result, /引用某条时写 \[c_xxxxxx\]/);
    assert.match(result, /待确认知识：1 条/);

    const excluded = await search.execute({ query: '项目', mode: 'bm25', include_shared: false }, exec);
    assert.doesNotMatch(excluded, /shared_rule/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('work-state persists structured files/commands/todos/pending/constraints and pins', async () => {
  const root = tempRoot();
  try {
    const config = normalizeConfig({ root });
    const context = createTools(config, {}).find((tool) => tool.name === 'aim_context');
    const exec = execWith([
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '必须保留旧版本' }] } },
      {
        seq: 2,
        type: 'assistant/message',
        data: {
          message: {
            content: [
              {
                type: 'tool-call', id: 'call-1', name: 'write_file',
                arguments: JSON.stringify({ path: 'src/app.js' }),
              },
              {
                type: 'tool-call', id: 'call-2', name: 'pwsh',
                arguments: JSON.stringify({ command: 'npm test' }),
              },
            ],
          },
        },
      },
      { seq: 3, type: 'tool/result', data: { call_id: 'call-1', error: true } },
    ], 'session-work-state', root);

    const updated = await context.execute({
      action: 'workstate',
      state: {
        files: ['src/app.js'],
        commands: ['npm test'],
        todos: ['补齐发布说明'],
        pending: ['修复失败测试'],
        constraints: ['必须保留旧版本'],
      },
    }, exec);
    assert.match(updated, /工作集已更新/);
    assert.match(updated, /1 个文件、1 条命令、1 项待办、1 项待处理、1 条约束/);

    const pinned = await context.execute({ action: 'pin', text: '不要删除 src/legacy.js', turn: 3 }, exec);
    assert.match(pinned, /已钉住/);
    const status = await context.execute({ action: 'status' }, exec);
    assert.match(status, /工作集：1 个文件、1 条命令、1 项待办、1 项待处理、1 条约束、1 个 pin/);

    const store = new MemoryScopes(root).sessionStoreFor('session-work-state', {}).store;
    const state = store.loadWorkState();
    assert.equal(state.files[0], 'src/app.js');
    assert.equal(state.commands[0], 'npm test');
    assert.equal(state.todos[0], '补齐发布说明');
    assert.equal(state.pending[0], '修复失败测试');
    assert.equal(state.constraints[0], '必须保留旧版本');
    assert.match(state.pins[0].text, /不要删除/);

    const derived = deriveWorkState([
      {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'tool-call', id: 'c2', name: 'write_file', arguments: '{"path":"src/b.js"}' }] } },
      },
      {
        type: 'assistant/message',
        data: { message: { content: [{ type: 'tool-call', id: 'c3', name: 'pwsh', arguments: '{"command":"npm run build"}' }] } },
      },
      {
        type: 'assistant/message',
        data: {
          message: {
            content: [
              { type: 'tool-call', id: 't1', name: 'todo_write', arguments: JSON.stringify({ todos: [{ content: '旧待办', status: 'pending' }] }) },
              { type: 'tool-call', id: 't2', name: 'todo_write', arguments: JSON.stringify({ todos: [
                { content: '已完成', status: 'completed' },
                { content: '补测试', status: 'in_progress' },
                { content: '更新文档', status: 'pending' },
              ] }) },
            ],
          },
        },
      },
      { type: 'tool/result', data: { call_id: 'c2', error: true } },
    ], { existing: normalizeWorkState({ pins: state.pins }) });
    assert.ok(derived.files.includes('src/b.js'));
    assert.ok(derived.commands.includes('npm run build'));
    assert.ok(derived.pending.some((row) => row.includes('write_file')));
    assert.deepEqual(derived.todos, ['进行中：补测试', '更新文档']);
    assert.ok(!derived.todos.includes('旧待办'));
    assert.match(formatWorkState(derived), /已钉住的关键内容/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('blocked knowledge updates enter the pending review queue', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    const base = '默认端口是 8080';
    store.remember({ text: base, category: 'project_facts', provenance: 'user', verified: true }, { confirm: true });
    const blocked = store.remember({ text: '默认端口是 8081', category: 'project_facts' });
    assert.equal(blocked.needs_confirm, true);
    assert.equal(store.pendingPromotions().length, 1);
    const pending = store.pendingPromotions()[0];
    assert.equal(pending.kind, 'update');
    assert.ok(pending.update_of);
    assert.match(formatConflict(blocked), /进入面板「待确认知识」队列/);

    const confirmed = store.remember({
      doc_id: pending.update_of,
      text: '默认端口是 8081',
      category: 'project_facts',
      provenance: 'user',
      verified: true,
    }, { confirm: true });
    assert.equal(confirmed.text, '默认端口是 8081');
    assert.equal(store.pendingPromotions().length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('decision reviews are advisory and require an explicit reversibility answer', () => {
  const missing = evaluateDecision({ decision: '关闭设置页', risk: 'low' });
  assert.equal(missing.outcome, 'needs_more_info');
  const low = evaluateDecision({ decision: '关闭设置页', risk: 'low', irreversible: false });
  assert.equal(low.outcome, 'approved');
  assert.equal(low.authorization, 'advisory-only');
});

test('turn-end clear puts the structured working set and pins into the continuation brief', async () => {
  const root = tempRoot();
  try {
    const { session, log } = fakeSession([
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '重构发布流程，必须保留旧接口' }] } },
      {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'assistant',
            content: [
              { type: 'tool-call', id: 'c1', name: 'write_file', arguments: '{"path":"src/release.js"}' },
              { type: 'text', text: '已修改发布脚本' },
            ],
          },
        },
      },
      { type: 'tool/result', data: { turn: 1, call_id: 'c1', isError: true } },
      { type: 'turn/end', data: { turn: 1 } },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } },
      {
        type: 'assistant/message',
        data: {
          turn: 2,
          step: 1,
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: '继续处理中' },
              { type: 'tool-call', id: 'c2', name: 'todo_write', arguments: JSON.stringify({ todos: [
                { content: '写回归测试', status: 'in_progress' },
                { content: '更新说明', status: 'pending' },
              ] }) },
            ],
          },
        },
      },
      { type: 'turn/end', data: { turn: 2 } },
    ], 'session-work-clear');
    const handlers = new Map();
    const ctx = {
      effect: (fn) => fn(),
      on: (event, handler) => { handlers.set(event, handler); return () => {}; },
      get: () => undefined,
    };
    const config = normalizeConfig({
      root: root + '/memory',
      autoEnabled: true,
      autoEveryRounds: 1,
      autoSnapshot: false,
      autoDecisionLog: false,
      autoKnowledge: false,
      keepRecentTurns: 1,
      keepRecentSteps: 1,
    });
    installContextManagement(ctx, config, {
      registryDir: root + '/registry',
      getService: ctx.get,
    }, { counters: new Map(), pending: new Map(), activity: new Map() });
    const preStep = handlers.get('agent/pre-step');
    const onSessionEvent = handlers.get('session/event');
    await preStep({
      agent: { session },
      step: 1,
      turn: 1,
      messages: [{ role: 'user', content: [{ type: 'text', text: '重构发布流程，必须保留旧接口' }] }],
      signal: new AbortController().signal,
    }, () => {});
    const store = new MemoryScopes(root + '/memory').sessionStoreFor('session-work-clear', {}).store;
    store.saveWorkState({
      files: ['src/release.js'],
      pins: [{ text: '保留旧接口', turn: 1 }],
    });
    store.queueKnowledgeProposal({ update_of: 'k_missing', text: '发布前需要确认签名' });
    onSessionEvent(session, { type: 'turn/end', data: { turn: 2 } });
    let brief = '';
    for (let attempt = 0; attempt < 300 && brief === ''; attempt += 1) {
      brief = String(log.filter((event) => event.surfaceOp?.op === 'replace')
        .at(-1)?.data?.content?.[0]?.text ?? '');
      if (brief === '') await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.match(brief, /工作集（插件根据会话自动整理/);
    assert.match(brief, /已改文件：src\/release\.js/);
    assert.match(brief, /已钉住的关键内容/);
    assert.match(brief, /保留旧接口/);
    assert.match(brief, /待办清单：进行中：写回归测试；更新说明/);
    assert.match(brief, /待确认知识：1 条/);
    let injection = readTurnInjection(store.root);
    for (let attempt = 0; attempt < 300 && !injection.some((row) => row.turn === 2 && row.bySource?.reset?.tokens > 0); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      injection = readTurnInjection(store.root);
    }
    assert.ok(injection.some((row) => row.turn === 2 && row.bySource?.reset?.tokens > 0),
      `turn-end reset injection must be metered under the ending turn: ${JSON.stringify(injection)}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('new-task constraint extraction ignores prior turns whose user messages carry no turn field', () => {
  const state = deriveWorkState([
    { type: 'user/message', data: { content: [{ type: 'text', text: '必须使用旧接口' }] } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'user/message', data: { content: [{ type: 'text', text: '不要提交密钥' }] } },
  ], { minTurn: 2 });
  assert.deepEqual(state.constraints, ['不要提交密钥']);
});

test('disabled aim_memory suppresses automatic digest staging at turn end', async () => {
  const root = tempRoot();
  try {
    const { session } = fakeSession([
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '记录一个不应自动入队的步骤' }] } },
      { type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '已经完成该步骤' }] } } },
      { type: 'turn/end', data: { turn: 1 } },
    ], 'session-disabled-memory');
    const handlers = new Map();
    const ctx = {
      effect: (fn) => fn(),
      on: (event, handler) => { handlers.set(event, handler); return () => {}; },
      get: () => undefined,
    };
    const runtime = { counters: new Map(), pending: new Map(), activity: new Map() };
    installContextManagement(ctx, normalizeConfig({
      root: root + '/memory',
      autoEnabled: true,
      autoEveryRounds: 1,
      autoSnapshot: false,
      autoDecisionLog: false,
      disabledFeatures: ['aim_memory'],
    }), { registryDir: root + '/registry', getService: ctx.get }, runtime);
    const store = new MemoryScopes(root + '/memory').sessionStoreFor('session-disabled-memory', {}).store;
    handlers.get('session/event')(session, { type: 'turn/end', data: { turn: 1 } });
    await drainContextMaintenance(runtime);
    assert.deepEqual(store.stagingRecords(), [], 'disabled aim_memory must not stage a turn digest');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
