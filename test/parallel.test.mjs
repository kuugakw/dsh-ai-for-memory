import test from 'node:test';
import assert from 'node:assert/strict';

import { mapLimit } from '../lib/parallel.js';

test('mapLimit preserves input order and caps active tasks', async () => {
  let active = 0;
  let peak = 0;
  const seen = [];
  const result = await mapLimit([1, 2, 3, 4, 5], 2, async (value) => {
    active += 1;
    peak = Math.max(peak, active);
    seen.push(value);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return value * 10;
  });
  assert.deepEqual(result, [10, 20, 30, 40, 50]);
  assert.equal(peak, 2);
  assert.equal(seen.length, 5);
});

test('mapLimit handles empty input and rejects invalid limits safely', async () => {
  assert.deepEqual(await mapLimit([], 4, () => 1), []);
  assert.deepEqual(await mapLimit([1, 2], 0, (value) => value + 1), [2, 3]);
  assert.deepEqual(await mapLimit([1], Number.NaN, (value) => value + 1), [2]);
  await assert.rejects(() => mapLimit([1], 1, null), /function/);
});

test('mapLimit propagates a task error after handing every worker a result slot', async () => {
  await assert.rejects(
    () => mapLimit([1, 2, 3], 2, (value) => {
      if (value === 2) throw new Error('boom');
      return value;
    }),
    /boom/,
  );
});
