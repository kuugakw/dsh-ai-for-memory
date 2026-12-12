#!/usr/bin/env node
/**
 * Collapse redundant context archives that cover the same turn range.
 *
 * Older versions of the auto-pressure reset fired once per step, so one long
 * turn could leave hundreds of archives for the same `turn_from`/`turn_to`
 * window (observed: 1105 copies of turns 1-1, 62 MB in a single session).
 * They differ only in how much of the window had been rendered at the time;
 * the largest copy is the most complete one, so the rest are pure duplication.
 *
 * Safe by construction:
 *   - only files named `context_YYYYMMDD_HHMMSS_hash.json` are touched;
 *   - archives whose range cannot be parsed are never deleted;
 *   - archives referenced by `context-ranges.json` are never deleted;
 *   - every deletion is appended to a manifest before the file is removed;
 *   - the default mode is a dry run.
 *
 * Usage:
 *   node scripts/dedupe-contexts.mjs [root] [--apply]
 */

import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const rootArg = args.find((a) => !a.startsWith('--'));
const root = path.resolve(rootArg ?? process.env.DSH_AI_MEMORY_ROOT ?? path.join(process.cwd(), '.ai-for-memory'));
const NAME_RE = /^context_\d{8}_\d{6}_[0-9a-z]+\.json$/i;

const sessionsDir = path.join(root, 'sessions');
if (!fs.existsSync(sessionsDir)) {
  console.error(`no sessions directory under ${root}`);
  process.exit(2);
}

/** @param {string} file */
function header(file) {
  // The header is kept at the top of the file; 8 KiB is enough even when a
  // large `text` field follows immediately.
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(8192);
    const read = fs.readSync(fd, buf, 0, buf.length, 0);
    const head = buf.subarray(0, read).toString('utf8');
    const from = /\b"?turn_?from"?\s*:\s*(-?\d+)/i.exec(head)?.[1];
    const to = /\b"?turn_?to"?\s*:\s*(-?\d+)/i.exec(head)?.[1];
    return { from: from ? Number(from) : null, to: to ? Number(to) : null };
  } finally {
    fs.closeSync(fd);
  }
}

const referenced = new Set();
const rangesFiles = [path.join(root, 'context-ranges.json')];
const rangesShardDir = path.join(root, 'context-ranges.d');
if (fs.existsSync(rangesShardDir)) {
  for (const name of fs.readdirSync(rangesShardDir)) {
    if (name.endsWith('.json')) rangesFiles.push(path.join(rangesShardDir, name));
  }
}
for (const rangesFile of rangesFiles) {
  if (!fs.existsSync(rangesFile)) continue;
  try {
    const raw = JSON.parse(fs.readFileSync(rangesFile, 'utf8'));
    for (const entry of Object.values(raw)) {
      // `context_id` is what `saveContext` writes into the range index; the
      // `ids`/`files` shapes are tolerated for hand-written indexes.
      const id = typeof entry?.context_id === 'string' ? entry.context_id : null;
      if (id !== null) referenced.add(path.basename(id, '.json'));
      for (const other of (entry?.ids ?? entry?.files ?? [])) {
        if (typeof other === 'string') referenced.add(path.basename(other, '.json'));
      }
    }
  } catch {
    console.error(`${rangesFile} unreadable; refusing to delete anything it might reference`);
    process.exit(2);
  }
}

const groups = new Map();
let scanned = 0;
let totalBytes = 0;
for (const sid of fs.readdirSync(sessionsDir)) {
  const dir = path.join(sessionsDir, sid, 'contexts');
  if (!fs.existsSync(dir)) continue;
  for (const name of fs.readdirSync(dir)) {
    if (!NAME_RE.test(name)) continue;
    const file = path.join(dir, name);
    const size = fs.statSync(file).size;
    scanned += 1;
    totalBytes += size;
    const { from, to } = header(file);
    if (from === null || to === null) continue;
    const key = `${sid}\u0000${from}\u0000${to}`;
    const group = groups.get(key) ?? { sid, from, to, files: [] };
    group.files.push({ file, name, size, mtimeMs: fs.statSync(file).mtimeMs });
    groups.set(key, group);
  }
}

const doomed = [];
const plan = [];
for (const group of groups.values()) {
  if (group.files.length < 2) continue;
  group.files.sort((a, b) => b.size - a.size || b.mtimeMs - a.mtimeMs);
  // Keep the copy the range index points at when there is one: a later reset
  // updates that file in place, and deleting it would leave the index dangling
  // until the next save. Otherwise the largest copy is the most complete.
  const pinned = group.files.find((f) => referenced.has(f.name));
  const keeper = pinned ?? group.files[0];
  const drop = group.files.filter((f) => f !== keeper && !referenced.has(f.name));
  if (drop.length === 0) continue;
  let bytes = 0;
  for (const f of drop) {
    bytes += f.size;
    doomed.push(f);
  }
  plan.push({ ...group, keeper, drop: drop.length, bytes });
}

plan.sort((a, b) => b.bytes - a.bytes);
const reclaim = doomed.reduce((sum, f) => sum + f.size, 0);

console.log(`root: ${root}`);
console.log(`scanned ${scanned} archives, ${(totalBytes / 1048576).toFixed(1)} MB`);
console.log(`groups with duplicates: ${plan.length}`);
console.log(`would drop ${doomed.length} archives, reclaim ${(reclaim / 1048576).toFixed(1)} MB`);
for (const row of plan.slice(0, 12)) {
  console.log(`  ${String(row.drop + 1).padStart(5)}x turns ${row.from}-${row.to}  keep ${(row.keeper.size / 1024).toFixed(0)}K  ` +
    `reclaim ${(row.bytes / 1048576).toFixed(1)}M  ${row.sid}`);
}
if (plan.length > 12) console.log(`  … ${plan.length - 12} more groups`);

if (!apply) {
  console.log('\ndry run — rerun with --apply to delete');
  process.exit(0);
}

const manifest = path.join(root, `dedupe-manifest-${new Date().toISOString().replace(/[:.]/g, '')}.jsonl`);
const lines = doomed.map((f) => JSON.stringify({ at: new Date().toISOString(), file: f.file, size: f.size }));
fs.writeFileSync(manifest, `${lines.join('\n')}\n`, 'utf8');

let removed = 0;
let freed = 0;
for (const f of doomed) {
  try {
    fs.unlinkSync(f.file);
    removed += 1;
    freed += f.size;
  } catch (error) {
    console.error(`failed to delete ${f.file}: ${error.message}`);
  }
}
console.log(`\ndeleted ${removed} archives, freed ${(freed / 1048576).toFixed(1)} MB`);
console.log(`manifest: ${manifest}`);
