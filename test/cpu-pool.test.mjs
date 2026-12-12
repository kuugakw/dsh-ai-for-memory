import test from 'node:test';
import assert from 'node:assert/strict';

import { hashTextsOnWorker, parseJsonTextsOnWorker, shutdownCpuWorker, tokenizeTextsOnWorker } from '../lib/cpu-pool.js';
import { contentTokens } from '../lib/similarity.js';
import { textHash } from '../lib/rag.js';

test('CPU worker hashes text with the same digest as the main thread', async () => {
  const texts = ['', 'a', '中文记忆', 'x'.repeat(32 * 1024)];
  const hashes = await hashTextsOnWorker(texts);
  assert.deepEqual(hashes, texts.map((text) => textHash(text)));
  assert.deepEqual(await hashTextsOnWorker([]), []);
});

test('CPU worker tokenizes text with the same content tokens', async () => {
  const texts = ['alpha beta deployment', '中文记忆检索', ''];
  const lists = await tokenizeTextsOnWorker(texts);
  assert.deepEqual(lists.map((tokens) => [...tokens].sort()), texts.map((text) => [...contentTokens(text)].sort()));
});

test('CPU worker parses JSON and reports per-item failures', async () => {
  const results = await parseJsonTextsOnWorker(['{"a":1}', 'not json', '[1,2]']);
  assert.equal(results[0].ok, true);
  assert.deepEqual(results[0].value, { a: 1 });
  assert.equal(results[1].ok, false);
  assert.deepEqual(results[2].value, [1, 2]);
});

test('CPU worker restarts after shutdown', async () => {
  shutdownCpuWorker();
  assert.deepEqual(await hashTextsOnWorker(['after shutdown']), [textHash('after shutdown')]);
  shutdownCpuWorker();
});
