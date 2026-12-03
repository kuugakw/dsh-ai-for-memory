/**
 * Conservative answer-polarity check for yes/no style queries.
 *
 * This is deliberately a *warning*, not a truth oracle. Retrieval can put a
 * verified-but-wrong document first when it repeats the query's words; asking a
 * reranker to resolve that is asking it to decide facts it cannot see. What we
 * can detect locally is when two high-ranked documents talk about the same
 * subject but assert opposite states (default on/off, token needed/not needed,
 * unique/not unique, ...). Surface that ambiguity instead of silently trusting
 * top-1.
 */
import { tokenize } from './retrieval.js';
import { taggedText } from './egress.js';

const POLAR_QUERY = /(吗|吧|是否|是不是|会不会|能不能|可不可以|要不要|有没有|对不对|算不算)/;

const OPPOSITES = [
  [/默认(关闭|不开放|不能|禁止)/, /默认(开启|公开|可见|打开)/],
  [/不是[^。；]{0,8}唯一|不是唯一/, /(是|为)[^。；]{0,8}唯一|唯一数据源/],
  [/不需要[^。；]{0,8}令牌|无需[^。；]{0,8}令牌|不带令牌/, /必须[^。；]{0,8}令牌|需要[^。；]{0,8}令牌/],
  [/只绑定|不能绑定|不可绑定/, /可以绑定|能绑定|允许绑定/],
  [/默认不能|未开放|不公开|不能被其他对话检索/, /默认公开|默认可见|互相可见|所有对话可读/],
  [/只读/, /可写/],
  [/不需要确认|直接覆盖/, /需要确认|先询问/],
  [/不保留|直接删除|直接丢弃/, /保留|存档/],
];

const STOP = new Set([
  '默认', '可以', '不能', '需要', '不要', '必须', '是否', '已经', '所有', '一个',
  '这个', '那个', '使用', '什么', '怎么', '哪里', '多少', '没有', '不是', '就是',
  '本机', '请求', '工具', '固定', '设置', '保存', '支持', '允许', '直接', '进行',
  '自己的', '这个的', '时候', '之前', '之后', '还是', '以及', '或者', '并且',
]);

/** @param {any} row */
function textOf(row) {
  // Store rows can carry a frozen tagMemory marker whose toString throws by
  // design. This module is fed RRF output, so it must use the boundary helper
  // before treating text as a string.
  return String(taggedText(row?.text ?? row?.doc?.text ?? ''));
}

/** @param {string} text */
function subjectTokens(text) {
  return new Set(tokenize(text).filter((token) => token.length >= 2
    && !STOP.has(token)
    && !/^\d+$/.test(token)));
}

/** @param {string} left @param {string} right */
function hasOppositePair(left, right) {
  for (const [negative, positive] of OPPOSITES) {
    if (negative.test(left) && positive.test(right)) return true;
    if (positive.test(left) && negative.test(right)) return true;
  }
  return false;
}

/** @param {string} query */
export function isPolarQuery(query) {
  return POLAR_QUERY.test(String(query ?? ''));
}

/**
 * Find pairs of top-ranked documents that share a subject but assert opposite
 * states. Returns [] for non-polar queries and for results without enough
 * shared subject matter.
 *
 * @param {any[]} rows
 * @param {string} query
 */
export function detectPolarityConflicts(rows, query) {
  if (!isPolarQuery(query)) return [];
  const top = (Array.isArray(rows) ? rows : []).slice(0, 5);
  /** @type {any[]} */
  const conflicts = [];
  for (let left = 0; left < top.length; left += 1) {
    for (let right = left + 1; right < top.length; right += 1) {
      const a = top[left];
      const b = top[right];
      const aText = textOf(a);
      const bText = textOf(b);
      if (aText === '' || bText === '') continue;
      const aTokens = subjectTokens(aText);
      const bTokens = subjectTokens(bText);
      const shared = [...aTokens].filter((token) => bTokens.has(token));
      // One shared content word is enough when the two sentences assert
      // opposite states: "不能绑定 0.0.0.0" / "可以绑定 0.0.0.0" only share
      // "绑定". Requiring two lost exactly the binding/port conflicts the
      // warning exists to surface. STOP keeps function words out, and the
      // OPPOSITES pair still gates on an actual polarity flip.
      if (shared.length === 0) continue;
      if (!hasOppositePair(aText, bText)) continue;
      conflicts.push({
        left: a?.doc_id ?? a?.doc?.doc_id ?? '',
        right: b?.doc_id ?? b?.doc?.doc_id ?? '',
        shared: shared.slice(0, 6),
      });
    }
  }
  return conflicts;
}
