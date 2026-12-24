#!/usr/bin/env node
/**
 * Run the independent quality gates concurrently.
 *
 * lint, typecheck, metadata and docs read the same working tree and do not
 * mutate it, so serializing them only adds their wall-clock times together.
 * Output stays grouped per gate and a failure from one gate does not hide the
 * result of another.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const eslint = path.join(root, 'node_modules', 'eslint', 'bin', 'eslint.js');
const tsc = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');

/** @type {Array<{name: string, command: string, args: string[]}>} */
const tasks = [
  { name: 'lint', command: process.execPath, args: [eslint, '.'] },
  { name: 'typecheck', command: process.execPath, args: [tsc, '-p', 'tsconfig.json'] },
  { name: 'typecheck:client', command: process.execPath, args: [tsc, '-p', 'tsconfig.client.json'] },
  { name: 'typecheck:strict', command: process.execPath, args: ['scripts/check-implicit-any.mjs'] },
  { name: 'metadata', command: process.execPath, args: ['scripts/check-metadata.mjs'] },
  { name: 'docs', command: process.execPath, args: ['scripts/check-docs.mjs'] },
];

/** @param {{name: string, command: string, args: string[]}} task */
function run(task) {
  return new Promise((resolve) => {
    const child = spawn(task.command, task.args, {
      cwd: root,
      env: process.env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const collect = (chunk) => { output += chunk.toString(); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', (error) => resolve({ ...task, code: 1, output: `${output}${error.message}\n` }));
    child.on('close', (code) => resolve({ ...task, code: code ?? 1, output }));
  });
}

const results = await Promise.all(tasks.map(run));
let failed = false;
for (const result of results) {
  if (result.code === 0) {
    console.log(`check/${result.name}: ok`);
    continue;
  }
  failed = true;
  console.error(`check/${result.name}: FAILED (exit ${result.code})`);
  if (result.output.trim() !== '') console.error(result.output.trimEnd());
}
if (failed) process.exitCode = 1;
