import test from 'node:test';
import assert from 'node:assert/strict';

import { recordToolInvocation, withToolStats } from '../lib/tool-stats.js';

test('tool invocation stats count names and actions but never arguments', () => {
  const runtime = {};
  recordToolInvocation(runtime, 'aim_context', 'restore', true, 0);
  assert.equal(runtime.toolStats.lastAt, new Date(0).toISOString());
  recordToolInvocation(runtime, 'aim_context', 'restore', false);
  recordToolInvocation(runtime, 'aim_search', '', true);
  assert.equal(runtime.toolStats.total, 3);
  assert.equal(runtime.toolStats.failed, 1);
  assert.equal(runtime.toolStats.byTool.aim_context, 2);
  assert.equal(runtime.toolStats.byTool.aim_search, 1);
  assert.equal(runtime.toolStats.byAction['aim_context:restore'], 2);
  assert.equal(runtime.toolStats.lastTool, 'aim_search');
  assert.equal(runtime.toolStats.lastAction, '');
  assert.equal(runtime.toolStats.lastOk, true);
});

test('withToolStats wraps execute, records the action, and rethrows failures', async () => {
  const runtime = {};
  const ok = withToolStats({ name: 'aim_memory', execute: async (args) => `ok:${args.action}` }, runtime);
  assert.equal(await ok.execute({ action: 'stage', content: 'TOP_SECRET' }, {}), 'ok:stage');
  assert.equal(runtime.toolStats.total, 1);
  assert.equal(runtime.toolStats.byTool.aim_memory, 1);
  assert.equal(runtime.toolStats.byAction['aim_memory:stage'], 1);
  // Arguments never reach the counters.
  assert.doesNotMatch(JSON.stringify(runtime.toolStats), /TOP_SECRET/);

  const failing = withToolStats({
    name: 'aim_repair',
    execute: async () => { throw new Error('boom'); },
  }, runtime);
  await assert.rejects(() => failing.execute({ action: 'scan' }, {}), /boom/);
  assert.equal(runtime.toolStats.failed, 1);
  assert.equal(runtime.toolStats.lastTool, 'aim_repair');
  assert.equal(runtime.toolStats.lastOk, false);

  // An already wrapped tool is left alone, so MCP and DSH registration cannot
  // double count one call.
  assert.equal(withToolStats(ok, runtime), ok);
});

test('tool stats tolerate malformed runtimes, names, actions, clocks and a full action table', async () => {
  assert.equal(recordToolInvocation(null, 'aim_search'), null);
  assert.equal(recordToolInvocation(42, 'aim_search'), null);

  const runtime = {
    toolStats: {
      total: undefined,
      failed: undefined,
      byTool: null,
      byAction: null,
    },
  };
  const stats = recordToolInvocation(runtime, '', 42, false, Number.NaN);
  assert.equal(stats.byTool.unknown, 1);
  assert.equal(stats.failed, 1);
  assert.equal(stats.lastAction, '');
  assert.equal(stats.lastOk, false);
  recordToolInvocation(runtime, 7, null, true, Number.NaN);
  assert.equal(stats.byTool.unknown, 2);

  // The action table stops growing after 200 keys, but existing keys keep counting.
  const capped = {
    toolStats: { total: 0, failed: 0, byTool: {}, byAction: {}, lastAt: '', lastTool: '', lastAction: '', lastOk: true },
  };
  for (let index = 0; index < 200; index += 1) capped.toolStats.byAction[`t:a${index}`] = 1;
  recordToolInvocation(capped, 't', 'new');
  assert.equal(capped.toolStats.byAction['t:new'], undefined);
  recordToolInvocation(capped, 't', 'a0');
  assert.equal(capped.toolStats.byAction['t:a0'], 2);

  assert.equal(withToolStats(null, {}), null);
  const noExecute = { name: 'noexecute' };
  assert.equal(withToolStats(noExecute, {}), noExecute);
  const unnamed = withToolStats({ execute: async () => 'ok' }, {});
  assert.equal(await unnamed.execute(undefined, {}), 'ok');

  // A broken stats sink is swallowed by the wrapper's finally block.
  const brokenRuntime = { get toolStats() { throw new Error('stats unavailable'); } };
  const wrapped = withToolStats({ name: 'aim_x', execute: async () => 'fine' }, brokenRuntime);
  assert.equal(await wrapped.execute({ action: 'read' }, {}), 'fine');
});
