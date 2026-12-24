/**
 * Theme-chunk unit tests: the shared style table is plain data, and badgeStyle
 * maps every outcome to the same semantic color tokens as the rest of the panel.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(ROOT, 'client.theme.js'), 'utf8');

function loadTheme() {
  let chunk = null;
  const sandbox = {
    console,
    window: {
      __ModuleLoader__: {
        load(module) {
          chunk = module;
        },
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'client.theme.js' });
  assert.ok(chunk, 'client.theme.js must register its chunk');
  return chunk.factory(() => ({}));
}

test('theme colors and shared styles expose the panel layout palette', () => {
  const theme = loadTheme();
  for (const name of ['label', 'secondary', 'border', 'bg', 'bg2', 'brand', 'accent', 'error', 'success', 'warn']) {
    assert.equal(typeof theme.colors[name], 'string', `colors.${name}`);
  }
  for (const name of ['shell', 'sidebar', 'card', 'tile', 'badge', 'confirmDialog', 'empty']) {
    assert.equal(typeof theme.styles[name], 'object', `styles.${name}`);
  }
  assert.equal(theme.styles.badge.fontSize, '11px');
});

test('badgeStyle maps statuses to semantic colors and falls back safely', () => {
  const { colors, styles, badgeStyle } = loadTheme();
  assert.equal(badgeStyle('low').color, colors.success);
  assert.equal(badgeStyle('medium').color, colors.warn);
  assert.equal(badgeStyle('high').color, colors.error);
  assert.equal(badgeStyle('approved').color, colors.success);
  assert.equal(badgeStyle('rejected').color, colors.error);
  assert.equal(badgeStyle('needs_more_info').color, colors.warn);
  assert.equal(badgeStyle('pending').color, colors.secondary);
  assert.equal(badgeStyle('pass').color, colors.success);
  assert.equal(badgeStyle('fail').color, colors.error);
  assert.equal(badgeStyle('skip').color, colors.secondary);
  assert.equal(badgeStyle('unknown').color, colors.secondary);
  assert.equal(badgeStyle('unknown').borderColor, colors.secondary);
  assert.equal(badgeStyle('low').borderRadius, styles.badge.borderRadius);
});
