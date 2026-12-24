import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { tempRoot, localExternal, makeDirLink } from './helpers.mjs';
import { hash40 } from '../lib/util.js';
import { sessionKey } from '../lib/scopes.js';
import {
  MAX_EXTERNAL_RESPONSE_BYTES,
  buildChatBody,
  buildRequest,
  chat,
  describeEndpoint,
  embed,
  embedEndpoint,
  externalConfigFrom,
  isLoopbackBase,
  listModels,
  normalizeExternal,
  parseChatResponse,
  parseEmbeddingResponse,
  parseRerankResponse,
  probe,
  requestJson,
  rerank,
  rerankEndpoint,
  resolveBaseUrl,
} from '../lib/external.js';
import {
  buildKnowledgeExport,
  buildKnowledgeExportAll,
  buildMemorySnapshot,
  buildMemorySnapshotAll,
  defaultExportFileName,
  exportArtifact,
  exportArtifactAsync,
  formatExportJson,
  formatExportMarkdown,
  knowledgeExportPayload,
  knowledgeExportPayloadAll,
  knowledgeSqlitePayload,
  knowledgeSqlitePayloadAsync,
  normalizeExportFormat,
  normalizeExportType,
  normalizeExportTypeList,
  ragIndexPayload,
  ragIndexPayloadAsync,
  snapshotExportPayload,
  snapshotExportPayloadAll,
  writeExportArtifacts,
  writeExportArtifactsAsync,
  writeKnowledgeExport,
} from '../lib/export.js';
import {
  USER_PROFILE_LIMITS,
  UserProfile,
  listAllUserLayer,
  listUserLayer,
  normalizeUserViewers,
  renderUserLayer,
  resolveUserProfiles,
  setUserEntryVisibility,
  userLayerStats,
  userProfileOf,
} from '../lib/user-profile.js';
import {
  buildRagIndex,
  embeddingIdentity,
  ragCandidates,
  ragManifestPath,
  ragModeStatus,
  ragModelStatus,
  ragStats,
  readRagIndex,
  readRagIndexAsync,
  rerankCandidates,
  resolveRagShardPath,
  sameEmbeddingSpace,
  textHash,
} from '../lib/rag.js';
import {
  commitSync,
  initSync,
  parseGitRemote,
  probeHost,
  pullSync,
  pushSync,
  readSyncConfig,
  syncStatus,
  writeSyncConfig,
} from '../lib/git-sync.js';

process.once('exit', () => {
  const home = process.env.DSH_HOME ?? '';
  if (home !== '' && path.basename(home).startsWith('aim-test-home-')) {
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

function jsonResponse(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

test('external config, endpoint resolution and body builders cover defaults and bounds', () => {
  assert.equal(normalizeExternal().baseUrl, '');
  assert.equal(normalizeExternal(null).timeoutMs, 60000);
  assert.equal(normalizeExternal('not-an-object').model, '');
  const normalized = normalizeExternal({
    baseUrl: ' http://h/// ',
    model: ' m ',
    embedBaseUrl: ' http://e// ',
    embedModel: ' em ',
    rerankBaseUrl: ' http://r/ ',
    rerankModel: ' rm ',
    apiKey: ' key ',
    embedApiKey: ' ek ',
    rerankApiKey: ' rk ',
    timeoutMs: '1',
  });
  assert.equal(normalized.baseUrl, 'http://h');
  assert.equal(normalized.model, 'm');
  assert.equal(normalized.embedBaseUrl, 'http://e');
  assert.equal(normalized.embedModel, 'em');
  assert.equal(normalized.rerankBaseUrl, 'http://r');
  assert.equal(normalized.rerankModel, 'rm');
  assert.equal(normalized.apiKey, 'key');
  assert.equal(normalized.embedApiKey, 'ek');
  assert.equal(normalized.rerankApiKey, 'rk');
  assert.equal(normalized.timeoutMs, 1000);
  assert.equal(normalizeExternal({ timeoutMs: 999999 }).timeoutMs, 600000);
  assert.equal(normalizeExternal({ timeoutMs: '1500.6' }).timeoutMs, 1501);
  assert.equal(normalizeExternal({ timeoutMs: 'not-a-number' }).timeoutMs, 60000);
  assert.equal(normalizeExternal({ timeoutMs: null }).timeoutMs, 1000);

  const mapped = externalConfigFrom({
    externalBaseUrl: 'http://h',
    externalModel: 'm',
    externalEmbedBaseUrl: 'http://e',
    externalEmbedModel: 'em',
    externalRerankBaseUrl: 'http://r',
    externalRerankModel: 'rm',
    externalApiKey: 'k',
    externalEmbedApiKey: 'ek',
    externalRerankApiKey: 'rk',
    externalTimeoutMs: '2500',
  });
  assert.equal(mapped.baseUrl, 'http://h');
  assert.equal(mapped.embedModel, 'em');
  assert.equal(mapped.rerankApiKey, 'rk');
  assert.equal(mapped.timeoutMs, 2500);
  assert.equal(externalConfigFrom(null).timeoutMs, 60000);

  assert.deepEqual(resolveBaseUrl(), { api: '', server: '' });
  assert.deepEqual(resolveBaseUrl('   '), { api: '', server: '' });
  assert.deepEqual(resolveBaseUrl('http://h:1'), { api: 'http://h:1/v1', server: 'http://h:1' });
  assert.deepEqual(resolveBaseUrl('http://h:1/v1/'), { api: 'http://h:1/v1', server: 'http://h:1' });
  assert.deepEqual(resolveBaseUrl('http://h:1/v1/embeddings'), { api: 'http://h:1/v1', server: 'http://h:1' });
  assert.deepEqual(resolveBaseUrl('http://h:1/v1/reranking'), { api: 'http://h:1/v1', server: 'http://h:1' });
  assert.deepEqual(resolveBaseUrl('http://h:1/v1/rerank'), { api: 'http://h:1/v1', server: 'http://h:1' });
  assert.deepEqual(resolveBaseUrl('http://h:1/v1/models/'), { api: 'http://h:1/v1', server: 'http://h:1' });
  assert.deepEqual(resolveBaseUrl('http://h:1/v1/health'), { api: 'http://h:1/v1', server: 'http://h:1' });
  assert.deepEqual(resolveBaseUrl('http://h:1/v1/chat/completions'), { api: 'http://h:1/v1', server: 'http://h:1' });
  assert.deepEqual(resolveBaseUrl('HTTPS://H:2/v1/MODELS'), { api: 'HTTPS://H:2/v1', server: 'HTTPS://H:2' });

  for (const value of ['http://localhost:1', 'http://127.0.0.1:9/v1', 'http://[::1]:9', 'http://a.localhost']) {
    assert.equal(isLoopbackBase(value), true, value);
  }
  for (const value of ['http://10.0.0.1', 'http://example.test', 'not a url', '']) {
    assert.equal(isLoopbackBase(value), false, value);
  }

  const plain = embedEndpoint({
    baseUrl: 'http://h/v1/', model: 'm', apiKey: 'k',
    embedBaseUrl: '', embedModel: '', embedApiKey: '',
    rerankBaseUrl: '', rerankModel: '', rerankApiKey: '',
  });
  assert.equal(plain.baseUrl, 'http://h/v1/');
  assert.equal(plain.apiBase, 'http://h/v1');
  assert.equal(plain.serverBase, 'http://h');
  assert.equal(plain.model, 'm');
  assert.equal(plain.apiKey, 'k');
  const ownEmbed = embedEndpoint({
    baseUrl: 'http://main:1', model: 'm', apiKey: 'main',
    embedBaseUrl: 'http://embed:2//', embedModel: 'em', embedApiKey: 'embed',
    rerankBaseUrl: '', rerankModel: '', rerankApiKey: '',
  });
  assert.equal(ownEmbed.baseUrl, 'http://embed:2');
  assert.equal(ownEmbed.apiBase, 'http://embed:2/v1');
  assert.equal(ownEmbed.model, 'em');
  assert.equal(ownEmbed.apiKey, 'embed');
  const undefinedEmbed = embedEndpoint({ baseUrl: 'http://h', model: 'm', apiKey: 'k', embedBaseUrl: undefined, embedModel: '', embedApiKey: undefined });
  assert.equal(undefinedEmbed.model, 'm');
  assert.equal(undefinedEmbed.apiKey, 'k');

  const plainRerank = rerankEndpoint({
    baseUrl: 'http://h', model: 'm', apiKey: 'k',
    rerankBaseUrl: '', rerankModel: '', rerankApiKey: '',
    embedBaseUrl: '', embedModel: '', embedApiKey: '',
  });
  assert.equal(plainRerank.model, 'm');
  assert.equal(plainRerank.apiKey, 'k');
  const ownRerank = rerankEndpoint({
    baseUrl: 'http://main:1', model: 'm', apiKey: 'main',
    rerankBaseUrl: 'http://rerank:3//', rerankModel: 'rm', rerankApiKey: 'rerank',
    embedBaseUrl: '', embedModel: '', embedApiKey: '',
  });
  assert.equal(ownRerank.baseUrl, 'http://rerank:3//');
  assert.equal(ownRerank.apiBase, 'http://rerank:3/v1');
  assert.equal(ownRerank.model, 'rm');
  assert.equal(ownRerank.apiKey, 'rerank');
  const undefinedRerank = rerankEndpoint({ baseUrl: 'http://h', model: 'm', apiKey: 'k', rerankBaseUrl: undefined, rerankModel: '', rerankApiKey: undefined });
  assert.equal(undefinedRerank.model, 'm');
  assert.equal(undefinedRerank.apiKey, 'k');

  const getRequest = buildRequest({ apiKey: '', baseUrl: 'http://h' }, '/models', { method: 'GET' });
  assert.equal(getRequest.url, 'http://h/v1/models');
  assert.equal(getRequest.init.method, 'GET');
  assert.equal(getRequest.init.headers.authorization, undefined);
  assert.equal(getRequest.init.body, undefined);
  const postRequest = buildRequest({ apiKey: 'secret', apiBase: 'http://api:9' }, '/embeddings', { body: { a: 1 } });
  assert.equal(postRequest.url, 'http://api:9/embeddings');
  assert.equal(postRequest.init.headers.authorization, 'Bearer secret');
  assert.equal(postRequest.init.body, '{"a":1}');

  assert.deepEqual(buildChatBody({ model: '' }, {}), {
    messages: [{ role: 'user', content: '' }],
    stream: false,
    model: 'local',
  });
  const body = buildChatBody({ model: 'm' }, {
    messages: [
      null,
      { role: '', content: 'a' },
      { role: 'system', content: 7 },
      { content: 'b' },
      { role: 'assistant', content: '' },
    ],
    system: 'ignored',
    prompt: 'ignored',
    temperature: 5,
    maxTokens: 3.5,
    reasoningEffort: '  low ',
    enableThinking: false,
    json: true,
  });
  assert.deepEqual(body.messages, [
    { role: 'user', content: 'a' },
    { role: 'user', content: 'b' },
    { role: 'assistant', content: '' },
  ]);
  assert.equal(body.model, 'm');
  assert.equal(body.temperature, 2);
  assert.equal(body.max_tokens, undefined);
  assert.equal(body.reasoning_effort, 'low');
  assert.equal(body.enable_thinking, false);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  const minimal = buildChatBody({ model: 'm' }, {
    prompt: null,
    temperature: -3,
    maxTokens: 5,
    reasoningEffort: '   ',
    enableThinking: true,
    json: false,
  });
  assert.deepEqual(minimal.messages, [{ role: 'user', content: '' }]);
  assert.equal(minimal.temperature, 0);
  assert.equal(minimal.max_tokens, 5);
  assert.equal(minimal.reasoning_effort, undefined);
  assert.equal(minimal.enable_thinking, undefined);
  assert.equal(minimal.response_format, undefined);
  const skipped = buildChatBody({ model: 'm' }, { prompt: 'x', temperature: Number.NaN, maxTokens: 0 });
  assert.equal(skipped.temperature, undefined);
  assert.equal(skipped.max_tokens, undefined);

  const emptyChat = parseChatResponse(null);
  assert.deepEqual(emptyChat, { text: '', model: '', id: '', created: null, usage: null, finishReason: '' });
  const parts = parseChatResponse({
    model: 'm', id: 'req', created: 123, usage: { total_tokens: 2 },
    choices: [{ message: { content: ['a', { text: 'b' }, null, { text: 5 }] }, finish_reason: 'stop' }],
  });
  assert.equal(parts.text, 'ab');
  assert.equal(parts.model, 'm');
  assert.equal(parts.id, 'req');
  assert.equal(parts.created, 123);
  assert.deepEqual(parts.usage, { total_tokens: 2 });
  assert.equal(parts.finishReason, 'stop');
  assert.equal(parseChatResponse({ choices: [{ text: 'legacy' }] }).text, 'legacy');
  assert.equal(parseChatResponse({ choices: [{ message: { content: {} }, text: 'fallback' }] }).text, 'fallback');
  const odd = parseChatResponse({ choices: 'none', created: '123', usage: 'bad' });
  assert.equal(odd.text, '');
  assert.equal(odd.created, null);
  assert.equal(odd.usage, null);
  assert.equal(odd.finishReason, '');
  assert.equal(parseChatResponse({ choices: [{}] }).text, '');

  assert.deepEqual(parseEmbeddingResponse(null), { vectors: [], model: '', usage: null });
  const dataShape = parseEmbeddingResponse({
    model: 'm', usage: { prompt_tokens: 1 },
    data: [
      { embedding: ['1', '2'] },
      { embedding: [1, 'x'] },
      { embedding: [] },
      null,
      { embedding: 'bad' },
    ],
  });
  assert.deepEqual(dataShape.vectors, [[1, 2]]);
  assert.equal(dataShape.model, 'm');
  assert.deepEqual(dataShape.usage, { prompt_tokens: 1 });
  assert.deepEqual(parseEmbeddingResponse({ embeddings: [[1, 2], [3, 4], 'bad', [3, 'x']] }).vectors, [[1, 2], [3, 4]]);
  assert.deepEqual(parseEmbeddingResponse([[1, 2], null, [2, 3]]).vectors, [[1, 2], [2, 3]]);
  assert.deepEqual(parseEmbeddingResponse({ embeddings: 'bad', model: 7, usage: 'x' }), { vectors: [], model: '', usage: null });

  assert.deepEqual(parseRerankResponse(null), []);
  assert.deepEqual(parseRerankResponse({ results: 'bad' }), []);
  assert.deepEqual(parseRerankResponse({
    results: [
      { index: 1, relevance_score: 0.2 },
      { index: 0, relevance_score: 0.9 },
      { index: 2, score: 0.5 },
      { index: '3', score: '0.1' },
      { index: 1.5, score: 0.5 },
      { index: 0, score: 'bad' },
      null,
    ],
  }), [
    { index: 0, score: 0.9 },
    { index: 2, score: 0.5 },
    { index: 1, score: 0.2 },
    { index: 3, score: 0.1 },
  ]);
  assert.deepEqual(parseRerankResponse({ data: [{ index: 0, score: 0.1 }, { index: 1, relevance_score: 0.4 }] }), [
    { index: 1, score: 0.4 },
    { index: 0, score: 0.1 },
  ]);
  assert.deepEqual(parseRerankResponse([{ index: 0, score: 1 }]), [{ index: 0, score: 1 }]);

  const described = describeEndpoint({
    baseUrl: 'http://h', model: 'm',
    embedBaseUrl: 'http://e', embedModel: 'em',
    rerankBaseUrl: 'http://r', rerankModel: 'rm',
    apiKey: 'k', timeoutMs: 1234,
  });
  assert.equal(described, 'chat/默认 http://h（m）｜embed http://e（em）｜rerank http://r（rm）｜超时 1234ms｜已带 API Key');
  const describedPlain = describeEndpoint({ baseUrl: 'http://h', model: '', embedBaseUrl: '', embedModel: '', rerankBaseUrl: '', rerankModel: '', apiKey: '', timeoutMs: 50 });
  assert.equal(describedPlain, 'chat/默认 http://h｜超时 50ms');
  const describedModel = describeEndpoint({ baseUrl: 'http://h', model: 'm', embedBaseUrl: '', embedModel: 'em', rerankBaseUrl: '', rerankModel: 'rm', apiKey: '', timeoutMs: 50 });
  assert.equal(describedModel, 'chat/默认 http://h（m）｜embed http://h（em）｜rerank http://h（rm）｜超时 50ms');
});

test('external requests report payload, protocol, timeout and network failures without throwing', async () => {
  const config = normalizeExternal({ baseUrl: 'http://example.test:8080', apiKey: 'key', timeoutMs: 5000 });
  let seen;
  const success = await requestJson(config, '/embeddings', { body: { x: 1 } }, async (url, init) => {
    seen = { url, init };
    return jsonResponse({ ok: true });
  });
  assert.deepEqual(success, { ok: true, status: 200, payload: { ok: true } });
  assert.equal(seen.url, 'http://example.test:8080/v1/embeddings');
  assert.equal(seen.init.method, 'POST');
  assert.equal(seen.init.redirect, 'manual');
  assert.equal(seen.init.headers.authorization, 'Bearer key');
  assert.equal(seen.init.headers['content-type'], 'application/json');
  assert.equal(seen.init.body, '{"x":1}');
  assert.ok(seen.init.signal instanceof AbortSignal);

  const noFetch = await requestJson(config, '/x', {}, null);
  assert.equal(noFetch.ok, false);
  assert.equal(noFetch.status, 0);
  assert.match(noFetch.error, /没有 fetch/);

  const structured = await requestJson(config, '/x', {}, async () => jsonResponse({ error: { message: 'bad' } }, 500));
  assert.equal(structured.ok, false);
  assert.equal(structured.status, 500);
  assert.match(structured.error, /500：bad/);
  assert.deepEqual(structured.payload, { error: { message: 'bad' } });
  const stringError = await requestJson(config, '/x', {}, async () => jsonResponse({ error: 'oops' }, 400));
  assert.match(stringError.error, /400：oops/);
  const longRaw = 'X'.repeat(400);
  const rawError = await requestJson(config, '/x', {}, async () => new Response(longRaw, { status: 502 }));
  assert.match(rawError.error, /502：XXXX/);
  assert.ok(rawError.error.length < 600);

  const notJson = await requestJson(config, '/x', {}, async () => new Response('not json', { status: 200 }));
  assert.equal(notJson.ok, false);
  assert.equal(notJson.status, 200);
  assert.match(notJson.error, /非 JSON/);
  const empty = await requestJson(config, '/x', {}, async () => new Response('', { status: 200 }));
  assert.equal(empty.ok, false);
  assert.match(empty.error, /非 JSON/);
  const nullJson = await requestJson(config, '/x', {}, async () => new Response('null', { status: 200 }));
  assert.equal(nullJson.ok, false);
  assert.match(nullJson.error, /非 JSON/);

  const aborted = Object.assign(new Error('stopped'), { name: 'AbortError' });
  const timeout = await requestJson({ ...config, timeoutMs: 1234 }, '/x', {}, async () => { throw aborted; });
  assert.equal(timeout.ok, false);
  assert.equal(timeout.status, 0);
  assert.match(timeout.error, /超时（1234ms）/);
  const localNetwork = await requestJson(normalizeExternal({ baseUrl: 'http://127.0.0.1:9' }), '/x', {}, async () => {
    throw Object.assign(new Error('boom'), { cause: { code: 'ECONNREFUSED' } });
  });
  assert.match(localNetwork.error, /127\.0\.0\.1:9\/v1\/x/);
  assert.match(localNetwork.error, /ECONNREFUSED/);
  assert.match(localNetwork.error, /服务起了吗/);
  const remoteNetwork = await requestJson(config, '/x', {}, async () => {
    throw Object.assign(new Error('boom'), { cause: { message: 'dns-down' } });
  });
  assert.match(remoteNetwork.error, /dns-down/);
  assert.doesNotMatch(remoteNetwork.error, /服务起了吗/);
  const bareNetwork = await requestJson(config, '/x', {}, async () => { throw new Error('bare failure'); });
  assert.match(bareNetwork.error, /bare failure/);

  const headerTooLarge = await requestJson(config, '/x', {}, async () => ({
    ok: true,
    status: 200,
    headers: { get: (name) => (name === 'content-length' ? String(MAX_EXTERNAL_RESPONSE_BYTES + 1) : null) },
    body: null,
    text: async () => '{}',
  }));
  assert.equal(headerTooLarge.ok, false);
  assert.equal(headerTooLarge.status, 200);
  assert.match(headerTooLarge.error, /响应体过大/);
  const textTooLarge = await requestJson(config, '/x', {}, async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: null,
    text: async () => 'a'.repeat(MAX_EXTERNAL_RESPONSE_BYTES + 1),
  }));
  assert.equal(textTooLarge.ok, false);
  assert.match(textTooLarge.error, /超过上限/);

  const makeReader = (chunks, limits = {}) => {
    let index = 0;
    const state = { cancelled: false, released: false };
    return {
      state,
      reader: {
        async read() {
          if (index >= chunks.length) return { done: true, value: undefined };
          const value = chunks[index];
          index += 1;
          return { done: false, value };
        },
        async cancel() {
          state.cancelled = true;
          if (limits.cancelThrows) throw new Error('cancel failed');
        },
        releaseLock() {
          state.released = true;
          if (limits.releaseThrows) throw new Error('release failed');
        },
      },
    };
  };

  const encoder = new TextEncoder();
  const small = makeReader([encoder.encode('{"ok":'), encoder.encode('true}')]);
  const streamed = await requestJson(config, '/x', {}, async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: { getReader: () => small.reader },
    text: async () => { throw new Error('text() must not be used for a stream'); },
  }));
  assert.deepEqual(streamed, { ok: true, status: 200, payload: { ok: true } });
  assert.equal(small.state.released, true);
  assert.equal(small.state.cancelled, false);

  const buffer = new Uint8Array(1024 * 1024);
  const largeChunks = Array.from({ length: Math.ceil(MAX_EXTERNAL_RESPONSE_BYTES / buffer.byteLength) + 1 }, () => buffer);
  const large = makeReader(largeChunks, { cancelThrows: true, releaseThrows: true });
  const streamTooLarge = await requestJson(config, '/x', {}, async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: { getReader: () => large.reader },
    text: async () => '{}',
  }));
  assert.equal(streamTooLarge.ok, false);
  assert.match(streamTooLarge.error, /超过上限/);
  assert.equal(large.state.cancelled, true);
  assert.equal(large.state.released, true);

  const narrow = makeReader([new Uint8Array([123, 125])]);
  const narrowStream = await requestJson(config, '/x', {}, async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: { getReader: () => narrow.reader },
  }));
  assert.equal(narrowStream.ok, true);
  assert.deepEqual(narrowStream.payload, {});
});

test('external chat, embedding, rerank and model listing cover validation and fallbacks', async () => {
  const missing = normalizeExternal({});
  assert.equal((await chat(missing, { prompt: 'hi' })).status, 0);
  assert.equal((await embed(missing, 'hi')).status, 0);
  assert.equal((await rerank(missing, { query: 'q', documents: ['d'] })).status, 0);
  assert.equal((await listModels(missing)).status, 0);
  assert.match((await chat(missing, { prompt: 'hi' })).error, /未配置外部模型地址/);

  const config = normalizeExternal({ baseUrl: 'http://example.test:8080/v1', model: 'm', apiKey: 'k' });
  assert.match((await chat(config, { prompt: '   ' })).error, /不能为空/);
  assert.match((await chat(config, { messages: [{ content: ' ' }] })).error, /不能为空/);
  assert.match((await embed(config, ['', '   ', null])).error, /不能为空/);
  assert.match((await embed(config, [])).error, /不能为空/);
  assert.match((await rerank(config, { query: ' ', documents: ['a'] })).error, /rerank 需要/);
  assert.match((await rerank(config, { query: 'q', documents: ['', ' '] })).error, /rerank 需要/);

  let chatBody;
  const chatOkay = await chat(config, {
    prompt: 'hi', system: 'sys', temperature: 9, maxTokens: 10, reasoningEffort: 'low', json: true,
  }, async (url, init) => {
    assert.equal(url, 'http://example.test:8080/v1/chat/completions');
    chatBody = JSON.parse(init.body);
    return jsonResponse({ choices: [{ message: { content: 'hello' }, finish_reason: 'stop' }], model: 'm', usage: { total_tokens: 1 } });
  });
  assert.equal(chatOkay.ok, true);
  assert.equal(chatOkay.text, 'hello');
  assert.equal(chatOkay.finishReason, 'stop');
  assert.deepEqual(chatBody.messages, [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }]);
  assert.equal(chatBody.temperature, 2);
  assert.equal(chatBody.max_tokens, 10);
  assert.equal(chatBody.reasoning_effort, 'low');
  assert.deepEqual(chatBody.response_format, { type: 'json_object' });

  const emptyReply = await chat(config, { prompt: 'hi' }, async () => jsonResponse({ choices: [] }));
  assert.equal(emptyReply.ok, false);
  assert.equal(emptyReply.status, 200);
  assert.match(emptyReply.error, /空回复/);
  const chatError = await chat(config, { prompt: 'hi' }, async () => jsonResponse({ error: { message: 'down' } }, 503));
  assert.equal(chatError.ok, false);
  assert.equal(chatError.status, 503);
  assert.match(chatError.error, /down/);

  let embedBody;
  let embedInit;
  const embedded = await embed({ ...config, model: '' }, 'alpha', async (url, init) => {
    assert.equal(url, 'http://example.test:8080/v1/embeddings');
    embedBody = JSON.parse(init.body);
    embedInit = init;
    return jsonResponse({ data: [{ embedding: [1, 0] }], model: 'actual' });
  });
  assert.equal(embedded.ok, true);
  assert.deepEqual(embedded.vectors, [[1, 0]]);
  assert.equal(embedBody.input, 'alpha');
  assert.equal(embedBody.model, 'local');
  assert.equal(embedInit.headers.authorization, 'Bearer k');
  let multiBody;
  const multi = await embed(config, ['one', 'two'], async (url, init) => {
    multiBody = JSON.parse(init.body);
    return jsonResponse({ data: [{ embedding: [1, 0] }, { embedding: [0, 1] }] });
  });
  assert.equal(multi.ok, true);
  assert.deepEqual(multiBody.input, ['one', 'two']);
  assert.equal(multiBody.model, 'm');
  assert.deepEqual(multi.vectors, [[1, 0], [0, 1]]);

  const countMismatch = await embed(config, ['one', 'two'], async () => jsonResponse({ data: [{ embedding: [1, 0] }] }));
  assert.equal(countMismatch.ok, false);
  assert.equal(countMismatch.status, 200);
  assert.match(countMismatch.error, /1 个向量，期望 2 个/);

  for (const retryStatus of [404, 405, 501]) {
    const calls = [];
    const fallback = await embed(normalizeExternal({ baseUrl: 'http://example.test:8080' }), 'x', async (url) => {
      calls.push(url);
      if (calls.length === 1) return new Response('missing', { status: retryStatus });
      return jsonResponse([[1, 2]]);
    });
    assert.equal(fallback.ok, true, String(retryStatus));
    assert.deepEqual(calls, [
      'http://example.test:8080/v1/embeddings',
      'http://example.test:8080/embeddings',
    ]);
  }
  const failedCalls = [];
  const allMissing = await embed(normalizeExternal({ baseUrl: 'http://example.test:8080' }), 'x', async (url) => {
    failedCalls.push(url);
    return new Response('missing', { status: 404 });
  });
  assert.equal(allMissing.ok, false);
  assert.equal(allMissing.status, 0);
  assert.match(allMissing.error, /确认该服务的 \/v1\/embeddings 可用/);
  assert.equal(failedCalls.length, 2);
  let stopCalls = 0;
  const badGateway = await embed(config, 'x', async () => {
    stopCalls += 1;
    return new Response('down', { status: 500 });
  });
  assert.equal(badGateway.ok, false);
  assert.equal(stopCalls, 1);
  assert.match(badGateway.error, /500/);

  let embedOwn;
  const ownEndpoint = await embed(normalizeExternal({
    baseUrl: 'http://main.test:1', model: 'main', apiKey: 'main',
    embedBaseUrl: 'http://embed.test:2', embedModel: 'embed-model', embedApiKey: 'embed-key',
  }), 'x', async (url, init) => {
    embedOwn = { url, auth: init.headers.authorization, body: JSON.parse(init.body) };
    return jsonResponse([[1]]);
  });
  assert.equal(ownEndpoint.ok, true);
  assert.equal(embedOwn.url, 'http://embed.test:2/v1/embeddings');
  assert.equal(embedOwn.auth, 'Bearer embed-key');
  assert.equal(embedOwn.body.model, 'embed-model');

  let rerankBody;
  let rerankInit;
  const reranked = await rerank(config, {
    query: ' q ', documents: [' a ', '', 'b', null], topN: 2,
  }, async (url, init) => {
    assert.equal(url, 'http://example.test:8080/v1/rerank');
    rerankBody = JSON.parse(init.body);
    rerankInit = init;
    return jsonResponse({ results: [{ index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.2 }] });
  });
  assert.equal(reranked.ok, true);
  assert.equal(reranked.model, 'm');
  assert.deepEqual(reranked.results, [{ index: 1, score: 0.9 }, { index: 0, score: 0.2 }]);
  assert.equal(rerankBody.query, 'q');
  assert.deepEqual(rerankBody.documents, ['a', 'b']);
  assert.equal(rerankBody.top_n, 2);
  assert.equal(rerankInit.headers.authorization, 'Bearer k');
  const noTopN = await rerank(config, { query: 'q', documents: ['a'], topN: 0 }, async (url, init) => {
    assert.equal(JSON.parse(init.body).top_n, undefined);
    return jsonResponse({ results: [{ index: 0, relevance_score: 0.5 }] });
  });
  assert.equal(noTopN.ok, true);

  const rerankAttempts = [];
  const rerankFallback = await rerank(normalizeExternal({ baseUrl: 'http://rerank.test:9' }), {
    query: 'q', documents: ['a', 'b'],
  }, async (url) => {
    rerankAttempts.push(url);
    if (rerankAttempts.length < 4) return new Response('nope', { status: 404 });
    return jsonResponse({ data: [{ index: 1, score: 0.8 }] });
  });
  assert.equal(rerankFallback.ok, true);
  assert.deepEqual(rerankAttempts, [
    'http://rerank.test:9/v1/rerank',
    'http://rerank.test:9/v1/reranking',
    'http://rerank.test:9/rerank',
    'http://rerank.test:9/reranking',
  ]);
  let rerankStop = 0;
  const rerank500 = await rerank(config, { query: 'q', documents: ['a'] }, async () => {
    rerankStop += 1;
    return new Response('down', { status: 500 });
  });
  assert.equal(rerank500.ok, false);
  assert.equal(rerankStop, 1);
  const rerankEmpty = await rerank(config, { query: 'q', documents: ['a'] }, async () => jsonResponse({ results: [] }));
  assert.equal(rerankEmpty.ok, false);
  assert.match(rerankEmpty.error, /空结果/);
  let rerankAllFailed = 0;
  const rerankMissing = await rerank(normalizeExternal({ baseUrl: 'http://rerank.test:9' }), {
    query: 'q', documents: ['a'],
  }, async () => {
    rerankAllFailed += 1;
    return new Response('missing', { status: 404 });
  });
  assert.equal(rerankMissing.ok, false);
  assert.equal(rerankAllFailed, 4);
  assert.match(rerankMissing.error, /--reranking/);

  let modelsUrl;
  let modelsMethod;
  const models = await listModels(config, async (url, init) => {
    modelsUrl = url;
    modelsMethod = init.method;
    return jsonResponse({ data: [{ id: 'a' }, { id: 7 }, null, { id: 'b' }] });
  });
  assert.deepEqual(models, { ok: true, models: ['a', 'b'] });
  assert.equal(modelsUrl, 'http://example.test:8080/v1/models');
  assert.equal(modelsMethod, 'GET');
  assert.deepEqual(await listModels(config, async () => jsonResponse([{ id: 'bare' }, { id: '' }])), { ok: true, models: ['bare'] });
  assert.deepEqual(await listModels(config, async () => jsonResponse({ data: 'not-an-array' })), { ok: true, models: [] });
  const modelsError = await listModels(config, async () => jsonResponse({ error: { message: 'nope' } }, 500));
  assert.equal(modelsError.ok, false);
  assert.match(modelsError.error, /nope/);
});

test('external probe checks health, model listing, deep capabilities and the probe timeout', async () => {
  const unconfigured = await probe(normalizeExternal({}));
  assert.equal(unconfigured.ok, false);
  assert.equal(unconfigured.via, 'unconfigured');
  assert.equal(unconfigured.baseUrl, '');
  assert.deepEqual(unconfigured.endpoints, { chat: '', embeddings: '', rerank: '' });
  assert.match(unconfigured.error, /未配置外部模型地址/);

  const config = normalizeExternal({ baseUrl: 'http://example.test:8080', model: 'm', timeoutMs: 1000 });
  let healthUrls = [];
  const healthOk = await probe(config, async (url) => {
    healthUrls.push(url);
    return jsonResponse({ status: 'ok' });
  });
  assert.equal(healthOk.ok, true);
  assert.equal(healthOk.via, 'health');
  assert.equal(healthOk.detail, 'API 在线');
  assert.deepEqual(healthUrls, ['http://example.test:8080/health']);
  assert.equal(healthOk.capabilities, undefined);
  assert.equal(healthOk.endpoints.chat, config.baseUrl);
  assert.equal(healthOk.endpoints.embeddings, config.baseUrl);
  assert.equal(healthOk.endpoints.rerank, config.baseUrl);
  const healthNoStatus = await probe(config, async () => jsonResponse({}));
  assert.equal(healthNoStatus.detail, 'API 在线');
  const healthLoading = await probe(config, async () => jsonResponse({ status: 'loading' }));
  assert.equal(healthLoading.detail, 'API 状态：loading');

  let listUrls = [];
  const viaModels = await probe(config, async (url) => {
    listUrls.push(url);
    if (url.endsWith('/health')) return new Response('no', { status: 404 });
    if (url.endsWith('/v1/models')) return jsonResponse({ data: [{ id: 'a' }, { id: 'b' }] });
    throw new Error(`unexpected ${url}`);
  });
  assert.equal(viaModels.ok, true);
  assert.equal(viaModels.via, 'models');
  assert.equal(viaModels.detail, '可用模型：a、b');
  assert.deepEqual(viaModels.models, ['a', 'b']);
  assert.deepEqual(listUrls, ['http://example.test:8080/health', 'http://example.test:8080/v1/models']);
  const viaModelsEmpty = await probe(config, async (url) => {
    if (url.endsWith('/health')) return new Response('no', { status: 404 });
    return jsonResponse({ data: [] });
  });
  assert.equal(viaModelsEmpty.detail, 'API 在线（未列出模型）');
  assert.deepEqual(viaModelsEmpty.models, []);

  const bothFailed = await probe(config, async (url) => {
    if (url.endsWith('/health')) return jsonResponse({ error: { message: 'health-down' } }, 503);
    return jsonResponse({ error: { message: 'models-down' } }, 503);
  });
  assert.equal(bothFailed.ok, false);
  assert.equal(bothFailed.via, undefined);
  assert.match(bothFailed.error, /models-down/);
  assert.equal(bothFailed.endpoints.chat, config.baseUrl);

  const deepUrls = [];
  const deep = await probe(config, async (url, init) => {
    deepUrls.push(`${init.method} ${url}`);
    if (url.endsWith('/health')) return jsonResponse({ status: 'ok' });
    if (url.endsWith('/v1/embeddings')) return jsonResponse({ data: [{ embedding: [1, 0, 0] }] });
    if (url.endsWith('/v1/rerank')) return jsonResponse({ results: [{ index: 0, relevance_score: 0.9 }] });
    throw new Error(`unexpected ${url}`);
  }, { deep: true });
  assert.equal(deep.ok, true);
  assert.deepEqual(deep.capabilities, { embeddings: { ok: true }, rerank: { ok: true } });
  assert.deepEqual(deepUrls, [
    'GET http://example.test:8080/health',
    'POST http://example.test:8080/v1/embeddings',
    'POST http://example.test:8080/v1/rerank',
  ]);

  const shallow = await probe(config, async (url) => {
    if (url.endsWith('/health')) return jsonResponse({ status: 'ok' });
    throw new Error(`unexpected ${url}`);
  }, { deep: false });
  assert.equal(shallow.ok, true);
  assert.equal(shallow.capabilities, undefined);

  const abortError = Object.assign(new Error('stopped'), { name: 'AbortError' });
  const longConfig = normalizeExternal({ baseUrl: 'http://example.test:8080', timeoutMs: 600000 });
  const timedOut = await probe(longConfig, async () => { throw abortError; });
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.error, /超时（5000ms）/);
});

function snapshotFixture(root) {
  for (const name of ['staging', 'archive', 'knowledge', 'decisions', 'snapshots', 'contexts', 'user']) {
    fs.mkdirSync(path.join(root, name), { recursive: true });
  }
  fs.writeFileSync(path.join(root, 'staging', 'a.jsonl'), [
    JSON.stringify({ type: 'START_MARKER' }),
    JSON.stringify({ type: 'item', dedup_id: 'd1', text: 'one' }),
    JSON.stringify({ type: 'item', dedup_id: 'd1', text: 'again' }),
    JSON.stringify({ type: 'item', dedup_id: '', text: 'blank id' }),
    'not json',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'staging', 'only-marker.jsonl'), `${JSON.stringify({ type: 'START_MARKER' })}\n`);
  fs.writeFileSync(path.join(root, 'archive', 'b.jsonl'), [
    JSON.stringify({ type: 'item', dedup_id: 'd1' }),
    JSON.stringify({ type: 'item', dedup_id: 'd2' }),
    JSON.stringify({ type: 'item', dedup_id: 7 }),
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'decisions', 'one.json'), JSON.stringify({ decision: 'ok' }));
  fs.writeFileSync(path.join(root, 'decisions', 'bad.json'), '{');
  fs.writeFileSync(path.join(root, 'snapshots', 'snap.json'), JSON.stringify([{ name: 'a' }]));
  fs.writeFileSync(path.join(root, 'contexts', 'ctx.json'), JSON.stringify({ id: 'ctx' }));
  fs.writeFileSync(path.join(root, 'user', 'profile.json'), JSON.stringify({ version: 1, entries: [{ id: 'u1', text: 'pref' }] }));
  fs.writeFileSync(path.join(root, 'schema.json'), JSON.stringify({ version: 2 }));
  const docs = [
    { doc_id: 'k_a', text: 'alpha', category: 'ui_facts', source: 'user' },
    { doc_id: 'k_b', text: 'beta', category: 'project_facts', source: 'agent' },
  ];
  return {
    root,
    stagingDir: path.join(root, 'staging'),
    archiveDir: path.join(root, 'archive'),
    knowledgeDir: path.join(root, 'knowledge'),
    decisionDir: path.join(root, 'decisions'),
    snapshotDir: path.join(root, 'snapshots'),
    contextDir: path.join(root, 'contexts'),
    documents: () => docs,
    archivedCount: () => 2,
    graphData: () => ({
      concepts: [{ id: 'c1', name: 'Concept' }],
      relations: [{ id: 'r1', from: 'k_a', to: 'k_b', type: 'related_to', weight: 0.5 }],
    }),
  };
}

test('knowledge export builders fill defaults, merge conversations, format Markdown and enforce caps', () => {
  const store = {
    documents: () => [
      { doc_id: 'k_min', text: 'minimal' },
      {
        doc_id: 'k_full', text: 'full', category: 'ui_facts', source: 'user', tags: ['a'],
        url: 'https://u', confidence: 0, provenance: 'model', verified: true,
        changes: [{ n: 1 }], evidence: ['e'], created_at: 'c', updated_at: 'u', revision: 2,
      },
    ],
    graphData: () => ({ concepts: [{ id: 'c', name: 'Concept' }], relations: 'bad' }),
  };
  const bundle = buildKnowledgeExport(store, { scope: 'shared', label: 'L', sessionId: 'S' });
  assert.equal(bundle.scope, 'shared');
  assert.equal(bundle.label, 'L');
  assert.equal(bundle.session_id, 'S');
  assert.equal(bundle.counts.total, 2);
  assert.deepEqual(bundle.graph, { concepts: [{ id: 'c', name: 'Concept' }], relations: [] });
  assert.deepEqual(bundle.docs[0], {
    doc_id: 'k_min', text: 'minimal', category: undefined, source: undefined, tags: [], url: '',
    confidence: 0.8, provenance: 'authored', verified: false, changes: [], evidence: [],
    created_at: '', updated_at: '', revision: 1,
  });
  assert.equal(bundle.docs[1].confidence, 0);
  assert.equal(bundle.docs[1].verified, true);
  assert.equal(bundle.docs[1].revision, 2);
  assert.deepEqual(bundle.docs[1].changes, [{ n: 1 }]);
  const empty = buildKnowledgeExport({ documents: () => [] });
  assert.equal(empty.scope, 'session');
  assert.equal(empty.label, '');
  assert.equal(empty.session_id, '');
  assert.equal(empty.counts.total, 0);
  assert.deepEqual(empty.docs, []);
  assert.deepEqual(empty.graph, { concepts: [], relations: [] });
  const noGraph = buildKnowledgeExport({ documents: () => [], graphData: () => ({ concepts: 'bad', relations: null }) });
  assert.deepEqual(noGraph.graph, { concepts: [], relations: [] });
  const nullGraph = buildKnowledgeExport({ documents: () => [], graphData: () => null });
  assert.deepEqual(nullGraph.graph, { concepts: [], relations: [] });
  assert.equal(JSON.parse(knowledgeExportPayload(store, { format: 'json', maxBytes: 1024 * 1024 }).content).docs.length, 2);
  let thrown;
  try { buildKnowledgeExport(store, { maxBytes: 10 }); } catch (error) { thrown = error; }
  assert.equal(thrown?.code, 'EXPORT_TOO_LARGE');
  assert.match(thrown?.message ?? '', /已拒绝构建/);
  assert.equal(knowledgeExportPayload(store, { format: 'pdf' }).ok, false);

  const full = knowledgeExportPayload(store, { format: 'json' });
  const capped = knowledgeExportPayload(store, { format: 'json', maxBytes: Buffer.byteLength(full.content, 'utf8') - 1 });
  assert.equal(capped.ok, false);
  assert.equal(capped.status, 413);
  const markdownCapped = knowledgeExportPayload(store, { format: 'markdown', maxBytes: 20 });
  assert.equal(markdownCapped.ok, false);
  assert.equal(markdownCapped.status, 413);

  const first = { documents: () => [{ doc_id: 'a', text: 'one' }], graphData: () => ({ concepts: [{ id: 'c', name: 'n' }] }) };
  const second = { documents: () => [{ doc_id: 'b', text: 'two', category: 'errors_fixes' }] };
  const merged = buildKnowledgeExportAll([
    null,
    { store: null },
    { store: first, key: 'k1', label: 'L1', scope: 'shared', sessionId: 'S1' },
    { store: second, key: 'k2' },
  ], { label: 'ALL' });
  assert.equal(merged.kind, 'ai-for-memory-knowledge');
  assert.equal(merged.scope, 'all');
  assert.equal(merged.label, 'ALL');
  assert.equal(merged.counts.total, 2);
  assert.equal(merged.counts.conversations, 2);
  assert.deepEqual(merged.conversations, [
    { key: 'k1', label: 'L1', scope: 'shared', session_id: 'S1', docs: 1 },
    { key: 'k2', label: '', scope: 'session', session_id: '', docs: 1 },
  ]);
  assert.deepEqual(merged.graphs[0], {
    conversation_key: 'k1', conversation_label: 'L1', conversation_scope: 'shared',
    graph: { concepts: [{ id: 'c', name: 'n' }], relations: [] },
  });
  assert.deepEqual(merged.graphs[1].graph, { concepts: [], relations: [] });
  assert.equal(merged.docs[0].conversation_key, 'k1');
  assert.equal(merged.docs[0].conversation_label, 'L1');
  assert.equal(merged.docs[0].conversation_scope, 'shared');
  assert.equal(merged.docs[1].conversation_scope, 'session');
  const emptyAll = buildKnowledgeExportAll('not-an-array');
  assert.equal(emptyAll.label, '全部对话');
  assert.equal(emptyAll.counts.total, 0);
  assert.equal(emptyAll.counts.conversations, 0);
  assert.deepEqual(emptyAll.conversations, []);
  assert.throws(() => buildKnowledgeExportAll([{ store: first }], { maxBytes: 10 }), (error) => error.code === 'EXPORT_TOO_LARGE');
  const allPayload = knowledgeExportPayloadAll([
    { store: first, key: 'k1', label: 'L1' },
    { store: second, key: 'k2' },
  ], { format: 'markdown', label: 'COMBINED' });
  assert.equal(allPayload.ok, true);
  assert.equal(allPayload.format, 'markdown');
  assert.match(allPayload.filename, /^knowledge-COMBINED-.*\.md$/);
  assert.match(allPayload.content, /- 对话数（conversations）：2/);
  assert.match(allPayload.content, /## 知识关联 · L1/);
  assert.equal(knowledgeExportPayloadAll('bad', { format: 'pdf' }).ok, false);

  const richDoc = {
    doc_id: 'k_1', text: 'first body', category: 'project_facts',
    conversation_label: 'A:B', conversation_key: 'ignored',
    source: 'a:b', url: 'https://x', tags: ['t1', 't2'], confidence: 0.25,
    verified: false, provenance: 'model', changes: [{ n: 1 }], created_at: 'c1', updated_at: 'u1',
    evidence: [{ kind: 'file', ref: 'a.ts', at: 't' }, { kind: '', ref: 'b', at: '' }, { kind: '', ref: '', at: '' }, 'raw', '', 7],
  };
  const plainDoc = {
    doc_id: 'k_2', text: 'second', category: 'ui_facts', source: 'user', url: '', tags: [],
    confidence: 0.9, verified: true, provenance: 'authored', changes: [], created_at: '', updated_at: '', evidence: [],
  };
  const customDoc = { ...plainDoc, doc_id: 'k_3', text: 'third', category: 'custom_cat' };
  const rich = formatExportMarkdown({
    exported_at: '2026-01-02T03:04:05.678Z', scope: 'all', label: '全部', session_id: 'sess',
    version: 1, counts: { total: 3, conversations: 1 },
    docs: [richDoc, plainDoc, customDoc],
    graph: {
      concepts: [{ id: 'concept_1', name: 'Name', aliases: ['a', 'b'], description: 'desc' }, { id: 'concept_2', name: 'NoAlias' }],
      relations: [
        { relation_id: 'rel_1', from: 'x', to: 'y', type: 'depends_on', weight: 0.8, verified: true, evidence: ['e1', 'e2'] },
        { id: 'rel_2', from: 'y', to: 'z', type: 'related_to', weight: 0.1, verified: false, evidence: [] },
      ],
    },
    graphs: [
      { conversation_label: 'Conv', graph: { concepts: [{ id: 'gc', name: 'G' }] } },
      { conversation_key: 'ckey', graph: null },
      { graph: { concepts: [], relations: [] } },
      { conversation_label: 'OnlyRel', graph: { relations: [{ id: 'gr', from: 'a', to: 'b', type: 't', weight: 1, verified: true }] } },
    ],
  });
  assert.match(rich, /- 导出时间（exported_at）：2026-01-02T03:04:05.678Z/);
  assert.match(rich, /- 范围（scope）：all（全部）/);
  assert.match(rich, /- 对话（session_id）：sess/);
  assert.match(rich, /- 知识总数（total）：3/);
  assert.match(rich, /- 对话数（conversations）：1/);
  assert.match(rich, /- 格式版本（version）：1/);
  assert.match(rich, /### k_1/);
  assert.match(rich, /- 对话 "A:B"｜来源 "a:b"｜出处 https:\/\/x｜标签 t1、t2｜置信度 0.25｜确认状态 未确认｜provenance model｜已更新×1｜创建 c1｜更新 u1/);
  assert.match(rich, /- 证据：file:a\.ts:t；b；raw；7/);
  assert.match(rich, /- 来源 user｜置信度 0\.9｜确认状态 已确认｜provenance authored/);
  assert.match(rich, /## project_facts（1）/);
  assert.match(rich, /## custom_cat（1）/);
  assert.match(rich, /## 知识关联\n\n### 概念\n\n- concept_1：Name（别名：a、b）｜desc/);
  assert.match(rich, /- concept_2：NoAlias/);
  assert.match(rich, /- rel_1：x --depends_on--> y｜权重 0\.8｜已确认｜证据：e1；e2/);
  assert.match(rich, /- rel_2：y --related_to--> z｜权重 0\.1｜待确认/);
  assert.match(rich, /## 知识关联 · Conv/);
  assert.match(rich, /## 知识关联 · OnlyRel/);

  const emptyMarkdown = formatExportMarkdown({
    exported_at: '2026-01-02T03:04:05.678Z', scope: 'session', label: '', session_id: '',
    version: 1, counts: {}, docs: [], conversations: [{}, {}], graphs: [],
  });
  assert.match(emptyMarkdown, /- 范围（scope）：session$/m);
  assert.match(emptyMarkdown, /- 知识总数（total）：0/);
  assert.doesNotMatch(emptyMarkdown, /session_id/);
  assert.match(emptyMarkdown, /（知识库为空 \/ empty knowledge base）/);
  const allEmpty = formatExportMarkdown({
    exported_at: '2026-01-02T03:04:05.678Z', scope: 'all', label: '', session_id: '',
    version: 1, counts: { total: 0 }, docs: [], conversations: [{}, {}],
    graphs: [{ conversation_key: 'ckey', graph: { relations: [{ id: 'r', from: 'a', to: 'b', type: 't', weight: 1 }] } }],
  });
  assert.match(allEmpty, /- 对话数（conversations）：2/);
  assert.match(allEmpty, /## 知识关联 · ckey/);
  assert.match(allEmpty, /- r：a --t--> b｜权重 1｜待确认/);
  assert.equal(formatExportJson({ a: 1 }), '{"a":1}\n');

  const stamp = '2026-01-02_03-04-05-678';
  assert.equal(defaultExportFileName({ exported_at: '2026-01-02T03:04:05.678Z', label: ' my / label : x ' }, 'markdown'),
    `knowledge-my-label-x-${stamp}.md`);
  assert.equal(defaultExportFileName({ exported_at: '2026-01-02T03:04:05.678Z', label: '', scope: 'shared' }, 'json'),
    `knowledge-shared-${stamp}.json`);
  assert.equal(defaultExportFileName({ exported_at: '2026-01-02T03:04:05.678Z', label: '///   ' }, 'markdown'),
    `knowledge-knowledge-${stamp}.md`);
  assert.equal(defaultExportFileName({ exported_at: '2026-01-02T03:04:05.678Z', label: 'x' }, 'unexpected'),
    `knowledge-x-${stamp}.json`);

  assert.equal(normalizeExportFormat(null), 'json');
  assert.equal(normalizeExportFormat(''), 'json');
  assert.equal(normalizeExportFormat('  MD '), 'markdown');
  assert.equal(normalizeExportFormat('markdown'), 'markdown');
  assert.equal(normalizeExportFormat('JSON'), 'json');
  assert.equal(normalizeExportFormat('pdf'), '');
  assert.equal(normalizeExportType(null), 'knowledge');
  assert.equal(normalizeExportType('sqlite'), 'sql');
  assert.equal(normalizeExportType('db'), 'sql');
  assert.equal(normalizeExportType('index'), 'rag');
  assert.equal(normalizeExportType('vector'), 'rag');
  assert.equal(normalizeExportType('md'), 'knowledge');
  assert.equal(normalizeExportType('pdf'), '');
  assert.deepEqual(normalizeExportTypeList(['sqlite', 'db', 'index', 'vector', 'markdown', 'knowledge']),
    ['sql', 'rag', 'knowledge']);
  assert.deepEqual(normalizeExportTypeList('sql'), ['sql']);
  assert.deepEqual(normalizeExportTypeList(undefined), ['knowledge']);
  assert.deepEqual(normalizeExportTypeList(null), ['knowledge']);
  assert.deepEqual(normalizeExportTypeList(['knowledge', 'pdf']), []);
});

test('memory snapshot builders include every layer, merged totals and both cap checks', () => {
  const root = tempRoot();
  try {
    const store = snapshotFixture(root);
    const snapshot = buildMemorySnapshot(store);
    assert.equal(snapshot.format, 'ai-for-memory-snapshot');
    assert.equal(snapshot.format_version, 1);
    assert.equal(snapshot.scope, 'session');
    assert.equal(snapshot.label, 'session');
    assert.equal(snapshot.session_id, '');
    assert.deepEqual(snapshot.schema, { version: 2 });
    assert.equal(snapshot.counts.knowledge, 2);
    assert.equal(snapshot.counts.staging, 3);
    assert.equal(snapshot.counts.archive, 2);
    assert.equal(snapshot.counts.uniqueEvidence, 2);
    assert.equal(snapshot.counts.decisions, 1);
    assert.equal(snapshot.counts.snapshots, 1);
    assert.equal(snapshot.counts.contexts, 1);
    assert.equal(snapshot.counts.user, 1);
    assert.equal(snapshot.layers.staging.length, 1, 'the marker-only jsonl file has no records');
    assert.equal(snapshot.layers.staging[0].file, 'a.jsonl');
    assert.equal(snapshot.layers.staging[0].records.length, 3);
    assert.equal(snapshot.layers.staging[0].records.some((row) => row.type === 'START_MARKER'), false);
    assert.equal(snapshot.layers.archive.length, 1);
    assert.deepEqual(snapshot.layers.knowledge.map((doc) => doc.doc_id), ['k_a', 'k_b']);
    assert.deepEqual(snapshot.layers.knowledgeGraph.concepts, [{ id: 'c1', name: 'Concept' }]);
    assert.equal(snapshot.layers.decisions.length, 1);
    assert.equal(snapshot.layers.decisions[0].file, 'one.json');
    assert.equal(snapshot.layers.snapshots.length, 1);
    assert.equal(snapshot.layers.contexts.length, 1);
    assert.equal(snapshot.layers.user.length, 1);
    assert.equal(snapshot.layers.user[0].file, 'profile.json');

    const shared = buildMemorySnapshot(store, { scope: 'shared', label: 'Custom', sessionId: 's1' });
    assert.equal(shared.scope, 'shared');
    assert.equal(shared.label, 'Custom');
    assert.equal(shared.session_id, 's1');

    let capError;
    try { buildMemorySnapshot(store, { maxBytes: 1 }); } catch (error) { capError = error; }
    assert.equal(capError?.code, 'EXPORT_TOO_LARGE');
    assert.match(capError?.message ?? '', /完整快照超过 1 字节上限/);

    const payload = snapshotExportPayload(store, { scope: 'shared', label: 'my label', sessionId: 's1' });
    assert.equal(payload.ok, true);
    assert.equal(payload.type, 'snapshot');
    assert.equal(payload.format, 'json');
    assert.equal(payload.mime, 'application/json; charset=utf-8');
    assert.match(payload.filename, /^memory-snapshot-my-label-/);
    assert.ok(payload.filename.endsWith('.json'));
    assert.equal(payload.bytes, Buffer.byteLength(payload.content, 'utf8'));
    assert.equal(payload.content.endsWith('\n'), true);
    assert.deepEqual(payload.counts, shared.counts);
    assert.equal(JSON.parse(payload.content).scope, 'shared');
    const capped = snapshotExportPayload(store, { maxBytes: 1 });
    assert.equal(capped.ok, false);
    assert.equal(capped.status, 413);
    assert.match(capped.error, /完整快照超过 1 字节上限/);

    const throwingStore = { ...store, archivedCount: () => { throw new Error('boom'); } };
    const failed = snapshotExportPayload(throwingStore);
    assert.equal(failed.ok, false);
    assert.equal(failed.status, 500);
    assert.match(failed.error, /生成完整快照失败：boom/);

    const emptyRoot = tempRoot();
    try {
      for (const name of ['staging', 'archive', 'knowledge', 'decisions', 'snapshots', 'contexts', 'user']) {
        fs.mkdirSync(path.join(emptyRoot, name), { recursive: true });
      }
      const bigStore = {
        root: emptyRoot,
        stagingDir: path.join(emptyRoot, 'staging'),
        archiveDir: path.join(emptyRoot, 'archive'),
        knowledgeDir: path.join(emptyRoot, 'knowledge'),
        decisionDir: path.join(emptyRoot, 'decisions'),
        snapshotDir: path.join(emptyRoot, 'snapshots'),
        contextDir: path.join(emptyRoot, 'contexts'),
        documents: () => [{ doc_id: 'big', text: 'x'.repeat(400) }],
        archivedCount: () => 0,
      };
      const postCap = snapshotExportPayload(bigStore, { maxBytes: 100 });
      assert.equal(postCap.ok, false);
      assert.equal(postCap.status, 413);
      assert.match(postCap.error, /完整快照超过 100 字节上限/);
    } finally {
      fs.rmSync(emptyRoot, { recursive: true, force: true });
    }

    const secondRoot = tempRoot();
    try {
      for (const name of ['staging', 'archive', 'knowledge', 'decisions', 'snapshots', 'contexts', 'user']) {
        fs.mkdirSync(path.join(secondRoot, name), { recursive: true });
      }
      fs.writeFileSync(path.join(secondRoot, 'decisions', 'two.json'), JSON.stringify({ decision: 'second' }));
      const secondStore = {
        root: secondRoot,
        stagingDir: path.join(secondRoot, 'staging'),
        archiveDir: path.join(secondRoot, 'archive'),
        knowledgeDir: path.join(secondRoot, 'knowledge'),
        decisionDir: path.join(secondRoot, 'decisions'),
        snapshotDir: path.join(secondRoot, 'snapshots'),
        contextDir: path.join(secondRoot, 'contexts'),
        documents: () => [{ doc_id: 'k_c', text: 'gamma' }],
        archivedCount: () => 1,
      };
      const entries = [
        null,
        { store: null },
        { store, key: 'k1', label: 'One', scope: 'session', sessionId: 's1' },
        { store: secondStore, key: 'k2', scope: 'shared' },
      ];
      const all = buildMemorySnapshotAll(entries, { label: 'ALL' });
      assert.equal(all.format, 'ai-for-memory-snapshot');
      assert.equal(all.scope, 'all');
      assert.equal(all.label, 'ALL');
      assert.equal(all.session_id, '');
      assert.equal(all.counts.knowledge, 3);
      assert.equal(all.counts.decisions, 2);
      assert.equal(all.counts.archive, 3);
      assert.equal(all.counts.conversations, 2);
      assert.deepEqual(all.schema, { version: 2 });
      assert.deepEqual(all.conversations.map((row) => [row.key, row.label, row.scope]), [
        ['k1', 'One', 'session'], ['k2', '共享', 'shared'],
      ]);
      assert.deepEqual(all.conversations[0].counts, snapshot.counts);
      assert.equal(all.conversations[1].layers.decisions.length, 1);
      const emptyAll = buildMemorySnapshotAll('not-an-array');
      assert.equal(emptyAll.scope, 'all');
      assert.equal(emptyAll.counts.knowledge, 0);
      assert.equal(emptyAll.counts.conversations, 0);
      assert.deepEqual(emptyAll.conversations, []);
      assert.equal(emptyAll.schema, null);
      assert.equal(emptyAll.label, '全部对话');
      let capAll;
      try { buildMemorySnapshotAll(entries, { maxBytes: 1 }); } catch (error) { capAll = error; }
      assert.equal(capAll?.code, 'EXPORT_TOO_LARGE');
      const allPayload = snapshotExportPayloadAll(entries, { label: 'ALL' });
      assert.equal(allPayload.ok, true);
      assert.equal(allPayload.type, 'snapshot');
      assert.match(allPayload.filename, /^memory-snapshot-all-/);
      assert.equal(JSON.parse(allPayload.content).counts.knowledge, 3);
      const allCapped = snapshotExportPayloadAll(entries, { maxBytes: 1 });
      assert.equal(allCapped.ok, false);
      assert.equal(allCapped.status, 413);
    } finally {
      fs.rmSync(secondRoot, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('artifact exports cover type validation, SQLite caps and failures, async paths and unsafe destinations', async () => {
  const root = tempRoot();
  try {
    const doc = {
      doc_id: 'k_1', text: 'sqlite export text', category: 'ui_facts', source: 'user', url: '',
      tags: [], confidence: 0.8, provenance: 'authored', verified: false, changes: [],
      evidence: [], created_at: '', updated_at: '', revision: 1,
    };
    const store = {
      root,
      documents: () => [doc],
      archivedCount: () => 0,
    };
    assert.equal(exportArtifact(store, { type: 'pdf' }).ok, false);
    assert.equal((await exportArtifactAsync(store, { type: 'pdf' })).ok, false);
    assert.match(exportArtifact(store, { type: 'pdf' }).error, /type 只支持/);
    assert.equal(exportArtifact({ root, documents: () => [] }, { type: 'knowledge', format: 'json' }).ok, true);
    assert.equal((await exportArtifactAsync({ root, documents: () => [] }, { type: 'knowledge', format: 'json' })).ok, true);

    const sqliteAvailable = typeof process.getBuiltinModule === 'function'
      && typeof process.getBuiltinModule('node:sqlite')?.DatabaseSync === 'function';
    if (sqliteAvailable) {
      const full = knowledgeSqlitePayload(store, { maxBytes: 1024 * 1024 });
      assert.equal(full.ok, true);
      assert.equal(full.docs, 1);
      const estimate = Buffer.byteLength(JSON.stringify(doc), 'utf8');
      const postSync = knowledgeSqlitePayload(store, { maxBytes: estimate + 1 });
      assert.equal(postSync.ok, false);
      assert.equal(postSync.status, 413, JSON.stringify(postSync));
      const postAsync = await knowledgeSqlitePayloadAsync(store, { maxBytes: estimate + 1 });
      assert.equal(postAsync.ok, false);
      assert.equal(postAsync.status, 413);

      const realGetBuiltin = process.getBuiltinModule;
      process.getBuiltinModule = (name) => (name === 'node:sqlite'
        ? { DatabaseSync: class { constructor() { throw new Error('open failed'); } } }
        : realGetBuiltin.call(process, name));
      try {
        const failedSync = knowledgeSqlitePayload(store);
        assert.equal(failedSync.ok, false);
        assert.match(failedSync.error, /生成 SQLite 导出失败：open failed/);
        const failedAsync = await knowledgeSqlitePayloadAsync(store);
        assert.equal(failedAsync.ok, false);
        assert.match(failedAsync.error, /生成 SQLite 导出失败：open failed/);
      } finally {
        process.getBuiltinModule = realGetBuiltin;
      }

      const sqlArtifact = exportArtifact(store, { type: 'sql', label: '' });
      assert.equal(sqlArtifact.ok, true);
      assert.equal(sqlArtifact.type, 'sql');
      assert.equal(sqlArtifact.mime, 'application/vnd.sqlite3');
      assert.equal(sqlArtifact.content, undefined);
      assert.match(sqlArtifact.filename, /^knowledge-knowledge-.*\.sqlite$/);
      const sqlAsync = await exportArtifactAsync(store, { type: 'sql', label: 'async label' });
      assert.equal(sqlAsync.ok, true);
      assert.equal(sqlAsync.type, 'sql');
      assert.match(sqlAsync.filename, /^knowledge-async-label-.*\.sqlite$/);
      assert.ok(Buffer.isBuffer(sqlAsync.buffer));

      const originalMkdtemp = fs.promises.mkdtemp;
      fs.promises.mkdtemp = async () => { throw new Error('mkdtemp failed'); };
      try {
        const mkdtempFailed = await knowledgeSqlitePayloadAsync(store);
        assert.equal(mkdtempFailed.ok, false);
        assert.match(mkdtempFailed.error, /生成 SQLite 导出失败：mkdtemp failed/);
      } finally {
        fs.promises.mkdtemp = originalMkdtemp;
      }
    }

    const originalGetBuiltin = process.getBuiltinModule;
    process.getBuiltinModule = () => null;
    try {
      const noSqliteSync = knowledgeSqlitePayload(store);
      assert.equal(noSqliteSync.ok, false);
      assert.match(noSqliteSync.error, /node:sqlite/);
      const noSqliteAsync = await knowledgeSqlitePayloadAsync(store);
      assert.equal(noSqliteAsync.ok, false);
      assert.match(noSqliteAsync.error, /node:sqlite/);
      assert.equal(exportArtifact(store, { type: 'sql' }).ok, false);
      assert.equal((await exportArtifactAsync(store, { type: 'sql' })).ok, false);
    } finally {
      process.getBuiltinModule = originalGetBuiltin;
    }

    const missing = { root: path.join(root, 'no-such-store'), documents: () => [doc] };
    const unavailable = writeExportArtifacts(missing, { types: ['knowledge'], dest: 'x.json' });
    assert.equal(unavailable.ok, false);
    assert.match(unavailable.error, /记忆目录不可用/);
    const unavailableAsync = await writeExportArtifactsAsync(missing, { types: ['knowledge'], dest: 'x.json' });
    assert.equal(unavailableAsync.ok, false);
    assert.match(unavailableAsync.error, /记忆目录不可用/);
    assert.match(writeExportArtifacts(store, { types: ['pdf'] }).error, /types 只支持/);
    assert.match((await writeExportArtifactsAsync(store, { types: ['pdf'] })).error, /types 只支持/);
    assert.equal(writeExportArtifacts(store, { types: ['knowledge'], dest: '../escape.json' }).ok, false);
    const multiFile = writeExportArtifacts(store, { types: ['knowledge', 'sql'], dest: 'single.json' });
    assert.equal(multiFile.ok, false);
    assert.match(multiFile.error, /dest 必须是目录/);
    const multiFileAsync = await writeExportArtifactsAsync(store, { types: ['knowledge', 'sql'], dest: 'single.json' });
    assert.equal(multiFileAsync.ok, false);
    assert.match(multiFileAsync.error, /dest 必须是目录/);

    const defaultDest = writeExportArtifacts(store, { types: ['knowledge'], format: 'json' });
    assert.equal(defaultDest.ok, true);
    assert.equal(defaultDest.files.length, 1);
    assert.equal(path.dirname(defaultDest.files[0].path), path.join(root, 'exports'));
    assert.equal(fs.existsSync(defaultDest.files[0].path), true);
    assert.equal(writeExportArtifacts(store, { types: ['rag'] }).ok, false);
    assert.equal(writeKnowledgeExport(store, { dest: '../escape', format: 'json' }).ok, false);

    fs.mkdirSync(path.join(root, 'exports'), { recursive: true });
    fs.writeFileSync(path.join(root, 'exports', 'blocked'), 'not a directory');
    const blocked = writeExportArtifacts(store, { types: ['knowledge'], dest: 'blocked/x.json', format: 'json' });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /写导出文件失败/);
    const blockedAsync = await writeExportArtifactsAsync(store, { types: ['knowledge'], dest: 'blocked/y.json', format: 'json' });
    assert.equal(blockedAsync.ok, false);
    assert.match(blockedAsync.error, /写导出文件失败/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('RAG export reports missing, malformed and missing-shard indexes without leaking partial files', async () => {
  const root = tempRoot();
  try {
    const store = { root, documents: () => [] };
    const noManifestSync = ragIndexPayload(store);
    assert.equal(noManifestSync.ok, false);
    assert.match(noManifestSync.error, /RAG 索引还没建立/);
    const noManifestAsync = await ragIndexPayloadAsync(store);
    assert.equal(noManifestAsync.ok, false);
    assert.match(noManifestAsync.error, /RAG 索引还没建立/);

    const ragDir = path.join(root, 'rag');
    fs.mkdirSync(ragDir, { recursive: true });
    fs.writeFileSync(path.join(root, 'rag', 'manifest.json'), '{');
    assert.match(ragIndexPayload(store).error, /RAG 索引还没建立/);
    assert.match((await ragIndexPayloadAsync(store)).error, /RAG 索引还没建立/);

    fs.writeFileSync(path.join(root, 'rag', 'manifest.json'), JSON.stringify({
      version: 4, layout: 'sharded', dim: 2,
      shards: [{ file: '../escape.json' }, { file: 'missing.json' }, null],
    }));
    assert.match(ragIndexPayload(store).error, /RAG 索引还没建立/);
    assert.match((await ragIndexPayloadAsync(store)).error, /RAG 索引还没建立/);

    fs.writeFileSync(path.join(root, 'rag', 'manifest.json'), JSON.stringify({
      version: 4, layout: 'sharded', dim: 2,
      shards: [{ id: 's1', file: 'missing.json', docs: 0, hash: 'x' }],
    }));
    assert.match(ragIndexPayload(store).error, /RAG 索引还没建立/);
    assert.match((await ragIndexPayloadAsync(store)).error, /RAG 索引还没建立/);

    fs.writeFileSync(path.join(root, 'rag', 'manifest.json'), JSON.stringify({
      version: 4, layout: 'sharded', dim: 2, model: 'm', endpoint: 'http://e/v1', space: 'http://e/v1',
      built_at: 't', count: 0, considered: 0, truncated: 0, deduped: 0, shards: [],
    }));
    const emptySync = ragIndexPayload(store);
    assert.equal(emptySync.ok, true);
    assert.equal(emptySync.type, 'rag');
    assert.deepEqual(JSON.parse(emptySync.buffer.toString('utf8')).docs, {});
    const emptyAsync = await ragIndexPayloadAsync(store);
    assert.equal(emptyAsync.ok, true);
    assert.equal(emptyAsync.bytes, emptySync.bytes);

    const belowCap = ragIndexPayload(store, { maxBytes: 100 });
    assert.equal(belowCap.ok, false);
    assert.equal(belowCap.status, 413);
    const belowCapAsync = await ragIndexPayloadAsync(store, { maxBytes: 100 });
    assert.equal(belowCapAsync.ok, false);
    assert.equal(belowCapAsync.status, 413);

    let sourceCapError;
    try { ragIndexPayload(store, { maxBytes: 'bad' }); } catch (error) { sourceCapError = error; }
    assert.equal(sourceCapError, undefined, 'an invalid cap falls back to the default');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('user profile load normalizes malformed rows, caches by file signature and renders bounded output', () => {
  const root = tempRoot();
  try {
    assert.deepEqual(normalizeUserViewers(null), []);
    assert.deepEqual(normalizeUserViewers('x'), []);
    assert.deepEqual(normalizeUserViewers([1, ' a ', 'a', '', 'b', null]), ['a', 'b']);
    const manyViewers = Array.from({ length: 60 }, (_, index) => `v${index}`);
    assert.equal(normalizeUserViewers(manyViewers).length, 50);
    assert.equal(normalizeUserViewers(manyViewers)[49], 'v49');

    const shared = new UserProfile(root, { scope: 'shared' });
    assert.equal(shared.init(), shared);
    assert.deepEqual(JSON.parse(fs.readFileSync(shared.file, 'utf8')).entries, []);
    shared.init();
    fs.writeFileSync(shared.file, JSON.stringify({
      version: 1,
      updated_at: 7,
      entries: [
        null, 'x', { id: 3, text: 'x' }, { id: 'bad', text: '   ' },
        {
          id: 'u1', text: 'PREF', category: 'bogus', confidence: 5, verified: 'yes',
          source: 'someone', tags: ['a', 'a', '', 'b', 1, 'c', 'd', 'e', 'f', 'g'],
          status: 'weird', evidence: 7, created_at: 8, updated_at: 9,
          visibility: 'viewers', viewers: ['v1', 'v1', ''],
        },
      ],
    }));
    const loaded = shared.load();
    assert.equal(loaded.updated_at, '');
    assert.equal(loaded.entries.length, 1);
    const row = loaded.entries[0];
    assert.equal(row.category, 'preferences');
    assert.equal(row.confidence, 1);
    assert.equal(row.verified, false);
    assert.equal(row.source, 'model');
    assert.deepEqual(row.tags, ['a', 'b', '1', 'c', 'd', 'e']);
    assert.equal(row.status, 'active');
    assert.equal(row.evidence, '');
    assert.equal(row.created_at, '');
    assert.equal(row.updated_at, '');
    assert.equal(row.visibility, 'shared');
    assert.deepEqual(row.viewers, []);
    assert.equal(shared.load(), loaded);
    fs.writeFileSync(shared.file, JSON.stringify({
      version: 1,
      updated_at: 'now',
      entries: [{
        id: 'u2', text: 'SECOND', category: 'style', confidence: -5, verified: true,
        source: 'user', status: 'retired', visibility: 'shared',
      }],
    }));
    const reloaded = shared.load();
    assert.notEqual(reloaded, loaded);
    assert.equal(reloaded.updated_at, 'now');
    assert.equal(reloaded.entries[0].confidence, 0);
    assert.equal(reloaded.entries[0].category, 'style');
    assert.equal(reloaded.entries[0].source, 'user');
    assert.equal(reloaded.entries[0].status, 'retired');
    assert.equal(shared.list().length, 0);
    assert.equal(shared.list({ includeRetired: true }).length, 1);
    assert.equal(shared.list({ includeRetired: true, limit: 0 }).length, 1);
    assert.equal(shared.list({ includeRetired: true, limit: -1 }).length, 1);
    assert.equal(shared.list({ includeRetired: true, limit: 'x' }).length, 1);
    assert.equal(shared.list({ includeRetired: true, limit: 1 }).length, 1);
    assert.equal(shared.get('u2').text, 'SECOND');
    assert.equal(shared.get('missing'), null);
    assert.equal(shared.stats().count, 0);
    assert.equal(userProfileOf(root).entries.length, 1);
    assert.equal(userProfileOf(root).entries[0].status, 'retired');
    assert.deepEqual(new UserProfile(path.join(root, 'fresh')).load(), { version: 1, entries: [], updated_at: '' });

    const sessionRoot = path.join(root, 'sessions', 's_key');
    assert.equal(new UserProfile(sessionRoot).scope, 'session');
    assert.equal(new UserProfile(sessionRoot, { scope: 'shared' }).scope, 'shared');
    assert.equal(new UserProfile(sessionRoot, { scope: 'bogus' }).scope, 'session');
    assert.equal(new UserProfile(sessionRoot, 'session').scope, 'session');
    assert.equal(new UserProfile(sessionRoot, null).scope, 'session');
    assert.equal(new UserProfile(root).scope, 'shared');

    const session = new UserProfile(sessionRoot, { scope: 'session' });
    session.save({
      entries: [
        { id: 'a', text: 'A', category: 'style', confidence: 0.2, verified: false, updated_at: '2026-01-01', status: 'active' },
        { id: 'b', text: 'B', category: 'unknown', confidence: 0.9, verified: false, updated_at: '2026-01-01' },
        { id: 'c', text: 'C', category: 'preferences', confidence: 0.1, verified: true, updated_at: '2020-01-01' },
        { id: 'd', text: 'D', category: 'preferences', confidence: 0.5, verified: false, updated_at: '2026-01-01', visibility: 'viewers', viewers: ['x', 'x', ''] },
        { id: 'e', text: 'E', category: 'preferences', confidence: 0.5, verified: false, updated_at: '2026-01-01', status: 'retired' },
      ],
    });
    const reloadedSession = new UserProfile(sessionRoot, { scope: 'session' });
    assert.deepEqual(reloadedSession.list().map((entry) => entry.id), ['c', 'b', 'd', 'a']);
    assert.deepEqual(reloadedSession.list({ limit: 2 }).map((entry) => entry.id), ['c', 'b']);
    assert.deepEqual(reloadedSession.list({ includeRetired: true }).map((entry) => entry.id), ['c', 'b', 'd', 'e', 'a']);
    const stats = reloadedSession.stats();
    assert.equal(stats.count, 4);
    assert.equal(stats.verified, 1);
    assert.equal(stats.viewers, 1);
    assert.deepEqual(stats.categories, { preferences: 3, style: 1 });
    assert.equal(typeof stats.updated_at, 'string');
    const rendered = reloadedSession.render({ maxChars: 1000 });
    assert.ok(rendered.indexOf('C') < rendered.indexOf('B'));
    assert.match(rendered, /（模型推断，未确认）/);
    assert.equal(reloadedSession.render({ maxEntries: 1 }), '- [偏好] C');
    assert.match(reloadedSession.render({ maxChars: 5 }), /…（其余条目在 aim_user show）/);
    assert.equal(reloadedSession.render({ maxChars: 0 }), '');
    assert.ok(reloadedSession.render({ maxChars: -1 }).length > 0);
    assert.ok(reloadedSession.render(null).length > 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('user profile remember, merge, update, upsert and forget cover validation and clipping', () => {
  const root = tempRoot();
  try {
    const profile = new UserProfile(root, { scope: 'session' });
    assert.deepEqual(profile.remember('not-an-array'), { added: [], merged: [], rejected: 0 });
    const rejected = profile.remember([
      null,
      {},
      { text: '   ' },
      { text: 'x'.repeat(USER_PROFILE_LIMITS.maxText * 2 + 1) },
    ]);
    assert.equal(rejected.rejected, 4);
    assert.equal(rejected.added.length, 0);
    const longText = 'word '.repeat(80).trim();
    const first = profile.remember([{
      text: `  ${longText}  `, category: 'bogus', confidence: 1.7,
      tags: ['a', 'a', '', 'b', 1, 'c', 'd', 'e', 'f', 'g'], evidence: 9,
    }]);
    assert.equal(first.added.length, 1);
    const added = first.added[0];
    assert.equal(added.text.length, USER_PROFILE_LIMITS.maxText + 1);
    assert.equal(added.text.endsWith('…'), true);
    assert.equal(added.category, 'preferences');
    assert.equal(added.confidence, 1);
    assert.equal(added.verified, false);
    assert.equal(added.source, 'model');
    assert.deepEqual(added.tags, ['a', 'b', '1', 'c', 'd', 'e']);
    assert.equal(added.evidence, '');
    assert.equal(added.visibility, 'session');
    assert.deepEqual(added.viewers, []);

    assert.equal(profile.remember([{ text: 'x'.repeat(USER_PROFILE_LIMITS.maxText) }]).added[0].text.length, 300);
    const merged = profile.remember([{ text: longText, confidence: 0.5, tags: ['z'], evidence: 'ev' }]);
    assert.equal(merged.added.length, 0);
    assert.equal(merged.merged.length, 1);
    assert.equal(merged.merged[0].confidence, 1);
    assert.equal(merged.merged[0].evidence, 'ev');
    assert.deepEqual(merged.merged[0].tags, ['a', 'b', '1', 'c', 'd', 'e']);
    assert.equal(profile.remember([{ text: longText, evidence: '' }]).merged[0].evidence, 'ev');

    const userFact = profile.remember([{ text: 'User fact', verified: false }], { source: 'user' });
    assert.equal(userFact.added[0].verified, true);
    assert.equal(userFact.added[0].source, 'user');
    assert.equal(userFact.added[0].confidence, 0.9);
    assert.equal(profile.remember([{ text: 'self verified', verified: true }]).added[0].verified, true);
    const viewer = profile.remember([{ text: 'viewer only', visibility: 'viewers' }], { viewers: ['r1'] });
    assert.equal(viewer.added[0].visibility, 'viewers');
    assert.deepEqual(viewer.added[0].viewers, ['r1']);
    const downgraded = profile.remember([{ text: 'no audience', visibility: 'viewers', viewers: [] }]);
    assert.equal(downgraded.added[0].visibility, 'session');
    assert.deepEqual(downgraded.added[0].viewers, []);
    const mergedVisibility = profile.remember([{ text: 'viewer only', visibility: 'session' }]);
    assert.equal(mergedVisibility.merged[0].visibility, 'session');
    assert.deepEqual(mergedVisibility.merged[0].viewers, []);

    const sharedRoot = path.join(root, 'shared-scope');
    const shared = new UserProfile(sharedRoot, { scope: 'shared' });
    const sharedRow = shared.remember([{ text: 'shared fact', visibility: 'viewers', viewers: ['x'] }]).added[0];
    assert.equal(sharedRow.visibility, 'shared');
    assert.deepEqual(sharedRow.viewers, []);

    const upsertRoot = path.join(root, 'upsert-scope');
    const upsertProfile = new UserProfile(upsertRoot, { scope: 'session' });
    assert.equal(upsertProfile.upsertEntry(null), null);
    assert.equal(upsertProfile.upsertEntry({ id: 'x' }), null);
    assert.equal(upsertProfile.upsertEntry({ id: 'x', text: '   ' }), null);
    const inserted = upsertProfile.upsertEntry({
      id: 'u_fixed', text: 'upserted', category: 'style', confidence: 2, verified: true,
      source: 'user', tags: ['a'], status: 'active', visibility: 'viewers', viewers: ['r3', 'r3', ''],
    });
    assert.equal(inserted.id, 'u_fixed');
    assert.equal(inserted.confidence, 1);
    assert.equal(inserted.visibility, 'viewers');
    assert.deepEqual(inserted.viewers, ['r3']);
    const replaced = upsertProfile.upsertEntry({ id: 'u_fixed', text: 'replaced', category: 'bogus' });
    assert.equal(replaced.text, 'replaced');
    assert.equal(replaced.confidence, 0.5);
    assert.equal(replaced.category, 'preferences');
    assert.equal(replaced.verified, false);
    assert.equal(replaced.source, 'model');
    assert.equal(replaced.visibility, 'session');
    assert.equal(upsertProfile.list().length, 1);

    assert.equal(profile.update('missing', { text: 'x' }), null);
    const updateTarget = added.id;
    assert.equal(profile.update(updateTarget, { text: '   ' }).text, added.text);
    const updated = profile.update(updateTarget, {
      text: 'new text', category: 'style', confidence: '0.333', verified: true,
      status: 'retired', visibility: 'viewers', viewers: ['r2', ''],
    });
    assert.equal(updated.text, 'new text');
    assert.equal(updated.category, 'style');
    assert.equal(updated.confidence, 0.33);
    assert.equal(updated.verified, true);
    assert.equal(updated.source, 'user');
    assert.equal(updated.status, 'retired');
    assert.equal(updated.visibility, 'viewers');
    assert.deepEqual(updated.viewers, ['r2']);
    const unchanged = profile.update(updateTarget, {
      confidence: 'bad', category: 'nope', verified: false, status: 'weird',
    });
    assert.equal(unchanged.confidence, 0.33);
    assert.equal(unchanged.category, 'preferences');
    assert.equal(unchanged.verified, false);
    assert.equal(unchanged.source, 'model');
    assert.equal(unchanged.status, 'retired');
    const back = profile.update(updateTarget, { status: 'active', visibility: 'viewers', viewers: [] });
    assert.equal(back.status, 'active');
    assert.equal(back.visibility, 'session');
    assert.deepEqual(back.viewers, []);
    assert.equal(profile.forget(updateTarget), true);
    assert.equal(profile.forget(updateTarget), false);

    const duplicateRoot = tempRoot();
    try {
      const duplicate = new UserProfile(duplicateRoot, { scope: 'session' });
      const rows = Array.from({ length: USER_PROFILE_LIMITS.maxEntries + 2 }, (_, index) => ({
        id: 'dup', text: `dup ${index}`, category: 'preferences', confidence: 0.5,
        verified: true, source: 'user', tags: [], status: 'active', evidence: '',
        created_at: '', updated_at: '', visibility: 'session', viewers: [],
      }));
      duplicate.save({ entries: rows });
      assert.equal(duplicate.upsertEntry({ id: 'dup', text: 'updated duplicate' }), null);
    } finally {
      fs.rmSync(duplicateRoot, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('user layer list, render, stats, resolve and visibility moves cover all scopes', () => {
  const root = tempRoot();
  try {
    const shared = new UserProfile(path.join(root, 'shared-root'), { scope: 'shared' });
    shared.remember([{ text: 'shared rule', category: 'style', verified: true }], { source: 'user' });
    const sessionRoot = path.join(root, 'sessions', 's_own');
    const session = new UserProfile(sessionRoot, { scope: 'session' });
    session.remember([
      { text: 'private own', category: 'preferences' },
      { text: 'viewer own', category: 'style', visibility: 'viewers', viewers: ['s_other', 'reader-id'] },
    ], { source: 'user' });
    session.remember([{ text: 'model guess', category: 'goals' }]);
    const otherRoot = path.join(root, 'sessions', 's_other');
    const other = new UserProfile(otherRoot, { scope: 'session' });
    other.remember([{ text: 'granted to reader', category: 'habits', visibility: 'viewers', viewers: ['s_own', 'reader-id'] }], { source: 'user' });
    const hiddenRoot = path.join(root, 'sessions', 's_hidden');
    const hidden = new UserProfile(hiddenRoot, { scope: 'session' });
    hidden.remember([{ text: 'hidden row', category: 'boundaries', visibility: 'viewers', viewers: ['another-key'] }], { source: 'user' });
    const extraProfiles = [
      { profile: other, key: 'k_other', sessionId: 'sid-other', label: 'Other' },
      { profile: hidden, key: 'k_hidden' },
      { profile: null },
    ];

    const rows = listUserLayer(shared, session, {
      extraProfiles, readerKey: 's_own', readerSessionId: 'reader-id', includeRetired: true, limit: 50,
    });
    assert.equal(rows.length, 5);
    const byText = new Map(rows.map((row) => [row.text, row]));
    assert.equal(byText.get('hidden row'), undefined);
    assert.equal(byText.get('private own').scope, 'session');
    assert.equal(byText.get('private own').storageScope, 'session');
    assert.equal(byText.get('private own').ownerKey, 's_own');
    assert.equal(byText.get('private own').foreign, false);
    assert.equal(byText.get('private own').readOnly, false);
    assert.equal(byText.get('viewer own').scope, 'viewers');
    assert.equal(byText.get('granted to reader').scope, 'viewers');
    assert.equal(byText.get('granted to reader').storageScope, 'session');
    assert.equal(byText.get('granted to reader').ownerKey, 'k_other');
    assert.equal(byText.get('granted to reader').ownerSessionId, 'sid-other');
    assert.equal(byText.get('granted to reader').ownerLabel, 'Other');
    assert.equal(byText.get('granted to reader').foreign, true);
    assert.equal(byText.get('granted to reader').readOnly, true);
    assert.equal(byText.get('shared rule').scope, 'shared');
    assert.equal(byText.get('shared rule').storageScope, 'shared');
    assert.equal(byText.get('shared rule').foreign, false);
    assert.deepEqual(listUserLayer(null, null), []);
    assert.equal(listUserLayer(shared, session).length, 4);
    assert.equal(listUserLayer(shared, session, { limit: 0 }).length, 4);
    assert.equal(listUserLayer(shared, session, { limit: 1 }).length, 2);
    assert.equal(listUserLayer(shared, session, {
      extraProfiles, readerKey: 's_own', readerSessionId: '', limit: 50,
    }).some((row) => row.text === 'granted to reader'), true);
    assert.equal(listUserLayer(shared, session, {
      extraProfiles, readerKey: '', readerSessionId: 'reader-id', limit: 50,
    }).some((row) => row.text === 'granted to reader'), true);
    assert.equal(listUserLayer(shared, session, {
      extraProfiles, readerKey: '', readerSessionId: '', limit: 50,
    }).some((row) => row.text === 'granted to reader'), false);

    const allProfiles = {
      shared, session, extraProfiles, readerKey: 's_own', readerSessionId: 'reader-id',
    };
    const allRows = listAllUserLayer(allProfiles, { limit: 50 });
    assert.equal(allRows.length, 6);
    const allByText = new Map(allRows.map((row) => [row.text, row]));
    assert.equal(allByText.get('hidden row').foreign, true);
    assert.equal(allByText.get('hidden row').readOnly, true);
    assert.equal(allByText.get('hidden row').scope, 'viewers');
    assert.equal(allByText.get('viewer own').scope, 'viewers');
    assert.equal(listAllUserLayer({ shared: null, session: null }).length, 0);
    assert.equal(listAllUserLayer(allProfiles, { limit: 1 }).length, 4);
    assert.equal(listAllUserLayer(allProfiles, { limit: 0 }).length, 6);

    const rendered = renderUserLayer(shared, session, {
      extraProfiles, readerKey: 's_own', readerSessionId: 'reader-id', maxChars: 4000,
    });
    assert.match(rendered, /- \[本对话\/偏好\] private own/);
    assert.match(rendered, /- \[本对话\/目标\] model guess（模型推断，未确认）/);
    assert.match(rendered, /- \[指定共享\/表达风格\] viewer own/);
    assert.match(rendered, /- \[指定共享\/习惯\] granted to reader/);
    assert.match(rendered, /- \[共享\/表达风格\] shared rule/);
    assert.doesNotMatch(rendered, /hidden row/);
    assert.equal(renderUserLayer(null, null), '');
    assert.equal(renderUserLayer(shared, session, {
      extraProfiles, readerKey: 's_own', readerSessionId: 'reader-id', maxChars: 0,
    }), '');
    assert.match(renderUserLayer(shared, session, {
      extraProfiles, readerKey: 's_own', readerSessionId: 'reader-id', maxChars: 5,
    }), /…（其余条目在 aim_user show）/);
    assert.ok(renderUserLayer(shared, session, {
      extraProfiles, readerKey: 's_own', readerSessionId: 'reader-id', maxEntries: 1,
    }).split('\n').length < rendered.split('\n').length);
    assert.ok(renderUserLayer(shared, session, {
      extraProfiles, readerKey: 's_own', readerSessionId: 'reader-id', maxChars: -1,
    }).length > 0);
    assert.ok(renderUserLayer(shared, session, null).length > 0);

    const stats = userLayerStats(shared, session, {
      extraProfiles, readerKey: 's_own', readerSessionId: 'reader-id', limit: 50,
    });
    assert.equal(stats.count, 5);
    assert.equal(stats.verified, 4);
    assert.equal(stats.viewers, 2);
    assert.equal(stats.foreign, 1);
    assert.equal(stats.other, 0);
    assert.deepEqual(stats.categories, { preferences: 1, goals: 1, style: 2, habits: 1 });
    assert.equal(stats.session.count, 2);
    assert.equal(stats.session.verified, 1);
    assert.deepEqual(stats.session.categories, { preferences: 1, goals: 1 });
    assert.equal(stats.session.updated_at, session.stats().updated_at);
    assert.deepEqual(stats.shared, shared.stats());
    const statsAll = userLayerStats(shared, session, {
      extraProfiles, readerKey: 's_own', readerSessionId: 'reader-id', limit: 50, all: true,
    });
    assert.equal(statsAll.count, 6);
    assert.equal(statsAll.verified, 5);
    assert.equal(statsAll.viewers, 3);
    assert.equal(statsAll.foreign, 2);
    assert.equal(statsAll.other, 0);
    const emptyStats = userLayerStats(null, null);
    assert.equal(emptyStats.count, 0);
    assert.equal(emptyStats.updated_at, '');
    assert.deepEqual(emptyStats.categories, {});
    assert.equal(emptyStats.shared.count, 0);
    assert.equal(emptyStats.session.count, 0);

    const key = sessionKey('session-abc');
    const keyProfile = new UserProfile(path.join(root, 'sessions', key), { scope: 'session' });
    keyProfile.remember([{ text: 'own key row' }], { source: 'user' });
    other.remember([{ text: 'other session row' }], { source: 'user' });
    const scopes = {
      sessionStore: (sessionKeyValue) => ({ root: path.join(root, 'sessions', sessionKeyValue) }),
      readMeta: (sessionKeyValue) => (sessionKeyValue === key ? { session_id: 'actual-session' } : null),
      resolve: (raw) => (raw === 'conv-raw' ? { key: 'conv-resolved' } : null),
      listSessions: () => [
        { key, sessionId: 'actual-session', name: 'Own' },
        { key: 's_other', sessionId: 'sid-other', label: 'Other Label' },
        { key: 's_missing', sessionId: 'sid-missing' },
        { key: '' },
      ],
    };
    const byKey = resolveUserProfiles(scopes, root, key);
    assert.equal(byKey.shared.scope, 'shared');
    assert.equal(byKey.session.scope, 'session');
    assert.equal(byKey.session.root, path.join(root, 'sessions', key));
    assert.equal(byKey.readerKey, key);
    assert.equal(byKey.readerSessionId, 'actual-session');
    assert.deepEqual(byKey.extraProfiles.map((entry) => entry.key), ['s_other']);
    assert.equal(byKey.extraProfiles[0].sessionId, 'sid-other');
    assert.equal(byKey.extraProfiles[0].label, 'Other Label');
    const raw = resolveUserProfiles(scopes, root, 'conv-raw');
    assert.equal(raw.readerKey, 'conv-resolved');
    assert.equal(raw.readerSessionId, 'conv-raw');
    assert.equal(raw.session.root, path.join(root, 'sessions', 'conv-resolved'));
    const blank = resolveUserProfiles(scopes, root, '   ');
    assert.equal(blank.readerKey, '');
    assert.equal(blank.session, null);
    assert.deepEqual(blank.extraProfiles.map((entry) => entry.key).sort(), ['s_other', key].sort());
    const fallbackKey = sessionKey('conv-raw2');
    const fallbackScopes = {
      sessionStore: (sessionKeyValue) => ({ root: path.join(root, 'sessions', sessionKeyValue) }),
      readMeta: () => null,
      resolve: () => null,
      listSessions: () => [],
    };
    const fallback = resolveUserProfiles(fallbackScopes, root, 'conv-raw2');
    assert.equal(fallback.readerKey, fallbackKey);
    assert.equal(fallback.readerSessionId, 'conv-raw2');
    assert.equal(fallback.session.root, path.join(root, 'sessions', fallbackKey));
    const withoutStore = resolveUserProfiles({ readMeta: () => ({ session_id: 'sid' }) }, root, key);
    assert.equal(withoutStore.session, null);
    assert.equal(withoutStore.readerKey, key);
    assert.equal(withoutStore.readerSessionId, 'sid');
    const nothing = resolveUserProfiles(null, root, '');
    assert.equal(nothing.readerKey, '');
    assert.equal(nothing.session, null);
    assert.deepEqual(nothing.extraProfiles, []);

    const privateRow = session.remember([{ text: 'private start', category: 'preferences' }], { source: 'user' }).added[0];
    const sharedRow = shared.remember([{ text: 'shared start', category: 'style' }], { source: 'user' }).added[0];
    const profiles = { shared, session, readerKey: 's_own', readerSessionId: 's_own' };
    assert.equal(setUserEntryVisibility(null, 'x', 'shared').ok, false);
    assert.match(setUserEntryVisibility(profiles, 'u_missing', 'shared').error, /用户层没有条目/);
    const toShared = setUserEntryVisibility(profiles, privateRow.id, 'shared');
    assert.equal(toShared.ok, true);
    assert.equal(toShared.scope, 'shared');
    assert.equal(shared.get(privateRow.id).text, 'private start');
    assert.equal(session.get(privateRow.id), null);
    const backToSession = setUserEntryVisibility(profiles, privateRow.id, 'session');
    assert.equal(backToSession.ok, true);
    assert.equal(backToSession.scope, 'session');
    assert.equal(session.get(privateRow.id).visibility, 'session');
    assert.equal(shared.get(privateRow.id), null);
    const noAudience = setUserEntryVisibility(profiles, privateRow.id, 'viewers', ['s_own', '']);
    assert.equal(noAudience.ok, false);
    assert.match(noAudience.error, /至少需要一个其他对话/);
    const toViewers = setUserEntryVisibility(profiles, privateRow.id, 'viewers', ['r1', 'r1', '']);
    assert.equal(toViewers.ok, true);
    assert.equal(toViewers.scope, 'viewers');
    assert.deepEqual(session.get(privateRow.id).viewers, ['r1']);
    const sharedToViewers = setUserEntryVisibility(profiles, sharedRow.id, 'viewers', ['s_own', 'r2']);
    assert.equal(sharedToViewers.ok, true);
    assert.equal(sharedToViewers.scope, 'viewers');
    assert.equal(shared.get(sharedRow.id), null);
    assert.deepEqual(session.get(sharedRow.id).viewers, ['r2']);
    const sharedToSession = setUserEntryVisibility(profiles, sharedRow.id, 'session');
    assert.equal(sharedToSession.ok, true);
    assert.equal(sharedToSession.scope, 'session');
    assert.deepEqual(session.get(sharedRow.id).viewers, []);
    const noShared = setUserEntryVisibility({ session, readerKey: 's_own', readerSessionId: 's_own' }, sharedRow.id, 'shared');
    assert.equal(noShared.ok, false);
    assert.match(noShared.error, /共享用户层不可用/);
    const onlyShared = new UserProfile(path.join(root, 'shared-only'), { scope: 'shared' });
    const onlySharedRow = onlyShared.remember([{ text: 'only shared' }], { source: 'user' }).added[0];
    const noSession = setUserEntryVisibility({ shared: onlyShared }, onlySharedRow.id, 'session');
    assert.equal(noSession.ok, false);
    assert.match(noSession.error, /当前对话不可用/);
    assert.equal(setUserEntryVisibility({ shared: onlyShared }, onlySharedRow.id, 'viewers', ['x']).ok, false);
    const unknownVisibility = setUserEntryVisibility({ shared: onlyShared, session }, onlySharedRow.id, 'bogus');
    assert.equal(unknownVisibility.ok, true);
    assert.equal(unknownVisibility.scope, 'session');
    const both = new UserProfile(path.join(root, 'both-root'), { scope: 'shared' });
    const bothRow = both.remember([{ text: 'both copy' }], { source: 'user' }).added[0];
    const bothSession = new UserProfile(path.join(root, 'both-session'), { scope: 'session' });
    bothSession.save({ entries: [{ ...bothRow, visibility: 'viewers', viewers: ['x'] }] });
    const retried = setUserEntryVisibility({ shared: both, session: bothSession }, bothRow.id, 'shared');
    assert.equal(retried.ok, true);
    assert.equal(bothSession.get(bothRow.id), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function writeRagShard(root, file, docs) {
  fs.mkdirSync(path.join(root, 'rag'), { recursive: true });
  fs.writeFileSync(path.join(root, 'rag', file), JSON.stringify({ id: 'main', version: 4, docs }));
}

function writeRagManifest(root, manifest) {
  fs.mkdirSync(path.join(root, 'rag'), { recursive: true });
  fs.writeFileSync(path.join(root, 'rag', 'manifest.json'), JSON.stringify(manifest));
}

function ragContextOf(doc) {
  const bits = [`分类=${doc.category || '未分类'}`];
  if (Array.isArray(doc.tags) && doc.tags.length > 0) bits.push(`标签=${doc.tags.join(',')}`);
  bits.push(`来源=${doc.source || 'unknown'}`);
  return `[${bits.join('；')}]`;
}

function ragEmbedHash(doc) {
  return textHash(`${ragContextOf(doc)}\n${doc.text}`);
}

function ragEntryFor(doc, vector) {
  return {
    hash: textHash(doc.text),
    embed_hash: ragEmbedHash(doc),
    vector,
    text: doc.text,
    category: doc.category,
    source: doc.source,
  };
}

test('RAG readiness, manifest validation, stats and index readers handle malformed and metadata-only indexes', async () => {
  const root = tempRoot();
  try {
    assert.equal(ragManifestPath(root), path.join(root, 'rag', 'manifest.json'));
    const defaultStatus = ragModeStatus();
    assert.equal(defaultStatus.ready, false);
    assert.equal(defaultStatus.mode, 'hybrid');
    assert.equal(defaultStatus.missing.length, 4);
    const local = ragModeStatus({ externalEmbedModel: 'em', externalRerankModel: 'rm' }, 'local');
    assert.deepEqual(local, { ready: true, mode: 'local', embedModel: 'em', rerankModel: 'rm', missing: [] });
    const invalidMode = ragModeStatus({}, 'weird');
    assert.equal(invalidMode.mode, 'hybrid');
    assert.equal(invalidMode.ready, false);
    const embedOnly = ragModeStatus({
      externalEmbedModel: 'em', externalEmbedBaseUrl: 'eb', externalRerankModel: '', externalRerankBaseUrl: '',
    }, 'embedding');
    assert.equal(embedOnly.ready, true);
    assert.deepEqual(embedOnly.missing, []);
    const missingEmbed = ragModeStatus({
      externalEmbedModel: ' ', externalEmbedBaseUrl: ' ', externalRerankModel: 'rm', externalRerankBaseUrl: 'rb',
    }, 'embedding');
    assert.deepEqual(missingEmbed.missing, ['Embedding 模型（externalEmbedModel）', 'Embedding 服务地址（externalEmbedBaseUrl）']);
    const auto = ragModeStatus({ externalEmbedModel: 'em', externalEmbedBaseUrl: 'eb' }, 'auto');
    assert.deepEqual(auto.missing, ['Rerank 模型（externalRerankModel）', 'Rerank 服务地址（externalRerankBaseUrl）']);
    const configured = ragModeStatus({
      externalEmbedModel: 'em', externalEmbedBaseUrl: 'eb', externalRerankModel: 'rm', externalRerankBaseUrl: 'rb',
    }, 'hybrid');
    assert.equal(configured.ready, true);
    assert.equal(ragModelStatus({}).ready, false);
    assert.equal(textHash(null), textHash(''));
    assert.notEqual(textHash('a'), textHash('b'));

    assert.deepEqual(ragStats(root), {
      built: false, docs: 0, considered: 0, truncated: 0, deduped: 0, dim: 0,
      model: '', endpoint: '', built_at: '', shards: 0, layout: '',
    });
    assert.equal(readRagIndex(root), null);
    assert.equal(await readRagIndexAsync(root), null);

    const ragDir = path.join(root, 'rag');
    fs.mkdirSync(ragDir, { recursive: true });
    const manifestPath = path.join(ragDir, 'manifest.json');
    const base = { version: 4, seq: 1, layout: 'sharded', dim: 3, shards: [] };
    for (const bad of [
      { version: 2 }, { layout: 'single' }, { shards: {} }, { dim: 0 },
      { shards: [null] }, { shards: [{ file: '../escape.json' }] },
    ]) {
      fs.writeFileSync(manifestPath, JSON.stringify({ ...base, ...bad }));
      assert.equal(ragStats(root).built, false, JSON.stringify(bad));
      assert.equal(readRagIndex(root), null, JSON.stringify(bad));
    }
    fs.writeFileSync(manifestPath, '{');
    assert.equal(ragStats(root).built, false);
    assert.equal(readRagIndex(root), null);
    assert.equal(await readRagIndexAsync(root), null);

    const docs = {
      d_good: { hash: 'old', embed_hash: 'x', vector: [1, 2], text: 'good' },
      d_empty: { vector: [], text: 'empty' },
      d_chunk: { chunks: [{ vector: [1, 2] }] },
      d_bad: 'nope',
    };
    writeRagShard(root, 'shard-main.json', docs);
    fs.writeFileSync(manifestPath, JSON.stringify({
      version: 3, layout: 'sharded', dim: 2, model: 7, endpoint: [], built_at: null,
      shards: [{ id: 'main', file: 'shard-main.json', docs: 4, hash: 'h' }],
    }));
    assert.deepEqual(ragStats(root), {
      built: true, docs: 0, considered: 0, truncated: 0, deduped: 0, dim: 2,
      model: '', endpoint: '', space: '', built_at: '', shards: 1, layout: 'sharded',
    });
    const syncIndex = readRagIndex(root);
    assert.equal(syncIndex.model, '');
    assert.equal(syncIndex.endpoint, '');
    assert.equal(syncIndex.space, '');
    assert.equal(syncIndex.built_at, '');
    assert.equal(syncIndex.dim, 2);
    assert.deepEqual(Object.keys(syncIndex.docs), ['d_good', 'd_chunk']);
    const asyncIndex = await readRagIndexAsync(root);
    assert.deepEqual(Object.keys(asyncIndex.docs), ['d_good', 'd_chunk']);
    assert.equal(asyncIndex.dim, 2);

    fs.writeFileSync(manifestPath, JSON.stringify({
      version: 4, layout: 'sharded', dim: 2, count: 5, deduped: 2, truncated: 1,
      shards: [{ file: 'shard-main.json' }],
    }));
    assert.equal(ragStats(root).considered, 8);
    fs.writeFileSync(manifestPath, JSON.stringify({
      version: 4, layout: 'sharded', dim: 2, count: 5, deduped: 2, truncated: 1, considered: 'bad',
      shards: [{ file: 'shard-main.json' }],
    }));
    assert.equal(ragStats(root).considered, 8);
    fs.writeFileSync(manifestPath, JSON.stringify({
      version: 4, layout: 'sharded', dim: 2, shards: [{ file: 'missing.json' }],
    }));
    assert.equal(ragStats(root).built, false);
    assert.equal(readRagIndex(root), null);
    assert.equal(await readRagIndexAsync(root), null);

    assert.equal(resolveRagShardPath(root, 'shard-main.json'), fs.realpathSync(path.join(ragDir, 'shard-main.json')));
    assert.equal(resolveRagShardPath(root, 'missing.json'), null);
    assert.equal(resolveRagShardPath(root, '../outside.json'), null);
    assert.equal(resolveRagShardPath(root, path.join(ragDir, 'shard-main.json')), null);

    assert.equal(sameEmbeddingSpace(null, { model: 'm' }), false);
    assert.equal(sameEmbeddingSpace({ model: 'm' }, null), false);
    assert.equal(sameEmbeddingSpace({ model: 'a' }, { model: 'b' }), false);
    assert.equal(sameEmbeddingSpace({ model: 'm', space: 's', endpoint: 'e' }, { model: 'm', space: 's', endpoint: 'other' }), true);
    assert.equal(sameEmbeddingSpace({ model: 'm', space: 's1' }, { model: 'm', space: 's2' }), false);
    assert.equal(sameEmbeddingSpace({ model: 'm', endpoint: 'http://a' }, { model: 'm', endpoint: 'http://a' }), true);
    assert.equal(sameEmbeddingSpace({ model: 'm', endpoint: 'http://a' }, { model: 'm', endpoint: 'http://b' }), false);
    assert.equal(sameEmbeddingSpace({ model: 'm', endpoint: 'http://127.0.0.1:9/v1' }, {
      model: 'm', space: 'local:m', endpoint: 'http://other',
    }), true);
    assert.equal(sameEmbeddingSpace({ model: 'm', endpoint: 'local:x' }, {
      model: 'm', space: 'local:m', endpoint: 'http://remote',
    }), true);

    const localId = embeddingIdentity(localExternal({ embedModel: 'em' }));
    assert.equal(localId.model, 'em');
    assert.equal(localId.space, 'local:em');
    assert.match(localId.endpoint, /\/v1$/);
    const cloudId = embeddingIdentity(normalizeExternal({ baseUrl: 'https://api.example.test/v1' }));
    assert.equal(cloudId.model, 'local');
    assert.equal(cloudId.space, 'https://api.example.test/v1');
    assert.equal(cloudId.endpoint, 'https://api.example.test/v1');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('RAG builds cover empty corpora, exact dedupe, inconsistent dimensions and stale commits', async () => {
  const emptyRoot = tempRoot();
  const dedupeRoot = tempRoot();
  const mixedRoot = tempRoot();
  const staleRoot = tempRoot();
  try {
    let calls = 0;
    const empty = await buildRagIndex({ root: emptyRoot, documents: () => [] }, normalizeExternal({ baseUrl: 'http://model.test:9' }), {
      maxDocs: 0,
      fetchImpl: async () => { calls += 1; throw new Error('an empty corpus must not be embedded'); },
    });
    assert.equal(empty.ok, true);
    assert.equal(empty.indexed, 0);
    assert.equal(empty.embedded, 0);
    assert.equal(empty.embedded_chunks, 0);
    assert.equal(empty.dim, 0);
    assert.equal(empty.shards, 0);
    assert.equal(empty.considered, 0);
    assert.equal(empty.truncated, 0);
    assert.equal(empty.maxDocs, 500);
    assert.equal(empty.changed, false);
    assert.equal(calls, 0);
    assert.equal(fs.existsSync(ragManifestPath(emptyRoot)), true);

    const docs = [
      { doc_id: 'k1', text: 'same text', category: 'ui_facts', source: 'user', updated_at: '2026-01-02' },
      { doc_id: 'k2', text: 'same text', category: 'ui_facts', source: 'user', updated_at: '2026-01-01' },
      { doc_id: 'k3', text: 'same text', category: 'errors_fixes', source: 'user', updated_at: '2026-01-01' },
    ];
    const allOne = async (url, init) => {
      const body = JSON.parse(init.body);
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return new Response(JSON.stringify({ data: inputs.map(() => ({ embedding: [1, 0, 0] })) }), { status: 200 });
    };
    const deduped = await buildRagIndex({ root: dedupeRoot, documents: () => docs }, normalizeExternal({ baseUrl: 'http://model.test:9' }), {
      fetchImpl: allOne,
    });
    assert.equal(deduped.ok, true);
    assert.equal(deduped.indexed, 2);
    assert.equal(deduped.deduped, 1);
    assert.equal(deduped.duplicates.length, 1);
    assert.equal(deduped.duplicates[0].doc_id, 'k2');
    assert.equal(deduped.duplicates[0].duplicate_of, 'k1');
    assert.equal(deduped.duplicates[0].similarity, 1);
    assert.equal(deduped.embedded, 3);
    assert.deepEqual(Object.keys(readRagIndex(dedupeRoot).docs), ['k1', 'k3']);

    const mixedDocs = [
      { doc_id: 'a', text: 'alpha', category: 'ui_facts', source: 'agent' },
      { doc_id: 'b', text: 'beta', category: 'errors_fixes', source: 'agent' },
    ];
    const mixed = await buildRagIndex({ root: mixedRoot, documents: () => mixedDocs }, normalizeExternal({ baseUrl: 'http://model.test:9' }), {
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body);
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        return new Response(JSON.stringify({
          data: inputs.map((_, index) => ({ embedding: index === 0 ? [1, 0, 0] : [1, 0, 0, 0] })),
        }), { status: 200 });
      },
    });
    assert.equal(mixed.ok, false);
    assert.match(mixed.error, /嵌入维度不一致/);
    assert.equal(mixed.indexed, 2);
    assert.equal(mixed.pending, 2);
    assert.equal(readRagIndex(mixedRoot), null);

    const staleDocs = [{ doc_id: 'a', text: 'alpha', category: 'ui_facts', source: 'agent' }];
    const stale = await buildRagIndex({ root: staleRoot, documents: () => staleDocs }, normalizeExternal({ baseUrl: 'http://model.test:9' }), {
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body);
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        writeRagManifest(staleRoot, {
          version: 4, seq: 2, layout: 'sharded', dim: 1, model: 'other', endpoint: 'http://other/v1',
          space: 'http://other/v1', built_at: 'later', count: 0, considered: 0, shards: [],
        });
        return new Response(JSON.stringify({ data: inputs.map(() => ({ embedding: [1] })) }), { status: 200 });
      },
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.stale, true);
    assert.equal(stale.changed, false);
    assert.equal(stale.docs, 0);
    assert.equal(stale.dim, 0);
    assert.equal(stale.shards, 0);
    assert.match(stale.error, /已被另一个进程更新/);
  } finally {
    fs.rmSync(emptyRoot, { recursive: true, force: true });
    fs.rmSync(dedupeRoot, { recursive: true, force: true });
    fs.rmSync(mixedRoot, { recursive: true, force: true });
    fs.rmSync(staleRoot, { recursive: true, force: true });
  }
});

test('ragCandidates rejects incompatible queries and skips stale, missing and filtered documents', () => {
  const root = tempRoot();
  const badRoot = tempRoot();
  try {
    const docs = [
      { doc_id: 'd_ok', text: 'alpha', category: 'ui_facts', source: 'user', tags: ['t1'] },
      { doc_id: 'd_other', text: 'beta', category: 'errors_fixes', source: 'agent', tags: ['t2'] },
      { doc_id: 'd_stale', text: 'stale', category: 'ui_facts', source: 'user' },
      { doc_id: 'd_stale_hash', text: 'stalehash', category: 'ui_facts', source: 'user' },
      { doc_id: 'd_novec', text: 'novec', category: 'ui_facts', source: 'user' },
      { doc_id: 'd_filtered', text: 'filtered', category: 'errors_fixes', source: 'user', tags: ['t1'] },
    ];
    const store = { root, documents: () => docs };
    assert.deepEqual(ragCandidates(store, [1, 0, 0]), { ok: false, reason: 'no-index', candidates: [] });
    const entries = {
      d_ok: ragEntryFor(docs[0], [1, 0, 0]),
      d_other: ragEntryFor(docs[1], [0, 1, 0]),
      d_stale: { ...ragEntryFor(docs[2], [1, 0, 0]), embed_hash: 'wrong' },
      d_stale_hash: { ...ragEntryFor(docs[3], [1, 0, 0]), embed_hash: undefined, hash: 'wrong' },
      d_novec: { hash: textHash('novec'), embed_hash: ragEmbedHash(docs[4]), vector: [], text: 'novec' },
      d_missing: ragEntryFor({ text: 'missing', category: 'ui_facts', source: 'user' }, [1, 0, 0]),
      d_filtered: ragEntryFor(docs[5], [0, 0, 1]),
    };
    writeRagShard(root, 'shard-main.json', entries);
    writeRagManifest(root, {
      version: 4, seq: 1, layout: 'sharded', model: 'm', endpoint: 'http://e/v1', space: 'http://e/v1',
      dim: 3, built_at: 't', count: Object.keys(entries).length, considered: Object.keys(entries).length,
      truncated: 0, deduped: 0, shards: [{ id: 'main', file: 'shard-main.json', docs: Object.keys(entries).length, hash: 'h' }],
    });
    const storeWithMap = { ...store, documentsById: () => new Map(docs.map((doc) => [doc.doc_id, doc])) };

    assert.equal(ragCandidates(storeWithMap, []).reason, 'empty-query');
    const dimMismatch = ragCandidates(storeWithMap, [1, 0]);
    assert.equal(dimMismatch.ok, false);
    assert.equal(dimMismatch.reason, 'dim-mismatch');
    assert.equal(dimMismatch.indexDim, 3);
    assert.equal(dimMismatch.queryDim, 2);
    assert.equal(dimMismatch.indexModel, 'm');
    assert.equal(dimMismatch.indexEndpoint, 'http://e/v1');
    assert.deepEqual(dimMismatch.candidates, []);
    const modelMismatch = ragCandidates(storeWithMap, [1, 0, 0], { model: 'other' });
    assert.equal(modelMismatch.reason, 'model-mismatch');
    assert.equal(modelMismatch.indexModel, 'm');
    assert.equal(modelMismatch.currentModel, 'other');
    const endpointMismatch = ragCandidates(storeWithMap, [1, 0, 0], { model: 'm', endpoint: 'http://other/v1' });
    assert.equal(endpointMismatch.reason, 'endpoint-mismatch');
    assert.equal(endpointMismatch.indexEndpoint, 'http://e/v1');
    assert.equal(endpointMismatch.currentEndpoint, 'http://other/v1');

    const matched = ragCandidates(storeWithMap, [1, 0, 0]);
    assert.equal(matched.ok, true);
    assert.deepEqual(matched.candidates.map((candidate) => candidate.doc.doc_id), ['d_ok']);
    assert.equal(matched.skipped, 3);
    assert.equal(matched.stale, 2);
    assert.equal(matched.truncated, 0);
    assert.equal(ragCandidates(store, [1, 0, 0]).ok, true, 'documentsById is optional');
    assert.equal(ragCandidates(storeWithMap, [1, 0, 0], {
      model: 'm', endpoint: 'http://e/v1', topK: 0,
    }).candidates[0].doc.doc_id, 'd_ok');

    assert.deepEqual(ragCandidates(storeWithMap, [0, 1, 0], { category: 'errors_fixes' })
      .candidates.map((candidate) => candidate.doc.doc_id), ['d_other']);
    assert.deepEqual(ragCandidates(storeWithMap, [0, 1, 0], { category: 'ui_facts' }).candidates, []);
    assert.deepEqual(ragCandidates(storeWithMap, [1, 0, 0], { tag: 't1' })
      .candidates.map((candidate) => candidate.doc.doc_id), ['d_ok']);
    assert.deepEqual(ragCandidates(storeWithMap, [1, 0, 0], { tag: 't2' }).candidates, []);
    assert.deepEqual(ragCandidates(storeWithMap, [0, 1, 0], { source: 'agent' })
      .candidates.map((candidate) => candidate.doc.doc_id), ['d_other']);
    assert.deepEqual(ragCandidates(storeWithMap, [0, 1, 0], { source: 'user' }).candidates, []);

    const badDoc = { doc_id: 'd_bad', text: 'bad', category: 'ui_facts', source: 'user' };
    const skipDoc = { doc_id: 'd_novec', text: 'novec', category: 'ui_facts', source: 'user' };
    const staleDoc = { doc_id: 'd_stale', text: 'stale', category: 'ui_facts', source: 'user' };
    writeRagShard(badRoot, 'shard-main.json', {
      d_bad: ragEntryFor(badDoc, [1, 0]),
      d_novec: { hash: textHash('novec'), embed_hash: ragEmbedHash(skipDoc), vector: [], text: 'novec' },
      d_stale: { ...ragEntryFor(staleDoc, [1, 0, 0]), embed_hash: 'wrong' },
    });
    writeRagManifest(badRoot, {
      version: 4, seq: 1, layout: 'sharded', model: 'm', endpoint: 'http://e/v1', space: 'http://e/v1',
      dim: 3, built_at: 't', shards: [{ file: 'shard-main.json' }],
    });
    const bad = ragCandidates({ root: badRoot, documents: () => [badDoc, skipDoc, staleDoc] }, [1, 0, 0]);
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, 'dim-mismatch');
    assert.equal(bad.indexDim, 3);
    assert.equal(bad.queryDim, 3);
    assert.equal(bad.skipped, 1);
    assert.deepEqual(bad.candidates, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(badRoot, { recursive: true, force: true });
  }
});

test('rerankCandidates covers empty input, fallback ordering, degenerate scores and attempt labels', async () => {
  const empty = await rerankCandidates(normalizeExternal({ baseUrl: 'http://x.test:9' }), 'q', []);
  assert.deepEqual(empty, { ok: true, hits: [], via: 'embedding' });
  const docs = [{ doc_id: 'a', text: 'A' }, { doc_id: 'b', text: 'B' }, { doc_id: 'c', text: 'C' }];
  const candidates = [
    { doc: docs[0], score: 0.9, matched_chunk: { rerank_text: 'CTX\nA-sec', text: 'A-sec' } },
    { doc: docs[1], score: 0.8, matched_chunk: { text: 'B-sec' } },
    { doc: docs[2], score: 0.7 },
  ];
  const endpoint = normalizeExternal({
    baseUrl: 'http://primary.test:9', rerankBaseUrl: 'http://primary.test:9', rerankModel: 'pm',
  });
  const calls = [];
  let firstBody;
  const fake = async (url, init) => {
    calls.push(url);
    const body = JSON.parse(init.body);
    if (url.startsWith('http://primary.test:9')) {
      if (firstBody === undefined) firstBody = body;
      return new Response('down', { status: 500 });
    }
    return new Response(JSON.stringify({
      results: [
        { index: 1, relevance_score: 0.9 }, { index: 0, relevance_score: 0.5 },
        { index: 99, relevance_score: 1 }, { index: -1, relevance_score: 1 },
      ],
    }), { status: 200 });
  };
  const fallback = await rerankCandidates(endpoint, 'query', candidates, {
    topK: 2,
    fetchImpl: fake,
    fallbacks: [
      null,
      { rerankBaseUrl: '   ' },
      { rerankBaseUrl: 'http://primary.test:9/' },
      { rerankBaseUrl: 'http://fallback.test:9', baseUrl: 'fallback label' },
    ],
  });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.via, 'rerank');
  assert.deepEqual(fallback.hits.map((hit) => hit.doc.doc_id), ['b', 'a']);
  assert.deepEqual(fallback.hits.map((hit) => hit.score), [0.9, 0.5]);
  assert.match(fallback.rerankFallback, /fallback label/);
  assert.deepEqual(firstBody.documents, ['CTX\nA-sec', 'B-sec', '[分类=未分类；来源=unknown]\nC']);
  assert.equal(firstBody.top_n, 2);
  assert.equal(firstBody.query, 'query');
  assert.equal(calls[0], 'http://primary.test:9/v1/rerank');
  assert.equal(calls[1], 'http://fallback.test:9/v1/rerank');

  let degenerateCalls = 0;
  const degenerate = await rerankCandidates(endpoint, 'query', candidates, {
    topK: 1,
    fetchImpl: async () => {
      degenerateCalls += 1;
      return new Response(JSON.stringify({
        results: [{ index: 0, relevance_score: 1e-10 }, { index: 1, relevance_score: 1e-12 }],
      }), { status: 200 });
    },
  });
  assert.equal(degenerate.ok, true);
  assert.equal(degenerate.via, 'embedding');
  assert.equal(degenerate.hits.length, 1);
  assert.equal(degenerate.hits[0].doc.doc_id, 'a');
  assert.match(degenerate.rerankError, /退化分数/);
  assert.equal(degenerateCalls, 1);

  const defaultLabel = await rerankCandidates(endpoint, 'query', [candidates[0]], {
    fetchImpl: async (url) => {
      if (url.startsWith('http://primary.test:9')) return new Response('down', { status: 500 });
      return new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.5 }] }), { status: 200 });
    },
    fallbacks: [{ rerankBaseUrl: 'http://fallback2.test:9' }],
  });
  assert.equal(defaultLabel.ok, true);
  assert.equal(defaultLabel.via, 'rerank');
  assert.match(defaultLabel.rerankFallback, /本地 Rerank/);

  const allFailed = await rerankCandidates(normalizeExternal({ baseUrl: 'http://nope.test:9' }), 'q', candidates.slice(0, 2), {
    topK: 1,
    fetchImpl: async () => new Response('no', { status: 404 }),
  });
  assert.equal(allFailed.ok, true);
  assert.equal(allFailed.via, 'embedding');
  assert.equal(allFailed.hits.length, 1);
  assert.equal(allFailed.hits[0].score, candidates[0].score);
  assert.match(allFailed.rerankError, /确认该服务/);
});

function gitIsAvailable() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test('git sync config parsing, legacy migration fields, remote parsing and host probes cover edge branches', async () => {
  const root = tempRoot();
  const legacyRoot = tempRoot();
  const brokenRoot = tempRoot();
  const deviceRoot = tempRoot();
  const deviceAlias = path.join(path.dirname(deviceRoot), `${path.basename(deviceRoot)}-alias`);
  try {
    for (const invalid of [
      null, undefined, '', ' ', '-oProxyCommand=calc', 'ext::sh -c whoami', 'file:///etc/passwd',
      'ftp://example.test/x', 'mailto:user@example.test', 'C:\\repo', 'C:/repo', 'not a remote', '/absolute/path',
    ]) {
      assert.equal(parseGitRemote(invalid), null, String(invalid));
    }
    assert.deepEqual(parseGitRemote('ssh://git@example.test:2222/group/repo.git'),
      { host: 'example.test', port: 2222, path: '/group/repo.git' });
    assert.deepEqual(parseGitRemote('https://example.test/group/repo.git'),
      { host: 'example.test', port: null, path: '/group/repo.git' });
    assert.deepEqual(parseGitRemote('http://example.test/r'),
      { host: 'example.test', port: null, path: '/r' });
    assert.deepEqual(parseGitRemote('git://example.test/r'),
      { host: 'example.test', port: null, path: '/r' });
    assert.deepEqual(parseGitRemote('git@example.test:group/repo.git'),
      { host: 'example.test', port: null, path: 'group/repo.git' });
    assert.equal(parseGitRemote('example.test:group/repo.git'), null,
      'a colon after a dotted name is parsed as a URL scheme');
    assert.deepEqual(parseGitRemote('git@[::1]:group/repo.git'),
      { host: '::1', port: null, path: 'group/repo.git' });
    assert.deepEqual(parseGitRemote('ssh://git@[::1]:22/r.git'),
      { host: '::1', port: 22, path: '/r.git' });

    assert.equal((await probeHost('not a remote')).ok, false);
    let explicit;
    const explicitResult = await probeHost('ssh://git@example.test:2222/r.git', async (host, port) => {
      explicit = [host, port];
      return { ok: true, host, port, error: '' };
    });
    assert.deepEqual(explicit, ['example.test', 2222]);
    assert.deepEqual(explicitResult, { ok: true, host: 'example.test', port: 2222, error: '' });
    const probed = [];
    const any = await probeHost('git@example.test:group/r.git', async (host, port) => {
      probed.push(port);
      if (port === 443) return { ok: true, host, port };
      throw new Error('closed');
    });
    assert.equal(any.ok, true);
    assert.equal(any.port, 443);
    assert.deepEqual(any.ports, [22, 443, 80, 9418]);
    assert.deepEqual(probed.sort((left, right) => left - right), [22, 80, 443, 9418]);
    const failed = await probeHost('git@example.test:group/r.git', async (host, port) => {
      throw { ok: false, host, port, error: 'closed' };
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.host, 'example.test');
    assert.equal(failed.port, undefined);
    assert.deepEqual(failed.ports, [22, 443, 80, 9418]);
    assert.match(failed.error, /均不可达/);

    const defaults = writeSyncConfig(root, {});
    assert.equal(defaults.enabled, false);
    assert.equal(defaults.auto, false);
    assert.equal(defaults.role, 'peer');
    assert.equal(defaults.autoIntervalMinutes, 15);
    assert.equal(defaults.autoLastOk, null);
    assert.deepEqual(defaults.paths, ['knowledge', 'archive', 'decisions', 'snapshots']);
    const written = writeSyncConfig(root, {
      enabled: true, auto: true, autoIntervalMinutes: 0, autoLastAt: 't', autoLastOk: 'yes',
      autoLastStage: 's', autoLastError: 'x'.repeat(600), role: 'host',
      remote: ' https://example.test/r.git ', group: ' g '.repeat(100),
      paths: ['knowledge', 'bogus', 'knowledge', 'user'],
    });
    assert.equal(written.autoIntervalMinutes, 15);
    assert.equal(written.autoLastOk, null);
    assert.equal(written.autoLastError.length, 500);
    assert.equal(written.role, 'host');
    assert.equal(written.remote, 'https://example.test/r.git');
    assert.equal(written.group.length, 120);
    assert.deepEqual(written.paths, ['knowledge', 'user']);
    assert.equal(readSyncConfig(root).remote, 'https://example.test/r.git');
    assert.equal(writeSyncConfig(root, { autoIntervalMinutes: -5 }).autoIntervalMinutes, 1);
    assert.equal(writeSyncConfig(root, { autoIntervalMinutes: 99999 }).autoIntervalMinutes, 1440);
    assert.equal(writeSyncConfig(root, { autoIntervalMinutes: '2.9' }).autoIntervalMinutes, 2);
    assert.equal(writeSyncConfig(root, { autoLastOk: true }).autoLastOk, true);
    assert.equal(writeSyncConfig(root, { autoLastOk: false }).autoLastOk, false);
    writeSyncConfig(root, { role: 'invalid' });
    assert.equal(readSyncConfig(root).role, 'host');
    const nonArrayPaths = writeSyncConfig(root, { paths: 'knowledge' });
    assert.deepEqual(nonArrayPaths.paths, []);
    assert.deepEqual(readSyncConfig(root).paths, []);

    fs.mkdirSync(path.join(legacyRoot, '.sync'), { recursive: true });
    fs.writeFileSync(path.join(legacyRoot, '.sync', 'config.json'), JSON.stringify({
      enabled: true, remote: 'https://legacy.test/r.git', paths: ['knowledge'], autoIntervalMinutes: 30,
    }));
    const legacy = readSyncConfig(legacyRoot);
    assert.equal(legacy.enabled, true);
    assert.equal(legacy.remote, 'https://legacy.test/r.git');
    assert.deepEqual(legacy.paths, ['knowledge']);
    assert.match(legacy.migrationHint, /旧版/);

    fs.mkdirSync(path.join(brokenRoot, '.git'), { recursive: true });
    fs.mkdirSync(path.join(brokenRoot, '.sync'), { recursive: true });
    fs.writeFileSync(path.join(brokenRoot, '.sync', 'config.json'), JSON.stringify({
      enabled: true, remote: 'https://ignored.test/r.git', paths: ['knowledge'],
    }));
    const ignored = readSyncConfig(brokenRoot);
    assert.equal(ignored.enabled, false);
    assert.equal(ignored.remote, '');
    assert.match(ignored.migrationHint, /被 Git 跟踪/);

    makeDirLink(deviceRoot, deviceAlias);
    // The legacy path is keyed by the uncanonicalized path; use an alias so
    // POSIX (where realpath and resolve are otherwise identical) still takes
    // the migration branch instead of treating the legacy file as current.
    const legacyDeviceFile = path.join(process.env.DSH_HOME, 'ai-for-memory', 'sync', `${hash40(path.resolve(deviceAlias))}.json`);
    const deviceFile = legacyDeviceFile;
    fs.mkdirSync(path.dirname(deviceFile), { recursive: true });
    fs.writeFileSync(deviceFile, JSON.stringify({
      enabled: true, remote: 'https://device.test/r.git', paths: ['archive'],
    }));
    const device = readSyncConfig(deviceAlias);
    assert.equal(device.enabled, true);
    assert.equal(device.remote, 'https://device.test/r.git');
    assert.deepEqual(device.paths, ['archive']);
    assert.match(device.migrationHint, /旧路径/);
    writeSyncConfig(deviceAlias, {});
    assert.equal(readSyncConfig(deviceAlias).migrationHint, '');
    assert.equal(readSyncConfig(deviceAlias).remote, 'https://device.test/r.git');

    if (gitIsAvailable()) {
      const nonRepo = tempRoot();
      try {
        const status = await syncStatus(nonRepo);
        assert.equal(status.gitAvailable, true);
        assert.equal(status.initialized, false);
        assert.equal(status.error, '');
      } finally {
        fs.rmSync(nonRepo, { recursive: true, force: true });
      }
    }
    const missingStatus = await syncStatus(path.join(root, 'missing-root'));
    assert.equal(missingStatus.gitAvailable, false);
    assert.equal(missingStatus.error, 'Git 不可用');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(legacyRoot, { recursive: true, force: true });
    fs.rmSync(brokenRoot, { recursive: true, force: true });
    try { fs.unlinkSync(deviceAlias); } catch { fs.rmSync(deviceAlias, { recursive: true, force: true }); }
    fs.rmSync(deviceRoot, { recursive: true, force: true });
  }
});

test('git sync lifecycle covers init validation, status, commit, push, pull and branch errors', async (t) => {
  if (!gitIsAvailable()) {
    t.skip('git is not available');
    return;
  }
  const root = tempRoot();
  try {
    const remote = path.join(root, 'remote.git');
    const host = path.join(root, 'host');
    const peer = path.join(root, 'peer');
    const empty = path.join(root, 'empty');
    execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
    fs.mkdirSync(empty, { recursive: true });

    assert.match((await initSync(empty)).error, /网络同步未启用/);
    writeSyncConfig(empty, { enabled: true });
    assert.match((await initSync(empty)).error, /没有配置主机 remote/);
    writeSyncConfig(empty, { enabled: true, remote: 'ext::sh -c whoami' });
    assert.match((await initSync(empty)).error, /拒绝不安全的 remote/);
    writeSyncConfig(empty, { enabled: true, remote, paths: [] });
    assert.deepEqual(await initSync(empty), {
      ok: true, initialized: false, stopped: true, message: '已停止同步：没有勾选任何同步层',
    });
    assert.equal((await commitSync(empty)).stopped, true);
    assert.equal((await pushSync(empty)).pushed, false);
    assert.equal((await pullSync(empty)).stopped, true);

    writeSyncConfig(host, { enabled: true, role: 'host', remote, paths: ['knowledge', 'user'] });
    assert.equal((await initSync(host)).ok, true);
    assert.equal(fs.existsSync(path.join(host, '.sync', 'owned')), true);
    assert.equal(execFileSync('git', ['branch', '--show-current'], { cwd: host, encoding: 'utf8' }).trim(), 'main');
    const initialStatus = await syncStatus(host);
    assert.equal(initialStatus.gitAvailable, true);
    assert.equal(initialStatus.initialized, true);
    assert.equal(initialStatus.branch, 'main');
    assert.equal(initialStatus.remote, remote);
    assert.equal(initialStatus.lastCommit, null);
    assert.equal(initialStatus.dirty, 0);
    assert.equal(initialStatus.staged, 0);
    assert.equal(initialStatus.upstream, '');
    const noChanges = await commitSync(host);
    assert.equal(noChanges.ok, true);
    assert.equal(noChanges.committed, false);
    assert.match(noChanges.message, /没有需要提交的变化/);

    fs.mkdirSync(path.join(host, 'knowledge'), { recursive: true });
    fs.writeFileSync(path.join(host, 'knowledge', 'a.json'), JSON.stringify({ doc_id: 'k_a', text: 'alpha' }));
    const firstCommit = await commitSync(host, '   ');
    assert.equal(firstCommit.ok, true);
    assert.equal(firstCommit.committed, true);
    assert.match(firstCommit.message, /^AI for Memory sync /);
    assert.equal(firstCommit.previousHead, '');
    assert.notEqual(firstCommit.commitHead, '');
    const afterCommit = await syncStatus(host);
    assert.equal(afterCommit.upstream, '');
    assert.equal(afterCommit.dirty, 0);
    assert.equal(afterCommit.staged, 0);
    assert.match(afterCommit.lastCommit.subject, /^AI for Memory sync /);
    assert.equal(afterCommit.lastCommit.author, 'AI for Memory');
    assert.equal(typeof afterCommit.lastCommit.at, 'string');
    assert.equal((await commitSync(host, 'explicit')).committed, false);

    const pushed = await pushSync(host, 'second');
    assert.equal(pushed.ok, true);
    assert.equal(pushed.pushed, true);
    assert.equal(pushed.branch, 'main');
    const afterPush = await syncStatus(host);
    assert.equal(afterPush.upstream, 'origin/main');
    assert.equal(afterPush.ahead, 0);
    assert.equal(afterPush.behind, 0);

    writeSyncConfig(peer, { enabled: true, role: 'peer', remote, paths: ['knowledge', 'user'] });
    assert.equal((await initSync(peer)).ok, true);
    const pulled = await pullSync(peer);
    assert.equal(pulled.ok, true);
    assert.equal(pulled.pulled, true);
    assert.equal(pulled.branch, 'main');
    assert.equal(fs.existsSync(path.join(peer, 'knowledge', 'a.json')), true);
    const peerStatus = await syncStatus(peer);
    assert.equal(peerStatus.initialized, true);
    assert.equal(peerStatus.upstream, '');
    assert.match(peerStatus.lastCommit.subject, /^AI for Memory sync /);
    fs.writeFileSync(path.join(host, 'knowledge', 'a.json'), JSON.stringify({ doc_id: 'k_a', text: 'updated' }));
    const pushedAgain = await pushSync(host, 'second change');
    assert.equal(pushedAgain.pushed, true);
    assert.equal(pushedAgain.committed, true);
    const pulledAgain = await pullSync(peer);
    assert.equal(pulledAgain.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(peer, 'knowledge', 'a.json'), 'utf8')).text, 'updated');

    const odd = path.join(root, 'odd');
    fs.mkdirSync(odd, { recursive: true });
    execFileSync('git', ['init'], { cwd: odd, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: odd, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'tester@example.test'], { cwd: odd, stdio: 'ignore' });
    fs.writeFileSync(path.join(odd, 'README.md'), 'odd');
    execFileSync('git', ['add', 'README.md'], { cwd: odd, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'AI for Memory sync seeded'], { cwd: odd, stdio: 'ignore' });
    execFileSync('git', ['branch', '-m', 'legacy-branch'], { cwd: odd, stdio: 'ignore' });
    writeSyncConfig(odd, { enabled: true, remote, paths: ['knowledge'] });
    const wrongBranch = await initSync(odd);
    assert.equal(wrongBranch.ok, false);
    assert.match(wrongBranch.error, /同步仓库当前分支是 legacy-branch/);
    assert.match(wrongBranch.error, /git branch -m main/);

    const trackedMarker = path.join(root, 'tracked-marker');
    fs.mkdirSync(trackedMarker, { recursive: true });
    execFileSync('git', ['init'], { cwd: trackedMarker, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: trackedMarker, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'tester@example.test'], { cwd: trackedMarker, stdio: 'ignore' });
    fs.mkdirSync(path.join(trackedMarker, '.sync'), { recursive: true });
    fs.writeFileSync(path.join(trackedMarker, '.sync', 'owned'), '{"owner":"elsewhere"}\n');
    execFileSync('git', ['add', '-f', '.sync/owned'], { cwd: trackedMarker, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'foreign marker'], { cwd: trackedMarker, stdio: 'ignore' });
    writeSyncConfig(trackedMarker, { enabled: true, remote, paths: ['knowledge'] });
    const rejectedMarker = await initSync(trackedMarker);
    assert.equal(rejectedMarker.ok, false);
    assert.match(rejectedMarker.error, /拒绝接管：\.sync\/owned 来自 Git 提交/);

    const trackedLegacy = path.join(root, 'tracked-legacy');
    fs.mkdirSync(trackedLegacy, { recursive: true });
    execFileSync('git', ['init'], { cwd: trackedLegacy, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: trackedLegacy, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'tester@example.test'], { cwd: trackedLegacy, stdio: 'ignore' });
    fs.mkdirSync(path.join(trackedLegacy, '.sync'), { recursive: true });
    fs.writeFileSync(path.join(trackedLegacy, '.sync', 'config.json'), JSON.stringify({
      enabled: true, remote: 'https://tracked.test/r.git', paths: ['knowledge'],
    }));
    execFileSync('git', ['add', '-f', '.sync/config.json'], { cwd: trackedLegacy, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add old config'], { cwd: trackedLegacy, stdio: 'ignore' });
    const trackedConfig = readSyncConfig(trackedLegacy);
    assert.equal(trackedConfig.enabled, false);
    assert.match(trackedConfig.migrationHint, /被 Git 跟踪/);
    execFileSync('git', ['rm', '--cached', '.sync/config.json'], { cwd: trackedLegacy, stdio: 'ignore' });
    const localConfig = readSyncConfig(trackedLegacy);
    assert.equal(localConfig.enabled, true);
    assert.match(localConfig.migrationHint, /旧版/);

    const remote2 = path.join(root, 'remote2.git');
    execFileSync('git', ['init', '--bare', remote2], { stdio: 'ignore' });
    const seeded = path.join(root, 'seeded');
    fs.mkdirSync(seeded, { recursive: true });
    execFileSync('git', ['init'], { cwd: seeded, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: seeded, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'tester@example.test'], { cwd: seeded, stdio: 'ignore' });
    fs.writeFileSync(path.join(seeded, 'file.txt'), 'seed');
    execFileSync('git', ['add', 'file.txt'], { cwd: seeded, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'seed master'], { cwd: seeded, stdio: 'ignore' });
    execFileSync('git', ['push', remote2, 'HEAD:refs/heads/master'], { cwd: seeded, stdio: 'ignore' });
    const host2 = path.join(root, 'host2');
    writeSyncConfig(host2, { enabled: true, role: 'host', remote: remote2, paths: ['knowledge'] });
    assert.equal((await initSync(host2)).ok, true);
    fs.mkdirSync(path.join(host2, 'knowledge'), { recursive: true });
    fs.writeFileSync(path.join(host2, 'knowledge', 'a.json'), JSON.stringify({ doc_id: 'k_a', text: 'alpha' }));
    const wrongRemoteBranch = await pushSync(host2, 'first');
    assert.equal(wrongRemoteBranch.ok, false);
    assert.match(wrongRemoteBranch.error, /远端已有分支 master/);
    assert.match(wrongRemoteBranch.error, /但没有 main/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
