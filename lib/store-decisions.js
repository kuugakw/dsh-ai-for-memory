/**
 * MemoryStore decisions layer.
 *
 * Methods for the decisions layer, composed into the flat store prototype by
 * store.js (no inheritance between layers).
 */

import path from 'node:path';
import { listJsonFiles, writeJson } from './file-io.js';
import { safeStem } from './ids.js';
import { withFileLockSync } from './file-locks.js';
import { DECISION_ORIGIN, isAutoDecision } from './decision.js';

const DECISION_LOCK = Object.freeze({ timeoutMs: 30000, staleMs: 30000 });

/**
 * @template {ReturnType<typeof import('./store-context-read.js').withContextRead>} T
 * @param {T} Base
 */
export function withDecisions(Base) {
  return class MemoryStoreDecisions extends Base {
  /** Persist one decision review record. @param {any} result */
  recordDecision(result) {
    this.init();
    return withFileLockSync(path.join(this.decisionDir, '.write.lock'), () => {
      const file = path.join(this.decisionDir, `${safeStem(result.decision_id, 'decision')}.json`);
      // Stamp the type here so every persisted decision carries it, whatever path
      // produced it. `aim_decide` conclusions are reviews; the turn logger passes
      // its own `origin: 'auto'` and keeps it.
      const record = {
        origin: DECISION_ORIGIN.REVIEW,
        record_type: 'review',
        ...result,
      };
      // Decisions quote command lines and reasoning; scrub secrets the same way
      // as the other persisted layers.
      writeJson(file, this.redactValue(record));
      // Only the decision views depend on this file. Bumping the global epoch
      // here made every auto-logged turn invalidate the knowledge/staging views
      // too, so the next status re-scanned layers that had not changed.
      this._invalidateDecisions();
      return { file: this.relative(file) };
    }, DECISION_LOCK);
  }

  /** `{outcome: count}` and totals, split by origin. */
  decisionStats() {
    if (this._cacheFresh(this._decisionsCache?.stats)) {
      return { ...this._decisionsCache.stats.value };
    }
    /** @type {Record<string, number>} */
    const byOutcome = {};
    const byOrigin = { review: 0, auto: 0 };
    let total = 0;
    for (const file of listJsonFiles(this.decisionDir)) {
      const data = this._readJsonCached(file);
      if (!data || typeof data.outcome !== 'string') continue;
      total += 1;
      byOutcome[data.outcome] = (byOutcome[data.outcome] ?? 0) + 1;
      byOrigin[isAutoDecision(data) ? 'auto' : 'review'] += 1;
    }
    const value = { total, byOutcome, byOrigin };
    this._decisionsCache = { ...(this._decisionsCache ?? {}), stats: { at: Date.now(), epoch: this._epoch(), value } };
    return { ...value };
  }

  /**
   * Recent decision records, newest first.
   *
   * Reviews are the default view: the per-turn activity log is instrumentation,
   * not a conclusion, and every caller that asked for "decisions" wanted the
   * reviews. Pass `includeAuto` to see both; `onlyAuto` for the log alone.
   *
   * @param {number} [limit]
   * @param {{includeAuto?: boolean, onlyAuto?: boolean}} [options]
   */
  decisionRecords(limit = 100, options = {}) {
    const includeAuto = options.includeAuto === true;
    const onlyAuto = options.onlyAuto === true;
    const cache = this._decisionsCache?.rows;
    const select = (/** @type {any} */ view) => {
      if (onlyAuto) return view.auto.slice(0, limit);
      if (includeAuto) {
        return [...view.reviews, ...view.auto]
          .sort((left, right) => String(right.timestamp).localeCompare(String(left.timestamp)))
          .slice(0, limit);
      }
      return view.reviews.slice(0, limit);
    };
    if (cache && cache.limit >= limit && this._cacheFresh(cache)) {
      return select(cache);
    }
    /** @type {any[]} */ const reviews = [];
    /** @type {any[]} */ const autos = [];
    for (const file of listJsonFiles(this.decisionDir)) {
      const data = this._readJsonCached(file);
      if (!data || typeof data.decision_id !== 'string') continue;
      const auto = isAutoDecision(data);
      const row = {
        decision_id: data.decision_id,
        decision: data.decision,
        kind: typeof data.kind === 'string' ? data.kind : 'review',
        origin: auto ? DECISION_ORIGIN.AUTO : DECISION_ORIGIN.REVIEW,
        risk_level: data.risk_level,
        outcome: data.outcome,
        approved: data.approved === true,
        reviewed: data.reviewed === true,
        irreversible: typeof data.irreversible === 'boolean' ? data.irreversible : null,
        recoverable_via: typeof data.recoverable_via === 'string' ? data.recoverable_via : '',
        thesis: data.thesis,
        antithesis: data.antithesis,
        reason: data.reason,
        timestamp: data.timestamp,
      };
      (auto ? autos : reviews).push(row);
    }
    const byNewest = (/** @type {any} */ a, /** @type {any} */ b) =>
      String(b.timestamp).localeCompare(String(a.timestamp));
    reviews.sort(byNewest);
    autos.sort(byNewest);
    const view = {
      at: Date.now(),
      epoch: this._epoch(),
      limit,
      reviews: reviews.slice(0, limit),
      auto: autos.slice(0, limit),
    };
    this._decisionsCache = {
      ...(this._decisionsCache ?? {}),
      rows: view,
    };
    return select(view);
  }

  // ---- contexts (archived conversation windows) -------------------------
  };
}
