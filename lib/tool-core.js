/**
 * Compatibility facade for the former tool-core module.
 *
 * The implementation is split by domain: execution context
 * (memory-context), retrieval orchestration (retrieval-orchestrator),
 * model-facing formatting (tool-format) and the DSH tool adapter
 * (tool-adapter). New code should import the domain module directly; this
 * facade keeps existing callers and the tools.js re-export stable.
 */

export * from './memory-context.js';
export * from './retrieval-orchestrator.js';
export * from './tool-format.js';
export * from './tool-adapter.js';
