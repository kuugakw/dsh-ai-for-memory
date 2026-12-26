/**
 * Session log codec: zstd framing, sequence ranges, rows and file discovery.
 *
 * Split out of session-repair.js; the public API stays re-exported there.
 */

import { errorMessage } from './errors.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { decodeWorkspaceBucket, resolveWorkspacePath } from './dsh-workspace.js';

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

export const LOG_NAME_RE = /^session(?:\.v(\d+))?\.jsonl\.zstd$/;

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
export function isSeq(value) {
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
export async function readHeaderOnly(file, buffer = fs.readFileSync(file), options = /** @type {any} */ ({})) {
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

/** Read at most `length` bytes from the start of a file. @param {any} file @param {any} length */
export function readPrefix(file, length) {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(Math.max(length, 4));
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}
