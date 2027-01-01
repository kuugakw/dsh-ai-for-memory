/**
 * Execution context for memory calls: workspace/root resolution, scopes,
 * readable conversation sources and the current conversation id. Kept separate
 * from retrieval and model-facing formatting so API and context code can depend
 * on this domain boundary directly.
 */

import path from 'node:path';
import { MemoryScopes, sessionKey, shortSessionId } from './scopes.js';
import { ensureDefaultMemoryDirIgnored } from './gitignore.js';
import { markActivity } from './activity.js';
import { defaultRegistryDir, rememberRoot } from './registry.js';
import { errorMessage } from './errors.js';
import { normalizeDirectoryName } from './config.js';
import { trackToolScopes } from './tool-adapter.js';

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

  /**
   * Scopes wrapper for one memory root.
   * @param {string} root
   * @param {any} config
   * @param {any} [deps]
   */
  export function createScopes(root, config, deps = {}) {
    let workspaceRegistry;
    try {
      workspaceRegistry = typeof deps?.getService === 'function'
        ? deps.getService('workspaceRegistry')
        : deps?.workspaceRegistry;
    } catch {
      workspaceRegistry = undefined;
    }
    return new MemoryScopes(root, { ...storeOptions(config), workspaceRegistry });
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
    const scopes = createScopes(root, config, deps);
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
/**
 * @param {any} context
 * @param {string} [scope]
 * @param {any[] | null} [sessionRows] already-listed sessions, to avoid a second directory scan
 */
export function memorySources(context, scope = 'session', sessionRows = null) {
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
  const rows = Array.isArray(sessionRows) ? sessionRows : /** @type {any[]} */ (scopes.listSessions());
  for (const row of rows) {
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
 * Sources for one call plus the hidden-conversation count, sharing a single
 * `listSessions()` scan. `scope=all` search used to enumerate every session
 * twice: once to build sources and again just to count inaccessible ones.
 *
 * @param {any} context
 * @param {string} [scope]
 * @returns {{sources: any[], hiddenConversations: number}}
 */
export function memorySourcesWithVisibility(context, scope = 'session') {
  const all = scope === 'all';
  const rows = all ? /** @type {any[]} */ (context.scopes.listSessions()) : [];
  const sources = memorySources(context, scope, rows);
  if (!all) return { sources, hiddenConversations: 0 };
  const ownKey = context.sessionId === '' ? null : sessionKey(context.sessionId);
  const hiddenConversations = rows.filter((row) => !scopeVisibleTo(row, ownKey, context.sessionId)).length;
  return { sources, hiddenConversations };
}

/** Default conversation budget for one cross-conversation search. */
export const SEARCH_SOURCE_BUDGET = 200;

/**
 * Bound how many readable conversations one search fans out to. The calling
 * conversation stays first (it is the first session source), other sessions
 * keep their newest-activity order, and the shared layer is never counted or
 * dropped by this budget. `0` (or any non-positive/non-integer value) means no
 * limit, which is the explicit escape hatch for callers that need every
 * readable conversation.
 *
 * @param {any[]} sources
 * @param {number} limit
 * @returns {{sources: any[], skipped: number}}
 */
export function limitSearchSources(sources, limit) {
  const list = Array.isArray(sources) ? sources : [];
  const max = Number.isInteger(limit) && limit > 0 ? limit : 0;
  if (max === 0) return { sources: list, skipped: 0 };
  const kept = [];
  let conversations = 0;
  let skipped = 0;
  for (const source of list) {
    if (source?.scope !== 'session') {
      kept.push(source);
      continue;
    }
    conversations += 1;
    if (conversations <= max) kept.push(source);
    else skipped += 1;
  }
  return { sources: kept, skipped };
}

/**
 * Conversations the caller may read: its own plus every one it was granted.
 *
 * Used by the status/sessions summaries so a conversation the caller was not
 * granted never leaks its name or size.
 * @param {any} context
 */
export function readableConversations(context) {
  return conversationAccessListing(context).rows;
}

/**
 * Readable conversation rows and the hidden count from one session scan.
 * `aim_context status/sessions` need both and used to enumerate every
 * `session.json` twice.
 *
 * @param {any} context
 * @returns {{rows: any[], closed: number}}
 */
export function conversationAccessListing(context) {
  const { scopes, sessionId } = context;
  const ownKey = sessionId === '' ? null : sessionKey(sessionId);
  const rows = [];
  let closed = 0;
  for (const row of /** @type {any[]} */ (scopes.listSessions())) {
    if (scopeVisibleTo(row, ownKey, sessionId)) rows.push(row);
    else closed += 1;
  }
  return { rows, closed };
}

/** Count of conversations hidden from this caller by their access setting. @param {any} context */
export function closedConversationCount(context) {
  return conversationAccessListing(context).closed;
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
