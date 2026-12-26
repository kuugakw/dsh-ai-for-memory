import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { normalizeConfig } from '../lib/config.js';
import { createApiTool } from '../lib/tools-api.js';

test('aim_api surfaces unavailable services, invalid probe targets and unknown actions', async () => {
  const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-tools-api-'));
  try {
    const editor = { entries: () => [], configuration: () => [] };
    const tool = createApiTool(
      normalizeConfig({ capabilityApi: true }),
      { registryDir, getService: (name) => (name === 'configEditor' ? editor : undefined) },
      {},
    );
    assert.equal(tool.isConcurrencySafe({}), false);
    assert.equal(tool.presentCall({ action: 'list' }).title, 'AI for Memory · cloud API');
    assert.equal(typeof await tool.execute({ action: 'list' }), 'string');
    assert.equal(typeof await tool.execute({ action: 'models' }), 'string');
    assert.equal(typeof await tool.execute({}), 'string');
    const probe = await tool.execute({ action: 'test', base_url: 'http://127.0.0.1:1/v1' });
    assert.match(probe, /探测失败/);
    await assert.rejects(() => tool.execute({ action: 'test', base_url: 'not-a-url' }), /base_url/);
    await assert.rejects(() => tool.execute({ action: 'bogus' }), /未知 action/);
  } finally {
    fs.rmSync(registryDir, { recursive: true, force: true });
  }
});
