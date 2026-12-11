#!/usr/bin/env node
/**
 * Report the per-turn plugin latency / token SLO.
 *
 *   node scripts/latency-slo.mjs
 *   node scripts/latency-slo.mjs --root=D:\ai\工作区\.ai-for-memory
 *   node scripts/latency-slo.mjs --json
 */
import path from 'node:path';

import { latencyMemoryStats } from '../lib/latency.js';

function argValue(name, fallback) {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

const root = path.resolve(argValue('root', process.env.AIM_MEMORY_ROOT
  || path.join(process.cwd(), '.ai-for-memory')));
const stats = latencyMemoryStats(root);

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ root, stats }, null, 2));
} else {
  const ms = (/** @type {number|null} */ value) => (value === null ? '—' : `${Math.round(value)} ms`);
  const tokens = (/** @type {number|null} */ value) => (value === null ? '—' : `${Math.round(value)} tokens`);
  console.log(`每轮插件延迟 / token SLO：${stats.file}`);
  console.log(`状态 ${stats.status}｜样本轮次 ${stats.samples}｜范围 ${stats.scopes}`);
  console.log(`pre-step p95 ${ms(stats.preStep.p95)} / 预算 ${stats.slo.preStepP95Ms} ms`
    + `｜p99 ${ms(stats.preStep.p99)} / 预算 ${stats.slo.preStepP99Ms} ms`
    + `｜max ${ms(stats.preStep.max)}｜n=${stats.preStep.count}`);
  console.log(`per-turn p95 ${ms(stats.turn.p95)} / 预算 ${stats.slo.turnP95Ms} ms`
    + `｜p99 ${ms(stats.turn.p99)} / 预算 ${stats.slo.turnP99Ms} ms`
    + `｜max ${ms(stats.turn.max)}｜n=${stats.turn.count}`);
  console.log(`pre-step token p95 ${tokens(stats.preStepTokens.p95)} / 预算 ${stats.slo.preStepTokensP95}`
    + `｜p99 ${tokens(stats.preStepTokens.p99)} / 预算 ${stats.slo.preStepTokensP99}`
    + `｜n=${stats.preStepTokens.count}`);
  console.log(`per-turn token p95 ${tokens(stats.turnTokens.p95)} / 预算 ${stats.slo.turnTokensP95}`
    + `｜p99 ${tokens(stats.turnTokens.p99)} / 预算 ${stats.slo.turnTokensP99}`
    + `｜n=${stats.turnTokens.count}`);
  if (stats.breaches.length > 0) console.log(`超预算：${stats.breaches.join(', ')}`);
  else if (stats.status === 'insufficient') console.log(`样本不足（至少 ${stats.slo.minSamples} 个 pre-step / turn / token 样本才判定）`);
  else if (stats.status === 'no-data') console.log('还没有样本；跑一轮后 pre-step 会把样本写入 turn/end。');
  console.log(stats.note);
}
