/**
 * Panel smoke test.
 *
 * `client.js` is not a normal ES module: it calls `window.__ModuleLoader__.load`
 * with a factory that needs `react` and the panel context (`slots`). This test
 * evaluates the file in a VM with that loader stubbed, then runs the factory and
 * `apply()` against a fake context, so a broken import, a throwing top-level
 * statement or a missing slot registration fails in CI instead of only in a
 * browser.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PANEL_ID = 'ai-for-memory';

/**
 * The panel gets React from the DSH client module loader at runtime. Keep this
 * test self-contained instead of importing the dev-only package: a missing
 * `node_modules/react` must not decide whether the panel smoke test runs. The
 * stub only needs the surface used while registering the panel; components are
 * not rendered here.
 */
const React = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children };
  },
  Fragment: Symbol.for('react.fragment'),
  useState(value) {
    return [typeof value === 'function' ? value() : value, () => {}];
  },
  useEffect() {},
  useMemo(factory) {
    return factory();
  },
  useCallback(callback) {
    return callback;
  },
  useRef(value) {
    return { current: value };
  },
};

/**
 * Evaluate the panel entry and, on first request, its locale chunk in one VM
 * context. The fake loader records which registration is the entry and which
 * is a chunk, mirroring the host's `__ModuleLoader__` contract.
 *
 * @param {string} language
 * @param {{initialView?: string, initialSettingsSection?: string}} [options]
 */
function loadClientModule(language = 'zh-CN', options = {}) {
  const source = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
  const viewMarker = "React.useState('overview')";
  const sectionMarker = "React.useState('general')";
  const panelSource = [source, ...fs.readdirSync(ROOT)
    .filter((name) => /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/.test(name))
    .map((name) => fs.readFileSync(path.join(ROOT, name), 'utf8'))].join('\n');
  assert.ok(panelSource.includes(viewMarker), 'initial view marker must exist; update the smoke harness');
  assert.ok(panelSource.includes(sectionMarker), 'initial settings marker must exist; update the smoke harness');
  const patchSource = (text) => text
    .replace(viewMarker, `React.useState('${options.initialView ?? 'overview'}')`)
    .replace(sectionMarker, `React.useState('${options.initialSettingsSection ?? 'general'}')`);
  const entrySource = patchSource(source);
  const entry = { module: null };
  const chunks = new Map();
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    URLSearchParams,
    navigator: { language },
    window: { location: { origin: `http://127.0.0.1:${57579}` } },
  };
  sandbox.globalThis = sandbox;
  sandbox.window.__ModuleLoader__ = {
    load(module) {
      if (module.chunk !== undefined) {
        // The host only accepts a bare `client.*.js` chunk name; a `./` prefix
        // makes `__ModuleLoader__.load` throw and the panel never registers.
        assert.match(module.chunk, /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/,
          `invalid package-local chunk ${JSON.stringify(module.chunk)}`);
        chunks.set(module.chunk, module);
      } else {
        entry.module = module;
      }
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(entrySource, sandbox, { filename: 'client.js' });

  /** @param {string} name */
  const require = (name) => {
    if (name === 'react') return React;
    throw new Error(`unexpected require: ${name}`);
  };
  require.async = async (specifier) => {
    const name = specifier.startsWith('./') ? specifier.slice(2) : specifier;
    let chunk = chunks.get(name);
    if (chunk === undefined) {
      assert.match(name, /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/,
        `invalid package-local chunk ${JSON.stringify(name)}`);
      const chunkPath = path.join(ROOT, name);
      assert.ok(fs.existsSync(chunkPath), `missing chunk ${name}`);
      vm.runInContext(patchSource(fs.readFileSync(chunkPath, 'utf8')), sandbox, { filename: name });
      chunk = chunks.get(name);
    }
    if (chunk === undefined) throw new Error(`missing chunk: ${specifier}`);
    return chunk.factory(require);
  };
  return { entry: entry.module, require };
}

test('the panel module registers a sidebar entry and the main panel', async () => {
  const { entry: module, require } = loadClientModule();
  assert.ok(module, 'window.__ModuleLoader__.load must receive a module');
  assert.equal(module.id, 'dsh-ai-for-memory');
  assert.equal(typeof module.factory, 'function');

  const clientModule = module.factory(require);
  assert.equal(clientModule.inject.length, 2);
  assert.equal(clientModule.inject[0], 'slots');
  assert.equal(clientModule.inject[1], 'sessions');
  assert.equal(typeof clientModule.apply, 'function');

  const registered = [];
  const injected = [];
  const clientCtx = {
    effect(fn) { return fn(); },
    slots: {
      inject(name, fn) {
        injected.push(name);
        return fn();
      },
      register(spec, component) {
        registered.push({ spec, component });
        return () => {};
      },
    },
  };
  await clientModule.apply(clientCtx);

  assert.deepEqual(injected, ['sidebar.panellist', 'main']);
  assert.equal(registered.length, 2);

  const [sidebar, main] = registered;
  assert.equal(sidebar.spec.name, 'sidebar.panellist');
  assert.equal(sidebar.spec.id, PANEL_ID);
  assert.equal(typeof sidebar.spec.label, 'function');
  assert.equal(sidebar.spec.label(), 'AI 记忆');
  assert.equal(typeof sidebar.component, 'function');

  assert.equal(main.spec.name, 'main');
  assert.equal(main.spec.key, PANEL_ID);
  assert.equal(typeof main.component, 'function');

  // Initial render with the host React surface; effects are inert in this
  // harness, so this catches top-level component crashes without a DOM.
  assert.ok(sidebar.component({}));
  assert.ok(await renderMain(main));
});

test('the panel fails with a clear error when the host provides no React', () => {
  const { entry: module } = loadClientModule();
  assert.throws(
    () => module.factory(() => ({})),
    /面板需要 DSH 宿主提供的 React 运行时/,
  );
});

test('the English locale labels the panel "AI for Memory"', async () => {
  const { entry: module, require } = loadClientModule('en-US');
  const registered = [];
  const clientModule = module.factory(require);
  await clientModule.apply({
    effect(fn) { return fn(); },
    slots: {
      inject(_name, fn) { return fn(); },
      register(spec, component) { registered.push({ spec, component }); return () => {}; },
    },
  });
  assert.equal(registered[0].spec.label(), 'AI for Memory');
});

for (const view of ['overview', 'layer', 'diagnostics', 'settings']) {
  test(`the ${view} view renders with no loaded data`, async () => {
    const { entry: module, require } = loadClientModule('zh-CN', { initialView: view });
    const clientModule = module.factory(require);
    const registered = [];
    await clientModule.apply({
      effect(fn) { return fn(); },
      slots: {
        inject(_name, fn) { return fn(); },
        register(spec, component) { registered.push({ spec, component }); return () => {}; },
      },
    });
    const main = registered.find(({ spec }) => spec.name === 'main');
    assert.ok(main, '主面板必须注册');
    // The view chunk is lazy-loaded during the first render; a second render
    // after settling exercises the extracted view component itself.
    assert.ok(await renderMain(main));
  });
}

test('view chunks load lazily when their view is opened', async () => {
  const { entry: module, require } = loadClientModule('zh-CN', { initialView: 'settings' });
  const fetched = [];
  const load = require.async;
  require.async = (specifier) => {
    fetched.push(specifier);
    return load(specifier);
  };
  const clientModule = module.factory(require);
  const registered = [];
  await clientModule.apply({
    effect(fn) { return fn(); },
    slots: {
      inject(_name, fn) { return fn(); },
      register(spec, component) { registered.push({ spec, component }); return () => {}; },
    },
  });
  assert.equal(fetched.some((specifier) => specifier.startsWith('./client.view-')), false,
    'apply must not fetch any view chunk');
  const main = registered.find(({ spec }) => spec.name === 'main');
  await settingsView(main.component({}));
  assert.ok(fetched.includes('./client.view-settings.js'), 'opening settings must fetch its view chunk');
  assert.equal(fetched.filter((specifier) => specifier.startsWith('./client.view-')).length, 1,
    'opening settings must not fetch the other view chunks');
});

for (const section of [
  'general', 'tools', 'conversation', 'retrieval', 'injection', 'models',
  'skills', 'api', 'llama', 'mcp', 'externalApi', 'network', 'advanced', 'capabilities',
]) {
  test(`the settings section ${section} renders with no loaded data`, async () => {
    const { entry: module, require } = loadClientModule('zh-CN', {
      initialView: 'settings',
      initialSettingsSection: section,
    });
    const clientModule = module.factory(require);
    const registered = [];
    await clientModule.apply({
      effect(fn) { return fn(); },
      slots: {
        inject(_name, fn) { return fn(); },
        register(spec, component) { registered.push({ spec, component }); return () => {}; },
      },
    });
    const main = registered.find(({ spec }) => spec.name === 'main');
    assert.ok(main, '主面板必须注册');
    const tree = await renderMain(main);
    const settingsTree = await settingsView(tree);
    assert.ok(settingsTree, `settings section ${section} must render the settings shell`);
    let sections = 0;
    walk(settingsTree, (node) => {
      if (node.type === 'section') sections += 1;
    });
    assert.ok(sections > 0, `settings section ${section} must render at least one card`);
  });
}

test('the locale chunks register under host-valid chunk names', () => {
  for (const locale of ['zh', 'en']) {
    const source = fs.readFileSync(path.join(ROOT, `client.locales.${locale}.js`), 'utf8');
    const match = /chunk:\s*'([^']+)'/.exec(source);
    assert.ok(match, `client.locales.${locale}.js must register a chunk`);
    // Mirrors CLIENT_CHUNK_FILE in the host's client-modules: a bare file name,
    // no `./` prefix and no path segments.
    assert.match(match[1], /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/,
      `chunk name must be a bare client.*.js file, got ${JSON.stringify(match[1])}`);
  }
});

/** @param {any} node @param {(node: any) => void} visit */
function walk(node, visit) {
  if (node === null || typeof node !== 'object') return;
  visit(node);
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) walk(child, visit);
  }
}

/**
 * The view chunks are lazy-loaded on first render. Render once to start the
 * chunk fetch, let the module promise settle, then render the real view.
 *
 * @param {{ component: (props: any) => any }} main
 * @param {any} [props]
 */
async function renderMain(main, props = {}) {
  main.component(props);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  return main.component(props);
}

/**
 * Resolve the lazy SettingsView wrapper, then render the real view component.
 * @param {any} tree
 */
async function settingsView(tree) {
  let found = null;
  walk(tree, (node) => {
    if (found === null && typeof node.type === 'function' && node.props?.isSettings === true) found = node;
  });
  if (found === null) return null;
  let current = found;
  for (let depth = 0; depth < 8; depth += 1) {
    if (!current || typeof current.type !== 'function' || current.props?.isSettings !== true) return current;
    const next = current.type(current.props);
    if (next?.props?.className === 'aim-view-loading') {
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      current = found;
      continue;
    }
    current = next;
  }
  return current;
}

/** @param {any} root @param {string} className */
function byClass(root, className) {
  const rows = [];
  walk(root, (node) => {
    if (typeof node.props?.className === 'string' && node.props.className.split(/\s+/).includes(className)) {
      rows.push(node);
    }
  });
  return rows;
}

async function loadSettingsTree(language, section) {
  const { entry: module, require } = loadClientModule(language, {
    initialView: 'settings',
    initialSettingsSection: section,
  });
  const clientModule = module.factory(require);
  const registered = [];
  await clientModule.apply({
    effect(fn) { return fn(); },
    slots: {
      inject(_name, fn) { return fn(); },
      register(spec, component) { registered.push({ spec, component }); return () => {}; },
    },
  });
  const main = registered.find(({ spec }) => spec.name === 'main');
  return await settingsView(await renderMain(main));
}

test('the shell exposes a persistent top bar and grouped left navigation', async () => {
  const { entry: module, require } = loadClientModule('zh-CN', { initialView: 'overview' });
  const clientModule = module.factory(require);
  const registered = [];
  await clientModule.apply({
    effect(fn) { return fn(); },
    slots: {
      inject(_name, fn) { return fn(); },
      register(spec, component) { registered.push({ spec, component }); return () => {}; },
    },
  });
  const main = registered.find(({ spec }) => spec.name === 'main');
  const tree = await renderMain(main);
  assert.equal(byClass(tree, 'aim-topbar').length, 1, 'the shell must render one persistent top bar');
  const sidebar = byClass(tree, 'aim-sidebar')[0];
  assert.ok(sidebar, 'the shell must render a left sidebar');
  const groupTitles = [];
  walk(sidebar, (node) => {
    if (node.props?.className === 'aim-nav-group-title') groupTitles.push(node.children.join(''));
  });
  assert.deepEqual(groupTitles, ['工作台', '记忆资产', '运行记录', '系统']);
  const active = byClass(sidebar, 'aim-nav-item-on');
  assert.equal(active.length, 1);
  assert.equal(active[0].props['aria-current'], 'page');
});

test('settings renders a grouped left sub-navigation and one save bar for advanced', async () => {
  const { entry: module, require } = loadClientModule('zh-CN', {
    initialView: 'settings',
    initialSettingsSection: 'advanced',
  });
  const clientModule = module.factory(require);
  const registered = [];
  await clientModule.apply({
    effect(fn) { return fn(); },
    slots: {
      inject(_name, fn) { return fn(); },
      register(spec, component) { registered.push({ spec, component }); return () => {}; },
    },
  });
  const main = registered.find(({ spec }) => spec.name === 'main');
  const tree = await renderMain(main);
  const settingsTree = await settingsView(tree);
  assert.ok(settingsTree, 'the settings view must be rendered from the dashboard');
  const nav = byClass(settingsTree, 'aim-settings-nav')[0];
  assert.ok(nav, 'settings must render a left sub-navigation');
  const groupTitles = [];
  walk(nav, (node) => {
    if (node.props?.className === 'aim-settings-group') {
      const title = node.children.find((child) => child && typeof child === 'object');
      groupTitles.push(title?.children?.join('') ?? '');
    }
  });
  assert.deepEqual(groupTitles, ['常规', '记忆与技能', '模型', '集成', '高级']);
  const active = byClass(settingsTree, 'aim-btn').filter((node) => node.props['aria-current'] === 'page');
  assert.equal(active.length, 1);
  assert.equal(active[0].children.join(''), '高级与保留');
  assert.equal(byClass(settingsTree, 'aim-settings-savebar').length, 1);
});

test('settings navigation lists every feature and the save bar matrix matches its owner', async () => {
  const settingsTree = await loadSettingsTree('zh-CN', 'general');
  const nav = byClass(settingsTree, 'aim-settings-nav')[0];
  const navItems = byClass(nav, 'aim-btn');
  const labels = navItems.map((node) => node.children.join(''));
  assert.deepEqual(labels, [
    '常规与存储', '功能与工具', '当前对话',
    '检索', '自动注入', '技能库',
    '模型与引擎', 'llama.cpp', 'API（云端模型）',
    'MCP', '外部 HTTP API', '网络同步',
    '高级与保留', '权限与安全',
  ]);
  for (const item of navItems) {
    assert.equal(item.props.style.borderWidth, '1px');
    assert.equal(item.props.style.borderStyle, 'solid');
    assert.equal(item.props.style.borderColor, 'transparent');
  }
  const networkTree = await loadSettingsTree('zh-CN', 'network');
  for (const toggle of byClass(networkTree, 'aim-switch')) {
    assert.equal(toggle.props.style.borderWidth, '1px');
    assert.equal(toggle.props.style.borderStyle, 'solid');
    assert.ok(toggle.props.style.borderColor, 'switch must keep a border color key in both states');
  }

  const withSaveBar = new Set([
    'general', 'tools', 'retrieval', 'injection', 'models', 'llama',
    'api', 'mcp', 'externalApi', 'advanced', 'capabilities',
  ]);
  for (const section of [
    'general', 'tools', 'conversation', 'retrieval', 'injection', 'models',
    'skills', 'api', 'llama', 'mcp', 'externalApi', 'network', 'advanced', 'capabilities',
  ]) {
    const tree = await loadSettingsTree('zh-CN', section);
    const bars = byClass(tree, 'aim-settings-savebar').length;
    assert.equal(bars, withSaveBar.has(section) ? 1 : 0,
      `settings section ${section} must own ${withSaveBar.has(section) ? 'one' : 'no'} top save bar`);
  }
});
