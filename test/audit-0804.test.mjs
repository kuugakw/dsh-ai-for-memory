import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { normalizeConfig } from '../lib/config.js';
import { createExternalApiServer } from '../lib/external-api.js';
import { initSync, pullSync, pushSync, writeSyncConfig } from '../lib/git-sync.js';
import { MemoryScopes, sessionCreationGate, sessionKey } from '../lib/scopes.js';
import { MemoryStore } from '../lib/store.js';
import { withFileLock } from '../lib/util.js';
import { tempRoot, REPO_ROOT } from './helpers.mjs';

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function spawnNode(script, env) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const done = new Promise((resolve) => {
    child.on('error', (error) => resolve({ code: -1, stderr: `${stderr}${String(error)}` }));
    child.on('close', (code) => resolve({ code: code ?? -1, stderr }));
  });
  return { child, done };
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(20);
  }
  return predicate();
}

function externalConfig() {
  return {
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
}

test('first-time conversation creation waits on the sync inventory gate', async () => {
  const root = tempRoot();
  const gate = sessionCreationGate(root);
  const key = sessionKey('audit-0804-gate-session');
  let release;
  let holding;
  try {
    holding = withFileLock(gate, () => new Promise((resolve) => { release = resolve; }), {
      timeoutMs: 30000,
      staleMs: 30000,
    });
    const scopes = new MemoryScopes(root);
    let settled = false;
    const touching = scopes.touchAsync(key, { public: true }).then((meta) => {
      settled = true;
      return meta;
    });
    await delay(150);
    assert.equal(settled, false, 'new conversation directory creation must wait for the sync inventory gate');
    release();
    await holding;
    const meta = await touching;
    assert.equal(meta.public, true);
    assert.equal(fs.existsSync(path.join(root, 'sessions', key, 'session.json')), true);
  } finally {
    release?.();
    await holding?.catch(() => {});
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('same-instance in-flight request_id with different text returns 409', async () => {
  const root = tempRoot();
  const memoryRoot = path.join(root, 'memory');
  const calls = [];
  let enteredResolve;
  let releaseTool;
  const entered = new Promise((resolve) => { enteredResolve = resolve; });
  const toolGate = new Promise((resolve) => { releaseTool = resolve; });
  let handle;
  try {
    handle = createExternalApiServer({
      config: externalConfig(),
      token: 'test-token',
      deps: {
        registryDir: root,
        version: 'test',
        listRoots: () => [{ root: memoryRoot, label: '测试记忆', workspace: root, updatedAt: '' }],
        runTool: async (tool, args) => {
          calls.push({ tool, args });
          enteredResolve();
          await toolGate;
          return '知识已写入（共享层）：k_fixed\n分类：project_facts｜来源：external-api\n修订：1';
        },
      },
      log: () => {},
    });
    const address = await handle.start();
    const post = (text) => fetch(`http://127.0.0.1:${address.port}/v1/remember`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot, text, request_id: 'req-same-instance-conflict' }),
    });
    const first = post('FIRST-REQUEST-TEXT');
    await entered;
    const second = post('DIFFERENT-SECOND-REQUEST-TEXT');
    const early = await Promise.race([
      second.then((response) => response),
      delay(500).then(() => null),
    ]);
    assert.ok(early, 'a conflicting in-flight request must not borrow the first request execution');
    assert.equal(early.status, 409);
    assert.match((await early.json()).error, /不同/);
    releaseTool();
    const firstResponse = await first;
    assert.equal(firstResponse.status, 200);
    const firstBody = await firstResponse.json();
    assert.equal(firstBody.replayed, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].args.text, 'FIRST-REQUEST-TEXT');
  } finally {
    releaseTool?.();
    await handle?.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('same-instance concurrent identical request_id is marked as a replay', async () => {
  const root = tempRoot();
  const memoryRoot = path.join(root, 'memory');
  const calls = [];
  let enteredResolve;
  let releaseTool;
  const entered = new Promise((resolve) => { enteredResolve = resolve; });
  const toolGate = new Promise((resolve) => { releaseTool = resolve; });
  let handle;
  try {
    handle = createExternalApiServer({
      config: externalConfig(),
      token: 'test-token',
      deps: {
        registryDir: root,
        version: 'test',
        listRoots: () => [{ root: memoryRoot, label: '测试记忆', workspace: root, updatedAt: '' }],
        runTool: async (tool, args) => {
          calls.push({ tool, args });
          enteredResolve();
          await toolGate;
          return '知识已写入（共享层）：k_fixed\n分类：project_facts｜来源：external-api\n修订：1';
        },
      },
      log: () => {},
    });
    const address = await handle.start();
    const post = () => fetch(`http://127.0.0.1:${address.port}/v1/remember`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        root: memoryRoot,
        text: 'SAME-REQUEST-TEXT',
        request_id: 'req-same-instance-replay',
      }),
    });
    const first = post();
    await entered;
    const second = post();
    await delay(100);
    releaseTool();
    const [firstResponse, secondResponse] = await Promise.all([first, second]);
    assert.equal(firstResponse.status, 200);
    assert.equal(secondResponse.status, 200);
    const [firstBody, secondBody] = await Promise.all([firstResponse.json(), secondResponse.json()]);
    assert.equal(calls.length, 1);
    assert.equal([firstBody, secondBody].filter((body) => body.replayed === false).length, 1);
    assert.equal([firstBody, secondBody].filter((body) => body.replayed === true).length, 1);
    assert.equal(secondBody.text, firstBody.text);
  } finally {
    releaseTool?.();
    await handle?.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('git pull waits for session metadata writes and refuses stale overwrite', async (t) => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('git is not installed');
    return;
  }
  const root = tempRoot();
  const remote = path.join(root, 'remote.git');
  const host = path.join(root, 'host');
  const peer = path.join(root, 'peer');
  const marker = path.join(root, 'touch-ready');
  const releaseFile = path.join(root, 'touch-release');
  const sessionId = 'audit-0804-session-race';
  const key = sessionKey(sessionId);
  const peerMeta = path.join(peer, 'sessions', key, 'session.json');
  const scopesUrl = pathToFileURL(path.join(REPO_ROOT, 'lib', 'scopes.js')).href;
  let child = null;
  let childDone = null;
  try {
    execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
    new MemoryScopes(host).ensureSession(sessionId, { label: 'initial', public: false });
    writeSyncConfig(host, { enabled: true, role: 'host', remote, paths: ['sessions'] });
    assert.equal((await initSync(host)).ok, true);
    const initialPush = await pushSync(host, 'initial session');
    assert.equal(initialPush.ok, true, initialPush.error);

    fs.mkdirSync(peer, { recursive: true });
    writeSyncConfig(peer, { enabled: true, role: 'peer', remote, paths: ['sessions'] });
    assert.equal((await initSync(peer)).ok, true);
    const initialPull = await pullSync(peer);
    assert.equal(initialPull.ok, true, initialPull.error);
    assert.equal(fs.existsSync(peerMeta), true);

    const script = [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      `import { MemoryScopes } from ${JSON.stringify(scopesUrl)};`,
      'const meta = process.env.AIM_META_FILE;',
      'const marker = process.env.AIM_READY_MARKER;',
      'const release = process.env.AIM_RELEASE;',
      'const realRename = fs.renameSync;',
      'let paused = false;',
      'fs.renameSync = function (from, to) {',
      '  if (!paused && path.resolve(String(to)) === path.resolve(meta)) {',
      '    paused = true;',
      '    fs.writeFileSync(marker, "ready");',
      '    while (!fs.existsSync(release)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);',
      '  }',
      '  return realRename.apply(this, arguments);',
      '};',
      'const scopes = new MemoryScopes(process.env.AIM_SESSION_ROOT);',
      'await scopes.touchAsync(process.env.AIM_SESSION_KEY, { label: "peer-local-label" });',
    ].join('\n');
    const spawned = spawnNode(script, {
      AIM_SESSION_ROOT: peer,
      AIM_SESSION_KEY: key,
      AIM_META_FILE: peerMeta,
      AIM_READY_MARKER: marker,
      AIM_RELEASE: releaseFile,
    });
    child = spawned.child;
    childDone = spawned.done;
    assert.equal(await waitFor(() => fs.existsSync(marker), 5000), true, 'slow session.json writer did not reach rename');

    // The writer now holds session.json and still has the old public=false snapshot.
    await new MemoryScopes(host).touchAsync(key, { public: true });
    const hostPush = await pushSync(host, 'host makes session public');
    assert.equal(hostPush.ok, true, hostPush.error);

    const pullPromise = pullSync(peer);
    const early = await Promise.race([
      pullPromise.then((result) => ({ settled: true, result })),
      delay(2000).then(() => ({ settled: false, result: null })),
    ]);
    fs.writeFileSync(releaseFile, 'release');
    const pullResult = await pullPromise;
    const childResult = await childDone;
    assert.equal(childResult.code, 0, childResult.stderr);
    assert.equal(early.settled, false, 'pull must wait for the session.json writer to release its lock');
    assert.equal(pullResult.ok, false, 'a stale local metadata write must make fast-forward refuse to overwrite');

    const localMeta = JSON.parse(fs.readFileSync(peerMeta, 'utf8'));
    assert.equal(localMeta.label, 'peer-local-label');
    assert.equal(localMeta.public, false);

    const stalePush = await pushSync(peer, 'peer pushes stale snapshot');
    assert.equal(stalePush.ok, false, 'a peer must not push its stale snapshot over the host commit');
    const remoteMeta = JSON.parse(execFileSync('git', [
      '--git-dir', remote, 'show', `main:sessions/${key}/session.json`,
    ], { encoding: 'utf8' }));
    assert.equal(remoteMeta.public, true);
  } finally {
    try { fs.writeFileSync(releaseFile, 'release'); } catch { /* temp root may be gone */ }
    if (child && child.exitCode === null) child.kill();
    await childDone?.catch(() => {});
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('git push locks a not-yet-created staging directory before git add', async (t) => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('git is not installed');
    return;
  }
  const root = tempRoot();
  const remote = path.join(root, 'remote.git');
  const host = path.join(root, 'host');
  const holdReady = path.join(root, 'archive-lock-ready');
  const holdRelease = path.join(root, 'archive-lock-release');
  const writerReady = path.join(root, 'writer-open');
  const writerRelease = path.join(root, 'writer-release');
  const utilUrl = pathToFileURL(path.join(REPO_ROOT, 'lib', 'util.js')).href;
  const storeUrl = pathToFileURL(path.join(REPO_ROOT, 'lib', 'store.js')).href;
  let holdChild = null;
  let holdDone = null;
  let writerChild = null;
  let writerDone = null;
  try {
    execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
    fs.mkdirSync(path.join(host, 'archive'), { recursive: true });
    fs.writeFileSync(path.join(host, 'archive', 'keep.json'), '{"type":"ARCHIVE_ENTRY","id":"keep"}\n');
    writeSyncConfig(host, { enabled: true, role: 'host', remote, paths: ['archive'] });
    assert.equal((await initSync(host)).ok, true);
    const initialPush = await pushSync(host, 'initial archive');
    assert.equal(initialPush.ok, true, initialPush.error);
    // Stamp the current schema before holding archive/.write.lock, so the
    // writer's init() takes the fast migration path and only stage() races for
    // the first staging lock.
    new MemoryStore(host).init();
    fs.rmSync(path.join(host, 'staging'), { recursive: true, force: true });
    assert.equal(fs.existsSync(path.join(host, 'staging')), false, 'test requires a first-time staging directory');
    writeSyncConfig(host, { paths: ['staging', 'archive'] });

    const holdScript = [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      `import { withFileLockSync } from ${JSON.stringify(utilUrl)};`,
      'withFileLockSync(path.join(process.env.AIM_SYNC_ROOT, "archive", ".write.lock"), () => {',
      '  fs.writeFileSync(process.env.AIM_READY_MARKER, "held");',
      '  while (!fs.existsSync(process.env.AIM_RELEASE)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);',
      '}, { timeoutMs: 30000, staleMs: 30000 });',
    ].join('\n');
    const hold = spawnNode(holdScript, {
      AIM_SYNC_ROOT: host,
      AIM_READY_MARKER: holdReady,
      AIM_RELEASE: holdRelease,
    });
    holdChild = hold.child;
    holdDone = hold.done;
    assert.equal(await waitFor(() => fs.existsSync(holdReady), 5000), true, 'archive lock holder did not start');

    // A marker change in info/exclude proves ensureRepo ran; wait for it to
    // finish the remaining config probes and reach content-lock acquisition.
    const excludeFile = path.join(host, '.git', 'info', 'exclude');
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(excludeFile, old, old);
    const before = fs.statSync(excludeFile).mtimeMs;
    const pushPromise = pushSync(host, 'race with first staging write');
    assert.equal(await waitFor(() => {
      try { return fs.statSync(excludeFile).mtimeMs > before; } catch { return false; }
    }, 5000), true, 'push did not reach repository preparation');
    await delay(1000);

    const writerScript = [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      `import { MemoryStore } from ${JSON.stringify(storeUrl)};`,
      'const root = process.env.AIM_SYNC_ROOT;',
      'const marker = process.env.AIM_WRITER_MARKER;',
      'const release = process.env.AIM_WRITER_RELEASE;',
      'const store = new MemoryStore(root).init();',
      'const realOpen = fs.openSync;',
      'let paused = false;',
      'fs.openSync = function (file, flags) {',
      '  const fd = realOpen.apply(this, arguments);',
      '  if (!paused && path.basename(String(file)).startsWith("staging_") && String(flags).includes("a")) {',
      '    paused = true;',
      '    fs.writeFileSync(marker, "opened-empty");',
      '    while (!fs.existsSync(release)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);',
      '  }',
      '  return fd;',
      '};',
      'store.stage({ content: "first complete staging record", kind: "action", source: "test" });',
      'store.close?.();',
    ].join('\n');
    const writer = spawnNode(writerScript, {
      AIM_SYNC_ROOT: host,
      AIM_WRITER_MARKER: writerReady,
      AIM_WRITER_RELEASE: writerRelease,
    });
    writerChild = writer.child;
    writerDone = writer.done;
    await waitFor(() => fs.existsSync(writerReady), 2500);

    fs.writeFileSync(holdRelease, 'release');
    fs.writeFileSync(writerRelease, 'release');
    const pushed = await pushPromise;
    const holdResult = await holdDone;
    const writerResult = await writerDone;
    assert.equal(holdResult.code, 0, holdResult.stderr);
    assert.equal(writerResult.code, 0, writerResult.stderr);
    assert.equal(pushed.ok, true, pushed.error);

    const remoteFiles = execFileSync('git', [
      '--git-dir', remote, 'ls-tree', '-r', '--name-only', 'main',
    ], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
    assert.equal(
      remoteFiles.some((file) => file.startsWith('staging/')),
      false,
      'push must not publish a staging file created after target enumeration',
    );
    const localFiles = fs.readdirSync(path.join(host, 'staging'))
      .filter((name) => name.startsWith('staging_') && name.endsWith('.jsonl'));
    assert.equal(localFiles.length, 1);
    const localContent = fs.readFileSync(path.join(host, 'staging', localFiles[0]), 'utf8');
    assert.match(localContent, /first complete staging record/);
  } finally {
    try { fs.writeFileSync(holdRelease, 'release'); } catch { /* temp root may be gone */ }
    try { fs.writeFileSync(writerRelease, 'release'); } catch { /* temp root may be gone */ }
    if (holdChild && holdChild.exitCode === null) holdChild.kill();
    if (writerChild && writerChild.exitCode === null) writerChild.kill();
    await Promise.all([holdDone?.catch(() => {}), writerDone?.catch(() => {})]);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
