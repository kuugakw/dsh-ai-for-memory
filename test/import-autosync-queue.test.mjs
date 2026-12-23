import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { MemoryStore } from '../lib/store.js';
import { MemoryScopes } from '../lib/scopes.js';
import { buildMemorySnapshot } from '../lib/export.js';
import { importMemorySnapshot, validateMemorySnapshot } from '../lib/memory-import.js';
import { autoSyncOnce } from '../lib/auto-sync.js';
import { readSyncConfig, writeSyncConfig, syncStatus } from '../lib/git-sync.js';
import { restoreDshHome, tempRoot } from './helpers.mjs';

test('portable snapshot import previews, merges by default and restores a backup', async () => {
  const root = tempRoot();
  try {
    const source = new MemoryStore(path.join(root, 'source'));
    source.remember({
      text: '发布前必须跑完整测试',
      category: 'workflow_rules',
      source: 'user',
      verified: true,
      provenance: 'user',
    }, { confirm: true });
    source.stage({ content: '刚修复了导入测试', kind: 'error', verify: 'pass' });
    source.snapshot({ name: 'before', state: { step: 1 } });
    const bundle = buildMemorySnapshot(source, { scope: 'session', sessionId: 's1' });
    assert.equal(validateMemorySnapshot(bundle).ok, true);

    const memoryRoot = path.join(root, 'target');
    const scopes = new MemoryScopes(memoryRoot, {});
    scopes.sessionStoreFor('s1', {});
    const preview = await importMemorySnapshot(memoryRoot, scopes, bundle, {
      scope: 'session',
      session: 's1',
      dryRun: true,
    });
    assert.equal(preview.ok, true, preview.error);
    assert.equal(preview.would_import.knowledge, 1);
    assert.equal(scopes.sessionStoreFor('s1', {}).store.documents().length, 0);

    const applied = await importMemorySnapshot(memoryRoot, scopes, bundle, {
      scope: 'session',
      session: 's1',
    });
    assert.equal(applied.ok, true, applied.error);
    assert.equal(applied.imported.knowledge, 1);
    assert.match(applied.backup, /backups[\\/]import-/);
    const target = scopes.sessionStoreFor('s1', {}).store;
    assert.equal(target.documents()[0].verified, true);
    assert.equal(target.stagingRecords().length, 1);
    assert.equal(target.listSnapshots().length, 1);

    const skipped = await importMemorySnapshot(memoryRoot, scopes, bundle, {
      scope: 'session',
      session: 's1',
    });
    assert.equal(skipped.ok, true, skipped.error);
    assert.equal(skipped.imported.knowledge, 0);
    assert.equal(skipped.skipped, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a malformed or oversized snapshot is rejected before writing', async () => {
  const root = tempRoot();
  try {
    const file = path.join(root, 'bad.json');
    fs.writeFileSync(file, JSON.stringify({ format: 'other' }));
    const scopes = new MemoryScopes(path.join(root, 'memory'), {});
    const result = await importMemorySnapshot(path.join(root, 'memory'), scopes, JSON.parse(fs.readFileSync(file, 'utf8')));
    assert.equal(result.ok, false);
    assert.match(result.error, /format/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('automatic knowledge extraction queues candidates instead of writing them', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    store.stage({ content: '发布前必须跑完整测试', kind: 'action', verify: 'pass' });
    const result = store.promoteKnowledge({ queue: true });
    assert.equal(result.queued.length, 1);
    assert.equal(result.added.length, 0);
    assert.equal(store.documents().length, 0);
    const pending = store.pendingPromotions();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].kind, 'candidate');
    assert.equal(pending[0].source_ref, result.queued[0].source_ref);
    assert.equal(store.removePendingPromotionById(pending[0].pending_id), 1);
    assert.equal(store.pendingPromotions().length, 0);
    store.close?.();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('optional automatic Git sync round-trips through a local bare remote', async (t) => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('git is not installed');
    return;
  }
  const root = tempRoot();
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(root, 'dsh-home');
  try {
    const remote = path.join(root, 'remote.git');
    const memory = path.join(root, 'memory');
    execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
    const store = new MemoryStore(memory).init();
    store.remember({
      text: '自动同步测试事实',
      category: 'project_facts',
      source: 'user',
      verified: true,
      provenance: 'user',
    }, { confirm: true });
    store.close?.();
    writeSyncConfig(memory, {
      enabled: true,
      auto: true,
      autoIntervalMinutes: 15,
      remote,
      paths: ['knowledge'],
    });
    const config = readSyncConfig(memory);
    assert.equal(config.auto, true);
    assert.equal(config.autoIntervalMinutes, 15);
    const result = await autoSyncOnce(memory);
    assert.equal(result.ok, true, result.error);
    const status = await syncStatus(memory);
    assert.equal(status.initialized, true);
    const tree = execFileSync('git', ['--git-dir', remote, 'ls-tree', '-r', '--name-only', 'main'], { encoding: 'utf8' });
    assert.match(tree, /knowledge\/k_/);
  } finally {
    restoreDshHome(previousHome);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
