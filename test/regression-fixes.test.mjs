import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createTools } from '../lib/tools.js';
import { normalizeConfig } from '../lib/config.js';
import { MemoryStore } from '../lib/store.js';
import { registerCitationHits, citedDocIds } from '../lib/citations.js';
import { tempRoot } from './helpers.mjs';

function withIsolatedHome(fn) {
  const root = tempRoot();
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(root, 'dsh-home');
  return Promise.resolve()
    .then(() => fn(root))
    .finally(() => {
      if (previousHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousHome;
      fs.rmSync(root, { recursive: true, force: true });
    });
}

function sessionExec(root, id) {
  return {
    agent: {
      session: {
        id,
        header: { cwd: root },
        ownEvents: () => [],
      },
    },
  };
}

test('SQL route keeps pending-review notices and honors explicit top_k for recent lists', () => withIsolatedHome(async (root) => {
  const store = new MemoryStore(root).init();
  const facts = [
    'alpha apple orchard note', 'bravo banana boat note', 'charlie cherry cloud note', 'delta dragon dance note',
    'echo eagle flight note', 'foxtrot ferry harbor note', 'golf garden gate note', 'hotel hollow hill note',
    'india island inlet note', 'juliet jasmine jar note', 'kilo kite kernel note', 'lima lantern lane note',
  ];
  for (const [offset, fact] of facts.entries()) {
    const index = offset + 1;
    store.remember({
      doc_id: `k_sql_${index}`,
      text: fact,
      category: 'project_facts',
      source: 'user-confirmed',
      verified: true,
    }, { confirm: true });
  }
  store.recordPendingPromotion({
    update_of: 'k_sql_1',
    text: '待确认的 SQL 更新',
    category: 'project_facts',
    source: 'staging',
  });
  const search = createTools(normalizeConfig({ root }), {}).find((tool) => tool.name === 'aim_search');
  const exec = sessionExec(root, 'session-regression-sql');

  const counted = await search.execute({ query: '知识库有多少条记录', route: 'sql', top_k: 3 }, exec);
  assert.match(counted, /待确认知识：1 条/, 'SQL replies must not skip the review notice');

  const recent = await search.execute({ query: '列出最近的知识', route: 'sql', top_k: 2 }, exec);
  const listed = recent.match(/k_sql_\d+/g) ?? [];
  assert.equal(listed.length, 2, `explicit top_k must cap SQL recent lists: ${recent}`);
  const countedRecent = await search.execute({ query: '列出最近 5 条知识', route: 'sql', top_k: 2 }, exec);
  const cappedListed = countedRecent.match(/k_sql_\d+/g) ?? [];
  assert.equal(cappedListed.length, 2, `explicit top_k must also cap an explicit recent-N request: ${countedRecent}`);
}));

test('explicit local search mode bypasses a mounted RAG backend', () => withIsolatedHome(async (root) => {
  const store = new MemoryStore(root).init();
  store.remember({
    doc_id: 'k_mode_local',
    text: 'alpha deployment pipeline stored locally',
    category: 'project_facts',
    source: 'user-confirmed',
    verified: true,
  });
  const config = normalizeConfig({
    root,
    ragMount: true,
    retrievalMode: 'hybrid',
    ragMode: 'hybrid',
    externalBaseUrl: 'http://127.0.0.1:1/v1',
    externalEmbedModel: 'mock-embed',
    externalRerankModel: 'mock-rerank',
  });
  const search = createTools(config, {}).find((tool) => tool.name === 'aim_search');
  const out = await search.execute({ query: 'alpha deployment', mode: 'bm25', top_k: 3 }, sessionExec(root, 'session-regression-mode'));
  assert.match(out, /alpha deployment pipeline stored locally/);
  assert.match(out, /已显式指定本地 mode=bm25，本次跳过 RAG/);
  assert.doesNotMatch(out, /RAG 索引|回退到本地知识/);
}));

test('plain aim_ask chat preserves the memory citation ledger', () => withIsolatedHome(async (root) => {
  const originalFetch = globalThis.fetch;
  try {
    const config = normalizeConfig({
      root,
      externalBaseUrl: 'http://127.0.0.1:18099/v1',
      externalModel: 'mock-chat',
      externalTimeoutMs: 5000,
    });
    const runtime = { counters: new Map(), pending: new Map(), activity: new Map() };
    const ask = createTools(config, {}, runtime).find((tool) => tool.name === 'aim_ask');
    const sessionId = 'session-regression-ask';
    registerCitationHits(runtime, sessionId, [{ doc_id: 'k_cited_before_chat' }]);
    globalThis.fetch = async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
    }), { status: 200 });
    const out = await ask.execute({ action: 'chat', prompt: 'ping' }, sessionExec(root, sessionId));
    assert.match(out, /ok/);
    assert.deepEqual(citedDocIds(runtime, sessionId, 'remember k_cited_before_chat'), ['k_cited_before_chat']);
  } finally {
    globalThis.fetch = originalFetch;
  }
}));
