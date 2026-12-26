import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { buildUiState } from '../lib/ui-state.js';
import {
  WORK_STATE_LIMITS,
  addWorkPin,
  deriveWorkState,
  formatWorkState,
  mergeWorkState,
  normalizeWorkState,
  removeWorkPin,
} from '../lib/work-state.js';
import {
  CITATION_MAX_IDS,
  CITATION_TTL_MS,
  citedDocIds,
  citationRef,
  clearCitationHits,
  registerCitationHits,
} from '../lib/citations.js';
import { autoSyncOnce, createAutoSync } from '../lib/auto-sync.js';
import { writeSyncConfig } from '../lib/git-sync.js';
import { readRouteMisroutes, recordRouteMisroute, routeJournalPath } from '../lib/route-journal.js';
import {
  ENGINE_OWNER,
  buildServerArgs,
  canonicalizeExtraArgs,
  commandLine,
  findModelFile,
  isCurrentDshChild,
  isCurrentDshChildPid,
  localEngineKind,
  lockOwnedByThisProfile,
  modelFingerprint,
  resolveModel,
  sameFingerprint,
  setEngineParallelSlotsDefault,
  setEngineStartupTimeoutDefault,
  updateModelConfig,
  validateExtraArgs,
} from '../lib/local-engine-config.js';
import { startLocalEngine, stopAllLocalEngines, stopLocalEngine } from '../lib/local-engine-runtime.js';
import { aclRestrictedFromIcacls, runSecurityCheck } from '../lib/security-check.js';
import { SCHEMA_VERSION } from '../lib/util.js';
import { restoreDshHome, tempRoot, minimalGguf } from './helpers.mjs';

const FAKE_BIN = 'llama-server-cov-missing';

async function withTemp(fn) {
  const root = tempRoot();
  try {
    return await fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

async function withDshHome(root, fn) {
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(root, 'dsh-home');
  try {
    return await fn();
  } finally {
    restoreDshHome(previous);
  }
}

// ---------------------------------------------------------------- ui-state

/** A stub MemoryStore with only the reads buildUiState performs. */
function uiStore(overrides = {}) {
  return {
    stagingRecords: () => [],
    archiveStats: () => ({}),
    archiveEntries: () => [],
    listSnapshots: () => [],
    documents: () => [],
    knowledgeUsage: () => ({}),
    knowledgeWeights: () => ({}),
    pendingPromotions: () => [],
    conflictLog: () => ({ open: 0, items: [] }),
    decisionStats: () => ({ total: 0, byOutcome: {}, byOrigin: {} }),
    decisionRecords: () => [],
    listContexts: () => [],
    pendingKnowledge: () => 0,
    archiveHealth: () => ({ ok: true }),
    loadSnapshot: () => null,
    ...overrides,
  };
}

test('ui-state accepts sparse inputs, limits and legacy shared-store shape', () => {
  for (const input of [null, undefined, 42, 'not-an-array', [null, {}, { store: null }]]) {
    const ui = buildUiState(input);
    assert.equal(ui.scope, 'all');
    assert.equal(ui.counts.staging, 0);
    assert.deepEqual(ui.archiveHealth, { ok: true });
    assert.deepEqual(ui.knowledge, []);
    assert.deepEqual(ui.decisionsByOutcome, {});
    assert.equal(ui.knowledgeLimited, false);
  }

  const stored = [
    { content: 'first', timestamp: '2025-01-01T00:00:00.000Z' },
    { content: 'second', timestamp: '2025-01-03T00:00:00.000Z' },
    { content: 'third', timestamp: '2025-01-02T00:00:00.000Z' },
  ];
  const source = {
    store: uiStore({ stagingRecords: () => stored }),
    key: 'session-key',
    sessionId: 'session-id',
    scope: 'shared',
    label: '共享',
  };
  const limited = buildUiState([source], { limit: 1 });
  assert.equal(limited.scope, 'shared');
  assert.equal(limited.counts.staging, 3, 'counts describe the full input, not the sliced rows');
  assert.equal(limited.staging.length, 1);
  assert.equal(limited.staging[0].content, 'second');
  assert.equal(limited.staging[0].session_key, 'session-key');
  assert.equal(limited.staging[0].session_id, 'session-id');
  assert.equal(limited.staging[0].session_label, '共享');
  assert.equal(limited.staging[0].session_scope, 'shared');
  for (const badLimit of [0, -1, 1.5, '1', null]) {
    const ui = buildUiState([source], { limit: badLimit });
    assert.equal(ui.staging.length, 3, 'an invalid limit keeps the default bound');
  }

  const defaults = buildUiState([{ store: uiStore({ stagingRecords: () => [{ content: 'x', timestamp: 't' }] }) }]);
  assert.equal(defaults.scope, 'session');
  assert.equal(defaults.staging[0].session_key, '');
  assert.equal(defaults.staging[0].session_id, '');
  assert.equal(defaults.staging[0].session_label, '');
  assert.equal(defaults.staging[0].session_scope, 'session');

  const legacy = buildUiState(uiStore({
    stagingDir: '',
    stagingRecords: () => [{ content: 'legacy', timestamp: 't' }],
  }));
  assert.equal(legacy.scope, 'shared');
  assert.equal(legacy.staging[0].session_label, '共享');
});

test('ui-state maps every section, merges sources and normalizes missing fields', () => {
  const usage = {
    d2: { count: 3, at: '2025-02-01T00:00:00.000Z' },
    d3: { count: 'bad', at: 9 },
  };
  const archiveRows = [
    {
      dedup_id: 'a1', content: 'old', kind: 'k', risk: 'low', verify: 'pass',
      source: 'user', timestamp: '2025-01-01T00:00:00.000Z',
    },
    {
      dedup_id: 'a2', content: 'new', kind: 'k', risk: 'low', verify: 'pass',
      source: 'user', timestamp: '2025-03-01T00:00:00.000Z',
    },
  ];
  const graph = {
    concepts: [
      { id: 'c2', name: 'Zeta', aliases: ['z'], description: 'd' },
      { id: 'c1', name: 'Alpha', aliases: 'not-array' },
    ],
    relations: [
      {
        id: 'r1', relation_id: 'rel1', from: 'a', to: 'c1', weight: 0.2, type: 'related',
        source: 'user', evidence: ['e'], created_at: '2025', updated_at: '2025', verified: true,
      },
      { relation_id: 'rel2', from: 'b', to: 'c2', weight: 0.9, type: 'related', verified: false },
    ],
  };
  const conflicts = [
    {
      conflict_id: 'cf1', at: '2025-01-01', kind: 'update', doc_id: 'd1', text: 't', category: 'facts',
      resolved: false,
      conflicts: [
        { doc_id: 'x1', text: 't1', category: 'facts', similarity: 0.5, update: true, change: { a: 1 } },
        { doc_id: 'x2', text: 't2', category: 'facts', similarity: 0.6 },
        { doc_id: 'x3', text: 't3' },
        { doc_id: 'x4' },
        { doc_id: 'x5' },
      ],
      origin_label: 'L', origin_key: 'ok', origin_scope: 'session',
    },
    {
      conflict_id: 'cf2', at: '2025-02-01', kind: 'create', doc_id: 'd2', text: 't2',
      category: 'facts', resolved: true, conflicts: 'bad',
    },
  ];
  const reviews = [
    {
      decision_id: 'dr1', decision: 'do', risk_level: 'low', outcome: 'approved', approved: true,
      reviewed: true, irreversible: false, recoverable_via: 'git', thesis: 't', antithesis: 'a',
      reason: 'r', timestamp: '2025-01-02', session_key: 'ignored',
    },
    {
      decision_id: 'dr2', decision: 'do2', risk_level: 'high', outcome: 'rejected',
      irreversible: 'not-bool', timestamp: '2025-01-03',
    },
  ];
  const autos = [
    {
      decision_id: 'da1', decision: 'auto', origin: 'auto', risk_level: 'low', outcome: 'approved',
      reason: 'r', timestamp: '2025-01-04',
    },
    {
      decision_id: 'da0', decision: 'auto older', origin: 'auto', risk_level: 'low', outcome: 'approved',
      reason: 'r', timestamp: '2025-01-03',
    },
  ];
  const docs = [
    { doc_id: 'd1', category: 'facts', text: 'sparse' },
    {
      doc_id: 'd2', category: 'workflow_rules', text: 'x'.repeat(2100), source: 'user',
      tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'], url: 'https://example.test',
      confidence: 0.95, provenance: 'user', verified: true,
      evidence: [null, { kind: 'drop' }, { kind: 'k', ref: 'r' }, { kind: 'k2', source: 's2' },
        { kind: 5, ref: 7 }, null],
      changes: [
        { kind: 'old' },
        { kind: 'update', at: '2025-02-02', previous_text: 'p'.repeat(700), before: ['a', 'b'], after: ['c', 'd'] },
      ],
      revision: 3, created_at: '2025-01-01', updated_at: '2025-02-01',
    },
    { doc_id: 'd3', category: 'facts', text: 'third', updated_at: '2025-03-01' },
  ];
  const contexts = [
    {
      context_id: 'cx1', label: 'old', created_at: '2025-01-01', turn_from: 1, turn_to: 2,
      turn_count: 2, chars: 10, text: 'hello', model_summary: 'sum',
    },
    {
      context_id: 'cx2', label: 'new', created_at: '2025-02-01', turn_from: 1, turn_to: 1,
      turn_count: 1, chars: 9000, raw_count: 4, text: 'y'.repeat(7000), model_summary: 'z'.repeat(700),
    },
  ];
  const pending = [
    { pending_id: 'p1', kind: 'candidate', text: 'pending', last_seen_at: '2025-01-01' },
    {
      pending_id: 'p2', text: 'update', tags: Array.from({ length: 10 }, (_, i) => `t${i}`),
      conflicts: [1, 2, 3, 4], verified: true, confidence: 0.5, provenance: 'user',
      last_seen_at: '2025-02-01',
    },
  ];
  const storeA = uiStore({
    stagingRecords: () => [{
      dedup_id: 'st1', kind: 'fact', content: 's'.repeat(2100), source: 'user', risk: 'low',
      verify: 'pass', timestamp: '2025-03-01T00:00:00.000Z', entry_index: 2,
    }],
    archiveStats: () => ({ workflow_rules: 3 }),
    archiveEntries: () => archiveRows,
    listSnapshots: () => [
      { snapshot_id: 'snap_a', name: 'A1', timestamp: '2025-01-01', state_size: 10 },
      { snapshot_id: 'snap_b', name: 'A2', timestamp: '2025-01-01', state_size: 20 },
      { snapshot_id: 'snap_c', name: 'A3', timestamp: '2025-02-01', state_size: 30 },
    ],
    loadSnapshot: (id) => (id === 'snap_a' ? { state: { id: 'a' } } : null),
    documents: () => docs,
    knowledgeUsage: () => usage,
    knowledgeWeights: () => ({ d2: 0.7 }),
    pendingPromotions: () => pending,
    graphSnapshot: () => graph,
    conflictLog: () => ({ open: 7, items: conflicts }),
    decisionStats: () => ({ total: 5, byOrigin: { auto: 2 }, byOutcome: { approved: 3, rejected: 1 } }),
    decisionRecords: (_limit, options = {}) => (options.onlyAuto ? autos : reviews),
    listContexts: () => contexts,
    pendingKnowledge: () => 7,
  });
  const storeB = uiStore({
    stagingRecords: () => [{ content: 'from B', timestamp: '2024-01-01' }],
    archiveStats: () => ({ project_facts: 2 }),
    archiveEntries: () => [{
      dedup_id: 'b1', content: 'b', kind: 'k', risk: 'low', verify: 'pass',
      source: 'model', timestamp: '2024-01-01',
    }],
    listSnapshots: () => [{ snapshot_id: 'snap_b', name: 'B', timestamp: '2024-01-01', state_size: 1 }],
    documents: () => [{ doc_id: 'd4', text: 'b doc' }],
    pendingKnowledge: () => 5,
    conflictLog: () => ({ open: 3, items: [] }),
    decisionStats: () => ({ total: 1, byOrigin: {}, byOutcome: { approved: 2 } }),
    decisionRecords: (_limit, options = {}) => (options.onlyAuto ? []
      : [{ decision_id: 'dr3', decision: 'b', outcome: 'approved', timestamp: '2025-01-05' }]),
    archiveHealth: () => ({ ok: false }),
  });
  delete storeB.graphSnapshot;

  const ui = buildUiState([
    { store: storeA, scope: 'session', key: 'kA', sessionId: 'sA', label: 'A' },
    { store: storeB, scope: 'shared', key: '', sessionId: '', label: 'B' },
  ]);
  assert.equal(ui.scope, 'all');
  assert.equal(ui.knowledgePending, 12);
  assert.deepEqual(ui.archiveHealth, { ok: false });
  assert.deepEqual(ui.counts, {
    staging: 2, archive: 5, snapshots: 4, knowledge: 4, decisions: 4, decisionsAuto: 2, contexts: 2,
  });
  assert.equal(ui.staging.length, 2);
  assert.equal(ui.staging[0].content.length, 2001);
  assert.equal(ui.staging[0].entry_index, 2);
  assert.equal(ui.staging[0].session_key, 'kA');
  assert.equal(ui.staging[1].session_key, '');
  assert.equal(ui.staging[1].session_label, 'B');

  assert.equal(ui.archive.length, 2);
  assert.equal(ui.archive[0].category, 'project_facts');
  assert.equal(ui.archive[0].count, 2);
  assert.equal(ui.archive[0].entries.length, 1);
  assert.equal(ui.archive[0].entries[0].session_scope, 'shared');
  assert.equal(ui.archive[1].category, 'workflow_rules');
  assert.equal(ui.archive[1].count, 3);
  assert.equal(ui.archive[1].entries.length, 2);
  assert.equal(ui.archive[1].entries[0].content, 'new');
  assert.equal(ui.archive[1].entries[0].category, 'workflow_rules');
  assert.equal(ui.archive[1].entries[1].content, 'old');

  assert.equal(ui.snapshots.length, 4);
  assert.equal(ui.snapshots[0].snapshot_id, 'snap_c');
  assert.equal(ui.snapshots[0].state_text, '{}');
  assert.equal(ui.snapshots.find((row) => row.snapshot_id === 'snap_a' && row.session_key === 'kA').state_text,
    JSON.stringify({ id: 'a' }, null, 2));
  assert.equal(ui.snapshots[1].snapshot_id, 'snap_b');
  assert.equal(ui.snapshots[1].session_key, 'kA');
  const snapshotB = ui.snapshots.find((row) => row.session_key === '');
  assert.equal(snapshotB.snapshot_id, 'snap_b');
  assert.equal(snapshotB.session_label, 'B');

  assert.equal(ui.knowledgeTotal, 4);
  assert.equal(ui.knowledgeReturned, 4);
  assert.equal(ui.knowledgeLimited, false);
  assert.equal(ui.knowledge[0].doc_id, 'd3');
  assert.equal(ui.knowledge[1].doc_id, 'd2');
  const rich = ui.knowledge[1];
  assert.equal(rich.source, 'user');
  assert.equal(rich.tags.length, 8);
  assert.equal(rich.url, 'https://example.test');
  assert.equal(rich.confidence, 0.95);
  assert.equal(rich.provenance, 'user');
  assert.equal(rich.verified, true);
  assert.equal(rich.hits, 3);
  assert.equal(rich.weight, 0.7);
  assert.equal(rich.last_used_at, '2025-02-01T00:00:00.000Z');
  assert.equal(rich.evidence_count, 6);
  assert.equal(rich.evidence.length, 5);
  assert.deepEqual(rich.evidence[0], { kind: 'drop', ref: '' });
  assert.deepEqual(rich.evidence[1], { kind: 'k', ref: 'r' });
  assert.deepEqual(rich.evidence[2], { kind: 'k2', ref: 's2' });
  assert.deepEqual(rich.evidence[3], { kind: '5', ref: '7' });
  assert.deepEqual(rich.evidence[4], { kind: '', ref: '' });
  assert.equal(rich.text.length, 2001);
  assert.equal(rich.changes_count, 2);
  assert.equal(rich.last_change_kind, 'update');
  assert.equal(rich.last_change_at, '2025-02-02');
  assert.equal(rich.previous_text.length, 601);
  assert.equal(rich.last_change_before, 'a / b');
  assert.equal(rich.last_change_after, 'c / d');
  assert.equal(rich.revision, 3);
  const sparseDoc = ui.knowledge.find((row) => row.doc_id === 'd1');
  assert.equal(sparseDoc.source, 'unknown');
  assert.deepEqual(sparseDoc.tags, []);
  assert.equal(sparseDoc.url, '');
  assert.equal(sparseDoc.confidence, 0.8);
  assert.equal(sparseDoc.provenance, 'authored');
  assert.equal(sparseDoc.verified, false);
  assert.equal(sparseDoc.hits, 0);
  assert.equal(sparseDoc.weight, 0);
  assert.equal(sparseDoc.last_used_at, '');
  assert.equal(sparseDoc.evidence_count, 0);
  assert.deepEqual(sparseDoc.evidence, []);
  assert.equal(sparseDoc.revision, 1);
  assert.equal(sparseDoc.changes_count, 0);
  assert.equal(sparseDoc.last_change_kind, '');
  assert.equal(sparseDoc.created_at, '');
  assert.equal(sparseDoc.updated_at, '');
  const badUsage = ui.knowledge.find((row) => row.doc_id === 'd3');
  assert.equal(badUsage.hits, 0);
  assert.equal(badUsage.last_used_at, '');
  assert.equal(badUsage.weight, 0);
  assert.equal(badUsage.source, 'unknown');

  assert.equal(ui.knowledgePendingUpdates.length, 2);
  assert.equal(ui.knowledgePendingUpdates[0].pending_id, 'p2');
  assert.equal(ui.knowledgePendingUpdates[0].kind, 'update');
  assert.equal(ui.knowledgePendingUpdates[0].tags.length, 8);
  assert.deepEqual(ui.knowledgePendingUpdates[0].conflicts, [1, 2, 3]);
  assert.equal(ui.knowledgePendingUpdates[0].verified, true);
  assert.equal(ui.knowledgePendingUpdates[0].confidence, 0.5);
  assert.equal(ui.knowledgePendingUpdates[1].kind, 'candidate');
  assert.equal(ui.knowledgePendingUpdates[1].confidence, null);
  assert.equal(ui.knowledgePendingUpdates[1].provenance, '');
  assert.deepEqual(ui.knowledgePendingUpdates[1].conflicts, []);

  assert.equal(ui.knowledgeConflictOpen, 10);
  assert.equal(ui.knowledgeConflicts.length, 2);
  assert.equal(ui.knowledgeConflicts[0].conflict_id, 'cf2');
  assert.equal(ui.knowledgeConflicts[0].resolved, true);
  assert.deepEqual(ui.knowledgeConflicts[0].conflicts, []);
  assert.equal(ui.knowledgeConflicts[1].conflict_id, 'cf1');
  assert.equal(ui.knowledgeConflicts[1].conflicts.length, 3);
  assert.equal(ui.knowledgeConflicts[1].conflicts[0].similarity, 0.5);
  assert.equal(ui.knowledgeConflicts[1].conflicts[0].update, true);
  assert.deepEqual(ui.knowledgeConflicts[1].conflicts[0].change, { a: 1 });
  assert.equal(ui.knowledgeConflicts[1].conflicts[2].doc_id, 'x3');
  assert.equal(ui.knowledgeConflicts[1].conflicts[2].update, false);
  assert.equal(ui.knowledgeConflicts[1].conflicts[2].change, null);
  assert.equal(ui.knowledgeConflicts[1].origin_key, 'ok');

  assert.deepEqual(ui.knowledgeConcepts.map((row) => row.name), ['Alpha', 'Zeta']);
  assert.deepEqual(ui.knowledgeConcepts[0].aliases, []);
  assert.equal(ui.knowledgeConcepts[0].description, '');
  assert.deepEqual(ui.knowledgeConcepts[1].aliases, ['z']);
  assert.equal(ui.knowledgeConcepts[1].session_key, 'kA');

  assert.equal(ui.knowledgeRelations.length, 2);
  assert.equal(ui.knowledgeRelations[0].relation_id, 'rel2');
  assert.equal(ui.knowledgeRelations[0].id, 'rel2');
  assert.equal(ui.knowledgeRelations[0].from_label, 'b');
  assert.equal(ui.knowledgeRelations[0].to_label, 'c2');
  assert.deepEqual(ui.knowledgeRelations[0].evidence, []);
  assert.equal(ui.knowledgeRelations[0].verified, false);
  assert.equal(ui.knowledgeRelations[1].relation_id, 'rel1');
  assert.equal(ui.knowledgeRelations[1].id, 'r1');
  assert.equal(ui.knowledgeRelations[1].from_label, 'a');
  assert.deepEqual(ui.knowledgeRelations[1].evidence, ['e']);
  assert.equal(ui.knowledgeRelations[1].verified, true);

  assert.equal(ui.decisions.length, 3);
  assert.equal(ui.decisions[0].decision_id, 'dr3');
  assert.equal(ui.decisions[0].origin, 'review');
  assert.equal(ui.decisions[0].approved, false);
  assert.equal(ui.decisions[0].reviewed, false);
  assert.equal(ui.decisions[0].irreversible, null);
  assert.equal(ui.decisions[1].decision_id, 'dr2');
  assert.equal(ui.decisions[1].irreversible, null);
  assert.equal(ui.decisions[2].decision_id, 'dr1');
  assert.equal(ui.decisions[2].irreversible, false);
  assert.equal(ui.decisions[2].recoverable_via, 'git');
  assert.equal(ui.decisionsAuto.length, 2);
  assert.equal(ui.decisionsAuto[0].decision_id, 'da1');
  assert.equal(ui.decisionsAuto[0].origin, 'auto');
  assert.equal(ui.decisionsAuto[1].decision_id, 'da0');
  assert.deepEqual(ui.decisionsByOutcome, { approved: 5, rejected: 1 });

  assert.equal(ui.contexts.length, 2);
  assert.equal(ui.contexts[0].context_id, 'cx2');
  assert.equal(ui.contexts[0].text.length, 6000);
  assert.equal(ui.contexts[0].model_summary.length, 600);
  assert.equal(ui.contexts[0].raw_count, 4);
  assert.equal(ui.contexts[1].context_id, 'cx1');
  assert.equal(ui.contexts[1].raw_count, 0);
  assert.equal(ui.contexts[1].text, 'hello');
  assert.equal(ui.contexts[1].session_key, 'kA');
});

test('ui-state caps knowledge, snapshots, archive entries, decisions and contexts', () => {
  const docs = Array.from({ length: 205 }, (_, i) => ({
    doc_id: `d${String(i).padStart(3, '0')}`,
    category: 'facts',
    text: 'x',
    updated_at: String(i).padStart(3, '0'),
  }));
  const snapshots = Array.from({ length: 31 }, (_, i) => ({
    snapshot_id: `s${String(i).padStart(3, '0')}`,
    name: 'n',
    timestamp: String(i).padStart(3, '0'),
    state_size: 1,
  }));
  const archives = Array.from({ length: 45 }, (_, i) => ({
    dedup_id: `a${i}`,
    content: 'x',
    timestamp: String(i).padStart(3, '0'),
  }));
  const decisions = Array.from({ length: 105 }, (_, i) => ({
    decision_id: `d${i}`,
    decision: 'x',
    outcome: 'approved',
    timestamp: String(i).padStart(3, '0'),
  }));
  const contexts = Array.from({ length: 105 }, (_, i) => ({
    context_id: `c${i}`,
    label: 'x',
    created_at: String(i).padStart(3, '0'),
  }));
  const staging = Array.from({ length: 7 }, (_, i) => ({
    content: `st${i}`,
    timestamp: String(i).padStart(3, '0'),
  }));
  const store = uiStore({
    stagingRecords: () => staging,
    archiveStats: () => ({ facts: 45 }),
    archiveEntries: () => archives,
    listSnapshots: () => snapshots,
    documents: () => docs,
    decisionStats: () => ({ total: 105, byOutcome: { approved: 105 } }),
    decisionRecords: (_limit, options = {}) => (options.onlyAuto ? [] : decisions),
    listContexts: () => contexts,
  });
  const ui = buildUiState([{ store, scope: 'session', key: 'k', sessionId: 's', label: 'L' }], { limit: 5 });
  assert.equal(ui.staging.length, 5);
  assert.equal(ui.staging[0].content, 'st6');
  assert.equal(ui.knowledge.length, 200);
  assert.equal(ui.knowledgeTotal, 205);
  assert.equal(ui.knowledgeReturned, 200);
  assert.equal(ui.knowledgeLimited, true);
  assert.equal(ui.knowledge[0].doc_id, 'd204');
  assert.equal(ui.knowledge[199].doc_id, 'd005');
  assert.equal(ui.snapshots.length, 30);
  assert.equal(ui.snapshots[0].snapshot_id, 's030');
  assert.equal(ui.archive[0].count, 45);
  assert.equal(ui.archive[0].entries.length, 40);
  assert.equal(ui.archive[0].entries[0].dedup_id, 'a44');
  assert.equal(ui.decisions.length, 5);
  assert.equal(ui.decisions[0].decision_id, 'd104');
  assert.equal(ui.decisionsAuto.length, 0);
  assert.equal(ui.contexts.length, 5);
  assert.equal(ui.contexts[0].context_id, 'c104');
  assert.equal(ui.counts.knowledge, 205);
  assert.equal(ui.counts.snapshots, 31);
  assert.equal(ui.counts.decisions, 105);
});

// -------------------------------------------------------------- work-state

test('work-state normalization dedupes, clips and bounds every field and pin', () => {
  const longText = 'x'.repeat(450);
  const normalized = normalizeWorkState({
    files: ['  a   b  ', 'a b', ' ', '', 42, longText],
    commands: Array.from({ length: 10 }, (_, i) => `cmd ${i}`),
    pending: ['p', 'p', 'q'],
    todos: Array.from({ length: 15 }, (_, i) => `todo ${i}`),
    constraints: Array.from({ length: 10 }, (_, i) => `must ${i}`),
    pins: [
      null,
      'not-an-object',
      { text: '   ' },
      { id: 'custom', text: ' pin   one ', turn: 2, at: '' },
      { text: 'pin two', turn: 'x', at: '2025-01-01' },
      { id: 'custom', text: 'pin one' },
      { id: '', text: 'pin three', turn: 3 },
    ],
    updated_at: '2024-01-01',
  });
  assert.equal(normalized.version, 1);
  assert.equal(normalized.updated_at, '2024-01-01');
  assert.deepEqual(normalized.files, ['a b', '42', `${'x'.repeat(WORK_STATE_LIMITS.maxText)}…`]);
  assert.equal(normalized.files[2].length, WORK_STATE_LIMITS.maxText + 1);
  assert.equal(normalized.commands.length, WORK_STATE_LIMITS.maxCommands);
  assert.equal(normalized.commands[0], 'cmd 0');
  assert.deepEqual(normalized.pending, ['p', 'q']);
  assert.equal(normalized.todos.length, WORK_STATE_LIMITS.maxTodos);
  assert.equal(normalized.constraints.length, WORK_STATE_LIMITS.maxConstraints);
  assert.equal(normalized.pins.length, 3);
  assert.equal(normalized.pins[0].id, 'custom');
  assert.equal(normalized.pins[0].text, 'pin one');
  assert.equal(normalized.pins[0].turn, 2);
  assert.match(normalized.pins[0].at, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(normalized.pins[1].id, /^pin_[0-9a-f]{10}$/);
  assert.equal(normalized.pins[1].turn, null);
  assert.equal(normalized.pins[1].at, '2025-01-01');
  assert.equal(normalized.pins[2].id === 'custom', false);
  assert.equal(normalized.pins[2].turn, 3);

  const empty = normalizeWorkState(null);
  assert.equal(empty.version, 1);
  for (const key of ['files', 'commands', 'pending', 'todos', 'constraints', 'pins']) {
    assert.deepEqual(empty[key], []);
  }
  assert.match(empty.updated_at, /^\d{4}-\d{2}-\d{2}T/);

  const now = new Date().toISOString();
  const blankTimestamp = normalizeWorkState({ updated_at: '', pins: [{ text: 'p', at: '' }] });
  assert.ok(blankTimestamp.updated_at >= now);
  assert.ok(blankTimestamp.pins[0].at >= now);

  const manyPins = normalizeWorkState({
    pins: Array.from({ length: 25 }, (_, i) => ({ id: `p${i}`, text: `pin ${i}`, at: 'fixed' })),
  });
  assert.equal(manyPins.pins.length, WORK_STATE_LIMITS.maxPins);
  assert.equal(manyPins.pins[0].id, 'p0');
  assert.equal(manyPins.pins[19].id, 'p19');
});

test('work-state merge, pin add/remove and formatting cover edge branches', () => {
  const existing = normalizeWorkState({
    files: ['keep.js'],
    pins: [{ id: 'keep', text: 'keep pin', turn: 7, at: 'fixed' }],
    updated_at: '2020-01-01',
  });
  const merged = mergeWorkState(existing, {
    files: ['a.js', 'a.js', ' '],
    constraints: ['必须保留'],
    pending: 'not-an-array',
    pins: [{ text: 'new pin', turn: 1, at: 'fixed' }],
  });
  assert.deepEqual(merged.files, ['a.js']);
  assert.deepEqual(merged.commands, []);
  assert.deepEqual(merged.pending, []);
  assert.deepEqual(merged.todos, []);
  assert.deepEqual(merged.constraints, ['必须保留']);
  assert.equal(merged.pins.length, 1);
  assert.equal(merged.pins[0].text, 'new pin');
  assert.notEqual(merged.updated_at, '2020-01-01');

  const untouched = mergeWorkState(existing, null);
  assert.deepEqual(untouched.files, ['keep.js']);
  assert.equal(untouched.pins[0].id, 'keep');
  const cleared = mergeWorkState(existing, { files: [], commands: [], pending: [], todos: [], constraints: [], pins: [] });
  for (const key of ['files', 'commands', 'pending', 'todos', 'constraints', 'pins']) {
    assert.deepEqual(cleared[key], []);
  }
  assert.deepEqual(mergeWorkState(null, { todos: ['t'] }).todos, ['t']);

  let pinned = addWorkPin(null, { text: '  finish   tests ', turn: 4 });
  assert.equal(pinned.pins.length, 1);
  assert.equal(pinned.pins[0].text, 'finish tests');
  assert.equal(pinned.pins[0].turn, 4);
  assert.match(pinned.pins[0].id, /^pin_/);
  assert.match(pinned.pins[0].at, /^\d{4}-\d{2}-\d{2}T/);
  const duplicate = addWorkPin(pinned, { text: 'finish tests', turn: 4 });
  assert.equal(duplicate.pins.length, 1);
  assert.equal(duplicate.pins[0].id, pinned.pins[0].id);
  const invalidPin = addWorkPin(pinned, { text: '   ' });
  assert.deepEqual(invalidPin.pins, pinned.pins);
  const noTurn = addWorkPin(null, { text: 'untimed', turn: 'second' });
  assert.equal(noTurn.pins[0].turn, null);
  let many = normalizeWorkState({});
  for (let i = 0; i < 25; i += 1) many = addWorkPin(many, { text: `pin ${i}`, turn: i });
  assert.equal(many.pins.length, WORK_STATE_LIMITS.maxPins);
  assert.equal(many.pins[0].text, 'pin 24');
  assert.equal(many.pins[19].text, 'pin 5');

  const pins = normalizeWorkState({
    pins: [{ id: 'a', text: 'alpha', at: 'fixed' }, { id: 'b', text: 'beta', at: 'fixed' }],
  });
  const byId = removeWorkPin(pins, { id: 'a', text: 'beta' });
  assert.deepEqual(byId.pins.map((row) => row.id), ['b']);
  const byText = removeWorkPin(pins, { text: '  beta  ' });
  assert.deepEqual(byText.pins.map((row) => row.id), ['a']);
  const unknownId = removeWorkPin(pins, { id: 'missing', text: 'beta' });
  assert.deepEqual(unknownId.pins.map((row) => row.id), ['a', 'b'], 'an explicit id takes precedence');
  assert.deepEqual(removeWorkPin(null, {}).pins, []);

  const formatted = formatWorkState(normalizeWorkState({
    files: ['src/a.js'],
    commands: ['npm test'],
    todos: ['待办'],
    pending: ['待处理'],
    constraints: ['必须'],
    pins: [
      { id: 'p1', text: 'pin no turn', at: 'fixed' },
      { id: 'p2', text: 'pin with turn', turn: 5, at: 'fixed' },
    ],
  }));
  assert.match(formatted, /已钉住的关键内容/);
  assert.match(formatted, /- p1：pin no turn/);
  assert.match(formatted, /- p2（第 5 轮）：pin with turn/);
  assert.match(formatted, /已改文件：src\/a\.js/);
  assert.match(formatted, /最近命令：npm test/);
  assert.match(formatted, /待办清单：待办/);
  assert.match(formatted, /待处理：待处理/);
  assert.match(formatted, /用户约束：必须/);
  assert.equal(formatWorkState(null), '');
  const truncated = formatWorkState(pins, 20);
  assert.ok(truncated.endsWith('\n…（已截断）'));
  assert.ok(truncated.length <= 20);
  assert.equal(formatWorkState(pins, 5), '\n…（已截断）');
  const longRow = normalizeWorkState({ files: ['x'.repeat(500)] });
  assert.ok(formatWorkState(longRow).includes('…'));
});

test('work-state derives constraints from user messages, ignoring reminders and old turns', () => {
  const existing = normalizeWorkState({
    files: ['keep.js'],
    todos: ['old todo'],
    pins: [{ id: 'p', text: 'never forget', turn: 1, at: 'fixed' }],
  });
  const events = [
    null,
    { type: 5, data: {} },
    { type: 'user/message', data: { turn: 2, source: { kind: 'ai-for-memory' }, content: '必须泄漏' } },
    {
      type: 'user/message',
      data: {
        turn: 2,
        source: { kind: 'user' },
        content: [
          { type: 'text', text: '<system-reminder>必须秘密</system-reminder>' },
          { type: 'text', text: '必须保留旧接口兼容' },
          { type: 'image', text: '必须忽略图片' },
        ],
      },
    },
    { type: 'user/message', data: { turn: 3, content: '不要删 短' } },
    { type: 'user/message', data: { turn: 4, content: `必须${'x'.repeat(410)}` } },
    {
      type: 'user/message',
      data: {
        turn: 5,
        content: [
          { type: 'text', text: '务必跑测试并统一格式' },
          { type: 'text', text: '不要忘记备份' },
        ],
      },
    },
    { type: 'user/message', data: { turn: 6, content: '必须保留旧接口兼容' } },
    {
      type: 'user/message',
      data: { turn: 7, message: { content: [{ type: 'text', text: '约定使用 tabs 缩进' }] } },
    },
    { type: 'user/message', data: { turn: 'eight', content: '记住这个偏好设置' } },
    {
      type: 'assistant/message',
      data: {
        turn: 1,
        message: {
          content: [{ type: 'tool-call', id: 'old', name: 'write_file', arguments: '{"path":"old.js"}' }],
        },
      },
    },
    { type: 'assistant/message', data: { turn: 2, message: { content: 'not-an-array' } } },
  ];
  const state = deriveWorkState(events, { existing, minTurn: 2 });
  assert.deepEqual(state.files, ['keep.js']);
  assert.deepEqual(state.commands, []);
  assert.deepEqual(state.todos, ['old todo'], 'no todo call means an existing list survives');
  assert.deepEqual(state.pending, []);
  assert.deepEqual(state.pins, existing.pins);
  assert.deepEqual(state.constraints, [
    '务必跑测试并统一格式',
    '不要忘记备份',
    '必须保留旧接口兼容',
    '约定使用 tabs 缩进',
    '记住这个偏好设置',
  ]);
  assert.ok(!state.constraints.join('|').includes('秘密'));
  assert.ok(!state.constraints.join('|').includes('泄漏'));
  assert.ok(!state.constraints.join('|').includes('图片'));

  const blank = deriveWorkState(null, { existing: null, minTurn: 'x' });
  assert.deepEqual(blank.files, []);
  assert.deepEqual(blank.constraints, []);
  assert.deepEqual(blank.pins, []);
  assert.match(blank.updated_at, /^\d{4}-\d{2}-\d{2}T/);
});

test('work-state extracts tool paths, commands and todo calls from malformed and rich blocks', () => {
  const patch = [
    '*** Add File: src/new.js',
    '*** Update File: src/old.js',
    '*** Delete File: src/gone.js',
    '*** Move File: ignored.js',
  ].join('\n');
  const assistant = (content) => ({ type: 'assistant/message', data: { message: { content } } });
  const events = [
    assistant([
      {
        type: 'tool-call', id: 'c1', name: 'write_file',
        arguments: JSON.stringify({
          file_path: 'src/app.js',
          filePath: 'src/dup.js',
          path: 'src/dup.js',
          paths: [
            { path: 'src/array.js' },
            { file_path: 'src/array2.js' },
            'src/array3.js',
            null,
            { target: `src/${'x'.repeat(310)}` },
            { file: 'src/arrayFile.js' },
            { target: 'src/arrayTarget.js' },
            { nothing: 'src/ignored.js' },
          ],
          patch,
        }),
      },
      { type: 'tool-call', id: 'c2', name: 'apply_patch', arguments: { input: patch } },
      { type: 'tool-call', id: 'c3', name: 'run', arguments: { command: '  npm run build  ' } },
      { type: 'tool-call', id: 'c4', name: 'run', arguments: { command: '   ' } },
      { type: 'tool-call', id: 'c5', name: 'run', arguments: 'not json' },
      { type: 'tool-call', id: '', name: '', arguments: '' },
      { type: 'tool-call', name: 'edit', arguments: { path: 'src/no-id.js' } },
      { type: 'tool-call', id: 'c8', name: 'read_file', arguments: { path: 'src/read-only.js' } },
      { type: 'tool-call', id: 'c9', name: 'move', arguments: { old_path: 'src/old-name.js', new_path: 'src/new-name.js' } },
      { type: 'text', text: 'ignore me' },
      null,
      { type: 'tool-call', id: 'c10', name: 'delete', arguments: { files: ['src/deleted.js'] } },
    ]),
    { type: 'assistant/message', data: { message: { content: 'not-an-array' } } },
  ];
  const state = deriveWorkState(events);
  assert.deepEqual(state.commands, ['npm run build']);
  assert.deepEqual(state.todos, []);
  assert.equal(state.files.length, WORK_STATE_LIMITS.maxFiles);
  assert.ok(state.files.includes('src/no-id.js'));
  assert.ok(state.files.includes('src/new-name.js'));
  assert.ok(state.files.includes('src/deleted.js'));
  assert.ok(!state.files.includes('src/app.js'), 'the oldest file was evicted at the cap');
  assert.ok(!state.files.includes('src/read-only.js'));
  assert.ok(!state.files.some((row) => row.includes('xxx')));
  assert.ok(state.files.indexOf('src/deleted.js') > state.files.indexOf('src/new-name.js'));
});

test('work-state handles every todo status, todo tool alias and failed tool result shape', () => {
  const call = (id, name, args) => ({
    type: 'assistant/message',
    data: {
      message: {
        content: [{
          type: 'tool-call', id, name, arguments: typeof args === 'string' ? args : JSON.stringify(args),
        }],
      },
    },
  });
  const result = (data) => ({ type: 'tool/result', data });
  const events = [
    call('todo-a', 'todo_write', { todos: [] }),
    call('todo-b', 'Todos', {}),
    call('todo-c', 'server__todo_write', {}),
    call('todo-d', 'x/todo_write', {}),
    call('todo-e', 'todo_write', 'not-json'),
    call('todo-f', 'todo_write', {
      items: [
        { content: '写测试', status: 'in_progress' },
        { content: '已完成', status: 'completed' },
        { content: '完成二', status: 'done' },
        { content: '取消一', status: 'cancelled' },
        { content: '取消二', status: 'canceled' },
        { content: '继续任务', state: 'in-progress' },
        { content: '普通待办', status: 'pending' },
        { text: 'state only', state: 'pending' },
        { title: '标题任务' },
        { content: '  ', status: 'pending' },
        null,
        'not-object',
        { task: '任务别名' },
      ],
    }),
    call('f1', 'write_file', { path: 'src/x.js' }),
    result({ isError: true, call_id: 'f1' }),
    call('f2', 'run', { command: 'echo hi' }),
    result({ error: true, tool_call_id: 'f2' }),
    call('f3', 'run', {}),
    result({ error: 'boom', message: { toolCallId: 'f3' } }),
    call('f4', 'write_file', { path: 'src/y.js' }),
    result({ message: { content: [{ type: 'text', text: 'Error: exploded' }] }, call_id: 'f4' }),
    result({ content: [{ type: 'text', text: '失败：磁盘满' }] }),
    result({ error: 'boom', call_id: 'missing' }),
    result({ message: { content: 'Error happened' } }),
    result({ content: [{ type: 'text', text: '错误: 权限不足' }] }),
    { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id: 'anon', arguments: {} }] } } },
    result({ isError: true, call_id: 'anon' }),
    result({ error: '', call_id: 'missing' }),
    result({ isError: false, error: false }),
    result({ content: 'all good' }),
    result({ content: [{ type: 'text', text: 'errorish' }] }),
    result(null),
    { type: 'tool/result' },
  ];
  const state = deriveWorkState(events);
  assert.deepEqual(state.todos, [
    '进行中：写测试',
    '进行中：继续任务',
    '普通待办',
    'state only',
    '标题任务',
    '任务别名',
  ]);
  assert.deepEqual(state.pending, [
    'write_file：src/x.js',
    'run',
    'write_file：src/y.js',
    '工具调用失败',
    'tool',
  ]);
  assert.deepEqual(state.files, ['src/x.js', 'src/y.js']);
  assert.deepEqual(state.commands, ['echo hi']);
  assert.deepEqual(state.constraints, []);
});

// --------------------------------------------------------------- citations

test('citations dedupe, alias, timeout, bound and clear ledger entries', () => {
  assert.equal(citationRef(''), '');
  assert.equal(citationRef(null), '');
  assert.equal(citationRef('  '), '');
  assert.equal(citationRef('doc-1'), citationRef(' doc-1 '));
  assert.match(citationRef('doc-1'), /^c_[0-9a-f]{6}$/);

  assert.equal(registerCitationHits(null, 's', [{ doc_id: 'd' }]), 0);
  assert.equal(registerCitationHits({}, '', [{ doc_id: 'd' }]), 0);
  assert.deepEqual(citedDocIds(null, 's', 'd'), []);
  assert.deepEqual(citedDocIds({}, '', 'd'), []);
  clearCitationHits(null, 's');
  clearCitationHits({}, 's');

  const runtime = {};
  assert.equal(registerCitationHits(runtime, 'session', null), 0);
  assert.ok(runtime.citationLedger instanceof Map);
  assert.equal(registerCitationHits(runtime, 'session', [{ doc_id: 'd1' }, { doc_id: 'd1' }, { doc_id: '' }]), 2);
  assert.equal(registerCitationHits(runtime, 'session', []), 0);
  assert.equal(runtime.citationLedger.has('session'), false, 'an empty batch clears the previous entry');

  const count = registerCitationHits(runtime, 'session', [{ doc_id: 'd1' }, { doc_id: 'd2' }]);
  assert.equal(count, 2);
  assert.deepEqual(citedDocIds(runtime, 'session', 'see d1 and d2'), ['d1', 'd2']);
  assert.deepEqual(citedDocIds(runtime, 'session', 'see d1 and d1'), ['d1']);
  assert.deepEqual(citedDocIds(runtime, 'session', 'see [d1] and d2', Date.now()), ['d1', 'd2']);
  assert.deepEqual(citedDocIds(runtime, 'session', 'd1x d22 no match'), []);
  assert.deepEqual(citedDocIds(runtime, 'different-session', 'd1'), []);
  assert.deepEqual(citedDocIds(runtime, 'session', 123), []);
  assert.deepEqual(citedDocIds(runtime, 'session', ''), []);

  const handle = citationRef('d1');
  assert.deepEqual(citedDocIds(runtime, 'session', `[${handle}]`), ['d1']);
  assert.deepEqual(citedDocIds(runtime, 'session', `[${handle}] and d2`), ['d1', 'd2']);

  const boundary = {};
  registerCitationHits(boundary, 's', [{ doc_id: 'k_a' }]);
  assert.deepEqual(citedDocIds(boundary, 's', 'k_abc'), []);
  assert.deepEqual(citedDocIds(boundary, 's', 'sk_a'), []);
  assert.deepEqual(citedDocIds(boundary, 's', 'k_a-extra'), []);
  assert.deepEqual(citedDocIds(boundary, 's', '(k_a)'), ['k_a']);

  const special = 'k.a+b(1)';
  const specialRuntime = {};
  registerCitationHits(specialRuntime, 's', [{ doc_id: special }]);
  assert.deepEqual(citedDocIds(specialRuntime, 's', `[${citationRef(special)}] and ${special}`), [special]);

  const ttlRuntime = {};
  registerCitationHits(ttlRuntime, 's', [{ doc_id: 'd1' }]);
  ttlRuntime.citationLedger.get('s').at = 1000;
  assert.deepEqual(citedDocIds(ttlRuntime, 's', 'd1', 1000 + CITATION_TTL_MS), ['d1']);
  assert.equal(ttlRuntime.citationLedger.has('s'), true);
  assert.deepEqual(citedDocIds(ttlRuntime, 's', 'd1', 1001 + CITATION_TTL_MS), []);
  assert.equal(ttlRuntime.citationLedger.has('s'), false);

  const nonFinite = {};
  registerCitationHits(nonFinite, 's', [{ doc_id: 'd1' }]);
  nonFinite.citationLedger.get('s').at = Number.NaN;
  assert.deepEqual(citedDocIds(nonFinite, 's', 'd1'), []);
  assert.equal(nonFinite.citationLedger.has('s'), false);

  const manual = { citationLedger: new Map() };
  manual.citationLedger.set('s', { at: Date.now(), ids: [''] });
  assert.deepEqual(citedDocIds(manual, 's', 'anything'), []);

  const capped = {};
  const hits = Array.from({ length: CITATION_MAX_IDS + 5 }, (_, i) => ({ doc_id: `d${i}` }));
  assert.equal(registerCitationHits(capped, 's', hits), CITATION_MAX_IDS);
  assert.equal(capped.citationLedger.get('s').ids.length, CITATION_MAX_IDS);
  assert.equal(capped.citationLedger.get('s').byNumber.size, CITATION_MAX_IDS);
  assert.equal(capped.citationLedger.get('s').byNumber.get(1), 'd0');
  assert.equal(capped.citationLedger.get('s').byNumber.get(CITATION_MAX_IDS), `d${CITATION_MAX_IDS - 1}`);

  const evicted = {};
  for (let i = 0; i < 201; i += 1) {
    registerCitationHits(evicted, `s${i}`, [{ doc_id: `d${i}` }]);
  }
  assert.equal(evicted.citationLedger.size, 200);
  assert.equal(evicted.citationLedger.has('s0'), false);
  assert.equal(evicted.citationLedger.has('s1'), true);
  assert.equal(evicted.citationLedger.has('s200'), true);
  assert.equal(registerCitationHits(evicted, 's200', null), 0);
  assert.equal(evicted.citationLedger.has('s200'), false);

  registerCitationHits(evicted, 'clear-me', [{ doc_id: 'd1' }]);
  clearCitationHits(evicted, 'clear-me');
  assert.equal(evicted.citationLedger.has('clear-me'), false);
  clearCitationHits(evicted, null);
});

// ---------------------------------------------------------------- auto-sync

test('auto-sync skips disabled configs and stops when no layer is selected', async () => {
  await withTemp(async (root) => {
    await withDshHome(root, async () => {
      const memory = path.join(root, 'memory');
      fs.mkdirSync(memory, { recursive: true });
      assert.deepEqual(await autoSyncOnce(memory), {
        ok: false, skipped: true, stage: 'config', error: '网络同步未启用',
      });
      writeSyncConfig(memory, { enabled: true, auto: false });
      assert.deepEqual(await autoSyncOnce(memory), {
        ok: false, skipped: true, stage: 'config', error: '自动同步未开启',
      });
      writeSyncConfig(memory, {
        enabled: true, auto: true, paths: [], remote: path.join(root, 'unused-remote.git'),
      });
      const stopped = await autoSyncOnce(memory);
      assert.equal(stopped.ok, true);
      assert.equal(stopped.skipped, true);
      assert.equal(stopped.stopped, true);
      assert.equal(stopped.stage, 'commit');
      assert.match(stopped.message, /没有勾选任何同步层/);
    });
  });
});

test('auto-sync bootstraps a local bare remote and reports a push refusal without network access', async (t) => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('git is not installed');
    return;
  }
  await withTemp(async (root) => {
    await withDshHome(root, async () => {
      const memory = path.join(root, 'memory');
      fs.mkdirSync(path.join(memory, 'knowledge'), { recursive: true });
      fs.writeFileSync(path.join(memory, 'knowledge', 'k_1.json'), '{"text":"local only"}\n');
      const remote = path.join(root, 'remote.git');
      execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' });
      writeSyncConfig(memory, { enabled: true, auto: true, remote, paths: ['knowledge'] });
      const result = await autoSyncOnce(memory);
      assert.equal(result.ok, true, result.error);
      assert.equal(result.bootstrapped, true);
      assert.equal(result.pull.bootstrap, true);
      assert.equal(result.push.ok, true);
      const tree = execFileSync('git', ['--git-dir', remote, 'ls-tree', '-r', '--name-only', 'main'], { encoding: 'utf8' });
      assert.match(tree, /knowledge\/k_1\.json/);

      const second = await autoSyncOnce(memory);
      assert.equal(second.ok, true, second.error);
      assert.equal(second.bootstrapped, false);
      assert.equal(second.pull.ok, true);

      // A remote with only a master branch makes the missing-main bootstrap succeed,
      // then push must fail with a clear stage instead of silently choosing a branch.
      const seededRemote = path.join(root, 'seeded.git');
      execFileSync('git', ['init', '--bare', seededRemote], { stdio: 'ignore' });
      const seed = path.join(root, 'seed');
      fs.mkdirSync(seed);
      fs.writeFileSync(path.join(seed, 'README.md'), 'seed\n');
      execFileSync('git', ['-C', seed, 'init'], { stdio: 'ignore' });
      execFileSync('git', ['-C', seed, 'add', 'README.md'], { stdio: 'ignore' });
      execFileSync('git', ['-C', seed, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
        'commit', '-m', 'seed'], { stdio: 'ignore' });
      execFileSync('git', ['-C', seed, 'branch', '-M', 'master'], { stdio: 'ignore' });
      execFileSync('git', ['-C', seed, 'push', seededRemote, 'master'], { stdio: 'ignore' });
      const memory2 = path.join(root, 'memory2');
      fs.mkdirSync(path.join(memory2, 'knowledge'), { recursive: true });
      fs.writeFileSync(path.join(memory2, 'knowledge', 'k_2.json'), '{"text":"two"}\n');
      writeSyncConfig(memory2, { enabled: true, auto: true, remote: seededRemote, paths: ['knowledge'] });
      const pushFailure = await autoSyncOnce(memory2);
      assert.equal(pushFailure.ok, false);
      assert.equal(pushFailure.stage, 'push');
      assert.equal(pushFailure.pull.bootstrap, true);
      assert.equal(pushFailure.push.ok, false);
      assert.match(pushFailure.error, /推送|push|分支|main/i);
    });
  });
});

test('auto-sync reports a pull failure from an invalid local remote', async (t) => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch {
    t.skip('git is not installed');
    return;
  }
  await withTemp(async (root) => {
    await withDshHome(root, async () => {
      const memory = path.join(root, 'memory');
      fs.mkdirSync(path.join(memory, 'knowledge'), { recursive: true });
      fs.writeFileSync(path.join(memory, 'knowledge', 'k_1.json'), '{"text":"local"}\n');
      const notARepo = path.join(root, 'not-a-repo');
      fs.mkdirSync(notARepo);
      writeSyncConfig(memory, { enabled: true, auto: true, remote: notARepo, paths: ['knowledge'] });
      const result = await autoSyncOnce(memory);
      assert.equal(result.ok, false);
      assert.equal(result.stage, 'pull');
      assert.equal(result.pull.ok, false);
      assert.equal(result.committed.ok, true);
      assert.match(result.error, /fetch|仓库|repository|git/i);
    });
  });
});

test('auto-sync scheduler skips roots, dedupes in-flight work, enforces the interval and stops', async () => {
  await withTemp(async (root) => {
    await withDshHome(root, async () => {
      const enabled = path.join(root, 'enabled');
      fs.mkdirSync(enabled, { recursive: true });
      writeSyncConfig(enabled, {
        enabled: true, auto: true, paths: [], remote: path.join(root, 'unused-remote.git'),
      });
      const disabled = path.join(root, 'disabled');
      fs.mkdirSync(disabled, { recursive: true });
      const autoOff = path.join(root, 'auto-off');
      fs.mkdirSync(autoOff, { recursive: true });
      writeSyncConfig(autoOff, { enabled: true, auto: false, paths: [] });

      const seen = [];
      const scheduler = createAutoSync({
        listRoots: () => ['', null, enabled, disabled, autoOff],
        canSync: () => true,
        onResult: (rootPath, result) => seen.push([rootPath, result]),
        intervalMs: 0,
      });
      try {
        const first = scheduler.requestNow(enabled);
        const concurrent = scheduler.requestNow(enabled);
        const [result, shared] = await Promise.all([first, concurrent]);
        assert.equal(result, shared, 'the same in-flight run is shared');
        assert.equal(result.ok, true);
        assert.equal(result.stopped, true);
        assert.equal(seen.length, 1);
        assert.equal(seen[0][0], enabled);
        assert.equal(await scheduler.requestNow(enabled), null, 'the interval gate suppresses a tight retry');
        assert.deepEqual(await scheduler.tick(), []);
        assert.equal(await scheduler.requestNow(''), null);
        assert.equal(await scheduler.requestNow('   '), null);
        assert.equal(await scheduler.requestNow(disabled), null);
        assert.equal(await scheduler.requestNow(autoOff), null);
      } finally {
        scheduler.stop();
      }
      assert.deepEqual(await scheduler.tick(), []);
      assert.equal(scheduler.requestNow(enabled), null);
      scheduler.stop();

      let calls = 0;
      const rejecting = createAutoSync({
        listRoots: () => {
          calls += 1;
          throw new Error('cannot list');
        },
        canSync: () => true,
      });
      try {
        assert.deepEqual(await rejecting.tick(), []);
        assert.equal(calls, 1);
      } finally {
        rejecting.stop();
      }

      const nonArray = createAutoSync({
        listRoots: () => 'not-an-array',
        canSync: () => false,
      });
      try {
        assert.deepEqual(await nonArray.tick(), []);
      } finally {
        nonArray.stop();
      }

      const blocked = createAutoSync({
        listRoots: () => [enabled],
        canSync: () => false,
      });
      try {
        assert.deepEqual(await blocked.tick(), []);
        assert.equal(await blocked.requestNow(enabled), null);
      } finally {
        blocked.stop();
      }
    });
  });
});

// ------------------------------------------------------------- route-journal

test('route-journal handles empty, malformed, unreadable and oversized journals', async () => {
  await withTemp(async (root) => {
    assert.deepEqual(readRouteMisroutes(root), []);
    assert.equal(routeJournalPath(root), path.join(root, 'metrics', 'route-misroutes.jsonl'));
    assert.equal(recordRouteMisroute('', {}), null);
    assert.equal(recordRouteMisroute('   ', {}), null);
    assert.equal(recordRouteMisroute(null, {}), null);

    const defaults = recordRouteMisroute(root);
    assert.ok(defaults);
    assert.equal(defaults.version, 1);
    assert.equal(defaults.route, 'local');
    assert.equal(defaults.outcome, 'unknown');
    assert.equal(defaults.session, '');
    assert.equal(defaults.query, '');
    assert.equal(defaults.note, '');
    assert.equal(defaults.localEmpty, false);
    assert.equal(defaults.ragOk, false);
    assert.match(defaults.at, /^\d{4}-\d{2}-\d{2}T/);

    const rag = recordRouteMisroute(root, {
      query: 'token sk-1234567890abcdef',
      route: 'rag',
      outcome: 'rag-empty',
      session: 's'.repeat(200),
      note: 'note sk-1234567890abcdef',
      localEmpty: true,
      ragOk: true,
    });
    assert.equal(rag.route, 'rag');
    assert.equal(rag.session.length, 120);
    assert.equal(rag.localEmpty, true);
    assert.equal(rag.ragOk, true);
    assert.match(rag.query, /REDACTED:api-key/);
    assert.ok(!rag.query.includes('sk-1234567890abcdef'));
    assert.match(rag.note, /REDACTED:api-key/);
    const oddRoute = recordRouteMisroute(root, { route: 'bogus', query: 'x'.repeat(700), outcome: 'o'.repeat(200) });
    assert.equal(oddRoute.route, 'local');
    assert.ok(oddRoute.query.length <= 501);
    assert.ok(oddRoute.outcome.length <= 80);

    assert.equal(readRouteMisroutes(root).length, 3);
    assert.equal(readRouteMisroutes(root, { limit: 1 }).length, 1);
    assert.equal(readRouteMisroutes(root, { limit: 1 })[0].query, oddRoute.query);
    assert.equal(readRouteMisroutes(root, { limit: 0 }).length, 3);
    assert.equal(readRouteMisroutes(root, { limit: -1 }).length, 3);
    assert.equal(readRouteMisroutes(root, { limit: 1.5 }).length, 3);
    assert.equal(readRouteMisroutes(root, { limit: '1' }).length, 3);

    const file = routeJournalPath(root);
    fs.appendFileSync(file, 'not json\n[1,2]\n"string"\n\n');
    assert.equal(readRouteMisroutes(root).length, 3, 'malformed and non-object lines are ignored');
    fs.rmSync(file);
    fs.mkdirSync(file);
    assert.deepEqual(readRouteMisroutes(root), [], 'a directory at the journal path is treated as unreadable');
    fs.rmSync(file, { recursive: true });

    fs.mkdirSync(path.dirname(file), { recursive: true });
    const many = Array.from({ length: 502 }, (_, i) => JSON.stringify({ version: 1, seq: i })).join('\n');
    fs.writeFileSync(file, `${many}\n`);
    const appended = recordRouteMisroute(root, { query: 'after prune' });
    assert.ok(appended);
    const rows = readRouteMisroutes(root, { limit: 1000 });
    assert.equal(rows.length, 500);
    assert.equal(rows[0].query, 'after prune');
    assert.equal(rows[499].seq, 3);
    assert.equal(rows.some((row) => row.seq === 2), false);

    const blockedRoot = path.join(root, 'blocked');
    fs.writeFileSync(blockedRoot, 'not a directory');
    assert.equal(recordRouteMisroute(blockedRoot, { query: 'cannot write' }), null);
  });
});

// -------------------------------------------------------- local-engine-config

function writeModel(root, category, folder, options = {}) {
  const dir = path.join(root, category, folder);
  fs.mkdirSync(dir, { recursive: true });
  const { manifest = '__absent__', gguf = 'model.gguf', files = {} } = options;
  if (gguf) fs.writeFileSync(path.join(dir, gguf), minimalGguf());
  if (manifest !== '__absent__') {
    fs.writeFileSync(path.join(dir, 'model.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  }
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(dir, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

test('local-engine-config validates ids, manifests, model fields, paths and binaries', async () => {
  await withTemp(async (root) => {
    for (const id of ['', 'Embedding', 'Embedding/a/b', 'Embedding/', '/x', 'Embedding/..', 'Embedding/.', 'Embedding\\x']) {
      const result = resolveModel({ modelsRoot: root, modelId: id, defaultBinary: FAKE_BIN });
      assert.equal(result.ok, false, `id ${JSON.stringify(id)} must be rejected`);
      assert.match(result.error, /模型 id/);
    }
    for (const [folder, manifest] of [
      ['invalid-json', '{bad json'],
      ['array-manifest', '[]'],
      ['null-manifest', 'null'],
    ]) {
      writeModel(root, 'Embedding', folder, { manifest });
      const result = resolveModel({ modelsRoot: root, modelId: `Embedding/${folder}`, defaultBinary: FAKE_BIN });
      assert.equal(result.ok, false, folder);
      assert.match(result.error, /model\.json/);
    }

    const unsupported = resolveModel({ modelsRoot: root, modelId: 'Routing/thing', defaultBinary: FAKE_BIN });
    assert.equal(unsupported.ok, false);
    assert.match(unsupported.error, /不是本地引擎支持的分类/);
    const missingDir = resolveModel({ modelsRoot: root, modelId: 'Embedding/missing', defaultBinary: FAKE_BIN });
    assert.equal(missingDir.ok, false);
    assert.match(missingDir.error, /模型目录不存在/);

    const fields = [
      ['ctx-low', { ctxSize: 255 }, /ctxSize/],
      ['ctx-high', { ctxSize: 131073 }, /ctxSize/],
      ['port-string', { port: 'abc' }, /port/],
      ['port-low', { port: -1 }, /port/],
      ['port-high', { port: 65536 }, /port/],
      ['timeout-low', { startupTimeoutMs: 999 }, /startupTimeoutMs/],
      ['timeout-high', { startupTimeoutMs: 600001 }, /startupTimeoutMs/],
      ['pooling-bad', { pooling: 'average' }, /pooling/],
      ['extra-bad', { extraArgs: ['--port', '8080'] }, /不支持参数/],
      ['path-absolute', { modelPath: path.join(root, 'outside.gguf') }, /相对路径/],
      ['path-traversal', { modelPath: '../outside.gguf' }, /不能离开/],
      ['path-missing', { modelPath: 'missing.gguf' }, /没有 \.gguf/],
      ['binary-bad', { binary: 'not-a-llama.exe' }, /必须指向 llama-server/],
      ['binary-relative-slash', { binary: 'tools/llama-server' }, /PATH 上的 llama-server/],
    ];
    for (const [folder, manifest, pattern] of fields) {
      writeModel(root, 'Embedding', folder, { manifest, gguf: folder === 'path-missing' ? null : 'model.gguf' });
      const result = resolveModel({ modelsRoot: root, modelId: `Embedding/${folder}`, defaultBinary: FAKE_BIN });
      assert.equal(result.ok, false, folder);
      assert.match(result.error, pattern, folder);
    }

    const tools = path.join(root, 'tools');
    fs.mkdirSync(path.join(tools, 'empty-dir'), { recursive: true });
    writeModel(root, 'Embedding', 'binary-empty-dir', { manifest: { binary: path.join(tools, 'empty-dir') } });
    const emptyDir = resolveModel({ modelsRoot: root, modelId: 'Embedding/binary-empty-dir', defaultBinary: FAKE_BIN });
    assert.equal(emptyDir.ok, false);
    assert.match(emptyDir.error, /binary 指向目录/);

    writeModel(root, 'Embedding', 'binary-missing-abs', {
      manifest: { binary: path.join(tools, 'llama-server-missing.exe') },
    });
    const missingAbs = resolveModel({ modelsRoot: root, modelId: 'Embedding/binary-missing-abs', defaultBinary: FAKE_BIN });
    assert.equal(missingAbs.ok, false);
    assert.match(missingAbs.error, /binary 不存在/);

    fs.mkdirSync(path.join(tools, 'llama-server-directory'), { recursive: true });
    writeModel(root, 'Embedding', 'binary-dir-named', {
      manifest: { binary: path.join(tools, 'llama-server-directory') },
    });
    const dirNamed = resolveModel({ modelsRoot: root, modelId: 'Embedding/binary-dir-named', defaultBinary: FAKE_BIN });
    assert.equal(dirNamed.ok, false);
    assert.match(dirNamed.error, /必须是普通文件/);

    const inside = writeModel(root, 'Embedding', 'binary-inside', {
      manifest: { binary: 'llama-server-inside.exe' },
      files: { 'llama-server-inside.exe': 'not really executable' },
    });
    const insideManifest = JSON.parse(fs.readFileSync(path.join(inside, 'model.json'), 'utf8'));
    insideManifest.binary = path.join(inside, 'llama-server-inside.exe');
    fs.writeFileSync(path.join(inside, 'model.json'), JSON.stringify(insideManifest));
    const insideResult = resolveModel({ modelsRoot: root, modelId: 'Embedding/binary-inside', defaultBinary: FAKE_BIN });
    assert.equal(insideResult.ok, false);
    assert.match(insideResult.error, /不能来自模型目录/);

    const emptyRoot = path.join(root, 'empty-models-root');
    fs.mkdirSync(emptyRoot);
    const fromEmpty = resolveModel({ modelsRoot: emptyRoot, modelId: 'Embedding/nope', defaultBinary: FAKE_BIN });
    assert.equal(fromEmpty.ok, false);
    assert.match(fromEmpty.error, /模型目录不存在/);
  });
});

test('local-engine-config resolves manifests, binaries, relative model paths and loose files', async () => {
  await withTemp(async (root) => {
    const plainDir = writeModel(root, 'Embedding', 'plain', {});
    const plain = resolveModel({ modelsRoot: root, modelId: 'Embedding/plain', defaultBinary: FAKE_BIN });
    assert.equal(plain.ok, true, plain.error);
    assert.equal(plain.model.id, 'Embedding/plain');
    assert.equal(plain.model.kind, 'embedding');
    assert.equal(plain.model.ctxSize, 2048);
    assert.equal(plain.model.port, 0);
    assert.equal(plain.model.startupTimeoutMs, 120000);
    assert.equal(plain.model.pooling, '');
    assert.equal(plain.model.modelPath, path.join(plainDir, 'model.gguf'));
    assert.equal(plain.model.manifestFile, path.join(plainDir, 'model.json'));
    assert.equal(plain.model.modelsRoot, root);
    assert.equal(plain.model.model, 'plain');
    assert.equal(plain.model.binary, FAKE_BIN);
    assert.deepEqual(plain.model.extraArgs, []);

    const chat = writeModel(root, 'Chat', 'plain-chat', {});
    const chatResult = resolveModel({ modelsRoot: root, modelId: 'Chat/plain-chat', defaultBinary: FAKE_BIN });
    assert.equal(chatResult.ok, true, chatResult.error);
    assert.equal(chatResult.model.kind, 'chat');
    assert.equal(chatResult.model.ctxSize, 8192);
    assert.ok(chatResult.model.modelPath.startsWith(chat));

    writeModel(root, 'Embedding', 'marked-rerank', { manifest: { kind: 'Rerank', model: 'Marked' } });
    const marked = resolveModel({ modelsRoot: root, modelId: 'Embedding/marked-rerank', defaultBinary: FAKE_BIN });
    assert.equal(marked.ok, true, marked.error);
    assert.equal(marked.model.kind, 'rerank');
    assert.equal(marked.model.model, 'Marked');
    assert.equal(marked.model.ctxSize, 2048);

    writeModel(root, 'Embedding', 'declared-chat', { manifest: { kind: 'chat' } });
    const declaredChat = resolveModel({ modelsRoot: root, modelId: 'Embedding/declared-chat', defaultBinary: FAKE_BIN });
    assert.equal(declaredChat.ok, true, declaredChat.error);
    assert.equal(declaredChat.model.kind, 'chat');
    assert.equal(declaredChat.model.ctxSize, 8192);

    writeModel(root, 'Embedding', 'rich', {
      manifest: {
        ctxSize: 512,
        port: 8081,
        startupTimeoutMs: 5000,
        pooling: 'mean',
        model: 'Rich Model',
        extraArgs: ['--threads', '4', '--no-mmap'],
      },
    });
    const rich = resolveModel({ modelsRoot: root, modelId: 'Embedding/rich', defaultBinary: FAKE_BIN });
    assert.equal(rich.ok, true, rich.error);
    assert.equal(rich.model.ctxSize, 512);
    assert.equal(rich.model.port, 8081);
    assert.equal(rich.model.startupTimeoutMs, 5000);
    assert.equal(rich.model.pooling, 'mean');
    assert.equal(rich.model.model, 'Rich Model');
    assert.deepEqual(rich.model.extraArgs, ['--threads', '4', '--load-mode', 'none']);

    writeModel(root, 'Embedding', 'relative-weights', {
      manifest: { modelPath: 'weights/actual.gguf' },
      gguf: null,
      files: { 'weights/actual.gguf': 'GGUF' },
    });
    const relative = resolveModel({ modelsRoot: root, modelId: 'Embedding/relative-weights', defaultBinary: FAKE_BIN });
    assert.equal(relative.ok, true, relative.error);
    assert.equal(relative.model.modelPath, path.join(root, 'Embedding', 'relative-weights', 'weights', 'actual.gguf'));

    const fallback = writeModel(root, 'Embedding', 'fallback-weights', {
      manifest: { modelPath: 'missing.gguf' },
    });
    const fallbackResult = resolveModel({ modelsRoot: root, modelId: 'Embedding/fallback-weights', defaultBinary: FAKE_BIN });
    assert.equal(fallbackResult.ok, true, fallbackResult.error);
    assert.equal(fallbackResult.model.modelPath, path.join(fallback, 'model.gguf'));

    fs.mkdirSync(path.join(root, 'tools', 'bin'), { recursive: true });
    const externalBinary = path.join(root, 'tools', 'bin', 'llama-server-ok.exe');
    fs.writeFileSync(externalBinary, 'stub');
    const explicit = resolveModel({
      modelsRoot: root, modelId: 'Embedding/plain', defaultBinary: externalBinary,
    });
    assert.equal(explicit.ok, true, explicit.error);
    assert.equal(explicit.model.binary, externalBinary);

    const dirBinary = path.join(root, 'tools', 'bin', 'llama-server.exe');
    fs.writeFileSync(dirBinary, 'stub');
    const fromDir = resolveModel({ modelsRoot: root, modelId: 'Embedding/plain', defaultBinary: path.join(root, 'tools', 'bin') });
    assert.equal(fromDir.ok, true, fromDir.error);
    assert.equal(fromDir.model.binary, dirBinary);

    const previousTimeout = setEngineStartupTimeoutDefault(5000);
    try {
      const timed = resolveModel({ modelsRoot: root, modelId: 'Embedding/plain', defaultBinary: FAKE_BIN });
      assert.equal(timed.model.startupTimeoutMs, 5000);
      const unchanged = setEngineStartupTimeoutDefault(999);
      assert.equal(unchanged, 5000);
      const afterInvalid = resolveModel({ modelsRoot: root, modelId: 'Embedding/plain', defaultBinary: FAKE_BIN });
      assert.equal(afterInvalid.model.startupTimeoutMs, 5000);
      const rounded = setEngineStartupTimeoutDefault(5000.9);
      assert.equal(rounded, 5000);
      const afterRounded = resolveModel({ modelsRoot: root, modelId: 'Embedding/plain', defaultBinary: FAKE_BIN });
      assert.equal(afterRounded.model.startupTimeoutMs, 5000);
    } finally {
      setEngineStartupTimeoutDefault(previousTimeout);
    }
  });
});

test('local-engine-config loose models require a class, can be marked, and persist knobs', async () => {
  await withTemp(async (root) => {
    const loose = root;
    fs.writeFileSync(path.join(loose, 'mystery.gguf'), 'GGUF');
    fs.writeFileSync(path.join(loose, 'notes.txt'), 'not a model');
    const modelId = 'Loose/mystery.gguf';
    const badSuffix = resolveModel({ modelsRoot: root, modelId: 'Loose/notes.txt', defaultBinary: FAKE_BIN });
    assert.equal(badSuffix.ok, false);
    assert.match(badSuffix.error, /Loose 模型必须直接指向/);
    const missing = resolveModel({ modelsRoot: root, modelId: 'Loose/nope.gguf', defaultBinary: FAKE_BIN });
    assert.equal(missing.ok, false);
    assert.match(missing.error, /找不到/);
    const unclassified = resolveModel({ modelsRoot: root, modelId, defaultBinary: FAKE_BIN });
    assert.equal(unclassified.ok, false);
    assert.match(unclassified.error, /无法从文件名判断/);
    const allowed = resolveModel({ modelsRoot: root, modelId, defaultBinary: FAKE_BIN, allowUnclassified: true });
    assert.equal(allowed.ok, true, allowed.error);
    assert.equal(allowed.model.kind, '');
    assert.equal(allowed.model.modelPath, path.join(loose, 'mystery.gguf'));
    assert.equal(allowed.model.modelsRoot, root);
    assert.equal(allowed.model.modelsRoot, path.resolve(root));
    assert.equal(allowed.model.manifestFile, '');
    assert.equal(allowed.model.model, 'mystery');

    const invalidKind = updateModelConfig({ modelsRoot: root, modelId, kind: 'Routing' });
    assert.equal(invalidKind.ok, false);
    assert.match(invalidKind.error, /kind 必须是/);
    const wrongPath = updateModelConfig({ modelsRoot: root, modelId, modelPath: 'other.gguf' });
    assert.equal(wrongPath.ok, false);
    assert.match(wrongPath.error, /不能另行指定 modelPath/);
    const longPath = updateModelConfig({ modelsRoot: root, modelId, modelPath: 'x'.repeat(1001) });
    assert.equal(longPath.ok, false);
    assert.match(longPath.error, /路径过长/);
    const samePath = updateModelConfig({ modelsRoot: root, modelId, modelPath: 'mystery.gguf' });
    assert.equal(samePath.ok, true, samePath.error);

    const updated = updateModelConfig({
      modelsRoot: root,
      modelId,
      kind: 'Embedding',
      ctxSize: 512,
      pooling: 'mean',
      startupTimeoutMs: 2000,
      port: 1234,
      extraArgs: ['--threads', '2'],
    });
    assert.equal(updated.ok, true, updated.error);
    assert.equal(updated.kind, 'Embedding');
    assert.equal(updated.ctxSize, 512);
    assert.equal(updated.pooling, 'mean');
    assert.equal(updated.startupTimeoutMs, 2000);
    assert.equal(updated.port, 1234);
    assert.deepEqual(updated.extraArgs, ['--threads', '2']);

    const readBack = resolveModel({ modelsRoot: root, modelId, defaultBinary: FAKE_BIN });
    assert.equal(readBack.ok, true, readBack.error);
    assert.equal(readBack.model.kind, 'Embedding');
    assert.equal(readBack.model.ctxSize, 512);
    assert.equal(readBack.model.port, 1234);
    assert.equal(readBack.model.startupTimeoutMs, 2000);
    assert.equal(readBack.model.pooling, 'mean');
    assert.deepEqual(readBack.model.extraArgs, ['--threads', '2']);

    const cleared = updateModelConfig({ modelsRoot: root, modelId, kind: '' });
    assert.equal(cleared.ok, true, cleared.error);
    assert.equal(cleared.kind, '');
    const asChat = updateModelConfig({ modelsRoot: root, modelId, kind: 'Chat' });
    assert.equal(asChat.ok, true, asChat.error);
    assert.equal(asChat.kind, 'Chat');
    const chatRead = resolveModel({ modelsRoot: root, modelId, defaultBinary: FAKE_BIN });
    assert.equal(chatRead.ok, true, chatRead.error);
    assert.equal(chatRead.model.kind, 'Chat');
  });
});

test('local-engine-config updateModelConfig validates and persists every editable knob', async () => {
  await withTemp(async (root) => {
    const dir = writeModel(root, 'Embedding', 'upd', {
      manifest: { model: 'Old', ctxSize: 2048, pooling: 'cls' },
      files: { 'alt.gguf': 'GGUF' },
    });
    const modelId = 'Embedding/upd';
    const updated = updateModelConfig({
      modelsRoot: root,
      modelId,
      kind: 'Rerank',
      ctxSize: 1024,
      port: 65535,
      pooling: 'rank',
      startupTimeoutMs: 3000,
      binary: 'llama-server-custom',
      extraArgs: ['--threads', '4'],
    });
    assert.equal(updated.ok, true, updated.error);
    assert.equal(updated.model, modelId);
    assert.equal(updated.kind, 'Rerank');
    assert.equal(updated.ctxSize, 1024);
    assert.equal(updated.port, 65535);
    assert.equal(updated.pooling, 'rank');
    assert.equal(updated.startupTimeoutMs, 3000);
    assert.equal(updated.binary, 'llama-server-custom');
    assert.deepEqual(updated.extraArgs, ['--threads', '4']);
    assert.equal(updated.modelPath, path.join(dir, 'alt.gguf'));
    const manifestFile = path.join(dir, 'model.json');
    let manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    assert.equal(manifest.kind, 'Rerank');
    assert.equal(manifest.ctxSize, 1024);
    assert.equal(manifest.port, 65535);
    assert.equal(manifest.pooling, 'rank');
    assert.equal(manifest.startupTimeoutMs, 3000);
    assert.equal(manifest.binary, 'llama-server-custom');
    assert.deepEqual(manifest.extraArgs, ['--threads', '4']);

    const badKind = updateModelConfig({ modelsRoot: root, modelId, kind: 'Other' });
    assert.equal(badKind.ok, false);
    assert.match(badKind.error, /kind 必须是/);
    const tooLongPath = updateModelConfig({ modelsRoot: root, modelId, modelPath: 'x'.repeat(1001) });
    assert.equal(tooLongPath.ok, false);
    const absolutePath = updateModelConfig({ modelsRoot: root, modelId, modelPath: path.join(root, 'x.gguf') });
    assert.equal(absolutePath.ok, false);
    assert.match(absolutePath.error, /相对路径/);
    const escape = updateModelConfig({ modelsRoot: root, modelId, modelPath: '../escape.gguf' });
    assert.equal(escape.ok, false);
    assert.match(escape.error, /不能离开/);
    const missing = updateModelConfig({ modelsRoot: root, modelId, modelPath: 'missing.gguf' });
    assert.equal(missing.ok, false);
    assert.match(missing.error, /不存在/);

    const validPath = updateModelConfig({ modelsRoot: root, modelId, modelPath: 'alt.gguf' });
    assert.equal(validPath.ok, true, validPath.error);
    assert.equal(validPath.modelPath, 'alt.gguf');
    manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    assert.equal(manifest.modelPath, 'alt.gguf');
    assert.equal(Object.hasOwn(manifest, 'modelFile'), false);
    const clearedPath = updateModelConfig({ modelsRoot: root, modelId, modelPath: '' });
    assert.equal(clearedPath.ok, true, clearedPath.error);
    manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    assert.equal(Object.hasOwn(manifest, 'modelPath'), false);
    assert.equal(Object.hasOwn(manifest, 'modelFile'), false);

    for (const bad of [
      { ctxSize: 255 },
      { ctxSize: 131073 },
      { port: -1 },
      { port: 65536 },
      { pooling: 'bad' },
      { startupTimeoutMs: 999 },
      { startupTimeoutMs: 600001 },
      { binary: 'x'.repeat(1001) },
      { extraArgs: Array.from({ length: 41 }, () => '--verbose') },
      { extraArgs: ['--port', '1'] },
    ]) {
      const result = updateModelConfig({ modelsRoot: root, modelId, ...bad });
      assert.equal(result.ok, false, JSON.stringify(bad));
      assert.match(result.error, /必须|不接受|不支持|过长|最多/, JSON.stringify(bad));
    }
    const boundaries = updateModelConfig({
      modelsRoot: root, modelId, ctxSize: 256, port: 1, pooling: '', startupTimeoutMs: 1000, binary: '',
      extraArgs: [],
    });
    assert.equal(boundaries.ok, true, boundaries.error);
    assert.equal(boundaries.ctxSize, 256);
    assert.equal(boundaries.port, 1);
    assert.equal(boundaries.pooling, '');
    assert.equal(boundaries.startupTimeoutMs, 1000);
    assert.equal(boundaries.binary, '');
    assert.deepEqual(boundaries.extraArgs, []);
    manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    assert.equal(Object.hasOwn(manifest, 'pooling'), false);
    assert.equal(Object.hasOwn(manifest, 'binary'), false);
    assert.deepEqual(manifest.extraArgs, []);

    writeModel(root, 'Chat', 'chat-upd', { manifest: {} });
    const chat = updateModelConfig({ modelsRoot: root, modelId: 'Chat/chat-upd' });
    assert.equal(chat.ok, true, chat.error);
    assert.equal(chat.kind, 'chat');
    assert.equal(chat.ctxSize, 8192);
    assert.equal(chat.pooling, '');
    assert.deepEqual(chat.extraArgs, []);

    const missingModel = updateModelConfig({ modelsRoot: root, modelId: 'Embedding/nope' });
    assert.equal(missingModel.ok, false);
    const noInput = updateModelConfig();
    assert.equal(noInput.ok, false);
  });
});

test('local-engine-config extraArgs allowlist, aliases and server arguments cover all value kinds', () => {
  assert.deepEqual(canonicalizeExtraArgs(null), []);
  assert.deepEqual(canonicalizeExtraArgs('not-array'), []);
  assert.deepEqual(canonicalizeExtraArgs([
    ' --mlock ', null, '', '--no-mmap', '-t', 3, '--verbose',
  ]), ['--load-mode', 'mlock', '--load-mode', 'none', '-t', '3', '--verbose']);

  assert.equal(validateExtraArgs(null), 'extraArgs 必须是字符串数组');
  assert.match(validateExtraArgs([1]), /非空字符串/);
  assert.match(validateExtraArgs(['   ']), /非空字符串/);
  assert.match(validateExtraArgs(['positional']), /位置参数/);
  assert.match(validateExtraArgs(['--port', '8080']), /不支持参数/);
  assert.match(validateExtraArgs(['--verbose=1']), /不接受值/);
  assert.match(validateExtraArgs(['--threads']), /缺少参数值/);
  assert.match(validateExtraArgs(['--threads', '--verbose']), /缺少参数值/);
  assert.match(validateExtraArgs(['--threads', 'abc']), /需要整数/);
  assert.match(validateExtraArgs(['--temp', 'abc']), /需要数字/);
  assert.match(validateExtraArgs(['--temp', 'Infinity']), /需要数字/);
  assert.match(validateExtraArgs(['--split-mode', 'gpu']), /只接受/);
  assert.match(validateExtraArgs(['--tensor-split', '1,a']), /格式不对/);
  assert.match(validateExtraArgs(['--alias', 'a'.repeat(201)]), /过长或包含控制字符/);
  assert.match(validateExtraArgs(['--alias', 'bad\nvalue']), /控制字符/);
  assert.match(validateExtraArgs(['--flash-attn=']), /缺少参数值/);
  assert.match(validateExtraArgs(['--threads', null]), /缺少参数值/);

  assert.equal(validateExtraArgs(['--threads', '-1']), '');
  assert.equal(validateExtraArgs(['--threads=-1']), '');
  assert.equal(validateExtraArgs(['--threads', '4', '--temp', '0.7']), '');
  assert.equal(validateExtraArgs(['-t', '4']), '');
  assert.equal(validateExtraArgs(['-ngl=2']), '');
  assert.equal(validateExtraArgs(['--tensor-split', '1,2.5']), '');
  assert.equal(validateExtraArgs(['--split-mode', 'layer']), '');
  assert.equal(validateExtraArgs(['--flash-attn']), '');
  assert.equal(validateExtraArgs(['--flash-attn', 'on']), '');
  assert.equal(validateExtraArgs(['--flash-attn=off']), '');
  assert.equal(validateExtraArgs(['--flash-attn', '--verbose']), '');
  assert.equal(validateExtraArgs(['--mlock']), '');
  assert.equal(validateExtraArgs(['--no-mmap']), '');
  assert.equal(validateExtraArgs(['--load-mode', 'mlock']), '');
  assert.equal(validateExtraArgs(['--pooling=mean']), '');
  assert.equal(validateExtraArgs(['--alias', 'memory']), '');
  assert.equal(validateExtraArgs(['--seed', '-2']), '');

  assert.equal(localEngineKind('Embedding'), 'embedding');
  assert.equal(localEngineKind('RERANK'), 'rerank');
  assert.equal(localEngineKind('chat-model'), 'chat');
  assert.equal(localEngineKind('llm'), 'chat');
  assert.equal(localEngineKind('instruct'), 'chat');
  assert.equal(localEngineKind('Routing'), '');
  assert.equal(localEngineKind(null), '');

  assert.equal(lockOwnedByThisProfile(null), null);
  assert.equal(lockOwnedByThisProfile({}), null);
  assert.equal(lockOwnedByThisProfile({ owner: '' }), null);
  assert.equal(lockOwnedByThisProfile({ owner: 1 }), null);
  assert.equal(lockOwnedByThisProfile({ owner: ENGINE_OWNER }), true);
  assert.equal(lockOwnedByThisProfile({ owner: 'someone-else' }), false);
  assert.equal(isCurrentDshChild(null), false);
  assert.equal(isCurrentDshChild({ ppid: '1' }), false);
  assert.equal(isCurrentDshChild({ ppid: process.pid }), true);
  assert.equal(isCurrentDshChild({ ppid: process.pid + 1 }), false);
});

test('local-engine-config server args, command line and fingerprints use safe defaults', () => {
  const previousSlots = setEngineParallelSlotsDefault(4);
  try {
    const chat = buildServerArgs({ kind: 'chat', modelPath: 'chat.gguf', model: 'qwen3-embedding' }, 8080);
    assert.ok(chat.includes('8192'));
    assert.ok(chat.includes('127.0.0.1'));
    assert.ok(chat.includes('--no-webui'));
    assert.ok(!chat.includes('--embeddings'));
    assert.ok(!chat.includes('--reranking'));
    assert.ok(!chat.includes('--parallel'));

    const rerank = buildServerArgs({ kind: 'rerank', modelPath: 'r.gguf', model: 'r' }, 8081);
    assert.ok(rerank.includes('2048'));
    assert.ok(rerank.includes('--reranking'));
    assert.ok(rerank.includes('rank'));
    assert.ok(!rerank.includes('--embeddings'));
    assert.deepEqual(rerank.slice(rerank.indexOf('--parallel'), rerank.indexOf('--parallel') + 2), ['--parallel', '4']);

    const embed = buildServerArgs({
      kind: 'embedding', modelPath: 'e.gguf', model: 'Qwen3-Embedding', ctxSize: 0,
      extraArgs: ['--threads', '2'],
    }, 8082);
    assert.ok(embed.includes('2048'));
    assert.ok(embed.includes('--embeddings'));
    assert.equal(embed[embed.indexOf('--pooling') + 1], 'last');
    assert.ok(embed.includes('--threads'));
    assert.ok(embed.includes('--parallel'));

    const explicitPooling = buildServerArgs({
      kind: 'embedding', modelPath: 'e.gguf', model: 'x', pooling: 'mean', ctxSize: 4096,
      extraArgs: ['--parallel', '2'],
    }, 8083);
    assert.equal(explicitPooling[explicitPooling.indexOf('--pooling') + 1], 'mean');
    assert.equal(explicitPooling.filter((value) => value === '--parallel').length, 1);
    assert.equal(explicitPooling[explicitPooling.indexOf('--parallel') + 1], '2');
    assert.ok(explicitPooling.includes('4096'));

    const plainPooling = buildServerArgs({ kind: 'embedding', modelPath: 'e.gguf', model: 'plain', ctxSize: 'bad' }, 8084);
    assert.equal(plainPooling[plainPooling.indexOf('--pooling') + 1], 'cls');
    assert.ok(plainPooling.includes('2048'));
    const nonArrayExtra = buildServerArgs({ kind: 'chat', modelPath: 'x.gguf', extraArgs: '--verbose' }, 8085);
    assert.ok(!nonArrayExtra.includes('--verbose'));
    assert.throws(() => buildServerArgs({ kind: 'chat', modelPath: 'x.gguf', extraArgs: ['--port', '1'] }, 8085),
      /不支持参数/);

    assert.equal(setEngineParallelSlotsDefault(99), 4);
    assert.equal(setEngineParallelSlotsDefault(0), 4);
    assert.equal(setEngineParallelSlotsDefault(1.5), 4);
    assert.equal(setEngineParallelSlotsDefault(null), 4);
    assert.equal(setEngineParallelSlotsDefault('2'), 4, 'a string is accepted by Number()');
    const single = buildServerArgs({ kind: 'embedding', modelPath: 'e.gguf', model: 'e' }, 8086);
    assert.ok(single.includes('--parallel'));
    setEngineParallelSlotsDefault(1);
    const noSlots = buildServerArgs({ kind: 'embedding', modelPath: 'e.gguf', model: 'e' }, 8087);
    assert.ok(!noSlots.includes('--parallel'));
    const invalidAfterOne = setEngineParallelSlotsDefault(-1);
    assert.equal(invalidAfterOne, 1);
    const stillNoSlots = buildServerArgs({ kind: 'embedding', modelPath: 'e.gguf', model: 'e' }, 8088);
    assert.ok(!stillNoSlots.includes('--parallel'));

    const line = commandLine({
      binary: 'C:\\tools\\llama server.exe', kind: 'chat', modelPath: 'my model.gguf', model: 'm',
      extraArgs: ['--alias', 'say "hi"'],
    }, 8089);
    assert.ok(line.startsWith('"C:\\tools\\llama server.exe"'));
    assert.ok(line.includes('"my model.gguf"'));
    assert.ok(line.includes('\\"hi\\"'));
    assert.match(commandLine({ binary: 'llama-server', kind: 'chat', modelPath: 'x.gguf' }, 1), /^llama-server -m x\.gguf/);
  } finally {
    setEngineParallelSlotsDefault(previousSlots);
  }
});

test('local-engine-config finds nested weights and fingerprints existing and missing files', async () => {
  await withTemp(async (root) => {
    assert.equal(findModelFile(path.join(root, 'missing-dir')), '');
    assert.equal(findModelFile(root), '');
    const directDir = path.join(root, 'direct');
    fs.mkdirSync(path.join(directDir, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(directDir, 'b.GGUF'), 'b');
    fs.writeFileSync(path.join(directDir, 'a.gguf'), 'a');
    fs.writeFileSync(path.join(directDir, 'not-model.bin'), 'x');
    fs.writeFileSync(path.join(directDir, 'nested', 'nested.gguf'), 'n');
    assert.equal(findModelFile(directDir), path.join(directDir, 'a.gguf'));
    const nestedDir = path.join(root, 'only-nested');
    fs.mkdirSync(path.join(nestedDir, 'child', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(nestedDir, 'child', 'deep', 'deep.gguf'), 'd');
    assert.equal(findModelFile(nestedDir), path.join(nestedDir, 'child', 'deep', 'deep.gguf'));
    const emptyDir = path.join(root, 'only-empty');
    fs.mkdirSync(path.join(emptyDir, 'child'), { recursive: true });
    assert.equal(findModelFile(emptyDir), '');

    const manifestFile = path.join(root, 'manifest.json');
    const weightsFile = path.join(root, 'weights.gguf');
    fs.writeFileSync(manifestFile, '{}');
    fs.writeFileSync(weightsFile, 'GGUF');
    const model = {
      manifestFile, modelPath: weightsFile, model: 'm', kind: 'chat', binary: 'llama-server',
      pooling: 'cls', ctxSize: 512, extraArgs: 'not-an-array',
    };
    const fingerprint = modelFingerprint(model);
    assert.match(fingerprint.manifest, /^\d+(\.\d+)?:2$/);
    assert.match(fingerprint.weights, /^\d+(\.\d+)?:4$/);
    assert.deepEqual(fingerprint.extraArgs, []);
    assert.equal(sameFingerprint(fingerprint, modelFingerprint({ ...model, extraArgs: [] })), true);
    assert.equal(sameFingerprint(fingerprint, null), false);
    assert.equal(sameFingerprint(null, fingerprint), false);
    assert.equal(sameFingerprint(null, null), false);
    assert.equal(sameFingerprint({ a: 1 }, { a: 2 }), false);
    const missing = modelFingerprint({
      manifestFile: path.join(root, 'none.json'), modelPath: path.join(root, 'none.gguf'),
      model: 'm', kind: 'chat', binary: 'b', pooling: '', ctxSize: 1, extraArgs: [],
    });
    assert.equal(missing.manifest, '');
    assert.equal(missing.weights, '');
    const directory = modelFingerprint({
      manifestFile: root, modelPath: root, model: 'm', kind: 'chat', binary: 'b', pooling: '',
      ctxSize: 1, extraArgs: [],
    });
    assert.equal(directory.manifest, '');
    assert.equal(directory.weights, '');

    assert.equal(await isCurrentDshChildPid(0), false);
    assert.equal(await isCurrentDshChildPid(-5), false);
    assert.equal(await isCurrentDshChildPid(1.5), false);
    assert.equal(await isCurrentDshChildPid('1'), false);
  });
});

// ------------------------------------------------------- local-engine-runtime

test('local-engine-runtime stop and start handle missing engines and invalid models without spawning', async () => {
  await withTemp(async (root) => {
    await withDshHome(root, async () => {
      assert.deepEqual(await stopLocalEngine(''), { ok: true, stopped: false });
      assert.deepEqual(await stopLocalEngine('   '), { ok: true, stopped: false });
      assert.deepEqual(await stopLocalEngine('Embedding/never-started'), { ok: true, stopped: false });
      assert.equal(await stopAllLocalEngines(), 0);

      const invalid = await startLocalEngine({});
      assert.equal(invalid.ok, false);
      assert.match(invalid.error, /模型 id/);
      const missing = await startLocalEngine({ modelsRoot: root, modelId: 'Embedding/missing' });
      assert.equal(missing.ok, false);
      assert.match(missing.error, /模型目录不存在/);
      assert.deepEqual(await stopLocalEngine('Embedding/missing'), { ok: true, stopped: false });
    });
  });
});

test('local-engine-runtime reports a spawn failure, keeps the failed state and can stop it', async () => {
  await withTemp(async (root) => {
    await withDshHome(root, async () => {
      const modelId = 'Embedding/boom';
      const binary = `llama-server-cov-missing-${process.pid}`;
      writeModel(root, 'Embedding', 'boom', { manifest: { binary, startupTimeoutMs: 5000 } });
      const started = await startLocalEngine({ modelsRoot: root, modelId });
      assert.equal(started.ok, false);
      assert.ok(started.engine, 'the failed engine remains visible to the panel');
      assert.equal(started.engine.id, modelId);
      assert.equal(started.engine.ready, false);
      assert.equal(started.engine.starting, false);
      assert.match(started.error, /llama-server/);
      assert.match(started.error, new RegExp(binary));

      const again = await startLocalEngine({ modelsRoot: root, modelId });
      assert.equal(again.ok, false);
      assert.equal(again.engine.id, modelId);
      assert.match(again.error, /llama-server/);

      const stopped = await stopLocalEngine(modelId);
      assert.equal(stopped.ok, true);
      assert.equal(stopped.stopped, false);
      assert.equal(stopped.stale, false);
      assert.deepEqual(await stopLocalEngine(modelId), { ok: true, stopped: false });
      assert.equal(await stopAllLocalEngines(), 0);
    });
  });
});

test('local-engine-runtime shares an in-flight start and honours a cancellation before spawn', async () => {
  await withTemp(async (root) => {
    await withDshHome(root, async () => {
      const modelId = 'Embedding/inflight';
      writeModel(root, 'Embedding', 'inflight', {
        manifest: { binary: `llama-server-cov-${process.pid}`, startupTimeoutMs: 5000 },
      });
      const first = startLocalEngine({ modelsRoot: root, modelId });
      const second = startLocalEngine({ modelsRoot: root, modelId });
      const [left, right] = await Promise.all([first, second]);
      assert.equal(left.ok, false);
      assert.equal(right.ok, false);
      assert.equal(left, right, 'both callers resolve with the shared result object');
      assert.match(left.error, /llama-server/);
      assert.equal((await stopLocalEngine(modelId)).ok, true);

      const cancelId = 'Embedding/cancel';
      writeModel(root, 'Embedding', 'cancel', {
        manifest: { binary: `llama-server-cov-${process.pid}`, startupTimeoutMs: 5000 },
      });
      const pending = startLocalEngine({ modelsRoot: root, modelId: cancelId });
      const cancelled = await stopLocalEngine(cancelId, { cancelStart: true });
      assert.equal(cancelled.ok, true);
      assert.equal(cancelled.stopped, false);
      assert.equal(cancelled.cancelled, true);
      const result = await pending;
      assert.equal(result.ok, false);
      assert.equal(result.cancelled, true);
      assert.match(result.error, /启动已取消/);
      assert.deepEqual(await stopLocalEngine(cancelId), { ok: true, stopped: false });
    });
  });
});

// ----------------------------------------------------------- security-check

test('security-check ACL parser handles empty, malformed, inherited and mixed output', () => {
  const target = 'C:\\Users\\alice\\.dsh\\mcp-token';
  assert.equal(aclRestrictedFromIcacls(target, ''), null);
  assert.equal(aclRestrictedFromIcacls(target, 'no ACE lines here\r\n'), null);
  assert.equal(aclRestrictedFromIcacls(target, 'Everyone (F) without a colon\n'), null);
  assert.equal(aclRestrictedFromIcacls(target, 'lead:(F) trailing text\n'), false);
  assert.equal(aclRestrictedFromIcacls(target, `${target} DESKTOP\\alice:(F)\n`), true);
  assert.equal(aclRestrictedFromIcacls(target, `${target.toLowerCase()} DESKTOP\\alice:(F)\n`), true);
  assert.equal(aclRestrictedFromIcacls(target, `${target} NT AUTHORITY\\SYSTEM:(F)\n`), true);
  assert.equal(aclRestrictedFromIcacls(target, 'Everyone:(F)\n'), false);
  assert.equal(aclRestrictedFromIcacls(target, 'BUILTIN\\Users:(F)\n'), false);
  assert.equal(aclRestrictedFromIcacls(target, 'S-1-5-11:(F)\n'), false);
  assert.equal(aclRestrictedFromIcacls(target, 'S-1-1-0:(F)\n'), false);
  assert.equal(aclRestrictedFromIcacls(target, `${target} Everyone:(I)(F)\n`), false);
  assert.equal(aclRestrictedFromIcacls(target,
    `${target} Everyone:(F)\n${target} DESKTOP\\alice:(F)\n`), false);
  assert.equal(aclRestrictedFromIcacls(target,
    `${target} DESKTOP\\alice:(F)\n${target} BUILTIN\\Administrators:(F)\n`), true);
});

test('security-check reports missing schema, backups and malformed schema versions', async () => {
  await withTemp(async (root) => {
    const initial = runSecurityCheck({ root, config: {}, registryDir: '' });
    assert.equal(initial.ok, true);
    const initialSchema = initial.checks.find((check) => check.id === 'schema-version');
    assert.ok(initialSchema);
    assert.equal(initialSchema.ok, true);
    assert.match(initialSchema.detail, /尚未初始化/);
    const noBackups = initial.checks.find((check) => check.id === 'backups');
    assert.ok(noBackups);
    assert.match(noBackups.detail, /没有迁移备份/);
    assert.equal(initial.checks.some((check) => check.id === 'root-acl') || process.platform !== 'win32', true);

    const schemaFile = path.join(root, 'schema.json');
    fs.writeFileSync(schemaFile, '{not json');
    let bad = runSecurityCheck({ root, config: {}, registryDir: '' });
    let schema = bad.checks.find((check) => check.id === 'schema-version');
    assert.equal(bad.ok, false);
    assert.equal(schema.ok, false);
    assert.match(schema.detail, /无法解析|缺少/);

    fs.writeFileSync(schemaFile, JSON.stringify({ schema_version: 'not-a-number' }));
    bad = runSecurityCheck({ root, config: {}, registryDir: '' });
    schema = bad.checks.find((check) => check.id === 'schema-version');
    assert.equal(schema.ok, false);

    fs.writeFileSync(schemaFile, JSON.stringify({ schema_version: SCHEMA_VERSION + 1 }));
    bad = runSecurityCheck({ root, config: {}, registryDir: '' });
    schema = bad.checks.find((check) => check.id === 'schema-version');
    assert.equal(schema.ok, false);
    assert.match(schema.detail, /schema_version=/);

    fs.writeFileSync(schemaFile, JSON.stringify({ schema_version: SCHEMA_VERSION }));
    const current = runSecurityCheck({ root, config: {}, registryDir: '' });
    schema = current.checks.find((check) => check.id === 'schema-version');
    assert.equal(schema.ok, true);
    assert.equal(current.ok, true);

    const backups = path.join(root, 'backups');
    fs.mkdirSync(backups);
    fs.writeFileSync(path.join(backups, 'schema-v1.json'), '{}');
    fs.writeFileSync(path.join(backups, 'unrelated.txt'), 'x');
    const withBackup = runSecurityCheck({ root, config: {}, registryDir: '' });
    const backupCheck = withBackup.checks.find((check) => check.id === 'backups');
    assert.equal(backupCheck.ok, true);
    assert.match(backupCheck.detail, /迁移备份 1 份/);
  });
});

test('security-check covers MCP tokens, audit permissions, defaults and missing roots', async () => {
  await withTemp(async (root) => {
    const missingRoot = path.join(root, 'not-created');
    let report = runSecurityCheck({
      root: missingRoot,
      config: { mcpEnabled: true, capabilityMcp: true, mcpToken: '   ' },
      registryDir: '',
    });
    assert.equal(report.checks.find((check) => check.id === 'root-mode').ok, true);
    assert.match(report.checks.find((check) => check.id === 'root-mode').detail, /尚未创建/);
    assert.equal(report.checks.some((check) => check.id === 'root-acl'), false);
    assert.equal(report.checks.find((check) => check.id === 'mcp-token').ok, false);
    assert.equal(report.checks.some((check) => check.id === 'mcp-token-mode'), false);

    const registry = path.join(root, 'registry');
    fs.mkdirSync(registry);
    report = runSecurityCheck({
      root: missingRoot,
      config: { mcpEnabled: true, capabilityMcp: true },
      registryDir: registry,
    });
    assert.equal(report.checks.find((check) => check.id === 'mcp-token').ok, false);
    assert.equal(report.checks.some((check) => check.id === 'mcp-token-mode'), false);
    assert.equal(report.checks.some((check) => check.id === 'audit-mode'), false);

    const tokenFile = path.join(registry, 'mcp-token');
    const auditFile = path.join(registry, 'audit.jsonl');
    fs.writeFileSync(tokenFile, 'token\n');
    fs.writeFileSync(auditFile, '{}\n');
    if (process.platform !== 'win32') {
      fs.chmodSync(tokenFile, 0o600);
      fs.chmodSync(auditFile, 0o600);
    }
    report = runSecurityCheck({
      root: missingRoot,
      config: { mcpEnabled: true, capabilityMcp: true },
      registryDir: registry,
    });
    assert.equal(report.checks.find((check) => check.id === 'mcp-token').ok, true);
    const tokenMode = report.checks.find((check) => check.id === 'mcp-token-mode');
    assert.ok(tokenMode);
    if (process.platform !== 'win32') assert.equal(tokenMode.ok, true);
    const auditMode = report.checks.find((check) => check.id === 'audit-mode');
    assert.ok(auditMode);
    assert.equal(auditMode.ok, true);

    const noMcp = runSecurityCheck({ root: missingRoot, config: {}, registryDir: registry });
    assert.equal(noMcp.checks.find((check) => check.id === 'mcp-disabled').ok, true);
    assert.ok(noMcp.checks.find((check) => check.id === 'audit-mode'));

    const configured = runSecurityCheck({
      root: '',
      config: { mcpEnabled: true, capabilityMcp: true, mcpToken: ' configured ' },
      registryDir: '',
    });
    assert.equal(configured.ok, true);
    assert.equal(configured.checks.find((check) => check.id === 'mcp-token').ok, true);
    assert.match(configured.checks.find((check) => check.id === 'mcp-token').detail, /使用配置的 MCP 令牌/);
    assert.deepEqual(configured.checks.map((check) => check.id), ['mcp-token']);

    const ungranted = runSecurityCheck({ config: { mcpEnabled: true } });
    assert.equal(ungranted.ok, false);
    assert.equal(ungranted.checks.length, 1);
    assert.equal(ungranted.checks[0].id, 'mcp-capability');

    const defaults = runSecurityCheck();
    assert.equal(defaults.ok, true);
    assert.deepEqual(defaults.checks.map((check) => check.id), ['mcp-disabled']);
    assert.match(defaults.checkedAt, /^\d{4}-\d{2}-\d{2}T/);
  });
});
