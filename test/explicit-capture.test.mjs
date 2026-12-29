import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { MemoryStore } from '../lib/store.js';
import { captureExplicitMemory, extractExplicitMemory } from '../lib/explicit-capture.js';
import { tempRoot } from './helpers.mjs';

test('explicit memory extraction is narrow and queues only clear user commitments', () => {
  assert.deepEqual(
    extractExplicitMemory('记住：发布前必须运行完整测试套件'),
    { text: '发布前必须运行完整测试套件', category: 'workflow_rules', reason: 'explicit-user-capture' },
  );
  assert.deepEqual(
    extractExplicitMemory('帮我记住，项目端口是 8080'),
    { text: '项目端口是 8080', category: 'project_facts', reason: 'explicit-user-capture' },
  );
  assert.equal(extractExplicitMemory('以后都使用 pnpm 安装依赖')?.category, 'workflow_rules');
  assert.equal(extractExplicitMemory('Please remember that the release tag must be signed')?.text,
    'the release tag must be signed');
  assert.equal(extractExplicitMemory('你还记得吗？'), null);
  assert.equal(extractExplicitMemory('以后为什么不能这样做？'), null);
  assert.equal(extractExplicitMemory('为什么测试失败了'), null);
});

test('explicit capture enters the pending queue and does not become a fact', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    const captured = captureExplicitMemory({
      store,
      sessionId: 's1',
      turn: 3,
      text: '记住：发布前必须运行完整测试套件',
    });
    assert.ok(captured);
    assert.equal(captured.created, true);
    assert.equal(captured.candidate.kind, 'candidate');
    assert.equal(captured.candidate.text, '发布前必须运行完整测试套件');
    assert.equal(captured.candidate.category, 'workflow_rules');
    assert.equal(captured.candidate.source, 'user');
    assert.equal(captured.candidate.verified, false);
    assert.equal(store.documents().length, 0, 'pending candidate must not enter retrieval');
    assert.equal(store.pendingPromotions().length, 1);

    const repeated = captureExplicitMemory({
      store,
      sessionId: 's1',
      turn: 4,
      text: '记住：发布前必须运行完整测试套件',
    });
    assert.equal(repeated?.created, false, 'same pending text is deduplicated across turns');
    assert.equal(store.pendingPromotions().length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
