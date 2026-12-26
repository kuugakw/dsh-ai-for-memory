/**
 * Engine workload identity shared by lock probing, process verification and
 * the Docker adapter. A PID alone is never an engine identity; Docker uses the
 * container label/name, and host processes use the recorded command line.
 */

import { pidAlive, sameRealPath, listLlamaServerProcesses, parseLlamaServerCommandLine } from './local-engine-base.js';
import { ENGINE_OWNER } from './local-engine-config.js';
import { inspectDockerContainer } from './local-engine-docker.js';

/** @param {any} state */
export function lockRow(state) {
  const runtime = state.runtime === 'docker'
    ? 'docker'
    : (state.runtime === 'isolated' ? 'isolated' : 'local');
  const docker = runtime === 'docker';
  return {
    id: state.id,
    kind: state.kind,
    owner: ENGINE_OWNER,
    // A Docker container is identified by its label/name, never by the host
    // PID of the attached Docker CLI.
    pid: docker ? null : (state.child?.pid ?? state.pid ?? null),
    runtime,
    port: state.port,
    model: state.model.model,
    modelPath: state.model.modelPath,
    baseUrl: state.baseUrl,
    command: state.command,
    startedAt: state.startedAt,
    fingerprint: state.fingerprint ?? null,
    launchFingerprint: state.launchFingerprint ?? null,
    ready: state.ready === true,
    ...(docker
      ? {
        containerName: state.containerName ?? '',
        dockerCommand: state.dockerCommand ?? 'docker',
      }
      : {}),
  };
}

/** @param {any} row */
export function rowRuntime(row) {
  if (row?.runtime === 'docker' || row?.sandboxMode === 'docker') return 'docker';
  return row?.runtime === 'isolated' ? 'isolated' : 'local';
}

/**
 * Check only the backend-owned identity: host PID liveness or Docker's
 * container label/running state. Health and model matching happen later in
 * probeLockedEngine.
 *
 * @param {any} row
 */
export async function probeWorkloadIdentity(row) {
  if (rowRuntime(row) === 'docker') {
    const container = await inspectDockerContainer(
      row.dockerCommand ?? 'docker', row.containerName ?? '', row.id ?? '',
    );
    if (!container.ok) {
      return {
        ok: false,
        reason: container.absent ? 'container-absent' : `container-${container.reason}`,
      };
    }
    if (!container.ours) return { ok: false, reason: 'container-not-ours' };
    if (!container.running) return { ok: false, reason: 'container-stopped' };
    return { ok: true };
  }
  if (row.pid !== null && row.pid !== undefined && !pidAlive(row.pid)) {
    return { ok: false, reason: 'process-dead' };
  }
  return { ok: true };
}

/**
 * A PID is not an identity: Windows and Unix can recycle it. Before an adopted
 * process may be signalled, prove that it is still the llama-server for this
 * model and port rather than whatever process inherited the old PID.
 *
 * @param {any} state
 */
export async function workloadBelongs(state) {
  if (state?.runtime === 'docker' || state?.sandboxMode === 'docker') {
    const container = await inspectDockerContainer(
      state.dockerCommand ?? 'docker', state.containerName ?? '', state.id ?? '',
    );
    return container.ok && container.ours && container.running;
  }
  const pid = Number.isInteger(state?.pid) ? state.pid : 0;
  if (pid <= 0) return false;
  const rows = await listLlamaServerProcesses();
  const row = rows.find((candidate) => candidate?.pid === pid);
  if (!row) return false;
  const parsed = parseLlamaServerCommandLine(row.commandLine);
  if (!parsed) return false;
  const expectedPath = state.model?.modelPath;
  if (!expectedPath || !sameRealPath(parsed.modelPath, expectedPath)) return false;
  return parsed.port === state.port;
}
