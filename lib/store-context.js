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
import { estimateHotBytes, hotDataCache, isPlainFileId, nextCreationTick } from './store-core.js';
import { MemoryStoreSnapshot } from './store-snapshot.js';
import { fitRawEvents } from './context.js';
import { search as searchDocs } from './retrieval.js';

/** Hard cap for the episodic search index; newest episodes win. */
export const EPISODE_MAX_DOCS = 4000;

/**
 * Turn a stored context archive into searchable episode documents.
 *
 * Kept as a pure function so the per-archive hot cache can reuse the result
 * without touching the store.
 *
 * @param {any} record
 * @returns {any[]}
 */
function episodeDocsOf(record) {
  /** @type {any[]} */
  const docs = [];
  const turns = Array.isArray(record?.turns) ? record.turns : [];
  if (turns.length === 0) {
    if (typeof record?.text === 'string' && record.text.trim() !== '') {
      docs.push({
        doc_id: `${record.context_id}#text`,
        text: record.text,
        category: 'context',
        source: 'context',
        updated_at: record.created_at ?? '',
        kind: 'context',
        context_id: record.context_id,
        turn: 0,
        session_id: record.session_id ?? '',
        label: record.label ?? '',
        created_at: record.created_at ?? '',
        turn_from: record.turn_from ?? 0,
        turn_to: record.turn_to ?? 0,
      });
    }
    return docs;
  }
  for (const turn of turns) {
    const rendered = [
      turn?.user ? `[用户] ${String(turn.user)}` : '',
      turn?.assistant ? `[助手] ${String(turn.assistant)}` : '',
      !turn?.user && !turn?.assistant && turn?.text ? String(turn.text) : '',
    ].filter(Boolean).join('\n');
    if (rendered.trim() === '') continue;
    docs.push({
      doc_id: `${record.context_id}#turn${turn.turn ?? 0}`,
      text: rendered,
      category: 'context',
      source: 'context',
      updated_at: record.created_at ?? '',
      kind: 'context',
      context_id: record.context_id,
      turn: Number.isInteger(turn.turn) ? turn.turn : 0,
      session_id: record.session_id ?? '',
      label: record.label ?? '',
      created_at: record.created_at ?? '',
      turn_from: record.turn_from ?? 0,
      turn_to: record.turn_to ?? 0,
    });
  }
  return docs;
}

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
      // The size cap runs first: an archive with hundreds of megabytes of
      // tool output must not be deep-copied and redacted in full.
      const raws = fitRawEvents(input.raw_events, this.contextRawBudgetBytes);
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

  /**
   * The prefix replacement note ("续接包") that a hard reset writes into the
   * window.
   *
   * Rebuilding that note from the current window on every reset made the same
   * task read differently after each reset — the kept assistant message moved,
   * the anchor fell back to a follow-up, and the model's behavior drifted with
   * it. The note is therefore persisted next to the archives and reused
   * verbatim while its task anchor is unchanged; only a new substantive
   * request replaces it.
   *
   * @returns {string}
   */
  prefixNoteFile() {
    return path.join(this.contextDir, 'prefix-note.json');
  }

  /** @returns {{text: string, anchor: string, saved_at: string} | null} */
  loadPrefixNote() {
    try {
      const parsed = readJson(this.prefixNoteFile());
      if (!parsed || typeof parsed.text !== 'string' || parsed.text.trim() === '') return null;
      return {
        text: parsed.text,
        anchor: typeof parsed.anchor === 'string' ? parsed.anchor : '',
        saved_at: typeof parsed.saved_at === 'string' ? parsed.saved_at : '',
      };
    } catch {
      return null;
    }
  }

  /**
   * @param {{text: string, anchor?: string}} note
   * @returns {{text: string, anchor: string, saved_at: string}}
   */
  savePrefixNote(note) {
    this.init();
    const record = {
      text: String(note?.text ?? '').trim(),
      anchor: String(note?.anchor ?? ''),
      saved_at: nowIso(),
    };
    writeJson(this.prefixNoteFile(), record);
    return record;
  }

  /** Context archive metadata, newest first. */
  listContexts() {
    if (this._cacheFresh(this._contextsCache)) return this._contextsCache.rows.slice();
    const rows = [];
    for (const file of listJsonFiles(this.contextDir)) {
      const meta = this._statOf(file);
      if (meta === null) continue;
      const hotKey = `context-row:${file}`;
      const hot = hotDataCache.get(hotKey);
      if (hot !== undefined && hot.mtimeMs === meta.mtimeMs && hot.size === meta.size) {
        rows.push(hot.row);
        continue;
      }
      const data = this._readJsonCached(file, meta);
      if (!data || typeof data.context_id !== 'string') continue;
      const row = {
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
      };
      hotDataCache.set(hotKey, {
        mtimeMs: meta.mtimeMs,
        size: meta.size,
        row,
        bytes: estimateHotBytes(row),
      });
      rows.push(row);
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
  loadContext(idOrPrefix) {
    const value = String(idOrPrefix ?? '').trim();
    if (value === '') return null;
    let exact = null;
    if (isPlainFileId(value)) {
      const file = path.join(this.contextDir, `${value}.json`);
      const meta = this._statOf(file);
      const hotKey = `context-record:${file}`;
      const hot = meta === null ? undefined : hotDataCache.get(hotKey);
      if (meta !== null && hot !== undefined && hot.mtimeMs === meta.mtimeMs && hot.size === meta.size) {
        exact = hot.record;
      } else {
        exact = this._readJsonCached(file, meta);
        if (exact && meta !== null) {
          hotDataCache.set(hotKey, {
            mtimeMs: meta.mtimeMs,
            size: meta.size,
            record: exact,
            // The raw event rows can be much larger than `text`; use the file
            // size as a conservative weight for the parsed record.
            bytes: meta.size,
          });
        }
      }
    }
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

  /**
   * Searchable episodes: archived conversation turns plus process records.
   *
   * Knowledge documents are deliberately curated and lossy. This is the raw
   * layer's read path: it lets a caller find "that thing we discussed in turn
   * 12" without knowing the archive id first. The result still points at the
   * source archive/turn so a caller can restore or cite it.
   *
   * @param {string} query
   * @param {{topK?: number, mode?: 'bm25'|'vector'|'hybrid'}} [options]
   * @returns {Array<any>}
   */
  searchEpisodes(query, options = /** @type {any} */ ({})) {
    const text = typeof query === 'string' ? query.trim() : '';
    if (text === '') return [];
    const requestedTopK = Number(options?.topK);
    const topK = Number.isInteger(requestedTopK) && requestedTopK > 0
      ? Math.min(50, requestedTopK)
      : 5;
    const requestedMode = String(options?.mode ?? 'bm25');
    const mode = requestedMode === 'vector'
      ? 'vector'
      : requestedMode === 'hybrid' ? 'hybrid' : 'bm25';
    const docs = this.episodeDocuments();
    if (docs.length === 0) return [];
    const hits = searchDocs(docs, text, {
      mode,
      topK,
      detail: 'full',
      cacheScope: `${this.root}\u0000episodes`,
      recencyWeight: 0,
    });
    const byId = new Map(docs.map((doc) => [doc.doc_id, doc]));
    return hits.map((hit) => {
      const doc = byId.get(hit.doc_id);
      if (!doc) return null;
      return {
        ...hit,
        kind: doc.kind,
        context_id: doc.context_id,
        turn: doc.turn,
        session_id: doc.session_id,
        label: doc.label,
        created_at: doc.created_at,
        turn_from: doc.turn_from,
        turn_to: doc.turn_to,
        staging_kind: doc.staging_kind,
        verify: doc.verify,
        // Keep the source text; the tool clips it for display.
        source_text: String(doc.text),
      };
    }).filter(Boolean);
  }

  /**
   * Count matching episodes without formatting them. Useful for "how many
   * times did we discuss X" questions where top_k is the wrong shape.
   *
   * @param {string} query
   * @param {{mode?: 'bm25'|'vector'|'hybrid'}} [options]
   * @returns {{total: number, contexts: number, staging: number}}
   */
  countEpisodes(query, options = /** @type {any} */ ({})) {
    const text = typeof query === 'string' ? query.trim() : '';
    if (text === '') return { total: 0, contexts: 0, staging: 0 };
    const docs = this.episodeDocuments();
    if (docs.length === 0) return { total: 0, contexts: 0, staging: 0 };
    const requestedMode = String(options?.mode ?? 'bm25');
    const mode = requestedMode === 'vector'
      ? 'vector'
      : requestedMode === 'hybrid' ? 'hybrid' : 'bm25';
    const hits = searchDocs(docs, text, {
      mode,
      topK: docs.length,
      detail: 'full',
      cacheScope: `${this.root}\u0000episodes`,
      recencyWeight: 0,
    });
    const contextIds = new Set();
    let staging = 0;
    const byId = new Map(docs.map((doc) => [doc.doc_id, doc]));
    for (const hit of hits) {
      const doc = byId.get(hit.doc_id);
      if (doc?.kind === 'staging') staging += 1;
      else if (doc?.context_id) contextIds.add(doc.context_id);
    }
    return { total: hits.length, contexts: contextIds.size, staging };
  }

  /**
   * Build the episodic corpus. Context turns are one document each so the
   * result can name the exact turn; process records are one document each.
   * Archive/ is a derived view of staging/ and is skipped to avoid duplicates.
   */
  episodeDocuments() {
    /** @type {any[]} */
    const docs = [];
    for (const meta of this.listContexts()) {
      const file = path.join(this.contextDir, `${meta.context_id}.json`);
      const stat = this._statOf(file);
      const hotKey = `episode-docs:${file}`;
      const hot = stat === null ? undefined : hotDataCache.get(hotKey);
      if (stat !== null && hot !== undefined && hot.mtimeMs === stat.mtimeMs && hot.size === stat.size) {
        for (const doc of hot.docs) docs.push(doc);
        continue;
      }
      const record = this.loadContext(meta.context_id);
      if (!record) continue;
      const built = episodeDocsOf(record);
      if (stat !== null) {
        hotDataCache.set(hotKey, {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          docs: built,
          bytes: estimateHotBytes(built),
        });
      }
      for (const doc of built) docs.push(doc);
    }
    for (const record of this.stagingRecords()) {
      const content = String(record?.content ?? '').trim();
      if (content === '') continue;
      const id = String(record?.dedup_id ?? record?.id ?? '').trim();
      if (id === '') continue;
      docs.push({
        doc_id: `staging:${id}`,
        text: content,
        category: 'staging',
        source: 'staging',
        updated_at: String(record?.timestamp ?? record?.at ?? ''),
        kind: 'staging',
        context_id: '',
        turn: 0,
        session_id: '',
        label: '',
        created_at: String(record?.timestamp ?? record?.at ?? ''),
        turn_from: 0,
        turn_to: 0,
        staging_kind: String(record?.kind ?? ''),
        verify: String(record?.verify ?? ''),
      });
    }
    // The index is bounded. Newest first keeps current work reachable; older
    // archives remain recoverable by id even when they fall outside the cap.
    docs.sort((left, right) => String(right.updated_at ?? '').localeCompare(String(left.updated_at ?? '')));
    return docs.slice(0, EPISODE_MAX_DOCS);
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
