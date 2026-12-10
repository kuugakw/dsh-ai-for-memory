import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  TURN_LATENCY_SLO, latencyMemoryStats, latencyStats, readTurnLatency, recordTurnLatency, resetTurnLatency,
} from '../lib/latency.js';
import { tempRoot } from './helpers.mjs';

test('latency SLO has no verdict without samples', () => {
  const root = tempRoot();
  try {
    const stats = latencyStats(root);
    assert.equal(stats.status, 'no-data');
    assert.equal(stats.samples, 0);
    assert.equal(stats.preStep.p95, null);
    assert.equal(stats.turn.p95, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('latency SLO flags a breach only after the sample floor', () => {
  const root = tempRoot();
  try {
    // One turn with 20 fast pre-steps: enough pre-step samples, one turn
    // sample. The pre-step SLO can pass while turn counts remain insufficient.
    recordTurnLatency(root, {
      turn: 1,
      session: 's_one',
      steps: Array.from({ length: TURN_LATENCY_SLO.minSamples }, () => 10),
      totalMs: 200,
    });
    let stats = latencyStats(root);
    assert.equal(stats.status, 'insufficient');
    assert.equal(stats.preStep.count, TURN_LATENCY_SLO.minSamples);
    assert.equal(stats.preStep.p95, 10);
    assert.equal(stats.turn.count, 1);
    for (let turn = 2; turn <= TURN_LATENCY_SLO.minSamples; turn += 1) {
      recordTurnLatency(root, {
        turn,
        session: 's_one',
        steps: [10],
        totalMs: 10,
      });
    }
    stats = latencyStats(root);
    assert.equal(stats.status, 'ok');
    assert.equal(stats.turn.count, TURN_LATENCY_SLO.minSamples);

    recordTurnLatency(root, {
      turn: 99,
      session: 's_one',
      steps: Array.from({ length: TURN_LATENCY_SLO.minSamples }, () => TURN_LATENCY_SLO.preStepP95Ms + 10),
      totalMs: 5000,
    });
    stats = latencyStats(root);
    assert.equal(stats.status, 'breach');
    assert.ok(stats.breaches.includes('pre-step p95'));
    assert.ok(stats.breaches.includes('pre-step p99') === false, 'p99 is below its own budget');
    assert.ok(stats.preStep.p95 > TURN_LATENCY_SLO.preStepP95Ms);
    assert.ok(resetTurnLatency(root));
    assert.equal(readTurnLatency(root).length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('latency memory report aggregates conversation journals', () => {
  const root = tempRoot();
  try {
    const session = path.join(root, 'sessions', 's_abc');
    recordTurnLatency(session, {
      turn: 1,
      session: 's_abc',
      steps: [25, 35],
      totalMs: 60,
    });
    const stats = latencyMemoryStats(root);
    assert.equal(stats.samples, 1);
    assert.equal(stats.scopes, 2);
    assert.equal(stats.turn.p95, 60);
    assert.deepEqual(stats.preStep.count, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
