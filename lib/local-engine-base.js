/**
 * Local engine base: shared state, process utilities and status projections.
 *
 * Split out of local-engine.js; the public API stays re-exported there.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { errorCode } from './util.js';

/** @param {any} value */
export function clean(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : '';
}

/** @param {any} value @param {number} [fallback] */
export function integer(value, fallback = 0) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

/** Resolve a path and require it to stay inside the real base directory.
 * @param {string} base
 * @param {string} target
 */
export function realPathInside(base, target) {
  try {
    const realBase = fs.realpathSync.native(path.resolve(base));
    const realTarget = fs.realpathSync.native(path.resolve(target));
    const relative = path.relative(realBase, realTarget);
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  } catch {
    return false;
  }
}

/** @param {any} text */
/* eslint-disable no-control-regex -- startup logs may contain ANSI/control bytes */

export function sanitizeLogText(text) {
  return String(text ?? '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}
/* eslint-enable no-control-regex */

/** @param {any} left @param {any} right */
export function samePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || left === '' || right === '') return false;
  let a = left;
  let b = right;
  try { a = fs.realpathSync(a); } catch { /* keep the configured path */ }
  try { b = fs.realpathSync(b); } catch { /* keep the configured path */ }
  /** @param {any} value */
  const normalize = (value) => (process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value));
  return normalize(a) === normalize(b);
}

/** @param {any} pid */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return errorCode(error) === 'EPERM';
  }
}

/** @param {any} ms */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** @param {any} data */
export function modelNamesFromProps(data) {
  if (!data || typeof data !== 'object') return [];
  return [
    data.model_path,
    data.model_name,
    data.model,
    data.default_generation_settings?.model,
    data.default_generation_settings?.model_path,
  ].filter((value) => typeof value === 'string' && value.trim() !== '');
}

/** @param {any} data */
export function buildInfoFromProps(data) {
  if (!data || typeof data !== 'object') return '';
  return typeof data.build_info === 'string' ? data.build_info.trim() : '';
}

/** Split a command line (quoted paths included) into arguments. @param {string} commandLine */
function splitCommandLine(commandLine) {
  const args = [];
  let current = '';
  let quote = '';
  for (let index = 0; index < commandLine.length; index += 1) {
    const char = commandLine[index];
    if (quote !== '') {
      if (char === quote) {
        quote = '';
      } else if (char === '\\' && quote === '"'
        && (commandLine[index + 1] === '"' || commandLine[index + 1] === '\\')) {
        current += commandLine[index + 1];
        index += 1;
      } else {
        current += char;
      }
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (/\s/.test(char)) {
      if (current !== '') {
        args.push(current);
        current = '';
      }
    } else {
      current += char;
    }
  }
  if (current !== '') args.push(current);
  return args;
}

/**
 * Parse the command line of a llama-server process.
 *
 * @param {string} commandLine
 * @returns {{modelPath: string, port: number, args: string[]} | null}
 */
export function parseLlamaServerCommandLine(commandLine) {
  const args = splitCommandLine(String(commandLine ?? ''));
  const executable = (args[0] ?? '').split(/[\\/]/).pop()?.toLowerCase() ?? '';
  if (!executable.startsWith('llama-server')) return null;
  let modelPath = '';
  let port = 0;
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '-m' || arg === '--model') {
      modelPath = args[index + 1] ?? '';
      index += 1;
    } else if (arg.startsWith('--model=')) {
      modelPath = arg.slice('--model='.length);
    } else if (arg === '--port') {
      port = Number(args[index + 1]);
      index += 1;
    } else if (arg.startsWith('--port=')) {
      port = Number(arg.slice('--port='.length));
    }
  }
  if (modelPath === '' || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { modelPath, port, args };
}

/** Windows needs command-line details that tasklist cannot provide. */
function powershellExecutable() {
  const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const bundled = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(bundled) ? bundled : 'powershell.exe';
}

/** Enumerate llama-server processes; a failed enumeration is just an empty list. */
export async function listLlamaServerProcesses() {
  try {
    if (process.platform === 'win32') {
      const script = "Get-CimInstance Win32_Process -Filter \"Name LIKE 'llama-server%'\" | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress";
      const { stdout } = await execFileAsync(powershellExecutable(), [
        '-NoProfile', '-NonInteractive', '-Command', script,
      ], { windowsHide: true, timeout: 6000, maxBuffer: 1024 * 1024 });
      const parsed = JSON.parse(stdout || '[]');
      return (Array.isArray(parsed) ? parsed : [parsed]).map((row) => ({
        pid: Number(row?.ProcessId),
        ppid: Number(row?.ParentProcessId),
        commandLine: String(row?.CommandLine ?? ''),
      })).filter((row) => Number.isInteger(row.pid) && row.pid > 0 && row.commandLine !== '');
    }
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,ppid=,args='], {
      timeout: 6000,
      maxBuffer: 1024 * 1024,
    });
    return stdout.split(/\r?\n/).map((line) => {
      const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
      return match ? { pid: Number(match[1]), ppid: Number(match[2]), commandLine: match[3] } : null;
    }).filter(Boolean);
  } catch {
    return [];
  }
}

const execFileAsync = promisify(execFile);

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('无法分配本地端口'))));
    });
  });
}

/** @param {any} state */
export function engineStatus(state) {
  return {
    id: state.id,
    kind: state.kind,
    ready: state.ready === true,
    starting: state.starting === true,
    adopted: state.adopted === true,
    stale: state.stale === true,
    baseUrl: state.baseUrl,
    model: state.model.model,
    modelPath: state.model.modelPath,
    binary: state.model.binary,
    buildInfo: state.buildInfo ?? '',
    command: state.command,
    pid: state.child?.pid ?? state.pid ?? null,
    startedAt: state.startedAt ?? '',
    exitCode: state.exitCode,
    exitSignal: state.exitSignal,
    error: state.error,
    // The panel shows this tail verbatim when a start fails; it is also
    // available from the status route after the toast has gone.
    stderr: state.error ? sanitizeLogText((state.stderr || state.stdout || '').trim()) : '',
  };
}

/** Status of every engine this plugin has started, for the panel. */
export function localEngineStatus() {
  return [...engines.values()].map(engineStatus);
}

/**
 * Whether `ensureLocalEngines('turn')` may claim a running engine for the
 * current turn.
 *
 * The race this protects against: an idle release clears the claim set and then
 * awaits `stopLocalEngine`; a new turn that arrives meanwhile sees the engine
 * still `starting` (or `ready` because the release has not reached it yet).
 * Without a claim the release kills it and the turn runs without embedding and
 * rerank, silently falling back to BM25. `starting` is always claimable because
 * only this plugin spawns engines; `ready` is claimable only for engines this
 * plugin started, so a hand-started or adopted process survives the release.
 * @param {any} owned
 * @param {any} status
 */
export function turnMayClaimEngine(owned, status) {
  if (!status) return false;
  if (status.starting === true) return true;
  return status.ready === true && owned?.has?.(status.id) === true;
}

/**
 * Whether an idle release may still stop `id`.
 *
 * A turn that starts after the release was scheduled bumps the generation; a
 * fresh claim on `id` records that the turn will reuse the engine without a new
 * start. Either one wins over the release.
 * @param {{generation: any, currentGeneration: any, claimed: any, id: any}} release
 */
export function idleReleaseStillValid({ generation, currentGeneration, claimed, id }) {
  return generation === currentGeneration && claimed?.has?.(id) !== true;
}

/**
 * Why the lifecycle decided not to auto-start a runnable model, one entry per
 * model. Kept next to the engine status so `/state` and the panel can explain a
 * missing engine instead of leaving the user with a silent "nothing happened".
 *
 * @param {string} modelId
 * @param {{kind?: string, base?: string, dedicated?: boolean, reason?: string, [key: string]: any}} detail
 */
export function noteAutoStartSkip(modelId, detail = {}) {
  const id = clean(modelId);
  if (id === '') return;
  autoStartSkipNotes.set(id, {
    id,
    kind: String(detail.kind ?? ''),
    base: String(detail.base ?? ''),
    dedicated: detail.dedicated === true,
    reason: String(detail.reason ?? ''),
    at: new Date().toISOString(),
  });
}

/** Clear a recorded auto-start skip for one model. @param {any} modelId */
export function clearAutoStartSkip(modelId) {
  autoStartSkipNotes.delete(clean(modelId));
}

/** Auto-start skips currently recorded, for the panel. */
export function autoStartSkips() {
  return [...autoStartSkipNotes.values()];
}

/**
 * Kinds of local model that are runnable but have no ready engine of the same
 * kind. The panel turns a non-empty result into one reminder; it is not a
 * request to start anything, so nothing is spawned just because a model file
 * exists on disk.
 *
 * Model and engine kinds disagree on case: loose GGUFs report `Embedding` /
 * `Rerank`, category folders report `embedding` / `rerank`. Compare them
 * lower-cased or a running reranker will not cover a `Rerank` model.
 *
 * @param {{categories?: Array<{name: string, models?: any[]}>}} models
 * @param {any[]} [engines]
 * @returns {string[]} lower-cased `embedding` / `rerank` values, sorted.
 */
export function missingLocalEngineKinds(models, engines = []) {
  const runnable = new Set();
  for (const category of models?.categories ?? []) {
    for (const model of category?.models ?? []) {
      if (model?.runnable !== true) continue;
      // Only models that this plugin itself would launch count as "llama.cpp".
      if (model.engine !== '' && model.engine !== 'llama.cpp') continue;
      const kind = String(model.kind ?? '').toLowerCase();
      if (kind === 'embedding' || kind === 'rerank') runnable.add(kind);
    }
  }
  const ready = new Set((engines ?? [])
    .filter((engine) => engine?.ready === true)
    .map((engine) => String(engine.kind ?? '').toLowerCase()));
  return [...runnable].filter((kind) => !ready.has(kind)).sort();
}

/** @type {Map<string, any>} */
export const engines = new Map();

/**
 * Per-model start promise reserved before `freePort()` yields. `engines` has no
 * entry during dynamic port allocation, so two starts used to pass the checks
 * above, both await, and both spawn; the second `engines.set()` orphaned the
 * first live llama-server.
 */
export const startLocks = new Map();

/** Starts asked to stop before their first engine entry exists (freePort window). */
export const startCancellations = new Set();
// Why a runnable model was not auto-started (usually: a usable configured
// endpoint already serves this kind). Kept module-level so the panel route can
// read it without threading a callback through the lifecycle.

const autoStartSkipNotes = new Map();

/** Shared adoption promise; a plain object so every layer can reassign it. @type {{adoptionPromise: any}} */
export const engineState = { adoptionPromise: null };
