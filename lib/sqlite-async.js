/**
 * Async facade over the SQLite mirror worker.
 *
 * One worker owns one database file. Calls are serialized by the worker's
 * message loop, which is what SQLite needs; the main thread never waits for
 * `busy_timeout` and can keep serving HTTP/MCP/streaming while a writer drains.
 */
import { Worker } from 'node:worker_threads';

const TASK_TIMEOUT_MS = 30_000;

/** @typedef {{root: string, worker: Worker, pending: Map<number, {resolve: (value: any) => void, reject: (error: Error) => void}>, seq: number, ready: Promise<any> | null}} Client */

/** @type {Map<string, Client>} */
const clients = new Map();

/** @param {any} client @param {Error} error */
function failClient(client, error) {
  for (const task of client.pending.values()) task.reject(error);
  client.pending.clear();
}

/** @param {string} root @returns {Client} */
function createClient(root) {
  const worker = new Worker(new URL('./sqlite-worker.js', import.meta.url));
  /** @type {Client} */
  const client = { root, worker, pending: new Map(), seq: 0, ready: null };
  worker.on('message', (message) => {
    const task = message && client.pending.get(message.id);
    if (!task) return;
    client.pending.delete(message.id);
    if (message.ok) task.resolve(message.result);
    else task.reject(new Error(String(message.error ?? 'SQLite worker failed')));
    if (client.pending.size === 0) worker.unref();
  });
  worker.on('error', (error) => {
    if (clients.get(root) !== client) return;
    clients.delete(root);
    failClient(client, error instanceof Error ? error : new Error(String(error)));
    try { worker.terminate(); } catch { /* already gone */ }
  });
  worker.on('exit', () => {
    if (clients.get(root) !== client) return;
    clients.delete(root);
    failClient(client, new Error('SQLite worker exited'));
  });
  worker.unref();
  clients.set(root, client);
  return client;
}

/** @param {Client} client @param {string} op @param {any} payload */
function call(client, op, payload) {
  const id = client.seq += 1;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!client.pending.has(id)) return;
      client.pending.delete(id);
      const error = new Error(`SQLite worker timed out: ${op}`);
      failClient(client, error);
      if (clients.get(client.root) === client) clients.delete(client.root);
      try { client.worker.terminate(); } catch { /* already gone */ }
      reject(error);
    }, TASK_TIMEOUT_MS);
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
export function ensureSqliteAsync(root) {
  const key = String(root ?? '');
  let client = clients.get(key);
  if (!client) client = createClient(key);
  if (!client.ready) {
    client.ready = call(client, 'open', { root: key }).catch((error) => {
      if (clients.get(key) === client) clients.delete(key);
      try { client.worker.terminate(); } catch { /* already gone */ }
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

/** @param {string} root */
export async function closeSqliteAsync(root) {
  const key = String(root ?? '');
  const client = clients.get(key);
  if (!client) return;
  clients.delete(key);
  try { await call(client, 'close', {}); } catch { /* already gone */ }
  try { client.worker.terminate(); } catch { /* already gone */ }
}
