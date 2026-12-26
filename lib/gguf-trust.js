/**
 * SHA-256 trust manifest for local GGUF weights.
 *
 * Structural preflight (gguf-guard.js) rejects malformed containers; this layer
 * detects a valid-looking file being swapped after it was first approved. The
 * manifest lives in the private plugin registry directory, not next to the
 * model, so replacing a downloaded GGUF cannot silently replace its expected
 * hash too.
 *
 * The default is trust-on-first-use: the first successful launch records a
 * SHA-256, and a later content change is refused until the user explicitly
 * re-approves it (npm run gguf:trust -- approve <file>). This catches ordinary
 * replacement/tampering, not a backdoored model that was poisoned before its
 * first approval. Hashing is skipped when size/mtime/ctime still match the
 * recorded verification, so large models do not pay for a full read on every
 * restart; a stat change triggers a fresh hash before the file is trusted again.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { defaultRegistryDir } from './registry.js';
import { readJsonState, writeJson } from './file-io.js';
import { withFileLock } from './file-locks.js';

export const GGUF_TRUST_FILE = 'gguf-trust.json';
export const GGUF_TRUST_VERSION = 1;

/** @param {string} registryDir */
export function ggufTrustFile(registryDir = defaultRegistryDir()) {
  return path.join(registryDir, GGUF_TRUST_FILE);
}

/** @param {string} filePath */
function trustKey(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** @param {string} filePath @returns {Promise<string>} */
function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** @param {string} filePath */
function statSignature(filePath) {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error('GGUF 信任校验目标不是普通文件');
  return {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
  };
}

/** @param {any} left @param {{size:number, mtimeMs:number, ctimeMs:number}} right */
function sameStat(left, right) {
  return Boolean(left)
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs;
}

/**
 * @param {string} trustFile
 * @returns {{ok: true, data: {version: number, models: Record<string, any>}} | {ok: false, error: string}}
 */
function readTrustManifest(trustFile) {
  const state = readJsonState(trustFile);
  if (!state.ok) {
    if (state.reason === 'absent') return { ok: true, data: { version: GGUF_TRUST_VERSION, models: {} } };
    return { ok: false, error: 'GGUF 信任清单不可读' };
  }
  const data = state.value;
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || data.version !== GGUF_TRUST_VERSION
    || !data.models || typeof data.models !== 'object' || Array.isArray(data.models)) {
    return { ok: false, error: 'GGUF 信任清单格式损坏（请用 gguf:trust approve 重建）' };
  }
  return { ok: true, data };
}

/** @param {any} entry */
function validEntry(entry) {
  return Boolean(entry) && typeof entry === 'object'
    && typeof entry.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(entry.sha256)
    && Number.isFinite(entry.size) && entry.size >= 0
    && Number.isFinite(entry.mtimeMs) && Number.isFinite(entry.ctimeMs);
}

/**
 * Verify a GGUF against the trust manifest, recording a first-seen hash when
 * none exists. Call after the structural guard and before launching native code.
 *
 * @param {string} filePath
 * @param {{trustDir?: string, trustFile?: string, registryDir?: string}} [options]
 * @returns {Promise<{ok: true, sha256: string, firstUse: boolean} |
 *   {ok: false, error: string}>}
 */
export async function verifyGgufTrust(filePath, options = {}) {
  try {
    if (typeof filePath !== 'string' || filePath.trim() === '') {
      return { ok: false, error: '没有指定 GGUF 权重文件' };
    }
    const resolved = path.resolve(filePath);
    const trustFile = options.trustFile
      ?? ggufTrustFile(options.trustDir ?? options.registryDir ?? defaultRegistryDir());
    const key = trustKey(resolved);
    const before = statSignature(resolved);
    const loaded = readTrustManifest(trustFile);
    if (!loaded.ok) return loaded;
    let entry = loaded.data.models[key];
    if (entry !== undefined && !validEntry(entry)) {
      return { ok: false, error: 'GGUF 信任清单条目损坏（请用 gguf:trust approve 重建）' };
    }
    if (entry && sameStat(entry, before)) {
      return { ok: true, sha256: entry.sha256, firstUse: false };
    }

    const sha256 = await sha256File(resolved);
    const after = statSignature(resolved);
    if (!sameStat(before, after)) {
      return { ok: false, error: 'GGUF 在校验期间被修改，请重试启动' };
    }

    let firstUse = false;
    let failure = '';
    await withFileLock(trustFile, async () => {
      const current = readTrustManifest(trustFile);
      if (!current.ok) {
        failure = current.error;
        return;
      }
      const existing = current.data.models[key];
      if (existing !== undefined && !validEntry(existing)) {
        failure = 'GGUF 信任清单条目损坏（请用 gguf:trust approve 重建）';
        return;
      }
      if (existing && existing.sha256.toLowerCase() !== sha256) {
        failure = 'GGUF 内容与首次信任记录不一致（SHA-256 不匹配）；确认替换来源后运行 npm run gguf:trust -- approve <该文件> 重新信任';
        return;
      }
      firstUse = !existing;
      current.data.models[key] = {
        path: resolved,
        sha256,
        size: after.size,
        mtimeMs: after.mtimeMs,
        ctimeMs: after.ctimeMs,
        approvedAt: existing?.approvedAt ?? new Date().toISOString(),
        verifiedAt: new Date().toISOString(),
      };
      writeJson(trustFile, {
        version: GGUF_TRUST_VERSION,
        updatedAt: new Date().toISOString(),
        models: current.data.models,
      });
    });
    if (failure !== '') return { ok: false, error: failure };
    return { ok: true, sha256, firstUse };
  } catch (error) {
    return { ok: false, error: String(/** @type {any} */ (error)?.message ?? error) };
  }
}

/**
 * Explicitly approve the current bytes of a file. Use after reviewing a model
 * replacement, or to repair a corrupt trust manifest. The caller should run
 * verifyGgufFile first (the CLI does).
 *
 * @param {string} filePath
 * @param {{trustDir?: string, trustFile?: string, registryDir?: string}} [options]
 * @returns {Promise<{ok: true, sha256: string, file: string} | {ok: false, error: string}>}
 */
export async function approveGgufTrust(filePath, options = {}) {
  try {
    if (typeof filePath !== 'string' || filePath.trim() === '') {
      return { ok: false, error: '没有指定 GGUF 权重文件' };
    }
    const resolved = path.resolve(filePath);
    const trustFile = options.trustFile
      ?? ggufTrustFile(options.trustDir ?? options.registryDir ?? defaultRegistryDir());
    const before = statSignature(resolved);
    const sha256 = await sha256File(resolved);
    const after = statSignature(resolved);
    if (!sameStat(before, after)) return { ok: false, error: 'GGUF 在校验期间被修改，请重试' };
    const key = trustKey(resolved);
    let failure = '';
    await withFileLock(trustFile, async () => {
      const current = readTrustManifest(trustFile);
      // Explicit approval is also the recovery path for a damaged manifest.
      const models = current.ok ? current.data.models : {};
      models[key] = {
        path: resolved,
        sha256,
        size: after.size,
        mtimeMs: after.mtimeMs,
        ctimeMs: after.ctimeMs,
        approvedAt: new Date().toISOString(),
        verifiedAt: new Date().toISOString(),
      };
      try {
        writeJson(trustFile, {
          version: GGUF_TRUST_VERSION,
          updatedAt: new Date().toISOString(),
          models,
        });
      } catch (error) {
        failure = String(/** @type {any} */ (error)?.message ?? error);
      }
    });
    if (failure !== '') return { ok: false, error: failure };
    return { ok: true, sha256, file: trustFile };
  } catch (error) {
    return { ok: false, error: String(/** @type {any} */ (error)?.message ?? error) };
  }
}

/**
 * Remove one path's trust record. The next launch will trust-on-first-use.
 * @param {string} filePath
 * @param {{trustDir?: string, trustFile?: string, registryDir?: string}} [options]
 */
export async function forgetGgufTrust(filePath, options = {}) {
  try {
    if (typeof filePath !== 'string' || filePath.trim() === '') {
      return { ok: false, error: '没有指定 GGUF 权重文件' };
    }
    const trustFile = options.trustFile
      ?? ggufTrustFile(options.trustDir ?? options.registryDir ?? defaultRegistryDir());
    const key = trustKey(filePath);
    let removed = false;
    let failure = '';
    await withFileLock(trustFile, async () => {
      const current = readTrustManifest(trustFile);
      if (!current.ok) {
        failure = current.error;
        return;
      }
      if (current.data.models[key] === undefined) return;
      delete current.data.models[key];
      writeJson(trustFile, {
        version: GGUF_TRUST_VERSION,
        updatedAt: new Date().toISOString(),
        models: current.data.models,
      });
      removed = true;
    });
    if (failure !== '') return { ok: false, error: failure };
    return { ok: true, removed };
  } catch (error) {
    return { ok: false, error: String(/** @type {any} */ (error)?.message ?? error) };
  }
}

/**
 * List trusted model hashes for the CLI/panel.
 * @param {{trustDir?: string, trustFile?: string, registryDir?: string}} [options]
 */
export function listGgufTrust(options = {}) {
  const trustFile = options.trustFile
    ?? ggufTrustFile(options.trustDir ?? options.registryDir ?? defaultRegistryDir());
  const current = readTrustManifest(trustFile);
  if (!current.ok) return { ok: false, error: current.error, file: trustFile, models: [] };
  return {
    ok: true,
    file: trustFile,
    models: Object.values(current.data.models).map((entry) => ({
      path: String(entry.path ?? ''),
      sha256: String(entry.sha256 ?? ''),
      approvedAt: String(entry.approvedAt ?? ''),
      verifiedAt: String(entry.verifiedAt ?? ''),
    })),
  };
}
