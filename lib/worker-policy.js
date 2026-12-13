/**
 * Central worker budget.
 *
 * Worker threads are not free: each one has a V8 isolate, its own event loop
 * and its own copy of any corpus sent to it. The budget is therefore bounded by
 * BOTH CPU and memory, not by `availableParallelism()` alone. A 1000-core host
 * still gets at most four heavy workers; a 1-core host gets one IO slot, one
 * engine slot and (when memory is tiny) no workers at all.
 */
import fs from 'node:fs';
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

/** @param {string} name @returns {number} */
function numericEnv(name) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

/** @param {string} file @returns {number} */
function readCgroupLimit(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (raw === '' || raw === 'max') return 0;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

function detectedMemoryBytes() {
  const limits = [os.totalmem()];
  try {
    const constrained = typeof process.constrainedMemory === 'function' ? process.constrainedMemory() : 0;
    if (Number.isFinite(constrained) && constrained > 0) limits.push(constrained);
  } catch { /* older Node or platform without the hook */ }
  if (process.platform === 'linux') {
    const v2 = readCgroupLimit('/sys/fs/cgroup/memory.max');
    const v1 = readCgroupLimit('/sys/fs/cgroup/memory/memory.limit_in_bytes');
    if (v2 > 0) limits.push(v2);
    if (v1 > 0) limits.push(v1);
  }
  return Math.min(...limits);
}

const detectedCpus = typeof os.availableParallelism === 'function'
  ? os.availableParallelism()
  : (Array.isArray(os.cpus()) ? os.cpus().length : 1);
const logicalCpus = integerEnv('AI_FOR_MEMORY_CPUS', Math.max(1, detectedCpus), 1, 65_536);
const memoryGbOverride = numericEnv('AI_FOR_MEMORY_MEMORY_GB');
const totalMemoryGb = memoryGbOverride > 0 ? memoryGbOverride : detectedMemoryBytes() / (1024 ** 3);
const lowCpu = logicalCpus <= 4;
const lowMemory = totalMemoryGb < 8;
const constrained = lowCpu || lowMemory;
const tiny = logicalCpus <= 1 && totalMemoryGb < 2;

// Reserve memory for the main isolate, HTTP/MCP, and the OS. Two workers per
// 2 GB above that reserve keeps a 4 GB container at one worker; the cap stays
// four because more isolates mostly duplicate corpora instead of adding speed.
const memoryBudget = Math.max(1, Math.min(4, Math.floor((totalMemoryGb - 3) / 2)));
const coreBudget = logicalCpus <= 1 ? 1 : Math.min(4, logicalCpus - 1);

/**
 * @param {'auto'|'off'|'max'} next
 * @returns {'auto'|'off'|'max'} the previous mode, for the caller's undo
 */
export function configureWorkerMode(next) {
  const previous = workerMode;
  if (next === 'off' || next === 'max' || next === 'auto') workerMode = next;
  return previous;
}

/** @type {'auto'|'off'|'max'} */
let workerMode = 'auto';

function workersDisabled() {
  return workerMode === 'off' || (workerMode === 'auto' && tiny);
}

const baseHeavyWorkers = Math.min(
  integerEnv('AI_FOR_MEMORY_WORKERS', constrained ? 1 : Math.min(coreBudget, memoryBudget), 1, 4),
  memoryBudget,
);
const baseSqliteWorkers = Math.min(
  integerEnv('AI_FOR_MEMORY_SQLITE_WORKERS', constrained ? 1 : 2, 1, 4),
  memoryBudget,
);
const baseIdleMs = integerEnv(
  'AI_FOR_MEMORY_WORKER_IDLE_MS',
  tiny ? 30_000 : (constrained ? 60_000 : 120_000),
  5_000,
  3_600_000,
);
const baseQueueMax = integerEnv(
  'AI_FOR_MEMORY_WORKER_QUEUE',
  tiny ? 2 : (constrained ? 8 : 32),
  1,
  1024,
);
const baseIoParallelism = Math.max(1, Math.min(4, Math.floor(logicalCpus / 2)));
const baseQueueBytes = Math.max(16 * 1024 * 1024, memoryBudget * 128 * 1024 * 1024);
const baseTaskTimeoutMs = logicalCpus <= 1 ? 120_000 : (logicalCpus <= 4 ? 45_000 : 30_000);
const baseWorkerMinChars = logicalCpus <= 1
  ? 1024 * 1024
  : (logicalCpus <= 8 ? 256 * 1024 : 128 * 1024);
const baseCorpusCacheEntries = memoryBudget <= 1 ? 1 : (memoryBudget <= 2 ? 2 : 4);
// libuv reads this when the pool is first created. Set it as early as this
// module loads; an explicit operator value always wins.
if (process.env.UV_THREADPOOL_SIZE === undefined) {
  process.env.UV_THREADPOOL_SIZE = String(baseIoParallelism);
}

function effectiveHeavyWorkers() {
  if (workerMode === 'max') return Math.min(4, memoryBudget, Math.max(1, logicalCpus));
  return baseHeavyWorkers;
}

function effectiveSqliteWorkers() {
  if (workerMode === 'max') return Math.min(4, memoryBudget, Math.max(1, logicalCpus));
  return baseSqliteWorkers;
}

function effectiveIoParallelism() {
  if (workerMode === 'max') return Math.max(1, Math.min(4, logicalCpus));
  return baseIoParallelism;
}

export const WORKER_POLICY = Object.freeze({
  logicalCpus,
  totalMemoryGb,
  constrained,
  tiny,
  memoryBudget,
  coreBudget,
  get workerMode() { return workerMode; },
  get effectiveMode() { return workersDisabled() ? 'off' : workerMode; },
  get workersDisabled() { return workersDisabled(); },
  get heavyWorkers() { return effectiveHeavyWorkers(); },
  get sqliteWorkers() { return effectiveSqliteWorkers(); },
  get idleMs() { return baseIdleMs; },
  get queueMax() { return baseQueueMax; },
  get queueBytes() { return baseQueueBytes; },
  get ioParallelism() { return effectiveIoParallelism(); },
  get taskTimeoutMs() { return baseTaskTimeoutMs; },
  get workerMinChars() { return baseWorkerMinChars; },
  get corpusCacheEntries() { return baseCorpusCacheEntries; },
});
