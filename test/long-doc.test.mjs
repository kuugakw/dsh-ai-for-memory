import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { MemoryStore } from '../lib/store.js';
import { buildRagIndex, ragCandidates, readRagIndex, rerankCandidates } from '../lib/rag.js';
import { normalizeExternal } from '../lib/external.js';
import { rerankLocalCandidates } from '../lib/tool-core.js';
import { search, snippetOf, buildIndex, bm25Score, tokenize } from '../lib/retrieval.js';
import { CHUNK_MIN_CHARS, CHUNK_TARGET_CHARS, isLongText, splitText } from '../lib/chunking.js';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aim-long-doc-'));
}

test('long-text chunking keeps offsets and overlap, short text stays one chunk', () => {
  const short = '一句话结论。';
  assert.deepEqual(splitText(short), [{ text: short, start: 0, end: short.length }]);
  assert.equal(isLongText(short), false);

  const text = `${'背景说明。'.repeat(100)}\n\n关键段落：ALPHA 配置。\n\n${'补充说明。'.repeat(100)}`;
  assert.ok(text.length > CHUNK_MIN_CHARS);
  const chunks = splitText(text);
  assert.ok(chunks.length > 1);
  assert.equal(chunks[0].start, 0);
  assert.equal(chunks.at(-1).end, text.length);
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    assert.equal(text.slice(chunk.start, chunk.end), chunk.text);
    assert.ok(chunk.text.length <= CHUNK_TARGET_CHARS);
    if (index > 0) assert.ok(chunk.start < chunks[index - 1].end, 'neighbouring chunks must overlap');
  }
});

test('chunk options preserve explicit zero and cap pathological overlap', () => {
  const text = `${'背景说明。'.repeat(200)}`;
  const noOverlap = splitText(text, { overlapChars: 0 });
  for (let index = 1; index < noOverlap.length; index += 1) {
    assert.equal(noOverlap[index].start, noOverlap[index - 1].end);
  }
  const hugeOverlap = splitText('x'.repeat(5000), { targetChars: 360, overlapChars: 359 });
  assert.ok(hugeOverlap.length < 100, `overlap must not degrade to 1-char steps (${hugeOverlap.length} chunks)`);
  assert.equal(splitText(text, { minChars: 0 }).length > 0, true);
});

test('a concentrated section beats scattered term occurrences in a longer page', () => {
  const padding = '无关背景说明。'.repeat(140);
  const terms = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
  const concentrated = `${padding}\n\n关键段落：${terms.join(' ')} 一起出现。\n\n${padding}`;
  // The same five terms are repeated three times each, but spread across five
  // distant sections. Whole-document BM25 sums the term frequencies and lets
  // this page edge out the one useful section; chunk scoring must not.
  const scattered = terms
    .map((term) => `${padding}\n\n${`${term} `.repeat(3)}分散段落。\n\n${padding}`)
    .join('\n\n');
  const docs = [
    { doc_id: 'concentrated', category: 'project_facts', text: concentrated },
    { doc_id: 'scattered', category: 'project_facts', text: scattered },
  ];
  const query = terms.join(' ');
  const queryTokens = tokenize(query);
  const wholeDoc = buildIndex(docs);
  assert.ok(
    bm25Score(wholeDoc, queryTokens, 'scattered') > bm25Score(wholeDoc, queryTokens, 'concentrated'),
    'fixture must reproduce the whole-document dilution bug',
  );

  const hits = search(docs, query, { mode: 'bm25', topK: 2 });
  assert.equal(hits[0].doc_id, 'concentrated');
  assert.equal(hits[0].chunked, true);
  assert.ok(hits[0].chunk_index > 0);
});

test('local retrieval scores a long document by its matching section', () => {
  const padding = '无关背景说明。'.repeat(160);
  const text = `${padding}\n\n关键段落：发布门禁 QX_MARKER 由 deploy 脚本检查。\n\n${padding}`;
  const docs = [{ doc_id: 'long-local', category: 'project_facts', text }];
  const hits = search(docs, 'QX_MARKER', { mode: 'bm25', topK: 1 });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].chunked, true);
  assert.ok(hits[0].chunk_index > 0, 'the match is not in the first chunk');
  assert.ok(hits[0].chunk_start > 0);
  assert.equal(hits[0].text_chars, text.length);
  assert.match(hits[0].text, /QX_MARKER/);
  assert.ok(hits[0].text.length < text.length);

  const short = search([{ doc_id: 'short', category: 'project_facts', text: '短文档 QX_MARKER' }], 'QX_MARKER');
  assert.equal(short[0].chunked, false);
  assert.equal(short[0].chunk_start, null);
});

test('a chunk anchor centers the snippet on the query inside the section', () => {
  const text = `${'前文。'.repeat(200)}ALPHA_TARGET${'后文。'.repeat(200)}`;
  const preview = snippetOf(text, 'ALPHA_TARGET', 120, text.indexOf('ALPHA_TARGET'), 360);
  assert.match(preview, /ALPHA_TARGET/);
  assert.ok(preview.length <= 122, 'one leading/trailing ellipsis plus maxChars');
});

test('degenerate rerank scores fall back to embedding order', async () => {
  const endpoint = normalizeExternal({ baseUrl: 'http://long-doc.local', model: 'mock-rerank' });
  const fake = async (url, init) => {
    if (url.endsWith('/rerank')) {
      const body = JSON.parse(init.body);
      return new Response(JSON.stringify({
        results: body.documents.map((_, index) => ({ index, relevance_score: 1e-10 })),
      }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
  const candidates = [
    { doc: { doc_id: 'first', text: 'first' }, score: 0.9 },
    { doc: { doc_id: 'second', text: 'second' }, score: 0.8 },
    { doc: { doc_id: 'third', text: 'third' }, score: 0.7 },
  ];
  const result = await rerankCandidates(endpoint, 'query', candidates, { fetchImpl: fake });
  assert.equal(result.ok, true);
  assert.equal(result.via, 'embedding');
  assert.match(result.rerankError, /退化分数/);
  assert.deepEqual(result.hits.map((hit) => hit.doc.doc_id), ['first', 'second', 'third']);
});

test('RAG rerank falls through to a second local reranker', async () => {
  const primary = normalizeExternal({ baseUrl: 'http://primary.local', model: 'jina-test' });
  const fallback = normalizeExternal({
    baseUrl: 'http://fallback.local',
    model: 'qwen-test',
    rerankBaseUrl: 'http://fallback.local',
    rerankModel: 'qwen-test',
  });
  const fake = async (url, init) => {
    const parsed = new URL(String(url));
    if (!parsed.pathname.endsWith('/rerank')) return new Response('not found', { status: 404 });
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify({
      results: body.documents.map((_, index) => ({
        index,
        relevance_score: parsed.hostname === 'primary.local' ? 1e-10 : 0.9 - index * 0.1,
      })),
    }), { status: 200 });
  };
  const candidates = [
    { doc: { doc_id: 'first', text: 'first' }, score: 0.9 },
    { doc: { doc_id: 'second', text: 'second' }, score: 0.8 },
  ];
  const result = await rerankCandidates(primary, 'query', candidates, {
    topK: 2,
    fallbacks: [fallback],
    fetchImpl: fake,
  });
  assert.equal(result.via, 'rerank');
  assert.match(result.rerankFallback, /已改用 qwen-test/);
  assert.equal(result.hits[0].doc.doc_id, 'first');
});

test('a degenerate local reranker falls through to another local reranker', async () => {
  const previousFetch = globalThis.fetch;
  try {
    const primary = normalizeExternal({
      rerankBaseUrl: 'http://primary.local',
      rerankModel: 'jina-test',
      rerankApiKey: '',
      baseUrl: 'http://primary.local',
    });
    globalThis.fetch = async (url, init) => {
      const parsed = new URL(String(url));
      if (parsed.pathname.endsWith('/rerank')) {
        const body = JSON.parse(init.body);
        if (parsed.hostname === 'primary.local') {
          return new Response(JSON.stringify({
            results: body.documents.map((_, index) => ({ index, relevance_score: 1e-10 })),
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          results: body.documents.map((_, index) => ({ index, relevance_score: index === 0 ? 0.1 : 0.9 })),
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };
    const rows = [
      { doc_id: 'a', text: 'a', category: 'context' },
      { doc_id: 'b', text: 'b', category: 'context' },
    ];
    const out = await rerankLocalCandidates(primary, 'query', rows, [
      { baseUrl: 'http://fallback.local', model: 'qwen-test', id: 'fallback' },
    ]);
    assert.equal(out.applied, true);
    assert.match(out.note, /已改用 qwen-test/);
    assert.equal(out.rows[0].doc_id, 'b');
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test('RAG embeds long documents as chunks and returns the matched section', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    store.init();
    const padding = '普通背景说明。'.repeat(70);
    const text = `${padding}\n\n第二节：发布流程 alpha 入口是 release.yml。\n\n${padding}`;
    store.remember({ text, category: 'project_facts' }, { confirm: true });

    const endpoint = normalizeExternal({ baseUrl: 'http://long-doc.local', model: 'mock-embed' });
    let rerankDocuments = null;
    const fake = async (url, init) => {
      if (url.endsWith('/embeddings')) {
        const body = JSON.parse(init.body);
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        return new Response(JSON.stringify({
          data: inputs.map((input) => ({ embedding: String(input).includes('alpha') ? [1, 0] : [0, 1] })),
        }), { status: 200 });
      }
      if (url.endsWith('/rerank')) {
        const body = JSON.parse(init.body);
        rerankDocuments = body.documents;
        return new Response(JSON.stringify({
          results: body.documents.map((_, index) => ({ index, relevance_score: 1 - index * 0.01 })),
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const built = await buildRagIndex(store, endpoint, { fetchImpl: fake });
    assert.equal(built.ok, true);
    assert.ok(built.embedded_chunks > 1);
    const entry = Object.values(readRagIndex(root).docs)[0];
    assert.equal(entry.vector, null);
    assert.ok(entry.chunks.length > 1);
    assert.ok(entry.chunks.every((chunk) => Array.isArray(chunk.vector)));
    assert.ok(entry.chunks.every((chunk) => chunk.context.includes('分类=project_facts')));
    // The embedded text is rebuilt from the stored prefix instead of being
    // persisted a second time (it doubled the shard size for long documents).
    assert.ok(entry.chunks.every((chunk) => chunk.embed_text === undefined));

    const result = ragCandidates(store, [1, 0]);
    assert.equal(result.ok, true);
    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0].score, 1);
    assert.ok(result.candidates[0].matched_chunk.index > 0);
    assert.match(result.candidates[0].matched_chunk.text, /alpha/);
    // Rerank still sees the metadata prefix even though it is no longer stored
    // as a second copy of the body.
    const matchedChunk = result.candidates[0].matched_chunk;
    const storedChunk = entry.chunks.find((chunk) => chunk.index === matchedChunk.index);
    assert.equal(matchedChunk.rerank_text, `${storedChunk.context}\n${matchedChunk.text}`);

    const reranked = await rerankCandidates(endpoint, 'alpha', result.candidates, { fetchImpl: fake });
    assert.equal(reranked.ok, true);
    assert.equal(reranked.via, 'rerank');
    assert.ok(Array.isArray(rerankDocuments));
    assert.match(rerankDocuments[0], /alpha/);
    assert.ok(rerankDocuments[0].length < text.length, 'rerank gets the section, not the whole page');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
