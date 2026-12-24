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
const coreSource = fs.readFileSync(path.join(root, 'client.core.js'), 'utf8');
const themeSource = fs.readFileSync(path.join(root, 'client.theme.js'), 'utf8');
const motionSource = fs.readFileSync(path.join(root, 'client.motion.js'), 'utf8');
const componentsSource = fs.readFileSync(path.join(root, 'client.components.js'), 'utf8');
const viewsSource = fs.readFileSync(path.join(root, 'client.views.js'), 'utf8');
const hooksSource = fs.readFileSync(path.join(root, 'client.hooks.js'), 'utf8');
const dashboardSource = fs.readFileSync(path.join(root, 'client.dashboard.js'), 'utf8');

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
  assert.ok(manifest.files.includes('client.core.js'),
    'package.json 的 files 必须包含 client.core.js，否则 npm 包缺核心分片');
  assert.ok(manifest.files.includes('client.theme.js'),
    'package.json 的 files 必须包含 client.theme.js，否则 npm 包缺主题分片');
  assert.ok(manifest.files.includes('client.motion.js'),
    'package.json 的 files 必须包含 client.motion.js，否则 npm 包缺动效分片');
  for (const name of ['client.components.js', 'client.views.js', 'client.hooks.js', 'client.dashboard.js']) {
    assert.ok(manifest.files.includes(name), `package.json 的 files 必须包含 ${name}`);
  }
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
  require.async = async (specifier) => {
    if (specifier === './client.locales.js') return { STRINGS: { zh: {}, en: {} } };
    if (specifier === './client.core.js') {
      return {
        engineSkipFor: () => null,
        formatTime: () => '',
        provenanceLabel: () => '',
        formatBytes: () => '',
        clipPreview: () => '',
        createClientApi: () => ({ apiBase: () => '', callApi: async () => ({}) }),
      };
    }
    if (specifier === './client.theme.js') {
      return { colors: {}, styles: {}, badgeStyle: () => ({}) };
    }
    if (specifier === './client.motion.js') {
      return { installMotionStyles: () => () => {} };
    }
    if (specifier === './client.components.js'
      || specifier === './client.views.js'
      || specifier === './client.hooks.js'
      || specifier === './client.dashboard.js') {
      return { create: () => ({}) };
    }
    throw new Error(`unexpected chunk ${specifier}`);
  };
  const plugin = entry.factory(require);
  assert.equal(plugin.apply.constructor.name, 'AsyncFunction',
    'apply 必须是 async：注册 slot 之前要先等到文案分片');
  assert.ok(entrySource.includes("require.async('./client.locales.js')"),
    '入口必须用 require.async 取分片（0.2.x 只支持异步分片）');
  assert.ok(entrySource.includes("require.async('./client.core.js')"),
    '入口必须用 require.async 取核心分片');
  assert.ok(entrySource.includes("require.async('./client.theme.js')"),
    '入口必须用 require.async 取主题分片');
  assert.ok(entrySource.includes("require.async('./client.motion.js')"),
    '入口必须用 require.async 取动效分片');
  for (const name of ['client.components.js', 'client.views.js', 'client.hooks.js', 'client.dashboard.js']) {
    assert.ok(entrySource.includes(`require.async('./${name}')`),
      `入口必须用 require.async 取 ${name}`);
  }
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

test('the core chunk registers and exposes the helper/API factory', () => {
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
  vm.runInContext(coreSource, sandbox, { filename: 'client.core.js' });
  assert.ok(chunk, 'client.core.js 应该注册分片');
  assert.equal(chunk.id, 'dsh-ai-for-memory');
  assert.match(chunk.chunk, CLIENT_CHUNK_FILE);
  assert.equal(chunk.chunk, 'client.core.js');
  const exports = chunk.factory(() => ({}));
  for (const name of ['engineSkipFor', 'formatTime', 'provenanceLabel', 'formatBytes', 'clipPreview', 'createClientApi']) {
    assert.equal(typeof exports[name], 'function', `${name} must be exported`);
  }
});

test('the theme chunk registers and exposes the shared style objects', () => {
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
  vm.runInContext(themeSource, sandbox, { filename: 'client.theme.js' });
  assert.ok(chunk, 'client.theme.js 应该注册分片');
  assert.equal(chunk.id, 'dsh-ai-for-memory');
  assert.match(chunk.chunk, CLIENT_CHUNK_FILE);
  assert.equal(chunk.chunk, 'client.theme.js');
  const exports = chunk.factory(() => ({}));
  assert.equal(typeof exports.colors, 'object');
  assert.equal(typeof exports.styles, 'object');
  assert.equal(typeof exports.styles.shell, 'object');
  assert.equal(typeof exports.badgeStyle, 'function');
});

test('the motion chunk registers and exposes the stylesheet installer', () => {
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
  vm.runInContext(motionSource, sandbox, { filename: 'client.motion.js' });
  assert.ok(chunk, 'client.motion.js 应该注册分片');
  assert.equal(chunk.id, 'dsh-ai-for-memory');
  assert.match(chunk.chunk, CLIENT_CHUNK_FILE);
  assert.equal(chunk.chunk, 'client.motion.js');
  const exports = chunk.factory(() => ({}));
  assert.equal(typeof exports.installMotionStyles, 'function');
});

for (const [file, source] of [
  ['client.components.js', componentsSource],
  ['client.views.js', viewsSource],
  ['client.hooks.js', hooksSource],
  ['client.dashboard.js', dashboardSource],
]) {
  test(`${file} registers under the package and exposes create(deps)`, () => {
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
    vm.runInContext(source, sandbox, { filename: file });
    assert.ok(chunk, `${file} 应该注册分片`);
    assert.equal(chunk.id, 'dsh-ai-for-memory');
    assert.match(chunk.chunk, CLIENT_CHUNK_FILE);
    assert.equal(chunk.chunk, file);
    const exports = chunk.factory(() => ({}));
    assert.equal(typeof exports.create, 'function', `${file} 必须导出 create(deps)`);
  });
}

test('the entry injects every dependency each UI chunk destructures', () => {
  const baseBlock = /const base = \{([\s\S]*?)\n {8}\};/.exec(entrySource);
  assert.ok(baseBlock, 'entry should build one shared base dependency object');
  const baseKeys = new Set([...baseBlock[1].matchAll(/\b([A-Za-z_$][\w$]*)\b/g)].map((match) => match[1]));
  /** @param {string} source */
  const exportedKeys = (source) => {
    const matches = [...source.matchAll(/return \{ ([A-Za-z0-9_, ]+) \};/g)];
    assert.ok(matches.length > 0, 'chunk should export a named object');
    return new Set(matches.at(-1)[1].split(',').map((part) => part.trim()).filter(Boolean));
  };
  /** @param {string} source */
  const requiredKeys = (source) => {
    const match = /const \{ ([^}]+) \} = deps;/.exec(source);
    assert.ok(match, 'UI chunk should destructure create(deps)');
    return match[1].split(',').map((part) => part.trim()).filter(Boolean);
  };
  const components = exportedKeys(componentsSource);
  const views = exportedKeys(viewsSource);
  const hooks = exportedKeys(hooksSource);
  const checks = [
    ['client.components.js', componentsSource, new Set([...baseKeys])],
    ['client.views.js', viewsSource, new Set([...baseKeys, ...components])],
    ['client.hooks.js', hooksSource, new Set([...baseKeys, ...components])],
    ['client.dashboard.js', dashboardSource, new Set([...baseKeys, ...components, ...views, ...hooks])],
  ];
  for (const [file, source, allowed] of checks) {
    for (const name of requiredKeys(source)) {
      assert.ok(allowed.has(name), `${file} 需要的依赖 ${name} 没有在入口组合里提供`);
    }
  }
});
