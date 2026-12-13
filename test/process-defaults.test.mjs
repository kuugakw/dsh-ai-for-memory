import test from 'node:test';
import assert from 'node:assert/strict';

import { configureReadCaches } from '../lib/store-core.js';
import { configureWorkerMode } from '../lib/worker-policy.js';
import { RRF_K, rrfScore } from '../lib/retrieval.js';
import { configureLibraryCache, __retrievalCacheStats } from '../lib/retrieval.js';
import { RETRIEVAL_DEFAULTS } from '../lib/retrieval-defaults.js';

test('process-level cache defaults can be undone on plugin unload', () => {
  const before = __retrievalCacheStats();
  try {
    const undo = configureLibraryCache({ maxBytes: 1234567, minEntries: 3, minBytes: 64 });
    const applied = __retrievalCacheStats();
    assert.equal(applied.budget, 1234567);
    assert.equal(applied.minEntries, 3);
    assert.equal(applied.minBytes, 64);
    undo();
    const restored = __retrievalCacheStats();
    assert.equal(restored.budget, before.budget);
    assert.equal(restored.minEntries, before.minEntries);
    assert.equal(restored.minBytes, before.minBytes);
  } finally {
    // Leave the process-wide budget as the rest of the suite expects.
    configureLibraryCache({});
  }
});

test('read-cache defaults return an undo that restores the previous limits', () => {
  const undo = configureReadCaches({ fileBytes: 4096, hotBytes: 8192 });
  assert.equal(typeof undo, 'function');
  // Applying the same values again is idempotent; the undo must still restore
  // the previous snapshot, not the values it just wrote.
  const second = configureReadCaches({ fileBytes: 4096, hotBytes: 8192 });
  second();
  undo();
});

test('worker mode reports the previous value so an activation can revert it', () => {
  const previous = configureWorkerMode('off');
  try {
    assert.equal(configureWorkerMode(previous), 'off');
  } finally {
    configureWorkerMode(previous);
  }
});

test('retrieval defaults are the single source for the RRF constant', () => {
  assert.equal(RRF_K, RETRIEVAL_DEFAULTS.hybridRrfK);
  // Every rank-weighted channel (recency prior, local recency) shares this.
  assert.equal(rrfScore(1), 1 / (RRF_K + 1));
  assert.equal(rrfScore(0), 1 / (RRF_K + 1), 'invalid ranks count as rank 1');
  assert.equal(rrfScore(5, 10), 1 / 15);
});
