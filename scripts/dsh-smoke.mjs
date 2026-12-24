#!/usr/bin/env node
/**
 * Real-DSH install smoke.
 *
 * This does not call a model. It installs this checkout as a bundle into a
 * throwaway DSH_HOME/profile with the actual `dsh` CLI, then asks DSH to compose
 * the profile (`--dump-config`). That catches manifest, patch, workspace and
 * package-resolution breaks that the in-process fake-host tests cannot see.
 *
 * Usage:
 *   node scripts/dsh-smoke.mjs
 *   DSH_BIN=/path/to/dsh node scripts/dsh-smoke.mjs
 *   node scripts/dsh-smoke.mjs --keep
 *
 * CI installs @deepseek-ai/dsh first; local runs use the `dsh` on PATH.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const keep = process.argv.includes('--keep');
const dshBin = process.env.DSH_BIN
  || (process.platform === 'win32' ? 'dsh.cmd' : 'dsh');

class SmokeError extends Error {
  constructor(message, result) {
    super(message);
    this.result = result;
  }
}

function fail(message, result) {
  throw new SmokeError(message, result);
}

function quoteArg(arg) {
  if (/\s|["&|<>^()]/.test(arg)) return `"${arg.replace(/"/g, '""')}"`;
  return arg;
}

function runDsh(args, env) {
  const options = {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  };
  if (process.platform !== 'win32') return spawnSync(dshBin, args, options);
  // .cmd files need cmd.exe on Windows. Passing one pre-quoted command string
  // (instead of args + shell:true) also avoids Node's unsafe shell-args warning.
  const command = [dshBin, ...args].map(quoteArg).join(' ');
  return spawnSync(command, { ...options, shell: true });
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ai-for-memory-smoke-'));
const home = path.join(root, 'home');
fs.mkdirSync(home, { recursive: true });
const env = {
  ...process.env,
  DSH_HOME: home,
  NO_COLOR: '1',
  CI: '1',
};
// Never let an inherited profile redirect this isolated install.
delete env.DSH_PROFILE;
delete env.DSH_PROFILE_DIR;

try {
  const version = runDsh(['--version'], env);
  if (version.status !== 0) {
    fail(`cannot run the DSH CLI (${dshBin})`, version);
  }
  console.log(`dsh-smoke: DSH ${version.stdout.trim().split(/\r?\n/)[0] || 'unknown'}`);

  const add = runDsh(['plugin', '--profile', 'smoke', 'add', ROOT], env);
  if (add.status !== 0) {
    fail('installing the bundle into the isolated profile failed', add);
  }

  const installed = path.join(home, 'profiles', 'smoke', 'node_modules', 'dsh-ai-for-memory', 'package.json');
  if (!fs.existsSync(installed)) {
    fail(`the bundle was not installed at ${installed}`);
  }
  const installedVersion = JSON.parse(fs.readFileSync(installed, 'utf8')).version;
  if (installedVersion !== manifest.version) {
    fail(`installed bundle version ${String(installedVersion)} != checkout ${manifest.version}`);
  }

  const dump = runDsh(['--profile', 'smoke', '--dump-config'], env);
  if (dump.status !== 0) {
    fail('DSH could not compose the isolated profile', dump);
  }
  if (!/^\s*- id: ai-for-memory\s*$/m.test(dump.stdout)
    || !/^\s*name: dsh-ai-for-memory\s*$/m.test(dump.stdout)) {
    fail('the composed profile does not contain the ai-for-memory plugin row', dump);
  }
  console.log(`dsh-smoke: installed ${manifest.name}@${installedVersion} and composed the plugin row`);
} catch (error) {
  if (!(error instanceof SmokeError)) throw error;
  console.error(`dsh-smoke: ${error.message}`);
  const result = error.result;
  if (result) {
    if (result.stdout) console.error(result.stdout.trimEnd());
    if (result.stderr) console.error(result.stderr.trimEnd());
    if (result.error) console.error(result.error.message);
  }
  process.exitCode = 1;
} finally {
  if (keep) {
    console.log(`dsh-smoke: kept ${root}`);
  } else {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      console.warn(`dsh-smoke: could not remove ${root}: ${error.message}`);
    }
  }
}
