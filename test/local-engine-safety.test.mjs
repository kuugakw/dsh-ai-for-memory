import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  createEngineRunDir, removeEngineRunDir, sanitizedEngineEnv,
} from '../lib/local-engine-safety.js';
import { startLocalEngine, stopAllLocalEngines } from '../lib/local-engine.js';
import { ggufTrustFile } from '../lib/gguf-trust.js';
import { minimalGguf, tempRoot } from './helpers.mjs';

test('engine environment and run directory isolate the child from model folders and secrets', () => {
  const env = sanitizedEngineEnv({
    PATH: '/usr/bin',
    SystemRoot: 'C:\\Windows',
    CUDA_VISIBLE_DEVICES: '0',
    OMP_NUM_THREADS: '4',
    GGML_BACKEND_PATH: '/opt/ggml',
    DOCKER_HOST: 'tcp://127.0.0.1:2375',
    HOME: '/home/user',
    DSH_HOME: '/secret/dsh',
    OPENAI_API_KEY: 'sk-secret',
    LD_PRELOAD: '/tmp/evil.so',
    RANDOM_VARIABLE: 'value',
  });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.SystemRoot, 'C:\\Windows');
  assert.equal(env.CUDA_VISIBLE_DEVICES, '0');
  assert.equal(env.OMP_NUM_THREADS, '4');
  assert.equal(env.GGML_BACKEND_PATH, '/opt/ggml');
  assert.equal(env.DOCKER_HOST, 'tcp://127.0.0.1:2375');
  assert.equal(env.HOME, '/home/user');
  assert.equal(env.DSH_HOME, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.LD_PRELOAD, undefined);
  assert.equal(env.RANDOM_VARIABLE, undefined);

  const root = tempRoot();
  try {
    const runDir = createEngineRunDir({ baseDir: path.join(root, 'run') });
    assert.equal(fs.statSync(runDir).isDirectory(), true);
    assert.deepEqual(fs.readdirSync(runDir), []);
    assert.ok(runDir.startsWith(path.join(root, 'run') + path.sep));
    removeEngineRunDir(runDir);
    assert.equal(fs.existsSync(runDir), false);
    removeEngineRunDir('');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('local engine launch refuses a malformed GGUF before spawning llama-server', async () => {
  const root = tempRoot();
  try {
    const modelDir = path.join(root, 'Embedding', 'safety');
    fs.mkdirSync(modelDir, { recursive: true });
    fs.writeFileSync(path.join(modelDir, 'model.gguf'), 'not a gguf file', 'utf8');
    const trustDir = path.join(root, 'trust');
    const rejected = await startLocalEngine({
      modelsRoot: root,
      modelId: 'Embedding/safety',
      defaultBinary: `llama-server-safety-${process.pid}`,
      trustDir,
    });
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /GGUF 安全预检失败/);
    assert.match(rejected.error, /魔数|过短/);
    await stopAllLocalEngines();

    fs.writeFileSync(path.join(modelDir, 'model.gguf'), minimalGguf());
    const accepted = await startLocalEngine({
      modelsRoot: root,
      modelId: 'Embedding/safety',
      defaultBinary: `llama-server-safety-${process.pid}`,
      trustDir,
    });
    assert.equal(accepted.ok, false);
    assert.doesNotMatch(accepted.error, /GGUF 安全预检失败/);
    assert.match(accepted.error, /llama-server/);

    fs.writeFileSync(path.join(modelDir, 'model.gguf'), Buffer.concat([minimalGguf(), Buffer.from('tampered')]));
    const changed = await startLocalEngine({
      modelsRoot: root,
      modelId: 'Embedding/safety',
      defaultBinary: `llama-server-safety-${process.pid}`,
      trustDir,
    });
    assert.equal(changed.ok, false);
    assert.match(changed.error, /GGUF 信任校验失败/);
  } finally {
    await stopAllLocalEngines();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the engine runtime changes launch isolation without disabling GGUF checks', async () => {
  const root = tempRoot();
  try {
    const modelDir = path.join(root, 'Embedding', 'toggle');
    fs.mkdirSync(modelDir, { recursive: true });
    fs.writeFileSync(path.join(modelDir, 'model.gguf'), 'not a gguf file', 'utf8');
    const trustDir = path.join(root, 'trust');
    const rejected = await startLocalEngine({
      modelsRoot: root,
      modelId: 'Embedding/toggle',
      defaultBinary: `llama-server-toggle-${process.pid}`,
      engineRuntime: 'local',
      trustDir,
    });
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /GGUF 安全预检失败/);
    assert.equal(fs.existsSync(ggufTrustFile(trustDir)), false);

    fs.writeFileSync(path.join(modelDir, 'model.gguf'), minimalGguf());
    const direct = await startLocalEngine({
      modelsRoot: root,
      modelId: 'Embedding/toggle',
      defaultBinary: `llama-server-toggle-${process.pid}`,
      engineRuntime: 'local',
      trustDir,
    });
    assert.equal(direct.ok, false);
    assert.match(direct.error, /llama-server/);
    assert.equal(fs.existsSync(ggufTrustFile(trustDir)), true);

    const sandboxed = await startLocalEngine({
      modelsRoot: root,
      modelId: 'Embedding/toggle',
      defaultBinary: `llama-server-toggle-${process.pid}`,
      engineRuntime: 'isolated',
      trustDir,
    });
    assert.equal(sandboxed.ok, false);
    assert.match(sandboxed.error, /llama-server/);
  } finally {
    await stopAllLocalEngines();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
