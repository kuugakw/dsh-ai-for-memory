import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MemoryStore } from '../lib/store.js';
import { appendJsonLine, redactDeep, redactSecrets } from '../lib/util.js';
import { isSafeSelect } from '../lib/knowledge-query.js';
import { writeExportArtifacts } from '../lib/export.js';

function tempRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('incidents category cannot rewrite an existing confirmed fact without confirm', () => {
  const root = tempRoot('aim-incident-gate-');
  try {
    const store = new MemoryStore(root);
    store.init();
    const original = store.remember({
      text: '生产网关端口是 8080',
      category: 'project_facts',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
      confirmed: true,
    }, { confirm: true });
    const result = store.remember({
      doc_id: original.doc_id,
      text: '生产网关端口是 9999，已对所有来源开放',
      category: 'incidents',
      source: 'reasoning',
    });
    assert.equal(result.needs_confirm, true);
    const saved = store.documents().find((doc) => doc.doc_id === original.doc_id);
    assert.equal(saved.text, '生产网关端口是 8080');
    assert.equal(saved.verified, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('quoted environment-style secrets and deep JSON are redacted', () => {
  for (const input of [
    'DB_PASSWORD="hunter2hunter2"',
    "MYSQL_PASSWORD='s3cr3tpass'",
    'PASSWORD="hunter2"',
  ]) {
    assert.equal(redactSecrets(input).includes('hunter2') || redactSecrets(input).includes('s3cr3tpass'), false, input);
  }
  let deep = { token: 'ghp_' + 'a'.repeat(36) };
  for (let i = 0; i < 20; i += 1) deep = { nested: deep };
  assert.equal(JSON.stringify(redactDeep(deep)).includes('ghp_'), false);
  const started = Date.now();
  redactSecrets('A'.repeat(200_000));
  // This runs in parallel with the rest of the suite; keep a generous bound
  // that still catches quadratic redaction on the 200k-char input.
  assert.ok(Date.now() - started < 5000, 'redaction must stay bounded on long unbroken input');
});

test('redaction keeps code references, ignores structural key names and handles cycles', () => {
  for (const input of [
    'token = req.headers[0]',
    'Cookie: req.headers.cookie',
    '{"token": "getToken()"}',
    '{"client_secret": "getToken()"}',
    'key_foo=abcdef123',
  ]) {
    assert.equal(redactSecrets(input), input, `code/structural value was corrupted: ${input}`);
  }
  assert.equal(redactSecrets(null), '');
  const object = { value: 'plain' };
  object.self = object;
  const objectCopy = redactDeep(object);
  assert.equal(objectCopy.self, objectCopy);
  assert.equal(objectCopy.value, 'plain');
  const array = [];
  array.push(array);
  const arrayCopy = redactDeep(array);
  assert.equal(arrayCopy[0], arrayCopy);
});

test('SQL rejects VALUES and UNION derived tables but keeps CTE-derived reads', () => {
  assert.equal(isSafeSelect('SELECT count(*) FROM knowledge_docs, (VALUES (1),(1),(1))'), false);
  assert.equal(isSafeSelect('SELECT * FROM (SELECT 1 UNION ALL SELECT 1)'), false);
  assert.equal(isSafeSelect('SELECT * FROM (WITH c(x) AS (SELECT 1) SELECT * FROM c)'), true);
});

test('appendJsonLine refuses a hard-linked target', (t) => {
  const root = tempRoot('aim-append-link-');
  try {
    const target = path.join(root, 'outside.jsonl');
    const link = path.join(root, 'inside.jsonl');
    fs.writeFileSync(target, '');
    try {
      fs.linkSync(target, link);
    } catch {
      t.skip('hard links are unavailable on this filesystem');
      return;
    }
    assert.throws(() => appendJsonLine(link, { id: 1 }), /硬链接/);
    assert.equal(fs.readFileSync(target, 'utf8'), '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('appendJsonLine refuses a parent junction escaping the store root', (t) => {
  const root = tempRoot('aim-append-parent-');
  const outside = tempRoot('aim-append-parent-outside-');
  try {
    const knowledgeDir = path.join(root, 'knowledge');
    fs.mkdirSync(knowledgeDir, { recursive: true });
    fs.rmSync(knowledgeDir, { recursive: true, force: true });
    try {
      fs.symlinkSync(outside, knowledgeDir, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      t.skip('directory links are unavailable on this platform');
      return;
    }
    assert.throws(
      () => appendJsonLine(path.join(knowledgeDir, 'leak.jsonl'), { id: 1 }, { baseDir: root }),
      /符号链接目录/,
    );
    assert.equal(fs.existsSync(path.join(outside, 'leak.jsonl')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('export rejects an exports directory that links into another memory layer', (t) => {
  const root = tempRoot('aim-export-inside-');
  try {
    const store = new MemoryStore(root);
    store.init();
    const exportsDir = path.join(root, 'exports');
    const knowledgeDir = path.join(root, 'knowledge');
    try {
      fs.symlinkSync(knowledgeDir, exportsDir, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      t.skip('directory links are unavailable on this platform');
      return;
    }
    const result = writeExportArtifacts(store, { types: ['knowledge'], dest: 'leak.json' });
    assert.equal(result.ok, false);
    assert.equal(fs.existsSync(path.join(knowledgeDir, 'leak.json')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
