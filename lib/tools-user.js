/**
 * `aim_user`: the seventh (user-facing) layer.
 *
 * Self-contained like aim_skill: it reads the two profiles through the shared
 * context and owns no store state. Kept out of tools.js so the tool file only
 * registers tools.
 */

import { capabilityDenied } from './config.js';
import { sessionKey } from './scopes.js';
import { TEXT_OUTPUT, memoryContext } from './tool-core.js';
import { UserProfile, USER_CATEGORIES, USER_CATEGORY_LABELS, listUserLayer } from './user-profile.js';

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
      '用户层（第七层，面向 AI，与六层准确性记忆分开）：记录偏好、风格、习惯、禁忌、环境、目标，用来调整回答。'
      + '分共享与单对话：scope=session（默认）只影响本对话，shared 跨对话。'
      + 'show/remember/update/forget；写入标为模型推断，不推断性格，不写密钥。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['show', 'remember', 'update', 'forget'],
        description: 'show=列出；remember=写入/合并；update=修正；forget=删除。',
      },
      scope: {
        type: 'string',
        enum: ['session', 'shared'],
        description: 'session=只影响本对话（默认）；shared=跨对话；show 看两半。',
      },
      entries: {
        type: 'array',
        description: 'remember：每条 {text, category?, confidence?}。',
        items: {
          type: 'object',
          properties: {
            text: { type: 'string' },
            category: { type: 'string', enum: [...USER_CATEGORIES] },
            confidence: { type: 'number' },
          },
        },
      },
      doc_id: {
        type: 'string',
        description: 'update/forget：条目 id（u_…），从 show 的输出里拿。',
      },
      text: { type: 'string', description: 'update：新措辞（一句一条，≤300 字）。' },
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
      const sharedProfile = new UserProfile(context.root);
      const sessionId = String(context.sessionId ?? '');
      const sessionProfile = sessionId === ''
        ? null
        : new UserProfile(context.scopes.sessionStore(sessionKey(sessionId) || '').root);
      const requestedScope = args?.scope === 'shared' ? 'shared' : 'session';
      const scopeLabel = (/** @type {'shared'|'session'} */ value) => (value === 'shared' ? '共享' : '本对话');
      const targetProfile = requestedScope === 'shared' || !sessionProfile
        ? sharedProfile
        : sessionProfile;
      const targetScope = requestedScope === 'shared' || !sessionProfile ? 'shared' : 'session';
      const action = String(args?.action ?? '');
      /** @param {any} row */
      const lineOf = (row) => `${row.id} [${scopeLabel(row.scope ?? targetScope)}/${/** @type {Record<string, string>} */ (USER_CATEGORY_LABELS)[row.category] ?? row.category}] ${row.text}`
        + `｜置信度 ${Number(row.confidence).toFixed(2)}`
        + (row.verified ? '｜用户确认' : '｜模型推断（待确认）')
        + (row.status === 'retired' ? '｜已停用' : '')
        + (row.tags?.length ? `｜标签 ${row.tags.join('、')}` : '');

      if (action === 'show') {
        const includeRetired = args?.include_retired === true;
        const limit = Number.isInteger(args?.limit) && args.limit > 0 ? Math.min(args.limit, 200) : 50;
        const scopeFilter = args?.scope === 'shared' || args?.scope === 'session' ? args.scope : '';
        const allRows = listUserLayer(sharedProfile, sessionProfile, { includeRetired, limit });
        const rows = scopeFilter === '' ? allRows : allRows.filter((row) => row.scope === scopeFilter);
        const sharedStats = sharedProfile.stats();
        const sessionStats = sessionProfile?.stats() ?? { count: 0, verified: 0 };
        if (rows.length === 0) {
          return '用户层还是空的。用户明确表达偏好/习惯/禁忌/目标时，用 aim_user action=remember 写入；'
            + 'scope=session 只影响本对话（如角色扮演），scope=shared 是跨对话长期偏好。'
            + '这是给模型看的画像（user/profile.json），是第七层、面向 AI 而不是项目事实，写入前先确认是稳定偏好而不是一次性要求。';
        }
        return [
          `用户层（共享 ${sharedStats.count} 条 / 本对话 ${sessionStats.count} 条；第七层，面向 AI）：`,
          ...rows.map(lineOf),
          '',
          '使用原则：按这些偏好调整表达与做法，但用户当前的要求优先；标注「模型推断（待确认）」的条目不要当成事实。'
            + '「本对话」的条目只在当前对话生效，换对话不应继续沿用。',
        ].join('\n');
      }

      if (action === 'remember') {
        if (!Array.isArray(args?.entries) || args.entries.length === 0) {
          throw new Error('remember 需要 entries 数组（至少一条 {text}）');
        }
        // A model cannot verify its own guess. Every entry written here is
        // pending until the user confirms it in the panel, so a wrong
        // inference can never steer the answer by itself.
        const entries = args.entries.map((/** @type {any} */ row) => ({
          ...row,
          category: row?.category ?? args?.category,
          confidence: row?.confidence ?? args?.confidence,
          verified: false,
        }));
        const result = targetProfile.remember(entries, { source: 'model' });
        if (result.added.length === 0 && result.merged.length === 0) {
          return `没有写入：${result.rejected} 条为空或超长（单条 ≤${300} 字）。`;
        }
        return [
          `用户层已更新（${scopeLabel(targetScope)}）：新增 ${result.added.length} 条，合并 ${result.merged.length} 条`
            + (result.rejected > 0 ? `，拒绝 ${result.rejected} 条` : '') + '。',
          ...result.added.map(lineOf),
          ...result.merged.map((/** @type {any} */ row) => `（合并）${lineOf(row)}`),
          '',
          `这些条目标为模型推断（未确认），只在「${scopeLabel(targetScope)}」生效：不要当成事实；用户可以直接要求修正或删除。`,
        ].join('\n');
      }

      if (action === 'update') {
        const id = String(args?.doc_id ?? '').trim();
        if (id === '') throw new Error('update 需要 doc_id');
        const owner = [targetProfile, targetScope === 'session' ? sharedProfile : sessionProfile]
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
        return `已更新用户层条目（${owner === sharedProfile ? '共享' : '本对话'}）：\n${lineOf({ ...updated, scope: owner === sharedProfile ? 'shared' : 'session' })}`;
      }

      if (action === 'forget') {
        const denied = capabilityDenied(config, 'forget');
        if (denied !== '') return denied;
        const id = String(args?.doc_id ?? '').trim();
        if (id === '') throw new Error('forget 需要 doc_id');
        const owner = [targetProfile, targetScope === 'session' ? sharedProfile : sessionProfile]
          .filter(Boolean)
          .find((/** @type {any} */ candidate) => candidate.get(id) !== null);
        if (!owner || !owner.forget(id)) throw new Error(`用户层没有条目 ${id}`);
        return `已删除用户层条目 ${id}（${owner === sharedProfile ? '共享' : '本对话'} user/profile.json）。`;
      }

      throw new Error(`未知 action：${action}`);
    },
  };
}
