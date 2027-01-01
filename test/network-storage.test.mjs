import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Config } from '../lib/config.js';
import { apply } from '../index.js';
import { configureNetworkLockPolicy, lockOwnerMatchesHost, withFileLock, withFileLockSync } from '../lib/util.js';

const validate = (raw) => Config['~standard'].validate(raw);

test('network storage accepts a UNC root only with the network backend', () => {
  const blocked = validate({ root: '\\\\nas\\share\\memory', storageBackend: 'local' });
  assert.ok(blocked.issues.some((issue) => /storageBackend/.test(issue.message)));

  const allowed = validate({ root: '\\\\nas\\share\\memory', storageBackend: 'network' });
  assert.equal((allowed.issues ?? []).length, 0, JSON.stringify(allowed.issues ?? []));

  const badBackend = validate({ storageBackend: 'webdav' });
  assert.ok(badBackend.issues.some((issue) => /storageBackend/.test(issue.message)));
});

test('network storage rejects the SQLite WAL mirror combination', () => {
  const blocked = validate({ storageBackend: 'network', knowledgeBackend: 'sqlite' });
  assert.ok(blocked.issues.some((issue) => /knowledgeBackend|SQLite WAL|跨主机/.test(issue.message)));
  const allowed = validate({ storageBackend: 'network', knowledgeBackend: 'json' });
  assert.equal((allowed.issues ?? []).length, 0, JSON.stringify(allowed.issues ?? []));
  const localSqlite = validate({ storageBackend: 'local', knowledgeBackend: 'sqlite' });
  assert.equal((localSqlite.issues ?? []).length, 0, JSON.stringify(localSqlite.issues ?? []));
});

test('network lock policy extends a caller’s timeout', () => {
  const previous = configureNetworkLockPolicy({ staleMs: 10000, timeoutMs: 200 });
  try {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-network-lock-'));
    const file = path.join(root, 'state.json');
    const lockDir = `${file}.lock`;
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({
      pid: process.pid, host: os.hostname(), at: Date.now(),
    }));
    const old = new Date(Date.now() - 2000);
    fs.utimesSync(lockDir, old, old);
    const started = Date.now();
    try {
      assert.throws(
        () => withFileLockSync(file, () => 'never', { timeoutMs: 50, staleMs: 1000 }),
        /等待文件锁超时/,
      );
      assert.ok(Date.now() - started >= 190, 'the network timeout must replace the shorter caller timeout');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  } finally {
    configureNetworkLockPolicy(previous);
  }
});

test('stale lock release never deletes a replacement lock before its owner record is visible', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-lock-replacement-'));
  const file = path.join(root, 'state.json');
  const lockDir = `${file}.lock`;
  try {
    withFileLockSync(file, () => {
      // Simulate a stale holder returning after another writer stole the lock:
      // the replacement directory exists, but its owner.json is not written yet.
      fs.rmSync(lockDir, { recursive: true, force: true });
      fs.mkdirSync(lockDir);
    }, { timeoutMs: 1000, staleMs: 1000 });
    assert.equal(fs.existsSync(lockDir), true, 'the replacement lock must be left for stale recovery');
    assert.deepEqual(fs.readdirSync(lockDir), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('async network locks heartbeat the owner while the critical section runs', async () => {
  const previous = configureNetworkLockPolicy({ staleMs: 3000, timeoutMs: 200 });
  try {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-network-heartbeat-'));
    const file = path.join(root, 'state.json');
    const started = Date.now();
    let heartbeatAt = 0;
    try {
      await withFileLock(file, async () => {
        const initialMtime = fs.statSync(`${file}.lock`).mtimeMs;
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const owner = JSON.parse(fs.readFileSync(path.join(`${file}.lock`, 'owner.json'), 'utf8'));
        heartbeatAt = Number(owner.heartbeatAt) || 0;
        const lockMtime = fs.statSync(`${file}.lock`).mtimeMs;
        assert.ok(lockMtime > initialMtime, `lock mtime=${lockMtime} initial=${initialMtime}`);
      }, { staleMs: 1000 });
      // The lock is released before this assertion; the heartbeat wrote the
      // owner record while it was held. A missing heartbeat is the regression.
      assert.ok(heartbeatAt >= started + 800, `heartbeatAt=${heartbeatAt} started=${started}`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  } finally {
    configureNetworkLockPolicy(previous);
  }
});

test('network lock age uses the shared filesystem clock, not the contender clock', () => {
  const previous = configureNetworkLockPolicy({ staleMs: 1000, timeoutMs: 200 });
  const realNow = Date.now;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-network-clock-skew-'));
  const file = path.join(root, 'shared.json');
  const lockDir = `${file}.lock`;
  const foreignOwner = JSON.stringify({
    pid: 999999, host: 'another-machine', at: Date.now(),
  });
  try {
    // Fast contender clock: a fresh foreign lock must still look fresh. The
    // old comparison would steal it immediately because the client clock is an
    // hour ahead of the server timestamp.
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'owner.json'), foreignOwner);
    Date.now = () => realNow() + 3_600_000;
    const started = realNow();
    assert.equal(withFileLockSync(file, () => 'never', { timeoutMs: 100, staleMs: 1000 }), 'never');
    assert.ok(realNow() - started >= 900,
      'a fresh foreign lock must not be stolen just because the contender clock is ahead');

    // Slow contender clock: a genuinely stale lock must still be takeoverable,
    // even though the client's clock says the server timestamp is in the future.
    fs.rmSync(lockDir, { recursive: true, force: true });
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'owner.json'), foreignOwner);
    const stale = new Date(realNow() - 10_000);
    fs.utimesSync(lockDir, stale, stale);
    Date.now = () => realNow() - 3_600_000;
    const slowStarted = realNow();
    assert.equal(withFileLockSync(file, () => 'ok', { timeoutMs: 100, staleMs: 1000 }), 'ok');
    assert.ok(realNow() - slowStarted < 500,
      'a genuinely stale foreign lock must still be taken over when the contender clock is behind');
  } finally {
    Date.now = realNow;
    configureNetworkLockPolicy(previous);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('network locks distinguish hosts that share a hostname by their install id', () => {
  const previousPolicy = configureNetworkLockPolicy({ staleMs: 1000, timeoutMs: 100 });
  const previousHome = process.env.DSH_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-network-host-id-'));
  try {
    process.env.DSH_HOME = home;
    assert.equal(lockOwnerMatchesHost({
      pid: 999999,
      host: os.hostname(),
      hostId: '11111111-1111-4111-8111-111111111111',
    }), false, 'another install with the same hostname must not be treated as local');
    const localId = fs.readFileSync(path.join(home, 'ai-for-memory', 'host-id'), 'utf8').trim();
    assert.equal(lockOwnerMatchesHost({ pid: process.pid, host: os.hostname(), hostId: localId }), true);
    assert.equal(lockOwnerMatchesHost({ pid: process.pid, host: os.hostname() }), true,
      'legacy owner records without hostId keep the hostname fallback');
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    configureNetworkLockPolicy(previousPolicy);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a sync lock wait is bounded even when network policy allows a long wait', () => {
  const previous = configureNetworkLockPolicy({ staleMs: 60000, timeoutMs: 30000 });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-network-sync-bound-'));
  const file = path.join(root, 'shared.json');
  const lockDir = `${file}.lock`;
  try {
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({
      pid: 999999,
      host: 'another-machine',
      at: Date.now(),
    }));
    const started = Date.now();
    assert.throws(
      () => withFileLockSync(file, () => 'never', { staleMs: 60000 }),
      /等待文件锁超时/,
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 4500 && elapsed < 6500,
      `sync wait must be capped near the 5s local default, elapsed=${elapsed}`);
  } finally {
    configureNetworkLockPolicy(previous);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('network mode gives a slow owner write longer than the local empty-lock grace', () => {
  const previous = configureNetworkLockPolicy({ staleMs: 60000, timeoutMs: 200 });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-network-owner-write-'));
  const file = path.join(root, 'shared.json');
  const lockDir = `${file}.lock`;
  try {
    // A lock directory is visible to peers before owner.json is complete.
    // Five seconds is already past the local-disk grace, but not the network
    // acquisition window, so a second host must wait rather than steal it.
    fs.mkdirSync(lockDir);
    const recent = new Date(Date.now() - 5000);
    fs.utimesSync(lockDir, recent, recent);
    assert.throws(
      () => withFileLockSync(file, () => 'never', { timeoutMs: 100, staleMs: 1000 }),
      /等待文件锁超时/,
    );

    const abandoned = new Date(Date.now() - 25000);
    fs.utimesSync(lockDir, abandoned, abandoned);
    assert.equal(withFileLockSync(file, () => 'ok', { timeoutMs: 100, staleMs: 1000 }), 'ok');
  } finally {
    configureNetworkLockPolicy(previous);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('plugin activation registers cleanup callbacks for process-level lock state', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-activation-cleanup-'));
  const cleanups = [];
  try {
    const ctx = {
      tools: { register: () => () => {} },
      effect: (fn) => {
        const cleanup = fn();
        if (typeof cleanup === 'function') cleanups.push(cleanup);
        return cleanup;
      },
      on: () => () => {},
      get: () => undefined,
    };
    apply(ctx, { root, storageBackend: 'network' });
    assert.ok(cleanups.length > 0);
    for (const cleanup of cleanups.reverse()) cleanup();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
