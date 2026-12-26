import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { normalizeConfig } from '../lib/config.js';
import { drainContextMaintenance, installContextManagement } from '../lib/context-management.js';
import { createRuntimeState, pruneRuntimeStates } from '../lib/runtime-state.js';
import { MemoryScopes } from '../lib/scopes.js';
import { fakeSession, tempRoot } from './helpers.mjs';

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const LONG_TASK = '请完成整个发布流程，包含测试、签名标签、npm 发布和发布后验证';

function userMessage(text) {
  return { role: 'user', content: [{ type: 'text', text }] };
}

function completedTurn(turn, user, assistant) {
  return [
    { type: 'turn/start', data: { turn } },
    { type: 'user/message', data: userMessage(user) },
    { type: 'assistant/message', data: { turn, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: assistant }] } } },
    { type: 'turn/end', data: { turn } },
  ];
}

function installLifecycle(root, session, state) {
  const handlers = new Map();
  const disposers = [];
  const ctx = {
    effect: (fn) => {
      const cleanup = fn();
      if (typeof cleanup === 'function') disposers.push(cleanup);
      return () => { if (typeof cleanup === 'function') cleanup(); };
    },
    on: (event, handler) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    get: (service) => {
      if (service === 'tokenMeter') return { contextPressure: () => state.pressure };
      if (service === 'agents') return { get: () => state.agent };
      return undefined;
    },
  };
  const config = normalizeConfig({
    root: path.join(root, 'memory'),
    autoEnabled: true,
    autoEveryRounds: 100,
    contextUsagePercent: 50,
    autoSnapshot: false,
    autoDecisionLog: false,
    autoKnowledge: false,
    memoryTrigger: false,
    userProfileInject: false,
    ...state.config,
  });
  const runtime = state.runtime ?? { counters: new Map(), pending: new Map(), activity: new Map() };
  installContextManagement(ctx, config, { registryDir: path.join(root, 'registry'), getService: ctx.get }, runtime);
  return {
    handlers,
    runtime,
    dispose: () => {
      while (disposers.length > 0) disposers.pop()();
    },
  };
}

test('in-process runtime keeps live session state and drops only startup diagnostics', () => {
  const scope = `test-runtime-${process.pid}-${Date.now()}-${Math.random()}`;
  const first = createRuntimeState(scope);
  first.pending.set('s1', { kind: 'manual', mode: 'immediate' });
  first.counters.set('s1', 4);
  first.modelSwitchHandoffs.add('s1');
  first.health.push({ code: 'old', detail: 'stale', at: '' });

  const second = createRuntimeState(scope);
  assert.equal(second, first, 'same memory scope reuses the live bag across HMR');
  assert.deepEqual(second.pending.get('s1'), { kind: 'manual', mode: 'immediate' });
  assert.equal(second.counters.get('s1'), 4);
  assert.equal(second.modelSwitchHandoffs.has('s1'), true);
  assert.deepEqual(second.health, [], 'startup diagnostics belong to the new activation');

  const other = createRuntimeState(`${scope}-other`);
  assert.notEqual(other, first);
  assert.equal(other.pending.size, 0);
});

test('runtime registry reclaims idle memory scopes without dropping active work', () => {
  const base = `test-reclaim-${process.pid}-${Date.now()}-${Math.random()}`;
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const liveKey = `${base}-live`;
  const idleKey = `${base}-idle`;
  const staleKey = `${base}-stale`;
  const live = createRuntimeState(liveKey);
  live.pending.set('s1', { kind: 'manual' });
  const idle = createRuntimeState(idleKey);
  const stale = createRuntimeState(staleKey);
  live.__scopeTouchedAt = now - 2 * day;
  idle.__scopeTouchedAt = now - 2 * day;
  stale.__scopeTouchedAt = now - 8 * day;

  const evicted = pruneRuntimeStates({ keep: liveKey, now, idleMs: day, maxIdleMs: 7 * day });
  assert.ok(evicted.includes(idleKey), 'an idle old scope is evicted');
  assert.ok(evicted.includes(staleKey), 'an old scope with live-work flags is still reclaimed after maxIdleMs');
  assert.ok(!evicted.includes(liveKey), 'the kept scope survives pruning');
  assert.equal(createRuntimeState(liveKey), live, 'the active scope keeps its runtime bag');

  const freshKey = `${base}-fresh`;
  createRuntimeState(staleKey).__scopeTouchedAt = now - 8 * day;
  createRuntimeState(freshKey);
  assert.notEqual(createRuntimeState(staleKey), stale, 'creating a new scope also prunes another stale scope');
  assert.notEqual(createRuntimeState(idleKey), idle, 'an evicted scope starts fresh when revisited');
});

test('a disposed plugin abandons an async turn-end clear that was waiting for the agent', async () => {
  const root = tempRoot();
  try {
    const { session, log } = fakeSession([
      ...completedTurn(1, '数据库迁移和回滚已经完成', '主库现在可以切到只读校验阶段'),
      ...completedTurn(2, '接着验证索引重建', '索引重建计划已经生成'),
      ...completedTurn(3, '最后检查发布清单', '发布清单已经整理完'),
    ]);
    let releaseIdle;
    const idle = new Promise((resolve) => { releaseIdle = resolve; });
    const lifecycle = installLifecycle(root, session, {
      pressure: { pressureTokens: 100, contextWindow: 100000 },
      config: { autoEveryRounds: 1, keepRecentTurns: 1 },
      agent: {
        whenIdle: () => idle,
        runMaintenance: async (fn) => fn(),
      },
    });
    lifecycle.handlers.get('session/event')(session, { type: 'turn/end', data: { turn: 3 } });
    await drainContextMaintenance(lifecycle.runtime);
    const store = new MemoryScopes(path.join(root, 'memory')).sessionStoreFor('session-clear', {}).store;
    assert.equal(store.readCompactionStatus().state, 'started', 'the old activation reached the async wait');

    lifecycle.dispose();
    releaseIdle();
    await delay(30);

    assert.equal(log.some((event) => event.surfaceOp?.op === 'replace'), false,
      'the disposed activation must not rewrite the new activation surface');
    assert.equal(store.listContexts().length, 0, 'no archive/replacement may be committed after disposal');
    assert.equal(store.readCompactionStatus().state, 'skipped',
      'a disposed clear must not leave the status stuck at started');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cancellation during embedding selection does not rewrite the surface', async () => {
  const root = tempRoot();
  const originalFetch = globalThis.fetch;
  let releaseFetch;
  let startedFetch;
  const fetchStarted = new Promise((resolve) => { startedFetch = resolve; });
  try {
    const { session, log } = fakeSession([
      ...completedTurn(1, '数据库迁移和回滚已经完成', '主库现在可以切到只读校验阶段'),
      ...completedTurn(2, '接着验证索引重建', '索引重建计划已经生成'),
      { type: 'turn/start', data: { turn: 3 } },
      { type: 'user/message', data: userMessage('现在清理旧上下文') },
    ]);
    globalThis.fetch = async (url, init) => {
      if (!String(url).endsWith('/embeddings')) return originalFetch(url, init);
      startedFetch();
      await new Promise((resolve) => { releaseFetch = resolve; });
      const body = JSON.parse(String(init?.body ?? '{}'));
      const count = Array.isArray(body.input) ? body.input.length : 1;
      return new Response(JSON.stringify({
        data: Array.from({ length: count }, () => ({ embedding: [1, 0] })),
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const lifecycle = installLifecycle(root, session, {
      pressure: { pressureTokens: 100, contextWindow: 100000 },
      config: {
        retrievalMode: 'embedding',
        externalEmbedBaseUrl: 'http://127.0.0.1:9/v1',
        externalEmbedModel: 'embed-test',
        externalEmbedApiKey: 'test-key',
        keepRecentTurns: 1,
      },
    });
    lifecycle.runtime.pending.set(String(session.id), {
      kind: 'manual',
      mode: 'immediate',
      at: new Date().toISOString(),
    });
    const controller = new AbortController();
    const pendingStep = lifecycle.handlers.get('agent/pre-step')({
      agent: { session },
      step: 1,
      turn: 3,
      messages: [userMessage('现在清理旧上下文')],
      signal: controller.signal,
    }, () => {});
    await fetchStarted;
    controller.abort();
    releaseFetch();
    await pendingStep;
    await delay(20);
    assert.equal(log.some((event) => event.surfaceOp?.op === 'replace'), false,
      'an aborted step must not commit a context replacement');
  } finally {
    globalThis.fetch = originalFetch;
    releaseFetch?.();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a fresh activation recovers the task anchor from history instead of promoting a follow-up word', async () => {
  const root = tempRoot();
  try {
    const { session, log } = fakeSession([
      ...completedTurn(1, LONG_TASK, '第一阶段完成'),
      ...completedTurn(2, '继续', '收到'),
      { type: 'turn/start', data: { turn: 3 } },
      { type: 'user/message', data: userMessage('继续') },
    ]);
    const lifecycle = installLifecycle(root, session, {
      pressure: { pressureTokens: 90000, contextWindow: 100000 },
      config: { keepRecentTurns: 1, contextMaxTokens: 60000 },
    });
    const signal = new AbortController().signal;
    await lifecycle.handlers.get('agent/pre-step')({
      agent: { session },
      step: 1,
      turn: 3,
      messages: [userMessage('继续')],
      signal,
    }, () => {});

    const replacement = log.filter((event) => event.surfaceOp?.op === 'replace').at(-1);
    assert.ok(replacement, 'the pressure reset ran');
    const text = String(replacement.data.content[0].text);
    assert.match(text, /当前请求：请完成整个发布流程/);
    assert.doesNotMatch(text, /当前请求：继续/);
    const store = new MemoryScopes(path.join(root, 'memory')).sessionStoreFor('session-clear', {}).store;
    assert.equal(store.loadTaskState()?.task, LONG_TASK);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
