/**
 * Structural preflight for GGUF model files.
 *
 * The model file is untrusted input: llama-server runs in the same OS account as
 * this plugin, so a parser bug in the native loader can read memory or files
 * that the plugin itself protects. This module does not sandbox llama-server
 * and cannot detect a poisoned/backdoored model's weights. It only refuses a
 * malformed or resource-hostile container *before* it is handed to native code:
 * bad magic/version, truncated structures, absurd counts/lengths, duplicate or
 * path-like names, invalid metadata types, and tensor offsets outside the file.
 *
 * Every field is read with bounded random-access I/O; the model is never loaded
 * into memory here. Keep the limits generous enough for real MoE/tokenizer
 * files but finite enough that a tiny malicious file cannot make the preflight
 * (or the native loader after it) allocate unbounded metadata.
 */

import fs from 'node:fs';
import path from 'node:path';

const GGUF_MAGIC = 0x46554747; // "GGUF" little-endian
const HEADER_BYTES = 24; // magic + version + tensor_count + metadata_count
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * ggml tensor layouts for the types llama.cpp currently ships in GGUF files.
 * Each quantized type stores a fixed number of bytes per block; checking only
 * the tensor start offset leaves offset + size able to point past EOF.
 * @type {Record<number, {blockSize: number, typeSize: number}>}
 */
const GGML_TENSOR_LAYOUTS = {
  0: { blockSize: 1, typeSize: 4 }, // F32
  1: { blockSize: 1, typeSize: 2 }, // F16
  2: { blockSize: 32, typeSize: 18 }, // Q4_0
  3: { blockSize: 32, typeSize: 20 }, // Q4_1
  6: { blockSize: 32, typeSize: 22 }, // Q5_0
  7: { blockSize: 32, typeSize: 24 }, // Q5_1
  8: { blockSize: 32, typeSize: 34 }, // Q8_0
  9: { blockSize: 32, typeSize: 36 }, // Q8_1
  10: { blockSize: 256, typeSize: 84 }, // Q2_K
  11: { blockSize: 256, typeSize: 110 }, // Q3_K
  12: { blockSize: 256, typeSize: 144 }, // Q4_K
  13: { blockSize: 256, typeSize: 176 }, // Q5_K
  14: { blockSize: 256, typeSize: 210 }, // Q6_K
  15: { blockSize: 256, typeSize: 292 }, // Q8_K
  16: { blockSize: 256, typeSize: 66 }, // IQ2_XXS
  17: { blockSize: 256, typeSize: 74 }, // IQ2_XS
  18: { blockSize: 256, typeSize: 98 }, // IQ3_XXS
  19: { blockSize: 256, typeSize: 50 }, // IQ1_S
  20: { blockSize: 32, typeSize: 18 }, // IQ4_NL
  21: { blockSize: 256, typeSize: 110 }, // IQ3_S
  22: { blockSize: 256, typeSize: 82 }, // IQ2_S
  23: { blockSize: 256, typeSize: 136 }, // IQ4_XS
  24: { blockSize: 1, typeSize: 1 }, // I8
  25: { blockSize: 1, typeSize: 2 }, // I16
  26: { blockSize: 1, typeSize: 4 }, // I32
  27: { blockSize: 1, typeSize: 8 }, // I64
  28: { blockSize: 1, typeSize: 8 }, // F64
  29: { blockSize: 256, typeSize: 56 }, // IQ1_M
  30: { blockSize: 1, typeSize: 2 }, // BF16
  31: { blockSize: 32, typeSize: 18 }, // Q4_0_4_4
  32: { blockSize: 32, typeSize: 18 }, // Q4_0_4_8
  33: { blockSize: 32, typeSize: 18 }, // Q4_0_8_8
  34: { blockSize: 256, typeSize: 54 }, // TQ1_0
  35: { blockSize: 256, typeSize: 66 }, // TQ2_0
  36: { blockSize: 32, typeSize: 18 }, // IQ4_NL_4_4
  37: { blockSize: 32, typeSize: 18 }, // IQ4_NL_4_8
  38: { blockSize: 32, typeSize: 18 }, // IQ4_NL_8_8
  39: { blockSize: 32, typeSize: 17 }, // MXFP4
};

/** @typedef {{[key: string]: number}} GgufLimits */

/** @type {GgufLimits} */
export const GGUF_GUARD_LIMITS = Object.freeze({
  maxTensors: 100_000,
  maxMetadataKeys: 20_000,
  maxKeyLength: 512,
  maxTensorNameLength: 512,
  maxStringLength: 8 * 1024 * 1024,
  maxTotalStringBytes: 64 * 1024 * 1024,
  maxMetadataBytes: 64 * 1024 * 1024,
  maxArrayLength: 2_000_000,
  maxTensorDims: 8,
  maxTensorDim: 1_000_000_000,
  maxTensorElements: 1_000_000_000_000,
  maxAlignment: 1_048_576,
});

// GGUF value type ids from gguf.h. Arrays are type 9; nested arrays are not
// supported by llama.cpp and are treated as hostile here.
const SCALAR_SIZES = Object.freeze({
  0: 1, // UINT8
  1: 1, // INT8
  2: 2, // UINT16
  3: 2, // INT16
  4: 4, // UINT32
  5: 4, // INT32
  6: 4, // FLOAT32
  7: 1, // BOOL
  10: 8, // UINT64
  11: 8, // INT64
  12: 8, // FLOAT64
});

/** @param {string} message */
function invalid(message) {
  const error = /** @type {Error & {code?: string}} */ (new Error(message));
  error.code = 'GGUF_INVALID';
  return error;
}

/** Bounded random-access reader; never reads the whole file into memory. */
class GgufReader {
  /**
   * @param {number} fd
   * @param {number} size
   */
  constructor(fd, size) {
    this.fd = fd;
    this.size = size;
    this.pos = 0;
    this.buffer = Buffer.allocUnsafe(64 * 1024);
    this.bufferStart = 0;
    this.bufferLength = 0;
  }

  /** @param {number} count */
  ensure(count) {
    if (!Number.isInteger(count) || count < 0) throw invalid('字段长度非法');
    if (this.pos + count > this.size) throw invalid('GGUF 文件在结构结束前被截断');
  }

  /** @param {number} count @returns {Buffer} */
  readBytes(count) {
    this.ensure(count);
    if (count === 0) return Buffer.alloc(0);
    if (count <= this.buffer.length) {
      if (this.pos < this.bufferStart || this.pos + count > this.bufferStart + this.bufferLength) {
        const want = Math.min(this.buffer.length, this.size - this.pos);
        const got = fs.readSync(this.fd, this.buffer, 0, want, this.pos);
        if (got < count) throw invalid('GGUF 文件在结构结束前被截断');
        this.bufferStart = this.pos;
        this.bufferLength = got;
      }
      const start = this.pos - this.bufferStart;
      this.pos += count;
      return this.buffer.subarray(start, start + count);
    }
    const output = Buffer.allocUnsafe(count);
    let offset = 0;
    while (offset < count) {
      const got = fs.readSync(this.fd, output, offset, count - offset, this.pos + offset);
      if (got <= 0) throw invalid('GGUF 文件在结构结束前被截断');
      offset += got;
    }
    this.pos += count;
    return output;
  }

  /** @param {number} count */
  skip(count) {
    this.ensure(count);
    this.pos += count;
  }

  u8() {
    return this.readBytes(1)[0];
  }

  u16() {
    return this.readBytes(2).readUInt16LE(0);
  }

  u32() {
    return this.readBytes(4).readUInt32LE(0);
  }

  i8() {
    return this.readBytes(1).readInt8(0);
  }

  i16() {
    return this.readBytes(2).readInt16LE(0);
  }

  i32() {
    return this.readBytes(4).readInt32LE(0);
  }

  f32() {
    return this.readBytes(4).readFloatLE(0);
  }

  f64() {
    return this.readBytes(8).readDoubleLE(0);
  }

  u64() {
    const value = this.readBytes(8).readBigUInt64LE(0);
    if (value > MAX_SAFE_BIGINT) throw invalid('GGUF 数值超出安全范围');
    return Number(value);
  }

  i64() {
    const value = this.readBytes(8).readBigInt64LE(0);
    if (value > MAX_SAFE_BIGINT || value < -MAX_SAFE_BIGINT) throw invalid('GGUF 数值超出安全范围');
    return Number(value);
  }
}

/**
 * @param {GgufReader} reader
 * @param {GgufLimits} limits
 * @param {{strings: number}} budget
 * @param {number} maxLength
 */
function readStringBytes(reader, limits, budget, maxLength) {
  const length = reader.u64();
  if (length > maxLength) throw invalid(`GGUF 字符串长度 ${length} 超过上限 ${maxLength}`);
  budget.strings += length;
  if (budget.strings > limits.maxTotalStringBytes) {
    throw invalid('GGUF 元数据字符串总量超过安全上限');
  }
  const bytes = reader.readBytes(length);
  if (bytes.includes(0)) throw invalid('GGUF 字符串包含 NUL 字节');
  return bytes;
}

/**
 * @param {string} name
 * @param {number} maxLength
 * @param {string} label
 */
function checkSymbol(name, maxLength, label) {
  if (name.length === 0 || name.length > maxLength) throw invalid(`${label}长度非法`);
  if (/[^\x20-\x7e]/.test(name)) throw invalid(`${label}包含非 ASCII 或控制字符`);
  if (/[\\/]/.test(name) || name.includes('..') || name === '.') throw invalid(`${label}包含路径样式的字符`);
}

/**
 * @param {GgufReader} reader
 * @param {number} type
 * @param {GgufLimits} limits
 * @param {{strings: number}} budget
 * @param {number} depth
 * @returns {number|boolean|null}
 */
function readMetadataValue(reader, type, limits, budget, depth) {
  const size = SCALAR_SIZES[/** @type {keyof typeof SCALAR_SIZES} */ (type)];
  if (size !== undefined) {
    if (type === 0) return reader.u8();
    if (type === 1) return reader.i8();
    if (type === 2) return reader.u16();
    if (type === 3) return reader.i16();
    if (type === 4) return reader.u32();
    if (type === 5) return reader.i32();
    if (type === 6) return reader.f32();
    if (type === 7) {
      const flag = reader.u8();
      if (flag > 1) throw invalid('GGUF BOOL 不是 0/1');
      return flag === 1;
    }
    if (type === 10) return reader.u64();
    if (type === 11) return reader.i64();
    if (type === 12) return reader.f64();
  }
  if (type === 8) {
    readStringBytes(reader, limits, budget, limits.maxStringLength);
    return null;
  }
  if (type === 9) {
    if (depth >= 2) throw invalid('GGUF 元数据数组嵌套过深');
    const elementType = reader.u32();
    if (elementType === 9) throw invalid('GGUF 元数据不接受嵌套数组');
    const count = reader.u64();
    if (count > limits.maxArrayLength) {
      throw invalid(`GGUF 数组长度 ${count} 超过上限 ${limits.maxArrayLength}`);
    }
    if (elementType === 8) {
      for (let index = 0; index < count; index += 1) {
        readStringBytes(reader, limits, budget, limits.maxStringLength);
      }
      return null;
    }
    const elementSize = SCALAR_SIZES[/** @type {keyof typeof SCALAR_SIZES} */ (elementType)];
    if (elementSize === undefined) throw invalid(`GGUF 数组元素类型 ${elementType} 非法`);
    reader.skip(count * elementSize);
    return null;
  }
  throw invalid(`GGUF 元数据类型 ${type} 非法`);
}

/** @param {number} value @param {number} alignment */
function alignValue(value, alignment) {
  return Math.ceil(value / alignment) * alignment;
}

/**
 * Validate a GGUF file before launching llama-server.
 *
 * @param {string} filePath
 * @param {Partial<GgufLimits>} [options]
 * @returns {{ok: true, info: {path: string, version: number, tensorCount: number,
 *   metadataCount: number, metadataBytes: number, alignment: number, dataOffset: number,
 *   size: number}} | {ok: false, error: string, code: string}}
 */
export function verifyGgufFile(filePath, options = {}) {
  /** @type {GgufLimits} */
  const limits = { ...GGUF_GUARD_LIMITS };
  for (const key of Object.keys(GGUF_GUARD_LIMITS)) {
    const value = Number(options?.[key]);
    if (Number.isInteger(value) && value > 0) limits[key] = value;
  }
  let fd = -1;
  try {
    if (typeof filePath !== 'string' || filePath.trim() === '') {
      return { ok: false, error: '没有指定 GGUF 权重文件', code: 'GGUF_INVALID' };
    }
    const resolved = path.resolve(filePath);
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) return { ok: false, error: 'GGUF 权重不是普通文件', code: 'GGUF_INVALID' };
    if (stat.size < HEADER_BYTES) {
      return { ok: false, error: `GGUF 文件过短（${stat.size} 字节）`, code: 'GGUF_INVALID' };
    }
    fd = fs.openSync(resolved, 'r');
    const reader = new GgufReader(fd, stat.size);
    if (reader.u32() !== GGUF_MAGIC) {
      return { ok: false, error: 'GGUF 魔数不匹配（不是 GGUF 文件）', code: 'GGUF_INVALID' };
    }
    const version = reader.u32();
    if (version !== 2 && version !== 3) {
      return {
        ok: false,
        error: `不支持的 GGUF 版本 ${version}；安全预检只接受 v2/v3`,
        code: 'GGUF_INVALID',
      };
    }
    const tensorCount = reader.u64();
    const metadataCount = reader.u64();
    if (tensorCount > limits.maxTensors) {
      return { ok: false, error: `GGUF 张量数量 ${tensorCount} 超过上限 ${limits.maxTensors}`, code: 'GGUF_INVALID' };
    }
    if (metadataCount > limits.maxMetadataKeys) {
      return { ok: false, error: `GGUF 元数据数量 ${metadataCount} 超过上限 ${limits.maxMetadataKeys}`, code: 'GGUF_INVALID' };
    }

    const budget = { strings: 0 };
    const keys = new Set();
    let alignment = 32;
    for (let index = 0; index < metadataCount; index += 1) {
      const key = readStringBytes(reader, limits, budget, limits.maxKeyLength).toString('utf8');
      checkSymbol(key, limits.maxKeyLength, 'GGUF 元数据键');
      if (keys.has(key)) throw invalid(`GGUF 元数据键重复：${key}`);
      keys.add(key);
      const type = reader.u32();
      const value = readMetadataValue(reader, type, limits, budget, 0);
      if (key === 'general.alignment') {
        if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0 || value > limits.maxAlignment
          || (value & (value - 1)) !== 0) {
          throw invalid('general.alignment 必须是 2 的幂且不超过 1 MiB');
        }
        alignment = value;
      }
      if (reader.pos - HEADER_BYTES > limits.maxMetadataBytes) {
        throw invalid('GGUF 元数据总量超过安全上限');
      }
    }
    const metadataBytes = reader.pos - HEADER_BYTES;
    const tensorNames = new Set();
    const tensors = [];
    for (let index = 0; index < tensorCount; index += 1) {
      const name = readStringBytes(reader, limits, budget, limits.maxTensorNameLength).toString('utf8');
      checkSymbol(name, limits.maxTensorNameLength, 'GGUF 张量名');
      if (tensorNames.has(name)) throw invalid(`GGUF 张量名重复：${name}`);
      tensorNames.add(name);
      const dimensions = reader.u32();
      if (dimensions > limits.maxTensorDims) {
        throw invalid(`GGUF 张量维度数 ${dimensions} 超过上限 ${limits.maxTensorDims}`);
      }
      let elements = 1n;
      let firstDimension = 0;
      for (let dim = 0; dim < dimensions; dim += 1) {
        const size = reader.u64();
        if (size <= 0 || size > limits.maxTensorDim) {
          throw invalid(`GGUF 张量维度 ${size} 非法`);
        }
        if (dim === 0) firstDimension = size;
        elements *= BigInt(size);
        if (elements > BigInt(limits.maxTensorElements)) {
          throw invalid('GGUF 张量元素总数超过安全上限');
        }
      }
      const ggmlType = reader.u32();
      const layout = GGML_TENSOR_LAYOUTS[ggmlType];
      if (layout === undefined) {
        throw invalid(`GGUF 张量类型 ${ggmlType} 未收录，无法验证张量边界`);
      }
      if (firstDimension % layout.blockSize !== 0) {
        throw invalid(`GGUF 张量 ${name} 的第一维 ${firstDimension} 不是类型块大小 ${layout.blockSize} 的整数倍`);
      }
      const byteLength = (elements / BigInt(layout.blockSize)) * BigInt(layout.typeSize);
      tensors.push({ name, offset: reader.u64(), bytes: byteLength });
    }
    const dataOffset = alignValue(reader.pos, alignment);
    if (dataOffset > stat.size) throw invalid('GGUF 数据区起点超出文件大小');
    const dataLength = stat.size - dataOffset;
    if (tensorCount > 0) {
      const available = BigInt(dataLength);
      for (const tensor of tensors) {
        if (BigInt(tensor.offset) + tensor.bytes > available) {
          throw invalid(`GGUF 张量 ${tensor.name} 的偏移与长度超出文件数据区`);
        }
      }
    }
    return {
      ok: true,
      info: {
        path: resolved,
        version,
        tensorCount,
        metadataCount,
        metadataBytes,
        alignment,
        dataOffset,
        size: stat.size,
      },
    };
  } catch (error) {
    return {
      ok: false,
      error: String(/** @type {any} */ (error)?.message ?? error),
      code: 'GGUF_INVALID',
    };
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
  }
}
