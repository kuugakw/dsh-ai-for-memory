import './test-home.mjs';
/**
 * Route-level smoke tests for the panel API. The security suite covers the
 * guards; this file walks the action routes so a handler regression cannot hide
 * behind "the route table exists".
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { installApi } from '../lib/api.js';
import { PREFIX } from '../lib/api-core.js';
import { clearStorageSummaryCache, storageSummary, storageSummaryCached } from '../lib/api-core.js';
import { MemoryStore } from '../lib/store.js';
import { MemoryScopes, sessionKey } from '../lib/scopes.js';
import { normalizeConfig } from '../lib/config.js';
import { UserProfile } from '../lib/user-profile.js';
import { readRoots, rememberRoot } from '../lib/registry.js';
import { hitRateFile, readHitRate, recordTriggerAttempt, recordTriggerOutcome } from '../lib/hit-rate.js';

const HOST = '127.0.0.1:57579';
const PORT = 57579;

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
    headersSent: false,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    writeHead(code, extra = {}) {
      this.statusCode = code;
      for (const [name, value] of Object.entries(extra)) this.headers[name.toLowerCase()] = value;
      this.headersSent = true;
    },
    end(chunk = '') {
      this.body += String(chunk);
      if (this.statusCode === null) this.statusCode = 200;
      this.headersSent = true;
    },
  };
}

function call(routes, route, { method = 'POST', body = {}, query = '', headers = {}, session = '' } = {}) {
  const requestHeaders = {
    host: HOST,
    'sec-fetch-site': 'same-origin',
    'content-type': 'application/json',
    ...(session === '' ? {} : { 'x-ai-for-memory-session': session }),
    ...headers,
  };
  const req = {
    method,
    url: route + query,
    headers: requestHeaders,
    socket: { remoteAddress: '127.0.0.1', localPort: PORT },
    async *[Symbol.asyncIterator]() {
      if (method !== 'GET') yield Buffer.from(JSON.stringify(body));
    },
  };
  const res = response();
  const handler = routes.get(route);
  assert.ok(handler, `route ${route} is registered`);
  return handler(req, res).then(() => res);
}

function json(res) { return JSON.parse(res.body); }

function setup(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-routes-api-'));
  const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-routes-reg-'));
  const store = new MemoryStore(root).init();
  store.remember({
    doc_id: 'k_fact',
    text: '面板路由测试事实',
    category: 'project_facts',
    source: 'user-confirmed',
    provenance: 'user',
    verified: true,
  });
  store.remember({
    doc_id: 'k_claim',
    text: '面板路由测试模型自述',
    category: 'project_facts',
    source: 'mcp',
    provenance: 'model',
    verified: false,
  });
  const left = store.snapshot({ name: 'left', state: { step: 1 } });
  const right = store.snapshot({ name: 'right', state: { step: 2 } });
  store.saveContext({ label: 'ctx', turnFrom: 1, turnTo: 2, text: '上下文存档' });
  const deps = {
    config: normalizeConfig({
      root,
      mcpEnabled: false,
      capabilityExport: true,
      capabilityForget: true,
      capabilityRepair: true,
    }),
    registryDir,
    runtime: {},
    entry: {},
    editor: null,
    runMcpTool: async (name) => `tool:${name}`,
    ...overrides,
  };
  return { root, registryDir, store, deps, routes: captureRoutes(deps), left, right };
}

test('storage summary counts session-scoped context layers', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-storage-root-'));
  try {
    const store = new MemoryScopes(root).sessionStoreFor('session-storage', {}).store;
    store.init();
    store.saveContext({
      label: 'storage',
      sessionId: 'session-storage',
      turnFrom: 1,
      turnTo: 1,
      turns: [{ turn: 1, user: '上下文', assistant: '已保存', text: '用户：上下文\n助手：已保存', chars: 16 }],
      text: '用户：上下文\n助手：已保存',
      chars: 16,
    });
    const summary = storageSummary(root);
    assert.ok(summary.bytes.contexts > 0);
    assert.ok(summary.totalBytes >= summary.bytes.contexts);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cached storage summary reuses the walk, forces a refresh, and can be invalidated', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-storage-cache-'));
  try {
    fs.mkdirSync(path.join(root, 'knowledge'), { recursive: true });
    fs.writeFileSync(path.join(root, 'knowledge', 'a.json'), '12345');
    const first = storageSummaryCached(root, { ttlMs: 10000 });
    assert.equal(first.totalBytes, 5);
    fs.writeFileSync(path.join(root, 'knowledge', 'b.json'), '12');
    assert.equal(storageSummaryCached(root, { ttlMs: 10000 }).totalBytes, 5, 'a fresh cache must not re-walk');
    const forced = storageSummaryCached(root, { force: true });
    assert.equal(forced.totalBytes, 7, 'force must walk again');
    clearStorageSummaryCache(root);
    assert.equal(storageSummaryCached(root, { ttlMs: 10000 }).totalBytes, 7);
  } finally {
    clearStorageSummaryCache(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the shared root preamble answers 400 for an unregistered root', async () => {
  const context = setup();
  try {
    const unknown = path.join(os.tmpdir(), 'aim-not-registered-root');
    const verify = await call(context.routes, `${PREFIX}/knowledge/verify`, {
      body: { root: unknown, doc_id: 'k_fact' },
    });
    assert.equal(verify.statusCode, 400);
    assert.match(json(verify).error, /记忆根目录不可用/);
    const exported = await call(context.routes, `${PREFIX}/knowledge/export`, {
      method: 'GET',
      query: `?root=${encodeURIComponent(unknown)}`,
    });
    assert.equal(exported.statusCode, 400);
    assert.match(json(exported).error, /记忆根目录不可用/);
    // The user/skills tables resolve quietly and reply through their own
    // uniform message; keep that contract after moving the lookup into api-core.
    const user = await call(context.routes, `${PREFIX}/user-profile`, {
      method: 'GET',
      query: `?root=${encodeURIComponent(unknown)}`,
    });
    assert.equal(user.statusCode, 400);
    assert.match(json(user).error, /记忆根目录不可用/);
    const skills = await call(context.routes, `${PREFIX}/skills`, {
      method: 'GET',
      query: `?root=${encodeURIComponent(unknown)}`,
    });
    assert.equal(skills.statusCode, 400);
    assert.match(json(skills).error, /记忆根目录不可用/);
  } finally {
    fs.rmSync(context.root, { recursive: true, force: true });
    fs.rmSync(context.registryDir, { recursive: true, force: true });
  }
});

test('GET state prefers the root that owns the requested session', async () => {
  const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-state-root-a-'));
  const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-state-root-b-'));
  const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-state-reg-'));
  try {
    new MemoryScopes(rootA).sessionStoreFor('session-a', { public: true }).store.init();
    new MemoryScopes(rootB).sessionStoreFor('session-b', {}).store.init();
    rememberRoot(rootA, rootA, registryDir);
    // B is newer, so the old default would select it; the requested session
    // must still resolve to A.
    rememberRoot(rootB, rootB, registryDir);
    const routes = captureRoutes({
      config: normalizeConfig({}),
      registryDir,
      runtime: {},
      entry: {},
      editor: null,
      runMcpTool: async () => '',
    });
    const res = await call(routes, '/ai-for-memory/api/state', {
      method: 'GET',
      query: '?scope=session&session=session-a',
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).selectedRoot, rootA);
  } finally {
    fs.rmSync(rootA, { recursive: true, force: true });
    fs.rmSync(rootB, { recursive: true, force: true });
    fs.rmSync(registryDir, { recursive: true, force: true });
  }
});

test('API startup prunes a leaked test root before serving state', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-routes-root-'));
  const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-routes-reg-'));
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agm-test-leak-'));
  try {
    rememberRoot(testRoot, testRoot, registryDir);
    assert.ok(readRoots(registryDir).some((row) => row.root === testRoot));
    captureRoutes({
      config: normalizeConfig({ root }),
      registryDir,
      runtime: {},
      entry: {},
      editor: null,
      runMcpTool: async () => '',
    });
    assert.equal(readRoots(registryDir).some((row) => row.root === testRoot), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(registryDir, { recursive: true, force: true });
    fs.rmSync(testRoot, { recursive: true, force: true });
  }
});

test('GET state does not write the root registry', async () => {
  const { root, registryDir, routes } = setup();
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agm-test-state-'));
  try {
    rememberRoot(testRoot, testRoot, registryDir);
    const before = readRoots(registryDir).length;
    assert.ok(readRoots(registryDir).some((row) => row.root === testRoot));

    const res = await call(routes, '/ai-for-memory/api/state', { method: 'GET' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(readRoots(registryDir).length, before, 'a GET must not prune the registry');
    assert.ok(readRoots(registryDir).some((row) => row.root === testRoot), 'the GET must not delete a registered root');
  } finally {
    fs.rmSync(testRoot, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('diagnostics reports the FTS5 probe next to node:sqlite', async () => {
  const harness = setup();
  try {
    const res = await call(harness.routes, `${PREFIX}/diagnostics`, {
      method: 'GET',
      query: `?root=${encodeURIComponent(harness.root)}`,
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = json(res);
    assert.equal(typeof body.sqlite, 'boolean');
    assert.equal(typeof body.fts5?.available, 'boolean');
    assert.equal(typeof body.fts5?.reason, 'string');
    if (body.sqlite === false) assert.equal(body.fts5.available, false);
  } finally {
    fs.rmSync(harness.root, { recursive: true, force: true });
    fs.rmSync(harness.registryDir, { recursive: true, force: true });
  }
});

test('state exposes the prefetch and trigger knobs the panel edits', async () => {
  const { root, routes } = setup();
  try {
    const res = await call(routes, '/ai-for-memory/api/state', { method: 'GET' });
    assert.equal(res.statusCode, 200, res.body);
    const body = json(res);
    // The panel loads these from /state; a missing key would silently reset the
    // switch to its initializer on every refresh.
    assert.equal(body.prefetchEnabled, true);
    assert.equal(body.prefetchMaxDocs, 24);
    assert.equal(body.prefetchMaxContexts, 2);
    assert.equal(body.prefetchMaxBytes, 8 * 1024 * 1024);
    assert.equal(body.triggerOnCue, true);
    assert.equal(body.triggerOnError, true);
    assert.equal(body.triggerOnWrite, true);
    assert.equal(body.triggerMaxHits, 3);
    assert.equal(body.triggerBudgetChars, 480);
    assert.equal(body.enabledTools, null);
    assert.deepEqual(body.disabledFeatures, []);
    assert.equal(body.toolNames.length, 11);
    assert.deepEqual(body.effectiveTools, body.coreToolNames);
    assert.equal(typeof body.knowledgeStorage.fts5Available, 'boolean');
    assert.equal(typeof body.knowledgeStorage.fts5Index, 'boolean');
    // These five were accepted in a save but never echoed by /state: the panel
    // showed their initializers and every save silently reset a non-default
    // value. They must round-trip like every other retrieval knob.
    assert.equal(body.recencyWeight, normalizeConfig({}).recencyWeight);
    assert.equal(body.recencyGapFill, normalizeConfig({}).recencyGapFill);
    assert.equal(body.bm25K1, normalizeConfig({}).bm25K1);
    assert.equal(body.bm25B, normalizeConfig({}).bm25B);
    assert.equal(body.ttlDays, normalizeConfig({}).ttlDays);
    // Live status card: defaults are "nothing pending, nothing cleared yet".
    assert.equal(body.live.pending, null);
    assert.equal(body.live.lastClear, null);
    assert.equal(body.live.trigger, null);
    assert.equal(body.live.tools, null);
    assert.equal(typeof body.live.prefetch, 'object');
    assert.equal(body.live.prefetch.queued, false);
    assert.equal(body.live.prefetch.at, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('state applies knowledge pagination and filter query parameters', async () => {
  const { root, routes } = setup();
  try {
    const first = await call(routes, `${PREFIX}/state`, {
      method: 'GET',
      query: '?scope=shared&knowledgeLimit=1&knowledgeOffset=0&knowledgeCategory=project_facts',
    });
    assert.equal(first.statusCode, 200, first.body);
    const firstBody = json(first);
    assert.equal(firstBody.knowledgeLimit, 1);
    assert.equal(firstBody.knowledgeOffset, 0);
    assert.equal(firstBody.knowledge.length, 1);
    assert.equal(firstBody.knowledgeMatchedTotal, firstBody.knowledgeTotal, 'fixture rows share the requested category');
    assert.ok(firstBody.knowledgeFacets.categories.includes('project_facts'));

    const unverified = await call(routes, `${PREFIX}/state`, {
      method: 'GET',
      query: '?scope=shared&knowledgeStatus=unverified',
    });
    const unverifiedBody = json(unverified);
    assert.equal(unverified.statusCode, 200, unverified.body);
    assert.equal(unverifiedBody.knowledgeMatchedTotal, 1);
    assert.equal(unverifiedBody.knowledge[0].doc_id, 'k_claim');

    const keyed = await call(routes, `${PREFIX}/state`, {
      method: 'GET',
      query: `?scope=shared&knowledgeKeys=${encodeURIComponent(JSON.stringify([':k_claim']))}`,
    });
    const keyedBody = json(keyed);
    assert.equal(keyed.statusCode, 200, keyed.body);
    assert.equal(keyedBody.knowledgeMatchedTotal, 1);
    assert.equal(keyedBody.knowledge[0].doc_id, 'k_claim');
    const invalidKeys = await call(routes, `${PREFIX}/state`, {
      method: 'GET',
      query: '?scope=shared&knowledgeKeys=not-json',
    });
    assert.equal(invalidKeys.statusCode, 200, invalidKeys.body);
    assert.equal(json(invalidKeys).knowledgeMatchedTotal, 0, 'invalid keys must not mean no filter');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('state exposes live clear, prefetch and trigger status for the overview card', async () => {
  const { root, store, deps, routes } = setup();
  try {
    store.writeCompactionStatus({ state: 'reset', turns: 1, cleared: 2, context: 'c_live' });
    deps.runtime.triggerStats = {
      cue: 2, error: 1, write: 0, lastAt: '2026-12-09T00:00:00.000Z', lastKind: 'cue',
    };
    deps.runtime.toolStats = {
      total: 5,
      failed: 1,
      byTool: { aim_context: 3, aim_search: 2 },
      byAction: { 'aim_context:restore': 2 },
      lastAt: '2026-12-09T00:01:00.000Z',
      lastTool: 'aim_context',
      lastAction: 'restore',
      lastOk: true,
    };
    deps.runtime.health = [{ code: 'tool:aim_search', detail: 'boom', at: '2026-12-09T00:02:00.000Z' }];
    const res = await call(routes, '/ai-for-memory/api/state', { method: 'GET' });
    assert.equal(res.statusCode, 200, res.body);
    const body = json(res);
    assert.equal(body.live.lastClear.state, 'reset');
    assert.equal(body.live.lastClear.turns, 1);
    assert.equal(body.live.lastClear.cleared, 2);
    assert.equal(body.live.trigger.cue, 2);
    assert.equal(body.live.trigger.error, 1);
    assert.equal(body.live.trigger.lastKind, 'cue');
    assert.equal(body.live.tools.total, 5);
    assert.equal(body.live.tools.failed, 1);
    assert.equal(body.live.tools.byTool.aim_context, 3);
    assert.equal(body.live.tools.lastTool, 'aim_context');
    assert.equal(body.live.tools.lastAction, 'restore');
    // Activation failures are surfaced instead of only reaching the console.
    assert.equal(body.pluginHealth.length, 1);
    assert.equal(body.pluginHealth[0].code, 'tool:aim_search');
    assert.equal(body.live.pending, null);
    assert.equal(body.live.prefetch.queued, false);
    // User layer: an empty root reports zero entries, not a missing field.
    assert.equal(body.userProfile.count, 0);
    assert.equal(body.userProfile.verified, 0);

    // The same root's user/profile.json is what the overview preview reads;
    // while the layer is off (the default) only counts leave the store.
    new UserProfile(root).remember([
      { text: '用户喜欢先给结论', category: 'style', verified: true },
    ], { source: 'user' });
    const profileRes = await call(routes, '/ai-for-memory/api/state', { method: 'GET' });
    const profileBody = json(profileRes);
    assert.equal(profileBody.userProfile.count, 1);
    assert.equal(profileBody.userProfile.verified, 1);
    assert.equal(profileBody.userProfile.top.length, 0);
    deps.config.userProfileInject = true;
    const enabledRes = await call(routes, '/ai-for-memory/api/state', { method: 'GET' });
    const enabledBody = json(enabledRes);
    assert.equal(enabledBody.userProfile.top[0].text, '用户喜欢先给结论');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('panel action routes invoke their tools', async () => {
  const { root, routes, deps } = setup();
  try {
    for (const [route, body] of [
      ['/ai-for-memory/api/search', { root, query: 'q' }],
      ['/ai-for-memory/api/ask', { root, question: 'q' }],
      ['/ai-for-memory/api/memory/action', { root, action: 'stage', content: 'x' }],
      ['/ai-for-memory/api/context/action', { root, action: 'save' }],
      ['/ai-for-memory/api/context/restore', { root, context_id: 'c1' }],
      ['/ai-for-memory/api/snapshot/restore', { root, snapshot_id: 's1' }],
    ]) {
      const res = await call(routes, route, { body });
      assert.equal(res.statusCode, 200, `${route}: ${res.body}`);
      assert.equal(json(res).ok, true);
      assert.match(json(res).text, /^tool:/);
    }
    assert.ok(deps.runMcpTool);
    // snapshot/promote/restore are admin actions after the schema split; the
    // panel must route them to aim_memory_admin even in toolsMode=core.
    const routed = [];
    deps.runMcpTool = async (name) => {
      routed.push(name);
      return `tool:${name}`;
    };
    for (const [route, body] of [
      ['/ai-for-memory/api/memory/action', { root, action: 'snapshot', name: 'panel' }],
      ['/ai-for-memory/api/memory/action', { root, action: 'promote' }],
      ['/ai-for-memory/api/snapshot/restore', { root, snapshot_id: 's1' }],
    ]) {
      const res = await call(routes, route, { body });
      assert.equal(res.statusCode, 200, `${route}: ${res.body}`);
      assert.equal(json(res).ok, true);
    }
    assert.deepEqual(routed, ['aim_memory_admin', 'aim_memory_admin', 'aim_memory_admin']);
    for (const [route, body, status] of [
      ['/ai-for-memory/api/memory/action', { root, action: 'nope' }, 400],
      ['/ai-for-memory/api/context/action', { root, action: 'nope' }, 400],
      ['/ai-for-memory/api/context/restore', { root }, 400],
      ['/ai-for-memory/api/snapshot/restore', { root }, 400],
    ]) {
      const res = await call(routes, route, { body });
      assert.equal(res.statusCode, status, route);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('panel tools receive absent optional fields as absent, not undefined', async () => {
  let seen = null;
  const { root, routes } = setup({
    runMcpTool: async (_name, args) => { seen = args; return 'ok'; },
  });
  try {
    const res = await call(routes, '/ai-for-memory/api/search', {
      body: { root, query: '端口', scope: 'all', route: 'auto', mode: 'hybrid', top_k: 10 },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.ok(seen);
    assert.equal(Object.hasOwn(seen, 'category'), false);
    assert.equal(Object.hasOwn(seen, 'detail'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('panel knowledge and retention routes use the real store', async () => {
  const { root, routes, left, right } = setup();
  try {
    let res = await call(routes, '/ai-for-memory/api/knowledge/verify', {
      body: { root, scope: 'shared', doc_id: 'k_claim' },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).verified, true);

    res = await call(routes, '/ai-for-memory/api/knowledge/verify/batch', {
      body: { root, scope: 'shared', doc_ids: ['k_fact', 'missing'] },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(json(res).total, 2);

    // Correct a model claim, confirm the corrected sentence in one step.
    res = await call(routes, '/ai-for-memory/api/knowledge/edit', {
      body: { root, scope: 'shared', doc_id: 'k_claim', text: '面板路由测试模型自述（用户改正）' },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).verified, true);
    assert.equal(json(res).edited, true);
    assert.match(json(res).text, /用户改正/);

    res = await call(routes, '/ai-for-memory/api/knowledge/unverify', {
      body: { root, scope: 'shared', doc_id: 'k_claim' },
    });
    assert.equal(res.statusCode, 200, res.body);

    res = await call(routes, '/ai-for-memory/api/knowledge/forget', {
      body: { root, scope: 'shared', doc_id: 'k_claim' },
    });
    assert.equal(res.statusCode, 200, res.body);

    res = await call(routes, '/ai-for-memory/api/knowledge/pending/resolve', {
      body: { root, scope: 'shared', action: 'nope' },
    });
    assert.equal(res.statusCode, 400);

    res = await call(routes, '/ai-for-memory/api/retention/cleanup', { body: { root } });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).ok, true);

    res = await call(routes, '/ai-for-memory/api/snapshot/compare', {
      body: { root, scope: 'shared', left: left.snapshot_id, right: right.snapshot_id },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).left.snapshot_id, left.snapshot_id);

    res = await call(routes, '/ai-for-memory/api/snapshot/compare', {
      body: { root, scope: 'all', left: left.snapshot_id, right: right.snapshot_id },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).right.snapshot_id, right.snapshot_id);

    res = await call(routes, '/ai-for-memory/api/snapshot/compare', {
      body: { root, scope: 'shared', left: 'missing', right: 'missing' },
    });
    assert.equal(res.statusCode, 404);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('structured search hits identify the visible documents for the table', async () => {
  const { root, routes } = setup();
  try {
    let res = await call(routes, '/ai-for-memory/api/search/hits', {
      body: { root, query: '面板路由测试事实', scope: 'shared', mode: 'bm25', top_k: 10 },
    });
    assert.equal(res.statusCode, 200, res.body);
    const payload = json(res);
    assert.equal(payload.ok, true);
    assert.ok(Array.isArray(payload.hits));
    assert.ok(payload.hits.some((hit) => hit.doc_id === 'k_fact'));

    res = await call(routes, '/ai-for-memory/api/search/hits', {
      body: { root, query: '' },
    });
    assert.equal(res.statusCode, 400, res.body);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dangerous panel routes reject missing targets before side effects', async () => {
  const { root, routes } = setup();
  try {
    let res = await call(routes, '/ai-for-memory/api/session-logs/repair', {
      body: { session: 'missing-conversation' },
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(json(res).ok, false);

    res = await call(routes, '/ai-for-memory/api/local-engine/start', { body: {} });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(json(res).error, /缺少模型/);

    res = await call(routes, '/ai-for-memory/api/local-engine/stop', { body: {} });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).ok, true);

    res = await call(routes, '/ai-for-memory/api/network/action', {
      body: { root, action: 'nope' },
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(json(res).ok, false);

    res = await call(routes, '/ai-for-memory/api/knowledge/export', {
      method: 'GET',
      query: `?root=${encodeURIComponent(root)}&scope=shared&type=knowledge`,
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.match(String(res.headers['content-disposition'] ?? ''), /attachment/);

    res = await call(routes, '/ai-for-memory/api/knowledge/export', {
      method: 'GET',
      query: '?root=%2Fnot-a-registered-root&scope=shared',
    });
    assert.equal(res.statusCode, 400, res.body);

    res = await call(routes, '/ai-for-memory/api/memory/export', {
      method: 'GET',
      query: `?root=${encodeURIComponent(root)}&scope=shared`,
    });
    assert.equal(res.statusCode, 200, res.body);
    const snapshot = json(res);
    assert.equal(snapshot.format, 'ai-for-memory-snapshot');
    assert.equal(snapshot.format_version, 1);
    assert.ok(Array.isArray(snapshot.layers.knowledge));
    assert.ok(Array.isArray(snapshot.layers.staging));
    assert.ok(Array.isArray(snapshot.layers.archive));
    assert.ok(Array.isArray(snapshot.layers.decisions));
    assert.ok(Array.isArray(snapshot.layers.snapshots));
    assert.ok(Array.isArray(snapshot.layers.contexts));
    assert.ok(snapshot.counts.knowledge > 0);
    assert.ok(snapshot.counts.snapshots > 0);
    assert.ok(snapshot.counts.contexts > 0);
    assert.match(res.body, /\n {2}"format": "ai-for-memory-snapshot"/);
    assert.match(String(res.headers['content-disposition'] ?? ''), /memory-snapshot-/);

    res = await call(routes, '/ai-for-memory/api/knowledge/export', {
      method: 'GET',
      query: `?root=${encodeURIComponent(root)}&scope=all&type=knowledge&format=json`,
    });
    assert.equal(res.statusCode, 200, res.body);
    const mergedKnowledge = json(res);
    assert.equal(mergedKnowledge.scope, 'all');
    assert.ok(mergedKnowledge.docs.length > 0);
    assert.ok(Array.isArray(mergedKnowledge.conversations));

    res = await call(routes, '/ai-for-memory/api/knowledge/export', {
      method: 'GET',
      query: `?root=${encodeURIComponent(root)}&scope=all&type=sql`,
    });
    assert.equal(res.statusCode, 400, res.body);

    res = await call(routes, '/ai-for-memory/api/memory/export', {
      method: 'GET',
      query: `?root=${encodeURIComponent(root)}&scope=all`,
    });
    assert.equal(res.statusCode, 200, res.body);
    const mergedSnapshot = json(res);
    assert.equal(mergedSnapshot.scope, 'all');
    assert.ok(Array.isArray(mergedSnapshot.conversations));
    assert.ok(mergedSnapshot.conversations.length >= 1);

    res = await call(routes, '/ai-for-memory/api/memory/export', { method: 'POST' });
    assert.equal(res.statusCode, 405, res.body);

    res = await call(routes, '/ai-for-memory/api/network', {
      body: { root, enabled: false, role: 'local' },
    });
    assert.equal(res.statusCode, 200, res.body);
    res = await call(routes, '/ai-for-memory/api/network/status', {
      method: 'GET',
      query: `?root=${encodeURIComponent(root)}`,
    });
    assert.equal(res.statusCode, 200, res.body);
    res = await call(routes, '/ai-for-memory/api/network/action', {
      body: { root, action: 'status' },
    });
    assert.equal(res.statusCode, 200, res.body);

    for (const [route, method] of [
      ['/ai-for-memory/api/local-engine/start', 'GET'],
      ['/ai-for-memory/api/local-engine/stop', 'GET'],
      ['/ai-for-memory/api/knowledge/export', 'POST'],
      ['/ai-for-memory/api/network', 'GET'],
      ['/ai-for-memory/api/network/action', 'GET'],
    ]) {
      res = await call(routes, route, { method });
      assert.equal(res.statusCode, 405, route);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('export routes reject conversations the current session cannot see', async () => {
  const { root, routes } = setup();
  try {
    const scopes = new MemoryScopes(root);
    const publicKey = scopes.ensureSession('public-export-session', { public: true });
    const privateKey = scopes.ensureSession('private-export-session', { public: false });
    assert.ok(publicKey && privateKey);

    for (const route of ['/ai-for-memory/api/knowledge/export', '/ai-for-memory/api/memory/export']) {
      let res = await call(routes, route, {
        method: 'GET',
        query: `?root=${encodeURIComponent(root)}&scope=session&session=public-export-session`,
      });
      assert.equal(res.statusCode, 200, `${route} public: ${res.body}`);

      res = await call(routes, route, {
        method: 'GET',
        query: `?root=${encodeURIComponent(root)}&scope=session&session=private-export-session`,
      });
      assert.equal(res.statusCode, 403, `${route} private: ${res.body}`);

      // The actual owner tab can export its own private conversation, and a
      // download link carries the same identity when it cannot set a header.
      res = await call(routes, route, {
        method: 'GET',
        query: `?root=${encodeURIComponent(root)}&scope=session&session=private-export-session`,
        session: 'private-export-session',
      });
      assert.equal(res.statusCode, 200, `${route} own private: ${res.body}`);
      res = await call(routes, route, {
        method: 'GET',
        query: `?root=${encodeURIComponent(root)}&scope=session&session=private-export-session&identity=private-export-session`,
      });
      assert.equal(res.statusCode, 200, `${route} identity link: ${res.body}`);

      res = await call(routes, route, {
        method: 'GET',
        query: `?root=${encodeURIComponent(root)}&scope=session&session=missing-export-session`,
      });
      assert.equal(res.statusCode, 404, `${route} missing: ${res.body}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('panel destructive and export routes require their capability grant', async () => {
  const { root, routes, deps } = setup();
  try {
    deps.config.capabilityExport = false;
    deps.config.capabilityForget = false;
    deps.config.capabilityRepair = false;

    for (const [route, options] of [
      ['/ai-for-memory/api/knowledge/export', {
        method: 'GET', query: `?root=${encodeURIComponent(root)}&scope=shared`,
      }],
      ['/ai-for-memory/api/memory/export', {
        method: 'GET', query: `?root=${encodeURIComponent(root)}&scope=shared`,
      }],
      ['/ai-for-memory/api/knowledge/forget', {
        body: { root, doc_id: 'k_fact', scope: 'session' },
      }],
      ['/ai-for-memory/api/session-logs/repair', {
        body: { session: 'some-session', apply: true },
      }],
      ['/ai-for-memory/api/retention/cleanup', {
        body: { root },
      }],
      // A record download is memory content leaving the panel, and a git push
      // uploads it to a remote: both are egress and obey the export grant.
      ['/ai-for-memory/api/record/download', {
        method: 'GET', query: `?root=${encodeURIComponent(root)}&scope=shared&kind=knowledge&id=k_fact`,
      }],
      ['/ai-for-memory/api/network/action', {
        body: { root, action: 'push' },
      }],
      ['/ai-for-memory/api/network/action', {
        body: { root, action: 'rebase' },
      }],
    ]) {
      const res = await call(routes, route, options);
      assert.equal(res.statusCode, 403, `${route}: ${res.body}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('knowledge/forget deletes only with the capability granted', async () => {
  const { root, routes } = setup();
  try {
    let res = await call(routes, '/ai-for-memory/api/knowledge/forget', {
      body: { root, doc_id: 'k_fact', scope: 'shared' },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).deleted, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('state and session settings enforce conversation visibility', async () => {
  const { root, routes } = setup();
  try {
    const scopes = new MemoryScopes(root);
    const hiddenKey = scopes.ensureSession('hidden-panel-session', { public: false });
    const publicKey = scopes.ensureSession('public-panel-session', { public: true });
    assert.ok(hiddenKey && publicKey);

    let res = await call(routes, '/ai-for-memory/api/state', {
      method: 'GET',
      query: `?root=${encodeURIComponent(root)}&session=hidden-panel-session`,
    });
    assert.equal(res.statusCode, 403, res.body);

    res = await call(routes, '/ai-for-memory/api/state', {
      method: 'GET',
      query: `?root=${encodeURIComponent(root)}&session=public-panel-session`,
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).ok, true);

    res = await call(routes, '/ai-for-memory/api/session', {
      body: { root, session: 'hidden-panel-session', public: true },
    });
    assert.equal(res.statusCode, 403, res.body);
    assert.equal(scopes.readMeta(hiddenKey).public, false);

    res = await call(routes, '/ai-for-memory/api/conversations/bulk', {
      body: { root, action: 'open', keys: [hiddenKey] },
    });
    assert.equal(res.statusCode, 403, res.body);
    assert.equal(scopes.readMeta(hiddenKey).public, false);

    // A public row is readable, but bulk open/close changes its metadata, so
    // it must still require write ownership.
    res = await call(routes, '/ai-for-memory/api/conversations/bulk', {
      body: { root, action: 'close', keys: [publicKey] },
    });
    assert.equal(res.statusCode, 403, res.body);
    assert.equal(scopes.readMeta(publicKey).public, true);

    // Building a RAG index writes derived vectors into the target conversation;
    // a hidden/public row is not a write grant.
    res = await call(routes, '/ai-for-memory/api/rag/index', {
      body: { root, session: 'hidden-panel-session' },
    });
    assert.equal(res.statusCode, 403, res.body);

    // Public means readable, not writable: a caller cannot rename another
    // conversation just because it is visible in the panel.
    res = await call(routes, '/ai-for-memory/api/session', {
      body: { root, session: 'public-panel-session', label: 'renamed' },
    });
    assert.equal(res.statusCode, 403, res.body);

    // The same rule applies before a panel tool can resolve a live session:
    // hidden conversations must not be reachable through /search or /ask.
    res = await call(routes, '/ai-for-memory/api/search', {
      body: { root, session: 'hidden-panel-session', query: '秘密' },
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(String(json(res).error ?? ''), /无权|未登记/);

    // A public conversation is readable, but its knowledge cannot be verified
    // or otherwise mutated by another conversation.
    res = await call(routes, '/ai-for-memory/api/knowledge/verify', {
      body: { root, scope: 'session', session: 'public-panel-session', doc_id: 'k_fact' },
    });
    assert.equal(res.statusCode, 400, res.body);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('panel identity comes from the tab header, not process-wide recent activity', async () => {
  const { root, routes, deps } = setup();
  try {
    const scopes = new MemoryScopes(root);
    scopes.ensureSession('tab-a', { public: false });
    scopes.ensureSession('tab-b', { public: false });
    // B is the newest activity, but this request comes from tab A.
    deps.runtime = { activity: new Map([['tab-b', Date.now()]]) };

    let res = await call(routes, '/ai-for-memory/api/state', {
      method: 'GET',
      query: '?session=tab-a',
      session: 'tab-a',
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).currentSessionId, 'tab-a');

    // Without a tab header, recent activity must not select a private
    // conversation for data reads.
    res = await call(routes, '/ai-for-memory/api/state', { method: 'GET' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).selectedSession, null);

    // A cannot read B just because B is the newest active conversation.
    res = await call(routes, '/ai-for-memory/api/state', {
      method: 'GET',
      query: '?session=tab-b',
      session: 'tab-a',
    });
    assert.equal(res.statusCode, 403, res.body);

    // A can still rename itself even while B is newest.
    res = await call(routes, `${PREFIX}/session`, {
      body: { root, session: 'tab-a', label: 'tab A' },
      session: 'tab-a',
    });
    assert.equal(res.statusCode, 200, res.body);

    // A cannot write B.
    res = await call(routes, `${PREFIX}/session`, {
      body: { root, session: 'tab-b', label: 'hijacked' },
      session: 'tab-a',
    });
    assert.equal(res.statusCode, 403, res.body);

    // Reversing the tab header reverses the identity, independent of activity.
    res = await call(routes, '/ai-for-memory/api/state', {
      method: 'GET',
      query: '?session=tab-a',
      session: 'tab-b',
    });
    assert.equal(res.statusCode, 403, res.body);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('memory export enforces the configured byte ceiling', async () => {
  const { root, routes, deps } = setup();
  try {
    deps.config.maxMemoryExportBytes = 1024;
    const res = await call(routes, '/ai-for-memory/api/memory/export', {
      method: 'GET',
      query: `?root=${encodeURIComponent(root)}&scope=shared`,
    });
    assert.equal(res.statusCode, 413, res.body);
    assert.equal(json(res).ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cloud provider route gates writes and edits the DSH pi-ai map', async () => {
  /** @type {any} */
  let config = { providers: {} };
  const keys = new Map();
  const entry = { options: { name: '@deepseek-ai/dsh-llm-pi-ai' } };
  const editor = {
    entries: () => [entry],
    configuration: () => [{ entry, inherited: {}, override: config }],
    edit: async (_entry, merge) => { config = merge(config); },
  };
  const credentials = {
    async set(ref, value) { keys.set(ref, value); },
    async unset(ref) { keys.delete(ref); },
    async resolve(ref) { return keys.has(ref) ? { value: keys.get(ref) } : undefined; },
    async describe(ref) { return { configured: keys.has(ref), masked: keys.has(ref) ? 'sk-…' : '' }; },
  };
  const { routes, root, registryDir } = setup({
    editor,
    credentials,
    config: normalizeConfig({ capabilityApi: true }),
  });
  try {
    const blockedSetup = setup({
      editor,
      credentials,
      config: normalizeConfig({ capabilityApi: false }),
    });
    const blocked = await call(blockedSetup.routes, '/ai-for-memory/api/cloud-providers', {
      method: 'POST',
      body: { action: 'save', provider: 'acme', base_url: 'https://acme.example/v1', models: ['m1'] },
    });
    assert.equal(blocked.statusCode, 403);
    // `test` dials a caller-supplied address, so it is gated the same way: an
    // ungated probe turned the panel into an egress proxy for anything on the
    // loopback interface.
    const blockedProbe = await call(blockedSetup.routes, '/ai-for-memory/api/cloud-providers', {
      method: 'POST',
      body: { action: 'test', base_url: 'http://127.0.0.1:1/v1' },
    });
    assert.equal(blockedProbe.statusCode, 403, blockedProbe.body);
    assert.equal(json(blockedProbe).ok, false);
    const blockedSelect = await call(blockedSetup.routes, '/ai-for-memory/api/cloud-providers', {
      method: 'POST',
      body: { action: 'select', provider: 'evil', model: 'x' },
    });
    assert.equal(blockedSelect.statusCode, 403, blockedSelect.body);
    fs.rmSync(blockedSetup.root, { recursive: true, force: true });
    fs.rmSync(blockedSetup.registryDir, { recursive: true, force: true });
    const saved = await call(routes, '/ai-for-memory/api/cloud-providers', {
      method: 'POST',
      body: {
        action: 'save', provider: 'acme', base_url: 'https://acme.example/v1',
        models: ['m1'], api_key: 'sk-secret',
      },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    const listed = await call(routes, '/ai-for-memory/api/cloud-providers', { method: 'GET' });
    assert.equal(listed.statusCode, 200, listed.body);
    assert.equal(json(listed).providers[0].provider, 'acme');
    assert.equal(json(listed).providers[0].has_key, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(registryDir, { recursive: true, force: true });
  }
});

test('panel config save reaches the editor only after validation', async () => {
  let edited = null;
  const { root, routes } = setup({
    entry: { id: 'routes-entry' },
    editor: {
      async edit(entry, merge) {
        edited = { entry, merge: merge({}) };
      },
    },
  });
  try {
    const res = await call(routes, '/ai-for-memory/api/config', { body: { root } });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).ok, true);
    assert.ok(edited, 'a valid config must reach the editor');
    assert.equal(edited.entry.id, 'routes-entry');
    assert.equal(edited.merge.root, root);
    // 0 is a valid absolute-cap value ("off") and must survive the merge
    // instead of falling back to the 60000 default.
    const capped = await call(routes, '/ai-for-memory/api/config', {
      body: {
        root,
        contextMaxTokens: 0,
        toolsMode: 'full',
        enabledTools: ['aim_search', 'aim_ask'],
        disabledFeatures: ['aim_ask'],
        contextUsagePercent: 45,
        queryExpand: false,
        localRerank: true,
        llmRewrite: true,
        userProfileDefaultScope: 'shared',
      },
    });
    assert.equal(capped.statusCode, 200, capped.body);
    assert.equal(edited.merge.contextMaxTokens, 0, '0 must not fall back to the 60000 default');
    assert.equal(edited.merge.toolsMode, 'full');
    assert.deepEqual(edited.merge.enabledTools, ['aim_search', 'aim_ask']);
    assert.deepEqual(edited.merge.disabledFeatures, ['aim_ask']);
    assert.equal(edited.merge.contextUsagePercent, 45);
    assert.equal(edited.merge.queryExpand, false);
    assert.equal(edited.merge.localRerank, true);
    assert.equal(edited.merge.llmRewrite, true);
    assert.equal(edited.merge.userProfileDefaultScope, 'shared');
    const knobs = await call(routes, '/ai-for-memory/api/config', {
      body: {
        root,
        prefetchEnabled: false,
        prefetchMaxDocs: 40,
        prefetchMaxContexts: 5,
        prefetchMaxBytes: 4 * 1024 * 1024,
        triggerOnCue: false,
        triggerOnError: false,
        triggerOnWrite: false,
        triggerMaxHits: 2,
        triggerBudgetChars: 600,
      },
    });
    assert.equal(knobs.statusCode, 200, knobs.body);
    assert.equal(edited.merge.prefetchEnabled, false);
    assert.equal(edited.merge.prefetchMaxDocs, 40);
    assert.equal(edited.merge.prefetchMaxContexts, 5);
    assert.equal(edited.merge.prefetchMaxBytes, 4 * 1024 * 1024);
    assert.equal(edited.merge.triggerOnCue, false);
    assert.equal(edited.merge.triggerOnError, false);
    assert.equal(edited.merge.triggerOnWrite, false);
    assert.equal(edited.merge.triggerMaxHits, 2);
    assert.equal(edited.merge.triggerBudgetChars, 600);
    const badHits = await call(routes, '/ai-for-memory/api/config', { body: { root, triggerMaxHits: 9 } });
    assert.equal(badHits.statusCode, 400, badHits.body);
    const badBudget = await call(routes, '/ai-for-memory/api/config', { body: { root, triggerBudgetChars: 10 } });
    assert.equal(badBudget.statusCode, 400, badBudget.body);
    const badMode = await call(routes, '/ai-for-memory/api/config', { body: { toolsMode: 'all' } });
    assert.equal(badMode.statusCode, 400, badMode.body);
    const badExpand = await call(routes, '/ai-for-memory/api/config', { body: { queryExpand: 'yes' } });
    assert.equal(badExpand.statusCode, 400, badExpand.body);
    const badRerank = await call(routes, '/ai-for-memory/api/config', { body: { localRerank: 'yes' } });
    assert.equal(badRerank.statusCode, 400, badRerank.body);
    const badRewrite = await call(routes, '/ai-for-memory/api/config', { body: { llmRewrite: 'yes' } });
    assert.equal(badRewrite.statusCode, 400, badRewrite.body);
    const badProfileScope = await call(routes, '/ai-for-memory/api/config', { body: { userProfileDefaultScope: 'viewers' } });
    assert.equal(badProfileScope.statusCode, 400, badProfileScope.body);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('config save refuses to carry an API key across endpoint origins', async () => {
  const harness = setup();
  const { root, registryDir, deps, routes } = harness;
  let saved = null;
  try {
    const current = normalizeConfig({
      root,
      externalBaseUrl: 'https://provider-a.example/v1',
      externalApiKey: 'A_KEY',
    });
    deps.config = current;
    deps.entry = { id: 'entry' };
    deps.editor = {
      async edit(_entry, merge) { saved = merge(current); },
    };

    const moved = await call(routes, `${PREFIX}/config`, {
      body: {
        root,
        externalBaseUrl: 'https://provider-b.example/v1',
        externalApiKey: '',
      },
    });
    assert.equal(moved.statusCode, 400, moved.body);
    assert.match(json(moved).error, /externalApiKey/);
    assert.equal(saved, null, 'a cross-origin key must not reach the config editor');

    // Same origin, different path is still the same server and may keep the key.
    const sameOrigin = await call(routes, `${PREFIX}/config`, {
      body: {
        root,
        externalBaseUrl: 'https://provider-a.example/v2',
        externalApiKey: '',
      },
    });
    assert.equal(sameOrigin.statusCode, 200, sameOrigin.body);
    assert.equal(saved.externalApiKey, 'A_KEY');
    assert.equal(saved.externalBaseUrl, 'https://provider-a.example/v2');

    // Re-entering a key is an explicit decision and may move to a new origin.
    saved = null;
    const explicit = await call(routes, `${PREFIX}/config`, {
      body: {
        root,
        externalBaseUrl: 'https://provider-b.example/v1',
        externalApiKey: 'B_KEY',
      },
    });
    assert.equal(explicit.statusCode, 200, explicit.body);
    assert.equal(saved.externalApiKey, 'B_KEY');

    // An explicit clear is allowed; the old key is not retained for the new
    // origin. (The caller is responsible for entering B's key before use.)
    saved = null;
    const cleared = await call(routes, `${PREFIX}/config`, {
      body: {
        root,
        externalBaseUrl: 'https://provider-b.example/v1',
        externalApiKey: '-',
      },
    });
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.equal(saved.externalApiKey, '');

    // An empty embed key inherits the main key; changing the embed endpoint to
    // another origin would forward that retained main key there.
    deps.config = current;
    const embedMoved = await call(routes, `${PREFIX}/config`, {
      body: {
        root,
        externalEmbedBaseUrl: 'https://provider-b.example/v1',
        externalEmbedApiKey: '',
      },
    });
    assert.equal(embedMoved.statusCode, 400, embedMoved.body);
    assert.match(json(embedMoved).error, /externalEmbedApiKey/);

    // Clearing the layer key with "-" is not a bypass: the layer would inherit
    // the main key, which still belongs to provider A.
    const embedCleared = await call(routes, `${PREFIX}/config`, {
      body: {
        root,
        externalEmbedBaseUrl: 'https://provider-b.example/v1',
        externalEmbedApiKey: '-',
      },
    });
    assert.equal(embedCleared.statusCode, 400, embedCleared.body);
    assert.match(json(embedCleared).error, /主 Key/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(registryDir, { recursive: true, force: true });
  }
});

test('panel conversation and validation routes answer without crashing', async () => {
  const { root, routes, deps } = setup();
  const callAs = (route, options = {}) => call(routes, route, { ...options, session: 'routes-conversation' });
  const key = sessionKey('routes-conversation');
  deps.runtime = { activity: new Map([['routes-conversation', Date.now()]]) };
  try {
    const scopes = new MemoryScopes(root);
    scopes.setPublic(key, false);
    let res = await callAs('/ai-for-memory/api/conversations/bulk', {
      body: { root, action: 'open', keys: [key] },
    });
    assert.equal(res.statusCode, 200, res.body);
    res = await callAs('/ai-for-memory/api/conversations/bulk', {
      body: { root, action: 'nope', keys: [key] },
    });
    assert.equal(res.statusCode, 400);
    res = await callAs('/ai-for-memory/api/conversations/bulk', {
      body: { root, action: 'open', keys: [] },
    });
    assert.equal(res.statusCode, 400);

    res = await callAs('/ai-for-memory/api/session', {
      body: { root, session: key, label: 'renamed' },
    });
    assert.equal(res.statusCode, 200, res.body);
    res = await callAs('/ai-for-memory/api/session', { body: { root } });
    assert.equal(res.statusCode, 400);

    res = await callAs('/ai-for-memory/api/rag/index', { body: { root, scope: 'shared' } });
    assert.equal(res.statusCode, 400, res.body);

    res = await callAs('/ai-for-memory/api/record/download', {
      method: 'GET',
      query: `?root=${encodeURIComponent(root)}&kind=knowledge&id=missing`,
    });
    assert.equal(res.statusCode, 404, res.body);

    res = await callAs('/ai-for-memory/api/mcp/rotate', { body: {} });
    assert.equal(res.statusCode, 400, res.body);

    res = await callAs('/ai-for-memory/api/local-engine/config', { body: { modelId: 'missing' } });
    assert.equal(res.statusCode, 400, res.body);

    res = await callAs('/ai-for-memory/api/local-engine', { method: 'GET' });
    assert.equal(res.statusCode, 200, res.body);

    // Local paths are validated before the config editor is consulted, so a
    // relative model root / executable path cannot be saved.
    res = await callAs('/ai-for-memory/api/config', {
      body: { localModelsRoot: 'relative-models' },
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(json(res).error, /绝对路径/);
    res = await callAs('/ai-for-memory/api/config', {
      body: { localLlamaServer: 'llama.cpp/llama-server' },
    });
    assert.equal(res.statusCode, 400, res.body);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('MCP HTTP route accepts a JSON-RPC batch array', async () => {
  const { routes, deps } = setup();
  deps.config.mcpEnabled = true;
  deps.config.capabilityMcp = true;
  deps.mcpToken = 'batch-token';
  const res = await call(routes, '/ai-for-memory/mcp', {
    headers: { authorization: 'Bearer batch-token' },
    body: [
      { jsonrpc: '2.0', id: 1, method: 'initialize' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ],
  });
  assert.equal(res.statusCode, 200, res.body);
  const replies = json(res);
  assert.ok(Array.isArray(replies), res.body);
  assert.deepEqual(replies.map((row) => row.id), [1, 2]);
});

test('MCP allowlist matches MCP tool names, not internal tool names', async () => {
  const { root, routes, deps } = setup();
  deps.config.mcpEnabled = true;
  deps.config.capabilityMcp = true;
  deps.config.mcpTools = ['aim_remember'];
  deps.mcpToken = 'allow-token';
  deps.listMcpRoots = () => [{ root, workspace: root, label: root }];
  const headers = { authorization: 'Bearer allow-token' };

  const listed = await call(routes, '/ai-for-memory/mcp', {
    headers,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  });
  assert.equal(listed.statusCode, 200, listed.body);
  assert.deepEqual(json(listed).result.tools.map((tool) => tool.name), ['aim_remember']);

  // aim_remember dispatches internally to `aim_memory`; checking the internal
  // name against the MCP allowlist rejected every allowed tool.
  const remembered = await call(routes, '/ai-for-memory/mcp', {
    headers,
    body: {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'aim_remember', arguments: { root, text: '一条结论' } },
    },
  });
  assert.equal(remembered.statusCode, 200, remembered.body);
  assert.equal(json(remembered).result.isError ?? false, false, remembered.body);
  assert.match(json(remembered).result.content[0].text, /tool:aim_memory/);

  const rejected = await call(routes, '/ai-for-memory/mcp', {
    headers,
    body: {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'aim_search', arguments: { root, query: 'x' } },
    },
  });
  assert.equal(rejected.statusCode, 200, rejected.body);
  assert.equal(json(rejected).error.code, -32602);
});

test('skill routes list/read/import/remove and edit read-only roots', async () => {
  const harness = setup();
  const { root, deps, routes } = harness;
  const source = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-skill-src-'));
  try {
    fs.mkdirSync(path.join(source, 'demo'), { recursive: true });
    fs.writeFileSync(path.join(source, 'demo', 'SKILL.md'),
      '---\nname: demo\ndescription: 面板导入的技能\n---\n\n# Demo\n\npanel body', 'utf8');
    fs.mkdirSync(path.join(root, 'skills', 'local'), { recursive: true });
    fs.writeFileSync(path.join(root, 'skills', 'local', 'SKILL.md'),
      '---\nname: local\ndescription: 本机技能\n---\n\nlocal body', 'utf8');

    const listed = await call(routes, `${PREFIX}/skills`, {
      method: 'GET', query: `?root=${encodeURIComponent(root)}`,
    });
    assert.equal(listed.statusCode, 200, listed.body);
    const catalog = json(listed);
    assert.deepEqual(catalog.skills.map((row) => row.name).sort(), ['local']);
    assert.equal(catalog.skills[0].body, undefined, 'catalog rows must not carry bodies');

    const imported = await call(routes, `${PREFIX}/skills/import`, {
      body: { root, source: path.join(source, 'demo') },
    });
    assert.equal(imported.statusCode, 200, imported.body);
    assert.equal(json(imported).name, 'demo');

    const read = await call(routes, `${PREFIX}/skills/read`, { body: { root, name: 'demo' } });
    assert.equal(read.statusCode, 200, read.body);
    assert.match(json(read).skill.body, /panel body/);

    const toggledOff = await call(routes, `${PREFIX}/skills/toggle`, {
      body: { root, name: 'demo', enabled: false },
    });
    assert.equal(toggledOff.statusCode, 200, toggledOff.body);
    const afterOff = json(await call(routes, `${PREFIX}/skills`, {
      method: 'GET', query: `?root=${encodeURIComponent(root)}`,
    }));
    assert.equal(afterOff.skills.find((row) => row.name === 'demo').enabled, false,
      'the catalog keeps disabled rows so the panel can re-enable them');
    assert.equal((await call(routes, `${PREFIX}/skills/read`, { body: { root, name: 'demo' } })).statusCode, 404);
    await call(routes, `${PREFIX}/skills/toggle`, { body: { root, name: 'demo', enabled: true } });

    // The disable gate: force is required, and capabilityForget is checked.
    const noForce = await call(routes, `${PREFIX}/skills/remove`, { body: { root, name: 'demo' } });
    assert.equal(noForce.statusCode, 400);
    assert.match(json(noForce).error, /force/);
    const disabled = captureRoutes({ ...deps, config: normalizeConfig({ root, capabilityForget: false }) });
    const denied = await call(disabled, `${PREFIX}/skills/remove`, { body: { root, name: 'demo', force: true } });
    assert.equal(denied.statusCode, 403);
    assert.match(json(denied).error, /capabilityForget/);
    const removed = await call(routes, `${PREFIX}/skills/remove`, { body: { root, name: 'demo', force: true } });
    assert.equal(removed.statusCode, 200, removed.body);

    // Adding an external root edits skillDirs through the shared editor.
    let edited = null;
    const mutable = { config: normalizeConfig({ root }) };
    const withEditor = captureRoutes({
      ...deps,
      get config() { return mutable.config; },
      entry: { id: 'entry' },
      editor: {
        edit: async (_entry, mutate) => {
          mutable.config = normalizeConfig(mutate(mutable.config));
          edited = mutable.config.skillDirs;
        },
      },
    });
    const added = await call(withEditor, `${PREFIX}/skills/roots`, {
      body: { root, action: 'add', dir: path.join(root, 'external') },
    });
    assert.equal(added.statusCode, 200, added.body);
    assert.deepEqual(edited, [path.join(root, 'external')]);
    const removedRoot = await call(withEditor, `${PREFIX}/skills/roots`, {
      body: { root, action: 'remove', dir: path.join(root, 'external') },
    });
    assert.equal(removedRoot.statusCode, 200, removedRoot.body);
    assert.deepEqual(json(removedRoot).skillDirs, []);
  } finally {
    fs.rmSync(source, { recursive: true, force: true });
    fs.rmSync(harness.root, { recursive: true, force: true });
    fs.rmSync(harness.registryDir, { recursive: true, force: true });
  }
});

test('hit-rate auxiliary route reads counters and clears only the ledger', async () => {
  const harness = setup();
  try {
    const key = 'error:ENOENT config.json';
    recordTriggerAttempt(harness.root, { kind: 'error', key });
    recordTriggerOutcome(harness.root, {
      kind: 'error', key, retrieved: 1, injected: 1, docs: ['k_fact'], injectedDocs: ['k_fact'],
    });
    assert.ok(fs.existsSync(hitRateFile(harness.root)));

    const read = await call(harness.routes, `${PREFIX}/hit-rate`, {
      method: 'GET', query: `?root=${encodeURIComponent(harness.root)}&scope=shared`,
    });
    assert.equal(read.statusCode, 200, read.body);
    const body = json(read);
    assert.equal(body.summary.kinds.error.attempts, 1);
    assert.equal(body.summary.kinds.error.injected, 1);
    assert.equal(body.docs[0].docId, 'k_fact');
    assert.equal(body.docs[0].injected, 1);
    assert.equal(body.signatures[0].key, key);
    assert.equal(body.counterfactual.signature.probes, 0);
    assert.equal(body.counterfactual.signature.misSuppressionRate, null);

    const reset = await call(harness.routes, `${PREFIX}/hit-rate`, { body: { root: harness.root, scope: 'shared' } });
    assert.equal(reset.statusCode, 200, reset.body);
    assert.equal(json(reset).summary.kinds.error.attempts, 0);
    assert.equal(readHitRate(harness.root).signatures && Object.keys(readHitRate(harness.root).signatures).length, 0);
    // Clearing the layer never touches the knowledge it described.
    assert.equal(harness.store.knowledgeStats().documents >= 2, true);
  } finally {
    fs.rmSync(harness.root, { recursive: true, force: true });
    fs.rmSync(harness.registryDir, { recursive: true, force: true });
  }
});

test('hit-rate reset cannot fall back to the shared ledger', async () => {
  const harness = setup();
  try {
    const scopes = new MemoryScopes(harness.root);
    const ownKey = scopes.ensureSession('hit-own', { public: false });
    const otherKey = scopes.ensureSession('hit-other', { public: false });
    await scopes.setViewers(otherKey, ['hit-own']);
    const ownRoot = scopes.sessionStore(ownKey).root;
    const otherRoot = scopes.sessionStore(otherKey).root;

    recordTriggerAttempt(harness.root, { kind: 'error', key: 'shared-marker' });
    recordTriggerAttempt(ownRoot, { kind: 'error', key: 'own-marker' });
    recordTriggerAttempt(otherRoot, { kind: 'error', key: 'other-marker' });
    const sharedBefore = readHitRate(harness.root);

    // A missing target must fail closed instead of clearing the shared ledger.
    let res = await call(harness.routes, `${PREFIX}/hit-rate`, {
      body: { root: harness.root, scope: 'session', session: 'missing-hit-session' },
      session: 'hit-own',
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.deepEqual(readHitRate(harness.root), sharedBefore);

    // A read grant on another conversation is not permission to reset it.
    res = await call(harness.routes, `${PREFIX}/hit-rate`, {
      body: { root: harness.root, scope: 'session', session: 'hit-other' },
      session: 'hit-own',
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.deepEqual(readHitRate(harness.root), sharedBefore);

    // The tab may reset its own ledger; the shared ledger stays untouched.
    res = await call(harness.routes, `${PREFIX}/hit-rate`, {
      body: { root: harness.root, scope: 'session', session: 'hit-own' },
      session: 'hit-own',
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(readHitRate(harness.root), sharedBefore);
    assert.equal(Object.keys(readHitRate(ownRoot).signatures ?? {}).length, 0);
  } finally {
    fs.rmSync(harness.root, { recursive: true, force: true });
    fs.rmSync(harness.registryDir, { recursive: true, force: true });
  }
});

test('hit-rate all scope aggregates visible conversations and rejects bulk reset', async () => {
  const harness = setup();
  try {
    const scopes = new MemoryScopes(harness.root);
    const ownKey = scopes.ensureSession('hit-all-own', { public: false });
    const publicKey = scopes.ensureSession('hit-all-public', { public: true });
    const hiddenKey = scopes.ensureSession('hit-all-hidden', { public: false });
    const ownRoot = scopes.sessionStore(ownKey).root;
    const publicRoot = scopes.sessionStore(publicKey).root;
    const hiddenRoot = scopes.sessionStore(hiddenKey).root;

    recordTriggerAttempt(ownRoot, { kind: 'error', key: 'own-key' });
    recordTriggerOutcome(ownRoot, { kind: 'error', key: 'own-key', retrieved: 1, injected: 1, docs: ['k_own'], injectedDocs: ['k_own'] });
    recordTriggerAttempt(publicRoot, { kind: 'error', key: 'public-key' });
    recordTriggerOutcome(publicRoot, { kind: 'error', key: 'public-key', retrieved: 1, injected: 0, docs: ['k_public'] });
    recordTriggerAttempt(hiddenRoot, { kind: 'error', key: 'hidden-key' });
    recordTriggerOutcome(hiddenRoot, { kind: 'error', key: 'hidden-key', retrieved: 1, injected: 1, docs: ['k_hidden'], injectedDocs: ['k_hidden'] });
    recordTriggerAttempt(harness.root, { kind: 'error', key: 'shared-key' });
    recordTriggerOutcome(harness.root, { kind: 'error', key: 'shared-key', retrieved: 1, injected: 1, docs: ['k_shared'], injectedDocs: ['k_shared'] });

    const read = await call(harness.routes, `${PREFIX}/hit-rate`, {
      method: 'GET',
      query: `?root=${encodeURIComponent(harness.root)}&scope=all`,
      session: 'hit-all-own',
    });
    assert.equal(read.statusCode, 200, read.body);
    const body = json(read);
    assert.equal(body.summary.kinds.error.attempts, 3);
    assert.equal(body.summary.kinds.error.injected, 2);
    assert.equal(body.summary.kinds.error.deliveryRate, 2 / 3);
    const signatureKeys = body.signatures.map((row) => row.key);
    assert.ok(signatureKeys.includes('own-key'));
    assert.ok(signatureKeys.includes('public-key'));
    assert.ok(signatureKeys.includes('shared-key'));
    assert.equal(signatureKeys.includes('hidden-key'), false);

    const reset = await call(harness.routes, `${PREFIX}/hit-rate`, {
      body: { root: harness.root, scope: 'all' },
      session: 'hit-all-own',
    });
    assert.equal(reset.statusCode, 400, reset.body);
    assert.equal(readHitRate(ownRoot).triggers.error.attempts, 1);
    assert.equal(readHitRate(harness.root).triggers.error.attempts, 1);
    assert.equal(readHitRate(publicRoot).triggers.error.attempts, 1);
    assert.equal(readHitRate(hiddenRoot).triggers.error.attempts, 1, 'hidden conversation is never touched');
  } finally {
    fs.rmSync(harness.root, { recursive: true, force: true });
    fs.rmSync(harness.registryDir, { recursive: true, force: true });
  }
});

test('user layer route lists the seventh layer without mixing it into knowledge', async () => {
  const harness = setup();
  try {
    new UserProfile(harness.root).remember([
      { text: '回答先给结论，再展开细节', category: 'style', confidence: 0.9 },
    ]);
    const read = await call(harness.routes, `${PREFIX}/user-profile`, {
      method: 'GET', query: `?root=${encodeURIComponent(harness.root)}`,
    });
    assert.equal(read.statusCode, 200, read.body);
    const body = json(read);
    assert.equal(body.stats.count, 1);
    assert.equal(body.entries[0].category, 'style');
    assert.match(body.entries[0].text, /先给结论/);
    // The seventh layer is separate from the six accuracy layers.
    assert.equal(harness.store.knowledgeStats().documents, 2);
  } finally {
    fs.rmSync(harness.root, { recursive: true, force: true });
    fs.rmSync(harness.registryDir, { recursive: true, force: true });
  }
});

test('user layer route confirms and deletes a shared or conversation entry', async () => {
  const harness = setup();
  try {
    const profile = new UserProfile(harness.root);
    const { added } = profile.remember([{ text: '用户偏好先给结论', category: 'style' }]);
    const id = added[0].id;
    const verified = await call(harness.routes, `${PREFIX}/user-profile`, {
      method: 'POST',
      body: { root: harness.root, scope: 'shared', action: 'verify', doc_id: id },
    });
    assert.equal(verified.statusCode, 200, verified.body);
    assert.equal(new UserProfile(harness.root).get(id).verified, true);

    const removed = await call(harness.routes, `${PREFIX}/user-profile`, {
      method: 'POST',
      body: { root: harness.root, scope: 'shared', action: 'delete', doc_id: id },
    });
    assert.equal(removed.statusCode, 200, removed.body);
    assert.equal(new UserProfile(harness.root).get(id), null);
  } finally {
    fs.rmSync(harness.root, { recursive: true, force: true });
    fs.rmSync(harness.registryDir, { recursive: true, force: true });
  }
});

test('user profile verify and delete require ownership, not a read grant', async () => {
  const harness = setup();
  try {
    const scopes = new MemoryScopes(harness.root);
    scopes.ensureSession('user-own', { public: false });
    const otherKey = scopes.ensureSession('user-other', { public: false });
    await scopes.setViewers(otherKey, ['user-own']);
    const otherProfile = new UserProfile(scopes.sessionStore(otherKey).root);
    const { added } = otherProfile.remember([{ text: '另一个对话的私有画像', category: 'style' }]);
    const docId = added[0].id;

    // Read access is granted above, but neither verify nor delete is a write
    // grant.
    for (const action of ['verify', 'delete']) {
      const res = await call(harness.routes, `${PREFIX}/user-profile`, {
        body: {
          root: harness.root,
          scope: 'session',
          session: 'user-other',
          action,
          doc_id: docId,
        },
        session: 'user-own',
      });
      assert.equal(res.statusCode, 400, `${action}: ${res.body}`);
    }
    assert.equal(otherProfile.get(docId)?.verified, false);
    assert.ok(otherProfile.get(docId), 'the denied delete must not remove the entry');
  } finally {
    fs.rmSync(harness.root, { recursive: true, force: true });
    fs.rmSync(harness.registryDir, { recursive: true, force: true });
  }
});

test('user profile visibility switches between private, shared and specific conversations', async () => {
  const harness = setup();
  try {
    const scopes = new MemoryScopes(harness.root);
    const keyA = scopes.ensureSession('user-visibility-a', { public: false });
    const keyB = scopes.ensureSession('user-visibility-b', { public: false });
    scopes.ensureSession('user-visibility-c', { public: false });
    const profileA = new UserProfile(scopes.sessionStore(keyA).root, { scope: 'session' });
    const { added } = profileA.remember([
      { text: '只给 B 看的用户偏好', category: 'style' },
    ], { source: 'user', visibility: 'viewers', viewers: ['user-visibility-b'] });
    const id = added[0].id;
    const getProfile = (session = '') => call(harness.routes, `${PREFIX}/user-profile`, {
      method: 'GET',
      query: `?root=${encodeURIComponent(harness.root)}${session === '' ? '' : `&session=${encodeURIComponent(session)}`}`,
      session,
    });
    const setVisibility = (body, session = 'user-visibility-a') => call(harness.routes, `${PREFIX}/user-profile`, {
      method: 'POST',
      session,
      body: { root: harness.root, session, scope: 'session', action: 'visibility', doc_id: id, ...body },
    });

    const readB = await getProfile('user-visibility-b');
    assert.equal(readB.statusCode, 200, readB.body);
    let row = json(readB).entries.find((item) => item.id === id);
    assert.equal(row?.scope, 'viewers');
    assert.equal(row?.foreign, true);
    assert.equal(row?.readOnly, true);
    assert.match(row?.text ?? '', /只给 B 看/);
    const readC = await getProfile('user-visibility-c');
    assert.equal(json(readC).entries.some((item) => item.id === id), false);

    // Moving to shared makes it readable in every conversation.
    const shared = await setVisibility({ visibility: 'shared', viewers: [] });
    assert.equal(shared.statusCode, 200, shared.body);
    assert.equal(json(shared).scope, 'shared');
    const readShared = await getProfile();
    row = json(readShared).entries.find((item) => item.id === id);
    assert.equal(row?.scope, 'shared');
    assert.equal(row?.storageScope, 'shared');
    const readCShared = await getProfile('user-visibility-c');
    assert.equal(json(readCShared).entries.some((item) => item.id === id), true);

    // Shared -> only this conversation: B can no longer read it.
    const privateAgain = await setVisibility({ visibility: 'session', viewers: [] });
    assert.equal(privateAgain.statusCode, 200, privateAgain.body);
    assert.equal(json(privateAgain).scope, 'session');
    assert.equal(json(await getProfile('user-visibility-b')).entries.some((item) => item.id === id), false);
    const readA = await getProfile('user-visibility-a');
    row = json(readA).entries.find((item) => item.id === id);
    assert.equal(row?.scope, 'session');
    assert.equal(row?.foreign, false);

    // Private -> viewers by conversation key; B sees it again.
    const viewersAgain = await setVisibility({ visibility: 'viewers', viewers: [keyB] });
    assert.equal(viewersAgain.statusCode, 200, viewersAgain.body);
    assert.deepEqual(json(viewersAgain).viewers, [keyB]);
    assert.equal(json(await getProfile('user-visibility-b')).entries.some((item) => item.id === id), true);

    // A read grant is not a write grant: B cannot change A's entry.
    const denied = await call(harness.routes, `${PREFIX}/user-profile`, {
      method: 'POST',
      session: 'user-visibility-b',
      body: {
        root: harness.root,
        session: 'user-visibility-a',
        scope: 'session',
        action: 'visibility',
        doc_id: id,
        visibility: 'shared',
      },
    });
    assert.equal(denied.statusCode, 400, denied.body);
    assert.equal(new UserProfile(scopes.sessionStore(keyA).root, { scope: 'session' }).get(id)?.visibility, 'viewers');
    const missingViewer = await setVisibility({ visibility: 'viewers', viewers: [] });
    assert.equal(missingViewer.statusCode, 400, missingViewer.body);
  } finally {
    fs.rmSync(harness.root, { recursive: true, force: true });
    fs.rmSync(harness.registryDir, { recursive: true, force: true });
  }
});

test('user profile display defaults to the selected conversation and can show all conversations', async () => {
  const harness = setup();
  try {
    const scopes = new MemoryScopes(harness.root);
    const keyA = scopes.ensureSession('user-display-a', { public: false });
    scopes.ensureSession('user-display-b', { public: false });
    const keyC = scopes.ensureSession('user-display-c', { public: false });
    const profileA = new UserProfile(scopes.sessionStore(keyA).root, { scope: 'session' });
    const profileC = new UserProfile(scopes.sessionStore(keyC).root, { scope: 'session' });
    profileA.remember([{ text: 'A 的私密偏好', category: 'style' }], { source: 'user' });
    profileA.remember([{ text: 'A 只共享给 B', category: 'style' }], {
      source: 'user', visibility: 'viewers', viewers: ['user-display-b'],
    });
    profileC.remember([{ text: 'C 的私密偏好', category: 'style' }], { source: 'user' });
    new UserProfile(harness.root, { scope: 'shared' }).remember([
      { text: '全部对话共享偏好', category: 'style' },
    ], { source: 'user' });
    const get = (session, all = false) => call(harness.routes, `${PREFIX}/user-profile`, {
      method: 'GET',
      query: `?root=${encodeURIComponent(harness.root)}&session=${encodeURIComponent(session)}${all ? '&scope=all' : ''}`,
      session,
    });

    const visibleB = json(await get('user-display-b'));
    let texts = visibleB.entries.map((row) => row.text);
    assert.ok(texts.includes('A 只共享给 B'));
    assert.ok(texts.includes('全部对话共享偏好'));
    assert.equal(texts.includes('A 的私密偏好'), false);
    assert.equal(texts.includes('C 的私密偏好'), false);
    assert.equal(visibleB.displayScope, 'visible');
    assert.equal(visibleB.entries.find((row) => row.text === 'A 只共享给 B')?.readOnly, true);

    const visibleC = json(await get('user-display-c'));
    texts = visibleC.entries.map((row) => row.text);
    assert.ok(texts.includes('C 的私密偏好'));
    assert.ok(texts.includes('全部对话共享偏好'));
    assert.equal(texts.includes('A 只共享给 B'), false);

    const allB = json(await get('user-display-b', true));
    texts = allB.entries.map((row) => row.text);
    assert.ok(texts.includes('A 的私密偏好'));
    assert.ok(texts.includes('A 只共享给 B'));
    assert.ok(texts.includes('C 的私密偏好'));
    assert.ok(texts.includes('全部对话共享偏好'));
    assert.equal(allB.displayScope, 'all');
    const otherPrivate = allB.entries.find((row) => row.text === 'A 的私密偏好');
    assert.equal(otherPrivate?.foreign, true);
    assert.equal(otherPrivate?.readOnly, true);
    assert.equal(otherPrivate?.scope, 'session');
    assert.equal(allB.counts.effective, 4);
  } finally {
    fs.rmSync(harness.root, { recursive: true, force: true });
    fs.rmSync(harness.registryDir, { recursive: true, force: true });
  }
});

test('context prune deletion requires capabilityForget', async () => {
  const { root, deps, store } = setup();
  try {
    const before = store.listContexts().length;
    const disabled = captureRoutes({
      ...deps,
      config: normalizeConfig({ root, capabilityForget: false }),
    });
    const denied = await call(disabled, '/ai-for-memory/api/context/action', {
      body: { root, action: 'prune', confirm: true },
    });
    assert.equal(denied.statusCode, 403, denied.body);
    assert.match(json(denied).error, /capabilityForget/);
    assert.equal(store.listContexts().length, before, 'the denied prune must not delete the archive');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('panel search scope=all includes shared by default and supports explicit exclusion', async () => {
  const { root, routes } = setup();
  try {
    const scopes = new MemoryScopes(root);
    const session = scopes.sessionStoreFor('session-panel', { public: true });
    session.store.remember({
      doc_id: 'k_panel_session',
      text: '面板会话自己的事实',
      category: 'project_facts',
      provenance: 'user',
      verified: true,
    });
    let res = await call(routes, '/ai-for-memory/api/search/hits', {
      body: { root, session: 'session-panel', scope: 'all', query: '面板', mode: 'bm25' },
    });
    assert.equal(res.statusCode, 200, res.body);
    let hits = json(res).hits;
    assert.ok(hits.some((hit) => hit.doc_id === 'k_panel_session'));
    assert.ok(hits.some((hit) => hit.session_scope === 'shared'),
      'shared project rules must be included in the default all scope');

    res = await call(routes, '/ai-for-memory/api/search/hits', {
      body: { root, session: 'session-panel', scope: 'all', include_shared: false, query: '面板', mode: 'bm25' },
    });
    hits = json(res).hits;
    assert.equal(hits.some((hit) => hit.session_scope === 'shared'), false,
      'explicit include_shared=false must exclude shared');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('knowledge relation routes create, discover, verify and expand the association graph', async () => {
  const { root, registryDir, routes, store } = setup();
  try {
    store.remember({ doc_id: 'k_mech', text: '机械传动选型', category: 'project_facts', tags: ['机械'] });
    store.remember({ doc_id: 'k_drive', text: '驱动负载匹配', category: 'project_facts', tags: ['机械', '驱动'] });

    const concept = await call(routes, `${PREFIX}/knowledge/concepts`, {
      body: { root, scope: 'shared', name: '机械', aliases: ['机构'] },
    });
    assert.equal(concept.statusCode, 200, concept.body);
    assert.equal(json(concept).concept.name, '机械');
    const conceptId = json(concept).concept.id;

    const relation = await call(routes, `${PREFIX}/knowledge/relations`, {
      body: {
        root, scope: 'shared', from: 'doc:k_mech', to: 'concept:机械', relation: 'part_of',
        weight: 0.8, evidence: ['选型属于机械'],
      },
    });
    assert.equal(relation.statusCode, 200, relation.body);
    const relationId = json(relation).relation.relation_id;
    await call(routes, `${PREFIX}/knowledge/relations`, {
      body: { root, scope: 'shared', from: 'doc:k_drive', to: 'concept:机械', relation: 'part_of', weight: 0.8 },
    });

    const related = await call(routes, `${PREFIX}/knowledge/related`, {
      body: { root, scope: 'shared', doc_id: 'k_mech', depth: 2, limit: 10, include_auto: false },
    });
    assert.equal(related.statusCode, 200, related.body);
    assert.ok(json(related).hits.some((row) => row.doc_id === 'k_drive'));

    const discovered = await call(routes, `${PREFIX}/knowledge/relations/discover`, {
      body: { root, scope: 'shared', limit: 20 },
    });
    assert.equal(discovered.statusCode, 200, discovered.body);
    assert.ok(Array.isArray(json(discovered).candidates));

    const verified = await call(routes, `${PREFIX}/knowledge/relations/verify`, {
      body: { root, scope: 'shared', relation_id: relationId, verified: true },
    });
    assert.equal(verified.statusCode, 200, verified.body);
    assert.equal(json(verified).relation.verified, true);

    const state = await call(routes, `${PREFIX}/state`, {
      method: 'GET',
      query: '?scope=shared',
    });
    assert.equal(state.statusCode, 200, state.body);
    assert.ok(json(state).knowledgeConcepts.some((row) => row.name === '机械'));
    assert.ok(json(state).knowledgeRelations.some((row) => row.relation_id === relationId));

    const forgotten = await call(routes, `${PREFIX}/knowledge/relations/forget`, {
      body: { root, scope: 'shared', relation_id: relationId },
    });
    assert.equal(forgotten.statusCode, 200, forgotten.body);
    assert.equal(store.graphSnapshot().relations.some((row) => row.relation_id === relationId), false);
    const deletedConcept = await call(routes, `${PREFIX}/knowledge/concepts/delete`, {
      body: { root, scope: 'shared', name: '机械' },
    });
    assert.equal(deletedConcept.statusCode, 200, deletedConcept.body);
    assert.equal(store.graphSnapshot().concepts.some((row) => row.name === '机械'), false);
    assert.equal(store.graphSnapshot().relations.some((row) => row.from === `concept:${conceptId}` || row.to === `concept:${conceptId}`), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(registryDir, { recursive: true, force: true });
  }
});

test('overall-disabled features reject direct panel write routes', async () => {
  const { root, routes, deps, store } = setup();
  try {
    deps.config.disabledFeatures = ['aim_related', 'aim_user', 'aim_memory_admin'];
    const relation = await call(routes, `${PREFIX}/knowledge/relations`, {
      body: { root, scope: 'shared', from: 'doc:k_fact', to: 'doc:k_claim', relation: 'related_to' },
    });
    assert.equal(relation.statusCode, 403, relation.body);
    assert.match(json(relation).error, /整体关闭/);
    assert.equal(store.graphData().relations.length, 0);
    const user = await call(routes, `${PREFIX}/user-profile`, {
      body: { root, scope: 'shared', action: 'verify', doc_id: 'u_missing' },
    });
    assert.equal(user.statusCode, 403, user.body);
    const imported = await call(routes, `${PREFIX}/memory/import`, {
      body: { root, scope: 'session', path: 'unused.json' },
    });
    assert.equal(imported.statusCode, 403, imported.body);
    assert.match(json(imported).error, /整体关闭/);
    const state = await call(routes, `${PREFIX}/state`, { method: 'GET' });
    assert.equal(state.statusCode, 200, state.body);
    assert.deepEqual(json(state).disabledFeatures, ['aim_related', 'aim_user', 'aim_memory_admin']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('feature metadata gates each direct panel route group', async () => {
  const { root, routes, deps } = setup();
  try {
    deps.config.disabledFeatures = ['aim_skill', 'aim_api', 'aim_memory', 'aim_repair'];
    const blocked = [
      [`${PREFIX}/skills`, { method: 'GET' }],
      [`${PREFIX}/model-selection`, { method: 'POST', body: {} }],
      [`${PREFIX}/session-logs/repair`, { method: 'POST', body: {} }],
      [`${PREFIX}/knowledge/verify`, { method: 'POST', body: {} }],
    ];
    for (const [routePath, options] of blocked) {
      const response = await call(routes, routePath, options);
      assert.equal(response.statusCode, 403, `${routePath}: ${response.body}`);
      assert.match(json(response).error, /整体关闭/);
    }
    const modelRead = await call(routes, `${PREFIX}/model-selection`, { method: 'GET' });
    assert.notEqual(modelRead.statusCode, 403, modelRead.body);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('knowledge verify routes await the async lock twins', async () => {
  const { root, routes } = setup();
  const proto = MemoryStore.prototype;
  const original = {
    verify: proto.verifyKnowledge,
    verifyAsync: proto.verifyKnowledgeAsync,
    unverify: proto.unverifyKnowledge,
    unverifyAsync: proto.unverifyKnowledgeAsync,
  };
  let syncCalls = 0;
  let asyncCalls = 0;
  proto.verifyKnowledge = function (...args) {
    syncCalls += 1;
    return original.verify.apply(this, args);
  };
  proto.verifyKnowledgeAsync = async function (...args) {
    asyncCalls += 1;
    return original.verifyAsync.apply(this, args);
  };
  proto.unverifyKnowledge = function (...args) {
    syncCalls += 1;
    return original.unverify.apply(this, args);
  };
  proto.unverifyKnowledgeAsync = async function (...args) {
    asyncCalls += 1;
    return original.unverifyAsync.apply(this, args);
  };
  try {
    let res = await call(routes, '/ai-for-memory/api/knowledge/verify', {
      body: { root, scope: 'shared', doc_id: 'k_claim' },
    });
    assert.equal(res.statusCode, 200, res.body);
    res = await call(routes, '/ai-for-memory/api/knowledge/verify/batch', {
      body: { root, scope: 'shared', doc_ids: ['k_fact', 'missing'] },
    });
    assert.equal(res.statusCode, 200, res.body);
    res = await call(routes, '/ai-for-memory/api/knowledge/unverify', {
      body: { root, scope: 'shared', doc_id: 'k_claim' },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(syncCalls, 0, 'no verify route may take the synchronous file lock');
    assert.ok(asyncCalls >= 4, 'single, batch and unverify all use the async twins');
  } finally {
    proto.verifyKnowledge = original.verify;
    proto.verifyKnowledgeAsync = original.verifyAsync;
    proto.unverifyKnowledge = original.unverify;
    proto.unverifyKnowledgeAsync = original.unverifyAsync;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('disabling aim_search or aim_memory_admin closes direct panel routes', async () => {
  const context = setup();
  try {
    context.deps.config.disabledFeatures = ['aim_search', 'aim_memory_admin'];
    const hits = await call(context.routes, `${PREFIX}/search/hits`, {
      body: { root: context.root, scope: 'shared', query: '面板路由测试事实' },
    });
    assert.equal(hits.statusCode, 403);
    assert.match(json(hits).error, /aim_search/);
    const rag = await call(context.routes, `${PREFIX}/rag/index`, {
      body: { root: context.root, scope: 'shared' },
    });
    assert.equal(rag.statusCode, 403);
    assert.match(json(rag).error, /aim_memory_admin/);
  } finally {
    fs.rmSync(context.root, { recursive: true, force: true });
    fs.rmSync(context.registryDir, { recursive: true, force: true });
  }
});

test('diagnostics usage lists only visible conversations', async () => {
  const context = setup();
  try {
    const scopes = new MemoryScopes(context.root);
    scopes.sessionStoreFor('session-viewer', { label: 'Viewer' }).store
      .remember({ doc_id: 'k_viewer_usage', text: 'viewer usage doc', category: 'project_facts' });
    scopes.sessionStoreFor('session-secret', { label: 'Secret', public: false }).store
      .remember({ doc_id: 'k_secret_usage', text: 'secret usage doc', category: 'project_facts' });
    const res = await call(context.routes, `${PREFIX}/diagnostics`, {
      method: 'GET',
      query: `?root=${encodeURIComponent(context.root)}`,
      session: 'session-viewer',
    });
    assert.equal(res.statusCode, 200, res.body);
    const ids = json(res).usage.map((row) => row.doc_id);
    assert.ok(ids.includes('k_viewer_usage'));
    assert.ok(!ids.includes('k_secret_usage'));
  } finally {
    fs.rmSync(context.root, { recursive: true, force: true });
    fs.rmSync(context.registryDir, { recursive: true, force: true });
  }
});

test('state marks read-only shared conversations and aggregates all visible conversations past the picker cap', async () => {
  const context = setup();
  try {
    const scopes = new MemoryScopes(context.root);
    scopes.sessionStoreFor('session-owner', { label: 'Owner' }).store
      .remember({ doc_id: 'k_owner', text: 'owner private fact', category: 'project_facts' });
    scopes.sessionStoreFor('session-public', { label: 'Public', public: true }).store
      .remember({ doc_id: 'k_public', text: 'public fact', category: 'project_facts' });
    const readOnly = await call(context.routes, `${PREFIX}/state`, {
      method: 'GET',
      query: `?root=${encodeURIComponent(context.root)}&scope=session&session=session-public`,
      session: 'session-owner',
    });
    assert.equal(readOnly.statusCode, 200, readOnly.body);
    assert.equal(json(readOnly).selectedSession.owned, false);
    const own = await call(context.routes, `${PREFIX}/state`, {
      method: 'GET',
      query: `?root=${encodeURIComponent(context.root)}&scope=session&session=session-owner`,
      session: 'session-owner',
    });
    assert.equal(own.statusCode, 200, own.body);
    assert.equal(json(own).selectedSession.owned, true);

    for (let index = 0; index < 41; index += 1) {
      scopes.sessionStoreFor(`session-all-${index}`, { label: `All ${index}`, public: true }).store
        .remember({ doc_id: `k_all_${index}`, text: `fact ${index}`, category: 'project_facts' });
    }
    const all = await call(context.routes, `${PREFIX}/state`, {
      method: 'GET',
      query: `?root=${encodeURIComponent(context.root)}&scope=all`,
      session: 'session-owner',
    });
    assert.equal(all.statusCode, 200, all.body);
    const payload = json(all);
    assert.ok(payload.sessionsTotal >= 43);
    assert.ok(payload.sessions.length <= 41, 'the picker stays bounded');
    // 41 session facts + k_public + k_owner + the two setup fixtures.
    assert.ok(payload.counts.knowledge >= 45, `all-scope aggregate was truncated: ${payload.counts.knowledge}`);
  } finally {
    fs.rmSync(context.root, { recursive: true, force: true });
    fs.rmSync(context.registryDir, { recursive: true, force: true });
  }
});

test('state groups sessions through the live workspaceRegistry service', async () => {
  const context = setup();
  try {
    const liveWorkspace = path.join(context.root, 'live-workspace');
    const scopes = new MemoryScopes(context.root);
    scopes.sessionStoreFor('session-registry-ws', { label: 'Registry', public: true }).store
      .remember({ doc_id: 'k_registry_ws', text: 'registry workspace fact', category: 'project_facts' });
    context.deps.getService = (name) => (name === 'workspaceRegistry'
      ? {
        environments: { mainDirectory: (id) => (id === 'env-1' ? liveWorkspace : '') },
        list: () => [{
          id: 'ws-1',
          title: 'Live Workspace',
          defaultEnvironmentId: 'env-1',
          sessionIds: ['session-registry-ws'],
        }],
      }
      : undefined);
    const res = await call(context.routes, `${PREFIX}/state`, {
      method: 'GET',
      query: `?root=${encodeURIComponent(context.root)}&scope=all`,
      session: 'session-viewer',
    });
    assert.equal(res.statusCode, 200, res.body);
    const row = json(res).sessions.find((item) => item.sessionId === 'session-registry-ws');
    assert.ok(row);
    assert.equal(row.workspace, liveWorkspace);
  } finally {
    fs.rmSync(context.root, { recursive: true, force: true });
    fs.rmSync(context.registryDir, { recursive: true, force: true });
  }
});
