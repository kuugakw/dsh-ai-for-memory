/**
 * Structured working set for a long-running task.
 *
 * The continuation brief used to carry only a compressed request/progress plus
 * three related facts. That is enough to keep the topic, but not the exact
 * files, commands and constraints an agent needs after a pressure reset. This
 * module keeps that information in a separate, bounded JSON document that is
 * updated by the model explicitly (workstate/pin) and refreshed from the
 * session event log before every clear.
 *
 * @module work-state
 */

import { clip } from './text.js';
import { hash40, nowIso } from './ids.js';

export const WORK_STATE_LIMITS = Object.freeze({
  maxFiles: 12,
  maxCommands: 8,
  maxPending: 8,
  maxTodos: 12,
  maxConstraints: 8,
  maxPins: 20,
  maxText: 400,
  maxBriefChars: 1200,
});


/** @param {unknown} value @param {number} [max] */
function cleanText(value, max = WORK_STATE_LIMITS.maxText) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text === '' ? '' : clip(text, max);
}

/** @param {unknown} value @param {number} max */
function cleanList(value, max) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(value) ? value : []) {
    const text = cleanText(item);
    if (text === '' || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

/** @param {unknown} value */
function cleanPin(value) {
  if (!value || typeof value !== 'object') return null;
  const text = cleanText(/** @type {any} */ (value).text);
  if (text === '') return null;
  const row = /** @type {any} */ (value);
  return {
    id: typeof row.id === 'string' && row.id !== ''
      ? row.id
      : `pin_${hash40(`${text}\n${Number.isInteger(row.turn) ? row.turn : ''}`).slice(0, 10)}`,
    text,
    turn: Number.isInteger(row.turn) ? row.turn : null,
    at: typeof row.at === 'string' && row.at !== '' ? row.at : nowIso(),
  };
}

/** @param {unknown} value */
function cleanPins(value) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(value) ? value : []) {
    const row = cleanPin(item);
    if (!row || seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
    if (out.length >= WORK_STATE_LIMITS.maxPins) break;
  }
  return out;
}

/**
 * Normalize the on-disk and tool-facing shape. Unknown fields are dropped so a
 * bad panel/API payload cannot grow the file without bound.
 * @param {any} input
 */
export function normalizeWorkState(input) {
  const source = input && typeof input === 'object' ? input : {};
  return {
    version: 1,
    files: cleanList(source.files, WORK_STATE_LIMITS.maxFiles),
    commands: cleanList(source.commands, WORK_STATE_LIMITS.maxCommands),
    pending: cleanList(source.pending, WORK_STATE_LIMITS.maxPending),
    todos: cleanList(source.todos, WORK_STATE_LIMITS.maxTodos),
    constraints: cleanList(source.constraints, WORK_STATE_LIMITS.maxConstraints),
    pins: cleanPins(source.pins),
    updated_at: typeof source.updated_at === 'string' && source.updated_at !== ''
      ? source.updated_at
      : nowIso(),
  };
}

/**
 * Apply an explicit workstate update. Arrays replace the corresponding field;
 * omitted fields and pins are preserved. Use `pin`/`unpin` for individual pins.
 * @param {any} existing
 * @param {any} patch
 */
export function mergeWorkState(existing, patch) {
  const base = normalizeWorkState(existing);
  const source = patch && typeof patch === 'object' ? patch : {};
  const next = { ...base, updated_at: nowIso() };
  if (Array.isArray(source.files)) next.files = cleanList(source.files, WORK_STATE_LIMITS.maxFiles);
  if (Array.isArray(source.commands)) next.commands = cleanList(source.commands, WORK_STATE_LIMITS.maxCommands);
  if (Array.isArray(source.pending)) next.pending = cleanList(source.pending, WORK_STATE_LIMITS.maxPending);
  if (Array.isArray(source.todos)) next.todos = cleanList(source.todos, WORK_STATE_LIMITS.maxTodos);
  if (Array.isArray(source.constraints)) next.constraints = cleanList(source.constraints, WORK_STATE_LIMITS.maxConstraints);
  if (Array.isArray(source.pins)) next.pins = cleanPins(source.pins);
  return next;
}

/**
 * @param {any} existing
 * @param {{text?: unknown, turn?: unknown}} input
 */
export function addWorkPin(existing, input) {
  const base = normalizeWorkState(existing);
  const row = cleanPin({
    text: input?.text,
    turn: Number.isInteger(input?.turn) ? input.turn : null,
    at: nowIso(),
  });
  if (!row) return base;
  const pins = [row, ...base.pins.filter((item) => item.id !== row.id)].slice(0, WORK_STATE_LIMITS.maxPins);
  return { ...base, pins, updated_at: nowIso() };
}

/**
 * @param {any} existing
 * @param {{id?: unknown, text?: unknown}} input
 */
export function removeWorkPin(existing, input) {
  const base = normalizeWorkState(existing);
  const id = cleanText(input?.id, 120);
  const text = cleanText(input?.text);
  const pins = base.pins.filter((item) => (id !== '' ? item.id !== id : item.text !== text));
  return { ...base, pins, updated_at: nowIso() };
}

/** @param {any} value */
function parseArguments(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || value.trim() === '') return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/** @param {any} value */
function textOfContent(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/** @param {any} args */
function pathsOf(args) {
  /** @type {string[]} */
  const paths = [];
  if (!args || typeof args !== 'object') return paths;
  const keys = ['file_path', 'filePath', 'path', 'file', 'target', 'destination', 'dest', 'old_path', 'new_path', 'paths', 'files'];
  const seen = new Set();
  /** @param {unknown} value */
  const push = (value) => {
    const text = typeof value === 'string' ? value.trim() : '';
    if (text === '' || text.length > 300 || text.includes('\n') || seen.has(text)) return;
    seen.add(text);
    paths.push(text);
  };
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string') push(value);
    else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') push(item);
        else if (item && typeof item === 'object') push(item.path ?? item.file_path ?? item.file ?? item.target);
      }
    }
  }
  const patch = typeof args.patch === 'string' ? args.patch : (typeof args.input === 'string' ? args.input : '');
  for (const line of patch.split(/\r?\n/)) {
    const match = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line.trim());
    if (match) push(match[1]);
  }
  return paths;
}

/** @param {string[]} list @param {string} value @param {number} max */
function remember(list, value, max) {
  const text = cleanText(value);
  if (text === '') return;
  const index = list.indexOf(text);
  if (index >= 0) list.splice(index, 1);
  list.push(text);
  if (list.length > max) list.splice(0, list.length - max);
}

/** @param {any} data */
function resultFailed(data) {
  if (data?.isError === true || data?.error === true) return true;
  if (typeof data?.error === 'string' && data.error !== '') return true;
  const text = textOfContent(data?.message?.content ?? data?.content).trim();
  return /^(error|错误|failed|失败)[:：\s]/i.test(text);
}

/** @param {string} name */
function isTodoToolName(name) {
  const lower = name.toLowerCase();
  return lower === 'todo_write' || lower === 'todowrite' || lower === 'todos'
    || lower.endsWith('__todo_write') || lower.endsWith('/todo_write');
}

/**
 * Turn the latest todo_write call into the bounded list that should survive a
 * context clear. Completed/cancelled entries are dropped; the in-progress item
 * is marked so the continuation brief preserves where work stopped.
 * @param {any} args
 * @returns {string[]|null} null when the call has no todo array
 */
function activeTodosOf(args) {
  const rows = Array.isArray(args?.todos) ? args.todos : (Array.isArray(args?.items) ? args.items : null);
  if (!rows) return null;
  const active = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const status = String(row.status ?? row.state ?? '').toLowerCase();
    if (status === 'completed' || status === 'done' || status === 'cancelled' || status === 'canceled') continue;
    const content = cleanText(row.content ?? row.text ?? row.task ?? row.title, 240);
    if (content === '') continue;
    active.push(status === 'in_progress' || status === 'in-progress' ? `进行中：${content}` : content);
    if (active.length >= WORK_STATE_LIMITS.maxTodos) break;
  }
  return active;
}

/**
 * Build a bounded working set from the latest session events. Explicit model
 * notes are kept (and pins are never derived away); event-derived entries are
 * refreshed from the tail of the log on each clear.
 *
 * @param {any[]} events
 * @param {{existing?: any, minTurn?: number|null}} [options]
 */
export function deriveWorkState(events, options = {}) {
  const base = normalizeWorkState(options.existing);
  const state = { ...base, pins: base.pins.slice(), updated_at: nowIso() };
  const list = Array.isArray(events) ? events : [];
  const start = Math.max(0, list.length - 3000);
  const minTurn = Number.isInteger(options.minTurn) ? Number(options.minTurn) : null;
  let currentTurn = null;
  let sawTodoCall = false;
  /** @type {string[] | null} */
  let latestTodos = null;
  /** @type {Map<string, {name: string, paths: string[]}>} */
  const calls = new Map();
  for (let index = start; index < list.length; index += 1) {
    const event = list[index];
    if (!event || typeof event.type !== 'string') continue;
    const data = event.data ?? {};
    if (event.type === 'turn/start') {
      const turn = Number(data.turn);
      if (Number.isSafeInteger(turn)) currentTurn = turn;
    }
    // Real DSH `user/message` events carry no turn/step fields. Track the
    // enclosing turn/start so a new task does not re-extract constraints from
    // the previous task's user messages.
    const eventTurn = Number.isInteger(data.turn) ? data.turn : currentTurn;
    const explicitUntrackedTurn = data.turn !== undefined && !Number.isInteger(data.turn);
    if (minTurn !== null && !explicitUntrackedTurn) {
      // Before any turn/start (or after turn/end) an unnumbered user message
      // belongs to the boundary of an earlier task, not to the new task. Skip
      // it when the caller asked for a turn threshold.
      if (!Number.isInteger(eventTurn) || eventTurn < minTurn) {
        if (event.type === 'turn/end') currentTurn = null;
        continue;
      }
    }
    if (event.type === 'turn/end') {
      currentTurn = null;
      continue;
    }
    if (event.type === 'user/message') {
      if (data?.source?.kind === 'ai-for-memory') continue;
      const text = textOfContent(data.content ?? data.message?.content ?? data)
        .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ');
      for (const line of text.split(/\r?\n/)) {
        const value = line.trim();
        if (value.length < 6 || value.length > 400) continue;
        if (/(必须|不要|不能|禁止|一律|统一|约定|记住|别忘了|只允许|务必|不得)/.test(value)) {
          remember(state.constraints, value, WORK_STATE_LIMITS.maxConstraints);
        }
      }
      continue;
    }
    if (event.type === 'assistant/message') {
      const content = data?.message?.content ?? data?.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (!block || block.type !== 'tool-call') continue;
        const name = typeof block.name === 'string' && block.name !== '' ? block.name : 'tool';
        const args = parseArguments(block.arguments ?? block.input);
        const paths = pathsOf(args);
        const id = typeof block.id === 'string' ? block.id : '';
        if (id !== '') calls.set(id, { name, paths });
        if (isTodoToolName(name)) {
          const active = activeTodosOf(args);
          if (active !== null) {
            sawTodoCall = true;
            latestTodos = active;
          }
        }
        if (typeof args?.command === 'string' && args.command.trim() !== '') {
          remember(state.commands, args.command, WORK_STATE_LIMITS.maxCommands);
        }
        if (/(?:write|edit|patch|create|delete|remove|move|rename)/i.test(name)) {
          for (const path of paths) remember(state.files, path, WORK_STATE_LIMITS.maxFiles);
        }
      }
      continue;
    }
    if (event.type === 'tool/result' && resultFailed(data)) {
      const id = data?.message?.toolCallId ?? data?.tool_call_id ?? data?.call_id;
      const call = calls.get(id);
      const label = call
        ? `${call.name}${call.paths.length > 0 ? `：${call.paths[0]}` : ''}`
        : '工具调用失败';
      remember(state.pending, label, WORK_STATE_LIMITS.maxPending);
    }
  }
  if (sawTodoCall) state.todos = latestTodos ?? [];
  return state;
}

/**
 * Render the work set for the continuation brief.
 * @param {any} input
 * @param {number} [maxChars]
 */
export function formatWorkState(input, maxChars = WORK_STATE_LIMITS.maxBriefChars) {
  const state = normalizeWorkState(input);
  const lines = [];
  if (state.pins.length > 0) {
    lines.push('已钉住的关键内容：');
    for (const pin of state.pins) {
      lines.push(`- ${pin.id}${pin.turn === null ? '' : `（第 ${pin.turn} 轮）`}：${clip(pin.text, 240)}`);
    }
  }
  const add = (/** @type {string} */ label, /** @type {string[]} */ rows) => {
    if (rows.length === 0) return;
    lines.push(`${label}：${rows.map((/** @type {string} */ row) => clip(row, 240)).join('；')}`);
  };
  add('已改文件', state.files);
  add('最近命令', state.commands);
  add('待办清单', state.todos);
  add('待处理', state.pending);
  add('用户约束', state.constraints);
  const text = lines.join('\n');
  return text.length <= maxChars ? text : `${text.slice(0, Math.max(0, maxChars - 12))}\n…（已截断）`;
}
