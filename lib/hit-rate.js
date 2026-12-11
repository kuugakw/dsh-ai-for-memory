// @ts-check
/**
 * Hit-rate auxiliary: what the trigger funnel actually delivered, kept next to
 * the memory it describes (`<memory root>/metrics/hit-rate.json`). This is not
 * a memory layer; it only accelerates lookups and improves trigger precision.
 *
 * Two rates matter:
 *
 *   - trigger delivery rate: attempts → notes. A signature that keeps being
 *     searched and never produces a note is a bad use of a failed step; after a
 *     few tries it is parked for a cooldown instead of being searched on every
 *     retry. This is a **search** outcome, not proof that the injected memory
 *     was useful.
 *   - document selection rate: retrieved → selected. A document that keeps
 *     appearing in trigger searches but is never selected is demoted in trigger
 *     ranking; it is never excluded, because the selection itself is what
 *     created the label. Enough non-selection only buys a lower rank, not
 *     removal.
 *
 * Injection is deliberately not counted as "used" or "success": the model may
 * ignore a note, and feeding delivery back into usage weights made injected
 * documents rank themselves up again. The ledger measures delivery, nothing
 * stronger.
 *
 * The numbers are diagnostics, not a second source of truth: deleting the file
 * only loses the learned suppression, never memory content.
 */

import fs from 'node:fs';
import path from 'node:path';
import { writeJson, errorMessage } from './util.js';
import { recordCounterfactual } from './counterfactual.js';

export const HIT_RATE_FILE = path.join('metrics', 'hit-rate.json');
/** Earlier experiment that treated it as a layer; read for migration only. */
export const HIT_RATE_LEGACY_FILE = path.join('hit-rate', 'ledger.json');
export const HIT_RATE_VERSION = 1;

/** Keep the file bounded; oldest entries are pruned first. */
export const HIT_RATE_LIMITS = Object.freeze({
  signatures: 300,
  docs: 500,
  /** Attempts after which a zero-yield signature is parked. */
  minAttempts: 4,
  /** Cooldown for a parked signature. */
  suppressMs: 6 * 60 * 60 * 1000,
  /** Retrievals after which a never-injected document is downranked. */
  coldDocRetrievals: 8,
  /**
   * Safety probe: every N skipped attempts, let a parked signature through
   * once. Without this, a suppression learned under an old query mix could
   * become an absorbing state; the probe is the exploration term in the
   * otherwise deterministic controller.
   */
  probeEvery: 3,
});

const KINDS = Object.freeze(['cue', 'error', 'write']);

/**
 * A cheap fingerprint of the knowledge content a trigger can surface.
 *
 * Learned suppression must not outlive the corpus it was learned against: a
 * signature parked when there was no fix should be probed again after that fix
 * is written, and a cold document should get another chance after an edit.
 *
 * The `_usage.json` sidecar and SQLite WAL are deliberately excluded: usage
 * changes on explicit reads without changing the corpus, and including it
 * would reset the learning on every read.
 *
 * @param {string} root
 * @returns {number}
 */
export function knowledgeVersion(root) {
  const dir = path.join(String(root ?? ''), 'knowledge');
  let latest = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name === '_usage.json' || name.endsWith('.tmp') || name.endsWith('.wal')) continue;
      if (!name.endsWith('.json') && name !== 'knowledge.sqlite') continue;
      try {
        const stat = fs.statSync(path.join(dir, name));
        if (stat.mtimeMs > latest) latest = stat.mtimeMs;
      } catch {
        // A concurrent rename can remove a file between readdir and stat.
      }
    }
  } catch {
    // No knowledge directory yet: nothing has been learned.
  }
  return latest;
}

/** @param {string} root */
export function hitRateFile(root) {
  return path.join(String(root ?? ''), HIT_RATE_FILE);
}

/** @param {string} root */
function legacyHitRateFile(root) {
  return path.join(String(root ?? ''), HIT_RATE_LEGACY_FILE);
}

/** @returns {any} */
function emptyData() {
  /** @type {Record<string, any>} */
  const triggers = {};
  for (const kind of KINDS) triggers[kind] = { attempts: 0, hits: 0, injected: 0, empty: 0, suppressed: 0, lastAt: null };
  return { version: HIT_RATE_VERSION, updatedAt: null, knowledgeVersion: 0, triggers, signatures: {}, docs: {} };
}

/** @param {any} value @returns {any} */
function normalize(value) {
  const data = emptyData();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return data;
  if (value.triggers && typeof value.triggers === 'object') {
    for (const kind of KINDS) {
      const row = value.triggers[kind];
      if (!row || typeof row !== 'object') continue;
      data.triggers[kind] = {
        attempts: Number(row.attempts) || 0,
        hits: Number(row.hits) || 0,
        injected: Number(row.injected) || 0,
        empty: Number(row.empty) || 0,
        suppressed: Number(row.suppressed) || 0,
        lastAt: typeof row.lastAt === 'string' ? row.lastAt : null,
      };
    }
  }
  if (value.signatures && typeof value.signatures === 'object' && !Array.isArray(value.signatures)) {
    for (const [key, row] of Object.entries(value.signatures)) {
      if (!row || typeof row !== 'object') continue;
      data.signatures[key] = {
        kind: KINDS.includes(row.kind) ? row.kind : 'cue',
        attempts: Number(row.attempts) || 0,
        hits: Number(row.hits) || 0,
        injected: Number(row.injected) || 0,
        lastAt: typeof row.lastAt === 'string' ? row.lastAt : null,
        suppressedUntil: Number(row.suppressedUntil) || 0,
        skipped: Number(row.skipped) || 0,
        lastProbeAt: typeof row.lastProbeAt === 'string' ? row.lastProbeAt : null,
      };
    }
  }
  if (value.docs && typeof value.docs === 'object' && !Array.isArray(value.docs)) {
    for (const [key, row] of Object.entries(value.docs)) {
      if (!row || typeof row !== 'object') continue;
      data.docs[key] = {
        retrieved: Number(row.retrieved) || 0,
        injected: Number(row.injected) || 0,
        lastAt: typeof row.lastAt === 'string' ? row.lastAt : null,
      };
    }
  }
  data.updatedAt = typeof value.updatedAt === 'string' ? value.updatedAt : null;
  data.knowledgeVersion = Number(value.knowledgeVersion) || 0;
  return data;
}

/**
 * Read the ledger. Missing or corrupt files read as an empty ledger; a metrics
 * file must never block a step.
 *
 * @param {string} root
 * @returns {any}
 */
export function readHitRate(root) {
  if (typeof root !== 'string' || root.trim() === '') return emptyData();
  for (const file of [hitRateFile(root), legacyHitRateFile(root)]) {
    try {
      return normalize(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch {
      // Try the legacy location once, then read as empty.
    }
  }
  return emptyData();
}

/** @param {any} data */
function prune(data) {
  const signatures = Object.entries(data.signatures)
    .sort((left, right) => String(right[1].lastAt ?? '').localeCompare(String(left[1].lastAt ?? '')));
  data.signatures = Object.fromEntries(signatures.slice(0, HIT_RATE_LIMITS.signatures));
  const docs = Object.entries(data.docs)
    .sort((left, right) => String(right[1].lastAt ?? '').localeCompare(String(left[1].lastAt ?? '')));
  data.docs = Object.fromEntries(docs.slice(0, HIT_RATE_LIMITS.docs));
  return data;
}

/**
 * Write the ledger. Failure is swallowed: metrics must not break a turn.
 *
 * @param {string} root
 * @param {any} data
 */
export function writeHitRate(root, data) {
  if (typeof root !== 'string' || root.trim() === '') return false;
  try {
    data.updatedAt = new Date().toISOString();
    writeJson(hitRateFile(root), prune(data), { durable: false });
    return true;
  } catch (error) {
    void errorMessage(error);
    return false;
  }
}

/** @param {string} kind @returns {string} */
function kindOf(kind) {
  return KINDS.includes(kind) ? kind : 'cue';
}

/**
 * Decide whether this trigger signature is parked.
 *
 * @param {string} root
 * @param {{kind: string, key: string}} input
 * @param {number} [corpusVersion]
 * @returns {{skip: boolean, reason?: string}}
 */
export function skipTrigger(root, input, corpusVersion = knowledgeVersion(root)) {
  const data = readHitRate(root);
  const row = data.signatures[input.key];
  if (!row) return { skip: false };
  if (row.suppressedUntil > Date.now()) {
    // A corpus edit invalidates the reason for the cooldown. Let the next
    // attempt probe; recordTriggerAttempt will refresh the stored version.
    if (Number(data.knowledgeVersion ?? 0) !== corpusVersion) {
      return { skip: false, reason: 'knowledge changed' };
    }
    row.skipped = (Number(row.skipped) || 0) + 1;
    // Do not let a finite cooldown become permanent starvation: the probe is
    // deterministic, observable and cheap. Delivery does not end the cooldown
    // (it is not success); the cooldown expires by time, and the probe keeps
    // the search path observable in the meantime.
    if (row.skipped % HIT_RATE_LIMITS.probeEvery === 0) {
      row.lastProbeAt = new Date().toISOString();
      writeHitRate(root, data);
      return { skip: false, reason: 'forced probe' };
    }
    data.triggers[kindOf(input.kind)].suppressed += 1;
    writeHitRate(root, data);
    return { skip: true, reason: 'hit-rate cooldown' };
  }
  return { skip: false };
}

/** @param {any} data @param {number} version */
function syncKnowledgeVersion(data, version) {
  if (Number(data.knowledgeVersion ?? 0) === version) return;
  data.knowledgeVersion = version;
  data.docs = {};
  // One corpus edit reopens every parked signature: the new document may be
  // the fix for a failure that previously had no recorded answer.
  for (const row of Object.values(data.signatures)) {
    if (row && typeof row === 'object') row.suppressedUntil = 0;
  }
}

/**
 * Record that a trigger reached the search phase.
 *
 * @param {string} root
 * @param {{kind: string, key: string}} input
 * @param {number} [corpusVersion]
 */
export function recordTriggerAttempt(root, input, corpusVersion) {
  const version = corpusVersion ?? knowledgeVersion(root);
  const data = readHitRate(root);
  syncKnowledgeVersion(data, version);
  const now = new Date().toISOString();
  const kind = kindOf(input.kind);
  const trigger = data.triggers[kind];
  trigger.attempts += 1;
  trigger.lastAt = now;
  const row = data.signatures[input.key] ?? { kind, attempts: 0, hits: 0, injected: 0, lastAt: null, suppressedUntil: 0 };
  row.attempts += 1;
  row.lastAt = now;
  data.signatures[input.key] = row;
  writeHitRate(root, data);
}

/**
 * Record one trigger outcome and, when it produced nothing after repeated
 * attempts, park the signature.
 *
 * `probe` marks a forced counterfactual probe (see skipTrigger): the outcome is
 * also written to the counterfactual journal so mis-suppression can be measured
 * independently of the hit-rate counters that drove the policy.
 *
 * @param {string} root
 * @param {{kind: string, key: string, retrieved?: number, injected?: number, docs?: string[], injectedDocs?: string[], probe?: boolean, coldCandidates?: number, coldSelected?: number}} input
 * @param {number} [corpusVersion]
 */
export function recordTriggerOutcome(root, input, corpusVersion) {
  const version = corpusVersion ?? knowledgeVersion(root);
  const data = readHitRate(root);
  syncKnowledgeVersion(data, version);
  const now = new Date().toISOString();
  const kind = kindOf(input.kind);
  const trigger = data.triggers[kind];
  const retrieved = Math.max(0, Number(input.retrieved) || 0);
  const injected = Math.max(0, Number(input.injected) || 0);
  if (retrieved > 0) trigger.hits += 1;
  if (injected > 0) trigger.injected += 1;
  else trigger.empty += 1;
  trigger.lastAt = now;
  const row = data.signatures[input.key] ?? { kind, attempts: 0, hits: 0, injected: 0, lastAt: null, suppressedUntil: 0, skipped: 0, lastProbeAt: null };
  if (retrieved > 0) row.hits += 1;
  if (injected > 0) row.injected += 1;
  // Delivery is not success. Do not clear `suppressedUntil` here: a note that
  // reached the context may still have been ignored. The cooldown expires by
  // time, and `skipTrigger` keeps forcing probes, so the signature is not
  // starved; only an explicit future success signal should lift it early.
  if (injected === 0 && row.attempts >= HIT_RATE_LIMITS.minAttempts && row.injected === 0) {
    row.suppressedUntil = Date.now() + HIT_RATE_LIMITS.suppressMs;
  }
  data.signatures[input.key] = row;
  for (const docId of Array.isArray(input.docs) ? input.docs : []) {
    const id = String(docId ?? '').trim();
    if (id === '') continue;
    const doc = data.docs[id] ?? { retrieved: 0, injected: 0, lastAt: null };
    doc.retrieved += 1;
    doc.lastAt = now;
    data.docs[id] = doc;
  }
  for (const docId of Array.isArray(input.injectedDocs) ? input.injectedDocs : []) {
    const id = String(docId ?? '').trim();
    if (id === '') continue;
    const doc = data.docs[id] ?? { retrieved: 0, injected: 0, lastAt: null };
    doc.injected += 1;
    doc.lastAt = now;
    data.docs[id] = doc;
  }
  writeHitRate(root, data);
  if (input.probe === true) {
    recordCounterfactual(root, {
      kind: 'signature',
      triggerKind: kind,
      signature: input.key,
      retrieved,
      injected,
      reason: 'forced-probe',
    });
  }
  const coldCandidates = Math.max(0, Number(input.coldCandidates) || 0);
  if (coldCandidates > 0) {
    recordCounterfactual(root, {
      kind: 'cold-opportunity',
      triggerKind: kind,
      signature: input.key,
      retrieved,
      injected,
      coldCandidates,
      coldSelected: Math.max(0, Number(input.coldSelected) || 0),
      reason: 'observed',
    });
  }
}

/**
 * Documents that keep being retrieved by triggers but never selected.
 *
 * These are **ranking hints, not an exclusion list**. Callers must keep the
 * documents eligible (downrank them) so a query mix change can still surface
 * them; a hard filter here would make "retrieved but not selected" a
 * self-fulfilling prophecy.
 *
 * @param {string} root
 * @param {number} [corpusVersion]
 * @returns {Set<string>}
 */
export function coldDocIds(root, corpusVersion) {
  const data = readHitRate(root);
  const cold = new Set();
  // A corpus edit clears the cold list. The rows themselves are reset by
  // recordTriggerAttempt/recordTriggerOutcome; until then this read is enough
  // to stop a stale cold decision from hiding a freshly updated document.
  const version = corpusVersion ?? knowledgeVersion(root);
  if (Number(data.knowledgeVersion ?? 0) !== version) return cold;
  for (const [docId, row] of Object.entries(data.docs)) {
    if (row.retrieved >= HIT_RATE_LIMITS.coldDocRetrievals && row.injected === 0) cold.add(docId);
  }
  return cold;
}

/** @param {any} row @returns {number} */
function deliveryRate(row) {
  const attempts = Number(row?.attempts) || 0;
  if (attempts === 0) return 0;
  return (Number(row?.injected) || 0) / attempts;
}

/**
 * Panel/status summary. `deliveryRate` is injected/attempts: an empty trigger
 * is a delivery miss even when the search returned something that selection
 * rejected. It is not a success rate.
 *
 * @param {string} root
 * @returns {any}
 */
export function hitRateStats(root) {
  const data = readHitRate(root);
  /** @type {Record<string, any>} */
  const kinds = {};
  for (const kind of KINDS) {
    const row = data.triggers[kind];
    kinds[kind] = {
      attempts: row.attempts,
      hits: row.hits,
      injected: row.injected,
      empty: row.empty,
      suppressed: row.suppressed,
      deliveryRate: deliveryRate({ attempts: row.attempts, injected: row.injected }),
      lastAt: row.lastAt,
    };
  }
  const docs = Object.values(data.docs);
  const coldDocs = docs.filter((row) => row.retrieved >= HIT_RATE_LIMITS.coldDocRetrievals && row.injected === 0).length;
  return {
    version: data.version,
    updatedAt: data.updatedAt,
    kinds,
    signatures: Object.keys(data.signatures).length,
    coldSignatures: Object.values(data.signatures).filter((row) => row.suppressedUntil > Date.now()).length,
    docs: docs.length,
    coldDocs,
    minAttempts: HIT_RATE_LIMITS.minAttempts,
    coldDocRetrievals: HIT_RATE_LIMITS.coldDocRetrievals,
  };
}

/**
 * The hit-rate detail tables the panel renders. No memory text is included —
 * only ids and counters.
 *
 * @param {string} root
 * @returns {any}
 */
export function hitRateDetail(root) {
  const data = readHitRate(root);
  const summary = hitRateStats(root);
  const signatures = Object.entries(data.signatures)
    .map(([key, row]) => ({
      key,
      kind: row.kind,
      attempts: row.attempts,
      hits: row.hits,
      injected: row.injected,
      deliveryRate: deliveryRate({ attempts: row.attempts, injected: row.injected }),
      suppressedUntil: row.suppressedUntil > Date.now() ? new Date(row.suppressedUntil).toISOString() : null,
      lastAt: row.lastAt,
    }))
    .sort((left, right) => String(right.lastAt ?? '').localeCompare(String(left.lastAt ?? '')))
    .slice(0, 100);
  const docs = Object.entries(data.docs)
    .map(([docId, row]) => ({
      docId,
      retrieved: row.retrieved,
      injected: row.injected,
      deliveryRate: row.retrieved === 0 ? 0 : row.injected / row.retrieved,
      cold: row.retrieved >= HIT_RATE_LIMITS.coldDocRetrievals && row.injected === 0,
      lastAt: row.lastAt,
    }))
    .sort((left, right) => right.retrieved - left.retrieved)
    .slice(0, 100);
  return { summary, signatures, docs };
}

/**
 * Clear the learned counters. It only holds learned suppression, never memory
 * content.
 *
 * @param {string} root
 * @returns {boolean}
 */
export function resetHitRate(root) {
  if (typeof root !== 'string' || root.trim() === '') return false;
  for (const file of [hitRateFile(root), legacyHitRateFile(root)]) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // A read-only metrics file must not break the reset path.
    }
  }
  return true;
}
