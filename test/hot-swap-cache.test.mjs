import test from 'node:test';
import assert from 'node:assert/strict';

import { HotSwapCache } from '../lib/hot-swap-cache.js';

const weighted = (value) => value.bytes;

test('hot-swap cache evicts the least-recently-used entry and reports swaps', () => {
  const swapped = [];
  const cache = new HotSwapCache({
    maxEntries: 2,
    maxBytes: 1000,
    estimate: weighted,
    onSwapOut: (key, value, bytes) => swapped.push({ key, value, bytes }),
  });
  cache.set('a', { id: 'a', bytes: 10 });
  cache.set('b', { id: 'b', bytes: 20 });
  assert.equal(cache.get('a')?.id, 'a');
  cache.set('c', { id: 'c', bytes: 30 });

  assert.equal(cache.size, 2);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('a')?.id, 'a');
  assert.equal(cache.get('c')?.id, 'c');
  assert.equal(cache.stats().hits, 3);
  assert.equal(cache.stats().misses, 1);
  assert.equal(cache.stats().swaps, 1);
  assert.equal(cache.stats().lastEvicted, 'b');
  assert.deepEqual(swapped, [{ key: 'b', value: { id: 'b', bytes: 20 }, bytes: 20 }]);
});

test('peek reads an entry without counting a hit or refreshing LRU order', () => {
  const cache = new HotSwapCache({ maxEntries: 2, maxBytes: 1000, estimate: weighted });
  cache.set('a', { id: 'a', bytes: 10 });
  cache.set('b', { id: 'b', bytes: 20 });

  assert.equal(cache.peek('a')?.id, 'a');
  assert.equal(cache.peek('missing'), undefined);
  assert.equal(cache.stats().hits, 0);
  assert.equal(cache.stats().misses, 0);

  // A probe must not count as a use: 'b' is still the newest entry, so adding
  // 'c' evicts 'a'.
  cache.set('c', { id: 'c', bytes: 30 });
  assert.equal(cache.get('a'), undefined);
  assert.equal(cache.get('b')?.id, 'b');
  assert.equal(cache.get('c')?.id, 'c');
});

test('resident floor wins over the entry and byte caps', () => {
  const cache = new HotSwapCache({
    maxEntries: 1,
    maxBytes: 10,
    minEntries: 2,
    estimate: weighted,
  });
  cache.set('a', { id: 'a', bytes: 10 });
  cache.set('b', { id: 'b', bytes: 10 });
  cache.set('c', { id: 'c', bytes: 10 });

  const stats = cache.stats();
  assert.equal(stats.entries, 2);
  assert.equal(stats.bytes, 20);
  assert.ok(stats.bytes > stats.maxBytes);
  assert.equal(stats.minEntries, 2);
  assert.equal(stats.swaps, 1);
});

test('byte floor prevents an eviction that would drop below it', () => {
  const cache = new HotSwapCache({
    maxEntries: 12,
    maxBytes: 20,
    minBytes: 25,
    estimate: weighted,
  });
  cache.set('a', { id: 'a', bytes: 10 });
  cache.set('b', { id: 'b', bytes: 10 });
  cache.set('c', { id: 'c', bytes: 10 });

  // Removing any 10-byte entry leaves 20, below the 25-byte floor; keep the
  // cache above budget rather than break the guarantee.
  assert.equal(cache.size, 3);
  assert.equal(cache.stats().bytes, 30);
  assert.equal(cache.stats().swaps, 0);

  cache.setLimits({ minBytes: 0 });
  assert.equal(cache.size, 2);
  assert.equal(cache.stats().bytes, 20);
  assert.equal(cache.stats().swaps, 1);
});

test('reweigh and delete keep byte accounting exact', () => {
  const cache = new HotSwapCache({
    maxEntries: 12,
    maxBytes: 100,
    estimate: weighted,
  });
  const a = { id: 'a', bytes: 10 };
  cache.set('a', a);
  assert.equal(cache.stats().bytes, 10);

  a.bytes = 150;
  cache.reweigh('a');
  // The single active entry is larger than the budget; it stays resident.
  assert.equal(cache.size, 1);
  assert.equal(cache.stats().bytes, 150);
  assert.equal(cache.get('a'), a);

  cache.set('b', { id: 'b', bytes: 20 });
  // Adding a second entry makes the over-budget active entry evictable.
  assert.equal(cache.size, 1);
  assert.equal(cache.stats().bytes, 20);
  assert.equal(cache.get('a'), undefined);

  cache.delete('b');
  assert.equal(cache.stats().bytes, 0);
  cache.clear();
  assert.equal(cache.stats().bytes, 0);
  assert.equal(cache.stats().entries, 0);
});
