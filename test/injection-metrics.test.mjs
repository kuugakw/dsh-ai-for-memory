import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  injectionStats, readTurnInjection, recordTurnInjection, resetTurnInjection, turnInjectionFile,
} from '../lib/injection-metrics.js';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aim-injection-'));
}

test('injection ledger records independent per-turn tokens and sources', () => {
  const root = tempRoot();
  try {
    assert.equal(recordTurnInjection(root, {
      turn: 1,
      session: 's1',
      tokens: 120,
      chars: 400,
      blocks: 2,
      bySource: {
        trigger: { tokens: 100, chars: 340, blocks: 1 },
        profile: { tokens: 20, chars: 60, blocks: 1 },
      },
    }), true);
    assert.equal(recordTurnInjection(root, {
      turn: 2,
      session: 's1',
      tokens: 0,
      chars: 0,
      blocks: 0,
    }), true);

    const samples = readTurnInjection(root);
    assert.equal(samples.length, 2);
    assert.equal(samples[0].tokens, 120);
    assert.equal(samples[0].bySource.trigger.tokens, 100);

    const stats = injectionStats(root);
    assert.equal(stats.samples, 2);
    assert.equal(stats.zeroTurns, 1);
    assert.equal(stats.last.turn, 2);
    assert.equal(stats.tokens.total, 120);
    assert.equal(stats.tokens.max, 120);
    assert.equal(stats.bySource.trigger.tokens, 100);
    assert.equal(stats.bySource.profile.blocks, 1);
    assert.equal(stats.recent.length, 2);
    assert.ok(fs.existsSync(turnInjectionFile(root)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('injection ledger reset removes only its own journal', () => {
  const root = tempRoot();
  try {
    recordTurnInjection(root, { turn: 1, tokens: 1, chars: 1, blocks: 1 });
    assert.equal(resetTurnInjection(root), true);
    assert.equal(readTurnInjection(root).length, 0);
    assert.equal(injectionStats(root).samples, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
