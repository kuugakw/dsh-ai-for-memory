import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  COUNTERFACTUAL_FILE, counterfactualMemoryStats, counterfactualPath, counterfactualStats, readCounterfactual, recordCounterfactual, resetCounterfactual,
} from '../lib/counterfactual.js';
import { tempRoot } from './helpers.mjs';

test('counterfactual journal distinguishes forced signature probes from cold observations', () => {
  const root = tempRoot();
  try {
    assert.equal(counterfactualPath(root), path.join(root, 'metrics', COUNTERFACTUAL_FILE));
    recordCounterfactual(root, {
      kind: 'signature',
      triggerKind: 'error',
      signature: 'error:sk-1234567890abcdef',
      retrieved: 1,
      injected: 1,
      reason: 'forced-probe',
    });
    recordCounterfactual(root, {
      kind: 'signature',
      triggerKind: 'error',
      signature: 'error:empty',
      retrieved: 1,
      injected: 0,
      reason: 'forced-probe',
    });
    recordCounterfactual(root, {
      kind: 'cold-opportunity',
      triggerKind: 'write',
      signature: 'write:client.js',
      retrieved: 2,
      injected: 1,
      coldCandidates: 1,
      coldSelected: 1,
      reason: 'observed',
    });
    recordCounterfactual(root, {
      kind: 'cold-opportunity',
      triggerKind: 'write',
      signature: 'write:client.js',
      retrieved: 2,
      injected: 0,
      coldCandidates: 1,
      coldSelected: 0,
      reason: 'observed',
    });
    const rows = readCounterfactual(root);
    assert.equal(rows.length, 4);
    assert.match(rows[3].signature, /REDACTED:api-key/);
    assert.ok(!rows[3].signature.includes('sk-1234567890abcdef'));
    assert.equal(rows[3].outcome, 'delivered');

    const stats = counterfactualStats(root);
    assert.equal(stats.signature.probes, 2);
    assert.equal(stats.signature.delivered, 1);
    assert.equal(stats.signature.misSuppressionRate, 0.5);
    assert.ok(stats.signature.confidence95.low < 0.5 && stats.signature.confidence95.high > 0.5);
    assert.equal(stats.signature.reliable, false);
    assert.equal(stats.signature.byKind.error.probes, 2);
    assert.equal(stats.cold.opportunities, 2);
    assert.equal(stats.cold.recovered, 1);
    assert.equal(stats.cold.recoveryRate, 0.5);
    assert.equal(stats.cold.causal, false);
    assert.equal(resetCounterfactual(root), true);
    assert.equal(readCounterfactual(root).length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('counterfactual memory stats aggregate session journals', () => {
  const root = tempRoot();
  try {
    const session = path.join(root, 'sessions', 's_abc');
    recordCounterfactual(session, {
      kind: 'signature', triggerKind: 'error', signature: 'error:session', retrieved: 1, injected: 1,
    });
    const stats = counterfactualMemoryStats(root);
    assert.equal(stats.signature.probes, 1);
    assert.equal(stats.signature.misSuppressionRate, 1);
    assert.equal(stats.scopes, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('counterfactual stats fail open when no journal exists', () => {
  const root = tempRoot();
  try {
    const stats = counterfactualStats(root);
    assert.equal(stats.signature.probes, 0);
    assert.equal(stats.signature.misSuppressionRate, null);
    assert.equal(stats.cold.recoveryRate, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
