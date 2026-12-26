/**
 * Route misroute journal.
 *
 * A route decision has no ground-truth label at runtime, so the journal does
 * not pretend to know the right answer. It records the cases the search path
 * can prove were suspicious: the local-first arm returned nothing (and RAG was
 * tried as a fallback), or the RAG arm returned nothing and the local arm had
 * to answer. Those are the queries worth replaying and, if the route is still
 * wrong, adding to `test/route-regression.test.mjs`.
 *
 * Only the query and route metadata are stored; memory bodies are not. Secrets
 * are redacted with the same write-boundary redactor used by the rest of the
 * memory layer.
 */
import fs from 'node:fs';
import path from 'node:path';

import { appendJsonLine, readJsonl } from './file-io.js';
import { redactSecrets } from './redaction.js';

export const ROUTE_JOURNAL_FILE = 'route-misroutes.jsonl';
const JSONL_MAX_LINES = 500;

/** @param {string} root */
export function routeJournalPath(root) {
  return path.join(String(root), 'metrics', ROUTE_JOURNAL_FILE);
}

/**
 * Append one suspicious route event. Never throws: a journal write must not
 * break a search.
 *
 * @param {string} root
 * @param {{query?: string, route?: 'local'|'rag', outcome?: string,
 *   note?: string, session?: string, localEmpty?: boolean, ragOk?: boolean}} entry
 * @returns {any|null}
 */
export function recordRouteMisroute(root, entry = {}) {
  if (typeof root !== 'string' || root.trim() === '') return null;
  const row = {
    version: 1,
    at: new Date().toISOString(),
    session: String(entry.session ?? '').slice(0, 120),
    query: redactSecrets(String(entry.query ?? '')).slice(0, 500),
    route: entry.route === 'rag' ? 'rag' : 'local',
    outcome: String(entry.outcome ?? 'unknown').slice(0, 80),
    localEmpty: entry.localEmpty === true,
    ragOk: entry.ragOk === true,
    note: redactSecrets(String(entry.note ?? '')).slice(0, 500),
  };
  const file = routeJournalPath(root);
  try {
    appendJsonLine(file, row, { durable: false, baseDir: root });
    pruneJournal(file);
    return row;
  } catch {
    return null;
  }
}

/**
 * Keep the journal bounded. A misroute is a rare event, so rewriting the file
 * once it exceeds the cap is cheaper than a rotation scheme with several files
 * to discover. A concurrent append can win the race; this is a diagnostic log,
 * not user data, so losing one line on a cap boundary is acceptable.
 *
 * @param {string} file
 */
function pruneJournal(file) {
  const rows = readJsonl(file);
  if (rows.length <= JSONL_MAX_LINES) return;
  const kept = rows.slice(-JSONL_MAX_LINES);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${kept.map((row) => JSON.stringify(row)).join('\n')}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(tmp, file);
}

/**
 * Newest first.
 *
 * @param {string} root
 * @param {{limit?: number}} [options]
 * @returns {any[]}
 */
export function readRouteMisroutes(root, options = {}) {
  const limit = typeof options.limit === 'number'
    && Number.isInteger(options.limit) && options.limit > 0
    ? options.limit : 20;
  const file = routeJournalPath(root);
  if (!fs.existsSync(file)) return [];
  try {
    return readJsonl(file).slice(-limit).reverse();
  } catch {
    return [];
  }
}
