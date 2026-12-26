/**
 * Engine backend boundary: launch plans, workload identity/aliveness, stop and
 * emergency cleanup. Host process and Docker container differences belong
 * here, not in the runtime state machine or lock-file code.
 */

import { pidAlive } from './local-engine-base.js';
import { buildServerArgs, commandLine } from './local-engine-config.js';
import {
  buildDockerRunSpec, dockerCommandArgv, dockerCommandLine,
  removeDockerContainerSync, stopDockerContainer,
} from './local-engine-docker.js';
import { engineLaunchFingerprint, dockerSettingsProblem, normalizeEngineRuntime } from './local-engine-policy.js';
import { isVerifiedEngineProcess } from './local-engine-probe.js';
import { sleep } from './async-utils.js';

/** @param {any} pid @param {number} timeoutMs */
async function waitForPidExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await sleep(100);
  }
  return !pidAlive(pid);
}

/** @param {any} state */
async function stopDockerWorkload(state) {
  const child = state.child;
  const result = await stopDockerContainer(
    state.dockerCommand ?? 'docker',
    String(state.containerName ?? ''),
    String(state.model?.id ?? state.id ?? ''),
  );
  if (!result.gone) {
    // A missing/failed Docker daemon must not be mistaken for a missing
    // container. The attached `docker run` CLI can exit while the container is
    // still running; only Docker's own inspect result may declare it gone.
    return result;
  }
  if (child && child.exitCode === null && child.signalCode === null) {
    const pid = child.pid;
    if (!Number.isInteger(pid) || !(await waitForPidExit(pid, 1200))) {
      try {
        child.kill('SIGKILL');
      } catch {
        // The CLI may have exited between the check and the signal.
      }
    }
  }
  return result;
}

/** @param {any} state */
async function stopLocalWorkload(state) {
  if (!state) return { gone: true, killed: false, reason: 'no-state' };
  const child = state.child;
  const pid = child?.pid ?? state.pid;
  if (!Number.isInteger(pid) || pid <= 0) return { gone: true, killed: false, reason: 'no-pid' };
  if (child && (child.exitCode !== null || child.signalCode !== null)) {
    return { gone: true, killed: false, reason: 'already-gone' };
  }
  if (!pidAlive(pid)) return { gone: true, killed: false, reason: 'already-gone' };
  if (!child && !(await isVerifiedEngineProcess(state))) {
    // The lock is stale, but the PID now belongs to something else. Do not
    // signal it; the caller removes the lock as part of the stale cleanup.
    return { gone: true, killed: false, reason: 'not-our-process' };
  }

  /** @param {any} name */
  const signal = async (name) => {
    try {
      if (child) {
        // Never fall through to process.kill(pid) after the child handle has
        // exited: that PID may already belong to an unrelated process.
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.kill(name);
        return;
      }
      if (!pidAlive(pid)) return;
      // An adopted process has no child handle; re-verify the command line
      // immediately before the bare PID signal to narrow the reuse window.
      if (!(await isVerifiedEngineProcess(state))) return;
      process.kill(pid, name);
    } catch {
      // The process may have exited between the liveness check and the signal.
    }
  };

  await signal('SIGTERM');
  if (await waitForPidExit(pid, 1500)) return { gone: true, killed: true, reason: 'stopped' };
  // Do not SIGKILL a PID whose child handle already reports exit: the OS may
  // have recycled the number during the wait.
  if (child && (child.exitCode !== null || child.signalCode !== null)) {
    return { gone: true, killed: true, reason: 'stopped' };
  }
  await signal('SIGKILL');
  return (await waitForPidExit(pid, 3000))
    ? { gone: true, killed: true, reason: 'stopped' }
    : { gone: false, killed: true, reason: 'still-running' };
}

/** @param {any} input */
function dockerValidation(input) {
  const problem = dockerSettingsProblem({
    image: input?.dockerImage,
    binary: input?.dockerBinary,
    runArgs: input?.dockerRunArgs,
  });
  return problem === '' ? '' : `Docker 沙箱配置错误：${problem}`;
}

/** @param {'local' | 'isolated'} runtime @param {any} model @param {number} port @param {any} input */
function localLaunchPlan(runtime, model, port, input) {
  return {
    runtime,
    sandbox: runtime === 'isolated',
    container: false,
    command: commandLine(model, port),
    spawnArgv: [model.binary, ...buildServerArgs(model, port)],
    containerName: '',
    dockerCommand: null,
    launchFingerprint: engineLaunchFingerprint(runtime, input),
  };
}

/** @type {Record<string, any>} */
const BACKENDS = Object.freeze({
  local: Object.freeze({
    kind: 'local',
    container: false,
    sandbox: false,
    validate: () => '',
    fingerprint: (/** @type {any} */ input) => engineLaunchFingerprint('local', input),
    launchPlan: (/** @type {any} */ model, /** @type {number} */ port, /** @type {any} */ input) => (
      localLaunchPlan('local', model, port, input)
    ),
    isAlive: (/** @type {any} */ state) => (
      Number.isInteger(state?.pid) && pidAlive(state.pid)
    ),
    stop: stopLocalWorkload,
    emergencyCleanup: (/** @type {any} */ state) => {
      if (state.child) state.child.kill('SIGKILL');
    },
  }),
  isolated: Object.freeze({
    kind: 'isolated',
    container: false,
    sandbox: true,
    validate: () => '',
    fingerprint: (/** @type {any} */ input) => engineLaunchFingerprint('isolated', input),
    launchPlan: (/** @type {any} */ model, /** @type {number} */ port, /** @type {any} */ input) => (
      localLaunchPlan('isolated', model, port, input)
    ),
    isAlive: (/** @type {any} */ state) => (
      Number.isInteger(state?.pid) && pidAlive(state.pid)
    ),
    stop: stopLocalWorkload,
    emergencyCleanup: (/** @type {any} */ state) => {
      if (state.child) state.child.kill('SIGKILL');
    },
  }),
  docker: Object.freeze({
    kind: 'docker',
    container: true,
    sandbox: true,
    validate: dockerValidation,
    fingerprint: (/** @type {any} */ input) => engineLaunchFingerprint('docker', input),
    launchPlan: (/** @type {any} */ model, /** @type {number} */ port, /** @type {any} */ input) => {
      const spec = buildDockerRunSpec(model, port, {
        image: input?.dockerImage,
        binary: input?.dockerBinary,
        runArgs: input?.dockerRunArgs,
      });
      const dockerCommand = input?.dockerCommand ?? 'docker';
      return {
        runtime: 'docker',
        sandbox: true,
        container: true,
        command: dockerCommandLine(dockerCommand, spec.args),
        spawnArgv: dockerCommandArgv(dockerCommand, spec.args),
        containerName: spec.containerName,
        dockerCommand,
        launchFingerprint: engineLaunchFingerprint('docker', input),
      };
    },
    isAlive: (/** @type {any} */ state) => Boolean(state?.containerName),
    stop: stopDockerWorkload,
    emergencyCleanup: (/** @type {any} */ state) => {
      if (state.runtime === 'docker' && state.containerName && state.child) {
        // Only clean up a container this process spawned. Adopted containers
        // deliberately survive a plugin reload/dispose, just like adopted host
        // processes; the helper verifies the label before force-removing.
        removeDockerContainerSync(
          state.dockerCommand ?? 'docker',
          state.containerName,
          String(state.model?.id ?? state.id ?? ''),
        );
      }
      if (state.child) state.child.kill('SIGKILL');
    },
  }),
});

/** @param {any} runtime */
export function engineBackend(runtime) {
  return BACKENDS[normalizeEngineRuntime(runtime)] ?? BACKENDS.local;
}

/** @param {any} stateOrRow */
export function engineBackendFor(stateOrRow) {
  if (stateOrRow?.runtime === 'docker' || stateOrRow?.sandboxMode === 'docker') return BACKENDS.docker;
  if (stateOrRow?.runtime === 'isolated' || (stateOrRow?.sandboxMode === true && stateOrRow?.sandboxBackend !== 'docker')) {
    return BACKENDS.isolated;
  }
  return BACKENDS.local;
}

/** @param {any} state */
export function stopEngineWorkload(state) {
  return engineBackendFor(state).stop(state);
}

/** @param {any} state */
export function emergencyCleanupEngine(state) {
  try {
    engineBackendFor(state).emergencyCleanup(state);
  } catch {
    // Best effort on process shutdown.
  }
}
