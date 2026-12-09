/**
 * Per-process tool invocation counters for the panel's live status card.
 *
 * Counts names, actions, success/failure and the last call time only. Arguments
 * and outputs never enter the record: a memory call carries user text, and the
 * panel only needs to show that the code ran and whether it failed.
 */

/** Upper bound on distinct (tool, action) pairs kept per process. */
const MAX_ACTION_KEYS = 200;

/**
 * One counter update. Returns the stats object (created on first call).
 *
 * @param {any} runtime
 * @param {string} name
 * @param {string} [action]
 * @param {boolean} [ok]
 * @param {number} [now]
 * @returns {any}
 */
export function recordToolInvocation(runtime, name, action = '', ok = true, now = Date.now()) {
  if (!runtime || typeof runtime !== 'object') return null;
  const tool = typeof name === 'string' && name !== '' ? name : 'unknown';
  const cleanAction = typeof action === 'string' ? action : '';
  const stats = runtime.toolStats && typeof runtime.toolStats === 'object'
    ? runtime.toolStats
    : (runtime.toolStats = {
      total: 0,
      failed: 0,
      byTool: {},
      byAction: {},
      lastAt: '',
      lastTool: '',
      lastAction: '',
      lastOk: true,
    });
  stats.total = Number(stats.total ?? 0) + 1;
  if (ok === false) stats.failed = Number(stats.failed ?? 0) + 1;
  stats.byTool = stats.byTool && typeof stats.byTool === 'object' ? stats.byTool : {};
  stats.byAction = stats.byAction && typeof stats.byAction === 'object' ? stats.byAction : {};
  stats.byTool[tool] = Number(stats.byTool[tool] ?? 0) + 1;
  if (cleanAction !== '') {
    const key = `${tool}:${cleanAction}`;
    // Only the existing keys are incremented once the cap is reached: a runaway
    // caller must not grow the dashboard payload without bound.
    if (Object.hasOwn(stats.byAction, key) || Object.keys(stats.byAction).length < MAX_ACTION_KEYS) {
      stats.byAction[key] = Number(stats.byAction[key] ?? 0) + 1;
    }
  }
  stats.lastAt = new Date(Number.isFinite(now) ? now : Date.now()).toISOString();
  stats.lastTool = tool;
  stats.lastAction = cleanAction;
  stats.lastOk = ok !== false;
  return stats;
}

/**
 * Wrap a raw tool so every invocation reaches `recordToolInvocation`.
 *
 * The wrapper keeps the original `execute` signature and rethrows failures, so
 * schema validation, the memory ledger and error text behave unchanged. It is
 * applied inside `createTools`, before `toRegistrableTool`, so both the DSH tool
 * dispatcher and the MCP/panel path are counted exactly once.
 *
 * @param {any} tool
 * @param {any} runtime
 * @returns {any}
 */
export function withToolStats(tool, runtime) {
  if (!tool || typeof tool.execute !== 'function') return tool;
  if (tool.__aimInvocationStats === true) return tool;
  const execute = tool.execute;
  const name = typeof tool.name === 'string' && tool.name !== '' ? tool.name : 'tool';
  return {
    ...tool,
    __aimInvocationStats: true,
    /** @param {any} args @param {any} exec */
    execute: async (args, exec) => {
      let ok = true;
      try {
        return await execute(args, exec);
      } catch (error) {
        ok = false;
        throw error;
      } finally {
        try {
          recordToolInvocation(runtime, name, typeof args?.action === 'string' ? args.action : '', ok);
        } catch {
          // Statistics must never break a tool call.
        }
      }
    },
  };
}
