import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { installContextManagement, memoryContext, normalizeConfig } from '../index.js';
import { writeSource } from '../lib/tools.js';
import { readTurnLatency } from '../lib/latency.js';
import { readTurnInjection } from '../lib/injection-metrics.js';
import { fakeSession, tempRoot } from './helpers.mjs';

function findLatencyFiles(root) {
  const out = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...findLatencyFiles(full));
    else if (entry.name === 'turn-latency.json') out.push(full);
  }
  return out;
}

test('a completed turn records its pre-step latency sample', async () => {
  const root = tempRoot();
  try {
    const { session } = fakeSession([], 'session-latency');
    const handlers = new Map();
    const ctx = {
      effect: (fn) => fn(),
      on: (event, handler) => { handlers.set(event, handler); return () => {}; },
      get: () => undefined,
    };
    const config = normalizeConfig({ root: path.join(root, 'memory') });
    const runtime = { counters: new Map(), pending: new Map() };
    installContextManagement(ctx, config, { registryDir: path.join(root, 'registry'), getService: ctx.get }, runtime);
    const onSessionEvent = handlers.get('session/event');
    const preStep = handlers.get('agent/pre-step');
    assert.equal(typeof onSessionEvent, 'function');
    assert.equal(typeof preStep, 'function');

    await onSessionEvent(session, { type: 'turn/start', data: { turn: 7 } });
    await preStep({ agent: { session }, step: 1 }, async () => {});
    await onSessionEvent(session, { type: 'turn/end', data: { turn: 7 } });

    const files = findLatencyFiles(root);
    assert.equal(files.length, 1, 'one turn should write one journal');
    const samples = readTurnLatency(path.dirname(path.dirname(files[0])));
    assert.equal(samples.length, 1);
    assert.equal(samples[0].turn, 7);
    assert.equal(samples[0].steps.length, 1);
    assert.ok(samples[0].totalMs >= 0);
    assert.equal(samples[0].stepTokens.length, samples[0].steps.length);
    assert.equal(typeof samples[0].tokens, 'number');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an injected trigger note contributes to the turn token sample', async () => {
  const root = tempRoot();
  try {
    const question = '上次上下文清理是怎么做的，为什么先存档再替换？';
    const { session } = fakeSession([
      { type: 'turn/start', data: { turn: 8 } },
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: question }] } },
    ], 'session-latency-token');
    const handlers = new Map();
    const ctx = {
      effect: (fn) => fn(),
      on: (event, handler) => { handlers.set(event, handler); return () => {}; },
      get: () => undefined,
    };
    const config = normalizeConfig({ root: path.join(root, 'memory') });
    const deps = { registryDir: path.join(root, 'registry'), getService: ctx.get };
    const runtime = { counters: new Map(), pending: new Map(), activity: new Map() };
    installContextManagement(ctx, config, deps, runtime);
    const context = memoryContext(config, { agent: { session } }, deps, runtime);
    const store = writeSource(context, 'session').store;
    store.remember({
      text: '上下文清理先按相似度选轮次，再写存档，最后替换 surface 节点',
      category: 'decisions_reasoning',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
    });

    const onSessionEvent = handlers.get('session/event');
    const preStep = handlers.get('agent/pre-step');
    await onSessionEvent(session, { type: 'turn/start', data: { turn: 8 } });
    await preStep({
      agent: { session },
      messages: [{ role: 'user', content: [{ type: 'text', text: question }] }],
      turn: 8,
      step: 1,
      signal: { aborted: false },
    }, async () => {});
    await onSessionEvent(session, { type: 'turn/end', data: { turn: 8 } });

    const files = findLatencyFiles(root);
    assert.equal(files.length, 1);
    const samples = readTurnLatency(path.dirname(path.dirname(files[0])));
    assert.equal(samples.length, 1);
    assert.ok(samples[0].tokens > 0, 'injected note must contribute prompt tokens');
    assert.ok(samples[0].stepTokens[0] > 0);
    assert.ok(samples[0].chars > 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('a trigger note also writes an independent per-turn injection sample', async () => {
  const root = tempRoot();
  try {
    const question = '上次上下文清理是怎么做的，为什么先存档再替换？';
    const { session } = fakeSession([
      { type: 'turn/start', data: { turn: 9 } },
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: question }] } },
    ], 'session-injection');
    const handlers = new Map();
    const ctx = {
      effect: (fn) => fn(),
      on: (event, handler) => { handlers.set(event, handler); return () => {}; },
      get: () => undefined,
    };
    const config = normalizeConfig({ root: path.join(root, 'memory') });
    const deps = { registryDir: path.join(root, 'registry'), getService: ctx.get };
    const runtime = { counters: new Map(), pending: new Map(), activity: new Map() };
    installContextManagement(ctx, config, deps, runtime);
    const context = memoryContext(config, { agent: { session } }, deps, runtime);
    const store = writeSource(context, 'session').store;
    store.remember({
      text: '上下文清理先按相似度选轮次，再写存档，最后替换 surface 节点',
      category: 'decisions_reasoning',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
    });

    const onSessionEvent = handlers.get('session/event');
    const preStep = handlers.get('agent/pre-step');
    await onSessionEvent(session, { type: 'turn/start', data: { turn: 9 } });
    await preStep({
      agent: { session },
      messages: [{ role: 'user', content: [{ type: 'text', text: question }] }],
      turn: 9,
      step: 1,
      signal: { aborted: false },
    }, async () => {});
    await onSessionEvent(session, { type: 'turn/end', data: { turn: 9 } });

    const scopes = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      const full = path.join(root, entry.name);
      if (entry.isDirectory()) {
        const nested = path.join(full, 'sessions');
        if (fs.existsSync(nested)) {
          for (const sessionEntry of fs.readdirSync(nested, { withFileTypes: true })) {
            if (sessionEntry.isDirectory()) scopes.push(path.join(nested, sessionEntry.name));
          }
        }
      }
    }
    const samples = scopes.flatMap((scope) => readTurnInjection(scope));
    assert.equal(samples.length, 1, 'one turn should write one injection sample');
    assert.equal(samples[0].turn, 9);
    assert.ok(samples[0].tokens > 0);
    assert.ok(samples[0].bySource.trigger?.tokens > 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
