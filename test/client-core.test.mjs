/**
 * Unit tests for the pure helpers and same-origin API wrapper extracted to
 * client.core.js. The chunk is a module-loader script, so it is evaluated in
 * the same minimal VM sandbox shape the panel smoke harness uses.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(ROOT, 'client.core.js'), 'utf8');
const plain = (value) => JSON.parse(JSON.stringify(value));

function loadCore(fetchImpl = async () => ({ ok: true, status: 200, text: async () => '{}' })) {
  let chunk = null;
  const sandbox = {
    console,
    fetch: async (...args) => {
      if (fetchImpl) return fetchImpl(...args);
      throw new Error('unexpected fetch');
    },
    window: {
      __ModuleLoader__: {
        load(module) {
          chunk = module;
        },
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'client.core.js' });
  assert.ok(chunk, 'client.core.js must register its chunk');
  return { exports: chunk.factory(() => ({})), sandbox };
}

test('client core formats times, byte sizes, previews and provenance', () => {
  const { exports } = loadCore();
  assert.equal(exports.formatTime('2026-12-24T20:11:08.123Z'), '2026-12-24 20:11:08');
  assert.equal(exports.formatTime(''), '');
  assert.equal(exports.formatTime(null), '');
  assert.equal(exports.formatBytes(0), '0 B');
  assert.equal(exports.formatBytes(1023), '1023 B');
  assert.equal(exports.formatBytes(1024), '1.0 KB');
  assert.equal(exports.formatBytes(1024 * 1024 * 1.5), '1.5 MB');
  assert.equal(exports.formatBytes(1024 * 1024 * 1024 * 2), '2.00 GB');
  assert.equal(exports.formatBytes('not-a-number'), '0 B');
  assert.equal(exports.clipPreview('  a   b\n c  '), 'a b c');
  assert.equal(exports.clipPreview('abcdef', 3), 'abc…');
  assert.equal(exports.clipPreview('abc', 3), 'abc');
  const labels = { provUser: 'user', provModelConfirmed: 'model+', provModel: 'model', provAuthored: 'authored' };
  assert.equal(exports.provenanceLabel({ provenance: 'user' }, labels), 'user');
  assert.equal(exports.provenanceLabel({ provenance: 'model', verified: true }, labels), 'model+');
  assert.equal(exports.provenanceLabel({ provenance: 'model', verified: false }, labels), 'model');
  assert.equal(exports.provenanceLabel({ provenance: 'other' }, labels), 'authored');
  assert.equal(exports.engineSkipFor({ localEngineSkips: [{ id: 'a' }] }, 'a')?.id, 'a');
  assert.equal(exports.engineSkipFor({ localEngineSkips: [] }, 'a'), null);
  assert.equal(exports.engineSkipFor(undefined, 'a'), null);
});

test('client API wrapper sends same-origin JSON and session headers', async () => {
  const requests = [];
  const { exports } = loadCore(async (url, init) => {
    requests.push({ url, init });
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
  });
  const api = exports.createClientApi({ getSessionId: () => 'sess-1' });
  assert.equal(api.apiBase(), '');
  const result = await api.callApi('/state?x=1');
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { ok: true });
  assert.equal(requests[0].url, '/ai-for-memory/api/state?x=1');
  assert.equal(requests[0].init.method, 'GET');
  assert.deepEqual(plain(requests[0].init.headers), { 'x-ai-for-memory-session': 'sess-1' });
  assert.equal(requests[0].init.body, undefined);

  await api.callApi('/settings', { method: 'POST', body: { root: 'x' } });
  assert.equal(requests[1].init.method, 'POST');
  assert.deepEqual(plain(requests[1].init.headers), {
    'content-type': 'application/json',
    'x-ai-for-memory-session': 'sess-1',
  });
  assert.equal(requests[1].init.body, JSON.stringify({ root: 'x' }));

  const anonymous = exports.createClientApi({});
  await anonymous.callApi('/state');
  assert.deepEqual(plain(requests[2].init.headers), {});
  const customPrefix = exports.createClientApi({ prefix: '/custom', getSessionId: () => '' });
  await customPrefix.callApi('/state');
  assert.equal(requests[3].url, '/custom/state');
});

test('client API wrapper parses empty bodies and reports host errors', async () => {
  const responses = [
    { ok: true, status: 204, text: async () => '' },
    { ok: true, status: 200, text: async () => 'not json' },
    { ok: false, status: 400, text: async () => '{"error":"bad request"}' },
    { ok: false, status: 502, text: async () => 'gateway down' },
  ];
  const { exports } = loadCore(async () => responses.shift());
  const api = exports.createClientApi();
  assert.deepEqual(JSON.parse(JSON.stringify(await api.callApi('/empty'))), {});
  assert.deepEqual(JSON.parse(JSON.stringify(await api.callApi('/invalid'))), {});
  await assert.rejects(api.callApi('/bad'), /bad request/);
  await assert.rejects(api.callApi('/down'), /HTTP 502/);
});
