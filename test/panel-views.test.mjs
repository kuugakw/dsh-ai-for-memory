/**
 * Panel view extraction invariants.
 *
 * The overview, layers and diagnostics trees were lifted out of Dashboard into
 * factory-scope components so only the visible view builds its tree. Each
 * component receives its Dashboard locals through one `props` bag; a name the
 * bag forgets is a `ReferenceError` that only appears when that tab opens.
 * Each view now lives in its own client.view-*.js chunk. Its only outer
 * bindings are the names destructured from create(deps), plus chunk-local
 * constants such as EXTERNAL_PRESETS. This test recomputes each body's free identifiers and
 * checks they are covered, and that the Dashboard call site in
 * client.dashboard.js passes exactly the names each view destructures.
 *
 * Run: node --test test/panel-views.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const viewSources = {
  LayersView: fs.readFileSync(path.join(root, 'client.view-layers.js'), 'utf8'),
  OverviewView: fs.readFileSync(path.join(root, 'client.view-overview.js'), 'utf8'),
  DiagnosticsView: fs.readFileSync(path.join(root, 'client.view-diagnostics.js'), 'utf8'),
  SettingsView: fs.readFileSync(path.join(root, 'client.view-settings.js'), 'utf8'),
};
const viewFiles = {
  LayersView: 'client.view-layers.js',
  OverviewView: 'client.view-overview.js',
  DiagnosticsView: 'client.view-diagnostics.js',
  SettingsView: 'client.view-settings.js',
};
const dashboardSource = fs.readFileSync(path.join(root, 'client.dashboard.js'), 'utf8');
assert.match(dashboardSource, /function Dashboard\(/, 'client.dashboard.js 应该有 Dashboard');

/** Identifier tokens, skipping comments, strings, and member/key positions. */
function tokenize(text) {
  const ids = new Set();
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
    if (ch === '/' && text[index + 1] === '/') {
      const end = text.indexOf('\n', index);
      index = end < 0 ? text.length : end;
      continue;
    }
    if (ch === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2);
      index = end < 0 ? text.length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      index += 1;
      while (index < text.length && text[index] !== quote) {
        if (text[index] === '\\') index += 1;
        index += 1;
      }
      index += 1;
      continue;
    }
    if (ch === '`') {
      index += 1;
      while (index < text.length) {
        if (text[index] === '\\') {
          index += 2;
          continue;
        }
        if (text[index] === '`') {
          index += 1;
          break;
        }
        if (text[index] === '$' && text[index + 1] === '{') {
          let depth = 1;
          index += 2;
          const expressionStart = index;
          while (index < text.length && depth > 0) {
            if (text[index] === '{') depth += 1;
            else if (text[index] === '}') depth -= 1;
            index += 1;
          }
          for (const id of tokenize(text.slice(expressionStart, index - 1))) ids.add(id);
          continue;
        }
        index += 1;
      }
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = index + 1;
      while (end < text.length && /[A-Za-z0-9_$]/.test(text[end])) end += 1;
      const id = text.slice(index, end);
      let lookahead = end;
      while (lookahead < text.length && /\s/.test(text[lookahead])) lookahead += 1;
      if (text[index - 1] !== '.' && text[lookahead] !== ':') ids.add(id);
      index = end;
      continue;
    }
    index += 1;
  }
  return ids;
}

/** Names bound anywhere inside a fragment (declarations, function params, catch). */
function boundInside(text) {
  const names = new Set();
  for (const match of text.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) names.add(match[1]);
  for (const match of text.matchAll(/(?:const|let|var)\s+\[\s*([A-Za-z_$][\w$]*)\s*,\s*([A-Za-z_$][\w$]*)\s*\]/g)) {
    names.add(match[1]);
    names.add(match[2]);
  }
  for (const match of text.matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(/g)) names.add(match[1]);
  // Arrow parameters, including destructuring and extra positional params:
  // `(row) =>`, `([label, value]) =>`, `({ id, setter }, index) =>`. The list
  // cannot contain parentheses (defaults with calls are not used here), which
  // keeps the pattern from swallowing a call expression as a parameter list.
  for (const match of text.matchAll(/(?:^|[^.\w$])\(([^()]*)\)\s*=>/g)) {
    for (const param of match[1].matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) names.add(param[1]);
  }
  for (const match of text.matchAll(/(?:^|[^.\w$])([A-Za-z_$][\w$]*)\s*=>/g)) names.add(match[1]);
  for (const match of text.matchAll(/catch\s*\(\s*([A-Za-z_$][\w$]*)/g)) names.add(match[1]);
  return names;
}

/** Names declared at one exact indentation (the factory's or Dashboard's top level). */
function topLevelDecls(text, indent) {
  const names = new Set();
  const prefix = ' '.repeat(indent);
  for (const line of text.split('\n')) {
    if (!line.startsWith(prefix) || line.startsWith(`${prefix} `)) continue;
    const rest = line.slice(indent);
    let match = /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(rest);
    if (match) {
      names.add(match[1]);
      continue;
    }
    match = /^(?:const|let|var)\s+\[\s*([A-Za-z_$][\w$]*)\s*,\s*([A-Za-z_$][\w$]*)\s*\]/.exec(rest);
    if (match) {
      names.add(match[1]);
      names.add(match[2]);
      continue;
    }
    match = /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/.exec(rest);
    if (match) names.add(match[1]);
  }
  return names;
}

const KEYWORDS = new Set([
  'const', 'let', 'var', 'function', 'return', 'if', 'else', 'true', 'false', 'null', 'undefined',
  'typeof', 'instanceof', 'in', 'of', 'new', 'this', 'props', 'await', 'async', 'case', 'switch',
  'default', 'break', 'continue', 'for', 'while', 'do', 'throw', 'try', 'catch', 'finally', 'class',
  'extends', 'super', 'delete', 'void', 'yield', 'import', 'export', 'from', 'as',
]);
const GLOBALS = new Set([
  'React', 'h', 'String', 'Number', 'Boolean', 'Array', 'Object', 'Math', 'JSON', 'Date', 'Set', 'Map',
  'Promise', 'URLSearchParams', 'console', 'window', 'navigator', 'document', 'globalThis',
  'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'fetch', 'localStorage',
  'AbortController', 'Intl', 'RegExp', 'Error', 'TypeError',
]);
/** Chunk scope: create(deps) destructuring plus declarations at the views indent. */
function factoryContext(name) {
  const source = viewSources[name];
  const factoryDecls = new Set([...topLevelDecls(source, 0), ...topLevelDecls(source, 2)]);
  const depsLine = /const \{ ([^}]+) \} = deps;/.exec(source);
  assert.ok(depsLine, `${viewFiles[name]} 的 create(deps) 应该解构依赖`);
  for (const dep of depsLine[1].split(',').map((part) => part.trim()).filter(Boolean)) {
    factoryDecls.add(dep);
  }
  return { source, factoryDecls };
}

/**
 * The component function body of `name`, from its `function` keyword to the
 * matching closing brace.
 */
function functionText(name, source) {
  const match = new RegExp(`function\\s+${name}\\([^\\n]*\\)\\s*\\{`).exec(source);
  const start = match ? match.index : -1;
  assert.ok(start >= 0, `${viewFiles[name]} 应该有 ${name}`);
  let depth = 0;
  for (let index = match.index + match[0].length - 1; index < source.length; index += 1) {
    const char = source[index];
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return { start, end: index + 1, text: source.slice(start, index + 1) };
    }
  }
  assert.fail(`${name} 没有闭合`);
}

function destructuredOf(text) {
  const start = text.indexOf('const {');
  const end = text.indexOf('} = props;');
  assert.ok(start >= 0 && end > start, '组件应该从 props 解构');
  return new Set(
    [...text.slice(start, end).matchAll(/\b([A-Za-z_$][\w$]*)\b/g)]
      .map((match) => match[1])
      .filter((id) => id !== 'const'),
  );
}

for (const name of ['LayersView', 'OverviewView', 'DiagnosticsView', 'SettingsView']) {
  test(`${name} receives every Dashboard local its body reads`, () => {
    const { source, factoryDecls } = factoryContext(name);
    const { text } = functionText(name, source);
    const destructured = destructuredOf(text);
    const body = text.slice(text.indexOf('} = props;'));
    const local = boundInside(body);
    const free = [...tokenize(body)].filter((id) => (
      !KEYWORDS.has(id) && !GLOBALS.has(id) && !destructured.has(id) && !local.has(id)
    ));
    const unresolved = free.filter((id) => !factoryDecls.has(id));
    assert.deepEqual(unresolved, [],
      `${name} 读取了既未解构、也非工厂级声明的名字：${unresolved.join(', ')}`);
  });

  test(`${name} call site passes exactly the destructured bag`, () => {
    const { source } = factoryContext(name);
    const { text } = functionText(name, source);
    const destructured = destructuredOf(text);
    const call = dashboardSource.indexOf(`h(${name}, {`);
    assert.ok(call >= 0, `Dashboard 应该渲染 ${name}`);
    const open = dashboardSource.indexOf('{', call);
    let depth = 0;
    let close = -1;
    for (let index = open; index < dashboardSource.length; index += 1) {
      if (dashboardSource[index] === '{') depth += 1;
      else if (dashboardSource[index] === '}') {
        depth -= 1;
        if (depth === 0) {
          close = index;
          break;
        }
      }
    }
    assert.ok(close > open, `${name} 调用点应该闭合`);
    const passed = new Set(
      [...dashboardSource.slice(open + 1, close).matchAll(/\b([A-Za-z_$][\w$]*)\b/g)].map((match) => match[1]),
    );
    assert.deepEqual([...passed].sort(), [...destructured].sort(),
      `${name} 调用点与 props 解构的名单不一致`);
  });
}
