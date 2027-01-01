/**
 * `aim_search`: cross-conversation retrieval and SQL aggregation.
 */

import { registerCitationHits } from './citations.js';
import { recordCitationExposure } from './citation-metrics.js';
import { renderMemoryText, taggedText } from './egress.js';
import { effectivePluginConfig, localRerankFallbacks } from './model-routing.js';
import { applyDisclosure } from './retrieval.js';
import { RETRIEVAL_DEFAULTS } from './retrieval-defaults.js';
import {
  contentCoverageOf, isNoiseContentCoverage, isStrongContentCoverage,
  queryContentTerms, shouldPreferLocalQuery,
} from './query-understanding.js';
import { recordRouteMisroute } from './route-journal.js';
import { USAGE_BOOST, feedbackPrior } from './usage.js';
import { formatSqlResult, routeKnowledgeQuery, runSqlQuery, scopeOf } from './knowledge-query.js';
import { isFeatureDisabled } from './tool-names.js';
import { collectEpisodeHitsAsync, formatEpisodeHits, hasTopicalSubject } from './episode-hits.js';
import { TEXT_OUTPUT } from './tool-adapter.js';
import { WORKER_POLICY } from './worker-policy.js';
import {
  memoryContext, memorySources, memorySourcesWithVisibility, limitSearchSources, SEARCH_SOURCE_BUDGET,
} from './memory-context.js';
import { annotateConflictFlags, boundCrossSourceEntries, normalizedAcrossStores, queryVariantHitsAsync, sessionQueryExpansion, llmQueryRewrites, rerankLocalCandidates, searchWithRag, matchesKnowledgeScope } from './retrieval-orchestrator.js';
import { foldDuplicateHits, formatHits, externalOpEndpointFrom, pendingReviewCount, pendingReviewLine } from './tool-format.js';

/**
 * @param {any} config
 * @param {any} deps
 * @param {any} runtime
 * @returns {any}
 */
export function createSearchTool(config, deps, runtime) {
  return {
      name: 'aim_search',
      description:
        '检索项目记忆：指标/聚合/精确 id 走 SQL；模糊问题走 BM25/向量。'
        + '默认跨对话并包含共享层；include_shared=false 或 scope=session 可排除共享。'
        + '结果标来源、doc_id 和短稳定引用 c_xxxxxx；回答引用时写该句柄或 [doc_id]，会记为真实使用。'
        + '可用 feedback=helpful/unhelpful/clear 加 doc_id 显式反馈（不需 query）。'
        + '未确认条目降权。',
      parameters: {
        query: {
          type: 'string',
          description: '检索词或问题；显式 feedback 时可省略。',
        },
        feedback: {
          type: 'string',
          enum: ['helpful', 'unhelpful', 'clear'],
          description: '显式检索反馈：有用/无用/清除；需同时给 doc_id，作用于当前对话或共享层自有文档。',
        },
        doc_id: {
          type: 'string',
          description: 'feedback：要反馈的知识文档 doc_id。',
        },
        scope: {
          type: 'string',
          enum: ['all', 'session', 'shared'],
          description: 'all=本对话+已授权对话，无命中回退共享；session/shared 限定。',
        },
        include_shared: {
          type: 'boolean',
          description: 'all 时是否包含共享层；默认 true。显式 false 才排除。',
        },
        max_sources: {
          type: 'integer',
          minimum: 0,
          description: `一次检索最多扇出的可读对话数，默认 ${SEARCH_SOURCE_BUDGET}；0 表示不限。共享层不计入预算。`,
        },
        category: {
          type: 'string',
          description: '只检索知识分类，如 errors_fixes。',
        },
        route: {
          type: 'string',
          enum: ['auto', 'sql', 'vector', 'hybrid'],
          description: 'auto（默认）/sql/vector/hybrid。',
        },
        mode: {
          type: 'string',
          enum: ['bm25', 'vector', 'hybrid', 'fts5'],
          description: 'bm25（默认）/hybrid/vector/fts5；fts5 需 sqlite。',
        },
        top_k: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: `返回条数，默认 ${config.defaultTopK}。`,
        },
        detail: {
          type: 'string',
          enum: ['summary', 'full'],
          description: 'summary（默认）/full。',
        },
        related: {
          type: 'boolean',
          description: '是否在命中后附带相关的知识联想（默认 false）；联想不改变主排序，结果会标出关系路径和自动关联。',
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      /** @param {any} args */
      presentCall: (args) => ({
        card: 'generic',
        title: 'AI for Memory · search',
        kind: 'search',
        rawInput: args,
      }),
      /** @param {any} args @param {any} exec */
      async execute(args, exec) {
        const query = String(args?.query ?? '').trim();
        // The zero-model path defaults to BM25. The 128d hash-vector channel
        // is still available via mode=hybrid/vector, but BEIR SciFact showed it
        // losing 19 R@1 points versus BM25; do not make it the silent default.
        // An explicit route=vector must actually select the vector channel;
        // otherwise it silently returned the BM25 ranking.
        const requestedRoute = ['auto', 'sql', 'vector', 'hybrid'].includes(args?.route)
          ? args.route : RETRIEVAL_DEFAULTS.route;
        const mode = args?.mode ?? (requestedRoute === 'vector' ? 'vector' : RETRIEVAL_DEFAULTS.mode);
        const explicitMode = typeof args?.mode === 'string'
          && ['bm25', 'vector', 'hybrid', 'fts5'].includes(args.mode);
        const detail = args?.detail === 'full' ? 'full' : 'summary';
        const scope = ['all', 'session', 'shared'].includes(args?.scope) ? args.scope : 'all';
        const context = memoryContext(config, exec, deps, runtime);
        const sourceListing = memorySourcesWithVisibility(context, scope);
        let sources = sourceListing.sources;
        const sourceBudget = Number.isInteger(args?.max_sources) && args.max_sources >= 0
          ? args.max_sources : SEARCH_SOURCE_BUDGET;
        const bounded = limitSearchSources(sources, sourceBudget);
        sources = bounded.sources;
        const skippedSearchSources = bounded.skipped;
        let relatedSources = sources;
        if (scope === 'all' && args?.include_shared === false) {
          // Shared project rules are part of the default all-conversation
          // recall. Explicit false remains an escape hatch for callers that
          // intentionally isolate a conversation.
          const hasSessionSource = sources.some((source) => source.scope === 'session');
          if (hasSessionSource) sources = sources.filter((source) => source.scope !== 'shared');
        }
        const hiddenConversations = sourceListing.hiddenConversations;
        // Usage weights belong to the caller: own conversation, or the shared
        // layer when the caller explicitly searches it.
        const callerStore = scope === 'shared'
          ? context.scopes.sharedStore()
          : memorySources(context, 'session')[0].store;
        const feedbackSignal = args?.feedback === undefined ? '' : String(args.feedback);
        if (feedbackSignal !== '' && !['helpful', 'unhelpful', 'clear'].includes(feedbackSignal)) {
          throw new Error('feedback 必须是 helpful、unhelpful 或 clear');
        }
        if (feedbackSignal !== '') {
          const docId = String(args?.doc_id ?? '').trim();
          if (docId === '') throw new Error('feedback 需要 doc_id');
          if (!callerStore || typeof callerStore.recordKnowledgeFeedback !== 'function') {
            throw new Error('当前范围不支持检索反馈');
          }
          const result = await callerStore.recordKnowledgeFeedback(docId, feedbackSignal);
          const target = scope === 'shared' ? '共享层' : '当前对话';
          return feedbackSignal === 'clear'
            ? `已清除 ${docId} 的检索反馈（${target}）。`
            : `已记录检索反馈：${docId} ${feedbackSignal === 'helpful' ? '有用' : '无用'}`
              + `（累计有用 ${result.helpful} / 无用 ${result.unhelpful}，${target}）。`
              + '后续检索会按该反馈在通道内调整先验，不会改动词面/语义证据。';
        }
        if (query === '') throw new Error('query 必须为非空字符串');
        // Query expansion: a referential short question ("上次那个 bug") shares
        // few words with the memory that answers it, but the preceding turns do.
        // Only the local BM25 paths use the expansion; RAG already has a
        // semantic channel.
        const expansion = sessionQueryExpansion(config, exec, query);
        const topK = Number.isInteger(args?.top_k) && args.top_k > 0 ? args.top_k : config.defaultTopK;

        // Route: metrics / aggregation / exact ids → SQL; fuzzy documents → vector;
        // both signals → hybrid (SQL facts + vector context). JSON stays the base
        // material; SQL and RAG are derived views of it.
        const routed = requestedRoute === 'auto'
          ? routeKnowledgeQuery(query)
          : { route: requestedRoute, intent: `forced-${requestedRoute}`, reason: `手动指定 ${requestedRoute}` };

        // `category` is a tool-level filter, and a valid hybrid SQL plan may
        // also name a category in the question. Use the explicit argument
        // first, then the parsed scope, and apply the same value to the SQL
        // view, RAG candidates and local BM25. Previously SQL counted the
        // whole corpus while the supplement was category-filtered, so a hybrid
        // answer reported a global total next to category-only documents.
        const queryScope = (routed.route === 'sql' || routed.route === 'hybrid')
          && routed.intent !== 'raw-sql'
          && routed.intent !== 'exact-id'
          && !/^\s*(?:select|with)\b/i.test(query)
          ? scopeOf(query)
          : null;
        const categoryFilter = typeof args?.category === 'string' && args.category.trim() !== ''
          ? args.category.trim()
          : (queryScope?.category ?? '');
        const tagFilter = queryScope?.tag ?? '';
        const sourceFilter = queryScope?.source ?? '';
        /**
         * Optional associative section after the primary hits. It is deliberately
         * not mixed into ranking: the caller sees why a document was brought in
         * and can ignore weak automatic associations without losing the answer.
         * @param {string[]} seedIds
         * @param {string[]} [excludeIds]
         */
        const relatedSection = async (seedIds, excludeIds = seedIds) => {
          if (isFeatureDisabled(config, 'aim_related')
            || args?.related !== true || !Array.isArray(seedIds) || seedIds.length === 0) return '';
          const seen = new Set([...seedIds, ...(Array.isArray(excludeIds) ? excludeIds : [])].map((id) => String(id)));
          /** @type {any[]} */ const rows = [];
          for (const seedId of seedIds.slice(0, 3)) {
          for (const source of relatedSources) {
              if (typeof source.store.relatedDocs !== 'function') continue;
              const docs = /** @type {any[]} */ (source.store.documents());
              if (!docs.some((doc) => doc.doc_id === seedId)) continue;
              const result = source.store.relatedDocs({
                doc_id: seedId,
                depth: 3,
                limit: 3,
                include_auto: true,
                category: categoryFilter,
              });
              if (result.ok !== true) continue;
              for (const hit of result.hits ?? []) {
                if (tagFilter !== '' && !(Array.isArray(hit.tags) ? hit.tags : []).some((/** @type {any} */ value) => String(value) === tagFilter)) continue;
                if (sourceFilter !== '' && String(hit.source ?? '') !== sourceFilter) continue;
                const key = `${source.scope}:${source.key ?? ''}:${hit.doc_id}`;
                if (seen.has(String(hit.doc_id)) || rows.some((/** @type {any} */ row) => row.key === key)) continue;
                seen.add(String(hit.doc_id));
                rows.push({
                  key,
                  doc_id: hit.doc_id,
                  category: hit.category,
                  origin_label: source.label,
                  score: Number(hit.score) || 0,
                  text: String(hit.text ?? ''),
                  auto: hit.auto === true,
                  verified: hit.verified === true,
                  via: hit.via,
                  evidence: hit.evidence,
                });
              }
            }
          }
          if (rows.length === 0) return '';
          rows.sort((left, right) => right.score - left.score);
          const lines = ['相关联想（不改变上面的主排序；来自关系图/共同标签）：'];
          for (const row of rows.slice(0, 8)) {
            lines.push(`- [${row.category}] ${row.doc_id}（${row.origin_label}｜${row.verified ? '已确认' : '未确认'}`
              + `${row.auto ? '｜自动关联' : ''}）${row.text.slice(0, 240)}`);
            const via = Array.isArray(row.via) ? row.via : [];
            if (via.length > 0) {
              lines.push(`  关系路径：${via.map((/** @type {any} */ step) => `${step.from_label || step.from} ${step.direction === 'out' ? `--${step.type}-->` : `<--${step.type}--`} ${step.to_label || step.to}`).join('；')}`);
            } else if (Array.isArray(row.evidence) && row.evidence.length > 0) {
              lines.push(`  证据：${row.evidence.join('；')}`);
            }
          }
          return lines.join('\n');
        };
  const collectDocs = () => sources.flatMap((source) => /** @type {any[]} */ (source.store.documents())
  .map((doc) => ({
    ...doc,
    origin: source.label,
    origin_key: source.key ?? '',
    origin_scope: source.scope ?? 'session',
  })))
          .filter((doc) => categoryFilter === '' || doc.category === categoryFilter)
          .filter((doc) => sourceFilter === '' || String(doc.source ?? '') === sourceFilter)
          .filter((doc) => tagFilter === ''
            || (Array.isArray(doc.tags) && doc.tags.some((/** @type {any} */ value) => String(value) === tagFilter)));
        const scopeParts = [];
        if (categoryFilter !== '') scopeParts.push(`category=${categoryFilter}`);
        if (tagFilter !== '') scopeParts.push(`标签=${tagFilter}`);
        if (sourceFilter !== '') scopeParts.push(`来源=${sourceFilter}`);
        const scopeNote = (scopeParts.length === 0
          ? ''
          : `检索范围：${scopeParts.join('、')}（SQL 与补充检索均按此硬过滤）\n`)
          + (hiddenConversations > 0
            ? `范围提示：另有 ${hiddenConversations} 个对话未对外开放，本次不可见（如需读取请在面板把对话开放给本对话）。\n`
            : '')
          + (skippedSearchSources > 0
            ? `搜索预算：可读对话超过 ${sourceBudget} 个，本次只检索最近的 ${sourceBudget} 个对话，`
              + `跳过 ${skippedSearchSources} 个；可传 max_sources=0 检索全部。\n`
            : '');
        const sqlResult = routed.route === 'sql' || routed.route === 'hybrid'
          ? runSqlQuery(collectDocs(), query, args?.top_k !== undefined ? { limit: topK } : {})
          : null;
        // SQL listing plans already returned these documents. Do not insert the
        // same rows again through the semantic/local supplement; count/group
        // plans have no doc_id, so this naturally only affects listings.
        const sqlDocIds = new Set((sqlResult?.rows ?? [])
          .map((row) => String(row?.doc_id ?? '')).filter((id) => id !== ''));
        // COUNT/GROUP plans have no doc_id. When the user also asks
        // "相关文档有哪些", the supplement would otherwise depend on BM25
        // matching the metric words and could return only one of the counted
        // documents. List the same hard scope by recency and exclude those rows
        // from the supplement.
        let scopeListing = /** @type {any[]} */ ([]);
        const aggregatePlan = sqlResult?.plan?.kind === 'count' || sqlResult?.plan?.kind === 'group';
        if (routed.route === 'hybrid' && sqlResult?.ok === true && aggregatePlan && !hasTopicalSubject(query)) {
          scopeListing = [...collectDocs()]
            .filter((doc) => !sqlDocIds.has(String(doc.doc_id ?? '')))
            .sort((left, right) => String(right.updated_at ?? '').localeCompare(String(left.updated_at ?? '')))
            .slice(0, topK);
        }
        let aggregateTotal = 0;
        if (aggregatePlan) {
          const rows = sqlResult?.rows ?? [];
          aggregateTotal = sqlResult?.plan?.kind === 'count'
            ? Number(rows[0]?.distinct_docs ?? rows[0]?.n ?? 0)
            : rows.reduce((sum, row) => sum + (Number(row?.n) || 0), 0);
        }
        const excludedDocIds = new Set(sqlDocIds);
        for (const doc of scopeListing) excludedDocIds.add(String(doc.doc_id ?? ''));
        // Vector path: RAG when mounted, local BM25 otherwise. It doubles as the
        // fallback when SQL translation fails, and can itself be backed by SQL
        // Usage weights belong to the caller's conversation. A cross-conversation
        // hit must not be scored with the caller's history, even when both rows
        // happen to share a doc_id.
        const callerSource = sources.find((source) => source.store === callerStore) ?? null;
        const callerOwner = callerSource === null
          ? null
          : { key: callerSource.key ?? '', scope: callerSource.scope ?? 'session' };
        /** @param {any} hit */
        const ownedHit = (hit) => callerOwner === null || (
          (hit.origin_key ?? '') === callerOwner.key
          && (hit.origin_scope ?? 'session') === callerOwner.scope
        );
        const localRun = async (searchSources = sources) => {
          relatedSources = searchSources;
          const weights = typeof callerStore.knowledgeWeights === 'function'
            ? callerStore.knowledgeWeights()
            : {};
          const feedback = typeof callerStore.knowledgeFeedback === 'function'
            ? callerStore.knowledgeFeedback()
            : {};
          const merged = [];
          /** @type {Array<{hit: any, source: any, owned: boolean, weight: number, feedback: number, raw: number, sourceKey: string}>} */
          const pending = [];
          const trimPending = () => {
            const kept = boundCrossSourceEntries(
              [...pending],
              RETRIEVAL_DEFAULTS.crossSourceCandidateBudget,
              (entry) => entry.raw * (1 + USAGE_BOOST * entry.weight) * entry.feedback,
            );
            pending.length = 0;
            pending.push(...kept);
          };
          const sourceConcurrency = Math.max(1, WORKER_POLICY.heavyWorkers);
          for (let batchStart = 0; batchStart < searchSources.length; batchStart += sourceConcurrency) {
            const batch = searchSources.slice(batchStart, batchStart + sourceConcurrency);
            const batchFound = await Promise.all(batch.map(async (source, offset) => ({
              source,
              sourceIndex: batchStart + offset,
              found: /** @type {any[]} */ (await queryVariantHitsAsync(source.store, query, {
                category: categoryFilter || null,
                tag: tagFilter,
                source: sourceFilter,
                mode,
                topK: Math.max(topK, 10),
                detail: 'full',
                tagText: true,
                expansion,
              })),
            })));
            for (const { source, sourceIndex, found: rawFound } of batchFound) {
              const found = rawFound.filter((hit) => !excludedDocIds.has(String(hit.doc_id ?? '')));
              for (const hit of found) {
                const owned = callerOwner !== null
                  && (source.key ?? '') === callerOwner.key
                  && (source.scope ?? 'session') === callerOwner.scope;
                const weight = owned && Number.isFinite(weights[hit.doc_id]) ? weights[hit.doc_id] : 0;
                const feedbackPriorValue = owned ? feedbackPrior(feedback[hit.doc_id]) : 1;
                pending.push({
                  hit,
                  source,
                  owned,
                  weight,
                  feedback: feedbackPriorValue,
                  raw: Number(hit.score) || 0,
                  sourceKey: String(sourceIndex),
                });
              }
            }
          }
          trimPending();
          // LLM query rewrites are a test-time-compute layer: only when the
          // original query leaves the window thin, ask the chat model for a few
          // alternative phrasings, then keep the rewrites that actually retrieve
          // something. The selection signal is BM25 evidence (top-3 mass), not
          // the model's own confidence — a rewrite that matches nothing is
          // dropped instead of trusted.
          /** @param {any} hit @returns {number} */
          const rawOf = (hit) => (Number.isFinite(hit.bm25_score) ? hit.bm25_score : Number(hit.score) || 0);
          const distinctDocs = new Set(pending.map((entry) => `${entry.sourceKey}:${entry.hit.doc_id}`)).size;
          let rewriteNote = '';
          if (config.llmRewrite === true && distinctDocs < topK) {
            const hasChatModel = String(effectivePluginConfig(config).externalModel ?? '').trim() !== '';
            if (!hasChatModel) {
              rewriteNote = '\n查询改写已开启，但没有配置 Chat 模型，按原查询检索。';
            } else {
              const rewrites = await llmQueryRewrites(config, query);
              if (rewrites.length === 0) {
                rewriteNote = '\n查询改写：模型未返回可用改写，按原查询检索。';
              } else {
                /** @type {Map<string, number[]>} */
                const baseLists = new Map();
                for (const entry of pending) {
                  const list = baseLists.get(entry.sourceKey) ?? [];
                  list.push(entry.raw);
                  baseLists.set(entry.sourceKey, list);
                }
                /** @type {Map<string, number>} */
                const baseMass = new Map();
                for (const [key, list] of baseLists) {
                  const sorted = [...list].sort((left, right) => right - left);
                  baseMass.set(key, sorted.slice(0, 3).reduce((sum, value) => sum + value, 0));
                }
                const variants = [];
                for (const rewrite of rewrites) {
                  const perSource = [];
                  let variantMass = 0;
                  let originalMass = 0;
                  for (let sourceIndex = 0; sourceIndex < searchSources.length; sourceIndex += 1) {
                    const source = searchSources[sourceIndex];
                    const hits = /** @type {any[]} */ (source.store.search(rewrite, {
                      category: categoryFilter || null,
                      mode,
                      topK: Math.max(topK, 10),
                      detail: 'full',
                      tagText: true,
                    }))
                      .filter((hit) => matchesKnowledgeScope(hit, { tag: tagFilter, source: sourceFilter }))
                      .filter((hit) => !excludedDocIds.has(String(hit.doc_id ?? '')));
                    perSource.push({ source, sourceIndex, hits });
                    if (hits.length === 0) continue;
                    variantMass += hits.map(rawOf).sort((left, right) => right - left).slice(0, 3)
                      .reduce((sum, value) => sum + value, 0);
                    originalMass += baseMass.get(String(sourceIndex)) ?? 0;
                  }
                  if (variantMass <= 0) continue;
                  variants.push({
                    rewrite,
                    perSource,
                    quality: Math.min(1, variantMass / Math.max(originalMass, 1e-9)),
                  });
                }
                variants.sort((left, right) => right.quality - left.quality);
                const adopted = variants.slice(0, 2);
                const seen = new Set(pending.map((entry) => `${entry.sourceKey}:${entry.hit.doc_id}`));
                let added = 0;
                for (const variant of adopted) {
                  for (const { source, sourceIndex, hits } of variant.perSource) {
                    for (const hit of hits) {
                      const key = `${sourceIndex}:${hit.doc_id}`;
                      if (seen.has(key)) continue;
                      seen.add(key);
                      const owned = callerOwner !== null
                        && (source.key ?? '') === callerOwner.key
                        && (source.scope ?? 'session') === callerOwner.scope;
                      const weight = owned && Number.isFinite(weights[hit.doc_id]) ? weights[hit.doc_id] : 0;
                      const feedbackPriorValue = owned ? feedbackPrior(feedback[hit.doc_id]) : 1;
                      pending.push({
                        hit,
                        source,
                        owned,
                        weight,
                        feedback: feedbackPriorValue,
                        raw: rawOf(hit) * 0.5 * variant.quality,
                        sourceKey: String(sourceIndex),
                      });
                      added += 1;
                    }
                  }
                }
                rewriteNote = added > 0
                  ? `\n查询改写：模型生成 ${rewrites.length} 条，按检索结果采纳 ${adopted.length} 条（新增 ${added} 条候选）。`
                  : `\n查询改写：模型生成 ${rewrites.length} 条，均未命中，按原查询结果返回。`;
              }
            }
          }
          trimPending();
          // BM25 is not comparable across corpora, so merge by rank inside each
          // store instead of dividing by one global maximum. Apply the usage
          // prior *inside* each store before normalization: multiplying the
          // already-normalized cross-store score by up to +25% can move a weak
          // document several places and creates a returned→boosted→returned
          // feedback loop. This is the same "prior before rank fusion" rule the
          // RAG path uses in rankChannelWithPriors().
          const scores = normalizedAcrossStores(pending.map((entry) => ({
            raw: entry.raw * (1 + USAGE_BOOST * entry.weight) * entry.feedback,
            sourceKey: entry.sourceKey,
          })));
          for (let index = 0; index < pending.length; index += 1) {
            const { hit, source, weight } = pending[index];
            merged.push({
              ...hit,
              usage_weight: weight,
              score: scores[index],
              origin_label: source.label,
              origin_key: source.key,
              origin_scope: source.scope,
            });
          }
          /**
           * @param {string} lead
           * @returns {Promise<any>}
           */
          const episodeFallbackText = async (lead) => {
            if (categoryFilter !== '' || tagFilter !== '' || sourceFilter !== '') return null;
            // Episode search has the same bigram noise as knowledge search.
            // Only grounded episodes may rescue an empty knowledge result;
            // weak tails are worse than an honest "not found".
            const collected = await collectEpisodeHitsAsync(searchSources, query, topK, expansion, { config });
            const episodeHits = collected.hits
              .filter((hit) => hit.low_confidence !== true);
            if (episodeHits.length === 0) return null;
            return {
              empty: false,
              text: `${lead}知识库没有命中「${query}」，但上下文/过程记录里有 ${episodeHits.length} 条原文：\n`
                + `${formatEpisodeHits(episodeHits, detail)}\n`
                + (collected.note.trim() === '' ? '' : `${collected.note.trim()}\n`)
                + '这些是旧对话/过程记录，不是知识结论；需要完整轮次时用上面命中的 context_id 执行 aim_context restore。',
            };
          };
          if (merged.length === 0) {
            // Knowledge is curated and lossy. Before saying "nothing found",
            // check the raw episodic layer: a detail may exist in an archived
            // turn even when it was never promoted into a knowledge card.
            // A category filter is a knowledge-layer concept; raw episodes have
            // no knowledge category, so do not silently return unrelated turns.
            const episode = await episodeFallbackText('');
            if (episode) return episode;
            const staged = typeof callerStore.stagingRecords === 'function'
              ? callerStore.stagingRecords().length
              : 0;
            return {
              empty: true,
              text: `没有命中「${query}」的知识文档或上下文原文（mode=${mode}，范围=${scope}）。`
                + (staged > 0
                  ? `\nstaging 还有 ${staged} 条未沉淀记录；先用 aim_memory action=promote 提炼后才能进入知识检索。`
                  : '')
                + rewriteNote,
            };
          }
          // Optional final-stage rerank. Explicit opt-in only: the zero-model
          // path exists so memory can be searched offline, and sending text to
          // an endpoint is exactly what that mode promises not to do.
          let ordered = merged;
          let rerankNote = '';
          let reranked = false;
          if (config.localRerank === true) {
            const rerankModel = String(effectivePluginConfig(config).externalRerankModel ?? '').trim();
            if (rerankModel === '') {
              rerankNote = '\n本地重排已开启，但没有配置 Rerank 模型，按 BM25 顺序返回。';
            } else {
              const endpoint = externalOpEndpointFrom(effectivePluginConfig(config), 30000);
              const outcome = await rerankLocalCandidates(
                endpoint,
                query,
                merged,
                localRerankFallbacks(effectivePluginConfig(config)),
              );
              ordered = outcome.rows;
              reranked = outcome.applied;
              rerankNote = outcome.note === '' ? '' : `\n${outcome.note}`;
            }
          }
          const contentTerms = queryContentTerms(query);
          const coverageOf = (/** @type {any} */ hit) => {
            const effectiveQuery = typeof hit?.expanded_query === 'string' && hit.expanded_query.trim() !== ''
              ? hit.expanded_query : query;
            return contentCoverageOf(effectiveQuery, hit);
          };
          // Keep weak candidates visible: a reranker or a rewrite may have
          // promoted a genuinely useful document with little literal overlap.
          // Mark each weak hit instead of dropping it, and do not let those
          // hits teach the usage-weight loop.
          const strongHits = contentTerms.length === 0
            ? ordered
            : ordered.filter((hit) => isStrongContentCoverage(coverageOf(hit)));
          const allowNoiseTrim = !reranked && rewriteNote === ''
            && String(expansion ?? '').trim() === ''
            && categoryFilter === '' && tagFilter === '' && sourceFilter === '';
          const lowConfidence = contentTerms.length > 0 && strongHits.length === 0;
          if (lowConfidence && allowNoiseTrim) {
            const episode = await episodeFallbackText('知识库只有词面重合很低的候选（已隐藏）；');
            if (episode) return episode;
            const topMatch = coverageOf(ordered[0]);
            return {
              empty: true,
              text: `词面相关性偏低：top-1 只覆盖 ${topMatch.matched.length}/${topMatch.total} 个查询内容词。`
                + '没有返回低相关候选，避免把无关记忆当成答案。'
                + '这可能只是换了一种说法，也可能记忆里没有相关条目；请核对来源，或换用更具体的关键词、名称，必要时改用语义检索。',
            };
          }
          // Fold the same fact across conversations after scoring. Each store's
          // own dedupe gate cannot see the others, so without this one sentence
          // repeated in N conversations spends N top_k slots.
          // Trim the near-zero tail in the plain path. Keep a one-term hit
          // (for example "部署" in a deployment-script document) because it can
          // still be the useful low-overlap match the user asked for; only
          // hits below this floor are treated as character noise.
          const deliveryOrder = allowNoiseTrim && strongHits.length > 0
            ? ordered.filter((hit) => contentTerms.length === 0 || !isNoiseContentCoverage(coverageOf(hit)))
            : ordered;
          const { hits: rawHits, folded } = foldDuplicateHits(deliveryOrder, topK);
          const hits = rawHits.map((hit) => ({
            ...hit,
            low_confidence: contentTerms.length > 0 && !isStrongContentCoverage(coverageOf(hit)),
          }));
          const conflict = annotateConflictFlags(hits, query);
          const disclosed = /** @type {any[]} */ (applyDisclosure(hits, query, detail));
          // Lexical overlap is not semantic truth, but when even the best hit
          // covers very little of the query's content words the model should
          // not present a same-topic neighbour as a real memory answer.
          const topMatch = coverageOf(hits[0]);
          const confidenceNote = lowConfidence
            ? `\n⚠ 词面相关性偏低：top-1 只覆盖 ${topMatch.matched.length}/${topMatch.total} 个查询内容词。`
              + '这可能只是换了一种说法，也可能记忆里没有相关条目；不要仅凭排序把候选当成确定事实，请核对来源或换用更具体的关键词。'
            : '';
          // A returned hit counts as "used" for the caller's conversation, which
          // lifts it on later searches here (and only here).
          if (!lowConfidence && typeof callerStore.recordKnowledgeUsage === 'function') {
            await callerStore.recordKnowledgeUsage(
              disclosed.filter((hit) => hit.low_confidence !== true && ownedHit(hit)).map((hit) => hit.doc_id),
            );
          }
          return {
            empty: false,
            citation_hits: disclosed,
            text: `检索范围：${searchSources.map((source) => source.label).join(' + ')}`
              + (reranked
                ? '（排序经 Rerank 重排）'
                : '（排序含本对话最近使用权重）')
              + `\n${confidenceNote}${confidenceNote === '' ? '' : '\n'}${taggedText(formatHits(query, disclosed, mode, folded, detail))}${rerankNote}${rewriteNote}${conflict.note}`,
          };
        };

        let fallbackNote = '';
        if (routed.route === 'sql' && sqlResult) {
          if (sqlResult.ok === true) {
            if ((sqlResult.rows ?? []).length === 0) {
              fallbackNote = 'SQL 通道在该过滤条件下返回 0 行，已回退检索（先核对上面的查询参数，不要把 0 行当成“没有知识”）。\n';
            }
          } else {
            fallbackNote = `SQL 通道未执行（${sqlResult.error ?? '无法翻译'}），已回退向量检索。\n`;
          }
        }
        /** @type {any} */
        let picked;
        const effectiveForSearch = effectivePluginConfig(config);
        const prefersLocal = shouldPreferLocalQuery(query);
        /** @param {boolean} [respectLocalFirst] */
        const ragOptionsFor = (respectLocalFirst = true) => ({
          topK,
          category: categoryFilter || null,
          tag: tagFilter,
          source: sourceFilter,
          excludeDocIds: excludedDocIds,
          store: callerStore,
          owner: callerOwner,
          detail,
          sessionId: context.sessionId ?? '',
          expansion,
          respectLocalFirst,
        });
        // A session store's root is nested under <memory>/sessions/<id>; the
        // journal is a memory-wide diagnostic. `context.root` is the resolved
        // memory root; `config.root` may be empty when the plugin uses the
        // workspace default.
        const routeJournalRoot = context.root || config.root || callerStore?.root;
        let sqlOnly = false;
        if (routed.route === 'sql' && sqlResult?.ok === true && (sqlResult.rows ?? []).length > 0) {
          const docsById = new Map();
          for (const doc of collectDocs()) {
            const id = String(doc?.doc_id ?? '');
            if (id !== '' && !docsById.has(id)) docsById.set(id, doc);
          }
          const sqlHits = (sqlResult.rows ?? [])
            .filter((/** @type {any} */ row) => String(row?.doc_id ?? '') !== '')
            .map((/** @type {any} */ row) => {
              const doc = docsById.get(String(row.doc_id));
              return {
                ...row,
                origin_key: doc?.origin_key ?? '',
                origin_scope: doc?.origin_scope ?? 'session',
              };
            });
          if (typeof callerStore.recordKnowledgeUsage === 'function') {
            await callerStore.recordKnowledgeUsage(sqlHits.filter(ownedHit).map((hit) => hit.doc_id));
          }
          picked = { empty: false, text: formatSqlResult(query, sqlResult), citation_hits: sqlHits };
          sqlOnly = true;
        }
        if (!sqlOnly && effectiveForSearch.ragMount === true && !explicitMode) {
          const ragOptions = ragOptionsFor();
          const rag = await searchWithRag(effectiveForSearch, sources, query, ragOptions);
          if (rag.ok === true && rag.empty !== true) {
            picked = { empty: false, text: rag.text, citation_hits: Array.isArray(rag.bench_hits) ? rag.bench_hits : [] };
          } else {
            if (rag.ok === true) {
              fallbackNote += 'RAG 索引没有命中，回退到本地知识/上下文检索。\n';
            } else if (rag.note) {
              fallbackNote += `${rag.note}\n`;
            }
            picked = await localRun();
            // A local-first route that returns nothing is the most reliable
            // misroute signal we can observe without asking the user: retry the
            // semantic path with the route guard off. If it recovers, the query
            // still gets an answer and the journal gets a replay case.
            if (prefersLocal && picked.empty) {
              const retry = await searchWithRag(effectiveForSearch, sources, query, {
                ...ragOptions,
                respectLocalFirst: false,
              });
              if (retry.ok === true && retry.empty !== true) {
                picked = {
                  empty: false,
                  text: `本地优先检索没有命中，已自动回退 RAG。\n${retry.text}`,
                  citation_hits: Array.isArray(retry.bench_hits) ? retry.bench_hits : [],
                };
                recordRouteMisroute(routeJournalRoot, {
                  query,
                  route: 'local',
                  outcome: 'local-empty-rag-recovered',
                  session: context.sessionId ?? '',
                  localEmpty: true,
                  ragOk: true,
                });
              } else {
                recordRouteMisroute(routeJournalRoot, {
                  query,
                  route: 'local',
                  outcome: 'local-empty',
                  session: context.sessionId ?? '',
                  localEmpty: true,
                  ragOk: retry.ok === true,
                  note: retry.note ?? '',
                });
              }
            } else if (rag.ok === true && rag.empty === true && picked.empty === false) {
              recordRouteMisroute(routeJournalRoot, {
                query,
                route: 'rag',
                outcome: 'rag-empty-local-fallback',
                session: context.sessionId ?? '',
                localEmpty: false,
                ragOk: false,
                note: rag.note ?? '',
              });
            }
          }
        } else if (!sqlOnly) {
          picked = await localRun();
        }
        if (!picked) picked = await localRun();
        // Make the local path's limits explicit instead of letting users infer
        // that a hash-vector reranker is a semantic model.
        if (sqlOnly && effectiveForSearch.ragMount === true && explicitMode) {
          fallbackNote += `已显式指定本地 mode=${mode}，本次跳过 RAG。\n`;
        } else if (effectiveForSearch.ragMount !== true) {
          fallbackNote += '当前未启用 RAG（语义检索）；本地 mode=bm25/vector/hybrid 是词面匹配 + 128 维哈希重排，不等同于语义模型。\n';
        } else if (explicitMode) {
          fallbackNote += `已显式指定本地 mode=${mode}，本次跳过 RAG。\n`;
        }

        // Vector zero hits: SQL may still answer the metric/exact part.
        if (picked.empty && routed.route === 'vector') {
          const sqlFallback = runSqlQuery(collectDocs(), query, { limit: topK });
          if (sqlFallback.ok === true && (sqlFallback.rows ?? []).length > 0) {
            picked = {
              empty: false,
              text: `检索路由：向量没有命中，SQL 兜底。\n${scopeNote}${formatSqlResult(query, sqlFallback)}`,
            };
          }
        }

        let composed;
        if (routed.route === 'hybrid') {
          const parts = [];
          if (scopeNote !== '') parts.push(scopeNote.trim());
          if (sqlResult?.ok === true) parts.push(formatSqlResult(query, sqlResult));
          else if (sqlResult) parts.push(`SQL 部分未执行：${sqlResult.error ?? '无法翻译'}`);
          if (scopeListing.length > 0) {
            const previewChars = detail === 'full' ? 1000 : 240;
            const lines = scopeListing.map((doc, index) => {
              const text = String(doc.text ?? '').replace(/\s+/g, ' ').trim();
              const preview = text.length > previewChars ? `${text.slice(0, previewChars)}…` : text;
              const origin = typeof doc.origin === 'string' && doc.origin !== '' ? `（${doc.origin}）` : '';
              return `${index + 1}. [${doc.category || '未分类'}] ${doc.doc_id}${origin}｜${preview}`;
            });
            const coverage = aggregateTotal > 0
              ? `\n（SQL 统计 ${aggregateTotal} 条；范围文档列出 ${scopeListing.length} 篇${
                scopeListing.length < aggregateTotal ? '，其余未展开' : '，已覆盖全部'}。）`
              : '';
            parts.push(`— 范围文档（按更新时间，最多 ${topK} 条；SQL 聚合未返回 doc_id）—\n${lines.join('\n')}${coverage}`);
          }
          if (sqlDocIds.size > 0) {
            parts.push(`（SQL 已列出的 ${sqlDocIds.size} 篇文档不再在补充检索中重复。）`);
          }
          // Do not drop the RAG failure/staleness note here. The hybrid path
          // used to render only `picked.text`, so a local fallback after a
          // stale index looked like a semantic supplement.
          parts.push(`— 补充检索 —\n${fallbackNote}${picked.text}`);
          parts.push('（统计/精确事实以 SQL 部分为准；补充检索只提供上下文，若两者冲突请先核对 SQL 参数与范围。）');
          composed = parts.join('\n\n');
        } else {
          composed = scopeNote + fallbackNote + picked.text;
        }
        if (args?.related === true && !isFeatureDisabled(config, 'aim_related')) {
          const shownIds = (picked.citation_hits ?? [])
            .map((/** @type {any} */ hit) => String(hit?.doc_id ?? ''))
            .filter((/** @type {string} */ id) => id !== '');
          const related = await relatedSection(shownIds.slice(0, 3), shownIds);
          if (related !== '') composed += `\n\n${related}`;
        }
        const pendingLine = pendingReviewLine(pendingReviewCount(sources));
        if (pendingLine !== '') composed += `\n\n${pendingLine}`;
        // Register this result's numbering before the model can cite it. Only
        // the caller's own documents enter usage; a cross-conversation hit is
        // shown but must not rewrite this conversation's history.
        if (Array.isArray(picked.citation_hits) && context.sessionId) {
          const ownedHits = picked.citation_hits.filter(ownedHit);
          registerCitationHits(runtime, context.sessionId, ownedHits);
          recordCitationExposure(callerStore?.root, ownedHits.map((/** @type {any} */ hit) => hit.doc_id), {
            session: context.sessionId,
            source: 'search',
          });
        }
        // Single exit: every branch here hands back store text (hits, SQL rows,
        // fallback notes), so the boundary is applied once instead of per branch.
        return renderMemoryText('aim_search', composed);
      },
  };
}
