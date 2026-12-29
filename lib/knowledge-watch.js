// @ts-check
/**
 * Optional file bindings for knowledge entries.
 *
 * A bound fact records mtime/size of the files it describes at confirmation
 * time. Later reads compare the filesystem against that snapshot; a changed or
 * missing file marks the fact "needs review" without deleting or automatically
 * rewriting it. This is a freshness signal, not proof that the fact is wrong.
 */
import fs from 'node:fs';
import path from 'node:path';

export const MAX_WATCH_PATHS = 8;

/** @param {any} value */
function rawPaths(value) {
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string');
  if (typeof value === 'string') return [value];
  return null;
}

/**
 * Resolve bindings once, at write time. Storing absolute paths keeps later
 * checks independent of the search/panel process cwd and of another workspace.
 *
 * @param {any} value
 * @param {string} [workspace]
 * @returns {string[] | null} null when the field was not supplied; [] clears it
 */
export function normalizeWatchPaths(value, workspace = '') {
  const raw = rawPaths(value);
  if (raw === null) return null;
  const base = String(workspace ?? '').trim() || process.cwd();
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const text = String(item ?? '').trim();
    if (text === '' || text.includes('\u0000')) continue;
    let resolved;
    try {
      resolved = path.resolve(base, text);
    } catch {
      continue;
    }
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
    if (out.length >= MAX_WATCH_PATHS) break;
  }
  return out;
}

/** @param {string} file */
function fingerprint(file) {
  try {
    const stat = fs.statSync(file);
    return {
      path: file,
      exists: true,
      file: stat.isFile(),
      mtimeMs: stat.mtimeMs,
      size: stat.size,
    };
  } catch {
    return { path: file, exists: false, file: false, mtimeMs: 0, size: 0 };
  }
}

/** @param {string[]} paths */
export function fingerprintWatchPaths(paths) {
  return paths.map((file) => fingerprint(file));
}

/**
 * Build normalized fields for a write call. Undefined input means "leave any
 * existing binding alone"; an explicit empty array clears it.
 *
 * @param {any} value
 * @param {string} [workspace]
 * @returns {{watch_paths: string[], watch_state: any[], watch_checked_at: string} | null}
 */
export function buildWatchFields(value, workspace = '') {
  const paths = normalizeWatchPaths(value, workspace);
  if (paths === null) return null;
  return {
    watch_paths: paths,
    watch_state: fingerprintWatchPaths(paths),
    watch_checked_at: new Date().toISOString(),
  };
}

/**
 * Re-fingerprint an existing document's paths.
 *
 * @param {any} doc
 * @returns {{watch_paths: string[], watch_state: any[], watch_checked_at: string}}
 */
export function refreshWatchMetadata(doc) {
  const paths = Array.isArray(doc?.watch_paths)
    ? doc.watch_paths.filter((/** @type {any} */ item) => typeof item === 'string')
    : [];
  return {
    watch_paths: paths,
    watch_state: fingerprintWatchPaths(paths),
    watch_checked_at: new Date().toISOString(),
  };
}

/**
 * Compare a document's stored fingerprint with the current filesystem.
 *
 * @param {any} doc
 * @returns {{stale: boolean, changed: string[], missing: string[], watched: number, checked_at: string}}
 */
export function evaluateWatchState(doc) {
  const paths = Array.isArray(doc?.watch_paths)
    ? doc.watch_paths.filter((/** @type {any} */ item) => typeof item === 'string')
    : [];
  if (paths.length === 0) {
    return { stale: false, changed: [], missing: [], watched: 0, checked_at: '' };
  }
  const previous = new Map(
    (Array.isArray(doc.watch_state) ? doc.watch_state : [])
      .filter((/** @type {any} */ row) => row && typeof row.path === 'string')
      .map((/** @type {any} */ row) => [row.path, row]),
  );
  const changed = [];
  const missing = [];
  for (const file of paths) {
    const current = fingerprint(file);
    const before = previous.get(file);
    if (!current.exists) {
      missing.push(file);
      continue;
    }
    // A document imported without a baseline has no honest "changed" answer;
    // leave it unmarked until it is revalidated and gets a real fingerprint.
    if (!before || before.exists !== true) {
      if (before && before.exists === false) changed.push(file);
      continue;
    }
    if (Math.abs(Number(current.mtimeMs) - Number(before.mtimeMs)) > 0.5
      || Number(current.size) !== Number(before.size)) {
      changed.push(file);
    }
  }
  return {
    stale: changed.length > 0 || missing.length > 0,
    changed,
    missing,
    watched: paths.length,
    checked_at: typeof doc.watch_checked_at === 'string' ? doc.watch_checked_at : '',
  };
}

/**
 * Fields to attach to a search/UI row. Kept absent for unbound documents so
 * older result shapes and serialized snapshots are unchanged.
 *
 * @param {any} doc
 */
export function watchFreshnessFields(doc) {
  const freshness = evaluateWatchState(doc);
  if (freshness.watched === 0) return {};
  return {
    watch_stale: freshness.stale,
    watch_changed: freshness.changed,
    watch_missing: freshness.missing,
    watch_checked_at: freshness.checked_at,
  };
}
