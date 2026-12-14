/**
 * Panel/host contract: every field the panel reads out of `/state` must be in
 * the JSON the host returns, and the `/search/hits` rows must keep the keys the
 * panel maps over.
 *
 * The panel is a single 500 KB module-loader script that no unit test imports;
 * its only contract with the host is the HTTP JSON shape. Without this test a
 * host-side rename (`counts` → `layers`) ships green: nothing in the server
 * suite would notice the panel silently rendering blanks.
 *
 * The field list is extracted from `client.js` itself instead of being copied,
 * so adding a new read forces the matching server field in the same change.
 *
 * Run: node --test test/panel-contract.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { installApi } from '../lib/api.js';
import { PREFIX } from '../lib/api-core.js';
import { MemoryStore } from '../lib/store.js';
import { normalizeConfig } from '../lib/config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST = '127.0.0.1:57579';

/** The overview fields the panel reads from `data` (the /state response). */
const OVERVIEW_FIELDS = [
  'selectedRoot', 'scope', 'roots', 'sessions', 'shared', 'counts', 'storage',
  'knowledge', 'knowledgePending', 'knowledgeTotal', 'knowledgeLimited', 'knowledgeLimit',
  'knowledgePendingUpdates', 'knowledgeConflicts', 'knowledgeConflictOpen',
  'decisions', 'decisionsAuto', 'decisionsByOutcome', 'contexts', 'snapshots',
  'staging', 'archive', 'userProfile', 'localEngines', 'localModels', 'localEngineSkips',
  'pluginHealth', 'ragIndex', 'gitignore', 'mcpPath', 'live', 'sessionStorage', 'knowledgeStorage',
];

/**
 * Fields the panel reads from the /state payload. Extracted from the one
 * `callApi('/state…')` consumer; the block ends at its `return payload`.
 */
function panelStatePayloadFields() {
  const client = fs.readFileSync(path.join(root, 'client.js'), 'utf8');
  const start = client.indexOf('/state?');
  assert.ok(start >= 0, 'client.js 应该请求 /state');
  const end = client.indexOf('return payload;', start);
  assert.ok(end > start, 'client.js 的 /state 消费块应以 return payload 结束');
  const block = client.slice(start, end);
  return [...new Set([...block.matchAll(/payload(?:\?)?\.([A-Za-z_]\w*)/g)].map((match) => match[1]))].sort();
}

function captureRoutes(deps) {
  const routes = new Map();
  const server = {
    register(spec) { routes.set(spec.path, spec.handler); return { dispose() {} }; },
    reply() {},
  };
  const webCtx = {
    webServer: server,
    get(name) { return name === 'webServer' ? server : undefined; },
    effect(fn) { return fn(); },
  };
  const ctx = {
    inject(_names, callback) { callback(webCtx); },
    effect(fn) { return fn; },
  };
  installApi(ctx, deps);
  return routes;
}

function response() {
  return {
    statusCode: null,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    writeHead(code, extra = {}) {
      this.statusCode = code;
      for (const [name, value] of Object.entries(extra)) this.headers[name.toLowerCase()] = value;
    },
    end(chunk = '') {
      this.body += String(chunk);
      if (this.statusCode === null) this.statusCode = 200;
    },
  };
}

function call(routes, route, { method = 'POST', body = {}, query = '', session = '' } = {}) {
  const headers = {
    host: HOST,
    'sec-fetch-site': 'same-origin',
    'content-type': 'application/json',
    ...(session === '' ? {} : { 'x-ai-for-memory-session': session }),
  };
  const req = {
    method,
    url: route + query,
    headers,
    socket: { remoteAddress: '127.0.0.1', localPort: 57579 },
    async *[Symbol.asyncIterator]() {
      if (method !== 'GET') yield Buffer.from(JSON.stringify(body));
    },
  };
  const res = response();
  const handler = routes.get(route);
  assert.ok(handler, `route ${route} is registered`);
  return handler(req, res).then(() => res);
}

function setup() {
  const memoryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-contract-'));
  const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-contract-reg-'));
  const store = new MemoryStore(memoryRoot).init();
  store.remember({
    doc_id: 'k_contract',
    text: '面板合同测试事实：检索结果需要 doc_id 与 session_key',
    category: 'project_facts',
    source: 'user-confirmed',
    provenance: 'user',
    verified: true,
  });
  store.saveContext({ label: '合同存档', turnFrom: 1, turnTo: 2, text: '上下文' });
  const deps = {
    config: normalizeConfig({ root: memoryRoot }),
    registryDir,
    runtime: {},
    entry: {},
    editor: null,
    runMcpTool: async () => '',
  };
  return { memoryRoot, registryDir, deps, routes: captureRoutes(deps) };
}

function json(res) { return JSON.parse(res.body); }

test('every /state field the panel reads is present in the host response', async () => {
  const context = setup();
  try {
    const res = await call(context.routes, `${PREFIX}/state`, { method: 'GET', query: '?scope=session' });
    assert.equal(res.statusCode, 200, res.body);
    const data = json(res);
    const fields = new Set([...panelStatePayloadFields(), ...OVERVIEW_FIELDS]);
    const missing = [...fields].filter((field) => !Object.hasOwn(data, field));
    assert.deepEqual(missing, [],
      `panel 读取了 /state 的这些字段，但服务端没有返回：${missing.join(', ')}。`
      + '要么在 api-routes-state 补上，要么同步修改 client.js 的读取。');
  } finally {
    fs.rmSync(context.memoryRoot, { recursive: true, force: true });
    fs.rmSync(context.registryDir, { recursive: true, force: true });
  }
});

test('/state keeps the shapes the overview renders', async () => {
  const context = setup();
  try {
    const res = await call(context.routes, `${PREFIX}/state`, { method: 'GET', query: '?scope=session' });
    const data = json(res);
    assert.equal(data.ok, true);
    assert.equal(typeof data.selectedRoot, 'string');
    assert.equal(typeof data.scope, 'string');
    assert.equal(typeof data.counts, 'object');
    assert.equal(typeof data.knowledge, 'object');
    assert.ok(Array.isArray(data.roots), 'roots 必须是数组');
    assert.ok(Array.isArray(data.sessions), 'sessions 必须是数组');
    assert.ok(Array.isArray(data.contexts), 'contexts 必须是数组');
    assert.ok(Array.isArray(data.decisions), 'decisions 必须是数组');
    assert.ok(Array.isArray(data.pluginHealth), 'pluginHealth 必须是数组');
  } finally {
    fs.rmSync(context.memoryRoot, { recursive: true, force: true });
    fs.rmSync(context.registryDir, { recursive: true, force: true });
  }
});

test('/search/hits returns the keys the panel maps over', async () => {
  const context = setup();
  try {
    const res = await call(context.routes, `${PREFIX}/search/hits`, {
      body: { query: '合同测试事实', scope: 'all', include_shared: true, top_k: 5 },
    });
    assert.equal(res.statusCode, 200, res.body);
    const data = json(res);
    assert.equal(data.ok, true);
    assert.ok(Array.isArray(data.hits), 'hits 必须是数组');
    assert.ok(data.hits.length > 0, '测试语料应至少命中一条');
    for (const hit of data.hits) {
      // client.js builds the highlight key from exactly these two fields.
      assert.ok(Object.hasOwn(hit, 'doc_id'), '每条 hit 必须有 doc_id');
      assert.ok(Object.hasOwn(hit, 'session_key'), '每条 hit 必须有 session_key');
      assert.equal(typeof hit.doc_id, 'string');
      assert.equal(typeof hit.session_key, 'string');
    }
  } finally {
    fs.rmSync(context.memoryRoot, { recursive: true, force: true });
    fs.rmSync(context.registryDir, { recursive: true, force: true });
  }
});
