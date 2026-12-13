import test from 'node:test';
import assert from 'node:assert/strict';

import { WORKER_POLICY } from '../lib/worker-policy.js';
import { withHeavyWorkerSlot } from '../lib/worker-limiter.js';

test('worker policy is bounded and constrained machines stay at one heavy slot', () => {
  assert.ok(WORKER_POLICY.logicalCpus >= 1);
  assert.ok(WORKER_POLICY.heavyWorkers >= 1 && WORKER_POLICY.heavyWorkers <= 4);
  assert.ok(WORKER_POLICY.sqliteWorkers >= 1 && WORKER_POLICY.sqliteWorkers <= 4);
  assert.ok(WORKER_POLICY.idleMs >= 5_000);
  assert.ok(WORKER_POLICY.queueMax >= 1);
  assert.ok(WORKER_POLICY.ioParallelism >= 1 && WORKER_POLICY.ioParallelism <= 4);
  if (WORKER_POLICY.constrained) assert.equal(WORKER_POLICY.heavyWorkers, 1);
});

test('heavy worker limiter never exceeds the configured slots', async () => {
  let active = 0;
  let maxActive = 0;
  await Promise.all(Array.from({ length: WORKER_POLICY.heavyWorkers + 2 }, async () => {
    await withHeavyWorkerSlot(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
    });
  }));
  assert.ok(maxActive <= WORKER_POLICY.heavyWorkers);
  assert.equal(active, 0);
});
