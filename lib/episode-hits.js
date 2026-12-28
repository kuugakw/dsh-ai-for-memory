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
