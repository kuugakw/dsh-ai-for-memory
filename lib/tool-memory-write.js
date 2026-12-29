/**
 * Core memory-write actions for the aim_memory tool: stage, archive, remember,
 * learn and incident. The enclosing tool keeps schema, dispatch and the
 * admin/graph actions so this module receives only the executed context.
 */
import { shortSessionId } from './scopes.js';
import { clip } from './text.js';
import { errorMessage } from './errors.js';
import { renderMemoryText } from './egress.js';
import { classifyRecord } from './external-ops.js';
import { scheduleLocalRagRefresh } from './rag-auto.js';
import { resolveUserStatement } from './user-statement.js';
import { formatConflict } from './tool-format.js';
import { externalOpEndpointFrom } from './tool-format.js';
import { buildWatchFields } from './knowledge-watch.js';

/**
 * @param {string} action
 * @param {{
 *   args: any,
 *   exec: any,
 *   context: any,
 *   source: any,
 *   store: any,
 *   remember: (input: any, options?: any) => Promise<any>,
 *   pendingLine: () => string,
 *   config: any,
 * }} ctx
 * @returns {Promise<string | undefined>} undefined when the action is not owned here
 */
export async function runMemoryWriteAction(action, ctx) {
  const { args, exec, context, source, store, remember, pendingLine, config } = ctx;

  if (action === 'stage') {
    const record = store.stage({
      content: args?.content,
      kind: args?.kind,
      source: args?.source,
      risk: args?.risk,
      verify: args?.verify,
    });
    return [
      `已写入过程记录：${record.source_file} #${record.entry_index}`,
      `范围：${source.label}（${source.scope === 'shared' ? '共享层' : shortSessionId(context.sessionId)}）`,
      `kind=${record.kind} → ${record.category}｜risk=${record.risk}｜verify=${record.verify}`
        + (record.archived ? '｜已同步归档' : ''),
      clip(record.content, 500),
      '说明：以上正文是本次调用传入的 content（模型输入），不是从记忆库读出的旧数据；'
        + '已按上面的 verify 状态保存。',
    ].join('\n');
  }

  if (action === 'archive') {
    const forced = args?.category ?? null;
    let overrides = /** @type {Record<string, string> | null} */ (null);
    let modelNote = '';
    if (config.archiveExternal === true) {
      const endpoint = externalOpEndpointFrom(config);
      // Cap the per-run model work; whatever is left keeps the local route.
      const staged = store.stagingRecords().slice(0, 12);
      overrides = {};
      let classified = 0;
      let reranked = 0;
      let failed = 0;
      for (const record of staged) {
        if (!record.dedup_id) continue;
        const picked = await classifyRecord(endpoint, record);
        if (picked.ok && typeof picked.category === 'string') {
          overrides[record.dedup_id] = picked.category;
          classified += 1;
          if (picked.via === 'rerank') reranked += 1;
        } else {
          failed += 1;
        }
      }
      modelNote = classified > 0
        ? `\n外部模型（嵌入${reranked > 0 ? '+重排' : ''}）分类 ${classified} 条`
          + `${reranked > 0 ? `，其中 ${reranked} 条经重排定稿` : ''}`
          + `${failed > 0 ? `，${failed} 条回退本地规则` : ''}`
        : '\n外部模型没给出可用分类，本次全部用本地规则。';
    }
    const stats = store.archive({ category: forced, categories: overrides ?? undefined });
    return `归档完成（${source.label}）：archived=${stats.archived}，skipped=${stats.skipped}，failed=${stats.failed}`
      + (stats.categories.length > 0 ? `\n涉及分类：${stats.categories.join('，')}` : '')
      + modelNote;
  }

  if (action === 'remember') {
    const statement = resolveUserStatement(exec, args?.text, args?.user_stated);
    const userStated = statement?.ok === true;
    const watch = args?.paths !== undefined ? buildWatchFields(args.paths, context.workspace) : null;
    const doc = await remember({
      doc_id: args?.doc_id,
      text: args?.text,
      category: args?.category,
      source: userStated ? 'user-confirmed' : args?.source,
      tags: args?.tags,
      url: args?.url,
      confidence: args?.confidence,
      // A model transcription is not a fact by itself. Only a statement
      // that matches the current real user message may be recorded as
      // user-confirmed; the model cannot self-certify.
      provenance: userStated ? 'user' : 'model',
      verified: userStated,
      evidence: userStated
        ? [{ kind: 'user-message', ref: statement?.evidence ?? '', at: new Date().toISOString() }]
        : [{ kind: 'authored', ref: String(args?.source ?? 'authored') }],
      ...(watch ?? {}),
    }, { confirm: args?.confirm === true || userStated });
    if (doc && doc.needs_confirm) {
      const queueLine = pendingLine();
      return formatConflict(doc) + (queueLine === '' ? '' : `\n${queueLine}`);
    }
    // Writing a document counts as using it: it becomes the most recent
    // knowledge in this conversation and ranks higher on next search.
    if (typeof source.store.recordKnowledgeUsage === 'function') {
      await source.store.recordKnowledgeUsage([doc.doc_id]);
    }
    scheduleLocalRagRefresh(config, source.store);
    // 旧写法（保留备查）：return wrapMemoryData('aim_memory/remember', [...].join('\n'));
    return renderMemoryText('aim_memory/remember', [
      `${doc.merged
        ? ((doc.changes?.length ?? 0) > 0 ? '知识已更新' : '知识已合并')
        : '知识已写入'}（${source.label}）：${doc.doc_id}`,
      `分类：${doc.category}｜来源：${doc.source}`
        + (doc.tags.length > 0 ? `｜标签：${doc.tags.join('，')}` : '')
        + (doc.url !== '' ? `｜出处：${doc.url}` : '')
        + `｜状态：${doc.verified === true ? '已确认' : '模型自述（未确认）'}`,
      `修订：${doc.revision ?? 1}`
        + ((doc.changes?.length ?? 0) > 0 ? `｜最近变化：${doc.changes[doc.changes.length - 1].kind}` : ''),
      ...(Array.isArray(doc.watch_paths) && doc.watch_paths.length > 0
        ? [`关联文件（${doc.watch_paths.length}）：${doc.watch_paths.join('、')}；文件变化后该条会标记为待复核。`]
        : []),
      clip(doc.text, 400),
      ...(args?.user_stated === true && !userStated
        ? [`提示：${statement?.message ?? '当前用户消息中没有找到这段陈述'}，本次未按用户确认写入。`]
        : []),
      ...(pendingLine() === '' ? [] : [pendingLine()]),
    ].join('\n'));
  }

  if (action === 'learn') {
    const items = Array.isArray(args?.items) ? args.items : [];
    if (items.length === 0) throw new Error('learn 需要非空的 items 数组');
    const written = [];
    const failed = [];
    const blocked = [];
    for (const item of items.slice(0, 100)) {
      if (!item || typeof item !== 'object') {
        failed.push('跳过一条非对象条目');
        continue;
      }
      try {
        const statement = resolveUserStatement(exec, item.text, item.user_stated);
        const userStated = statement?.ok === true;
        const watch = item.paths !== undefined ? buildWatchFields(item.paths, context.workspace) : null;
        const doc = await remember({
          text: item.text,
          category: item.category,
          source: userStated ? 'user-confirmed' : (item.source ?? 'reasoning'),
          tags: item.tags,
          url: item.url,
          confidence: item.confidence,
          provenance: userStated ? 'user' : 'model',
          verified: userStated,
          evidence: userStated
            ? [{ kind: 'user-message', ref: statement?.evidence ?? '', at: new Date().toISOString() }]
            : [{ kind: 'authored', ref: String(item.source ?? 'learn') }],
          ...(watch ?? {}),
        }, { confirm: args?.confirm === true || userStated });
        if (doc && doc.needs_confirm) {
          blocked.push(doc);
          continue;
        }
        written.push(doc);
      } catch (error) {
        failed.push(`${clip(item.text ?? '', 60)}：${errorMessage(error)}`);
      }
    }
    const merged = written.filter((doc) => doc.merged).length;
    if (written.length > 0 && typeof source.store.recordKnowledgeUsage === 'function') {
      await source.store.recordKnowledgeUsage(written.map((doc) => doc.doc_id));
    }
    if (written.length > 0) scheduleLocalRagRefresh(config, source.store);
    const lines = [
      `已写入知识 ${written.length} 条（新增 ${written.length - merged}，合并 ${merged}）`
        + (blocked.length > 0 ? `，待确认 ${blocked.length} 条` : '')
        + (failed.length > 0 ? `，失败 ${failed.length}` : ''),
      '未通过当前用户消息校验的条目是模型自述（未确认）；用户在面板「确认这条」后才转为已确认。',
    ];
    for (const doc of written) {
      lines.push(`- [${doc.category}] ${doc.doc_id}（${doc.source}）：${clip(doc.text, 120)}`
        + (Array.isArray(doc.watch_paths) && doc.watch_paths.length > 0
          ? `｜关联文件 ${doc.watch_paths.length} 个` : ''));
    }
    for (const doc of blocked.slice(0, 5)) {
      lines.push('');
      lines.push(formatConflict(doc));
    }
    for (const row of failed.slice(0, 5)) lines.push(`  ! ${row}`);
    if (pendingLine() !== '') lines.push(pendingLine());
    // 旧写法（保留备查）：return wrapMemoryData('aim_memory/learn', lines.join('\n'));
    return renderMemoryText('aim_memory/learn', lines.join('\n'));
  }

  if (action === 'revalidate') {
    const docId = String(args?.doc_id ?? '').trim();
    if (docId === '') throw new Error('revalidate 需要 doc_id');
    if (typeof store.revalidateKnowledge !== 'function') {
      throw new Error('当前存储不支持 revalidate');
    }
    const doc = store.revalidateKnowledge(docId);
    const paths = Array.isArray(doc.watch_paths) ? doc.watch_paths : [];
    return renderMemoryText('aim_memory/revalidate', [
      `已刷新知识复核状态：${doc.doc_id}`,
      paths.length > 0
        ? `关联文件（${paths.length}）：${paths.join('、')}`
        : '该条没有关联文件；本次只更新复核时间。',
      `复核时间：${doc.watch_checked_at || doc.updated_at || ''}`,
      '这次操作只刷新文件指纹，不改写知识正文或修订号；若文件变化意味着结论已过时，请用 remember 给出新结论。',
    ].join('\n'));
  }

  if (action === 'incident') {
    const title = String(args?.title ?? '').trim();
    if (title === '') throw new Error('incident 需要 title');
    const severity = ['low', 'medium', 'high'].includes(args?.severity) ? args.severity : 'medium';
    const incidentStatusRaw = args?.incident_status ?? args?.status;
    const incidentStatus = ['open', 'mitigated', 'resolved'].includes(incidentStatusRaw)
      ? incidentStatusRaw
      : 'open';
    const doc = store.recordIncident({
      title,
      what_happened: args?.what_happened,
      impact: args?.impact,
      cause: args?.cause,
      fix: args?.fix,
      prevention: args?.prevention,
      severity,
      status: incidentStatus,
      occurred_at: args?.occurred_at,
      source: args?.source,
      tags: args?.tags,
    });
    if (typeof store.recordKnowledgeUsage === 'function') await store.recordKnowledgeUsage([doc.doc_id]);
    scheduleLocalRagRefresh(config, store);
    // 旧写法（保留备查）：return wrapMemoryData('aim_memory/incident', [...].join('\n'));
    return renderMemoryText('aim_memory/incident', [
      `事故已写入知识库（${source.label}）：${doc.doc_id}`,
      `分类：incidents（独立类型「事故」）｜严重度：${severity}｜状态：${incidentStatus}`,
      `知识状态：模型自述（未确认）｜置信度：${doc.confidence}；面板确认后清除黄标`,
      clip(doc.text, 800),
      '事故记录不触发知识冲突闸门，也不会被普通知识的冲突确认拦下；'
        + '之后可用 aim_search（category=incidents 或直接搜「事故」）检索。',
    ].join('\n'));
  }

  return undefined;
}
