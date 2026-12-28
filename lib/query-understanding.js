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
import { taggedText } from './egress.js';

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
  // Auxiliary-verb and clause glue that survives Chinese bigram tokenization.
  '能用', '还能', '用吗', '了吗', '修了', '那这', '再写', '被拒', '改成', '改为', '换成', '变成',
  '正常', '通过', '使用', '作为', '成为', '认为', '所有', '有些', '不同', '不断', '一直', '一定',
  '这样', '那样', '这次', '那次', '里面', '外面', '中间', '之后', '以前', '以后',
  // English glue.
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'is', 'are', 'was', 'were',
  'be', 'been', 'it', 'this', 'that', 'these', 'those', 'i', 'you', 'we', 'they', 'he', 'she', 'my',
  'your', 'our', 'their', 'what', 'which', 'how', 'why', 'when', 'where', 'do', 'does', 'did', 'can',
  'could', 'should', 'would', 'will', 'just', 'about', 'from', 'at', 'by', 'as', 'not', 'no', 'yes',
  'ok', 'okay', 'please', 'thanks',
]);

/**
 * Characters that are pure grammar in Chinese. A candidate segment is split at
 * these, so frequency counting works on whole words ("导出目录", "符号链接")
 * instead of the glue bigrams ("了吗", "修了", "那这") that dominate raw bigram
 * counts. Modal/auxiliary characters (能/会/要/可/应) stay out on purpose:
 * splitting on them would break real terms such as "功能", "性能", "重要".
 */
const FUNCTION_CHARS = new Set([
  '的', '了', '吗', '呢', '吧', '啊', '呀', '哦', '嘛', '着',
  '这', '那', '哪', '什', '么', '怎', '咋', '就', '也', '都', '还', '又', '再',
  '很', '太', '不', '没', '被', '把', '给', '让', '从', '和', '之', '其', '此', '该',
  '而', '且', '但', '我', '你', '他', '她', '它', '们', '是', '在', '有', '个', '些', '种',
]);

/** Locative/time suffixes split a run only when they are not its first char, so
 * "后台"/"前端"/"时间" survive while "重启后"/"启动时"/"目录下" split. */
const SUFFIX_CHARS = new Set(['后', '前', '时', '中', '里', '上', '下', '内', '外']);

/** Prepositions that bind to a following noun; stripped when the rest is an anchor. */
const PREP_PREFIX = new Set(['对', '跟', '用', '拿', '将', '按', '朝']);

/** Verbs/adverbs that glue onto a noun; split out so the noun stands alone. */
const SPLIT_TERMS = [
  '导致', '造成', '引起', '恢复', '过期', '重新', '完成', '出现', '发生', '发现', '看到', '觉得',
  '认为', '表示', '说明', '检查', '尝试', '开始', '继续', '能够', '使用', '通过', '作为', '成为',
  '进行', '得到', '变成', '以及', '或者', '并且', '而且', '不过', '只是', '还是', '就是', '没有',
  '一个', '这个', '那个', '这些', '那些', '时候', '知道', '感觉', '问题', '东西', '事情',
  '之后', '以前', '以后', '现在', '已经', '然后', '因为', '所以', '但是', '如果', '可以', '需要',
  '应该', '可能', '正常', '起来', '起不来', '以为', '一直', '马上', '有点', '比较', '非常',
  '特别', '其实', '当然', '首先', '最后', '同时', '目前', '固定', '直接', '指向', '改坏',
];
const SPLIT_RE = new RegExp(SPLIT_TERMS.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gu');

/** @param {string} value */
function hasFunctionChar(value) {
  for (const char of value) {
    if (FUNCTION_CHARS.has(char)) return true;
  }
  return false;
}

/**
 * @param {string} text
 * @returns {string[]} trimmed sentences, newest last
 */
function splitSentencesForAnchors(text) {
  return text.split(/[。！？!?；;\r\n]+/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length >= 2);
}

/**
 * Content words of the question itself: used both for follow-up anchors and
 * for the lexical-confidence hint in local search. Function characters and
 * glue words are removed so a question word like "怎么" cannot create a match.
 * @param {string} query
 * @returns {string[]}
 */
export function queryContentTerms(query) {
  const anchors = new Set();
  for (const token of tokenize(query)) {
    if (token.length < 2) continue;
    if (STOP_TERMS.has(token)) continue;
    if (hasFunctionChar(token)) continue;
    anchors.add(token);
  }
  return [...anchors];
}

/**
 * How much of the query's distinctive content is actually present in a hit.
 *
 * The store index includes category, tags and source in addition to the body;
 * coverage must inspect the same fields, otherwise a document retrieved by its
 * metadata looks "weak" and gets hidden by noise control. Match whole tokens,
 * not substrings: an English query term such as `ai` must not count inside
 * `maintain`.
 *
 * @param {string} query
 * @param {any} hit
 * @returns {{matched: string[], total: number, ratio: number}}
 */
export function contentCoverageOf(query, hit) {
  const terms = queryContentTerms(query);
  if (terms.length === 0) return { matched: [], total: 0, ratio: 1 };
  const tags = Array.isArray(hit?.tags) ? hit.tags.join(' ') : '';
  const haystack = [
    taggedText(hit?.text ?? ''),
    typeof hit?.source_text === 'string' ? hit.source_text : '',
    tags,
    String(hit?.category ?? ''),
    String(hit?.source ?? ''),
    String(hit?.url ?? ''),
  ].join(' ');
  const present = new Set(tokenize(haystack));
  const matched = terms.filter((term) => present.has(term));
  return { matched, total: terms.length, ratio: matched.length / terms.length };
}

/**
 * Enough evidence that a hit is about the query rather than merely sharing one
 * word. Long requests produce many overlapping Chinese bigrams, so two matching
 * terms are strong even when their percentage is low; a single incidental term
 * ("配置" in a long question) stays weak.
 *
 * @param {{matched?: string[], total?: number, ratio?: number}} coverage
 * @returns {boolean}
 */
export function isStrongContentCoverage(coverage) {
  const total = Number(coverage?.total);
  const matched = Array.isArray(coverage?.matched) ? coverage.matched.length : 0;
  if (!(total > 0)) return true;
  return Number(coverage?.ratio) >= 0.35 || matched >= 2;
}

/**
 * Stricter evidence for a synonym/particle variant. With only two content
 * terms, matching one of them is 50% but still says nothing about the
 * rewritten term (`port冲突怎么修` must not be "confirmed" by a document that
 * only contains `冲突`). A one-term query needs its one term; every longer
 * query needs at least two terms.
 *
 * @param {{matched?: string[], total?: number, ratio?: number}} coverage
 * @returns {boolean}
 */
export function isVariantConfirmedCoverage(coverage) {
  const total = Number(coverage?.total);
  const matched = Array.isArray(coverage?.matched) ? coverage.matched.length : 0;
  if (!(total > 0)) return true;
  return matched >= Math.min(2, total);
}

/**
 * The near-zero tail: one incidental term shared with a long query, or a tiny
 * fraction of a short one. Kept separate from the strong/weak boundary so a
 * one-term match that is actually a key noun (for example "部署") remains weak
 * but visible.
 *
 * @param {{matched?: string[], total?: number, ratio?: number}} coverage
 * @returns {boolean}
 */
export function isNoiseContentCoverage(coverage) {
  const total = Number(coverage?.total);
  const matched = Array.isArray(coverage?.matched) ? coverage.matched.length : 0;
  if (!(total > 0)) return false;
  return Number(coverage?.ratio) < 0.2 && matched < 2;
}

/**
 * @param {string} query
 */
export function isReferentialQuery(query) {
  return REFERENTIAL_RE.test(String(query ?? ''));
}

// Exact identifiers, paths and yes/no policy questions are where the local
// lexical index is strongest. Sending them through embedding + cross-encoder
// can reorder a correct exact hit below a topical neighbour (the benchmark's
// trap/provenance cases). “会不会” is deliberately *not* in this list: it asks
// about behaviour, and the reranker improved those paraphrases. “吧” is kept:
// it is a rhetorical confirmation, not an open question. Keep this list narrow:
// an open “how/why” question still uses RAG.
const EXACT_LOCAL_RE = /(?:https?:\/\/|[A-Za-z]:[\\/]|(?:^|\s)[\w.-]+\/[\w.-]+|\b\d{2,}\b|127\.0\.0\.1|0\.0\.0\.0|snapshot_id|Authorization|Bearer)/i;
const POLICY_LOCAL_RE = /(吗|吧|是否|能不能|要不要|可不可以|多少|默认|唯一|主存储)/u;

/**
 * Queries that should bypass embedding/rerank and stay on the local path.
 * This is a deterministic routing hint, not a correctness rule: if the local
 * path misses, the caller can still fall back to RAG explicitly.
 *
 * @param {string} query
 */
export function shouldPreferLocalQuery(query) {
  const text = String(query ?? '').trim();
  if (text === '') return false;
  return EXACT_LOCAL_RE.test(text) || POLICY_LOCAL_RE.test(text);
}

/**
 * The terms worth adding to a referential question, from the sentence(s) that
 * mention its anchor word ("bug", "端口") — or, when no anchor appears, from
 * the newest sentences. Candidates are whole content segments ("导出目录")
 * rather than frequency-counted bigrams, so particles cannot win.
 *
 * @param {string} contextText
 * @param {string} query
 * @param {number} [limit]
 * @returns {string[]}
 */
export function queryContextTerms(contextText, query, limit = 4) {
  const text = String(contextText ?? '');
  if (text.trim() === '') return [];
  const original = String(query ?? '');
  const sentences = splitSentencesForAnchors(text);
  if (sentences.length === 0) return [];
    const anchors = queryContentTerms(original);
  const anchorSentences = anchors.length === 0
    ? []
    : sentences.filter((sentence) => {
      const lower = sentence.toLowerCase();
      return anchors.some((anchor) => lower.includes(anchor));
    });
  const pool = anchorSentences.length > 0 ? anchorSentences : sentences.slice(-3);

  const queryTerms = new Set(tokenize(original));
  const anchorSet = new Set(anchors);
  /** @type {Map<string, {count: number, first: number}>} */
  const counts = new Map();

  /** @param {string} term @param {number} sentenceIndex @param {number} position */
  const add = (term, sentenceIndex, position) => {
    if (term.length < 2 || term.length > 16) return;
    if (STOP_TERMS.has(term)) return;
    if (queryTerms.has(term)) return;
    if (hasFunctionChar(term)) return;
    if (anchorSet.has(term)) return;
    // "对端口" is the preposition plus the anchor, not a term.
    if (term.length > 2 && PREP_PREFIX.has(term[0]) && anchorSet.has(term.slice(1))) return;
    const row = counts.get(term) ?? { count: 0, first: sentenceIndex * 10000 + position };
    row.count += 1;
    counts.set(term, row);
  };

  const asciiRe = /[A-Za-z][A-Za-z0-9_.-]{1,}/g;
  const cjkRe = /[\u4e00-\u9fff]+/g;
  for (let sentenceIndex = 0; sentenceIndex < pool.length; sentenceIndex += 1) {
    const sentence = pool[sentenceIndex];
    asciiRe.lastIndex = 0;
    let ascii = /** @type {RegExpExecArray | null} */ (asciiRe.exec(sentence));
    while (ascii !== null) {
      add(ascii[0].toLowerCase(), sentenceIndex, ascii.index);
      ascii = asciiRe.exec(sentence);
    }
    // Remove glue verbs/adverbs first so they cannot hold a noun phrase
    // together: "符号链接过期导致" -> "符号链接|".
    const normalized = sentence.replace(SPLIT_RE, '\u0001');
    cjkRe.lastIndex = 0;
    let run = /** @type {RegExpExecArray | null} */ (cjkRe.exec(normalized));
    while (run !== null) {
      const segmentText = run[0];
      const runStart = run.index;
      let start = -1;
      for (let offset = 0; offset <= segmentText.length; offset += 1) {
        const char = offset < segmentText.length ? segmentText[offset] : '';
        // 为 is glue only at the end of a run ("固定为"), not in "行为".
        const trailingWei = char === '为'
          && offset === segmentText.length - 1
          && !'行以自'.includes(segmentText[offset - 1] ?? '');
        const glue = char === '' || FUNCTION_CHARS.has(char)
          || (offset > 0 && SUFFIX_CHARS.has(char))
          || trailingWei;
        if (!glue && start < 0) start = offset;
        if (glue && start >= 0) {
          add(segmentText.slice(start, offset), sentenceIndex, runStart + start);
          start = -1;
        }
      }
      run = cjkRe.exec(normalized);
    }
  }

  const ranked = [...counts.entries()]
    .map(([term, row]) => ({
      term,
      score: row.count * 10 + Math.min(term.length, 6),
      first: row.first,
    }))
    .sort((left, right) => (right.score - left.score) || (right.first - left.first))
    .map((row) => row.term);

  // Keep the better-scored form when two candidates overlap ("导出目录" over
  // "目录", "端口" over "启动时端口"), so the expansion stays one term per idea.
  const kept = /** @type {string[]} */ ([]);
  for (const term of ranked) {
    if (kept.some((other) => other.includes(term) || term.includes(other))) continue;
    kept.push(term);
    if (kept.length >= limit) break;
  }
  return kept;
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
