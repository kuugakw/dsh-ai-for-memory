import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildContextSnapshot,
  collectRecentTurns,
  collectTurns,
  earlierArchiveOf,
  fitRawEvents,
  formatContextMarkdown,
  formatRestoreContext,
  snapshotOfTurns,
} from '../lib/context.js';
import { planPrefixReset, selectTurnsByEmbedding } from '../lib/context-reset-plan.js';
import { createTopicalClear, isContinuationRequest } from '../lib/context-topical-clear.js';
import { createEngineLifecycle, selectEngineModels } from '../lib/context-engine.js';
import { drainContextMaintenance, installContextManagement } from '../lib/context-management.js';
import { normalizeConfig } from '../lib/config.js';
import { normalizeExternal } from '../lib/external.js';
import { memoryContext, writeSource } from '../lib/tool-core.js';
import { fakeSession, offTopicEvents, onTopicEvents, tempRoot } from './helpers.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const restoreText = (record, options) => formatRestoreContext(record, options).text;

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(5);
  }
  return predicate();
}

/* ------------------------------------------------------------------------- */
/* lib/context.js                                                            */
/* ------------------------------------------------------------------------- */

test('collectTurns tolerates malformed rows and keeps plugin notices apart', () => {
  assert.deepEqual(collectTurns(null), []);
  const turns = collectTurns([
    null,
    {},
    { type: 'user/message', data: { content: [{ type: 'text', text: 'orphan without turn/start' }] } },
    { type: 'turn/start', data: {} },
    { type: 'user/message', data: { content: [{ type: 'text', text: 'real request' }] } },
    { type: 'user/message', data: { content: [{ type: 'text', text: 'second line' }, { type: 'image', text: 'ignored' }] } },
    { type: 'user/message', data: { source: { kind: 'ai-for-memory' }, content: [{ type: 'text', text: 'PLUGIN_NOTE' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'thinking' }, { type: 'text', text: 'answer one' }] } } },
    { type: 'assistant/message', data: { content: [{ type: 'text', text: 'top-level answer' }] } },
    { type: 'developer/message', data: { content: [{ type: 'text', text: 'dev instruction' }] } },
    { type: 'turn/end', data: {} },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'turn/end', data: { turn: 2 } },
    { type: 'turn/start', data: { turn: 3 } },
    { type: 'user/message', data: { content: [{ type: 'text', text: 'still running' }] } },
  ].map((event, seq) => (event ? { ...event, seq } : event)));
  assert.equal(turns.length, 2);
  const first = turns[0];
  assert.equal(first.turn, 1, 'a turn without a number falls back to its ordinal');
  assert.equal(first.user, 'real request\nsecond line');
  assert.deepEqual(first.notices, ['PLUGIN_NOTE']);
  assert.equal(first.assistant, 'top-level answer');
  assert.equal(first.text, 'real request\nsecond line\nPLUGIN_NOTE\ntop-level answer');
  assert.equal(first.topicText, 'real request\nsecond line\ntop-level answer');
  assert.ok(first.surfaceSeqs.includes(4), 'every original surface node belongs to the turn');
  assert.equal(turns[1].inFlight, true, 'an open turn is collected but marked in flight');
  assert.equal(turns[1].turn, 3);

  const clipped = collectTurns([
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { content: [{ type: 'text', text: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' }] } },
    { type: 'turn/end', data: { turn: 1 } },
  ], { maxPerMessage: 10 });
  assert.equal(clipped[0].user, 'AB…（中段省略）…Z');
  assert.ok(clipped[0].user.length < 26, 'the per-message clip is applied');
  assert.notEqual(clipped[0].user, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ');
});

test('collectTurns follows chained pruned tool results and rejects malformed replacements', () => {
  const tool = (seq, text, turn, step) => ({
    type: 'tool/result',
    seq,
    data: { turn, step, message: { role: 'tool', content: [{ type: 'text', text }] } },
  });
  const replace = (seq, original, turn = 1, step = 1) => ({
    ...tool(seq, `replacement-${seq}`, turn, step),
    surfaceOp: { op: 'replace', startSeq: original, endSeq: original },
    sourceEventSeqs: [original],
  });
  const events = [
    { type: 'turn/start', data: { turn: 1 }, seq: 0 },
    { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: 'run the check' }] } },
    { type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text: 'checking' }] } } },
    tool(3, 'first', 1, 1),
    { type: 'turn/end', data: { turn: 1 }, seq: 4 },
    replace(5, 3),
    replace(6, 5),
    { type: 'tool/result', seq: 7, data: { turn: 1, step: 1 }, surfaceOp: { op: 'replace', startSeq: 6, endSeq: 6 }, sourceEventSeqs: [] },
    { type: 'tool/result', seq: 8, data: { turn: 1, step: 1 }, surfaceOp: { op: 'replace', startSeq: 6, endSeq: 6 }, sourceEventSeqs: ['6'] },
    replace(9, 6, 2, 1),
    { type: 'tool/result', seq: 10, data: { turn: 1, step: 1 }, surfaceOp: { op: 'replace', startSeq: 0, endSeq: 6 }, sourceEventSeqs: [6] },
    { type: 'tool/result', data: { turn: 1, step: 1 }, surfaceOp: { op: 'replace', startSeq: 6, endSeq: 6 }, sourceEventSeqs: [6] },
  ];
  const turn = collectTurns(events)[0];
  assert.deepEqual(turn.seqs, [1, 2, 3], 'original append addresses stay in seqs');
  assert.deepEqual(turn.surfaceSeqs, [1, 2, 6], 'the tool-result slot resolves to the final replacement');
  const noSeq = collectTurns([{ type: 'turn/start', data: { turn: 1 } }, { type: 'user/message', data: { content: [{ type: 'text', text: 'u' }] } }, { type: 'turn/end', data: { turn: 1 } }])[0];
  assert.deepEqual(noSeq.seqs, [], 'plain fixtures without seq never claim a surface slot');
  assert.deepEqual(noSeq.surfaceSeqs, []);
});

test('context markdown and turn snapshots render partial and notice-only records', () => {
  assert.match(formatContextMarkdown(null), /empty archive/);
  const bare = formatContextMarkdown({ text: 'FALLBACK_BODY', turns: 'not-an-array' });
  assert.match(bare, /FALLBACK_BODY/);
  assert.doesNotMatch(bare, /label:/);

  const rich = formatContextMarkdown({
    context_id: 'c-rich',
    turns: [
      { user: 'question', notices: ['line one\nline two', ''], assistant: 'answer' },
      { turn: 2, notices: ['only a notice'] },
    ],
  });
  assert.match(rich, /## Turn \?/);
  assert.match(rich, /^> line one$/m);
  assert.match(rich, /^> line two$/m);
  assert.match(rich, /^\*\*User\*\*$/m);

  assert.equal(snapshotOfTurns(null), null);
  assert.equal(snapshotOfTurns([{ user: 'no turn number' }]), null);
  const snapshot = snapshotOfTurns([
    { turn: 1, user: 'FIRST', notices: ['NOTE'], assistant: 'LAST' },
    { turn: 2, user: 'SECOND', assistant: 'END' },
  ], { maxChars: 12 });
  assert.ok(snapshot.text.startsWith('…（前 '));
  assert.match(snapshot.text, /已省略/);
  assert.ok(snapshot.text.endsWith('助手：END'));
  assert.ok(snapshot.text.length < '[第 1 轮]\n用户：FIRST\n便条：NOTE\n助手：LAST\n\n[第 2 轮]\n用户：SECOND\n助手：END'.length);
  assert.equal(snapshot.chars, snapshot.text.length);
  assert.equal(snapshot.turnFrom, 1);
  assert.equal(snapshot.turnTo, 2);
  assert.equal(snapshot.turnCount, 2);
  assert.match(snapshotOfTurns([{ turn: 1, user: 'U', notices: ['N'], assistant: 'A' }]).text, /便条：N/);
});

test('recent turn collection stops at non-framed logs and keeps an open turn', () => {
  assert.deepEqual(collectRecentTurns(null), []);
  assert.equal(buildContextSnapshot(null), null);
  assert.deepEqual(collectRecentTurns([{ type: 'turn/end', data: { turn: 1 } }]), []);
  assert.deepEqual(collectRecentTurns([
    { type: 'turn/end', data: { turn: 1 } },
    { type: 'turn/start', data: { turn: 2 } },
    { type: 'user/message', data: { content: [{ type: 'text', text: 'old' }] } },
    { type: 'turn/end', data: { turn: 2 } },
  ]).map((turn) => turn.turn), [2], 'walking backwards stops when no turn/start precedes the end');

  const open = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { content: [{ type: 'text', text: 'open task' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'still working' }] } } },
  ];
  const recent = collectRecentTurns(open, { maxChars: 100000, maxPerMessage: 4000 });
  assert.equal(recent.length, 1);
  assert.equal(recent[0].inFlight, true);
  const snapshot = buildContextSnapshot(open, { maxChars: 5 });
  assert.ok(snapshot);
  assert.match(snapshot.text, /已省略/);
  assert.ok(snapshot.text.endsWith('rking'));
  assert.equal(collectRecentTurns(open, { maxChars: 0, maxPerMessage: 0 }).length, 1, 'bad options fall back to defaults');
});

test('fitRawEvents handles empty input, tiny budgets and unshrinkable rows', () => {
  assert.deepEqual(fitRawEvents(null), []);
  const small = [{ type: 'turn/start', seq: 1, data: { turn: 1 } }];
  assert.deepEqual(fitRawEvents(small), small);
  assert.notEqual(fitRawEvents(small), small, 'a fitting list is still copied');
  assert.deepEqual(fitRawEvents(small, NaN), small);
  assert.deepEqual(fitRawEvents(small, 0), small);

  const many = Array.from({ length: 30 }, (_, seq) => ({ type: 'tool/call', seq, data: { name: `tool-${seq}`, turn: 1 } }));
  const bounded = fitRawEvents(many, 400);
  assert.ok(bounded.length > 0 && bounded.length < many.length, 'old stubs are dropped once the budget cannot hold them');
  assert.equal(bounded[bounded.length - 1].seq, 29, 'the newest event survives the trim');

  const strings = Array.from({ length: 200 }, (_, index) => `short-${index}`);
  const huge = { type: 'tool/result', seq: 1, data: { turn: 1, step: 1, message: { content: strings.map((text) => ({ type: 'text', text })) } } };
  const fitted = fitRawEvents([null, huge, huge], 400);
  assert.equal(fitted[0].type, 'unknown', 'a null row becomes an honest stub');
  assert.equal(fitted[0].clipped, true);
  assert.ok(fitted.some((event) => event && event.clipped === true && typeof event.bytes === 'number'));
  const stubbed = fitRawEvents([huge], 300);
  assert.equal(stubbed.length, 1);
  assert.equal(stubbed[0].clipped, true, 'an event that only grows when clipped falls back to a stub');
  assert.ok(stubbed[0].bytes > 300);
});

test('formatRestoreContext falls back to record.text and to the turns list', () => {
  const textOnly = restoreText({ context_id: 'c-text', text: 'RAW_ONLY_BODY' });
  assert.match(textOnly, /RAW_ONLY_BODY/);
  const clipped = restoreText({ context_id: 'c-text', text: '0123456789ABCDEF' }, { maxChars: 8 });
  assert.match(clipped, /89ABCDEF/);
  assert.match(clipped, /只保留尾部/);
  assert.doesNotMatch(clipped, /01234567/);

  const record = {
    context_id: 'c-page',
    turn_from: 1,
    turn_to: 3,
    turns: [
      { turn: 1, user: 'first question', assistant: 'first answer' },
      { turn: 2, user: 'second question', assistant: 'second answer' },
      { turn: 3, user: 'third question', assistant: 'third answer' },
    ],
  };
  const all = restoreText(record, { maxChars: 100000 });
  assert.match(all, /first question/);
  assert.match(all, /third answer/);
  const page = restoreText(record, { maxChars: 100000, beforeTurn: 3 });
  assert.match(page, /second answer/);
  assert.doesNotMatch(page, /third question/);
  const none = restoreText(record, { maxChars: 100000, beforeTurn: 1 });
  assert.match(none, /第 1 轮之前没有可恢复的内容/);
  const truncated = restoreText(record, { maxChars: 25 });
  assert.match(truncated, /按 25 字符预算恢复最近/);
  assert.match(truncated, /before=4/, 'a clipped boundary turn must be re-fetched in full instead of losing its head');
  const hugeTurn = restoreText({
    context_id: 'c-huge', turns: [{ turn: 1, user: 'X'.repeat(200) }],
  }, { maxChars: 20 });
  assert.match(hugeTurn, /按 20 字符预算恢复最近/);
  assert.match(hugeTurn, /X{20}/);
});

test('formatRestoreContext filters raw events by turn and renders top-level reasoning', () => {
  const rawRecord = {
    context_id: 'c-raw',
    turn_from: 1,
    turn_to: 2,
    raw_events: [
      { type: 'user/message', turn: 1, data: { content: [{ type: 'text', text: 'OLD_RAW_USER' }] } },
      { type: 'assistant/message', turn: 2, data: { turn: 2, message: { content: [{ type: 'text', text: 'RECENT_RAW_ANSWER' }] } } },
    ],
    turns: [],
  };
  const raw = restoreText(rawRecord, { maxChars: 100000 });
  assert.match(raw, /OLD_RAW_USER/);
  assert.match(raw, /RECENT_RAW_ANSWER/);
  const firstPage = restoreText(rawRecord, { maxChars: 100000, beforeTurn: 2 });
  assert.match(firstPage, /OLD_RAW_USER/);
  assert.doesNotMatch(firstPage, /RECENT_RAW_ANSWER/);

  const reasoningRecord = {
    context_id: 'c-think',
    turns: [{ turn: 1, user: 'q', assistant: 'a' }],
    raw_events: [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { turn: 1, content: [{ type: 'text', text: 'question' }] } },
      {
        type: 'assistant/message',
        data: { turn: 1, message: { content: [{ type: 'text', text: 'answer' }], reasoning: 'because top-level reason' } },
      },
    ],
  };
  const reasoned = restoreText(reasoningRecord, { maxChars: 100000, reasoningChars: 500 });
  assert.match(reasoned, /because top-level reason/);
  assert.match(reasoned, /含存档推理摘录/);
  const silent = restoreText(reasoningRecord, { maxChars: 100000, reasoningChars: 20 });
  assert.doesNotMatch(silent, /because top-level reason/);
  assert.doesNotMatch(silent, /含存档推理摘录/);
});

test('earlierArchiveOf and context markdown survive missing metadata', () => {
  assert.equal(earlierArchiveOf(null, []), null);
  assert.equal(earlierArchiveOf({ turn_from: 1 }, []), null);
  assert.equal(earlierArchiveOf({ turn_from: 4 }, null), null);
  assert.equal(earlierArchiveOf({ turn_from: '4' }, [{ context_id: 'a', turn_to: 3 }]), null);
  assert.equal(formatContextMarkdown({ context_id: 'c', turns: [{ turn: 1 }] }).startsWith('# Context archive c'), true);
});

/* ------------------------------------------------------------------------- */
/* lib/context-reset-plan.js                                                */
/* ------------------------------------------------------------------------- */

test('planPrefixReset handles legacy options and missing session surfaces', () => {
  const { session } = fakeSession(offTopicEvents());
  const turns = collectTurns(session.ownEvents());
  assert.equal(planPrefixReset(null, turns, { keepRecentTurns: 1 }), null);
  assert.equal(planPrefixReset({}, turns, { keepRecentTurns: 1 }), null);
  assert.equal(planPrefixReset({ surface: { nodes: [] } }, turns, { keepRecentTurns: 1 }), null);
  assert.equal(planPrefixReset({ surface: { nodes: [1] } }, turns, { keepRecentTurns: 1 }), null);

  const legacy = planPrefixReset(session, turns, 2);
  assert.ok(legacy, 'the numeric legacy form is still accepted');
  assert.equal(legacy.clearedTurns.length, 2);
  assert.equal(legacy.keptTurns.length, 2);
  assert.ok(planPrefixReset(session, turns, null), 'null options fall back to defaults');
  assert.ok(planPrefixReset(session, turns, { keepRecentTurns: 'bogus', keepRecentSteps: 'bogus' }),
    'non-numeric keep counts fall back to their defaults');

  const noEventAt = { surface: { nodes: session.surface.nodes.slice() } };
  const noHook = planPrefixReset(noEventAt, turns, { keepRecentTurns: 1 });
  assert.ok(noHook, 'a session without eventAt can still clear by position');
  assert.equal(noHook.run.startIdx, 0);
});

test('planPrefixReset skips notice-only prefixes unless a completed turn is kept', () => {
  const noticeEvent = (seq, text) => ({
    seq,
    type: 'user/message',
    data: { source: { kind: 'ai-for-memory' }, content: [{ type: 'text', text }] },
  });
  const onlyNotices = {
    surface: { nodes: [10, 11] },
    eventAt: (seq) => (seq === 10 ? noticeEvent(10, 'note one') : noticeEvent(11, 'note two')),
  };
  assert.equal(planPrefixReset(onlyNotices, [{ turn: 1, surfaceSeqs: [10, 11], chars: 1 }], { keepRecentTurns: 0 }), null);

  const mixed = {
    surface: { nodes: [10, 11, 12] },
    eventAt: (seq) => {
      if (seq === 10) return noticeEvent(10, 'old note');
      if (seq === 11) return { seq: 11, type: 'user/message', data: { content: [{ type: 'text', text: 'real request' }] } };
      return { seq: 12, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'real answer' }] } } };
    },
  };
  const plan = planPrefixReset(mixed, [
    { turn: 1, surfaceSeqs: [10], chars: 1 },
    { turn: 2, surfaceSeqs: [11, 12], chars: 50 },
  ], { keepRecentTurns: 1 });
  assert.ok(plan, 'a stale notice before a kept turn is worth replacing');
  assert.deepEqual(plan.run.seqs, [10]);
  assert.deepEqual(plan.clearedTurns.map((turn) => turn.turn), [1]);
  assert.equal(plan.run.chars, 1);
  assert.equal(plan.keptTurns.length, 1);

  const bogusNodes = {
    surface: { nodes: ['not-a-seq', 'also-not'] },
    eventAt: () => ({ type: 'user/message', data: {} }),
  };
  assert.equal(planPrefixReset(bogusNodes, [{ turn: 1, surfaceSeqs: [], chars: 0 }], { keepRecentTurns: 1 }), null,
    'non-integer surface addresses are refused');
});

test('planPrefixReset keeps an in-flight turn without step metadata or only unsafe boundaries', () => {
  const { session } = fakeSession([
    ...onTopicEvents(),
    { type: 'turn/start', data: { turn: 5 } },
    { type: 'user/message', data: { content: [{ type: 'text', text: 'continue the open task' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'working' }] } } },
  ]);
  const turns = collectTurns(session.ownEvents());
  assert.equal(turns.at(-1).inFlight, true);
  const noSteps = planPrefixReset(session, turns, { keepRecentTurns: 1, keepRecentSteps: 2 });
  assert.ok(noSteps, 'an in-flight turn with no step rows keeps its whole preamble');
  assert.equal(noSteps.currentTurn, 5);
  assert.deepEqual(noSteps.clearedTurns.map((turn) => turn.turn), [1, 2, 3]);
  assert.equal(noSteps.keptTurns.some((turn) => turn.inFlight === true), true);

  const { session: unsafe } = fakeSession([
    { type: 'turn/start', data: { turn: 1 } },
    {
      type: 'assistant/message',
      data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 's1' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] } },
    },
    {
      type: 'assistant/message',
      data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 's2' }, { type: 'tool-call', id: 'c2', name: 'read', arguments: '{}' }] } },
    },
    { type: 'tool/result', data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'r2' }] } } },
  ]);
  const unsafeTurns = collectTurns(unsafe.ownEvents());
  assert.equal(planPrefixReset(unsafe, unsafeTurns, { keepRecentTurns: 1, keepRecentSteps: 1 }), null,
    'every step boundary starts on an unanswered tool call, so the whole turn stays');
});

test('embedding selection rejects empty inputs and malformed embedding responses', async () => {
  const endpoint = normalizeExternal({ baseUrl: 'http://mock.local', model: 'mock-embed' });
  assert.equal(await selectTurnsByEmbedding(null, {}, endpoint), null);
  assert.equal(await selectTurnsByEmbedding([null, 'string-row'], {}, endpoint), null);
  assert.equal(await selectTurnsByEmbedding([{ turn: 1, text: '   ' }], {}, endpoint), null);
  assert.equal(await selectTurnsByEmbedding([{ turn: 1, text: 'only recent' }], { keepRecent: 5 }, endpoint), null);

  const failing = async () => new Response('no embeddings here', { status: 500 });
  assert.equal(await selectTurnsByEmbedding(
    [{ turn: 1, text: 'old alpha' }, { turn: 2, text: 'current topic' }],
    { keepRecent: 1, anchorTurns: 1, fetchImpl: failing }, endpoint,
  ), null);

  const short = async (url, init) => {
    const body = JSON.parse(init.body);
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    return new Response(JSON.stringify({ data: inputs.slice(0, 1).map(() => ({ embedding: [1, 0] })) }), { status: 200 });
  };
  assert.equal(await selectTurnsByEmbedding(
    [{ turn: 1, text: 'old alpha' }, { turn: 2, text: 'current topic' }],
    { keepRecent: 1, anchorTurns: 1, fetchImpl: short }, endpoint,
  ), null, 'a vector count mismatch falls back to the local rule');
});

test('embedding selection clamps options and handles a missing candidate text', async () => {
  const endpoint = normalizeExternal({ baseUrl: 'http://mock.local', model: 'mock-embed' });
  const fake = async (url, init) => {
    const body = JSON.parse(init.body);
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    return new Response(JSON.stringify({
      data: inputs.map((text) => {
        const raw = String(text);
        if (raw.includes('current') || raw.includes('alpha')) return { embedding: [1, 0] };
        const number = Number(raw.replace(/\D+/g, ''));
        return { embedding: Number.isFinite(number) && number > 50 ? [1, 0] : [0, 1] };
      }),
    }), { status: 200 });
  };
  const selection = await selectTurnsByEmbedding(
    [{ turn: 1, text: '   ' }, { turn: 2, text: 'alpha topic' }, { turn: 3, text: 'current topic' }],
    { keepRecent: 1, anchorTurns: 1, embeddingThreshold: 0.55, fetchImpl: fake },
    endpoint,
  );
  assert.equal(selection.via, 'embedding');
  assert.deepEqual(selection.anchors, [3]);
  assert.deepEqual(selection.keep.map((turn) => turn.turn), [2, 3]);
  assert.equal(selection.keep[0].keptBy, 'embedding');
  assert.deepEqual(selection.clear.map((turn) => turn.turn), [1]);

  const many = Array.from({ length: 60 }, (_, index) => ({ turn: index + 1, text: `topic ${index + 1}` }));
  const clamped = await selectTurnsByEmbedding(many, {
    keepRecent: 999, anchorTurns: 99, embeddingThreshold: 5, fetchImpl: fake,
  }, endpoint);
  assert.equal(clamped.keepRecent, 50);
  assert.equal(clamped.threshold, 0.99);
  assert.equal(clamped.keep.length, 50);
  assert.equal(clamped.clear.length, 10);
  const defaults = await selectTurnsByEmbedding(many.slice(0, 3), { fetchImpl: fake }, endpoint);
  assert.equal(defaults.keepRecent, 2);
  assert.equal(defaults.threshold, 0.55);
});

/* ------------------------------------------------------------------------- */
/* lib/context-engine.js                                                     */
/* ------------------------------------------------------------------------- */

test('selectEngineModels ignores malformed rows and honors limits and starting status', () => {
  assert.deepEqual(selectEngineModels(null), []);
  assert.deepEqual(selectEngineModels([
    null,
    'not-a-model',
    { id: '' },
    { id: 7, kind: 'embedding' },
    { id: 'vision-1', kind: 'vision' },
    { id: 'chat-only', kind: 'chat' },
  ]), []);
  assert.deepEqual(selectEngineModels([{ id: 'embedding-1', kind: 'embedding' }], {}, new Map(), 0), []);
  assert.deepEqual(selectEngineModels([{ id: 'embedding-1', kind: 'embedding' }], {}, new Map(), '5').map((model) => model.id),
    ['embedding-1'], 'a non-integer limit defaults to one model per kind');
  const starting = selectEngineModels(
    [{ id: 'emb-a', kind: 'embedding' }, { id: 'emb-b', kind: 'embedding' }],
    {},
    new Map([['emb-b', { starting: true }]]),
  );
  assert.deepEqual(starting.map((model) => model.id), ['emb-b'], 'an already starting engine wins over catalog order');
  const chat = selectEngineModels(
    [{ id: 'emb', kind: 'embedding' }, { id: 'rerank', kind: 'Rerank' }, { id: 'chat-gguf', kind: 'chat' }],
    { chat: 'chat-gguf' },
  );
  assert.deepEqual(chat.map((model) => model.id).sort(), ['chat-gguf', 'emb', 'rerank']);
});

test('engine lifecycle defaults are safe and an idle timer in manual mode does nothing', async () => {
  const defaults = createEngineLifecycle({ engineLifecycle: 'manual' }, {});
  defaults.dispose();

  const lifecycle = createEngineLifecycle(
    { engineLifecycle: 'manual' },
    {},
    { engineApi: {}, runnableModels: () => [], endpointGate: { configuredEndpointReachable: async () => false }, turnIdleStopMs: 5 },
  );
  lifecycle.scheduleTurnIdleStop();
  lifecycle.scheduleTurnIdleStop();
  await sleep(30);
  lifecycle.dispose();
});

test('a rejected or failed local engine start enters the cooldown and stops retrying', async () => {
  const started = [];
  const engineApi = {
    clearAutoStartSkip() {},
    idleReleaseStillValid: () => true,
    localEngineStatus: () => [],
    noteAutoStartSkip() {},
    startLocalEngine: async (input) => {
      started.push(input);
      throw new Error('no binary');
    },
    stopLocalEngine: async () => ({ ok: true }),
    turnMayClaimEngine: () => true,
  };
  const lifecycle = createEngineLifecycle(
    { engineLifecycle: 'turn', engineStartCount: 1 },
    {},
    {
      engineApi,
      runnableModels: () => [{ id: 'Embedding/reject', kind: 'embedding', modelsRoot: '/models' }],
      endpointGate: { configuredEndpointReachable: async () => false },
    },
  );
  await lifecycle.ensure('turn');
  await sleep(20);
  await lifecycle.ensure('turn');
  assert.equal(started.length, 1, 'the failed start is not retried before its cooldown expires');
  assert.equal(started[0].modelId, 'Embedding/reject');
  lifecycle.dispose();

  const silentFailures = [];
  const failed = createEngineLifecycle(
    { engineLifecycle: 'turn', engineStartCount: 1 },
    {},
    {
      engineApi: {
        ...engineApi,
        startLocalEngine: async () => ({ ok: false }),
      },
      runnableModels: () => [{ id: 'Embedding/soft-fail', kind: 'embedding', modelsRoot: '/models' }],
      endpointGate: { configuredEndpointReachable: async () => false },
    },
  );
  await failed.ensure('turn');
  await sleep(20);
  silentFailures.push('done');
  assert.deepEqual(silentFailures, ['done']);
  failed.dispose();
});

/* ------------------------------------------------------------------------- */
/* lib/context-topical-clear.js                                              */
/* ------------------------------------------------------------------------- */

function surfaceRangeOf(surface, turn) {
  const seqs = Array.isArray(turn?.surfaceSeqs) ? turn.surfaceSeqs
    : (Array.isArray(turn?.seqs) ? turn.seqs : []);
  if (!surface || seqs.length === 0) return null;
  const indexes = [];
  for (const seq of seqs) {
    const index = surface.position.get(seq);
    if (index === undefined) return null;
    indexes.push(index);
  }
  for (let index = 1; index < indexes.length; index += 1) {
    if (indexes[index] !== indexes[index - 1] + 1) return null;
  }
  return {
    seqs: [...seqs],
    startSeq: seqs[0],
    endSeq: seqs[seqs.length - 1],
    startIdx: indexes[0],
    endIdx: indexes[indexes.length - 1],
  };
}

function testSurfaceIndex(session) {
  const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : null;
  if (!nodes || nodes.length === 0) return null;
  return { nodes, position: new Map(nodes.map((seq, index) => [seq, index])) };
}

function testGroupRuns(session, turns, surface) {
  const resolved = surface ?? testSurfaceIndex(session);
  const runs = [];
  for (const turn of turns) {
    const range = surfaceRangeOf(resolved, turn);
    if (!range) continue;
    const last = runs[runs.length - 1];
    if (last && last.endIdx + 1 === range.startIdx) {
      last.turns.push(turn);
      last.seqs.push(...range.seqs);
      last.endSeq = range.endSeq;
      last.endIdx = range.endIdx;
      last.chars += Number(turn.chars ?? 0);
      last.similarity = Math.max(last.similarity, Number(turn.similarity ?? 0));
    } else {
      runs.push({
        turns: [turn],
        ...range,
        chars: Number(turn.chars ?? 0),
        similarity: Number(turn.similarity ?? 0),
      });
    }
  }
  return runs;
}

/**
 * Minimal createTopicalClear() rig: real turn collection and snapshots, fake
 * surface mutation, and an in-memory store that records the archive calls.
 */
function makeTopicalHarness(events, options = {}) {
  const { session, log, nodes } = fakeSession(events, options.id ?? 'session-clear');
  const statuses = [];
  const saved = [];
  const cleared = [];
  const hooks = {};
  const store = {
    root: options.storeRoot ?? path.join(os.tmpdir(), 'aim-topical-extra-store'),
    saveContext: (data) => {
      saved.push(data);
      return { context_id: options.contextId ?? 'ctx-extra-1' };
    },
    ...(options.store ?? {}),
  };
  const config = {
    similarityThreshold: 0.05,
    keepRecentTurns: 0,
    keepRecentSteps: 0,
    maxClearTurns: 100,
    maxClearChars: 1000000,
    minClearChars: 0,
    contextExternal: false,
    ...(options.config ?? {}),
  };
  const deps = {
    config,
    getService: () => undefined,
    storeOfSession: () => store,
    recorderOf: () => (data) => statuses.push(data),
    sharedStoreOfSession: () => undefined,
    relatedMemoryLines: () => '',
    clearRun: (sess, run, contextId, note) => {
      cleared.push({ run, contextId, note });
      sess.append('user/message', {
        role: 'user',
        source: { kind: 'ai-for-memory', form: 'notice', summary: '上下文清理' },
        content: [{ type: 'text', text: `【上下文清理】${contextId}` }],
      }, { surfaceOp: { op: 'replace', startSeq: run.startSeq, endSeq: run.endSeq }, sourceEventSeqs: run.seqs });
    },
    groupRuns: testGroupRuns,
    surfaceIndex: testSurfaceIndex,
    turnCost: (turn) => Number(turn?.chars ?? 0),
    taskStateOf: () => ({ task: '', taskTurn: null, progress: '', progressTurn: null }),
    noteTaskAnchor: (sess, text, turn) => { hooks.anchor = { text, turn }; },
    noteTaskProgress: (sess, text, turn) => { hooks.progress = { text, turn }; },
    replaceOwnNotice: () => false,
    isDisposed: () => false,
    ...(options.deps ?? {}),
  };
  if (options.withoutTaskStateOf) delete deps.taskStateOf;
  if (options.clearQueues) deps.clearQueues = options.clearQueues;
  return { run: createTopicalClear(deps), deps, session, log, nodes, statuses, saved, cleared, hooks, store, config };
}

test('topical clear records unavailable sessions and empty logs without touching storage', async () => {
  const statuses = [];
  const base = {
    config: { similarityThreshold: 0.05, keepRecentTurns: 1, keepRecentSteps: 0, maxClearTurns: 10, maxClearChars: 1000, minClearChars: 0 },
    getService: () => undefined,
    storeOfSession: () => undefined,
    recorderOf: () => (data) => statuses.push(data),
    sharedStoreOfSession: () => undefined,
    relatedMemoryLines: () => '',
    clearRun: () => {},
    groupRuns: () => [],
    turnCost: () => 0,
  };
  const run = createTopicalClear(base);
  await run(null);
  assert.equal(statuses[0].reason, 'no-session');
  await run({ id: 'no-surface', ownEvents: () => [], append: () => {} });
  assert.match(statuses[1].reason, /不支持清理窗口/);

  const disposed = makeTopicalHarness(onTopicEvents(), { config: { keepRecentTurns: 1 }, deps: { isDisposed: () => true } });
  assert.equal(await disposed.run(disposed.session, { immediate: true }), false);
  assert.equal(disposed.statuses.length, 0, 'a disposed activation does not even record a status');

  const empty = makeTopicalHarness([]);
  assert.notEqual(await empty.run(empty.session, { immediate: true }), true);
  assert.equal(empty.statuses.at(-1).state, 'skipped');
  assert.notEqual(await empty.run(empty.session, { immediate: true, hardReset: true }), true);
  assert.equal(empty.statuses.at(-1).reason, 'empty');
  assert.equal(empty.saved.length, 0);
});

test('topical clear enforces the single-pass budget and minimum-size guard', async () => {
  const limited = makeTopicalHarness(offTopicEvents(), { config: { keepRecentTurns: 2, maxClearTurns: 0 } });
  assert.notEqual(await limited.run(limited.session, { immediate: true }), true);
  assert.equal(limited.statuses.at(-1).reason, '超出单次清理预算');

  const charLimited = makeTopicalHarness(offTopicEvents(), { config: { keepRecentTurns: 2, maxClearChars: 0 } });
  assert.notEqual(await charLimited.run(charLimited.session, { immediate: true }), true);
  assert.equal(charLimited.statuses.at(-1).reason, '超出单次清理预算');

  const tooSmall = makeTopicalHarness(offTopicEvents(), { config: { keepRecentTurns: 2, minClearChars: 1000000 } });
  assert.notEqual(await tooSmall.run(tooSmall.session, { immediate: true }), true);
  assert.equal(tooSmall.statuses.at(-1).reason, '可清理内容太少');
  assert.equal(tooSmall.saved.length, 0);
});

test('hard reset skips a window that keeps every turn and clears a completed prefix', async () => {
  const nothingOld = makeTopicalHarness(onTopicEvents(), { config: { keepRecentTurns: 99 } });
  assert.notEqual(await nothingOld.run(nothingOld.session, { immediate: true, hardReset: true }), true);
  assert.equal(nothingOld.statuses.at(-1).reason, '没有可安全清理的旧轮次');
  assert.equal(nothingOld.saved.length, 0);

  const reset = makeTopicalHarness(onTopicEvents(), { config: { keepRecentTurns: 1 } });
  assert.equal(await reset.run(reset.session, { immediate: true, hardReset: true, hardReload: true }), true);
  assert.equal(reset.statuses.at(-1).state, 'reset');
  assert.equal(reset.saved.length, 1);
  assert.equal(reset.saved[0].turnFrom, 1);
  assert.equal(reset.saved[0].turnTo, 3);
  assert.match(reset.saved[0].model_summary, /【任务续接】/);
  assert.equal(reset.cleared.length, 1);
  assert.ok(reset.cleared[0].run.seqs.length > 0);
  assert.deepEqual(reset.log.filter((event) => event.type === 'turn/start').length, 4);
  assert.ok(reset.log.some((event) => event.type === 'user/message' && event.surfaceOp?.op === 'replace'));
});

test('pressure trimming falls back to chars when the token meter throws', async () => {
  const harness = makeTopicalHarness(onTopicEvents(), {
    config: { keepRecentTurns: 2, contextMaxTokens: 5 },
    deps: { turnCost: () => { throw new Error('meter exploded'); } },
  });
  const changed = await harness.run(harness.session, {
    immediate: true, hardReset: true, pressureTrim: true, taskRequest: '整理发布说明',
  });
  assert.equal(changed, true);
  assert.equal(harness.statuses.at(-1).state, 'reset');
  assert.ok(harness.saved[0].raw_events.length > 0);
});

test('topical clear falls back to taskAnchorOf without taskStateOf and resolves a derived task', async () => {
  const legacy = makeTopicalHarness(onTopicEvents(), {
    config: { keepRecentTurns: 1 },
    withoutTaskStateOf: true,
    deps: { taskAnchorOf: () => 'legacy task anchor' },
  });
  assert.equal(await legacy.run(legacy.session, {
    immediate: true, hardReset: true, hardReload: true, taskRequest: 'legacy task anchor',
  }), true);
  assert.match(legacy.saved[0].model_summary, /legacy task anchor/);

  let state = { task: '', taskTurn: null, progress: '', progressTurn: null };
  const derived = makeTopicalHarness(onTopicEvents(), {
    config: { keepRecentTurns: 1 },
    deps: {
      taskStateOf: () => state,
      noteTaskAnchor: (session, text, turn) => {
        state = { ...state, task: text === '继续' ? 'derived real task' : text, taskTurn: turn };
      },
    },
  });
  assert.equal(await derived.run(derived.session, {
    immediate: true, hardReset: true, hardReload: true, taskRequest: '继续',
  }), true);
  assert.match(derived.saved[0].model_summary, /derived real task/);
});

test('topical clear restores stored progress when no kept assistant text remains', async () => {
  const harness = makeTopicalHarness(onTopicEvents(), {
    config: { keepRecentTurns: 0 },
    deps: {
      taskStateOf: () => ({ task: 'fixed task', taskTurn: 1, progress: 'stored progress', progressTurn: null }),
      noteTaskAnchor: () => {},
      noteTaskProgress: (session, text, turn) => { harness.hooks.progress = { text, turn }; },
    },
  });
  assert.equal(await harness.run(harness.session, {
    immediate: true, hardReset: true, hardReload: true, taskRequest: 'fixed task',
  }), true);
  assert.equal(harness.hooks.progress.text, 'stored progress');
  assert.match(harness.saved[0].model_summary, /stored progress/);
});

test('a broken work-state read never blocks an archive', async () => {
  const harness = makeTopicalHarness(offTopicEvents(), {
    config: { keepRecentTurns: 2 },
    store: {
      loadWorkState: () => { throw new Error('work-state unreadable'); },
      saveWorkState: () => {},
    },
  });
  assert.equal(await harness.run(harness.session, { immediate: true }), true);
  assert.equal(harness.statuses.at(-1).state, 'done');
  assert.equal(harness.saved.length, 1);
  assert.equal(harness.cleared.length, 1);
});

test('an empty-id session still serializes its clear and an async clear without maintenance succeeds', async () => {
  const emptyId = makeTopicalHarness(onTopicEvents(), {
    id: '', config: { keepRecentTurns: 1 }, clearQueues: new Map(),
  });
  assert.equal(await emptyId.run(emptyId.session, { immediate: true, hardReset: true }), true);

  const asyncClear = makeTopicalHarness(offTopicEvents(), {
    config: { keepRecentTurns: 2 },
    deps: {
      getService: (name) => (name === 'agents' ? { get: () => ({ whenIdle: async () => {} }) } : undefined),
    },
  });
  asyncClear.run(asyncClear.session);
  assert.equal(await waitFor(() => asyncClear.statuses.some((status) => status.state === 'done')), true);
  assert.equal(asyncClear.saved.length, 1);
  assert.ok(asyncClear.statuses.some((status) => status.state === 'started'));
});

test('isContinuationRequest accepts empty and acknowledgement-only text', () => {
  assert.equal(isContinuationRequest(null), true);
  assert.equal(isContinuationRequest('...！？'), true);
  assert.equal(isContinuationRequest('好的，继续按原计划'), true);
  assert.equal(isContinuationRequest('continue the current task, please'), true);
  assert.equal(isContinuationRequest('发 0.8.5 版本'), false);
});

/* ------------------------------------------------------------------------- */
/* lib/context-management.js                                                 */
/* ------------------------------------------------------------------------- */

function makeContextHost(options = {}) {
  const root = tempRoot();
  const emptyModels = path.join(root, 'no-models');
  fs.mkdirSync(emptyModels, { recursive: true });
  const handlers = new Map();
  const cleanups = [];
  const services = options.services ?? {};
  const ctx = {
    effect: (fn) => {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return cleanup;
    },
    on: (event, handler) => {
      handlers.set(event, handler);
      return () => { if (handlers.get(event) === handler) handlers.delete(event); };
    },
    get: (name) => services[name],
  };
  const overrides = typeof options.config === 'function'
    ? options.config(root, emptyModels) : (options.config ?? {});
  const config = normalizeConfig({
    root: path.join(root, 'memory'),
    autoEnabled: false,
    autoSnapshot: false,
    autoDecisionLog: false,
    localModelsRoot: emptyModels,
    ...overrides,
  });
  const runtime = options.runtime ?? { counters: new Map(), pending: new Map(), activity: new Map() };
  const deps = {
    registryDir: path.join(root, 'registry'),
    getService: ctx.get,
    ...(options.deps ?? {}),
  };
  installContextManagement(ctx, config, deps, runtime);
  return {
    ctx, handlers, runtime, config, deps, root, memoryRoot: path.join(root, 'memory'), cleanups,
    dispose: () => {
      for (const cleanup of cleanups.splice(0).reverse()) {
        try { cleanup(); } catch { /* cleanup is best effort */ }
      }
    },
    cleanup: () => {
      for (const cleanup of cleanups.splice(0).reverse()) {
        try { cleanup(); } catch { /* cleanup is best effort */ }
      }
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test('pre-step tolerates missing sessions, aborted payloads and a disposed activation', async () => {
  const host = makeContextHost();
  try {
    const preStep = host.handlers.get('agent/pre-step');
    let proceeded = 0;
    const next = () => { proceeded += 1; };
    await preStep(undefined, next);
    await preStep({}, next);
    await preStep({ agent: { session: {} } }, next);
    await preStep({ agent: { session: { id: '' } } }, next);
    assert.equal(proceeded, 4);
    await preStep(undefined);
    const { session } = fakeSession(onTopicEvents(), 'aborted-pre-step');
    await preStep({ agent: { session }, signal: { aborted: true } }, next);
    assert.equal(proceeded, 5);
    host.dispose();
    await preStep({ agent: { session } }, next);
    assert.equal(proceeded, 6, 'a disposed activation still lets the request proceed');
  } finally {
    host.cleanup();
  }
});

test('session events remember model switches, write intents and failures', () => {
  const host = makeContextHost();
  try {
    const onEvent = host.handlers.get('session/event');
    onEvent(null, { type: 'turn/start' });
    onEvent({ id: 'no-event-session' }, null);
    const { session } = fakeSession([], 'event-session');
    const id = session.id;
    onEvent(session, { type: 'model/selection', data: { provider: 'provider-a', model: 'model-a' } });
    assert.equal(host.runtime.modelSelections.get(id), 'provider-a\0model-a');
    assert.equal(host.runtime.modelSwitchHandoffs.has(id), true);
    onEvent(session, { type: 'model/selection', data: { provider: 'provider-a', model: 'model-a' } });
    assert.equal(host.runtime.modelSwitchHandoffs.has(id), true, 'the queued handoff is not duplicated');
    host.runtime.modelSwitchHandoffs.delete(id);
    onEvent(session, { type: 'model/selection', data: { provider: 'provider-a', model: 'model-a' } });
    assert.equal(host.runtime.modelSwitchHandoffs.has(id), false, 'an unchanged selection queues nothing');
    onEvent(session, { type: 'model/selection', data: {} });
    assert.equal(host.runtime.modelSelections.get(id), '\0');
    assert.equal(host.runtime.modelSwitchHandoffs.has(id), true);
    host.runtime.modelSwitchHandoffs.delete(id);
    onEvent(session, { type: 'model/selection', data: {} });
    assert.equal(host.runtime.modelSwitchHandoffs.has(id), true, 'an empty selection queues one handoff');
    onEvent(session, { type: 'model/selection', data: {} });
    assert.equal(host.runtime.modelSwitchHandoffs.has(id), true);

    onEvent(session, { type: 'tool/call', data: { name: 'write', arguments: { path: 'src/extra.js' } } });
    assert.equal(host.runtime.triggerStates.get(id).writes.has('src/extra.js'), true);
    onEvent(session, { type: 'tool/call', data: { name: 'read', arguments: { path: 'ignored' } } });
    assert.equal(host.runtime.triggerStates.get(id).writes.has('ignored'), false);
    onEvent(session, {
      type: 'tool/result',
      data: { message: { content: [{ type: 'text', text: 'Error: kaboom' }] } },
    });
    assert.ok(host.runtime.triggerStates.get(id).pending.size > 0);
    onEvent(session, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'plain answer' }] } } });
    onEvent(session, { type: 'unknown/event', data: {} });
  } finally {
    host.cleanup();
  }
});

test('session created and disposed handlers clean per-session state, including turn-mode engines', async () => {
  const host = makeContextHost({
    config: { engineLifecycle: 'turn' },
  });
  try {
    const onCreated = host.handlers.get('session/created');
    const onEvent = host.handlers.get('session/event');
    const onDisposed = host.handlers.get('session/disposed');
    onCreated(null);
    onCreated({ id: 'subagent-created', header: { parentSession: 'main' } });
    const main = { id: 'main-created', header: { cwd: host.root } };
    onCreated(main);
    assert.equal(fs.existsSync(path.join(host.memoryRoot, 'sessions')), true,
      'a main conversation gets its memory directory');

    const { session } = fakeSession([], 'turn-mode-session');
    onEvent(session, { type: 'assistant/message', data: { message: { content: [] } } });
    onEvent(session, { type: 'turn/start', data: { turn: 1 } });
    assert.equal(host.runtime.activeTurns.has(session.id), true);
    host.runtime.pending.set(session.id, 'manual');
    host.runtime.counters.set(session.id, 2);
    host.runtime.pressureResets.set(session.id, { turn: 1 });
    onDisposed(session);
    assert.equal(host.runtime.activeTurns.has(session.id), false);
    assert.equal(host.runtime.pending.has(session.id), false);
    assert.equal(host.runtime.counters.has(session.id), false);
    assert.equal(host.runtime.pressureResets.has(session.id), false);
    onDisposed(null);
  } finally {
    host.cleanup();
  }
});

test('legacy compaction mode reports an unavailable service and runs an available one', async () => {
  const unavailableHost = makeContextHost({ config: { topicalClear: false } });
  try {
    const { session } = fakeSession(onTopicEvents(), 'legacy-unavailable');
    const store = writeSource(memoryContext(unavailableHost.config,
      { agent: { session } }, unavailableHost.deps, unavailableHost.runtime), 'session').store;
    unavailableHost.runtime.pending.set(session.id, 'manual');
    unavailableHost.handlers.get('session/event')(session, { type: 'turn/end', data: { turn: 4 } });
    await drainContextMaintenance(unavailableHost.runtime);
    assert.equal(store.readCompactionStatus().state, 'unavailable');
    assert.equal(unavailableHost.runtime.pending.has(session.id), false);
  } finally {
    unavailableHost.cleanup();
  }

  const availableHost = makeContextHost({
    config: { topicalClear: false },
    services: {
      agents: { get: () => ({ whenIdle: async () => {} }) },
      compaction: { compactNow: async () => ({ shadowedSeqs: [1, 2], shadowedTokenCount: 7 }) },
    },
  });
  try {
    const { session } = fakeSession(onTopicEvents(), 'legacy-available');
    const store = writeSource(memoryContext(availableHost.config,
      { agent: { session } }, availableHost.deps, availableHost.runtime), 'session').store;
    availableHost.runtime.pending.set(session.id, 'manual');
    availableHost.handlers.get('session/event')(session, { type: 'turn/end', data: { turn: 4 } });
    await drainContextMaintenance(availableHost.runtime);
    assert.equal(await waitFor(() => store.readCompactionStatus()?.state === 'done'), true);
    const status = store.readCompactionStatus();
    assert.equal(status.compacted, 2);
    assert.equal(status.tokens, 7);
  } finally {
    availableHost.cleanup();
  }
});
