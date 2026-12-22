import assert from 'node:assert/strict';
import test from 'node:test';

import { createEngineLifecycle, selectEngineModels } from '../lib/context-engine.js';

/**
 * Build a lifecycle with an injected engine API and a fixed model list, so the
 * test exercises the per-turn bookkeeping without spawning llama-server.
 */
function makeLifecycle(options = {}) {
  const calls = { cleared: [], noted: [], started: [], stopped: [] };
  const models = options.models ?? [{ id: 'Embedding/fake', kind: 'embedding', modelsRoot: '/models' }];
  const engineApi = {
    clearAutoStartSkip: (id) => calls.cleared.push(id),
    idleReleaseStillValid: () => true,
    localEngineStatus: () => [],
    noteAutoStartSkip: (id, detail) => calls.noted.push([id, detail]),
    startLocalEngine: async (input) => {
      calls.started.push(input);
      return { ok: true };
    },
    stopLocalEngine: async (id, stopOptions) => {
      calls.stopped.push([id, stopOptions]);
      return { ok: true };
    },
    turnMayClaimEngine: () => true,
    ...options.engineApi,
  };
  const lifecycle = createEngineLifecycle(
    { engineLifecycle: 'turn', ...options.config },
    options.runtime ?? {},
    {
      engineApi,
      runnableModels: () => models,
      endpointGate: options.endpointGate ?? { configuredEndpointReachable: async () => false },
      retryStopMs: options.retryStopMs,
      turnIdleStopMs: options.turnIdleStopMs,
    },
  );
  return { lifecycle, calls };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('engine selection keeps one model per kind and prefers the configured model', () => {
  const models = [
    { id: 'Loose/jina-reranker-v3.5-BF16.gguf', kind: 'Rerank' },
    { id: 'Loose/Qwen3-Reranker-4B-Q4_K_M (1).gguf', kind: 'Rerank' },
    { id: 'Loose/Qwen3-Embedding-4B-Q4_K_M.gguf', kind: 'Embedding' },
  ];
  const selected = selectEngineModels(models, {
    embedding: 'Qwen3-Embedding-4B-Q4_K_M',
    rerank: 'jina-reranker-v3.5-BF16',
  });
  assert.equal(selected.length, 2);
  assert.deepEqual(selected.map((model) => model.kind).sort(), ['Embedding', 'Rerank']);
  assert.equal(selected.find((model) => model.kind === 'Rerank').id, 'Loose/jina-reranker-v3.5-BF16.gguf');
  assert.equal(selected.find((model) => model.kind === 'Embedding').id, 'Loose/Qwen3-Embedding-4B-Q4_K_M.gguf');

  const two = selectEngineModels(models, {
    embedding: 'Qwen3-Embedding-4B-Q4_K_M',
    rerank: 'jina-reranker-v3.5-BF16',
  }, new Map(), 2);
  assert.equal(two.length, 3);
  assert.deepEqual(two.filter((model) => model.kind === 'Rerank').map((model) => model.id),
    ['Loose/jina-reranker-v3.5-BF16.gguf', 'Loose/Qwen3-Reranker-4B-Q4_K_M (1).gguf']);
  assert.equal(selectEngineModels(models, {}, new Map(), 0).length, 0);

  // An explicit default wins over an already-running alternate; otherwise
  // changing the panel preference could never take effect while the old
  // engine is still up.
  const ready = selectEngineModels(models, {
    rerank: 'jina-reranker-v3.5-BF16',
  }, new Map([['Loose/Qwen3-Reranker-4B-Q4_K_M (1).gguf', { ready: true }]]));
  assert.equal(ready.find((model) => model.kind === 'Rerank').id, 'Loose/jina-reranker-v3.5-BF16.gguf');
});

test('chat models are opt-in for engine selection and automatic starts', async () => {
  const models = [
    { id: 'Chat/Qwen3-4B.gguf', kind: 'chat' },
    { id: 'Embedding/a', kind: 'embedding' },
  ];
  // A chat GGUF sitting in the models root must never be started on its own.
  assert.deepEqual(selectEngineModels(models, {}).map((model) => model.kind), ['embedding']);
  assert.deepEqual(selectEngineModels(models, { chat: '' }).map((model) => model.kind), ['embedding']);
  const on = selectEngineModels(models, { chat: 'Qwen3-4B' });
  assert.deepEqual(on.map((model) => model.kind).sort(), ['chat', 'embedding']);

  const off = makeLifecycle({
    models: [
      { id: 'Chat/a', kind: 'chat', modelsRoot: '/models' },
      { id: 'Embedding/a', kind: 'embedding', modelsRoot: '/models' },
    ],
  });
  await off.lifecycle.ensure('turn');
  await flush();
  assert.deepEqual(off.calls.started.map((call) => call.modelId), ['Embedding/a']);

  const chat = makeLifecycle({
    models: [
      { id: 'Chat/a', kind: 'chat', modelsRoot: '/models' },
      { id: 'Embedding/a', kind: 'embedding', modelsRoot: '/models' },
    ],
    config: { enginePreferredChat: 'Chat/a' },
  });
  await chat.lifecycle.ensure('turn');
  await flush();
  assert.deepEqual(chat.calls.started.map((call) => call.modelId).sort(), ['Chat/a', 'Embedding/a']);
});

test('the lifecycle starts at most one embedding and one rerank', async () => {
  const models = [
    { id: 'Embedding/a', kind: 'embedding', modelsRoot: '/models' },
    { id: 'Rerank/a', kind: 'rerank', modelsRoot: '/models' },
    { id: 'Rerank/b', kind: 'rerank', modelsRoot: '/models' },
  ];
  const { lifecycle, calls } = makeLifecycle({ models });
  await lifecycle.ensure('turn');
  await flush();
  assert.equal(calls.started.length, 2);
  assert.deepEqual(calls.started.map((call) => call.modelId).sort(), ['Embedding/a', 'Rerank/a']);

  const two = makeLifecycle({
    models,
    config: { engineStartCount: 2 },
  });
  await two.lifecycle.ensure('turn');
  await flush();
  assert.equal(two.calls.started.length, 3);
  assert.deepEqual(two.calls.started.map((call) => call.modelId).sort(),
    ['Embedding/a', 'Rerank/a', 'Rerank/b']);

  const none = makeLifecycle({
    models,
    config: { engineStartCount: 0 },
  });
  await none.lifecycle.ensure('turn');
  await flush();
  assert.equal(none.calls.started.length, 0);
});

test('engine lifecycle ignores unsupported modes and empty model sets', async () => {
  const { lifecycle, calls } = makeLifecycle({ models: [] });
  await lifecycle.ensure('never');
  await lifecycle.ensure('off');
  await lifecycle.ensure('turn');
  assert.equal(calls.started.length, 0);
  assert.equal(calls.cleared.length, 0);
});

test('a ready engine is claimed by the turn and released by the idle stop', async () => {
  const { lifecycle, calls } = makeLifecycle({
    engineApi: { localEngineStatus: () => [{ id: 'Embedding/fake', ready: true }] },
  });
  await lifecycle.ensure('turn');
  assert.deepEqual(calls.cleared, ['Embedding/fake']);
  assert.equal(calls.started.length, 0, 'a ready engine is not started again');

  await lifecycle.stop(0);
  assert.deepEqual(calls.stopped, [['Embedding/fake', { cancelStart: true }]]);
});

test('a started engine is owned and released at the end of the idle window', async () => {
  const { lifecycle, calls } = makeLifecycle();
  await lifecycle.ensure('turn');
  await flush();
  assert.equal(calls.started.length, 1);
  assert.equal(calls.started[0].modelId, 'Embedding/fake');

  await lifecycle.stop(0);
  assert.equal(calls.stopped.length, 1);
});

test('an adopted engine is never released by the per-turn stop', async () => {
  const { lifecycle, calls } = makeLifecycle({
    engineApi: {
      startLocalEngine: async (input) => {
        calls.started.push(input);
        return { ok: true, engine: { adopted: true } };
      },
    },
  });
  await lifecycle.ensure('turn');
  await flush();
  await lifecycle.stop(0);
  assert.equal(calls.stopped.length, 0, 'the adopted process predates this turn');
});

test('a cancelled start keeps no claim and no cooldown', async () => {
  let attempt = 0;
  const { lifecycle, calls } = makeLifecycle({
    engineApi: {
      startLocalEngine: async (input) => {
        calls.started.push(input);
        attempt += 1;
        return { cancelled: true };
      },
    },
  });
  await lifecycle.ensure('turn');
  await flush();
  await lifecycle.ensure('turn');
  await flush();
  assert.equal(attempt, 2, 'a cancelled start must not back off the next attempt');
  await lifecycle.stop(0);
  assert.equal(calls.stopped.length, 0);
});

test('a failed start enters a cooldown', async () => {
  const { lifecycle, calls } = makeLifecycle({
    engineApi: {
      startLocalEngine: async (input) => {
        calls.started.push(input);
        return { ok: false, error: 'boom' };
      },
    },
  });
  await lifecycle.ensure('turn');
  await flush();
  await lifecycle.ensure('turn');
  await flush();
  assert.equal(calls.started.length, 1, 'the second ensure is inside the cooldown');
});

test('a reachable configured endpoint suppresses the local start', async () => {
  const { lifecycle, calls } = makeLifecycle({
    endpointGate: { configuredEndpointReachable: async () => true },
  });
  await lifecycle.ensure('turn');
  assert.equal(calls.started.length, 0);
  assert.equal(calls.noted.length, 1, 'the panel note records why the model stayed down');
});

test('a stop scheduled for an older generation is ignored', async () => {
  const { lifecycle, calls } = makeLifecycle();
  await lifecycle.ensure('turn');
  await flush();
  lifecycle.bumpTurnGeneration();
  await lifecycle.stop(0);
  assert.equal(calls.stopped.length, 0, 'a newer turn owns the engine now');
});

test('a failed or throwing stop keeps the engine claim', async () => {
  const failing = makeLifecycle({
    engineApi: {
      stopLocalEngine: async (id, stopOptions) => {
        failing.calls.stopped.push([id, stopOptions]);
        return { ok: false, error: 'busy' };
      },
    },
  });
  await failing.lifecycle.ensure('turn');
  await flush();
  await failing.lifecycle.stop(0);
  assert.equal(failing.calls.stopped.length, 1);
  // The failed id must survive the claim clear: a later idle pass retries it
  // instead of believing the process was already stopped.
  await failing.lifecycle.stop(0);
  assert.equal(failing.calls.stopped.length, 2);

  const throwing = makeLifecycle({
    engineApi: {
      stopLocalEngine: async () => {
        throw new Error('process gone');
      },
    },
  });
  await throwing.lifecycle.ensure('turn');
  await flush();
  await throwing.lifecycle.stop(0);
});

test('a failed stop is retried on a timer without another turn', async () => {
  const failing = makeLifecycle({
    retryStopMs: 10,
    engineApi: {
      stopLocalEngine: async (id, stopOptions) => {
        failing.calls.stopped.push([id, stopOptions]);
        return { ok: false, error: 'busy' };
      },
    },
  });
  await failing.lifecycle.ensure('turn');
  await flush();
  await failing.lifecycle.stop(0);
  assert.equal(failing.calls.stopped.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(failing.calls.stopped.length >= 2, 'the pending stop must be retried');
  failing.lifecycle.dispose();
});

test('a timed stop retry makes a new turn wait instead of killing its engine', async () => {
  let ready = false;
  let stopCalls = 0;
  /** @type {(() => void) | null} */
  let releaseStop = null;
  const { lifecycle, calls } = makeLifecycle({
    retryStopMs: 10,
    engineApi: {
      localEngineStatus: () => (ready ? [{ id: 'Embedding/fake', ready: true }] : []),
      startLocalEngine: async (input) => {
        calls.started.push(input);
        ready = true;
        return { ok: true };
      },
      stopLocalEngine: async (id, stopOptions) => {
        calls.stopped.push([id, stopOptions]);
        stopCalls += 1;
        if (stopCalls === 1) return { ok: false, error: 'busy' };
        // Hold the retry's stop open, exactly like a slow process exit.
        await new Promise((resolve) => { releaseStop = () => resolve(undefined); });
        ready = false;
        return { ok: true };
      },
      turnMayClaimEngine: () => true,
    },
  });
  try {
    await lifecycle.ensure('turn');
    await flush();
    assert.equal(calls.started.length, 1);
    await lifecycle.stop(0);
    assert.equal(stopCalls, 1);

    // Wait for the timer to start the second, delayed stop.
    const deadline = Date.now() + 500;
    while (stopCalls < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(stopCalls, 2, 'the failed stop must be retried');

    // A new turn arrives while the retry is still inside stopLocalEngine.
    const ensure = lifecycle.ensure('turn');
    let settled = false;
    ensure.then(() => { settled = true; });
    await flush();
    assert.equal(settled, false, 'ensure must wait for the timed idle stop');

    releaseStop?.();
    await ensure;
    assert.equal(calls.started.length, 2, 'the new turn starts the engine after the stop settles');
  } finally {
    releaseStop?.();
    lifecycle.dispose();
  }
});

test('active turns are shared through the runtime and the returned set', () => {
  const runtime = {};
  const { lifecycle } = makeLifecycle();
  const local = createEngineLifecycle({ engineLifecycle: 'turn' }, runtime, {
    engineApi: {},
    runnableModels: () => [],
    endpointGate: { configuredEndpointReachable: async () => false },
  });
  assert.equal(runtime.activeTurns, local.activeTurns);
  assert.equal(lifecycle.activeTurns.size, 0);
  local.dispose();
});

test('a runtime-carried active turn survives reload and blocks idle engine release', async () => {
  const runtime = { activeTurns: new Set(['other-session']) };
  const { lifecycle, calls } = makeLifecycle({ runtime, turnIdleStopMs: 20 });
  assert.equal(lifecycle.activeTurns, runtime.activeTurns);
  assert.equal(lifecycle.activeTurns.has('other-session'), true);
  await lifecycle.ensure('turn');
  await flush();
  lifecycle.scheduleTurnIdleStop();
  await new Promise((resolve) => { setTimeout(resolve, 55); });
  assert.equal(calls.stopped.length, 0, 'an active other session must keep the engines warm');

  runtime.activeTurns.clear();
  const deadline = Date.now() + 1000;
  while (calls.stopped.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
  assert.equal(calls.stopped.length, 1, 'the idle release runs after the last active turn ends');
  lifecycle.dispose();
});
