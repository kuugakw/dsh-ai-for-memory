/**
 * Shared API plumbing: response helpers, storage/usage summaries, export-path
 * resolution and the loopback trust checks.
 *
 * Split out of api.js; route modules and installApi() import from here.
 */

import { spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { isSessionKey, sessionKey, shortSessionId } from './scopes.js';
import { safeStem } from './ids.js';
import { errorMessage, errorCode } from './errors.js';
import { processCache } from './process-cache.js';
import { resolveRegisteredRoot } from './registry.js';

export const PREFIX = '/ai-for-memory/api';
export const MAX_BODY_BYTES = 64 * 1024;

/**
 * Resolve a registered memory root for a route, replying 400 on failure.
 *
 * The memory and settings route tables shared the same twelve-line preamble.
 * Routes whose contract is a 404 for an unregistered *target* (session,
 * reveal, download) keep their own lookup on purpose.
 *
 * @param {any} api - the register* api context (deps, sendJson, fixedRoots)
 * @param {any} response
 * @param {any} value - `body.root` or `url.searchParams.get('root')`
 * @returns {string} the root path, or '' once a 400 was sent
 */
export function rootOrReply(api, response, value) {
  let rootPath;
  try {
    rootPath = resolveRegisteredRoot(value, api.deps.registryDir, api.fixedRoots());
  } catch (error) {
    api.sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
    return '';
  }
  if (typeof rootPath !== 'string' || rootPath === '') {
    api.sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
    return '';
  }
  return rootPath;
}

/**
 * Resolve a registered root without replying. Returns '' on any failure; use it
 * when the caller owns the reply (the user/skills routes map failure to their
 * own uniform message) or needs `null` instead of ''.
 *
 * @param {any} api
 * @param {any} value
 * @returns {string}
 */
export function resolveRootQuiet(api, value) {
  try {
    const root = resolveRegisteredRoot(value, api.deps.registryDir, api.fixedRoots());
    return typeof root === 'string' && root !== '' ? root : '';
  } catch {
    return '';
  }
}

/**
 * The panel declares which DSH conversation this browser tab is showing. The
 * Host must not infer it from process-wide activity: several tabs (or several
 * conversations) can interleave, so the newest activity may belong to another
 * tab and would mis-authorize both reads and writes.
 */
export const SESSION_HEADER = 'x-ai-for-memory-session';

/** @type {AsyncLocalStorage<{ sessionId: string }>} */
const requestSession = new AsyncLocalStorage();

/**
 * Read the panel's explicit conversation identity from one request.
 * @param {import('node:http').IncomingMessage | any} request
 * @returns {string}
 */
export function sessionIdFromRequest(request) {
  let raw = request?.headers?.[SESSION_HEADER];
  if (Array.isArray(raw)) raw = raw[0];
  if (typeof raw !== 'string') return '';
  const value = raw.trim();
  if (value === '' || value.length > 256 || /[\0\r\n]/.test(value)) return '';
  return value;
}

/**
 * Run one route handler with its own conversation identity. AsyncLocalStorage
 * keeps the identity through every await, so route helpers cannot accidentally
 * fall back to the process-wide "most recently active" conversation.
 * @template T
 * @param {import('node:http').IncomingMessage | any} request
 * @param {() => T} fn
 * @returns {T}
 */
export function withRequestSession(request, fn) {
  return requestSession.run({ sessionId: sessionIdFromRequest(request) }, fn);
}

/** Conversation identity of the route currently executing, or `''`. */
export function currentRequestSessionId() {
  return String(requestSession.getStore()?.sessionId ?? '').trim();
}

export const ZERO_COUNTS = Object.freeze({
  staging: 0, archive: 0, snapshots: 0, knowledge: 0, decisions: 0, contexts: 0,
});

/**
 * @param {import('node:http').ServerResponse} response
 * @param {number} status
 * @param {any} payload
 */
export function sendJson(response, status, payload) {
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
  });
  response.end(JSON.stringify(payload));
}

/**
 * Bytes below one directory, ignoring unreadable entries.
 * @param {string} dir
 * @returns {number}
 */
export function directoryBytes(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          // A file can disappear while the panel is open; ignore it.
        }
      }
    }
  }
  return total;
}

/**
 * @param {string} root
 * @returns {{totalBytes: number, bytes: Record<string, number>}}
 */
export function storageSummary(root) {
  const layers = ['staging', 'archive', 'snapshots', 'knowledge', 'decisions', 'contexts', 'user', 'backups'];
  const layerSet = new Set(layers);
  // The root-level layer is the shared store; every conversation keeps its own
  // copy under sessions/<key>/. Counting only the root made the panel show
  // `contexts: 0` while a single conversation had hundreds of MB of archives.
  //
  // One walk instead of `directoryBytes(root)` plus seven layer walks: the
  // shared root and every conversation directory were re-stat'ed per layer, so
  // a 2 500-file store cost ~17 000 directory reads per panel refresh.
  /** @type {Record<string, number>} */
  const bytes = {};
  for (const layer of layers) bytes[layer] = 0;
  let totalBytes = 0;
  /** @type {Array<[string, number, string]>} */
  const stack = [[path.resolve(root), 0, '']];
  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) break;
    const [current, depth, prefix] = frame;
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        // Mirror the old shape: only layer dirs and conversation keys are
        // attributed; everything else (rag, cache, …) counts toward the total.
        const childPrefix = depth === 0 ? entry.name : `${prefix}/${entry.name}`;
        stack.push([full, depth + 1, childPrefix]);
        continue;
      }
      if (!entry.isFile()) continue;
      let size;
      try {
        size = fs.statSync(full).size;
      } catch {
        // A file can disappear while the panel is open; ignore it.
        continue;
      }
      totalBytes += size;
      const parts = prefix.split('/');
      let layer = null;
      if (layerSet.has(parts[0] ?? '')) {
        layer = parts[0];
      } else if (parts[0] === 'sessions' && isSessionKey(parts[1] ?? '') && layerSet.has(parts[2] ?? '')) {
        layer = parts[2];
      }
      if (layer !== null) bytes[layer] += size;
    }
  }
  return { totalBytes, bytes };
}

const STORAGE_SUMMARY_TTL_MS = 2000;
const storageSummaryCache = processCache('api-core.storage-summary');

/**
 * Drop cached storage summaries. Tests and explicit maintenance actions use
 * this when they need the next panel state to walk the tree again immediately.
 * @param {string} [root]
 */
export function clearStorageSummaryCache(root = '') {
  if (typeof root === 'string' && root.trim() !== '') {
    storageSummaryCache.delete(path.resolve(root));
    return;
  }
  storageSummaryCache.clear();
}

/**
 * Panel-facing storage summary with a short TTL.
 *
 * A full walk stats every file in the memory root (all conversations, archive
 * bodies, back-ups) synchronously on the event loop. The panel refreshes the
 * same summary several times while opening and switching views, and byte
 * totals do not need sub-second exactness. The direct `storageSummary` stays
 * uncached for explicit checks and tests.
 *
 * @param {string} root
 * @param {{ttlMs?: number, force?: boolean}} [options]
 * @returns {{totalBytes: number, bytes: Record<string, number>}}
 */
export function storageSummaryCached(root, options = /** @type {any} */ ({})) {
  const key = path.resolve(String(root ?? ''));
  const ttlMs = Number.isFinite(options?.ttlMs)
    ? Math.max(0, Number(options.ttlMs))
    : STORAGE_SUMMARY_TTL_MS;
  const now = Date.now();
  const hit = storageSummaryCache.get(key);
  if (options?.force !== true && hit && now - hit.at < ttlMs) return hit.value;
  const value = storageSummary(root);
  storageSummaryCache.set(key, { at: now, value });
  if (storageSummaryCache.size > 64) {
    const oldest = storageSummaryCache.keys().next().value;
    if (typeof oldest === 'string') storageSummaryCache.delete(oldest);
  }
  return value;
}

/**
 * Locate a binary on PATH without spawning a shell.
 * @param {string} command
 * @returns {string|null}
 */
export function findExecutable(command) {
  const name = String(command ?? '').trim();
  if (name === '') return null;
  const candidates = [];
  if (path.isAbsolute(name) || /[\\/]/.test(name)) {
    // A llama.cpp build directory is a valid panel input; diagnose its
    // executable rather than reporting the folder itself as missing.
    try {
      if (fs.statSync(name).isDirectory()) {
        candidates.push(path.join(name, 'llama-server.exe'), path.join(name, 'llama-server'));
      } else {
        candidates.push(name);
      }
    } catch {
      candidates.push(name);
    }
  } else {
    const pathValue = process.env.PATH ?? '';
    for (const dir of pathValue.split(path.delimiter).filter(Boolean)) {
      candidates.push(path.join(dir, name));
      if (process.platform === 'win32') {
        const exts = (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';');
        for (const ext of exts) candidates.push(path.join(dir, `${name}${ext.toLowerCase()}`));
        for (const ext of exts) candidates.push(path.join(dir, `${name}${ext}`));
      }
    }
  }
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Keep looking.
    }
  }
  return null;
}

/**
 * Knowledge usage/weight rows, dead entries first.
 * @param {any} scopes
 * @param {number} [limit]
 * @param {{currentKey?: string, currentSessionId?: string} | null} [visibility]
 */
export function usageRows(scopes, limit = 300, visibility = null) {
  const visible = visibility && typeof visibility === 'object'
    ? (/** @param {any} row */ (row) => rowVisibleTo(
      row,
      String(visibility.currentKey ?? ''),
      String(visibility.currentSessionId ?? ''),
    ))
    : null;
  const entries = [
    { scope: 'shared', session: '', label: 'shared', store: scopes.sharedStore() },
    .../** @type {any[]} */ (scopes.listSessions())
      .filter((row) => visible === null || visible(row))
      .map((row) => ({
        scope: 'session',
        session: row.sessionId || row.key,
        label: row.label || row.sessionId || row.key,
        store: scopes.sessionStore(row.key),
      })),
  ];
  /** @type {Array<{entry: any, doc: any, hit: any, weight: number, count: number}>} */
  const top = [];
  const maxRows = Math.max(0, Math.floor(Number(limit) || 0));
  for (const entry of entries) {
    const store = entry.store;
    const docs = store.documents();
    if (docs.length === 0) continue;
    const usage = store.knowledgeUsage();
    const weights = store.knowledgeWeights();
    for (const doc of docs) {
      const hit = usage[doc.doc_id] ?? null;
      const rawWeight = Number(weights[doc.doc_id] ?? 0);
      const weight = Number.isFinite(rawWeight) ? rawWeight : 0;
      const count = Number.isInteger(hit?.count) ? hit.count : 0;
      if (maxRows === 0) continue;
      if (top.length >= maxRows) {
        const worst = top[top.length - 1];
        if (weight > worst.weight || (weight === worst.weight && count >= worst.count)) continue;
      }
      const item = { entry, doc, hit, weight, count };
      let at = top.length;
      while (at > 0 && (
        weight < top[at - 1].weight
        || (weight === top[at - 1].weight && count < top[at - 1].count)
      )) at -= 1;
      top.splice(at, 0, item);
      if (top.length > maxRows) top.pop();
    }
  }
  return top.map(({ entry, doc, hit, weight, count }) => ({
    doc_id: doc.doc_id,
    text: String(doc.text ?? '').slice(0, 240),
    category: doc.category ?? '',
    scope: entry.scope,
    session: entry.session,
    label: entry.label,
    count,
    at: hit?.at ?? '',
    weight,
    verified: doc.verified === true,
  }));
}

/**
 * Conversation rows with public state, counts and on-disk bytes.
 * @param {any} scopes
 */
export function conversationRows(scopes, currentKey = '', currentSessionId = '') {
  return /** @type {any[]} */ (scopes.listSessions())
    .filter((row) => rowVisibleTo(row, currentKey, currentSessionId))
    .map((row) => ({
    key: row.key,
    session_id: row.sessionId ?? '',
    label: row.label ?? '',
    workspace: row.workspace ?? '',
    public: row.public === true,
    viewers: Array.isArray(row.viewers) ? [...row.viewers] : [],
    updatedAt: row.updatedAt ?? '',
    counts: scopes.counts(row.key),
    bytes: directoryBytes(scopes.sessionDir(row.key)),
  })).sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
}

/**
 * Whether one panel row is readable by the current conversation.
 *
 * Mirrors the tool-side rule: self, `public`, or a named `viewers` grant. The
 * API cannot import `scopeVisibleTo` from the plugin entry without a cycle, so
 * the same three clauses live here too.
 *
 * @param {any} row
 * @param {string|null} currentKey
 * @param {string} currentSessionId
 */
export function rowVisibleTo(row, currentKey, currentSessionId) {
  if (row === null || typeof row !== 'object') return false;
  if (row.key === currentKey) return true;
  if (row.public === true) return true;
  const viewers = Array.isArray(row.viewers) ? row.viewers : [];
  if (viewers.length === 0) return false;
  return viewers.includes(currentKey) || (currentSessionId !== '' && viewers.includes(currentSessionId));
}

/** The memory key of the conversation that made this request. @param {any} scopes @param {any} _deps @param {string} [sessionId] */
export function currentScopeKey(scopes, _deps, sessionId = currentRequestSessionId()) {
  const id = String(sessionId ?? '').trim();
  if (id === '') return '';
  return scopes.resolve(id)?.key ?? sessionKey(id);
}

/**
 * Resolve one session key only if the requesting conversation may read it.
 * `reason` distinguishes "not a known conversation" from "known but hidden" so
 * routes can return 404 vs 403 without leaking whether a hidden key exists.
 *
 * The requesting identity comes from the request's `SESSION_HEADER` (or an
 * explicit `sessionId` option), never from `activity.js`: another tab's newer
 * turn must not make a hidden conversation visible or writable here.
 *
 * @param {any} scopes
 * @param {any} deps
 * @param {string} key
 * @param {{write?: boolean, sessionId?: string}} [options] - write requires ownership; public/viewers is read-only.
 * @returns {{ok: true, key: string, sessionId: string, currentKey: string, currentSessionId: string} | {ok: false, reason: 'missing'|'hidden'}}
 */
export function requireSessionAccess(scopes, deps, key, options = {}) {
  const currentSessionId = String(options.sessionId || currentRequestSessionId()).trim();
  const currentKey = currentScopeKey(scopes, deps, currentSessionId);
  const row = /** @type {any[]} */ (scopes.listSessions()).find((item) => item.key === key) ?? null;
  if (row === null) {
    if (currentSessionId !== '' && key === currentKey) {
      return { ok: true, key, sessionId: currentSessionId, currentKey, currentSessionId };
    }
    return { ok: false, reason: 'missing' };
  }
  if (!rowVisibleTo(row, currentKey, currentSessionId)) {
    return { ok: false, reason: 'hidden' };
  }
  // A public/viewers grant is for reading. It must never authorize a write
  // against another conversation, which would let anyone rename a public
  // conversation or mutate its memory.
  if (options.write === true && row.key !== currentKey) {
    return { ok: false, reason: 'hidden' };
  }
  return {
    ok: true,
    key,
    sessionId: String(row.sessionId ?? ''),
    currentKey,
    currentSessionId,
  };
}

/**
 * Resolve an export target and enforce the same self/public/viewers rule the
 * panel uses. Export endpoints used to accept any session id, which made the
 * hidden-in-UI conversation downloadable by URL.
 *
 * @param {any} scopes
 * @param {any} _deps
 * @param {any} requested
 * @param {{sessionId?: string}} [options]
 * @returns {{ok: true, store: any, key: string, sessionId: string} | {ok: false, status: number, error: string}}
 */
export function resolveExportSession(scopes, _deps, requested, options = {}) {
  const currentSessionId = String(options.sessionId || currentRequestSessionId()).trim();
  const wanted = String(requested ?? '').trim() || currentSessionId;
  if (wanted === '') {
    return { ok: false, status: 400, error: '当前没有可用的对话；请先发一条消息，或改用 shared 范围' };
  }
  const resolved = scopes.resolve(wanted);
  const key = resolved?.key ?? (isSessionKey(wanted) ? wanted : sessionKey(wanted));
  if (typeof key !== 'string' || key === '') {
    return { ok: false, status: 404, error: '对话不存在' };
  }
  const currentKey = currentSessionId === ''
    ? ''
    : (scopes.resolve(currentSessionId)?.key ?? sessionKey(currentSessionId));
  const row = /** @type {any[]} */ (scopes.listSessions()).find((item) => item.key === key);
  if (!row) {
    // The live conversation may not have a session.json row yet; only that one
    // exception is allowed. Arbitrary unknown ids must not create a store or
    // expose an empty/hidden conversation.
    if (currentKey === '' || key !== currentKey) {
      return { ok: false, status: 404, error: '对话不存在' };
    }
  } else if (!rowVisibleTo(row, currentKey, currentSessionId)) {
    return { ok: false, status: 403, error: '无权导出该对话' };
  }
  return {
    ok: true,
    store: scopes.sessionStore(key),
    key,
    sessionId: resolved?.sessionId || row?.sessionId || wanted,
  };
}

/**
 * Resolve one record's JSON file inside a layer directory, or null.
 * @param {string} dir
 * @param {string} id
 * @param {string} fallback
 */
export function recordPath(dir, id, fallback) {
  const root = path.resolve(dir);
  // The id may come from a stored document: keep the same safe-stem rule the
  // writer used, then verify the resolved file really stays under this layer.
  const file = path.resolve(root, `${safeStem(id, fallback)}.json`);
  const relative = path.relative(root, file);
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)) return null;
  return file;
}

/**
 * Resolve one record's JSON file inside a store, refusing anything outside it.
 * @param {any} store
 * @param {string} kind
 * @param {string} id
 */
export function recordFile(store, kind, id) {
  const value = String(id ?? '').trim();
  if (value === '') return null;
  if (kind === 'knowledge') {
    const doc = /** @type {any[]} */ (store.documents()).find((row) => row.doc_id === value);
    if (!doc) return null;
    // remember() writes through its case-safe path resolver; joining the raw
    // doc_id here let '../../secret' read a JSON file outside knowledge/.
    const file = typeof store.knowledgeFilePath === 'function'
      ? store.knowledgeFilePath(doc.doc_id)
      : recordPath(store.knowledgeDir, doc.doc_id, 'doc');
    return file && fs.existsSync(file) ? file : null;
  }
  if (kind === 'context') {
    const record = store.loadContext(value);
    if (!record) return null;
    const file = recordPath(store.contextDir, record.context_id, 'context');
    return file && fs.existsSync(file) ? file : null;
  }
  if (kind === 'snapshot') {
    const record = store.loadSnapshot(value);
    if (!record) return null;
    const file = recordPath(store.snapshotDir, record.snapshot_id, 'snapshot');
    return file && fs.existsSync(file) ? file : null;
  }
  return null;
}

/** @param {string|undefined} address */
export function isLoopback(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

/**
 * The panel is loopback-only. Accept only a Host that is literally a loopback
 * name, and reject a port that does not match the socket the request arrived
 * on. This is the DNS-rebinding guard: a page on `evil.example` resolving to
 * 127.0.0.1 still sends `Host: evil.example`, so binding alone is not enough.
 */
/**
 * @param {any} host
 * @param {number|undefined} localPort
 */
export function trustedHost(host, localPort) {
  if (host === 'dsh-app') return true;
  if (typeof host !== 'string' || host === '') return false;
  let parsed;
  try {
    parsed = new URL(`http://${host}`);
  } catch {
    return false;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '[::1]') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return false;
  if (parsed.port !== '') {
    // Without the actual socket port there is nothing to compare the Host
    // port against; a soft check would accept a mismatched port.
    if (!Number.isInteger(localPort) || parsed.port !== String(localPort)) return false;
  }
  return true;
}

/**
 * @param {string} origin
 * @param {any} host
 * @param {number|undefined} localPort
 */
export function originTrusted(origin, host, localPort) {
  try {
    const url = new URL(origin);
    // The desktop shell's custom scheme is not reachable from a web page.
    if (url.protocol === 'dsh-app:') return host === 'dsh-app' || trustedHost(host, localPort);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    return trustedHost(host, localPort) && url.host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Every panel route requires a loopback peer and a Host that names this server.
 * The Host check is the DNS-rebinding fence: a page on `evil.example` resolving
 * to 127.0.0.1 still sends `Host: evil.example`, so the listener address alone
 * is not enough.
 *
 * A request with no `Origin` is admitted on that fence alone. This is the rule
 * DSH itself applies to application routes (`isTrustedApiRequest`), and it is
 * the only shape the Desktop shell can produce: the shell serves this panel
 * from `dsh-app://app` and forwards every application request to the loopback
 * Host after stripping `Origin`, `Sec-Fetch-Site` and the original `Host`, then
 * re-attaches its own credential. Requiring a browser marker here rejected the
 * panel's own forwarded requests with "请求来源不受信任".
 *
 * A browser that does attach `Origin` must name this exact authority; an
 * explicit `Sec-Fetch-Site: cross-site` marker is refused either way, and the
 * opaque `null` origin is refused because it names no authority at all. This
 * stays rebinding/CSRF fencing, not authentication — a process running as the
 * same user can read the memory files directly, so the OS account is the real
 * boundary.
 *
 * @param {any} request
 * @param {{allowNonBrowser?: boolean, [key: string]: any}} [_options] retained for
 *   the MCP route's call sites; the fence above already admits non-browser
 *   clients, and that route enforces its own bearer token.
 */
export function isTrustedRequest(request, _options = /** @type {any} */ ({})) {
  if (!isLoopback(request.socket?.remoteAddress)) return false;
  const host = request.headers?.host;
  const localPort = request.socket?.localPort;
  if (!trustedHost(host, localPort)) return false;
  if (request.headers?.['sec-fetch-site'] === 'cross-site') return false;
  const origin = request.headers?.origin;
  if (typeof origin === 'string' && origin !== '') {
    return originTrusted(origin, host, localPort);
  }
  return true;
}

/**
 * Constant-time bearer comparison for the MCP loopback token.
 * @param {any} value
 * @param {string} token
 */
export function bearerMatches(value, token) {
  const expected = Buffer.from(`Bearer ${token}`, 'utf8');
  const actual = Buffer.from(String(value ?? ''), 'utf8');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * @param {import('node:http').IncomingMessage} request
 * @param {import('node:http').ServerResponse} response
 */
export function applyCors(request, response) {
  if (!isLoopback(request.socket?.remoteAddress)) return;
  const host = request.headers?.host;
  const localPort = request.socket?.localPort;
  if (!trustedHost(host, localPort)) return;
  const origin = request.headers?.origin;
  if (typeof origin !== 'string' || origin === '') return;
  if (!originTrusted(origin, host, localPort)) return;
  response.setHeader('access-control-allow-origin', origin);
  response.setHeader('vary', 'origin');
  response.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
  response.setHeader('access-control-allow-headers', 'content-type, authorization, x-ai-for-memory-session');
  response.setHeader('access-control-max-age', '600');
}

/**
 * @param {number} status
 * @param {string} message
 */
export function httpError(status, message) {
  /** @type {Error & {status?: number}} */
  const error = new Error(message);
  error.status = status;
  return error;
}

/**
 * @param {import('node:http').IncomingMessage} request
 * @returns {Promise<any>}
 */
export async function readJson(request, options = /** @type {{allowArray?: boolean}} */ ({})) {
  const type = String(request.headers?.['content-type'] ?? '');
  if (!type.includes('application/json')) throw httpError(415, 'Content-Type 必须是 application/json');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw httpError(413, '请求体过大');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    const parsed = JSON.parse(text);
    if (options.allowArray === true) {
      // JSON-RPC batches are arrays; the panel routes still require objects so
      // `body?.root` cannot silently become `undefined` for a malformed body.
      return parsed !== null && typeof parsed === 'object' ? parsed : {};
    }
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw httpError(400, '请求体不是合法 JSON');
  }
}

/**
 * Open a path in the OS file manager.
 *
 * Resolves with `{ ok }` instead of throwing: a missing `xdg-open`/`open` emits
 * an async `error` event, and without a listener Node treats it as an uncaught
 * exception and kills the DSH Host.
 *
 * @param {string} target
 * @param {any} [spawnImpl]
 */
export function openInFileManager(target, spawnImpl = spawn) {
  const [command, args] = process.platform === 'win32'
    ? ['explorer.exe', [target]]
    : process.platform === 'darwin'
      ? ['open', [target]]
      : ['xdg-open', [target]];
  return new Promise((resolve) => {
    /** @type {import('node:child_process').ChildProcess} */
    let child;
    try {
      child = spawnImpl(command, args, { detached: true, stdio: 'ignore' });
    } catch (error) {
      resolve({ ok: false, error: `无法打开文件管理器（${command}）：${errorMessage(error)}` });
      return;
    }
    child.once('error', (error) => {
      resolve({ ok: false, error: `无法打开文件管理器（${command}）：${errorCode(error) ?? errorMessage(error)}` });
    });
    child.once('spawn', () => {
      child.unref();
      resolve({ ok: true });
    });
  });
}

/**
 * Row shape shared by the conversation list and `selectedSession`.
 * @param {any} row
 * @param {any} counts
 * @param {boolean} isCurrent
 */
export function sessionRow(row, counts, isCurrent) {
  const name = row.name ?? row.label ?? row.title ?? '';
  return {
    key: row.key,
    sessionId: row.sessionId ?? '',
    parentSessionId: row.parentSessionId ?? '',
    workspace: row.workspace ?? '',
    label: row.label ?? '',
    title: row.title ?? '',
    name,
    public: row.public === true,
    viewers: Array.isArray(row.viewers) ? [...row.viewers] : [],
    displayLabel: name !== ''
      ? `${isCurrent ? '当前对话' : '对话'} ${name}`
      : (row.sessionId
        ? `${isCurrent ? '当前对话' : '对话'} ${shortSessionId(row.sessionId)}`
        : `对话 ${row.key.slice(-6)}`),
    createdAt: row.createdAt ?? '',
    updatedAt: row.updatedAt ?? '',
    current: isCurrent,
    counts,
  };
}
