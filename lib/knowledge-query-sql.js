/**
 * Knowledge query SQL: translation and the read-only safety guards.
 *
 * Split out of knowledge-query.js; the public API stays re-exported there.
 */

import { SQL_MAX_ROWS, METRIC_RE, OPEN_RE, OPEN_STRONG_RE, ID_RE, RAW_SQL_RE, RECENT_RE, RECENT_COUNT_RE, parseCountToken, stripCategoryWords, TAG_MATCH_SQL, scopeOf, scopeConditions, describeScope, groupByTarget, groupScopeOk, countGuard, categoryOf, recentSubjectOf, sourceFilterInfo, CONTENT_NOUNS } from './knowledge-query-parse.js';

export const FORBIDDEN_SQL_FUNCTIONS = new Set([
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
 * Translate one question into a read-only SQL plan, or `null` when unsure.
 *
 * @param {any} query
 * @param {{limit?: number}} [options] requested row window for listing plans;
 *   the caller's `top_k` reaches SQL here instead of a fixed LIMIT 20.
 */
export function translateToSql(query, options = {}) {
  const q = String(query ?? '').trim();
  if (q === '') return null;
  const requested = Number(options?.limit);
  const hasListLimit = Number.isInteger(requested) && requested > 0;
  const listLimit = hasListLimit ? Math.min(SQL_MAX_ROWS, requested) : 20;
  // An explicit source value that is not a stored id must not become
  // `source = '网页'` and a confident zero. Refuse the plan so the caller
  // falls back to retrieval and the user sees evidence instead of a fake count.
  const sourceInfo = sourceFilterInfo(q);
  if (sourceInfo.raw !== '' && sourceInfo.source === '') return null;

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
        sql: `SELECT doc_id, category, provenance, verified, text FROM knowledge_docs WHERE ${where} ORDER BY updated_at DESC LIMIT ${listLimit}`,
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
          + ` WHERE ${where.join(' AND ')} GROUP BY j.value ORDER BY n DESC, label ASC LIMIT ${SQL_MAX_ROWS}`,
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
        + ` GROUP BY ${groupBy} ORDER BY n DESC, label ASC LIMIT ${SQL_MAX_ROWS}`,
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
      ...(target === 'source' ? ['source <> \'\''] : []),
      ...(target === 'category' ? ['category <> \'\''] : []),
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
    const limit = parsed > 0
      ? (hasListLimit ? Math.min(parsed, listLimit) : Math.min(parsed, SQL_MAX_ROWS))
      : (hasListLimit ? listLimit : 10);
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
      // `instr` is exact substring, so `%`/`_` in a subject such as
      // "100% 覆盖" or "2FA 配置" cannot become SQL wildcards.
      where.push('(instr(tags, ?) > 0 OR instr(text, ?) > 0)');
      params.push(subject, subject);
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
      sql: `SELECT doc_id, category, tags, text FROM knowledge_docs WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT ${listLimit}`,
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
      sql: `SELECT doc_id, category, confidence, text FROM knowledge_docs ORDER BY confidence ${desc} LIMIT ${listLimit}`,
      params: [],
      kind: 'confidence',
      confidence: 0.85,
      explanation: `按置信度${desc === 'DESC' ? '从高到低' : '从低到高'}取前 ${listLimit} 条`,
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

  // "统计错误修复并给出相关文档" names a scope and an explicit statistics
  // verb but no count token. It is still a stable COUNT plan; requiring a
  // number word used to route it to vector, so the SQL side never contributed.
  if (/(统计|汇总|盘点)/.test(q)
    && !/(按|各|每个|每类|所有)\s*(分类|来源|标签)/.test(q)
    && !/(最多|最少|平均|最高|最低|最近|最新)/.test(q)
    && (category !== null || tag !== '' || source !== '')
    && !new RegExp(CONTENT_NOUNS).test(q)) {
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
      confidence: 0.75,
      explanation: `按范围统计知识数量${describeScope(scopeOf(q))}`,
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
