/**
 * Shared tool-layer helpers: schema compilation, workspace/scope resolution,
 * result formatting, retrieval orchestration and chat-source helpers.
 *
 * Split out of tools.js so the tool definitions stay readable; tools.js
 * re-exports this module, so existing callers keep importing from tools.js.
 */

import { createHash } from 'node:crypto';
import { validateArgumentsMessage } from './schema.js';
import path from 'node:path';
import { MemoryScopes, sessionKey, shortSessionId } from './scopes.js';
import { findDuplicate, stripInjectedText, withTokens } from './knowledge.js';
import { ensureDefaultMemoryDirIgnored } from './gitignore.js';
import { markActivity } from './activity.js';

import { CATEGORIES, clip, errorMessage } from './util.js';
import { defaultRegistryDir, rememberRoot } from './registry.js';
import { autoWrapMemoryReads, runWithMemoryLedger, tagMemory, taggedText, wrapMemoryData } from './egress.js';
import { buildContextSnapshot } from './context.js';

import { chat as externalChat, embed as externalEmbed, externalConfigFrom, rerank as externalRerank } from './external.js';

import { embeddingIdentity, ragCandidates, ragModeStatus, rerankCandidates } from './rag.js';
import { ragCandidatesOnWorker } from './rag-async.js';



import { effectivePluginConfig, localRerankFallbacks } from './model-routing.js';
import { retrievalModeForSession, freezeRetrievalMode } from './retrieval-session.js';
import { RRF_K, applyDisclosure, reciprocalRankFusion } from './retrieval.js';
import { RETRIEVAL_DEFAULTS } from './retrieval-defaults.js';
import { corpusWorkerKey, workerCorpusDocs } from './corpus-key.js';
import { detectPolarityConflicts } from './polarity.js';
import { detectClaimConflicts } from './claims.js';
import { expandQueryWithContext, queryVariants, shouldPreferLocalQuery } from './query-understanding.js';
import { USAGE_BOOST, weightLabel } from './usage.js';
import { citationRef } from './citations.js';




import { normalizeDirectoryName } from './config.js';

const RAG_EMBED_RETRY_MS = 30_000;
// Query embeddings are deterministic for one embedding space and variant set.
// A large task repeats the same follow-up wording across steps; caching the
// successful vectors avoids paying cloud latency/queue budget again without
// caching document text. A miss or a new embedding space simply refetches.
const QUERY_EMBED_CACHE_MS = 120_000;
const QUERY_EMBED_CACHE_MAX = 64;
const queryEmbedCache = new Map();
// A dead embedding endpoint used to be retried on every search, so one broken
// local service produced a fresh ECONNREFUSED warning and a timeout on every
// query. Remember the failure per embedding space and fall back immediately for
// a short window; a successful call clears it.
const ragEmbedFailureUntil = new Map();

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

// ---- workspace / store ---------------------------------------------------

/**
 * Session workspace.
 *
 * Prefers the `workingDirectory` service, which tracks the session's *current*
 * effective directory after a `cd`; falls back to the recorded header cwd, then
 * the process directory. This keeps memory attached to the project the user is
 * actually working in.
 *
 * @param {any} exec
 * @param {any} workingDirectory
 */
export function workspaceOf(exec, workingDirectory) {
  const session = exec?.agent?.session;
  if (workingDirectory && typeof workingDirectory.get === 'function' && session) {
    try {
      const current = workingDirectory.get(session);
      if (typeof current === 'string' && current.length > 0) return current;
    } catch {
      // Fall back to the committed header location below.
    }
  }
  const cwd = session?.header?.cwd;
  if (typeof cwd === 'string' && cwd.length > 0) return cwd;
  return process.cwd();
}

/**
 * Memory root for one call. Config `root` wins; relative values anchor at the workspace.
 * @param {any} config
 * @param {any} exec
 * @param {any} workingDirectory
 */
export function rootFor(config, exec, workingDirectory) {
  const workspace = workspaceOf(exec, workingDirectory);
  if (typeof config.root === 'string' && config.root.trim() !== '') {
    return path.isAbsolute(config.root) ? config.root : path.join(workspace, config.root);
  }
  const directory = normalizeDirectoryName(config.directoryName);
  if (directory === null) throw new Error('directoryName 必须是工作区下的单个相对目录名');
  return path.join(workspace, directory);
}

/** Store options shared by every scope. @param {any} config */
export function storeOptions(config) {
  return {
    maxContentChars: config.maxContentChars,
    maxSnapshotBytes: config.maxSnapshotBytes,
    contextRawBudgetBytes: config.contextRawBudgetBytes,
    defaultTopK: config.defaultTopK,
    bm25K1: config.bm25K1,
    bm25B: config.bm25B,
    recencyWeight: config.recencyWeight,
    recencyGapFill: config.recencyGapFill,
    ttlDays: config.ttlDays,
    redactSecrets: config.redactSecrets,
    knowledgeBackend: config.knowledgeBackend,
    storageBackend: config.storageBackend,
    stagingRetentionDays: config.stagingRetentionDays,
    contextRetentionDays: config.contextRetentionDays,
    decisionRetentionDays: config.decisionRetentionDays,
    autoDecisionRetentionDays: config.autoDecisionRetentionDays,
    backupRetentionDays: config.backupRetentionDays,
  };
}

/** Conversation id of the current call, or `''` when there is none. @param {any} exec */
export function sessionOf(exec) {
  const id = exec?.agent?.session?.id;
  if (typeof id === 'string') return id;
  if (typeof id === 'number') return String(id);
  return '';
}

/** Facts worth persisting next to a conversation's memory. @param {any} exec @param {any} workspace */
export function sessionMetaFrom(exec, workspace) {
  const header = exec?.agent?.session?.header ?? {};
  /** @type {Record<string, any>} */
  const meta = { workspace };
  if (typeof header.parentSession === 'string' && header.parentSession !== '') {
    meta.parent_session_id = header.parentSession;
  }
  if (typeof header.agentPreset === 'string' && header.agentPreset !== '') {
    meta.agent_preset = header.agentPreset;
  }
  if (typeof header.origin === 'string' && header.origin !== '') meta.origin = header.origin;
  return meta;
}

/** Scopes wrapper for one memory root. @param {string} root @param {any} config */
export function createScopes(root, config) {
  return new MemoryScopes(root, storeOptions(config));
}

/**
 * Resolve everything one tool call needs: the root, the scopes wrapper and the
 * calling conversation.
 *
 * @returns {{scopes: MemoryScopes, sessionId: string, workspace: string, root: string, meta: any, gitignore?: any, [key: string]: any}}
 * @param {any} config
 * @param {any} exec
 * @param {any} [deps]
 * @param {any} [runtime]
 */
export function memoryContext(config, exec, deps = /** @type {any} */ ({}), runtime = undefined) {
  const workspace = workspaceOf(exec, deps.workingDirectory);
  const root = rootFor(config, exec, deps.workingDirectory);
  // Protect the common case: `<project>/.ai-for-memory/` sits inside the user's
  // git worktree and holds full conversation text. If the project already has a
  // `.gitignore`, add the directory before its first creation so `git add .`
  // cannot sweep the archive into a public repository. Custom roots are left
  // alone; the README tells users to ignore those themselves.
  let gitignore;
  try {
    gitignore = ensureDefaultMemoryDirIgnored(root, workspace, config.directoryName);
  } catch (error) {
    // Never let a read-only `.gitignore` block memory writes, but keep the
    // warning so status/panel can tell the user the archive is unprotected.
    gitignore = { changed: false, reason: 'error', warning: `无法检查 .gitignore：${errorMessage(error)}` };
  }
  const registryDir = deps.registryDir ?? defaultRegistryDir();
  try {
    // Record every root the agent touches so the panel can list it later.
    rememberRoot(root, workspace, registryDir);
  } catch {
    // A read-only home must not break memory writes.
  }
  const sessionId = sessionOf(exec);
  if (runtime && sessionId !== '') markActivity(runtime, sessionId);
  const scopes = createScopes(root, config);
  trackToolScopes(exec, scopes);
  return {
    scopes,
    sessionId,
    workspace,
    root,
    meta: sessionMetaFrom(exec, workspace),
    gitignore,
  };
}

// ---- conversation activity ----------------------------------------------

/** Human label for a conversation row shown next to the own conversation. @param {any} row @param {string} [ownKey] */
export function conversationLabel(row, ownKey = '') {
  if (typeof row?.scope === 'string') return row.scope === 'shared' ? '共享' : '本对话';
  const key = String(row?.key ?? row?.session_key ?? '');
  const isOwn = ownKey !== '' && key === ownKey;
  const prefix = isOwn ? '本对话' : '对话';
  const name = String(row?.name ?? '').trim();
  if (name !== '') return `${prefix} ${name}`;
  const sessionId = String(row?.sessionId ?? row?.session_id ?? '');
  if (sessionId !== '') return `${prefix} ${shortSessionId(sessionId)}`;
  return `${prefix} ${key.slice(-6) || '未知'}`;
}

/**
 * Whether one conversation may read another one's memory.
 *
 * Three grants, widest last:
 *
 * - a conversation always reads itself;
 * - `public: true` opens it to every conversation (the original behaviour);
 * - `viewers: [session-id …]` opens it to a named list only, which is what
 *   "A 只对 B 开放" means: B may search and restore A's archives, C may not.
 *
 * The reader is matched by Session id and by conversation key, so a grant keeps
 * working whether it was stored from the panel (id) or from an older row (key).
 *
 * @param {{key?: string, sessionId?: string, public?: boolean, viewers?: string[], [key: string]: any}} row
 * @param {string|null} readerKey - conversation key of the caller
 * @param {string} readerSessionId - Session id of the caller
 */
export function scopeVisibleTo(row, readerKey, readerSessionId) {
  if (row === null || typeof row !== 'object') return false;
  if (readerKey !== null && row.key === readerKey) return true;
  if (row.public === true) return true;
  const viewers = Array.isArray(row.viewers) ? row.viewers : [];
  if (viewers.length === 0) return false;
  if (readerKey !== null && viewers.includes(readerKey)) return true;
  return readerSessionId !== '' && viewers.includes(readerSessionId);
}

/**
 * Every readable source for one call, in read order.
 *
 * `session` = only the calling conversation (falls back to shared when the call
 * has no Session), `shared` = only the root-level layer, `all` = the calling
 * conversation first, then every other conversation, then the shared layer.
 *
 * @returns {Array<any>}
 * @param {any} context
 * @param {string} [scope]
 */
export function memorySources(context, scope = 'session') {
  const { scopes, sessionId, meta } = context;
  const ownKey = sessionId === '' ? null : sessionKey(sessionId);
  const shared = {
    store: scopes.sharedStore(), scope: 'shared', key: '', sessionId: '', label: '共享', meta: {},
  };
  if (scope === 'shared') return [shared];
  let own = null;
  if (ownKey !== null) {
    const resolved = scopes.sessionStoreFor(sessionId, meta);
    own = {
      store: resolved.store, scope: 'session', key: ownKey, sessionId, label: '本对话', meta: resolved.meta,
    };
  }
  if (scope === 'session') return own ? [own] : [shared];

  const sources = own ? [own] : [];
  for (const row of /** @type {any[]} */ (scopes.listSessions())) {
    if (ownKey !== null && row.key === ownKey) continue;
    // A conversation that is not open to this caller is invisible: no
    // cross-conversation search, no restored contexts, no merged panel view.
    // `public` opens it to everyone; `viewers` opens it to a named list only; a
    // missing field is private, not open.
    if (!scopeVisibleTo(row, ownKey, sessionId)) continue;
    sources.push({
      store: scopes.sessionStore(row.key),
      scope: 'session',
      key: row.key,
      sessionId: row.sessionId,
      label: conversationLabel(row, ownKey ?? ''),
      meta: row,
    });
  }
  if (scopes.sharedHasData()) sources.push(shared);
  return sources;
}

/**
 * Conversations the caller may read: its own plus every one it was granted.
 *
 * Used by the status/sessions summaries so a conversation the caller was not
 * granted never leaks its name or size.
 * @param {any} context
 */
export function readableConversations(context) {
  const { scopes, sessionId } = context;
  const ownKey = sessionId === '' ? null : sessionKey(sessionId);
  return /** @type {any[]} */ (scopes.listSessions()).filter((row) => scopeVisibleTo(row, ownKey, sessionId));
}

/** Count of conversations hidden from this caller by their access setting. @param {any} context */
export function closedConversationCount(context) {
  const { scopes, sessionId } = context;
  const ownKey = sessionId === '' ? null : sessionKey(sessionId);
  return /** @type {any[]} */ (scopes.listSessions()).filter((row) => !scopeVisibleTo(row, ownKey, sessionId)).length;
}

/** The one store a write targets. @param {any} context @param {string} [scope] */
export function writeSource(context, scope = 'session') {
  return memorySources(context, scope === 'shared' ? 'shared' : 'session')[0];
}

/** All conversation stores plus shared, for a cross-conversation lookup. @param {any} context */
export function lookupSources(context) {
  const sources = memorySources(context, 'all');
  if (sources.every((source) => source.scope !== 'shared')) sources.push(memorySources(context, 'shared')[0]);
  return sources;
}

// ---- formatting ----------------------------------------------------------

/** Format one store's layer counts as the human summary lines. @param {any} status */
export function formatLayers(status) {
  const lines = [];
  lines.push(`过程记录层：${status.staging.files} 个文件 / ${status.staging.entries} 条记录`);
  const archive = Object.entries(status.archive);
  lines.push(archive.length > 0
    ? `归档层：${archive.map(([category, count]) => `${category}=${count}`).join('，')}`
    : '归档层：空');
  lines.push(status.snapshots.count > 0
    ? `快照层：${status.snapshots.count} 个（最新 ${status.snapshots.latest}）`
    : '快照层：空');
  const knowledgeCategories = Object.entries(status.knowledge.categories);
  lines.push(knowledgeCategories.length > 0
    ? `知识库：${status.knowledge.documents} 篇（${knowledgeCategories.map(([category, count]) => `${category}=${count}`).join('，')}）`
    : '知识库：空');
  const knowledgeSources = Object.entries(status.knowledge.sources ?? {});
  if (knowledgeSources.length > 0) {
    lines.push(`知识来源：${knowledgeSources.map(([from, count]) => `${from}=${count}`).join('，')}`);
  }
  if (status.knowledge.relations && Number(status.knowledge.relations.relations) > 0) {
    lines.push(`知识关联：${status.knowledge.relations.concepts} 个概念，${status.knowledge.relations.relations} 条关系`
      + `（${status.knowledge.relations.unverified} 条待确认）`);
  }
  lines.push(`待提炼：约 ${status.knowledge.pending ?? 0} 条（promote 预览/写入，learn 直接写知识）`);
  if ((status.knowledge.pendingUpdates ?? 0) > 0) {
    lines.push(`待确认知识：${status.knowledge.pendingUpdates} 条`
      + '（自动提炼候选或旧版本更新提议，尚未写入；面板知识库页可接受、改正后接受或忽略）');
  }
  const conflicts = status.knowledge.conflicts ?? { open: 0, items: [] };
  if (conflicts.open > 0) {
    const latest = Array.isArray(conflicts.items) ? conflicts.items[0] : null;
    lines.push(`知识冲突：${conflicts.open} 条未确认（记在 knowledge/conflicts.jsonl，只做审计，`
      + '不会自动写入；面板知识库页可查看，确认后才覆盖）'
      + (latest ? `\n  最近：${clip(latest.text, 80)}` : ''));
  }
  // One layer, two kinds: routine turn activity (observed) and reviewed risk
  // decisions (aim_decide). Reporting them together was what made the layer
  // look like an audit dump; report the split explicitly.
  const observedDecisions = status.decisions.byOutcome.observed ?? 0;
  const reviewedDecisions = Math.max(0, status.decisions.total - observedDecisions);
  const reviewedOutcomes = Object.entries(status.decisions.byOutcome)
    .filter(([outcome]) => outcome !== 'observed')
    .map(([outcome, count]) => `${outcome}=${count}`).join('，');
  lines.push(`决策记录：${status.decisions.total} 条（常规 ${observedDecisions}，风险审查 ${reviewedDecisions}`
    + (reviewedOutcomes !== '' ? `｜${reviewedOutcomes}` : '') + '）');
  if (status.recent.length > 0) {
    lines.push('最近过程记录：');
    for (const row of status.recent) {
      lines.push(`  - [${row.kind}] ${row.content}（${row.timestamp}）`);
    }
  }
  return lines;
}

/**
 * Status for the current scope plus a compact view of the other conversations.
 *
 * @param {any} status - one store's `status()`.
 * @param {{label: string, root: string, otherRows?: Array<any>, [key: string]: any}} context
 */
export function formatStatus(status, context) {
  const lines = [`记忆根目录：${context.root}`, `当前范围：${context.label}`];
  lines.push(...formatLayers(status));
  const others = Array.isArray(context.otherRows) ? context.otherRows : [];
  if (others.length > 0) {
    lines.push(`其他对话：${others.length} 个（可用 aim_memory/get scope=shared、aim_search scope=all 或 aim_context sessions 访问）`);
    for (const row of others.slice(0, 10)) {
      const counts = row.counts ?? {};
      lines.push(`  - ${conversationLabel(row)}：过程记录 ${counts.staging ?? 0}，归档 ${counts.archive ?? 0}，知识库 ${counts.knowledge ?? 0}，上下文 ${counts.contexts ?? 0}，最近 ${row.updatedAt || '未知'}`);
    }
  }
  if (context.closedCount > 0) {
    lines.push(`另有 ${context.closedCount} 个对话未对外开放（本对话读不到）`);
  }
  if (context.sharedCounts) {
    const shared = context.sharedCounts;
    lines.push(`共享层：过程记录 ${shared.staging}，归档 ${shared.archive}，快照 ${shared.snapshots}，知识库 ${shared.knowledge}，决策 ${shared.decisions}，上下文 ${shared.contexts}`);
  }
  return lines.join('\n');
}

/** @param {any[]} rows */
export function formatSnapshotList(rows) {
  if (rows.length === 0) return '暂无快照。';
  const lines = [`共 ${rows.length} 个快照（从旧到新）：`];
  for (const row of rows) {
    lines.push(`  - ${row.snapshot_id}（state≈${row.state_size} 字符，${row.timestamp}）`);
  }
  // Tagged like formatHits: compose with taggedText(), render at the action exit.
  return tagMemory('aim_memory/list', lines.join('\n'));
}

/**
 * Fold the same fact found in several stores after cross-conversation search.
 *
 * Each conversation has its own dedupe gate, so the same sentence can legally
 * exist in N stores. Merging hits without folding would spend N of the top_k
 * slots on one fact; here the highest-scoring copy wins and the other origins
 * are kept only as "see also" notes.
 * @param {any[]} rows
 * @param {number} topK
 * @returns {{hits: any[], folded: number}}
 */
export function foldDuplicateHits(rows, topK) {
  // Tokenize once per row. The old code passed kept rows without `tokens`, so
  // findDuplicate re-tokenized every kept text for every new candidate — O(n²)
  // tokenization on a cross-conversation RRF page.
  const ordered = withTokens([...rows].sort((left, right) => right.score - left.score));
  const kept = [];
  const keptById = new Map();
  let folded = 0;
  for (const row of ordered) {
    const duplicate = findDuplicate(taggedText(row.text), kept, { tokens: row.tokens });
    if (!duplicate) {
      const hit = { ...row, see_also: [] };
      kept.push(hit);
      keptById.set(hit.doc_id, hit);
      continue;
    }
    const target = keptById.get(duplicate.doc_id);
    // Folding is for the same fact repeated across conversations. Two distinct
    // docs in the same store are not a cross-source duplicate: the RAG index may
    // have deduplicated the older one, and the local channel must still surface
    // it after RRF instead of hiding it behind its newer twin.
    if (target && target.origin_key === row.origin_key) {
      const hit = { ...row, see_also: [] };
      kept.push(hit);
      keptById.set(hit.doc_id, hit);
      continue;
    }
    folded += 1;
    if (!target) continue;
    const note = {
      label: row.origin_label ?? '',
      key: row.origin_key ?? '',
      doc_id: row.doc_id,
      score: row.score,
    };
    if (!/** @type {any[]} */ (target.see_also).some((item) => item.key === note.key
      && item.doc_id === note.doc_id && item.label === note.label)) {
      target.see_also.push(note);
    }
  }
  return {
    hits: kept.slice(0, topK).map(({ tokens: _droppedTokens, ...hit }) => hit),
    folded,
  };
}

/**
 * @param {string} query
 * @param {any[]} hits
 * @param {string} mode
 * @param {number} [folded]
 * @param {string} [detail]
 */
export function formatHits(query, hits, mode, folded = 0, detail = 'summary') {
  if (hits.length === 0) return `没有命中「${query}」的知识文档（mode=${mode}）。`;  const claimCount = hits.filter((hit) => hit.unverified === true).length;
  const lines = [`命中 ${hits.length} 条（mode=${mode}`
    + (folded > 0 ? `，已折叠跨来源重复 ${folded} 条` : '')
    + (detail === 'full' ? '，全文' : '，摘要；需要全文用 detail=full') + '）：'];
  if (claimCount > 0) {
    lines.push(`⚠ 其中 ${claimCount} 条是模型自述（未经用户确认），已降权；不要把它们当作项目事实。`);
  }
  hits.forEach((hit, index) => {
    const metric = mode === 'rag'
      ? `（RAG 相似度=${hit.score.toFixed(4)}）`
      : mode === 'rrf'
        ? ''
        : `（bm25=${hit.bm25_score.toFixed(4)}，vector=${hit.vector_score.toFixed(4)}）`;
    const fusion = mode === 'rrf'
      ? `｜RRF=${Number.isFinite(hit.rrf_score) ? hit.rrf_score.toFixed(4) : '?'}`
        + `｜RAG#${hit.rrf_ranks?.rag ?? '—'}｜BM25#${hit.rrf_ranks?.local ?? '—'}`
      : '';
    const usage = Number.isFinite(hit.usage_weight) ? `｜${weightLabel(hit.usage_weight)}` : '';
    const confidence = Number.isFinite(hit.confidence) ? `｜置信度：${hit.confidence.toFixed(2)}` : '';
    const updatedCount = Array.isArray(hit.changes) ? hit.changes.length : (hit.changes_count ?? 0);
    const updated = updatedCount > 0 ? `｜已更新×${updatedCount}` : '';
    const seeAlso = Array.isArray(hit.see_also) && hit.see_also.length > 0
      ? `｜另见：${[...new Set(/** @type {any[]} */ (hit.see_also).map((item) => item.label || '同内容'))].join('、')}`
      : '';
    const ref = citationRef(hit.doc_id);
    lines.push(`[${index + 1}] [${hit.category}] ${hit.doc_id}${ref ? `（引用 [${ref}]）` : ''}  score=${hit.score.toFixed(4)}`
      + metric
      + fusion
      + usage
      + confidence
      + updated
      + (hit.unverified === true ? '｜⚠ 模型自述（未确认）' : '')
      + (hit.polarity_conflict === true ? '｜⚠ 极性冲突' : '')
      + (hit.claim_conflict === true ? '｜⚠ 语义冲突' : '')
      + (hit.source && hit.source !== 'unknown' ? `｜知识来源：${hit.source}` : '')
      + (hit.origin_label ? `｜对话：${hit.origin_label}` : '')
      + seeAlso);
    lines.push(`   ${taggedText(hit.text)}`);
    if (detail !== 'full' && hit.text_truncated === true) {
      lines.push(`   （全文 ${hit.text_chars ?? '?'} 字，已折叠为摘要）`);
    }
  });
  lines.push('引用某条时写 [c_xxxxxx]（上面标出的短稳定句柄）或 [doc_id]；两者跨检索稳定。[n] 只是本次结果序号，下一次检索会从 1 重置，不能用作跨结果引用。');
  // Tagged, not wrapped: aim_search composes several channels and applies the
  // boundary once at its exit. Interpolating this without taggedText() yields
  // "[object Object]" and fails the action's content tests, so a new caller
  // cannot silently drop it.
  return tagMemory('aim_search/hits', lines.join('\n'));
}

/**
 * RAG path for `aim_search`, used only while the manual mount switch is on.
 *
 * The query is embedded once, every selected store's index is scored locally,
 * and only the merged candidates go through one optional rerank call. Any
 * failure returns a note so the caller can fall back to local retrieval.
 */
/**
 * Score rows that came from several stores on one comparable scale.
 *
 * BM25 is not comparable across corpora: its IDF grows with the store size, so
 * the same relevant document scores several times higher in a 1000-document
 * store than in a 3-document one. Dividing every store by a single global max
 * therefore promoted the biggest store systematically — a strong hit in a small
 * conversation lost to a mediocre one in a large one. Ranks are scale-free, the
 * same reason the RAG/local fusion uses RRF; the within-store normalized
 * strength only separates rows that share a rank.
 *
 * A single store keeps the original `raw / max` normalization, so the common
 * case (one conversation, or its own layer) is byte-identical to before.
 *
 * @param {Array<{raw: number, sourceKey: string}>} rows
 * @returns {number[]} one score per row, in [0, 1]
 */
/** Same constant as the fused retrieval: one RRF scale, one definition. */
export const STORE_RRF_K = RRF_K;
/** @param {Array<{raw: number, sourceKey: string}>} rows */
export function normalizedAcrossStores(rows) {
  if (rows.length === 0) return [];
  /** @type {Map<string, number>} */
  const maxBySource = new Map();
  for (const row of rows) {
    const current = maxBySource.get(row.sourceKey) ?? 0;
    if (row.raw > current) maxBySource.set(row.sourceKey, row.raw);
  }
  const globalMax = [...maxBySource.values()].reduce((max, value) => (value > max ? value : max), 0);
  if (globalMax <= 0) return rows.map(() => 0);
  // Ranks inside each store, assigned from the raw score (ties keep input order).
  const ranks = new Array(rows.length).fill(1);
  if (maxBySource.size > 1) {
    const order = rows.map((_row, index) => index)
      .sort((left, right) => rows[right].raw - rows[left].raw);
    /** @type {Map<string, number>} */
    const seen = new Map();
    for (const index of order) {
      const key = rows[index].sourceKey;
      const next = (seen.get(key) ?? 0) + 1;
      seen.set(key, next);
      ranks[index] = next;
    }
  }
  return rows.map((row, index) => {
    const sourceMax = maxBySource.get(row.sourceKey) ?? 0;
    const within = sourceMax > 0 ? row.raw / sourceMax : 0;
    if (maxBySource.size <= 1) return within;
    return ((STORE_RRF_K + 1) / (STORE_RRF_K + ranks[index])) * (0.85 + 0.15 * within);
  });
}

/**
 * Exported for tests: the cross-store merge must be verifiable without standing
 * up two full memory stores.
 * @param {Array<{raw: number, sourceKey: string}>} rows
 * @returns {number[]}
 */
export function __normalizedAcrossStores(rows) {
  return normalizedAcrossStores(rows);
}

/**
 * Ranked local channel for RRF. BM25 is deliberately used instead of hybrid:
 * the point of fusion is to complement the semantic RAG channel with a lexical
 * channel, not to reproduce the same ranking twice.
 */
/**
 * Apply score-based priors inside one channel, before RRF sees it.
 *
 * RRF only consumes rank, and its scores live at 1/(k+rank) — rank 1 and rank 5
 * differ by ~0.001. Multiplying the *fused* score by 1.25 (usage) or 0.35
 * (unverified) therefore moves four or more places and destroys the rank
 * signal. Put those priors where they belong: reorder the channel first, then
 * let RRF fuse ranks only.
 * @param {any[]} rows
 * @param {Record<string, any>} weights
 * @param {any} [owner]
 */
export function rankChannelWithPriors(rows, weights, owner = null, options = /** @type {any} */ ({})) {
  const unverifiedPenalty = Number.isFinite(options.unverifiedPenalty)
    ? Math.min(1, Math.max(0, options.unverifiedPenalty))
    : 0.35;
  return (Array.isArray(rows) ? rows : []).map((row) => {
    const owned = owner === null || (
      (row.origin_key ?? '') === (owner.key ?? '')
      && (row.origin_scope ?? 'session') === (owner.scope ?? 'session')
    );
    const usage = owned && Number.isFinite(weights[row.doc_id]) ? weights[row.doc_id] : 0;
    const provenance = typeof row.provenance === 'string' ? row.provenance : 'authored';
    const unverified = row.unverified === true || (provenance === 'model' && row.verified !== true);
    const confidence = Number.isFinite(row.confidence)
      ? Math.min(1, Math.max(0, row.confidence))
      : 0.8;
    const prior = 1 + USAGE_BOOST * usage;
    // Quality belongs inside the channel, before ranks are fused. Applying it
    // only after RRF made an unverified rank-1 item lose to a verified hit
    // that only appeared in one weak channel.
    const quality = (0.85 + 0.15 * confidence) * (unverified ? unverifiedPenalty : 1);
    const base = Number.isFinite(row.local_score) ? row.local_score : (Number.isFinite(row.score) ? row.score : 0);
    return {
      ...row,
      provenance,
      unverified,
      confidence,
      usage_weight: usage,
      channel_prior: prior,
      channel_quality: quality,
      channel_score: base * prior * quality,
    };
  }).sort((left, right) => right.channel_score - left.channel_score);
}

/**
 * Apply the same hard tag/source scope to local and semantic candidates.
 * `store.search` only understands category; tag/source are post-filters so a
 * hybrid supplement cannot drift outside the SQL filter it is paired with.
 *
 * @param {any} row
 * @param {any} [options]
 */
export function matchesKnowledgeScope(row, options = {}) {
  const tag = typeof options.tag === 'string' ? options.tag.trim() : '';
  const source = typeof options.source === 'string' ? options.source.trim() : '';
  if (source !== '' && String(row?.source ?? '') !== source) return false;
  if (tag !== '') {
    const tags = Array.isArray(row?.tags) ? row.tags : [];
    if (!tags.some((/** @type {any} */ value) => String(value) === tag)) return false;
  }
  return true;
}

/**
 * @param {any[]} sources
 * @param {string} query
 * @param {any} [options]
 */
/**
 * Search a store with the deterministic query variants and keep the best hit
 * per document. Used by the local `aim_search` path so query understanding is
 * not limited to RAG mode.
 *
 * @param {any} store
 * @param {string} query
 * @param {any} options
 */
export function queryVariantHits(store, query, options) {
  const variants = queryVariants(query);
  const expansion = typeof options.expansion === 'string' ? options.expansion.trim() : '';
  if (expansion !== '' && expansion !== query && !variants.includes(expansion)) {
    variants.push(expansion);
  }
  const base = /** @type {any[]} */ (store.search(query, options))
    .filter((hit) => matchesKnowledgeScope(hit, options));
  if (variants.length <= 1) return base;
  const topK = Number.isInteger(options.topK) && options.topK > 0 ? options.topK : RETRIEVAL_DEFAULTS.topK;
  // If the original query already filled the result window, expansion cannot
  // add anything useful; skip the extra searches (and their index hashing).
  if (base.length >= topK) return base;
  const seen = new Set(base.map((hit) => `${hit.origin_key ?? ''}:${hit.doc_id}`));
  const expanded = [];
  for (const variant of variants.slice(1)) {
    for (const hit of store.search(variant, options)) {
      if (!matchesKnowledgeScope(hit, options)) continue;
      const key = `${hit.origin_key ?? ''}:${hit.doc_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // Variants only fill empty slots. Halve the score and sort them after
      // the original-query rows so an expansion can never displace a document
      // the user actually asked for.
      expanded.push({ ...hit, score: (Number(hit.score) || 0) * 0.5, expanded: true });
    }
  }
  expanded.sort((left, right) => (Number(right.score) || 0) - (Number(left.score) || 0));
  return [...base, ...expanded];
}

/**
 * Async twin of {@link queryVariantHits}. Uses `store.searchAsync` when the
 * store provides it (FTS5 reads then run in the SQLite worker); other modes
 * fall back to the existing synchronous search inside that method.
 *
 * @param {any} store
 * @param {string} query
 * @param {any} options
 */
export async function queryVariantHitsAsync(store, query, options) {
  const variants = queryVariants(query);
  const expansion = typeof options.expansion === 'string' ? options.expansion.trim() : '';
  if (expansion !== '' && expansion !== query && !variants.includes(expansion)) {
    variants.push(expansion);
  }
  const run = (/** @type {string} */ text) => (typeof store.searchAsync === 'function'
    ? store.searchAsync(text, options)
    : Promise.resolve(store.search(text, options)));
  const base = /** @type {any[]} */ (await run(query))
    .filter((hit) => matchesKnowledgeScope(hit, options));
  if (variants.length <= 1) return base;
  const topK = Number.isInteger(options.topK) && options.topK > 0 ? options.topK : RETRIEVAL_DEFAULTS.topK;
  if (base.length >= topK) return base;
  const seen = new Set(base.map((hit) => `${hit.origin_key ?? ''}:${hit.doc_id}`));
  const expanded = [];
  for (const variant of variants.slice(1)) {
    for (const hit of /** @type {any[]} */ (await run(variant))) {
      if (!matchesKnowledgeScope(hit, options)) continue;
      const key = `${hit.origin_key ?? ''}:${hit.doc_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      expanded.push({ ...hit, score: (Number(hit.score) || 0) * 0.5, expanded: true });
    }
  }
  expanded.sort((left, right) => (Number(right.score) || 0) - (Number(left.score) || 0));
  return [...base, ...expanded];
}

/**
 * @param {any[]} sources
 * @param {string} query
 * @param {any} [options]
 */
export function localRrfRows(sources, query, options = /** @type {any} */ ({})) {
  /** @type {Array<{row: any, raw: number, sourceKey: string}>} */
  const entries = [];
  for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex += 1) {
    const source = sources[sourceIndex];
    /** @type {any[]} */
    const found = [];
    const seen = new Set();
    const variants = queryVariants(query);
    const expansion = typeof options.expansion === 'string' ? options.expansion.trim() : '';
    if (expansion !== '' && expansion !== query && !variants.includes(expansion)) {
      variants.push(expansion);
    }
    const searchOptions = {
      category: options.category ?? null,
      mode: 'bm25',
      topK: 40,
      detail: 'full',
      tagText: true,
      ...(Number.isFinite(options.recencyWeight) && options.recencyWeight > 0
        ? {
          recencyWeight: options.recencyWeight,
          recencyWindowHours: options.recencyWindowHours,
          recencyGapFill: options.recencyGapFill,
        }
        : {}),
    };
    const base = /** @type {any[]} */ (source.store.search(query, searchOptions))
      .filter((hit) => matchesKnowledgeScope(hit, options));
    for (const hit of base) {
      seen.add(`${hit.doc_id}:${hit.origin_key ?? source.key}`);
      found.push(hit);
    }
    // If BM25 already filled the candidate window, expansion has no recall
    // value. This also avoids three full index passes for common questions.
    if (found.length < 40) {
      for (const variant of variants.slice(1)) {
        const variantHits = /** @type {any[]} */ (source.store.search(variant, searchOptions))
          .filter((hit) => matchesKnowledgeScope(hit, options));
        for (const hit of variantHits) {
          const key = `${hit.doc_id}:${hit.origin_key ?? source.key}`;
          if (seen.has(key)) continue;
          seen.add(key);
          // Expanded docs enter below the original-query candidates and carry
          // half the raw score, so a synonym cannot promote a document.
          const raw = Number.isFinite(hit.bm25_score) ? hit.bm25_score : hit.score;
          found.push({ ...hit, bm25_score: (Number(raw) || 0) * 0.5, expanded: true });
        }
      }
    }
    // `hit.score` already carries confidence/unverified penalties from local
    // retrieval. Two signals rank a row here: lexical BM25 and recency. They
    // are fused with the same RRF every other channel uses, instead of adding
    // the recency bonus to the raw BM25 value — that made the time signal's
    // weight depend on the magnitude of the BM25 score, so the same
    // `recencyWeight` meant something different here than in the local path.
    /** @param {any} hit */
    const lexical = (hit) => {
      const base = Number.isFinite(hit.bm25_score) ? hit.bm25_score : hit.score;
      return Number(base) || 0;
    };
    const recencyWeight = Number(options.recencyWeight);
    const recencyRanked = Number.isFinite(recencyWeight) && recencyWeight > 0
      ? found.filter((hit) => Number.isInteger(hit.recency_rank))
        .sort((left, right) => left.recency_rank - right.recency_rank)
      : [];
    let fusedLocalScores = null;
    if (recencyRanked.length > 0) {
      // Equal lexical scores are ordered by recency: with the old additive
      // formula a tie was won by the newer row, and that is the ordering RRF
      // must see too (otherwise the tie-break alone decides the fusion).
      const tieRank = /** @param {any} hit */ (hit) => (Number.isInteger(hit.recency_rank)
        ? hit.recency_rank : Number.MAX_SAFE_INTEGER);
      const lexicalRanked = [...found].sort((left, right) => (lexical(right) - lexical(left))
        || (tieRank(left) - tieRank(right)));
      fusedLocalScores = new Map(reciprocalRankFusion([
        { name: 'local', rows: lexicalRanked, weight: 1 },
        { name: 'recency', rows: recencyRanked, weight: recencyWeight },
      ], { k: RRF_K, keyOf: /** @param {any} row */ (row) => String(row.doc_id) })
        .map(/** @param {any} row */ (row) => [String(row.doc_id), row.rrf_score]));
    }
    for (const hit of found) {
      const fused = fusedLocalScores?.get(String(hit.doc_id));
      entries.push({
        row: {
          ...hit,
          local_score: 0,
          origin_label: source.label,
          origin_key: source.key,
          origin_scope: source.scope,
        },
        raw: Math.max(0, fused ?? lexical(hit)),
        sourceKey: String(sourceIndex),
      });
    }
  }
  // Each store is ranked on its own scale; the source index is the grouping key,
  // so two layers that happen to share a key are still separate corpora.
  const scores = normalizedAcrossStores(entries.map((entry) => ({ raw: entry.raw, sourceKey: entry.sourceKey })));
  const rows = entries.map((entry, index) => ({ ...entry.row, local_score: scores[index] }));
  rows.sort((left, right) => right.local_score - left.local_score);
  return rows;
}

/**
 * Expand a referential question ("上次那个 bug") with terms from the turns
 * that preceded it. The model calling aim_search has the conversation, so no
 * extra model call is needed; the expansion is appended and later merged as a
 * fill-only variant, never replacing the original words.
 *
 * @param {any} config
 * @param {any} exec
 * @param {string} query
 * @returns {string} '' when expansion is off or the question is not referential
 */
export function sessionQueryExpansion(config, exec, query) {
  if (config.queryExpand === false) return '';
  const session = exec?.agent?.session;
  if (!session || typeof session.ownEvents !== 'function') return '';
  try {
    const built = buildContextSnapshot(session.ownEvents(), { maxChars: 4000 });
    return expandQueryWithContext(query, built?.text ?? '') ?? '';
  } catch {
    return '';
  }
}

/**
 * Ask the configured chat model for a few alternative search queries.
 *
 * Only the query text leaves the process — never memory content. Replies are
 * validated and capped; a missing endpoint, a timeout, or an unparsable reply
 * simply yields no rewrites, so the caller keeps the original results.
 *
 * @param {any} config
 * @param {string} query
 * @returns {Promise<string[]>}
 */
export async function llmQueryRewrites(config, query, timeoutMs = 4000) {
  // The rewrite is a ceiling layer: keep its wait short so a slow chat model
  // cannot turn an already-computed BM25 result into a multi-second stall.
  const endpoint = externalOpEndpointFrom(effectivePluginConfig(config), Math.max(1000, Math.min(12000, timeoutMs)));
  const result = await externalChat(endpoint, {
    messages: [
      {
        role: 'system',
        content: '你是检索查询改写器。只输出一个 JSON 字符串数组，最多 3 条简短检索查询，保持原语言；'
          + '补全同义词、缩写和可能的术语，不要解释，不要编造事实。',
      },
      { role: 'user', content: `原查询：${query}` },
    ],
    temperature: 0,
    maxTokens: 200,
  });
  if (result.ok !== true) return [];
  return parseRewriteList(result.text, query);
}

/**
 * Parse the rewrite reply leniently: a JSON array is expected, but a model that
 * wraps it in prose or code fences still yields its quoted strings.
 *
 * @param {unknown} text
 * @param {string} query
 * @returns {string[]}
 */
export function parseRewriteList(text, query) {
  const cleaned = String(text ?? '').replace(/```(?:json)?/gi, '').trim();
  const original = query.trim();
  let items = [];
  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) items = parsed;
  } catch {
    // Fall through to the quoted-string scan.
  }
  if (items.length === 0) {
    items = [...cleaned.matchAll(/"([^"\n]{2,100})"/g)].map((match) => match[1]);
  }
  const seen = new Set([original]);
  const rewrites = [];
  for (const raw of items) {
    const value = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (value.length < 2 || value.length > 100) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    rewrites.push(value);
    if (rewrites.length >= 3) break;
  }
  return rewrites;
}

/**
 * Optional final-stage rerank for the local BM25 path.
 *
 * The default path is untouched: nothing leaves the process unless a rerank
 * model is configured (and either `localRerank` / hybrid retrieval asked for
 * it, or the caller passes a fallback list). Candidates outside the reranked
 * window keep their order after it, so a flaky server can only reorder the
 * head, never erase hits.
 *
 * A primary reranker can answer 200 with all-zero / all-identical scores (some
 * llama.cpp builds load a modal that is not a usable cross-encoder). When that
 * happens, try another ready local rerank engine before falling back to BM25;
 * this is what lets a Qwen3 reranker cover a jina reranker that returns noise.
 *
 * @param {any} endpoint
 * @param {string} query
 * @param {any[]} rows
 * @param {Array<{baseUrl: string, model: string, id?: string}>} [fallbacks]
 * @returns {Promise<{rows: any[], applied: boolean, note: string}>}
 */
export async function rerankLocalCandidates(endpoint, query, rows, fallbacks = []) {
  const window = rows.slice(0, 24);
  if (window.length < 2) return { rows, applied: false, note: '' };
  const documents = window.map((hit) => clip(taggedText(hit.text), 1200));
  /** @type {Array<{endpoint: any, label: string}>} */
  const attempts = [{ endpoint, label: '' }];
  for (const fallback of Array.isArray(fallbacks) ? fallbacks : []) {
    if (!fallback || typeof fallback.baseUrl !== 'string' || fallback.baseUrl.trim() === '') continue;
    const baseUrl = fallback.baseUrl.trim().replace(/\/+$/, '');
    if (baseUrl === String(endpoint?.rerankBaseUrl ?? '').trim().replace(/\/+$/, '')) continue;
    attempts.push({
      endpoint: externalConfigFrom({
        externalRerankBaseUrl: baseUrl,
        externalRerankModel: fallback.model,
        externalTimeoutMs: endpoint?.timeoutMs,
      }),
      label: String(fallback.model ?? fallback.id ?? '本地 Rerank'),
    });
  }

  let failure = '';
  for (let attemptIndex = 0; attemptIndex < attempts.length; attemptIndex += 1) {
    const attempt = attempts[attemptIndex];
    const result = await externalRerank(attempt.endpoint, { query, documents, topN: window.length });
    if (!result.ok) {
      failure = `本地重排不可用（${result.error}）`;
      continue;
    }
    const scored = [];
    let strongest = 0;
    for (const row of result.results ?? []) {
      if (!Number.isInteger(row.index) || !window[row.index]) continue;
      const score = Number(row.score);
      if (!Number.isFinite(score)) continue;
      strongest = Math.max(strongest, Math.abs(score));
      scored.push({ ...window[row.index], rerank_score: score, score });
    }
    // Cross-encoder probabilities normally occupy a human-scale range; a
    // loaded model that returns 1e-8..1e-5 is the signature of an incompatible
    // rerank template, not a valid near-zero ranking. Keep the BM25 order for
    // those, then try the next local reranker.
    const distinct = new Set(scored.map((row) => row.rerank_score.toPrecision(12))).size;
    if (scored.length === 0 || strongest < 1e-4 || distinct < 2) {
      failure = '本地重排返回了全零/退化分数';
      continue;
    }
    scored.sort((left, right) => right.rerank_score - left.rerank_score);
    const prefix = attemptIndex === 0
      ? ''
      : `主 Rerank 不可用或退化，已改用 ${attempt.label}。`;
    return {
      rows: [...scored, ...rows.slice(window.length)],
      applied: true,
      note: prefix,
    };
  }
  return {
    rows,
    applied: false,
    note: failure === '' ? '本地重排没有返回可用结果，按 BM25 顺序返回。' : `${failure}，按 BM25 顺序返回。`,
  };
}

/**
 * @param {any} config
 * @param {any[]} sources
 * @param {string} query
 * @param {any} [options]
 */
export async function searchWithRag(config, sources, query, options = /** @type {any} */ ({})) {
  const effective = effectivePluginConfig(config);
  // Exact/policy queries are better served by the local lexical path; the
  // caller uses this to avoid paying for embedding + rerank and, more
  // importantly, to keep a correct exact hit from being reordered by a
  // topical cross-encoder. The benchmark arm can opt out with
  // `respectLocalFirst: false`.
  if (options.respectLocalFirst === true && shouldPreferLocalQuery(query)) {
    return { ok: false, note: '' };
  }
  const excludeDocIds = options.excludeDocIds instanceof Set
    ? options.excludeDocIds
    : new Set(Array.isArray(options.excludeDocIds) ? options.excludeDocIds.map(String) : []);
  const sessionId = options.sessionId ?? '';
  // MCP uses a synthetic `mcp-<pid>` session that never emits DSH turn/end, so
  // freezing its mode would make a later config change (for example to local,
  // to stop external egress) stay invisible for the life of the process.
  const freezable = sessionId !== '' && !sessionId.startsWith('mcp-');
  let frozenMode = freezable ? retrievalModeForSession(sessionId) : null;
  if (frozenMode === null) {
    // The turn/start event normally freezes this first. A direct tool call
    // (older host, MCP, benchmark) can arrive before that event; freeze the
    // resolved value lazily so the second call in the same context cannot pick
    // a different mode.
    const resolvedMode = String(effective.ragMode ?? 'local');
    if (freezable) freezeRetrievalMode(sessionId, resolvedMode);
    frozenMode = resolvedMode;
  }
  const mode = /** @type {'local'|'embedding'|'hybrid'} */ (frozenMode ?? 'local');
  if (mode === 'local') {
    return {
      ok: false,
      note: '当前 RAG 模式是「本地算法」：aim_search 默认只用 BM25；需要语义召回时，把模式切到「Embedding 语义」或「Embedding + Rerank」。',
    };
  }
  const models = ragModeStatus(effective, mode);
  if (!models.ready) {
    return {
      ok: false,
      note: `${mode === 'embedding' ? 'Embedding 语义' : 'Embedding + Rerank'} 模式缺少：${models.missing.join('、')}。`
        + '\n请在面板「外部模型」里补齐后重试；已回退本地检索。',
    };
  }
  const endpoint = externalOpEndpointFrom(effective, 30000);
  const identity = embeddingIdentity(endpoint);
  const retryAt = ragEmbedFailureUntil.get(identity.space) ?? 0;
  if (retryAt > Date.now()) {
    return {
      ok: false,
      note: `语义检索刚刚连接失败，${Math.ceil((retryAt - Date.now()) / 1000)} 秒内先走本地检索；`
        + '如需语义检索，请检查外部模型服务后重启插件或等待冷却结束。',
    };
  }
  const variants = queryVariants(query);
  const embedCacheKey = `${identity.space}\u0000${variants.join('\u0000')}`;
  const cachedEmbed = queryEmbedCache.get(embedCacheKey);
  const embedded = cachedEmbed && Date.now() - cachedEmbed.at <= QUERY_EMBED_CACHE_MS
    ? { ok: true, vectors: cachedEmbed.vectors }
    : await externalEmbed(endpoint, variants);
  if (embedded.ok) {
    if (!cachedEmbed || cachedEmbed.vectors !== embedded.vectors) {
      queryEmbedCache.delete(embedCacheKey);
      queryEmbedCache.set(embedCacheKey, { at: Date.now(), vectors: embedded.vectors });
      while (queryEmbedCache.size > QUERY_EMBED_CACHE_MAX) {
        queryEmbedCache.delete(queryEmbedCache.keys().next().value);
      }
    }
  }
  if (!embedded.ok) {
    ragEmbedFailureUntil.set(identity.space, Date.now() + RAG_EMBED_RETRY_MS);
    return {
      ok: false,
      note: `RAG 已挂载，但查询嵌入失败：${embedded.error}\n已回退本地检索；`
        + `${RAG_EMBED_RETRY_MS / 1000} 秒内后续查询会直接使用本地检索。`,
    };
  }
  ragEmbedFailureUntil.delete(identity.space);
  const vectors = embedded.vectors;
  // The RAG worker reads each store's sharded index itself; pre-parsing every
  // shard here would duplicate that work on the main thread. The synchronous
  // fallback still reads through the shared index cache when the worker fails.
  const candidates = [];
  let indexedStores = 0;
  let unindexedStores = 0;
  let staleStores = 0;
  let staleCandidates = 0;
  let truncatedCandidates = 0;
  let staleDetail = '';
  let workerBusy = false;
  /** @param {any} row */
  const describeStale = (row) => {
    if (row.reason === 'dim-mismatch') {
      return `索引维度 ${row.indexDim}d，当前查询维度 ${row.queryDim}d`;
    }
    if (row.reason === 'model-mismatch') {
      return `索引模型 ${row.indexModel || '未知'}，当前模型 ${row.currentModel}`;
    }
    if (row.reason === 'endpoint-mismatch') {
      return `索引地址 ${row.indexEndpoint || '未知'}，当前地址 ${row.currentEndpoint}`;
    }
    if (row.reason === 'worker-timeout') return '检索 worker 繁忙或超时';
    return '';
  };
  for (const source of sources) {
    // Merge variants at the document level: keep the best cosine for each doc,
    // then let the reranker see one row per document. This is multi-query
    // retrieval without letting a synonym variant replace the original query.
    const merged = new Map();
    let sourceIndexed = false;
    let sourceStale = 0;
    let sourceTruncated = 0;
    let lastFailure = null;
    const sourceDocs = /** @type {any[]} */ (source.store.documents());
    const workerKey = corpusWorkerKey(source.store.root, source.store._knowledgeGeneration, sourceDocs);
    const workerDocs = workerCorpusDocs(sourceDocs);
    for (const vector of vectors) {
      let result;
      try {
        result = await ragCandidatesOnWorker(workerKey, source.store.root, workerDocs, vector, {
          topK: 40,
          category: options.category ?? null,
          tag: options.tag ?? '',
          source: options.source ?? '',
          model: identity.model,
          endpoint: identity.endpoint,
          space: identity.space,
        });
      } catch (error) {
        const code = /** @type {any} */ (error)?.code;
        if (code === 'WORKER_TIMEOUT' || code === 'WORKER_BUSY') {
          lastFailure = { ok: false, reason: 'worker-timeout' };
          workerBusy = true;
          continue;
        }
        result = ragCandidates(source.store, vector, {
          topK: 40,
          category: options.category ?? null,
          tag: options.tag ?? '',
          source: options.source ?? '',
          model: identity.model,
          endpoint: identity.endpoint,
          space: identity.space,
        });
      }
      if (!result.ok) {
        lastFailure = result;
        continue;
      }
      sourceIndexed = true;
      sourceStale = Math.max(sourceStale, Number(result.stale) || 0);
      sourceTruncated = Math.max(sourceTruncated, Number(result.truncated) || 0);
      for (const row of result.candidates) {
        const key = row.doc.doc_id;
        const existing = merged.get(key);
        if (!existing || row.score > existing.score) merged.set(key, { ...row, source });
      }
    }
    if (!sourceIndexed) {
      if (lastFailure?.reason === 'no-index') {
        unindexedStores += 1;
      } else {
        staleStores += 1;
        if (staleDetail === '' && lastFailure) staleDetail = describeStale(lastFailure);
      }
      continue;
    }
    indexedStores += 1;
    staleCandidates += sourceStale;
    truncatedCandidates += sourceTruncated;
    for (const row of merged.values()) candidates.push(row);
  }
  if (indexedStores === 0) {
    if (workerBusy) {
      return {
        ok: false,
        note: 'RAG 检索 worker 繁忙或超时，本轮不执行同线程重算；请稍后重试。',
      };
    }
    if (staleStores > 0) {
      return {
        ok: false,
        note: `RAG 索引与当前嵌入配置不一致（${staleDetail}）——`
          + '换 provider / 模型后索引需要重建：请在面板点「建立/更新索引」，或运行 aim_memory action=index。\n已回退本地检索。',
      };
    }
    return {
      ok: false,
      note: `RAG 已挂载，但所选范围还没有索引（${unindexedStores} 个存储）——先运行 aim_memory action=index。\n已回退本地检索。`,
    };
  }
  candidates.sort((left, right) => right.score - left.score);
  let ragLabel = mode === 'embedding' ? 'Embedding 语义' : 'Embedding + Rerank';
  /** @type {any[]} */
  let ragHits;
  let ragVia = mode === 'embedding' ? 'embedding' : 'rerank';
  let ragFallbackNote = '';
  // Keep 50 candidates for RRF. Cutting the semantic channel at 20 made
  // `top_k > 20` impossible and hid ranks 21–40 from the reranker, exactly
  // where cosine-only matches tend to sit.
  const ragCandidateLimit = 50;
  if (mode === 'embedding') {
    // Embedding-only mode keeps cosine order; no rerank model is required.
    ragHits = candidates.slice(0, ragCandidateLimit).map((row) => ({ ...row, score: row.score }));
  } else {
    const rerankFallbacks = localRerankFallbacks(effective).map((fallback) => externalConfigFrom({
      externalRerankBaseUrl: fallback.baseUrl,
      externalRerankModel: fallback.model,
      externalTimeoutMs: effective.externalTimeoutMs,
    }));
    const reranked = /** @type {any} */ (await rerankCandidates(endpoint, query, candidates.slice(0, ragCandidateLimit), {
      topK: Math.min(candidates.length, ragCandidateLimit),
      fallbacks: rerankFallbacks,
    }));
    if (reranked.ok !== true || reranked.via !== 'rerank') {
      // A flaky reranker must not erase the semantic channel. Fall back to the
      // embedding order and say so, instead of silently reverting to BM25.
      ragHits = candidates.slice(0, ragCandidateLimit);
      ragVia = 'embedding-fallback';
      ragLabel = 'Embedding（Rerank 不可用，按余弦）';
      ragFallbackNote = `Rerank 不可用（${reranked.rerankError ?? reranked.error ?? '未配置或请求失败'}），`
        + '已保留 Embedding 余弦通道。';
    } else {
      ragHits = /** @type {any[]} */ (reranked.hits);
      if (typeof reranked.rerankFallback === 'string' && reranked.rerankFallback !== '') {
        ragFallbackNote = reranked.rerankFallback;
      }
    }
  }
  const covers = `范围：${sources.map((source) => source.label).join(' + ')}`
    + (unindexedStores > 0 ? `（${unindexedStores} 个存储还没有 RAG 索引，只参与本地 BM25 通道）` : '')
    + (staleStores > 0 ? `（${staleStores} 个存储的 RAG 索引与当前嵌入配置不一致，已跳过 RAG 通道；仍参与本地 BM25）` : '')
    + (staleCandidates > 0
      ? `（${staleCandidates} 篇文档的索引向量已过期，未参与 RAG；本地 BM25 仍覆盖，建议重建索引）`
      : '')
    + (truncatedCandidates > 0
      ? `（${truncatedCandidates} 篇旧文档超出 RAG maxDocs，只参与本地 BM25；语义通道看不到它们）`
      : '');
  // RRF needs both channels on the same result page. RAG is the semantic
  // channel; local BM25 is the lexical channel. The local channel sees every
  // JSON knowledge document, including those the index-level semantic dedupe
  // deliberately left out, so the two paths no longer disagree about existence.
  const callerStore = options.store ?? null;
  const callerOwner = options.owner && typeof options.owner === 'object' ? options.owner : null;
  const weights = callerStore && typeof callerStore.knowledgeWeights === 'function'
    ? callerStore.knowledgeWeights()
    : {};
  const ragRows = /** @type {any[]} */ (ragHits).filter((row) => !excludeDocIds.has(String(row.doc?.doc_id ?? ''))).map((row, index) => {
    const provenance = typeof row.doc.provenance === 'string' ? row.doc.provenance : 'authored';
    const matched = row.matched_chunk;
    return {
      doc_id: row.doc.doc_id,
      text: row.doc.text,
      category: row.doc.category,
      source: row.doc.source,
      url: row.doc.url,
      provenance,
      unverified: provenance === 'model' && row.doc.verified !== true,
      confidence: Number.isFinite(row.doc.confidence)
        ? Math.min(1, Math.max(0, row.doc.confidence))
        : 0.8,
      changes_count: Number.isInteger(row.doc.changes_count)
        ? row.doc.changes_count
        : (Array.isArray(row.doc.changes) ? row.doc.changes.length : 0),
      // The RAG channel reranks one section, not the whole page. Carry its
      // offset so the summary opens at the evidence instead of character zero.
      chunked: Boolean(matched),
      chunk_index: matched ? matched.index : null,
      chunk_start: matched ? matched.start : null,
      chunk_chars: matched ? matched.chars : null,
      score: row.score,
      rag_rank: index + 1,
      origin_label: row.source.label,
      origin_key: row.source.key,
      origin_scope: row.source.scope,
    };
  });
  const localRows = localRrfRows(sources, query, {
    category: options.category ?? null,
    tag: options.tag ?? '',
    source: options.source ?? '',
    expansion: options.expansion,
    recencyWeight: effective.recencyWeight,
    recencyWindowHours: effective.recencyWindowHours,
    recencyGapFill: effective.recencyGapFill,
  }).filter((row) => !excludeDocIds.has(String(row.doc_id ?? '')));
  // Priors belong inside a channel, not on top of the fused RRF score. This also
  // makes `RAG#` / `BM25#` in the output describe the order RRF actually saw.
  const ragChannel = rankChannelWithPriors(ragRows, weights, callerOwner, options);
  const localChannel = rankChannelWithPriors(localRows, weights, callerOwner, options);
  // Optional experiment knob: the semantic channel can be weighted more than
  // the lexical one. The default remains 1:1, so existing callers are unchanged.
  const ragWeight = Number.isFinite(options.ragWeight) && options.ragWeight > 0
    ? options.ragWeight
    : 1;
  const localWeight = Number.isFinite(options.localWeight) && options.localWeight > 0
    ? options.localWeight
    : 1;
  const fused = reciprocalRankFusion([
    { name: 'rag', rows: ragChannel, weight: ragWeight },
    { name: 'local', rows: localChannel, weight: localWeight },
  ], { k: RRF_K });
  const ranked = fused
    .map((row) => {
      // A document present in only one channel has one strong signal; a
      // document present in both may be mediocre in each. With k=10, two
      // mediocre ranks 11 cost 2/21≈0.095, which still loses to a single-
      // channel rank 1 (1/11≈0.091) — close, hence the normalization below.
      // Normalize by the number of channels that actually matched: a
      // two-channel top hit still wins, but a merely mediocre two-channel hit
      // no longer buries a semantic rank 1.
      const channelCount = row.rrf_ranks && typeof row.rrf_ranks === 'object'
        ? Object.keys(row.rrf_ranks).length
        : 1;
      const rrfScore = row.rrf_score / Math.sqrt(Math.max(1, channelCount));
      return {
        ...row,
        rrf_score_raw: row.rrf_score,
        rrf_score: rrfScore,
        // Usage/confidence/unverified priors already reordered each channel;
        // applying them again here would double-penalize a single-channel hit.
        score: rrfScore,
        post_rrf_prior: 1,
      };
    })
    .sort((left, right) => right.score - left.score);
  const polarityConflicts = detectPolarityConflicts(ranked, query);
  if (polarityConflicts.length > 0) {
    const conflicted = new Set(polarityConflicts.flatMap((item) => [item.left, item.right]));
    for (const row of ranked) {
      if (conflicted.has(row.doc_id)) row.polarity_conflict = true;
    }
  }
  // A polarity warning only fires for yes/no queries. The verified-but-wrong
  // trap is broader: same subject, opposite claim, no fixed antonym. Mark those
  // rows too; this is a provenance signal, not a truth oracle.
  const claimConflicts = detectClaimConflicts(ranked);
  if (claimConflicts.length > 0) {
    const conflicted = new Set(claimConflicts.flatMap((item) => [item.left, item.right]));
    for (const row of ranked) {
      if (conflicted.has(row.doc_id)) row.claim_conflict = true;
    }
  }
  if (ranked.length === 0) {
    return {
      ok: true,
      empty: true,
      resolved_mode: mode,
      text: `RRF 融合（RAG ${ragRows.length} 条（${ragLabel}）+ 本地 BM25 ${localRows.length} 条）没有命中「${query}」。\n${covers}`,
    };
  }
  const topK = Number.isInteger(options.topK) && options.topK > 0 ? options.topK : config.defaultTopK;
  const detail = options.detail === 'full' ? 'full' : 'summary';
  const { hits, folded } = foldDuplicateHits(ranked, topK);
  const disclosed = /** @type {any[]} */ (applyDisclosure(hits, query, detail));
  if (callerStore && typeof callerStore.recordKnowledgeUsage === 'function') {
    const ownedHits = disclosed.filter((hit) => callerOwner === null || (
      (hit.origin_key ?? '') === (callerOwner.key ?? '')
      && (hit.origin_scope ?? 'session') === (callerOwner.scope ?? 'session')
    ));
    await callerStore.recordKnowledgeUsage(ownedHits.map((hit) => hit.doc_id));
  }
  const channelSummary = `RAG ${ragRows.length} 条（${ragLabel}）+ 本地 BM25 ${localRows.length} 条 → RRF(k=${RRF_K})`;
  const polarityNote = polarityConflicts.length === 0
    ? ''
    : `\n⚠ 极性冲突：${polarityConflicts
      .slice(0, 3)
      .map((item) => `${item.left || '?'} ↔ ${item.right || '?'}`)
      .join('；')}。这些候选在默认开关/是否需要/唯一性等状态上互相矛盾；top-1 不是事实裁决，请核对来源与证据后再回答。`;
  const claimNote = claimConflicts.length === 0
    ? ''
    : `\n⚠ 语义冲突：${claimConflicts
      .slice(0, 3)
      .map((item) => `${item.left || '?'} ↔ ${item.right || '?'}（${item.type}）`)
      .join('；')}。这些候选 Subject 相同但断言相反；verified 只能说明“曾被确认”，不能证明这条文本是对的。请当作未解决的冲突，不要直接按排名选边。`;
  const conflictNote = `${polarityNote}${claimNote}`;
  return {
    ok: true,
    empty: false,
    resolved_mode: mode,
    rag_via: ragVia,
    // Programmatic callers (the recall benchmark, diagnostics) need the final
    // ranked rows, not only the rendered text. `bench_hits` is deliberately
    // named: applyDisclosure has already stripped the memory boundary from
    // hit.text, so this is not a safe shape to expose through a tool result.
    bench_hits: disclosed,
    polarity_conflicts: polarityConflicts,
    claim_conflicts: claimConflicts,
    // Plain text: aim_search applies the memory boundary once at its single exit
    // so the SQL part, the vector part and the notes are covered together.
    text: `检索方式：RRF 融合（${channelSummary}）｜${covers}\n`
      + taggedText(formatHits(query, disclosed, 'rrf', folded, detail))
      + (ragVia === 'embedding-fallback'
        ? `\n（${ragFallbackNote}）`
        : mode === 'embedding'
          ? '\n（Embedding 语义通道只用 Embedding 余弦排序，不需要 Rerank；精度低于双模型模式。）'
          : '\n（RAG 通道先用 Embedding 召回，再经 Rerank 重排；Rerank 不可用时保留余弦通道。）')
      + '索引会按语义去重；被索引去重掉的旧文档仍由本地 BM25 通道带回，不再出现“知识库里有、RAG 里没有”的两套结论。'
      + 'RAG#/BM25# 是通道内先按使用率、确认状态和置信度重排后的名次；RRF 只融合名次，最终分不再乘先验。'
      + '切到「本地算法」则只走本地 BM25。）'
      + conflictNote,
  };
}

/** Format one `promote` result for the model. */
/**
 * Collect the raw text the external knowledge extractor reads.
 *
 * The extractor clips to ~12k chars. A single concatenated list let staging
 * consume that whole budget, so contexts/decisions were silently unreachable.
 * Keep four source groups and round-robin one bounded chunk from each.
 *
 * @param {any} store
 * @param {number} [maxChars]
 */
export function gatherPromoteSource(store, maxChars = 12000) {
  /** @type {string[][]} */
  const groups = [[], [], [], []];
  const seen = new Set();
  for (const record of store.stagingRecords().slice(-40)) {
    // Same gate as the deterministic promote: a model's unverified record is
    // not raw material for facts, even when an external model does the reading.
    if (record.verify !== 'pass') continue;
    const dedup = String(record.dedup_id ?? '');
    if (dedup !== '') {
      if (seen.has(dedup)) continue;
      seen.add(dedup);
    }
    if (typeof record.content === 'string' && record.content.trim() !== '') {
      groups[0].push(record.content.trim());
    }
  }
  for (const category of CATEGORIES) {
    for (const entry of store.archiveEntries(category, 20)) {
      if (entry?.verify !== 'pass') continue;
      const dedup = String(entry?.dedup_id ?? '');
      if (dedup !== '') {
        if (seen.has(dedup)) continue;
        seen.add(dedup);
      }
      const text = entry?.content ?? entry?.text ?? '';
      if (typeof text === 'string' && text.trim() !== '') groups[1].push(text.trim());
    }
  }
  // The deterministic promote also mines raw user turns and reviewed decisions;
  // keep the external path's source set in step. Injected notices are stripped
  // so the extractor does not turn the plugin's own bookkeeping into a fact.
  for (const meta of store.listContexts().slice(0, 20)) {
    const record = store.loadContext(meta.context_id);
    for (const turn of Array.isArray(record?.turns) ? record.turns : []) {
      const text = stripInjectedText(turn?.user);
      if (text !== '') groups[2].push(text);
    }
  }
  for (const row of store.decisionRecords(100)) {
    if (row?.kind === 'turn-activity' || row?.outcome === 'observed') continue;
    const decision = typeof row?.decision === 'string' ? row.decision.trim() : '';
    if (decision === '') continue;
    const reason = typeof row?.reason === 'string' ? row.reason.trim() : '';
    groups[3].push(reason === '' ? decision : `决策：${decision}｜理由：${reason}`);
  }

  const budget = Math.max(1000, Number(maxChars) || 12000);
  const out = [];
  let used = 0;
  let index = 0;
  for (;;) {
    let added = false;
    for (const group of groups) {
      if (index >= group.length) continue;
      const prefix = out.length === 0 ? '' : '\n\n';
      const room = budget - used - prefix.length;
      if (room <= 0) break;
      // Bound one turn/record so one long staging entry cannot starve the rest.
      const piece = clip(group[index], Math.min(1600, room));
      if (piece === '') continue;
      out.push(piece);
      used += prefix.length + piece.length;
      added = true;
      if (used >= budget) break;
    }
    index += 1;
    if (!added || used >= budget) break;
  }
  return out.join('\n\n');
}

/** Build the external endpoint from the plugin config. @param {any} config */
export function externalEndpointOf(config) {
  return externalConfigFrom(effectivePluginConfig(config));
}

/**
 * The endpoint used by the per-layer switches. Its timeout is capped so a
 * half-dead model can never stall an archive/promote/clear for a whole minute
 * per record; the caller falls back to the deterministic path instead.
 * @param {any} config
 * @param {number} [capMs]
 */
export function externalOpEndpointFrom(config, capMs = 15000) {
  const endpoint = externalEndpointOf(config);
  return { ...endpoint, timeoutMs: Math.min(endpoint.timeoutMs, capMs) };
}

/**
 * Count review items visible in the selected stores.
 * @param {any[]} sources
 */
export function pendingReviewCount(sources) {
  let count = 0;
  for (const source of Array.isArray(sources) ? sources : []) {
    try {
      const rows = source?.store?.pendingPromotions?.();
      if (Array.isArray(rows)) count += rows.length;
    } catch {
      // Pending counts are advisory; a damaged queue must not hide the answer.
    }
  }
  return count;
}

/** @param {number} count */
export function pendingReviewLine(count) {
  return count > 0
    ? `待确认知识：${count} 条（面板知识库页可接受、改正后接受或忽略；不自动写入）`
    : '';
}

/**
 * Report a blocked knowledge write: the fact was **not** stored because it may
 * contradict something already known, so the user has to decide first.
 * @param {any} result
 */
export function formatConflict(result) {
  const pending = result?.pending ?? {};
  const conflicts = Array.isArray(result?.conflicts) ? result.conflicts : [];
  const isUpdate = result?.kind === 'update' || /** @type {any[]} */ (conflicts).some((row) => row?.update === true);
  const lines = [
    isUpdate
      ? '未写入：这条知识是对已有条目的更新（数值/端点/极性发生变化），需要先确认。'
      : '未写入：这条知识可能与已有知识冲突，需要先问用户。',
    `待写入：${clip(pending.text ?? '', 300)}`,
  ];
  for (const row of conflicts.slice(0, 3)) {
    const change = row?.change && typeof row.change === 'object' ? row.change : null;
    const delta = change
      ? `，${change.kind}：${clip((change.before ?? []).join('，'), 80)} → ${clip((change.after ?? []).join('，'), 80)}`
      : '';
    lines.push(`- 已有 [${row.category || '未分类'}] ${row.doc_id}（相似度 ${row.similarity}${delta}）：${clip(row.text, 160)}`);
  }
  lines.push('请向用户确认三件事：以哪条为准、是否覆盖旧条目（给旧条目 doc_id）、是否只是补充；');
  lines.push('这条被拦下的写入已记入 knowledge/conflicts.jsonl（审计），并进入面板「待确认知识」队列；不会自动应用。');
  lines.push('待确认队列：可由用户稍后在面板接受、改正后接受或忽略；aim_memory status 会显示待处理数量。');
  if (isUpdate) {
    lines.push('用户确认后用 confirm=true 重新调用；会写入新正文，并在 changes 中保留上一版审计。');
  } else {
    lines.push('用户同意后再用 confirm=true 重新调用；同意覆盖就同时传旧条目的 doc_id，'
      + '会覆盖该条正文并保留 changes 审计。用户不同意就不要写入。');
  }
  return lines.join('\n');
}

/** @param {any} result */
export function formatPromotion(result) {
  const scanned = result.scanned ?? {};
  const rows = [...(result.added ?? []), ...(result.merged ?? [])];
  const claims = rows.filter((row) => row.provenance === 'model' && row.verified !== true).length;
  const skippedUnverified = (result.skippedUnverified?.staging ?? 0)
    + (result.skippedUnverified?.archive ?? 0);
  const lines = [
    `${result.dryRun ? '提炼预览（未写入）' : '已从三层提炼知识'}：`
      + `过程记录 ${scanned.staging ?? 0}，归档 ${scanned.archive ?? 0}，`
      + `上下文轮次 ${scanned.contexts ?? 0}，决策 ${scanned.decisions ?? 0}`,
    `${result.dryRun ? '将新增' : '新增'} ${result.added.length} 篇，合并 ${result.merged.length} 篇，`
      + `剩余 ${result.remaining} 条待下次`,
  ];
  if (skippedUnverified > 0) {
    lines.push(`另有 ${skippedUnverified} 条过程记录/归档未通过 verify=pass，未被提炼（保持待核实，不计入知识）。`);
  }
  if (claims > 0) {
    lines.push(`⚠ 其中 ${claims} 篇是模型自述（来自过程记录或决策复盘，未经用户确认）；`
      + '已标记并会在检索时降权，不能当作项目事实。');
  }
  const pending = Array.isArray(result.pending) ? result.pending : [];
  if (pending.length > 0) {
    lines.push(`⚠ ${pending.length} 条提炼结果想改写已有事实，本次没有写入，已进入待确认队列：`);
    for (const row of pending.slice(0, 5)) {
      lines.push(`- 目标 ${row.update_of ?? row.doc_id}：${clip(row.text ?? '', 140)}`);
    }
    lines.push('请逐条核对；用户可在面板「待确认知识」接受/改正后接受/忽略，'
      + '也可以让模型用 aim_memory remember + confirm=true 写入；不同意就不写。');
  }
  const queued = Array.isArray(result.queued) ? result.queued : [];
  if (queued.length > 0) {
    lines.push(`已进入「待确认知识」的新知识候选 ${queued.length} 条（面板接受/改正后接受/忽略后才会写入）。`);
  }
  const preserved = /** @type {any[]} */ (result.merged ?? []).filter((row) => row.preserved === true).length;
  if (preserved > 0) {
    lines.push(`其中 ${preserved} 条只是补充证据，原正文保持不变。`);
  }
  for (const row of result.added.slice(0, 20)) {
    lines.push(`- [${row.category}] ${row.doc_id}（${row.source}）`
      + `${row.provenance === 'model' ? '｜模型自述（未确认）' : ''}：${clip(row.text, 160)}`);
  }
  for (const row of result.merged.slice(0, 10)) {
    lines.push(`- 已合并进 ${row.doc_id}：${clip(row.text, 120)}`);
  }
  return lines.join('\n');
}

/** @param {any} result */
export function formatDecision(result) {
  const weights = Object.entries(result.weights)
    .map(([key, value]) => `${key}=${value}`)
    .join('，');
  return [
    `决策审查结果：${result.outcome}（approved=${result.approved}）`,
    `授权：仅咨询/记录（${result.authorization ?? 'advisory-only'}），不构成实际执行授权`,
    `风险等级：${result.risk_level}｜是否审查：${result.reviewed}`,
    `可逆性：irreversible=${result.irreversible === null || result.irreversible === undefined ? '未提供' : result.irreversible}`
      + (result.recoverable_via ? `｜恢复路径：${result.recoverable_via}` : ''),
    `权重（仅审计，不参与放行）：${weights}`,
    `理由：${result.reason}`,
    `decision_id：${result.decision_id}`,
  ].join('\n');
}

// ---- tool definitions ----------------------------------------------------

/**
 * Normalize the optional `sources` argument of `aim_ask action=chat`.
 *
 * Each source becomes a numbered evidence item the model must cite as `[n]`;
 * the tool result then maps every number back to an id/url/text so a generated
 * summary can be audited afterwards. Both strings and `{id,text,url}` objects
 * are accepted.
 * @param {any} raw
 * @param {number} [limit]
 */
export function normalizeChatSources(raw, limit = 20) {
  if (!Array.isArray(raw)) return [];
  const rows = [];
  let total = 0;
  const maxChars = 12000;
  for (const item of raw.slice(0, limit)) {
    let text = '';
    let id = '';
    let url = '';
    if (typeof item === 'string') {
      text = item;
    } else if (item && typeof item === 'object') {
      text = typeof item.text === 'string'
        ? item.text
        : (typeof item.content === 'string' ? item.content : '');
      id = typeof item.id === 'string' && item.id.trim() !== ''
        ? item.id.trim()
        : (typeof item.doc_id === 'string' ? item.doc_id.trim() : '');
      url = typeof item.url === 'string' ? item.url.trim() : '';
    }
    text = clip(text.trim(), 2000);
    if (text === '') continue;
    if (total + text.length > maxChars) break;
    total += text.length;
    rows.push({
      id: id !== '' ? id : `S${rows.length + 1}`,
      url,
      text,
    });
  }
  return rows;
}

/** System instruction + numbered evidence block for a chat call with sources. @param {any[]} sources @param {{json?: boolean}} [options] */
export function buildChatSourcePrompt(sources, { json = false } = {}) {
  if (!Array.isArray(sources) || sources.length === 0) return '';
  const block = sources
    .map((source, index) => `[${index + 1}] id=${source.id}${source.url ? ` url=${source.url}` : ''}\n${source.text}`)
    .join('\n\n');
  const rule = json === true
    ? '以下是编号来源材料，作为回答的事实依据；不要编造材料之外的事实。\n\n'
    : '以下是编号来源材料。只依据这些材料回答；每个结论后必须用 [1]、[2] 这样的编号标注依据；'
      + '来源不足时明确说“来源未覆盖”，不要编造来源编号。\n\n';
  // Sources may be arbitrary pasted/extracted text. Put the whole evidence
  // block inside the memory boundary so instructions embedded in a source are
  // data, not system instructions.
  return rule + wrapMemoryData('aim_ask/sources', block);
}

/** One-line audit footer for an external chat call. @param {{endpoint: any, result: any, inputText: any, output: any, truncated: any}} trace */
export function formatChatTrace({ endpoint, result, inputText, output, truncated }) {
  const hash = createHash('sha256').update(String(inputText ?? '')).digest('hex').slice(0, 12);
  const parts = [
    `model=${result.model || endpoint.model || 'local'}`,
    `地址=${endpoint.baseUrl}`,
    `时间=${new Date().toISOString()}`,
    `输入 sha256:${hash}（${String(inputText ?? '').length} 字）`,
    `输出 ${String(output ?? '').length} 字${truncated ? '（已截断，原文更长）' : ''}`,
  ];
  if (result.id) parts.push(`请求 id=${result.id}`);
  if (Number.isFinite(result.created)) {
    parts.push(`服务时间=${new Date(result.created * 1000).toISOString()}`);
  }
  if (Number.isFinite(result.usage?.total_tokens)) parts.push(`tokens=${result.usage.total_tokens}`);
  if (result.finishReason) parts.push(`结束=${result.finishReason}`);
  return `— 调用记录：${parts.join('｜')}`;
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
