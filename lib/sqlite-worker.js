/**
 * Worker-thread owner of one knowledge SQLite mirror.
 *
 * `node:sqlite` exposes only a synchronous `DatabaseSync`; running it on the
 * main thread means a busy writer parks the whole event loop for up to
 * `busy_timeout`. This worker keeps the connection and the waits off-thread.
 * JSON stays canonical: the main thread sends normalized documents, and the
 * worker only maintains the derived table/FTS mirror.
 */
import { parentPort } from 'node:worker_threads';
import { openKnowledgeDatabase } from './knowledge-sqlite.js';

/** @type {ReturnType<typeof openKnowledgeDatabase> | null} */
let db = null;

parentPort?.on('message', (/** @type {any} */ message) => {
  if (!message || typeof message.id !== 'number') return;
  try {
    if (message.op === 'open') {
      if (db) { try { db.close(); } catch { /* already closed */ } }
      db = openKnowledgeDatabase(String(message.root ?? ''));
      parentPort?.postMessage({
        id: message.id,
        ok: true,
        result: { path: db.path, fts5: db.fts5 === true, busyTimeoutMs: db.busyTimeoutMs },
      });
      return;
    }
    if (!db) throw new Error('SQLite worker is not open');
    if (message.op === 'sync') {
      const docs = Array.isArray(message.docs) ? message.docs : [];
      // Upsert only. A concurrent writer can add a JSON document after the
      // main thread takes its snapshot; pruning against that old id set would
      // hide the new row from FTS until the next full open. Orphans are
      // harmless (searches filter them) and the synchronous open still prunes.
      for (const doc of docs) db.upsert(doc);
      parentPort?.postMessage({ id: message.id, ok: true, result: { synced: docs.length } });
      return;
    }
    if (message.op === 'upsert') {
      db.upsert(message.doc);
      parentPort?.postMessage({ id: message.id, ok: true, result: true });
      return;
    }
    if (message.op === 'remove') {
      parentPort?.postMessage({ id: message.id, ok: true, result: db.remove(String(message.docId ?? '')) });
      return;
    }
    if (message.op === 'searchFts') {
      if (typeof db.searchFts !== 'function') throw new Error('SQLite FTS5 is unavailable');
      parentPort?.postMessage({
        id: message.id,
        ok: true,
        result: db.searchFts(String(message.query ?? ''), message.options ?? {}),
      });
      return;
    }
    if (message.op === 'close') {
      db.close();
      db = null;
      parentPort?.postMessage({ id: message.id, ok: true, result: true });
      return;
    }
    throw new Error(`unknown SQLite worker operation: ${String(message.op)}`);
  } catch (error) {
    parentPort?.postMessage({
      id: message.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
