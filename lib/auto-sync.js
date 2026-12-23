// @ts-check
/**
 * Optional device-local automatic Git synchronization.
 *
 * The scheduler is deliberately conservative:
 * - only roots with `enabled && auto` are considered;
 * - the plugin's export capability is checked before any network operation;
 * - local work is committed first, pull is fast-forward only, then push;
 *   divergence is reported and never silently merged;
 * - only one operation per root runs at a time, and a failed run is not retried
 *   in a tight loop (the next interval or turn end tries again).
 */

import { commitSync, initSync, pullSync, pushSync, readSyncConfig, syncStatus } from './git-sync.js';

/** @param {string} root */
function syncKey(root) {
  return String(root ?? '').trim().toLowerCase();
}

/**
 * Commit local work, pull fast-forward only, then push.
 * A missing remote `main` on a brand-new repo is bootstrapped with push.
 * @param {string} root
 */
export async function autoSyncOnce(root) {
  const config = readSyncConfig(root);
  if (!config.enabled) return { ok: false, skipped: true, stage: 'config', error: '网络同步未启用' };
  if (!config.auto) return { ok: false, skipped: true, stage: 'config', error: '自动同步未开启' };
  const before = await syncStatus(root);
  /** @type {any} */ let pull;
  let bootstrapped = false;
  if (!before.initialized) {
    const initialized = await initSync(root);
    if (!initialized.ok) return { ok: false, stage: 'init', error: initialized.error || '同步仓库初始化失败' };
    bootstrapped = true;
  }
  // Commit local work before fetching. This keeps a slow local edit from
  // blocking a fast-forward merge, while still refusing to create a merge
  // commit: if the histories diverged, pullSync stops and reports it.
  const committed = await commitSync(root);
  if (!committed.ok) return { ok: false, stage: 'commit', error: committed.error || '提交失败', committed };
  if (committed.stopped === true) {
    return { ok: true, skipped: true, stopped: true, stage: 'commit', message: committed.message };
  }
  const pulled = await pullSync(root);
  if (!pulled.ok) {
    const missingMain = /远端没有 main 分支/.test(String(pulled.error ?? ''));
    if (missingMain) {
      pull = { ok: true, skipped: true, bootstrap: true };
      bootstrapped = true;
    } else {
      return { ok: false, stage: 'pull', error: pulled.error || '拉取失败', pull: pulled, committed };
    }
  } else {
    pull = pulled;
  }
  const push = await pushSync(root);
  if (!push.ok) return { ok: false, stage: 'push', error: push.error || '推送失败', pull, push, committed };
  return { ok: true, pull, push, committed, bootstrapped };
}

/**
 * Create the in-process scheduler. The callback list is read on every tick so
 * roots registered later are picked up without restarting the plugin.
 *
 * @param {{
 *   listRoots: () => string[],
 *   canSync: () => boolean,
 *   onResult?: (root: string, result: any) => void,
 *   intervalMs?: number,
 * }} options
 */
export function createAutoSync(options) {
  const intervalMs = Math.max(5000, Number(options.intervalMs) || 60000);
  /** @type {Map<string, number>} */
  const lastRun = new Map();
  /** @type {Map<string, Promise<any>>} */
  const running = new Map();
  let stopped = false;
  let timer = /** @type {any} */ (null);

  /** @param {string} root */
  const runRoot = async (root) => {
    const key = syncKey(root);
    if (key === '') return null;
    const existing = running.get(key);
    if (existing) return existing;
    if (!options.canSync()) return null;
    const config = readSyncConfig(root);
    if (!config.enabled || !config.auto) return null;
    const now = Date.now();
    const previous = lastRun.get(key) ?? 0;
    if (now - previous < config.autoIntervalMinutes * 60_000) return null;
    lastRun.set(key, now);
    const task = autoSyncOnce(root)
      .then((result) => {
        if (typeof options.onResult === 'function') options.onResult(root, result);
        return result;
      })
      .catch((error) => {
        const result = { ok: false, stage: 'unexpected', error: String(error?.message ?? error) };
        if (typeof options.onResult === 'function') options.onResult(root, result);
        return result;
      })
      .finally(() => { running.delete(key); });
    running.set(key, task);
    return task;
  };

  const tick = async () => {
    if (stopped) return [];
    /** @type {string[]} */
    let roots;
    try { roots = options.listRoots(); } catch { roots = []; }
    /** @type {any[]} */
    const results = [];
    for (const root of Array.isArray(roots) ? roots : []) {
      if (stopped) break;
      const result = await runRoot(root);
      if (result) results.push({ root, ...result });
    }
    return results;
  };

  const start = () => {
    if (timer) return;
    timer = setInterval(() => { void tick(); }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    // Pull/commit once shortly after activation; startup must not block the
    // plugin load on a slow network.
    const first = setTimeout(() => { void tick(); }, 1500);
    if (typeof first.unref === 'function') first.unref();
  };

  const stop = () => {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
  };

  /** A turn end gives the scheduler a chance to run without waiting for the full interval. */
  const requestNow = (/** @type {string} */ root) => {
    if (stopped) return null;
    // Turn-end requests intentionally bypass the interval check by refreshing
    // only when the root has no recent run; runRoot still enforces the interval.
    return runRoot(root);
  };

  start();
  return { tick, stop, requestNow };
}
