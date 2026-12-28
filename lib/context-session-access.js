/**
 * Session accessors and related-memory brief lines for context management.
 *
 * Resolves the live session store/shared store, reads DSH model/context/title
 * projections, keeps conversation metadata in sync, and selects verified memory
 * lines for a mid-task reset brief.
 */
import { RESET_RELATED_CHARS, RESET_RELATED_LIMIT } from './config.js';
import { memoryContext, writeSource } from './memory-context.js';
import { sessionKey } from './scopes.js';
import { errorMessage } from './errors.js';
import { clip } from './text.js';
import { readModelContextWindow } from './cloud-rate-limit.js';
import { contentCoverageOf, isStrongContentCoverage } from './query-understanding.js';

const RESET_RELATED_CANDIDATES = Math.max(RESET_RELATED_LIMIT * 8, 24);

/**
 * @param {{
 *   config: any,
 *   deps: any,
 *   runtime: any,
 *   registryDir: string,
 *   getService: (name: string) => any,
 * }} input
 */
export function createContextSessionAccess(input) {
  const { config, deps, runtime, registryDir, getService } = input;

  /**
   * The exact provider/model this conversation is routed to, or null.
   *
   * The model bar and this plugin both commit `model/selection`, so the runtime
   * map is the cheapest source; a session that started on the default model and
   * never switched has no entry, hence the live-agent fallback.
   *
   * @param {any} session
   * @returns {{provider: string, model: string} | null}
   */
  const currentModelOf = (session) => {
    const id = String(session?.id ?? '');
    try {
      const recorded = runtime.modelSelections instanceof Map ? runtime.modelSelections.get(id) : undefined;
      if (typeof recorded === 'string') {
        const [provider, model] = recorded.split('\u0000');
        if (provider && model) return { provider, model };
      }
    } catch { /* fall through to the live agent */ }
    try {
      const agents = getService('agents');
      const agent = agents && typeof agents.get === 'function' ? agents.get(id) : undefined;
      const current = agent?.model && typeof agent.model.current === 'function' ? agent.model.current() : null;
      if (current && current.provider && current.model) {
        return { provider: String(current.provider), model: String(current.model) };
      }
    } catch { /* an unavailable agent means no override */ }
    return null;
  };

  /**
   * The per-model context window configured in the panel, or 0 when unset.
   *
   * DSH reports the routed model's capacity, but a custom cloud provider often
   * has no catalog entry, so the reported window can be a default that does not
   * match the model actually serving the request. A positive value here wins
   * over the reported one for every pressure decision in this module; 0 keeps
   * the previous behaviour.
   *
   * @param {any} session
   * @returns {number}
   */
  const contextWindowOverride = (session) => {
    if (registryDir === '') return 0;
    const current = currentModelOf(session);
    if (!current) return 0;
    try {
      return readModelContextWindow(registryDir, current.provider, current.model);
    } catch {
      return 0;
    }
  };

  /**
   * Latest measured context pressure for one session, or `null` when DSH has not
   * logged a provider prompt size yet (nothing to compare with the threshold).
   * The `tokenMeter` service owns this projection; the plugin only reads it.
   *
   * @param {any} session
   */
  const contextPressureOf = (session) => {
    const meter = getService('tokenMeter');
    if (!meter || typeof meter.contextPressure !== 'function') return null;
    let pressure;
    try {
      pressure = meter.contextPressure(session) ?? null;
    } catch {
      return null;
    }
    if (!pressure) return pressure;
    const override = contextWindowOverride(session);
    if (override <= 0) return pressure;
    if (Number(pressure.contextWindow) === override) return pressure;
    // Keep the measured size; only the denominator changes.
    return { ...pressure, contextWindow: override, contextWindowSource: 'configured' };
  };

  /**
   * Latest DSH-generated title for one live session, or `''`.
   *
   * @param {any} session
   * @returns {string}
   */
  const titleOfSession = (session) => {
    try {
      const titles = getService('sessionTitle');
      const snapshot = titles && typeof titles.get === 'function' ? titles.get(session) : undefined;
      return snapshot && typeof snapshot.title === 'string' ? snapshot.title : '';
    } catch {
      return '';
    }
  };

  /**
   * Make sure one conversation has its own memory directory, and keep its name
   * and the DSH-generated title in sync.
   *
   * Called for every new conversation (layers pre-created) and again after each
   * turn (cheap fallback that also picks up a generated title).
   *
   * @param {any} session
   * @param {any} [options]
   * @returns {string|null} the conversation key.
   */
  const rememberConversation = (session, options = /** @type {any} */ ({})) => {
    try {
      const context = memoryContext(config, { agent: { session } }, deps, runtime);
      const key = sessionKey(String(session.id));
      if (key === null) return null;
      const existing = context.scopes.readMeta(key);
      const patch = { ...context.meta };
      // Access is a per-conversation user setting: only seed it on creation.
      if (existing === null) patch.public = config.defaultPublic === true;
      context.scopes.ensureSession(String(session.id), patch);
      if (options.initLayers === true) context.scopes.sessionStore(key).init();
      const title = titleOfSession(session);
      if (title !== '') context.scopes.setTitle(key, title);
      return key;
    } catch (error) {
      console.warn(`[ai-for-memory] 创建对话记忆目录失败：${errorMessage(error)}`);
      return null;
    }
  };

  /**
   * Memory store of one session, or `undefined` when it cannot be resolved.
   *
   * @param {any} session
   */
  const contextOfSession = (session) => {
    try {
      return memoryContext(config, { agent: { session } }, deps, runtime);
    } catch {
      return undefined;
    }
  };

  /**
   * Memory store of one session, or `undefined` when it cannot be resolved.
   *
   * @param {any} session
   */
  const storeOfSession = (session) => {
    try {
      return writeSource(contextOfSession(session), 'session').store;
    } catch {
      return undefined;
    }
  };

  /**
   * Shared-layer store, or `undefined` when this profile has no shared layer.
   *
   * @param {any} session
   */
  const sharedStoreOfSession = (session) => {
    try {
      const context = contextOfSession(session);
      return context ? context.scopes.sharedStore() : undefined;
    } catch {
      return undefined;
    }
  };

  /**
   * Compact "related memory" lines for a mid-task reset brief.
   *
   * Clearing mid-task must not mean forgetting the project: what leaves is the
   * raw step-by-step transcript, not the facts. Knowledge that matches the
   * running request is restated in the brief inside a small budget, so the
   * model continues with the same rules and constraints instead of rediscovering
   * them (or inventing them).
   *
   * @param {any} store
   * @param {any} sharedStore
   * @param {any} query
   * @returns {string} `- line` rows, or `''` when nothing matches
   */
  const relatedMemoryLines = (store, sharedStore, query) => {
    const text = String(query ?? '').trim();
    if (text === '') return '';
    const lines = [];
    let used = 0;
    const seen = new Set();
    for (const candidate of [store, sharedStore]) {
      if (!candidate || typeof candidate.search !== 'function') continue;
      let hits;
      try {
        hits = candidate.search(text, {
          topK: RESET_RELATED_CANDIDATES,
          detail: 'summary',
          mode: 'hybrid',
          // Inheritance is about subject matter, not freshness: with the
          // recency channels on, any brand-new note from another project could
          // enter the next window just because it was written recently.
          recencyWeight: 0,
          recencyGapFill: 0,
        }) ?? [];
      } catch {
        continue;
      }
      for (const hit of hits) {
        // These lines are restated in the brief as background the model may
        // lean on, so inherit only user-confirmed facts. A model-written entry
        // is still a claim; a hit kept purely by proximity (`recency_only`)
        // matched no term at all. Either one read as "related memory" is the
        // quality drift a long conversation shows: facts from elsewhere.
        if (hit?.recency_only === true || hit?.verified !== true) continue;
        // A verified fact from the same broad topic is still noise in a
        // mid-task reset brief when it barely overlaps the running request.
        if (!isStrongContentCoverage(contentCoverageOf(text, hit))) continue;
        const body = String(hit?.text ?? '').replace(/\s+/g, ' ').trim();
        if (body === '' || seen.has(body)) continue;
        seen.add(body);
        const line = `- ${clip(body, 220)}`;
        if (used + line.length > RESET_RELATED_CHARS) break;
        lines.push(line);
        used += line.length + 1;
        if (lines.length >= RESET_RELATED_LIMIT) break;
      }
      if (lines.length >= RESET_RELATED_LIMIT) break;
    }
    return lines.join('\n');
  };

  return {
    currentModelOf,
    contextWindowOverride,
    contextPressureOf,
    titleOfSession,
    rememberConversation,
    contextOfSession,
    storeOfSession,
    sharedStoreOfSession,
    relatedMemoryLines,
  };
}
