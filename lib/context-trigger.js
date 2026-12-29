/**
 * Trigger recall: deterministic memory lookup on tool failures, memory cues
 * and file-write steps. The runtime state map and panel stats stay reachable
 * from the orchestrator runtime bag.
 */
import {
  TRIGGER_LIMIT, conventionQuery, createTriggerState, cueOf, cueQuery, failureQuery,
  formatTriggerNote, markNoted, noteRepeated, orderTriggerHits, selectTriggerHits,
  takeFailure, takeWriteIntent, triggerTokens,
} from './trigger.js';
import { coldDocIds, knowledgeVersion, recordTriggerAttempt, recordTriggerOutcome, skipTrigger } from './hit-rate.js';
import { registerCitationHits } from './citations.js';
import { recordCitationExposure } from './citation-metrics.js';
import { factAlreadyVisible, incomingRequestText, stepContextText } from './context-turn-helpers.js';
import { captureExplicitMemory } from './explicit-capture.js';

/**
 * @param {{
 *   config: any,
 *   runtime: any,
 *   storeOfSession: (session: any) => any,
 *   appendNotice: (session: any, notice: any, options?: any) => any,
 *   noteInjectedText: (session: any, text: string, source?: string) => any,
 *   isDisposed: () => boolean,
 * }} input
 */
export function createContextTrigger(input) {
  const { config, runtime, storeOfSession, appendNotice, noteInjectedText, isDisposed } = input;

  /** Per-session trigger memory: the unanswered failure and the last note written. */
  const triggerStates = runtime?.triggerStates instanceof Map ? runtime.triggerStates : new Map();
  runtime.triggerStates = triggerStates;

  /**
   * @param {string} id
   * @returns {any}
   */
  const triggerStateOf = (id) => {
    let state = triggerStates.get(id);
    if (!state) {
      state = createTriggerState();
      triggerStates.set(id, state);
      // A long-running process sees hundreds of sessions; the state is a few
      // hundred bytes, but it must still be bounded.
      if (triggerStates.size > 200) {
        const oldest = triggerStates.keys().next().value;
        if (typeof oldest === 'string') triggerStates.delete(oldest);
      }
    }
    return state;
  };

  /**
   * Read memory at the one moment a turn cannot do without it.
   *
   * Three deterministic triggers, none of which needs the model to decide to
   * search:
   *
   *   - `error`: the previous tool step failed. The next step must compare the
   *     failure with what was already learned about it, before the model tries
   *     the same thing a fourth time.
   *   - `cue`: the newest user request itself asks for history ("上次怎么修的",
   *     "我们约定过什么"). That is a memory question, not a fresh one, and it
   *     is answered at the first step of the turn.
   *   - `write`: the previous tool step changed a file. Conventions and past
   *     decisions are filed under the file they constrain, so the step that
   *     builds on the change reads them first — before a second edit locks the
   *     wrong shape in.
   *
   * All stay inside a small budget, inherit only confirmed facts, and are
   * silenced per signature so a retry loop cannot repeat the same note. The
   * note is tagged as plugin-authored data, exactly like the anchor and clear
   * notes, so it is never mistaken for new user input.
   *
   * @param {any} session
   * @param {any} payload
   */
  const maybeTriggerRecall = async (session, payload) => {
    if (payload?.signal?.aborted || isDisposed()) return;
    if (session?.header?.parentSession) return;
    const id = String(session?.id ?? '');
    if (id === '') return;
    const store = storeOfSession(session);
    if (!store || typeof store.search !== 'function') return;
    const step = Number(payload?.step ?? 1);
    const requestText = step <= 1 ? incomingRequestText(payload) : '';
    // Explicit "remember / from now on / we agreed" requests are captured
    // deterministically into the pending queue. This does not depend on the
    // model deciding to call aim_memory, and it never writes a verified fact.
    if (step <= 1 && config.autoCaptureExplicit !== false && requestText.trim() !== '') {
      try {
        const captured = captureExplicitMemory({
          store,
          sessionId: id,
          turn: Number(payload?.turn),
          text: requestText,
        });
        if (captured?.created && !isDisposed()) {
          const notice = `【记忆待确认】已把这条明确要求记为待确认候选（尚未写入事实库）：`
            + `${captured.candidate.text.slice(0, 300)}\n`
            + '在面板「待确认知识」接受、改正或忽略；接受前它不会出现在检索结果里。';
          if (appendNotice(session, { text: notice, summary: '记忆待确认' })) {
            noteInjectedText(session, notice, 'capture');
          }
        }
      } catch {
        // Capture is a side path; a damaged queue must never block the turn.
      }
    }
    if (config.memoryTrigger === false) return;
    const state = triggerStateOf(id);
    const limits = {
      maxHits: Number.isInteger(config.triggerMaxHits) && config.triggerMaxHits > 0
        ? config.triggerMaxHits : TRIGGER_LIMIT.maxHits,
      budgetChars: Number.isFinite(config.triggerBudgetChars) && config.triggerBudgetChars > 64
        ? config.triggerBudgetChars : TRIGGER_LIMIT.budgetChars,
    };
    /** @type {'error'|'cue'|'write'|'topic'|''} */
    let kind = '';
    let cue = '';
    let query = '';
    /** @type {{signature: string, text: string, at: number}|null} */
    let failure = null;
    if (config.triggerOnError !== false) {
      failure = takeFailure(state);
      if (failure) {
        kind = 'error';
        query = failureQuery(failure.text);
      }
    }
    const requestCue = step <= 1 ? cueOf(requestText) : '';
    if (kind === '' && step <= 1 && config.triggerOnCue !== false) {
      cue = requestCue;
      if (cue !== '') {
        kind = 'cue';
        query = cueQuery(requestText);
      }
    }
    if (kind === '' && step <= 1 && config.triggerOnTopic !== false && requestCue === '') {
      // A new task often names a subject without saying "remember". Recall the
      // confirmed knowledge grounded in that subject, but keep it tighter than
      // a cue/error trigger: max two hits and a smaller budget. Lexical
      // grounding is still required below, so a vector-only neighbour cannot
      // become a "fact".
      const candidateQuery = cueQuery(requestText);
      if (candidateQuery !== '' && triggerTokens(candidateQuery).length > 0) {
        kind = 'topic';
        query = candidateQuery;
      }
    }
    if (kind === '' && config.triggerOnWrite !== false) {
      // Consumed even when the search comes back empty: one write buys one
      // attempt, so a long edit loop cannot turn into a search per step.
      const intent = takeWriteIntent(state);
      if (intent) {
        const fileQuery = conventionQuery(intent.path);
        if (fileQuery !== '') {
          kind = 'write';
          cue = intent.path;
          query = fileQuery;
        }
      }
    }
    if (kind === '' || query.trim() === '') return;
    // One note per signature per few minutes: a retry loop checks pre-step on
    // every attempt, and the identical note on every step is pure token waste.
    const key = kind === 'error' && failure
      ? `error:${failure.signature}`
      : kind === 'write' ? `write:${cue.slice(0, 80)}`
        : kind === 'topic' ? `topic:${query.slice(0, 80)}` : `cue:${query.slice(0, 80)}`;
    const hitRoot = typeof store.root === 'string' ? store.root : '';
    // Scan the corpus once per trigger; pass it through every ledger read so a
    // knowledge edit can invalidate a parked signature/cold document and the
    // pre-step still pays for only one directory walk.
    const corpusVersion = hitRoot !== '' ? knowledgeVersion(hitRoot) : 0;
    // The hit-rate guard parks signatures that never produce a note: retrying
    // the same failure for the tenth time must not keep paying for a search
    // whose outcome is known to be empty. A forced probe is a deliberate
    // counterfactual: it runs the search and records the outcome separately.
    let forcedProbe = false;
    if (hitRoot !== '' && kind !== 'cue' && kind !== 'topic') {
      const guard = skipTrigger(hitRoot, { kind, key }, corpusVersion);
      if (guard.skip) return;
      forcedProbe = guard.reason === 'forced probe';
    }
    // A cue is an explicit memory question: always run the deterministic lookup
    // and let `factAlreadyVisible` decide whether a second injection is waste.
    // Errors/writes keep the repetition guard because they fire from tool loops.
    if (kind !== 'cue' && kind !== 'topic' && noteRepeated(state, key, Date.now(), 5 * 60 * 1000)) return;
    if (hitRoot !== '') recordTriggerAttempt(hitRoot, { kind, key }, corpusVersion);
    /**
     * Every recorded attempt must get one delivery outcome, including search
     * failures and disposal before delivery. Otherwise attempts and injected
     * drift apart and the panel reports an unexplained lower delivery rate.
     *
     * @param {{retrieved?: number, docs?: string[], coldCandidates?: number, coldSelected?: number}} [details]
     */
    const recordDeliveryMiss = (details = {}) => {
      if (hitRoot === '') return;
      recordTriggerOutcome(hitRoot, {
        kind, key, retrieved: 0, injected: 0, docs: [], probe: forcedProbe,
        coldCandidates: 0, coldSelected: 0, ...details,
      }, corpusVersion);
    };
    const searchOptions = {
      topK: limits.maxHits * 2,
      detail: 'summary',
      recencyWeight: 0,
      recencyGapFill: 0,
    };
    // The lexical path is the floor. Hybrid adds a local hash-vector channel,
    // which is still model-free but can fail on a corrupt/stale index; if it
    // does, fall back to BM25 instead of silently losing the trigger.
    /** @param {'hybrid'|'bm25'} mode */
    const runTriggerSearch = (mode) => {
      if (kind === 'write') {
        // Conventions are filed by knowledge category, so the file query is
        // spent on the categories that hold rules and decisions rather than on
        // whatever happens to mention the filename. A recorded bug in the same
        // file is a constraint too.
        for (const category of ['workflow_rules', 'project_facts', 'decisions_reasoning', 'errors_fixes']) {
          const rows = store.search(query, { ...searchOptions, mode, category }) ?? [];
          if (rows.length > 0) return rows;
        }
        return [];
      }
      // A tool failure is normally about a recorded fix, so look in
      // `errors_fixes` only. The old fallback searched every category when this
      // was empty and reliably surfaced unrelated preferences for a stack
      // trace; no match here means no note.
      if (kind === 'error') {
        return store.search(query, { ...searchOptions, mode, category: 'errors_fixes' }) ?? [];
      }
      return store.search(query, { ...searchOptions, mode }) ?? [];
    };
    let hits;
    try {
      hits = runTriggerSearch('hybrid');
    } catch {
      try {
        hits = runTriggerSearch('bm25');
      } catch {
        recordDeliveryMiss();
        return;
      }
    }
    const contextText = stepContextText(payload);
    // A document that trigger searches keep retrieving but never select is a
    // ranking hint, not an exclusion. Never remove it from the candidate set:
    // "retrieved but not selected" is produced by the current selector, so a
    // hard filter would make the cold label self-confirming and could starve a
    // document that becomes relevant after the query mix changes.
    // An explicit memory question is never downranked by learned coldness.
    const cold = hitRoot !== '' && kind !== 'cue' && kind !== 'topic'
      ? coldDocIds(hitRoot, corpusVersion) : new Set();
    const usable = hits;
    const ordered = orderTriggerHits(usable, cold);
    // A hit that is already visible in this step is not evidence that the
    // document is useless: it was correctly suppressed as redundant. Counting
    // it as retrieved-but-never-injected would mark it cold after a few turns
    // and demote it exactly when a later context clear makes it needed again.
    const docIds = usable
      .filter((/** @type {any} */ hit) => !factAlreadyVisible(hit, contextText))
      .map((/** @type {any} */ hit) => String(hit?.doc_id ?? ''))
      .filter((/** @type {string} */ id) => id !== '');
    const effectiveLimits = kind === 'topic'
      ? { ...limits, maxHits: Math.min(limits.maxHits, 2), budgetChars: Math.min(limits.budgetChars, 320), minBm25: 0.8 }
      : limits;
    const selected = selectTriggerHits(ordered, { ...effectiveLimits, query })
      .filter((hit) => !factAlreadyVisible(hit, contextText));
    const coldSelected = cold.size === 0
      ? 0
      : selected.filter((hit) => cold.has(String(hit?.doc_id ?? ''))).length;
    if (selected.length === 0) {
      recordDeliveryMiss({
        retrieved: usable.length, docs: docIds,
        coldCandidates: cold.size, coldSelected,
      });
      return;
    }
    const note = formatTriggerNote({ kind, cue, hits: selected });
    if (note === '') { recordDeliveryMiss({ retrieved: usable.length, docs: docIds, coldCandidates: cold.size, coldSelected }); return; }
    // The search may have awaited an engine/index refresh; a plugin reload can
    // have disposed this activation in the meantime. Never inject from the old
    // closure into a surface now owned by the new activation.
    if (isDisposed()) { recordDeliveryMiss({ retrieved: usable.length, docs: docIds, coldCandidates: cold.size, coldSelected }); return; }
    // Same carrier rule as the anchor and clear notes: model-visible, but
    // tagged as a plugin notice rather than genuine user input.
    if (!appendNotice(session, {
      text: note,
      summary: kind === 'error' ? '记忆触发·报错'
        : kind === 'write' ? '记忆触发·改动'
          : kind === 'topic' ? '记忆触发·主题' : '记忆触发·线索',
    })) {
      recordDeliveryMiss({
        retrieved: usable.length, docs: docIds,
        coldCandidates: cold.size, coldSelected,
      });
      return;
    }
    noteInjectedText(session, note, 'trigger');
    registerCitationHits(runtime, id, selected);
    recordCitationExposure(hitRoot, selected.map((hit) => hit.doc_id), {
      session: id,
      source: 'trigger',
    });
    if (hitRoot !== '') {
      recordTriggerOutcome(hitRoot, {
        kind, key, retrieved: usable.length, injected: selected.length, docs: docIds,
        injectedDocs: selected.map((hit) => String(hit.doc_id ?? '')).filter((id) => id !== ''),
        probe: forcedProbe, coldCandidates: cold.size, coldSelected,
      }, corpusVersion);
    }
    markNoted(state, key);
    // Process-wide counter for the panel's live status card. Counts notes that
    // actually reached the context: delivery, not proof of use.
    try {
      const stats = runtime.triggerStats && typeof runtime.triggerStats === 'object'
        ? runtime.triggerStats
        : (runtime.triggerStats = { cue: 0, error: 0, write: 0, topic: 0, lastAt: '', lastKind: '' });
      stats[kind] = Number(stats[kind] ?? 0) + 1;
      stats.lastAt = new Date().toISOString();
      stats.lastKind = kind;
    } catch {
      // Statistics must never break the injection path.
    }
    if (failure) state.pending.delete(failure.signature);
    // Trigger delivery is exposure, not proof of use. recordKnowledgeUsage is
    // deliberately not called here: counting an injection as a read made the
    // document look "recently used", which fed its own recency weight.
    const ids = selected.map((hit) => String(hit.doc_id ?? '')).filter(Boolean).join(', ');
    const label = kind === 'error' ? '报错'
      : kind === 'write' ? `改动：${cue}`
        : kind === 'topic' ? '主题' : `线索：${cue}`;
    console.info(`[ai-for-memory] 记忆触发（${label}）`
      + `向上下文注入 ${selected.length} 条：${ids}`);
  };

  return { triggerStateOf, maybeTriggerRecall };
}
