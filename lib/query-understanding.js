/**
 * Lightweight, deterministic query understanding for retrieval.
 *
 * This is deliberately not an LLM rewrite: the plugin works without a chat
 * model and the query expansion must stay inspectable and cheap. It only
 * removes a trailing question particle and applies a small, high-confidence
 * synonym map; the original query always remains first, so a bad expansion can
 * never replace the user's words.
 */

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
