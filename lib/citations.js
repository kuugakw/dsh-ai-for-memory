/**
 * Citation signal: stable document handles plus the assistant's later citation.
 *
 * Retrieval/injection output shows each item with a short deterministic handle
 * (`c_ab12cd`) plus its full doc_id. A per-session ledger remembers which
 * documents were exposed; when the model's next assistant message cites a
 * handle or the literal doc_id, the caller can record that as actual usage
 * instead of treating exposure as use. The transient `[n]` result ordinal is
 * never used for attribution because it restarts at 1 for every search.
 *
 * The ledger is deliberately tiny and best-effort: a missing/expired entry
 * means no claim about usage, never a write failure.
 */

import { hash40 } from './util.js';

/** Keep one session's last tool/injection result bounded. */
export const CITATION_MAX_IDS = 100;
/** A tool result older than this is too stale to attribute to a later answer. */
export const CITATION_TTL_MS = 20 * 60 * 1000;

/**
 * Short, stable citation handle derived from the document id. It is identical
 * across searches and even across reloads, so an assistant can reuse it in a
 * later message. The full doc_id remains the authoritative key; the handle is
 * only an ergonomic alias in the answer text.
 * @param {unknown} docId
 */
export function citationRef(docId) {
  const id = String(docId ?? '').trim();
  if (id === '') return '';
  return `c_${hash40(id).slice(0, 6)}`;
}

/** @param {any} runtime */
function ledgerOf(runtime) {
  if (!runtime || typeof runtime !== 'object') return null;
  if (!(runtime.citationLedger instanceof Map)) runtime.citationLedger = new Map();
  return runtime.citationLedger;
}

/**
 * Register the rows just shown to the model. Later searches overwrite the
 * previous batch because the transient `[n]` ordinals restart at 1 for every
 * result; attribution itself uses the stable handles/doc_ids.
 *
 * @param {any} runtime
 * @param {string} sessionId
 * @param {any[]} hits
 * @returns {number} registered row count
 */
export function registerCitationHits(runtime, sessionId, hits) {
  const ledger = ledgerOf(runtime);
  const key = String(sessionId ?? '');
  if (!ledger || key === '') return 0;
  /** @type {string[]} */
  const ids = [];
  for (const hit of Array.isArray(hits) ? hits : []) {
    const id = String(hit?.doc_id ?? '').trim();
    if (id === '') continue;
    // Keep duplicates: the visible row number is a position, and folding
    // duplicates earlier must not shift every later citation.
    ids.push(id);
    if (ids.length >= CITATION_MAX_IDS) break;
  }
  if (ids.length === 0) {
    ledger.delete(key);
    return 0;
  }
  ledger.delete(key);
  ledger.set(key, {
    at: Date.now(),
    ids,
    byNumber: new Map(ids.map((id, index) => [index + 1, id])),
  });
  // Bound the process-wide map even if a host never emits turn/end.
  while (ledger.size > 200) {
    const oldest = ledger.keys().next().value;
    if (typeof oldest !== 'string') break;
    ledger.delete(oldest);
  }
  return ids.length;
}

/**
 * Resolve citations in one assistant text to docs from the latest result.
 *
 * A stable short handle (optionally written as `[c_xxxxxx]`) or the full doc_id
 * is attributed. Numeric `[n]` labels restart at 1 for every search and cannot
 * be resolved safely when several tool results are visible in one turn. The
 * entry is left in place for the rest of the turn, so a later assistant
 * message may cite another item; the caller deduplicates usage writes itself.
 *
 * @param {any} runtime
 * @param {string} sessionId
 * @param {string} text
 * @param {number} [now]
 * @returns {string[]}
 */
export function citedDocIds(runtime, sessionId, text, now = Date.now()) {
  const ledger = ledgerOf(runtime);
  const key = String(sessionId ?? '');
  if (!ledger || key === '' || typeof text !== 'string' || text === '') return [];
  const entry = ledger.get(key);
  if (!entry) return [];
  if (!Number.isFinite(entry.at) || now - entry.at > CITATION_TTL_MS) {
    ledger.delete(key);
    return [];
  }
  const found = new Set();
  for (const id of entry.ids) {
    for (const token of [id, citationRef(id)]) {
      if (token === '') continue;
      // Match a whole token, so `k_a` in the ledger does not turn a citation of
      // `k_abc` into a false positive.
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(^|[^A-Za-z0-9_-])${escaped}(?=$|[^A-Za-z0-9_-])`).test(text)) {
        found.add(id);
        break;
      }
    }
  }
  return [...found];
}

/** Drop a session's pending citation map (turn end/dispose). */
/** @param {any} runtime @param {string} sessionId */
export function clearCitationHits(runtime, sessionId) {
  const ledger = ledgerOf(runtime);
  if (ledger) ledger.delete(String(sessionId ?? ''));
}
