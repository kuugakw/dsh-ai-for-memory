// @ts-check
import { errorMessage } from './util.js';
/**
 * Query routing over the knowledge base (JSON → SQL / RAG).
 *
 * The knowledge base has three views of one corpus:
 * - **JSON** files are the base material; every fact is written there first.
 * - **RAG** is a derived vector index (`lib/rag.js`) for fuzzy, open questions.
 * - **SQL** is a derived, queryable view (`lib/knowledge-sqlite.js`) for metrics,
 *   aggregation, exact ids and counts.
 *
 * This module adds the dispatch layer between them. A question is classified by
 * deterministic rules (no generative call, so it works offline and cannot invent
 * SQL), and metric/aggregation questions are translated into a small set of
 * read-only SQL queries. Translation never mutates data: raw SQL is accepted
 * only when it is a single `SELECT`/`WITH` statement.
 *
 * `runSqlRoute` builds an in-memory SQLite database from the JSON documents of
 * the requested range on every call. That keeps JSON the single source of truth
 * while still giving the routing layer real SQL semantics (GROUP BY, ORDER BY,
 * COUNT, LIKE). If `node:sqlite` is unavailable, the caller falls back to RAG or
 * local BM25.
 */

import { randomBytes } from 'node:crypto';
import { KNOWLEDGE_CATEGORIES } from './knowledge.js';

const SQL_MAX_ROWS = 50;
// A raw SELECT can return blobs/strings far larger than a normal document. The
// row count alone does not bound memory: 50 rows of 32 MiB is 1.6 GiB, and the
// SQLite driver materializes each row before we can inspect it.
const SQL_MAX_ROW_BYTES = 2 * 1024 * 1024;
const SQL_MAX_RESULT_BYTES = 16 * 1024 * 1024;
// Functions that can return a value larger than their inputs, or aggregate an
// unbounded number of rows. `substr` is deliberately not here: it only slices
// its input, so its output cannot exceed a value that is already bounded.
const FORBIDDEN_SQL_FUNCTIONS = new Set([
  'printf',
  'format',
  'hex',
  'quote',
  'json_quote',
  'replace',
  'concat',
  'concat_ws',
  'group_concat',
  'string_agg',
  'json_group_array',
  'json_group_object',
  'jsonb_group_array',
  'jsonb_group_object',
  // Extension loading and file I/O are off by default in node:sqlite, but a
  // future runtime flag (allowExtension / enableLoadExtension) would turn these
  // into arbitrary native code execution or file reads. They have no place in a
  // knowledge query, so deny them by name regardless of the runtime defaults.
  'load_extension',
  'readfile',
  'writefile',
  'edit',
  'fts3_tokenizer',
  'fts5_tokenizer',
]);

/** Chinese names users may type for the eight stored categories. */
const CATEGORY_ALIASES = Object.freeze({
  project_facts: ['项目事实', '项目'],
  ui_facts: ['界面事实', '界面', 'ui'],
  errors_fixes: ['错误修复', '错误', '报错'],
  decisions_reasoning: ['决策理由', '决策'],
  tools_apis: ['工具接口', '工具', 'api'],
  workflow_rules: ['工作流规则', '工作流', '规则'],
  external_sources: ['外部来源', '网页'],
  open_questions: ['未决问题', '问题'],
  incidents: ['事故', '事故记录'],
});

const METRIC_RE = /(多少|几条|几篇|几个|数量|总数|统计|分布|占比|排行|排名|平均|最高|最低|最多|最少|top\s*\d+|(?:最近|最新)\s*([0-9]+|[一二两三四五六七八九十百]+|几|多少)?\s*(条|篇|个)?|按\s*(分类|来源|标签)|各\s*(分类|来源|标签)|每\s*(个)?\s*(分类|来源|标签))/i;
const OPEN_RE = /(怎么|如何|为什么|什么|哪些|介绍|解释|总结|整理|相关|有关|关于|类似|经验|方案|原因|区别|对比|建议|怎么用|怎么改|有没有)/;
/**
 * Open markers that make a question a 追问 even when a dimension word appears.
 *
 * 哪些/什么 are excluded on purpose: "标签有哪些 / 分类是什么" is a pure dimension
 * question that the GROUP BY answers, while "标签是怎么用的" is not.
 */
const OPEN_STRONG_RE = /(怎么|如何|为什么|介绍|解释|总结|整理|相关|有关|关于|类似|经验|方案|原因|区别|对比|建议|有没有)/;
const ID_RE = /\bk_[0-9a-z]{4,}\b/i;
const RAW_SQL_RE = /^\s*(select|with)\b/i;

/** "最近 3 条" in Arabic or Chinese numerals; shared by routing and translation. */
const RECENT_RE = /(?:最近|最新)\s*(?:的)?\s*(?:有)?\s*([0-9]+|[一二两三四五六七八九十百]+|几|多少)?\s*(?:条|篇|个|项)?/;
/** The routing guard only needs to know a count/unit is present. */
const RECENT_COUNT_RE = /(?:最近|最新)\s*(?:的)?\s*(?:有)?\s*(?:[0-9]+|[一二两三四五六七八九十百]+|几|多少)?\s*(?:条|篇|个|项)/;

const CN_DIGITS = Object.freeze({
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4,
  五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
});

/**
 * Parse a count token written in Arabic or Chinese numerals.
 *
 * Returns 0 for "no specific count" (`几`, `多少`, missing). Routing and SQL
 * translation must share this: `最近三条` used to route to vector while
 * `最近3条` routed to SQL, and the Chinese form silently fell back to 10 rows.
 *
 * @param {any} token
 * @returns {number}
 */
export function parseCountToken(token) {
  const text = String(token ?? '').trim();
  if (text === '') return 0;
  if (/^\d+$/.test(text)) {
    const value = Number.parseInt(text, 10);
    return Number.isInteger(value) && value > 0 ? value : 0;
  }
  let total = 0;
  let current = 0;
  for (const ch of text) {
    if (ch === '十') {
      total += (current === 0 ? 1 : current) * 10;
      current = 0;
      continue;
    }
    if (ch === '百') {
      total += (current === 0 ? 1 : current) * 100;
      current = 0;
      continue;
    }
    const digit = CN_DIGITS[/** @type {keyof typeof CN_DIGITS} */ (ch)];
    if (digit === undefined) return 0;
    current = digit;
  }
  total += current;
  return total > 0 ? total : 0;
}

/** Question words that sit where a tag name would be ("按标签统计"). */
const TAG_QUESTION_WORDS = /^(?:统计|数量|总数|总数|分布|占比|排行|排名|列表|汇总|明细|清单|有多少|几个|几条|情况)$/;

/**
 * Nouns that name a document's *payload*, not the corpus.
 *
 * "错误修复有几个步骤" counts the steps of one fix, and "数据库端口有几个类型"
 * asks about the port's types. Both used to become a confident COUNT(*) or
 * GROUP BY over the whole corpus because a category word or a 类型 word was
 * present. The guarding rules below share this list.
 */
const CONTENT_NOUNS = '步骤|原因|参数|字段|方法|方案|功能|文件|链接|端口|配置|注意点|注意事项|坑|问题|场景|策略|建议|命令|接口|权限|限制|依赖|组件|模块|页面|按钮|案例|细节|要点|条件|流程|区别|优缺点|格式';

/**
 * The head names the corpus itself when it ends with one of these.
 *
 * Kept for reference: `classifierScopeOk` now decides corpus scope, and it also
 * has to strip a trailing corpus noun ("错误修复的文档") before judging the
 * classifier, so the plain "ends with a corpus word" test is too permissive.
 */
// const CORPUS_HEAD_RE = /(?:知识库|记忆库|知识|记忆|记录|条目|文档|语料库|数据库|action_logs)$/;

/** Every word that can name a stored category (ids first, then aliases). */
const CATEGORY_WORDS = Object.freeze([...new Set([
  ...KNOWLEDGE_CATEGORIES,
  ...Object.values(CATEGORY_ALIASES).flat(),
])].sort((left, right) => right.length - left.length));

/**
 * Remove every category name from a phrase, so what remains is the topic.
 * @param {any} text
 */
function stripCategoryWords(text) {
  let out = String(text ?? '');
  for (const word of CATEGORY_WORDS) out = out.split(word).join(' ');
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Category mentions in a phrase, longest alias first and without overlaps.
 *
 * "错误修复" must win over its 错误 prefix, otherwise one phrase reports two
 * classifiers. @param {any} text
 * @returns {Array<{start: number, end: number, word: string}>}
 */
function categoryMentions(text) {
  const source = String(text ?? '');
  /** @type {Array<{start: number, end: number, word: string}>} */
  const taken = [];
  for (const word of CATEGORY_WORDS) {
    if (word === '') continue;
    let from = 0;
    for (;;) {
      const index = source.indexOf(word, from);
      if (index < 0) break;
      const end = index + word.length;
      if (!taken.some((mention) => index < mention.end && end > mention.start)) {
        taken.push({ start: index, end, word });
      }
      from = index + 1;
    }
  }
  return taken.sort((left, right) => left.start - right.start);
}

/** Words that may surround a classifier without naming a topic. */
const COUNT_GRAMMAR_RE = /(?:一共|总共|共|这些|所有|全部|我们|当前|本项目|本|关于|有关|相关|统计|列出|列举|显示|查看|给我|帮我|请|按|各|每个|每类|标签|分类|来源|里|中|内|上|下|的|是|为|和|与|：|:|\s)+/g;

/** A head made only of these words counts the corpus itself. */
const COUNT_CORPUS_ROOT_RE = /^(?:知识库|记忆库|知识|记忆|记录|条目|文档|语料库|数据库|库|action_logs)$/;

/**
 * Nouns that turn a dimension mention into a conceptual question.
 *
 * "标签有什么用途 / 按标签分组的意义 / 分类的使用规范" are questions about how
 * the dimension works, not requests for its distribution. 类型/种类/分类 stay out
 * on purpose: "分类有哪些类型" is still the value list.
 */
const CONCEPT_NOUN_RE = /(?:用途|作用|意义|好处|优势|缺点|目的|价值|原则|规范|约定|习惯|用法|区别|场景|边界|特点|特性|性质|定义|概念|技巧|经验|注意事项|要点|细节|建议|方法|流程|规则|限制|依赖|口径|维度)/;

/** Words after 标签 that name the operation, not a tag. */
const TAG_OPERATION_WORDS = /^(?:分组|统计|分布|排序|排名|过滤|筛选|归类|汇总|计数|明细|占比|分类|来源|类型|种类|维度|列表|清单)$/;

/** Qualifiers before the name: "所有/包含/关于…端口冲突" is the tag 端口冲突. */
const TAG_LEADING_QUALIFIER_RE = /^(?:所有|全部|任何|每个|各个|一些|这些|那些|分别|主要|一般|通常|包含|含有|带有|带|匹配|关于|有关|相关|以及|和|与|及|名叫|叫|名为|名称为|名字是|名是|名|是|为)+/;

/** Suffix words after the name: "端口冲突相关文档 / 端口冲突等的记录". */
const TAG_TRAILING_QUALIFIER_RE = /(?:相关|有关|之类|这一类|这类|那些|这些|一些|等等|等|以及|和|与|及|的)\s*(?:文档|记录|条目|知识|记忆|内容|数据|结果|事实)?$/;

/**
 * Whether a count question's head names only the classifier being counted.
 *
 * "错误修复的问题有几个" and "工具的问题有几个" are questions about content —
 * once every category word is removed the head is empty, which used to read as
 * "count the corpus". The head may only carry ONE classifier, and it must sit at
 * the front with nothing but grammar around it: "错误修复的文档" counts one
 * category, "端口冲突修复的文档" and "错误修复的问题" fall back to retrieval.
 *
 * @param {string} head
 * @param {string} tag
 */
function classifierScopeOk(head, tag) {
  let core = String(head ?? '').trim();
  // A trailing corpus noun is the thing being counted, not part of the topic.
  core = core.replace(/(?:的)?\s*(?:文档|记录|条目|知识|记忆|内容|数据|结果|事实|action_logs)\s*$/, '');
  core = core.replace(/[的里中内上下\s]+$/g, '').trim();
  if (tag !== '') {
    const stripped = core.split(tag).join(' ');
    if (categoryMentions(stripped).length === 0 && stripped.replace(COUNT_GRAMMAR_RE, '') === '') return true;
  }
  const mentions = categoryMentions(core);
  if (mentions.length === 0) {
    const rest = core.replace(COUNT_GRAMMAR_RE, '');
    return rest === '' || COUNT_CORPUS_ROOT_RE.test(rest);
  }
  if (mentions.length > 1) return false;
  const [mention] = mentions;
  const before = core.slice(0, mention.start).replace(COUNT_GRAMMAR_RE, '');
  const after = core.slice(mention.end).replace(COUNT_GRAMMAR_RE, '');
  return before === '' && after === '';
}

/**
 * The tag name mentioned after 标签, or `''`.
 *
 * "按标签统计 / 各标签数量 / 标签分布" contain 标签 but not a tag: the word
 * after it is the question itself. Treating it as a tag produced
 * `tags LIKE '%统计%'` and a confident zero.
 *
 * The name has no delimiter in "标签项目事实有多少条", so the captured run is cut
 * at the first grammar word ("的/是/多少/哪些…"), which is what turns
 * "标签为端口冲突的有几条" into 端口冲突 instead of 端口冲突的. A name that is
 * nothing but question words is not a tag at all.
 *
 * @param {any} query
 * @returns {string}
 */
export function tagFilterOf(query) {
  const q = String(query ?? '');
  // 标签页 / 标签栏 / 标签云 are UI nouns ("the tab bar has N items"), not a tag.
  if (/标签\s*(?:页|栏|云|组|区)/.test(q)) return '';
  const match = q.match(/标签\s*(?:(?:分别|主要|一般|通常|大致|大约|都|各)\s*)?(?:为|是|：|:|叫|名为|名称为|名字是|名是)?\s*([\w\-.\u4e00-\u9fff]+)/);
  if (!match) return '';
  // Grammar/question words that can only be the end of the name, never part of
  // it: "端口冲突的有几条" → 端口冲突, "有哪些" → 有.
  const cut = /(?:的|多少|几条|几篇|几个|几项|几种|哪些|什么|怎么|如何|吗|呢|是|有哪|都|一共|总共|列出|列举|列出来)/;
  let tag = String(match[1]).split(cut)[0];
  tag = tag.replace(/^[的\s]+/, '').replace(/[的\s]+$/, '').replace(/[有是]+$/, '').trim();
  // Qualifiers and suffix words are not part of the name: "标签为所有端口冲突"
  // used to look for the literal 所有端口冲突, and "标签为端口冲突相关文档" for a
  // phrase no tag contains. Both returned a confident zero.
  while (TAG_LEADING_QUALIFIER_RE.test(tag) || TAG_TRAILING_QUALIFIER_RE.test(tag)) {
    tag = tag.replace(TAG_LEADING_QUALIFIER_RE, '').replace(TAG_TRAILING_QUALIFIER_RE, '').trim();
  }
  if (tag === '' || tag === '标签' || TAG_QUESTION_WORDS.test(tag)) return '';
  // Words that describe the operation, not a tag name: "按标签分组" used to
  // become `tags LIKE '%分组%'`, a confident zero.
  if (TAG_OPERATION_WORDS.test(tag)) return '';
  // A name made only of question words ("数量统计", "多少个") is not a tag.
  if (/^(?:标签|数量|总数|统计|分布|占比|排行|排名|列表|汇总|明细|清单|情况|多少|几|哪些|什么|哪个|有|是|为)+$/.test(tag)) return '';
  return tag;
}

/**
 * Exact tag membership.
 *
 * `tags LIKE '%端口冲突%'` also matched 端口冲突修复 and 旧端口冲突, and `%部署%`
 * matched 部署记录: a filter that over-matches answers a different question.
 * Tags are a JSON array, so membership is a `json_each` lookup (the one relation
 * `isSafeSelect` allows besides knowledge_docs).
 */
const TAG_MATCH_SQL = 'EXISTS (SELECT 1 FROM json_each(knowledge_docs.tags) WHERE json_each.value = ?)';

/**
 * The source named after 来源/来自, or `''`.
 *
 * @param {any} query
 * @returns {string}
 */
export function sourceFilterOf(query) {
  const q = String(query ?? '');
  const match = q.match(/(?:来源|来自)\s*(?:为|是|：|:|叫|名为)?\s*([\w\-.\u4e00-\u9fff]+)/);
  if (!match) return '';
  const cut = /(?:的|多少|几条|几篇|几个|几项|哪些|什么|怎么|如何|吗|呢|是|有哪|都|一共|总共|列出|列举|列出来|按|各|标签|分类)/;
  let source = String(match[1]).split(cut)[0].trim();
  source = source.replace(/^[的\s]+/, '').replace(/[的\s]+$/, '').trim();
  if (source === '' || /^(?:来源|外部|本地|哪|哪些|什么|哪些来源)$/.test(source)) return '';
  return source;
}

/**
 * Every filter that narrows a count or a distribution.
 *
 * A distribution used to accept only a category scope, so "标签为端口冲突 按分类
 * 统计" and "来源为网页 按标签统计" ignored the filter they named. The scope is
 * now shared by the group, top, recent and count plans.
 *
 * @param {any} query
 * @returns {{category: string|null, tag: string, source: string}}
 */
function scopeOf(query) {
  const q = String(query ?? '');
  const tag = tagFilterOf(q);
  const source = sourceFilterOf(q);
  // The alias inside the tag/source name is part of that filter, not a category:
  // "标签项目事实有多少条" must not also add category = project_facts.
  let rest = q;
  if (tag !== '') rest = rest.split(tag).join(' ');
  if (source !== '') rest = rest.split(source).join(' ');
  return {
    category: categoryOf(rest),
    tag,
    source,
  };
}

/**
 * WHERE fragments for a scope. The grouping column itself is skipped: a
 * "按标签" distribution is not scoped by a tag.
 *
 * @param {{category?: string|null, tag?: string, source?: string}} scope
 * @param {{category?: boolean, tag?: boolean, source?: boolean}} [skip]
 */
function scopeConditions(scope, skip = {}) {
  const where = [];
  const params = [];
  if (scope.category && !skip.category) { where.push('category = ?'); params.push(scope.category); }
  if (scope.tag && !skip.tag) { where.push(TAG_MATCH_SQL); params.push(scope.tag); }
  if (scope.source && !skip.source) { where.push('source = ?'); params.push(scope.source); }
  return { where, params };
}

/**
 * Human-readable scope suffix for a plan explanation.
 *
 * @param {{category?: string|null, tag?: string, source?: string}} scope
 * @param {{category?: boolean, tag?: boolean, source?: boolean}} [skip]
 */
function describeScope(scope, skip = {}) {
  const parts = [];
  if (scope.category && !skip.category) parts.push(`分类 ${scope.category}`);
  if (scope.tag && !skip.tag) parts.push(`标签「${scope.tag}」`);
  if (scope.source && !skip.source) parts.push(`来源 ${scope.source}`);
  return parts.length > 0 ? `（限${parts.join('、')}）` : '';
}

/**
 * The column a "by X" question groups by, or `''`.
 *
 * Tags need their own SQL shape (`json_each`), so the caller gets a target
 * instead of a column name.
 *
 * @param {any} query
 * @returns {'category'|'source'|'tag'|''}
 */
export function groupByTarget(query) {
  const q = String(query ?? '');
  // The grouping word is the one the question asks to group by, not the first
  // dimension word that appears: "标签为端口冲突 按分类统计" groups by category
  // and scopes by the tag, but 标签 used to win and the plan degraded to a count.
  const match = q.match(/(?:按|各|每个|每类|所有)\s*(标签|分类|来源|类型|种类)/)
    ?? q.match(/(标签|分类|来源|类型|种类)\s*(?:的)?\s*(?:分布|统计|数量|总数|占比|排行|排名|计数|汇总|明细)/)
    ?? q.match(/(?:有哪些|有什么|列出|列举|都有什么|列出来)\s*(标签|分类|来源|类型|种类)/)
    // Verb before the dimension: "错误修复里包含哪些标签 / 包括哪些标签" asks the
    // same question as "有哪些标签", but the verb sits first so it used to fall
    // through to retrieval while "包含哪几个标签" grouped.
    ?? q.match(/(?:包含|包括|含有|带有|带了|有|是)\s*(?:哪些|什么|哪几种|哪几个|几种|几类|几个)\s*(标签|分类|来源|类型|种类)/)
    // "标签是什么 / 分类包括哪些 / 标签都列一下" name the dimension first. Adverbs
    // between the dimension and the verb are common: "标签分别有哪些 / 标签主要有哪些".
    ?? q.match(/(标签|分类|来源|类型|种类)\s*(?:都|一共|总共|全部|全|分别|主要|一般|通常|大致|大约)?\s*(?:有|是|包括|包含|列出来|列出|列举|列一下|有哪些|有什么|是什么)\s*(?:哪些|什么|哪几种|哪几类|几种|几类|多少个|几个|多少种)?/)
    ?? q.match(/(?:多少|几)\s*(?:种|类|个)?\s*(标签|分类|来源|类型|种类)/);
  if (!match) return '';
  const raw = match[1];
  const target = raw === '标签' ? 'tag' : (raw === '来源' ? 'source' : 'category');
  // "错误修复里最多的标签是什么" wants the single maximum, which the top branch
  // builds; a full distribution sorted by count is a different answer.
  if (/(最多|最少)/.test(q)) return '';
  // "按标签 项目事实 统计" names a concrete tag: that is a filtered count, not a
  // distribution over every tag. Only a question word after 标签 asks to group.
  if (target === 'tag' && tagFilterOf(q) !== '') return '';
  if (!groupScopeOk(q, target)) return '';
  return target;
}

/**
 * Whether a group/top question is about the corpus dimension or about content.
 *
 * "外部来源有几个链接" asks which links exist inside the sources, and "数据库端口
 * 有几个类型" counts the port's types; both used to be answered with a global
 * GROUP BY. A content noun right after the target, or a head that names content
 * instead of the corpus, rejects the plan so the caller falls back to retrieval.
 *
 * @param {any} query
 * @param {'category'|'source'|'tag'} target
 */
function groupScopeOk(query, target) {
  const q = String(query ?? '');
  const word = target === 'tag' ? '标签' : (target === 'category' ? '(?:分类|类型|种类)' : '来源');
  const re = new RegExp(word);
  const index = q.search(re);
  if (index < 0) return false;
  const rest = q.slice(index).replace(re, '');
  // A content noun right after the target (with at most a metric word between)
  // means the question is about the documents' payload: "外部来源有几个链接"
  // asks which links the sources contain, not how many sources exist.
  if (new RegExp(`^\\s*(?:有|是|的|里|中|内|下|上|多少|几|个|条|种|类|项|一些|这些)*\\s*(?:${CONTENT_NOUNS})`).test(rest)) return false;
  // A concept noun anywhere after the dimension word means the question is about
  // how the dimension works ("标签有什么用途", "按标签分组的意义"), not about its
  // distribution; answering with GROUP BY would be a different question.
  if (CONCEPT_NOUN_RE.test(rest)) return false;
  if (target === 'category') {
    // What sits before the 类型/种类 word must name the corpus, or be only a
    // "按/各/哪个" marker: "知识库有几个分类" passes, "数据库端口有几个类型" does not.
    let before = q.slice(0, index)
      .replace(/[0-9一二两三四五六七八九十百]+\s*(?:种|类|个|条|篇|项)?/g, '')
      .replace(/(?:多少|几)\s*(?:种|类|个|条|篇|项)?/g, '')
      .replace(/(?:按|各|每个|每类|所有|哪个|哪些|什么|那|这|有|是|的|里|中|内|下)/g, '')
      .replace(/\s+/g, '')
      .trim();
    // A scope filter is not part of the head: "标签为端口冲突 按分类统计" names the
    // tag to narrow the distribution, and "来源为网页 按分类统计" names a source.
    const scope = scopeOf(q);
    if (scope.tag !== '') before = before.split(scope.tag).join(' ');
    if (scope.source !== '') before = before.split(scope.source).join(' ');
    before = before.trim();
    // Only a single leading classifier may qualify the dimension: "工具的问题 按
    // 分类分布" is a question about content, and the topic used to disappear
    // because removing every category word left an empty head.
    if (before !== '' && !classifierScopeOk(before, '')) return false;
  }
  return true;
}

/**
 * Decide whether a count question counts the corpus.
 *
 * The tail after the count word must be empty or a corpus unit, and the head —
 * with every category/tag name removed — must be empty or end in a corpus noun.
 * Both checks apply even when a category or tag was recognised: "错误修复有几个
 * 步骤" counts the steps of one fix, not the errors_fixes category, and a
 * confident COUNT(*) is worse than falling back to retrieval.
 *
 * @param {any} query
 * @returns {{ok: boolean, head: string, tail: string} | null} null when the
 *   query has no count word at all.
 */
function countGuard(query) {
  const q = String(query ?? '');
  const match = q.match(/^(.*?)(?:一共|总共|共)?\s*(?:有|是)?\s*(?:多少|几条|几篇|几个|几项|数量|总数|总计)(.*)$/);
  if (!match) return null;
  // Only the first clause matters: "错误修复有多少条，相关文档有哪些" asks two
  // questions, and the trailing one must not invalidate the count.
  const tail = String(match[2] ?? '').split(/[，,。.；;！!？?]/)[0]
    .replace(/^(?:\s|[呢啊吧])+/, '')
    .replace(/^(?:条|篇|个|项)/, '')
    .trim();
  const head = String(match[1] ?? '')
    .replace(/(?:里|中|内|上|下|这些|所有|我们|当前|本项目|本)?[的]?\s*$/, '')
    .trim();
  const tailOk = tail === ''
    || /^(?:条|篇|个|项|记录|条目|文档|知识|记忆|内容|数据|结果|事实|action_logs)$/.test(tail);
  const tag = tagFilterOf(q);
  const corpus = classifierScopeOk(head, tag) || RECENT_COUNT_RE.test(q);
  return { ok: tailOk && corpus, head, tail };
}


/** Map a Chinese category mention to its stored id, or `null`. @param {any} text */
export function categoryOf(text) {
  const value = String(text ?? '');
  // The keyword channel stores knowledge categories, not archive categories:
  // `workflow_rules`/`tools_apis` are real ids here while `action_logs` is not.
  for (const category of KNOWLEDGE_CATEGORIES) {
    if (value.includes(category)) return category;
  }
  for (const [category, aliases] of Object.entries(CATEGORY_ALIASES)) {
    if (aliases.some((alias) => value.includes(alias))) return category;
  }
  return null;
}

/**
 * Classify one natural-language question.
 *
 * @returns {{ route: 'sql'|'vector'|'hybrid', intent: string, reason: string }}
 * @param {any} query
 */
export function routeKnowledgeQuery(query) {
  const q = String(query ?? '').trim();
  if (q === '') return { route: 'vector', intent: 'empty', reason: '空问题' };
  if (RAW_SQL_RE.test(q)) return { route: 'sql', intent: 'raw-sql', reason: '显式 SQL' };
  if (ID_RE.test(q)) return { route: 'sql', intent: 'exact-id', reason: '精确 doc_id' };
  const metric = METRIC_RE.test(q)
    // "最近" alone is a time word, not a metric: "最近端口冲突" must not be
    // turned into a list of recent documents. Require a count/unit or an
    // explicit object (最近 3 条 / 最近的知识).
    && !(/最近/.test(q)
      && !RECENT_COUNT_RE.test(q)
      && !/(?:最近|最新)的?(?:知识|记录|条目|文档)/.test(q));
  const open = OPEN_RE.test(q);
  // A metric word alone is not enough to promise SQL. If the deterministic
  // translator has no plan, route to the vector channel instead of answering a
  // fluent but unrelated aggregate ("哪个方案最多坑" -> workflow_rules=42).
  const planned = metric ? translateToSql(q) : null;
  if (planned && planned.confidence < 0.7) {
    return { route: 'vector', intent: 'low-confidence-sql', reason: 'SQL 映射置信度不足，改用检索' };
  }
  // "标签有哪些 / 分类是什么" carries no metric word but is a pure dimension
  // question; the GROUP BY is the only plan that can answer it, so route to SQL
  // unless the question is also open-ended ("标签是怎么用的" would be a 追问).
  if (!metric && !OPEN_STRONG_RE.test(q)) {
    const dimension = translateToSql(q);
    if (dimension && dimension.kind === 'group') {
      return { route: 'sql', intent: 'dimension', reason: '维度分布（分类/标签/来源）' };
    }
  }
  if (metric && open) {
    if (!planned) return { route: 'vector', intent: 'metric-unplanned', reason: '有指标词，但没有稳定的 SQL 计划' };
    return { route: 'hybrid', intent: 'metric+open', reason: '指标 + 开放描述：SQL 出事实、向量补上下文' };
  }
  if (metric) {
    if (!planned) return { route: 'vector', intent: 'metric-unplanned', reason: '有指标词，但没有稳定的 SQL 计划' };
    return { route: 'sql', intent: 'metric', reason: '指标/聚合/精确统计' };
  }
  return { route: 'vector', intent: 'open', reason: '开放文档类问题' };
}

/**
 * What a "recent N" request is about, when it did not say 标签.
 *
 * "最近 5 条端口冲突记录" has no explicit marker, yet dropping 端口冲突 returned
 * the globally newest rows — a different question. The leftover phrase is used
 * as a `tags OR text` filter; a wrong guess returns zero rows, and the caller
 * then falls back to retrieval, so it can narrow but never fabricate.
 *
 * The subject is returned even when it is long: the caller decides whether it is
 * a usable filter or a reason to fall back. Truncating it at 24 characters here
 * silently degraded "最近5条关于…的记录" to "newest rows in the whole corpus".
 *
 * @param {any} query
 * @returns {string}
 */
export function recentSubjectOf(query) {
  const stripped = String(query ?? '')
    .replace(/最近|最新|近(?=\s*[0-9一二两三四五六七八九十百])|列出|列一下|显示|查看|给我|帮我|请|有哪些|哪些|哪几条|几条|几篇|几个|几项|多少|关于|有关|相关|以及|和|与|及|在|对|把|记录|条目|文档|知识|内容|资料|全部|所有|的|了|呢|吧|条|篇|个|项|[0-9]+|[一二两三四五六七八九十百]+/g, ' ')
    .replace(/[，。！？、,.!?：:；;\s]+/g, ' ')
    .trim();
  return stripped;
}

/** Translate one question into a read-only SQL plan, or `null` when unsure. @param {any} query */
export function translateToSql(query) {
  const q = String(query ?? '').trim();
  if (q === '') return null;

  if (RAW_SQL_RE.test(q)) {
    if (!isSafeSelect(q)) return null;
    const body = q.replace(/;\s*$/, '').trim();
    // Always wrap: the driver stops iterating after SQL_MAX_ROWS, but a raw
    // SELECT with no LIMIT can still make SQLite compute/sort the full result
    // before yielding the first row. The outer LIMIT is the explicit cap.
    return {
      // Wrap as a CTE instead of `SELECT * FROM (${body})`. A body ending in
      // `) --` used to comment out the outer LIMIT; a CTE keeps the cap outside
      // the caller's parentheses and makes malformed trailing syntax fail.
      sql: `WITH q AS (${body}) SELECT * FROM q LIMIT ${SQL_MAX_ROWS}`,
      params: [],
      kind: 'raw',
      confidence: 1,
      explanation: '执行显式只读 SELECT（外层强制 LIMIT 50）',
    };
  }

  const idMatch = q.match(ID_RE);
  if (idMatch) {
    const value = idMatch[0].toLowerCase();
    return {
      sql: 'SELECT * FROM knowledge_docs WHERE lower(doc_id) LIKE ? LIMIT 5',
      params: [`${value}%`],
      kind: 'exact',
      confidence: 0.95,
      explanation: `按 doc_id 精确查找 ${value}`,
    };
  }

  if (/(未确认|模型自述|未核实|unverified)/i.test(q)) {
    const category = categoryOf(q);
    const where = `provenance = 'model' AND verified = 0${category ? ' AND category = ?' : ''}`;
    const wantsList = /(列出|哪些|哪几条|明细|清单)/.test(q);
    return wantsList
      ? {
        sql: `SELECT doc_id, category, provenance, verified, text FROM knowledge_docs WHERE ${where} ORDER BY updated_at DESC LIMIT 20`,
        params: category ? [category] : [],
        kind: 'unverified',
        confidence: 0.95,
        explanation: '列出未确认的模型自述',
      }
      : {
        sql: `SELECT COUNT(*) AS n FROM knowledge_docs WHERE ${where}`,
        params: category ? [category] : [],
        kind: 'unverified',
        confidence: 0.95,
        explanation: '统计未确认的模型自述',
      };
  }

  const groupBy = groupByTarget(q);
  if (groupBy !== '') {
    // A distribution can be narrowed by a category, a tag or a source:
    // "标签为端口冲突 按分类统计" and "来源为网页 按标签统计" used to ignore the
    // filter they named and answer for the whole corpus.
    const scope = scopeOf(q);
    if (groupBy === 'tag') {
      const conditions = scopeConditions(scope, { tag: true });
      const where = [`j.value <> ''`, ...conditions.where];
      return {
        // Tags are a JSON array in one column, so a plain GROUP BY would group
        // by the serialized array. `json_each` is the sanctioned relation for
        // tag queries (see isSafeSelect's join rules).
        sql: 'SELECT j.value AS label, COUNT(*) AS n FROM knowledge_docs JOIN json_each(knowledge_docs.tags) AS j'
          + ` WHERE ${where.join(' AND ')} GROUP BY j.value ORDER BY n DESC`,
        params: conditions.params,
        kind: 'group',
        confidence: 0.92,
        explanation: `按标签分组统计${describeScope(scope, { tag: true })}`,
      };
    }
    const conditions = scopeConditions(scope, { [groupBy]: true });
    return {
      sql: `SELECT ${groupBy} AS label, COUNT(*) AS n FROM knowledge_docs`
        + `${conditions.where.length > 0 ? ` WHERE ${conditions.where.join(' AND ')}` : ''}`
        + ` GROUP BY ${groupBy} ORDER BY n DESC`,
      params: conditions.params,
      kind: 'group',
      confidence: 0.92,
      explanation: `按${groupBy === 'source' ? '来源' : '分类'}分组统计${describeScope(scope, { [groupBy]: true })}`,
    };
  }

  if (/(分类|来源|标签)/.test(q) && /(最多|最少)/.test(q)) {
    const desc = /最少/.test(q) ? 'ASC' : 'DESC';
    const target = /标签/.test(q) ? 'tag' : (/来源/.test(q) ? 'source' : 'category');
    if (!groupScopeOk(q, target)) return null;
    const scope = scopeOf(q);
    const skip = { [target]: true };
    const conditions = scopeConditions(scope, skip);
    const from = target === 'tag'
      ? 'knowledge_docs JOIN json_each(knowledge_docs.tags) AS j'
      : 'knowledge_docs';
    const label = target === 'tag' ? 'j.value' : target;
    const where = [
      ...(target === 'tag' ? ['j.value <> \'\''] : []),
      ...conditions.where,
    ];
    return {
      sql: `SELECT ${label} AS label, COUNT(*) AS n FROM ${from}`
        + `${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''}`
        + ` GROUP BY ${label} ORDER BY n ${desc} LIMIT 1`,
      params: conditions.params,
      kind: 'top',
      confidence: 0.9,
      explanation: `找出数量${desc === 'DESC' ? '最多' : '最少'}的${target === 'tag' ? '标签' : target === 'source' ? '来源' : '分类'}${describeScope(scope, skip)}`,
    };
  }

  const scope = scopeOf(q);
  const { category, tag, source } = scope;
  const latest = q.match(RECENT_RE);
  const wantsList = /(列出|显示|查看|最近|最新|哪些)/.test(q);
  const wantsCount = /(多少|几条|几篇|几个|数量|总数|总计)/.test(q);

  if (latest && wantsList && !wantsCount
    && (RECENT_COUNT_RE.test(q) || /(?:最近|最新)的?(?:知识|记录|条目|文档)/.test(q))) {
    const parsed = parseCountToken(latest[1]);
    // An explicit but unparseable count must not silently become 10 rows: fall
    // through to the retrieval channel instead of answering a different question.
    if (latest[1] !== undefined && parsed === 0 && !/^(几|多少)$/.test(String(latest[1]))) return null;
    const limit = parsed > 0 ? Math.min(parsed, SQL_MAX_ROWS) : 10;
    // A "recent N" request that also names a tag/category must keep that filter;
    // dropping it returned the globally newest rows, which is a different answer.
    const where = [];
    const params = [];
    if (category !== null) { where.push('category = ?'); params.push(category); }
    if (tag !== '') { where.push(TAG_MATCH_SQL); params.push(tag); }
    if (source !== '') { where.push('source = ?'); params.push(source); }
    // A subject is a filter, not an answer: a wrong guess yields zero rows and the
    // caller falls back to retrieval. When it is too long to be a useful filter
    // ("最近5条关于…的记录"), answering with the globally newest rows is a
    // different question, so refuse the plan instead.
    const rawSubject = tag === '' ? recentSubjectOf(q) : '';
    const subject = stripCategoryWords(rawSubject)
      // "显示分类 errors_fixes 最近 5 条" leaves the marker 分类 behind; it names
      // the filter that was already applied, not a topic to search for.
      .replace(/(?:标签|分类|来源)(?:为|是|：|:)?/g, ' ')
      .replace(/\s+/g, '');
    if (subject !== '') {
      if (subject.length > 24) return null;
      where.push('(tags LIKE ? OR text LIKE ?)');
      params.push(`%${subject}%`, `%${subject}%`);
    }
    return {
      sql: 'SELECT doc_id, category, source, tags, text, updated_at FROM knowledge_docs'
        + `${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''}`
        + ' ORDER BY updated_at DESC LIMIT ?',
      params: [...params, limit],
      kind: 'recent',
      confidence: 0.75,
      explanation: `按更新时间取最近 ${limit} 条知识${where.length > 0 ? '（带过滤条件）' : ''}`,
    };
  }

  if (tag !== '') {
    // "按标签 X 统计 / 有多少条" asks for a count, not a list of matching rows.
    if (/(多少|几条|几篇|几个|数量|总数|总计|统计)/.test(q)) {
      const guard = countGuard(q);
      if (guard !== null && !guard.ok) return null;
      const where = [TAG_MATCH_SQL];
      const params = [tag];
      if (category !== null) { where.push('category = ?'); params.push(category); }
      if (source !== '') { where.push('source = ?'); params.push(source); }
      return {
        sql: `SELECT COUNT(*) AS n FROM knowledge_docs WHERE ${where.join(' AND ')}`,
        params,
        kind: 'count',
        confidence: 0.8,
        explanation: `统计标签「${tag}」的知识数量`,
      };
    }
    const where = [TAG_MATCH_SQL];
    const params = [tag];
    if (category !== null) { where.push('category = ?'); params.push(category); }
    if (source !== '') { where.push('source = ?'); params.push(source); }
    return {
      sql: `SELECT doc_id, category, tags, text FROM knowledge_docs WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT 20`,
      params,
      kind: 'tag',
      confidence: 0.7,
      explanation: `按标签「${tag}」过滤`,
    };
  }

  if (/(置信度|confidence)/.test(q)) {
    if (/(平均|均值)/.test(q)) {
      return {
        sql: `SELECT ROUND(AVG(confidence), 3) AS avg_confidence FROM knowledge_docs${
          category ? ' WHERE category = ?' : ''}`,
        params: category ? [category] : [],
        kind: 'confidence',
        confidence: 0.9,
        explanation: '计算平均置信度',
      };
    }
    const desc = /最低/.test(q) ? 'ASC' : 'DESC';
    return {
      sql: `SELECT doc_id, category, confidence, text FROM knowledge_docs ORDER BY confidence ${desc} LIMIT 10`,
      params: [],
      kind: 'confidence',
      confidence: 0.85,
      explanation: `按置信度${desc === 'DESC' ? '从高到低' : '从低到高'}取前 10 条`,
    };
  }

  if (/(最长|字数最多|最详细)/.test(q)) {
    return {
      sql: 'SELECT doc_id, category, length(text) AS chars, text FROM knowledge_docs ORDER BY length(text) DESC LIMIT 5',
      params: [],
      kind: 'length',
      confidence: 0.8,
      explanation: '按正文字数取最长的 5 条知识',
    };
  }

  if (/(多少|几条|几篇|几个|数量|总数|总计)/.test(q)) {
    // "端口配置有几个注意点" / "文档有几个字段" / "数据库端口有几个" count a
    // *content* noun, not the corpus. The guard applies even when a category or
    // tag was recognised: "错误修复有几个步骤" counts one fix's steps, and a
    // confident COUNT(*) is worse than falling back to retrieval.
    const guard = countGuard(q);
    if (guard === null || !guard.ok) return null;
    const where = [];
    const params = [];
    if (category !== null) { where.push('category = ?'); params.push(category); }
    if (tag !== '') { where.push(TAG_MATCH_SQL); params.push(tag); }
    if (source !== '') { where.push('source = ?'); params.push(source); }
    return {
      sql: 'SELECT COUNT(*) AS n, COUNT(DISTINCT doc_id) AS distinct_docs FROM knowledge_docs'
        + `${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''}`,
      params,
      kind: 'count',
      confidence: 0.9,
      explanation: category !== null
        ? `统计分类 ${category} 的知识数量（副本数 + 去重事实数）`
        : (tag !== '' ? `统计标签「${tag}」的知识数量` : '统计知识总条数（副本数 + 去重事实数）'),
    };
  }

  return null;
}

/**
 * Blank out SQL string literals, quoted identifiers and comments.
 *
 * The read-only check must not see `delete` or `;` inside a string literal, and
 * must still reject a second statement hidden after a comment. Returns `null`
 * for an unterminated quote/comment so the caller rejects the whole statement.
 *
 * @param {any} sql
 */
function sqlWithoutLiterals(sql) {
  const source = String(sql ?? '');
  const out = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      let closed = false;
      while (i < source.length) {
        if (source[i] === quote) {
          if (source[i + 1] === quote) { i += 2; continue; }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) return null;
      out.push(' ');
      continue;
    }
    if (ch === '[') {
      const close = source.indexOf(']', i + 1);
      if (close < 0) return null;
      i = close + 1;
      out.push(' ');
      continue;
    }
    if (ch === '-' && source[i + 1] === '-') {
      const newline = source.indexOf('\n', i + 2);
      i = newline < 0 ? source.length : newline + 1;
      out.push(' ');
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2);
      if (close < 0) return null;
      i = close + 2;
      out.push(' ');
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join('');
}

/**
 * Tokenize just enough SQL to inspect CTE names and `FROM`/`JOIN` targets.
 * Strings and comments are dropped; quoted identifiers keep their decoded value
 * so `FROM "c"` is visible instead of being blanked by sqlWithoutLiterals().
 * Returns null on an unterminated quote or comment.
 *
 * @param {any} sql
 */
function tokenizeCteSql(sql) {
  const source = String(sql ?? '');
  const tokens = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "'") {
      i += 1;
      let closed = false;
      while (i < source.length) {
        if (source[i] === "'") {
          if (source[i + 1] === "'") { i += 2; continue; }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) return null;
      continue;
    }
    if (ch === '-' && source[i + 1] === '-') {
      const newline = source.indexOf('\n', i + 2);
      i = newline < 0 ? source.length : newline + 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2);
      if (close < 0) return null;
      i = close + 2;
      continue;
    }
    if (ch === '"' || ch === '`' || ch === '[') {
      const closeChar = ch === '[' ? ']' : ch;
      let value = '';
      let closed = false;
      i += 1;
      while (i < source.length) {
        if (source[i] === closeChar) {
          if (source[i + 1] === closeChar) { value += closeChar; i += 2; continue; }
          i += 1;
          closed = true;
          break;
        }
        value += source[i];
        i += 1;
      }
      if (!closed) return null;
      tokens.push({ kind: 'quoted', value });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < source.length && /[\w$]/.test(source[i])) i += 1;
      const value = source.slice(start, i);
      tokens.push({ kind: 'word', value, upper: value.toUpperCase() });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < source.length && /[\d.]/.test(source[i])) i += 1;
      tokens.push({ kind: 'number', value: source.slice(start, i) });
      continue;
    }
    tokens.push({ kind: 'punct', value: ch });
    i += 1;
  }
  return tokens;
}

/** @param {any} token @param {any} upper */
function isCteWord(token, upper) {
  return token?.kind === 'word' && token.upper === upper;
}

/** @param {any} token @param {any} value */
function isCtePunct(token, value) {
  return token?.kind === 'punct' && token.value === value;
}

/** Index of the `)` matching the `(` token at `open`, or -1. @param {any} tokens @param {any} open */
function matchingParenToken(tokens, open) {
  if (!isCtePunct(tokens[open], '(')) return -1;
  let depth = 0;
  for (let i = open; i < tokens.length; i += 1) {
    if (isCtePunct(tokens[i], '(')) depth += 1;
    else if (isCtePunct(tokens[i], ')')) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** True when the CTE body has a FROM/JOIN target with this CTE's name. @param {any} tokens @param {any} start @param {any} end @param {any} cte */
function bodyReferencesCte(tokens, start, end, cte) {
  for (let i = start; i < end; i += 1) {
    if (!isCteWord(tokens[i], 'FROM')) continue;
    if (fromListReferencesCte(tokens, i + 1, end, cte)) return true;
  }
  return false;
}

// A FROM clause ends at the next top-level clause keyword; commas and JOINs
// inside it introduce more table references.
const FROM_TERMINATORS = new Set([
  'WHERE', 'GROUP', 'HAVING', 'WINDOW', 'ORDER', 'LIMIT', 'OFFSET',
  'UNION', 'INTERSECT', 'EXCEPT', 'RETURNING',
]);

/**
 * Scan one FROM list, including comma-separated tables, JOINs and parenthesized
 * table groups such as `FROM (knowledge_docs, c)`. Subqueries are skipped here
 * because bodyReferencesCte() visits their own FROM tokens separately.
 *
 * @param {any} tokens @param {any} start @param {any} end @param {any} cte
 */
function fromListReferencesCte(tokens, start, end, cte) {
  let expectTable = true;
  for (let i = start; i < end; i += 1) {
    const token = tokens[i];
    if (isCtePunct(token, ')')) break;
    if (isCtePunct(token, '(')) {
      const close = matchingParenToken(tokens, i);
      if (close < 0 || close >= end) return true;
      const first = tokens[i + 1];
      const subquery = isCteWord(first, 'SELECT')
        || isCteWord(first, 'WITH')
        || isCteWord(first, 'VALUES');
      // A function call after a table name (`json_each(...)`) is not a table
      // group; only recurse while a table slot is expected.
      if (expectTable && !subquery && fromListReferencesCte(tokens, i + 1, close, cte)) {
        return true;
      }
      i = close;
      expectTable = false;
      continue;
    }
    if (isCtePunct(token, ',')) {
      expectTable = true;
      continue;
    }
    if (isCteWord(token, 'JOIN')) {
      expectTable = true;
      continue;
    }
    if (token.kind === 'word' && FROM_TERMINATORS.has(token.upper)) break;
    if (!expectTable || (token.kind !== 'word' && token.kind !== 'quoted')) continue;
    let target = token;
    // `FROM schema."c"`: the table name is the token after the dot.
    if (isCtePunct(tokens[i + 1], '.')) {
      target = tokens[i + 2];
      if (!target || (target.kind !== 'word' && target.kind !== 'quoted')) return true;
      i += 2;
    }
    if (target.value.toLowerCase() === cte) return true;
    expectTable = false;
  }
  return false;
}

/**
 * True when the CTE list starting just after one `WITH` token is recursive or
 * cannot be parsed. SQLite accepts `WITH c(x) AS (... FROM "c")` even without
 * the `RECURSIVE` keyword, so the check must compare decoded identifiers.
 *
 * @param {any} tokens @param {any} start
 */
function withClauseIsUnsafe(tokens, start) {
  let i = start;
  if (isCteWord(tokens[i], 'RECURSIVE')) return true;
  for (;;) {
    const name = tokens[i];
    if (!name || (name.kind !== 'word' && name.kind !== 'quoted')) return true;
    const cte = name.value.toLowerCase();
    i += 1;
    if (isCtePunct(tokens[i], '(')) {
      const columns = matchingParenToken(tokens, i);
      if (columns < 0) return true;
      i = columns + 1;
    }
    if (!isCteWord(tokens[i], 'AS')) return true;
    i += 1;
    if (isCteWord(tokens[i], 'NOT')) {
      i += 1;
      if (!isCteWord(tokens[i], 'MATERIALIZED')) return true;
    }
    if (isCteWord(tokens[i], 'MATERIALIZED')) i += 1;
    if (!isCtePunct(tokens[i], '(')) return true;
    const close = matchingParenToken(tokens, i);
    if (close < 0) return true;
    if (bodyReferencesCte(tokens, i + 1, close, cte)) return true;
    i = close + 1;
    if (isCtePunct(tokens[i], ',')) {
      i += 1;
      continue;
    }
    return false;
  }
}

/** True when the statement calls a function that can allocate unbounded output. @param {any} sql */
function hasForbiddenSqlFunction(sql) {
  const tokens = tokenizeCteSql(sql);
  if (tokens === null) return true;
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const token = tokens[i];
    if ((token.kind === 'word' || token.kind === 'quoted')
      && FORBIDDEN_SQL_FUNCTIONS.has(token.value.toLowerCase())
      && isCtePunct(tokens[i + 1], '(')) {
      return true;
    }
  }
  return false;
}

/** JSON table-valued functions: they expand a column and add no real relation. */
const JSON_TABLE_FUNCTIONS = new Set(['json_each', 'json_tree']);

/** Relations a read-only SELECT may name. Everything else is off-limits. */
const ALLOWED_RELATIONS = new Set(['knowledge_docs', ...JSON_TABLE_FUNCTIONS]);

/**
 * True when a JOIN targets anything other than json_each()/json_tree().
 *
 * The SQL route allows one `knowledge_docs` relation plus bounded derived
 * views. `JOIN json_each(tags)` is the join tag queries actually need and it
 * cannot reach a second table; every other join stays rejected because a real
 * join (or a self cross join) can materialize a cartesian product synchronously
 * before the outer LIMIT sees a row.
 *
 * @param {any} sql
 */
function hasUnsafeJoin(sql) {
  const tokens = tokenizeCteSql(sql);
  if (tokens === null) return true;
  for (let i = 0; i < tokens.length; i += 1) {
    if (!isCteWord(tokens[i], 'JOIN')) continue;
    const target = tokens[i + 1];
    if (!target || (target.kind !== 'word' && target.kind !== 'quoted')) return true;
    if (!JSON_TABLE_FUNCTIONS.has(target.value.toLowerCase())) return true;
    if (!isCtePunct(tokens[i + 2], '(')) return true;
  }
  return false;
}

/**
 * Names introduced by `WITH` clauses anywhere in the statement.
 *
 * A CTE is a derived view over the single knowledge table, so its name is a
 * legal FROM target. The set is collected up front because a CTE can be
 * referenced before later CTEs are parsed (`FROM a` while `a`'s body is being
 * read is still a normal derived view reference).
 *
 * @param {any} tokens
 */
function cteNames(tokens) {
  const names = new Set();
  for (let i = 0; i < tokens.length; i += 1) {
    if (!isCteWord(tokens[i], 'WITH')) continue;
    // Match hasUnsafeCte(): `SELECT 1 AS with` is an alias, not a CTE.
    if (i > 0 && !isCtePunct(tokens[i - 1], '(')) continue;
    let j = i + 1;
    if (isCteWord(tokens[j], 'RECURSIVE')) j += 1;
    for (;;) {
      const name = tokens[j];
      if (!name || (name.kind !== 'word' && name.kind !== 'quoted')) break;
      names.add(String(name.value).toLowerCase());
      j += 1;
      if (isCtePunct(tokens[j], '(')) {
        const columns = matchingParenToken(tokens, j);
        if (columns < 0) break;
        j = columns + 1;
      }
      if (!isCteWord(tokens[j], 'AS')) break;
      j += 1;
      if (isCteWord(tokens[j], 'NOT')) j += 1;
      if (isCteWord(tokens[j], 'MATERIALIZED')) j += 1;
      if (!isCtePunct(tokens[j], '(')) break;
      const close = matchingParenToken(tokens, j);
      if (close < 0) break;
      j = close + 1;
      if (isCtePunct(tokens[j], ',')) {
        j += 1;
        continue;
      }
      break;
    }
  }
  return names;
}

/** True when any CTE in the statement is recursive or unparseable. @param {any} sql */
function hasUnsafeCte(sql) {
  const tokens = tokenizeCteSql(sql);
  if (tokens === null) return true;
  for (let i = 0; i < tokens.length; i += 1) {
    if (!isCteWord(tokens[i], 'WITH')) continue;
    // A CTE's WITH starts the statement or a parenthesized subquery. `with`
    // after AS is a legal column alias (`SELECT 1 AS with`), not a CTE; scanning
    // it as one rejected a valid read-only query.
    if (i > 0 && !isCtePunct(tokens[i - 1], '(')) continue;
    if (withClauseIsUnsafe(tokens, i + 1)) return true;
  }
  return false;
}

/**
 * Count relation references in every FROM list.
 *
 * The validator allows one real table plus CTEs, so a relation name appearing
 * twice in FROM positions is a self cross join. `WITH x AS (...) SELECT count(*)
 * FROM x, x, x, x` computes N^4 rows before the outer LIMIT 50 can stop
 * anything, and it used no JOIN keyword, so the old checks let it through.
 * JOINs are rejected separately; this covers the comma form, including table
 * groups such as `FROM (x, x)`.
 *
 * @param {any} tokens @param {any} counts
 */
function collectFromRelations(tokens, counts) {
  for (let i = 0; i < tokens.length; i += 1) {
    if (!isCteWord(tokens[i], 'FROM')) continue;
    scanFromList(tokens, i + 1, counts);
  }
}

/** @param {any} tokens @param {any} start @param {any} counts */
function scanFromList(tokens, start, counts) {
  let expectTable = true;
  for (let j = start; j < tokens.length; j += 1) {
    const token = tokens[j];
    if (isCtePunct(token, ')')) return;
    if (isCtePunct(token, ',')) {
      expectTable = true;
      continue;
    }
    if (isCtePunct(token, '(')) {
      const close = matchingParenToken(tokens, j);
      if (close < 0) return;
      const first = tokens[j + 1];
      const subquery = isCteWord(first, 'SELECT')
        || isCteWord(first, 'WITH')
        || isCteWord(first, 'VALUES');
      // A table group `(x, y)` is a join in disguise: recurse into it. A
      // function argument list (`json_each(tags)`) is not a relation, and a
      // subquery is skipped here because its own FROM is visited by the outer
      // scan. Recursing into arguments used to count `tags` as a table.
      if (expectTable && !subquery) scanFromList(tokens, j + 1, counts);
      j = close;
      expectTable = false;
      continue;
    }
    if (token.kind === 'word' && FROM_TERMINATORS.has(token.upper)) return;
    if (!expectTable || (token.kind !== 'word' && token.kind !== 'quoted')) continue;
    if (['select', 'with', 'values', 'lateral'].includes(String(token.value).toLowerCase())) continue;
    // `FROM main."knowledge_docs"`: judge the table name, not the schema. The
    // temp database only has `main`, and naming it explicitly must not turn a
    // known relation into a foreign one.
    let name = String(token.value).toLowerCase();
    if (isCtePunct(tokens[j + 1], '.')) {
      const table = tokens[j + 2];
      if (table && (table.kind === 'word' || table.kind === 'quoted')) {
        name = String(table.value).toLowerCase();
        j += 2;
      }
    }
    counts.set(name, (counts.get(name) ?? 0) + 1);
    expectTable = false;
  }
}

/** True when any relation is referenced from FROM more than once. @param {any} sql */
function hasDuplicateRelations(sql) {
  const tokens = tokenizeCteSql(sql);
  if (tokens === null) return true;
  const counts = new Map();
  collectFromRelations(tokens, counts);
  for (const count of counts.values()) if (count > 1) return true;
  return false;
}

/**
 * True when a FROM/JOIN target is not one of the relations the route owns.
 *
 * The SQL route builds a throwaway database from the JSON base, so the only
 * relation it can legitimately expose is `knowledge_docs`. JSON table-valued
 * functions expand a column of that relation, and CTEs are derived views over
 * it. Everything else — `sqlite_master`, `sqlite_schema`, `sqlite_temp_master`,
 * `pragma_table_info(...)`, attached schemas, extension tables — leaks catalog
 * or runtime state that the channel is not supposed to expose. The old checks
 * only counted `knowledge_docs` occurrences, so a query naming a different
 * relation (or a pragma table function) passed the gate; the execution error
 * for unknown names made the gap invisible until the relation existed.
 *
 * @param {any} sql
 */
function hasForeignRelation(sql) {
  const tokens = tokenizeCteSql(sql);
  if (tokens === null) return true;
  const allowed = new Set(ALLOWED_RELATIONS);
  for (const name of cteNames(tokens)) allowed.add(name);
  const counts = new Map();
  collectFromRelations(tokens, counts);
  for (const name of counts.keys()) if (!allowed.has(name)) return true;
  return false;
}

/**
 * Reject FROM-derived tables whose body is a cheap row multiplier.
 *
 * SQLite executes the query synchronously in the host process, so a tiny
 * `FROM knowledge_docs, (VALUES (1),(1),...)` can build billions of rows and
 * block every session before the outer LIMIT applies. CTE-backed derived tables
 * are allowed (the existing read-only queries use them); a SELECT/VALUES
 * derived table is not: VALUES is always a literal row source, and a SELECT
 * with UNION ALL can manufacture the same cross product.
 *
 * @param {any} sql
 */
function hasUnsafeDerivedTable(sql) {
  const tokens = tokenizeCteSql(sql);
  if (tokens === null) return true;
  for (let i = 0; i < tokens.length; i += 1) {
    if (!isCteWord(tokens[i], 'FROM')) continue;
    for (let j = i + 1; j < tokens.length; j += 1) {
      if (isCtePunct(tokens[j], ')')) break;
      if (!isCtePunct(tokens[j], '(')) continue;
      const first = tokens[j + 1];
      if (isCteWord(first, 'VALUES')) return true;
      if (isCteWord(first, 'SELECT')) {
        const close = matchingParenToken(tokens, j);
        if (close < 0) return true;
        for (let k = j + 1; k < close; k += 1) {
          if (isCteWord(tokens[k], 'UNION')) return true;
        }
        j = close;
        continue;
      }
      j = matchingParenToken(tokens, j);
      if (j < 0) return true;
    }
  }
  return false;
}

/** True when the text is one read-only SELECT/WITH statement. @param {any} sql */
export function isSafeSelect(sql) {
  const text = String(sql ?? '').trim();
  if (text === '') return false;
  const stripped = sqlWithoutLiterals(text);
  if (stripped === null) return false;
  let body = stripped.trim();
  if (!/^\s*(select|with)\b/i.test(body)) return false;
  // Allow one trailing semicolon (the caller may type `SELECT ...;`), but do
  // not let a semicolon in a string literal count as a second statement.
  if (body.endsWith(';')) body = body.slice(0, -1).trimEnd();
  if (/;/.test(body)) return false;
  if (/\b(insert|update|delete|replace|drop|alter|attach|detach|pragma|create|vacuum|reindex)\b/i.test(body)) {
    return false;
  }
  // There is exactly one table (`knowledge_docs`) and one derived view. A real
  // JOIN, or the same table referenced twice, is a cartesian product or an
  // aggregate SQLite materializes synchronously before yielding a row — one raw
  // SELECT can then block the host event loop for minutes. No legitimate
  // knowledge query needs that; only JSON table-valued functions may be joined.
  if (hasUnsafeJoin(text)) return false;
  // Duplicate FROM references are counted by name (see hasDuplicateRelations).
  // Counting the raw string `knowledge_docs` rejected `json_each(knowledge_docs.tags)`,
  // a schema-qualified column reference that names the table only once.
  // Comma joins and table groups (`FROM x, x`, `FROM (x, x)`) bypass the JOIN
  // and table-name checks when the repeated name is a CTE.
  if (hasDuplicateRelations(text)) return false;
  if (hasUnsafeDerivedTable(text)) return false;
  // The route's database only owns `knowledge_docs`; a query naming any other
  // relation (internal catalog tables, pragma table functions, attached
  // schemas) is outside the channel even when SQLite could answer it.
  if (hasForeignRelation(text)) return false;
  // `printf`/`format` and other expanding functions can turn a short input into
  // an arbitrarily large value before any row-byte check runs. Check decoded
  // identifiers too, so "hex"(...) and [group_concat](...) cannot hide behind
  // quoting.
  if (hasForbiddenSqlFunction(text)) return false;
  // A recursive CTE is one row generator with no built-in stop condition; the
  // execution path is synchronous, so let the validator reject it up front.
  // Tokenize the original text, not `body`, because sqlWithoutLiterals() blanks
  // quoted identifiers and would hide `FROM "c"`.
  if (hasUnsafeCte(text)) return false;
  return true;
}

/**
 * Install output-size guards before any query runs.
 *
 * SQLite materializes a scalar result before the driver can inspect it, so a
 * post-hoc row-byte check cannot stop `randomblob(134217728)` from allocating
 * 128 MiB. Set SQLite's own value-length limit where the runtime exposes it,
 * override the blob constructors with bounded versions, and deny expanding
 * functions that the limit cannot be assumed to cover on every Node version.
 *
 * @param {any} db @param {any} sqlite
 */
function installQueryLimits(db, sqlite) {
  const deniedFunctions = new Set(FORBIDDEN_SQL_FUNCTIONS);
  /** @param {any} name */
  const addDenied = (name) => { deniedFunctions.add(name); };

  // Newer Node exposes SQLITE_LIMIT_LENGTH as db.limits.length; it rejects an
  // oversized string/blob while SQLite is building it. Node 22 has no limits
  // property, hence the function denials below.
  try {
    if (db.limits && typeof db.limits.length === 'number') {
      db.limits.length = SQL_MAX_ROW_BYTES;
    }
  } catch {
    // Older runtimes may expose a read-only object; the denials still apply.
  }

  if (typeof db.function === 'function') {
    try {
      db.function('randomblob', { deterministic: false }, (/** @type {any} */ size) => {
        const bytes = Math.max(1, Math.trunc(Number(size) || 0));
        if (!Number.isFinite(bytes) || bytes > SQL_MAX_ROW_BYTES) {
          throw new Error(`randomblob 请求 ${bytes} 字节，超过单值上限 ${SQL_MAX_ROW_BYTES}`);
        }
        return randomBytes(bytes);
      });
    } catch {
      addDenied('randomblob');
    }
    try {
      db.function('zeroblob', { deterministic: true }, (/** @type {any} */ size) => {
        const bytes = Math.max(0, Math.trunc(Number(size) || 0));
        if (!Number.isFinite(bytes) || bytes > SQL_MAX_ROW_BYTES) {
          throw new Error(`zeroblob 请求 ${bytes} 字节，超过单值上限 ${SQL_MAX_ROW_BYTES}`);
        }
        return Buffer.alloc(bytes);
      });
    } catch {
      addDenied('zeroblob');
    }
  } else {
    addDenied('randomblob');
    addDenied('zeroblob');
  }

  const constants = sqlite?.constants ?? sqlite ?? {};
  if (typeof db.setAuthorizer === 'function' && Number.isInteger(constants.SQLITE_FUNCTION)) {
    const deny = Number.isInteger(constants.SQLITE_DENY) ? constants.SQLITE_DENY : 1;
    const ok = Number.isInteger(constants.SQLITE_OK) ? constants.SQLITE_OK : 0;
    db.setAuthorizer((/** @type {any} */ action, /** @type {any} */ arg1, /** @type {any} */ arg2) => {
      if (action === constants.SQLITE_FUNCTION
        && deniedFunctions.has(String(arg2 ?? '').toLowerCase())) {
        return deny;
      }
      return ok;
    });
  }
}

/**
 * Build an in-memory SQLite database from the JSON documents of one store (or a
 * merged list of documents). The optional `origin` column keeps the source
 * conversation when several stores are queried at once.
 *
 * @param {import('./store.js').MemoryStore|any[]} input
 * @returns {{ db: any, close: () => void } | null}
 */
export function openQueryDatabase(input) {
  let DatabaseSync;
  let sqlite;
  try {
    if (typeof process.getBuiltinModule !== 'function') return null;
    sqlite = process.getBuiltinModule('node:sqlite') ?? {};
    ({ DatabaseSync } = sqlite);
  } catch {
    return null;
  }
  if (typeof DatabaseSync !== 'function') return null;
  const docs = Array.isArray(input) ? input : input.documents();
  const db = new DatabaseSync(':memory:');
  installQueryLimits(db, sqlite);
  db.exec(`
    CREATE TABLE knowledge_docs (
      doc_id TEXT NOT NULL, text TEXT NOT NULL, category TEXT NOT NULL,
      source TEXT NOT NULL, url TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '[]',
      confidence REAL NOT NULL DEFAULT 0.8,
      provenance TEXT NOT NULL DEFAULT 'authored', verified INTEGER NOT NULL DEFAULT 1,
      evidence TEXT NOT NULL DEFAULT '[]', changes TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '',
      revision INTEGER NOT NULL DEFAULT 1, origin TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (origin, doc_id)
    );
    CREATE INDEX knowledge_docs_doc_id ON knowledge_docs(doc_id);
  `);
  const insert = db.prepare(`
    INSERT OR REPLACE INTO knowledge_docs
      (doc_id, text, category, source, url, tags, confidence, provenance, verified,
       evidence, changes, created_at, updated_at, revision, origin)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const doc of docs) {
    insert.run(
      String(doc.doc_id ?? ''),
      // Every TEXT column is coerced: `node:sqlite` binds `undefined` as a hard
      // TypeError ("Provided value cannot be bound to SQLite parameter N"), so a
      // document without `url`/`category`/`source` made the whole SQL channel
      // throw instead of returning a result. Node 26 happened to tolerate it.
      String(doc.text ?? ''),
      String(doc.category ?? ''),
      String(doc.source ?? ''),
      String(doc.url ?? ''),
      JSON.stringify(Array.isArray(doc.tags) ? doc.tags : []),
      Number.isFinite(doc.confidence) ? doc.confidence : 0.8,
      typeof doc.provenance === 'string' ? doc.provenance : 'authored',
      doc.verified === true ? 1 : 0,
      JSON.stringify(Array.isArray(doc.evidence) ? doc.evidence : []),
      JSON.stringify(Array.isArray(doc.changes) ? doc.changes : []),
      String(doc.created_at ?? ''),
      String(doc.updated_at ?? ''),
      Number.isInteger(doc.revision) ? doc.revision : 1,
      typeof doc.origin === 'string' ? doc.origin : '',
    );
  }
  return { db, close: () => db.close() };
}

/** Estimated in-memory size of one SQLite value. @param {any} value */
function sqlValueBytes(value) {
  if (typeof value === 'string') {
    // JS strings are UTF-16 in memory; compare both that and the serialized
    // UTF-8 size so a wide string cannot slip under the cap.
    return Math.max(Buffer.byteLength(value, 'utf8'), value.length * 2);
  }
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (value == null) return 0;
  return 8;
}

/** @param {any} row */
function sqlRowBytes(row) {
  let total = 0;
  for (const [key, value] of Object.entries(row)) {
    total += key.length * 2 + sqlValueBytes(value);
  }
  return total;
}

/** Run one translated question against the JSON-derived SQL view. @param {any} input @param {any} query */
export function runSqlQuery(input, query) {
  const plan = translateToSql(query);
  if (!plan) return { ok: false, error: '这个问题无法稳定翻译成只读 SQL。' };
  const docs = Array.isArray(input) ? input : input.documents();
  const opened = openCachedQueryDatabase(docs);
  if (!opened) return { ok: false, error: '当前 Node 不支持 node:sqlite，SQL 通道不可用。' };
  try {
    // `iterate()` lets us stop after the visible-row budget instead of
    // materializing an unbounded result set before slicing it. Byte caps stop
    // a few wide rows from doing the same thing with their payloads.
    const statement = opened.db.prepare(plan.sql);
    const rows = [];
    let totalBytes = 0;
    for (const row of statement.iterate(...plan.params)) {
      if (rows.length >= SQL_MAX_ROWS) break;
      const bytes = sqlRowBytes(row);
      if (bytes > SQL_MAX_ROW_BYTES) {
        return {
          ok: false,
          error: `SQL 结果单行超过 ${SQL_MAX_ROW_BYTES} 字节上限，已拒绝返回。`,
          plan,
        };
      }
      if (totalBytes + bytes > SQL_MAX_RESULT_BYTES) {
        return {
          ok: false,
          error: `SQL 结果超过 ${SQL_MAX_RESULT_BYTES} 字节上限，已拒绝返回。`,
          plan,
        };
      }
      rows.push(row);
      totalBytes += bytes;
    }
    return { ok: true, plan, rows };
  } catch (error) {
    return { ok: false, error: String(errorMessage(error)), plan };
  }
}

/** Reuse the derived SQLite view until the document set actually changes. */
const QUERY_CACHE = new Map();
const QUERY_CACHE_MAX = 4;

/** @param {any[]} docs */
function querySignature(docs) {
  /** @param {any} text */
  const textHash = (text) => {
    let hash = 2166136261;
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
  };
  /** Length plus content hash: `changes: ['a']` → `['b']` has the same length. */
  /** @param {any} value */
  const arrayKey = (value) => {
    const list = Array.isArray(value) ? value : [];
    return `${list.length}:${textHash(JSON.stringify(list))}`;
  };
  return docs.map((doc) => {
    // A sparse document with no `text` used to throw right here (`doc.text.length`)
    // before the insert was ever reached, so fixing the parameter binding alone
    // left the SQL channel broken. Coerce exactly like the insert does.
    const text = String(doc.text ?? '');
    return [
      doc.origin ?? '',
      doc.doc_id ?? '',
      text.length,
      textHash(text),
      doc.category ?? '',
      doc.source ?? '',
      doc.url ?? '',
      doc.created_at ?? '',
      doc.updated_at ?? '',
      doc.revision ?? 1,
      doc.provenance ?? 'authored',
      doc.verified === true ? 1 : 0,
      Number.isFinite(doc.confidence) ? doc.confidence : 0.8,
      // Every column the derived view exposes has to participate in the cache key.
      // Tags, evidence and changes used to be left out (changes only by length), so
      // a write that touched only them — a direct JSON edit, an import/migration, or
      // two writes inside one millisecond that share `updated_at` — kept serving the
      // previous view: a tag query answered with the old tag, and the new tag
      // matched nothing.
      arrayKey(doc.tags),
      arrayKey(doc.evidence),
      arrayKey(doc.changes),
    ].join('\u0000');
  }).sort().join('\u0001');
}

/** @param {any[]} docs */
function openCachedQueryDatabase(docs) {
  const signature = querySignature(docs);
  const hit = QUERY_CACHE.get(signature);
  if (hit) {
    // LRU: refresh insertion order.
    QUERY_CACHE.delete(signature);
    QUERY_CACHE.set(signature, hit);
    return hit;
  }
  const opened = openQueryDatabase(docs);
  if (!opened) return null;
  QUERY_CACHE.set(signature, opened);
  if (QUERY_CACHE.size > QUERY_CACHE_MAX) {
    const oldest = QUERY_CACHE.keys().next().value;
    const evicted = QUERY_CACHE.get(oldest);
    QUERY_CACHE.delete(oldest);
    evicted?.close?.();
  }
  return opened;
}

/**
 * Human-readable output for one SQL result.
 *
 * @param {any} query
 * @param {{ok?: boolean, error?: any, plan?: any, rows?: any[]}} result
 */
export function formatSqlResult(query, result) {
  if (result.ok !== true) {
    return `SQL 通道没有执行：${result.error}`;
  }
  const { plan } = result;
  const rows = result.rows ?? [];
  const confidence = Number.isFinite(plan.confidence) ? `（置信度 ${plan.confidence.toFixed(2)}）` : '';
  const lines = [`检索路由：SQL（Text-to-SQL）｜${plan.explanation}${confidence}`];
  if (rows.length === 0) {
    lines.push(`没有命中的数据（${query}）。`);
    return lines.join('\n');
  }
  lines.push(`SQL：${plan.sql}`);
  lines.push(`结果 ${rows.length} 行：`);
  for (const row of rows) {
    const parts = Object.entries(row)
      .filter(([, value]) => value !== null && value !== undefined && value !== '')
      .map(([key, value]) => {
        const text = typeof value === 'string' ? value : JSON.stringify(value);
        // SQL rows are often the actual evidence; 240 chars cut the conclusion
        // off mid-sentence. Keep a larger but bounded preview.
        return `${key}=${text.length > 500 ? `${text.slice(0, 500)}…` : text}`;
      });
    lines.push(`- ${parts.join('｜')}`);
  }
  const unverified = rows.filter((row) => row.provenance === 'model'
    && !(row.verified === 1 || row.verified === true)).length;
  if (unverified > 0) {
    lines.push(`⚠ 其中 ${unverified} 行是模型自述（未经用户确认），已标为 provenance=model / verified=0；不要当作项目事实。`);
  }
  if (rows.length >= SQL_MAX_ROWS) lines.push(`（只显示前 ${SQL_MAX_ROWS} 行）`);
  return lines.join('\n');
}
