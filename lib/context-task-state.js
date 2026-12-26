/**
 * Per-session task state (anchor, progress, recent request, one previous task).
 *
 * The maps are owned by the runtime bag so an in-process reload keeps them;
 * this module only owns hydration, mutation and durable persistence.
 */
import { clip, clipBoth } from './text.js';
import { isContinuationRequest, isExplicitNewTask, isResumePreviousTask, isTaskFollowUp } from './context-topical-clear.js';

/**
 * @param {{
 *   taskAnchors: Map<string, any>,
 *   taskTurns: Map<string, any>,
 *   taskProgress: Map<string, any>,
 *   taskLatest: Map<string, any>,
 *   taskPrevious: Map<string, any>,
 *   storeOfSession: (session: any) => any,
 *   deriveTaskAnchor: (session: any) => {text: string, turn: number|null} | null,
 * }} deps
 */
export function createContextTaskState(deps) {
  const { taskAnchors, taskTurns, taskProgress, taskLatest, taskPrevious, storeOfSession, deriveTaskAnchor } = deps;

  /**
   * The task this session is working on. Hydrated lazily from the durable
   * task-state file (or an older prefix-note anchor) so a plugin reload does
   * not turn the next short follow-up into the task.
   *
   * @param {any} session
   * @returns {{task: string, taskTurn: number|null, progress: string, progressTurn: number|null, latestRequest: string, latestRequestTurn: number|null}}
   */
  const taskStateOf = (session) => {
    const id = String(session?.id ?? '');
    if (id === '') return { task: '', taskTurn: null, progress: '', progressTurn: null, latestRequest: '', latestRequestTurn: null };
    if (!taskAnchors.has(id)) {
      try {
        const store = storeOfSession(session);
        const persisted = store && typeof store.loadTaskState === 'function'
          ? store.loadTaskState() : null;
        const legacy = !persisted && store && typeof store.loadPrefixNote === 'function'
          ? store.loadPrefixNote() : null;
        const task = String(persisted?.task ?? legacy?.anchor ?? '').trim();
        if (task !== '') {
          taskAnchors.set(id, task);
          if (Number.isInteger(persisted?.task_turn)) taskTurns.set(id, persisted.task_turn);
          const progress = String(persisted?.progress ?? '').trim();
          const progressTurn = Number.isInteger(persisted?.progress_turn)
            ? persisted.progress_turn : null;
          if (progress !== '') taskProgress.set(id, { text: progress, turn: progressTurn });
          const latest = String(persisted?.latest_request ?? '').trim();
          const latestTurn = Number.isInteger(persisted?.latest_request_turn)
            ? persisted.latest_request_turn : null;
          if (latest !== '') taskLatest.set(id, { text: latest, turn: latestTurn });
          if (persisted?.previous && typeof persisted.previous === 'object'
            && String(persisted.previous.task ?? '').trim() !== '') {
            taskPrevious.set(id, persisted.previous);
          }
        }
      } catch {
        // Hydration is best effort; the live turn can still continue.
      }
    }
    const progress = taskProgress.get(id);
    const latest = taskLatest.get(id);
    return {
      task: String(taskAnchors.get(id) ?? ''),
      taskTurn: Number.isInteger(taskTurns.get(id)) ? taskTurns.get(id) : null,
      progress: String(progress?.text ?? ''),
      progressTurn: Number.isInteger(progress?.turn) ? progress.turn : null,
      latestRequest: String(latest?.text ?? ''),
      latestRequestTurn: Number.isInteger(latest?.turn) ? latest.turn : null,
    };
  };

  /** @param {any} session */
  const persistTaskState = (session) => {
    try {
      const id = String(session?.id ?? '');
      const store = storeOfSession(session);
      if (id === '' || !store || typeof store.saveTaskState !== 'function') return;
      const progress = taskProgress.get(id);
      const latest = taskLatest.get(id);
      store.saveTaskState({
        task: String(taskAnchors.get(id) ?? ''),
        task_turn: Number.isInteger(taskTurns.get(id)) ? taskTurns.get(id) : null,
        progress: String(progress?.text ?? ''),
        progress_turn: Number.isInteger(progress?.turn) ? progress.turn : null,
        latest_request: String(latest?.text ?? ''),
        latest_request_turn: Number.isInteger(latest?.turn) ? latest.turn : null,
        previous: taskPrevious.get(id) ?? null,
      });
    } catch {
      // Persistence is best effort; never fail a turn because of this file.
    }
  };

  /** @param {any} session */
  const taskAnchorOf = (session) => taskStateOf(session).task;

  /**
   * Snapshot the current task and its working set before a side task replaces
   * it. Only one interrupted task is kept: enough to finish "发0.8.5" and then
   * resume the long task that was in progress.
   * @param {any} session
   */
  const snapshotTaskState = (session) => {
    const state = taskStateOf(session);
    let workState = null;
    try {
      const store = storeOfSession(session);
      if (store && typeof store.loadWorkState === 'function') workState = store.loadWorkState();
    } catch {
      // A missing working set must not prevent the anchor snapshot.
    }
    return {
      task: state.task,
      task_turn: state.taskTurn,
      latest_request: state.latestRequest,
      latest_request_turn: state.latestRequestTurn,
      progress: state.progress,
      progress_turn: state.progressTurn,
      work_state: workState,
    };
  };

  /**
   * @param {any} session
   * @param {any} snapshot
   * @returns {boolean}
   */
  const restoreTaskSnapshot = (session, snapshot) => {
    const id = String(session?.id ?? '');
    const task = String(snapshot?.task ?? '').trim();
    if (id === '' || task === '') return false;
    taskAnchors.set(id, task);
    if (Number.isInteger(snapshot?.task_turn)) taskTurns.set(id, snapshot.task_turn);
    else taskTurns.delete(id);
    const latest = String(snapshot?.latest_request ?? '').trim();
    const latestTurn = Number.isInteger(snapshot?.latest_request_turn)
      ? snapshot.latest_request_turn : null;
    if (latest !== '') taskLatest.set(id, { text: latest, turn: latestTurn });
    else taskLatest.delete(id);
    const progress = String(snapshot?.progress ?? '').trim();
    const progressTurn = Number.isInteger(snapshot?.progress_turn)
      ? snapshot.progress_turn : null;
    if (progress !== '') taskProgress.set(id, { text: progress, turn: progressTurn });
    else taskProgress.delete(id);
    try {
      const store = storeOfSession(session);
      if (snapshot?.work_state && store && typeof store.saveWorkState === 'function') {
        store.saveWorkState(snapshot.work_state);
      } else if (store && typeof store.clearWorkState === 'function') {
        store.clearWorkState();
      }
    } catch {
      // The anchor can still resume even when the working set cannot be restored.
    }
    persistTaskState(session);
    return true;
  };

  /**
   * @param {any} session
   * @param {string} text
   * @param {number|null} [turn]
   */
  const noteTaskAnchor = (session, text, turn = null) => {
    if (!session?.id) return;
    const value = clip(String(text ?? '').trim(), 4000);
    if (value === '') return;
    const current = taskStateOf(session);
    const id = String(session.id);
    const pureContinuation = isContinuationRequest(value);
    const followUp = isTaskFollowUp(value);
    const explicitNew = isExplicitNewTask(value);
    const turnValue = Number.isInteger(turn) ? turn : null;
    // A pure acknowledgement changes nothing. A substantive follow-up keeps the
    // original task anchor but is remembered, so the continuation brief carries
    // the newest user instruction as a supplement instead of losing either side.
    if (current.task !== '') {
      // A long task interrupted by a short side task can be restored with an
      // explicit "previous/earlier task" request; swap the two snapshots so
      // the side task is not destroyed either.
      if (isResumePreviousTask(value)) {
        const previous = taskPrevious.get(id);
        if (previous && String(previous.task ?? '').trim() !== '') {
          const currentSnapshot = snapshotTaskState(session);
          if (currentSnapshot.task !== '') taskPrevious.set(id, currentSnapshot);
          if (restoreTaskSnapshot(session, previous)) return;
        }
      }
      // The clear path restates the anchor on every turn-end/clear. Never let
      // an anchor's own wording (which may contain "以及"/"记得") become a
      // pseudo-supplement or overwrite a real supplement.
      if (value === current.task) return;
      if (!explicitNew && pureContinuation) return;
      if (!explicitNew && followUp) {
        const previous = taskLatest.get(id);
        if (!previous || previous.text !== value || previous.turn !== turnValue) {
          taskLatest.set(id, { text: value, turn: turnValue });
          persistTaskState(session);
        }
        return;
      }
    }
    let nextValue = value;
    let nextTurn = turnValue;
    let latestText = value;
    let latestTurn = turnValue;
    if (current.task === '' && pureContinuation && !explicitNew) {
      // Upgrade/restart migration: the persisted task state can be missing, but
      // the session log still contains the real task. Never let "继续" become
      // the anchor merely because the old version had no task-state file.
      const derived = deriveTaskAnchor(session);
      if (derived === null) return;
      nextValue = clip(derived.text.trim(), 4000);
      if (nextValue === '') return;
      if (Number.isInteger(derived.turn)) nextTurn = derived.turn;
      latestText = nextValue;
      latestTurn = nextTurn;
    } else if (current.task === '' && followUp && !explicitNew) {
      // No persisted anchor yet, but the message references an earlier task.
      // Recover the original anchor and keep this message as the supplement.
      const derived = deriveTaskAnchor(session);
      if (derived !== null && String(derived.text).trim() !== '') {
        nextValue = clip(derived.text.trim(), 4000);
        if (Number.isInteger(derived.turn)) nextTurn = derived.turn;
        latestText = value;
        latestTurn = turnValue;
      }
    }
    const previousSnapshot = current.task !== '' && current.task !== nextValue
      ? snapshotTaskState(session) : null;
    taskAnchors.set(id, nextValue);
    if (Number.isInteger(nextTurn)) taskTurns.set(id, nextTurn);
    else taskTurns.delete(id);
    taskLatest.set(id, { text: latestText, turn: latestTurn });
    if (previousSnapshot) taskPrevious.set(id, previousSnapshot);
    // A new task must not inherit the previous task's "最近进展".
    taskProgress.delete(id);
    // Nor its old working set. The new task will rebuild files/commands from
    // its own events and any explicit pin the model adds.
    try {
      const store = storeOfSession(session);
      if (store && typeof store.clearWorkState === 'function') store.clearWorkState();
    } catch {
      // Working-set cleanup is advisory.
    }
    persistTaskState(session);
  };

  /**
   * @param {any} session
   * @param {string} text
   * @param {number|null} [turn]
   */
  const noteTaskProgress = (session, text, turn = null) => {
    if (!session?.id) return;
    const value = clipBoth(String(text ?? '').trim(), 840);
    if (value === '') return;
    const id = String(session.id);
    if (taskStateOf(session).task === '') return;
    const nextTurn = Number.isInteger(turn) ? turn : null;
    const current = taskProgress.get(id);
    if (current && current.text === value && current.turn === nextTurn) return;
    taskProgress.set(id, { text: value, turn: nextTurn });
    persistTaskState(session);
  };

  return {
    taskStateOf,
    taskAnchorOf,
    snapshotTaskState,
    restoreTaskSnapshot,
    persistTaskState,
    noteTaskAnchor,
    noteTaskProgress,
  };
}
