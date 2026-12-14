/**
 * Panel chunk wiring: the entry and the locale chunk form the host's
 * package-local chunk protocol.
 *
 * The panel loads its UI strings with `require.async('./client.locales.js')`
 * rather than a synchronous `require`, because the host's 0.2.x module system
 * supports only asynchronous chunks ("entry and chunk outputs cannot
 * synchronously require another relative client*.js output"). This test pins
 * the pieces that make that protocol work: the file name the host serves, the
 * chunk registration id, and the `files` entry that publishes it with the
 * package.
 *
 * Run: node --test test/panel-chunks.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entrySource = fs.readFileSync(path.join(root, 'client.js'), 'utf8');
const chunkSource = fs.readFileSync(path.join(root, 'client.locales.js'), 'utf8');

/** Same name the host's chunk route accepts: client.<name>.js. */
const CLIENT_CHUNK_FILE = /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/;

test('the locale chunk is a file the host route will serve', () => {
  assert.match('client.locales.js', CLIENT_CHUNK_FILE);
  assert.equal(fs.existsSync(path.join(root, 'client.locales.js')), true);
});

test('the package publishes the locale chunk', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.ok(Array.isArray(manifest.files), 'package.json 必须有 files');
  assert.ok(manifest.files.includes('client.locales.js'),
    'package.json 的 files 必须包含 client.locales.js，否则 npm 包缺分片');
});

test('the entry fetches the chunk asynchronously and awaits it', async () => {
  let entry = null;
  const sandbox = { console, window: { __ModuleLoader__: { load(module) { entry = module; } } } };
  vm.createContext(sandbox);
  vm.runInContext(entrySource, sandbox, { filename: 'client.js' });
  assert.ok(entry, 'client.js 应该注册入口模块');
  assert.equal(entry.id, 'dsh-ai-for-memory');
  assert.equal(entry.chunk, undefined, '入口注册不能带 chunk');

  const react = { createElement() { return null; } };
  /** @type {any} */
  const require = (name) => {
    if (name === 'react') return react;
    throw new Error(`unexpected require: ${name}`);
  };
  require.async = async () => ({ STRINGS: { zh: {}, en: {} } });
  const plugin = entry.factory(require);
  assert.equal(plugin.apply.constructor.name, 'AsyncFunction',
    'apply 必须是 async：注册 slot 之前要先等到文案分片');
  assert.ok(entrySource.includes("require.async('./client.locales.js')"),
    '入口必须用 require.async 取分片（0.2.x 只支持异步分片）');
});

test('the chunk registers under the same package with its own file name', () => {
  let chunk = null;
  const sandbox = {
    console,
    window: {
      __ModuleLoader__: {
        load(module) {
          if (module.chunk !== undefined) chunk = module;
        },
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(chunkSource, sandbox, { filename: 'client.locales.js' });
  assert.ok(chunk, 'client.locales.js 应该注册分片');
  assert.equal(chunk.id, 'dsh-ai-for-memory', '分片 id 必须等于包名');
  // The host validates the registration's chunk name with CLIENT_CHUNK_FILE
  // and rejects a `./` prefix: `invalid package-local chunk "./client..."`.
  assert.match(chunk.chunk, CLIENT_CHUNK_FILE, '分片名必须是不带 ./ 的裸文件名');
  assert.equal(chunk.chunk, 'client.locales.js');
  const exports = chunk.factory(() => ({}));
  assert.equal(typeof exports.STRINGS, 'object');
  assert.equal(typeof exports.STRINGS.zh, 'object');
  assert.equal(typeof exports.STRINGS.en, 'object');
});
