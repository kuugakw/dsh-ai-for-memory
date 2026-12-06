/**
 * Lightweight, deterministic query understanding for retrieval.
 *
 * This is deliberately not an LLM rewrite: the plugin works without a chat
 * model and the query expansion must stay inspectable and cheap. It only
 * removes a trailing question particle and applies a small, high-confidence
 * synonym map; the original query always remains first, so a bad expansion can
 * never replace the user's words.
 *
 * The second half expands a *referential* short question ("上次那个 bug") with
 * terms taken from the conversation that preceded it: the user rarely repeats
 * the noun they mean, but the recent turns usually contain it. This is still
 * deterministic and only ever appends terms.
 */

import { tokenize } from './retrieval.js';

const TRAILING_PARTICLE = /(吗|呢|吧|么)\s*$/u;

const SYNONYMS = [
  ['令牌', 'token'],
  ['token', '令牌'],
  ['端口', 'port'],
  ['port', '端口'],
  ['删除', '删掉'],
  ['删掉', '删除'],
];

/**
 * A question that points back at something already discussed: "上次那个 bug",
 * "刚才那个端口冲突". Only these questions borrow terms from context; a normal
 * question is already self-contained.
 */
const REFERENTIAL_RE = /(上次|上回|之前|刚才|刚刚|前面|上一条|上一轮|那个|那件|那条|那篇|接着|继续)/u;

/** Formatting labels and generic words that appear in rendered turns. */
const STOP_TERMS = new Set([
  // Render labels.
  '用户', '助手', '工具', '结果', '内容', '调用', '函数', '参数', '返回', '输入', '输出', '信息', '数据',
  // Referential / conversational glue.
  '那个', '这个', '这些', '那些', '上次', '上回', '之前', '刚才', '刚刚', '前面', '上面', '后面', '下面',
  '我们', '你们', '他们', '自己', '事情', '东西', '问题', '一下', '看看', '记得', '有没有', '还是', '就是',
  '然后', '现在', '还有', '时候', '知道', '感觉', '觉得', '因为', '所以', '但是', '如果', '已经', '可能',
  '应该', '进行', '一个', '一些', '怎么', '什么', '为什么', '可以', '需要', '帮我', '有关', '关于',
  // English glue.
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'is', 'are', 'was', 'were',
  'be', 'been', 'it', 'this', 'that', 'these', 'those', 'i', 'you', 'we', 'they', 'he', 'she', 'my',
  'your', 'our', 'their', 'what', 'which', 'how', 'why', 'when', 'where', 'do', 'does', 'did', 'can',
  'could', 'should', 'would', 'will', 'just', 'about', 'from', 'at', 'by', 'as', 'not', 'no', 'yes',
  'ok', 'okay', 'please', 'thanks',
]);

/**
 * @param {string} query
 */
export function isReferentialQuery(query) {
  return REFERENTIAL_RE.test(String(query ?? ''));
}

/**
 * Terms from `contextText` worth adding to `query`, newest/most frequent first.
 *
 * Tokens follow the retrieval tokenizer (Latin words + Chinese uni/bi-grams),
 * so every returned term is guaranteed to exist in the same vocabulary the
 * documents were indexed with.
 *
 * @param {string} contextText
 * @param {string} query
 * @param {number} [limit]
 * @returns {string[]}
 */
export function queryContextTerms(contextText, query, limit = 4) {
  const queryTerms = new Set(tokenize(query));
  /** @type {Map<string, {count: number, last: number}>} */
  const counts = new Map();
  const tokens = tokenize(String(contextText ?? ''));
  for (let index = 0; index < tokens.length; index += 1) {
    const term = tokens[index];
    if (term.length < 2) continue;
    if (/^\d+$/.test(term)) continue;
    if (STOP_TERMS.has(term)) continue;
    if (queryTerms.has(term)) continue;
    const row = counts.get(term) ?? { count: 0, last: -1 };
    row.count += 1;
    row.last = index;
    counts.set(term, row);
  }
  return [...counts.entries()]
    .sort((left, right) => (right[1].count - left[1].count) || (right[1].last - left[1].last))
    .slice(0, limit)
    .map(([term]) => term);
}

/**
 * Expand a referential, short question with terms from the preceding turns.
 *
 * Returns `null` when the question is not referential, is too long to be a
 * pointer ("上次你说过那个…然后我们讨论了很长一段"), or the context adds nothing.
 * The original query always stays first; callers append the result at a lower
 * weight or as a fill-only variant, so it cannot replace the user's words.
 *
 * @param {string} query
 * @param {string} contextText
 * @returns {string|null}
 */
export function expandQueryWithContext(query, contextText) {
  const original = String(query ?? '').trim();
  if (original === '' || typeof contextText !== 'string' || contextText.trim() === '') return null;
  if (!isReferentialQuery(original)) return null;
  if (original.replace(/\s+/gu, '').length > 24) return null;
  const terms = queryContextTerms(contextText, original);
  if (terms.length === 0) return null;
  return `${original} ${terms.join(' ')}`;
}

/**
 * Replace a synonym without turning substrings into noise. ASCII terms need a
 * word boundary: `port` must not rewrite `report` to `re端口`.
 * @param {string} text
 * @param {string} from
 * @param {string} to
 */
function replaceSynonym(text, from, to) {
  if (!/^[a-z]+$/i.test(from)) return text.split(from).join(to);
  const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`\\b${escaped}\\b`, 'gi'), to);
}

/**
 * @param {string} query
 * @returns {string[]} original first, then at most two deterministic variants
 */
export function queryVariants(query) {
  const original = String(query ?? '').trim();
  if (original === '') return [];
  /** @type {string[]} */
  const variants = [original];
  const stripped = original.replace(TRAILING_PARTICLE, '').trim();
  if (stripped !== '' && stripped !== original) variants.push(stripped);
  for (const [from, to] of SYNONYMS) {
    if (!original.includes(from)) continue;
    const replaced = replaceSynonym(original, from, to);
    if (replaced !== original && !variants.includes(replaced)) variants.push(replaced);
    if (variants.length >= 3) break;
  }
  return variants.slice(0, 3);
}
