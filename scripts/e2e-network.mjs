#!/usr/bin/env node
/**
 * End-to-end acceptance for the 0.8.0 network mainline.
 *
 * This intentionally uses the real tool layer, the real store and the real
 * HTTP/WebDAV listener. It does not replace a real NAS mount: set
 * AIM_E2E_NAS_ROOT to an already-mounted SMB/NFS directory to run the same
 * scenario on shared storage (a unique child directory is created there).
 *
 * Usage:
 *   node scripts/e2e-network.mjs
 *   AIM_E2E_NAS_ROOT='\\nas\share\aim-e2e' node scripts/e2e-network.mjs
 *   node scripts/e2e-network.mjs --json > report.json
 *
 * Worker mode is internal to the cross-process lock check.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { apply, createTools, normalizeConfig } from '../index.js';
import { MemoryStore } from '../lib/store.js';
import { createExternalApiServer } from '../lib/external-api.js';

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(scriptPath), '..');
const jsonMode = process.argv.includes('--json');

/** @param {string} root @param {Record<string, any>} [overrides] */
function configFor(root, overrides = {}) {
  const config = normalizeConfig({
    root,
    toolsMode: 'full',
    capabilityExternalApi: true,
    externalApiEnabled: true,
    externalApiHost: '127.0.0.1',
    externalApiAllowRemote: false,
    externalApiAllowWrites: true,
    externalApiToken: 'e2e-token',
    ...overrides,
  });
  // Port 0 is an ephemeral listener for this test; normalizeConfig reserves
  // real ports, so the test-only override happens after normalization.
  return { ...config, externalApiPort: 0 };
}

/** @param {any} config @param {string} registryDir */
function toolsFor(config, registryDir) {
  const tools = createTools(config, { registryDir });
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  /** @param {string} name @param {Record<string, any>} args @param {any} [exec] */
  const run = async (name, args, exec) => {
    const tool = byName.get(name);
    if (!tool) throw new Error(`missing tool: ${name}`);
    const result = await tool.execute(args, exec);
    return typeof result === 'string' ? result : result?.text ?? JSON.stringify(result);
  };
  return { tools, byName, run };
}

const results = [];
/** @param {string} name @param {() => Promise<void>} fn */
async function check(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, status: 'pass', ms: Date.now() - started });
  } catch (error) {
    results.push({
      name,
      status: 'fail',
      ms: Date.now() - started,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function makeSession() {
  return {
    id: 'e2e-session',
    header: { cwd: repoRoot },
    ownEvents: () => [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { content: [{ type: 'text', text: 'E2E 上下文：发布前确认 NAS 隧道' }] } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '收到，开始验证' }] } } },
      { type: 'turn/end', data: { turn: 1 } },
    ],
  };
}

function authHeader(token = 'e2e-token') {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

/** @param {string} base @param {string} token @param {string} query @param {string} root */
async function searchHttp(base, token, query, root) {
  const response = await fetch(`${base}/v1/search`, {
    method: 'POST',
    headers: authHeader(token),
    body: JSON.stringify({ root, query, scope: 'shared', top_k: 10 }),
  });
  const raw = await response.text();
  assert.equal(response.status, 200, raw);
  const body = JSON.parse(raw);
  assert.equal(body.ok, true);
  return body.text;
}

async function runWorker(sharedRoot, workerId, count) {
  process.env.DSH_HOME = path.join(sharedRoot, '..', `dsh-home-${workerId}`);
  const registered = [];
  const ctx = {
    tools: { register: (tool) => { registered.push(tool); return () => {}; } },
    effect: (fn) => fn(),
    on: () => () => {},
    get: () => undefined,
  };
  apply(ctx, { root: sharedRoot, storageBackend: 'network', toolsMode: 'full' });
  const memory = registered.find((tool) => tool.name === 'aim_memory');
  assert.ok(memory, 'aim_memory is registered');
  const exec = { agent: { session: { id: `e2e-worker-${workerId}`, header: { cwd: sharedRoot } } } };
  for (let index = 0; index < count; index += 1) {
    const text = `E2E_MULTIPROCESS_${workerId}_${String(index).padStart(2, '0')} 共享根并发写入验收`;
    const result = await memory.execute({
      action: 'remember',
      text,
      category: 'project_facts',
      source: 'user-confirmed',
      scope: 'shared',
      confirm: true,
    }, exec);
    assert.match(String(result), new RegExp(`E2E_MULTIPROCESS_${workerId}_${String(index).padStart(2, '0')}`), String(result));
  }
}

if (process.argv[2] === '--worker') {
  await runWorker(process.argv[3], process.argv[4], Number(process.argv[5] || 10));
  process.exit(0);
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-e2e-network-'));
const memoryRoot = path.join(work, 'memory');
const sharedRoot = process.env.AIM_E2E_NAS_ROOT
  ? path.join(path.resolve(process.env.AIM_E2E_NAS_ROOT), `aim-e2e-${process.pid}-${Date.now()}`)
  : path.join(work, 'shared');
const registryDir = path.join(work, 'registry');
const serverStart = Date.now();
let server = null;
const report = {
  ok: false,
  node: process.version,
  platform: process.platform,
  storage: process.env.AIM_E2E_NAS_ROOT ? 'os-mounted-nas-root' : 'temp-local-root-with-network-policy',
  checks: results,
  elapsedMs: 0,
};

try {
  process.env.DSH_HOME = path.join(work, 'dsh-home');
  fs.mkdirSync(memoryRoot, { recursive: true });
  fs.mkdirSync(sharedRoot, { recursive: true });
  fs.mkdirSync(registryDir, { recursive: true });

  const config = configFor(memoryRoot);
  const { tools, run } = toolsFor(config, registryDir);
  const memory = tools.find((tool) => tool.name === 'aim_memory');
  const search = tools.find((tool) => tool.name === 'aim_search');
  const context = tools.find((tool) => tool.name === 'aim_context');
  assert.ok(memory && search && context, 'core tools are registered');

  await check('real tool: confirmed remember -> search -> context restore', async () => {
    const exec = { agent: { session: makeSession() } };
    const remembered = await memory.execute({
      action: 'remember',
      text: 'E2E_NAS_FACT 发布前由验收脚本写入的共享事实',
      category: 'project_facts',
      source: 'user-confirmed',
      scope: 'shared',
      confirm: true,
    }, exec);
    assert.match(remembered, /E2E_NAS_FACT/);
    const hits = await search.execute({
      query: 'E2E_NAS_FACT 验收脚本',
      scope: 'shared',
      top_k: 10,
      detail: 'full',
    }, exec);
    assert.match(hits, /E2E_NAS_FACT/);

    const session = makeSession();
    let injected = null;
    const contextExec = { agent: { session, inject: async (message) => { injected = message; } } };
    const saved = await context.execute({ action: 'save', name: 'e2e-checkpoint' }, contextExec);
    const contextId = saved.match(/context_[0-9_]+_[0-9a-f]+/)?.[0];
    assert.ok(contextId, saved);
    const restored = await context.execute({ action: 'restore', context_id: contextId }, contextExec);
    assert.match(restored, /将在下一步生效/);
    assert.ok(injected, 'restore called agent.inject');
    assert.match(injected.content[0].text, /E2E 上下文/);
    assert.match(injected.content[0].text, /MEMORY-DATA/);
  });

  server = createExternalApiServer({
    config,
    token: 'e2e-token',
    deps: {
      root: memoryRoot,
      registryDir,
      version: 'e2e',
      listRoots: () => [{ root: memoryRoot, label: 'E2E NAS', workspace: work, updatedAt: '' }],
      runTool: async (toolName, args, target) => run(toolName, args, target?.agent ? { agent: target.agent } : {
        agent: { session: { id: 'external-api', header: { cwd: work } } },
      }),
    },
    log: () => {},
  });
  const address = await server.start();
  const base = `http://127.0.0.1:${address.port}`;

  await check('real HTTP API: auth, search, write, read-back', async () => {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);
    const anonymous = await fetch(`${base}/v1/search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'E2E_NAS_FACT' }),
    });
    assert.equal(anonymous.status, 401);

    const searched = await searchHttp(base, 'e2e-token', 'E2E_NAS_FACT', memoryRoot);
    assert.match(searched, /E2E_NAS_FACT/);
    const write = await fetch(`${base}/v1/remember`, {
      method: 'POST',
      headers: authHeader(),
      body: JSON.stringify({
        root: memoryRoot,
        text: 'E2E_HTTP_WRITE 由外部 NAS HTTP 写入的共享事实',
        category: 'project_facts',
        tags: ['e2e', 'nas'],
      }),
    });
    const writeRaw = await write.text();
    assert.equal(write.status, 200, writeRaw);
    const writeBody = JSON.parse(writeRaw);
    assert.equal(writeBody.ok, true);
    const afterWrite = await searchHttp(base, 'e2e-token', 'E2E_HTTP_WRITE', memoryRoot);
    assert.match(afterWrite, /E2E_HTTP_WRITE/);
    assert.match(afterWrite, /未确认|unconfirmed/);
  });

  await check('real WebDAV view: PROPFIND/GET and read-only boundary', async () => {
    const basic = `Basic ${Buffer.from('nas:e2e-token').toString('base64')}`;
    const dav = await fetch(`${base}/webdav/`, {
      method: 'PROPFIND',
      headers: { authorization: basic, depth: '1' },
    });
    assert.equal(dav.status, 207);
    const xml = await dav.text();
    assert.match(xml, /knowledge/);
    const knowledgeDir = path.join(memoryRoot, 'knowledge');
    const files = fs.readdirSync(knowledgeDir).filter((name) => name.endsWith('.json'));
    assert.ok(files.length > 0, 'knowledge file exists');
    const target = files.find((name) => fs.readFileSync(path.join(knowledgeDir, name), 'utf8').includes('E2E_NAS_FACT'));
    assert.ok(target, 'HTTP-written knowledge is visible to WebDAV');
    const file = await fetch(`${base}/webdav/knowledge/${encodeURIComponent(target)}`, {
      headers: { authorization: basic },
    });
    assert.equal(file.status, 200);
    assert.match(await file.text(), /E2E_NAS_FACT/);
    const put = await fetch(`${base}/webdav/knowledge/${encodeURIComponent(target)}`, {
      method: 'PUT',
      headers: { ...authHeader(), authorization: basic },
      body: 'should not write',
    });
    assert.equal(put.status, 405);
    const traversal = await fetch(`${base}/webdav/..%2Foutside`, {
      headers: { authorization: basic },
    });
    assert.equal(traversal.status, 400);
  });

  await check('restart: fresh store/tools/server reads the same root', async () => {
    await server.stop();
    const fresh = toolsFor(configFor(memoryRoot), path.join(work, 'registry-2'));
    const server2 = createExternalApiServer({
      config: configFor(memoryRoot),
      token: 'e2e-token',
      deps: {
        root: memoryRoot,
        registryDir: path.join(work, 'registry-2'),
        version: 'e2e',
        listRoots: () => [{ root: memoryRoot, label: 'E2E NAS', workspace: work, updatedAt: '' }],
        runTool: async (toolName, args) => fresh.run(toolName, args, {
          agent: { session: { id: 'restart', header: { cwd: work } } },
        }),
      },
      log: () => {},
    });
    const second = await server2.start();
    try {
      const text = await searchHttp(`http://127.0.0.1:${second.port}`, 'e2e-token', 'E2E_HTTP_WRITE', memoryRoot);
      assert.match(text, /E2E_HTTP_WRITE/);
    } finally {
      await server2.stop();
    }
  });

  await check('cross-process: two plugin processes write one shared root', async () => {
    const count = 10;
    const children = ['a', 'b'].map((workerId) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [scriptPath, '--worker', sharedRoot, workerId, String(count)], {
        cwd: repoRoot,
        env: { ...process.env, DSH_HOME: path.join(work, `dsh-home-${workerId}`) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`worker ${workerId} exited ${code}: ${stderr.slice(0, 500)}`));
      });
    }));
    await Promise.all(children);
    const store = new MemoryStore(sharedRoot).init();
    const docs = store.documents().filter((doc) => String(doc.text).startsWith('E2E_MULTIPROCESS_'));
    assert.equal(docs.length, count * 2);
    assert.equal(new Set(docs.map((doc) => doc.doc_id)).size, count * 2);
  });
} finally {
  if (server) {
    try { await server.stop(); } catch { /* already stopped by the restart check */ }
  }
  report.checks = results;
  report.ok = results.every((item) => item.status === 'pass');
  report.elapsedMs = Date.now() - serverStart;
  if (!process.env.AIM_E2E_NAS_ROOT) fs.rmSync(work, { recursive: true, force: true });
  if (jsonMode) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    console.log(`e2e network: ${report.ok ? 'PASS' : 'FAIL'} (${report.elapsedMs} ms, ${report.storage})`);
    for (const item of results) {
      console.log(`${item.status === 'pass' ? 'ok' : 'FAIL'} ${item.name} (${item.ms} ms)${item.error ? `: ${item.error}` : ''}`);
    }
  }
  if (!report.ok) process.exitCode = 1;
}
