/**
 * Async facade over the SQLite mirror worker.
 *
 * One worker owns one database file. Calls are serialized by the worker's
 * message loop, which is what SQLite needs; the main thread never waits for
 * `busy_timeout` and can keep serving HTTP/MCP/streaming while a writer drains.
 */
import { Worker } from 'node:worker_threads';
import { WORKER_POLICY } from './worker-policy.js';


/** @typedef {{root: string, worker: Worker, pending: Map<number, {resolve: (value: any) => void, reject: (error: Error) => void}>, seq: number, ready: Promise<any> | null, idleTimer: any}} Client */

/** @type {Map<string, Client>} */
const clients = new Map();
/** @type {Map<string, Promise<any>>} */
const opening = new Map();

/** @param {any} client @param {Error} error */
function failClient(client, error) {
  for (const task of client.pending.values()) task.reject(error);
  client.pending.clear();
}

/** @param {Client} client @param {boolean} [terminate] */
function closeClient(client, terminate = true) {
  if (client.idleTimer) { clearTimeout(client.idleTimer); client.idleTimer = null; }
  // A concurrent call may still be waiting for a reply when another caller
  // closes this worker. Reject it before removing the client, otherwise the
  // worker-exit handler would skip it and the promise would never settle.
  if (client.pending.size > 0) failClient(client, new Error('SQLite worker closed'));
  if (clients.get(client.root) === client) clients.delete(client.root);
  if (terminate) {
    try { client.worker.terminate(); } catch { /* already gone */ }
  }
}

/** @param {Client} client */
function scheduleIdle(client) {
  if (client.idleTimer) clearTimeout(client.idleTimer);
  client.idleTimer = setTimeout(() => {
    if (clients.get(client.root) === client && client.pending.size === 0) closeClient(client);
  }, WORKER_POLICY.idleMs);
  client.idleTimer.unref?.();
}

/** @param {string} root @returns {Client} */
function createClient(root) {
  const worker = new Worker(new URL('./sqlite-worker.js', import.meta.url));
  /** @type {Client} */
  const client = { root, worker, pending: new Map(), seq: 0, ready: null, idleTimer: null };
  worker.on('message', (message) => {
    const task = message && client.pending.get(message.id);
    if (!task) return;
    client.pending.delete(message.id);
    if (message.ok) task.resolve(message.result);
    else task.reject(new Error(String(message.error ?? 'SQLite worker failed')));
    if (client.pending.size === 0) {
      worker.unref();
      scheduleIdle(client);
    }
  });
  worker.on('error', (error) => {
    if (clients.get(root) !== client) return;
    failClient(client, error instanceof Error ? error : new Error(String(error)));
    closeClient(client);
  });
  worker.on('exit', () => {
    if (clients.get(root) !== client) return;
    failClient(client, new Error('SQLite worker exited'));
    closeClient(client);
  });
  worker.unref();
  scheduleIdle(client);
  clients.set(root, client);
  return client;
}

/** @param {Client} client @param {string} op @param {any} payload */
function call(client, op, payload) {
  if (client.idleTimer) { clearTimeout(client.idleTimer); client.idleTimer = null; }
  const id = client.seq += 1;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!client.pending.has(id)) return;
      client.pending.delete(id);
      const error = new Error(`SQLite worker timed out: ${op}`);
      /** @type {any} */ (error).code = 'WORKER_TIMEOUT';
      failClient(client, error);
      closeClient(client);
      reject(error);
    }, WORKER_POLICY.taskTimeoutMs);
    timer.unref();
    client.pending.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    client.worker.ref();
    try {
      client.worker.postMessage({ id, op, ...payload });
    } catch (error) {
      client.pending.delete(id);
      clearTimeout(timer);
      if (client.pending.size === 0) client.worker.unref();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/** @param {string} root @returns {Promise<any>} */
export async function ensureSqliteAsync(root) {
  if (WORKER_POLICY.workersDisabled) {
    const error = new Error('workerMode=off：SQLite worker 已关闭');
    /** @type {any} */ (error).code = 'WORKER_DISABLED';
    throw error;
  }
  const key = String(root ?? '');
  let client = clients.get(key);
  if (!client) {
    const inFlight = opening.get(key);
    if (inFlight) return inFlight;
    const pending = (async () => {
      const deadline = Date.now() + 5000;
      while (clients.size >= WORKER_POLICY.sqliteWorkers) {
        const idle = [...clients.values()].find((candidate) => candidate.pending.size === 0);
        if (idle) {
          closeClient(idle);
          break;
        }
        if (Date.now() >= deadline) {
          const error = new Error('SQLite worker budget is busy');
          /** @type {any} */ (error).code = 'WORKER_BUSY';
          throw error;
        }
        await new Promise((resolve) => { setTimeout(resolve, 25).unref?.(); });
      }
      const created = createClient(key);
      if (!created.ready) {
        created.ready = call(created, 'open', { root: key }).catch((error) => {
          closeClient(created);
          throw error;
        });
      }
      return created.ready;
    })();
    opening.set(key, pending);
    try {
      return await pending;
    } finally {
      if (opening.get(key) === pending) opening.delete(key);
    }
  }
  if (client.idleTimer) { clearTimeout(client.idleTimer); client.idleTimer = null; }
  if (!client.ready) {
    client.ready = call(client, 'open', { root: key }).catch((error) => {
      closeClient(client);
      throw error;
    });
  }
  return client.ready;
}

/** @param {string} root @param {any[]} docs @param {string[]} ids */
export async function syncSqliteAsync(root, docs, ids) {
  await ensureSqliteAsync(root);
  const client = clients.get(String(root ?? ''));
  if (!client) throw new Error('SQLite worker is unavailable');
  return call(client, 'sync', { docs, ids });
}

/** @param {string} root @param {any} doc */
export async function upsertSqliteAsync(root, doc) {
  await ensureSqliteAsync(root);
  const client = clients.get(String(root ?? ''));
  if (!client) throw new Error('SQLite worker is unavailable');
  return call(client, 'upsert', { doc });
}

/** @param {string} root @param {string} docId */
export async function removeSqliteAsync(root, docId) {
  await ensureSqliteAsync(root);
  const client = clients.get(String(root ?? ''));
  if (!client) throw new Error('SQLite worker is unavailable');
  return call(client, 'remove', { docId });
}

/** @param {string} root @param {string} query @param {any} options */
export async function searchFtsAsync(root, query, options = {}) {
  await ensureSqliteAsync(root);
  const client = clients.get(String(root ?? ''));
  if (!client) throw new Error('SQLite worker is unavailable');
  return call(client, 'searchFts', { query, options });
}

export function sqliteWorkerStats() {
  let pending = 0;
  for (const client of clients.values()) pending += client.pending.size;
  return {
    workers: clients.size,
    pending,
    limit: WORKER_POLICY.workersDisabled ? 0 : WORKER_POLICY.sqliteWorkers,
  };
}

/** @param {string} root */
export async function closeSqliteAsync(root) {
  const key = String(root ?? '');
  const client = clients.get(key);
  if (!client) return;
  try { await call(client, 'close', {}); } catch { /* already gone */ }
  closeClient(client);
}

/** Close every per-root SQLite worker (plugin teardown). */
export async function closeAllSqliteAsync() {
  await Promise.all([...clients.keys()].map((key) => closeSqliteAsync(key)));
}
