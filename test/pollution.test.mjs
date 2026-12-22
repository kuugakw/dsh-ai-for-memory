import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { normalizeConfig } from '../lib/config.js';
import { installContextManagement } from '../lib/context-management.js';
import { collectTurns } from '../lib/context.js';
import { selectTurnsByTopic, textOfTurn } from '../lib/similarity.js';
import { UserProfile } from '../lib/user-profile.js';
import { formatTriggerNote } from '../lib/trigger.js';
import { MEMORY_DATA_END, MEMORY_DATA_START } from '../lib/egress.js';
import { commitSync, initSync, writeSyncConfig } from '../lib/git-sync.js';
import { fakeSession, tempRoot } from './helpers.mjs';

const LONG_TASK = '请完成整个发布流程，包含测试、签名标签、npm 发布和发布后验证';

function userMessage(text, source) {
  return {
    role: 'user',
    ...(source ? { source } : {}),
    content: [{ type: 'text', text }],
  };
}

function install(root, session, state) {
  const handlers = new Map();
  const ctx = {
    effect: (fn) => fn(),
    on: (event, handler) => { handlers.set(event, handler); return () => {}; },
    get: (service) => (service === 'tokenMeter' ? { contextPressure: () => state.pressure } : undefined),
  };
  const config = normalizeConfig({
    root: path.join(root, 'memory'),
    autoEnabled: true,
    autoEveryRounds: 100,
    contextUsagePercent: 50,
    contextMaxTokens: 60000,
    autoSnapshot: false,
    autoDecisionLog: false,
    autoKnowledge: false,
    userProfileInject: false,
    memoryTrigger: false,
    ...state.config,
  });
  installContextManagement(ctx, config, { registryDir: path.join(root, 'registry'), getService: ctx.get }, {
    counters: new Map(), pending: new Map(), activity: new Map(),
  });
  return handlers.get('agent/pre-step');
}

function ownNotices(log, nodes, summary) {
  return nodes.map((seq) => log[seq]).filter((event) => event?.type === 'user/message'
    && event.data?.source?.kind === 'ai-for-memory'
    && (summary === undefined || event.data.source.summary === summary));
}

test('topic scoring ignores plugin notices while archives keep them', () => {
  const notice = '【上下文清理】第 1 轮（与当前话题相似度 0.00）已清出当前上下文，'
    + '原文完整保存在本对话的记忆存档 context_20261121_190000_abcdef12。'
    + '需要时调用 aim_context restore（context_id=context_20261121_190000_abcdef12）即可调回。';
  const events = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: userMessage('数据库索引的 B+ 树结构怎么设计：订单表三千万行，按 created_at 做范围查询很慢。') },
    { type: 'user/message', data: userMessage(notice, { kind: 'ai-for-memory', form: 'notice', summary: '上下文清理' }) },
    { type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '先看执行计划和联合索引列顺序。' }] } } },
    { type: 'turn/end', data: { turn: 1 } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'user/message', data: userMessage('晚餐吃火锅还是烧烤：冰箱里还有番茄和牛腩，但今天不想做饭。') },
    { type: 'user/message', data: userMessage(notice, { kind: 'ai-for-memory', form: 'notice', summary: '上下文清理' }) },
    { type: 'assistant/message', data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '都可以，你定。' }] } } },
    { type: 'turn/end', data: { turn: 2 } },
  ];
  const turns = collectTurns(events);
  assert.match(turns[0].text, /上下文清理/, 'the archive still carries the notice for restore/display');
  assert.doesNotMatch(turns[0].topicText, /上下文清理/);
  assert.equal(textOfTurn(turns[0]), turns[0].topicText);
  const selection = selectTurnsByTopic(turns, { threshold: 0.05, keepRecent: 1, anchorTurns: 1 });
  assert.deepEqual(selection.keep.map((turn) => turn.turn), [2]);
  assert.deepEqual(selection.clear.map((turn) => turn.turn), [1]);
});

test('request anchor prefers the durable task and skips a request already in the step', async () => {
  const root = tempRoot();
  try {
    const events = [
      { type: 'system/message', data: { turn: 0, step: 0, message: { role: 'system', content: [{ type: 'text', text: 'SYSTEM' }] } } },
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: userMessage(LONG_TASK) },
      { type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '第一阶段完成' }] } } },
      { type: 'turn/end', data: { turn: 1 } },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'user/message', data: userMessage('继续') },
      { type: 'assistant/message', data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '收到' }] } } },
      { type: 'turn/end', data: { turn: 2 } },
      { type: 'turn/start', data: { turn: 3 } },
      { type: 'user/message', data: userMessage('Time sampled while preparing turn 3') },
    ];
    const state = { pressure: { pressureTokens: 100, contextWindow: 100000 } };
    const signal = new AbortController().signal;

    const first = fakeSession(events, 'session-anchor-task');
    const preStep = install(root, first.session, state);
    await preStep({ agent: { session: first.session }, step: 1, turn: 1, messages: [userMessage(LONG_TASK)], signal }, () => {});
    await preStep({ agent: { session: first.session }, step: 1, turn: 3, messages: [userMessage('Time sampled while preparing turn 3')], signal }, () => {});
    const anchors = ownNotices(first.log, first.nodes, '当前请求锚点');
    assert.equal(anchors.length, 1);
    assert.match(anchors[0].data.content[0].text, /请完成整个发布流程/);
    assert.doesNotMatch(anchors[0].data.content[0].text, /最后一条真实用户请求：继续/);

    const second = fakeSession(events, 'session-anchor-present');
    const preStep2 = install(root, second.session, state);
    await preStep2({ agent: { session: second.session }, step: 1, turn: 1, messages: [userMessage(LONG_TASK)], signal }, () => {});
    await preStep2({
      agent: { session: second.session },
      step: 1,
      turn: 3,
      messages: [
        userMessage('Time sampled while preparing turn 3'),
        userMessage(`【任务续接】插件清出旧上下文后写的续接包。\n当前请求：${LONG_TASK}`, {
          kind: 'ai-for-memory', form: 'notice', summary: '任务续接',
        }),
      ],
      signal,
    }, () => {});
    assert.equal(ownNotices(second.log, second.nodes, '当前请求锚点').length, 0,
      'a task already visible in the step must not be restated by the request anchor');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a restarted process replaces a still-visible request anchor instead of duplicating it', async () => {
  const root = tempRoot();
  try {
    const oldAnchor = '【上一轮请求参考】最后一条真实用户请求：旧的锚点\n'
      + '这是内部提醒，不是新请求。如果本次已经有更新的用户输入，以新输入为准；'
      + '系统时间、工具 schema 更新、插件重载都不是新任务。';
    const events = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: userMessage(LONG_TASK) },
      { type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '第一阶段完成' }] } } },
      { type: 'turn/end', data: { turn: 1 } },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'user/message', data: userMessage(oldAnchor, { kind: 'ai-for-memory', form: 'notice', summary: '当前请求锚点' }) },
      { type: 'user/message', data: userMessage('Time sampled while preparing turn 2') },
    ];
    const { session, log, nodes } = fakeSession(events, 'session-anchor-restart');
    const preStep = install(root, session, { pressure: { pressureTokens: 100, contextWindow: 100000 } });
    await preStep({
      agent: { session },
      step: 1,
      turn: 2,
      messages: [userMessage('Time sampled while preparing turn 2')],
      signal: new AbortController().signal,
    }, () => {});
    const anchors = ownNotices(log, nodes, '当前请求锚点');
    assert.equal(anchors.length, 1, 'the old visible anchor must be replaced, not duplicated');
    assert.match(anchors[0].data.content[0].text, /请完成整个发布流程/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('profile injection replaces a visible old profile and uses the memory-data boundary', async () => {
  const root = tempRoot();
  try {
    const memoryDir = path.join(root, 'memory');
    const profile = new UserProfile(memoryDir);
    profile.remember([{ text: '用户喜欢先给结论', verified: true }], { source: 'user' });
    const { session, log, nodes } = fakeSession([
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: userMessage('帮我写发布说明') },
    ], 'session-profile-replace');
    const preStep = install(root, session, {
      pressure: { pressureTokens: 100, contextWindow: 100000 },
      config: { userProfileInject: true, userProfileInjectChars: 400 },
    });
    const signal = new AbortController().signal;
    const payload = {
      agent: { session },
      step: 1,
      turn: 1,
      messages: [userMessage('帮我写发布说明')],
      signal,
    };
    await preStep(payload, () => {});
    let profiles = ownNotices(log, nodes, '用户画像');
    assert.equal(profiles.length, 1);
    assert.match(profiles[0].data.content[0].text, /用户喜欢先给结论/);
    assert.match(profiles[0].data.content[0].text, new RegExp(MEMORY_DATA_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(profiles[0].data.content[0].text, new RegExp(MEMORY_DATA_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

    profile.remember([{ text: '用户回答默认用中文', verified: true }], { source: 'user' });
    await preStep(payload, () => {});
    profiles = ownNotices(log, nodes, '用户画像');
    assert.equal(profiles.length, 1, 'the old profile notice must be replaced, not duplicated');
    assert.match(profiles[0].data.content[0].text, /用户回答默认用中文/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('trigger notes keep instructions outside the memory-data boundary', () => {
  const note = formatTriggerNote({
    kind: 'error',
    cue: '报错',
    hits: [{ doc_id: 'k1', verified: true, text: '清理前先写存档，再替换节点' }],
  });
  const start = note.indexOf(MEMORY_DATA_START);
  const end = note.indexOf(MEMORY_DATA_END);
  const row = note.indexOf('[k1]');
  assert.ok(start >= 0 && end > start && row > start && row < end, 'the memory row must sit inside the data boundary');
  assert.ok(note.indexOf('先对照这些结论再重试') > end, 'the action guidance must stay outside the data boundary');
});

test('per-device task state is excluded from git sync', async (t) => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('git is not installed');
    return;
  }
  const root = tempRoot();
  try {
    writeSyncConfig(root, {
      enabled: true,
      role: 'host',
      remote: 'ssh://example.invalid/memory.git',
      group: 'demo',
      paths: ['contexts'],
    });
    const init = await initSync(root);
    assert.equal(init.ok, true, init.error);
    const contexts = path.join(root, 'contexts');
    fs.mkdirSync(contexts, { recursive: true });
    fs.writeFileSync(path.join(contexts, 'context_20261221_190000_abcdef12.json'), '{"context_id":"context_20261221_190000_abcdef12"}\n');
    fs.writeFileSync(path.join(contexts, 'task-state.json'), '{"task":"本机任务","progress":"本机进展"}\n');
    fs.writeFileSync(path.join(contexts, 'prefix-note.json'), '{"text":"本机续接包","anchor":"本机任务"}\n');
    const committed = await commitSync(root, 'sync contexts');
    assert.equal(committed.ok, true, committed.error);
    const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split(/\r?\n/);
    assert.ok(tracked.some((file) => file.startsWith('contexts/context_')), 'archives still sync');
    assert.equal(tracked.includes('contexts/task-state.json'), false);
    assert.equal(tracked.includes('contexts/prefix-note.json'), false);

    // A file tracked by an older version is removed from the index while the
    // local working copy remains usable.
    execFileSync('git', ['add', '-f', 'contexts/task-state.json'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'legacy tracked task state'], { cwd: root, stdio: 'ignore' });
    const cleaned = await commitSync(root, 'clean legacy task state');
    assert.equal(cleaned.ok, true, cleaned.error);
    const trackedAfter = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split(/\r?\n/);
    assert.equal(trackedAfter.includes('contexts/task-state.json'), false);
    assert.equal(fs.existsSync(path.join(contexts, 'task-state.json')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
