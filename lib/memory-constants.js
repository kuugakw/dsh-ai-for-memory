/**
 * Stable domain constants shared by the memory store, tools and exports.
 */

import { USAGE_FILE } from './usage.js';

/** Coarse classifications a staged record can carry. */
export const KINDS = [
  'action', 'screenshot', 'decision', 'reasoning', 'error', 'state', 'digest', 'unknown',
];

/** Risk levels understood by the decision review. */
export const RISKS = ['low', 'medium', 'high'];

/** Verification states for staged records. */
export const VERIFIES = ['pending', 'pass', 'fail', 'skip'];

/**
 * Format version written into persisted JSON records. Bump whenever the on-disk
 * shape changes in a way a reader must know about, so future migrations can
 * distinguish old data instead of guessing.
 */
export const SCHEMA_VERSION = 2;

/**
 * JSON files that live beside knowledge documents but are not documents
 * themselves: the relation graph, the promoted ledger and the usage log.
 * Every directory enumerator (cold scan, snapshot check, SQLite rebuild and
 * prewarm sizing) must ignore exactly these names.
 */
export const KNOWLEDGE_SIDECAR_FILENAMES = Object.freeze([
  '_graph.json',
  '_promoted.json',
  USAGE_FILE,
]);

/** The archive categories shipped with AI for Memory. */
export const CATEGORIES = [
  'ui_facts',
  'action_logs',
  'decisions_reasoning',
  'ui_maps',
  'errors_fixes',
  'behavior_tristate',
  'snapshots',
];

/**
 * Coarse kind -> archive category. This is deliberately a small, explicit
 * table instead of heuristics: the routing must be predictable.
 */
export const CATEGORY_MAP = Object.freeze({
  action: 'action_logs',
  screenshot: 'ui_facts',
  decision: 'decisions_reasoning',
  reasoning: 'decisions_reasoning',
  error: 'errors_fixes',
  state: 'behavior_tristate',
  digest: 'action_logs',
  unknown: 'action_logs',
});
