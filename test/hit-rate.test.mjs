import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  HIT_RATE_LEGACY_FILE, HIT_RATE_LIMITS, coldDocIds, hitRateFile, hitRateDetail, hitRateStats,
  readHitRate, recordTriggerAttempt, recordTriggerOutcome, resetHitRate, skipTrigger, writeHitRate,
} from '../lib/hit-rate.js';
import { cacheHitStats, configureReadCaches, fileJsonCache, hotDataCache } from '../lib/store-core.js';
import { counterfactualStats } from '../lib/counterfactual.js';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aim-hit-rate-'));
}

test('hit-rate file starts empty and survives a corrupt read', () => {
  const root = tempRoot();
  try {
    assert.deepEqual(readHitRate(root).triggers.error, {
      attempts: 0, hits: 0, injected: 0, empty: 0, suppressed: 0, lastAt: null,
    });
    fs.mkdirSync(path.dirname(hitRateFile(root)), { recursive: true });
    fs.writeFileSync(hitRateFile(root), '{not json', 'utf8');
    assert.equal(readHitRate(root).signatures && typeof readHitRate(root).signatures, 'object');
    assert.equal(hitRateStats(root).docs, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a signature that never produces a note is parked after the sample floor', () => {
  const root = tempRoot();
  try {
    const key = 'error:ENOENT config.json';
    for (let i = 0; i < HIT_RATE_LIMITS.minAttempts - 1; i += 1) {
      recordTriggerAttempt(root, { kind: 'error', key });
      recordTriggerOutcome(root, { kind: 'error', key, retrieved: 1, injected: 0, docs: ['k_miss'] });
    }
    assert.equal(skipTrigger(root, { kind: 'error', key }).skip, false, 'still probing below the floor');
    recordTriggerAttempt(root, { kind: 'error', key });
    recordTriggerOutcome(root, { kind: 'error', key, retrieved: 1, injected: 0, docs: ['k_miss'] });
    const parked = skipTrigger(root, { kind: 'error', key });
    assert.equal(parked.skip, true);
    assert.match(parked.reason, /cooldown/);
    const stats = hitRateStats(root);
    assert.equal(stats.kinds.error.attempts, HIT_RATE_LIMITS.minAttempts);
    assert.equal(stats.kinds.error.injected, 0);
    assert.equal(stats.kinds.error.suppressed, 1);
    assert.equal(stats.coldSignatures, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('delivery does not count as success: a parked signature stays parked after a probe', () => {
  const root = tempRoot();
  try {
    const key = 'error:ENOENT config.json';
    for (let i = 0; i < HIT_RATE_LIMITS.minAttempts; i += 1) {
      recordTriggerAttempt(root, { kind: 'error', key });
      recordTriggerOutcome(root, { kind: 'error', key, retrieved: 1, injected: 0, docs: ['k_miss'] });
    }
    assert.equal(skipTrigger(root, { kind: 'error', key }).skip, true);
    let probed = false;
    for (let i = 0; i < HIT_RATE_LIMITS.probeEvery; i += 1) {
      const decision = skipTrigger(root, { kind: 'error', key });
      if (!decision.skip) {
        probed = true;
        assert.match(decision.reason, /forced probe/);
        break;
      }
    }
    assert.equal(probed, true, 'a finite cooldown must not become permanent starvation');
    recordTriggerOutcome(root, {
      kind: 'error', key, retrieved: 1, injected: 1, docs: ['k_hit'], injectedDocs: ['k_hit'], probe: true,
    });
    assert.equal(skipTrigger(root, { kind: 'error', key }).skip, true,
      'delivery is not success; it must not clear the cooldown');
    assert.equal(counterfactualStats(root).signature.probes, 1);
    assert.equal(counterfactualStats(root).signature.misSuppressionRate, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a signature already parked becomes usable again after its cooldown', () => {
  const root = tempRoot();
  try {
    const key = 'cue:端口 排查';
    recordTriggerAttempt(root, { kind: 'cue', key });
    const data = readHitRate(root);
    data.signatures[key].attempts = HIT_RATE_LIMITS.minAttempts;
    data.signatures[key].suppressedUntil = Date.now() - 1000;
    writeHitRate(root, data);
    assert.equal(skipTrigger(root, { kind: 'cue', key }).skip, false);
    recordTriggerOutcome(root, { kind: 'cue', key, retrieved: 1, injected: 1, docs: ['k_hit'], injectedDocs: ['k_hit'] });
    assert.equal(hitRateStats(root).kinds.cue.deliveryRate, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cue signatures are never parked or shown as paused', () => {
  const root = tempRoot();
  try {
    const key = 'cue:上次那个端口';
    for (let i = 0; i < HIT_RATE_LIMITS.minAttempts; i += 1) {
      recordTriggerAttempt(root, { kind: 'cue', key });
      recordTriggerOutcome(root, { kind: 'cue', key, retrieved: 1, injected: 0, docs: ['k_miss'] });
    }
    assert.equal(readHitRate(root).signatures[key].suppressedUntil, 0);
    assert.equal(hitRateStats(root).coldSignatures, 0);
    assert.equal(hitRateDetail(root).signatures[0].suppressedUntil, null);
    assert.equal(skipTrigger(root, { kind: 'cue', key }).skip, false);

    // A ledger written by an older build may still contain a parked cue row.
    const legacy = readHitRate(root);
    legacy.signatures[key].suppressedUntil = Date.now() + 60_000;
    writeHitRate(root, legacy);
    assert.equal(hitRateStats(root).coldSignatures, 0);
    assert.equal(hitRateDetail(root).signatures[0].suppressedUntil, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('hit-rate aggregates multiple roots from summed counters', () => {
  const rootA = tempRoot();
  const rootB = tempRoot();
  try {
    recordTriggerAttempt(rootA, { kind: 'error', key: 'error:a' });
    recordTriggerOutcome(rootA, {
      kind: 'error', key: 'error:a', retrieved: 1, injected: 1, docs: ['k_a'], injectedDocs: ['k_a'],
    });
    recordTriggerAttempt(rootB, { kind: 'error', key: 'error:b' });
    recordTriggerAttempt(rootB, { kind: 'error', key: 'error:b' });
    recordTriggerOutcome(rootB, {
      kind: 'error', key: 'error:b', retrieved: 1, injected: 0, docs: ['k_b'],
    });

    const summary = hitRateStats([rootA, rootB]);
    assert.equal(summary.kinds.error.attempts, 3);
    assert.equal(summary.kinds.error.injected, 1);
    assert.equal(summary.kinds.error.deliveryRate, 1 / 3);
    assert.equal(summary.signatures, 2);
    assert.equal(summary.docs, 2);
    const detail = hitRateDetail([rootA, rootB]);
    assert.deepEqual(detail.signatures.map((row) => row.key).sort(), ['error:a', 'error:b']);
    assert.equal(detail.signatures.every((row) => typeof row.root === 'string'), true);
    assert.equal(detail.summary.kinds.error.attempts, 3);
  } finally {
    fs.rmSync(rootA, { recursive: true, force: true });
    fs.rmSync(rootB, { recursive: true, force: true });
  }
});

test('documents retrieved by triggers but never selected become cold', () => {
  const root = tempRoot();
  try {
    for (let i = 0; i < HIT_RATE_LIMITS.coldDocRetrievals; i += 1) {
      recordTriggerOutcome(root, {
        kind: 'write', key: 'write:client.js', retrieved: 1, injected: 0, docs: ['k_cold'],
      });
    }
    assert.ok(coldDocIds(root).has('k_cold'));
    recordTriggerOutcome(root, {
      kind: 'write', key: 'write:client.js', retrieved: 1, injected: 1, docs: ['k_warm'], injectedDocs: ['k_warm'],
    });
    assert.ok(!coldDocIds(root).has('k_warm'));
    const stats = hitRateStats(root);
    assert.equal(stats.coldDocs, 1);
    assert.equal(stats.docs, 2);
    // `retrieved` counts every appearance; `injected` only the selected one.
    const data = readHitRate(root);
    assert.equal(data.docs.k_warm.retrieved, 1);
    assert.equal(data.docs.k_warm.injected, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cache hit-rate aggregates the process-local read caches', () => {
  const key = `hit-rate-test-${Date.now()}-${Math.random()}`;
  fileJsonCache.delete(key);
  assert.equal(fileJsonCache.get(key), undefined);
  fileJsonCache.set(key, { size: 10 });
  assert.deepEqual(fileJsonCache.get(key), { size: 10 });
  const stats = cacheHitStats();
  assert.ok(stats.hits >= 1);
  assert.ok(stats.misses >= 1);
  assert.ok(stats.rate > 0 && stats.rate <= 1);
  assert.equal(typeof stats.caches['file-json'].rate, 'number');
  fileJsonCache.delete(key);
});

test('hit-rate auxiliary reads the old layer path and reset clears both', () => {
  const root = tempRoot();
  try {
    const legacy = path.join(root, HIT_RATE_LEGACY_FILE);
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, JSON.stringify({
      version: 1,
      triggers: { cue: { attempts: 2, hits: 2, injected: 1, empty: 1, suppressed: 0, lastAt: null } },
      signatures: {},
      docs: { k_old: { retrieved: 2, injected: 1, lastAt: null } },
    }), 'utf8');
    assert.equal(readHitRate(root).triggers.cue.attempts, 2);

    recordTriggerAttempt(root, { kind: 'cue', key: 'cue:旧线索' });
    assert.ok(fs.existsSync(hitRateFile(root)), 'new writes go to metrics/');
    assert.ok(fs.existsSync(legacy), 'legacy file is left for the user to inspect');

    const layer = hitRateDetail(root);
    assert.equal(layer.summary.docs, 1);
    assert.equal(layer.docs[0].docId, 'k_old');
    assert.equal(layer.signatures[0].key, 'cue:旧线索');
    assert.equal(resetHitRate(root), true);
    assert.equal(fs.existsSync(hitRateFile(root)), false);
    assert.equal(fs.existsSync(legacy), false);
    assert.equal(readHitRate(root).triggers.cue.attempts, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a knowledge edit invalidates parked signatures and cold documents', () => {
  const root = tempRoot();
  try {
    const knowledge = path.join(root, 'knowledge');
    fs.mkdirSync(knowledge, { recursive: true });
    const file = path.join(knowledge, 'doc.json');
    fs.writeFileSync(file, '{}', 'utf8');
    const key = 'error:old failure';
    for (let i = 0; i < HIT_RATE_LIMITS.minAttempts; i += 1) {
      recordTriggerAttempt(root, { kind: 'error', key });
      recordTriggerOutcome(root, { kind: 'error', key, retrieved: 0, injected: 0 });
    }
    assert.equal(skipTrigger(root, { kind: 'error', key }).skip, true);

    // Touch the knowledge file; the next lookup must probe again.
    const later = new Date(Date.now() + 2000);
    fs.utimesSync(file, later, later);
    assert.equal(skipTrigger(root, { kind: 'error', key }).skip, false, 'corpus edit reopens the floor');

    for (let i = 0; i < HIT_RATE_LIMITS.coldDocRetrievals; i += 1) {
      recordTriggerOutcome(root, { kind: 'write', key: 'write:client.js', retrieved: 1, injected: 0, docs: ['k_cold'] });
    }
    assert.ok(coldDocIds(root).has('k_cold'));
    fs.utimesSync(file, new Date(Date.now() + 4000), new Date(Date.now() + 4000));
    assert.equal(coldDocIds(root).has('k_cold'), false, 'corpus edit reopens cold documents');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('configureReadCaches applies production file and hot-data budgets', () => {
  const fileBefore = fileJsonCache.stats().maxBytes;
  const hotBefore = hotDataCache.stats().maxBytes;
  try {
    configureReadCaches({ fileBytes: 8 * 1024 * 1024, hotBytes: 16 * 1024 * 1024 });
    assert.equal(fileJsonCache.stats().maxBytes, 8 * 1024 * 1024);
    assert.equal(hotDataCache.stats().maxBytes, 16 * 1024 * 1024);
  } finally {
    configureReadCaches({ fileBytes: fileBefore, hotBytes: hotBefore });
  }
});
