import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { startLocalEngine, stopAllLocalEngines, stopLocalEngine } from '../lib/local-engine.js';
import { minimalGguf } from './helpers.mjs';

const realDocker = process.env.AIM_DOCKER_E2E === '1';
const baseImage = process.env.AIM_DOCKER_E2E_BASE_IMAGE || 'node:26-slim';

/**
 * This test intentionally needs a real Docker daemon and a base image already
 * present (or pullable). It is opt-in so the normal unit/CI run never creates
 * images or containers:
 *
 *   AIM_DOCKER_E2E=1 node --test test/local-engine-docker-real.test.mjs
 *
 * On Windows PowerShell:
 *   $env:AIM_DOCKER_E2E='1'; node --test test/local-engine-docker-real.test.mjs
 */
test('real Docker: mounts only the selected GGUF, keeps the container when the CLI exits, and removes it on stop', {
  skip: realDocker ? false : 'set AIM_DOCKER_E2E=1 to run against a real Docker daemon',
}, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-docker-e2e-'));
  const image = `aim-llama-server-e2e:${process.pid}-${Date.now()}`;
  const modelId = 'Embedding/docker';
  let containerName = '';
  try {
    const modelDir = path.join(root, 'Embedding', 'docker');
    fs.mkdirSync(modelDir, { recursive: true });
    const modelPath = path.join(modelDir, 'model.gguf');
    fs.writeFileSync(modelPath, minimalGguf());

    const buildDir = path.join(root, 'image');
    fs.mkdirSync(buildDir, { recursive: true });
    fs.writeFileSync(path.join(buildDir, 'llama-server'), [
      '#!/usr/bin/env node',
      "import http from 'node:http';",
      'const args = process.argv.slice(2);',
      "const value = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : ''; };",
      "const port = Number(value('--port') || 8080);",
      "const server = http.createServer((req, res) => {",
      "  if (req.url === '/health') { res.writeHead(200); res.end('ok'); return; }",
      "  if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'docker' }] })); return; }",
      "  if (req.url === '/props') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); return; }",
      '  res.writeHead(404); res.end();',
      '});',
      "server.listen(port, '0.0.0.0');",
      "process.on('SIGTERM', () => server.close(() => process.exit(0)));",
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(buildDir, 'Dockerfile'), [
      `FROM ${baseImage}`,
      'COPY llama-server /usr/local/bin/llama-server',
      'RUN chmod 755 /usr/local/bin/llama-server',
      '',
    ].join('\n'));
    execFileSync('docker', ['build', '--quiet', '-t', image, buildDir], {
      stdio: 'pipe',
      timeout: 180000,
      windowsHide: true,
    });

    const options = {
      modelsRoot: root,
      modelId,
      defaultBinary: path.join(root, 'missing-host-llama-server'),
      engineRuntime: 'docker',
      dockerImage: image,
      dockerCommand: 'docker',
      trustDir: path.join(root, 'trust'),
    };
    const started = await startLocalEngine(options);
    assert.equal(started.ok, true, started.error);
    const nameMatch = /--name\s+(\S+)/.exec(started.engine.command);
    containerName = nameMatch?.[1] ?? '';
    assert.notEqual(containerName, '', 'docker command must include the container name');
    const port = Number(new URL(started.engine.baseUrl).port);

    const inspected = JSON.parse(execFileSync('docker', ['inspect', containerName], {
      encoding: 'utf8',
      windowsHide: true,
    }))[0];
    assert.equal(inspected.State.Running, true);
    assert.equal(inspected.Config.Labels['ai-for-memory.engine'], modelId);
    assert.equal(inspected.HostConfig.NetworkMode, 'bridge');
    assert.equal(inspected.Mounts.length, 1, 'only the selected GGUF may be mounted');
    assert.equal(inspected.Mounts[0].Type, 'bind');
    assert.equal(inspected.Mounts[0].Source, path.resolve(modelPath));
    assert.equal(inspected.Mounts[0].Destination, '/models/model.gguf');
    assert.equal(inspected.Mounts[0].RW, false);
    const published = inspected.NetworkSettings.Ports[`${port}/tcp`] ?? [];
    assert.equal(published.length > 0, true);
    assert.equal(published[0].HostIp, '127.0.0.1');
    assert.equal(String(published[0].HostPort), String(port));
    const models = await (await fetch(`${started.engine.baseUrl}/v1/models`)).json();
    assert.equal(models.data[0].id, 'docker');

    // The attached docker CLI is not the engine. Killing it must leave the
    // container alive and the plugin must still be able to reuse and stop it.
    const cliPid = started.engine.pid;
    assert.ok(Number.isInteger(cliPid) && cliPid > 0);
    process.kill(cliPid, 'SIGKILL');
    await new Promise((resolve) => setTimeout(resolve, 800));
    const stillRunning = JSON.parse(execFileSync('docker', ['inspect', containerName], {
      encoding: 'utf8',
      windowsHide: true,
    }))[0];
    assert.equal(stillRunning.State.Running, true, 'killing the docker CLI must not stop the container');
    const health = await fetch(`${started.engine.baseUrl}/health`);
    assert.equal(health.ok, true);
    const reused = await startLocalEngine(options);
    assert.equal(reused.ok, true, reused.error);
    assert.match(reused.engine.command, new RegExp(containerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

    const stopped = await stopLocalEngine(modelId);
    assert.equal(stopped.ok, true);
    assert.equal(stopped.stopped, true);
    const remaining = execFileSync('docker', ['ps', '-a', '--filter', `name=${containerName}`, '--format', '{{.Names}}'], {
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
    assert.equal(remaining, '', 'stop must remove the container');
    containerName = '';
  } finally {
    await stopAllLocalEngines();
    if (containerName !== '') {
      try {
        execFileSync('docker', ['rm', '-f', containerName], { stdio: 'ignore', windowsHide: true });
      } catch {
        // Best effort cleanup for a failed assertion.
      }
    }
    try {
      execFileSync('docker', ['rmi', '-f', image], { stdio: 'ignore', windowsHide: true });
    } catch {
      // The image may not have been built.
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
