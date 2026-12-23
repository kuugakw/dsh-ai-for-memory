import test from 'node:test';
import assert from 'node:assert/strict';
import {
  installSessionWriteRetry,
  isSessionBusyError,
  retrySessionIo,
} from '../lib/session-write-retry.js';

function busy() {
  return Object.assign(new Error("EBUSY: resource busy or locked, open 'session.v4.jsonl.zstd'"), { code: 'EBUSY' });
}

function denied() {
  return Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
}

function fakePersistence(failures = []) {
  return new class {
    constructor() {
      this.failures = failures.slice();
      this.calls = [];
      this.inFlight = 0;
      this.maxInFlight = 0;
    }

    async appendLines(meta, events) {
      this.calls.push({ meta, events, concurrent: this.inFlight });
      this.inFlight += 1;
      this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
      await Promise.resolve();
      this.inFlight -= 1;
      const next = this.failures.shift();
      if (next) throw next;
      return 'written';
    }
  }();
}

test('EBUSY retries the same append until the sharing violation clears', async () => {
  const service = fakePersistence([busy(), busy(), null]);
  const waits = [];
  const install = installSessionWriteRetry(service, {
    delays: [10, 20, 30],
    sleep: async (ms) => { waits.push(ms); },
  });
  try {
    assert.equal(install.installed, true);
    const meta = { id: 'session-test' };
    const events = [{ seq: 1, type: 'assistant/message' }];
    assert.equal(await service.appendLines(meta, events), 'written');
    assert.equal(service.calls.length, 3);
    assert.deepEqual(waits, [10, 20]);
    assert.equal(service.maxInFlight, 1);
    for (const call of service.calls) {
      assert.equal(call.meta, meta);
      assert.equal(call.events, events);
      assert.equal(call.concurrent, 0);
    }
  } finally {
    install.undo();
  }
});

test('only EBUSY is retried; hard permission and I/O errors surface immediately', async () => {
  const service = fakePersistence([denied()]);
  const waits = [];
  const install = installSessionWriteRetry(service, {
    delays: [1, 2],
    sleep: async (ms) => { waits.push(ms); },
  });
  try {
    await assert.rejects(() => service.appendLines({}, []), { code: 'EACCES' });
    assert.equal(service.calls.length, 1);
    assert.deepEqual(waits, []);
  } finally {
    install.undo();
  }
  assert.equal(isSessionBusyError(busy()), true);
  assert.equal(isSessionBusyError(denied()), false);
  assert.equal(isSessionBusyError('EBUSY'), false);
});

test('a persistent EBUSY is bounded and rethrown after the configured retry window', async () => {
  const errors = [busy(), busy(), busy()];
  const service = fakePersistence(errors);
  const waits = [];
  const install = installSessionWriteRetry(service, {
    delays: [5, 7],
    sleep: async (ms) => { waits.push(ms); },
  });
  try {
    await assert.rejects(() => service.appendLines({}, []), (error) => error === errors[2] && error.code === 'EBUSY');
    assert.equal(service.calls.length, 3);
    assert.deepEqual(waits, [5, 7]);
  } finally {
    install.undo();
  }
});

test('the installed wrapper is ref-counted for in-process plugin reloads', async () => {
  const service = fakePersistence([busy()]);
  const original = Object.getPrototypeOf(service).appendLines;
  const options = { delays: [1], sleep: async () => {} };
  const first = installSessionWriteRetry(service, options);
  const wrapped = Object.getPrototypeOf(service).appendLines;
  const second = installSessionWriteRetry(service, options);
  assert.equal(first.installed, true);
  assert.equal(second.installed, true);
  assert.equal(Object.getPrototypeOf(service).appendLines, wrapped);

  second.undo();
  assert.equal(Object.getPrototypeOf(service).appendLines, wrapped);
  assert.equal(await service.appendLines({}, []), 'written');
  assert.equal(service.calls.length, 2);

  first.undo();
  assert.equal(Object.getPrototypeOf(service).appendLines, original);
  service.failures.push(busy());
  await assert.rejects(() => service.appendLines({}, []), { code: 'EBUSY' });
});

test('unsupported persistence shapes fail open instead of breaking plugin startup', async () => {
  const absent = installSessionWriteRetry(undefined);
  assert.equal(absent.installed, false);
  assert.match(absent.reason, /sessionPersistence/);
  assert.doesNotThrow(() => absent.undo());

  const unsupported = installSessionWriteRetry({ appendLines: async () => {} });
  assert.equal(unsupported.installed, false);
  assert.match(unsupported.reason, /appendLines/);

  let calls = 0;
  const result = await retrySessionIo(async () => {
    calls += 1;
    return 'ok';
  }, { delays: [] });
  assert.equal(result, 'ok');
  assert.equal(calls, 1);
});
