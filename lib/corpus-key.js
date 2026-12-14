/**
 * Worker corpus identity.
 *
 * The old key used only document count and the newest file mtime. External
 * edits to a non-newest file left the key unchanged, so a worker kept its
 * cached old corpus. Include a per-document metadata fingerprint; the content
 * itself is still sent only when this key was not sent before.
 */
import { createHash } from 'node:crypto';

/**
 * @param {any[]} docs
 * @returns {string}
 */
export function corpusFingerprint(docs) {
  const hash = createHash('sha256');
  for (const doc of Array.isArray(docs) ? docs : []) {
    hash.update(String(doc?.doc_id ?? ''));
    hash.update('\0');
    hash.update(String(doc?._file_mtime ?? ''));
    hash.update('\0');
    hash.update(String(doc?._file_size ?? ''));
    hash.update('\0');
    hash.update(String(doc?.revision ?? ''));
    hash.update('\0');
    hash.update(String(doc?.updated_at ?? ''));
    hash.update('\n');
  }
  return hash.digest('hex');
}

/**
 * @param {string} root
 * @param {string | null} generation
 * @param {any[]} docs
 * @returns {string}
 */
export function corpusWorkerKey(root, generation, docs) {
  return `${root}:${generation ?? ''}:${Array.isArray(docs) ? docs.length : 0}:${corpusFingerprint(docs)}`;
}

/**
 * Worker messages use structured clone, which drops non-enumerable metadata
 * such as `_file_mtime` / `_file_size`. Copy them into enumerable fields so the
 * worker's incremental index can notice a changed document too.
 * @param {any[]} docs
 * @returns {any[]}
 */
export function workerCorpusDocs(docs) {
  return (Array.isArray(docs) ? docs : []).map((doc) => {
    if (!doc || typeof doc !== 'object') return doc;
    return {
      ...doc,
      _file_mtime: doc._file_mtime,
      _file_size: doc._file_size,
    };
  });
}
