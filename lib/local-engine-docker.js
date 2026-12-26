/**
 * Docker adapter for the local llama.cpp engine.
 *
 * The plugin does not install Docker, build images, or download llama-server.
 * The user prepares an image that contains llama-server (or a compatible
 * command) and the plugin only adapts the launch: the model root is mounted
 * read-only, the HTTP port is published on host loopback, and the image's
 * command receives the same llama-server flags with container paths.
 */

import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

import { buildServerArgs } from './local-engine-config.js';
import { dockerSettingsProblem } from './local-engine-policy.js';

export { dockerRunArgsProblem, dockerSettingsProblem } from './local-engine-policy.js';

export const DOCKER_MODELS_DIR = '/models';
export const DOCKER_MODEL_FILE = '/models/model.gguf';
export const DOCKER_ENGINE_LABEL = 'ai-for-memory.engine';
const DOCKER_DEFAULT_BINARY = 'llama-server';

/** @param {any} value */
function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {any} modelId @param {string} [nonce] */
export function dockerContainerName(modelId, nonce = randomBytes(4).toString('hex')) {
  const safe = String(modelId ?? 'model')
    .replace(/[^a-zA-Z0-9_.-]+/g, '-')
    .replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, '')
    .slice(0, 28) || 'model';
  return `ai-for-memory-engine-${safe}-${nonce}`;
}

/** @param {string} value */
function quoteArg(value) {
  const text = String(value);
  return /[\s"]/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text;
}

/** @param {any} dockerCommand @param {string[]} args */
export function dockerCommandArgv(dockerCommand, args) {
  const prefix = Array.isArray(dockerCommand)
    ? dockerCommand.map((part) => String(part))
    : [String(dockerCommand || 'docker')];
  return [...prefix, ...args];
}

/** @param {any} dockerCommand @param {string[]} args */
export function dockerCommandLine(dockerCommand, args) {
  return dockerCommandArgv(dockerCommand, args).map(quoteArg).join(' ');
}

/**
 * Only the selected GGUF file is mounted into the container. Map that exact
 * host path to the fixed read-only container path; any other host path is left
 * untouched and therefore does not exist inside the container.
 *
 * @param {string} arg
 * @param {string} modelPath
 */
function mapContainerArg(arg, modelPath) {
  const eq = arg.indexOf('=');
  const value = eq > 0 ? arg.slice(eq + 1) : arg;
  const prefix = eq > 0 ? arg.slice(0, eq + 1) : '';
  if (typeof value !== 'string' || !path.isAbsolute(value)) return arg;
  const caseFold = (/** @type {string} */ text) => (
    process.platform === 'win32' ? text.toLowerCase() : text
  );
  if (caseFold(path.resolve(value)) !== caseFold(path.resolve(modelPath))) return arg;
  return `${prefix}${DOCKER_MODEL_FILE}`;
}

/**
 * Convert llama-server flags for a container: bind to all interfaces inside
 * the container (the host publish still uses 127.0.0.1) and remap model paths
 * under the read-only root mount.
 *
 * @param {any} model
 * @param {number} port
 */
export function dockerServerArgs(model, port) {
  const args = buildServerArgs(model, port).slice();
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--host' && i + 1 < args.length) {
      args[i + 1] = '0.0.0.0';
      i += 1;
      continue;
    }
    if (args[i].startsWith('--host=')) {
      args[i] = '--host=0.0.0.0';
      continue;
    }
    args[i] = mapContainerArg(args[i], model.modelPath);
  }
  return args;
}

/**
 * Build the full `docker run ...` argv (without the leading docker command).
 * Adapter-owned flags are last so user options cannot reuse/override them.
 *
 * @param {any} model
 * @param {number} port
 * @param {{image?: any, binary?: any, runArgs?: any, containerName?: string}} [options]
 */
export function buildDockerRunSpec(model, port, options = {}) {
  const problem = dockerSettingsProblem(options);
  if (problem !== '') throw new Error(problem);
  const image = cleanString(options.image);
  const binary = cleanString(options.binary) || DOCKER_DEFAULT_BINARY;
  const containerName = cleanString(options.containerName) || dockerContainerName(model.id);
  const runArgs = Array.isArray(options.runArgs)
    ? options.runArgs.map((value) => String(value).trim())
    : [];
  const args = [
    'run',
    '--rm',
    ...runArgs,
    '--name', containerName,
    '--label', `${DOCKER_ENGINE_LABEL}=${model.id}`,
    '--network', 'bridge',
    '-p', `127.0.0.1:${port}:${port}`,
    // Mount only the selected GGUF, not the whole models root or memory store.
    '-v', `${path.resolve(model.modelPath)}:${DOCKER_MODEL_FILE}:ro`,
    '--workdir', '/tmp',
    '--entrypoint', binary,
    image,
    ...dockerServerArgs(model, port),
  ];
  return { containerName, image, binary, args };
}

/** @param {any} dockerCommand @param {string[]} args @param {{timeoutMs?: number}} [options] */
function runDocker(dockerCommand, args, options = {}) {
  const argv = dockerCommandArgv(dockerCommand, args);
  return new Promise((resolve) => {
    execFile(argv[0], argv.slice(1), {
      windowsHide: true,
      timeout: options.timeoutMs ?? 15000,
      maxBuffer: 1024 * 1024,
    }, (error, stdout, stderr) => {
      const textOut = String(stdout ?? '');
      const textErr = String(stderr ?? '');
      if (error) {
        resolve({
          ok: false,
          stdout: textOut,
          stderr: textErr || String(/** @type {any} */ (error)?.message ?? error),
        });
        return;
      }
      resolve({ ok: true, stdout: textOut, stderr: textErr });
    });
  });
}

/**
 * Read the container's running state and plugin label. Docker (not the host
 * CLI PID) is the source of truth for container identity.
 *
 * @param {any} dockerCommand
 * @param {string} containerName
 * @param {string} modelId
 * @param {{timeoutMs?: number}} [options]
 */
export async function inspectDockerContainer(dockerCommand, containerName, modelId, options = {}) {
  const name = cleanString(containerName);
  if (name === '' || cleanString(modelId) === '') {
    return { ok: false, absent: false, present: false, ours: false, running: false, reason: 'no-identity' };
  }
  const format = `{{.State.Running}}\t{{ index .Config.Labels "${DOCKER_ENGINE_LABEL}" }}`;
  const inspect = await runDocker(dockerCommand, ['inspect', '--format', format, name], {
    timeoutMs: Math.min(options.timeoutMs ?? 5000, 5000),
  });
  if (!inspect.ok) {
    if (/no such (container|object)|not found/i.test(inspect.stderr)) {
      return { ok: false, absent: true, present: false, ours: false, running: false, reason: 'absent' };
    }
    return { ok: false, absent: false, present: false, ours: false, running: false, reason: 'inspect-failed' };
  }
  const line = inspect.stdout.trim().split(/\r?\n/)[0] ?? '';
  const tab = line.indexOf('\t');
  const running = tab === -1 ? false : line.slice(0, tab).toLowerCase() === 'true';
  const label = tab === -1 ? '' : line.slice(tab + 1);
  return {
    ok: true,
    absent: false,
    present: true,
    ours: label === modelId,
    running,
    reason: label === modelId ? (running ? 'running' : 'stopped') : 'not-our-container',
  };
}

/**
 * Stop and remove one container after proving (by label) that it belongs to
 * this engine. A missing container is already gone; a label mismatch is never
 * touched.
 *
 * @param {any} dockerCommand
 * @param {string} containerName
 * @param {string} modelId
 * @param {{timeoutMs?: number}} [options]
 * @returns {Promise<{gone: boolean, killed: boolean, reason: string}>}
 */
export async function stopDockerContainer(dockerCommand, containerName, modelId, options = {}) {
  const name = cleanString(containerName);
  if (name === '' || cleanString(modelId) === '') {
    return { gone: true, killed: false, reason: 'no-container' };
  }
  const inspect = await inspectDockerContainer(dockerCommand, name, modelId, options);
  if (!inspect.ok) {
    if (inspect.absent) return { gone: true, killed: false, reason: 'absent' };
    return { gone: false, killed: false, reason: 'inspect-failed' };
  }
  if (!inspect.ours) {
    return { gone: false, killed: false, reason: 'not-our-container' };
  }
  const stopped = await runDocker(dockerCommand, ['stop', '--time', '2', name], {
    timeoutMs: options.timeoutMs ?? 10000,
  });
  if (!stopped.ok && !/no such (container|object)/i.test(stopped.stderr)) {
    return { gone: false, killed: false, reason: 'stop-failed' };
  }
  const removed = await runDocker(dockerCommand, ['rm', '-f', name], {
    timeoutMs: options.timeoutMs ?? 10000,
  });
  if (!removed.ok && !/no such (container|object)/i.test(removed.stderr)) {
    return { gone: false, killed: false, reason: 'remove-failed' };
  }
  return { gone: true, killed: true, reason: 'stopped' };
}

/**
 * Synchronous emergency cleanup for the process-exit hook. It still checks the
 * plugin label before force-removing, so an adopted container with a recycled
 * name is never removed blindly. This is backend-owned lifecycle code so the
 * exit handler does not need to know Docker's argument grammar.
 *
 * @param {any} dockerCommand
 * @param {string} containerName
 * @param {string} modelId
 * @param {{timeoutMs?: number}} [options]
 */
export function removeDockerContainerSync(dockerCommand, containerName, modelId, options = {}) {
  const name = cleanString(containerName);
  if (name === '' || cleanString(modelId) === '') {
    return { gone: true, killed: false, reason: 'no-container' };
  }
  const format = `{{.State.Running}}\t{{ index .Config.Labels "${DOCKER_ENGINE_LABEL}" }}`;
  let label;
  try {
    const argv = dockerCommandArgv(dockerCommand, ['inspect', '--format', format, name]);
    const output = execFileSync(argv[0], argv.slice(1), {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: Math.min(options.timeoutMs ?? 2000, 2000),
      windowsHide: true,
    }).trim();
    const line = output.split(/\r?\n/)[0] ?? '';
    const tab = line.indexOf('\t');
    label = tab === -1 ? '' : line.slice(tab + 1);
  } catch (/** @type {any} */ error) {
    if (/no such (container|object)|not found/i.test(String(error?.stderr ?? error?.message ?? ''))) {
      return { gone: true, killed: false, reason: 'absent' };
    }
    return { gone: false, killed: false, reason: 'inspect-failed' };
  }
  if (label !== modelId) return { gone: false, killed: false, reason: 'not-our-container' };
  try {
    const argv = dockerCommandArgv(dockerCommand, ['rm', '-f', name]);
    execFileSync(argv[0], argv.slice(1), {
      stdio: 'ignore',
      timeout: options.timeoutMs ?? 3000,
      windowsHide: true,
    });
    return { gone: true, killed: true, reason: 'removed' };
  } catch (/** @type {any} */ error) {
    if (/no such (container|object)|not found/i.test(String(error?.stderr ?? error?.message ?? ''))) {
      return { gone: true, killed: false, reason: 'absent' };
    }
    return { gone: false, killed: false, reason: 'remove-failed' };
  }
}
