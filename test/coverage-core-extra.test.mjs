import './test-home.mjs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';

import { taggedText } from '../lib/egress.js';
import {
  createExternalApiServer,
  installExternalApi,
  validateExternalBindHost,
  bindHostKind,
  EXTERNAL_API_MAX_BODY,
  EXTERNAL_API_IDEMPOTENCY_LIMITS,
} from '../lib/external-api.js';
import {
  compileParameterSchema,
  toRegistrableTool,
  workspaceOf,
  rootFor,
  sessionOf,
  sessionMetaFrom,
  trackToolScopes,
  closeToolScopes,
  conversationLabel,
  scopeVisibleTo,
  formatLayers,
  formatStatus,
  formatSnapshotList,
  foldDuplicateHits,
  normalizedAcrossStores,
  __normalizedAcrossStores,
  rankChannelWithPriors,
  matchesKnowledgeScope,
  queryVariantHits,
  queryVariantHitsAsync,
  localRrfRows,
  localRrfRowsAsync,
  sessionQueryExpansion,
  llmQueryRewrites,
  parseRewriteList,
  rerankLocalCandidates,
  gatherPromoteSource,
  pendingReviewCount,
  pendingReviewLine,
  formatConflict,
  formatPromotion,
  formatDecision,
  normalizeChatSources,
  buildChatSourcePrompt,
  formatChatTrace,
  withMemoryLedger,
  externalOpEndpointFrom,
  externalEndpointOf,
} from '../lib/tool-core.js';
import {
  validateMemorySnapshot,
  importMemorySnapshot,
  importSnapshotToStore,
  importSnapshotFile,
  rollbackImportBackup,
} from '../lib/memory-import.js';
import { discoverRelationsForStore, __relationDiscoveryTest } from '../lib/relation-discovery.js';
import { MemoryScopes, sessionKey } from '../lib/scopes.js';
import { MemoryStore } from '../lib/store.js';
import { normalizeConfig } from '../lib/config.js';
import { normalizeExternal } from '../lib/external.js';
import { CATEGORIES } from '../lib/util.js';
import { tempRoot } from './helpers.mjs';
import { boundCrossSourceEntries } from '../lib/retrieval-orchestrator.js';

after(() => {
  if (process.env.DSH_HOME) fs.rmSync(process.env.DSH_HOME, { recursive: true, force: true });
});

// ---- tool-core pure helpers ------------------------------------------------

function emptyStatus() {
  return {
    staging: { files: 0, entries: 0 },
    archive: {},
    snapshots: { count: 0, latest: '' },
    knowledge: { documents: 0, categories: {}, pending: 0 },
    decisions: { total: 0, byOutcome: {} },
    recent: [],
  };
}

test('formatLayers renders every optional summary branch and the empty variant', () => {
  const empty = formatLayers(emptyStatus()).join('\n');
  assert.match(empty, /归档层：空/);
  assert.match(empty, /快照层：空/);
  assert.match(empty, /知识库：空/);
  assert.match(empty, /常规 0，风险审查 0/);
  assert.doesNotMatch(empty, /知识来源|知识关联|待确认知识|知识冲突|最近过程记录/);

  const full = formatLayers({
    staging: { files: 2, entries: 3 },
    archive: { ui_facts: 2, errors_fixes: 1 },
    snapshots: { count: 2, latest: '2026-01-01' },
    knowledge: {
      documents: 3,
      categories: { project_facts: 2, workflow_rules: 1 },
      sources: { user: 2, model: 1 },
      relations: { concepts: 2, relations: 3, unverified: 1 },
      pending: 4,
      pendingUpdates: 2,
      conflicts: { open: 2, items: [{ text: '旧条目还在说另一种行为' }] },
    },
    decisions: { total: 4, byOutcome: { observed: 1, approved: 2, rejected: 1 } },
    recent: [{ kind: 'action', content: '写入了一件事', timestamp: '2026-01-02T00:00:00.000Z' }],
  }).join('\n');
  assert.match(full, /归档层：ui_facts=2，errors_fixes=1/);
  assert.match(full, /快照层：2 个（最新 2026-01-01）/);
  assert.match(full, /知识库：3 篇（project_facts=2，workflow_rules=1）/);
  assert.match(full, /知识来源：user=2，model=1/);
  assert.match(full, /知识关联：2 个概念，3 条关系（1 条待确认）/);
  assert.match(full, /待提炼：约 4 条/);
  assert.match(full, /待确认知识：2 条/);
  assert.match(full, /知识冲突：2 条未确认/);
  assert.match(full, /最近：旧条目还在说另一种行为/);
  assert.match(full, /常规 1，风险审查 3｜approved=2，rejected=1/);
  assert.match(full, /最近过程记录：/);
  assert.match(full, /\[action\] 写入了一件事/);

  const conflictWithoutItem = formatLayers({
    ...emptyStatus(),
    knowledge: { documents: 0, categories: {}, pending: 0, conflicts: { open: 1, items: [] } },
  }).join('\n');
  assert.match(conflictWithoutItem, /知识冲突：1 条未确认/);
  assert.doesNotMatch(conflictWithoutItem, /最近：/);
});

test('formatStatus includes other conversations, hidden count and shared counts', () => {
  const minimal = formatStatus(emptyStatus(), { root: '/tmp/memory', label: '本对话' });
  assert.match(minimal, /^记忆根目录：\/tmp\/memory\n当前范围：本对话/m);
  assert.doesNotMatch(minimal, /其他对话|未对外开放|共享层：/);

  const full = formatStatus(emptyStatus(), {
    root: '/tmp/memory',
    label: '本对话',
    otherRows: [
      { key: 's_aaaaaaaaaaaaaaaa', name: '另一个对话', counts: { staging: 1, archive: 2, knowledge: 3, contexts: 4 }, updatedAt: '2026-01-01' },
      { key: 's_bbbbbbbbbbbbbbbb', sessionId: 'abcdef0123456789', updatedAt: '' },
    ],
    closedCount: 3,
    sharedCounts: { staging: 1, archive: 2, snapshots: 3, knowledge: 4, decisions: 5, contexts: 6 },
  });
  assert.match(full, /其他对话：2 个/);
  assert.match(full, /另一个对话：过程记录 1，归档 2，知识库 3，上下文 4，最近 2026-01-01/);
  assert.match(full, /过程记录 0，归档 0，知识库 0，上下文 0，最近 未知/);
  assert.match(full, /另有 3 个对话未对外开放/);
  assert.match(full, /共享层：过程记录 1，归档 2，快照 3，知识库 4，决策 5，上下文 6/);
});

test('formatSnapshotList formats both empty and populated lists as tagged memory', () => {
  assert.equal(formatSnapshotList([]), '暂无快照。');
  const tagged = formatSnapshotList([
    { snapshot_id: 'snap_1', state_size: 120, timestamp: '2026-01-01T00:00:00.000Z' },
    { snapshot_id: 'snap_2', state_size: 240, timestamp: '2026-01-02T00:00:00.000Z' },
  ]);
  assert.equal(tagged.memoryData, true);
  assert.match(taggedText(tagged), /共 2 个快照/);
  assert.match(taggedText(tagged), /snap_1（state≈120 字符/);
});

test('foldDuplicateHits folds cross-source duplicates and keeps same-source twins', () => {
  const rows = [
    { doc_id: 'd1', text: '部署前必须运行完整测试套件并检查迁移脚本', score: 0.9, origin_key: 'k1', origin_label: '对话A' },
    { doc_id: 'd2', text: '部署前必须运行完整测试套件并检查迁移脚本', score: 0.8, origin_key: 'k2', origin_label: '对话B' },
    { doc_id: 'd3', text: '部署前必须运行完整测试套件并检查迁移脚本', score: 0.7, origin_key: 'k1', origin_label: '对话A' },
    { doc_id: 'd2', text: '部署前必须运行完整测试套件并检查迁移脚本', score: 0.6, origin_key: 'k2', origin_label: '对话B' },
  ];
  const result = foldDuplicateHits(rows, 10);
  assert.equal(result.folded, 2);
  assert.equal(result.hits.length, 2, 'same-origin twins stay, cross-source copies fold');
  assert.deepEqual(result.hits.map((row) => row.doc_id), ['d1', 'd3']);
  assert.equal(result.hits[0].see_also.length, 1, 'the same origin note is recorded once');
  assert.deepEqual(result.hits[0].see_also[0], { label: '对话B', key: 'k2', doc_id: 'd2', score: 0.8 });
  assert.equal('tokens' in result.hits[0], false, 'token sets are stripped from the output');
  assert.equal(foldDuplicateHits(rows, 1).hits.length, 1);
});

test('normalizedAcrossStores handles empty, zero, single-source and multi-source scales', () => {
  assert.deepEqual(normalizedAcrossStores([]), []);
  assert.deepEqual(normalizedAcrossStores([{ raw: 0, sourceKey: 'a' }, { raw: 0, sourceKey: 'b' }]), [0, 0]);
  assert.deepEqual(normalizedAcrossStores([{ raw: 2, sourceKey: 'a' }, { raw: 4, sourceKey: 'a' }]), [0.5, 1]);
  assert.deepEqual(__normalizedAcrossStores([{ raw: 3, sourceKey: 'a' }]), [1]);

  const scores = normalizedAcrossStores([
    { raw: 10, sourceKey: 'a' },
    { raw: 5, sourceKey: 'a' },
    { raw: 2, sourceKey: 'b' },
    { raw: 1, sourceKey: 'b' },
  ]);
  assert.equal(scores.length, 4);
  for (const score of scores) assert.ok(Number.isFinite(score) && score > 0 && score <= 1);
  assert.ok(scores[0] > scores[1], 'rank 1 beats rank 2 in one store');
  assert.ok(scores[2] > scores[3]);
  assert.ok(Math.abs(scores[0] - scores[2]) < 1e-12, 'each store rank-1 has the same scale-free score');

  const zeroWithin = normalizedAcrossStores([{ raw: 0, sourceKey: 'a' }, { raw: 3, sourceKey: 'b' }]);
  assert.ok(zeroWithin.every((score) => Number.isFinite(score)));
});

test('cross-source candidate budget bounds the merge while keeping per-source leaders', () => {
  const entries = [];
  for (let source = 0; source < 20; source += 1) {
    for (let index = 0; index < 10; index += 1) {
      entries.push({ sourceKey: String(source), raw: 100 - index - source, id: `${source}:${index}` });
    }
  }
  const kept = boundCrossSourceEntries(entries, 25);
  assert.equal(kept.length, 25);
  assert.ok(kept.some((entry) => entry.id === '0:0'));
  assert.ok(kept.some((entry) => entry.id === '19:0'), 'each source keeps its own leader');
  for (let index = 1; index < kept.length; index += 1) {
    assert.ok(entries.indexOf(kept[index - 1]) < entries.indexOf(kept[index]),
      'budgeted entries keep their original input order');
  }
  assert.equal(boundCrossSourceEntries(entries, 500).length, entries.length);
  assert.equal(boundCrossSourceEntries([{ sourceKey: 'a', raw: 1 }], 1).length, 1);
});

test('localRrfRows bounds candidates when many conversations match', () => {
  const sources = Array.from({ length: 30 }, (_value, source) => ({
    scope: 'session',
    key: `k${source}`,
    label: `L${source}`,
    store: {
      search: () => Array.from({ length: 10 }, (_hit, index) => ({
        doc_id: `d${source}_${index}`,
        text: `deployment ${source} ${index}`,
        score: 10 - index,
        bm25_score: 10 - index,
        tags: [],
        origin_key: `k${source}`,
        origin_scope: 'session',
      })),
    },
  }));
  const rows = localRrfRows(sources, 'deployment');
  assert.ok(rows.length > 0);
  assert.ok(rows.length <= 120, 'cross-conversation candidates are budgeted');
});

test('rankChannelWithPriors applies ownership, usage, confidence and unverified priors', () => {
  assert.deepEqual(rankChannelWithPriors(null, {}), []);
  const owner = { key: 'k1', scope: 'session' };
  const rows = [
    { doc_id: 'a', local_score: 10, confidence: 2, provenance: 'model', verified: true, origin_key: 'k1', origin_scope: 'session' },
    { doc_id: 'b', score: 5, confidence: -1, provenance: 'model', origin_key: 'k2' },
    { doc_id: 'c' },
  ];
  const ranked = rankChannelWithPriors(rows, { a: 2, b: 1 }, owner, { unverifiedPenalty: 2 });
  assert.equal(ranked.length, 3);
  const byId = Object.fromEntries(ranked.map((row) => [row.doc_id, row]));
  assert.equal(byId.a.usage_weight, 2, 'owned row takes its usage weight');
  assert.equal(byId.a.confidence, 1);
  assert.equal(byId.a.unverified, false);
  assert.equal(byId.b.usage_weight, 0, 'foreign row is not boosted by the caller usage log');
  assert.equal(byId.b.unverified, true);
  assert.equal(byId.b.confidence, 0);
  assert.equal(byId.b.provenance, 'model');
  assert.equal(byId.c.provenance, 'authored');
  assert.equal(byId.c.confidence, 0.8);
  assert.equal(byId.c.channel_quality, 0.85 + 0.15 * 0.8);
  assert.ok(byId.a.channel_score > byId.b.channel_score);
  assert.ok(byId.b.channel_score > 0);

  const clamped = rankChannelWithPriors(rows, { a: 1 }, null, { unverifiedPenalty: -5 });
  const unverified = clamped.find((row) => row.doc_id === 'b');
  assert.equal(unverified.unverified, true);
  assert.equal(unverified.channel_quality, 0.85 * 0 + 0.0, 'negative penalties clamp to zero');
  const defaulted = rankChannelWithPriors(rows, {}, owner, { unverifiedPenalty: Number.NaN });
  assert.equal(defaulted.find((row) => row.doc_id === 'b').unverified, true);
});

test('matchesKnowledgeScope and conversation labels cover mismatches and fallbacks', () => {
  assert.equal(matchesKnowledgeScope({ source: 'user', tags: ['x', 'y'] }, {}), true);
  assert.equal(matchesKnowledgeScope({ source: 'user' }, { source: ' model ' }), false);
  assert.equal(matchesKnowledgeScope({ source: 'user' }, { source: 'user' }), true);
  assert.equal(matchesKnowledgeScope({ tags: ['x', 'y'] }, { tag: ' y ' }), true);
  assert.equal(matchesKnowledgeScope({ tags: ['x'] }, { tag: 'y' }), false);
  assert.equal(matchesKnowledgeScope({ tags: 'x' }, { tag: 'x' }), false);
  assert.equal(matchesKnowledgeScope(null, { tag: 'x' }), false);

  assert.equal(conversationLabel({ scope: 'shared' }), '共享');
  assert.equal(conversationLabel({ scope: 'session' }), '本对话');
  assert.equal(conversationLabel({ key: 's_abcdefghijklmnop', name: ' 命名对话 ' }, 's_abcdefghijklmnop'), '本对话 命名对话');
  assert.equal(conversationLabel({ key: 's_other', name: '' }, 's_abcdefghijklmnop'), '对话 _other');
  assert.equal(conversationLabel({ key: 's_abcdefghijklmnop', sessionId: '1234567890abcdef' }, 's_abcdefghijklmnop'), '本对话 12345678…');
  assert.equal(conversationLabel({ key: 's_abcdefghijklmnop' }, ''), '对话 klmnop');
  assert.equal(conversationLabel({ key: 'abcdef' }, ''), '对话 abcdef');

  assert.equal(scopeVisibleTo(null, 'k', 's'), false);
  assert.equal(scopeVisibleTo({ key: 'k' }, 'k', ''), true);
  assert.equal(scopeVisibleTo({ key: 'x', public: true }, 'k', ''), true);
  assert.equal(scopeVisibleTo({ key: 'x' }, 'k', ''), false);
  assert.equal(scopeVisibleTo({ key: 'x', viewers: ['k'] }, 'k', ''), true);
  assert.equal(scopeVisibleTo({ key: 'x', viewers: ['sid'] }, 'k', 'sid'), true);
  assert.equal(scopeVisibleTo({ key: 'x', viewers: ['sid'] }, 'k', ''), false);
});

test('schema compilation and tool registration handle invalid and short-circuit paths', async () => {
  assert.deepEqual(compileParameterSchema(null), { type: 'object', properties: {} });
  assert.deepEqual(compileParameterSchema({ a: null, b: 'skip', c: { type: 'string', required: true } }), {
    type: 'object',
    properties: { c: { type: 'string' } },
    required: ['c'],
  });
  const defaultOutput = { schema: { type: 'number' } };
  const registered = toRegistrableTool({
    name: 'demo',
    parameters: { value: { type: 'string', required: true } },
    execute: async (args) => `ok:${args.value}`,
    output: defaultOutput,
  });
  assert.equal(registered.output, defaultOutput);
  assert.equal(await registered.execute({ value: 'one' }, null), 'ok:one');
  const invalid = await registered.execute({}, null);
  assert.equal(typeof invalid, 'string');
  assert.match(invalid, /demo 参数/);
  const noOutput = toRegistrableTool({ name: 'minimal', parameters: {}, execute: async () => 'x' });
  assert.equal(noOutput.output.render({}, 42)[0].text, '42');

  const calls = [];
  const wrapper = withMemoryLedger({
    name: 'aim_demo',
    execute: async (args) => ({ text: `value:${args?.value ?? ''}` }),
  });
  const result = await wrapper.execute({ value: 'v' }, null);
  assert.ok(result);
  const passthrough = { name: 'no_execute' };
  assert.equal(withMemoryLedger(passthrough), passthrough);
  const exempt = withMemoryLedger({ name: 'aim_context', execute: async () => ({ text: 'x' }) });
  assert.ok(await exempt.execute({ action: 'restore' }, null));
  assert.deepEqual(calls, []);
});

test('workspace, root, session metadata and scope-ledger helpers cover fallbacks', () => {
  const exec = { agent: { session: { id: 12, header: { cwd: '/tmp/project', parentSession: 'p1', agentPreset: 'dev', origin: 'cli' } } } };
  assert.equal(sessionOf(exec), '12');
  assert.equal(sessionOf(null), '');
  assert.equal(workspaceOf(exec, null), '/tmp/project');
  assert.equal(workspaceOf({}, { get: () => { throw new Error('no'); } }, null), process.cwd());
  assert.equal(workspaceOf({}, null), process.cwd());
  const workingDirectory = { get: () => '/tmp/current' };
  assert.equal(workspaceOf(exec, workingDirectory), '/tmp/current');
  assert.equal(workspaceOf(exec, { get: () => '' }), '/tmp/project');

  assert.equal(rootFor({ root: '/abs/root' }, exec), '/abs/root');
  assert.equal(rootFor({ root: 'relative/root' }, exec), path.join('/tmp/project', 'relative/root'));
  assert.equal(rootFor({ directoryName: '.ai-for-memory' }, exec), path.join('/tmp/project', '.ai-for-memory'));
  assert.throws(() => rootFor({ directoryName: '../outside' }, exec), /directoryName/);

  assert.deepEqual(sessionMetaFrom(exec, '/w'), {
    workspace: '/w', parent_session_id: 'p1', agent_preset: 'dev', origin: 'cli',
  });
  assert.deepEqual(sessionMetaFrom({}, '/w'), { workspace: '/w' });

  const tracked = { id: 'x' };
  let closed = 0;
  const scopes = { close: () => { closed += 1; } };
  trackToolScopes(null, scopes);
  trackToolScopes(tracked, scopes);
  trackToolScopes(tracked, { close: () => { throw new Error('ignore'); } });
  closeToolScopes(tracked);
  assert.equal(closed, 1);
  closeToolScopes(tracked);
  closeToolScopes(null);
  trackToolScopes(tracked, scopes);
  closeToolScopes(tracked);
  assert.equal(closed, 2);
});

test('queryVariantHits sync and async filter scope, add expansions and short-circuit', async () => {
  const calls = [];
  const store = {
    search(query, _options) {
      calls.push(query);
      if (query === 'alpha') {
        return [
          { doc_id: 'a', score: 5, text: 'alpha', origin_key: 'k', source: 'user', tags: ['t'] },
          { doc_id: 'hidden', score: 9, origin_key: 'k', source: 'other', tags: ['t'] },
        ];
      }
      if (query === 'beta') {
        return [
          { doc_id: 'a', score: 5, origin_key: 'k', source: 'user', tags: ['t'] },
          { doc_id: 'b', score: 2, origin_key: 'k', source: 'user', tags: ['t'] },
          { doc_id: 'hidden2', score: 7, origin_key: 'k', source: 'other', tags: ['t'] },
        ];
      }
      return [];
    },
  };
  const options = { expansion: ' beta ', source: 'user', tag: 't', topK: 5 };
  const combined = queryVariantHits(store, 'alpha', options);
  assert.deepEqual(combined.map((hit) => hit.doc_id), ['a', 'b']);
  assert.equal(combined[1].expanded, true);
  assert.equal(combined[1].score, 1);
  assert.equal(calls.includes('beta'), true);

  calls.length = 0;
  const short = queryVariantHits(store, 'alpha', { ...options, topK: 1 });
  assert.deepEqual(short.map((hit) => hit.doc_id), ['a']);
  assert.deepEqual(calls, ['alpha'], 'a filled window skips the variant searches');

  calls.length = 0;
  assert.deepEqual(queryVariantHits(store, 'alpha', { source: 'user', tag: 't' }).map((hit) => hit.doc_id), ['a']);
  assert.deepEqual(calls, ['alpha'], 'no expansion and a single variant return the base rows');
  calls.length = 0;
  assert.deepEqual(queryVariantHits(store, 'alpha', { expansion: 'alpha', source: 'user', tag: 't' }).map((hit) => hit.doc_id), ['a']);
  assert.equal(queryVariantHits(store, '', {}).length, 0);

  const asyncCalls = [];
  const asyncStore = {
    async searchAsync(query) {
      asyncCalls.push(query);
      return query === 'alpha'
        ? [{ doc_id: 'a', score: 4, text: 'alpha', origin_key: 'k', source: 'user', tags: ['t'] }]
        : [{ doc_id: 'b', score: 2, origin_key: 'k', source: 'user', tags: ['t'] }];
    },
    search() { throw new Error('sync search must not run when searchAsync exists'); },
  };
  const asyncResult = await queryVariantHitsAsync(asyncStore, 'alpha', { expansion: 'beta', source: 'user', tag: 't' });
  assert.deepEqual(asyncResult.map((hit) => hit.doc_id), ['a', 'b']);
  assert.deepEqual(asyncCalls, ['alpha', 'beta']);
  const asyncTop = await queryVariantHitsAsync(asyncStore, 'alpha', { expansion: 'beta', topK: 1, source: 'user', tag: 't' });
  assert.deepEqual(asyncTop.map((hit) => hit.doc_id), ['a']);

  const syncOnly = {
    search(query) {
      if (query === 'alpha') return [{ doc_id: 'a', score: 1 }];
      if (query === 'beta') return [{ doc_id: 'z', score: 1 }];
      return [];
    },
  };
  const syncFallback = await queryVariantHitsAsync(syncOnly, 'alpha', { expansion: 'beta' });
  assert.deepEqual(syncFallback.map((hit) => hit.doc_id), ['a', 'z']);
  assert.deepEqual(await queryVariantHitsAsync(syncOnly, '', {}), []);
});

test('queryVariantHitsAsync starts same-source variants concurrently', async () => {
  const started = [];
  let release;
  let allStartedResolve;
  let released = false;
  let startedBeforeRelease = false;
  const gate = new Promise((resolve) => { release = resolve; });
  const allStarted = new Promise((resolve) => { allStartedResolve = resolve; });
  const store = {
    async searchAsync(query) {
      started.push(query);
      if (query === '端口呢') {
        return [{ doc_id: 'base', score: 1, text: '端口呢', origin_key: 'k', source: 'user', tags: ['t'] }];
      }
      if (started.length === 3) {
        startedBeforeRelease = !released;
        allStartedResolve();
      }
      await gate;
      return [
        { doc_id: query, score: 2, text: query, origin_key: 'k', source: 'user', tags: ['t'] },
      ];
    },
    search() { throw new Error('sync search must not run when searchAsync exists'); },
  };
  const timer = setTimeout(() => {
    released = true;
    release();
    allStartedResolve();
  }, 500);
  try {
    const pending = queryVariantHitsAsync(store, '端口呢', { source: 'user', tag: 't', topK: 5 });
    await allStarted;
    assert.equal(startedBeforeRelease, true, 'every variant starts before the first one finishes');
    assert.deepEqual(started, ['端口呢', '端口', 'port呢']);
    released = true;
    release();
    const rows = await pending;
    assert.equal(rows.some((hit) => hit.doc_id === 'base'), true);
  } finally {
    clearTimeout(timer);
    released = true;
    release();
  }
});

test('localRrfRows fuses recency, expands variants and keeps source labels', () => {
  const calls = [];
  const store = {
    search(query) {
      calls.push(query);
      if (query === 'alpha') {
        return [
          { doc_id: 'a', bm25_score: 10, recency_rank: 2, source: 'user', tags: ['t'], score: 10 },
          { doc_id: 'b', recency_rank: 1, source: 'user', tags: ['t'], score: 5 },
          { doc_id: 'c', bm25_score: 1, source: 'other', tags: ['t'], score: 1 },
        ];
      }
      return [
        { doc_id: 'b', bm25_score: 5, recency_rank: 1, source: 'user', tags: ['t'], score: 5 },
        { doc_id: 'd', source: 'user', tags: ['t'], score: 3 },
      ];
    },
  };
  const sources = [{ store, label: '本对话', key: 'k1', scope: 'session' }];
  const rows = localRrfRows(sources, 'alpha', {
    expansion: 'beta', category: 'project_facts', tag: 't', source: 'user', recencyWeight: 0.5,
  });
  assert.deepEqual(rows.map((row) => row.doc_id).sort(), ['a', 'b', 'd']);
  const byId = Object.fromEntries(rows.map((row) => [row.doc_id, row]));
  assert.equal(byId.a.origin_label, '本对话');
  assert.equal(byId.a.origin_key, 'k1');
  assert.equal(byId.a.origin_scope, 'session');
  assert.equal(byId.d.expanded, true);
  assert.ok(calls.includes('beta'));
  assert.equal(byId.c, undefined);

  const noRecency = localRrfRows(sources, 'alpha', { source: 'user', tag: 't', recencyWeight: Number.NaN });
  assert.equal(noRecency.every((row) => Number.isFinite(row.local_score)), true);
  assert.deepEqual(localRrfRows([], 'alpha', {}), []);
});

test('localRrfRowsAsync overlaps sources and variants while keeping sync ordering', async () => {
  let active = 0;
  let maxActive = 0;
  const calls = [];
  const rowsFor = (q) => {
    if (q === 'alpha') {
      return [
        { doc_id: 'a', bm25_score: 10, recency_rank: 2, source: 'user', tags: ['t'], score: 10 },
        { doc_id: 'x', source: 'user', tags: ['t'], score: 5 },
      ];
    }
    return [
      { doc_id: 'd', source: 'user', tags: ['t'], score: 3 },
      { doc_id: 'y', bm25_score: 8, recency_rank: 1, source: 'user', tags: ['t'], score: 8 },
    ];
  };
  const search = (q) => {
    calls.push(q);
    return rowsFor(q);
  };
  const searchAsync = async (q) => {
    calls.push(q);
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 15));
    active -= 1;
    return rowsFor(q);
  };
  const sources = [
    { store: { search, searchAsync }, label: 's1', key: 'k1', scope: 'session' },
    { store: { search, searchAsync }, label: 's2', key: 'k2', scope: 'session' },
  ];
  const options = { expansion: 'beta', recencyWeight: 0.5, tag: 't', source: 'user' };
  const asyncRows = await localRrfRowsAsync(sources, 'alpha', options);
  assert.ok(maxActive >= 2, 'base or variant searches should overlap');
  assert.deepEqual(asyncRows, localRrfRows(sources, 'alpha', options));
  assert.equal(asyncRows.some((row) => row.doc_id === 'd' && row.expanded === true), true);

  const fallbackCalls = [];
  const fallback = [{
    store: {
      search(q) {
        fallbackCalls.push(q);
        return [{ doc_id: 'z', source: 'user', score: 2 }];
      },
    },
    label: 's3',
    key: 'k3',
    scope: 'session',
  }];
  const fallbackRows = await localRrfRowsAsync(fallback, 'alpha', {});
  assert.deepEqual(fallbackRows.map((row) => row.doc_id), ['z']);
  assert.deepEqual(fallbackCalls, ['alpha']);
});

test('sessionQueryExpansion and parseRewriteList cover disabled, throwing and lenient replies', () => {
  assert.equal(sessionQueryExpansion({ queryExpand: false }, null, 'alpha'), '');
  assert.equal(sessionQueryExpansion({}, null, 'alpha'), '');
  assert.equal(sessionQueryExpansion({}, { agent: { session: { ownEvents: () => { throw new Error('bad log'); } } } }, 'alpha'), '');
  assert.equal(sessionQueryExpansion({}, { agent: { session: { ownEvents: () => [] } } }, 'alpha'), '');

  assert.deepEqual(parseRewriteList(undefined, 'alpha'), []);
  assert.deepEqual(parseRewriteList('["alpha", "beta", "gamma", "delta", "epsilon"]', 'alpha'), ['beta', 'gamma', 'delta']);
  assert.deepEqual(parseRewriteList(JSON.stringify(['alpha', 'x', 'b'.repeat(120), 'beta', 'beta']), 'alpha'), ['beta']);
  assert.deepEqual(parseRewriteList('not json but says "first rewrite" and "second rewrite"', 'alpha'), ['first rewrite', 'second rewrite']);
  assert.deepEqual(parseRewriteList('```json\n["fenced rewrite"]\n```', 'alpha'), ['fenced rewrite']);
  assert.deepEqual(parseRewriteList('no quoted candidates here', 'alpha'), []);
  assert.deepEqual(parseRewriteList('["  spaced   out  ", "spaced out"]', 'alpha'), ['spaced out']);
});

test('llmQueryRewrites returns rewrites on success and [] on endpoint failure', async () => {
  const config = normalizeConfig({
    externalBaseUrl: 'http://chat.invalid',
    externalModel: 'chat-test',
    externalTimeoutMs: 1000,
  });
  const previousFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({
      choices: [{ message: { content: '["alpha synonyms", "alpha alternate"]' } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    const rewrites = await llmQueryRewrites(config, 'alpha', 1000);
    assert.deepEqual(rewrites, ['alpha synonyms', 'alpha alternate']);

    globalThis.fetch = async () => new Response('nope', { status: 500 });
    assert.deepEqual(await llmQueryRewrites(config, 'alpha', 1000), []);

    globalThis.fetch = async () => { throw new Error('connection refused'); };
    assert.deepEqual(await llmQueryRewrites(config, 'alpha', 1000), []);
  } finally {
    globalThis.fetch = previousFetch;
  }
  assert.ok(externalEndpointOf(config).baseUrl);
  assert.ok(externalOpEndpointFrom(config, 2000).timeoutMs <= 2000);
});

test('rerankLocalCandidates handles too-short windows, empty results and request failure', async () => {
  const endpoint = normalizeExternal({ rerankBaseUrl: 'http://rerank.invalid', rerankModel: 'mock' });
  const single = [{ doc_id: 'a', text: 'a' }];
  const short = await rerankLocalCandidates(endpoint, 'q', single);
  assert.equal(short.applied, false);
  assert.equal(short.rows, single);

  const rows = [
    { doc_id: 'a', text: 'alpha' },
    { doc_id: 'b', text: 'beta' },
  ];
  const previousFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ results: [] }), { status: 200 });
    const empty = await rerankLocalCandidates(endpoint, 'q', rows);
    assert.equal(empty.applied, false);
    assert.match(empty.note, /按 BM25 顺序返回/);

    globalThis.fetch = async () => new Response('down', { status: 500 });
    const failed = await rerankLocalCandidates(endpoint, 'q', rows, [
      null,
      { baseUrl: '', model: 'skip' },
      { baseUrl: 'http://rerank.invalid/', model: 'same-base-skip' },
    ]);
    assert.equal(failed.applied, false);
    assert.match(failed.note, /本地重排不可用/);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('gatherPromoteSource round-robins verified groups under the character budget', () => {
  const staging = [
    { verify: 'fail', content: 'unverified record' },
    { verify: 'pass', dedup_id: 'dup', content: ' 已核实的过程记录 ' },
    { verify: 'pass', dedup_id: 'dup', content: '重复记录' },
    { verify: 'pass', content: '没有 dedup 的内容' },
    { verify: 'pass', dedup_id: 'blank', content: '   ' },
  ];
  const archiveByCategory = new Map([
    [CATEGORIES[0], [{ verify: 'pass', dedup_id: 'dup', content: '重复' }, { verify: 'fail', content: 'skip' }, { verify: 'pass', content: '  归档内容  ' }]],
    [CATEGORIES[1], [{ verify: 'pass', text: '以 text 字段提供的归档' }]],
  ]);
  const fakeStore = {
    stagingRecords: () => staging,
    archiveEntries: (category) => archiveByCategory.get(category) ?? [],
    listContexts: () => [{ context_id: 'c1' }, { context_id: 'c2' }],
    loadContext: (id) => id === 'c1'
      ? { turns: [{ user: ' 用户原话 ' }, { user: '   ' }, null] }
      : { turns: 'not-an-array' },
    decisionRecords: () => [
      { kind: 'turn-activity', decision: '忽略' },
      { outcome: 'observed', decision: '忽略' },
      { decision: '   ' },
      { decision: '采用方案A' },
      { decision: ' 采用B ', reason: ' 更简单 ' },
    ],
  };
  const text = gatherPromoteSource(fakeStore, 12000);
  assert.match(text, /已核实的过程记录/);
  assert.match(text, /归档内容/);
  assert.match(text, /以 text 字段提供的归档/);
  assert.match(text, /用户原话/);
  assert.match(text, /采用方案A/);
  assert.match(text, /决策：采用B｜理由：更简单/);
  assert.equal(text.includes('unverified record'), false);
  assert.equal(text.split('已核实的过程记录').length - 1, 1, 'dedup ids are only emitted once');

  const tiny = gatherPromoteSource({
    ...fakeStore,
    stagingRecords: () => [{ verify: 'pass', content: 'x'.repeat(3000) }],
    archiveEntries: () => [],
    listContexts: () => [],
    decisionRecords: () => [],
  }, 1000);
  assert.ok(tiny.length <= 1700, 'the hard budget clips a long record');
});

test('review formatting helpers cover empty, update and full payloads', () => {
  assert.equal(pendingReviewLine(0), '');
  assert.match(pendingReviewLine(3), /待确认知识：3 条/);
  assert.equal(pendingReviewCount(null), 0);
  assert.equal(pendingReviewCount([{ store: { pendingPromotions: () => [{}, {}] } }, { store: {} }, { store: { pendingPromotions: () => { throw new Error('x'); } } }]), 2);
  assert.equal(pendingReviewCount([{ store: { pendingPromotions: () => 'not-array' } }]), 0);

  const conflict = formatConflict({
    kind: 'update',
    pending: { text: '要把端口改成 8081' },
    conflicts: [{
      doc_id: 'd1', category: '', text: '端口是 8080', similarity: 0.92, update: true,
      change: { kind: 'number', before: ['8080'], after: ['8081'] },
    }],
  });
  assert.match(conflict, /对已有条目的更新/);
  assert.match(conflict, /待写入：要把端口改成 8081/);
  assert.match(conflict, /未分类/);
  assert.match(conflict, /number：8080 → 8081/);
  assert.match(conflict, /confirm=true/);
  const plain = formatConflict({ pending: { text: '新事实' }, conflicts: [{ doc_id: 'd2', category: 'ui_facts', text: '旧事实', similarity: 0.8 }] });
  assert.match(plain, /可能与已有知识冲突/);
  assert.match(plain, /ui_facts/);
  const noConflicts = formatConflict({});
  assert.match(noConflicts, /可能与已有知识冲突/);

  const full = formatPromotion({
    dryRun: true,
    scanned: { staging: 2, archive: 1, contexts: 3, decisions: 4 },
    added: [{ category: 'project_facts', doc_id: 'n1', source: 'staging', provenance: 'model', verified: false, text: '新事实' }],
    merged: [{ doc_id: 'm1', text: '合并事实', preserved: true }],
    remaining: 5,
    skippedUnverified: { staging: 1, archive: 2 },
    pending: [{ update_of: 'target-1', text: '候选更新' }],
    queued: [{}],
  });
  assert.match(full, /提炼预览（未写入）/);
  assert.match(full, /将新增 1 篇，合并 1 篇/);
  assert.match(full, /另有 3 条过程记录\/归档未通过 verify=pass/);
  assert.match(full, /其中 1 篇是模型自述/);
  assert.match(full, /目标 target-1：候选更新/);
  assert.match(full, /新知识候选 1 条/);
  assert.match(full, /只是补充证据/);
  assert.match(full, /模型自述（未确认）/);
  assert.match(full, /已合并进 m1/);
  const minimal = formatPromotion({ dryRun: false, scanned: {}, added: [], merged: [], remaining: 0 });
  assert.match(minimal, /已从三层提炼知识/);
  assert.doesNotMatch(minimal, /模型自述|待确认知识|补充证据/);

  const decision = formatDecision({
    outcome: 'approved', approved: true, authorization: 'advisory', risk_level: 'low', reviewed: true,
    irreversible: true, recoverable_via: 'git revert', weights: { risk: 2, certainty: 3 }, reason: '有回滚方案', decision_id: 'dec_1',
  });
  assert.match(decision, /决策审查结果：approved（approved=true）/);
  assert.match(decision, /恢复路径：git revert/);
  assert.match(decision, /weights|risk=2，certainty=3/);
  assert.match(decision, /decision_id：dec_1/);
  const defaulted = formatDecision({
    outcome: 'rejected', approved: false, risk_level: 'high', reviewed: false, irreversible: null, weights: {}, reason: 'r', decision_id: 'dec_2',
  });
  assert.match(defaulted, /advisory-only/);
  assert.match(defaulted, /irreversible=未提供/);
  assert.doesNotMatch(defaulted, /恢复路径/);
});

test('chat source helpers normalize, clip, wrap and trace optional fields', () => {
  assert.deepEqual(normalizeChatSources('not-an-array'), []);
  const sources = normalizeChatSources([
    ' plain source ',
    { text: ' object source ', id: ' src-1 ', url: ' https://example.invalid/a ' },
    { content: 'content source', doc_id: 'doc-9' },
    { text: '   ', id: 'skip' },
    null,
    42,
    { text: 'x'.repeat(2500) },
  ], 20);
  assert.deepEqual(sources.map((row) => row.id), ['S1', 'src-1', 'doc-9', 'S4']);
  assert.equal(sources[0].text, 'plain source');
  assert.equal(sources[1].url, 'https://example.invalid/a');
  assert.equal(sources[2].text, 'content source');
  assert.equal(sources[3].text.length, 2001);
  assert.equal(normalizeChatSources(['one', 'two', 'three'], 2).length, 2);
  assert.equal(normalizeChatSources(Array.from({ length: 8 }, () => 'y'.repeat(2000))).length, 6);

  assert.equal(buildChatSourcePrompt([]), '');
  assert.equal(buildChatSourcePrompt(null), '');
  const prompt = buildChatSourcePrompt([{ id: 's1', text: 'evidence', url: 'https://example.invalid' }, { id: 's2', text: 'more' }]);
  assert.match(prompt, /\[1\] id=s1 url=https:\/\/example\.invalid/);
  assert.match(prompt, /\[2\] id=s2\nmore/);
  assert.match(prompt, /只依据这些材料回答/);
  const jsonPrompt = buildChatSourcePrompt([{ id: 's1', text: 'evidence' }], { json: true });
  assert.match(jsonPrompt, /不要编造材料之外的事实/);
  assert.doesNotMatch(jsonPrompt, /每个结论后必须用/);

  const minimal = formatChatTrace({ endpoint: { baseUrl: 'http://local', model: 'm1' }, result: {}, inputText: undefined, output: undefined, truncated: false });
  assert.match(minimal, /model=m1/);
  assert.match(minimal, /输入 sha256:/);
  assert.doesNotMatch(minimal, /请求 id|服务时间|tokens|结束=/);
  const full = formatChatTrace({
    endpoint: { baseUrl: 'http://local' },
    result: { model: 'm2', id: 'req-1', created: 1700000000, usage: { total_tokens: 42 }, finishReason: 'stop' },
    inputText: 'hello', output: 'answer', truncated: true,
  });
  assert.match(full, /model=m2/);
  assert.match(full, /请求 id=req-1/);
  assert.match(full, /tokens=42/);
  assert.match(full, /结束=stop/);
  assert.match(full, /已截断/);
  const local = formatChatTrace({ endpoint: { baseUrl: 'http://local' }, result: {}, inputText: null, output: '', truncated: false });
  assert.match(local, /model=local/);
});

// ---- memory-import validation and rollback ---------------------------------

const SNAPSHOT_ENVELOPE = {
  format: 'ai-for-memory-snapshot',
  format_version: 1,
  scope: 'session',
};

const validKnowledgeDoc = {
  doc_id: 'k_imported',
  text: '导入的知识条目',
  category: 'project_facts',
  source: 'user',
  provenance: 'user',
  verified: true,
};

function importLayers() {
  return {
    knowledge: [validKnowledgeDoc],
    staging: [{
      file: 'staging.jsonl',
      records: [{ dedup_id: 'import-1', type: 'action', kind: 'action', content: '导入的过程记录', verify: 'pass', timestamp: '2026-01-01T00:00:00.000Z' }],
    }],
    archive: [{
      file: 'errors_fixes.jsonl',
      records: [{ dedup_id: 'arch-1', type: 'archive', content: '导入的归档', category: 'errors_fixes', verify: 'pass', timestamp: '2026-01-01T00:00:00.000Z' }],
    }],
    knowledgeGraph: { concepts: [], relations: [] },
    decisions: [{ file: 'dec_import.json', data: { decision_id: 'dec_import', outcome: 'approved' } }],
    snapshots: [{ file: 'snap_import.json', data: { snapshot_id: 'snap_import', state: { step: 1 } } }],
    contexts: [{ file: 'ctx_import.json', data: { context_id: 'ctx_import', turns: [] } }],
    user: [{ file: 'user_import.json', data: { profile: 'pref' } }],
  };
}

test('validateMemorySnapshot rejects malformed envelopes before touching disk', () => {
  const invalid = (value, re) => {
    const result = validateMemorySnapshot(value);
    assert.equal(result.ok, false);
    assert.match(result.error, re);
  };
  invalid(null, /不是 JSON 对象/);
  invalid([], /不是 JSON 对象/);
  invalid('x', /不是 JSON 对象/);
  invalid({ format: 'other', format_version: 1 }, /format 不匹配/);
  invalid({ format: 'ai-for-memory-snapshot', format_version: 2 }, /不支持的快照版本：2/);
  invalid({ format: 'ai-for-memory-snapshot', format_version: 1, scope: 'all' }, /缺少 conversations 数组/);
  invalid({
    ...SNAPSHOT_ENVELOPE, scope: 'all', conversations: [null],
  }, /无效的对话条目/);
  invalid({
    ...SNAPSHOT_ENVELOPE, scope: 'all', conversations: [{ layers: [] }],
  }, /layers 必须是对象/);
  invalid({
    ...SNAPSHOT_ENVELOPE, scope: 'all', conversations: [{ layers: { unknown: [] } }],
  }, /未知记忆层：unknown/);
  invalid({ ...SNAPSHOT_ENVELOPE, scope: 'bogus' }, /scope 必须是/);
  invalid(SNAPSHOT_ENVELOPE, /缺少 layers 对象/);
  invalid({ ...SNAPSHOT_ENVELOPE, layers: [] }, /layers 必须是对象/);
  invalid({ ...SNAPSHOT_ENVELOPE, layers: { extra: true } }, /未知记忆层：extra/);

  invalid({ ...SNAPSHOT_ENVELOPE, layers: { staging: [null] } }, /staging 包含无效文件/);
  invalid({ ...SNAPSHOT_ENVELOPE, layers: { staging: [{ file: 'x.txt', records: [] }] } }, /staging 文件名无效/);
  invalid({ ...SNAPSHOT_ENVELOPE, layers: { staging: [{ file: '../x.jsonl', records: [] }] } }, /staging 文件名无效/);
  invalid({ ...SNAPSHOT_ENVELOPE, layers: { staging: [{ file: 'dir\\x.jsonl', records: [] }] } }, /staging 文件名无效/);
  invalid({ ...SNAPSHOT_ENVELOPE, layers: { staging: [{ file: 'x.jsonl' }] } }, /staging 文件缺少 records 数组/);
  invalid({ ...SNAPSHOT_ENVELOPE, layers: { staging: [{ file: 'x.jsonl', records: [null] }] } }, /staging 包含无效记录/);
  invalid({ ...SNAPSHOT_ENVELOPE, layers: { staging: [{ file: 'x.jsonl', records: [[]] }] } }, /staging 包含无效记录/);
  invalid({ ...SNAPSHOT_ENVELOPE, layers: { knowledge: 'nope' } }, /knowledge 必须是数组/);
  invalid({ ...SNAPSHOT_ENVELOPE, layers: { knowledge: [null] } }, /knowledge 包含无效知识条目/);
  invalid({ ...SNAPSHOT_ENVELOPE, layers: { knowledge: [{ text: '   ' }] } }, /knowledge 包含无效知识条目/);
  invalid({ ...SNAPSHOT_ENVELOPE, layers: { knowledgeGraph: null } }, /knowledgeGraph 必须是对象/);
  invalid({ ...SNAPSHOT_ENVELOPE, layers: { knowledgeGraph: [] } }, /knowledgeGraph 必须是对象/);
  invalid({ ...SNAPSHOT_ENVELOPE, layers: { knowledgeGraph: 'text' } }, /knowledgeGraph 必须是对象/);
  invalid({ ...SNAPSHOT_ENVELOPE, layers: { decisions: [null] } }, /decisions 包含无效文件/);
  invalid({ ...SNAPSHOT_ENVELOPE, layers: { decisions: [{ file: 'x.txt', data: {} }] } }, /decisions 文件名无效/);
  invalid({ ...SNAPSHOT_ENVELOPE, layers: { decisions: [{ file: 'x.json' }] } }, /decisions 文件缺少 data/);
  invalid({ ...SNAPSHOT_ENVELOPE, layers: { snapshots: [{ file: 'x.json', data: null }] } }, /snapshots 文件缺少 data/);
  invalid({ ...SNAPSHOT_ENVELOPE, layers: { contexts: [{ file: 'x.json', data: 'text' }] } }, /contexts 文件缺少 data/);
  invalid({ ...SNAPSHOT_ENVELOPE, layers: { user: [{ file: '../user.json', data: {} }] } }, /user 文件名无效/);
  invalid({ ...SNAPSHOT_ENVELOPE, layers: { archive: [{ file: 'x.jsonl', records: 'not-array' }] } }, /archive 文件缺少 records 数组/);

  assert.deepEqual(validateMemorySnapshot({ ...SNAPSHOT_ENVELOPE, layers: {} }), { ok: true, scope: 'session' });
  assert.deepEqual(validateMemorySnapshot({ ...SNAPSHOT_ENVELOPE, scope: 'shared', layers: {} }), { ok: true, scope: 'shared' });
  assert.deepEqual(validateMemorySnapshot({
    ...SNAPSHOT_ENVELOPE, scope: 'all', conversations: [{ layers: {} }],
  }), { ok: true, scope: 'all' });
  assert.equal(validateMemorySnapshot({ ...SNAPSHOT_ENVELOPE, layers: { knowledge: [{ text: 'ok' }] } }).ok, true);
});

test('importSnapshotToStore previews, imports, skips and overwrites layers', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    const layers = importLayers();
    const preview = await importSnapshotToStore(store, layers, { dryRun: true });
    assert.equal(preview.ok, true);
    assert.equal(preview.dryRun, true);
    assert.equal(preview.strategy, 'skip');
    assert.equal(preview.would_import.knowledge, 1);
    assert.equal(preview.would_import.staging, 1);
    assert.equal(preview.skipped, 0);
    assert.equal(store.documents().length, 0, 'a dry run writes nothing');

    const applied = await importSnapshotToStore(store, layers);
    assert.equal(applied.ok, true, applied.error);
    assert.equal(applied.imported.knowledge, 1);
    assert.equal(applied.imported.staging, 1);
    assert.equal(applied.imported.archive, 1);
    assert.equal(applied.imported.decisions, 1);
    assert.equal(applied.imported.snapshots, 1);
    assert.equal(applied.imported.contexts, 1);
    assert.equal(applied.imported.user, 1);
    assert.ok(fs.existsSync(applied.backup));
    assert.equal(store.documents().length, 1);
    assert.ok(fs.existsSync(path.join(store.knowledgeDir, '_graph.json')));
    assert.ok(fs.existsSync(path.join(root, 'decisions', 'dec_import.json')));

    const skipped = await importSnapshotToStore(store, layers);
    assert.equal(skipped.ok, true);
    assert.equal(skipped.imported.knowledge, 0);
    assert.equal(skipped.skipped, 1);
    assert.equal(skipped.imported.staging, 0);
    assert.equal(skipped.imported.decisions, 0);
    assert.equal(store.documents().length, 1);

    const overwriteLayers = importLayers();
    overwriteLayers.knowledge = [{ ...validKnowledgeDoc, text: '导入的更新事实' }];
    overwriteLayers.decisions = [{ file: 'dec_overwrite.json', data: { decision_id: 'dec_overwrite' } }];
    const overwritten = await importSnapshotToStore(store, overwriteLayers, { strategy: 'overwrite' });
    assert.equal(overwritten.ok, true, overwritten.error);
    assert.equal(overwritten.imported.knowledge, 1);
    assert.equal(overwritten.skipped, 0);
    assert.equal(store.documents().find((doc) => doc.doc_id === 'k_imported').text, '导入的更新事实');
    assert.ok(fs.existsSync(path.join(root, 'decisions', 'dec_overwrite.json')));

    const noIdLayers = { knowledge: [{ text: '没有编号的知识事实', category: 'project_facts' }] };
    const firstNoId = await importSnapshotToStore(store, noIdLayers);
    assert.equal(firstNoId.ok, true, firstNoId.error);
    assert.equal(firstNoId.imported.knowledge, 1);
    const secondNoId = await importSnapshotToStore(store, noIdLayers);
    assert.equal(secondNoId.ok, true);
    assert.equal(secondNoId.imported.knowledge, 0);
    assert.equal(secondNoId.skipped, 1, 'same text without a doc_id is skipped by content');

    const invalid = await importSnapshotToStore(store, { unknown: [] });
    assert.equal(invalid.ok, false);
    assert.match(invalid.error, /未知记忆层/);

    const partial = await importSnapshotToStore(store, { knowledge: [], staging: [{ file: 'empty.jsonl', records: [] }] }, { dryRun: true });
    assert.equal(partial.ok, true);
    assert.equal(partial.would_import.knowledge, 0);
    assert.equal(partial.would_import.staging, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('importSnapshotToStore restores the backup when a write throws', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    await store.remember({ doc_id: 'existing', text: '已有知识', category: 'project_facts' }, { confirm: true });
    const before = store.documents().length;
    const originalRemember = store.remember;
    store.remember = async () => { throw new Error('simulated import write failure'); };
    const failed = await importSnapshotToStore(store, importLayers());
    assert.equal(failed.ok, false);
    assert.match(failed.error, /simulated import write failure/);
    assert.ok(failed.backup && fs.existsSync(failed.backup));
    assert.equal(store.documents().length, before, 'the partial import is rolled back');
    assert.equal(store.documents().some((doc) => doc.doc_id === 'k_imported'), false);
    store.remember = originalRemember;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rollbackImportBackup validates the backup path and restores a previous state', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    await store.remember({ doc_id: 'existing', text: '已有知识', category: 'project_facts' }, { confirm: true });
    const missing = await rollbackImportBackup(store, '');
    assert.equal(missing.ok, false);
    assert.match(missing.error, /导入备份不存在/);
    const missingPath = await rollbackImportBackup(store, path.join(root, 'no-such-backup'));
    assert.equal(missingPath.ok, false);

    const applied = await importSnapshotToStore(store, importLayers());
    assert.equal(applied.ok, true, applied.error);
    assert.equal(store.documents().length, 2);
    const rolled = await rollbackImportBackup(store, applied.backup);
    assert.equal(rolled.ok, true);
    assert.equal(store.documents().length, 1);
    assert.equal(store.documents()[0].doc_id, 'existing');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('importMemorySnapshot enforces scope combinations and session resolution', async () => {
  const root = tempRoot();
  try {
    const memoryRoot = path.join(root, 'memory');
    const scopes = new MemoryScopes(memoryRoot, {});
    const sessionBundle = { ...SNAPSHOT_ENVELOPE, scope: 'session', layers: importLayers() };
    const sharedBundle = { ...SNAPSHOT_ENVELOPE, scope: 'shared', layers: importLayers() };

    const invalid = await importMemorySnapshot(memoryRoot, scopes, { format: 'bad' });
    assert.equal(invalid.ok, false);
    assert.match(invalid.error, /format/);

    const wrongTarget = await importMemorySnapshot(memoryRoot, scopes, sessionBundle, { scope: 'all' });
    assert.equal(wrongTarget.ok, false);
    assert.match(wrongTarget.error, /不能按“全部对话”导入/);
    const wrongShared = await importMemorySnapshot(memoryRoot, scopes, sessionBundle, { scope: 'shared' });
    assert.equal(wrongShared.ok, false);
    assert.match(wrongShared.error, /共享快照才能导入共享层/);
    const wrongSession = await importMemorySnapshot(memoryRoot, scopes, sharedBundle, { scope: 'session' });
    assert.equal(wrongSession.ok, false);
    assert.match(wrongSession.error, /对话快照才能导入当前对话/);

    const unknownSession = await importMemorySnapshot(memoryRoot, scopes, sessionBundle, { session: 'unknown-session' });
    assert.equal(unknownSession.ok, false);
    assert.match(unknownSession.error, /当前对话不存在或未登记/);

    const shared = await importMemorySnapshot(memoryRoot, scopes, sharedBundle, { dryRun: true });
    assert.equal(shared.ok, true, shared.error);
    assert.equal(shared.dryRun, true);
    assert.equal(scopes.sharedStore().documents().length, 0, 'a shared dry run writes nothing');
    const sharedApplied = await importMemorySnapshot(memoryRoot, scopes, sharedBundle);
    assert.equal(sharedApplied.ok, true, sharedApplied.error);
    assert.equal(scopes.sharedStore().documents().length, 1);

    scopes.touch(sessionKey('sid-one'), { session_id: 'sid-one', label: '会话一' });
    const session = await importMemorySnapshot(memoryRoot, scopes, sessionBundle, { session: 'sid-one', dryRun: true });
    assert.equal(session.ok, true, session.error);
    assert.equal(scopes.sessionStore(sessionKey('sid-one')).documents().length, 0);
    const sessionApplied = await importMemorySnapshot(memoryRoot, scopes, sessionBundle, { session: 'sid-one' });
    assert.equal(sessionApplied.ok, true, sessionApplied.error);
    assert.equal(scopes.sessionStore(sessionKey('sid-one')).documents().length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('importMemorySnapshot imports all conversations with shared layer and validates keys', async () => {
  const root = tempRoot();
  try {
    const memoryRoot = path.join(root, 'memory');
    const sessionId = 'sid-all-1';
    const key = sessionKey(sessionId);
    const allBundle = {
      ...SNAPSHOT_ENVELOPE,
      scope: 'all',
      conversations: [
        { key, scope: 'session', session_id: sessionId, label: '全部导入会话', layers: importLayers() },
        { key: '', scope: 'shared', layers: { knowledge: [{ ...validKnowledgeDoc, doc_id: 'k_shared_import', text: '共享导入事实' }] } },
      ],
    };
    const scopes = new MemoryScopes(memoryRoot, {});

    const wrongScope = await importMemorySnapshot(memoryRoot, scopes, allBundle, { scope: 'session' });
    assert.equal(wrongScope.ok, false);
    assert.match(wrongScope.error, /只能在“全部对话”范围导入/);

    const badKey = await importMemorySnapshot(memoryRoot, scopes, {
      ...allBundle,
      conversations: [{ key: 'not-a-session-key', scope: 'session', layers: {} }],
    });
    assert.equal(badKey.ok, false);
    assert.match(badKey.error, /无效对话 key/);

    const preview = await importMemorySnapshot(memoryRoot, scopes, allBundle, { dryRun: true });
    assert.equal(preview.ok, true, preview.error);
    assert.equal(preview.results.length, 2);
    assert.equal(scopes.sessionStore(key).documents().length, 0, 'dry-run all does not create stores');
    assert.equal(scopes.sharedStore().documents().length, 0);

    const applied = await importMemorySnapshot(memoryRoot, scopes, allBundle);
    assert.equal(applied.ok, true, applied.error);
    assert.equal(applied.results.length, 2);
    assert.equal(applied.results[0].key, key);
    assert.equal(applied.results[1].scope, 'shared');
    assert.equal(scopes.sessionStore(key).documents().length, 1);
    assert.equal(scopes.sharedStore().documents().length, 1);
    assert.equal(scopes.readMeta(key).label, '全部导入会话');

    const empty = await importMemorySnapshot(memoryRoot, scopes, { ...SNAPSHOT_ENVELOPE, scope: 'all', conversations: [] });
    assert.equal(empty.ok, true, empty.error);
    assert.deepEqual(empty.results, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a failed later conversation rolls back the conversations already imported', async () => {
  const root = tempRoot();
  try {
    const memoryRoot = path.join(root, 'memory');
    const real = new MemoryScopes(memoryRoot, {});
    const firstKey = sessionKey('sid-rollback-first');
    const failingKey = sessionKey('sid-rollback-fail');
    const failingStore = real.sessionStore(failingKey);
    failingStore.remember = async () => { throw new Error('second conversation rejected the write'); };
    const scopes = {
      sharedStore: () => real.sharedStore(),
      sessionStore: (key) => real.sessionStore(key),
      touch: (key, patch) => real.touch(key, patch),
    };
    const bundle = {
      ...SNAPSHOT_ENVELOPE,
      scope: 'all',
      conversations: [
        { key: firstKey, scope: 'session', session_id: 'sid-rollback-first', layers: importLayers() },
        { key: failingKey, scope: 'session', session_id: 'sid-rollback-fail', layers: importLayers() },
      ],
    };
    const result = await importMemorySnapshot(memoryRoot, scopes, bundle);
    assert.equal(result.ok, false);
    assert.match(result.error, /second conversation rejected the write/);
    assert.equal(result.failed.key, failingKey);
    assert.equal(result.results.length, 1);
    assert.equal(result.rolled_back, true);
    assert.equal(real.sessionStore(firstKey).documents().length, 0, 'the first imported conversation is restored');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('importSnapshotFile rejects empty, missing, directory, oversized and malformed files', async (t) => {
  const root = tempRoot();
  try {
    const memoryRoot = path.join(root, 'memory');
    const scopes = new MemoryScopes(memoryRoot, {});
    const bundle = { ...SNAPSHOT_ENVELOPE, scope: 'shared', layers: { knowledge: [{ ...validKnowledgeDoc, text: '文件导入事实' }] } };
    const file = path.join(root, 'snapshot.json');
    fs.writeFileSync(file, JSON.stringify(bundle));

    assert.match((await importSnapshotFile('', root, scopes)).error, /请选择完整快照 JSON 文件/);
    assert.match((await importSnapshotFile('   ', root, scopes)).error, /请选择完整快照 JSON 文件/);
    assert.match((await importSnapshotFile(path.join(root, 'missing.json'), root, scopes)).error, /不存在或无法读取/);
    assert.match((await importSnapshotFile(root, root, scopes)).error, /必须是普通文件/);
    assert.match((await importSnapshotFile(file, root, scopes, { maxBytes: 1 })).error, /上限/);

    const malformed = path.join(root, 'malformed.json');
    fs.writeFileSync(malformed, '{not valid json');
    assert.match((await importSnapshotFile(malformed, root, scopes)).error, /不是合法 JSON/);

    const imported = await importSnapshotFile(file, root, scopes, { dryRun: true });
    assert.equal(imported.ok, true, imported.error);
    assert.equal(imported.dryRun, true);
    const applied = await importSnapshotFile(file, root, scopes);
    assert.equal(applied.ok, true, applied.error);
    assert.equal(scopes.sharedStore().documents().some((doc) => doc.text === '文件导入事实'), true);

    const link = path.join(root, 'snapshot-link.json');
    try {
      fs.symlinkSync(file, link);
    } catch {
      t.diagnostic('symlink creation not permitted; skipping the symlink branch');
      return;
    }
    const linked = await importSnapshotFile(link, root, scopes);
    assert.equal(linked.ok, false);
    assert.match(linked.error, /必须是普通文件/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---- external-api -----------------------------------------------------------

function apiConfig(overrides = {}) {
  return {
    ...normalizeConfig({
      externalApiEnabled: true,
      capabilityExternalApi: true,
      externalApiHost: '127.0.0.1',
      externalApiAllowRemote: false,
      externalApiAllowWrites: true,
      externalApiToken: 'test-token',
      externalTimeoutMs: 1000,
    }),
    externalApiPort: 0,
    ...overrides,
  };
}

async function waitFor(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('bind-host classification and constructor validation reject every invalid setting', () => {
  assert.equal(bindHostKind(undefined), 'loopback');
  assert.equal(bindHostKind(' 127.0.0.1 '), 'loopback');
  assert.equal(bindHostKind('127.8.8.1'), 'loopback');
  assert.equal(bindHostKind('::1'), 'loopback');
  assert.equal(bindHostKind('0.0.0.0'), 'wildcard');
  assert.equal(bindHostKind('::'), 'wildcard');
  assert.equal(bindHostKind('10.1.2.3'), 'private');
  assert.equal(bindHostKind('172.16.0.1'), 'private');
  assert.equal(bindHostKind('172.31.255.255'), 'private');
  assert.equal(bindHostKind('192.168.1.20'), 'private');
  assert.equal(bindHostKind('169.254.1.1'), 'private');
  assert.equal(bindHostKind('fc00::1'), 'private');
  assert.equal(bindHostKind('fd12::1'), 'private');
  assert.equal(bindHostKind('fe80::1'), 'private');
  assert.equal(bindHostKind('febf::1'), 'private');
  assert.equal(bindHostKind('172.15.0.1'), 'public');
  assert.equal(bindHostKind('172.32.0.1'), 'public');
  assert.equal(bindHostKind('8.8.8.8'), 'public');
  assert.equal(bindHostKind('192.169.1.1'), 'public');
  assert.equal(bindHostKind('2001:db8::1'), 'public');
  assert.equal(bindHostKind('feff::1'), 'public');
  assert.equal(bindHostKind('nas.local'), 'invalid');
  assert.equal(bindHostKind('127.0.0.1/24'), 'invalid');

  assert.match(validateExternalBindHost('203.0.113.10', true), /公网/);
  assert.match(validateExternalBindHost('192.168.1.20', false), /externalApiAllowRemote/);
  assert.equal(validateExternalBindHost('192.168.1.20', true), '');
  assert.match(validateExternalBindHost('0.0.0.0', false), /externalApiAllowRemote/);
  assert.equal(validateExternalBindHost('0.0.0.0', true), '');
  assert.match(validateExternalBindHost('nas.local', true), /IP 字面量/);
  assert.equal(validateExternalBindHost('127.0.0.1', false), '');
  assert.equal(validateExternalBindHost('', false), '');

  const deps = { runTool: async () => '', listRoots: () => [] };
  assert.throws(() => createExternalApiServer({ config: {}, deps }), /未启用/);
  assert.throws(() => createExternalApiServer({ config: { externalApiEnabled: true }, deps }), /capabilityExternalApi/);
  assert.throws(() => createExternalApiServer({
    config: apiConfig({ externalApiToken: '' }), deps,
  }), /缺少访问令牌/);
  assert.throws(() => createExternalApiServer({
    config: apiConfig({ externalApiHost: 'nas.local' }), deps,
  }), /IP 字面量/);
  assert.throws(() => createExternalApiServer({
    config: apiConfig({ externalApiHost: '203.0.113.9' }), deps,
  }), /公网/);
  assert.throws(() => createExternalApiServer({
    config: apiConfig({ externalApiHost: '192.168.5.5', externalApiAllowRemote: false }), deps,
  }), /externalApiAllowRemote/);
  assert.throws(() => createExternalApiServer({
    config: apiConfig({ externalApiPort: 65536 }), deps,
  }), /0~65535/);
  assert.throws(() => createExternalApiServer({
    config: apiConfig({ externalApiPort: 1.5 }), deps,
  }), /0~65535/);
  assert.throws(() => createExternalApiServer({
    config: apiConfig({ externalApiPort: undefined }), deps,
  }), /0~65535/);
  assert.throws(() => createExternalApiServer({
    config: apiConfig(), deps: { listRoots: () => [] },
  }), /工具执行器/);
  assert.throws(() => createExternalApiServer({
    config: apiConfig(), deps: { runTool: async () => '' },
  }), /根目录列表/);
});

test('installExternalApi reports health failures and installs a working listener', async () => {
  const root = tempRoot();
  const originalInfo = console.info;
  const originalError = console.error;
  console.info = () => {};
  console.error = () => {};
  let handle;
  let blocker;
  try {
    assert.equal(installExternalApi({}, { config: { externalApiEnabled: false } }), null);

    const failures = [];
    const invalid = installExternalApi({}, {
      config: { externalApiEnabled: true },
      recordHealth: (...args) => failures.push(args),
    });
    assert.equal(invalid, null);
    assert.equal(failures.length, 1);
    assert.equal(failures[0][0], 'external-api');

    const config = apiConfig({ externalApiPort: 0 });
    let cleanup = null;
    const ctx = { effect: (fn) => { cleanup = fn; } };
    const deps = {
      config, token: 'install-token', registryDir: root, root: path.join(root, 'memory'), version: 'test',
      listRoots: () => [], runTool: async () => '', log: () => {}, recordHealth: () => {},
    };
    handle = installExternalApi(ctx, deps);
    assert.ok(handle);
    assert.equal(typeof cleanup, 'function');
    assert.equal(await waitFor(() => handle.status().running), true);
    const status = handle.status();
    assert.equal(status.ok, true);
    assert.equal(status.allow_writes, true);
    assert.equal(status.running, true);
    const disposer = cleanup();
    disposer();
    assert.equal(handle.status().running, false);
    await handle.stop();

    let effectError = null;
    const second = installExternalApi({ effect: () => { throw new Error('effect registration failed'); } }, {
      ...deps,
      token: 'install-token-2',
      config: apiConfig({ externalApiPort: 0 }),
      recordHealth: (source, message) => { effectError = message; },
    });
    assert.ok(second);
    assert.equal(await waitFor(() => second.status().running), true);
    assert.match(effectError, /effect registration failed/);
    await second.stop();

    blocker = http.createServer();
    await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const busyPort = blocker.address().port;
    let startError = '';
    handle = installExternalApi({}, {
      ...deps,
      token: 'install-token-3',
      config: apiConfig({ externalApiPort: busyPort }),
      recordHealth: (source, message) => { startError = message; },
    });
    assert.ok(handle);
    assert.equal(await waitFor(() => startError !== ''), true);
    assert.equal(handle.status().running, false);
    await handle.stop();
    await new Promise((resolve) => blocker.close(resolve));
    blocker = null;
  } finally {
    console.info = originalInfo;
    console.error = originalError;
    await handle?.stop();
    if (blocker) await new Promise((resolve) => blocker.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('external API validates malformed requests on every route', async () => {
  const root = tempRoot();
  const calls = [];
  const memoryRoot = path.join(root, 'memory');
  let handle;
  try {
    handle = createExternalApiServer({
      config: apiConfig({ defaultTopK: 7 }),
      token: 'test-token',
      deps: {
        registryDir: root,
        root: memoryRoot,
        version: 'test',
        listRoots: () => [{ root: memoryRoot, label: '测试记忆', workspace: root, updatedAt: '' }],
        runTool: async (tool, args, target) => {
          calls.push({ tool, args, target });
          if (args.query === 'boom-http') {
            const error = new Error('teapot');
            error.status = 418;
            throw error;
          }
          if (args.query === 'crash') throw new Error('plain failure');
          if (args.text === '冲突事实') return '未写入：这条知识可能与已有知识冲突，需要先问用户。';
          if (args.text === '空结果') return '';
          return '知识已写入（共享层）：k_demo\n分类：project_facts｜来源：external-api\n修订：3';
        },
      },
      log: () => {},
    });
    const address = await handle.start();
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { authorization: 'Bearer test-token', 'content-type': 'application/json' };
    const post = (route, body, extraHeaders = {}) => fetch(`${base}${route}`, {
      method: 'POST', headers: { ...headers, ...extraHeaders }, body: JSON.stringify(body),
    });
    const get = (route, extraHeaders = { authorization: 'Bearer test-token' }) => fetch(`${base}${route}`, { headers: extraHeaders });
    const statusOfRequest = async (reply) => (await reply).status;

    const options = await fetch(`${base}/v1/search`, { method: 'OPTIONS' });
    assert.equal(options.status, 204);
    assert.match(options.headers.get('access-control-allow-methods') ?? '', /POST/);
    assert.equal(await statusOfRequest(fetch(`${base}/health`, { method: 'POST' })), 405);
    assert.equal(await statusOfRequest(post('/v1/roots', {})), 405);
    assert.equal(await statusOfRequest(post('/v1/capabilities', {})), 405);
    assert.equal(await statusOfRequest(get('/v1/search')), 405);
    assert.equal(await statusOfRequest(get('/v1/remember')), 405);
    assert.equal(await statusOfRequest(get('/v1/related')), 405);
    assert.equal(await statusOfRequest(post('/v1/status', {})), 405);
    assert.equal(await statusOfRequest(get('/v1/contexts')), 405);
    assert.equal(await statusOfRequest(get('/v1/contexts/restore')), 405);

    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).version, 'test');
    const anonymous = await fetch(`${base}/v1/roots`);
    assert.equal(anonymous.status, 401);
    const wrongToken = await fetch(`${base}/v1/roots`, { headers: { authorization: 'Bearer wrong' } });
    assert.equal(wrongToken.status, 401);
    const nonBearer = await fetch(`${base}/v1/roots`, { headers: { authorization: 'Basic abc' } });
    assert.equal(nonBearer.status, 401);
    const apiKey = await fetch(`${base}/v1/roots`, { headers: { 'x-api-key': 'test-token' } });
    assert.equal(apiKey.status, 200);
    const capabilities = await fetch(`${base}/v1/capabilities`, { headers: { 'x-api-key': 'test-token' } });
    const capabilitiesBody = await capabilities.json();
    assert.equal(capabilitiesBody.ok, true);
    assert.equal(capabilitiesBody.storage.backend, 'local');
    assert.equal(capabilitiesBody.storage.network, false);
    assert.equal(capabilitiesBody.root_scope.restricted, false);
    assert.equal(capabilitiesBody.category_scope.restricted, false);
    assert.equal(capabilitiesBody.category_scope.category, null);

    const invalidJson = await fetch(`${base}/v1/search`, { method: 'POST', headers, body: '{' });
    assert.equal(invalidJson.status, 400);
    assert.match((await invalidJson.json()).error, /合法 JSON/);
    const arrayBody = await fetch(`${base}/v1/search`, { method: 'POST', headers, body: '[]' });
    assert.equal(arrayBody.status, 400);
    assert.match((await arrayBody.json()).error, /JSON 对象/);
    const emptyBody = await fetch(`${base}/v1/search`, {
      method: 'POST', headers: { authorization: 'Bearer test-token' }, body: '',
    });
    assert.equal(emptyBody.status, 400);
    const tooLarge = await post('/v1/search', { root: memoryRoot, query: 'x', padding: 'x'.repeat(EXTERNAL_API_MAX_BODY) });
    assert.equal(tooLarge.status, 413);

    const badSearchCases = [
      [{ query: 'x' }, /root 必须是字符串/],
      [{ root: 123, query: 'x' }, /root 必须是字符串/],
      [{ root: '', query: 'x' }, /root 不能为空/],
      [{ root: memoryRoot }, /query 必须是字符串/],
      [{ root: memoryRoot, query: '' }, /query 不能为空/],
      [{ root: memoryRoot, query: 'x'.repeat(20001) }, /query 不能超过 20000/],
      [{ root: memoryRoot, query: 'x', scope: 'everything' }, /scope 必须是/],
      [{ root: memoryRoot, query: 'x', category: 5 }, /category 必须是字符串/],
      [{ root: memoryRoot, query: 'x', mode: 5 }, /mode 必须是/],
      [{ root: memoryRoot, query: 'x', detail: 'brief' }, /detail 必须是/],
    ];
    for (const [body, pattern] of badSearchCases) {
      const reply = await post('/v1/search', body);
      assert.equal(reply.status, 400, `${JSON.stringify(body)} should be rejected`);
      assert.match((await reply.json()).error, pattern);
    }
    const unknownRoot = await post('/v1/search', { root: path.join(root, 'unknown-root'), query: 'x' });
    assert.equal(unknownRoot.status, 404);
    assert.match((await unknownRoot.json()).error, /没有登记这个记忆根目录/);
    const failedSearch = await post('/v1/search', { root: memoryRoot, query: 'boom-http' });
    assert.equal(failedSearch.status, 418);
    const crashedSearch = await post('/v1/search', { root: memoryRoot, query: 'crash' });
    assert.equal(crashedSearch.status, 500);

    const richSearch = await post('/v1/search', {
      root: memoryRoot, query: 'hello', scope: 'session', category: 'ui_facts', mode: 'hybrid', detail: 'full', top_k: 3,
    });
    assert.equal(richSearch.status, 200);
    assert.deepEqual(calls.at(-1).args, {
      query: 'hello', scope: 'session', category: 'ui_facts', top_k: 3, mode: 'hybrid', detail: 'full',
    });
    const defaultSearch = await post('/v1/search', { root: memoryRoot, query: 'defaults' });
    assert.equal(defaultSearch.status, 200);
    const defaultArgs = calls.at(-1).args;
    assert.equal(defaultArgs.scope, 'shared');
    assert.equal('top_k' in defaultArgs, false);
    assert.equal('category' in defaultArgs, false);
    assert.equal('mode' in defaultArgs, false);
    assert.equal('detail' in defaultArgs, false);
    const fractionalTopK = await post('/v1/search', { root: memoryRoot, query: 'fraction', top_k: 1.5 });
    assert.equal(fractionalTopK.status, 200);
    assert.equal('top_k' in calls.at(-1).args, false);

    const badRememberCases = [
      [{ root: memoryRoot }, /text 必须是字符串/],
      [{ root: memoryRoot, text: '' }, /text 不能为空/],
      [{ root: memoryRoot, text: 'x'.repeat(20001) }, /text 不能超过 20000/],
      [{ root: memoryRoot, text: 'x', category: 5 }, /category 必须是字符串/],
      [{ root: memoryRoot, text: 'x', tags: [1] }, /tags 必须是字符串数组/],
      [{ root: memoryRoot, text: 'x', confidence: 'high' }, /confidence 必须是 0~1 的数字/],
      [{ root: memoryRoot, text: 'x', confidence: -0.1 }, /confidence 必须是 0~1 的数字/],
      [{ root: memoryRoot, text: 'x', url: 5 }, /url 必须是字符串/],
      [{ root: memoryRoot, text: 'x', request_id: '' }, /request_id 不能为空/],
      [{ root: memoryRoot, text: 'x', request_id: 7 }, /request_id 必须是字符串/],
      [{ root: memoryRoot, text: 'x', request_id: 'r'.repeat(201) }, /request_id 不能超过 200 字符/],
    ];
    for (const [body, pattern] of badRememberCases) {
      const reply = await post('/v1/remember', body);
      assert.equal(reply.status, 400, `${JSON.stringify(body)} should be rejected`);
      assert.match((await reply.json()).error, pattern);
    }
    const remembered = await post('/v1/remember', {
      root: memoryRoot, text: '有效写入', tags: ['a', 'b'], url: ' https://example.invalid/page ', confidence: 0.4,
    });
    assert.equal(remembered.status, 200);
    const rememberedBody = await remembered.json();
    assert.equal(rememberedBody.persisted, true);
    assert.equal(rememberedBody.doc_id, 'k_demo');
    assert.equal(rememberedBody.revision, 3);
    assert.equal(rememberedBody.merged, false);
    assert.equal(rememberedBody.needs_confirm, false);
    const rememberArgs = calls.at(-1).args;
    assert.equal(rememberArgs.action, 'remember');
    assert.equal(rememberArgs.category, 'project_facts');
    assert.equal(rememberArgs.source, 'external-api');
    assert.deepEqual(rememberArgs.tags, ['a', 'b']);
    assert.equal(rememberArgs.url, 'https://example.invalid/page');
    assert.equal(rememberArgs.confidence, 0.4);
    const noOptionalRemember = await post('/v1/remember', { root: memoryRoot, text: '没有可选字段', url: '   ' });
    assert.equal(noOptionalRemember.status, 200);
    assert.equal('url' in calls.at(-1).args, false);
    assert.equal('tags' in calls.at(-1).args, false);
    assert.equal('confidence' in calls.at(-1).args, false);

    const conflicted = await post('/v1/remember', { root: memoryRoot, text: '冲突事实' });
    assert.equal(conflicted.status, 200);
    const conflictedBody = await conflicted.json();
    assert.equal(conflictedBody.persisted, false);
    assert.equal(conflictedBody.needs_confirm, true);
    assert.equal(conflictedBody.doc_id, null);
    assert.equal(conflictedBody.revision, null);
    const emptyReply = await post('/v1/remember', { root: memoryRoot, text: '空结果' });
    assert.equal(emptyReply.status, 200);
    const emptyReplyBody = await emptyReply.json();
    assert.equal(emptyReplyBody.persisted, false);
    assert.equal(emptyReplyBody.needs_confirm, false);

    const badRelatedCases = [
      [{ root: memoryRoot, query: 5 }, /query 必须是字符串/],
      [{ root: memoryRoot, doc_id: 5 }, /doc_id 必须是字符串/],
      [{ root: memoryRoot, concept: 5 }, /concept 必须是字符串/],
      [{ root: memoryRoot, category: 5 }, /category 必须是字符串/],
      [{ root: memoryRoot, doc_id: 'x', depth: 0 }, /depth 必须是 1~4/],
      [{ root: memoryRoot, doc_id: 'x', depth: 5 }, /depth 必须是 1~4/],
      [{ root: memoryRoot, doc_id: 'x', depth: 1.5 }, /depth 必须是 1~4/],
      [{ root: memoryRoot, doc_id: 'x', include_auto: 'yes' }, /include_auto 必须是布尔值/],
      [{ root: memoryRoot, doc_id: 'x', limit: 0 }, /limit 必须是正整数/],
      [{ root: memoryRoot, doc_id: 'x', limit: 1.5 }, /limit 必须是正整数/],
      [{ root: memoryRoot, doc_id: 'x', scope: 'nope' }, /scope 必须是/],
      [{ root: memoryRoot }, /related 需要 doc_id、concept 或 query 之一/],
      [{ root: memoryRoot, query: '   ', doc_id: '  ', concept: '  ' }, /related 需要 doc_id、concept 或 query 之一/],
    ];
    for (const [body, pattern] of badRelatedCases) {
      const reply = await post('/v1/related', body);
      assert.equal(reply.status, 400, `${JSON.stringify(body)} should be rejected`);
      assert.match((await reply.json()).error, pattern);
    }
    const relatedConcept = await post('/v1/related', {
      root: memoryRoot, concept: ' 机械 ', scope: 'all', depth: 2, include_auto: true, category: 'ui_facts', limit: 2,
    });
    assert.equal(relatedConcept.status, 200);
    assert.deepEqual(calls.at(-1).args, {
      concept: '机械', category: 'ui_facts', depth: 2, include_auto: true, limit: 2, scope: 'all',
    });
    const relatedQuery = await post('/v1/related', { root: memoryRoot, query: ' 关联查询 ' });
    assert.equal(relatedQuery.status, 200);
    assert.equal(calls.at(-1).args.query, '关联查询');
    assert.equal(calls.at(-1).args.limit, 10);
    assert.equal(calls.at(-1).args.scope, 'shared');
    const relatedDoc = await post('/v1/related', { root: memoryRoot, doc_id: 'doc_a', include_auto: false });
    assert.equal(relatedDoc.status, 200);
    assert.equal(calls.at(-1).args.include_auto, false);

    const status = await get(`/v1/status?root=${encodeURIComponent(memoryRoot)}`);
    assert.equal(status.status, 200);
    assert.equal(calls.at(-1).tool, 'aim_memory');
    assert.deepEqual(calls.at(-1).args, { action: 'status' });
    const missingRootStatus = await get('/v1/status');
    assert.equal(missingRootStatus.status, 400);

    const contexts = await post('/v1/contexts', { root: memoryRoot, scope: 'session' });
    assert.equal(contexts.status, 200);
    assert.equal(calls.at(-1).tool, 'aim_context');
    assert.deepEqual(calls.at(-1).args, { action: 'list', scope: 'session' });
    const defaultContexts = await post('/v1/contexts', { root: memoryRoot });
    assert.equal(defaultContexts.status, 200);
    assert.equal(calls.at(-1).args.scope, 'all');
    const oddScopeContexts = await post('/v1/contexts', { root: memoryRoot, scope: 'odd' });
    assert.equal(oddScopeContexts.status, 200);
    assert.equal(calls.at(-1).args.scope, 'all');

    const missingContextId = await post('/v1/contexts/restore', { root: memoryRoot });
    assert.equal(missingContextId.status, 400);
    assert.match((await missingContextId.json()).error, /context_id 必须是字符串/);
    const numericContextId = await post('/v1/contexts/restore', { root: memoryRoot, context_id: 5 });
    assert.equal(numericContextId.status, 400);
    const emptyContextId = await post('/v1/contexts/restore', { root: memoryRoot, context_id: '  ' });
    assert.equal(emptyContextId.status, 400);
    assert.match((await emptyContextId.json()).error, /context_id 不能为空/);
    const restored = await post('/v1/contexts/restore', { root: memoryRoot, context_id: ' ctx_1 ' });
    assert.equal(restored.status, 200);
    assert.deepEqual(calls.at(-1).args, { action: 'restore', context_id: 'ctx_1', scope: 'all' });

    const unknownV1 = await get('/v1/nope');
    assert.equal(unknownV1.status, 404);
    assert.match((await unknownV1.json()).error, /未知的外部 API 路径/);
    const unknown = await get('/nope');
    assert.equal(unknown.status, 404);
    assert.match((await unknown.json()).error, /未知路径/);
  } finally {
    await handle?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('category-scoped tokens are denied status and context restore', async () => {
  const root = tempRoot();
  const memoryRoot = path.join(root, 'memory');
  let handle;
  try {
    handle = createExternalApiServer({
      config: apiConfig({ externalApiCategory: 'project_facts' }),
      token: 'test-token',
      deps: {
        registryDir: root,
        root: memoryRoot,
        listRoots: () => [{ root: memoryRoot, label: '测试记忆', workspace: root, updatedAt: '' }],
        runTool: async () => 'ok',
      },
      log: () => {},
    });
    const address = await handle.start();
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { authorization: 'Bearer test-token', 'content-type': 'application/json' };
    const status = await fetch(`${base}/v1/status?root=${encodeURIComponent(memoryRoot)}`, { headers });
    assert.equal(status.status, 403);
    const restore = await fetch(`${base}/v1/contexts/restore`, {
      method: 'POST', headers, body: JSON.stringify({ root: memoryRoot, context_id: 'ctx_1' }),
    });
    assert.equal(restore.status, 403);
    const capabilities = await fetch(`${base}/v1/capabilities`, { headers });
    const body = await capabilities.json();
    assert.equal(body.category_scope.category, 'project_facts');
    assert.equal(body.query_scope.max_top_k, 50);
  } finally {
    await handle?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('external API idempotency records fail closed, prune, trim and coalesce in-flight', async () => {
  const root = tempRoot();
  const memoryRoot = path.join(root, 'memory');
  let handle;
  let release = null;
  const toolCalls = [];
  try {
    handle = createExternalApiServer({
      config: apiConfig(),
      token: 'test-token',
      deps: {
        registryDir: root,
        root: memoryRoot,
        listRoots: () => [{ root: memoryRoot, label: '测试记忆', workspace: root, updatedAt: '' }],
        runTool: async (tool, args) => {
          toolCalls.push(args);
          if (args.text === 'same' || args.text === 'gate-two') {
            await new Promise((resolve) => { release = resolve; });
          }
          return '知识已写入（共享层）：k_x\n修订：1';
        },
      },
      log: () => {},
    });
    const address = await handle.start();
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { authorization: 'Bearer test-token', 'content-type': 'application/json' };
    const remember = (text, requestId) => fetch(`${base}/v1/remember`, {
      method: 'POST', headers, body: JSON.stringify({ root: memoryRoot, text, ...(requestId === undefined ? {} : { request_id: requestId }) }),
    });
    const recordDir = path.join(root, 'external-api-idempotency');
    const recordHash = crypto.createHash('sha256').update(path.resolve(memoryRoot)).digest('hex').slice(0, 32);
    const recordFile = path.join(recordDir, `${recordHash}.json`);
    const fingerprint = (text, category = 'project_facts', tags = [], url = '', confidence = null) => crypto.createHash('sha256')
      .update(JSON.stringify({ root: memoryRoot, text, category, tags, url, confidence }))
      .digest('hex');
    const readRecord = () => JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    fs.mkdirSync(recordDir, { recursive: true });

    fs.writeFileSync(recordFile, '{broken json');
    const corrupt = await remember('损坏记录', 'corrupt-1');
    assert.equal(corrupt.status, 500);
    assert.match((await corrupt.json()).error, /request_id 记录无法解析/);
    assert.equal(toolCalls.length, 0);

    fs.writeFileSync(recordFile, '[]');
    const invalidShape = await remember('无效格式', 'format-1');
    assert.equal(invalidShape.status, 500);
    assert.match((await invalidShape.json()).error, /request_id 记录格式无效/);
    assert.equal(toolCalls.length, 0);

    fs.writeFileSync(recordFile, JSON.stringify({
      version: 1,
      entries: { 'pending-1': { at: Date.now(), fingerprint: fingerprint('挂起写入'), pending: true } },
    }));
    const pending = await remember('挂起写入', 'pending-1');
    assert.equal(pending.status, 409);
    assert.match((await pending.json()).error, /上一次请求未完成或状态未知/);
    assert.equal(toolCalls.length, 0);

    fs.writeFileSync(recordFile, JSON.stringify({
      version: 1,
      entries: {
        expired: { at: Date.now() - 25 * 60 * 60 * 1000, fingerprint: 'x' },
        invalidAt: { at: 'not-a-number', fingerprint: 'y' },
      },
    }));
    const afterExpiry = await remember('过期之后的新写入', 'new-after-expiry');
    assert.equal(afterExpiry.status, 200);
    assert.equal((await afterExpiry.json()).replayed, false);
    const pruned = readRecord();
    assert.equal(pruned.entries.expired, undefined);
    assert.equal(pruned.entries.invalidAt, undefined);
    assert.ok(pruned.entries['new-after-expiry']);
    assert.equal(toolCalls.length, 1);

    const countEntries = {};
    for (let index = 0; index < 205; index += 1) {
      countEntries[`old-${index}`] = { at: Date.now() - index * 1000, fingerprint: 'x', body: { ok: true, replayed: false } };
    }
    fs.writeFileSync(recordFile, JSON.stringify({ version: 1, entries: countEntries }));
    const trimmedCount = await remember('计数裁剪', 'trim-count');
    assert.equal(trimmedCount.status, 200);
    const countRecord = readRecord();
    assert.equal(Object.keys(countRecord.entries).length, EXTERNAL_API_IDEMPOTENCY_LIMITS.maxEntries);
    assert.equal(countRecord.entries['old-204'], undefined);
    assert.ok(countRecord.entries['trim-count']);

    const byteEntries = {};
    for (let index = 0; index < 3; index += 1) {
      byteEntries[`big-${index}`] = {
        at: Date.now() - index * 1000,
        fingerprint: 'x',
        body: { ok: true, replayed: false, text: 'x'.repeat(600_000) },
      };
    }
    fs.writeFileSync(recordFile, JSON.stringify({ version: 1, entries: byteEntries }));
    const trimmedBytes = await remember('字节裁剪', 'trim-bytes');
    assert.equal(trimmedBytes.status, 200);
    const bytesRecord = readRecord();
    assert.ok(Buffer.byteLength(`${JSON.stringify(bytesRecord)}\n`, 'utf8') <= EXTERNAL_API_IDEMPOTENCY_LIMITS.maxBytes);
    assert.ok(bytesRecord.entries['trim-bytes']);
    assert.equal(bytesRecord.entries['big-2'], undefined);
    assert.ok(bytesRecord.entries['big-0']);

    const first = remember('same', 'req-same');
    assert.equal(await waitFor(() => release !== null), true);
    const second = remember('same', 'req-same');
    await new Promise((resolve) => setTimeout(resolve, 30));
    const resolveFirst = release;
    release = null;
    resolveFirst();
    const [firstReply, secondReply] = await Promise.all([first, second]);
    assert.equal(firstReply.status, 200);
    assert.equal(secondReply.status, 200);
    const bodies = [await firstReply.json(), await secondReply.json()];
    assert.equal(bodies.filter((body) => body.replayed === true).length, 1, 'the coalesced caller is marked replayed');
    assert.equal(bodies.filter((body) => body.replayed === false).length, 1);
    const callsAfterCoalesce = toolCalls.filter((args) => args.text === 'same').length;
    assert.equal(callsAfterCoalesce, 1);
    const replay = await remember('same', 'req-same');
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).replayed, true);
    assert.equal(toolCalls.filter((args) => args.text === 'same').length, 1);

    const gated = remember('gate-two', 'req-gate-two');
    assert.equal(await waitFor(() => release !== null), true);
    const conflictingInFlight = await remember('different text', 'req-gate-two');
    assert.equal(conflictingInFlight.status, 409);
    assert.match((await conflictingInFlight.json()).error, /已用于不同的写入内容/);
    const resolveGated = release;
    release = null;
    resolveGated();
    assert.equal((await gated).status, 200);
    assert.equal(toolCalls.filter((args) => args.text === 'gate-two').length, 1);
  } finally {
    await handle?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('external API WebDAV covers depth, HEAD, binary, mime and hidden/symlink paths', async (t) => {
  const workspace = tempRoot();
  const memoryRoot = path.join(workspace, 'memory');
  let handle;
  let linkCreated = false;
  try {
    fs.mkdirSync(path.join(memoryRoot, 'sub'), { recursive: true });
    fs.mkdirSync(path.join(memoryRoot, '.git'), { recursive: true });
    fs.writeFileSync(path.join(memoryRoot, 'hello.txt'), 'hello dav');
    fs.writeFileSync(path.join(memoryRoot, 'note.md'), '# note');
    fs.writeFileSync(path.join(memoryRoot, 'data.json'), '{"token":"plain"}');
    fs.writeFileSync(path.join(memoryRoot, 'data.log'), 'log');
    fs.writeFileSync(path.join(memoryRoot, 'data.csv'), 'a,b');
    fs.writeFileSync(path.join(memoryRoot, 'data.yaml'), 'a: 1');
    fs.writeFileSync(path.join(memoryRoot, 'data.yml'), 'a: 1');
    fs.writeFileSync(path.join(memoryRoot, 'data.sql'), 'select 1');
    fs.writeFileSync(path.join(memoryRoot, 'raw.bin'), Buffer.from([0, 1, 2, 255]));
    fs.writeFileSync(path.join(memoryRoot, 'noext'), 'no extension');
    fs.writeFileSync(path.join(memoryRoot, 'sub', 'child.txt'), 'child');
    fs.writeFileSync(path.join(memoryRoot, '.git', 'config'), 'secret');
    const outside = path.join(workspace, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'leak.txt'), 'outside data');
    try {
      fs.symlinkSync(outside, path.join(memoryRoot, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
      linkCreated = true;
    } catch {
      t.diagnostic('could not create a directory link; skipping symlink visibility checks');
    }
    handle = createExternalApiServer({
      config: apiConfig({ externalApiReadToken: 'read-token' }),
      token: 'test-token',
      deps: {
        registryDir: workspace,
        root: memoryRoot,
        version: 'test',
        listRoots: () => [],
        runTool: async () => '',
      },
      log: () => {},
    });
    const address = await handle.start();
    const base = `http://127.0.0.1:${address.port}`;
    const basic = `Basic ${Buffer.from('nas:test-token').toString('base64')}`;
    const auth = { authorization: basic };

    const options = await fetch(`${base}/webdav/`, { method: 'OPTIONS' });
    assert.equal(options.status, 204);
    const noColon = `Basic ${Buffer.from('nocolon').toString('base64')}`;
    const badBasic = await fetch(`${base}/webdav/hello.txt`, { headers: { authorization: noColon } });
    assert.equal(badBasic.status, 401);
    const garbled = await fetch(`${base}/webdav/hello.txt`, { headers: { authorization: 'Basic %%%%' } });
    assert.equal(garbled.status, 401);

    const depthZero = await fetch(`${base}/webdav/`, { method: 'PROPFIND', headers: { ...auth, depth: '0' } });
    assert.equal(depthZero.status, 207);
    const depthZeroXml = await depthZero.text();
    assert.match(depthZeroXml, /<D:displayname>memory<\/D:displayname>/);
    assert.doesNotMatch(depthZeroXml, /hello\.txt/);
    const depthTwo = await fetch(`${base}/webdav/`, { method: 'PROPFIND', headers: { ...auth, depth: '2' } });
    assert.equal(depthTwo.status, 403);
    const defaultDepth = await fetch(`${base}/webdav/`, { method: 'PROPFIND', headers: auth });
    assert.equal(defaultDepth.status, 207);
    const defaultXml = await defaultDepth.text();
    assert.match(defaultXml, /hello\.txt/);
    if (linkCreated) assert.doesNotMatch(defaultXml, /linked/);

    const subListing = await fetch(`${base}/webdav/sub`, { method: 'PROPFIND', headers: { ...auth, depth: '1' } });
    assert.equal(subListing.status, 207);
    const subXml = await subListing.text();
    assert.match(subXml, /sub\/child\.txt/);
    const fileListing = await fetch(`${base}/webdav/hello.txt`, { method: 'PROPFIND', headers: { ...auth, depth: '0' } });
    assert.equal(fileListing.status, 207);
    assert.match(await fileListing.text(), /<D:resourcetype\/>/);

    const directoryGet = await fetch(`${base}/webdav/sub`, { headers: auth });
    assert.equal(directoryGet.status, 405);
    const missing = await fetch(`${base}/webdav/missing.txt`, { headers: auth });
    assert.equal(missing.status, 404);
    const badEncoding = await fetch(`${base}/webdav/%ZZ`, { headers: auth });
    assert.equal(badEncoding.status, 400);
    const nullByte = await fetch(`${base}/webdav/a%00b`, { headers: auth });
    assert.equal(nullByte.status, 400);
    const hidden = await fetch(`${base}/webdav/.git/config`, { headers: auth });
    assert.equal(hidden.status, 404);
    if (linkCreated) {
      const linked = await fetch(`${base}/webdav/linked`, { headers: auth });
      assert.equal(linked.status, 403);
      const linkedFile = await fetch(`${base}/webdav/linked/leak.txt`, { headers: auth });
      assert.equal(linkedFile.status, 403);
    }

    for (const [name, type] of [
      ['hello.txt', 'text/plain'],
      ['note.md', 'text/markdown'],
      ['data.json', 'application/json'],
      ['data.log', 'text/plain'],
      ['data.csv', 'text/plain'],
      ['data.yaml', 'text/plain'],
      ['data.yml', 'text/plain'],
      ['data.sql', 'text/plain'],
      ['raw.bin', 'application/octet-stream'],
      ['noext', 'application/octet-stream'],
    ]) {
      const reply = await fetch(`${base}/webdav/${name}`, { headers: auth });
      assert.equal(reply.status, 200, name);
      assert.match(reply.headers.get('content-type') ?? '', new RegExp(type.replace('/', '\\/')), name);
      await reply.arrayBuffer();
    }
    const binary = await fetch(`${base}/webdav/raw.bin`, { headers: auth });
    assert.deepEqual(Buffer.from(await binary.arrayBuffer()), Buffer.from([0, 1, 2, 255]));

    const headText = await fetch(`${base}/webdav/hello.txt`, { method: 'HEAD', headers: auth });
    assert.equal(headText.status, 200);
    assert.equal(await headText.text(), '');
    const headBinary = await fetch(`${base}/webdav/raw.bin`, { method: 'HEAD', headers: auth });
    assert.equal(headBinary.status, 200);
    assert.equal(await headBinary.text(), '');
    const headJson = await fetch(`${base}/webdav/data.json`, { method: 'HEAD', headers: auth });
    assert.equal(headJson.status, 200);
    assert.equal(await headJson.text(), '');
  } finally {
    await handle?.stop();
    if (linkCreated) {
      try { fs.rmdirSync(path.join(memoryRoot, 'linked')); } catch { /* junction may already be gone */ }
    }
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('WebDAV without a fixed root returns 503', async () => {
  const root = tempRoot();
  let handle;
  try {
    handle = createExternalApiServer({
      config: apiConfig(),
      token: 'test-token',
      deps: { registryDir: root, root: '', listRoots: () => [], runTool: async () => '' },
      log: () => {},
    });
    const address = await handle.start();
    const response = await fetch(`http://127.0.0.1:${address.port}/webdav/`, {
      method: 'PROPFIND', headers: { authorization: 'Bearer test-token' },
    });
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /固定 root 配置/);
  } finally {
    await handle?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---- relation-discovery ------------------------------------------------------

function relationDoc(docId, text, category = 'project_facts', tags = [], updatedAt = '') {
  return { doc_id: docId, text, category, tags, updated_at: updatedAt };
}

function jsonReply(value) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

test('lexical discovery normalizes options and reports an unsupported store', async () => {
  let received = null;
  const store = {
    discoverRelations(options) {
      received = options;
      return { candidates: [{ from: 'doc:a', to: 'doc:b' }] };
    },
  };
  const unknownMethod = await discoverRelationsForStore(store, {}, {
    method: 'not-a-method', limit: 999, category: '  ui_facts  ', minScore: 5,
  });
  assert.deepEqual(unknownMethod, {
    ok: true, method: 'lexical', candidates: [{ from: 'doc:a', to: 'doc:b' }], note: '',
  });
  assert.deepEqual(received, { limit: 50, category: 'ui_facts', minScore: 1 });

  await discoverRelationsForStore(store, {}, {});
  assert.deepEqual(received, { limit: 20 });
  await discoverRelationsForStore(store, {}, { limit: 0, minScore: Number.NaN, category: 42 });
  assert.deepEqual(received, { limit: 1 });
  await discoverRelationsForStore(store, {}, { limit: 2.5 });
  assert.deepEqual(received, { limit: 20 });

  const empty = await discoverRelationsForStore({ discoverRelations: () => ({}) }, {}, {});
  assert.deepEqual(empty.candidates, []);
  const unsupported = await discoverRelationsForStore({}, {}, {});
  assert.equal(unsupported.ok, false);
  assert.match(unsupported.error, /不支持关系发现/);
});

test('relation helper pure functions cover empty, invalid and reversed pairs', () => {
  const { cosine, selectDocs, explicitDocPairs } = __relationDiscoveryTest;
  assert.equal(cosine([], []), 0);
  assert.equal(cosine([1, 2], [0, 0]), 0);
  assert.equal(cosine([0, 0], [1, 2]), 0);
  assert.equal(cosine([1, Number.NaN, 2], [2, 2, 2]), cosine([1, 2], [2, 2]));
  assert.equal(cosine([1, 0], [1, 0, 0]), 1);

  const docs = [
    relationDoc('a', '文本', 'project_facts', []),
    relationDoc('b', '  ', 'project_facts', ['标签']),
    relationDoc('c', '', 'ui_facts', []),
    { doc_id: 5, text: 'x', category: 'project_facts' },
    null,
  ];
  assert.deepEqual(selectDocs(docs, '').map((doc) => doc.doc_id), ['a', 'b']);
  assert.deepEqual(selectDocs(docs, ' ui_facts ').map((doc) => doc.doc_id), []);
  assert.deepEqual(selectDocs(docs, 'project_facts').map((doc) => doc.doc_id), ['a', 'b']);

  const pairs = explicitDocPairs([
    { from: 'doc:a', to: 'doc:b' },
    { from: 'doc:b', to: 'doc:a' },
    { from: 'doc:a', to: 'concept:x' },
    null,
    { from: 'doc:z', to: 'doc:c' },
  ]);
  assert.equal(pairs.size, 2);
  assert.equal(pairs.has('a\u0000b'), true);
  assert.equal(pairs.has('c\u0000z'), true);
});

test('embedding discovery covers thresholds, explicit-pair exclusion and embed errors', async () => {
  const docs = [
    relationDoc('a', '机械传动', 'project_facts', ['机械']),
    relationDoc('b', '机械齿轮', 'project_facts', ['机械']),
    relationDoc('c', '', 'project_facts', ['只有标签']),
    relationDoc('d', '界面按钮颜色', 'ui_facts', []),
  ];
  const storeWith = (rows, relations = []) => ({
    documents: () => rows,
    graphData: () => ({ concepts: [], relations }),
  });

  const tooFew = await discoverRelationsForStore(storeWith([docs[0]]), {}, { method: 'embedding' });
  assert.equal(tooFew.ok, true);
  assert.deepEqual(tooFew.candidates, []);
  assert.match(tooFew.note, /少于两篇/);

  let fetchCalls = 0;
  const failingFetch = async () => { fetchCalls += 1; throw new Error('endpoint down'); };
  const failed = await discoverRelationsForStore(storeWith(docs), normalizeConfig({
    externalEmbedBaseUrl: 'http://embed.invalid', externalEmbedModel: 'embed-test', externalTimeoutMs: 500,
  }), { method: 'embedding', fetchImpl: failingFetch });
  assert.equal(failed.ok, false);
  assert.equal(fetchCalls > 0, true);
  assert.ok(failed.error.length > 0);

  const wrongCount = await discoverRelationsForStore(storeWith(docs), normalizeConfig({
    externalEmbedBaseUrl: 'http://embed.invalid', externalEmbedModel: 'embed-test', externalTimeoutMs: 500,
  }), { method: 'embedding', fetchImpl: async () => jsonReply({ data: [{ index: 0, embedding: [1, 0] }] }) });
  assert.equal(wrongCount.ok, false);
  assert.match(wrongCount.error, /向量|embeddings/);

  const config = normalizeConfig({
    externalEmbedBaseUrl: 'http://embed.invalid',
    externalEmbedModel: 'embed-test',
    externalTimeoutMs: 500,
  });
  const fetchImpl = async (url, init) => {
    if (!String(url).includes('/embeddings')) throw new Error(`unexpected URL ${url}`);
    const body = JSON.parse(String(init?.body ?? '{}'));
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    return jsonReply({
      data: inputs.map((input, index) => ({
        index,
        embedding: String(input).includes('机械') ? [1, 0, 0] : [0, 1, 0],
      })),
    });
  };
  const many = await discoverRelationsForStore(storeWith(docs), config, {
    method: 'embedding', limit: 10, minScore: 0.5, fetchImpl,
  });
  assert.equal(many.ok, true, many.error);
  assert.equal(many.candidates.length, 2, 'the mechanical pair and the tag-only/interface pair are similar');
  assert.equal(many.candidates[0].type, 'related_to');
  assert.equal(many.candidates[0].source, 'auto');
  assert.equal(many.candidates[0].verified, false);
  assert.match(many.candidates[0].evidence[0], /余弦相似度/);
  assert.deepEqual(many.candidates.map((row) => row.from).every((from) => from.startsWith('doc:')), true);
  const limited = await discoverRelationsForStore(storeWith(docs), config, {
    method: 'embedding', limit: 1, minScore: 0.5, fetchImpl,
  });
  assert.equal(limited.candidates.length, 1);
  const excluded = await discoverRelationsForStore(storeWith(docs, [
    { from: 'doc:b', to: 'doc:a', type: 'mentions' },
  ]), config, { method: 'embedding', limit: 10, minScore: 0.5, fetchImpl });
  assert.equal(excluded.ok, true, excluded.error);
  assert.equal(excluded.candidates.some((row) => (row.from === 'doc:b' && row.to === 'doc:a') || (row.from === 'doc:a' && row.to === 'doc:b')), false);

  const noGraph = await discoverRelationsForStore({
    documents: () => docs.slice(0, 2),
  }, config, { method: 'embedding', limit: 5, minScore: 0.99, fetchImpl });
  assert.equal(noGraph.ok, true, noGraph.error);
  assert.equal(noGraph.candidates.length, 1);
});

test('LLM discovery validates endpoints, parse fallbacks, minScore and symmetric edges', async () => {
  const docs = [
    relationDoc('a', '机械负载影响电气驱动', 'project_facts', ['机械'], '2026-01-03'),
    relationDoc('b', '电气驱动匹配机械负载', 'project_facts', ['电气'], '2026-01-02'),
    relationDoc('c', '相关条目', 'project_facts', [], '2026-01-01'),
  ];
  const config = normalizeConfig({
    externalBaseUrl: 'http://chat.invalid',
    externalModel: 'chat-test',
    externalTimeoutMs: 500,
  });
  const chatFetch = (content) => async () => jsonReply({
    choices: [{ message: { content } }],
  });
  const storeWith = (rows, relations = []) => ({
    documents: () => rows,
    graphData: () => ({ concepts: [], relations }),
  });

  const tooFew = await discoverRelationsForStore(storeWith([docs[0]]), config, { method: 'llm' });
  assert.equal(tooFew.ok, true);
  assert.match(tooFew.note, /少于两篇/);
  const missingGraph = await discoverRelationsForStore({
    documents: () => docs.slice(0, 2),
    graphData: () => ({ concepts: [] }),
  }, config, { method: 'llm', fetchImpl: chatFetch('[]') });
  assert.equal(missingGraph.ok, true);

  const failed = await discoverRelationsForStore(storeWith(docs), config, {
    method: 'llm', fetchImpl: async () => new Response('down', { status: 500 }),
  });
  assert.equal(failed.ok, false);
  assert.ok(failed.error.length > 0);

  const bracketFallback = await discoverRelationsForStore(storeWith(docs), config, {
    method: 'llm',
    fetchImpl: chatFetch('结果如下：\n[{"from":"doc:a","to":"doc:b","type":"related_to","confidence":0.9}]'),
  });
  assert.equal(bracketFallback.ok, true, bracketFallback.error);
  assert.equal(bracketFallback.candidates.length, 1);
  const symmetricExisting = await discoverRelationsForStore(storeWith(docs, [
    { from: 'doc:b', to: 'doc:a', type: 'related_to' },
  ]), config, {
    method: 'llm',
    fetchImpl: chatFetch('[{"from":"doc:a","to":"doc:b","type":"related_to","confidence":0.9},{"from":"doc:a","to":"doc:b","type":"part_of","confidence":0.9}]'),
  });
  assert.deepEqual(symmetricExisting.candidates.map((row) => row.type), ['part_of']);

  const wrapped = await discoverRelationsForStore(storeWith(docs), config, {
    method: 'llm',
    fetchImpl: chatFetch('```json\n{"relations":[{"from":"a","to":"b","type":"part_of","confidence":0.8}]}\n```'),
  });
  assert.equal(wrapped.ok, true, wrapped.error);
  assert.equal(wrapped.candidates.length, 1);
  assert.equal(wrapped.candidates[0].from, 'doc:a');
  assert.equal(wrapped.candidates[0].to, 'doc:b');
  assert.equal(wrapped.candidates[0].type, 'part_of');

  const clamped = await discoverRelationsForStore(storeWith(docs), config, {
    method: 'llm',
    fetchImpl: chatFetch('```json\n[{"from":"doc:a","to":"doc:b","type":"sibling_of","confidence":2}]\n```'),
  });
  assert.equal(clamped.candidates.length, 1);
  assert.ok(clamped.candidates[0].weight > 0 && clamped.candidates[0].weight <= 1);
  assert.match(clamped.candidates[0].evidence[0], /LLM 抽取/);

  const invalidReplies = [
    'not json at all',
    '[not valid json]',
    '{"notRelations": true}',
    '[]',
  ];
  for (const content of invalidReplies) {
    const reply = await discoverRelationsForStore(storeWith(docs), config, { method: 'llm', fetchImpl: chatFetch(content) });
    assert.equal(reply.ok, true, `${content} ${reply.error ?? ''}`);
    assert.deepEqual(reply.candidates, []);
  }

  const rows = [
    null,
    'row',
    { from: 'doc:a' },
    { from: 'doc:a', to: 'concept:   ' },
    { from: 'doc:a', to: `concept:${'长'.repeat(61)}` },
    { from: 'doc:a', to: 'doc:invented' },
    { from: 'a', to: 'a' },
    { from: 'doc:a', to: 'doc:b', type: 'not-a-type' },
    { from: 'doc:a', to: 'doc:b', type: 123 },
    { from: 'doc:a', to: 'doc:b', type: 'related_to', confidence: 0.1, evidence: 'too weak' },
    { from: 'doc:a', to: 'doc:b', type: 'related_to', confidence: 0.9, evidence: [' ', '重复候选'] },
    { from: 'doc:a', to: 'doc:b', type: 'sibling_of', confidence: 0.9, evidence: Array.from({ length: 7 }, (_, index) => `e${index}`) },
    { from: 'doc:a', to: 'concept:机械', type: 'depends_on', confidence: 0.7, evidence: '文本依据' },
    { from: 'concept:机械', to: 'doc:b', type: 'causes', confidence: 0.8, evidence: [1, null, '有效'] },
    { from: 'doc:a', to: 'doc:c', type: 'related_to', confidence: 'high' },
  ];
  const mixed = await discoverRelationsForStore(storeWith(docs), config, {
    method: 'llm', minScore: 0.5, limit: 10, fetchImpl: chatFetch(JSON.stringify(rows)),
  });
  assert.equal(mixed.ok, true, mixed.error);
  assert.equal(mixed.candidates.length, 5);
  const relatedAB = mixed.candidates.find((row) => row.type === 'related_to' && row.to_doc_id === 'b');
  assert.ok(relatedAB);
  assert.equal(relatedAB.from_doc_id, 'a');
  assert.ok(relatedAB.weight > 0);
  assert.match(relatedAB.evidence[0], /LLM 抽取（置信度 0\.50）/);
  const byType = Object.fromEntries(mixed.candidates.map((row) => [row.type, row]));
  assert.deepEqual(byType.sibling_of.evidence, ['e0', 'e1', 'e2', 'e3', 'e4']);
  assert.deepEqual(byType.depends_on.evidence, ['文本依据']);
  assert.equal(byType.depends_on.to_label, '概念：机械');
  assert.equal(byType.depends_on.from_label.startsWith('a：'), true);
  assert.deepEqual(byType.causes.evidence, ['1', '有效']);
  assert.equal(byType.causes.from_doc_id, '');
  assert.equal('c' in Object.fromEntries(mixed.candidates.map((row) => [row.to_doc_id, true])), true);

  const capped = await discoverRelationsForStore(storeWith(docs), config, {
    method: 'llm',
    limit: 1,
    fetchImpl: chatFetch(JSON.stringify([
      { from: 'doc:a', to: 'doc:b', type: 'related_to', confidence: 0.9 },
      { from: 'doc:b', to: 'doc:c', type: 'related_to', confidence: 0.9 },
    ])),
  });
  assert.equal(capped.candidates.length, 1);

  const manyDocs = Array.from({ length: 25 }, (_, index) => relationDoc(
    `d${index}`, index === 0 ? '' : `内容 ${index}`, index % 2 === 0 ? 'project_facts' : 'ui_facts',
    index === 0 ? ['有标签无正文'] : [], index === 0 ? undefined : `2026-01-${String((index % 28) + 1).padStart(2, '0')}`,
  )).map((doc, index) => (index === 0 ? { ...doc, updated_at: undefined } : doc));
  const noted = await discoverRelationsForStore(storeWith(manyDocs), config, {
    method: 'llm', fetchImpl: chatFetch('[]'),
  });
  assert.equal(noted.ok, true, noted.error);
  assert.match(noted.note, /当前范围有 25 篇知识，本次只抽取最近 24 篇/);
  assert.deepEqual(noted.candidates, []);
});

// ---- store-knowledge validation and fallback branches ------------------------

test('store remember confirms explicit-id and near-duplicate value updates', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    store.remember({
      doc_id: 'port_fact',
      text: '服务监听的端口是 8080',
      category: 'project_facts',
      source: 'user',
      provenance: 'user',
      verified: true,
    }, { confirm: true });
    const blockedExplicit = store.remember({ doc_id: 'port_fact', text: '服务监听的端口是 8081', category: 'project_facts' });
    assert.equal(blockedExplicit.needs_confirm, true);
    assert.equal(blockedExplicit.kind, 'update');
    assert.equal(blockedExplicit.conflicts[0].doc_id, 'port_fact');
    assert.equal(store.documents().find((doc) => doc.doc_id === 'port_fact').text, '服务监听的端口是 8080');
    const confirmedExplicit = store.remember({ doc_id: 'port_fact', text: '服务监听的端口是 8081', category: 'project_facts' }, { confirm: true });
    assert.equal(confirmedExplicit.doc_id, 'port_fact');
    assert.equal(confirmedExplicit.text, '服务监听的端口是 8081');
    assert.ok(Array.isArray(confirmedExplicit.changes) && confirmedExplicit.changes.length > 0);
    assert.equal(confirmedExplicit.merged, true);

    const longText = '发布窗口的证书生命周期是短生命周期，过期前轮换；这是发布流程的一部分，所有发布都必须按此执行，发布负责人需要在发布前检查证书状态并在发布记录里留下检查结果，任何例外都要经过审批。';
    const first = store.remember({
      text: longText, category: 'project_facts', source: 'user-confirmed', provenance: 'user', verified: true,
    }, { confirm: true });
    const blockedDuplicate = store.remember({
      text: longText.replace('短生命周期', '长生命周期'),
      category: 'project_facts', source: 'mcp', provenance: 'model', verified: false,
    });
    assert.equal(blockedDuplicate.needs_confirm, true);
    assert.equal(blockedDuplicate.kind, 'update');
    assert.equal(blockedDuplicate.conflicts[0].doc_id, first.doc_id);
    assert.equal(blockedDuplicate.conflicts[0].change.kind, 'text');
    assert.equal(store.documents().find((doc) => doc.doc_id === first.doc_id).text, longText);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('store edit, verify and forget cover invalid, ambiguous and prefix paths', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    for (const [id, text] of [['alpha-one', '第一份可编辑的知识'], ['alpha-two', '第二份可编辑的知识'], ['beta-one', '另一份知识']]) {
      store.remember({ doc_id: id, text, category: 'project_facts', source: 'user-confirmed', provenance: 'user', verified: true }, { confirm: true });
    }
    assert.equal(store.editKnowledge('', { text: 'x' }).reason, '需要 doc_id');
    assert.equal(store.editKnowledge('beta-one', { text: '   ' }).reason, 'text 不能为空');
    assert.match(store.editKnowledge('missing', { text: 'x' }).reason, /未找到知识/);
    assert.match(store.editKnowledge('alpha', { text: 'x' }).reason, /命中 2 篇/);
    assert.match(store.editKnowledge('beta-one', { text: 'x', category: 'not-a-category' }).reason, /未知分类/);
    const edited = store.editKnowledge('beta-one', { text: '改写后的知识', category: 'ui_facts' });
    assert.equal(edited.edited, true);
    assert.equal(edited.verified, true);
    assert.equal(edited.category, 'ui_facts');
    assert.equal(edited.text, '改写后的知识');

    assert.equal(store.unverifyKnowledge('').reason, '需要 doc_id');
    assert.match(store.unverifyKnowledge('missing').reason, /未找到唯一知识/);
    assert.match(store.unverifyKnowledge('alpha-one').reason, /不是通过面板确认写入/);
    const undone = store.unverifyKnowledge('beta-one');
    assert.equal(undone.undone, true);
    assert.equal(undone.verified, false);
    assert.equal(store.documents().find((doc) => doc.doc_id === 'beta-one').source, 'user-confirmed');
    assert.match(store.unverifyKnowledge('beta-one').reason, /不是通过面板确认写入/);

    assert.equal(store.forgetKnowledge('').reason, '需要 doc_id');
    assert.match(store.forgetKnowledge('missing').reason, /未找到知识/);
    assert.match(store.forgetKnowledge('alpha').reason, /命中 2 篇/);
    assert.deepEqual(store.forgetKnowledge('alpha-one'), { deleted: true, doc_id: 'alpha-one' });
    assert.equal(store.documents().filter((doc) => doc.doc_id === 'alpha-one').length, 0);
    assert.deepEqual(store.forgetKnowledge(store.documents().find((doc) => doc.doc_id === 'alpha-two').doc_id), { deleted: true, doc_id: 'alpha-two' });
    assert.equal(store.documents().some((doc) => doc.doc_id === 'alpha-two'), false);

    const stats = store.knowledgeStats();
    const statsAgain = store.knowledgeStats();
    assert.deepEqual(statsAgain, stats);
    assert.deepEqual(stats.documents, store.documents().length);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('store incidents and usage logs cover optional fields and foreign-id pruning', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    assert.throws(() => store.recordIncident({}), /incident 需要 title/);
    const incident = store.recordIncident({
      title: '部署失败', severity: 'high', status: 'resolved', occurred_at: '2026-01-01T00:00:00.000Z',
      what_happened: '发布卡住', impact: '服务不可用', tags: ['deploy', 7, '  ', 'incident'], source: 'ci', doc_id: 'inc_one',
    });
    assert.equal(incident.doc_id, 'inc_one');
    assert.equal(incident.category, 'incidents');
    assert.match(incident.text, /^\[事故\] 部署失败：发生了什么：发布卡住；影响：服务不可用/);
    assert.match(incident.text, /严重度：high；状态：resolved；发生时间：2026-01-01T00:00:00.000Z/);
    assert.equal(incident.tags.includes('deploy'), true);
    assert.equal(incident.tags.includes('7'), true);
    assert.equal(incident.confidence, 0.55);
    assert.equal(incident.provenance, 'model');
    assert.equal(incident.verified, false);
    const defaulted = store.recordIncident({ title: '轻微事故' });
    assert.match(defaulted.text, /严重度：medium；状态：open；发生时间：/);
    assert.equal(defaulted.tags.includes('medium'), true);
    assert.equal(defaulted.tags.includes('open'), true);

    const docId = incident.doc_id;
    await store.recordKnowledgeUsage([]);
    await store.recordKnowledgeUsage('');
    await store.recordKnowledgeUsage('missing-doc');
    assert.deepEqual(store.knowledgeUsage(), {});
    await store.recordKnowledgeUsage(docId, { at: '2026-01-02T00:00:00.000Z' });
    assert.equal(store.knowledgeUsage()[docId].count, 1);
    assert.equal(store.knowledgeUsage()[docId].at, '2026-01-02T00:00:00.000Z');
    await store.recordKnowledgeUsage([docId, null, 'missing-doc'], { at: '2026-01-03T00:00:00.000Z' });
    const usage = store.knowledgeUsage()[docId];
    assert.equal(usage.count, 2);
    assert.equal(usage.first, '2026-01-02T00:00:00.000Z');
    assert.equal(usage.at, '2026-01-03T00:00:00.000Z');
    assert.equal(store.knowledgeWeights()[docId] > 0, true);
    assert.equal(store.knowledgeWeight(docId) > 0, true);

    const raw = JSON.parse(fs.readFileSync(store.knowledgeUsageFile, 'utf8'));
    raw.docs.foreign_doc = { first: '2026-01-01T00:00:00.000Z', at: '2026-01-01T00:00:00.000Z', count: 9 };
    fs.writeFileSync(store.knowledgeUsageFile, JSON.stringify(raw));
    const pruned = store.knowledgeUsage();
    assert.equal('foreign_doc' in pruned, false);
    assert.equal(pruned[docId].count, 2);
    const rewritten = JSON.parse(fs.readFileSync(store.knowledgeUsageFile, 'utf8'));
    assert.equal('foreign_doc' in rewritten.docs, false);
    assert.equal('foreign_doc' in rewritten.docs, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('store knowledge file paths keep case-distinct ids apart', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    store.remember({ doc_id: 'CaseId', text: '大小写不同的第一条知识', category: 'project_facts' }, { confirm: true });
    const beforeSecond = store.knowledgeFilePath('caseid');
    assert.notEqual(beforeSecond, store.knowledgeFilePath('CaseId'));
    store.remember({ doc_id: 'caseid', text: '大小写不同的第二条知识', category: 'project_facts' }, { confirm: true });
    assert.notEqual(store.knowledgeFilePath('CaseId'), store.knowledgeFilePath('caseid'));
    const docs = store.documents();
    assert.equal(docs.some((doc) => doc.doc_id === 'CaseId' && doc.text === '大小写不同的第一条知识'), true);
    assert.equal(docs.some((doc) => doc.doc_id === 'caseid' && doc.text === '大小写不同的第二条知识'), true);
    assert.equal(store.knowledgeFilePath('unknown').endsWith(path.join('knowledge', 'unknown.json')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
