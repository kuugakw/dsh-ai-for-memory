/**
 * Per-turn latency SLO for the plugin's own pre-step work.
 *
 * Scope boundary: this measures the time from `agent/pre-step` entry to the
 * moment the plugin calls `next()`. It excludes the model call, tool execution
 * and anything the plugin starts fire-and-forget. That is deliberate: the
 * plugin cannot own end-to-end model latency, but it can own the delay it adds
 * before every request.
 *
 * A turn sample aggregates the pre-step durations of that turn's steps, so a
 * turn with ten 80 ms steps is reported as an 800 ms plugin cost even if no
 * single step looks slow. Percentiles are over a bounded rolling window; the
 * sample count and SLO verdict are surfaced together so an empty/young window
 * is not mistaken for a passing SLO.
 */
import fs from 'node:fs';
import path from 'node:path';

import { errorMessage, writeJson } from './util.js';

export const TURN_LATENCY_FILE = path.join('metrics', 'turn-latency.json');
export const TURN_LATENCY_VERSION = 1;
export const TURN_LATENCY_MAX_SAMPLES = 200;

/**
 * Budgets are plugin-side, not model-side. p95 is the operating target; p99
 * and max catch a single pathological turn without letting it hide in the
 * average.
 */
export const TURN_LATENCY_SLO = Object.freeze({
  preStepP95Ms: 150,
  preStepP99Ms: 400,
  turnP95Ms: 500,
  turnP99Ms: 1500,
  minSamples: 20,
});

/** @param {string} root */
export function turnLatencyFile(root) {
  return path.join(String(root), TURN_LATENCY_FILE);
}

/** @param {any} value @returns {any[]} */
function normalizeSamples(value) {
  if (!Array.isArray(value)) return [];
  const rows = [];
  for (const row of value) {
    if (!row || typeof row !== 'object') continue;
    const steps = Array.isArray(row.steps)
      ? row.steps.map((/** @type {any} */ value) => Number(value)).filter((/** @type {any} */ value) => Number.isFinite(value) && value >= 0)
      : [];
    const totalMs = Number(row.totalMs);
    if (!Number.isFinite(totalMs) || totalMs < 0) continue;
    rows.push({
      at: typeof row.at === 'string' ? row.at : null,
      turn: Number.isFinite(Number(row.turn)) ? Number(row.turn) : null,
      session: String(row.session ?? '').slice(0, 120),
      steps: steps.slice(-200),
      totalMs,
      maxStepMs: Number(row.maxStepMs) || (steps.length > 0 ? Math.max(...steps) : 0),
    });
  }
  return rows.slice(-TURN_LATENCY_MAX_SAMPLES);
}

/** @param {string} root @returns {any[]} */
export function readTurnLatency(root) {
  if (typeof root !== 'string' || root.trim() === '') return [];
  try {
    const data = JSON.parse(fs.readFileSync(turnLatencyFile(root), 'utf8'));
    return normalizeSamples(data?.samples);
  } catch {
    return [];
  }
}

/**
 * Persist one completed turn. Failure is swallowed: latency telemetry must
 * never be able to break a turn.
 *
 * @param {string} root
 * @param {{turn?: number|null, session?: string, steps?: number[], totalMs: number, maxStepMs?: number, at?: string}} input
 * @returns {boolean}
 */
export function recordTurnLatency(root, input) {
  if (typeof root !== 'string' || root.trim() === '') return false;
  const totalMs = Number(input?.totalMs);
  if (!Number.isFinite(totalMs) || totalMs < 0) return false;
  const steps = (Array.isArray(input?.steps) ? input.steps : [])
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value) && value >= 0)
    .slice(-200);
  const row = {
    at: typeof input?.at === 'string' && input.at !== '' ? input.at : new Date().toISOString(),
    turn: Number.isFinite(Number(input?.turn)) ? Number(input.turn) : null,
    session: String(input?.session ?? '').slice(0, 120),
    steps,
    totalMs,
    maxStepMs: steps.length > 0 ? Math.max(...steps) : 0,
  };
  try {
    const samples = readTurnLatency(root);
    samples.push(row);
    writeJson(turnLatencyFile(root), {
      version: TURN_LATENCY_VERSION,
      updatedAt: new Date().toISOString(),
      slo: TURN_LATENCY_SLO,
      samples: samples.slice(-TURN_LATENCY_MAX_SAMPLES),
    }, { durable: false });
    return true;
  } catch (error) {
    void errorMessage(error);
    return false;
  }
}

/** @param {number[]} values @param {number} pct */
function percentile(values, pct) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const rank = Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1);
  return sorted[Math.min(rank, sorted.length - 1)];
}

/** @param {any[]} values */
function summarize(values) {
  const count = values.length;
  if (count === 0) {
    return { count: 0, p50: null, p95: null, p99: null, max: null };
  }
  return {
    count,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    p99: percentile(values, 99),
    max: Math.max(...values),
  };
}

/**
 * @param {string} root
 * @returns {any}
 */
export function latencyStats(root) {
  return statsFromSamples(readTurnLatency(root), turnLatencyFile(root), 1);
}

/**
 * Aggregate the root journal and every conversation journal. The panel reports
 * one conversation; the operator report needs all of them.
 *
 * @param {string} root
 * @returns {any}
 */
export function latencyMemoryStats(root) {
  const roots = [root];
  try {
    for (const entry of fs.readdirSync(path.join(String(root), 'sessions'), { withFileTypes: true })) {
      if (entry.isDirectory()) roots.push(path.join(String(root), 'sessions', entry.name));
    }
  } catch {
    // No sessions directory: the root journal is the whole scope.
  }
  const samples = roots.flatMap((scopeRoot) => readTurnLatency(scopeRoot));
  return statsFromSamples(samples, turnLatencyFile(root), roots.length);
}

/** @param {any[]} samples @param {string} file @param {number} scopes */
function statsFromSamples(samples, file, scopes) {
  const stepValues = samples.flatMap((sample) => sample.steps);
  const turnValues = samples.map((sample) => sample.totalMs);
  const preStep = summarize(stepValues);
  const turn = summarize(turnValues);
  const breaches = [];
  const preStepEnough = preStep.count >= TURN_LATENCY_SLO.minSamples;
  const turnEnough = turn.count >= TURN_LATENCY_SLO.minSamples;
  if (preStepEnough) {
    if (preStep.p95 !== null && preStep.p95 > TURN_LATENCY_SLO.preStepP95Ms) breaches.push('pre-step p95');
    if (preStep.p99 !== null && preStep.p99 > TURN_LATENCY_SLO.preStepP99Ms) breaches.push('pre-step p99');
  }
  if (turnEnough) {
    if (turn.p95 !== null && turn.p95 > TURN_LATENCY_SLO.turnP95Ms) breaches.push('turn p95');
    if (turn.p99 !== null && turn.p99 > TURN_LATENCY_SLO.turnP99Ms) breaches.push('turn p99');
  }
  const status = breaches.length > 0
    ? 'breach'
    : (preStepEnough && turnEnough ? 'ok' : (samples.length === 0 ? 'no-data' : 'insufficient'));
  return {
    file,
    scopes,
    slo: TURN_LATENCY_SLO,
    samples: samples.length,
    updatedAt: samples[samples.length - 1]?.at ?? null,
    preStep,
    turn,
    status,
    breaches,
    note: 'plugin pre-step overhead only; model/tool latency is outside this SLO.',
  };
}

/**
 * @param {string} root
 */
export function resetTurnLatency(root) {
  if (typeof root !== 'string' || root.trim() === '') return false;
  try {
    fs.rmSync(turnLatencyFile(root), { force: true });
    return true;
  } catch {
    return false;
  }
}
