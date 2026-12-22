import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { normalizeConfig } from '../lib/config.js';
import { createExternalApiServer, validateExternalBindHost } from '../lib/external-api.js';

function configFor(overrides = {}) {
  return {
    ...normalizeConfig({
      externalApiEnabled: true,
      capabilityExternalApi: true,
      externalApiHost: '127.0.0.1',
      externalApiAllowRemote: false,
      externalApiAllowWrites: false,
      externalApiToken: 'test-token',
    }),
    externalApiPort: 0,
    ...overrides,
  };
}

test('external API exposes health, roots and search behind a bearer token', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-external-api-'));
  const calls = [];
  let handle;
  try {
    const memoryRoot = path.join(root, 'memory');
    handle = createExternalApiServer({
      config: configFor(),
      token: 'test-token',
      deps: {
        registryDir: root,
        version: 'test',
        listRoots: () => [{ root: memoryRoot, label: '测试记忆', workspace: root, updatedAt: '' }],
        runTool: async (tool, args, target) => {
          calls.push({ tool, args, target });
          return `${tool}:${args.query ?? args.text ?? args.action}`;
        },
      },
      log: () => {},
    });
    const address = await handle.start();
    const base = `http://127.0.0.1:${address.port}`;

    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    const healthBody = await health.json();
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.service, 'dsh-ai-for-memory');

    const anonymous = await fetch(`${base}/v1/roots`);
    assert.equal(anonymous.status, 401);

    const roots = await fetch(`${base}/v1/roots`, {
      headers: { authorization: 'Bearer test-token' },
    });
    assert.equal(roots.status, 200);
    const rootsBody = await roots.json();
    assert.equal(rootsBody.ok, true);
    assert.equal(rootsBody.roots[0].root, memoryRoot);

    const search = await fetch(`${base}/v1/search`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot, query: '部署约定' }),
    });
    assert.equal(search.status, 200);
    const searchBody = await search.json();
    assert.equal(searchBody.ok, true);
    assert.match(searchBody.text, /aim_search:部署约定/);
    assert.equal(calls.at(-1).args.scope, 'shared');

    const writeDenied = await fetch(`${base}/v1/remember`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot, text: '外部写入' }),
    });
    assert.equal(writeDenied.status, 403);
  } finally {
    await handle?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('external API writes require the explicit write switch', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-external-api-write-'));
  const calls = [];
  let handle;
  try {
    const memoryRoot = path.join(root, 'memory');
    handle = createExternalApiServer({
      config: configFor({ externalApiAllowWrites: true }),
      token: 'test-token',
      deps: {
        registryDir: root,
        version: 'test',
        listRoots: () => [{ root: memoryRoot, label: '测试记忆', workspace: root, updatedAt: '' }],
        runTool: async (tool, args, target) => {
          calls.push({ tool, args, target });
          return `${tool}:${args.action}:${args.text}`;
        },
      },
      log: () => {},
    });
    const address = await handle.start();
    const base = `http://127.0.0.1:${address.port}`;
    const response = await fetch(`${base}/v1/remember`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot, text: '外部写入的事实', category: 'project_facts' }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(calls.at(-1).tool, 'aim_memory');
    assert.equal(calls.at(-1).args.action, 'remember');
    assert.equal(calls.at(-1).args.scope, 'shared');
    assert.equal(calls.at(-1).args.source, 'external-api');
  } finally {
    await handle?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('external API remember supports idempotent replay and structured fields', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-external-api-idempotency-'));
  const calls = [];
  let handle;
  try {
    const memoryRoot = path.join(root, 'memory');
    handle = createExternalApiServer({
      config: configFor({ externalApiAllowWrites: true }),
      token: 'test-token',
      deps: {
        registryDir: root,
        version: 'test',
        listRoots: () => [{ root: memoryRoot, label: '测试记忆', workspace: root, updatedAt: '' }],
        runTool: async (tool, args) => {
          calls.push({ tool, args });
          return '知识已写入（共享层）：k_fixed\n分类：project_facts｜来源：external-api\n修订：2';
        },
      },
      log: () => {},
    });
    const address = await handle.start();
    const base = `http://127.0.0.1:${address.port}`;
    const post = (body) => fetch(`${base}/v1/remember`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot, ...body }),
    });
    const first = await post({ text: '幂等写入', request_id: 'req-1' });
    assert.equal(first.status, 200);
    const firstBody = await first.json();
    assert.equal(firstBody.replayed, false);
    assert.equal(firstBody.doc_id, 'k_fixed');
    assert.equal(firstBody.revision, 2);
    assert.equal(firstBody.persisted, true);
    assert.equal(firstBody.needs_confirm, false);
    assert.equal(calls.length, 1);

    const replay = await post({ text: '幂等写入', request_id: 'req-1' });
    assert.equal(replay.status, 200);
    const replayBody = await replay.json();
    assert.equal(replayBody.replayed, true);
    assert.equal(replayBody.doc_id, 'k_fixed');
    assert.equal(calls.length, 1, 'a replayed request must not reach the tool runner');

    const conflict = await post({ text: '不同的内容', request_id: 'req-1' });
    assert.equal(conflict.status, 409);
    assert.equal(calls.length, 1);

    const badId = await post({ text: '测试', request_id: 123 });
    assert.equal(badId.status, 400);
    assert.equal(calls.length, 1);
  } finally {
    await handle?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('external API rejects out-of-schema arguments before invoking a tool', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-external-api-schema-'));
  const calls = [];
  let handle;
  try {
    const memoryRoot = path.join(root, 'memory');
    handle = createExternalApiServer({
      config: configFor({ externalApiAllowWrites: true }),
      token: 'test-token',
      deps: {
        registryDir: root,
        version: 'test',
        listRoots: () => [{ root: memoryRoot, label: '测试记忆', workspace: root, updatedAt: '' }],
        runTool: async (tool, args) => {
          calls.push({ tool, args });
          return 'ok';
        },
      },
      log: () => {},
    });
    const address = await handle.start();
    const base = `http://127.0.0.1:${address.port}`;
    const post = (route, body) => fetch(`${base}${route}`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot, ...body }),
    });

    const badSearch = await post('/v1/search', { query: '测试', mode: 'made-up' });
    assert.equal(badSearch.status, 400);
    const badTags = await post('/v1/remember', { text: '测试', tags: 'not-an-array' });
    assert.equal(badTags.status, 400);
    const badConfidence = await post('/v1/remember', { text: '测试', confidence: 2 });
    assert.equal(badConfidence.status, 400);
    const badDepth = await post('/v1/related', { doc_id: 'doc_a', depth: 99 });
    assert.equal(badDepth.status, 400);
    assert.equal(calls.length, 0, 'schema errors must not reach the tool runner');
  } finally {
    await handle?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('external API separates read-only tokens and exposes capability discovery', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-external-api-scopes-'));
  const calls = [];
  let handle;
  try {
    const memoryRoot = path.join(root, 'memory');
    handle = createExternalApiServer({
      config: configFor({
        externalApiAllowWrites: true,
        externalApiReadToken: 'read-token',
      }),
      token: 'test-token',
      deps: {
        registryDir: root,
        root: memoryRoot,
        version: 'test',
        listRoots: () => [{ root: memoryRoot, label: '测试记忆', workspace: root, updatedAt: '' }],
        runTool: async (tool, args) => {
          calls.push({ tool, args });
          return `${tool}:${args.query ?? args.text ?? args.action}`;
        },
      },
      log: () => {},
    });
    const address = await handle.start();
    const base = `http://127.0.0.1:${address.port}`;

    const readCaps = await fetch(`${base}/v1/capabilities`, {
      headers: { authorization: 'Bearer read-token' },
    });
    assert.equal(readCaps.status, 200);
    const readCapsBody = await readCaps.json();
    assert.equal(readCapsBody.role, 'read');
    assert.equal(readCapsBody.write, false);
    assert.ok(readCapsBody.operations.some((row) => row.name === 'search' && row.write === false));
    assert.ok(readCapsBody.operations.some((row) => row.name === 'remember' && row.write === true));

    const writeCaps = await fetch(`${base}/v1/capabilities`, {
      headers: { authorization: 'Bearer test-token' },
    });
    assert.equal(writeCaps.status, 200);
    const writeCapsBody = await writeCaps.json();
    assert.equal(writeCapsBody.role, 'write');
    assert.equal(writeCapsBody.write, true);

    const search = await fetch(`${base}/v1/search`, {
      method: 'POST',
      headers: { authorization: 'Bearer read-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot, query: '只读查询' }),
    });
    assert.equal(search.status, 200);
    assert.equal(calls.at(-1).tool, 'aim_search');

    const beforeWrite = calls.length;
    const writeDenied = await fetch(`${base}/v1/remember`, {
      method: 'POST',
      headers: { authorization: 'Bearer read-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot, text: '不应写入' }),
    });
    assert.equal(writeDenied.status, 403);
    assert.equal(calls.length, beforeWrite, 'a read-only token must not reach remember');

    const writeAllowed = await fetch(`${base}/v1/remember`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot, text: '主令牌写入' }),
    });
    assert.equal(writeAllowed.status, 200);
  } finally {
    await handle?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('external API enforces per-token root allowlists', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-external-api-roots-'));
  const rootA = path.join(workspace, 'root-a');
  const rootB = path.join(workspace, 'root-b');
  fs.mkdirSync(rootA, { recursive: true });
  fs.mkdirSync(rootB, { recursive: true });
  fs.writeFileSync(path.join(rootB, 'hello.txt'), 'root b');
  let handle;
  try {
    handle = createExternalApiServer({
      config: configFor({
        externalApiAllowWrites: true,
        externalApiReadToken: 'read-token',
        externalApiAllowedRoots: [rootA],
        externalApiReadRoots: [rootB],
      }),
      token: 'test-token',
      deps: {
        registryDir: workspace,
        root: rootB,
        version: 'test',
        listRoots: () => [
          { root: rootA, label: '根 A', workspace, updatedAt: '' },
          { root: rootB, label: '根 B', workspace, updatedAt: '' },
        ],
        runTool: async (tool) => `${tool}:ok`,
      },
      log: () => {},
    });
    const address = await handle.start();
    const base = `http://127.0.0.1:${address.port}`;

    const primaryRoots = await fetch(`${base}/v1/roots`, {
      headers: { authorization: 'Bearer test-token' },
    });
    assert.equal(primaryRoots.status, 200);
    assert.deepEqual((await primaryRoots.json()).roots.map((row) => row.root), [rootA]);

    const readRoots = await fetch(`${base}/v1/roots`, {
      headers: { authorization: 'Bearer read-token' },
    });
    assert.equal(readRoots.status, 200);
    assert.deepEqual((await readRoots.json()).roots.map((row) => row.root), [rootB]);

    const primaryCaps = await fetch(`${base}/v1/capabilities`, {
      headers: { authorization: 'Bearer test-token' },
    });
    const primaryCapsBody = await primaryCaps.json();
    assert.equal(primaryCapsBody.root_scope.restricted, true);
    assert.deepEqual(primaryCapsBody.root_scope.roots, [rootA]);

    const wrongRoot = await fetch(`${base}/v1/search`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: rootB, query: '越权' }),
    });
    assert.equal(wrongRoot.status, 404);

    const readAllowed = await fetch(`${base}/v1/search`, {
      method: 'POST',
      headers: { authorization: 'Bearer read-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: rootB, query: '允许' }),
    });
    assert.equal(readAllowed.status, 200);

    const readWrongRoot = await fetch(`${base}/v1/search`, {
      method: 'POST',
      headers: { authorization: 'Bearer read-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: rootA, query: '越权' }),
    });
    assert.equal(readWrongRoot.status, 404);

    const webdavPrimary = await fetch(`${base}/webdav/hello.txt`, {
      headers: { authorization: 'Bearer test-token' },
    });
    assert.equal(webdavPrimary.status, 403);

    const webdavRead = await fetch(`${base}/webdav/hello.txt`, {
      headers: { authorization: 'Bearer read-token' },
    });
    assert.equal(webdavRead.status, 200);
    assert.equal(await webdavRead.text(), 'root b');
  } finally {
    await handle?.stop();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('external API enforces category scopes and top_k limits', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-external-api-category-'));
  const memoryRoot = path.join(root, 'memory');
  const calls = [];
  let handle;
  try {
    handle = createExternalApiServer({
      config: configFor({
        externalApiAllowWrites: true,
        externalApiReadToken: 'read-token',
        externalApiCategory: 'project_facts',
        externalApiReadCategory: 'ui_facts',
        externalApiMaxTopK: 5,
        externalApiReadMaxTopK: 2,
        defaultTopK: 10,
      }),
      token: 'test-token',
      deps: {
        registryDir: root,
        root: memoryRoot,
        version: 'test',
        listRoots: () => [{ root: memoryRoot, label: '测试记忆', workspace: root, updatedAt: '' }],
        runTool: async (tool, args) => {
          calls.push({ tool, args });
          return `${tool}:ok`;
        },
      },
      log: () => {},
    });
    const address = await handle.start();
    const base = `http://127.0.0.1:${address.port}`;

    const primarySearch = await fetch(`${base}/v1/search`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot, query: '检索' }),
    });
    assert.equal(primarySearch.status, 200);
    assert.equal(calls.at(-1).args.category, 'project_facts');
    assert.equal(calls.at(-1).args.top_k, 5);

    const readSearch = await fetch(`${base}/v1/search`, {
      method: 'POST',
      headers: { authorization: 'Bearer read-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot, query: '检索' }),
    });
    assert.equal(readSearch.status, 200);
    assert.equal(calls.at(-1).args.category, 'ui_facts');
    assert.equal(calls.at(-1).args.top_k, 2);

    const wrongCategory = await fetch(`${base}/v1/search`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot, query: '检索', category: 'ui_facts' }),
    });
    assert.equal(wrongCategory.status, 403);

    const tooMany = await fetch(`${base}/v1/search`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot, query: '检索', top_k: 6 }),
    });
    assert.equal(tooMany.status, 403);

    const readTooMany = await fetch(`${base}/v1/search`, {
      method: 'POST',
      headers: { authorization: 'Bearer read-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot, query: '检索', top_k: 3 }),
    });
    assert.equal(readTooMany.status, 403);

    const primaryRemember = await fetch(`${base}/v1/remember`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot, text: '分类范围写入' }),
    });
    assert.equal(primaryRemember.status, 200);
    assert.equal(calls.at(-1).args.category, 'project_facts');

    const wrongRememberCategory = await fetch(`${base}/v1/remember`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot, text: '不应写入', category: 'ui_facts' }),
    });
    assert.equal(wrongRememberCategory.status, 403);

    const categories = await fetch(`${base}/v1/capabilities`, {
      headers: { authorization: 'Bearer read-token' },
    });
    const categoryBody = await categories.json();
    assert.equal(categoryBody.category_scope.category, 'ui_facts');
    assert.equal(categoryBody.query_scope.max_top_k, 2);

    const contexts = await fetch(`${base}/v1/contexts`, {
      method: 'POST',
      headers: { authorization: 'Bearer read-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot }),
    });
    assert.equal(contexts.status, 403);

    const webdav = await fetch(`${base}/webdav/`, {
      method: 'PROPFIND',
      headers: { authorization: 'Bearer read-token' },
    });
    assert.equal(webdav.status, 403);
  } finally {
    await handle?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('external API exposes related queries with the token top_k cap', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-external-api-related-'));
  const calls = [];
  let handle;
  try {
    const memoryRoot = path.join(root, 'memory');
    handle = createExternalApiServer({
      config: configFor({ externalApiMaxTopK: 5 }),
      token: 'test-token',
      deps: {
        registryDir: root,
        version: 'test',
        listRoots: () => [{ root: memoryRoot, label: '测试记忆', workspace: root, updatedAt: '' }],
        runTool: async (tool, args, target) => {
          calls.push({ tool, args, target });
          return `${tool}:related:${args.doc_id ?? args.concept ?? args.query}`;
        },
      },
      log: () => {},
    });
    const address = await handle.start();
    const base = `http://127.0.0.1:${address.port}`;
    const related = await fetch(`${base}/v1/related`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot, doc_id: 'mech', limit: 3 }),
    });
    assert.equal(related.status, 200);
    assert.equal(calls.at(-1).tool, 'aim_related');
    assert.equal(calls.at(-1).args.doc_id, 'mech');
    assert.equal(calls.at(-1).args.limit, 3);
    assert.equal(calls.at(-1).args.scope, 'shared');
    const tooMany = await fetch(`${base}/v1/related`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot, doc_id: 'mech', limit: 6 }),
    });
    assert.equal(tooMany.status, 403);
  } finally {
    await handle?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('category-scoped external tokens pass their category to related queries', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-external-api-related-scope-'));
  const calls = [];
  let handle;
  try {
    const memoryRoot = path.join(root, 'memory');
    handle = createExternalApiServer({
      config: configFor({ externalApiCategory: 'project_facts' }),
      token: 'test-token',
      deps: {
        registryDir: root,
        version: 'test',
        listRoots: () => [{ root: memoryRoot, label: '测试记忆', workspace: root, updatedAt: '' }],
        runTool: async (tool, args) => {
          calls.push({ tool, args });
          return `${tool}:${args.category ?? ''}`;
        },
      },
      log: () => {},
    });
    const address = await handle.start();
    const base = `http://127.0.0.1:${address.port}`;
    const related = await fetch(`${base}/v1/related`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot, doc_id: 'mech' }),
    });
    assert.equal(related.status, 200);
    assert.equal(calls.at(-1).tool, 'aim_related');
    assert.equal(calls.at(-1).args.category, 'project_facts');
    const wrongCategory = await fetch(`${base}/v1/related`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ root: memoryRoot, doc_id: 'mech', category: 'ui_facts' }),
    });
    assert.equal(wrongCategory.status, 403);
  } finally {
    await handle?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('external API exposes a read-only WebDAV view of the fixed memory root', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-webdav-'));
  const memoryRoot = path.join(workspace, 'memory');
  let handle;
  try {
    fs.mkdirSync(path.join(memoryRoot, 'knowledge'), { recursive: true });
    fs.writeFileSync(path.join(memoryRoot, 'hello.txt'), 'hello dav');
    fs.writeFileSync(path.join(memoryRoot, 'secret.txt'), `token=ghp_${'a'.repeat(36)}`);
    fs.writeFileSync(path.join(memoryRoot, 'knowledge', 'note.json'), `{"token":"ghp_${'c'.repeat(36)}"}`);
    fs.mkdirSync(path.join(memoryRoot, '.git'), { recursive: true });
    fs.writeFileSync(path.join(memoryRoot, '.git', 'config'), '[remote "origin"]\n\turl = https://token@example.invalid/repo.git\n');
    try {
      fs.mkdirSync(path.join(memoryRoot, '.git.'));
      fs.writeFileSync(path.join(memoryRoot, '.git.', 'config'), 'trailing-dot alias');
    } catch {
      // Windows treats `.git.` as an alias of the existing `.git` directory.
    }
    fs.mkdirSync(path.join(memoryRoot, '.sync'), { recursive: true });
    fs.writeFileSync(path.join(memoryRoot, '.sync', 'owned'), '{"owner":"ai-for-memory"}');
    fs.mkdirSync(path.join(memoryRoot, 'backups'), { recursive: true });
    fs.writeFileSync(path.join(memoryRoot, 'backups', 'plain.txt'), `token=ghp_${'b'.repeat(36)}`);
    handle = createExternalApiServer({
      config: configFor({ redactSecrets: true, externalApiReadToken: 'read-token' }),
      token: 'test-token',
      deps: {
        root: memoryRoot,
        registryDir: workspace,
        version: 'test',
        listRoots: () => [],
        runTool: async () => '',
      },
      log: () => {},
    });
    const address = await handle.start();
    const base = `http://127.0.0.1:${address.port}`;
    const basic = `Basic ${Buffer.from('nas:test-token').toString('base64')}`;

    const options = await fetch(`${base}/webdav/`, { method: 'OPTIONS' });
    assert.equal(options.status, 204);
    assert.equal(options.headers.get('dav'), '1');

    const unauthorized = await fetch(`${base}/webdav/`, { method: 'PROPFIND' });
    assert.equal(unauthorized.status, 401);
    assert.match(unauthorized.headers.get('www-authenticate') ?? '', /Basic/);
    const auditText = fs.readFileSync(path.join(workspace, 'audit.jsonl'), 'utf8');
    assert.match(auditText, /"action":"external-api\.auth"/);
    assert.match(auditText, /denied: \/webdav\//);

    const readBasic = `Basic ${Buffer.from('nas:read-token').toString('base64')}`;
    const readOnlyFile = await fetch(`${base}/webdav/hello.txt`, {
      headers: { authorization: readBasic },
    });
    assert.equal(readOnlyFile.status, 200);
    assert.equal(await readOnlyFile.text(), 'hello dav');

    const listing = await fetch(`${base}/webdav/`, {
      method: 'PROPFIND',
      headers: { authorization: basic, depth: '1' },
    });
    assert.equal(listing.status, 207);
    const xml = await listing.text();
    assert.match(xml, /<D:multistatus/);
    assert.match(xml, /knowledge/);
    assert.match(xml, /hello\.txt/);
    assert.doesNotMatch(xml, /\.git/);
    assert.doesNotMatch(xml, /\.sync/);
    assert.doesNotMatch(xml, /backups/);

    const file = await fetch(`${base}/webdav/hello.txt`, {
      headers: { authorization: basic },
    });
    assert.equal(file.status, 200);
    assert.equal(await file.text(), 'hello dav');

    const secret = await fetch(`${base}/webdav/secret.txt`, {
      headers: { authorization: basic },
    });
    assert.equal(secret.status, 200);
    const secretBody = await secret.text();
    assert.doesNotMatch(secretBody, /ghp_/);
    assert.match(secretBody, /REDACTED/);

    for (const hidden of ['.git/config', '.git./config', '.sync/owned', 'backups/plain.txt']) {
      const response = await fetch(`${base}/webdav/${hidden}`, {
        headers: { authorization: basic },
      });
      assert.equal(response.status, 404, `${hidden} must not be exposed by direct GET`);
    }

    // Windows treats `::$DATA` as the default stream of the base file. Even
    // when the OS resolves it, the WebDAV view must not serve an unredacted
    // JSON document through that alias.
    const ads = await fetch(`${base}/webdav/knowledge/note.json::$DATA`, {
      headers: { authorization: basic },
    });
    assert.equal(ads.status, 400, 'alternate-data-stream paths are rejected');
    assert.doesNotMatch(await ads.text(), /ghp_/);

    const write = await fetch(`${base}/webdav/hello.txt`, {
      method: 'PUT',
      headers: { authorization: basic, 'content-type': 'text/plain' },
      body: 'changed',
    });
    assert.equal(write.status, 405);

    const traversal = await fetch(`${base}/webdav/..%2Foutside`, {
      headers: { authorization: basic },
    });
    assert.equal(traversal.status, 400);
  } finally {
    await handle?.stop();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('external API refuses public binds and non-loopback binds without the opt-in', () => {
  assert.match(validateExternalBindHost('203.0.113.10', true), /公网/);
  assert.match(validateExternalBindHost('192.168.1.20', false), /externalApiAllowRemote/);
  assert.equal(validateExternalBindHost('192.168.1.20', true), '');
  assert.match(validateExternalBindHost('nas.local', true), /IP 字面量/);
  assert.equal(validateExternalBindHost('127.0.0.1', false), '');
});
