/**
 * Panel locale gate: the two dictionaries must describe the same keys, and
 * every `t.<key>` the panel renders must exist in both.
 *
 * The panel is one module-loader script with no type check over `client.js`,
 * so a missing translation shows up only as the literal text "undefined" in
 * the UI. That is exactly what happened to the five `workerMode*` strings this
 * test was added with: the keys were referenced but defined in neither
 * dictionary.
 *
 * Run: node --test test/panel-locale.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readPanelSources } from './panel-sources.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const panel = readPanelSources({ includeLocales: false });
const locales = fs.readFileSync(path.join(root, 'client.locales.js'), 'utf8');

/** The translation tables inside the locale chunk, from `{` to the matching `}`. */
function stringsSource() {
  const start = locales.indexOf('const STRINGS = {');
  assert.ok(start >= 0, 'client.locales.js 应该定义 STRINGS');
  const objectStart = locales.indexOf('{', start);
  let depth = 0;
  for (let index = objectStart; index < locales.length; index += 1) {
    const char = locales[index];
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return { start: objectStart, end: index + 1 };
    }
  }
  assert.fail('client.locales.js 的 STRINGS 没有闭合');
}

/**
 * Top-level keys of one locale object. The dictionaries mix indentation depth
 * (some entries sit at two spaces), so keys are collected by brace depth, not
 * by a fixed column.
 *
 * @param {'zh' | 'en'} locale
 * @returns {Set<string>}
 */
function localeKeys(locale) {
  const { start, end } = stringsSource();
  const lines = locales.slice(start, end).split('\n');
  const keys = new Set();
  let depth = 0;
  let active = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!active) {
      if (trimmed.startsWith(`${locale}: {`)) {
        active = true;
        depth = 1;
      }
      continue;
    }
    if (depth === 1) {
      const match = /^\s{2,12}([A-Za-z_][A-Za-z0-9_]*):/.exec(line);
      if (match) keys.add(match[1]);
    }
    for (const char of trimmed) {
      if (char === '{') depth += 1;
      else if (char === '}') {
        depth -= 1;
        if (depth === 0) return keys;
      }
    }
  }
  assert.fail(`client.js 的 ${locale} 字典没有闭合`);
}

test('the zh and en dictionaries define the same keys', () => {
  const zh = localeKeys('zh');
  const en = localeKeys('en');
  assert.ok(zh.size > 100, 'zh 字典规模异常');
  const onlyZh = [...zh].filter((key) => !en.has(key));
  const onlyEn = [...en].filter((key) => !zh.has(key));
  assert.deepEqual(onlyZh, [], `只有 zh 有的键：${onlyZh.join(', ')}`);
  assert.deepEqual(onlyEn, [], `只有 en 有的键：${onlyEn.join(', ')}`);
});

test('every t.<key> reference exists in both dictionaries', () => {
  const refs = new Set([...panel.matchAll(/\bt\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((match) => match[1]));
  assert.ok(refs.size > 100, 't.<key> 引用规模异常');
  const zh = localeKeys('zh');
  const en = localeKeys('en');
  const missingZh = [...refs].filter((key) => !zh.has(key));
  const missingEn = [...refs].filter((key) => !en.has(key));
  assert.deepEqual(missingZh, [], `面板引用但 zh 没有的键：${missingZh.join(', ')}`);
  assert.deepEqual(missingEn, [], `面板引用但 en 没有的键：${missingEn.join(', ')}`);
});
