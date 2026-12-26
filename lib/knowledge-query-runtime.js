/**
 * Knowledge query runtime: temporary database, limits, execution and formatting.
 *
 * Split out of knowledge-query.js; the public API stays re-exported there.
 */

import { errorMessage } from './errors.js';
import { randomBytes } from 'node:crypto';
import { SQL_MAX_ROWS, SQL_MAX_ROW_BYTES, SQL_MAX_RESULT_BYTES } from './knowledge-query-parse.js';
import { FORBIDDEN_SQL_FUNCTIONS, translateToSql } from './knowledge-query-sql.js';
import { processCache } from './process-cache.js';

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

/**
 * Run one translated question against the JSON-derived SQL view.
 *
 * @param {any} input
 * @param {any} query
 * @param {{limit?: number}} [options] requested listing window (the caller's top_k)
 */
export function runSqlQuery(input, query, options = {}) {
  const plan = translateToSql(query, options);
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
const QUERY_CACHE = processCache('knowledge-query-runtime.queries');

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
  const paramsText = Array.isArray(plan.params) && plan.params.length > 0
    ? `（参数：${JSON.stringify(plan.params)}）`
    : '';
  const lines = [`检索路由：SQL（Text-to-SQL）｜${plan.explanation}${confidence}`];
  if (rows.length === 0) {
    lines.push(`SQL 在该过滤条件下返回 0 行（${query}）${paramsText}。`);
    lines.push('这表示当前过滤条件没有匹配，不代表整个知识库为空；请核对参数或改用检索通道。');
    return lines.join('\n');
  }
  lines.push(`SQL${paramsText}：${plan.sql}`);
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
