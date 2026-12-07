// @ts-check
/**
 * Topic similarity for similarity-aware context clearing.
 *
 * Context clearing must not be recency-only: a long conversation hops between
 * topics, and the older turns that still belong to the current topic are the
 * cheapest context to keep verbatim. This module answers one question for one
 * finished turn:
 *
 *   how much does this turn share a topic with the current turn (and the one
 *   before it), compared with where the conversation has moved since?
 *
 * The metric is deliberately dependency-free and deterministic, reusing the
 * local BM25/hashing vocabulary in `retrieval.js`:
 *
 * - **lexical overlap** — shared content tokens (CJK bigrams and Latin words of
 *   three or more characters; single Han characters and Latin function words
 *   are dropped). This dominates the score because it is the signal that
 *   actually separates topics: lexically disjoint long turns score 0.00,
 *   same-topic pairs score ≈0.2–0.5.
 * - **hashed-vector cosine** — a small tie-breaker for paraphrases that share
 *   few exact tokens. It is computed over **content tokens only**: including
 *   function words made two unrelated English turns score ≈0.38 from
 *   "the/and/with/so" alone, which is exactly the “everything looks related”
 *   failure the floor is meant to prevent. It still only counts above 0.60.
 *
 * Known limitation (conservative direction): turns that reuse a sentence
 * template — “我需要先确认这个方案…，因为现在的情况…” vs “我需要先查一下天气…，因为现在的情况…”
 * — share many function-word bigrams and still score high. Such turns are kept
 * rather than cleared; clearing less is recoverable, clearing a live topic is
 * not. The adversarial cases are pinned in `test/core.test.mjs`.
 *
 * The result is a number in roughly `[0, 0.9]`; `SIMILARITY_DEFAULT` is the
 * keep/clear threshold.
 */

import { buildVectorFromTokens, cosineFixed, tokenize } from './retrieval.js';

/**
 * Default threshold: below it a turn counts as a different topic.
 *
 * Calibrated on long, realistic Chinese turns (each side 80–120 content
 * tokens): same-topic pairs score well above 0.05, lexically disjoint pairs
 * score 0.00. Short and English turns are now covered by the same floor (see
 * the adversarial tests), but a pair that shares only one content token scores
 * 0 on purpose: one word is not evidence of a shared topic.
 */
export const SIMILARITY_DEFAULT = 0.05;

const HAN = /[\u3400-\u9fff\uf900-\ufaff]/;

/**
 * Latin function words carry grammar, not topic. Dropping them is what makes
 * English turns comparable at all: two unrelated sentences that both contain
 * "the/and/with/so" otherwise look like they share vocabulary.
 */
const LATIN_STOPWORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'any', 'can', 'had',
  'her', 'was', 'one', 'our', 'out', 'has', 'him', 'his', 'how', 'its', 'may',
  'new', 'now', 'old', 'see', 'two', 'way', 'who', 'she', 'too', 'use', 'man',
  'www', 'http', 'https', 'com', 'org', 'net', 'via', 'etc', 'per',
  'their', 'them', 'they', 'your', 'also', 'just', 'only', 'more', 'most',
  'some', 'such', 'very', 'well', 'even', 'still', 'both', 'each', 'other',
  'another', 'every', 'what', 'when', 'where', 'which', 'while', 'there',
  'then', 'than', 'into', 'over', 'under', 'about', 'after', 'before',
  'between', 'during', 'through', 'against', 'among', 'from', 'with', 'this',
  'that', 'these', 'those', 'will', 'would', 'should', 'could', 'might',
  'must', 'been', 'being', 'have', 'having', 'does', 'did', 'doing', 'done',
  'were', 'is', 'are', 'was',
]);

/**
 * Minimum shared content tokens before Dice overlap counts.
 *
 * One shared word among ten is not a shared topic; without this, any two
 * English sentences sharing "new"/"test" cleared the 0.05 floor.
 */
const MIN_SHARED_CONTENT_TOKENS = 2;

/** Cosine below this floor carries no topical signal. */
const COSINE_FLOOR = 0.6;

/** Cosine span above the floor that maps to a full-strength tie-breaker. */
const COSINE_SPAN = 0.4;

/** Weight of the cosine tie-breaker inside the final score. */
const COSINE_WEIGHT = 0.15;

/**
 * Content tokens of one text: CJK bigrams and Latin words of at least three
 * characters. Single Han characters and Latin function words are dropped
 * because they are shared by every topic.
 *
 * @param {string} text
 * @returns {Set<string>}
 */
export function contentTokens(text) {
  const out = new Set();
  for (const token of tokenize(text)) {
    if (HAN.test(token) ? token.length < 2 : token.length < 3) continue;
    if (!HAN.test(token) && LATIN_STOPWORDS.has(token)) continue;
    out.add(token);
  }
  return out;
}

/**
 * Clamp a number into `[low, high]`, tolerating `undefined`/`NaN`.
 *
 * @param {number} value
 * @param {number} low
 * @param {number} high
 * @param {number} fallback
 */
function clamp(value, low, high, fallback) {
  const number = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.min(high, Math.max(low, number));
}

/** Shared content tokens plus both token sets. */
/** @param {any} left @param {any} right */
function overlapOf(left, right) {
  const a = contentTokens(left);
  const b = contentTokens(right);
  if (a.size === 0 || b.size === 0) return { a, b, shared: 0 };
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return { a, b, shared };
}

/**
 * Share of content tokens that two texts have in common (Sørensen–Dice).
 *
 * Dice is symmetric and cannot be inflated by a very short side, which matters
 * because short acknowledgements ("继续", "好的") sit next to every topic.
 *
 * @param {string} left
 * @param {string} right
 * @returns {number} `0` when either side has no content token.
 */
export function lexicalOverlap(left, right) {
  const { a, b, shared } = overlapOf(left, right);
  if (a.size === 0 || b.size === 0) return 0;
  return (2 * shared) / (a.size + b.size);
}

/**
 * Topical similarity of two texts, in roughly `[0, 0.9]`.
 *
 * @param {string} left
 * @param {string} right
 * @returns {number} `0` when either side is empty.
 */
export function topicSimilarity(left, right) {
  const a = String(left ?? '');
  const b = String(right ?? '');
  if (a.trim() === '' || b.trim() === '') return 0;
  const { a: tokensA, b: tokensB, shared } = overlapOf(a, b);
  if (tokensA.size === 0 || tokensB.size === 0) return 0;
  const lexical = shared >= MIN_SHARED_CONTENT_TOKENS
    ? (2 * shared) / (tokensA.size + tokensB.size)
    : 0;
  // The tie-breaker sees the same content vocabulary, not function words.
  const cos = cosineFixed(buildVectorFromTokens([...tokensA]), buildVectorFromTokens([...tokensB]));
  const cosineTerm = cos <= COSINE_FLOOR ? 0 : Math.min(1, (cos - COSINE_FLOOR) / COSINE_SPAN);
  return lexical + COSINE_WEIGHT * cosineTerm;
}

/** Text a turn contributes to the topic comparison. */
/** @param {any} turn */
export function textOfTurn(turn) {
  if (!turn) return '';
  if (typeof turn.text === 'string') return turn.text;
  const parts = [];
  if (turn.user) parts.push(String(turn.user));
  if (turn.assistant) parts.push(String(turn.assistant));
  return parts.join('\n');
}

/**
 * Split finished turns into the ones that still match the current topic and
 * the ones the conversation has moved away from.
 *
 * The last `keepRecent` turns are always kept: they are the current topic and
 * its immediate predecessor, and clearing them is exactly the behaviour this
 * policy exists to avoid. Every older turn is scored against the last
 * `anchorTurns` turns (the current one and the previous one by default) and
 * kept when its best score reaches `threshold`.
 *
 * @param {Array<{turn: number, user?: string, assistant?: string, text?: string,
 *   chars?: number, seqs?: number[]}>} turns - oldest first.
 * @param {{threshold?: number, keepRecent?: number, anchorTurns?: number, [key: string]: any}} [options]
 * @returns {{keep: Array<object>, clear: Array<any>, anchors: number[],
 *   threshold: number, keepRecent: number}}
 *   `keep` and `clear` hold shallow copies carrying `similarity`, so callers
 *   can log why one turn survived and another did not.
 */
export function selectTurnsByTopic(turns, options = /** @type {any} */ ({})) {
  const list = Array.isArray(turns) ? turns.filter((turn) => turn && typeof turn === 'object') : [];
  const threshold = clamp(options.threshold ?? SIMILARITY_DEFAULT, 0.01, 0.95, SIMILARITY_DEFAULT);
  const keepRecent = Math.round(clamp(options.keepRecent ?? 2, 1, 50, 2));
  const anchorTurns = Math.round(clamp(options.anchorTurns ?? 2, 1, 10, 2));
  const anchorStart = Math.max(0, list.length - Math.min(anchorTurns, list.length));
  const anchors = list.slice(anchorStart).map((turn) => turn.turn);
  const anchorTexts = list.slice(anchorStart).map(textOfTurn).filter((text) => text !== '');
  const keepEdge = Math.max(0, list.length - keepRecent);

  const keep = [];
  const clear = [];
  for (let index = 0; index < list.length; index += 1) {
    const turn = list[index];
    if (index >= keepEdge) {
      keep.push({ ...turn, similarity: 1, keptBy: 'recent' });
      continue;
    }
    const text = textOfTurn(turn);
    let score = 0;
    for (const anchor of anchorTexts) {
      const candidate = topicSimilarity(text, anchor);
      if (candidate > score) score = candidate;
    }
    if (score >= threshold) keep.push({ ...turn, similarity: score, keptBy: 'topic' });
    else clear.push({ ...turn, similarity: score, keptBy: 'topic' });
  }

  return { keep, clear, anchors, threshold, keepRecent };
}

/**
 * Human-readable reason for one cleared run, used in the model-facing note that
 * replaces it.
 *
 * @param {Array<{turn: number}>} turns - cleared turns, oldest first.
 * @param {number} similarity - best similarity of the run (the highest score
 *   inside it, so the note never claims more distance than the run has).
 * @returns {string}
 */
export function describeTurns(turns, similarity) {
  const numbers = turns.map((turn) => turn.turn).filter((turn) => Number.isInteger(turn));
  if (numbers.length === 0) return '更早的若干轮';
  const first = numbers[0];
  const last = numbers[numbers.length - 1];
  const span = first === last ? `第 ${first} 轮` : `第 ${first}-${last} 轮`;
  const score = Number.isFinite(similarity) ? similarity.toFixed(2) : '0.00';
  return `${span}（与当前话题相似度 ${score}）`;
}
