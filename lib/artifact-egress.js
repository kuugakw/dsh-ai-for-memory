/**
 * The single exit for bytes that leave the memory root.
 *
 * Historically each egress path (knowledge/memory export, record/download, the
 * tool export action) re-decided its own capability, size cap, redaction and
 * write strategy. This module does not own the capability check (that stays in
 * `config.capabilityDenied`, the one place every route already calls) but it
 * does own the two guarantees that must never be re-implemented per caller:
 *
 * - redaction at exit, so a document written before `redactSecrets` was enabled
 *   (or written by an older build) does not slip out verbatim;
 * - atomic artifact writes, so a crash or a full disk cannot leave a truncated
 *   file where the final artifact should be.
 */

import fs from 'node:fs';
import path from 'node:path';

import { redactDeep, redactSecrets, renameWithRetry } from './util.js';

/**
 * Redact a value that is about to leave the memory root.
 *
 * Uses the exit-time switch, not the write-time one: if the user turned
 * redaction on after some documents were stored, those documents are still
 * plaintext on disk. Redaction is idempotent (`[REDACTED:...]` markers do not
 * match the secret rules again).
 *
 * @param {any} config
 * @param {any} value
 * @returns {any}
 */
export function redactArtifact(config, value) {
  if (config?.redactSecrets === false) return value;
  return typeof value === 'string' ? redactSecrets(value) : redactDeep(value);
}

/**
 * Redact a JSON artifact and re-serialize it. Falls back to the original bytes
 * when the file is not JSON: a download must not fail just because the caller
 * asked for a record this build cannot parse.
 *
 * @param {any} config
 * @param {Buffer|string} raw
 * @returns {Buffer|string}
 */
export function redactArtifactBytes(config, raw) {
  if (config?.redactSecrets === false) return raw;
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '');
  try {
    const parsed = JSON.parse(text);
    const redacted = redactDeep(parsed);
    // No secret: hand back the original bytes (formatting included) instead of
    // re-serializing a file that did not need to change.
    if (JSON.stringify(redacted) === JSON.stringify(parsed)) return raw;
    // Keep the artifact's indentation: exports are pretty-printed, and a
    // consumer that diffs two exports should not see a whole-file reformat.
    const indent = /\n(\s+)"/.exec(text)?.[1] ?? '';
    const next = JSON.stringify(redacted, null, indent === '' ? undefined : indent);
    return Buffer.isBuffer(raw) ? Buffer.from(next, 'utf8') : next;
  } catch {
    return redactSecrets(text);
  }
}

/**
 * Write one artifact through a sibling temporary file and rename it into place.
 *
 * The temporary file is `0600` and lives next to the target, so the rename is
 * atomic on the same volume. A failure removes the temporary file; the target
 * is either the old file or the complete new one, never a prefix.
 *
 * @param {string} file
 * @param {Buffer|string} content
 * @param {{mode?: number}} [options]
 */
export function writeArtifactAtomic(file, content, options = {}) {
  const mode = Number.isInteger(options.mode) ? Number(options.mode) : 0o600;
  const temp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  try {
    fs.writeFileSync(temp, content, { mode });
    const fd = fs.openSync(temp, 'r+');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    renameWithRetry(temp, file);
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // A leftover temp file next to the target is harmless; the final artifact
      // was never replaced.
    }
    throw error;
  }
}

/**
 * Whether an artifact's bytes are text that can be redacted in place.
 *
 * The SQL export is a real SQLite file: running the text rules over it would
 * corrupt the database (and a JSON parse attempt would silently rewrite it as
 * a string). Only JSON/markdown/text artifacts are redacted; binary formats are
 * accepted as the store wrote them.
 *
 * @param {string} mime
 */
export function isTextArtifactMime(mime) {
  return /json|text|markdown/i.test(String(mime ?? ''));
}
