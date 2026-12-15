// @ts-check
/**
 * Knowledge association layer: concepts, typed relations and deterministic
 * association scoring.
 *
 * The JSON document is the base (one file per store); this module only owns the
 * pure normalization/ranking helpers. `store-relations.js` owns persistence
 * under the same knowledge write lock as documents, and the tools/panel reuse
 * these helpers so every entry point explains an association the same way.
 */

import { contentTokens } from './similarity.js';
import { clip, hash8 } from './util.js';

export const GRAPH_VERSION = 1;

/** Relations understood by the graph. `weight` is a ranking aid, not truth. */
export const RELATION_TYPES = Object.freeze([
  'related_to',
  'part_of',
  'depends_on',
  'causes',
  'contradicts',
  'supersedes',
  'example_of',
  'sibling_of',
]);

/** Undirected relation types; their endpoints are stored in canonical order. */
export const SYMMETRIC_RELATIONS = new Set(['related_to', 'sibling_of', 'contradicts']);

export const AUTO_RELATION_MIN = 0.18;
export const AUTO_RELATION_DECAY = 0.6;
export const MAX_GRAPH_CONCEPTS = 4000;
export const MAX_GRAPH_RELATIONS = 10000;
export const MAX_RELATED_DEPTH = 4;
export const MAX_RELATED_LIMIT = 50;
export const MAX_DISCOVER_LIMIT = 50;
const MAX_BUCKET_POSTINGS = 60;
const MAX_CANDIDATE_PAIRS = 60000;

/** @param {any} value */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {any} value */
function normalizedName(value) {
  return textOf(value).toLowerCase();
}

/** @param {any} value */
function uniqueStrings(value, limit = 20) {
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(value) ? value : []) {
    const text = textOf(raw);
    const key = normalizedName(text);
    if (text === '' || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= limit) break;
  }
  return out;
}

/** @param {any} type */
export function normalizeRelationType(type) {
  const value = textOf(type);
  return RELATION_TYPES.includes(value) ? value : 'related_to';
}

/** @param {any} value */
export function normalizeRelationWeight(value) {
  const number = typeof value === 'number' && Number.isFinite(value) ? value : 0.5;
  return Math.max(0, Math.min(1, number));
}

/** @param {any} ref */
export function isNodeRef(ref) {
  return /^(?:doc|concept):/.test(textOf(ref));
}

/** @param {any} ref */
export function nodeKind(ref) {
  return textOf(ref).startsWith('concept:') ? 'concept' : 'doc';
}

/** @param {any} ref */
export function nodeId(ref) {
  const value = textOf(ref);
  const colon = value.indexOf(':');
  return colon >= 0 ? value.slice(colon + 1) : value;
}

/** @param {string} from @param {string} to @param {string} type */
export function canonicalEndpoints(from, to, type) {
  if (SYMMETRIC_RELATIONS.has(type) && from > to) return { from: to, to: from };
  return { from, to };
}

/**
 * Stable id for one logical edge; updating an edge keeps its id.
 * @param {string} from
 * @param {string} to
 * @param {string} type
 */
export function relationIdOf(from, to, type) {
  const canonical = canonicalEndpoints(from, to, type);
  return `r_${hash8(`${canonical.from}\u0000${canonical.to}\u0000${type}`)}`;
}

/** @param {any} value */
export function normalizeConcept(value) {
  if (!value || typeof value !== 'object') return null;
  const name = clip(textOf(value.name), 120);
  if (name === '') return null;
  const idRaw = textOf(value.id);
  const id = idRaw !== '' ? idRaw : `c_${hash8(normalizedName(name))}`;
  const now = textOf(value.created_at) || textOf(value.updated_at);
  return {
    id,
    name,
    aliases: uniqueStrings(value.aliases, 20),
    description: clip(typeof value.description === 'string' ? value.description : '', 2000),
    created_at: now,
    updated_at: textOf(value.updated_at) || now,
  };
}

/**
 * Normalize one relation row from disk or from a tool call. Unknown fields are
 * deliberately dropped: relation metadata has a small, reviewable shape.
 * @param {any} value
 */
export function normalizeRelation(value) {
  if (!value || typeof value !== 'object') return null;
  const from = textOf(value.from);
  const to = textOf(value.to);
  if (!isNodeRef(from) || !isNodeRef(to) || from === to) return null;
  const type = normalizeRelationType(value.type);
  const canonical = canonicalEndpoints(from, to, type);
  const idRaw = textOf(value.id) || textOf(value.relation_id);
  const now = textOf(value.created_at) || textOf(value.updated_at);
  return {
    id: idRaw !== '' ? idRaw : relationIdOf(canonical.from, canonical.to, type),
    relation_id: idRaw !== '' ? idRaw : relationIdOf(canonical.from, canonical.to, type),
    from: canonical.from,
    to: canonical.to,
    type,
    weight: normalizeRelationWeight(value.weight),
    evidence: uniqueStrings(value.evidence, 20),
    source: textOf(value.source) || 'manual',
    verified: value.verified === true,
    created_at: now,
    updated_at: textOf(value.updated_at) || now,
  };
}

/**
 * Build the empty graph and sanitize a loaded one. Corrupt optional rows are
 * dropped individually so one bad edge cannot make the whole graph unreadable.
 * @param {any} raw
 * @param {{strictLimits?: boolean}} [options]
 */
export function normalizeGraph(raw, options = {}) {
  const strictLimits = options?.strictLimits === true;
  const source = raw && typeof raw === 'object' ? raw : {};
  /** @type {any[]} */
  const concepts = [];
  const conceptIds = new Set();
  for (const row of Array.isArray(source.concepts) ? source.concepts : []) {
    const concept = normalizeConcept(row);
    if (!concept || conceptIds.has(concept.id)) continue;
    if (concepts.length >= MAX_GRAPH_CONCEPTS) {
      if (strictLimits) throw new Error(`关系图概念超过上限 ${MAX_GRAPH_CONCEPTS}；未写入`);
      break;
    }
    conceptIds.add(concept.id);
    concepts.push(concept);
  }
  /** @type {any[]} */
  const relations = [];
  const relationIds = new Set();
  for (const row of Array.isArray(source.relations) ? source.relations : []) {
    const relation = normalizeRelation(row);
    if (!relation || relationIds.has(relation.relation_id)) continue;
    if (relations.length >= MAX_GRAPH_RELATIONS) {
      if (strictLimits) throw new Error(`关系图关系超过上限 ${MAX_GRAPH_RELATIONS}；未写入`);
      break;
    }
    relationIds.add(relation.relation_id);
    relations.push(relation);
  }
  return {
    version: GRAPH_VERSION,
    updated_at: textOf(source.updated_at) || '',
    concepts,
    relations,
  };
}

/** @param {any} doc */
export function docNodeRef(doc) {
  return `doc:${String(doc?.doc_id ?? '')}`;
}

/** @param {any} concept */
export function conceptNodeRef(concept) {
  return `concept:${String(concept?.id ?? '')}`;
}

/** @param {any} doc */
export function documentFeatures(doc) {
  const tags = new Set(uniqueStrings(doc?.tags, 50).map((tag) => tag.toLowerCase()));
  const text = `${textOf(doc?.text)} ${Array.isArray(doc?.tags) ? doc.tags.join(' ') : ''}`;
  const tokens = contentTokens(text);
  return {
    tags,
    tokens,
    url: textOf(doc?.url),
  };
}

/**
 * Deterministic association score between two knowledge documents.
 *
 * This is deliberately shallow and explainable: shared tags, shared content
 * terms and an identical non-empty source URL. It never calls a model and never
 * changes a relation into a verified claim.
 * @param {ReturnType<typeof documentFeatures>} left
 * @param {ReturnType<typeof documentFeatures>} right
 */
export function associationFeatures(left, right) {
  const sharedTags = [...left.tags].filter((tag) => right.tags.has(tag));
  const sharedTokens = [...left.tokens].filter((token) => right.tokens.has(token));
  const tagUnion = left.tags.size + right.tags.size - sharedTags.length;
  const tokenUnion = left.tokens.size + right.tokens.size - sharedTokens.length;
  const tagJaccard = tagUnion > 0 ? sharedTags.length / tagUnion : 0;
  const tokenJaccard = tokenUnion > 0 ? sharedTokens.length / tokenUnion : 0;
  const sameUrl = left.url !== '' && left.url === right.url;
  const score = 0.5 * tagJaccard + 0.35 * tokenJaccard + (sameUrl ? 0.15 : 0);
  /** @type {string[]} */
  const evidence = [];
  if (sharedTags.length > 0) evidence.push(`共同标签：${sharedTags.slice(0, 8).join('、')}`);
  if (sharedTokens.length > 0) evidence.push(`共同词：${sharedTokens.slice(0, 8).join('、')}`);
  if (sameUrl) evidence.push(`相同出处：${clip(left.url, 160)}`);
  return { score, evidence, sharedTags, sharedTokens, sameUrl };
}

/** @param {any} left @param {any} right */
export function associationBetween(left, right) {
  return associationFeatures(documentFeatures(left), documentFeatures(right));
}

/**
 * Find concept nodes matching a name or alias.
 * @param {any[]} concepts
 * @param {string} name
 */
export function findConceptByName(concepts, name) {
  const wanted = normalizedName(name);
  if (wanted === '') return null;
  const rows = Array.isArray(concepts) ? concepts : [];
  return rows.find((concept) => normalizedName(concept.name) === wanted)
    ?? rows.find((concept) => (Array.isArray(concept.aliases) ? concept.aliases : [])
      .some((/** @type {any} */ alias) => normalizedName(alias) === wanted))
    ?? null;
}

/** @param {any[]} concepts @param {string} id */
export function findConceptById(concepts, id) {
  const wanted = textOf(id);
  return wanted === '' ? null : (Array.isArray(concepts) ? concepts : []).find((concept) => concept.id === wanted) ?? null;
}

/**
 * Category-level graph ACL.
 *
 * Knowledge documents carry the category. A concept is visible in a category
 * only when it is directly connected to a document of that category or matches
 * a tag of such a document. Concept→concept edges cannot pull in an unrelated
 * concept, and every relation touching a document/concept from outside the
 * category is excluded, so traversal cannot hop through a forbidden node to
 * reach another category.
 *
 * @param {any} graph
 * @param {any[]} docs
 * @param {string} category
 * @returns {{graph: any, docs: any[]}}
 */
export function filterGraphForCategory(graph, docs, category) {
  const wanted = String(category ?? '').trim();
  const allDocs = (Array.isArray(docs) ? docs : []).filter((doc) => doc && typeof doc.doc_id === 'string');
  if (wanted === '') return { graph: normalizeGraph(graph), docs: allDocs };
  const sourceGraph = normalizeGraph(graph);
  const allowedDocs = allDocs.filter((doc) => String(doc.category ?? '') === wanted);
  const allowed = new Set(allowedDocs.map((doc) => docNodeRef(doc)));
  const conceptsById = new Map(sourceGraph.concepts.map((concept) => [String(concept.id), concept]));
  const conceptRef = (/** @type {any} */ concept) => `concept:${concept.id}`;
  // A concept named by a tag of an allowed doc is visible even before an
  // explicit edge is drawn; this mirrors the read-time automatic association.
  for (const concept of conceptsById.values()) {
    const names = new Set([
      normalizedName(concept.name),
      ...(Array.isArray(concept.aliases) ? concept.aliases : []).map(normalizedName),
    ]);
    if (allowedDocs.some((doc) => (Array.isArray(doc.tags) ? doc.tags : [])
      .some((/** @type {any} */ tag) => names.has(normalizedName(tag))))) {
      allowed.add(conceptRef(concept));
    }
  }
  for (const relation of sourceGraph.relations) {
    const fromKind = nodeKind(relation.from);
    const toKind = nodeKind(relation.to);
    if (fromKind === 'doc' && toKind === 'concept' && allowed.has(relation.from)) allowed.add(relation.to);
    if (toKind === 'doc' && fromKind === 'concept' && allowed.has(relation.to)) allowed.add(relation.from);
  }
  return {
    graph: {
      ...sourceGraph,
      concepts: sourceGraph.concepts.filter((concept) => allowed.has(conceptRef(concept))),
      relations: sourceGraph.relations.filter((relation) => allowed.has(relation.from) && allowed.has(relation.to)),
    },
    docs: allowedDocs,
  };
}

/** @param {string} ref @param {Map<string, any>} docsById @param {Map<string, any>} conceptsById */
export function nodeLabel(ref, docsById, conceptsById) {
  if (nodeKind(ref) === 'concept') {
    const concept = conceptsById.get(nodeId(ref));
    return concept?.name || nodeId(ref);
  }
  const doc = docsById.get(nodeId(ref));
  return doc ? `${nodeId(ref)}：${clip(textOf(doc.text), 90)}` : nodeId(ref);
}

/**
 * Explicit-neighbor expansion from one or more seed nodes.
 * @param {any} graph
 * @param {any[]} docs
 * @param {string[]} seeds
 * @param {{depth?: number, limit?: number, includeAuto?: boolean, category?: string}} [options]
 */
export function relatedFromGraph(graph, docs, seeds, options = {}) {
  const sourceGraph = normalizeGraph(graph);
  const documents = Array.isArray(docs) ? docs : [];
  const docsById = new Map(documents.map((doc) => [String(doc.doc_id), doc]));
  const conceptsById = new Map(sourceGraph.concepts.map((concept) => [concept.id, concept]));
  const seedRefs = [...new Set((Array.isArray(seeds) ? seeds : []).filter((ref) => isNodeRef(ref)))];
  const seedSet = new Set(seedRefs);
  const depth = Math.max(1, Math.min(MAX_RELATED_DEPTH,
    typeof options.depth === 'number' && Number.isInteger(options.depth) ? options.depth : 3));
  const limit = Math.max(1, Math.min(MAX_RELATED_LIMIT,
    typeof options.limit === 'number' && Number.isInteger(options.limit) ? options.limit : 10));
  const category = textOf(options.category);
  const includeAuto = options.includeAuto !== false;

  /** @type {Map<string, any>} */
  const found = new Map();
  /** @type {Map<string, any[]>} */
  const adjacency = new Map();
  for (const relation of sourceGraph.relations) {
    /** @type {any[]} */ const fromList = adjacency.get(relation.from) ?? [];
    fromList.push({ ref: relation.to, relation, direction: 'out' });
    adjacency.set(relation.from, fromList);
    /** @type {any[]} */ const toList = adjacency.get(relation.to) ?? [];
    toList.push({ ref: relation.from, relation, direction: 'in' });
    adjacency.set(relation.to, toList);
  }

  /** @type {{node: string, score: number, via: any[]}[]} */
  let frontier = seedRefs.map((node) => ({ node, score: 1, via: [] }));
  for (let hop = 0; hop < depth; hop += 1) {
    // One best entry per node keeps a hub from being enqueued once per
    // incoming path; the previous array frontier grew roughly quadratically.
    /** @type {Map<string, {node: string, score: number, via: any[]}>} */
    const nextFrontier = new Map();
    for (const current of frontier) {
      for (const edge of adjacency.get(current.node) ?? []) {
        if (seedSet.has(edge.ref)) continue;
        const weight = normalizeRelationWeight(edge.relation.weight);
        const score = current.score * weight * AUTO_RELATION_DECAY;
        const step = {
          relation_id: edge.relation.relation_id,
          type: edge.relation.type,
          direction: edge.direction,
          weight,
          from: edge.relation.from,
          to: edge.relation.to,
          from_label: nodeLabel(edge.relation.from, docsById, conceptsById),
          to_label: nodeLabel(edge.relation.to, docsById, conceptsById),
          source: edge.relation.source,
          verified: edge.relation.verified,
        };
        const via = [...current.via, step];
        if (score > (found.get(edge.ref)?.score ?? 0)) {
          found.set(edge.ref, {
            ref: edge.ref,
            score,
            via,
            evidence: [],
            auto: false,
            origin_hop: hop + 1,
          });
          if (hop + 1 < depth) {
            const queued = nextFrontier.get(edge.ref);
            if (!queued || score > queued.score) nextFrontier.set(edge.ref, { node: edge.ref, score, via });
          }
        }
      }
    }
    frontier = [...nextFrontier.values()];
    if (frontier.length === 0) break;
  }

  // Implicit association: shared tags/tokens/URL from seed documents. These
  // candidates are recomputed on read and are never persisted or verified.
  if (includeAuto) {
    const seedsDocs = seedRefs
      .filter((ref) => nodeKind(ref) === 'doc')
      .map((ref) => docsById.get(nodeId(ref)))
      .filter(Boolean);
    /** @type {Map<string, ReturnType<typeof documentFeatures>>} */
    const features = new Map();
    /** @param {any} doc */
    const featuresOf = (doc) => {
      const key = String(doc.doc_id);
      if (!features.has(key)) features.set(key, documentFeatures(doc));
      return /** @type {ReturnType<typeof documentFeatures>} */ (features.get(key));
    };
    for (const seedDoc of seedsDocs) {
      const left = featuresOf(seedDoc);
      for (const doc of documents) {
        const ref = docNodeRef(doc);
        if (seedSet.has(ref) || doc.doc_id === seedDoc.doc_id) continue;
        const score = associationFeatures(left, featuresOf(doc)).score;
        if (score < AUTO_RELATION_MIN) continue;
        const previous = found.get(ref);
        if (!previous || (previous.auto && score > previous.score)) {
          found.set(ref, {
            ref,
            score: score * AUTO_RELATION_DECAY,
            via: [],
            evidence: associationFeatures(left, featuresOf(doc)).evidence,
            auto: true,
          });
        }
      }
    }
    // A concept whose name/alias matches a seed's tag explains a tag-driven
    // association even before the user draws an explicit edge.
    for (const seedDoc of seedsDocs) {
      const tags = Array.isArray(seedDoc.tags) ? seedDoc.tags : [];
      for (const tag of tags) {
        const concept = findConceptByName(sourceGraph.concepts, tag);
        if (!concept) continue;
        const ref = conceptNodeRef(concept);
        if (seedSet.has(ref)) continue;
        const previous = found.get(ref);
        const score = 0.45 * AUTO_RELATION_DECAY;
        if (!previous || (previous.auto && score > previous.score)) {
          found.set(ref, {
            ref,
            score,
            via: [],
            evidence: [`标签命中概念：${concept.name}`],
            auto: true,
          });
        }
      }
    }
    // The reverse direction: a concept query should still find documents that
    // carry its name/alias as a tag even before explicit doc→concept edges are
    // drawn. This is the lightweight associative path for “概念 → 知识”.
    for (const conceptRef of seedRefs) {
      if (nodeKind(conceptRef) !== 'concept') continue;
      const concept = conceptsById.get(nodeId(conceptRef));
      if (!concept) continue;
      const names = new Set([
        normalizedName(concept.name),
        ...(Array.isArray(concept.aliases) ? concept.aliases : []).map((/** @type {any} */ alias) => normalizedName(alias)),
      ]);
      for (const doc of documents) {
        const ref = docNodeRef(doc);
        if (seedSet.has(ref)) continue;
        const tags = Array.isArray(doc.tags) ? doc.tags : [];
        if (!tags.some((/** @type {any} */ tag) => names.has(normalizedName(tag)))) continue;
        const previous = found.get(ref);
        const score = 0.45 * AUTO_RELATION_DECAY;
        if (!previous || (previous.auto && score > previous.score)) {
          found.set(ref, {
            ref,
            score,
            via: [],
            evidence: [`标签命中概念：${concept.name}`],
            auto: true,
          });
        }
      }
    }
  }

  const rows = [...found.values()];
  /** @type {any[]} */
  const hits = [];
  /** @type {any[]} */
  const concepts = [];
  for (const row of rows) {
    if (nodeKind(row.ref) === 'doc') {
      const doc = docsById.get(nodeId(row.ref));
      if (!doc) continue;
      if (category !== '' && String(doc.category ?? '') !== category) continue;
      hits.push({
        ref: row.ref,
        doc_id: doc.doc_id,
        text: doc.text,
        category: doc.category,
        source: doc.source,
        tags: Array.isArray(doc.tags) ? doc.tags : [],
        url: fieldUrl(doc),
        verified: doc.verified === true,
        score: row.score,
        via: row.via,
        evidence: row.evidence,
        auto: row.auto === true,
      });
    } else {
      const concept = conceptsById.get(nodeId(row.ref));
      if (!concept) continue;
      concepts.push({
        ref: row.ref,
        id: concept.id,
        name: concept.name,
        aliases: concept.aliases,
        description: concept.description,
        score: row.score,
        via: row.via,
        evidence: row.evidence,
        auto: row.auto === true,
      });
    }
  }
  hits.sort((left, right) => right.score - left.score || left.doc_id.localeCompare(right.doc_id));
  concepts.sort((left, right) => right.score - left.score || left.name.localeCompare(right.name));
  return {
    seeds: seedRefs.map((ref) => ({
      ref,
      label: nodeLabel(ref, docsById, conceptsById),
      kind: nodeKind(ref),
    })),
    hits: hits.slice(0, limit),
    concepts: concepts.slice(0, Math.min(limit, 10)),
  };
}

/** @param {any} doc */
function fieldUrl(doc) {
  return typeof doc?.url === 'string' ? doc.url : '';
}

/**
 * Discover deterministic candidate relations between documents.
 * @param {any} graph
 * @param {any[]} docs
 * @param {{limit?: number, minScore?: number, category?: string}} [options]
 */
export function discoverRelationCandidates(graph, docs, options = {}) {
  const sourceGraph = normalizeGraph(graph);
  const documents = (Array.isArray(docs) ? docs : [])
    .filter((doc) => doc && typeof doc.doc_id === 'string')
    .slice(0, 4000);
  const limit = Math.max(1, Math.min(MAX_DISCOVER_LIMIT,
    typeof options.limit === 'number' && Number.isInteger(options.limit) ? options.limit : 20));
  const minScore = typeof options.minScore === 'number' && Number.isFinite(options.minScore)
    ? Math.max(0, Math.min(1, options.minScore)) : AUTO_RELATION_MIN;
  const category = textOf(options.category);
  const filtered = category === '' ? documents : documents.filter((doc) => String(doc.category ?? '') === category);
  const features = filtered.map((doc) => documentFeatures(doc));
  /** @type {Map<string, Set<string>>} */
  const tagBuckets = new Map();
  /** @type {Map<string, Set<string>>} */
  const tokenBuckets = new Map();
  /** @param {Map<string, Set<string>>} buckets @param {Set<string>} values @param {string} docId */
  const addToBuckets = (buckets, values, docId) => {
    for (const value of values) {
      let bucket = buckets.get(value);
      if (!bucket) {
        bucket = new Set();
        buckets.set(value, bucket);
      }
      if (bucket.size < MAX_BUCKET_POSTINGS) bucket.add(docId);
    }
  };
  filtered.forEach((doc, index) => {
    addToBuckets(tagBuckets, features[index].tags, String(doc.doc_id));
    addToBuckets(tokenBuckets, features[index].tokens, String(doc.doc_id));
  });
  /** @type {Set<string>} */
  const pairKeys = new Set();
  /** @param {Map<string, Set<string>>} buckets */
  const collectPairs = (buckets) => {
    for (const members of buckets.values()) {
      if (members.size < 2) continue;
      const ids = [...members];
      for (let left = 0; left < ids.length; left += 1) {
        for (let right = left + 1; right < ids.length; right += 1) {
          const a = ids[left];
          const b = ids[right];
          if (a === b) continue;
          pairKeys.add(a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);
          if (pairKeys.size >= MAX_CANDIDATE_PAIRS) return;
        }
      }
    }
  };
  collectPairs(tagBuckets);
  if (pairKeys.size < MAX_CANDIDATE_PAIRS) collectPairs(tokenBuckets);
  const byId = new Map(filtered.map((doc, index) => [String(doc.doc_id), { doc, feature: features[index] }]));
  const explicitPairs = new Set();
  for (const relation of sourceGraph.relations) {
    if (nodeKind(relation.from) !== 'doc' || nodeKind(relation.to) !== 'doc') continue;
    const a = nodeId(relation.from);
    const b = nodeId(relation.to);
    explicitPairs.add(a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);
  }
  /** @type {any[]} */
  const candidates = [];
  for (const key of pairKeys) {
    if (explicitPairs.has(key)) continue;
    const [leftId, rightId] = key.split('\u0000');
    const left = byId.get(leftId);
    const right = byId.get(rightId);
    if (!left || !right) continue;
    const association = associationFeatures(left.feature, right.feature);
    if (association.score < minScore) continue;
    candidates.push({
      from: docNodeRef(left.doc),
      to: docNodeRef(right.doc),
      from_doc_id: left.doc.doc_id,
      to_doc_id: right.doc.doc_id,
      from_label: clip(textOf(left.doc.text), 120),
      to_label: clip(textOf(right.doc.text), 120),
      type: 'related_to',
      weight: association.score,
      evidence: association.evidence,
      source: 'auto',
      verified: false,
    });
  }
  candidates.sort((left, right) => right.weight - left.weight);
  return candidates.slice(0, limit);
}
