/**
 * Per-turn work must not grow with the whole session: the hot paths scan only
 * the turns they are asked about.
 *
 * Fixed millisecond budgets are machine-dependent and trip on loaded CI
 * runners — the ubuntu + Node 22 job also runs `npm run coverage`, which
 * instruments every line and made these tests fail there without any
 * algorithmic regression. The budget here is a multiple of a reference cost
 * measured in this same process: one full `collectTurns` walk over the log.
 * A slower machine (or coverage instrumentation) inflates both sides together,
 * while an accidental return to a full-log walk per call blows past the
 * multiplier: `summarizeTurnActivity`/`collectTurnDigest` would cost 200x/100x
 * the reference, and 50 snapshots of a full walk are 50x.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeTurnActivity } from '../lib/turn-activity.js';
import { buildContextSnapshot, collectTurns } from '../lib/context.js';
import { collectTurnDigest } from '../lib/auto.js';
import { normalizeConfig } from '../index.js';

const config = normalizeConfig({});

function makeLog(turnCount, stepsPerTurn) {
  const events = [];
  let seq = 0;
  for (let turn = 1; turn <= turnCount; turn += 1) {
    events.push({ type: 'turn/start', seq: ++seq, data: { turn } });
    // A turn with no user text has a tiny `chars`, so the 30k-char snapshot
    // window would cover most of the log and the guard could not tell a
    // windowed walk from a full one.
    events.push({
      type: 'user/message',
      seq: ++seq,
      data: { turn, content: [{ type: 'text', text: `turn ${turn} ask ${'y'.repeat(2000)}` }] },
    });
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

const log = makeLog(300, 300); // 300 turns x 1202 events = 360k events
const lastTurn = 300;
const now = () => Number(process.hrtime.bigint()) / 1e6;
const total = (fn, rounds) => {
  const t0 = now();
  for (let i = 0; i < rounds; i += 1) fn();
  return now() - t0;
};

/**
 * Time one full `collectTurns` walk, warmed up and best-of-three so a warm-up
 * GC pause or another process stealing the CPU does not inflate the reference
 * (an inflated reference would silently loosen the budgets).
 */
function referenceMs() {
  collectTurns(log); // warm the JIT and the event shapes
  const runs = [];
  for (let i = 0; i < 3; i += 1) runs.push(total(() => collectTurns(log), 1));
  runs.sort((a, b) => a - b);
  return runs[1];
}

// Measured on the 360k-event log (one full walk ~15ms): 200 summarize calls
// are ~4x, 100 digests ~1.1x, 50 snapshots ~3.3x (the window is ~22 turns, so
// ~0.07x per call). The budgets keep 5x or more headroom over that; a per-call
// full walk lands at 200x/100x/50x and trips immediately.
const RATIO_SUMMARIZE = 20;
const RATIO_DIGEST = 10;
const RATIO_SNAPSHOT = 20;

test('summarizeTurnActivity reads only the tail', () => {
  summarizeTurnActivity(log, 'bench', lastTurn); // warm-up
  const reference = referenceMs();
  const t = total(() => summarizeTurnActivity(log, 'bench', lastTurn), 200);
  assert.ok(
    t < RATIO_SUMMARIZE * reference,
    `200 calls took ${t.toFixed(0)}ms vs a ${reference.toFixed(0)}ms full walk `
      + `(${(t / reference).toFixed(1)}x, budget ${RATIO_SUMMARIZE}x); per-turn work must not scan the log`,
  );
});

test('turn digest and snapshot stay within the retention window', () => {
  collectTurnDigest(log, 5, config.maxContentChars); // warm-up
  buildContextSnapshot(log, { maxChars: config.maxContextChars }); // warm-up
  const reference = referenceMs();
  const tDigest = total(() => collectTurnDigest(log, 5, config.maxContentChars), 100);
  assert.ok(
    tDigest < RATIO_DIGEST * reference,
    `100 digests took ${tDigest.toFixed(0)}ms vs a ${reference.toFixed(0)}ms full walk `
      + `(${(tDigest / reference).toFixed(1)}x, budget ${RATIO_DIGEST}x)`,
  );
  const tSnapshot = total(() => buildContextSnapshot(log, { maxChars: config.maxContextChars }), 50);
  assert.ok(
    tSnapshot < RATIO_SNAPSHOT * reference,
    `50 snapshots took ${tSnapshot.toFixed(0)}ms vs a ${reference.toFixed(0)}ms full walk `
      + `(${(tSnapshot / reference).toFixed(1)}x, budget ${RATIO_SNAPSHOT}x)`,
  );
});

test('tail-scoped turn summary equals a full scan', () => {
  const summary = summarizeTurnActivity(log, 'bench', lastTurn);
  assert.equal(summary.turn, lastTurn);
  assert.equal(summary.tools[0].name, 'read');
  assert.equal(summary.tools[0].count, 300);
});
