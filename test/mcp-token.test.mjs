import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ensureExternalApiToken, ensureMcpToken, externalApiTokenPath,
} from '../lib/mcp-token.js';

test('external API and MCP tokens use separate files and configured values win', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-mcp-token-'));
  try {
    assert.equal(path.basename(externalApiTokenPath(root)), 'external-api-token');
    const first = ensureExternalApiToken(root);
    assert.equal(first.source, 'file');
    assert.ok(first.token.length > 0);
    const second = ensureExternalApiToken(root);
    assert.equal(second.token, first.token);

    fs.writeFileSync(first.file, '\n', 'utf8');
    const regenerated = ensureExternalApiToken(root);
    assert.equal(regenerated.source, 'file');
    assert.ok(regenerated.token.length > 0);

    const configured = ensureExternalApiToken(root, '  configured-token  ');
    assert.deepEqual(configured, { token: 'configured-token', source: 'config', file: '' });
    assert.equal(ensureMcpToken(root, 'mcp-config').source, 'config');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
