/**
 * MemoryStore knowledge layer.
 *
 * Methods for the knowledge layer, composed into the flat store prototype by
 * store.js (no inheritance between layers).
 */

import { CATEGORIES } from './memory-constants.js';
import { listJsonlFiles, readJson, writeJson } from './file-io.js';
import { nowIso } from './ids.js';
import { clip } from './text.js';
import { importanceOf as computeImportance, expiresAtFor } from './importance.js';
import { candidatesFromDecision, candidatesFromRecord, candidatesFromTurn, clipKnowledgeText, findConflicts, findDuplicate, findDuplicateMatch, materialChange, knowledgeKey, normalizeKnowledge, normalizeProvenance, normalizeSource, normalizeText, withTokens } from './knowledge.js';
import { refreshWatchMetadata } from './knowledge-watch.js';
/**
 * @template {ReturnType<typeof import('./store-knowledge-search.js').withKnowledgeSearch>} T
 * @param {T} Base
 */
export function withKnowledge(Base) {
  return class MemoryStoreKnowledge extends Base {

  /**
   * Record one incident as a separately labeled knowledge type.
   *
   * Incidents are dated evidence, not claims about the project, so they bypass
   * the conflict gate: a new incident never asks for confirmation and never
   * overwrites a fact. The text is a fixed template so every incident stays
   * readable and searchable in the same shape.
   */
  recordIncident(input = /** @type {any} */ ({})) {
    /** @param {any} value */
    const field = (value) => String(value ?? '').trim();
    const title = field(input.title);
    if (title === '') throw new Error('incident 需要 title');
    const severity = ['low', 'medium', 'high'].includes(input.severity) ? input.severity : 'medium';
    const status = ['open', 'mitigated', 'resolved'].includes(input.status) ? input.status : 'open';
    const occurredAt = field(input.occurred_at) !== '' ? field(input.occurred_at) : nowIso();
    const details = [];
    for (const [label, value] of [
      ['发生了什么', input.what_happened],
      ['影响', input.impact],
      ['原因', input.cause],
      ['处理', input.fix],
      ['预防', input.prevention],
    ]) {
      const text = field(value);
      if (text !== '') details.push(`${label}：${text}`);
    }
    // Incidents are model prose, not verified facts. Keep one compact sentence
    // (the knowledge layer's invariant) instead of a six-line template that
    // dominates BM25 and the panel.
    const text = `[事故] ${title}${details.length > 0 ? `：${details.join('；')}` : ''}`
      + `（严重度：${severity}；状态：${status}；发生时间：${occurredAt}）`;
    const tags = [...new Set([
      'incident', severity, status,
      ...(Array.isArray(input.tags) ? /** @type {any[]} */ (input.tags).map((tag) => field(tag)).filter(Boolean) : []),
    ])].slice(0, 8);
    return this.remember({
      doc_id: field(input.doc_id) !== '' ? field(input.doc_id) : undefined,
      text,
      category: 'incidents',
      source: 'incident',
      tags,
      // Model prose: low confidence and needs a user confirmation before it
      // stops carrying the unverified badge.
      confidence: 0.55,
      provenance: 'model',
      verified: false,
      evidence: [{ kind: 'incident', ref: field(input.source) || 'incident', at: occurredAt }],
    }, { confirm: true });
  }

  /**
   * Upsert one knowledge document.
   *
   * The id is derived from the text when the caller does not name one, so
   * writing the same fact twice merges into one document instead of creating a
   * second copy. Updates keep the original `created_at` and append provenance
   * instead of replacing it.
   *
   * A fact that *disagrees* with what is already stored is not written: when a
   * related document exists with a different wording, the call returns
   * `needs_confirm` and the caller has to ask the user, then retry with
   * `{ confirm: true }`. Programmatic mining uses `preserveText: true` instead:
   * it may add evidence to an existing fact, but it must never rewrite the
   * sentence the user already confirmed.
   *
   * An explicit `doc_id` that already exists names the document to rewrite. It
   * needs the same confirmation as a detected conflict; with `confirm: true`
   * the new text replaces that document's body (the old text stays in
   * `changes`), which is how a confirmed "use the new value" is applied.
   *
   * @param {{doc_id?: string, text: string, category?: string, source?: string,
   *   tags?: string[], url?: string, confidence?: number, evidence?: object[], [key: string]: any}} input
   * @param {{confirm?: boolean, preserveText?: boolean, [key: string]: any}} [options]
   */
  remember(input, options = /** @type {any} */ ({})) {
    return this._withKnowledgeLock(() => this._rememberLocked(input, options));
  }

  /**
   * Async wait variant used by HTTP/MCP write handlers.
   * @param {any} input
   * @param {any} [options]
   */
  async rememberAsync(input, options = /** @type {any} */ ({})) {
    await this._warmKnowledgeTokensAsync();
    return this._withKnowledgeLockMirroredAsync(() => this._rememberLocked(input, options));
  }

  /**
   * Refresh a document's file fingerprints without changing its sentence or
   * revision. Used after the user has checked that a stale statement still
   * describes the current files.
   *
   * @param {string} docId
   */
  revalidateKnowledge(docId) {
    return this._withKnowledgeLock(() => this._revalidateKnowledgeLocked(docId));
  }

  /** @param {string} docId */
  _revalidateKnowledgeLocked(docId) {
    const id = String(docId ?? '').trim();
    if (id === '') throw new Error('revalidate 需要 doc_id');
    this.init();
    const doc = this.documents().find((/** @type {any} */ item) => item.doc_id === id);
    if (!doc) throw new Error(`未找到知识文档：${id}`);
    const file = this.knowledgeFilePath(doc.doc_id);
    const data = {
      ...doc,
      ...refreshWatchMetadata(doc),
      updated_at: nowIso(),
    };
    writeJson(file, data);
    this._queueKnowledgeMutation?.('upsert', file, data);
    this._bumpEpoch?.();
    this._rememberInDocumentsCache?.(data);
    this._knowledgeStatsCache = null;
    this._pendingKnowledgeCache = null;
    this._pendingPromotionsCache = null;
    const sqlite = this.knowledgeStore();
    this._mirrorWrite(() => sqlite?.upsert(data));
    return { ...data, file: this.relative(file) };
  }



  /** @param {any} input @param {any} [options] */
  _rememberLocked(input, options = /** @type {any} */ ({})) {
    const doc = normalizeKnowledge(input, this.maxContentChars);
    if (this.redactSecrets) doc.doc_id = this.redactText(doc.doc_id);
    // Knowledge is the most exported layer (JSON/Markdown/SQLite/MCP); scrub
    // credentials before they ever reach the doc text.
    doc.text = this.redactText(doc.text);
    const incomingText = doc.text;
    if (doc.text.length > this.maxContentChars) doc.text = clipKnowledgeText(doc.text, this.maxContentChars);

    this.init();
    const existingDocs = this.documents();
    // A caller-supplied doc_id is a naming convenience, not a second dedupe
    // namespace. The same text under a different custom id must land in the
    // existing document. An id that is already taken by different text is an
    // explicit rewrite target: it is never silently written over, but it may be
    // overwritten with `confirm: true`.
    const explicitId = typeof input?.doc_id === 'string' ? input.doc_id.trim() : '';
    const incomingTokens = withTokens([{ text: doc.text }])[0].tokens;
    const incomingTokenList = [...incomingTokens];
    // Both duplicate and conflict detection need at least one shared content
    // token. Filtering by the incoming token set keeps the common case (a new
    // fact unrelated to most of the corpus) from computing Jaccard against every
    // document. The explicit id is always included so a rewrite target with an
    // unusual wording is still found.
    // Candidate lookup must not tokenize or copy the whole corpus on every
    // write. `_tokensForDoc` memoizes tokens by frozen document identity, so
    // unchanged docs keep their tokens even after the documents array is
    // rebuilt; only matching candidates get the token-bearing copy used by
    // duplicate/conflict detection below.
    let explicitDoc = null;
    let existingId = false;
    const candidateDocs = [];
    for (const item of existingDocs) {
      if (item.doc_id === explicitId) explicitDoc = item;
      if (item.doc_id === doc.doc_id) existingId = true;
      if (item.doc_id === explicitId) {
        candidateDocs.push({ ...item, tokens: this._tokensForDoc(item) });
        continue;
      }
      const tokens = this._tokensForDoc(item);
      let sharesToken = false;
      for (const token of incomingTokenList) {
        if (tokens.has(token)) {
          sharesToken = true;
          break;
        }
      }
      if (sharesToken) candidateDocs.push({ ...item, tokens });
    }
    const duplicateMatch = findDuplicateMatch(doc.text, candidateDocs, { tokens: incomingTokens });
    const duplicateDoc = duplicateMatch?.doc ?? null;
    // An explicit id with different text names a document the caller wants to
    // rewrite. That is never silent: without confirm it is a proposed update,
    // and with confirm the body is replaced (audited in `changes`).
    const explicitRewrite = explicitDoc !== null && explicitDoc.text !== doc.text;
    // Near-duplicates are normally merged silently. A changed value is not a
    // restatement though: "端口 8080" → "端口 8081" has >0.85 token overlap and
    // would otherwise bypass the conflict gate and overwrite the old value with
    // no visible signal. materialChange() turns that into an explicit update.
    const targetDoc = explicitRewrite ? explicitDoc : duplicateDoc;
    const change = targetDoc ? materialChange(targetDoc.text, doc.text) : null;
    // A near-duplicate is not automatically a safe restatement. The token
    // threshold cannot distinguish "短生命周期" from "长生命周期", and a
    // verified/user-confirmed target must not be rewritten (while inheriting
    // its confirmed state) without an explicit confirmation. `preserveText`
    // mining never rewrites the sentence, so it can still merge evidence.
    const targetTrusted = Boolean(targetDoc && (
      targetDoc.confirmed === true
      || targetDoc.verified === true
      || normalizeProvenance(targetDoc.provenance, targetDoc.source) !== 'model'
    ));
    const duplicateTextChanged = Boolean(duplicateDoc
      && normalizeText(duplicateDoc.text) !== normalizeText(doc.text));
    const duplicateNeedsConfirm = duplicateTextChanged && targetTrusted && !change;
    if (targetDoc) {
      doc.doc_id = targetDoc.doc_id;
    } else if (existingId) {
      doc.doc_id = knowledgeKey(doc.text);
    }
    // Mining is not a user edit. It may add evidence to an existing fact, but a
    // different sentence (even a paraphrase) must not replace the stored one.
    // A material value/URL/polarity change is stronger: it is a proposed update,
    // reported to the caller but never written.
    const preserveText = options.preserveText === true;
    const preservedText = preserveText && targetDoc && targetDoc.text !== incomingText;
    if (preserveText && targetDoc && change) {
      const update = {
        doc_id: targetDoc.doc_id,
        text: targetDoc.text,
        category: typeof targetDoc.category === 'string' ? targetDoc.category : '',
        similarity: Number((duplicateMatch?.score ?? 1).toFixed(3)),
        update: true,
        change,
      };

      return this.reportConflict({
        needs_confirm: true,
        kind: 'update',
        pending: { doc_id: targetDoc.doc_id, text: incomingText, category: doc.category, update_of: targetDoc.doc_id },
        conflicts: [update],
      });
    }
    if (preservedText) {
      // Keep the confirmed wording; the new evidence is merged below.
      doc.text = targetDoc.text;
    }
    // Incident records may skip the gate only when they are new. Reusing
    // `category: incidents` to rewrite an existing fact must not bypass the
    // confirm-before-overwrite rule (and must not inherit its verified state).
    const newIncident = doc.category === 'incidents' && targetDoc === null;
    if (options.confirm !== true && !newIncident && !preserveText) {
      const conflicts = findConflicts(doc.text, candidateDocs);
      if (explicitRewrite) {
        const similarity = explicitDoc.doc_id === duplicateDoc?.doc_id
          ? Number((duplicateMatch?.score ?? 0).toFixed(3))
          : 0;
        return this.reportConflict({
          needs_confirm: true,
          kind: 'update',
          pending: { doc_id: doc.doc_id, text: doc.text, category: doc.category, update_of: explicitDoc.doc_id },
          conflicts: [{
            doc_id: explicitDoc.doc_id,
            text: explicitDoc.text,
            category: typeof explicitDoc.category === 'string' ? explicitDoc.category : '',
            similarity,
            update: true,
            change: change ?? { kind: 'text', before: [explicitDoc.text], after: [doc.text] },
          }, ...conflicts].slice(0, 3),
        });
      }
      if (duplicateDoc && (change || duplicateNeedsConfirm)) {
        const detected = change ?? {
          kind: 'text',
          before: [duplicateDoc.text],
          after: [doc.text],
        };
        const update = {
          doc_id: duplicateDoc.doc_id,
          text: duplicateDoc.text,
          category: typeof duplicateDoc.category === 'string' ? duplicateDoc.category : '',
          similarity: Number((duplicateMatch?.score ?? 1).toFixed(3)),
          update: true,
          change: detected,
        };
        return this.reportConflict({
          needs_confirm: true,
          kind: 'update',
          pending: { doc_id: doc.doc_id, text: doc.text, category: doc.category, update_of: duplicateDoc.doc_id },
          conflicts: [update, ...conflicts].slice(0, 3),
        });
      }
      if (conflicts.length > 0) {
        return this.reportConflict({
          needs_confirm: true,
          kind: 'conflict',
          pending: { doc_id: doc.doc_id, text: doc.text, category: doc.category },
          conflicts,
        });
      }
    }
    const { file, previous, data } = this._mergeStoredKnowledge(doc, change, options);
    const sqlite = this.knowledgeStore();
    // Tags, url and evidence are caller-supplied too (tool, panel and MCP all
    // accept them), so the whole record is redacted at the write boundary, not
    // just the sentence. doc_id stays stable: it is identity, not content.
    if (this.redactSecrets) {
      Object.assign(data, this.redactValue(data));
      data.doc_id = doc.doc_id;
    }
    writeJson(file, data);
    this._queueKnowledgeMutation('upsert', file, data);
    this._bumpEpoch();
    this._rememberInDocumentsCache(data);
    this._knowledgeStatsCache = null;
    this._pendingKnowledgeCache = null;
    this._pendingPromotionsCache = null;
    // A confirmed update resolves any legacy review item for the same target.
    // Only an explicit user confirmation counts; a preserved mining merge is
    // not a resolution. New runs never enqueue, but old items may still exist.
    if (options.confirm === true && targetDoc && !preservedText) {
      this.clearPendingPromotionFor(targetDoc.doc_id, incomingText);
      // The user made the call; close the matching conflict report so the audit
      // trail does not keep the write in the "unconfirmed" count.
      this._settleConflicts(targetDoc.doc_id);
    }
    // Dual-write in SQLite mode: SQLite is the read path, the JSON file stays as
    // a mirror so switching back to the JSON backend loses nothing. This is a
    // derived write: it must never turn an already-durable JSON write into a
    // failure (the caller would retry and report a conflict that does not
    // exist). A failed upsert only costs a full re-import on the next open.
    this._mirrorWrite(() => sqlite?.upsert(data));
    return {
      ...data,
      merged: Boolean(previous),
      preserved_text: preservedText === true,
      file: this.relative(file),
    };
  }

  /**
   * Merge an incoming document with whatever is already stored under its id.
   *
   * Pure read + compute: resolves the canonical file (JSON first — a hand edit
   * must win over a lagging SQLite mirror), derives revision/TTL, and folds
   * evidence, changes, tags, provenance and confirmation state from the old
   * record. It never writes; `_rememberLocked` owns the durable step.
   *
   * @param {any} doc - the normalized, redacted incoming document
   * @param {any} change - the material change detected against the target, if any
   * @param {any} [options]
   * @returns {{file: string, previous: any, data: any}}
   */
  _mergeStoredKnowledge(doc, change, options = /** @type {any} */ ({})) {
    const file = this.knowledgeFilePath(doc.doc_id);
    const sqlite = this.knowledgeStore();
    // JSON is canonical. A hand-edited JSON body must win over the derived
    // SQLite row; the mirror may lag (or be stale after a crash), and using it
    // first would roll the user's correction back into the mirror.
    const previous = readJson(file) ?? (sqlite ? sqlite.getById(doc.doc_id) : null);
    const now = nowIso();
    const data = {
      ...doc,
      created_at: typeof previous?.created_at === 'string' ? previous.created_at : now,
      updated_at: now,
      // Revision tracks sentence changes, not evidence counts. A preserved
      // mining merge must not look like a user edit in the panel.
      revision: previous
        ? (typeof previous.text === 'string' && previous.text !== doc.text
          ? (Number.isInteger(previous.revision) ? previous.revision + 1 : 1)
          : (Number.isInteger(previous.revision) ? previous.revision : 1))
        : 1,
    };
    // A file binding is updated only when the caller supplied watch_paths (an
    // empty array clears it). Edits from the panel or an admin route that omit
    // the field keep the existing binding; an explicit confirmation refreshes
    // the baseline so "still true" also means "checked against the current file".
    if (Array.isArray(doc.watch_paths)) {
      if (!Array.isArray(doc.watch_state)) {
        Object.assign(data, refreshWatchMetadata(doc));
      } else if (typeof doc.watch_checked_at !== 'string') {
        data.watch_checked_at = now;
      }
    } else if (previous && Array.isArray(previous.watch_paths)) {
      data.watch_paths = previous.watch_paths;
      data.watch_state = Array.isArray(previous.watch_state) ? previous.watch_state : [];
      data.watch_checked_at = typeof previous.watch_checked_at === 'string' ? previous.watch_checked_at : '';
      if (options.confirm === true) {
        Object.assign(data, refreshWatchMetadata(data));
      }
    }
    // TTL is derived at write time from the document's standing: confirmed facts
    // get no expiry, an unconfirmed note gets the configured lifetime scaled by
    // its importance (see lib/importance.js). A rewrite of the same document
    // re-derives it from the new text, which is the point of the score.
    if (this.ttlDays > 0) {
      const scored = computeImportance(data, { now: Date.now(), usage: this.knowledgeUsage() });
      const expires = expiresAtFor(data, { ttlDays: this.ttlDays, importance: scored.score, now: Date.now() });
      if (expires !== '') data.expires_at = expires;
      else delete data.expires_at;
    } else if (typeof data.expires_at === 'string') {
      // Turning TTL off must not leave a stale deadline behind.
      delete data.expires_at;
    }
    if (previous) {
      // Provenance accumulates: the same fact confirmed in another layer is
      // stronger evidence, not a replacement. The first producer stays the
      // named source; later producers show up in the evidence trail.
      const evidence = [...(Array.isArray(previous.evidence) ? previous.evidence : [])];
      for (const item of /** @type {any[]} */ (doc.evidence)) evidence.push(item);
      data.evidence = evidence.slice(-20);
      // Keep a short audit trail when the stored sentence itself changes.
      // `revision` alone cannot tell a restatement from a real value update.
      const changes = /** @type {any[]} */ (Array.isArray(previous.changes) ? previous.changes : [])
        .filter((item) => item && typeof item === 'object')
        .slice(-4);
      if (typeof previous.text === 'string' && previous.text !== doc.text) {
        const detected = change ?? { kind: 'text', before: [previous.text], after: [doc.text] };
        changes.push({
          at: now,
          kind: detected.kind,
          before: detected.before,
          after: detected.after,
          previous_text: previous.text,
        });
      }
      if (changes.length > 0) data.changes = changes.slice(-5);
      const tags = [...new Set([
        ...(Array.isArray(previous.tags) ? previous.tags : []),
        ...doc.tags,
      ])].slice(0, 8);
      data.tags = tags;
      if (doc.url === '' && typeof previous.url === 'string') data.url = previous.url;
      const previousSource = typeof previous.source === 'string' ? previous.source : '';
      data.source = previousSource !== '' && previousSource !== 'unknown' ? previousSource : doc.source;
      // Never let a model claim downgrade a user/verified fact that happens to
      // share the same text. Provenance only moves up this ladder.
      /** @type {Record<string, number>} */
      const rank = { model: 0, authored: 1, user: 2 };
      const previousProvenance = normalizeProvenance(previous.provenance, previousSource);
      const previousConfirmed = previous.confirmed === true
        || (Array.isArray(previous.evidence)
          && /** @type {any[]} */ (previous.evidence).some((item) => item && item.kind === 'user-confirm'))
        || (normalizeSource(previousSource) === 'user-confirmed' && previous.verified === true);
      const previousVerified = typeof previous.verified === 'boolean'
        ? previous.verified
        : previousProvenance !== 'model';
      if ((rank[doc.provenance] ?? 0) < (rank[previousProvenance] ?? 0)) {
        data.provenance = previousProvenance;
      }
      data.confirmed = previousConfirmed || doc.confirmed === true;
      data.verified = data.confirmed || previousVerified || doc.verified === true;
      if (typeof previous.confidence === 'number') {
        data.confidence = Math.max(previous.confidence, doc.confidence);
      }
    }
    return { file, previous, data };
  }

  /** `{documents, categories, sources}` for the knowledge layer. */
  knowledgeStats() {
    if (this._cacheFresh(this._knowledgeStatsCache)) {
      return {
        ...this._knowledgeStatsCache.value,
        categories: { ...this._knowledgeStatsCache.value.categories },
        sources: { ...this._knowledgeStatsCache.value.sources },
      };
    }
    const docs = this.documents();
    /** @type {Record<string, number>} */
    const categories = {};
    /** @type {Record<string, number>} */
    const sources = {};
    for (const doc of docs) {
      categories[doc.category] = (categories[doc.category] ?? 0) + 1;
      sources[doc.source] = (sources[doc.source] ?? 0) + 1;
    }
    const value = { documents: docs.length, categories, sources, pendingUpdates: this.pendingPromotions().length };
    this._knowledgeStatsCache = { at: Date.now(), epoch: this._epoch(), value };
    return value;
  }

  /**
   * Mine the three layers for knowledge and write it.
   *
   * Sources: the process log, the categorized archive, archived conversation
   * contexts (user-stated rules only) and decision reviews. Each mined item is
   * deduplicated against existing knowledge and remembered in a ledger, so a
   * second run adds nothing.
   *
   * @param {{dryRun?: boolean, limit?: number, queue?: boolean, [key: string]: any}} [options]
   * @returns {{dryRun: boolean, scanned: any, added: any[], merged: any[],
   *   pending: any[], skipped: number, skippedUnverified?: any, remaining: number, [key: string]: any}}
   */
  promoteKnowledge(options = /** @type {any} */ ({})) {
    const dryRun = options.dryRun === true;
    const queue = options.queue === true;
    const limit = typeof options.limit === 'number' && Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 60;
    this.init();

    const ledger = this.promotedLedger();
    const already = new Set(Object.keys(ledger.refs));
    const candidates = [];
    const refs = [];
    const scanned = { staging: 0, archive: 0, contexts: 0, decisions: 0 };
    const skippedUnverified = { staging: 0, archive: 0 };
    // staging/ and archive/ hold the same evidence (archive is the derived view),
    // so a record must be mined once. Collect the raw ids first and skip the
    // archive copy, otherwise the same sentence becomes two candidates.
    const seenRecords = new Set();

    for (const row of this.stagingRecords()) {
      if (row.dedup_id) seenRecords.add(String(row.dedup_id));
      // Unverified records are the model talking to itself. Leave them pending
      // (do not consume their refs), so they cannot be laundered into knowledge
      // and can still be mined after a real verification step.
      if (row.verify !== 'pass') {
        skippedUnverified.staging += 1;
        continue;
      }
      scanned.staging += 1;
      const ref = `staging:${String(row.dedup_id ?? '')}`;
      if (already.has(ref)) continue;
      refs.push(ref);
      for (const candidate of candidatesFromRecord(row, 'staging')) candidates.push(candidate);
    }
    for (const category of CATEGORIES) {
      // Page backwards instead of looking only at the newest 500 rows. With
      // autoArchive, an old un-mined row would otherwise never reach promote
      // even though pendingKnowledge() still counted it.
      for (let offset = 0; ; offset += 500) {
        const page = this.archiveEntries(category, 500, offset);
        if (page.length === 0) break;
        for (const row of page) {
          if (row.dedup_id && seenRecords.has(String(row.dedup_id))) continue;
          if (row.verify !== 'pass') {
            skippedUnverified.archive += 1;
            continue;
          }
          scanned.archive += 1;
          const ref = `archive:${String(row.dedup_id ?? '')}`;
          if (already.has(ref)) continue;
          refs.push(ref);
          for (const candidate of candidatesFromRecord(row, 'archive')) candidates.push(candidate);
        }
        if (page.length < 500) break;
      }
    }
    for (const meta of this.listContexts()) {
      const count = Number(meta.turn_count ?? 0);
      const contextId = String(meta.context_id);
      // Sequential turn refs let us skip an already mined context without
      // parsing its full turns again. Non-sequential numbering falls through to
      // the normal safe path.
      if (Number.isInteger(count) && count > 0) {
        let covered = true;
        for (let turn = 1; turn <= count; turn += 1) {
          if (!already.has(`context:${contextId}#turn${turn}`)) {
            covered = false;
            break;
          }
        }
        if (covered) continue;
      }
      const record = this.loadContext(meta.context_id);
      if (!record) continue;
      for (const turn of Array.isArray(record.turns) ? record.turns : []) {
        const ref = `context:${record.context_id}#turn${turn?.turn ?? '?'}`;
        if (already.has(ref)) continue;
        scanned.contexts += 1;
        refs.push(ref);
        for (const candidate of candidatesFromTurn(turn, record.context_id)) candidates.push(candidate);
      }
    }
    for (const row of this.decisionRecords(500)) {
      const ref = `decision:${String(row.decision_id ?? '')}`;
      if (already.has(ref)) continue;
      scanned.decisions += 1;
      refs.push(ref);
      for (const candidate of candidatesFromDecision(row)) candidates.push(candidate);
    }

    const fresh = candidates.filter((candidate) => !already.has(candidate.source_ref));
    const work = withTokens(this.documents());
    const added = [];
    const merged = [];
    const pending = [];
    const queued = [];
    const processedRefs = new Set();
    const promotedEntries = [];
    let skipped = 0;

    for (const candidate of fresh) {
      if (added.length + merged.length >= limit) break;
      const duplicate = findDuplicate(candidate.text, work);
      const record = {
        doc_id: duplicate ? duplicate.doc_id : knowledgeKey(candidate.text),
        text: candidate.text,
        category: candidate.category,
        source: candidate.source,
        tags: candidate.tags,
        url: candidate.url,
        confidence: candidate.confidence,
        provenance: candidate.provenance ?? 'model',
        verified: candidate.verified === true,
        evidence: [{ kind: candidate.source_ref.split(':')[0], ref: candidate.source_ref, at: new Date().toISOString() }],
      };

      if (dryRun) {
        // Preview only: report a material change as a pending update instead of
        // pretending it would silently merge.
        const change = duplicate ? materialChange(/** @type {any} */ (duplicate).text, candidate.text) : null;
        if (duplicate && change) {
          pending.push({
            update_of: duplicate.doc_id,
            text: candidate.text,
            category: candidate.category,
            source: candidate.source,
            source_ref: candidate.source_ref,
            reason: 'update',
            change,
          });
          skipped += 1;
          continue;
        }
        processedRefs.add(candidate.source_ref);
        if (duplicate) {
          merged.push({
            doc_id: duplicate.doc_id,
            text: /** @type {any} */ (duplicate).text,
            proposed_text: candidate.text,
            source_ref: candidate.source_ref,
            provenance: candidate.provenance ?? 'model',
            verified: candidate.verified === true,
            preserved: /** @type {any} */ (duplicate).text !== candidate.text,
          });
        } else {
          added.push({
            doc_id: record.doc_id,
            text: candidate.text,
            category: candidate.category,
            source: candidate.source,
            provenance: candidate.provenance ?? 'model',
            verified: candidate.verified === true,
          });
          work.push(withTokens([record])[0]);
        }
        continue;
      }

      // Automatic tidy can queue new facts for review instead of creating
      // unverified documents. Existing facts still follow the normal
      // merge/conflict path so stale updates cannot silently overwrite them.
      if (queue) {
        const queuedItem = this.queueKnowledgeCandidate({
          ...record,
          source_ref: candidate.source_ref,
        });
        if (queuedItem) {
          queued.push({
            pending_id: queuedItem.pending_id,
            text: queuedItem.text,
            category: queuedItem.category,
            source: queuedItem.source,
            source_ref: queuedItem.source_ref,
          });
        }
        processedRefs.add(candidate.source_ref);
        promotedEntries.push({ ref: candidate.source_ref, doc_id: '' });
        continue;
      }

      // Mining may support an existing fact, but it may not rewrite it. A
      // material change comes back as `needs_confirm`; report it in `pending`
      // and queue it for human review, leaving the source ref unconsumed until
      // the user decides.
      const saved = this.remember(record, { preserveText: true });
      if (saved?.needs_confirm) {
        const item = {
          ...(saved.pending ?? {
            doc_id: duplicate?.doc_id ?? record.doc_id,
            text: candidate.text,
            category: candidate.category,
          }),
          update_of: saved.pending?.update_of ?? duplicate?.doc_id ?? '',
          source: candidate.source,
          source_ref: candidate.source_ref,
          provenance: candidate.provenance ?? 'model',
          verified: candidate.verified === true,
          reason: saved.kind ?? 'update',
          conflicts: Array.isArray(saved.conflicts) ? saved.conflicts : [],
        };
        pending.push(item);
        if (!dryRun) this.queueKnowledgeProposal(item);
        skipped += 1;
        continue;
      }
      processedRefs.add(candidate.source_ref);
      if (saved?.merged) {
        merged.push({
          doc_id: saved.doc_id,
          text: saved.text,
          proposed_text: candidate.text,
          source_ref: candidate.source_ref,
          provenance: candidate.provenance ?? 'model',
          verified: candidate.verified === true,
          preserved: saved.preserved_text === true,
        });
      } else {
        added.push({
          doc_id: saved.doc_id,
          text: saved.text,
          category: saved.category,
          source: saved.source,
          provenance: saved.provenance,
          verified: saved.verified === true,
        });
        work.push(withTokens([saved])[0]);
      }
      if (!dryRun) promotedEntries.push({ ref: candidate.source_ref, doc_id: saved.doc_id });
    }

    // Batch ledger writes: a per-candidate write re-serialized the whole ledger
    // for every mined fact.
    if (!dryRun && promotedEntries.length > 0) this.markPromoted(promotedEntries);

    // An item that produced no candidate can never produce one later, so it is
    // consumed as well — otherwise "待提炼" would never reach zero. Candidate
    // refs left over the per-run budget stay pending for the next run.
    //
    // Free-text and per-turn candidates append `#<n>` to the item ref, so the
    // item ref is a prefix, not a member. Consume the base only when every
    // candidate derived from it is already in the ledger or was processed in
    // this run; a pending proposal (or one skipped by the budget) must keep the
    // base pending.
    const candidateRefs = candidates.map((candidate) => candidate.source_ref);
    if (!dryRun) {
      const consumed = [];
      for (const ref of refs) {
        if (already.has(ref)) continue;
        const prefix = `${ref}#`;
        const unresolved = candidateRefs.some((candidateRef) => (
          (candidateRef === ref || candidateRef.startsWith(prefix))
          && !processedRefs.has(candidateRef)
          && !already.has(candidateRef)
        ));
        if (unresolved) continue;
        consumed.push({ ref, doc_id: '' });
      }
      if (consumed.length > 0) this.markPromoted(consumed);
    }

    return {
      dryRun,
      scanned,
      added,
      merged,
      pending,
      queued,
      skipped,
      skippedUnverified,
      remaining: Math.max(0, fresh.length - processedRefs.size),
    };
  }

  // ---- decisions ---------------------------------------------------------

  /** Model-facing summary of every layer. */
  status() {
    const stagingFiles = listJsonlFiles(this.stagingDir);
    const staged = this.stagingRecords();
    const snapshots = this.listSnapshots();
    const knowledge = this.knowledgeStats();
    const decisions = this.decisionStats();
    const recent = /** @type {any[]} */ (staged).slice(-5).map((row) => ({
      kind: row.kind,
      content: clip(row.content, 120),
      timestamp: row.timestamp,
    }));

    return {
      root: this.root,
      staging: { files: stagingFiles.length, entries: staged.length },
      archive: this.archiveStats(),
      archiveHealth: this.archiveHealth(),
      snapshots: {
        count: snapshots.length,
        latest: snapshots.length > 0 ? snapshots[snapshots.length - 1].snapshot_id : null,
      },
      knowledge: {
        documents: knowledge.documents,
        categories: knowledge.categories,
        sources: knowledge.sources,
        pending: this.pendingKnowledge(),
        pendingUpdates: this.pendingPromotions().length,
        conflicts: this.conflictLog(5),
        relations: typeof (/** @type {any} */ (this).relationStats) === 'function'
          ? /** @type {any} */ (this).relationStats() : { concepts: 0, relations: 0, unverified: 0 },
      },
      decisions,
      contexts: this.listContexts().length,
      recent,
    };
  }
  };
}
