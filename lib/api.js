/**
 * HTTP API backing the Web panel.
 *
 * Routes (same-origin, loopback only):
 *   GET  /ai-for-memory/api/memory/export  full JSON snapshot of all six layers
 *   GET  /ai-for-memory/api/state     memory snapshot for one registered root
 *   POST /ai-for-memory/api/reveal    open a registered root in the OS file manager
 *   POST /ai-for-memory/api/knowledge/verify  confirm one model-authored knowledge doc
 *   POST /ai-for-memory/api/config    persist a fixed memory directory via configEditor
 *
 * The API never reads arbitrary paths: a root must come from the registry or
 * from the plugin's own configured `root`. A conversation must be one the
 * plugin itself recorded under `<root>/sessions` (or the id the Host is
 * currently using), so the state route is not a generic Session reader either.
 */

import { spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { MemoryScopes, isSessionKey, sessionKey, shortSessionId } from './scopes.js';
import { isSessionActive, recentSessionId } from './activity.js';
import { buildUiState } from './ui-state.js';
import { listRootRows, pruneTestRoots, resolveRegisteredRoot, samePath } from './registry.js';
import { defaultMemoryDirIgnoreStatus } from './gitignore.js';
import { externalConfigFrom, normalizeExternal, probe as probeExternal } from './external.js';
import { buildRagIndex, embeddingIdentity, ragModeStatus, ragStats, sameEmbeddingSpace } from './rag.js';
import { exportArtifact, snapshotExportPayload } from './export.js';
import { ensureMcpToken, mcpTokenPath } from './mcp-token.js';
import {
  commitSync, initSync, probeHost, pullSync, pushSync, readSyncConfig, syncStatus, writeSyncConfig, } from './git-sync.js';
import { listLocalModelsCached, resetLocalModelsCache } from './model-catalog.js';
import {
  autoStartSkips, localEngineStatus, missingLocalEngineKinds, startLocalEngine, stopLocalEngine, updateModelConfig, waitForLocalAdoption, } from './local-engine.js';
import { MCP_PATH, handleMcpMessage } from './mcp.js';
import { runSecurityCheck } from './security-check.js';
import { dshSessionsDir } from './dsh-workspace.js';
import {
  formatRepairReport, repairSessionLog, resolveSessionLogTarget, scanSessionLogs, zstdAvailable, } from './session-repair.js';
import { formatContextMarkdown } from './context.js';
import { sqliteAvailable } from './knowledge-sqlite.js';
import { appendAudit, readAudit } from './audit.js';
import { formatPressure, usagePercentOf } from './pressure.js';
import { effectivePluginConfig, localModelRouting } from './model-routing.js';
import { scheduleLocalRagRefresh } from './rag-auto.js';
import { currentDshModel, listCloudProviders, listDshModels, probeCloudApi, removeCloudProvider, saveCloudProvider, saveModelRateLimit, selectDshModel } from './cloud-api.js';
import { ensureCloudRateLimit } from './cloud-rate-limit.js';
import { safeStem, errorMessage, errorCode } from './util.js';
import { DEFAULTS, capabilityDenied, validateConfig } from './config.js';

const PREFIX = '/ai-for-memory/api';
const MAX_BODY_BYTES = 64 * 1024;

const ZERO_COUNTS = Object.freeze({
  staging: 0, archive: 0, snapshots: 0, knowledge: 0, decisions: 0, contexts: 0,
});

/**
 * @param {import('node:http').ServerResponse} response
 * @param {number} status
 * @param {any} payload
 */
function sendJson(response, status, payload) {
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
function directoryBytes(dir) {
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
function storageSummary(root) {
  const layers = ['staging', 'archive', 'snapshots', 'knowledge', 'decisions', 'contexts', 'backups'];
  /** @type {Record<string, number>} */
  const bytes = {};
  for (const layer of layers) bytes[layer] = directoryBytes(path.join(root, layer));
  return {
    totalBytes: directoryBytes(root),
    bytes,
  };
}

/**
 * Locate a binary on PATH without spawning a shell.
 * @param {string} command
 * @returns {string|null}
 */
function findExecutable(command) {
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
 */
function usageRows(scopes, limit = 300) {
  const entries = [
    { scope: 'shared', session: '', label: 'shared', store: scopes.sharedStore() },
    .../** @type {any[]} */ (scopes.listSessions()).map((row) => ({
      scope: 'session',
      session: row.sessionId || row.key,
      label: row.label || row.sessionId || row.key,
      store: scopes.sessionStore(row.key),
    })),
  ];
  const rows = [];
  for (const entry of entries) {
    const store = entry.store;
    const docs = store.documents();
    if (docs.length === 0) continue;
    const usage = store.knowledgeUsage();
    const weights = store.knowledgeWeights();
    for (const doc of docs) {
      const hit = usage[doc.doc_id] ?? null;
      rows.push({
        doc_id: doc.doc_id,
        text: String(doc.text ?? '').slice(0, 240),
        category: doc.category ?? '',
        scope: entry.scope,
        session: entry.session,
        label: entry.label,
        count: Number.isInteger(hit?.count) ? hit.count : 0,
        at: hit?.at ?? '',
        weight: weights[doc.doc_id] ?? 0,
        verified: doc.verified === true,
      });
    }
  }
  return rows
    .sort((left, right) => left.weight - right.weight || left.count - right.count)
    .slice(0, limit);
}

/**
 * Conversation rows with public state, counts and on-disk bytes.
 * @param {any} scopes
 */
function conversationRows(scopes, currentKey = '', currentSessionId = '') {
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
function rowVisibleTo(row, currentKey, currentSessionId) {
  if (row === null || typeof row !== 'object') return false;
  if (row.key === currentKey) return true;
  if (row.public === true) return true;
  const viewers = Array.isArray(row.viewers) ? row.viewers : [];
  if (viewers.length === 0) return false;
  return viewers.includes(currentKey) || (currentSessionId !== '' && viewers.includes(currentSessionId));
}

/** The memory key of the conversation that made this request. @param {any} scopes @param {any} deps */
function currentScopeKey(scopes, deps) {
  const sessionId = String(recentSessionId(deps.runtime) ?? '').trim();
  if (sessionId === '') return '';
  return scopes.resolve(sessionId)?.key ?? sessionKey(sessionId);
}

/**
 * Resolve one session key only if the requesting conversation may read it.
 * `reason` distinguishes "not a known conversation" from "known but hidden" so
 * routes can return 404 vs 403 without leaking whether a hidden key exists.
 *
 * @param {any} scopes
 * @param {any} deps
 * @param {string} key
 * @returns {{ok: true, key: string, sessionId: string, currentKey: string, currentSessionId: string} | {ok: false, reason: 'missing'|'hidden'}}
 */
function requireSessionAccess(scopes, deps, key) {
  const currentSessionId = String(recentSessionId(deps.runtime) ?? '').trim();
  const currentKey = currentScopeKey(scopes, deps);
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
 * @param {any} deps
 * @param {any} requested
 * @returns {{ok: true, store: any, key: string, sessionId: string} | {ok: false, status: number, error: string}}
 */
function resolveExportSession(scopes, deps, requested) {
  const currentSessionId = String(recentSessionId(deps.runtime) ?? '').trim();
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
function recordPath(dir, id, fallback) {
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
function recordFile(store, kind, id) {
  const value = String(id ?? '').trim();
  if (value === '') return null;
  if (kind === 'knowledge') {
    const doc = /** @type {any[]} */ (store.documents()).find((row) => row.doc_id === value);
    if (!doc) return null;
    // remember() writes the file through safeStem(doc_id); joining the raw
    // doc_id here let '../../secret' read a JSON file outside knowledge/.
    const file = recordPath(store.knowledgeDir, doc.doc_id, 'doc');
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
function isLoopback(address) {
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
function trustedHost(host, localPort) {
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
function originTrusted(origin, host, localPort) {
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
 * Every panel route requires a loopback peer, a trusted Host, and browser fetch
 * metadata: a same-origin `Origin`, or `Sec-Fetch-Site: same-origin`. `none`
 * is not accepted: a local script can send it just as easily as a browser, so
 * accepting it would only pretend to authenticate the caller.
 *
 * Browsers send both without any help; a local script (`curl`, an npm
 * postinstall hook, a VS Code extension) sends neither, so it is rejected
 * instead of being silently allowed. This is CSRF/naive-script hardening, not
 * authentication — a process running as the same user can forge the headers or
 * simply read the memory files, so the real boundary is the OS account.
 *
 * `allowNonBrowser` is for the MCP route: MCP clients are not browsers (no
 * Origin, no Fetch Metadata) and that route carries its own bearer token.
 *
 * @param {any} request
 * @param {{allowNonBrowser?: boolean, [key: string]: any}} [options]
 */
export function isTrustedRequest(request, options = /** @type {any} */ ({})) {
  if (!isLoopback(request.socket?.remoteAddress)) return false;
  const host = request.headers?.host;
  const localPort = request.socket?.localPort;
  if (!trustedHost(host, localPort)) return false;
  const origin = request.headers?.origin;
  if (typeof origin === 'string' && origin !== '') {
    return originTrusted(origin, host, localPort);
  }
  const site = request.headers?.['sec-fetch-site'];
  if (options.allowNonBrowser === true) {
    return site === undefined || site === 'same-origin';
  }
  return site === 'same-origin';
}

/**
 * Constant-time bearer comparison for the MCP loopback token.
 * @param {any} value
 * @param {string} token
 */
function bearerMatches(value, token) {
  const expected = Buffer.from(`Bearer ${token}`, 'utf8');
  const actual = Buffer.from(String(value ?? ''), 'utf8');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * @param {import('node:http').IncomingMessage} request
 * @param {import('node:http').ServerResponse} response
 */
function applyCors(request, response) {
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
  response.setHeader('access-control-allow-headers', 'content-type, authorization');
  response.setHeader('access-control-max-age', '600');
}

/**
 * @param {number} status
 * @param {string} message
 */
function httpError(status, message) {
  /** @type {Error & {status?: number}} */
  const error = new Error(message);
  error.status = status;
  return error;
}

/**
 * @param {import('node:http').IncomingMessage} request
 * @returns {Promise<any>}
 */
async function readJson(request, options = /** @type {{allowArray?: boolean}} */ ({})) {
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
function sessionRow(row, counts, isCurrent) {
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

/**
 * Register the panel API.
 *
 * @param {any} ctx - plugin context.
 * @param {{config: any, entry: any|undefined, editor: any|undefined,
 *   registryDir: string, runtime?: object, [key: string]: any}} deps
 */
export function installApi(ctx, deps) {
  if (typeof ctx?.inject !== 'function') return;
  const inject = /** @type {(names: string[], callback: (webCtx: any) => any) => any} */ (ctx.inject);
  inject(['webServer'], (webCtx) => {
    /** @type {{register: (spec: {kind: string, path: string, handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => any}) => any} | undefined} */
    const server = webCtx.webServer ?? (typeof webCtx.get === 'function' ? webCtx.get('webServer') : undefined);
    if (!server || typeof server.register !== 'function') return undefined;

    // Registry cleanup belongs to startup, not to a GET. A panel poll must not
    // write roots.json; doing so raced concurrent rememberRoot() writes: the
    // prune read the list before taking the lock and then wrote its stale
    // `kept` array over a root registered in between.
    try {
      const pruned = pruneTestRoots(deps.registryDir);
      if (pruned > 0) {
        appendAudit(deps.registryDir, { action: 'registry.prune', root: deps.registryDir, detail: `${pruned} test root(s)` });
      }
    } catch {
      // Registry cleanup is best effort and must never block the API.
    }

    /**
     * Register one exact route. The explicit handler type gives every route
     * callback contextual request/response types under noImplicitAny instead of
     * 40 separate `(request, response)` annotations.
     *
     * @type {(routePath: string,
     *   handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => any,
     *   options?: any) => any}
     */
    const register = (routePath, handler, options = {}) => webCtx.effect(
      () => server.register({
        kind: 'exact',
        path: routePath,
        handler: async (request, response) => {
          // Enforce the loopback Host/Origin guard on every method, including
          // GET and OPTIONS. CORS headers alone cannot stop DNS rebinding:
          // the rebinding page is same-origin with its own Host name.
          if (!isTrustedRequest(request, options)) {
            sendJson(response, 403, { ok: false, error: '请求来源不受信任' });
            return;
          }
          applyCors(request, response);
          if (request.method === 'OPTIONS') {
            response.writeHead(204);
            response.end();
            return;
          }
          try {
            await handler(request, response);
          } catch (error) {
            if (!response.headersSent) {
              sendJson(response, Number(/** @type {any} */ (error)?.status) || 500, { ok: false, error: String(errorMessage(error)) });
            } else if (!response.writableEnded) {
              // A handler that threw after writeHead cannot send JSON, but it
              // must still terminate the response or the client waits forever.
              try { response.end(); } catch { /* already closed */ }
            }
          }
        },
      }),
      `ai-for-memory: route ${routePath}`,
    );

    const fixedRoots = () => (deps.config.root ? [path.resolve(deps.config.root)] : []);

    // Cheap selection read for the panel's two-way sync. This deliberately does
    // not enumerate providers/models, so polling it cannot trigger a long model
    // catalog response or a Config reload.
    register(`${PREFIX}/model-selection`, async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      const current = currentDshModel({
        agents: deps.getService?.('agents'),
        agentDefaultModel: deps.getService?.('agentDefaultModel'),
        sessionId: recentSessionId(deps.runtime),
      });
      sendJson(response, 200, { ok: true, current });
    });

    // Cloud model APIs for DSH itself. These edit the llm-pi-ai provider map,
    // not this plugin's retrieval endpoints. Reads are always available; writes
    // need capabilityApi because they change host-level model configuration.
    register(`${PREFIX}/cloud-providers`, async (request, response) => {
      const services = {
        editor: deps.editor,
        credentials: deps.credentials,
        registryDir: deps.registryDir,
        llm: deps.llm,
        agentDefaultModel: deps.agentDefaultModel,
        agents: deps.getService?.('agents'),
        sessionId: recentSessionId(deps.runtime),
        runtime: deps.runtime,
      };
      if (request.method === 'GET') {
        try {
          /** @type {any} */
          let providers = { available: false, providers: [], error: '' };
          try {
            providers = await listCloudProviders(services);
          } catch (error) {
            providers = { available: false, providers: [], error: String(errorMessage(error)) };
          }
          const dsh = await listDshModels(services);
          sendJson(response, 200, {
            ok: true,
            ...providers,
            current: dsh.current,
            dsh_models: dsh.models,
            dsh_available: dsh.available,
          });
        } catch (error) {
          sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        }
        return;
      }
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'GET, POST' });
        response.end();
        return;
      }
      const body = await readPost(request, response);
      if (body === null) return;
      const action = String(body?.action ?? '');
      if (action === 'select') {
        try {
          const result = await selectDshModel(services, body);
          sendJson(response, 200, { ok: true, ...result });
        } catch (error) {
          sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        }
        return;
      }
      // `test` sends a request to a caller-supplied address, so it needs the
      // same grant as save/remove: the documentation promises that, and a
      // local page or process must not be able to use the panel as an egress
      // proxy merely because the capability was never granted.
      if (action === 'test') {
        const denied = capabilityDenied(deps.config, 'api');
        if (denied !== '') {
          sendJson(response, 403, { ok: false, error: denied });
          return;
        }
        try {
          // A human at the local panel may point DSH at a server on this
          // machine (LM Studio, llama.cpp); the model-facing tool path keeps
          // the strict public-only check.
          const result = await probeCloudApi(body, undefined, { allowPrivate: true });
          sendJson(response, result.ok === true ? 200 : 400, result);
        } catch (error) {
          sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        }
        return;
      }
      if (action !== 'save' && action !== 'remove' && action !== 'limits') {
        sendJson(response, 400, { ok: false, error: 'action 必须是 save/remove/limits/select/test' });
        return;
      }
      const denied = capabilityDenied(deps.config, 'api');
      if (denied !== '') {
        sendJson(response, 403, { ok: false, error: denied });
        return;
      }
      try {
        const result = action === 'save'
          ? await saveCloudProvider(services, body)
          : action === 'remove'
            ? await removeCloudProvider(services, body?.provider)
            : saveModelRateLimit(services, body);
        // A panel save is the moment throttling can start for the first time.
        // Startup skipped the listener when nothing was enabled, so install it
        // now instead of waiting for a plugin reload.
        if (action === 'limits') ensureCloudRateLimit(ctx, deps.registryDir);
        sendJson(response, 200, { ok: true, ...result });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
      }
    });

    // MCP egress. Streamable HTTP JSON-RPC is stateless here: POST a request,
    // receive a JSON response. MCP clients are not browsers (Claude Desktop,
    // Cursor or curl send no Origin/Sec-Fetch-Site), so this route opts out of
    // the browser fetch-metadata requirement; the loopback Host check still
    // applies and the bearer token is the gate. A browser request that does
    // arrive with an Origin must still be same-origin.
    register(MCP_PATH, async (request, response) => {
      if (deps.config.mcpEnabled !== true) {
        sendJson(response, 404, { ok: false, error: 'MCP 出口未启用' });
        return;
      }
      // The startup rewrite of mcpEnabled is not a capability check: a config
      // reload must not leave the HTTP surface open without the explicit grant.
      if (deps.config.capabilityMcp !== true) {
        sendJson(response, 404, { ok: false, error: 'MCP 能力未授权（capabilityMcp=false）' });
        return;
      }
      const token = typeof deps.mcpToken === 'string' && deps.mcpToken !== ''
        ? deps.mcpToken
        : (deps.config.mcpToken ?? '');
      if (token === '') {
        // An empty token is not "auth disabled"; it means setup is incomplete.
        sendJson(response, 503, { ok: false, error: 'MCP 访问令牌尚未生成，请先在面板轮换令牌' });
        return;
      }
      const auth = String(request.headers?.authorization ?? '');
      if (!bearerMatches(auth, token)) {
        response.setHeader('www-authenticate', 'Bearer');
        sendJson(response, 401, { ok: false, error: 'MCP 访问令牌不正确' });
        return;
      }
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return;
      }
      let body;
      try {
        body = await readJson(request, { allowArray: true });
      } catch (error) {
        sendJson(response, 200, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: String(errorMessage(error)) },
        });
        return;
      }
      const reply = await handleMcpMessage(body, {
        /** @param {string} name @param {any} args @param {any} [target] */
        runTool: (name, args, target) => deps.runMcpTool(name, args, {
          ...(target ?? {}),
          enforceMcpTools: true,
        }),
        listRoots: deps.listMcpRoots,
        version: deps.version,
        allowedTools: Array.isArray(deps.config?.mcpTools) && deps.config.mcpTools.length > 0
          ? deps.config.mcpTools : null,
      });
      if (reply === null) {
        response.writeHead(202);
        response.end();
        return;
      }
      sendJson(response, 200, reply);
    }, { allowNonBrowser: true });

    // Rotate the auto-generated MCP bearer token. The old value stops working
    // immediately: the file is rewritten and `deps.mcpToken` (read per MCP
    // request) is replaced in place. A configured `mcpToken` is user-managed,
    // so the panel refuses to rotate it here.
    register(`${PREFIX}/mcp/rotate`, async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return;
      }
      if (deps.config?.mcpEnabled !== true) {
        sendJson(response, 400, { ok: false, error: 'MCP 出口未启用' });
        return;
      }
      if (deps.config?.capabilityMcp !== true) {
        sendJson(response, 403, { ok: false, error: '没有 capabilityMcp，不能轮换 MCP 令牌' });
        return;
      }
      if (typeof deps.config?.mcpToken === 'string' && deps.config.mcpToken.trim() !== '') {
        sendJson(response, 400, { ok: false, error: '当前使用配置里的 mcpToken；请在设置里修改它，面板不轮换自定义令牌' });
        return;
      }
      const file = mcpTokenPath(deps.registryDir);
      try {
        fs.unlinkSync(file);
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
      }
      const access = ensureMcpToken(deps.registryDir, '');
      let persisted;
      try {
        persisted = fs.readFileSync(access.file, 'utf8').trim();
      } catch {
        persisted = '';
      }
      if (persisted === '' || persisted !== access.token) {
        sendJson(response, 500, { ok: false, error: '无法把新的 MCP 令牌写入本机文件；请检查 registry 目录权限后重试' });
        return;
      }
      deps.mcpToken = access.token;
      deps.mcpTokenFile = access.file;
      appendAudit(deps.registryDir, { action: 'mcp.rotate', root: deps.registryDir, detail: 'token rotated' });
      // The token itself is never echoed: read it from the file on this host.
      sendJson(response, 200, { ok: true, tokenFile: access.file });
    });

    /**
     * Resolve one writable store for a panel action.
     * @param {string} rootPath
     * @param {any} scope
     * @param {any} session
     */
    const storeForScope = (rootPath, scope, session) => {
      const scopes = new MemoryScopes(rootPath, {
        maxContentChars: deps.config.maxContentChars,
        maxSnapshotBytes: deps.config.maxSnapshotBytes,
        defaultTopK: deps.config.defaultTopK,
        recencyWeight: deps.config.recencyWeight,
        recencyGapFill: deps.config.recencyGapFill,
        ttlDays: deps.config.ttlDays,
        stagingRetentionDays: deps.config.stagingRetentionDays,
        contextRetentionDays: deps.config.contextRetentionDays,
        decisionRetentionDays: deps.config.decisionRetentionDays,
        autoDecisionRetentionDays: deps.config.autoDecisionRetentionDays,
        backupRetentionDays: deps.config.backupRetentionDays,
        redactSecrets: deps.config.redactSecrets,
      });
      if (scope === 'shared') return { store: scopes.sharedStore(), scopes };
      const value = String(session ?? recentSessionId(deps.runtime) ?? '').trim();
      if (value === '') return null;
      const key = isSessionKey(value) ? value : (scopes.resolve(value)?.key || sessionKey(value) || '');
      if (key === '') return null;
      // A session id supplied by the panel is not an authorization grant. The
      // same self/public/viewers rule used by export and state must gate every
      // writable action, otherwise a hidden conversation is readable by URL.
      if (!requireSessionAccess(scopes, deps, key).ok) return null;
      return { store: scopes.sessionStore(key), scopes };
    };

    /**
     * Resolve a panel-selected root and live conversation for a tool call.
     * @param {any} body
     */
    const panelTarget = (body) => {
      const rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      if (typeof rootPath !== 'string' || rootPath === '') {
        throw new Error('记忆根目录不可用');
      }
      const row = /** @type {any[]} */ (listRootRows(deps.registryDir, deps.config.root))
        .find((candidate) => samePath(candidate.root, rootPath));
      return {
        root: rootPath,
        workspace: row?.workspace ?? rootPath,
        sessionId: typeof body?.session === 'string' ? body.session : undefined,
      };
    };

    /**
     * @param {string} toolName
     * @param {any} args
     * @param {any} body
     */
    const runPanelTool = async (toolName, args, body) => {
      if (typeof deps.runMcpTool !== 'function') throw new Error('当前运行环境没有可调用的记忆工具');
      return deps.runMcpTool(toolName, args, panelTarget(body));
    };

    /**
     * @param {import('node:http').IncomingMessage} request
     * @param {import('node:http').ServerResponse} response
     */
    const readPost = async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return null;
      }
      if (!isTrustedRequest(request, { allowNonBrowser: true })) {
        sendJson(response, 403, { ok: false, error: '请求来源不受信任' });
        return null;
      }
      try {
        return await readJson(request);
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return null;
      }
    };

    register(`${PREFIX}/search`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      try {
        const text = await runPanelTool('aim_search', {
          query: body?.query,
          scope: body?.scope,
          category: body?.category,
          route: body?.route,
          mode: body?.mode,
          top_k: body?.top_k,
        }, body);
        sendJson(response, 200, { ok: true, text: String(text ?? '') });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
      }
    });

    register(`${PREFIX}/ask`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      try {
        const text = await runPanelTool('aim_ask', body, body);
        sendJson(response, 200, { ok: true, text: String(text ?? '') });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
      }
    });

    register(`${PREFIX}/memory/action`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      const action = typeof body?.action === 'string' ? body.action : '';
      const allowed = new Set(['stage', 'archive', 'snapshot', 'remember', 'promote', 'incident']);
      if (!allowed.has(action)) {
        sendJson(response, 400, { ok: false, error: '不支持的记忆动作' });
        return;
      }
      try {
        const text = await runPanelTool('aim_memory', { ...body, action }, body);
        sendJson(response, 200, { ok: true, text: String(text ?? '') });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
      }
    });

    register(`${PREFIX}/context/action`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      const action = typeof body?.action === 'string' ? body.action : '';
      if (!['save', 'clear'].includes(action)) {
        sendJson(response, 400, { ok: false, error: '不支持的上下文动作' });
        return;
      }
      try {
        const text = await runPanelTool('aim_context', { ...body, action }, body);
        appendAudit(deps.registryDir, { action: `context.${action}`, root: body?.root, detail: body?.context_id ?? '' });
        sendJson(response, 200, { ok: true, text: String(text ?? '') });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
      }
    });

    register(`${PREFIX}/context/restore`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      if (typeof body?.context_id !== 'string' || body.context_id.trim() === '') {
        sendJson(response, 400, { ok: false, error: '需要 context_id' });
        return;
      }
      try {
        const text = await runPanelTool('aim_context', {
          action: 'restore',
          context_id: body.context_id,
          scope: body.scope,
        }, body);
        appendAudit(deps.registryDir, { action: 'context.restore', root: body?.root, detail: body.context_id });
        sendJson(response, 200, { ok: true, text: String(text ?? '') });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
      }
    });

    register(`${PREFIX}/snapshot/restore`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      if (typeof body?.snapshot_id !== 'string' || body.snapshot_id.trim() === '') {
        sendJson(response, 400, { ok: false, error: '需要 snapshot_id' });
        return;
      }
      try {
        const text = await runPanelTool('aim_memory', {
          action: 'restore',
          snapshot_id: body.snapshot_id,
        }, body);
        appendAudit(deps.registryDir, { action: 'snapshot.restore', root: body?.root, detail: body.snapshot_id });
        sendJson(response, 200, { ok: true, text: String(text ?? '') });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
      }
    });

    register(`${PREFIX}/knowledge/forget`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      const denied = capabilityDenied(deps.config, 'forget');
      if (denied !== '') {
        sendJson(response, 403, { ok: false, error: denied });
        return;
      }
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      const scope = body?.scope === 'shared' ? 'shared' : 'session';
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      const resolved = storeForScope(rootPath, scope, body?.session);
      if (resolved === null) {
        sendJson(response, 400, { ok: false, error: '当前没有可用的对话' });
        return;
      }
      const result = resolved.store.forgetKnowledge(body?.doc_id);
      if (result.deleted !== true) {
        sendJson(response, 404, { ok: false, error: result.reason ?? '知识不存在' });
        return;
      }
      appendAudit(deps.registryDir, { action: 'knowledge.forget', root: rootPath, detail: result.doc_id ?? body?.doc_id });
      sendJson(response, 200, { ok: true, ...result });
    });

    register(`${PREFIX}/knowledge/pending/resolve`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      const action = body?.action;
      if (action !== 'accept' && action !== 'reject') {
        sendJson(response, 400, { ok: false, error: 'action 必须是 accept 或 reject' });
        return;
      }
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      const scope = body?.scope === 'shared' ? 'shared' : 'session';
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      const resolved = storeForScope(rootPath, scope, body?.session);
      if (resolved === null) {
        sendJson(response, 400, { ok: false, error: '当前没有可用的对话' });
        return;
      }
      const pending = /** @type {any[]} */ (resolved.store.pendingPromotions())
        .find((row) => row.pending_id === body?.pending_id);
      if (!pending) {
        sendJson(response, 404, { ok: false, error: '待确认更新不存在' });
        return;
      }
      if (action === 'reject') {
        const removed = resolved.store.clearPendingPromotionFor(pending.update_of, pending.text);
        appendAudit(deps.registryDir, { action: 'knowledge.pending.reject', root: rootPath, detail: pending.update_of });
        sendJson(response, 200, { ok: true, action, removed });
        return;
      }
      const doc = resolved.store.remember({
        doc_id: pending.update_of,
        text: pending.text,
        category: pending.category,
        source: pending.source,
        tags: [],
        provenance: 'model',
        verified: false,
      }, { confirm: true });
      resolved.store.clearPendingPromotionFor(pending.update_of, pending.text);
      appendAudit(deps.registryDir, { action: 'knowledge.pending.accept', root: rootPath, detail: pending.update_of });
      sendJson(response, 200, {
        ok: true,
        action,
        doc_id: doc?.doc_id ?? pending.update_of,
        revision: doc?.revision ?? null,
      });
    });

    register(`${PREFIX}/retention/cleanup`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      const scopes = new MemoryScopes(rootPath, {
        maxContentChars: deps.config.maxContentChars,
        maxSnapshotBytes: deps.config.maxSnapshotBytes,
        defaultTopK: deps.config.defaultTopK,
        recencyWeight: deps.config.recencyWeight,
        recencyGapFill: deps.config.recencyGapFill,
        ttlDays: deps.config.ttlDays,
        stagingRetentionDays: deps.config.stagingRetentionDays,
        contextRetentionDays: deps.config.contextRetentionDays,
        decisionRetentionDays: deps.config.decisionRetentionDays,
        autoDecisionRetentionDays: deps.config.autoDecisionRetentionDays,
        backupRetentionDays: deps.config.backupRetentionDays,
      });
      const stores = [scopes.sharedStore(), ...scopes.listSessions().map((row) => scopes.sessionStore(row.key))];
      const removed = { staging: 0, contexts: 0, decisions: 0, autoDecisions: 0, backups: 0 };
      for (const store of stores) {
        const result = store.pruneRetention();
        removed.staging += result.staging ?? 0;
        removed.contexts += result.contexts ?? 0;
        removed.decisions += result.decisions ?? 0;
        removed.autoDecisions += result.autoDecisions ?? 0;
        removed.backups += (result.backups ?? []).length;
      }
      appendAudit(deps.registryDir, {
        action: 'retention.cleanup',
        root: rootPath,
        detail: JSON.stringify(removed),
      });
      sendJson(response, 200, {
        ok: true,
        removed,
        storage: storageSummary(rootPath),
      });
    });

    register(`${PREFIX}/state`, async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      const url = new URL(request.url ?? '/', 'http://localhost');
      const roots = listRootRows(deps.registryDir, deps.config.root);
      const selected = resolveRegisteredRoot(
        url.searchParams.get('root'),
        deps.registryDir,
        fixedRoots(),
      );
      // The panel's first render must already see engines adopted from the
      // previous plugin process, not an empty list that invites a second start.
      await waitForLocalAdoption();
      const selectedRow = selected === null
        ? null
        : /** @type {any[]} */ (roots).find((row) => samePath(row.root, selected)) ?? null;
      const inferredWorkspace = selected !== null
        && path.basename(selected) === deps.config.directoryName
        ? path.dirname(selected)
        : '';
      const gitignore = selected === null || selectedRow?.fixed === true
        ? null
        : defaultMemoryDirIgnoreStatus(
          selected,
          selectedRow?.workspace ?? inferredWorkspace,
          deps.config.directoryName,
        );
      const effectiveConfig = effectivePluginConfig(deps.config);
      // One snapshot of the disk/lifecycle state for the three related fields.
      const localModels = listLocalModelsCached('', 5000, deps.config.localModelsRoot);
      const localEngines = localEngineStatus();
      const localEngineSkips = autoStartSkips();
      const missingLocalEngines = missingLocalEngineKinds(localModels, localEngines);
      const base = {
        ok: true,
        generatedAt: new Date().toISOString(),
        roots,
        gitignore,
        storage: selected ? storageSummary(selected) : null,
        fixedRoot: deps.config.root ?? '',
        directoryName: deps.config.directoryName,
        mode: deps.config.autoEnabled ? 'auto' : 'manual',
        autoEnabled: deps.config.autoEnabled,
        autoEveryRounds: deps.config.autoEveryRounds,
        // Local engine lifecycle: manual (panel only), always, or per-turn.
        engineLifecycle: ['manual', 'always', 'turn'].includes(deps.config.engineLifecycle)
          ? deps.config.engineLifecycle : 'manual',
        localModelsRoot: deps.config.localModelsRoot ?? '',
        localLlamaServer: deps.config.localLlamaServer ?? '',
        // Automatic snapshots are independent from automatic tidying.
        autoSnapshot: deps.config.autoSnapshot !== false,
        autoSnapshotEvery: deps.config.autoSnapshotEvery ?? 5,
        autoSnapshotMax: deps.config.autoSnapshotMax ?? 10,
        contextUsagePercent: deps.config.contextUsagePercent ?? 50,
        contextMaxTokens: deps.config.contextMaxTokens ?? 60000,
        toolsMode: deps.config.toolsMode === 'full' ? 'full' : 'core',
        defaultPublic: deps.config.defaultPublic === true,
        topicalClear: deps.config.topicalClear !== false,
        similarityThreshold: deps.config.similarityThreshold,
        keepRecentTurns: deps.config.keepRecentTurns,
        keepRecentSteps: deps.config.keepRecentSteps ?? 3,
        maxClearTurns: deps.config.maxClearTurns ?? 8,
        minClearChars: deps.config.minClearChars ?? 200,
        maxClearChars: deps.config.maxClearChars ?? 120000,
        maxContentChars: deps.config.maxContentChars ?? 30000,
        maxSnapshotBytes: deps.config.maxSnapshotBytes ?? 262144,
        maxMemoryExportBytes: deps.config.maxMemoryExportBytes ?? 67108864,
        defaultTopK: deps.config.defaultTopK ?? 5,
        queryExpand: deps.config.queryExpand !== false,
        localRerank: deps.config.localRerank === true,
        llmRewrite: deps.config.llmRewrite === true,
        maxContextChars: deps.config.maxContextChars ?? 30000,
        reviewHighRiskOnly: deps.config.reviewHighRiskOnly !== false,
        autoKnowledge: deps.config.autoKnowledge !== false,
        autoKnowledgeLimit: deps.config.autoKnowledgeLimit ?? 10,
        autoDecisionLog: deps.config.autoDecisionLog !== false,
        stagingRetentionDays: deps.config.stagingRetentionDays ?? 30,
        contextRetentionDays: deps.config.contextRetentionDays ?? 0,
        decisionRetentionDays: deps.config.decisionRetentionDays ?? 0,
        autoDecisionRetentionDays: deps.config.autoDecisionRetentionDays ?? 30,
        backupRetentionDays: deps.config.backupRetentionDays ?? 0,
        requestAnchor: deps.config.requestAnchor !== false,
        restoreMaxChars: deps.config.restoreMaxChars ?? 12000,
        // External model endpoint (never the API key) so the panel can show and
        // edit the address without keeping a secret in the browser.
        externalBaseUrl: deps.config.externalBaseUrl ?? '',
        externalModel: deps.config.externalModel ?? '',
        externalTimeoutMs: deps.config.externalTimeoutMs ?? 60000,
        externalEmbedBaseUrl: effectiveConfig.externalEmbedBaseUrl ?? '',
        externalEmbedModel: effectiveConfig.externalEmbedModel ?? '',
        externalRerankBaseUrl: effectiveConfig.externalRerankBaseUrl ?? '',
        externalRerankModel: effectiveConfig.externalRerankModel ?? '',
        configuredExternalEmbedBaseUrl: deps.config.externalEmbedBaseUrl ?? '',
        configuredExternalEmbedModel: deps.config.externalEmbedModel ?? '',
        configuredExternalRerankBaseUrl: deps.config.externalRerankBaseUrl ?? '',
        configuredExternalRerankModel: deps.config.externalRerankModel ?? '',
        localModelRouting: localModelRouting(),
        // User-provided model folders inside the plugin. These are manifests for
        // local API servers; the plugin never loads model weights itself. Scan
        // once: the reminder and the two payload fields share the same snapshot.
        localModels,
        localEngines,
        // Why a runnable model was not auto-started (for example a usable
        // configured embedding endpoint already answers). The panel shows this
        // next to the model so "engine never starts" has a visible reason.
        localEngineSkips,
        // A reminder, not an auto-start: the panel must not spawn a model just
        // because it exists on disk. Empty string means "nothing to say", which
        // also clears the reminder after the user starts the engine.
        localEngineReminder: missingLocalEngines.length === 0
          ? ''
          : `检测到 ${missingLocalEngines
            .map((kind) => (kind === 'rerank' ? 'Rerank' : 'Embedding')).join(' / ')}`
            + ' 模型，但还没有开启模型；到「设置 → 模型」启动。',
        // Device-local Git sync settings. No network action runs unless enabled.
        network: selected ? readSyncConfig(selected) : null,
        // Cloud keys never leave the host: the panel only learns whether one is
        // stored, so a saved token cannot be read back from the browser.
        externalHasApiKey: (deps.config.externalApiKey ?? '') !== '',
        externalEmbedHasApiKey: (deps.config.externalEmbedApiKey ?? '') !== '',
        externalRerankHasApiKey: (deps.config.externalRerankApiKey ?? '') !== '',
        // Per-layer mode: false = deterministic (offline), true = external model.
        archiveExternal: deps.config.archiveExternal === true,
        knowledgeExternal: deps.config.knowledgeExternal === true,
        contextExternal: deps.config.contextExternal === true,
        // Knowledge storage backend: 'json' files (default) or 'sqlite'.
        knowledgeBackend: deps.config.knowledgeBackend ?? 'json',
        // RAG mount switch (manual): the index is built by /rag/index or the
        // action=index tool; this only decides whether search uses it.
        ragMount: effectiveConfig.ragMount === true,
        ragMountConfigured: deps.config.ragMount === true,
        retrievalMode: effectiveConfig.retrievalMode,
        retrievalModeConfigured: deps.config.retrievalMode,
        retrievalModes: effectiveConfig.retrievalModes,
        retrievalOverrides: deps.config.retrievalOverrides ?? {},
        ragMode: effectiveConfig.ragMode,
        ragModeConfigured: deps.config.ragMode,
        // MCP egress: the endpoint is on the same loopback listener as the panel.
        mcpEnabled: deps.config.mcpEnabled === true,
        capabilityExport: deps.config.capabilityExport === true,
        capabilityForget: deps.config.capabilityForget === true,
        capabilityRepair: deps.config.capabilityRepair === true,
        capabilityMcp: deps.config.capabilityMcp === true,
        capabilityApi: deps.config.capabilityApi === true,
        mcpTools: Array.isArray(deps.config.mcpTools) ? deps.config.mcpTools : [],
        mcpPath: MCP_PATH,
        mcpHasToken: (deps.mcpToken ?? deps.config.mcpToken ?? '') !== '',
        mcpTokenFile: deps.mcpTokenFile ?? '',
        // Both models are mandatory for RAG: embedding indexes, rerank reorders.
        ragModelsReady: ragModeStatus(effectiveConfig, effectiveConfig.ragMode).ready,
        ragModelsMissing: ragModeStatus(effectiveConfig, effectiveConfig.ragMode).missing,
        sessionRepairAvailable: zstdAvailable(),
        sessionRepairNeed: 'Node 22.15+',
      };
      if (selected === null) {
        sendJson(response, 200, {
          ...base,
          selectedRoot: null,
          scope: 'session',
          sessionUnknown: true,
          currentSessionId: recentSessionId(deps.runtime),
          selectedSession: null,
          sessions: [],
          sessionsTotal: 0,
          shared: { counts: { ...ZERO_COUNTS }, hasData: false },
          counts: { ...ZERO_COUNTS },
          decisionsByOutcome: {},
          staging: [],
          archive: [],
          snapshots: [],
          knowledge: [],
          decisions: [],
          contexts: [],
        });
        return;
      }

      const scopes = new MemoryScopes(selected, {
        maxContentChars: deps.config.maxContentChars,
        maxSnapshotBytes: deps.config.maxSnapshotBytes,
        defaultTopK: deps.config.defaultTopK,
        recencyWeight: deps.config.recencyWeight,
        recencyGapFill: deps.config.recencyGapFill,
        ttlDays: deps.config.ttlDays,
      });
      const currentSessionId = recentSessionId(deps.runtime);
      const currentKey = currentScopeKey(scopes, deps);
      const requestedSession = String(url.searchParams.get('session') ?? '').trim();
      const wantedSession = requestedSession || currentSessionId;
      const requestedKey = requestedSession === ''
        ? ''
        : (scopes.resolve(requestedSession)?.key
          ?? (isSessionKey(requestedSession) ? requestedSession : sessionKey(requestedSession)) ?? '');
      if (requestedKey !== '' && requestedKey !== currentKey) {
        const access = requireSessionAccess(scopes, deps, requestedKey);
        if (!access.ok) {
          sendJson(response, 403, { ok: false, error: access.reason === 'hidden' ? '无权查看该对话' : '对话不存在' });
          return;
        }
      }
      const resolved = wantedSession === '' ? null : scopes.resolve(wantedSession);
      // An unanswered conversation-key (for example after switching memory roots)
      // must not be hashed into a brand-new empty conversation.
      const unknownKey = resolved === null && isSessionKey(wantedSession);
      const selectedKey = resolved?.key ?? (wantedSession === '' || unknownKey ? null : sessionKey(wantedSession));
      const selectedSessionId = resolved?.sessionId ?? (unknownKey ? '' : wantedSession);

      // Measured context pressure belongs to the live session, not to the
      // configured threshold. Keep both: `contextUsagePercent` is the setting,
      // `contextMeasuredPercent` is what the meter reports right now.
      let measuredPressure = null;
      try {
        const agents = deps.getService?.('agents');
        let liveAgent = selectedSessionId && typeof agents?.get === 'function'
          ? agents.get(selectedSessionId)
          : undefined;
        if (!liveAgent && typeof agents?.currentInitiator === 'function') {
          liveAgent = agents.currentInitiator() ?? undefined;
        }
        if (!liveAgent && typeof agents?.list === 'function') {
          const list = agents.list();
          liveAgent = Array.isArray(list) && list.length > 0 ? list[list.length - 1] : undefined;
        }
        const liveSession = liveAgent?.session;
        const meter = deps.getService?.('tokenMeter');
        if (liveSession && meter && typeof meter.contextPressure === 'function') {
          measuredPressure = meter.contextPressure(liveSession) ?? null;
        }
      } catch {
        measuredPressure = null;
      }
      const contextMeasuredPercent = usagePercentOf(measuredPressure);
      const contextMeasuredText = measuredPressure === null
        ? '未知（还没有测量数据）'
        : formatPressure(measuredPressure);

      // A conversation that has never written memory still gets a metadata row,
      // so the picker can show "current conversation" with empty counts.
      if (selectedKey !== null && selectedKey !== undefined && !resolved && selectedKey === currentKey) {
        scopes.ensureSession(selectedSessionId, {});
      }

      const allRows = /** @type {any[]} */ (scopes.listSessions())
        .filter((row) => rowVisibleTo(row, currentKey, currentSessionId));
      const MAX_ROWS = 40;
      const trimmed = allRows.length > MAX_ROWS && !allRows.slice(0, MAX_ROWS).some((row) => row.key === selectedKey);
      const visibleRows = trimmed
        ? [...allRows.slice(0, MAX_ROWS), ...allRows.filter((row) => row.key === selectedKey)]
        : allRows.slice(0, MAX_ROWS);
      const rows = visibleRows.map((row) => {
        const counts = scopes.counts(row.key);
        return sessionRow(row, counts, row.key === selectedKey);
      });
      if (selectedKey && !rows.some((row) => row.key === selectedKey) && selectedKey === currentKey) {
        rows.unshift(sessionRow({
          key: selectedKey,
          sessionId: selectedSessionId,
          public: deps.config.defaultPublic === true,
          createdAt: '',
          updatedAt: '',
        }, { ...ZERO_COUNTS }, true));
      }
      rows.sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));

      const requestedScope = String(url.searchParams.get('scope') ?? '');
      const scope = ['session', 'all', 'shared'].includes(requestedScope) ? requestedScope : 'session';

      const sharedCounts = scopes.sharedCounts();
      const sharedHasData = Object.values(sharedCounts).some((count) => count > 0);
      const sharedSource = {
        store: scopes.sharedStore(),
        scope: 'shared',
        key: '',
        sessionId: '',
        label: '共享',
      };

      let sources;
      if (scope === 'shared') {
        sources = [sharedSource];
      } else if (scope === 'all') {
        // Closed conversations are invisible to everyone except themselves, and
        // a named viewer list is invisible to everyone it does not name.
        sources = rows
          .filter((row) => rowVisibleTo(row, currentKey, currentSessionId))
          .map((row) => ({
            store: scopes.sessionStore(row.key),
            scope: 'session',
            key: row.key,
            sessionId: row.sessionId,
            label: row.current ? '本对话' : `对话 ${row.name || shortSessionId(row.sessionId)}`,
          }));
        if (sharedHasData) sources.push(sharedSource);
      } else {
        const own = rows.find((row) => row.key === selectedKey);
        sources = own
          ? [{
            store: scopes.sessionStore(own.key),
            scope: 'session',
            key: own.key,
            sessionId: own.sessionId,
            label: '本对话',
          }]
          : [sharedSource];
      }

      const state = buildUiState(sources);
      // The panel shows whether the current scope has a RAG index yet; the
      // build itself happens through POST /rag/index. The index also records
      // which embedding space it was built for, so switching provider/model
      // can be surfaced before a search falls back.
      const currentEmbedding = embeddingIdentity(normalizeExternal({
        baseUrl: effectiveConfig.externalBaseUrl,
        model: effectiveConfig.externalModel,
        embedBaseUrl: effectiveConfig.externalEmbedBaseUrl,
        embedModel: effectiveConfig.externalEmbedModel,
        apiKey: effectiveConfig.externalApiKey,
        timeoutMs: effectiveConfig.externalTimeoutMs,
      }));
      const stats = sources.length > 0
        ? ragStats(sources[0].store.root)
        : { built: false, docs: 0, considered: 0, truncated: 0, deduped: 0, dim: 0, model: '', endpoint: '', built_at: '' };
      const ragIndex = {
        ...stats,
        current_model: currentEmbedding.model,
        current_endpoint: currentEmbedding.endpoint,
        stale: stats.built === true && !sameEmbeddingSpace(stats, currentEmbedding),
      };
      // Which backend actually serves the knowledge rows (SQLite may have
      // downgraded to JSON on an old Node), plus the file shown in the panel.
      const knowledgeStorage = sources.length > 0
        ? sources[0].store.knowledgeBackendInfo()
        : { backend: deps.config.knowledgeBackend ?? 'json', file: '', sqliteAvailable: false, error: '' };
      sendJson(response, 200, {
        ...base,
        ...state,
        contextMeasuredPercent,
        contextMeasuredText,
        ragIndex,
        knowledgeStorage,
        selectedRoot: scopes.root,
        // Explicit scope wins over the merged view's inferred one.
        scope,
        sessionUnknown: selectedKey === null || selectedKey === undefined,
        currentSessionId,
        selectedSession: rows.find((row) => row.current) ?? null,
        sessions: rows,
        sessionsTotal: allRows.length,
        shared: { counts: sharedCounts, hasData: sharedHasData },
      });
    });

    register(`${PREFIX}/security/check`, async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      const url = new URL(request.url ?? '/', 'http://localhost');
      const selected = resolveRegisteredRoot(
        url.searchParams.get('root'),
        deps.registryDir,
        fixedRoots(),
      );
      if (selected === null) {
        sendJson(response, 400, { ok: false, error: '无法解析记忆目录' });
        return;
      }
      sendJson(response, 200, {
        ok: true,
        report: runSecurityCheck({ root: selected, config: deps.config, registryDir: deps.registryDir }),
      });
    });

    register(`${PREFIX}/diagnostics`, async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      const url = new URL(request.url ?? '/', 'http://localhost');
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(url.searchParams.get('root'), deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      await waitForLocalAdoption();
      const scopes = new MemoryScopes(rootPath, {
        maxContentChars: deps.config.maxContentChars,
        maxSnapshotBytes: deps.config.maxSnapshotBytes,
        defaultTopK: deps.config.defaultTopK,
        recencyWeight: deps.config.recencyWeight,
        recencyGapFill: deps.config.recencyGapFill,
        ttlDays: deps.config.ttlDays,
        stagingRetentionDays: deps.config.stagingRetentionDays,
        contextRetentionDays: deps.config.contextRetentionDays,
        decisionRetentionDays: deps.config.decisionRetentionDays,
        autoDecisionRetentionDays: deps.config.autoDecisionRetentionDays,
        backupRetentionDays: deps.config.backupRetentionDays,
      });
      const models = listLocalModelsCached('', 5000, deps.config.localModelsRoot);
      const llamaServer = findExecutable(deps.config.localLlamaServer || process.env.DSH_LLAMA_SERVER || process.env.LLAMA_SERVER || 'llama-server');
      let writable;
      try {
        fs.accessSync(rootPath, fs.constants.W_OK);
        writable = true;
      } catch {
        writable = false;
      }
      let sync;
      try {
        sync = await syncStatus(rootPath);
      } catch {
        sync = null;
      }
      const gitignore = defaultMemoryDirIgnoreStatus(
        rootPath,
        path.dirname(rootPath),
        deps.config.directoryName,
      );
      const usage = usageRows(scopes);
      const conversations = conversationRows(
        scopes,
        currentScopeKey(scopes, deps),
        String(recentSessionId(deps.runtime) ?? ''),
      );
      sendJson(response, 200, {
        ok: true,
        generatedAt: new Date().toISOString(),
        root: rootPath,
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        sqlite: sqliteAvailable(),
        sessionRepairAvailable: zstdAvailable(),
        sessionRepairNeed: 'Node 22.15+',
        git: {
          available: sync?.gitAvailable === true,
          version: sync?.gitAvailable === true ? 'available' : '',
          status: sync,
        },
        llamaServer,
        models: {
          root: models.root,
          roots: models.roots,
          categories: models.categories,
        },
        writable,
        gitignore,
        storage: storageSummary(rootPath),
        engines: localEngineStatus(),
        usage,
        conversations,
        audit: readAudit(deps.registryDir, 100),
      });
    });

    /**
     * Session-log health. This is deliberately independent of a memory root:
     * it reads DSH's own `sessions` directory, which is where an unloadable
     * conversation actually lives. Shallow scans only decode the header frame,
     * so the panel can list a 150 MiB log without reading it.
     */
    register(`${PREFIX}/session-logs`, async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      const url = new URL(request.url ?? '/', 'http://localhost');
      const deep = ['1', 'true', 'yes'].includes(String(url.searchParams.get('deep') ?? '').toLowerCase());
      const limitRaw = Number(url.searchParams.get('limit'));
      if (!zstdAvailable()) {
        sendJson(response, 200, {
          ok: false,
          unavailable: true,
          error: `会话日志修复需要 Node 22.15+；当前是 ${process.version}`,
          node: process.version,
        });
        return;
      }
      try {
        const scan = await scanSessionLogs(dshSessionsDir(), {
          deep,
          limit: Number.isInteger(limitRaw) && limitRaw > 0 ? limitRaw : undefined,
        });
        sendJson(response, 200, { ok: true, ...scan });
      } catch (error) {
        sendJson(response, 500, { ok: false, error: String(errorMessage(error)) });
      }
    });

    /**
     * Repair one artifact. `apply=false` only previews; the panel requires a
     * second click before it sends `apply=true`. The live conversation is
     * refused because DSH is still appending to its log.
     */
    register(`${PREFIX}/session-logs/repair`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      if (body?.apply === true) {
        const denied = capabilityDenied(deps.config, 'repair');
        if (denied !== '') {
          sendJson(response, 403, { ok: false, error: denied });
          return;
        }
      }
      let target;
      try {
        target = resolveSessionLogTarget(dshSessionsDir(), body?.session);
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      const current = String(recentSessionId(deps.runtime) ?? '').replace(/^session-/, '');
      const currentMatch = current !== '' && target.id.replace(/^session-/, '') === current;
      // `recentSessionId` only names the newest finished conversation. A
      // conversation streaming in another tab is in `activeTurns`; repairing it
      // would overwrite the events DSH appends after the planning read. The
      // repair path also re-checks the file fingerprint before writing.
      const running = isSessionActive(deps.runtime, target.id);
      if (body?.apply === true && (running || currentMatch)) {
        sendJson(response, 409, {
          ok: false,
          error: running
            ? '这个对话仍在进行中（DSH 正在追加日志），不能就地修复。请等它结束后重试。'
            : '当前对话仍被 DSH 打开，不能就地修复。请切换到其他对话，或修复后重新打开这个对话。',
        });
        return;
      }
      try {
        const report = /** @type {any} */ (await repairSessionLog(target.file, {
          strategy: typeof body?.strategy === 'string' ? body.strategy : 'auto',
          compact: body?.compact === true,
          apply: body?.apply === true,
        }));
        if (report.conflict === true) {
          sendJson(response, 409, {
            ok: false,
            error: report.error,
            report,
            text: formatRepairReport(report),
          });
          return;
        }
        if (report.repaired === true) {
          appendAudit(deps.registryDir, {
            action: body?.compact === true ? 'session-logs.compact' : 'session-logs.repair',
            root: target.file,
            detail: `${target.id} · ${report.strategy} · dropped ${report.dropped}`,
          });
        }
        sendJson(response, 200, { ok: true, report, text: formatRepairReport(report) });
      } catch (error) {
        sendJson(response, 500, { ok: false, error: String(errorMessage(error)) });
      }
    });

    register(`${PREFIX}/conversations/bulk`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      const action = body?.action;
      if (action !== 'open' && action !== 'close') {
        sendJson(response, 400, { ok: false, error: 'action 必须是 open 或 close' });
        return;
      }
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      const scopes = new MemoryScopes(rootPath, {
        maxContentChars: deps.config.maxContentChars,
        maxSnapshotBytes: deps.config.maxSnapshotBytes,
        defaultTopK: deps.config.defaultTopK,
        recencyWeight: deps.config.recencyWeight,
        recencyGapFill: deps.config.recencyGapFill,
        ttlDays: deps.config.ttlDays,
      });
      const keys = /** @type {any[]} */ (Array.isArray(body?.keys) ? body.keys : [])
        .map((key) => String(key ?? '')).filter((key) => isSessionKey(key));
      if (keys.length === 0) {
        sendJson(response, 400, { ok: false, error: '没有可操作的对话' });
        return;
      }
      for (const key of keys) {
        if (!requireSessionAccess(scopes, deps, key).ok) {
          sendJson(response, 403, { ok: false, error: '无权修改该对话' });
          return;
        }
        await scopes.setPublic(key, action === 'open');
        // Closing means private: a stale viewer list would keep the conversation
        // readable by the ones it was once shared with.
        if (action !== 'open') await scopes.setViewers(key, []);
      }
      appendAudit(deps.registryDir, {
        action: action === 'open' ? 'conversations.open' : 'conversations.close',
        root: rootPath,
        detail: `${keys.length} conversation(s)`,
      });
      sendJson(response, 200, {
        ok: true,
        action,
        changed: keys.length,
        conversations: conversationRows(
          scopes,
          currentScopeKey(scopes, deps),
          String(recentSessionId(deps.runtime) ?? ''),
        ),
      });
    });

    register(`${PREFIX}/session`, async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return;
      }
      // 与 register() 的统一门重复（已关闭，保留作为语义标记）：
      // if (!isTrustedRequest(request)) {
      //   sendJson(response, 403, { ok: false, error: '请求来源不受信任' });
      //   return;
      // }
      const body = await readJson(request);
      const rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      if (rootPath === null) {
        sendJson(response, 404, { ok: false, error: '记忆目录未登记' });
        return;
      }
      const target = String(body?.session ?? '').trim();
      if (target === '') {
        sendJson(response, 400, { ok: false, error: '缺少对话标识' });
        return;
      }
      let label;
      if (body?.label !== undefined) {
        if (typeof body.label !== 'string') {
          sendJson(response, 400, { ok: false, error: '对话名称必须是字符串' });
          return;
        }
        label = body.label.trim();
        if (label.length > 80) {
          sendJson(response, 400, { ok: false, error: '对话名称最多 80 个字符' });
          return;
        }
      }
      let isPublic;
      if (body?.public !== undefined) {
        if (typeof body.public !== 'boolean') {
          sendJson(response, 400, { ok: false, error: '开放状态必须是布尔值' });
          return;
        }
        isPublic = body.public;
      }
      let viewers;
      if (body?.viewers !== undefined) {
        if (!Array.isArray(body.viewers)) {
          sendJson(response, 400, { ok: false, error: '开放对象必须是对话 id 数组' });
          return;
        }
        const viewerList = /** @type {any[]} */ (body.viewers);
        if (viewerList.length > 50
          || !viewerList.every((id) => typeof id === 'string' && id.length <= 100)) {
          sendJson(response, 400, { ok: false, error: '开放对象最多 50 个，每个不超过 100 个字符' });
          return;
        }
        viewers = viewerList;
      }
      if (label === undefined && isPublic === undefined && viewers === undefined) {
        sendJson(response, 400, { ok: false, error: '没有要修改的设置' });
        return;
      }

      const scopes = new MemoryScopes(rootPath, {
        maxContentChars: deps.config.maxContentChars,
        maxSnapshotBytes: deps.config.maxSnapshotBytes,
        defaultTopK: deps.config.defaultTopK,
        recencyWeight: deps.config.recencyWeight,
        recencyGapFill: deps.config.recencyGapFill,
        ttlDays: deps.config.ttlDays,
      });
      const resolved = scopes.resolve(target);
      if (!resolved) {
        sendJson(response, 404, { ok: false, error: '对话未登记' });
        return;
      }
      const access = requireSessionAccess(scopes, deps, resolved.key);
      if (!access.ok) {
        sendJson(response, 403, { ok: false, error: access.reason === 'hidden' ? '无权修改该对话' : '对话未登记' });
        return;
      }

      const patch = {};
      if (label !== undefined) patch.label = label;
      if (isPublic !== undefined) patch.public = isPublic;
      await scopes.touchAsync(resolved.key, patch);
      if (isPublic === true) {
        // `public` opens the conversation to everyone, so a named list would be
        // dead weight; turning it on clears the list instead of hiding it.
        await scopes.setViewers(resolved.key, []);
      } else if (viewers !== undefined) {
        await scopes.setViewers(resolved.key, viewers);
      }

      // Keep the DSH sidebar title in sync when this conversation is live; a
      // closed/archived conversation keeps the name in session.json only.
      if (label !== undefined && label !== '') {
        try {
          const agents = deps.getService?.('agents');
          const session = agents?.get?.(resolved.sessionId)?.session;
          const titles = deps.getService?.('sessionTitle');
          if (session && titles && typeof titles.rename === 'function') {
            titles.rename(session, label);
          }
        } catch {
          // The memory-side name is already persisted; sidebar sync is optional.
        }
      }

      const row = scopes.listSessions().find((candidate) => candidate.key === resolved.key);
      sendJson(response, 200, {
        ok: true,
        saved: {
          key: resolved.key,
          label: label ?? row?.label ?? '',
          public: isPublic ?? row?.public === true,
          viewers: row?.viewers ?? [],
        },
        session: row ? sessionRow(row, scopes.counts(row.key), false) : null,
      });
    });

    register(`${PREFIX}/reveal`, async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return;
      }
      // 与 register() 的统一门重复（已关闭，保留作为语义标记）：
      // if (!isTrustedRequest(request)) {
      //   sendJson(response, 403, { ok: false, error: '请求来源不受信任' });
      //   return;
      // }
      const body = await readJson(request);
      const target = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      if (target === null) {
        sendJson(response, 404, { ok: false, error: '记忆目录未登记' });
        return;
      }
      // Optional single-record reveal: the JSON file is the review point, so
      // send the user to the exact file instead of only the memory root.
      const kind = String(body?.kind ?? '');
      const id = String(body?.id ?? '');
      if (kind !== '' && id !== '') {
        const resolved = storeForScope(target, body?.scope, body?.session);
        if (!resolved) {
          sendJson(response, 404, { ok: false, error: '对话或范围未登记' });
          return;
        }
        const file = recordFile(resolved.store, kind, id);
        if (!file) {
          sendJson(response, 404, { ok: false, error: '记录文件不存在' });
          return;
        }
        const opened = await openInFileManager(file);
        if (!opened.ok) {
          sendJson(response, 500, { ok: false, error: opened.error });
          return;
        }
        sendJson(response, 200, { ok: true, file });
        return;
      }
      // The fixed root may not have been used yet; create it so "open folder" works.
      fs.mkdirSync(target, { recursive: true, mode: 0o700 });
      const opened = await openInFileManager(target);
      if (!opened.ok) {
        sendJson(response, 500, { ok: false, error: opened.error });
        return;
      }
      sendJson(response, 200, { ok: true, root: target });
    });

    register(`${PREFIX}/record/download`, async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      const url = new URL(request.url ?? '/', 'http://localhost');
      const target = resolveRegisteredRoot(url.searchParams.get('root'), deps.registryDir, fixedRoots());
      if (target === null) {
        sendJson(response, 404, { ok: false, error: '记忆目录未登记' });
        return;
      }
      const resolved = storeForScope(
        target,
        url.searchParams.get('scope'),
        url.searchParams.get('session'),
      );
      if (!resolved) {
        sendJson(response, 404, { ok: false, error: '对话或范围未登记' });
        return;
      }
      const kind = String(url.searchParams.get('kind') ?? '');
      const id = String(url.searchParams.get('id') ?? '');
      const format = String(url.searchParams.get('format') ?? '').toLowerCase();
      if (kind === 'context' && format === 'markdown') {
        const record = resolved.store.loadContext(id);
        if (!record) {
          sendJson(response, 404, { ok: false, error: '上下文存档不存在' });
          return;
        }
        const markdown = formatContextMarkdown(record);
        response.writeHead(200, {
          'content-type': 'text/markdown; charset=utf-8',
          'content-disposition': `attachment; filename="${record.context_id}.md"`,
          'cache-control': 'no-store',
        });
        response.end(markdown);
        return;
      }
      const file = recordFile(resolved.store, kind, id);
      if (!file) {
        sendJson(response, 404, { ok: false, error: '记录文件不存在' });
        return;
      }
      try {
        const data = fs.readFileSync(file);
        response.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': `attachment; filename="${path.basename(file)}"`,
          'cache-control': 'no-store',
        });
        response.end(data);
      } catch (error) {
        sendJson(response, 500, { ok: false, error: String(errorMessage(error)) });
      }
    });

    register(`${PREFIX}/snapshot/compare`, async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return;
      }
      const body = await readJson(request);
      const target = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      if (target === null) {
        sendJson(response, 404, { ok: false, error: '记忆目录未登记' });
        return;
      }
      const resolved = storeForScope(target, body?.scope, body?.session);
      if (!resolved) {
        sendJson(response, 404, { ok: false, error: '对话或范围未登记' });
        return;
      }
      const left = resolved.store.loadSnapshot(String(body?.left ?? ''));
      const right = resolved.store.loadSnapshot(String(body?.right ?? ''));
      if (!left || !right) {
        sendJson(response, 404, { ok: false, error: '快照不存在' });
        return;
      }
      sendJson(response, 200, { ok: true, left, right });
    });

    /** Connectivity check for the external model (any OpenAI-compatible API). */
    register(`${PREFIX}/external`, async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      const effective = effectivePluginConfig(deps.config);
      const endpoint = externalConfigFrom(effective);
      const deep = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams.get('deep') === '1';
      const result = await probeExternal(endpoint, undefined, { deep });
      sendJson(response, 200, {
        ok: true,
        probe: result,
        endpoint: {
          baseUrl: endpoint.baseUrl,
          model: endpoint.model,
          embedBaseUrl: endpoint.embedBaseUrl,
          embedModel: endpoint.embedModel,
          rerankBaseUrl: endpoint.rerankBaseUrl,
          rerankModel: endpoint.rerankModel,
          timeoutMs: endpoint.timeoutMs,
          hasApiKey: endpoint.apiKey !== '',
        },
      });
    });
    /** Build/refresh the RAG index over one scope's knowledge layer. */
    register(`${PREFIX}/rag/index`, async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return;
      }
      // 与 register() 的统一门重复（已关闭，保留作为语义标记）：
      // if (!isTrustedRequest(request)) {
      //   sendJson(response, 403, { ok: false, error: '请求来源不受信任' });
      //   return;
      // }
      const body = await readJson(request);
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      const scope = body?.scope === 'shared' ? 'shared' : 'session';
      const scopes = new MemoryScopes(rootPath, {
        maxContentChars: deps.config.maxContentChars,
        maxSnapshotBytes: deps.config.maxSnapshotBytes,
        defaultTopK: deps.config.defaultTopK,
        recencyWeight: deps.config.recencyWeight,
        recencyGapFill: deps.config.recencyGapFill,
        ttlDays: deps.config.ttlDays,
      });
      const session = String(body?.session ?? recentSessionId(deps.runtime) ?? '').trim();
      let store;
      if (scope === 'shared') {
        store = scopes.sharedStore();
      } else {
        if (session === '') {
          sendJson(response, 400, { ok: false, error: '当前没有可用的对话；请先发一条消息，或改用 shared 范围' });
          return;
        }
        // The panel may send either a raw session id or an internal key.
        const key = isSessionKey(session) ? session : (scopes.resolve(session)?.key || sessionKey(session) || '');
        store = scopes.sessionStore(key);
      }
      const effective = effectivePluginConfig(deps.config);
      const mode = effective.ragMode;
      if (mode === 'local') {
        sendJson(response, 400, { ok: false, error: '当前是「本地算法」模式，不需要也没有 RAG 索引；直接把模式切到 Embedding 或 Embedding + Rerank。' });
        return;
      }
      const models = ragModeStatus(effective, mode);
      if (!models.ready) {
        sendJson(response, 400, {
          ok: false,
          error: `${mode === 'embedding' ? 'Embedding 语义' : 'Embedding + Rerank'} 模式缺少：${models.missing.join('、')}`,
        });
        return;
      }
      const endpoint = externalConfigFrom(effective);
      const full = body?.full === true || body?.force === true;
      const built = await buildRagIndex(store, endpoint, { force: full });
      if (!built.ok) {
        sendJson(response, 200, { ok: false, error: built.error, indexed: built.indexed, pending: built.pending });
        return;
      }
      appendAudit(deps.registryDir, {
        action: 'rag.index',
        root: rootPath,
        detail: `scope=${scope}${full ? ' full=1' : ''} indexed=${built.indexed ?? 0}`,
      });
      sendJson(response, 200, { ok: true, full, ...built, ...ragStats(store.root) });
    });

    /**
     * Whole knowledge-base export as a download.
     *
     * GET is intentional: the panel links to it and the browser saves the file
     * directly, which is the point when the disk is full — the export can land
     * on another disk without the Host writing it to the full one first.
     */
    register(`${PREFIX}/knowledge/export`, async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      const denied = capabilityDenied(deps.config, 'export');
      if (denied !== '') {
        sendJson(response, 403, { ok: false, error: denied });
        return;
      }
      // 与 register() 的统一门重复（已关闭，保留作为语义标记）：
      // if (!isTrustedRequest(request)) {
      //   sendJson(response, 403, { ok: false, error: '请求来源不受信任' });
      //   return;
      // }
      const url = new URL(request.url ?? '/', 'http://localhost');
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(url.searchParams.get('root'), deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      const scope = url.searchParams.get('scope') === 'shared' ? 'shared' : 'session';
      const scopes = new MemoryScopes(rootPath, {
        maxContentChars: deps.config.maxContentChars,
        maxSnapshotBytes: deps.config.maxSnapshotBytes,
        defaultTopK: deps.config.defaultTopK,
        recencyWeight: deps.config.recencyWeight,
        recencyGapFill: deps.config.recencyGapFill,
        ttlDays: deps.config.ttlDays,
      });
      let session = String(url.searchParams.get('session') ?? '').trim();
      let store;
      if (scope === 'shared') {
        store = scopes.sharedStore();
      } else {
        const target = resolveExportSession(scopes, deps, session);
        if (target.ok !== true) {
          sendJson(response, target.status, { ok: false, error: target.error });
          return;
        }
        store = target.store;
        session = target.sessionId;
      }
      const payload = /** @type {any} */ (exportArtifact(store, {
        type: url.searchParams.get('type') ?? 'knowledge',
        scope,
        label: scope === 'shared' ? '共享' : session,
        sessionId: session,
        format: url.searchParams.get('format') ?? 'json',
      }));
      if (payload.ok !== true) {
        sendJson(response, 400, { ok: false, error: payload.error });
        return;
      }
      const asciiName = payload.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
      const encodedName = encodeURIComponent(payload.filename);
      response.writeHead(200, {
        'content-type': payload.mime,
        // ASCII fallback for old clients + RFC 5987 for the real (possibly
        // Chinese) name; raw non-ASCII bytes in a header would throw here.
        'content-disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
        'cache-control': 'no-store',
      });
      response.end(payload.buffer ?? payload.content);
    });

    /**
     * One-click JSON snapshot of all six memory layers for the selected scope.
     * Unlike `knowledge/export` this keeps raw JSON/JSONL records and is meant
     * to be readable without this plugin or its schema.
     */
    register(`${PREFIX}/memory/export`, async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      const denied = capabilityDenied(deps.config, 'export');
      if (denied !== '') {
        sendJson(response, 403, { ok: false, error: denied });
        return;
      }
      const url = new URL(request.url ?? '/', 'http://localhost');
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(url.searchParams.get('root'), deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      const scope = url.searchParams.get('scope') === 'shared' ? 'shared' : 'session';
      const scopes = new MemoryScopes(rootPath, {
        maxContentChars: deps.config.maxContentChars,
        maxSnapshotBytes: deps.config.maxSnapshotBytes,
        defaultTopK: deps.config.defaultTopK,
        recencyWeight: deps.config.recencyWeight,
        recencyGapFill: deps.config.recencyGapFill,
        ttlDays: deps.config.ttlDays,
      });
      let session = String(url.searchParams.get('session') ?? '').trim();
      let store;
      if (scope === 'shared') {
        store = scopes.sharedStore();
      } else {
        const target = resolveExportSession(scopes, deps, session);
        if (target.ok !== true) {
          sendJson(response, target.status, { ok: false, error: target.error });
          return;
        }
        store = target.store;
        session = target.sessionId;
      }
      const payload = snapshotExportPayload(store, {
        scope,
        label: scope === 'shared' ? '共享' : session,
        sessionId: session,
        maxBytes: deps.config.maxMemoryExportBytes,
      });
      if (payload.ok !== true) {
        sendJson(response, payload.status ?? 500, { ok: false, error: payload.error });
        return;
      }
      const ready = /** @type {any} */ (payload);
      const asciiName = ready.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
      const encodedName = encodeURIComponent(ready.filename);
      response.writeHead(200, {
        'content-type': ready.mime,
        'content-disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
        'cache-control': 'no-store',
      });
      response.end(ready.content);
    });

    /** Confirm an existing model-authored knowledge document. */
    register(`${PREFIX}/knowledge/verify`, async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return;
      }
      // 与 register() 的统一门重复（已关闭，保留作为语义标记）：
      // if (!isTrustedRequest(request)) {
      //   sendJson(response, 403, { ok: false, error: '请求来源不受信任' });
      //   return;
      // }
      const body = await readJson(request);
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      const scope = body?.scope === 'shared' ? 'shared' : 'session';
      const resolved = storeForScope(rootPath, scope, body?.session);
      if (resolved === null) {
        sendJson(response, 400, { ok: false, error: '当前没有可用的对话' });
        return;
      }
      const result = resolved.store.verifyKnowledge(body?.doc_id);
      if (result.verified !== true) {
        sendJson(response, 404, { ok: false, error: result.reason ?? '知识不存在' });
        return;
      }
      appendAudit(deps.registryDir, { action: 'knowledge.verify', root: rootPath, detail: result.doc_id ?? body?.doc_id });
      scheduleLocalRagRefresh(deps.config, resolved.store);
      sendJson(response, 200, { ok: true, ...result });
    });

    register(`${PREFIX}/knowledge/verify/batch`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      const resolved = storeForScope(rootPath, body?.scope, body?.session);
      if (!resolved) {
        sendJson(response, 400, { ok: false, error: '当前没有可用的对话' });
        return;
      }
      const ids = /** @type {any[]} */ (Array.isArray(body?.doc_ids) ? body.doc_ids : [])
        .map((id) => String(id ?? '')).filter((id) => id !== '').slice(0, 500);
      if (ids.length === 0) {
        sendJson(response, 400, { ok: false, error: '没有选择知识' });
        return;
      }
      const results = ids.map((id) => resolved.store.verifyKnowledge(id));
      const verified = results.filter((row) => row.verified === true).length;
      appendAudit(deps.registryDir, {
        action: 'knowledge.verify.batch',
        root: rootPath,
        detail: `${verified}/${ids.length}`,
      });
      if (verified > 0) scheduleLocalRagRefresh(deps.config, resolved.store);
      sendJson(response, 200, { ok: true, verified, total: ids.length, results });
    });

    register(`${PREFIX}/knowledge/unverify`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      const resolved = storeForScope(rootPath, body?.scope, body?.session);
      if (!resolved) {
        sendJson(response, 400, { ok: false, error: '当前没有可用的对话' });
        return;
      }
      const result = resolved.store.unverifyKnowledge(body?.doc_id);
      if (result.undone !== true) {
        sendJson(response, 400, { ok: false, error: result.reason ?? '不能撤销' });
        return;
      }
      appendAudit(deps.registryDir, { action: 'knowledge.unverify', root: rootPath, detail: result.doc_id });
      scheduleLocalRagRefresh(deps.config, resolved.store);
      sendJson(response, 200, { ok: true, ...result });
    });

    /** Read one root's device-local sync settings and likely Git state. */
    register(`${PREFIX}/network/status`, async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      const url = new URL(request.url ?? '/', 'http://localhost');
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(url.searchParams.get('root'), deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      sendJson(response, 200, { ok: true, status: await syncStatus(rootPath) });
    });

    /** Save the device-local Git sync settings (enabled/path scope/remote). */
    register(`${PREFIX}/network`, async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return;
      }
      // 与 register() 的统一门重复（已关闭，保留作为语义标记）：
      // if (!isTrustedRequest(request)) {
      //   sendJson(response, 403, { ok: false, error: '请求来源不受信任' });
      //   return;
      // }
      const body = await readJson(request);
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      const config = writeSyncConfig(rootPath, {
        enabled: body?.enabled,
        role: body?.role,
        remote: body?.remote,
        group: body?.group,
        paths: body?.paths,
      });
      sendJson(response, 200, { ok: true, network: config, status: await syncStatus(rootPath) });
    });

    /** One explicit Git action: init/commit/push/pull/scan/status. */
    register(`${PREFIX}/network/action`, async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return;
      }
      // 与 register() 的统一门重复（已关闭，保留作为语义标记）：
      // if (!isTrustedRequest(request)) {
      //   sendJson(response, 403, { ok: false, error: '请求来源不受信任' });
      //   return;
      // }
      const body = await readJson(request);
      let rootPath;
      try {
        rootPath = resolveRegisteredRoot(body?.root, deps.registryDir, fixedRoots());
      } catch (error) {
        sendJson(response, 400, { ok: false, error: String(errorMessage(error)) });
        return;
      }
      if (typeof rootPath !== 'string' || rootPath === '') {
        sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
        return;
      }
      const action = String(body?.action ?? '');
      let result;
      if (action === 'init') result = await initSync(rootPath);
      else if (action === 'commit') result = await commitSync(rootPath, body?.message);
      else if (action === 'push') result = await pushSync(rootPath, body?.message);
      else if (action === 'pull') result = await pullSync(rootPath);
      else if (action === 'scan') {
        const syncConfig = readSyncConfig(rootPath);
        result = syncConfig.enabled
          ? await probeHost(syncConfig.remote)
          : { ok: false, error: '网络同步未启用：先保存并打开网络同步。' };
      } else if (action === 'status') result = { ok: true };
      else {
        sendJson(response, 400, { ok: false, error: '未知网络操作' });
        return;
      }
      sendJson(response, 200, {
        ok: result.ok === true,
        action,
        result,
        status: await syncStatus(rootPath),
      });
      appendAudit(deps.registryDir, {
        action: `network.${action}`,
        root: rootPath,
        detail: result.ok === true ? 'ok' : String(result.error ?? 'failed').slice(0, 300),
      });
    });

    /**
     * Local inference engine: start/stop one llama.cpp server declared by a
     * models/<category>/<folder>/model.json. No weights are downloaded; the
     * request fails until the user puts a GGUF file in that folder.
     */
    register(`${PREFIX}/local-engine`, async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      await waitForLocalAdoption();
      sendJson(response, 200, { ok: true, engines: localEngineStatus() });
    });

    register(`${PREFIX}/local-engine/start`, async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return;
      }
      // 与 register() 的统一门重复（已关闭，保留作为语义标记）：
      // if (!isTrustedRequest(request)) {
      //   sendJson(response, 403, { ok: false, error: '请求来源不受信任' });
      //   return;
      // }
      const body = await readJson(request);
      const model = typeof body?.model === 'string' ? body.model.trim() : '';
      if (model === '') {
        sendJson(response, 400, { ok: false, error: '缺少模型 id（分类/文件夹）' });
        return;
      }
      try {
        const result = await startLocalEngine({
          modelId: model,
          modelsRoot: typeof body?.root === 'string' ? body.root.trim() : deps.config.localModelsRoot,
          defaultBinary: deps.config.localLlamaServer,
        });
        if (!result.ok) {
          sendJson(response, 200, {
            ok: false,
            stale: result.stale === true,
            error: result.error,
            engine: result.engine ?? null,
            engines: localEngineStatus(),
          });
          return;
        }
        sendJson(response, 200, {
          ok: true,
          endpoint: result.endpoint,
          engine: result.engine,
          engines: localEngineStatus(),
        });
      } catch (error) {
        sendJson(response, 500, { ok: false, error: String(errorMessage(error)), engines: localEngineStatus() });
      }
    });

    register(`${PREFIX}/local-engine/stop`, async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return;
      }
      // 与 register() 的统一门重复（已关闭，保留作为语义标记）：
      // if (!isTrustedRequest(request)) {
      //   sendJson(response, 403, { ok: false, error: '请求来源不受信任' });
      //   return;
      // }
      const body = await readJson(request);
      const model = typeof body?.model === 'string' ? body.model.trim() : '';
      try {
        // The user clicked stop: cancel an in-flight load immediately instead
        // of making them wait for a multi-second model load to finish.
        const result = await stopLocalEngine(model, { cancelStart: true });
        sendJson(response, 200, { ...result, engines: localEngineStatus() });
      } catch (error) {
        sendJson(response, 500, { ok: false, error: String(errorMessage(error)), engines: localEngineStatus() });
      }
    });

    register(`${PREFIX}/local-engine/config`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      const model = typeof body?.model === 'string' ? body.model.trim() : '';
      if (model === '') {
        sendJson(response, 400, { ok: false, error: '缺少模型 id（分类/文件夹）' });
        return;
      }
      const result = updateModelConfig({
        modelId: model,
        modelsRoot: typeof body?.root === 'string' ? body.root.trim() : deps.config.localModelsRoot,
        kind: body?.kind,
        modelPath: body?.modelPath,
        ctxSize: body?.ctxSize,
        port: body?.port,
        pooling: body?.pooling,
        startupTimeoutMs: body?.startupTimeoutMs,
        binary: body?.binary,
        extraArgs: body?.extraArgs,
      });
      if (result.ok !== true) {
        sendJson(response, 400, { ok: false, error: result.error });
        return;
      }
      resetLocalModelsCache();
      appendAudit(deps.registryDir, {
        action: 'local-engine.config',
        root: result.model,
        detail: `ctxSize=${result.ctxSize} port=${result.port} modelPath=${result.modelPath}`,
      });
      sendJson(response, 200, { ok: true, ...result, localModels: listLocalModelsCached('', 5000, deps.config.localModelsRoot) });
    });

    register(`${PREFIX}/config`, async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return;
      }
      // 与 register() 的统一门重复（已关闭，保留作为语义标记）：
      // if (!isTrustedRequest(request)) {
      //   sendJson(response, 403, { ok: false, error: '请求来源不受信任' });
      //   return;
      // }
      const body = await readJson(request) ?? {};
      const current = deps.config ?? {};
      /**
       * @param {any} raw
       * @param {any} existing
       */
      const mergeSecret = (raw, existing) => {
        if (raw === undefined) return existing ?? '';
        if (typeof raw !== 'string') return null;
        if (raw === '') return existing ?? '';
        const text = raw.trim();
        if (text === '-') return '';
        return text.slice(0, 500);
      };
      // One validator for the panel and the loader: DEFAULTS/Config owns the
      // types and bounds. This route only merges the form and keeps the
      // write-only secrets (empty keeps the stored value, "-" clears it).
      /** @type {Record<string, any>} */
      const patch = {};
      for (const key of Object.keys(DEFAULTS)) {
        if (key === 'root' || key === 'directoryName') continue;
        if (body?.[key] !== undefined) patch[key] = body[key];
      }
      if (typeof body?.root === 'string') patch.root = body.root.trim();
      if (typeof body?.directoryName === 'string') patch.directoryName = body.directoryName.trim();
      patch.mcpToken = mergeSecret(body?.mcpToken, current.mcpToken);
      patch.externalApiKey = mergeSecret(body?.externalApiKey, current.externalApiKey);
      patch.externalEmbedApiKey = mergeSecret(body?.externalEmbedApiKey, current.externalEmbedApiKey);
      patch.externalRerankApiKey = mergeSecret(body?.externalRerankApiKey, current.externalRerankApiKey);
      if ([patch.mcpToken, patch.externalApiKey, patch.externalEmbedApiKey, patch.externalRerankApiKey]
        .some((value) => value === null)) {
        sendJson(response, 400, { ok: false, error: '密钥字段必须是字符串（空字符串保留原值，- 表示清除）' });
        return;
      }
      // Legacy clients still send only the boolean mount flag or ragMode.
      // Translate them to the canonical retrievalMode before validation; an
      // explicit retrievalMode wins.
      if (body?.retrievalMode === undefined) {
        if (body?.ragMode !== undefined) {
          patch.retrievalMode = body.ragMode;
        } else if (body?.ragMount !== undefined) {
          patch.retrievalMode = body.ragMount === true ? 'hybrid' : 'local';
        }
      }
      const validated = validateConfig({ ...current, ...patch });
      if (validated.ok !== true) {
        sendJson(response, 400, {
          ok: false,
          error: validated.issues?.[0]?.message ?? '配置不合法',
          issues: validated.issues,
        });
        return;
      }
      const resolved = validated.value;
      const { root, directoryName } = resolved;
      if (root !== '' && !path.isAbsolute(root)) {
        sendJson(response, 400, { ok: false, error: '记忆地址必须是绝对路径，或留空跟随项目' });
        return;
      }
      if (/^[\\/]{2}/.test(root)) {
        sendJson(response, 400, { ok: false, error: '记忆地址不能是 UNC/网络路径；请使用本机绝对路径' });
        return;
      }
      if (root.length > 1000 || root.includes('\0')) {
        sendJson(response, 400, { ok: false, error: '记忆地址不合法' });
        return;
      }
      if (directoryName === '' || directoryName.length > 100
        || directoryName === '.' || directoryName === '..' || /[/\\]/.test(directoryName)) {
        sendJson(response, 400, { ok: false, error: '目录名必须是单段名称（不含路径分隔符）' });
        return;
      }
      for (const [key, value] of [
        ['localModelsRoot', resolved.localModelsRoot],
        ['localLlamaServer', resolved.localLlamaServer],
      ]) {
        if (value.length > 2000 || value.includes('\0')) {
          sendJson(response, 400, { ok: false, error: `${key} 路径不合法` });
          return;
        }
        // A model root is always an absolute directory. The executable may be
        // a PATH command name (llama-server), otherwise it must be absolute.
        if (value !== '' && key === 'localModelsRoot' && !path.isAbsolute(value)) {
          sendJson(response, 400, { ok: false, error: '模型目录必须是绝对路径' });
          return;
        }
        if (value !== '' && key === 'localLlamaServer' && !path.isAbsolute(value)
          && /[/\\]/.test(value)) {
          sendJson(response, 400, { ok: false, error: 'llama-server 路径必须是绝对路径，或 PATH 上的命令名' });
          return;
        }
      }
      const effectiveRag = effectivePluginConfig(resolved);
      if (effectiveRag.ragMode !== 'local') {
        const models = ragModeStatus(effectiveRag, effectiveRag.ragMode);
        if (!models.ready) {
          sendJson(response, 400, {
            ok: false,
            error: `${effectiveRag.ragMode === 'embedding' ? 'Embedding 语义' : 'Embedding + Rerank'} 模式缺少：${models.missing.join('、')}`,
          });
          return;
        }
      }
      for (const [name, value] of [
        ['externalEmbedBaseUrl', resolved.externalEmbedBaseUrl],
        ['externalRerankBaseUrl', resolved.externalRerankBaseUrl],
      ]) {
        if (value === '') continue;
        let parsed;
        try {
          parsed = new URL(value);
        } catch {
          parsed = null;
        }
        if (parsed === null || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
          sendJson(response, 400, { ok: false, error: `${name} 必须是 http(s) URL，或留空沿用主地址` });
          return;
        }
      }
      if (!deps.editor || typeof deps.editor.edit !== 'function' || !deps.entry) {
        sendJson(response, 503, { ok: false, error: '当前运行环境不允许从面板保存配置' });
        return;
      }

      try {
        const mergeExisting = /** @type {(existing: any) => any} */ ((existing) => ({
          ...(existing ?? {}),
          ...resolved,
        }));
        await deps.editor.edit(deps.entry, mergeExisting);
      } catch (error) {
        sendJson(response, 500, { ok: false, error: `保存配置失败：${errorMessage(error)}` });
        return;
      }
      appendAudit(deps.registryDir, { action: 'config.save', root, detail: directoryName });
      // A path change must show up on the next model scan, not after the 5s
      // cache TTL. Other config saves are harmless to reset here too.
      resetLocalModelsCache();
      // Never echo the write-only secrets. `validateConfig` returns the full
      // effective config; returning it here sent API keys and a custom MCP
      // bearer token back to the browser after any config save.
      const saved = { ...resolved };
      delete saved.externalApiKey;
      delete saved.externalEmbedApiKey;
      delete saved.externalRerankApiKey;
      delete saved.mcpToken;
      sendJson(response, 200, { ok: true, saved });
    });
  });
}
