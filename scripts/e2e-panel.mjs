#!/usr/bin/env node
/**
 * Real-browser end-to-end check for the core AI for Memory panel flow.
 *
 * The script starts a temporary loopback HTTP server that serves the real
 * client chunks, a tiny module-loader harness and the real /ai-for-memory/api
 * route handlers backed by a real session-scoped MemoryStore. It then launches
 * a locally installed Chromium-based browser (Edge or Chrome) headlessly and
 * drives the overview search -> knowledge verify/undo -> contexts tab flow.
 *
 * It deliberately does not use the user's DSH profile or memory root. Browser
 * automation uses playwright-core without downloading a browser; install Edge
 * or Chrome, or set AIM_E2E_BROWSER to an executable path.
 *
 * Usage:
 *   npm run e2e:panel
 *   npm run e2e:panel -- --json
 *   AIM_E2E_BROWSER=/path/to/chrome npm run e2e:panel
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

import { installApi } from '../lib/api.js';
import { PREFIX } from '../lib/api-core.js';
import { normalizeConfig } from '../lib/config.js';
import { MemoryScopes, sessionKey } from '../lib/scopes.js';
import { rememberRoot } from '../lib/registry.js';

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(scriptPath), '..');
const jsonMode = process.argv.includes('--json');
const headed = process.argv.includes('--headed');

/** @param {string} root */
function makeConfig(root) {
  return normalizeConfig({
    root,
    mcpEnabled: false,
    capabilityExport: true,
    capabilityForget: true,
    capabilityRepair: true,
  });
}

/** @param {any} deps */
function captureRoutes(deps) {
  const routes = new Map();
  const server = {
    register(spec) { routes.set(spec.path, spec.handler); return { dispose() {} }; },
    reply() {},
  };
  const webCtx = {
    webServer: server,
    get(name) { return name === 'webServer' ? server : undefined; },
    effect(fn) { return fn(); },
  };
  const ctx = {
    inject(_names, callback) { callback(webCtx); },
    effect(fn) { return fn; },
  };
  installApi(ctx, deps);
  return routes;
}

function harnessHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>AI for Memory E2E</title></head>
<body>
<div id="status" aria-live="polite">booting</div>
<div id="root"></div>
<script src="/vendor/react.js"></script>
<script src="/vendor/react-dom.js"></script>
<script>
(() => {
  const entry = { module: null };
  const chunks = new Map();
  const errors = [];
  window.__aimE2E = { ready: false, errors, entry, chunks };
  window.addEventListener('error', (event) => errors.push(String(event.error?.message ?? event.message)));
  window.addEventListener('unhandledrejection', (event) => errors.push(String(event.reason?.message ?? event.reason)));
  window.__ModuleLoader__ = {
    load(module) {
      if (module.chunk !== undefined) chunks.set(module.chunk, module);
      else entry.module = module;
    },
  };
  const React = window.React;
  const require = (name) => {
    if (name === 'react') return React;
    throw new Error('unexpected require: ' + name);
  };
  require.async = async (specifier) => {
    const name = specifier.startsWith('./') ? specifier.slice(2) : specifier;
    if (!chunks.has(name)) {
      await new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = '/plugins/ai-for-memory/' + name;
        script.onload = resolve;
        script.onerror = () => reject(new Error('failed to load ' + name));
        document.head.appendChild(script);
      });
    }
    const chunk = chunks.get(name);
    if (!chunk) throw new Error('missing chunk: ' + name);
    return chunk.factory(require);
  };
  const sessions = {
    list: {
      getSnapshot: () => ({ byId: { '${sessionKey('e2e-session')}': { retainedBy: { mainView: 1 } } } }),
      subscribe: () => () => {},
    },
  };
  (async () => {
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = '/plugins/ai-for-memory/client.js';
      script.onload = resolve;
      script.onerror = () => reject(new Error('failed to load client.js'));
      document.head.appendChild(script);
    });
    const clientModule = entry.module.factory(require);
    const registered = [];
    const clientCtx = {
      effect(fn) { return fn(); },
      get(name) { return name === 'sessions' ? sessions : undefined; },
      slots: {
        inject(_name, fn) { return fn(); },
        register(spec, component) { registered.push({ spec, component }); return () => {}; },
      },
    };
    await clientModule.apply(clientCtx);
    const main = registered.find((item) => item.spec?.name === 'main');
    if (!main) throw new Error('main panel slot was not registered');
    const root = ReactDOM.createRoot(document.getElementById('root'));
    root.render(React.createElement(main.component, {}));
    window.__aimE2E.ready = true;
    document.getElementById('status').textContent = 'ready';
  })().catch((error) => {
    window.__aimE2E.errors.push(String(error?.stack ?? error));
    document.getElementById('status').textContent = 'error: ' + String(error?.message ?? error);
  });
})();
</script>
</body>
</html>`;
}

function findBrowser() {
  const explicit = process.env.AIM_E2E_BROWSER;
  if (explicit && fs.existsSync(explicit)) return explicit;
  const candidates = process.platform === 'win32'
    ? [
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    ]
    : process.platform === 'darwin'
      ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      ]
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

function send(res, status, body, type) {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-e2e-panel-'));
  const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-e2e-panel-reg-'));
  const config = makeConfig(root);
  const store = new MemoryScopes(root, config).sessionStoreFor('e2e-session', {}).store.init();
  store.remember({
    doc_id: 'k_e2e_fact',
    text: 'E2E 已确认事实：面板检索命中',
    category: 'project_facts',
    source: 'user-confirmed',
    provenance: 'user',
    verified: true,
  });
  store.remember({
    doc_id: 'k_e2e_claim',
    text: 'E2E 模型自述：确认后成为用户事实',
    category: 'project_facts',
    source: 'mcp',
    provenance: 'model',
    verified: false,
  });
  store.saveContext({
    label: 'E2E 上下文',
    sessionId: 'e2e-session',
    turnFrom: 1,
    turnTo: 1,
    turns: [{ turn: 1, user: '上下文', assistant: '已保存', text: 'E2E 上下文存档', chars: 12 }],
    text: 'E2E 上下文存档',
    chars: 12,
  });
  rememberRoot(root, 'e2e-panel', registryDir);

  const routes = captureRoutes({
    config,
    registryDir,
    runtime: {},
    entry: {},
    editor: null,
    runMcpTool: async (name) => `tool:${name}`,
  });

  const chunkNames = new Set();
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/harness.html') return send(res, 200, harnessHtml(), 'text/html; charset=utf-8');
      if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
      if (url.pathname === '/vendor/react.js') {
        return send(res, 200, fs.readFileSync(path.join(repoRoot, 'node_modules/react/umd/react.production.min.js')), 'text/javascript; charset=utf-8');
      }
      if (url.pathname === '/vendor/react-dom.js') {
        return send(res, 200, fs.readFileSync(path.join(repoRoot, 'node_modules/react-dom/umd/react-dom.production.min.js')), 'text/javascript; charset=utf-8');
      }
      const pluginPrefix = '/plugins/ai-for-memory/';
      if (url.pathname.startsWith(pluginPrefix)) {
        const name = url.pathname.slice(pluginPrefix.length);
        if (!/^client(?:\.[A-Za-z0-9_-]+)*\.js$/.test(name)) return send(res, 404, 'not found', 'text/plain');
        chunkNames.add(name);
        return send(res, 200, fs.readFileSync(path.join(repoRoot, name)), 'text/javascript; charset=utf-8');
      }
      if (url.pathname.startsWith(PREFIX + '/')) {
        const handler = routes.get(url.pathname);
        if (!handler) return send(res, 404, JSON.stringify({ error: 'route not found' }), 'application/json');
        await handler(req, res);
        return;
      }
      return send(res, 404, 'not found', 'text/plain');
    } catch (error) {
      if (!res.headersSent) send(res, 500, JSON.stringify({ error: String(error?.message ?? error) }), 'application/json');
      else res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const base = `http://127.0.0.1:${address.port}`;
  const browserPath = findBrowser();
  if (!browserPath) throw new Error('No Chromium-based browser found. Set AIM_E2E_BROWSER to Edge/Chrome.');
  const browser = await chromium.launch({ executablePath: browserPath, headless: !headed, args: ['--no-sandbox'] });
  const context = await browser.newContext({ locale: 'zh-CN' });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error.message ?? error)));
  page.on('console', (message) => { if (message.type() === 'error') pageErrors.push('console: ' + message.text()); });
  const report = { ok: false, browser: browserPath, base, steps: [] };
  try {
    await page.goto(base + '/harness.html', { waitUntil: 'domcontentloaded' });
    await page.getByPlaceholder('检索知识库：输入一句话，自动选择 BM25 / SQL / RAG…').waitFor({ timeout: 30000 });
    await page.waitForFunction(() => (/** @type {any} */ (globalThis)).__aimE2E?.ready === true);
    assert.equal(chunkNames.has('client.view-overview.js'), true, 'overview lazy view should load on first render');
    assert.equal(chunkNames.has('client.view-layers.js'), false, 'layers view must stay lazy until opened');
    report.steps.push('overview rendered with lazy view chunks');

    await page.getByPlaceholder('检索知识库：输入一句话，自动选择 BM25 / SQL / RAG…').fill('E2E 模型自述');
    const searchResponse = page.waitForResponse((response) => response.url().includes(`${PREFIX}/search/hits`) && response.request().method() === 'POST');
    await page.getByRole('button', { name: '检索', exact: true }).click();
    const searchResult = await searchResponse;
    assert.equal(searchResult.ok(), true, 'search/hits should succeed');
    await page.getByPlaceholder('搜索知识库（id/正文/分类/来源/标签）').waitFor({ timeout: 30000 });
    await page.getByText('E2E 模型自述：确认后成为用户事实', { exact: true }).first().waitFor({ timeout: 30000 });
    assert.equal(chunkNames.has('client.view-layers.js'), true, 'layers view should load on navigation');
    report.steps.push('overview search navigates to knowledge tab');

    const claimRow = page.locator('.aim-log', { hasText: 'E2E 模型自述：确认后成为用户事实' }).first().locator('button.aim-log-head');
    await claimRow.click();
    const verifyResponse = page.waitForResponse((response) => response.url().includes(`${PREFIX}/knowledge/verify`) && response.request().method() === 'POST');
    await page.getByRole('button', { name: '确认这条', exact: true }).click();
    const verifyResult = await verifyResponse;
    assert.equal(verifyResult.ok(), true, 'knowledge verify should succeed');
    await page.getByRole('button', { name: '撤销确认', exact: true }).waitFor({ timeout: 30000 });
    report.steps.push('knowledge row expanded and verified through the real API');

    const unverifyResponse = page.waitForResponse((response) => response.url().includes(`${PREFIX}/knowledge/unverify`) && response.request().method() === 'POST');
    await page.getByRole('button', { name: '撤销确认', exact: true }).click();
    const unverifyResult = await unverifyResponse;
    assert.equal(unverifyResult.ok(), true, 'knowledge unverify should succeed');
    await page.getByRole('button', { name: '确认这条', exact: true }).waitFor({ timeout: 30000 });
    report.steps.push('knowledge verification undone');

    await page.getByRole('button', { name: /^上下文/ }).first().click();
    await page.getByText('E2E 上下文存档', { exact: false }).first().waitFor({ timeout: 30000 });
    report.steps.push('contexts tab shows seeded context');

    const saved = new MemoryScopes(root, config).sessionStoreFor('e2e-session', {}).store.init();
    assert.equal(saved.documents().find((doc) => doc.doc_id === 'k_e2e_claim')?.verified, false, 'claim should be unverified after undo');
    assert.equal(pageErrors.length, 0, 'browser page must not report uncaught errors: ' + pageErrors.join('; '));
    report.ok = true;
    if (jsonMode) console.log(JSON.stringify(report, null, 2));
    else console.log(`e2e:panel passed (${report.steps.length} steps): ${report.steps.join(' -> ')}`);
  } catch (error) {
    report.error = String(error?.stack ?? error);
    report.pageErrors = pageErrors;
    if (jsonMode) console.log(JSON.stringify(report, null, 2));
    else console.error(report.error, pageErrors);
    process.exitCode = 1;
  } finally {
    await browser.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(registryDir, { recursive: true, force: true });
  }
}

await main();
