import test from 'node:test';
import assert from 'node:assert/strict';

import { hashTextsOnWorker, shutdownCpuWorker } from '../lib/cpu-pool.js';
import { textHash } from '../lib/rag.js';

test('CPU worker hashes text with the same digest as the main thread', async () => {
  const texts = ['', 'a', '中文记忆', 'x'.repeat(32 * 1024)];
  const hashes = await hashTextsOnWorker(texts);
  assert.deepEqual(hashes, texts.map((text) => textHash(text)));
  assert.deepEqual(await hashTextsOnWorker([]), []);
});

test('CPU worker restarts after shutdown', async () => {
  shutdownCpuWorker();
  assert.deepEqual(await hashTextsOnWorker(['after shutdown']), [textHash('after shutdown')]);
  shutdownCpuWorker();
});
