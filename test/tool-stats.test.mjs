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
