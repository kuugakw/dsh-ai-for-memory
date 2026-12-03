import { errorMessage } from './util.js';
/**
 * DSH session-log health check and repair.
 *
 * DSH keeps every conversation as a concatenated-Zstandard JSONL artifact:
 * one checksummed frame for the header line, then one frame per committed
 * append batch. `dsh-session-persistence-jsonl` rescans the complete frames and
 * refuses the whole conversation when one complete frame violates the current
 * Session format (`stored log is corrupt`); the seam has no deletion or repair
 * API, so a single misplaced event makes a conversation permanently unloadable.
 *
 * This module fills that gap for the plugin. It never rewrites committed
 * history silently:
 *
 *   identity  a message written without its identity (`id`, or the role that
 *             type requires) gets it filled in; content and seq stay as they
 *             are, so nothing about the conversation changes;
 *   salvage   an orphaned `developer/message` written by an older
 *             ai-for-memory release is re-admitted as the equivalent
 *             `user/message` notice, so every later event survives untouched;
 *   truncate  anything else is cut at the first structural violation and closed
 *             with DSH's own synthetic tail events (tool results, `step/end`,
 *             `turn/end`).
 *
 * Validation prefers the installed DSH packages
 * (`restoreReleasedV4Artifact` + `KNOWN_SESSION_EVENT_TYPES`) resolved through
 * `DSH_INSTALL_DIR`, because those are the exact rules the reader will apply.
 * When they cannot be resolved (unit tests, a future layout) a local lifecycle
 * replay covers dense sequences, turn/step ownership, surface binding and tool
 * lifecycle. Neither checks message identity — the format converter accepts a
 * `user/message` without an `id` — so {@link validateMessageShapes} applies the
 * reader's message rules on top; without it a corrupt log scans as "正常".
 * The original artifact is always backed up before an atomic
 * replacement, and a candidate is written only after it validates. The write is
 * also guarded by a content fingerprint: if the artifact changed after planning
 * (DSH still appending, another DSH process), the repair aborts instead of
 * overwriting the newer events.
 *
 * The module imports Node builtins and one sibling module; the DSH import is
 * optional and dynamically resolved, so the plugin still loads outside DSH.
 */

import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

import { decodeWorkspaceBucket, resolveWorkspacePath } from './dsh-workspace.js';
import { realPathInside } from './safe-path.js';

/** Canonical artifact suffix DSH selects as the current generation. */
export const SESSION_LOG_SUFFIX = '.jsonl.zstd';

/** Session format this build understands; other versions are reported, not rewritten. */
export const SESSION_LOG_VERSION = 4;

/** A logical log above this size is flagged for the user even when it is structurally valid. */
export const OVERSIZE_BYTES = 64 * 1024 * 1024;

/** An event count above this bound is flagged the same way. */
export const OVERSIZE_EVENTS = 20000;

const ZSTD_MAGIC = 0xFD2FB528;
const ZSTD_CHECKSUM = 1;
/**
 * Hard cap for one decoded session log.
 *
 * 1 GiB was too generous: a few-KB artifact could make the repair path allocate
 * a gigabyte (and Buffer.concat doubles it), which is a decompression bomb, not
 * a repair. 256 MiB is 4x the OVERSIZE_BYTES warning: oversized-but-legit logs
 * still decode, while a bomb is rejected from the frame header before inflating.
 * Callers may lower it per call; nothing raises it above this default.
 */
export const DEFAULT_MAX_DECODED_BYTES = 256 * 1024 * 1024;
/** A session header is one JSON line; never inflate a whole body to read it. */
const HEADER_MAX_DECODED_BYTES = 1024 * 1024;
const LOG_NAME_RE = /^session(?:\.v(\d+))?\.jsonl\.zstd$/;

/** mtime+size keyed scan rows; a panel visit must not re-inflate unchanged logs. */
const SCAN_CACHE = new Map();
const SCAN_CACHE_MAX = 200;

/** Node 22.15+/23.8+ exposes zstd; older runtimes can still list logs but cannot decode them. */
export function zstdAvailable() {
  return typeof zlib.zstdDecompressSync === 'function'
    && typeof zlib.zstdCompressSync === 'function'
    && typeof zlib.zstdDecompress === 'function';
}

function requireZstd() {
  if (!zstdAvailable()) {
    throw new Error('当前 Node 不支持 zstd（需要 Node 22.15+），无法读取或改写 DSH 会话日志');
  }
}

/** Async zstd decode: never blocks the host event loop while a log is inflated. @param {any} buffer @param {any} options */
function zstdDecompressAsync(buffer, options) {
  return new Promise((resolve, reject) => {
    zlib.zstdDecompress(buffer, options ?? {}, (error, result) => {
      if (error) reject(error);
      else resolve(result);
    });
  });
}

const SURFACE_TYPES = new Set([
  'system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result',
]);
const STEP_EVENT_TYPES = new Set(['system/message', 'developer/message', 'assistant/attempt']);

// ---- Zstandard container -------------------------------------------------

/**
 * Locate complete Zstandard frames without decompressing their blocks.
 *
 * The artifact is a concatenation of independent frames, and Node's one-shot
 * `zstdDecompress*` stops after the first one, so every reader here must walk
 * frames explicitly. An invalid complete frame rejects; EOF inside the final
 * frame reports its start so a torn tail can be reported (DSH repairs those
 * itself on the next append).
 *
 * @param {Buffer} buffer
 * @returns {{frames: Array<{start: number, end: number, contentSize: number|null}>, tornStart?: number, damagedStart?: number}}
 */
export function scanZstdFrames(buffer) {
  const frames = [];
  let offset = 0;
  let damagedStart;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, tornStart: start, damagedStart };
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      // A short garbage tail must not make the whole conversation unreadable.
      // A non-magic region followed by another magic is a damaged middle frame;
      // report it and resume at the next frame instead of abandoning the file.
      const next = buffer.indexOf(ZSTD_MAGIC, offset + 1);
      if (next < 0) return { frames, tornStart: start, damagedStart };
      if (damagedStart === undefined) damagedStart = start;
      offset = next;
      continue;
    }
    offset += 4;
    if (offset === buffer.length) return { frames, tornStart: start, damagedStart };
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 0x18) !== 0) throw new Error(`zstd 帧头保留位非零：偏移 ${offset - 1}`);
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryFlag = descriptor & 0x03;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    offset += (singleSegment ? 0 : 1) + dictionaryBytes;
    // Read the frame content size before decoding. Without it, a tiny frame
    // that inflates to hundreds of MB was only rejected after the allocation.
    let contentSize = null;
    if (contentSizeBytes > 0) {
      if (buffer.length - offset < contentSizeBytes) return { frames, tornStart: start, damagedStart };
      if (contentSizeBytes === 1) {
        contentSize = buffer.readUInt8(offset);
      } else if (contentSizeBytes === 2) {
        contentSize = buffer.readUInt16LE(offset) + 256;
      } else if (contentSizeBytes === 4) {
        contentSize = buffer.readUInt32LE(offset);
      } else {
        const size = buffer.readBigUInt64LE(offset);
        contentSize = size > BigInt(Number.MAX_SAFE_INTEGER) ? Infinity : Number(size);
      }
      offset += contentSizeBytes;
    }
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start, damagedStart };
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 0x03) throw new Error(`zstd 块类型非法：偏移 ${offset - 3}`);
      const payloadBytes = blockType === 0x01 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start, damagedStart };
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start, damagedStart };
      offset += 4;
    }
    frames.push({ start, end: offset, contentSize });
  }
  return { frames, damagedStart };
}

/**
 * Decode every complete frame in one artifact.
 *
 * @param {Buffer} buffer
 * @param {{maxDecodedBytes?: number, [key: string]: any}} [options]
 * @returns {Promise<{text: string, frames: Array<{start: number, end: number}>, tornStart?: number, damagedStart?: number}>}
 */
export async function decodeZstdLog(buffer, options = /** @type {any} */ ({})) {
  requireZstd();
  const { frames, tornStart, damagedStart: scanDamage } = scanZstdFrames(buffer);
  const cap = Math.min(options.maxDecodedBytes ?? DEFAULT_MAX_DECODED_BYTES, DEFAULT_MAX_DECODED_BYTES);
  const parts = [];
  let total = 0;
  let damagedStart = scanDamage;
  for (const frame of frames) {
    const remaining = cap - total;
    // Reject from the frame header when it declares more than the remaining
    // budget; a 4 KB artifact can claim hundreds of MB. The decompressor also
    // gets maxOutputLength so a lying/missing size still cannot over-allocate.
    if (frame.contentSize !== null && frame.contentSize > remaining) {
      throw new Error(`解压后的日志超过 ${cap} 字节上限，已停止读取`);
    }
    let part;
    try {
      part = await zstdDecompressAsync(
        buffer.subarray(frame.start, frame.end),
        { maxOutputLength: Math.max(1, remaining) },
      );
    } catch {
      // One damaged middle frame must not make every later event unreadable.
      // Skip it, remember the damage, and let the caller validate/repair the
      // remaining rows (usually a seq gap that truncation can close).
      if (damagedStart === undefined) damagedStart = frame.start;
      continue;
    }
    total += part.length;
    if (total > cap) throw new Error(`解压后的日志超过 ${cap} 字节上限，已停止读取`);
    parts.push(part);
  }
  return { text: Buffer.concat(parts).toString('utf8'), frames, tornStart, damagedStart };
}

/**
 * Encode JSONL chunks as independent checksummed frames, matching the physical
 * layout DSH writes (header frame first, then append batches).
 *
 * @param {string[]} chunks
 * @returns {Buffer}
 */
export function encodeZstdLog(chunks) {
  requireZstd();
  const params = { [zlib.constants.ZSTD_c_checksumFlag]: ZSTD_CHECKSUM };
  return Buffer.concat(chunks
    .filter((chunk) => chunk.length > 0)
    .map((chunk) => zlib.zstdCompressSync(Buffer.from(chunk, 'utf8'), { params })));
}

// ---- sourceEventSeqs storage form ---------------------------------------

/** @param {any} value */
function isSeq(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Upper bound for the expanded in-memory sequence array. */
const DEFAULT_MAX_SEQ_ENTRIES = 1000000;

/**
 * Expand the lossless `sourceEventSeqs` storage form (plain numbers and
 * inclusive `[start, end]` runs) into the in-memory sequence array.
 *
 * A range costs a few bytes on disk but can expand to millions of entries; an
 * 11-byte `[0, 8000000]` used to allocate an 8-million-element array. The
 * expansion is bounded so a corrupt or malicious log cannot exhaust memory.
 *
 * @param {unknown} value
 * @param {{maxEntries?: number, [key: string]: any}} [options]
 * @returns {number[]}
 */
export function decodeSeqRanges(value, options = /** @type {any} */ ({})) {
  if (!Array.isArray(value)) throw new Error('sourceEventSeqs 必须是数组');
  const maxEntries = typeof options.maxEntries === 'number' && Number.isInteger(options.maxEntries) && options.maxEntries >= 0
    ? options.maxEntries
    : DEFAULT_MAX_SEQ_ENTRIES;
  const decoded = [];
  for (const entry of value) {
    if (typeof entry === 'number') {
      if (!isSeq(entry)) throw new Error('sourceEventSeqs 含有非法序号');
      if (decoded.length + 1 > maxEntries) {
        throw new Error(`sourceEventSeqs 展开后超过 ${maxEntries} 项上限`);
      }
      decoded.push(entry);
      continue;
    }
    if (!Array.isArray(entry) || entry.length !== 2 || !isSeq(entry[0]) || !isSeq(entry[1]) || entry[1] < entry[0]) {
      throw new Error('sourceEventSeqs 的区间必须是 [start, end]');
    }
    const length = entry[1] - entry[0] + 1;
    if (decoded.length + length > maxEntries) {
      throw new Error(`sourceEventSeqs 展开后超过 ${maxEntries} 项上限`);
    }
    for (let seq = entry[0]; seq <= entry[1]; seq += 1) decoded.push(seq);
  }
  return decoded;
}

/**
 * Collapse strictly increasing runs of at least three into `[start, end]`
 * pairs, matching DSH's storage form.
 *
 * @param {number[]} values
 * @returns {Array<number|[number, number]>}
 */
export function encodeSeqRanges(values) {
  if (!Array.isArray(values) || values.length === 0) return [];
  const increasing = values.every((value, index) => index === 0 || value > values[index - 1]);
  if (!increasing) return values.slice();
  /** @type {Array<number | [number, number]>} */
  const encoded = [];
  for (let start = 0; start < values.length;) {
    let end = start;
    while (end + 1 < values.length && values[end + 1] === values[end] + 1) end += 1;
    if (end - start >= 2) {
      encoded.push([values[start], values[end]]);
    } else {
      for (let index = start; index <= end; index += 1) encoded.push(values[index]);
    }
    start = end + 1;
  }
  return encoded;
}

// ---- parsing -------------------------------------------------------------

/**
 * Split decoded artifact text into the header line and one raw row per event.
 * Raw rows are retained so untouched events are re-emitted byte-for-byte.
 *
 * @param {string} text
 * @returns {{header: object, headerLine: string, rows: any[], rawRows: string[]}}
 */
export function parseSessionLog(text) {
  const lines = text.split('\n');
  if (lines.length === 0 || lines[0].trim() === '') throw new Error('会话日志为空');
  const headerLine = lines[0];
  let header;
  try {
    header = JSON.parse(headerLine);
  } catch (error) {
    throw new Error(`会话头不是合法 JSON：${errorMessage(error)}`, { cause: error });
  }
  if (header?.type !== 'session' || typeof header.version !== 'number') {
    throw new Error('会话头缺少 type=session/version');
  }
  const rows = [];
  const rawRows = [];
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === '') continue;
    try {
      rows.push(JSON.parse(line));
    } catch (error) {
      throw new Error(`第 ${index} 行不是合法 JSON：${errorMessage(error)}`, { cause: error });
    }
    rawRows.push(line);
  }
  return { header, headerLine, rows, rawRows };
}

/** Expand one physical row's `sourceEventSeqs` for validation. @param {any} row */
export function expandRow(row) {
  if (!row || !Array.isArray(row.sourceEventSeqs)) return row;
  return { ...row, sourceEventSeqs: decodeSeqRanges(row.sourceEventSeqs) };
}

/** Serialize one event back to a physical row, re-encoding range pairs. @param {any} event @param {any} [encoder] */
export function encodeRow(event, encoder = encodeSeqRanges) {
  const copy = { ...event };
  if (Array.isArray(copy.sourceEventSeqs)) copy.sourceEventSeqs = encoder(copy.sourceEventSeqs);
  return JSON.stringify(copy);
}

// ---- locating logs -------------------------------------------------------

/**
 * Read the header line of one artifact without decoding the whole event body.
 *
 * @param {string} file
 * @param {Buffer} [buffer]
 * @param {{maxDecodedBytes?: number, [key: string]: any}} [options]
 */
async function readHeaderOnly(file, buffer = fs.readFileSync(file), options = /** @type {any} */ ({})) {
  requireZstd();
  const { frames } = scanZstdFrames(buffer);
  if (frames.length === 0) throw new Error('文件里没有完整的 zstd 帧');
  const first = frames[0];
  const cap = Math.min(options.maxDecodedBytes ?? DEFAULT_MAX_DECODED_BYTES, HEADER_MAX_DECODED_BYTES);
  // A shallow scan decodes only the first frame, but that frame can still be a
  // compressed bomb. Reject from its declared size before inflating, and bound
  // the output as well in case the header lies or omits the size.
  if (first.contentSize !== null && first.contentSize > cap) {
    throw new Error(`解压后的会话头超过 ${cap} 字节上限，已停止读取`);
  }
  const text = (await zstdDecompressAsync(
    buffer.subarray(first.start, first.end),
    { maxOutputLength: Math.max(1, cap) },
  )).toString('utf8');
  const line = text.split('\n')[0];
  const header = JSON.parse(line);
  return { header, headerLine: line, frames: frames.length, physicalBytes: buffer.length };
}

/**
 * Enumerate every canonical session artifact under a DSH sessions directory.
 *
 * @param {string} sessionsDir
 * @returns {Array<{id: string, bucket: string, workspace: string, dir: string,
 *   file: string, version: number, physicalBytes: number, modifiedAt: string}>}
 */
export function findSessionLogs(sessionsDir) {
  let buckets;
  try {
    buckets = fs.readdirSync(sessionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const logs = [];
  for (const bucket of buckets) {
    const workspace = resolveWorkspacePath(decodeWorkspaceBucket(bucket));
    let children;
    try {
      children = fs.readdirSync(path.join(sessionsDir, bucket), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      continue;
    }
    for (const child of children) {
      let files;
      try {
        files = fs.readdirSync(path.join(sessionsDir, bucket, child));
      } catch {
        continue;
      }
      let best = null;
      for (const name of files) {
        const match = LOG_NAME_RE.exec(name);
        if (match === null) continue;
        const version = match[1] === undefined ? 0 : Number(match[1]);
        if (best === null || version > best.version) best = { name, version };
      }
      if (best === null) continue;
      const file = path.join(sessionsDir, bucket, child, best.name);
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      logs.push({
        id: child,
        bucket,
        workspace,
        dir: path.join(sessionsDir, bucket, child),
        file,
        version: best.version,
        physicalBytes: stat.size,
        mtimeMs: stat.mtimeMs,
        modifiedAt: stat.mtime.toISOString(),
      });
    }
  }
  logs.sort((left, right) => right.modifiedAt.localeCompare(left.modifiedAt));
  return logs;
}

/**
 * Read one artifact: header, raw rows and expanded events.
 *
 * `fingerprint: true` also returns a content hash for optimistic concurrency:
 * the repair path refuses to write back when the artifact changed after this
 * read, because DSH may still be appending to it.
 *
 * @param {string} file
 * @param {{maxDecodedBytes?: number, fingerprint?: boolean, [key: string]: any}} [options]
 */
export async function readSessionLog(file, options = /** @type {any} */ ({})) {
  const before = fs.statSync(file);
  const buffer = fs.readFileSync(file);
  const after = fs.statSync(file);
  const { text, frames, tornStart, damagedStart } = await decodeZstdLog(buffer, options);
  const { header, headerLine, rows, rawRows } = parseSessionLog(text);
  /** @type {any} */
  const log = {
    file,
    physicalBytes: buffer.length,
    logicalBytes: Buffer.byteLength(text, 'utf8'),
    frameCount: frames.length,
    tornStart,
    damagedStart,
    header,
    headerLine,
    rows,
    rawRows,
    events: rows.map(expandRow),
    // Exact pre-repair bytes for an in-memory rollback when backup:false.
    rawBuffer: buffer,
    mtimeMs: after.mtimeMs,
    // A write that raced this read means the decoded snapshot may be torn; a
    // repair must not plan against it.
    modifiedDuringRead: before.size !== buffer.length
      || after.size !== buffer.length
      || before.mtimeMs !== after.mtimeMs,
  };
  if (options.fingerprint === true) {
    log.fingerprint = {
      mtimeMs: after.mtimeMs,
      size: after.size,
      hash: createHash('sha256').update(buffer).digest('hex'),
    };
  }
  return log;
}

// ---- validation ----------------------------------------------------------

/** @type {any} */
let validatorCache;
let validatorNote = '尚未探测 DSH 校验器';

/**
 * Resolve the installed DSH validator once.
 *
 * `DSH_INSTALL_DIR` names the running CLI package; resolving the two sibling
 * packages from there uses the reader's own rules. The import fails cleanly
 * outside DSH (plain `node --test`, future layouts), and every caller falls back
 * to {@link validateSessionEvents}.
 *
 * @returns {Promise<null | {ok: boolean, known: Set<string>,
 *   validate: Function, closers: Function, encodeSeqRanges: Function}>}
 */
export async function resolveDshValidator() {
  if (validatorCache !== undefined) return validatorCache;
  validatorCache = null;
  try {
    const install = String(process.env.DSH_INSTALL_DIR ?? '').trim();
    if (install === '') {
      validatorNote = '未设置 DSH_INSTALL_DIR，使用本地生命周期回放';
      return validatorCache;
    }
    const requireFromDsh = createRequire(path.join(install, 'package.json'));
    const sessionUrl = pathToFileURL(requireFromDsh.resolve('@deepseek-ai/dsh-session')).href;
    const formatUrl = pathToFileURL(requireFromDsh.resolve('@deepseek-ai/dsh-session-format-v3-to-v4')).href;
    const session = await import(sessionUrl);
    const format = await import(formatUrl);
    if (typeof format.restoreReleasedV4Artifact !== 'function') {
      validatorNote = 'DSH 包缺少 restoreReleasedV4Artifact，使用本地校验器';
      return validatorCache;
    }
    if (!(session.KNOWN_SESSION_EVENT_TYPES instanceof Set)) {
      validatorNote = 'DSH 包缺少 KNOWN_SESSION_EVENT_TYPES，使用本地校验器';
      return validatorCache;
    }
    validatorCache = {
      ok: true,
      known: session.KNOWN_SESSION_EVENT_TYPES,
      validate: format.restoreReleasedV4Artifact,
      closers: typeof session.interruptedTurnClosers === 'function' ? session.interruptedTurnClosers : null,
      encodeSeqRanges: typeof session.encodeSeqRanges === 'function' ? session.encodeSeqRanges : encodeSeqRanges,
    };
    validatorNote = '使用 DSH 安装包内置校验器';
  } catch (error) {
    validatorCache = null;
    validatorNote = `DSH 校验器不可用：${String(errorMessage(error))}（使用本地校验器）`;
  }
  return validatorCache;
}

/** Diagnostic snapshot of the validator actually used. */
export function dshValidatorStatus() {
  return {
    available: validatorCache?.ok === true,
    source: validatorCache?.ok === true ? 'dsh' : 'local',
    note: validatorNote,
  };
}

/** Reset the resolved-validator cache (tests). */
export function resetDshValidatorCache() {
  validatorCache = undefined;
  validatorNote = '尚未探测 DSH 校验器';
}

/** Header without the physical `type: "session"` marker that logical V4 rejects. @param {any} header */
function logicalHeader(header) {
  if (header === null || typeof header !== 'object') return header;
  const { type: _type, ...rest } = header;
  return rest;
}

/**
 * Inherited cut for a seeded artifact: the seq of its final inherited
 * `session/end-seed` marker. Unseeded artifacts always use 0.
 * @param {any} header @param {any} events
 */
function inheritedCut(header, events) {
  if (header?.isSeeded !== true) return 0;
  let cut = 0;
  /** @type {any[]} */ (events).forEach((event, index) => {
    if (event?.type === 'session/end-seed' && event.data?.inherited === true) cut = index;
  });
  return cut;
}

/**
 * Validate one candidate artifact.
 *
 * @returns {Promise<{ok: boolean, error?: string, index?: number, source: string}>}
 * @param {any} header
 * @param {any} events
 * @param {any} [validator]
 */
export async function validateSessionArtifact(header, events, validator = null) {
  const resolved = validator ?? await resolveDshValidator();
  if (resolved !== null && resolved?.ok === true) {
    try {
      resolved.validate({
        header: logicalHeader(header),
        inheritedEventCount: inheritedCut(header, events),
        events,
      }, resolved.known);
      return { ok: true, source: 'dsh' };
    } catch (error) {
      return { ok: false, error: String(errorMessage(error)), source: 'dsh' };
    }
  }
  const local = validateSessionEvents(header, events);
  return { ...local, source: 'local' };
}

/**
 * Local lifecycle replay: the invariants the DSH reader checks in order.
 *
 * It intentionally covers the structural class this repair can fix (dense
 * sequence, turn/step ownership, surface binding, tool lifecycle) and leaves
 * provider-level payload checks to the installed validator.
 *
 * @param {any} header
 * @param {any[]} events
 * @returns {{ok: boolean, error?: string, index?: number}}
 * @param {any} header
 * @param {any} events
 */
export function validateSessionEvents(header, events) {
  if (header?.version !== SESSION_LOG_VERSION) {
    return { ok: false, error: `不支持的会话格式版本 v${String(header?.version)}` };
  }
  let turn = null;
  let step = null;
  let nextTurn = 1;
  let nextStep = 1;
  const tools = new Map();
  const surface = [];
  let protectedHead;

  /** @param {any} index @param {any} message */
  const fail = (index, message) => ({ ok: false, error: message, index });

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (event === null || typeof event !== 'object' || typeof event.type !== 'string') {
      return fail(index, '事件不是对象或缺少 type');
    }
    if (event.seq !== index) {
      return fail(index, `事件序号不连续：第 ${index} 个事件的 seq=${String(event.seq)}`);
    }
    const data = event.data;
    if (!STEP_EVENT_TYPES.has(event.type) && !SURFACE_TYPES.has(event.type)
      && !['turn/start', 'turn/end', 'step/start', 'step/end', 'tool/call', 'request/header', 'request/context'].includes(event.type)) {
      continue;
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      return fail(index, `${event.type} 的 data 必须是对象`);
    }
    if (STEP_EVENT_TYPES.has(event.type)) {
      if (turn === null || step === null || data.turn !== turn || data.step !== step) {
        return fail(index, `${event.type} 不属于当前打开回合/步骤（open turn=${String(turn)} step=${String(step)}；事件 turn=${String(data.turn)} step=${String(data.step)}）`);
      }
    }
    if (SURFACE_TYPES.has(event.type)) {
      const operation = event.surfaceOp;
      if (operation === 'append') {
        if (event.type === 'system/message' && surface.length > 0 && protectedHead === undefined) {
          return fail(index, 'system/message 需要受保护的首个 surface 节点');
        }
        if (event.type === 'system/message' && surface.length === 0) protectedHead = event.seq;
        surface.push(event.seq);
      } else if (operation !== null && typeof operation === 'object' && operation.op === 'replace') {
        const startSeq = operation.startSeq;
        const endSeq = operation.endSeq;
        if (!isSeq(startSeq) || !isSeq(endSeq) || startSeq >= event.seq || endSeq >= event.seq || endSeq < startSeq) {
          return fail(index, `${event.type} 的 replace 区间非法`);
        }
        const first = surface.indexOf(startSeq);
        const last = surface.indexOf(endSeq);
        if (first < 0 || last < first) return fail(index, `${event.type} 的 replace 区间不在当前 surface 上`);
        const removed = surface.slice(first, last + 1);
        const sources = Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : [];
        if (removed.some((seq) => !sources.includes(seq))) {
          return fail(index, 'replace 的 sourceEventSeqs 未覆盖被遮蔽的节点');
        }
        surface.splice(first, removed.length, event.seq);
      } else {
        return fail(index, `${event.type} 缺少合法的 surfaceOp`);
      }
    }
    switch (event.type) {
      case 'turn/start':
        if (turn !== null || data.turn !== nextTurn) {
          return fail(index, `turn/start 未打开预期回合（期望 ${nextTurn}，当前 open=${String(turn)}）`);
        }
        turn = nextTurn;
        step = null;
        nextStep = 1;
        tools.clear();
        break;
      case 'turn/end':
        if (turn === null || data.turn !== turn || step !== null) {
          return fail(index, 'turn/end 与当前打开回合不匹配，或仍有步骤未关闭');
        }
        if (tools.size !== 0) return fail(index, `turn/end 前仍有未完成的工具调用 ${[...tools.keys()][0]}`);
        turn = null;
        nextTurn += 1;
        break;
      case 'step/start':
        if (turn === null || data.turn !== turn || step !== null || data.step !== nextStep) {
          return fail(index, `step/start 与当前回合/下一步骤不匹配（期望 step ${nextStep}）`);
        }
        step = nextStep;
        break;
      case 'step/end':
        if (turn === null || step === null || data.turn !== turn || data.step !== step) {
          return fail(index, 'step/end 与当前打开步骤不匹配');
        }
        if (tools.size !== 0) return fail(index, `step/end 前仍有未完成的工具调用 ${[...tools.keys()][0]}`);
        step = null;
        nextStep += 1;
        break;
      case 'assistant/message': {
        if (event.surfaceOp === 'append' && (turn === null || step === null || data.turn !== turn || data.step !== step)) {
          return fail(index, 'assistant/message 不属于当前步骤');
        }
        const content = Array.isArray(data.message?.content) ? data.message.content : [];
        for (const block of /** @type {any[]} */ (content)) {
          if (block?.type === 'tool-call' && typeof block.id === 'string') {
            tools.set(block.id, { name: block.name, started: false });
          }
        }
        break;
      }
      case 'tool/call': {
        if (turn === null || step === null || data.turn !== turn || data.step !== step) {
          return fail(index, 'tool/call 不属于当前步骤');
        }
        const pending = tools.get(data.callId);
        if (pending !== undefined) pending.started = true;
        break;
      }
      case 'tool/result': {
        if (event.surfaceOp !== 'append') {
          if (turn === null) return fail(index, 'tool/result 不在打开的回合内');
          break;
        }
        if (turn === null || step === null || data.turn !== turn || data.step !== step) {
          return fail(index, 'tool/result 不属于当前步骤');
        }
        const callId = data.message?.toolCallId;
        if (typeof callId === 'string') tools.delete(callId);
        break;
      }
      case 'request/header':
      case 'request/context':
        if (turn === null) return fail(index, `${event.type} 不在打开的回合内`);
        break;
      default:
        break;
    }
  }
  return { ok: true };
}

/**
 * The role each message event type must carry, per the persistence reader.
 * `user/message` keeps the message in `data`; the other four wrap it in
 * `data.message`.
 */
/** @type {Record<string, string>} */
const MESSAGE_ROLE_BY_TYPE = {
  'system/message': 'system',
  'developer/message': 'developer',
  'user/message': 'user',
  'assistant/message': 'assistant',
  'tool/result': 'tool',
};

/**
 * Message-identity rules the persistence layer applies when it opens a log.
 *
 * These are deliberately separate from {@link validateSessionEvents}: the
 * format converter (`restoreReleasedV4Artifact`) and the lifecycle replay both
 * accept a message without an `id`, while the reader refuses the whole
 * conversation with "lacks an identified message". Scanning with only those two
 * validators therefore reports "正常" for exactly this damage.
 *
 * @returns {string|null} a description of the first broken rule, or null
 * @param {any} event
 */
export function messageShapeError(event) {
  if (event?.type === undefined || MESSAGE_ROLE_BY_TYPE[event.type] === undefined) return null;
  const record = event.data !== null && typeof event.data === 'object' ? event.data : undefined;
  const message = event.type === 'user/message' ? record : record?.message;
  if (message === null || typeof message !== 'object') return '消息不是对象';
  if (typeof message.id !== 'string' || message.id === '') {
    return '缺少消息 id（打开会话时会被拒绝：lacks an identified message）';
  }
  const expectedRole = MESSAGE_ROLE_BY_TYPE[event.type];
  if (message.role !== expectedRole) {
    return `消息 role 应为 "${expectedRole}"，实际是 ${JSON.stringify(message.role)}`;
  }
  const source = message.source;
  if (source === null || typeof source !== 'object' || typeof source.kind !== 'string' || source.kind === '') {
    return '消息 source.kind 缺失';
  }
  if (!Array.isArray(message.content)) return '消息 content 不是数组';
  if (event.type === 'system/message') {
    if (source.kind !== 'system-prompt') return 'system/message 的 source.kind 必须是 system-prompt';
    return null;
  }
  if (event.type === 'assistant/message') {
    if (source.kind !== 'model') return 'assistant/message 的 source.kind 必须是 model';
    if (typeof source.provider !== 'string' || source.provider === ''
      || typeof source.model !== 'string' || source.model === '') {
      return 'assistant/message 的 source 缺 provider/model';
    }
    return null;
  }
  if (event.type === 'tool/result') {
    if (source.kind !== 'tool' || typeof source.callId !== 'string' || source.callId === '') {
      return 'tool/result 的 source 缺 callId';
    }
    if (message.toolCallId !== source.callId) return 'tool/result 的 toolCallId 与 source.callId 不一致';
  }
  return null;
}

/**
 * Validate the message identity of every event.
 *
 * @returns {{ok: boolean, error?: string, index?: number}}
 * @param {any} events
 */
export function validateMessageShapes(events) {
  for (let index = 0; index < events.length; index += 1) {
    const error = messageShapeError(events[index]);
    if (error !== null) {
      return { ok: false, error: `第 ${index} 个事件（${String(events[index]?.type)}）：${error}`, index };
    }
  }
  return { ok: true };
}

/**
 * Index of the first structurally invalid event.
 *
 * The installed validator does not report coordinates, so a local replay
 * supplies the hint and is checked against the real rules: when the two
 * disagree the boundary is found by prefix bisection on the real validator.
 *
 * @returns {Promise<number|null>} null when the artifact validates
 * @param {any} header
 * @param {any} events
 * @param {any} validator
 * @param {any} firstFailure
 */
async function locateFirstBadIndex(header, events, validator, firstFailure) {
  if (firstFailure?.index !== undefined) return firstFailure.index;
  if (validator === null || validator?.ok !== true) return null;
  const local = validateSessionEvents(header, events);
  if (!local.ok && local.index !== undefined) return local.index;

  /** @param {any} length */
  const validatePrefix = async (length) => {
    if (header?.isSeeded === true && inheritedCut(header, events) >= length) return { ok: false };
    return validateSessionArtifact(header, events.slice(0, length), validator);
  };
  let low = 0;
  let high = events.length;
  const full = await validatePrefix(high);
  if (full.ok) return null;
  const empty = await validatePrefix(0);
  if (!empty.ok) return 0;
  while (low + 1 < high) {
    const mid = (low + high) >> 1;
    const result = await validatePrefix(mid);
    if (result.ok) low = mid; else high = mid;
  }
  return low;
}

// ---- repair planning -----------------------------------------------------

/**
 * Re-admit every orphaned ai-for-memory `developer/message` as the equivalent
 * `user/message` notice in one replay.
 *
 * The 0.1.x line wrote request anchors / clear notes as `developer/message`,
 * which V4 only admits inside an open step. The current line already writes
 * `user/message` notices, so those events are stale carriers, not real harness
 * developer updates: keeping their text as tagged user notices preserves the
 * history while satisfying the format. A long-lived conversation can hold many
 * of them, and fixing only the first would just move the failure down the log.
 *
 * @returns {Map<number, any>} reclassified event by index
 * @param {any} events
 */
function salvageNotices(events) {
  const edits = new Map();
  let turn = null;
  let step = null;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    switch (event?.type) {
      case 'turn/start':
        turn = event.data?.turn ?? null;
        step = null;
        break;
      case 'turn/end':
        turn = null;
        step = null;
        break;
      case 'step/start':
        step = event.data?.step ?? null;
        break;
      case 'step/end':
        step = null;
        break;
      default:
        break;
    }
    if (event?.type !== 'developer/message') continue;
    const data = event.data;
    if (turn !== null && step !== null && data?.turn === turn && data?.step === step) continue;
    const salvaged = salvageNotice(events, index);
    if (salvaged !== null) edits.set(index, salvaged);
  }
  return edits;
}

/**
 * Convert one legacy ai-for-memory developer notice into the equivalent
 * `user/message` notice, or return null when the event is not such a notice.
 * @param {any} events @param {any} index
 */
function salvageNotice(events, index) {
  const event = events[index];
  if (!event || event.type !== 'developer/message') return null;
  const message = event.data?.message;
  if (message === null || typeof message !== 'object') return null;
  const source = message.source;
  if (source === null || typeof source !== 'object' || source.kind !== 'ai-for-memory') return null;
  const content = Array.isArray(message.content) ? message.content : null;
  if (content === null || content.length === 0) return null;
  if (!/** @type {any[]} */ (content).every((block) => block && block.type === 'text' && typeof block.text === 'string')) return null;
  return {
    type: 'user/message',
    seq: event.seq,
    time: event.time,
    surfaceOp: 'append',
    data: {
      id: typeof message.id === 'string' && message.id !== '' ? message.id : randomUUID(),
      role: 'user',
      content,
      source: {
        ...source,
        form: typeof source.form === 'string' && source.form !== '' ? source.form : 'notice',
        summary: typeof source.summary === 'string' && source.summary !== '' ? source.summary : '开发者便条',
      },
    },
  };
}

/**
 * Rebuild one message event with the identity fields the reader requires.
 *
 * Only `id` and `role` are invented; source and content are left exactly as
 * written, and an event that is still invalid afterwards is returned as null so
 * the planner falls back to another strategy instead of fabricating a message.
 * @param {any} event
 */
function withMessageIdentity(event) {
  const type = event?.type;
  const role = MESSAGE_ROLE_BY_TYPE[type];
  if (role === undefined) return null;
  const data = event.data !== null && typeof event.data === 'object' ? event.data : undefined;
  if (data === undefined) return null;
  const original = type === 'user/message' ? data : data.message;
  if (original === null || typeof original !== 'object') return null;
  const message = { ...original };
  let changed = false;
  if (typeof message.id !== 'string' || message.id === '') {
    message.id = randomUUID();
    changed = true;
  }
  if (message.role !== role) {
    message.role = role;
    changed = true;
  }
  if (!changed) return null;
  const next = { ...event, data: type === 'user/message' ? message : { ...data, message } };
  return messageShapeError(next) === null ? next : null;
}

/**
 * Every message event whose identity can be filled in without touching content.
 *
 * @returns {Map<number, any>} fixed event by index
 * @param {any} events
 */
function identityEdits(events) {
  const edits = new Map();
  for (let index = 0; index < events.length; index += 1) {
    const fixed = withMessageIdentity(events[index]);
    if (fixed !== null) edits.set(index, fixed);
  }
  return edits;
}

/** Replay enough state to synthesize a valid tail. @param {any} events */
function tailState(events) {
  let turn = null;
  let step = null;
  const pending = new Set();
  let lastClosed = 0;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    switch (event?.type) {
      case 'turn/start':
        turn = event.data?.turn ?? turn;
        step = null;
        pending.clear();
        break;
      case 'turn/end':
        turn = null;
        step = null;
        pending.clear();
        break;
      case 'step/start':
        step = event.data?.step ?? step;
        pending.clear();
        break;
      case 'step/end':
        step = null;
        pending.clear();
        break;
      case 'assistant/message': {
        const content = Array.isArray(event.data?.message?.content) ? event.data.message.content : [];
        for (const block of /** @type {any[]} */ (content)) {
          if (block?.type === 'tool-call' && typeof block.id === 'string') pending.add(block.id);
        }
        break;
      }
      case 'tool/result': {
        const callId = event.data?.message?.toolCallId;
        if (typeof callId === 'string') pending.delete(callId);
        break;
      }
      default:
        break;
    }
    if (turn === null && step === null) lastClosed = index + 1;
  }
  const last = events.at(-1);
  return { turn, step, pending, lastClosed, lastSeq: last?.seq ?? -1, lastTime: last?.time ?? Date.now() };
}

/** Synthetic closers when the installed DSH helpers are unavailable. @param {any} events */
function fallbackTailClosers(events) {
  const state = tailState(events);
  if (state.turn === null && state.step === null) return [];
  if (state.pending.size > 0) return null;
  const closers = [];
  let seq = state.lastSeq + 1;
  if (state.step !== null && state.turn !== null) {
    closers.push({ type: 'step/end', seq, time: state.lastTime, data: { turn: state.turn, step: state.step } });
    seq += 1;
  }
  if (state.turn !== null) {
    closers.push({ type: 'turn/end', seq, time: state.lastTime, data: { turn: state.turn, reason: { kind: 'interrupted' } } });
  }
  return closers;
}

/** Tail closers from DSH itself when available, else the local equivalent. @param {any} events @param {any} validator */
function tailClosers(events, validator) {
  if (events.length === 0) return [];
  if (validator?.closers) {
    try {
      return validator.closers(events);
    } catch {
      return null;
    }
  }
  return fallbackTailClosers(events);
}

/**
 * Build a repaired event list for the first invalid event.
 *
 * @returns {Promise<null | {strategy: 'identity'|'salvage'|'truncate', events: any[],
 *   edits: Map<number, object>, closers: object[], dropped: number, keep?: number, [key: string]: any}>}
 * @param {any} header
 * @param {any} events
 * @param {any} badIndex
 * @param {any} strategy
 * @param {any} validator
 */
async function buildPlan(header, events, badIndex, strategy, validator) {
  // Cheapest fix first: a message that only lacks its identity is repaired in
  // place, so no event is dropped and no text changes.
  if (strategy === 'auto' || strategy === 'identity') {
    const edits = identityEdits(events);
    if (edits.size > 0) {
      const candidate = events.slice();
      for (const [index, event] of edits) candidate[index] = event;
      const structural = await validateSessionArtifact(header, candidate, validator);
      if (structural.ok && validateMessageShapes(candidate).ok) {
        return {
          strategy: 'identity', events: candidate, keep: events.length,
          edits, closers: [], dropped: 0,
        };
      }
    }
    if (strategy === 'identity') return null;
  }

  if (strategy === 'auto' || strategy === 'salvage') {
    const edits = salvageNotices(events);
    if (edits.size > 0) {
      const candidate = events.slice();
      for (const [index, event] of edits) candidate[index] = event;
      const validation = await validateSessionArtifact(header, candidate, validator);
      if (validation.ok) {
        return {
          strategy: 'salvage', events: candidate, keep: events.length,
          edits, closers: [], dropped: 0,
        };
      }
    }
    if (strategy === 'salvage') return null;
  }

  let cut = badIndex;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // A zero cut would "repair" by deleting every event and writing only
    // closers; that is data loss, not a recovery plan.
    if (cut <= 0) return null;
    const prefix = events.slice(0, cut);
    // The surviving prefix can itself contain messages without ids. Apply the
    // same identity edits before validation; otherwise a log with a gap and a
    // missing id plans "truncate" but can never pass the post-write shape check.
    const prefixEdits = identityEdits(prefix);
    const repairedPrefix = prefix.slice();
    for (const [index, event] of prefixEdits) repairedPrefix[index] = event;
    const closers = tailClosers(repairedPrefix, validator);
    if (closers !== null) {
      const candidate = repairedPrefix.concat(closers);
      const validation = await validateSessionArtifact(header, candidate, validator);
      if (validation.ok && validateMessageShapes(candidate).ok) {
        return {
          strategy: 'truncate',
          events: candidate,
          keep: cut,
          edits: prefixEdits,
          closers,
          dropped: Math.max(0, events.length - candidate.length),
        };
      }
    }
    const state = tailState(prefix);
    if (state.lastClosed <= 0 || state.lastClosed >= cut) return null;
    cut = state.lastClosed;
  }
  return null;
}

// ---- writing -------------------------------------------------------------

function timestampSlug() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/** Copy the artifact next to itself; DSH ignores generations with other suffixes. @param {any} file */
function backupFile(file) {
  const backup = `${file}.bak-${timestampSlug()}`;
  const mode = fs.statSync(file).mode & 0o777;
  fs.copyFileSync(file, backup);
  // copyFileSync creates the destination with the process umask, not the source
  // mode; without this a 0600 conversation log gets a world-readable backup.
  if (process.platform !== 'win32') fs.chmodSync(backup, mode);
  return backup;
}

/** Write bytes to a temp file in the same directory and atomically replace. @param {any} file @param {any} buffer @param {any} [expected] */
function replaceAtomically(file, buffer, expected) {
  const mode = fs.statSync(file).mode & 0o777;
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  let handle;
  try {
    handle = fs.openSync(temp, 'w', mode);
    fs.writeSync(handle, buffer, 0, buffer.length, 0);
    // The open mode is masked by umask; set the exact original bits before the
    // rename publishes this inode as the conversation log.
    if (process.platform !== 'win32') fs.fchmodSync(handle, mode);
    fs.fsyncSync(handle);
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
  try {
    // Re-check after the temp write but immediately before the rename. This
    // still is not a filesystem transaction, but it removes the decoding/write
    // window between planning and publish.
    if (expected && !snapshotMatches(file, expected)) {
      try { fs.unlinkSync(temp); } catch { /* ignore */ }
      /** @type {Error & {conflict?: boolean}} */
      const conflict = new Error('会话日志在写回前被追加或替换，已放弃写回');
      conflict.conflict = true;
      throw conflict;
    }
    fs.renameSync(temp, file);
  } catch (error) {
    try {
      fs.unlinkSync(temp);
    } catch {
      // best effort
    }
    throw error;
  }
}

// ---- public operations ---------------------------------------------------

/** Encode header + rows as checksummed frames, 200 rows per frame. @param {any} headerLine @param {any[]} lines */
function encodeArtifact(headerLine, lines) {
  const chunks = [`${headerLine}\n`];
  const batchSize = 200;
  for (let start = 0; start < lines.length; start += batchSize) {
    chunks.push(lines.slice(start, start + batchSize).map((line) => `${line}\n`).join(''));
  }
  return encodeZstdLog(chunks);
}

/** True when the artifact still is byte-for-byte the snapshot we read. @param {any} file @param {any} snapshot */
function snapshotMatches(file, snapshot) {
  if (!snapshot) return false;
  let stat;
  let buffer;
  try {
    stat = fs.statSync(file);
    if (stat.size !== snapshot.size || stat.mtimeMs !== snapshot.mtimeMs) return false;
    buffer = fs.readFileSync(file);
  } catch {
    return false;
  }
  return createHash('sha256').update(buffer).digest('hex') === snapshot.hash;
}

/**
 * The artifact changed under us. Never write and never restore the backup over
 * it: the newer bytes are the live conversation, our plan is stale.
 * @returns {any}
 * @param {any} file
 * @param {any} log
 * @param {any} before
 * @param {any} stage
 */
function conflictReport(file, log, before, stage) {
  return {
    ok: false,
    repaired: false,
    valid: false,
    conflict: true,
    file,
    session: log?.header?.id ?? '',
    before,
    strategy: null,
    validator: 'local',
    error: `会话日志在${stage}后被追加、替换或删除（对话可能仍在生成，或另一个 DSH 进程正在写）。`
      + '已放弃写回，磁盘上的文件未被改动；请等该对话结束后重试。',
  };
}

/**
 * Replace an artifact, then read back and validate the written bytes.
 *
 * `expected` is the fingerprint from the planning read. The check runs again
 * immediately before the rename, which closes the window between planning and
 * writing; without it a concurrent append is silently overwritten.
 * @param {any} file @param {any} buffer @param {any} validator @param {any} expected
 */
async function publishArtifact(file, buffer, validator, expected) {
  if (!snapshotMatches(file, expected)) {
    return {
      ok: false,
      conflict: true,
      error: '会话日志在读取后已被追加或替换，已放弃写回；磁盘上的文件未被改动。',
    };
  }
  try {
    replaceAtomically(file, buffer, expected);
  } catch (error) {
    if (/** @type {any} */ (error)?.conflict === true) {
      return { ok: false, conflict: true, error: String(errorMessage(error)) };
    }
    throw error;
  }
  const written = await readSessionLog(file);
  const verified = await validateSessionArtifact(written.header, written.events, validator);
  if (!verified.ok) return { ok: false, error: verified.error };
  // Reading back must also prove the message identities: a plan can drop an
  // `id` (truncation re-encodes rows), and the format check would not catch it.
  const shapes = validateMessageShapes(written.events);
  if (!shapes.ok) return { ok: false, error: shapes.error };
  return { ok: true, written };
}

/**
 * Roll back a failed publish. Never overwrite bytes that changed after our
 * write (a concurrent DSH append must win); use the backup when available, or
 * the in-memory pre-repair bytes when `backup:false`.
 *
 * @param {string} file
 * @param {Buffer} writtenBuffer
 * @param {Buffer|null} originalBuffer
 * @param {string} backupPath
 * @returns {boolean}
 */
function restoreAfterFailedPublish(file, writtenBuffer, originalBuffer, backupPath) {
  try {
    const current = fs.readFileSync(file);
    if (!current.equals(writtenBuffer)) return false;
    let source = originalBuffer;
    if (backupPath !== '') source = fs.readFileSync(backupPath);
    if (!Buffer.isBuffer(source)) return false;
    replaceAtomically(file, source);
    return true;
  } catch {
    return false;
  }
}

/**
 * Repair one artifact, or re-frame a valid one to reclaim physical size.
 *
 * @param {string} file
 * @param {{strategy?: 'auto'|'identity'|'salvage'|'truncate', apply?: boolean,
 *   backup?: boolean, compact?: boolean, maxDecodedBytes?: number,
 *   _beforeWrite?: (file: string) => void|Promise<void>, [key: string]: any}} [options]
 *   `_beforeWrite` is a test-only hook used to inject a concurrent append
 *   between the planning read and the write.
 */
export async function repairSessionLog(file, options = /** @type {any} */ ({})) {
  const absolute = path.resolve(file);
  const strategy = options.strategy ?? 'auto';
  if (!['auto', 'identity', 'salvage', 'truncate'].includes(strategy)) {
    throw new Error(`未知修复策略：${String(strategy)}`);
  }
  if (!fs.existsSync(absolute)) throw new Error(`会话日志不存在：${absolute}`);
  assertPlainLogFile(absolute);
  const log = /** @type {any} */ (await readSessionLog(absolute, {
    maxDecodedBytes: options.maxDecodedBytes,
    fingerprint: true,
  }));
  const validator = await resolveDshValidator();
  const before = {
    physicalBytes: log.physicalBytes,
    logicalBytes: log.logicalBytes,
    events: log.events.length,
    frames: log.frameCount,
  };
  if (log.modifiedDuringRead) return conflictReport(absolute, log, before, '读取');
  // The v4 artifact is a private, reverse-engineered layout. A newer DSH may
  // write v5 with different event shapes; rewriting it with v4 rules would
  // corrupt a healthy conversation, so refuse before any planning happens.
  if (log.header.version !== SESSION_LOG_VERSION) {
    return {
      ok: false,
      file: absolute,
      session: log.header.id,
      version: log.header.version,
      before,
      error: `会话日志格式已变为 v${String(log.header.version)}，本插件只处理 v${SESSION_LOG_VERSION}；`
        + '这套格式是逆向实现的，需要升级插件后再修（未写入任何文件）',
    };
  }
  if (typeof options._beforeWrite === 'function') await options._beforeWrite(absolute);
  const first = await validateSessionArtifact(log.header, log.events, validator);
  // The format validator cannot see message identity, so check it separately:
  // a log it accepts can still be refused by the reader when a message has no
  // `id`. Without this pass the scan reports such a log as "正常".
  const shapes = validateMessageShapes(log.events);
  const valid = first.ok && shapes.ok;
  if (valid && options.compact !== true) {
    return {
      ok: true,
      repaired: false,
      valid: true,
      file: absolute,
      session: log.header.id,
      before,
      after: before,
      validator: first.source,
      message: '这份会话日志结构有效，不需要修复。',
    };
  }

  // A valid log can still be physically wasteful: DSH appends one frame per
  // write batch, so a long conversation ends up with tens of thousands of tiny
  // frames. Re-encoding the same rows in larger batches never changes an event.
  if (valid && options.compact === true) {
    const buffer = encodeArtifact(log.headerLine, log.rawRows);
    const frames = Math.ceil(log.rawRows.length / 200) + 1;
    const compact = {
      ok: true,
      repaired: false,
      valid: true,
      file: absolute,
      session: log.header.id,
      strategy: 'compact',
      before,
      after: { ...before, physicalBytes: buffer.length, frames },
      dryRun: options.apply !== true,
      validator: first.source,
      backupPath: '',
      message: '',
    };
    if (buffer.length >= before.physicalBytes) {
      compact.message = `这份日志已经是紧凑布局（${formatBytes(before.physicalBytes)}，${before.frames} 个帧），不需要重排。`;
      return compact;
    }
    if (options.apply !== true) {
      compact.message = `可重排：事件不变，物理 ${formatBytes(before.physicalBytes)} → ${formatBytes(buffer.length)}（帧 ${before.frames} → ${frames}）。`;
      return compact;
    }
    // Check before the backup: a backup of newer bytes must not exist, and a
    // changed file must not be replaced by a stale plan.
    if (!snapshotMatches(absolute, log.fingerprint)) {
      return conflictReport(absolute, log, before, '读取');
    }
    const backupPath = options.backup === false ? '' : backupFile(absolute);
    const published = await publishArtifact(absolute, buffer, validator, log.fingerprint);
    if (!published.ok) {
      if (published.conflict === true) {
        return {
          ...compact,
          ok: false,
          valid: false,
          conflict: true,
          dryRun: false,
          backupPath,
          error: published.error,
        };
      }
      const restored = restoreAfterFailedPublish(absolute, buffer, log.rawBuffer, backupPath);
      return {
        ...compact,
        ok: false,
        valid: false,
        repaired: false,
        dryRun: false,
        backupPath,
        error: restored
          ? `写回后复验失败，已还原原文件：${published.error}`
          : `写回后复验失败，未能自动还原原文件（backup:false 或文件已被并发写入）：${published.error}`,
      };
    }
    const written = published.written;
    return {
      ...compact,
      repaired: true,
      dryRun: false,
      backupPath,
      after: {
        physicalBytes: written.physicalBytes,
        logicalBytes: written.logicalBytes,
        events: written.events.length,
        frames: written.frameCount,
      },
      message: `已重排：事件未改，物理 ${formatBytes(before.physicalBytes)} → ${formatBytes(written.physicalBytes)}`
        + `（帧 ${before.frames} → ${written.frameCount}）。原文件已备份。`,
    };
  }

  const problem = first.ok ? shapes.error : first.error;
  const badIndex = first.ok
    ? shapes.index
    : await locateFirstBadIndex(log.header, log.events, validator, first);
  if (badIndex === null) {
    return {
      ok: false,
      repaired: false,
      valid: false,
      file: absolute,
      session: log.header.id,
      before,
      validator: first.source,
      error: `无法定位损坏事件：${problem}`,
    };
  }

  const plan = await buildPlan(log.header, log.events, badIndex, strategy, validator);
  if (plan === null) {
    return {
      ok: false,
      repaired: false,
      valid: false,
      file: absolute,
      session: log.header.id,
      before,
      validator: first.source,
      error: `第 ${badIndex} 个事件损坏（${problem}），但没有找到能通过校验的修复方案`,
      badIndex,
    };
  }

  const encodeSeqs = /** @type {any} */ (validator?.encodeSeqRanges ?? encodeSeqRanges);
  const rowFor = (/** @type {any} */ event) => encodeRow(event, encodeSeqs);
  const lines = [];
  const keep = typeof plan.keep === 'number' && Number.isInteger(plan.keep) ? plan.keep : plan.events.length;
  for (let index = 0; index < plan.events.length; index += 1) {
    const edited = plan.edits.get(index);
    if (edited !== undefined) lines.push(rowFor(edited));
    else if (index < keep && index < log.rawRows.length) lines.push(log.rawRows[index]);
    else lines.push(rowFor(plan.events[index]));
  }

  const after = {
    physicalBytes: 0,
    logicalBytes: Buffer.byteLength(log.headerLine, 'utf8') + 1
      + lines.reduce((sum, line) => sum + Buffer.byteLength(line, 'utf8') + 1, 0),
    events: plan.events.length,
    frames: Math.ceil(lines.length / 200) + 1,
  };
  const report = {
    ok: true,
    repaired: false,
    valid: false,
    dryRun: options.apply !== true,
    file: absolute,
    session: log.header.id,
    strategy: plan.strategy,
    badIndex,
    before,
    after,
    dropped: plan.dropped,
    salvaged: plan.edits.size,
    validator: first.source,
    originalError: problem,
    backupPath: '',
    message: '',
  };

  if (options.apply !== true) {
    report.message = plan.strategy === 'identity'
      ? `可修复：为 ${plan.edits.size} 条消息补上身份（id/role），事件与内容都不变，保留全部 ${plan.events.length} 个事件。`
      : plan.strategy === 'salvage'
        ? `可修复：把 ${plan.edits.size} 个旧 developer 便条改写成 user 便条，保留全部 ${plan.events.length} 个事件。`
        : `可修复：截断到第 ${badIndex} 个事件之前，并补写 ${plan.closers.length} 个收尾事件，将丢弃 ${plan.dropped} 个事件。`;
    return report;
  }

  if (!snapshotMatches(absolute, log.fingerprint)) {
    return { ...report, ...conflictReport(absolute, log, before, '读取'), strategy: plan.strategy, badIndex };
  }
  if (options.backup !== false) report.backupPath = backupFile(absolute);
  const buffer = encodeArtifact(log.headerLine, lines);
  const published = await publishArtifact(absolute, buffer, validator, log.fingerprint);
  if (!published.ok) {
    if (published.conflict === true) {
      return {
        ...report,
        ok: false,
        valid: false,
        conflict: true,
        dryRun: false,
        error: published.error,
      };
    }
    const restored = restoreAfterFailedPublish(absolute, buffer, log.rawBuffer, report.backupPath);
    return {
      ...report,
      ok: false,
      repaired: false,
      error: restored
        ? `写回后复验失败，已还原原文件：${published.error}`
        : `写回后复验失败，未能自动还原原文件（backup:false 或文件已被并发写入）：${published.error}`,
    };
  }
  const written = published.written;
  after.physicalBytes = written.physicalBytes;
  after.logicalBytes = written.logicalBytes;
  after.events = written.events.length;
  after.frames = written.frameCount;
  return {
    ...report,
    repaired: true,
    valid: true,
    dryRun: false,
    after,
    expected: report.after,
    message: plan.strategy === 'identity'
      ? `已修复：为 ${plan.edits.size} 条消息补上身份（id/role），事件与内容不变，保留全部 ${after.events} 个事件。原文件已备份。`
      : plan.strategy === 'salvage'
        ? `已修复：${plan.edits.size} 个旧 developer 便条改写为 user 便条，保留全部 ${after.events} 个事件。原文件已备份。`
        : `已修复：截断到第 ${badIndex} 个事件之前并补齐收尾事件，丢弃 ${plan.dropped} 个事件。原文件已备份。`,
  };
}

/** Read at most `length` bytes from the start of a file. @param {any} file @param {any} length */
function readPrefix(file, length) {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(Math.max(length, 4));
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Scan every artifact under a DSH sessions directory.
 *
 * Shallow scans read only the header frame (cheap, works on 150 MiB logs);
 * `deep` decodes the body and validates it.
 *
 * @param {string} sessionsDir
 * @param {{deep?: boolean, maxDecodedBytes?: number, limit?: number, [key: string]: any}} [options]
 */
export async function scanSessionLogs(sessionsDir, options = /** @type {any} */ ({})) {
  const deep = options.deep === true;
  const files = findSessionLogs(sessionsDir);
  const limit = typeof options.limit === 'number' && Number.isInteger(options.limit) && options.limit > 0 ? options.limit : files.length;
  const validator = deep ? await resolveDshValidator() : null;
  const validatorStatus = dshValidatorStatus();
  const rows = [];
  for (const entry of /** @type {any[]} */ (files).slice(0, limit)) {
    const cacheKey = `${deep ? 'deep' : 'shallow'}:${entry.file}`;
    const cached = SCAN_CACHE.get(cacheKey);
    if (cached && cached.mtimeMs === entry.mtimeMs && cached.size === entry.physicalBytes) {
      // mtime+size is the cheap freshness proof: an unchanged log cannot have
      // different events, so a panel visit must not inflate it again.
      rows.push({
        ...cached.row,
        anomalies: [...cached.row.anomalies],
        header: cached.row.header ? { ...cached.row.header } : cached.row.header,
      });
      continue;
    }
    /** @type {any} */
    const row = {
      id: entry.id,
      session: entry.id.replace(/^session-/, ''),
      bucket: entry.bucket,
      workspace: entry.workspace,
      file: entry.file,
      version: entry.version,
      physicalBytes: entry.physicalBytes,
      modifiedAt: entry.modifiedAt,
      logicalBytes: null,
      events: null,
      frames: null,
      status: 'unknown',
      error: '',
      anomalies: [],
    };
    try {
      // The header lives in the first frame; a shallow scan must not pull a
      // 150 MiB artifact into memory just to read one line. Fall back to the
      // full file only when the prefix did not contain a complete frame.
      let buffer = readPrefix(entry.file, Math.min(entry.physicalBytes, 1 << 20));
      let header;
      try {
        header = (await readHeaderOnly(entry.file, buffer, {
          maxDecodedBytes: options.maxDecodedBytes,
        })).header;
      } catch {
        // A header frame is normally tiny. Read a bounded prefix rather than
        // pulling a 1 GiB artifact into memory just because the first 1 MiB was
        // not enough for one complete frame.
        buffer = readPrefix(entry.file, Math.min(entry.physicalBytes, 8 << 20));
        header = (await readHeaderOnly(entry.file, buffer, {
          maxDecodedBytes: options.maxDecodedBytes,
        })).header;
      }
      row.header = {
        id: header.id,
        version: header.version,
        createdAt: header.createdAt,
        cwd: header.cwd,
        isSeeded: header.isSeeded,
      };
      if (header.version !== SESSION_LOG_VERSION) {
        row.status = 'unsupported';
        row.error = `格式 v${String(header.version)}，本工具只处理 v${SESSION_LOG_VERSION}`;
      }
      if (deep) {
        const log = await readSessionLog(entry.file, { maxDecodedBytes: options.maxDecodedBytes });
        const validation = await validateSessionArtifact(log.header, log.events, validator);
        // The format validator accepts a message without an `id`; the reader
        // does not. Apply the reader's message rules on top so a log that the
        // conversation would refuse to open is not reported as 正常.
        const shapes = validation.ok ? validateMessageShapes(log.events) : { ok: true };
        row.logicalBytes = log.logicalBytes;
        row.events = log.events.length;
        row.frames = log.frameCount;
        // An unknown format stays "unsupported" even in deep mode: running the
        // v4 validator on it would only repeat "unsupported version" as if the
        // artifact were corrupt.
        if (row.status !== 'unsupported') {
          row.status = validation.ok && shapes.ok ? 'ok' : 'corrupt';
          row.error = validation.ok ? (shapes.ok ? '' : shapes.error) : validation.error;
        }
        row.validator = validation.source;
        if (log.tornStart !== undefined) row.anomalies.push('torn-tail');
        if (log.damagedStart !== undefined) row.anomalies.push('damaged-frame');
        if (row.logicalBytes > OVERSIZE_BYTES) row.anomalies.push('oversized');
        if (row.events > OVERSIZE_EVENTS) row.anomalies.push('many-events');
      }
    } catch (error) {
      row.status = 'unreadable';
      row.error = String(errorMessage(error));
    }
    SCAN_CACHE.set(cacheKey, { mtimeMs: entry.mtimeMs, size: entry.physicalBytes, row });
    if (SCAN_CACHE.size > SCAN_CACHE_MAX) {
      const oldest = SCAN_CACHE.keys().next().value;
      if (oldest !== undefined) SCAN_CACHE.delete(oldest);
    }
    rows.push(row);
  }
  return {
    sessionsDir,
    deep,
    validator: validatorStatus,
    scannedAt: new Date().toISOString(),
    total: rows.length,
    logs: rows,
  };
}

/**
 * True when `target` is strictly inside `dir` (after path normalization).
 *
 * @param {string} dir
 * @param {string} target
 */
function isInside(dir, target) {
  const base = path.resolve(dir);
  const absolute = path.resolve(target);
  const rel = path.relative(base, absolute);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Resolve a user-supplied session id, id prefix, or artifact path to one file.
 *
 * A path argument is model-controllable, so it must point inside the DSH
 * sessions directory: otherwise `aim_repair` would be an arbitrary reader of
 * any `.zstd` file (and, for a file that happens to look like a v4 artifact, an
 * arbitrary rewriter). Ids keep working; paths are only a convenience for the
 * logs this feature owns.
 *
 * @param {string} sessionsDir
 * @param {string} value
 * @returns {{file: string, id: string, workspace?: string}}
 */
/**
 * A repair rewrites the log in place. realpath catches directory links, but a
 * hard link shares the outside file's inode and is invisible to it; Windows
 * users can create hard links without admin rights. Reject both before any
 * planning or write.
 */
/** @param {any} file */
function assertPlainLogFile(file) {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || Number(stat.nlink) > 1) {
    throw new Error(`只能修复普通会话日志文件（符号链接或硬链接会被拒绝）：${file}`);
  }
}

/** @param {any} sessionsDir @param {any} value */
export function resolveSessionLogTarget(sessionsDir, value) {
  const wanted = String(value ?? '').trim();
  if (wanted === '') throw new Error('缺少会话 id 或日志路径');
  if (path.isAbsolute(wanted) || wanted.includes('/') || wanted.includes('\\')) {
    let absolute = path.resolve(wanted);
    if (!fs.existsSync(absolute)) throw new Error(`日志路径不存在：${absolute}`);
    const refuseOutside = () => {
      throw new Error(`只能修复 DSH 会话目录（${path.resolve(sessionsDir)}）里的日志：${absolute}`);
    };
    if (fs.statSync(absolute).isDirectory()) {
      if (!isInside(sessionsDir, absolute)) refuseOutside();
      const names = fs.readdirSync(absolute).filter((name) => LOG_NAME_RE.test(name));
      // Lexicographic order puts v4 after v10; compare the numeric generation.
      /** @param {string} name */
      const versionOf = (name) => {
        const match = LOG_NAME_RE.exec(name);
        return match?.[1] === undefined ? 0 : Number(match[1]);
      };
      names.sort((left, right) => versionOf(left) - versionOf(right));
      if (names.length === 0) throw new Error(`目录里没有会话日志：${absolute}`);
      const latest = names.at(-1);
      if (latest === undefined) throw new Error(`目录里没有会话日志：${absolute}`);
      absolute = path.join(absolute, latest);
    }
    if (!isInside(sessionsDir, absolute)) refuseOutside();
    if (!LOG_NAME_RE.test(path.basename(absolute))) {
      throw new Error(`不是会话日志文件名（应为 session.v<N>.jsonl.zstd）：${absolute}`);
    }
    // A symlink inside the sessions tree must not smuggle in an outside file.
    if (!realPathInside(sessionsDir, absolute)) refuseOutside();
    assertPlainLogFile(absolute);
    return { file: absolute, id: path.basename(path.dirname(absolute)) };
  }
  const logs = findSessionLogs(sessionsDir);
  /** @param {any} id */
  const normalize = (id) => id.replace(/^session-/, '');
  const key = normalize(wanted);
  const hits = logs.filter((entry) => entry.id === wanted || normalize(entry.id) === key);
  const matches = hits.length > 0 ? hits : logs.filter((entry) => normalize(entry.id).startsWith(key));
  if (matches.length === 0) throw new Error(`没有找到会话 ${wanted}；先用 aim_repair action=scan 查看列表`);
  if (matches.length > 1) {
    throw new Error(`会话 id 前缀 ${wanted} 不唯一：${matches.slice(0, 5).map((entry) => entry.id).join('、')}`);
  }
  return { file: matches[0].file, id: matches[0].id, workspace: matches[0].workspace };
}

// ---- reporting -----------------------------------------------------------

/** Human-readable byte size. @param {any} value */
export function formatBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let size = bytes;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size >= 100 || unit === 0 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`;
}

/**
 * Format one repair report for a tool result.
 *
 * @param {any} report
 */
export function formatRepairReport(report) {
  const lines = [];
  const session = report.session ?? '';
  lines.push(`会话：${session}`);
  lines.push(`文件：${report.file}`);
  if (report.before) {
    lines.push(`修复前：物理 ${formatBytes(report.before.physicalBytes)}，逻辑 ${formatBytes(report.before.logicalBytes)}，事件 ${report.before.events}`);
  }
  if (report.valid === true && report.repaired !== true) {
    lines.push(report.message ?? '结构有效，不需要修复。');
    return lines.join('\n');
  }
  if (report.ok === false) {
    lines.push(`修复失败：${report.error}`);
    return lines.join('\n');
  }
  if (report.originalError) lines.push(`检测到的问题：${report.originalError}`);
  if (report.dryRun === true) {
    lines.push('（未写入，这是预演；带 apply=true 才会真正修复）');
  }
  lines.push(report.message);
  if (report.backupPath) lines.push(`备份：${report.backupPath}`);
  lines.push(`校验器：${report.validator === 'dsh' ? 'DSH 安装包内置规则' : '本地生命周期回放'}`);
  return lines.join('\n');
}

/**
 * Format one scan result for a tool result.
 *
 * @param {any} scan
 * @param {{limit?: number, [key: string]: any}} [options]
 */
export function formatScanReport(scan, options = /** @type {any} */ ({})) {
  const limit = typeof options.limit === 'number' && Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 40;
  if (scan.logs.length === 0) return `没有在 ${scan.sessionsDir} 下找到会话日志。`;
  const lines = [
    `会话日志目录：${scan.sessionsDir}`,
    scan.deep
      ? `深度体检 ${scan.total} 份（解压并校验事件结构）`
      : `快速扫描 ${scan.total} 份（只读头部；带 deep=true 才解压校验）`,
  ];
  if (scan.deep && scan.validator?.note) lines.push(`校验器：${scan.validator.note}`);
  for (const row of scan.logs.slice(0, limit)) {
    const size = row.logicalBytes === null
      ? `物理 ${formatBytes(row.physicalBytes)}`
      : `逻辑 ${formatBytes(row.logicalBytes)} / 物理 ${formatBytes(row.physicalBytes)}`;
    const events = row.events === null ? '' : `，${row.events} 个事件`;
    const status = row.status === 'ok' ? '正常'
      : row.status === 'corrupt' ? '结构损坏'
        : row.status === 'unreadable' ? '无法读取'
          : row.status === 'unsupported' ? '版本不支持' : '未体检';
    const flags = row.anomalies.length > 0 ? `，标记：${row.anomalies.join('/')}` : '';
    lines.push(`- ${row.id}｜${status}｜${size}${events}${flags}${row.error ? `｜${row.error}` : ''}`);
  }
  if (scan.logs.length > limit) lines.push(`…还有 ${scan.logs.length - limit} 份未列出`);
  return lines.join('\n');
}
