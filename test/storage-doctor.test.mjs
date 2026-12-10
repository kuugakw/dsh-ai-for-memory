import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { diagnoseStorage, formatStorageDiagnosis, formatStorageBytes } from '../lib/storage-doctor.js';
import { tempRoot } from './helpers.mjs';

test('storage doctor accepts a normal JSON layer', () => {
  const root = tempRoot();
  try {
    fs.mkdirSync(path.join(root, 'knowledge'), { recursive: true });
    fs.writeFileSync(path.join(root, 'knowledge', 'k_one.json'), JSON.stringify({ doc_id: 'k_one', text: 'ok' }));
    const report = diagnoseStorage(root);
    assert.equal(report.ok, true);
    assert.equal(report.checks.rootExists, true);
    assert.equal(report.checks.directory, true);
    assert.equal(report.checks.writable, true);
    assert.ok(report.scanned.files >= 1);
    assert.ok(!report.issues.some((issue) => issue.code === 'invalid-json'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('storage doctor flags invalid and empty JSON files', () => {
  const root = tempRoot();
  try {
    fs.mkdirSync(path.join(root, 'knowledge'), { recursive: true });
    fs.writeFileSync(path.join(root, 'knowledge', 'k_bad.json'), '{"doc_id":');
    fs.writeFileSync(path.join(root, 'knowledge', 'k_empty.json'), '');
    const report = diagnoseStorage(root);
    assert.equal(report.ok, false);
    assert.equal(report.summary.critical, 1);
    assert.equal(report.summary.warning, 1);
    assert.ok(report.issues.some((issue) => issue.code === 'invalid-json' && issue.severity === 'critical'));
    assert.ok(report.issues.some((issue) => issue.code === 'empty-json' && issue.severity === 'warning'));
    const text = formatStorageDiagnosis(report);
    assert.match(text, /存储自诊断/);
    assert.match(text, /invalid-json/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('storage doctor bounds the scan and reports truncation', () => {
  const root = tempRoot();
  try {
    fs.mkdirSync(path.join(root, 'knowledge'), { recursive: true });
    fs.writeFileSync(path.join(root, 'knowledge', 'a.json'), '{}');
    fs.writeFileSync(path.join(root, 'knowledge', 'b.json'), '{}');
    const report = diagnoseStorage(root, { maxFiles: 1 });
    assert.equal(report.scanned.truncated, true);
    assert.equal(report.scanned.files, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('storage doctor reports a missing root instead of throwing', () => {
  const report = diagnoseStorage(path.join(tempRoot(), 'does-not-exist'));
  assert.equal(report.ok, false);
  assert.equal(report.checks.rootExists, false);
  assert.ok(report.issues.some((issue) => issue.code === 'root-missing'));
  assert.match(formatStorageBytes(1536), /KB/);
});
