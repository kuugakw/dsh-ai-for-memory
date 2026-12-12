/**
 * SQLite storage for the knowledge base.
 *
 * The default backend keeps one JSON file per document (`knowledge/<id>.json`),
 * which is easy to inspect and diff. This module adds an optional SQLite backend
 * (`knowledge/knowledge.sqlite`) for the cases where a single queryable file is
 * more useful: external tools can open it, and thousands of documents stay fast.
 *
 * It uses Node's built-in `node:sqlite` (Node 22.5+), so the plugin keeps its
 * no-dependency promise. When the module is missing, `sqliteAvailable()` is
 * false and the store falls back to JSON instead of failing.
 *
 * The JSON files stay in place as a mirror: switching back to JSON never loses
 * facts written while SQLite was active, and a first switch imports everything
 * that already existed.
 *
 * When SQLite was built with FTS5, the same file also carries `knowledge_fts`:
 * a pre-tokenized index (the plugin's Han uni/bi-gram + Latin tokenizer) used by
 * `aim_search mode=fts5`. SQLite's unicode61 alone would treat an entire Han run
 * as one token, so the index stores tokens, not raw text.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { normalizeCategory } from './knowledge.js';
import { tokenize } from './retrieval.js';

/** File name inside the knowledge directory. */
export const KNOWLEDGE_DB_FILE = 'knowledge.sqlite';
/** Wait instead of failing immediately when another process holds the write lock. */
export const SQLITE_BUSY_TIMEOUT_MS = 5000;

/** True when this Node build ships `node:sqlite`. */
export function sqliteAvailable() {
  try {
    if (typeof process.getBuiltinModule !== 'function') return false;
    const sqlite = process.getBuiltinModule('node:sqlite');
    return Boolean(sqlite && typeof sqlite.DatabaseSync === 'function');
  } catch {
    return false;
  }
}

/**
 * Probe FTS5 availability and keep the failure reason.
 *
 * `fts5Available()` answers only yes/no; diagnostics need to explain why a Node
 * build can open `node:sqlite` but still cannot create an FTS5 table (for
 * example a distro build compiled without FTS5, or an old Node).
 *
 * @returns {{available: boolean, reason: string}}
 */
export function fts5Probe() {
  if (!sqliteAvailable()) {
    return { available: false, reason: 'node:sqlite is unavailable (Node 22.5+ required)' };
  }
  let db;
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    db = new DatabaseSync(':memory:');
    db.exec('CREATE VIRTUAL TABLE __aim_fts_probe USING fts5(x)');
    return { available: true, reason: '' };
  } catch (error) {
    const reason = error && typeof error === 'object' && 'message' in error
      ? String(error.message)
      : String(error);
    return { available: false, reason };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/** True when this Node build's SQLite was compiled with FTS5. */
export function fts5Available() {
  return fts5Probe().available;
}

/** Absolute path of the database used by one memory store. */
/** @param {any} root */
export function knowledgeDatabasePath(root) {
  return path.join(root, 'knowledge', KNOWLEDGE_DB_FILE);
}

/** @param {any} value */
function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(String(value ?? '[]'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** @param {any} row */
function rowToDoc(row) {
  return {
    doc_id: row.doc_id,
    text: row.text,
    category: normalizeCategory(row.category),
    source: typeof row.source === 'string' && row.source !== '' ? row.source : 'unknown',
    tags: parseJsonArray(row.tags).filter((tag) => typeof tag === 'string'),
    url: typeof row.url === 'string' ? row.url : '',
    confidence: Number.isFinite(Number(row.confidence)) ? Number(row.confidence) : 0.8,
    provenance: typeof row.provenance === 'string' && row.provenance !== '' ? row.provenance : 'authored',
    verified: row.verified === 1 || row.verified === true,
    evidence: parseJsonArray(row.evidence),
    changes: parseJsonArray(row.changes),
    created_at: typeof row.created_at === 'string' ? row.created_at : '',
    updated_at: typeof row.updated_at === 'string' ? row.updated_at : '',
    revision: Number.isInteger(Number(row.revision)) ? Number(row.revision) : 1,
    origin: typeof row.origin === 'string' ? row.origin : '',
  };
}

/**
 * Open (and initialize) the SQLite knowledge database.
 *
 * @param {string} root memory store root
 * @returns {{ path: string, documents: () => any[], getById: (id: string) => any,
 *   upsert: (doc: any) => void, remove: (id: string) => boolean, close: () => void,
 *   count: () => number, searchFts?: (query: string, options?: any) => any[], [key: string]: any }}
 */
export function openKnowledgeDatabase(root) {
  if (!sqliteAvailable()) {
    throw new Error('当前 Node 不支持 node:sqlite（需要 Node 22.5+）');
  }
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const file = knowledgeDatabasePath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  // WAL keeps readers (panel, external tools) from blocking a write.
  try {
    db.exec('PRAGMA journal_mode = WAL');
  } catch {
    // A read-only filesystem still allows an in-memory-ish fallback; the DDL
    // below will surface a real error if the file is truly unusable.
  }
  // WAL allows one writer, not zero waiters. Without busy_timeout the second
  // connection's BEGIN IMMEDIATE fails with SQLITE_BUSY (errcode 5) as soon as
  // the panel and a tool write overlap. 5 s is short enough to keep a panel
  // request bounded and long enough to cover a normal FTS batch.
  try {
    db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
  } catch {
    // A driver without busy_timeout support keeps the old fast-fail behavior.
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_docs (
      doc_id     TEXT PRIMARY KEY,
      text       TEXT NOT NULL,
      category   TEXT NOT NULL DEFAULT 'project_facts',
      source     TEXT NOT NULL DEFAULT 'unknown',
      url        TEXT NOT NULL DEFAULT '',
      tags       TEXT NOT NULL DEFAULT '[]',
      confidence REAL NOT NULL DEFAULT 0.8,
      provenance TEXT NOT NULL DEFAULT 'authored',
      verified   INTEGER NOT NULL DEFAULT 1,
      evidence   TEXT NOT NULL DEFAULT '[]',
      changes    TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT '',
      revision   INTEGER NOT NULL DEFAULT 1,
      origin     TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS knowledge_docs_updated ON knowledge_docs(updated_at);
  `);
  // FTS5 is optional: SQLite builds without it keep the plain SQL backend and
  // simply do not expose `searchFts`. The index stores the plugin's own
  // tokenizer output (Han uni/bi-grams + Latin words) instead of raw text:
  // SQLite's unicode61 treats a whole Han run as one token, which makes a
  // two-character Chinese query miss every document.
  let fts = false;
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
        doc_id UNINDEXED,
        category UNINDEXED,
        tokens
      );
    `);
    fts = true;
  } catch {
    // FTS5 not compiled in; the feature stays off.
  }
  // Databases created before provenance tracking get the two new columns
  // without losing existing rows.
  for (const statement of [
    "ALTER TABLE knowledge_docs ADD COLUMN provenance TEXT NOT NULL DEFAULT 'authored'",
    'ALTER TABLE knowledge_docs ADD COLUMN verified INTEGER NOT NULL DEFAULT 1',
    "ALTER TABLE knowledge_docs ADD COLUMN changes TEXT NOT NULL DEFAULT '[]'",
    "ALTER TABLE knowledge_docs ADD COLUMN origin TEXT NOT NULL DEFAULT ''",
  ]) {
    try {
      db.exec(statement);
    } catch {
      // Already present.
    }
  }

  const insert = db.prepare(`
    INSERT INTO knowledge_docs
      (doc_id, text, category, source, url, tags, confidence, provenance, verified, evidence,
       changes, created_at, updated_at, revision, origin)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(doc_id) DO UPDATE SET
      text = excluded.text,
      category = excluded.category,
      source = excluded.source,
      url = excluded.url,
      tags = excluded.tags,
      confidence = excluded.confidence,
      provenance = excluded.provenance,
      verified = excluded.verified,
      evidence = excluded.evidence,
      changes = excluded.changes,
      created_at = excluded.created_at,
      updated_at = excluded.updated_at,
      revision = excluded.revision,
      origin = excluded.origin
  `);
  const selectAll = db.prepare('SELECT * FROM knowledge_docs ORDER BY updated_at DESC');
  const selectIds = db.prepare('SELECT doc_id FROM knowledge_docs');
  const selectOne = db.prepare('SELECT * FROM knowledge_docs WHERE doc_id = ?');
  const deleteOne = db.prepare('DELETE FROM knowledge_docs WHERE doc_id = ?');
  const count = db.prepare('SELECT COUNT(*) AS n FROM knowledge_docs');
  const ftsDelete = fts ? db.prepare('DELETE FROM knowledge_fts WHERE doc_id = ?') : null;
  const ftsInsert = fts ? db.prepare('INSERT INTO knowledge_fts (doc_id, category, tokens) VALUES (?, ?, ?)') : null;
  const ftsState = fts ? db.prepare('SELECT doc_id, tokens FROM knowledge_fts ORDER BY doc_id') : null;
  const ftsSearchAll = fts ? db.prepare(`
    SELECT f.doc_id, d.category, d.text, bm25(knowledge_fts) AS rank
    FROM knowledge_fts f
    JOIN knowledge_docs d ON d.doc_id = f.doc_id
    WHERE knowledge_fts MATCH ?
    ORDER BY rank
    LIMIT ?
  `) : null;
  const ftsSearchCategory = fts ? db.prepare(`
    SELECT f.doc_id, d.category, d.text, bm25(knowledge_fts) AS rank
    FROM knowledge_fts f
    JOIN knowledge_docs d ON d.doc_id = f.doc_id
    WHERE knowledge_fts MATCH ? AND d.category = ?
    ORDER BY rank
    LIMIT ?
  `) : null;

  /** @param {string} text */
  const tokenText = (text) => tokenize(text).join(' ');

  // Main-row and FTS writes must land together: a crash between them leaves a
  // searchable index that disagrees with the row it describes. Nested calls
  // reuse the outer transaction; a failing child aborts the whole batch.
  let txDepth = 0;
  /** @template T @param {() => T} fn @returns {T} */
  const transact = (fn) => {
    const outer = txDepth === 0;
    if (outer) db.exec('BEGIN IMMEDIATE');
    txDepth += 1;
    try {
      const value = fn();
      if (outer) db.exec('COMMIT');
      return value;
    } catch (error) {
      if (outer) {
        try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      }
      throw error;
    } finally {
      txDepth -= 1;
    }
  };

  /** Content-aware signature: row counts alone miss equal-length body edits. */
  const ftsSignature = (/** @type {any[]} */ rows) => {
    const hash = createHash('sha256');
    for (const row of rows) {
      hash.update(String(row.doc_id ?? ''));
      hash.update('\0');
      hash.update(String(row.tokens ?? ''));
      hash.update('\n');
    }
    return hash.digest('hex');
  };

  /** Rebuild FTS from the canonical main table in one transaction. */
  const rebuildFts = () => transact(() => {
    db.exec('DELETE FROM knowledge_fts');
    const insertFts = db.prepare('INSERT INTO knowledge_fts (doc_id, category, tokens) VALUES (?, ?, ?)');
    for (const row of selectAll.all()) {
      insertFts.run(row.doc_id, row.category, tokenText(String(row.text ?? '')));
    }
  });

  if (fts && ftsState) {
    const expected = ftsSignature(selectAll.all().map((row) => ({
      doc_id: row.doc_id,
      tokens: tokenText(String(row.text ?? '')),
    })).sort((left, right) => String(left.doc_id).localeCompare(String(right.doc_id))));
    const actual = ftsSignature([...ftsState.all()]
      .sort((left, right) => String(left.doc_id).localeCompare(String(right.doc_id))));
    // Counts equal but text changed (an external SQL edit, or a pre-fix crash)
    // needs a rebuild just as much as a missing/extra row does.
    if (expected !== actual) rebuildFts();
  }

  /**
   * Query tokens as an OR expression. FTS5's own tokenizer would treat a Han
   * run as one token, so the index and the query share `tokenize()`.
   *
   * @param {string} query
   * @returns {string}
   */
  const ftsQueryOf = (query) => {
    const all = [...new Set(tokenize(query))];
    const strong = all.filter((token) => token.length >= 2 || /^[a-z0-9]/i.test(token));
    const tokens = (strong.length > 0 ? strong : all).slice(0, 32);
    return tokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(' OR ');
  };

  return {
    path: file,
    fts5: fts,
    busyTimeoutMs: SQLITE_BUSY_TIMEOUT_MS,
    documents() {
      return selectAll.all().map(rowToDoc);
    },
    getById(docId) {
      const row = selectOne.get(String(docId));
      return row ? rowToDoc(row) : null;
    },
    /**
     * Drop mirror rows whose canonical JSON document is gone.
     *
     * JSON is the source of truth. A row can outlive its file after a manual
     * delete, a git checkout, or a sweep that was interrupted before the mirror
     * write; keeping it makes FTS spend its top-K slots on documents that
     * `documents()` will reject. One transaction removes the rows and their FTS
     * entries together.
     *
     * @param {Iterable<string>} docIds canonical ids that must survive
     * @returns {number} removed row count
     */
    pruneMissing(docIds) {
      const keep = docIds instanceof Set ? docIds : new Set(Array.from(docIds ?? []).map(String));
      /** @type {string[]} */
      const stale = [];
      for (const row of selectIds.all()) {
        const id = String(row.doc_id);
        if (!keep.has(id)) stale.push(id);
      }
      if (stale.length === 0) return 0;
      transact(() => {
        for (const id of stale) {
          deleteOne.run(id);
          if (ftsDelete) ftsDelete.run(id);
        }
      });
      return stale.length;
    },
    upsert(doc) {
      transact(() => {
        insert.run(
          doc.doc_id,
          doc.text,
          doc.category,
          doc.source,
          doc.url,
          JSON.stringify(Array.isArray(doc.tags) ? doc.tags : []),
          Number.isFinite(doc.confidence) ? doc.confidence : 0.8,
          typeof doc.provenance === 'string' ? doc.provenance : 'authored',
          doc.verified === true ? 1 : 0,
          JSON.stringify(Array.isArray(doc.evidence) ? doc.evidence : []),
          JSON.stringify(Array.isArray(doc.changes) ? doc.changes : []),
          doc.created_at ?? '',
          doc.updated_at ?? '',
          Number.isInteger(doc.revision) ? doc.revision : 1,
          typeof doc.origin === 'string' ? doc.origin : '',
        );
        if (ftsDelete && ftsInsert) {
          ftsDelete.run(String(doc.doc_id));
          ftsInsert.run(String(doc.doc_id), String(doc.category ?? ''), tokenText(String(doc.text ?? '')));
        }
      });
    },
    remove(docId) {
      let removed = false;
      transact(() => {
        const result = deleteOne.run(String(docId));
        if (ftsDelete) ftsDelete.run(String(docId));
        removed = Number(result.changes) > 0;
      });
      return removed;
    },
    close() {
      db.close();
    },
    count() {
      return Number(count.get()?.n ?? 0);
    },
    /**
     * Ranked FTS5 candidates. `bm25()` returns a negative value (smaller is
     * better), matching SQLite's documented ordering.
     *
     * @param {string} query
     * @param {{topK?: number, category?: string|null}} [options]
     * @returns {Array<{doc_id: string, category: string, text: string, rank: number}>}
     */
    searchFts(query, options = {}) {
      if (!fts || !ftsSearchAll || !ftsSearchCategory) return [];
      const match = ftsQueryOf(String(query ?? ''));
      if (match === '') return [];
      const requested = Number(options.topK);
      const topK = Number.isInteger(requested) && requested > 0 ? requested : 20;
      const category = typeof options.category === 'string' && options.category !== ''
        ? options.category : '';
      const rows = category === ''
        ? /** @type {any} */ (ftsSearchAll).all(match, topK)
        : /** @type {any} */ (ftsSearchCategory).all(match, category, topK);
      return rows.map((/** @type {any} */ row) => ({
        doc_id: String(row.doc_id),
        category: String(row.category ?? ''),
        text: String(row.text ?? ''),
        rank: Number(row.rank) || 0,
      }));
    },
  };
}
