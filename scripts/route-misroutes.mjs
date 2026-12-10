#!/usr/bin/env node
/**
 * Inspect the route-misroute journal.
 *
 * The agent writes a journal row only when the route can be shown to be
 * suspicious (local-first returned nothing, or RAG returned nothing and the
 * local arm answered). This CLI replays those queries through the current
 * router, so a rule change that would have fixed them is visible without
 * touching the regression table first.
 *
 *   node scripts/route-misroutes.mjs
 *   node scripts/route-misroutes.mjs --changed
 *   node scripts/route-misroutes.mjs --json
 *   node scripts/route-misroutes.mjs --fixture
 *   node scripts/route-misroutes.mjs --root=D:\ai\工作区\.ai-for-memory
 */
import path from 'node:path';

import { shouldPreferLocalQuery } from '../lib/query-understanding.js';
import { readRouteMisroutes, routeJournalPath } from '../lib/route-journal.js';

function argValue(name, fallback) {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

const root = path.resolve(argValue('root', process.env.AIM_MEMORY_ROOT
  || path.join(process.cwd(), '.ai-for-memory')));
const limit = Number(argValue('limit', '20'));
const limitValue = Number.isInteger(limit) && limit > 0 ? limit : 20;
const changedOnly = process.argv.includes('--changed');
const asJson = process.argv.includes('--json');
const asFixture = process.argv.includes('--fixture');

const rows = readRouteMisroutes(root, { limit: limitValue }).map((row) => {
  const currentRoute = shouldPreferLocalQuery(row.query) ? 'local' : 'rag';
  return {
    ...row,
    currentRoute,
    changed: currentRoute !== row.route,
  };
}).filter((row) => !changedOnly || row.changed);

if (asJson) {
  console.log(JSON.stringify({ root, journal: routeJournalPath(root), rows }, null, 2));
} else if (asFixture) {
  // Deliberately prints a candidate block rather than editing the test: a
  // journal row has an observed outcome, not a verified ground-truth kind.
  console.log('# paste into test/route-regression.test.mjs after verifying the answer');
  for (const row of rows) {
    console.log(`  { text: ${JSON.stringify(row.query)}, kind: '?', local: ${row.currentRoute === 'local'} },`);
  }
} else if (rows.length === 0) {
  console.log(`route journal is empty: ${routeJournalPath(root)}`);
} else {
  console.log(`route journal: ${routeJournalPath(root)} (${rows.length} shown)`);
  for (const row of rows) {
    const marker = row.changed ? 'CHANGED' : 'same';
    console.log(`${row.at}  ${row.route} -> ${row.currentRoute} [${marker}]  ${row.outcome}  ${row.query}`);
  }
}
