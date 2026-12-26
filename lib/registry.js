// @ts-check
/**
 * Global registry of memory roots.
 *
 * Memory stays per workspace by default, but the UI needs a place to discover
 * every project's store. Each write path records its absolute root here, under
 * `$DSH_HOME/ai-for-memory/roots.json`; the UI only ever reads roots present
 * in this file (plus the configured fixed root), so the HTTP API never becomes
 * a generic file reader.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { dshHome } from './fs-primitives.js';
import { withFileLockSync } from './file-locks.js';
import { writeJson } from './file-io.js';

/** Default registry directory: `$DSH_HOME/ai-for-memory`. */
export function defaultRegistryDir(env = process.env) {
  return path.join(dshHome(env), 'ai-for-memory');
}

/**
 * Upper bound on remembered roots. The old 100-row cap silently evicted older
 * projects from the panel as soon as someone worked in a few more workspaces;
 * 500 still keeps the registry tiny while making that loss unrealistic.
 */
const MAX_REGISTRY_ROOTS = 500;

/** @param {string} dir */
function registryFile(dir) {
  return path.join(dir, 'roots.json');
}

/**
 * Windows paths compare case-insensitively; others exactly.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

/** @param {string} target */
function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** True when a path sits inside the OS temp directory (where test roots live).
 * @param {string} target */
function underTemp(target) {
  try {
    const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(target));
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  } catch {
    return false;
  }
}

/**
 * Test/CI roots are created by `test/*.test.mjs` via mkdtemp (`agm-test-*`,
 * `aim-user-profile-*`). When a test suite forgets to point DSH_HOME at a temp
 * directory they leak into the real registry and the root picker fills with
 * disposable temp paths (the root cap can even evict a real project). They
 * are safe to prune: those prefixes are only used by the test suite.
 *
 * @param {any} row
 * @returns {boolean}
 */
function isTestRootRow(row) {
  const root = typeof row?.root === 'string' ? row.root : '';
  const workspace = typeof row?.workspace === 'string' ? row.workspace : '';
  // Only test roots under the OS temp directory are disposable. A real project
  // whose directory happens to be named `agm-test-*` or `aim-user-profile-*`
  // (for example a project about the test suite itself) must never be deleted
  // from the registry at startup.
  if (root === '' || !underTemp(root)) return false;
  const pattern = /(^|[\\/])(agm-test-|aim-user-profile-)[^\\/]*/i;
  return pattern.test(root) || pattern.test(workspace);
}

/** Prefer an existing, non-temp root; keep old behaviour when nothing exists.
 * @param {any[]} roots */
function chooseDefaultRoot(roots) {
  if (roots.length === 0) return null;
  const existing = roots.filter(isDirectory);
  const preferred = existing.filter((root) => !underTemp(root) && !isTestRootRow({ root }));
  // A real root can still live under the OS temp directory (tests and some
  // portable installs); prefer it over a leaked test root even when no non-temp
  // root exists.
  const nonTest = existing.filter((root) => !isTestRootRow({ root }));
  return preferred[0] ?? nonTest[0] ?? existing[0] ?? roots[0] ?? null;
}

/**
 * Read the registry; corrupt or missing files degrade to an empty list.
 * @param {string} [dir]
 * @returns {any[]}
 */
export function readRoots(dir = defaultRegistryDir()) {
  try {
    const data = JSON.parse(fs.readFileSync(registryFile(dir), 'utf8'));
    if (!data || !Array.isArray(data.roots)) return [];
    const rows = /** @type {any[]} */ (data.roots);
    return rows.filter((row) => row && typeof row.root === 'string');
  } catch {
    return [];
  }
}

const seen = new Set();

/**
 * Record one root (idempotent per process).
 *
 * @param {string} root - absolute memory root.
 * @param {string|null} workspace - session workspace that wrote it.
 * @param {string} [dir] - registry directory.
 */
export function rememberRoot(root, workspace, dir = defaultRegistryDir()) {
  const absolute = path.resolve(root);
  const key = `${path.resolve(dir)}\n${process.platform === 'win32' ? absolute.toLowerCase() : absolute}`;
  // Re-write when the registry file disappeared externally **or** this root was
  // pruned/capped out of it; file existence alone made the loss permanent until
  // the process restarted.
  if (seen.has(key)
    && fs.existsSync(registryFile(dir))
    && readRoots(dir).some((row) => samePath(row.root, absolute))) {
    return absolute;
  }
  seen.add(key);

  const entry = {
    root: absolute,
    workspace: workspace ? path.resolve(workspace) : null,
    label: workspace ? (path.basename(workspace) || workspace) : (path.basename(absolute) || absolute),
    updatedAt: new Date().toISOString(),
  };

  try {
    // Several sessions (and the panel) register roots concurrently; read inside
    // the lock so a slower writer does not drop the other's entry.
    withFileLockSync(registryFile(dir), () => {
      const current = readRoots(dir);
      const index = current.findIndex((row) => samePath(row.root, absolute));
      if (index >= 0) current[index] = { ...current[index], ...entry };
      else current.unshift(entry);
      current.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      if (current.length > MAX_REGISTRY_ROOTS) {
        console.warn(`[ai-for-memory] 根登记表超过 ${MAX_REGISTRY_ROOTS} 条，最旧的工作区已从面板列表移出；重新在该工作区写入记忆会重新登记。`);
      }
      writeJson(registryFile(dir), { version: 1, roots: current.slice(0, MAX_REGISTRY_ROOTS) });
    });
  } catch {
    // A read-only home must not break memory writes.
  }
  return absolute;
}

/**
 * Resolve a requested root against the registry (plus configured fixed roots).
 * Returns null when the request names an unknown path.
 *
 * @param {any} candidate
 * @param {string} [dir]
 * @param {any[]} [extras]
 */
export function resolveRegisteredRoot(candidate, dir = defaultRegistryDir(), extras = []) {
  const roots = readRoots(dir).map((row) => row.root);
  const fixed = [];
  for (const extra of extras) {
    if (typeof extra === 'string' && extra.trim() !== '') fixed.push(path.resolve(extra));
  }
  const all = [...new Set([...fixed, ...roots])];
  if (all.length === 0) return null;
  if (typeof candidate !== 'string' || candidate.trim() === '') {
    // A configured fixed root is the deployment's primary memory directory;
    // without one, skip test/temp roots so the panel cannot open on an empty
    // `agm-test-*` directory while a real project root exists.
    return fixed.length > 0 ? fixed[0] : chooseDefaultRoot(all);
  }
  return all.find((root) => samePath(root, candidate)) ?? null;
}

/**
 * Drop test-suite roots (`agm-test-*`) that leaked into the global registry.
 * Called at plugin API install (startup), never from a tool write path.
 *
 * @param {string} [dir]
 * @returns {number} number of removed rows
 */
export function pruneTestRoots(dir = defaultRegistryDir()) {
  try {
    // Read inside the lock. Reading first and writing `kept` later overwrites
    // any root that another process registered while this one waited for the
    // lock.
    return withFileLockSync(registryFile(dir), () => {
      const current = readRoots(dir);
      const kept = current.filter((row) => !isTestRootRow(row));
      if (kept.length === current.length) return 0;
      writeJson(registryFile(dir), { version: 1, roots: kept.slice(0, MAX_REGISTRY_ROOTS) });
      return current.length - kept.length;
    });
  } catch {
    return 0;
  }
}

/** Display rows for the root picker, deduplicated and fixed-root first.
 * @param {string} [dir]
 * @param {string} [fixedRoot] */
export function listRootRows(dir = defaultRegistryDir(), fixedRoot = '') {
  const rows = readRoots(dir).map((row) => ({
    root: row.root,
    label: row.label || path.basename(row.root) || row.root,
    workspace: row.workspace ?? null,
    updatedAt: row.updatedAt ?? '',
    fixed: false,
  }));
  if (typeof fixedRoot === 'string' && fixedRoot.trim() !== '') {
    const absolute = path.resolve(fixedRoot);
    const existing = rows.find((row) => samePath(row.root, absolute));
    if (existing) {
      existing.fixed = true;
      // A fixed root is shared by every project; the last writer's workspace
      // name would be misleading, so label it by its role.
      existing.label = '固定记忆目录';
    } else {
      rows.unshift({
        root: absolute,
        label: '固定记忆目录',
        workspace: null,
        updatedAt: '',
        fixed: true,
      });
    }
  }
  return rows;
}
