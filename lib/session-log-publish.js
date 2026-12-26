/**
 * Session log publishing: backups, atomic replace, conflict reports and rollback.
 *
 * Split out of session-repair.js; the public API stays re-exported there.
 */

import { errorMessage } from './errors.js';
import { renameWithRetry } from './fs-primitives.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { encodeZstdLog, readSessionLog } from './session-log-codec.js';
import { validateSessionArtifact, validateMessageShapes } from './session-log-validation.js';

function timestampSlug() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/** Copy the artifact next to itself; DSH ignores generations with other suffixes. @param {any} file */
export function backupFile(file) {
  const backup = `${file}.bak-${timestampSlug()}`;
  const mode = fs.statSync(file).mode & 0o777;
  fs.copyFileSync(file, backup);
  // copyFileSync creates the destination with the process umask, not the source
  // mode; without this a 0600 conversation log gets a world-readable backup.
  if (process.platform !== 'win32') fs.chmodSync(backup, mode);
  return backup;
}

/** Write bytes to a temp file in the same directory and atomically replace. @param {any} file @param {any} buffer @param {any} [expected] */
function replaceAtomically(file, buffer, expected) {
  const mode = fs.statSync(file).mode & 0o777;
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  let handle;
  try {
    handle = fs.openSync(temp, 'w', mode);
    fs.writeSync(handle, buffer, 0, buffer.length, 0);
    // The open mode is masked by umask; set the exact original bits before the
    // rename publishes this inode as the conversation log.
    if (process.platform !== 'win32') fs.fchmodSync(handle, mode);
    fs.fsyncSync(handle);
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
  try {
    // Re-check after the temp write but immediately before the rename. This
    // still is not a filesystem transaction, but it removes the decoding/write
    // window between planning and publish.
    if (expected && !snapshotMatches(file, expected)) {
      try { fs.unlinkSync(temp); } catch { /* ignore */ }
      /** @type {Error & {conflict?: boolean}} */
      const conflict = new Error('会话日志在写回前被追加或替换，已放弃写回');
      conflict.conflict = true;
      throw conflict;
    }
    renameWithRetry(temp, file);
  } catch (error) {
    try {
      fs.unlinkSync(temp);
    } catch {
      // best effort
    }
    throw error;
  }
}

// ---- public operations ---------------------------------------------------

/** Encode header + rows as checksummed frames, 200 rows per frame. @param {any} headerLine @param {any[]} lines */
export function encodeArtifact(headerLine, lines) {
  const chunks = [`${headerLine}\n`];
  const batchSize = 200;
  for (let start = 0; start < lines.length; start += batchSize) {
    chunks.push(lines.slice(start, start + batchSize).map((line) => `${line}\n`).join(''));
  }
  return encodeZstdLog(chunks);
}

/** True when the artifact still is byte-for-byte the snapshot we read. @param {any} file @param {any} snapshot */
export function snapshotMatches(file, snapshot) {
  if (!snapshot) return false;
  let stat;
  let buffer;
  try {
    stat = fs.statSync(file);
    if (stat.size !== snapshot.size || stat.mtimeMs !== snapshot.mtimeMs) return false;
    buffer = fs.readFileSync(file);
  } catch {
    return false;
  }
  return createHash('sha256').update(buffer).digest('hex') === snapshot.hash;
}

/**
 * The artifact changed under us. Never write and never restore the backup over
 * it: the newer bytes are the live conversation, our plan is stale.
 * @returns {any}
 * @param {any} file
 * @param {any} log
 * @param {any} before
 * @param {any} stage
 */
export function conflictReport(file, log, before, stage) {
  return {
    ok: false,
    repaired: false,
    valid: false,
    conflict: true,
    file,
    session: log?.header?.id ?? '',
    before,
    strategy: null,
    validator: 'local',
    error: `会话日志在${stage}后被追加、替换或删除（对话可能仍在生成，或另一个 DSH 进程正在写）。`
      + '已放弃写回，磁盘上的文件未被改动；请等该对话结束后重试。',
  };
}

/**
 * Replace an artifact, then read back and validate the written bytes.
 *
 * `expected` is the fingerprint from the planning read. The check runs again
 * immediately before the rename, which closes the window between planning and
 * writing; without it a concurrent append is silently overwritten.
 * @param {any} file @param {any} buffer @param {any} validator @param {any} expected
 */
export async function publishArtifact(file, buffer, validator, expected) {
  if (!snapshotMatches(file, expected)) {
    return {
      ok: false,
      conflict: true,
      error: '会话日志在读取后已被追加或替换，已放弃写回；磁盘上的文件未被改动。',
    };
  }
  try {
    replaceAtomically(file, buffer, expected);
  } catch (error) {
    if (/** @type {any} */ (error)?.conflict === true) {
      return { ok: false, conflict: true, error: String(errorMessage(error)) };
    }
    throw error;
  }
  const written = await readSessionLog(file);
  const verified = await validateSessionArtifact(written.header, written.events, validator);
  if (!verified.ok) return { ok: false, error: verified.error };
  // Reading back must also prove the message identities: a plan can drop an
  // `id` (truncation re-encodes rows), and the format check would not catch it.
  const shapes = validateMessageShapes(written.events);
  if (!shapes.ok) return { ok: false, error: shapes.error };
  return { ok: true, written };
}

/**
 * Roll back a failed publish. Never overwrite bytes that changed after our
 * write (a concurrent DSH append must win); use the backup when available, or
 * the in-memory pre-repair bytes when `backup:false`.
 *
 * @param {string} file
 * @param {Buffer} writtenBuffer
 * @param {Buffer|null} originalBuffer
 * @param {string} backupPath
 * @returns {boolean}
 */
export function restoreAfterFailedPublish(file, writtenBuffer, originalBuffer, backupPath) {
  try {
    const current = fs.readFileSync(file);
    if (!current.equals(writtenBuffer)) return false;
    let source = originalBuffer;
    if (backupPath !== '') source = fs.readFileSync(backupPath);
    if (!Buffer.isBuffer(source)) return false;
    replaceAtomically(file, source);
    return true;
  } catch {
    return false;
  }
}
