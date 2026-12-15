import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { MemoryStore } from '../lib/store.js';
import { discoverRelationsForStore } from '../lib/relation-discovery.js';
import { normalizeConfig } from '../index.js';
import { tempRoot } from './helpers.mjs';

function jsonResponse(value) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

test('embedding discovery proposes similar docs and excludes existing edges', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    store.remember({ doc_id: 'a', text: '机械传动负载', category: 'project_facts', tags: ['机械'] });
    store.remember({ doc_id: 'b', text: '机械齿轮传动', category: 'project_facts', tags: ['机械'] });
    store.remember({ doc_id: 'c', text: '界面按钮颜色', category: 'project_facts', tags: ['界面'] });
    store.relate({ from: 'doc:a', to: 'doc:c', relation: 'related_to', verified: true });
    const config = normalizeConfig({
      externalEmbedBaseUrl: 'http://embed.invalid',
      externalEmbedModel: 'embed-test',
      externalBaseUrl: 'http://chat.invalid',
      externalModel: 'chat-test',
      externalTimeoutMs: 5000,
    });
    const fetchImpl = async (url, init) => {
      if (!String(url).includes('/embeddings')) throw new Error(`unexpected URL ${url}`);
      const body = JSON.parse(String(init?.body ?? '{}'));
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return jsonResponse({
        data: inputs.map((input, index) => ({
          index,
          embedding: String(input).includes('机械') ? [1, 0, 0] : [0, 1, 0],
        })),
      });
    };
    const result = await discoverRelationsForStore(store, config, {
      method: 'embedding',
      limit: 10,
      minScore: 0.9,
      fetchImpl,
    });
    assert.equal(result.ok, true);
    assert.equal(result.method, 'embedding');
    assert.ok(result.candidates.some((row) => (
      (row.from === 'doc:a' && row.to === 'doc:b') || (row.from === 'doc:b' && row.to === 'doc:a')
    )));
    assert.equal(result.candidates.some((row) => row.from === 'doc:a' && row.to === 'doc:c'), false);
    assert.equal(result.candidates.some((row) => row.to === 'doc:c'), false);
    assert.equal(store.graphData().relations.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('LLM discovery validates endpoints and never writes candidates automatically', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    store.remember({ doc_id: 'a', text: '机械负载影响电气驱动', category: 'project_facts', tags: ['机械'] });
    store.remember({ doc_id: 'b', text: '电气驱动匹配机械负载', category: 'project_facts', tags: ['电气'] });
    const config = normalizeConfig({
      externalBaseUrl: 'http://chat.invalid',
      externalModel: 'chat-test',
      externalEmbedBaseUrl: 'http://embed.invalid',
      externalEmbedModel: 'embed-test',
      externalTimeoutMs: 5000,
    });
    const fetchImpl = async (url) => {
      if (!String(url).includes('/chat/completions')) throw new Error(`unexpected URL ${url}`);
      return jsonResponse({
        choices: [{
          message: {
            content: JSON.stringify([
              { from: 'doc:a', to: 'doc:b', type: 'depends_on', confidence: 0.8, evidence: '文本互相引用' },
              { from: 'doc:a', to: 'concept:机械', type: 'related_to', confidence: 0.7, evidence: '主题' },
              { from: 'doc:invented', to: 'doc:b', type: 'related_to', confidence: 0.9 },
              { from: 'doc:a', to: 'doc:a', type: 'related_to', confidence: 0.9 },
            ]),
          },
        }],
      });
    };
    const result = await discoverRelationsForStore(store, config, { method: 'llm', limit: 10, fetchImpl });
    assert.equal(result.ok, true);
    assert.equal(result.method, 'llm');
    assert.equal(result.candidates.length, 2);
    assert.equal(result.candidates[0].from, 'doc:a');
    assert.equal(result.candidates[0].to, 'doc:b');
    assert.equal(result.candidates[0].type, 'depends_on');
    assert.equal(result.candidates[1].to, 'concept:机械');
    assert.equal(result.candidates.some((row) => row.from === 'doc:invented'), false);
    assert.equal(store.graphData().relations.length, 0);
    assert.equal(store.graphData().concepts.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('lexical discovery still works and category scopes candidates', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    store.remember({ doc_id: 'a', text: '机械传动', category: 'project_facts', tags: ['机械'] });
    store.remember({ doc_id: 'b', text: '机械齿轮', category: 'project_facts', tags: ['机械'] });
    store.remember({ doc_id: 'c', text: '机械界面按钮', category: 'ui_facts', tags: ['机械'] });
    const result = await discoverRelationsForStore(store, normalizeConfig({}), { method: 'lexical', category: 'project_facts' });
    assert.equal(result.ok, true);
    assert.equal(result.method, 'lexical');
    assert.ok(result.candidates.some((row) => row.from === 'doc:a' && row.to === 'doc:b'));
    assert.equal(result.candidates.some((row) => row.from === 'doc:c' || row.to === 'doc:c'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
