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

const GLOBAL = { lines: 93, branches: 82, functions: 92 };

/** Per-file floors for the modules large enough to hide behind the average. */
const FLOORS = {
  'api.js': { lines: 90, branches: 80, functions: 92 },
  // Node 22 reports slightly lower line/branch counts than Node 26 here;
  // keep the Node 22-compatible floor so the tag publish gate cannot drift.
  'index.js': { lines: 70, branches: 46, functions: 68 },
  'tools.js': { lines: 98, branches: 90, functions: 98 },
  'tool-core.js': { lines: 93, branches: 84, functions: 95 },
  'store.js': { lines: 100, branches: 100, functions: 100 },
  'store-core.js': { lines: 95, branches: 90, functions: 98 },
  'store-archive.js': { lines: 97, branches: 90, functions: 98 },
  'store-retention.js': { lines: 93, branches: 87, functions: 98 },
  'store-snapshot.js': { lines: 98, branches: 94, functions: 98 },
  'store-context.js': { lines: 95, branches: 88, functions: 98 },
  'store-decisions.js': { lines: 98, branches: 95, functions: 98 },
  'store-knowledge.js': { lines: 94, branches: 83, functions: 94 },
  'store-relations.js': { lines: 97, branches: 91, functions: 98 },
  'knowledge-query.js': { lines: 100, branches: 100, functions: 100 },
  'knowledge-query-parse.js': { lines: 97, branches: 85, functions: 94 },
  'knowledge-query-sql.js': { lines: 90, branches: 80, functions: 98 },
  'knowledge-query-runtime.js': { lines: 86, branches: 65, functions: 88 },
  'knowledge-sqlite.js': { lines: 95, branches: 61, functions: 98 },
  'session-repair.js': { lines: 92, branches: 88, functions: 92 },
  'session-log-codec.js': { lines: 95, branches: 74, functions: 95 },
  'session-log-validation.js': { lines: 86, branches: 75, functions: 85 },
  'session-log-publish.js': { lines: 86, branches: 69, functions: 98 },
  'context-management.js': { lines: 95, branches: 75, functions: 94 },
  'context-topical-clear.js': { lines: 93, branches: 82, functions: 90 },
  'context-engine.js': { lines: 94, branches: 87, functions: 98 },
  'context-reset-plan.js': { lines: 97, branches: 93, functions: 98 },
  'ui-state.js': { lines: 97, branches: 87, functions: 98 },
  'local-engine.js': { lines: 100, branches: 100, functions: 100 },
  'local-engine-base.js': { lines: 91, branches: 66, functions: 88 },
  'local-engine-config.js': { lines: 96, branches: 93, functions: 94 },
  'local-engine-lock.js': { lines: 79, branches: 71, functions: 94 },
  'local-engine-runtime.js': { lines: 79, branches: 55, functions: 82 },
  'api-core.js': { lines: 90, branches: 66, functions: 91 },
  'mcp-token.js': { lines: 84, branches: 63, functions: 70 },
  'api-routes-memory.js': { lines: 93, branches: 78, functions: 98 },
  'api-routes-settings.js': { lines: 92, branches: 83, functions: 98 },
  'api-routes-state.js': { lines: 93, branches: 83, functions: 82 },
  'api-routes-skills.js': { lines: 96, branches: 85, functions: 89 },
  'api-routes-user.js': { lines: 95, branches: 80, functions: 98 },
  'external-api.js': { lines: 96, branches: 90, functions: 96 },
  'memory-import.js': { lines: 96, branches: 91, functions: 98 },
  'relation-discovery.js': { lines: 96, branches: 88, functions: 98 },
  'tools-ask.js': { lines: 96, branches: 90, functions: 96 },
  'tools-related.js': { lines: 95, branches: 86, functions: 84 },
  'tools-skill.js': { lines: 94, branches: 80, functions: 68 },
  'tools-repair.js': { lines: 96, branches: 91, functions: 96 },
  'tools-context.js': { lines: 92, branches: 78, functions: 74 },
  'tools-user.js': { lines: 95, branches: 91, functions: 81 },
  'work-state.js': { lines: 97, branches: 93, functions: 98 },
  'citations.js': { lines: 97, branches: 90, functions: 98 },
  'external.js': { lines: 97, branches: 93, functions: 98 },
  'export.js': { lines: 96, branches: 87, functions: 94 },
  'user-profile.js': { lines: 97, branches: 91, functions: 96 },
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
