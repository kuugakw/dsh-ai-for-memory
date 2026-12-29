import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { MemoryStore } from '../lib/store.js';
import { normalizeConfig } from '../lib/config.js';
import { normalizeExternal } from '../lib/external.js';
import { ragStats, readRagIndex } from '../lib/rag.js';
import {
  buildContextRagIndex,
  CONTEXT_RAG_DIR,
  contextSemanticPlan,
  searchContextSemantic,
} from '../lib/context-rag.js';
import { collectEpisodeHitsAsync } from '../lib/episode-hits.js';
import { cancelRagRefresh } from '../lib/rag-auto.js';
import { createTools } from '../index.js';
import { tempRoot } from './helpers.mjs';

function fakeEmbeddingFetch(match = /绑定|监听|端口/) {
  return async (url, init) => {
    if (!String(url).endsWith('/embeddings')) throw new Error(`unexpected fetch: ${url}`);
    const body = JSON.parse(init.body);
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    return new Response(JSON.stringify({
      data: inputs.map((input) => ({
        embedding: match.test(String(input)) ? [1, 0, 0] : [0, 1, 0],
      })),
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

test('context semantic index keeps every archived turn and is independent from knowledge RAG', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    const saved = store.saveContext({
      label: 'semantic',
      sessionId: 's1',
      turnFrom: 1,
      turnTo: 2,
      turns: [
        { turn: 1, user: '服务监听 8080 端口', assistant: '收到' },
        { turn: 2, user: '服务监听 8080 端口', assistant: '再次收到' },
      ],
      raw_events: [],
      text: '历史',
      chars: 20,
    });
    const endpoint = normalizeExternal({
      embedBaseUrl: 'http://127.0.0.1:9',
      embedModel: 'mock-embed',
      timeoutMs: 1000,
    });
    const built = await buildContextRagIndex(store, endpoint, {
      fetchImpl: fakeEmbeddingFetch(),
      maxDocs: 10,
    });
    assert.equal(built.ok, true, built.error);
    assert.equal(built.indexed, 2, 'identical turns must not be collapsed');
    assert.equal(ragStats(root, CONTEXT_RAG_DIR).built, true);
    assert.equal(ragStats(root).built, false, 'knowledge RAG has its own namespace');
    const index = readRagIndex(root, CONTEXT_RAG_DIR);
    assert.ok(Object.values(index.docs).every((entry) => entry.text === ''),
      'derived context shards must not keep a second copy of conversation text');

    const config = normalizeConfig({
      root,
      retrievalMode: 'embedding',
      externalEmbedBaseUrl: 'http://127.0.0.1:9',
      externalEmbedModel: 'mock-embed',
      externalTimeoutMs: 1000,
    });
    const plan = contextSemanticPlan(config);
    assert.equal(plan.ready, true);
    assert.equal(plan.local, true);
    const found = await searchContextSemantic(store, '绑定地址', plan, {
      fetchImpl: fakeEmbeddingFetch(),
      topK: 5,
    });
    assert.equal(found.ok, true, found.reason);
    assert.equal(found.hits.length, 2);
    assert.ok(found.hits.every((hit) => hit.context_id === saved.context_id));
    assert.ok(found.hits.every((hit) => hit.turn === 1 || hit.turn === 2));

    const collected = await collectEpisodeHitsAsync(
      [{ key: '', label: '本对话', scope: 'session', store }],
      '绑定地址',
      5,
      '',
      { config, fetchImpl: fakeEmbeddingFetch() },
    );
    assert.equal(collected.semantic, true);
    assert.equal(collected.hits.length, 2);
    assert.match(collected.note, /语义索引/);
  } finally {
    cancelRagRefresh();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('context semantic search falls back to lexical when the index is missing', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    store.saveContext({
      label: 'fallback',
      sessionId: 's1',
      turnFrom: 1,
      turnTo: 1,
      turns: [{ turn: 1, user: '发布前先跑完整测试', assistant: '收到' }],
      raw_events: [],
      text: '发布前先跑完整测试',
      chars: 12,
    });
    const config = normalizeConfig({
      root,
      retrievalMode: 'embedding',
      externalEmbedBaseUrl: 'http://127.0.0.1:9',
      externalEmbedModel: 'mock-embed',
      externalTimeoutMs: 1000,
    });
    const collected = await collectEpisodeHitsAsync(
      [{ key: '', label: '本对话', scope: 'session', store }],
      '发布前先跑完整测试',
      5,
      '',
      { config, fetchImpl: fakeEmbeddingFetch() },
    );
    assert.equal(collected.semantic, false);
    assert.equal(collected.hits.length, 1);
    assert.match(collected.note, /回退|后台建立/);
  } finally {
    cancelRagRefresh();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('aim_context index builds the index and search uses it for a paraphrase', async () => {
  const root = tempRoot();
  const previousFetch = globalThis.fetch;
  try {
    const memoryRoot = path.join(root, 'memory');
    const config = normalizeConfig({
      root: memoryRoot,
      retrievalMode: 'embedding',
      externalEmbedBaseUrl: 'http://127.0.0.1:9',
      externalEmbedModel: 'mock-embed',
      externalTimeoutMs: 1000,
    });
    globalThis.fetch = fakeEmbeddingFetch();
    const contextTool = createTools(config, {}).find((tool) => tool.name === 'aim_context');
    assert.ok(contextTool);
    const exec = {
      agent: {
        session: {
          id: 'session-context-rag',
          header: { cwd: root },
          ownEvents: () => [
            { type: 'turn/start', data: { turn: 1 } },
            { type: 'user/message', data: { content: [{ type: 'text', text: '服务监听 8080 端口' }] } },
            { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '收到' }] } } },
            { type: 'turn/end', data: { turn: 1 } },
          ],
        },
        inject: async () => {},
      },
    };
    const saved = await contextTool.execute({ action: 'save', name: 'semantic' }, exec);
    const contextId = saved.match(/context_[0-9_]+_[0-9a-f]+/)?.[0];
    assert.ok(contextId, saved);
    const built = await contextTool.execute({ action: 'index' }, exec);
    assert.match(built, /已建立\/更新 1 条/);
    const found = await contextTool.execute({ action: 'search', query: '绑定地址' }, exec);
    assert.match(found, new RegExp(contextId));
    assert.match(found, /语义索引/);
    const status = await contextTool.execute({ action: 'status' }, exec);
    assert.match(status, /历史上下文检索/);
    assert.match(status, /语义索引 1 条/);
  } finally {
    globalThis.fetch = previousFetch;
    cancelRagRefresh();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
