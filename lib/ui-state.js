/**
 * Build the JSON snapshot the Web panel renders.
 *
 * The panel can show one conversation, the shared layer, or every conversation
 * merged. This builder always receives an explicit list of sources, so merging
 * stays deterministic and each row keeps the conversation it came from.
 *
 * Everything is read from the filesystem on demand; limits keep the response
 * small enough to be useful in a panel and safe against a huge memory store.
 */

import { MemoryStore } from './store.js';
import { clip } from './text.js';
import { watchFreshnessFields } from './knowledge-watch.js';

const DEFAULT_LIMIT = 100;
const KNOWLEDGE_PAGE_SIZE = 200;
const KNOWLEDGE_PAGE_MAX = 500;
const KNOWLEDGE_OFFSET_MAX = 100000;
const KNOWLEDGE_QUERY_CACHE_MAX = 6;
/** Lowercase search text per normalized document; replaced documents get a new key. */
const knowledgeHaystacks = new WeakMap();
/** Per-store panel projection, keyed on the store's stable documents cache. */
const knowledgePanelCache = new WeakMap();

/**
 * Lowercased search text for one document, cached by stable document object.
 * @param {any} doc
 */
function knowledgeHaystack(doc) {
  let haystack = knowledgeHaystacks.get(doc);
  if (haystack === undefined) {
    haystack = [
      doc.doc_id,
      doc.category,
      doc.source,
      Array.isArray(doc.tags) ? doc.tags.join(' ') : '',
      doc.url,
      doc.text,
    ].map((value) => String(value ?? '').toLowerCase()).join('\n');
    knowledgeHaystacks.set(doc, haystack);
  }
  return haystack;
}

/**
 * Rows whose search text contains every code unit of `query`, used as the
 * starting candidate set for an exact substring check.
 *
 * A per-character bitset is built lazily on the first keyword filter. A
 * projection is rebuilt whenever the document array changes, so the bitset
 * never outlives the rows it indexes.
 *
 * @param {any} projection
 * @param {string} query
 * @returns {any[]}
 */
function knowledgeIndexedRows(projection, query) {
  let index = projection.keywordIndex;
  if (!index) {
    const wordCount = Math.ceil(projection.rows.length / 32);
    /** @type {Map<number, {bits: Uint32Array, last: number}>} */
    const chars = new Map();
    for (let rowIndex = 0; rowIndex < projection.rows.length; rowIndex += 1) {
      const haystack = knowledgeHaystack(projection.rows[rowIndex].doc);
      for (let at = 0; at < haystack.length; at += 1) {
        const code = haystack.charCodeAt(at);
        let entry = chars.get(code);
        if (!entry) {
          entry = { bits: new Uint32Array(wordCount), last: -1 };
          chars.set(code, entry);
        }
        if (entry.last !== rowIndex) {
          entry.bits[rowIndex >>> 5] |= 1 << (rowIndex & 31);
          entry.last = rowIndex;
        }
      }
    }
    index = { wordCount, chars };
    projection.keywordIndex = index;
  }
  if (query === '') return [];
  const first = index.chars.get(query.charCodeAt(0));
  if (!first) return [];
  const candidates = first.bits.slice();
  for (let at = 1; at < query.length; at += 1) {
    const entry = index.chars.get(query.charCodeAt(at));
    if (!entry) return [];
    for (let word = 0; word < index.wordCount; word += 1) {
      candidates[word] &= entry.bits[word];
    }
  }
  const rows = [];
  for (let word = 0; word < index.wordCount; word += 1) {
    let bits = candidates[word] >>> 0;
    while (bits !== 0) {
      const lowest = bits & -bits;
      const rowIndex = (word << 5) + (31 - Math.clz32(lowest));
      if (rowIndex < projection.rows.length) {
        const row = projection.rows[rowIndex];
        if (query.length === 1 || knowledgeHaystack(row.doc).includes(query)) rows.push(row);
      }
      bits = (bits ^ lowest) >>> 0;
    }
  }
  return rows;
}

/**
 * Keyword filter results for one projection, cached by the normalized query.
 * @param {any} projection
 * @param {string} query
 * @returns {any[]}
 */
function knowledgeKeywordRows(projection, query) {
  const cached = projection.keywords.get(query);
  if (cached) return cached;
  let rows;
  if (projection.keywordIndex) {
    rows = knowledgeIndexedRows(projection, query);
  } else {
    // A single query (or a prefix chain while typing) is cheaper as a direct
    // substring scan than paying to build the whole character index up front.
    // Once the query jumps away from cached prefixes, build the index so later
    // jumps, pagination and filter changes can reuse bitmap intersections.
    let prefixRows = null;
    let prefixLength = 0;
    for (const [cachedQuery, cachedRows] of projection.keywords) {
      if (cachedQuery.length > prefixLength && query.startsWith(cachedQuery)) {
        prefixRows = cachedRows;
        prefixLength = cachedQuery.length;
      }
    }
    if (prefixRows !== null) {
      rows = [];
      for (const row of prefixRows) {
        if (knowledgeHaystack(row.doc).includes(query)) rows.push(row);
      }
    } else if (projection.keywords.size === 0) {
      rows = [];
      for (const row of projection.rows) {
        if (knowledgeHaystack(row.doc).includes(query)) rows.push(row);
      }
    } else {
      rows = knowledgeIndexedRows(projection, query);
    }
  }
  if (projection.keywords.size >= KNOWLEDGE_QUERY_CACHE_MAX) {
    projection.keywords.delete(/** @type {string} */ (projection.keywords.keys().next().value));
  }
  projection.keywords.set(query, rows);
  return rows;
}

/**
 * Normalize the accepted argument shapes.
 *
 * A bare `MemoryStore` keeps working (it becomes the shared source), which is
 * what the store-level tests and older callers use.
 *
 * @param {MemoryStore|Array<any>} input
 */
function normalizeSources(input) {
  if (input instanceof MemoryStore || (input && typeof /** @type {any} */ (input).stagingDir === 'string')) {
    return [{ store: input, scope: 'shared', key: '', sessionId: '', label: '共享' }];
  }
  if (!Array.isArray(input)) return [];
  return input.filter((source) => source && source.store);
}

/** Attach the origin conversation to one row. */
/**
 * @param {any} row
 * @param {any} source
 * @param {Record<string, any>} [extra]
 */
function withSource(row, source, extra = {}) {
  return {
    ...row,
    ...extra,
    session_key: source.key ?? '',
    session_id: source.sessionId ?? '',
    session_label: source.label ?? '',
    session_scope: source.scope ?? 'session',
    session_owned: source.owned === undefined ? true : source.owned === true,
  };
}

/**
 * Keep only the first `limit` rows in comparator order. `compare` has the same
 * contract as Array#sort: negative when `left` belongs before `right`. Equal
 * rows keep insertion order, matching a stable sort followed by slice().
 *
 * @param {any[]} rows
 * @param {any} row
 * @param {(left: any, right: any) => number} compare
 * @param {number} limit
 */
function keepPanelRow(rows, row, compare, limit) {
  if (rows.length >= limit) {
    if (compare(row, rows[rows.length - 1]) >= 0) return;
    rows.pop();
  }
  let at = rows.length;
  while (at > 0 && compare(row, rows[at - 1]) < 0) at -= 1;
  rows.splice(at, 0, row);
}

/**
 * Sort a projection's rows by a doc-only field and keep the small result cache
 * on that projection. Usage-dependent sorts (`hits`/`weight`) deliberately do
 * not use this path because their values can change without a document write.
 *
 * @param {{sorted: Map<string, any[]>}} projection
 * @param {any[]} rows
 * @param {'updated'|'confidence'} sort
 * @param {string} key
 */
function sortedKnowledgeRows(projection, rows, sort, key) {
  let sorted = projection.sorted.get(key);
  if (sorted) return sorted;
  sorted = rows.slice().sort(sort === 'confidence'
    ? (left, right) => Number(right.doc.confidence ?? 0) - Number(left.doc.confidence ?? 0)
    : (left, right) => String(right.doc.updated_at ?? right.doc.created_at ?? '')
      .localeCompare(String(left.doc.updated_at ?? left.doc.created_at ?? '')));
  if (projection.sorted.size >= KNOWLEDGE_QUERY_CACHE_MAX) {
    projection.sorted.delete(/** @type {string} */ (projection.sorted.keys().next().value));
  }
  projection.sorted.set(key, sorted);
  return sorted;
}

/**
 * @param {MemoryStore|Array<{store: MemoryStore, scope?: string, key?: string,
 *   sessionId?: string, label?: string}>} input
 * @param {{limit?: number, [key: string]: any}} [options]
 */
export function buildUiState(input, options = /** @type {any} */ ({})) {
  const limit = typeof options.limit === 'number' && Number.isInteger(options.limit) && options.limit > 0 ? options.limit : DEFAULT_LIMIT;
  const sources = normalizeSources(input);
  const requestedKnowledgeLimit = Number(options.knowledgeLimit ?? options.knowledgePageSize);
  const knowledgeLimit = Number.isInteger(requestedKnowledgeLimit) && requestedKnowledgeLimit > 0
    ? Math.min(KNOWLEDGE_PAGE_MAX, requestedKnowledgeLimit)
    : KNOWLEDGE_PAGE_SIZE;
  const requestedKnowledgeOffset = Number(options.knowledgeOffset ?? 0);
  const knowledgeOffset = Number.isInteger(requestedKnowledgeOffset) && requestedKnowledgeOffset >= 0
    ? Math.min(KNOWLEDGE_OFFSET_MAX, requestedKnowledgeOffset)
    : 0;
  const knowledgeCategory = typeof options.knowledgeCategory === 'string'
    && options.knowledgeCategory.trim() !== '' && options.knowledgeCategory.trim() !== 'all'
    ? options.knowledgeCategory.trim() : '';
  const knowledgeSource = typeof options.knowledgeSource === 'string'
    && options.knowledgeSource.trim() !== '' && options.knowledgeSource.trim() !== 'all'
    ? options.knowledgeSource.trim() : '';
  const knowledgeStatus = ['verified', 'unverified'].includes(options.knowledgeStatus)
    ? options.knowledgeStatus : '';
  const knowledgeSort = ['updated', 'confidence', 'hits', 'weight'].includes(options.knowledgeSort)
    ? options.knowledgeSort : 'updated';
  const knowledgeQuery = typeof options.knowledgeQuery === 'string'
    ? options.knowledgeQuery.trim().toLowerCase() : '';
  const knowledgeKeys = Array.isArray(options.knowledgeKeys)
    ? new Set(options.knowledgeKeys.slice(0, 200).map((value) => String(value)).filter((value) => value !== ''))
    : null;
  const knowledgeKeepLimit = knowledgeOffset + knowledgeLimit;
  const needsKnowledgeMeta = knowledgeSort === 'hits' || knowledgeSort === 'weight';
  const knowledgeHasFilter = knowledgeCategory !== '' || knowledgeSource !== ''
    || knowledgeStatus !== '' || knowledgeQuery !== '' || knowledgeKeys !== null;
  const knowledgeFilterKey = [
    knowledgeCategory,
    knowledgeSource,
    knowledgeStatus,
    knowledgeQuery,
    knowledgeKeys === null ? '*' : [...knowledgeKeys].sort().join('\u0001'),
  ].join('\u0000');

  /** @type {any[]} */ const stagingRows = [];
  /** @type {Map<string, {category: string, count: number, entries: any[]}>} */
  const archiveGroups = new Map();
  /** @type {any[]} */ const snapshotRows = [];
  /** @type {Array<{doc: any, source: any, hits: number, weight: number, last_used_at: string}>} */
  const knowledgeMatches = [];
  let knowledgeTotal = 0;
  let knowledgeMatchedTotal = 0;
  const knowledgeFacets = {
    categories: /** @type {Set<string>} */ (new Set()),
    sources: /** @type {Set<string>} */ (new Set()),
  };
  /** @type {Map<any, {usage: any, weights: any}>} */
  const knowledgeSourceMeta = new Map();
  /** @type {any[]} */ const knowledgeConceptRows = [];
  /** @type {any[]} */ const knowledgeRelationRows = [];
  /** @type {any[]} */ const knowledgePendingRows = [];
  /** @type {any[]} */ const knowledgeConflictRows = [];
  let knowledgeConflictOpen = 0;
  /** @type {any[]} */ const decisionRows = [];
  /** @type {any[]} */ const decisionAutoRows = [];
  /** @type {any[]} */ const contextRows = [];
  const counts = {
    staging: 0, archive: 0, snapshots: 0, knowledge: 0, decisions: 0, decisionsAuto: 0, contexts: 0,
  };
  const decisionsByOutcome = /** @type {Record<string, number>} */ ({});
  /** @type {(left: any, right: any) => number} */
  const byTimestampDesc = (left, right) => String(right.timestamp).localeCompare(String(left.timestamp));
  /** @type {(left: any, right: any) => number} */
  const byCreatedDesc = (left, right) => String(right.created_at).localeCompare(String(left.created_at));
  /** @type {(left: any, right: any) => number} */
  const byIdDesc = (left, right) => String(right.snapshot_id).localeCompare(String(left.snapshot_id));
  /** @type {(left: any, right: any) => number} */
  const bySnapshotDesc = (left, right) => String(right.timestamp).localeCompare(String(left.timestamp))
    || byIdDesc(left, right);
  /** @type {(left: any, right: any) => number} */
  const byPendingDesc = (left, right) => String(right.last_seen_at ?? '')
    .localeCompare(String(left.last_seen_at ?? ''));
  /** @type {(left: any, right: any) => number} */
  const byConflictDesc = (left, right) => String(right.at ?? '').localeCompare(String(left.at ?? ''));
  /** @type {(left: any, right: any) => number} */
  const byNameAsc = (left, right) => String(left.name).localeCompare(String(right.name));
  /** @type {(left: any, right: any) => number} */
  const byRelationOrder = (left, right) => Number(right.weight ?? 0) - Number(left.weight ?? 0)
    || String(right.updated_at ?? '').localeCompare(String(left.updated_at ?? ''));
  /** @type {(left: any, right: any) => number} */
  const compareKnowledge = (left, right) => {
    if (knowledgeSort === 'confidence') {
      return Number(right.doc.confidence ?? 0) - Number(left.doc.confidence ?? 0);
    }
    if (knowledgeSort === 'hits') return right.hits - left.hits;
    if (knowledgeSort === 'weight') return right.weight - left.weight;
    return String(right.doc.updated_at ?? right.doc.created_at ?? '')
      .localeCompare(String(left.doc.updated_at ?? left.doc.created_at ?? ''));
  };

  for (const source of sources) {
    const store = source.store;

    const staged = store.stagingRecords();
    counts.staging += staged.length;
    for (const row of staged) keepPanelRow(stagingRows, withSource(row, source), byTimestampDesc, limit);

    const archived = store.archiveStats();
    for (const [category, count] of Object.entries(archived)) {
      counts.archive += count;
      let group = archiveGroups.get(category);
      if (!group) {
        group = { category, count: 0, entries: [] };
        archiveGroups.set(category, group);
      }
      group.count += count;
      for (const entry of store.archiveEntries(category, 20)) {
        keepPanelRow(group.entries, withSource({ ...entry, category }, source), byTimestampDesc, 40);
      }
    }

    const snapshots = store.listSnapshots();
    counts.snapshots += snapshots.length;
    for (const row of snapshots) {
      keepPanelRow(snapshotRows, withSource(row, source), bySnapshotDesc, 30);
    }

    const docs = store.documents();
    counts.knowledge += docs.length;
    knowledgeTotal += docs.length;
    if (docs.length > 0) {
      let sourceMeta = null;
      if (needsKnowledgeMeta) {
        sourceMeta = knowledgeSourceMeta.get(source);
        if (!sourceMeta) {
          sourceMeta = {
            usage: typeof store.knowledgeUsage === 'function' ? store.knowledgeUsage() : {},
            weights: typeof store.knowledgeWeights === 'function' ? store.knowledgeWeights() : {},
          };
          knowledgeSourceMeta.set(source, sourceMeta);
        }
      }
      const stableDocs = store._documentsCache && Array.isArray(store._documentsCache.docs)
        ? store._documentsCache.docs : null;
      let projection = stableDocs ? knowledgePanelCache.get(store) : null;
      if (!projection || projection.docs !== stableDocs) {
        const rows = [];
        const categories = new Set();
        const sourceValues = new Set();
        const byCategory = new Map();
        const bySource = new Map();
        const byStatus = {
          verified: /** @type {any[]} */ ([]),
          unverified: /** @type {any[]} */ ([]),
        };
        const byKey = new Map();
        for (let order = 0; order < docs.length; order += 1) {
          const doc = docs[order];
          const category = String(doc.category ?? '');
          const sourceValue = String(doc.source ?? 'unknown');
          const provenance = typeof doc.provenance === 'string' && doc.provenance !== ''
            ? doc.provenance : '';
          if (category !== '') categories.add(category);
          sourceValues.add(sourceValue);
          if (provenance !== '') sourceValues.add(provenance);
          const row = {
            order,
            doc,
            category,
            sourceValue,
            provenance,
            verified: doc.verified === true,
            key: `${source.key ?? ''}:${String(doc.doc_id)}`,
          };
          rows.push(row);
          byKey.set(row.key, row);
          const categoryRows = byCategory.get(category);
          if (categoryRows) categoryRows.push(row);
          else if (category !== '') byCategory.set(category, [row]);
          const sourceRows = bySource.get(sourceValue);
          if (sourceRows) sourceRows.push(row);
          else bySource.set(sourceValue, [row]);
          if (provenance !== '' && provenance !== sourceValue) {
            const provenanceRows = bySource.get(provenance);
            if (provenanceRows) provenanceRows.push(row);
            else bySource.set(provenance, [row]);
          }
          (row.verified ? byStatus.verified : byStatus.unverified).push(row);
        }
          projection = {
            docs: stableDocs,
            rows,
          categories,
          sourceValues,
          byCategory,
          bySource,
            byStatus,
            byKey,
            matches: /** @type {Map<string, any[]>} */ (new Map()),
            keywords: /** @type {Map<string, any[]>} */ (new Map()),
            keywordIndex: /** @type {any} */ (null),
            sorted: /** @type {Map<string, any[]>} */ (new Map()),
          };
        if (stableDocs) knowledgePanelCache.set(store, projection);
      }
      for (const category of projection.categories) knowledgeFacets.categories.add(category);
      for (const value of projection.sourceValues) knowledgeFacets.sources.add(value);
      let candidateRows;
      if (!knowledgeHasFilter) {
        knowledgeMatchedTotal += projection.rows.length;
        candidateRows = knowledgeSort === 'updated' || knowledgeSort === 'confidence'
          ? sortedKnowledgeRows(projection, projection.rows, knowledgeSort, knowledgeSort)
            .slice(0, knowledgeKeepLimit)
          : projection.rows;
      } else {
        let matched = projection.matches.get(knowledgeFilterKey);
        if (!matched) {
          matched = [];
          /** @type {any[] | null} */
          let keywordRows = null;
          if (knowledgeQuery !== '') keywordRows = knowledgeKeywordRows(projection, knowledgeQuery);
          /** @type {any[]} */
          let candidates = projection.rows;
          if (knowledgeKeys !== null) {
            const selected = [];
            for (const key of knowledgeKeys) {
              const row = projection.byKey.get(key);
              if (row) selected.push(row);
            }
            selected.sort((left, right) => left.order - right.order);
            candidates = selected;
          }
          if (knowledgeCategory !== '') {
            const categoryRows = projection.byCategory.get(knowledgeCategory) ?? [];
            if (categoryRows.length < candidates.length) candidates = categoryRows;
          }
          if (knowledgeSource !== '') {
            const sourceRows = projection.bySource.get(knowledgeSource) ?? [];
            if (sourceRows.length < candidates.length) candidates = sourceRows;
          }
          if (knowledgeStatus === 'verified' || knowledgeStatus === 'unverified') {
            const statusRows = knowledgeStatus === 'verified'
              ? projection.byStatus.verified : projection.byStatus.unverified;
            if (statusRows.length < candidates.length) candidates = statusRows;
          }
          if (keywordRows !== null && keywordRows.length < candidates.length) {
            candidates = keywordRows;
          }
          const keywordVerified = keywordRows !== null && candidates === keywordRows;
          for (const row of candidates) {
            if (knowledgeCategory !== '' && row.category !== knowledgeCategory) continue;
            if (knowledgeSource !== ''
              && row.sourceValue !== knowledgeSource
              && row.provenance !== knowledgeSource) continue;
            if (knowledgeStatus === 'verified' && !row.verified) continue;
            if (knowledgeStatus === 'unverified' && row.verified) continue;
            if (knowledgeKeys !== null && !knowledgeKeys.has(row.key)) continue;
            if (knowledgeQuery !== '' && !keywordVerified) {
              if (!knowledgeHaystack(row.doc).includes(knowledgeQuery)) continue;
            }
            matched.push(row);
          }
          if (projection.matches.size >= KNOWLEDGE_QUERY_CACHE_MAX) {
            projection.matches.delete(/** @type {string} */ (projection.matches.keys().next().value));
          }
          projection.matches.set(knowledgeFilterKey, matched);
        }
        knowledgeMatchedTotal += matched.length;
        candidateRows = knowledgeSort === 'updated' || knowledgeSort === 'confidence'
          ? sortedKnowledgeRows(projection, matched, knowledgeSort, `${knowledgeFilterKey}\u0000${knowledgeSort}`)
            .slice(0, knowledgeKeepLimit)
          : matched;
      }
      for (const row of candidateRows) {
        const doc = row.doc;
        const hit = sourceMeta ? sourceMeta.usage[doc.doc_id] : null;
        const rawWeight = sourceMeta ? Number(sourceMeta.weights[doc.doc_id] ?? 0) : 0;
        keepPanelRow(knowledgeMatches, {
          doc,
          source,
          hits: Number.isInteger(hit?.count) ? hit.count : 0,
          weight: Number.isFinite(rawWeight) ? rawWeight : 0,
          last_used_at: typeof hit?.at === 'string' ? hit.at : '',
        }, compareKnowledge, knowledgeKeepLimit);
      }
    }
    for (const row of store.pendingPromotions()) {
      keepPanelRow(knowledgePendingRows, withSource(row, source), byPendingDesc, 50);
    }
    if (typeof store.graphSnapshot === 'function') {
      const graph = store.graphSnapshot();
      for (const concept of graph.concepts ?? []) {
        keepPanelRow(knowledgeConceptRows, withSource(concept, source), byNameAsc, 200);
      }
      for (const relation of graph.relations ?? []) {
        keepPanelRow(knowledgeRelationRows, withSource(relation, source), byRelationOrder, 200);
      }
    }
    const conflicts = store.conflictLog(50);
    // `open` is computed from the whole log; the panel list is intentionally
    // capped at 50 rows, so counting the returned items would stop at 50.
    knowledgeConflictOpen += conflicts.open;
    for (const row of conflicts.items) {
      keepPanelRow(knowledgeConflictRows, withSource(row, source), byConflictDesc, 50);
    }

    const stats = store.decisionStats();
    // The badge must describe the same review rows the list shows; the auto
    // activity log is counted separately and excluded from decisionRecords().
    const autoDecisions = Number(stats.byOrigin?.auto ?? 0);
    counts.decisions += Math.max(0, Number(stats.total ?? 0) - autoDecisions);
    counts.decisionsAuto = (counts.decisionsAuto ?? 0) + autoDecisions;
    for (const [outcome, value] of Object.entries(stats.byOutcome)) {
      decisionsByOutcome[outcome] = (decisionsByOutcome[outcome] ?? 0) + value;
    }
    // Reviews are the default view; the per-turn activity log is fetched apart so
    // the panel can show it behind a toggle instead of flooding the list.
    for (const row of store.decisionRecords(limit)) {
      keepPanelRow(decisionRows, withSource(row, source), byTimestampDesc, limit);
    }
    for (const row of store.decisionRecords(Math.min(limit, 50), { onlyAuto: true })) {
      keepPanelRow(decisionAutoRows, withSource(row, source), byTimestampDesc, limit);
    }

    const contexts = store.listContexts();
    counts.contexts += contexts.length;
    for (const row of contexts) keepPanelRow(contextRows, withSource(row, source), byCreatedDesc, limit);
  }

  const staging = stagingRows
    .sort((left, right) => String(right.timestamp).localeCompare(String(left.timestamp)))
    .slice(0, limit)
    .map((row) => ({
      dedup_id: row.dedup_id,
      kind: row.kind,
      content: clip(row.content, 2000),
      source: row.source,
      risk: row.risk,
      verify: row.verify,
      timestamp: row.timestamp,
      entry_index: row.entry_index,
      session_key: row.session_key,
      session_id: row.session_id,
      session_label: row.session_label,
      session_scope: row.session_scope,
    }));

  const archive = [...archiveGroups.values()]
    .map((group) => ({
      category: group.category,
      count: group.count,
      entries: group.entries
        .sort(byTimestampDesc)
        .slice(0, 40)
        .map((row) => ({
          dedup_id: row.dedup_id,
          content: clip(row.content, 2000),
          kind: row.kind,
          risk: row.risk,
          verify: row.verify,
          source: row.source,
          timestamp: row.timestamp,
          category: row.category,
          session_key: row.session_key,
          session_id: row.session_id,
          session_label: row.session_label,
          session_scope: row.session_scope,
        })),
    }))
    .sort((left, right) => String(left.category).localeCompare(String(right.category)));

  const snapshots = snapshotRows
    .sort((left, right) => String(right.timestamp).localeCompare(String(left.timestamp)) || byIdDesc(left, right))
    .slice(0, 30)
    .map((row) => {
      const source = sources.find((candidate) => candidate.key === row.session_key
        && (candidate.sessionId ?? '') === (row.session_id ?? ''));
      const data = source ? source.store.loadSnapshot(row.snapshot_id) : null;
      return {
        snapshot_id: row.snapshot_id,
        name: row.name,
        timestamp: row.timestamp,
        state_size: row.state_size,
        state_text: clip(JSON.stringify(data?.state ?? {}, null, 2), 4000),
        session_key: row.session_key,
        session_id: row.session_id,
        session_label: row.session_label,
        session_scope: row.session_scope,
      };
    });

  knowledgeMatches.sort(compareKnowledge);
  const knowledge = knowledgeMatches
    .slice(knowledgeOffset, knowledgeOffset + knowledgeLimit)
    .map(({ doc, source }) => {
      let meta = knowledgeSourceMeta.get(source);
      if (!meta) {
        const store = source.store;
        meta = {
          usage: typeof store.knowledgeUsage === 'function' ? store.knowledgeUsage() : {},
          weights: typeof store.knowledgeWeights === 'function' ? store.knowledgeWeights() : {},
        };
        knowledgeSourceMeta.set(source, meta);
      }
      const hit = meta.usage[doc.doc_id];
      const rawWeight = Number(meta.weights[doc.doc_id] ?? 0);
      return withSource(doc, source, {
        hits: Number.isInteger(hit?.count) ? hit.count : 0,
        weight: Number.isFinite(rawWeight) ? rawWeight : 0,
        last_used_at: typeof hit?.at === 'string' ? hit.at : '',
        ...watchFreshnessFields(doc),
      });
    })
    .map((doc) => ({
      doc_id: doc.doc_id,
      category: doc.category,
      text: clip(doc.text, 2000),
      source: typeof doc.source === 'string' ? doc.source : 'unknown',
      tags: Array.isArray(doc.tags) ? doc.tags.slice(0, 8) : [],
      url: typeof doc.url === 'string' ? doc.url : '',
      confidence: typeof doc.confidence === 'number' ? doc.confidence : 0.8,
      provenance: typeof doc.provenance === 'string' ? doc.provenance : 'authored',
      verified: doc.verified === true,
      watch_stale: doc.watch_stale === true,
      watch_changed: Array.isArray(doc.watch_changed) ? doc.watch_changed.map((/** @type {any} */ item) => clip(String(item), 300)).slice(0, 8) : [],
      watch_missing: Array.isArray(doc.watch_missing) ? doc.watch_missing.map((/** @type {any} */ item) => clip(String(item), 300)).slice(0, 8) : [],
      watch_checked_at: typeof doc.watch_checked_at === 'string' ? doc.watch_checked_at : '',
      watch_paths: Array.isArray(doc.watch_paths) ? doc.watch_paths.map((/** @type {any} */ item) => clip(String(item), 300)).slice(0, 8) : [],
      hits: doc.hits,
      weight: doc.weight,
      last_used_at: doc.last_used_at,
      evidence_count: Array.isArray(doc.evidence) ? doc.evidence.length : 0,
      // Why the panel believes this: the most recent evidence entries, clipped
      // so the state payload stays bounded. The full records remain in the
      // knowledge JSON and are downloadable from the card.
      evidence: Array.isArray(doc.evidence)
        ? (/** @type {any[]} */ (doc.evidence)).slice(-5).map((item) => ({
          kind: clip(String(item?.kind ?? ''), 60),
          ref: clip(String(item?.ref ?? item?.source ?? ''), 300),
        }))
        : [],
      revision: Number.isInteger(doc.revision) ? doc.revision : 1,
      changes_count: Array.isArray(doc.changes) ? doc.changes.length : 0,
      last_change_kind: Array.isArray(doc.changes) && doc.changes.length > 0
        ? String(doc.changes[doc.changes.length - 1]?.kind ?? '')
        : '',
      last_change_at: Array.isArray(doc.changes) && doc.changes.length > 0
        ? String(doc.changes[doc.changes.length - 1]?.at ?? '')
        : '',
      previous_text: Array.isArray(doc.changes) && doc.changes.length > 0
        ? clip(String(doc.changes[doc.changes.length - 1]?.previous_text ?? ''), 600)
        : '',
      last_change_before: Array.isArray(doc.changes) && doc.changes.length > 0
        ? clip((doc.changes[doc.changes.length - 1]?.before ?? []).join(' / '), 400)
        : '',
      last_change_after: Array.isArray(doc.changes) && doc.changes.length > 0
        ? clip((doc.changes[doc.changes.length - 1]?.after ?? []).join(' / '), 400)
        : '',
      created_at: doc.created_at ?? '',
      updated_at: doc.updated_at ?? '',
      session_key: doc.session_key,
      session_id: doc.session_id,
      session_label: doc.session_label,
      session_scope: doc.session_scope,
      session_owned: doc.session_owned,
    }));
  // How much of the three layers has not been mined yet — the panel uses it to
  // tell the user whether "提炼" still has work to do.
  const knowledgePending = sources
    .reduce((sum, source) => sum + source.store.pendingKnowledge(), 0);

  const knowledgePendingUpdates = knowledgePendingRows
    .sort((left, right) => String(right.last_seen_at ?? '')
      .localeCompare(String(left.last_seen_at ?? '')))
    .slice(0, 50)
    .map((row) => ({
      pending_id: row.pending_id,
      kind: row.kind ?? 'update',
      update_of: row.update_of,
      text: clip(row.text, 2000),
      category: row.category,
      source: row.source,
      source_ref: row.source_ref,
      tags: Array.isArray(row.tags) ? row.tags.slice(0, 8) : [],
      url: row.url ?? '',
      confidence: row.confidence ?? null,
      provenance: row.provenance ?? '',
      verified: row.verified === true,
      reason: row.reason,
      conflicts: Array.isArray(row.conflicts) ? row.conflicts.slice(0, 3) : [],
      first_seen_at: row.first_seen_at,
      last_seen_at: row.last_seen_at,
      seen_count: row.seen_count,
      origin_label: row.origin_label,
      origin_key: row.origin_key,
      origin_scope: row.origin_scope,
      session_key: row.session_key ?? '',
      session_id: row.session_id ?? '',
      session_scope: row.session_scope ?? 'session',
      session_owned: row.session_owned !== false,
    }));

  // Conflict-gate audit trail. Not a queue: nothing here will be applied; the
  // panel shows it so a model that forgets to relay the question is still
  // visible to the user.
  const knowledgeConflicts = knowledgeConflictRows
    .sort((left, right) => String(right.at ?? '').localeCompare(String(left.at ?? '')))
    .slice(0, 50)
    .map((row) => ({
      conflict_id: row.conflict_id,
      at: row.at,
      kind: row.kind,
      doc_id: row.doc_id,
      text: clip(row.text, 2000),
      category: row.category,
      resolved: row.resolved === true,
      conflicts: Array.isArray(row.conflicts) ? (/** @type {any[]} */ (row.conflicts)).slice(0, 3).map((item) => ({
        doc_id: item?.doc_id ?? '',
        text: clip(item?.text ?? '', 600),
        category: item?.category ?? '',
        similarity: item?.similarity,
        update: item?.update === true,
        change: item?.change ?? null,
      })) : [],
      origin_label: row.origin_label,
      origin_key: row.origin_key,
      origin_scope: row.origin_scope,
      session_owned: row.session_owned !== false,
    }));

  const knowledgeConcepts = knowledgeConceptRows
    .sort((left, right) => String(left.name).localeCompare(String(right.name)))
    .slice(0, 200)
    .map((row) => ({
      id: row.id,
      name: row.name,
      aliases: Array.isArray(row.aliases) ? row.aliases : [],
      description: clip(row.description ?? '', 600),
      session_key: row.session_key,
      session_id: row.session_id,
      session_label: row.session_label,
      session_scope: row.session_scope,
      session_owned: row.session_owned,
    }));

  const knowledgeRelations = knowledgeRelationRows
    .sort((left, right) => Number(right.weight ?? 0) - Number(left.weight ?? 0)
      || String(right.updated_at ?? '').localeCompare(String(left.updated_at ?? '')))
    .slice(0, 200)
    .map((row) => ({
      relation_id: row.relation_id ?? row.id,
      id: row.id ?? row.relation_id,
      from: row.from,
      to: row.to,
      from_label: row.from_label ?? row.from,
      to_label: row.to_label ?? row.to,
      type: row.type,
      weight: row.weight,
      evidence: Array.isArray(row.evidence) ? row.evidence : [],
      source: row.source,
      verified: row.verified === true,
      created_at: row.created_at,
      updated_at: row.updated_at,
      session_key: row.session_key,
      session_id: row.session_id,
      session_label: row.session_label,
      session_scope: row.session_scope,
      session_owned: row.session_owned,
    }));

  const decisions = decisionRows
    .sort(byTimestampDesc)
    .slice(0, limit)
    .map((row) => ({
      decision_id: row.decision_id,
      decision: row.decision,
      origin: row.origin ?? 'review',
      risk_level: row.risk_level,
      outcome: row.outcome,
      approved: row.approved === true,
      reviewed: row.reviewed === true,
      irreversible: typeof row.irreversible === 'boolean' ? row.irreversible : null,
      recoverable_via: row.recoverable_via,
      thesis: row.thesis,
      antithesis: row.antithesis,
      reason: row.reason,
      timestamp: row.timestamp,
      session_key: row.session_key,
      session_id: row.session_id,
      session_label: row.session_label,
      session_scope: row.session_scope,
    }));

  const decisionsAuto = decisionAutoRows
    .sort(byTimestampDesc)
    .slice(0, limit)
    .map((row) => ({
      decision_id: row.decision_id,
      decision: row.decision,
      origin: 'auto',
      risk_level: row.risk_level,
      outcome: row.outcome,
      reason: row.reason,
      timestamp: row.timestamp,
      session_key: row.session_key,
      session_id: row.session_id,
      session_label: row.session_label,
      session_scope: row.session_scope,
    }));

  const contexts = contextRows
    .sort(byCreatedDesc)
    .slice(0, limit)
    .map((row) => ({
      context_id: row.context_id,
      label: row.label,
      created_at: row.created_at,
      turn_from: row.turn_from,
      turn_to: row.turn_to,
      turn_count: row.turn_count,
      chars: row.chars,
      raw_count: row.raw_count ?? 0,
      session_key: row.session_key,
      session_id: row.session_id,
      session_label: row.session_label,
      session_scope: row.session_scope,
      // The panel renders the archived text only when the row is expanded, so the
      // payload stays capped; the full text remains in contexts/<id>.json.
      text: typeof row.text === 'string' ? row.text.slice(0, 6000) : '',
      model_summary: typeof row.model_summary === 'string' ? row.model_summary.slice(0, 600) : '',
    }));

  return {
    generatedAt: new Date().toISOString(),
    scope: sources.length === 1 ? (sources[0].scope ?? 'session') : 'all',
    counts,
    archiveHealth: sources.map((source) => source.store.archiveHealth()).find((health) => health.ok === false)
      ?? { ok: true },
    knowledgePending,
    decisionsByOutcome,
    staging,
    archive,
    snapshots,
    knowledge,
    knowledgeTotal,
    knowledgeMatchedTotal,
    knowledgeReturned: knowledge.length,
    knowledgeLimit,
    knowledgeOffset,
    knowledgePageSize: knowledgeLimit,
    knowledgeHasMore: knowledgeOffset + knowledge.length < knowledgeMatchedTotal,
    knowledgeLimited: knowledgeOffset + knowledge.length < knowledgeMatchedTotal,
    knowledgeFacets: {
      categories: [...knowledgeFacets.categories].sort(),
      sources: [...knowledgeFacets.sources].sort(),
    },
    knowledgePendingUpdates,
    knowledgeConflicts,
    knowledgeConflictOpen,
    knowledgeConcepts,
    knowledgeRelations,
    decisions,
    decisionsAuto,
    contexts,
  };
}
