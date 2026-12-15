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

/** @param {any} config @param {string} name */
export function isFeatureDisabled(config, name) {
  return Array.isArray(config?.disabledFeatures) && config.disabledFeatures.includes(name);
}

/**
 * Features whose automatic work lives outside the tool dispatcher are turned
 * off by forcing the corresponding config switches for that runtime path.
 * The stored config is untouched; the panel still shows the user's own values.
 * @param {any} config
 * @returns {any}
 */
export function featureRuntimeConfig(config) {
  const off = new Set(Array.isArray(config?.disabledFeatures) ? config.disabledFeatures : []);
  const next = { ...config };
  if (off.has('aim_context')) {
    next.autoEnabled = false;
    next.requestAnchor = false;
  }
  if (off.has('aim_memory') || off.has('aim_memory_admin')) next.autoSnapshot = false;
  if (off.has('aim_memory')) next.autoKnowledge = false;
  if (off.has('aim_search')) next.prefetchEnabled = false;
  if (off.has('aim_memory') || off.has('aim_search')) next.memoryTrigger = false;
  if (off.has('aim_decide')) next.autoDecisionLog = false;
  if (off.has('aim_user')) next.userProfileInject = false;
  return next;
}
