/** Read the panel entry plus every package-local client chunk as one source text. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHUNK_FILE = /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/;

/** @param {{ includeLocales?: boolean }} [options] */
export function readPanelSources(options = {}) {
  return fs.readdirSync(ROOT)
    .filter((name) => {
      const isLocale = name === 'client.locales.js' || name.startsWith('client.locales.');
      return name === 'client.js'
        || (CHUNK_FILE.test(name) && (options.includeLocales !== false || !isLocale));
    })
    .sort()
    .map((name) => fs.readFileSync(path.join(ROOT, name), 'utf8'))
    .join('\n');
}
