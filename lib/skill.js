// @ts-check
/**
 * Skill library: discover, search, read and import `SKILL.md` folders.
 *
 * Skills are instructions, but they are only loaded on demand: the catalog
 * carries one line per skill, and the full body is returned by an explicit
 * `read`. Nothing here is injected into the prompt automatically.
 *
 * Sources:
 *   - managed: `<memory root>/skills/<name>/SKILL.md` (where `import` writes);
 *   - extra roots: `config.skillDirs` (absolute, or relative to the workspace),
 *     read-only. Installed plugin skills live under a DSH profile's
 *     `node_modules/<plugin>/skills/`, so pointing this at that folder makes
 *     them searchable without copying anything.
 */

import fs from 'node:fs';
import path from 'node:path';
import { tokenize } from './retrieval.js';
import { errorMessage } from './errors.js';
import { writeJson } from './file-io.js';
import { processCache } from './process-cache.js';

export const SKILL_FILE = 'SKILL.md';
/** Managed-root sidecar: names hidden from search/list/read. */
export const SKILL_DISABLED_FILE = '_disabled.json';
/** A skill body larger than this is never read into memory. */
export const SKILL_MAX_BYTES = 2 * 1024 * 1024;
/** Import bound: enough for instructions plus small scripts/references. */
export const IMPORT_MAX_BYTES = 20 * 1024 * 1024;
export const IMPORT_MAX_FILES = 500;
const IMPORT_SKIP = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv']);
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

/** @param {string} value */
export function normalizeSkillName(value) {
  return String(value ?? '').trim().toLowerCase();
}

/** @param {string} name */
export function isValidSkillName(name) {
  return NAME_RE.test(name) && name !== '.' && name !== '..';
}

/**
 * Parse a SKILL.md style document: optional YAML-ish frontmatter, then body.
 *
 * Only the keys the catalog needs are understood (`name`, `description`,
 * `tags`); every other key is kept verbatim so a skill's own metadata is not
 * lost by a round-trip. The parser is deliberately small: it accepts plain
 * `key: value`, quoted strings, inline `[a, b]` lists and `|`/`>` blocks, and
 * leaves anything more exotic in the raw header.
 *
 * @param {string} text
 * @returns {{data: Record<string, any>, body: string}}
 */
export function parseSkillMarkdown(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '');
  if (!source.startsWith('---')) return { data: {}, body: source.trim() };
  const close = source.search(/\r?\n---[ \t]*(?:\r?\n|$)/);
  if (close === -1) return { data: {}, body: source.trim() };
  const header = source.slice(3, close).replace(/^\r?\n/, '');
  const bodyStart = source.indexOf('\n', close + 1);
  const body = bodyStart === -1 ? '' : source.slice(bodyStart + 1);
  return { data: parseHeader(header), body: body.trim() };
}

/**
 * @param {string} header
 * @returns {Record<string, any>}
 */
function parseHeader(header) {
  /** @type {Record<string, any>} */
  const data = {};
  const lines = header.split(/\r?\n/);
  let current = '';
  for (const line of lines) {
    const top = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (top) {
      current = top[1].toLowerCase();
      const raw = top[2].trim();
      if (raw === '|' || raw === '>') {
        data[current] = '';
      } else if (raw.startsWith('[') && raw.endsWith(']')) {
        data[current] = raw.slice(1, -1).split(',').map((part) => cleanScalar(part)).filter(Boolean);
      } else {
        data[current] = cleanScalar(raw);
      }
      continue;
    }
    // Continuation of a block scalar: indented lines belong to the last key.
    if (current !== '' && /^\s+/.test(line)) {
      const text = line.trim();
      if (text === '') continue;
      const previous = data[current];
      data[current] = previous === '' || previous === undefined ? text : `${previous} ${text}`;
    }
  }
  return data;
}

/** @param {string} value */
function cleanScalar(value) {
  let text = String(value ?? '').trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    text = text.slice(1, -1);
  }
  return text;
}

/** @param {string} value @param {number} max */
function oneLine(value, max = 240) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** @param {string} dir @returns {string[]} */
function childDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      .map((entry) => path.join(dir, entry.name))
      .sort();
  } catch {
    return [];
  }
}

/**
 * Resolve the configured skill roots for one memory root.
 *
 * @param {string} root memory root
 * @param {any} config
 * @param {string} [workspace]
 * @returns {{managed: string, dirs: string[]}}
 */
export function skillRoots(root, config = {}, workspace = '') {
  const managed = path.join(String(root ?? ''), 'skills');
  const dirs = [managed];
  const extra = Array.isArray(config?.skillDirs) ? config.skillDirs : [];
  for (const raw of extra) {
    if (typeof raw !== 'string' || raw.trim() === '') continue;
    const value = raw.includes('\0') ? '' : raw.trim();
    if (value === '') continue;
    const resolved = path.isAbsolute(value)
      ? path.normalize(value)
      : path.resolve(workspace || '.', value);
    if (!dirs.includes(resolved)) dirs.push(resolved);
  }
  return { managed, dirs };
}

/** @param {string} root */
export function skillDisabledFile(root) {
  return path.join(String(root ?? ''), 'skills', SKILL_DISABLED_FILE);
}

/**
 * Names the user turned off. A disabled skill stays on disk and remains visible
 * on the panel page, but is absent from `aim_skill search/list/read`.
 *
 * @param {string} root
 * @returns {Set<string>}
 */
export function disabledSkillNames(root) {
  try {
    const raw = JSON.parse(fs.readFileSync(skillDisabledFile(root), 'utf8'));
    /** @type {any[]} */
    const names = Array.isArray(raw) ? raw : Array.isArray(raw?.disabled) ? raw.disabled : [];
    return new Set(names.map((value) => normalizeSkillName(value)).filter((name) => isValidSkillName(name)));
  } catch {
    return new Set();
  }
}

/**
 * Persist one enable/disable choice. Idempotent; invalid names are rejected.
 *
 * @param {string} root
 * @param {string} name
 * @param {boolean} enabled
 * @returns {{ok: boolean, error?: string, name?: string, enabled?: boolean}}
 */
export function setSkillEnabled(root, name, enabled) {
  const wanted = normalizeSkillName(name);
  if (!isValidSkillName(wanted)) return { ok: false, error: '技能名不合法' };
  const set = disabledSkillNames(root);
  if (enabled === true) set.delete(wanted);
  else set.add(wanted);
  try {
    writeJson(skillDisabledFile(root), { disabled: [...set].sort() });
  } catch (error) {
    return { ok: false, error: `保存技能开关失败：${errorMessage(error)}` };
  }
  return { ok: true, name: wanted, enabled: enabled === true };
}

/** @type {Map<string, {mtimeMs: number, size: number, entry: any}>} */
const SKILL_CACHE = processCache('skill.catalog');

/** @param {any} file @param {string} fallbackName @param {string} source */
function entryOf(file, fallbackName, source) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > SKILL_MAX_BYTES) return null;
  const cached = SKILL_CACHE.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.entry;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const parsed = parseSkillMarkdown(text);
  const declared = typeof parsed.data.name === 'string' ? parsed.data.name.trim() : '';
  const name = normalizeSkillName(declared || fallbackName);
  if (!isValidSkillName(name)) return null;
  // The catalog line is a pointer, not a summary: long descriptions (some
  // skills ship a 2k-character paragraph) would otherwise cost more than the
  // body they are supposed to defer.
  const description = oneLine(parsed.data.description, 200);
  const tags = Array.isArray(parsed.data.tags)
    ? parsed.data.tags.map((tag) => String(tag).trim()).filter(Boolean).slice(0, 12)
    : [];
  const headings = [];
  for (const line of parsed.body.split(/\r?\n/)) {
    const match = /^#{1,4}\s+(.+)$/.exec(line);
    if (match) headings.push(oneLine(match[1], 120));
    if (headings.length >= 40) break;
  }
  const entry = {
    name,
    description,
    tags,
    headings,
    source,
    dir: path.dirname(file),
    file,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    chars: parsed.body.length,
    body: parsed.body,
  };
  SKILL_CACHE.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, entry });
  return entry;
}

/**
 * All discoverable skills, deduplicated by name (managed wins, then earlier
 * roots). Entries never leave this module with `body` on a catalog path.
 *
 * @param {string} root
 * @param {any} config
 * @param {string} [workspace]
 * @returns {any[]}
/**
 * @param {string} root
 * @param {any} config
 * @param {string} workspace
 * @param {{includeDisabled?: boolean}} [options]
 */
export function scanSkills(root, config = {}, workspace = '', options = {}) {
  const { managed, dirs } = skillRoots(root, config, workspace);
  const disabled = disabledSkillNames(root);
  const includeDisabled = options?.includeDisabled === true;
  /** @type {Map<string, any>} */
  const byName = new Map();
  for (const dir of dirs) {
    const source = dir === managed ? 'managed' : 'external';
    for (const child of childDirs(dir)) {
      const file = path.join(child, SKILL_FILE);
      if (!fs.existsSync(file)) continue;
      const entry = entryOf(file, path.basename(child), source);
      if (!entry) continue;
      entry.enabled = !disabled.has(entry.name);
      if (!entry.enabled && !includeDisabled) continue;
      // Managed skills shadow external ones; do not let a later root replace
      // an earlier definition silently.
      if (!byName.has(entry.name)) byName.set(entry.name, entry);
    }
  }
  return [...byName.values()].sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * Rank skills for one task description. Scoring reads the body, but only
 * locally; the result carries catalog lines, never the body.
 *
 * @param {string} root
 * @param {any} config
 * @param {string} workspace
 * @param {string} query
 * @param {number} [topK]
 * @returns {Array<{entry: any, score: number, matched: string[]}>}
 */
export function searchSkills(root, config, workspace, query, topK = 5) {
  const rawTokens = [...new Set(tokenize(query))];
  // The shared tokenizer emits single CJK characters plus bigrams for Chinese.
  // Single characters match almost every description ("的" alone scored a
  // totally unrelated skill), so prefer multi-character tokens; keep single
  // characters only when the query itself is that short.
  const strong = rawTokens.filter((token) => token.length >= 2 || /^[a-z0-9]/i.test(token));
  const tokens = (strong.length > 0 ? strong : rawTokens).slice(0, 40);
  const text = String(query ?? '').toLowerCase();
  const results = [];
  for (const entry of scanSkills(root, config, workspace)) {
    const name = entry.name.toLowerCase();
    const description = entry.description.toLowerCase();
    const headings = entry.headings.join(' ').toLowerCase();
    const body = entry.body.toLowerCase();
    let score = 0;
    const matched = [];
    if (text !== '' && name.includes(text)) score += 8;
    if (text !== '' && description.includes(text)) score += 3;
    for (const token of tokens) {
      let hit = false;
      if (name.includes(token)) { score += 6; hit = true; }
      if (description.includes(token)) { score += 3; hit = true; }
      if (headings.includes(token)) { score += 2; hit = true; }
      if (body.includes(token)) { score += 1; hit = true; }
      if (hit) matched.push(token);
    }
    if (score > 0) results.push({ entry, score, matched: matched.slice(0, 6) });
  }
  return results
    .sort((left, right) => right.score - left.score || left.entry.name.localeCompare(right.entry.name))
    .slice(0, Math.max(1, Math.min(20, topK)));
}

/**
 * List bundled files so the model can open a reference/script with ordinary
 * file tools after reading the instructions.
 *
 * @param {string} dir
 * @param {string} [prefix]
 * @param {number} [budget]
 * @returns {string[]}
 */
function resourceList(dir, prefix = '', budget = 25) {
  /** @type {string[]} */
  const out = [];
  for (const name of (() => {
    try {
      return fs.readdirSync(dir).sort();
    } catch {
      return [];
    }
  })()) {
    if (out.length >= budget) break;
    if (name === SKILL_FILE || name === '.DS_Store') continue;
    const file = path.join(dir, name);
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;
    const relative = prefix === '' ? name : `${prefix}/${name}`;
    if (stat.isDirectory()) {
      if (prefix.split('/').length >= 2) continue;
      out.push(...resourceList(file, relative, budget - out.length));
    } else if (stat.isFile()) {
      out.push(`${relative} (${stat.size} B)`);
    }
  }
  return out.slice(0, budget);
}

/**
 * Read one skill body (bounded) plus its resource listing.
 *
 * @param {string} root
 * @param {any} config
 * @param {string} workspace
 * @param {string} name
 * @param {{maxChars?: number}} [options]
 */
export function readSkill(root, config, workspace, name, options = {}) {
  const wanted = normalizeSkillName(name);
  const entry = scanSkills(root, config, workspace).find((item) => item.name === wanted);
  if (!entry) return null;
  const requested = Number(options.maxChars);
  const limit = Number.isInteger(requested) && requested > 0 ? requested : 12000;
  const body = entry.body.length > limit
    ? `${entry.body.slice(0, limit)}\n\n[内容已截断：原文 ${entry.body.length} 字符，只返回前 ${limit}；需要其余部分请直接读 ${entry.file}]`
    : entry.body;
  return {
    name: entry.name,
    description: entry.description,
    source: entry.source,
    dir: entry.dir,
    file: entry.file,
    chars: entry.body.length,
    body,
    truncated: entry.body.length > limit,
    resources: resourceList(entry.dir),
  };
}

/**
 * Import a local skill folder (or a lone SKILL.md) into the managed root.
 *
 * @param {string} root
 * @param {any} config
 * @param {string} workspace
 * @param {string} sourcePath
 * @param {{name?: string, overwrite?: boolean}} [options]
 * @returns {{ok: boolean, error?: string, name?: string, dir?: string, files?: number, bytes?: number, entry?: any, existing?: string}}
 */
export function importSkill(root, config, workspace, sourcePath, options = {}) {
  const raw = String(sourcePath ?? '').trim();
  if (raw === '' || raw.includes('\0')) return { ok: false, error: 'source 必须是非空本地路径' };
  const source = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(workspace || '.', raw);
  let stat;
  try {
    stat = fs.statSync(source);
  } catch (error) {
    return { ok: false, error: `源路径不可读：${errorMessage(error)}` };
  }
  if (stat.isSymbolicLink()) return { ok: false, error: '不导入符号链接' };
  let dir = source;
  if (stat.isFile()) {
    if (path.basename(source) !== SKILL_FILE && !source.toLowerCase().endsWith('.md')) {
      return { ok: false, error: `只支持技能目录或 SKILL.md，收到 ${path.basename(source)}` };
    }
    dir = path.dirname(source);
  } else if (!stat.isDirectory()) {
    return { ok: false, error: 'source 必须是技能目录或 SKILL.md' };
  }
  const file = path.join(dir, SKILL_FILE);
  let skillStat;
  try {
    skillStat = fs.statSync(file);
  } catch {
    return { ok: false, error: `目录里没有 ${SKILL_FILE}：${dir}` };
  }
  // Check the file size before reading the body: a huge or malicious
  // SKILL.md must not be buffered just to be rejected by a later copy pass.
  if (!skillStat.isFile()) return { ok: false, error: `${SKILL_FILE} 不是普通文件` };
  if (skillStat.size > SKILL_MAX_BYTES) {
    return { ok: false, error: `${SKILL_FILE} 超过 ${SKILL_MAX_BYTES} 字节上限` };
  }
  const parsed = parseSkillMarkdown(fs.readFileSync(file, 'utf8'));
  const name = normalizeSkillName(options.name || parsed.data.name || path.basename(dir));
  if (!isValidSkillName(name)) {
    return { ok: false, error: '技能名必须是 1–64 位的字母、数字、点、下划线或短横线' };
  }
  if (oneLine(parsed.data.description, 600) === '') {
    return { ok: false, error: `${SKILL_FILE} 的 frontmatter 缺少 description` };
  }
  const { managed } = skillRoots(root, config, workspace);
  const dest = path.join(managed, name);
  const realSource = path.resolve(dir);
  if (dest === realSource || dest.startsWith(`${realSource}${path.sep}`)) {
    return { ok: false, error: '源目录就是目标技能目录，无需导入' };
  }
  if (fs.existsSync(dest) && options.overwrite !== true) {
    return { ok: false, error: `技能 ${name} 已存在；覆盖请传 overwrite=true`, existing: name };
  }
  const temp = `${dest}.tmp-${process.pid}-${Date.now()}`;
  const copy = copyTree(dir, temp);
  if (!copy.ok) {
    fs.rmSync(temp, { recursive: true, force: true });
    return copy;
  }
  try {
    if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(temp, dest);
  } catch (error) {
    fs.rmSync(temp, { recursive: true, force: true });
    return { ok: false, error: `写入技能目录失败：${errorMessage(error)}` };
  }
  SKILL_CACHE.delete(path.join(dest, SKILL_FILE));
  if (typeof options.name === 'string' && options.name.trim() !== '') {
    rewriteSkillName(path.join(dest, SKILL_FILE), name);
    SKILL_CACHE.delete(path.join(dest, SKILL_FILE));
  }
  const entry = entryOf(path.join(dest, SKILL_FILE), name, 'managed');
  if (!entry) return { ok: false, error: '导入后无法解析 SKILL.md' };
  if (entry.name !== name) return { ok: false, error: `导入后技能名不一致：${entry.name} != ${name}` };
  setSkillEnabled(root, entry.name, true);
  return { ok: true, name: entry.name, dir: dest, files: copy.files, bytes: copy.bytes, entry };
}

/**
 * Force the frontmatter `name:` to the imported folder name. Keeps every other
 * frontmatter field and the body untouched.
 *
 * @param {string} file
 * @param {string} name
 */
function rewriteSkillName(file, name) {
  let text;
  try {
    if (fs.statSync(file).size > SKILL_MAX_BYTES) return;
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  if (!text.startsWith('---')) {
    fs.writeFileSync(file, `---\nname: ${name}\n---\n\n${text}`, 'utf8');
    return;
  }
  const close = text.search(/\r?\n---[ \t]*(?:\r?\n|$)/);
  if (close === -1) return;
  const header = text.slice(3, close);
  const body = text.slice(close);
  const next = /(^|\r?\n)name\s*:\s*.*(\r?\n|$)/.test(header)
    ? header.replace(/(^|\r?\n)name\s*:\s*.*(?=\r?\n|$)/, `$1name: ${name}`)
    : `${header}\nname: ${name}`;
  fs.writeFileSync(file, `---${next}${body}`, 'utf8');
}

/**
 * Copy a skill directory with bounds; skips VCS/cache folders and symlinks.
 *
 * @param {string} from
 * @param {string} to
 */
function copyTree(from, to) {
  let files = 0;
  let bytes = 0;
  /** @param {string} src @param {string} dst @returns {{ok: boolean, error?: string, files?: number, bytes?: number}} */
  const walk = (src, dst) => {
    fs.mkdirSync(dst, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      if (IMPORT_SKIP.has(name) || name.endsWith('.tmp')) continue;
      const sourceFile = path.join(src, name);
      const targetFile = path.join(dst, name);
      const stat = fs.lstatSync(sourceFile);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        const nested = walk(sourceFile, targetFile);
        if (!nested.ok) return nested;
        continue;
      }
      if (!stat.isFile()) continue;
      files += 1;
      bytes += stat.size;
      if (files > IMPORT_MAX_FILES) return { ok: false, error: `技能文件超过 ${IMPORT_MAX_FILES} 个` };
      if (bytes > IMPORT_MAX_BYTES) return { ok: false, error: `技能超过 ${IMPORT_MAX_BYTES} 字节` };
      fs.mkdirSync(path.dirname(targetFile), { recursive: true });
      fs.copyFileSync(sourceFile, targetFile);
    }
    return { ok: true };
  };
  const result = walk(from, to);
  return result.ok ? { ok: true, files, bytes } : result;
}

/**
 * Delete one managed skill. External roots are never touched.
 *
 * @param {string} root
 * @param {any} config
 * @param {string} workspace
 * @param {string} name
 * @returns {{ok: boolean, error?: string, name?: string, dir?: string}}
 */
export function removeSkill(root, config, workspace, name) {
  const wanted = normalizeSkillName(name);
  if (!isValidSkillName(wanted)) return { ok: false, error: '技能名不合法' };
  const { managed } = skillRoots(root, config, workspace);
  const dest = path.join(managed, wanted);
  const exists = fs.existsSync(path.join(dest, SKILL_FILE));
  if (!exists) {
    const listed = scanSkills(root, config, workspace).find((entry) => entry.name === wanted);
    if (listed && listed.source === 'external') {
      return { ok: false, error: `技能 ${wanted} 来自只读外部目录，不能在这里删除：${listed.dir}` };
    }
    return { ok: false, error: `没有名为 ${wanted} 的技能` };
  }
  try {
    fs.rmSync(dest, { recursive: true, force: true });
  } catch (error) {
    return { ok: false, error: `删除失败：${errorMessage(error)}` };
  }
  SKILL_CACHE.delete(path.join(dest, SKILL_FILE));
  setSkillEnabled(root, wanted, true);
  return { ok: true, name: wanted, dir: dest };
}
