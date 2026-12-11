/**
 * Deterministic claim-level conflict detection.
 *
 * The lexical conflict gate in `knowledge.js` only sees token overlap: two
 * documents can contradict each other while sharing almost no words, and two
 * documents can share many words without disagreeing. This module adds a
 * narrower, testable signal: same subject area + opposite assertion for a known
 * claim shape (default state, token requirement, uniqueness, scope, binding,
 * archive semantics, numeric attribute).
 *
 * It is intentionally conservative. It does NOT decide which side is true and
 * it is not a semantic parser; a miss is preferable to blocking a legitimate
 * write. The read path uses the result to surface ambiguity, not to silently
 * re-rank one side as the winner.
 */
import { contentTokens } from './similarity.js';
import { taggedText } from './egress.js';

const STOP = new Set([
  '默认', '可以', '不能', '需要', '不要', '必须', '是否', '已经', '所有', '一个',
  '这个', '那个', '使用', '什么', '怎么', '哪里', '多少', '没有', '不是', '就是',
  '本机', '请求', '工具', '设置', '支持', '允许', '直接', '进行', '时候', '之前',
  '之后', '还是', '以及', '或者', '并且', '其中', '只是', '不是', '就是', '不会',
  '不能', '不可', '只能', '所有', '任何', '每个', '默认', '仍然', '还是',
]);

/**
 * Each signal is an independent aspect. Keeping the aspects separate matters:
 * a document can say "默认关闭" and "必须带令牌" while its neighbour says
 * "默认开启" and "不需要令牌"; combining the whole sentence into one polarity
 * check would see both sides in each document and miss the contradiction.
 */
const SIGNALS = Object.freeze([
  {
    type: 'default-state',
    left: /默认[^，。；]{0,6}(关闭|不开放|不公开|不可见|禁止|不能)/,
    right: /默认[^，。；]{0,6}(开启|打开|公开|可见|允许|可以)/,
  },
  {
    type: 'token-requirement',
    left: /(?:不需要|无需|不必|免)[^，。；]{0,12}(令牌|鉴权|授权)/,
    right: /(?<!不)(?:必须|需要)[^，。；]{0,40}(令牌|鉴权|授权)/,
  },
  {
    type: 'uniqueness',
    left: /(?:不是|并非)[^，。；]{0,12}唯一|(?:只是|仅为)[^，。；]{0,12}(?:镜像|可选|视图)/,
    right: /^(?![^。；]*不是[^，。；]{0,8}唯一)[^。；]*唯一[^，。；]{0,8}(?:数据源|存储|来源)/,
  },
  {
    type: 'confirm-before-overwrite',
    left: /(?<!不)(?:需要|必须)[^，。；]{0,8}(?:确认|询问)|保留[^，。；]{0,8}(?:旧值|previous)/,
    right: /(?:不需要|无需)[^，。；]{0,8}(?:确认|询问)|直接[^，。；]{0,8}(?:覆盖|替换)|不保留/,
  },
  {
    type: 'scope',
    left: /(?:未开放|不公开|私有)[^。；]{0,16}(?:对话|检索|可见)|不能[^。；]{0,16}(?:其他对话|跨对话)/,
    right: /(?:所有对话|跨对话)[^。；]{0,16}(?:可见|检索|公开)|默认[^。；]{0,8}(?:公开|可见)/,
  },
  {
    type: 'binding',
    left: /(?:只|仅)[^。；]{0,6}(?:绑定|监听)|不能[^。；]{0,8}(?:绑定|监听)/,
    right: /(?:可以|能)[^。；]{0,8}(?:绑定|监听)|(?:绑定|监听)[^。；]{0,8}0\.0\.0\.0/,
  },
  {
    type: 'archive-semantics',
    left: /快照[^。；]{0,12}(?:就是|等于)[^。；]{0,12}(?:归档|副本)|快照[^。；]{0,12}只能[^。；]{0,12}最近/,
    right: /快照[^。；]{0,12}(?:另一层|不是[^。；]{0,12}归档)|上下文存档[^。；]{0,12}另一层/,
  },
  {
    type: 'restore-budget',
    left: /(?:按|(?<!不)受)[^，。；]{0,8}(?:预算|上限)|分批|从尾部/,
    right: /(?<!不)整份[^，。；]{0,12}(?:注入|恢复)|一次性[^，。；]{0,12}(?:注入|恢复)|不受[^，。；]{0,8}预算/,
  },
  {
    type: 'export-authorization',
    left: /(?<!不)(?:需要|必须)[^，。；]{0,10}(?:授权|能力)|未授权[^，。；]{0,8}拒绝/,
    right: /(?:不需要|无需)[^，。；]{0,10}(?:授权|能力)|随时[^，。；]{0,8}(?:下载|导出)/,
  },
  {
    type: 'cleanup-archive',
    left: /(?:先|会)[^，。；]{0,8}(?:生成|写|压成|保存)[^，。；]{0,4}存档|清出[^，。；]{0,8}(?:restore|恢复|调回)/,
    right: /直接[^。；]{0,8}(?:丢弃|删除)|不生成[^。；]{0,8}存档/,
  },
]);

/**
 * Attributes whose value is a bare number, not a unit-bearing quantity.
 * `版本` is deliberately absent: "22" and "22.15" are usually compatible
 * ranges, not opposite claims. `大小`/`长度`/`超时` are absent because their
 * unit is part of the value (`1 GB` vs `1024 MB`), and comparing raw digits
 * there produces exactly the kind of stable false positive this gate is meant
 * to avoid.
 */
const NUMERIC_ATTRIBUTES = Object.freeze(['端口', '预算', '阈值', '上限', '下限', '重试', '并发']);
const NUMERIC_ATTRIBUTE_SET = new Set(NUMERIC_ATTRIBUTES);

/**
 * These attributes are not compared as bare numbers (their unit is part of
 * the value, or a version prefix is compatible), but they still terminate the
 * current numeric attribute. Without this, "端口 8081 超时 30000" would put
 * 30000 into the port's value set.
 */
const ATTRIBUTE_BOUNDARIES = Object.freeze([
  ...NUMERIC_ATTRIBUTES,
  '版本', '超时', '大小', '长度',
]);

/**
 * One tokenizer for numeric claims. Attribute names, numbers and clause
 * boundaries are alternatives in the same scan, so the parser has one state
 * machine: the current attribute owns numbers until the next attribute or
 * punctuation. This replaces the old three-layer regex pipeline (attribute
 * scan -> tail slice/split -> second attribute search -> number scan), whose
 * behavior depended on how those layers happened to interact.
 */
const NUMERIC_TOKEN_RE = new RegExp(
  `(${ATTRIBUTE_BOUNDARIES.join('|')})|(\\d+(?:[.,]\\d+)*)|([,，。；;\\n])`,
  'g',
);

/** @param {any} text @returns {string} */
function normalize(text) {
  return String(taggedText(text ?? '')).replace(/\s+/g, ' ').trim();
}

/**
 * Values stated near each numeric attribute in one text, keyed by attribute.
 *
 * The scan is deliberately clause-local: an attribute owns the numbers that
 * follow it until the next attribute or punctuation. A number in a different
 * clause (or under a different attribute) never enters this attribute's set,
 * and a normal query path cannot accidentally compare unrelated digits.
 *
 * @param {string} text
 * @returns {Map<string, Set<string>>}
 */
function numericClaimsOf(text) {
  /** @type {Map<string, Set<string>>} */
  const claims = new Map();
  /** @type {string|null} */
  let attribute = null;
  for (const token of text.matchAll(NUMERIC_TOKEN_RE)) {
    if (token[1] !== undefined) {
      attribute = NUMERIC_ATTRIBUTE_SET.has(token[1]) ? token[1] : null;
      continue;
    }
    if (token[3] !== undefined) {
      attribute = null;
      continue;
    }
    if (attribute === null || token[2] === undefined) continue;
    const raw = token[2].replace(/,/g, '');
    const numeric = Number(raw);
    const value = Number.isFinite(numeric) ? String(numeric) : raw;
    const bucket = claims.get(attribute) ?? new Set();
    bucket.add(value);
    claims.set(attribute, bucket);
  }
  return claims;
}

/**
 * A numeric conflict requires the *same* attribute on both sides and a
 * disjoint value set. An overlap is not a contradiction: "端口 8080/8081"
 * against "端口 8081" agrees on every value it names.
 *
 * @param {Map<string, Set<string>>} left
 * @param {Map<string, Set<string>>} right
 */
function hasNumericConflict(left, right) {
  for (const [attribute, values] of left) {
    const other = right.get(attribute);
    if (!other || other.size === 0) continue;
    if (![...values].some((value) => other.has(value))) return true;
  }
  return false;
}

/** @param {string} text @returns {Set<string>} */
function subjectTokens(text) {
  // A couple of project-local aliases, not a general thesaurus: the recall
  // fixture says "llama-server 只绑定" on one side and "引擎默认监听" on the
  // other, so without this normalization the two texts share no subject token.
  const canonical = text
    .replace(/llama[- ]?server/gi, '引擎')
    .replace(/监听/g, '绑定');
  return new Set([...contentTokens(canonical)].filter((token) => !STOP.has(token)));
}

/**
 * Extract every comparison input once, before any pairwise work.
 *
 * @typedef {Object} ClaimAnalysis
 * @property {string} text
 * @property {Set<string>} tokens
 * @property {Map<string, {left: boolean, right: boolean}>} sides
 * @property {Map<string, Set<string>>} numeric
 */

/**
 * @param {any} raw
 * @returns {ClaimAnalysis}
 */
function analyzeClaimText(raw) {
  const text = normalize(raw);
  const sides = new Map();
  for (const signal of SIGNALS) {
    sides.set(signal.type, {
      left: signal.left.test(text),
      right: signal.right.test(text),
    });
  }
  return {
    text,
    tokens: subjectTokens(text),
    sides,
    numeric: numericClaimsOf(text),
  };
}

/**
 * Compare two already-extracted analyses. No regex runs in this phase, so the
 * decision cannot depend on regex ordering or stale lastIndex state.
 *
 * @param {ClaimAnalysis} left
 * @param {ClaimAnalysis} right
 * @returns {{type: string, shared: string[]}|null}
 */
function compareAnalyses(left, right) {
  if (left.text === '' || right.text === '' || left.text === right.text) return null;
  const shared = [...left.tokens].filter((token) => right.tokens.has(token)).slice(0, 8);
  // One shared token is often a category word ("知识", "快照") rather than the
  // subject. Two keeps the gate from firing on unrelated docs that both mention
  // the same broad noun.
  if (shared.length < 2) return null;

  /** @type {string[]} */
  const types = [];
  for (const [type, side] of left.sides) {
    const other = right.sides.get(type);
    if (!other) continue;
    // Compare only clean sides: a document that discusses both sides of the
    // same aspect ("默认开启后可以关闭") is not a reliable vote for either.
    const cleanLeft = side.left && !side.right;
    const cleanRight = side.right && !side.left;
    const otherCleanLeft = other.left && !other.right;
    const otherCleanRight = other.right && !other.left;
    if ((cleanLeft && otherCleanRight) || (cleanRight && otherCleanLeft)) {
      types.push(type);
    }
  }

  // Numeric conflict for the same attribute, not the same number set. This
  // still catches "端口 8080" vs "端口 8081" without treating every unrelated
  // number in two documents as a disagreement.
  if (hasNumericConflict(left.numeric, right.numeric)) {
    types.push('numeric-value');
  }

  if (types.length === 0) return null;
  return { type: [...new Set(types)].join('+'), shared };
}

/**
 * Compare two claim texts. Returns null unless they share a subject and assert
 * opposite sides of at least one known claim aspect.
 *
 * @param {any} first
 * @param {any} second
 * @returns {{type: string, shared: string[]}|null}
 */
export function detectClaimConflict(first, second) {
  return compareAnalyses(analyzeClaimText(first), analyzeClaimText(second));
}

/**
 * Detect contradiction pairs in a ranked result set. The caller uses this as a
 * warning/provenance signal; it must not pick a winner.
 *
 * @param {any[]} rows
 * @returns {Array<{left: string, right: string, type: string, shared: string[]}>}
 */
export function detectClaimConflicts(rows) {
  const top = (Array.isArray(rows) ? rows : []).slice(0, 8);
  const analyses = top.map((row) => analyzeClaimText(row?.text ?? row?.doc?.text));
  const conflicts = [];
  for (let left = 0; left < top.length; left += 1) {
    for (let right = left + 1; right < top.length; right += 1) {
      const a = top[left];
      const b = top[right];
      const detected = compareAnalyses(analyses[left], analyses[right]);
      if (!detected) continue;
      conflicts.push({
        left: String(a?.doc_id ?? a?.doc?.doc_id ?? ''),
        right: String(b?.doc_id ?? b?.doc?.doc_id ?? ''),
        type: detected.type,
        shared: detected.shared,
      });
    }
  }
  return conflicts;
}
