import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { installContextManagement, normalizeConfig } from '../index.js';
import { readTurnLatency } from '../lib/latency.js';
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
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
