/**
 * Reachability gate for automatic local-engine starts.
 *
 * A local llama.cpp engine is the fallback for "no endpoint configured" and
 * "the configured endpoint is down". When the user already runs a service — the
 * usual manually managed llama-server, another tool, or a cloud provider — and
 * it serves the same kind, starting a second process on another port duplicates
 * it. The lifecycle therefore skips a model whose kind already has a usable
 * configured endpoint.
 *
 * "Usable" is not "something is listening": a chat-only endpoint (401/404 on
 * `/v1/embeddings`) must not suppress the local engine. The gate proves the
 * kind capability for every configured base: llama.cpp answers `/props` with
 * `has_embeddings` / `has_reranking`, and everything else is asked with one
 * tiny request to the real endpoint. A URL named explicitly for the kind does
 * not get a weaker proof: a dedicated endpoint behind a wrong key or an auth
 * proxy answers 401, and the local engine must remain the fallback.
 *
 * Probes are short (1.2 s per path) and cached briefly: a dead endpoint should
 * stop blocking local starts within seconds, not half a minute.
 */

import { createHash } from 'node:crypto';
import { resolveBaseUrl } from './external.js';

/** The user's configured base URL for one kind, or '' when none is set.
 * @param {any} config
 * @param {string} kind
 * @returns {string} */
export function configuredEndpointBase(config, kind) {
  const source = config ?? {};
  // The main base URL is, by convention, the chat endpoint; embedding and
  // rerank may each have their own URL on top of it.
  if (kind === 'chat') return String(source.externalBaseUrl ?? '').trim();
  const own = kind === 'embedding'
    ? String(source.externalEmbedBaseUrl ?? '').trim()
    : String(source.externalRerankBaseUrl ?? '').trim();
  if (own !== '') return own;
  // The external client falls back to the main endpoint for both embed and
  // rerank; the value can still answer, but the gate has to prove the kind.
  return String(source.externalBaseUrl ?? '').trim();
}

/** True when the kind has its own URL, not just the main-endpoint fallback.
 * @param {any} config
 * @param {string} kind
 * @returns {boolean} */
export function configuredEndpointIsDedicated(config, kind) {
  const source = config ?? {};
  if (kind === 'chat') return String(source.externalBaseUrl ?? '').trim() !== '';
  const own = kind === 'embedding'
    ? source.externalEmbedBaseUrl
    : source.externalRerankBaseUrl;
  return String(own ?? '').trim() !== '';
}

export const ENDPOINT_PROBE_TIMEOUT_MS = 1200;
export const ENDPOINT_PROBE_TTL_MS = 5000;
// A success must expire too: a paid cloud endpoint should not be re-probed on
// every turn, but a process that cached "reachable" forever never notices the
// endpoint going down and never falls back to the local engine again.
export const ENDPOINT_SUCCESS_TTL_MS = 5 * 60 * 1000;

/** @param {any} config @param {string} kind @returns {string} */
function credentialFor(config, kind) {
  const source = config ?? {};
  if (kind === 'chat') return String(source.externalApiKey ?? '').trim();
  const own = kind === 'embedding'
    ? source.externalEmbedApiKey
    : source.externalRerankApiKey;
  const key = String(own ?? '').trim();
  return key !== '' ? key : String(source.externalApiKey ?? '').trim();
}

/** @param {any} config @param {string} kind @returns {string} */
function modelFor(config, kind) {
  const source = config ?? {};
  if (kind === 'chat') return String(source.externalModel ?? '').trim();
  const own = kind === 'embedding'
    ? source.externalEmbedModel
    : source.externalRerankModel;
  const model = String(own ?? '').trim();
  return model !== '' ? model : String(source.externalModel ?? '').trim();
}

/**
 * @param {{fetchImpl?: Function, timeoutMs?: number, ttlMs?: number, successTtlMs?: number, [key: string]: any}} [options]
 *   `fetchImpl` is injectable for tests; defaults to the runtime fetch.
 */
export function createEndpointGate(options = /** @type {any} */ ({})) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = typeof options.timeoutMs === 'number' && Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : ENDPOINT_PROBE_TIMEOUT_MS;
  const ttlMs = typeof options.ttlMs === 'number' && Number.isInteger(options.ttlMs) && options.ttlMs >= 0
    ? options.ttlMs
    : ENDPOINT_PROBE_TTL_MS;
  const successTtlMs = typeof options.successTtlMs === 'number'
    && Number.isInteger(options.successTtlMs) && options.successTtlMs >= 0
    ? options.successTtlMs
    : ENDPOINT_SUCCESS_TTL_MS;
  /** @type {Map<string, {at: number, promise: Promise<boolean>, ok: boolean}>} */
  const cache = new Map();
  // A process only talks to a handful of endpoints; the cap is here so a
  // long-lived DSH process cannot leak one entry per edited base URL.
  const CACHE_MAX = 64;
  /**
   * @param {string} key
   * @param {{at: number, promise: Promise<boolean>, ok: boolean}} value
   */
  const cacheSet = (key, value) => {
    if (cache.size >= CACHE_MAX && !cache.has(key)) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, value);
  };

  /**
   * @param {string} url
   * @param {any} [init]
   * @param {any} [options]
   */
  const request = async (url, init = {}, options = /** @type {any} */ ({})) => {
    const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    // Status-only probes release the body; an unread body can keep the socket
    // busy. A caller that needs the payload must keep it: Fetch locks the body
    // after the first read, so draining here would make response.json() fail.
    if (options.keepBody !== true) {
      try {
        const draining = response?.arrayBuffer?.();
        if (draining && typeof draining.catch === 'function') draining.catch(() => {});
      } catch { /* ignore */ }
    }
    return response;
  };

  /**
   * @param {string} serverBase
   * @param {Record<string, string>} headers
   */
  const propsOf = async (serverBase, headers) => {
    if (serverBase === '') return null;
    try {
      const response = await request(`${serverBase}/props`, { headers }, { keepBody: true });
      if (!response?.ok) return null;
      if (typeof response.json === 'function') return await response.json();
      if (typeof response.text === 'function') return JSON.parse(await response.text());
      return null;
    } catch {
      return null;
    }
  };

  /** Does this endpoint really serve `kind`, not just any HTTP route?
   * @param {string} base
   * @param {string} kind
   * @param {any} config */
  const probeKind = async (base, kind, config) => {
    const resolved = resolveBaseUrl(base);
    const key = credentialFor(config, kind);
    /** @type {Record<string, string>} */
    const headers = key === '' ? {} : { authorization: `Bearer ${key}` };
    const model = modelFor(config, kind);

    // llama.cpp reports the enabled capability on /props; an explicit boolean
    // settles it without running a model.
    const props = await propsOf(resolved.server, headers);
    if (kind === 'chat') {
      // A causal (chat) build reports neither has_embeddings nor
      // has_reranking; an embedding/rerank server must not suppress the local
      // chat engine. Anything else falls back to GET /v1/models.
      if (props) {
        return !(props.has_embeddings === true || props.has_reranking === true);
      }
      /** @param {string} url */
      const knowsModels = async (url) => {
        try {
          const response = await request(url, { method: 'GET', headers });
          return response?.ok === true;
        } catch {
          return false;
        }
      };
      if (await knowsModels(`${resolved.api}/models`)) return true;
      return resolved.server !== resolved.api && await knowsModels(`${resolved.server}/models`);
    }
    const flag = kind === 'embedding' ? props?.has_embeddings : props?.has_reranking;
    if (flag === true) return true;
    if (flag === false) return false;

    // Everything else: ask the real endpoint with the smallest possible body.
    // 2xx means the capability is there; 401/404/500 does not.
    const suffix = kind === 'embedding' ? 'embeddings' : 'rerank';
    const body = kind === 'embedding'
      ? { input: 'ping', model: model !== '' ? model : 'local' }
      : { model: model !== '' ? model : 'local', query: 'ping', documents: ['a', 'b'], top_n: 1 };
    /** @param {string} url */
    const ask = async (url) => {
      try {
        const response = await request(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify(body),
        });
        return response?.ok === true;
      } catch {
        return false;
      }
    };
    if (await ask(`${resolved.api}/${suffix}`)) return true;
    return resolved.server !== resolved.api && await ask(`${resolved.server}/${suffix}`);
  };

  return {
    /**
     * True only when a configured endpoint exists AND can serve this kind. An
     * empty configuration is "not reachable" so the local engine may start; a
     * chat-only endpoint is not reachable for embeddings either, and neither
     * is a dedicated endpoint that answers 401.
     *
     * @param {string} kind
     * @param {any} config
     * @returns {Promise<boolean>}
     */
    async configuredEndpointReachable(kind, config) {
      const base = configuredEndpointBase(config, kind);
      if (base === '') return false;
      // Capability is the only criterion, so the provenance (dedicated vs
      // fallback) does not need its own cache namespace — but the kind, the
      // model and the credential do: editing any of them changes the answer.
      // Hash the credential so the cache map does not keep a second plaintext
      // copy of the API key.
      const credential = credentialFor(config, kind);
      const cacheKey = [
        kind,
        base,
        modelFor(config, kind),
        credential === '' ? '' : createHash('sha256').update(credential).digest('hex'),
      ].join(':');
      const cached = cache.get(cacheKey);
      if (cached !== undefined) {
        // Successes are cached longer (paid endpoints must not be probed per
        // turn) but still expire, so an endpoint that goes down is noticed and
        // the local engine can take over. Failures retry after the short TTL.
        const ttl = cached.ok === true ? successTtlMs : ttlMs;
        if (Date.now() - cached.at < ttl) return cached.promise;
      }
      const promise = probeKind(base, kind, config).then((ok) => {
        const entry = { at: Date.now(), promise: Promise.resolve(ok), ok };
        cacheSet(cacheKey, entry);
        return ok;
      }).catch((error) => {
        cacheSet(cacheKey, { at: Date.now(), promise: Promise.resolve(false), ok: false });
        throw error;
      });
      cacheSet(cacheKey, { at: Date.now(), promise, ok: false });
      return promise;
    },
  };
}
