/**
 * Local engine runtime: startup, health, log capture and shutdown.
 *
 * Split out of local-engine.js; the public API stays re-exported there.
 */

import { spawn } from 'node:child_process';
import { errorMessage, sleep } from './util.js';
import { clean, sanitizeLogText, pidAlive, freePort, engineStatus, engines, startLocks, startCancellations, engineState } from './local-engine-base.js';
import { STARTUP_LOG_LIMIT, resolveModel, buildServerArgs, commandLine, modelFingerprint, sameFingerprint } from './local-engine-config.js';
import { staleEngineResult, lockRow, saveEngineLock, removeEngineLock, probeLockedEngine, isVerifiedEngineProcess } from './local-engine-lock.js';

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

/** @param {any} pid @param {any} timeoutMs */
async function waitForPidExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await sleep(100);
  }
  return !pidAlive(pid);
}

/**
 * Stop one process and report whether the PID is no longer our engine.
 *
 * A PID can be recycled between DSH runs. For adopted processes, verify the
 * command line (or the live health + model match) before sending a signal; an
 * unverified PID is treated as a stale lock, never as a kill target.
 *
 * @returns {Promise<{gone: boolean, killed: boolean, reason: string}>}
 * @param {any} state
 */
async function stopProcess(state) {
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
  // SIGKILL is only sent after the identity check above. The PID could be
  // recycled in this tiny window; waiting on the same PID is unavoidable here.
  await signal('SIGKILL');
  return (await waitForPidExit(pid, 3000))
    ? { gone: true, killed: true, reason: 'stopped' }
    : { gone: false, killed: true, reason: 'still-running' };
}

/** Stop, then update the journal according to whether the target is gone. @param {any} state */
async function stopAndUpdateLock(state) {
  const result = await stopProcess(state);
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
  const resolved = resolveModel(input);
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
  if (existing?.ready === true) {
    const current = modelFingerprint(model);
    if (existing.fingerprint && !sameFingerprint(existing.fingerprint, current)) {
      return staleEngineResult(existing);
    }
    if (!existing.fingerprint) existing.fingerprint = current;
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
      if (existing.fingerprint && !sameFingerprint(existing.fingerprint, current)) {
        return staleEngineResult(existing);
      }
      if (!existing.fingerprint) existing.fingerprint = current;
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
  if (existing && Number.isInteger(existing.pid) && pidAlive(existing.pid)) {
    const probe = await probeLockedEngine(lockRow(existing));
    if (startCancellations.delete(model.id) || !engines.has(model.id)) {
      return { ok: false, cancelled: true, error: '启动已取消', engine: engineStatus(existing) };
    }
    if (probe.ok) {
      const current = modelFingerprint(model);
      if (existing.fingerprint && !sameFingerprint(existing.fingerprint, current)) {
        return staleEngineResult(existing);
      }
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
    return {
      ok: false,
      error: existing.error || `llama-server 进程仍在运行（pid=${existing.pid}），但健康检查未通过；请先停止。`,
      engine: engineStatus(existing),
    };
  }
    return launchLocalEngine(model);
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

/** Spawn one model. The caller already holds the per-model start lock. @param {any} model */
async function launchLocalEngine(model) {
  const configuredPort = model.port;
  let lastEngine = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const port = configuredPort || await freePort().catch(() => 0);
    if (!port) return { ok: false, error: '无法分配本地端口' };
    if (startCancellations.delete(model.id)) {
      return { ok: false, cancelled: true, error: '启动已取消' };
    }
    /** @type {any} */
    const state = {
      id: model.id,
      kind: model.kind,
      model,
      port,
      baseUrl: `http://127.0.0.1:${port}`,
      command: commandLine(model, port),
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
      startedAt: new Date().toISOString(),
      started: null,
    };
    state.started = (async () => {
      try {
        state.child = spawn(model.binary, buildServerArgs(model, port), {
          cwd: model.modelDir,
          // Both pipes are consumed below so neither can fill up and deadlock
          // the child. llama-server normally puts startup diagnostics on stderr;
          // stdout is kept as a fallback for builds that log there instead.
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        state.pid = state.child.pid ?? null;
        // Write before waiting for /health: if this process dies during a slow
        // model load, the next plugin load still knows the port and PID.
        saveEngineLock(state);
        state.child.stdout?.setEncoding('utf8');
        state.child.stderr?.setEncoding('utf8');
        state.child.stdout?.on('data', (/** @type {any} */ chunk) => appendLog(state, 'stdout', chunk));
        state.child.stderr?.on('data', (/** @type {any} */ chunk) => appendLog(state, 'stderr', chunk));
        state.child.on('error', (/** @type {any} */ error) => {
          state.error = startFailure(state, `无法启动 llama-server（${model.binary}）：${String(errorMessage(error))}`);
          state.exited = true;
          if (!Number.isInteger(state.pid) || !pidAlive(state.pid)) removeEngineLock(state);
          else saveEngineLock(state);
        });
        state.child.on('exit', (/** @type {any} */ code, /** @type {any} */ signal) => {
          state.exitCode = code;
          state.exitSignal = signal;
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
        if (!stopResult.gone) {
          // Keep the failed/unready process visible so the user can stop it;
          // deleting the lock here was how live servers became invisible.
          state.error = `${state.error}；进程仍在运行（pid=${state.pid ?? '-'}）`;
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
      await state.started.catch(() => {});
    }
  }
  const result = await stopAndUpdateLock(state);
  if (!result.gone) {
    return { ok: false, error: `llama-server 仍在运行（pid=${state.pid ?? '-'}）`, engine: engineStatus(state) };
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
    try {
      // Only kill a child we spawned and still hold a handle for. An adopted
      // PID may have been recycled by the OS; a synchronous exit handler cannot
      // verify its command line, so it must not signal a bare PID.
      if (state.child) state.child.kill('SIGKILL');
    } catch {
      // Best effort on process shutdown.
    }
  }
});
