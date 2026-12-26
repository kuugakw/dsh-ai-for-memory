/**
 * Local engine config: model resolution, extra-arg validation and launch fingerprints.
 *
 * Split out of local-engine.js; the public API stays re-exported there.
 */


import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { defaultModelRoots, installModelsDir } from './model-paths.js';
import { inferModelKind } from './model-kind.js';
import { readLooseMeta, writeLooseMeta } from './model-meta.js';
import { dshHome } from './fs-primitives.js';
import { errorMessage } from './errors.js';
import { clean, integer, listLlamaServerProcesses } from './local-engine-base.js';
import { realPathStrictlyInside } from './safe-path.js';

export const DEFAULT_MODELS_ROOT = installModelsDir();

const DEFAULT_STARTUP_TIMEOUT_MS = 120000;

/**
 * Process-wide fallback for models whose model.json has no `startupTimeoutMs`.
 * The plugin config (`engineStartupTimeoutMs`) sets it; per-model values from
 * model.json or the panel still win.
 */
let configuredStartupTimeoutMs = DEFAULT_STARTUP_TIMEOUT_MS;

/**
 * Default number of llama-server slots for embedding/rerank engines. Chat
 * engines keep one slot because their KV cache is the large one; embedding and
 * rerank inputs are small, and one slot serialized every concurrent search.
 * Four is enough for a hybrid search plus prefetch/RAG refreshes; users with
 * long rerank candidates can lower it to 2.
 */
let configuredParallelSlots = 4;

/**
 * Set the fallback startup timeout (milliseconds). Invalid values keep the
 * current fallback; the config layer clamps before calling this.
 * @param {number} ms
 * @returns {number} the previous value, for the caller's undo
 */
export function setEngineStartupTimeoutDefault(ms) {
  const previous = configuredStartupTimeoutMs;
  const value = Number(ms);
  if (Number.isFinite(value) && value >= 1000 && value <= 600000) configuredStartupTimeoutMs = Math.floor(value);
  return previous;
}

/**
 * Set the default llama-server slot count for embedding/rerank engines.
 * @param {number} slots
 * @returns {number} the previous value, for the caller's undo
 */
export function setEngineParallelSlotsDefault(slots) {
  const previous = configuredParallelSlots;
  const value = Number(slots);
  if (Number.isInteger(value) && value >= 1 && value <= 8) configuredParallelSlots = value;
  return previous;
}

/** Embedding inputs are small; rerank sends bounded candidates. 8192 KV is waste. */
export const DEFAULT_CTX_SIZE = 2048;

/** A chat engine actually generates text, so it needs a real context window. */
export const DEFAULT_CHAT_CTX_SIZE = 8192;

/** Keep enough of llama-server's own diagnostics to explain a failed start. */
export const STARTUP_LOG_LIMIT = 32000;

/**
 * A stable identity for this DSH profile. Two profiles may share a models
 * directory, so a lock or a process under that directory is not ours merely
 * because its model path is.
 */
export const ENGINE_OWNER = (() => {
  const profileDir = clean(process.env.DSH_PROFILE_DIR);
  const profile = clean(process.env.DSH_PROFILE);
  const identity = profileDir !== ''
    ? path.resolve(profileDir)
    : (profile !== '' ? `${dshHome()}#${profile}` : dshHome());
  return createHash('sha256').update(identity).digest('hex').slice(0, 24);
})();

/** A lock written by another profile must never be adopted, probed or removed. @param {any} row */
export function lockOwnedByThisProfile(row) {
  if (typeof row?.owner === 'string' && row.owner !== '') return row.owner === ENGINE_OWNER;
  return null; // Legacy row: ownership is not recorded, so it needs more proof.
}

/**
 * Discovery is only allowed to claim a child this DSH process actually spawned.
 * A user-started llama-server or another profile's process has a different
 * parent, even when it serves a GGUF under the same models root.
 * @param {any} row
 * @param {number} [pid]
 */
export function isCurrentDshChild(row, pid = process.pid) {
  return Number.isInteger(row?.ppid) && row.ppid === pid;
}

/** @param {any} pid */
export async function isCurrentDshChildPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const rows = await listLlamaServerProcesses();
  return rows.some((row) => row?.pid === pid && isCurrentDshChild(row));
}

/** @param {string} file */
function parseModelManifest(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: 'model.json 必须是对象' };
    return { data };
  } catch (error) {
    return { error: `model.json 无法解析：${String(errorMessage(error))}` };
  }
}

/** Find a GGUF file in the model folder (top-level first, then one level down). @param {string} modelDir @returns {string} */
export function findModelFile(modelDir) {
  let entries;
  try {
    entries = fs.readdirSync(modelDir, { withFileTypes: true });
  } catch {
    return '';
  }
  const direct = entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.gguf'))
    .map((entry) => path.join(modelDir, entry.name))
    .sort()[0];
  if (direct !== undefined) return direct;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const nested = findModelFile(path.join(modelDir, entry.name));
    if (nested !== '') return nested;
  }
  return '';
}

/** Which local-engine runtime a category maps to; empty means unsupported. @param {any} category @returns {string} */
export function localEngineKind(category) {
  const value = String(category ?? '').toLowerCase();
  if (value.includes('rerank')) return 'rerank';
  if (value.includes('embed')) return 'embedding';
  if (value.includes('chat') || value.includes('llm') || value.includes('instruct')) return 'chat';
  return '';
}

/** @param {string} binary @param {string} modelDir */
function engineBinaryProblem(binary, modelDir) {
  const base = path.basename(binary).toLowerCase();
  if (!base.startsWith('llama-server')) {
    let directory = false;
    try { directory = fs.statSync(binary).isDirectory(); } catch { /* not a path */ }
    if (directory) {
      return `binary 指向目录，但里面找不到 llama-server（或 llama-server.exe）：${binary}`;
    }
    return `binary 必须指向 llama-server（当前 ${path.basename(binary)}）；不接受任意可执行文件`;
  }
  if (!path.isAbsolute(binary) && /[\\/]/.test(binary)) {
    return 'binary 必须是 PATH 上的 llama-server 命令名，或模型目录之外的绝对路径';
  }
  if (path.isAbsolute(binary)) {
    let stat;
    try {
      stat = fs.lstatSync(binary);
    } catch {
      return `binary 不存在：${binary}`;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) return `binary 必须是普通文件：${binary}`;
    const relative = path.relative(path.resolve(modelDir), path.resolve(binary));
    if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
      return 'binary 不能来自模型目录（下载的模型包不能自带可执行文件）';
    }
  }
  return '';
}

/**
 * Accept either an executable or a llama.cpp build directory. A directory is
 * resolved to `llama-server.exe` / `llama-server` so the panel field can take
 * the folder users actually have (for example `C:\llama.cpp\build\bin`).
 *
 * @param {any} value
 * @returns {string}
 */
function configuredBinaryPath(value) {
  const text = clean(value);
  if (text === '') return '';
  try {
    if (!fs.statSync(text).isDirectory()) return text;
  } catch {
    return text;
  }
  for (const name of ['llama-server.exe', 'llama-server']) {
    const candidate = path.join(text, name);
    try {
      if (fs.lstatSync(candidate).isFile()) return candidate;
    } catch { /* try the next name */ }
  }
  return text;
}

/**
 * Resolve one model folder into everything needed to spawn llama-server.
 *
 * @param {{modelsRoot?: string, modelId: string, [key: string]: any}} input
 * @returns {any}
 */
export function resolveModel(input = /** @type {any} */ ({})) {
  const modelId = clean(input.modelId);
  const parts = modelId.split('/');
  if (parts.length !== 2 || parts.some((part) => part === '' || part === '.' || part === '..'
    || part.includes('\\'))) {
    return { ok: false, error: '模型 id 必须是「分类/文件夹」' };
  }
  const [category, folder] = parts;
  const explicitRoot = clean(input.modelsRoot);
  const roots = explicitRoot === '' ? defaultModelRoots() : [path.resolve(explicitRoot)];
  let root = '';
  let modelDir = '';
  let manifestFile = '';
  let data = /** @type {any} */ ({});
  let kind = '';
  let modelPath = '';
  let modelName = folder;
  if (category === 'Loose') {
    // A GGUF placed directly under models/ has no folder or model.json. Its
    // type comes from the filename, or from the sidecar the panel wrote when
    // the user explicitly marked it.
    if (folder === '' || folder !== path.basename(folder) || !folder.toLowerCase().endsWith('.gguf')) {
      return { ok: false, error: 'Loose 模型必须直接指向 models/ 下的一个 .gguf 文件' };
    }
    for (const candidate of roots) {
      const file = path.join(candidate, folder);
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
      const meta = readLooseMeta(candidate).files?.[folder] ?? {};
      const marked = ['Embedding', 'Rerank', 'Chat'].includes(meta.kind) ? meta.kind : '';
      kind = marked || inferModelKind(folder);
      if (kind === '' && input.allowUnclassified !== true) {
        return {
          ok: false,
          error: `无法从文件名判断 ${folder} 的类型；请在面板标记为 Embedding、Rerank 或 Chat，或把它放进 models/Embedding|Rerank|Chat 目录`,
        };
      }
      root = candidate;
      modelDir = candidate;
      modelPath = file;
      if (!realPathStrictlyInside(candidate, file)) {
        return { ok: false, error: 'Loose 模型文件的真实路径不能离开 models 目录（存在符号链接跳转）' };
      }
      data = meta;
      modelName = clean(meta.model) || path.basename(folder, path.extname(folder));
      break;
    }
    if (modelPath === '') {
      return { ok: false, error: `models/ 下找不到 ${folder}` };
    }
  } else {
    kind = localEngineKind(category);
    if (kind === '') {
      return {
        ok: false,
        error: `分类 ${category} 不是本地引擎支持的分类；目前只支持 Embedding、Rerank 和 Chat，Routing 等预留分类不能启动 llama-server`,
      };
    }
    for (const candidate of roots) {
      const dir = path.join(candidate, category, folder);
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        root = candidate;
        modelDir = dir;
        break;
      }
    }
    if (modelDir === '') {
      return {
        ok: false,
        error: `模型目录不存在：${roots.map((candidate) => path.join(candidate, category, folder)).join(' 或 ')}`,
      };
    }
    manifestFile = path.join(modelDir, 'model.json');
    const parsed = fs.existsSync(manifestFile) ? parseModelManifest(manifestFile) : { data: {} };
    if (parsed.error) return { ok: false, error: parsed.error };
    data = parsed.data ?? {};
    // A user can mark an existing Embedding folder as Rerank. Honour the
    // explicit `kind` written by updateModelConfig; otherwise the folder name
    // still decides.
    const declaredKind = clean(data.kind).toLowerCase();
    if (declaredKind === 'rerank') kind = 'rerank';
    else if (declaredKind === 'embedding') kind = 'embedding';
    else if (declaredKind === 'chat') kind = 'chat';
    const configuredModel = clean(data.modelPath ?? data.modelFile);
    if (configuredModel !== '' && (path.isAbsolute(configuredModel) || /^[\\/]/.test(configuredModel))) {
      return { ok: false, error: 'modelPath 必须是模型文件夹内的相对路径' };
    }
    modelPath = configuredModel === ''
      ? ''
      : path.resolve(modelDir, configuredModel);
    if (modelPath !== '') {
      const relative = path.relative(path.resolve(modelDir), modelPath);
      if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
        return { ok: false, error: 'modelPath 不能离开模型文件夹' };
      }
    }
    if (modelPath === '' || !fs.existsSync(modelPath)) {
      modelPath = findModelFile(modelDir);
    }
    if (modelPath === '' || !fs.existsSync(modelPath)) {
      return {
        ok: false,
        error: `models/${modelId} 中没有 .gguf 权重；请把 GGUF 放进该文件夹，或在 model.json 写 "modelPath"`,
      };
    }
    // Lexical containment is not enough: a symlink inside the model folder can
    // point outside it and feed llama-server an arbitrary host file.
    if (!realPathStrictlyInside(modelDir, modelPath)) {
      return { ok: false, error: 'modelPath 的真实路径不能离开模型文件夹（存在符号链接跳转）' };
    }
    modelName = clean(data.model) || folder;
  }

  const ctxSize = integer(data.ctxSize, kind === 'chat' ? DEFAULT_CHAT_CTX_SIZE : DEFAULT_CTX_SIZE);
  if (ctxSize < 256 || ctxSize > 131072) {
    return { ok: false, error: 'model.json 的 ctxSize 必须是 256~131072 的整数' };
  }
  const configuredPort = data.port === undefined ? 0 : Number(data.port);
  if (!Number.isInteger(configuredPort) || configuredPort < 0 || configuredPort > 65535) {
    return { ok: false, error: 'model.json 的 port 必须是 0~65535 的整数' };
  }
  const startupTimeoutMs = integer(data.startupTimeoutMs, configuredStartupTimeoutMs);
  if (startupTimeoutMs < 1000 || startupTimeoutMs > 600000) {
    return { ok: false, error: 'model.json 的 startupTimeoutMs 必须是 1000~600000 的整数' };
  }
  const pooling = clean(data.pooling);
  if (pooling !== '' && !['cls', 'mean', 'last', 'none', 'rank'].includes(pooling)) {
    return { ok: false, error: 'model.json 的 pooling 必须是 cls / mean / last / none / rank，或留空' };
  }

  const configuredBinary = configuredBinaryPath(data.binary ?? data.enginePath);
  let binary = configuredBinary;
  if (binary === '') {
    binary = configuredBinaryPath(input.defaultBinary ?? input.llamaServer)
      || clean(process.env.DSH_LLAMA_SERVER)
      || clean(process.env.LLAMA_SERVER)
      || 'llama-server';
  }
  // Docker mode launches the binary inside the user-prepared image, so a host
  // llama-server installation is not required. Local launches still enforce
  // the normal binary path/name checks.
  const binaryProblem = input.container === true ? '' : engineBinaryProblem(binary, modelDir);
  if (binaryProblem !== '') return { ok: false, error: binaryProblem };
  // A Docker launch always uses the image's entrypoint; the host
  // llama-server path is irrelevant to that container's model identity.
  // Keep the model fingerprint stable across unrelated host-binary changes.
  if (input.container === true) binary = 'llama-server';

  const extraArgs = canonicalizeExtraArgs(data.extraArgs);
  const extraArgsProblem = validateExtraArgs(extraArgs);
  if (extraArgsProblem) return { ok: false, error: extraArgsProblem };

  return {
    ok: true,
    model: {
      id: `${category}/${folder}`,
      category,
      folder,
      modelsRoot: root,
      kind,
      modelDir,
      manifestFile,
      binary,
      modelPath,
      model: modelName,
      pooling,
      ctxSize,
      port: configuredPort,
      startupTimeoutMs,
      extraArgs,
      data,
    },
  };
}

/**
 * Persist the small per-model launch knobs the panel is allowed to edit.
 * The running child is not touched; the UI asks the user to restart it.
 */
export function updateModelConfig(input = /** @type {any} */ ({})) {
  const resolved = resolveModel({ modelsRoot: input.modelsRoot, modelId: input.modelId, allowUnclassified: true });
  if (!resolved.ok) return resolved;
  const model = resolved.model;
  const data = { ...(model.data ?? {}) };
  if (input.kind !== undefined) {
    const kind = String(input.kind ?? '').trim();
    if (kind === '') delete data.kind;
    else if (kind !== 'Embedding' && kind !== 'Rerank' && kind !== 'Chat') {
      return { ok: false, error: 'kind 必须是 Embedding、Rerank、Chat，或留空使用目录/文件名推断' };
    } else {
      data.kind = kind;
    }
  }
  if (input.modelPath !== undefined) {
    const value = String(input.modelPath ?? '').trim();
    if (value.length > 1000) return { ok: false, error: 'modelPath 路径过长' };
    if (model.category === 'Loose') {
      if (value !== '' && value !== model.folder) {
        return { ok: false, error: 'Loose 模型的权重文件就是根目录下的 GGUF 文件，不能另行指定 modelPath' };
      }
    } else if (value === '') {
      delete data.modelPath;
      delete data.modelFile;
    } else {
      if (path.isAbsolute(value) || /^[\\/]/.test(value)) {
        return { ok: false, error: 'modelPath 必须是模型文件夹内的相对路径' };
      }
      const candidate = path.resolve(model.modelDir, value);
      const relative = path.relative(path.resolve(model.modelDir), candidate);
      if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
        return { ok: false, error: 'modelPath 不能离开模型文件夹' };
      }
      let stat;
      try { stat = fs.statSync(candidate); } catch { stat = null; }
      if (!stat?.isFile()) {
        return { ok: false, error: `modelPath 指向的文件不存在：${candidate}` };
      }
      if (!realPathStrictlyInside(model.modelDir, candidate)) {
        return { ok: false, error: 'modelPath 的真实路径不能离开模型文件夹（存在符号链接跳转）' };
      }
      data.modelPath = value;
      delete data.modelFile;
    }
  }
  if (input.ctxSize !== undefined) {
    const value = integer(input.ctxSize, 0);
    if (value < 256 || value > 131072) {
      return { ok: false, error: 'ctxSize 必须是 256~131072 的整数' };
    }
    data.ctxSize = value;
  }
  if (input.port !== undefined) {
    const value = integer(input.port, -1);
    if (value < 0 || value > 65535) return { ok: false, error: 'port 必须是 0~65535 的整数' };
    data.port = value;
  }
  if (input.pooling !== undefined) {
    const value = String(input.pooling ?? '').trim();
    if (value !== '' && !['cls', 'mean', 'last', 'none', 'rank'].includes(value)) {
      return { ok: false, error: 'pooling 必须是 cls / mean / last / none / rank，或留空' };
    }
    if (value === '') delete data.pooling;
    else data.pooling = value;
  }
  if (input.startupTimeoutMs !== undefined) {
    const value = integer(input.startupTimeoutMs, 0);
    if (value < 1000 || value > 600000) {
      return { ok: false, error: 'startupTimeoutMs 必须是 1000~600000 的整数' };
    }
    data.startupTimeoutMs = value;
  }
  if (input.binary !== undefined) {
    const value = String(input.binary ?? '').trim();
    if (value.length > 1000) return { ok: false, error: 'binary 路径过长' };
    if (value === '') delete data.binary;
    else data.binary = value;
  }
  if (input.extraArgs !== undefined) {
    const values = canonicalizeExtraArgs(input.extraArgs);
    if (values.length > 40 || values.some((value) => value.length > 500)) {
      return { ok: false, error: 'extraArgs 最多 40 项，每项不超过 500 字符' };
    }
    const extraArgsProblem = validateExtraArgs(values);
    if (extraArgsProblem) return { ok: false, error: extraArgsProblem };
    data.extraArgs = values;
  }
  try {
    if (model.category === 'Loose') {
      writeLooseMeta(model.modelsRoot, model.folder, data);
    } else {
      fs.writeFileSync(
        path.join(model.modelDir, 'model.json'),
        `${JSON.stringify(data, null, 2)}\n`,
        'utf8',
      );
    }
  } catch (error) {
    return { ok: false, error: `写入模型配置失败：${String(errorMessage(error))}` };
  }
  const resolvedKind = data.kind || (model.category === 'Loose'
    ? inferModelKind(model.folder)
    : localEngineKind(model.category));
  return {
    ok: true,
    model: model.id,
    kind: resolvedKind,
    modelPath: clean(data.modelPath) || model.modelPath,
    ctxSize: integer(data.ctxSize, String(resolvedKind).toLowerCase() === 'chat'
      ? DEFAULT_CHAT_CTX_SIZE
      : DEFAULT_CTX_SIZE),
    port: integer(data.port, 0),
    pooling: clean(data.pooling),
    startupTimeoutMs: integer(data.startupTimeoutMs, configuredStartupTimeoutMs),
    binary: clean(data.binary),
    extraArgs: Array.isArray(data.extraArgs) ? data.extraArgs : [],
  };
}

/**
 * `extraArgs` is a user-editable argv tail. A denylist of "dangerous" flags is
 * whack-a-mole: llama.cpp adds flags, aliases (`-ngl`, `-c`, ...) and `=value`
 * forms, and one missed name moves the engine off loopback or loads different
 * weights. Use an allowlist of tuning flags instead; every token must consume a
 * known flag and a bounded value, and no positional arguments are allowed.
 */
const EXTRA_ARG_ALIASES = Object.freeze({
  '-a': '--alias',
  '-t': '--threads',
  '-tb': '--threads-batch',
  '-ngl': '--n-gpu-layers',
  '-mg': '--main-gpu',
  '-ts': '--tensor-split',
  '-sm': '--split-mode',
  '-c': '--ctx-size',
  '-b': '--batch-size',
  '-ub': '--ubatch-size',
  '-np': '--parallel',
  '-fa': '--flash-attn',
  '-ctk': '--cache-type-k',
  '-ctv': '--cache-type-v',
  '-kvo': '--kv-offload',
  '-nkvo': '--no-kv-offload',
  '-nr': '--no-repack',
  '-to': '--timeout',
});

/**
 * Flags removed or renamed by newer llama.cpp. They are rewritten to the
 * current spelling before validation so an old model.json keeps working:
 * - `--mlock` became `--load-mode mlock`
 * - `--no-mmap` became `--load-mode none`
 *
 * @param {any[]} values
 * @returns {any[]}
 */
export function canonicalizeExtraArgs(values) {
  if (!Array.isArray(values)) return [];
  const out = [];
  for (const value of values) {
    const token = String(value ?? '').trim();
    if (token === '') continue;
    if (token === '--mlock') out.push('--load-mode', 'mlock');
    else if (token === '--no-mmap') out.push('--load-mode', 'none');
    else out.push(token);
  }
  return out;
}

const SAFE_EXTRA_ARGS = Object.freeze({
  '--threads': { type: 'int' },
  '--threads-batch': { type: 'int' },
  '--threads-http': { type: 'int' },
  '--n-gpu-layers': { type: 'int' },
  '--main-gpu': { type: 'int' },
  '--tensor-split': { type: 'string', pattern: /^\d+(\.\d+)?(,\d+(\.\d+)?)*$/ },
  '--split-mode': { type: 'enum', values: ['none', 'layer', 'row', 'tensor'] },
  '--ctx-size': { type: 'int' },
  '--batch-size': { type: 'int' },
  '--ubatch-size': { type: 'int' },
  '--parallel': { type: 'int' },
  '--timeout': { type: 'int' },
  '--sleep-idle-seconds': { type: 'int' },
  '--seed': { type: 'int' },
  '--temp': { type: 'float' },
  '--top-k': { type: 'int' },
  '--top-p': { type: 'float' },
  '--min-p': { type: 'float' },
  '--repeat-penalty': { type: 'float' },
  '--presence-penalty': { type: 'float' },
  '--frequency-penalty': { type: 'float' },
  '--mirostat': { type: 'int' },
  '--mirostat-lr': { type: 'float' },
  '--mirostat-ent': { type: 'float' },
  '--rope-freq-base': { type: 'float' },
  '--rope-freq-scale': { type: 'float' },
  '--yarn-orig-ctx': { type: 'int' },
  '--yarn-ext-factor': { type: 'float' },
  '--yarn-attn-factor': { type: 'float' },
  '--yarn-beta-slow': { type: 'float' },
  '--yarn-beta-fast': { type: 'float' },
  '--cache-type-k': { type: 'enum', values: ['f32', 'f16', 'bf16', 'f8_e4m3', 'q8_0', 'q4_0', 'q4_1', 'iq4_nl', 'q5_0', 'q5_1'] },
  '--cache-type-v': { type: 'enum', values: ['f32', 'f16', 'bf16', 'f8_e4m3', 'q8_0', 'q4_0', 'q4_1', 'iq4_nl', 'q5_0', 'q5_1'] },
  '--flash-attn': { type: 'optional-enum', values: ['on', 'off', 'auto', 'true', 'false'] },
  '--fit': { type: 'optional-enum', values: ['on', 'off'] },
  '--pooling': { type: 'enum', values: ['none', 'mean', 'cls', 'last', 'rank'] },
  '--alias': { type: 'string' },
  '--reasoning-format': { type: 'enum', values: ['none', 'deepseek', 'deepseek-legacy', 'auto'] },
  '--reasoning-budget': { type: 'int' },
  '--log-verbosity': { type: 'int' },
  '--load-mode': { type: 'enum', values: ['auto', 'none', 'mmap', 'mlock', 'mmap+mlock', 'dio'] },
  '--lazy-mode': { type: 'enum', values: ['on', 'auto', 'off'] },
  '--numa': { type: 'enum', values: ['distribute', 'isolate', 'numactl'] },
  '--mlock': { type: 'flag' },
  '--no-mmap': { type: 'flag' },
  '--swa-full': { type: 'flag' },
  '--no-host': { type: 'flag' },
  '--kv-offload': { type: 'flag' },
  '--no-kv-offload': { type: 'flag' },
  '--repack': { type: 'flag' },
  '--no-repack': { type: 'flag' },
  '--cont-batching': { type: 'flag' },
  '--no-cont-batching': { type: 'flag' },
  '--ui': { type: 'flag' },
  '--no-ui': { type: 'flag' },
  '--no-webui': { type: 'flag' },
  '--metrics': { type: 'flag' },
  '--slots': { type: 'flag' },
  '--no-slots': { type: 'flag' },
  '--jinja': { type: 'flag' },
  '--no-jinja': { type: 'flag' },
  '--verbose': { type: 'flag' },
  '--log-disable': { type: 'flag' },
  '--no-warmup': { type: 'flag' },
});

/** @param {any} rawName */
function extraArgSpec(rawName) {
  const name = String(rawName ?? '').toLowerCase();
  const canonical = /** @type {Record<string, string>} */ (EXTRA_ARG_ALIASES)[name] ?? name;
  const spec = /** @type {Record<string, any>} */ (SAFE_EXTRA_ARGS)[canonical];
  return spec ? { name: canonical, ...spec } : null;
}

/** @param {string} value */
function hasControlCharacter(value) {
  for (const char of value) {
    const code = char.codePointAt(0);
    if (code !== undefined && (code < 0x20 || code === 0x7f)) return true;
  }
  return false;
}

/** @param {any} spec @param {any} value */
function extraArgValueProblem(spec, value) {
  if (typeof value !== 'string' || value === '') return '缺少参数值';
  if (value.length > 200 || hasControlCharacter(value)) return '参数值过长或包含控制字符';
  if (spec.type === 'int' && !/^-?\d+$/.test(value)) return `${spec.name} 需要整数，收到「${value}」`;
  if (spec.type === 'float' && !Number.isFinite(Number(value))) {
    return `${spec.name} 需要数字，收到「${value}」`;
  }
  if (spec.type === 'enum' && !spec.values.includes(value.toLowerCase())) {
    return `${spec.name} 只接受 ${spec.values.join(' / ')}，收到「${value}」`;
  }
  if (spec.pattern && !spec.pattern.test(value)) return `${spec.name} 的值格式不对：「${value}」`;
  return '';
}

/** A token starts a new flag unless it is a bare value, or a negative number for a numeric flag. @param {any} spec @param {any} token */
function looksLikeExtraArgValue(spec, token) {
  if (typeof token !== 'string' || token === '') return false;
  if (!token.startsWith('-')) return true;
  return (spec.type === 'int' || spec.type === 'float') && /^-?\d+(\.\d+)?$/.test(token);
}

/**
 * Validate the argv tail. Returns '' when every token is a known tuning flag;
 * otherwise a message naming the first offending token. Kept as a pure function
 * so the panel save path, model.json load and buildServerArgs share one rule.
 * @param {any} values
 */
export function validateExtraArgs(values) {
  if (!Array.isArray(values)) return 'extraArgs 必须是字符串数组';
  for (let index = 0; index < values.length; index += 1) {
    const token = values[index];
    if (typeof token !== 'string' || token.trim() === '') return 'extraArgs 的每一项都必须是非空字符串';
    if (!token.startsWith('-')) {
      return `extraArgs 不接受位置参数「${token}」；只能使用白名单里的 llama-server 调参参数`;
    }
    const equals = token.indexOf('=');
    const rawName = equals === -1 ? token : token.slice(0, equals);
    const inline = equals === -1 ? null : token.slice(equals + 1);
    const spec = extraArgSpec(rawName);
    if (!spec) {
      return `extraArgs 不支持参数 ${rawName}；白名单只允许调参参数（如 --threads、--n-gpu-layers、--pooling），`
        + '网络绑定、端口、权重路径和密钥由插件管理';
    }
    if (spec.type === 'flag') {
      if (inline !== null) return `extraArgs 的 ${spec.name} 不接受值`;
      continue;
    }
    let value = inline;
    if (value === null && spec.type === 'optional-enum' && !looksLikeExtraArgValue(spec, values[index + 1])) {
      continue;
    }
    if (value === null) {
      if (!looksLikeExtraArgValue(spec, values[index + 1])) {
        return `extraArgs 的 ${spec.name} 缺少参数值`;
      }
      value = values[index + 1];
      index += 1;
    }
    const problem = extraArgValueProblem(spec, value);
    if (problem) return `extraArgs 的 ${spec.name} 不合法：${problem}`;
  }
  return '';
}

/** @param {any} model */
function defaultPooling(model) {
  const marker = `${model?.model ?? ''} ${model?.modelPath ?? ''}`.toLowerCase();
  // Qwen3-Embedding is trained with last-token pooling. cls collapses its
  // vectors (unrelated texts score ~0.99), which looks like a working server
  // until retrieval ranks garbage. Only the default changes: an explicit
  // model.json pooling value still wins.
  if (marker.includes('qwen3') && marker.includes('embedding')) return 'last';
  return 'cls';
}

/** Arguments used by llama-server; exported so tests can inspect them without spawning. @param {any} model @param {any} port */
export function buildServerArgs(model, port) {
  const extraArgs = canonicalizeExtraArgs(model.extraArgs ?? []);
  const extraArgsProblem = validateExtraArgs(extraArgs);
  if (extraArgsProblem) throw new Error(extraArgsProblem);
  const kind = String(model.kind).toLowerCase();
  // Derive the fallback from the kind, not from a resolved model field: chat
  // engines need a real window (8192), embedding/rerank inputs are small. A
  // missing/0 ctxSize must not silently fall back to the 2048 embedding value.
  const defaultCtxSize = kind === 'chat' ? DEFAULT_CHAT_CTX_SIZE : DEFAULT_CTX_SIZE;
  const ctxSize = Number.isInteger(model.ctxSize) && model.ctxSize > 0 ? model.ctxSize : defaultCtxSize;
  const args = [
    '-m', model.modelPath,
    '--host', '127.0.0.1',
    '--port', String(port),
    '--ctx-size', String(ctxSize),
    // No engine needs llama-server's built-in chat UI; keeping it off leaves
    // only the API surface the plugin actually calls.
    '--no-webui',
  ];
  if (kind === 'chat') {
    // A causal model generates text: no embeddings/reranking flag, and pooling
    // is an embedding concept llama.cpp would reject here.
  } else if (kind === 'rerank') {
    args.push('--reranking');
    // Rerankers need the rank pooling head, not the embedding folder's stale
    // `cls` value. Without rank, llama.cpp produces near-zero logits.
    args.push('--pooling', 'rank');
  } else {
    args.push('--embeddings');
    args.push('--pooling', model.pooling || defaultPooling(model));
  }
  // One slot serialized every embedding/rerank request behind llama-server's
  // single worker. `--parallel` creates independent slots sharing one loaded
  // model; chat keeps its larger KV cache on one slot. An explicit --parallel
  // in extraArgs wins.
  if (kind !== 'chat' && configuredParallelSlots > 1
    && !extraArgs.some((value) => value === '--parallel' || value.startsWith('--parallel='))) {
    args.push('--parallel', String(configuredParallelSlots));
  }
  args.push(...extraArgs);
  return args;
}

/** @param {any} value */
function quoteArg(value) {
  const text = String(value);
  return /[\s"]/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text;
}

/** @param {any} model @param {any} port */
export function commandLine(model, port) {
  return [model.binary, ...buildServerArgs(model, port)].map(quoteArg).join(' ');
}

/** Cheap change detector for model.json and the weight file. @param {string} file */
function fileFingerprint(file) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() ? `${stat.mtimeMs}:${stat.size}` : '';
  } catch {
    return '';
  }
}

/** @param {any} model */
export function modelFingerprint(model) {
  return {
    manifest: fileFingerprint(model.manifestFile),
    weights: fileFingerprint(model.modelPath),
    modelPath: model.modelPath,
    model: model.model,
    kind: model.kind,
    binary: model.binary,
    pooling: model.pooling,
    ctxSize: model.ctxSize,
    extraArgs: Array.isArray(model.extraArgs) ? model.extraArgs : [],
  };
}

/** @param {any} left @param {any} right */
export function sameFingerprint(left, right) {
  if (!left || !right) return false;
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Docker's model identity must not depend on the host llama-server path. A
 * lock written by an older build may still carry that host binary in its model
 * fingerprint; ignore only that field for Docker so an upgrade does not mark a
 * healthy container stale.
 *
 * @param {any} left
 * @param {any} right
 * @param {any} runtime
 */
export function sameModelFingerprint(left, right, runtime) {
  if (sameFingerprint(left, right)) return true;
  if (runtime !== 'docker' || !left || !right) return false;
  const withoutBinary = (/** @type {any} */ value) => {
    const copy = { ...value };
    delete copy.binary;
    return copy;
  };
  return sameFingerprint(withoutBinary(left), withoutBinary(right));
}
