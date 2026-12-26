/**
 * Health + model identity probing for host processes and Docker containers.
 * Kept separate from lock-file ownership so both the runtime and the lock
 * layer can share it without a module cycle.
 */

import path from 'node:path';
import { buildInfoFromProps, modelNamesFromProps, sameRealPath } from './local-engine-base.js';
import { errorMessage } from './errors.js';
import { lockRow, probeWorkloadIdentity, workloadBelongs } from './local-engine-identity.js';

/** Probe a lock entry; only a health + model match is adopted. @param {any} row @returns {Promise<any>} */
export async function probeLockedEngine(row) {
  const identity = await probeWorkloadIdentity(row);
  if (!identity.ok) return identity;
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
 * A custom binary may not appear in the OS process table (our Windows query
 * only matches names beginning with llama-server), but a healthy engine with
 * the exact model on the recorded port is still safe to stop.
 */
/** @param {any} state */
export async function isVerifiedEngineProcess(state) {
  if (await workloadBelongs(state)) return true;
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
