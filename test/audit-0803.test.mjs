import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

import { MemoryStore } from '../lib/store.js';
import { UserProfile, setUserEntryVisibility } from '../lib/user-profile.js';
import { listJsonlFiles, readJsonl, hourKey } from '../lib/util.js';
import { SYNC_PATHS, commitSync, initSync, pullSync, pushSync, rebaseSync, writeSyncConfig } from '../lib/git-sync.js';
import { normalizeConfig } from '../lib/config.js';
import { EXTERNAL_API_IDEMPOTENCY_LIMITS, createExternalApiServer } from '../lib/external-api.js';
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

test('push undoes its just-created commit when remote main is ahead', async (t) => {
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
    fs.writeFileSync(path.join(host, 'knowledge', 'base.json'), '{"doc_id":"k_base"}\n');
    writeSyncConfig(host, { enabled: true, role: 'host', remote, paths: ['knowledge'] });
    assert.equal((await initSync(host)).ok, true);
    assert.equal((await commitSync(host, 'initial')).ok, true);
    assert.equal((await pushSync(host, 'initial')).ok, true);

    fs.mkdirSync(peer, { recursive: true });
    writeSyncConfig(peer, { enabled: true, role: 'peer', remote, paths: ['knowledge'] });
    assert.equal((await initSync(peer)).ok, true);
    const firstPull = await pullSync(peer);
    assert.equal(firstPull.ok, true, firstPull.error);

    fs.writeFileSync(path.join(host, 'knowledge', 'remote.json'), '{"doc_id":"k_remote"}\n');
    const hostPush = await pushSync(host, 'host advance');
    assert.equal(hostPush.ok, true, hostPush.error);

    fs.writeFileSync(path.join(peer, 'knowledge', 'local.json'), '{"doc_id":"k_local"}\n');
    const peerHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: peer, encoding: 'utf8' }).trim();
    const stalePush = await pushSync(peer, 'peer local change');
    assert.equal(stalePush.ok, false);
    assert.match(String(stalePush.error), /远端 main 已有/);
    assert.match(String(stalePush.error), /已撤销本次新建的本地提交/);
    const stillHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: peer, encoding: 'utf8' }).trim();
    assert.equal(stillHead, peerHead, 'preflight must not create a local commit before rejecting');
    assert.match(execFileSync('git', ['status', '--porcelain'], { cwd: peer, encoding: 'utf8' }), /local\.json/);

    // The point of refusing before commit: the normal ff-only pull remains usable.
    const recovered = await pullSync(peer);
    assert.equal(recovered.ok, true, recovered.error);
    assert.equal(fs.existsSync(path.join(peer, 'knowledge', 'remote.json')), true);
    assert.equal(fs.existsSync(path.join(peer, 'knowledge', 'local.json')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('explicit rebase recovers a diverged peer and refuses a dirty worktree', async (t) => {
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
    fs.writeFileSync(path.join(host, 'knowledge', 'base.json'), '{"doc_id":"k_base"}\n');
    writeSyncConfig(host, { enabled: true, role: 'host', remote, paths: ['knowledge'] });
    assert.equal((await initSync(host)).ok, true);
    assert.equal((await commitSync(host, 'initial')).ok, true);
    assert.equal((await pushSync(host, 'initial')).ok, true);
    fs.mkdirSync(peer, { recursive: true });
    writeSyncConfig(peer, { enabled: true, role: 'peer', remote, paths: ['knowledge'] });
    assert.equal((await initSync(peer)).ok, true);
    assert.equal((await pullSync(peer)).ok, true);

    fs.writeFileSync(path.join(host, 'knowledge', 'remote.json'), '{"doc_id":"k_remote"}\n');
    assert.equal((await pushSync(host, 'host advance')).ok, true);
    fs.writeFileSync(path.join(peer, 'knowledge', 'local.json'), '{"doc_id":"k_local"}\n');
    const dirty = await rebaseSync(peer);
    assert.equal(dirty.ok, false);
    assert.match(String(dirty.error), /未提交改动/);
    assert.equal(fs.readFileSync(path.join(peer, 'knowledge', 'local.json'), 'utf8'),
      '{"doc_id":"k_local"}\n');
    assert.equal((await commitSync(peer, 'peer local change')).ok, true);

    const blocked = await pullSync(peer);
    assert.equal(blocked.ok, false, 'fast-forward-only pull must keep refusing divergence');
    const rebased = await rebaseSync(peer);
    assert.equal(rebased.ok, true, rebased.error);
    assert.equal(rebased.rebased, true);
    assert.equal(fs.existsSync(path.join(peer, 'knowledge', 'remote.json')), true);
    assert.equal(fs.existsSync(path.join(peer, 'knowledge', 'local.json')), true);
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: peer, encoding: 'utf8' }).trim(), '');

    const pushed = await pushSync(peer, 'rebased local change');
    assert.equal(pushed.ok, true, pushed.error);
    assert.equal((await pullSync(host)).ok, true);
    assert.equal(fs.existsSync(path.join(host, 'knowledge', 'local.json')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rebaseSync aborts a conflicting rebase and leaves local commits untouched', async (t) => {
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
    fs.writeFileSync(path.join(host, 'knowledge', 'base.json'), '{"v":"base"}\n');
    writeSyncConfig(host, { enabled: true, role: 'host', remote, paths: ['knowledge'] });
    assert.equal((await initSync(host)).ok, true);
    assert.equal((await commitSync(host, 'initial')).ok, true);
    assert.equal((await pushSync(host, 'initial')).ok, true);
    fs.mkdirSync(peer, { recursive: true });
    writeSyncConfig(peer, { enabled: true, role: 'peer', remote, paths: ['knowledge'] });
    assert.equal((await initSync(peer)).ok, true);
    assert.equal((await pullSync(peer)).ok, true);

    fs.writeFileSync(path.join(host, 'knowledge', 'base.json'), '{"v":"remote"}\n');
    assert.equal((await pushSync(host, 'host change')).ok, true);
    fs.writeFileSync(path.join(peer, 'knowledge', 'base.json'), '{"v":"local"}\n');
    assert.equal((await commitSync(peer, 'peer conflicting change')).ok, true);
    const before = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: peer, encoding: 'utf8' }).trim();
    const result = await rebaseSync(peer);
    assert.equal(result.ok, false);
    assert.match(String(result.error), /冲突文件/);
    assert.match(String(result.error), /knowledge\/base\.json/);
    assert.match(String(result.error), /已中止 rebase/);
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: peer, encoding: 'utf8' }).trim(), before);
    assert.equal(fs.readFileSync(path.join(peer, 'knowledge', 'base.json'), 'utf8').trim(), '{"v":"local"}');
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: peer, encoding: 'utf8' }).trim(), '');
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

test('push waits for a slow staging writer and publishes a complete JSONL file', async (t) => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('git is not installed');
    return;
  }
  const root = tempRoot();
  let child = null;
  try {
    const remote = path.join(root, 'remote.git');
    const host = path.join(root, 'host');
    execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
    const store = new MemoryStore(host).init();
    store.stage({ content: 'initial staging record' });
    const stagingFiles = listJsonlFiles(store.stagingDir);
    assert.equal(stagingFiles.length, 1);
    const stagingFile = stagingFiles[0];
    const fullContent = `${fs.readFileSync(stagingFile, 'utf8')}${JSON.stringify({
      dedup_id: 'slow-complete-marker',
      kind: 'action',
      content: 'slow complete marker',
      source: 'test',
      risk: 'low',
      verify: 'pending',
    })}\n`;
    const fullFile = path.join(root, 'full-content.jsonl');
    const markerFile = path.join(root, 'writer-ready');
    fs.writeFileSync(fullFile, fullContent, 'utf8');
    writeSyncConfig(host, { enabled: true, role: 'host', remote, paths: ['staging'] });
    assert.equal((await initSync(host)).ok, true);
    assert.equal((await pushSync(host, 'initial staging')).ok, true);

    const utilUrl = pathToFileURL(path.join(REPO_ROOT, 'lib', 'util.js')).href;
    const script = [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      `import { withFileLockSync } from ${JSON.stringify(utilUrl)};`,
      'const root = process.env.AIM_SYNC_ROOT;',
      'const file = process.env.AIM_STAGING_FILE;',
      'const marker = process.env.AIM_READY_MARKER;',
      'const content = fs.readFileSync(process.env.AIM_FULL_CONTENT, "utf8");',
      "withFileLockSync(path.join(root, 'staging', '.write.lock'), () => {",
      '  fs.writeFileSync(file, "");',
      '  fs.writeFileSync(marker, "ready");',
      '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);',
      '  fs.writeFileSync(file, content);',
      '}, { timeoutMs: 30000, staleMs: 30000 });',
    ].join('\n');
    child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: {
        ...process.env,
        AIM_SYNC_ROOT: host,
        AIM_STAGING_FILE: stagingFile,
        AIM_READY_MARKER: markerFile,
        AIM_FULL_CONTENT: fullFile,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let childError = '';
    child.stderr.on('data', (chunk) => { childError += chunk.toString(); });
    const childDone = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(childError))));
    });
    const waitStarted = Date.now();
    while (!fs.existsSync(markerFile)) {
      if (Date.now() - waitStarted > 5000) throw new Error('staging writer did not reach the pause point');
      await new Promise((resolve) => { setTimeout(resolve, 20); });
    }
    const pushed = await pushSync(host, 'slow staging');
    await childDone;
    assert.equal(pushed.ok, true, pushed.error);
    const relative = path.relative(host, stagingFile).split(path.sep).join('/');
    const published = execFileSync('git', ['show', `HEAD:${relative}`], {
      cwd: host,
      encoding: 'utf8',
    });
    assert.match(published, /slow complete marker/);
    const rows = published.trim().split(/\r?\n/).filter(Boolean);
    assert.ok(rows.length >= 2);
    for (const row of rows) JSON.parse(row);
  } finally {
    if (child && child.exitCode === null) child.kill();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('request_id record save failure does not report success or rerun the write', async () => {
  const root = tempRoot();
  const memoryRoot = path.join(root, 'memory');
  const rootHash = createHash('sha256').update(path.resolve(memoryRoot)).digest('hex').slice(0, 32);
  const recordFile = path.join(root, 'external-api-idempotency', `${rootHash}.json`);
  const calls = [];
  let handle;
  try {
    handle = createExternalApiServer({
      config: {
        ...normalizeConfig({
          externalApiEnabled: true,
          capabilityExternalApi: true,
          externalApiHost: '127.0.0.1',
          externalApiAllowRemote: false,
          externalApiAllowWrites: true,
          externalApiToken: 'test-token',
        }),
        externalApiPort: 0,
      },
      token: 'test-token',
      deps: {
        registryDir: root,
        version: 'test',
        listRoots: () => [{ root: memoryRoot, label: '测试记忆', workspace: root, updatedAt: '' }],
        runTool: async (tool, args) => {
          calls.push({ tool, args });
          if (calls.length === 1) {
            fs.rmSync(recordFile, { force: true });
            fs.mkdirSync(recordFile, { recursive: true });
          }
          return '知识已写入（共享层）：k_fixed\n分类：project_facts｜来源：external-api\n修订：1';
        },
      },
      log: () => {},
    });
    const address = await handle.start();
    const post = () => fetch(`http://127.0.0.1:${address.port}/v1/remember`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot, text: '幂等写入', request_id: 'req-unwritable' }),
    });
    const first = await post();
    assert.equal(first.status, 500);
    const second = await post();
    assert.equal(second.status, 500);
    assert.equal(calls.length, 1, 'a failed request_id record must not lead to a second write tool call');
  } finally {
    await handle?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('batch profile remember reports only entries retained by the 200 cap', () => {
  const root = tempRoot();
  try {
    const profile = new UserProfile(root, { scope: 'shared' });
    const result = profile.remember(
      Array.from({ length: 250 }, (_, index) => ({ text: `batch-entry-${index}` })),
      { source: 'model' },
    );
    const finalRows = profile.list({ limit: 300 });
    const finalIds = new Set(finalRows.map((row) => row.id));
    assert.equal(finalRows.length, 200);
    assert.equal(result.added.length, 200);
    assert.equal(result.added.every((row) => finalIds.has(row.id)), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('external API request_id log is bounded by entry count and bytes', async () => {
  const root = tempRoot();
  const memoryRoot = path.join(root, 'memory');
  const rootHash = createHash('sha256').update(path.resolve(memoryRoot)).digest('hex').slice(0, 32);
  const recordFile = path.join(root, 'external-api-idempotency', `${rootHash}.json`);
  let handle;
  try {
    const entries = {};
    const now = Date.now();
    for (let index = 0; index < 250; index += 1) {
      entries[`old-${index}`] = {
        at: now - (index + 1) * 1000,
        fingerprint: `old-${index}`,
        body: { ok: true, text: 'x'.repeat(5000), replayed: false },
      };
    }
    fs.mkdirSync(path.dirname(recordFile), { recursive: true });
    fs.writeFileSync(recordFile, `${JSON.stringify({ version: 1, entries })}\n`, 'utf8');
    handle = createExternalApiServer({
      config: {
        ...normalizeConfig({
          externalApiEnabled: true,
          capabilityExternalApi: true,
          externalApiHost: '127.0.0.1',
          externalApiAllowRemote: false,
          externalApiAllowWrites: true,
          externalApiToken: 'test-token',
        }),
        externalApiPort: 0,
      },
      token: 'test-token',
      deps: {
        registryDir: root,
        version: 'test',
        listRoots: () => [{ root: memoryRoot, label: '测试记忆', workspace: root, updatedAt: '' }],
        runTool: async () => '知识已写入（共享层）：k_fixed\n分类：project_facts｜来源：external-api\n修订：1',
      },
      log: () => {},
    });
    const address = await handle.start();
    const response = await fetch(`http://127.0.0.1:${address.port}/v1/remember`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot, text: '边界测试', request_id: 'bounded-new' }),
    });
    assert.equal(response.status, 200);
    const raw = fs.readFileSync(recordFile, 'utf8');
    const record = JSON.parse(raw);
    assert.ok(Object.keys(record.entries).length <= EXTERNAL_API_IDEMPOTENCY_LIMITS.maxEntries);
    assert.ok(Buffer.byteLength(raw, 'utf8') <= EXTERNAL_API_IDEMPOTENCY_LIMITS.maxBytes);
    assert.equal(Boolean(record.entries['bounded-new']?.body), true);
  } finally {
    await handle?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('retrying a shared scope move removes a leftover session copy', () => {
  const root = tempRoot();
  try {
    const shared = new UserProfile(root, { scope: 'shared' });
    const sessionRoot = path.join(root, 'sessions', 's_retry_shared');
    const session = new UserProfile(sessionRoot, { scope: 'session' });
    const row = {
      id: 'u_interrupted',
      text: '中断后重试的共享画像',
      category: 'preferences',
      confidence: 0.9,
      verified: true,
      source: 'user',
      tags: [],
      status: 'active',
      evidence: '',
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
      visibility: 'shared',
      viewers: [],
    };
    shared.save({ version: 1, entries: [row], updated_at: row.updated_at });
    session.save({
      version: 1,
      entries: [{ ...row, visibility: 'viewers', viewers: ['s_other'] }],
      updated_at: row.updated_at,
    });
    const result = setUserEntryVisibility({
      shared,
      session,
      readerKey: 's_retry_shared',
      readerSessionId: 's_retry_shared',
    }, row.id, 'shared');
    assert.equal(result.ok, true);
    assert.equal(shared.get(row.id)?.visibility, 'shared');
    assert.equal(session.get(row.id), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
