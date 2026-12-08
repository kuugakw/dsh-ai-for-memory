#!/usr/bin/env node
/**
 * noImplicitAny debt ratchet.
 *
 * `tsconfig.json` enables `strict` (and therefore `noImplicitAny`); this script
 * is the independent zero-budget guard for implicit-any regressions. The npm
 * script is still called `typecheck:strict` for backwards compatibility, but it
 * does not turn strict on — `npm run typecheck` already does that.
 *
 *   npm run typecheck:strict
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUDGET = 0;

const tsc = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');
const result = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.json', '--noImplicitAny'], {
  cwd: root,
  encoding: 'utf8',
  maxBuffer: 128 * 1024 * 1024,
});
const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
const allErrors = output.split(/\r?\n/).filter((line) => /error TS\d+/.test(line));
// Only TS7006 (parameter), TS7031 (binding element) and TS7053 (implicit any
// index) are the implicit-any family. Counting every tsc error as debt points
// the maintainer at the wrong fix; report the rest separately and fail.
const errors = allErrors.filter((line) => /error TS(?:7006|7031|7053)/.test(line));
const otherErrors = allErrors.filter((line) => !/error TS(?:7006|7031|7053)/.test(line));
const byFile = new Map();
for (const line of errors) {
  const match = /^([^(]+)\(/.exec(line);
  if (!match) continue;
  const file = match[1].trim();
  byFile.set(file, (byFile.get(file) ?? 0) + 1);
}

console.log(`noImplicitAny errors: ${errors.length}（budget ${BUDGET}）`);
const top = [...byFile.entries()].sort((left, right) => right[1] - left[1]).slice(0, 6);
for (const [file, count] of top) console.log(`  ${String(count).padStart(4)}  ${file}`);

if (otherErrors.length > 0) {
  console.error(`其他 TypeScript 错误 ${otherErrors.length} 个（不计入 noImplicitAny 预算）：`);
  for (const line of otherErrors.slice(0, 10)) console.error(`  ${line}`);
  process.exit(1);
}
if (errors.length > BUDGET) {
  console.error(`noImplicitAny grew by ${errors.length - BUDGET}: annotate the new callbacks or lower the change`);
  process.exit(1);
}
if (errors.length < BUDGET) {
  console.warn(`noImplicitAny improved by ${BUDGET - errors.length}: lower BUDGET in scripts/check-implicit-any.mjs`);
}
console.log('noImplicitAny ratchet ok');
