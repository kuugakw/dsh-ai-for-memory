/**
 * Canonical model-facing tool names for the plugin.
 *
 * Kept separate from tools.js so config validation, the state API and the tool
 * selector all share one list without importing tool implementations.
 */

export const MEMORY_TOOL_NAMES = Object.freeze([
  'aim_memory',
  'aim_search',
  'aim_related',
  'aim_context',
  'aim_decide',
  'aim_user',
  'aim_skill',
  'aim_memory_admin',
  'aim_api',
  'aim_ask',
  'aim_repair',
]);

export const CORE_TOOL_NAMES = Object.freeze([
  'aim_memory',
  'aim_search',
  'aim_related',
  'aim_context',
  'aim_decide',
  'aim_user',
  'aim_skill',
]);
