/**
 * Prefix reset planning: which surface nodes a clear may drop while keeping
 * the recent turns, and the embedding-based turn selection used by topical clears.
 *
 * Split out of context-management.js; the public API stays re-exported there.
 */

import { embed } from './external.js';
import { cosine } from './vector.js';
import { textOfTurn } from './similarity.js';

/**
 * @param {any} session
 * @param {any} turns
 * @param {any} [options]
 */
export function planPrefixReset(session, turns, options = 1) {
  const resolved = typeof options === 'number'
    ? { keepRecentTurns: options, keepRecentSteps: 0 }
    : (options && typeof options === 'object' ? options : {});
  const nodes = session?.surface && Array.isArray(session.surface.nodes)
    ? /** @type {any[]} */ (session.surface.nodes) : null;
  if (!nodes || nodes.length <= 1) return null;
  const position = new Map();
  nodes.forEach((seq, index) => position.set(seq, index));
  // Internal pressure trimming may pass 0: the running turn's request is still
  // preserved by the in-flight preamble path, while at turn/end the whole
  // completed window is allowed to leave. The public config keeps 1 as its
  // minimum.
  const keepTurnCount = Math.max(0, Number.isFinite(Number(resolved.keepRecentTurns))
    ? Number(resolved.keepRecentTurns) : 1);
  const keepStepCount = Math.max(0, Number.isFinite(Number(resolved.keepRecentSteps))
    ? Number(resolved.keepRecentSteps) : 0);
  const list = Array.isArray(turns) ? turns : [];
  /** Surface addresses of one turn, including same-position tool-result replacements. */
  const surfaceSeqsOf = /** @param {any} turn */ (turn) =>
    Array.isArray(turn?.surfaceSeqs) ? turn.surfaceSeqs : (Array.isArray(turn?.seqs) ? turn.seqs : []);
  const completed = list.filter((turn) => turn.inFlight !== true);
  const inFlight = list.filter((turn) => turn.inFlight === true);
  const keptTurns = [
    ...completed.slice(Math.max(0, completed.length - keepTurnCount)),
    ...inFlight,
  ];
  // Node 0 is the system prompt whenever it holds one, and a clear never
  // shadows it; a session whose first node is already a message may clear from 0.
  const eventAt = typeof session.eventAt === 'function'
    ? /** @param {any} seq */ (seq) => session.eventAt(seq)
    : /** @returns {undefined} */ () => undefined;
  const head = eventAt(nodes[0]);
  const firstClearIndex = head && head.type === 'system/message' ? 1 : 0;

  // The kept block starts at the earliest still-visible node of any kept turn.
  // A kept turn that is already fully shadowed contributes nothing.
  let keepIndex = nodes.length;
  const keptCompleted = keptTurns.filter((turn) => turn.inFlight !== true);
  for (const turn of keptCompleted) {
    for (const seq of surfaceSeqsOf(turn)) {
      const index = position.get(seq);
      if (index !== undefined && index < keepIndex) keepIndex = index;
    }
  }
  // Step granularity inside the running turn: keep only its newest steps, and
  // cut at the first surface node of the earliest kept step.
  if (keepStepCount > 0 && inFlight.length > 0) {
    for (const turn of inFlight) {
      const stepStart = new Map();
      // A real user message carries no turn/step of its own, so the running
      // turn's first node has to come from its collected `seqs`, not from
      // `data.turn` on individual events.
      let turnFirst = nodes.length;
      for (const seq of surfaceSeqsOf(turn)) {
        const index = position.get(seq);
        if (index !== undefined && index < turnFirst) turnFirst = index;
      }
      for (let index = firstClearIndex; index < nodes.length; index += 1) {
        const event = eventAt(nodes[index]);
        if (!event || event.data?.turn !== turn.turn) continue;
        const step = Number(event.data?.step);
        if (!Number.isInteger(step)) continue;
        if (!stepStart.has(step)) stepStart.set(step, index);
      }
      const steps = [...stepStart.keys()].sort((left, right) => left - right);
      if (steps.length <= keepStepCount || steps.length === 0) {
        // Too few steps to trim: keep the whole running turn. Without this the
        // second reset would clear the steps the first one deliberately kept.
        if (turnFirst < keepIndex) keepIndex = turnFirst;
        continue;
      }
      // Prefer the newest kept step boundary. A boundary right after an
      // assistant message that still owns tool calls is unsafe: the matching
      // results live in the next step, so the range would end in an unanswered
      // call. Step back one step instead of skipping the trim: giving up here
      // would leave keepIndex at the end and clear the whole running turn.
      let safeCut = null;
      for (let pick = steps.length - keepStepCount; pick >= 0; pick -= 1) {
        const candidate = stepStart.get(steps[pick]);
        if (!Number.isInteger(candidate) || candidate <= firstClearIndex) break;
        const before = eventAt(nodes[candidate - 1]);
        const ownsToolCalls = before?.type === 'assistant/message'
          && Array.isArray(before.data?.message?.content)
          && (/** @type {any[]} */ (before.data.message.content)).some((block) => block?.type === 'tool-call');
        if (!ownsToolCalls) {
          safeCut = candidate;
          break;
        }
      }
      if (safeCut !== null) {
        if (safeCut < keepIndex) keepIndex = safeCut;
      } else if (turnFirst < keepIndex) {
        // Even the earliest step boundary is unsafe (or starts at the clear
        // boundary): keep the whole running turn rather than clearing it down
        // to the request, which is what the old `continue` fallback did.
        keepIndex = turnFirst;
      }
    }
  }
  if (keepIndex <= firstClearIndex) return null;
  // Keep the running turn's preamble: its user request and the harness
  // reminders that arrived with it are the only copy of what this task *is*.
  // The raw steps are what grows, so a mid-task clear starts at the first
  // assistant node of the running turn and leaves the request itself visible
  // (in the transcript as well as to the model).
  let clearFromIndex = firstClearIndex;
  if (inFlight.length > 0) {
    const runningTurn = inFlight[inFlight.length - 1].turn;
    for (let index = firstClearIndex; index < keepIndex; index += 1) {
      const event = eventAt(nodes[index]);
      if (event?.type === 'assistant/message' && event.data?.turn === runningTurn) {
        clearFromIndex = index;
        break;
      }
    }
  }
  if (keepIndex <= clearFromIndex) return null;
  // A prefix that holds nothing but the plugin's own notices is usually not
  // worth a replacement: it would archive a note and write a new one, forever.
  // The exception is a window whose kept block already includes a completed
  // turn. Then the earlier brief is stale — the task has moved past the cut it
  // describes — and refreshing it is exactly what keeps the anchor alive; the
  // newest completed turn is the boundary that changes only at `turn/end`, so
  // this cannot fire once per step inside one turn.
  let hasRealContent = false;
  const rangeNodes = nodes.slice(clearFromIndex, keepIndex);
  for (const seq of rangeNodes) {
    const event = eventAt(seq);
    if (event?.data?.source?.kind !== 'ai-for-memory') { hasRealContent = true; break; }
  }
  if (!hasRealContent && keptCompleted.length === 0) return null;
  const startSeq = rangeNodes[0];
  const endSeq = rangeNodes[rangeNodes.length - 1];
  // A previous brief written by `ai-for-memory` is one node and can sit at
  // `clearFromIndex`, so its seq may be newer than the ordinary events that
  // follow it. Validate the range by position; replacing by seq is unaffected.
  if (!Number.isInteger(startSeq) || !Number.isInteger(endSeq) || keepIndex - 1 < clearFromIndex) return null;
  // Only fully completed turns are archived as turns: a running turn is cut in
  // the middle, and its kept tail is still in the window, so listing it as
  // "cleared" would duplicate it on restore. Its removed steps are still kept
  // in `raw_events`.
  const cleared = list.filter((turn) => turn.inFlight !== true
    && surfaceSeqsOf(turn).some(/** @param {number} seq */ (seq) => rangeNodes.includes(seq)));
  return {
    keptTurns,
    clearedTurns: cleared,
    currentTurn: inFlight.length > 0 ? inFlight[inFlight.length - 1].turn : null,
    run: {
      turns: cleared,
      seqs: nodes.slice(clearFromIndex, keepIndex),
      startSeq,
      endSeq,
      startIdx: clearFromIndex,
      endIdx: keepIndex - 1,
      chars: cleared.reduce((sum, turn) => sum + Number(turn.chars ?? 0), 0),
      similarity: 0,
    },
  };
}

/**
 * @param {any} ctx
 * @param {any} config
 * @param {any} deps
 * @param {any} runtime
 */
/**
 * Embedding-backed topical selection for context clearing. The lexical
 * `selectTurnsByTopic` threshold (0.05) is not comparable to cosine, so this
 * uses a separate, deliberately conservative cosine floor. Returns null when
 * the embedding call fails, letting the caller fall back to the local rule.
 *
 * @param {any[]} turns
 * @param {any} options
 * @param {any} endpoint
 * @returns {Promise<any|null>}
 */
export async function selectTurnsByEmbedding(turns, options, endpoint) {
  const list = Array.isArray(turns) ? turns.filter((turn) => turn && typeof turn === 'object') : [];
  if (list.length === 0) return null;
  const keepRecent = Math.round(Math.max(1, Math.min(50, Number(options.keepRecent) || 2)));
  const anchorTurns = Math.round(Math.max(1, Math.min(10, Number(options.anchorTurns) || 2)));
  const threshold = Math.max(0.01, Math.min(0.99, Number(options.embeddingThreshold) || 0.55));
  const anchorStart = Math.max(0, list.length - Math.min(anchorTurns, list.length));
  const anchorItems = list.slice(anchorStart).map((turn) => ({ turn, text: textOfTurn(turn) }))
    .filter((item) => item.text.trim() !== '');
  if (anchorItems.length === 0) return null;
  const keepEdge = Math.max(0, list.length - keepRecent);
  const candidates = [];
  for (let index = 0; index < keepEdge; index += 1) {
    const text = textOfTurn(list[index]);
    if (text.trim() !== '') candidates.push({ turn: list[index], text });
  }
  if (candidates.length === 0) return null;
  const texts = [...anchorItems.map((item) => item.text), ...candidates.map((item) => item.text)];
  const embedded = await embed(endpoint, texts, options.fetchImpl);
  if (embedded.ok !== true || !Array.isArray(embedded.vectors)
    || embedded.vectors.length !== texts.length) return null;
  const keep = [];
  const clear = [];
  for (let index = 0; index < list.length; index += 1) {
    if (index >= keepEdge) {
      keep.push({ ...list[index], similarity: 1, keptBy: 'recent' });
      continue;
    }
    const candidateIndex = candidates.findIndex((item) => item.turn === list[index]);
    const vector = embedded.vectors[anchorItems.length + candidateIndex];
    let score = 0;
    if (candidateIndex >= 0 && Array.isArray(vector)) {
      for (let anchor = 0; anchor < anchorItems.length; anchor += 1) {
        score = Math.max(score, cosine(vector, embedded.vectors[anchor]) || 0);
      }
    }
    if (score >= threshold) keep.push({ ...list[index], similarity: score, keptBy: 'embedding' });
    else clear.push({ ...list[index], similarity: score, keptBy: 'embedding' });
  }
  return {
    keep,
    clear,
    anchors: anchorItems.map((item) => item.turn.turn),
    threshold,
    keepRecent,
    via: 'embedding',
  };
}
