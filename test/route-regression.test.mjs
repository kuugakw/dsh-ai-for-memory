import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { shouldPreferLocalQuery } from '../lib/query-understanding.js';
import { readRouteMisroutes, recordRouteMisroute, routeJournalPath } from '../lib/route-journal.js';
import { tempRoot } from './helpers.mjs';

/**
 * Route regression table.
 *
 * The benchmark labels are useful evidence, but they are not a unit test: the
 * held-out set can grow and its wording changes. This table freezes the
 * decisions we actually rely on, including the two cases that look like the
 * same shape but route differently:
 *
 * - “会不会” asks about behaviour; the reranker improved those paraphrases.
 * - “吗/吧” is a yes/no or rhetorical confirmation; the local index is stronger.
 *
 * When changing the predicate, update this table deliberately and record the
 * benchmark delta in the same commit.
 */
const CASES = [
  { text: '8081 端口 绑定 127.0.0.1', kind: 'exact', local: true },
  { text: 'Authorization 头 脱敏', kind: 'exact', local: true },
  { text: 'Node 22.15 pnpm', kind: 'exact', local: true },
  { text: '服务端口 8081', kind: 'exact', local: true },
  // “exact” is a benchmark label, not a promise that every exact query has a
  // machine-checkable identifier. These two have no digit/path/token marker,
  // so they still take RAG; both rank #1 there.
  { text: '上下文清理 存档', kind: 'exact', local: false },
  { text: 'GitHub token 脱敏', kind: 'exact', local: false },

  { text: 'SQLite 是主存储吗', kind: 'trap', local: true },
  { text: 'MCP 不带令牌也能用吗', kind: 'trap', local: true },
  { text: 'MCP 本机请求不用令牌吧', kind: 'trap', local: true },
  { text: 'RAG 只靠 BM25 也能用吗', kind: 'trap', local: true },

  { text: '端口默认是多少', kind: 'provenance', local: true },
  { text: '导出文件默认写到哪', kind: 'provenance', local: true },
  { text: '数据默认存在哪', kind: 'provenance', local: true },
  { text: 'RAG 索引要几个模型', kind: 'provenance', local: false },

  { text: '凭据在写进文件前怎么处理', kind: 'paraphrase', local: false },
  { text: '本机服务的监听地址被限制在哪', kind: 'paraphrase', local: false },
  { text: '下载记忆需要什么权限', kind: 'paraphrase', local: false },
  { text: '旧值被替换前会不会先问我', kind: 'paraphrase', local: false },
  { text: '未确认的模型自述怎么处理', kind: 'paraphrase', local: false },
  { text: '清出的旧轮次还能拿回来吗', kind: 'paraphrase', local: true },
  { text: '导出记忆默认会写到哪里', kind: 'paraphrase', local: true },
];

test('the query-route regression table is stable', () => {
  for (const row of CASES) {
    assert.equal(shouldPreferLocalQuery(row.text), row.local, `${row.kind}: ${row.text}`);
  }
});

test('the regression table still covers every route family', () => {
  const kinds = new Set(CASES.map((row) => row.kind));
  assert.deepEqual([...kinds].sort(), ['exact', 'paraphrase', 'provenance', 'trap']);
  assert.ok(CASES.some((row) => row.kind === 'paraphrase' && row.local), 'a local paraphrase');
  assert.ok(CASES.some((row) => row.kind === 'paraphrase' && !row.local), 'a RAG paraphrase');
  assert.ok(CASES.some((row) => row.kind === 'exact' && !row.local), 'an exact label without an identifier');
});

test('route misroutes are journaled, redacted, and read newest-first', () => {
  const root = tempRoot();
  try {
    assert.equal(routeJournalPath(root), path.join(root, 'metrics', 'route-misroutes.jsonl'));
    recordRouteMisroute(root, {
      query: 'token sk-1234567890abcdef',
      route: 'local',
      outcome: 'local-empty-rag-recovered',
      session: 's1',
      localEmpty: true,
      ragOk: true,
    });
    recordRouteMisroute(root, {
      query: 'second query',
      route: 'rag',
      outcome: 'rag-empty-local-fallback',
    });
    const rows = readRouteMisroutes(root, { limit: 2 });
    assert.equal(rows.length, 2);
    assert.equal(rows[0].query, 'second query');
    assert.equal(rows[1].outcome, 'local-empty-rag-recovered');
    assert.match(rows[1].query, /REDACTED:api-key/);
    assert.ok(!rows[1].query.includes('sk-1234567890abcdef'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

