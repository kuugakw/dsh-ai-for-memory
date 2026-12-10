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
import { readJson, writeJson, redactDeep } from './util.js';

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

/**
 * One profile document for one memory root.
 */
export class UserProfile {
  /** @param {string} root */
  constructor(root) {
    this.root = root;
    this.dir = path.join(root, 'user');
    this.file = path.join(this.dir, 'profile.json');
    /** @type {any} */
    this._data = null;
  }

  /** Create the file on first write; reads never create it. */
  init() {
    if (!fs.existsSync(this.file)) {
      fs.mkdirSync(this.dir, { recursive: true });
      writeJson(this.file, { version: 1, entries: [], updated_at: nowIso() });
    }
    this._data = null;
    return this;
  }

  /** @returns {{version: number, entries: any[], updated_at: string}} */
  load() {
    if (this._data) return this._data;
    const raw = readJson(this.file);
    const entries = Array.isArray(raw?.entries)
      ? raw.entries.filter((/** @type {any} */ row) => row
        && typeof row === 'object'
        && typeof row.id === 'string'
        && typeof row.text === 'string'
        && row.text.trim() !== '')
        .map((/** @type {any} */ row) => ({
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
        }))
      : [];
    this._data = {
      version: 1,
      entries,
      updated_at: typeof raw?.updated_at === 'string' ? raw.updated_at : '',
    };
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
    return next;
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
   * @param {Array<{text?: string, category?: string, confidence?: number, verified?: boolean, tags?: string[], evidence?: string}>} entries
   * @param {{source?: 'user'|'model'}} [options]
   * @returns {{added: any[], merged: any[], rejected: number}}
   */
  remember(entries, options = {}) {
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
        existing.updated_at = now;
        merged.push({ ...existing });
        continue;
      }
      /** @type {any} */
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
    return { added, merged, rejected };
  }

  /**
   * Correct one entry in place (wording, category, confidence, retired state).
   *
   * @param {string} id
   * @param {{text?: string, category?: string, confidence?: number, verified?: boolean, status?: 'active'|'retired'}} patch
   * @returns {any|null}
   */
  update(id, patch = {}) {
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
    row.updated_at = nowIso();
    this.save(data);
    return { ...row };
  }

  /** @param {string} id @returns {boolean} */
  forget(id) {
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
 * Merge the shared and per-conversation halves of the seventh layer. Session
 * entries come first: the most specific preference should survive a tight
 * injection budget, and a conversation can refine a global default.
 *
 * @param {UserProfile|null} shared
 * @param {UserProfile|null} session
 * @param {{includeRetired?: boolean, limit?: number}} [options]
 * @returns {Array<any & {scope: 'shared'|'session'}>}
 */
export function listUserLayer(shared, session, options = {}) {
  const settings = options ?? {};
  const limit = Number.isInteger(settings.limit) && /** @type {number} */ (settings.limit) > 0
    ? /** @type {number} */ (settings.limit)
    : USER_PROFILE_LIMITS.maxEntries;
  const rows = [];
  /** @type {Array<[UserProfile|null, 'shared'|'session']>} */
  const layers = [[session, 'session'], [shared, 'shared']];
  for (const [profile, scope] of layers) {
    if (!profile) continue;
    for (const row of profile.list({ includeRetired: settings.includeRetired, limit })) {
      rows.push({ ...row, scope });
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
 * @param {{maxChars?: number, maxEntries?: number}} [options]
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
  const rows = listUserLayer(shared, session, { limit });
  if (rows.length === 0) return '';
  const lines = [];
  let used = 0;
  for (const row of rows) {
    const label = /** @type {Record<string, string>} */ (USER_CATEGORY_LABELS)[row.category] ?? row.category;
    const scope = row.scope === 'session' ? '本对话' : '共享';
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
 */
export function userLayerStats(shared, session) {
  const left = shared?.stats() ?? { count: 0, verified: 0, categories: {}, updated_at: '' };
  const right = session?.stats() ?? { count: 0, verified: 0, categories: {}, updated_at: '' };
  /** @type {Record<string, number>} */
  const categories = { ...left.categories };
  for (const [key, value] of Object.entries(right.categories)) {
    categories[key] = Number(categories[key] ?? 0) + Number(value);
  }
  return {
    count: Number(left.count ?? 0) + Number(right.count ?? 0),
    verified: Number(left.verified ?? 0) + Number(right.verified ?? 0),
    categories,
    updated_at: String(right.updated_at || left.updated_at || ''),
    shared: left,
    session: right,
  };
}

/**
 * Convenience for callers that only have a memory root string.
 * @param {string} root
 */
export function userProfileOf(root) {
  return new UserProfile(root).load();
}
