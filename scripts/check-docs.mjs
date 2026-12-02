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
];

for (const [file, needle, label] of forbidden) {
  if (read(file).includes(needle)) problems.push(`${file}：${label}（仍含「${needle}」）`);
}

if (problems.length > 0) {
  console.error(`docs check failed:\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
console.log('docs ok: default-retrieval statements agree');
