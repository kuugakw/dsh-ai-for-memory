/**
 * Layer boundaries: the three seams the design review called out.
 *
 * 1. staging → archive: the categorized view is materialised in the same call
 *    as the raw record, so there is no queue a caller can forget to drain.
 * 2. snapshots vs contexts: one restore-point timeline, with the payload type
 *    as a facet instead of two places to search.
 * 3. decisions: `origin` is a field, not a filename prefix; the activity log is
 *    excluded from the default view.
 *
 * Run: node --test test/layer-boundaries.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { MemoryStore } from '../lib/store.js';
import { DECISION_ORIGIN, isAutoDecision } from '../lib/decision.js';
import { buildMemorySnapshot } from '../lib/export.js';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'afm-layers-'));
}

test('stage() materialises the archive view in the same call', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    const record = store.stage({ content: '点击设置菜单', kind: 'action', source: 'gui' });
    assert.equal(record.archived, true);
    assert.equal(store.archivedCount('action_logs'), 1);

    // archive() stays as the backfill; it must not write the record twice.
    const stats = store.archive();
    assert.equal(stats.archived, 0);
    assert.equal(stats.skipped, 1);
    assert.equal(store.archivedCount('action_logs'), 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an error record lands in errors_fixes immediately', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    store.stage({ content: 'API 超时', kind: 'error', source: 'api' });
    assert.equal(store.archivedCount('errors_fixes'), 1);
    assert.equal(store.archivedCount('action_logs'), 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('autoArchive=false keeps the old two-step behaviour', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root, { autoArchive: false }).init();
    store.stage({ content: '只进原始日志', kind: 'action' });
    assert.equal(store.archivedCount(), 0);
    store.archive();
    assert.equal(store.archivedCount(), 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('decisions carry an explicit origin; the default view hides activity', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    store.recordDecision({
      decision_id: 'decision_review_1',
      decision: '删除旧索引',
      risk_level: 'high',
      outcome: 'approved',
      reviewed: true,
      approved: true,
      thesis: '空间不够',
      antithesis: '可以增量压缩',
      reason: '可恢复',
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    store.recordDecision({
      decision_id: 'decision_auto_t3_abcd',
      kind: 'turn-activity',
      origin: 'auto',
      record_type: 'activity',
      decision: '第 3 轮：调用 4 次工具',
      outcome: 'observed',
      timestamp: '2026-01-01T00:01:00.000Z',
    });

    const auto = store.decisionRecords(50, { onlyAuto: true });
    assert.equal(auto.length, 1);
    assert.equal(auto[0].origin, DECISION_ORIGIN.AUTO);

    const reviews = store.decisionRecords(50);
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0].decision_id, 'decision_review_1');
    assert.equal(reviews[0].origin, DECISION_ORIGIN.REVIEW);

    const both = store.decisionRecords(50, { includeAuto: true });
    assert.equal(both.length, 2);

    const stats = store.decisionStats();
    assert.deepEqual(stats.byOrigin, { review: 1, auto: 1 });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('isAutoDecision understands the legacy markers', () => {
  assert.equal(isAutoDecision({ origin: 'auto' }), true);
  assert.equal(isAutoDecision({ origin: 'review' }), false);
  assert.equal(isAutoDecision({ kind: 'turn-activity' }), true);
  assert.equal(isAutoDecision({ decision_id: 'decision_auto_t1_ff' }), true);
  assert.equal(isAutoDecision({ decision_id: 'decision_ab12' }), false);
  assert.equal(isAutoDecision(null), false);
});

test('restore points merge snapshots and contexts into one timeline', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    store.snapshot({ name: '存档点', state: { step: 3 } });
    store.saveContext({
      label: '第 4 轮清理',
      turnFrom: 2,
      turnTo: 4,
      turns: [{ turn: 2 }, { turn: 3 }],
      text: '四轮对话',
      chars: 4,
    });

    const points = store.restorePoints(10);
    assert.equal(points.length, 2);
    const kinds = points.map((row) => row.kind).sort();
    assert.deepEqual(kinds, ['context', 'snapshot']);
    for (const row of points) {
      assert.equal(typeof row.id, 'string');
      assert.ok(row.id.length > 0);
      assert.equal(typeof row.created_at, 'string');
    }
    // Both payload types are addressable through their own restore path.
    const snapshotPoint = points.find((row) => row.kind === 'snapshot');
    const contextPoint = points.find((row) => row.kind === 'context');
    assert.equal(snapshotPoint.size_unit, 'bytes');
    assert.equal(contextPoint.size_unit, 'chars');
    assert.deepEqual(store.restoreSnapshot(snapshotPoint.id), { step: 3 });
    assert.ok(store.loadContext(contextPoint.id));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('restore points place missing timestamps last', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    store.snapshot({ name: 'with-time', state: { step: 1 } });
    const realSnapshots = store.listSnapshots.bind(store);
    store.listSnapshots = () => [
      { snapshot_id: 'snap_missing', name: 'missing-time', timestamp: '', state_size: 1 },
      ...realSnapshots(),
    ];
    const points = store.restorePoints(10);
    assert.equal(points[points.length - 1].id, 'snap_missing');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('archive failures are visible in status and cleared by a successful backfill', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root, { autoArchive: false }).init();
    store.stage({ content: 'raw', kind: 'action' });
    store._recordArchiveFailure(new Error('disk full'));
    assert.equal(store.archiveHealth().ok, false);
    assert.equal(store.status().archiveHealth.ok, false);
    store.archive();
    assert.equal(store.archiveHealth().ok, true);
    assert.equal(store.status().archiveHealth.ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot counts use the store dedup rule, not raw archive rows', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    const first = store.stage({ content: 'first', kind: 'action' });
    store.stage({ content: 'second', kind: 'error' });
    store.archive({ categories: { [first.dedup_id]: 'ui_maps' } });
    const snapshot = buildMemorySnapshot(store, { scope: 'shared' });
    assert.equal(snapshot.counts.staging, 2);
    assert.equal(snapshot.counts.archive, 2);
    assert.equal(snapshot.counts.uniqueEvidence, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
