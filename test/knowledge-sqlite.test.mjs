import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  KNOWLEDGE_DB_FILE,
  SQLITE_BUSY_TIMEOUT_MS,
  fts5Available,
  fts5Probe,
  knowledgeDatabasePath,
  openKnowledgeDatabase,
  sqliteAvailable,
} from '../lib/knowledge-sqlite.js';

function root() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aim-sqlite-'));
}

function doc(id, overrides = {}) {
  return {
    doc_id: id,
    text: '上下文清理会先压成存档',
    category: 'workflow_rules',
    source: 'user-confirmed',
    url: 'https://example.com/a',
    tags: ['清理', '存档'],
    confidence: 0.9,
    provenance: 'user',
    verified: true,
    evidence: [{ kind: 'authored', ref: 'test' }],
    changes: [{ kind: 'text' }],
    created_at: '2026-12-10T00:00:00.000Z',
    updated_at: '2026-12-10T00:00:00.000Z',
    revision: 2,
    origin: 'test',
    ...overrides,
  };
}

test('sqlite helpers report the database file and feature availability', () => {
  const base = root();
  assert.equal(knowledgeDatabasePath(base), path.join(base, 'knowledge', KNOWLEDGE_DB_FILE));
  assert.equal(typeof sqliteAvailable(), 'boolean');
  assert.equal(typeof fts5Available(), 'boolean');
  const probe = fts5Probe();
  assert.equal(typeof probe.available, 'boolean');
  assert.equal(probe.available, fts5Available());
  assert.equal(typeof probe.reason, 'string');
});

test('sqlite database upserts, reads, replaces and removes documents', (t) => {
  if (!sqliteAvailable()) {
    t.skip('node:sqlite unavailable');
    return;
  }
  const base = root();
  const db = openKnowledgeDatabase(base);
  try {
    assert.equal(db.fts5, fts5Available());
    assert.equal(db.busyTimeoutMs, SQLITE_BUSY_TIMEOUT_MS);
    db.upsert(doc('k_sqlite_a'));
    db.upsert(doc('k_sqlite_b', { category: 'ui_facts', text: '面板主题跟随 DSH' }));
    assert.equal(db.count(), 2);
    assert.equal(db.documents().length, 2);
    assert.equal(db.getById('k_sqlite_a').tags[0], '清理');
    assert.equal(db.getById('missing'), null);

    db.upsert(doc('k_sqlite_a', {
      text: '改写后的正文',
      verified: false,
      confidence: 0.42,
      revision: 3,
    }));
    const replaced = db.getById('k_sqlite_a');
    assert.equal(replaced.text, '改写后的正文');
    assert.equal(replaced.verified, false);
    assert.equal(replaced.confidence, 0.42);
    assert.equal(replaced.revision, 3);

    assert.equal(db.remove('k_sqlite_a'), true);
    assert.equal(db.remove('k_sqlite_a'), false);
    assert.equal(db.count(), 1);
    assert.deepEqual(db.searchFts('清理'), []);
  } finally {
    db.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('sqlite database maps malformed legacy rows to defaults', (t) => {
  if (!sqliteAvailable()) {
    t.skip('node:sqlite unavailable');
    return;
  }
  const base = root();
  fs.mkdirSync(path.join(base, 'knowledge'), { recursive: true });
  const file = knowledgeDatabasePath(base);
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const raw = new DatabaseSync(file);
  raw.exec(`
    CREATE TABLE knowledge_docs (
      doc_id TEXT PRIMARY KEY, text TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'project_facts',
      source TEXT NOT NULL DEFAULT 'unknown', url TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '[]',
      confidence REAL NOT NULL DEFAULT 0.8, evidence TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 1
    )
  `);
  raw.prepare(`INSERT INTO knowledge_docs
    (doc_id, text, category, source, url, tags, confidence, evidence, created_at, updated_at, revision)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run('k_bad', '坏行也要能读', 'not-a-category', '', '', '{bad', 5, 'null', '', '', 'x');
  raw.close();

  const db = openKnowledgeDatabase(base);
  try {
    const rows = db.documents();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].category, 'project_facts');
    assert.equal(rows[0].source, 'unknown');
    assert.equal(rows[0].url, '');
    assert.deepEqual(rows[0].tags, []);
    assert.equal(rows[0].confidence, 5);
    assert.deepEqual(rows[0].evidence, []);
    assert.deepEqual(rows[0].changes, []);
    assert.equal(rows[0].created_at, '');
    assert.equal(rows[0].updated_at, '');
    assert.equal(rows[0].revision, 1);
    assert.equal(rows[0].origin, '');
  } finally {
    db.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('reopening rebuilds FTS after an equal-count body update', (t) => {
  if (!fts5Available()) {
    t.skip('SQLite FTS5 unavailable');
    return;
  }
  const base = root();
  const first = openKnowledgeDatabase(base);
  first.upsert(doc('k_body_change', { text: 'alpha deployment pipeline' }));
  first.close();

  // Simulate an external SQL edit that updates the canonical row but not its
  // derived FTS tokens. Row counts stay identical.
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const raw = new DatabaseSync(knowledgeDatabasePath(base));
  raw.prepare('UPDATE knowledge_docs SET text = ? WHERE doc_id = ?')
    .run('beta deployment pipeline', 'k_body_change');
  raw.close();

  const reopened = openKnowledgeDatabase(base);
  try {
    assert.equal(reopened.count(), 1);
    assert.deepEqual(reopened.searchFts('alpha'), []);
    const hits = reopened.searchFts('beta');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].doc_id, 'k_body_change');
  } finally {
    reopened.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('opening the same database twice is idempotent', (t) => {
  if (!sqliteAvailable()) {
    t.skip('node:sqlite unavailable');
    return;
  }
  const base = root();
  const first = openKnowledgeDatabase(base);
  first.upsert(doc('k_idempotent'));
  first.close();
  const second = openKnowledgeDatabase(base);
  try {
    assert.equal(second.count(), 1);
    assert.equal(second.getById('k_idempotent').text, '上下文清理会先压成存档');
  } finally {
    second.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('sqlite helpers fail closed when the builtin module is unavailable', () => {
  const original = process.getBuiltinModule;
  const base = root();
  try {
    Object.defineProperty(process, 'getBuiltinModule', {
      configurable: true,
      value() { throw new Error('no sqlite'); },
    });
    assert.equal(sqliteAvailable(), false);
    assert.equal(fts5Available(), false);
    assert.equal(fts5Probe().available, false);
    assert.match(fts5Probe().reason, /node:sqlite/);
    assert.throws(() => openKnowledgeDatabase(base), /node:sqlite/);
  } finally {
    Object.defineProperty(process, 'getBuiltinModule', {
      configurable: true,
      value: original,
    });
    fs.rmSync(base, { recursive: true, force: true });
  }
});
