/**
 * Architecture invariants: dependency direction, a cycle-free module graph and
 * a single wiring entry.
 *
 * Behaviour tests cannot see these: a store module importing the panel API
 * still passes unit tests but couples the storage layer to HTTP handlers, and a
 * cycle only fails once load order happens to matter. The rules stay narrow on
 * purpose — each one encodes a seam that the code already respects today, so a
 * failure means the seam was crossed, not that the rule was too strict.
 *
 * Run: node --test test/architecture.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readPanelSources } from './panel-sources.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const libDir = path.join(root, 'lib');

/** Every lib module name (`x.js`), sorted. */
function moduleNames() {
  return fs.readdirSync(libDir).filter((name) => name.endsWith('.js')).sort();
}

/**
 * Relative lib imports of one file. Bare specifiers (node builtins) are not
 * part of the module graph this test owns.
 *
 * @param {string} text
 */
function relativeImports(text) {
  return [...text.matchAll(/from\s+['"]\.\/([^'"]+)['"]/g)].map((match) => match[1]);
}

/** @returns {Map<string, string[]>} module name -> lib deps (only existing files) */
function libGraph() {
  const graph = new Map();
  for (const name of moduleNames()) {
    const text = fs.readFileSync(path.join(libDir, name), 'utf8');
    graph.set(name, relativeImports(text).filter((dep) => fs.existsSync(path.join(libDir, dep))));
  }
  return graph;
}

test('the lib module graph has no import cycles', () => {
  const graph = libGraph();
  /** @type {Map<string, number>} 0 unvisited, 1 on stack, 2 done */
  const state = new Map(moduleNames().map((name) => [name, 0]));
  const stack = [];
  const cycles = [];
  /** @param {string} name */
  const visit = (name) => {
    state.set(name, 1);
    stack.push(name);
    for (const dep of graph.get(name) ?? []) {
      if (state.get(dep) === 0) visit(dep);
      else if (state.get(dep) === 1) {
        cycles.push(stack.slice(stack.indexOf(dep)).concat(dep).join(' -> '));
      }
    }
    stack.pop();
    state.set(name, 2);
  };
  for (const name of moduleNames()) {
    if (state.get(name) === 0) visit(name);
  }
  assert.deepEqual(cycles, [], `发现循环依赖：\n${cycles.join('\n')}`);
});

test('every lib module is reachable from the plugin entry', () => {
  const graph = libGraph();
  const entry = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
  const seeds = relativeImports(entry)
    .filter((dep) => dep.startsWith('lib/'))
    .map((dep) => dep.slice('lib/'.length))
    .filter((dep) => fs.existsSync(path.join(libDir, dep)));
  const seen = new Set();
  const queue = [...seeds];
  while (queue.length > 0) {
    const name = queue.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    for (const dep of graph.get(name) ?? []) queue.push(dep);
  }
  // Worker entry points are spawned by URL (cpu-pool, retrieval-async, …) and
  // are deliberately not imported by the main graph.
  // util.js is the legacy compatibility facade: production modules import the
  // split domains directly, while tests/external callers still use this entry.
  const orphans = moduleNames().filter((name) => !seen.has(name) && !name.endsWith('-worker.js') && name !== 'util.js');
  assert.deepEqual(orphans, [], `index.js 不可达的 lib 模块：${orphans.join(', ')}`);
});

test('the storage layer never imports the integration layer', () => {
  const graph = libGraph();
  const integration = /^(api|api-|tools|tools-|tool-core|context-management|mcp)(\.js)?$/;
  const violations = [];
  for (const [name, deps] of graph) {
    if (!name.startsWith('store-')) continue;
    for (const dep of deps) {
      if (integration.test(dep)) violations.push(`${name} -> ${dep}`);
    }
  }
  assert.deepEqual(violations, [], `存储层依赖了集成层：${violations.join(', ')}`);
});

test('store domain layers are composed without importing each other', () => {
  const graph = libGraph();
  const layers = [
    'store-archive.js',
    'store-retention.js',
    'store-snapshot.js',
    'store-context.js',
    'store-decisions.js',
    'store-knowledge.js',
    'store-relations.js',
  ];
  const violations = [];
  for (const name of layers) {
    for (const dep of graph.get(name) ?? []) {
      if (dep.startsWith('store-') && dep !== 'store-core.js') violations.push(`${name} -> ${dep}`);
    }
  }
  assert.deepEqual(
    violations,
    [],
    `store 各领域层只能由 store.js 组合，不能再互相继承或导入：${violations.join(', ')}`,
  );
});

test('only tool modules import the tool compatibility facade', () => {
  const graph = libGraph();
  const violations = [];
  for (const [name, deps] of graph) {
    if (name === 'tool-core.js' || name.startsWith('tools')) continue;
    if (deps.includes('tool-core.js')) violations.push(`${name} -> tool-core.js`);
  }
  assert.deepEqual(
    violations,
    [],
    `非工具模块必须直接依赖 memory-context / retrieval-orchestrator / tool-format / tool-adapter，不能依赖兼容门面：${violations.join(', ')}`,
  );
});

test('the tool domain modules keep their one-way dependency order', () => {
  const graph = libGraph();
  const forbidden = {
    'tool-adapter.js': ['memory-context.js', 'tool-format.js', 'retrieval-orchestrator.js', 'tool-core.js'],
    'memory-context.js': ['tool-format.js', 'retrieval-orchestrator.js', 'tool-core.js'],
    'tool-format.js': ['retrieval-orchestrator.js', 'tool-core.js'],
    'retrieval-orchestrator.js': ['tool-core.js'],
  };
  const violations = [];
  for (const [name, blocked] of Object.entries(forbidden)) {
    for (const dep of graph.get(name) ?? []) {
      if (blocked.includes(dep)) violations.push(`${name} -> ${dep}`);
    }
  }
  assert.deepEqual(
    violations,
    [],
    `工具领域模块不能反向依赖上层：${violations.join(', ')}`,
  );
});

test('lib modules import the util domains, not the compatibility facade', () => {
  const graph = libGraph();
  const violations = [];
  for (const [name, deps] of graph) {
    if (name === 'util.js') continue;
    if (deps.includes('util.js')) violations.push(`${name} -> util.js`);
  }
  assert.deepEqual(
    violations,
    [],
    `lib 模块必须直接导入 memory-constants / ids / errors / file-io / file-locks / redaction 等域模块，不能依赖 util.js 兼容门面：${violations.join(', ')}`,
  );
});

test('the entry is the only place that wires hooks and the panel API', () => {
  const graph = libGraph();
  const importers = (target) => [...graph.entries()]
    .filter(([, deps]) => deps.includes(target))
    .map(([name]) => name);
  assert.deepEqual(importers('api.js'), [], 'lib/api.js 只能由 index.js 装配');
  assert.deepEqual(importers('context-management.js'), [], 'lib/context-management.js 只能由 index.js 装配');
  const entry = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
  assert.match(entry, /from '\.\/lib\/api\.js'/, 'index.js 必须装配面板 API');
  assert.match(entry, /from '\.\/lib\/context-management\.js'/, 'index.js 必须装配上下文钩子');
});

test('the panel bundle stays standalone', () => {
  const client = readPanelSources();
  assert.equal(
    /require\(\s*['"]\.\/lib\//.test(client) || /from\s+['"]\.\/lib\//.test(client),
    false,
    'client 分片是 DSH 面板的 module-loader 脚本，不能 import lib 模块',
  );
});

test('the panel API never calls a synchronous store write', () => {
  // Writes take the cross-process file lock. The sync variant waits for it on
  // the event loop (Atomics.wait), so a route must go through `runOnStore`,
  // which prefers the `*Async` twin.
  const writeMethods = [
    'remember', 'verifyKnowledge', 'editKnowledge', 'forgetKnowledge', 'unverifyKnowledge',
    'recordPendingPromotion', 'clearPendingPromotionFor', 'saveContext', 'recordDecision',
    'snapshot', 'stage', 'archive', 'pruneRetention', 'promoteKnowledge', 'sweepExpired',
    'restoreExpired', 'restoreSnapshot',
  ];
  const routeFiles = fs.readdirSync(libDir).filter((name) => name.startsWith('api-routes-') && name.endsWith('.js'));
  const violations = [];
  for (const name of routeFiles) {
    const text = fs.readFileSync(path.join(libDir, name), 'utf8');
    for (const method of writeMethods) {
      if (new RegExp(`\\.store\\.${method}\\s*\\(`).test(text)) {
        violations.push(`${name}: store.${method}(...)`);
      }
    }
  }
  assert.deepEqual(violations, [], `面板路由直接调用了同步写：${violations.join(', ')}`);
});
