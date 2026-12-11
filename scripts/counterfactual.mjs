#!/usr/bin/env node
/**
 * Print the measured counterfactual probes for the trigger hit-rate controller.
 *
 *   node scripts/counterfactual.mjs
 *   node scripts/counterfactual.mjs --root=D:\ai\工作区\.ai-for-memory
 *   node scripts/counterfactual.mjs --json
 */
import fs from 'node:fs';
import path from 'node:path';

import { counterfactualMemoryStats, readCounterfactual } from '../lib/counterfactual.js';

function argValue(name, fallback) {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

const root = path.resolve(argValue('root', process.env.AIM_MEMORY_ROOT
  || path.join(process.cwd(), '.ai-for-memory')));
const stats = counterfactualMemoryStats(root);
const limit = Number(argValue('limit', '20'));
const scopeRoots = [root];
try {
  for (const entry of fs.readdirSync(path.join(root, 'sessions'), { withFileTypes: true })) {
    if (entry.isDirectory()) scopeRoots.push(path.join(root, 'sessions', entry.name));
  }
} catch {
  // No sessions directory: the root journal is the whole scope.
}
const rows = scopeRoots
  .flatMap((scopeRoot) => readCounterfactual(scopeRoot, { limit: Number.isInteger(limit) && limit > 0 ? limit : 20 }))
  .sort((left, right) => String(right.at ?? '').localeCompare(String(left.at ?? '')))
  .slice(0, Number.isInteger(limit) && limit > 0 ? limit : 20);

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ root, stats, rows }, null, 2));
} else {
  const rate = (/** @type {number|null} */ value) => (value === null ? '—' : `${(value * 100).toFixed(1)}%`);
  const interval = (/** @type {any} */ value) => (value === null
    ? '—'
    : `${(value.low * 100).toFixed(1)}%–${(value.high * 100).toFixed(1)}%`);
  console.log(`反事实探针：${stats.file}`);
  console.log(`强制签名探针 ${stats.signature.probes}｜送达 ${stats.signature.delivered}｜`
    + `误抑制率（送达） ${rate(stats.signature.misSuppressionRate)}（95% CI ${interval(stats.signature.confidence95)}）`
    + `${stats.signature.reliable ? '' : '｜样本不足，不要据此调阈值'}`);
  console.log(`冷文档机会 ${stats.cold.opportunities}｜恢复 ${stats.cold.recovered}｜`
    + `观察恢复率 ${rate(stats.cold.recoveryRate)}（95% CI ${interval(stats.cold.confidence95)}，非因果）`);
  if (Object.keys(stats.signature.byKind).length > 0) {
    console.log('按触发类型：');
    for (const [kind, row] of Object.entries(stats.signature.byKind)) {
      console.log(`  ${kind}: ${row.delivered}/${row.probes} = ${rate(row.rate)}`);
    }
  }
  if (rows.length > 0) {
    console.log('最近探针：');
    for (const row of rows) {
      console.log(`  ${row.at}  ${row.kind}  ${row.triggerKind}  ${row.outcome}  ${row.signature}`);
    }
  }
  console.log(stats.note);
}
