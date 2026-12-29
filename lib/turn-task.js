/**
 * Turn-end maintenance task runner.
 *
 * Runs the file-heavy, synchronous store work that used to block the session
 * event loop: retention pruning, automatic snapshots, observed decision logs,
 * digest archiving and knowledge promotion. The same runner is used inside the
 * worker thread and as the explicit inline fallback when workers are disabled.
 */
import { MemoryStore } from './store.js';
import { isAutoSnapshot, planSnapshotPrune } from './snapshot.js';
import { errorMessage } from './errors.js';

/**
 * Keep automatic snapshots at or below the cap, deleting near-duplicates first.
 * @param {any} store
 * @param {number} max
 */
function pruneAutoSnapshots(store, max) {
  const rows = store.listSnapshots().filter(isAutoSnapshot);
  if (rows.length <= max) return [];
  /** @type {any[]} */
  const entries = [];
  for (const row of rows) {
    const data = store.loadSnapshot(row.snapshot_id);
    if (!data) continue;
    entries.push({
      snapshot_id: row.snapshot_id,
      name: row.name,
      timestamp: row.timestamp,
      state: data.state,
    });
  }
  const plan = planSnapshotPrune(entries, { max });
  for (const removed of plan.removed) store.removeSnapshot(removed.snapshot_id);
  return plan.removed;
}

/**
 * Execute one turn-end maintenance batch in store-root order.
 *
 * Every step records its own result so one failed layer never hides the
 * success of another. `wrote` tells the main thread whether its own store
 * caches need invalidation before scheduling the debounced RAG refresh.
 * @param {any} task
 */
export function runTurnMaintenanceTask(task = {}) {
  const store = new MemoryStore(String(task.storeRoot ?? ''), task.storeOptions ?? {});
  // The worker isolate has its own process-wide view cache. Drop it before
  // each task so writes from the main thread (tools, panel) are visible.
  try { store.invalidateCachedViews(); } catch { /* a fresh store has nothing cached */ }
  /** @type {any} */
  const result = {
    retention: null,
    snapshot: null,
    decision: null,
    tidy: null,
    knowledge: null,
    retentionAfterTidy: null,
    legacyContext: null,
    wrote: false,
  };
  try {
    if (task.retention === true) {
      try {
        store.pruneRetention();
        result.retention = { ok: true };
        result.wrote = true;
      } catch (error) {
        result.retention = { ok: false, error: errorMessage(error) };
      }
    }
    if (task.snapshot) {
      try {
        const info = store.snapshot(task.snapshot);
        const removed = pruneAutoSnapshots(store, Number(task.snapshotMax));
        result.snapshot = { ok: true, info, removed };
        result.wrote = true;
      } catch (error) {
        result.snapshot = { ok: false, error: errorMessage(error) };
      }
    }
    if (task.decision) {
      try {
        store.recordDecision(task.decision);
        result.decision = { ok: true };
        result.wrote = true;
      } catch (error) {
        result.decision = { ok: false, error: errorMessage(error) };
      }
    }
    if (task.tidy) {
      const tidy = task.tidy;
      try {
        if (tidy.digest) {
          store.stage({ content: tidy.digest, kind: 'digest', source: 'auto' });
          store.archive();
          result.wrote = true;
        }
        if (tidy.autoKnowledge !== false) {
          try {
            const promoted = store.promoteKnowledge({
              limit: tidy.autoKnowledgeLimit,
              queue: tidy.knowledgeReviewQueue === true,
            });
            const added = promoted?.added?.length ?? 0;
            const merged = promoted?.merged?.length ?? 0;
            result.knowledge = {
              ok: true,
              added,
              merged,
              queued: promoted?.queued?.length ?? 0,
              pending: promoted?.pending?.length ?? 0,
            };
            if (added > 0 || merged > 0) result.wrote = true;
          } catch (error) {
            result.knowledge = { ok: false, error: errorMessage(error) };
          }
        }
        try {
          store.pruneRetention();
          result.retentionAfterTidy = { ok: true };
          result.wrote = true;
        } catch (error) {
          result.retentionAfterTidy = { ok: false, error: errorMessage(error) };
        }
        if (tidy.legacyContext) {
          const workState = typeof store.loadWorkState === 'function' ? store.loadWorkState() : null;
          const saved = store.saveContext({
            ...tidy.legacyContext,
            ...(workState ? { work_state: workState } : {}),
          });
          result.legacyContext = {
            ok: true,
            context_id: saved?.context_id ?? '',
            turn_from: saved?.turn_from,
            turn_to: saved?.turn_to,
          };
          result.wrote = true;
        }
        result.tidy = { ok: true };
      } catch (error) {
        result.tidy = { ok: false, error: errorMessage(error) };
      }
    }
  } finally {
    try { store.close?.(); } catch { /* the worker is about to become idle */ }
  }
  return result;
}
