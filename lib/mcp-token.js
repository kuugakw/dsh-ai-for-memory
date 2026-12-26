// @ts-check
/**
 * Loopback bearer token for the MCP egress.
 *
 * The MCP route is not a browser session: a local process can POST JSON-RPC to
 * it directly. A per-install token is generated once and stored next to the
 * plugin's registry data with owner-only permissions; explicit config wins.
 */

import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { withFileLockSync } from './file-locks.js';

export const MCP_TOKEN_FILE = 'mcp-token';
export const EXTERNAL_API_TOKEN_FILE = 'external-api-token';

/** @param {any} registryDir */
export function mcpTokenPath(registryDir) {
  return path.join(registryDir, MCP_TOKEN_FILE);
}

/** @param {any} registryDir */
export function externalApiTokenPath(registryDir) {
  return path.join(registryDir, EXTERNAL_API_TOKEN_FILE);
}

/**
 * Restrict the token file to the current OS account. POSIX mode bits are
 * advisory on Windows; use an explicit NTFS ACL there instead of pretending
 * 0o600 protects the file.
 * @param {string} file
 */
function hardenTokenFile(file) {
  if (process.platform !== 'win32') {
    try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
    return;
  }
  const user = String(process.env.USERNAME ?? '').trim();
  if (user === '') return;
  try {
    execFileSync('icacls', [file, '/inheritance:r', '/grant:r', `${user}:F`], {
      windowsHide: true,
      stdio: 'ignore',
    });
  } catch {
    // icacls may be unavailable in a stripped environment; the file was still
    // created with the account's default ACL, which is the best we can do.
  }
}

/**
 * Return the effective MCP token and its source.
 *
 * @param {string} registryDir
 * @param {string} configured
 * @returns {{token: string, source: 'config'|'file', file: string}}
 */
/** @param {any} registryDir @param {string} fileName @param {string} [configured] */
function ensureToken(registryDir, fileName, configured = '') {
  const configuredValue = String(configured ?? '').trim();
  const file = path.join(registryDir, fileName);
  if (configuredValue !== '') return { token: configuredValue, source: 'config', file: '' };

  let token = '';
  try {
    fs.mkdirSync(registryDir, { recursive: true, mode: 0o700 });
    withFileLockSync(file, () => {
      try {
        token = fs.readFileSync(file, 'utf8').trim();
      } catch {
        token = '';
      }
      if (token === '') {
        token = randomBytes(32).toString('hex');
        const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(temp, `${token}\n`, { mode: 0o600 });
        fs.renameSync(temp, file);
        hardenTokenFile(file);
      } else {
        // An existing file (created by an older version or copied in) keeps its
        // mode on read; tighten it again so the promised 0600 actually holds.
        hardenTokenFile(file);
      }
    });
  } catch {
    // A read-only registry still leaves a process-local token usable; it is
    // regenerated on the next start. Do not let two processes invent different
    // on-disk values when the lock is available.
    if (token === '') token = randomBytes(32).toString('hex');
  }
  return { token, source: 'file', file };
}

/**
 * MCP keeps its own loopback credential.
 * @param {string} registryDir
 * @param {string} [configured]
 */
export function ensureMcpToken(registryDir, configured = '') {
  return ensureToken(registryDir, MCP_TOKEN_FILE, configured);
}

/**
 * The external API has a separate credential: rotating/revoking one surface
 * must not silently rotate the other. It is created only when that surface is
 * enabled, same as the MCP token.
 * @param {string} registryDir
 * @param {string} [configured]
 */
export function ensureExternalApiToken(registryDir, configured = '') {
  return ensureToken(registryDir, EXTERNAL_API_TOKEN_FILE, configured);
}
