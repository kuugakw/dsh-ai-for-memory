import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';

import { encodeZstdLog, readSessionLog, validateSessionEvents, zstdAvailable } from '../lib/session-repair.js';
import { backupFile, conflictReport, publishArtifact, restoreAfterFailedPublish, snapshotMatches } from '../lib/session-log-publish.js';
import { noteLiveSession } from '../lib/activity.js';
import {
  DOCTOR_LOG_NAME, doctorSessions, formatDoctorReport, placeholderArtifact, readProjection, readWorkspaceIndex,
} from '../lib/session-doctor.js';
import { messageShapeError, validateMessageShapes, validateSessionArtifact } from '../lib/session-log-validation.js';

const BUCKET = '--D-ai-~5DE5~4F5C~533A--';
const WORKSPACE = 'D:\\ai\\工作区';
// Writing a session artifact needs zstd (Node 22.15+); the CI matrix also runs Node 20.
const skipZstd = zstdAvailable() ? false : 'requires Node 22.15+ (zstd)';

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aim-doctor-'));
}

/** Header plus the three presets DSH writes for a brand-new session. */
function blankLog(id) {
  return {
    header: {
      type: 'session',
      version: 4,
      id,
      createdAt: 1700000000000,
      cwd: WORKSPACE,
      isSeeded: false,
      delegationDepth: 0,
      agentPreset: 'standard',
    },
    events: [
      { type: 'permission/preset', seq: 0, time: 1700000000000, data: { preset: 'workspace-write' } },
      { type: 'sandbox/mode', seq: 1, time: 1700000000000, data: { mode: 'workspace-write' } },
      { type: 'approval/policy', seq: 2, time: 1700000000000, data: { policy: 'ask' } },
    ],
  };
}

function writeLog(home, id, { header, events }) {
  const file = path.join(home, 'sessions', BUCKET, id, DOCTOR_LOG_NAME);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, encodeZstdLog([
    `${JSON.stringify(header)}\n`,
    events.map((event) => `${JSON.stringify(event)}\n`).join(''),
  ]));
  return file;
}

test('session log rollback only restores bytes it wrote and can use a backup', () => {
  const home = tempHome();
  try {
    const file = path.join(home, 'session.v4.jsonl.zstd');
    const original = Buffer.from('original-bytes', 'utf8');
    const written = Buffer.from('written-bytes', 'utf8');
    fs.writeFileSync(file, written, { mode: 0o600 });
    assert.equal(restoreAfterFailedPublish(file, written, original, ''), true);
    assert.equal(fs.readFileSync(file).equals(original), true);

    fs.writeFileSync(file, written, { mode: 0o600 });
    const bkPath = backupFile(file);
    assert.ok(fs.existsSync(bkPath));
    const backed = Buffer.from('backup-bytes', 'utf8');
    fs.writeFileSync(bkPath, backed, 'utf8');
    assert.equal(restoreAfterFailedPublish(file, written, original, bkPath), true);
    assert.equal(fs.readFileSync(file).equals(backed), true);

    // A concurrent append after our publish must win over rollback.
    fs.writeFileSync(file, Buffer.from('newer-append', 'utf8'), 'utf8');
    assert.equal(restoreAfterFailedPublish(file, written, original, bkPath), false);
    assert.equal(fs.readFileSync(file).equals(Buffer.from('newer-append', 'utf8')), true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('session log publish refuses a changed snapshot and reports conflict', async () => {
  const home = tempHome();
  try {
    const file = path.join(home, 'session.v4.jsonl.zstd');
    const buffer = Buffer.from('before-bytes', 'utf8');
    fs.writeFileSync(file, buffer, { mode: 0o600 });
    const expected = {
      size: fs.statSync(file).size,
      mtimeMs: fs.statSync(file).mtimeMs,
      hash: createHash('sha256').update(buffer).digest('hex'),
    };
    assert.equal(snapshotMatches(file, expected), true);
    assert.equal(snapshotMatches(file, null), false);
    fs.writeFileSync(file, Buffer.from('changed-bytes', 'utf8'), 'utf8');
    assert.equal(snapshotMatches(file, expected), false);
    const res = await publishArtifact(file, Buffer.from('replacement', 'utf8'), async () => ({ ok: true }), expected);
    assert.equal(res.conflict, true, 'a changed log must be refused');
    assert.equal(fs.readFileSync(file).equals(Buffer.from('changed-bytes', 'utf8')), true,
      'refused publish must leave the log untouched');
    const report = conflictReport(file, { header: { id: 's-conflict' } }, 'fingerprint', '写回前');
    assert.equal(report.conflict, true);
    assert.match(report.error, /被追加、替换或删除/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('session lifecycle validation rejects malformed structure at each invariant', () => {
  const v4 = { version: 4, isSeeded: false };
  assert.match(validateSessionEvents({ version: 3 }, []).error, /不支持的会话格式版本/);
  assert.match(validateSessionEvents(v4, [null]).error, /事件不是对象/);
  assert.match(validateSessionEvents(v4, [{ type: 'x', seq: 1 }]).error, /事件序号不连续/);
  assert.match(validateSessionEvents(v4, [{ type: 'user/message', seq: 0, surfaceOp: 'append' }]).error, /data 必须是对象/);
  assert.match(validateSessionEvents(v4, [{ type: 'user/message', seq: 0, data: {} }]).error, /缺少合法的 surfaceOp/);
  assert.match(validateSessionEvents(v4, [
    { type: 'user/message', seq: 0, data: {}, surfaceOp: 'append' },
    { type: 'user/message', seq: 1, data: {}, surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 } },
  ]).error, /replace 区间非法/);
  assert.match(validateSessionEvents(v4, [
    { type: 'user/message', seq: 0, data: {}, surfaceOp: 'append' },
    { type: 'user/message', seq: 1, data: {}, surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 }, sourceEventSeqs: [] },
  ]).error, /未覆盖被遮蔽的节点/);
  assert.equal(validateSessionEvents(v4, [
    { type: 'user/message', seq: 0, data: {}, surfaceOp: 'append' },
    { type: 'user/message', seq: 1, data: {}, surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 }, sourceEventSeqs: [0] },
  ]).ok, true);
  assert.match(validateSessionEvents(v4, [{ type: 'turn/start', seq: 0, data: { turn: 2 } }]).error, /未打开预期回合/);
  assert.match(validateSessionEvents(v4, [{ type: 'turn/end', seq: 0, data: { turn: 1 } }]).error, /turn\/end 与当前/);
  assert.equal(validateSessionEvents(v4, [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, data: { turn: 1 } },
  ]).ok, true);
  assert.match(validateSessionEvents(v4, [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'step/start', seq: 1, data: { turn: 1, step: 2 } },
  ]).error, /step\/start/);
  assert.equal(validateSessionEvents(v4, [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'step/start', seq: 1, data: { turn: 1, step: 1 } },
    { type: 'step/end', seq: 2, data: { turn: 1, step: 1 } },
  ]).ok, true);
  assert.match(validateSessionEvents(v4, [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'step/start', seq: 1, data: { turn: 1, step: 1 } },
    { type: 'assistant/message', seq: 2, surfaceOp: 'append', data: { turn: 1, step: 1, message: { content: [{ type: 'tool-call', id: 't1', name: 'x' }] } } },
    { type: 'step/end', seq: 3, data: { turn: 1, step: 1 } },
  ]).error, /未完成的工具调用/);
  assert.equal(validateSessionEvents(v4, [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'request/header', seq: 1, data: {} },
    { type: 'request/context', seq: 2, data: {} },
    { type: 'turn/end', seq: 3, data: { turn: 1 } },
  ]).ok, true);
  assert.match(validateSessionEvents(v4, [{ type: 'request/header', seq: 0, data: {} }]).error, /不在打开的回合内/);
});

test('message identity validation covers every rejection rule', () => {
  assert.equal(messageShapeError({ type: 'unknown', seq: 0 }), null);
  assert.match(messageShapeError({ type: 'user/message', data: null }), /消息不是对象/);
  assert.match(messageShapeError({ type: 'user/message', data: {} }), /缺少消息 id/);
  assert.match(messageShapeError({ type: 'user/message', data: { id: 'u1', role: 'other', source: { kind: 'user' }, content: [] } }), /role 应为/);
  assert.match(messageShapeError({ type: 'user/message', data: { id: 'u1', role: 'user', content: [] } }), /source\.kind 缺失/);
  assert.equal(messageShapeError({ type: 'user/message', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [] } }), null);
  assert.match(messageShapeError({ type: 'system/message', data: { message: { id: 's1', role: 'system', source: { kind: 'other' }, content: [] } } }), /system-prompt/);
  assert.match(messageShapeError({ type: 'assistant/message', data: { message: { id: 'a1', role: 'assistant', source: { kind: 'other' }, content: [] } } }), /必须是 model/);
  assert.match(messageShapeError({ type: 'assistant/message', data: { message: { id: 'a1', role: 'assistant', source: { kind: 'model' }, content: [] } } }), /缺 provider\/model/);
  assert.equal(messageShapeError({ type: 'assistant/message', data: { message: { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [] } } }), null);
  assert.match(messageShapeError({ type: 'tool/result', data: { message: { id: 'r1', role: 'tool', source: { kind: 'tool' }, content: [] } } }), /缺 callId/);
  assert.match(messageShapeError({ type: 'tool/result', data: { message: { id: 'r1', role: 'tool', source: { kind: 'tool', callId: 'c1' }, content: [], toolCallId: 'c2' } } }), /不一致/);
  assert.equal(messageShapeError({ type: 'tool/result', data: { message: { id: 'r1', role: 'tool', source: { kind: 'tool', callId: 'c1' }, content: [], toolCallId: 'c1' } } }), null);
  assert.match(messageShapeError({ type: 'developer/message', data: { message: { id: 'd1', role: 'developer', source: { kind: 'x' }, content: 'bad' } } }), /content 不是数组/);
  assert.equal(validateMessageShapes([
    { type: 'user/message', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [] } },
  ]).ok, true);
  const bad = validateMessageShapes([{ type: 'user/message', data: {} }]);
  assert.equal(bad.ok, false);
  assert.equal(bad.index, 0);
});

test('session artifact validation uses the installed validator and falls back locally', async () => {
  const header = { version: 4, isSeeded: false };
  const dshOk = await validateSessionArtifact(header, [], { ok: true, known: {}, validate: () => {} });
  assert.deepEqual(dshOk, { ok: true, source: 'dsh' });
  const dshBad = await validateSessionArtifact(header, [], {
    ok: true,
    known: {},
    validate: () => { throw new Error('dsh rejected'); },
  });
  assert.equal(dshBad.ok, false);
  assert.match(dshBad.error, /dsh rejected/);
  const local = await validateSessionArtifact(header, [], null);
  assert.equal(local.ok, true);
  assert.equal(local.source, 'local');
});

function writeIndex(home, sessionIds) {
  const file = path.join(home, 'storages', 'workspace.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: {
      initialized: true,
      defaultWorkspaceId: 'ws-1',
      workspaceIds: ['ws-1'],
      archivedSessionIds: [...sessionIds],
      pinnedSessionIds: [...sessionIds],
    },
    tables: {
      workspaces: {
        'ws-1': {
          path: WORKSPACE,
          title: '工作区',
          sessionIds: [...sessionIds],
          createdAt: '2026-11-07T03:55:49.328Z',
          updatedAt: '2026-11-23T12:55:21.891Z',
        },
      },
    },
  }, null, 2)}\n`, 'utf8');
  return file;
}

function writeProjection(home, id, seq) {
  const file = path.join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({
    version: 7,
    record: {
      identity: { formatVersion: 4, createdAt: 1700000000000, cwd: WORKSPACE, isSeeded: false, inheritedEventCount: 0 },
      rows: {
        turnBoundary: { ver: 2, seq, val: { openTurnStartSeq: null, lastStepStartSeq: null, lastStepBoundary: null, lastTurn: 1 } },
        title: { ver: 1, seq, val: '旧标题' },
        turnOutline: { ver: 2, seq, val: { turns: [{ turn: 1, seq: 0, prompt: 'p', response: '' }], draft: '' } },
      },
    },
  }, null, 2)}\n`, 'utf8');
  return file;
}

test('session doctor: reports a seq gap and truncates it only when asked', { skip: skipZstd }, async () => {
  const home = tempHome();
  try {
    const id = 'session-gap';
    // A valid prefix plus one event carrying a live host's sequence number: the
    // exact shape a restored artifact gets when DSH appends from memory.
    const log = blankLog(id);
    log.events.push({ type: 'session/end-seed', seq: 99, time: 1700000000000, data: {} });
    const file = writeLog(home, id, log);

    const before = await doctorSessions({ env: { DSH_HOME: home }, repairLogs: true });
    assert.equal(before.counts.gap, 1);
    assert.equal(before.counts.ok, 0);
    assert.match(before.rows[0].detail, /第 4 个事件的 seq=99/);
    assert.match(formatDoctorReport(before), /预演/);
    assert.equal(fs.readFileSync(file).length > 0, true);

    const report = await doctorSessions({
      env: { DSH_HOME: home }, repairLogs: true, apply: true, allowLocalValidatorWrite: true,
    });
    assert.equal(report.actions[0].kind, 'truncate');
    // The apply report describes the state after the run: the row is no longer
    // a pending defect, so it must not keep showing up as "gap".
    assert.equal(report.rows[0].state, 'ok');
    assert.equal(report.rows[0].repaired, true);
    assert.match(report.rows[0].detail, /已修复：截断到断点/);
    assert.match(formatDoctorReport(report), /已修复/);
    const after = await doctorSessions({ env: { DSH_HOME: home }, repairLogs: true });
    assert.equal(after.counts.gap, 0);
    const repaired = await readSessionLog(file);
    assert.equal(repaired.events.length, 3);
    assert.deepEqual(validateSessionEvents(repaired.header, repaired.events), { ok: true });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('session doctor: an active/current conversation is never repaired in batch', { skip: skipZstd }, async () => {
  const home = tempHome();
  try {
    const id = 'session-active';
    const log = blankLog(id);
    log.events.push({ type: 'session/end-seed', seq: 99, time: 1700000000000, data: {} });
    const file = writeLog(home, id, log);
    noteLiveSession(id, true);
    const report = await doctorSessions({
      env: { DSH_HOME: home },
      repairLogs: true,
      apply: true,
    });
    assert.equal(report.actions[0].kind, 'skip');
    assert.equal(report.counts.gap, 1);
    const untouched = await readSessionLog(file);
    assert.equal(untouched.events.length, 4);
  } finally {
    noteLiveSession('session-active', false);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('session doctor: a gap log uses its max seq for projection freshness', { skip: skipZstd }, async () => {
  const home = tempHome();
  try {
    const id = 'session-gap-projection';
    const log = blankLog(id);
    log.events.push({ type: 'session/end-seed', seq: 99, time: 1700000000000, data: {} });
    writeLog(home, id, log);
    const projection = writeProjection(home, id, 50);
    const report = await doctorSessions({
      env: { DSH_HOME: home }, repairLogs: false, cache: 'clear', apply: true,
    });
    assert.equal(report.rows[0].state, 'gap');
    assert.equal(report.actions.some((action) => action.kind === 'cache'), false,
      'projection seq 50 is older than the gap log max seq 99 and must stay');
    assert.equal(fs.existsSync(projection), true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('session doctor: a message without an id is reported and repaired in place', { skip: skipZstd }, async () => {
  const home = tempHome();
  try {
    const id = 'session-no-id';
    // Sequence is intact and the turn is closed; the only defect is the message
    // identity, which the seq check cannot see and the format validator accepts.
    const log = blankLog(id);
    log.events.push(
      { type: 'turn/start', seq: 3, time: 1700000000000, data: { turn: 1 } },
      { type: 'step/start', seq: 4, time: 1700000000000, data: { turn: 1, step: 1 } },
      {
        type: 'user/message', seq: 5, time: 1700000000000, surfaceOp: 'append',
        data: { role: 'user', source: { kind: 'ai-for-memory' }, content: [{ type: 'text', text: '恢复的上下文' }] },
      },
      { type: 'step/end', seq: 6, time: 1700000000000, data: { turn: 1, step: 1 } },
      { type: 'turn/end', seq: 7, time: 1700000000000, data: { turn: 1, reason: { kind: 'completed' } } },
    );
    const file = writeLog(home, id, log);

    const before = await doctorSessions({ env: { DSH_HOME: home }, repairLogs: true });
    assert.equal(before.counts.invalid, 1);
    assert.equal(before.counts.ok, 0);
    assert.equal(before.rows[0].state, 'invalid');
    assert.match(before.rows[0].detail, /缺少消息 id/);
    assert.match(formatDoctorReport(before), /消息身份缺失 1/);
    assert.match(formatDoctorReport(before), /预演/);

    const report = await doctorSessions({
      env: { DSH_HOME: home }, repairLogs: true, apply: true, allowLocalValidatorWrite: true,
    });
    assert.equal(report.actions[0].kind, 'identity');
    assert.match(report.actions[0].detail, /补齐 1 条消息的身份/);
    assert.equal(report.rows[0].state, 'ok');
    assert.equal(report.rows[0].repaired, true);
    assert.match(report.rows[0].detail, /已修复：为 1 条消息补上身份/);
    assert.match(formatDoctorReport(report), /已修复/);
    assert.equal(report.counts.invalid, 0);

    const after = await doctorSessions({ env: { DSH_HOME: home }, repairLogs: true });
    assert.equal(after.counts.invalid, 0);
    assert.equal(after.counts.ok, 1);
    const repaired = await readSessionLog(file);
    assert.equal(repaired.events.length, log.events.length);
    assert.equal(typeof repaired.events[5].data.id, 'string');
    assert.ok(repaired.events[5].data.id.length > 0);
    assert.deepEqual(repaired.events[5].data.content, log.events[5].data.content);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('session doctor: reports a log format version it does not know', { skip: skipZstd }, async () => {
  const home = tempHome();
  try {
    const id = 'session-v5';
    const log = blankLog(id);
    log.header.version = 5;
    const file = path.join(home, 'sessions', BUCKET, id, 'session.v5.jsonl.zstd');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, encodeZstdLog([
      `${JSON.stringify(log.header)}\n`,
      log.events.map((event) => `${JSON.stringify(event)}\n`).join(''),
    ]));
    const before = fs.readFileSync(file);

    const report = await doctorSessions({ env: { DSH_HOME: home }, repairLogs: true, apply: true });
    assert.equal(report.rows[0].state, 'unsupported');
    assert.equal(report.counts.unsupported, 1);
    assert.equal(report.actions.length, 0, '不认识的格式不应该被改写');
    assert.deepEqual(fs.readFileSync(file), before);
    assert.match(formatDoctorReport(report), /版本不支持 1/);
    assert.match(formatDoctorReport(report), /升级插件/);

    const dry = await doctorSessions({ env: { DSH_HOME: home }, repairLogs: true });
    assert.match(formatDoctorReport(dry), /升级插件/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('session doctor: a missing log gets a placeholder so the conversation opens', { skip: skipZstd }, async () => {
  const home = tempHome();
  try {
    const id = 'session-ghost';
    writeIndex(home, [id]);

    const preview = await doctorSessions({ env: { DSH_HOME: home } });
    assert.equal(preview.counts.missing, 1);
    assert.equal(fs.existsSync(path.join(home, 'sessions', BUCKET, id)), false);

    const report = await doctorSessions({ env: { DSH_HOME: home }, apply: true, ghosts: 'placeholder' });
    assert.equal(report.actions[0].kind, 'placeholder');
    const file = path.join(home, 'sessions', BUCKET, id, DOCTOR_LOG_NAME);
    const log = await readSessionLog(file);
    assert.equal(log.header.id, id);
    assert.equal(log.events.length, 3);
    assert.deepEqual(validateSessionEvents(log.header, log.events), { ok: true });

    // Re-running must not overwrite the artifact it just wrote.
    const again = await doctorSessions({ env: { DSH_HOME: home }, apply: true, ghosts: 'placeholder' });
    assert.equal(again.counts.missing, 0);
    assert.equal(again.actions.length, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('session doctor: prune removes the dangling index entry and keeps a backup', { skip: skipZstd }, async () => {
  const home = tempHome();
  try {
    const file = writeIndex(home, ['session-ghost', 'session-alive']);
    const alive = blankLog('session-alive');
    writeLog(home, 'session-alive', alive);

    const report = await doctorSessions({ env: { DSH_HOME: home }, apply: true, ghosts: 'prune' });
    assert.equal(report.counts.ok, 1);
    assert.equal(report.counts.missing, 1);
    assert.equal(report.actions.at(-1).kind, 'prune');

    const index = readWorkspaceIndex(file);
    const ids = index.doc.tables.workspaces['ws-1'].sessionIds;
    assert.deepEqual(ids, ['session-alive']);
    assert.deepEqual(index.doc.global.archivedSessionIds, ['session-alive']);
    assert.deepEqual(index.doc.global.pinnedSessionIds, ['session-alive']);
    const backups = fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith('workspace.json.bak-'));
    assert.equal(backups.length, 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('session doctor prunes through the live workspaceRegistry service without workspace.json', { skip: skipZstd }, async () => {
  const home = tempHome();
  try {
    const detached = [];
    const workspace = {
      id: 'ws-live',
      async detachSession(id) { detached.push(id); },
    };
    const registry = {
      environments: {
        mainDirectory(id) { return id === 'env-live' ? path.join(home, 'workspace') : ''; },
      },
      list() {
        return [{
          id: 'ws-live',
          title: '服务工作区',
          defaultEnvironmentId: 'env-live',
          sessionIds: ['ghost-live'],
        }];
      },
      resolveBySession(id) { return id === 'ghost-live' ? workspace : undefined; },
    };
    const report = await doctorSessions({
      env: { DSH_HOME: home },
      apply: true,
      ghosts: 'prune',
      workspaceRegistry: registry,
    });
    assert.equal(report.counts.missing, 1);
    assert.deepEqual(detached, ['ghost-live']);
    assert.ok(report.actions.some((action) => action.kind === 'prune' && /workspaceRegistry/.test(action.detail)));
    assert.equal(fs.existsSync(path.join(home, 'storages', 'workspace.json')), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('session doctor: a projection ahead of its log is moved aside', { skip: skipZstd }, async () => {
  const home = tempHome();
  try {
    const id = 'session-ahead';
    writeLog(home, id, blankLog(id));
    const projection = writeProjection(home, id, 9);
    assert.equal(readProjection(projection).seq, 9);

    const preview = await doctorSessions({ env: { DSH_HOME: home } });
    assert.equal(preview.counts.ok, 1);
    assert.match(preview.rows[0].detail, /投影 seq=9 比日志末尾 2 新/);

    const report = await doctorSessions({ env: { DSH_HOME: home }, apply: true, cache: 'clear' });
    assert.equal(report.actions[0].kind, 'cache');
    assert.equal(fs.existsSync(projection), false);
    const moved = fs.readdirSync(path.dirname(projection)).filter((name) => name.includes('.bak-'));
    assert.equal(moved.length, 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('session doctor reads DSH 0.4 workspace v3 environment paths', () => {
  const home = tempHome();
  try {
    const file = path.join(home, 'storages', 'workspace.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const environmentPath = path.join(home, 'environment-workspace');
    fs.writeFileSync(file, JSON.stringify({
      unit: { name: 'workspace', version: 3 },
      tables: {
        workspaces: {
          'ws-v3': {
            title: '工作区',
            defaultEnvironmentId: 'env-v3',
            sessionIds: ['session-demo'],
          },
        },
        environments: {
          'env-v3': { resources: [{ kind: 'dir', path: environmentPath }] },
        },
      },
    }));
    const index = readWorkspaceIndex(file);
    assert.equal(index.problem, '');
    assert.equal(index.bySession.get('demo')?.workspace, environmentPath);
    assert.equal(index.bySession.get('demo')?.title, '工作区');
    assert.equal(index.bySession.get('demo')?.workspaceId, 'ws-v3');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('session doctor: a dry run writes nothing at all', { skip: skipZstd }, async () => {
  const home = tempHome();
  try {
    writeIndex(home, ['session-ghost']);
    writeProjection(home, 'session-ghost', 5);
    const filesBefore = fs.readdirSync(home, { recursive: true }).sort();

    const report = await doctorSessions({ env: { DSH_HOME: home } });
    assert.equal(report.counts.missing, 1);
    assert.equal(report.counts.projections, 1);
    assert.deepEqual(report.actions, []);
    assert.deepEqual(fs.readdirSync(home, { recursive: true }).sort(), filesBefore);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('session doctor: placeholder artifact is a valid empty session for any id shape', { skip: skipZstd }, async () => {
  for (const id of ['0f0e0d0c-0000-4000-8000-000000000000', 'session-0f0e0d0c-0000-4000-8000-000000000000']) {
    const dir = tempHome();
    try {
      const file = path.join(dir, DOCTOR_LOG_NAME);
      fs.writeFileSync(file, placeholderArtifact({ id, createdAt: 1700000000000, cwd: WORKSPACE }));
      const log = await readSessionLog(file);
      assert.equal(log.header.id.startsWith('session-'), true);
      assert.deepEqual(validateSessionEvents(log.header, log.events), { ok: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

/** Register one memory root holding a scope for `sessionId` reaching `lastTurn`. */
function writeMemoryScope(home, sessionId, lastTurn) {
  const root = path.join(home, 'memory');
  const scope = path.join(root, 'sessions', 's_test');
  fs.mkdirSync(path.join(scope, 'snapshots'), { recursive: true });
  fs.writeFileSync(path.join(scope, 'session.json'), `${JSON.stringify({
    format: 1, session_id: sessionId, key: 's_test', workspace: WORKSPACE,
  }, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(scope, 'snapshots', `auto-snapshot-t${lastTurn}_20260101_000000.json`), '{}\n');
  const registry = path.join(home, 'ai-for-memory', 'roots.json');
  fs.mkdirSync(path.dirname(registry), { recursive: true });
  fs.writeFileSync(registry, `${JSON.stringify({
    version: 1, roots: [{ root, workspace: WORKSPACE, label: '工作区' }],
  }, null, 2)}\n`, 'utf8');
  return scope;
}

test('session doctor: auto keeps archived conversations and prunes the rest', { skip: skipZstd }, async () => {
  const home = tempHome();
  try {
    writeIndex(home, ['session-kept', 'session-forgotten']);
    writeMemoryScope(home, 'session-kept', 42);

    const report = await doctorSessions({ env: { DSH_HOME: home }, apply: true });
    assert.equal(report.ghosts, 'auto');
    assert.equal(report.counts.missing, 2);
    assert.equal(report.counts.withMemory, 1);
    assert.equal(report.plan.keep, 1);
    assert.equal(report.plan.prune, 1);

    assert.equal(fs.existsSync(path.join(home, 'sessions', BUCKET, 'session-kept', DOCTOR_LOG_NAME)), true);
    assert.equal(fs.existsSync(path.join(home, 'sessions', BUCKET, 'session-forgotten')), false);
    const index = readWorkspaceIndex(path.join(home, 'storages', 'workspace.json'));
    assert.deepEqual(index.doc.tables.workspaces['ws-1'].sessionIds, ['session-kept']);
    const kinds = report.actions.map((action) => action.kind);
    assert.deepEqual(kinds, ['placeholder', 'prune']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('session doctor: a log shorter than its memory store is reported', { skip: skipZstd }, async () => {
  const home = tempHome();
  try {
    const id = 'session-short';
    const log = blankLog(id);
    log.events.push(
      { type: 'turn/start', seq: 3, time: 1700000000000, data: { turn: 1 } },
      { type: 'turn/end', seq: 4, time: 1700000000000, data: { turn: 1, reason: { kind: 'completed' } } },
    );
    writeLog(home, id, log);
    writeMemoryScope(home, id, 5);

    const report = await doctorSessions({ env: { DSH_HOME: home } });
    assert.equal(report.rows[0].state, 'ok');
    assert.equal(report.rows[0].logLastTurn, 1);
    assert.equal(report.rows[0].coverageGap, 4);
    assert.match(report.rows[0].detail, /日志只到第 1 轮，插件存档到第 5 轮（日志少 4 轮）/);
    assert.equal(report.plan.coverage, 1);
    assert.match(formatDoctorReport(report), /aim_context restore/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
