/**
 * Context archiving: turn a conversation window into a durable context record
 * that can be restored into a later step, and pick the turns that a
 * similarity-aware clear is allowed to remove.
 *
 * This is the piece that makes the plugin a context-window tool rather than a
 * note taker: `collectTurns` reads completed turns (with the session event
 * sequences they occupy), `snapshotOfTurns` records exactly the turns being
 * removed so `restore` can bring them back, and `formatRestoreContext` renders
 * the archive back into a model-facing message.
 */

import { textOfMessage } from './auto.js';
import { tagMemory } from './egress.js';
import { clip, clipBoth } from './text.js';
import { formatWorkState } from './work-state.js';

/** Event types that occupy a position on the model-visible surface. */
const SURFACE_EVENT_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
]);

/** Tool output is archived raw, but this is how much of one result a restore renders. */
const TOOL_RESULT_RENDER_LIMIT = 8 * 1024;

/**
 * How much of one step's archived reasoning a restore renders.
 *
 * The whole point of the excerpt is context, not the reasoning itself: one or
 * two sentences are enough to show what the step was answering, while a long
 * chain of thought would refill the window the clear just freed.
 */
const REASONING_EXCERPT_PER_STEP = 200;

/**
 * Archived reasoning text of one assistant message.
 *
 * DSH logs `reasoning` content parts on assistant messages, and the raw archive
 * keeps them; a few providers also expose a top-level `reasoning` string. Both
 * shapes are accepted, and the whitespace is collapsed so one excerpt stays one
 * line (the restore page maps lines back to segments).
 *
 * @param {any} message
 * @returns {string}
 */
function reasoningTextOf(message) {
  if (!message || typeof message !== 'object') return '';
  /** @type {string[]} */
  const parts = [];
  if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (block && block.type === 'reasoning' && typeof block.text === 'string' && block.text.trim() !== '') {
        parts.push(block.text);
      }
    }
  }
  if (parts.length === 0 && typeof message.reasoning === 'string' && message.reasoning.trim() !== '') {
    parts.push(message.reasoning);
  }
  return parts.join('\n').replace(/\s+/g, ' ').trim();
}

/**
 * Trim one tool result to the render limit, keeping its head and saying so.
 *
 * The raw event row stored in `contexts/` stays complete; only the restored
 * text is capped, mirroring the `truncated` marker used elsewhere.
 *
 * @param {string} text
 * @returns {string}
 */
function capToolResult(text) {
  if (Buffer.byteLength(text, 'utf8') <= TOOL_RESULT_RENDER_LIMIT) return text;
  const marker = `\n…（工具结果已截断，原 ${text.length} 字符）`;
  const room = Math.max(0, TOOL_RESULT_RENDER_LIMIT - Buffer.byteLength(marker, 'utf8'));
  const head = Buffer.from(text, 'utf8').subarray(0, room).toString('utf8')
    .replace(/\uFFFD+$/u, '');
  return `${head}${marker}`;
}

/**
 * Collect completed turns from committed session events.
 *
 * Each turn carries the surface events originally appended during it (`seqs`),
 * not just the text-bearing ones: a live turn interleaves prompt refreshes
 * (`system/message`) and tool-catalog updates (`developer/message`) between
 * user, assistant and tool events. `surfaceSeqs` maps those addresses through
 * DSH's same-position tool-result replacements, so a pruned result still
 * counts as the visible slot of the turn that requested it. Clear-time range
 * replacement must cover every one of those slots.
 *
 * Events from a real session always carry `seq`; plain fixtures may omit it, in
 * which case `seqs` stays empty and surface-aware clearing skips that turn
 * instead of guessing.
 *
 * @param {Array<{type: string, data: any, seq?: number, surfaceOp?: any, sourceEventSeqs?: number[]}>} events
 * @param {{maxPerMessage?: number, [key: string]: any}} [options]
 * @returns {Array<{turn: number, user: string, assistant: string, text: string,
 *   topicText: string, chars: number, seqs: number[], surfaceSeqs: number[], inFlight?: true}>} oldest first
 */
export function collectTurns(events, options = /** @type {any} */ ({})) {
  const maxPerMessage = typeof options.maxPerMessage === 'number' && Number.isInteger(options.maxPerMessage) && options.maxPerMessage > 0
    ? options.maxPerMessage : 4000;

  const turns = [];
  /** @type {any} */
  let current = null;
  for (const event of events ?? []) {
    if (!event || typeof event.type !== 'string') continue;
    const data = event.data ?? {};
    if (event.type === 'turn/start') {
      current = {
        turn: Number.isInteger(data.turn) ? data.turn : turns.length + 1,
        user: '',
        notices: [],
        assistant: '',
        seqs: [],
      };
      continue;
    }
    if (!current) continue;

    // Appended surface nodes inside the turn belong to its range — including
    // the ones that carry no text of their own. A replacement (`surfaceOp:
    // { op: 'replace' }`) is different: DSH's tool-result pruner and native
    // compaction append it while a later turn is running, but it takes a
    // position in an older turn. Treating its seq as part of the current turn
    // makes that old slot look like the current turn's earliest visible node;
    // a prefix reset then cuts around it and can delete its assistant tool
    // call while leaving the replacement tool result behind. That orphans the
    // result and breaks the provider transcript. A replacement is never an
    // original event of the turn that happens to be running when it is written,
    // including this plugin's own clear notices: the surface scan in the clear
    // path finds those notices by their payload, not through `turn.seqs`.
    const replacement = event.surfaceOp !== undefined && event.surfaceOp !== 'append';
    if (SURFACE_EVENT_TYPES.has(event.type) && Number.isInteger(event.seq)) {
      if (!replacement) current.seqs.push(event.seq);
    }

    // A replacement rewrites an older turn's slot. It must not contribute text
    // (or a plugin notice) to the turn that happens to be running when the
    // replacement is appended; in particular a native-compaction checkpoint
    // would otherwise become part of `turn.user` and change topic selection.
    if (!replacement) {
      if (event.type === 'user/message') {
        const text = textOfMessage(data);
        if (text) {
          if (data?.source?.kind === 'ai-for-memory') {
            // Plugin notices are model-visible but they are not the user's own
            // words. Keep them in the archive as notices, never in `turn.user`,
            // which is the input to knowledge mining and "user rule" candidates.
            current.notices.push(text);
          } else {
            current.user = current.user ? `${current.user}\n${text}` : text;
          }
        }
      } else if (event.type === 'assistant/message') {
        const text = textOfMessage(data.message ?? data);
        if (text) current.assistant = text;
      }
    }
    if (event.type === 'turn/end') {
      if (Number.isInteger(data.turn)) current.turn = data.turn;
      if (current.user || current.assistant || current.notices.length > 0) {
        current.user = clipBoth(current.user, maxPerMessage);
        current.notices = current.notices.map(/** @param {any} notice */ (notice) => clip(notice, maxPerMessage));
        current.assistant = clipBoth(current.assistant, maxPerMessage);
        current.text = [current.user, ...current.notices, current.assistant]
          .filter(Boolean).join('\n');
        // Topic selection must compare the conversation itself, not the
        // plugin's own clear/task/memory notices. Identical notice templates
        // across unrelated turns made them look like the same topic and kept
        // stale context in the window. Notices remain in `text` for archives.
        current.topicText = [current.user, current.assistant]
          .filter(Boolean).join('\n');
        current.chars = current.text.length;
        turns.push(current);
      }
      current = null;
    }
  }

  // A save/clear can run before the current turn closes (for example on the
  // first turn of a session). That in-flight turn is exactly the context the
  // caller wants to preserve, so include it — but it is never a clear
  // candidate, because its surface range is still growing.
  if (current && (current.user || current.assistant || current.notices.length > 0)) {
    current.user = clipBoth(current.user, maxPerMessage);
    current.notices = current.notices.map(/** @param {any} notice */ (notice) => clip(notice, maxPerMessage));
    current.assistant = clipBoth(current.assistant, maxPerMessage);
    current.text = [current.user, ...current.notices, current.assistant]
      .filter(Boolean).join('\n');
    current.topicText = [current.user, current.assistant]
      .filter(Boolean).join('\n');
    current.chars = current.text.length;
    current.inFlight = true;
    turns.push(current);
  }

  // DSH's tool-result pruner replaces an old `tool/result` in place, at the
  // same surface position, and stamps the replacement with the original
  // turn/step. The replacement event was appended later (possibly during a
  // different turn), so it cannot be attributed to that later turn. Resolve
  // each pruned result slot to its final tool-result replacement instead:
  // `seqs` keeps the original append addresses, while `surfaceSeqs` tells a
  // clear which current address occupies the same slot. Other replacements
  // (clear notices, native compaction checkpoints, prompt refreshes) are not
  // followed: those really do remove the old turn's slots.
  const bySeq = new Map();
  for (const event of events ?? []) {
    if (event && Number.isInteger(event.seq)) bySeq.set(event.seq, event);
  }
  /** @type {Map<number, number>} */
  const prunedResultReplacement = new Map();
  for (const event of events ?? []) {
    if (event?.type !== 'tool/result' || event.surfaceOp?.op !== 'replace') continue;
    const sources = event.sourceEventSeqs;
    if (!Array.isArray(sources) || sources.length !== 1) continue;
    const originalSeq = sources[0];
    if (typeof originalSeq !== 'number') continue;
    const original = bySeq.get(originalSeq);
    if (original?.type !== 'tool/result'
      || original.data?.turn !== event.data?.turn
      || original.data?.step !== event.data?.step
      || event.surfaceOp.startSeq !== originalSeq
      || event.surfaceOp.endSeq !== originalSeq) continue;
    if (typeof event.seq !== 'number') continue;
    prunedResultReplacement.set(originalSeq, event.seq);
  }
  /** @type {Map<number, number>} */
  const terminalResult = new Map();
  const resolveResult = (/** @type {number} */ seq) => {
    const cached = terminalResult.get(seq);
    if (cached !== undefined) return cached;
    const seen = new Set();
    let current = seq;
    while (!seen.has(current)) {
      seen.add(current);
      const next = prunedResultReplacement.get(current);
      if (next === undefined) break;
      current = next;
    }
    terminalResult.set(seq, current);
    return current;
  };
  for (const turn of turns) {
    turn.surfaceSeqs = [...new Set(turn.seqs.map(resolveResult))];
  }

  return turns;
}

/**
 * Render one turn as the text a context record stores.
 *
 * @param {any} turn
 * @returns {string}
 */
function formatTurn(turn) {
  const lines = [`[第 ${turn.turn} 轮]`];
  if (turn.user) lines.push(`用户：${turn.user}`);
  if (Array.isArray(turn.notices) && turn.notices.length > 0) {
    lines.push(`便条：${turn.notices.join('\n')}`);
  }
  if (turn.assistant) lines.push(`助手：${turn.assistant}`);
  return lines.join('\n');
}

/**
 * Render one context archive as a readable Markdown document. This is the
 * human escape hatch when the original session log cannot be opened: the
 * archived turns are kept even when the LLM surface is gone.
 *
 * @param {any} record
 * @returns {string}
 */
export function formatContextMarkdown(record) {
  if (!record || typeof record !== 'object') return '# Context archive\n\n(empty archive)\n';
  const lines = [`# Context archive ${String(record.context_id ?? '')}`.trim()];
  const meta = [
    typeof record.label === 'string' && record.label !== '' ? `label: ${record.label}` : '',
    typeof record.created_at === 'string' && record.created_at !== '' ? `created: ${record.created_at}` : '',
    Number.isInteger(record.turn_from) ? `turns: ${record.turn_from}-${record.turn_to}` : '',
    Number.isFinite(record.chars) ? `chars: ${record.chars}` : '',
  ].filter(Boolean);
  if (meta.length > 0) lines.push('', meta.join(' · '));
  const turns = Array.isArray(record.turns) ? record.turns : [];
  for (const turn of turns) {
    lines.push('', `## Turn ${turn.turn ?? '?'}`);
    if (typeof turn.user === 'string' && turn.user !== '') lines.push('', '**User**', '', turn.user);
    for (const notice of Array.isArray(turn.notices) ? turn.notices : []) {
      if (typeof notice === 'string' && notice !== '') {
        lines.push('', '> Notice', '>', ...notice.split('\n').map((line) => `> ${line}`));
      }
    }
    if (typeof turn.assistant === 'string' && turn.assistant !== '') {
      lines.push('', '**Assistant**', '', turn.assistant);
    }
  }
  if (turns.length === 0 && typeof record.text === 'string' && record.text !== '') {
    lines.push('', record.text);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Render raw events as ordered segments, each tagged with its turn.
 *
 * Unlike `collectTurns`, this keeps `tool/call` arguments and
 * `developer/message` rows. Tool results are present but capped at 8 KiB here;
 * the stored `raw_events` field itself is untouched.
 *
 * @param {any} events
 * @param {Map<number, any>} [turnsByNumber] Turn text by number, used to fill
 *   turns whose raw events were byte-budgeted into stubs.
 * @param {{reasoningChars?: number}} [options] `reasoningChars` is the total
 *   excerpt budget for this page; 0 renders no reasoning at all.
 * @returns {Array<{text: string, turn: number|null, reasoning?: boolean}>}
 */
function renderRawSegmentEntries(events, turnsByNumber, options = /** @type {any} */ ({})) {
  /** @type {Array<{text: string, turn: number|null, reasoning?: boolean}>} */
  const segments = [];
  const list = Array.isArray(events) ? events : [];
  // Excerpts are assigned newest first: a small budget keeps the "why" of the
  // steps closest to the clear, and older reasoning degrades to nothing instead
  // of eating the turns it belongs to.
  const reasoningChars = Number.isFinite(options.reasoningChars) && Number(options.reasoningChars) > 0
    ? Math.floor(Number(options.reasoningChars)) : 0;
  /** @type {Map<number, string>} */
  const excerpts = new Map();
  let reasoningLeft = reasoningChars;
  for (let index = list.length - 1; index >= 0 && reasoningLeft > 0; index -= 1) {
    const event = list[index];
    if (!event || event.type !== 'assistant/message' || event.clipped === true) continue;
    const reasoning = reasoningTextOf(event.data?.message ?? event.data);
    if (reasoning === '') continue;
    const room = Math.min(REASONING_EXCERPT_PER_STEP, reasoningLeft);
    // clipBoth falls back to 400 below 8 chars; stop rather than overshoot. A
    // sliver of one sentence is noise anyway.
    if (room < 40) break;
    const excerpt = clipBoth(reasoning, room);
    excerpts.set(index, excerpt);
    reasoningLeft -= excerpt.length;
  }
  /** Turns that already produced a segment, so a stub never doubles one. */
  const renderedTurns = new Set();
  /** @param {string} text @param {any} turn @param {boolean} [reasoning] */
  const push = (text, turn, reasoning = false) => {
    segments.push({
      text,
      turn: Number.isInteger(turn) ? turn : null,
      ...(reasoning ? { reasoning: true } : {}),
    });
    if (Number.isInteger(turn)) renderedTurns.add(turn);
  };
  for (let index = 0; index < list.length; index += 1) {
    const event = list[index];
    if (!event || typeof event.type !== 'string') continue;
    const data = event.data ?? {};
    // Stubs carry `turn` at the top level; live events carry it in `data`.
    const eventTurn = Number.isInteger(data.turn)
      ? data.turn : (Number.isInteger(event.turn) ? event.turn : null);
    if (event.clipped === true) {
      // The body was byte-budgeted out of `raw_events`, but `turns` keeps the
      // readable text: a restore that skipped this marker would silently show
      // fewer turns than the archive contains.
      const turn = eventTurn === null ? null : turnsByNumber?.get(eventTurn);
      if (turn && !renderedTurns.has(eventTurn)) push(formatRestoreTurn(turn), eventTurn);
      continue;
    }
    if (event.type === 'turn/start') {
      push(`[第 ${eventTurn ?? '?'} 轮]`, eventTurn);
      continue;
    }
    if (event.type === 'developer/message') {
      const text = textOfMessage(data.message ?? data);
      if (text !== '') push(`开发者：${text}`, eventTurn);
      continue;
    }
    if (event.type === 'user/message') {
      const text = textOfMessage(data);
      if (text !== '') push(`用户：${text}`, eventTurn);
      continue;
    }
    if (event.type === 'assistant/message') {
      const text = textOfMessage(data.message ?? data);
      if (text !== '') push(`助手：${text}`, eventTurn);
      // A tool-call-only assistant message carries no text but usually carries
      // its reason; it still gets the excerpt so the step is not orphaned.
      const excerpt = excerpts.get(index);
      if (excerpt) push(`思考（存档推理，非当前推理）：${excerpt}`, eventTurn, true);
      continue;
    }
    if (event.type === 'tool/call') {
      const name = typeof data.name === 'string' && data.name !== '' ? data.name : 'tool';
      const args = typeof data.arguments === 'string'
        ? data.arguments
        : JSON.stringify(data.arguments ?? {});
      push(`工具调用：${name} ${args}`.trimEnd(), eventTurn);
      continue;
    }
    if (event.type === 'tool/result') {
      const text = textOfMessage(data.message ?? data)
        || (typeof data.content === 'string' ? data.content.trim() : '');
      if (text !== '') push(`工具结果：${capToolResult(text)}`, eventTurn);
    }
  }
  if (turnsByNumber && turnsByNumber.size > 0) {
    // Stubs budgeted away entirely (tiny archive) or stubs with no `turn` still
    // leave their turn text in `turns`; append it in turn order so a restore
    // covers the whole archive instead of the raw-event tail only.
    /** @type {Array<{text: string, turn: number|null}>} */
    const missing = [];
    for (const [number, turn] of turnsByNumber) {
      if (!renderedTurns.has(number)) missing.push({ text: formatRestoreTurn(turn), turn: number });
    }
    if (missing.length > 0) {
      segments.push(...missing);
      // Stable sort keeps same-turn rows in order and leaves null-turn rows
      // (developer messages without a turn) where the event order put them.
      segments.sort(/** @param {any} a @param {any} b */ (a, b) => {
        if (a.turn === null || b.turn === null) return 0;
        return a.turn - b.turn;
      });
    }
  }
  return segments;
}

/**
 * Compact JSON size of one stored value: what an archive row actually costs.
 *
 * @param {any} value
 * @returns {number}
 */
function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value ?? null));
}

/**
 * Copy one event, clipping every string longer than `keepChars`.
 *
 * A tool result body is one long string inside `data.message.content`; the
 * generic walk reaches it without knowing the event schema, and a short user
 * message passes through untouched.
 *
 * @param {any} value
 * @param {number} keepChars
 * @param {number} [depth]
 * @returns {any}
 */
function clipEventStrings(value, keepChars, depth = 0) {
  if (typeof value === 'string') {
    if (value.length <= keepChars) return value;
    return `${value.slice(0, keepChars)}…（存档省略，原文 ${value.length} 字符）`;
  }
  if (depth >= 8 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => clipEventStrings(item, keepChars, depth + 1));
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, item] of Object.entries(value)) out[key] = clipEventStrings(item, keepChars, depth + 1);
  return out;
}

/**
 * Bound the raw-event rows of one context archive to `maxBytes` (compact JSON).
 *
 * A clear archives everything since the previous clear. In a long task that is
 * thousands of events, and one tool result can be megabytes, so a single
 * archive reached ~100 MB (pretty-printed ~200 MB) and every later read of the
 * contexts directory had to parse it.
 *
 * The newest events are the working set: they stay verbatim inside 60% of the
 * budget. Older events become compact stubs — `type`, `seq`, `turn`, `step`,
 * `name` and the original byte size — because `aim_context restore` only ever
 * renders the newest `maxChars` slice; the archives exist to keep that tail
 * reachable, not to duplicate the session log. A stub is a fixed ~80 bytes, so
 * clipping thousands of short events can never inflate the archive the way a
 * per-string "…省略" marker does for short strings. When the budget cannot hold
 * even the stubs, the oldest stubs are dropped (the reconstructable narrative
 * still lives in `turns`/`text`).
 *
 * @param {Array<any>} events
 * @param {number} [maxBytes]
 * @returns {Array<any>}
 */
export function fitRawEvents(events, maxBytes = 2 * 1024 * 1024) {
  const list = Array.isArray(events) ? events : [];
  if (list.length === 0) return list;
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return list.slice();
  const sizes = list.map(jsonBytes);
  let total = 0;
  for (const size of sizes) total += size;
  if (total <= maxBytes) return list.slice();

  const recentBudget = Math.floor(maxBytes * 0.6);
  let recentStart = list.length;
  let recentBytes = 0;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    // The newest event is kept even when it alone exceeds the recent budget.
    if (recentBytes + sizes[index] > recentBudget && recentStart < list.length) break;
    recentBytes += sizes[index];
    recentStart = index;
  }

  const out = list.slice();
  // Older rows: a table of contents, not a body.
  for (let index = 0; index < recentStart; index += 1) out[index] = stubEvent(list[index], sizes[index]);
  let bytes = 0;
  for (const event of out) bytes += jsonBytes(event);

  let tailBytes = 0;
  for (let index = recentStart; index < out.length; index += 1) tailBytes += jsonBytes(out[index]);

  // The archive is a context snapshot, not the session log: a single huge tool
  // result (a 5 MB file dump) must not become a 5 MB archive file that later
  // reads have to parse. Clip the newest rows too, newest last, until the tail
  // itself fits. The clipped text names the original length, so restore says
  // what it lost instead of silently pretending it is complete.
  if (tailBytes > maxBytes) {
    for (let index = out.length - 1; index >= recentStart && bytes > maxBytes; index -= 1) {
      const before = jsonBytes(out[index]);
      const others = bytes - before;
      const allowance = Math.max(0, maxBytes - others);
      out[index] = fitEventBytes(list[index], allowance);
      bytes = others + jsonBytes(out[index]);
    }
    tailBytes = 0;
    for (let index = recentStart; index < out.length; index += 1) tailBytes += jsonBytes(out[index]);
  }

  // Even stubs can exceed a tiny budget; drop the oldest ones, keeping the
  // newest stubs next to the verbatim tail. The tail comes first: it is what
  // restore actually renders.
  if (tailBytes + (bytes - tailBytes) > maxBytes) {
    let left = maxBytes - tailBytes;
    let keepFrom = recentStart;
    for (let index = recentStart - 1; index >= 0 && left > 0; index -= 1) {
      const size = jsonBytes(out[index]);
      if (size > left) break;
      left -= size;
      keepFrom = index;
    }
    if (keepFrom > 0) out.splice(0, keepFrom);
  }
  return out;
}

/**
 * Compact stand-in for an old raw event.
 *
 * @param {any} event
 * @param {number} size - compact byte size of the original row.
 * @returns {any}
 */
function stubEvent(event, size) {
  /** @type {Record<string, any>} */
  const stub = { type: typeof event?.type === 'string' ? event.type : 'unknown' };
  if (Number.isInteger(event?.seq)) stub.seq = event.seq;
  const data = event && typeof event.data === 'object' && event.data !== null ? event.data : {};
  for (const key of ['turn', 'step']) {
    if (Number.isInteger(data[key])) stub[key] = data[key];
  }
  if (typeof data.name === 'string' && data.name.length <= 60) stub.name = data.name;
  stub.clipped = true;
  stub.bytes = size;
  return stub;
}

/**
 * Clip one event's long strings until its compact JSON fits `maxBytes`.
 *
 * `clipEventStrings` caps every string at the same length, so a smaller cap
 * always means a smaller row. The cap ladder ends at 0, which keeps only the
 * identity fields plus a marker carrying the original length.
 *
 * @param {any} event
 * @param {number} maxBytes
 * @returns {any}
 */
function fitEventBytes(event, maxBytes) {
  const original = jsonBytes(event);
  for (const cap of [32768, 8192, 2048, 512, 128, 0]) {
    const candidate = clipEventStrings(event, cap);
    const size = jsonBytes(candidate);
    // An event made of many short strings can grow: every clipped string gains
    // a marker that is longer than the string it replaced. Stop at the first
    // cap that fits; if no cap helps, the stub is the smallest honest row.
    if (size <= maxBytes) return candidate;
    if (size >= original) break;
  }
  if (original <= maxBytes) return event;
  return stubEvent(event, original);
}

/**
 * Build a context record from an explicit turn list.
 *
 * Clearing uses this to archive **exactly** the turns it is about to remove.
 * `maxChars: Infinity` keeps such a record complete, which is what makes
 * "deleted content is always restorable" a guarantee rather than a hope.
 *
 * @param {Array<any>} turns - oldest first.
 * @param {{maxChars?: number, [key: string]: any}} [options]
 * @returns {{turns: Array<any>, text: string, turnFrom: number, turnTo: number,
 *   turnCount: number, chars: number}|null}
 */
export function snapshotOfTurns(turns, options = /** @type {any} */ ({})) {
  const list = Array.isArray(turns) ? turns.filter((turn) => turn && Number.isInteger(turn.turn)) : [];
  if (list.length === 0) return null;
  const maxChars = typeof options.maxChars === 'number' && options.maxChars > 0
    ? options.maxChars : 30000;
  const raw = list.map(formatTurn).join('\n\n');
  // Keep the newest tail, matching restore's tail-first budget. Clipping the
  // head made the fallback display show the oldest part and caused a later
  // `slice(-maxChars)` to keep the tail of an already-head-cut string.
  const text = raw.length > maxChars
    ? `…（前 ${raw.length - maxChars} 字符已省略）\n${raw.slice(-maxChars)}`
    : raw;
  return {
    turns: list,
    text,
    turnFrom: list[0].turn,
    turnTo: list[list.length - 1].turn,
    turnCount: list.length,
    chars: text.length,
  };
}

/**
 * Collect only the newest turns that a `maxChars` snapshot can use.
 *
 * `buildContextSnapshot` runs on `turn/end` (auto snapshots and the legacy tidy
 * pass), so walking the whole session log made its cost grow with the
 * conversation: 7.4 ms on a 176k-event log for a 30k-char window. Turn numbers
 * are monotonic, so the same window can be found by walking backwards from the
 * end until the tail carries `maxChars` worth of text, then parsing only that
 * suffix. Cost is then the size of the window, not the size of the log.
 *
 * The tail walk stops at `maxChars + 4 * maxPerMessage`: one turn's rendered
 * text (user + assistant + notices) is bounded by that, so a suffix reaching
 * the budget necessarily contains the first turn the forward selection would
 * reject. The two selections are therefore identical, which is what lets the
 * callers keep their exact windows.
 *
 * @param {Array<{type: string, data: any, seq?: number}>} events
 * @param {{maxChars?: number, maxPerMessage?: number, [key: string]: any}} [options]
 * @returns {Array<any>} oldest first, same shape as `collectTurns`
 */
export function collectRecentTurns(events, options = /** @type {any} */ ({})) {
  const list = Array.isArray(events) ? events : [];
  if (list.length === 0) return [];
  const maxChars = typeof options.maxChars === 'number' && Number.isInteger(options.maxChars) && options.maxChars > 0
    ? options.maxChars : 30000;
  const maxPerMessage = typeof options.maxPerMessage === 'number' && Number.isInteger(options.maxPerMessage) && options.maxPerMessage > 0
    ? options.maxPerMessage : 4000;
  const target = maxChars + 4 * maxPerMessage;

  /** @type {Array<any>} */
  const turns = [];
  let total = 0;
  /** Index of the `turn/end` closing the turn being considered. */
  let end = list.length - 1;
  /** Start of the still-open turn after `end`; -1 when the log ends cleanly. */
  let open = -1;

  // Everything after the last turn/end belongs to the in-flight turn, which
  // `collectTurns` keeps (it is the context a save wants) but never treats as
  // clearable.
  while (end >= 0 && list[end]?.type !== 'turn/end') {
    if (open < 0 && list[end]?.type === 'turn/start') open = end;
    end -= 1;
  }
  if (open >= 0) {
    const parsed = collectTurns(list.slice(open), options);
    const turn = parsed[parsed.length - 1];
    if (turn) {
      turns.push(turn);
      total += turn.chars ?? 0;
    }
  }

  // Walk closed turns newest first. Each turn is parsed from its own slice, so
  // the work per turn is proportional to that turn and no event outside the
  // budget is touched.
  let cursor = end;
  while (cursor >= 0 && total < target) {
    let start = cursor - 1;
    while (start >= 0 && list[start]?.type !== 'turn/start') start -= 1;
    if (start < 0) {
      // A `turn/end` without a `turn/start` before it means the log is not
      // turn-framed from here on; the forward walk would contribute nothing
      // older, so stop and keep what the tail gave us.
      break;
    }
    const parsed = collectTurns(list.slice(start, cursor + 1), options);
    const turn = parsed[parsed.length - 1];
    if (turn) {
      turns.unshift(turn);
      total += turn.chars ?? 0;
    }
    cursor = start - 1;
    while (cursor >= 0 && list[cursor]?.type !== 'turn/end') cursor -= 1;
  }
  return turns;
}

/**
 * Build the archive of a conversation window: the newest turns that fit.
 *
 * Clearing context is about the recent working set, and a huge early turn must
 * not push out everything newer.
 *
 * @param {Array<{type: string, data: any}>} events
 * @param {{maxChars?: number, maxPerMessage?: number, [key: string]: any}} [options]
 * @returns {{turns: Array<any>, text: string, turnFrom: number, turnTo: number,
 *   turnCount: number, chars: number}|null}
 */
export function buildContextSnapshot(events, options = /** @type {any} */ ({})) {
  const maxChars = typeof options.maxChars === 'number' && Number.isInteger(options.maxChars) && options.maxChars > 0
    ? options.maxChars : 30000;
  const turns = collectRecentTurns(events, options);
  if (turns.length === 0) return null;

  const selected = [];
  let total = 0;
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    const size = turn.chars ?? 0;
    if (selected.length > 0 && total + size > maxChars) break;
    selected.unshift(turn);
    total += size;
    if (total >= maxChars) break;
  }

  const snapshot = snapshotOfTurns(selected, { maxChars });
  return snapshot;
}

/**
 * Render one stored turn, falling back to its rendered text when needed.
 *
 * @param {any} turn
 * @returns {string}
 */
function formatRestoreTurn(turn) {
  const rendered = formatTurn(turn);
  if (rendered === `[第 ${turn.turn} 轮]` && typeof turn.text === 'string' && turn.text !== '') {
    return `[第 ${turn.turn} 轮]\n${turn.text}`;
  }
  return rendered;
}

/**
 * Select the newest rendered lines that fit the restore budget.
 *
 * Walk backwards so the tail is what survives; if the newest line alone is
 * larger than the budget, keep the tail of that line rather than its head.
 *
 * @param {string} rawText
 * @param {number} maxChars
 * @returns {{body: string, kept: number, total: number, truncated: boolean}}
 */
function tailLines(rawText, maxChars) {
  const lines = rawText.split('\n');
  const selected = [];
  let total = 0;
  let cut = false;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    const separator = selected.length > 0 ? 1 : 0;
    if (total + separator + line.length <= maxChars) {
      selected.unshift(line);
      total += separator + line.length;
      continue;
    }
    if (selected.length === 0 && line !== '') {
      cut = line.length > maxChars;
      selected.unshift(line.slice(-maxChars));
    }
    break;
  }
  return {
    body: selected.join('\n'),
    kept: selected.length,
    total: lines.length,
    // A single line can be cut even when `kept === total`; the old comparison
    // reported truncated=false and the restore title never said so.
    truncated: cut || selected.length < lines.length,
  };
}

/**
 * Render a context record for injection without refilling the whole window.
 *
 * A clear may archive up to `maxContextChars`, but restoring that entire
 * archive immediately would undo the clear. Keep the newest turns that fit the
 * restore budget; the archive itself is never mutated, so a later restore can
 * still recover the rest.
 *
 * @param {any} record
 * @param {{maxChars?: number, beforeTurn?: number, reasoningChars?: number, [key: string]: any}} [options]
 *   `beforeTurn` pages further back: only turns strictly older than it are
 *   considered, so a caller can recover a window it already restored.
 *   `reasoningChars` budgets the archived reasoning excerpts rendered with the
 *   steps (0 = none); it is spent newest-first, inside the same `maxChars` body.
 * @returns {any}
 */
export function formatRestoreContext(record, options = /** @type {any} */ ({})) {
  const maxChars = typeof options.maxChars === 'number' && Number.isInteger(options.maxChars) && options.maxChars > 0
    ? options.maxChars : 12000;
  const beforeTurn = typeof options.beforeTurn === 'number' && Number.isInteger(options.beforeTurn) && options.beforeTurn > 0
    ? options.beforeTurn : null;
  const reasoningChars = typeof options.reasoningChars === 'number' && Number.isFinite(options.reasoningChars)
    && options.reasoningChars >= 0
    ? Math.floor(options.reasoningChars) : 2000;
  // A saved archive carries the working set from the moment it was cleared.
  // Render it only on the first (newest) restore page: paging further back
  // should not repeat an end-of-archive snapshot as if it described older steps.
  let workStateSection = '';
  let workStateTruncated = false;
  if (beforeTurn === null && record?.work_state && typeof record.work_state === 'object') {
    const renderedWork = formatWorkState(record.work_state);
    if (renderedWork !== '') {
      const fullWork = `工作集（存档时，非当前工作集）：\n${renderedWork}`;
      const workAllowance = Math.min(fullWork.length, Math.max(0, Math.floor(maxChars * 0.4)));
      if (workAllowance >= Math.min(fullWork.length, 80)) {
        if (fullWork.length <= workAllowance) {
          workStateSection = fullWork;
        } else {
          workStateSection = `${fullWork.slice(0, Math.max(0, workAllowance - 8))}\n…（已截断）`;
          workStateTruncated = true;
        }
      }
    }
  }
  const bodyBudget = Math.max(1, maxChars - (workStateSection === '' ? 0 : workStateSection.length + 2));
  const budgetLabel = workStateSection === '' ? `${maxChars}` : `${bodyBudget}`;
  const allTurns = Array.isArray(record?.turns)
    ? record.turns.filter(/** @param {any} turn */ (turn) => turn && Number.isInteger(turn.turn))
    : [];
  const turnsByNumber = new Map(allTurns.map((/** @type {any} */ turn) => [turn.turn, turn]));
  if (beforeTurn !== null) {
    // Paging also applies to the `turns` side: a stub for a turn this page
    // excludes must not come back through the turns fallback.
    for (const number of turnsByNumber.keys()) {
      if (number >= beforeTurn) turnsByNumber.delete(number);
    }
  }
  let body;
  let note = '';
  let truncated = false;
  /** First/last turn rendered in this page; null when the page has no turns. */
  let pageFrom = null;
  let pageTo = null;
  let boundaryPartial = false;
  /** Oldest turn the archive could still page to. */
  let earliestTurn = null;
  let rawEvents = Array.isArray(record?.raw_events) ? record.raw_events : null;
  if (rawEvents && beforeTurn !== null) {
    // Paging is a filter over the archive, not a re-read: the archive on disk
    // keeps everything.
    rawEvents = rawEvents.filter(/** @param {any} event */ (event) => {
      const turn = Number.isInteger(event?.data?.turn) ? event.data.turn
        : (Number.isInteger(event?.turn) ? event.turn : null);
      return turn === null || turn < beforeTurn;
    });
  }
  const rawEntries = renderRawSegmentEntries(rawEvents, turnsByNumber, { reasoningChars });
  if (rawEntries.length > 0) {
    // Raw events keep tool calls/results and developer messages, but the
    // restore budget still starts from the newest line and keeps only the
    // tail. The archive stays complete on disk.
    const tail = tailLines(rawEntries.map((entry) => entry.text).join('\n'), bodyBudget);
    body = tail.body;
    truncated = tail.truncated;
    if (tail.truncated) {
      note = `按 ${budgetLabel} 字符预算恢复最近 ${tail.kept}/${tail.total} 段`;
    }
    // Map every rendered line back to the segment it came from, so the first
    // turn still visible in `body` is known exactly. Without this a truncated
    // page cannot say which turn to page from (`before=`).
    /** @type {number[]} */
    const lineOwners = [];
    for (let index = 0; index < rawEntries.length; index += 1) {
      const lineCount = rawEntries[index].text.split('\n').length;
      for (let line = 0; line < lineCount; line += 1) lineOwners.push(index);
    }
    const firstKeptLine = Math.max(0, lineOwners.length - tail.kept);
    let fromIndex = lineOwners[firstKeptLine] ?? 0;
    while (fromIndex > 0 && rawEntries[fromIndex].turn === null) fromIndex -= 1;
    pageFrom = rawEntries[fromIndex].turn;
    const keptTurn = rawEntries[lineOwners[firstKeptLine] ?? 0]?.turn;
    if (Number.isInteger(keptTurn)) {
      let firstOfTurn = lineOwners[firstKeptLine] ?? 0;
      while (firstOfTurn > 0 && rawEntries[firstOfTurn - 1].turn === keptTurn) firstOfTurn -= 1;
      let turnStartLine = 0;
      for (let index = 0; index < firstOfTurn; index += 1) {
        turnStartLine += rawEntries[index].text.split('\n').length;
      }
      boundaryPartial = firstKeptLine > turnStartLine;
    }
    for (let line = lineOwners.length - 1; line >= firstKeptLine; line -= 1) {
      const turn = rawEntries[lineOwners[line]].turn;
      if (turn !== null) {
        pageTo = turn;
        break;
      }
    }
    earliestTurn = null;
    for (const entry of rawEntries) {
      if (entry.turn === null) continue;
      if (earliestTurn === null || entry.turn < earliestTurn) earliestTurn = entry.turn;
    }
  } else if (allTurns.length > 0) {
    // `beforeTurn` narrows the pool, so the same turn is never restored twice
    // and every call can reach the older material.
    const pool = beforeTurn === null ? allTurns : allTurns.filter(/** @param {any} turn */ (turn) => turn.turn < beforeTurn);
    const selected = [];
    let total = 0;
    for (let index = pool.length - 1; index >= 0; index -= 1) {
      const turn = pool[index];
      const rendered = formatRestoreTurn(turn);
      const separator = selected.length > 0 ? 2 : 0;
      if (selected.length > 0 && total + separator + rendered.length > bodyBudget) break;
      selected.unshift(turn);
      total += separator + rendered.length;
    }
    body = selected.map(formatRestoreTurn).join('\n\n');
    if (selected.length > 0) {
      pageFrom = selected[0].turn;
      pageTo = selected[selected.length - 1].turn;
    }
    earliestTurn = pool.length > 0 ? pool[0].turn : null;
    truncated = selected.length < pool.length;
    if (truncated) note = `按 ${budgetLabel} 字符预算恢复最近 ${selected.length}/${pool.length} 轮`;
    if (pool.length === 0 && beforeTurn !== null) note = `第 ${beforeTurn} 轮之前没有可恢复的内容`;
  } else {
    const fullText = typeof record?.text === 'string' ? record.text : '';
    if (fullText.length > bodyBudget) {
      body = fullText.slice(-bodyBudget);
      truncated = true;
      note = `按 ${budgetLabel} 字符预算恢复最近内容（只保留尾部）`;
    } else {
      body = fullText;
    }
  }
  if (body.length > bodyBudget) {
    // A single segment/turn can exceed the budget; keep the tail everywhere,
    // not just in the raw-events branch.
    body = body.slice(-bodyBudget);
    truncated = true;
    if (note === '') note = `按 ${budgetLabel} 字符预算恢复最近内容（只保留尾部）`;
  }
  if (truncated) {
    // Say that older material exists and how to reach it: a truncated restore
    // that does not mention paging looks like the archive itself is lossy.
    const hasEarlier = pageFrom !== null && earliestTurn !== null && earliestTurn < pageFrom;
    if (pageFrom !== null && (hasEarlier || boundaryPartial)) {
      if (boundaryPartial) {
        note += `（第 ${pageFrom} 轮前段未显示；可用 before=${pageFrom + 1} 继续恢复`
          + `${hasEarlier ? `，更早已到第 ${earliestTurn} 轮` : ''}）`;
      } else {
        note += `（更早还有第 ${earliestTurn}-${pageFrom - 1} 轮，可用 before=${pageFrom} 继续往前恢复）`;
      }
    } else {
      note += '（更早内容未显示，档案保留全部原文）';
    }
  }
  // State once, in the header, that the "why" lines are archived reasoning from
  // the recorded step — not the model's current reasoning. The per-line label
  // repeats it at each excerpt, but the header is what the reader sees first.
  if (rawEntries.some((/** @type {any} */ entry) => entry.reasoning === true)) {
    note += `${note !== '' ? '；' : ''}含存档推理摘录（非当前推理）`;
  }
  if (workStateSection !== '') {
    note += `${note !== '' ? '；' : ''}含存档工作集${workStateTruncated ? '（按预算截断）' : ''}`;
  }
  const range = pageFrom !== null && pageTo !== null
    ? `第 ${pageFrom}-${pageTo} 轮`
    : `第 ${record?.turn_from ?? '?'}-${record?.turn_to ?? '?'} 轮`;
  const title = `[记忆恢复 · ${record?.context_id ?? '未知'} · ${range} · ${record?.created_at ?? '未知时间'}`
    + (note !== '' ? ` · ${note}` : '') + ']';
  // An archive starts where the clear happened; content from before it lives in
  // an earlier archive of the same conversation. Without this line a restore of
  // an old archive reads like the conversation began at turn `turn_from`.
  const firstTurn = Number.isInteger(record?.turn_from) ? record.turn_from : null;
  const earlierArchive = options?.earlierArchive && typeof options.earlierArchive === 'object'
    ? options.earlierArchive : null;
  /** @type {string[]} */
  const historyLines = [];
  if (firstTurn !== null && firstTurn > 1 && pageFrom !== null && earliestTurn !== null
    && earliestTurn <= firstTurn) {
    if (earlierArchive && earlierArchive.context_id) {
      historyLines.push(`本存档从第 ${firstTurn} 轮开始，更早内容在存档 ${earlierArchive.context_id}`
        + (Number.isInteger(earlierArchive.turn_from)
          ? `（第 ${earlierArchive.turn_from}-${earlierArchive.turn_to} 轮）` : '')
        + `，可用 aim_context restore context_id=${earlierArchive.context_id} 恢复`);
    } else {
      historyLines.push(`本存档从第 ${firstTurn} 轮开始，更早内容在更早的存档里（aim_context action=list 查看）`);
    }
  }
  // Tagged, not wrapped: the caller (aim_context restore) renders the boundary
  // together with its own note. String interpolation of the tag throws.
  return tagMemory('aim_context restore', [
    title,
    '以下是从存储中恢复的历史上下文，可能已过时，请结合当前对话使用：',
    ...(historyLines.length > 0 ? historyLines : []),
    '',
    [workStateSection, body].filter(Boolean).join('\n\n'),
    '',
    '[记忆恢复结束]',
  ].join('\n'));
}

/**
 * Find the archive that directly precedes `record` in the same conversation.
 *
 * A conversation's archives are a chain: each clear starts where the previous
 * one stopped, so the predecessor is the newest archive whose `turn_to` ends
 * before `record.turn_from`.
 *
 * @param {any} record
 * @param {Array<any>} rows - `store.listContexts()` output.
 * @returns {{context_id: string, turn_from: number, turn_to: number}|null}
 */
export function earlierArchiveOf(record, rows) {
  const from = Number.isInteger(record?.turn_from) ? record.turn_from : null;
  if (from === null || from <= 1 || !Array.isArray(rows)) return null;
  let best = null;
  for (const row of rows) {
    if (!row || row.context_id === record?.context_id) continue;
    if (!Number.isInteger(row.turn_to) || row.turn_to >= from) continue;
    if (best === null || row.turn_to > best.turn_to) best = row;
  }
  return best;
}
