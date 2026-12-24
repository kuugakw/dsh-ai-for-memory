import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createTools, normalizeConfig } from '../index.js';
import { fakeExec, tempRoot } from './helpers.mjs';

test('memory admin actions handle snapshots, promotion, sweep and invalid input branches', async () => {
  const root = tempRoot();
  try {
    const config = normalizeConfig({
      root,
      capabilityExport: true,
      capabilityForget: true,
      archiveExternal: false,
      knowledgeExternal: false,
      ragMode: 'local',
    });
    const runtime = { counters: new Map(), pending: new Map(), activity: new Map() };
    const tools = createTools(config, {}, runtime);
    const memory = tools.find((tool) => tool.name === 'aim_memory');
    const admin = tools.find((tool) => tool.name === 'aim_memory_admin');
    assert.ok(memory && admin);
    const exec = fakeExec(root);

    assert.match(await admin.execute({ action: 'restorepoints' }, exec), /还没有任何恢复点/);
    await memory.execute({ action: 'stage', content: '排查发布失败', kind: 'error', verify: 'fail' }, exec);
    const created = await admin.execute({ action: 'snapshot', name: 'cov', state: { step: 1 } }, exec);
    assert.match(created, /已创建快照/);
    assert.match(await admin.execute({ action: 'restorepoints' }, exec), /恢复点/);
    assert.match(await admin.execute({ action: 'list' }, exec), /cov/);
    await assert.rejects(() => admin.execute({ action: 'restore', snapshot_id: 'missing' }, exec), /未找到快照/);
    assert.match(await admin.execute({ action: 'restore', snapshot_id: 'cov' }, exec), /已恢复快照/);
    assert.match(await admin.execute({ action: 'promote', dry_run: true }, exec), /提炼|知识|已/);
    assert.match(await admin.execute({ action: 'sweep' }, exec), /TTL|过期/);
    assert.match(await admin.execute({ action: 'sweep', restore: true }, exec), /没有可恢复/);
    assert.match(await admin.execute({ action: 'index' }, exec), /不需要建立 RAG 索引/);
    assert.match(await admin.execute({ action: 'forget', doc_id: 'missing' }, exec), /未删除/);

    const exported = await admin.execute({
      action: 'export', dest: path.join('exports', 'coverage'), types: ['knowledge'], format: 'json',
    }, exec);
    assert.match(exported, /已导出/);
    assert.match(await admin.execute({ action: 'import', file: path.join(root, 'missing.json') }, exec), /导入失败/);

    const incident = await memory.execute({
      action: 'incident',
      title: '测试事故',
      severity: 'unexpected',
      status: 'resolved',
      source: 'test',
    }, exec);
    assert.match(incident, /事故已写入知识库/);
    assert.match(incident, /严重度：medium｜状态：resolved/);

    const learned = await memory.execute({
      action: 'learn',
      items: [
        null,
        { text: '批量知识一', category: 'project_facts' },
        { text: '批量知识二', category: 'project_facts', user_stated: true },
      ],
    }, exec);
    assert.match(learned, /已写入知识/);
    assert.match(learned, /跳过一条非对象条目/);

    const archive = await memory.execute({ action: 'archive' }, exec);
    assert.match(archive, /归档完成/);
    assert.match(await memory.execute({
      action: 'relate_discover', method: 'unexpected', category: 7, limit: 1, min_score: 0.9,
    }, exec), /关系候选/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('memory actions reject unknown actions and unsupported stores', async () => {
  const root = tempRoot();
  try {
    const config = normalizeConfig({ root });
    const runtime = { counters: new Map(), pending: new Map(), activity: new Map() };
    const memory = createTools(config, {}, runtime).find((tool) => tool.name === 'aim_memory');
    assert.ok(memory);
    await assert.rejects(() => memory.execute({ action: 'not-an-action' }, fakeExec(root)), /未知 action/);
    await assert.rejects(() => memory.execute({ action: 'incident' }, fakeExec(root)), /需要 title/);
    await assert.rejects(() => memory.execute({ action: 'learn', items: [] }, fakeExec(root)), /非空的 items/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
