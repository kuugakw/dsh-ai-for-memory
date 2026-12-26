/**
 * Session surface addressing for context clearing.
 *
 * A clear only replaces contiguous surface runs. These helpers snapshot the
 * surface order once per pass, validate turn ranges and emit the replacement
 * note through the orchestrator-owned notice/metrics seams.
 */
import { describeTurns } from './similarity.js';
import { clip } from './text.js';

/**
 * @param {{
 *   appendNotice: (session: any, notice: any, options?: any) => any,
 *   noteInjectedText: (session: any, text: string, source?: string) => any,
 *   priceOfNode: (session: any, seq: any) => number,
 * }} deps
 */
export function createContextSurface(deps) {
  const { appendNotice, noteInjectedText, priceOfNode } = deps;

  /**
   * Snapshot the surface order once for a clear/grouping pass. Building this
   * map for every candidate turn made similarity selection O(turns × nodes)
   * on long conversations.
   * @param {any} session
   * @returns {{nodes: any[], position: Map<number, number>} | null}
   */
  const surfaceIndex = (session) => {
    const nodes = session && session.surface && Array.isArray(session.surface.nodes)
      ? /** @type {any[]} */ (session.surface.nodes) : null;
    if (!nodes || nodes.length === 0) return null;
    const position = new Map();
    nodes.forEach((seq, index) => position.set(seq, index));
    return { nodes, position };
  };

  /**
   * Surface range of one turn, or `null` when clearing it is not safe.
   *
   * A turn is addressable only while every one of its events is still on the
   * surface as one contiguous run: a turn already split by an earlier
   * compaction or clear cannot be replaced as a unit. Node 0 holds the system
   * prompt and is never part of a clear.
   *
   * @param {any} session
   * @param {any} turn
   * @param {{nodes: any[], position: Map<number, number>} | null} [surface]
   */
  const turnRange = (session, turn, surface = null) => {
    const resolved = surface ?? surfaceIndex(session);
    const nodes = resolved ? resolved.nodes : null;
    const seqs = Array.isArray(turn?.surfaceSeqs) ? turn.surfaceSeqs
      : (Array.isArray(turn?.seqs) ? turn.seqs : []);
    if (!nodes || nodes.length === 0 || seqs.length === 0) return null;
    const position = resolved?.position ?? new Map();
    const indexes = [];
    for (const seq of seqs) {
      const index = position.get(seq);
      if (index === undefined) return null;
      indexes.push(index);
    }
    for (let index = 1; index < indexes.length; index += 1) {
      if (indexes[index] !== indexes[index - 1] + 1) return null;
    }
    // Node 0 holds the system prompt and may never be shadowed by a clear.
    if (indexes[0] === 0) {
      const head = typeof session.eventAt === 'function' ? session.eventAt(nodes[0]) : undefined;
      if (!head || head.type === 'system/message') return null;
    }
    return {
      seqs: [...seqs],
      startSeq: seqs[0],
      endSeq: seqs[seqs.length - 1],
      startIdx: indexes[0],
      endIdx: indexes[indexes.length - 1],
    };
  };

  /**
   * Group cleared turns into the contiguous surface runs one replacement can
   * cover. Adjacent cleared turns share a run; a kept turn in between always
   * splits it, so retained context is never swallowed.
   *
   * @param {any} session
   * @param {any} cleared
   * @param {{nodes: any[], position: Map<number, number>} | null} [surface]
   */
  const groupRuns = (session, cleared, surface = null) => {
    const resolved = surface ?? surfaceIndex(session);
    const runs = [];
    for (const turn of cleared) {
      const range = turnRange(session, turn, resolved);
      if (!range) continue;
      const last = runs[runs.length - 1];
      if (last && last.endIdx + 1 === range.startIdx) {
        last.turns.push(turn);
        last.seqs.push(...range.seqs);
        last.endSeq = range.endSeq;
        last.endIdx = range.endIdx;
        last.chars += turn.chars ?? 0;
        last.similarity = Math.max(last.similarity, turn.similarity ?? 0);
      } else {
        runs.push({
          turns: [turn],
          seqs: [...range.seqs],
          startSeq: range.startSeq,
          endSeq: range.endSeq,
          startIdx: range.startIdx,
          endIdx: range.endIdx,
          chars: turn.chars ?? 0,
          similarity: turn.similarity ?? 0,
        });
      }
    }
    return runs;
  };

  /**
   * Replace one surface run with a short model-facing note.
   *
   * The note says what left the window and how to bring it back, so the model
   * keeps a pointer to the archive instead of silently losing the subject. The
   * archive is written before this function is ever called.
   *
   * @param {any} session
   * @param {any} run
   * @param {any} contextId
   * @param {string} [modelNote]
   */
  const clearRun = (session, run, contextId, modelNote = '') => {
    let shadowedTokens = 0;
    for (const seq of run.seqs) shadowedTokens += priceOfNode(session, seq);
    // A mid-task reset clears steps of the running turn, which carry no turn
    // number of their own; describe that case instead of claiming turns left.
    const removed = run.turns.length > 0
      ? describeTurns(run.turns, run.similarity)
      : `本轮较早的 ${run.seqs.length} 个步骤`;
    // Shadow-price protocol: the metering event and its replacement are
    // appended adjacently so a pure consumer can subtract the shadowed price.
    // Pricing is diagnostics; a log that refuses it must not block the clear.
    try {
      session.append('compaction/prune', {
        shadowedRange: { start: run.startSeq, end: run.endSeq },
        shadowedSeqs: run.seqs,
        shadowedTokenCount: shadowedTokens,
      });
    } catch {
      // keep clearing
    }
    // Keep the note model-visible, but tag it as plugin-authored context rather
    // than typing it as user input. DSH's developer/message is a tool/system
    // update (and can fail provider projection), so the stable carrier is a
    // user message with a `notice` source. Real user input keeps kind `user`.
    const text = `【上下文清理】${removed}已清出当前上下文，`
      + (modelNote !== '' ? `${modelNote}\n` : '')
      + `原文完整保存在本对话的记忆存档 ${contextId}。`
      + `需要时调用 aim_context restore（context_id=${contextId}）即可调回。`;
    appendNotice(session, {
      text,
      summary: clip(`上下文清理：${removed}`, 120),
    }, {
      surfaceOp: { op: 'replace', startSeq: run.startSeq, endSeq: run.endSeq },
      sourceEventSeqs: run.seqs,
      swallow: false,
    });
    noteInjectedText(session, text, 'reset');
  };

  return { surfaceIndex, turnRange, groupRuns, clearRun };
}
