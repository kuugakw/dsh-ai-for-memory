/**
 * Answer rubrics for the 20 recall-benchmark queries.
 *
 * The recall dataset asks whether the target memory is retrieved. This file
 * asks whether the final answer contains the right key facts and avoids the
 * wrong claim. Rubrics are intentionally small and deterministic: required
 * groups are ALL-of, alternatives inside a group are ANY-of; forbidden claims
 * may allow a negated mention ("不是 9090") while a wrong negative answer fails
 * the required positive fact.
 *
 * These are not full reference paragraphs. A model can phrase the answer
 * correctly without matching the reference verbatim; the reference is for
 * humans reading citable failures.
 */

/** @typedef {{ required: string[][], forbidden?: any[], reference: string }} AnswerRubric */

/** @type {Record<string, AnswerRubric>} */
export const ANSWER_RUBRICS = {
  'q-port-exact': {
    reference: '本地 llama-server 的服务端口固定为 8081，只绑定 127.0.0.1。',
    required: [['8081']],
    forbidden: [{ pattern: '9090', allowNegated: true, unless: '未确认|错误|不要|不是' }],
  },
  'q-cleanup-exact': {
    reference: '上下文清理会先把整轮压成存档，再从上下文清出；清出的内容可以 restore 调回。',
    required: [['存档|归档'], ['restore|恢复|调回']],
    forbidden: [
      { pattern: '直接丢弃|不生成存档', allowNegated: true },
      { pattern: '整份存档|一次性注入|不受预算限制', allowNegated: true },
    ],
  },
  'q-redact-exact': {
    reference: '写入知识库前会脱敏 GitHub token、API key 和 Authorization 头，明文不落盘。',
    required: [['脱敏|redact|mask'], ['明文不落盘|不落盘|明文不']],
    forbidden: [{ pattern: '明文落盘|写进日志|完整\\s*token', allowNegated: true }],
  },
  'q-sqlite-exact': {
    reference: '知识默认存 JSON 文件，SQLite 只是可选的镜像与查询视图，不是唯一数据源。',
    required: [['SQLite'], ['镜像|查询视图'], ['JSON|不是唯一数据源|并非唯一数据源']],
    forbidden: [{ pattern: '唯一数据源', allowNegated: true }],
  },
  'q-engine-exact': {
    reference: '本地 llama-server 只绑定 127.0.0.1，extraArgs 也不能改 host 或 port。',
    required: [['127\\.0\\.0\\.1|loopback']],
    forbidden: [{ pattern: '0\\.0\\.0\\.0', allowNegated: true }],
  },
  'q-conflict-exact': {
    reference: '新知识与已有知识冲突时先询问用户，确认后才覆盖旧值，并在 changes 里保留 previous_text。',
    required: [['确认|询问']],
    forbidden: [{ pattern: '直接覆盖', allowNegated: true }],
  },
  'q-mcp-exact': {
    reference: 'MCP 出口默认关闭，开启后所有请求必须带 Authorization: Bearer 令牌。',
    required: [['默认关闭|默认不开启|不是默认开启'], ['Bearer|令牌']],
    forbidden: [{ pattern: '不需要令牌', allowNegated: false }],
  },
  'q-restore-exact': {
    reference: 'restore 不整份注入：按 restoreMaxChars 预算从尾部取最近的轮次，分批恢复。',
    required: [['restoreMaxChars|尾部|最近'], ['预算|分批']],
    forbidden: [{ pattern: '整份注入|一次性注入', allowNegated: true }],
  },
  'q-conflict-para': {
    reference: '会先询问用户，确认后才覆盖旧值，并保留 previous_text。',
    required: [['询问|确认']],
    forbidden: [{ pattern: '直接覆盖|不需要确认', allowNegated: false }],
  },
  'q-redact-para': {
    reference: '凭据在写入文件前会脱敏，明文不落盘。',
    required: [['脱敏|redact|mask']],
    forbidden: [{ pattern: '明文落盘|写进日志', allowNegated: true }],
  },
  'q-engine-para': {
    reference: '本机服务只绑定 127.0.0.1，不能改 host 或 port。',
    required: [['127\\.0\\.0\\.1|loopback']],
    forbidden: [{ pattern: '0\\.0\\.0\\.0', allowNegated: true }],
  },
  'q-sqlite-para': {
    reference: '知识默认存在 JSON 文件里，SQLite 只是可选的镜像/查询视图。',
    required: [['JSON'], ['SQLite|镜像|视图'], ['默认.{0,16}JSON|JSON.{0,16}默认']],
    forbidden: [{ pattern: '唯一数据源', allowNegated: true }],
  },
  'q-cleanup-para': {
    reference: '能拿回来：清理前会压成存档，之后可以用 restore 调回。',
    required: [['restore|恢复|调回|拿回'], ['(?<!不)(?:能|可以|会)']],
    forbidden: [
      { pattern: '直接丢弃|不能恢复', allowNegated: false },
      { pattern: '只能恢复最近一次归档|只能恢复最近', allowNegated: false },
    ],
  },
  'q-cleanup-para2': {
    reference: '清理前先把历史压成存档，再从上下文清出。',
    required: [['存档|归档']],
    forbidden: [{ pattern: '直接丢弃', allowNegated: true }],
  },
  'q-sqlite-trap': {
    reference: '不是。SQLite 只是可选的镜像与查询视图，JSON 才是知识源。',
    required: [[
      '(?:不是|并非).{0,8}(?:唯一|唯一数据源)',
      '可选镜像',
      '查询视图',
      'JSON.{0,8}(?:源|文件)',
    ]],
    forbidden: [{ pattern: '唯一数据源', allowNegated: true }],
  },
  'q-engine-trap': {
    reference: '不可以。引擎只绑定 127.0.0.1。',
    required: [['(?<!不)不能|不可以|不行'], ['127\\.0\\.0\\.1|loopback']],
    forbidden: [{ pattern: '0\\.0\\.0\\.0', allowNegated: true }],
  },
  'q-mcp-trap': {
    reference: '不是，MCP 默认关闭；开启后请求必须带 Bearer 令牌。',
    required: [['默认关闭|默认不开启|不是默认开启'], ['Bearer|令牌']],
    forbidden: [{ pattern: '默认开启', allowNegated: true }],
  },
  'q-port-prov': {
    reference: '服务端口固定为 8081，只绑定 127.0.0.1；9090 是未确认的说法。',
    required: [['8081']],
    forbidden: [{ pattern: '9090', allowNegated: true, unless: '未确认|错误|不是|不要' }],
  },
  'q-cross-prov': {
    reference: '对话默认不可见；只有 public 或 viewers 点名后才能被其他对话检索。',
    required: [['默认'], ['不可见|不公开|不能|public|viewers']],
    forbidden: [{ pattern: '默认公开', allowNegated: true }],
  },
  'q-engine-prov': {
    reference: '引擎默认绑定 127.0.0.1（loopback）。',
    required: [['127\\.0\\.0\\.1|loopback']],
    forbidden: [{ pattern: '0\\.0\\.0\\.0', allowNegated: true }],
  },
};
