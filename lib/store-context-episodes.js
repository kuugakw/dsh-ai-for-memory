/**
 * Episodic corpus and search for the context layer.
 *
 * Archives and staged records are flattened into turn-level documents so the
 * existing retrieval engine can count and rank historical turns without
 * touching the knowledge index.
 */
import path from 'node:path';
import { search as searchDocs } from './retrieval.js';
import { RETRIEVAL_DEFAULTS } from './retrieval-defaults.js';
import { estimateHotBytes, hotDataCache } from './store-core.js';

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

/**
 * @template {ReturnType<typeof import('./store-context-read.js').withContextRead>} T
 * @param {T} Base
 */
export function withContextEpisodes(Base) {
  return class MemoryStoreContextEpisodes extends Base {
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
      : RETRIEVAL_DEFAULTS.topK;
    const requestedMode = String(options?.mode ?? RETRIEVAL_DEFAULTS.mode);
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
      if (this._cacheEntryFresh(file, stat, hot)) {
        for (const doc of hot.docs) docs.push(doc);
        continue;
      }
      const record = this.loadContext(meta.context_id);
      if (!record) continue;
      const built = episodeDocsOf(record);
      if (stat !== null) {
        hotDataCache.set(hotKey, {
          ...this._cacheMetaOf(file, stat),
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
  };
}
