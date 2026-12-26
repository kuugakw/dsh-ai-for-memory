/**
 * Local engine runtime: startup, health, log capture and shutdown.
 *
 * Split out of local-engine.js; the public API stays re-exported there.
 */

import { spawn } from 'node:child_process';
import { errorMessage } from './errors.js';
import { clean, sanitizeLogText, pidAlive, freePort, engineStatus, engines, startLocks, startCancellations, engineState } from './local-engine-base.js';
import { STARTUP_LOG_LIMIT, resolveModel, modelFingerprint, sameFingerprint, sameModelFingerprint } from './local-engine-config.js';
import { staleEngineResult, lockRow, saveEngineLock, removeEngineLock, probeLockedEngine } from './local-engine-lock.js';
import { verifyGgufFile } from './gguf-guard.js';
import { verifyGgufTrust } from './gguf-trust.js';
import { sanitizedEngineEnv, createEngineRunDir, removeEngineRunDir } from './local-engine-safety.js';
import { engineBackend, engineBackendFor, stopEngineWorkload, emergencyCleanupEngine } from './local-engine-backend.js';
import { probeWorkloadIdentity } from './local-engine-identity.js';

/** Keep only the tail; llama-server startup logs are the useful part. @param {any} state @param {any} channel @param {any} chunk */
function appendLog(state, channel, chunk) {
  const previous = state[channel] ?? '';
  const next = previous + sanitizeLogText(chunk).replace(/\r\n/g, '\n');
  state[channel] = next.length > STARTUP_LOG_LIMIT ? next.slice(-STARTUP_LOG_LIMIT) : next;
}

/** The most useful tail: stderr when present, otherwise stdout. @param {any} state @param {number} [limit] */
function startupLog(state, limit = 6000) {
  const text = sanitizeLogText((state.stderr || '').trim() || (state.stdout || '').trim());
  return text.length > limit ? text.slice(-limit) : text;
}

/** Turn the common llama-server stderr failures into actionable hints. @param {any} log */
function startupHints(log) {
  const text = String(log ?? '');
  const hints = [];
  if (/unknown argument[^\n]*--reranking|unrecognized[^\n]*--reranking|--reranking[^\n]*(not found|unknown)/i.test(text)) {
    hints.push('当前 llama-server 不认识 --reranking：换用支持 rerank 的新版 build，或给 Rerank 配一个已经支持 /v1/rerank 的服务。');
  }
  if (/--pooling|pooling[^\n]*(unknown|invalid|not supported)/i.test(text)) {
    hints.push('--pooling 参数与当前 llama-server 不匹配：升级/更换 build，或在 model.json 里改 pooling，或把该项放进 extraArgs 手动覆盖。');
  }
  if (/--load-mode[^\n]*(unknown|unrecognized)|unknown argument[^\n]*--load-mode|unrecognized argument[^\n]*--load-mode/i.test(text)) {
    hints.push('当前 llama-server 早于 v1.0，不认识 --load-mode（新版用它替代 --mlock/--no-mmap）：升级到 v1.1.0，或改用能接受旧参数名的 build。');
  }
  if (/GGUF[^\n]*(version|metadata)|unsupported[^\n]*GGUF|unknown model architecture|failed to load model|invalid model/i.test(text)) {
    hints.push('GGUF 元数据/架构与当前 llama-server 不匹配：换用能读该 GGUF 的 build，或改用与该 build 匹配的量化文件。');
  }
  if (/out of memory|OOM|failed to allocate|CUDA error|ggml_backend[^\n]*(alloc|buffer)/i.test(text)) {
    hints.push('显存/内存不足：降低 ctx-size、换更小的量化，或关闭其他占用显存的进程。');
  }
  if (/(No such file or directory|cannot open|failed to open|not found)/i.test(text)) {
    hints.push('路径或可执行文件找不到：检查 model.json 的 modelPath/binary，以及含中文或空格的路径是否能被当前 build 正常读取。');
  }
  if (/invalid argument|unrecognized argument|unknown argument/i.test(text) && hints.length === 0) {
    hints.push('llama-server 拒绝了启动参数：对照上面的 stderr 和下方命令，删除/改写不兼容的参数。');
  }
  if (text.trim() === '') {
    hints.push('子进程没有输出：确认 binary 可执行、架构匹配，并尝试在终端直接运行下方命令。');
  }
  return hints;
}

/** Build the error text shown in the panel, including the child's own stderr. @param {any} state @param {any} headline */
function startFailure(state, headline) {
  const log = startupLog(state);
  const parts = [headline];
  if (state.stderr?.trim()) parts.push(`stderr:\n${log}`);
  else if (state.stdout?.trim()) parts.push(`stdout:\n${log}`);
  else parts.push('llama-server 没有输出任何 stdout/stderr。');
  const hints = startupHints(log);
  if (hints.length > 0) parts.push(`可能原因：\n- ${hints.join('\n- ')}`);
  parts.push(`命令：${state.command}`);
  return parts.join('\n\n');
}

/** @param {any} port @param {any} timeoutMs @param {any} state */
async function waitForHealth(port, timeoutMs, state) {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  while (Date.now() < deadline) {
    if (state.exited === true) {
      throw new Error(state.error || startFailure(
        state,
        `llama-server 启动后退出（code=${state.exitCode ?? '-'}, signal=${state.exitSignal ?? '-'}）`,
      ));
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
      if (response.ok) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = String(errorMessage(error));
    }
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  throw new Error(startFailure(
    state,
    `llama-server 启动超时（${Math.round(timeoutMs / 1000)}s）：${lastError || '没有响应'}`,
  ));
}

/** @param {any} input */
function engineRuntimeMode(input) {
  const explicit = input?.engineRuntime;
  if (explicit === 'local' || explicit === 'isolated' || explicit === 'docker') return explicit;
  // Compatibility for internal callers written before the single runtime mode.
  if (input?.sandbox === true) return input?.sandboxBackend === 'docker' ? 'docker' : 'isolated';
  return 'local';
}

/** @param {any} state */
function restartRequiredResult(state) {
  return {
    ok: false,
    restartRequired: true,
    error: '运行方式或 Docker 配置已变更；请先停止当前引擎，再重新启动以应用新配置',
    engine: { ...engineStatus(state), restartRequired: true },
  };
}

/**
 * A Docker CLI handle is not the engine. If `docker run` exits while its
 * container is still alive (for example the CLI was killed or detached during
 * a slow model load), keep the engine usable and leave the container identity
 * in place. Only an authoritative inspect result may mark the engine dead.
 *
 * @param {any} state
 * @param {boolean} [wasReady]
 */
async function handleDockerCliExit(state, wasReady = false) {
  state.cliExited = true;
  try {
    const identity = await probeWorkloadIdentity(lockRow(state));
    if (identity.ok) {
      if (wasReady) state.ready = true;
      return;
    }
    if (identity.reason !== 'container-absent' && identity.reason !== 'container-stopped'
      && identity.reason !== 'container-not-ours') {
      // Inspect failed (daemon unreachable, timeout, ...): the container may
      // still be alive. Keep the lock and let health checks decide; do not turn
      // an unanswerable probe into a false "gone" result.
      return;
    }
    state.exited = true;
    if (state.ready !== true && state.cancelled !== true) {
      state.error = state.error || startFailure(
        state,
        'Docker CLI 已退出，容器不再运行',
      );
    }
    state.ready = false;
    removeEngineLock(state);
    removeEngineRunDir(state.runDir);
    state.runDir = '';
  } catch {
    // The probe itself failed; leave the lock and container identity intact.
  }
}

/** Stop, then update the journal according to whether the target is gone. @param {any} state */
async function stopAndUpdateLock(state) {
  const result = await stopEngineWorkload(state);
  if (result.gone) removeEngineLock(state);
  else saveEngineLock(state);
  return result;
}

/**
 * Start (or reuse) the llama.cpp server for one model.
 *
 * @param {{modelsRoot?: string, modelId: string, [key: string]: any}} input
 * @returns {Promise<any>}
 */
export async function startLocalEngine(input = /** @type {any} */ ({})) {
  const runtime = engineRuntimeMode(input);
  const resolved = resolveModel({
    ...input,
    container: runtime === 'docker',
  });
  if (!resolved.ok) {
    const known = engines.get(clean(input.modelId));
    if (known?.ready === true) return staleEngineResult(known);
    return resolved;
  }
  const model = resolved.model;
  // Reserve the per-model slot before the adoption await. Previously a stop
  // during adoption found neither an engine entry nor a start lock, returned
  // success, and the start then spawned a process after that stop had returned.
  const inflight = startLocks.get(model.id);
  if (inflight) return inflight;
  const launch = (async () => {
    if (startCancellations.delete(model.id)) {
      return { ok: false, cancelled: true, error: '启动已取消' };
    }
    // Adoption must finish before the existing-engine check; otherwise a quick
    // click after plugin reload can spawn a second server beside the survivor.
    if (engineState.adoptionPromise) await engineState.adoptionPromise;
    if (startCancellations.delete(model.id)) {
      return { ok: false, cancelled: true, error: '启动已取消' };
    }
  const existing = engines.get(model.id);
  const currentLaunch = engineBackend(runtime).fingerprint(input);
  if (existing?.ready === true) {
    const current = modelFingerprint(model);
    if (existing.fingerprint && !sameModelFingerprint(existing.fingerprint, current, runtime)) {
      return staleEngineResult(existing);
    }
    if (existing.launchFingerprint && !sameFingerprint(existing.launchFingerprint, currentLaunch)) {
      return restartRequiredResult(existing);
    }
    if (!existing.fingerprint) existing.fingerprint = current;
    if (!existing.launchFingerprint) existing.launchFingerprint = currentLaunch;
    existing.stale = false;
    return {
      ok: true,
      engine: engineStatus(existing),
      // Use the model that the running process was started with. On a clean
      // match this equals `model.model`; on stale config we never get here.
      endpoint: { baseUrl: existing.baseUrl, model: existing.model.model },
    };
  }
  if (existing?.starting === true) {
    await existing.started;
    if (existing.cancelled === true) {
      return { ok: false, cancelled: true, error: '启动已取消', engine: engineStatus(existing) };
    }
    if (existing.ready === true) {
      const current = modelFingerprint(model);
      if (existing.fingerprint && !sameModelFingerprint(existing.fingerprint, current, runtime)) {
        return staleEngineResult(existing);
      }
      if (existing.launchFingerprint && !sameFingerprint(existing.launchFingerprint, currentLaunch)) {
        return restartRequiredResult(existing);
      }
      if (!existing.fingerprint) existing.fingerprint = current;
      if (!existing.launchFingerprint) existing.launchFingerprint = currentLaunch;
      existing.stale = false;
      return {
        ok: true,
        engine: engineStatus(existing),
        endpoint: { baseUrl: existing.baseUrl, model: existing.model.model },
      };
    }
    return { ok: false, error: existing.error || 'llama-server 未就绪', engine: engineStatus(existing) };
  }
  // An adopted process that is alive but failed its probe must be stopped
  // explicitly. Before refusing, probe once more: the port may have become
  // healthy since the panel loaded (a slow model load is the common case).
  const existingBackend = existing ? engineBackendFor(existing) : null;
  const existingAlive = Boolean(existingBackend?.isAlive(existing));
  if (existingAlive) {
    const probe = await probeLockedEngine(lockRow(existing));
    if (startCancellations.delete(model.id) || !engines.has(model.id)) {
      return { ok: false, cancelled: true, error: '启动已取消', engine: engineStatus(existing) };
    }
    if (probe.ok) {
      const current = modelFingerprint(model);
      if (existing.fingerprint && !sameModelFingerprint(existing.fingerprint, current, runtime)) {
        return staleEngineResult(existing);
      }
      if (existing.launchFingerprint && !sameFingerprint(existing.launchFingerprint, currentLaunch)) {
        return restartRequiredResult(existing);
      }
      if (!existing.launchFingerprint) existing.launchFingerprint = currentLaunch;
      existing.ready = true;
      existing.error = '';
      existing.stale = false;
      saveEngineLock(existing);
      return {
        ok: true,
        engine: engineStatus(existing),
        endpoint: { baseUrl: existing.baseUrl, model: existing.model.model },
      };
    }
    if (existingBackend?.container
      && (probe.reason === 'container-absent' || probe.reason === 'container-stopped'
        || probe.reason === 'container-not-ours')) {
      // The container identity in this in-memory entry is gone. Release its
      // stale lock and let the normal launch path create a fresh container;
      // otherwise a stopped/removed container would block restarts forever.
      removeEngineLock(existing);
      removeEngineRunDir(existing.runDir);
      existing.runDir = '';
      existing.exited = true;
      existing.ready = false;
      engines.delete(model.id);
    } else {
      return {
        ok: false,
        error: existing.error || (existingBackend?.container
          ? `Docker 容器 ${existing.containerName || '-'} 仍在运行，但健康检查未通过（${probe.reason}）；请稍后重试或停止容器。`
          : `llama-server 进程仍在运行（pid=${existing.pid}），但健康检查未通过；请先停止。`),
        engine: engineStatus(existing),
      };
    }
  }
    return launchLocalEngine(model, input);
  })();
  startLocks.set(model.id, launch);
  try {
    return await launch;
  } finally {
    if (startLocks.get(model.id) === launch) startLocks.delete(model.id);
    // A stop that arrived after this launch had already decided its result is
    // too late to cancel anything; do not poison the next start.
    startCancellations.delete(model.id);
  }
}

/** Spawn one model. The caller already holds the per-model start lock. @param {any} model @param {any} input */
async function launchLocalEngine(model, input = {}) {
  const runtime = engineRuntimeMode(input);
  const backend = engineBackend(runtime);
  const validation = backend.validate(input);
  if (validation !== '') return { ok: false, error: validation };
  // Untrusted model file: refuse malformed / resource-hostile GGUF structures
  // before native llama.cpp code ever opens them. This is structural preflight,
  // not a proof that the model weights are benign or an OS sandbox.
  const preflight = verifyGgufFile(model.modelPath);
  if (!preflight.ok) {
    return {
      ok: false,
      error: `GGUF 安全预检失败（${model.id}，${model.modelPath}）：${preflight.error}`,
    };
  }
  const trust = await verifyGgufTrust(model.modelPath, {
    trustDir: input.trustDir,
    trustFile: input.trustFile,
  });
  if (!trust.ok) {
    return {
      ok: false,
      error: `GGUF 信任校验失败（${model.id}，${model.modelPath}）：${trust.error}`,
    };
  }
  const configuredPort = model.port;
  let lastEngine = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let port = configuredPort;
    if (!port) {
      try {
        port = await freePort();
      } catch {
        port = 0;
      }
    }
    if (!port) return { ok: false, error: '无法分配本地端口' };
    if (startCancellations.delete(model.id)) {
      return { ok: false, cancelled: true, error: '启动已取消' };
    }
    let plan;
    try {
      plan = backend.launchPlan(model, port, input);
    } catch (error) {
      return {
        ok: false,
        error: backend.container
          ? `Docker 沙箱配置错误：${String(errorMessage(error))}`
          : String(errorMessage(error)),
      };
    }
    /** @type {any} */
    const state = {
      id: model.id,
      kind: model.kind,
      model,
      runtime,
      containerName: plan.containerName ?? '',
      dockerCommand: plan.dockerCommand,
      launchFingerprint: plan.launchFingerprint,
      port,
      baseUrl: `http://127.0.0.1:${port}`,
      command: plan.command,
      child: null,
      pid: null,
      adopted: false,
      stale: false,
      fingerprint: modelFingerprint(model),
      ready: false,
      starting: true,
      cancelled: false,
      exited: false,
      error: '',
      stdout: '',
      stderr: '',
      exitCode: null,
      exitSignal: null,
      runDir: '',
      startedAt: new Date().toISOString(),
      started: null,
    };
    state.started = (async () => {
      try {
        const runDir = plan.sandbox ? createEngineRunDir() : '';
        state.runDir = runDir;
        const spawnArgv = plan.spawnArgv;
        state.child = spawn(spawnArgv[0], spawnArgv.slice(1), {
          // The sandbox starts native code in an empty private directory and
          // strips unrelated variables. Turning the switch off restores the
          // legacy direct launch (model folder CWD + inherited environment).
          cwd: plan.sandbox ? runDir : model.modelDir,
          env: plan.sandbox ? sanitizedEngineEnv(process.env) : process.env,
          // Both pipes are consumed below so neither can fill up and deadlock
          // the child. llama-server normally puts startup diagnostics on stderr;
          // stdout is kept as a fallback for builds that log there instead.
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        // For Docker this is a CLI handle, not the engine identity; locks use
        // the container name/label and leave the host PID empty.
        state.pid = plan.container ? null : (state.child.pid ?? null);
        // Write before waiting for /health: if this process dies during a slow
        // model load, the next plugin load still knows the port and PID.
        saveEngineLock(state);
        state.child.stdout?.setEncoding('utf8');
        state.child.stderr?.setEncoding('utf8');
        state.child.stdout?.on('data', (/** @type {any} */ chunk) => appendLog(state, 'stdout', chunk));
        state.child.stderr?.on('data', (/** @type {any} */ chunk) => appendLog(state, 'stderr', chunk));
        state.child.on('error', (/** @type {any} */ error) => {
          const launcher = plan.container ? 'Docker' : 'llama-server';
          state.error = startFailure(state, `无法启动 ${launcher}（${spawnArgv[0]}）：${String(errorMessage(error))}`);
          state.exited = true;
          if (!Number.isInteger(state.pid) || !pidAlive(state.pid)) {
            removeEngineLock(state);
            removeEngineRunDir(state.runDir);
            state.runDir = '';
          } else {
            saveEngineLock(state);
          }
        });
        state.child.on('exit', (/** @type {any} */ code, /** @type {any} */ signal) => {
          state.exitCode = code;
          state.exitSignal = signal;
          if (plan.container) {
            // The container, not this CLI handle, owns the engine lifetime.
            // Probe it asynchronously so a killed CLI cannot stop a healthy
            // container or clear its lock during startup. Marking readiness
            // unproved in the meantime makes a concurrent start re-check the
            // container instead of trusting a dead CLI's old ready flag.
            const wasReady = state.ready === true;
            if (wasReady) state.ready = false;
            void handleDockerCliExit(state, wasReady);
            return;
          }
          state.exited = true;
          if (state.ready !== true) {
            // An explicit stop/cancel we requested is not a startup failure:
            // turning that SIGTERM into "llama-server 退出" sends the user
            // hunting for a broken GGUF that never was broken.
            if (state.cancelled !== true) {
              state.error = state.error || startFailure(
                state,
                `llama-server 退出（code=${code ?? '-'}, signal=${signal ?? '-'}）`,
              );
            }
            removeEngineLock(state);
          }
          state.ready = false;
          removeEngineRunDir(state.runDir);
          state.runDir = '';
        });
        await waitForHealth(port, model.startupTimeoutMs, state);
        // A healthy endpoint on the configured port is not enough: another
        // local service can answer /health. Confirm the pid and model identity
        // before routing memory text to it.
        const identity = await probeLockedEngine(lockRow(state));
        if (!identity.ok) {
          throw new Error(`端口 ${port} 上的服务不是本次启动的 llama-server（${identity.reason}）`);
        }
        state.ready = true;
        state.error = '';
        state.buildInfo = identity.buildInfo ?? state.buildInfo ?? '';
        saveEngineLock(state);
      } catch (error) {
        state.error = state.cancelled === true ? '启动已取消' : String(errorMessage(error));
        state.exited = true;
        const stopResult = await stopAndUpdateLock(state);
        if (stopResult.gone) {
          removeEngineRunDir(state.runDir);
          state.runDir = '';
        }
        if (!stopResult.gone) {
          // Keep the failed/unready process visible so the user can stop it;
          // deleting the lock here was how live servers became invisible.
          state.error = `${state.error}；${backend.container
            ? `Docker 容器仍在运行或无法确认（${stopResult.reason}）`
            : `进程仍在运行（pid=${state.pid ?? '-'}）`}`;
        }
      } finally {
        state.starting = false;
      }
    })();
    engines.set(model.id, state);
    await state.started;
    if (state.cancelled === true) {
      await stopAndUpdateLock(state);
      return { ok: false, cancelled: true, error: '启动已取消', engine: engineStatus(state) };
    }
    if (state.ready) {
      return {
        ok: true,
        engine: engineStatus(state),
        endpoint: { baseUrl: state.baseUrl, model: model.model },
      };
    }
    lastEngine = state;
    const addressBusy = /EADDRINUSE|address already in use/i.test(String(state.error ?? ''));
    if (configuredPort || addressBusy !== true || attempt >= 2) break;
    // freePort() releases the probe socket before the child binds. Another
    // process can steal that port in between; retry with a new ephemeral port
    // instead of surfacing a permanent startup failure.
    engines.delete(model.id);
    const stopResult = await stopAndUpdateLock(state);
    if (!stopResult.gone) break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  // Keep the failed state in the map: the panel needs its stderr tail after
  // the start request has returned, and a retry replaces this entry.
  return { ok: false, error: lastEngine?.error || 'llama-server 启动失败', engine: lastEngine ? engineStatus(lastEngine) : null };
}

/**
 * Stop one engine by model id; safe when it was never started.
 *
 * `cancelStart` is for stops that must not wait: the turn-level idle stop
 * releases the GPU as soon as the turn is idle, and the panel's explicit stop
 * does the same. Without it the call waits for a starting model to finish
 * loading (up to `model.startupTimeoutMs`) and only then SIGTERMs it — the
 * opposite of releasing memory. Callers that genuinely want the model to
 * finish loading before stopping should not use the idle path.
 *
 * @param {string} modelId
 * @param {{cancelStart?: boolean, [key: string]: any}} [options]
 */
export async function stopLocalEngine(modelId, options = /** @type {any} */ ({})) {
  const id = clean(modelId);
  const state = engines.get(id);
  if (!state) {
    // The start has reserved its slot but has not created the engine entry
    // yet (usually waiting in freePort()). Remember the cancellation so
    // launchLocalEngine does not spawn after this stop returns.
    if (startLocks.has(id)) {
      startCancellations.add(id);
      return { ok: true, stopped: false, cancelled: true };
    }
    return { ok: true, stopped: false };
  }
  if (state.starting === true && state.started) {
    if (options.cancelStart === true) {
      state.cancelled = true;
    } else {
      try {
        await state.started;
      } catch {
        // The start path reports its own failure; stopping remains best effort.
      }
    }
  }
  const result = await stopAndUpdateLock(state);
  if (!result.gone) {
    const error = engineBackendFor(state).container
      ? `Docker 容器仍在运行或无法确认（${result.reason}）；请检查 Docker 后重试`
      : `llama-server 仍在运行（pid=${state.pid ?? '-'}）`;
    return { ok: false, error, engine: engineStatus(state) };
  }
  engines.delete(id);
  return {
    ok: true,
    stopped: result.killed,
    stale: result.reason === 'not-our-process',
  };
}

/** Stop every server this process instance spawned (plugin disposal / shutdown). */
export async function stopAllLocalEngines() {
  let stopped = 0;
  for (const [id, state] of [...engines]) {
    // Adopted processes were not spawned by this instance. A plugin reload or
    // dispose must not SIGKILL a survivor just because its lock says the same
    // profile; only its own child handle is safe to signal here.
    if (!state.child) continue;
    const result = await stopAndUpdateLock(state);
    if (result.gone) {
      engines.delete(id);
      if (result.killed) stopped += 1;
    }
    // A survivor stays in the map and keeps its lock, so a later stop (or the
    // process-exit handler) can still find it instead of leaking it.
  }
  return stopped;
}

process.once('exit', () => {
  for (const state of engines.values()) {
    emergencyCleanupEngine(state);
  }
});
