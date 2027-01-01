import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { MemoryStore } from '../lib/store.js';
import { hotDataCache } from '../lib/store-core.js';
import {
  PREFETCH_LIMITS,
  __resetPrefetchState,
  flushHotPrefetch,
  hotPrefetchStatus,
  prefetchHotLayer,
  prefetchLimitsFromConfig,
  prefetchScore,
  prefetchSignature,
  scheduleHotPrefetch,
} from '../lib/prefetch.js';
import { safeStem } from '../lib/util.js';
import { tempRoot } from './helpers.mjs';

/** @param {any} store @param {string} docId */
function knowledgeFile(store, docId) {
  return path.join(store.knowledgeDir, `${safeStem(docId, 'doc')}.json`);
}

/** @param {any} store @param {string} docId */
function knowledgeHotKey(store, docId) {
  return `knowledge:${knowledgeFile(store, docId)}`;
}

/** @param {any} store @param {string} docId */
function dropKnowledge(store, docId) {
  hotDataCache.delete(knowledgeHotKey(store, docId));
}

/** @param {any} store @param {string} contextId */
function contextHotKey(store, contextId) {
  return `context-record:${path.join(store.contextDir, `${contextId}.json`)}`;
}

/**
 * `remember()` loads the whole knowledge layer, which already fills the hot
 * cache. Prefetch tests start from a cold entry so the warm-up itself is
 * observable.
 *
 * @param {any} store
 * @param {Array<string | {doc_id: string}>} docs
 */
function dropAll(store, docs) {
  for (const doc of docs) dropKnowledge(store, typeof doc === 'string' ? doc : doc.doc_id);
}

test('prefetchScore prefers recent reads and caps the frequency factor', () => {
  const now = Date.now();
  const recent = prefetchScore({ at: new Date(now - 60_000).toISOString(), count: 1 }, now);
  const older = prefetchScore({ at: new Date(now - 7 * 86_400_000).toISOString(), count: 1 }, now);
  const repeated = prefetchScore({ at: new Date(now - 60_000).toISOString(), count: 100 }, now);
  assert.ok(recent > older, 'a recent read must outrank a week-old one');
  assert.ok(repeated > recent, 'a repeated read must outrank a single read');
  assert.ok(repeated <= recent * 3 + 1e-9, 'frequency factor stops at 3');
  assert.equal(prefetchScore({ at: 'not-a-date', count: 1 }, now), 0);
  assert.equal(prefetchScore(undefined, now), 0);
});

test('prefetch limits follow config and switch the schedule off', () => {
  assert.equal(prefetchLimitsFromConfig({}).enabled, true);
  assert.equal(prefetchLimitsFromConfig({ prefetchEnabled: false }).enabled, false);
  assert.equal(prefetchLimitsFromConfig({ prefetchMaxBytes: 0 }).enabled, false);
  assert.equal(prefetchLimitsFromConfig({ prefetchMaxDocs: 0, prefetchMaxContexts: 0 }).enabled, false);
  const limits = prefetchLimitsFromConfig({ prefetchMaxDocs: 3, prefetchMaxContexts: 0, prefetchMaxBytes: 1024 });
  assert.deepEqual([limits.maxDocs, limits.maxContexts, limits.maxBytes], [3, 0, 1024]);
  assert.equal(limits.maxEntryBytes, PREFETCH_LIMITS.maxEntryBytes);
});

test('prefetch warms exactly the knowledge docs this conversation used', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    const used = store.remember({ text: '部署在 8080 端口', category: 'project_facts' }, { confirm: true });
    const unused = store.remember({ text: '许可证不要改', category: 'rules' }, { confirm: true });
    await store.recordKnowledgeUsage([used.doc_id]);
    dropAll(store, [used, unused]);

    const hitsBefore = hotDataCache.stats().hits;
    const summary = prefetchHotLayer(store, { maxBytes: 4 * 1024 * 1024 });
    assert.equal(summary.ok, true);
    assert.equal(summary.docs, 1);
    assert.equal(summary.contexts, 0);
    assert.equal(summary.bytes > 0, true);
    assert.equal(hotDataCache.stats().hits, hitsBefore, 'a warm-up probe must not count as a read hit');

    const warm = hotDataCache.peek(knowledgeHotKey(store, used.doc_id));
    assert.equal(warm?.doc?.text, '部署在 8080 端口');
    assert.equal(hotDataCache.peek(knowledgeHotKey(store, unused.doc_id)), undefined);

    // The read path now sees a valid entry: documents() only has to stat it.
    // Force the cold-scan path because the prefetch cache is only consulted
    // there; a valid index snapshot already has the parsed documents.
    fs.rmSync(store.knowledgeIndexFile(), { force: true });
    store._documentsCache = null;
    const hitsAfterPrefetch = hotDataCache.stats().hits;
    const docs = store.documents();
    assert.deepEqual(docs.map((doc) => doc.doc_id).sort(), [used.doc_id, unused.doc_id].sort());
    assert.ok(hotDataCache.stats().hits > hitsAfterPrefetch, 'the warmed doc must be a cache hit');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('prefetch respects the per-run byte budget', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    const doc = store.remember({ text: '数据库是 PostgreSQL 16', category: 'project_facts' }, { confirm: true });
    await store.recordKnowledgeUsage([doc.doc_id]);
    dropAll(store, [doc]);

    const summary = prefetchHotLayer(store, { maxBytes: 1 });
    assert.equal(summary.ok, true);
    assert.equal(summary.docs, 0);
    assert.equal(summary.bytes, 0);
    assert.equal(hotDataCache.peek(knowledgeHotKey(store, doc.doc_id)), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('prefetch honors maxDocs and ranks by behavior, not directory order', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    const once = store.remember({ text: '一次读过的旧配置', category: 'project_facts' }, { confirm: true });
    const often = store.remember({ text: '经常读的部署步骤', category: 'project_facts' }, { confirm: true });
    const oldIso = new Date(Date.now() - 60_000).toISOString();
    await store.recordKnowledgeUsage([once.doc_id], { at: oldIso });
    await store.recordKnowledgeUsage([often.doc_id], { at: new Date().toISOString() });
    await store.recordKnowledgeUsage([often.doc_id], { at: new Date().toISOString() });
    dropAll(store, [once, often]);

    const summary = prefetchHotLayer(store, { maxDocs: 1, maxContexts: 0 });
    assert.equal(summary.ok, true);
    assert.equal(summary.docs, 1);
    assert.equal(hotDataCache.peek(knowledgeHotKey(store, often.doc_id))?.doc?.text, '经常读的部署步骤');
    assert.equal(hotDataCache.peek(knowledgeHotKey(store, once.doc_id)), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('prefetch skips stale usage ids instead of failing the run', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    const doc = store.remember({ text: '保留的规则', category: 'rules' }, { confirm: true });
    await store.recordKnowledgeUsage([doc.doc_id]);
    dropAll(store, [doc]);

    const usage = JSON.parse(fs.readFileSync(store.knowledgeUsageFile, 'utf8'));
    usage.docs.k_ghost = { at: new Date().toISOString(), count: 5 };
    fs.writeFileSync(store.knowledgeUsageFile, JSON.stringify(usage));

    const summary = prefetchHotLayer(store);
    assert.equal(summary.ok, true);
    assert.equal(summary.docs, 1);
    assert.equal(summary.skipped >= 1, true);
    assert.equal(hotDataCache.peek(knowledgeHotKey(store, doc.doc_id))?.doc?.text, '保留的规则');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('prefetch warms only the newest context archives', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    const first = store.saveContext({
      label: 'auto-5rounds',
      sessionId: 's_pf',
      turnFrom: 1,
      turnTo: 4,
      turns: [{ turn: 1, user: '旧话题', assistant: '好的' }],
      text: '[第 1-4 轮] 旧话题',
      chars: 12,
    });
    const second = store.saveContext({
      label: 'auto-5rounds',
      sessionId: 's_pf',
      turnFrom: 5,
      turnTo: 9,
      turns: [{ turn: 5, user: '新话题', assistant: '继续' }],
      text: '[第 5-9 轮] 新话题',
      chars: 12,
    });
    assert.equal(hotDataCache.peek(contextHotKey(store, second.context_id)), undefined);

    const summary = prefetchHotLayer(store, { maxDocs: 0, maxContexts: 1 });
    assert.equal(summary.ok, true);
    assert.equal(summary.contexts, 1);
    const warmed = hotDataCache.peek(contextHotKey(store, second.context_id));
    assert.equal(warmed?.record?.context_id, second.context_id);
    assert.equal(hotDataCache.peek(contextHotKey(store, first.context_id)), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('prefetch signature changes only when behavior inputs change', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    assert.equal(prefetchSignature(store), '-|-');
    const doc = store.remember({ text: '签名基线', category: 'project_facts' }, { confirm: true });
    await store.recordKnowledgeUsage([doc.doc_id]);
    const afterUsage = prefetchSignature(store);
    assert.notEqual(afterUsage, '-|-');

    store.saveContext({
      label: 'manual',
      sessionId: 's_sig',
      turnFrom: 1,
      turnTo: 2,
      turns: [{ turn: 1, user: 'x', assistant: 'y' }],
      text: 'x y',
      chars: 3,
    });
    assert.notEqual(prefetchSignature(store), afterUsage, 'a new archive must change the fingerprint');

    const stable = prefetchSignature(store);
    prefetchHotLayer(store);
    assert.equal(prefetchSignature(store), stable, 'warming is a read, not a behavior change');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scheduled prefetch runs once, then waits for new behavior', async () => {
  __resetPrefetchState();
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    const doc = store.remember({ text: '定时预取的文档', category: 'project_facts' }, { confirm: true });
    await store.recordKnowledgeUsage([doc.doc_id]);
    dropAll(store, [doc]);

    const config = { prefetchEnabled: true };
    assert.equal(scheduleHotPrefetch(store, config, { delayMs: 0 }), true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const first = hotPrefetchStatus();
    assert.equal(first.pending.length, 0);
    assert.equal(first.runs.length, 1);
    assert.equal(first.runs[0].docs, 1);
    assert.equal(hotDataCache.peek(knowledgeHotKey(store, doc.doc_id))?.doc?.text, '定时预取的文档');

    dropAll(store, [doc]);
    assert.equal(scheduleHotPrefetch(store, config, { delayMs: 0 }), true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const second = hotPrefetchStatus();
    assert.equal(second.runs.length, 1, 'an unchanged fingerprint inside the refresh window is skipped');
    assert.equal(second.runs[0].at, first.runs[0].at);
    assert.equal(hotDataCache.peek(knowledgeHotKey(store, doc.doc_id)), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scheduled prefetch refuses disabled config and honors shouldRun', async () => {
  __resetPrefetchState();
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    assert.equal(scheduleHotPrefetch(store, { prefetchEnabled: false }, { delayMs: 0 }), false);
    assert.equal(scheduleHotPrefetch(store, { prefetchEnabled: true }, { delayMs: 0, shouldRun: () => false }), true);
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(hotPrefetchStatus().runs.length, 0);
    assert.equal(hotPrefetchStatus().pending.length, 0);
    assert.equal(flushHotPrefetch(root), null, 'nothing pending to flush');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('flushHotPrefetch runs a pending warm-up immediately', async () => {
  __resetPrefetchState();
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    const doc = store.remember({ text: '马上要用的文档', category: 'project_facts' }, { confirm: true });
    await store.recordKnowledgeUsage([doc.doc_id]);
    dropAll(store, [doc]);

    assert.equal(scheduleHotPrefetch(store, { prefetchEnabled: true }, { delayMs: 60_000 }), true);
    const summary = flushHotPrefetch(root);
    assert.equal(summary?.ok, true);
    assert.equal(summary?.docs, 1);
    assert.equal(hotPrefetchStatus().pending.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
