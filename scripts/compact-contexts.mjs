#!/usr/bin/env node
/**
 * Shrink already-written context archives whose `raw_events` predate the size
 * cap. New archives are capped at write time by store-context.js; this one-off
 * tool brings old files down to the same shape.
 *
 * Restoring an archive only ever renders the newest slice (`maxChars` budget),
 * so events beyond the keep window were never reachable through
 * `aim_context restore`; `turns`, `text` and the archive chunks stay intact.
 *
 * Defaults to a dry run. Pass --apply to rewrite files.
 *
 *   node scripts/compact-contexts.mjs --root <root> [--keep 524288] [--min 2097152] [--apply]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fitRawEvents } from '../lib/context.js';
import { writeJson } from '../lib/util.js';

const args = process.argv.slice(2);
function argValue(name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
}

const root = argValue('--root', '');
if (root === '') {
  console.error('usage: node scripts/compact-contexts.mjs --root <memory-root> [--keep 524288] [--min 2097152] [--apply]');
  process.exit(2);
}
const keepBytes = Number.parseInt(argValue('--keep', '524288'), 10);
const minBytes = Number.parseInt(argValue('--min', '2097152'), 10);
const apply = args.includes('--apply');
if (!Number.isInteger(keepBytes) || keepBytes < 65536 || !Number.isInteger(minBytes)) {
  console.error('invalid --keep/--min');
  process.exit(2);
}

const sessionsDir = path.join(root, 'sessions');
const rows = [];
for (const sessionId of fs.existsSync(sessionsDir) ? fs.readdirSync(sessionsDir) : []) {
  const contextsDir = path.join(sessionsDir, sessionId, 'contexts');
  if (!fs.existsSync(contextsDir)) continue;
  for (const file of fs.readdirSync(contextsDir)) {
    if (!file.endsWith('.json')) continue;
    const full = path.join(contextsDir, file);
    const stat = fs.statSync(full);
    if (stat.size < minBytes) continue;
    rows.push({ sessionId, full, size: stat.size });
  }
}
rows.sort((a, b) => b.size - a.size);

let totalBefore = 0;
let totalAfter = 0;
let changed = 0;
let failed = 0;
for (const row of rows) {
  totalBefore += row.size;
  try {
    const data = JSON.parse(fs.readFileSync(row.full, 'utf8'));
    const before = Array.isArray(data.raw_events) ? data.raw_events.length : 0;
    if (before === 0) {
      totalAfter += row.size;
      console.log(`keep ${row.size} ${row.full} (no raw_events)`);
      continue;
    }
    const fitted = fitRawEvents(data.raw_events, keepBytes);
    if (!Array.isArray(fitted) || fitted.length === 0) {
      totalAfter += row.size;
      console.log(`keep ${row.size} ${row.full} (budget too small; refusing to drop all events)`);
      continue;
    }
    data.raw_events = fitted;
    const encoded = `${JSON.stringify(data, null, 2)}\n`;
    const afterBytes = Buffer.byteLength(encoded, 'utf8');
    if (afterBytes >= row.size - 1024) {
      totalAfter += row.size;
      console.log(`keep ${row.size} ${row.full} (within budget, ${before} events)`);
      continue;
    }
    totalAfter += afterBytes;
    changed += 1;
    console.log(`${apply ? 'rewrite' : 'would rewrite'} ${row.size} -> ${afterBytes} bytes, ${before} events ${row.full}`);
    if (apply) writeJson(row.full, data, { durable: false });
  } catch (error) {
    failed += 1;
    totalAfter += row.size;
    console.error(`FAILED ${row.full}: ${error?.message ?? error}`);
  }
}

console.log('');
console.log(`files >= ${minBytes}B: ${rows.length}, changed: ${changed}, failed: ${failed}`);
console.log(`bytes: ${totalBefore} -> ${totalAfter} (freed ${totalBefore - totalAfter})`);
if (!apply) console.log('dry run: pass --apply to rewrite');
