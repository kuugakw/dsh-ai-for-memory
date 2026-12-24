/**
 * Motion-chunk unit tests: inject once, keep one style element, and clean it up.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(ROOT, 'client.motion.js'), 'utf8');

function loadMotion(document) {
  let chunk = null;
  const sandbox = {
    console,
    document,
    window: {
      __ModuleLoader__: {
        load(module) {
          chunk = module;
        },
      },
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'client.motion.js' });
  assert.ok(chunk, 'client.motion.js must register its chunk');
  return chunk.factory(() => ({}));
}

function fakeDocument() {
  const children = [];
  const head = {
    append(element) {
      children.push(element);
    },
  };
  return {
    head,
    children,
    createElement(tag) {
      return {
        tag,
        id: '',
        textContent: '',
        remove() {
          const index = children.indexOf(this);
          if (index >= 0) children.splice(index, 1);
        },
      };
    },
    getElementById(id) {
      return children.find((element) => element.id === id) ?? null;
    },
  };
}

test('motion stylesheet is injected once and its cleanup removes it', () => {
  const document = fakeDocument();
  const { installMotionStyles } = loadMotion(document);
  const cleanup = installMotionStyles();
  assert.equal(document.children.length, 1);
  const style = document.children[0];
  assert.equal(style.tag, 'style');
  assert.equal(style.id, 'aim-motion-styles');
  assert.match(style.textContent, /@keyframes aim-fade-up/);
  assert.match(style.textContent, /prefers-reduced-motion/);

  const second = installMotionStyles();
  assert.equal(document.children.length, 1, 'a second install must not duplicate the style');
  second();
  assert.equal(document.children.length, 1, 'the no-op cleanup must not remove the first style');
  cleanup();
  assert.equal(document.children.length, 0);
  cleanup();
  assert.equal(document.children.length, 0);

  installMotionStyles();
  assert.equal(document.children.length, 1, 'after cleanup a later install can inject again');
});

test('motion install is a no-op without a document head', () => {
  const { installMotionStyles } = loadMotion(undefined);
  const cleanup = installMotionStyles();
  assert.equal(typeof cleanup, 'function');
  cleanup();
  const noHead = loadMotion({ getElementById: () => null });
  noHead.installMotionStyles()();
});
