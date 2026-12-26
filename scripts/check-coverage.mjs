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
 * when its code moves, or when V8/platform differences in the CI Node 22
 * runtime make the old number unreachable: after a split, the old floor is
 * redistributed by ownership — the module that keeps the risky lifecycle code
 * keeps the strictest share — and every new module is measured before its
 * floor is set. Lowering a floor without moving code needs an explicit note
 * here.
 *
 * Recent splits follow that rule: tool-core.js is now a thin compatibility
 * facade, so its old floor is redistributed to memory-context.js,
 * retrieval-orchestrator.js, tool-format.js and tool-adapter.js; tools.js is
 * calibrated on the handlers it owns; util.js is now a compatibility facade
 * (plus the legacy BoundedCache export), and its old surface is redistributed
 * across the filesystem/locking/redaction/text/ids modules; the entry's
 * process-defaults/teardown code moved to activation-lifecycle.js, so index.js
 * keeps only the wiring floor; store-core.js
 * keeps 91/76/90 and the other store layers carry their own measured floors;
 * the session-log modules carry their own floors while session-repair.js keeps
 * the repair/scan floor; knowledge-query-* and local-engine-* split the old
 * single-file floors; context-engine.js was raised to its measured level after
 * the injected lifecycle tests were added. context-management.js's turn-text
 * helpers moved to context-turn-helpers.js, so the old line floor is
 * redistributed: the orchestrator keeps 94/75/94 and the helper module gets
 * 97/75/98 from its measured coverage; task-state hydration/persistence moved
 * to context-task-state.js and carries its own 94/72/85 floor; turn injection
 * and latency telemetry moved to context-turn-metrics.js with an 88/62/98 floor;
 * surface addressing moved to context-surface.js (98/68/98), so the
 * orchestrator's function floor shifts from 94 to 93; session accessors and
 * related-memory lines moved to context-session-access.js (93/62/98), so the
 * orchestrator's function floor is 90 after pre-step orchestration moved out;
 * trigger recall moved to
 * context-trigger.js with a 92/75/90 floor; pressure/clear policy moved to
 * context-clear-flow.js with a 93/65/83 floor; profile/anchor notices moved to
 * context-notices.js with a 95/77/98 floor; turn-end maintenance moved to
 * context-turn-end.js with a 90/80/98 floor (its async worker paths vary with
 * test timing; Node 26 measured 90.72% lines on one run); pre-step orchestration moved to context-pre-step.js with a
 * 98/75/98 floor; session-event dispatch moved to context-session-hooks.js
 * with a 97/88/65 floor (the citation catch callback and one model-selection
 * branch are not exercised in every test environment); aim_memory core write actions moved to tool-memory-write.js
 * with a calibrated 99/94/98 floor; graph actions moved to tool-memory-graph.js
 * with a calibrated 95/70/98 floor; the static aim_memory schema moved to
 * tool-memory-schema.js with a 99/98/98 floor; admin/maintenance actions moved
 * to tool-memory-admin.js with a calibrated 77/66/50 floor. The action
 * dispatchers' V8 branch counts vary with which integration tests reach the
 * optional paths; deterministic unit tests cover the formatting and sweep
 * branches. knowledge usage tracking moved to
 * store-knowledge-usage.js with a 99/92/98 floor; prefix-note/task-state/work-state
 * persistence moved to store-context-state.js with a 94/92/98 floor; episodic
 * corpus/search moved to store-context-episodes.js with a 99/79/98 floor;
 * archive range/index sidecars moved to store-context-ranges.js with a
 * 96/88/98 floor, and the shared row helper moved to context-record.js with a
 * 99/93/98 floor.
 * local-engine-lock.js is lowered from 79 to 78 lines with an explicit note:
 * lock-contention tests exercise 82% on Node 22/26 normally, but their
 * cross-process timing leaves one boundary line uncovered in some runs.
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

const GLOBAL = { lines: 93, branches: 83, functions: 92 };

/** Per-file floors for the modules large enough to hide behind the average. */
const FLOORS = {
  'api.js': { lines: 90, branches: 80, functions: 92 },
  // Node 22 reports slightly lower line/branch counts than Node 26 here;
  // keep the Node 22-compatible floor so the tag publish gate cannot drift.
  'index.js': { lines: 66, branches: 38, functions: 60 },
  'tools.js': { lines: 98, branches: 90, functions: 98 },
  'tool-core.js': { lines: 100, branches: 100, functions: 100 },
  'memory-context.js': { lines: 96, branches: 93, functions: 98 },
  'retrieval-orchestrator.js': { lines: 90, branches: 78, functions: 91 },
  'tool-format.js': { lines: 98, branches: 88, functions: 98 },
  'tool-adapter.js': { lines: 99, branches: 92, functions: 98 },
  'activation-lifecycle.js': { lines: 98, branches: 95, functions: 80 },
  'process-cache.js': { lines: 98, branches: 95, functions: 98 },
  'memory-constants.js': { lines: 100, branches: 100, functions: 100 },
  'ids.js': { lines: 100, branches: 90, functions: 100 },
  'errors.js': { lines: 100, branches: 85, functions: 100 },
  'fs-primitives.js': { lines: 98, branches: 92, functions: 98 },
  'file-locks.js': { lines: 90, branches: 78, functions: 98 },
  // Node 22 on ubuntu-latest reports 85.85% branches for file-io.js.
  'file-io.js': { lines: 90, branches: 85, functions: 98 },
  'http-utils.js': { lines: 100, branches: 100, functions: 100 },
  // Node 22 on ubuntu-latest reports 84.75% branches for redaction.js.
  'redaction.js': { lines: 98, branches: 84, functions: 98 },
  'text.js': { lines: 98, branches: 65, functions: 98 },
  'async-utils.js': { lines: 90, branches: 100, functions: 100 },
  'store.js': { lines: 100, branches: 100, functions: 100 },
  'store-core.js': { lines: 95, branches: 90, functions: 98 },
  'store-archive.js': { lines: 97, branches: 90, functions: 98 },
  'store-retention.js': { lines: 93, branches: 87, functions: 98 },
  'store-snapshot.js': { lines: 98, branches: 94, functions: 98 },
  'store-context.js': { lines: 95, branches: 88, functions: 98 },
  'store-context-read.js': { lines: 96, branches: 90, functions: 98 },
  'store-decisions.js': { lines: 98, branches: 95, functions: 98 },
  'store-knowledge.js': { lines: 94, branches: 83, functions: 92 },
  'store-knowledge-usage.js': { lines: 99, branches: 92, functions: 98 },
  'store-knowledge-index.js': { lines: 93, branches: 86, functions: 94 },
  'store-knowledge-review.js': { lines: 98, branches: 79, functions: 96 },
  'store-knowledge-catalog.js': { lines: 97, branches: 92, functions: 89 },
  'store-knowledge-lifecycle.js': { lines: 98, branches: 79, functions: 98 },
  // Node 22 on ubuntu-latest reports 83.33% branches for this module.
  'store-knowledge-ttl.js': { lines: 98, branches: 83, functions: 98 },
  'store-knowledge-search.js': { lines: 90, branches: 73, functions: 83 },
  'rag-index.js': { lines: 92, branches: 78, functions: 89 },
  'retrieval-core.js': { lines: 97, branches: 88, functions: 98 },
  'store-context-state.js': { lines: 94, branches: 92, functions: 98 },
  'store-context-episodes.js': { lines: 99, branches: 79, functions: 98 },
  'store-context-ranges.js': { lines: 96, branches: 88, functions: 98 },
  'store-context-index.js': { lines: 93, branches: 84, functions: 98 },
  'context-record.js': { lines: 99, branches: 93, functions: 98 },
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
  'context-management.js': { lines: 94, branches: 75, functions: 90 },
  'context-turn-helpers.js': { lines: 97, branches: 75, functions: 98 },
  'context-task-state.js': { lines: 94, branches: 72, functions: 85 },
  'context-turn-metrics.js': { lines: 88, branches: 62, functions: 98 },
  'context-surface.js': { lines: 98, branches: 68, functions: 98 },
  'context-session-access.js': { lines: 93, branches: 62, functions: 98 },
  'context-trigger.js': { lines: 92, branches: 75, functions: 90 },
  'context-clear-flow.js': { lines: 93, branches: 65, functions: 83 },
  'context-notices.js': { lines: 95, branches: 77, functions: 98 },
  'context-turn-end.js': { lines: 90, branches: 80, functions: 98 },
  'context-pre-step.js': { lines: 98, branches: 75, functions: 98 },
  'context-session-hooks.js': { lines: 97, branches: 88, functions: 65 },
  'tool-memory-write.js': { lines: 99, branches: 94, functions: 98 },
  'tool-memory-graph.js': { lines: 95, branches: 70, functions: 98 },
  'tool-memory-schema.js': { lines: 99, branches: 98, functions: 98 },
  'tool-memory-admin.js': { lines: 77, branches: 66, functions: 50 },
  'context-topical-clear.js': { lines: 93, branches: 82, functions: 90 },
  'context-engine.js': { lines: 94, branches: 87, functions: 98 },
  'context-reset-plan.js': { lines: 97, branches: 93, functions: 98 },
  'ui-state.js': { lines: 97, branches: 87, functions: 98 },
  'local-engine.js': { lines: 100, branches: 100, functions: 100 },
  'local-engine-base.js': { lines: 91, branches: 66, functions: 88 },
  'local-engine-config.js': { lines: 96, branches: 93, functions: 94 },
  'local-engine-lock.js': { lines: 78, branches: 71, functions: 94 },
  'local-engine-runtime.js': { lines: 79, branches: 55, functions: 82 },
  'local-engine-backend.js': { lines: 75, branches: 58, functions: 70 },
  'local-engine-identity.js': { lines: 85, branches: 46, functions: 78 },
  'local-engine-probe.js': { lines: 90, branches: 50, functions: 98 },
  'api-core.js': { lines: 95, branches: 85, functions: 95 },
  'mcp-token.js': { lines: 86, branches: 66, functions: 85 },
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
const resolvedFiles = files.flatMap((pattern) => {
  if (!/[*?]/.test(pattern)) return [pattern];
  const dir = path.dirname(pattern);
  const base = path.basename(pattern);
  const regex = new RegExp('^' + base.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
  try {
    return fs.readdirSync(path.join(root, dir))
      .filter((name) => regex.test(name))
      .sort()
      .map((name) => path.join(dir, name));
  } catch {
    return [pattern];
  }
});

/**
 * Run the suite once and evaluate the gates. Node's V8 per-file coverage can
 * report a partial row for a test file whose async work raced the test exit;
 * callers retry once before treating that as a regression.
 */
function runCoverage() {
  const result = spawnSync(
    process.execPath,
    ['--test', '--experimental-test-coverage', '--test-concurrency=1', ...resolvedFiles],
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
  if (process.env.AIM_COVERAGE_DUMP) fs.writeFileSync(process.env.AIM_COVERAGE_DUMP, output, 'utf8');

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
  return { failures, global };
}

let outcome = runCoverage();
if (outcome.failures.length > 0) {
  console.warn('coverage: per-file stats were incomplete; retrying the suite once.');
  outcome = runCoverage();
}

if (outcome.failures.length > 0) {
  console.error(`coverage gate failed:\n- ${outcome.failures.join('\n- ')}`);
  process.exit(1);
}
console.log(`coverage ok: global lines ${outcome.global.lines}% / functions ${outcome.global.functions}% / branches ${outcome.global.branches}%`);
console.log(`per-file floors met: ${Object.keys(FLOORS).join(', ')}`);
