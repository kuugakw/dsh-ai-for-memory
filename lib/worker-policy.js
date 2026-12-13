/**
 * Central worker budget.
 *
 * Worker threads are not free: each one has a V8 isolate, its own event loop
 * and its own copy of any corpus sent to it. On a 2-core/4-thread machine the
 * right answer is usually one heavy worker, not one per subsystem. This policy
 * is intentionally process-wide and cheap; callers only read it.
 */
import os from 'node:os';

/**
 * @param {string} name
 * @param {number} fallback
 * @param {number} low
 * @param {number} high
 */
function integerEnv(name, fallback, low, high) {
  const raw = Number(process.env[name]);
  return Number.isInteger(raw) && raw >= low && raw <= high ? raw : fallback;
}

const logicalCpus = typeof os.availableParallelism === 'function'
  ? os.availableParallelism()
  : (Array.isArray(os.cpus()) ? os.cpus().length : 1);
const totalMemoryGb = os.totalmem() / (1024 ** 3);
const lowCpu = logicalCpus <= 4;
const lowMemory = totalMemoryGb < 8;
const constrained = lowCpu || lowMemory;

const baseHeavyWorkers = integerEnv(
  'AI_FOR_MEMORY_WORKERS',
  constrained ? 1 : (logicalCpus <= 8 ? 2 : 3),
  1,
  4,
);
const baseSqliteWorkers = integerEnv(
  'AI_FOR_MEMORY_SQLITE_WORKERS',
  constrained ? 1 : 2,
  1,
  4,
);
const baseIdleMs = integerEnv(
  'AI_FOR_MEMORY_WORKER_IDLE_MS',
  constrained ? 60_000 : 120_000,
  5_000,
  3_600_000,
);
const baseQueueMax = integerEnv(
  'AI_FOR_MEMORY_WORKER_QUEUE',
  constrained ? 8 : 32,
  1,
  1024,
);
const baseIoParallelism = constrained ? 2 : Math.min(4, Math.max(2, logicalCpus - 1));
// libuv reads this when the pool is first created. Set it as early as this
// module loads; an explicit operator value always wins.
if (process.env.UV_THREADPOOL_SIZE === undefined) {
  process.env.UV_THREADPOOL_SIZE = String(baseIoParallelism);
}
let workerMode = 'auto';

/** @param {'auto'|'off'|'max'} next */
export function configureWorkerMode(next) {
  if (next === 'off' || next === 'max' || next === 'auto') workerMode = next;
}

function effectiveHeavyWorkers() {
  if (workerMode === 'max') return Math.min(4, Math.max(2, logicalCpus));
  return baseHeavyWorkers;
}

function effectiveSqliteWorkers() {
  if (workerMode === 'max') return Math.min(4, Math.max(2, logicalCpus));
  return baseSqliteWorkers;
}

function effectiveIoParallelism() {
  if (workerMode === 'max') return Math.min(4, Math.max(2, logicalCpus - 1));
  return baseIoParallelism;
}

export const WORKER_POLICY = Object.freeze({
  logicalCpus,
  totalMemoryGb,
  constrained,
  get workerMode() { return workerMode; },
  get heavyWorkers() { return effectiveHeavyWorkers(); },
  get sqliteWorkers() { return effectiveSqliteWorkers(); },
  get idleMs() { return baseIdleMs; },
  get queueMax() { return baseQueueMax; },
  get ioParallelism() { return effectiveIoParallelism(); },
});
