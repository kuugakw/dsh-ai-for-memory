/**
 * Additional API route coverage for the panel handlers.
 *
 * These tests focus on validation and error branches that the main route
 * smoke suite does not walk: unsupported methods, malformed fields, missing
 * records and explicit capability refusals. Every test builds its own
 * temporary memory roots and removes them afterwards.
 */
import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { installApi } from '../lib/api.js';
import { PREFIX } from '../lib/api-core.js';
import { MemoryStore } from '../lib/store.js';
import { MemoryScopes } from '../lib/scopes.js';
import { normalizeConfig } from '../lib/config.js';
import { UserProfile } from '../lib/user-profile.js';
import { rememberRoot } from '../lib/registry.js';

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
      this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      if (this.statusCode === null) this.statusCode = 200;
      this.headersSent = true;
    },
  };
}

function call(routes, route, { method = 'POST', body = {}, raw, query = '', headers = {}, session = '' } = {}) {
  const requestHeaders = {
    host: HOST,
    'sec-fetch-site': 'same-origin',
    'content-type': 'application/json',
    ...(session === '' ? {} : { 'x-ai-for-memory-session': session }),
    ...headers,
  };
  const payload = raw === undefined ? JSON.stringify(body) : raw;
  const req = {
    method,
    url: route + query,
    headers: requestHeaders,
    socket: { remoteAddress: '127.0.0.1', localPort: PORT },
    async *[Symbol.asyncIterator]() {
      if (method !== 'GET') yield Buffer.from(payload, 'utf8');
    },
  };
  const res = response();
  const handler = routes.get(route);
  assert.ok(handler, `route ${route} is registered`);
  return handler(req, res).then(() => res);
}

function json(res) { return JSON.parse(res.body); }

function missingRoot(label) {
  return path.join(os.tmpdir(), `aim-api-extra-missing-${label}-${process.pid}-${Date.now()}`);
}

function setup(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-api-extra-'));
  const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-api-extra-reg-'));
  const store = new MemoryStore(root).init();
  store.remember({
    doc_id: 'k_fact',
    text: '面板路由额外覆盖测试事实',
    category: 'project_facts',
    source: 'user-confirmed',
    provenance: 'user',
    verified: true,
  });
  store.remember({
    doc_id: 'k_claim',
    text: '面板路由额外覆盖测试模型自述',
    category: 'project_facts',
    source: 'mcp',
    provenance: 'model',
    verified: false,
  });
  const deps = {
    config: normalizeConfig({
      root,
      capabilityExport: true,
      capabilityForget: true,
      capabilityRepair: true,
    }),
    registryDir,
    runtime: {},
    entry: { id: 'coverage-api-extra-entry' },
    editor: null,
    runMcpTool: async (name) => `tool:${name}`,
    ...overrides,
  };
  return { root, registryDir, store, deps, routes: captureRoutes(deps) };
}

function cleanup(context, extraDirs = []) {
  for (const dir of [context.root, context.registryDir, ...extraDirs]) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test('unsupported HTTP methods answer 405 with the allowed method', async () => {
  const context = setup();
  try {
    const postOnly = [
      'search', 'ask', 'memory/action', 'context/action', 'context/restore',
      'snapshot/restore', 'knowledge/forget', 'knowledge/pending/resolve',
      'retention/cleanup', 'session-logs/repair', 'conversations/bulk', 'session',
      'reveal', 'snapshot/compare', 'memory/import', 'knowledge/verify',
      'knowledge/edit', 'knowledge/verify/batch', 'knowledge/unverify',
      'knowledge/relations', 'knowledge/relations/verify', 'knowledge/relations/forget',
      'knowledge/relations/discover', 'knowledge/related', 'knowledge/concepts',
      'knowledge/concepts/delete', 'config', 'rag/index', 'network', 'network/action',
      'local-engine/start', 'local-engine/stop', 'mcp/rotate', 'skills/toggle',
      'skills/read', 'skills/import', 'skills/remove', 'skills/roots',
    ];
    for (const route of postOnly) {
      const res = await call(context.routes, `${PREFIX}/${route}`, { method: 'GET' });
      assert.equal(res.statusCode, 405, `GET ${route}: ${res.body}`);
      assert.equal(res.headers.allow, 'POST', `GET ${route} allow header`);
    }

    const getOnly = [
      'state', 'security/check', 'diagnostics', 'session-logs', 'knowledge/export',
      'memory/export', 'record/download', 'skills', 'model-selection',
      'network/status', 'local-engine', 'external',
    ];
    for (const route of getOnly) {
      const res = await call(context.routes, `${PREFIX}/${route}`, { method: 'POST' });
      assert.equal(res.statusCode, 405, `POST ${route}: ${res.body}`);
      assert.equal(res.headers.allow, 'GET', `POST ${route} allow header`);
    }

    for (const route of ['hit-rate', 'user-profile', 'cloud-providers']) {
      const res = await call(context.routes, `${PREFIX}/${route}`, { method: 'PUT' });
      assert.equal(res.statusCode, 405, `PUT ${route}: ${res.body}`);
      assert.equal(res.headers.allow, 'GET, POST', `PUT ${route} allow header`);
    }
  } finally {
    cleanup(context);
  }
});

test('session route validates every field and persists labels, viewers and public state', async () => {
  const context = setup();
  try {
    const { root, routes, deps } = context;
    const scopes = new MemoryScopes(root);
    const key = scopes.ensureSession('session-extra', { public: false });
    assert.ok(key);
    const liveSession = { id: 'live-session-extra' };
    let renameCalls = 0;
    let renamedSession = null;
    let renamedLabel = '';
    let failRename = false;
    deps.getService = (name) => {
      if (name === 'agents') {
        return { get: (id) => (id === 'session-extra' ? { session: liveSession } : undefined) };
      }
      if (name === 'sessionTitle') {
        return {
          rename(session, label) {
            renameCalls += 1;
            renamedSession = session;
            renamedLabel = label;
            if (failRename) throw new Error('sidebar unavailable');
          },
        };
      }
      return undefined;
    };
    const setSession = (body, session = 'session-extra') => call(routes, `${PREFIX}/session`, { body, session });

    let res = await call(routes, `${PREFIX}/session`, {
      body: { root: missingRoot('session-root'), session: 'session-extra', label: 'x' },
      session: 'session-extra',
    });
    assert.equal(res.statusCode, 404, res.body);
    res = await setSession({ root, session: 'no-such-session-extra', label: 'x' });
    assert.equal(res.statusCode, 404, res.body);
    res = await setSession({ root, session: 'session-extra' });
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(json(res).ok, false);

    for (const body of [
      { root, session: 'session-extra', label: 123 },
      { root, session: 'session-extra', label: 'x'.repeat(81) },
      { root, session: 'session-extra', public: 'yes' },
      { root, session: 'session-extra', viewers: 'not-an-array' },
      { root, session: 'session-extra', viewers: Array.from({ length: 51 }, (_, index) => `viewer-${index}`) },
      { root, session: 'session-extra', viewers: [1] },
      { root, session: 'session-extra', viewers: ['x'.repeat(101)] },
    ]) {
      res = await setSession(body);
      assert.equal(res.statusCode, 400, JSON.stringify(body));
      assert.equal(json(res).ok, false);
    }

    res = await setSession({
      root, session: 'session-extra', label: 'Extra Label', public: false, viewers: ['viewer-extra'],
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).saved.label, 'Extra Label');
    assert.deepEqual(json(res).saved.viewers, ['viewer-extra']);
    assert.equal(scopes.readMeta(key).label, 'Extra Label');
    assert.equal(renameCalls, 1);
    assert.equal(renamedSession, liveSession);
    assert.equal(renamedLabel, 'Extra Label');

    res = await setSession({ root, session: 'session-extra', public: true });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).saved.public, true);
    assert.deepEqual(json(res).saved.viewers, []);
    assert.equal(scopes.readMeta(key).public, true);
    assert.deepEqual(scopes.readMeta(key).viewers, []);

    // Clearing a label keeps the memory-side name empty and must not ask the
    // sidebar to display an empty title. A private row can carry viewers again.
    res = await setSession({
      root, session: 'session-extra', label: '', public: false, viewers: ['viewer-extra'],
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).saved.label, '');
    assert.deepEqual(json(res).saved.viewers, ['viewer-extra']);
    assert.equal(scopes.readMeta(key).public, false);
    assert.equal(renameCalls, 1);

    failRename = true;
    res = await setSession({ root, session: 'session-extra', label: 'Saved Despite Sidebar' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).saved.label, 'Saved Despite Sidebar');
    assert.equal(scopes.readMeta(key).label, 'Saved Despite Sidebar');
    assert.equal(renameCalls, 2);
  } finally {
    cleanup(context);
  }
});

test('conversation bulk open and close flip visibility and close clears viewers', async () => {
  const context = setup();
  try {
    const { root, routes } = context;
    const scopes = new MemoryScopes(root);
    const key = scopes.ensureSession('bulk-extra', { public: false });
    assert.ok(key);
    const bulk = (body) => call(routes, `${PREFIX}/conversations/bulk`, { body, session: 'bulk-extra' });

    let res = await bulk({ root, action: 'bogus', keys: [key] });
    assert.equal(res.statusCode, 400, res.body);
    res = await bulk({ root, action: 'open', keys: 'not-an-array' });
    assert.equal(res.statusCode, 400, res.body);
    res = await bulk({ root, action: 'open', keys: ['not-a-key', null, 42] });
    assert.equal(res.statusCode, 400, res.body);

    res = await bulk({ root, action: 'open', keys: [key, key, 'not-a-key'] });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).changed, 1);
    assert.equal(scopes.readMeta(key).public, true);

    await scopes.setViewers(key, ['viewer-extra']);
    res = await bulk({ root, action: 'close', keys: [key] });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).action, 'close');
    assert.equal(scopes.readMeta(key).public, false);
    assert.deepEqual(scopes.readMeta(key).viewers, []);
    assert.ok(Array.isArray(json(res).conversations));
  } finally {
    cleanup(context);
  }
});

test('knowledge pending candidates can be rejected or accepted with and without corrected text', async () => {
  const context = setup();
  try {
    const { root, routes, store } = context;
    const rejectMe = store.queueKnowledgeCandidate({
      text: 'Candidate fact rejected by the panel',
      category: 'project_facts',
      source: 'staging',
      source_ref: 'staging:reject-extra',
    });
    assert.ok(rejectMe);
    const resolve = (body) => call(routes, `${PREFIX}/knowledge/pending/resolve`, {
      body: { root, scope: 'shared', ...body },
    });

    let res = await resolve({ action: 'reject', pending_id: 'missing-pending-extra' });
    assert.equal(res.statusCode, 404, res.body);
    assert.equal(json(res).ok, false);

    res = await resolve({ action: 'reject', pending_id: rejectMe.pending_id });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).removed, 1);
    assert.equal(store.pendingPromotions().some((row) => row.pending_id === rejectMe.pending_id), false);

    const corrected = store.queueKnowledgeCandidate({
      text: 'Candidate fact corrected by the user',
      category: 'project_facts',
      source: 'staging',
      source_ref: 'staging:accept-text-extra',
    });
    res = await resolve({
      action: 'accept',
      pending_id: corrected.pending_id,
      text: 'User-approved corrected candidate text',
    });
    assert.equal(res.statusCode, 200, res.body);
    const correctedDoc = store.documents().find((doc) => doc.doc_id === json(res).doc_id);
    assert.ok(correctedDoc, 'accepting a candidate creates a knowledge document');
    assert.equal(correctedDoc.text, 'User-approved corrected candidate text');
    assert.equal(correctedDoc.verified, true);
    assert.equal(store.pendingPromotions().some((row) => row.pending_id === corrected.pending_id), false);

    const plain = store.queueKnowledgeCandidate({
      text: 'Candidate fact accepted without a text override',
      category: 'project_facts',
      source: 'staging',
      source_ref: 'staging:accept-plain-extra',
    });
    res = await resolve({ action: 'accept', pending_id: plain.pending_id });
    assert.equal(res.statusCode, 200, res.body);
    const plainDoc = store.documents().find((doc) => doc.doc_id === json(res).doc_id);
    assert.ok(plainDoc);
    assert.equal(plainDoc.text, 'Candidate fact accepted without a text override');
    assert.equal(store.pendingPromotions().some((row) => row.pending_id === plain.pending_id), false);
  } finally {
    cleanup(context);
  }
});

test('knowledge pending updates can be rejected or confirmed through the panel', async () => {
  const context = setup();
  try {
    const { root, routes, store } = context;
    const original = store.remember({
      doc_id: 'k_pending_extra',
      text: 'Original fact for a pending update',
      category: 'project_facts',
      source: 'user',
      provenance: 'user',
      verified: true,
    }, { confirm: true });
    assert.ok(original);
    const resolve = (body) => call(routes, `${PREFIX}/knowledge/pending/resolve`, {
      body: { root, scope: 'shared', ...body },
    });
    const docText = () => store.documents().find((doc) => doc.doc_id === 'k_pending_extra')?.text;

    const rejected = store.recordPendingPromotion({
      update_of: 'k_pending_extra',
      text: 'Rejected updated fact for the panel',
      category: 'project_facts',
      source: 'staging',
    });
    assert.ok(rejected);
    let res = await resolve({ action: 'reject', pending_id: rejected.pending_id });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).removed, 1);
    assert.equal(docText(), 'Original fact for a pending update');
    assert.equal(store.pendingPromotions().some((row) => row.pending_id === rejected.pending_id), false);

    const accepted = store.recordPendingPromotion({
      update_of: 'k_pending_extra',
      text: 'Accepted updated fact for the panel',
      category: 'project_facts',
      source: 'staging',
    });
    res = await resolve({ action: 'accept', pending_id: accepted.pending_id });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).doc_id, 'k_pending_extra');
    assert.equal(docText(), 'Accepted updated fact for the panel');
    assert.equal(store.documents().find((doc) => doc.doc_id === 'k_pending_extra').verified, true);
    assert.equal(store.pendingPromotions().some((row) => row.pending_id === accepted.pending_id), false);
  } finally {
    cleanup(context);
  }
});

test('retention cleanup accepts all conversations, an owned conversation, and refuses unknown ones', async () => {
  const context = setup();
  try {
    const { root, routes, deps } = context;
    const scopes = new MemoryScopes(root);
    const key = scopes.ensureSession('retention-extra', { public: false });
    assert.ok(key);
    deps.runtime = deps.runtime ?? {};

    let res = await call(routes, `${PREFIX}/retention/cleanup`, { body: { root, all: true } });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).ok, true);
    assert.equal(typeof json(res).removed.staging, 'number');
    assert.ok(json(res).storage.totalBytes >= 0);

    res = await call(routes, `${PREFIX}/retention/cleanup`, { body: { root } });
    assert.equal(res.statusCode, 200, res.body);

    res = await call(routes, `${PREFIX}/retention/cleanup`, {
      body: { root, session: 'missing-retention-extra' },
    });
    assert.equal(res.statusCode, 403, res.body);
    assert.equal(json(res).ok, false);

    res = await call(routes, `${PREFIX}/retention/cleanup`, {
      body: { root, session: 'retention-extra' },
      session: 'retention-extra',
    });
    assert.equal(res.statusCode, 200, res.body);
  } finally {
    cleanup(context);
  }
});

test('structured search hits cover all-conversation, explicit session and fallback defaults', async () => {
  const context = setup();
  try {
    const { root, routes } = context;
    const scopes = new MemoryScopes(root);
    const key = scopes.ensureSession('hits-extra', { public: true });
    assert.ok(key);
    scopes.sessionStore(key).remember({
      doc_id: 'k_session_hit',
      text: 'Unique hit-route session knowledge token xylophone',
      category: 'project_facts',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
    });
    const hits = (body) => call(routes, `${PREFIX}/search/hits`, { body: { root, ...body } });

    let res = await hits({
      query: 'Unique hit-route session knowledge token xylophone',
      scope: 'all',
      include_shared: false,
      top_k: 1,
      mode: 'not-a-real-mode',
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).scope, 'all');
    assert.equal(json(res).hits.length, 1);
    assert.equal(json(res).hits[0].doc_id, 'k_session_hit');
    assert.equal(json(res).hits[0].session_key, key);
    assert.equal(json(res).hits[0].session_scope, 'session');

    res = await hits({ query: '面板路由额外覆盖测试事实', scope: 'all', top_k: 50 });
    assert.equal(res.statusCode, 200, res.body);
    assert.ok(json(res).hits.some((hit) => hit.session_scope === 'shared' && hit.doc_id === 'k_fact'));

    res = await hits({ query: 'x', scope: 'session', session: 'missing-hit-session' });
    assert.equal(res.statusCode, 404, res.body);
    assert.equal(json(res).ok, false);

    // Strictly positive integers clamp the requested size; zero and an absent
    // mode fall back to the configured defaults instead of producing no rows.
    res = await hits({
      query: 'Unique hit-route session knowledge token xylophone',
      scope: 'session',
      session: 'hits-extra',
      top_k: 0,
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).hits[0].doc_id, 'k_session_hit');
  } finally {
    cleanup(context);
  }
});

test('panel tool routes report missing tool execution and unsupported actions as structured 400s', async () => {
  const context = setup({ runMcpTool: undefined });
  try {
    const { root, routes } = context;
    for (const [route, body] of [
      ['search', { root, query: 'x' }],
      ['ask', { root, question: 'x' }],
      ['memory/action', { root, action: 'stage', content: 'x' }],
      ['context/action', { root, action: 'save' }],
      ['context/restore', { root, context_id: 'context_extra' }],
      ['snapshot/restore', { root, snapshot_id: 'snapshot_extra' }],
    ]) {
      const res = await call(routes, `${PREFIX}/${route}`, { body });
      assert.equal(res.statusCode, 400, `${route}: ${res.body}`);
      assert.equal(json(res).ok, false);
      assert.equal(typeof json(res).error, 'string');
    }
    let res = await call(routes, `${PREFIX}/memory/action`, { body: { root, action: 42 } });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(json(res).error, /记忆动作/);
    res = await call(routes, `${PREFIX}/context/action`, { body: { root, action: 42 } });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(json(res).error, /上下文动作/);
  } finally {
    cleanup(context);
  }
});

test('config save rejects invalid secrets, roots, endpoints and missing RAG models', async () => {
  let edits = 0;
  let lastSaved = null;
  const context = setup({
    editor: {
      async edit(_entry, merge) {
        edits += 1;
        lastSaved = merge({});
      },
    },
  });
  try {
    const { root, routes } = context;
    const save = (body) => call(routes, `${PREFIX}/config`, { body: { root, ...body } });

    let res = await save({ mcpToken: 123 });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(json(res).error, /密钥字段/);
    res = await save({ root: 'relative-memory-root' });
    assert.equal(res.statusCode, 400, res.body);
    res = await save({ root: '\\\\server\\share\\memory' });
    assert.equal(res.statusCode, 400, res.body);
    res = await save({ directoryName: '..' });
    assert.equal(res.statusCode, 400, res.body);
    res = await save({ externalEmbedBaseUrl: 'not a parseable url' });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(json(res).error, /http/);
    res = await save({ externalRerankBaseUrl: 'ftp://rerank.example/v1' });
    assert.equal(res.statusCode, 400, res.body);
    res = await save({ retrievalMode: 'embedding' });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(json(res).error, /缺少/);
    assert.equal(edits, 0, 'invalid config must never reach the config editor');

    // The legacy mount switch is translated to the canonical retrievalMode.
    res = await save({ ragMount: false });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(edits, 1);
    assert.equal(lastSaved.retrievalMode, 'local');
    assert.equal(json(res).saved.retrievalMode, 'local');
    for (const secret of [
      'externalApiKey', 'externalEmbedApiKey', 'externalRerankApiKey',
      'mcpToken', 'externalApiToken', 'externalApiReadToken',
    ]) {
      assert.equal(Object.hasOwn(json(res).saved, secret), false, `${secret} must not be echoed`);
    }

    // The other legacy field is translated the same way.
    res = await save({ ragMode: 'local' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(lastSaved.retrievalMode, 'local');

    // A valid config still cannot be saved without an editor, and an editor
    // failure is reported instead of being acknowledged.
    const editor = context.deps.editor;
    context.deps.editor = null;
    res = await save({});
    assert.equal(res.statusCode, 503, res.body);
    assert.match(json(res).error, /不允许/);
    context.deps.editor = { async edit() { throw new Error('editor exploded'); } };
    res = await save({});
    assert.equal(res.statusCode, 500, res.body);
    assert.match(json(res).error, /editor exploded/);
    context.deps.editor = editor;
  } finally {
    cleanup(context);
  }
});

test('config save refuses retained Rerank and Embedding keys across origins', async () => {
  let lastSaved = null;
  const context = setup({
    editor: {
      async edit(_entry, merge) { lastSaved = merge({}); },
    },
  });
  try {
    const { root, routes, deps } = context;
    const save = (body) => call(routes, `${PREFIX}/config`, { body: { root, ...body } });

    deps.config = normalizeConfig({
      root,
      externalBaseUrl: 'https://provider-a.example/v1',
      externalApiKey: 'MAIN_KEY',
    });
    let res = await save({
      externalRerankBaseUrl: 'https://provider-b.example/v1',
      externalRerankApiKey: '',
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(json(res).error, /externalRerankApiKey/);
    assert.equal(lastSaved, null);

    // Unparseable endpoints still cannot silently retain or forward a key.
    deps.config = normalizeConfig({
      root,
      externalBaseUrl: 'not a parseable url',
      externalApiKey: 'A_KEY',
    });
    res = await save({ externalBaseUrl: 'another unparseable url', externalApiKey: '' });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(json(res).error, /externalApiKey/);
    assert.equal(lastSaved, null);

    // Clearing an Embedding key is allowed when there is no inherited main key.
    deps.config = normalizeConfig({
      root,
      externalEmbedBaseUrl: 'https://embed.example/v1',
      externalEmbedApiKey: 'EMBED_KEY',
    });
    res = await save({
      externalEmbedBaseUrl: 'https://embed.example/v1',
      externalEmbedApiKey: '-',
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(lastSaved.externalEmbedApiKey, '');
  } finally {
    cleanup(context);
  }
});

test('model selection and cloud provider routes validate capabilities and operations', async () => {
  const context = setup();
  try {
    const { routes, deps } = context;
    let res = await call(routes, `${PREFIX}/model-selection`, { method: 'GET' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).ok, true);
    assert.equal(json(res).current, null);

    res = await call(routes, `${PREFIX}/cloud-providers`, { method: 'GET' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).ok, true);
    assert.equal(json(res).available, false);
    assert.ok(Array.isArray(json(res).providers));
    assert.equal(typeof json(res).error, 'string');

    res = await call(routes, `${PREFIX}/cloud-providers`, { body: { action: 'bogus' } });
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(json(res).ok, false);

    deps.config.capabilityApi = false;
    for (const body of [
      { action: 'select', provider: 'demo', model: 'demo-model' },
      { action: 'test', base_url: 'https://example.invalid/v1', api_key: 'x' },
      { action: 'save', provider: 'demo', base_url: 'https://example.invalid/v1' },
    ]) {
      res = await call(routes, `${PREFIX}/cloud-providers`, { body });
      assert.equal(res.statusCode, 403, JSON.stringify(body));
      assert.equal(json(res).ok, false);
    }

    deps.config.capabilityApi = true;
    res = await call(routes, `${PREFIX}/cloud-providers`, { body: { action: 'select' } });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(json(res).error, /provider/);
    res = await call(routes, `${PREFIX}/cloud-providers`, {
      body: { action: 'remove', provider: 'missing-provider' },
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(json(res).error, /configEditor/);

    // Saving a model rate limit only touches the registry ledger; no network.
    res = await call(routes, `${PREFIX}/cloud-providers`, {
      body: { action: 'limits', provider: 'demo-cloud', model: 'demo-model', enabled: true, rpm: 12 },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).ok, true);
    assert.equal(json(res).provider, 'demo-cloud');
    assert.equal(json(res).model, 'demo-model');
    assert.equal(json(res).enabled, true);
  } finally {
    cleanup(context);
  }
});

test('MCP route enforces enablement, capability, token, method and JSON-RPC parse errors', async () => {
  const context = setup();
  try {
    const { routes, deps } = context;
    const endpoint = '/ai-for-memory/mcp';
    let res = await call(routes, endpoint, { body: {} });
    assert.equal(res.statusCode, 404, res.body);
    assert.match(json(res).error, /未启用/);

    deps.config.mcpEnabled = true;
    deps.config.capabilityMcp = false;
    res = await call(routes, endpoint, { body: {} });
    assert.equal(res.statusCode, 404, res.body);
    assert.match(json(res).error, /capabilityMcp/);

    deps.config.capabilityMcp = true;
    deps.mcpToken = '';
    deps.config.mcpToken = '';
    res = await call(routes, endpoint, { body: {} });
    assert.equal(res.statusCode, 503, res.body);
    assert.match(json(res).error, /令牌/);

    deps.mcpToken = 'extra-mcp-token';
    res = await call(routes, endpoint, {
      headers: { authorization: 'Bearer wrong-token' },
      body: {},
    });
    assert.equal(res.statusCode, 401, res.body);
    assert.equal(res.headers['www-authenticate'], 'Bearer');

    const auth = { authorization: 'Bearer extra-mcp-token' };
    res = await call(routes, endpoint, { method: 'GET', headers: auth });
    assert.equal(res.statusCode, 405, res.body);
    assert.equal(res.headers.allow, 'POST');

    res = await call(routes, endpoint, { raw: '{', headers: auth });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).id, null);
    assert.equal(json(res).error.code, -32700);

    res = await call(routes, endpoint, {
      headers: auth,
      body: { jsonrpc: '2.0', method: 'notifications/initialized' },
    });
    assert.equal(res.statusCode, 202, res.body);
    assert.equal(res.body, '');

    deps.config.mcpTools = ['aim_search'];
    res = await call(routes, endpoint, {
      headers: auth,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(json(res).result.tools.map((tool) => tool.name), ['aim_search']);
  } finally {
    cleanup(context);
  }
});

test('MCP token rotation checks config gates and rotates an auto-generated token file', async () => {
  const context = setup();
  try {
    const { routes, deps } = context;
    const rotate = `${PREFIX}/mcp/rotate`;
    let res = await call(routes, rotate, { body: {} });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(json(res).error, /未启用/);

    deps.config.mcpEnabled = true;
    deps.config.capabilityMcp = false;
    res = await call(routes, rotate, { body: {} });
    assert.equal(res.statusCode, 403, res.body);
    assert.match(json(res).error, /capabilityMcp/);

    deps.config.capabilityMcp = true;
    deps.config.mcpToken = 'configured-token';
    res = await call(routes, rotate, { body: {} });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(json(res).error, /mcpToken/);

    deps.config.mcpToken = '';
    deps.mcpToken = 'old-generated-token';
    const tokenFile = path.join(context.registryDir, 'mcp-token');
    fs.writeFileSync(tokenFile, 'old-generated-token\n', 'utf8');
    res = await call(routes, rotate, { body: {} });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).ok, true);
    assert.equal(json(res).tokenFile, tokenFile);
    assert.ok(deps.mcpToken !== '' && deps.mcpToken !== 'old-generated-token');
    assert.equal(fs.readFileSync(tokenFile, 'utf8').trim(), deps.mcpToken);
    assert.equal(deps.mcpTokenFile, tokenFile);
  } finally {
    cleanup(context);
  }
});

test('RAG index rejects invalid scopes, unowned sessions, local mode and incomplete embeddings', async () => {
  const context = setup();
  try {
    const { root, routes, deps } = context;
    const scopes = new MemoryScopes(root);
    const key = scopes.ensureSession('rag-extra', { public: false });
    assert.ok(key);
    const index = (body, session = '') => call(routes, `${PREFIX}/rag/index`, { body: { root, ...body }, session });

    let res = await index({ scope: 'all' });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(json(res).error, /scope=all/);
    res = await index({ scope: 'session' });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(json(res).error, /没有可用的对话/);
    res = await index({ scope: 'session', session: 'missing-rag-extra' });
    assert.equal(res.statusCode, 404, res.body);
    assert.equal(json(res).ok, false);
    res = await index({ scope: 'shared' });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(json(res).error, /本地算法/);
    res = await index({ scope: 'session', session: 'rag-extra' }, 'rag-extra');
    assert.equal(res.statusCode, 400, res.body);
    assert.match(json(res).error, /本地算法/);

    deps.config.retrievalMode = 'embedding';
    deps.config.ragMode = 'embedding';
    res = await index({ scope: 'shared' });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(json(res).error, /缺少/);
  } finally {
    cleanup(context);
  }
});

test('network scan reports disabled sync without starting a remote probe', async () => {
  const context = setup();
  try {
    const res = await call(context.routes, `${PREFIX}/network/action`, {
      body: { root: context.root, action: 'scan' },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).ok, false);
    assert.equal(json(res).action, 'scan');
    assert.equal(json(res).result.ok, false);
    assert.equal(typeof json(res).result.error, 'string');
  } finally {
    cleanup(context);
  }
});

test('local engine routes fail closed on a missing model and update only a temp manifest', async () => {
  const modelsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-api-extra-models-'));
  const modelDir = path.join(modelsRoot, 'Embedding', 'fake');
  fs.mkdirSync(modelDir, { recursive: true });
  fs.writeFileSync(path.join(modelDir, 'fake.gguf'), '');
  fs.writeFileSync(path.join(modelDir, 'model.json'), JSON.stringify({ model: 'fake', ctxSize: 2048 }));
  const context = setup();
  try {
    const { routes, deps } = context;
    deps.config.localModelsRoot = modelsRoot;

    let res = await call(routes, `${PREFIX}/local-engine/start`, {
      body: { model: 'Embedding/missing', root: modelsRoot },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).ok, false);
    assert.ok(Array.isArray(json(res).engines));

    res = await call(routes, `${PREFIX}/local-engine/stop`, { body: { model: 'Embedding/missing' } });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).ok, true);
    assert.equal(json(res).stopped, false);

    res = await call(routes, `${PREFIX}/local-engine/config`, {
      body: { model: 'Embedding/fake', root: modelsRoot, ctxSize: 4096 },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).ok, true);
    assert.equal(json(res).ctxSize, 4096);
    const manifest = JSON.parse(fs.readFileSync(path.join(modelDir, 'model.json'), 'utf8'));
    assert.equal(manifest.ctxSize, 4096);

    res = await call(routes, `${PREFIX}/local-engine/config`, {
      body: { model: 'Embedding/fake', root: modelsRoot, ctxSize: 1 },
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(json(res).error, /ctxSize/);
  } finally {
    cleanup(context, [modelsRoot]);
  }
});

test('skill routes reject bad roots, missing names and illegal roots edits', async () => {
  const context = setup();
  try {
    const { root, routes, deps } = context;
    const badRoot = missingRoot('skills');
    let res = await call(routes, `${PREFIX}/skills`, {
      method: 'GET', query: `?root=${encodeURIComponent(badRoot)}`,
    });
    assert.equal(res.statusCode, 400, res.body);

    const post = (route, body) => call(routes, `${PREFIX}/skills/${route}`, { body });
    res = await post('toggle', { root: badRoot, name: 'x' });
    assert.equal(res.statusCode, 400, res.body);
    res = await post('toggle', { root, name: '' });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(json(res).error, /技能名/);
    res = await post('toggle', { root, name: 'bad/name' });
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(json(res).ok, false);

    res = await post('read', { root, name: '' });
    assert.equal(res.statusCode, 400, res.body);
    res = await post('read', { root, name: 'missing-skill' });
    assert.equal(res.statusCode, 404, res.body);
    res = await post('read', { root: badRoot, name: 'x' });
    assert.equal(res.statusCode, 400, res.body);
    res = await post('import', { root, source: '' });
    assert.equal(res.statusCode, 400, res.body);
    res = await post('import', { root: badRoot, source: 'x' });
    assert.equal(res.statusCode, 400, res.body);
    res = await post('remove', { root: badRoot, name: 'x', force: true });
    assert.equal(res.statusCode, 400, res.body);
    res = await post('remove', { root, name: 'missing-skill', force: true });
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(json(res).ok, false);

    res = await post('roots', { root, action: 'bogus', dir: path.join(root, 'external') });
    assert.equal(res.statusCode, 400, res.body);
    res = await post('roots', { root, action: 'add', dir: '   ' });
    assert.equal(res.statusCode, 400, res.body);
    res = await post('roots', { root, action: 'add', dir: `bad\0dir` });
    assert.equal(res.statusCode, 400, res.body);
    res = await post('roots', { root, action: 'add', dir: path.join(root, 'external') });
    assert.equal(res.statusCode, 503, res.body);
    assert.match(json(res).error, /不允许/);

    deps.editor = { async edit() { throw new Error('editor down'); } };
    res = await post('roots', { root, action: 'add', dir: path.join(root, 'external') });
    assert.equal(res.statusCode, 500, res.body);
    assert.match(json(res).error, /editor down/);
  } finally {
    cleanup(context);
  }
});

test('user profile route validates actions and viewers and reports missing entries', async () => {
  const context = setup();
  try {
    const { root, routes, deps } = context;
    const callUser = (body, session = '') => call(routes, `${PREFIX}/user-profile`, {
      body: { root, ...body },
      session,
    });
    let res = await callUser({ root: missingRoot('user'), action: 'verify', doc_id: 'x' });
    assert.equal(res.statusCode, 400, res.body);
    res = await callUser({ action: 'bogus', doc_id: 'x' });
    assert.equal(res.statusCode, 400, res.body);
    res = await callUser({ action: 'verify', doc_id: '' });
    assert.equal(res.statusCode, 400, res.body);

    deps.config.capabilityForget = false;
    res = await callUser({ action: 'delete', scope: 'shared', doc_id: 'missing' });
    assert.equal(res.statusCode, 403, res.body);
    assert.match(json(res).error, /forget/);
    deps.config.capabilityForget = true;

    res = await callUser({ action: 'delete', scope: 'shared', doc_id: 'missing' });
    assert.equal(res.statusCode, 404, res.body);
    res = await callUser({ action: 'verify', scope: 'shared', doc_id: 'missing' });
    assert.equal(res.statusCode, 404, res.body);
    res = await callUser({
      action: 'visibility', scope: 'shared', doc_id: 'x', visibility: 'everyone',
    });
    assert.equal(res.statusCode, 400, res.body);
    res = await callUser({
      action: 'visibility', scope: 'shared', doc_id: 'x', visibility: 'session', viewers: 'not-an-array',
    });
    assert.equal(res.statusCode, 400, res.body);
    res = await callUser({
      action: 'visibility', scope: 'shared', doc_id: 'x', visibility: 'session', viewers: [1],
    });
    assert.equal(res.statusCode, 400, res.body);

    const scopes = new MemoryScopes(root);
    const key = scopes.ensureSession('user-extra', { public: false });
    assert.ok(key);
    const profile = new UserProfile(scopes.sessionStore(key).root, { scope: 'session' });
    const { added } = profile.remember([
      { text: 'User layer extra preference', category: 'style' },
    ], { source: 'user' });
    const id = added[0].id;

    res = await callUser({
      session: 'user-extra', scope: 'session', action: 'visibility', doc_id: id, visibility: 'session',
    }, 'user-extra');
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(json(res).viewers, []);
    assert.equal(json(res).scope, 'session');

    res = await callUser({
      session: 'user-extra', scope: 'session', action: 'visibility', doc_id: 'missing', visibility: 'shared',
    }, 'user-extra');
    assert.equal(res.statusCode, 404, res.body);
    assert.equal(json(res).ok, false);
  } finally {
    cleanup(context);
  }
});

test('export routes reject unsupported formats and enforce the knowledge byte ceiling', async () => {
  const context = setup();
  try {
    const { root, routes, deps } = context;
    let res = await call(routes, `${PREFIX}/knowledge/export`, {
      method: 'GET',
      query: `?root=${encodeURIComponent(root)}&scope=shared&type=knowledge&format=xml`,
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(json(res).ok, false);
    assert.match(json(res).error, /format/);

    deps.config.maxMemoryExportBytes = 100;
    res = await call(routes, `${PREFIX}/knowledge/export`, {
      method: 'GET',
      query: `?root=${encodeURIComponent(root)}&scope=shared&type=knowledge`,
    });
    assert.equal(res.statusCode, 413, res.body);
    assert.equal(json(res).ok, false);
  } finally {
    cleanup(context);
  }
});

test('record download serves redacted markdown and JSON files and reports missing records', async () => {
  const context = setup();
  try {
    const { root, routes, store } = context;
    const saved = store.saveContext({
      label: 'extra-download', turnFrom: 1, turnTo: 1, text: 'Extra download markdown context body',
    });
    assert.match(saved.context_id, /^context_/);
    const download = (query) => call(routes, `${PREFIX}/record/download`, { method: 'GET', query });

    let res = await download(
      `?root=${encodeURIComponent(root)}&scope=shared&kind=context&id=${encodeURIComponent(saved.context_id)}&format=markdown`,
    );
    assert.equal(res.statusCode, 200, res.body);
    assert.match(String(res.headers['content-type']), /markdown/);
    assert.match(String(res.headers['content-disposition']), new RegExp(`${saved.context_id}\\.md`));
    assert.match(res.body, /Extra download markdown context body/);

    res = await download(
      `?root=${encodeURIComponent(root)}&scope=shared&kind=context&id=context_missing_extra&format=markdown`,
    );
    assert.equal(res.statusCode, 404, res.body);
    assert.equal(json(res).ok, false);

    res = await download(
      `?root=${encodeURIComponent(root)}&scope=shared&kind=knowledge&id=k_fact&format=json`,
    );
    assert.equal(res.statusCode, 200, res.body);
    assert.match(String(res.headers['content-type']), /json/);
    assert.match(res.body, /k_fact/);
    assert.match(res.body, /面板路由额外覆盖测试事实/);

    res = await download(
      `?root=${encodeURIComponent(root)}&scope=shared&kind=knowledge&id=missing-record-extra`,
    );
    assert.equal(res.statusCode, 404, res.body);
    assert.match(json(res).error, /记录文件不存在/);
    res = await download(
      `?root=${encodeURIComponent(missingRoot('download'))}&scope=shared&kind=knowledge&id=k_fact`,
    );
    assert.equal(res.statusCode, 404, res.body);
    assert.match(json(res).error, /未登记/);
    res = await download(
      `?root=${encodeURIComponent(root)}&scope=session&session=missing-download-session&kind=knowledge&id=k_fact`,
    );
    assert.equal(res.statusCode, 404, res.body);
    assert.match(json(res).error, /未登记/);
  } finally {
    cleanup(context);
  }
});

test('snapshot compare reports missing roots, unknown sessions and resolves all-visible snapshots', async () => {
  const context = setup();
  try {
    const { root, routes, store } = context;
    const compare = (body, session = '') => call(routes, `${PREFIX}/snapshot/compare`, {
      body: { root, ...body },
      session,
    });
    let res = await compare({ root: missingRoot('compare'), left: 'a', right: 'b' });
    assert.equal(res.statusCode, 404, res.body);
    assert.match(json(res).error, /未登记/);
    res = await compare({ scope: 'session', session: 'missing-compare-session', left: 'a', right: 'b' });
    assert.equal(res.statusCode, 404, res.body);
    assert.equal(json(res).ok, false);

    const scopes = new MemoryScopes(root);
    const key = scopes.ensureSession('compare-extra', { public: false });
    assert.ok(key);
    const sessionSnapshot = scopes.sessionStore(key).snapshot({ name: 'session-extra', state: { value: 1 } });
    const sharedSnapshot = store.snapshot({ name: 'shared-extra', state: { value: 2 } });
    res = await compare({
      scope: 'all',
      left: sessionSnapshot.snapshot_id,
      right: sharedSnapshot.snapshot_id,
    }, 'compare-extra');
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).left.snapshot_id, sessionSnapshot.snapshot_id);
    assert.equal(json(res).right.snapshot_id, sharedSnapshot.snapshot_id);
  } finally {
    cleanup(context);
  }
});

test('memory import previews, applies and validates snapshots inside temporary roots', async () => {
  const context = setup();
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-api-extra-import-'));
  try {
    const { root, routes, registryDir, deps } = context;
    rememberRoot(target, target, registryDir);
    let res = await call(routes, `${PREFIX}/memory/export`, {
      method: 'GET', query: `?root=${encodeURIComponent(root)}&scope=shared`,
    });
    assert.equal(res.statusCode, 200, res.body);
    const sharedFile = path.join(root, 'shared-snapshot-extra.json');
    fs.writeFileSync(sharedFile, res.body);

    res = await call(routes, `${PREFIX}/memory/import`, {
      body: { root: target, scope: 'shared', path: sharedFile },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).ok, true);
    assert.equal(json(res).dryRun, true);
    assert.equal(new MemoryStore(target).init().documents().length, 0, 'preview must not write');

    res = await call(routes, `${PREFIX}/memory/import`, {
      body: { root: target, scope: 'shared', path: sharedFile, apply: true },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).ok, true);
    assert.equal(json(res).dryRun, false);
    const imported = new MemoryStore(target).documents();
    assert.ok(imported.some((doc) => doc.doc_id === 'k_fact'));

    res = await call(routes, `${PREFIX}/memory/import`, {
      body: { root: target, scope: 'shared', path: path.join(target, 'missing-snapshot-extra.json') },
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(json(res).ok, false);
    assert.match(json(res).error, /不存在/);

    const scopes = new MemoryScopes(root);
    const publicKey = scopes.ensureSession('import-public-extra', { public: true });
    assert.ok(publicKey);
    scopes.sessionStore(publicKey).remember({
      doc_id: 'k_import_session',
      text: 'Public conversation knowledge included in the all snapshot',
      category: 'project_facts',
      source: 'user',
      provenance: 'user',
      verified: true,
    });
    res = await call(routes, `${PREFIX}/memory/export`, {
      method: 'GET', query: `?root=${encodeURIComponent(root)}&scope=all`,
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.ok((json(res).conversations?.length ?? 0) > 0, 'all export must walk visible conversations');
    const allFile = path.join(root, 'all-snapshot-extra.json');
    fs.writeFileSync(allFile, res.body);
    res = await call(routes, `${PREFIX}/memory/import`, {
      body: { root: target, scope: 'all', path: allFile },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).ok, true);
    assert.equal(json(res).dryRun, true);
    assert.equal(json(res).scope, 'all');

    deps.config.capabilityForget = false;
    res = await call(routes, `${PREFIX}/memory/import`, {
      body: { root: target, scope: 'shared', path: sharedFile },
    });
    assert.equal(res.statusCode, 403, res.body);
  } finally {
    cleanup(context, [target]);
  }
});

test('diagnostics and security check reject unregistered roots with structured 400s', async () => {
  const context = setup();
  try {
    for (const route of ['security/check', 'diagnostics']) {
      const res = await call(context.routes, `${PREFIX}/${route}`, {
        method: 'GET', query: `?root=${encodeURIComponent(missingRoot('diagnostics'))}`,
      });
      assert.equal(res.statusCode, 400, `${route}: ${res.body}`);
      assert.equal(json(res).ok, false);
      assert.equal(typeof json(res).error, 'string');
    }
    let res = await call(context.routes, `${PREFIX}/security/check`, {
      method: 'GET', query: `?root=${encodeURIComponent(context.root)}`,
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).ok, true);
    assert.equal(typeof json(res).report?.ok, 'boolean');
  } finally {
    cleanup(context);
  }
});

test('state answers with an empty workspace for an unregistered root', async () => {
  const context = setup();
  try {
    const res = await call(context.routes, `${PREFIX}/state`, {
      method: 'GET', query: `?root=${encodeURIComponent(missingRoot('state'))}`,
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = json(res);
    assert.equal(body.ok, true);
    assert.equal(body.selectedRoot, null);
    assert.equal(body.sessionUnknown, true);
    assert.equal(body.storage, null);
    assert.deepEqual(body.sessions, []);
    assert.equal(body.sessionsTotal, 0);
    assert.equal(body.shared.hasData, false);
    assert.deepEqual(body.contexts, []);
    assert.deepEqual(body.knowledge, []);
  } finally {
    cleanup(context);
  }
});

test('state reports measured context pressure, pending clears and an unknown session key', async () => {
  const context = setup();
  try {
    const { root, routes, deps } = context;
    const scopes = new MemoryScopes(root);
    const key = scopes.ensureSession('state-measured-extra', { public: false });
    assert.ok(key);
    const liveSession = { id: 'state-live-session' };
    const pressure = { pressureTokens: 500, contextWindow: 1000 };
    deps.getService = (name) => {
      if (name === 'agents') {
        return { get: (id) => (id === 'state-measured-extra' ? { session: liveSession } : undefined) };
      }
      if (name === 'tokenMeter') {
        return { contextPressure: (session) => (session === liveSession ? pressure : null) };
      }
      return undefined;
    };
    deps.runtime.pending = new Map([['state-measured-extra', { mode: 'immediate' }]]);

    let res = await call(routes, `${PREFIX}/state`, {
      method: 'GET',
      query: `?root=${encodeURIComponent(root)}&session=state-measured-extra`,
      session: 'state-measured-extra',
    });
    assert.equal(res.statusCode, 200, res.body);
    let body = json(res);
    assert.equal(body.contextMeasuredPercent, 50);
    assert.match(body.contextMeasuredText, /^50%/);
    assert.equal(body.live.pending.mode, 'immediate');

    deps.runtime.pending = new Map([['state-measured-extra', { mode: 'turn-end' }]]);
    res = await call(routes, `${PREFIX}/state`, {
      method: 'GET',
      query: `?root=${encodeURIComponent(root)}&session=state-measured-extra`,
      session: 'state-measured-extra',
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).live.pending.mode, 'turn-end');

    // A session-shaped id that was never registered must not open a new
    // conversation for a different tab identity.
    const ghost = 's_0123456789abcdef';
    res = await call(routes, `${PREFIX}/state`, {
      method: 'GET',
      query: `?root=${encodeURIComponent(root)}&session=${ghost}`,
      session: ghost,
    });
    assert.equal(res.statusCode, 403, res.body);
    assert.equal(json(res).ok, false);
    assert.equal(fs.existsSync(scopes.sessionDir(ghost)), false, 'unknown key must not create a session');

    // A broken optional live service must not take the dashboard down.
    deps.getService = () => { throw new Error('service unavailable'); };
    res = await call(routes, `${PREFIX}/state`, {
      method: 'GET',
      query: `?root=${encodeURIComponent(root)}&session=state-measured-extra`,
      session: 'state-measured-extra',
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).contextMeasuredPercent, null);

    // The first look at the current conversation creates its metadata row so
    // the picker can show "this conversation" with empty counters.
    res = await call(routes, `${PREFIX}/state`, {
      method: 'GET',
      query: `?root=${encodeURIComponent(root)}&session=state-new-extra`,
      session: 'state-new-extra',
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.ok(scopes.resolve('state-new-extra'), 'current conversation metadata must be created');
  } finally {
    cleanup(context);
  }
});

test('state includes the selected older conversation beyond the 40-row cap and all-scope data', async () => {
  const context = setup();
  try {
    const { root, routes } = context;
    const scopes = new MemoryScopes(root);
    const selectedKey = scopes.ensureSession('state-selected-extra', { public: false });
    assert.ok(selectedKey);
    for (let index = 0; index < 42; index += 1) {
      assert.ok(scopes.ensureSession(`state-visible-extra-${index}`, { public: true }));
    }
    const metaFile = path.join(scopes.sessionDir(selectedKey), 'session.json');
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    meta.updated_at = '2000-01-01T00:00:00.000Z';
    fs.writeFileSync(metaFile, JSON.stringify(meta));

    const res = await call(routes, `${PREFIX}/state`, {
      method: 'GET',
      query: `?root=${encodeURIComponent(root)}&scope=all&session=state-selected-extra`,
      session: 'state-selected-extra',
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = json(res);
    assert.equal(body.scope, 'all');
    assert.equal(body.sessionsTotal, 43);
    assert.equal(body.sessions.length, 41, 'the 40-row cap must keep room for the selected row');
    assert.ok(body.sessions.some((row) => row.key === selectedKey));
    assert.equal(body.shared.hasData, true);
  } finally {
    cleanup(context);
  }
});

test('session log routes scan an isolated DSH home and reject a missing repair target', async () => {
  const context = setup();
  try {
    const home = process.env.DSH_HOME;
    assert.ok(home, 'test-home.mjs provides an isolated DSH_HOME');
    fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
    let res = await call(context.routes, `${PREFIX}/session-logs`, {
      method: 'GET', query: '?limit=2',
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = json(res);
    if (body.ok === true) {
      assert.equal(body.deep, false);
      assert.equal(body.total, 0);
      assert.deepEqual(body.logs, []);
    } else {
      assert.equal(body.unavailable, true);
    }

    res = await call(context.routes, `${PREFIX}/session-logs/repair`, {
      body: { session: 'missing-session-log-extra', apply: true },
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(json(res).ok, false);
  } finally {
    cleanup(context);
  }
});

test('knowledge mutation routes report missing records and empty verify batches', async () => {
  const context = setup();
  try {
    const { root, routes } = context;
    const post = (route, body) => call(routes, `${PREFIX}/knowledge/${route}`, {
      body: { root, scope: 'shared', ...body },
    });
    let res = await post('verify', { doc_id: 'missing-knowledge-extra' });
    assert.equal(res.statusCode, 404, res.body);
    res = await post('edit', { doc_id: 'missing-knowledge-extra', text: 'Updated text' });
    assert.equal(res.statusCode, 404, res.body);
    res = await post('unverify', { doc_id: 'missing-knowledge-extra' });
    assert.equal(res.statusCode, 400, res.body);
    res = await post('forget', { doc_id: 'missing-knowledge-extra' });
    assert.equal(res.statusCode, 404, res.body);
    res = await post('verify/batch', { doc_ids: [] });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(json(res).error, /没有选择知识/);
    res = await post('verify/batch', { doc_ids: 'not-an-array' });
    assert.equal(res.statusCode, 400, res.body);
    res = await post('verify/batch', { doc_ids: ['missing-one', 'missing-two'] });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(json(res).verified, 0);
    assert.equal(json(res).total, 2);
    assert.equal(json(res).results.length, 2);
  } finally {
    cleanup(context);
  }
});

test('relation and concept routes report missing graph records without mutating', async () => {
  const context = setup();
  try {
    const { root, routes } = context;
    const post = (route, body) => call(routes, `${PREFIX}/${route}`, {
      body: { root, scope: 'shared', ...body },
    });
    let res = await post('knowledge/related', { doc_id: 'missing-knowledge-extra' });
    assert.equal(res.statusCode, 404, res.body);
    assert.equal(json(res).ok, false);
    res = await post('knowledge/relations/verify', { relation_id: 'missing-relation-extra' });
    assert.equal(res.statusCode, 404, res.body);
    res = await post('knowledge/relations/forget', { relation_id: 'missing-relation-extra' });
    assert.equal(res.statusCode, 404, res.body);
    res = await post('knowledge/concepts/delete', { name: 'missing-concept-extra' });
    assert.equal(res.statusCode, 404, res.body);

    for (const route of ['knowledge/related', 'knowledge/relations/discover']) {
      res = await call(routes, `${PREFIX}/${route}`, {
        body: { root, scope: 'session', session: 'missing-relation-session', doc_id: 'k_fact' },
      });
      assert.equal(res.statusCode, 404, `${route}: ${res.body}`);
      assert.equal(json(res).ok, false);
    }
  } finally {
    cleanup(context);
  }
});

test('reveal reports missing record targets without opening the file manager', async () => {
  const context = setup();
  try {
    let res = await call(context.routes, `${PREFIX}/reveal`, {
      body: {
        root: context.root,
        scope: 'shared',
        kind: 'knowledge',
        id: 'missing-reveal-extra',
      },
    });
    assert.equal(res.statusCode, 404, res.body);
    assert.match(json(res).error, /记录文件不存在/);
    res = await call(context.routes, `${PREFIX}/reveal`, {
      body: {
        root: context.root,
        scope: 'session',
        session: 'missing-reveal-session',
        kind: 'knowledge',
        id: 'k_fact',
      },
    });
    assert.equal(res.statusCode, 404, res.body);
    assert.equal(json(res).ok, false);
    res = await call(context.routes, `${PREFIX}/reveal`, {
      body: {
        root: missingRoot('reveal'),
        scope: 'shared',
        kind: 'knowledge',
        id: 'k_fact',
      },
    });
    assert.equal(res.statusCode, 404, res.body);
    assert.match(json(res).error, /未登记/);
  } finally {
    cleanup(context);
  }
});

test('hit-rate route rejects unavailable roots and a missing session target', async () => {
  const context = setup();
  try {
    const { root, routes } = context;
    let res = await call(routes, `${PREFIX}/hit-rate`, {
      method: 'GET', query: `?root=${encodeURIComponent(missingRoot('hit-rate'))}`,
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(json(res).ok, false);
    res = await call(routes, `${PREFIX}/hit-rate`, {
      method: 'GET', query: `?root=${encodeURIComponent(root)}&scope=session`,
    });
    assert.equal(res.statusCode, 400, res.body);
    res = await call(routes, `${PREFIX}/hit-rate`, {
      method: 'POST', body: { root: missingRoot('hit-rate-post'), scope: 'shared' },
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(json(res).ok, false);
  } finally {
    cleanup(context);
  }
});
