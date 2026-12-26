/**
 * `aim_memory`: six-layer memory writes (stage/remember/learn/incident/status/archive).
 */

import { memoryContext, writeSource } from './memory-context.js';
import { pendingReviewCount, pendingReviewLine } from './tool-format.js';
import { runMemoryWriteAction } from './tool-memory-write.js';
import { runMemoryGraphAction } from './tool-memory-graph.js';
import { runMemoryAdminAction } from './tool-memory-admin.js';
import { MEMORY_TOOL_SCHEMA } from './tool-memory-schema.js';

/**
 * @param {any} config
 * @param {any} deps
 * @param {any} runtime
 * @returns {any}
 */
export function createMemoryTool(config, deps, runtime) {
  return {
      ...MEMORY_TOOL_SCHEMA,
      // Index assignment depends on the previous append; never run two writes together.
      isConcurrencySafe: () => false,
      /** @param {any} args */
      presentCall: (args) => ({
        card: 'generic',
        title: `AI for Memory · ${String(args?.action ?? 'memory')}`,
        kind: 'other',
        rawInput: args,
      }),
      /** @param {any} args @param {any} exec */
      async execute(args, exec) {
        const context = memoryContext(config, exec, deps, runtime);
        const action = args?.action;
        const requested = args?.scope === 'shared' ? 'shared' : 'session';
        const source = writeSource(context, requested);
        const store = source.store;
        const pendingLine = () => pendingReviewLine(pendingReviewCount([source]));
        /** @param {any} input @param {any} [options] */
        const remember = (input, options) => (typeof store.rememberAsync === 'function'
          ? store.rememberAsync(input, options)
          : Promise.resolve(store.remember(input, options)));

        const writeResult = await runMemoryWriteAction(action, {
          args, exec, context, source, store, remember, pendingLine, config,
        });
        if (writeResult !== undefined) return writeResult;

        const graphResult = await runMemoryGraphAction(action, { args, source, store, config });
        if (graphResult !== undefined) return graphResult;

        const adminResult = await runMemoryAdminAction(action, {
          args, context, requested, source, store, config, deps, remember, pendingLine,
        });
        if (adminResult !== undefined) return adminResult;

        throw new Error(`未知 action：${String(action)}`);
      },
  };
}
