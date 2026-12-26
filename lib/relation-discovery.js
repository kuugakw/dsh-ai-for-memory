/**
 * Model-assisted relation candidate discovery.
 *
 * Candidates are read-only suggestions: they are never written into the graph
 * here. Lexical discovery is local and synchronous; embedding and LLM
 * discovery are explicit opt-in calls to the configured external model
 * endpoint, matching the plugin's existing separate embedding/chat transport.
 */

import { chat, embed, externalConfigFrom } from './external.js';
import { RELATION_TYPES, normalizeRelationType, normalizeRelationWeight } from './knowledge-graph.js';
import { effectivePluginConfig } from './model-routing.js';
import { clip } from './text.js';
import { errorMessage } from './errors.js';

const MAX_SEMANTIC_DOCS = 200;
const MAX_LLM_DOCS = 24;
const EMBED_BATCH = 32;
const EMBED_MIN_SCORE = 0.6;

/** @param {any} doc */
function docLabel(doc) {
  return `${doc.doc_id}：${clip(String(doc.text ?? ''), 120)}`;
}

/** @param {any} doc */
function docEmbeddingText(doc) {
  const tags = Array.isArray(doc.tags) && doc.tags.length > 0 ? `标签：${doc.tags.join('，')}\n` : '';
  return clip(`${tags}${String(doc.text ?? '')}`, 1500);
}

/** @param {number[]} left @param {number[]} right */
function cosine(left, right) {
  const size = Math.min(left.length, right.length);
  if (size === 0) return 0;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < size; index += 1) {
    const a = Number(left[index]);
    const b = Number(right[index]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / Math.sqrt(leftNorm * rightNorm);
}

/** @param {any[]} docs @param {string} category */
function selectDocs(docs, category) {
  const wanted = String(category ?? '').trim();
  return docs.filter((doc) => doc && typeof doc.doc_id === 'string'
    && (wanted === '' || String(doc.category ?? '') === wanted)
    && (String(doc.text ?? '').trim() !== '' || (Array.isArray(doc.tags) && doc.tags.length > 0)));
}

/** @param {any[]} relations */
function explicitDocPairs(relations) {
  const pairs = new Set();
  for (const relation of relations) {
    if (!String(relation?.from ?? '').startsWith('doc:') || !String(relation?.to ?? '').startsWith('doc:')) continue;
    const a = String(relation.from).slice(4);
    const b = String(relation.to).slice(4);
    pairs.add(a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);
  }
  return pairs;
}

/** @param {string} from @param {string} to @param {string} type @param {any[]} relations */
function relationExists(relations, from, to, type) {
  const symmetric = type === 'related_to' || type === 'sibling_of' || type === 'contradicts';
  return relations.some((relation) => relation?.type === type
    && ((relation.from === from && relation.to === to)
      || (symmetric && relation.from === to && relation.to === from)));
}

/**
 * @param {any} store
 * @param {any} rawConfig
 * @param {{method?: string, limit?: number, category?: string, minScore?: number, fetchImpl?: any}} [options]
 */
export async function discoverRelationsForStore(store, rawConfig, options = {}) {
  const requestedMethod = String(options.method ?? '');
  const method = ['lexical', 'embedding', 'llm'].includes(requestedMethod) ? requestedMethod : 'lexical';
  const limit = Math.max(1, Math.min(50,
    typeof options.limit === 'number' && Number.isInteger(options.limit) ? options.limit : 20));
  const category = typeof options.category === 'string' ? options.category.trim() : '';
  const minScore = typeof options.minScore === 'number' && Number.isFinite(options.minScore)
    ? Math.max(0, Math.min(1, options.minScore)) : undefined;
  if (method === 'lexical') {
    if (typeof store.discoverRelations !== 'function') return { ok: false, error: '当前存储不支持关系发现' };
    const result = store.discoverRelations({
      limit,
      ...(category !== '' ? { category } : {}),
      ...(minScore !== undefined ? { minScore } : {}),
    });
    return { ok: true, method: 'lexical', candidates: result.candidates ?? [], note: '' };
  }

  const effective = effectivePluginConfig(rawConfig);
  const endpoint = externalConfigFrom(effective);
  const allDocs = selectDocs(/** @type {any[]} */ (store.documents()), category);
  const graph = typeof store.graphData === 'function' ? store.graphData() : { concepts: [], relations: [] };
  const relations = Array.isArray(graph.relations) ? graph.relations : [];
  if (allDocs.length < 2) {
    return { ok: true, method, candidates: [], note: '当前范围内少于两篇可比较的知识。' };
  }

  if (method === 'embedding') {
    const selected = allDocs.slice(0, MAX_SEMANTIC_DOCS);
    const vectors = [];
    for (let offset = 0; offset < selected.length; offset += EMBED_BATCH) {
      const batch = selected.slice(offset, offset + EMBED_BATCH);
      const result = await embed(endpoint, batch.map(docEmbeddingText), options.fetchImpl);
      if (result.ok !== true) {
        return { ok: false, method, error: errorMessage(result.error ?? 'Embedding 服务不可用') };
      }
      vectors.push(...(Array.isArray(result.vectors) ? result.vectors : []));
    }
    if (vectors.length !== selected.length) {
      return { ok: false, method, error: `Embedding 返回 ${vectors.length} 个向量，期望 ${selected.length} 个` };
    }
    const existing = explicitDocPairs(relations);
    const threshold = minScore ?? EMBED_MIN_SCORE;
    const candidates = [];
    for (let left = 0; left < selected.length; left += 1) {
      for (let right = left + 1; right < selected.length; right += 1) {
        const leftDoc = selected[left];
        const rightDoc = selected[right];
        const a = leftDoc.doc_id;
        const b = rightDoc.doc_id;
        if (existing.has(a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`)) continue;
        const score = cosine(vectors[left], vectors[right]);
        if (!Number.isFinite(score) || score < threshold) continue;
        candidates.push({
          from: `doc:${a}`,
          to: `doc:${b}`,
          from_doc_id: a,
          to_doc_id: b,
          from_label: docLabel(leftDoc),
          to_label: docLabel(rightDoc),
          type: 'related_to',
          weight: normalizeRelationWeight(score),
          evidence: [`embedding 余弦相似度 ${score.toFixed(3)}`],
          source: 'auto',
          verified: false,
        });
      }
    }
    candidates.sort((left, right) => right.weight - left.weight);
    return {
      ok: true,
      method,
      candidates: candidates.slice(0, limit),
      note: allDocs.length > selected.length
        ? `当前范围有 ${allDocs.length} 篇知识，本次只比较前 ${selected.length} 篇。` : '',
    };
  }

  // LLM extraction: only explicit doc ids from the selected window are valid
  // document endpoints; concept endpoints use `concept:名称` and become
  // unverified nodes only if the user accepts the candidate.
  const selected = allDocs
    .slice()
    .sort((left, right) => String(right.updated_at ?? '').localeCompare(String(left.updated_at ?? '')))
    .slice(0, MAX_LLM_DOCS);
  const byId = new Map(selected.map((doc) => [String(doc.doc_id), doc]));
  const promptRows = selected.map((doc) => {
    const tags = Array.isArray(doc.tags) && doc.tags.length > 0 ? doc.tags.join('，') : '';
    return `- doc:${doc.doc_id}｜${doc.category}｜标签：${tags}｜${clip(String(doc.text ?? '').replace(/\s+/g, ' '), 500)}`;
  });
  const result = await chat(endpoint, {
    messages: [
      {
        role: 'system',
        content: '你是知识关系抽取器。只根据输入的知识条目提出可复核的关系候选；'
          + 'doc 端点必须来自输入中的 doc id，概念端点写 concept:名称（名称必须在文本中出现或与主题直接相关）。'
          + '只输出 JSON 数组，每项形如 {"from":"doc:<id>","to":"doc:<id>" 或 "concept:<名称>","type":"related_to|part_of|depends_on|causes|contradicts|supersedes|example_of|sibling_of","confidence":0~1,"evidence":"依据"}。'
          + `最多 ${limit} 条；没有关系输出 []；不要解释，不要编造事实。`,
      },
      { role: 'user', content: `知识条目：\n${promptRows.join('\n')}` },
    ],
    temperature: 0,
    maxTokens: 1200,
  }, options.fetchImpl);
  if (result.ok !== true) {
    return { ok: false, method, error: errorMessage(result.error ?? '对话模型不可用') };
  }
  const cleaned = String(result.text ?? '').replace(/```(?:json)?/gi, '').trim();
  let parsed = [];
  try {
    const value = JSON.parse(cleaned);
    if (Array.isArray(value)) parsed = value;
    else if (Array.isArray(value?.relations)) parsed = value.relations;
  } catch {
    const start = cleaned.indexOf('[');
    const end = cleaned.lastIndexOf(']');
    if (start >= 0 && end > start) {
      try {
        const value = JSON.parse(cleaned.slice(start, end + 1));
        if (Array.isArray(value)) parsed = value;
      } catch { /* invalid reply -> empty candidates */ }
    }
  }
  const endpointRef = (/** @type {any} */ raw) => {
    const text = String(raw ?? '').trim();
    if (text === '') return null;
    if (text.startsWith('doc:')) {
      const id = text.slice(4).trim();
      return byId.has(id) ? { ref: `doc:${id}`, label: docLabel(byId.get(id)), docId: id } : null;
    }
    if (text.startsWith('concept:')) {
      const name = text.slice('concept:'.length).trim();
      return name !== '' && name.length <= 60 ? { ref: `concept:${name}`, label: `概念：${name}`, docId: '' } : null;
    }
    if (byId.has(text)) return { ref: `doc:${text}`, label: docLabel(byId.get(text)), docId: text };
    return null;
  };
  const candidates = [];
  const seen = new Set();
  for (const row of parsed.slice(0, limit * 2)) {
    if (!row || typeof row !== 'object') continue;
    const from = endpointRef(row.from);
    const to = endpointRef(row.to);
    if (!from || !to || from.ref === to.ref) continue;
    const rawType = typeof row.type === 'string' ? row.type.trim() : 'related_to';
    if (!RELATION_TYPES.includes(rawType)) continue;
    const type = normalizeRelationType(rawType);
    if (relationExists(relations, from.ref, to.ref, type)) continue;
    const confidence = typeof row.confidence === 'number' && Number.isFinite(row.confidence)
      ? Math.max(0, Math.min(1, row.confidence)) : 0.5;
    if (minScore !== undefined && confidence < minScore) continue;
    const key = `${from.ref}\u0000${to.ref}\u0000${type}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const rawEvidence = Array.isArray(row.evidence)
      ? row.evidence : (typeof row.evidence === 'string' ? [row.evidence] : []);
    const evidence = rawEvidence.map((/** @type {any} */ item) => clip(String(item ?? ''), 300)).filter(Boolean).slice(0, 5);
    if (evidence.length === 0) evidence.push(`LLM 抽取（置信度 ${confidence.toFixed(2)}）`);
    candidates.push({
      from: from.ref,
      to: to.ref,
      from_doc_id: from.docId,
      to_doc_id: to.docId,
      from_label: from.label,
      to_label: to.label,
      type,
      weight: normalizeRelationWeight(confidence),
      evidence,
      source: 'auto',
      verified: false,
    });
    if (candidates.length >= limit) break;
  }
  return {
    ok: true,
    method,
    candidates,
    note: allDocs.length > selected.length
      ? `当前范围有 ${allDocs.length} 篇知识，本次只抽取最近 ${selected.length} 篇。` : '',
  };
}

export const __relationDiscoveryTest = { cosine, selectDocs, explicitDocPairs };
