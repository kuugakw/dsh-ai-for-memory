/**
 * Turn-end background maintenance: retention, auto snapshots, decision records,
 * auto tidy results, queued clears and post-write cache/prefetch scheduling.
 *
 * The worker runs file-heavy work off the event loop; this module only stages
 * bounded inputs, chains per-session work and applies the results.
 */
import { errorMessage } from './errors.js';
import path from 'node:path';
import { buildContextSnapshot } from './context.js';
import { ownEventsOf } from './own-events.js';
import { collectTurnDigest } from './auto.js';
import { summarizeTurnActivity } from './turn-activity.js';
import { storeOptions } from './memory-context.js';
import { AUTO_SNAPSHOT_PREFIX } from './snapshot.js';
import { scheduleHotPrefetch } from './prefetch.js';
import { runTurnMaintenance } from './turn-async.js';
import { exceedsMaxTokens, formatPressure, overBudget, usagePercentOf } from './pressure.js';
import { isFeatureDisabled } from './tool-names.js';

/**
 * The memory root owns Git sync config; a session store root is nested below it.
 * @param {any} store
 */
function memoryRootOf(store) {
  const root = String(store?.root ?? '');
  if (root === '') return '';
  const parent = path.dirname(root);
  return path.basename(parent) === 'sessions' ? path.dirname(parent) : root;
}

/**
 * @param {{
 *   config: any,
 *   contextConfigOf?: (session: any) => any,
 *   deps: any,
 *   counters: Map<string, any>,
 *   pending: Map<string, any>,
 *   snapshotCounters: Map<string, any>,
 *   retentionChecked: Map<string, any>,
 *   turnEndChains: Map<string, Promise<void>>,
 *   storeOfSession: (session: any) => any,
 *   contextPressureOf: (session: any) => any,
 *   runClear: (session: any, kind?: string, meta?: any) => any,
 *   scheduleRagRefresh: (config: any, store: any) => void,
 *   shouldRunHotPrefetch: () => boolean,
 *   finishTurnInjection: (session: any, event: any, options?: {onlyIfPresent?: boolean, merge?: boolean}) => void,
 *   isDisposed: () => boolean,
 * }} input
 */
export function createTurnEndMaintenance(input) {
  const {
    config, deps, counters, pending, snapshotCounters, retentionChecked, turnEndChains,
    contextConfigOf,
    storeOfSession, contextPressureOf, runClear, scheduleRagRefresh, shouldRunHotPrefetch,
    finishTurnInjection, isDisposed,
  } = input;

  /** @param {{session: any, event: any, isSubagent: boolean}} args */
  const scheduleTurnEndMaintenance = ({ session, event, isSubagent }) => {
    const id = String(session?.id ?? '');
    const effective = contextConfigOf ? contextConfigOf(session) : config;

    // Resolve the session store once. The file-heavy retention, snapshot,
    // decision and tidy work below is handed to a worker thread; turn/end only
    // prepares bounded inputs and returns. The same store is still reused for
    // the small in-memory scheduling steps at the end of this handler.
    /** @type {any} */
    let turnEndStore;
    let turnEndStoreError = '';
    if (!isSubagent) {
      try {
        turnEndStore = storeOfSession(session);
        if (!turnEndStore) throw new Error('无法解析会话记忆根');
      } catch (error) {
        turnEndStore = undefined;
        turnEndStoreError = errorMessage(error);
      }
    }
    /** @type {any} */
    const maintenance = {
      storeRoot: turnEndStore?.root ?? '',
      storeOptions: turnEndStore ? storeOptions(config) : {},
      retention: false,
      snapshot: null,
      snapshotMax: effective.autoSnapshotMax,
      decision: null,
      tidy: null,
    };
    let maintenanceQueued = false;
    let tidyByRounds = false;
    let tidyCount = 0;

    // Retention is independent of auto-ledger tidying. Without this, the
    // default stagingRetentionDays=30 would never run unless autoEnabled was
    // on or the user manually archived something.
    if (!isSubagent && ((Number.isFinite(effective.stagingRetentionDays) ? effective.stagingRetentionDays : 30) > 0
      || (Number.isFinite(effective.contextRetentionDays) ? effective.contextRetentionDays : 0) > 0
      || (Number.isFinite(effective.decisionRetentionDays) ? effective.decisionRetentionDays : 0) > 0
      || (Number.isFinite(effective.autoDecisionRetentionDays) ? effective.autoDecisionRetentionDays : 90) > 0
      || (Number.isFinite(effective.backupRetentionDays) ? effective.backupRetentionDays : 0) > 0)) {
      if (!turnEndStore) {
        console.warn(`[ai-for-memory] 保留策略清理失败：${turnEndStoreError || '无法解析会话记忆根'}`);
      } else {
        const day = new Date().toISOString().slice(0, 10);
        if (retentionChecked.get(turnEndStore.root) !== day) {
          retentionChecked.set(turnEndStore.root, day);
          maintenance.retention = true;
          maintenanceQueued = true;
        }
      }
    }

    // Automatic exact snapshots run independently of the tidying switch: every
    // N turns the recent window is written to snapshots/. They are deliberately
    // not tied to `autoEnabled`, so a conversation can keep checkpoints while
    // automatic clearing stays off. Subagents never write them.
    if (!isSubagent && effective.autoSnapshot !== false) {
      const count = (snapshotCounters.get(id) ?? 0) + 1;
      if (count >= effective.autoSnapshotEvery) {
        snapshotCounters.delete(id);
        if (!turnEndStore) {
          console.error(`[ai-for-memory] 自动快照失败：${turnEndStoreError || '无法解析会话记忆根'}`);
        } else {
          try {
            const built = buildContextSnapshot(ownEventsOf(session), { maxChars: effective.maxContextChars });
            if (built) {
              maintenance.snapshot = {
                name: `${AUTO_SNAPSHOT_PREFIX}t${built.turnTo}`,
                state: {
                  kind: 'auto-snapshot',
                  session_id: id,
                  turn_from: built.turnFrom,
                  turn_to: built.turnTo,
                  turn_count: built.turnCount,
                  chars: built.chars,
                  text: built.text,
                },
                metadata: {
                  kind: 'auto-snapshot',
                  session_id: id,
                  turn_from: built.turnFrom,
                  turn_to: built.turnTo,
                },
              };
              maintenance.snapshotMax = effective.autoSnapshotMax;
              maintenanceQueued = true;
            }
          } catch (error) {
            console.error(`[ai-for-memory] 自动快照失败：${errorMessage(error)}`);
          }
        }
      } else {
        snapshotCounters.set(id, count);
      }
    }

    // Turn activity → decision layer: every completed turn that called a tool
    // gets one observed decision record (tools, failures, files touched). This
    // is independent of automatic tidying and is never mined into knowledge.
    if (!isSubagent && effective.autoDecisionLog !== false) {
      if (!turnEndStore) {
        console.warn(`[ai-for-memory] 自动决策记录失败：${turnEndStoreError || '无法解析会话记忆根'}`);
      } else {
        try {
          const activity = summarizeTurnActivity(ownEventsOf(session), id, event.data?.turn);
          if (activity) {
            maintenance.decision = activity;
            maintenanceQueued = true;
          }
        } catch (error) {
          console.warn(`[ai-for-memory] 自动决策记录失败：${errorMessage(error)}`);
        }
      }
    }

    // Automatic archiving never runs for subagents; a manual `clear` still
    // honors its pending request below.
    // The two triggers are independent: a pre-step 45% reset must not suppress
    // the every-N-rounds pass at turn/end, and an every-N-rounds pass must not
    // reset the round counter when it only fired because of usage.
    if (!isSubagent && effective.autoEnabled && !pending.has(id)) {
      // Two independent triggers share one tidy pass when both fire at the same
      // turn; otherwise each one runs on its own schedule.
      const count = (counters.get(id) ?? 0) + 1;
      const pressure = contextPressureOf(session);
      const periodicRounds = Number(effective.autoEveryRounds) || 0;
      const byRounds = periodicRounds > 0 && count >= periodicRounds;
      const byUsage = overBudget(pressure, effective.contextUsagePercent, effective.contextMaxTokens);
      if (!byRounds && !byUsage) {
        counters.set(id, count);
      } else {
        // Only the round trigger consumes the round counter. A usage-only pass
        // leaves it intact so a 2-round setting still fires after two rounds.
        if (byRounds) counters.delete(id);
        else counters.set(id, count);
        const trigger = byUsage ? 'usage' : 'rounds';
        const percent = usagePercentOf(pressure);
        const usageReason = exceedsMaxTokens(pressure, effective.contextMaxTokens)
          ? `上下文占用 ${formatPressure(pressure)} 超过绝对上限 ${effective.contextMaxTokens} tokens`
          : `上下文占用 ${formatPressure(pressure)} ≥ ${effective.contextUsagePercent}%`;
        console.info(`[ai-for-memory] 自动整理触发：${byUsage
          ? usageReason
          : `每 ${periodicRounds} 轮（当前占用 ${formatPressure(pressure)}）`}`);
        if (!turnEndStore) {
          if (byRounds) counters.set(id, count);
          console.error(`[ai-for-memory] 自动归档上下文失败：${turnEndStoreError || '无法解析会话记忆根'}`);
        } else {
          try {
            const events = ownEventsOf(session);
            const digestRounds = periodicRounds > 0
              ? periodicRounds
              : Math.max(1, Number(config.autoEveryRounds) || 1);
            const digest = isFeatureDisabled(config, 'aim_memory')
              ? '' : collectTurnDigest(events, digestRounds, effective.maxContentChars);
            const legacy = effective.topicalClear === false && trigger !== 'usage';
            /** @type {any} */
            const tidy = {
              digest: digest ?? '',
              autoKnowledge: effective.autoKnowledge !== false,
              autoKnowledgeLimit: effective.autoKnowledgeLimit,
              knowledgeReviewQueue: effective.knowledgeReviewQueue === true,
              trigger,
              percent,
              legacyExpected: legacy,
              legacyContext: null,
            };
            if (legacy) {
              // Legacy mode still snapshots the recent window before compacting.
              const snapshot = buildContextSnapshot(events, { maxChars: effective.maxContextChars });
              if (snapshot) {
                tidy.legacyContext = {
                  label: `auto-${effective.autoEveryRounds}rounds`,
                  sessionId: id,
                  ...snapshot,
                };
              }
            }
            maintenance.tidy = tidy;
            maintenanceQueued = true;
            tidyByRounds = byRounds;
            tidyCount = count;
          } catch (error) {
            // A failed digest/stage must not consume the round counter: otherwise
            // the summary is lost and the every-N-rounds trigger never fires
            // again until another full N rounds with no failure.
            if (byRounds) counters.set(id, count);
            console.error(`[ai-for-memory] 自动归档上下文失败：${errorMessage(error)}`);
          }
        }
      }
    }

    /** Consume one queued clear request after maintenance (or immediately when idle). */
    const consumePendingClear = () => {
      if (!pending.has(id)) return;
      const request = pending.get(id);
      pending.delete(id);
      const meta = request && typeof request === 'object' && !Array.isArray(request) ? request : {};
      const manual = request === 'manual' || (request && typeof request === 'object' && request.kind === 'manual');
      return runClear(session, manual ? 'manual' : 'auto', meta);
    };

    /**
     * Apply one worker batch's results on the main thread: log, warm caches,
     * queue a clear, prefetch and optionally schedule Git sync.
     * @param {any} result
     */
    const finishMaintenance = async (result) => {
      if (result) {
        if (maintenance.retention && result.retention?.ok === false) {
          console.warn(`[ai-for-memory] 保留策略清理失败：${result.retention.error}`);
        }
        if (maintenance.snapshot) {
          if (result.snapshot?.ok === true) {
            const info = result.snapshot.info;
            const removed = Array.isArray(result.snapshot.removed) ? result.snapshot.removed : [];
            const state = maintenance.snapshot.state;
            console.info(`[ai-for-memory] 自动快照：${info.snapshot_id}（第 ${state.turn_from}-${state.turn_to} 轮）`
              + (removed.length > 0
                ? `；清理 ${removed.length} 个（${removed.map((/** @type {any} */ row) => `${row.snapshot_id} 相似度 ${row.similarity}`).join('，')}）`
                : ''));
          } else {
            console.error(`[ai-for-memory] 自动快照失败：${result.snapshot?.error ?? '未知错误'}`);
          }
        }
        if (maintenance.decision && result.decision?.ok === false) {
          console.warn(`[ai-for-memory] 自动决策记录失败：${result.decision.error}`);
        }
        const tidyJob = maintenance.tidy;
        if (tidyJob) {
          if (result.tidy?.ok === true) {
            if (result.knowledge?.ok === false) {
              console.warn(`[ai-for-memory] 自动提炼知识失败：${result.knowledge.error}`);
            } else if (result.knowledge?.ok === true) {
              const promo = result.knowledge;
              if (promo.added > 0 || promo.merged > 0 || promo.queued > 0 || promo.pending > 0) {
                console.info(`[ai-for-memory] 自动提炼知识：新增 ${promo.added} 篇，合并 ${promo.merged} 篇`
                  + (promo.queued > 0 ? `，候选待确认 ${promo.queued} 条` : '')
                  + (promo.pending > 0 ? `，待确认更新 ${promo.pending} 条（未写入）` : ''));
              }
              if (!isFeatureDisabled(config, 'aim_search') && (promo.added > 0 || promo.merged > 0)) {
                try {
                  scheduleRagRefresh(config, turnEndStore);
                } catch (error) {
                  console.warn(`[ai-for-memory] 自动 RAG 刷新调度失败：${errorMessage(error)}`);
                }
              }
            }
            if (result.retentionAfterTidy?.ok === false) {
              console.warn(`[ai-for-memory] 保留策略清理失败：${result.retentionAfterTidy.error}`);
            }
            if (tidyJob.legacyExpected) {
              if (tidyJob.legacyContext && result.legacyContext?.ok === true) {
                const saved = result.legacyContext;
                pending.set(id, {
                  kind: 'auto',
                  reason: tidyJob.trigger,
                  percent: tidyJob.percent,
                  context: saved.context_id,
                });
                console.info(`[ai-for-memory] 自动整理：已归档上下文 ${saved.context_id}（第 ${saved.turn_from}-${saved.turn_to} 轮）`);
              }
            } else {
              pending.set(id, { kind: 'auto', reason: tidyJob.trigger, percent: tidyJob.percent });
            }
          } else {
            if (tidyByRounds) counters.set(id, tidyCount);
            console.error(`[ai-for-memory] 自动归档上下文失败：${result.tidy?.error ?? '未知错误'}`);
          }
        }
      } else {
        // The worker itself failed before returning a per-layer result.
        if (maintenance.retention) console.warn('[ai-for-memory] 保留策略清理失败：后台整理 worker 失败');
        if (maintenance.snapshot) console.error('[ai-for-memory] 自动快照失败：后台整理 worker 失败');
        if (maintenance.decision) console.warn('[ai-for-memory] 自动决策记录失败：后台整理 worker 失败');
        if (maintenance.tidy) {
          if (tidyByRounds) counters.set(id, tidyCount);
          console.error('[ai-for-memory] 自动归档上下文失败：后台整理 worker 失败');
        }
      }
      // The worker used its own MemoryStore instance; invalidate this store's
      // derived caches before the debounced RAG refresh reads knowledge again.
      if (result?.wrote && turnEndStore && typeof turnEndStore.refreshAfterExternalChange === 'function') {
        try {
          await turnEndStore.refreshAfterExternalChange();
        } catch (error) {
          console.warn(`[ai-for-memory] 轮末存储缓存刷新失败：${errorMessage(error)}`);
        }
      }
      if (isDisposed()) return;
      await consumePendingClear();
      // Warm the hot layer from the conversation's own history and schedule
      // optional Git sync only after the background writes have landed.
      if (!isSubagent && turnEndStore) {
        scheduleHotPrefetch(turnEndStore, config, { shouldRun: shouldRunHotPrefetch });
        if (typeof deps?.requestAutoSync === 'function') deps.requestAutoSync(memoryRootOf(turnEndStore));
      }
    };

    if (maintenanceQueued) {
      const runBatch = async () => {
        let result = null;
        try {
          result = await runTurnMaintenance(maintenance);
        } catch (error) {
          console.warn(`[ai-for-memory] 轮末后台整理失败：${errorMessage(error)}`);
        }
        if (isDisposed()) return;
        try {
          await finishMaintenance(result);
        } catch (error) {
          console.warn(`[ai-for-memory] 轮末后台整理失败：${errorMessage(error)}`);
        }
      };
      const previous = turnEndChains.get(id) ?? Promise.resolve();
      /** @type {Promise<void>} */
      let next;
      // runBatch handles its own failures, so a prior chain never needs an
      // error callback and the chain itself cannot reject unhandled.
      next = previous.then(runBatch).finally(() => {
        if (turnEndChains.get(id) === next) turnEndChains.delete(id);
        if (!isSubagent) finishTurnInjection?.(session, event, { onlyIfPresent: true, merge: true });
      });
      turnEndChains.set(id, next);
      return;
    }

    // No worker work was due; keep the original immediate clear/prefetch path.
    const flushInjection = () => {
      if (!isSubagent) finishTurnInjection?.(session, event, { onlyIfPresent: true, merge: true });
    };
    const clearWork = consumePendingClear();
    if (clearWork && typeof clearWork.then === 'function') void clearWork.finally(flushInjection);
    else flushInjection();
    if (!isSubagent) {
      const store = turnEndStore;
      if (store) {
        scheduleHotPrefetch(store, config, { shouldRun: shouldRunHotPrefetch });
        if (typeof deps?.requestAutoSync === 'function') deps.requestAutoSync(memoryRootOf(store));
      }
    }
  };

  return { scheduleTurnEndMaintenance };
}
