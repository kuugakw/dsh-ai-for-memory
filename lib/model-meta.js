/**
 * Metadata for loose GGUF files placed directly in the user models root.
 *
 * A loose file has no model folder to hold `model.json`, so its user-selected
 * kind, ctx-size and port live in one small sidecar. Keeping it out of the
 * GGUF path means moving/renaming a weight file does not rewrite a large file.
 */

import fs from 'node:fs';
import path from 'node:path';

import { writeJson } from './file-io.js';

const META_FILE = '.model-meta.json';

/** @param {string} root */
function metaFile(root) {
  return path.join(root, META_FILE);
}

/** @param {string} root */
export function readLooseMeta(root) {
  const empty = { version: 1, files: {} };
  try {
    const data = JSON.parse(fs.readFileSync(metaFile(root), 'utf8'));
    if (!data || typeof data !== 'object' || typeof data.files !== 'object'
      || data.files === null || Array.isArray(data.files)) {
      return empty;
    }
    return { version: 1, files: data.files };
  } catch {
    return empty;
  }
}

/**
 * @param {string} root
 * @param {any} filename
 * @param {Record<string, any>} [patch]
 */
export function writeLooseMeta(root, filename, patch = {}) {
  const file = path.basename(String(filename ?? ''));
  if (file === '') throw new Error('缺少模型文件名');
  const data = readLooseMeta(root);
  const previous = data.files[file] && typeof data.files[file] === 'object' ? data.files[file] : {};
  data.files[file] = { ...previous, ...patch };
  fs.mkdirSync(root, { recursive: true });
  // Atomic replace: a crash while editing one loose model's metadata must not
  // truncate the sidecar and lose every other file's settings.
  writeJson(metaFile(root), data);
  return data.files[file];
}
