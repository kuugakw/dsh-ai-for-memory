/**
 * Per-turn latency and token-overhead SLO for the plugin's own pre-step work.
 *
 * Scope boundary: this measures the time from `agent/pre-step` entry to the
 * moment the plugin calls `next()`. It excludes the model call, tool execution
 * and anything the plugin starts fire-and-forget. That is deliberate: the
 * plugin cannot own end-to-end model latency, but it can own the delay it adds
 * before every request.
 *
 * Time alone is not the whole cost: a trigger/profile/anchor note can add
 * hundreds of prompt tokens while finishing in a few milliseconds. Each turn
 * sample therefore also records the estimated tokens of text the plugin
 * actually appended during those pre-steps. The estimate is diagnostic, not a
 * provider bill: when DSH exposes `tokenMeter.estimateMessage` we use it, else
 * fall back to a CJK/Latin character estimate.
 *
 * A turn sample aggregates the pre-step durations of that turn's steps, so a
 * turn with ten 80 ms steps is reported as an 800 ms plugin cost even if no
 * single step looks slow. Percentiles are over a bounded rolling window; the
 * sample count and SLO verdict are surfaced together so an empty/young window
 * is not mistaken for a passing SLO.
 */
import fs from 'node:fs';
import path from 'node:path';

import { errorMessage } from './errors.js';
import { writeJson } from './file-io.js';

export const TURN_LATENCY_FILE = path.join('metrics', 'turn-latency.json');
export const TURN_LATENCY_VERSION = 2;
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
  // Estimated plugin-added prompt tokens. One trigger note is bounded by
  // `triggerBudgetChars` (480 chars by default); these budgets catch repeated
  // notes / profile + anchor + trigger stacking, not the model's own output.
  preStepTokensP95: 800,
  preStepTokensP99: 1200,
  turnTokensP95: 2000,
  turnTokensP99: 4000,
  minSamples: 20,
});

/**
 * Estimate the prompt tokens one plugin-authored text block adds.
 *
 * Prefer DSH's meter when it exposes `estimateMessage`; otherwise count CJK
 * characters as ~1 token and Latin/code as ~4 characters/token. This is the
 * same conservative shape used by the cloud quota estimator, kept local so the
 * latency journal has no dependency on the rate-limiter.
 *
 * @param {any} text
 * @param {any} [meter]
 * @returns {number}
 */
export function estimateTextTokens(text, meter) {
  const value = String(text ?? '');
  if (value === '') return 0;
  try {
    if (meter && typeof meter.estimateMessage === 'function') {
      const estimated = Number(meter.estimateMessage({
        role: 'user',
        content: [{ type: 'text', text: value }],
      })) || 0;
      if (estimated > 0) return Math.ceil(estimated);
    }
  } catch {
    // Fall through to the deterministic local estimate.
  }
  let cjk = 0;
  let other = 0;
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if ((code >= 0x3400 && code <= 0x9fff)
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0x3040 && code <= 0x30ff)
      || (code >= 0xac00 && code <= 0xd7af)) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.max(1, Math.ceil(cjk + other / 4));
}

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
    const rawStepTokens = Array.isArray(row.stepTokens) ? row.stepTokens : [];
    const stepTokens = steps.map((/** @type {number} */ _value, /** @type {number} */ index) => {
      const value = Number(rawStepTokens[index]);
      return Number.isFinite(value) && value >= 0 ? value : 0;
    });
    const summedTokens = stepTokens.reduce((/** @type {number} */ sum, /** @type {number} */ value) => sum + value, 0);
    const tokens = Number.isFinite(Number(row.tokens)) && Number(row.tokens) >= 0
      ? Number(row.tokens) : summedTokens;
    rows.push({
      at: typeof row.at === 'string' ? row.at : null,
      turn: Number.isFinite(Number(row.turn)) ? Number(row.turn) : null,
      session: String(row.session ?? '').slice(0, 120),
      steps: steps.slice(-200),
      stepTokens: stepTokens.slice(-200),
      totalMs,
      tokens,
      chars: Math.max(0, Number(row.chars) || 0),
      hasTokenData: Array.isArray(row.stepTokens) && row.stepTokens.length > 0,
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
 * @param {{turn?: number|null, session?: string, steps?: number[], stepTokens?: number[], totalMs: number, tokens?: number, chars?: number, maxStepMs?: number, at?: string}} input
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
  const rawStepTokens = Array.isArray(input?.stepTokens) ? input.stepTokens : [];
  const stepTokens = steps.map((/** @type {number} */ _value, /** @type {number} */ index) => {
    const value = Number(rawStepTokens[index]);
    return Number.isFinite(value) && value >= 0 ? value : 0;
  });
  const summedTokens = stepTokens.reduce((/** @type {number} */ sum, /** @type {number} */ value) => sum + value, 0);
  const row = {
    at: typeof input?.at === 'string' && input.at !== '' ? input.at : new Date().toISOString(),
    turn: Number.isFinite(Number(input?.turn)) ? Number(input.turn) : null,
    session: String(input?.session ?? '').slice(0, 120),
    steps,
    stepTokens,
    totalMs,
    tokens: Number.isFinite(Number(input?.tokens)) && Number(input?.tokens) >= 0
      ? Number(input.tokens) : summedTokens,
    chars: Math.max(0, Number(input?.chars) || 0),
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
  const tokenRows = samples.filter((sample) => sample.hasTokenData);
  const stepTokenValues = tokenRows.flatMap((sample) => sample.stepTokens);
  const turnTokenValues = tokenRows.map((sample) => sample.tokens);
  const tokenSamples = tokenRows.length;
  const preStep = summarize(stepValues);
  const turn = summarize(turnValues);
  const preStepTokens = summarize(stepTokenValues);
  const turnTokens = summarize(turnTokenValues);
  const breaches = [];
  const preStepEnough = preStep.count >= TURN_LATENCY_SLO.minSamples;
  const turnEnough = turn.count >= TURN_LATENCY_SLO.minSamples;
  const tokenEnough = tokenSamples >= TURN_LATENCY_SLO.minSamples;
  if (preStepEnough) {
    if (preStep.p95 !== null && preStep.p95 > TURN_LATENCY_SLO.preStepP95Ms) breaches.push('pre-step p95');
    if (preStep.p99 !== null && preStep.p99 > TURN_LATENCY_SLO.preStepP99Ms) breaches.push('pre-step p99');
  }
  if (turnEnough) {
    if (turn.p95 !== null && turn.p95 > TURN_LATENCY_SLO.turnP95Ms) breaches.push('turn p95');
    if (turn.p99 !== null && turn.p99 > TURN_LATENCY_SLO.turnP99Ms) breaches.push('turn p99');
  }
  if (tokenEnough) {
    if (preStepTokens.p95 !== null && preStepTokens.p95 > TURN_LATENCY_SLO.preStepTokensP95) breaches.push('pre-step token p95');
    if (preStepTokens.p99 !== null && preStepTokens.p99 > TURN_LATENCY_SLO.preStepTokensP99) breaches.push('pre-step token p99');
    if (turnTokens.p95 !== null && turnTokens.p95 > TURN_LATENCY_SLO.turnTokensP95) breaches.push('turn token p95');
    if (turnTokens.p99 !== null && turnTokens.p99 > TURN_LATENCY_SLO.turnTokensP99) breaches.push('turn token p99');
  }
  const status = breaches.length > 0
    ? 'breach'
    : (preStepEnough && turnEnough && tokenEnough ? 'ok' : (samples.length === 0 ? 'no-data' : 'insufficient'));
  return {
    file,
    scopes,
    slo: TURN_LATENCY_SLO,
    samples: samples.length,
    updatedAt: samples[samples.length - 1]?.at ?? null,
    preStep,
    turn,
    preStepTokens,
    turnTokens,
    tokenSamples,
    status,
    breaches,
    note: 'plugin pre-step time and estimated appended-prompt tokens only; model/tool latency and output tokens are outside this SLO.',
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
