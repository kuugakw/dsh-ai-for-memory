import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { restoreLocalEngines, waitForLocalAdoption } from '../lib/local-engine.js';
import { isVerifiedEngineProcess, knownEngineBaseUrls, lockRow, probeLockedEngine, removeEngineLock, saveEngineLock, staleEngineResult } from '../lib/local-engine-lock.js';

test('engine restore scans an empty models root without inventing processes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-engine-lock-'));
  try {
    assert.deepEqual(knownEngineBaseUrls(root), []);
    const rows = await restoreLocalEngines({ modelsRoot: root, scanProcesses: true });
    await waitForLocalAdoption();
    assert.ok(Array.isArray(rows));
    assert.equal(rows.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('lock helpers write, read and remove a row without a live process', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-engine-row-'));
  const state = {
    id: 'Loose/tiny.gguf',
    kind: 'embedding',
    model: { modelsRoot: root, model: 'tiny', modelPath: path.join(root, 'tiny.gguf') },
    port: 12345,
    baseUrl: 'http://127.0.0.1:12345',
    command: 'llama-server --port 12345',
    startedAt: '2026-12-10T00:00:00.000Z',
    fingerprint: 'fp',
    ready: false,
  };
  try {
    const row = lockRow(state);
    assert.equal(row.id, state.id);
    assert.equal(row.pid, null);
    saveEngineLock(state);
    assert.deepEqual(knownEngineBaseUrls(root), [state.baseUrl]);
    removeEngineLock(root, state.id);
    assert.deepEqual(knownEngineBaseUrls(root), []);
    assert.equal((await probeLockedEngine({ pid: 999999, port: 1 })).ok, false);
    assert.equal(await isVerifiedEngineProcess({ pid: 0, command: 'x' }), false);
    assert.equal(staleEngineResult(state).stale, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
