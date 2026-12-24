/**
 * Verify that a fact the model wants to record as user-stated is actually
 * present in the latest real user message. Models transcribe and summarize;
 * accepting an arbitrary `user_stated` flag would let an injected page turn a
 * model guess into a "user-confirmed" fact. This helper is deliberately
 * conservative: exact normalized containment passes, and paraphrases need
 * substantial token overlap with the user message.
 *
 * @module user-statement
 */

import { clip } from './util.js';

/** @param {any} value */
function contentText(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/** @param {string} text */
function stripHarness(text) {
  return String(text ?? '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
    .trim();
}

/** @param {string} text */
function isHarnessMessage(text) {
  const value = stripHarness(text);
  if (value === '') return true;
  return value.split(/\r?\n/).every((line) => {
    const row = line.trim();
    return row === ''
      || /^(Time sampled|Elapsed since|Browser time zone|Current DSH|Current working directory|Current runtime context|This is an automatically generated checkpoint|Updated Tool Schemas)/i.test(row);
  });
}

/** @param {string} text */
function normalize(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[。！？!?，,；;：:、"'“”‘’（）()【】[\]…—\-_/\\]+/g, '');
}

/** @param {string} text */
function tokenSet(text) {
  const value = normalize(text);
  const tokens = new Set();
  // ASCII words and CJK bigrams: enough to catch a paraphrase while ignoring
  // punctuation and spacing changes.
  for (const word of value.match(/[a-z0-9_]+/g) ?? []) {
    if (word.length > 1) tokens.add(word);
  }
  for (let index = 0; index + 1 < value.length; index += 1) {
    const a = value.charCodeAt(index);
    const b = value.charCodeAt(index + 1);
    if (a >= 0x3400 && b >= 0x3400) tokens.add(value.slice(index, index + 2));
  }
  return tokens;
}

/**
 * @param {string} statement
 * @param {string} message
 * @param {number} [minOverlap]
 */
function matchesStatement(statement, message, minOverlap = 0.6) {
  const a = normalize(statement);
  const b = normalize(message);
  if (a.length < 4 || b.length < 4) return false;
  if (b.includes(a)) return true;
  const left = tokenSet(statement);
  const right = tokenSet(stripHarness(message));
  if (left.size === 0 || right.size === 0) return false;
  let hit = 0;
  for (const token of left) if (right.has(token)) hit += 1;
  return hit / left.size >= minOverlap;
}

const USER_MEMORY_INTENT = /(记住|记一下|记下|保存|别忘了|不要忘|以后|约定|统一|规则|务必|必须|不能|不得)/;

/**
 * @param {string} message
 * @param {string} statement
 */
function containsStatement(message, statement) {
  const a = normalize(statement);
  const b = normalize(message);
  return a.length >= 4 && b.includes(a);
}

/**
 * Latest real user message visible in the session. Plugin notices and harness
 * checkpoints are skipped so a previous task cannot be mistaken for this one.
 * @param {any} exec
 * @returns {{seq: number|null, id: string, text: string} | null}
 */
export function latestUserStatement(exec) {
  const session = exec?.agent?.session;
  if (!session || typeof session.ownEvents !== 'function') return null;
  /** @type {any[] | undefined} */
  let events;
  try {
    events = session.ownEvents();
  } catch {
    return null;
  }
  if (!Array.isArray(events)) return null;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event || event.type !== 'user/message') continue;
    const data = event.data ?? {};
    if (data?.source?.kind === 'ai-for-memory') continue;
    const text = contentText(data.content ?? data.message?.content ?? data);
    if (text === '' || isHarnessMessage(text)) continue;
    return {
      seq: Number.isInteger(event.seq) ? event.seq : null,
      id: typeof data.id === 'string' ? data.id : '',
      text: stripHarness(text),
    };
  }
  return null;
}

/**
 * @param {any} exec
 * @param {string} text
 * @returns {{ok: boolean, seq: number|null, id: string, evidence: string, message: string}}
 */
export function verifyUserStatement(exec, text) {
  return resolveUserStatement(exec, text, true);
}

/**
 * Resolve provenance with an explicit flag or automatic inference.
 *
 * Automatic inference is deliberately conservative:
 * - an exact normalized statement present in the latest user message is safe;
 * - a paraphrase is accepted only when that message also contains a clear
 *   memory/intent cue ("记住", "约定", "必须", ...), with a higher token
 *   threshold than an explicit `user_stated=true`.
 *
 * `user_stated=false` still forces the model path, so a caller can opt out of
 * automatic attribution.
 *
 * @param {any} exec
 * @param {string} text
 * @param {boolean|undefined} flag
 * @returns {{ok: boolean, mode: 'explicit'|'auto'|'model'|'unavailable', seq: number|null, id: string, evidence: string, message: string}}
 */
export function resolveUserStatement(exec, text, flag) {
  const latest = latestUserStatement(exec);
  if (!latest) {
    return {
      ok: false, mode: 'unavailable', seq: null, id: '', evidence: '',
      message: flag === false ? '已显式标记为模型自述' : '没有找到当前用户消息',
    };
  }
  if (flag === false) {
    return {
      ok: false, mode: 'model', seq: latest.seq, id: latest.id, evidence: '',
      message: '已显式标记为模型自述',
    };
  }
  const explicit = flag === true;
  const ok = explicit
    ? matchesStatement(text, latest.text)
    : (containsStatement(latest.text, text)
      || (USER_MEMORY_INTENT.test(latest.text) && matchesStatement(text, latest.text, 0.75)));
  const ref = `session#${latest.seq ?? '?'}${latest.id ? `/${latest.id}` : ''}`;
  return {
    ok,
    mode: explicit ? 'explicit' : (ok ? 'auto' : 'model'),
    seq: latest.seq,
    id: latest.id,
    evidence: ok ? `用户消息 ${ref}: ${clip(latest.text, 240)}` : '',
    message: ok ? '' : (explicit ? '当前用户消息中没有找到这段陈述，按模型自述写入' : '未检测到明确的用户陈述，按模型自述写入'),
  };
}
