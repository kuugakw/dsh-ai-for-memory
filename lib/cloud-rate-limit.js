// @ts-check
/**
 * Shared RPM/TPM windows for cloud model routes configured by this plugin.
 *
 * DSH's llm-pi-ai adapter sends the actual requests; a plugin-owned
 * `llm/stream` listener waits before calling `next()`. The window is keyed by
 * provider route, so every API key used by that route shares one budget.
 */

import fs from 'node:fs';
import path from 'node:path';

import { writeJson } from './util.js';

const LIMIT_FILE = 'cloud-rate-limits.json';
const WINDOW_MS = 60_000;

/** @param {string} registryDir */
function limitFile(registryDir) {
  return path.join(registryDir, LIMIT_FILE);
}

/**
 * @param {string} registryDir
 * @returns {{version: number, providers: Record<string, {rpm?: number, tpm?: number}>}}
 */
export function readCloudLimits(registryDir) {
  const empty = { version: 1, providers: {} };
  if (typeof registryDir !== 'string' || registryDir === '') return empty;
  try {
    const data = JSON.parse(fs.readFileSync(limitFile(registryDir), 'utf8'));
    if (!data || typeof data !== 'object' || !data.providers || typeof data.providers !== 'object'
      || Array.isArray(data.providers)) return empty;
    return { version: 1, providers: data.providers };
  } catch {
    return empty;
  }
}

/** @param {any} value */
function positiveInt(value) {
  const text = String(value ?? '').trim().toLowerCase();
  const match = /^(\d+(?:\.\d+)?)\s*([km])?$/.exec(text);
  if (!match) return 0;
  const unit = match[2] === 'm' ? 1_000_000 : (match[2] === 'k' ? 1_000 : 1);
  const number = Number(match[1]) * unit;
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

/**
 * Persist one provider's limits; both zero removes the entry.
 * @param {string} registryDir
 * @param {string} provider
 * @param {{rpm?: any, tpm?: any}} limits
 */
export function saveCloudLimit(registryDir, provider, limits) {
  if (typeof registryDir !== 'string' || registryDir === '') return;
  const data = readCloudLimits(registryDir);
  const rpm = positiveInt(limits?.rpm);
  const tpm = positiveInt(limits?.tpm);
  if (rpm === 0 && tpm === 0) {
    delete data.providers[provider];
  } else {
    data.providers[provider] = { ...(rpm > 0 ? { rpm } : {}), ...(tpm > 0 ? { tpm } : {}) };
  }
  fs.mkdirSync(registryDir, { recursive: true });
  writeJson(limitFile(registryDir), data);
}

/** @param {string} registryDir @param {string} provider */
export function removeCloudLimit(registryDir, provider) {
  if (typeof registryDir !== 'string' || registryDir === '') return;
  const data = readCloudLimits(registryDir);
  if (!Object.hasOwn(data.providers, provider)) return;
  delete data.providers[provider];
  fs.mkdirSync(registryDir, { recursive: true });
  writeJson(limitFile(registryDir), data);
}

/** @param {any} options */
export function estimateRequestTokens(options) {
  let chars = String(options?.system ?? '').length;
  const messages = Array.isArray(options?.messages) ? options.messages : [];
  for (const message of messages) {
    const content = message?.content;
    if (typeof content === 'string') {
      chars += content.length;
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof block?.text === 'string') chars += block.text.length;
        if (typeof block?.arguments === 'string') chars += block.arguments.length;
      }
    }
  }
  try { chars += JSON.stringify(options?.tools ?? []).length; } catch { /* circular tool schemas */ }
  // Conservative middle ground: CJK is often ~1 token per character while
  // Latin is ~4 chars per token; add the requested output budget.
  const input = Math.ceil(chars / 2);
  const output = Number.isFinite(options?.maxTokens) && options.maxTokens > 0
    ? Math.floor(options.maxTokens) : 1024;
  return Math.max(1, input + output);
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
  /** @type {Map<string, {requests: number[], tokens: {at: number, tokens: number}[], chain: Promise<any>}>} */
  const states = new Map();

  /** @param {string} key */
  function state(key) {
    let value = states.get(key);
    if (!value) {
      value = { requests: [], tokens: [], chain: Promise.resolve() };
      states.set(key, value);
    }
    return value;
  }

  /**
   * Wait for a slot and return a reservation to settle with actual usage.
   * @param {string} provider
   * @param {number} estimated
   * @param {AbortSignal} [signal]
   * @returns {Promise<null | { settle: (actual: number) => void }>}
   */
  async function acquire(provider, estimated, signal) {
    const limit = readCloudLimits(registryDir).providers[provider];
    const rpm = positiveInt(limit?.rpm);
    const tpm = positiveInt(limit?.tpm);
    if (rpm === 0 && tpm === 0) return null;
    const slot = state(provider);
    const estimate = Math.max(1, Math.ceil(Number(estimated) || 1));
    /** @type {null | { settle: (actual: number) => void }} */
    let reservation = null;
    const run = slot.chain.then(async () => {
      for (;;) {
        const at = now();
        slot.requests = slot.requests.filter((time) => at - time < WINDOW_MS);
        slot.tokens = slot.tokens.filter((row) => at - row.at < WINDOW_MS);
        const used = slot.tokens.reduce((sum, row) => sum + row.tokens, 0);
        const requestWait = rpm > 0 && slot.requests.length >= rpm
          ? slot.requests[0] + WINDOW_MS - at : 0;
        const tokenWait = tpm > 0 && used + Math.min(estimate, tpm) > tpm
          ? (slot.tokens[0]?.at ?? at) + WINDOW_MS - at : 0;
        const wait = Math.max(requestWait, tokenWait);
        if (wait <= 0) break;
        await sleep(Math.max(50, Math.min(wait, 60_000)), signal);
      }
      const at = now();
      slot.requests.push(at);
      const row = { at, tokens: Math.min(estimate, tpm > 0 ? tpm : estimate) };
      slot.tokens.push(row);
      reservation = {
        /** @param {number} actual */
        settle(actual) {
          const value = Number.isFinite(actual) && actual > 0 ? Math.ceil(actual) : row.tokens;
          row.tokens = Math.max(0, value);
          // Keep the window bounded even after a long-lived engine.
          if (slot.tokens.length > 5000) slot.tokens = slot.tokens.slice(-5000);
          if (slot.requests.length > 5000) slot.requests = slot.requests.slice(-5000);
        },
      };
    });
    slot.chain = run.catch(() => {});
    await run;
    return reservation;
  }

  return { acquire };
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
  const limit = readCloudLimits(registryDir).providers[provider];
  if (!limit || (positiveInt(limit.rpm) === 0 && positiveInt(limit.tpm) === 0)) return next();
  return (async function* limited() {
    const estimated = estimateRequestTokens(options);
    const reservation = await limiter.acquire(provider, estimated, options?.signal);
    let actual = estimated;
    try {
      for await (const chunk of next()) {
        if (chunk?.type === 'usage') {
          const usage = chunk.usage ?? {};
          const total = Number(usage.totalTokens);
          const input = Number(usage.inputTokens);
          const output = Number(usage.outputTokens);
          actual = Number.isFinite(total) && total > 0
            ? total
            : (Number.isFinite(input) && input > 0 ? input : 0)
              + (Number.isFinite(output) && output > 0 ? output : 0);
          if (actual <= 0) actual = estimated;
        }
        yield chunk;
      }
    } finally {
      reservation?.settle(actual);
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
