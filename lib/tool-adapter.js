/**
 * Tool registration adapter: schema compilation, argument validation, tool
 * scope cleanup and the memory-read ledger wrapper. This is the only module in
 * the tool-core split that depends on the DSH tool execution shape.
 */

import { validateArgumentsMessage } from './schema.js';
import { autoWrapMemoryReads, runWithMemoryLedger } from './egress.js';

// ---- tool schema helpers -------------------------------------------------

/**
 * Compile the implicit property map into the JSON Schema that `tools.register`
 * hands to the model: the property-level `required: true` is lifted to the
 * root `required` array and is not left on the property.
 * @param {any} properties
 */
export function compileParameterSchema(properties) {
  /** @type {Record<string, any>} */
  const result = {};
  const required = [];
  for (const [key, spec] of Object.entries(properties ?? {})) {
    if (spec === null || typeof spec !== 'object') continue;
    const { required: isRequired, ...rest } = spec;
    result[key] = rest;
    if (isRequired === true) required.push(key);
  }
  /** @type {any} */
  const schema = { type: 'object', properties: result };
  if (required.length > 0) schema.required = required;
  return schema;
}

/** Text-only tool output; `render` is required and must never be omitted. */
export const TEXT_OUTPUT = Object.freeze({
  schema: { type: 'string' },
  /** @param {any} _args @param {any} value */
  render: (_args, value) => [{ type: 'text', text: String(value) }],
});

/** Scopes created during one tool call, closed when its execute settles. */
export const toolScopes = new WeakMap();

/** @param {any} exec @param {any} scopes */
export function trackToolScopes(exec, scopes) {
  if (!exec || (typeof exec !== 'object' && typeof exec !== 'function')) return;
  let set = toolScopes.get(exec);
  if (!set) {
    set = new Set();
    toolScopes.set(exec, set);
  }
  set.add(scopes);
}

/** Close every scopes wrapper opened by this tool call. @param {any} exec */
export function closeToolScopes(exec) {
  const set = exec && (typeof exec === 'object' || typeof exec === 'function')
    ? toolScopes.get(exec)
    : null;
  if (!set) return;
  toolScopes.delete(exec);
  for (const scopes of set) {
    try { scopes.close?.(); } catch { /* best effort */ }
  }
}

/** Convert one raw definition into the shape `tools.register` accepts. @param {any} tool */
export function toRegistrableTool(tool) {
  const parameters = compileParameterSchema(tool.parameters);
  const execute = tool.execute;
  return {
    ...tool,
    parameters,
    // The schema is the contract; enforce it instead of only advertising it.
    // Invalid arguments come back as text (not a throw) so the model can fix
    // the call in the next step.
    /** @param {any} args @param {any} exec */
    execute: async (args, exec) => {
      const invalid = validateArgumentsMessage(parameters, args ?? {}, `${tool.name} 参数`);
      if (invalid !== '') return invalid;
      try {
        return await execute(args, exec);
      } finally {
        // A tool call is the lifetime of its SQLite handles. Closing here keeps
        // Windows from retaining a handle after the call and after a root switch.
        closeToolScopes(exec);
      }
    },
    output: tool.output ?? TEXT_OUTPUT,
  };
}


/**
 * Run one tool invocation inside the memory-read ledger (lib/egress.js) and let
 * the exit helper wrap a long, boundary-less result that came after a read.
 *
 * This is the last line of defence: formatters and actions are expected to
 * apply the boundary explicitly. Status-only actions opt out because they read
 * the store but return a message, not a body.
 */
export const AUTO_WRAP_EXEMPT = new Set(['aim_context:restore']);

/** @param {any} tool */
export function withMemoryLedger(tool) {
  const execute = tool.execute;
  if (typeof execute !== 'function') return tool;
  return {
    ...tool,
    /** @param {any} args @param {any} exec */
    execute: (args, exec) => runWithMemoryLedger(async () => {
      const result = await execute(args, exec);
      return autoWrapMemoryReads(`${tool.name}/${args?.action ?? ''}`, result, {
        exempt: AUTO_WRAP_EXEMPT.has(`${tool.name}:${args?.action ?? ''}`),
      });
    }),
  };
}
