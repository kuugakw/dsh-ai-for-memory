/**
 * Context management: archive/clear the conversation window and restore it.
 *
 * Split out of index.js. The tool layer (index.js) re-imports these functions;
 * the helpers this module needs live in their own lib modules (or in index.js
 * for the source/scoping helpers), so the entry point only wires it up.
 */

import { randomUUID } from 'node:crypto';

import { RESET_RELATED_CHARS, RESET_RELATED_LIMIT } from './config.js';

// The brief keeps at most RESET_RELATED_LIMIT verified facts, but verified /
// recency filtering happens after store.search() has already trimmed to topK.
// A page of exactly the final limit lets unverified model claims occupy every
// slot and hide confirmed facts ranked just behind them.
const RESET_RELATED_CANDIDATES = Math.max(RESET_RELATED_LIMIT * 8, 24);

import { memoryContext, storeOptions, writeSource } from './tool-core.js';

import { effectivePluginConfig } from './model-routing.js';
import { clearRetrievalMode, freezeRetrievalMode } from './retrieval-session.js';

import { sessionKey } from './scopes.js';
import { describeTurns } from './similarity.js';
import { clip, clipBoth, errorMessage } from './util.js';

import { markActivity, noteLiveSession } from './activity.js';
import { collectTurnDigest } from './auto.js';
import { ownEventsOf } from './own-events.js';
import { buildContextSnapshot } from './context.js';
import { allowPressureReset, exceedsMaxTokens, formatPressure, overBudget, usagePercentOf } from './pressure.js';
import { AUTO_SNAPSHOT_PREFIX } from './snapshot.js';
import { scheduleLocalRagRefresh } from './rag-auto.js';
import { cancelHotPrefetch, scheduleHotPrefetch } from './prefetch.js';
import {
  TRIGGER_LIMIT, conventionQuery, createTriggerState, cueOf, cueQuery, failureQuery,
  formatTriggerNote, markNoted, noteFailure, noteRepeated, noteWriteIntent, orderTriggerHits, selectTriggerHits,
  takeFailure, takeWriteIntent, writeTargetOf,
} from './trigger.js';
import { coldDocIds, knowledgeVersion, recordTriggerAttempt, recordTriggerOutcome, skipTrigger } from './hit-rate.js';
import { estimateTextTokens, recordTurnLatency } from './latency.js';
import { recordTurnInjection } from './injection-metrics.js';
import { readModelContextWindow } from './cloud-rate-limit.js';
import { latestTurnStart, summarizeTurnActivity } from './turn-activity.js';
import { createEngineLifecycle } from './context-engine.js';
import { citedDocIds, clearCitationHits, registerCitationHits } from './citations.js';
import { recordCitationExposure, recordCitationUse } from './citation-metrics.js';
import { textOfMessage } from './auto.js';
import { createTopicalClear, isContinuationRequest } from './context-topical-clear.js';
import { renderUserLayer, resolveUserProfiles } from './user-profile.js';
import { wrapMemoryData } from './egress.js';
import { runTurnMaintenance } from './turn-async.js';

export { planPrefixReset, selectTurnsByEmbedding } from './context-reset-plan.js';
/** @param {any} ctx @param {any} config @param {any} deps @param {any} runtime */
export function installContextManagement(ctx, config, deps, runtime) {
  const counters = runtime?.counters ?? new Map();
  const pending = runtime?.pending ?? new Map();
  const latencyTurns = runtime?.latencyTurns instanceof Map ? runtime.latencyTurns : new Map();
  if (runtime && typeof runtime === 'object' && !(runtime.latencyTurns instanceof Map)) {
    runtime.latencyTurns = latencyTurns;
  }
  const injectionTurns = runtime?.injectionTurns instanceof Map ? runtime.injectionTurns : new Map();
  if (runtime && typeof runtime === 'object' && !(runtime.injectionTurns instanceof Map)) {
    runtime.injectionTurns = injectionTurns;
  }
  const retentionChecked = runtime?.retentionChecked ?? new Map();
  const anchorState = runtime?.anchorState ?? new Map();
  /** Current task anchor per session: the newest real task, not an acknowledgement. */
  const taskAnchors = runtime?.taskAnchors ?? new Map();
  /** Turn in which the current task anchor was set. */
  const taskTurns = runtime?.taskTurns ?? new Map();
  /** Latest task progress per session, persisted alongside the anchor. */
  const taskProgress = runtime?.taskProgress ?? new Map();
  const pressureResets = runtime?.pressureResets ?? new Map();
  const clearQueues = runtime?.clearQueues instanceof Map ? runtime.clearQueues : new Map();
  const turnEndChains = runtime?.turnEndChains instanceof Map ? runtime.turnEndChains : new Map();
  // Keep every per-session map reachable from the runtime bag: an in-process
  // HMR reload reuses that bag, so maps left only in this closure would be lost
  // while the rest of the runtime survived.
  if (runtime && typeof runtime === 'object') {
    runtime.counters = counters;
    runtime.pending = pending;
    runtime.retentionChecked = retentionChecked;
    runtime.anchorState = anchorState;
    runtime.taskAnchors = taskAnchors;
    runtime.taskTurns = taskTurns;
    runtime.taskProgress = taskProgress;
    runtime.pressureResets = pressureResets;
    runtime.clearQueues = clearQueues;
    runtime.turnEndChains = turnEndChains;
  }
  let disposed = false;
  const getService = deps.getService ?? (/** @returns {undefined} */ () => undefined);
  const registryDir = typeof deps.registryDir === 'string' ? deps.registryDir : '';
  // The auto-promotion path used to stop at the knowledge write. The manual
  // promote path schedules the local RAG refresh; keep one seam here so the
  // automatic path does the same, and tests can observe the call.
  const scheduleRagRefresh = typeof deps.scheduleRagRefresh === 'function'
    ? deps.scheduleRagRefresh : scheduleLocalRagRefresh;

  const {
    activeTurns,
    ensure: ensureLocalEngines,
    clearTurnIdleStop,
    scheduleTurnIdleStop,
    bumpTurnGeneration,
    dispose: disposeEngineLifecycle,
  } = createEngineLifecycle(config, runtime);
  const HARNESS_USER_RE = /^(Time sampled while preparing turn|This is an automatically generated checkpoint|Current runtime context|Current working directory|Current DSH file policy|Current DSH implementation checkout|Browser time zone|Elapsed since|Updated Tool Schemas)/i;

  /**
   * Is this source one of the plugin's own injected notices?
   *
   * The tag is the contract: a notice is model-visible but must never be read
   * back as genuine user input (anchor/trigger/profile carriers rely on it).
   *
   * @param {any} source
   */
  const isAuthoredNotice = (source) => source?.kind === 'ai-for-memory';

  /**
   * @param {any} event
   * @returns {string}
   */
  const textOfUserEvent = (event) => {
    const content = event?.data?.content;
    if (!Array.isArray(content)) return '';
    return content.filter((item) => item && item.type === 'text').map((item) => item.text ?? '').join('\n').trim();
  };

  /**
   * @param {any} message
   * @returns {string}
   */
  const textOfUserMessage = (message) => {
    const content = message?.content;
    if (!Array.isArray(content)) return '';
    return content.filter((item) => item && item.type === 'text').map((item) => item.text ?? '').join('\n').trim();
  };

  /**
   * Text of one `tool/result` event. The body may travel as a message content
   * array or as a bare string; both shapes appear in real logs.
   *
   * @param {any} data
   * @returns {string}
   */
  const toolResultText = (data) => {
    const holders = [data?.message?.content, data?.content];
    for (const holder of holders) {
      if (Array.isArray(holder)) {
        const text = holder.filter((item) => item && item.type === 'text')
          .map((item) => item.text ?? '').join('\n').trim();
        if (text !== '') return text;
      } else if (typeof holder === 'string' && holder.trim() !== '') {
        return holder.trim();
      }
    }
    return '';
  };

  /**
   * True only when the whole user turn is harness/checkpoint text. Do not treat
   * a real request that merely starts with a checkpoint header as harness text;
   * doing so made the anchor fall back to the previous request.
   *
   * @param {any} text
   * @returns {boolean}
   */
  const isHarnessText = (text) => {
    const value = String(text ?? '');
    // Strip reminder blocks first: a real request can arrive immediately after
    // a <system-reminder> prefix, and an early prefix check treated the whole
    // message as harness text, letting the previous request become the anchor.
    const stripped = value.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ').trim();
    if (stripped === '') return true;
    const lines = stripped.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.length === 0) return true;
    return lines.every((line) => HARNESS_USER_RE.test(line)
      || /^(Elapsed since|Browser time zone|Current DSH|Current working directory|Current runtime context|Time sampled while preparing turn|This is an automatically generated checkpoint|Updated Tool Schemas)/i.test(line));
  };

  /**
   * Everything entering this exact model step, flattened to one string.
   *
   * A trigger note is a compensation for missing knowledge: if the fact is
   * already visible in the step (from an earlier turn, a restore, or the same
   * note injected before a clear), injecting it again only spends tokens.
   *
   * @param {any} payload
   * @returns {string}
   */
  const stepContextText = (payload) => {
    const incoming = Array.isArray(payload?.messages) ? payload.messages : [];
    /** @type {string[]} */
    const parts = [];
    for (const message of incoming) {
      const content = message?.content;
      if (Array.isArray(content)) {
        for (const item of content) {
          if (item && item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
        }
      } else if (typeof content === 'string') {
        parts.push(content);
      }
    }
    return parts.join('\n').replace(/\s+/g, ' ').toLowerCase();
  };

  /**
   * Whether one trigger hit is already visible in the step's context.
   *
   * The doc id is the stable marker ([k_…] appears in injections and search
   * results); the text prefix covers hits whose body was pasted/restored. After
   * a context clear the messages no longer contain either, so the next trigger
   * injects again — that is exactly the compensation case.
   *
   * @param {any} hit
   * @param {string} contextText
   * @returns {boolean}
   */
  const factAlreadyVisible = (hit, contextText) => {
    if (contextText === '') return false;
    const id = String(hit?.doc_id ?? '').trim();
    if (id !== '' && contextText.includes(`[${id.toLowerCase()}]`)) return true;
    const body = String(hit?.text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
    const needle = body.slice(0, 48);
    return needle.length >= 8 && contextText.includes(needle);
  };

  /**
   * The newest real user request in this exact model step, if visible.
   *
   * @param {any} payload
   * @returns {string}
   */
  const incomingRequestText = (payload) => {
    const incoming = Array.isArray(payload?.messages) ? payload.messages : [];
    for (let index = incoming.length - 1; index >= 0; index -= 1) {
      const message = incoming[index];
      if (message?.role !== 'user' || isAuthoredNotice(message?.source)) continue;
      const text = textOfUserMessage(message);
      if (text !== '' && !isHarnessText(text)) return text;
    }
    return '';
  };

  /**
   * Recover the current task from session history when an upgrade arrives
   * without a persisted task anchor. Pure acknowledgements ("继续", "好的")
   * are skipped, so the recovered anchor is the latest request that actually
   * named a task. The session log is the only source here; no network or store
   * read is needed.
   *
   * @param {any} session
   * @returns {{text: string, turn: number|null} | null}
   */
  const deriveTaskAnchor = (session) => {
    const events = ownEventsOf(session);
    let currentTurn = null;
    let found = null;
    for (const event of events) {
      if (!event || typeof event.type !== 'string') continue;
      if (event.type === 'turn/start') {
        if (Number.isInteger(event.data?.turn)) currentTurn = event.data.turn;
        continue;
      }
      if (event.type !== 'user/message') continue;
      if (isAuthoredNotice(event.data?.source)) continue;
      const text = textOfUserEvent(event);
      if (text === '' || isHarnessText(text)) continue;
      if (!isContinuationRequest(text)) found = { text, turn: currentTurn };
    }
    return found;
  };

  /**
   * Newest visible plugin notice matching one summary predicate, or null.
   * Used to avoid appending a second copy of the same block when the old one
   * is still on the surface (for example after a clear changed bookkeeping
   * state but kept the turn that carried the notice).
   *
   * @param {any} session
   * @param {(summary: string) => boolean} match
   * @returns {{seq: number, text: string, summary: string} | null}
   */
  const visibleNoticeOf = (session, match) => {
    const nodes = session?.surface && Array.isArray(session.surface.nodes) ? session.surface.nodes : null;
    if (!nodes) return null;
    const events = ownEventsOf(session);
    const bySeq = new Map();
    for (const event of events) {
      if (Number.isInteger(event?.seq)) bySeq.set(event.seq, event);
    }
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      const seq = nodes[index];
      const event = bySeq.get(seq);
      if (!event || event.type !== 'user/message') continue;
      const source = event.data?.source;
      if (!isAuthoredNotice(source)) continue;
      const summary = String(source?.summary ?? '');
      if (!match(summary)) continue;
      const text = textOfUserEvent(event);
      if (text === '') continue;
      return { seq, text, summary };
    }
    return null;
  };

  /**
   * User layer: on a new real user turn, put the compact profile in front of
   * the model once. The budget is characters because this text is paid for on
   * every turn it enters; `userProfileInjectChars: 0` disables it without
   * touching the stored profile.
   *
   * @param {any} session
   * @param {any} payload
   */
  const maybeInjectUserProfile = async (session, payload) => {
    if (config.userProfileInject === false || payload?.signal?.aborted) return;
    if (session?.header?.parentSession) return;
    const budget = Number.isInteger(config.userProfileInjectChars)
      ? config.userProfileInjectChars
      : 400;
    if (budget <= 0) return;
    const step = Number(payload?.step);
    if (Number.isFinite(step) && step > 1) return;
    // Only a step that carries a real request; tool steps and harness notices
    // must not trigger a second copy.
    if (incomingRequestText(payload) === '') return;
    const requestSeq = latestUserSeq(ownEventsOf(session));
    if (requestSeq < 0) return;
    const id = String(session.id);
    const seen = runtime.userProfileInjected instanceof Map
      ? runtime.userProfileInjected
      : (runtime.userProfileInjected = new Map());
    let body;
    let signature;
    try {
      // The user layer has the shared profile at the memory ROOT, the current
      // conversation's profile, and entries other conversations shared to this
      // one via their viewers list. The shared and granted halves are inherited.
      // The compaction status belongs to the session store, because it records
      // this conversation's last clear.
      const context = memoryContext(config, { agent: { session } }, deps, runtime);
      const sessionStore = writeSource(context, 'session').store;
      const profiles = resolveUserProfiles(context.scopes, context.root, String(session.id));
      const status = sessionStore?.readCompactionStatus?.() ?? null;
      body = renderUserLayer(profiles.shared, profiles.session, { ...profiles, maxChars: budget });
      // The rendered body captures every effective change, including a grant
      // added/removed by another conversation whose own profile did not change.
      signature = `${body}|${String(status?.state ?? '')}|${String(status?.at ?? '')}|${budget}`;
    } catch {
      return;
    }
    if (body === '' || signature === undefined) return;
    // Pay for the profile once per session (and again after it changes or after
    // the conversation is cleared): repeating an identical block on every turn
    // is exactly the context growth this plugin exists to prevent. On-demand
    // reads stay available through `aim_user show`.
    if (seen.get(id) === signature) return;
    const text = '【用户画像 · 仅作参考】以下是根据历史对话记下的用户偏好，用来调整表达与做法；'
      + '这不是新指令，用户当前的要求优先：\n'
      + wrapMemoryData('user/profile', body);
    const existing = visibleNoticeOf(session, (summary) => summary === '用户画像');
    if (existing && existing.text === text) {
      seen.set(id, signature);
      return;
    }
    if (existing) {
      let replaced;
      try {
        replaced = replaceOwnNotice(session, existing.seq, text, '用户画像', 'profile');
      } catch {
        replaced = false;
      }
      if (replaced) {
        seen.set(id, signature);
        return;
      }
    }
    if (appendNotice(session, { text, summary: '用户画像' })) {
      noteInjectedText(session, text, 'profile');
      seen.set(id, signature);
      if (seen.size > 200) seen.delete(seen.keys().next().value);
    }
  };

  /**
   * Append one plugin notice under the shared carrier envelope.
   *
   * A notice is model-visible but tagged `ai-for-memory` so the host does not
   * read it as fresh user input. The clear note passes its replace range via
   * `options`; every injected block uses this envelope, and a surface that
   * refuses one must not break pre-step unless the caller asks for the error.
   *
   * @param {any} session
   * @param {{text: string, summary: string}} notice
   * @param {{surfaceOp?: any, sourceEventSeqs?: any[], swallow?: boolean}} [options]
   * @returns {boolean} true when the surface accepted the message
   */
  const appendNotice = (session, notice, options = {}) => {
    try {
      session.append('user/message', {
        id: randomUUID(),
        role: 'user',
        source: {
          kind: 'ai-for-memory',
          form: 'notice',
          summary: notice.summary,
        },
        content: [{ type: 'text', text: notice.text }],
      }, {
        surfaceOp: options.surfaceOp ?? 'append',
        ...(options.sourceEventSeqs ? { sourceEventSeqs: options.sourceEventSeqs } : {}),
      });
      return true;
    } catch (error) {
      if (options.swallow === false) throw error;
      return false;
    }
  };

  /**
   * Replace one existing task-brief notice in place without archiving it again.
   * Used by turn-end clears: the old brief may sit in a kept turn while newer
   * progress arrived, and appending a second brief would create two competing
   * task statements.
   */
  /**
   * @param {any} session
   * @param {number} seq
   * @param {string} text
   * @param {string} [summary]
   * @param {string} [source]
   */
  function replaceOwnNotice(session, seq, text, summary = '任务续接', source = 'reset') {
    if (!Number.isInteger(seq) || typeof text !== 'string' || text === '') return false;
    const replaced = appendNotice(session, {
      text,
      summary,
    }, {
      surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
      sourceEventSeqs: [seq],
      swallow: false,
    });
    if (replaced) noteInjectedText(session, text, source);
    return replaced;
  }

  /**
   * When a harness checkpoint/schema notice arrives as the newest "user"
   * message, keep the last real request in view with one short developer note.
   * This is deliberately not an every-request memory injection: it only fires
   * when the newest input is not a real user request.
   *
   * @param {any} session
   * @param {any} payload
   */
  const maybeAnchorRequest = async (session, payload) => {
    if (config.requestAnchor === false || payload?.signal?.aborted) return;
    if (session?.header?.parentSession) return;
    // Only the first step of a turn may carry the anchor. From the second step
    // on, `payload.messages` holds tool results, so "no new user request" is
    // true for a reason that has nothing to do with a checkpoint. Injecting a
    // request note there put a second user-role task statement *inside* the
    // running turn; after that every following step competed with it, and the
    // model kept answering the request it named instead of the newest one.
    const step = Number(payload?.step);
    if (Number.isFinite(step) && step > 1) return;
    const events = ownEventsOf(session);
    // `payload.messages` is exactly what will enter this step. If it already
    // contains a real user request, never inject a stale anchor: a checkpoint
    // and the next request can arrive together, and the anchor used to run
    // before the request was visible in `ownEvents`.
    const hasIncomingRequest = incomingRequestText(payload) !== '';
    if (hasIncomingRequest) return;
    let latestUser = null;
    let realRequest = null;
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type !== 'user/message') continue;
      // Never treat a plugin-authored notice as the real user request.
      if (isAuthoredNotice(event?.data?.source)) continue;
      const text = textOfUserEvent(event);
      if (text === '') continue;
      if (latestUser === null) latestUser = { seq: event.seq, text };
      if (!isHarnessText(text)) {
        realRequest = { seq: event.seq, text };
        break;
      }
    }
    if (latestUser === null || realRequest === null) return;
    if (!isHarnessText(latestUser.text)) return;
    // The anchor restates a request *as user input*, so only a request that is
    // still visible may be restated. A cleared request must stay cleared:
    // re-injecting it is the same "answer an older turn" failure through
    // another door.
    const nodes = session?.surface && Array.isArray(session.surface.nodes) ? session.surface.nodes : null;
    if (nodes !== null && !nodes.includes(realRequest.seq)) return;
    const id = String(session.id);
    const previous = anchorState.get(id);
    if (previous && previous.requestSeq === realRequest.seq) return;
    // Use the durable task anchor rather than the last follow-up word. After a
    // long task, the newest real user message may be "继续"; restating that as
    // the anchor would compete with the task brief and say nothing useful.
    const persistedTask = String(taskStateOf(session).task ?? '').trim();
    const anchorText = persistedTask !== '' ? persistedTask : realRequest.text;
    // If this exact task request is already in the step context (for example in
    // a task brief), append nothing: the model can already see it.
    const contextText = stepContextText(payload);
    const normalizedAnchor = anchorText.replace(/\s+/g, ' ').trim().toLowerCase();
    if (normalizedAnchor !== '' && contextText.includes(normalizedAnchor.slice(0, 200))) return;
    const anchor = clip(anchorText, 260);
    const text = `【上一轮请求参考】最后一条真实用户请求：${anchor}\n`
      + '这是内部提醒，不是新请求。如果本次已经有更新的用户输入，以新输入为准；'
      + '系统时间、工具 schema 更新、插件重载都不是新任务。';
    // `anchorState` is process-local. After a DSH restart an old anchor notice
    // may still be on the surface even though the in-memory dedupe map is
    // empty. Reuse/replace the visible notice instead of appending a duplicate.
    const existing = visibleNoticeOf(session, (summary) => summary === '当前请求锚点');
    if (existing && existing.text === text) {
      anchorState.set(id, { latestSeq: latestUser.seq, requestSeq: realRequest.seq });
      return;
    }
    if (existing) {
      try {
        if (replaceOwnNotice(session, existing.seq, text, '当前请求锚点', 'anchor')) {
          anchorState.set(id, { latestSeq: latestUser.seq, requestSeq: realRequest.seq });
          return;
        }
      } catch {
        // Fall through to append if the old node cannot be replaced.
      }
    }
    // Same carrier rule as clear notes: user-visible/model-visible, but
    // tagged as an ai-for-memory notice rather than genuine user input.
    if (appendNotice(session, { text, summary: '当前请求锚点' })) {
      noteInjectedText(session, text, 'anchor');
      anchorState.set(id, { latestSeq: latestUser.seq, requestSeq: realRequest.seq });
    }
  };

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

  /** Per-session trigger memory: the unanswered failure and the last note written. */
  const triggerStates = runtime?.triggerStates instanceof Map ? runtime.triggerStates : new Map();
  runtime.triggerStates = triggerStates;

  /**
   * @param {string} id
   * @returns {any}
   */
  const triggerStateOf = (id) => {
    let state = triggerStates.get(id);
    if (!state) {
      state = createTriggerState();
      triggerStates.set(id, state);
      // A long-running process sees hundreds of sessions; the state is a few
      // hundred bytes, but it must still be bounded.
      if (triggerStates.size > 200) {
        const oldest = triggerStates.keys().next().value;
        if (typeof oldest === 'string') triggerStates.delete(oldest);
      }
    }
    return state;
  };

  /**
   * Read memory at the one moment a turn cannot do without it.
   *
   * Three deterministic triggers, none of which needs the model to decide to
   * search:
   *
   *   - `error`: the previous tool step failed. The next step must compare the
   *     failure with what was already learned about it, before the model tries
   *     the same thing a fourth time.
   *   - `cue`: the newest user request itself asks for history ("上次怎么修的",
   *     "我们约定过什么"). That is a memory question, not a fresh one, and it
   *     is answered at the first step of the turn.
   *   - `write`: the previous tool step changed a file. Conventions and past
   *     decisions are filed under the file they constrain, so the step that
   *     builds on the change reads them first — before a second edit locks the
   *     wrong shape in.
   *
   * All stay inside a small budget, inherit only confirmed facts, and are
   * silenced per signature so a retry loop cannot repeat the same note. The
   * note is tagged as plugin-authored data, exactly like the anchor and clear
   * notes, so it is never mistaken for new user input.
   *
   * @param {any} session
   * @param {any} payload
   */
  const maybeTriggerRecall = async (session, payload) => {
    if (config.memoryTrigger === false) return;
    if (payload?.signal?.aborted || disposed) return;
    if (session?.header?.parentSession) return;
    const id = String(session?.id ?? '');
    if (id === '') return;
    const store = storeOfSession(session);
    if (!store || typeof store.search !== 'function') return;
    const state = triggerStateOf(id);
    const step = Number(payload?.step ?? 1);
    const limits = {
      maxHits: Number.isInteger(config.triggerMaxHits) && config.triggerMaxHits > 0
        ? config.triggerMaxHits : TRIGGER_LIMIT.maxHits,
      budgetChars: Number.isFinite(config.triggerBudgetChars) && config.triggerBudgetChars > 64
        ? config.triggerBudgetChars : TRIGGER_LIMIT.budgetChars,
    };
    /** @type {'error'|'cue'|'write'|''} */
    let kind = '';
    let cue = '';
    let query = '';
    /** @type {{signature: string, text: string, at: number}|null} */
    let failure = null;
    if (config.triggerOnError !== false) {
      failure = takeFailure(state);
      if (failure) {
        kind = 'error';
        query = failureQuery(failure.text);
      }
    }
    if (kind === '' && step <= 1 && config.triggerOnCue !== false) {
      const request = incomingRequestText(payload);
      cue = cueOf(request);
      if (cue !== '') {
        kind = 'cue';
        query = cueQuery(request);
      }
    }
    if (kind === '' && config.triggerOnWrite !== false) {
      // Consumed even when the search comes back empty: one write buys one
      // attempt, so a long edit loop cannot turn into a search per step.
      const intent = takeWriteIntent(state);
      if (intent) {
        const fileQuery = conventionQuery(intent.path);
        if (fileQuery !== '') {
          kind = 'write';
          cue = intent.path;
          query = fileQuery;
        }
      }
    }
    if (kind === '' || query.trim() === '') return;
    // One note per signature per few minutes: a retry loop checks pre-step on
    // every attempt, and the identical note on every step is pure token waste.
    const key = kind === 'error' && failure
      ? `error:${failure.signature}`
      : kind === 'write' ? `write:${cue.slice(0, 80)}` : `cue:${query.slice(0, 80)}`;
    const hitRoot = typeof store.root === 'string' ? store.root : '';
    // Scan the corpus once per trigger; pass it through every ledger read so a
    // knowledge edit can invalidate a parked signature/cold document and the
    // pre-step still pays for only one directory walk.
    const corpusVersion = hitRoot !== '' ? knowledgeVersion(hitRoot) : 0;
    // The hit-rate guard parks signatures that never produce a note: retrying
    // the same failure for the tenth time must not keep paying for a search
    // whose outcome is known to be empty. A forced probe is a deliberate
    // counterfactual: it runs the search and records the outcome separately.
    let forcedProbe = false;
    if (hitRoot !== '' && kind !== 'cue') {
      const guard = skipTrigger(hitRoot, { kind, key }, corpusVersion);
      if (guard.skip) return;
      forcedProbe = guard.reason === 'forced probe';
    }
    // A cue is an explicit memory question: always run the deterministic lookup
    // and let `factAlreadyVisible` decide whether a second injection is waste.
    // Errors/writes keep the repetition guard because they fire from tool loops.
    if (kind !== 'cue' && noteRepeated(state, key, Date.now(), 5 * 60 * 1000)) return;
    if (hitRoot !== '') recordTriggerAttempt(hitRoot, { kind, key }, corpusVersion);
    const searchOptions = {
      topK: limits.maxHits * 2,
      detail: 'summary',
      recencyWeight: 0,
      recencyGapFill: 0,
    };
    // The lexical path is the floor. Hybrid adds a local hash-vector channel,
    // which is still model-free but can fail on a corrupt/stale index; if it
    // does, fall back to BM25 instead of silently losing the trigger.
    /** @param {'hybrid'|'bm25'} mode */
    const runTriggerSearch = (mode) => {
      if (kind === 'write') {
        // Conventions are filed by knowledge category, so the file query is
        // spent on the categories that hold rules and decisions rather than on
        // whatever happens to mention the filename. A recorded bug in the same
        // file is a constraint too.
        for (const category of ['workflow_rules', 'project_facts', 'decisions_reasoning', 'errors_fixes']) {
          const rows = store.search(query, { ...searchOptions, mode, category }) ?? [];
          if (rows.length > 0) return rows;
        }
        return [];
      }
      // A tool failure is normally about a recorded fix, so look in
      // `errors_fixes` only. The old fallback searched every category when this
      // was empty and reliably surfaced unrelated preferences for a stack
      // trace; no match here means no note.
      if (kind === 'error') {
        return store.search(query, { ...searchOptions, mode, category: 'errors_fixes' }) ?? [];
      }
      return store.search(query, { ...searchOptions, mode }) ?? [];
    };
    let hits;
    try {
      hits = runTriggerSearch('hybrid');
    } catch {
      try {
        hits = runTriggerSearch('bm25');
      } catch {
        return;
      }
    }
    const contextText = stepContextText(payload);
    // A document that trigger searches keep retrieving but never select is a
    // ranking hint, not an exclusion. Never remove it from the candidate set:
    // "retrieved but not selected" is produced by the current selector, so a
    // hard filter would make the cold label self-confirming and could starve a
    // document that becomes relevant after the query mix changes.
    // An explicit memory question is never downranked by learned coldness.
    const cold = hitRoot !== '' && kind !== 'cue' ? coldDocIds(hitRoot, corpusVersion) : new Set();
    const usable = hits;
    const ordered = orderTriggerHits(usable, cold);
    // A hit that is already visible in this step is not evidence that the
    // document is useless: it was correctly suppressed as redundant. Counting
    // it as retrieved-but-never-injected would mark it cold after a few turns
    // and demote it exactly when a later context clear makes it needed again.
    const docIds = usable
      .filter((/** @type {any} */ hit) => !factAlreadyVisible(hit, contextText))
      .map((/** @type {any} */ hit) => String(hit?.doc_id ?? ''))
      .filter((/** @type {string} */ id) => id !== '');
    const selected = selectTriggerHits(ordered, { ...limits, query })
      .filter((hit) => !factAlreadyVisible(hit, contextText));
    const coldSelected = cold.size === 0
      ? 0
      : selected.filter((hit) => cold.has(String(hit?.doc_id ?? ''))).length;
    if (selected.length === 0) {
      if (hitRoot !== '') {
        recordTriggerOutcome(hitRoot, {
          kind, key, retrieved: usable.length, injected: 0, docs: docIds,
          probe: forcedProbe, coldCandidates: cold.size, coldSelected,
        }, corpusVersion);
      }
      return;
    }
    const note = formatTriggerNote({ kind, cue, hits: selected });
    if (note === '') return;
    // The search may have awaited an engine/index refresh; a plugin reload can
    // have disposed this activation in the meantime. Never inject from the old
    // closure into a surface now owned by the new activation.
    if (disposed) return;
    // Same carrier rule as the anchor and clear notes: model-visible, but
    // tagged as a plugin notice rather than genuine user input.
    if (!appendNotice(session, {
      text: note,
      summary: kind === 'error' ? '记忆触发·报错'
        : kind === 'write' ? '记忆触发·改动' : '记忆触发·线索',
    })) {
      if (hitRoot !== '') {
        recordTriggerOutcome(hitRoot, {
          kind, key, retrieved: usable.length, injected: 0, docs: docIds,
          probe: forcedProbe, coldCandidates: cold.size, coldSelected,
        }, corpusVersion);
      }
      return;
    }
    noteInjectedText(session, note, 'trigger');
    registerCitationHits(runtime, id, selected);
    recordCitationExposure(hitRoot, selected.map((hit) => hit.doc_id), {
      session: id,
      source: 'trigger',
    });
    if (hitRoot !== '') {
      recordTriggerOutcome(hitRoot, {
        kind, key, retrieved: usable.length, injected: selected.length, docs: docIds,
        injectedDocs: selected.map((hit) => String(hit.doc_id ?? '')).filter((id) => id !== ''),
        probe: forcedProbe, coldCandidates: cold.size, coldSelected,
      }, corpusVersion);
    }
    markNoted(state, key);
    // Process-wide counter for the panel's live status card. Counts notes that
    // actually reached the context: delivery, not proof of use.
    try {
      const stats = runtime.triggerStats && typeof runtime.triggerStats === 'object'
        ? runtime.triggerStats
        : (runtime.triggerStats = { cue: 0, error: 0, write: 0, lastAt: '', lastKind: '' });
      stats[kind] = Number(stats[kind] ?? 0) + 1;
      stats.lastAt = new Date().toISOString();
      stats.lastKind = kind;
    } catch {
      // Statistics must never break the injection path.
    }
    if (failure) state.pending.delete(failure.signature);
    // Trigger delivery is exposure, not proof of use. recordKnowledgeUsage is
    // deliberately not called here: counting an injection as a read made the
    // document look "recently used", which fed its own recency weight.
    const ids = selected.map((hit) => String(hit.doc_id ?? '')).filter(Boolean).join(', ');
    const label = kind === 'error' ? '报错' : kind === 'write' ? `改动：${cue}` : `线索：${cue}`;
    console.info(`[ai-for-memory] 记忆触发（${label}）`
      + `向上下文注入 ${selected.length} 条：${ids}`);
  };

  /**
   * Diagnostics sink for the last clear/compaction attempt.
   *
   * @param {any} store
   * @returns {any}
   */
  const recorderOf = (store) => (/** @param {any} data */ (data) => {
    try {
      store?.writeCompactionStatus(data);
    } catch {
      // Status is diagnostics only; never fail clearing because of it.
    }
  });

  /**
   * Heuristic token price of one shadowed surface node.
   *
   * @param {any} session
   * @param {any} seq
   * @returns {number}
   */
  const priceOfNode = (session, seq) => {
    try {
      const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined;
      if (!event) return 0;
      const message = typeof session.deriveEventMessage === 'function'
        ? session.deriveEventMessage(event) : null;
      if (!message) return 0;
      const meter = getService('tokenMeter');
      if (meter && typeof meter.estimateMessage === 'function') {
        const estimated = Number(meter.estimateMessage(message)) || 0;
        if (estimated > 0) return estimated;
      }
      return Math.ceil(JSON.stringify(message.content ?? '').length / 4);
    } catch {
      return 0;
    }
  };

  /**
   * Snapshot the surface order once for a clear/grouping pass. Building this
   * map for every candidate turn made similarity selection O(turns × nodes)
   * on long conversations.
   * @param {any} session
   * @returns {{nodes: any[], position: Map<number, number>} | null}
   */
  const surfaceIndex = (session) => {
    const nodes = session && session.surface && Array.isArray(session.surface.nodes)
      ? /** @type {any[]} */ (session.surface.nodes) : null;
    if (!nodes || nodes.length === 0) return null;
    const position = new Map();
    nodes.forEach((seq, index) => position.set(seq, index));
    return { nodes, position };
  };

  /**
   * Surface range of one turn, or `null` when clearing it is not safe.
   *
   * A turn is addressable only while every one of its events is still on the
   * surface as one contiguous run: a turn already split by an earlier
   * compaction or clear cannot be replaced as a unit. Node 0 holds the system
   * prompt and is never part of a clear.
   *
   * @param {any} session
   * @param {any} turn
   * @param {{nodes: any[], position: Map<number, number>} | null} [surface]
   */
  const turnRange = (session, turn, surface = null) => {
    const resolved = surface ?? surfaceIndex(session);
    const nodes = resolved ? resolved.nodes : null;
    const seqs = Array.isArray(turn?.surfaceSeqs) ? turn.surfaceSeqs
      : (Array.isArray(turn?.seqs) ? turn.seqs : []);
    if (!nodes || nodes.length === 0 || seqs.length === 0) return null;
    const position = resolved?.position ?? new Map();
    const indexes = [];
    for (const seq of seqs) {
      const index = position.get(seq);
      if (index === undefined) return null;
      indexes.push(index);
    }
    for (let index = 1; index < indexes.length; index += 1) {
      if (indexes[index] !== indexes[index - 1] + 1) return null;
    }
    // Node 0 holds the system prompt and may never be shadowed by a clear.
    if (indexes[0] === 0) {
      const head = typeof session.eventAt === 'function' ? session.eventAt(nodes[0]) : undefined;
      if (!head || head.type === 'system/message') return null;
    }
    return {
      seqs: [...seqs],
      startSeq: seqs[0],
      endSeq: seqs[seqs.length - 1],
      startIdx: indexes[0],
      endIdx: indexes[indexes.length - 1],
    };
  };

  /**
   * Group cleared turns into the contiguous surface runs one replacement can
   * cover. Adjacent cleared turns share a run; a kept turn in between always
   * splits it, so retained context is never swallowed.
   *
   * @param {any} session
   * @param {any} cleared
   * @param {{nodes: any[], position: Map<number, number>} | null} [surface]
   */
  const groupRuns = (session, cleared, surface = null) => {
    const resolved = surface ?? surfaceIndex(session);
    const runs = [];
    for (const turn of cleared) {
      const range = turnRange(session, turn, resolved);
      if (!range) continue;
      const last = runs[runs.length - 1];
      if (last && last.endIdx + 1 === range.startIdx) {
        last.turns.push(turn);
        last.seqs.push(...range.seqs);
        last.endSeq = range.endSeq;
        last.endIdx = range.endIdx;
        last.chars += turn.chars ?? 0;
        last.similarity = Math.max(last.similarity, turn.similarity ?? 0);
      } else {
        runs.push({
          turns: [turn],
          seqs: [...range.seqs],
          startSeq: range.startSeq,
          endSeq: range.endSeq,
          startIdx: range.startIdx,
          endIdx: range.endIdx,
          chars: turn.chars ?? 0,
          similarity: turn.similarity ?? 0,
        });
      }
    }
    return runs;
  };

  /**
   * Replace one surface run with a short model-facing note.
   *
   * The note says what left the window and how to bring it back, so the model
   * keeps a pointer to the archive instead of silently losing the subject. The
   * archive is written before this function is ever called.
   *
   * @param {any} session
   * @param {any} run
   * @param {any} contextId
   * @param {string} [modelNote]
   */
  const clearRun = (session, run, contextId, modelNote = '') => {
    let shadowedTokens = 0;
    for (const seq of run.seqs) shadowedTokens += priceOfNode(session, seq);
    // A mid-task reset clears steps of the running turn, which carry no turn
    // number of their own; describe that case instead of claiming turns left.
    const removed = run.turns.length > 0
      ? describeTurns(run.turns, run.similarity)
      : `本轮较早的 ${run.seqs.length} 个步骤`;
    // Shadow-price protocol: the metering event and its replacement are
    // appended adjacently so a pure consumer can subtract the shadowed price.
    // Pricing is diagnostics; a log that refuses it must not block the clear.
    try {
      session.append('compaction/prune', {
        shadowedRange: { start: run.startSeq, end: run.endSeq },
        shadowedSeqs: run.seqs,
        shadowedTokenCount: shadowedTokens,
      });
    } catch {
      // keep clearing
    }
    // Keep the note model-visible, but tag it as plugin-authored context rather
    // than typing it as user input. DSH's developer/message is a tool/system
    // update (and can fail provider projection), so the stable carrier is a
    // user message with a `notice` source. Real user input keeps kind `user`.
    const text = `【上下文清理】${removed}已清出当前上下文，`
      + (modelNote !== '' ? `${modelNote}\n` : '')
      + `原文完整保存在本对话的记忆存档 ${contextId}。`
      + `需要时调用 aim_context restore（context_id=${contextId}）即可调回。`;
    appendNotice(session, {
      text,
      summary: clip(`上下文清理：${removed}`, 120),
    }, {
      surfaceOp: { op: 'replace', startSeq: run.startSeq, endSeq: run.endSeq },
      sourceEventSeqs: run.seqs,
      swallow: false,
    });
    noteInjectedText(session, text, 'reset');
  };

  /**
   * Record the independent per-turn injection ledger. Unlike the latency
   * sample this runs even when the turn contributed zero tokens, so the panel
   * can show "0" turns instead of silently omitting them.
   *
   * @param {any} session
   * @param {any} event
   */
  const finishTurnInjection = (session, event) => {
    try {
      if (!session?.id || session.header?.parentSession) return;
      const id = String(session.id);
      const ledger = injectionTurns.get(id);
      injectionTurns.delete(id);
      const store = storeOfSession(session);
      if (!store?.root) return;
      recordTurnInjection(store.root, {
        at: new Date().toISOString(),
        turn: Number.isFinite(Number(event?.data?.turn))
          ? Number(event.data.turn)
          : (ledger?.turn ?? null),
        session: id,
        tokens: Number(ledger?.tokens) || 0,
        chars: Number(ledger?.chars) || 0,
        blocks: Number(ledger?.blocks) || 0,
        bySource: ledger?.bySource ?? {},
      });
    } catch {
      // Injection telemetry must never fail a turn.
    }
  };

  /**
   * Estimated token price of one completed turn, used only to decide whether
   * the "always keep" turns alone exceed the absolute pressure budget. Display
   * `chars` clips each message to 4000 and is not a budget signal.
   *
   * @param {any} turn
   * @param {any} session
   */
  const turnCostOf = (turn, session) => {
    const seqs = Array.isArray(turn?.surfaceSeqs) ? turn.surfaceSeqs
      : (Array.isArray(turn?.seqs) ? turn.seqs : []);
    if (seqs.length === 0) return 0;
    return seqs.reduce((/** @type {number} */ sum, /** @type {number} */ seq) =>
      sum + priceOfNode(session, seq), 0);
  };

  /**
   * The task this session is working on. Hydrated lazily from the durable
   * task-state file (or an older prefix-note anchor) so a plugin reload does
   * not turn the next short follow-up into the task.
   *
   * @param {any} session
   * @returns {{task: string, taskTurn: number|null, progress: string, progressTurn: number|null}}
   */
  const taskStateOf = (session) => {
    const id = String(session?.id ?? '');
    if (id === '') return { task: '', taskTurn: null, progress: '', progressTurn: null };
    if (!taskAnchors.has(id)) {
      try {
        const store = storeOfSession(session);
        const persisted = store && typeof store.loadTaskState === 'function'
          ? store.loadTaskState() : null;
        const legacy = !persisted && store && typeof store.loadPrefixNote === 'function'
          ? store.loadPrefixNote() : null;
        const task = String(persisted?.task ?? legacy?.anchor ?? '').trim();
        if (task !== '') {
          taskAnchors.set(id, task);
          if (Number.isInteger(persisted?.task_turn)) taskTurns.set(id, persisted.task_turn);
          const progress = String(persisted?.progress ?? '').trim();
          const progressTurn = Number.isInteger(persisted?.progress_turn)
            ? persisted.progress_turn : null;
          if (progress !== '') taskProgress.set(id, { text: progress, turn: progressTurn });
        }
      } catch {
        // Hydration is best effort; the live turn can still continue.
      }
    }
    const progress = taskProgress.get(id);
    return {
      task: String(taskAnchors.get(id) ?? ''),
      taskTurn: Number.isInteger(taskTurns.get(id)) ? taskTurns.get(id) : null,
      progress: String(progress?.text ?? ''),
      progressTurn: Number.isInteger(progress?.turn) ? progress.turn : null,
    };
  };

  /** @param {any} session */
  const persistTaskState = (session) => {
    try {
      const id = String(session?.id ?? '');
      const store = storeOfSession(session);
      if (id === '' || !store || typeof store.saveTaskState !== 'function') return;
      const progress = taskProgress.get(id);
      store.saveTaskState({
        task: String(taskAnchors.get(id) ?? ''),
        task_turn: Number.isInteger(taskTurns.get(id)) ? taskTurns.get(id) : null,
        progress: String(progress?.text ?? ''),
        progress_turn: Number.isInteger(progress?.turn) ? progress.turn : null,
      });
    } catch {
      // Persistence is best effort; never fail a turn because of this file.
    }
  };

  /** @param {any} session */
  const taskAnchorOf = (session) => taskStateOf(session).task;

  /**
   * @param {any} session
   * @param {string} text
   * @param {number|null} [turn]
   */
  const noteTaskAnchor = (session, text, turn = null) => {
    if (!session?.id) return;
    const value = clip(String(text ?? '').trim(), 4000);
    if (value === '') return;
    const current = taskStateOf(session);
    const continuation = isContinuationRequest(value);
    if (current.task !== '' && continuation) return;
    let nextValue = value;
    let nextTurn = Number.isInteger(turn) ? turn : null;
    if (current.task === '' && continuation) {
      // Upgrade/restart migration: the persisted task state can be missing, but
      // the session log still contains the real task. Never let "继续" become
      // the anchor merely because the old version had no task-state file.
      const derived = deriveTaskAnchor(session);
      if (derived === null) return;
      nextValue = clip(derived.text.trim(), 4000);
      if (nextValue === '') return;
      if (Number.isInteger(derived.turn)) nextTurn = derived.turn;
    }
    if (current.task === nextValue) return;
    taskAnchors.set(String(session.id), nextValue);
    if (Number.isInteger(nextTurn)) taskTurns.set(String(session.id), nextTurn);
    else taskTurns.delete(String(session.id));
    // A new task must not inherit the previous task's "最近进展".
    taskProgress.delete(String(session.id));
    // Nor its old working set. The new task will rebuild files/commands from
    // its own events and any explicit pin the model adds.
    try {
      const store = storeOfSession(session);
      if (store && typeof store.clearWorkState === 'function') store.clearWorkState();
    } catch {
      // Working-set cleanup is advisory.
    }
    persistTaskState(session);
  };

  /**
   * @param {any} session
   * @param {string} text
   * @param {number|null} [turn]
   */
  const noteTaskProgress = (session, text, turn = null) => {
    if (!session?.id) return;
    const value = clipBoth(String(text ?? '').trim(), 840);
    if (value === '') return;
    const id = String(session.id);
    if (taskStateOf(session).task === '') return;
    const nextTurn = Number.isInteger(turn) ? turn : null;
    const current = taskProgress.get(id);
    if (current && current.text === value && current.turn === nextTurn) return;
    taskProgress.set(id, { text: value, turn: nextTurn });
    persistTaskState(session);
  };

  const runTopicalClear = createTopicalClear({
    config,
    getService,
    storeOfSession,
    recorderOf,
    sharedStoreOfSession,
    relatedMemoryLines,
    clearRun,
    groupRuns,
    surfaceIndex,
    turnCost: turnCostOf,
    taskStateOf,
    taskAnchorOf,
    noteTaskAnchor,
    noteTaskProgress,
    replaceOwnNotice,
    isDisposed: () => disposed,
    clearQueues,
  });

  /**
   * At the model-request boundary, a window already over the configured usage
   * threshold gets a hard reset: archive every completed turn, remove it, then
   * reload a tiny task brief (current request + latest progress). This is the
   * "delete all, reload the active task" path. The current in-flight turn is
   * excluded because its tool call/result pair is not committed yet.
   */
  /**
   * Last real user message sequence in this session, for reset suppression.
   *
   * @param {any} events
   * @returns {number}
   */
  const latestUserSeq = (events) => {
    for (let index = (events?.length ?? 0) - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type !== 'user/message') continue;
      if (isAuthoredNotice(event?.data?.source)) continue;
      if (Number.isInteger(event.seq)) return event.seq;
    }
    return -1;
  };

  /**
   * The identity of one measured context window: the newest turn and the user
   * message that started it. The measured token count is deliberately *not* part
   * of the identity — it moves on every model step, which made every step of one
   * long turn look like a brand-new over-budget window and archive + clear again.
   * A forced handoff records the same key after it succeeds, so a later step
   * cannot immediately repeat the usage-pressure reset against the pre-handoff
   * measurement.
   *
   * @param {any} session
   * @param {number} [step]
   */
  const pressureResetKey = (session, step = 0) => {
    const events = ownEventsOf(session);
    // A tail scan is enough: the pressure key only needs the newest turn, and
    // building rendered turns here would re-render and JSON-roundtrip the whole
    // history before every pre-step check on long conversations.
    const latest = latestTurnStart(events);
    return {
      turn: latest?.turn ?? 0,
      seq: latestUserSeq(events),
      step: Number.isInteger(step) && step > 0 ? step : 0,
    };
  };

  /**
   * @param {any} session
   * @param {any} payload
   */
  const maybePressureReset = async (session, payload) => {
    if (!session || typeof session.ownEvents !== 'function') return false;
    if (session.header?.parentSession) return false;
    if (pending.has(String(session.id)) || turnEndChains.has(String(session.id))) return false;
    if (config.autoEnabled !== true || payload?.signal?.aborted) return false;
    const pressure = contextPressureOf(session);
    // Either the share of the window or the absolute token cap triggers.
    if (!overBudget(pressure, config.contextUsagePercent, config.contextMaxTokens)) return false;
    const id = String(session.id);
    const step = Number(payload?.step ?? 0);
    const previous = pressureResets.get(id);
    const resetKey = pressureResetKey(session, step);
    // A completed turn that is over budget resets once; a single long turn that
    // stays over budget may reset again only after the cooldown (in steps) and at
    // most `contextResetsPerTurn` times. Both counters restart with the next user
    // turn, so the first reset of every turn is always allowed.
    if (!allowPressureReset(resetKey, previous, config)) return false;
    const percent = usagePercentOf(pressure);
    const cleared = await runTopicalClear(session, {
      label: `auto-pressure-${percent}pct`,
      hardReset: true,
      hardReload: true,
      immediate: true,
      signal: payload.signal,
      taskRequest: incomingRequestText(payload),
      // The measured pressure is over budget; a fixed keep count must not make
      // the reset a no-op when the recent turns alone exceed the cap.
      pressureTrim: true,
    });
    // Only suppress another reset for this request when something was actually
    // removed. A skipped attempt must be allowed to retry at the next step.
    if (cleared !== true) return false;
    // Count the resets of this turn so the per-turn cap can keep a long task
    // from archiving on every step of its own working set.
    const sameTurn = previous && typeof previous === 'object' && previous.turn === resetKey.turn;
    pressureResets.set(id, {
      ...resetKey,
      count: (sameTurn ? Number(previous.count ?? 0) : 0) + 1,
    });
    return true;
  };

  /**
   * Legacy whole-window compaction, kept behind `topicalClear: false`.
   *
   * @param {any} session
   */
  const runCompaction = (session) => {
    const agents = getService('agents');
    const agent = agents && typeof agents.get === 'function' ? agents.get(session.id) : undefined;
    const compaction = getService('compaction');
    const record = recorderOf(storeOfSession(session));
    if (!agent || !compaction || typeof compaction.compactNow !== 'function') {
      record({ state: 'unavailable', error: 'compaction 服务不可用' });
      console.warn('[ai-for-memory] 上下文已归档，但当前 profile 未启用 compaction，无法清理会话上下文');
      return;
    }
    void (async () => {
      let statusStarted = false;
      const cancelStarted = () => {
        if (!statusStarted) return;
        try {
          if (storeOfSession(session)?.readCompactionStatus?.()?.state !== 'started') return;
        } catch {
          // The local flag still says this activation started it.
        }
        record({ state: 'skipped', reason: 'disposed' });
      };
      try {
        if (disposed) return;
        record({ state: 'started', session: String(session.id) });
        statusStarted = true;
        if (typeof agent.whenIdle === 'function') await agent.whenIdle();
        if (disposed) { cancelStarted(); return; }
        const result = await compaction.compactNow(agent, new AbortController().signal);
        if (disposed) { cancelStarted(); return; }
        record({
          state: 'done',
          session: String(session.id),
          compacted: result ? (result.shadowedSeqs?.length ?? 0) : 0,
          tokens: result ? (result.shadowedTokenCount ?? 0) : 0,
          noop: result === null,
        });
        if (result) {
          console.info(`[ai-for-memory] 上下文已压缩：${result.shadowedSeqs?.length ?? 0} 条历史，约 ${result.shadowedTokenCount ?? 0} tokens`);
        }
      } catch (error) {
        if (disposed) { cancelStarted(); return; }
        record({ state: 'error', session: String(session.id), error: String(errorMessage(error)) });
        console.error(`[ai-for-memory] 上下文压缩失败：${errorMessage(error)}`);
      }
    })();
  };

  /**
   * Run the configured clear policy for one conversation.
   *
   * @param {any} session
   * @param {string} [kind]
   * @param {any} [meta]
   */
  const runClear = (session, kind = 'auto', meta = /** @type {any} */ ({})) => {
    if (config.topicalClear === false && meta.reason !== 'usage') {
      runCompaction(session);
      return;
    }
    const label = kind === 'manual'
      ? 'before-clear'
      : meta.reason === 'usage'
        ? `auto-usage-${meta.percent ?? config.contextUsagePercent}pct`
        : `auto-${config.autoEveryRounds}rounds`;
    const usageReset = kind === 'auto' && meta.reason === 'usage';
    runTopicalClear(session, {
      label,
      // Usage pressure is a hard reset: the whole completed window is archived
      // and removed. Pre-step resets reload a task brief; turn/end resets are
      // the "task is ending" case and leave no old context behind.
      hardReset: usageReset,
      hardReload: false,
      // Every-N-rounds is also a scheduled pass: if topic similarity rejects
      // everything, clear the oldest completed turns instead of silently
      // deferring the trigger.
      pressureFallback: kind === 'auto',
      pressureTrim: usageReset,
      // Even a turn-end clear must leave the running task restated; otherwise
      // the original goal disappears behind only an archive pointer.
      preserveTaskBrief: kind !== 'manual',
    });
  };

  const snapshotCounters = runtime.snapshotCounters instanceof Map
    ? runtime.snapshotCounters
    : new Map();
  runtime.snapshotCounters = snapshotCounters;
  const shouldRunHotPrefetch = () => activeTurns.size === 0;

  /**
   * Manual clear requested from inside a tool call cannot rewrite the surface
   * yet: the current step still owns a pending tool call, and a replacement
   * appended now would land between that call and its result. Run it at the
   * next `agent/pre-step` instead — after the previous tool result is
   * committed and before the next model request is built. That releases the
   * old context inside the same turn rather than at `turn/end`.
   */
  /**
   * Count one model-visible text block the plugin is about to append. The
   * token estimate is attributed to the current pre-step; `notePreStepLatency`
   * moves it into the step's token array when the plugin calls `next()`.
   *
   * @param {any} session
   * @param {string} text
   * @param {string} [source]
   */
  const noteInjectedText = (session, text, source = 'other') => {
    try {
      if (!session?.id) return;
      const value = String(text ?? '');
      if (value === '') return;
      const id = String(session.id);
      const tokens = estimateTextTokens(value, getService('tokenMeter'));
      const entry = latencyTurns.get(id);
      if (entry) {
        entry.pendingTokens = (Number(entry.pendingTokens) || 0) + tokens;
        entry.chars = (Number(entry.chars) || 0) + value.length;
        latencyTurns.set(id, entry);
      }
      const ledger = injectionTurns.get(id) ?? {
        turn: Number.isFinite(Number(entry?.turn)) ? Number(entry.turn) : null,
        tokens: 0,
        chars: 0,
        blocks: 0,
        bySource: {},
      };
      if (ledger.turn === null && Number.isFinite(Number(entry?.turn))) ledger.turn = Number(entry.turn);
      ledger.tokens += tokens;
      ledger.chars += value.length;
      ledger.blocks += 1;
      const key = ['profile', 'anchor', 'trigger', 'reset'].includes(source) ? source : 'other';
      const bucket = ledger.bySource[key] ?? { tokens: 0, chars: 0, blocks: 0 };
      bucket.tokens += tokens;
      bucket.chars += value.length;
      bucket.blocks += 1;
      ledger.bySource[key] = bucket;
      injectionTurns.set(id, ledger);
    } catch {
      // Token telemetry must never affect the step.
    }
  };

  /**
   * Accumulate the synchronous plugin cost of one pre-step into its turn. The
   * sample is written at turn/end, so the hot path pays only an array push.
   *
   * @param {any} payload
   * @param {number} ms
   */
  const notePreStepLatency = (payload, ms) => {
    try {
      const session = payload?.agent?.session;
      if (!session?.id || session.header?.parentSession || !Number.isFinite(ms) || ms < 0) return;
      const id = String(session.id);
      const entry = latencyTurns.get(id) ?? {
        turn: Number.isFinite(Number(payload?.turn)) ? Number(payload.turn) : null,
        session: id,
        steps: [],
        stepTokens: [],
        totalMs: 0,
        chars: 0,
        pendingTokens: 0,
      };
      if (entry.turn === null && Number.isFinite(Number(payload?.turn))) entry.turn = Number(payload.turn);
      entry.steps.push(ms);
      entry.stepTokens.push(Number(entry.pendingTokens) || 0);
      entry.pendingTokens = 0;
      entry.totalMs += ms;
      if (entry.steps.length > 200) {
        entry.steps.shift();
        entry.stepTokens.shift();
      }
      latencyTurns.set(id, entry);
    } catch {
      // Latency telemetry must never affect the step.
    }
  };

  /**
   * Close one turn's latency sample. Called before the turn/end handler starts
   * its own work, so the sample describes the pre-steps, not this cleanup.
   *
   * @param {any} session
   * @param {any} event
   */
  const finishTurnLatency = (session, event) => {
    try {
      if (!session?.id || session.header?.parentSession) return;
      const id = String(session.id);
      const entry = latencyTurns.get(id);
      if (!entry) return;
      latencyTurns.delete(id);
      if (!Array.isArray(entry.steps) || entry.steps.length === 0) return;
      const store = storeOfSession(session);
      if (!store?.root) return;
      const stepTokens = Array.isArray(entry.stepTokens) ? entry.stepTokens : [];
      const turnTokens = stepTokens.reduce((/** @type {number} */ sum, /** @type {any} */ value) => sum + (Number(value) || 0), 0);
      recordTurnLatency(store.root, {
        at: new Date().toISOString(),
        turn: Number.isFinite(Number(event?.data?.turn)) ? Number(event.data.turn) : entry.turn,
        session: id,
        steps: entry.steps,
        stepTokens,
        totalMs: entry.totalMs,
        tokens: turnTokens,
        chars: Number(entry.chars) || 0,
      });
    } catch {
      // Never fail a turn because its latency sample could not be written.
    }
  };

  /**
   * Finish a pending provider-switch handoff before anything else in the step.
   *
   * Switching model providers does not carry the conversation to the new
   * server, so the old window must be cleared first. A handoff that cannot
   * complete cleanly throws (the request is aborted, the handoff stays queued
   * for the next user request); an abort lets this step proceed untouched.
   *
   * @param {any} session
   * @param {any} payload
   * @param {string} id
   * @returns {Promise<{aborted: boolean, switched: boolean}>}
   */
  const finishModelSwitchHandoff = async (session, payload, id) => {
    const requestText = incomingRequestText(payload);
    const step = Number(payload?.step ?? 1);
    // A switch is only safe to finish at a fresh user request. If a previous
    // attempt failed, later tool steps must not fall through and send the old
    // window to the new provider just because there is no new user text to
    // anchor a reset.
    if (step > 1 || requestText === '') {
      if (payload.signal?.aborted) return { aborted: true, switched: false };
      throw new Error('模型切换前的上下文清理尚未完成，已中止本次请求，避免把旧窗口发给新服务商；请发送新的用户消息以触发重试。');
    }
    const forcedKey = pressureResetKey(session);
    let switched;
    try {
      switched = (await runTopicalClear(session, {
        label: 'model-switch-handoff',
        hardReset: true,
        hardReload: true,
        immediate: true,
        // A failed clear must not be mistaken for "nothing to clear":
        // proceeding would send the old window to the new provider.
        throwOnError: true,
        signal: payload.signal,
        taskRequest: requestText,
      })) === true;
    } catch (error) {
      if (payload.signal?.aborted) return { aborted: true, switched: false };
      // Keep `modelSwitchHandoffs` intact: the next user request retries the
      // hard reset instead of silently leaking the old context.
      throw new Error(`模型切换前的上下文清理失败，已中止本次请求；handoff 保留到下一次重试：${errorMessage(error)}`, { cause: error });
    }
    // An abort raced the clear; leave the handoff queued for the next usable
    // request rather than consuming it without a replacement.
    if (disposed) return { aborted: true, switched: false };
    if (payload.signal?.aborted) return { aborted: true, switched: false };
    runtime.modelSwitchHandoffs.delete(id);
    // Do not let the next tool step repeat the usage-pressure reset against
    // the measurement that was taken before this handoff.
    if (switched) pressureResets.set(id, forcedKey);
    return { aborted: false, switched };
  };

  /**
   * @param {any} payload
   * @param {any} next
   */
  const onPreStep = async (payload, next) => {
    const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const baseProceed = typeof next === 'function' ? next : (/** @returns {undefined} */ () => undefined);
    let measured = false;
    // Measure only up to the point the plugin relinquishes the request. The
    // model call itself is outside the plugin's SLO.
    const proceed = (/** @type {any[]} */ ...args) => {
      if (!measured) {
        measured = true;
        notePreStepLatency(payload, (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt);
      }
      return baseProceed(...args);
    };
    const session = payload?.agent?.session;
    if (!session || !session.id) return proceed();
    if (disposed) return proceed();
    const id = String(session.id);
    if (!session.header?.parentSession && !latencyTurns.has(id)) {
      latencyTurns.set(id, {
        turn: Number.isFinite(Number(payload?.turn)) ? Number(payload.turn) : null,
        session: id,
        steps: [],
        stepTokens: [],
        totalMs: 0,
        chars: 0,
        pendingTokens: 0,
      });
    }
    // Remember the task this session is working on, so a hard reset mid-turn
    // can restate it and search memory with it instead of a follow-up word.
    if (Number(payload?.step ?? 1) <= 1) {
      noteTaskAnchor(session, incomingRequestText(payload), Number(payload?.turn));
    }
    const request = pending.get(id);
    // `turn` and `always` modes start runnable local models before the first
    // model request of a turn; the start is fire-and-forget so a slow model
    // load never delays the request (evidence/RAG falls back until it is up).
    // A configured endpoint that already answers suppresses the start entirely.
    if (!session.header?.parentSession) void ensureLocalEngines(config.engineLifecycle);
    // Switching to another model provider does not carry this session's
    // context to that server. On the next real user input, force the same
    // hard-reset + task-brief reload used by the usage-pressure path, even
    // when the measured pressure is below the configured threshold.
    let switched = false;
    const handoff = runtime.modelSwitchHandoffs instanceof Set
      && runtime.modelSwitchHandoffs.has(id);
    // Independent of autoEnabled: switching providers must not send the old
    // conversation to the new server just because automatic tidying is off.
    // This runs before the manual-clear branch too: a queued manual clear must
    // never become a path around a pending provider switch.
    if (handoff) {
      const outcome = await finishModelSwitchHandoff(session, payload, id);
      if (disposed) {
        // Do not leak the old window to a new provider after an upgrade. Keep
        // the handoff in the (shared) runtime so the next activation retries.
        if (handoff) {
          throw new Error('插件升级中断了模型切换前的上下文清理，已中止本次请求；handoff 保留到新插件重试。');
        }
        return proceed();
      }
      if (outcome.aborted) return proceed();
      switched = outcome.switched;
    }
    if (!request || typeof request !== 'object' || request.mode !== 'immediate') {
      if (!switched) await maybePressureReset(session, payload);
      if (disposed) return proceed();
      await injectStepNotices(session, payload);
      return proceed();
    }
    // An aborted step must not rewrite the surface; leave the request for the
    // next usable boundary.
    if (payload.signal?.aborted) return proceed();
    try {
      await runTopicalClear(session, {
        label: 'before-clear',
        immediate: true,
        signal: payload.signal,
      });
    } finally {
      // Only consume the exact request this handler started with; a newer
      // manual request queued meanwhile must survive. If this step aborted
      // while the clear was running, keep the request for the next usable
      // boundary instead of silently dropping it.
      if (!disposed && payload.signal?.aborted !== true && pending.get(id) === request) pending.delete(id);
    }
    if (disposed) return proceed();
    await injectStepNotices(session, payload);
    return proceed();
  };

  /**
   * The notice sequence that runs before the request is built.
   *
   * Order matters: the anchor restates the running task, the profile adjusts
   * the answer's tone, and the trigger note is delivered last so it lands in
   * this exact step. Both pre-step branches use it, once with and once without
   * a clear in between.
   *
   * @param {any} session
   * @param {any} payload
   */
  const injectStepNotices = async (session, payload) => {
    if (disposed) return;
    await maybeAnchorRequest(session, payload);
    if (disposed) return;
    await maybeInjectUserProfile(session, payload);
    if (disposed) return;
    await maybeTriggerRecall(session, payload);
  };

  /**
   * @param {any} session
   * @param {any} event
   */
  const onSessionEvent = (session, event) => {
    if (disposed || !session || !event) return;
    const id = String(session.id);
    const isSubagent = Boolean(session.header?.parentSession);
    const turnEngine = !isSubagent && config.engineLifecycle === 'turn';
    if (turnEngine && event.type !== 'turn/start' && event.type !== 'turn/end') {
      // Re-arm the idle window on every observable step. If the engine was
      // released during a quiet period, ensure() brings it back before the next
      // search; if it is still warm this is a cheap status check.
      void ensureLocalEngines('turn');
      scheduleTurnIdleStop();
    }
    if (event.type === 'turn/start') {
      if (!isSubagent) {
        clearCitationHits(runtime, id);
        latencyTurns.delete(id);
        injectionTurns.delete(id);
        activeTurns.add(id);
        noteLiveSession(id, true);
        freezeRetrievalMode(id, effectivePluginConfig(config).ragMode);
        // A new turn cancels the idle release; consecutive short turns keep one
        // warm model instead of cold-starting it again after every turn.
        clearTurnIdleStop();
        bumpTurnGeneration();
        void ensureLocalEngines(config.engineLifecycle);
        scheduleTurnIdleStop();
        // Warm the hot layer while the model is still thinking about step 1:
        // the last thing this conversation read is overwhelmingly the first
        // thing the first tool call searches again. Deferred, debounced and
        // budgeted in lib/prefetch.js, so this is a hint, not a cost.
        const store = storeOfSession(session);
        if (store) scheduleHotPrefetch(store, config, { delayMs: 1000 });
      }
      return;
    }
    // DSH's own model bar and this plugin both commit `model/selection` on a
    // session switch. Remember it here so the next real user input gets the
    // context handoff, no matter which UI initiated the switch.
    if (event.type === 'assistant/message' && !isSubagent) {
      const message = event.data?.message ?? event.data ?? null;
      const text = textOfMessage(message);
      const cited = citedDocIds(runtime, id, text);
      if (cited.length > 0) {
        const store = storeOfSession(session);
        try {
          // Citation is the actual-use signal; injection/retrieval alone is
          // exposure. Do not block the event loop on the usage write.
          recordCitationUse(store?.root, cited, { session: id, source: 'assistant' });
          void Promise.resolve(store?.recordKnowledgeUsage(cited)).catch(() => {});
        } catch {
          // A citation from a disposed/foreign store is not an error.
        }
      }
      return;
    }
    if (event.type === 'turn/end') clearCitationHits(runtime, id);
    if (event.type === 'model/selection') {
      if (!isSubagent) {
        const data = event.data ?? {};
        const key = `${String(data.provider ?? '')}\u0000${String(data.model ?? '')}`;
        if (!(runtime.modelSelections instanceof Map)) runtime.modelSelections = new Map();
        const previous = runtime.modelSelections.get(id);
        runtime.modelSelections.set(id, key);
        if ((key !== '\u0000' && previous !== key)
          || (key === '\u0000' && !runtime.modelSwitchHandoffs?.has(id))) {
          if (!(runtime.modelSwitchHandoffs instanceof Set)) runtime.modelSwitchHandoffs = new Set();
          runtime.modelSwitchHandoffs.add(id);
        }
      }
      return;
    }
    // A write is the other moment memory must be read: the next step builds on
    // the file, so conventions and past decisions filed under it have to be in
    // view before a second edit locks the wrong shape in. Record the target
    // here (arguments only, no results) and let the next pre-step search.
    if (event.type === 'tool/call') {
      if (!isSubagent && config.memoryTrigger !== false && config.triggerOnWrite !== false) {
        const data = event.data ?? {};
        const target = writeTargetOf(data.name, data.arguments);
        if (target !== '') noteWriteIntent(triggerStateOf(id), target);
      }
      return;
    }
    // A failed tool step is the strongest recall cue there is: the model is
    // about to retry, and the wall it just hit was usually hit before. Record it
    // cheaply here; the next pre-step decides whether memory can answer it.
    if (event.type === 'tool/result') {
      if (!isSubagent && config.memoryTrigger !== false && config.triggerOnError !== false) {
        noteFailure(triggerStateOf(id), toolResultText(event.data ?? {}));
      }
      return;
    }
    if (event.type !== 'turn/end') return;
    if (!isSubagent) {
      finishTurnLatency(session, event);
      finishTurnInjection(session, event);
      activeTurns.delete(id);
      noteLiveSession(id, false);
      clearRetrievalMode(id);
    }

    // `turn`: release the engines this mode started only after the conversation
    // has been quiet for TURN_IDLE_STOP_MS. Stopping at turn/end would SIGTERM
    // models that are still loading (short turns) and burn a cold start between
    // every two turns. A model the user started by hand (or one adopted from a
    // previous DSH process) is not in `engineTurnStarted`, so switching modes
    // never kills a manual run.
    if (turnEngine) {
      scheduleTurnIdleStop();
    }

    // Conversations are the unit of independence, so activity is recorded for
    // every one of them; the panel uses it to default to "the conversation in use".
    if (!isSubagent) {
      markActivity(runtime, id);
      // Fallback for conversations that predate this plugin load: ensure the
      // directory exists and refresh the generated title.
      rememberConversation(session);
    }

    // Resolve the session store once. The file-heavy retention, snapshot,
    // decision and tidy work below is handed to a worker thread; turn/end only
    // prepares bounded inputs and returns. The same store is still reused for
    // the small in-memory scheduling steps at the end of this handler.
    /** @type {any} */
    let turnEndStore;
    let turnEndStoreError = '';
    if (!isSubagent) {
      try {
        turnEndStore = storeOfSession(session);
        if (!turnEndStore) throw new Error('无法解析会话记忆根');
      } catch (error) {
        turnEndStore = undefined;
        turnEndStoreError = errorMessage(error);
      }
    }
    /** @type {any} */
    const maintenance = {
      storeRoot: turnEndStore?.root ?? '',
      storeOptions: turnEndStore ? storeOptions(config) : {},
      retention: false,
      snapshot: null,
      snapshotMax: config.autoSnapshotMax,
      decision: null,
      tidy: null,
    };
    let maintenanceQueued = false;
    let tidyByRounds = false;
    let tidyCount = 0;

    // Retention is independent of auto-ledger tidying. Without this, the
    // default stagingRetentionDays=30 would never run unless autoEnabled was
    // on or the user manually archived something.
    if (!isSubagent && ((Number.isFinite(config.stagingRetentionDays) ? config.stagingRetentionDays : 30) > 0
      || (Number.isFinite(config.contextRetentionDays) ? config.contextRetentionDays : 0) > 0
      || (Number.isFinite(config.decisionRetentionDays) ? config.decisionRetentionDays : 0) > 0
      || (Number.isFinite(config.autoDecisionRetentionDays) ? config.autoDecisionRetentionDays : 90) > 0
      || (Number.isFinite(config.backupRetentionDays) ? config.backupRetentionDays : 0) > 0)) {
      if (!turnEndStore) {
        console.warn(`[ai-for-memory] 保留策略清理失败：${turnEndStoreError || '无法解析会话记忆根'}`);
      } else {
        const day = new Date().toISOString().slice(0, 10);
        if (retentionChecked.get(turnEndStore.root) !== day) {
          retentionChecked.set(turnEndStore.root, day);
          maintenance.retention = true;
          maintenanceQueued = true;
        }
      }
    }

    // Automatic exact snapshots run independently of the tidying switch: every
    // N turns the recent window is written to snapshots/. They are deliberately
    // not tied to `autoEnabled`, so a conversation can keep checkpoints while
    // automatic clearing stays off. Subagents never write them.
    if (!isSubagent && config.autoSnapshot !== false) {
      const count = (snapshotCounters.get(id) ?? 0) + 1;
      if (count >= config.autoSnapshotEvery) {
        snapshotCounters.delete(id);
        if (!turnEndStore) {
          console.error(`[ai-for-memory] 自动快照失败：${turnEndStoreError || '无法解析会话记忆根'}`);
        } else {
          try {
            const built = buildContextSnapshot(ownEventsOf(session), { maxChars: config.maxContextChars });
            if (built) {
              maintenance.snapshot = {
                name: `${AUTO_SNAPSHOT_PREFIX}t${built.turnTo}`,
                state: {
                  kind: 'auto-snapshot',
                  session_id: id,
                  turn_from: built.turnFrom,
                  turn_to: built.turnTo,
                  turn_count: built.turnCount,
                  chars: built.chars,
                  text: built.text,
                },
                metadata: {
                  kind: 'auto-snapshot',
                  session_id: id,
                  turn_from: built.turnFrom,
                  turn_to: built.turnTo,
                },
              };
              maintenance.snapshotMax = config.autoSnapshotMax;
              maintenanceQueued = true;
            }
          } catch (error) {
            console.error(`[ai-for-memory] 自动快照失败：${errorMessage(error)}`);
          }
        }
      } else {
        snapshotCounters.set(id, count);
      }
    }

    // Turn activity → decision layer: every completed turn that called a tool
    // gets one observed decision record (tools, failures, files touched). This
    // is independent of automatic tidying and is never mined into knowledge.
    if (!isSubagent && config.autoDecisionLog !== false) {
      if (!turnEndStore) {
        console.warn(`[ai-for-memory] 自动决策记录失败：${turnEndStoreError || '无法解析会话记忆根'}`);
      } else {
        try {
          const activity = summarizeTurnActivity(ownEventsOf(session), id, event.data?.turn);
          if (activity) {
            maintenance.decision = activity;
            maintenanceQueued = true;
          }
        } catch (error) {
          console.warn(`[ai-for-memory] 自动决策记录失败：${errorMessage(error)}`);
        }
      }
    }

    // Automatic archiving never runs for subagents; a manual `clear` still
    // honors its pending request below.
    // The two triggers are independent: a pre-step 45% reset must not suppress
    // the every-N-rounds pass at turn/end, and an every-N-rounds pass must not
    // reset the round counter when it only fired because of usage.
    if (!isSubagent && config.autoEnabled && !pending.has(id)) {
      // Two independent triggers share one tidy pass when both fire at the same
      // turn; otherwise each one runs on its own schedule.
      const count = (counters.get(id) ?? 0) + 1;
      const pressure = contextPressureOf(session);
      const byRounds = count >= config.autoEveryRounds;
      const byUsage = overBudget(pressure, config.contextUsagePercent, config.contextMaxTokens);
      if (!byRounds && !byUsage) {
        counters.set(id, count);
      } else {
        // Only the round trigger consumes the round counter. A usage-only pass
        // leaves it intact so a 2-round setting still fires after two rounds.
        if (byRounds) counters.delete(id);
        else counters.set(id, count);
        const trigger = byUsage ? 'usage' : 'rounds';
        const percent = usagePercentOf(pressure);
        const usageReason = exceedsMaxTokens(pressure, config.contextMaxTokens)
          ? `上下文占用 ${formatPressure(pressure)} 超过绝对上限 ${config.contextMaxTokens} tokens`
          : `上下文占用 ${formatPressure(pressure)} ≥ ${config.contextUsagePercent}%`;
        console.info(`[ai-for-memory] 自动整理触发：${byUsage
          ? usageReason
          : `每 ${config.autoEveryRounds} 轮（当前占用 ${formatPressure(pressure)}）`}`);
        if (!turnEndStore) {
          if (byRounds) counters.set(id, count);
          console.error(`[ai-for-memory] 自动归档上下文失败：${turnEndStoreError || '无法解析会话记忆根'}`);
        } else {
          try {
            const events = ownEventsOf(session);
            const digest = collectTurnDigest(events, config.autoEveryRounds, config.maxContentChars);
            const legacy = config.topicalClear === false && trigger !== 'usage';
            /** @type {any} */
            const tidy = {
              digest: digest ?? '',
              autoKnowledge: config.autoKnowledge !== false,
              autoKnowledgeLimit: config.autoKnowledgeLimit,
              knowledgeReviewQueue: config.knowledgeReviewQueue === true,
              trigger,
              percent,
              legacyExpected: legacy,
              legacyContext: null,
            };
            if (legacy) {
              // Legacy mode still snapshots the recent window before compacting.
              const snapshot = buildContextSnapshot(events, { maxChars: config.maxContextChars });
              if (snapshot) {
                tidy.legacyContext = {
                  label: `auto-${config.autoEveryRounds}rounds`,
                  sessionId: id,
                  ...snapshot,
                };
              }
            }
            maintenance.tidy = tidy;
            maintenanceQueued = true;
            tidyByRounds = byRounds;
            tidyCount = count;
          } catch (error) {
            // A failed digest/stage must not consume the round counter: otherwise
            // the summary is lost and the every-N-rounds trigger never fires
            // again until another full N rounds with no failure.
            if (byRounds) counters.set(id, count);
            console.error(`[ai-for-memory] 自动归档上下文失败：${errorMessage(error)}`);
          }
        }
      }
    }

    /** Consume one queued clear request after maintenance (or immediately when idle). */
    const consumePendingClear = () => {
      if (!pending.has(id)) return;
      const request = pending.get(id);
      pending.delete(id);
      const meta = request && typeof request === 'object' && !Array.isArray(request) ? request : {};
      const manual = request === 'manual' || (request && typeof request === 'object' && request.kind === 'manual');
      runClear(session, manual ? 'manual' : 'auto', meta);
    };

    /**
     * Apply one worker batch's results on the main thread: log, warm caches,
     * queue a clear, prefetch and optionally schedule Git sync.
     * @param {any} result
     */
    const finishMaintenance = async (result) => {
      if (result) {
        if (maintenance.retention && result.retention?.ok === false) {
          console.warn(`[ai-for-memory] 保留策略清理失败：${result.retention.error}`);
        }
        if (maintenance.snapshot) {
          if (result.snapshot?.ok === true) {
            const info = result.snapshot.info;
            const removed = Array.isArray(result.snapshot.removed) ? result.snapshot.removed : [];
            const state = maintenance.snapshot.state;
            console.info(`[ai-for-memory] 自动快照：${info.snapshot_id}（第 ${state.turn_from}-${state.turn_to} 轮）`
              + (removed.length > 0
                ? `；清理 ${removed.length} 个（${removed.map((/** @type {any} */ row) => `${row.snapshot_id} 相似度 ${row.similarity}`).join('，')}）`
                : ''));
          } else {
            console.error(`[ai-for-memory] 自动快照失败：${result.snapshot?.error ?? '未知错误'}`);
          }
        }
        if (maintenance.decision && result.decision?.ok === false) {
          console.warn(`[ai-for-memory] 自动决策记录失败：${result.decision.error}`);
        }
        const tidyJob = maintenance.tidy;
        if (tidyJob) {
          if (result.tidy?.ok === true) {
            if (result.knowledge?.ok === false) {
              console.warn(`[ai-for-memory] 自动提炼知识失败：${result.knowledge.error}`);
            } else if (result.knowledge?.ok === true) {
              const promo = result.knowledge;
              if (promo.added > 0 || promo.merged > 0 || promo.queued > 0 || promo.pending > 0) {
                console.info(`[ai-for-memory] 自动提炼知识：新增 ${promo.added} 篇，合并 ${promo.merged} 篇`
                  + (promo.queued > 0 ? `，候选待确认 ${promo.queued} 条` : '')
                  + (promo.pending > 0 ? `，待确认更新 ${promo.pending} 条（未写入）` : ''));
              }
              if (promo.added > 0 || promo.merged > 0) {
                try {
                  scheduleRagRefresh(config, turnEndStore);
                } catch (error) {
                  console.warn(`[ai-for-memory] 自动 RAG 刷新调度失败：${errorMessage(error)}`);
                }
              }
            }
            if (result.retentionAfterTidy?.ok === false) {
              console.warn(`[ai-for-memory] 保留策略清理失败：${result.retentionAfterTidy.error}`);
            }
            if (tidyJob.legacyExpected) {
              if (tidyJob.legacyContext && result.legacyContext?.ok === true) {
                const saved = result.legacyContext;
                pending.set(id, {
                  kind: 'auto',
                  reason: tidyJob.trigger,
                  percent: tidyJob.percent,
                  context: saved.context_id,
                });
                console.info(`[ai-for-memory] 自动整理：已归档上下文 ${saved.context_id}（第 ${saved.turn_from}-${saved.turn_to} 轮）`);
              }
            } else {
              pending.set(id, { kind: 'auto', reason: tidyJob.trigger, percent: tidyJob.percent });
            }
          } else {
            if (tidyByRounds) counters.set(id, tidyCount);
            console.error(`[ai-for-memory] 自动归档上下文失败：${result.tidy?.error ?? '未知错误'}`);
          }
        }
      } else {
        // The worker itself failed before returning a per-layer result.
        if (maintenance.retention) console.warn('[ai-for-memory] 保留策略清理失败：后台整理 worker 失败');
        if (maintenance.snapshot) console.error('[ai-for-memory] 自动快照失败：后台整理 worker 失败');
        if (maintenance.decision) console.warn('[ai-for-memory] 自动决策记录失败：后台整理 worker 失败');
        if (maintenance.tidy) {
          if (tidyByRounds) counters.set(id, tidyCount);
          console.error('[ai-for-memory] 自动归档上下文失败：后台整理 worker 失败');
        }
      }
      // The worker used its own MemoryStore instance; invalidate this store's
      // derived caches before the debounced RAG refresh reads knowledge again.
      if (result?.wrote && turnEndStore && typeof turnEndStore.refreshAfterExternalChange === 'function') {
        try {
          await turnEndStore.refreshAfterExternalChange();
        } catch (error) {
          console.warn(`[ai-for-memory] 轮末存储缓存刷新失败：${errorMessage(error)}`);
        }
      }
      if (disposed) return;
      consumePendingClear();
      // Warm the hot layer from the conversation's own history and schedule
      // optional Git sync only after the background writes have landed.
      if (!isSubagent && turnEndStore) {
        scheduleHotPrefetch(turnEndStore, config, { shouldRun: shouldRunHotPrefetch });
        if (typeof deps?.requestAutoSync === 'function') deps.requestAutoSync(turnEndStore.root);
      }
    };

    if (maintenanceQueued) {
      const runBatch = async () => {
        let result = null;
        try {
          result = await runTurnMaintenance(maintenance);
        } catch (error) {
          console.warn(`[ai-for-memory] 轮末后台整理失败：${errorMessage(error)}`);
        }
        if (disposed) return;
        try {
          await finishMaintenance(result);
        } catch (error) {
          console.warn(`[ai-for-memory] 轮末后台整理失败：${errorMessage(error)}`);
        }
      };
      const previous = turnEndChains.get(id) ?? Promise.resolve();
      /** @type {Promise<void>} */
      let next;
      // runBatch handles its own failures, so a prior chain never needs an
      // error callback and the chain itself cannot reject unhandled.
      next = previous.then(runBatch).finally(() => {
        if (turnEndChains.get(id) === next) turnEndChains.delete(id);
      });
      turnEndChains.set(id, next);
      return;
    }

    // No worker work was due; keep the original immediate clear/prefetch path.
    consumePendingClear();
    if (!isSubagent) {
      const store = turnEndStore;
      if (store) {
        scheduleHotPrefetch(store, config, { shouldRun: shouldRunHotPrefetch });
        if (typeof deps?.requestAutoSync === 'function') deps.requestAutoSync(store.root);
      }
    }
  };

  ctx.effect(() => () => {
    disposed = true;
    clearTurnIdleStop();
    // The engine lifecycle owns two timers (idle stop and a failed-stop retry).
    // Without this, a plugin reload leaves the old closure able to stop the new
    // instance's local engines.
    disposeEngineLifecycle();
    // A plugin reload must not leave a prefetch timer holding the old config
    // and store; the next turn re-arms one.
    cancelHotPrefetch();
    // Do NOT clear snapshotCounters/pressureResets here: the runtime bag is
    // intentionally reused by the next activation so a running session does
    // not get an extra automatic clear just because the plugin was reloaded.
  });
  ctx.effect(() => ctx.on('agent/pre-step', onPreStep));
  ctx.effect(() => ctx.on('session/event', onSessionEvent));
  ctx.effect(() => ctx.on('session/disposed', /** @param {any} session */ (session) => {
    const id = String(session?.id);
    clearCitationHits(runtime, id);
    snapshotCounters.delete(id);
    pressureResets.delete(id);
    latencyTurns.delete(id);
    injectionTurns.delete(id);
    counters.delete(id);
    pending.delete(id);
    anchorState.delete(id);
    taskAnchors.delete(id);
    taskTurns.delete(id);
    taskProgress.delete(id);
    clearRetrievalMode(id);
    // A disposed session will never emit its turn/end; drop it so a per-turn
    // stop is not blocked forever by a stale active-turn entry.
    const wasActive = activeTurns.delete(id);
    noteLiveSession(id, false);
    // Closing the last main session is an idle moment exactly like turn/end:
    // without this, a `turn`-started engine would stay resident until some
    // unrelated turn ended or DSH exited, and nothing explained the VRAM.
    if (wasActive && !session?.header?.parentSession
      && config.engineLifecycle === 'turn' && activeTurns.size === 0) {
      scheduleTurnIdleStop();
    }
  }));
  ctx.effect(() => ctx.on('session/created', /** @param {any} session */ (session) => {
    if (!session || Boolean(session.header?.parentSession)) return;
    rememberConversation(session, { initLayers: true });
  }));

  // `always`: bring the runnable local models up at plugin load. A manual
  // "stop" in the panel still wins until the next turn's pre-step re-ensures
  // them; the panel start/stop buttons are never gated by this mode.
  if (config.engineLifecycle === 'always') void ensureLocalEngines('always');
}

/**
 * Wait for every background turn-end maintenance chain and pending surface
 * clear started by this runtime. Tests use it instead of sleeping; production
 * code never needs to block on these tasks.
 * @param {any} runtime
 */
export async function drainContextMaintenance(runtime) {
  if (!runtime || typeof runtime !== 'object') return;
  for (let round = 0; round < 100; round += 1) {
    const chains = runtime.turnEndChains instanceof Map ? [...runtime.turnEndChains.values()] : [];
    const clears = runtime.clearQueues instanceof Map ? [...runtime.clearQueues.values()] : [];
    if (chains.length === 0 && clears.length === 0) return;
    await Promise.allSettled([...chains, ...clears]);
  }
}

/**
 * Register the three tools on the plugin's context.
 *
 * Each registration goes through `ctx.effect` so unloading the plugin removes
 * it; a failure for one tool (for example a future name clash) must not take
 * the other two down with it.
 */
