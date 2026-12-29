import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { MemoryStore } from '../lib/store.js';
import { buildContextSnapshot, formatRestoreContext } from '../lib/context.js';
import { createTools, normalizeConfig } from '../index.js';
import { tempRoot } from './helpers.mjs';

function eventsFor(turn, user, assistant) {
  return [
    { type: 'turn/start', data: { turn } },
    { type: 'user/message', data: { content: [{ type: 'text', text: user }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: assistant }] } } },
    { type: 'turn/end', data: { turn } },
  ];
}

test('restore renders the archived work set on the newest page only', () => {
  const record = {
    context_id: 'context_test_work',
    created_at: '2026-12-29T05:00:00.000Z',
    turn_from: 1,
    turn_to: 2,
    raw_events: [
      ...eventsFor(1, '先改配置', '已改配置').map((event, seq) => ({ ...event, seq })),
      ...eventsFor(2, '再补测试', '已补测试').map((event, seq) => ({ ...event, seq: seq + 10 })),
    ],
    turns: [
      { turn: 1, user: '先改配置', assistant: '已改配置', text: '先改配置\n已改配置' },
      { turn: 2, user: '再补测试', assistant: '已补测试', text: '再补测试\n已补测试' },
    ],
    work_state: {
      files: ['src/config.js'],
      commands: ['npm test'],
      pending: ['等待审查'],
      todos: ['补充回归测试'],
      constraints: ['不要自动提交'],
      pins: [{ id: 'pin_1', text: '保留现有接口', turn: 1 }],
    },
  };
  const restored = formatRestoreContext(record, { maxChars: 2500, reasoningChars: 0 }).text;
  assert.match(restored, /工作集（存档时，非当前工作集）/);
  assert.match(restored, /src\/config\.js/);
  assert.match(restored, /补充回归测试/);
  assert.match(restored, /不要自动提交/);
  assert.match(restored, /已补测试/);
  const older = formatRestoreContext(record, { maxChars: 2500, beforeTurn: 2, reasoningChars: 0 }).text;
  assert.doesNotMatch(older, /工作集（存档时，非当前工作集）/);
  assert.match(older, /已改配置/);
});

test('context archives preserve a normalized work-state snapshot', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    const built = buildContextSnapshot(eventsFor(1, '当前任务', '正在处理'));
    assert.ok(built);
    const saved = store.saveContext({
      ...built,
      label: 'with-work',
      sessionId: 'session-work',
      work_state: {
        files: ['src/a.js'],
        todos: ['完成测试'],
        constraints: ['不改版本号'],
        unrelated: 'dropped',
      },
    });
    const loaded = store.loadContext(saved.context_id);
    assert.ok(loaded);
    assert.deepEqual(loaded.work_state.files, ['src/a.js']);
    assert.deepEqual(loaded.work_state.todos, ['完成测试']);
    assert.equal('unrelated' in loaded.work_state, false);
    const restored = formatRestoreContext(loaded, { maxChars: 4000 }).text;
    assert.match(restored, /src\/a\.js/);
    assert.match(restored, /不改版本号/);
    // Re-saving the same dialogue range with a newer working set must update
    // the archive even when the rendered conversation did not grow.
    const again = store.saveContext({
      ...built,
      label: 'with-work',
      sessionId: 'session-work',
      work_state: { files: ['src/b.js'], todos: ['补完测试'] },
    });
    assert.equal(again.context_id, saved.context_id);
    const refreshed = store.loadContext(saved.context_id);
    assert.deepEqual(refreshed.work_state.files, ['src/b.js']);
    assert.deepEqual(refreshed.work_state.todos, ['补完测试']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('aim_context save snapshots the live workstate and restore returns it', async () => {
  const root = tempRoot();
  try {
    const tool = createTools(normalizeConfig({ root }), {}).find((item) => item.name === 'aim_context');
    assert.ok(tool);
    let injected = null;
    const session = {
      id: 'session-context-work',
      header: { cwd: root },
      ownEvents: () => eventsFor(1, '继续改检索', '检索已改完'),
    };
    const exec = {
      agent: {
        session,
        inject: async (message) => { injected = message; },
      },
    };
    const work = await tool.execute({
      action: 'workstate',
      state: { files: ['src/search.js'], todos: ['补一条回归测试'] },
    }, exec);
    assert.match(work, /工作集已更新/);
    const saved = await tool.execute({ action: 'save', name: 'working-checkpoint' }, exec);
    const id = saved.match(/context_[0-9_]+_[0-9a-f]+/)?.[0];
    assert.ok(id, saved);
    const restored = await tool.execute({ action: 'restore', context_id: id }, exec);
    assert.match(restored, /下一步生效/);
    assert.ok(injected);
    const text = injected.content[0].text;
    assert.match(text, /工作集（存档时，非当前工作集）/);
    assert.match(text, /src\/search\.js/);
    assert.match(text, /补一条回归测试/);
    assert.match(text, /继续改检索/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
