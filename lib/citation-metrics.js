/**
 * Exposure/citation ledger for the online citation signal.
 *
 * Retrieval and trigger output expose numbered documents; an assistant
 * message that cites `[n]` or a full doc_id is use. This journal keeps those
 * two counts separate from ranking usage (`knowledge/_usage.json`), so the
 * dashboard can show a citation rate without treating exposure as use.
 *
 * Definitions:
 * - exposureEvents / citationEvents count document-events (one per doc per
 *   registration or assistant message);
 * - uniqueExposed / uniqueCited count distinct doc_ids seen in the journal;
 * - rate = citationEvents / exposureEvents, uniqueRate = uniqueCited /
 *   uniqueExposed. Both are null until there is exposure.
 */
import fs from 'node:fs';
import path from 'node:path';

import { writeJson } from './file-io.js';

export const CITATION_RATE_FILE = path.join('metrics', 'citation-rate.json');
export const CITATION_RATE_VERSION = 1;
export const CITATION_RATE_MAX_RECENT = 200;
export const CITATION_RATE_MAX_DOCS = 1000;

/** @param {string} root */
export function citationRateFile(root) {
  return path.join(String(root), CITATION_RATE_FILE);
}

/** @param {any} value @returns {Record<string, number>} */
function normalizeDocs(value) {
  /** @type {Record<string, number>} */
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [id, raw] of Object.entries(value)) {
    const docId = String(id).trim();
    const count = Number(raw);
    if (docId === '' || !Number.isFinite(count) || count <= 0) continue;
    out[docId] = Math.round(count);
  }
  return out;
}

/** @param {any} value @returns {{events:number, docs: Record<string, number>}} */
function normalizeBucket(value) {
  const docs = normalizeDocs(value?.docs);
  // Keep the aggregate coherent if a malformed file has events but no docs.
  const events = Math.max(0, Math.round(Number(value?.events) || 0));
  return { events, docs };
}

/** @param {any} value */
function normalizeRecent(value) {
  if (!Array.isArray(value)) return [];
  /** @type {any[]} */
  const rows = [];
  for (const row of value) {
    if (!row || typeof row !== 'object') continue;
    const type = row.type === 'citation' ? 'citation' : row.type === 'exposure' ? 'exposure' : '';
    if (type === '') continue;
    const ids = Array.isArray(row.docIds)
      ? row.docIds.map((/** @type {any} */ id) => String(id)).filter((/** @type {any} */ id) => id !== '').slice(0, 100)
      : [];
    if (ids.length === 0) continue;
    rows.push({
      at: typeof row.at === 'string' ? row.at : null,
      type,
      session: typeof row.session === 'string' ? row.session.slice(0, 120) : '',
      source: typeof row.source === 'string' ? row.source.slice(0, 80) : '',
      docIds: ids,
    });
  }
  return rows.slice(-CITATION_RATE_MAX_RECENT);
}

/** @param {string} root @returns {any} */
export function readCitationRate(root) {
  const empty = {
    version: CITATION_RATE_VERSION,
    updatedAt: null,
    exposures: { events: 0, docs: {} },
    citations: { events: 0, docs: {} },
    recent: [],
  };
  if (typeof root !== 'string' || root.trim() === '') return empty;
  try {
    const data = JSON.parse(fs.readFileSync(citationRateFile(root), 'utf8'));
    return {
      version: CITATION_RATE_VERSION,
      updatedAt: typeof data?.updatedAt === 'string' ? data.updatedAt : null,
      exposures: normalizeBucket(data?.exposures),
      citations: normalizeBucket(data?.citations),
      recent: normalizeRecent(data?.recent),
    };
  } catch {
    return empty;
  }
}

/**
 * @param {string} root
 * @param {'exposure'|'citation'} type
 * @param {any} docIds
 * @param {{session?: string, source?: string, at?: string}} [meta]
 * @returns {boolean}
 */
function record(root, type, docIds, meta = {}) {
  if (typeof root !== 'string' || root.trim() === '') return false;
  const ids = [...new Set((Array.isArray(docIds) ? docIds : [docIds])
    .map((id) => String(id ?? '').trim())
    .filter((id) => id !== ''))];
  if (ids.length === 0) return false;
  const at = typeof meta.at === 'string' && meta.at !== '' ? meta.at : new Date().toISOString();
  try {
    const data = readCitationRate(root);
    const bucket = type === 'citation' ? data.citations : data.exposures;
    bucket.events += ids.length;
    for (const id of ids) bucket.docs[id] = (Number(bucket.docs[id]) || 0) + 1;
    const kept = Object.entries(bucket.docs)
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .slice(0, CITATION_RATE_MAX_DOCS);
    bucket.docs = Object.fromEntries(kept);
    data.recent.push({
      at,
      type,
      session: String(meta.session ?? '').slice(0, 120),
      source: String(meta.source ?? '').slice(0, 80),
      docIds: ids.slice(0, 100),
    });
    data.recent = data.recent.slice(-CITATION_RATE_MAX_RECENT);
    data.updatedAt = at;
    writeJson(citationRateFile(root), data, { durable: false });
    return true;
  } catch {
    return false;
  }
}

/** @param {string} root @param {any} docIds @param {{session?: string, source?: string, at?: string}} [meta] */
export function recordCitationExposure(root, docIds, meta = {}) {
  return record(root, 'exposure', docIds, meta);
}

/** @param {string} root @param {any} docIds @param {{session?: string, source?: string, at?: string}} [meta] */
export function recordCitationUse(root, docIds, meta = {}) {
  return record(root, 'citation', docIds, meta);
}

/** @param {string} root */
export function citationStats(root) {
  const data = readCitationRate(root);
  const uniqueExposed = Object.keys(data.exposures.docs).length;
  const uniqueCited = Object.keys(data.citations.docs).length;
  return {
    file: citationRateFile(root),
    updatedAt: data.updatedAt,
    exposureEvents: data.exposures.events,
    citationEvents: data.citations.events,
    rate: data.exposures.events > 0 ? data.citations.events / data.exposures.events : null,
    uniqueExposed,
    uniqueCited,
    uniqueRate: uniqueExposed > 0 ? uniqueCited / uniqueExposed : null,
    recent: data.recent.slice(-20),
  };
}

/** @param {string} root */
export function resetCitationRate(root) {
  if (typeof root !== 'string' || root.trim() === '') return false;
  try {
    fs.rmSync(citationRateFile(root), { force: true });
    return true;
  } catch {
    return false;
  }
}
