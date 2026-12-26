import test from 'node:test';
import assert from 'node:assert/strict';

import { createActivationLifecycle } from '../lib/activation-lifecycle.js';
import { normalizeConfig } from '../lib/config.js';
import { processCache } from '../lib/process-cache.js';
import { __retrievalCacheStats } from '../lib/retrieval.js';

test('an activation lifecycle restores process cache defaults on dispose', () => {
  const before = __retrievalCacheStats();
  const resolved = normalizeConfig({
    libraryCacheBytes: 1234567,
    libraryCacheMinEntries: 3,
    libraryCacheMinBytes: 64,
  });
  const registeredCache = processCache('test.activation-lifecycle');
  registeredCache.set('key', 'value');
  const lifecycle = createActivationLifecycle({ resolved });
  try {
    const applied = __retrievalCacheStats();
    assert.equal(applied.budget, 1234567);
    assert.equal(applied.minEntries, 3);
    assert.equal(applied.minBytes, 64);
  } finally {
    lifecycle.dispose();
  }
  const restored = __retrievalCacheStats();
  assert.deepEqual(restored, before);
  assert.equal(registeredCache.size, 0, 'activation teardown clears registered process caches');
});

test('activation teardown is ordered, idempotent and isolates cleanup failures', () => {
  const events = [];
  const health = [];
  const lifecycle = createActivationLifecycle({
    resolved: normalizeConfig({}),
    recordHealth: (code, detail) => health.push({ code, detail }),
  });
  const removeA = lifecycle.addCleanup('a', () => events.push('a'));
  lifecycle.addCleanup('b', () => {
    events.push('b');
    throw new Error('cleanup failed');
  });
  lifecycle.addCleanup('c', () => events.push('c'));
  removeA();

  lifecycle.dispose();
  lifecycle.dispose();
  assert.deepEqual(events, ['c', 'b']);
  assert.ok(health.some((row) => row.code === 'unload:b' && /cleanup failed/.test(row.detail)));

  lifecycle.addCleanup('late', () => events.push('late'));
  assert.deepEqual(events, ['c', 'b', 'late'], 'late cleanup runs immediately after dispose');
});
