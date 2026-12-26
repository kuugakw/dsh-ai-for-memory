import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  estimateTokens, hasConfiguredLimits, parsePositiveCount, readCloudLimits,
  readModelContextWindow, readModelLimit, removeProviderLimits, saveModelLimit,
} from '../lib/cloud-rate-limit.js';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aim-rate-limit-extra-'));
}

test('cloud rate limit parsing sanitizes malformed files and partial updates', () => {
  assert.equal(parsePositiveCount(''), 0);
  assert.equal(parsePositiveCount('abc'), 0);
  assert.equal(parsePositiveCount('0'), 0);
  assert.equal(parsePositiveCount('12'), 12);
  assert.equal(parsePositiveCount('1.5k'), 1500);
  assert.equal(parsePositiveCount('2M'), 2_000_000);
  assert.equal(parsePositiveCount(' 0.5 '), 0);
  assert.equal(saveModelLimit('', 'acme', 'm', {}), null);
  assert.equal(saveModelLimit(null, 'acme', 'm', {}), null);
  removeProviderLimits('', 'acme');

  const root = tempRoot();
  try {
    assert.deepEqual(readCloudLimits(''), { version: 3, models: [] });
    assert.deepEqual(readCloudLimits(root), { version: 3, models: [] });
    const file = path.join(root, 'cloud-rate-limits.json');
    fs.writeFileSync(file, '{bad', 'utf8');
    assert.deepEqual(readCloudLimits(root), { version: 3, models: [] });
    fs.writeFileSync(file, JSON.stringify({ models: 'bad' }), 'utf8');
    assert.deepEqual(readCloudLimits(root), { version: 3, models: [] });
    fs.writeFileSync(file, JSON.stringify({
      version: 2,
      models: [
        null,
        { provider: 'a' },
        { provider: 'acme', model: 'm', enabled: true, rpm: '5', tpm: '2M', contextWindow: '8k' },
      ],
    }), 'utf8');
    const legacy = readCloudLimits(root);
    assert.equal(legacy.version, 3);
    assert.equal(legacy.models.length, 1);
    assert.equal(legacy.models[0].enabled, false, 'legacy rows stay off after upgrade');
    assert.equal(legacy.models[0].rpm, 5);
    assert.equal(legacy.models[0].tpm, 2_000_000);
    assert.equal(legacy.models[0].contextWindow, 8000);
    assert.equal(readModelLimit(root, 'acme', 'm'), null);
    assert.equal(readModelContextWindow(root, 'acme', 'm'), 8000);

    const saved = saveModelLimit(root, 'acme', 'm', {
      enabled: true, rpm: 9, context_window: '10k',
    });
    assert.equal(saved.enabled, true);
    assert.equal(saved.rpm, 9);
    assert.equal(saved.contextWindow, 10000);
    const partial = saveModelLimit(root, 'acme', 'm', { tpm: '3M' });
    assert.equal(partial.enabled, true, 'partial updates keep the switch');
    assert.equal(partial.rpm, 9, 'partial updates keep existing limits');
    assert.equal(partial.tpm, 3_000_000);
    assert.equal(readModelLimit(root, 'acme', 'm')?.rpm, 9);
    assert.equal(hasConfiguredLimits(root), true);
    saveModelLimit(root, 'acme', 'other', { enabled: true });
    const cached = readCloudLimits(root);
    assert.equal(readCloudLimits(root), cached, 'unchanged files reuse the cache');

    removeProviderLimits(root, 'missing');
    removeProviderLimits(root, 'acme');
    assert.equal(readCloudLimits(root).models.length, 0);
    assert.equal(hasConfiguredLimits(root), false);

    // A large file skips the digest path and is still read once then cached.
    const largeModels = Array.from({ length: 2500 }, (_, index) => ({ provider: 'p', model: `m${index}` }));
    fs.writeFileSync(file, JSON.stringify({ version: 3, models: largeModels }), 'utf8');
    assert.equal(readCloudLimits(root).models.length, 2500);
    assert.equal(readCloudLimits(root).models.length, 2500);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('token estimates cover CJK, tool schemas, message shapes and output defaults', () => {
  assert.deepEqual(estimateTokens({}), { input: 1, output: 1024 });
  assert.deepEqual(estimateTokens({
    system: '你好世界',
    messages: [
      { content: 'abcd' },
      { content: [{ text: '12', arguments: '{}' }, null] },
      { content: 42 },
    ],
    tools: [{ name: 't' }],
    maxTokens: 99.9,
  }), { input: 10, output: 99 });
  assert.deepEqual(estimateTokens({ messages: 'bad', tools: [], maxTokens: -1 }), { input: 1, output: 1024 });
  const circular = {};
  circular.self = circular;
  assert.deepEqual(estimateTokens({ tools: circular }), { input: 1, output: 1024 });
});
