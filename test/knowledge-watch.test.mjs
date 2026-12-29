import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { MemoryStore } from '../lib/store.js';
import {
  buildWatchFields,
  evaluateWatchState,
  normalizeWatchPaths,
  refreshWatchMetadata,
} from '../lib/knowledge-watch.js';
import { triggerableHit } from '../lib/trigger.js';
import { formatHits } from '../lib/tool-format.js';
import { createTools, normalizeConfig } from '../index.js';
import { buildUiState } from '../lib/ui-state.js';
import { runMemoryWriteAction } from '../lib/tool-memory-write.js';
import { tempRoot } from './helpers.mjs';

test('file bindings resolve relative paths and detect changed or missing files', () => {
  const root = tempRoot();
  try {
    const file = path.join(root, 'rule.txt');
    fs.writeFileSync(file, 'v1', 'utf8');
    const fields = buildWatchFields(['rule.txt'], root);
    assert.ok(fields);
    assert.deepEqual(fields.watch_paths, [path.resolve(file)]);
    assert.equal(evaluateWatchState(fields).stale, false);
    fs.writeFileSync(file, 'version two', 'utf8');
    const changed = evaluateWatchState(fields);
    assert.equal(changed.stale, true);
    assert.deepEqual(changed.changed, [path.resolve(file)]);
    fs.rmSync(file);
    const missing = evaluateWatchState(fields);
    assert.equal(missing.stale, true);
    assert.deepEqual(missing.missing, [path.resolve(file)]);
    assert.deepEqual(normalizeWatchPaths([], root), []);
    assert.equal(normalizeWatchPaths(undefined, root), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stale bound knowledge is flagged in search and excluded from trigger injection', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    const file = path.join(root, 'config.txt');
    fs.writeFileSync(file, 'port=8080', 'utf8');
    const watch = buildWatchFields([file], root);
    assert.ok(watch);
    const doc = store.remember({
      text: '服务端口配置在 config.txt',
      category: 'project_facts',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
      ...watch,
    });
    assert.deepEqual(doc.watch_paths, [file]);
    let hit = store.search('服务端口配置')[0];
    assert.ok(hit);
    assert.equal(hit.watch_stale, false);
    assert.equal(triggerableHit(hit), true);

    fs.writeFileSync(file, 'port=9090', 'utf8');
    hit = store.search('服务端口配置')[0];
    assert.equal(hit.watch_stale, true, 'search cache must not hide file changes');
    assert.deepEqual(hit.watch_changed, [file]);
    assert.equal(triggerableHit(hit), false);
    assert.match(formatHits('服务端口配置', [hit], 'bm25').text, /关联文件已变化/);

    const revalidated = store.revalidateKnowledge(doc.doc_id);
    assert.equal(revalidated.revision, doc.revision, 'revalidation does not rewrite the sentence');
    assert.equal(evaluateWatchState(revalidated).stale, false);
    hit = store.search('服务端口配置')[0];
    assert.equal(hit.watch_stale, false);
    assert.equal(triggerableHit(hit), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('explicit confirmation refreshes an existing binding when paths are omitted', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    const file = path.join(root, 'note.txt');
    fs.writeFileSync(file, 'one', 'utf8');
    const watch = buildWatchFields([file], root);
    const doc = store.remember({
      text: 'note.txt 记录当前约定',
      category: 'workflow_rules',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
      ...watch,
    });
    fs.writeFileSync(file, 'two-two', 'utf8');
    assert.equal(evaluateWatchState(store.documents()[0]).stale, true);
    const confirmed = store.remember({
      doc_id: doc.doc_id,
      text: doc.text,
      category: 'workflow_rules',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
      confirmed: true,
    }, { confirm: true });
    assert.equal(confirmed.revision, doc.revision);
    assert.deepEqual(confirmed.watch_paths, [file], 'omitting paths keeps the existing binding');
    assert.equal(evaluateWatchState(confirmed).stale, false);
    assert.ok(confirmed.watch_checked_at);
    // refreshWatchMetadata is the pure helper behind explicit revalidation.
    const refreshed = refreshWatchMetadata(confirmed);
    assert.equal(evaluateWatchState(refreshed).stale, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('aim_memory paths and revalidate wire the file binding through the tool', async () => {
  const root = tempRoot();
  try {
    const file = path.join(root, 'file-rule.txt');
    fs.writeFileSync(file, 'rule version one', 'utf8');
    const tool = createTools(normalizeConfig({ root }), {}).find((item) => item.name === 'aim_memory');
    assert.ok(tool);
    const exec = {
      agent: {
        session: { id: 'session-watch', header: { cwd: root }, ownEvents: () => [] },
      },
    };
    const written = await tool.execute({
      action: 'remember',
      text: 'file-rule.txt 的规则由这里决定',
      category: 'workflow_rules',
      source: 'user',
      paths: ['file-rule.txt'],
      confirm: true,
    }, exec);
    assert.match(written, /关联文件（1）/);
    const docId = written.match(/k_[0-9a-f]+/)?.[0];
    assert.ok(docId, written);
    fs.writeFileSync(file, 'rule version two is longer', 'utf8');
    const refreshed = await tool.execute({ action: 'revalidate', doc_id: docId }, exec);
    assert.match(refreshed, /已刷新知识复核状态/);
    assert.match(refreshed, /关联文件（1）/);

    const learned = await tool.execute({
      action: 'learn',
      items: [{
        text: 'file-rule.txt 的第二条绑定规则',
        category: 'workflow_rules',
        source: 'user',
        paths: ['file-rule.txt'],
      }],
      confirm: true,
    }, exec);
    assert.match(learned, /关联文件 1 个/);

    const unbound = await tool.execute({
      action: 'remember',
      text: '没有绑定文件的知识条目也可以刷新复核时间',
      category: 'project_facts',
      source: 'user',
      confirm: true,
    }, exec);
    const unboundId = unbound.match(/k_[0-9a-f]+/)?.[0];
    assert.ok(unboundId, unbound);
    const unboundReviewed = await tool.execute({ action: 'revalidate', doc_id: unboundId }, exec);
    assert.match(unboundReviewed, /该条没有关联文件|没有关联文件/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('revalidate reports unsupported stores and timestamp fallbacks', async () => {
  const base = {
    args: {},
    exec: {},
    context: { workspace: '' },
    source: { label: 'L', scope: 'session' },
    remember: async () => ({}),
    pendingLine: () => '',
    config: {},
  };
  await assert.rejects(runMemoryWriteAction('revalidate', { ...base, args: { doc_id: 'k_fake' }, store: {} }),
    /当前存储不支持 revalidate/);
  await assert.rejects(runMemoryWriteAction('revalidate', { ...base, args: { doc_id: '' }, store: {} }),
    /revalidate 需要 doc_id/);
  const fake = (doc) => ({
    ...base,
    args: { doc_id: 'k_fake' },
    store: { revalidateKnowledge: () => doc },
  });
  const updated = await runMemoryWriteAction('revalidate', fake({
    doc_id: 'k_fake',
    watch_paths: [],
    updated_at: '2026-02-03T04:05:06.000Z',
  }));
  assert.match(updated, /没有关联文件/);
  assert.match(updated, /2026-02-03T04:05:06\.000Z/);
  const blank = await runMemoryWriteAction('revalidate', fake({
    doc_id: 'k_fake',
    watch_paths: [],
  }));
  assert.match(blank, /复核时间：/);
  assert.doesNotMatch(blank, /2026-02-03/);
});

test('ui state exposes changed and missing watch paths for knowledge rows', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    const changedFile = path.join(root, 'changed.txt');
    const missingFile = path.join(root, 'missing.txt');
    fs.writeFileSync(changedFile, 'v1', 'utf8');
    fs.writeFileSync(missingFile, 'v1', 'utf8');
    const watch = buildWatchFields([changedFile, missingFile], root);
    assert.ok(watch);
    store.remember({
      doc_id: 'k_watch_ui',
      text: '两个绑定文件变化后的面板提示',
      category: 'workflow_rules',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
      ...watch,
    }, { confirm: true });
    fs.writeFileSync(changedFile, 'version two is longer', 'utf8');
    fs.rmSync(missingFile);
    const ui = buildUiState([{ store, scope: 'session', key: '', sessionId: '', label: '本对话' }]);
    const row = ui.knowledge.find((item) => item.doc_id === 'k_watch_ui');
    assert.ok(row);
    assert.equal(row.watch_stale, true);
    assert.deepEqual(row.watch_paths, [changedFile, missingFile]);
    assert.deepEqual(row.watch_changed, [changedFile]);
    assert.deepEqual(row.watch_missing, [missingFile]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
