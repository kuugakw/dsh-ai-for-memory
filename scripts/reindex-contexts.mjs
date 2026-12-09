#!/usr/bin/env node
/**
 * Warm the context sidecars from the archives already on disk.
 *
 * `saveContext` keeps `context-ranges.json` up to date, but a store that predates
 * that index rebuilds it on the first archive write — inside a pre-step reset.
 * On this machine 208 live archives hold 155 MB; a full body parse took tens of
 * seconds. This script builds the same index from archive *headers* only (8 KiB
 * per file), so the rebuild costs milliseconds and can be done before the plugin
 * is restarted.
 *
 * Safe: it only writes `<root>/context-ranges.json`; no archive is touched.
 *
 * Usage:
 *   node scripts/reindex-contexts.mjs [root]
 */

import path from 'node:path';
import { MemoryStore } from '../lib/store.js';

const rootArg = process.argv.slice(2).find((a) => !a.startsWith('--'));
const root = path.resolve(rootArg ?? process.env.DSH_AI_MEMORY_ROOT ?? path.join(process.cwd(), '.ai-for-memory'));

const store = new MemoryStore(root);
const started = Date.now();
const windows = store.rebuildContextRanges();
console.log(`root: ${root}`);
console.log(`warmed ${windows} context windows in ${Date.now() - started} ms`);
