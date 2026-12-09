/**
 * Per-turn work must not grow with the whole session: the hot paths scan only
 * the turns they are asked about. These bounds are deliberately generous (about
 * 10x the measured cost on a 90k-event log) so they only catch an accidental
 * return to a full-log walk, not normal jitter.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeTurnActivity } from '../lib/turn-activity.js';
import { buildContextSnapshot } from '../lib/context.js';
import { collectTurnDigest } from '../lib/auto.js';
import { normalizeConfig } from '../index.js';

const config = normalizeConfig({});

function makeLog(turnCount, stepsPerTurn) {
  const events = [];
  let seq = 0;
  for (let turn = 1; turn <= turnCount; turn += 1) {
    events.push({ type: 'turn/start', seq: ++seq, data: { turn } });
    for (let step = 0; step < stepsPerTurn; step += 1) {
      events.push({
        type: 'step/start',
        seq: ++seq,
        data: { turn, step, id: `s${turn}-${step}` },
      });
      events.push({
        type: 'assistant/message',
        seq: ++seq,
        data: {
          turn,
          step,
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: `turn ${turn} step ${step} ${'x'.repeat(80)}` },
              { type: 'tool-call', id: `c${turn}-${step}`, name: 'read', arguments: '{"file_path":"x"}' },
            ],
          },
        },
      });
      events.push({
        type: 'tool/call',
        seq: ++seq,
        data: { turn, step, callId: `c${turn}-${step}`, name: 'read' },
      });
      events.push({
        type: 'tool/result',
        seq: ++seq,
        data: { turn, step, callId: `c${turn}-${step}`, content: 'ok' },
      });
    }
    events.push({ type: 'turn/end', seq: ++seq, data: { turn } });
  }
  return events;
}

const log = makeLog(300, 300); // 300 turns x 1201 events = 360k events
const lastTurn = 300;
const now = () => Number(process.hrtime.bigint()) / 1e6;
const total = (fn, rounds) => {
  const t0 = now();
  for (let i = 0; i < rounds; i += 1) fn();
  return now() - t0;
};

test('summarizeTurnActivity reads only the tail', () => {
  const t = total(() => summarizeTurnActivity(log, 'bench', lastTurn), 200);
  assert.ok(t < 2000, `200 calls took ${t.toFixed(0)}ms; a full-log walk would need >10s`);
});

test('turn digest and snapshot stay within the retention window', () => {
  const tDigest = total(() => collectTurnDigest(log, 5, config.maxContentChars), 100);
  assert.ok(tDigest < 2000, `100 digests took ${tDigest.toFixed(0)}ms`);
  const tSnapshot = total(() => buildContextSnapshot(log, { maxChars: config.maxContextChars }), 50);
  assert.ok(tSnapshot < 2000, `50 snapshots took ${tSnapshot.toFixed(0)}ms`);
});

test('tail-scoped turn summary equals a full scan', () => {
  const summary = summarizeTurnActivity(log, 'bench', lastTurn);
  assert.equal(summary.turn, lastTurn);
  assert.equal(summary.tools[0].name, 'read');
  assert.equal(summary.tools[0].count, 300);
});
