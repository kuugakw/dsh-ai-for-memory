import test from 'node:test';
import assert from 'node:assert/strict';

import { workerBudgetSnapshot } from '../lib/worker-budget.js';
import { configureWorkerMode } from '../lib/worker-policy.js';

test('worker budget reports explicit off and max modes', () => {
  const previous = configureWorkerMode('off');
  try {
    const off = workerBudgetSnapshot();
    assert.equal(off.mode, 'off');
    assert.equal(off.limits.heavyWorkers, 0);
    assert.equal(off.limits.sqliteWorkers, 0);
  } finally {
    configureWorkerMode(previous);
  }

  const previousMax = configureWorkerMode('max');
  try {
    const max = workerBudgetSnapshot();
    assert.equal(max.mode, 'max');
    assert.ok(max.limits.heavyWorkers >= 1);
    assert.ok(max.limits.ioParallelism >= 1);
  } finally {
    configureWorkerMode(previousMax);
  }

  const before = workerBudgetSnapshot().mode;
  assert.equal(configureWorkerMode('invalid'), before);
  assert.equal(workerBudgetSnapshot().mode, before, 'an invalid mode leaves the policy unchanged');
});
