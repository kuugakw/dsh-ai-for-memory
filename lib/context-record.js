/**
 * Shared archive-row helpers for the context layer and its range/index mixin.
 *
 * Kept outside the store layers so each layer can import them without creating
 * cross-layer dependencies.
 */

/**
 * Characters of the archive body a listing row carries.
 *
 * A row is rendered by the panel and by `context_list`, never fed back into a
 * request, so a preview is enough. The full body is read by `loadContext`.
 */
export const CONTEXT_LIST_TEXT_CHARS = 1200;

/**
 * A step-level pressure reset can produce an archive with no complete turns and
 * no text; its raw events are only the clear notices that later resets wrote.
 * Such a shell has nothing to restore. Archives that still contain tool calls
 * or developer messages are deliberately kept, even when turn_count is 0.
 *
 * @param {any} record
 * @returns {boolean}
 */
export function isEmptyContextShell(record) {
  if (!record) return false;
  if (Array.isArray(record.turns) && record.turns.length > 0) return false;
  if (Number(record.turn_count ?? 0) > 0 || Number(record.chars ?? 0) > 0) return false;
  const text = String(record.text ?? '').trim();
  // Never treat unknown body text as disposable. The only text a shell may
  // carry is the partial-reset placeholder.
  if (text !== '' && !/^（第 \d+ 轮进行中/.test(text)) return false;
  const raw = Array.isArray(record.raw_events) ? record.raw_events : [];
  if (raw.length === 0) return true;
  return raw.every((/** @type {any} */ event) => event?.type === 'user/message'
    && event?.data?.source?.kind === 'ai-for-memory');
}
