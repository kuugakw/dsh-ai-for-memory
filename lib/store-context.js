/**
 * MemoryStore context layer.
 *
 * Methods for the context layer, composed into the flat store prototype by
 * store.js (no inheritance between layers).
 */

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { hash40, nowIso, pad } from './ids.js';
import { listJsonFiles, readJson, writeJson } from './file-io.js';
import { withFileLock, withFileLockSync } from './file-locks.js';
import { isPlainFileId, nextCreationTick } from './store-core.js';
import { fitRawEvents } from './context.js';
import { formatWorkState, normalizeWorkState } from './work-state.js';

export { CONTEXT_LIST_TEXT_CHARS } from './context-record.js';


/** Internal metadata attached to one save result, never serialized. */
const CONTEXT_SAVE_META = Symbol('contextSaveMeta');

/**
 * @template {ReturnType<typeof import('./store-context-index.js').withContextIndex>} T
 * @param {T} Base
 */
export function withContext(Base) {
  return class MemoryStoreContext extends Base {
  /**
   * Store one archived conversation window.
   *
   * @param {{label?: string, sessionId?: string, turnFrom: number, turnTo: number,
   *   turns: Array<object>, text: string, chars: number, [key: string]: any}} input
   */
  saveContext(input) {
    this.init();
    const { sessionId, gate, saveLock } = this._contextSaveLocks(input);
    return withFileLockSync(gate, () => withFileLockSync(saveLock, () => {
      // Both sidecars are sharded by session, so this lock is the only shared
      // wait: another conversation never queues behind this body or these
      // writes. The legacy root files are aggregates rebuilt separately.
      const ranges = this._loadContextRangesForSession(sessionId);
      const result = this._saveContextLocked(input, ranges);
      return this._commitContextSave(sessionId, ranges, result);
    }, {
      timeoutMs: 10000,
      staleMs: 30000,
    }), { timeoutMs: 30000, staleMs: 30000 });
  }

  /**
   * Async twin of {@link saveContext}. Waiting for the per-session lock no
   * longer parks the event loop; the archive body itself is still written
   * synchronously under the lock (one file, already in memory).
   *
   * @param {any} input
   */
  async saveContextAsync(input) {
    this.init();
    const { sessionId, gate, saveLock } = this._contextSaveLocks(input);
    return withFileLock(gate, () => withFileLock(saveLock, async () => {
      const ranges = this._loadContextRangesForSession(sessionId);
      const result = this._saveContextLocked(input, ranges);
      return this._commitContextSaveAsync(sessionId, ranges, result);
    }, {
      timeoutMs: 10000,
      staleMs: 30000,
    }), { timeoutMs: 30000, staleMs: 30000 });
  }

  /**
   * Lock names for one save. Archive bodies from different conversations are
   * independent and both sidecars are sharded by session, so the save never
   * takes a root lock; the directory gate exists because a migration rewrites
   * these same context files under it.
   *
   * @param {any} input
   */
  _contextSaveLocks(input) {
    const sessionId = typeof input?.sessionId === 'string' ? input.sessionId : '';
    return {
      sessionId,
      gate: path.join(this.contextDir, '.write.lock'),
      saveLock: path.join(this.contextDir, `.save-${hash40(sessionId || 'shared').slice(0, 16)}.lock`),
    };
  }

  /**
   * The ranges row a save would write, without touching disk.
   *
   * @param {Record<string, any>} ranges
   * @param {any} meta
   */
  _nextContextRanges(ranges, meta) {
    const fresh = { ...ranges };
    if (meta.hasRange && meta.rangeKey !== '') {
      fresh[meta.rangeKey] = {
        context_id: meta.record.context_id,
        raw: meta.rawCount,
        turns: meta.record.turn_count,
        chars: meta.record.chars,
        label: meta.record.label,
        created_at: meta.record.created_at,
      };
    }
    return fresh;
  }

  /**
   * Persist the sidecars of a completed save and refresh the in-process views.
   * Sync flavour; {@link _commitContextSaveAsync} mirrors it for awaited code.
   *
   * @param {string} sessionId
   * @param {Record<string, any>} ranges
   * @param {any} result
   */
  _commitContextSave(sessionId, ranges, result) {
    const meta = /** @type {any} */ (result)[CONTEXT_SAVE_META];
    if (meta && meta.record) {
      if (meta.hasRange && meta.rangeKey !== '') {
        this._saveContextRangesForSession(sessionId, this._nextContextRanges(ranges, meta));
      }
      this._saveContextIndexRowForSession(sessionId, meta.record, meta.file);
    }
    this._bumpEpoch();
    this._invalidateContexts();
    delete /** @type {any} */ (result)[CONTEXT_SAVE_META];
    return result;
  }

  /**
   * @param {string} sessionId
   * @param {Record<string, any>} ranges
   * @param {any} result
   */
  async _commitContextSaveAsync(sessionId, ranges, result) {
    const meta = /** @type {any} */ (result)[CONTEXT_SAVE_META];
    if (meta && meta.record) {
      if (meta.hasRange && meta.rangeKey !== '') {
        await this._saveContextRangesForSessionAsync(sessionId, this._nextContextRanges(ranges, meta));
      }
      await this._saveContextIndexRowForSessionAsync(sessionId, meta.record, meta.file);
    }
    this._bumpEpoch();
    this._invalidateContexts();
    delete /** @type {any} */ (result)[CONTEXT_SAVE_META];
    return result;
  }

  /** Add one archive row to the shared metadata sidecar under its lock. @param {any} record @param {string} file */
  /** The locked body of {@link saveContext}. @param {any} input @param {any} ranges */
  _saveContextLocked(input, ranges) {
    const turnsInput = Array.isArray(input.turns) ? input.turns : [];
    let rawCount = Array.isArray(input.raw_events) ? input.raw_events.length : 0;
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId : '';
    // Only a window with real bounds can share an archive with an earlier one.
    // Callers that omit the range (ad-hoc archives) keep a file per call.
    const hasRange = Number.isInteger(Number(input.turnFrom)) && Number.isInteger(Number(input.turnTo));
    const rangeKey = hasRange ? `${sessionId}|${Number(input.turnFrom)}|${Number(input.turnTo)}` : '';
    const previous = hasRange && rangeKey !== '' ? ranges[rangeKey] : undefined;
    const incomingWorkState = input.work_state && typeof input.work_state === 'object'
      ? normalizeWorkState(input.work_state)
      : null;
    /** @type {any} */
    let reused = null;
    /** @type {any[] | null} */
    let mergedRawEvents = null;
    if (previous && typeof previous === 'object'
      && isPlainFileId(previous.context_id)
      && this._archiveExists(previous.context_id)) {
      const previousFile = path.join(this.contextDir, `${previous.context_id}.json`);
      const stored = readJson(previousFile);
      const previousRaw = Array.isArray(stored?.raw_events) ? stored.raw_events : [];
      const incomingRaw = Array.isArray(input.raw_events) ? input.raw_events : [];
      const previousTurnCount = Number(stored?.turn_count ?? previous.turns ?? 0);
      const previousChars = Number(stored?.chars ?? previous.chars ?? 0);
      const previousText = String(stored?.text ?? '');
      const previousSummary = String(stored?.model_summary ?? '');
      const incomingText = String(input.text ?? '');
      const incomingSummary = String(input.model_summary ?? '');
      const storedWorkState = stored?.work_state && typeof stored.work_state === 'object'
        ? normalizeWorkState(stored.work_state)
        : null;
      const workGrew = incomingWorkState !== null
        && formatWorkState(incomingWorkState) !== ''
        && formatWorkState(incomingWorkState) !== (storedWorkState ? formatWorkState(storedWorkState) : '');
      // The seq set is not the whole archive. A completed turn, rendered text
      // or a refreshed model summary can grow while every incoming raw event
      // seq is already stored; returning early in that case silently drops the
      // new recoverable content.
      const bodyGrew = turnsInput.length > previousTurnCount
        || Number(input.chars ?? 0) > previousChars
        || incomingText.length > previousText.length
        || (incomingSummary !== '' && incomingSummary !== previousSummary)
        || workGrew;
      const seqOf = (/** @type {any} */ event) => (
        event && Number.isInteger(event.seq) ? event.seq : null
      );
      const seqsComplete = (/** @type {any[]} */ events) => events.length > 0
        && events.every((event) => seqOf(event) !== null);
      if (seqsComplete(previousRaw) && seqsComplete(incomingRaw)) {
        // Partial (mid-turn) pressure resets clear disjoint step batches that
        // share the same turn bounds. Comparing row counts treated a new batch
        // as "no growth" (dropped) or "growth" (replaced the old one), so only
        // one batch ever survived. Union by event `seq` keeps every cleared
        // step, while a re-clear of the same steps still overwrites in place.
        //
        // `seq` is an identity, not an order: archives have held [20, 10]
        // because the surface seq is non-monotonic. A numeric sort here turned
        // a repeat save into [10, 20] and changed how restore rendered tool
        // calls and results. Map insertion order preserves the previous
        // archive's order; unseen incoming rows are appended in input order.
        const merged = new Map();
        for (const event of previousRaw) merged.set(seqOf(event), event);
        for (const event of incomingRaw) merged.set(seqOf(event), event);
        const mergedEvents = [...merged.values()];
        if (mergedEvents.length === previousRaw.length && !bodyGrew) {
          // Every incoming seq is already stored and the rendered body did not
          // grow: the archive already holds this batch, so leave it alone.
          return {
            context_id: previous.context_id,
            label: String(previous.label ?? input.label ?? 'manual'),
            created_at: String(previous.created_at ?? ''),
            turn_from: input.turnFrom,
            turn_to: input.turnTo,
            turn_count: Number(previous.turns ?? 0),
            chars: Number(previous.chars ?? 0),
            file: this.relative(path.join(this.contextDir, `${previous.context_id}.json`)),
          };
        }
        mergedRawEvents = mergedEvents;
        reused = previous;
      } else {
        // No seq metadata (older logs or ad-hoc archives): fall back to row
        // counts and refuse to shrink an archive that already holds more.
        const hasMoreRaw = rawCount > Number(previous.raw ?? 0);
        if (!hasMoreRaw && !bodyGrew) {
          return {
            context_id: previous.context_id,
            label: String(previous.label ?? input.label ?? 'manual'),
            created_at: String(previous.created_at ?? ''),
            turn_from: input.turnFrom,
            turn_to: input.turnTo,
            turn_count: Number(previous.turns ?? 0),
            chars: Number(previous.chars ?? 0),
            file: this.relative(path.join(this.contextDir, `${previous.context_id}.json`)),
          };
        }
        // Keep the already archived raw rows as well: this branch exists
        // because at least one side lacks seq metadata, not because the older
        // rows are disposable.
        if (previousRaw.length > 0) {
          const merged = [...previousRaw];
          const seen = new Set(previousRaw.map(seqOf)
            .filter(/** @param {any} seq */ (seq) => Number.isInteger(seq)));
          for (const event of incomingRaw) {
            const seq = seqOf(event);
            if (seq !== null && seen.has(seq)) continue;
            merged.push(event);
            if (seq !== null) seen.add(seq);
          }
          mergedRawEvents = merged;
        }
        reused = previous;
      }
    }
    const effectiveRawEvents = mergedRawEvents
      ?? (Array.isArray(input.raw_events) ? input.raw_events : []);
    rawCount = effectiveRawEvents.length;
    // Same reason as snapshots: `created_at` is what `listContexts` sorts by and
    // what an id-prefix restore resolves ties with, so it must not repeat. An
    // updated archive keeps its original tick: it is the same archive.
    const now = reused !== null && typeof reused.created_at === 'string' && reused.created_at !== ''
      ? new Date(reused.created_at)
      : new Date(nextCreationTick(Date.now()));
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
      + `_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    let contextId = reused !== null
      ? String(reused.context_id)
      : `context_${stamp}_${randomUUID().slice(0, 8)}`;
    while (reused === null && this._archiveExists(contextId)) {
      contextId = `context_${stamp}_${randomUUID().slice(0, 8)}`;
    }

    /** @type {any} */
    const record = {
      context_id: contextId,
      label: typeof input.label === 'string' && input.label.trim() !== '' ? input.label.trim() : 'manual',
      session_id: sessionId,
      created_at: nowIso(now),
      turn_from: input.turnFrom,
      turn_to: input.turnTo,
      turn_count: turnsInput.length,
      chars: input.chars ?? 0,
      turns: this.redactValue(turnsInput),
      text: this.redactText(input.text ?? ''),
    };
    // Snapshot the structured working set alongside the dialogue. The live
    // work-state file changes with every later task; this copy keeps the files,
    // commands, pending work and constraints that belonged to THIS archive.
    // Empty state is omitted so old record shapes stay unchanged.
    if (incomingWorkState !== null) {
      if (formatWorkState(incomingWorkState) !== '') record.work_state = incomingWorkState;
    } else if (reused !== null) {
      const stored = readJson(path.join(this.contextDir, `${contextId}.json`));
      if (stored?.work_state && typeof stored.work_state === 'object') {
        record.work_state = normalizeWorkState(stored.work_state);
      }
    }
    // Raw event rows preserve the original event payloads, including
    // tool/call arguments and developer messages. The rendered `turns`/`text`
    // fields are display-shaped; restore applies its own budget and tool-result
    // cap when reading these rows.
    if (effectiveRawEvents.length > 0) {
      // Conversation archives hold whatever was pasted into the chat; redact
      // the deep copy so restore shows [REDACTED:...] instead of the secret.
      // The size cap runs first: an archive with hundreds of megabytes of
      // tool output must not be deep-copied and redacted in full.
      const raws = fitRawEvents(effectiveRawEvents, this.contextRawBudgetBytes);
      record.raw_events = this.redactValue(raws);
    }
    if (typeof input.model_summary === 'string' && input.model_summary.trim() !== '') {
      record.model_summary = input.model_summary.trim();
    }
    // The summary and label are frequently copied from the last user message,
    // which is exactly where a pasted key lives. Redact the whole record so the
    // fields added outside the turns/text paths cannot bypass the boundary.
    if (this.redactSecrets) {
      Object.assign(record, this.redactValue(record));
      record.context_id = contextId;
    }
    const contextFile = path.join(this.contextDir, `${contextId}.json`);
    writeJson(contextFile, record);
    const saved = {
      context_id: record.context_id,
      label: record.label,
      created_at: record.created_at,
      turn_from: record.turn_from,
      turn_to: record.turn_to,
      turn_count: record.turn_count,
      chars: record.chars,
      file: this.relative(path.join(this.contextDir, `${contextId}.json`)),
    };
    /** @type {any} */ (saved)[CONTEXT_SAVE_META] = {
      record,
      file: contextFile,
      rawCount,
      hasRange,
      rangeKey,
    };
    return saved;
  }

  /** Context archive metadata, newest first. */
  listContexts() {
    if (this._cacheFresh(this._contextsCache)) return this._contextsCache.rows.slice();
    const rows = [];
    const index = this._loadContextIndex();
    let indexDirty = false;
    const seen = new Set();
    for (const file of listJsonFiles(this.contextDir)) {
      const meta = this._statOf(file);
      if (meta === null) continue;
      const name = path.basename(file);
      seen.add(name);
      // The sidecar row is valid while the file's mtime + size are unchanged.
      // This is what keeps a listing cheap: the archive body (the bulk of the
      // bytes) is read only when the pair does not match.
      const cached = index.files[name];
      // Rows written before `raw_count` existed are re-parsed once so the
      // listing can distinguish a 0/0 shell from a step archive.
      if (this._cacheEntryFresh(file, meta, cached, { generation: false })
        && cached.row && cached.row.raw_count !== undefined) {
        rows.push(cached.row);
        continue;
      }
      const data = this._readJsonCached(file, meta);
      const row = this._contextRowOf(data);
      if (!row) continue;
      index.files[name] = { ...this._cacheMetaOf(file, meta), row };
      indexDirty = true;
      rows.push(row);
    }
    for (const name of Object.keys(index.files)) {
      if (!seen.has(name)) {
        delete index.files[name];
        indexDirty = true;
      }
    }
    if (indexDirty) this._saveContextIndex(index, { bestEffort: true });
    rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    this._contextsCache = { at: Date.now(), epoch: this._epoch(), rows };
    return rows.slice();
  }

  };
}
