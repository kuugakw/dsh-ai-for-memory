/**
 * User layer: a small, AI-facing profile of the person using the memory plugin.
 *
 * It is deliberately **not** one of the six memory layers. Those describe the
 * project and the conversation; this one describes the user's stable
 * preferences, style, habits, boundaries, environment and goals, so the model
 * can adapt how it answers rather than what it remembers about the project.
 *
 * Storage is one JSON file per memory root (`user/profile.json`) and it is
 * shared by every conversation under that root, which is what makes a profile
 * carry across sessions instead of being re-learned every time. Entries are
 * short single sentences, deduplicated, capped, and redacted on write.
 */

import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson } from './file-io.js';
import { redactDeep } from './redaction.js';
import { withFileLockSync } from './file-locks.js';
import { isSessionKey, sessionKey } from './scopes.js';

/** Entry visibility scopes. A viewer-scoped entry lives in its owner session
 * profile and is readable by the owner plus the named conversations. */
export const USER_VISIBILITIES = Object.freeze(['session', 'shared', 'viewers']);

/** Known categories; anything else falls back to `preferences`. */
export const USER_CATEGORIES = Object.freeze([
  'preferences', 'style', 'habits', 'boundaries', 'environment', 'goals', 'identity',
]);

/** One-line labels used in tool output and the panel. */
export const USER_CATEGORY_LABELS = Object.freeze({
  preferences: '偏好',
  style: '表达风格',
  habits: '习惯',
  boundaries: '禁忌',
  environment: '环境',
  goals: '目标',
  identity: '背景',
});

export const USER_PROFILE_LIMITS = Object.freeze({
  maxEntries: 200,
  maxText: 300,
  maxTags: 6,
  maxInjectedChars: 4000,
});

/** `Date.prototype.toISOString` in one place, so tests can read a stable format. */
const nowIso = () => new Date().toISOString();

/**
 * Profile updates are short but can run in several DSH processes at once (the
 * host, the panel API server, MCP, another tool). Keep retry windows aligned
 * with the store's file locks.
 */
const PROFILE_LOCK = Object.freeze({ timeoutMs: 30000, staleMs: 30000 });

/** Whitespace/punctuation-insensitive form used for duplicate detection. */
/** @param {string} text */
function normalizedText(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[。！？!?，,；;：:、"'“”‘’（）()【】[\]…—\-_/\\]+/g, '');
}

/** @param {any} value @param {number} fallback */
function clampConfidence(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(1, Math.max(0, Math.round(number * 100) / 100));
}

/** @param {any} category */
function normalizeCategory(category) {
  const value = typeof category === 'string' ? category.trim() : '';
  return USER_CATEGORIES.includes(value) ? value : 'preferences';
}

/** @param {any} tags */
function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const seen = new Set();
  const out = [];
  for (const value of tags) {
    const tag = String(value ?? '').trim();
    if (tag === '' || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= USER_PROFILE_LIMITS.maxTags) break;
  }
  return out;
}

/** @param {any} value @returns {string[]} */
export function normalizeUserViewers(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of value) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= 50) break;
  }
  return out;
}

/**
 * Normalize visibility for one storage half. Root profiles are always shared;
 * conversation profiles may be private (`session`) or granted to named
 * conversations (`viewers`). A viewer-scoped row without viewers downgrades to
 * private rather than becoming accidentally public.
 * @param {'shared'|'session'} profileScope
 * @param {any} visibility
 * @param {any} viewers
 */
function normalizeVisibility(profileScope, visibility, viewers) {
  if (profileScope === 'shared') return { visibility: 'shared', viewers: [] };
  if (visibility === 'viewers') {
    const list = normalizeUserViewers(viewers);
    if (list.length > 0) return { visibility: 'viewers', viewers: list };
  }
  return { visibility: 'session', viewers: [] };
}

/** @param {any} row @param {'shared'|'session'} profileScope */
function normalizeStoredEntry(row, profileScope) {
  const vis = normalizeVisibility(profileScope, row?.visibility, row?.viewers);
  return {
    id: String(row.id),
    text: String(row.text),
    category: normalizeCategory(row.category),
    confidence: clampConfidence(row.confidence, 0.5),
    verified: row.verified === true,
    source: row.source === 'user' ? 'user' : 'model',
    tags: normalizeTags(row.tags),
    status: row.status === 'retired' ? 'retired' : 'active',
    evidence: typeof row.evidence === 'string' ? row.evidence : '',
    created_at: typeof row.created_at === 'string' ? row.created_at : '',
    updated_at: typeof row.updated_at === 'string' ? row.updated_at : '',
    visibility: vis.visibility,
    viewers: vis.viewers,
  };
}

/**
 * One profile document for one memory root.
 */
export class UserProfile {
  /** @param {string} root @param {'shared'|'session'|{scope?: string}} [options] */
  constructor(root, options = /** @type {any} */ ({})) {
    this.root = root;
    const configured = typeof options === 'string' ? options : options?.scope;
    /** @type {'shared'|'session'} */
    const inferred = path.basename(path.dirname(path.resolve(root))) === 'sessions' ? 'session' : 'shared';
    /** @type {'shared'|'session'} */
    this.scope = configured === 'session' || configured === 'shared' ? configured : inferred;
    this.dir = path.join(root, 'user');
    this.file = path.join(this.dir, 'profile.json');
    /** @type {any} */
    this._data = null;
    /** @type {string|null} */
    this._fileSignature = null;
  }

  /** Create the file on first write; reads never create it. */
  init() {
    return withFileLockSync(this.file, () => {
      if (!fs.existsSync(this.file)) {
        fs.mkdirSync(this.dir, { recursive: true });
        writeJson(this.file, { version: 1, entries: [], updated_at: nowIso() });
      }
      this._data = null;
      this._fileSignature = null;
      return this;
    }, PROFILE_LOCK);
  }

  /** @returns {string} */
  _signatureOfFile() {
    try {
      const stat = fs.statSync(this.file);
      return `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
    } catch {
      return '';
    }
  }

  /** @returns {{version: number, entries: any[], updated_at: string}} */
  load() {
    const signature = this._signatureOfFile();
    if (this._data && signature === this._fileSignature) return this._data;
    const raw = readJson(this.file);
    const entries = Array.isArray(raw?.entries)
      ? raw.entries.filter((/** @type {any} */ row) => row
        && typeof row === 'object'
        && typeof row.id === 'string'
        && typeof row.text === 'string'
        && row.text.trim() !== '')
        .map((/** @type {any} */ row) => normalizeStoredEntry(row, this.scope))
      : [];
    this._data = {
      version: 1,
      entries,
      updated_at: typeof raw?.updated_at === 'string' ? raw.updated_at : '',
    };
    // Remember the pre-read signature: if another process replaces the file
    // while this read is in flight, the next load sees the new signature and
    // reads again instead of caching older data under the newer signature.
    this._fileSignature = signature;
    return this._data;
  }

  /** @param {any} data */
  save(data) {
    fs.mkdirSync(this.dir, { recursive: true });
    const now = nowIso();
    const next = redactDeep({
      version: 1,
      entries: Array.isArray(data?.entries) ? data.entries : [],
      updated_at: now,
    });
    writeJson(this.file, next);
    this._data = next;
    this._fileSignature = this._signatureOfFile();
    return next;
  }

  /**
   * Run one read-modify-write under the cross-process profile lock. The whole
   * load → mutate → save sequence must be inside the lock: writeJson's atomic
   * rename only protects a single write, not an older read overwriting a newer
   * snapshot.
   * @template T
   * @param {() => T} fn
   * @returns {T}
   */
  _locked(fn) {
    return withFileLockSync(this.file, () => {
      this._data = null;
      this._fileSignature = null;
      return fn();
    }, PROFILE_LOCK);
  }

  /** Active entries, newest first. */
  /** @param {{includeRetired?: boolean, limit?: number}} [options] */
  list(options = {}) {
    /** @type {{includeRetired?: boolean, limit?: number}} */
    const settings = options ?? {};
    const includeRetired = settings.includeRetired === true;
    const limit = Number.isInteger(settings.limit) && /** @type {number} */ (settings.limit) > 0
      ? /** @type {number} */ (settings.limit)
      : USER_PROFILE_LIMITS.maxEntries;
    const rows = this.load().entries
      .filter((/** @type {any} */ row) => includeRetired || row.status !== 'retired')
      .slice()
      .sort((/** @type {any} */ left, /** @type {any} */ right) => {
        if (left.verified !== right.verified) return left.verified ? -1 : 1;
        const byTime = String(right.updated_at).localeCompare(String(left.updated_at));
        if (byTime !== 0) return byTime;
        return Number(right.confidence) - Number(left.confidence);
      });
    return rows.slice(0, limit);
  }

  /** @param {string} id */
  get(id) {
    return this.load().entries.find((/** @type {any} */ row) => row.id === id) ?? null;
  }

  /**
   * Add or merge entries. A duplicate (same normalized text) keeps the newest
   * wording, the larger confidence, and `verified` once the user confirmed it.
   *
   * @param {Array<{text?: string, category?: string, confidence?: number, verified?: boolean, tags?: string[], evidence?: string, visibility?: string, viewers?: string[]}>} entries
   * @param {{source?: 'user'|'model', visibility?: string, viewers?: string[]}} [options]
   * @returns {{added: any[], merged: any[], rejected: number}}
  */
  remember(entries, options = {}) {
    return this._locked(() => this._rememberUnlocked(entries, options));
  }

  /**
   * @param {Array<{text?: string, category?: string, confidence?: number, verified?: boolean, tags?: string[], evidence?: string, visibility?: string, viewers?: string[]}>} entries
   * @param {{source?: 'user'|'model', visibility?: string, viewers?: string[]}} [options]
   * @returns {{added: any[], merged: any[], rejected: number}}
   */
  _rememberUnlocked(entries, options = {}) {
    const data = this.load();
    const now = nowIso();
    const added = [];
    const merged = [];
    let rejected = 0;
    const list = Array.isArray(entries) ? entries : [];
    for (const input of list) {
      const text = String(input?.text ?? '').replace(/\s+/g, ' ').trim();
      if (text === '' || text.length > USER_PROFILE_LIMITS.maxText * 2) {
        rejected += 1;
        continue;
      }
      const clipped = text.length > USER_PROFILE_LIMITS.maxText
        ? `${text.slice(0, USER_PROFILE_LIMITS.maxText)}…`
        : text;
      const key = normalizedText(clipped);
      const existing = data.entries.find((/** @type {any} */ row) => normalizedText(row.text) === key);
      const verified = input?.verified === true || options.source === 'user';
      const source = verified ? 'user' : 'model';
      const requestedVisibility = input?.visibility ?? options.visibility;
      const requestedViewers = input?.viewers ?? options.viewers;
      if (existing) {
        existing.text = clipped;
        existing.category = normalizeCategory(input?.category ?? existing.category);
        existing.confidence = Math.max(
          clampConfidence(existing.confidence, 0.5),
          clampConfidence(input?.confidence, verified ? 0.9 : 0.5),
        );
        existing.verified = existing.verified === true || verified;
        existing.source = existing.verified ? 'user' : source;
        existing.tags = normalizeTags([...(Array.isArray(existing.tags) ? existing.tags : []), ...(input?.tags ?? [])]);
        if (typeof input?.evidence === 'string' && input.evidence !== '') existing.evidence = input.evidence;
        if (requestedVisibility !== undefined || requestedViewers !== undefined) {
          const vis = normalizeVisibility(
            this.scope,
            requestedVisibility ?? existing.visibility,
            requestedViewers ?? existing.viewers,
          );
          existing.visibility = vis.visibility;
          existing.viewers = vis.viewers;
        }
        existing.updated_at = now;
        merged.push({ ...existing });
        continue;
      }
      /** @type {any} */
      const vis = normalizeVisibility(
        this.scope,
        requestedVisibility ?? (this.scope === 'shared' ? 'shared' : 'session'),
        requestedViewers,
      );
      const row = {
        id: `u_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        text: clipped,
        category: normalizeCategory(input?.category),
        confidence: clampConfidence(input?.confidence, verified ? 0.9 : 0.5),
        verified,
        source,
        tags: normalizeTags(input?.tags),
        status: 'active',
        evidence: typeof input?.evidence === 'string' ? input.evidence : '',
        created_at: now,
        updated_at: now,
        visibility: vis.visibility,
        viewers: vis.viewers,
      };
      data.entries.push(row);
      added.push({ ...row });
    }
    // Cap: model-inferred entries go first, then the oldest, never a verified
    // statement the user actually made while an inference survives.
    if (data.entries.length > USER_PROFILE_LIMITS.maxEntries) {
      const excess = data.entries.length - USER_PROFILE_LIMITS.maxEntries;
      const victims = data.entries
        .map((/** @type {any} */ row, index) => ({ row, index }))
        .sort((/** @type {any} */ left, /** @type {any} */ right) => {
          if (left.row.verified !== right.row.verified) return left.row.verified ? 1 : -1;
          return String(left.row.updated_at).localeCompare(String(right.row.updated_at));
        })
        .slice(0, excess)
        .map((/** @type {any} */ item) => item.index)
        .sort((left, right) => right - left);
      for (const index of victims) data.entries.splice(index, 1);
    }
    this.save(data);
    // The cap can evict rows added in this very batch. Report only rows that
    // actually reached the final file; otherwise a caller (aim_user / the
    // panel) tells the user N additions succeeded when some never existed.
    const kept = new Set(data.entries.map((/** @type {any} */ row) => row.id));
    return {
      added: added.filter((/** @type {any} */ row) => kept.has(row.id)),
      merged: merged.filter((/** @type {any} */ row) => kept.has(row.id)),
      rejected,
    };
  }

  /**
   * Insert or replace one complete entry while preserving its id. Used when a
   * user moves an entry between the shared profile and a conversation profile.
   * @param {any} entry
   * @returns {any|null}
  */
  upsertEntry(entry) {
    return this._locked(() => this._upsertEntryUnlocked(entry));
  }

  /**
   * @param {any} entry
   * @returns {any|null}
   */
  _upsertEntryUnlocked(entry) {
    if (!entry || typeof entry.id !== 'string' || typeof entry.text !== 'string'
      || entry.text.trim() === '') return null;
    const data = this.load();
    const normalized = normalizeStoredEntry(entry, this.scope);
    const index = data.entries.findIndex((/** @type {any} */ row) => row.id === normalized.id);
    if (index >= 0) data.entries[index] = normalized;
    else data.entries.push(normalized);
    if (data.entries.length > USER_PROFILE_LIMITS.maxEntries) {
      const excess = data.entries.length - USER_PROFILE_LIMITS.maxEntries;
      const victims = data.entries
        .map((/** @type {any} */ row, position) => ({ row, position }))
        // The entry being moved/updated must be retained. If the old eviction
        // order picked it, the caller saw success, then deleted the source,
        // leaving neither copy. Evict another entry instead.
        .filter((item) => item.row.id !== normalized.id)
        .sort((/** @type {any} */ left, /** @type {any} */ right) => {
          if (left.row.verified !== right.row.verified) return left.row.verified ? 1 : -1;
          return String(left.row.updated_at).localeCompare(String(right.row.updated_at));
        })
        .slice(0, excess)
        .map((/** @type {any} */ item) => item.position)
        .sort((left, right) => right - left);
      if (victims.length < excess) return null;
      for (const position of victims) data.entries.splice(position, 1);
    }
    if (!data.entries.some((/** @type {any} */ row) => row.id === normalized.id)) return null;
    this.save(data);
    return { ...normalized };
  }

  /**
   * Correct one entry in place (wording, category, confidence, retired state).
   *
   * @param {string} id
   * @param {{text?: string, category?: string, confidence?: number, verified?: boolean, status?: 'active'|'retired', visibility?: string, viewers?: string[]}} patch
   * @returns {any|null}
  */
  update(id, patch = {}) {
    return this._locked(() => this._updateUnlocked(id, patch));
  }

  /**
   * @param {string} id
   * @param {{text?: string, category?: string, confidence?: number, verified?: boolean, status?: 'active'|'retired', visibility?: string, viewers?: string[]}} patch
   * @returns {any|null}
   */
  _updateUnlocked(id, patch = {}) {
    const data = this.load();
    const row = data.entries.find((/** @type {any} */ item) => item.id === id);
    if (!row) return null;
    if (typeof patch.text === 'string' && patch.text.trim() !== '') {
      const text = patch.text.replace(/\s+/g, ' ').trim();
      row.text = text.length > USER_PROFILE_LIMITS.maxText ? `${text.slice(0, USER_PROFILE_LIMITS.maxText)}…` : text;
    }
    if (patch.category !== undefined) row.category = normalizeCategory(patch.category);
    if (patch.confidence !== undefined) row.confidence = clampConfidence(patch.confidence, row.confidence);
    if (patch.verified !== undefined) {
      row.verified = patch.verified === true;
      row.source = row.verified ? 'user' : 'model';
    }
    if (patch.status === 'retired' || patch.status === 'active') row.status = patch.status;
    if (patch.visibility !== undefined || patch.viewers !== undefined) {
      const vis = normalizeVisibility(
        this.scope,
        patch.visibility ?? row.visibility,
        patch.viewers ?? row.viewers,
      );
      row.visibility = vis.visibility;
      row.viewers = vis.viewers;
    }
    row.updated_at = nowIso();
    this.save(data);
    return { ...row };
  }

  /** @param {string} id @returns {boolean} */
  forget(id) {
    return this._locked(() => this._forgetUnlocked(id));
  }

  /** @param {string} id @returns {boolean} */
  _forgetUnlocked(id) {
    const data = this.load();
    const index = data.entries.findIndex((/** @type {any} */ row) => row.id === id);
    if (index < 0) return false;
    data.entries.splice(index, 1);
    this.save(data);
    return true;
  }

  /** Counts for the dashboard; no entry text leaves this method. */
  stats() {
    const data = this.load();
    /** @type {Record<string, number>} */
    const categories = {};
    for (const row of data.entries) {
      if (row.status === 'retired') continue;
      categories[row.category] = Number(categories[row.category] ?? 0) + 1;
    }
    return {
      count: data.entries.filter((/** @type {any} */ row) => row.status !== 'retired').length,
      verified: data.entries.filter((/** @type {any} */ row) => row.status !== 'retired' && row.verified).length,
      categories,
      updated_at: data.updated_at,
      viewers: data.entries.filter((/** @type {any} */ row) => row.status !== 'retired'
        && row.visibility === 'viewers').length,
    };
  }

  /**
   * Render the compact block injected on a new user turn.
   *
   * Verified entries come first, then the most recently updated ones; the
   * budget is characters, because this text is paid for on every turn it is
   * injected into. Returns '' when there is nothing to say.
   *
   * @param {{maxChars?: number, maxEntries?: number}} [options]
   * @returns {string}
   */
  render(options = {}) {
    /** @type {{maxChars?: number, maxEntries?: number}} */
    const settings = options ?? {};
    // An explicit 0 means "render nothing", not "use the default budget": the
    // caller (config userProfileInjectChars) distinguishes off from unset.
    if (settings.maxChars === 0) return '';
    const budget = Number.isInteger(settings.maxChars) && /** @type {number} */ (settings.maxChars) > 0
      ? Math.min(/** @type {number} */ (settings.maxChars), USER_PROFILE_LIMITS.maxInjectedChars)
      : USER_PROFILE_LIMITS.maxInjectedChars;
    const limit = Number.isInteger(settings.maxEntries) && /** @type {number} */ (settings.maxEntries) > 0
      ? /** @type {number} */ (settings.maxEntries)
      : 8;
    const rows = this.list({ limit });
    if (rows.length === 0) return '';
    const lines = [];
    let used = 0;
    for (const row of rows) {
      const label = /** @type {Record<string, string>} */ (USER_CATEGORY_LABELS)[row.category] ?? row.category;
      const line = `- [${label}] ${row.text}`
        + (row.verified ? '' : '（模型推断，未确认）');
      if (used + line.length + 1 > budget) {
        lines.push('…（其余条目在 aim_user show）');
        break;
      }
      lines.push(line);
      used += line.length + 1;
    }
    return lines.join('\n');
  }
}

/**
 * Whether a viewer-scoped profile row is visible to the given reader. Both the
 * conversation key and the real Session id are accepted, matching the existing
 * conversation public/viewers authorization rules.
 * @param {any} row @param {string} readerKey @param {string} readerSessionId
 */
function viewerRowVisibleTo(row, readerKey, readerSessionId) {
  if (row?.visibility !== 'viewers') return false;
  const viewers = Array.isArray(row.viewers) ? row.viewers : [];
  if (viewerMatches(viewers, readerKey)) return true;
  return readerSessionId !== '' && viewerMatches(viewers, readerSessionId);
}

/** @param {any[]} viewers @param {string} candidate */
function viewerMatches(viewers, candidate) {
  return candidate !== '' && viewers.includes(candidate);
}

/** Extra conversation-scoped profiles the current reader may read from. */
/**
 * @param {UserProfile|null} shared
 * @param {UserProfile|null} session
 * @param {{includeRetired?: boolean, limit?: number, extraProfiles?: Array<{profile: UserProfile, key?: string, sessionId?: string, label?: string}>, readerKey?: string, readerSessionId?: string}} [options]
 * @returns {Array<any & {scope: 'shared'|'session'|'viewers'}>}
 */
export function listUserLayer(shared, session, options = {}) {
  const settings = options ?? {};
  const limit = Number.isInteger(settings.limit) && /** @type {number} */ (settings.limit) > 0
    ? /** @type {number} */ (settings.limit)
    : USER_PROFILE_LIMITS.maxEntries;
  const rows = [];
  const ownKey = String(settings.readerKey ?? '');
  const ownSessionId = String(settings.readerSessionId ?? '');
  if (session) {
    for (const row of session.list({ includeRetired: settings.includeRetired, limit })) {
      rows.push({
        ...row,
        scope: row.visibility === 'viewers' ? 'viewers' : 'session',
        storageScope: 'session',
        ownerKey: ownKey,
        ownerSessionId: ownSessionId,
        ownerLabel: '',
        foreign: false,
        readOnly: false,
      });
    }
  }
  // A conversation may share individual profile entries with named
  // conversations. Those rows are readable only by the owner and the listed
  // readers; the recipient gets a read-only view.
  for (const extra of Array.isArray(settings.extraProfiles) ? settings.extraProfiles : []) {
    if (!extra?.profile) continue;
    for (const row of extra.profile.list({ includeRetired: settings.includeRetired, limit })) {
      if (!viewerRowVisibleTo(row, ownKey, ownSessionId)) continue;
      rows.push({
        ...row,
        scope: 'viewers',
        storageScope: 'session',
        ownerKey: String(extra.key ?? ''),
        ownerSessionId: String(extra.sessionId ?? ''),
        ownerLabel: String(extra.label ?? ''),
        foreign: true,
        readOnly: true,
      });
    }
  }
  if (shared) {
    for (const row of shared.list({ includeRetired: settings.includeRetired, limit })) {
      rows.push({
        ...row,
        scope: 'shared',
        storageScope: 'shared',
        ownerKey: '',
        ownerSessionId: '',
        ownerLabel: '',
        foreign: false,
        readOnly: false,
      });
    }
  }
  return rows;
}

/**
 * Management view: every profile entry under this memory root, including
 * private entries of other conversations. Rows owned by other conversations
 * are marked read-only; this view does not grant write access to them.
 * @param {{shared?: UserProfile|null, session?: UserProfile|null, extraProfiles?: Array<{profile: UserProfile, key?: string, sessionId?: string, label?: string}>, readerKey?: string, readerSessionId?: string}} profiles
 * @param {{includeRetired?: boolean, limit?: number}} [options]
 */
export function listAllUserLayer(profiles, options = {}) {
  const settings = options ?? {};
  const limit = Number.isInteger(settings.limit) && /** @type {number} */ (settings.limit) > 0
    ? /** @type {number} */ (settings.limit)
    : USER_PROFILE_LIMITS.maxEntries;
  const rows = [];
  const ownKey = String(profiles?.readerKey ?? '');
  const ownSessionId = String(profiles?.readerSessionId ?? '');
  if (profiles?.session) {
    for (const row of profiles.session.list({ includeRetired: settings.includeRetired, limit })) {
      rows.push({
        ...row,
        scope: row.visibility === 'viewers' ? 'viewers' : 'session',
        storageScope: 'session',
        ownerKey: ownKey,
        ownerSessionId: ownSessionId,
        ownerLabel: '',
        foreign: false,
        readOnly: false,
      });
    }
  }
  for (const extra of Array.isArray(profiles?.extraProfiles) ? profiles.extraProfiles : []) {
    if (!extra?.profile) continue;
    for (const row of extra.profile.list({ includeRetired: settings.includeRetired, limit })) {
      rows.push({
        ...row,
        scope: row.visibility === 'viewers' ? 'viewers' : 'session',
        storageScope: 'session',
        ownerKey: String(extra.key ?? ''),
        ownerSessionId: String(extra.sessionId ?? ''),
        ownerLabel: String(extra.label ?? ''),
        foreign: true,
        readOnly: true,
      });
    }
  }
  if (profiles?.shared) {
    for (const row of profiles.shared.list({ includeRetired: settings.includeRetired, limit })) {
      rows.push({
        ...row,
        scope: 'shared',
        storageScope: 'shared',
        ownerKey: '',
        ownerSessionId: '',
        ownerLabel: '',
        foreign: false,
        readOnly: false,
      });
    }
  }
  return rows;
}

/**
 * Render the shared + session profile as one compact block. The budget is
 * shared across both halves, so a full shared profile cannot crowd out a
 * conversation-specific preference entirely.
 *
 * @param {UserProfile|null} shared
 * @param {UserProfile|null} session
 * @param {{maxChars?: number, maxEntries?: number, extraProfiles?: Array<{profile: UserProfile, key?: string, sessionId?: string, label?: string}>, readerKey?: string, readerSessionId?: string}} [options]
 * @returns {string}
 */
export function renderUserLayer(shared, session, options = {}) {
  const settings = options ?? {};
  if (settings.maxChars === 0) return '';
  const budget = Number.isInteger(settings.maxChars) && /** @type {number} */ (settings.maxChars) > 0
    ? Math.min(/** @type {number} */ (settings.maxChars), USER_PROFILE_LIMITS.maxInjectedChars)
    : USER_PROFILE_LIMITS.maxInjectedChars;
  const limit = Number.isInteger(settings.maxEntries) && /** @type {number} */ (settings.maxEntries) > 0
    ? /** @type {number} */ (settings.maxEntries)
    : 8;
  const rows = listUserLayer(shared, session, { ...settings, limit });
  if (rows.length === 0) return '';
  const lines = [];
  let used = 0;
  for (const row of rows) {
    const label = /** @type {Record<string, string>} */ (USER_CATEGORY_LABELS)[row.category] ?? row.category;
    const scope = row.scope === 'session' ? '本对话' : row.scope === 'viewers' ? '指定共享' : '共享';
    const line = `- [${scope}/${label}] ${row.text}`
      + (row.verified ? '' : '（模型推断，未确认）');
    if (used + line.length + 1 > budget) {
      lines.push('…（其余条目在 aim_user show）');
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

/**
 * Combined counts for the overview and panel cards.
 *
 * @param {UserProfile|null} shared
 * @param {UserProfile|null} session
 * @param {{includeRetired?: boolean, limit?: number, all?: boolean, extraProfiles?: Array<{profile: UserProfile, key?: string, sessionId?: string, label?: string}>, readerKey?: string, readerSessionId?: string}} [options]
 */
export function userLayerStats(shared, session, options = {}) {
  const left = shared?.stats() ?? { count: 0, verified: 0, categories: {}, updated_at: '' };
  const right = session?.stats() ?? { count: 0, verified: 0, categories: {}, updated_at: '' };
  const rows = options?.all === true
    ? listAllUserLayer({
      shared,
      session,
      extraProfiles: options.extraProfiles,
      readerKey: options.readerKey,
      readerSessionId: options.readerSessionId,
    }, options)
    : listUserLayer(shared, session, options);
  /** @type {Record<string, number>} */
  const categories = {};
  for (const row of rows) {
    categories[row.category] = Number(categories[row.category] ?? 0) + 1;
  }
  const privateRows = rows.filter((row) => row.scope === 'session' && row.foreign !== true);
  const viewerRows = rows.filter((row) => row.scope === 'viewers');
  /** @type {Record<string, number>} */
  const privateCategories = {};
  for (const row of privateRows) {
    privateCategories[row.category] = Number(privateCategories[row.category] ?? 0) + 1;
  }
  const latestUpdated = rows
    .map((row) => String(row.updated_at ?? ''))
    .filter((value) => value !== '')
    .sort()
    .pop() || String(right.updated_at || left.updated_at || '');
  return {
    count: rows.length,
    verified: rows.filter((row) => row.verified === true).length,
    categories,
    updated_at: latestUpdated,
    shared: left,
    session: {
      count: privateRows.length,
      verified: privateRows.filter((row) => row.verified === true).length,
      categories: privateCategories,
      updated_at: right.updated_at,
    },
    viewers: viewerRows.length,
    foreign: rows.filter((row) => row.foreign === true).length,
    other: rows.filter((row) => row.foreign === true && row.scope === 'session').length,
  };
}

/**
 * Resolve the profile halves effective for one reader: the root shared profile,
 * the reader's own session profile, and every other session profile that has
 * explicitly granted viewer-scoped entries to this reader.
 * @param {any} scopes
 * @param {string} root
 * @param {string} readerSessionId - a Session id or conversation key; may be empty
 */
export function resolveUserProfiles(scopes, root, readerSessionId) {
  const shared = new UserProfile(root, { scope: 'shared' });
  const raw = String(readerSessionId ?? '').trim();
  let ownKey = '';
  let actualSessionId = raw;
  if (raw !== '') {
    if (isSessionKey(raw)) {
      ownKey = raw;
      actualSessionId = String(scopes?.readMeta?.(raw)?.session_id ?? raw);
    } else {
      const resolved = scopes?.resolve?.(raw);
      ownKey = String(resolved?.key ?? sessionKey(raw) ?? '');
      actualSessionId = raw;
    }
  }
  const session = ownKey !== '' && scopes?.sessionStore
    ? new UserProfile(scopes.sessionStore(ownKey).root, { scope: 'session' })
    : null;
  /** @type {Array<{profile: UserProfile, key: string, sessionId: string, label: string}>} */
  const extraProfiles = [];
  if (typeof scopes?.listSessions === 'function') {
    for (const row of scopes.listSessions()) {
      if (!row?.key || row.key === ownKey) continue;
      const profile = new UserProfile(scopes.sessionStore(row.key).root, { scope: 'session' });
      if (!fs.existsSync(profile.file)) continue;
      extraProfiles.push({
        profile,
        key: String(row.key),
        sessionId: String(row.sessionId ?? ''),
        label: String(row.name || row.label || row.title || ''),
      });
    }
  }
  return {
    shared,
    session,
    extraProfiles,
    readerKey: ownKey,
    readerSessionId: actualSessionId,
  };
}

/**
 * Move/update one entry's audience. Existing shared entries stay shared by
 * default; existing session entries stay private until explicitly changed.
 * @param {any} profiles - result of resolveUserProfiles()
 * @param {string} docId
 * @param {'session'|'shared'|'viewers'} visibility
 * @param {string[]} [viewers]
 * @returns {{ok: true, entry: any, scope: string} | {ok: false, error: string}}
 */
export function setUserEntryVisibility(profiles, docId, visibility, viewers = []) {
  const shared = /** @type {UserProfile|null} */ (profiles?.shared ?? null);
  const session = /** @type {UserProfile|null} */ (profiles?.session ?? null);
  const readerKey = String(profiles?.readerKey ?? '');
  const readerSessionId = String(profiles?.readerSessionId ?? '');
  // A visibility change spans two files (the source and target profiles).
  // Hold both locks for the whole move and use the unlocked helpers so an
  // update in another process cannot slip between the target write and the
  // source delete. Locks are ordered by path to avoid a two-writer deadlock.
  return withProfileLocks([shared, session], () => {
    const sourceShared = shared?.get(docId) ?? null;
    const sourceSession = session?.get(docId) ?? null;
    if (!sourceShared && !sourceSession) return { ok: false, error: `用户层没有条目 ${docId}` };
    const wanted = visibility === 'shared' ? 'shared' : visibility === 'viewers' ? 'viewers' : 'session';
    if (wanted === 'shared') {
      if (!shared) return { ok: false, error: '共享用户层不可用' };
      if (sourceShared) {
        const updated = shared._updateUnlocked(docId, { visibility: 'shared', viewers: [] });
        if (!updated) return { ok: false, error: `用户层没有条目 ${docId}` };
        // A previous move can have been interrupted after the shared copy was
        // written but before the session copy was removed. Retrying "shared"
        // must finish that cleanup instead of leaving two ranges for one id.
        if (sourceSession) session?._forgetUnlocked(docId);
        return { ok: true, entry: updated, scope: 'shared' };
      }
      const moved = shared._upsertEntryUnlocked({ ...sourceSession, visibility: 'shared', viewers: [] });
      if (!moved) return { ok: false, error: '移动到共享用户层失败' };
      session?._forgetUnlocked(docId);
      return { ok: true, entry: moved, scope: 'shared' };
    }
    if (!session) return { ok: false, error: '当前对话不可用，不能设置为仅本对话或指定共享' };
    if (wanted === 'viewers') {
      const cleaned = normalizeUserViewers(viewers)
        .filter((id) => id !== readerKey && id !== readerSessionId);
      if (cleaned.length === 0) return { ok: false, error: '对特定对话共享至少需要一个其他对话' };
      const row = sourceSession ?? sourceShared;
      const moved = session._upsertEntryUnlocked({ ...row, visibility: 'viewers', viewers: cleaned });
      if (!moved) return { ok: false, error: '保存指定对话共享范围失败' };
      if (sourceShared) shared?._forgetUnlocked(docId);
      return { ok: true, entry: moved, scope: 'viewers' };
    }
    const row = sourceSession ?? sourceShared;
    const moved = session._upsertEntryUnlocked({ ...row, visibility: 'session', viewers: [] });
    if (!moved) return { ok: false, error: '移动到本对话用户层失败' };
    if (sourceShared) shared?._forgetUnlocked(docId);
    return { ok: true, entry: moved, scope: 'session' };
  });
}

/**
 * Acquire several profile locks in a stable order, refreshing each instance
 * after its lock is held. Public profile methods lock one file; the visibility
 * move is the only two-file operation.
 * @template T
 * @param {Array<UserProfile|null|undefined>} profiles
 * @param {() => T} fn
 * @returns {T}
 */
function withProfileLocks(profiles, fn) {
  /** @type {UserProfile[]} */
  const unique = [];
  const seen = new Set();
  for (const profile of profiles) {
    if (!(profile instanceof UserProfile)) continue;
    const key = path.resolve(profile.file);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(profile);
  }
  unique.sort((left, right) => left.file.localeCompare(right.file));
  /** @param {number} index @returns {T} */
  const acquire = (index) => {
    if (index >= unique.length) return fn();
    const profile = unique[index];
    return withFileLockSync(profile.file, () => {
      profile._data = null;
      profile._fileSignature = null;
      return acquire(index + 1);
    }, PROFILE_LOCK);
  };
  return acquire(0);
}

/**
 * Convenience for callers that only have a memory root string.
 * @param {string} root
 */
export function userProfileOf(root) {
  return new UserProfile(root).load();
}
