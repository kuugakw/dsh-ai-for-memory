/**
 * Automatic mode: turn a finished conversation window into one digest entry.
 *
 * The listener receives committed Session events, so nothing here needs the
 * model to call a tool. Only completed turns are considered; a digest is built
 * from the last `rounds` turns that actually carry text.
 */

import { clip } from './util.js';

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
 * Build a compact digest of the last N completed turns.
 *
 * The output is bounded by `maxChars` (the store's `maxContentChars` budget).
 * AutoEveryRounds can be 100 and each turn used to add ~660 chars, so the old
 * fixed clipping overflowed the default 20k store limit and `stage()` threw.
 *
 * @param {Array<{type: string, data: any}>} events - committed session events.
 * @param {number} rounds - how many completed turns to include.
 * @param {number} [maxChars] - hard cap for the whole digest.
 * @returns {string|null} the digest text, or null when nothing useful exists.
 */
export function collectTurnDigest(events, rounds, maxChars = 20000) {
  const complete = [];
  let current = null;

  for (const event of events ?? []) {
    if (!event || typeof event.type !== 'string') continue;
    const data = event.data ?? {};
    if (event.type === 'turn/start') {
      current = { turn: Number.isInteger(data.turn) ? data.turn : complete.length + 1, user: '', assistant: '' };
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
      if (current.user || current.assistant) complete.push(current);
      current = null;
    }
  }

  const selected = complete.slice(-Math.max(1, rounds));
  if (selected.length === 0) return null;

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
    if (turn.user) lines.push(`[用户] ${clip(turn.user, Math.max(20, Math.floor(perTurn * 0.4)))}`);
    if (turn.assistant) lines.push(`[助手] ${clip(turn.assistant, Math.max(20, Math.floor(perTurn * 0.6)))}`);
  }
  const output = lines.join('\n');
  return output.length <= budget ? output : output.slice(0, budget);
}
