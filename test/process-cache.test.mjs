import test from 'node:test';
import assert from 'node:assert/strict';

import {
  clearProcessCaches,
  processCache,
  processCacheNames,
  registerProcessCacheCleanup,
} from '../lib/process-cache.js';
import { freezeRetrievalMode, retrievalModeForSession } from '../lib/retrieval-session.js';
import { dshValidatorStatus, resolveDshValidator } from '../lib/session-log-validation.js';
import { cacheEpochs, rootViewCaches } from '../lib/store-core.js';

test('process caches use one stable registry entry per name', () => {
  const first = processCache('test.shared-cache');
  const second = processCache('test.shared-cache');
  assert.equal(first, second);
  first.set('key', 'value');
  assert.equal(second.get('key'), 'value');
  assert.ok(processCacheNames().includes('test.shared-cache'));
  assert.throws(() => processCache(''), /name/);
});

test('clearing process caches empties registered maps in place', () => {
  const cache = processCache('test.in-place');
  cache.set('still-referenced', 1);
  rootViewCaches.set('test-root', { documents: null });
  cacheEpochs.set('test-root', 7);
  freezeRetrievalMode('process-cache-session', 'hybrid');
  assert.equal(retrievalModeForSession('process-cache-session'), 'hybrid');

  clearProcessCaches();
  assert.equal(cache.size, 0, 'existing Map references must see the cleared cache');
  assert.equal(rootViewCaches.size, 0);
  assert.equal(cacheEpochs.size, 0);
  assert.equal(retrievalModeForSession('process-cache-session'), null);
  clearProcessCaches();
  assert.ok(true, 'clear is idempotent');
});

test('single-value cache cleanups run through the same registry', () => {
  let value = 'dirty';
  const unregister = registerProcessCacheCleanup('test.single-slot', () => {
    value = 'clean';
  });
  assert.ok(processCacheNames().includes('test.single-slot'));
  clearProcessCaches();
  assert.equal(value, 'clean');
  unregister();
  assert.equal(processCacheNames().includes('test.single-slot'), false);
});

test('cleanup registration validates inputs and isolates throwing resets', () => {
  assert.throws(() => registerProcessCacheCleanup('', () => {}), /name/);
  assert.throws(() => registerProcessCacheCleanup('test.invalid', null), /cleanup/);
  let after = false;
  registerProcessCacheCleanup('test.throwing', () => {
    throw new Error('reset failed');
  });
  registerProcessCacheCleanup('test.after-throw', () => {
    after = true;
  });
  clearProcessCaches();
  assert.equal(after, true, 'later cleanups still run after a failure');
});

test('the validator cache registered by the validation module is reset on teardown', async () => {
  await resolveDshValidator();
  clearProcessCaches();
  assert.equal(dshValidatorStatus().note, '尚未探测 DSH 校验器');
});
