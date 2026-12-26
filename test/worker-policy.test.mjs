import test from 'node:test';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

import { WORKER_POLICY } from '../lib/worker-policy.js';
import { flushHeavyWorkerQueue, withHeavyWorkerSlot, workerLimiterStats } from '../lib/worker-limiter.js';
import { configureWorkerMode } from '../lib/worker-policy.js';
import { normalizeConfig } from '../lib/config.js';

test('worker policy is bounded and constrained machines stay at one heavy slot', () => {
  assert.ok(WORKER_POLICY.logicalCpus >= 1);
  assert.ok(WORKER_POLICY.heavyWorkers >= 1 && WORKER_POLICY.heavyWorkers <= 4);
  assert.ok(WORKER_POLICY.sqliteWorkers >= 1 && WORKER_POLICY.sqliteWorkers <= 4);
  assert.ok(WORKER_POLICY.idleMs >= 5_000);
  assert.ok(WORKER_POLICY.queueMax >= 1);
  assert.ok(WORKER_POLICY.ioParallelism >= 1 && WORKER_POLICY.ioParallelism <= 4);
  if (WORKER_POLICY.constrained) assert.equal(WORKER_POLICY.heavyWorkers, 1);
});

test('heavy worker limiter never exceeds the configured slots', async () => {
  let active = 0;
  let maxActive = 0;
  await Promise.all(Array.from({ length: WORKER_POLICY.heavyWorkers + 2 }, async () => {
    await withHeavyWorkerSlot(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
    });
  }));
  assert.ok(maxActive <= WORKER_POLICY.heavyWorkers);
  assert.equal(active, 0);
});

test('queued heavy work is rejected when teardown flushes the limiter', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const running = Array.from({ length: WORKER_POLICY.heavyWorkers }, () =>
    withHeavyWorkerSlot(() => gate));
  let ran = false;
  const queued = withHeavyWorkerSlot(async () => { ran = true; return 'old closure'; });
  flushHeavyWorkerQueue();
  await assert.rejects(queued, (error) => error?.code === 'WORKER_DISABLED');
  release();
  await Promise.all(running);
  assert.equal(ran, false);
  assert.equal(workerLimiterStats().active, 0);
  assert.equal(workerLimiterStats().queued, 0);
});

test('flushing one worker owner keeps other owners queued', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const running = Array.from({ length: WORKER_POLICY.heavyWorkers }, () =>
    withHeavyWorkerSlot(() => gate, 0, 'owner-running'));
  let ranBeta = false;
  const queuedAlpha = withHeavyWorkerSlot(async () => 'alpha', 11, 'owner-alpha');
  const queuedBeta = withHeavyWorkerSlot(async () => { ranBeta = true; return 'beta'; }, 22, 'owner-beta');
  flushHeavyWorkerQueue(undefined, 'owner-alpha');
  await assert.rejects(queuedAlpha, (error) => error?.code === 'WORKER_DISABLED');
  assert.equal(workerLimiterStats().queued, 1);
  assert.equal(workerLimiterStats().queuedBytes, 22);
  release();
  await Promise.all(running);
  assert.equal(await queuedBeta, 'beta');
  assert.equal(ranBeta, true);
  assert.equal(workerLimiterStats().active, 0);
  assert.equal(workerLimiterStats().queued, 0);
});

test('workerMode off disables slots and max stays within the CPU/memory budget', async () => {
  configureWorkerMode('off');
  try {
    assert.equal(workerLimiterStats().limit, 0);
    await assert.rejects(
      withHeavyWorkerSlot(async () => 1),
      (error) => error?.code === 'WORKER_DISABLED',
    );
  } finally {
    configureWorkerMode('auto');
  }

  configureWorkerMode('max');
  try {
    assert.equal(
      WORKER_POLICY.heavyWorkers,
      Math.min(4, WORKER_POLICY.memoryBudget, Math.max(1, WORKER_POLICY.logicalCpus)),
    );
    assert.ok(WORKER_POLICY.heavyWorkers >= 1);
    assert.equal(workerLimiterStats().limit, WORKER_POLICY.heavyWorkers);
  } finally {
    configureWorkerMode('auto');
  }
});

test('config accepts auto, off and max worker modes', () => {
  assert.equal(normalizeConfig({ workerMode: 'off' }).workerMode, 'off');
  assert.equal(normalizeConfig({ workerMode: 'max' }).workerMode, 'max');
  assert.equal(normalizeConfig({ workerMode: 'auto' }).workerMode, 'auto');
  assert.equal(normalizeConfig({ workerMode: 'bogus' }).workerMode, 'auto');
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** @param {Record<string,string>} extra */
function runPolicy(extra) {
  const env = { ...process.env, ...extra };
  for (const key of [
    'AI_FOR_MEMORY_WORKERS',
    'AI_FOR_MEMORY_SQLITE_WORKERS',
    'AI_FOR_MEMORY_WORKER_IDLE_MS',
    'AI_FOR_MEMORY_WORKER_QUEUE',
    'UV_THREADPOOL_SIZE',
  ]) delete env[key];
  const script = `
    import { WORKER_POLICY, configureWorkerMode } from './lib/worker-policy.js';
    import { DEFAULTS } from './lib/config.js';
    configureWorkerMode('${extra.AI_FOR_MEMORY_TEST_MODE ?? 'auto'}');
    console.log(JSON.stringify({ ...WORKER_POLICY, engineSlots: DEFAULTS.engineParallelSlots, uv: process.env.UV_THREADPOOL_SIZE }));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
  });
  return JSON.parse(out.trim());
}

test('one-core machines clamp IO, engine slots and tiny auto off', () => {
  const tiny = runPolicy({ AI_FOR_MEMORY_CPUS: '1', AI_FOR_MEMORY_MEMORY_GB: '1' });
  assert.equal(tiny.tiny, true);
  assert.equal(tiny.workersDisabled, true);
  assert.equal(tiny.effectiveMode, 'off');
  assert.equal(tiny.heavyWorkers, 1);
  assert.equal(tiny.ioParallelism, 1);
  assert.equal(tiny.engineSlots, 1);
  assert.equal(tiny.uv, '1');
  assert.equal(tiny.queueMax, 2);

  const oneCore = runPolicy({ AI_FOR_MEMORY_CPUS: '1', AI_FOR_MEMORY_MEMORY_GB: '4' });
  assert.equal(oneCore.tiny, false);
  assert.equal(oneCore.workersDisabled, false);
  assert.equal(oneCore.ioParallelism, 1);
  assert.equal(oneCore.engineSlots, 1);
  assert.equal(oneCore.uv, '1');
});

test('thousands of cores stay capped and max is memory-bounded', () => {
  const huge = runPolicy({ AI_FOR_MEMORY_CPUS: '4096', AI_FOR_MEMORY_MEMORY_GB: '1024' });
  assert.equal(huge.heavyWorkers, 4);
  assert.equal(huge.sqliteWorkers, 2);
  assert.equal(huge.ioParallelism, 4);
  assert.equal(huge.engineSlots, 4);
  assert.ok(huge.queueMax <= 32);

  const starved = runPolicy({
    AI_FOR_MEMORY_CPUS: '4096',
    AI_FOR_MEMORY_MEMORY_GB: '1',
    AI_FOR_MEMORY_TEST_MODE: 'max',
  });
  assert.equal(starved.heavyWorkers, 1);
  assert.equal(starved.sqliteWorkers, 1);
});

test('consumer defaults: 4C8T/8GB stays at two heavy workers', () => {
  const laptop = runPolicy({ AI_FOR_MEMORY_CPUS: '8', AI_FOR_MEMORY_MEMORY_GB: '8' });
  assert.equal(laptop.heavyWorkers, 2);
  assert.equal(laptop.sqliteWorkers, 2);
  assert.equal(laptop.ioParallelism, 4);
  assert.equal(laptop.engineSlots, 3);
  assert.equal(laptop.corpusCacheEntries, 2);
  assert.equal(laptop.workerMinChars, 256 * 1024);

  const desktop = runPolicy({ AI_FOR_MEMORY_CPUS: '8', AI_FOR_MEMORY_MEMORY_GB: '16' });
  assert.equal(desktop.heavyWorkers, 4);
  assert.equal(desktop.engineSlots, 4);
  assert.equal(desktop.corpusCacheEntries, 4);
  assert.equal(desktop.workerMinChars, 256 * 1024);

  const big = runPolicy({ AI_FOR_MEMORY_CPUS: '12', AI_FOR_MEMORY_MEMORY_GB: '32' });
  assert.equal(big.heavyWorkers, 4);
  assert.equal(big.workerMinChars, 128 * 1024);
});

test('2-core NAS defaults stay at one heavy worker and remain memory-bounded', () => {
  const nas4 = runPolicy({ AI_FOR_MEMORY_CPUS: '2', AI_FOR_MEMORY_MEMORY_GB: '4' });
  assert.equal(nas4.logicalCpus, 2);
  assert.equal(nas4.constrained, true);
  assert.equal(nas4.memoryBudget, 1);
  assert.equal(nas4.heavyWorkers, 1);
  assert.equal(nas4.sqliteWorkers, 1);
  assert.equal(nas4.ioParallelism, 1);
  assert.equal(nas4.uv, '1');
  assert.equal(nas4.idleMs, 60_000);
  assert.equal(nas4.queueMax, 8);
  assert.equal(nas4.taskTimeoutMs, 45_000);
  assert.equal(nas4.workerMinChars, 256 * 1024);
  assert.equal(nas4.corpusCacheEntries, 1);

  const nas4Max = runPolicy({
    AI_FOR_MEMORY_CPUS: '2',
    AI_FOR_MEMORY_MEMORY_GB: '4',
    AI_FOR_MEMORY_TEST_MODE: 'max',
  });
  assert.equal(nas4Max.heavyWorkers, 1, 'max cannot exceed the 1-worker memory budget');
  assert.equal(nas4Max.sqliteWorkers, 1);
  assert.equal(nas4Max.ioParallelism, 2, '2 logical CPUs allow two IO slots in max mode');
  assert.equal(nas4Max.uv, '1');

  const nas8 = runPolicy({ AI_FOR_MEMORY_CPUS: '2', AI_FOR_MEMORY_MEMORY_GB: '8' });
  assert.equal(nas8.memoryBudget, 2);
  assert.equal(nas8.heavyWorkers, 1);
  assert.equal(nas8.sqliteWorkers, 1);
  assert.equal(nas8.ioParallelism, 1);
  assert.equal(nas8.corpusCacheEntries, 2);

  const nas8Max = runPolicy({
    AI_FOR_MEMORY_CPUS: '2',
    AI_FOR_MEMORY_MEMORY_GB: '8',
    AI_FOR_MEMORY_TEST_MODE: 'max',
  });
  assert.equal(nas8Max.heavyWorkers, 2, 'max is bounded by both CPUs and the 2-worker memory budget');
  assert.equal(nas8Max.sqliteWorkers, 2);
});
