/**
 * `aim_skill`: the local skill library tool.
 *
 * Self-contained: it reads the skill catalog through `skill.js` and the shared
 * memory context, and owns no store state. Kept out of tools.js so the tool file
 * only registers tools instead of also implementing them.
 */

import { capabilityDenied } from './config.js';
import { importSkill, readSkill, removeSkill, scanSkills, searchSkills } from './skill.js';
import { TEXT_OUTPUT } from './tool-adapter.js';
import { memoryContext } from './memory-context.js';

/** One catalog line; the body is never injected, only the directory row. */
const catalogLine = (/** @type {any} */ entry) => `- ${entry.name} — ${entry.description || '（无描述）'}`
  + `${entry.source === 'external' ? '（外部只读）' : ''}`;

/**
 * @param {any} config
 * @param {any} deps
 * @param {any} runtime
 * @returns {any} the model-facing tool definition
 */
export function createSkillTool(config, deps, runtime) {
  return {
    name: 'aim_skill',
    description: '本地技能库：按任务搜 SKILL.md，需时再读；可导入本地目录。默认不注入正文。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['search', 'read', 'list', 'import', 'remove'],
        description: 'search/read/list/import/remove',
      },
      query: {
        type: 'string',
        description: 'search：任务或关键词。',
      },
      name: {
        type: 'string',
        description: 'read/remove：技能名。',
      },
      source: {
        type: 'string',
        description: 'import：目录或 SKILL.md（绝对/相对工作区）。',
      },
      force: {
        type: 'boolean',
        description: 'remove：确认删除。',
      },
    },
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => false,
    /** @param {any} args */
    presentCall: (args) => ({
      card: 'generic',
      title: 'AI for Memory · skill',
      kind: 'search',
      rawInput: args,
    }),
    /** @param {any} args @param {any} exec */
    async execute(args, exec) {
      const action = String(args?.action ?? '').trim();
      const context = memoryContext(config, exec, deps, runtime);
      const workspace = context.workspace ?? deps.workingDirectory ?? '';
      const root = context.root;

      if (action === 'list') {
        const entries = scanSkills(root, config, workspace);
        if (entries.length === 0) {
          return '技能库为空。导入本地技能目录：aim_skill action=import source=<目录>；'
            + '或把额外技能根目录写进 config.skillDirs。';
        }
        const shown = entries.slice(0, 50);
        return [
          `技能库 ${entries.length} 个${entries.length > shown.length ? `（只列前 ${shown.length} 个）` : ''}；正文不会自动注入，按需 read：`,
          ...shown.map(catalogLine),
        ].join('\n');
      }

      if (action === 'search') {
        const query = String(args?.query ?? '').trim();
        if (query === '') throw new Error('search 需要 query');
        const results = searchSkills(root, config, workspace, query, 5);
        if (results.length === 0) {
          const total = scanSkills(root, config, workspace).length;
          return `没有匹配的技能（共 ${total} 个）。可以换关键词，或 aim_skill action=list 看全量。`;
        }
        return [
          `匹配到 ${results.length} 个技能（只返回目录行；需要时再 read 正文）：`,
          ...results.map((row) => `${catalogLine(row.entry)}`),
          '读取：aim_skill action=read name=<技能名>。',
        ].join('\n');
      }

      if (action === 'read') {
        const name = String(args?.name ?? '').trim();
        if (name === '') throw new Error('read 需要 name');
        const skill = readSkill(root, config, workspace, name, { maxChars: config.skillMaxChars ?? 12000 });
        if (!skill) throw new Error(`没有名为 ${name} 的技能；先 aim_skill action=search 或 list`);
        const resources = skill.resources.length === 0
          ? ''
          : `\n\n资源文件（需要时用文件工具读取，均在 ${skill.dir} 下）：\n${skill.resources.map((file) => `- ${file}`).join('\n')}`;
        return [
          `[skill] ${skill.name}${skill.description ? ` — ${skill.description}` : ''}`,
          `来源：${skill.source === 'managed' ? '记忆根 skills/' : '外部只读目录'} · ${skill.file}`,
          '',
          skill.body,
          resources,
        ].join('\n');
      }

      if (action === 'import') {
        const result = importSkill(root, config, workspace, String(args?.source ?? ''), {
          name: typeof args?.name === 'string' ? args.name : undefined,
        });
        if (!result.ok) throw new Error(result.error);
        return `已导入技能 ${result.name}：${result.files} 个文件、${result.bytes} 字节 → ${result.dir}\n`
          + '之后可用 aim_skill action=read name=' + result.name + ' 按需读取；不会自动注入。';
      }

      if (action === 'remove') {
        const denied = capabilityDenied(config, 'forget');
        if (denied !== '') return denied;
        if (args?.force !== true) {
          return 'remove 会删除记忆根 skills/<name>/ 整个目录；确认后传 force=true 再执行。';
        }
        const result = removeSkill(root, config, workspace, String(args?.name ?? ''));
        if (!result.ok) throw new Error(result.error);
        return `已删除技能 ${result.name}（${result.dir}）。`;
      }

      throw new Error(`未知 action：${action}`);
    },
  };
}
