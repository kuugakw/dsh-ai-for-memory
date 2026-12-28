import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { verifyGgufFile } from '../lib/gguf-guard.js';
import { minimalGguf } from './helpers.mjs';

function u32(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value >>> 0);
  return buffer;
}

function u64(value) {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(BigInt(value));
  return buffer;
}

function ggufString(value) {
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([u64(bytes.length), bytes]);
}

function arrayStrings(values) {
  return Buffer.concat([u32(8), u64(values.length), ...values.map(ggufString)]);
}

function buildGguf({ version = 3, metadata = [], tensors = [], alignment = 32, data = Buffer.alloc(64) } = {}) {
  const body = Buffer.concat([
    Buffer.from('GGUF', 'ascii'),
    u32(version),
    u64(tensors.length),
    u64(metadata.length),
    ...metadata.map((entry) => Buffer.concat([ggufString(entry.key), u32(entry.type), entry.value])),
    ...tensors.map((entry) => Buffer.concat([
      ggufString(entry.name),
      u32(entry.dims.length),
      ...entry.dims.map((dim) => u64(dim)),
      u32(entry.type ?? 0),
      u64(entry.offset ?? 0),
    ])),
  ]);
  const dataOffset = Math.ceil(body.length / alignment) * alignment;
  return Buffer.concat([body, Buffer.alloc(dataOffset - body.length), data]);
}

function withTemp(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-gguf-guard-'));
  try {
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('GGUF guard accepts minimal v2/v3 files and real metadata/tensor shapes', () => {
  withTemp((root) => {
    const minimal = path.join(root, 'minimal.gguf');
    fs.writeFileSync(minimal, minimalGguf());
    const minimalInfo = verifyGgufFile(minimal);
    assert.equal(minimalInfo.ok, true);
    assert.equal(minimalInfo.info.version, 3);
    assert.equal(minimalInfo.info.tensorCount, 0);

    const v2 = path.join(root, 'v2.gguf');
    fs.writeFileSync(v2, buildGguf({ version: 2 }));
    assert.equal(verifyGgufFile(v2).ok, true);

    const full = path.join(root, 'full.gguf');
    fs.writeFileSync(full, buildGguf({
      metadata: [
        { key: 'general.architecture', type: 8, value: ggufString('llama') },
        { key: 'general.alignment', type: 4, value: u32(64) },
        { key: 'tokenizer.ggml.tokens', type: 9, value: arrayStrings(['a', 'b', '']) },
        { key: 'tokenizer.ggml.token_type', type: 9, value: Buffer.concat([u32(4), u64(2), u32(1), u32(2)]) },
        { key: 'general.flag', type: 7, value: Buffer.from([1]) },
      ],
      tensors: [
        { name: 'blk.0.attn_q.weight', dims: [2, 3], offset: 0 },
        { name: 'output_norm.weight', dims: [4], offset: 8 },
      ],
      alignment: 64,
    }));
    const info = verifyGgufFile(full);
    assert.equal(info.ok, true);
    assert.equal(info.info.version, 3);
    assert.equal(info.info.tensorCount, 2);
    assert.equal(info.info.metadataCount, 5);
    assert.equal(info.info.alignment, 64);
    assert.equal(info.info.dataOffset % 64, 0);
  });
});

test('GGUF guard rejects invalid headers, paths and metadata structures', () => {
  assert.equal(verifyGgufFile('').ok, false);
  withTemp((root) => {
    const missing = verifyGgufFile(path.join(root, 'missing.gguf'));
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'GGUF_INVALID');
    const directory = verifyGgufFile(root);
    assert.equal(directory.ok, false);
    assert.match(directory.error, /普通文件/);

    const write = (name, bytes) => {
      const file = path.join(root, name);
      fs.writeFileSync(file, bytes);
      return verifyGgufFile(file);
    };
    assert.match(write('short.gguf', Buffer.alloc(8)).error, /过短/);
    assert.match(write('magic.gguf', Buffer.alloc(32)).error, /魔数/);
    assert.match(write('v1.gguf', buildGguf({ version: 1 })).error, /版本 1/);
    assert.equal(write('nul.gguf', buildGguf({
      metadata: [{ key: 'general.name', type: 8, value: Buffer.concat([u64(3), Buffer.from([97, 0, 98])]) }],
    })).ok, false);
    assert.equal(write('dup.gguf', buildGguf({
      metadata: [
        { key: 'general.name', type: 8, value: ggufString('a') },
        { key: 'general.name', type: 8, value: ggufString('b') },
      ],
    })).ok, false);
    assert.equal(write('bad-key.gguf', buildGguf({
      metadata: [{ key: '../escape', type: 8, value: ggufString('a') }],
    })).ok, false);
    assert.equal(write('bad-type.gguf', buildGguf({
      metadata: [{ key: 'general.name', type: 99, value: Buffer.alloc(0) }],
    })).ok, false);
    assert.equal(write('bad-bool.gguf', buildGguf({
      metadata: [{ key: 'general.flag', type: 7, value: Buffer.from([2]) }],
    })).ok, false);
    assert.equal(write('nested.gguf', buildGguf({
      metadata: [{ key: 'general.array', type: 9, value: Buffer.concat([u32(9), u64(1), u32(8), u64(1)]) }],
    })).ok, false);
    assert.equal(write('alignment.gguf', buildGguf({
      metadata: [{ key: 'general.alignment', type: 4, value: u32(3) }],
    })).ok, false);
    assert.equal(write('truncated.gguf', Buffer.concat([
      Buffer.from('GGUF', 'ascii'), u32(3), u64(0), u64(1),
      ggufString('general.name').subarray(0, 10),
    ])).ok, false);
    assert.equal(verifyGgufFile(path.join(root, 'v1.gguf'), { maxMetadataKeys: 0 }).ok, false);
  });
});

test('GGUF guard rejects hostile counts, arrays, tensor names, dimensions and offsets', () => {
  withTemp((root) => {
    const write = (name, options) => {
      const file = path.join(root, name);
      fs.writeFileSync(file, buildGguf(options));
      return verifyGgufFile(file);
    };
    const many = write('many-tensors.gguf', {
      tensors: [
        { name: 'a', dims: [1] },
        { name: 'b', dims: [1] },
      ],
    });
    assert.equal(many.ok, true);
    const limited = verifyGgufFile(path.join(root, 'many-tensors.gguf'), { maxTensors: 1 });
    assert.equal(limited.ok, false);
    assert.match(limited.error, /超过上限/);

    const hugeArray = Buffer.concat([u32(4), u64(3_000_000)]);
    assert.match(write('array.gguf', {
      metadata: [{ key: 'general.array', type: 9, value: hugeArray }],
    }).error, /数组长度/);
    const hugeString = Buffer.concat([u64(20_000_000), Buffer.alloc(0)]);
    assert.match(write('string.gguf', {
      metadata: [{ key: 'general.name', type: 8, value: hugeString }],
    }).error, /字符串长度/);
    assert.match(write('tensor-dim.gguf', {
      tensors: [{ name: 'a', dims: [1, 1, 1, 1, 1, 1, 1, 1, 1] }],
    }).error, /维度数/);
    assert.match(write('zero-dim.gguf', {
      tensors: [{ name: 'a', dims: [0] }],
    }).error, /维度/);
    assert.match(write('duplicate-tensor.gguf', {
      tensors: [{ name: 'a', dims: [1] }, { name: 'a', dims: [1] }],
    }).error, /张量名重复/);
    assert.match(write('bad-tensor-name.gguf', {
      tensors: [{ name: '../a', dims: [1] }],
    }).error, /路径/);
    assert.match(write('offset.gguf', {
      tensors: [{ name: 'a', dims: [1], offset: 1000 }],
    }).error, /偏移/);
    assert.match(write('tensor-end.gguf', {
      tensors: [{ name: 'a', dims: [1_000_000_000], type: 0, offset: 0 }],
      data: Buffer.alloc(32),
    }).error, /超出文件数据区/);
    assert.match(write('tensor-block.gguf', {
      tensors: [{ name: 'a', dims: [3], type: 2, offset: 0 }],
    }).error, /块大小/);
  });
});
