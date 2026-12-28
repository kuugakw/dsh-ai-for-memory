import test from 'node:test';
import assert from 'node:assert/strict';

import {
  collectEpisodeHits, formatEpisodeHits, hasTopicalSubject, rerankEpisodicHits,
} from '../lib/episode-hits.js';
import { normalizeConfig } from '../lib/config.js';

test('episodic hits merge, sort and render context and staging rows', () => {
  assert.equal(hasTopicalSubject('错误修复有多少条'), false);
  assert.equal(hasTopicalSubject('错误修复有多少条关于端口冲突的'), true);

  const seen = [];
  const sources = [
    { key: 'missing', label: 'NoSearch', scope: 'all', store: {} },
    {
      key: 'first', label: 'First', scope: 'all',
      store: {
        searchEpisodes(text, options) {
          seen.push({ text, options });
          return [
            { context_id: 'c1', turn: 1, score: 0, created_at: '2026-01-01', source_text: '原问题 older' },
            { context_id: 'c2', turn: 2, score: 0, created_at: '2026-01-02', source_text: '原问题 newer' },
          ];
        },
      },
    },
    {
      key: 'second', label: 'Second', scope: 'all',
      store: {
        searchEpisodes: () => [
          { context_id: 'c3', turn: 3, score: 5, created_at: '2026-01-03', source_text: '原问题 strong' },
        ],
      },
    },
  ];
  const expanded = collectEpisodeHits(sources, '原问题', 2, '扩展问题');
  assert.equal(seen[0].text, '扩展问题');
  assert.equal(seen[0].options.topK, 10);
  assert.equal(expanded.length, 2);
  assert.equal(expanded[0].context_id, 'c3', 'the stronger store ranks first');
  assert.equal(expanded[0].origin_label, 'Second');
  const plain = collectEpisodeHits([sources[1]], '原问题', 5);
  assert.equal(seen[1].text, '原问题');
  assert.equal(plain.length, 2);
  assert.equal(plain[0].context_id, 'c2', 'equal scores fall back to newest first');
  assert.equal(collectEpisodeHits([sources[0]], '原问题', 5).length, 0);

  const summary = formatEpisodeHits([
    { kind: 'staging', staging_kind: '', created_at: '', origin_label: '', source_text: 'secret' },
    {
      kind: 'staging', staging_kind: 'failure', created_at: '2026-01-01T12:34:56Z',
      origin_label: 'Side', text: 'body', chunk_start: 1, chunk_chars: 0,
    },
    {
      kind: 'context', context_id: 'ctx1', turn: 2, created_at: '2026-01-01',
      label: '', source_text: '', text: 'long context', chunk_start: 2, chunk_chars: 1000,
    },
    { kind: 'context', turn: 3, created_at: '2026-01-01', label: 'Named', text: 'plain' },
  ]);
  assert.match(summary, /过程记录.*unknown/);
  assert.match(summary, /failure.*Side/);
  assert.match(summary, /\[ctx1\].*未命名/);
  assert.match(summary, /恢复：aim_context/);
  assert.match(summary, /\[undefined\].*Named/);
  const full = formatEpisodeHits([{ kind: 'staging', text: 'x'.repeat(5000) }], 'full');
  assert.ok(full.length < 4100);
});

test('episodic rerank returns early without a usable model and reports an unavailable endpoint', async () => {
  assert.deepEqual(await rerankEpisodicHits({}, 'q', [{ doc_id: 'one' }]), {
    hits: [{ doc_id: 'one' }], note: '',
  });
  const off = normalizeConfig({ localRerank: false, externalRerankModel: '' });
  assert.equal((await rerankEpisodicHits(off, 'q', [{ doc_id: 'a' }, { doc_id: 'b' }])).note, '');
  const unreachable = normalizeConfig({
    localRerank: true,
    externalRerankModel: 'mock-rerank',
    externalRerankBaseUrl: 'http://127.0.0.1:1',
    externalTimeoutMs: 1000,
  });
  const result = await rerankEpisodicHits(unreachable, 'q', [
    { doc_id: 'a', source_text: 'first' },
    { doc_id: 'b', text: 'second' },
  ]);
  assert.equal(result.hits.length, 2);
  assert.match(result.note, /本地重排不可用/);
});
