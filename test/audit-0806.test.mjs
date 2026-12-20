import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { initSync, pullSync, pushSync, writeSyncConfig } from '../lib/git-sync.js';
import { MemoryStore } from '../lib/store.js';
import { tempRoot, REPO_ROOT } from './helpers.mjs';

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const storeUrl = pathToFileURL(path.join(REPO_ROOT, 'lib', 'store.js')).href;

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

function pausedRenameScript(action) {
  return [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    `import { MemoryStore } from ${JSON.stringify(storeUrl)};`,
    'const target = process.env.AIM_TARGET;',
    'const marker = process.env.AIM_READY_MARKER;',
    'const release = process.env.AIM_RELEASE;',
    'const realRename = fs.renameSync;',
    'let paused = false;',
    'fs.renameSync = function (from, to) {',
    '  if (!paused && path.resolve(String(to)) === path.resolve(target)) {',
    '    paused = true;',
    '    fs.writeFileSync(marker, "ready");',
    '    while (!fs.existsSync(release)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);',
    '  }',
    '  return realRename.apply(this, arguments);',
    '};',
    'const store = new MemoryStore(process.env.AIM_SYNC_ROOT).init();',
    action,
    'store.close?.();',
  ].join('\n');
}

test('git pull locks a deselected layer that is still tracked', async (t) => {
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
  const marker = path.join(root, 'knowledge-ready');
  const release = path.join(root, 'knowledge-release');
  const knowledgeFile = path.join(peer, 'knowledge', 'k_race.json');
  let child = null;
  let childDone = null;
  try {
    execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
    const hostStore = new MemoryStore(host).init();
    hostStore.remember({
      doc_id: 'k_race',
      text: 'INITIAL',
      category: 'project_facts',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
      confirmed: true,
    }, { confirm: true });
    hostStore.close?.();
    fs.mkdirSync(path.join(host, 'archive'), { recursive: true });
    fs.writeFileSync(path.join(host, 'archive', 'keep.json'), '{"type":"ARCHIVE_ENTRY","id":"keep"}\n');
    writeSyncConfig(host, { enabled: true, role: 'host', remote, paths: ['knowledge', 'archive'] });
    assert.equal((await initSync(host)).ok, true);
    const initialPush = await pushSync(host, 'initial knowledge');
    assert.equal(initialPush.ok, true, initialPush.error);

    fs.mkdirSync(peer, { recursive: true });
    writeSyncConfig(peer, { enabled: true, role: 'peer', remote, paths: ['knowledge', 'archive'] });
    assert.equal((await initSync(peer)).ok, true);
    const initialPull = await pullSync(peer);
    assert.equal(initialPull.ok, true, initialPull.error);
    assert.equal(fs.existsSync(knowledgeFile), true);

    // Deselecting knowledge stops uploads but leaves the tracked file in the
    // worktree; every later fast-forward merge still replaces it.
    writeSyncConfig(peer, { paths: ['archive'] });
    const hostEditor = new MemoryStore(host).init();
    assert.equal(hostEditor.editKnowledge('k_race', { text: 'HOST-REMOTE' }).edited, true);
    hostEditor.close?.();
    const hostPush = await pushSync(host, 'host edits knowledge');
    assert.equal(hostPush.ok, true, hostPush.error);

    const spawned = spawnNode(pausedRenameScript(
      "const result = store.editKnowledge('k_race', { text: 'PEER-LOCAL' });\n"
      + "if (!result || result.edited !== true) throw new Error('editKnowledge did not edit');",
    ), {
      AIM_SYNC_ROOT: peer,
      AIM_TARGET: knowledgeFile,
      AIM_READY_MARKER: marker,
      AIM_RELEASE: release,
    });
    child = spawned.child;
    childDone = spawned.done;
    assert.equal(await waitFor(() => fs.existsSync(marker), 5000), true, 'slow knowledge writer did not reach rename');

    const pullPromise = pullSync(peer);
    const early = await Promise.race([
      pullPromise.then((result) => ({ settled: true, result })),
      delay(2500).then(() => ({ settled: false, result: null })),
    ]);
    fs.writeFileSync(release, 'release');
    const pullResult = await pullPromise;
    const childResult = await childDone;
    assert.equal(childResult.code, 0, childResult.stderr);
    assert.equal(early.settled, false, 'pull must wait for a deselected but still-tracked layer writer');
    assert.equal(pullResult.ok, false, 'a stale local write must make fast-forward refuse to overwrite');

    const localDoc = JSON.parse(fs.readFileSync(knowledgeFile, 'utf8'));
    assert.equal(localDoc.text, 'PEER-LOCAL');

    // Re-enabling upload must not push the stale local snapshot over the host.
    writeSyncConfig(peer, { paths: ['knowledge', 'archive'] });
    const stalePush = await pushSync(peer, 'peer pushes stale knowledge');
    assert.equal(stalePush.ok, false, 'a stale snapshot must not overwrite the host commit');
    const remoteDoc = JSON.parse(execFileSync('git', [
      '--git-dir', remote, 'show', 'main:knowledge/k_race.json',
    ], { encoding: 'utf8' }));
    assert.equal(remoteDoc.text, 'HOST-REMOTE');
  } finally {
    try { fs.writeFileSync(release, 'release'); } catch { /* temp root may be gone */ }
    if (child && child.exitCode === null) child.kill();
    await childDone?.catch(() => {});
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('git pull locks the explicitly selected decisions layer', async (t) => {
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
  const marker = path.join(root, 'decision-ready');
  const release = path.join(root, 'decision-release');
  const decisionFile = path.join(peer, 'decisions', 'd_race.json');
  /** @type {any} */
  const baseDecision = {
    decision_id: 'd_race',
    decision: 'INITIAL',
    kind: 'review',
    risk_level: 'low',
    outcome: 'observed',
    reviewed: true,
    approved: true,
    timestamp: '2026-12-20T00:00:00.000Z',
  };
  let child = null;
  let childDone = null;
  try {
    execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
    const hostStore = new MemoryStore(host).init();
    hostStore.recordDecision(baseDecision);
    hostStore.close?.();
    writeSyncConfig(host, { enabled: true, role: 'host', remote, paths: ['decisions'] });
    assert.equal((await initSync(host)).ok, true);
    const initialPush = await pushSync(host, 'initial decision');
    assert.equal(initialPush.ok, true, initialPush.error);

    fs.mkdirSync(peer, { recursive: true });
    writeSyncConfig(peer, { enabled: true, role: 'peer', remote, paths: ['decisions'] });
    assert.equal((await initSync(peer)).ok, true);
    const initialPull = await pullSync(peer);
    assert.equal(initialPull.ok, true, initialPull.error);
    assert.equal(fs.existsSync(decisionFile), true);

    const hostEditor = new MemoryStore(host).init();
    hostEditor.recordDecision({ ...baseDecision, decision: 'HOST-REMOTE' });
    hostEditor.close?.();
    const hostPush = await pushSync(host, 'host updates decision');
    assert.equal(hostPush.ok, true, hostPush.error);

    const spawned = spawnNode(pausedRenameScript(
      "store.recordDecision({ ...JSON.parse(process.env.AIM_DECISION), decision: 'PEER-LOCAL' });",
    ), {
      AIM_SYNC_ROOT: peer,
      AIM_TARGET: decisionFile,
      AIM_READY_MARKER: marker,
      AIM_RELEASE: release,
      AIM_DECISION: JSON.stringify(baseDecision),
    });
    child = spawned.child;
    childDone = spawned.done;
    assert.equal(await waitFor(() => fs.existsSync(marker), 5000), true, 'slow decision writer did not reach rename');

    const pullPromise = pullSync(peer);
    const early = await Promise.race([
      pullPromise.then((result) => ({ settled: true, result })),
      delay(2500).then(() => ({ settled: false, result: null })),
    ]);
    fs.writeFileSync(release, 'release');
    const pullResult = await pullPromise;
    const childResult = await childDone;
    assert.equal(childResult.code, 0, childResult.stderr);
    assert.equal(early.settled, false, 'pull must wait for a decisions writer');
    assert.equal(pullResult.ok, false, 'a stale local decision write must make fast-forward refuse to overwrite');

    const localDecision = JSON.parse(fs.readFileSync(decisionFile, 'utf8'));
    assert.equal(localDecision.decision, 'PEER-LOCAL');

    const stalePush = await pushSync(peer, 'peer pushes stale decision');
    assert.equal(stalePush.ok, false, 'a stale decision snapshot must not overwrite the host commit');
    const remoteDecision = JSON.parse(execFileSync('git', [
      '--git-dir', remote, 'show', 'main:decisions/d_race.json',
    ], { encoding: 'utf8' }));
    assert.equal(remoteDecision.decision, 'HOST-REMOTE');
  } finally {
    try { fs.writeFileSync(release, 'release'); } catch { /* temp root may be gone */ }
    if (child && child.exitCode === null) child.kill();
    await childDone?.catch(() => {});
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
