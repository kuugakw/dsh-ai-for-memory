/**
 * Generic lazy worker-thread client.
 *
 * Every heavy worker needs the same lifecycle: one lazily created thread, a
 * pending-task map, per-task timeouts, idle retirement, and a shutdown epoch
 * that stops an old queued closure from touching a replacement thread. This
 * module owns that mechanics once; domain wrappers supply only the worker URL,
 * message shape and owner tag for the slot limiter.
 */
import { Worker } from 'node:worker_threads';
import { flushHeavyWorkerQueue } from './worker-limiter.js';
import { WORKER_POLICY } from './worker-policy.js';

/**
 * @typedef {{ ok: boolean, value?: any, error?: string }} WorkerReply
 * @typedef {{
 *   label: string,
 *   url: URL,
 *   owner: string,
 *   resolveMessage: (message: any) => WorkerReply,
 *   onReset?: () => void,
 * }} WorkerClientOptions
 */

/**
 * @param {WorkerClientOptions} options
 */
export function createWorkerClient(options) {
  const { label, url, owner, resolveMessage, onReset = () => {} } = options;
  /** @type {Worker | null} */
  let worker = null;
  let workerId = 0;
  let shutdownEpoch = 0;
  /** @type {any} */
  let idleTimer = null;
  /** @type {Map<number, {resolve: (value: any) => void, reject: (error: Error) => void}>} */
  const pending = new Map();

  /** @param {any} error */
  function failPending(error) {
    for (const task of pending.values()) task.reject(error);
    pending.clear();
  }

  function resetDomainState() {
    try {
      onReset();
    } catch {
      // Domain cache bookkeeping must never break worker teardown.
    }
  }

  function dispose() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    const old = worker;
    worker = null;
    resetDomainState();
    if (!old) return;
    try { old.terminate(); } catch { /* already gone */ }
  }

  function ensureWorker() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (worker) return worker;
    const created = new Worker(url);
    created.on('message', (message) => {
      const task = message && pending.get(message.id);
      if (!task) return;
      pending.delete(message.id);
      /** @type {WorkerReply} */
      let reply;
      try {
        reply = resolveMessage(message);
      } catch (error) {
        reply = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      if (!reply.ok) task.reject(new Error(String(reply.error ?? `${label} failed`)));
      else task.resolve(reply.value);
      if (pending.size === 0) {
        created.unref();
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          if (worker === created && pending.size === 0) dispose();
        }, WORKER_POLICY.idleMs);
        idleTimer.unref?.();
      }
    });
    created.on('error', (error) => {
      if (worker !== created) return;
      failPending(error instanceof Error ? error : new Error(String(error)));
      dispose();
    });
    created.on('exit', () => {
      // An old worker terminated by shutdown() may exit after a replacement has
      // already accepted tasks; it must not reject the new worker's requests.
      if (worker !== created) return;
      worker = null;
      resetDomainState();
      failPending(new Error(`${label} exited`));
    });
    worker = created;
    created.unref();
    return created;
  }

  /**
   * Send one task to the worker. The payload must not contain the request id;
   * this client owns it so every worker uses the same correlation key.
   * @param {Record<string, any>} payload
   * @param {() => void} [onPosted] called only after postMessage succeeds
   * @returns {Promise<any>}
   */
  function call(payload, onPosted) {
    let created;
    try {
      created = ensureWorker();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    const id = ++workerId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        const error = new Error(`${label} timed out`);
        /** @type {any} */ (error).code = 'WORKER_TIMEOUT';
        failPending(error);
        dispose();
        reject(error);
      }, WORKER_POLICY.taskTimeoutMs);
      timer.unref();
      pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      created.ref();
      try {
        created.postMessage({ ...payload, id });
        onPosted?.();
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        if (pending.size === 0) created.unref();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** Increment the epoch, reject queued work for this owner, then stop. */
  function shutdown() {
    shutdownEpoch += 1;
    flushHeavyWorkerQueue(undefined, owner);
    failPending(new Error(`${label} shut down`));
    dispose();
  }

  return {
    get epoch() { return shutdownEpoch; },
    call,
    shutdown,
  };
}
