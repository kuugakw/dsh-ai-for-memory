/**
 * Pure local-engine policy shared by config validation, the runtime and the
 * Docker adapter. This module deliberately has no imports from engine
 * implementations so config/state code does not depend on how an engine is
 * launched.
 */

export const ENGINE_RUNTIMES = Object.freeze(['local', 'isolated', 'docker']);

const DOCKER_DEFAULT_BINARY = 'llama-server';
const DOCKER_MAX_RUN_ARGS = 100;
const DOCKER_MAX_ARG_LENGTH = 500;

/**
 * Explicit allowlist for user-supplied `docker run` options. Everything else
 * is rejected by default, including Docker-owned lifecycle/mount/network flags
 * and future Docker flags. `true` means the option consumes a value.
 */
/** @type {Readonly<Record<string, boolean>>} */
export const DOCKER_ALLOWED_OPTIONS = Object.freeze({
  // Compute/GPU and resource limits.
  '--gpus': true,
  '--memory': true,
  '-m': true,
  '--memory-reservation': true,
  '--memory-swap': true,
  '--shm-size': true,
  '--cpus': true,
  '--cpuset-cpus': true,
  '--cpuset-mems': true,
  '--cpu-shares': true,
  '--cpu-period': true,
  '--cpu-quota': true,
  '--pids-limit': true,
  // Runtime tuning / resource controls inside the prepared image.
  '--env': true,
  '-e': true,
  '--user': true,
  '-u': true,
  '--ulimit': true,
  '--platform': true,
  // Conservative hardening options (no host mounts/network changes).
  '--cap-drop': true,
  '--init': false,
  '--read-only': false,
});

const DOCKER_MAX_OPTION_VALUE_LENGTH = 300;

/** @param {any} value */
function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {any} value */
export function normalizeEngineRuntime(value) {
  return ENGINE_RUNTIMES.includes(value) ? value : 'local';
}

/**
 * Map the pre-unification sandbox booleans to the single runtime value. Kept
 * so configs written during the earlier sandbox/Docker iterations still load.
 * @param {any} input
 */
export function legacyEngineRuntime(input) {
  if (!input || typeof input !== 'object') return null;
  if (input.engineSandbox === true) {
    return input.engineSandboxBackend === 'docker' ? 'docker' : 'isolated';
  }
  if (input.engineSandbox === false) return 'local';
  if (input.engineSandbox === undefined && input.engineSandboxBackend !== undefined) return 'local';
  return null;
}

/**
 * Validate user-supplied `docker run` options with an allowlist. Options are
 * inserted before the adapter-owned flags; unknown, host-mount, network,
 * lifecycle or future Docker options are rejected instead of maintained via a
 * denylist.
 *
 * @param {any} runArgs
 * @returns {string} empty when valid
 */
export function dockerRunArgsProblem(runArgs) {
  if (runArgs === undefined) return '';
  if (!Array.isArray(runArgs)) return 'engineDockerRunArgs 必须是字符串数组';
  if (runArgs.length > DOCKER_MAX_RUN_ARGS) return `engineDockerRunArgs 最多 ${DOCKER_MAX_RUN_ARGS} 项`;
  for (const raw of runArgs) {
    const value = String(raw ?? '');
    if (typeof raw !== 'string' || value.trim() === '' || value.includes('\0')
      || value.includes('\n') || value.includes('\r')
      || value.length > DOCKER_MAX_ARG_LENGTH) {
      return `engineDockerRunArgs 含非法参数（每项 1~${DOCKER_MAX_ARG_LENGTH} 个字符，不能换行）`;
    }
  }
  for (let index = 0; index < runArgs.length; index += 1) {
    const token = String(runArgs[index]).trim();
    if (!token.startsWith('-')) {
      return `engineDockerRunArgs 只允许白名单中的 docker run 选项，不接受位置参数：${token}`;
    }
    if (token.startsWith('-') && /\s/.test(token)) {
      return 'engineDockerRunArgs 每一项是一个独立参数；值请用 --flag=value，或把 flag 和值分别放在两行';
    }
    let name = token;
    let inlineValue = null;
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        name = token.slice(0, eq);
        inlineValue = token.slice(eq + 1);
      }
    } else {
      if (token.length < 2) return `engineDockerRunArgs 参数名不完整：${token}`;
      name = token.slice(0, 2);
      if (token.length > 2) {
        if (token[2] !== '=') {
          return `engineDockerRunArgs 的短参数请写成 -e=值，或把 -e 和值分别放在两行：${token}`;
        }
        inlineValue = token.slice(3);
      }
    }
    if (!Object.hasOwn(DOCKER_ALLOWED_OPTIONS, name)) {
      return `engineDockerRunArgs 只允许白名单中的 docker run 参数，不支持：${name}`;
    }
    const takesValue = DOCKER_ALLOWED_OPTIONS[name];
    if (inlineValue !== null) {
      if (!takesValue) return `engineDockerRunArgs 的 ${name} 不接受值`;
      if (inlineValue.trim() === '' || inlineValue.length > DOCKER_MAX_OPTION_VALUE_LENGTH) {
        return `engineDockerRunArgs 的 ${name} 值不能为空，且不超过 ${DOCKER_MAX_OPTION_VALUE_LENGTH} 字符`;
      }
      continue;
    }
    if (!takesValue) continue;
    const nextRaw = runArgs[index + 1];
    const nextValue = typeof nextRaw === 'string' ? nextRaw.trim() : '';
    if (nextValue === '' || nextValue.startsWith('-') || nextValue.length > DOCKER_MAX_OPTION_VALUE_LENGTH) {
      return `engineDockerRunArgs 的 ${name} 缺少值，或值非法（不能以 - 开头，且不超过 ${DOCKER_MAX_OPTION_VALUE_LENGTH} 字符）`;
    }
    index += 1;
  }
  return '';
}

/**
 * @param {{image?: any, binary?: any, runArgs?: any}} options
 * @returns {string} empty when valid
 */
export function dockerSettingsProblem(options = {}) {
  const image = cleanString(options.image);
  if (image === '') return 'Docker 沙箱需要先配置 engineDockerImage（用户自行准备的镜像）';
  if (/\s|\0/.test(image) || image.length > 500) return 'engineDockerImage 不能含空白或 NUL，且不超过 500 字符';
  const binary = cleanString(options.binary) || DOCKER_DEFAULT_BINARY;
  if (/[\0\r\n]/.test(binary) || binary.length > 500) return 'engineDockerBinary 不能含换行或 NUL，且不超过 500 字符';
  return dockerRunArgsProblem(options.runArgs);
}

/**
 * Launch configuration is separate from the GGUF/model fingerprint: changing
 * the runtime, image or Docker flags must make an existing engine report a
 * restart requirement even when the weights did not change.
 *
 * @param {any} runtime
 * @param {any} input
 */
export function engineLaunchFingerprint(runtime, input = {}) {
  const mode = normalizeEngineRuntime(runtime);
  if (mode !== 'docker') return { runtime: mode, docker: null };
  return {
    runtime: mode,
    docker: {
      image: cleanString(input?.dockerImage ?? input?.engineDockerImage),
      binary: cleanString(input?.dockerBinary ?? input?.engineDockerBinary) || DOCKER_DEFAULT_BINARY,
      runArgs: Array.isArray(input?.dockerRunArgs ?? input?.engineDockerRunArgs)
        ? (input.dockerRunArgs ?? input.engineDockerRunArgs)
          .map((/** @type {any} */ value) => String(value).trim())
        : [],
    },
  };
}
