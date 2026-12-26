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

test('storage doctor covers invalid roots, stale temp files, depth and scan limits', () => {
  assert.equal(diagnoseStorage('').issues[0].code, 'root-missing');
  const fileRoot = path.join(tempRoot(), 'not-a-directory');
  fs.writeFileSync(fileRoot, 'x');
  try {
    const notDir = diagnoseStorage(fileRoot);
    assert.equal(notDir.checks.directory, false);
    assert.equal(notDir.issues[0].code, 'root-not-dir');
  } finally {
    fs.rmSync(path.dirname(fileRoot), { recursive: true, force: true });
  }

  const root = tempRoot();
  try {
    fs.mkdirSync(path.join(root, 'knowledge', 'nested', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(root, 'knowledge', 'bom.json'), '\uFEFF{"doc_id":"bom"}', 'utf8');
    fs.writeFileSync(path.join(root, 'knowledge', 'bad.json'), '{"broken":', 'utf8');
    fs.writeFileSync(path.join(root, 'knowledge', 'nested', 'deep', 'leaf.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(root, 'plain.txt'), 'text', 'utf8');
    const oldTemp = path.join(root, 'knowledge', 'old.tmp');
    const freshTemp = path.join(root, 'knowledge', 'fresh.partial');
    fs.writeFileSync(oldTemp, 'old', 'utf8');
    fs.writeFileSync(freshTemp, 'fresh', 'utf8');
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(oldTemp, old, old);

    const nested = diagnoseStorage(root, { maxDepth: 1 });
    assert.ok(nested.scanned.skippedDirs >= 1);
    const issues = diagnoseStorage(root);
    assert.ok(issues.issues.some((issue) => issue.code === 'stale-temp' && issue.path.endsWith('old.tmp')));
    assert.ok(!issues.issues.some((issue) => issue.code === 'stale-temp' && issue.path.endsWith('fresh.partial')));
    assert.ok(issues.issues.some((issue) => issue.code === 'invalid-json' && issue.path.endsWith('bad.json')));
    assert.ok(!issues.issues.some((issue) => issue.code === 'invalid-json' && issue.path.endsWith('bom.json')));

    const limitedIssues = diagnoseStorage(root, { maxIssues: 1 });
    assert.equal(limitedIssues.issues.length, 1);
    assert.equal(limitedIssues.issuesTruncated, true);
    const limitedJson = diagnoseStorage(root, { maxJsonFiles: 1 });
    assert.equal(limitedJson.scanned.jsonFiles, 1);
    const largeJson = diagnoseStorage(root, { maxJsonBytes: 1 });
    assert.equal(largeJson.scanned.jsonFiles, 0);

    const lowDisk = diagnoseStorage(root, { minFreeBytes: Number.MAX_SAFE_INTEGER });
    if (lowDisk.checks.freeSpace === 'ok') {
      assert.ok(lowDisk.issues.some((issue) => issue.code === 'low-disk'));
      const lowRatio = diagnoseStorage(root, { minFreeBytes: 1, minFreeRatio: 1 });
      assert.ok(lowRatio.issues.some((issue) => issue.code === 'low-disk-ratio'));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('storage doctor formats empty, large and truncated reports', () => {
  assert.equal(formatStorageBytes(0), '0 B');
  assert.equal(formatStorageBytes(Number.NaN), '0 B');
  assert.equal(formatStorageBytes(1023), '1023 B');
  assert.equal(formatStorageBytes(10 * 1024), '10 KB');

  const healthy = {
    root: '/tmp/memory',
    healthy: true,
    checks: { rootExists: true, writable: true, freeBytes: 1536 },
    scanned: { files: 2, bytes: 1536, jsonFiles: 1, truncated: false },
    issues: [],
  };
  const healthyText = formatStorageDiagnosis(healthy);
  assert.match(healthyText, /未发现存储异常/);
  assert.match(healthyText, /可用=1\.5 KB/);

  const issues = Array.from({ length: 35 }, (_, index) => ({
    severity: index === 0 ? 'critical' : 'warning',
    code: `code-${index}`,
    path: 'knowledge/a.json',
    message: 'message',
    hint: index === 0 ? '修复提示' : '',
  }));
  const text = formatStorageDiagnosis({
    root: '',
    healthy: false,
    checks: { rootExists: false, writable: false, freeBytes: null },
    scanned: { files: 0, bytes: 0, jsonFiles: 0, truncated: true },
    issues,
    summary: { critical: 1, warning: 34 },
    issuesTruncated: true,
  });
  assert.match(text, /（无记忆根）/);
  assert.match(text, /已达上限/);
  assert.match(text, /建议：修复提示/);
  assert.match(text, /还有 5 条问题未展开/);
  assert.doesNotMatch(text, /可用=/);
});
