// @ts-check
/**
 * Deterministic capture of explicit user memory requests.
 *
 * This is purposefully narrower than general knowledge extraction: only a
 * user message that clearly says "remember / from now on / we agreed / you
 * must" is captured, and it always enters the pending-review queue. It never
 * becomes a verified fact without the user's later acceptance.
 */
import { hash40 } from './ids.js';
import { redactSecrets } from './redaction.js';

const PREFIX_PATTERNS = [
  /^(?:请你?|麻烦你?|帮我|给我|你)?(?:一定要|务必)?(?:记住|记下来|记一下|记录一下|别忘了|不要忘了|提醒我)(?:一下)?[：:，,、\s-]*(.+)$/iu,
  /^(?:please\s+)?remember(?:\s+that)?(?:\s*[:,]\s*|\s+)(.+)$/iu,
];

const DIRECTIVE_PATTERNS = [
  /^(?:以后|今后|之后)(?:都|也|一律|统一|一直|必须|不要|不能|要|请|用|按|采用)/u,
  /^(?:我们)?(?:约定|说好|讲好|定个?规矩|规范是|规则是|原则是)/u,
  /^(?:必须|禁止|一律|统一)/u,
  /^(?:from now on|going forward|always|never)\b/iu,
];

/**
 * Extract one candidate from an explicit user request, or null.
 *
 * @param {string} raw
 * @returns {{text: string, category: string, reason: string} | null}
 */
export function extractExplicitMemory(raw) {
  const input = String(raw ?? '').trim();
  if (input === '') return null;
  let text = '';
  let matchedPrefix = false;
  for (const pattern of PREFIX_PATTERNS) {
    const match = input.match(pattern);
    if (!match) continue;
    text = String(match[1] ?? '').trim();
    matchedPrefix = true;
    break;
  }
  if (!matchedPrefix) {
    if (!DIRECTIVE_PATTERNS.some((pattern) => pattern.test(input))) return null;
    text = input;
  }
  // Questions such as "你还记得吗" or "以后为什么不能…?" are not commitments.
  if (/[?？]$/.test(text) || /^(?:吗|了吗|没|没有|什么|怎么|哪)/u.test(text)) return null;
  text = text.replace(/^[\s"'“”‘’`]+|[\s"'“”‘’`]+$/gu, '').replace(/\s+/g, ' ').trim();
  if (text.length < 4) return null;
  const clipped = text.slice(0, 800);
  const category = /必须|不要|不能|禁止|一律|永远|以后|今后|约定|规范|规则|原则|always|never|from now on|going forward/iu.test(clipped)
    ? 'workflow_rules'
    : 'project_facts';
  return { text: clipped, category, reason: 'explicit-user-capture' };
}

/**
 * Queue an explicit user request as a pending candidate. Returns null when
 * the message is not an explicit memory request, contains only a duplicate of
 * an already verified fact, or the store has no review queue.
 *
 * @param {{store: any, sessionId?: string, turn?: number|null, text: string}} input
 * @returns {{candidate: any, created: boolean} | null}
 */
export function captureExplicitMemory(input) {
  const extracted = extractExplicitMemory(input?.text ?? '');
  if (!extracted || !input?.store || typeof input.store.queueKnowledgeCandidate !== 'function') return null;
  const text = redactSecrets(extracted.text);
  if (text.trim() === '') return null;
  let documents = [];
  if (typeof input.store.documents === 'function') {
    try {
      documents = input.store.documents();
    } catch {
      documents = [];
    }
  }
  if (documents.some((/** @type {any} */ doc) => doc?.verified === true
    && String(doc.text ?? '').replace(/\s+/g, ' ').trim() === text)) return null;
  if (typeof input.store.pendingPromotions === 'function') {
    try {
      const existing = input.store.pendingPromotions()
        .find((/** @type {any} */ row) => String(row.text ?? '').replace(/\s+/g, ' ').trim() === text);
      if (existing) return { candidate: existing, created: false };
    } catch {
      // A damaged queue should fail open for capture rather than block the turn.
    }
  }
  const session = String(input.sessionId ?? '');
  const turn = Number.isFinite(Number(input.turn)) ? Number(input.turn) : 0;
  const sourceRef = `explicit:${session}:${turn}:${hash40(text).slice(0, 12)}`;
  const candidate = input.store.queueKnowledgeCandidate({
    text,
    category: extracted.category,
    source: 'user',
    source_ref: sourceRef,
    tags: ['explicit-capture'],
    confidence: 0.9,
    provenance: 'user',
    verified: false,
    reason: extracted.reason,
  });
  if (!candidate) return null;
  return { candidate, created: Number(candidate.seen_count) === 1 };
}
