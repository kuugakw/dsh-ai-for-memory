/**
 * Cross-process directory locks: local and network policy, owner records,
 * stale takeover and sync/async critical sections. This module is independent
 * of JSON file I/O so high-frequency writers can lock without loading readers.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { errorCode, errorMessage } from './errors.js';
import { dshHome, ensureDir, renameWithRetry, sleepBlocking } from './fs-primitives.js';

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
