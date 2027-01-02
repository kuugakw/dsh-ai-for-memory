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
import { DEFAULTS } from '../lib/config.js';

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

test('settings mapping centralizes payload, hydration, and save verification', () => {
  const { exports } = loadCore();
  const form = {
    formEngineLifecycle: 'turn',
    formEnginePreferredEmbedding: '  emb/model  ',
    formEnginePreferredRerank: 'rerank/model',
    formEnginePreferredChat: '',
    formEngineStartCount: '25',
    formEngineStartupTimeout: '500',
    formEngineRuntime: 'docker',
    formEngineDockerImage: '  img:latest  ',
    formEngineDockerBinary: '',
    formEngineDockerRunArgs: '--gpus=all\n\n --memory=8g ',
    formLocalModelsRoot: ' C:/models ',
    formLocalLlamaServer: ' llama-server ',
  };
  const body = exports.settingsPayload(form);
  assert.equal(body.engineLifecycle, 'turn');
  assert.equal(body.enginePreferredEmbedding, 'emb/model');
  assert.equal(body.enginePreferredChat, '');
  assert.equal(body.engineStartCount, 20);
  assert.equal(body.engineStartupTimeoutMs, 1000);
  assert.equal(body.engineRuntime, 'docker');
  assert.equal(body.engineDockerImage, 'img:latest');
  assert.equal(body.engineDockerBinary, 'llama-server');
  assert.deepEqual(plain(body.engineDockerRunArgs), ['--gpus=all', '--memory=8g']);
  assert.equal(body.localModelsRoot, 'C:/models');
  assert.equal(body.localLlamaServer, 'llama-server');

  const fallbacks = exports.settingsPayload({
    formEngineLifecycle: 'bogus', formEngineRuntime: 'podman',
    formEngineStartCount: '', formEngineStartupTimeout: 'x',
    formEngineDockerBinary: '', formEngineDockerRunArgs: null,
  });
  assert.equal(fallbacks.engineLifecycle, 'manual');
  assert.equal(fallbacks.engineRuntime, 'local');
  assert.equal(fallbacks.engineStartCount, 0);
  assert.equal(fallbacks.engineStartupTimeoutMs, 120000);
  assert.equal(fallbacks.engineDockerBinary, 'llama-server');
  assert.deepEqual(plain(fallbacks.engineDockerRunArgs), []);

  const state = {
    formEngineLifecycle: 'manual',
    formEngineRuntime: 'local',
    formEngineDockerRunArgs: '',
    setFormEngineLifecycle(value) { state.formEngineLifecycle = value; },
    setFormEnginePreferredEmbedding(value) { state.formEnginePreferredEmbedding = value; },
    setFormEnginePreferredRerank(value) { state.formEnginePreferredRerank = value; },
    setFormEnginePreferredChat(value) { state.formEnginePreferredChat = value; },
    setFormEngineStartCount(value) { state.formEngineStartCount = value; },
    setFormEngineStartupTimeout(value) { state.formEngineStartupTimeout = value; },
    setFormEngineRuntime(value) { state.formEngineRuntime = value; },
    setFormEngineDockerImage(value) { state.formEngineDockerImage = value; },
    setFormEngineDockerBinary(value) { state.formEngineDockerBinary = value; },
    setFormEngineDockerRunArgs(value) { state.formEngineDockerRunArgs = value; },
    setFormLocalModelsRoot(value) { state.formLocalModelsRoot = value; },
    setFormLocalLlamaServer(value) { state.formLocalLlamaServer = value; },
  };
  exports.hydrateSettings(body, state);
  assert.equal(state.formEngineRuntime, 'docker');
  assert.equal(state.formEngineStartCount, 20);
  assert.equal(state.formEngineStartupTimeout, 1000);
  assert.equal(state.formEngineDockerRunArgs, '--gpus=all\n--memory=8g');
  assert.equal(state.formLocalModelsRoot, 'C:/models');
  const payload = { ...body, fixedRoot: body.root, retrievalModeConfigured: body.retrievalMode };
  assert.equal(exports.settingsMatch(payload, body), true);
  assert.equal(exports.settingsMatch({ ...payload, engineDockerRunArgs: ['--memory=8g'] }, body), false);
  assert.equal(exports.settingsMatch({ ...payload, externalApiPort: 9999 }, body), true);
  assert.equal(exports.settingsMatch({ ...payload, disabledFeatures: ['x'] }, body), false);
  exports.hydrateSettings({ engineRuntime: 'podman', engineStartCount: 1.5 }, state);
  assert.equal(state.formEngineRuntime, 'docker');
  assert.equal(state.formEngineStartCount, 20);
});

test('settings mapping covers custom fields, secret handling, and non-compared groups', () => {
  const { exports } = loadCore();
  const state = {
    formRoot: '',
    formMode: 'manual',
    formMaxTokens: 60000,
    formContextModelMode: 'auto',
    formLocalContextUsagePercent: 85,
    formLocalContextMaxTokens: 0,
    formLocalContextAutoEveryRounds: 0,
    formLocalContextKeepRecentTurns: 4,
    formLocalContextKeepRecentSteps: 6,
    formLocalContextRestoreMaxChars: 24000,
    formLocalContextRestoreReasoningChars: 4000,
    formPrefetchMiB: 8,
    formEnabledTools: null,
    formDisabledFeatures: [],
    formRetrievalMode: 'auto',
    formRagFusion: 'rrf',
    formRetrievalOverrides: {},
    formWorkerMode: 'auto',
    formMcpToken: 'typed-secret',
    setFormRoot(value) { state.formRoot = value; },
    setFormMode(value) { state.formMode = value; },
    setFormMaxTokens(value) { state.formMaxTokens = value; },
    setFormContextModelMode(value) { state.formContextModelMode = value; },
    setFormLocalContextUsagePercent(value) { state.formLocalContextUsagePercent = value; },
    setFormLocalContextMaxTokens(value) { state.formLocalContextMaxTokens = value; },
    setFormLocalContextAutoEveryRounds(value) { state.formLocalContextAutoEveryRounds = value; },
    setFormLocalContextKeepRecentTurns(value) { state.formLocalContextKeepRecentTurns = value; },
    setFormLocalContextKeepRecentSteps(value) { state.formLocalContextKeepRecentSteps = value; },
    setFormLocalContextRestoreMaxChars(value) { state.formLocalContextRestoreMaxChars = value; },
    setFormLocalContextRestoreReasoningChars(value) { state.formLocalContextRestoreReasoningChars = value; },
    setFormPrefetchMiB(value) { state.formPrefetchMiB = value; },
    setFormEnabledTools(value) { state.formEnabledTools = value; },
    setFormDisabledFeatures(value) { state.formDisabledFeatures = value; },
    setFormRetrievalMode(value) { state.formRetrievalMode = value; },
    setFormRagFusion(value) { state.formRagFusion = value; },
    setFormRetrievalOverrides(value) { state.formRetrievalOverrides = value; },
    setFormWorkerMode(value) { state.formWorkerMode = value; },
    setFormMcpToken(value) { state.formMcpToken = value; },
  };
  const payload = {
    fixedRoot: '/new-root',
    autoEnabled: true,
    contextMaxTokens: 0,
    contextModelMode: 'local',
    localContextUsagePercent: 90,
    localContextMaxTokens: 120000,
    localContextAutoEveryRounds: 3,
    localContextKeepRecentTurns: 5,
    localContextKeepRecentSteps: 7,
    localContextRestoreMaxChars: 26000,
    localContextRestoreReasoningChars: 4500,
    prefetchMaxBytes: 3 * 1048576,
    enabledTools: null,
    disabledFeatures: ['x'],
    retrievalModeConfigured: 'hybrid',
    ragFusion: 'dense',
    retrievalOverrides: { knowledge: { topK: 5 } },
    workerMode: 'bogus',
    mcpToken: 'server-secret',
  };
  exports.hydrateSettings(payload, state);
  assert.equal(state.formRoot, '/new-root');
  assert.equal(state.formMode, 'auto');
  assert.equal(state.formMaxTokens, 0);
  assert.equal(state.formContextModelMode, 'local');
  assert.equal(state.formLocalContextUsagePercent, 90);
  assert.equal(state.formLocalContextMaxTokens, 120000);
  assert.equal(state.formLocalContextAutoEveryRounds, 3);
  assert.equal(state.formLocalContextKeepRecentTurns, 5);
  assert.equal(state.formLocalContextKeepRecentSteps, 7);
  assert.equal(state.formLocalContextRestoreMaxChars, 26000);
  assert.equal(state.formLocalContextRestoreReasoningChars, 4500);
  assert.equal(state.formPrefetchMiB, 3);
  assert.equal(state.formEnabledTools, null);
  assert.deepEqual(plain(state.formDisabledFeatures), ['x']);
  assert.equal(state.formRetrievalMode, 'hybrid');
  assert.equal(state.formRagFusion, 'dense');
  assert.deepEqual(plain(state.formRetrievalOverrides), { knowledge: { topK: 5 } });
  assert.equal(state.formWorkerMode, 'auto');
  assert.equal(state.formMcpToken, 'typed-secret');

  state.formMode = 'auto';
  const body = exports.settingsPayload(state);
  assert.equal(Object.keys(body).length, 135);
  assert.equal(body.root, '/new-root');
  assert.equal(body.autoEnabled, true);
  assert.equal(body.contextMaxTokens, 0);
  assert.equal(body.contextModelMode, 'local');
  assert.equal(body.localContextUsagePercent, 90);
  assert.equal(body.localContextMaxTokens, 120000);
  assert.equal(body.localContextAutoEveryRounds, 3);
  assert.equal(body.prefetchMaxBytes, 3 * 1048576);
  assert.equal(body.mcpToken, 'typed-secret');
  assert.equal(body.retrievalMode, 'hybrid');
  assert.equal(body.ragFusion, 'dense');
  const matchingPayload = {
    ...body,
    fixedRoot: body.root,
    fixedRootAlias: body.root,
    retrievalModeConfigured: body.retrievalMode,
    externalApiPort: 9999,
    mcpToken: 'hidden-server-secret',
  };
  assert.equal(exports.settingsMatch(matchingPayload, body), true);
  assert.equal(exports.settingsMatch({ ...matchingPayload, fixedRoot: '/other' }, body), false);
});

test('settings mapping keys stay within server defaults and list non-panel fields explicitly', () => {
  const { exports } = loadCore();
  const mapped = Object.keys(exports.settingsPayload({}));
  assert.deepEqual(mapped.filter((key) => !Object.hasOwn(DEFAULTS, key)), []);
  const notMapped = Object.keys(DEFAULTS).filter((key) => !mapped.includes(key)).sort();
  assert.deepEqual(notMapped, [
    'cloudLimitMaxWaitMs', 'engineParallelSlots', 'fileCacheBytes', 'hotCacheBytes',
    'ragMaxDocs', 'ragMode', 'ragMount', 'skillDirs', 'skillMaxChars',
  ]);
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
