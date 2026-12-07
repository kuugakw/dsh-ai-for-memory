/**
 * MemoryStore context layer.
 *
 * Methods for the context layer, mixed into the store through inheritance
 * (see store.js for the final class).
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { listJsonFiles, nowIso, pad, readJson, writeJson } from './util.js';
import { isAutoSnapshot } from './snapshot.js';
import { isPlainFileId, nextCreationTick } from './store-core.js';
import { MemoryStoreSnapshot } from './store-snapshot.js';

export class MemoryStoreContext extends MemoryStoreSnapshot {
  /**
   * Store one archived conversation window.
   *
   * @param {{label?: string, sessionId?: string, turnFrom: number, turnTo: number,
   *   turns: Array<object>, text: string, chars: number, [key: string]: any}} input
   */
  saveContext(input) {
    this.init();
    // Same reason as snapshots: `created_at` is what `listContexts` sorts by and
    // what an id-prefix restore resolves ties with, so it must not repeat.
    const now = new Date(nextCreationTick(Date.now()));
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
      + `_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    let contextId = `context_${stamp}_${randomUUID().slice(0, 8)}`;
    while (fs.existsSync(path.join(this.contextDir, `${contextId}.json`))) {
      contextId = `context_${stamp}_${randomUUID().slice(0, 8)}`;
    }

    /** @type {any} */
    const record = {
      context_id: contextId,
      label: typeof input.label === 'string' && input.label.trim() !== '' ? input.label.trim() : 'manual',
      session_id: typeof input.sessionId === 'string' ? input.sessionId : '',
      created_at: nowIso(now),
      turn_from: input.turnFrom,
      turn_to: input.turnTo,
      turn_count: Array.isArray(input.turns) ? input.turns.length : 0,
      chars: input.chars ?? 0,
      turns: this.redactValue(Array.isArray(input.turns) ? input.turns : []),
      text: this.redactText(input.text ?? ''),
    };
    // Raw event rows preserve the original event payloads, including
    // tool/call arguments and developer messages. The rendered `turns`/`text`
    // fields are display-shaped; restore applies its own budget and tool-result
    // cap when reading these rows.
    if (Array.isArray(input.raw_events) && input.raw_events.length > 0) {
      // Conversation archives hold whatever was pasted into the chat; redact
      // the deep copy so restore shows [REDACTED:...] instead of the secret.
      record.raw_events = this.redactValue(input.raw_events);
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
    writeJson(path.join(this.contextDir, `${contextId}.json`), record);
    this._bumpEpoch();
    this._invalidateContexts();
    return {
      context_id: record.context_id,
      label: record.label,
      created_at: record.created_at,
      turn_from: record.turn_from,
      turn_to: record.turn_to,
      turn_count: record.turn_count,
      chars: record.chars,
      file: this.relative(path.join(this.contextDir, `${contextId}.json`)),
    };
  }

  /** Context archive metadata, newest first. */
  listContexts() {
    if (this._cacheFresh(this._contextsCache)) return this._contextsCache.rows.slice();
    const rows = [];
    for (const file of listJsonFiles(this.contextDir)) {
      const data = this._readJsonCached(file);
      if (!data || typeof data.context_id !== 'string') continue;
      rows.push({
        context_id: data.context_id,
        label: data.label ?? '',
        session_id: data.session_id ?? '',
        created_at: data.created_at ?? '',
        turn_from: data.turn_from ?? 0,
        turn_to: data.turn_to ?? 0,
        turn_count: data.turn_count ?? 0,
        chars: data.chars ?? 0,
        // The panel renders the archived text inside a collapsible row, so the
        // list carries a capped copy; the full text stays in contexts/<id>.json.
        text: typeof data.text === 'string' ? data.text.slice(0, 6000) : '',
        model_summary: typeof data.model_summary === 'string' ? data.model_summary.slice(0, 600) : '',
      });
    }
    rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    this._contextsCache = { at: Date.now(), epoch: this._epoch(), rows };
    return rows.slice();
  }

  /**
   * 统一恢复点：快照（结构化 state）与上下文归档（对话轮次）放在一条时间线上。
   *
   * 恢复时不该先判断「该找快照还是上下文」：这里按时间倒序给一张表，`kind`
   * 只是载荷类型（state / 对话），调用方拿到 id 再走各自的 restore 路径。
   *
   * @param {number} [limit]
   */
  restorePoints(limit = 50) {
    /** @type {any[]} */
    const rows = [];
    for (const snapshotRow of this.listSnapshots()) {
      rows.push({
        kind: 'snapshot',
        id: snapshotRow.snapshot_id,
        label: snapshotRow.name,
        created_at: snapshotRow.timestamp,
        size: snapshotRow.state_size,
        size_unit: 'bytes',
        auto: isAutoSnapshot(snapshotRow),
      });
    }
    for (const contextRow of this.listContexts()) {
      rows.push({
        kind: 'context',
        id: contextRow.context_id,
        label: contextRow.label,
        created_at: contextRow.created_at,
        size: contextRow.chars,
        size_unit: 'chars',
        turns: contextRow.turn_count,
        auto: false,
      });
    }
    // Missing/empty timestamps must not win a descending lexicographic sort:
    // String(undefined) === 'undefined', which is newer than every ISO stamp.
    const timeOf = (/** @type {any} */ row) => {
      const value = Date.parse(String(row?.created_at ?? ''));
      return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
    };
    rows.sort((left, right) => {
      const leftTime = timeOf(left);
      const rightTime = timeOf(right);
      if (leftTime === rightTime) return 0;
      if (leftTime === Number.NEGATIVE_INFINITY) return 1;
      if (rightTime === Number.NEGATIVE_INFINITY) return -1;
      return rightTime - leftTime;
    });
    return rows.slice(0, limit);
  }

  /** Load one archived context by exact id or id prefix. @param {any} idOrPrefix */
  loadContext(idOrPrefix) {    const value = String(idOrPrefix ?? '').trim();
    if (value === '') return null;
    const exact = isPlainFileId(value)
      ? this._readJsonCached(path.join(this.contextDir, `${value}.json`))
      : null;
    if (exact) return exact;
    let match = null;
    for (const row of this.listContexts()) {
      if (!row.context_id.startsWith(value)) continue;
      // Newest wins; the id breaks a tie so two archives written inside the same
      // coarse clock tick still resolve deterministically.
      const newer = !match
        || String(row.created_at) > String(match.created_at)
        || (String(row.created_at) === String(match.created_at)
          && String(row.context_id) > String(match.context_id));
      if (newer) match = row;
    }
    if (!match || !isPlainFileId(match.context_id)) return null;
    return this._readJsonCached(path.join(this.contextDir, `${match.context_id}.json`));
  }

  /** Record the last compaction attempt so the panel and status can show it. @param {any} input */
  writeCompactionStatus(input) {
    this.init();
    writeJson(this.compactionStatusFile, { at: nowIso(), ...input }, { durable: false });
  }

  /** Last compaction attempt, or null when none has run. */
  readCompactionStatus() {
    return readJson(this.compactionStatusFile);
  }

  // ---- overview ----------------------------------------------------------
}
