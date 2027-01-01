/**
 * Conversation-scoped memory: one independent store per conversation, plus the
 * shared (legacy) store at the memory root.
 *
 * Layout:
 *
 *   <root>/                      shared store — every conversation may read it
 *     staging/ archive/ snapshots/ knowledge/ decisions/ contexts/
 *     sessions/
 *       s_<hash16>/
 *         session.json           conversation metadata
 *         staging/ archive/ snapshots/ knowledge/ decisions/ contexts/
 *         compaction_status.json
 *
 * A conversation is addressed by its Session id; the directory name is a stable
 * hash of that id so any Session id (UUID, opaque string) becomes a safe path
 * segment without leaking it into the filesystem. `session.json` keeps the real
 * id, the workspace and the parent Session so the panel can label the row and a
 * later conversation can discover the others.
 */

import fs from 'node:fs';
import path from 'node:path';

import { MemoryStore } from './store.js';
import { workspaceIndex, workspaceIndexCached } from './dsh-workspace.js';
import { SCHEMA_VERSION } from './memory-constants.js';
import { ensureDir } from './fs-primitives.js';
import { hash40, nowIso } from './ids.js';
import { readJson, writeJson, fileWriteGeneration } from './file-io.js';
import { withFileLock, withFileLockSync } from './file-locks.js';

/** Directory under the memory root that holds one store per conversation. */
export const SESSIONS_DIR = 'sessions';

const SESSION_META_CACHE_MAX = 2000;
/** @type {Map<string, {mtimeMs: number, size: number, ctimeMs: number, gen: number, digest: string, value: any}>} */
const sessionMetaCache = new Map();

/**
 * Parse session metadata once per content identity. Fresh files are checked by
 * digest (same-length rewrites on Windows can keep mtime); older files use the
 * stat + write-generation fast path.
 *
 * @param {string} file
 * @returns {any}
 */
function readSessionMetaCached(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    sessionMetaCache.delete(file);
    return null;
  }
  const identity = {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    ctimeMs: stat.ctimeMs,
    gen: fileWriteGeneration(file),
  };
  const hit = sessionMetaCache.get(file);
  if (hit
    && hit.mtimeMs === identity.mtimeMs
    && hit.size === identity.size
    && hit.ctimeMs === identity.ctimeMs
    && hit.gen === identity.gen) {
    if (Date.now() - identity.mtimeMs > 2000) return hit.value;
    try {
      if (hit.digest === hash40(fs.readFileSync(file, 'utf8'))) return hit.value;
    } catch {
      return null;
    }
  }
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const value = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  if (value === null) {
    sessionMetaCache.delete(file);
    return null;
  }
  if (sessionMetaCache.size >= SESSION_META_CACHE_MAX) {
    const oldest = sessionMetaCache.keys().next().value;
    if (typeof oldest === 'string') sessionMetaCache.delete(oldest);
  }
  sessionMetaCache.set(file, { ...identity, digest: hash40(raw), value });
  return value;
}

/** Metadata file inside one conversation directory. */
export const SESSION_META_FILE = 'session.json';

/** `sessionKey` output shape; the UI and the resolver rely on it. */
const SESSION_KEY_RE = /^s_[0-9a-f]{16}$/;

/**
 * Cross-process gate for creating the first directory of a conversation.
 *
 * Git sync holds this gate while it enumerates session directories and takes
 * their content/metadata locks. Without it, a conversation created after the
 * enumeration could write a JSONL file while sync is reading the tree.
 *
 * @param {string} root
 * @returns {string}
 */
export function sessionCreationGate(root) {
  return path.join(path.resolve(root), SESSIONS_DIR, '.write.lock');
}

const SESSION_CREATE_LOCK = Object.freeze({ timeoutMs: 120000, staleMs: 300000 });

/**
 * Stable, filesystem-safe directory name for one Session id.
 *
 * Returns `null` for an empty id so callers can fall back to the shared store
 * instead of creating a nameless conversation.
 *
 * @param {any} sessionId
 * @returns {string|null}
 */
export function sessionKey(sessionId) {
  const id = String(sessionId ?? '').trim();
  if (id === '') return null;
  return `s_${hash40(id).slice(0, 16)}`;
}

/**
 * True when the value looks like a conversation key.
 * @param {any} value
 * @returns {boolean}
 */
export function isSessionKey(value) {
  return typeof value === 'string' && SESSION_KEY_RE.test(value);
}

/**
 * Short human-readable handle used in tool output and fallbacks.
 * @param {any} sessionId
 * @returns {string}
 */
export function shortSessionId(sessionId) {
  const id = String(sessionId ?? '').trim();
  if (id === '') return '未知对话';
  return id.length <= 10 ? id : `${id.slice(0, 8)}…`;
}

/**
 * Manage every conversation store under one memory root.
 *
 * The class is stateless apart from a `MemoryStore` cache: all state lives in
 * `session.json` files, so two processes agree and a crash never loses the
 * mapping from a Session id to its directory.
 */
export class MemoryScopes {
  /**
   * @param {string} root - absolute memory root.
   * @param {{maxContentChars?: number, maxSnapshotBytes?: number, contextRawBudgetBytes?: number, defaultTopK?: number, [key: string]: any}} [options]
   */
  constructor(root, options = /** @type {any} */ ({})) {
    this.root = path.resolve(root);
    this.sessionsDir = path.join(this.root, SESSIONS_DIR);
    this.options = {
      maxContentChars: options.maxContentChars,
      maxSnapshotBytes: options.maxSnapshotBytes,
      contextRawBudgetBytes: options.contextRawBudgetBytes,
      defaultTopK: options.defaultTopK,
      knowledgeBackend: options.knowledgeBackend,
      stagingRetentionDays: options.stagingRetentionDays,
      contextRetentionDays: options.contextRetentionDays,
      decisionRetentionDays: options.decisionRetentionDays,
      autoDecisionRetentionDays: options.autoDecisionRetentionDays,
      backupRetentionDays: options.backupRetentionDays,
      redactSecrets: options.redactSecrets,
    };
    // DSH sessions directory, used to resolve each conversation's workspace;
    // tests inject this so they never depend on the machine's real home.
    this.dshSessionsDir = typeof options.dshSessionsDir === 'string' && options.dshSessionsDir !== ''
      ? options.dshSessionsDir
      : undefined;
    this.workspaceRegistry = options.workspaceRegistry && typeof options.workspaceRegistry.list === 'function'
      ? options.workspaceRegistry
      : null;
    this.stores = new Map();
  }

  /** Close every cached SQLite-backed store. */
  close() {
    for (const store of this.stores.values()) store.close?.();
    this.stores.clear();
  }

  /** Store for the shared (root-level, pre-isolation) layer. */
  sharedStore() {
    return this.storeAt(this.root, 'shared');
  }

  /**
   * Absolute directory of one conversation.
   * @param {string} key
   * @returns {string}
   */
  sessionDir(key) {
    if (!isSessionKey(key)) throw new Error(`对话目录名不合法：${String(key)}`);
    return path.join(this.sessionsDir, key);
  }

  /**
   * Store for one conversation key (no metadata side effect).
   * @param {string} key
   * @returns {MemoryStore}
   */
  sessionStore(key) {
    return this.storeAt(this.sessionDir(key), key);
  }

  /**
   * Cached `MemoryStore` factory; stores are cheap wrappers around the root.
   * @param {string} dir
   * @param {string} cacheKey
   * @returns {MemoryStore}
   */
  storeAt(dir, cacheKey) {
    let store = this.stores.get(cacheKey);
    if (!store) {
      store = new MemoryStore(dir, this.options);
      this.stores.set(cacheKey, store);
    }
    return store;
  }

  /**
   * Resolve (and record) the store for one Session id.
   *
   * @param {string} sessionId
   * @param {any} [meta] - fields to persist into session.json.
   * @returns {{store: MemoryStore, key: string, meta: any}}
   */
  sessionStoreFor(sessionId, meta = /** @type {any} */ ({})) {
    const key = sessionKey(sessionId);
    if (key === null) throw new Error('对话 id 不能为空');
    const merged = this.touch(key, { ...meta, session_id: String(sessionId) });
    return { store: this.sessionStore(key), key, meta: merged };
  }

  /**
   * Record a conversation without writing memory data.
   *
   * @param {string} sessionId
   * @param {any} [meta]
   */
  ensureSession(sessionId, meta = /** @type {any} */ ({})) {
    const key = sessionKey(sessionId);
    if (key === null) return null;
    this.touch(key, { ...meta, session_id: String(sessionId) });
    return key;
  }

  /**
   * Read one conversation's metadata, or null.
   * @param {string} key
   * @returns {any}
   */
  readMeta(key) {
    if (!isSessionKey(key)) return null;
    return readSessionMetaCached(path.join(this.sessionDir(key), SESSION_META_FILE));
  }

  /**
   * Merge fields into session.json; creation keeps `created_at`.
   *
   * Sync variant: the host hooks (ensureSession/setTitle) run inside the
   * host's turn and are low-frequency; panel writes go through
   * {@link touchAsync} so a busy panel does not block the event loop.
   *
   * @param {string} key
   * @param {any} patch
   * @returns {any}
   */
  touch(key, patch) {
    const dir = this.sessionDir(key);
    const file = path.join(dir, SESSION_META_FILE);
    // The panel and the host both update this file (title, visibility, last
    // turn). Re-read under the lock so the later writer keeps the earlier
    // writer's fields instead of replacing the whole document.
    const write = () => {
      const merged = mergeSessionMeta(readJson(file), patch, key);
      writeJson(file, merged);
      return merged;
    };
    if (fs.existsSync(dir)) return withFileLockSync(file, write);
    // A brand-new conversation is serialized against Git sync inventory: a
    // commit/pull that already enumerated sessions must not miss this directory.
    return withFileLockSync(sessionCreationGate(this.root), () => {
      ensureDir(dir);
      return withFileLockSync(file, write);
    }, SESSION_CREATE_LOCK);
  }

  /**
   * Async variant of {@link touch} for HTTP handlers.
   *
   * @param {string} key - conversation key (`s_<hash16>`).
   * @param {any} patch - fields to merge.
   * @returns {Promise<any>} the merged metadata.
   */
  async touchAsync(key, patch) {
    const dir = this.sessionDir(key);
    const file = path.join(dir, SESSION_META_FILE);
    const write = () => {
      const merged = mergeSessionMeta(readJson(file), patch, key);
      writeJson(file, merged);
      return merged;
    };
    if (fs.existsSync(dir)) return withFileLock(file, write);
    return withFileLock(sessionCreationGate(this.root), () => {
      ensureDir(dir);
      return withFileLock(file, write);
    }, SESSION_CREATE_LOCK);
  }

  /**
   * Record the DSH-generated conversation title.
   *
   * Titles change rarely and this runs after every turn, so an unchanged title
   * must not rewrite the metadata file. A user-set `label` always wins on read.
   *
   * @param {string} key
   * @param {any} title
   * @returns {any}
   */
  setTitle(key, title) {
    const value = String(title ?? '').trim();
    if (value === '') return this.readMeta(key);
    const current = this.readMeta(key) ?? {};
    if (current.auto_title === value) return current;
    return this.touch(key, { auto_title: value });
  }

  /**
   * Turn cross-conversation access on or off for one conversation.
   * @param {string} key
   * @param {any} isPublic
   * @returns {Promise<any>}
   */
  async setPublic(key, isPublic) {
    return this.touchAsync(key, { public: isPublic === true });
  }

  /**
   * Restrict cross-conversation access to a named list of conversations.
   *
   * `public` still wins over this list (it opens the conversation to everyone).
   * An empty list with `public: false` makes it private again. The conversation
   * itself is dropped from the list: it always reads itself, so a self-grant
   * would only be noise in the panel.
   *
   * @param {string} key - conversation key (`s_<hash16>`).
   * @param {string[]} viewerIds - Session ids (or keys) allowed to read it.
   */
  async setViewers(key, viewerIds) {
    const own = String(this.readMeta(key)?.session_id ?? '').trim();
    const seen = new Set();
    const viewers = [];
    for (const raw of Array.isArray(viewerIds) ? viewerIds : []) {
      const id = typeof raw === 'string' ? raw.trim() : '';
      if (id === '' || id === own || seen.has(id)) continue;
      seen.add(id);
      viewers.push(id);
      // The panel lists at most this many conversations; a larger grant cannot
      // be expressed there and only bloats session.json.
      if (viewers.length >= 50) break;
    }
    return this.touchAsync(key, { viewers });
  }

  /** Every stored conversation, newest activity first. */
  listSessions() {
    if (!fs.existsSync(this.sessionsDir)) return [];
    // Grouping key: the workspace that opened the conversation (DSH's own
    // session bucket), not the live working directory — walking into a
    // sub-folder mid-conversation must not look like a new workspace.
    const workspaces = this.workspaceRegistry
      ? workspaceIndex(this.dshSessionsDir, this.workspaceRegistry)
      : workspaceIndexCached(this.dshSessionsDir);
    const rows = [];
    for (const name of fs.readdirSync(this.sessionsDir)) {
      if (!isSessionKey(name)) continue;
      const meta = this.readMeta(name) ?? { key: name, session_id: '' };
      const sessionId = typeof meta.session_id === 'string' ? meta.session_id : '';
      const viewerList = /** @type {any[]} */ (meta.viewers);
      rows.push({
        key: name,
        sessionId,
        parentSessionId: typeof meta.parent_session_id === 'string' ? meta.parent_session_id : '',
        workspace: workspaces.get(sessionId)
          || (typeof meta.workspace === 'string' ? meta.workspace : ''),
        agentPreset: typeof meta.agent_preset === 'string' ? meta.agent_preset : '',
        label: typeof meta.label === 'string' ? meta.label : '',
        title: typeof meta.auto_title === 'string' ? meta.auto_title : '',
        // Display name: an explicit label wins over the automatic DSH title.
        name: typeof meta.label === 'string' && meta.label !== ''
          ? meta.label
          : (typeof meta.auto_title === 'string' ? meta.auto_title : ''),
        public: meta.public === true,
        // Conversations allowed to read this one when it is not public.
        viewers: Array.isArray(meta.viewers)
          ? viewerList.filter((id) => typeof id === 'string' && id !== '')
          : [],
        createdAt: typeof meta.created_at === 'string' ? meta.created_at : '',
        updatedAt: typeof meta.updated_at === 'string' ? meta.updated_at : '',
      });
    }
    rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return rows;
  }

  /**
   * Resolve a conversation from a key, a Session id, or a unique id/key prefix.
   *
   * @param {string} candidate
   * @returns {{key: string, sessionId: string, meta: any}|null}
   */
  resolve(candidate) {
    const value = String(candidate ?? '').trim();
    if (value === '') return null;
    const rows = this.listSessions();
    const exact = rows.find((row) => row.key === value || (row.sessionId !== '' && row.sessionId === value));
    if (exact) return { key: exact.key, sessionId: exact.sessionId, meta: this.readMeta(exact.key) ?? exact };
    if (value.length < 4) return null;
    const byPrefix = rows.filter((row) => row.key.startsWith(value)
      || (row.sessionId !== '' && row.sessionId.startsWith(value)));
    if (byPrefix.length !== 1) return null;
    const row = byPrefix[0];
    return { key: row.key, sessionId: row.sessionId, meta: this.readMeta(row.key) ?? row };
  }

  /**
   * Layer counts for one conversation (zeroes when it has no data).
   * @param {string} key
   */
  counts(key) {
    const store = this.sessionStore(key);
    return {
      staging: store.stagingRecords().length,
      archive: store.archivedCount(),
      snapshots: store.listSnapshots().length,
      knowledge: store.documents().length,
      decisions: store.decisionStats().total,
      contexts: store.listContexts().length,
    };
  }

  /** Layer counts for the shared store. */
  sharedCounts() {
    const store = this.sharedStore();
    return {
      staging: store.stagingRecords().length,
      archive: store.archivedCount(),
      snapshots: store.listSnapshots().length,
      knowledge: store.documents().length,
      decisions: store.decisionStats().total,
      contexts: store.listContexts().length,
    };
  }

  /** True when the shared layer holds at least one record of any kind. */
  sharedHasData() {
    return Object.values(this.sharedCounts()).some((count) => count > 0);
  }
}

/**
 * Merge one patch into a conversation metadata document.
 *
 * Kept separate so the sync and async lock paths write identical bytes;
 * `format`/`key`/`created_at` keep the first values and `updated_at` moves.
 *
 * @param {any} previous
 * @param {any} patch
 * @param {string} key
 * @returns {any}
 */
function mergeSessionMeta(previous, patch, key) {
  const base = previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : {};
  const now = nowIso();
  const merged = {
    format: 1,
    ...base,
    ...patch,
    schema_version: SCHEMA_VERSION,
    key,
    created_at: typeof base.created_at === 'string' ? base.created_at : now,
    updated_at: now,
  };
  // Never persist `undefined` fields; they would disappear in JSON anyway.
  for (const name of Object.keys(merged)) {
    if (merged[name] === undefined || merged[name] === null) delete merged[name];
  }
  return merged;
}
