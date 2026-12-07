#!/usr/bin/env node
/**
 * Coverage gate: global thresholds plus per-file floors.
 *
 * Node's built-in `--test-coverage-lines/-functions/-branches` flags only check
 * the whole suite, so a 109 KB module (lib/api.js) can sit near 30% while every
 * aggregate stays green. This runner parses the coverage table Node prints and
 * enforces a floor per core module as well: a file may improve freely, but it
 * may not silently regress below the level it already had.
 *
 * The numbers in FLOORS are a ratchet: raise them when a module improves, and
 * never lower one just to make a change pass. A floor may be recalibrated only
 * when its code moves: after a split, the old floor is redistributed by
 * ownership — the module that keeps the risky lifecycle code keeps the
 * strictest share — and every new module is measured before its floor is set.
 * Lowering a floor without moving code needs an explicit note here.
 *
 * Recent splits follow that rule: tool-core.js keeps the old tools.js floor
 * while tools.js is calibrated on the handlers it still owns; store-core.js
 * keeps 91/76/90 and the other store layers carry their own measured floors;
 * the session-log modules carry their own floors while session-repair.js keeps
 * the repair/scan floor; knowledge-query-* and local-engine-* split the old
 * single-file floors; context-engine.js was raised to its measured level after
 * the injected lifecycle tests were added.
 *
 * Run via `npm run coverage` (the tests workflow only calls it on ubuntu +
 * Node 22; the text table is stable across the supported Node versions).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

const GLOBAL = { lines: 80, branches: 65, functions: 80 };

/** Per-file floors for the modules large enough to hide behind the average. */
const FLOORS = {
  'api.js': { lines: 74, branches: 51, functions: 80 },
  'index.js': { lines: 66, branches: 24, functions: 40 },
  'tools.js': { lines: 82, branches: 54, functions: 62 },
  'tool-core.js': { lines: 82, branches: 54, functions: 70 },
  'store.js': { lines: 100, branches: 100, functions: 100 },
  'store-core.js': { lines: 91, branches: 76, functions: 90 },
  'store-archive.js': { lines: 90, branches: 68, functions: 88 },
  'store-retention.js': { lines: 88, branches: 70, functions: 95 },
  'store-snapshot.js': { lines: 92, branches: 70, functions: 95 },
  'store-context.js': { lines: 92, branches: 68, functions: 85 },
  'store-decisions.js': { lines: 95, branches: 95, functions: 95 },
  'store-knowledge.js': { lines: 88, branches: 78, functions: 86 },
  'knowledge-query.js': { lines: 100, branches: 100, functions: 100 },
  'knowledge-query-parse.js': { lines: 95, branches: 80, functions: 95 },
  'knowledge-query-sql.js': { lines: 88, branches: 78, functions: 95 },
  'knowledge-query-runtime.js': { lines: 86, branches: 65, functions: 88 },
  'knowledge-sqlite.js': { lines: 79, branches: 48, functions: 60 },
  'session-repair.js': { lines: 84, branches: 66, functions: 86 },
  'session-log-codec.js': { lines: 93, branches: 72, functions: 95 },
  'session-log-validation.js': { lines: 76, branches: 60, functions: 74 },
  'session-log-publish.js': { lines: 75, branches: 50, functions: 85 },
  'context-management.js': { lines: 88, branches: 62, functions: 90 },
  'context-topical-clear.js': { lines: 84, branches: 76, functions: 80 },
  'context-engine.js': { lines: 82, branches: 78, functions: 66 },
  'context-reset-plan.js': { lines: 95, branches: 70, functions: 90 },
  'ui-state.js': { lines: 89, branches: 52, functions: 70 },
  'local-engine.js': { lines: 100, branches: 100, functions: 100 },
  'local-engine-base.js': { lines: 90, branches: 62, functions: 90 },
  'local-engine-config.js': { lines: 82, branches: 65, functions: 95 },
  'local-engine-lock.js': { lines: 78, branches: 62, functions: 95 },
  'local-engine-runtime.js': { lines: 64, branches: 38, functions: 76 },
};

const testScript = String(manifest.scripts?.test ?? '');
const match = /^node --test (.+)$/.exec(testScript);
if (!match) {
  console.error(`coverage: cannot read test file list from package.json scripts.test (${testScript})`);
  process.exit(1);
}
const files = match[1].trim().split(/\s+/);

const result = spawnSync(
  process.execPath,
  ['--test', '--experimental-test-coverage', ...files],
  { cwd: root, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 },
);
if (result.error) {
  console.error(`coverage: failed to run the suite: ${result.error.message}`);
  process.exit(1);
}
const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
if (result.status !== 0) {
  process.stdout.write(output);
  console.error(`coverage: the test suite failed (exit ${result.status})`);
  process.exit(result.status ?? 1);
}

// `name | line % | branch % | funcs % | uncovered`. Node 22 prints full
// relative paths (`lib/api.js`); newer versions group by directory and print
// bare basenames. Both shapes map to the same floor entry.
const rows = new Map();
let global = null;
for (const line of output.split(/\r?\n/)) {
  const row = /^\S*\s+([A-Za-z0-9_./\\-]+\.js)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|/.exec(line);
  if (row) {
    const name = row[1].split(/[\\/]/).pop();
    rows.set(name, { lines: Number(row[2]), branches: Number(row[3]), functions: Number(row[4]) });
    continue;
  }
  const total = /all files\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)/.exec(line);
  if (total) global = { lines: Number(total[1]), branches: Number(total[2]), functions: Number(total[3]) };
}

const failures = [];
if (!global) {
  failures.push('coverage table is missing the "all files" row');
} else {
  for (const [metric, floor] of Object.entries(GLOBAL)) {
    if (global[metric] < floor) failures.push(`global ${metric} ${global[metric]}% < ${floor}%`);
  }
}
for (const [file, floor] of Object.entries(FLOORS)) {
  const row = rows.get(file);
  if (!row) {
    failures.push(`${file}: not present in the coverage table`);
    continue;
  }
  for (const [metric, minimum] of Object.entries(floor)) {
    if (row[metric] < minimum) failures.push(`${file} ${metric} ${row[metric]}% < ${minimum}%`);
  }
}

if (failures.length > 0) {
  console.error(`coverage gate failed:\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log(`coverage ok: global lines ${global.lines}% / functions ${global.functions}% / branches ${global.branches}%`);
console.log(`per-file floors met: ${Object.keys(FLOORS).join(', ')}`);
