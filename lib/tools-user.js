/**
 * `aim_user`: the seventh (user-facing) layer.
 *
 * Self-contained like aim_skill: it reads the two profiles through the shared
 * context and owns no store state. Kept out of tools.js so the tool file only
 * registers tools.
 */

import { capabilityDenied } from './config.js';
import { TEXT_OUTPUT } from './tool-adapter.js';
import { memoryContext } from './memory-context.js';
import {
  USER_CATEGORIES,
  USER_CATEGORY_LABELS,
  listUserLayer,
  normalizeUserViewers,
  resolveUserProfiles,
  userLayerStats,
} from './user-profile.js';
import { resolveUserStatement } from './user-statement.js';

/**
 * @param {any} config
 * @param {any} deps
 * @param {any} runtime
 * @returns {any} the model-facing tool definition
 */
export function createUserTool(config, deps, runtime) {
  return {
      name: 'aim_user',
      description:
        '用户层（面向 AI 的偏好画像）：偏好/风格/习惯/禁忌/环境/目标。'
      + 'scope=session|shared|viewers（默认 session）；未核对通过时按模型推断，不推断性格，不写密钥。'
      + '条目默认自动核对当前用户明确陈述，user_stated 可显式覆盖。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['show', 'remember', 'update', 'forget'],
        description: '操作。',
      },
      scope: {
        type: 'string',
        enum: ['session', 'shared', 'viewers'],
        description: 'session=本对话；shared=跨全部；viewers=指定对话（配 viewers）。',
      },
      viewers: {
        type: 'array',
        items: { type: 'string' },
        description: '目标对话 id/key，≤50。',
      },
      entries: {
        type: 'array',
        description: 'remember 的条目。',
        items: {
          type: 'object',
          properties: {
            text: { type: 'string' },
            category: { type: 'string', enum: [...USER_CATEGORIES] },
            confidence: { type: 'number' },
            user_stated: { type: 'boolean', description: '默认自动核对；true=强制核对，false=强制模型推断。' },
          },
        },
      },
      doc_id: {
        type: 'string',
        description: '条目 id。',
      },
      text: { type: 'string', description: 'update：新措辞（≤300 字）。' },
      category: { type: 'string', enum: [...USER_CATEGORIES], description: '默认 preferences。' },
      confidence: { type: 'number', description: '0~1。' },
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => false,
    /** @param {any} args */
    presentCall: (args) => ({
      card: 'generic',
      title: 'AI for Memory · user',
      kind: 'other',
      rawInput: args,
    }),
    /** @param {any} args @param {any} exec */
    async execute(args, exec) {
      const context = memoryContext(config, exec, deps, runtime);
      const profiles = resolveUserProfiles(context.scopes, context.root, String(context.sessionId ?? ''));
      const { shared: sharedProfile, session: sessionProfile } = profiles;
      const action = String(args?.action ?? '');
      const viewerInput = normalizeUserViewers(args?.viewers);
      const rawScope = args?.scope;
      const defaultScope = config?.userProfileDefaultScope === 'shared' ? 'shared' : 'session';
      const requestedScope = rawScope === 'shared' || rawScope === 'session'
        ? rawScope
        : (rawScope === 'viewers' || (rawScope === undefined && viewerInput.length > 0) ? 'viewers' : defaultScope);
      const scopeLabel = (/** @type {string} */ value) => (value === 'shared' ? '共享'
        : value === 'viewers' ? '指定共享' : '本对话');
      /** @type {any} */
      let targetProfile = sharedProfile;
      /** @type {'shared'|'session'|'viewers'} */
      let targetScope = 'shared';
      /** @type {string[]} */
      let targetViewers = [];
      if (requestedScope === 'session') {
        if (sessionProfile) {
          targetProfile = sessionProfile;
          targetScope = 'session';
        }
      } else if (requestedScope === 'viewers') {
        if (!sessionProfile) throw new Error('scope=viewers 需要当前对话，当前没有可用的对话');
        const cleaned = viewerInput.filter((id) => id !== profiles.readerKey && id !== profiles.readerSessionId);
        if (cleaned.length === 0) throw new Error('scope=viewers 需要至少一个其他对话的 Session id 或 key');
        targetProfile = sessionProfile;
        targetScope = 'viewers';
        targetViewers = cleaned;
      }
      /** @param {any} row */
      const lineOf = (row) => {
        const effectiveScope = row.scope ?? row.visibility ?? targetScope;
        return `${row.id} [${scopeLabel(effectiveScope)}/${/** @type {Record<string, string>} */ (USER_CATEGORY_LABELS)[row.category] ?? row.category}] ${row.text}`
          + `｜置信度 ${Number(row.confidence).toFixed(2)}`
          + (row.verified ? '｜用户确认' : '｜模型推断（待确认）')
          + (row.status === 'retired' ? '｜已停用' : '')
          + (row.tags?.length ? `｜标签 ${row.tags.join('、')}` : '')
          + (effectiveScope === 'viewers' && row.foreign
            ? `｜来自「${row.ownerLabel || '其他对话'}」`
            : (effectiveScope === 'viewers' && row.viewers?.length ? `｜对 ${row.viewers.length} 个对话共享` : ''));
      };

      if (action === 'show') {
        const includeRetired = args?.include_retired === true;
        const limit = Number.isInteger(args?.limit) && args.limit > 0 ? Math.min(args.limit, 200) : 50;
        const scopeFilter = rawScope === 'shared' || rawScope === 'session' || rawScope === 'viewers' ? rawScope : '';
        const allRows = listUserLayer(sharedProfile, sessionProfile, { ...profiles, includeRetired, limit });
        const rows = scopeFilter === ''
          ? allRows
          : scopeFilter === 'session'
            ? allRows.filter((row) => row.scope === 'session' || (row.scope === 'viewers' && !row.foreign))
            : allRows.filter((row) => row.scope === scopeFilter);
        const stats = userLayerStats(sharedProfile, sessionProfile, { ...profiles, includeRetired, limit });
        if (rows.length === 0) {
          return '用户层还是空的。用户明确表达偏好/习惯/禁忌/目标时，用 aim_user action=remember 写入；'
            + 'scope=session 仅本对话（如角色扮演），scope=shared 跨全部对话，scope=viewers + viewers 数组只对本对话和指定对话共享。'
            + '这是给模型看的画像（user/profile.json），是第七层、面向 AI 而不是项目事实，写入前先确认是稳定偏好而不是一次性要求。';
        }
        return [
          `用户层（共享 ${stats.shared.count} 条 / 本对话 ${stats.session.count} 条 / 指定共享 ${stats.viewers} 条；第七层，面向 AI）：`,
          ...rows.map(lineOf),
          '',
          '使用原则：按这些偏好调整表达与做法，但用户当前的要求优先；标注「模型推断（待确认）」的条目不要当成事实。'
            + '「本对话」只在当前对话生效；「指定共享」只在本对话和指定对话生效；「共享」跨全部对话。',
        ].join('\n');
      }

      if (action === 'remember') {
        if (!Array.isArray(args?.entries) || args.entries.length === 0) {
          throw new Error('remember 需要 entries 数组（至少一条 {text}）');
        }
        // A model cannot self-verify: the flag only counts when the sentence is
        // actually present in the latest real user message.
        const entries = args.entries.map((/** @type {any} */ row) => {
          const statement = resolveUserStatement(exec, row?.text, row?.user_stated);
          const userStated = statement?.ok === true;
          return {
            ...row,
            category: row?.category ?? args?.category,
            confidence: row?.confidence ?? args?.confidence,
            verified: userStated,
            source: userStated ? 'user' : 'model',
            evidence: userStated ? (statement?.evidence ?? '') : (row?.evidence ?? ''),
          };
        });
        const result = targetProfile.remember(entries, {
          source: 'model',
          // A default `scope=session` merge must not silently downgrade an
          // existing viewer-scoped entry; new session entries default private.
          ...(targetScope === 'viewers' ? { visibility: 'viewers', viewers: targetViewers } : {}),
        });
        if (result.added.length === 0 && result.merged.length === 0) {
          return `没有写入：${result.rejected} 条为空或超长（单条 ≤${300} 字）。`;
        }
        return [
          `用户层已更新（${scopeLabel(targetScope)}）：新增 ${result.added.length} 条，合并 ${result.merged.length} 条`
            + (result.rejected > 0 ? `，拒绝 ${result.rejected} 条` : '') + '。',
          ...result.added.map(lineOf),
          ...result.merged.map((/** @type {any} */ row) => `（合并）${lineOf(row)}`),
          '',
          '标记「用户确认」的条目来自当前用户消息；其余为模型推断（未确认），不要当成事实。',
          ...(config.userProfileInject === true
            ? []
            : ['提示：用户画像自动注入当前关闭；条目已保存，但不会自动进入上下文。需要时让用户在面板「高级与保留」开启。']),
        ].join('\n');
      }

      if (action === 'update') {
        const id = String(args?.doc_id ?? '').trim();
        if (id === '') throw new Error('update 需要 doc_id');
        const owner = (requestedScope === 'shared' ? [sharedProfile, sessionProfile] : [sessionProfile, sharedProfile])
          .filter(Boolean)
          .find((/** @type {any} */ candidate) => candidate.get(id) !== null);
        if (!owner) throw new Error(`用户层没有条目 ${id}`);
        // Editing wording is allowed; changing the confirmation state is not.
        // `verified` is only set by the panel's user action.
        const updated = owner.update(id, {
          text: args?.text,
          category: args?.category,
          confidence: args?.confidence,
          status: args?.status === 'retired' || args?.status === 'active' ? args.status : undefined,
        });
        if (!updated) throw new Error(`用户层没有条目 ${id}`);
        const updatedScope = owner === sharedProfile ? 'shared' : updated.visibility === 'viewers' ? 'viewers' : 'session';
        return `已更新用户层条目（${scopeLabel(updatedScope)}）：\n${lineOf({ ...updated, scope: updatedScope })}`;
      }

      if (action === 'forget') {
        const denied = capabilityDenied(config, 'forget');
        if (denied !== '') return denied;
        const id = String(args?.doc_id ?? '').trim();
        if (id === '') throw new Error('forget 需要 doc_id');
        const owner = (requestedScope === 'shared' ? [sharedProfile, sessionProfile] : [sessionProfile, sharedProfile])
          .filter(Boolean)
          .find((/** @type {any} */ candidate) => candidate.get(id) !== null);
        const row = owner?.get(id);
        if (!owner || !row || !owner.forget(id)) throw new Error(`用户层没有条目 ${id}`);
        const deletedScope = owner === sharedProfile ? 'shared' : row.visibility === 'viewers' ? 'viewers' : 'session';
        return `已删除用户层条目 ${id}（${scopeLabel(deletedScope)} user/profile.json）。`;
      }

      throw new Error(`未知 action：${action}`);
    },
  };
}
