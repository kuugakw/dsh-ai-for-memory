import js from '@eslint/js';
import globals from 'globals';

/**
 * Flat config for the plugin.
 *
 * Rules stay deliberately small: correctness (undefined names, unused
 * variables, unreachable code) over style, so a formatting pass never buries a
 * real change in noise. The panel entry and its locale chunk run in the
 * panel's module loader, not Node, so they get browser globals and `require`.
 */
export default [
  {
    ignores: [
      'node_modules/**',
      'market/**',
      'docs/**',
      'models/**',
      'locale/**',
      '.ai-for-memory/**',
      'contrib/**',
    ],
  },
  js.configs.recommended,
  {
    files: ['**/*.js', '**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: {
      'no-unused-vars': ['error', {
        args: 'after-used',
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrors: 'none',
      }],
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-constant-condition': ['error', { checkLoops: false }],
    },
  },
  {
    files: ['lib/**/*.js', 'index.js'],
    rules: {
      // Library/runtime diagnostics stay on info/warn/error; console.log is
      // debug output and must not leak into a host or MCP stream.
      'no-console': ['error', { allow: ['info', 'warn', 'error'] }],
    },
  },
  {
    files: ['client.js', 'client.locales.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'script',
      globals: { ...globals.browser, require: 'readonly' },
    },
  },
  {
    files: ['scripts/**/*.mjs', 'test/**/*.mjs'],
    languageOptions: {
      globals: { ...globals.node, ...globals.builtin },
    },
  },
];
