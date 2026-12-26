/**
 * Session log validation: DSH validator bridge, message shapes, salvage and repair plan.
 *
 * Split out of session-repair.js; the public API stays re-exported there.
 */

import { errorMessage } from './errors.js';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SESSION_LOG_VERSION, isSeq, encodeSeqRanges } from './session-log-codec.js';
import { registerProcessCacheCleanup } from './process-cache.js';

const SURFACE_TYPES = new Set([
  'system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result',
]);

const STEP_EVENT_TYPES = new Set(['system/message', 'developer/message', 'assistant/attempt']);

// ---- Zstandard container -------------------------------------------------

/** @type {any} */
let validatorCache;

let validatorNote = '尚未探测 DSH 校验器';

/**
 * Resolve the installed DSH validator once.
 *
 * `DSH_INSTALL_DIR` names the running CLI package; resolving the two sibling
 * packages from there uses the reader's own rules. The import fails cleanly
 * outside DSH (plain `node --test`, future layouts), and every caller falls back
 * to {@link validateSessionEvents}.
 *
 * @returns {Promise<null | {ok: boolean, known: Set<string>,
 *   validate: Function, closers: Function, encodeSeqRanges: Function}>}
 */
export async function resolveDshValidator() {
  if (validatorCache !== undefined) return validatorCache;
  validatorCache = null;
  try {
    const install = String(process.env.DSH_INSTALL_DIR ?? '').trim();
    if (install === '') {
      validatorNote = '未设置 DSH_INSTALL_DIR，使用本地生命周期回放';
      return validatorCache;
    }
    const requireFromDsh = createRequire(path.join(install, 'package.json'));
    const sessionUrl = pathToFileURL(requireFromDsh.resolve('@deepseek-ai/dsh-session')).href;
    const formatUrl = pathToFileURL(requireFromDsh.resolve('@deepseek-ai/dsh-session-format-v3-to-v4')).href;
    const session = await import(sessionUrl);
    const format = await import(formatUrl);
    if (typeof format.restoreReleasedV4Artifact !== 'function') {
      validatorNote = 'DSH 包缺少 restoreReleasedV4Artifact，使用本地校验器';
      return validatorCache;
    }
    if (!(session.KNOWN_SESSION_EVENT_TYPES instanceof Set)) {
      validatorNote = 'DSH 包缺少 KNOWN_SESSION_EVENT_TYPES，使用本地校验器';
      return validatorCache;
    }
    validatorCache = {
      ok: true,
      known: session.KNOWN_SESSION_EVENT_TYPES,
      validate: format.restoreReleasedV4Artifact,
      closers: typeof session.interruptedTurnClosers === 'function' ? session.interruptedTurnClosers : null,
      encodeSeqRanges: typeof session.encodeSeqRanges === 'function' ? session.encodeSeqRanges : encodeSeqRanges,
    };
    validatorNote = '使用 DSH 安装包内置校验器';
  } catch (error) {
    validatorCache = null;
    validatorNote = `DSH 校验器不可用：${String(errorMessage(error))}（使用本地校验器）`;
  }
  return validatorCache;
}

/** Diagnostic snapshot of the validator actually used. */
export function dshValidatorStatus() {
  return {
    available: validatorCache?.ok === true,
    source: validatorCache?.ok === true ? 'dsh' : 'local',
    note: validatorNote,
  };
}

/** Reset the resolved-validator cache (tests). */
export function resetDshValidatorCache() {
  validatorCache = undefined;
  validatorNote = '尚未探测 DSH 校验器';
}

registerProcessCacheCleanup('session-log-validation.validator', resetDshValidatorCache);

/** Header without the physical `type: "session"` marker that logical V4 rejects. @param {any} header */
function logicalHeader(header) {
  if (header === null || typeof header !== 'object') return header;
  const { type: _type, ...rest } = header;
  return rest;
}

/**
 * Inherited cut for a seeded artifact: the seq of its final inherited
 * `session/end-seed` marker. Unseeded artifacts always use 0.
 * @param {any} header @param {any} events
 */
function inheritedCut(header, events) {
  if (header?.isSeeded !== true) return 0;
  let cut = 0;
  /** @type {any[]} */ (events).forEach((event, index) => {
    if (event?.type === 'session/end-seed' && event.data?.inherited === true) cut = index;
  });
  return cut;
}

/**
 * Validate one candidate artifact.
 *
 * @returns {Promise<{ok: boolean, error?: string, index?: number, source: string}>}
 * @param {any} header
 * @param {any} events
 * @param {any} [validator]
 */
export async function validateSessionArtifact(header, events, validator = null) {
  const resolved = validator ?? await resolveDshValidator();
  if (resolved !== null && resolved?.ok === true) {
    try {
      resolved.validate({
        header: logicalHeader(header),
        inheritedEventCount: inheritedCut(header, events),
        events,
      }, resolved.known);
      return { ok: true, source: 'dsh' };
    } catch (error) {
      return { ok: false, error: String(errorMessage(error)), source: 'dsh' };
    }
  }
  const local = validateSessionEvents(header, events);
  return { ...local, source: 'local' };
}

/**
 * Local lifecycle replay: the invariants the DSH reader checks in order.
 *
 * It intentionally covers the structural class this repair can fix (dense
 * sequence, turn/step ownership, surface binding, tool lifecycle) and leaves
 * provider-level payload checks to the installed validator.
 *
 * @param {any} header
 * @param {any[]} events
 * @returns {{ok: boolean, error?: string, index?: number}}
 * @param {any} header
 * @param {any} events
 */
export function validateSessionEvents(header, events) {
  if (header?.version !== SESSION_LOG_VERSION) {
    return { ok: false, error: `不支持的会话格式版本 v${String(header?.version)}` };
  }
  let turn = null;
  let step = null;
  let nextTurn = 1;
  let nextStep = 1;
  const tools = new Map();
  const surface = [];
  let protectedHead;

  /** @param {any} index @param {any} message */
  const fail = (index, message) => ({ ok: false, error: message, index });

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (event === null || typeof event !== 'object' || typeof event.type !== 'string') {
      return fail(index, '事件不是对象或缺少 type');
    }
    if (event.seq !== index) {
      return fail(index, `事件序号不连续：第 ${index} 个事件的 seq=${String(event.seq)}`);
    }
    const data = event.data;
    if (!STEP_EVENT_TYPES.has(event.type) && !SURFACE_TYPES.has(event.type)
      && !['turn/start', 'turn/end', 'step/start', 'step/end', 'tool/call', 'request/header', 'request/context'].includes(event.type)) {
      continue;
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      return fail(index, `${event.type} 的 data 必须是对象`);
    }
    if (STEP_EVENT_TYPES.has(event.type)) {
      if (turn === null || step === null || data.turn !== turn || data.step !== step) {
        return fail(index, `${event.type} 不属于当前打开回合/步骤（open turn=${String(turn)} step=${String(step)}；事件 turn=${String(data.turn)} step=${String(data.step)}）`);
      }
    }
    if (SURFACE_TYPES.has(event.type)) {
      const operation = event.surfaceOp;
      if (operation === 'append') {
        if (event.type === 'system/message' && surface.length > 0 && protectedHead === undefined) {
          return fail(index, 'system/message 需要受保护的首个 surface 节点');
        }
        if (event.type === 'system/message' && surface.length === 0) protectedHead = event.seq;
        surface.push(event.seq);
      } else if (operation !== null && typeof operation === 'object' && operation.op === 'replace') {
        const startSeq = operation.startSeq;
        const endSeq = operation.endSeq;
        if (!isSeq(startSeq) || !isSeq(endSeq) || startSeq >= event.seq || endSeq >= event.seq || endSeq < startSeq) {
          return fail(index, `${event.type} 的 replace 区间非法`);
        }
        const first = surface.indexOf(startSeq);
        const last = surface.indexOf(endSeq);
        if (first < 0 || last < first) return fail(index, `${event.type} 的 replace 区间不在当前 surface 上`);
        const removed = surface.slice(first, last + 1);
        const sources = Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : [];
        if (removed.some((seq) => !sources.includes(seq))) {
          return fail(index, 'replace 的 sourceEventSeqs 未覆盖被遮蔽的节点');
        }
        surface.splice(first, removed.length, event.seq);
      } else {
        return fail(index, `${event.type} 缺少合法的 surfaceOp`);
      }
    }
    switch (event.type) {
      case 'turn/start':
        if (turn !== null || data.turn !== nextTurn) {
          return fail(index, `turn/start 未打开预期回合（期望 ${nextTurn}，当前 open=${String(turn)}）`);
        }
        turn = nextTurn;
        step = null;
        nextStep = 1;
        tools.clear();
        break;
      case 'turn/end':
        if (turn === null || data.turn !== turn || step !== null) {
          return fail(index, 'turn/end 与当前打开回合不匹配，或仍有步骤未关闭');
        }
        if (tools.size !== 0) return fail(index, `turn/end 前仍有未完成的工具调用 ${[...tools.keys()][0]}`);
        turn = null;
        nextTurn += 1;
        break;
      case 'step/start':
        if (turn === null || data.turn !== turn || step !== null || data.step !== nextStep) {
          return fail(index, `step/start 与当前回合/下一步骤不匹配（期望 step ${nextStep}）`);
        }
        step = nextStep;
        break;
      case 'step/end':
        if (turn === null || step === null || data.turn !== turn || data.step !== step) {
          return fail(index, 'step/end 与当前打开步骤不匹配');
        }
        if (tools.size !== 0) return fail(index, `step/end 前仍有未完成的工具调用 ${[...tools.keys()][0]}`);
        step = null;
        nextStep += 1;
        break;
      case 'assistant/message': {
        if (event.surfaceOp === 'append' && (turn === null || step === null || data.turn !== turn || data.step !== step)) {
          return fail(index, 'assistant/message 不属于当前步骤');
        }
        const content = Array.isArray(data.message?.content) ? data.message.content : [];
        for (const block of /** @type {any[]} */ (content)) {
          if (block?.type === 'tool-call' && typeof block.id === 'string') {
            tools.set(block.id, { name: block.name, started: false });
          }
        }
        break;
      }
      case 'tool/call': {
        if (turn === null || step === null || data.turn !== turn || data.step !== step) {
          return fail(index, 'tool/call 不属于当前步骤');
        }
        const pending = tools.get(data.callId);
        if (pending !== undefined) pending.started = true;
        break;
      }
      case 'tool/result': {
        if (event.surfaceOp !== 'append') {
          if (turn === null) return fail(index, 'tool/result 不在打开的回合内');
          break;
        }
        if (turn === null || step === null || data.turn !== turn || data.step !== step) {
          return fail(index, 'tool/result 不属于当前步骤');
        }
        const callId = data.message?.toolCallId;
        if (typeof callId === 'string') tools.delete(callId);
        break;
      }
      case 'request/header':
      case 'request/context':
        if (turn === null) return fail(index, `${event.type} 不在打开的回合内`);
        break;
      default:
        break;
    }
  }
  return { ok: true };
}

/**
 * The role each message event type must carry, per the persistence reader.
 * `user/message` keeps the message in `data`; the other four wrap it in
 * `data.message`.
 */
/** @type {Record<string, string>} */
const MESSAGE_ROLE_BY_TYPE = {
  'system/message': 'system',
  'developer/message': 'developer',
  'user/message': 'user',
  'assistant/message': 'assistant',
  'tool/result': 'tool',
};

/**
 * Message-identity rules the persistence layer applies when it opens a log.
 *
 * These are deliberately separate from {@link validateSessionEvents}: the
 * format converter (`restoreReleasedV4Artifact`) and the lifecycle replay both
 * accept a message without an `id`, while the reader refuses the whole
 * conversation with "lacks an identified message". Scanning with only those two
 * validators therefore reports "正常" for exactly this damage.
 *
 * @returns {string|null} a description of the first broken rule, or null
 * @param {any} event
 */
export function messageShapeError(event) {
  if (event?.type === undefined || MESSAGE_ROLE_BY_TYPE[event.type] === undefined) return null;
  const record = event.data !== null && typeof event.data === 'object' ? event.data : undefined;
  const message = event.type === 'user/message' ? record : record?.message;
  if (message === null || typeof message !== 'object') return '消息不是对象';
  if (typeof message.id !== 'string' || message.id === '') {
    return '缺少消息 id（打开会话时会被拒绝：lacks an identified message）';
  }
  const expectedRole = MESSAGE_ROLE_BY_TYPE[event.type];
  if (message.role !== expectedRole) {
    return `消息 role 应为 "${expectedRole}"，实际是 ${JSON.stringify(message.role)}`;
  }
  const source = message.source;
  if (source === null || typeof source !== 'object' || typeof source.kind !== 'string' || source.kind === '') {
    return '消息 source.kind 缺失';
  }
  if (!Array.isArray(message.content)) return '消息 content 不是数组';
  if (event.type === 'system/message') {
    if (source.kind !== 'system-prompt') return 'system/message 的 source.kind 必须是 system-prompt';
    return null;
  }
  if (event.type === 'assistant/message') {
    if (source.kind !== 'model') return 'assistant/message 的 source.kind 必须是 model';
    if (typeof source.provider !== 'string' || source.provider === ''
      || typeof source.model !== 'string' || source.model === '') {
      return 'assistant/message 的 source 缺 provider/model';
    }
    return null;
  }
  if (event.type === 'tool/result') {
    if (source.kind !== 'tool' || typeof source.callId !== 'string' || source.callId === '') {
      return 'tool/result 的 source 缺 callId';
    }
    if (message.toolCallId !== source.callId) return 'tool/result 的 toolCallId 与 source.callId 不一致';
  }
  return null;
}

/**
 * Validate the message identity of every event.
 *
 * @returns {{ok: boolean, error?: string, index?: number}}
 * @param {any} events
 */
export function validateMessageShapes(events) {
  for (let index = 0; index < events.length; index += 1) {
    const error = messageShapeError(events[index]);
    if (error !== null) {
      return { ok: false, error: `第 ${index} 个事件（${String(events[index]?.type)}）：${error}`, index };
    }
  }
  return { ok: true };
}

/**
 * Index of the first structurally invalid event.
 *
 * The installed validator does not report coordinates, so a local replay
 * supplies the hint and is checked against the real rules: when the two
 * disagree the boundary is found by prefix bisection on the real validator.
 *
 * @returns {Promise<number|null>} null when the artifact validates
 * @param {any} header
 * @param {any} events
 * @param {any} validator
 * @param {any} firstFailure
 */
export async function locateFirstBadIndex(header, events, validator, firstFailure) {
  if (firstFailure?.index !== undefined) return firstFailure.index;
  if (validator === null || validator?.ok !== true) return null;
  const local = validateSessionEvents(header, events);
  if (!local.ok && local.index !== undefined) return local.index;

  /** @param {any} length */
  const validatePrefix = async (length) => {
    if (header?.isSeeded === true && inheritedCut(header, events) >= length) return { ok: false };
    return validateSessionArtifact(header, events.slice(0, length), validator);
  };
  let low = 0;
  let high = events.length;
  const full = await validatePrefix(high);
  if (full.ok) return null;
  const empty = await validatePrefix(0);
  if (!empty.ok) return 0;
  while (low + 1 < high) {
    const mid = (low + high) >> 1;
    const result = await validatePrefix(mid);
    if (result.ok) low = mid; else high = mid;
  }
  return low;
}

// ---- repair planning -----------------------------------------------------

/**
 * Re-admit every orphaned ai-for-memory `developer/message` as the equivalent
 * `user/message` notice in one replay.
 *
 * The 0.1.x line wrote request anchors / clear notes as `developer/message`,
 * which V4 only admits inside an open step. The current line already writes
 * `user/message` notices, so those events are stale carriers, not real harness
 * developer updates: keeping their text as tagged user notices preserves the
 * history while satisfying the format. A long-lived conversation can hold many
 * of them, and fixing only the first would just move the failure down the log.
 *
 * @returns {Map<number, any>} reclassified event by index
 * @param {any} events
 */
function salvageNotices(events) {
  const edits = new Map();
  let turn = null;
  let step = null;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    switch (event?.type) {
      case 'turn/start':
        turn = event.data?.turn ?? null;
        step = null;
        break;
      case 'turn/end':
        turn = null;
        step = null;
        break;
      case 'step/start':
        step = event.data?.step ?? null;
        break;
      case 'step/end':
        step = null;
        break;
      default:
        break;
    }
    if (event?.type !== 'developer/message') continue;
    const data = event.data;
    if (turn !== null && step !== null && data?.turn === turn && data?.step === step) continue;
    const salvaged = salvageNotice(events, index);
    if (salvaged !== null) edits.set(index, salvaged);
  }
  return edits;
}

/**
 * Convert one legacy ai-for-memory developer notice into the equivalent
 * `user/message` notice, or return null when the event is not such a notice.
 * @param {any} events @param {any} index
 */
function salvageNotice(events, index) {
  const event = events[index];
  if (!event || event.type !== 'developer/message') return null;
  const message = event.data?.message;
  if (message === null || typeof message !== 'object') return null;
  const source = message.source;
  if (source === null || typeof source !== 'object' || source.kind !== 'ai-for-memory') return null;
  const content = Array.isArray(message.content) ? message.content : null;
  if (content === null || content.length === 0) return null;
  if (!/** @type {any[]} */ (content).every((block) => block && block.type === 'text' && typeof block.text === 'string')) return null;
  return {
    type: 'user/message',
    seq: event.seq,
    time: event.time,
    surfaceOp: 'append',
    data: {
      id: typeof message.id === 'string' && message.id !== '' ? message.id : randomUUID(),
      role: 'user',
      content,
      source: {
        ...source,
        form: typeof source.form === 'string' && source.form !== '' ? source.form : 'notice',
        summary: typeof source.summary === 'string' && source.summary !== '' ? source.summary : '开发者便条',
      },
    },
  };
}

/**
 * Rebuild one message event with the identity fields the reader requires.
 *
 * Only `id` and `role` are invented; source and content are left exactly as
 * written, and an event that is still invalid afterwards is returned as null so
 * the planner falls back to another strategy instead of fabricating a message.
 * @param {any} event
 */
function withMessageIdentity(event) {
  const type = event?.type;
  const role = MESSAGE_ROLE_BY_TYPE[type];
  if (role === undefined) return null;
  const data = event.data !== null && typeof event.data === 'object' ? event.data : undefined;
  if (data === undefined) return null;
  const original = type === 'user/message' ? data : data.message;
  if (original === null || typeof original !== 'object') return null;
  const message = { ...original };
  let changed = false;
  if (typeof message.id !== 'string' || message.id === '') {
    message.id = randomUUID();
    changed = true;
  }
  if (message.role !== role) {
    message.role = role;
    changed = true;
  }
  if (!changed) return null;
  const next = { ...event, data: type === 'user/message' ? message : { ...data, message } };
  return messageShapeError(next) === null ? next : null;
}

/**
 * Every message event whose identity can be filled in without touching content.
 *
 * @returns {Map<number, any>} fixed event by index
 * @param {any} events
 */
function identityEdits(events) {
  const edits = new Map();
  for (let index = 0; index < events.length; index += 1) {
    const fixed = withMessageIdentity(events[index]);
    if (fixed !== null) edits.set(index, fixed);
  }
  return edits;
}

/** Replay enough state to synthesize a valid tail. @param {any} events */
function tailState(events) {
  let turn = null;
  let step = null;
  const pending = new Set();
  let lastClosed = 0;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    switch (event?.type) {
      case 'turn/start':
        turn = event.data?.turn ?? turn;
        step = null;
        pending.clear();
        break;
      case 'turn/end':
        turn = null;
        step = null;
        pending.clear();
        break;
      case 'step/start':
        step = event.data?.step ?? step;
        pending.clear();
        break;
      case 'step/end':
        step = null;
        pending.clear();
        break;
      case 'assistant/message': {
        const content = Array.isArray(event.data?.message?.content) ? event.data.message.content : [];
        for (const block of /** @type {any[]} */ (content)) {
          if (block?.type === 'tool-call' && typeof block.id === 'string') pending.add(block.id);
        }
        break;
      }
      case 'tool/result': {
        const callId = event.data?.message?.toolCallId;
        if (typeof callId === 'string') pending.delete(callId);
        break;
      }
      default:
        break;
    }
    if (turn === null && step === null) lastClosed = index + 1;
  }
  const last = events.at(-1);
  return { turn, step, pending, lastClosed, lastSeq: last?.seq ?? -1, lastTime: last?.time ?? Date.now() };
}

/** Synthetic closers when the installed DSH helpers are unavailable. @param {any} events */
function fallbackTailClosers(events) {
  const state = tailState(events);
  if (state.turn === null && state.step === null) return [];
  if (state.pending.size > 0) return null;
  const closers = [];
  let seq = state.lastSeq + 1;
  if (state.step !== null && state.turn !== null) {
    closers.push({ type: 'step/end', seq, time: state.lastTime, data: { turn: state.turn, step: state.step } });
    seq += 1;
  }
  if (state.turn !== null) {
    closers.push({ type: 'turn/end', seq, time: state.lastTime, data: { turn: state.turn, reason: { kind: 'interrupted' } } });
  }
  return closers;
}

/** Tail closers from DSH itself when available, else the local equivalent. @param {any} events @param {any} validator */
function tailClosers(events, validator) {
  if (events.length === 0) return [];
  if (validator?.closers) {
    try {
      return validator.closers(events);
    } catch {
      return null;
    }
  }
  return fallbackTailClosers(events);
}

/**
 * Build a repaired event list for the first invalid event.
 *
 * @returns {Promise<null | {strategy: 'identity'|'salvage'|'truncate', events: any[],
 *   edits: Map<number, object>, closers: object[], dropped: number, keep?: number, [key: string]: any}>}
 * @param {any} header
 * @param {any} events
 * @param {any} badIndex
 * @param {any} strategy
 * @param {any} validator
 */
export async function buildPlan(header, events, badIndex, strategy, validator) {
  // Cheapest fix first: a message that only lacks its identity is repaired in
  // place, so no event is dropped and no text changes.
  if (strategy === 'auto' || strategy === 'identity') {
    const edits = identityEdits(events);
    if (edits.size > 0) {
      const candidate = events.slice();
      for (const [index, event] of edits) candidate[index] = event;
      const structural = await validateSessionArtifact(header, candidate, validator);
      if (structural.ok && validateMessageShapes(candidate).ok) {
        return {
          strategy: 'identity', events: candidate, keep: events.length,
          edits, closers: [], dropped: 0,
        };
      }
    }
    if (strategy === 'identity') return null;
  }

  if (strategy === 'auto' || strategy === 'salvage') {
    const edits = salvageNotices(events);
    if (edits.size > 0) {
      const candidate = events.slice();
      for (const [index, event] of edits) candidate[index] = event;
      const validation = await validateSessionArtifact(header, candidate, validator);
      if (validation.ok) {
        return {
          strategy: 'salvage', events: candidate, keep: events.length,
          edits, closers: [], dropped: 0,
        };
      }
    }
    if (strategy === 'salvage') return null;
  }

  let cut = badIndex;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // A zero cut would "repair" by deleting every event and writing only
    // closers; that is data loss, not a recovery plan.
    if (cut <= 0) return null;
    const prefix = events.slice(0, cut);
    // The surviving prefix can itself contain messages without ids. Apply the
    // same identity edits before validation; otherwise a log with a gap and a
    // missing id plans "truncate" but can never pass the post-write shape check.
    const prefixEdits = identityEdits(prefix);
    const repairedPrefix = prefix.slice();
    for (const [index, event] of prefixEdits) repairedPrefix[index] = event;
    const closers = tailClosers(repairedPrefix, validator);
    if (closers !== null) {
      const candidate = repairedPrefix.concat(closers);
      const validation = await validateSessionArtifact(header, candidate, validator);
      if (validation.ok && validateMessageShapes(candidate).ok) {
        return {
          strategy: 'truncate',
          events: candidate,
          keep: cut,
          edits: prefixEdits,
          closers,
          dropped: Math.max(0, events.length - candidate.length),
        };
      }
    }
    const state = tailState(prefix);
    if (state.lastClosed <= 0 || state.lastClosed >= cut) return null;
    cut = state.lastClosed;
  }
  return null;
}

// ---- writing -------------------------------------------------------------
