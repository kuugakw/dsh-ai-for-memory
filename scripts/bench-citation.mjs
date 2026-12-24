#!/usr/bin/env node
/**
 * Controlled measurement of the online citation signal.
 *
 * A real `aim_search` result exposes three knowledge documents. The assistant
 * then cites one of them by its short stable handle. This exercises the same
 * registerCitationHits()/citedDocIds()/citation-metrics path used in a live
 * session, without requiring a model: the assistant message is fixed.
 *
 * Usage:
 *   node scripts/bench-citation.mjs
 *   npm run bench:citation -- --json > citation-report.json
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createTools, installContextManagement, memoryContext, normalizeConfig } from '../index.js';
import { writeSource } from '../lib/tools.js';
import { citationRef } from '../lib/citations.js';
import { citationStats } from '../lib/citation-metrics.js';

const jsonMode = process.argv.includes('--json');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-citation-bench-'));
const previousHome = process.env.DSH_HOME;
process.env.DSH_HOME = path.join(work, 'dsh-home');

function makeSession(root, id) {
  const log = [];
  const nodes = [];
  const surfaceTypes = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result']);
  return {
    id,
    header: { cwd: root },
    ownEvents: () => log.slice(),
    surface: { nodes },
    append(type, data, options = {}) {
      const seq = log.length;
      log.push({ seq, type, data, ...options });
      if (surfaceTypes.has(type)) nodes.push(seq);
      return { seq };
    },
  };
}

const memoryRoot = path.join(work, 'memory');
const registryDir = path.join(work, 'registry');
const handlers = new Map();
const ctx = {
  effect: (fn) => fn(),
  on: (event, handler) => { handlers.set(event, handler); return () => {}; },
  get: () => undefined,
};
const config = normalizeConfig({ root: memoryRoot, toolsMode: 'full' });
const deps = { registryDir, getService: ctx.get };
const runtime = { counters: new Map(), pending: new Map(), activity: new Map() };
const session = makeSession(work, 'bench-citation');
const exec = { agent: { session } };

try {
  installContextManagement(ctx, config, deps, runtime);
  const context = memoryContext(config, exec, deps, runtime);
  const store = writeSource(context, 'session').store;
  const docs = [
    { doc_id: 'bench_cite_a', text: '引用率验收 A：本地服务端口固定 8081。' },
    { doc_id: 'bench_cite_b', text: '引用率验收 B：发布前必须跑完整测试。' },
    { doc_id: 'bench_cite_c', text: '引用率验收 C：SQLite 只是可选镜像。' },
  ];
  for (const doc of docs) {
    store.remember({
      ...doc,
      category: 'project_facts',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
    });
  }
  const searchTool = createTools(config, deps, runtime).find((tool) => tool.name === 'aim_search');
  assert.ok(searchTool, 'aim_search is registered');
  const searchText = await searchTool.execute({
    query: '引用率 验收',
    scope: 'session',
    top_k: 3,
  }, exec);
  assert.match(searchText, /引用率验收/);
  const exposed = citationStats(store.root);
  assert.equal(exposed.exposureEvents, 3, 'three search hits are exposed');
  assert.equal(exposed.citationEvents, 0);

  handlers.get('session/event')(session, {
    type: 'assistant/message',
    data: {
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: `结论依据 [${citationRef('bench_cite_a')}]。` }],
      },
    },
  });
  const stats = citationStats(store.root);
  assert.equal(stats.exposureEvents, 3);
  assert.equal(stats.citationEvents, 1);
  assert.equal(stats.uniqueExposed, 3);
  assert.equal(stats.uniqueCited, 1);
  assert.equal(stats.rate, 1 / 3);
  assert.equal(stats.uniqueRate, 1 / 3);

  const report = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    kind: 'controlled-online-path-reading',
    scenario: 'one aim_search exposing 3 docs, assistant cites the short stable handle',
    searchHits: 3,
    cited: 1,
    stats,
  };
  if (jsonMode) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    console.log('citation-rate probe: PASS');
    console.log(`exposed=${stats.exposureEvents} cited=${stats.citationEvents} `
      + `rate=${(stats.rate * 100).toFixed(1)}% uniqueRate=${(stats.uniqueRate * 100).toFixed(1)}%`);
  }
} finally {
  if (previousHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previousHome;
  fs.rmSync(work, { recursive: true, force: true });
}
