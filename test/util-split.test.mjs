import test from 'node:test';
import assert from 'node:assert/strict';

import * as util from '../lib/util.js';
import * as asyncUtils from '../lib/async-utils.js';
import * as errors from '../lib/errors.js';
import * as fileIo from '../lib/file-io.js';
import * as fileLocks from '../lib/file-locks.js';
import * as fsPrimitives from '../lib/fs-primitives.js';
import * as ids from '../lib/ids.js';
import * as constants from '../lib/memory-constants.js';
import * as redaction from '../lib/redaction.js';
import * as text from '../lib/text.js';

test('the util compatibility facade re-exports the split domain implementations', () => {
  assert.equal(util.KINDS, constants.KINDS);
  assert.equal(util.SCHEMA_VERSION, constants.SCHEMA_VERSION);
  assert.equal(util.hash40, ids.hash40);
  assert.equal(util.errorMessage, errors.errorMessage);
  assert.equal(util.ensureDir, fsPrimitives.ensureDir);
  assert.equal(util.withFileLockSync, fileLocks.withFileLockSync);
  assert.equal(util.writeJson, fileIo.writeJson);
  assert.equal(util.redactSecrets, redaction.redactSecrets);
  assert.equal(util.clip, text.clip);
  assert.equal(util.sleep, asyncUtils.sleep);
});

test('sleep yields and resolves asynchronously', async () => {
  const result = asyncUtils.sleep(1);
  assert.equal(typeof result.then, 'function');
  await result;
});
