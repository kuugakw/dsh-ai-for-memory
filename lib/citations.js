/**
 * Citation signal: numbered memory results plus the assistant's later citation.
 *
 * Retrieval/injection output names each item as `[n]`. A per-session ledger
 * remembers which document each number referred to; when the model's next
 * assistant message cites `[n]` (or the literal doc_id), the caller can record
 * that as actual usage instead of treating exposure as use.
 *
 * The ledger is deliberately tiny and best-effort: a missing/expired entry
 * means no claim about usage, never a write failure.
 */

/** Keep one session's last tool/injection result bounded. */
export const CITATION_MAX_IDS = 100;
/** A tool result older than this is too stale to attribute to a later answer. */
export const CITATION_TTL_MS = 20 * 60 * 1000;

/** @param {any} runtime */
function ledgerOf(runtime) {
  if (!runtime || typeof runtime !== 'object') return null;
  if (!(runtime.citationLedger instanceof Map)) runtime.citationLedger = new Map();
  return runtime.citationLedger;
}

/**
 * Register the numbered rows just shown to the model. Later searches overwrite
 * the previous batch because the numbering restarts at 1 for every result.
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
 * Both `[n]` / `【n】` and an exact doc_id are accepted. The entry is left in
 * place for the rest of the turn, so a later assistant message may cite another
 * item; the caller deduplicates usage writes itself.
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
  for (const match of text.matchAll(/\[(\d{1,3})\]|【(\d{1,3})】/g)) {
    const id = entry.byNumber.get(Number(match[1] ?? match[2]));
    if (id) found.add(id);
  }
  for (const id of entry.ids) {
    // Match a whole token, so `k_a` in the ledger does not turn a citation of
    // `k_abc` into a false positive.
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(^|[^A-Za-z0-9_-])${escaped}(?=$|[^A-Za-z0-9_-])`).test(text)) found.add(id);
  }
  return [...found];
}

/** Drop a session's pending citation map (turn end/dispose). */
/** @param {any} runtime @param {string} sessionId */
export function clearCitationHits(runtime, sessionId) {
  const ledger = ledgerOf(runtime);
  if (ledger) ledger.delete(String(sessionId ?? ''));
}
