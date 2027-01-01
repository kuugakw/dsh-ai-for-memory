#!/usr/bin/env node
/**
 * Build the stat-validated knowledge snapshot ahead of the first panel/search.
 *
 *   node scripts/warm-knowledge.mjs --root=D:\ai\工作区\.ai-for-memory
 *   node scripts/warm-knowledge.mjs --root=<root> --json
 */
import path from 'node:path';

import { warmKnowledgeTree } from '../lib/knowledge-prewarm.js';

function argValue(name, fallback) {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

const root = path.resolve(argValue('root', process.env.AIM_MEMORY_ROOT
  || path.join(process.cwd(), '.ai-for-memory')));
const result = warmKnowledgeTree(root);

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(`knowledge prewarm: ${result.docs} docs in ${Math.round(result.elapsedMs)} ms`);
  console.log(`root: ${result.root}`);
  console.log(`snapshot: ${result.snapshot ? 'ready' : 'not published'}`);
  console.log(`session snapshots: ${result.sessions.length}`);
}
process.exitCode = result.snapshot ? 0 : 1;
