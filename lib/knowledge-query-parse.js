/**
 * Knowledge query parsing: counts, tags, categories, scopes and routing.
 *
 * Split out of knowledge-query.js; the public API stays re-exported there.
 */

import { KNOWLEDGE_CATEGORIES, KNOWLEDGE_SOURCES } from './knowledge.js';

export const SQL_MAX_ROWS = 50;
// A raw SELECT can return blobs/strings far larger than a normal document. The
// row count alone does not bound memory: 50 rows of 32 MiB is 1.6 GiB, and the
// SQLite driver materializes each row before we can inspect it.

export const SQL_MAX_ROW_BYTES = 2 * 1024 * 1024;

export const SQL_MAX_RESULT_BYTES = 16 * 1024 * 1024;
// Functions that can return a value larger than their inputs, or aggregate an
// unbounded number of rows. `substr` is deliberately not here: it only slices
// its input, so its output cannot exceed a value that is already bounded.

/** Chinese names users may type for the eight stored categories. */
const CATEGORY_QUERY_ALIASES = Object.freeze({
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

export const METRIC_RE = /(多少|几条|几篇|几个|数量|总数|统计|分布|占比|排行|排名|平均|最高|最低|最多|最少|top\s*\d+|(?:最近|最新)\s*([0-9]+|[一二两三四五六七八九十百]+|几|多少)?\s*(条|篇|个)?|按\s*(分类|来源|标签)|各\s*(分类|来源|标签)|每\s*(个)?\s*(分类|来源|标签))/i;

export const OPEN_RE = /(怎么|如何|为什么|什么|哪些|介绍|解释|总结|整理|相关|有关|关于|类似|经验|方案|原因|区别|对比|建议|怎么用|怎么改|有没有)/;

/**
 * Open markers that make a question a 追问 even when a dimension word appears.
 *
 * 哪些/什么 are excluded on purpose: "标签有哪些 / 分类是什么" is a pure dimension
 * question that the GROUP BY answers, while "标签是怎么用的" is not.
 */
export const OPEN_STRONG_RE = /(怎么|如何|为什么|介绍|解释|总结|整理|相关|有关|关于|类似|经验|方案|原因|区别|对比|建议|有没有)/;

export const ID_RE = /\bk_[0-9a-z]{4,}\b/i;

export const RAW_SQL_RE = /^\s*(select|with)\b/i;

/** "最近 3 条" in Arabic or Chinese numerals; shared by routing and translation. */
export const RECENT_RE = /(?:最近|最新)\s*(?:的)?\s*(?:有)?\s*([0-9]+|[一二两三四五六七八九十百]+|几|多少)?\s*(?:条|篇|个|项)?/;

/** The routing guard only needs to know a count/unit is present. */
export const RECENT_COUNT_RE = /(?:最近|最新)\s*(?:的)?\s*(?:有)?\s*(?:[0-9]+|[一二两三四五六七八九十百]+|几|多少)?\s*(?:条|篇|个|项)/;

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
export const CONTENT_NOUNS = '步骤|原因|参数|字段|方法|方案|功能|文件|链接|端口|配置|注意点|注意事项|坑|问题|场景|策略|建议|命令|接口|权限|限制|依赖|组件|模块|页面|按钮|案例|细节|要点|条件|流程|区别|优缺点|格式';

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
  ...Object.values(CATEGORY_QUERY_ALIASES).flat(),
])].sort((left, right) => right.length - left.length));

/** ASCII aliases such as ui/api must match whole words, not quickstart/rapid. @param {string} word */
function isAsciiWord(word) {
  return /^[a-z0-9_-]+$/i.test(word);
}

/** @param {string} text @param {string} word @param {number} index */
function asciiWordAt(text, word, index) {
  if (!isAsciiWord(word)) return true;
  const before = index > 0 ? text[index - 1] : '';
  const after = text[index + word.length] ?? '';
  return !/[a-z0-9_]/i.test(before) && !/[a-z0-9_]/i.test(after);
}

/**
 * Remove every category name from a phrase, so what remains is the topic.
 * @param {any} text
 */
export function stripCategoryWords(text) {
  let out = String(text ?? '');
  for (const word of CATEGORY_WORDS) {
    if (!isAsciiWord(word)) {
      out = out.split(word).join(' ');
      continue;
    }
    let from = 0;
    for (;;) {
      const index = out.indexOf(word, from);
      if (index < 0) break;
      if (asciiWordAt(out, word, index)) {
        out = `${out.slice(0, index)} ${out.slice(index + word.length)}`;
        from = index + 1;
      } else {
        from = index + 1;
      }
    }
  }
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
      if (asciiWordAt(source, word, index)
        && !taken.some((mention) => index < mention.end && end > mention.start)) {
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
export const TAG_MATCH_SQL = 'EXISTS (SELECT 1 FROM json_each(knowledge_docs.tags) WHERE json_each.value = ?)';

/**
 * Human labels users type for the stored source ids. Keep this near the
 * parser: a SQL source filter must be the exact id in the JSON base (`web`,
 * `user`, ...), not the Chinese word the user typed.
 */
const SOURCE_QUERY_ALIASES = Object.freeze({
  web: ['网页', '网站', '网上', '在线'],
  user: ['用户', '本地', '本机'],
  'user-confirmed': ['用户确认', '已确认'],
  reasoning: ['推理', '模型推理'],
  staging: ['过程记录', '过程'],
  archive: ['归档'],
  context: ['上下文', '对话'],
  decision: ['决策记录', '决策'],
  incident: ['事故记录', '事故'],
  mcp: ['mcp'],
  unknown: ['未知来源', '未知'],
});

/**
 * The raw source mention after 来源/来自 and its stored id, or empty strings.
 *
 * Returning the raw phrase separately lets `scopeOf` strip it before looking
 * for a category alias. Otherwise "来源为网页" would map to `web` and the
 * remaining 网页 would be read as `external_sources`.
 *
 * @param {any} query
 * @returns {{raw: string, source: string}}
 */
export function sourceFilterInfo(query) {
  const q = String(query ?? '');
  const match = q.match(/(?:来源|来自)\s*(?:为|是|：|:|叫|名为)?\s*([\w\-.\u4e00-\u9fff]+)/);
  if (!match) return { raw: '', source: '' };
  const cut = /(?:的|多少|几条|几篇|几个|几项|哪些|什么|怎么|如何|吗|呢|是|有哪|都|一共|总共|列出|列举|列出来|按|各|标签|分类)/;
  const raw = String(match[1]).split(cut)[0].trim()
    .replace(/^[的\s]+/, '').replace(/[的\s]+$/, '')
    // "来源为网页有多少条" captures 网页有; the trailing 有 is the count
    // verb, not part of the source name.
    .replace(/[有是]+$/, '').trim();
  if (raw === '' || /^(?:来源|外部|哪|哪些|什么|哪些来源)$/.test(raw)) {
    return { raw: '', source: '' };
  }
  const lower = raw.toLowerCase();
  const direct = KNOWLEDGE_SOURCES.find((source) => source === lower);
  if (direct !== undefined) return { raw, source: direct };
  for (const [source, aliases] of Object.entries(SOURCE_QUERY_ALIASES)) {
    if (aliases.some((alias) => alias === lower || alias === raw)) {
      return { raw, source };
    }
  }
  return { raw, source: '' };
}

/** The mapped source id after 来源/来自, or `''`. @param {any} query */
export function sourceFilterOf(query) {
  return sourceFilterInfo(query).source;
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
export function scopeOf(query) {
  const q = String(query ?? '');
  const tag = tagFilterOf(q);
  const sourceInfo = sourceFilterInfo(q);
  const source = sourceInfo.source;
  // The alias inside the tag/source name is part of that filter, not a category:
  // "标签项目事实有多少条" must not also add category = project_facts.
  let rest = q;
  if (tag !== '') rest = rest.split(tag).join(' ');
  if (sourceInfo.raw !== '') rest = rest.split(sourceInfo.raw).join(' ');
  else if (source !== '') rest = rest.split(source).join(' ');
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
export function scopeConditions(scope, skip = {}) {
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
export function describeScope(scope, skip = {}) {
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
  // The same applies to source/category filters: grouping by the dimension the
  // question already fixed would otherwise drop that filter and answer a
  // different, global distribution.
  const scope = scopeOf(q);
  if (target === 'tag' && scope.tag !== '') return '';
  if (target === 'source' && scope.source !== '') return '';
  if (target === 'category' && scope.category !== null) return '';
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
export function groupScopeOk(query, target) {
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
export function countGuard(query) {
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
  for (const [category, aliases] of Object.entries(CATEGORY_QUERY_ALIASES)) {
    if (aliases.some((alias) => {
      let from = 0;
      for (;;) {
        const index = value.indexOf(alias, from);
        if (index < 0) return false;
        if (asciiWordAt(value, alias, index)) return true;
        from = index + 1;
      }
    })) return category;
  }
  return null;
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
    // Remove only the count attached to 最近/最新. A global `[0-9]+` strip
    // turned "最近5条 8080 端口的记录" into a broad "端口" filter, and
    // "2FA 配置" into "FA 配置".
    .replace(/(?:最近|最新|近(?=\s*[0-9一二两三四五六七八九十百]))\s*(?:的)?\s*(?:有)?\s*(?:[0-9]+|[一二两三四五六七八九十百]+|几|多少)?\s*(?:条|篇|个|项)?/g, ' ')
    .replace(/列出|列一下|显示|查看|给我|帮我|请|有哪些|哪些|哪几条|几条|几篇|几个|几项|多少|关于|有关|相关|以及|和|与|及|在|对|把|记录|条目|文档|知识|内容|资料|全部|所有|的|了|呢|吧|条|篇|个|项/g, ' ')
    .replace(/[，。！？、,.!?：:；;\s]+/g, ' ')
    .trim();
  return stripped;
}
