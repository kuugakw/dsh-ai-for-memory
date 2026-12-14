import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Config } from '../lib/config.js';
import { apply } from '../index.js';
import { configureNetworkLockPolicy, withFileLock, withFileLockSync } from '../lib/util.js';

const validate = (raw) => Config['~standard'].validate(raw);

test('network storage accepts a UNC root only with the network backend', () => {
  const blocked = validate({ root: '\\\\nas\\share\\memory', storageBackend: 'local' });
  assert.ok(blocked.issues.some((issue) => /storageBackend/.test(issue.message)));

  const allowed = validate({ root: '\\\\nas\\share\\memory', storageBackend: 'network' });
  assert.equal((allowed.issues ?? []).length, 0, JSON.stringify(allowed.issues ?? []));

  const badBackend = validate({ storageBackend: 'webdav' });
  assert.ok(badBackend.issues.some((issue) => /storageBackend/.test(issue.message)));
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

test('async network locks heartbeat the owner while the critical section runs', async () => {
  const previous = configureNetworkLockPolicy({ staleMs: 3000, timeoutMs: 200 });
  try {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-network-heartbeat-'));
    const file = path.join(root, 'state.json');
    const started = Date.now();
    let heartbeatAt = 0;
    try {
      await withFileLock(file, async () => {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const owner = JSON.parse(fs.readFileSync(path.join(`${file}.lock`, 'owner.json'), 'utf8'));
        heartbeatAt = Number(owner.heartbeatAt) || 0;
      }, { staleMs: 1000 });
      // The lock is released before this assertion; the heartbeat wrote the
      // owner record while it was held. A missing heartbeat is the regression.
      assert.ok(heartbeatAt >= started + 1000, `heartbeatAt=${heartbeatAt} started=${started}`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  } finally {
    configureNetworkLockPolicy(previous);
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
