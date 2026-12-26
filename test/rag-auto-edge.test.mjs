import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { normalizeConfig } from '../lib/config.js';
import {
  AUTO_INDEX_RETRY_MS, cancelRagRefresh, flushRagRefresh, retryDelayFor, scheduleLocalRagRefresh,
} from '../lib/rag-auto.js';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aim-rag-auto-edge-'));
}

test('rag auto refresh sanitizes retry schedules and rejects unusable endpoints', async () => {
  assert.equal(retryDelayFor(0, []), AUTO_INDEX_RETRY_MS[0]);
  assert.equal(retryDelayFor(-1), AUTO_INDEX_RETRY_MS[0]);
  assert.equal(retryDelayFor(0, [0, 5]), 0);
  assert.equal(retryDelayFor(0, [-1]), 0);
  assert.equal(retryDelayFor(1, [1]), 0);
  assert.equal(retryDelayFor(0, 'bad'), AUTO_INDEX_RETRY_MS[0]);

  const root = tempRoot();
  try {
    assert.equal(scheduleLocalRagRefresh(null, { root }), false);
    assert.equal(scheduleLocalRagRefresh({ ragMount: false }, { root }), false);
    const local = normalizeConfig({ root, ragMount: true, ragMode: 'local' });
    assert.equal(scheduleLocalRagRefresh(local, { root }), false);
    const noModel = normalizeConfig({
      root,
      ragMount: true,
      ragMode: 'embedding',
      externalEmbedBaseUrl: 'http://127.0.0.1:1',
      externalEmbedModel: '',
    });
    assert.equal(scheduleLocalRagRefresh(noModel, { root }), false);
    const noIndex = normalizeConfig({
      root,
      ragMount: true,
      ragMode: 'embedding',
      externalEmbedBaseUrl: 'http://127.0.0.1:1',
      externalEmbedModel: 'mock-embed',
    });
    assert.equal(scheduleLocalRagRefresh(noIndex, { root }), false);
    assert.equal(await flushRagRefresh(root), false);
    cancelRagRefresh();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
