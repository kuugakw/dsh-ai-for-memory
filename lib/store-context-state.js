/**
 * Per-conversation prefix note, task state and structured working set.
 *
 * These are local run-state files (not synced memory layers); they live in a
 * separate store mixin so task hydration stays independent of archive IO.
 */
import fs from 'node:fs';
import path from 'node:path';
import { writeJson } from './file-io.js';
import { redactDeep } from './redaction.js';
import { nowIso } from './ids.js';
import { withFileLockSync } from './file-locks.js';
import { normalizeWorkState } from './work-state.js';

/**
 * @template {ReturnType<typeof import('./store-snapshot.js').withSnapshot>} T
 * @param {T} Base
 */
export function withContextState(Base) {
  return class MemoryStoreContextState extends Base {
  /**
   * The prefix replacement note ("续接包") that a hard reset writes into the
   * window.
   *
   * Rebuilding that note from the current window on every reset made the same
   * task read differently after each reset — the kept assistant message moved,
   * the anchor fell back to a follow-up, and the model's behavior drifted with
   * it. The note is therefore persisted next to the archives and reused
   * verbatim while its task anchor is unchanged; only a new substantive
   * request replaces it.
   *
   * @returns {string}
   */
  prefixNoteFile() {
    return path.join(this.contextDir, 'prefix-note.json');
  }

  /** @returns {{text: string, anchor: string, saved_at: string} | null} */
  loadPrefixNote() {
    try {
      const parsed = this._readJsonCached(this.prefixNoteFile());
      if (!parsed || typeof parsed.text !== 'string' || parsed.text.trim() === '') return null;
      return {
        text: parsed.text,
        anchor: typeof parsed.anchor === 'string' ? parsed.anchor : '',
        saved_at: typeof parsed.saved_at === 'string' ? parsed.saved_at : '',
      };
    } catch {
      return null;
    }
  }

  /**
   * @param {{text: string, anchor?: string}} note
   * @returns {{text: string, anchor: string, saved_at: string}}
   */
  savePrefixNote(note) {
    this.init();
    const record = {
      text: String(note?.text ?? '').trim(),
      anchor: String(note?.anchor ?? ''),
      saved_at: nowIso(),
    };
    return withFileLockSync(path.join(this.contextDir, '.write.lock'), () => {
      writeJson(this.prefixNoteFile(), record);
      return record;
    }, { timeoutMs: 30000, staleMs: 30000 });
  }

  /**
   * Durable task state for one conversation.
   *
   * The task anchor used to live only in a process-local Map. A plugin reload
   * or DSH restart mid-task then lost it, and the next short follow-up could
   * overwrite the only remaining brief with "继续". This file keeps the task
   * identity and the latest progress across process lifetimes; the brief text
   * itself is still recomputed when the surface is cleared.
   *
   * @returns {string}
   */
  taskStateFile() {
    return path.join(this.contextDir, 'task-state.json');
  }

  /** @returns {{task: string, task_turn: number|null, progress: string, progress_turn: number|null, latest_request: string, latest_request_turn: number|null, previous: any, saved_at: string} | null} */
  loadTaskState() {
    try {
      const parsed = this._readJsonCached(this.taskStateFile());
      if (!parsed || typeof parsed.task !== 'string' || parsed.task.trim() === '') return null;
      return {
        task: parsed.task.trim(),
        task_turn: Number.isInteger(parsed.task_turn) ? parsed.task_turn : null,
        progress: typeof parsed.progress === 'string' ? parsed.progress : '',
        progress_turn: Number.isInteger(parsed.progress_turn) ? parsed.progress_turn : null,
        latest_request: typeof parsed.latest_request === 'string' ? parsed.latest_request : '',
        latest_request_turn: Number.isInteger(parsed.latest_request_turn) ? parsed.latest_request_turn : null,
        previous: parsed.previous && typeof parsed.previous === 'object' ? parsed.previous : null,
        saved_at: typeof parsed.saved_at === 'string' ? parsed.saved_at : '',
      };
    } catch {
      return null;
    }
  }

  /**
   * @param {{task?: string, task_turn?: number|null, progress?: string, progress_turn?: number|null, latest_request?: string, latest_request_turn?: number|null, previous?: any}} state
   * @returns {{task: string, task_turn: number|null, progress: string, progress_turn: number|null, latest_request: string, latest_request_turn: number|null, previous: any, saved_at: string}}
   */
  saveTaskState(state) {
    this.init();
    const taskTurn = typeof state?.task_turn === 'number' && Number.isInteger(state.task_turn)
      ? state.task_turn : null;
    const progressTurn = typeof state?.progress_turn === 'number' && Number.isInteger(state.progress_turn)
      ? state.progress_turn : null;
    const latestRequestTurn = typeof state?.latest_request_turn === 'number'
      && Number.isInteger(state.latest_request_turn)
      ? state.latest_request_turn : null;
    const record = {
      task: String(state?.task ?? '').trim(),
      task_turn: taskTurn,
      progress: String(state?.progress ?? '').trim(),
      progress_turn: progressTurn,
      latest_request: String(state?.latest_request ?? '').trim(),
      latest_request_turn: latestRequestTurn,
      previous: state?.previous && typeof state.previous === 'object' ? state.previous : null,
      saved_at: nowIso(),
    };
    return withFileLockSync(path.join(this.contextDir, '.write.lock'), () => {
      writeJson(this.taskStateFile(), record);
      return record;
    }, { timeoutMs: 30000, staleMs: 30000 });
  }

  /**
   * Structured working set for one conversation. Kept separate from
   * task-state.json so existing task-anchor hydration and its process-local
   * caches stay untouched; work-state.json is local run state, not a synced
   * memory layer.
   *
   * @returns {string}
   */
  workStateFile() {
    return path.join(this.contextDir, 'work-state.json');
  }

  /** @returns {any} */
  loadWorkState() {
    try {
      const parsed = this._readJsonCached(this.workStateFile());
      return parsed && typeof parsed === 'object' ? normalizeWorkState(parsed) : null;
    } catch {
      return null;
    }
  }

  /** @param {any} state */
  saveWorkState(state) {
    this.init();
    const record = redactDeep(normalizeWorkState({ ...state, updated_at: nowIso() }));
    return withFileLockSync(path.join(this.contextDir, '.write.lock'), () => {
      writeJson(this.workStateFile(), record);
      return record;
    }, { timeoutMs: 30000, staleMs: 30000 });
  }

  /** Drop the local working set when the conversation starts a new task. */
  clearWorkState() {
    try {
      fs.rmSync(this.workStateFile(), { force: true });
    } catch {
      // Best effort; a stale working set must never fail task anchoring.
    }
  }
  };
}
