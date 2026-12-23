#!/usr/bin/env node
/**
 * Contract checks for statements that changed across releases.
 *
 * These are not prose-quality checks: each pair below encodes a fact that was
 * wrong in at least one shipped document. Keep the exact phrase when the fact
 * is still true; update the check and every document together when it changes.
 * Run with `npm run check`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../lib/config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const problems = [];

const required = [
  ['docs/tools.md', '| `mode` | `bm25`（默认）', '工具参考必须把本地 mode 默认写成 bm25'],
  ['docs/external-benchmark.md', 'RAG 路径仍是 **dense 召回 + 本地 BM25 的 1:1 RRF**', '外部基准的线上路径说明必须是 1:1 RRF'],
  ['README.md', '当前 RAG 路径仍是 **1:1 RRF**', 'README 必须说明 RAG 仍是 1:1 RRF'],
];

for (const [file, needle, label] of required) {
  if (!read(file).includes(needle)) problems.push(`${file}：${label}（缺少「${needle}」）`);
}

const forbidden = [
  ['docs/tools.md', '`hybrid`（默认', '工具参考不能把 hybrid 标成默认'],
  ['docs/recall-benchmark.md', '默认仍是 1:1', '召回基准不能把 RAG 的 1:1 写成产品默认'],
  ['docs/external-benchmark.md', '默认路径已改为 BM25（无模型）/ dense', '不能把 dense-only 写成已接线的默认'],
  ['docs/features.md', '本对话 + 本对话被允许读取的其他对话 + 共享层', 'scope=all 默认不再包含共享层'],
  ['README.md', '本对话 + 本对话被允许读取的其他对话 + 共享层', 'scope=all 默认不再包含共享层'],
  ['docs/mcp.md', '默认跨对话 + 共享层', '共享层需要显式开启（MCP 无对话时才是兜底）'],
];

for (const [file, needle, label] of forbidden) {
  if (read(file).includes(needle)) problems.push(`${file}：${label}（仍含「${needle}」）`);
}

// Test references rot silently because prose is not executable. Every
// `test/*.test.mjs` path mentioned in the docs must exist.
const docFiles = ['README.md', ...fs.readdirSync(path.join(root, 'docs'))
  .filter((name) => name.endsWith('.md'))
  .map((name) => `docs/${name}`)];
for (const file of docFiles) {
  const text = read(file);
  for (const match of text.matchAll(/\btest\/[A-Za-z0-9_./-]+\.test\.mjs\b/g)) {
    if (!fs.existsSync(path.join(root, match[0]))) {
      problems.push(`${file}：引用了不存在的测试文件「${match[0]}」`);
    }
  }
}

// Local links and their explicit anchors must resolve. Relative links rot the
// same way test paths do, and a renamed heading silently breaks every deep link.
const slugOf = (heading) => heading.trim().toLowerCase()
  .replace(/[`*~<]/g, '')
  .replace(/[^\p{L}\p{N}_\s-]/gu, '')
  .replace(/ /g, '-');
const anchorSets = new Map();
for (const file of docFiles) {
  const set = new Set();
  for (const line of read(file).split(/\r?\n/)) {
    const match = /^#{1,6}\s+(.*)$/.exec(line);
    if (match !== null) set.add(slugOf(match[1]));
  }
  anchorSets.set(file, set);
  const hasControlCharacter = [...read(file)].some((character) => {
    const code = character.codePointAt(0);
    return code < 9 || code === 11 || code === 12 || (code > 13 && code < 32);
  });
  if (hasControlCharacter) {
    problems.push(`${file}：含控制字符（粘贴损坏），请清理`);
  }
}
for (const file of docFiles) {
  const text = read(file);
  for (const match of text.matchAll(/\]\(([^)\s]+?)(?:\s+"[^"]*")?\)/g)) {
    const target = match[1];
    if (/^https?:|^mailto:/.test(target)) continue;
    const [pathPart, anchor] = target.split('#');
    if (pathPart === '' && anchor === undefined) continue;
    const targetFile = pathPart === ''
      ? file
      : path.relative(root, path.resolve(path.dirname(path.join(root, file)), pathPart)).replace(/\\/g, '/');
    if (pathPart !== '' && !fs.existsSync(path.join(root, targetFile))) {
      problems.push(`${file}：链接目标不存在「${target}」`);
      continue;
    }
    if (anchor !== undefined && anchorSets.has(targetFile)
      && !anchorSets.get(targetFile).has(decodeURIComponent(anchor).toLowerCase())) {
      problems.push(`${file}：链接锚点不存在「${target}」`);
    }
  }
}

// The module map in development.md claims to cover every lib module and test
// file. Keep that promise executable: a new file must be added to the map in
// the same change, or the map starts lying about what exists.
const devDoc = read('docs/development.md');
for (const name of fs.readdirSync(path.join(root, 'lib')).filter((entry) => entry.endsWith('.js'))) {
  if (!devDoc.includes(`lib/${name}`)) problems.push(`docs/development.md：模块清单缺少「lib/${name}」`);
}
for (const name of fs.readdirSync(path.join(root, 'test')).filter((entry) => entry.endsWith('.test.mjs'))) {
  if (!devDoc.includes(`test/${name}`)) problems.push(`docs/development.md：测试清单缺少「test/${name}」`);
}

// Management actions moved off `aim_memory` when the admin schema was split
// out; prose that still tells a model to call them there fails schema
// validation at runtime. Historical release notes keep their own wording.
const adminActions = ['snapshot', 'restore', 'restorepoints', 'list', 'promote',
  'forget', 'index', 'export', 'import', 'sweep'];
for (const file of docFiles.filter((name) => !name.includes('release-notes'))) {
  const text = read(file);
  for (const action of adminActions) {
    if (new RegExp(`aim_memory action=${action}\\b`).test(text)) {
      problems.push(`${file}：管理动作 ${action} 属于 aim_memory_admin（toolsMode: full），不能写成 aim_memory action=${action}`);
    }
  }
}

// `docs/configuration.md` is the canonical defaults table. Compare its
// numeric/boolean/empty cells with `normalizeConfig` so a default change cannot
// leave the table describing the previous behavior.
const configDoc = read('docs/configuration.md');
const defaults = normalizeConfig({});
const derived = new Set(['root', 'ragMode', 'ragMount']);
for (const line of configDoc.split('\n')) {
  const match = /^\| `([A-Za-z][\w.]*)` \| (.+?) \|/.exec(line);
  if (match === null) continue;
  const [, key, rawDefault] = match;
  if (derived.has(key) || !(key in defaults)) continue;
  const docDefault = rawDefault.trim().replace(/`/g, '');
  const actual = defaults[key];
  const mismatch = (/^-?\d+(?:\.\d+)?$/.test(docDefault) && typeof actual === 'number'
      && Number(docDefault) !== actual)
    || (/^(?:true|false)$/.test(docDefault) && typeof actual === 'boolean'
      && docDefault !== String(actual))
    || (docDefault === '空' && actual !== '');
  if (mismatch) {
    problems.push(`docs/configuration.md：${key} 默认值写的是 ${docDefault}，config 实际是 ${JSON.stringify(actual)}`);
  }
}

if (problems.length > 0) {
  console.error(`docs check failed:\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
console.log('docs ok: default-retrieval statements agree');
