import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { MemoryStore } from '../lib/store.js';
import { MemoryScopes, sessionKey } from '../lib/scopes.js';
import { embed, normalizeExternal, parseEmbeddingResponse, parseRerankResponse, probe } from '../lib/external.js';
import { classifyRecord } from '../lib/external-ops.js';
import { buildRagIndex, embeddingIdentity, ragCandidates, ragManifestPath, ragModeStatus, ragModelStatus, ragStats, readRagIndex, readRagIndexAsync, sameEmbeddingSpace, textHash } from '../lib/rag.js';
import { ragIndexPayload } from '../lib/export.js';
import { AUTO_INDEX_RETRY_MS, cancelRagRefresh, flushRagRefresh, retryDelayFor, scheduleLocalRagRefresh } from '../lib/rag-auto.js';
import { fts5Available, sqliteAvailable } from '../lib/knowledge-sqlite.js';
import { categoryOf, formatSqlResult, isSafeSelect, parseCountToken, routeKnowledgeQuery, runSqlQuery, translateToSql } from '../lib/knowledge-query.js';
import { applyDisclosure, buildIndex, configureLibraryCache, __retrievalCacheStats, RRF_K, reciprocalRankFusion, search, snippetOf, tokenize } from '../lib/retrieval.js';
import { RETRIEVAL_DEFAULTS } from '../lib/retrieval-defaults.js';
import { detectPolarityConflicts, isPolarQuery } from '../lib/polarity.js';
import { contentCoverageOf, queryVariants, shouldPreferLocalQuery } from '../lib/query-understanding.js';
import { collectEpisodeHits } from '../lib/episode-hits.js';
import { readRouteMisroutes } from '../lib/route-journal.js';
import { buildUiState } from '../lib/ui-state.js';

import { materialChange } from '../lib/knowledge.js';
import { apply, createTools, normalizeConfig, searchWithRag } from '../index.js';
import { validateConfig } from '../lib/config.js';
import { __normalizedAcrossStores } from '../lib/tools.js';
import { localRrfRows } from '../lib/tool-core.js';
import { effectivePluginConfig, isOwnedEngineBase, retrievalModeFor, routedKey } from '../lib/model-routing.js';
import { engines } from '../lib/local-engine-base.js';
import { rankChannelWithPriors } from '../lib/retrieval-orchestrator.js';
import { clearRetrievalMode, freezeRetrievalMode, retrievalModeForSession } from '../lib/retrieval-session.js';
import { tempRoot, restoreDshHome, localExternal, fakeExec } from './helpers.mjs';

test('retrieval entry points share one user-visible default profile', () => {
  const docs = Array.from({ length: 7 }, (_, index) => ({
    doc_id: `d${index}`,
    category: 'errors_fixes',
    text: 'alpha beta',
    provenance: 'user',
    confidence: 0.9,
    verified: true,
  }));
  // The bare API, the tool path and the store path must all start on BM25 and
  // the same result window; the library used to default to hybrid and a
  // recency weight of 0 while the product default was BM25/0.35.
  assert.equal(RETRIEVAL_DEFAULTS.mode, 'bm25');
  assert.equal(RETRIEVAL_DEFAULTS.route, 'auto');
  assert.equal(RETRIEVAL_DEFAULTS.topK, 5);
  assert.equal(RETRIEVAL_DEFAULTS.recencyWeight, 0.35);
  assert.deepEqual(
    search(docs, 'alpha').map((hit) => hit.doc_id),
    search(docs, 'alpha', { mode: 'bm25' }).map((hit) => hit.doc_id),
  );
  assert.equal(search(docs, 'alpha').length, RETRIEVAL_DEFAULTS.topK);

  const store = new MemoryStore(tempRoot()).init();
  assert.equal(store.defaultTopK, RETRIEVAL_DEFAULTS.topK);
  assert.equal(store.recencyWeight, RETRIEVAL_DEFAULTS.recencyWeight);
  assert.equal(store.recencyWindowHours, RETRIEVAL_DEFAULTS.recencyWindowHours);
  assert.equal(store.recencyGapFill, RETRIEVAL_DEFAULTS.recencyGapFill);
  store.remember({ doc_id: 'k_alpha', text: 'alpha beta', category: 'errors_fixes' });
  assert.deepEqual(
    store.search('alpha').map((hit) => hit.doc_id),
    store.search('alpha', { mode: 'bm25' }).map((hit) => hit.doc_id),
  );

  const config = normalizeConfig({});
  assert.equal(config.defaultTopK, RETRIEVAL_DEFAULTS.topK);
  assert.equal(config.recencyWeight, RETRIEVAL_DEFAULTS.recencyWeight);
  assert.equal(config.recencyGapFill, RETRIEVAL_DEFAULTS.recencyGapFill);
});

test('knowledge text over the record budget is clipped, not rejected', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root, { maxContentChars: 3000 });
    const written = store.remember({
      doc_id: 'k_long_record',
      text: `长记录开头。${'证据'.repeat(2000)}`,
      category: 'errors_fixes',
    });
    assert.equal(written.doc_id, 'k_long_record');
    assert.ok(written.text.length <= 3000, `length=${written.text.length}`);
    assert.match(written.text, /已截断，原 \d+ 字符/);
    assert.match(store.documents().find((doc) => doc.doc_id === 'k_long_record')?.text ?? '', /已截断/);
    const staged = store.stage({ content: `长记录开头。${'证据'.repeat(2000)}`, kind: 'action' });
    assert.ok(staged.content.length <= 3000, `staged=${staged.content.length}`);
    assert.match(staged.content, /已截断，原 \d+ 字符/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('tokenizer folds accents so unaccented queries still match', () => {
  assert.ok(tokenize('café').includes('cafe'));
  assert.deepEqual(tokenize('CAFÉ'), tokenize('cafe'));
  const hits = search(
    [{ doc_id: 'accent', text: 'Le café est ouvert' }],
    'cafe',
  );
  assert.equal(hits[0]?.doc_id, 'accent');
});

test('tokenizer folds fullwidth digits and canonicalizes leading zeros', () => {
  assert.ok(tokenize('２０２６年１２月０７日').includes('2026'));
  assert.ok(tokenize('2026-12-07').includes('7'));
  assert.ok(tokenize('版本 07').includes('7'));

  const dateHits = search(
    [{ doc_id: 'a', text: '交付日期 2026-12-07' }],
    '2026年12月7日',
  );
  assert.equal(dateHits[0]?.doc_id, 'a');
  const versionHits = search(
    [{ doc_id: 'b', text: '当前版本 07' }],
    '当前版本 7',
  );
  assert.equal(versionHits[0]?.doc_id, 'b');
});

test('retrieval cache modes select the same result set', () => {
  const docs = [
    { doc_id: 'a', category: 'ui_facts', text: '网关超时需要重试', updated_at: '2026-01-01T00:00:00Z' },
    { doc_id: 'b', category: 'ui_facts', text: '设置页面有通知开关', updated_at: '2026-01-02T00:00:00Z' },
  ];
  const auto = search(docs, '网关超时', { mode: 'hybrid', cacheMode: 'auto' });
  const library = search(docs, '网关超时', { mode: 'hybrid', cacheMode: 'library' });
  const document = search(docs, '网关超时', { mode: 'hybrid', cacheMode: 'document' });
  assert.deepEqual(auto.map((hit) => hit.doc_id), library.map((hit) => hit.doc_id));
  assert.deepEqual(auto.map((hit) => hit.doc_id), document.map((hit) => hit.doc_id));
});

test('the retrieval cache key uses revision, not the text length', () => {
  const stamp = '2026-01-01T00:00:00Z';
  const before = [{
    doc_id: 'docversion-same', category: 'ui_facts', text: '网关超时是三十秒', updated_at: stamp, revision: 1,
  }];
  const after = [{
    doc_id: 'docversion-same', category: 'ui_facts', text: '网关重试是三十秒', updated_at: stamp, revision: 2,
  }];
  assert.equal(before[0].text.length, after[0].text.length);
  assert.equal(search(before, '超时', { mode: 'bm25' }).length, 1);
  // Same id, same timestamp, same length: only revision tells them apart. A
  // stale key would reuse the first document's tokens and miss "重试".
  assert.equal(search(after, '重试', { mode: 'bm25' }).length, 1);
  assert.equal(search(after, '超时', { mode: 'bm25' }).length, 0);
});

test('the retrieval cache key includes the body, not only metadata', () => {
  const stamp = '2026-01-01T00:00:00Z';
  const scope = '/root/docversion-body';
  const alpha = [{
    doc_id: 'docversion-body', category: 'ui_facts', text: '网关超时处理', updated_at: stamp, revision: 1,
  }];
  const beta = [{
    doc_id: 'docversion-body', category: 'ui_facts', text: '缓存失效回退', updated_at: stamp, revision: 1,
  }];
  assert.equal(alpha[0].text.length, beta[0].text.length);
  assert.deepEqual(search(alpha, '超时', { mode: 'bm25', cacheScope: scope }).map((hit) => hit.doc_id), ['docversion-body']);
  // Same id, timestamp and revision: only the body distinguishes these. The
  // old version key reused alpha's postings and kept returning alpha.
  assert.deepEqual(search(beta, '缓存', { mode: 'bm25', cacheScope: scope }).map((hit) => hit.doc_id), ['docversion-body']);
  assert.deepEqual(search(beta, '超时', { mode: 'bm25', cacheScope: scope }), []);
});

test('the retrieval index updates incrementally on rewrite, delete and add', () => {
  const stamp = '2026-01-01T00:00:00Z';
  const a = { doc_id: 'inc-a', category: 'ui_facts', text: '网关超时重试三次', updated_at: stamp, revision: 1 };
  const b = { doc_id: 'inc-b', category: 'ui_facts', text: '设置页通知开关', updated_at: stamp, revision: 1 };
  assert.deepEqual(search([a, b], '超时', { mode: 'bm25' }).map((hit) => hit.doc_id), ['inc-a']);

  // Rewrite: old postings are removed, new text is searchable, BM25 stats move
  // with the document (a stale `lengths`/`avgLength` would skew scoring).
  const a2 = { ...a, text: '缓存失效重试三次', revision: 2 };
  assert.deepEqual(search([a2, b], '超时', { mode: 'bm25' }), []);
  assert.deepEqual(search([a2, b], '缓存', { mode: 'bm25' }).map((hit) => hit.doc_id), ['inc-a']);

  // Delete: nothing stale remains in postings or lengths.
  assert.deepEqual(search([b], '缓存', { mode: 'bm25' }), []);
  assert.deepEqual(search([b], '通知', { mode: 'bm25' }).map((hit) => hit.doc_id), ['inc-b']);

  // Add back: the same cache entry picks up a new document.
  const a3 = { ...a, revision: 3 };
  assert.deepEqual(search([a3, b], '超时', { mode: 'bm25' }).map((hit) => hit.doc_id), ['inc-a']);
  // `document` mode shares the incremental index; only the library vector map
  // is skipped, so results stay identical after all of the above.
  assert.deepEqual(search([a3, b], '超时', { mode: 'bm25', cacheMode: 'document' }).map((hit) => hit.doc_id), ['inc-a']);
});

test('per-document retrieval caches are scoped per store', () => {
  const stamp = '2026-01-01T00:00:00Z';
  const inA = [{
    doc_id: 'same-id', category: 'ui_facts', text: 'alpha gateway timeout', updated_at: stamp, revision: 1,
  }];
  const inB = [{
    doc_id: 'same-id', category: 'ui_facts', text: 'beta retry budget', updated_at: stamp, revision: 1,
  }];
  // Warm every channel's cache from store A.
  assert.deepEqual(
    search(inA, 'alpha', { mode: 'hybrid', cacheScope: '/root/scope-a' }).map((hit) => hit.doc_id),
    ['same-id'],
  );
  // Same id/timestamp/revision but different text in store B: its own token and
  // vector caches must not reuse A's. A stale key makes this B query miss.
  assert.deepEqual(
    search(inB, 'retry', { mode: 'hybrid', cacheScope: '/root/scope-b' }).map((hit) => hit.doc_id),
    ['same-id'],
  );
  assert.deepEqual(
    search(inB, 'retry', { mode: 'hybrid', cacheScope: '/root/scope-b', cacheMode: 'document' })
      .map((hit) => hit.doc_id),
    ['same-id'],
  );
  assert.equal(search(inB, 'alpha', { mode: 'hybrid', cacheScope: '/root/scope-b' }).length, 0);
});

test('hybrid keeps the keyword channel when every BM25 score ties', () => {
  // Same query term, same term frequency, same document length: BM25 cannot
  // separate these three documents.
  const docs = [
    { doc_id: 'a', category: 'ui_facts', text: 'alpha beta gamma', updated_at: '2026-01-01T00:00:00Z' },
    { doc_id: 'b', category: 'ui_facts', text: 'alpha delta epsilon', updated_at: '2026-01-02T00:00:00Z' },
    { doc_id: 'c', category: 'ui_facts', text: 'alpha zeta eta', updated_at: '2026-01-03T00:00:00Z' },
  ];
  const hybrid = search(docs, 'alpha', { mode: 'hybrid' });
  assert.equal(hybrid.length, 3);
  const bm25 = hybrid.map((hit) => hit.bm25_score);
  assert.ok(bm25.every((score) => score > 0));
  assert.equal(new Set(bm25.map((score) => score.toFixed(9))).size, 1, 'BM25 must actually tie');
  // Hybrid is rank fusion, not min-max weighting, so `max === min` cannot zero
  // the keyword channel. Every hit keeps a rank and a keyword contribution on
  // top of what a pure-vector RRF would give it.
  for (const hit of hybrid) {
    assert.ok(Number.isInteger(hit.bm25_rank), `no bm25 rank for ${hit.doc_id}`);
    assert.ok(hit.score > 0.4 / (RRF_K + hit.vector_rank), `keyword channel vanished for ${hit.doc_id}`);
  }
  assert.deepEqual(hybrid.map((hit) => hit.doc_id), ['a', 'b', 'c']);
});

test('Chinese snippets center on multi-character query terms, not the first single char', () => {
  const text = `${'无关开头。'.repeat(100)}网关超时，必须重试三次。`;
  const snippet = snippetOf(text, '网关超时', 100);
  assert.ok(snippet.startsWith('…'));
  assert.match(snippet, /网关超时/);
  assert.doesNotMatch(snippet, /^无关开头/);
});

test('applyDisclosure is idempotent on a search summary', () => {
  const long = `超时处理步骤：${'先重试再记录错误。'.repeat(80)}`;
  const summary = search([{ doc_id: 'long', category: 'errors_fixes', text: long }], '超时处理', {
    mode: 'hybrid', topK: 1,
  });
  const again = applyDisclosure(summary, '超时处理');
  assert.equal(again[0].text, summary[0].text);
  assert.equal(again[0].text_chars, long.length);
  assert.equal(again[0].text_truncated, true);
  const full = search([{ doc_id: 'long', category: 'errors_fixes', text: long }], '超时处理', {
    mode: 'hybrid', topK: 1, detail: 'full',
  });
  const disclosed = applyDisclosure(full, '超时处理');
  assert.equal(disclosed[0].text_chars, long.length);
  assert.equal(disclosed[0].text_truncated, true);
});

test('search summaries and applyDisclosure share one implementation', () => {
  const docs = [
    { doc_id: 'dedupe-one', category: 'errors_fixes', text: `超时处理步骤：${'先重试再记录错误。'.repeat(80)}` },
    { doc_id: 'dedupe-two', category: 'ui_facts', text: '网关超时是三十秒' },
  ];
  const full = search(docs, '超时处理', { mode: 'hybrid', topK: 5, detail: 'full' });
  const viaSearch = search(docs, '超时处理', { mode: 'hybrid', topK: 5 });
  const viaDisclosure = applyDisclosure(full, '超时处理');
  assert.deepEqual(viaSearch, viaDisclosure);
});

test('search and buildIndex keep one entry per doc_id when docs repeat it', () => {
  const first = { doc_id: 'dup', category: 'errors_fixes', text: 'alpha first' };
  const replacement = { doc_id: 'dup', category: 'errors_fixes', text: 'alpha replacement extra' };
  const other = { doc_id: 'other', category: 'errors_fixes', text: 'beta alpha' };
  const expected = search([replacement, other], 'alpha', { mode: 'bm25', topK: 10 });
  const duplicated = search([first, replacement, other], 'alpha', { mode: 'bm25', topK: 10 });

  // Last occurrence wins, exactly like the incremental index's `current` map.
  assert.deepEqual(duplicated.map((hit) => hit.doc_id), expected.map((hit) => hit.doc_id));
  assert.deepEqual(duplicated.map((hit) => hit.score), expected.map((hit) => hit.score));
  assert.equal(duplicated.find((hit) => hit.doc_id === 'dup').text, 'alpha replacement extra');
  assert.equal(new Set(duplicated.map((hit) => hit.doc_id)).size, 2);

  const duplicatedIndex = buildIndex([first, replacement, other]);
  assert.equal(duplicatedIndex.n, 2);
  assert.equal(duplicatedIndex.avgLength, buildIndex([replacement, other]).avgLength);

  // Hybrid: the keyword and vector channels see one row per id too.
  const hybrid = search([first, replacement, other], 'alpha', { mode: 'hybrid', topK: 10 });
  assert.equal(hybrid.filter((hit) => hit.doc_id === 'dup').length, 1);
});

test('hybrid search drops hash-collision noise with no shared tokens', () => {
  const docs = [
    { doc_id: 'collision-relevant', category: 'errors_fixes', text: '测试流程先跑单元测试再打包' },
    { doc_id: 'collision-noise', category: 'ui_facts', text: '完全无关的话题关于天气预报和烹饪' },
  ];
  // A document with no shared token still landed on a query dimension by
  // FNV-1a collision, giving cosine ~0.19 and a positive RRF contribution.
  for (const mode of ['hybrid', 'vector']) {
    const hits = search(docs, '测试', { mode, topK: 10 });
    const ids = hits.map((hit) => hit.doc_id);
    assert.ok(ids.includes('collision-relevant'), `${mode}: relevant doc missing`);
    assert.ok(!ids.includes('collision-noise'), `${mode}: collision noise entered results`);
  }
  // The single-character query is the worst case: it has exactly one vector
  // dimension, so any colliding dimension used to look like a match.
  const single = search(docs, '测', { mode: 'hybrid', topK: 10 });
  assert.deepEqual(single.map((hit) => hit.doc_id), ['collision-relevant']);
});

test('the recency channel only fires for follow-ups, never for a normal query', () => {
  const iso = (daysAgo) => new Date(Date.now() - daysAgo * 86400000).toISOString();
  const doc = (id, text, daysAgo) => ({
    doc_id: id, category: 'errors_fixes', text, updated_at: iso(daysAgo),
    confidence: 0.9, provenance: 'user', verified: true,
  });

  // The same match, once fresh and once stale: relevance ties, so a follow-up
  // that points at "what we just discussed" can rely on time.
  const tied = [doc('old', '部署脚本端口冲突', 30), doc('new', '部署脚本端口冲突', 0)];
  const normal = search(tied, '端口冲突', { mode: 'hybrid', recencyWeight: 0.35, recencyWindowHours: 72 });
  // A normal query is relevance-only: no time channel, no reordering, and no
  // 0.35/11 tax that could lift a merely-recent document over a better match.
  assert.equal(normal[0].doc_id, 'old');
  assert.equal(normal[0].recency_rank, null);
  // The same corpus with an explicit follow-up cue: now time may decide.
  const follow = search(tied, '刚才那个 端口冲突', { mode: 'hybrid', recencyWeight: 0.35, recencyWindowHours: 72 });
  assert.equal(follow[0].doc_id, 'new');
  assert.equal(follow[0].recency_rank, 1);
  const withoutRecency = search(tied, '刚才那个 端口冲突', { mode: 'hybrid', recencyWeight: 0 });
  assert.equal(withoutRecency[0].doc_id, 'old');
  assert.equal(withoutRecency[0].recency_rank, null);
  // The zero-model path defaults to bm25, so it fuses the recency channel too
  // — again only for a follow-up.
  assert.equal(search(tied, '刚才那个 端口冲突', { mode: 'bm25', recencyWeight: 0.35 })[0].doc_id, 'new');
  assert.equal(search(tied, '端口冲突', { mode: 'bm25', recencyWeight: 0.35 })[0].doc_id, 'old');
  // `vector` mode stays a pure semantic read for evaluation.
  assert.equal(search(tied, '刚才那个 端口冲突', { mode: 'vector', recencyWeight: 0.35 })[0].recency_rank, null);

  // A follow-up can name no term from the document it means. The recency
  // channel recalls the newest document anyway, but only on an explicit cue.
  const gap = [doc('recent', '数据库连接池上限为64', 0), doc('stale', '完全无关的旧记录', 30)];
  const followUp = search(gap, '刚才那个', { mode: 'hybrid', recencyWeight: 0.35, recencyWindowHours: 72 });
  assert.equal(followUp.length, 1);
  assert.equal(followUp[0].doc_id, 'recent');
  assert.equal(followUp[0].recency_only, true);
  assert.deepEqual(search(gap, '怎么配置', { mode: 'hybrid', recencyWeight: 0.35 }), []);
  assert.deepEqual(search(gap, '刚才那个', { mode: 'hybrid', recencyWeight: 0.35, recencyGapFill: 0 }), []);
  // Outside the window nothing is recalled, even for a follow-up.
  assert.deepEqual(search([doc('old', '数据库连接池上限为64', 30)], '刚才那个', {
    mode: 'hybrid', recencyWeight: 0.35, recencyWindowHours: 72,
  }), []);
  // A strong semantic match still outranks an unrelated recent note.
  const strong = [doc('match', '端口冲突的处理步骤', 30), doc('unrelated', '今天天气不错', 10)];
  const ranked = search(strong, '刚才那个 端口冲突', { mode: 'hybrid', recencyWeight: 0.35 });
  assert.equal(ranked[0].doc_id, 'match');
  // RRF only credits a channel that actually ranked the row: a gap-filled
  // follow-up hit must not receive a full rank-1 BM25 score.
  const cue = [doc('match', '端口冲突的处理步骤', 30), doc('unrelated', '今天天气不错', 0)];
  const bm25Cue = search(cue, '端口冲突 刚才那个', { mode: 'bm25', recencyWeight: 0.35 });
  assert.equal(bm25Cue[0].doc_id, 'match');
  const gapOnly = bm25Cue.find((hit) => hit.doc_id === 'unrelated');
  assert.equal(gapOnly.recency_only, true);
  assert.ok(gapOnly.score < bm25Cue[0].score);
  // A bare store stays pure relevance unless the plugin turns the channel on,
  // and even then a normal query is gated.
  const bare = new MemoryStore(tempRoot());
  try {
    bare.remember({ doc_id: 'a', text: '部署脚本端口冲突', category: 'errors_fixes' });
    assert.equal(bare.search('端口冲突', { mode: 'hybrid' })[0].recency_rank, null);
  } finally {
    fs.rmSync(bare.root, { recursive: true, force: true });
  }
});

test('the recency channel uses the first read time, not only write time', () => {
  const iso = (hoursAgo) => new Date(Date.now() - hoursAgo * 3600000).toISOString();
  const doc = (id, text, hoursAgo) => ({
    doc_id: id, category: 'errors_fixes', text, updated_at: iso(hoursAgo),
    confidence: 0.9, provenance: 'user', verified: true,
  });
  // The old document was written a month ago but is the one the conversation
  // just read for the first time. A time channel that only looks at
  // `updated_at` excludes it and keeps the merely-newer document first forever.
  const docs = [doc('new', '部署脚本端口冲突', 1), doc('old', '部署脚本端口冲突', 30 * 24)];
  const usedAt = new Date().toISOString();
  const hits = search(docs, '刚才那个 端口冲突', {
    mode: 'hybrid', recencyWeight: 2, recencyAt: new Map([['old', usedAt]]),
  });
  assert.equal(hits[0].doc_id, 'old');
  assert.equal(hits[0].recency_rank, 1);
  assert.equal(hits[0].recency_at, usedAt);

  const withoutUsage = search(docs, '刚才那个 端口冲突', { mode: 'hybrid', recencyWeight: 2 });
  assert.equal(withoutUsage[0].doc_id, 'new');
  assert.equal(withoutUsage[0].recency_rank, 1);
  assert.equal(withoutUsage.find((hit) => hit.doc_id === 'old').recency_rank, null);
});

test('follow-up gap fill picks the just-used document over the merely-newer one', () => {
  const iso = (hoursAgo) => new Date(Date.now() - hoursAgo * 3600000).toISOString();
  const doc = (id, text, hoursAgo) => ({
    doc_id: id, category: 'errors_fixes', text, updated_at: iso(hoursAgo),
    confidence: 0.9, provenance: 'user', verified: true,
  });
  const docs = [
    doc('written', '今天天气不错', 1),
    doc('used', '服务起不来，3000 被占用', 30 * 24),
  ];
  const usedAt = new Date().toISOString();
  // One gap-fill slot, two recent candidates: before the usage log the channel
  // can only see the newer write and returns the unrelated note. Activity time
  // makes the just-read document the newest one and returns it instead.
  const before = search(docs, '刚才那个', {
    mode: 'hybrid', recencyWeight: 0.02, recencyGapFill: 1,
  });
  assert.equal(before[0].doc_id, 'written');
  const after = search(docs, '刚才那个', {
    mode: 'hybrid', recencyWeight: 0.02, recencyGapFill: 1,
    recencyAt: new Map([['used', usedAt]]),
  });
  assert.equal(after[0].doc_id, 'used');
  assert.equal(after[0].recency_only, true);
  assert.equal(after[0].recency_at, usedAt);
});

test('a far-future timestamp cannot pin the recency channel', () => {
  const iso = (hoursAgo) => new Date(Date.now() - hoursAgo * 3600000).toISOString();
  const doc = (id, hoursAgo) => ({
    doc_id: id, category: 'errors_fixes', text: '部署脚本端口冲突', updated_at: iso(hoursAgo),
    confidence: 0.9, provenance: 'user', verified: true,
  });
  const hits = search([doc('old', 30 * 24), doc('future', -24)], '端口冲突', {
    mode: 'hybrid', recencyWeight: 2,
  });
  assert.equal(hits.find((hit) => hit.doc_id === 'future').recency_rank, null);
  assert.equal(hits.find((hit) => hit.doc_id === 'old').recency_rank, null);
});

test('localRerank reorders local BM25 only when explicitly enabled', async () => {
  const root = tempRoot();
  const previousHome = process.env.DSH_HOME;
  const previousFetch = globalThis.fetch;
  process.env.DSH_HOME = path.join(root, 'dsh-home');
  try {
    const setup = (overrides) => {
      const registered = [];
      const ctx = {
        tools: { register: (tool) => { registered.push(tool); return () => {}; } },
        effect: (fn) => fn(),
        on: () => () => {},
        get: () => undefined,
      };
      apply(ctx, { root, externalRerankBaseUrl: 'http://mock.local', externalRerankModel: 'mock-rerank', ...overrides });
      return {
        memory: registered.find((tool) => tool.name === 'aim_memory'),
        search: registered.find((tool) => tool.name === 'aim_search'),
      };
    };
    const seed = async (tools) => {
      const exec = fakeExec(root);
      await tools.memory.execute({
        action: 'remember',
        text: '发布流程使用 GitHub Actions 自动部署，入口是 release.yml',
        category: 'project_facts',
      }, exec);
      await tools.memory.execute({
        action: 'remember',
        text: '遗留部署脚本放在 scripts/legacy-deploy.ps1，需要手动执行',
        category: 'project_facts',
      }, exec);
    };
    const on = setup({ localRerank: true });
    await seed(on);
    // The reranker prefers the legacy doc even though BM25 ranks the GitHub one first.
    globalThis.fetch = async (url, init) => {
      if (!String(url).endsWith('/rerank')) return new Response('not found', { status: 404 });
      const body = JSON.parse(init.body);
      const results = body.documents.map((doc, index) => ({
        index,
        relevance_score: String(doc).includes('legacy-deploy') ? 0.9 : 0.1,
      }));
      return new Response(JSON.stringify({ results }), { status: 200 });
    };
    const reranked = await on.search.execute({ query: '发布流程部署', include_shared: true }, fakeExec(root));
    assert.match(reranked, /排序经 Rerank 重排/);
    const legacy = reranked.indexOf('legacy-deploy');
    const actions = reranked.indexOf('GitHub Actions');
    assert.ok(legacy !== -1 && actions !== -1);
    assert.ok(legacy < actions, 'rerank must move the preferred doc above the BM25-first one');

    // Default off: the zero-model path never makes the request, and BM25 order stands.
    const off = setup({});
    let fetched = 0;
    globalThis.fetch = async () => {
      fetched += 1;
      return new Response('not found', { status: 404 });
    };
    const plain = await off.search.execute({ query: '发布流程部署', include_shared: true }, fakeExec(root));
    assert.equal(fetched, 0, 'localRerank=false must not touch the network');
    assert.doesNotMatch(plain, /排序经 Rerank 重排/);
    assert.ok(plain.indexOf('GitHub Actions') < plain.indexOf('legacy-deploy'));
  } finally {
    globalThis.fetch = previousFetch;
    process.env.DSH_HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('llmRewrite asks the chat model only for thin recall and keeps rewrites that retrieve', async () => {
  const root = tempRoot();
  const previousHome = process.env.DSH_HOME;
  const previousFetch = globalThis.fetch;
  process.env.DSH_HOME = path.join(root, 'dsh-home');
  try {
    const setup = (overrides) => {
      const registered = [];
      const ctx = {
        tools: { register: (tool) => { registered.push(tool); return () => {}; } },
        effect: (fn) => fn(),
        on: () => () => {},
        get: () => undefined,
      };
      apply(ctx, {
        root,
        externalBaseUrl: 'http://mock.local',
        externalModel: 'mock-chat',
        ...overrides,
      });
      return {
        memory: registered.find((tool) => tool.name === 'aim_memory'),
        search: registered.find((tool) => tool.name === 'aim_search'),
      };
    };
    const on = setup({ llmRewrite: true });
    await on.memory.execute({
      action: 'remember',
      text: '发布流程使用 GitHub Actions 自动部署，入口是 release.yml',
      category: 'project_facts',
    }, fakeExec(root));

    const requests = [];
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      requests.push({ url: String(url), body });
      return new Response(JSON.stringify({
        choices: [{ message: { content: '["GitHub Actions 部署", "发布流程"]' } }],
      }), { status: 200 });
    };
    const rewritten = await on.search.execute({ query: '上线步骤', include_shared: true }, fakeExec(root));
    assert.match(rewritten, /查询改写：模型生成 2 条/);
    assert.match(rewritten, /GitHub Actions/);
    assert.equal(requests.length, 1, 'one chat call per search');
    assert.match(requests[0].url, /chat\/completions/);
    const sent = JSON.stringify(requests[0].body);
    assert.ok(sent.includes('上线步骤'));
    assert.ok(!sent.includes('release.yml'), 'memory text must never be sent with a rewrite request');

    // A rewrite that retrieves nothing is dropped: the original empty result stands.
    globalThis.fetch = async () => new Response(JSON.stringify({
      choices: [{ message: { content: '["zzz no such thing"]' } }],
    }), { status: 200 });
    const empty = await on.search.execute({ query: '上线步骤', include_shared: true }, fakeExec(root));
    assert.match(empty, /均未命中/);
    assert.match(empty, /没有命中/);

    // Default off: no chat request at all.
    const off = setup({});
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return new Response('not found', { status: 404 });
    };
    const plain = await off.search.execute({ query: '上线步骤', include_shared: true }, fakeExec(root));
    assert.equal(calls, 0);
    assert.doesNotMatch(plain, /查询改写/);
  } finally {
    globalThis.fetch = previousFetch;
    process.env.DSH_HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cross conversation search labels every hit', async () => {
  const root = tempRoot();
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(root, 'dsh-home');
  try {
    const memoryRoot = path.join(root, 'memory');
    const registered = [];
    apply({
      tools: { register: (tool) => { registered.push(tool); return () => {}; } },
      effect: (fn) => fn(),
      on: () => () => {},
      get: () => undefined,
    }, { root: memoryRoot, toolsMode: 'full' });
    const memory = registered.find((tool) => tool.name === 'aim_memory');
    const searchTool = registered.find((tool) => tool.name === 'aim_search');
    const contextTool = registered.find((tool) => tool.name === 'aim_context');

    const execA = {
      agent: {
        session: { id: 'conv-alpha', header: { cwd: root }, ownEvents: () => [] },
      },
    };
    const execB = {
      agent: {
        session: { id: 'conv-beta', header: { cwd: root }, ownEvents: () => [] },
      },
    };

    await memory.execute({
      action: 'remember', doc_id: 'deploy_note', text: '部署脚本位于 scripts/deploy.sh，发布前先跑测试', category: 'errors_fixes',
    }, execA);
    await memory.execute({
      action: 'stage', content: 'B 的过程记录', kind: 'action',
    }, execB);
    await memory.execute({
      action: 'remember', doc_id: 'deploy_cmd', text: '部署命令是 npm run deploy', category: 'action_logs',
    }, execB);

    // Cross-conversation reads require an explicit open under the new default.
    const scopes = new MemoryScopes(memoryRoot);
    await scopes.setPublic(sessionKey('conv-alpha'), true);
    await scopes.setPublic(sessionKey('conv-beta'), true);

    // A's own scope still only contains A's document.
    const own = await searchTool.execute({ query: '部署', scope: 'session' }, execA);
    assert.match(own, /deploy_note/);
    assert.doesNotMatch(own, /deploy_cmd/);

    // Cross-conversation search is the default and names the source conversation.
    const all = await searchTool.execute({ query: '部署' }, execA);
    assert.match(all, /deploy_note/);
    assert.match(all, /deploy_cmd/);
    assert.match(all, /对话：本对话/);
    assert.match(all, /对话：对话/);

    const status = await memory.execute({ action: 'status' }, execA);
    assert.match(status, /当前范围：本对话/);
    assert.match(status, /其他对话：1 个/);

    const conversations = await contextTool.execute({ action: 'sessions' }, execA);
    assert.match(conversations, /共 2 个对话/);
    assert.match(conversations, /共享层/);

    // Writing to the shared layer stays visible to everyone and is not duplicated.
    await memory.execute({
      action: 'remember', doc_id: 'shared_fact', text: '所有对话共用的事实：发布前必须跑测试', category: 'errors_fixes', scope: 'shared',
    }, execA);
    const sharedSearch = await searchTool.execute({ query: '共用', scope: 'shared' }, execB);
    assert.match(sharedSearch, /对话：共享/);

    // A brand-new conversation has no own documents and no open peers. Its
    // default `all` search includes the shared layer in the same pass;
    // `scope=session` stays isolated and explicit false excludes shared.
    const execC = { agent: { session: { id: 'conv-gamma', header: { cwd: root }, ownEvents: () => [] } } };
    const freshDefault = await searchTool.execute({ query: '共用' }, execC);
    assert.match(freshDefault, /shared_fact|对话：共享/);
    const freshSession = await searchTool.execute({ query: '共用', scope: 'session' }, execC);
    assert.doesNotMatch(freshSession, /shared_fact/);
    const freshExplicitShared = await searchTool.execute({ query: '共用', include_shared: true }, execC);
    assert.match(freshExplicitShared, /shared_fact/);
    const freshExplicitNoShared = await searchTool.execute({ query: '共用', include_shared: false }, execC);
    assert.doesNotMatch(freshExplicitNoShared, /shared_fact/);

    // Decisions follow the same scope rule as the other writes.
    const decideTool = registered.find((tool) => tool.name === 'aim_decide');
    const reviewed = await decideTool.execute({
      decision: '把跨对话约定写进共享层', risk: 'low', scope: 'shared',
    }, execA);
    assert.match(reviewed, /范围：共享/);
    assert.equal(scopes.sharedStore().decisionStats().total, 1);
    assert.equal(scopes.counts(sessionKey('conv-alpha')).decisions, 0);
  } finally {
    restoreDshHome(previousHome);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('material changes catch common Chinese polarity flips', () => {
  assert.equal(materialChange('网关默认打开', '网关默认关闭')?.kind, 'polarity');
  // Bare 是/否 are morphemes: 就是/总是/是否 must not look like a flip.
  assert.equal(materialChange('端口默认是 8080', '端口默认否 8080'), null);
  assert.equal(materialChange('这个判断就是正确的', '这个判断是否错误'), null);
  assert.equal(materialChange('默认就是开启', '默认总是开启'), null);
  assert.equal(materialChange('配置默认是正确的', '配置默认是错误的')?.kind, 'polarity');
  assert.equal(materialChange('旧目录保留', '旧目录删除')?.kind, 'polarity');
  assert.equal(materialChange('走内网', '走公网')?.kind, 'polarity');
  assert.equal(materialChange('默认开启', '默认关闭')?.kind, 'polarity');
});

test('polarity check flags opposite claims only for polar queries', () => {
  const rows = [
    { doc_id: 'mcp_auth', text: 'MCP 出口默认关闭，开启后所有请求必须带 Authorization: Bearer 令牌。' },
    { doc_id: 'mcp_open', text: 'MCP 出口默认开启，本机请求不需要令牌。' },
  ];
  assert.equal(isPolarQuery('MCP 默认开启吗'), true);
  assert.equal(isPolarQuery('MCP 的默认配置在哪里'), false);
  const conflicts = detectPolarityConflicts(rows, 'MCP 默认开启吗');
  assert.equal(conflicts.length, 1);
  assert.deepEqual([conflicts[0].left, conflicts[0].right], ['mcp_auth', 'mcp_open']);
  assert.equal(detectPolarityConflicts(rows, 'MCP 的默认配置在哪里').length, 0);
  assert.equal(detectPolarityConflicts([
    { doc_id: 'a', text: '今天天气很好' },
    { doc_id: 'b', text: '今天天气不好' },
  ], '今天天气好吗').length, 0);
});

test('polarity check flags one-shared-token binding claims', () => {
  const rows = [
    { doc_id: 'bind_no', text: '不能绑定 0.0.0.0' },
    { doc_id: 'bind_yes', text: '可以绑定 0.0.0.0' },
  ];
  const conflicts = detectPolarityConflicts(rows, '能不能绑定 0.0.0.0');
  assert.equal(conflicts.length, 1);
  assert.ok(conflicts[0].shared.includes('绑定'));
});

test('query understanding keeps the original and adds a few inspectable variants', () => {
  const variants = queryVariants('MCP 令牌');
  assert.equal(variants[0], 'MCP 令牌');
  assert.ok(variants.includes('MCP token'));
  assert.ok(variants.length <= 3);
  assert.equal(queryVariants('MCP 默认开启吗')[1], 'MCP 默认开启');
  // ASCII synonyms need word boundaries: `port` must not rewrite `report`.
  assert.ok(!queryVariants('report port status').some((value) => value.includes('re端口')));
  assert.ok(queryVariants('report port status').includes('report 端口 status'));
  assert.deepEqual(queryVariants(''), []);
});

test('RRF fuses RAG and local ranks without dropping channel-unique documents', () => {
  assert.equal(RRF_K, 10);
  const fused = reciprocalRankFusion([
    {
      name: 'rag',
      rows: [
        { doc_id: 'rag_only', text: 'RAG 独有', score: 0.92, origin_key: 's1' },
        { doc_id: 'both', text: '两个通道都有', score: 0.81, origin_key: 's1' },
      ],
    },
    {
      name: 'local',
      rows: [
        { doc_id: 'both', text: '两个通道都有', score: 4.2, origin_key: 's1' },
        { doc_id: 'local_only', text: '旧文档，只被 BM25 索引', score: 1.5, origin_key: 's1' },
      ],
    },
  ]);
  assert.equal(fused[0].doc_id, 'both');
  assert.equal(fused[0].rrf_ranks.rag, 2);
  assert.equal(fused[0].rrf_ranks.local, 1);
  assert.ok(Math.abs(fused[0].rrf_score - (1 / 12 + 1 / 11)) < 1e-12);
  const localOnly = fused.find((row) => row.doc_id === 'local_only');
  assert.ok(localOnly);
  assert.equal(localOnly.rrf_ranks.local, 2);
  assert.equal(localOnly.rrf_ranks.rag, undefined);
  const ragOnly = fused.find((row) => row.doc_id === 'rag_only');
  assert.ok(ragOnly);
  assert.equal(ragOnly.rrf_ranks.rag, 1);
  assert.equal(ragOnly.rrf_ranks.local, undefined);
  // Same doc_id in different conversations must not collapse into one row.
  const isolated = reciprocalRankFusion([
    { name: 'local', rows: [{ doc_id: 'same', text: 'A', origin_key: 'a' }] },
    { name: 'local', rows: [{ doc_id: 'same', text: 'B', origin_key: 'b' }] },
  ]);
  assert.equal(isolated.length, 2);
  // Optional channel weights: a higher RAG weight should let the RAG-only row
  // win even though both channels put their own candidate first.
  const weighted = reciprocalRankFusion([
    { name: 'rag', weight: 2, rows: [{ doc_id: 'rag_only', text: 'RAG', origin_key: 's1' }] },
    { name: 'local', rows: [{ doc_id: 'local_only', text: 'BM25', origin_key: 's1' }] },
  ]);
  assert.equal(weighted[0].doc_id, 'rag_only');
  assert.ok(Math.abs(weighted[0].rrf_score - 2 / 11) < 1e-12);
});

test('RAG + local BM25 are fused with RRF and the deduped old doc remains visible', async () => {
  const root = tempRoot();
  const previousFetch = globalThis.fetch;
  try {
    const store = new MemoryStore(root);
    const oldDoc = store.remember({
      text: '旧版部署脚本放在 scripts/legacy-deploy.ps1，步骤沿用 2019 年的流程。',
      category: 'project_facts',
    }, { confirm: true });
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    const newDoc = store.remember({
      text: '新版发布流程改用 GitHub Actions，部署入口是 .github/workflows/release.yml。',
      category: 'project_facts',
    }, { confirm: true });
    const endpoint = normalizeExternal({ baseUrl: 'http://mock.local', model: 'mock-embed' });
    const fake = async (url, init) => {
      if (url.endsWith('/embeddings')) {
        const body = JSON.parse(init.body);
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        return new Response(JSON.stringify({
          data: inputs.map(() => ({ embedding: [1, 0, 0] })),
        }), { status: 200 });
      }
      if (url.endsWith('/rerank')) {
        const body = JSON.parse(init.body);
        return new Response(JSON.stringify({
          results: body.documents.map((_, index) => ({
            index,
            relevance_score: 1 - index * 0.01,
          })),
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };
    await buildRagIndex(store, endpoint, { fetchImpl: fake });
    const index = readRagIndex(root);
    assert.equal(Object.keys(index.docs).length, 1);
    // The semantic index keeps the newer representative only.
    assert.equal(index.docs[oldDoc.doc_id], undefined);
    assert.ok(index.docs[newDoc.doc_id]);

    const config = normalizeConfig({
      root,
      ragMount: true,
      externalBaseUrl: 'http://mock.local',
      externalEmbedBaseUrl: 'http://mock.local',
      externalRerankBaseUrl: 'http://mock.local',
      externalEmbedModel: 'mock-embed',
      externalRerankModel: 'mock-rerank',
    });
    globalThis.fetch = fake;
    const result = await searchWithRag(
      config,
      [{ store, label: '本对话', key: 's1', scope: 'session' }],
      'legacy-deploy',
      { topK: 5, store },
    );
    assert.equal(result.ok, true);
    assert.equal(Array.isArray(result.bench_hits), true);
    assert.match(result.text, /RRF 融合/);
    assert.match(result.text, /legacy-deploy/);
    assert.match(result.text, /BM25#/);
    assert.match(result.text, /RAG#/);
    // RRF is the final order. If a post-fusion multiplier reorders hits, the
    // printed RRF values stop being monotonic — the exact bug users saw as
    // "RAG#1 is printed below RAG#4".
    const rrfValues = [...result.text.matchAll(/RRF=([0-9.]+)/g)].map((match) => Number(match[1]));
    assert.ok(rrfValues.length > 0);
    for (let index = 1; index < rrfValues.length; index += 1) {
      assert.ok(rrfValues[index - 1] >= rrfValues[index] - 1e-12,
        `RRF printout is not monotonic at ${index}: ${rrfValues.join(', ')}`);
    }
    assert.match(result.text, /通道内先按使用率/);
  } finally {
    globalThis.fetch = previousFetch;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ragFusion=dense orders by the semantic channel without local BM25 dilution', async () => {
  const root = tempRoot();
  const previousFetch = globalThis.fetch;
  try {
    const store = new MemoryStore(root);
    const semantic = store.remember({
      text: '语义目标是发布入口使用 release.yml。',
      category: 'project_facts',
    }, { confirm: true });
    const lexical = store.remember({
      text: 'target-term 只是词面干扰项，并不是答案。',
      category: 'project_facts',
    }, { confirm: true });
    const endpoint = normalizeExternal({ baseUrl: 'http://mock.local', model: 'mock-embed' });
    const fake = async (url, init) => {
      if (url.endsWith('/embeddings')) {
        const body = JSON.parse(init.body);
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        return new Response(JSON.stringify({
          data: inputs.map((text) => ({
            embedding: text === 'target-term'
              ? [1, 0]
              : (String(text).includes('语义目标') ? [1, 0] : [0.5, 0.5]),
          })),
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };
    await buildRagIndex(store, endpoint, { fetchImpl: fake });
    const base = {
      root,
      ragMount: true,
      ragMode: 'embedding',
      externalBaseUrl: 'http://mock.local',
      externalEmbedBaseUrl: 'http://mock.local',
      externalEmbedModel: 'mock-embed',
    };
    globalThis.fetch = fake;
    const sources = [{ store, label: '本对话', key: 's1', scope: 'session' }];
    const dense = await searchWithRag(normalizeConfig({ ...base, ragFusion: 'dense' }), sources, 'target-term', {
      topK: 5,
      store,
    });
    assert.equal(dense.ok, true);
    assert.equal(dense.resolved_fusion, 'dense');
    assert.match(dense.text, /Dense 语义排序/);
    assert.match(dense.text, /未融合本地 BM25/);
    assert.doesNotMatch(dense.text, /RRF 融合/);
    assert.equal(dense.bench_hits[0].doc_id, semantic.doc_id);

    const rrf = await searchWithRag(normalizeConfig({ ...base, ragFusion: 'rrf' }), sources, 'target-term', {
      topK: 5,
      store,
    });
    assert.equal(rrf.ok, true);
    assert.equal(rrf.resolved_fusion, 'rrf');
    assert.match(rrf.text, /RRF 融合/);
    assert.equal(rrf.bench_hits[0].doc_id, lexical.doc_id,
      'the lexical channel should win under RRF in this fixture');
    assert.equal(normalizeConfig({ ...base, ragFusion: 'dense' }).ragFusion, 'dense');
    assert.equal(validateConfig({ ...base, ragFusion: 'bogus' }).ok, false);
  } finally {
    globalThis.fetch = previousFetch;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('first semantic search with a ready local engine builds the knowledge index in the background', async () => {
  const root = tempRoot();
  const previousFetch = globalThis.fetch;
  const engineId = 'Embedding/mock-local-auto-index';
  try {
    const store = new MemoryStore(root);
    store.remember({
      text: '语义目标：本机索引应该自动建立。',
      category: 'project_facts',
    }, { confirm: true });
    const fake = async (url, init) => {
      if (url.endsWith('/embeddings')) {
        const body = JSON.parse(init.body);
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        return new Response(JSON.stringify({
          data: inputs.map(() => ({ embedding: [1, 0] })),
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };
    globalThis.fetch = fake;
    engines.set(engineId, {
      id: engineId,
      kind: 'embedding',
      ready: true,
      baseUrl: 'http://127.0.0.1:59991/v1',
      model: { model: 'mock-local-embed' },
    });
    const config = normalizeConfig({ root, retrievalMode: 'auto' });
    const sources = [{ store, label: '本对话', key: 's1', scope: 'session' }];
    const first = await searchWithRag(config, sources, '语义目标', { topK: 3, store });
    assert.equal(first.ok, false);
    assert.match(first.note, /后台建立语义索引/);
    const deadline = Date.now() + 5000;
    while (!ragStats(root).built && Date.now() < deadline) {
      await new Promise((resolve) => { setTimeout(resolve, 20); });
    }
    await flushRagRefresh(root);
    assert.equal(ragStats(root).built, true, 'the background index should appear');
    const second = await searchWithRag(config, sources, '语义目标', { topK: 3, store });
    assert.equal(second.ok, true);
    assert.equal(second.resolved_mode, 'embedding');
    assert.ok(second.bench_hits.length > 0);
  } finally {
    cancelRagRefresh();
    engines.delete(engineId);
    globalThis.fetch = previousFetch;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('RAG search warns when verified hits assert the opposite default state', async () => {
  const root = tempRoot();
  const previousFetch = globalThis.fetch;
  try {
    const store = new MemoryStore(root);
    store.remember({
      text: 'MCP 出口默认关闭，开启后所有请求必须带令牌。',
      category: 'security',
    }, { confirm: true });
    store.remember({
      text: 'MCP 出口默认开启，本机请求不需要令牌。',
      category: 'tools_apis',
    }, { confirm: true });
    const endpoint = normalizeExternal({ baseUrl: 'http://mock.local', model: 'mock-embed' });
    const fake = async (url, init) => {
      if (url.endsWith('/embeddings')) {
        const body = JSON.parse(init.body);
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        return new Response(JSON.stringify({
          data: inputs.map(() => ({ embedding: [1, 0] })),
        }), { status: 200 });
      }
      if (url.endsWith('/rerank')) {
        const body = JSON.parse(init.body);
        return new Response(JSON.stringify({
          results: body.documents.map((_, index) => ({ index, relevance_score: 1 - index * 0.1 })),
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };
    await buildRagIndex(store, endpoint, { fetchImpl: fake });
    const config = normalizeConfig({
      root,
      ragMount: true,
      ragMode: 'hybrid',
      externalBaseUrl: 'http://mock.local',
      externalEmbedBaseUrl: 'http://mock.local',
      externalRerankBaseUrl: 'http://mock.local',
      externalEmbedModel: 'mock-embed',
      externalRerankModel: 'mock-rerank',
    });
    globalThis.fetch = fake;
    const result = await searchWithRag(
      config,
      [{ store, label: '本对话', key: 's1', scope: 'session' }],
      'MCP 默认开启吗',
      { topK: 5 },
    );
    assert.equal(result.ok, true);
    assert.ok(result.polarity_conflicts.length >= 1);
    assert.ok(result.claim_conflicts.length >= 1);
    assert.match(result.text, /极性冲突/);
    assert.match(result.text, /语义冲突/);
    assert.ok(result.bench_hits.some((hit) => hit.polarity_conflict === true));
    assert.ok(result.bench_hits.some((hit) => hit.claim_conflict === true));
  } finally {
    globalThis.fetch = previousFetch;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('local BM25 search also warns when verified hits assert contradictory defaults', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    store.remember({
      doc_id: 'k_local_mcp_auth',
      text: 'MCP 出口默认关闭，开启后所有请求必须带 Authorization: Bearer 令牌。',
      category: 'security',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
    }, { confirm: true });
    store.remember({
      doc_id: 'k_local_mcp_open',
      text: 'MCP 出口默认开启，本机请求不需要令牌。',
      category: 'security',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
    }, { confirm: true });
    const searchTool = createTools(normalizeConfig({ root, retrievalMode: 'local' }), {})
      .find((tool) => tool.name === 'aim_search');
    const out = await searchTool.execute({ query: 'MCP 默认开启吗', mode: 'bm25', top_k: 5 }, fakeExec(root));
    assert.match(out, /极性冲突/);
    assert.match(out, /语义冲突/);
    assert.match(out, /top-1 不是事实裁决/);
    assert.match(out, /k_local_mcp_auth/);
    assert.match(out, /k_local_mcp_open/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('local search warns when only one common term links the query to unrelated memory', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    store.remember({
      doc_id: 'k_agfm_conflict',
      text: 'agfm-core 相似冲突候选改由 postings 收窄。',
      category: 'project_facts',
      provenance: 'user',
      verified: true,
    }, { confirm: true });
    const searchTool = createTools(normalizeConfig({ root, retrievalMode: 'local' }), {})
      .find((tool) => tool.name === 'aim_search');
    const weak = await searchTool.execute(
      { query: '端口冲突怎么修', mode: 'bm25', top_k: 5 },
      fakeExec(root),
    );
    assert.match(weak, /词面相关性偏低/);
    assert.match(weak, /1\/3/);
    assert.doesNotMatch(weak, /k_agfm_conflict/, 'weak candidates must not be returned as normal memory hits');
    const strong = await searchTool.execute(
      { query: '相似冲突候选怎么过滤', mode: 'bm25', top_k: 5 },
      fakeExec(root),
    );
    assert.doesNotMatch(strong, /词面相关性偏低/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mixed local search trims the weakly matching tail from the default result', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    store.remember({
      doc_id: 'k_search_cache',
      text: '知识检索结果新增了有界缓存。',
      category: 'project_facts',
      provenance: 'user',
      verified: true,
    }, { confirm: true });
    store.remember({
      doc_id: 'k_recent_theme',
      text: '最近更新了界面主题设置。',
      category: 'project_facts',
      provenance: 'user',
      verified: true,
    }, { confirm: true });
    const searchTool = createTools(normalizeConfig({ root, retrievalMode: 'local' }), {})
      .find((tool) => tool.name === 'aim_search');
    const out = await searchTool.execute(
      { query: '最近知识检索加了什么缓存', mode: 'bm25', top_k: 5 },
      fakeExec(root),
    );
    assert.match(out, /k_search_cache/);
    assert.doesNotMatch(out, /k_recent_theme/);
    assert.doesNotMatch(out, /词面弱相关/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('content coverage matches whole tokens and indexed metadata', () => {
  const aiNoise = contentCoverageOf('ai 配置', {
    text: 'maintain configuration',
    category: 'project_facts',
    tags: [],
    source: 'user',
  });
  assert.equal(aiNoise.matched.includes('ai'), false, 'ai must not match inside maintain');

  const sourceHit = contentCoverageOf('mcp', {
    text: '项目使用的接口凭据放在本机配置里',
    category: 'project_facts',
    tags: [],
    source: 'mcp',
  });
  assert.equal(sourceHit.ratio, 1, 'source is indexed by BM25 and must count for coverage');
  assert.deepEqual(sourceHit.matched, ['mcp']);
});

test('episode hits hide zero-overlap noise and mark single-term tails', () => {
  const hits = collectEpisodeHits([
    {
      label: '本对话',
      key: '',
      scope: 'session',
      store: {
        searchEpisodes() {
          return [
            {
              doc_id: 'ep_strong', text: '端口冲突怎么修', source_text: '端口冲突怎么修',
              kind: 'context', context_id: 'c1', turn: 1, score: 8, created_at: '2026-01-01T00:00:00Z',
            },
            {
              doc_id: 'ep_weak', text: '冲突检测说明', source_text: '冲突检测说明',
              kind: 'context', context_id: 'c2', turn: 2, score: 6, created_at: '2026-01-02T00:00:00Z',
            },
            {
              doc_id: 'ep_noise', text: '完全无关的内容', source_text: '完全无关的内容',
              kind: 'context', context_id: 'c3', turn: 3, score: 5, created_at: '2026-01-03T00:00:00Z',
            },
          ];
        },
      },
    },
  ], '端口冲突怎么修', 5);
  const byId = new Map(hits.map((hit) => [hit.doc_id, hit]));
  assert.equal(byId.has('ep_strong'), true);
  assert.equal(byId.get('ep_strong').low_confidence, false);
  assert.equal(byId.has('ep_weak'), true);
  assert.equal(byId.get('ep_weak').low_confidence, true);
  assert.equal(byId.has('ep_noise'), false);
});

test('a synonym variant confirms a weak row even when noise fills the window', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    const topics = [
      '家庭菜谱番茄炒蛋', '火星探测器轨道', '古琴减字谱复原', '周末骑行环湖路线',
      '咖啡烘焙曲线', '植物多肉浇水', '围棋定式变化', '摄影曝光补偿',
      '乐器保养湿度', '城市夜跑灯光', '手工皮具缝线', '登山装备清单',
    ];
    topics.forEach((topic, index) => {
      store.remember({
        doc_id: `k_noise_${index}`,
        text: `${topic} 的配置说明 ${index}：这是与目标无关的通用设置记录。`,
        category: 'project_facts',
        provenance: 'user',
        verified: true,
      }, { confirm: true });
    });
    store.remember({
      doc_id: 'k_token_target',
      text: 'token 访问权限说明用于远程认证。',
      category: 'project_facts',
      provenance: 'user',
      verified: true,
    }, { confirm: true });
    const searchTool = createTools(normalizeConfig({ root, retrievalMode: 'local' }), {})
      .find((tool) => tool.name === 'aim_search');
    const out = await searchTool.execute(
      { query: '令牌端口权限怎么配置', mode: 'bm25', top_k: 5 },
      fakeExec(root),
    );
    assert.match(out, /k_token_target/, 'the synonym-confirmed row must survive');
    assert.doesNotMatch(out, /k_noise_/, 'single-term noise must not survive');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cross-store hits are merged by rank, not by raw BM25', async () => {
  // BM25 IDF grows with the corpus, so the same relevant document scores ~6x
  // higher in a 1000-document store than in a 3-document one. Dividing by one
  // global max therefore buried the small store: 6.69/43.74 ≈ 0.15 for a rank-1
  // hit. Ranks are scale-free, so the small store's best hit must stay first.
  const scores = __normalizedAcrossStores([
    { raw: 43.74, sourceKey: 'big' },
    { raw: 40, sourceKey: 'big' },
    { raw: 6.69, sourceKey: 'small' },
  ]);
  assert.equal(scores[2], 1, 'the small store rank-1 hit must not be scaled down by the big store');
  assert.ok(scores[2] > scores[1], 'and it must outrank the big store’s second hit');
  // A single store keeps the original normalization exactly.
  assert.deepEqual(
    __normalizedAcrossStores([{ raw: 43.74, sourceKey: 'a' }, { raw: 21.87, sourceKey: 'a' }]),
    [1, 21.87 / 43.74],
  );
  assert.deepEqual(__normalizedAcrossStores([]), []);

  // End to end: two other conversations, one large and one tiny, both non-owned
  // so the usage boost cannot explain the order. The large one's weak mentions
  // must not push the tiny one's only (and better) answer out of the top.
  const root = tempRoot();
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(root, 'dsh-home');
  try {
    const registered = [];
    const memoryRoot = path.join(root, 'memory');
    const ctx = {
      tools: { register: (tool) => { registered.push(tool); return () => {}; } },
      effect: (fn) => fn(),
      on: () => () => {},
      get: () => undefined,
    };
    apply(ctx, { root: memoryRoot });
    const memory = registered.find((tool) => tool.name === 'aim_memory');
    const searchTool = registered.find((tool) => tool.name === 'aim_search');
    const session = (id) => ({ agent: { session: { id, header: { cwd: root }, ownEvents: () => [] } } });
    const execA = session('conv-asker');
    const execBig = session('conv-big');
    const execSmall = session('conv-small');

    // Filler raises the large store's size without matching the query.
    for (let index = 0; index < 60; index += 1) {
      await memory.execute({
        action: 'remember', doc_id: `filler_${index}`, text: `无关记录 ${index}：部署脚本与构建缓存`, category: 'workflow_rules',
      }, execBig);
    }
    // Three distinct weak mentions: they own ranks 1..3 of the large store.
    const distractors = [
      '端口冲突时可以重启监听进程',
      '端口冲突通常因为上一个实例没有退出',
      '端口冲突需要换一个端口号',
    ];
    for (let index = 0; index < distractors.length; index += 1) {
      await memory.execute({
        action: 'remember', doc_id: `big_mention_${index + 1}`, text: distractors[index], category: 'workflow_rules',
      }, execBig);
    }
    await memory.execute({
      action: 'remember', doc_id: 'small_answer', text: '端口冲突的根因是复用了旧的监听句柄', category: 'errors_fixes',
    }, execSmall);

    const scopes = new MemoryScopes(memoryRoot);
    await scopes.setPublic(sessionKey('conv-big'), true);
    await scopes.setPublic(sessionKey('conv-small'), true);

    const answer = await searchTool.execute({ query: '端口冲突怎么解决', scope: 'all' }, execA);
    const smallAt = answer.indexOf('small_answer');
    const secondMention = answer.indexOf('big_mention_2');
    assert.ok(smallAt > 0, 'the small store hit must be returned');
    assert.ok(secondMention > 0, 'the large store mentions must be returned');
    assert.ok(smallAt < secondMention,
      'a tiny store’s rank-1 answer must not rank below a big store’s second hit');
  } finally {
    restoreDshHome(previousHome);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('RAG local channel keeps the time contribution instead of dropping it', () => {
  let searchOptions = null;
  const source = {
    label: '测试对话',
    key: 'k',
    scope: 'session',
    store: {
      search(_query, options) {
        searchOptions = options;
        return [
          { doc_id: 'old', text: '端口冲突的旧记录', bm25_score: 10, recency_rank: 2 },
          { doc_id: 'new', text: '端口冲突的新记录', bm25_score: 10, recency_rank: 1 },
        ];
      },
    },
  };
  const rows = localRrfRows([source], '端口冲突', { recencyWeight: 0.2 });
  assert.equal(searchOptions.recencyWeight, 0.2);
  assert.equal(rows[0].doc_id, 'new');
  assert.ok(rows[0].local_score > rows[1].local_score);
});

test('blocked writes are logged and a confirmed rewrite resolves the report', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(path.join(root, 'memory'));
    const first = store.remember({ text: '合并代码前必须先跑完整测试套件', category: 'project_facts' }, { confirm: true });
    const blocked = store.remember({ text: '合并代码前不需要跑完整测试套件', category: 'project_facts' });
    assert.equal(blocked.needs_confirm, true);

    // The blocked write is an audit line, never a fact.
    assert.equal(fs.existsSync(store.conflictsFile), true);
    assert.equal(store.documents().length, 1);
    assert.equal(store.documents()[0].text, '合并代码前必须先跑完整测试套件');
    const logged = store.conflictLog(10);
    assert.equal(logged.open, 1);
    assert.equal(logged.items[0].doc_id, first.doc_id);
    assert.equal(logged.items[0].text, '合并代码前不需要跑完整测试套件');
    assert.equal(logged.items[0].kind, 'conflict');
    assert.equal(store.status().knowledge.conflicts.open, 1);

    // The panel state exposes the same audit trail (and it is not searchable).
    const ui = buildUiState(store);
    assert.equal(ui.knowledgeConflicts.length, 1);
    assert.equal(ui.knowledgeConflictOpen, 1);
    assert.equal(ui.knowledgeConflicts[0].resolved, false);

    // A confirmed rewrite of the same target closes the report.
    store.remember({
      doc_id: first.doc_id,
      text: '合并代码前不需要跑完整测试套件',
      category: 'project_facts',
    }, { confirm: true });
    const after = store.conflictLog(10);
    assert.equal(after.open, 0);
    assert.equal(after.items[0].resolved, true);
    assert.equal(store.documents()[0].text, '合并代码前不需要跑完整测试套件');
    assert.equal(store.status().knowledge.conflicts.open, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('external embeddings keep input order and explain a missing --embeddings', async () => {
  const embedding = async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:8080/v1/embeddings');
    const body = JSON.parse(init.body);
    const count = Array.isArray(body.input) ? body.input.length : 1;
    return new Response(JSON.stringify({
      data: Array.from({ length: count }, (_, index) => ({ embedding: [0.1, 0.2, index] })),
    }), { status: 200 });
  };
  const vectors = await embed(localExternal(), ['a', 'b'], embedding);
  assert.equal(vectors.ok, true);
  assert.equal(vectors.vectors.length, 2);
  assert.equal(vectors.vectors[1][2], 1);

  const wrong = async () => new Response(JSON.stringify({ data: [{ embedding: [0.1] }] }), { status: 200 });
  const missing = await embed(localExternal(), ['a', 'b'], wrong);
  assert.equal(missing.ok, false);
  assert.ok(missing.error.includes('--embeddings'));
});

test('embedding and rerank payloads accept every protocol shape', () => {
  assert.deepEqual(parseEmbeddingResponse({ data: [{ embedding: [1, 2] }] }).vectors, [[1, 2]]);
  assert.deepEqual(parseEmbeddingResponse({ embeddings: [[1, 2], [3, 4]] }).vectors, [[1, 2], [3, 4]]);
  assert.deepEqual(parseEmbeddingResponse([[1, 2], [3, 4]]).vectors, [[1, 2], [3, 4]]);
  assert.deepEqual(parseEmbeddingResponse({ data: [{ embedding: ['x'] }] }).vectors, []);
  assert.deepEqual(parseRerankResponse([{ index: 1, score: 0.2 }, { index: 0, score: 0.9 }]),
    [{ index: 0, score: 0.9 }, { index: 1, score: 0.2 }]);
  assert.deepEqual(parseRerankResponse({ results: [{ index: 0, relevance_score: 0.7 }] }), [{ index: 0, score: 0.7 }]);
  assert.deepEqual(parseRerankResponse({ data: [{ index: 2, score: 0.1 }] }), [{ index: 2, score: 0.1 }]);
});

test('unversioned embedding servers (TEI shape) are reached via fallback', async () => {
  const seen = [];
  const fake = async (url) => {
    seen.push(url);
    if (url.endsWith('/v1/embeddings')) return new Response('not found', { status: 404 });
    if (url.endsWith('/embeddings')) return new Response(JSON.stringify([[0.25, 0.75]]), { status: 200 });
    return new Response('nope', { status: 404 });
  };
  const vectors = await embed(normalizeExternal({ baseUrl: 'http://127.0.0.1:9000' }), 'x', fake);
  assert.equal(vectors.ok, true);
  assert.deepEqual(vectors.vectors, [[0.25, 0.75]]);
  assert.deepEqual(seen, ['http://127.0.0.1:9000/v1/embeddings', 'http://127.0.0.1:9000/embeddings']);
});

test('external classify uses embeddings, then rerank when available', async () => {
  // Deterministic fake embedding: count a few keyword groups per text.
  const GROUPS = [['面板', '截图', '界面'], ['bug', '修复', '报错'], ['决定', '因为', '取舍'], ['工具', 'api', '命令']];
  const vec = (value) => GROUPS.map((words) => words.reduce((sum, word) => (String(value).includes(word) ? sum + 1 : sum), 0));
  const seen = [];
  const fake = async (url, init) => {
    seen.push(url);
    if (url.endsWith('/v1/embeddings')) {
      const body = JSON.parse(init.body);
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return new Response(JSON.stringify({ data: inputs.map((input) => ({ embedding: vec(input) })) }), { status: 200 });
    }
    return new Response(JSON.stringify({
      results: [{ index: 0, relevance_score: 0.9 }, { index: 1, relevance_score: 0.1 }],
    }), { status: 200 });
  };
  const config = localExternal();
  const picked = await classifyRecord(config, { kind: 'state', content: '面板截图显示按钮位置' }, fake);
  assert.equal(picked.ok, true);
  assert.equal(picked.category, 'ui_facts');
  assert.equal(picked.via, 'rerank');
  assert.ok(seen.some((url) => url.endsWith('/v1/embeddings')));
  assert.ok(seen.some((url) => url.endsWith('/v1/rerank')));

  // Without a reranker the embedding result still wins (404 falls through).
  const noRerank = async (url, init) => {
    if (!url.endsWith('/v1/embeddings')) return new Response('nope', { status: 404 });
    const body = JSON.parse(init.body);
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    return new Response(JSON.stringify({ data: inputs.map((input) => ({ embedding: vec(input) })) }), { status: 200 });
  };
  const embeddingOnly = await classifyRecord(config, { kind: 'state', content: '修复了 bug 和报错' }, noRerank);
  assert.equal(embeddingOnly.ok, true);
  assert.equal(embeddingOnly.via, 'embedding');
  assert.equal(embeddingOnly.category, 'errors_fixes');
});

test('probe deep reports embedding and rerank capabilities', async () => {
  const fake = async (url, init) => {
    if (url.endsWith('/health')) return new Response('{"status":"ok"}', { status: 200 });
    if (url.endsWith('/v1/embeddings')) {
      const body = JSON.parse(init.body);
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return new Response(JSON.stringify({ data: inputs.map(() => ({ embedding: [1, 0, 0] })) }), { status: 200 });
    }
    if (url.endsWith('/v1/rerank')) {
      return new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.5 }] }), { status: 200 });
    }
    return new Response('no', { status: 404 });
  };
  const result = await probe(localExternal(), fake, { deep: true });
  assert.equal(result.ok, true);
  assert.equal(result.capabilities.embeddings.ok, true);
  assert.equal(result.capabilities.rerank.ok, true);
  assert.ok(result.endpoints.embeddings.startsWith('http://127.0.0.1:8080'));

  // A server without --embeddings still gets a useful verdict.
  const noEmbed = async (url) => (url.endsWith('/health')
    ? new Response('{"status":"ok"}', { status: 200 })
    : new Response('missing', { status: 404 }));
  const plain = await probe(localExternal(), noEmbed, { deep: true });
  assert.equal(plain.capabilities.embeddings.ok, false);
  assert.equal(plain.capabilities.rerank.ok, false);
});

test('a large RAG rebuild produces the same hashes through the CPU worker', async () => {
  const root = tempRoot();
  try {
    const text = 'worker hash '.repeat(30000);
    const short = 'short fact after a long document';
    const store = {
      root,
      documents: () => [
        { doc_id: 'k_worker', text, category: 'project_facts', source: 'agent' },
        { doc_id: 'k_worker_short', text: short, category: 'project_facts', source: 'agent' },
      ],
    };
    const fake = async (_url, init) => {
      const body = JSON.parse(init.body);
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return new Response(JSON.stringify({ data: inputs.map(() => ({ embedding: [1, 0] })) }), { status: 200 });
    };
    const built = await buildRagIndex(store, localExternal(), { fetchImpl: fake });
    assert.equal(built.ok, true, built.error);
    const index = readRagIndex(root);
    const entry = index.docs.k_worker;
    assert.equal(entry.hash, textHash(text));
    assert.equal(index.docs.k_worker_short.hash, textHash(short));
    const asyncIndex = await readRagIndexAsync(root);
    assert.equal(asyncIndex.docs.k_worker.hash, textHash(text));
    assert.equal(asyncIndex.docs.k_worker_short.hash, textHash(short));
    assert.ok(entry.chunks.length > 0);
    assert.ok(entry.chunks.every((chunk) => Array.isArray(chunk.vector) && chunk.vector.length === 2));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('RAG full rebuild ignores cached vectors even when the embedding space is unchanged', async () => {
  const root = tempRoot();
  const store = { root, documents: () => [{ doc_id: 'k_a', text: 'same text', category: 'ui_facts', source: 'agent' }] };
  let calls = 0;
  const fake = async () => {
    calls += 1;
    return new Response(JSON.stringify({ data: [{ embedding: [calls, 1] }] }), { status: 200 });
  };
  const first = await buildRagIndex(store, localExternal(), { fetchImpl: fake });
  assert.equal(first.ok, true);
  assert.equal(first.embedded, 1);
  const cached = await buildRagIndex(store, localExternal(), { fetchImpl: fake });
  assert.equal(cached.embedded, 0);
  const forced = await buildRagIndex(store, localExternal(), { fetchImpl: fake, force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.changed, true);
  assert.equal(forced.embedded, 1);
  assert.deepEqual(readRagIndex(root).docs.k_a.vector, [2, 1]);
});

test('RAG embedding failure leaves the previous index intact', async () => {
  const root = tempRoot();
  const store = { root, documents: () => [{ doc_id: 'k_a', text: 'old', category: 'ui_facts', source: 'agent' }] };
  const good = async () => new Response(JSON.stringify({ data: [{ embedding: [1, 0] }] }), { status: 200 });
  const first = await buildRagIndex(store, localExternal(), { fetchImpl: good });
  assert.equal(first.ok, true);
  const oldHash = readRagIndex(root).docs.k_a.hash;
  store.documents = () => [{ doc_id: 'k_a', text: 'new', category: 'ui_facts', source: 'agent' }];
  const failing = async () => new Response(JSON.stringify({ error: { message: 'down' } }), { status: 500 });
  const failed = await buildRagIndex(store, localExternal(), { fetchImpl: failing });
  assert.equal(failed.ok, false);
  assert.equal(readRagIndex(root).docs.k_a.hash, oldHash);
});

test('RAG index is sharded and rewrites only changed shards', async () => {
  const root = tempRoot();
  let docs = [
    { doc_id: 'k_a', text: 'aaaa', category: 'ui_facts', source: 'user' },
    { doc_id: 'k_b', text: 'bbbb', category: 'errors_fixes', source: 'user' },
  ];
  const store = { root, documents: () => docs };
  const fake = async (url, init) => {
    const body = JSON.parse(init.body);
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    return new Response(JSON.stringify({
      data: inputs.map((text) => ({ embedding: [text.length, 1, 0] })),
    }), { status: 200 });
  };
  const first = await buildRagIndex(store, localExternal(), { fetchImpl: fake });
  assert.equal(first.ok, true);
  assert.equal(first.shards, 2);
  const manifest1 = JSON.parse(fs.readFileSync(ragManifestPath(root), 'utf8'));
  assert.equal(manifest1.layout, 'sharded');
  assert.equal(manifest1.seq, 1, 'the first commit carries the CAS token');
  assert.equal(manifest1.count, 2);
  assert.equal(manifest1.shards.length, 2);
  assert.equal(fs.existsSync(path.join(root, 'rag', 'index.json')), false);
  for (const shard of manifest1.shards) {
    assert.equal(fs.existsSync(path.join(root, 'rag', shard.file)), true);
  }
  const hashes1 = Object.fromEntries(manifest1.shards.map((shard) => [shard.id, shard.hash]));

  // Nothing changed: no embedding and no shard rewrite.
  const second = await buildRagIndex(store, localExternal(), { fetchImpl: fake });
  assert.equal(second.embedded, 0);
  const manifest2 = JSON.parse(fs.readFileSync(ragManifestPath(root), 'utf8'));
  assert.equal(manifest2.seq, 2, 'every commit advances the token');
  assert.deepEqual(Object.fromEntries(manifest2.shards.map((shard) => [shard.id, shard.hash])), hashes1);

  // Only the touched category's shard changes.
  docs = docs.map((doc) => (doc.doc_id === 'k_a' ? { ...doc, text: 'aaaa-changed' } : doc));
  const third = await buildRagIndex(store, localExternal(), { fetchImpl: fake });
  assert.equal(third.embedded, 1);
  const manifest3 = JSON.parse(fs.readFileSync(ragManifestPath(root), 'utf8'));
  const hashes3 = Object.fromEntries(manifest3.shards.map((shard) => [shard.id, shard.hash]));
  assert.notEqual(hashes3.ui_facts, hashes1.ui_facts);
  assert.equal(hashes3.errors_fixes, hashes1.errors_fixes);
});

test('readRagIndexAsync merges shards and primes the sync index cache', async () => {
  const root = tempRoot();
  try {
    const docs = [
      { doc_id: 'k_a', text: 'aaaa', category: 'ui_facts', source: 'user' },
      { doc_id: 'k_b', text: 'bbbb', category: 'errors_fixes', source: 'user' },
    ];
    const store = { root, documents: () => docs };
    const fake = async (url, init) => {
      const body = JSON.parse(init.body);
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return new Response(JSON.stringify({
        data: inputs.map((text) => ({ embedding: [text.length, 1, 0] })),
      }), { status: 200 });
    };
    assert.equal((await buildRagIndex(store, localExternal(), { fetchImpl: fake })).ok, true);

    const asyncIndex = await readRagIndexAsync(root);
    assert.ok(asyncIndex);
    assert.deepEqual(Object.keys(asyncIndex.docs).sort(), ['k_a', 'k_b']);
    // ragCandidates()/readRagIndex() are synchronous. A prefetch must leave the
    // same parsed generation in the shared cache, not force a second shard read.
    assert.equal(readRagIndex(root), asyncIndex);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('RAG reports the maxDocs cap and the dedupe reduction separately', async () => {
  const root = tempRoot();
  try {
    const docs = [
      { doc_id: 'k_a', text: 'aaaa', category: 'ui_facts', source: 'user' },
      { doc_id: 'k_b', text: 'bbbb', category: 'ui_facts', source: 'user' },
      { doc_id: 'k_c', text: 'cccc', category: 'errors_fixes', source: 'user' },
    ];
    const store = { root, documents: () => docs };
    const fake = async (url, init) => {
      const body = JSON.parse(init.body);
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      const vectors = { aaaa: [1, 0, 0], bbbb: [0, 1, 0], cccc: [0, 0, 1] };
      return new Response(JSON.stringify({
        data: inputs.map((text) => {
          const value = String(text);
          const key = Object.keys(vectors).find((candidate) => value.includes(candidate));
          return { embedding: key ? vectors[key] : [1, 0, 0] };
        }),
      }), { status: 200 });
    };
    const built = await buildRagIndex(store, localExternal(), { fetchImpl: fake, maxDocs: 2 });
    assert.equal(built.ok, true);
    assert.equal(built.considered, 3);
    assert.equal(built.truncated, 1);
    assert.equal(built.indexed, 2);
    const manifest = JSON.parse(fs.readFileSync(ragManifestPath(root), 'utf8'));
    assert.equal(manifest.considered, 3);
    assert.equal(manifest.truncated, 1);
    assert.equal(manifest.maxDocs, 2);
    assert.equal(manifest.count, 2);
    const stats = ragStats(root);
    assert.equal(stats.considered, 3);
    assert.equal(stats.truncated, 1);
    assert.equal(stats.docs, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readRagIndex reuses one parsed generation until the manifest changes', async () => {
  const root = tempRoot();
  try {
    const docs = [{ doc_id: 'k_a', text: 'aaaa', category: 'ui_facts', source: 'user' }];
    const store = { root, documents: () => docs };
    const fake = async () => new Response(JSON.stringify({
      data: [{ embedding: [1, 0, 0] }],
    }), { status: 200 });
    assert.equal((await buildRagIndex(store, localExternal(), { fetchImpl: fake })).ok, true);
    const manifestFile = ragManifestPath(root);
    const first = readRagIndex(root);
    assert.equal(readRagIndex(root), first);
    // The signature is the manifest content, not mtime: rewriting the same
    // bytes with a newer mtime must keep the parsed generation cached. A
    // time-based signature would re-parse (or, on a coarse filesystem clock,
    // could even reuse a stale generation across two builds).
    const same = fs.readFileSync(manifestFile, 'utf8');
    fs.writeFileSync(manifestFile, same);
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(manifestFile, later, later);
    assert.equal(readRagIndex(root), first);
    // A new build publishes a new manifest generation; the cache must follow.
    const rebuilt = await buildRagIndex(store, localExternal(), { fetchImpl: fake });
    assert.equal(rebuilt.ok, true);
    // Even when the filesystem reports one mtime for both writes (the flake
    // this test used to hit on coarse clocks), built_at is strictly increasing,
    // so the generation identity still changes.
    fs.utimesSync(manifestFile, later, later);
    const second = readRagIndex(root);
    assert.notEqual(second, first);
    assert.equal(second.docs.k_a.text, 'aaaa');
    assert.notEqual(
      JSON.parse(fs.readFileSync(manifestFile, 'utf8')).built_at,
      JSON.parse(same).built_at,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('single-file RAG indexes are rejected and deleted on rebuild', async () => {
  const root = tempRoot();
  fs.mkdirSync(path.join(root, 'rag'), { recursive: true });
  fs.writeFileSync(path.join(root, 'rag', 'index.json'), JSON.stringify({
    version: 1,
    model: 'old-model',
    dim: 3,
    built_at: '2026-01-01T00:00:00.000Z',
    docs: { k_old: { hash: 'h_old', vector: [1, 0, 0] } },
  }));
  // The old layout is no longer readable at all.
  assert.equal(readRagIndex(root), null);
  assert.equal(ragStats(root).built, false);
  fs.writeFileSync(ragManifestPath(root), JSON.stringify({
    version: 2, layout: 'sharded', model: 'old', endpoint: 'http://old', dim: 3, shards: [],
  }));
  // Older sharded manifests are invalidated too, forcing a rebuild.
  assert.equal(readRagIndex(root), null);
  assert.equal(ragStats(root).built, false);

  const docs = [{ doc_id: 'k_new', text: 'nn', category: 'ui_facts', source: 'user' }];
  const store = { root, documents: () => docs };
  const fake = async () => new Response(JSON.stringify({ data: [{ embedding: [2, 1, 0] }] }), { status: 200 });
  const built = await buildRagIndex(store, localExternal(), { fetchImpl: fake });
  assert.equal(built.ok, true);
  // Rebuilding cleans up the old file instead of migrating it.
  assert.equal(fs.existsSync(path.join(root, 'rag', 'index.json')), false);
  assert.equal(fs.existsSync(ragManifestPath(root)), true);
  assert.equal(readRagIndex(root).docs.k_new.hash.length > 0, true);
  assert.equal(ragStats(root).layout, 'sharded');
});

test('RAG shard names cannot escape rag/', async () => {
  const root = tempRoot();
  try {
    const ragDir = path.join(root, 'rag');
    fs.mkdirSync(ragDir, { recursive: true });
    const outside = path.join(root, 'outside.json');
    fs.writeFileSync(outside, JSON.stringify({
      docs: { k_outside: { hash: 'h', vector: [1, 0], text: 'outside' } },
    }));
    fs.writeFileSync(ragManifestPath(root), JSON.stringify({
      version: 4,
      layout: 'sharded',
      model: 'm',
      endpoint: 'http://local',
      dim: 2,
      shards: [{ id: 'bad', file: '../outside.json', docs: 1, hash: 'h' }],
    }));

    assert.equal(readRagIndex(root), null);
    assert.equal(await readRagIndexAsync(root), null);
    assert.equal(ragStats(root).built, false);
    const exported = ragIndexPayload({ root });
    assert.equal(exported.ok, false);
    assert.equal(exported.buffer, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a shard symlink pointing outside rag/ is rejected', (t) => {
  const root = tempRoot();
  try {
    const ragDir = path.join(root, 'rag');
    fs.mkdirSync(ragDir, { recursive: true });
    const outside = path.join(root, 'outside.json');
    fs.writeFileSync(outside, JSON.stringify({
      docs: { k_outside: { hash: 'h', vector: [1, 0], text: 'outside' } },
    }));
    try {
      fs.symlinkSync(outside, path.join(ragDir, 'shard-link.json'), 'file');
    } catch {
      t.skip('current platform cannot create a file symlink');
      return;
    }
    fs.writeFileSync(ragManifestPath(root), JSON.stringify({
      version: 4,
      layout: 'sharded',
      model: 'm',
      endpoint: 'http://local',
      dim: 2,
      shards: [{ id: 'link', file: 'shard-link.json', docs: 1, hash: 'h' }],
    }));

    assert.equal(readRagIndex(root), null);
    assert.equal(ragStats(root).built, false);
    assert.equal(ragIndexPayload({ root }).ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('RAG requires both embedding and rerank models', () => {
  assert.equal(ragModelStatus({}).ready, false);
  assert.deepEqual(ragModelStatus({}).missing.length, 4);
  assert.equal(ragModelStatus({ externalEmbedModel: 'bge-m3' }).ready, false);
  assert.equal(ragModelStatus({ externalRerankModel: 'reranker' }).ready, false);
  assert.equal(ragModelStatus({
    externalEmbedModel: 'bge-m3',
    externalEmbedBaseUrl: 'http://127.0.0.1:54321',
    externalRerankModel: 'reranker',
    externalRerankBaseUrl: 'http://127.0.0.1:54322',
  }).ready, true);
});

test('embedding-only RAG fuses semantic candidates without calling rerank', async () => {
  const root = tempRoot();
  const previousFetch = globalThis.fetch;
  try {
    const store = new MemoryStore(root).init();
    store.remember({ text: 'alpha deployment target', category: 'project_facts' }, { confirm: true });
    store.remember({ text: 'beta maintenance window', category: 'project_facts' }, { confirm: true });
    const endpoint = normalizeExternal({ baseUrl: 'http://mock.local', model: 'mock-embed' });
    const fake = async (url, init) => {
      if (url.endsWith('/embeddings')) {
        const body = JSON.parse(init.body);
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        return new Response(JSON.stringify({
          data: inputs.map((input) => ({ embedding: String(input).includes('alpha') ? [1, 0] : [0, 1] })),
        }), { status: 200 });
      }
      return new Response('no rerank in embedding-only mode', { status: 404 });
    };
    await buildRagIndex(store, endpoint, { fetchImpl: fake });
    const config = normalizeConfig({
      root,
      ragMode: 'embedding',
      externalEmbedBaseUrl: 'http://mock.local',
      externalEmbedModel: 'mock-embed',
    });
    globalThis.fetch = fake;
    const result = await searchWithRag(
      config,
      [{ store, label: '本对话', key: 's1', scope: 'session' }],
      'alpha',
      { topK: 3, store },
    );
    assert.equal(result.ok, true, result.note);
    assert.equal(result.rag_via, 'embedding');
    assert.match(result.text, /Embedding 语义/);
    assert.match(result.text, /RAG#1/);
  } finally {
    globalThis.fetch = previousFetch;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the RAG shard stores the body once, not a copy of the embedded text', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    store.remember({ text: '短事实：端口固定 8080', category: 'project_facts' }, { confirm: true });
    // Long enough to be chunked, which is where the duplication was worst.
    store.remember({ text: '长文档段落说明。'.repeat(160), category: 'ui_facts' }, { confirm: true });
    const endpoint = normalizeExternal({ baseUrl: 'http://127.0.0.1:54323', model: 'mock-embed' });
    const fake = async (url, init) => {
      if (!url.endsWith('/embeddings')) return new Response('not found', { status: 404 });
      const body = JSON.parse(init.body);
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return new Response(JSON.stringify({
        data: inputs.map((input) => ({ embedding: String(input).includes('8080') ? [1, 0] : [0, 1] })),
      }), { status: 200 });
    };
    const built = await buildRagIndex(store, endpoint, { fetchImpl: fake });
    assert.equal(built.ok, true, built.error);

    const index = readRagIndex(root);
    assert.ok(index && index.docs, 'the shard index must be readable');
    /** @type {any[]} */
    const entries = Object.values(index.docs);
    assert.equal(entries.length, 2);
    // `embed_text` duplicated the whole body (entry) and every chunk, so a long
    // document's shard could reach 2–3× the knowledge it indexed.
    assert.equal(JSON.stringify(index).includes('embed_text'), false);
    // Chunks still carry the short prefix, which is what rebuilding the
    // embedded text (and rerank_text) needs.
    const longEntry = entries.find((entry) => Array.isArray(entry.chunks));
    assert.ok(longEntry, 'the long document must be chunked');
    for (const chunk of longEntry.chunks) {
      assert.equal(typeof chunk.context, 'string');
      assert.equal(chunk.embed_text, undefined);
    }
    // The vector still exists for the reused path: the index is not degraded.
    assert.ok(Array.isArray(longEntry.chunks[0].vector));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a failed auto RAG refresh retries with backoff instead of only logging', async () => {
  const root = tempRoot();
  const previousFetch = globalThis.fetch;
  const previousWarn = console.warn;
  try {
    const store = new MemoryStore(root).init();
    store.remember({ text: 'first local embedding fact', category: 'project_facts' }, { confirm: true });
    const endpoint = normalizeExternal({ baseUrl: 'http://127.0.0.1:54322', model: 'mock-embed' });
    const fake = async (url, init) => {
      if (url.endsWith('/embeddings')) {
        const body = JSON.parse(init.body);
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        return new Response(JSON.stringify({ data: inputs.map(() => ({ embedding: [1, 0] })) }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };
    await buildRagIndex(store, endpoint, { fetchImpl: fake });
    globalThis.fetch = fake;
    const config = normalizeConfig({
      root,
      ragMount: true,
      ragMode: 'embedding',
      externalEmbedBaseUrl: 'http://127.0.0.1:54322',
      externalEmbedModel: 'mock-embed',
    });

    /** @type {string[]} */
    const warnings = [];
    console.warn = (message) => { warnings.push(String(message)); };
    let calls = 0;
    const failing = async () => { calls += 1; return { ok: false, error: '连接被拒绝' }; };
    // retryDelays is a test hook so the schedule does not have to be 30s long.
    assert.equal(scheduleLocalRagRefresh(config, store, {
      delayMs: 0, buildImpl: failing, retryDelays: [50, 50],
    }), true);

    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    // Real timers are deliberately used here; a loaded CI runner can fire the
    // 50 ms retries before the next fixed sleep observes them. Poll for the
    // target instead of asserting an exact count at one wall-clock instant.
    const waitForCalls = async (target) => {
      const deadline = Date.now() + 2000;
      while (calls < target && Date.now() < deadline) await wait(10);
      return calls;
    };
    assert.equal(await waitForCalls(1), 1, 'the debounced attempt runs');
    assert.ok(await waitForCalls(2) >= 2, 'a failure schedules the first retry');
    assert.equal(await waitForCalls(3), 3, 'and a second retry');
    await wait(120);
    assert.equal(calls, 3, 'the retry budget is spent, not an endless loop');
    assert.ok(warnings.some((line) => line.includes('自动 RAG 索引刷新失败')), 'failures stay visible in the log');
    // The schedule itself is the shipped one when no test hook is given.
    assert.equal(retryDelayFor(0), AUTO_INDEX_RETRY_MS[0]);
    assert.equal(retryDelayFor(AUTO_INDEX_RETRY_MS.length), 0);
  } finally {
    console.warn = previousWarn;
    globalThis.fetch = previousFetch;
    cancelRagRefresh();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('local RAG auto-refresh is debounced and never runs for a cloud endpoint', async () => {
  const root = tempRoot();
  const previousFetch = globalThis.fetch;
  try {
    const store = new MemoryStore(root).init();
    store.remember({ text: 'first local embedding fact', category: 'project_facts' }, { confirm: true });
    const endpoint = normalizeExternal({
      baseUrl: 'http://127.0.0.1:54321',
      model: 'mock-embed',
    });
    const fake = async (url, init) => {
      if (url.endsWith('/embeddings')) {
        const body = JSON.parse(init.body);
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        return new Response(JSON.stringify({
          data: inputs.map(() => ({ embedding: [1, 0] })),
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };
    await buildRagIndex(store, endpoint, { fetchImpl: fake });
    assert.equal(ragStats(root).built, true);
    globalThis.fetch = fake;

    store.remember({ text: 'second local embedding fact', category: 'ui_facts' }, { confirm: true });
    const local = normalizeConfig({
      root,
      ragMount: true,
      ragMode: 'embedding',
      externalEmbedBaseUrl: 'http://127.0.0.1:54321',
      externalEmbedModel: 'mock-embed',
    });
    assert.equal(scheduleLocalRagRefresh(local, store, { delayMs: 60000 }), true);
    cancelRagRefresh();
    assert.equal(await flushRagRefresh(root), false, 'cancelled refresh must not remain pending');
    assert.equal(scheduleLocalRagRefresh(local, store, { delayMs: 0 }), true);
    assert.equal(await flushRagRefresh(root), true);
    assert.equal(ragStats(root).docs, 2);

    const cloud = normalizeConfig({
      root,
      ragMount: true,
      ragMode: 'embedding',
      externalEmbedBaseUrl: 'https://embed.example.com',
      externalEmbedModel: 'mock-embed',
    });
    assert.equal(scheduleLocalRagRefresh(cloud, store, { delayMs: 0 }), false);
  } finally {
    globalThis.fetch = previousFetch;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('retrieval modes apply globally and per feature', () => {
  const defaults = normalizeConfig({});
  assert.equal(defaults.retrievalMode, 'auto');
  assert.equal(defaults.ragMode, 'auto');
  assert.equal(defaults.ragMaxDocs, 1000);
  assert.equal(normalizeConfig({ retrievalMode: 'local' }).retrievalMode, 'local');
  // Auto is the default, but an explicit local mode remains the opt-out.
  assert.equal(normalizeConfig({ retrievalMode: 'auto' }).retrievalMode, 'auto');
  // A turn freezes the concrete mode; auto itself is never frozen.
  freezeRetrievalMode('turn-session', 'hybrid');
  assert.equal(retrievalModeForSession('turn-session'), 'hybrid');
  freezeRetrievalMode('turn-session', 'auto');
  assert.equal(retrievalModeForSession('turn-session'), 'hybrid');
  clearRetrievalMode('turn-session');
  assert.equal(retrievalModeForSession('turn-session'), null);
  const config = normalizeConfig({
    retrievalMode: 'hybrid',
    retrievalOverrides: { knowledge: 'local', context: '' },
  });
  assert.equal(config.retrievalMode, 'hybrid');
  assert.equal(config.retrievalOverrides.knowledge, 'local');
  assert.equal(retrievalModeFor(config, 'knowledge'), 'local');
  assert.equal(retrievalModeFor(config, 'context'), 'hybrid');
  const effective = effectivePluginConfig(config);
  assert.equal(effective.ragMode, 'local');
  assert.equal(effective.ragMount, false);
  assert.equal(effective.retrievalModes.context, 'hybrid');
  // Legacy fields migrate into the unified retrieval mode.
  assert.equal(normalizeConfig({ ragMode: 'embedding' }).retrievalMode, 'embedding');
  assert.equal(normalizeConfig({ ragMount: true }).retrievalMode, 'hybrid');
  assert.equal(normalizeConfig({ retrievalMode: 'local' }).ragMount, false);
  assert.deepEqual(
    normalizeConfig({ retrievalOverrides: { context: 'local', bogus: 'hybrid' } }).retrievalOverrides,
    { context: 'local' },
  );
});

test('a routed local base drops the cloud key bound to another origin', () => {
  assert.equal(routedKey('sk-live', 'https://api.example.com/v1', 'https://api.example.com/v1'), 'sk-live');
  // local engine routing replaces the base: the key must not follow it.
  assert.equal(routedKey('sk-live', 'https://api.example.com/v1', 'http://127.0.0.1:54321/v1'), '');
  assert.equal(routedKey('sk-live', '', 'http://127.0.0.1:54321/v1'), '');
  assert.equal(routedKey('', 'https://api.example.com/v1', 'http://127.0.0.1:54321/v1'), '');
});

test('RAG modes distinguish embedding-only from the two-model mode', () => {
  const embeddingOnly = {
    externalEmbedModel: 'bge-m3',
    externalEmbedBaseUrl: 'http://127.0.0.1:54321',
  };
  assert.equal(ragModeStatus(embeddingOnly, 'embedding').ready, true);
  assert.equal(ragModeStatus({ externalEmbedModel: 'bge-m3' }, 'embedding').ready, false,
    'a model name without a base URL is not a usable endpoint');
  assert.equal(ragModeStatus(embeddingOnly, 'hybrid').ready, false);
  assert.deepEqual(ragModeStatus(embeddingOnly, 'hybrid').missing, [
    'Rerank 模型（externalRerankModel）',
    'Rerank 服务地址（externalRerankBaseUrl）',
  ]);
  assert.equal(ragModeStatus({}, 'local').ready, true);
  assert.equal(ragModeStatus({}, 'local').missing.length, 0);
  assert.equal(normalizeConfig({ ragMount: true }).ragMode, 'hybrid');
  assert.equal(normalizeConfig({ ragMode: 'embedding' }).ragMount, true);
  assert.equal(normalizeConfig({ ragMode: 'local' }).ragMount, false);
});

test('concurrent RAG builds serialize and a stale writer lock is ignored', async () => {
  const root = tempRoot();
  const docs = Array.from({ length: 6 }, (_, index) => ({
    doc_id: `k_${index}`,
    text: `text-${index}`,
    category: index % 2 === 0 ? 'ui_facts' : 'errors_fixes',
    source: 'user',
  }));
  const store = { root, documents: () => docs };
  const fake = async (url, init) => {
    const body = JSON.parse(init.body);
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    return new Response(JSON.stringify({
      data: inputs.map((text) => {
        const vector = [0, 0, 0, 0, 0, 0];
        const index = Number(String(text).split('-')[1]);
        vector[Number.isInteger(index) ? index % 6 : 0] = 1;
        return { embedding: vector };
      }),
    }), { status: 200 });
  };
  // A stale lock whose owner pid is dead must be reclaimed promptly, without
  // waiting for LOCK_STALE_MS or freezing the event loop.
  fs.mkdirSync(path.join(root, 'rag'), { recursive: true });
  const lockFile = path.join(root, 'rag', '.lock');
  fs.writeFileSync(lockFile, JSON.stringify({
    pid: 99999999,
    at: new Date(Date.now() - 5_000).toISOString(),
  }));
  const lockStarted = Date.now();

  const [a, b] = await Promise.all([
    buildRagIndex(store, localExternal(), { fetchImpl: fake }),
    buildRagIndex(store, localExternal(), { fetchImpl: fake }),
  ]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.ok(Date.now() - lockStarted < 2_000, 'dead writer lock should not wait for the full stale window');
  const manifest = JSON.parse(fs.readFileSync(ragManifestPath(root), 'utf8'));
  assert.equal(manifest.count, docs.length);
  assert.equal(fs.existsSync(lockFile), false);
  const candidates = ragCandidates(store, [1, 1, 1, 1, 1, 1], { topK: 10 });
  assert.equal(candidates.ok, true);
  assert.equal(candidates.candidates.length, 6);
  // The shard is only a cache: a document missing from the live store (forgotten
  // or never present) must not be returned from the index.
  const textOnly = { root, documents: () => [] };
  assert.equal(ragCandidates(textOnly, [1, 1, 1, 1, 1, 1], { topK: 10 }).candidates.length, 0);
});

test('query router sends metrics to SQL and fuzzy questions to vectors', () => {
  assert.equal(routeKnowledgeQuery('知识一共有多少条').route, 'sql');
  assert.equal(routeKnowledgeQuery('按分类统计知识数量').route, 'sql');
  assert.equal(routeKnowledgeQuery('k_5ec4c66a 是什么').route, 'sql');
  assert.equal(routeKnowledgeQuery('最近 3 条知识').route, 'sql');
  assert.equal(routeKnowledgeQuery('如何清理上下文').route, 'vector');
  assert.equal(routeKnowledgeQuery('错误修复有多少条，相关文档有哪些').route, 'hybrid');
  assert.equal(translateToSql('知识一共有多少条').kind, 'count');
  assert.equal(translateToSql('按分类统计知识数量').kind, 'group');
  assert.equal(translateToSql('k_5ec4c66a 是什么').kind, 'exact');
  assert.equal(translateToSql('最近 3 条知识').kind, 'recent');
  assert.equal(translateToSql('如何清理上下文'), null);
  // A bare "最多" is not a category/source aggregate; it must not turn into a
  // confident SQL answer about workflow_rules.
  assert.equal(routeKnowledgeQuery('哪个方案最多坑').route, 'vector');
  assert.equal(translateToSql('哪个方案最多坑'), null);
  assert.equal(translateToSql('哪个分类最多').kind, 'top');
  assert.equal(translateToSql('未确认的模型自述有几条').kind, 'unverified');
  // The caller's top_k reaches SQL listings instead of a fixed LIMIT 20; a
  // request without one keeps the historical window.
  const listedClaims = translateToSql('列出未确认的模型自述', { limit: 7 });
  assert.equal(listedClaims.kind, 'unverified');
  assert.match(listedClaims.sql, /LIMIT 7$/);
  const listedTag = translateToSql('标签项目事实有哪些', { limit: 9 });
  assert.equal(listedTag.kind, 'tag');
  assert.match(listedTag.sql, /LIMIT 9$/);
  assert.match(translateToSql('列出未确认的模型自述').sql, /LIMIT 20$/);
  // Tag names are not greedy Chinese prefixes: "标签项目事实" used to capture
  // only "实" and search for '%实%'. Membership is exact now, not a LIKE.
  const tag = translateToSql('标签项目事实');
  assert.equal(tag.kind, 'tag');
  assert.deepEqual(tag.params, ['项目事实']);
  assert.match(tag.sql, /json_each\(knowledge_docs\.tags\) WHERE json_each\.value = \?/);
  // The tag has no delimiter from a following question phrase; capture must not
  // turn "项目事实有多少条" into a literal tag that matches nothing.
  for (const question of [
    '标签为项目事实有多少条',
    '统计标签项目事实的数量',
    '标签项目事实有多少条',
  ]) {
    const plan = translateToSql(question);
    assert.equal(plan.kind, 'count', question);
    assert.deepEqual(plan.params, ['项目事实'], question);
    assert.match(plan.sql, /COUNT\(\*\)/);
  }
  // "最近" alone means a list, but a count question still asks for COUNT(*).
  assert.equal(translateToSql('最近 3 条知识').kind, 'recent');
  assert.equal(translateToSql('最近有多少条').kind, 'count');
  assert.equal(routeKnowledgeQuery('最近有多少条').route, 'sql');
  // Bare "最近" and a content "几个" must not hijack the query into SQL.
  assert.equal(routeKnowledgeQuery('最近端口老冲突').route, 'vector');
  assert.equal(translateToSql('端口配置有几个注意点'), null);
  assert.equal(routeKnowledgeQuery('端口配置有几个注意点').route, 'vector');
  // "按标签 X 统计" is a count, not a 20-row tag listing.
  const tagCount = translateToSql('按标签 项目事实 统计');
  assert.equal(tagCount.kind, 'count');
  assert.deepEqual(tagCount.params, ['项目事实']);
  assert.match(tagCount.sql, /COUNT\(\*\)/);
  assert.equal(routeKnowledgeQuery('按标签 项目事实 统计').route, 'sql');

  // Knowledge categories, not archive categories. These six used to be
  // unrecognised, so the filter silently disappeared or always matched zero.
  assert.equal(categoryOf('工作流规则'), 'workflow_rules');
  assert.equal(categoryOf('workflow_rules'), 'workflow_rules');
  assert.equal(categoryOf('工具接口'), 'tools_apis');
  assert.equal(categoryOf('项目事实'), 'project_facts');
  assert.equal(categoryOf('action_logs'), null);
  assert.deepEqual(translateToSql('工作流规则有多少条').params, ['workflow_rules']);
  assert.deepEqual(translateToSql('工具接口有多少条').params, ['tools_apis']);
  // `action_logs` is an archive category: it must not become a knowledge filter
  // that can only ever return zero.
  assert.deepEqual(translateToSql('action_logs 有多少条').params, []);

  // Counting the corpus must not swallow content questions: a bare substring
  // match on 库/文档 turned 数据库端口 / 库存管理 into a confident COUNT(*).
  for (const question of ['数据库端口有几个', '库存管理有几个步骤', '仓库里有几个包', '文档有几个字段']) {
    assert.equal(translateToSql(question), null, question);
    assert.equal(routeKnowledgeQuery(question).route, 'vector', question);
  }
  // "有几个分类" asks for the distribution, not the document total.
  assert.equal(translateToSql('知识库有几个分类').kind, 'group');
  assert.equal(translateToSql('记忆有几个类型').kind, 'group');

  // "按标签统计 / 各标签数量 / 标签分布" are distributions over tags; treating
  // 统计/数量/分布 as the tag name produced `tags LIKE '%统计%'` and n=0.
  for (const question of ['按标签统计', '各标签数量', '标签分布', '标签占比', '按标签排行']) {
    const plan = translateToSql(question);
    assert.equal(plan.kind, 'group', question);
    assert.match(plan.sql, /json_each\(knowledge_docs\.tags\)/, question);
  }
  assert.equal(routeKnowledgeQuery('按标签统计').route, 'sql');

  // A "recent N" list keeps the tag/category filter it was asked for; dropping
  // it returned the globally newest rows, which answers a different question.
  const recentTag = translateToSql('列出标签 端口冲突 最近 5 条');
  assert.equal(recentTag.kind, 'recent');
  assert.deepEqual(recentTag.params, ['端口冲突', 5]);
  const recentCategory = translateToSql('显示分类 errors_fixes 最近 5 条');
  assert.equal(recentCategory.kind, 'recent');
  assert.deepEqual(recentCategory.params, ['errors_fixes', 5]);
  const recentSubject = translateToSql('最近 5 条端口冲突记录');
  assert.equal(recentSubject.kind, 'recent');
  assert.deepEqual(recentSubject.params, ['端口冲突', '端口冲突', 5]);
  assert.match(recentSubject.sql, /instr\(tags, \?\)/);

  // Arabic and Chinese numerals must reach the same channel with the same limit;
  // `最近三条` used to land on the vector channel while its digits twin used SQL.
  const arabic = translateToSql('最近3条端口冲突记录');
  const chinese = translateToSql('最近三条端口冲突记录');
  assert.equal(arabic.kind, 'recent');
  assert.equal(chinese.kind, 'recent');
  assert.deepEqual(arabic.params, chinese.params);
  assert.equal(arabic.params.at(-1), 3);
  assert.equal(routeKnowledgeQuery('最近三条端口冲突记录').route, 'sql');
  assert.equal(parseCountToken('三'), 3);
  assert.equal(parseCountToken('十'), 10);
  assert.equal(parseCountToken('十二'), 12);
  assert.equal(parseCountToken('二十三'), 23);
  assert.equal(parseCountToken('几'), 0);
  assert.equal(parseCountToken(''), 0);

  // The tag distribution has to run, not just translate: json_each is the only
  // relation that can group a JSON array column.
  const taggedDocs = [
    { doc_id: 'k_tag_a', category: 'project_facts', source: 'doc', tags: ['端口冲突', 'dsh'], text: 'a', updated_at: '2026-01-01' },
    { doc_id: 'k_tag_b', category: 'project_facts', source: 'doc', tags: ['端口冲突'], text: 'b', updated_at: '2026-01-02' },
  ];
  const distribution = runSqlQuery(taggedDocs, '按标签统计');
  if (distribution.ok === true) {
    assert.deepEqual(distribution.rows.map((row) => [row.label, row.n]), [['端口冲突', 2], ['dsh', 1]]);
  } else {
    // Only acceptable when this Node has no node:sqlite at all.
    assert.match(String(distribution.error), /node:sqlite/, String(distribution.error));
  }
});

test('raw SQL is accepted only as one read-only statement', () => {
  assert.equal(isSafeSelect('SELECT COUNT(*) FROM knowledge_docs'), true);
  assert.equal(isSafeSelect('select * from knowledge_docs where category = ?'), true);
  assert.equal(isSafeSelect('DELETE FROM knowledge_docs'), false);
  assert.equal(isSafeSelect('SELECT 1; DROP TABLE knowledge_docs'), false);
  assert.equal(isSafeSelect('SELECT * FROM knowledge_docs;'), true);
  // Keywords and semicolons inside literals/comments are not SQL structure.
  assert.equal(isSafeSelect("SELECT * FROM knowledge_docs WHERE text LIKE '%delete%'"), true);
  assert.equal(isSafeSelect("SELECT ';' AS semi"), true);
  assert.equal(isSafeSelect('SELECT 1 AS with'), true);
  assert.equal(isSafeSelect('SELECT 1 AS "with"'), true);
  assert.equal(isSafeSelect('SELECT 1 -- delete\n'), true);
  assert.equal(isSafeSelect('SELECT 1 /* drop */'), true);
  assert.equal(isSafeSelect("SELECT 'unterminated"), false);
  assert.equal(isSafeSelect('SELECT 1 /* unterminated'), false);
  assert.equal(isSafeSelect('SELECT 1; DELETE FROM knowledge_docs'), false);
  assert.equal(translateToSql("SELECT * FROM knowledge_docs WHERE text LIKE '%delete%'").kind, 'raw');
  assert.equal(translateToSql('DELETE FROM knowledge_docs'), null);
  // A non-recursive CTE is still one read-only statement.
  assert.equal(isSafeSelect('WITH x AS (SELECT 1 AS n) SELECT * FROM x'), true);
  // SQLite accepts a self-referencing CTE even without the RECURSIVE keyword,
  // and there is no execution step limit on the synchronous path.
  assert.equal(
    isSafeSelect('WITH c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT count(*) FROM c'),
    false,
  );
  assert.equal(
    isSafeSelect('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT count(*) FROM c'),
    false,
  );
  assert.equal(
    isSafeSelect('SELECT * FROM (WITH c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT count(*) FROM c)'),
    false,
  );
  // Quoted identifiers must not hide the self-reference: sqlWithoutLiterals()
  // blanks them, so the CTE check has to tokenize the original text.
  assert.equal(
    isSafeSelect('WITH c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM "c") SELECT count(*) FROM c LIMIT 5'),
    false,
  );
  assert.equal(
    isSafeSelect('WITH c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM `c`) SELECT count(*) FROM c'),
    false,
  );
  assert.equal(
    isSafeSelect('WITH c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM [c]) SELECT count(*) FROM c'),
    false,
  );
  assert.equal(
    isSafeSelect('WITH "c"(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM "c") SELECT count(*) FROM "c"'),
    false,
  );
  // A self-reference does not have to be the first table in the FROM list.
  const commaRecursive = 'WITH c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM knowledge_docs, c) SELECT count(*) FROM c';
  assert.equal(isSafeSelect(commaRecursive), false);
  assert.equal(translateToSql(commaRecursive), null);
  assert.equal(
    isSafeSelect('WITH c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM knowledge_docs AS a, c AS b) SELECT count(*) FROM c'),
    false,
  );
  assert.equal(
    isSafeSelect('WITH c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM (knowledge_docs, c)) SELECT count(*) FROM c'),
    false,
  );
  // A schema-qualified column reference names the table once. Counting the raw
  // string `knowledge_docs` rejected `json_each(knowledge_docs.tags)` even
  // though the FROM list had the table only once.
  assert.equal(isSafeSelect('SELECT knowledge_docs.doc_id FROM knowledge_docs WHERE knowledge_docs.category = \'a\''), true);
  assert.equal(
    isSafeSelect('SELECT knowledge_docs.doc_id, j.value FROM knowledge_docs, json_each(knowledge_docs.tags) j'),
    true,
  );
  assert.equal(isSafeSelect('SELECT * FROM knowledge_docs a, knowledge_docs b'), false);
  // A JSON table-valued function may be joined: it expands one column of the
  // single knowledge_docs relation and cannot reach a second table.
  assert.equal(isSafeSelect("SELECT j.value FROM knowledge_docs d JOIN json_each(d.tags) j ON j.value = 'x'"), true);
  assert.equal(isSafeSelect('SELECT * FROM knowledge_docs d JOIN json_tree(d.tags) j'), true);
  // Any other JOIN target is still rejected (cartesian product / second table).
  assert.equal(isSafeSelect('SELECT * FROM knowledge_docs JOIN other_table'), false);
  assert.equal(isSafeSelect('SELECT * FROM knowledge_docs JOIN knowledge_docs'), false);
  // Only the owned relation is visible: catalog tables and pragma table
  // functions are outside the channel even though SQLite can answer them.
  assert.equal(isSafeSelect('SELECT * FROM sqlite_master'), false);
  assert.equal(isSafeSelect('SELECT * FROM sqlite_schema'), false);
  assert.equal(isSafeSelect('SELECT * FROM sqlite_temp_master'), false);
  assert.equal(isSafeSelect('SELECT * FROM "sqlite_master"'), false);
  assert.equal(isSafeSelect('SELECT * FROM [sqlite_master]'), false);
  assert.equal(isSafeSelect("SELECT * FROM pragma_table_info('knowledge_docs')"), false);
  assert.equal(isSafeSelect('SELECT * FROM (SELECT * FROM sqlite_master)'), false);
  assert.equal(isSafeSelect('WITH bad AS (SELECT * FROM sqlite_master) SELECT * FROM bad'), false);
  // A schema qualifier is judged by the table name, not the schema name.
  assert.equal(isSafeSelect('SELECT * FROM main.knowledge_docs'), true);
  assert.equal(isSafeSelect('SELECT * FROM main.sqlite_master'), false);
  // Quoted columns and strings in a non-recursive CTE are still ordinary data.
  assert.equal(isSafeSelect('WITH "c" AS (SELECT 1) SELECT * FROM "c"'), true);
  assert.equal(isSafeSelect('WITH x AS (SELECT "text" AS t FROM knowledge_docs) SELECT * FROM x'), true);
  // A relation the route does not own is rejected even inside a CTE body; the
  // old gate let it through and only the "no such table" error surfaced.
  assert.equal(isSafeSelect('WITH x AS (SELECT * FROM knowledge_docs, other) SELECT * FROM x'), false);
  assert.equal(isSafeSelect("WITH x AS (SELECT 'FROM \"c\"' AS t) SELECT * FROM x"), true);
});

test('SQL route answers counts and groups from the JSON base', (t) => {
  if (!sqliteAvailable()) {
    t.skip('node:sqlite is unavailable on this Node build');
    return;
  }
  const store = new MemoryStore(tempRoot()).init();
  store.remember({ doc_id: 'k_abc12345', text: '界面按钮位置', category: 'ui_facts', source: 'agent', tags: ['ui'] });
  store.remember({ doc_id: 'k_b', text: '超时重试三次', category: 'errors_fixes', source: 'user' });
  store.remember({ doc_id: 'k_c', text: '发布前跑测试', category: 'errors_fixes', source: 'user' });

  const total = runSqlQuery(store, '知识一共有多少条');
  assert.equal(total.ok, true);
  assert.equal(total.rows[0].n, 3);

  const grouped = runSqlQuery(store, '按分类统计知识数量');
  assert.equal(grouped.ok, true);
  const byCategory = Object.fromEntries(grouped.rows.map((row) => [row.label, row.n]));
  assert.equal(byCategory.errors_fixes, 2);
  assert.equal(byCategory.ui_facts, 1);

  // Category filter must produce valid SQL (`WHERE` after `FROM`).
  const filteredCount = runSqlQuery(store, '错误修复有多少条');
  assert.equal(filteredCount.ok, true);
  assert.equal(filteredCount.rows[0].n, 2);

  const exact = runSqlQuery(store, 'k_abc12345 是什么');
  assert.equal(exact.ok, true);
  assert.equal(exact.rows[0].doc_id, 'k_abc12345');

  // json_each() is usable both as the FROM relation and joined to the single
  // knowledge_docs table; the latter used to be rejected by the blanket JOIN ban.
  const jsonJoin = runSqlQuery(
    store,
    "SELECT d.doc_id, j.value AS tag FROM knowledge_docs d JOIN json_each(d.tags) j ON j.value = 'ui'",
  );
  assert.equal(jsonJoin.ok, true);
  assert.deepEqual(jsonJoin.rows.map((row) => [row.doc_id, row.tag]), [['k_abc12345', 'ui']]);
  // The qualified-column form names the table once; it must validate and run.
  const jsonQualified = runSqlQuery(
    store,
    "SELECT knowledge_docs.doc_id, j.value AS tag FROM knowledge_docs, json_each(knowledge_docs.tags) j WHERE j.value = 'ui'",
  );
  assert.equal(jsonQualified.ok, true);
  assert.deepEqual(jsonQualified.rows.map((row) => [row.doc_id, row.tag]), [['k_abc12345', 'ui']]);
  const jsonFrom = runSqlQuery(store, "SELECT value FROM json_each('[1,2,3]')");
  assert.equal(jsonFrom.ok, true);
  assert.deepEqual(jsonFrom.rows.map((row) => row.value), [1, 2, 3]);

  const output = formatSqlResult('知识一共有多少条', total);
  assert.match(output, /检索路由：SQL/);
  assert.match(output, /n=3/);

  // The same query works against a merged document list with origin labels.
  const merged = store.documents().map((doc) => ({ ...doc, origin: '本对话' }));
  const mergedTotal = runSqlQuery(merged, '知识一共有多少条');
  assert.equal(mergedTotal.rows[0].n, 3);

  // Raw SQL is the one path where the caller controls the row count; the
  // iterator stops at the visible budget instead of materializing everything.
  const wide = runSqlQuery([], `SELECT 1 AS n${' UNION ALL SELECT 1'.repeat(80)}`);
  assert.equal(wide.ok, true);
  assert.equal(wide.rows.length, 50);

  // Row count is not a memory bound, and the driver materializes the scalar
  // before the post-row check; the bounded constructor must reject 128 MiB
  // before allocating it.
  const oversized = runSqlQuery([], 'SELECT randomblob(134217728) AS blob');
  assert.equal(oversized.ok, false);
  assert.match(oversized.error, /randomblob 请求 134217728 字节/);
  const zeroBlob = runSqlQuery([], 'SELECT zeroblob(134217728) AS blob');
  assert.equal(zeroBlob.ok, false);
  assert.match(zeroBlob.error, /zeroblob 请求 134217728 字节/);
  // printf/format can expand a short format string into an arbitrarily large
  // string; reject them during validation, before SQLite prepares the query.
  const printfHuge = runSqlQuery([], "SELECT printf('%134217728s', '') AS text");
  assert.equal(printfHuge.ok, false);
  assert.equal(isSafeSelect("SELECT printf('%134217728s', '')"), false);
  assert.equal(isSafeSelect("SELECT format('%134217728s', '')"), false);
  assert.equal(isSafeSelect(`SELECT "printf"('%134217728s', '')`), false);
  // hex() doubles its input and group_concat() can aggregate every row; both
  // must be rejected before SQLite allocates their output. substr() only slices
  // an already-bounded value, so it stays available.
  const hexBlob = runSqlQuery([], 'SELECT hex(randomblob(1048576)) AS text');
  assert.equal(hexBlob.ok, false);
  assert.equal(isSafeSelect('SELECT hex(randomblob(1048576))'), false);
  const groupConcat = runSqlQuery([], 'SELECT group_concat(text) AS text FROM knowledge_docs');
  assert.equal(groupConcat.ok, false);
  assert.equal(isSafeSelect('SELECT group_concat(text) FROM knowledge_docs'), false);
  assert.equal(isSafeSelect('SELECT string_agg(text, \',\') FROM knowledge_docs'), false);
  assert.equal(isSafeSelect(`SELECT "group_concat"(text) FROM knowledge_docs`), false);
  assert.equal(isSafeSelect("SELECT substr('abc', 1, 2)"), true);
  const smallBlob = runSqlQuery([], 'SELECT randomblob(1024) AS blob');
  assert.equal(smallBlob.ok, true);
  assert.equal(smallBlob.rows[0].blob.length, 1024);
});

test('aim_search 记录本对话使用并标注权重', async () => {
  const root = tempRoot();
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(root, 'dsh-home');
  try {
    const memoryRoot = path.join(root, 'memory');
    const registered = [];
    apply({
      tools: { register: (tool) => { registered.push(tool); return () => {}; } },
      effect: (fn) => fn(),
      on: () => () => {},
      get: () => undefined,
    }, { root: memoryRoot });
    const memory = registered.find((tool) => tool.name === 'aim_memory');
    const searchTool = registered.find((tool) => tool.name === 'aim_search');
    const execA = {
      agent: { session: { id: 'conv-weight-a', header: { cwd: root }, ownEvents: () => [] } },
    };
    const execB = {
      agent: { session: { id: 'conv-weight-b', header: { cwd: root }, ownEvents: () => [] } },
    };

    await memory.execute({
      action: 'remember',
      doc_id: 'weight_marker_doc',
      text: '权重标记测试：本对话最近使用过的知识应该排得更靠前。',
      category: 'project_facts',
      source: 'user',
    }, execA);

    const first = await searchTool.execute({ query: '权重标记测试', scope: 'session' }, execA);
    assert.match(first, /排序含本对话最近使用权重/);
    assert.match(first, /权重 1\.00（最近使用）/);
    assert.match(first, /weight_marker_doc/);

    // A 的搜索只记录 A 自己的使用记录
    const aStore = new MemoryScopes(memoryRoot).sessionStore(sessionKey('conv-weight-a'));
    const aUsage = aStore.knowledgeUsage();
    assert.ok(Object.keys(aUsage).length >= 1);
    assert.ok(aUsage.weight_marker_doc.count >= 1);

    // A cross-conversation hit must not enter A's usage log (and must not get
    // A's +25% boost on the next search).
    await memory.execute({
      action: 'remember',
      doc_id: 'b_only_doc',
      text: 'B 对话独有的知识，用来验证跨对话使用日志不污染 A。',
      category: 'project_facts',
      source: 'user',
    }, execB);
    new MemoryScopes(memoryRoot).setPublic(sessionKey('conv-weight-b'), true);
    const cross = await searchTool.execute({ query: 'B 对话独有' }, execA);
    assert.match(cross, /b_only_doc/);
    assert.equal(aStore.knowledgeUsage().b_only_doc, undefined);
    assert.match(cross, /权重 0\.00（未使用）/);

    // B never used this knowledge, and can read it only because A is opened.
    new MemoryScopes(memoryRoot).setPublic(sessionKey('conv-weight-a'), true);
    const second = await searchTool.execute({ query: '权重标记测试' }, execB);
    assert.match(second, /weight_marker_doc/);
    assert.match(second, /权重 0\.00（未使用）/);

    // B's search returned A's doc, but B owns no copy of it, so B's usage log
    // stays empty for that foreign doc too.
    const bStore = new MemoryScopes(memoryRoot).sessionStore(sessionKey('conv-weight-b'));
    assert.equal(bStore.knowledgeUsage().weight_marker_doc, undefined);
    assert.ok(aStore.knowledgeUsage().weight_marker_doc.count >= aUsage.weight_marker_doc.count);
  } finally {
    restoreDshHome(previousHome);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('aim_search explicit feedback adjusts local ranking and stays separate from recency', async () => {
  const root = tempRoot();
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(root, 'dsh-home');
  try {
    const memoryRoot = path.join(root, 'memory');
    const registered = [];
    apply({
      tools: { register: (tool) => { registered.push(tool); return () => {}; } },
      effect: (fn) => fn(),
      on: () => () => {},
      get: () => undefined,
    }, { root: memoryRoot });
    const memory = registered.find((tool) => tool.name === 'aim_memory');
    const searchTool = registered.find((tool) => tool.name === 'aim_search');
    const execA = {
      agent: { session: { id: 'conv-feedback', header: { cwd: root }, ownEvents: () => [] } },
    };
    const execB = {
      agent: { session: { id: 'conv-feedback-other', header: { cwd: root }, ownEvents: () => [] } },
    };
    for (const [docId, suffix] of [
      ['k_fb_a', '发布前检查签名标签'],
      ['k_fb_b', '部署后检查健康接口'],
    ]) {
      await memory.execute({
        action: 'remember',
        doc_id: docId,
        text: `反馈门禁测试 ${suffix}`,
        category: 'project_facts',
        source: 'user',
      }, execA);
    }
    const store = new MemoryScopes(memoryRoot).sessionStore(sessionKey('conv-feedback'));
    assert.ok(store.documents().some((doc) => doc.doc_id === 'k_fb_a'));
    assert.ok(store.documents().some((doc) => doc.doc_id === 'k_fb_b'),
      'fixture must keep both documents distinct');
    const helpful = await searchTool.execute({
      feedback: 'helpful', doc_id: 'k_fb_a', scope: 'session',
    }, execA);
    assert.match(helpful, /已记录检索反馈：k_fb_a 有用/);
    assert.match(helpful, /累计有用 1 \/ 无用 0/);
    await searchTool.execute({ feedback: 'unhelpful', doc_id: 'k_fb_b', scope: 'session' }, execA);
    assert.equal(store.knowledgeUsage().k_fb_a.helpful, 1);
    assert.equal(store.knowledgeUsage().k_fb_b.unhelpful, 1);
    store.remember({
      doc_id: 'k_fb_nouse',
      text: '从未检索使用的文档也可以单独反馈。',
      category: 'project_facts',
    }, { confirm: true });
    await store.recordKnowledgeFeedback('k_fb_nouse', 'helpful');
    assert.equal(store.knowledgeUsage().k_fb_nouse.helpful, 1);
    assert.equal(store.knowledgeWeights().k_fb_nouse, 0,
      'feedback alone must not be counted as a recency use');
    await store.recordKnowledgeUsage(['k_fb_nouse']);
    assert.equal(store.knowledgeUsage().k_fb_nouse.helpful, 1,
      'a later usage write must preserve feedback counters');

    const found = await searchTool.execute({ query: '反馈门禁测试', scope: 'session' }, execA);
    assert.ok(found.includes('k_fb_a') && found.includes('k_fb_b'), found);
    assert.ok(found.indexOf('k_fb_a') < found.indexOf('k_fb_b'),
      'helpful feedback should outrank an equally-worded unhelpful document');
    assert.equal(store.knowledgeUsage().k_fb_a.helpful, 1,
      'a later usage write must preserve feedback counters');
    assert.equal(store.knowledgeUsage().k_fb_a.unhelpful ?? 0, 0);

    const cleared = await searchTool.execute({
      feedback: 'clear', doc_id: 'k_fb_a', scope: 'session',
    }, execA);
    assert.match(cleared, /已清除 k_fb_a 的检索反馈/);
    assert.equal(store.knowledgeFeedback().k_fb_a, undefined);
    assert.ok(store.knowledgeUsage().k_fb_a.count >= 1,
      'clearing feedback must keep ordinary usage counters');

    await memory.execute({
      action: 'remember',
      doc_id: 'k_fb_foreign',
      text: '另一对话的文档不能由当前对话写反馈。',
      category: 'project_facts',
      source: 'user',
    }, execB);
    await assert.rejects(
      searchTool.execute({ feedback: 'helpful', doc_id: 'k_fb_foreign', scope: 'all' }, execA),
      /只能对当前对话或共享层/,
    );
  } finally {
    restoreDshHome(previousHome);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('knowledge feedback validates input and handles usage-only or feedback-only entries', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    const first = store.remember({
      text: '反馈边界测试文档：发布前检查签名标签',
      category: 'project_facts',
      source: 'user',
    }, { confirm: true });
    const second = store.remember({
      text: '反馈边界测试文档：部署后检查健康接口',
      category: 'project_facts',
      source: 'user',
    }, { confirm: true });
    const third = store.remember({
      text: '反馈边界测试文档：回滚前检查数据备份',
      category: 'project_facts',
      source: 'user',
    }, { confirm: true });
    await assert.rejects(store.recordKnowledgeFeedback('', 'helpful'), /doc_id/);
    await assert.rejects(store.recordKnowledgeFeedback(undefined, 'helpful'), /doc_id/);
    await assert.rejects(store.recordKnowledgeFeedback(first.doc_id, 'unknown'), /feedback/);
    await assert.rejects(store.recordKnowledgeFeedback('k_missing_feedback', 'helpful'), /未找到/);

    await store.recordKnowledgeFeedback(third.doc_id, 'helpful');
    await store.recordKnowledgeUsage([second.doc_id, third.doc_id]);
    await store.recordKnowledgeFeedback(first.doc_id, 'helpful', { at: '2026-01-02T03:04:05.000Z' });
    assert.equal(store.knowledgeUsage()[first.doc_id].feedback_at, '2026-01-02T03:04:05.000Z');
    assert.deepEqual(store.knowledgeFeedback()[first.doc_id], { helpful: 1, unhelpful: 0 });
    assert.equal(store.knowledgeFeedback()[second.doc_id], undefined,
      'usage without feedback is not an explicit feedback entry');
    // Re-sort a mixed set: one feedback-only entry has no `at`, while usage rows
    // have `at` but no `feedback_at`. Both timestamp fallbacks must stay valid.
    await store.recordKnowledgeUsage([second.doc_id]);

    await store.recordKnowledgeFeedback(second.doc_id, 'clear');
    assert.ok(store.knowledgeUsage()[second.doc_id].count >= 1,
      'clearing a usage row removes only feedback fields');
    await store.recordKnowledgeFeedback(first.doc_id, 'clear');
    assert.equal(store.knowledgeUsage()[first.doc_id], undefined,
      'clearing a feedback-only entry removes it instead of leaving an empty row');
    await store.recordKnowledgeFeedback(first.doc_id, 'clear');
    assert.equal(store.knowledgeUsage()[first.doc_id], undefined);

    await store.recordKnowledgeUsage([first.doc_id]);
    await store.recordKnowledgeFeedback(first.doc_id, 'unhelpful');
    await store.recordKnowledgeUsage([first.doc_id]);
    const kept = store.knowledgeUsage()[first.doc_id];
    assert.equal(kept.unhelpful, 1);
    assert.equal(kept.last_feedback, 'unhelpful');
    assert.equal(kept.count, 2);

    // A malformed usage sidecar must not break feedback for an owned document.
    fs.writeFileSync(store.knowledgeUsageFile, '{"version":1,"docs":null}', 'utf8');
    await store.recordKnowledgeFeedback(first.doc_id, 'helpful');
    assert.equal(store.knowledgeUsage()[first.doc_id].helpful, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('explicit feedback is a bounded prior inside a semantic/local retrieval channel', () => {
  const rows = [
    { doc_id: 'a', score: 0.5, provenance: 'authored', confidence: 0.8, origin_key: 's', origin_scope: 'session' },
    { doc_id: 'b', score: 0.6, provenance: 'authored', confidence: 0.8, origin_key: 's', origin_scope: 'session' },
  ];
  const ranked = rankChannelWithPriors(rows, {}, { key: 's', scope: 'session' }, {
    feedback: {
      a: { helpful: 5, unhelpful: 0 },
      b: { helpful: 0, unhelpful: 5 },
    },
  });
  assert.deepEqual(ranked.map((row) => row.doc_id), ['a', 'b']);
  const quality = 0.85 + 0.15 * 0.8;
  assert.ok(Math.abs(ranked[0].channel_score / (0.5 * quality) - 1.2) < 1e-9);
  assert.ok(Math.abs(ranked[1].channel_score / (0.6 * quality) - 0.8) < 1e-9);
  // Feedback from a foreign owner must not leak into this conversation's rows.
  const foreign = rankChannelWithPriors(rows, {}, { key: 'other', scope: 'session' }, {
    feedback: { a: { helpful: 0, unhelpful: 100 } },
  });
  const base = rankChannelWithPriors(rows, {}, { key: 'other', scope: 'session' });
  assert.deepEqual(foreign.map((row) => row.doc_id), base.map((row) => row.doc_id));
});

test('local embedding identity survives ephemeral port changes', () => {
  const first = embeddingIdentity(normalizeExternal({
    baseUrl: 'http://127.0.0.1:1001', model: 'bge-m3',
  }));
  const second = embeddingIdentity(normalizeExternal({
    baseUrl: 'http://127.0.0.1:1002', model: 'bge-m3',
  }));
  assert.equal(first.space, 'local:bge-m3');
  assert.equal(second.space, first.space);
  assert.equal(sameEmbeddingSpace({ ...first, endpoint: first.endpoint }, second), true);
  // A remote provider with the same model name is still another space.
  const cloud = embeddingIdentity(normalizeExternal({
    baseUrl: 'https://api.example.com/v1', model: 'bge-m3',
  }));
  assert.equal(sameEmbeddingSpace({ ...first, endpoint: first.endpoint }, cloud), false);
});

test('RAG rebuilds every vector when the embedding provider or model changes', async () => {
  const root = tempRoot();
  const docs = [
    { doc_id: 'k_a', text: '面板截图显示按钮位置', category: 'ui_facts', source: 'agent' },
    { doc_id: 'k_b', text: '超时先重试三次', category: 'errors_fixes', source: 'agent' },
  ];
  const store = { root, documents: () => docs };
  const vectorsOf = (dim) => async (url, init) => {
    const body = JSON.parse(init.body);
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    return new Response(JSON.stringify({
      data: inputs.map((text) => ({
        embedding: Array.from({ length: dim }, (_, index) => (index === 0 ? text.length : 0)),
      })),
    }), { status: 200 });
  };
  const endpointA = normalizeExternal({ baseUrl: 'http://127.0.0.1:8080', model: 'bge-m3' });
  const first = await buildRagIndex(store, endpointA, { fetchImpl: vectorsOf(3) });
  assert.equal(first.dim, 3);
  assert.equal(first.changed, false);
  assert.ok(ragStats(root).endpoint.endsWith('/v1'));

  // Same provider + model: unchanged documents keep their vectors.
  const same = await buildRagIndex(store, endpointA, { fetchImpl: vectorsOf(3) });
  assert.equal(same.embedded, 0);

  // Same model name, another provider, another dimension: nothing is reused.
  const endpointB = normalizeExternal({ baseUrl: 'https://api.siliconflow.cn/v1', model: 'bge-m3' });
  const switched = await buildRagIndex(store, endpointB, { fetchImpl: vectorsOf(5) });
  assert.equal(switched.ok, true);
  assert.equal(switched.changed, true);
  assert.equal(switched.embedded, 2);
  assert.equal(switched.dim, 5);
  const reopened = readRagIndex(root);
  assert.equal(reopened.dim, 5);
  assert.equal(reopened.endpoint, 'https://api.siliconflow.cn/v1');
  for (const entry of Object.values(reopened.docs)) assert.equal(entry.vector.length, 5);

  // A query embedded at the old dimension is refused instead of scoring zeros.
  const oldQuery = ragCandidates(store, [1, 0, 0], {});
  assert.equal(oldQuery.ok, false);
  assert.equal(oldQuery.reason, 'dim-mismatch');
  assert.equal(oldQuery.indexDim, 5);
  const fresh = ragCandidates(store, [1, 0, 0, 0, 0], {
    model: 'bge-m3', endpoint: 'https://api.siliconflow.cn/v1',
  });
  assert.equal(fresh.ok, true);
  // Even with the same dimension, model/endpoint drift is reported.
  assert.equal(ragCandidates(store, [1, 0, 0, 0, 0], { model: 'other' }).reason, 'model-mismatch');
  assert.equal(ragCandidates(store, [1, 0, 0, 0, 0], {
    model: 'bge-m3', endpoint: 'https://other.example/v1',
  }).reason, 'endpoint-mismatch');
});

test('RAG rebuild never mixes dimensions when the endpoint changes its output', async () => {
  const root = tempRoot();
  const docs = [{ doc_id: 'k_a', text: 'alpha', category: 'ui_facts', source: 'agent' }];
  const store = { root, documents: () => docs };
  const vectorsOf = (dim) => async (url, init) => {
    const body = JSON.parse(init.body);
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    return new Response(JSON.stringify({
      data: inputs.map(() => ({ embedding: Array.from({ length: dim }, (_, index) => (index === 0 ? 1 : 0)) })),
    }), { status: 200 });
  };
  const endpoint = localExternal();
  await buildRagIndex(store, endpoint, { fetchImpl: vectorsOf(3) });
  // A new document arrives after the server silently changed to 4 dimensions.
  docs.push({ doc_id: 'k_b', text: 'beta', category: 'errors_fixes', source: 'agent' });
  const rebuilt = await buildRagIndex(store, endpoint, { fetchImpl: vectorsOf(4) });
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.dim, 4);
  assert.equal(rebuilt.embedded, 2);
  const index = readRagIndex(root);
  assert.equal(index.dim, 4);
  assert.equal(index.docs.k_a.vector.length, 4);
  assert.equal(index.docs.k_b.vector.length, 4);
});

test('RAG build dedupes near-identical documents by embedding', async () => {
  const root = tempRoot();
  const docs = [
    { doc_id: 'k_new', text: '面板范围是两级目录（新）', category: 'ui_facts', source: 'agent', updated_at: '2026-01-03' },
    { doc_id: 'k_old', text: '面板范围是两级目录（旧）', category: 'ui_facts', source: 'agent', updated_at: '2026-01-02' },
    { doc_id: 'k_other_cat', text: '面板范围是两级目录（跨分类）', category: 'project_facts', source: 'user', updated_at: '2026-01-01' },
    { doc_id: 'k_distinct', text: '数据库迁移前必须备份', category: 'ui_facts', source: 'user', updated_at: '2026-01-01' },
  ];
  const store = { root, documents: () => docs };
  const fake = async (url, init) => {
    const body = JSON.parse(init.body);
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    return new Response(JSON.stringify({
      data: inputs.map((text) => ({
        embedding: String(text).includes('面板') ? [1, 0, 0] : [0, 1, 0],
      })),
    }), { status: 200 });
  };
  try {
    const built = await buildRagIndex(store, localExternal(), { fetchImpl: fake });
    assert.equal(built.ok, true);
    // k_old is a near-duplicate of k_new in the same category; the cross-category
    // document and the distinct fact stay indexed.
    assert.equal(built.indexed, 3);
    assert.equal(built.deduped, 1);
    assert.equal(built.duplicates[0].doc_id, 'k_old');
    assert.equal(built.duplicates[0].duplicate_of, 'k_new');
    assert.ok(built.duplicates[0].similarity >= 0.95);
    const index = readRagIndex(root);
    assert.equal(index.docs.k_old, undefined);
    assert.ok(index.docs.k_new);
    assert.ok(index.docs.k_other_cat);
    assert.ok(index.docs.k_distinct);
    assert.equal(ragStats(root).docs, 3);
    assert.equal(ragStats(root).deduped, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('auto turn decisions stay out of retrieval and are capped', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    store.init();
    fs.mkdirSync(store.decisionDir, { recursive: true });
    const now = Date.now();
    for (let index = 0; index < 3; index += 1) {
      const file = path.join(store.decisionDir, `decision_auto_t${index + 1}_x${index}.json`);
      fs.writeFileSync(file, JSON.stringify({
        decision_id: `decision_auto_t${index + 1}_x${index}`,
        decision: 'edited src/app.js',
        outcome: 'observed',
        created_at: new Date(now - (10 - index) * 60000).toISOString(),
      }));
      const stamp = new Date(now - (10 - index) * 60000);
      fs.utimesSync(file, stamp, stamp);
    }
    // Instrumentation is not a knowledge document: neither the corpus nor a
    // search may surface per-turn "I touched a file" rows.
    assert.equal(store.documents().length, 0);
    assert.equal(store.search('edited src/app.js').length, 0);

    // The hard cap keeps the newest instrumentation, even with retention off.
    store.pruneAutoDecisions(0, 2);
    const left = fs.readdirSync(store.decisionDir).filter((name) => name.startsWith('decision_auto_')).sort();
    assert.deepEqual(left, ['decision_auto_t2_x1.json', 'decision_auto_t3_x2.json']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('SQL route blocks extension loading, joins and unbounded raw selects', (t) => {
  if (!sqliteAvailable()) {
    t.skip('node:sqlite is unavailable on this Node build');
    return;
  }
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    store.remember({ text: '归档分类要稳定', category: 'project_facts', source: 'user' });

    assert.equal(isSafeSelect("SELECT load_extension('/tmp/x')"), false);
    assert.equal(isSafeSelect("SELECT readfile('/etc/passwd')"), false);
    assert.equal(translateToSql("SELECT load_extension('/tmp/x')"), null);
    assert.equal(isSafeSelect('SELECT count(*) FROM knowledge_docs a, knowledge_docs b'), false);
    assert.equal(isSafeSelect('SELECT * FROM knowledge_docs a JOIN knowledge_docs b'), false);
    // A CTE referenced through a comma join is still a self cross join; the
    // outer LIMIT 50 cannot stop `count(*)` from materialising N^4 rows.
    assert.equal(isSafeSelect('WITH x AS (SELECT * FROM knowledge_docs) SELECT count(*) FROM x, x, x, x'), false);
    assert.equal(isSafeSelect('WITH x AS (SELECT * FROM knowledge_docs) SELECT * FROM x, x'), false);
    assert.equal(isSafeSelect('WITH x AS (SELECT * FROM knowledge_docs) SELECT * FROM (x, x)'), false);
    assert.equal(isSafeSelect('WITH x AS (SELECT * FROM knowledge_docs) SELECT count(*) FROM x'), true);
    assert.equal(translateToSql('WITH x AS (SELECT * FROM knowledge_docs) SELECT count(*) FROM x, x, x, x'), null);

    const plan = translateToSql('SELECT * FROM knowledge_docs');
    assert.match(plan.sql, /LIMIT 50/, 'raw SQL 必须被外层 LIMIT 包住');
    const result = runSqlQuery(store, 'SELECT * FROM knowledge_docs');
    assert.equal(result.ok, true);
    assert.ok(result.rows.length <= 50);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('raw SQL plans wrap the caller body in a CTE before the outer LIMIT', () => {
  const plan = translateToSql('SELECT doc_id FROM knowledge_docs ORDER BY random()');
  assert.equal(plan.kind, 'raw');
  assert.match(plan.sql, /^WITH q AS \(/);
  assert.match(plan.sql, /LIMIT 50$/);
  // A closing parenthesis plus a comment must not be able to comment out the cap.
  const attack = translateToSql('SELECT doc_id FROM knowledge_docs ORDER BY random()) --');
  assert.ok(attack === null || /LIMIT 50$/.test(attack.sql));
});

test('configureLibraryCache applies a production budget and floor', () => {
  try {
    configureLibraryCache({ maxBytes: 2 * 1024 * 1024, minEntries: 3, minBytes: 1024 });
    const stats = __retrievalCacheStats();
    assert.equal(stats.budget, 2 * 1024 * 1024);
    assert.equal(stats.minEntries, 3);
    assert.equal(stats.minBytes, 1024);
  } finally {
    configureLibraryCache({ maxBytes: 64 * 1024 * 1024, minEntries: 1, minBytes: 0 });
  }
});

test('a dead embedding endpoint is not retried on every search', async () => {
  const root = tempRoot();
  const previousFetch = globalThis.fetch;
  try {
    const store = new MemoryStore(root).init();
    store.remember({ text: 'alpha fact', category: 'project_facts' }, { confirm: true });
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      throw new Error('ECONNREFUSED');
    };
    const config = normalizeConfig({
      root,
      ragMode: 'embedding',
      externalEmbedBaseUrl: 'http://127.0.0.1:59999',
      externalEmbedModel: 'mock-embed',
    });
    const sources = [{ store, label: '本对话', key: 's1', scope: 'session' }];
    const first = await searchWithRag(config, sources, 'alpha', { topK: 3, store });
    assert.equal(first.ok, false);
    assert.match(first.note, /已回退本地检索/);
    const second = await searchWithRag(config, sources, 'alpha', { topK: 3, store });
    assert.equal(second.ok, false);
    assert.match(second.note, /秒内先走本地检索/);
    assert.equal(calls, 1, 'the dead endpoint must not be retried inside the cooldown');
  } finally {
    globalThis.fetch = previousFetch;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('searchWithRag reuses query embeddings within one embedding space', async () => {
  const previousFetch = globalThis.fetch;
  try {
    let calls = 0;
    globalThis.fetch = async (url, init) => {
      calls += 1;
      const body = JSON.parse(init.body);
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return new Response(JSON.stringify({
        data: inputs.map(() => ({ embedding: [1, 0, 0] })),
      }), { status: 200 });
    };
    const config = normalizeConfig({
      ragMode: 'embedding',
      externalEmbedBaseUrl: 'http://127.0.0.1:59997',
      externalEmbedModel: 'mock-query-cache',
    });
    const query = 'query-cache-unique-sentence';
    const first = await searchWithRag(config, [], query, {});
    const second = await searchWithRag(config, [], query, {});
    assert.equal(first.ok, false);
    assert.equal(second.ok, false);
    assert.equal(calls, 1, 'the second identical query must use the cached vector');
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('local engine routing never swallows a user-configured loopback service', () => {
  const active = [{ baseUrl: 'http://127.0.0.1:53042' }];
  // A local engine's own old/current port is routable.
  assert.equal(isOwnedEngineBase('http://127.0.0.1:53042', { active }), true);
  // Ollama/LM Studio are loopback too, but not ours.
  assert.equal(isOwnedEngineBase('http://127.0.0.1:11434', { active }), false);
  assert.equal(isOwnedEngineBase('http://127.0.0.1:1234', { active }), false);
  assert.equal(isOwnedEngineBase('https://embed.example.com', { active }), false);
  assert.equal(isOwnedEngineBase('http://127.0.0.1:53042', { active: [], known: ['http://127.0.0.1:53042'] }), true);
});

test('FTS5 hits carry positive evidence into llmRewrite adoption', async (t) => {
  if (!fts5Available()) {
    t.skip('SQLite FTS5 is unavailable on this Node build');
    return;
  }
  const root = tempRoot();
  const previousFetch = globalThis.fetch;
  let store;
  try {
    store = new MemoryStore(root, { knowledgeBackend: 'sqlite' });
    store.remember({
      doc_id: 'k_alpha',
      text: 'alpha deployment pipeline',
      category: 'project_facts',
      provenance: 'user',
      verified: true,
    });
    store.remember({
      doc_id: 'k_beta',
      text: 'beta maintenance window',
      category: 'project_facts',
      provenance: 'user',
      verified: true,
    });
    const config = normalizeConfig({
      root,
      knowledgeBackend: 'sqlite',
      ragMode: 'local',
      llmRewrite: true,
      externalBaseUrl: 'http://mock.local',
      externalModel: 'mock-chat',
    });
    const tools = createTools(config, {});
    const searchTool = tools.find((tool) => tool.name === 'aim_search');
    assert.ok(searchTool);
    globalThis.fetch = async (url) => {
      if (!String(url).endsWith('/chat/completions')) return new Response('not found', { status: 404 });
      return new Response(JSON.stringify({
        choices: [{ message: { content: '["beta"]' } }],
      }), { status: 200 });
    };
    const out = await searchTool.execute({ query: 'alpha', mode: 'fts5', top_k: 5 }, fakeExec(root));
    assert.match(out, /查询改写/);
    assert.match(out, /k_beta/, 'the rewrite must survive when its FTS5 hits have positive BM25 evidence');
  } finally {
    globalThis.fetch = previousFetch;
    try { store?.close?.(); } catch { /* ignore */ }
    try { store?.knowledgeSql?.close?.(); } catch { /* ignore */ }
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows may still hold the SQLite handle */ }
  }
});

test('hybrid weights of zero really disable a channel', () => {
  const docs = [{ doc_id: 'a', text: 'alpha alpha alpha' }];
  const base = search(docs, 'alpha', { mode: 'hybrid' });
  const noBm25 = search(docs, 'alpha', { mode: 'hybrid', hybridBm25Weight: 0 });
  const noVector = search(docs, 'alpha', { mode: 'hybrid', hybridVectorWeight: 0 });
  assert.ok(noBm25[0]?.score < base[0]?.score, 'hybridBm25Weight=0 must remove the BM25 contribution');
  assert.ok(noVector[0]?.score < base[0]?.score, 'hybridVectorWeight=0 must remove the vector contribution');
});

test('local-first routing keeps exact and policy questions off the reranker', () => {
  for (const query of [
    '服务端口 8081',
    'Authorization 头 脱敏',
    'snapshot_id restore 快照',
    'MCP 默认开启吗',
    'SQLite 是唯一数据源吗',
    '服务端口是多少',
  ]) {
    assert.equal(shouldPreferLocalQuery(query), true, query);
  }
  for (const query of [
    '凭据在写进文件前怎么处理',
    '本机服务的监听地址被限制在哪',
    '下载记忆需要什么权限',
    '清理前先把历史放到哪里',
  ]) {
    assert.equal(shouldPreferLocalQuery(query), false, query);
  }
});

test('searchWithRag skips the network for local-first queries', async () => {
  const root = tempRoot();
  const previousFetch = globalThis.fetch;
  let fetched = 0;
  try {
    globalThis.fetch = async () => {
      fetched += 1;
      throw new Error('network must not be used for local-first routing');
    };
    const config = normalizeConfig({
      root,
      ragMode: 'hybrid',
      externalEmbedBaseUrl: 'http://127.0.0.1:1',
      externalEmbedModel: 'mock-embed',
      externalRerankBaseUrl: 'http://127.0.0.1:2',
      externalRerankModel: 'mock-rerank',
    });
    const result = await searchWithRag(config, [], 'MCP 默认开启吗', { respectLocalFirst: true });
    assert.equal(result.ok, false);
    assert.equal(result.note, '');
    assert.equal(fetched, 0);
  } finally {
    globalThis.fetch = previousFetch;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a local-first miss retries RAG and journals the replay case', async () => {
  const root = tempRoot();
  const previousFetch = globalThis.fetch;
  let store;
  try {
    store = new MemoryStore(root).init();
    store.remember({
      text: '完全无关的天气记录：今天晴天。',
      category: 'security',
      provenance: 'user',
      verified: true,
    }, { confirm: true });
    const endpoint = normalizeExternal({
      baseUrl: 'http://mock.local',
      model: 'mock-embed',
      rerankBaseUrl: 'http://mock.local',
      rerankModel: 'mock-rerank',
    });
    const fake = async (url, init) => {
      if (String(url).endsWith('/embeddings')) {
        const body = JSON.parse(init.body);
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        return new Response(JSON.stringify({
          data: inputs.map(() => ({ embedding: [1, 0] })),
        }), { status: 200 });
      }
      if (String(url).endsWith('/rerank')) {
        const body = JSON.parse(init.body);
        return new Response(JSON.stringify({
          results: body.documents.map((_, index) => ({ index, relevance_score: 1 - index * 0.1 })),
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };
    await buildRagIndex(store, endpoint, { fetchImpl: fake });
    const config = normalizeConfig({
      root,
      ragMode: 'hybrid',
      externalBaseUrl: 'http://mock.local',
      externalEmbedBaseUrl: 'http://mock.local',
      externalRerankBaseUrl: 'http://mock.local',
      externalEmbedModel: 'mock-embed',
      externalRerankModel: 'mock-rerank',
    });
    globalThis.fetch = fake;
    const searchTool = createTools(config, {}).find((tool) => tool.name === 'aim_search');
    assert.ok(searchTool);
    const out = await searchTool.execute({ query: 'Authorization 头 脱敏', top_k: 3 }, fakeExec(root));
    assert.match(out, /自动回退 RAG/);
    const rows = readRouteMisroutes(root, { limit: 5 });
    assert.ok(rows.some((row) => row.outcome === 'local-empty-rag-recovered'), JSON.stringify(rows));
  } finally {
    globalThis.fetch = previousFetch;
    try { store?.close?.(); } catch { /* ignore */ }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
