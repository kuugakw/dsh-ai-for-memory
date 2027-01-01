// @ts-check
/**
 * MemoryStore relation layer.
 *
 * The graph is one JSON file next to knowledge documents (`knowledge/_graph.json`),
 * written under the same `.write.lock` as the documents. It is deliberately not
 * a SQLite/RAG derived view: relations are authored memory data, so backup,
 * export and migration must preserve them even when every derived index is
 * rebuilt. `documents()` explicitly skips this file.
 */

import path from 'node:path';
import { ensureDir } from './fs-primitives.js';
import { hash8, nowIso } from './ids.js';
import { readJsonState, writeJson } from './file-io.js';
import {
  MAX_GRAPH_CONCEPTS,
  MAX_GRAPH_RELATIONS,
  RELATION_TYPES,
  SYMMETRIC_RELATIONS,
  discoverRelationCandidates,
  docNodeRef,
  filterGraphForCategory,
  findConceptById,
  findConceptByName,
  isNodeRef,
  nodeLabel,
  normalizeConcept,
  normalizeGraph,
  normalizeRelationType,
  normalizeRelationWeight,
  relatedFromGraph,
  relationIdOf,
} from './knowledge-graph.js';

/** @param {any} value */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {any} value */
function uniqueStrings(value, limit = 20) {
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(value) ? value : (typeof value === 'string' ? [value] : [])) {
    const text = textOf(raw);
    if (text === '' || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * @template {ReturnType<typeof import('./store-knowledge.js').withKnowledge>} T
 * @param {T} Base
 */
export function withRelations(Base) {
  return class MemoryStoreRelations extends Base {
  /** Stat-validated graph parse for read-only panel/status calls. @type {{meta: any, graph: any}|null} */
  _graphReadCache = null;

  /** @returns {string} */
  graphFile() {
    return path.join(this.knowledgeDir, '_graph.json');
  }

  /** @returns {{version: number, updated_at: string, concepts: any[], relations: any[]}} */
  _loadGraph() {
    const file = this.graphFile();
    const state = readJsonState(file);
    if (!state.ok) {
      if (state.reason === 'absent') return normalizeGraph(null);
      // A permission/AV/network hiccup or corrupt JSON must never turn into an
      // empty graph that the next mutation would write over the real one.
      throw new Error(`关系图文件无法读取或已损坏：${file}（未写入；请修复或从备份恢复后重试）`);
    }
    return normalizeGraph(state.value);
  }

  /**
   * Read-only graph view: keep the normalized parse while the graph file's
   * stat identity is unchanged. Mutating callers still use `_loadGraph()` and
   * get a fresh object they may edit before `_writeGraph()`.
   */
  _loadGraphForRead() {
    const file = this.graphFile();
    const meta = this._statOf(file);
    const cached = this._graphReadCache;
    if (cached) {
      const same = meta === null
        ? cached.meta === null
        : cached.meta !== null
          && cached.meta.mtimeMs === meta.mtimeMs
          && cached.meta.size === meta.size
          && cached.meta.ctimeMs === meta.ctimeMs
          && cached.meta.gen === meta.gen;
      if (same) return cached.graph;
    }
    const state = readJsonState(file);
    if (!state.ok) {
      if (state.reason === 'absent') {
        const graph = normalizeGraph(null);
        this._graphReadCache = { meta: null, graph };
        return graph;
      }
      throw new Error(`关系图文件无法读取或已损坏：${file}（未写入；请修复或从备份恢复后重试）`);
    }
    const graph = normalizeGraph(state.value);
    this._graphReadCache = { meta, graph };
    return graph;
  }

  /** @param {any} graph */
  _writeGraph(graph) {
    ensureDir(this.knowledgeDir);
    const next = normalizeGraph(graph);
    // Graph text is authored memory data too: apply the same secret redaction
    // as knowledge documents. Keep node ids/refs untouched so redaction cannot
    // break graph topology.
    const redact = (/** @type {any} */ value) => (typeof this.redactText === 'function'
      ? this.redactText(value) : String(value ?? ''));
    next.concepts = next.concepts.map((/** @type {any} */ concept) => ({
      ...concept,
      name: redact(concept.name),
      aliases: (Array.isArray(concept.aliases) ? concept.aliases : []).map(redact),
      description: redact(concept.description),
    }));
    next.relations = next.relations.map((/** @type {any} */ relation) => ({
      ...relation,
      evidence: (Array.isArray(relation.evidence) ? relation.evidence : []).map(redact),
    }));
    next.updated_at = nowIso();
    writeJson(this.graphFile(), next);
    this._graphReadCache = null;
    return next;
  }

  /** @param {any} graph */
  _graphStats(graph) {
    const relations = Array.isArray(graph?.relations) ? graph.relations : [];
    const concepts = Array.isArray(graph?.concepts) ? graph.concepts : [];
    return {
      concepts: concepts.length,
      relations: relations.length,
      unverified: relations.filter((/** @type {any} */ row) => row.verified !== true).length,
    };
  }

  /**
   * Plain graph data for export and callers that need no derived labels.
   * @returns {{version: number, updated_at: string, concepts: any[], relations: any[]}}
   */
  graphData() {
    return this._loadGraph();
  }

  /**
   * Panel/status view with human labels. Labels are derived at read time so a
   * later document edit is reflected without rewriting the edge.
   */
  /** @param {string} [category] */
  graphSnapshot(category = '') {
    const filtered = filterGraphForCategory(
      this._loadGraphForRead(),
      /** @type {any[]} */ (this.documents()),
      String(category ?? ''),
      { normalized: true },
    );
    const graph = filtered.graph;
    const docs = filtered.docs;
    const docsById = new Map(docs.map((doc) => [String(doc.doc_id), doc]));
    const conceptsById = new Map(graph.concepts.map((/** @type {any} */ concept) => [String(concept.id), concept]));
    return {
      ...graph,
      concepts: graph.concepts.map((/** @type {any} */ concept) => ({
        ...concept,
        aliases: Array.isArray(concept.aliases) ? concept.aliases.slice() : concept.aliases,
      })),
      relations: graph.relations.map((/** @type {any} */ relation) => ({
        ...relation,
        evidence: Array.isArray(relation.evidence) ? relation.evidence.slice() : relation.evidence,
        from_label: nodeLabel(relation.from, docsById, conceptsById),
        to_label: nodeLabel(relation.to, docsById, conceptsById),
      })),
      stats: this._graphStats(graph),
    };
  }

  /** @returns {{concepts: number, relations: number, unverified: number}} */
  relationStats() {
    return this._graphStats(this._loadGraphForRead());
  }

  /**
   * Resolve a tool/panel node value. Explicit `doc:`/`concept:` prefixes are
   * authoritative; bare values resolve a document id first and then a concept
   * name/alias. A concept may be created only when the caller used the
   * `concept:` prefix (or passes `createConcept`).
   * @param {any} graph
   * @param {any} value
   * @param {{createConcept?: boolean}} [options]
   * @returns {{ok: true, ref: string, label: string, createdConcept?: boolean} | {ok: false, error: string}}
   */
  _resolveGraphNode(graph, value, options = {}) {
    const raw = textOf(value);
    if (raw === '') return { ok: false, error: '关系端点不能为空' };
    const docsById = new Map(/** @type {any[]} */ (this.documents()).map((doc) => [String(doc.doc_id), doc]));
    const conceptFrom = (/** @type {any} */ concept, created = false) => ({
      ok: /** @type {true} */ (true),
      ref: `concept:${concept.id}`,
      label: `概念：${concept.name}`,
      ...(created ? { createdConcept: true } : {}),
    });
    if (raw.startsWith('doc:')) {
      const id = raw.slice(4).trim();
      const doc = docsById.get(id);
      if (!doc) return { ok: false, error: `未找到知识：${id}` };
      return { ok: /** @type {true} */ (true), ref: docNodeRef(doc), label: `${doc.doc_id}：${String(doc.text).slice(0, 80)}` };
    }
    if (raw.startsWith('concept:')) {
      const key = raw.slice('concept:'.length).trim();
      if (key === '') return { ok: false, error: '概念名不能为空' };
      let concept = findConceptById(graph.concepts, key) ?? findConceptByName(graph.concepts, key);
      if (concept) return conceptFrom(concept);
      if (options.createConcept === false) return { ok: false, error: `未找到概念：${key}` };
      if (graph.concepts.length >= MAX_GRAPH_CONCEPTS) {
        return { ok: false, error: `关系图概念超过上限 ${MAX_GRAPH_CONCEPTS}；请先删除不需要的概念或关系` };
      }
      const normalized = key.toLowerCase();
      let id = `c_${hash8(normalized)}`;
      if (graph.concepts.some((/** @type {any} */ row) => row.id === id)) {
        id = `c_${hash8(`${normalized}\u0000${key}`)}`;
      }
      const now = nowIso();
      const safeName = typeof this.redactText === 'function'
        ? this.redactText(key.slice(0, 120)) : key.slice(0, 120);
      const created = {
        id,
        name: safeName,
        aliases: [],
        description: '',
        created_at: now,
        updated_at: now,
      };
      graph.concepts.push(created);
      return conceptFrom(created, true);
    }
    const doc = docsById.get(raw);
    if (doc) {
      return { ok: /** @type {true} */ (true), ref: docNodeRef(doc), label: `${doc.doc_id}：${String(doc.text).slice(0, 80)}` };
    }
    const existing = findConceptByName(graph.concepts, raw);
    if (existing) return conceptFrom(existing);
    return { ok: false, error: `未找到知识或概念：${raw}（概念请用 concept:名称）` };
  }

  /**
   * Create or update a concept node.
   * @param {any} input
   */
  upsertConcept(input = {}) {
    return this._withKnowledgeLock(() => {
      const graph = this._loadGraph();
      const redact = (/** @type {any} */ value) => (typeof this.redactText === 'function'
        ? this.redactText(value) : String(value ?? ''));
      const name = redact(textOf(input?.name));
      const requestedId = textOf(input?.concept_id ?? input?.id);
      if (name === '' && requestedId === '') throw new Error('concept 需要 name');
      let existing = requestedId !== '' ? findConceptById(graph.concepts, requestedId) : null;
      if (!existing && name !== '') existing = findConceptByName(graph.concepts, name);
      const now = nowIso();
      if (existing) {
        if (name !== '') existing.name = name.slice(0, 120);
        if (Array.isArray(input?.aliases)) existing.aliases = uniqueStrings(input.aliases.map(redact), 20);
        if (typeof input?.description === 'string') existing.description = redact(input.description).slice(0, 2000);
        existing.updated_at = now;
        this._writeGraph(graph);
        return { ok: true, created: false, concept: existing, stats: this._graphStats(graph) };
      }
      const normalized = name.toLowerCase();
      let id = requestedId !== '' ? requestedId : `c_${hash8(normalized)}`;
      if (graph.concepts.some((/** @type {any} */ row) => row.id === id)) {
        id = requestedId !== '' ? `${requestedId}_${hash8(name || requestedId)}` : `c_${hash8(`${normalized}\u0000${name}`)}`;
      }
      const created = normalizeConcept({
        id,
        name: name || requestedId,
        aliases: Array.isArray(input?.aliases) ? input.aliases.map(redact) : input?.aliases,
        description: typeof input?.description === 'string' ? redact(input.description) : input?.description,
        created_at: now,
        updated_at: now,
      });
      if (!created) throw new Error('概念名不合法');
      if (graph.concepts.length >= MAX_GRAPH_CONCEPTS) {
        throw new Error(`关系图概念超过上限 ${MAX_GRAPH_CONCEPTS}；请先删除不需要的概念或关系`);
      }
      graph.concepts.push(created);
      this._writeGraph(graph);
      return { ok: true, created: true, concept: created, stats: this._graphStats(graph) };
    });
  }

  /**
   * Delete one concept node and every edge incident to it. Knowledge documents
   * are untouched; a concept can be recreated later and its old edges are not
   * resurrected.
   * @param {any} value concept id, name or alias
   */
  removeConcept(value) {
    return this._withKnowledgeLock(() => {
      const graph = this._loadGraph();
      const raw = textOf(value);
      if (raw === '') return { ok: false, error: '需要 concept_id 或概念名称' };
      const concept = findConceptById(graph.concepts, raw) ?? findConceptByName(graph.concepts, raw);
      if (!concept) return { ok: false, error: `未找到概念：${raw}` };
      const ref = `concept:${concept.id}`;
      const before = graph.relations.length;
      graph.concepts = graph.concepts.filter((/** @type {any} */ row) => row.id !== concept.id);
      graph.relations = graph.relations.filter((/** @type {any} */ relation) => (
        relation.from !== ref && relation.to !== ref
      ));
      this._writeGraph(graph);
      return {
        ok: true,
        removed_concepts: 1,
        removed_relations: before - graph.relations.length,
        concept,
        stats: this._graphStats(graph),
      };
    });
  }

  /**
   * Add or update one relation. The same logical endpoints/type merge into one
   * edge; a new evidence list is unioned, and `verified` is sticky.
   * @param {any} input
   */
  relate(input = {}) {
    return this._withKnowledgeLock(() => {
      const graph = this._loadGraph();
      const requestedType = textOf(input?.type ?? input?.relation);
      if (requestedType !== '' && !RELATION_TYPES.includes(requestedType)) {
        throw new Error(`未知关系类型：${requestedType}（支持 ${RELATION_TYPES.join('/')}）`);
      }
      const type = normalizeRelationType(requestedType || 'related_to');
      const from = this._resolveGraphNode(graph, input?.from, { createConcept: input?.create_concept !== false });
      if (!from.ok) throw new Error(from.error);
      const to = this._resolveGraphNode(graph, input?.to, { createConcept: input?.create_concept !== false });
      if (!to.ok) throw new Error(to.error);
      if (from.ref === to.ref) throw new Error('关系两端不能是同一个节点');
      // Symmetric endpoints are canonicalized by normalizeRelation below.
      const symmetric = SYMMETRIC_RELATIONS.has(type);
      const existing = graph.relations.find((/** @type {any} */ relation) => (
        relation.type === type
        && (relation.from === from.ref && relation.to === to.ref
          || (symmetric && relation.from === to.ref && relation.to === from.ref))
      ));
      const now = nowIso();
      const redact = (/** @type {any} */ value) => (typeof this.redactText === 'function'
        ? this.redactText(value) : String(value ?? ''));
      const evidence = uniqueStrings(input?.evidence, 20).map(redact);
      const weight = normalizeRelationWeight(input?.weight);
      /** @type {any} */
      let relation;
      let created = false;
      if (existing) {
        existing.weight = normalizeRelationWeight(input?.weight === undefined ? existing.weight : weight);
        existing.evidence = uniqueStrings([...(existing.evidence ?? []), ...evidence], 20);
        existing.verified = existing.verified === true || input?.verified === true;
        if (textOf(input?.source) !== '') existing.source = textOf(input.source);
        existing.updated_at = now;
        relation = existing;
      } else {
        const canonicalFrom = from.ref;
        const canonicalTo = to.ref;
        const canonical = symmetric
          ? (canonicalFrom > canonicalTo ? { from: canonicalTo, to: canonicalFrom } : { from: canonicalFrom, to: canonicalTo })
          : { from: canonicalFrom, to: canonicalTo };
        relation = {
          id: relationIdOf(canonical.from, canonical.to, type),
          relation_id: relationIdOf(canonical.from, canonical.to, type),
          from: canonical.from,
          to: canonical.to,
          type,
          weight,
          evidence,
          source: textOf(input?.source) || 'manual',
          verified: input?.verified === true,
          created_at: now,
          updated_at: now,
        };
        if (graph.relations.length >= MAX_GRAPH_RELATIONS) {
          throw new Error(`关系图关系超过上限 ${MAX_GRAPH_RELATIONS}；请先删除不需要的关系`);
        }
        graph.relations.push(relation);
        created = true;
      }
      this._writeGraph(graph);
      return {
        ok: true,
        created,
        relation,
        from_label: from.label,
        to_label: to.label,
        stats: this._graphStats(graph),
      };
    });
  }

  /** @param {any} relationId */
  removeRelation(relationId) {
    return this._withKnowledgeLock(() => {
      const id = textOf(relationId);
      if (id === '') return { ok: false, error: '需要 relation_id' };
      const graph = this._loadGraph();
      const index = graph.relations.findIndex((/** @type {any} */ row) => row.relation_id === id || row.id === id);
      if (index < 0) return { ok: false, error: `未找到关系：${id}` };
      const [removed] = graph.relations.splice(index, 1);
      this._writeGraph(graph);
      return { ok: true, removed, stats: this._graphStats(graph) };
    });
  }

  /** @param {any} relationId @param {boolean} [verified] */
  verifyRelation(relationId, verified = true) {
    return this._withKnowledgeLock(() => {
      const id = textOf(relationId);
      const graph = this._loadGraph();
      const relation = graph.relations.find((/** @type {any} */ row) => row.relation_id === id || row.id === id);
      if (!relation) return { ok: false, error: `未找到关系：${id}` };
      relation.verified = verified === true;
      relation.updated_at = nowIso();
      this._writeGraph(graph);
      return { ok: true, relation, stats: this._graphStats(graph) };
    });
  }

  /**
   * Delete edges incident to a removed document. Called from the same
   * knowledge lock that deletes the document, so no other writer can observe a
   * dangling edge after the write.
   * @param {string} ref
   */
  _pruneGraphNodeLocked(ref) {
    if (!isNodeRef(ref)) return 0;
    const graph = this._loadGraph();
    const before = graph.relations.length;
    graph.relations = graph.relations.filter((relation) => relation.from !== ref && relation.to !== ref);
    if (graph.relations.length === before) return 0;
    this._writeGraph(graph);
    return before - graph.relations.length;
  }

  /**
   * Related knowledge for one or more seeds.
   * @param {{seeds?: string[], doc_id?: any, concept?: any, depth?: number, limit?: number, include_auto?: boolean, category?: string}} [options]
   */
  relatedDocs(options = {}) {
    const category = typeof options.category === 'string' ? options.category.trim() : '';
    const filtered = filterGraphForCategory(
      this._loadGraph(),
      /** @type {any[]} */ (this.documents()),
      category,
    );
    const graph = filtered.graph;
    const docs = filtered.docs;
    const seeds = [];
    for (const raw of Array.isArray(options.seeds) ? options.seeds : []) {
      if (isNodeRef(raw)) seeds.push(String(raw));
    }
    if (typeof options.doc_id === 'string' && options.doc_id.trim() !== '') {
      const value = options.doc_id.trim();
      const exact = docs.find((row) => row.doc_id === value);
      const matches = exact ? [exact] : docs.filter((row) => row.doc_id.startsWith(value));
      if (matches.length === 0) return { ok: false, error: `未找到知识：${value}` };
      if (matches.length > 1) return { ok: false, error: `${value} 命中 ${matches.length} 篇，请给出更完整的 id` };
      const doc = matches[0];
      seeds.push(docNodeRef(doc));
    }
    if (typeof options.concept === 'string' && options.concept.trim() !== '') {
      const value = options.concept.trim();
      const concept = findConceptById(graph.concepts, value) ?? findConceptByName(graph.concepts, value);
      if (!concept) return { ok: false, error: `未找到概念：${value}` };
      seeds.push(`concept:${concept.id}`);
    }
    if (category !== '') {
      // Seeds supplied by callers must belong to the category subgraph as
      // well; otherwise a direct `seeds` argument could still label a
      // forbidden node in the response.
      const visible = new Set([
        ...docs.map((doc) => docNodeRef(doc)),
        ...graph.concepts.map((/** @type {any} */ concept) => `concept:${concept.id}`),
      ]);
      seeds.splice(0, seeds.length, ...seeds.filter((ref) => visible.has(ref)));
    }
    if (seeds.length === 0) return { ok: false, error: '需要 doc_id、concept 或 seeds' };
    const result = relatedFromGraph(graph, docs, [...new Set(seeds)], {
      depth: options.depth,
      limit: options.limit,
      includeAuto: options.include_auto !== false,
      category,
    });
    return { ok: true, ...result, graph_updated_at: graph.updated_at };
  }

  /** @param {{limit?: number, minScore?: number, category?: string}} [options] */
  discoverRelations(options = {}) {
    const category = typeof options.category === 'string' ? options.category.trim() : '';
    const filtered = filterGraphForCategory(
      this._loadGraph(),
      /** @type {any[]} */ (this.documents()),
      category,
    );
    const graph = filtered.graph;
    const docs = filtered.docs;
    const candidates = discoverRelationCandidates(graph, docs, options);
    return { ok: true, candidates, stats: this._graphStats(graph) };
  }

  /**
   * Resolve a concept value for callers that need a stable id.
   * @param {any} value
   */
  /** @param {any} value @param {{category?: string}} [options] */
  resolveConcept(value, options = {}) {
    const category = typeof options?.category === 'string' ? options.category.trim() : '';
    const filtered = filterGraphForCategory(
      this._loadGraph(),
      /** @type {any[]} */ (this.documents()),
      category,
    );
    const graph = filtered.graph;
    const raw = textOf(value);
    if (raw === '') return null;
    const concept = findConceptById(graph.concepts, raw) ?? findConceptByName(graph.concepts, raw);
    return concept ? concept : null;
  }
  };
}
