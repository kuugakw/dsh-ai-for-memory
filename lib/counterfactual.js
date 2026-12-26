/**
 * Counterfactual probe journal for the trigger hit-rate controller.
 *
 * The controller makes two kinds of intervention: it skips a parked trigger
 * signature, and it downranks a document previously labelled cold. The only
 * honest way to evaluate the first is to let it through occasionally and record
 * what happened. `skipTrigger()` already forces that probe; this file records
 * whether the probe delivered a note, so "mis-suppression rate" is measured
 * from observations and explicitly remains a delivery metric, not proof that
 * the model used the memory.
 *
 * Cold documents are not force-selected (that would spend user-visible note
 * budget on an experiment). They are recorded when they are present in a
 * trigger search, so the recovery rate is observational, not a controlled
 * counterfactual. The distinction is carried in `kind`.
 *
 * The journal holds ids/counters only, never memory text, and is bounded.
 */
import fs from 'node:fs';
import path from 'node:path';

import { appendJsonLine, readJsonl } from './file-io.js';
import { redactSecrets } from './redaction.js';

export const COUNTERFACTUAL_FILE = 'counterfactual.jsonl';
export const COUNTERFACTUAL_MAX_ROWS = 1000;

/** @param {string} root */
export function counterfactualPath(root) {
  return path.join(String(root), 'metrics', COUNTERFACTUAL_FILE);
}

/**
 * @param {string} root
 * @param {{kind?: 'signature'|'cold-opportunity', triggerKind?: string,
 *   signature?: string, retrieved?: number, injected?: number,
 *   coldCandidates?: number, coldSelected?: number, reason?: string}} entry
 * @returns {any|null}
 */
export function recordCounterfactual(root, entry = {}) {
  if (typeof root !== 'string' || root.trim() === '') return null;
  const kind = entry.kind === 'cold-opportunity' ? 'cold-opportunity' : 'signature';
  const retrieved = Math.max(0, Number(entry.retrieved) || 0);
  const injected = Math.max(0, Number(entry.injected) || 0);
  const coldCandidates = Math.max(0, Number(entry.coldCandidates) || 0);
  const coldSelected = Math.max(0, Number(entry.coldSelected) || 0);
  const row = {
    version: 1,
    at: new Date().toISOString(),
    kind,
    triggerKind: String(entry.triggerKind ?? '').slice(0, 32),
    signature: redactSecrets(String(entry.signature ?? '')).slice(0, 240),
    retrieved,
    injected,
    coldCandidates,
    coldSelected,
    outcome: kind === 'signature'
      ? (injected > 0 ? 'delivered' : 'empty')
      : (coldSelected > 0 ? 'recovered' : 'still-downranked'),
    reason: String(entry.reason ?? '').slice(0, 80),
  };
  try {
    appendJsonLine(counterfactualPath(root), row, { durable: false, baseDir: root });
    prune(root);
    return row;
  } catch {
    return null;
  }
}

/** @param {string} root */
function prune(root) {
  const file = counterfactualPath(root);
  try {
    // Avoid a read of the whole journal on every trigger outcome; the cap is
    // only a disk-growth guard, not a per-event invariant.
    if (fs.statSync(file).size < 512 * 1024) return;
  } catch {
    return;
  }
  let rows;
  try {
    rows = readJsonl(file);
  } catch {
    return;
  }
  if (rows.length <= COUNTERFACTUAL_MAX_ROWS) return;
  const kept = rows.slice(-COUNTERFACTUAL_MAX_ROWS);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${kept.map((row) => JSON.stringify(row)).join('\n')}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(tmp, file);
}

/**
 * Newest first.
 * @param {string} root
 * @param {{limit?: number}} [options]
 * @returns {any[]}
 */
export function readCounterfactual(root, options = {}) {
  const limit = typeof options.limit === 'number'
    && Number.isInteger(options.limit) && options.limit > 0
    ? options.limit : 200;
  const file = counterfactualPath(root);
  if (!fs.existsSync(file)) return [];
  try {
    return readJsonl(file).slice(-limit).reverse();
  } catch {
    return [];
  }
}

/**
 * Mis-suppression rate:
 *
 *   forced signature probes that delivered a note / all forced signature probes
 *
 * A high rate means the controller is postponing searches that would have
 * delivered a note. Delivery is a search outcome, not proof that the model
 * used the memory. The cold number is explicitly observational: recovered /
 * opportunities where a cold document was present. Do not describe it as a
 * causal lift.
 *
 * @param {string} root
 * @returns {any}
 */
export function counterfactualStats(root) {
  return statsFromRows(
    readCounterfactual(root, { limit: COUNTERFACTUAL_MAX_ROWS }),
    counterfactualPath(root),
    1,
  );
}

/**
 * Aggregate only the journals of the roots the caller resolved and authorized.
 * Unlike counterfactualMemoryStats(), this never walks every session folder.
 *
 * @param {string[]} roots
 * @returns {any}
 */
export function counterfactualStatsMany(roots) {
  /** @type {string[]} */
  const list = [];
  for (const root of Array.isArray(roots) ? roots : []) {
    if (typeof root !== 'string' || root.trim() === '' || list.includes(root)) continue;
    list.push(root);
  }
  const rows = [];
  for (const root of list) {
    rows.push(...readCounterfactual(root, { limit: COUNTERFACTUAL_MAX_ROWS }));
  }
  return statsFromRows(
    rows,
    list.length === 1 ? counterfactualPath(list[0]) : counterfactualPath(''),
    list.length,
  );
}

/**
 * Aggregate the per-conversation journals plus the shared/root journal. The
 * panel asks for one conversation; the CLI wants the whole memory root, where
 * probes live under `sessions/<key>/metrics/`.
 *
 * @param {string} root
 * @returns {any}
 */
export function counterfactualMemoryStats(root) {
  const roots = [root];
  try {
    const sessionsDir = path.join(String(root), 'sessions');
    for (const entry of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) roots.push(path.join(sessionsDir, entry.name));
    }
  } catch {
    // No sessions directory: a single root is still a valid scope.
  }
  const rows = [];
  for (const scopeRoot of roots) {
    rows.push(...readCounterfactual(scopeRoot, { limit: COUNTERFACTUAL_MAX_ROWS }));
  }
  return statsFromRows(rows, counterfactualPath(root), roots.length);
}

/**
 * @param {any[]} rows
 * @param {string} file
 * @param {number} scopes
 */
function statsFromRows(rows, file, scopes) {
  const signatureRows = rows.filter((row) => row.kind === 'signature');
  const coldRows = rows.filter((row) => row.kind === 'cold-opportunity');
  const delivered = signatureRows.filter((row) => Number(row.injected) > 0).length;
  const recovered = coldRows.filter((row) => Number(row.coldSelected) > 0).length;
  /** @type {Record<string, {probes: number, delivered: number, rate: number|null}>} */
  const byKind = {};
  for (const row of signatureRows) {
    const kind = String(row.triggerKind || 'unknown');
    byKind[kind] ??= { probes: 0, delivered: 0, rate: null };
    byKind[kind].probes += 1;
    if (Number(row.injected) > 0) byKind[kind].delivered += 1;
  }
  for (const value of Object.values(byKind)) {
    value.rate = value.probes > 0 ? value.delivered / value.probes : null;
  }
  return {
    file,
    scopes,
    signature: {
      probes: signatureRows.length,
      delivered,
      empty: signatureRows.length - delivered,
      misSuppressionRate: signatureRows.length > 0 ? delivered / signatureRows.length : null,
      confidence95: wilsonInterval(delivered, signatureRows.length),
      reliable: signatureRows.length >= 20,
      byKind,
    },
    cold: {
      opportunities: coldRows.length,
      recovered,
      recoveryRate: coldRows.length > 0 ? recovered / coldRows.length : null,
      confidence95: wilsonInterval(recovered, coldRows.length),
      reliable: coldRows.length >= 20,
      causal: false,
    },
    note: 'signature probes are forced counterfactuals; cold recovery is observational and must not be read as a causal effect.',
  };
}

/**
 * Wilson score interval, 95%. Reporting a rate without the interval invites
 * acting on four probes as if they were a safety proof.
 *
 * @param {number} successes
 * @param {number} total
 * @returns {{low: number, high: number}|null}
 */
function wilsonInterval(successes, total) {
  if (!Number.isFinite(total) || total <= 0) return null;
  const z = 1.959963984540054;
  const p = successes / total;
  const denominator = 1 + (z * z) / total;
  const centre = (p + (z * z) / (2 * total)) / denominator;
  const margin = (z / denominator) * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total));
  return {
    low: Math.max(0, centre - margin),
    high: Math.min(1, centre + margin),
  };
}

/**
 * Remove the probe journal without touching hit-rate counters or memory.
 * @param {string} root
 */
export function resetCounterfactual(root) {
  if (typeof root !== 'string' || root.trim() === '') return false;
  try {
    fs.rmSync(counterfactualPath(root), { force: true });
    return true;
  } catch {
    return false;
  }
}
