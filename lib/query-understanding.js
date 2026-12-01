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
  ['监听', '绑定'],
  ['绑定', '监听'],
  ['公开', '可见'],
  ['可见', '公开'],
  ['令牌', 'token'],
  ['token', '令牌'],
  ['密钥', '凭据'],
  ['凭据', '密钥'],
  ['覆盖', '替换'],
  ['替换', '覆盖'],
  ['删除', '删掉'],
  ['删掉', '删除'],
  ['确认', '询问'],
  ['询问', '确认'],
  ['存档', '归档'],
  ['归档', '存档'],
  ['清理', '清出'],
  ['清出', '清理'],
  ['端口', 'port'],
  ['port', '端口'],
  ['唯一', '只有'],
  ['只有', '唯一'],
];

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
    const replaced = original.split(from).join(to);
    if (replaced !== original && !variants.includes(replaced)) variants.push(replaced);
    if (variants.length >= 3) break;
  }
  return variants.slice(0, 3);
}
