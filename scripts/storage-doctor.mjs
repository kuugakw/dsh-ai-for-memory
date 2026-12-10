#!/usr/bin/env node
/**
 * Run the storage self-diagnosis from a shell.
 *
 *   node scripts/storage-doctor.mjs
 *   node scripts/storage-doctor.mjs --root=D:\ai\工作区\.ai-for-memory
 *   node scripts/storage-doctor.mjs --json
 */
import path from 'node:path';

import { diagnoseStorage, formatStorageDiagnosis } from '../lib/storage-doctor.js';

function argValue(name, fallback) {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

const root = path.resolve(argValue('root', process.env.AIM_MEMORY_ROOT
  || path.join(process.cwd(), '.ai-for-memory')));
const maxFiles = Number(argValue('max-files', '5000'));
const report = diagnoseStorage(root, {
  maxFiles: Number.isInteger(maxFiles) && maxFiles > 0 ? maxFiles : 5000,
});

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(formatStorageDiagnosis(report));
}
process.exitCode = report.ok ? 0 : 1;
