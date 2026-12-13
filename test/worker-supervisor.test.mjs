import test from 'node:test';
import assert from 'node:assert/strict';

import { disposeWorkers } from '../lib/worker-supervisor.js';

test('worker teardown is idempotent and safe when no worker ever started', async () => {
  await disposeWorkers();
  await disposeWorkers();
  assert.ok(true, 'teardown must never throw into the host');
});
