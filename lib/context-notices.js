/**
 * Context notices, request anchors and user-profile injection.
 *
 * All injected blocks use the same ai-for-memory notice carrier; task state
 * and session stores are injected by the orchestrator so this module stays
 * independent of hook wiring.
 */
import { randomUUID } from 'node:crypto';

import { memoryContext, writeSource } from './memory-context.js';
import { clip, clipBoth } from './text.js';
import { renderUserLayer, resolveUserProfiles } from './user-profile.js';
import { wrapMemoryData } from './egress.js';
import { deriveWorkState } from './work-state.js';
import { ownEventsOf } from './own-events.js';
import {
  incomingRequestText,
  isAuthoredNotice,
  isHarnessText,
  latestUserSeq,
  stepContextText,
  textOfUserEvent,
  visibleNoticeOf,
} from './context-turn-helpers.js';
import { isContinuationRequest } from './context-topical-clear.js';

/** A single turn with many tool steps gets a quiet task reminder at each multiple. */
const LONG_STEP_ANCHOR_EVERY = 16;

/**
 * @param {{
 *   config: any,
 *   deps: any,
 *   runtime: any,
 *   anchorState: Map<string, any>,
 *   taskStateOf: (session: any) => any,
 *   storeOfSession: (session: any) => any,
 *   noteInjectedText: (session: any, text: string, source?: string) => any,
 * }} input
 */
export function createContextNotices(input) {
  const { config, deps, runtime, anchorState, taskStateOf, storeOfSession, noteInjectedText } = input;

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
   * Very long tool loops can drift without ever crossing the token budget and
   * therefore never reach a task brief. At fixed step multiples, restate the
   * durable task and its latest user supplement once. This is deliberately
   * rare and explicitly says it is not a new request: the old per-step anchor
   * made the model answer the reminder instead of continuing its tool call.
   *
   * @param {any} session
   * @param {any} payload
   */
  const maybeLongStepAnchor = async (session, payload) => {
    if (config.requestAnchor === false || payload?.signal?.aborted) return;
    if (session?.header?.parentSession) return;
    const step = Number(payload?.step);
    if (!Number.isFinite(step) || step <= 1 || step % LONG_STEP_ANCHOR_EVERY !== 0) return;
    if (incomingRequestText(payload) !== '') return;
    const state = taskStateOf(session);
    const anchorText = String(state.task ?? '').trim();
    if (anchorText === '') return;
    const latest = String(state.latestRequest ?? '').trim();
    const supplement = latest !== '' && latest !== anchorText && !isContinuationRequest(latest)
      ? latest : '';
    let todoLine = '';
    try {
      const workStore = storeOfSession(session);
      const existing = workStore && typeof workStore.loadWorkState === 'function'
        ? workStore.loadWorkState() : null;
      const work = deriveWorkState(ownEventsOf(session), {
        existing,
        minTurn: Number.isInteger(state.taskTurn) ? state.taskTurn : null,
      });
      if (work.todos.length > 0) {
        todoLine = `\n当前待办：${clip(work.todos.map((item) => clip(item, 120)).join('；'), 300)}`;
      }
    } catch {
      // The reminder is advisory; a failed derivation must not block the step.
    }
    const text = `【长步骤任务提醒】当前任务：${clip(anchorText, 260)}`
      + (supplement === '' ? '' : `\n最近用户补充：${clipBoth(supplement, 200)}`)
      + todoLine
      + `\n当前是第 ${step} 步。这是内部进度提醒，不是新的用户请求；不要回答这条提醒，也不要重做已经完成的步骤。`
      + '请对照当前任务和最近用户补充，继续执行你正在进行的步骤。';
    const existing = visibleNoticeOf(session, (summary) => summary === '长步骤任务提醒');
    if (existing && existing.text === text) return;
    if (!existing) {
      const normalizedAnchor = anchorText.replace(/\s+/g, ' ').trim().toLowerCase();
      if (normalizedAnchor !== '' && stepContextText(payload).includes(normalizedAnchor.slice(0, 120))) return;
    }
    if (existing) {
      try {
        if (replaceOwnNotice(session, existing.seq, text, '长步骤任务提醒', 'anchor')) return;
      } catch {
        // Fall through to append if the old reminder cannot be replaced.
      }
    }
    if (appendNotice(session, { text, summary: '长步骤任务提醒' })) {
      noteInjectedText(session, text, 'anchor');
    }
  };

  return {
    maybeInjectUserProfile,
    appendNotice,
    replaceOwnNotice,
    maybeAnchorRequest,
    maybeLongStepAnchor,
  };
}
