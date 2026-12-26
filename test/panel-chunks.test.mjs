/**
 * Panel chunk wiring: the entry and the locale chunks form the host's
 * package-local chunk protocol.
 *
 * The panel loads one language's UI strings with `require.async(localeFile)`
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
const localeSources = new Map([
  ['zh', fs.readFileSync(path.join(root, 'client.locales.zh.js'), 'utf8')],
  ['en', fs.readFileSync(path.join(root, 'client.locales.en.js'), 'utf8')],
]);
const coreSource = fs.readFileSync(path.join(root, 'client.core.js'), 'utf8');
const themeSource = fs.readFileSync(path.join(root, 'client.theme.js'), 'utf8');
const motionSource = fs.readFileSync(path.join(root, 'client.motion.js'), 'utf8');
const componentsSource = fs.readFileSync(path.join(root, 'client.components.js'), 'utf8');
const layersViewSource = fs.readFileSync(path.join(root, 'client.view-layers.js'), 'utf8');
const overviewViewSource = fs.readFileSync(path.join(root, 'client.view-overview.js'), 'utf8');
const diagnosticsViewSource = fs.readFileSync(path.join(root, 'client.view-diagnostics.js'), 'utf8');
const settingsViewSource = fs.readFileSync(path.join(root, 'client.view-settings.js'), 'utf8');
const renderCardsSource = fs.readFileSync(path.join(root, 'client.render-cards.js'), 'utf8');
const hookSources = new Map([
  ['client.hooks-settings.js', fs.readFileSync(path.join(root, 'client.hooks-settings.js'), 'utf8')],
  ['client.hooks-diagnostics.js', fs.readFileSync(path.join(root, 'client.hooks-diagnostics.js'), 'utf8')],
  ['client.hooks-skills.js', fs.readFileSync(path.join(root, 'client.hooks-skills.js'), 'utf8')],
  ['client.hooks-memory.js', fs.readFileSync(path.join(root, 'client.hooks-memory.js'), 'utf8')],
  ['client.hooks-panel.js', fs.readFileSync(path.join(root, 'client.hooks-panel.js'), 'utf8')],
  ['client.hooks-knowledge.js', fs.readFileSync(path.join(root, 'client.hooks-knowledge.js'), 'utf8')],
]);
const dashboardSource = fs.readFileSync(path.join(root, 'client.dashboard.js'), 'utf8');
const dashboardConfirmSource = fs.readFileSync(path.join(root, 'client.dashboard-confirm.js'), 'utf8');

/** Same name the host's chunk route accepts: client.<name>.js. */
const CLIENT_CHUNK_FILE = /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/;

test('the locale chunk is a file the host route will serve', () => {
  for (const name of ['client.locales.zh.js', 'client.locales.en.js']) {
    assert.match(name, CLIENT_CHUNK_FILE);
    assert.equal(fs.existsSync(path.join(root, name)), true);
  }
});

test('the package publishes the locale chunk', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.ok(Array.isArray(manifest.files), 'package.json 必须有 files');
  for (const name of ['client.locales.zh.js', 'client.locales.en.js']) {
    assert.ok(manifest.files.includes(name),
      `package.json 的 files 必须包含 ${name}，否则 npm 包缺分片`);
  }
  assert.ok(manifest.files.includes('client.core.js'),
    'package.json 的 files 必须包含 client.core.js，否则 npm 包缺核心分片');
  assert.ok(manifest.files.includes('client.theme.js'),
    'package.json 的 files 必须包含 client.theme.js，否则 npm 包缺主题分片');
  assert.ok(manifest.files.includes('client.motion.js'),
    'package.json 的 files 必须包含 client.motion.js，否则 npm 包缺动效分片');
  for (const name of [
    'client.components.js', 'client.view-layers.js', 'client.view-overview.js',
    'client.view-diagnostics.js', 'client.view-settings.js', 'client.render-cards.js',
    ...hookSources.keys(), 'client.dashboard-confirm.js', 'client.dashboard.js',
  ]) {
    assert.ok(manifest.files.includes(name), `package.json 的 files 必须包含 ${name}`);
  }
});

test('the entry declares async fetchers for every UI chunk', async () => {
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
    if (specifier === './client.locales.zh.js' || specifier === './client.locales.en.js') {
      return { STRINGS: { zh: {}, en: {} } };
    }
    if (specifier === './client.core.js') {
      return {
        engineSkipFor: () => null,
        formatTime: () => '',
        provenanceLabel: () => '',
        formatBytes: () => '',
        clipPreview: () => '',
        settingsPayload: () => ({}),
        hydrateSettings: () => {},
        settingsMatch: () => true,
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
      || specifier === './client.view-layers.js'
      || specifier === './client.view-overview.js'
      || specifier === './client.view-diagnostics.js'
      || specifier === './client.view-settings.js'
      || specifier === './client.render-cards.js'
      || [...hookSources.keys()].map((name) => `./${name}`).includes(specifier)
      || specifier === './client.dashboard-confirm.js'
      || specifier === './client.dashboard.js') {
      return { create: () => ({}) };
    }
    throw new Error(`unexpected chunk ${specifier}`);
  };
  const plugin = entry.factory(require);
  assert.equal(plugin.apply.constructor.name, 'AsyncFunction',
    'apply 必须是 async：注册 slot 之前要先等到文案分片');
  assert.ok(entrySource.includes("'./client.locales.zh.js'")
    && entrySource.includes("'./client.locales.en.js'")
    && entrySource.includes('require.async(localeFile)'),
  '入口必须按当前语言用 require.async 取对应文案分片（0.2.x 只支持异步分片）');
  assert.ok(entrySource.includes("require.async('./client.core.js')"),
    '入口必须用 require.async 取核心分片');
  assert.ok(entrySource.includes("require.async('./client.theme.js')"),
    '入口必须用 require.async 取主题分片');
  assert.ok(entrySource.includes("require.async('./client.motion.js')"),
    '入口必须用 require.async 取动效分片');
  for (const name of [
    'client.components.js', 'client.view-layers.js', 'client.view-overview.js',
    'client.view-diagnostics.js', 'client.view-settings.js', 'client.render-cards.js',
    ...hookSources.keys(), 'client.dashboard-confirm.js', 'client.dashboard.js',
  ]) {
    assert.ok(entrySource.includes(`require.async('./${name}')`),
      `入口必须用 require.async 取 ${name}`);
  }
});

test('each locale chunk registers under the same package with its own file name', () => {
  for (const [locale, source] of localeSources) {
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
    vm.runInContext(source, sandbox, { filename: `client.locales.${locale}.js` });
    assert.ok(chunk, `client.locales.${locale}.js 应该注册分片`);
    assert.equal(chunk.id, 'dsh-ai-for-memory', '分片 id 必须等于包名');
    // The host validates the registration's chunk name with CLIENT_CHUNK_FILE
    // and rejects a `./` prefix: `invalid package-local chunk "./client..."`.
    assert.match(chunk.chunk, CLIENT_CHUNK_FILE, '分片名必须是不带 ./ 的裸文件名');
    assert.equal(chunk.chunk, `client.locales.${locale}.js`);
    const exports = chunk.factory(() => ({}));
    assert.equal(typeof exports.STRINGS, 'object');
    assert.equal(typeof exports.STRINGS[locale], 'object');
  }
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
  for (const name of ['engineSkipFor', 'formatTime', 'provenanceLabel', 'formatBytes', 'clipPreview', 'createClientApi', 'settingsPayload', 'hydrateSettings', 'settingsMatch']) {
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
  ['client.view-layers.js', layersViewSource],
  ['client.view-overview.js', overviewViewSource],
  ['client.view-diagnostics.js', diagnosticsViewSource],
  ['client.view-settings.js', settingsViewSource],
  ['client.render-cards.js', renderCardsSource],
  ...hookSources.entries(),
  ['client.dashboard-confirm.js', dashboardConfirmSource],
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
  const views = new Set([
    ...exportedKeys(layersViewSource),
    ...exportedKeys(overviewViewSource),
    ...exportedKeys(diagnosticsViewSource),
    ...exportedKeys(settingsViewSource),
  ]);
  const hooks = new Set([
    ...exportedKeys(renderCardsSource),
    ...[...hookSources.values()].flatMap((source) => [...exportedKeys(source)]),
  ]);
  const dashboardConfirm = exportedKeys(dashboardConfirmSource);
  const checks = [
    ['client.components.js', componentsSource, new Set([...baseKeys])],
    ['client.view-layers.js', layersViewSource, new Set([...baseKeys, ...components])],
    ['client.view-overview.js', overviewViewSource, new Set([...baseKeys, ...components])],
    ['client.view-diagnostics.js', diagnosticsViewSource, new Set([...baseKeys, ...components])],
    ['client.view-settings.js', settingsViewSource, new Set([...baseKeys, ...components])],
    ['client.render-cards.js', renderCardsSource, new Set([...baseKeys, ...components])],
    ...[...hookSources.entries()].map(([file, source]) => [file, source, new Set([...baseKeys, ...components])]),
    ['client.dashboard-confirm.js', dashboardConfirmSource, new Set([...baseKeys, ...components])],
    ['client.dashboard.js', dashboardSource, new Set([...baseKeys, ...components, ...views, ...hooks, ...dashboardConfirm])],
  ];
  for (const [file, source, allowed] of checks) {
    for (const name of requiredKeys(source)) {
      assert.ok(allowed.has(name), `${file} 需要的依赖 ${name} 没有在入口组合里提供`);
    }
  }
});
