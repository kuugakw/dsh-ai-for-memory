/**
 * Shared helpers for AI for Memory: ids, filenames, JSONL I/O and anchors.
 *
 * Everything here is plain Node (no `@deepseek-ai/*` imports) so the whole
 * store can be exercised in a normal `node --test` run without booting DSH.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

/**
 * Zero-pad to two digits.
 * @param {any} n
 * @returns {string}
 */
export function pad(n) {
  return String(n).padStart(2, '0');
}

/** UTC ISO timestamp (stable across machines). */
export function nowIso(date = new Date()) {
  return date.toISOString();
}

/** Local hour bucket used by the rolling staging files, e.g. `20261112T2100`. */
export function hourKey(date = new Date()) {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `T${pad(date.getHours())}00`;
}

/**
 * 40-char SHA-256 prefix, matching the dedup id shape of MemoryLayer.
 * @param {any} text
 * @returns {string}
 */
export function hash40(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 40);
}

/**
 * Short stable digest used when an id has to become a filename.
 * @param {any} text
 * @returns {string}
 */
export function hash8(text) {
  return crypto.createHash('sha1').update(String(text), 'utf8').digest('hex').slice(0, 8);
}

/**
 * Make an identifier safe to use as a filename stem.
 *
 * A name that only contains `[A-Za-z0-9_-]` is kept as-is. Anything else is
 * replaced and suffixed with a digest of the original, so `a/b` and `a:b`
 * cannot collide on `a_b`. The result is stable across runs.
 *
 * @param {any} name
 * @param {any} [fallback]
 * @returns {string}
 */
export function safeStem(name, fallback = 'item') {
  const raw = String(name ?? '');
  const safe = raw.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+|_+$/g, '');
  if (safe && safe === raw) return safe;
  return safe ? `${safe}_${hash8(raw)}` : `${fallback}_${hash8(raw)}`;
}

/**
 * Recursive mkdir.
 * @param {string} dir
 * @returns {void}
 */
export function ensureDir(dir) {
  // Memory content is private to the OS account: 0700 keeps other local
  // accounts out even when the directory sits on a shared or synced disk.
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/**
 * Resolve `$DSH_HOME` with the `~/.dsh` fallback.
 *
 * Apart from an unset variable, reject the literal strings "undefined" and
 * "null": `process.env.DSH_HOME = undefined` stores the string, and path
 * interpolation turns it into a relative `undefined/` directory inside the
 * working tree. DSH_HOME is always set inside a real DSH process, so this only
 * protects standalone runs and tests; the fallback must still be absolute.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {string} absolute DSH home directory
 */
export function dshHome(env = process.env) {
  const raw = String(env?.DSH_HOME ?? '').trim();
  if (raw !== '' && raw !== 'undefined' && raw !== 'null') return path.resolve(raw);
  return path.join(os.homedir(), '.dsh');
}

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
 * Reply 405 unless the request uses `method`, and report whether to continue.
 *
 * Every JSON route used to open with the same three-statement guard; keeping it
 * in one place makes the `allow` header always match the method the route
 * accepts instead of drifting per copy.
 *
 * @param {import('node:http').IncomingMessage} request
 * @param {import('node:http').ServerResponse} response
 * @param {string} method
 * @returns {boolean} true when the handler may continue
 */
export function requireMethod(request, response, method) {
  if (request?.method === method) return true;
  response.writeHead(405, { allow: method });
  response.end();
  return false;
}

/*
 * Cross-process mutual exclusion for read-modify-write files.
 *
 * `writeJson` is an atomic *write*, not an exclusive one: two processes that
 * read the same file, change it and rename it back both "succeed", and the
 * later rename silently drops the earlier update. DSH can have several writers
 * at once (a host process, the Web panel's API server, an MCP client), so the
 * shared state files take a lock around the whole read-modify-write section.
 *
 * The lock is a directory: `mkdir` is atomic on every filesystem we care about
 * (including NTFS), and a directory carries its owner record plus an mtime that
 * lets a later writer tell a live lock from one left behind by a crash. There is
 * deliberately no daemon and no dependency: the plugin stays zero-dependency.
 */

const LOCK_POLL_MS = 20;
// Windows can report these while a just-released lock directory is still in
// the delete-pending state; they mean "retry", not "fail".
const LOCK_CONTENTION = new Set(['EEXIST', 'EPERM', 'EACCES', 'ENOENT', 'ENOTEMPTY', 'EBUSY']);

/**
 * Network filesystems need a longer stale window than a local disk: another
 * host's pid cannot be checked, and a slow SMB/NFS rename can look abandoned.
 * The policy is process-level and is installed/undone by plugin activation.
 */
/** @type {{staleMs: number, timeoutMs: number}|null} */
let networkLockPolicy = null;

/** @type {Map<string, string>} */
const hostIdCache = new Map();

/**
 * Stable per-install identity written under the local DSH home. A hostname is
 * not unique enough for a shared NAS: cloned VMs and containers can share one,
 * and a same-hostname lock with a locally unknown pid used to be taken over
 * immediately. The id is local to this host and never travels with the repo.
 * Failures fall back to the hostname so a read-only home cannot break locking.
 * @returns {string}
 */
function localHostId() {
  if (!networkLockPolicy) return '';
  const file = path.join(dshHome(), 'ai-for-memory', 'host-id');
  const cached = hostIdCache.get(file);
  if (typeof cached === 'string') return cached;
  let id = '';
  try {
    id = fs.readFileSync(file, 'utf8').trim();
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') return '';
  }
  if (!/^[a-f0-9-]{16,64}$/i.test(id)) {
    id = crypto.randomUUID();
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      let fd;
      try {
        fd = fs.openSync(file, 'wx', 0o600);
        fs.writeFileSync(fd, `${id}\n`);
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') return '';
        const existing = fs.readFileSync(file, 'utf8').trim();
        if (!/^[a-f0-9-]{16,64}$/i.test(existing)) return '';
        id = existing;
      } finally {
        if (typeof fd === 'number') {
          try { fs.closeSync(fd); } catch { /* ignore */ }
        }
      }
    } catch {
      return '';
    }
  }
  hostIdCache.set(file, id);
  return id;
}

/**
 * @param {{staleMs?: number, timeoutMs?: number}|null} policy
 * @returns {any} previous policy for the caller's undo
 */
export function configureNetworkLockPolicy(policy) {
  const previous = networkLockPolicy;
  if (!policy) {
    networkLockPolicy = null;
    return previous;
  }
  const staleMs = Number(policy.staleMs);
  const timeoutMs = Number(policy.timeoutMs);
  networkLockPolicy = {
    staleMs: Number.isFinite(staleMs) ? Math.max(1000, staleMs) : 60000,
    timeoutMs: Number.isFinite(timeoutMs) ? Math.max(1000, timeoutMs) : 30000,
  };
  return previous;
}

/**
 * Lock directory guarding `file`; the file's neighbours are never touched.
 * @param {string} file
 * @returns {string}
 */
export function fileLockPath(file) {
  return `${file}.lock`;
}

/** @param {string} lockDir */
function lockAge(lockDir, clockOffset = 0) {
  try {
    return Date.now() + clockOffset - fs.statSync(lockDir).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Offset between this host's wall clock and the clock used by the shared
 * filesystem. A network filesystem timestamps files with the NAS server's
 * clock, so comparing those mtimes with a client's skewed clock can make a
 * fresh foreign lock look stale (or an old one look forever young).
 *
 * Create a short-lived probe in the same directory and compare its
 * server-assigned mtime with the client's Date.now(). Only network mode needs
 * this; on a local filesystem both clocks are the same host's.
 *
 * @param {string} lockDir
 * @returns {number}
 */
function networkClockOffset(lockDir) {
  if (!networkLockPolicy) return 0;
  const probe = path.join(
    path.dirname(lockDir),
    `.aim-clock-${process.pid}-${crypto.randomUUID()}.tmp`,
  );
  try {
    fs.writeFileSync(probe, '', { mode: 0o600 });
    return fs.statSync(probe).mtimeMs - Date.now();
  } catch {
    // A read-only parent or a filesystem that refuses probe writes keeps the
    // previous local-clock behavior rather than breaking lock acquisition.
    return 0;
  } finally {
    try { fs.rmSync(probe, { force: true }); } catch { /* best effort */ }
  }
}

/** Move a stale lock out of the way; false means another writer won the race.
 * @param {string} lockDir */
function stealLock(lockDir) {
  // Keep the tombstone name ending in `.lock` so Git sync's `**/*.lock/`
  // ignore rule also covers the brief directory-move window.
  const stale = `${lockDir}.${process.pid}.${Date.now()}.${crypto.randomUUID().slice(0, 8)}.stale.lock`;
  try {
    fs.renameSync(lockDir, stale);
  } catch {
    return false;
  }
  try { fs.rmSync(stale, { recursive: true, force: true }); } catch { /* best effort */ }
  return true;
}

/**
 * Take over one stale lock without racing a freshly acquired one.
 *
 * Multiple waiters can observe the same dead owner. Without serialization the
 * first waiter can remove the old directory, a second waiter can create a new
 * lock, and the first waiter's delayed rename can then steal that *new* lock,
 * letting both critical sections run at once. The guard serializes stealers,
 * and ownership/liveness is checked again while holding it, immediately before
 * the rename. A crashed guard is reclaimed conservatively so it cannot block
 * future takeovers forever.
 *
 * @param {string} lockDir
 * @param {number} staleMs
 * @param {() => number|null} currentAge
 * @returns {boolean}
 */
function tryStealLock(lockDir, staleMs, currentAge) {
  const guardDir = `${lockDir}.takeover.lock`;
  let guardOwner;
  try {
    guardOwner = createLock(guardDir);
  } catch (error) {
    const code = errorCode(error);
    if (code === undefined || !LOCK_CONTENTION.has(code)) return false;
    const guardAfter = networkLockPolicy ? networkClockOffset(guardDir) : 0;
    const guardAge = lockAge(guardDir, guardAfter);
    const guardState = lockOwnerState(guardDir);
    const guardAbandoned = isAbandonedLock(guardState, guardAge, staleMs)
      || (guardState === 'foreign' && guardAge !== null && guardAge > staleMs);
    if (guardState === 'dead' || guardAbandoned) {
      try { fs.rmSync(guardDir, { recursive: true, force: true }); } catch { /* retry later */ }
    }
    return false;
  }
  try {
    const age = currentAge();
    const ownerState = lockOwnerState(lockDir);
    const abandoned = isAbandonedLock(ownerState, age, staleMs);
    const takeoverable = ownerState === 'dead' || abandoned
      || (ownerState === 'foreign' && age !== null && age > staleMs);
    return takeoverable && stealLock(lockDir);
  } finally {
    releaseLock(guardDir, guardOwner);
  }
}

/**
 * What the lock's owner record says about liveness.
 *
 * @param {string} lockDir
 * @returns {'alive'|'dead'|'missing'|'foreign'|'invalid'} `missing` is the
 *   crash window between `mkdir` and the owner write; `invalid` is an
 *   unreadable/invalid owner record; `dead` means the pid is gone; `foreign` means another machine
 *   owns it on a shared drive, where pid liveness cannot be checked and only
 *   the age fallback applies.
 */
function lockOwnerState(lockDir) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8');
  } catch {
    return 'missing';
  }
  let owner;
  try {
    owner = JSON.parse(raw);
  } catch {
    // Atomic owner writes mean a corrupt record implies a dead writer or an
    // older version; treat it like the empty-directory window, not like a live
    // foreign lock that must wait out the full stale window.
    return 'invalid';
  }
  if (!owner || !Number.isInteger(owner.pid)) return 'invalid';
  if (!lockOwnerMatchesHost(owner)) return 'foreign';
  try {
    process.kill(owner.pid, 0);
    return 'alive';
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return errorCode(error) === 'EPERM' ? 'alive' : 'dead';
  }
}

/**
 * Whether a lock owner record belongs to this host/install. Used by the lock
 * reader and exported for direct tests of the same-hostname/different-install
 * case.
 * @param {any} owner
 * @returns {boolean}
 */
export function lockOwnerMatchesHost(owner) {
  const currentId = localHostId();
  const ownerId = typeof owner?.hostId === 'string' ? owner.hostId : '';
  return ownerId !== '' && currentId !== ''
    ? ownerId === currentId
    : owner?.host === os.hostname();
}

// A lock directory without an owner record can only be the microseconds between
// `mkdir` and the owner write. If it stays empty this long, its creator died
// mid-acquisition (or the owner write was refused) and a writer may take over.
const LOCK_EMPTY_GRACE_MS = 1000;

/**
 * Network filesystems can take longer than a local disk to create the owner
 * record after `mkdir` has already made the lock visible to other hosts.
 * Give that acquisition window more time in network mode so a slow first
 * write is not mistaken for a collision-free crash window.
 *
 * @param {number} staleMs
 * @returns {number}
 */
function lockEmptyGraceMs(staleMs) {
  if (!networkLockPolicy) return LOCK_EMPTY_GRACE_MS;
  return Math.max(LOCK_EMPTY_GRACE_MS, Math.min(30_000, Math.floor(staleMs / 3)));
}

/** @param {string} ownerState @param {number | null} age @param {number} staleMs */
function isAbandonedLock(ownerState, age, staleMs) {
  if (age === null) return false;
  if (ownerState === 'missing') return age > lockEmptyGraceMs(staleMs);
  if (ownerState === 'invalid') return age > LOCK_EMPTY_GRACE_MS;
  return false;
}

/** @param {string} lockDir */
function createLock(lockDir) {
  fs.mkdirSync(lockDir, { mode: 0o700 });
  // The nonce identifies *this* acquisition. A writer whose lock is stolen
  // while it is still working must not delete the thief's lock on release.
  const hostId = localHostId();
  const owner = {
    pid: process.pid,
    host: os.hostname(),
    ...(hostId === '' ? {} : { hostId }),
    at: Date.now(),
    nonce: crypto.randomUUID(),
  };
  // Write the owner record through a temp file: a writer killed mid-write must
  // not leave a partial owner.json, or the next writer would wait for the age
  // fallback instead of recognising a crash.
  try {
    writeOwnerRecord(lockDir, owner);
  } catch (error) {
    // The directory may have been created, but a lock without owner data
    // cannot identify its holder. Fail this acquisition instead of entering
    // the critical section where a peer would later treat us as a crash.
    // Do not remove the directory here: another host may already have stolen
    // it during a slow failed write.
    throw new Error(`无法写入锁的 owner 记录：${errorMessage(error)}`, { cause: error });
  }
  return owner;
}

/** @param {string} lockDir @param {any} owner */
function writeOwnerRecord(lockDir, owner) {
  const tmp = path.join(lockDir, `owner.${process.pid}.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(owner));
    // Windows can transiently reject the rename while a scanner or another
    // reader still has the just-created temp file open. Retrying avoids
    // turning that sharing window into a failed lock acquisition.
    renameWithRetry(tmp, path.join(lockDir, 'owner.json'), { attempts: 5, delayMs: 15 });
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

/**
 * Keep a foreign-visible owner record fresh while an async critical section
 * runs. Without this a legitimate 60-second SMB write could exceed `staleMs`
 * and be stolen by a second host. The timer is unref'd and stops as soon as the
 * owner record disappears or belongs to a different acquisition.
 *
 * @param {string} lockDir
 * @param {any} owner
 * @param {number} staleMs
 * @returns {() => void}
 */
function startLockHeartbeat(lockDir, owner, staleMs) {
  if (!networkLockPolicy) return () => {};
  const interval = Math.max(1000, Math.floor(staleMs / 3));
  /** @type {ReturnType<typeof setInterval>|null} */
  let timer = null;
  const stop = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };
  timer = setInterval(() => {
    let raw;
    try {
      raw = fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8');
    } catch (error) {
      // A missing lock means it was stolen or released; transient shared-drive
      // errors (EIO/EACCES/EBUSY) must not permanently stop this holder's
      // heartbeat and let a live lock look stale.
      if (errorCode(error) === 'ENOENT') stop();
      return;
    }
    let current;
    try { current = JSON.parse(raw); } catch { stop(); return; }
    if (!current || current.nonce !== owner.nonce) {
      stop();
      return;
    }
    owner.at = Date.now();
    owner.heartbeatAt = owner.at;
    try {
      writeOwnerRecord(lockDir, owner);
    } catch {
      // Keep the lock and retry on the next heartbeat; losing one refresh must
      // not crash the holder or make it release early.
    }
    // Do not utimes the directory with this host's clock. The owner-record
    // rename already updates the directory mtime using the NAS server clock;
    // overwriting it with a skewed client time broke cross-host stale checks.
  }, interval);
  if (typeof timer.unref === 'function') timer.unref();
  return stop;
}

/**
 * Release only when the lock still belongs to this acquisition.
 *
 * A lock older than `staleMs` may have been stolen and replaced by another
 * writer while we were still inside the critical section. An unconditional
 * `rmSync` would delete *that* writer's lock and let a third writer in, so
 * every release compares the owner record (nonce/pid/host) first.
 *
 * @param {string} lockDir
 * @param {any} owner
 * @returns {void}
 */
function releaseLock(lockDir, owner) {
  let raw;
  try {
    raw = fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8');
  } catch {
    // The record is missing or unreadable. It may be a new holder's lock in
    // the mkdir→owner-write window after our stale lock was stolen, so leave
    // the directory for stale reclamation instead of deleting a live writer.
    return;
  }
  let current;
  try { current = JSON.parse(raw); } catch { return; }
  if (!current || !current.nonce || current.nonce !== owner.nonce) return;
  if (current.pid !== owner.pid || current.host !== owner.host) return;
  // Move our directory away atomically before deleting it. If a Windows
  // sharing violation makes rmSync fail while waiters read owner.json, the old
  // lock path must not stay visible as a dead lock; a unique tombstone lets
  // waiters proceed and is safe for later readers to ignore. Retry the rename
  // for the usual transient sharing window.
  const retired = `${lockDir}.${process.pid}.${Date.now()}.${crypto.randomUUID().slice(0, 8)}.release.lock`;
  try {
    renameWithRetry(lockDir, retired, { attempts: 5, delayMs: 15 });
  } catch {
    try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* ignore */ }
    return;
  }
  try { fs.rmSync(retired, { recursive: true, force: true }); } catch { /* ignore */ }
}

/**
 * @param {any} [options]
 * @returns {{timeoutMs: number, staleMs: number}}
 */
function lockOptions(options = /** @type {any} */ ({})) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 5000;
  const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : 10000;
  if (!networkLockPolicy) return { timeoutMs, staleMs };
  return {
    timeoutMs: Math.max(timeoutMs, networkLockPolicy.timeoutMs),
    staleMs: Math.max(staleMs, networkLockPolicy.staleMs),
  };
}

/**
 * @param {string} lockDir
 * @param {number} timeoutMs
 * @returns {Error}
 */
function lockTimeout(lockDir, timeoutMs) {
  return new Error(`等待文件锁超时（${timeoutMs}ms）：${lockDir}。`
    + '如果确认没有其他进程在写这份数据，可以删除该 .lock 目录后重试。');
}

/** @param {number} ms */
function sleepBlocking(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Locks currently held by this process, keyed by lock directory and carrying
 * the holder nonce. A synchronous waiter must never sleep on a lock held by
 * another async operation of the *same* process: the async holder may be
 * suspended in `await`, so blocking the only event loop would prevent it from
 * ever releasing the lock (reproduced as a full-timeout self-deadlock).
 */
const localLockOwners = new Map();

/** @param {string} lockDir @param {any} owner */
function noteLocalLockAcquired(lockDir, owner) {
  const token = typeof owner?.nonce === 'string' ? owner.nonce : '';
  if (token !== '') localLockOwners.set(lockDir, token);
}

/** @param {string} lockDir @param {any} owner */
function noteLocalLockReleased(lockDir, owner) {
  const token = typeof owner?.nonce === 'string' ? owner.nonce : '';
  if (token !== '' && localLockOwners.get(lockDir) === token) localLockOwners.delete(lockDir);
}

/**
 * A default synchronous wait must not park the host event loop for the 30 s
 * network policy wait. It stays at the historical local default (5 s); a longer
 * holder fails fast instead of freezing DSH. Callers that explicitly ask for a
 * longer sync timeout (store.write critical sections) keep it.
 */
export const MAX_SYNC_BLOCKING_WAIT_MS = 5000;

const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY']);

/**
 * Rename a temp file over its target, retrying the transient sharing errors
 * Windows reports while another process (panel, DSH, antivirus) still has the
 * destination open. `ENOENT` and other errors are not retried: they describe a
 * path problem, not a sharing race.
 *
 * @param {string} from
 * @param {string} to
 * @param {{attempts?: number, delayMs?: number, rename?: (from: string, to: string) => void}} [options]
 * @returns {void}
 */
export function renameWithRetry(from, to, options = /** @type {any} */ ({})) {
  const rename = typeof options?.rename === 'function' ? options.rename : fs.renameSync;
  const requestedAttempts = Number(options?.attempts);
  const attempts = Number.isInteger(requestedAttempts) && requestedAttempts > 0 ? requestedAttempts : 3;
  const delayMs = Number.isFinite(options?.delayMs) ? Math.max(0, Number(options.delayMs)) : 15;
  for (let attempt = 0; ; attempt += 1) {
    try {
      rename(from, to);
      return;
    } catch (error) {
      const code = errorCode(error);
      if (attempt + 1 >= attempts || code === undefined || !RENAME_RETRY_CODES.has(code)) throw error;
      if (delayMs > 0) sleepBlocking(delayMs * (attempt + 1));
    }
  }
}

/**
 * Run `fn` while holding the cross-process lock for `target` (sync).
 *
 * @template T
 * @param {string} target - file whose read-modify-write section is protected
 * @param {() => T} fn
 * @param {{timeoutMs?: number, staleMs?: number, [key: string]: any}} [options]
 * @returns {T}
 */
export function withFileLockSync(target, fn, options = /** @type {any} */ ({})) {
  const { timeoutMs, staleMs } = lockOptions(options);
  const requestedTimeoutMs = Number.isFinite(options?.timeoutMs) ? Number(options.timeoutMs) : 5000;
  const explicitLongWait = requestedTimeoutMs > MAX_SYNC_BLOCKING_WAIT_MS;
  // A foreign lock can only be taken over once its age passes `staleMs`; a wait
  // shorter than that would always report a timeout before the takeover window
  // even opens (shared drive, default 5 s timeout vs 10 s stale). Only foreign
  // holders get this extended deadline: a live same-host owner is killed by
  // neither age nor pid, so the caller's timeout is the right bound there.
  // Leave a few polls of slack beyond stale: shared-filesystem mtime rounding
  // and the clock-offset probe can make the observed age lag by a tick or two.
  const foreignWaitMs = Math.max(timeoutMs, staleMs + LOCK_POLL_MS * 5);
  const lockDir = fileLockPath(target);
  ensureDir(path.dirname(lockDir));
  const started = Date.now();
  /** @type {number | null} */
  let clockOffset = null;
  const currentLockAge = () => {
    if (clockOffset === null) clockOffset = networkClockOffset(lockDir);
    return lockAge(lockDir, clockOffset);
  };
  let owner;
  for (;;) {
    try {
      owner = createLock(lockDir);
      break;
    } catch (error) {
      const code = errorCode(error);
      if (code === undefined || !LOCK_CONTENTION.has(code)) throw error;
      if (localLockOwners.has(lockDir)) {
        const error = new Error(`文件锁正被本进程的异步操作持有，同步路径不阻塞等待以免卡住宿主事件循环：${lockDir}`);
        /** @type {any} */ (error).code = 'EINPROCESSLOCK';
        throw error;
      }
      const age = currentLockAge();
      // A crashed writer leaves the directory behind: its owner pid is gone, or
      // the owner record was never written. Both are take-over cases; the age
      // rule still covers unknown, foreign, or long-idle holders.
      const ownerState = lockOwnerState(lockDir);
      const abandoned = isAbandonedLock(ownerState, age, staleMs);
      // A live same-host owner must never be taken over by age: its write may
      // legitimately be slow. Only a dead owner, an empty acquisition window, or
      // a foreign lock (where pid liveness cannot be checked) can be stolen.
      const takeoverable = ownerState === 'dead' || abandoned
        || (ownerState === 'foreign' && age !== null && age > staleMs);
      if (takeoverable && tryStealLock(lockDir, staleMs, currentLockAge)) continue;
      // A foreign lock can only be taken over once its age passes `staleMs`; a
      // wait shorter than that would report a timeout before the takeover window
      // even opens (shared drive, default 5 s timeout vs 10 s stale). A live
      // same-host owner is not stolen by age, so the caller's timeout bounds it.
      // A default wait must not be inflated to the 30 s network policy and park
      // the host event loop. Explicit long waits (for example a git content
      // lock that intentionally protects a slow staging write) keep their
      // requested timeout.
      const rawDeadline = ownerState === 'foreign' ? foreignWaitMs : timeoutMs;
      const deadline = explicitLongWait
        ? rawDeadline
        : Math.min(rawDeadline, MAX_SYNC_BLOCKING_WAIT_MS);
      if (Date.now() - started >= deadline) throw lockTimeout(lockDir, deadline);
      sleepBlocking(LOCK_POLL_MS);
    }
  }
  noteLocalLockAcquired(lockDir, owner);
  try {
    return fn();
  } finally {
    try {
      releaseLock(lockDir, owner);
    } finally {
      noteLocalLockReleased(lockDir, owner);
    }
  }
}

/**
 * One non-blocking lock attempt for read paths that may persist a derived cache.
 *
 * `withFileLockSync` deliberately extends a foreign lock's deadline to cover
 * `staleMs`, which is right for a writer that must not skip its mutation. A
 * cache repair does not need that guarantee: when the lock is taken by this
 * process or another host, returning `{acquired: false}` is cheaper and keeps
 * the event loop moving.
 *
 * @template T
 * @param {string} target
 * @param {() => T} fn
 * @returns {{acquired: boolean, value?: T}}
 */
export function tryFileLockSync(target, fn) {
  const lockDir = fileLockPath(target);
  ensureDir(path.dirname(lockDir));
  let owner;
  try {
    owner = createLock(lockDir);
  } catch (error) {
    const code = errorCode(error);
    if (code !== undefined && LOCK_CONTENTION.has(code)) return { acquired: false };
    throw error;
  }
  noteLocalLockAcquired(lockDir, owner);
  try {
    return { acquired: true, value: fn() };
  } finally {
    try {
      releaseLock(lockDir, owner);
    } finally {
      noteLocalLockReleased(lockDir, owner);
    }
  }
}

/**
 * Async variant of {@link withFileLockSync} for callers that await their work.
 *
 * @template T
 * @param {string} target
 * @param {() => Promise<T> | T} fn
 * @param {{timeoutMs?: number, staleMs?: number, [key: string]: any}} [options]
 * @returns {Promise<T>}
 */
export async function withFileLock(target, fn, options = /** @type {any} */ ({})) {
  const { timeoutMs, staleMs } = lockOptions(options);
  // Same rule as the sync variant: a foreign lock needs the extended deadline,
  // a live same-host lock does not.
  const foreignWaitMs = Math.max(timeoutMs, staleMs + LOCK_POLL_MS * 5);
  const lockDir = fileLockPath(target);
  ensureDir(path.dirname(lockDir));
  const started = Date.now();
  /** @type {number | null} */
  let clockOffset = null;
  const currentLockAge = () => {
    if (clockOffset === null) clockOffset = networkClockOffset(lockDir);
    return lockAge(lockDir, clockOffset);
  };
  let owner;
  for (;;) {
    try {
      owner = createLock(lockDir);
      break;
    } catch (error) {
      const code = errorCode(error);
      if (code === undefined || !LOCK_CONTENTION.has(code)) throw error;
      const age = currentLockAge();
      const ownerState = lockOwnerState(lockDir);
      const abandoned = isAbandonedLock(ownerState, age, staleMs);
      // Same rule as the sync variant: a live owner keeps its lock until the
      // caller's timeout, even when the directory's age exceeds `staleMs`.
      const takeoverable = ownerState === 'dead' || abandoned
        || (ownerState === 'foreign' && age !== null && age > staleMs);
      if (takeoverable && tryStealLock(lockDir, staleMs, currentLockAge)) continue;
      const deadline = ownerState === 'foreign' ? foreignWaitMs : timeoutMs;
      if (Date.now() - started >= deadline) throw lockTimeout(lockDir, deadline);
      await new Promise((resolve) => { setTimeout(resolve, LOCK_POLL_MS); });
    }
  }
  noteLocalLockAcquired(lockDir, owner);
  const heartbeat = startLockHeartbeat(lockDir, owner, staleMs);
  try {
    const result = fn();
    // A sync callback releases the lock without yielding: if the event loop
    // could run between `await` and release, a *sync* waiter (host hook) could
    // spin on Atomics.wait for the async holder's microtask — a self-deadlock.
    if (result && typeof /** @type {any} */ (result).then === 'function') return await result;
    return result;
  } finally {
    heartbeat();
    try {
      releaseLock(lockDir, owner);
    } finally {
      noteLocalLockReleased(lockDir, owner);
    }
  }
}

/**
 * Best-effort message from a thrown value (catch parameters are unknown).
 * @param {any} error
 * @returns {string}
 */
export function errorMessage(error) {
  const value = /** @type {any} */ (error);
  if (value && typeof value.message === 'string' && value.message !== '') return value.message;
  return String(error ?? '');
}

/**
 * Best-effort error code from a thrown value; undefined when absent.
 * @param {any} error
 * @returns {string|undefined}
 */
export function errorCode(error) {
  const value = /** @type {any} */ (error);
  return value && typeof value.code === 'string' ? value.code : undefined;
}

/**
 * Secrets that should never be persisted verbatim.
 *
 * The store is a long-lived local corpus: a key pasted into a chat reaches
 * `contexts/`, `staging/` and (via remember) `knowledge/`, then gets exported
 * and read by MCP clients. Redaction happens at the write boundary so those
 * files never hold the raw value; the replacement keeps a marker so the reader
 * knows something was removed.
 */
/**
 * Key names whose `key` segment is structural, not a credential. `primary_key`
 * and `sort_key` hold identifiers; redacting them loses data for no gain.
 */
const NON_SECRET_KEY_NAMES = new Set([
  'key', 'key_id', 'key_name', 'key_value',
  'primary_key', 'foreign_key', 'public_key', 'sort_key', 'partition_key',
  'routing_key', 'cache_key', 'shard_key', 'index_key', 'idempotency_key',
  'dedupe_key', 'group_key',
]);

/** Segments after `key` that describe the field rather than hold a credential. */
const STRUCTURAL_KEY_TAILS = new Set([
  'policy', 'name', 'id', 'type', 'format', 'algorithm', 'version', 'prefix',
  'suffix', 'header', 'field', 'column', 'path', 'file', 'url', 'endpoint',
  'length', 'size', 'count', 'enabled', 'mode', 'source', 'owner', 'scope',
]);

/** True when a key-like name such as `llm_key` or `openai_key_backup` may hold a credential.
 * @param {any} name
 * @returns {boolean} */
function isSensitiveKeyName(name) {
  const lower = String(name).toLowerCase();
  if (NON_SECRET_KEY_NAMES.has(lower)) return false;
  const segments = lower.split(/[-_]+/).filter(Boolean);
  if (segments.length === 0 || segments[0] === 'key') return false;
  const keyIndex = segments.indexOf('key');
  if (keyIndex < 0) return false;
  // `api_key_policy` names a policy, not a key; `openai_key_backup` is still a
  // credential name because `backup` is not structural.
  return !segments.slice(keyIndex + 1).some((segment) => STRUCTURAL_KEY_TAILS.has(segment));
}

/**
 * True when a value looks like a code reference rather than a credential.
 *
 * `const token = req.headers.authorization` and `token = getToken()` are
 * expressions; redacting them turns a memorable code line into a wrong one.
 * Keep this heuristic deliberately narrow: property chains, function calls,
 * index expressions and declarations stay verbatim. Internal semicolons are
 * treated as credential payload, not as proof of code. Actual credential
 * shapes (digits, known prefixes and quoted random values) are still handled by
 * the explicit rules below.
 *
 * @param {any} value
 * @param {string} [context]
 * @returns {boolean}
 */
function looksLikeCodeReference(value, context = '') {
  const text = String(value).trim();
  if (text === '') return false;
  // Strip a statement terminator before classifying, but do not hide an
  // internal `;`: `req.headers.authorization;` is a code expression, while
  // `abc;Tr0ub4dor&3` is a password. Treating punctuation as an unconditional
  // code marker let both the password and JSON payloads through untouched.
  const codeText = text.replace(/[;,]+$/, '');
  if (codeText.includes(';')) return false;
  if (/[()[\]{}]/.test(codeText)) {
    // Function calls and property/index expressions are code even when the
    // assignment has no declaration keyword (`token = getToken()`).
    if (/^[A-Za-z_$][\w$]*\([^)]*\)$/.test(codeText)) return true;
    if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[[^\]]+\])+$/.test(codeText)) return true;
    return /\b(?:const|let|var|return|await|yield|function|for)\b[^;\n]*$/.test(context);
  }
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(codeText)) return true;
  if (/^[A-Za-z_$][\w$]*$/.test(codeText)) {
    // A bare identifier without digits is only code when the surrounding line
    // declares/returns it. `password=CorrectHorseBattery` is a credential, not
    // a variable just because it is alphabetic.
    return /\b(?:const|let|var|return|await|yield|function|for)\b[^;\n]*$/.test(context);
  }
  return false;
}

const SECRET_RULES = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED:private-key]'],
  // A Cookie/Set-Cookie header carries session tokens; redact the whole value
  // rather than trying to name every cookie. The header may sit after `curl -H`
  // on the same line, so the start is a line boundary or whitespace/quote.
  [/(^|[\s"'])(?:set-)?cookie\s*:\s*([^\r\n"']+)/gi,
    /** @type {(match: string, prefix: string, value: string) => string} */ ((match, prefix, value) => (
      !value.includes('=') && looksLikeCodeReference(value) ? match : `${prefix}[REDACTED:cookie]`
    ))],
  // Azure storage keys are written as `AccountKey=...` inside a connection
  // string, often with no quotes or surrounding key/value punctuation.
  [/\b(accountkey|sharedkey)\s*=\s*[^;\s"']+/gi, '$1=[REDACTED:storage-key]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED:github-token]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED:github-token]'],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, '[REDACTED:npm-token]'],
  [/\bglpat-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED:gitlab-token]'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, '[REDACTED:google-api-key]'],
  [/\bsk_(?:live|test)_[A-Za-z0-9]{10,}\b/g, '[REDACTED:stripe-key]'],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED:api-key]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED:aws-access-key]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED:slack-token]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED:jwt]'],
  // No leading \b: environment-variable style names such as DB_PASSWORD= or
  // MY_SECRET= are adjacent to a word character (_) and would otherwise slip
  // through. Quoted keys come first so `{"api_key": "…"}` sees the closing
  // quote; code references are skipped by looksLikeCodeReference().
  [/(["'])((?:[A-Za-z0-9]{1,64}[_-])*(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key))\1(\s*:\s*)(["'])([^"'\n]{6,})\4/gi,
    /** @type {(match: string, quote: string, name: string, separator: string, valueQuote: string, value: string) => string} */ ((match, quote, name, separator, valueQuote, value) => (
      looksLikeCodeReference(value)
        ? match
        : `${quote}${name}${quote}${separator}${valueQuote}[REDACTED]${valueQuote}`
    ))],
  [/((?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key))(\s*[=:]\s*)(["'])([^"'\n]{6,})\3/gi,
    /** @type {(match: string, name: string, separator: string, quote: string, value: string) => string} */ ((match, name, separator, quote, value) => (
      looksLikeCodeReference(value) ? match : `${name}${separator}${quote}[REDACTED]${quote}`
    ))],
  [/((?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)\s*[=:]\s*)([^\s"',]{6,})/gi,
    /** @type {(match: string, prefix: string, value: string, offset: number, whole: string) => string} */ ((match, prefix, value, offset, whole) => {
      const context = whole.slice(whole.lastIndexOf('\n', offset) + 1, offset);
      return looksLikeCodeReference(value, context) ? match : `${prefix}[REDACTED]`;
    })],
  // A passphrase may be a sentence with spaces, which the word rules above stop
  // at the first token. Redact the rest of the line.
  [/\b(passphrase|passcode)\s*[:=]\s*[^\r\n]+/gi, '$1=[REDACTED]'],
  [/\b([a-z][a-z0-9+.-]*:\/\/[^:@\s/]*):([^@\s/]{3,})@/gi, '$1:[REDACTED]@'],
  // Authorization headers and bearer-style grants. The scheme can sit behind a
  // raw header name or a quoted JSON key (`"authorization": "Bearer ..."`), and
  // the token is the secret even when the key name itself is not in the list
  // above.
  [/\b(authorization\b["']?\s*[:=]\s*["']?)(?:bearer|basic|digest|negotiate|token)\s+[^\s"']{1,}/gi, '$1[REDACTED]'],
  [/\b(bearer|basic|digest|negotiate)\s+(?=[^\s"']*\d)[^\s"']{4,}/gi, '$1 [REDACTED]'],
  // Keys that carry a secret word as one `-`/`_` segment: `x-secret-key`,
  // `client_secret`, `secret_token`. The secret word has to be a segment, so a
  // key that merely mentions a policy after `api_key` (api_key_policy) stays a
  // name, not a credential.
  [/(["'])((?:[A-Za-z0-9]{1,64}[-_])*secret(?:[-_][A-Za-z0-9]{1,64})*)\1(\s*:\s*)(["'])([^"'\n]{1,})\4/gi,
    /** @type {(match: string, quote: string, name: string, separator: string, valueQuote: string, value: string) => string} */ ((match, quote, name, separator, valueQuote, value) => (
      looksLikeCodeReference(value)
        ? match
        : `${quote}${name}${quote}${separator}${valueQuote}[REDACTED]${valueQuote}`
    ))],
  [/((?:[A-Za-z0-9]{1,64}[-_])*secret(?:[-_][A-Za-z0-9]{1,64})*)(\s*[:=]\s*)(["']?)([^"'\s,]{1,})\3/gi,
    /** @type {(match: string, name: string, separator: string, valueQuote: string, value: string, offset: number, whole: string) => string} */ ((match, name, separator, valueQuote, value, offset, whole) => {
      const context = whole.slice(whole.lastIndexOf('\n', offset) + 1, offset);
      return looksLikeCodeReference(value, context) ? match : `${name}${separator}${valueQuote}[REDACTED]${valueQuote}`;
    })],
  // Generic `*_key` names: `llm_key`, `openai_key_backup`, `service_key`.
  // A bare `key` and a few structural names (primary/sort/public key, ...) stay
  // untouched; that trade keeps identifiers readable without letting every
  // provider-specific key name through.
  [/(["']?)((?:[A-Za-z0-9]{1,64}[_-])*key(?:[_-][A-Za-z0-9]{1,64})*)\1(\s*[:=]\s*)(["']?)([^"'\s,]{6,})\4/gi,
    /** @type {(match: string, quote: string, name: string, separator: string, valueQuote: string, value: string, offset: number, whole: string) => string} */ ((match, quote, name, separator, valueQuote, value, offset, whole) => {
      const context = whole.slice(whole.lastIndexOf('\n', offset) + 1, offset);
      return isSensitiveKeyName(name) && !looksLikeCodeReference(value, context)
        ? `${quote}${name}${quote}${separator}${valueQuote}[REDACTED]${valueQuote}`
        : match;
    })],
];

/** Replace recognizable credentials in one string.
 * @param {any} text
 * @returns {string} */
export function redactSecrets(text) {
  let out = String(text ?? '');
  for (const [pattern, replacement] of SECRET_RULES) out = /** @type {any} */ (out.replace)(pattern, replacement);
  return out;
}

/**
 * Deep-copy a JSON value while redacting every string in it. Used for the
 * conversation archive, whose `raw_events` mirror the original messages.
 *
 * The walk has no depth cutoff: a fixed depth silently left deeply nested tool
 * arguments and MCP payloads unredacted. A WeakMap keeps cycles from recursing
 * forever while still returning an independent copy.
 *
 * @param {any} value
 * @returns {any}
 */
export function redactDeep(value) {
  /** @type {WeakMap<object, any>} */
  const seen = new WeakMap();
  /** @param {any} item @returns {any} */
  const walk = (item) => {
    if (typeof item === 'string') return redactSecrets(item);
    if (Array.isArray(item)) {
      if (seen.has(item)) return seen.get(item);
      /** @type {any[]} */
      const out = [];
      seen.set(item, out);
      for (const entry of item) out.push(walk(entry));
      return out;
    }
    if (item !== null && typeof item === 'object') {
      if (seen.has(item)) return seen.get(item);
      /** @type {Record<string, any>} */
      const out = {};
      seen.set(item, out);
      for (const [key, entry] of Object.entries(item)) out[key] = walk(entry);
      return out;
    }
    return item;
  };
  return walk(value);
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

/** Truncate long text for model-facing summaries.
 * @param {any} text
 * @param {number} [limit]
 * @returns {string} */
export function clip(text, limit = 400) {
  const value = String(text ?? '');
  return value.length <= limit ? value : `${value.slice(0, limit)}…`;
}

/**
 * Truncate long text from the middle, keeping both ends.
 *
 * A digest line or a "recent progress" note usually opens with the request and
 * closes with the conclusion (or vice versa for tool output). Keeping only the
 * head silently drops the answer — the exact decay a long conversation shows —
 * so the head gets 60% of the budget and the tail 40%, joined by a marker.
 *
 * @param {any} text
 * @param {number} [limit]
 * @returns {string}
 */
export function clipBoth(text, limit = 400) {
  const value = String(text ?? '');
  const budget = Number.isFinite(limit) && Number(limit) > 8 ? Math.floor(Number(limit)) : 400;
  if (value.length <= budget) return value;
  const marker = '…（中段省略）…';
  const room = Math.max(2, budget - marker.length);
  const head = Math.ceil(room * 0.6);
  const tail = Math.max(1, room - head);
  return `${value.slice(0, head)}${marker}${value.slice(-tail)}`;
}

/**
 * Insertion-ordered LRU with an entry cap and an optional weight budget.
 *
 * Some caches in this plugin are process-wide (parsed files, derived views),
 * and a long DSH session reads many memory roots and conversations. A plain Map
 * would therefore keep every parsed value until exit. `weight` is the source
 * file's byte size, a cheap proxy for the parsed value's footprint. A single
 * value heavier than the whole budget is not retained at all: caching it would
 * evict everything else and still exceed the limit.
 */
export class BoundedCache {
  /** @param {{maxEntries?: number, maxBytes?: number, [key: string]: any}} [options] */
  constructor(options = /** @type {any} */ ({})) {
    const maxEntries = Number(options.maxEntries ?? 1000);
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new TypeError('BoundedCache: maxEntries 必须是正整数');
    }
    const maxBytes = Number(options.maxBytes ?? 0);
    if (!Number.isFinite(maxBytes) || maxBytes < 0) {
      throw new TypeError('BoundedCache: maxBytes 必须是非负数');
    }
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this._bytes = 0;
    this._map = new Map();
  }

  get size() { return this._map.size; }

  get bytes() { return this._bytes; }

  /** The cached value, refreshed as most-recently-used; undefined when absent.
   * @param {any} key */
  get(key) {
    const entry = this._map.get(key);
    if (entry === undefined) return undefined;
    // Map iteration follows insertion order: re-insert to mark it as used.
    this._map.delete(key);
    this._map.set(key, entry);
    return entry.value;
  }

  /** Store one value; `weight` is excluded from the budget when not positive.
   * @param {any} key
   * @param {any} value
   * @param {number} [weight] */
  set(key, value, weight = 0) {
    const size = Number.isFinite(weight) && weight > 0 ? weight : 0;
    this.delete(key);
    if (this.maxBytes > 0 && size > this.maxBytes) return this;
    this._map.set(key, { value, weight: size });
    this._bytes += size;
    this._trim();
    return this;
  }

  /** @param {any} key
   * @returns {boolean} */
  delete(key) {
    const entry = this._map.get(key);
    if (entry === undefined) return false;
    this._map.delete(key);
    this._bytes = Math.max(0, this._bytes - entry.weight);
    return true;
  }

  clear() {
    this._map.clear();
    this._bytes = 0;
  }

  _trim() {
    while (this._map.size > this.maxEntries
      || (this.maxBytes > 0 && this._bytes > this.maxBytes)) {
      const oldest = this._map.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
  }
}


/** Yield the event loop for the given milliseconds. @param {any} ms */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
