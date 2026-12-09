/**
 * Automatic mode: turn a finished conversation window into one digest entry.
 *
 * The listener receives committed Session events, so nothing here needs the
 * model to call a tool. Only completed turns are considered; a digest is built
 * from the last `rounds` turns that actually carry text.
 */

import { clipBoth } from './util.js';

/** Extract text blocks from a user or assistant message. */
/** @param {any} message */
export function textOfMessage(message) {
  if (!message || typeof message !== 'object') return '';
  const content = message.content;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

/**
 * Parse one closed turn (`turn/start` … `turn/end`) into digest form.
 *
 * Shared by the forward scan and the backward tail walk so both read a turn the
 * same way; returns null when the turn carries no text.
 *
 * @param {Array<{type: string, data: any}>} list
 * @param {number} from - index of its `turn/start`
 * @param {number} to - index of its `turn/end`
 * @returns {{turn: number, user: string, assistant: string}|null}
 */
function parseDigestTurn(list, from, to) {
  /** @type {any} */
  let current = null;
  for (let index = from; index <= to; index += 1) {
    const event = list[index];
    if (!event || typeof event.type !== 'string') continue;
    const data = event.data ?? {};
    if (event.type === 'turn/start') {
      current = { turn: Number.isInteger(data.turn) ? data.turn : null, user: '', assistant: '' };
    } else if (event.type === 'user/message' && current) {
      // Clear/anchor notes are plugin-authored; they must not enter the
      // automatic digest (which later feeds knowledge extraction).
      if (data?.source?.kind === 'ai-for-memory') continue;
      const text = textOfMessage(data);
      if (text) current.user = current.user ? `${current.user}\n${text}` : text;
    } else if (event.type === 'assistant/message' && current) {
      // Keep the last assistant text of the turn; tool calls are noise here.
      const text = textOfMessage(data.message ?? data);
      if (text) current.assistant = text;
    } else if (event.type === 'turn/end' && current) {
      if (Number.isInteger(data.turn)) current.turn = data.turn;
      return current.user || current.assistant ? current : null;
    }
  }
  return null;
}

/**
 * Build a compact digest of the last N completed turns.
 *
 * The output is bounded by `maxChars` (the store's `maxContentChars` budget).
 * AutoEveryRounds can be 100 and each turn used to add ~660 chars, so the old
 * fixed clipping overflowed the default 20k store limit and `stage()` threw.
 *
 * Only the newest `rounds` text-bearing turns matter, so the scan walks
 * backwards from the last `turn/end` and stops once it has them: the digest
 * used to re-read the whole session log on every tidy pass (6.3 ms on a
 * 176k-event log), which made the plugin slower as the conversation grew.
 *
 * @param {Array<{type: string, data: any}>} events - committed session events.
 * @param {number} rounds - how many completed turns to include.
 * @param {number} [maxChars] - hard cap for the whole digest.
 * @returns {string|null} the digest text, or null when nothing useful exists.
 */
export function collectTurnDigest(events, rounds, maxChars = 20000) {
  const list = Array.isArray(events) ? events : [];
  const want = Math.max(1, Math.floor(Number.isFinite(Number(rounds)) ? Number(rounds) : 1));
  /** @type {Array<any>} newest first while collecting */
  const complete = [];

  let end = list.length - 1;
  while (end >= 0 && list[end]?.type !== 'turn/end') end -= 1;
  while (end >= 0 && complete.length < want) {
    let start = end - 1;
    while (start >= 0 && list[start]?.type !== 'turn/start') start -= 1;
    if (start < 0) break;
    const turn = parseDigestTurn(list, start, end);
    if (turn) complete.push(turn);
    end = start - 1;
    while (end >= 0 && list[end]?.type !== 'turn/end') end -= 1;
  }
  complete.reverse();

  const selected = complete.slice(-want);
  if (selected.length === 0) return null;
  // Fixtures and synthetic logs may omit `data.turn`; real sessions carry it on
  // both `turn/start` and `turn/end`. Number the unnamed ones sequentially so
  // the header still reads "第 a-b 轮"; a log whose last turns all lack
  // `data.turn` is numbered from 1 rather than by its absolute turn offset, and
  // that only changes the label, never which turns are digested.
  let previous = null;
  for (const turn of selected) {
    if (!Number.isInteger(turn.turn)) turn.turn = previous === null ? 1 : previous + 1;
    previous = turn.turn;
  }

  const budget = Number.isFinite(maxChars) && Number(maxChars) > 64
    ? Math.floor(Number(maxChars))
    : 20000;
  const first = selected[0].turn;
  const last = selected[selected.length - 1].turn;
  const header = `自动记忆 · 第 ${first}-${last} 轮`;
  // Leave room for the header and per-turn labels. Split each turn's share
  // roughly 40/60 between the user and the assistant, matching the old caps.
  const perTurn = Math.max(40, Math.floor((budget - header.length - 1) / selected.length));
  const lines = [header];
  for (const turn of selected) {
    if (turn.user) lines.push(`[用户] ${clipBoth(turn.user, Math.max(20, Math.floor(perTurn * 0.4)))}`);
    if (turn.assistant) lines.push(`[助手] ${clipBoth(turn.assistant, Math.max(20, Math.floor(perTurn * 0.6)))}`);
  }
  const output = lines.join('\n');
  return output.length <= budget ? output : output.slice(0, budget);
}
