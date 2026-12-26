/**
 * Small containment shell around the llama-server child process.
 *
 * This is process hygiene, not an OS sandbox: llama-server still runs as the
 * same user and can read that user's files if its native code is compromised.
 * It does remove the two easy amplifiers:
 * - the child no longer starts in the downloaded model directory (CWD is an
 *   empty private temp directory), so relative paths in a malicious model pack
 *   do not resolve next to attacker-controlled files;
 * - the child receives only runtime/GPU variables instead of the whole DSH
 *   environment, so API keys, tokens and unrelated DSH configuration are not
 *   inherited by default.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ENV_EXACT = new Set([
  'path', 'pathext', 'systemroot', 'windir', 'comspec', 'temp', 'tmp', 'tmpdir',
  'home', 'userprofile', 'homedrive', 'homepath', 'lang', 'lc_all', 'lc_ctype',
  'number_of_processors', 'processor_architecture', 'os',
  'ssh_auth_sock', 'xdg_runtime_dir',
  'ld_library_path', 'dyld_library_path',
]);

const ENV_PREFIXES = [
  'cuda_', 'nvidia_', 'hip_', 'rocm_', 'vk_', 'ggml_', 'llama_',
  'omp_', 'openblas_', 'mkl_', 'blas_', 'oneapi_', 'intel_',
  'docker_',
];

/**
 * Build the environment for llama-server. Unknown variables (DSH_*, provider
 * API keys, AWS/cloud credentials, proxy passwords) are deliberately dropped.
 * @param {NodeJS.ProcessEnv} [source]
 * @returns {Record<string, string>}
 */
export function sanitizedEngineEnv(source = process.env) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const [key, value] of Object.entries(source ?? {})) {
    if (typeof value !== 'string') continue;
    const lower = key.toLowerCase();
    if (ENV_EXACT.has(lower) || ENV_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
      env[key] = value;
    }
  }
  return env;
}

/**
 * Create an empty private CWD outside the model directory. A fresh mkdtemp
 * avoids predictable-name/symlink races in the shared temp directory.
 * @param {{baseDir?: string, prefix?: string}} [options]
 * @returns {string}
 */
export function createEngineRunDir(options = {}) {
  const baseDir = options.baseDir ?? os.tmpdir();
  const prefix = options.prefix ?? 'ai-for-memory-engine-';
  fs.mkdirSync(baseDir, { recursive: true });
  const dir = fs.mkdtempSync(path.join(baseDir, prefix));
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Windows has no meaningful POSIX mode bits; mkdtemp already gave the
    // current account a private directory.
  }
  return dir;
}

/**
 * Remove an empty/private run directory. Best effort: a stale directory in the
 * OS temp folder is harmless, and cleanup must never block engine shutdown.
 * @param {string} dir
 */
export function removeEngineRunDir(dir) {
  if (typeof dir !== 'string' || dir === '') return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // The child may still be releasing the directory on Windows.
  }
}
