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

test('citation journal sanitizes malformed files and invalid inputs', () => {
  const root = tempRoot();
  try {
    assert.equal(readCitationRate('').recent.length, 0);
    assert.equal(recordCitationExposure('', 'k_a'), false);
    assert.equal(recordCitationExposure(root, [null, '']), false);
    assert.equal(resetCitationRate(''), false);

    fs.mkdirSync(path.dirname(citationRateFile(root)), { recursive: true });
    fs.writeFileSync(citationRateFile(root), JSON.stringify({
      updatedAt: 123,
      exposures: { events: 'x', docs: [] },
      citations: { events: -3, docs: { '': 1, k0: 0, k_bad: 'abc', k_round: 2.6 } },
      recent: [
        null,
        3,
        { type: 'other', docIds: ['k_a'] },
        { type: 'exposure', docIds: [''] },
        { type: 'citation', docIds: ['k_round'], at: 5, session: 7, source: [] },
      ],
    }), 'utf8');
    const sanitized = readCitationRate(root);
    assert.equal(sanitized.updatedAt, null);
    assert.deepEqual(sanitized.exposures, { events: 0, docs: {} });
    assert.deepEqual(sanitized.citations, { events: 0, docs: { k_round: 3 } });
    assert.equal(sanitized.recent.length, 1);
    assert.equal(sanitized.recent[0].at, null);
    assert.equal(sanitized.recent[0].session, '');
    assert.equal(sanitized.recent[0].source, '');

    fs.writeFileSync(citationRateFile(root), '{bad', 'utf8');
    assert.equal(readCitationRate(root).recent.length, 0);

    const meta = { at: '2026-01-01T00:00:00.000Z', session: null, source: null };
    recordCitationExposure(root, ['k_a', 'k_a'], meta);
    const recorded = citationStats(root);
    assert.equal(recorded.exposureEvents, 1);
    assert.equal(recorded.uniqueExposed, 1);

    // A write failure is reported as false instead of throwing.
    const fileRoot = path.join(root, 'not-a-directory');
    fs.writeFileSync(fileRoot, 'x', 'utf8');
    assert.equal(recordCitationUse(fileRoot, 'k_a'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
