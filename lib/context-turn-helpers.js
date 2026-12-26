/**
 * Turn-text and session-history helpers for context management.
 *
 * These functions read DSH session events/messages only; they do not touch
 * the memory store or the tool execution context.
 */
import { ownEventsOf } from './own-events.js';
import { isContinuationRequest, isExplicitNewTask, isTaskFollowUp } from './context-topical-clear.js';

  const HARNESS_USER_RE = /^(Time sampled while preparing turn|This is an automatically generated checkpoint|Current runtime context|Current working directory|Current DSH file policy|Current DSH implementation checkout|Browser time zone|Elapsed since|Updated Tool Schemas)/i;

  /**
   * Is this source one of the plugin's own injected notices?
   *
   * The tag is the contract: a notice is model-visible but must never be read
   * back as genuine user input (anchor/trigger/profile carriers rely on it).
   *
   * @param {any} source
   */
export const isAuthoredNotice = (source) => source?.kind === 'ai-for-memory';

  /**
   * @param {any} event
   * @returns {string}
   */
export const textOfUserEvent = (event) => {
    const content = event?.data?.content;
    if (!Array.isArray(content)) return '';
    return content.filter((item) => item && item.type === 'text').map((item) => item.text ?? '').join('\n').trim();
  };

  /**
   * @param {any} message
   * @returns {string}
   */
export const textOfUserMessage = (message) => {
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
export const toolResultText = (data) => {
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
export const isHarnessText = (text) => {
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
export const stepContextText = (payload) => {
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
export const factAlreadyVisible = (hit, contextText) => {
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
export const incomingRequestText = (payload) => {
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
export const deriveTaskAnchor = (session) => {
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
      if (isExplicitNewTask(text)
        || (!isContinuationRequest(text) && !isTaskFollowUp(text))) {
        found = { text, turn: currentTurn };
      }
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
export const visibleNoticeOf = (session, match) => {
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
 * Last real user message sequence in this session, for reset suppression.
 *
 * @param {any} events
 * @returns {number}
 */
export const latestUserSeq = (events) => {
  for (let index = (events?.length ?? 0) - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== 'user/message') continue;
    if (isAuthoredNotice(event?.data?.source)) continue;
    if (Number.isInteger(event.seq)) return event.seq;
  }
  return -1;
};
