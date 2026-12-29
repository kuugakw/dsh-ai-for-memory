/**
 * Model-facing memory output formatting and chat/source helpers. Pure
 * presentation over retrieval/store results, plus the external endpoint helpers
 * shared by actions that need a bounded external call.
 */

import { createHash } from 'node:crypto';
import { CATEGORIES } from './memory-constants.js';
import { clip } from './text.js';
import { findDuplicate, stripInjectedText, withTokens } from './knowledge.js';
import { tagMemory, taggedText, wrapMemoryData } from './egress.js';
import { externalConfigFrom } from './external.js';
import { effectivePluginConfig } from './model-routing.js';
import { weightLabel } from './usage.js';
import { citationRef } from './citations.js';
import { conversationLabel } from './memory-context.js';

// ---- formatting ----------------------------------------------------------

/** Format one store's layer counts as the human summary lines. @param {any} status */
export function formatLayers(status) {
  const lines = [];
  lines.push(`过程记录层：${status.staging.files} 个文件 / ${status.staging.entries} 条记录`);
  const archive = Object.entries(status.archive);
  lines.push(archive.length > 0
    ? `归档层：${archive.map(([category, count]) => `${category}=${count}`).join('，')}`
    : '归档层：空');
  lines.push(status.snapshots.count > 0
    ? `快照层：${status.snapshots.count} 个（最新 ${status.snapshots.latest}）`
    : '快照层：空');
  const knowledgeCategories = Object.entries(status.knowledge.categories);
  lines.push(knowledgeCategories.length > 0
    ? `知识库：${status.knowledge.documents} 篇（${knowledgeCategories.map(([category, count]) => `${category}=${count}`).join('，')}）`
    : '知识库：空');
  const knowledgeSources = Object.entries(status.knowledge.sources ?? {});
  if (knowledgeSources.length > 0) {
    lines.push(`知识来源：${knowledgeSources.map(([from, count]) => `${from}=${count}`).join('，')}`);
  }
  if (status.knowledge.relations && Number(status.knowledge.relations.relations) > 0) {
    lines.push(`知识关联：${status.knowledge.relations.concepts} 个概念，${status.knowledge.relations.relations} 条关系`
      + `（${status.knowledge.relations.unverified} 条待确认）`);
  }
  lines.push(`待提炼：约 ${status.knowledge.pending ?? 0} 条（promote 预览/写入，learn 直接写知识）`);
  if ((status.knowledge.pendingUpdates ?? 0) > 0) {
    lines.push(`待确认知识：${status.knowledge.pendingUpdates} 条`
      + '（自动提炼候选或旧版本更新提议，尚未写入；面板知识库页可接受、改正后接受或忽略）');
  }
  const conflicts = status.knowledge.conflicts ?? { open: 0, items: [] };
  if (conflicts.open > 0) {
    const latest = Array.isArray(conflicts.items) ? conflicts.items[0] : null;
    lines.push(`知识冲突：${conflicts.open} 条未确认（记在 knowledge/conflicts.jsonl，只做审计，`
      + '不会自动写入；面板知识库页可查看，确认后才覆盖）'
      + (latest ? `\n  最近：${clip(latest.text, 80)}` : ''));
  }
  // One layer, two kinds: routine turn activity (observed) and reviewed risk
  // decisions (aim_decide). Reporting them together was what made the layer
  // look like an audit dump; report the split explicitly.
  const observedDecisions = status.decisions.byOutcome.observed ?? 0;
  const reviewedDecisions = Math.max(0, status.decisions.total - observedDecisions);
  const reviewedOutcomes = Object.entries(status.decisions.byOutcome)
    .filter(([outcome]) => outcome !== 'observed')
    .map(([outcome, count]) => `${outcome}=${count}`).join('，');
  lines.push(`决策记录：${status.decisions.total} 条（常规 ${observedDecisions}，风险审查 ${reviewedDecisions}`
    + (reviewedOutcomes !== '' ? `｜${reviewedOutcomes}` : '') + '）');
  if (status.recent.length > 0) {
    lines.push('最近过程记录：');
    for (const row of status.recent) {
      lines.push(`  - [${row.kind}] ${row.content}（${row.timestamp}）`);
    }
  }
  return lines;
}

/**
 * Status for the current scope plus a compact view of the other conversations.
 *
 * @param {any} status - one store's `status()`.
 * @param {{label: string, root: string, otherRows?: Array<any>, [key: string]: any}} context
 */
export function formatStatus(status, context) {
  const lines = [`记忆根目录：${context.root}`, `当前范围：${context.label}`];
  lines.push(...formatLayers(status));
  const others = Array.isArray(context.otherRows) ? context.otherRows : [];
  if (others.length > 0) {
    lines.push(`其他对话：${others.length} 个（可用 aim_memory/get scope=shared、aim_search scope=all 或 aim_context sessions 访问）`);
    for (const row of others.slice(0, 10)) {
      const counts = row.counts ?? {};
      lines.push(`  - ${conversationLabel(row)}：过程记录 ${counts.staging ?? 0}，归档 ${counts.archive ?? 0}，知识库 ${counts.knowledge ?? 0}，上下文 ${counts.contexts ?? 0}，最近 ${row.updatedAt || '未知'}`);
    }
  }
  if (context.closedCount > 0) {
    lines.push(`另有 ${context.closedCount} 个对话未对外开放（本对话读不到）`);
  }
  if (context.sharedCounts) {
    const shared = context.sharedCounts;
    lines.push(`共享层：过程记录 ${shared.staging}，归档 ${shared.archive}，快照 ${shared.snapshots}，知识库 ${shared.knowledge}，决策 ${shared.decisions}，上下文 ${shared.contexts}`);
  }
  return lines.join('\n');
}

/** @param {any[]} rows */
export function formatSnapshotList(rows) {
  if (rows.length === 0) return '暂无快照。';
  const lines = [`共 ${rows.length} 个快照（从旧到新）：`];
  for (const row of rows) {
    lines.push(`  - ${row.snapshot_id}（state≈${row.state_size} 字符，${row.timestamp}）`);
  }
  // Tagged like formatHits: compose with taggedText(), render at the action exit.
  return tagMemory('aim_memory/list', lines.join('\n'));
}

/**
 * Fold the same fact found in several stores after cross-conversation search.
 *
 * Each conversation has its own dedupe gate, so the same sentence can legally
 * exist in N stores. Merging hits without folding would spend N of the top_k
 * slots on one fact; here the highest-scoring copy wins and the other origins
 * are kept only as "see also" notes.
 * @param {any[]} rows
 * @param {number} topK
 * @returns {{hits: any[], folded: number}}
 */
export function foldDuplicateHits(rows, topK) {
  // Tokenize once per row. The old code passed kept rows without `tokens`, so
  // findDuplicate re-tokenized every kept text for every new candidate — O(n²)
  // tokenization on a cross-conversation RRF page.
  const ordered = withTokens([...rows].sort((left, right) => right.score - left.score));
  const kept = [];
  const keptById = new Map();
  let folded = 0;
  for (const row of ordered) {
    const duplicate = findDuplicate(taggedText(row.text), kept, { tokens: row.tokens });
    if (!duplicate) {
      const hit = { ...row, see_also: [] };
      kept.push(hit);
      keptById.set(hit.doc_id, hit);
      continue;
    }
    const target = keptById.get(duplicate.doc_id);
    // Folding is for the same fact repeated across conversations. Two distinct
    // docs in the same store are not a cross-source duplicate: the RAG index may
    // have deduplicated the older one, and the local channel must still surface
    // it after RRF instead of hiding it behind its newer twin.
    if (target && target.origin_key === row.origin_key) {
      const hit = { ...row, see_also: [] };
      kept.push(hit);
      keptById.set(hit.doc_id, hit);
      continue;
    }
    folded += 1;
    if (!target) continue;
    const note = {
      label: row.origin_label ?? '',
      key: row.origin_key ?? '',
      doc_id: row.doc_id,
      score: row.score,
    };
    if (!/** @type {any[]} */ (target.see_also).some((item) => item.key === note.key
      && item.doc_id === note.doc_id && item.label === note.label)) {
      target.see_also.push(note);
    }
  }
  return {
    hits: kept.slice(0, topK).map(({ tokens: _droppedTokens, ...hit }) => hit),
    folded,
  };
}

/**
 * @param {string} query
 * @param {any[]} hits
 * @param {string} mode
 * @param {number} [folded]
 * @param {string} [detail]
 */
export function formatHits(query, hits, mode, folded = 0, detail = 'summary') {
  if (hits.length === 0) return `没有命中「${query}」的知识文档（mode=${mode}）。`;  const claimCount = hits.filter((hit) => hit.unverified === true).length;
  const weakMatchCount = hits.filter((hit) => hit.low_confidence === true).length;
  const lines = [`命中 ${hits.length} 条（mode=${mode}`
    + (folded > 0 ? `，已折叠跨来源重复 ${folded} 条` : '')
    + (detail === 'full' ? '，全文' : '，摘要；需要全文用 detail=full') + '）：'];
  if (claimCount > 0) {
    lines.push(`⚠ 其中 ${claimCount} 条是模型自述（未经用户确认），已降权；不要把它们当作项目事实。`);
  }
  if (weakMatchCount > 0) {
    lines.push(`⚠ 其中 ${weakMatchCount} 条与查询的词面重合较低，可能只是同话题命中，不要当作确定答案。`);
  }
  const watchStaleCount = hits.filter((hit) => hit.watch_stale === true).length;
  if (watchStaleCount > 0) {
    lines.push(`⚠ 其中 ${watchStaleCount} 条关联的本地文件已变化或缺失；在重新确认前，不要把它们当作当前事实。`);
  }
  hits.forEach((hit, index) => {
    const metric = mode === 'rag'
      ? `（RAG 相似度=${hit.score.toFixed(4)}）`
      : mode === 'dense'
        ? `（Dense 语义分=${hit.score.toFixed(4)}，含质量/使用先验）`
        : mode === 'rrf'
          ? ''
          : `（bm25=${hit.bm25_score.toFixed(4)}，vector=${hit.vector_score.toFixed(4)}）`;
    const fusion = mode === 'rrf'
      ? `｜RRF=${Number.isFinite(hit.rrf_score) ? hit.rrf_score.toFixed(4) : '?'}`
        + `｜RAG#${hit.rrf_ranks?.rag ?? '—'}｜BM25#${hit.rrf_ranks?.local ?? '—'}`
      : '';
    const usage = Number.isFinite(hit.usage_weight) ? `｜${weightLabel(hit.usage_weight)}` : '';
    const confidence = Number.isFinite(hit.confidence) ? `｜置信度：${hit.confidence.toFixed(2)}` : '';
    const updatedCount = Array.isArray(hit.changes) ? hit.changes.length : (hit.changes_count ?? 0);
    const updated = updatedCount > 0 ? `｜已更新×${updatedCount}` : '';
    const seeAlso = Array.isArray(hit.see_also) && hit.see_also.length > 0
      ? `｜另见：${[...new Set(/** @type {any[]} */ (hit.see_also).map((item) => item.label || '同内容'))].join('、')}`
      : '';
    const ref = citationRef(hit.doc_id);
    lines.push(`[${index + 1}] [${hit.category}] ${hit.doc_id}${ref ? `（引用 [${ref}]）` : ''}  score=${hit.score.toFixed(4)}`
      + metric
      + fusion
      + usage
      + confidence
      + updated
      + (hit.unverified === true ? '｜⚠ 模型自述（未确认）' : '')
      + (hit.polarity_conflict === true ? '｜⚠ 极性冲突' : '')
      + (hit.claim_conflict === true ? '｜⚠ 语义冲突' : '')
      + (hit.low_confidence === true ? '｜⚠ 词面弱相关' : '')
      + (hit.watch_stale === true ? '｜⚠ 关联文件已变化（待复核）' : '')
      + (hit.source && hit.source !== 'unknown' ? `｜知识来源：${hit.source}` : '')
      + (hit.origin_label ? `｜对话：${hit.origin_label}` : '')
      + seeAlso);
    lines.push(`   ${taggedText(hit.text)}`);
    if (hit.watch_stale === true) {
      const affected = [
        ...(Array.isArray(hit.watch_changed) ? hit.watch_changed : []),
        ...(Array.isArray(hit.watch_missing) ? hit.watch_missing : []),
      ].map((/** @type {any} */ item) => clip(String(item), 200));
      if (affected.length > 0) {
        lines.push(`   关联文件变化/缺失：${affected.slice(0, 4).join('、')}${affected.length > 4 ? ' …' : ''}`);
      }
    }
    if (detail !== 'full' && hit.text_truncated === true) {
      lines.push(`   （全文 ${hit.text_chars ?? '?'} 字，已折叠为摘要）`);
    }
  });
  lines.push('引用某条时写 [c_xxxxxx]（上面标出的短稳定句柄）或 [doc_id]；两者跨检索稳定。[n] 只是本次结果序号，下一次检索会从 1 重置，不能用作跨结果引用。');
  // Tagged, not wrapped: aim_search composes several channels and applies the
  // boundary once at its exit. Interpolating this without taggedText() yields
  // "[object Object]" and fails the action's content tests, so a new caller
  // cannot silently drop it.
  return tagMemory('aim_search/hits', lines.join('\n'));
}

/**
 * Collect the raw text the external knowledge extractor reads.
 *
 * The extractor clips to ~12k chars. A single concatenated list let staging
 * consume that whole budget, so contexts/decisions were silently unreachable.
 * Keep four source groups and round-robin one bounded chunk from each.
 *
 * @param {any} store
 * @param {number} [maxChars]
 */
export function gatherPromoteSource(store, maxChars = 12000) {
  /** @type {string[][]} */
  const groups = [[], [], [], []];
  const seen = new Set();
  for (const record of store.stagingRecords().slice(-40)) {
    // Same gate as the deterministic promote: a model's unverified record is
    // not raw material for facts, even when an external model does the reading.
    if (record.verify !== 'pass') continue;
    const dedup = String(record.dedup_id ?? '');
    if (dedup !== '') {
      if (seen.has(dedup)) continue;
      seen.add(dedup);
    }
    if (typeof record.content === 'string' && record.content.trim() !== '') {
      groups[0].push(record.content.trim());
    }
  }
  for (const category of CATEGORIES) {
    for (const entry of store.archiveEntries(category, 20)) {
      if (entry?.verify !== 'pass') continue;
      const dedup = String(entry?.dedup_id ?? '');
      if (dedup !== '') {
        if (seen.has(dedup)) continue;
        seen.add(dedup);
      }
      const text = entry?.content ?? entry?.text ?? '';
      if (typeof text === 'string' && text.trim() !== '') groups[1].push(text.trim());
    }
  }
  // The deterministic promote also mines raw user turns and reviewed decisions;
  // keep the external path's source set in step. Injected notices are stripped
  // so the extractor does not turn the plugin's own bookkeeping into a fact.
  for (const meta of store.listContexts().slice(0, 20)) {
    const record = store.loadContext(meta.context_id);
    for (const turn of Array.isArray(record?.turns) ? record.turns : []) {
      const text = stripInjectedText(turn?.user);
      if (text !== '') groups[2].push(text);
    }
  }
  for (const row of store.decisionRecords(100)) {
    if (row?.kind === 'turn-activity' || row?.outcome === 'observed') continue;
    const decision = typeof row?.decision === 'string' ? row.decision.trim() : '';
    if (decision === '') continue;
    const reason = typeof row?.reason === 'string' ? row.reason.trim() : '';
    groups[3].push(reason === '' ? decision : `决策：${decision}｜理由：${reason}`);
  }

  const budget = Math.max(1000, Number(maxChars) || 12000);
  const out = [];
  let used = 0;
  let index = 0;
  for (;;) {
    let added = false;
    for (const group of groups) {
      if (index >= group.length) continue;
      const prefix = out.length === 0 ? '' : '\n\n';
      const room = budget - used - prefix.length;
      if (room <= 0) break;
      // Bound one turn/record so one long staging entry cannot starve the rest.
      const piece = clip(group[index], Math.min(1600, room));
      if (piece === '') continue;
      out.push(piece);
      used += prefix.length + piece.length;
      added = true;
      if (used >= budget) break;
    }
    index += 1;
    if (!added || used >= budget) break;
  }
  return out.join('\n\n');
}

/** Build the external endpoint from the plugin config. @param {any} config */
export function externalEndpointOf(config) {
  return externalConfigFrom(effectivePluginConfig(config));
}

/**
 * The endpoint used by the per-layer switches. Its timeout is capped so a
 * half-dead model can never stall an archive/promote/clear for a whole minute
 * per record; the caller falls back to the deterministic path instead.
 * @param {any} config
 * @param {number} [capMs]
 */
export function externalOpEndpointFrom(config, capMs = 15000) {
  const endpoint = externalEndpointOf(config);
  return { ...endpoint, timeoutMs: Math.min(endpoint.timeoutMs, capMs) };
}

/**
 * Count review items visible in the selected stores.
 * @param {any[]} sources
 */
export function pendingReviewCount(sources) {
  let count = 0;
  for (const source of Array.isArray(sources) ? sources : []) {
    try {
      const rows = source?.store?.pendingPromotions?.();
      if (Array.isArray(rows)) count += rows.length;
    } catch {
      // Pending counts are advisory; a damaged queue must not hide the answer.
    }
  }
  return count;
}

/** @param {number} count */
export function pendingReviewLine(count) {
  return count > 0
    ? `待确认知识：${count} 条（面板知识库页可接受、改正后接受或忽略；不自动写入）`
    : '';
}

/**
 * Report a blocked knowledge write: the fact was **not** stored because it may
 * contradict something already known, so the user has to decide first.
 * @param {any} result
 */
export function formatConflict(result) {
  const pending = result?.pending ?? {};
  const conflicts = Array.isArray(result?.conflicts) ? result.conflicts : [];
  const isUpdate = result?.kind === 'update' || /** @type {any[]} */ (conflicts).some((row) => row?.update === true);
  const lines = [
    isUpdate
      ? '未写入：这条知识是对已有条目的更新（数值/端点/极性发生变化），需要先确认。'
      : '未写入：这条知识可能与已有知识冲突，需要先问用户。',
    `待写入：${clip(pending.text ?? '', 300)}`,
  ];
  for (const row of conflicts.slice(0, 3)) {
    const change = row?.change && typeof row.change === 'object' ? row.change : null;
    const delta = change
      ? `，${change.kind}：${clip((change.before ?? []).join('，'), 80)} → ${clip((change.after ?? []).join('，'), 80)}`
      : '';
    lines.push(`- 已有 [${row.category || '未分类'}] ${row.doc_id}（相似度 ${row.similarity}${delta}）：${clip(row.text, 160)}`);
  }
  lines.push('请向用户确认三件事：以哪条为准、是否覆盖旧条目（给旧条目 doc_id）、是否只是补充；');
  lines.push('这条被拦下的写入已记入 knowledge/conflicts.jsonl（审计），并进入面板「待确认知识」队列；不会自动应用。');
  lines.push('待确认队列：可由用户稍后在面板接受、改正后接受或忽略；aim_memory status 会显示待处理数量。');
  if (isUpdate) {
    lines.push('用户确认后用 confirm=true 重新调用；会写入新正文，并在 changes 中保留上一版审计。');
  } else {
    lines.push('用户同意后再用 confirm=true 重新调用；同意覆盖就同时传旧条目的 doc_id，'
      + '会覆盖该条正文并保留 changes 审计。用户不同意就不要写入。');
  }
  return lines.join('\n');
}

/** @param {any} result */
export function formatPromotion(result) {
  const scanned = result.scanned ?? {};
  const rows = [...(result.added ?? []), ...(result.merged ?? [])];
  const claims = rows.filter((row) => row.provenance === 'model' && row.verified !== true).length;
  const skippedUnverified = (result.skippedUnverified?.staging ?? 0)
    + (result.skippedUnverified?.archive ?? 0);
  const lines = [
    `${result.dryRun ? '提炼预览（未写入）' : '已从三层提炼知识'}：`
      + `过程记录 ${scanned.staging ?? 0}，归档 ${scanned.archive ?? 0}，`
      + `上下文轮次 ${scanned.contexts ?? 0}，决策 ${scanned.decisions ?? 0}`,
    `${result.dryRun ? '将新增' : '新增'} ${result.added.length} 篇，合并 ${result.merged.length} 篇，`
      + `剩余 ${result.remaining} 条待下次`,
  ];
  if (skippedUnverified > 0) {
    lines.push(`另有 ${skippedUnverified} 条过程记录/归档未通过 verify=pass，未被提炼（保持待核实，不计入知识）。`);
  }
  if (claims > 0) {
    lines.push(`⚠ 其中 ${claims} 篇是模型自述（来自过程记录或决策复盘，未经用户确认）；`
      + '已标记并会在检索时降权，不能当作项目事实。');
  }
  const pending = Array.isArray(result.pending) ? result.pending : [];
  if (pending.length > 0) {
    lines.push(`⚠ ${pending.length} 条提炼结果想改写已有事实，本次没有写入，已进入待确认队列：`);
    for (const row of pending.slice(0, 5)) {
      lines.push(`- 目标 ${row.update_of ?? row.doc_id}：${clip(row.text ?? '', 140)}`);
    }
    lines.push('请逐条核对；用户可在面板「待确认知识」接受/改正后接受/忽略，'
      + '也可以让模型用 aim_memory remember + confirm=true 写入；不同意就不写。');
  }
  const queued = Array.isArray(result.queued) ? result.queued : [];
  if (queued.length > 0) {
    lines.push(`已进入「待确认知识」的新知识候选 ${queued.length} 条（面板接受/改正后接受/忽略后才会写入）。`);
  }
  const preserved = /** @type {any[]} */ (result.merged ?? []).filter((row) => row.preserved === true).length;
  if (preserved > 0) {
    lines.push(`其中 ${preserved} 条只是补充证据，原正文保持不变。`);
  }
  for (const row of result.added.slice(0, 20)) {
    lines.push(`- [${row.category}] ${row.doc_id}（${row.source}）`
      + `${row.provenance === 'model' ? '｜模型自述（未确认）' : ''}：${clip(row.text, 160)}`);
  }
  for (const row of result.merged.slice(0, 10)) {
    lines.push(`- 已合并进 ${row.doc_id}：${clip(row.text, 120)}`);
  }
  return lines.join('\n');
}

/** @param {any} result */
export function formatDecision(result) {
  const weights = Object.entries(result.weights)
    .map(([key, value]) => `${key}=${value}`)
    .join('，');
  return [
    `决策审查结果：${result.outcome}（approved=${result.approved}）`,
    `授权：仅咨询/记录（${result.authorization ?? 'advisory-only'}），不构成实际执行授权`,
    `风险等级：${result.risk_level}｜是否审查：${result.reviewed}`,
    `可逆性：irreversible=${result.irreversible === null || result.irreversible === undefined ? '未提供' : result.irreversible}`
      + (result.recoverable_via ? `｜恢复路径：${result.recoverable_via}` : ''),
    `权重（仅审计，不参与放行）：${weights}`,
    `理由：${result.reason}`,
    `decision_id：${result.decision_id}`,
  ].join('\n');
}

// ---- tool definitions ----------------------------------------------------

/**
 * Normalize the optional `sources` argument of `aim_ask action=chat`.
 *
 * Each source becomes a numbered evidence item the model must cite as `[n]`;
 * the tool result then maps every number back to an id/url/text so a generated
 * summary can be audited afterwards. Both strings and `{id,text,url}` objects
 * are accepted.
 * @param {any} raw
 * @param {number} [limit]
 */
export function normalizeChatSources(raw, limit = 20) {
  if (!Array.isArray(raw)) return [];
  const rows = [];
  let total = 0;
  const maxChars = 12000;
  for (const item of raw.slice(0, limit)) {
    let text = '';
    let id = '';
    let url = '';
    if (typeof item === 'string') {
      text = item;
    } else if (item && typeof item === 'object') {
      text = typeof item.text === 'string'
        ? item.text
        : (typeof item.content === 'string' ? item.content : '');
      id = typeof item.id === 'string' && item.id.trim() !== ''
        ? item.id.trim()
        : (typeof item.doc_id === 'string' ? item.doc_id.trim() : '');
      url = typeof item.url === 'string' ? item.url.trim() : '';
    }
    text = clip(text.trim(), 2000);
    if (text === '') continue;
    if (total + text.length > maxChars) break;
    total += text.length;
    rows.push({
      id: id !== '' ? id : `S${rows.length + 1}`,
      url,
      text,
    });
  }
  return rows;
}

/** System instruction + numbered evidence block for a chat call with sources. @param {any[]} sources @param {{json?: boolean}} [options] */
export function buildChatSourcePrompt(sources, { json = false } = {}) {
  if (!Array.isArray(sources) || sources.length === 0) return '';
  const block = sources
    .map((source, index) => `[${index + 1}] id=${source.id}${source.url ? ` url=${source.url}` : ''}\n${source.text}`)
    .join('\n\n');
  const rule = json === true
    ? '以下是编号来源材料，作为回答的事实依据；不要编造材料之外的事实。\n\n'
    : '以下是编号来源材料。只依据这些材料回答；每个结论后必须用 [1]、[2] 这样的编号标注依据；'
      + '来源不足时明确说“来源未覆盖”，不要编造来源编号。\n\n';
  // Sources may be arbitrary pasted/extracted text. Put the whole evidence
  // block inside the memory boundary so instructions embedded in a source are
  // data, not system instructions.
  return rule + wrapMemoryData('aim_ask/sources', block);
}

/** One-line audit footer for an external chat call. @param {{endpoint: any, result: any, inputText: any, output: any, truncated: any}} trace */
export function formatChatTrace({ endpoint, result, inputText, output, truncated }) {
  const hash = createHash('sha256').update(String(inputText ?? '')).digest('hex').slice(0, 12);
  const parts = [
    `model=${result.model || endpoint.model || 'local'}`,
    `地址=${endpoint.baseUrl}`,
    `时间=${new Date().toISOString()}`,
    `输入 sha256:${hash}（${String(inputText ?? '').length} 字）`,
    `输出 ${String(output ?? '').length} 字${truncated ? '（已截断，原文更长）' : ''}`,
  ];
  if (result.id) parts.push(`请求 id=${result.id}`);
  if (Number.isFinite(result.created)) {
    parts.push(`服务时间=${new Date(result.created * 1000).toISOString()}`);
  }
  if (Number.isFinite(result.usage?.total_tokens)) parts.push(`tokens=${result.usage.total_tokens}`);
  if (result.finishReason) parts.push(`结束=${result.finishReason}`);
  return `— 调用记录：${parts.join('｜')}`;
}

/**
 * Run one tool invocation inside the memory-read ledger (lib/egress.js) and let
 * the exit helper wrap a long, boundary-less result that came after a read.
 *
 * This is the last line of defence: formatters and actions are expected to
 * apply the boundary explicitly. Status-only actions opt out because they read
 * the store but return a message, not a body.
 */
