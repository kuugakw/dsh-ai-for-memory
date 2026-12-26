/**
 * Knowledge-graph actions for the aim_memory tool: relate, unrelate, concept,
 * concept_delete and relate_discover.
 */
import { clip } from './text.js';
import { renderMemoryText } from './egress.js';
import { discoverRelationsForStore } from './relation-discovery.js';

/**
 * @param {string} action
 * @param {{ args: any, source: any, store: any, config: any }} ctx
 * @returns {Promise<string | undefined>} undefined when the action is not owned here
 */
export async function runMemoryGraphAction(action, ctx) {
  const { args, source, store, config } = ctx;

  if (action === 'relate') {
    if (typeof store.relate !== 'function') throw new Error('当前存储不支持知识关系');
    const result = store.relate({
      from: args?.from,
      to: args?.to,
      type: args?.relation,
      weight: args?.weight,
      evidence: args?.evidence,
      source: args?.source === 'mcp' ? 'mcp' : 'manual',
      // A relation written by the model is still a suggestion; the user
      // confirms it in the panel before it is shown as verified.
      verified: false,
    });
    return renderMemoryText('aim_memory/relate', [
      `${result.created ? '已创建' : '已更新'}关系（${source.label}）：${result.relation.relation_id}`,
      `${result.from_label} → ${result.to_label}`,
      `类型：${result.relation.type}｜权重：${Number(result.relation.weight).toFixed(2)}`
        + `｜状态：${result.relation.verified === true ? '已确认' : '待确认'}`,
      ...(result.relation.evidence?.length > 0
        ? [`证据：${result.relation.evidence.join('；')}`]
        : []),
      `当前关系图：${result.stats.concepts} 个概念，${result.stats.relations} 条关系（${result.stats.unverified} 条待确认）。`,
      '查看相关：aim_related doc_id=<id> 或 aim_search related=true；确认/删除在面板知识库页。',
    ].join('\n'));
  }

  if (action === 'unrelate') {
    if (typeof store.removeRelation !== 'function') throw new Error('当前存储不支持知识关系');
    const result = store.removeRelation(args?.relation_id);
    if (result.ok !== true) return `未删除关系：${result.error}`;
    return `已删除关系：${result.removed?.relation_id ?? args?.relation_id}（${source.label}）`;
  }

  if (action === 'concept') {
    if (typeof store.upsertConcept !== 'function') throw new Error('当前存储不支持知识概念');
    const result = store.upsertConcept({
      name: args?.name,
      aliases: args?.aliases,
      description: args?.description,
      concept_id: args?.concept_id,
    });
    return renderMemoryText('aim_memory/concept', [
      `${result.created ? '已创建' : '已更新'}概念（${source.label}）：${result.concept.id}`,
      `名称：${result.concept.name}`
        + (result.concept.aliases?.length > 0 ? `｜别名：${result.concept.aliases.join('，')}` : ''),
      ...(result.concept.description ? [`说明：${clip(result.concept.description, 400)}`] : []),
      `当前关系图：${result.stats.concepts} 个概念，${result.stats.relations} 条关系。`,
      '可以把概念连到知识：aim_memory action=relate from=concept:<名称> to=<doc_id> relation=part_of',
    ].join('\n'));
  }

  if (action === 'concept_delete') {
    if (typeof store.removeConcept !== 'function') throw new Error('当前存储不支持知识概念');
    const result = store.removeConcept(args?.concept_id ?? args?.name);
    if (result.ok !== true) return `未删除概念：${result.error}`;
    return `已删除概念：${result.concept?.id ?? ''}（${result.concept?.name ?? ''}，${source.label}），同时清理 ${result.removed_relations} 条关系；知识正文未删除。`;
  }

  if (action === 'relate_discover') {
    if (typeof store.discoverRelations !== 'function') throw new Error('当前存储不支持关系发现');
    const method = ['lexical', 'embedding', 'llm'].includes(args?.method) ? args.method : 'lexical';
    const result = await discoverRelationsForStore(store, config, {
      method,
      limit: Number.isInteger(args?.limit) ? args.limit : 20,
      category: typeof args?.category === 'string' ? args.category : '',
      ...(typeof args?.min_score === 'number' ? { minScore: args.min_score } : {}),
    });
    if (result.ok !== true) return `关系发现失败（${source.label}）：${result.error}`;
    const lines = [`关系候选（${source.label}｜method=${result.method}｜${result.candidates.length} 条，尚未写入图谱）`];
    if (result.note) lines.push(result.note);
    for (const [index, candidate] of result.candidates.entries()) {
      lines.push('');
      lines.push(`[${index + 1}] ${candidate.from_label || candidate.from} → [${candidate.type}] → ${candidate.to_label || candidate.to}`);
      lines.push(`   权重：${Number(candidate.weight).toFixed(2)}`
        + (candidate.evidence?.length > 0 ? `｜证据：${candidate.evidence.join('；')}` : ''));
    }
    if (result.candidates.length === 0) lines.push('没有达到阈值的候选；可降低 min_score 或补充知识。');
    lines.push('');
    lines.push('确认方式：面板知识库页审核后添加，或 aim_memory action=relate from=<from> to=<to> relation=<type>（模型写入仍待确认）。');
    return renderMemoryText('aim_memory/relate_discover', lines.join('\n'));
  }

  return undefined;
}
