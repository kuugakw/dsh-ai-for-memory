// @ts-check
/**
 * Resolve which context profile a conversation should use.
 *
 * Cloud models are billed for every re-sent history token, so their context
 * policy is cost-aware. A local model costs nothing per token and should be
 * allowed to finish the task with more history. The active DSH conversation
 * model decides this automatically; `contextModelMode` can force either side
 * when a provider is not identifiable.
 */

import { providerBaseUrlFromEditor } from './cloud-api.js';
import { localModelRouting } from './model-routing.js';

/** @param {any} value */
function lower(value) {
  return String(value ?? '').trim().toLowerCase();
}

/**
 * True when an endpoint is on this machine or a local/private network. This is
 * used only to classify a configured chat provider, never as an SSRF guard.
 * @param {any} baseUrl
 * @returns {boolean}
 */
export function isLocalModelEndpoint(baseUrl) {
  let url;
  try {
    url = new URL(String(baseUrl ?? '').trim());
  } catch {
    return false;
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === '') return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  if (host === 'host.docker.internal' || host === 'host.containers.internal') return true;
  if (host.endsWith('.local')) return true;
  if (/^127\./.test(host)) return true;
  if (/^10\./.test(host)) return true;
  if (/^192\.168\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(host)) return true;
  if (/^169\.254\./.test(host)) return true;
  if (/^(fc|fd)[0-9a-f]{2}:/.test(host)) return true;
  if (/^fe80:/.test(host)) return true;
  return false;
}

/**
 * The exact `(provider, model)` a conversation is routed to.
 *
 * `runtime.modelSelections` records `model/selection` from both the DSH model
 * bar and this plugin. A session that never switched falls back to the live
 * agent's current model.
 *
 * @param {any} session
 * @param {{ runtime?: any, getService?: (name: string) => any }} [options]
 * @returns {{provider: string, model: string} | null}
 */
export function sessionModelOf(session, options = {}) {
  const { runtime, getService } = options;
  const id = String(session?.id ?? '');
  try {
    const recorded = runtime?.modelSelections instanceof Map
      ? runtime.modelSelections.get(id)
      : undefined;
    if (typeof recorded === 'string') {
      const [provider, model] = recorded.split('\u0000');
      if (provider && model) return { provider, model };
    }
  } catch { /* fall through to the live agent */ }
  try {
    const agents = typeof getService === 'function' ? getService('agents') : undefined;
    const agent = agents && typeof agents.get === 'function' ? agents.get(id) : undefined;
    const current = agent?.model && typeof agent.model.current === 'function' ? agent.model.current() : null;
    if (current && current.provider && current.model) {
      return { provider: String(current.provider), model: String(current.model) };
    }
  } catch { /* an unavailable agent means no model is known */ }
  return null;
}

/**
 * Known local provider id spellings. A configured provider URL is trusted
 * first; these names only help providers whose endpoint metadata is absent.
 * @param {string} provider
 */
function localProviderHint(provider) {
  return /(?:^|[-_.])(?:ollama|lmstudio|lm-studio|llamacpp|llama-cpp|llama\.cpp|local)(?:$|[-_.])/i
    .test(provider);
}

/**
 * @param {any} config
 * @param {{provider: string, model: string}} model
 * @param {((name: string) => any) | undefined} getService
 * @returns {{kind: 'cloud'|'local', source: string}}
 */
function classifyModel(config, model, getService) {
  const provider = lower(model.provider);
  const modelName = lower(model.model);
  let baseUrl = '';
  try {
    baseUrl = providerBaseUrlFromEditor(getService?.('configEditor'), model.provider) || '';
  } catch {
    // Keep the empty default; provider metadata is only a classification hint.
  }
  if (baseUrl !== '') {
    return isLocalModelEndpoint(baseUrl)
      ? { kind: 'local', source: 'provider-base-url' }
      : { kind: 'cloud', source: 'provider-base-url' };
  }
  try {
    const chat = localModelRouting(config).chat;
    if (chat) {
      const id = lower(chat.id);
      const routedModel = lower(chat.model);
      if (provider === id || modelName === routedModel || provider === routedModel
        || (id !== '' && provider.includes(id))) {
        return { kind: 'local', source: 'local-engine' };
      }
    }
  } catch { /* engine discovery must never block context management */ }
  if (localProviderHint(provider) || localProviderHint(modelName)) {
    return { kind: 'local', source: 'local-provider-name' };
  }
  return { kind: 'cloud', source: 'default-cloud' };
}

/** @type {WeakMap<object, any>} */
const localConfigCache = new WeakMap();

/**
 * Build the effective config for a local conversation. Only context-policy
 * fields are replaced; storage, retention, retrieval and other settings keep
 * the user's normal values.
 * @param {any} config
 */
export function localContextConfig(config) {
  if (!config || typeof config !== 'object') return config;
  const cached = localConfigCache.get(config);
  if (cached) return cached;
  const next = {
    ...config,
    autoEveryRounds: config.localContextAutoEveryRounds,
    contextUsagePercent: config.localContextUsagePercent,
    contextMaxTokens: config.localContextMaxTokens,
    keepRecentTurns: config.localContextKeepRecentTurns,
    keepRecentSteps: config.localContextKeepRecentSteps,
    restoreMaxChars: config.localContextRestoreMaxChars,
    restoreReasoningChars: config.localContextRestoreReasoningChars,
  };
  localConfigCache.set(config, next);
  return next;
}

/**
 * @param {any} config
 * @param {any} session
 * @param {{ runtime?: any, getService?: (name: string) => any }} [options]
 * @returns {{mode: 'auto'|'cloud'|'local', kind: 'cloud'|'local', source: string,
 *   model: {provider: string, model: string} | null, config: any}}
 */
export function resolveContextProfile(config, session, options = {}) {
  const requested = config?.contextModelMode;
  const mode = requested === 'cloud' || requested === 'local' ? requested : 'auto';
  const model = sessionModelOf(session, options);
  /** @type {'cloud'|'local'} */
  let kind = 'cloud';
  let source = 'unknown';
  if (mode === 'local') {
    kind = 'local';
    source = 'forced-local';
  } else if (mode === 'cloud') {
    kind = 'cloud';
    source = 'forced-cloud';
  } else if (model) {
    const classified = classifyModel(config, model, options.getService);
    kind = classified.kind;
    source = classified.source;
  }
  return {
    mode,
    kind,
    source,
    model,
    config: kind === 'local' ? localContextConfig(config) : config,
  };
}

/**
 * Compact, UI-facing view of a resolved profile. It carries the effective
 * values the panel displays in the overview and settings header, without
 * shipping the whole config object to the browser.
 * @param {ReturnType<typeof resolveContextProfile>} profile
 */
export function contextProfileSummary(profile) {
  const policy = profile?.config ?? {};
  return {
    mode: profile.mode,
    kind: profile.kind,
    source: profile.source,
    model: profile.model,
    policy: {
      contextUsagePercent: policy.contextUsagePercent,
      contextMaxTokens: policy.contextMaxTokens,
      autoEveryRounds: policy.autoEveryRounds,
      keepRecentTurns: policy.keepRecentTurns,
      keepRecentSteps: policy.keepRecentSteps,
      restoreMaxChars: policy.restoreMaxChars,
      restoreReasoningChars: policy.restoreReasoningChars,
    },
  };
}
