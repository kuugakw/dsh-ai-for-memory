import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  citationRateFile, citationStats, readCitationRate, recordCitationExposure,
  recordCitationUse, resetCitationRate,
} from '../lib/citation-metrics.js';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aim-citation-rate-'));
}

test('citation journal keeps exposure and citation counts separate', () => {
  const root = tempRoot();
  try {
    assert.equal(recordCitationExposure(root, ['k_a', 'k_b', 'k_a'], { session: 's1', source: 'search' }), true);
    assert.equal(recordCitationUse(root, ['k_a'], { session: 's1', source: 'assistant' }), true);
    const stats = citationStats(root);
    assert.equal(stats.exposureEvents, 2);
    assert.equal(stats.citationEvents, 1);
    assert.equal(stats.uniqueExposed, 2);
    assert.equal(stats.uniqueCited, 1);
    assert.equal(stats.rate, 0.5);
    assert.equal(stats.uniqueRate, 0.5);
    assert.equal(stats.recent.length, 2);
    assert.equal(readCitationRate(root).exposures.docs.k_a, 1);
    assert.ok(fs.existsSync(citationRateFile(root)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('citation journal ignores empty input and resets its own file', () => {
  const root = tempRoot();
  try {
    assert.equal(recordCitationExposure(root, [], {}), false);
    assert.equal(citationStats(root).rate, null);
    recordCitationUse(root, 'k_a');
    assert.equal(citationStats(root).rate, null, 'no citation rate without exposure');
    recordCitationExposure(root, 'k_a');
    assert.equal(citationStats(root).rate, 1);
    assert.equal(resetCitationRate(root), true);
    assert.equal(citationStats(root).exposureEvents, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
