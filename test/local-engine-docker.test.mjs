import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import {
  buildDockerRunSpec, dockerCommandArgv, dockerCommandLine, dockerContainerName,
  dockerRunArgsProblem, dockerServerArgs, dockerSettingsProblem,
  removeDockerContainerSync, stopDockerContainer,
} from '../lib/local-engine-docker.js';
import { lockRow, probeLockedEngine, saveEngineLock, removeEngineLock } from '../lib/local-engine-lock.js';
import { resolveModel, modelFingerprint } from '../lib/local-engine-config.js';
import { restoreLocalEngines, startLocalEngine, stopAllLocalEngines, stopLocalEngine } from '../lib/local-engine.js';
import { minimalGguf, tempRoot } from './helpers.mjs';

function makeModel(root) {
  return {
    id: 'Embedding/demo',
    kind: 'embedding',
    modelsRoot: root,
    modelDir: path.join(root, 'Embedding', 'demo'),
    modelPath: path.join(root, 'Embedding', 'demo', 'model.gguf'),
    model: 'demo',
    binary: 'llama-server',
    ctxSize: 2048,
    pooling: 'cls',
    extraArgs: [],
  };
}

test('Docker launch spec mounts only the selected GGUF read-only and maps its path', () => {
  const root = path.resolve(tempRoot());
  const model = makeModel(root);
  try {
    const spec = buildDockerRunSpec(model, 18080, {
      image: 'ghcr.io/example/llama-server:latest',
      runArgs: ['--gpus', 'all'],
      containerName: 'aim-test-container',
    });
    assert.equal(spec.containerName, 'aim-test-container');
    assert.equal(spec.image, 'ghcr.io/example/llama-server:latest');
    assert.equal(spec.binary, 'llama-server');
    assert.deepEqual(spec.args.slice(0, 4), ['run', '--rm', '--gpus', 'all']);
    assert.ok(spec.args.indexOf('--gpus') < spec.args.indexOf('--name'));
    assert.equal(spec.args[spec.args.indexOf('--name') + 1], 'aim-test-container');
    assert.equal(spec.args[spec.args.indexOf('--label') + 1], 'ai-for-memory.engine=Embedding/demo');
    assert.equal(spec.args[spec.args.indexOf('--network') + 1], 'bridge');
    assert.equal(spec.args[spec.args.indexOf('-p') + 1], '127.0.0.1:18080:18080');
    assert.equal(spec.args[spec.args.indexOf('-v') + 1], `${path.join(root, 'Embedding', 'demo', 'model.gguf')}:/models/model.gguf:ro`);
    assert.equal(spec.args[spec.args.indexOf('--entrypoint') + 1], 'llama-server');
    const imageIndex = spec.args.indexOf('ghcr.io/example/llama-server:latest');
    const serverArgs = spec.args.slice(imageIndex + 1);
    assert.equal(serverArgs[serverArgs.indexOf('-m') + 1], '/models/model.gguf');
    assert.equal(serverArgs[serverArgs.indexOf('--host') + 1], '0.0.0.0');
    assert.equal(serverArgs[serverArgs.indexOf('--port') + 1], '18080');
    assert.equal(serverArgs.includes('--no-webui'), true);
    assert.equal(serverArgs.some((arg) => arg.includes(root)), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Docker lock identity uses the container, not the attached CLI PID', () => {
  const root = path.resolve(tempRoot());
  const launchFingerprint = { runtime: 'docker', docker: { image: 'img', binary: 'llama-server', runArgs: [] } };
  const row = lockRow({
    id: 'Embedding/demo',
    kind: 'embedding',
    runtime: 'docker',
    containerName: 'aim-container',
    dockerCommand: 'docker',
    child: { pid: 43210 },
    pid: 43210,
    port: 18080,
    model: makeModel(root),
    baseUrl: 'http://127.0.0.1:18080',
    command: 'docker run',
    startedAt: '2026-01-01T00:00:00.000Z',
    fingerprint: null,
    launchFingerprint,
    ready: true,
  });
  assert.equal(row.pid, null);
  assert.equal(row.runtime, 'docker');
  assert.equal(row.containerName, 'aim-container');
  assert.equal(row.dockerCommand, 'docker');
  assert.equal(row.sandboxMode, undefined);
  assert.deepEqual(row.launchFingerprint, launchFingerprint);
});

test('Docker container paths and names are deterministic and sanitized', () => {
  const root = path.resolve(tempRoot());
  const model = makeModel(root);
  try {
    const serverArgs = dockerServerArgs(model, 9000);
    assert.equal(serverArgs[serverArgs.indexOf('-m') + 1], '/models/model.gguf');
    assert.equal(serverArgs[serverArgs.indexOf('--host') + 1], '0.0.0.0');
    assert.equal(dockerContainerName('Embedding/a b', 'abc12345'), 'ai-for-memory-engine-Embedding-a-b-abc12345');
    assert.equal(dockerContainerName('../../bad', 'abc12345'), 'ai-for-memory-engine-bad-abc12345');
    assert.deepEqual(dockerCommandArgv('docker', ['run']), ['docker', 'run']);
    assert.deepEqual(dockerCommandArgv([process.execPath, 'fake.mjs'], ['run']), [process.execPath, 'fake.mjs', 'run']);
    assert.match(dockerCommandLine('docker', ['run', '-v', 'a b:/models:ro']), /^docker run -v "a b:\/models:ro"$/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Docker options are allowlisted; plugin-managed and sandbox-escaping flags are rejected', () => {
  assert.equal(dockerSettingsProblem({ image: 'my/image:1' }), '');
  assert.match(dockerSettingsProblem({ image: '' }), /engineDockerImage/);
  assert.match(dockerSettingsProblem({ image: 'bad image' }), /空白/);
  assert.match(dockerSettingsProblem({ image: 'img', binary: 'bad\nbinary' }), /engineDockerBinary/);
  assert.equal(dockerRunArgsProblem(['--gpus', 'all', '--memory', '8g', '-e', 'FOO=bar']), '');
  assert.equal(dockerRunArgsProblem([
    '--gpus=all', '--memory=8g', '--init', '--read-only', '--cap-drop=ALL', '--platform', 'linux/amd64',
  ]), '');
  for (const args of [
    ['--name', 'other'],
    ['--name=other'],
    ['-p', '8080:8080'],
    ['-p8080:8080'],
    ['-v', '/host:/container'],
    ['--mount=type=bind,src=/host,dst=/container'],
    ['--network', 'host'],
    ['--entrypoint', 'sh'],
    ['--privileged'],
    ['--device=/dev/dri'],
  ]) {
    assert.notEqual(dockerRunArgsProblem(args), '', `expected rejection for ${args.join(' ')}`);
  }
  assert.notEqual(dockerRunArgsProblem(['--x'.repeat(300)]), '');
  assert.match(dockerRunArgsProblem(['--gpus all']), /独立参数/);
  assert.notEqual(dockerRunArgsProblem('--gpus all'), '');
  assert.notEqual(dockerRunArgsProblem(Array.from({ length: 101 }, () => '--quiet')), '');
  assert.match(dockerRunArgsProblem(['--network=host']), /白名单/);
  assert.match(dockerRunArgsProblem(['--security-opt', 'no-new-privileges']), /白名单/);
  assert.match(dockerRunArgsProblem(['--memory']), /缺少值/);
  assert.match(dockerRunArgsProblem(['--init=yes']), /不接受值/);
  assert.match(dockerRunArgsProblem(['all']), /位置参数/);
  assert.match(dockerRunArgsProblem(['-eFOO=bar']), /短参数/);
});

test('Docker container stop verifies the label before stopping', async () => {
  const root = tempRoot();
  try {
    const fake = path.join(root, 'fake-docker.mjs');
    const log = path.join(root, 'docker.log');
    fs.writeFileSync(fake, [
      "import fs from 'node:fs';",
      'const args = process.argv.slice(2);',
      "if (args[0] === 'inspect') {",
      "  if (process.env.AIM_FAKE_INSPECT === 'absent') { process.stderr.write('Error: No such container'); process.exit(1); }",
      "  process.stdout.write(`true\\t${process.env.AIM_FAKE_LABEL ?? ''}`);",
      '  process.exit(0);',
      '}',
      "if (args[0] === 'stop' || args[0] === 'rm') {",
      '  fs.appendFileSync(process.env.AIM_FAKE_LOG, `${args.join(" ")}\\n`);',
      "  if (args[0] === 'stop' && process.env.AIM_FAKE_STOP_FAIL === '1') process.exit(1);",
      '  process.exit(0);',
      '}',
      'process.exit(1);',
    ].join('\n'));
    const command = [process.execPath, fake];
    const old = { ...process.env };
    try {
      process.env.AIM_FAKE_LOG = log;
      process.env.AIM_FAKE_LABEL = 'Embedding/demo';
      const ok = await stopDockerContainer(command, 'aim-test', 'Embedding/demo');
      assert.deepEqual(ok, { gone: true, killed: true, reason: 'stopped' });
      const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
      assert.deepEqual(lines, ['stop --time 2 aim-test', 'rm -f aim-test']);

      fs.rmSync(log, { force: true });
      process.env.AIM_FAKE_LABEL = 'Other/model';
      assert.equal((await stopDockerContainer(command, 'aim-test', 'Embedding/demo')).reason, 'not-our-container');
      assert.equal(fs.existsSync(log), false);

      process.env.AIM_FAKE_INSPECT = 'absent';
      assert.equal((await stopDockerContainer(command, 'aim-test', 'Embedding/demo')).reason, 'absent');
      process.env.AIM_FAKE_INSPECT = '';
      process.env.AIM_FAKE_LABEL = 'Embedding/demo';
      process.env.AIM_FAKE_STOP_FAIL = '1';
      assert.equal((await stopDockerContainer(command, 'aim-test', 'Embedding/demo')).reason, 'stop-failed');
      assert.equal((await stopDockerContainer(command, '', 'Embedding/demo')).reason, 'no-container');

      delete process.env.AIM_FAKE_STOP_FAIL;
      fs.rmSync(log, { force: true });
      const syncRemoved = removeDockerContainerSync(command, 'aim-test', 'Embedding/demo');
      assert.deepEqual(syncRemoved, { gone: true, killed: true, reason: 'removed' });
      assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['rm -f aim-test']);
      process.env.AIM_FAKE_LABEL = 'Other/model';
      assert.equal(removeDockerContainerSync(command, 'aim-test', 'Embedding/demo').reason, 'not-our-container');
    } finally {
      for (const key of Object.keys(process.env)) {
        if (key.startsWith('AIM_FAKE_')) delete process.env[key];
      }
      Object.assign(process.env, old);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Docker mode can resolve a model without a host llama-server binary', async () => {
  const root = tempRoot();
  try {
    const modelDir = path.join(root, 'Embedding', 'docker');
    fs.mkdirSync(modelDir, { recursive: true });
    fs.writeFileSync(path.join(modelDir, 'model.gguf'), minimalGguf());
    const missingHostBinary = path.join(root, 'missing-llama-server');
    const local = resolveModel({ modelsRoot: root, modelId: 'Embedding/docker', defaultBinary: missingHostBinary });
    assert.equal(local.ok, false);
    const container = resolveModel({
      modelsRoot: root, modelId: 'Embedding/docker', defaultBinary: missingHostBinary, container: true,
    });
    assert.equal(container.ok, true);
    assert.equal(container.model.binary, 'llama-server');

    const rejected = await startLocalEngine({
      modelsRoot: root,
      modelId: 'Embedding/docker',
      defaultBinary: missingHostBinary,
      engineRuntime: 'docker',
      dockerImage: '',
    });
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /engineDockerImage|Docker 沙箱配置错误/);
  } finally {
    await stopAllLocalEngines();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Docker mode starts through the docker CLI, probes the mapped port, and stops the container', async () => {
  const root = tempRoot();
  try {
    const modelDir = path.join(root, 'Embedding', 'docker');
    fs.mkdirSync(modelDir, { recursive: true });
    fs.writeFileSync(path.join(modelDir, 'model.gguf'), minimalGguf());
    const fakeDocker = path.join(root, 'fake-docker.mjs');
    const stateDir = path.join(root, 'docker-state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(fakeDocker, [
      "import fs from 'node:fs';",
      "import http from 'node:http';",
      "import path from 'node:path';",
      'const stateDir = process.argv[2];',
      'const sub = process.argv[3];',
      'const rest = process.argv.slice(4);',
      "const stateFile = path.join(stateDir, 'container.json');",
      "const readState = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return null; } };",
      "if (sub === 'run') {",
      "  const name = rest[rest.indexOf('--name') + 1];",
      "  const label = rest[rest.indexOf('--label') + 1];",
      "  const port = Number(rest[rest.indexOf('--port') + 1]);",
      "  const model = label.slice(label.indexOf('=') + 1).split('/').pop();",
      "  fs.writeFileSync(stateFile, JSON.stringify({ name, label: label.slice(label.indexOf('=') + 1), pid: process.pid }));",
      "  const server = http.createServer((req, res) => {",
      "    if (req.url === '/health') { res.writeHead(200); res.end('ok'); return; }",
      "    if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: model }] })); return; }",
      "    res.writeHead(404); res.end();",
      "  });",
      "  server.listen(port, '127.0.0.1');",
      "} else if (sub === 'inspect') {",
      "  const state = readState();",
      "  const name = rest[rest.length - 1];",
      "  if (!state || state.name !== name) { process.stderr.write('Error: No such container'); process.exit(1); }",
      "  let alive = true; try { process.kill(state.pid, 0); } catch { alive = false; }",
      "  process.stdout.write(`${alive}\\t${state.label}`);",
      "} else if (sub === 'stop' || sub === 'rm') {",
      "  const state = readState();",
      "  if (state) {",
      "    if (sub === 'stop') { try { process.kill(state.pid, 'SIGTERM'); } catch {} }",
      "    else { try { fs.rmSync(stateFile, { force: true }); } catch {} }",
      "  }",
      "  if (sub === 'rm') { try { if (state) process.kill(state.pid, 'SIGTERM'); } catch {} }",
      "  process.exit(0);",
      '} else { process.exit(1); }',
    ].join('\n'));

    const started = await startLocalEngine({
      modelsRoot: root,
      modelId: 'Embedding/docker',
      defaultBinary: path.join(root, 'missing-host-llama-server'),
      engineRuntime: 'docker',
      dockerImage: 'fake/llama-server:latest',
      dockerCommand: [process.execPath, fakeDocker, stateDir],
      trustDir: path.join(root, 'trust'),
    });
    assert.equal(started.ok, true, started.error);
    assert.match(started.engine.command, /docker|fake-docker/);
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'container.json'), 'utf8'));
    assert.equal(state.label, 'Embedding/docker');
    const probe = await probeLockedEngine({
      id: 'Embedding/docker',
      runtime: 'docker',
      containerName: state.name,
      dockerCommand: [process.execPath, fakeDocker, stateDir],
      // A dead/recycled host CLI PID must not decide the container identity.
      pid: 999999,
      port: Number(new URL(started.engine.baseUrl).port),
      model: 'docker',
      modelPath: path.join(modelDir, 'model.gguf'),
    });
    assert.equal(probe.ok, true, probe.reason);

    const changed = await startLocalEngine({
      modelsRoot: root,
      modelId: 'Embedding/docker',
      defaultBinary: path.join(root, 'missing-host-llama-server'),
      engineRuntime: 'docker',
      dockerImage: 'fake/llama-server:next',
      dockerCommand: [process.execPath, fakeDocker, stateDir],
      trustDir: path.join(root, 'trust'),
    });
    assert.equal(changed.ok, false);
    assert.equal(changed.restartRequired, true);
    assert.match(changed.error, /运行方式或 Docker 配置已变更/);
    const oldPid = JSON.parse(fs.readFileSync(path.join(stateDir, 'container.json'), 'utf8')).pid;
    try { process.kill(oldPid, 'SIGKILL'); } catch {}
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try { process.kill(oldPid, 0); } catch { break; }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // A container that disappeared outside the plugin must not block a fresh
    // start; the stale in-memory/lock identity is released after inspect.
    const restarted = await startLocalEngine({
      modelsRoot: root,
      modelId: 'Embedding/docker',
      defaultBinary: path.join(root, 'missing-host-llama-server'),
      engineRuntime: 'docker',
      dockerImage: 'fake/llama-server:latest',
      dockerCommand: [process.execPath, fakeDocker, stateDir],
      trustDir: path.join(root, 'trust'),
    });
    assert.equal(restarted.ok, true, restarted.error);
    const stopped = await stopLocalEngine('Embedding/docker');
    assert.equal(stopped.ok, true);
    assert.equal(stopped.stopped, true);
    assert.equal(fs.existsSync(path.join(stateDir, 'container.json')), false);
  } finally {
    await stopAllLocalEngines();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Docker keeps a live container when its CLI exits and never claims gone on inspect failure', async () => {
  const root = tempRoot();
  const stateDir = path.join(root, 'docker-state');
  const oldInspectFail = process.env.AIM_FAKE_INSPECT_FAIL;
  try {
    const modelDir = path.join(root, 'Embedding', 'detached');
    fs.mkdirSync(modelDir, { recursive: true });
    fs.writeFileSync(path.join(modelDir, 'model.gguf'), minimalGguf());
    const fakeDocker = path.join(root, 'fake-docker.mjs');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(fakeDocker, [
      "import fs from 'node:fs';",
      "import http from 'node:http';",
      "import path from 'node:path';",
      "import { spawn } from 'node:child_process';",
      'const stateDir = process.argv[2];',
      'const sub = process.argv[3];',
      'const rest = process.argv.slice(4);',
      "const stateFile = path.join(stateDir, 'container.json');",
      "const readState = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return null; } };",
      "if (sub === '__serve') {",
      '  const port = Number(rest[0]);',
      '  const model = rest[1];',
      "  const server = http.createServer((req, res) => {",
      "    if (req.url === '/health') { res.writeHead(200); res.end('ok'); return; }",
      "    if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: model }] })); return; }",
      "    res.writeHead(404); res.end();",
      '  });',
      "  server.listen(port, '127.0.0.1');",
      "} else if (sub === 'run') {",
      "  const name = rest[rest.indexOf('--name') + 1];",
      "  const label = rest[rest.indexOf('--label') + 1];",
      "  const port = Number(rest[rest.indexOf('--port') + 1]);",
      "  const model = label.slice(label.indexOf('=') + 1).split('/').pop();",
      "  const child = spawn(process.execPath, [process.argv[1], stateDir, '__serve', String(port), model], { detached: true, stdio: 'ignore', windowsHide: true });",
      "  fs.writeFileSync(stateFile, JSON.stringify({ name, label: label.slice(label.indexOf('=') + 1), pid: child.pid }));",
      '  child.unref();',
      '  process.exit(0);',
      "} else if (sub === 'inspect') {",
      "  if (process.env.AIM_FAKE_INSPECT_FAIL === '1') { process.stderr.write('daemon unavailable'); process.exit(1); }",
      '  const state = readState();',
      '  const name = rest[rest.length - 1];',
      "  if (!state || state.name !== name) { process.stderr.write('Error: No such container'); process.exit(1); }",
      "  let alive = true; try { process.kill(state.pid, 0); } catch { alive = false; }",
      "  process.stdout.write(`${alive}\\t${state.label}`);",
      "} else if (sub === 'stop' || sub === 'rm') {",
      '  const state = readState();',
      '  if (state) { try { process.kill(state.pid, \'SIGTERM\'); } catch {} }',
      "  if (sub === 'rm') { try { fs.rmSync(stateFile, { force: true }); } catch {} }",
      '  process.exit(0);',
      '} else { process.exit(1); }',
    ].join('\n'));

    const started = await startLocalEngine({
      modelsRoot: root,
      modelId: 'Embedding/detached',
      defaultBinary: path.join(root, 'missing-host-llama-server'),
      engineRuntime: 'docker',
      dockerImage: 'fake/llama-server:latest',
      dockerCommand: [process.execPath, fakeDocker, stateDir],
      trustDir: path.join(root, 'trust'),
    });
    assert.equal(started.ok, true, started.error);
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'container.json'), 'utf8'));
    assert.equal(state.label, 'Embedding/detached');
    const baseUrl = new URL(started.engine.baseUrl);

    process.env.AIM_FAKE_INSPECT_FAIL = '1';
    const uncertain = await stopLocalEngine('Embedding/detached');
    assert.equal(uncertain.ok, false, 'an unanswerable inspect must not count as a stopped container');
    assert.match(uncertain.error, /Docker 容器/);
    assert.equal(fs.existsSync(path.join(stateDir, 'container.json')), true);
    const health = await fetch(`${baseUrl.origin}/health`, { signal: AbortSignal.timeout(2000) });
    assert.equal(health.ok, true, 'the detached container must survive the CLI-exit and inspect-failure paths');

    delete process.env.AIM_FAKE_INSPECT_FAIL;
    const stopped = await stopLocalEngine('Embedding/detached');
    assert.equal(stopped.ok, true);
    assert.equal(stopped.stopped, true);
    assert.equal(fs.existsSync(path.join(stateDir, 'container.json')), false);
  } finally {
    if (oldInspectFail === undefined) delete process.env.AIM_FAKE_INSPECT_FAIL;
    else process.env.AIM_FAKE_INSPECT_FAIL = oldInspectFail;
    await stopAllLocalEngines();
    try {
      const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'container.json'), 'utf8'));
      if (Number.isInteger(state.pid)) {
        try { process.kill(state.pid, 'SIGKILL'); } catch {}
      }
    } catch {
      // Nothing left to clean up.
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Docker slow-load adoption keeps the lock and reuses the container after health recovers', async () => {
  const root = tempRoot();
  const modelId = 'Embedding/slow';
  let server = null;
  try {
    const modelDir = path.join(root, 'Embedding', 'slow');
    fs.mkdirSync(modelDir, { recursive: true });
    const modelPath = path.join(modelDir, 'model.gguf');
    fs.writeFileSync(modelPath, minimalGguf());

    let healthy = false;
    server = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(healthy ? 200 : 503);
        res.end(healthy ? 'ok' : 'loading');
        return;
      }
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'slow' }] }));
        return;
      }
      if (req.url === '/props') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const fakeDocker = path.join(root, 'fake-docker.mjs');
    fs.writeFileSync(fakeDocker, [
      'const name = process.argv[2];',
      'const args = process.argv.slice(3);',
      "if (args[0] === 'inspect' && args[args.length - 1] === name) {",
      "  process.stdout.write('true\\tEmbedding/slow');",
      '  process.exit(0);',
      '}',
      "if (args[0] === 'inspect') { process.stderr.write('Error: No such container'); process.exit(1); }",
      'process.exit(1);',
    ].join('\n'));
    const dockerCommand = [process.execPath, fakeDocker, 'aim-slow-container'];

    const resolved = resolveModel({ modelsRoot: root, modelId, container: true });
    assert.equal(resolved.ok, true, resolved.error);
    const model = resolved.model;
    const state = {
      id: modelId,
      kind: 'embedding',
      model,
      runtime: 'docker',
      containerName: 'aim-slow-container',
      dockerCommand,
      port,
      baseUrl: `http://127.0.0.1:${port}`,
      command: 'docker run fake/image',
      startedAt: new Date().toISOString(),
      // Simulate a lock written before Docker stopped treating the host
      // llama-server path as part of the model identity.
      fingerprint: { ...modelFingerprint(model), binary: path.join(root, 'legacy-host-llama-server') },
      launchFingerprint: null,
      ready: true,
      child: null,
      pid: null,
    };
    saveEngineLock(state);

    const adopted = await restoreLocalEngines({ modelsRoot: root });
    const adoptedEngine = adopted.find((engine) => engine.id === modelId);
    assert.ok(adoptedEngine, 'the Docker lock row must be adopted while the container is loading');
    assert.equal(adoptedEngine.ready, false);
    assert.match(adoptedEngine.error, /Docker 容器 .* 仍在运行/);

    healthy = true;
    const reused = await startLocalEngine({
      modelsRoot: root,
      modelId,
      defaultBinary: path.join(root, 'missing-host-llama-server'),
      engineRuntime: 'docker',
      dockerImage: 'fake/image:latest',
      dockerCommand,
      trustDir: path.join(root, 'trust'),
    });
    assert.equal(reused.ok, true, reused.error);
    assert.equal(reused.engine.ready, true);
    assert.equal(reused.engine.adopted, true, 'the recovered engine must be the adopted container, not a new spawn');
    removeEngineLock(root, modelId);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await stopAllLocalEngines();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
