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

import { writeJson } from './util.js';

const LIMIT_FILE = 'cloud-rate-limits.json';
const SECOND_MS = 1000;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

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
 * The v2 store is a list of exact model rows. Missing fields mean "off", and
 * a missing/old file means every model is untouched.
 * @param {string} registryDir
 * @returns {{version: 3, models: LimitRow[]}}
 */
export function readCloudLimits(registryDir) {
  /** @type {{version: 3, models: LimitRow[]}} */
  const empty = { version: 3, models: [] };
  if (typeof registryDir !== 'string' || registryDir === '') return empty;
  try {
    const data = JSON.parse(fs.readFileSync(limitFile(registryDir), 'utf8'));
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
    return { version: 3, models };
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
 */
export function saveModelLimit(registryDir, provider, model, limits) {
  if (typeof registryDir !== 'string' || registryDir === '') return;
  const data = readCloudLimits(registryDir);
  /** @type {LimitRow} */
  const next = {
    provider,
    model,
    enabled: limits?.enabled === true,
    rpm: parsePositiveCount(limits?.rpm),
    rpd: parsePositiveCount(limits?.rpd),
    tpm: parsePositiveCount(limits?.tpm),
    tpd: parsePositiveCount(limits?.tpd),
    itpm: parsePositiveCount(limits?.itpm),
    otpm: parsePositiveCount(limits?.otpm),
    concurrency: parsePositiveCount(limits?.concurrency),
    qps: parsePositiveCount(limits?.qps),
    contextWindow: parsePositiveCount(limits?.contextWindow ?? limits?.context_window),
  };
  const index = data.models.findIndex((row) => row.provider === provider && row.model === model);
  if (index >= 0) data.models[index] = next;
  else data.models.push(next);
  fs.mkdirSync(registryDir, { recursive: true });
  writeJson(limitFile(registryDir), { version: 3, models: data.models });
}

/** @param {string} registryDir @param {string} provider */
export function removeProviderLimits(registryDir, provider) {
  if (typeof registryDir !== 'string' || registryDir === '') return;
  const data = readCloudLimits(registryDir);
  const kept = data.models.filter((row) => row.provider !== provider);
  if (kept.length === data.models.length) return;
  fs.mkdirSync(registryDir, { recursive: true });
  writeJson(limitFile(registryDir), { version: 3, models: kept });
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
 * @param {string} registryDir
 * @param {{now?: () => number, sleep?: (ms: number, signal?: AbortSignal) => Promise<void>}} [clock]
 */
export function createCloudLimiter(registryDir, clock = {}) {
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

  /**
   * Wait until a concurrency slot frees; resolves on wake, rethrows on abort.
   * @param {any} slot
   * @param {AbortSignal} [signal]
   * @returns {Promise<void>}
   */
  function waitForSlot(slot, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const onAbort = () => {
        const index = slot.waiters.indexOf(wake);
        if (index >= 0) slot.waiters.splice(index, 1);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      const wake = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      slot.waiters.push(wake);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Wait for every configured window, then reserve one request and estimated
   * tokens. `settle` replaces the estimates and releases the concurrency slot.
   * @param {LimitRow} limit
   * @param {number} estimatedInput
   * @param {number} estimatedOutput
   * @param {AbortSignal} [signal]
   * @returns {Promise<null | { settle: (input: number, output: number) => void }>}
   */
  function reserve(limit, estimatedInput, estimatedOutput, signal) {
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
    const slot = state(key);
    /** @type {null | { settle: (input: number, output: number) => void }} */
    let reservation = null;
    const run = slot.chain.then(async () => {
      for (;;) {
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
          await waitForSlot(slot, signal);
          continue;
        }
        const wait = Math.max(0, ...waits);
        if (wait <= 0) break;
        await delay(wait, signal);
      }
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
    });
    slot.chain = run.catch(() => {});
    return run.then(() => reservation);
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
          if (Number.isFinite(actualInput) && actualInput > 0) input = actualInput;
          if (Number.isFinite(actualOutput) && actualOutput >= 0) output = actualOutput;
          if (!Number.isFinite(actualInput) && !Number.isFinite(actualOutput)
            && Number.isFinite(total) && total > 0) input = total;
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
 */
export function installCloudRateLimit(ctx, registryDir) {
  if (typeof registryDir !== 'string' || registryDir === '' || typeof ctx?.on !== 'function') return;
  const limiter = createCloudLimiter(registryDir);
  const listener = (/** @type {any} */ options, /** @type {any} */ next) =>
    wrapCloudStream(options, next, registryDir, limiter);
  try {
    if (typeof ctx.effect === 'function') ctx.effect(() => ctx.on('llm/stream', listener));
    else ctx.on('llm/stream', listener);
  } catch {
    // The event is optional; model calls must still work without throttling.
  }
}
