/**
 * Atomic JSON/JSONL persistence and file-inspection helpers. All writes keep
 * the store's private modes and durability contract; cross-process append
 * locking lives in file-locks.js.
 */

import fs from 'node:fs';
import path from 'node:path';
import { errorCode } from './errors.js';
import { ensureDir, renameWithRetry } from './fs-primitives.js';
import { withFileLockSync } from './file-locks.js';

/**
 * Read a JSONL file, skipping blank and malformed lines (crash safety).
 * @param {string} file
 * @returns {any[]}
 */
export function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const text = line.trim();
    if (!text) continue;
    try {
      const value = JSON.parse(text);
      if (value && typeof value === 'object' && !Array.isArray(value)) out.push(value);
    } catch {
      // A crash can leave a torn last line; it must not hide earlier records.
    }
  }
  return out;
}

/**
 * Count every non-empty physical line, including a torn last line.
 *
 * Entry indexes must never be reused: after a crash the torn line still owns
 * its index, so the next record gets a fresh dedup id instead of colliding
 * with the one that was being written.
 *
 * @param {string} file
 * @returns {number}
 */
export function countPhysicalLines(file) {
  if (!fs.existsSync(file)) return 0;
  let count = 0;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (line.trim()) count += 1;
  }
  return count;
}

/**
 * Flush one file to disk. Best effort: some filesystems/platforms refuse.
 * @param {string} file
 * @returns {void}
 */
function fsyncFile(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r+');
    fs.fsyncSync(fd);
  } catch {
    // Durability is best effort (e.g. a filesystem without fsync support).
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * Flush a directory entry so a rename survives a crash. Windows cannot fsync a
 * directory, but NTFS journals metadata; the file data was already flushed
 * before the rename, which is the part a power loss could otherwise lose.
 *
 * @param {string} dir
 * @returns {void}
 */
function fsyncDir(dir) {
  if (process.platform === 'win32') return;
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch {
    // Not supported everywhere; best effort.
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** Reject a pre-existing symlink, hard link, or linked parent directory. @param {string} file @param {string} [baseDir] */
function assertPlainAppendTarget(file, baseDir = '') {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
    // The file may not exist yet, but its parent must still stay inside the
    // store. A directory junction in the middle of the path would otherwise
    // redirect the append outside without ever being the final path component.
    if (baseDir !== '') assertAppendParentInside(file, baseDir);
    return;
  }
  if (stat.isSymbolicLink()) throw new Error(`拒绝写入符号链接：${file}`);
  if (Number(stat.nlink) > 1) throw new Error(`拒绝写入硬链接：${file}`);
  if (baseDir !== '') assertAppendParentInside(file, baseDir);
}

/**
 * Resolve the parent directory and verify it is still under the store root.
 * `lstat` on the file only catches a linked final component; a junction in an
 * ancestor (e.g. `<root>/knowledge` -> outside) is invisible there.
 *
 * @param {string} file
 * @param {string} baseDir
 */
function assertAppendParentInside(file, baseDir) {
  let realBase;
  let realParent;
  try {
    realBase = fs.realpathSync(baseDir);
    realParent = fs.realpathSync(path.dirname(file));
  } catch {
    return;
  }
  const relative = path.relative(realBase, realParent);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`拒绝写入符号链接目录：${path.dirname(file)}`);
  }
}

/**
 * Per-file write generations.
 *
 * mtime can be whole-second granular on network/synced mounts, and two writes
 * inside one tick can leave `mtime + size` identical (an equal-length JSON
 * edit). Every write through this module bumps the file's generation, so an
 * in-process cache can tell "rewritten in the same tick" from "unchanged"
 * without reading the file again. External edits are covered by the content
 * digest small files carry (see store-core).
 */
const writeGenerations = new Map();

/** @param {string} file */
function bumpWriteGeneration(file) {
  const key = path.resolve(file);
  writeGenerations.set(key, (writeGenerations.get(key) ?? 0) + 1);
  if (writeGenerations.size > 4000) {
    const oldest = writeGenerations.keys().next().value;
    if (typeof oldest === 'string') writeGenerations.delete(oldest);
  }
}

/**
 * The current write generation of one file in this process.
 *
 * @param {string} file
 * @returns {number}
 */
export function fileWriteGeneration(file) {
  return writeGenerations.get(path.resolve(file)) ?? 0;
}

/**
 * Append one JSON line.
 *
 * The file's write generation moves with every append, so caches cannot keep
 * an older line set that happens to have the same length within one coarse
 * mtime tick. `durable: false` skips the fsync for high-frequency bookkeeping
 * (usage counters, staging events) where losing the last line after a power cut
 * is acceptable; user data (knowledge, archives, snapshots, contexts) keeps it.
 *
 * @param {string} file
 * @param {any} value
 * @param {any} [options]
 * @returns {any}
 */
export function appendJsonLine(file, value, options = /** @type {any} */ ({})) {
  const append = () => {
    ensureDir(path.dirname(file));
    assertPlainAppendTarget(file, typeof options?.baseDir === 'string' ? options.baseDir : '');
    let prefix = '';
    if (fs.existsSync(file)) {
      const { size } = fs.statSync(file);
      if (size > 0) {
        const fd = fs.openSync(file, 'r');
        try {
          const last = Buffer.alloc(1);
          fs.readSync(fd, last, 0, 1, size - 1);
          if (last[0] !== 0x0a) prefix = '\n';
        } finally {
          fs.closeSync(fd);
        }
      }
    }
    const line = `${prefix}${JSON.stringify(value)}\n`;
    if (options?.durable === false) {
      fs.appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 });
      return;
    }
    const fd = fs.openSync(file, 'a', 0o600);
    try {
      fs.writeSync(fd, line, null, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  };
  // User data (archives, conflict reports) is appended under a lock: two
  // writers can otherwise interleave inside one line. High-frequency
  // bookkeeping (staging) stays lock-free on purpose: a crash there is
  // already tolerated by the torn-line reader, and a lock per event would
  // serialize every tool call.
  if (options?.durable === false) {
    const result = append();
    bumpWriteGeneration(file);
    return result;
  }
  const result = withFileLockSync(file, append, { timeoutMs: 8000, staleMs: 5000 });
  bumpWriteGeneration(file);
  return result;
}

/**
 * Write JSON through a temp file + rename so a crash cannot leave half a file.
 *
 * `durable` (default true) fsyncs the temp file before the rename and the
 * directory after it, so a power cut cannot lose the last write: without the
 * first fsync the rename can publish an empty/partial file; without the second
 * the rename itself may not be on disk. `durable: false` keeps the old cheap
 * path for derived files (usage counters, compaction status).
 *
 * @param {string} file
 * @param {any} value
 * @param {any} [options]
 * @returns {void}
 */
export function writeJson(file, value, options = /** @type {any} */ ({})) {
  const durable = options?.durable !== false;
  // 0600: the store holds conversation archives and knowledge, which can carry
  // secrets pasted into a chat. The temp file gets the final mode so the rename
  // publishes a private file, not a 0644 one for a moment.
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, durable });
  bumpWriteGeneration(file);
}

/**
 * Write one file through a sibling temporary file and rename it into place.
 *
 * The temporary file carries the final mode (0600 by default: archives and
 * knowledge can contain pasted secrets) and is removed if the rename fails.
 * The target is either the old file or the complete new one, never a prefix.
 *
 * @param {string} file
 * @param {Buffer|string} content
 * @param {{mode?: number, durable?: boolean}} [options]
 * @returns {void}
 */
export function writeFileAtomic(file, content, options = /** @type {any} */ ({})) {
  const mode = Number.isInteger(options.mode) ? Number(options.mode) : 0o600;
  const durable = options.durable !== false;
  ensureDir(path.dirname(file));
  const temp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(temp, content, { mode });
    if (durable) fsyncFile(temp);
    renameWithRetry(temp, file);
    if (durable) fsyncDir(path.dirname(file));
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // A leftover temp file next to the target is harmless; the final file was
      // never replaced.
    }
    throw error;
  }
}

/**
 * Atomically replace a JSONL file with a set of records.
 *
 * Used by archive reclassification: removal cannot be append-only, but readers
 * must never observe a half-written category file. The caller holds the
 * archive `.write.lock`; this function only guarantees the file replacement is
 * atomic (and durable unless explicitly disabled).
 *
 * @param {string} file
 * @param {any[]} values
 * @param {any} [options]
 * @returns {void}
 */
export function writeJsonl(file, values, options = /** @type {any} */ ({})) {
  const durable = options?.durable !== false;
  ensureDir(path.dirname(file));
  assertPlainAppendTarget(file, typeof options?.baseDir === 'string' ? options.baseDir : '');
  const content = values.map((value) => JSON.stringify(value)).join('\n');
  writeFileAtomic(file, content === '' ? '' : `${content}\n`, { mode: 0o600, durable });
  bumpWriteGeneration(file);
}

/**
 * One-time chmod sweep for a store written before files were created 0600.
 *
 * The marker makes this run once per root: walking a large store on every
 * `init()` would turn every tool call into an O(files) syscall storm.
 *
 * @param {string} root
 * @param {string} [markerName]
 * @returns {boolean} whether the sweep ran
 */
export function hardenTreePermissions(root, markerName = '.permissions-0600') {
  const marker = path.join(root, markerName);
  try {
    if (fs.existsSync(marker)) return false;
  } catch {
    return false;
  }
  const walk = /** @type {(current: string) => void} */ ((current) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      try {
        if (entry.isDirectory()) {
          fs.chmodSync(full, 0o700);
          walk(full);
        } else if (entry.isFile()) {
          fs.chmodSync(full, 0o600);
        }
      } catch {
        // Windows and network filesystems may not support chmod; best effort.
      }
    }
  });
  walk(root);
  try {
    fs.writeFileSync(marker, '', { mode: 0o600 });
  } catch {
    // A read-only root just means the sweep repeats next time.
  }
  return true;
}

/**
 * Read JSON, returning null on any failure.
 * @param {string} file
 * @returns {any}
 */
export function readJson(file) {  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Read JSON and say *why* it failed. Cleaning code must distinguish "the file
 * is gone" from "the file is there but unreadable": deleting derived rows for
 * the latter turns a transient read error into permanent data loss.
 *
 * @param {string} file
 * @returns {{ ok: true, value: any } | { ok: false, reason: 'absent'|'unreadable' }}
 */
export function readJsonState(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    const code = /** @type {any} */ (error)?.code;
    return { ok: false, reason: code === 'ENOENT' ? 'absent' : 'unreadable' };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
}

/**
 * All `*.json` files in a directory, sorted by name.
 * @param {string} dir
 * @returns {string[]}
 */
export function listJsonFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort()
    .map((name) => path.join(dir, name));
}

/**
 * All `*.jsonl` files in a directory, sorted by name.
 * @param {string} dir
 * @returns {string[]}
 */
export function listJsonlFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort()
    .map((name) => path.join(dir, name));
}
