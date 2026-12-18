import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { MemoryStore } from '../lib/store.js';
import { UserProfile, setUserEntryVisibility } from '../lib/user-profile.js';
import { listJsonlFiles, readJsonl, hourKey } from '../lib/util.js';
import { SYNC_PATHS, commitSync, initSync, pullSync, pushSync, writeSyncConfig } from '../lib/git-sync.js';
import { normalizeConfig } from '../lib/config.js';
import { createExternalApiServer } from '../lib/external-api.js';
import { tempRoot, REPO_ROOT } from './helpers.mjs';

test('staging dedup ids stay distinct across roots after merge and retention', () => {
  const rootA = tempRoot();
  const rootB = tempRoot();
  const merged = tempRoot();
  try {
    const storeA = new MemoryStore(rootA).init();
    const storeB = new MemoryStore(rootB).init();
    const first = storeA.stage({ content: 'device-A-only', kind: 'action' });
    const second = storeB.stage({ content: 'device-B-only', kind: 'action' });
    assert.equal(first.entry_index, 0);
    assert.equal(second.entry_index, 0);
    assert.notEqual(first.dedup_id, second.dedup_id);

    const store = new MemoryStore(merged).init();
    const stagingFile = path.join(store.stagingDir, `staging_${hourKey()}.jsonl`);
    fs.mkdirSync(store.stagingDir, { recursive: true });
    fs.writeFileSync(stagingFile, `${JSON.stringify(first)}\n${JSON.stringify(second)}\n`, 'utf8');

    const stats = store.archive();
    assert.equal(stats.archived, 2);
    const archiveRows = listJsonlFiles(path.join(merged, 'archive'))
      .flatMap((file) => readJsonl(file))
      .filter((row) => row.type === 'ARCHIVE_ENTRY');
    assert.deepEqual(archiveRows.map((row) => row.content).sort(), ['device-A-only', 'device-B-only']);

    const old = new Date(Date.now() - 40 * 86400000);
    fs.utimesSync(stagingFile, old, old);
    assert.equal(store.pruneStaging(30), 1);
    assert.equal(fs.existsSync(stagingFile), false);
    const afterPrune = listJsonlFiles(path.join(merged, 'archive'))
      .flatMap((file) => readJsonl(file))
      .filter((row) => row.type === 'ARCHIVE_ENTRY');
    assert.deepEqual(afterPrune.map((row) => row.content).sort(), ['device-A-only', 'device-B-only']);
  } finally {
    for (const root of [rootA, rootB, merged]) fs.rmSync(root, { recursive: true, force: true });
  }
});

test('concurrent user profile writers do not overwrite each other', async () => {
  const root = tempRoot();
  try {
    const seed = new UserProfile(root);
    seed.remember(Array.from({ length: 150 }, (_, index) => ({ text: `预置画像 ${index}` })));
    const moduleUrl = pathToFileURL(path.join(REPO_ROOT, 'lib', 'user-profile.js')).href;
    const script = [
      `import { UserProfile } from ${JSON.stringify(moduleUrl)};`,
      'new UserProfile(process.env.AIM_PROFILE_ROOT).remember([{ text: process.env.AIM_PROFILE_TEXT }]);',
    ].join('\n');
    const texts = Array.from({ length: 8 }, (_, index) => `并发画像 writer-${index}`);
    await Promise.all(texts.map((text) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, AIM_PROFILE_ROOT: root, AIM_PROFILE_TEXT: text },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`profile writer exited ${code}: ${stderr}`));
      });
    })));

    const rows = new UserProfile(root).list({ limit: 300 });
    const missing = texts.filter((text) => !rows.some((row) => row.text === text));
    assert.deepEqual(missing, []);
    assert.equal(new UserProfile(root).stats().count, 158);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('moving a profile entry at the 200-entry cap keeps the moved entry', () => {
  const root = tempRoot();
  try {
    const shared = new UserProfile(root, { scope: 'shared' });
    shared.remember(Array.from({ length: 200 }, (_, index) => ({
      text: `满画像 ${index}`,
      verified: true,
    })), { source: 'user' });
    const sessionRoot = path.join(root, 'sessions', 's_move');
    const session = new UserProfile(sessionRoot, { scope: 'session' });
    session.save({
      version: 1,
      entries: [{
        id: 'u_move',
        text: '要移动的画像',
        category: 'preferences',
        confidence: 0.9,
        verified: true,
        source: 'user',
        tags: [],
        status: 'active',
        evidence: '',
        created_at: '2020-01-01T00:00:00.000Z',
        updated_at: '2020-01-01T00:00:00.000Z',
        visibility: 'session',
        viewers: [],
      }],
      updated_at: '2020-01-01T00:00:00.000Z',
    });
    const result = setUserEntryVisibility({
      shared,
      session,
      readerKey: 's_move',
      readerSessionId: 's_move',
    }, 'u_move', 'shared');
    assert.equal(result.ok, true);
    assert.equal(shared.get('u_move')?.text, '要移动的画像');
    assert.equal(session.get('u_move'), null);
    assert.equal(shared.list({ limit: 300 }).length, 200);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('external API request_id is idempotent across server instances', async () => {
  const root = tempRoot();
  const memoryRoot = path.join(root, 'memory');
  let first;
  let second;
  try {
    const calls = [];
    const deps = {
      registryDir: root,
      version: 'test',
      listRoots: () => [{ root: memoryRoot, label: '测试记忆', workspace: root, updatedAt: '' }],
      runTool: async (tool, args) => {
        calls.push({ tool, args });
        await new Promise((resolve) => { setTimeout(resolve, 180); });
        return '知识已写入（共享层）：k_fixed\n分类：project_facts｜来源：external-api\n修订：1';
      },
    };
    const config = {
      ...normalizeConfig({
        externalApiEnabled: true,
        capabilityExternalApi: true,
        externalApiHost: '127.0.0.1',
        externalApiAllowRemote: false,
        externalApiAllowWrites: true,
        externalApiToken: 'test-token',
      }),
      externalApiPort: 0,
    };
    first = createExternalApiServer({ config, token: 'test-token', deps, log: () => {} });
    second = createExternalApiServer({ config, token: 'test-token', deps, log: () => {} });
    const addressA = await first.start();
    const addressB = await second.start();
    const post = (port) => fetch(`http://127.0.0.1:${port}/v1/remember`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot, text: '幂等写入', request_id: 'req-concurrent' }),
    });
    const [responseA, responseB] = await Promise.all([
      post(addressA.port),
      post(addressB.port),
    ]);
    assert.equal(responseA.status, 200);
    assert.equal(responseB.status, 200);
    const [bodyA, bodyB] = await Promise.all([responseA.json(), responseB.json()]);
    assert.equal(calls.length, 1);
    assert.equal([bodyA, bodyB].filter((body) => body.replayed === true).length, 1);
    assert.equal([bodyA, bodyB].filter((body) => body.replayed === false).length, 1);
  } finally {
    await first?.stop();
    await second?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('git sync includes the shared user profile when all layers are selected', async (t) => {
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
    new UserProfile(host, { scope: 'shared' }).remember([{
      text: '跨设备共享画像',
      verified: true,
    }], { source: 'user' });
    writeSyncConfig(host, { enabled: true, role: 'host', remote, paths: [...SYNC_PATHS] });
    const initialized = await initSync(host);
    assert.equal(initialized.ok, true, initialized.error);
    const committed = await commitSync(host, 'shared user profile');
    assert.equal(committed.ok, true, committed.error);
    const tracked = execFileSync('git', ['ls-files'], { cwd: host, encoding: 'utf8' })
      .split(/\r?\n/);
    assert.equal(tracked.includes('user/profile.json'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('git pull reports a live-store refresh failure instead of returning success', async (t) => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('git is not installed');
    return;
  }
  const root = tempRoot();
  let live = null;
  try {
    const remote = path.join(root, 'remote.git');
    const host = path.join(root, 'host');
    const peer = path.join(root, 'peer');
    execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
    const hostStore = new MemoryStore(host).init();
    hostStore.remember({
      doc_id: 'k_refresh',
      text: 'refresh probe fact',
      category: 'project_facts',
      source: 'user-confirmed',
    }, { confirm: true });
    hostStore.close?.();
    writeSyncConfig(host, { enabled: true, role: 'host', remote, paths: ['knowledge'] });
    assert.equal((await initSync(host)).ok, true);
    assert.equal((await commitSync(host, 'initial')).ok, true);
    assert.equal((await pushSync(host, 'initial')).ok, true);

    fs.mkdirSync(peer, { recursive: true });
    writeSyncConfig(peer, { enabled: true, role: 'peer', remote, paths: ['knowledge'] });
    assert.equal((await initSync(peer)).ok, true);
    live = new MemoryStore(peer).init();
    live.refreshAfterExternalChange = async () => {
      throw new Error('probe-reconcile-failure');
    };
    const pulled = await pullSync(peer);
    assert.equal(pulled.ok, false);
    assert.equal(pulled.pulled, true);
    assert.match(String(pulled.error), /probe-reconcile-failure/);
  } finally {
    live?.close?.();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
