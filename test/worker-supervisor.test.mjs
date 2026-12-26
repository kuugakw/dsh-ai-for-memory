import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { disposeWorkers } from '../lib/worker-supervisor.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('worker teardown is idempotent and safe when no worker ever started', async () => {
  await disposeWorkers();
  await disposeWorkers();
  assert.ok(true, 'teardown must never throw into the host');
});

test('heavy worker facades share the generic worker client', () => {
  for (const name of ['cpu-pool.js', 'rag-async.js', 'retrieval-async.js', 'turn-async.js']) {
    const source = fs.readFileSync(path.join(root, 'lib', name), 'utf8');
    assert.match(source, /createWorkerClient\(/, `${name} should use the shared worker client`);
    assert.doesNotMatch(source, /new Worker\(/, `${name} must not duplicate Worker lifecycle code`);
  }
});
