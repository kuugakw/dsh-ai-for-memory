import assert from 'node:assert/strict';
import test from 'node:test';

import { ownEventsOf } from '../lib/own-events.js';

test('ownEventsOf reuses the snapshot while the event list length is unchanged', () => {
  let calls = 0;
  const session = {
    events: [{ type: 'turn/end' }],
    ownEvents() {
      calls += 1;
      return this.events.slice();
    },
  };
  const first = ownEventsOf(session);
  const second = ownEventsOf(session);
  assert.equal(calls, 1);
  assert.equal(second.length, 1);
  // Same array instance: one turn fires several hooks, and none of them may
  // trigger another full copy of the log.
  assert.ok(first === second);

  session.events.push({ type: 'turn/end' });
  const third = ownEventsOf(session);
  assert.equal(calls, 2);
  assert.equal(third.length, 2);
});

test('ownEventsOf falls back to ownEvents() when the session has no event array', () => {
  let calls = 0;
  const session = {
    ownEvents() {
      calls += 1;
      return [{ type: 'noop' }];
    },
  };
  assert.equal(ownEventsOf(session).length, 1);
  assert.equal(ownEventsOf(session).length, 1);
  assert.equal(calls, 2);
});

test('ownEventsOf tolerates missing or throwing sessions', () => {
  assert.deepEqual(ownEventsOf(null), []);
  assert.deepEqual(ownEventsOf({}), []);
  const throwing = {
    events: [],
    ownEvents() {
      throw new Error('corrupt log');
    },
  };
  assert.deepEqual(ownEventsOf(throwing), []);
});
