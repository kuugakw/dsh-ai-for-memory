/**
 * Importance scoring and TTL for knowledge documents.
 *
 * The knowledge base is not flat: a user-confirmed fact that keeps getting used
 * is worth more than a model-authored guess written once. This module turns
 * that into one deterministic 0..1 number (plus the factors that produced it)
 * and derives a lifetime from it, so both ranking and retention can point at
 * the same value instead of each inventing a rule.
 *
 * Nothing here touches the disk; callers pass the document and the usage log.
 */

/** Weight of each factor in the final score. */
const WEIGHTS = Object.freeze({
  base: 0.25,
  verified: 0.35,
  provenanceUser: 0.15,
  provenanceAuthored: 0.1,
  evidence: 0.1,
  evidenceEach: 0.02,
  usage: 0.2,
  usageEach: 0.04,
  churn: 0.05,
  churnAfter: 3,
  age: 0.1,
  ageDays: 730,
});

/**
 * Days a document stays important after it was last used.
 *
 * Usage inside this window counts in full; after that the same count is worth
 * half, so an old document does not stay "used" forever.
 */
const USAGE_FRESH_DAYS = 7;

/**
 * Score one knowledge document.
 *
 * @param {any} doc
 * @param {{now?: number, usage?: Record<string, any>}} [options]
 * @returns {{score: number, factors: Record<string, number>}}
 */
export function importanceOf(doc, options = {}) {
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
  const usage = options.usage && typeof options.usage === 'object' ? options.usage : {};
  const entry = usage[String(doc?.doc_id ?? '')] ?? null;
  const useCount = Number.isFinite(entry?.count) ? Number(entry.count) : 0;
  const lastUsed = Number.isFinite(Date.parse(String(entry?.at ?? '')))
    ? Date.parse(String(entry.at))
    : 0;
  const fresh = lastUsed > 0 && now - lastUsed <= USAGE_FRESH_DAYS * 86400000;
  const updated = Date.parse(String(doc?.updated_at ?? doc?.created_at ?? ''));
  const ageDays = Number.isFinite(updated) && updated > 0 ? Math.max(0, (now - updated) / 86400000) : 0;
  const evidence = Array.isArray(doc?.evidence) ? doc.evidence.length : 0;
  const changes = Array.isArray(doc?.changes) ? doc.changes.length : 0;
  const confirmed = doc?.verified === true || doc?.confirmed === true;
  const provenance = String(doc?.provenance ?? 'authored');
  const userProvenance = provenance === 'user' || String(doc?.source ?? '') === 'user-confirmed';

  // Factors are kept separately (0..1 each) so a panel row can explain itself
  // and a test can assert one signal without re-deriving the whole score.
  const factors = {
    // A user confirmation is the strongest signal a memory can carry: it is the
    // one thing the model cannot award itself.
    verified: confirmed ? 1 : 0,
    provenance: userProvenance ? 1 : (provenance === 'authored' ? 0.6 : 0.2),
    evidence: Math.min(1, evidence / 5),
    // Unused documents decay; recently used ones count in full.
    usage: Math.min(1, (useCount / 5) * (fresh ? 1 : 0.5)),
    // A sentence rewritten many times is unstable, not proven.
    churn: changes > WEIGHTS.churnAfter ? 1 : 0,
    // Long-neglected, unconfirmed text slowly loses ground to confirmed facts.
    age: confirmed ? 0 : Math.min(1, ageDays / WEIGHTS.ageDays),
  };

  let score = WEIGHTS.base;
  score += WEIGHTS.verified * factors.verified;
  score += WEIGHTS.provenanceUser * (userProvenance ? 1 : 0)
    + WEIGHTS.provenanceAuthored * (provenance === 'authored' ? 1 : 0);
  score += WEIGHTS.evidence * factors.evidence;
  score += WEIGHTS.usage * factors.usage;
  score -= WEIGHTS.churn * factors.churn;
  score -= WEIGHTS.age * factors.age;
  // Two decimals is enough for ranking and reads well in a report.
  return { score: Math.round(Math.min(1, Math.max(0, score)) * 100) / 100, factors };
}

/**
 * Lifetime in days for one document.
 *
 * The base TTL is scaled by importance: a 0-importance note lives half as long
 * as the configured TTL, a maximally important one 1.5x as long. A
 * user-confirmed document never gets a TTL at all.
 *
 * @param {any} doc
 * @param {{ttlDays?: number, importance?: number, now?: number}} [options]
 * @returns {string} ISO expiry, or `''` when the document does not expire
 */
export function expiresAtFor(doc, options = {}) {
  const ttlDays = Number(options.ttlDays);
  if (!Number.isFinite(ttlDays) || ttlDays <= 0) return '';
  // Only the model's own claims can expire. A confirmed fact, a user statement
  // (provenance `user`) and an imported/migrated fact (`authored`) are the
  // user's material: a small ttlDays must never move them out of the library.
  if (doc?.verified === true || doc?.confirmed === true) return '';
  if (String(doc?.provenance ?? '') !== 'model') return '';
  const importance = Number.isFinite(options.importance) ? Number(options.importance) : 0.5;
  const days = ttlDays * (0.5 + Math.min(1, Math.max(0, importance)));
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
  return new Date(now + days * 86400000).toISOString();
}

/**
 * Whether a document's TTL has passed.
 *
 * @param {any} doc
 * @param {number} [now]
 */
export function isExpired(doc, now = Date.now()) {
  const at = Date.parse(String(doc?.expires_at ?? ''));
  if (!Number.isFinite(at) || at <= 0) return false;
  return now >= at;
}

/** Exported for tests and the panel legend. */
export const IMPORTANCE_WEIGHTS = WEIGHTS;
