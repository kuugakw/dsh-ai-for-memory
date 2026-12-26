// @ts-check
/**
 * Shared rate/quota windows for one exact cloud model.
 *
 * A row is off unless `enabled === true`; every other model is untouched.
 * DSH's llm-pi-ai adapter sends the actual requests, so a plugin-owned
 * `llm/stream` listener waits before calling `next()`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { fileWriteGeneration, writeJson } from './file-io.js';
import { processCache } from './process-cache.js';

const LIMIT_FILE = 'cloud-rate-limits.json';
const SECOND_MS = 1000;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** Content digest used only when the metadata is ambiguous (whole-second mtime). @param {string} file */
function cloudFileDigest(file) {
  try {
    return createHash('sha1').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return '';
  }
}

/** @param {string} registryDir */
function limitFile(registryDir) {
  return path.join(registryDir, LIMIT_FILE);
}

/**
 * Parse a count that may carry a `k`/`m` suffix (`128k`, `2M`). Anything that is
 * not a positive number means "off", which is what every limit field uses 0 for.
 * @param {any} value
 * @returns {number}
 */
export function parsePositiveCount(value) {
  const text = String(value ?? '').trim().toLowerCase();
  const match = /^(\d+(?:\.\d+)?)\s*([km])?$/.exec(text);
  if (!match) return 0;
  const unit = match[2] === 'm' ? 1_000_000 : (match[2] === 'k' ? 1_000 : 1);
  const number = Number(match[1]) * unit;
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

/** @typedef {{provider: string, model: string, enabled: boolean, rpm: number, rpd: number, tpm: number, tpd: number, itpm: number, otpm: number, concurrency: number, qps: number, contextWindow: number}} LimitRow */

/**
 * Parsed limit files, keyed by path and validated by mtime/size.
 *
 * The `llm/stream` listener runs for every model request, so re-reading and
 * re-parsing the JSON there is pure per-request I/O on the host's hot path.
 * A stat is enough to notice a panel save (same process) or an external edit.
 */
const LIMIT_CACHE = processCache('cloud-rate-limit.limits');

/** Drop the parsed snapshot after a write in this process. @param {string} registryDir */
function forgetLimits(registryDir) {
  LIMIT_CACHE.delete(limitFile(registryDir));
}

/**
 * The v2 store is a list of exact model rows. Missing fields mean "off", and
 * a missing/old file means every model is untouched.
 * @param {string} registryDir
 * @returns {{version: 3, models: LimitRow[]}}
 */
export function readCloudLimits(registryDir) {
  /** @type {{version: 3, models: LimitRow[]}} */
  const empty = { version: 3, models: [] };
  if (typeof registryDir !== 'string' || registryDir === '') return empty;
  const file = limitFile(registryDir);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return empty;
  }
  const cached = LIMIT_CACHE.get(file);
  // mtime + size can be identical after an equal-length rewrite on a
  // whole-second filesystem; the write generation covers writes this process
  // made, and a small file's digest covers edits from another process.
  const fresh = cached !== undefined
    && cached.mtimeMs === stat.mtimeMs
    && cached.size === stat.size
    && cached.ctimeMs === stat.ctimeMs
    && cached.gen === fileWriteGeneration(file)
    && (stat.size > 64 * 1024 || cached.digest === cloudFileDigest(file));
  if (fresh) return cached.value;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object' || !Array.isArray(data.models)) return empty;
    // v2 kept a provider-wide enabled flag. Treat it as disabled so an upgrade
    // can never start throttling a model the user did not enable here.
    const legacy = data.version !== 3;
    const models = data.models
      .filter((/** @type {any} */ row) => row && typeof row === 'object'
        && typeof row.provider === 'string' && typeof row.model === 'string')
      .map((/** @type {any} */ row) => ({
        provider: row.provider,
        model: row.model,
        enabled: legacy ? false : row.enabled === true,
        rpm: parsePositiveCount(row.rpm),
        rpd: parsePositiveCount(row.rpd),
        tpm: parsePositiveCount(row.tpm),
        tpd: parsePositiveCount(row.tpd),
        itpm: parsePositiveCount(row.itpm),
        otpm: parsePositiveCount(row.otpm),
        concurrency: parsePositiveCount(row.concurrency),
        qps: parsePositiveCount(row.qps),
        // 0 means "no override": the plugin keeps using the capacity DSH reports
        // for the routed model. It is deliberately independent of `enabled`:
        // capping the window is a context-management setting, not throttling.
        contextWindow: parsePositiveCount(row.contextWindow),
      }));
    /** @type {{version: 3, models: LimitRow[]}} */
    const value = { version: 3, models };
    LIMIT_CACHE.set(file, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ctimeMs: stat.ctimeMs,
      gen: fileWriteGeneration(file),
      digest: stat.size <= 64 * 1024 ? cloudFileDigest(file) : '',
      value,
    });
    return value;
  } catch {
    return empty;
  }
}

/**
 * One exact model's limit, only when the user enabled it.
 * @param {string} registryDir
 * @param {string} provider
 * @param {string} model
 */
export function readModelLimit(registryDir, provider, model) {
  const row = readCloudLimits(registryDir).models
    .find((item) => item.provider === provider && item.model === model);
  return row?.enabled === true ? row : null;
}

/**
 * The configured context window for one exact model, or 0 when unset.
 *
 * Unlike {@link readModelLimit} this ignores `enabled`: capping the window is a
 * context-management setting, so turning throttling off must not silently drop
 * it, and turning it on must not start throttling requests.
 *
 * @param {string} registryDir
 * @param {string} provider
 * @param {string} model
 * @returns {number}
 */
export function readModelContextWindow(registryDir, provider, model) {
  const row = readCloudLimits(registryDir).models
    .find((item) => item.provider === provider && item.model === model);
  return row?.contextWindow ?? 0;
}

/**
 * Persist one model's limits. Disabled rows keep their numbers for later.
 * @param {string} registryDir
 * @param {string} provider
 * @param {string} model
 * @param {any} limits
 * @returns {LimitRow|null}
 */
export function saveModelLimit(registryDir, provider, model, limits) {
  if (typeof registryDir !== 'string' || registryDir === '') return null;
  const data = readCloudLimits(registryDir);
  const index = data.models.findIndex((row) => row.provider === provider && row.model === model);
  const previous = index >= 0 ? data.models[index] : null;
  /** @param {string} key */
  const has = (key) => Boolean(limits) && Object.hasOwn(limits, key) && limits[key] !== undefined;
  /** @param {string} key @returns {number} */
  const numberField = (key) => {
    if (has(key)) return parsePositiveCount(limits[key]);
    const prior = previous ? /** @type {any} */ (previous)[key] : 0;
    return Number.isFinite(prior) ? prior : 0;
  };
  /** @type {LimitRow} */
  const next = {
    provider,
    model,
    // A partial update (e.g. only context_window) must not silently flip the
    // throttling switch off or wipe the other limits.
    enabled: has('enabled') && typeof limits.enabled === 'boolean'
      ? limits.enabled
      : previous?.enabled === true,
    rpm: numberField('rpm'),
    rpd: numberField('rpd'),
    tpm: numberField('tpm'),
    tpd: numberField('tpd'),
    itpm: numberField('itpm'),
    otpm: numberField('otpm'),
    concurrency: numberField('concurrency'),
    qps: numberField('qps'),
    contextWindow: has('contextWindow')
      ? parsePositiveCount(limits.contextWindow)
      : has('context_window')
        ? parsePositiveCount(limits.context_window)
        : (previous?.contextWindow ?? 0),
  };
  if (index >= 0) data.models[index] = next;
  else data.models.push(next);
  fs.mkdirSync(registryDir, { recursive: true });
  writeJson(limitFile(registryDir), { version: 3, models: data.models });
  forgetLimits(registryDir);
  return next;
}

/** @param {string} registryDir @param {string} provider */
export function removeProviderLimits(registryDir, provider) {
  if (typeof registryDir !== 'string' || registryDir === '') return;
  const data = readCloudLimits(registryDir);
  const kept = data.models.filter((row) => row.provider !== provider);
  if (kept.length === data.models.length) return;
  fs.mkdirSync(registryDir, { recursive: true });
  writeJson(limitFile(registryDir), { version: 3, models: kept });
  forgetLimits(registryDir);
}

/**
 * Whether any model currently has throttling switched on.
 *
 * Used to decide whether the host's `llm/stream` waterfall needs a listener at
 * all: a plugin that never throttles should not sit on every model request.
 * @param {string} registryDir
 */
export function hasConfiguredLimits(registryDir) {
  return readCloudLimits(registryDir).models.some((row) => row.enabled === true);
}

/** @param {any} options */
export function estimateTokens(options) {
  /** @param {string} text @param {{chars: number, cjk: number}} counts */
  const count = (text, counts) => {
    for (const ch of text) {
      const code = ch.codePointAt(0) ?? 0;
      // CJK ideographs, kana and Hangul are usually one token per character;
      // Latin/code/JSON is closer to four characters per token. A flat
      // characters/2 estimate undercounts Chinese context by roughly half and
      // can let a shared TPM quota be exceeded without the limiter noticing.
      if ((code >= 0x3400 && code <= 0x9fff)
        || (code >= 0xf900 && code <= 0xfaff)
        || (code >= 0x3040 && code <= 0x30ff)
        || (code >= 0xac00 && code <= 0xd7af)) {
        counts.cjk += 1;
      } else {
        counts.chars += 1;
      }
    }
  };
  const counts = { chars: 0, cjk: 0 };
  count(String(options?.system ?? ''), counts);
  const messages = Array.isArray(options?.messages) ? options.messages : [];
  for (const message of messages) {
    const content = message?.content;
    if (typeof content === 'string') {
      count(content, counts);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof block?.text === 'string') count(block.text, counts);
        if (typeof block?.arguments === 'string') count(block.arguments, counts);
      }
    }
  }
  try {
    const tools = options?.tools;
    if (tools !== undefined && tools !== null) {
      const schema = JSON.stringify(tools);
      if (schema !== '[]') count(schema, counts);
    }
  } catch { /* circular tool schemas */ }
  // Conservative middle ground: CJK is ~1 token/character, Latin ~4 chars/token;
  // add the requested output budget.
  const input = Math.max(1, Math.ceil(counts.cjk + counts.chars / 4));
  const output = Number.isFinite(options?.maxTokens) && options.maxTokens > 0
    ? Math.floor(options.maxTokens) : 1024;
  return { input, output };
}

/**
 * Create a limiter. `now`/`sleep` are injectable so tests do not wait a minute.
 *
 * `maxWaitMs` bounds a single reserve: an exhausted daily window is hours away,
 * and sleeping until it resets would silently hang the model request (and every
 * later request for the same model, which queues behind it). Past the bound the
 * limiter rejects with `code: 'RATE_LIMIT_EXHAUSTED'` instead.
 * @param {string} registryDir
 * @param {{now?: () => number, sleep?: (ms: number, signal?: AbortSignal) => Promise<void>, maxWaitMs?: number}} [clock]
 */
export function createCloudLimiter(registryDir, clock = {}) {
  const DEFAULT_MAX_WAIT_MS = 30_000;
  const configuredMaxWait = Number(clock.maxWaitMs);
  const maxWaitMs = Number.isFinite(configuredMaxWait) && configuredMaxWait > 0
    ? Math.min(configuredMaxWait, 2_147_483_647) : DEFAULT_MAX_WAIT_MS;
  const now = clock.now ?? (() => Date.now());
  const sleep = clock.sleep ?? ((ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  }));
  /** @type {Map<string, {requests: number[], tokens: {at: number, input: number, output: number}[], inflight: number, waiters: Array<() => void>, chain: Promise<any>}>} */
  const states = new Map();

  /** @param {string} key */
  function state(key) {
    let value = states.get(key);
    if (!value) {
      value = { requests: [], tokens: [], inflight: 0, waiters: [], chain: Promise.resolve() };
      states.set(key, value);
    }
    return value;
  }

  /** @param {number} ms @param {AbortSignal} [signal] */
  function delay(ms, signal) {
    return sleep(Math.max(1, Math.min(ms, DAY_MS)), signal);
  }

  /** @param {LimitRow} limit @param {number} retryAfterMs @param {string} [where] */
  function waitBudgetError(limit, retryAfterMs, where = '') {
    const reason = where === '' ? '' : `${where}，`;
    const budget = maxWaitMs < 1000 ? `${Math.round(maxWaitMs)} 毫秒` : `${Math.round(maxWaitMs / 1000)} 秒`;
    const error = new Error(
      `${limit.provider}/${limit.model} 的限额等待${reason}超过单次等待上限 `
      + `${budget}；本次请求未发出。`
      + '可在面板调高该模型的限额、关闭限流，或稍后重试。',
    );
    Object.assign(error, {
      code: 'RATE_LIMIT_EXHAUSTED',
      retryAfterMs: Math.max(0, Math.ceil(retryAfterMs)),
    });
    return error;
  }

  /**
   * Wait until a concurrency slot frees; resolves on wake, rethrows on abort or
   * when the caller's total wait budget runs out.
   * @param {any} slot
   * @param {LimitRow} limit
   * @param {number} timeoutMs
   * @param {AbortSignal} [signal]
   * @returns {Promise<void>}
   */
  function waitForSlot(slot, limit, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      if (!(timeoutMs > 0)) {
        reject(waitBudgetError(limit, 0, '等待并发槽'));
        return;
      }
      /** @type {any} */
      let timer = null;
      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        const index = slot.waiters.indexOf(wake);
        if (index >= 0) slot.waiters.splice(index, 1);
        cleanup();
        reject(new DOMException('Aborted', 'AbortError'));
      };
      const onTimeout = () => {
        timer = null;
        const index = slot.waiters.indexOf(wake);
        if (index >= 0) slot.waiters.splice(index, 1);
        cleanup();
        reject(waitBudgetError(limit, timeoutMs, '等待并发槽'));
      };
      const wake = () => {
        cleanup();
        resolve();
      };
      slot.waiters.push(wake);
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(onTimeout, Math.max(1, Math.ceil(timeoutMs)));
    });
  }

  /**
   * Wait for every configured window, then reserve one request and estimated
   * tokens. `settle` replaces the estimates and releases the concurrency slot.
   *
   * The `maxWaitMs` budget covers the whole call: queueing behind another
   * reservation, waiting for a concurrency slot, and every window delay. A
   * request can therefore never hang behind a stuck predecessor.
   *
   * @param {LimitRow} limit
   * @param {number} estimatedInput
   * @param {number} estimatedOutput
   * @param {AbortSignal} [signal]
   * @returns {Promise<null | { settle: (input: number, output: number) => void }>}
   */
  async function reserve(limit, estimatedInput, estimatedOutput, signal) {
    const key = `${limit.provider}\u0000${limit.model}`;
    // A single request larger than a per-minute/day token cap can never be
    // satisfied by waiting: the loop below would sleep one window, see the same
    // impossible condition, and repeat forever. Leave the request unthrottled
    // and say why; a silently hung model request is worse than an over-budget
    // one the provider may still accept.
    const requestTokens = Math.max(1, estimatedInput) + Math.max(0, estimatedOutput);
    const impossible = [];
    if (limit.tpm > 0 && requestTokens > limit.tpm) impossible.push(`TPM ${limit.tpm}`);
    if (limit.tpd > 0 && requestTokens > limit.tpd) impossible.push(`TPD ${limit.tpd}`);
    if (limit.itpm > 0 && estimatedInput > limit.itpm) impossible.push(`输入 TPM ${limit.itpm}`);
    if (limit.otpm > 0 && estimatedOutput > limit.otpm) impossible.push(`输出 TPM ${limit.otpm}`);
    if (impossible.length > 0) {
      console.warn(`[ai-for-memory] ${limit.provider}/${limit.model} 单次请求预计 ${requestTokens} tokens，`
        + `已超过该模型的 ${impossible.join('、')}；等待无法满足该限额，本次跳过限流。`
        + '请提高对应上限或关闭该模型的限流。');
      return Promise.resolve(null);
    }
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const slot = state(key);
    const deadline = now() + maxWaitMs;
    let cancelled = false;
    /** @type {null | { settle: (input: number, output: number) => void }} */
    let reservation = null;
    const run = slot.chain.then(async () => {
      if (cancelled) throw waitBudgetError(limit, Math.max(1, maxWaitMs), '排队');
      for (;;) {
        if (cancelled || now() >= deadline) {
          throw waitBudgetError(limit, Math.max(1, maxWaitMs), '排队/窗口');
        }
        const at = now();
        slot.requests = slot.requests.filter((time) => at - time < DAY_MS);
        slot.tokens = slot.tokens.filter((row) => at - row.at < DAY_MS);
        const requestsIn = (/** @type {number} */ windowMs) => slot.requests.filter((time) => at - time < windowMs).length;
        const tokensIn = (/** @type {number} */ windowMs, /** @type {'all' | 'input' | 'output'} */ kind) => slot.tokens
          .filter((row) => at - row.at < windowMs)
          .reduce((sum, row) => sum + (kind === 'input' ? row.input : kind === 'output' ? row.output : row.input + row.output), 0);
        const waits = [];
        if (limit.qps > 0 && requestsIn(SECOND_MS) >= limit.qps) {
          const oldest = slot.requests.find((time) => at - time < SECOND_MS) ?? at;
          waits.push(oldest + SECOND_MS - at);
        }
        if (limit.rpm > 0 && requestsIn(MINUTE_MS) >= limit.rpm) {
          const oldest = slot.requests.find((time) => at - time < MINUTE_MS) ?? at;
          waits.push(oldest + MINUTE_MS - at);
        }
        if (limit.rpd > 0 && slot.requests.length >= limit.rpd) {
          waits.push((slot.requests[0] ?? at) + DAY_MS - at);
        }
        if (limit.tpm > 0 && tokensIn(MINUTE_MS, 'all') + estimatedInput + estimatedOutput > limit.tpm) {
          const oldest = slot.tokens.find((row) => at - row.at < MINUTE_MS) ?? { at };
          waits.push(oldest.at + MINUTE_MS - at);
        }
        if (limit.tpd > 0 && tokensIn(DAY_MS, 'all') + estimatedInput + estimatedOutput > limit.tpd) {
          waits.push((slot.tokens[0]?.at ?? at) + DAY_MS - at);
        }
        if (limit.itpm > 0 && tokensIn(MINUTE_MS, 'input') + estimatedInput > limit.itpm) {
          const oldest = slot.tokens.find((row) => at - row.at < MINUTE_MS) ?? { at };
          waits.push(oldest.at + MINUTE_MS - at);
        }
        if (limit.otpm > 0 && tokensIn(MINUTE_MS, 'output') + estimatedOutput > limit.otpm) {
          const oldest = slot.tokens.find((row) => at - row.at < MINUTE_MS) ?? { at };
          waits.push(oldest.at + MINUTE_MS - at);
        }
        if (limit.concurrency > 0 && slot.inflight >= limit.concurrency) {
          await waitForSlot(slot, limit, deadline - now(), signal);
          continue;
        }
        const wait = Math.max(0, ...waits);
        if (wait <= 0) break;
        const remaining = deadline - now();
        if (wait > remaining || remaining <= 0) {
          const minutes = Math.ceil(wait / 60_000);
          const error = waitBudgetError(limit, wait, '窗口');
          const budget = maxWaitMs < 1000 ? `${Math.round(maxWaitMs)} 毫秒` : `${Math.round(maxWaitMs / 1000)} 秒`;
          error.message = `${limit.provider}/${limit.model} 的限额已用尽，窗口约 ${minutes} 分钟后重置，`
            + `超过单次等待上限 ${budget}；本次请求未发出。`
            + '可在面板调高该模型的限额、关闭限流，或稍后重试。';
          throw error;
        }
        await delay(wait, signal);
      }
      if (cancelled) throw waitBudgetError(limit, Math.max(1, maxWaitMs), '排队');
      const at = now();
      slot.requests.push(at);
      const row = { at, input: Math.max(1, estimatedInput), output: Math.max(0, estimatedOutput) };
      slot.tokens.push(row);
      slot.inflight += 1;
      let settled = false;
      reservation = {
        /** @param {number} input @param {number} output */
        settle(input, output) {
          if (settled) return;
          settled = true;
          row.input = Number.isFinite(input) && input > 0 ? Math.ceil(input) : row.input;
          row.output = Number.isFinite(output) && output >= 0 ? Math.ceil(output) : row.output;
          slot.inflight = Math.max(0, slot.inflight - 1);
          const waiters = slot.waiters.splice(0);
          for (const wake of waiters) wake();
          // Keep the rolling arrays bounded.
          if (slot.tokens.length > 5000) slot.tokens = slot.tokens.slice(-5000);
          if (slot.requests.length > 5000) slot.requests = slot.requests.slice(-5000);
        },
      };
      return reservation;
    });
    slot.chain = run.catch(() => {});
    /** @type {any} */
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timer = null;
        cancelled = true;
        reject(waitBudgetError(limit, Math.max(1, maxWaitMs), '排队'));
      }, Math.max(1, maxWaitMs));
    });
    /** @type {any} */
    let abortReject = null;
    const aborted = new Promise((_, reject) => {
      abortReject = reject;
    });
    const onAbort = () => {
      cancelled = true;
      // Reject the queue wait now; without this a request queued behind a stuck
      // predecessor would only notice the abort after maxWaitMs.
      abortReject?.(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      return await Promise.race([run, timeout, aborted]);
    } finally {
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
  return { reserve };
}

/**
 * Wrap the LLM stream waterfall. The listener reads limits on every request so
 * a panel save takes effect without reloading the plugin.
 * @param {any} options
 * @param {() => AsyncIterable<any>} next
 * @param {string} registryDir
 * @param {ReturnType<typeof createCloudLimiter>} limiter
 */
export function wrapCloudStream(options, next, registryDir, limiter) {
  const provider = String(options?.provider ?? '');
  const model = String(options?.model ?? '');
  const limit = readModelLimit(registryDir, provider, model);
  if (!limit) return next();
  return (async function* limited() {
    const estimated = estimateTokens(options);
    const startedAt = Date.now();
    const reservation = await limiter.reserve(limit, estimated.input, estimated.output, options?.signal);
    const waited = Date.now() - startedAt;
    if (waited > 1000) {
      console.info(`[ai-for-memory] ${provider}/${model} 等待限流 ${waited}ms 后才发起请求`);
    }
    let input = estimated.input;
    let output = estimated.output;
    try {
      for await (const chunk of next()) {
        if (chunk?.type === 'usage') {
          const usage = chunk.usage ?? {};
          const actualInput = Number(usage.inputTokens);
          const actualOutput = Number(usage.outputTokens);
          const total = Number(usage.totalTokens);
          const hasInput = Number.isFinite(actualInput) && actualInput > 0;
          const hasOutput = Number.isFinite(actualOutput) && actualOutput >= 0;
          const hasTotal = Number.isFinite(total) && total > 0;
          if (hasInput) input = actualInput;
          if (hasOutput) output = actualOutput;
          if (hasTotal && !hasInput && !hasOutput) {
            // totalTokens already includes both directions. Keeping the
            // estimated output here would count those tokens a second time.
            input = total;
            output = 0;
          } else if (hasTotal && hasInput && !hasOutput) {
            output = Math.max(0, total - input);
          } else if (hasTotal && !hasInput && hasOutput) {
            input = Math.max(0, total - output);
          }
        }
        yield chunk;
      }
    } finally {
      reservation?.settle(input, output);
    }
  })();
}

/**
 * Register the shared limiter on the Host. Safe when the event or registry is
 * unavailable (tests, stripped profiles): it simply does nothing.
 * @param {any} ctx
 * @param {string} registryDir
 * @param {{maxWaitMs?: number}} [options]
 */
export function installCloudRateLimit(ctx, registryDir, options = {}) {
  if (typeof registryDir !== 'string' || registryDir === '' || typeof ctx?.on !== 'function') return;
  const limiter = createCloudLimiter(registryDir, {
    maxWaitMs: Number(options.maxWaitMs) > 0 ? Number(options.maxWaitMs) : undefined,
  });
  const listener = (/** @type {any} */ options, /** @type {any} */ next) =>
    wrapCloudStream(options, next, registryDir, limiter);
  try {
    if (typeof ctx.effect === 'function') ctx.effect(() => ctx.on('llm/stream', listener));
    else ctx.on('llm/stream', listener);
  } catch {
    // The event is optional; model calls must still work without throttling.
  }
}

/** Contexts that already registered a listener, keyed by registry dir. */
const INSTALLED = new WeakMap();

/**
 * Install the listener only when some model has throttling enabled, and only
 * once per context + registry. Called at startup (skipping the host entirely
 * when nothing is configured) and again after a panel limit save, so enabling
 * a limit starts enforcing immediately instead of after a plugin reload.
 * @param {any} ctx
 * @param {string} registryDir
 * @param {{maxWaitMs?: number}} [options]
 */
export function ensureCloudRateLimit(ctx, registryDir, options = {}) {
  if (typeof ctx !== 'object' || ctx === null || typeof ctx.on !== 'function') return false;
  if (!hasConfiguredLimits(registryDir)) return false;
  let installed = INSTALLED.get(ctx);
  if (!installed) {
    installed = new Set();
    INSTALLED.set(ctx, installed);
  }
  if (installed.has(registryDir)) return true;
  installCloudRateLimit(ctx, registryDir, options);
  installed.add(registryDir);
  return true;
}
