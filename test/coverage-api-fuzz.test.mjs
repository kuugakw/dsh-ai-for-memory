import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { installApi } from '../lib/api.js';
import { normalizeConfig } from '../lib/config.js';
import { PREFIX } from '../lib/api-core.js';

const HOST = '127.0.0.1:57579';
const PORT = 57579;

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

function response() {
  return {
    statusCode: null,
    headersSent: false,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    writeHead(code, extra = {}) {
      this.statusCode = code;
      for (const [name, value] of Object.entries(extra)) this.headers[name.toLowerCase()] = value;
      this.headersSent = true;
    },
    end(chunk = '') {
      this.body += String(chunk);
      if (this.statusCode === null) this.statusCode = 200;
      this.headersSent = true;
    },
  };
}

async function call(routes, route, { method = 'POST', body = {}, raw, query = '' } = {}) {
  const req = {
    method,
    url: route + query,
    headers: {
      host: HOST,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
    },
    socket: { remoteAddress: '127.0.0.1', localPort: PORT },
    async *[Symbol.asyncIterator]() {
      if (method !== 'GET') yield Buffer.from(raw ?? JSON.stringify(body));
    },
  };
  const res = response();
  const handler = routes.get(route);
  assert.ok(handler, `route ${route} is registered`);
  await handler(req, res);
  return res;
}

test('API routes reject malformed and empty requests without crashing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-routes-fuzz-'));
  const registryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-routes-fuzz-reg-'));
  try {
    const routes = captureRoutes({
      config: normalizeConfig({
        root,
        capabilityExport: true,
        capabilityForget: true,
        capabilityRepair: true,
      }),
      registryDir,
      runtime: {},
      entry: {},
      editor: null,
      runMcpTool: async () => '',
    });
    const paths = [...routes.keys()].filter((route) => route.startsWith(PREFIX));
    assert.ok(paths.length > 20);
    for (const route of paths) {
      const empty = await call(routes, route, { method: 'POST', body: {} });
      assert.ok(empty.statusCode >= 200 && empty.statusCode < 600, `${route} empty -> ${empty.statusCode}`);
      const malformed = await call(routes, route, { method: 'POST', raw: '{' });
      assert.ok(malformed.statusCode >= 200 && malformed.statusCode < 600, `${route} malformed -> ${malformed.statusCode}`);
      assert.equal(malformed.headersSent, true);
      const got = await call(routes, route, { method: 'GET' });
      assert.ok(got.statusCode >= 200 && got.statusCode < 600, `${route} GET -> ${got.statusCode}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(registryDir, { recursive: true, force: true });
  }
});
