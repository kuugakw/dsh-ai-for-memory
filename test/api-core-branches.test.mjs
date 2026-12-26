import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MAX_BODY_BYTES, applyCors, bearerMatches, conversationRows, currentRequestSessionId,
  currentScopeKey, directoryBytes, findExecutable, isLoopback, isTrustedRequest,
  openInFileManager, originTrusted, readJson, recordFile, recordPath, requireSessionAccess,
  resolveExportSession, resolveRootQuiet, rootOrReply, rowVisibleTo, sessionIdFromRequest,
  sessionRow, storageSummary, storageSummaryCached, clearStorageSummaryCache, trustedHost,
  usageRows, withRequestSession,
} from '../lib/api-core.js';
import { sessionKey } from '../lib/scopes.js';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aim-api-core-'));
}

test('api root resolution, session identity, storage summary and executable lookup cover edge inputs', async () => {
  const root = tempRoot();
  try {
    const calls = [];
    const api = {
      deps: { registryDir: path.join(root, 'registry') },
      fixedRoots: () => [root],
      sendJson: (response, status, payload) => calls.push({ response, status, payload }),
    };
    assert.equal(rootOrReply(api, {}, ''), root);
    assert.equal(rootOrReply(api, {}, path.join(root, 'unregistered')), '');
    assert.equal(calls.at(-1).status, 400);
    assert.equal(resolveRootQuiet(api, ''), root);
    assert.equal(resolveRootQuiet(api, path.join(root, 'unregistered')), '');
    const emptyApi = {
      deps: { registryDir: path.join(root, 'empty-registry') },
      fixedRoots: () => [],
      sendJson: (response, status, payload) => calls.push({ status, payload }),
    };
    assert.equal(rootOrReply(emptyApi, {}, ''), '');
    assert.equal(resolveRootQuiet(emptyApi, ''), '');
    assert.equal(calls.at(-1).status, 400);

    assert.equal(sessionIdFromRequest({}), '');
    assert.equal(sessionIdFromRequest({ headers: { 'x-ai-for-memory-session': ['  a  ', 'b'] } }), 'a');
    assert.equal(sessionIdFromRequest({ headers: { 'x-ai-for-memory-session': 42 } }), '');
    assert.equal(sessionIdFromRequest({ headers: { 'x-ai-for-memory-session': '   ' } }), '');
    assert.equal(sessionIdFromRequest({ headers: { 'x-ai-for-memory-session': 'x'.repeat(257) } }), '');
    assert.equal(sessionIdFromRequest({ headers: { 'x-ai-for-memory-session': 'a\nb' } }), '');
    assert.equal(currentRequestSessionId(), '');
    const inside = await withRequestSession(
      { headers: { 'x-ai-for-memory-session': 'session-1' } },
      async () => { await Promise.resolve(); return currentRequestSessionId(); },
    );
    assert.equal(inside, 'session-1');
    assert.equal(currentRequestSessionId(), '');

    fs.mkdirSync(path.join(root, 'knowledge'), { recursive: true });
    fs.writeFileSync(path.join(root, 'knowledge', 'a.json'), '12345');
    const key = sessionKey('session-one');
    fs.mkdirSync(path.join(root, 'sessions', key, 'contexts'), { recursive: true });
    fs.writeFileSync(path.join(root, 'sessions', key, 'contexts', 'c.json'), '123');
    fs.mkdirSync(path.join(root, 'rag'), { recursive: true });
    fs.writeFileSync(path.join(root, 'rag', 'r.json'), '1234567');
    assert.equal(directoryBytes(path.join(root, 'knowledge')), 5);
    assert.equal(directoryBytes(path.join(root, 'missing')), 0);
    const summary = storageSummary(root);
    assert.equal(summary.bytes.knowledge, 5);
    assert.equal(summary.bytes.contexts, 3);
    assert.equal(summary.totalBytes, 15);
    assert.equal(storageSummary(path.join(root, 'missing')).totalBytes, 0);

    clearStorageSummaryCache(root);
    const first = storageSummaryCached(root, { ttlMs: 60000 });
    assert.equal(storageSummaryCached(root, { ttlMs: 60000 }), first);
    fs.writeFileSync(path.join(root, 'knowledge', 'b.json'), '1234567890');
    assert.equal(storageSummaryCached(root, { ttlMs: 60000 }).totalBytes, first.totalBytes);
    assert.ok(storageSummaryCached(root, { ttlMs: 60000, force: true }).totalBytes > first.totalBytes);
    assert.ok(storageSummaryCached(root, { ttlMs: 0 }).totalBytes >= first.totalBytes);
    for (let index = 0; index < 70; index += 1) {
      storageSummaryCached(path.join(root, 'missing', String(index)), { ttlMs: 60000 });
    }
    clearStorageSummaryCache(root);
    clearStorageSummaryCache();

    assert.equal(findExecutable(''), null);
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(binDir);
    const tool = path.join(binDir, 'faketool');
    fs.writeFileSync(tool, '');
    assert.equal(findExecutable(tool), tool);
    assert.equal(findExecutable('faketool'), null);
    const oldPath = process.env.PATH;
    process.env.PATH = binDir;
    try {
      assert.equal(findExecutable('faketool'), tool);
    } finally {
      process.env.PATH = oldPath;
    }
    const llamaDir = path.join(root, 'llama');
    fs.mkdirSync(llamaDir);
    const llama = path.join(llamaDir, 'llama-server');
    fs.writeFileSync(llama, '');
    assert.equal(findExecutable(llamaDir), llama);
    assert.equal(findExecutable(path.join(root, 'nowhere')), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('api rows, session access and export resolution enforce visibility and write ownership', () => {
  const root = tempRoot();
  try {
    const keyA = sessionKey('session-a');
    const keyB = sessionKey('session-b');
    const keyC = 's_other';
    const rows = [
      { key: keyA, sessionId: 'session-a', label: 'A', updatedAt: '2026-01-01' },
      { key: keyB, sessionId: 'session-b', title: 'B', public: true, viewers: ['viewer-id'], updatedAt: '2026-02-01' },
      { key: keyC, sessionId: 'session-c', viewers: ['viewer-id'], updatedAt: '2025-01-01' },
    ];
    const sessionDir = path.join(root, 'sessions', keyA);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'x'), '123');
    const stores = {
      [keyA]: { documents: () => [{ doc_id: 'd1', text: 'a' }, { doc_id: 'd2', text: '' }], knowledgeUsage: () => ({ d1: { count: 2, at: 't' } }), knowledgeWeights: () => ({ d1: 0.5 }) },
      [keyB]: { documents: () => [], knowledgeUsage: () => ({}), knowledgeWeights: () => ({}) },
      [keyC]: { documents: () => [{ doc_id: 'd3', category: 'ops', verified: true, text: 'x'.repeat(300) }], knowledgeUsage: () => ({}), knowledgeWeights: () => ({}) },
    };
    const scopes = {
      listSessions: () => rows,
      resolve: (id) => (id === 'session-b' ? { key: keyB, sessionId: 'session-b' }
        : (id === 'session-c' ? { key: keyC, sessionId: 'session-c' } : null)),
      sessionKey: (id) => sessionKey(id),
      sessionStore: (key) => stores[key] ?? { documents: () => [], knowledgeUsage: () => ({}), knowledgeWeights: () => ({}) },
      sessionDir: (key) => (key === keyA ? sessionDir : path.join(root, 'missing', key)),
      counts: (key) => ({ knowledge: key === keyA ? 2 : 0 }),
      sharedStore: () => ({ documents: () => [{ doc_id: 'd0', text: 'shared' }], knowledgeUsage: () => ({}), knowledgeWeights: () => ({}) }),
    };

    assert.equal(rowVisibleTo(null, keyA, ''), false);
    assert.equal(rowVisibleTo({ key: keyA }, keyA, ''), true);
    assert.equal(rowVisibleTo({ key: keyB, public: true }, keyA, ''), true);
    assert.equal(rowVisibleTo({ key: keyB, viewers: 'bad' }, keyA, ''), false);
    assert.equal(rowVisibleTo({ key: keyB, viewers: [] }, keyA, ''), false);
    assert.equal(rowVisibleTo({ key: keyB, viewers: [keyA] }, keyA, ''), true);
    assert.equal(rowVisibleTo({ key: keyB, viewers: ['session-x'] }, keyA, 'session-x'), true);
    assert.equal(rowVisibleTo({ key: keyB, viewers: ['session-x'] }, keyA, ''), false);
    const conversation = conversationRows(scopes, keyA, 'session-a');
    assert.equal(conversation.length, 2);
    assert.equal(conversation.find((row) => row.key === keyA).bytes, 3);

    assert.equal(currentScopeKey(scopes, {}, ''), '');
    assert.equal(currentScopeKey(scopes, {}, 'session-b'), keyB);
    assert.equal(currentScopeKey(scopes, {}, 'unknown'), sessionKey('unknown'));

    assert.equal(requireSessionAccess(scopes, {}, 'missing', { sessionId: 'session-x' }).ok, false);
    assert.equal(requireSessionAccess(scopes, {}, sessionKey('session-x'), { sessionId: 'session-x' }).ok, true);
    assert.equal(requireSessionAccess(scopes, {}, keyC, { sessionId: 'session-a' }).reason, 'hidden');
    assert.equal(requireSessionAccess(scopes, {}, keyB, { sessionId: 'session-a' }).ok, true);
    assert.equal(requireSessionAccess(scopes, {}, keyB, { sessionId: 'session-a', write: true }).reason, 'hidden');
    assert.equal(requireSessionAccess(scopes, {}, keyC, { sessionId: 'viewer-id' }).ok, true);
    assert.equal(requireSessionAccess(scopes, {}, keyA, { sessionId: 'session-a', write: true }).ok, true);

    assert.equal(resolveExportSession(scopes, {}, '').status, 400);
    assert.equal(resolveExportSession(scopes, {}, 'missing-id').status, 404);
    assert.equal(resolveExportSession(scopes, {}, 'session-c', { sessionId: 'session-a' }).status, 403);
    assert.equal(resolveExportSession(scopes, {}, keyA, { sessionId: 'session-a' }).ok, true);
    assert.equal(resolveExportSession(scopes, {}, keyA, { sessionId: 'session-a' }).sessionId, 'session-a');
    assert.equal(resolveExportSession(scopes, {}, '', { sessionId: 'session-live' }).ok, true);
    assert.equal(resolveExportSession(scopes, {}, 'session-b', { sessionId: 'session-a' }).sessionId, 'session-b');

    assert.equal(usageRows(scopes, 2).length, 2);
    const usage = usageRows(scopes, 10);
    assert.equal(usage.length, 4);
    assert.ok(usage.some((row) => row.doc_id === 'd1' && row.count === 2 && row.weight === 0.5));
    assert.ok(usage.every((row) => typeof row.doc_id === 'string'));

    const dir = path.join(root, 'knowledge');
    const contexts = path.join(root, 'contexts');
    const snapshots = path.join(root, 'snapshots');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(contexts, { recursive: true });
    fs.mkdirSync(snapshots, { recursive: true });
    fs.writeFileSync(path.join(dir, 'd1.json'), '{}');
    fs.writeFileSync(path.join(contexts, 'ctx.json'), '{}');
    fs.writeFileSync(path.join(snapshots, 'snap.json'), '{}');
    const recordPathValue = recordPath(dir, 'doc', 'fallback');
    assert.equal(recordPathValue, path.join(dir, 'doc.json'));
    assert.ok(recordPath(dir, '', 'fallback').startsWith(dir + path.sep));
    assert.ok(recordPath(dir, '../../evil', 'fallback').startsWith(dir + path.sep));
    const store = {
      documents: () => [{ doc_id: 'd1' }, { doc_id: 'missing-file' }],
      knowledgeDir: dir,
      knowledgeFilePath: () => path.join(dir, 'd1.json'),
      contextDir: contexts,
      snapshotDir: snapshots,
      loadContext: (id) => (id === 'ctx' ? { context_id: 'ctx' } : null),
      loadSnapshot: (id) => (id === 'snap' ? { snapshot_id: 'snap' } : null),
    };
    assert.equal(recordFile(store, 'knowledge', 'd1'), path.join(dir, 'd1.json'));
    assert.equal(recordFile({
      ...store,
      documents: () => [{ doc_id: 'missing-file' }],
      knowledgeFilePath: () => path.join(dir, 'missing-file.json'),
    }, 'knowledge', 'missing-file'), null);
    assert.equal(recordFile(store, 'knowledge', 'missing'), null);
    assert.equal(recordFile(store, 'knowledge', ''), null);
    assert.equal(recordFile({ ...store, knowledgeFilePath: undefined }, 'knowledge', 'd1'), path.join(dir, 'd1.json'));
    assert.equal(recordFile(store, 'context', 'ctx'), path.join(contexts, 'ctx.json'));
    assert.equal(recordFile(store, 'context', 'missing'), null);
    assert.equal(recordFile(store, 'snapshot', 'snap'), path.join(snapshots, 'snap.json'));
    assert.equal(recordFile(store, 'snapshot', 'missing'), null);
    assert.equal(recordFile(store, 'other', 'x'), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('api trust, bearer, CORS, JSON body and file-manager helpers cover failure branches', async () => {
  assert.equal(isLoopback('127.0.0.1'), true);
  assert.equal(isLoopback('::1'), true);
  assert.equal(isLoopback('::ffff:127.0.0.1'), true);
  assert.equal(isLoopback('10.0.0.1'), false);
  assert.equal(isLoopback(undefined), false);
  assert.equal(trustedHost('dsh-app', undefined), true);
  assert.equal(trustedHost(null), false);
  assert.equal(trustedHost(42), false);
  assert.equal(trustedHost(''), false);
  assert.equal(trustedHost('http://bad host'), false);
  assert.equal(trustedHost('evil.example'), false);
  assert.equal(trustedHost('user@127.0.0.1:8080', 8080), false);
  assert.equal(trustedHost('127.0.0.1:8080/path', 8080), false);
  assert.equal(trustedHost('127.0.0.1?x=1', 8080), false);
  assert.equal(trustedHost('127.0.0.1:9999', 8080), false);
  assert.equal(trustedHost('127.0.0.1:8080', 8080), true);
  assert.equal(trustedHost('127.0.0.1:8080', undefined), false);
  assert.equal(trustedHost('localhost', undefined), true);
  assert.equal(trustedHost('[::1]', undefined), true);
  assert.equal(originTrusted('dsh-app://app', 'dsh-app'), true);
  assert.equal(originTrusted('dsh-app://app', 'evil'), false);
  assert.equal(originTrusted('dsh-app://app', '127.0.0.1', 1234), true);
  assert.equal(originTrusted('ftp://127.0.0.1', '127.0.0.1'), false);
  assert.equal(originTrusted('not a url', '127.0.0.1'), false);
  assert.equal(originTrusted('http://127.0.0.1:8080', '127.0.0.1:8080', 8080), true);
  assert.equal(originTrusted('http://127.0.0.1:8080', '127.0.0.1:8000', 8000), false);
  assert.equal(originTrusted('https://localhost', 'localhost'), true);
  assert.equal(bearerMatches('Bearer abc', 'abc'), true);
  assert.equal(bearerMatches('Bearer other', 'abc'), false);
  assert.equal(bearerMatches(null, 'abc'), false);

  const request = (headers, remoteAddress = '127.0.0.1', localPort = 8080) => ({
    headers, socket: { remoteAddress, localPort },
  });
  assert.equal(isTrustedRequest(request({ host: '127.0.0.1:8080' }, '10.0.0.1')), false);
  assert.equal(isTrustedRequest(request({ host: 'evil.example:8080' })), false);
  assert.equal(isTrustedRequest(request({ host: '127.0.0.1:8080', 'sec-fetch-site': 'cross-site' })), false);
  assert.equal(isTrustedRequest(request({ host: '127.0.0.1:8080', origin: 'http://127.0.0.1:8080' })), true);
  assert.equal(isTrustedRequest(request({ host: '127.0.0.1:8080', origin: 'http://evil.example' })), false);
  assert.equal(isTrustedRequest(request({ host: '127.0.0.1:8080' })), true);
  assert.equal(isTrustedRequest(request({ host: '127.0.0.1:8080', origin: '' })), true);

  const headers = {};
  const response = { setHeader: (name, value) => { headers[name] = value; } };
  applyCors(request({ host: '127.0.0.1:8080', origin: 'http://127.0.0.1:8080' }, '10.0.0.1'), response);
  assert.deepEqual(headers, {});
  applyCors(request({ host: 'evil.example:8080', origin: 'http://evil.example' }), response);
  assert.deepEqual(headers, {});
  applyCors(request({ host: '127.0.0.1:8080' }), response);
  assert.deepEqual(headers, {});
  applyCors(request({ host: '127.0.0.1:8080', origin: 'http://evil.example' }), response);
  assert.deepEqual(headers, {});
  applyCors(request({ host: '127.0.0.1:8080', origin: 'http://127.0.0.1:8080' }), response);
  assert.equal(headers['access-control-allow-origin'], 'http://127.0.0.1:8080');

  const bodyRequest = (body, type = 'application/json') => ({
    headers: { 'content-type': type },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(body);
    },
  });
  await assert.rejects(readJson(bodyRequest('{}', 'text/plain')), (error) => error.status === 415);
  assert.deepEqual(await readJson(bodyRequest(undefined)), {});
  await assert.rejects(readJson(bodyRequest('{bad')), (error) => error.status === 400);
  await assert.rejects(readJson(bodyRequest('x'.repeat(MAX_BODY_BYTES + 1))), (error) => error.status === 413);
  assert.deepEqual(await readJson(bodyRequest('[1,2]'), { allowArray: true }), [1, 2]);
  assert.deepEqual(await readJson(bodyRequest('[1,2]')), {});
  assert.deepEqual(await readJson(bodyRequest('null'), { allowArray: true }), {});
  assert.deepEqual(await readJson(bodyRequest('"str"'), { allowArray: true }), {});
  assert.deepEqual(await readJson(bodyRequest('{"a":1}')), { a: 1 });

  const row = sessionRow({
    key: 's_abcdef', sessionId: 'sid123456789', label: '', title: '', viewers: 'bad',
    public: true, createdAt: null, updatedAt: null,
  }, {}, true);
  assert.equal(row.viewers.length, 0);
  assert.match(row.displayLabel, /sid12345/);
  assert.equal(sessionRow({ key: 'abcdef', name: 'Name' }, {}, false).displayLabel, '对话 Name');
  assert.equal(sessionRow({ key: 'abcdef' }, {}, false).displayLabel, '对话 abcdef');

  assert.match((await openInFileManager('/tmp/x', () => { throw new Error('no spawn'); })).error, /无法打开/);
  const errorChild = {
    once: (event, callback) => {
      if (event === 'error') queueMicrotask(() => callback(Object.assign(new Error('nope'), { code: 'ENOENT' })));
    },
  };
  assert.match((await openInFileManager('/tmp/x', () => errorChild)).error, /ENOENT/);
  const spawned = { once: (event, callback) => { if (event === 'spawn') queueMicrotask(callback); }, unref: () => {} };
  assert.deepEqual(await openInFileManager('/tmp/x', () => spawned), { ok: true });
});
