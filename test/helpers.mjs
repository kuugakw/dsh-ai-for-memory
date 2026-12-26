// Shared fixtures and small helpers for the split test files.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { normalizeExternal } from '../lib/external.js';
import { encodeZstdLog } from '../lib/session-repair.js';

export function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agm-test-'));
}

/** Minimal well-formed GGUF v3 container (zero metadata/tensors), padded to alignment. */
export function minimalGguf() {
  const buffer = Buffer.alloc(32);
  buffer.write('GGUF', 0, 'ascii');
  buffer.writeUInt32LE(3, 4);
  buffer.writeBigUInt64LE(0n, 8);
  buffer.writeBigUInt64LE(0n, 16);
  return buffer;
}

/** Directory link that needs no admin rights: junction on Windows, symlink elsewhere. */

export function makeDirLink(target, link) {
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

/** Hard link; returns false when the filesystem does not support them. */

export function tryHardLink(target, link) {
  try {
    fs.linkSync(target, link);
    return true;
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV'].includes(error?.code)) return false;
    throw error;
  }
}

/**
 * Restore DSH_HOME exactly. `process.env.DSH_HOME = undefined` stores the
 * string "undefined", which path joins then turn into a relative
 * `undefined/ai-for-memory` directory inside the working tree.
 */

export function restoreDshHome(previous) {
  if (previous === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previous;
}

/** Explicit local endpoint: the product default is now "unconfigured". */

export function localExternal(extra = {}) {
  return normalizeExternal({ baseUrl: 'http://127.0.0.1:8080', ...extra });
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('no free port'))));
    });
  });
}

export function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function fakeExec(cwd) {
  return { agent: { session: { header: { cwd } } } };
}

export const SURFACE_MESSAGE_TYPES = new Set([
  'system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result',
]);

/**
 * Minimal stand-in for a live DSH session: a contiguous event log, a surface
 * node list, and an `append` that honours `surfaceOp: replace` the way the
 * real session fold does. Enough to exercise clearing end to end.
 */

export function fakeSession(events, id = 'session-clear') {
  const log = events.map((event, seq) => ({ ...event, seq }));
  const nodes = log.filter((event) => SURFACE_MESSAGE_TYPES.has(event.type)).map((event) => event.seq);
  const session = {
    id,
    header: { cwd: process.cwd() },
    ownEvents: () => log.slice(),
    surface: { nodes },
    eventAt: (seq) => log[seq],
    deriveEventMessage: (event) => {
      if (!event) return null;
      if (event.type === 'user/message') return event.data;
      if (event.type === 'assistant/message') return event.data.message ?? null;
      return null;
    },
    append(type, data, options = {}) {
      const seq = log.length;
      log.push({ seq, type, data, ...options });
      const op = options.surfaceOp;
      if (op && op.op === 'replace') {
        const start = nodes.indexOf(op.startSeq);
        const end = nodes.indexOf(op.endSeq);
        assert.ok(start >= 0 && end >= start, `replace range ${op.startSeq}-${op.endSeq}`);
        nodes.splice(start, end - start + 1, seq);
      } else if (SURFACE_MESSAGE_TYPES.has(type)) {
        // Log-only events (`compaction/prune`) never join the surface.
        nodes.push(seq);
      }
      return { seq };
    },
  };
  return { session, log, nodes };
}

/** Four turns that all keep talking about the same subject. */

export function onTopicEvents() {
  return [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '上下文清理要按相似度保留高相似度的轮次' }] } },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '相似度高的留下' }] } } },
    { type: 'turn/end', data: { turn: 1 } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '相似度低的老轮次才清出上下文' }] } },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '清出前先存档' }] } } },
    { type: 'turn/end', data: { turn: 2 } },
    { type: 'turn/start', data: { turn: 3 } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '清出的上下文要能 restore 调回' }] } },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '存档就是调回的来源' }] } } },
    { type: 'turn/end', data: { turn: 3 } },
    { type: 'turn/start', data: { turn: 4 } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '继续按相似度清理上下文' }] } },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '明白' }] } } },
    { type: 'turn/end', data: { turn: 4 } },
  ];
}

export function offTopicEvents() {
  return [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '数据库索引的 B+ 树结构怎么设计：订单表已经三千万行，按 created_at 做范围查询要十几秒。先看执行计划，确认有没有走索引，再决定联合索引的列顺序和填充因子' }] } },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '按页大小和填充因子决定；如果查询总是按 status，就把 status 放在第二列，并注意统计信息过期后 ANALYZE 一下。' }] } } },
    { type: 'turn/end', data: { turn: 1 } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '晚餐吃火锅还是烧烤：冰箱里还有番茄和牛腩，但今天不想做饭，想出去吃点热乎的，最好别太辣' }] } },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '都可以，你定；如果想吃清淡一点就选火锅，想快一点就烧烤，记得先看看排队情况' }] } } },
    { type: 'turn/end', data: { turn: 2 } },
    { type: 'turn/start', data: { turn: 3 } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '上下文清理要按相似度来，高的留下' }] } },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '好的，低相似度才清出' }] } } },
    { type: 'turn/end', data: { turn: 3 } },
    { type: 'turn/start', data: { turn: 4 } },
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '继续任务吧，上下文清理删掉的要能恢复' }] } },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '明白，先存档再清理' }] } } },
    { type: 'turn/end', data: { turn: 4 } },
  ];
}

export const zstdAvailable = typeof zlib.zstdCompressSync === 'function' && typeof zlib.zstdDecompressSync === 'function';

/** Write one synthetic DSH artifact under a fake workspace bucket. */

export function writeSyntheticSessionLog(dir, events, headerExtra = {}) {
  const header = {
    type: 'session',
    version: 4,
    id: 'session-synthetic',
    createdAt: 1795173530790,
    cwd: 'C:\\work',
    isSeeded: false,
    delegationDepth: 0,
    ...headerExtra,
  };
  const lines = [`${JSON.stringify(header)}\n`].concat(events.map((event) => `${JSON.stringify(event)}\n`));
  const chunks = [lines[0]];
  for (let index = 1; index < lines.length; index += 2) chunks.push(lines.slice(index, index + 2).join(''));
  const sessionDir = path.join(dir, '--C-work--', 'session-synthetic');
  fs.mkdirSync(sessionDir, { recursive: true });
  const file = path.join(sessionDir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(file, encodeZstdLog(chunks));
  return { file, sessionDir };
}

/** A balanced turn whose only defect is a `developer/message` outside an open step. */

export function eventsWithMisplacedNotice(sourceKind = 'ai-for-memory') {
  return [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: 1, data: { turn: 1, step: 1 } },
    {
      type: 'user/message', seq: 2, time: 1, surfaceOp: 'append',
      data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] },
    },
    {
      type: 'assistant/message', seq: 3, time: 1, surfaceOp: 'append',
      data: {
        turn: 1, step: 1,
        message: {
          id: 'a1', role: 'assistant',
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
          content: [{ type: 'text', text: 'ok' }],
        },
      },
    },
    { type: 'step/end', seq: 4, time: 1, data: { turn: 1, step: 1 } },
    {
      type: 'developer/message', seq: 5, time: 1, surfaceOp: 'append',
      data: {
        turn: 1, step: 2,
        message: {
          id: 'd1', role: 'developer', source: { kind: sourceKind },
          content: [{ type: 'text', text: 'notice' }],
        },
      },
    },
    { type: 'step/start', seq: 6, time: 1, data: { turn: 1, step: 2 } },
    { type: 'step/end', seq: 7, time: 1, data: { turn: 1, step: 2 } },
    { type: 'turn/end', seq: 8, time: 1, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
}

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
