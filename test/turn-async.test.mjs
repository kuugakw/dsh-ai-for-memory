import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { MemoryStore } from '../lib/store.js';
import { isAutoSnapshot } from '../lib/snapshot.js';
import { configureWorkerMode } from '../lib/worker-policy.js';
import { runTurnMaintenance, shutdownTurnWorker } from '../lib/turn-async.js';
import { disposeWorkers } from '../lib/worker-supervisor.js';
import { tempRoot } from './helpers.mjs';

function snapshotInput(turn = 1) {
  return {
    name: `auto-snapshot-t${turn}`,
    state: {
      kind: 'auto-snapshot',
      session_id: 'worker-session',
      turn_from: turn,
      turn_to: turn,
      turn_count: 1,
      chars: 2,
      text: `第 ${turn} 轮`,
    },
    metadata: { kind: 'auto-snapshot', session_id: 'worker-session', turn_from: turn, turn_to: turn },
  };
}

function fullTask(storeRoot) {
  return {
    storeRoot,
    storeOptions: {},
    retention: true,
    snapshot: snapshotInput(1),
    snapshotMax: 1,
    decision: {
      decision_id: 'worker-decision-1',
      decision: '自动记录一次工具活动',
      kind: 'turn-activity',
      origin: 'auto',
      outcome: 'observed',
      timestamp: new Date().toISOString(),
    },
    tidy: {
      digest: '自动记忆摘要：第 1 轮',
      autoKnowledge: true,
      autoKnowledgeLimit: 5,
      knowledgeReviewQueue: false,
      trigger: 'rounds',
      percent: 10,
      legacyExpected: true,
      legacyContext: {
        label: 'auto-1rounds',
        sessionId: 'worker-session',
        turnFrom: 1,
        turnTo: 1,
        turnCount: 1,
        chars: 4,
        text: '第 1 轮的问题',
        turns: [{ turn: 1, user: '第 1 轮的问题', assistant: '第 1 轮的回答', text: '第 1 轮的问题', chars: 4 }],
      },
    },
  };
}

test('turn maintenance worker runs retention, snapshot, decision and tidy off-thread', async () => {
  const root = tempRoot();
  try {
    const result = await runTurnMaintenance(fullTask(root));
    assert.equal(result.retention.ok, true);
    assert.equal(result.snapshot.ok, true);
    assert.equal(result.snapshot.removed.length, 0);
    assert.equal(result.decision.ok, true);
    assert.equal(result.tidy.ok, true);
    assert.equal(result.knowledge.ok, true);
    assert.equal(result.legacyContext.ok, true);
    assert.equal(result.wrote, true);

    const store = new MemoryStore(root);
    assert.equal(store.listSnapshots().filter(isAutoSnapshot).length, 1);
    assert.equal(store.decisionRecords(10, { onlyAuto: true }).length, 1);
    assert.equal(store.listContexts().length, 1);
    assert.ok(store.archivedCount('action_logs') >= 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('turn maintenance task reports per-layer failures without throwing', async () => {
  const root = tempRoot();
  try {
    const result = await runTurnMaintenance({
      storeRoot: root,
      storeOptions: {},
      snapshot: { name: 'too-big', state: { blob: 'x'.repeat(300000) } },
      snapshotMax: 1,
    });
    assert.equal(result.snapshot.ok, false);
    assert.match(result.snapshot.error, /state 过大/);
    assert.equal(result.wrote, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('turn maintenance runs inline when the worker mode is off', async () => {
  const root = tempRoot();
  const previousMode = configureWorkerMode('off');
  try {
    const result = await runTurnMaintenance({
      storeRoot: root,
      storeOptions: {},
      snapshot: snapshotInput(2),
      snapshotMax: 1,
    });
    assert.equal(result.snapshot.ok, true);
    const store = new MemoryStore(root);
    assert.ok(store.listSnapshots().some((row) => row.name.startsWith('auto-snapshot-t2')));
  } finally {
    configureWorkerMode(previousMode);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shutdownTurnWorker rejects in-flight maintenance and a later batch can restart it', async () => {
  const root = tempRoot();
  try {
    const pending = runTurnMaintenance(fullTask(root));
    await disposeWorkers();
    await assert.rejects(pending, /已关闭|shut down|exited|terminate/i);
    const after = await runTurnMaintenance({
      storeRoot: root,
      storeOptions: {},
      snapshot: snapshotInput(3),
      snapshotMax: 1,
    });
    assert.equal(after.snapshot.ok, true);
    assert.ok(after.snapshot.info.snapshot_id.length > 0);
  } finally {
    shutdownTurnWorker();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
