/**
 * Static schema for the aim_memory tool. Kept separate from the action
 * dispatcher so parameters can evolve without touching execution wiring.
 */
import { CATEGORIES, KINDS, RISKS, VERIFIES } from './memory-constants.js';
import { TEXT_OUTPUT } from './tool-adapter.js';

export const MEMORY_TOOL_SCHEMA = {
  name: 'aim_memory',
  description:
    '项目记忆：stage 记过程、remember/learn 写知识、incident 记事故、status/archive 统计归档；'
    + '关系用 relate/unrelate/concept（默认待确认）。当前用户明确陈述会自动核对，user_stated 可显式覆盖。'
    + '冲突或改数值/URL/开关先问用户，确认后传原 doc_id + confirm=true；不写密钥。'
    + '检索用 aim_search；高级管理见 aim_memory_admin（若启用）。',
  parameters: {
    action: {
      type: 'string',
      required: true,
      enum: ['stage', 'archive', 'remember', 'learn', 'incident', 'status', 'diagnose', 'relate', 'unrelate', 'concept', 'concept_delete', 'relate_discover'],
      description:
        '写知识 remember/learn；过程 stage；事故 incident；关系 relate/unrelate/concept/concept_delete/relate_discover；status/archive/diagnose。',
    },
    scope: {
      type: 'string',
      enum: ['session', 'shared'],
      description: 'session=本对话（默认）；shared=共享层。',
    },
    content: {
      type: 'string',
      description: 'stage：过程记录正文。',
    },
    kind: {
      type: 'string',
      enum: [...KINDS],
      description: 'stage：归档分类，默认 action。',
    },
    source: {
      type: 'string',
      description: 'stage/remember：来源（remember 默认按核对结果）。',
    },
    risk: {
      type: 'string',
      enum: [...RISKS],
      description: 'stage：风险等级，默认 low。',
    },
    verify: {
      type: 'string',
      enum: [...VERIFIES],
      description: 'stage：验证状态，默认 pending。',
    },
    category: {
      type: 'string',
      description:
        'archive：归档分类（' + CATEGORIES.join('/') + '）；remember：知识分类，如 errors_fixes。',
    },
    name: {
      type: 'string',
      description: 'snapshot：快照名；concept：概念名称。',
    },
    state: {
      type: 'object',
      additionalProperties: true,
      description: 'snapshot：要保存的状态对象。',
    },
    snapshot_id: {
      type: 'string',
      description: 'restore：快照 id、名称或前缀。',
    },
    doc_id: {
      type: 'string',
      description: 'remember：已有 doc_id 表示更新；不带 confirm 返回确认，带 confirm=true 覆盖并留 changes 审计。',
    },
    dest: {
      type: 'string',
      description: 'export：exports/ 下的相对路径；拒绝绝对路径、盘符和 ..。',
    },
    types: {
      type: 'array',
      items: { type: 'string', enum: ['knowledge', 'sql', 'rag'] },
      description: 'export：knowledge/sql/rag 多选，默认 knowledge。',
    },
    format: {
      type: 'string',
      enum: ['json', 'markdown'],
      description: 'export knowledge：json（默认）或 markdown。',
    },
    text: {
      type: 'string',
      description: 'remember：一句可复用的知识结论。',
    },
    user_stated: {
      type: 'boolean',
      description: 'remember/learn：默认自动核对当前用户消息；true 强制核对，false 强制模型自述。',
    },
    full: {
      type: 'boolean',
      description: 'index：true=全量重建。',
    },
    apply: {
      type: 'boolean',
      description: 'sweep：移动（默认预演）。',
    },
    force: {
      type: 'boolean',
      description: 'sweep：跳过批量上限。',
    },
    restore: {
      type: 'boolean',
      description: 'sweep：归档移回。',
    },
    items: {
      type: 'array',
      items: { type: 'object', additionalProperties: true },
      description: 'learn：批量知识 [{text, category?, tags?, url?, source?, confidence?, user_stated?}]。',
    },
    title: {
      type: 'string',
      description: 'incident：标题。',
    },
    what_happened: {
      type: 'string',
      description: 'incident：经过。',
    },
    impact: {
      type: 'string',
      description: 'incident：影响。',
    },
    cause: {
      type: 'string',
      description: 'incident：原因。',
    },
    fix: {
      type: 'string',
      description: 'incident：处理。',
    },
    prevention: {
      type: 'string',
      description: 'incident：预防。',
    },
    severity: {
      type: 'string',
      enum: ['low', 'medium', 'high'],
      description: 'incident：严重度，默认 medium。',
    },
    incident_status: {
      type: 'string',
      enum: ['open', 'mitigated', 'resolved'],
      description: 'incident：状态，默认 open。',
    },
    status: {
      type: 'string',
      enum: ['open', 'mitigated', 'resolved'],
      description: 'incident_status 的别名。',
    },
    occurred_at: {
      type: 'string',
      description: 'incident：ISO 时间，默认现在。',
    },
    tags: {
      type: 'array',
      items: { type: 'string' },
      description: 'remember/learn：标签，最多 8 个。',
    },
    url: {
      type: 'string',
      description: 'remember/learn：出处链接。',
    },
    confidence: {
      type: 'number',
      description: 'remember/learn：0~1，默认 0.8。',
    },
    confirm: {
      type: 'boolean',
      description: 'remember/learn：冲突/更新确认；true 才写入或覆盖，必须先问用户。',
    },
    dry_run: {
      type: 'boolean',
      description: 'promote：只预览，不写盘。',
    },
    file: {
      type: 'string',
      description: 'import：完整快照 JSON 文件路径（本机）。',
    },
    strategy: {
      type: 'string',
      enum: ['skip', 'overwrite'],
      description: 'import：已存在条目默认 skip；overwrite 覆盖。',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 200,
      description: 'promote：最多写入条数；relate_discover：最多候选条数，默认 20。',
    },
    from: {
      type: 'string',
      description: 'relate：起点；知识写 doc_id，概念写 concept:名称。',
    },
    to: {
      type: 'string',
      description: 'relate：终点；知识写 doc_id，概念写 concept:名称。',
    },
    relation: {
      type: 'string',
      enum: ['related_to', 'part_of', 'depends_on', 'causes', 'contradicts', 'supersedes', 'example_of', 'sibling_of'],
      description: 'relate：关系类型，默认 related_to；sibling_of/related_to/contradicts 对称。',
    },
    relation_id: {
      type: 'string',
      description: 'unrelate：要删除的关系 id。',
    },
    weight: {
      type: 'number',
      minimum: 0,
      maximum: 1,
      description: 'relate：关系权重 0~1，默认 0.5；只是排序辅助，不是事实置信度。',
    },
    evidence: {
      type: 'array',
      items: { type: 'string' },
      description: 'relate：关系证据，例如共同标签、上下文或链接。',
    },
    aliases: {
      type: 'array',
      items: { type: 'string' },
      description: 'concept：概念别名。',
    },
    description: {
      type: 'string',
      description: 'concept：概念说明。',
    },
    concept_id: {
      type: 'string',
      description: 'concept：已有概念 id（更新时用）。',
    },
    method: {
      type: 'string',
      enum: ['lexical', 'embedding', 'llm'],
      description: 'relate_discover：发现方式，默认 lexical；embedding/llm 会显式调用已配置的外部模型，发送本次范围内的知识文本。',
    },
    min_score: {
      type: 'number',
      minimum: 0,
      maximum: 1,
      description: 'relate_discover：候选最低分，默认按方法决定（词面 0.18、embedding 0.6、llm 不限）。',
    },
  },
  output: TEXT_OUTPUT,
};
