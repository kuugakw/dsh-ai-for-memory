/**
 * Tool definitions: createTools() and the core/full selection helpers.
 *
 * Formatting, workspace resolution and retrieval helpers live in their
 * domain modules; tool-core.js remains the compatibility facade re-exported
 * here for existing callers.
 */

import { withMemoryLedger } from './tool-adapter.js';
import { withToolStats } from './tool-stats.js';

export * from './tool-core.js';

import { createSkillTool } from './tools-skill.js';
import { createUserTool } from './tools-user.js';
import { createDecideTool } from './tools-decide.js';
import { createApiTool } from './tools-api.js';
import { createContextTool } from './tools-context.js';
import { createSearchTool } from './tools-search.js';
import { createRelatedTool } from './tools-related.js';
import { createMemoryTool } from './tools-memory.js';
import { createRepairTool } from './tools-repair.js';
import { createAskTool } from './tools-ask.js';
import { CORE_TOOL_NAMES } from './tool-names.js';

/**
 * Build the model-facing tools.
 *
 * @param {ReturnType<typeof import('./config.js').normalizeConfig>} config
 * @param {any} [deps]
 * @param {any} [runtime]
 * @returns {any[]} raw definitions (parameters still a property map).
 */
export function createTools(config, deps = /** @type {any} */ ({}), runtime = { counters: new Map(), pending: new Map(), activity: new Map() }) {
  const tools = [
    createMemoryTool(config, deps, runtime),
    createUserTool(config, deps, runtime),
    createSkillTool(config, deps, runtime),
    createSearchTool(config, deps, runtime),
    createRelatedTool(config, deps, runtime),
    createApiTool(config, deps, runtime),
    createDecideTool(config, deps, runtime),
    createContextTool(config, deps, runtime),
    createAskTool(config, deps, runtime),
    createRepairTool(config, deps, runtime),
  ];
  // Split the memory tool. Its 15 actions and 35 parameters cost ~3.8k chars on
  // every request; the administrative actions (snapshot/list/export/…) are rare
  // enough to live in a second schema that only `toolsMode: 'full'` registers.
  // Both entries share one executor, so the panel and direct callers keep
  // working for every action.
  const memoryTool = /** @type {any} */ (tools.find((tool) => tool.name === 'aim_memory'));
  if (memoryTool && memoryTool.parameters) {
    const params = /** @type {Record<string, any>} */ (memoryTool.parameters);
    /** @param {string[]} keys */
    const pick = (keys) => Object.fromEntries(keys
      .filter((key) => Object.hasOwn(params, key))
      .map((key) => [key, params[key]]));
    const coreKeys = ['action', 'scope', 'content', 'kind', 'source', 'risk', 'verify',
      'category', 'text', 'user_stated', 'tags', 'items', 'title', 'what_happened', 'impact', 'cause',
      'fix', 'prevention', 'severity', 'incident_status', 'status', 'occurred_at',
      'doc_id', 'confirm', 'url', 'confidence', 'from', 'to', 'relation', 'relation_id',
      'weight', 'evidence', 'aliases', 'description', 'concept_id', 'method',
      'name', 'limit', 'min_score'];
    const adminKeys = ['action', 'scope', 'name', 'state', 'snapshot_id', 'doc_id',
      'dest', 'types', 'format', 'full', 'apply', 'force', 'restore',
      'dry_run', 'limit', 'file', 'strategy'];
    const adminParameters = pick(adminKeys);
    adminParameters.action = {
      ...params.action,
      enum: ['snapshot', 'restore', 'restorepoints', 'list', 'promote', 'forget', 'index', 'export', 'import', 'sweep', 'diagnose'],
      description: 'snapshot(name,state)；restore(snapshot_id)；restorepoints；list；promote；'
        + 'forget(doc_id)；index；export；import=导入完整快照（默认预演）；sweep=归档过期知识（默认预演）；diagnose=存储异常自诊断。',
    };
    memoryTool.parameters = pick(coreKeys);
    const index = tools.indexOf(memoryTool);
    tools.splice(index + 1, 0, /** @type {any} */ ({
      name: 'aim_memory_admin',
      description: '记忆管理动作：快照、恢复、列表、导出、重建索引、提升、删除、清理、存储自诊断。'
        + '默认只在 toolsMode=full 注册，或由 enabledTools 显式包含；写入用 aim_memory，检索用 aim_search。'
        + '默认预演，确认后传 apply=true。',
      parameters: adminParameters,
      execute: memoryTool.execute,
      output: memoryTool.output,
      // Reuse the memory tool's call card and write serialization; without
      // these the admin surface would register with no presentCall and could
      // be displayed as an anonymous call.
      presentCall: memoryTool.presentCall,
      isConcurrencySafe: memoryTool.isConcurrencySafe,
    }));
  }
  // `aim_user` is part of the core set: the user layer is a correction/extension
  // channel for the knowledge base, and `userProfileInject` only controls the
  // automatic injection. An explicit `enabledTools` list can still drop it.
  return tools.map((tool) => withToolStats(withMemoryLedger(tool), runtime));
}

export { CORE_TOOL_NAMES, MEMORY_TOOL_NAMES } from './tool-names.js';

/**
 * Filter the full tool set down to the configured registration mode.
 * @param {any[]} tools
 * @param {string} [mode]
 * @param {string[] | null} [enabledTools]
 * @param {string[]} [disabledFeatures]
 */
export function selectTools(tools, mode = 'core', enabledTools = null, disabledFeatures = []) {
  const off = new Set(Array.isArray(disabledFeatures) ? disabledFeatures : []);
  const active = tools.filter((tool) => !off.has(tool.name));
  if (Array.isArray(enabledTools)) {
    const wanted = new Set(enabledTools);
    return active.filter((tool) => wanted.has(tool.name));
  }
  if (mode === 'full') return active;
  const core = new Set(CORE_TOOL_NAMES);
  return active.filter((tool) => core.has(tool.name));
}

// ---- plugin entry --------------------------------------------------------

/**
 * Context management: archive and clear the conversation window with the
 * configured policy. Auto mode also does this every N turns; manual mode only
 * reacts to explicit `aim_context` tool calls. The default policy is
 * topic-aware: the turns that still share the current topic stay verbatim, and
 * only the ones the conversation has moved away from are replaced — after their
 * full text has been archived, so `restore` can always bring them back.
 *
 * A manual clear requested inside a tool call is applied at the next
 * `agent/pre-step`: the previous tool result is already committed, so the
 * surface replacement cannot split a tool call/result pair and the old context
 * is gone before the next model request. `turn/end` remains the fallback when
 * the turn does not issue another request. Subagents are skipped.
 */
/**
 * One contiguous surface prefix that a hard reset may replace, or `null`.
 *
 * A hard reset promises "archive everything, then leave only what the task in
 * progress still needs". Two things used to break that promise:
 *
 * - Per-turn ranges: one earlier partial clear leaves a turn whose nodes are no
 *   longer contiguous, `turnRange` refuses it forever, and the reset degrades
 *   into "clear the newest turn" on every pass.
 * - Turn granularity: a real DSH task is one long turn full of tool steps, so
 *   "keep the running turn" keeps the whole window and a mid-task reset can
 *   never fire at all.
 *
 * The prefix form has neither problem: it starts right after the system prompt
 * and ends at the first node of the block being kept, so it is contiguous by
 * construction. Inside the running turn the kept block starts at a **step**
 * boundary (the last `keepRecentSteps` steps stay verbatim), and a step
 * boundary is safe because every tool call is answered by a `tool/result`
 * before the next step starts — the cut never lands between a call and its
 * result.
 *
 * @param {any} session live DSH session (needs `surface.nodes` and `eventAt`)
 * @param {Array<any>} turns `collectTurns()` output, oldest first
 * @param {number|{keepRecentTurns?: number, keepRecentSteps?: number}} options
 *   a number keeps the same meaning as `keepRecentTurns`
 * @returns {{run: object, keptTurns: Array<any>}|null}
 */
