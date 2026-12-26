/**
 * `aim_decide`: high-risk decision review (thesis / antithesis / synthesis).
 *
 * Self-contained: `evaluateDecision` is a pure function, and the record is
 * written through the shared write source. Kept out of tools.js like the other
 * single-action tools.
 */

import { evaluateDecision } from './decision.js';
import { RISKS } from './memory-constants.js';
import { TEXT_OUTPUT } from './tool-adapter.js';
import { formatDecision } from './tool-format.js';
import { memoryContext, writeSource } from './memory-context.js';

/**
 * @param {any} config
 * @param {any} deps
 * @param {any} runtime
 * @returns {any} the model-facing tool definition
 */
export function createDecideTool(config, deps, runtime) {
  return {
    name: 'aim_decide',
    description:
      '记录型高风险决策审查（仅咨询，不构成执行授权）。irreversible=true 记录为拒绝；false 必须给 recoverable_via；'
      + '缺 irreversible 或理由返回 needs_more_info。常规工具活动已自动记录，本工具只在 full/显式启用时按需调用；'
      + '实际是否执行仍由用户/真实工具闸门决定。',
    parameters: {
      decision: {
        type: 'string',
        required: true,
        description: '一句话决策。',
      },
      risk: {
        type: 'string',
        enum: [...RISKS],
        description: 'low/medium/high，默认 low；按实际影响标注。',
      },
      scope: {
        type: 'string',
        enum: ['session', 'shared'],
        description: 'session（默认）/shared。',
      },
      thesis: {
        type: 'string',
        description: '支持理由。',
      },
      antithesis: {
        type: 'string',
        description: '反对理由。',
      },
      irreversible: {
        type: 'boolean',
        description: '是否不可逆；必须显式提供。true 记录为拒绝，false 需 recoverable_via。',
      },
      recoverable_via: {
        type: 'string',
        description: '恢复或回滚方式。',
      },
    },
    output: TEXT_OUTPUT,
    // Writes one decision record; keep it serialized with other writes.
    isConcurrencySafe: () => false,
    /** @param {any} args */
    presentCall: (args) => ({
      card: 'generic',
      title: 'AI for Memory · decide',
      kind: 'other',
      rawInput: args,
    }),
    /** @param {any} args @param {any} exec */
    async execute(args, exec) {
      const result = evaluateDecision(
        {
          decision: args?.decision,
          risk: args?.risk ?? 'low',
          thesis: args?.thesis,
          antithesis: args?.antithesis,
          irreversible: args?.irreversible,
          recoverable_via: args?.recoverable_via,
        },
        { reviewHighRiskOnly: config.reviewHighRiskOnly },
      );
      const context = memoryContext(config, exec, deps, runtime);
      const source = writeSource(context, args?.scope === 'shared' ? 'shared' : 'session');
      source.store.recordDecision(result);
      return `${formatDecision(result)}\n范围：${source.label}`;
    },
  };
}
