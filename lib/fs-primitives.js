/**
 * Low-level filesystem primitives shared by file I/O and locking: directory
 * creation, DSH home resolution, Windows rename retries and a synchronous
 * sleep used only by retry loops.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { errorCode } from './errors.js';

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

/** @param {number} ms */
export function sleepBlocking(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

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
