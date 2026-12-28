/**
 * Independent per-turn injection ledger.
 *
 * The latency journal already stores estimated tokens per turn, but it mixes
 * timing and prompt cost. This journal records *only* what the plugin appended
 * to the model-visible surface: blocks, characters, estimated tokens and the
 * source (profile / anchor / trigger / reset). It is deliberately separate so a
 * token spike can be diagnosed without reading latency percentiles.
 */
import fs from 'node:fs';
import path from 'node:path';

import { writeJson } from './file-io.js';

export const TURN_INJECTION_FILE = path.join('metrics', 'turn-injection.json');
export const TURN_INJECTION_VERSION = 1;
export const TURN_INJECTION_MAX_SAMPLES = 200;
export const TURN_INJECTION_SOURCES = Object.freeze([
  'profile', 'anchor', 'trigger', 'reset', 'other',
]);

/** @param {string} root */
export function turnInjectionFile(root) {
  return path.join(String(root), TURN_INJECTION_FILE);
}

/** @param {any} value @returns {Record<string, {tokens:number, chars:number, blocks:number}>} */
function normalizeBySource(value) {
  /** @type {Record<string, {tokens:number, chars:number, blocks:number}>} */
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const source of TURN_INJECTION_SOURCES) {
    const row = value[source];
    if (!row || typeof row !== 'object') continue;
    const tokens = Number(row.tokens);
    const chars = Number(row.chars);
    const blocks = Number(row.blocks);
    if (!Number.isFinite(tokens) && !Number.isFinite(chars) && !Number.isFinite(blocks)) continue;
    out[source] = {
      tokens: Number.isFinite(tokens) && tokens >= 0 ? Math.round(tokens) : 0,
      chars: Number.isFinite(chars) && chars >= 0 ? Math.round(chars) : 0,
      blocks: Number.isFinite(blocks) && blocks >= 0 ? Math.round(blocks) : 0,
    };
  }
  return out;
}

/** @param {any} value @returns {any[]} */
function normalizeSamples(value) {
  if (!Array.isArray(value)) return [];
  const rows = [];
  for (const row of value) {
    if (!row || typeof row !== 'object') continue;
    const tokens = Number(row.tokens);
    if (!Number.isFinite(tokens) || tokens < 0) continue;
    rows.push({
      at: typeof row.at === 'string' ? row.at : null,
      turn: Number.isFinite(Number(row.turn)) ? Number(row.turn) : null,
      session: String(row.session ?? '').slice(0, 120),
      tokens: Math.round(tokens),
      chars: Math.max(0, Number(row.chars) || 0),
      blocks: Math.max(0, Number(row.blocks) || 0),
      bySource: normalizeBySource(row.bySource),
    });
  }
  return rows.slice(-TURN_INJECTION_MAX_SAMPLES);
}

/** @param {string} root @returns {any[]} */
export function readTurnInjection(root) {
  if (typeof root !== 'string' || root.trim() === '') return [];
  try {
    const data = JSON.parse(fs.readFileSync(turnInjectionFile(root), 'utf8'));
    return normalizeSamples(data?.samples);
  } catch {
    return [];
  }
}

/**
 * Persist one completed turn. Failure is swallowed: telemetry must not break a
 * turn.
 *
 * @param {string} root
 * @param {{turn?: number|null, session?: string, tokens?: number, chars?: number, blocks?: number, bySource?: any, at?: string, merge?: boolean}} input
 * @returns {boolean}
 */
export function recordTurnInjection(root, input) {
  if (typeof root !== 'string' || root.trim() === '') return false;
  const tokens = Number(input?.tokens);
  if (!Number.isFinite(tokens) || tokens < 0) return false;
  const row = {
    at: typeof input?.at === 'string' && input.at !== '' ? input.at : new Date().toISOString(),
    turn: Number.isFinite(Number(input?.turn)) ? Number(input.turn) : null,
    session: String(input?.session ?? '').slice(0, 120),
    tokens: Math.round(tokens),
    chars: Math.max(0, Number(input?.chars) || 0),
    blocks: Math.max(0, Number(input?.blocks) || 0),
    bySource: normalizeBySource(input?.bySource),
  };
  try {
    const samples = readTurnInjection(root);
    const last = samples[samples.length - 1];
    if (input.merge === true && last && last.session === row.session && last.turn === row.turn) {
      /** @type {Record<string, {tokens:number, chars:number, blocks:number}>} */
      const bySource = {};
      for (const source of TURN_INJECTION_SOURCES) {
        const before = last.bySource?.[source] ?? { tokens: 0, chars: 0, blocks: 0 };
        const after = row.bySource?.[source] ?? { tokens: 0, chars: 0, blocks: 0 };
        if (before.tokens + after.tokens + before.chars + after.chars + before.blocks + after.blocks === 0) continue;
        bySource[source] = {
          tokens: before.tokens + after.tokens,
          chars: before.chars + after.chars,
          blocks: before.blocks + after.blocks,
        };
      }
      samples[samples.length - 1] = {
        ...last,
        tokens: last.tokens + row.tokens,
        chars: last.chars + row.chars,
        blocks: last.blocks + row.blocks,
        bySource,
      };
    } else {
      samples.push(row);
    }
    writeJson(turnInjectionFile(root), {
      version: TURN_INJECTION_VERSION,
      updatedAt: new Date().toISOString(),
      samples: samples.slice(-TURN_INJECTION_MAX_SAMPLES),
    }, { durable: false });
    return true;
  } catch {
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

/** @param {number[]} values */
function summarize(values) {
  if (values.length === 0) return { count: 0, total: 0, avg: 0, p50: null, p95: null, max: null };
  const total = values.reduce((sum, value) => sum + value, 0);
  return {
    count: values.length,
    total,
    avg: Math.round(total / values.length),
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: Math.max(...values),
  };
}

/** @param {string} root */
export function injectionStats(root) {
  const samples = readTurnInjection(root);
  const last = samples[samples.length - 1] ?? null;
  /** @type {Record<string, {tokens:number, chars:number, blocks:number}>} */
  const bySource = {};
  for (const source of TURN_INJECTION_SOURCES) bySource[source] = { tokens: 0, chars: 0, blocks: 0 };
  for (const sample of samples) {
    for (const [source, row] of Object.entries(sample.bySource)) {
      if (!bySource[source]) bySource[source] = { tokens: 0, chars: 0, blocks: 0 };
      bySource[source].tokens += Number(row.tokens) || 0;
      bySource[source].chars += Number(row.chars) || 0;
      bySource[source].blocks += Number(row.blocks) || 0;
    }
  }
  return {
    file: turnInjectionFile(root),
    samples: samples.length,
    zeroTurns: samples.filter((sample) => sample.tokens === 0).length,
    updatedAt: last?.at ?? null,
    last,
    tokens: summarize(samples.map((sample) => sample.tokens)),
    chars: summarize(samples.map((sample) => sample.chars)),
    bySource,
    recent: samples.slice(-20),
  };
}

/** @param {string} root */
export function resetTurnInjection(root) {
  if (typeof root !== 'string' || root.trim() === '') return false;
  try {
    fs.rmSync(turnInjectionFile(root), { force: true });
    return true;
  } catch {
    return false;
  }
}
