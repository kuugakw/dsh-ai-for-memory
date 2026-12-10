/**
 * Local engine lock and discovery: lock files, process adoption and restore.
 *
 * Split out of local-engine.js; the public API stays re-exported there.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { defaultModelRoots } from './model-paths.js';
import { errorMessage } from './util.js';
import { clean, sameRealPath, pidAlive, modelNamesFromProps, buildInfoFromProps, parseLlamaServerCommandLine, listLlamaServerProcesses, engineStatus, engines, engineState } from './local-engine-base.js';
import { DEFAULT_MODELS_ROOT, ENGINE_OWNER, lockOwnedByThisProfile, isCurrentDshChild, isCurrentDshChildPid, localEngineKind, resolveModel, commandLine, modelFingerprint, sameFingerprint } from './local-engine-config.js';

/** Legacy single-file journal; new installs use a directory with one file per model. */
const ENGINE_LOCK_FILE = '.engine.lock';

const ENGINE_LOCK_VERSION = 1;

/** @param {any} state */
export function staleEngineResult(state) {
  state.stale = true;
  return {
    ok: false,
    stale: true,
    error: '模型配置已变更（model.json 或 GGUF 的 mtime/size 不一致）；请先停止当前引擎，再重新启动以应用新配置',
    engine: { ...engineStatus(state), stale: true },
  };
}

/** @param {any} modelsRoot */
function engineLockPath(modelsRoot) {
  return path.join(path.resolve(modelsRoot || DEFAULT_MODELS_ROOT), ENGINE_LOCK_FILE);
}

/** @param {any} row */
function validLockRow(row) {
  return row && typeof row === 'object'
    && typeof row.id === 'string' && row.id !== ''
    && Number.isInteger(row.port) && row.port > 0
    && typeof row.modelPath === 'string' && row.modelPath !== '';
}

/** @param {any} data */
function parseLockRows(data) {
  const rows = Array.isArray(data) ? data : data?.engines;
  return Array.isArray(rows) ? rows.filter(validLockRow) : [];
}

/** @param {string} file */
function readLegacyLock(file) {
  try {
    return parseLockRows(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return [];
  }
}

/** One stable file per (profile, model) so two profiles never overwrite each other. @param {any} id */
function lockFileName(id) {
  const digest = createHash('sha256').update(`${ENGINE_OWNER}\0${String(id)}`).digest('hex').slice(0, 24);
  return `${digest}.json`;
}

/** The pre-0.5.28 name, kept only for reading/removing old journals. @param {any} id */
function legacyLockFileName(id) {
  const digest = createHash('sha256').update(String(id)).digest('hex').slice(0, 24);
  return `${digest}.json`;
}

/** @param {string} dir @param {any} row */
function writeLockFile(dir, row) {
  const file = path.join(dir, lockFileName(row.id));
  const payload = {
    version: ENGINE_LOCK_VERSION,
    updatedAt: new Date().toISOString(),
    engine: row,
  };
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    try {
      fs.renameSync(temp, file);
    } catch {
      fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      fs.rmSync(temp, { force: true });
    }
  } catch {
    // A read-only models directory must not prevent the engine from starting.
    try { fs.rmSync(temp, { force: true }); } catch { /* ignore */ }
  }
}

/**
 * Turn the old single-file journal into the per-model directory exactly once.
 *
 * The old file is renamed aside before the directory is created; a crashed
 * migration therefore leaves the complete old journal in the backup path
 * instead of deleting it. Concurrent migrators fall back to the directory the
 * winner created.
 */
/** @param {any} modelsRoot */
function ensureEngineLockDir(modelsRoot) {
  const dir = engineLockPath(modelsRoot);
  let stat;
  try { stat = fs.lstatSync(dir); } catch { stat = null; }
  if (stat?.isDirectory()) return dir;
  if (stat?.isFile()) {
    const rows = readLegacyLock(dir);
    const backup = `${dir}.legacy-${process.pid}-${Date.now()}`;
    try {
      fs.renameSync(dir, backup);
    } catch {
      // Another process may have already renamed the legacy file. Do not return
      // null here: creating the directory and writing our own row must still
      // work while that migration is in progress.
      try {
        if (fs.lstatSync(dir).isDirectory()) return dir;
      } catch { /* the path is currently between file and directory */ }
      try {
        fs.mkdirSync(dir, { recursive: true });
        return dir;
      } catch {
        return null;
      }
    }
    try {
      fs.mkdirSync(dir, { recursive: true });
      for (const row of rows) writeLockFile(dir, row);
      fs.rmSync(backup, { force: true });
      return dir;
    } catch {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.renameSync(backup, dir);
      } catch { /* keep the backup if even the restore fails */ }
      return null;
    }
  }
  try {
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    return null;
  }
}

/**
 * Read the per-model startup journal. Legacy single-file journals are accepted
 * read-only and migrated lazily by the next save/remove.
 */
/** @param {any} modelsRoot */
function readEngineLock(modelsRoot) {
  const dir = engineLockPath(modelsRoot);
  const byId = new Map();
  let stat;
  try { stat = fs.lstatSync(dir); } catch { stat = null; }
  if (stat?.isFile()) {
    for (const row of readLegacyLock(dir)) byId.set(row.id, row);
    return [...byId.values()];
  }
  if (!stat?.isDirectory()) return [];
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const data = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
        const row = validLockRow(data?.engine) ? data.engine : data;
        if (validLockRow(row)) byId.set(row.id, row);
      } catch {
        // A single malformed entry must not hide the other models.
      }
    }
  } catch {
    // An unreadable directory is equivalent to no journal.
  }
  return [...byId.values()];
}

/** @param {any} modelsRoot */
export function knownEngineBaseUrls(modelsRoot) {
  return readEngineLock(modelsRoot)
    .filter((row) => lockOwnedByThisProfile(row) !== false)
    .map((row) => (typeof row.baseUrl === 'string' ? row.baseUrl.trim() : ''))
    .filter((url) => url !== '');
}

/** @param {any} state */
export function lockRow(state) {
  return {
    id: state.id,
    kind: state.kind,
    owner: ENGINE_OWNER,
    pid: state.child?.pid ?? state.pid ?? null,
    port: state.port,
    model: state.model.model,
    modelPath: state.model.modelPath,
    baseUrl: state.baseUrl,
    command: state.command,
    startedAt: state.startedAt,
    fingerprint: state.fingerprint ?? null,
    ready: state.ready === true,
  };
}

/** @param {any} state */
export function saveEngineLock(state) {
  const dir = ensureEngineLockDir(state.model.modelsRoot);
  if (dir === null) return;
  writeLockFile(dir, lockRow(state));
}

/** @param {string} dir @param {any} id */
function readLockRow(dir, id) {
  const candidates = [lockFileName(id), legacyLockFileName(id)];
  for (const name of candidates) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      const row = validLockRow(data?.engine) ? data.engine : data;
      if (validLockRow(row)) return row;
    } catch { /* try the next name */ }
  }
  return null;
}

/** @param {any} left @param {any} right */
function sameLockIdentity(left, right) {
  if (!left || !right) return false;
  return left.id === right.id
    && left.owner === right.owner
    && left.pid === right.pid
    && left.port === right.port
    && left.modelPath === right.modelPath
    && left.startedAt === right.startedAt;
}

/** @param {any} stateOrRoot @param {any} [id] @param {any} [expected] */
export function removeEngineLock(stateOrRoot, id, expected) {
  const root = typeof stateOrRoot === 'string' ? stateOrRoot : stateOrRoot?.model?.modelsRoot;
  const key = typeof stateOrRoot === 'string' ? id : stateOrRoot?.id;
  if (!root || !key) return;
  const dir = ensureEngineLockDir(root);
  if (dir === null) return;
  const wanted = expected ?? (typeof stateOrRoot === 'object' ? lockRow(stateOrRoot) : null);
  // Conditional delete: another DSH process may have replaced this model's
  // lock with a newer process while we were probing/stopping the old one.
  if (wanted !== null) {
    const current = readLockRow(dir, key);
    if (!sameLockIdentity(current, wanted)) return;
  }
  try {
    fs.rmSync(path.join(dir, lockFileName(key)), { force: true });
    fs.rmSync(path.join(dir, legacyLockFileName(key)), { force: true });
  } catch { /* best effort */ }
}

/** Probe a lock entry; only a health + model match is adopted. @param {any} row */
export async function probeLockedEngine(row) {
  if (row.pid !== null && row.pid !== undefined && !pidAlive(row.pid)) return { ok: false, reason: 'process-dead' };
  const base = `http://127.0.0.1:${row.port}`;
  try {
    const health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) });
    if (!health.ok) return { ok: false, reason: `health-http-${health.status}` };
  } catch (error) {
    return { ok: false, reason: `health-${String(errorMessage(error))}` };
  }
  const names = [];
  let buildInfo = '';
  try {
    const props = await fetch(`${base}/props`, { signal: AbortSignal.timeout(2000) });
    if (props.ok) {
      const body = await props.json();
      names.push(...modelNamesFromProps(body));
      buildInfo = buildInfoFromProps(body);
    }
  } catch {
    // Older builds may not expose /props; /v1/models below is the fallback.
  }
  try {
    const listed = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(2000) });
    if (listed.ok) {
      const body = /** @type {any} */ (await listed.json());
      for (const item of Array.isArray(body?.data) ? body.data : []) {
        if (typeof item?.id === 'string') names.push(item.id);
      }
    }
  } catch {
    // No model catalog either.
  }
  const expected = [row.model, row.modelPath, path.basename(row.modelPath || '')].filter(Boolean);
  const matched = names.some((name) => expected.some((want) => want === name
    || path.basename(name) === want
    || sameRealPath(name, row.modelPath)));
  if (!matched) return { ok: false, reason: 'model-mismatch' };
  return { ok: true, names, buildInfo };
}

/**
 * A PID is not an identity: Windows and Unix can recycle it. Before an adopted
 * process may be signalled, prove that it is still the llama-server for this
 * model and port rather than whatever process inherited the old PID.
 */
/** @param {any} state */
async function processBelongsToState(state) {
  const pid = Number.isInteger(state?.pid) ? state.pid : 0;
  if (pid <= 0) return false;
  const rows = await listLlamaServerProcesses();
  const row = rows.find((candidate) => candidate?.pid === pid);
  if (!row) return false;
  const parsed = parseLlamaServerCommandLine(row.commandLine);
  if (!parsed) return false;
  const expectedPath = state.model?.modelPath;
  if (!expectedPath || !sameRealPath(parsed.modelPath, expectedPath)) return false;
  return parsed.port === state.port;
}

/**
 * A custom binary may not appear in the OS process table (our Windows query
 * only matches names beginning with llama-server), but a healthy engine with
 * the exact model on the recorded port is still safe to stop.
 */
/** @param {any} state */
export async function isVerifiedEngineProcess(state) {
  if (await processBelongsToState(state)) return true;
  // A custom binary may not appear in the process query. Only a record that
  // claims llama-server and still answers as the same model on its recorded
  // port may fall back; a recycled unrelated PID with no matching command is
  // never signalled.
  if (!/llama-server/i.test(String(state?.command ?? ''))) return false;
  try {
    return (await probeLockedEngine(lockRow(state))).ok;
  } catch {
    return false;
  }
}

/** Map an absolute model path back to `category/folder` (or `Loose/file.gguf`). @param {any} modelsRoot @param {any} modelPath */
export function modelIdFromPath(modelsRoot, modelPath) {
  const relative = path.relative(path.resolve(modelsRoot), path.resolve(modelPath));
  // `..cache` is a legal directory inside the root; only the parent entry
  // itself and `..` followed by a separator leave it.
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)) return null;
  const parts = relative.split(path.sep).filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.length === 1) return { id: `Loose/${parts[0]}`, category: 'Loose' };
  return { id: `${parts[0]}/${parts[1]}`, category: parts[0] };
}

/**
 * Recover plugin-owned llama-server processes whose lock file was lost (for
 * example by an older plugin build that deleted it after a failed health probe).
 *
 * Only a direct child of THIS DSH process is considered. A user-started
 * llama-server, or one owned by another DSH profile sharing the models
 * directory, has a different parent and must not be claimed, shown as
 * stoppable, or written into our journal.
 */
/** @param {any} modelsRoot */
async function discoverLiveEngines(modelsRoot) {
  const root = path.resolve(modelsRoot || DEFAULT_MODELS_ROOT);
  const rows = await listLlamaServerProcesses();
  for (const row of rows) {
    if (!row) continue;
    if (!isCurrentDshChild(row)) continue;
    const parsed = parseLlamaServerCommandLine(row.commandLine);
    if (!parsed) continue;
    const info = modelIdFromPath(root, parsed.modelPath);
    if (!info) continue;
    const known = engines.get(info.id);
    if (known && (known.ready === true || (Number.isInteger(known.pid) && pidAlive(known.pid)))) continue;
    const modelPath = path.resolve(parsed.modelPath);
    const resolved = resolveModel({ modelsRoot: root, modelId: info.id });
    const folder = info.id.split('/')[1] ?? '';
    const model = resolved.ok ? resolved.model : {
      id: info.id,
      category: info.category,
      folder,
      modelsRoot: root,
      kind: localEngineKind(info.category),
      modelDir: path.dirname(modelPath),
      manifestFile: '',
      binary: '',
      modelPath,
      model: path.basename(modelPath, path.extname(modelPath)),
      pooling: '',
      ctxSize: 0,
      extraArgs: [],
      data: {},
    };
    if (!sameRealPath(model.modelPath, modelPath)) {
      model.modelPath = modelPath;
      model.model = path.basename(modelPath, path.extname(modelPath));
      model.modelDir = path.dirname(modelPath);
    }
    const lock = {
      id: info.id,
      kind: model.kind,
      pid: row.pid,
      port: parsed.port,
      model: model.model,
      modelPath,
      baseUrl: `http://127.0.0.1:${parsed.port}`,
      command: row.commandLine,
      startedAt: '',
    };
    const probe = await probeLockedEngine(lock);
    /** @type {any} */
    const state = {
      id: info.id,
      kind: model.kind,
      model,
      port: parsed.port,
      baseUrl: lock.baseUrl,
      command: row.commandLine,
      child: null,
      pid: row.pid,
      adopted: true,
      fingerprint: modelFingerprint(model),
      stale: false,
      ready: probe.ok,
      starting: false,
      exited: false,
      buildInfo: probe.buildInfo ?? '',
      error: probe.ok ? '' : `llama-server 进程仍在运行（pid=${row.pid}），但接管探测失败：${probe.reason}；请先停止该进程。`,
      stdout: '',
      stderr: '',
      exitCode: null,
      exitSignal: null,
      startedAt: '',
      started: null,
    };
    engines.set(state.id, state);
    saveEngineLock(state);
  }
}

/** @param {any} modelsRoot @param {any} [options] */
async function adoptLockedEngines(modelsRoot, options = /** @type {any} */ ({})) {
  const root = path.resolve(modelsRoot || DEFAULT_MODELS_ROOT);
  const rows = readEngineLock(root);
  for (const row of rows) {
    // Shared models directories still contain another profile's journal. Do
    // not probe, adopt, rewrite or remove a row that belongs to that profile.
    const ownership = lockOwnedByThisProfile(row);
    if (ownership === false) continue;
    // A legacy row has no owner. Accept it only when the PID is a direct child
    // of this DSH process; a different profile or a user-started process is not.
    if (ownership === null && !(await isCurrentDshChildPid(row.pid))) continue;
    const already = engines.get(row.id);
    if (already?.ready === true) {
      // Repeated adoption (or the user root winning over the install root)
      // keeps the existing lock entry instead of dropping it.
      if (sameRealPath(already.model.modelsRoot, root)) saveEngineLock(already);
      continue;
    }
    const resolved = resolveModel({ modelsRoot: root, modelId: row.id });
    const category = row.id.split('/')[0];
    const folder = row.id.split('/')[1] ?? '';
    // A model.json edit may point at a new GGUF while the old process still
    // serves the previous one. Keep the old path so the process can be adopted
    // (and stopped/reclaimed); the start call will report stale.
    const model = resolved.ok ? resolved.model : {
      id: row.id,
      category,
      folder,
      modelsRoot: root,
      kind: row.kind || localEngineKind(category),
      modelDir: path.dirname(row.modelPath),
      manifestFile: '',
      binary: '',
      modelPath: row.modelPath,
      model: row.model,
      pooling: '',
      ctxSize: 0,
      extraArgs: [],
      data: {},
    };
    const pathMatches = sameRealPath(model.modelPath, row.modelPath);
    if (!pathMatches) {
      model.modelPath = row.modelPath;
      model.model = row.model;
      model.modelDir = path.dirname(row.modelPath);
    }
    const currentFingerprint = modelFingerprint(model);
    /** @type {any} */
    const state = {
      id: model.id,
      kind: model.kind,
      model,
      port: row.port,
      baseUrl: `http://127.0.0.1:${row.port}`,
      command: row.command || commandLine(model, row.port),
      child: null,
      pid: row.pid ?? null,
      adopted: true,
      // Keep the fingerprint from the process's original start. A changed
      // model.json/GGUF makes the first start call report stale.
      fingerprint: row.fingerprint ?? currentFingerprint,
      stale: !pathMatches || (row.fingerprint ? !sameFingerprint(row.fingerprint, currentFingerprint) : false),
      ready: false,
      starting: false,
      exited: false,
      error: '',
      stdout: '',
      stderr: '',
      exitCode: null,
      exitSignal: null,
      startedAt: row.startedAt || '',
      started: null,
    };
    const probe = await probeLockedEngine(row);
    if (!probe.ok) {
      // A failed probe is not proof that the process is gone. A slow model
      // load, a transient /health error or a model-name mismatch used to delete
      // the lock, orphaning a live 1.5 GB server with no UI entry. Keep the
      // journal only when the PID still points at this model's llama-server;
      // a recycled PID must not become a stoppable entry in the panel.
      if (!Number.isInteger(row.pid) || !pidAlive(row.pid)
        || !(await processBelongsToState(state))) {
        removeEngineLock(root, row.id, row);
        continue;
      }
      state.error = `llama-server 进程仍在运行（pid=${row.pid}），但接管探测失败：${probe.reason}；请先停止该进程。`;
      engines.set(state.id, state);
      saveEngineLock(state);
      continue;
    }
    state.ready = true;
    state.buildInfo = probe.buildInfo ?? state.buildInfo ?? '';
    engines.set(state.id, state);
    saveEngineLock(state);
  }
  if (options.scanProcesses === true) await discoverLiveEngines(root);
  return [...engines.values()].map(engineStatus);
}

/**
 * Adopt llama-server processes left by a previous plugin process (crash,
 * kill -9, DSH restart). Must run before the panel can start a new engine.
 */
export function restoreLocalEngines(input = /** @type {any} */ ({})) {
  const explicitRoot = clean(input.modelsRoot);
  const scanProcesses = input.scanProcesses === true;
  const roots = Array.isArray(input.modelsRoots)
    ? [...new Set(input.modelsRoots.filter((/** @type {any} */ root) => typeof root === 'string' && root.trim() !== '').map((/** @type {any} */ root) => path.resolve(root)))]
    : (explicitRoot === '' ? defaultModelRoots() : [path.resolve(explicitRoot)]);
  const run = async () => {
    const merged = new Map();
    for (const root of roots) {
      const rows = await adoptLockedEngines(root, { scanProcesses });
      for (const row of rows) {
        // User root wins when the same model id exists in both roots.
        if (!merged.has(row.id)) merged.set(row.id, row);
      }
    }
    return [...merged.values()];
  };
  const previous = engineState.adoptionPromise ?? Promise.resolve();
  const next = previous.then(run, run);
  engineState.adoptionPromise = next;
  return next.finally(() => {
    if (engineState.adoptionPromise === next) engineState.adoptionPromise = null;
  });
}

/** The panel state wait: an adopted engine must be counted before it renders. */
export async function waitForLocalAdoption() {
  if (engineState.adoptionPromise) await engineState.adoptionPromise;
}
