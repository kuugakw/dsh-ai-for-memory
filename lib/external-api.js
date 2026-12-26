// @ts-check
/**
 * External read/write HTTP API for a NAS or another always-on appliance.
 *
 * This is deliberately a separate listener, not another route on DSH's loopback
 * webServer: a NAS must be able to reach it over the LAN. It is therefore safe
 * by construction only when all of these hold:
 *   - the feature switch and `capabilityExternalApi` are both on;
 *   - a non-loopback bind also has `externalApiAllowRemote: true`;
 *   - every data route needs a bearer token;
 *   - writes need `externalApiAllowWrites` in addition;
 *   - the bind address must be an IP literal, and public addresses are refused
 *     (put a TLS reverse proxy in front if the endpoint must leave the LAN).
 *
 * The routes intentionally mirror the small MCP surface instead of exposing
 * export/forget/repair. That keeps a NAS integration useful without turning a
 * network credential into a way to delete the corpus.
 */

import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import fs from 'node:fs';
import path from 'node:path';

import { appendAudit } from './audit.js';
import { isTextArtifactMime, redactArtifactBytes } from './artifact-egress.js';
import { realPathInside, resolveRelativeWithin } from './safe-path.js';
import { samePath } from './registry.js';
import { errorCode, errorMessage } from './errors.js';
import { hash40 } from './ids.js';
import { withFileLock } from './file-locks.js';

const nodePath = path;
export const EXTERNAL_API_VERSION = 1;
export const EXTERNAL_API_PREFIX = '/v1';
export const EXTERNAL_API_MAX_BODY = 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1']);
const WILDCARD_HOSTS = new Set(['0.0.0.0', '::']);
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const IDEMPOTENCY_MAX_ENTRIES = 200;
const IDEMPOTENCY_MAX_BYTES = 1024 * 1024;
export const EXTERNAL_API_IDEMPOTENCY_LIMITS = Object.freeze({
  ttlMs: IDEMPOTENCY_TTL_MS,
  maxEntries: IDEMPOTENCY_MAX_ENTRIES,
  maxBytes: IDEMPOTENCY_MAX_BYTES,
});

/** Extract the stable fields the panel/tool formatted for a remember result. */
/** @param {any} result */
function rememberStructuredFields(result) {
  const text = String(result ?? '');
  const persisted = /知识已(?:写入|合并|更新)/.test(text) && !/^未写入：/m.test(text);
  const needsConfirm = !persisted && /未写入：/.test(text);
  let docId = null;
  let revision = null;
  if (persisted) {
    const idMatch = /）：([^\s\r\n]+)/.exec(text);
    if (idMatch) docId = idMatch[1];
    const revisionMatch = /修订：(\d+)/.exec(text);
    if (revisionMatch) revision = Number(revisionMatch[1]);
  }
  return {
    doc_id: docId,
    revision,
    merged: /知识已(?:合并|更新)/.test(text),
    needs_confirm: needsConfirm,
    persisted,
  };
}

/** @param {string} file */
function loadIdempotencyRecord(file) {
  let parsed = null;
  let raw = null;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    // Only an actually absent file starts empty. A permission error, a
    // directory at the record path, or corrupt JSON must fail closed: treating
    // it as empty would make a retry re-execute a write tool after the first
    // call already succeeded.
    if (errorCode(error) !== 'ENOENT') throw error;
  }
  if (raw !== null) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`request_id 记录无法解析：${file}`);
    }
  }
  if (parsed !== null && (typeof parsed !== 'object' || Array.isArray(parsed))) {
    throw new Error(`request_id 记录格式无效：${file}`);
  }
  const entries = parsed && typeof parsed.entries === 'object' && parsed.entries !== null
    ? parsed.entries
    : {};
  const now = Date.now();
  for (const [key, entry] of Object.entries(entries)) {
    if (!entry || !Number.isFinite(Number(entry.at))
      || now - Number(entry.at) > IDEMPOTENCY_TTL_MS) delete entries[key];
  }
  return { version: 1, entries };
}

/**
 * Keep the local replay log bounded. TTL alone lets a client with unique
 * request ids grow one JSON file without bound; trim the oldest entries when
 * either the count or the serialized byte budget is exceeded, keeping at
 * least the newest entry so a large single response still has a record.
 * @param {{version: number, entries: Record<string, any>}} record
 * @returns {{version: number, entries: Record<string, any>}}
 */
function trimIdempotencyRecord(record) {
  const entries = record.entries;
  const keys = Object.keys(entries).sort((left, right) => (
    Number(entries[left]?.at ?? 0) - Number(entries[right]?.at ?? 0)
  ));
  while (keys.length > IDEMPOTENCY_MAX_ENTRIES) {
    const key = keys.shift();
    if (key !== undefined) delete entries[key];
  }
  while (keys.length > 1
    && Buffer.byteLength(`${JSON.stringify(record)}\n`, 'utf8') > IDEMPOTENCY_MAX_BYTES) {
    const key = keys.shift();
    if (key !== undefined) delete entries[key];
  }
  return record;
}

/** @param {string} file @param {any} record */
function saveIdempotencyRecord(file, record) {
  trimIdempotencyRecord(record);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, file);
}

/**
 * @param {string} host
 * @returns {'loopback'|'wildcard'|'private'|'public'|'invalid'}
 */
export function bindHostKind(host) {
  const value = String(host ?? '').trim();
  if (value === '') return 'loopback';
  if (LOOPBACK_HOSTS.has(value)) return 'loopback';
  if (WILDCARD_HOSTS.has(value)) return 'wildcard';
  if (isIP(value) === 4) {
    const parts = value.split('.').map(Number);
    if (parts[0] === 10) return 'private';
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return 'private';
    if (parts[0] === 192 && parts[1] === 168) return 'private';
    if (parts[0] === 169 && parts[1] === 254) return 'private';
    if (parts[0] === 127) return 'loopback';
    return 'public';
  }
  if (isIP(value) === 6) {
    const lower = value.toLowerCase();
    if (lower === '::1') return 'loopback';
    if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe8')
      || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return 'private';
    return 'public';
  }
  return 'invalid';
}

/**
 * Validate a bind address before the listener is created. `allowRemote` is the
 * explicit opt-in for a non-loopback interface; public addresses always fail.
 *
 * @param {string} host
 * @param {boolean} allowRemote
 * @returns {string} empty when valid, otherwise a user-facing reason
 */
export function validateExternalBindHost(host, allowRemote) {
  const kind = bindHostKind(host);
  if (kind === 'invalid') return 'externalApiHost 必须是 IP 字面量';
  if (kind === 'public') return 'externalApiHost 不能是公网地址；请绑定局域网地址并在前面加 TLS 反向代理';
  if (!allowRemote && kind !== 'loopback') return '绑定非回环地址需要 externalApiAllowRemote=true';
  return '';
}

/** @param {import('node:http').ServerResponse} response @param {number} status @param {any} body */
function sendJson(response, status, body) {
  const payload = `${JSON.stringify(body)}\n`;
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(payload);
}

/** @param {any} error @param {number} [fallback] */
function statusOf(error, fallback = 500) {
  const value = Number(error?.status);
  return Number.isInteger(value) && value >= 400 && value <= 599 ? value : fallback;
}

/** @param {number} status @param {string} message */
function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/** @param {import('node:http').ServerResponse} response @param {number} status @param {string} body @param {Record<string, string>} [headers] */
function sendXml(response, status, body, headers = {}) {
  const payload = Buffer.from(body);
  response.writeHead(status, {
    'content-type': 'application/xml; charset=utf-8',
    'content-length': payload.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  response.end(payload);
}

/** @param {any} value */
function xmlEscape(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/** @param {string} relative */
function davHref(relative) {
  const parts = relative === '' ? [] : relative.split('/');
  return `/webdav/${parts.map((part) => encodeURIComponent(part)).join('/')}`;
}

/**
 * Internal directories are not part of the memory view. `.git` and `.sync`
 * hold repository/local control data (`.git/config` can contain a remote URL
 * with credentials), and `backups/` deliberately contains pre-redaction
 * migration copies. Never expose them, including by direct path lookup.
 */
const WEBDAV_HIDDEN_NAMES = new Set(['.git', '.sync', 'backups']);

/**
 * Win32 aliases a segment's base by stripping alternate-data-stream suffixes
 * and trailing dots/spaces (for example `note.json::$DATA` opens
 * `note.json`). Apply the same logical normalization before visibility and
 * MIME checks so an alias cannot dodge either one.
 * @param {string} segment
 */
function davLogicalSegment(segment) {
  const raw = String(segment ?? '');
  const colon = raw.indexOf(':');
  return (colon >= 0 ? raw.slice(0, colon) : raw).replace(/[. ]+$/u, '').toLowerCase();
}

/** @param {string} name The memory store writes lock directories, temp files and private dirs next to durable data. */
function davVisible(name) {
  const logical = davLogicalSegment(name);
  if (logical === '') return false;
  return !logical.endsWith('.lock') && !logical.includes('.tmp-') && !logical.startsWith('owner.')
    && !WEBDAV_HIDDEN_NAMES.has(logical);
}

/** @param {any} stat */
function davEtag(stat) {
  return `"${Math.floor(stat.mtimeMs)}-${stat.size}"`;
}

/**
 * WebDAV is exposed on the same listener as the REST API, but uses Basic auth
 * because mount clients cannot always send a Bearer header. The password is
 * the same per-install token; the username is intentionally ignored.
 * @param {import('node:http').IncomingMessage} request
 * @param {string} token
 * @param {string} readToken
 * @param {boolean} allowWrites
 * @returns {{role: 'read'|'write', tokenKind: 'primary'|'readOnly'}|null}
 */
function webdavAuth(request, token, readToken, allowWrites) {
  const direct = authForToken(presentedToken(request), token, readToken, allowWrites);
  if (direct !== null) return direct;
  const header = request.headers.authorization;
  if (typeof header !== 'string' || !header.toLowerCase().startsWith('basic ')) return null;
  let decoded;
  try {
    decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
  } catch {
    return null;
  }
  const colon = decoded.indexOf(':');
  return colon >= 0
    ? authForToken(decoded.slice(colon + 1), token, readToken, allowWrites)
    : null;
}

/**
 * Resolve one WebDAV path under the fixed memory root. The store's path helper
 * rejects absolute paths, drive letters, `..` escape and non-prefix results;
 * symlinks and realpath are checked again after the target exists.
 * @param {string} root
 * @param {string} requested
 */
function davResolve(root, requested) {
  const resolved = resolveRelativeWithin(root, requested);
  if (!resolved.ok) throw httpError(400, resolved.error);
  let stat;
  try {
    stat = fs.lstatSync(resolved.full);
  } catch {
    throw httpError(404, 'WebDAV 路径不存在');
  }
  if (stat.isSymbolicLink()) throw httpError(403, 'WebDAV 不跟随符号链接');
  if (!realPathInside(root, resolved.full)) throw httpError(403, 'WebDAV 路径越出记忆根');
  const relative = resolved.rel === '.' ? '' : resolved.rel.split(path.sep).join('/');
  if (relative !== '' && relative.split('/').some((part) => !davVisible(part))) {
    throw httpError(404, 'WebDAV 路径不存在');
  }
  // Also check the canonical spelling: 8.3 names, case folding and other
  // filesystem aliases must not make `.git` or `backups` visible.
  try {
    const canonical = path.relative(fs.realpathSync(root), fs.realpathSync(resolved.full));
    if (canonical !== '' && canonical.split(path.sep).some((part) => !davVisible(part))) {
      throw httpError(404, 'WebDAV 路径不存在');
    }
  } catch (error) {
    if (/** @type {any} */ (error)?.status) throw error;
    throw httpError(403, 'WebDAV 路径越出记忆根');
  }
  return { full: resolved.full, relative, stat };
}

/** @param {any} stat @param {string} relative */
function davPropResponse(stat, relative) {
  const href = davHref(relative);
  const name = relative === '' ? 'memory' : path.posix.basename(relative);
  return `<D:response><D:href>${xmlEscape(href)}</D:href><D:propstat><D:prop>`
    + `<D:displayname>${xmlEscape(name)}</D:displayname>`
    + (stat.isDirectory() ? '<D:resourcetype><D:collection/></D:resourcetype>' : '<D:resourcetype/>')
    + `<D:getlastmodified>${xmlEscape(stat.mtime.toUTCString())}</D:getlastmodified>`
    + (stat.isDirectory() ? '' : `<D:getcontentlength>${Number(stat.size) || 0}</D:getcontentlength>`)
    + `<D:getetag>${xmlEscape(davEtag(stat))}</D:getetag>`
    + '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>';
}

/**
 * Read-only WebDAV directory. Writes deliberately stay on the REST endpoints so
 * a mount client cannot bypass the memory store's indexes and locks by editing
 * raw files.
 * @param {import('node:http').IncomingMessage} request
 * @param {import('node:http').ServerResponse} response
 * @param {URL} url
 * @param {string} method
 * @param {string} root
 * @param {any} config
 */
async function handleWebdav(request, response, url, method, root, config) {
  const allow = 'OPTIONS, GET, HEAD, PROPFIND';
  if (method === 'OPTIONS') {
    response.writeHead(204, {
      DAV: '1',
      Allow: allow,
      'MS-Author-Via': 'DAV',
      'content-length': '0',
    });
    response.end();
    return;
  }
  if (!['GET', 'HEAD', 'PROPFIND'].includes(method)) {
    response.writeHead(405, { Allow: allow });
    response.end();
    return;
  }
  const raw = url.pathname === '/webdav' || url.pathname === '/webdav/'
    ? ''
    : url.pathname.slice('/webdav/'.length);
  let requested;
  try {
    requested = decodeURIComponent(raw);
  } catch {
    throw httpError(400, 'WebDAV 路径编码不合法');
  }
  if (requested.includes('\0')) throw httpError(400, 'WebDAV 路径不合法');
  // Colons are alternate-data-stream separators on Windows; the memory view
  // has no legitimate store file with one, so reject them before resolving.
  if (requested.split(/[\\/]/).some((part) => part.includes(':'))) {
    throw httpError(400, 'WebDAV 路径不合法');
  }
  const resolved = davResolve(root, requested);
  if (method === 'PROPFIND') {
    const depth = String(request.headers.depth ?? '1').trim().toLowerCase();
    if (depth !== '0' && depth !== '1') throw httpError(403, 'WebDAV 只支持 Depth: 0 或 1');
    if (resolved.stat.isDirectory() && depth === '1') {
      const entries = [];
      let names;
      try {
        names = fs.readdirSync(resolved.full);
      } catch {
        throw httpError(500, '读取 WebDAV 目录失败');
      }
      for (const name of names) {
        if (!davVisible(name)) continue;
        const childFull = path.join(resolved.full, name);
        let childStat;
        try {
          childStat = fs.lstatSync(childFull);
        } catch {
          continue;
        }
        if (childStat.isSymbolicLink() || !realPathInside(root, childFull)) continue;
        const relative = resolved.relative === '' ? name : `${resolved.relative}/${name}`;
        entries.push(davPropResponse(childStat, relative));
      }
      const xml = '<?xml version="1.0" encoding="utf-8"?>'
        + '<D:multistatus xmlns:D="DAV:">'
        + davPropResponse(resolved.stat, resolved.relative)
        + entries.join('')
        + '</D:multistatus>';
      sendXml(response, 207, xml);
      return;
    }
    const xml = '<?xml version="1.0" encoding="utf-8"?>'
      + '<D:multistatus xmlns:D="DAV:">'
      + davPropResponse(resolved.stat, resolved.relative)
      + '</D:multistatus>';
    sendXml(response, 207, xml);
    return;
  }
  if (resolved.stat.isDirectory()) throw httpError(405, 'WebDAV 目录请使用 PROPFIND');
  const textMime = davTextMime(resolved.relative);
  const headers = {
    'content-type': textMime === '' ? 'application/octet-stream' : textMime,
    'content-length': String(Number(resolved.stat.size) || 0),
    'last-modified': resolved.stat.mtime.toUTCString(),
    etag: davEtag(resolved.stat),
    'cache-control': 'no-store',
  };
  if (method === 'HEAD' || (textMime !== '' && isTextArtifactMime(textMime))) {
    if (textMime === '' || !isTextArtifactMime(textMime)) {
      response.writeHead(200, headers);
      response.end();
      return;
    }
    let body = redactArtifactBytes(config, fs.readFileSync(resolved.full));
    if (!Buffer.isBuffer(body)) body = Buffer.from(String(body), 'utf8');
    headers['content-length'] = String(body.length);
    if (method === 'HEAD') {
      response.writeHead(200, headers);
      response.end();
      return;
    }
    response.writeHead(200, headers);
    response.end(body);
    return;
  }
  response.writeHead(200, headers);
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(resolved.full);
    stream.on('error', reject);
    stream.on('end', () => resolve(undefined));
    stream.pipe(response);
  });
}

/** @param {string} relative */
function davTextMime(relative) {
  const leaf = String(relative ?? '').split('/').pop() ?? '';
  const ext = path.extname(davLogicalSegment(leaf)).toLowerCase();
  if (ext === '.json' || ext === '.jsonl') return 'application/json';
  if (ext === '.md' || ext === '.markdown') return 'text/markdown';
  if (ext === '.txt' || ext === '.log' || ext === '.csv' || ext === '.yaml' || ext === '.yml' || ext === '.sql') {
    return 'text/plain';
  }
  return '';
}

/** @param {string} value @param {string} expected */
function tokenMatches(value, expected) {
  if (typeof value !== 'string' || value === '' || expected === '') return false;
  const left = createHash('sha256').update(value).digest();
  const right = createHash('sha256').update(expected).digest();
  return timingSafeEqual(left, right);
}

/**
 * Read the Bearer or X-API-Key credential without interpreting it. Both API
 * tokens use the same extraction rules; the role decides whether a write is
 * allowed.
 * @param {import('node:http').IncomingMessage} request
 * @returns {string}
 */
function presentedToken(request) {
  const header = request.headers.authorization;
  const bearer = typeof header === 'string' && header.toLowerCase().startsWith('bearer ')
    ? header.slice(7).trim()
    : '';
  const apiKey = request.headers['x-api-key'];
  return bearer || (typeof apiKey === 'string' ? apiKey.trim() : '');
}

/**
 * Resolve the effective role and token kind of an API request. The primary token is
 * write-capable only when global writes are enabled; the optional second token
 * is always read-only, even when the primary token and write switch are on.
 *
 * @param {import('node:http').IncomingMessage} request
 * @param {string} accessToken
 * @param {string} readToken
 * @param {boolean} allowWrites
 * @returns {{role: 'read'|'write', tokenKind: 'primary'|'readOnly'}|null}
 */
function tokenAuth(request, accessToken, readToken, allowWrites) {
  return authForToken(presentedToken(request), accessToken, readToken, allowWrites);
}

/**
 * Map a matching token to both an operation role and the token whose root
 * allowlist applies. Keeping tokenKind separate matters when writes are off:
 * the primary token is then read-only too, but must still use its own root
 * allowlist rather than the read-only token's allowlist.
 *
 * @param {string} value
 * @param {string} accessToken
 * @param {string} readToken
 * @param {boolean} allowWrites
 * @returns {{role: 'read'|'write', tokenKind: 'primary'|'readOnly'}|null}
 */
function authForToken(value, accessToken, readToken, allowWrites) {
  if (tokenMatches(value, accessToken)) {
    return { role: allowWrites ? 'write' : 'read', tokenKind: 'primary' };
  }
  if (readToken !== '' && tokenMatches(value, readToken)) {
    return { role: 'read', tokenKind: 'readOnly' };
  }
  return null;
}

/**
 * Trim and de-duplicate the optional root allowlists from configuration.
 * Empty arrays mean "all registered roots".
 * @param {any} value
 * @returns {string[]}
 */
function normalizeRootList(value) {
  if (!Array.isArray(value)) return [];
  /** @type {string[]} */
  const out = [];
  for (const raw of value) {
    if (typeof raw !== 'string') continue;
    const text = raw.trim();
    if (text === '' || out.includes(text)) continue;
    out.push(text);
    if (out.length >= 50) break;
  }
  return out;
}

/**
 * Read a JSON object with a hard byte ceiling. The body is not trusted for
 * length until it has actually been counted; `content-length` only short-cuts
 * the obvious oversized request.
 * @param {import('node:http').IncomingMessage} request
 * @returns {Promise<any>}
 */
async function readJsonBody(request) {
  const declared = Number(request.headers['content-length']);
  if (Number.isFinite(declared) && declared > EXTERNAL_API_MAX_BODY) {
    throw httpError(413, `请求体超过 ${EXTERNAL_API_MAX_BODY} 字节`);
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > EXTERNAL_API_MAX_BODY) throw httpError(413, `请求体超过 ${EXTERNAL_API_MAX_BODY} 字节`);
    chunks.push(chunk);
  }
  if (total === 0) return {};
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw httpError(400, '请求体必须是合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw httpError(400, '请求体必须是 JSON 对象');
  }
  return parsed;
}

/** @param {any} value @param {string} name @param {{max?: number, required?: boolean}} [options] */
function stringField(value, name, options = {}) {
  if (value === undefined && options.required !== true) return '';
  if (typeof value !== 'string') throw httpError(400, `${name} 必须是字符串`);
  const text = value.trim();
  if (text === '' && options.required === true) throw httpError(400, `${name} 不能为空`);
  if (options.max && text.length > options.max) throw httpError(400, `${name} 不能超过 ${options.max} 字符`);
  return text;
}

/**
 * Build the listener. The caller owns startup/teardown so tests can bind an
 * ephemeral port and the plugin can close it on unload.
 *
 * @param {{config: any, token?: string, readToken?: string, deps: any, log?: (...parts: any[]) => void}} input
 */
export function createExternalApiServer({ config, token = '', readToken = '', deps = {}, log = console.info }) {
  if (config?.externalApiEnabled !== true) throw new Error('外部 API 未启用');
  if (config?.capabilityExternalApi !== true) throw new Error('外部 API 未授权：capabilityExternalApi=false');
  const accessToken = String(token || config?.externalApiToken || '').trim();
  if (accessToken === '') throw new Error('外部 API 缺少访问令牌');
  const configuredReadToken = String(readToken || config?.externalApiReadToken || '').trim();
  const readOnlyToken = configuredReadToken !== '' && configuredReadToken !== accessToken
    ? configuredReadToken
    : '';
  const host = String(config?.externalApiHost ?? '127.0.0.1').trim() || '127.0.0.1';
  const remoteProblem = validateExternalBindHost(host, config?.externalApiAllowRemote === true);
  if (remoteProblem !== '') throw new Error(remoteProblem);
  const port = Number(config?.externalApiPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('externalApiPort 必须是 0~65535 的整数');
  if (typeof deps.runTool !== 'function') throw new Error('外部 API 缺少工具执行器');
  if (typeof deps.listRoots !== 'function') throw new Error('外部 API 缺少根目录列表');
  const allowWrites = config?.externalApiAllowWrites === true;
  /** @type {Map<string, {fingerprint: string, task: Promise<any>}>} */
  const idempotencyInFlight = new Map();
  const primaryRoots = normalizeRootList(config?.externalApiAllowedRoots);
  const readRoots = normalizeRootList(config?.externalApiReadRoots);
  const primaryCategory = String(config?.externalApiCategory ?? '').trim();
  const readCategory = String(config?.externalApiReadCategory ?? '').trim();
  /** @param {'primary'|'readOnly'} tokenKind */
  const categoryForToken = (tokenKind) => (
    tokenKind === 'readOnly' && readCategory !== '' ? readCategory : primaryCategory
  );
  /** @param {'primary'|'readOnly'} tokenKind */
  const maxTopKForToken = (tokenKind) => {
    const raw = tokenKind === 'readOnly'
      ? config?.externalApiReadMaxTopK
      : config?.externalApiMaxTopK;
    const value = Number(raw);
    return Number.isInteger(value) && value >= 1 && value <= 50 ? value : 50;
  };
  /** @param {'primary'|'readOnly'} tokenKind */
  const rootsForToken = (tokenKind) => (
    tokenKind === 'readOnly' && readRoots.length > 0 ? readRoots : primaryRoots
  );
  /** @param {'primary'|'readOnly'} tokenKind @param {string} root */
  const rootAllowed = (tokenKind, root) => {
    const allowed = rootsForToken(tokenKind);
    return allowed.length === 0 || allowed.some((item) => samePath(item, root));
  };
  const registryDir = String(deps.registryDir ?? '');
  /** @type {import('node:http').Server | null} */
  let server = null;
  let actualPort = port;
  let started = false;

  /** @param {any} row */
  const publicRoot = (row) => ({
    root: row.root,
    label: row.label ?? '',
    workspace: row.workspace ?? null,
    updated_at: row.updatedAt ?? '',
    fixed: row.fixed === true,
  });

  /** @param {any} requested @param {{tokenKind: 'primary'|'readOnly'}} auth */
  async function requireRoot(requested, auth) {
    const wanted = stringField(requested, 'root', { required: true, max: 4096 });
    if (!rootAllowed(auth.tokenKind, wanted)) {
      throw httpError(404, '没有登记这个记忆根目录；先调用 GET /v1/roots');
    }
    const rows = await deps.listRoots();
    const match = (Array.isArray(rows) ? rows : []).find((row) => samePath(row.root, wanted));
    if (!match) throw httpError(404, '没有登记这个记忆根目录；先调用 GET /v1/roots');
    return match;
  }

  /** @param {any} row */
  const targetOf = (row) => ({ root: row.root, workspace: row.workspace ?? row.root });
  /** Category-scoped tokens only serve the knowledge routes; raw files,
   * contexts and global status would otherwise bypass the category boundary.
   * @param {'primary'|'readOnly'} tokenKind */
  const denyCategoryScoped = (tokenKind) => {
    if (categoryForToken(tokenKind) !== '') {
      throw httpError(403, '分类范围令牌只支持 search/remember/related；contexts/status/WebDAV 不可用');
    }
  };

  /** @param {any} row @param {string} tool @param {any} args */
  const callTool = (row, tool, args) => deps.runTool(tool, args, targetOf(row));

  /** @param {string} action @param {boolean} ok @param {string} detail */
  function audit(action, ok, detail) {
    if (registryDir === '') return;
    try {
      appendAudit(registryDir, { action, root: '', detail: `${ok ? 'ok' : 'denied'}: ${detail}` });
    } catch {
      // Auditing must not break the response path.
    }
  }

  /**
   * @param {import('node:http').IncomingMessage} request
   * @param {import('node:http').ServerResponse} response
   */
  async function route(request, response) {
    const method = String(request.method ?? 'GET').toUpperCase();
    const url = new URL(String(request.url ?? '/'), 'http://external-api.local');
    const path = url.pathname;

    if (path === '/webdav' || path.startsWith('/webdav/')) {
      const root = String(deps.root ?? '').trim();
      if (method === 'OPTIONS') {
        await handleWebdav(request, response, url, method, root, config);
        return;
      }
      const webdavAuthState = webdavAuth(request, accessToken, readOnlyToken, allowWrites);
      if (webdavAuthState === null) {
        audit('external-api.auth', false, path);
        response.writeHead(401, {
          'www-authenticate': 'Basic realm="dsh-ai-for-memory", Bearer realm="dsh-ai-for-memory"',
          'content-type': 'application/json; charset=utf-8',
        });
        response.end(`${JSON.stringify({ ok: false, error: '缺少或无效的 WebDAV 凭据' })}\n`);
        return;
      }
      if (root === '') throw httpError(503, 'WebDAV 需要固定 root 配置；请设置 root 后重启');
      if (!rootAllowed(webdavAuthState.tokenKind, root)) {
        throw httpError(403, '当前令牌不允许访问这个 WebDAV 根目录');
      }
      if (categoryForToken(webdavAuthState.tokenKind) !== '') {
        throw httpError(403, '分类范围令牌不支持 WebDAV 原始文件视图');
      }
      await handleWebdav(request, response, url, method, root, config);
      return;
    }

    if (method === 'OPTIONS') {
      response.writeHead(204, {
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'authorization, content-type, x-api-key',
        'access-control-max-age': '600',
      });
      response.end();
      return;
    }

    if (path === '/health') {
      if (method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      sendJson(response, 200, {
        ok: true,
        service: 'dsh-ai-for-memory',
        api_version: EXTERNAL_API_VERSION,
        version: String(deps.version ?? ''),
      });
      return;
    }

    // Every data route is token-gated, including GET /v1/roots. Health is the
    // only unauthenticated endpoint so a NAS health check can run without a
    // credential while no memory content is exposed.
    const auth = tokenAuth(request, accessToken, readOnlyToken, allowWrites);
    if (auth === null) {
      response.writeHead(401, {
        'www-authenticate': 'Bearer realm="dsh-ai-for-memory"',
        'content-type': 'application/json; charset=utf-8',
      });
      response.end(`${JSON.stringify({ ok: false, error: '缺少或无效的 Bearer token' })}\n`);
      audit('external-api.auth', false, path);
      return;
    }

    if (path === `${EXTERNAL_API_PREFIX}/roots`) {
      if (method !== 'GET') throw httpError(405, 'roots 只支持 GET');
      const rows = await deps.listRoots();
      sendJson(response, 200, {
        ok: true,
        roots: (Array.isArray(rows) ? rows : [])
          .filter((row) => rootAllowed(auth.tokenKind, String(row?.root ?? '')))
          .map(publicRoot),
      });
      return;
    }

    if (path === `${EXTERNAL_API_PREFIX}/capabilities`) {
      if (method !== 'GET') throw httpError(405, 'capabilities 只支持 GET');
      sendJson(response, 200, {
        ok: true,
        service: 'dsh-ai-for-memory',
        api_version: EXTERNAL_API_VERSION,
        version: String(deps.version ?? ''),
        role: auth.role,
        read: true,
        write: auth.role === 'write' && allowWrites,
        operations: [
          { name: 'roots', method: 'GET', write: false },
          { name: 'capabilities', method: 'GET', write: false },
          { name: 'search', method: 'POST', write: false },
          { name: 'related', method: 'POST', write: false },
          { name: 'remember', method: 'POST', write: true },
          { name: 'status', method: 'GET', write: false },
          { name: 'contexts', method: 'POST', write: false },
          { name: 'contexts.restore', method: 'POST', write: false },
        ],
        limits: {
          max_body_bytes: EXTERNAL_API_MAX_BODY,
          max_query_chars: 20000,
          max_text_chars: 20000,
          max_top_k: 50,
        },
        webdav: { path: '/webdav/', read_only: true },
        root_scope: {
          restricted: rootsForToken(auth.tokenKind).length > 0,
          roots: rootsForToken(auth.tokenKind),
        },
        category_scope: {
          restricted: categoryForToken(auth.tokenKind) !== '',
          category: categoryForToken(auth.tokenKind) || null,
        },
        query_scope: {
          max_top_k: maxTopKForToken(auth.tokenKind),
        },
        storage: {
          backend: String(config?.storageBackend ?? 'local'),
          network: config?.storageBackend === 'network',
        },
      });
      return;
    }

    if (path === `${EXTERNAL_API_PREFIX}/search`) {
      if (method !== 'POST') throw httpError(405, 'search 只支持 POST');
      const body = await readJsonBody(request);
      const row = await requireRoot(body.root, auth);
      const query = stringField(body.query, 'query', { required: true, max: 20000 });
      if (body.scope !== undefined && !['all', 'session', 'shared'].includes(body.scope)) {
        throw httpError(400, 'scope 必须是 all/session/shared');
      }
      if (body.category !== undefined && typeof body.category !== 'string') {
        throw httpError(400, 'category 必须是字符串');
      }
      if (body.mode !== undefined && (typeof body.mode !== 'string'
        || !['bm25', 'vector', 'hybrid', 'fts5'].includes(body.mode))) {
        throw httpError(400, 'mode 必须是 bm25/vector/hybrid/fts5');
      }
      if (body.detail !== undefined && !['summary', 'full'].includes(body.detail)) {
        throw httpError(400, 'detail 必须是 summary/full');
      }
      const scope = ['all', 'session', 'shared'].includes(body.scope) ? body.scope : 'shared';
      const categoryScope = categoryForToken(auth.tokenKind);
      const requestedCategory = typeof body.category === 'string' ? body.category.trim() : '';
      if (categoryScope !== '' && requestedCategory !== '' && requestedCategory !== categoryScope) {
        throw httpError(403, '当前令牌只能检索指定分类');
      }
      const category = categoryScope || requestedCategory;
      const maxTopK = maxTopKForToken(auth.tokenKind);
      const requestedTopK = Number.isInteger(body.top_k) ? body.top_k : 0;
      if (requestedTopK > maxTopK) {
        throw httpError(403, `当前令牌的 top_k 上限为 ${maxTopK}`);
      }
      const defaultTopK = Number(config?.defaultTopK ?? 5);
      const topK = requestedTopK > 0
        ? requestedTopK
        : (maxTopK < defaultTopK ? maxTopK : 0);
      const args = {
        query,
        scope,
        ...(category !== '' ? { category } : {}),
        ...(topK > 0 ? { top_k: topK } : {}),
        ...(typeof body.mode === 'string' && body.mode !== '' ? { mode: body.mode } : {}),
        ...(body.detail === 'full' ? { detail: 'full' } : {}),
      };
      const text = await callTool(row, 'aim_search', args);
      sendJson(response, 200, { ok: true, tool: 'aim_search', root: row.root, text: String(text) });
      return;
    }

    if (path === `${EXTERNAL_API_PREFIX}/remember`) {
      if (method !== 'POST') throw httpError(405, 'remember 只支持 POST');
      if (!allowWrites) throw httpError(403, '外部 API 当前为只读；需要写入时打开 externalApiAllowWrites');
      if (auth.role !== 'write') throw httpError(403, '当前使用只读令牌；外部写入需要主访问令牌');
      const body = await readJsonBody(request);
      const row = await requireRoot(body.root, auth);
      const text = stringField(body.text, 'text', { required: true, max: 20000 });
      if (body.category !== undefined && typeof body.category !== 'string') {
        throw httpError(400, 'category 必须是字符串');
      }
      if (body.tags !== undefined && (!Array.isArray(body.tags)
        || body.tags.some((/** @type {any} */ tag) => typeof tag !== 'string'))) {
        throw httpError(400, 'tags 必须是字符串数组');
      }
      if (body.confidence !== undefined
        && (typeof body.confidence !== 'number' || !Number.isFinite(body.confidence)
          || body.confidence < 0 || body.confidence > 1)) {
        throw httpError(400, 'confidence 必须是 0~1 的数字');
      }
      if (body.url !== undefined && typeof body.url !== 'string') {
        throw httpError(400, 'url 必须是字符串');
      }
      const requestId = body.request_id === undefined
        ? ''
        : stringField(body.request_id, 'request_id', { required: true, max: 200 });
      const categoryScope = categoryForToken(auth.tokenKind);
      const requestedCategory = typeof body.category === 'string' ? body.category.trim() : '';
      if (categoryScope !== '' && requestedCategory !== '' && requestedCategory !== categoryScope) {
        throw httpError(403, '当前令牌只能写入指定分类');
      }
      const args = {
        action: 'remember',
        text,
        scope: 'shared',
        source: 'external-api',
        category: categoryScope || requestedCategory || 'project_facts',
        ...(Array.isArray(body.tags) ? { tags: body.tags } : {}),
        ...(typeof body.url === 'string' && body.url.trim() !== '' ? { url: body.url.trim() } : {}),
        ...(typeof body.confidence === 'number' && Number.isFinite(body.confidence) ? { confidence: body.confidence } : {}),
      };
      const fingerprint = createHash('sha256')
        .update(JSON.stringify({
          root: row.root,
          text,
          category: args.category,
          tags: args.tags ?? [],
          url: args.url ?? '',
          confidence: args.confidence ?? null,
        }))
        .digest('hex');
      const rootHash = createHash('sha256').update(nodePath.resolve(row.root)).digest('hex').slice(0, 32);
      const idempotencyFile = requestId === ''
        ? ''
        : nodePath.join(String(deps.registryDir || row.root), 'external-api-idempotency', `${rootHash}.json`);
      const idempotencyKey = requestId === '' ? '' : `${idempotencyFile}\0${requestId}`;
      const runRemember = async () => {
        if (idempotencyKey !== '') {
          const running = idempotencyInFlight.get(idempotencyKey);
          if (running) {
            if (running.fingerprint !== fingerprint) {
              throw httpError(409, 'request_id 已用于不同的写入内容');
            }
            const body = await running.task;
            // The caller coalesced onto an in-flight write; like the cross-
            // instance replay path it receives the first response without
            // executing the tool and is marked as a replay.
            return { ...body, replayed: true };
          }
        }
        const execute = async () => {
          let replay = null;
          if (idempotencyFile !== '') {
            // Read the replay record under its own short lock. Different
            // request ids can execute concurrently, but the record file is
            // shared, so every check and update of that file must be locked.
            await withFileLock(idempotencyFile, () => {
              const record = loadIdempotencyRecord(idempotencyFile);
              const entry = record.entries[requestId];
              if (entry && entry.fingerprint !== fingerprint) {
                throw httpError(409, 'request_id 已用于不同的写入内容');
              }
              if (entry && entry.body) {
                replay = { ...entry.body, replayed: true };
                return;
              }
              if (entry) {
                throw httpError(409, '同一 request_id 的上一次请求未完成或状态未知；请先核对写入结果，再决定是否使用新的 request_id');
              }
              // Reserve before executing the write tool. If the replay log is
              // unwritable, fail now rather than performing a write whose
              // request id silently cannot be replayed later.
              record.entries[requestId] = { at: Date.now(), fingerprint, pending: true };
              try {
                saveIdempotencyRecord(idempotencyFile, record);
              } catch (error) {
                throw httpError(500, `无法保存 request_id 记录；未执行写入：${errorMessage(error)}`);
              }
            }, { timeoutMs: 30000, staleMs: 30000 });
            if (replay) return replay;
          }
          const result = await callTool(row, 'aim_memory', args);
          audit('external-api.remember', true, row.root);
          const body = {
            ok: true,
            tool: 'aim_memory',
            root: row.root,
            text: String(result),
            ...rememberStructuredFields(result),
            ...(requestId !== '' ? { request_id: requestId } : {}),
            replayed: false,
          };
          if (idempotencyFile !== '') {
            try {
              await withFileLock(idempotencyFile, () => {
                // Re-read under the record lock: another request id may have
                // committed its record while this write tool was running.
                const record = loadIdempotencyRecord(idempotencyFile);
                record.entries[requestId] = { at: Date.now(), fingerprint, body };
                saveIdempotencyRecord(idempotencyFile, record);
              }, { timeoutMs: 30000, staleMs: 30000 });
            } catch (error) {
              throw httpError(500, `写入工具已执行，但无法保存 request_id 记录；请先核对写入结果再重试：${errorMessage(error)}`);
            }
          }
          return body;
        };
        // The in-process Map above only coalesces callers hitting this exact
        // server object. A per-request file lock extends the same "check then
        // execute" critical section across independent server instances and
        // operating-system processes; it is separate from the record-file lock
        // so slow writes for different request ids do not serialize each other.
        const requestLock = idempotencyFile === ''
          ? ''
          : `${idempotencyFile}.${hash40(requestId)}.request`;
        const task = requestLock === ''
          ? execute()
          : withFileLock(requestLock, execute, { timeoutMs: 120000, staleMs: 120000 });
        if (idempotencyKey !== '') {
          idempotencyInFlight.set(idempotencyKey, { fingerprint, task });
          try { return await task; } finally { idempotencyInFlight.delete(idempotencyKey); }
        }
        return task;
      };
      const rememberBody = await runRemember();
      sendJson(response, 200, rememberBody);
      return;
    }

    if (path === `${EXTERNAL_API_PREFIX}/related`) {
      if (method !== 'POST') throw httpError(405, 'related 只支持 POST');
      const body = await readJsonBody(request);
      const row = await requireRoot(body.root, auth);
      for (const field of ['query', 'doc_id', 'concept', 'category']) {
        if (body[field] !== undefined && typeof body[field] !== 'string') {
          throw httpError(400, `${field} 必须是字符串`);
        }
      }
      if (body.depth !== undefined && (!Number.isInteger(body.depth) || body.depth < 1 || body.depth > 4)) {
        throw httpError(400, 'depth 必须是 1~4 的整数');
      }
      if (body.include_auto !== undefined && typeof body.include_auto !== 'boolean') {
        throw httpError(400, 'include_auto 必须是布尔值');
      }
      if (body.limit !== undefined && (!Number.isInteger(body.limit) || body.limit < 1)) {
        throw httpError(400, 'limit 必须是正整数');
      }
      if (body.scope !== undefined && !['all', 'session', 'shared'].includes(body.scope)) {
        throw httpError(400, 'scope 必须是 all/session/shared');
      }
      const query = typeof body.query === 'string' ? body.query.trim() : '';
      const docId = typeof body.doc_id === 'string' ? body.doc_id.trim() : '';
      const concept = typeof body.concept === 'string' ? body.concept.trim() : '';
      if (query === '' && docId === '' && concept === '') {
        throw httpError(400, 'related 需要 doc_id、concept 或 query 之一');
      }
      const maxTopK = maxTopKForToken(auth.tokenKind);
      const explicitLimit = Number.isInteger(body.limit) && body.limit > 0 ? body.limit : null;
      if (explicitLimit !== null && explicitLimit > maxTopK) {
        throw httpError(403, `当前令牌的 related limit 上限为 ${maxTopK}`);
      }
      const categoryScope = categoryForToken(auth.tokenKind);
      const requestedCategory = typeof body.category === 'string' ? body.category.trim() : '';
      if (categoryScope !== '' && requestedCategory !== '' && requestedCategory !== categoryScope) {
        throw httpError(403, '当前令牌只能检索指定分类');
      }
      const category = categoryScope || requestedCategory;
      const requestedLimit = Math.min(explicitLimit ?? Math.min(10, maxTopK), maxTopK);
      const args = {
        ...(docId !== '' ? { doc_id: docId } : {}),
        ...(concept !== '' ? { concept } : {}),
        ...(query !== '' ? { query } : {}),
        ...(category !== '' ? { category } : {}),
        ...(body.depth !== undefined ? { depth: body.depth } : {}),
        ...(body.include_auto !== undefined ? { include_auto: body.include_auto === true } : {}),
        limit: requestedLimit,
        scope: ['all', 'session', 'shared'].includes(body.scope) ? body.scope : 'shared',
      };
      const text = await callTool(row, 'aim_related', args);
      sendJson(response, 200, { ok: true, tool: 'aim_related', root: row.root, text: String(text) });
      return;
    }

    if (path === `${EXTERNAL_API_PREFIX}/status`) {
      if (method !== 'GET') throw httpError(405, 'status 只支持 GET');
      denyCategoryScoped(auth.tokenKind);
      const row = await requireRoot(url.searchParams.get('root'), auth);
      const text = await callTool(row, 'aim_memory', { action: 'status' });
      sendJson(response, 200, { ok: true, tool: 'aim_memory', root: row.root, text: String(text) });
      return;
    }

    if (path === `${EXTERNAL_API_PREFIX}/contexts`) {
      if (method !== 'POST') throw httpError(405, 'contexts 只支持 POST');
      denyCategoryScoped(auth.tokenKind);
      const body = await readJsonBody(request);
      const row = await requireRoot(body.root, auth);
      const scope = ['all', 'session', 'shared'].includes(body.scope) ? body.scope : 'all';
      const text = await callTool(row, 'aim_context', { action: 'list', scope });
      sendJson(response, 200, { ok: true, tool: 'aim_context', root: row.root, text: String(text) });
      return;
    }

    if (path === `${EXTERNAL_API_PREFIX}/contexts/restore`) {
      if (method !== 'POST') throw httpError(405, 'contexts/restore 只支持 POST');
      denyCategoryScoped(auth.tokenKind);
      const body = await readJsonBody(request);
      const row = await requireRoot(body.root, auth);
      const contextId = stringField(body.context_id, 'context_id', { required: true, max: 200 });
      const text = await callTool(row, 'aim_context', { action: 'restore', context_id: contextId, scope: 'all' });
      sendJson(response, 200, { ok: true, tool: 'aim_context', root: row.root, text: String(text) });
      return;
    }

    if (path.startsWith(`${EXTERNAL_API_PREFIX}/`)) throw httpError(404, '未知的外部 API 路径');
    throw httpError(404, '未知路径');
  }

  /**
   * @param {import('node:http').IncomingMessage} request
   * @param {import('node:http').ServerResponse} response
   */
  async function handleRequest(request, response) {
    try {
      await route(request, response);
    } catch (error) {
      const status = statusOf(error);
      if (!response.headersSent) {
        sendJson(response, status, { ok: false, error: errorMessage(error) });
      } else if (!response.writableEnded) {
        response.end();
      }
      if (status >= 500) log(`[ai-for-memory] 外部 API 请求失败：${errorMessage(error)}`);
    }
  }

  server = http.createServer((/** @type {import('node:http').IncomingMessage} */ request, /** @type {import('node:http').ServerResponse} */ response) => {
    void handleRequest(request, response);
  });
  // A NAS/HTTP client should not be able to hold a half-open request forever.
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  server.on('clientError', (/** @type {Error} */ error, /** @type {import('node:net').Socket} */ socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    if (error) log(`[ai-for-memory] 外部 API 客户端错误：${errorMessage(error)}`);
  });

  return {
    /**
     * Bind the listener. A failure (for example EADDRINUSE) rejects and leaves
     * the plugin running; the installer records it as plugin health.
     */
    start() {
      if (started) return Promise.resolve({ host, port: actualPort });
      return new Promise((resolve, reject) => {
        /** @param {Error} error */
        const onError = (error) => {
          server?.off('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          server?.off('error', onError);
          started = true;
          const address = server?.address();
          if (address && typeof address === 'object') actualPort = address.port;
          resolve({ host, port: actualPort });
        };
        server?.once('error', onError);
        server?.once('listening', onListening);
        server?.listen(port, host);
      });
    },
    /** Idempotent teardown for plugin unload and tests. */
    stop() {
      if (!server) return Promise.resolve();
      const closing = server;
      server = null;
      started = false;
      return new Promise((resolve) => {
        closing.close(() => resolve(undefined));
        if (typeof (/** @type {any} */ (closing)).closeAllConnections === 'function') {
          (/** @type {any} */ (closing)).closeAllConnections();
        }
      });
    },
    status() {
      return {
        ok: true,
        api_version: EXTERNAL_API_VERSION,
        host,
        port: actualPort,
        allow_remote: config?.externalApiAllowRemote === true,
        allow_writes: allowWrites,
        running: started,
      };
    },
  };
}

/**
 * Install the external listener on the plugin lifecycle. This is a no-op unless
 * the feature switch and capability are both on; every failure is reported to
 * `deps.recordHealth` and does not take the plugin down.
 *
 * @param {any} ctx
 * @param {any} deps
 */
export function installExternalApi(ctx, deps) {
  if (deps?.config?.externalApiEnabled !== true) return null;
  let handle;
  try {
    handle = createExternalApiServer({
      config: deps.config,
      token: deps.token,
      deps,
      log: deps.log ?? console.info,
    });
  } catch (error) {
    const message = errorMessage(error);
    deps?.recordHealth?.('external-api', message);
    console.error(`[ai-for-memory] 外部 API 未启动：${message}`);
    return null;
  }
  try {
    if (typeof ctx?.effect === 'function') {
      ctx.effect(() => () => { void handle.stop(); });
    }
  } catch (error) {
    deps?.recordHealth?.('external-api', errorMessage(error));
  }
  void handle.start().then(
    (address) => {
      console.info(`[ai-for-memory] 外部 API 已监听 http://${address.host}:${address.port}（token 认证${deps.config.externalApiAllowWrites === true ? '，允许写入' : '，只读'}）`);
    },
    (error) => {
      const message = errorMessage(error);
      deps?.recordHealth?.('external-api', message);
      console.error(`[ai-for-memory] 外部 API 启动失败：${message}`);
    },
  );
  return handle;
}
