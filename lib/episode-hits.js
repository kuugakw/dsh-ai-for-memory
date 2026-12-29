/**
 * Episodic (context) search helpers used by `aim_search`/`aim_context`.
 *
 * Extracted from tools.js so the tool file only composes tools. These helpers
 * depend on the retrieval/fan-out layer, not on any tool definition, and are
 * exercised through the tool tests.
 */

import { effectivePluginConfig, localRerankFallbacks } from './model-routing.js';
import { stripCategoryWords } from './knowledge-query-parse.js';
import { clip } from './text.js';
import {
  contentCoverageOf, isNoiseContentCoverage, isStrongContentCoverage,
} from './query-understanding.js';
import {
  normalizedAcrossStores,
  rerankLocalCandidates,
} from './retrieval-orchestrator.js';
import { externalOpEndpointFrom } from './tool-format.js';
import {
  CONTEXT_SEMANTIC_WEAK_SCORE,
  contextSemanticPlan,
  searchContextSemantic,
} from './context-rag.js';
import { scheduleLocalRagRefresh } from './rag-auto.js';

/**
 * Does the question have a topical subject beyond the SQL scope and the
 * metric/open wrappers? "错误修复有多少条，相关文档有哪些" is scope-only and
 * benefits from a recency listing; "错误修复有多少条关于端口冲突的" has a
 * real topic and should rely on the ranked supplement instead.
 *
 * @param {string} query
 */
export function hasTopicalSubject(query) {
  const residue = stripCategoryWords(query)
    .replace(/(?:有多少|多少|几条|几篇|几个|几项|数量|总数|总计|统计|汇总|盘点|分别|各|每个|每类|所有|按分类|按来源|按标签|相关文档|相关|文档|记录|内容|知识|列表|列出|列举|哪些|什么|并|且|给出|关于|来源为|来源|标签为|的|了|条|篇|个|项|有)/g, '')
    .replace(/[\s，。；;、！？?]/g, '');
  return residue.length >= 2;
}

/**
 * Merge episodic hits from several readable stores by per-store rank.
 *
 * @param {Array<any>} sources
 * @param {string} query
 * @param {number} topK
 * @param {string} [expansion] - deterministic referential expansion; it already
 *   contains the original query, so it is used verbatim when present.
 * @returns {Array<any>}
 */
export function collectEpisodeHits(sources, query, topK, expansion = '') {
  const searchText = expansion.trim() === '' ? query : expansion;
  const pending = [];
  for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex += 1) {
    const source = sources[sourceIndex];
    if (typeof source.store.searchEpisodes !== 'function') continue;
    const found = source.store.searchEpisodes(searchText, {
      topK: Math.max(topK, 10),
      mode: 'bm25',
    });
    for (const hit of found) {
      const coverage = contentCoverageOf(query, hit);
      // Episode search uses the same unigram/bigram index as knowledge. Drop
      // the near-zero tail here instead of returning it as a "found" turn; a
      // weak-but-not-zero hit stays visible with a marker.
      if (isNoiseContentCoverage(coverage)) continue;
      pending.push({
        ...hit,
        low_confidence: !isStrongContentCoverage(coverage),
        origin_label: source.label,
        origin_key: source.key,
        origin_scope: source.scope,
        sourceKey: String(sourceIndex),
      });
    }
  }
  const scores = normalizedAcrossStores(pending.map((row) => ({
    raw: Number(row.score) || 0,
    sourceKey: row.sourceKey,
  })));
  return pending
    .map((row, index) => ({ ...row, score: scores[index] ?? 0 }))
    .sort((left, right) => (right.score - left.score)
      || String(right.created_at).localeCompare(String(left.created_at)))
    .slice(0, topK);
}

/**
 * Context search with the optional semantic channel.
 *
 * Lexical search stays the floor: an absent, stale or unreachable semantic
 * index falls back to BM25 for that source instead of hiding the archive.
 * Embedding/generation settings follow the existing context retrieval override
 * (`retrievalOverrides.context` / `retrievalMode`). A local embedding endpoint
 * may build its first index in the background; external endpoints only build
 * through an explicit `aim_context action=index` so writing memory never turns
 * into an implicit upload.
 *
 * @param {Array<any>} sources
 * @param {string} query
 * @param {number} topK
 * @param {string} [expansion]
 * @param {{config?: any, fetchImpl?: any}} [options]
 * @returns {Promise<{hits: Array<any>, note: string, semantic: boolean}>}
 */
export async function collectEpisodeHitsAsync(sources, query, topK, expansion = '', options = {}) {
  const searchText = expansion.trim() === '' ? query : expansion;
  const lexical = collectEpisodeHits(sources, query, Math.max(topK * 2, 24), expansion);
  const lexicalLimit = Math.max(topK, 10);
  const plan = options.config ? contextSemanticPlan(options.config) : null;
  if (!plan || !plan.enabled) return { hits: lexical, note: '', semantic: false };
  if (!plan.ready) {
    return {
      hits: lexical,
      note: `\n上下文语义检索不可用：${plan.reason}已回退词面检索。`,
      semantic: false,
    };
  }
  /** @type {Map<string, any[]>} */
  const lexicalBySource = new Map();
  for (const hit of lexical) {
    const key = String(hit.origin_key ?? '');
    const rows = lexicalBySource.get(key) ?? [];
    rows.push(hit);
    lexicalBySource.set(key, rows);
  }
  /** @type {Map<string, any[]>} */
  const semanticBySource = new Map();
  let fallbackCount = 0;
  let scheduledLocal = false;
  let lastReason = '';
  for (const source of sources) {
    if (!source?.store || typeof source.store.searchEpisodes !== 'function') continue;
    const key = String(source.key ?? '');
    if (typeof source.store.root !== 'string' || source.store.root === '') {
      fallbackCount += 1;
      continue;
    }
    const result = await searchContextSemantic(source.store, searchText, plan, {
      topK: lexicalLimit,
      fetchImpl: options.fetchImpl,
    });
    if (!result.ok) {
      fallbackCount += 1;
      lastReason = result.reason || lastReason;
      if (plan.local) {
        // First search with a local model may create the index lazily. It is
        // background work, so this query still returns the lexical floor now.
        if (result.reason === 'no-index') {
          if (scheduleLocalRagRefresh(options.config, source.store, {
            target: 'context', allowCreate: true, delayMs: 0,
          })) scheduledLocal = true;
        } else if (scheduleLocalRagRefresh(options.config, source.store, { target: 'context' })) {
          scheduledLocal = true;
        }
      }
      continue;
    }
    const usable = result.hits.filter((hit) => hit.kind === 'context' || hit.kind === 'staging');
    if (usable.length === 0) {
      fallbackCount += 1;
      continue;
    }
    const rows = usable.map((hit) => ({
      ...hit,
      semantic: true,
      raw_score: Number(hit.score) || 0,
      low_confidence: (Number(hit.score) || 0) < CONTEXT_SEMANTIC_WEAK_SCORE,
      origin_label: source.label,
      origin_key: source.key,
      origin_scope: source.scope,
    }));
    semanticBySource.set(key, rows);
    if (plan.local) {
      // Keep an existing local index fresh without paying a rebuild on every
      // query; a later search sees the newly archived turn.
      if (scheduleLocalRagRefresh(options.config, source.store, { target: 'context' })) scheduledLocal = true;
    }
  }
  const semanticRows = [...semanticBySource.values()].flat();
  if (semanticRows.length === 0) {
    const why = lastReason && lastReason !== 'no-index' ? `（${lastReason}）` : '';
    return {
      hits: lexical,
      note: `\n上下文语义索引不可用${why}，本次已回退词面检索。`
        + (scheduledLocal
          ? '本机语义索引正在后台建立/刷新，完成后的检索会自动使用。'
          : plan.local ? '' : '可执行 aim_context action=index 建立索引。'),
      semantic: false,
    };
  }
  // Semantic rows carry cosine scores; normalize across sources so one store
  // with a larger raw score cannot dominate the merged result. Source-level
  // fallback keeps lexical rows from stores whose index is not available yet.
  // `searchContextSemantic` returns rows without sourceKey; bucket by origin
  // key first so normalization receives the same grouping as lexical search.
  const semanticNormalized = normalizedAcrossStores(semanticRows.map((row) => ({
    raw: row.raw_score,
    sourceKey: String(row.origin_key ?? ''),
  })));
  semanticRows.forEach((row, index) => {
    row.score = semanticNormalized[index] ?? 0;
  });
  /** @type {Map<string, any>} */
  const merged = new Map();
  for (const source of sources) {
    const key = String(source?.key ?? '');
    const sem = semanticBySource.get(key);
    const lex = lexicalBySource.get(key) ?? [];
    if (sem && sem.length > 0) {
      const combined = plan.mode === 'hybrid' ? [...sem, ...lex] : sem;
      for (const hit of combined) {
        const id = `${key}\u0000${hit.doc_id}`;
        const previous = merged.get(id);
        if (!previous || Number(hit.score) > Number(previous.score)) merged.set(id, hit);
      }
    } else {
      for (const hit of lex) merged.set(`${key}\u0000${hit.doc_id}`, hit);
    }
  }
  const hits = [...merged.values()]
    .sort((left, right) => (Number(right.score) || 0) - (Number(left.score) || 0)
      || String(right.created_at).localeCompare(String(left.created_at)))
    .slice(0, topK);
  const fallbackSources = semanticBySource.size < sources.filter((source) => typeof source?.store?.searchEpisodes === 'function').length;
  const note = fallbackSources || fallbackCount > 0
    ? `\n上下文检索已使用语义索引（${plan.model}），未建索引/不可用的范围已回退词面检索。`
    : `\n上下文检索使用了语义索引（${plan.model}）。`;
  return { hits, note, semantic: true };
}

/**
 * Use the configured (often local llama.cpp) reranker on episodic candidates.
 *
 * Context search is intentionally independent from the knowledge RAG index,
 * but it should still use the same reranker when the user selected hybrid
 * retrieval. Cross-encoder rerank only sees the head of the BM25 list; a dead
 * endpoint keeps the lexical order, so this can improve ranking but never
 * remove the candidate rows.
 *
 * @param {any} config
 * @param {string} query
 * @param {Array<any>} hits
 * @returns {Promise<{hits: Array<any>, note: string}>}
 */
export async function rerankEpisodicHits(config, query, hits) {
  if (hits.length < 2) return { hits, note: '' };
  const effective = effectivePluginConfig(config);
  const mode = effective.retrievalModes?.context ?? effective.retrievalMode;
  const rerankModel = String(effective.externalRerankModel ?? '').trim();
  const shouldRerank = (effective.localRerank === true || mode === 'hybrid') && rerankModel !== '';
  if (!shouldRerank) return { hits, note: '' };
  const endpoint = externalOpEndpointFrom(effective, 30000);
  const fallbacks = localRerankFallbacks(effective);
  const candidates = hits.slice(0, 24).map((hit) => ({ ...hit, text: String(hit.source_text ?? hit.text ?? '') }));
  const outcome = await rerankLocalCandidates(endpoint, query, candidates, fallbacks);
  if (!outcome.applied) {
    return { hits, note: outcome.note === '' ? '' : `\n${outcome.note}` };
  }
  const rerankedIds = new Set(outcome.rows.map((row) => row.doc_id));
  const appliedNote = outcome.note === ''
    ? `\n已用 Rerank 模型（${rerankModel}）重排前 ${Math.min(hits.length, 24)} 条候选。`
    : `\n${outcome.note}\n已用备用 Rerank 模型重排前 ${Math.min(hits.length, 24)} 条候选。`;
  return {
    hits: [...outcome.rows, ...hits.filter((hit) => !rerankedIds.has(hit.doc_id))],
    note: appliedNote,
  };
}

/**
 * Render episodic hits: context_id/turn for restore, or a process record.
 *
 * @param {Array<any>} hits
 * @param {'summary'|'full'} [detail]
 * @returns {string}
 */
export function formatEpisodeHits(hits, detail = 'summary') {
  const lines = [];
  for (const hit of hits) {
    const created = String(hit.created_at ?? '').replace('T', ' ').slice(0, 19);
    const weak = hit.low_confidence === true ? '｜⚠ 词面弱相关' : '';
    if (hit.kind === 'staging') {
      lines.push(`- [过程记录] ${hit.staging_kind || 'unknown'} · ${created}`
        + `${hit.origin_label ? ` · ${hit.origin_label}` : ''}${weak}`);
    } else {
      lines.push(`- [${hit.context_id}] 第 ${hit.turn} 轮 · ${created}`
        + ` · ${hit.label || '未命名'}${hit.origin_label ? ` · ${hit.origin_label}` : ''}${weak}`);
    }
    let body = String(hit.source_text || hit.text || '');
    if (detail === 'summary') {
      const start = Number.isInteger(hit.chunk_start) ? hit.chunk_start : 0;
      const width = Number.isInteger(hit.chunk_chars) && hit.chunk_chars > 0
        ? Math.max(Number(hit.chunk_chars), 700)
        : 700;
      body = body.slice(start, start + width);
    }
    lines.push(`  ${clip(body, detail === 'full' ? 4000 : 900)}`);
    if (hit.kind === 'context' && hit.context_id) {
      lines.push(`  恢复：aim_context action=restore context_id=${hit.context_id}`);
    }
  }
  return lines.join('\n');
}
