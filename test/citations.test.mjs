import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  CITATION_TTL_MS, citationRef, citedDocIds, clearCitationHits, registerCitationHits,
} from '../lib/citations.js';
import { formatHits } from '../lib/tool-core.js';
import { formatTriggerNote } from '../lib/trigger.js';
import { installContextManagement } from '../lib/context-management.js';
import { MemoryScopes } from '../lib/scopes.js';
import { normalizeConfig } from '../lib/config.js';
import { citationStats, recordCitationExposure } from '../lib/citation-metrics.js';
import { fakeSession, tempRoot } from './helpers.mjs';

test('search and trigger output carry numbered citations', () => {
  const hit = {
    doc_id: 'k_cite_a',
    category: 'project_facts',
    text: '引用信号要记录真正被回答引用的条目',
    score: 0.9,
    bm25_score: 0.9,
    vector_score: 0,
    usage_weight: 0,
    confidence: 0.8,
  };
  const hits = /** @type {any} */ (formatHits('引用', [hit], 'bm25')).text;
  assert.match(hits, /\[1\] \[project_facts\] k_cite_a/);
  assert.match(hits, /引用某条时写 \[c_xxxxxx\]/);

  const note = formatTriggerNote({ kind: 'cue', cue: '引用', hits: [hit] });
  assert.match(note, /- \[1\] \[k_cite_a\]/);
  assert.match(note, /引用时写 \[c_xxxxxx\]/);
});

test('stable doc_id citations resolve; numeric [n] labels are not attributed', () => {
  const runtime = {};
  assert.equal(registerCitationHits(runtime, 's1', [
    { doc_id: 'k_a' }, { doc_id: 'k_b' }, { doc_id: 'k_a' },
  ]), 3);
  assert.deepEqual(citedDocIds(runtime, 's1', '结论甲 [1]，结论乙【2】'), []);
  assert.deepEqual(citedDocIds(runtime, 's1', '直接引用 k_b 也可以'), ['k_b']);
  assert.deepEqual(citedDocIds(runtime, 's1', `短句柄也可以 [${citationRef('k_b')}]`), ['k_b']);
  assert.deepEqual(citedDocIds(runtime, 's1', '[9] 越界编号不算'), []);
  clearCitationHits(runtime, 's1');
  assert.deepEqual(citedDocIds(runtime, 's1', '[1]'), []);
});

test('citation mappings expire and are isolated by session', () => {
  const runtime = {};
  registerCitationHits(runtime, 's1', [{ doc_id: 'k_a' }]);
  registerCitationHits(runtime, 's2', [{ doc_id: 'k_b' }]);
  assert.deepEqual(citedDocIds(runtime, 's2', '[k_b]'), ['k_b']);
  assert.deepEqual(citedDocIds(runtime, 's1', '[k_a]', Date.now() + CITATION_TTL_MS + 1), []);
  assert.deepEqual(citedDocIds(runtime, 's2', '[k_b]'), ['k_b']);
});

test('an assistant citation records actual knowledge usage', async () => {
  const root = tempRoot();
  try {
    const memoryRoot = path.join(root, 'memory');
    const sessionId = 'session-citation';
    const store = new MemoryScopes(memoryRoot).sessionStoreFor(sessionId, {}).store;
    store.init();
    store.remember({ doc_id: 'k_cited', text: '引用信号应记入真实使用', category: 'project_facts' });

    const handlers = new Map();
    const ctx = {
      effect: (fn) => fn(),
      on: (event, handler) => { handlers.set(event, handler); return () => {}; },
      get: () => undefined,
    };
    const runtime = { counters: new Map(), pending: new Map(), activity: new Map() };
    const config = normalizeConfig({
      root: memoryRoot,
      autoEnabled: false,
      autoSnapshot: false,
      autoDecisionLog: false,
    });
    installContextManagement(ctx, config, {
      registryDir: path.join(root, 'registry'),
      getService: ctx.get,
    }, runtime);

    const { session } = fakeSession([], sessionId);
    recordCitationExposure(store.root, ['k_cited'], { session: sessionId, source: 'search' });
    registerCitationHits(runtime, sessionId, [{ doc_id: 'k_cited' }]);
    handlers.get('session/event')(session, {
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: '结论是 X [k_cited]' }] } },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const usage = store.knowledgeUsage();
    assert.equal(usage.k_cited?.count, 1);
    const stats = citationStats(store.root);
    assert.equal(stats.exposureEvents, 1);
    assert.equal(stats.citationEvents, 1);
    assert.equal(stats.rate, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
