import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  approveGgufTrust, forgetGgufTrust, GGUF_TRUST_FILE, ggufTrustFile,
  listGgufTrust, verifyGgufTrust,
} from '../lib/gguf-trust.js';
import { minimalGguf, tempRoot } from './helpers.mjs';

test('GGUF trust manifest records a first hash and blocks a later content replacement', async () => {
  const root = tempRoot();
  try {
    const trustDir = path.join(root, 'trust');
    const trustFile = ggufTrustFile(trustDir);
    assert.equal(path.basename(trustFile), GGUF_TRUST_FILE);
    const model = path.join(root, 'model.gguf');
    fs.writeFileSync(model, minimalGguf());

    const first = await verifyGgufTrust(model, { trustFile });
    assert.equal(first.ok, true);
    assert.equal(first.firstUse, true);
    assert.match(first.sha256, /^[0-9a-f]{64}$/);
    assert.equal(fs.existsSync(trustFile), true);

    const second = await verifyGgufTrust(model, { trustFile });
    assert.equal(second.ok, true);
    assert.equal(second.firstUse, false);
    assert.equal(second.sha256, first.sha256);

    fs.writeFileSync(model, Buffer.concat([minimalGguf(), Buffer.from('changed')]));
    const changed = await verifyGgufTrust(model, { trustFile });
    assert.equal(changed.ok, false);
    assert.match(changed.error, /SHA-256|不一致/);

    const approved = await approveGgufTrust(model, { trustFile });
    assert.equal(approved.ok, true);
    const afterApproval = await verifyGgufTrust(model, { trustFile });
    assert.equal(afterApproval.ok, true);
    assert.equal(afterApproval.sha256, approved.sha256);

    const listed = listGgufTrust({ trustFile });
    assert.equal(listed.ok, true);
    assert.equal(listed.models.length, 1);
    assert.equal(listed.models[0].sha256, approved.sha256);

    const forgotten = await forgetGgufTrust(model, { trustFile });
    assert.equal(forgotten.ok, true);
    assert.equal(forgotten.removed, true);
    assert.equal(listGgufTrust({ trustFile }).models.length, 0);
    const again = await verifyGgufTrust(model, { trustFile });
    assert.equal(again.ok, true);
    assert.equal(again.firstUse, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('GGUF trust manifest fails closed on damage and explicit approval repairs it', async () => {
  const root = tempRoot();
  try {
    const trustDir = path.join(root, 'trust');
    const trustFile = ggufTrustFile(trustDir);
    const model = path.join(root, 'model.gguf');
    fs.writeFileSync(model, minimalGguf());
    fs.mkdirSync(trustDir, { recursive: true });
    fs.writeFileSync(trustFile, '{"version":1,"models":', 'utf8');
    const damaged = await verifyGgufTrust(model, { trustFile });
    assert.equal(damaged.ok, false);
    assert.match(damaged.error, /信任清单/);
    assert.equal(listGgufTrust({ trustFile }).ok, false);

    const approved = await approveGgufTrust(model, { trustFile });
    assert.equal(approved.ok, true);
    assert.equal((await verifyGgufTrust(model, { trustFile })).ok, true);

    fs.writeFileSync(trustFile, JSON.stringify({
      version: 1,
      models: { [process.platform === 'win32' ? model.toLowerCase() : model]: { sha256: 'bad' } },
    }), 'utf8');
    const badEntry = await verifyGgufTrust(model, { trustFile });
    assert.equal(badEntry.ok, false);
    assert.match(badEntry.error, /条目损坏/);

    assert.equal((await verifyGgufTrust('', { trustFile })).ok, false);
    assert.equal((await approveGgufTrust('', { trustFile })).ok, false);
    assert.equal((await forgetGgufTrust('', { trustFile })).ok, false);
    assert.equal((await verifyGgufTrust(path.join(root, 'missing.gguf'), { trustFile })).ok, false);
    assert.equal((await forgetGgufTrust(path.join(root, 'missing.gguf'), { trustFile })).removed, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('same-named GGUF files in different directories have independent trust records', async () => {
  const root = tempRoot();
  try {
    const trustFile = ggufTrustFile(path.join(root, 'trust'));
    const first = path.join(root, 'Embedding', 'a', 'model.gguf');
    const second = path.join(root, 'Embedding', 'b', 'model.gguf');
    fs.mkdirSync(path.dirname(first), { recursive: true });
    fs.mkdirSync(path.dirname(second), { recursive: true });
    fs.writeFileSync(first, minimalGguf());
    fs.writeFileSync(second, Buffer.concat([minimalGguf(), Buffer.from('different-model')]));

    const firstTrust = await verifyGgufTrust(first, { trustFile });
    const secondTrust = await verifyGgufTrust(second, { trustFile });
    assert.equal(firstTrust.ok, true);
    assert.equal(secondTrust.ok, true);
    assert.notEqual(firstTrust.sha256, secondTrust.sha256);
    assert.equal(listGgufTrust({ trustFile }).models.length, 2);
    assert.equal(listGgufTrust({ trustFile }).models.filter((row) => path.basename(row.path) === 'model.gguf').length, 2);

    // Replacing one model must not invalidate the same-named sibling.
    fs.writeFileSync(first, Buffer.concat([minimalGguf(), Buffer.from('user-changed')]));
    assert.equal((await verifyGgufTrust(first, { trustFile })).ok, false);
    assert.equal((await verifyGgufTrust(second, { trustFile })).ok, true);

    // Approving the user's change keeps the other path's old hash untouched.
    const approved = await approveGgufTrust(first, { trustFile });
    assert.equal(approved.ok, true);
    assert.equal((await verifyGgufTrust(first, { trustFile })).ok, true);
    assert.equal((await verifyGgufTrust(second, { trustFile })).sha256, secondTrust.sha256);
    const listed = listGgufTrust({ trustFile });
    assert.equal(listed.models.length, 2);
    assert.equal(listed.models.find((row) => row.path === first)?.sha256, approved.sha256);
    assert.equal(listed.models.find((row) => row.path === second)?.sha256, secondTrust.sha256);

    assert.equal((await forgetGgufTrust(first, { trustFile })).removed, true);
    assert.equal((await verifyGgufTrust(second, { trustFile })).ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
