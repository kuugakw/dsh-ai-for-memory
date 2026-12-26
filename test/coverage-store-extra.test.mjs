import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { MemoryStore } from '../lib/store.js';
import { hash8 } from '../lib/util.js';
import { MAX_GRAPH_CONCEPTS, MAX_GRAPH_RELATIONS } from '../lib/knowledge-graph.js';
import {
  __hotDataCacheStats, compareSnapshots, copyFilePreserving, estimateHotBytes, fileDigest,
  FILE_DIGEST_LIMIT_BYTES, isPlainFileId, moveFilePreserving, nextCreationTick,
  refreshLiveStores, registerLiveStore, snapshotCreatedAt, unregisterLiveStore,
} from '../lib/store-core.js';
import { tempRoot } from './helpers.mjs';

const DAY = 86400000;
const OLD = new Date(Date.now() - 10 * DAY);

/** Backdate a file or directory mtime so an age-retention sweep can see it. */
function age(target, when = OLD) {
  fs.utimesSync(target, when, when);
}

test('a corrupt relation graph is an error, not an empty graph to overwrite', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    assert.deepEqual(store.graphData(), { version: 1, updated_at: '', concepts: [], relations: [] });
    assert.deepEqual(store.relationStats(), { concepts: 0, relations: 0, unverified: 0 });
    assert.deepEqual(store.graphSnapshot(null).relations, []);
    assert.equal(store.resolveConcept(''), null);
    assert.equal(store.resolveConcept('missing'), null);

    fs.writeFileSync(store.graphFile(), '{"concepts": [', 'utf8');
    assert.throws(() => store.graphData(), /关系图文件无法读取或已损坏/);
    assert.throws(() => store.upsertConcept({ name: '不应覆盖' }), /关系图文件无法读取或已损坏/);
    assert.throws(() => store.relate({ from: 'concept:a', to: 'concept:b' }), /关系图文件无法读取或已损坏/);
    assert.equal(fs.readFileSync(store.graphFile(), 'utf8'), '{"concepts": [');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('relation concepts, edges, labels, verification and lookups cover lifecycle branches', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();

    // ---- concepts -------------------------------------------------------
    assert.throws(() => store.upsertConcept({}), /concept 需要 name/);
    const alpha = store.upsertConcept({
      name: '  Alpha  ', aliases: ['A', 'A', ''], description: 'first',
    });
    assert.equal(alpha.created, true);
    assert.equal(alpha.concept.name, 'Alpha');
    assert.deepEqual(alpha.concept.aliases, ['A']);
    const updated = store.upsertConcept({
      concept_id: alpha.concept.id, name: 'Alpha Two', aliases: ['B'], description: 'second',
    });
    assert.equal(updated.created, false);
    assert.equal(updated.concept.name, 'Alpha Two');
    assert.deepEqual(updated.concept.aliases, ['B']);
    assert.equal(updated.concept.description, 'second');
    // An id-only update keeps the existing name and description.
    const idOnly = store.upsertConcept({ concept_id: alpha.concept.id });
    assert.equal(idOnly.concept.name, 'Alpha Two');
    assert.equal(idOnly.concept.description, 'second');
    // A caller-chosen id without a name falls back to the id as the name.
    const custom = store.upsertConcept({ id: 'custom-concept' });
    assert.equal(custom.created, true);
    assert.equal(custom.concept.name, 'custom-concept');
    // An id collision on the generated hash picks the disambiguated id.
    const collided = `c_${hash8('collision')}`;
    const raw = JSON.parse(fs.readFileSync(store.graphFile(), 'utf8'));
    raw.concepts.push({ id: collided, name: 'unrelated owner' });
    fs.writeFileSync(store.graphFile(), JSON.stringify(raw), 'utf8');
    const resolved = store.upsertConcept({ name: 'Collision' });
    assert.equal(resolved.created, true);
    assert.notEqual(resolved.concept.id, collided);
    assert.equal(resolved.concept.name, 'Collision');

    // ---- documents and edges -------------------------------------------
    store.remember({
      doc_id: 'k_alpha', text: 'Alpha document 正文', category: 'project_facts', tags: ['alpha'],
    });
    store.remember({
      doc_id: 'amb-1', text: 'zebra quantum ledger', category: 'project_facts', tags: ['shared-tag'],
    });
    store.remember({
      doc_id: 'amb-2', text: 'violin mountain telescope', category: 'project_facts', tags: ['shared-tag'],
    });
    assert.throws(() => store.relate({
      from: 'concept:Alpha Two', to: 'concept:Beta', type: 'not-a-type',
    }), /未知关系类型/);
    assert.throws(() => store.relate({ from: '   ', to: 'concept:Beta' }), /关系端点不能为空/);
    assert.throws(() => store.relate({ from: 'concept:', to: 'concept:Beta' }), /概念名不能为空/);
    assert.throws(() => store.relate({
      from: 'concept:Missing', to: 'concept:Beta', create_concept: false,
    }), /未找到概念/);
    assert.throws(() => store.relate({ from: 'nowhere', to: 'concept:Beta' }), /未找到知识或概念/);
    assert.throws(() => store.relate({
      from: 'concept:Alpha Two', to: 'concept:Alpha Two',
    }), /关系两端不能是同一个节点/);

    const first = store.relate({
      from: 'concept:Alpha Two', to: 'concept:Beta', type: 'related_to',
      evidence: ['e1', 'e1', ' '], weight: 0.6,
    });
    assert.equal(first.created, true);
    assert.equal(first.from_label, '概念：Alpha Two');
    assert.match(first.to_label, /概念：Beta/);
    assert.deepEqual(first.relation.evidence, ['e1']);
    assert.equal(first.relation.source, 'manual');
    // Reverse endpoints of a symmetric relation merge into the same edge; a
    // verified flag is sticky and a later explicit source replaces the old one.
    const betaRef = first.relation.from === 'concept:Alpha Two'
      ? first.relation.to : first.relation.from;
    const merged = store.relate({
      from: betaRef, to: 'concept:Alpha Two', type: 'related_to',
      evidence: Array.from({ length: 25 }, (_, index) => `ev${index}`),
      weight: 0.9, verified: true, source: 'review',
    });
    assert.equal(merged.created, false);
    assert.equal(merged.relation.id, first.relation.id);
    assert.equal(merged.relation.verified, true);
    assert.equal(merged.relation.source, 'review');
    assert.equal(merged.relation.evidence.length, 20);
    assert.equal(merged.relation.weight, 0.9);
    const remerged = store.relate({
      from: 'concept:Alpha Two', to: 'concept:Beta', type: 'related_to',
    });
    assert.equal(remerged.created, false);
    assert.equal(remerged.relation.verified, true, 'verification is sticky');
    assert.equal(remerged.relation.weight, 0.9, 'omitted weight keeps the stored value');

    // A single string evidence is accepted; concept creation through relate works.
    const part = store.relate({
      from: 'concept:Gamma', to: 'concept:Beta', type: 'part_of', evidence: 'single-evidence',
    });
    assert.equal(part.created, true);
    assert.deepEqual(part.relation.evidence, ['single-evidence']);
    assert.ok(part.to_label);
    // Auto-creating a concept through relate also disambiguates a colliding id.
    const ghostId = `c_${hash8('ghost')}`;
    const graphNow = JSON.parse(fs.readFileSync(store.graphFile(), 'utf8'));
    graphNow.concepts.push({ id: ghostId, name: 'different owner' });
    fs.writeFileSync(store.graphFile(), JSON.stringify(graphNow), 'utf8');
    const ghost = store.relate({ from: 'concept:ghost', to: 'concept:Beta', type: 'part_of' });
    assert.equal(ghost.created, true);
    assert.notEqual(ghost.relation.from, `concept:${ghostId}`);
    assert.equal(ghost.relation.from, `concept:${store.resolveConcept('ghost').id}`);
    // Document ids resolve with and without the `doc:` prefix.
    const viaBare = store.relate({ from: 'k_alpha', to: 'concept:Alpha Two', type: 'part_of' });
    assert.match(viaBare.from_label, /k_alpha/);
    const viaPrefix = store.relate({ from: 'doc:k_alpha', to: 'concept:Beta', type: 'depends_on' });
    assert.match(viaPrefix.from_label, /k_alpha/);

    // ---- graph views ----------------------------------------------------
    const snapshot = store.graphSnapshot('');
    assert.ok(snapshot.relations.length >= 3);
    assert.ok(snapshot.relations.every((row) => typeof row.from_label === 'string' && row.from_label !== ''));
    assert.ok(snapshot.stats.concepts >= 3);
    const filtered = store.graphSnapshot('project_facts');
    assert.ok(filtered.relations.some((row) => row.from === 'doc:k_alpha'));
    assert.equal(store.graphSnapshot('no-such-category').relations.length, 0);
    assert.equal(store.resolveConcept('Alpha Two')?.id, alpha.concept.id);
    assert.equal(store.resolveConcept(alpha.concept.id)?.name, 'Alpha Two');
    assert.equal(store.resolveConcept('Alpha Two', { category: 'no-such-category' }), null);

    // ---- relation lookups ----------------------------------------------
    assert.equal(store.removeRelation('').ok, false);
    assert.equal(store.removeRelation('missing-relation').ok, false);
    assert.equal(store.verifyRelation('missing-relation').ok, false);
    const unverified = store.verifyRelation(first.relation.id, false);
    assert.equal(unverified.ok, true);
    assert.equal(unverified.relation.verified, false);
    const verified = store.verifyRelation(first.relation.id, true);
    assert.equal(verified.relation.verified, true);
    assert.equal(store.relationStats().unverified > 0, true);

    // relatedDocs: empty seeds, unknown ids, ambiguous prefixes and concept seeds.
    assert.equal(store.relatedDocs({}).ok, false);
    assert.equal(store.relatedDocs({ seeds: ['not-a-ref'] }).ok, false);
    assert.match(store.relatedDocs({ doc_id: 'missing-doc' }).error, /未找到知识/);
    assert.match(store.relatedDocs({ doc_id: 'amb' }).error, /命中 2 篇/);
    assert.match(store.relatedDocs({ concept: 'no-such-concept' }).error, /未找到概念/);
    assert.equal(store.relatedDocs({ doc_id: 'k_alpha' }).ok, true);
    assert.equal(store.relatedDocs({ doc_id: 'amb-1' }).ok, true);
    assert.equal(store.relatedDocs({ seeds: ['doc:k_alpha'] }).ok, true);
    assert.equal(store.relatedDocs({ concept: 'Alpha Two' }).ok, true);
    assert.equal(store.relatedDocs({ seeds: ['doc:k_alpha'], category: 'no-such-category' }).ok, false);
    assert.equal(store.relatedDocs({ doc_id: 'k_alpha', category: 'project_facts' }).ok, true);
    const related = store.relatedDocs({ doc_id: 'k_alpha', include_auto: false });
    assert.ok(related.hits.length + related.concepts.length >= 1);

    // removeConcept: missing values are reported, success removes incident edges.
    assert.equal(store.removeConcept('').ok, false);
    assert.equal(store.removeConcept('no-such-concept').ok, false);
    const before = store.relationStats().relations;
    const removed = store.removeConcept('Gamma');
    assert.equal(removed.ok, true);
    assert.ok(removed.removed_relations >= 1);
    assert.ok(store.relationStats().relations < before);
    assert.equal(store.resolveConcept('Gamma'), null);
    const removedEdge = store.removeRelation(viaPrefix.relation.id);
    assert.equal(removedEdge.ok, true);
    assert.equal(removedEdge.removed.id, viaPrefix.relation.id);

    // Removing a document prunes its incident edges through the graph hook.
    const docEdges = store.graphData().relations.filter((row) => row.from === 'doc:k_alpha' || row.to === 'doc:k_alpha');
    assert.ok(docEdges.length >= 1);
    assert.equal(store.forgetKnowledge('k_alpha').deleted, true);
    assert.equal(store.graphData().relations.some((row) => row.from === 'doc:k_alpha' || row.to === 'doc:k_alpha'), false);
    // A ref that no longer has edges (and an invalid ref) are both no-ops.
    assert.equal(store._pruneGraphNodeLocked('doc:k_alpha'), 0);
    assert.equal(store._pruneGraphNodeLocked('not-a-ref'), 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('relation limits stop concept and relation creation without corrupting the graph', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    const concepts = Array.from({ length: MAX_GRAPH_CONCEPTS }, (_, index) => ({
      id: `c${index}`, name: `概念${index}`,
    }));
    const relations = Array.from({ length: MAX_GRAPH_RELATIONS }, (_, index) => ({
      id: `r${index}`, relation_id: `r${index}`, from: 'concept:c0', to: 'concept:c1',
      type: 'related_to', weight: 0.5,
    }));
    fs.writeFileSync(store.graphFile(), JSON.stringify({ version: 1, concepts, relations }), 'utf8');
    assert.throws(() => store.upsertConcept({ name: '新概念' }), /关系图概念超过上限/);
    assert.throws(() => store.relate({
      from: 'concept:新概念', to: 'concept:c0',
    }), /关系图概念超过上限/);
    assert.throws(() => store.relate({
      from: 'concept:c0', to: 'concept:c1', type: 'part_of',
    }), /关系图关系超过上限/);
    const after = store.graphData();
    assert.equal(after.concepts.length, MAX_GRAPH_CONCEPTS);
    assert.equal(after.relations.length, MAX_GRAPH_RELATIONS);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot input validation and malformed snapshot files', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root, { maxSnapshotBytes: 40 }).init();
    assert.throws(() => store.snapshot({}), /name 必须为非空字符串/);
    assert.throws(() => store.snapshot({ name: '   ' }), /name 必须为非空字符串/);
    assert.throws(() => store.snapshot({ name: 'x', state: [] }), /state 必须为对象/);
    assert.throws(() => store.snapshot({ name: 'x', state: 'text' }), /state 必须为对象/);
    assert.throws(() => store.snapshot({ name: 'x', state: { big: 'x'.repeat(100) } }), /state 过大/);
    assert.equal(store.loadSnapshot(''), null);
    assert.equal(store.loadSnapshot('   '), null);
    assert.equal(store.loadSnapshot(null), null);
    assert.equal(store.loadSnapshot(7), null);

    fs.writeFileSync(path.join(store.snapshotDir, 'broken.json'), '{', 'utf8');
    fs.writeFileSync(path.join(store.snapshotDir, 'nothing.json'), 'null', 'utf8');
    fs.writeFileSync(path.join(store.snapshotDir, 'minimal.json'), JSON.stringify({ state: { a: 1 } }), 'utf8');
    fs.writeFileSync(path.join(store.snapshotDir, 'empty.json'),
      JSON.stringify({ snapshot_id: 'empty', name: 'Empty' }), 'utf8');
    const rows = store.listSnapshots();
    assert.equal(rows.length, 2);
    const minimal = rows.find((row) => row.snapshot_id === 'minimal');
    assert.deepEqual(minimal, {
      snapshot_id: 'minimal', name: '', timestamp: '', state_size: JSON.stringify({ a: 1 }).length,
    });
    assert.deepEqual(store.restoreSnapshot('minimal'), { a: 1 });
    assert.equal(rows.find((row) => row.snapshot_id === 'empty').state_size, 2);
    assert.equal(store.loadSnapshot('missing'), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot lookup by name and prefix, and removal refuses unsafe ids', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    const first = {
      snapshot_id: 'snapshot-prefix-aaa', name: 'named',
      timestamp: '2026-01-01T00:00:00.000Z', state: { v: 1 },
    };
    const second = {
      snapshot_id: 'snapshot-prefix-bbb', name: 'named',
      timestamp: '2026-01-02T00:00:00.000Z', state: { v: 2 },
    };
    fs.writeFileSync(path.join(store.snapshotDir, `${first.snapshot_id}.json`), JSON.stringify(first), 'utf8');
    fs.writeFileSync(path.join(store.snapshotDir, `${second.snapshot_id}.json`), JSON.stringify(second), 'utf8');
    assert.deepEqual(store.restoreSnapshot('named'), { v: 2 });
    assert.deepEqual(store.restoreSnapshot('snapshot-prefix-a'), { v: 1 });
    assert.equal(store.loadSnapshot('snapshot-prefix-zzz'), null);

    fs.writeFileSync(path.join(store.snapshotDir, 'crafted.json'),
      JSON.stringify({ snapshot_id: '../escape', name: 'crafted', state: {} }), 'utf8');
    assert.equal(store.removeSnapshot('crafted'), false);
    fs.writeFileSync(path.join(store.snapshotDir, 'ghost.json'),
      JSON.stringify({ snapshot_id: 'ghost-real', name: 'ghost', state: {} }), 'utf8');
    assert.equal(store.removeSnapshot('ghost'), false);
    assert.equal(store.removeSnapshot('named'), true);
    assert.deepEqual(store.restoreSnapshot('named'), { v: 1 });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('archive backfill, forced categories and materialization edge cases', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root, { autoArchive: false }).init();
    assert.throws(() => store.stage({ content: '   ' }), /content 必须为非空字符串/);
    assert.throws(() => store.stage({ content: 'x', kind: 'nope' }), /kind 必须是/);
    assert.throws(() => store.stage({ content: 'x', risk: 'critical' }), /risk 必须是/);
    assert.throws(() => store.stage({ content: 'x', verify: 'maybe' }), /verify 必须是/);

    const first = store.stage({ content: 'first backfill', kind: 'action', source: 'unit' });
    assert.equal(first.archived, false);
    assert.equal(store.archivedCount(), 0);
    const stats = store.archive();
    assert.equal(stats.archived, 1);
    assert.equal(stats.failed, 0);
    assert.deepEqual(stats.categories, ['action_logs']);
    assert.equal(store.archivedCount(), 1);
    const again = store.archive();
    assert.equal(again.archived, 0);
    assert.equal(again.skipped, 1);
    assert.equal(store.archiveEntries('action_logs')[0].content, 'first backfill');
    assert.throws(() => store.archive({ category: 'bogus' }), /category 必须是/);
    assert.throws(() => store.categoryFile('bogus'), /未知归档分类/);
    assert.deepEqual(store.archiveEntries('ui_facts'), []);
    assert.equal(store._archiveIdsFor('ui_facts').size, 0);

    // Forced routing moves the kind-based copy instead of tagging it twice.
    const moved = store.archive({ category: 'ui_maps' });
    assert.equal(moved.reclassified, 1);
    assert.equal(store.archivedCount('ui_maps'), 1);
    assert.equal(store.archivedCount('action_logs'), 0);
    assert.equal(store.archivedCount(), 1);
    // Re-running the same routing skips the row already in its target file.
    const same = store.archive({ category: 'ui_maps' });
    assert.equal(same.archived, 0);
    assert.equal(same.skipped, 1);
    // A freshly staged record not yet in any archive file takes the reclassify path.
    const late = store.stage({ content: 'late staged record', kind: 'error' });
    const flat = store.archive({ category: 'ui_maps' });
    assert.equal(flat.archived, 1);
    assert.equal(store.archivedCount('ui_maps'), 2);
    assert.equal(store.archiveEntries('ui_maps').some((row) => row.content === late.content), true);

    // Direct materialization handles missing ids, unknown categories and repeats.
    assert.equal(store._materializeArchive({}, 'action_logs'), null);
    const record = store.stage({ content: 'direct materialization', kind: 'decision' });
    assert.equal(store._materializeArchive({ ...record, dedup_id: 'manual-cat' }, 'bogus'), 'decisions_reasoning');
    assert.equal(store._materializeArchive({ ...record, dedup_id: 'manual-cat' }, 'bogus'), null);
    assert.equal(store._materializeArchive({ ...record, dedup_id: 'manual-kind' }), 'decisions_reasoning');
    assert.equal(store._materializeArchive({ ...record, dedup_id: 'manual-known' }, 'ui_facts'), 'ui_facts');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('archive reports malformed staged rows and reclassifies an archived row after staging is gone', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root, { autoArchive: false }).init();
    fs.writeFileSync(path.join(store.stagingDir, 'staging_manual.jsonl'), [
      JSON.stringify({ kind: 'action', content: 'missing dedup id' }),
      JSON.stringify({ dedup_id: 'valid-1', kind: 'action', content: 'good row' }),
    ].join('\n') + '\n', 'utf8');
    const stats = store.archive();
    assert.equal(stats.failed, 1);
    assert.equal(stats.archived, 1);
    assert.equal(store.archivedCount('action_logs'), 1);
    // A row without a dedup id is also reported on the reclassify path.
    const beforeFailures = store.archive({ category: 'ui_maps' }).failed;
    assert.equal(beforeFailures, 1);
    fs.rmSync(store.stagingDir + path.sep + 'staging_manual.jsonl', { force: true });
    store._invalidateStaging();
    const filtered = store.archive({ categories: { 'valid-1': 'action_logs' } });
    assert.equal(filtered.archived, 1);
    assert.equal(filtered.reclassified, 1);
    assert.equal(store.archivedCount('ui_maps'), 0);
    assert.equal(store.archivedCount('action_logs'), 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('auto archive failures are persisted for the health view and cleared by a backfill', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    assert.deepEqual(store.archiveHealth(), { ok: true });
    const original = store._materializeArchive;
    store._materializeArchive = () => { throw new Error('disk unavailable'); };
    const record = store.stage({ content: 'archive fails' });
    assert.equal(record.archived, false);
    assert.equal(store.archiveHealth().ok, false);
    assert.match(store.archiveHealth().error, /disk unavailable/);
    assert.equal(fs.existsSync(store.archiveStatusFile), true);
    store._materializeArchive = original;

    // A fresh instance reads the persisted failure from disk.
    assert.equal(new MemoryStore(root).archiveHealth().ok, false);
    fs.writeFileSync(store.archiveStatusFile,
      JSON.stringify({ ok: false, at: 7, error: 9 }), 'utf8');
    assert.deepEqual(new MemoryStore(root).archiveHealth(), {
      ok: false, at: '', error: '归档写入失败',
    });
    // archive() backfills the missing row and clears the failure marker.
    const stats = store.archive();
    assert.equal(stats.archived, 1);
    assert.equal(store.archiveHealth().ok, true);
    assert.equal(fs.existsSync(store.archiveStatusFile), false);
    assert.deepEqual(new MemoryStore(root).archiveHealth(), { ok: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('archive totals dedupe ids across categories and tolerate malformed rows', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    fs.writeFileSync(path.join(store.archiveDir, 'action_logs.jsonl'), [
      JSON.stringify({ type: 'START_MARKER' }),
      JSON.stringify({ type: 'ARCHIVE_ENTRY', dedup_id: 'dup-1', content: 'a' }),
      JSON.stringify({ type: 'ARCHIVE_ENTRY', content: 'no id' }),
    ].join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(store.archiveDir, 'ui_maps.jsonl'),
      JSON.stringify({ type: 'ARCHIVE_ENTRY', dedup_id: 'dup-1', content: 'a' }) + '\n', 'utf8');
    assert.equal(store.archivedCount(), 2);
    assert.equal(store.archivedCount('action_logs'), 2);
    assert.equal(store.archivedCount('ui_maps'), 1);
    assert.deepEqual(store.archiveStats(), { action_logs: 2, ui_maps: 1 });
    // The second call hits the warm per-category id cache.
    assert.equal(store._archiveIdsFor('ui_maps').has('dup-1'), true);
    assert.equal(store._archiveIdsFor('ui_maps').size, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('retention sweeps handle invalid windows, backups, empty staging and malformed decisions', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    assert.equal(store.pruneStaging(0), 0);
    assert.equal(store.pruneStaging(-1), 0);
    assert.equal(store.pruneStaging(NaN), 0);
    assert.equal(store.pruneContexts(0), 0);
    assert.equal(store.pruneDecisions(0), 0);
    assert.deepEqual(store.pruneBackups(0), []);
    assert.deepEqual(store.pruneBackups(NaN), []);
    // No backups directory yet: the read is an empty list, not an error.
    assert.deepEqual(store.pruneBackups(1), []);
    const backups = path.join(root, 'backups');
    fs.mkdirSync(backups, { recursive: true });
    const oldBackup = path.join(backups, 'schema-v1-old');
    const newBackup = path.join(backups, 'schema-v1-new');
    const otherDir = path.join(backups, 'not-a-backup');
    for (const dir of [oldBackup, newBackup, otherDir]) fs.mkdirSync(dir);
    age(oldBackup);
    age(otherDir);
    assert.deepEqual(store.pruneBackups(1), ['schema-v1-old']);
    assert.equal(fs.existsSync(oldBackup), false);
    assert.equal(fs.existsSync(newBackup), true);
    assert.equal(fs.existsSync(otherDir), true);
    assert.deepEqual(store.pruneBackups(1), []);

    // An empty old staging file is left alone.
    const emptyStaging = path.join(store.stagingDir, 'staging_empty.jsonl');
    fs.writeFileSync(emptyStaging, '\n', 'utf8');
    age(emptyStaging);
    assert.equal(store.pruneStaging(1), 0);
    assert.equal(fs.existsSync(emptyStaging), true);
    // An unknown archive file must not mark its ids as archived.
    fs.writeFileSync(path.join(store.archiveDir, 'unknown.jsonl'),
      JSON.stringify({ type: 'ARCHIVE_ENTRY', dedup_id: 'unknown-id' }) + '\n', 'utf8');
    const unarchived = path.join(store.stagingDir, 'staging_unknown.jsonl');
    fs.writeFileSync(unarchived, JSON.stringify({ dedup_id: 'unknown-id', content: 'x' }) + '\n', 'utf8');
    age(unarchived);
    assert.equal(store.pruneStaging(1), 0);
    assert.equal(fs.existsSync(unarchived), true);
    // A recent staging file is also retained.
    store.stage({ content: 'recent staged record' });
    assert.equal(store.pruneStaging(1), 0);

    const decisions = store.decisionDir;
    const oldReview = path.join(decisions, 'decision_old.json');
    const oldAutoOrigin = path.join(decisions, 'old-auto-origin.json');
    const oldAutoName = path.join(decisions, 'decision_auto_legacy.json');
    const recentReview = path.join(decisions, 'recent.json');
    fs.writeFileSync(oldReview, JSON.stringify({ origin: 'review', outcome: 'allow', decision_id: 'decision_old' }), 'utf8');
    fs.writeFileSync(oldAutoOrigin, JSON.stringify({ origin: 'auto', outcome: 'allow', decision_id: 'auto-origin' }), 'utf8');
    fs.writeFileSync(oldAutoName, JSON.stringify({ outcome: 'allow' }), 'utf8');
    fs.writeFileSync(recentReview, JSON.stringify({ origin: 'review', outcome: 'allow', decision_id: 'recent' }), 'utf8');
    for (const file of [oldReview, oldAutoOrigin, oldAutoName]) age(file);
    assert.equal(store.pruneDecisions(1), 1);
    assert.equal(fs.existsSync(oldReview), false);
    assert.equal(fs.existsSync(oldAutoOrigin), true);
    assert.equal(fs.existsSync(oldAutoName), true);
    assert.equal(fs.existsSync(recentReview), true);
    assert.deepEqual(Object.keys(store.pruneRetention()).sort(),
      ['autoDecisions', 'backups', 'contexts', 'decisions', 'staging']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('auto-decision retention caps by mtime and removes only aged auto records', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    assert.equal(store.pruneAutoDecisions(0, 10), 0);
    const make = (name, when, body = { origin: 'auto', outcome: 'allow' }) => {
      const file = path.join(store.decisionDir, name);
      fs.writeFileSync(file, JSON.stringify(body), 'utf8');
      age(file, when);
      return file;
    };
    const oldest = make('decision_auto_a.json', new Date(Date.now() - 4 * DAY));
    const middle = make('decision_auto_b.json', new Date(Date.now() - 3 * DAY));
    const newest = make('decision_auto_c.json', new Date(Date.now() - 2 * DAY));
    const review = make('decision_review.json', new Date(Date.now() - 4 * DAY), {
      origin: 'review', outcome: 'allow', decision_id: 'decision_review',
    });
    // days=0 means "no age window"; the hard cap still removes the oldest.
    assert.equal(store.pruneAutoDecisions(0, 2), 1);
    assert.equal(fs.existsSync(oldest), false);
    assert.equal(fs.existsSync(middle), true);
    assert.equal(fs.existsSync(newest), true);
    assert.equal(fs.existsSync(review), true, 'review decisions have their own retention');
    // A finite window removes the remaining aged auto records.
    assert.equal(store.pruneAutoDecisions(1, 10), 2);
    assert.equal(fs.existsSync(middle), false);
    assert.equal(fs.existsSync(newest), false);
    assert.equal(fs.existsSync(review), true);
    assert.equal(store.pruneAutoDecisions(NaN, 10), 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('decision stats and rows skip corrupt files and records without a usable id', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    fs.writeFileSync(path.join(store.decisionDir, 'corrupt.json'), '{', 'utf8');
    // Numeric outcome and numeric decision_id must both be ignored.
    fs.writeFileSync(path.join(store.decisionDir, 'wrong.json'),
      JSON.stringify({ decision_id: 42, decision: 'x', outcome: 7 }), 'utf8');
    const saved = store.recordDecision({
      decision_id: 'decision_ok', decision: 'ship it', outcome: 'approve',
      risk_level: 'low', approved: true, reviewed: true, irreversible: false,
      recoverable_via: '', thesis: 't', antithesis: 'a', reason: 'r',
    });
    assert.match(saved.file, /decisions/);
    store.recordDecision({
      decision_id: 'decision_auto_unit', decision: 'auto', outcome: 'allow', origin: 'auto',
    });
    const stats = store.decisionStats();
    assert.equal(stats.total, 2);
    assert.equal(stats.byOutcome.approve, 1);
    assert.equal(stats.byOutcome.allow, 1);
    assert.equal(stats.byOrigin.review, 1);
    assert.equal(stats.byOrigin.auto, 1);
    const rows = store.decisionRecords();
    assert.deepEqual(rows.map((row) => row.decision_id), ['decision_ok']);
    assert.equal(rows[0].origin, 'review');
    const all = store.decisionRecords(10, { includeAuto: true });
    assert.equal(all.length, 2);
    const auto = store.decisionRecords(10, { onlyAuto: true });
    assert.deepEqual(auto.map((row) => row.decision_id), ['decision_auto_unit']);
    assert.equal(auto[0].origin, 'auto');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('context prefix note, task state and work state normalize malformed persisted shapes', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    assert.equal(store.loadPrefixNote(), null);
    assert.equal(store.loadTaskState(), null);
    assert.equal(store.loadWorkState(), null);

    const note = store.savePrefixNote({ text: '  brief text  ', anchor: 'anchor-1' });
    assert.equal(note.text, 'brief text');
    assert.equal(note.anchor, 'anchor-1');
    assert.deepEqual(store.loadPrefixNote(), note);
    fs.writeFileSync(store.prefixNoteFile(), JSON.stringify({ text: '   ' }), 'utf8');
    assert.equal(store.loadPrefixNote(), null);
    fs.writeFileSync(store.prefixNoteFile(), '{', 'utf8');
    assert.equal(store.loadPrefixNote(), null);
    fs.writeFileSync(store.prefixNoteFile(), JSON.stringify({ text: 'x' }), 'utf8');
    assert.deepEqual(store.loadPrefixNote(), { text: 'x', anchor: '', saved_at: '' });
    const blankNote = store.savePrefixNote(null);
    assert.equal(blankNote.text, '');
    assert.equal(blankNote.anchor, '');
    assert.equal(store.loadPrefixNote(), null);

    const task = store.saveTaskState({
      task: '  task text  ', task_turn: 2, progress: '  progress ', progress_turn: 3,
      latest_request: '  follow up  ', latest_request_turn: 4,
      previous: { task: 'previous task', task_turn: 1, work_state: { todos: ['old'] } },
    });
    assert.deepEqual(
      {
        task: task.task, task_turn: task.task_turn, progress: task.progress, progress_turn: task.progress_turn,
        latest_request: task.latest_request, latest_request_turn: task.latest_request_turn,
        previous: task.previous,
      },
      {
        task: 'task text', task_turn: 2, progress: 'progress', progress_turn: 3,
        latest_request: 'follow up', latest_request_turn: 4,
        previous: { task: 'previous task', task_turn: 1, work_state: { todos: ['old'] } },
      },
    );
    assert.deepEqual(store.loadTaskState(), task);
    fs.writeFileSync(store.taskStateFile(), JSON.stringify({
      task: 'legacy', task_turn: 'nope', progress: 7, progress_turn: 1.5, saved_at: 4,
    }), 'utf8');
    assert.deepEqual(store.loadTaskState(), {
      task: 'legacy', task_turn: null, progress: '', progress_turn: null,
      latest_request: '', latest_request_turn: null, previous: null, saved_at: '',
    });
    fs.writeFileSync(store.taskStateFile(), JSON.stringify({ task: '   ' }), 'utf8');
    assert.equal(store.loadTaskState(), null);
    fs.writeFileSync(store.taskStateFile(), '{', 'utf8');
    assert.equal(store.loadTaskState(), null);
    assert.equal(store.saveTaskState({}).task, '');

    const work = store.saveWorkState({
      files: ['a.js', 'a.js', ''], commands: ['run', 'run'], pending: ['p'], todos: ['t'],
      constraints: ['c'],
      pins: [
        { id: 'keep', text: 'pin one', turn: 4 },
        { id: 'keep', text: 'duplicate' },
        { text: 'generated pin', turn: 7 },
        { text: 'generated pin', turn: 7 },
        { text: '' },
        42,
        null,
        { id: '', text: 'zero turn' },
      ],
      ignored: 'x',
    });
    assert.equal(work.version, 1);
    assert.deepEqual(work.files, ['a.js']);
    assert.deepEqual(work.commands, ['run']);
    assert.equal(work.pins.length, 3);
    assert.equal(work.pins[0].id, 'keep');
    assert.equal(work.pins[0].text, 'pin one');
    assert.equal(work.pins.some((pin) => pin.text === ''), false);
    assert.equal(work.pins.find((pin) => pin.text === 'zero turn').turn, null);
    assert.equal(new Set(work.pins.map((pin) => pin.id)).size, work.pins.length);
    assert.equal(work.ignored, undefined);
    assert.deepEqual(store.loadWorkState().files, ['a.js']);

    // A JSON array is an object to the loader; normalization still yields a shape.
    fs.writeFileSync(store.workStateFile(), JSON.stringify([1, 2, 3]), 'utf8');
    const arrayState = store.loadWorkState();
    assert.equal(arrayState.version, 1);
    assert.deepEqual(arrayState.files, []);
    assert.deepEqual(arrayState.pins, []);
    fs.writeFileSync(store.workStateFile(), '{', 'utf8');
    assert.equal(store.loadWorkState(), null);
    store.clearWorkState();
    assert.equal(fs.existsSync(store.workStateFile()), false);
    store.clearWorkState();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('context archives resolve prefixes, async reads, and ignore malformed listing entries', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    const first = store.saveContext({
      label: 'first', sessionId: 's1', turnFrom: 1, turnTo: 2,
      turns: [{ turn: 1, user: 'hello', assistant: 'world' }], text: 'hello\nworld', chars: 11,
    });
    const second = store.saveContext({
      label: 'second', sessionId: 's1', turnFrom: 3, turnTo: 4,
      turns: [{ turn: 2, user: 'again' }], text: 'again', chars: 5,
    });
    assert.equal(store.loadContext(''), null);
    assert.equal(store.loadContext(null), null);
    assert.equal(store.loadContext('missing-prefix'), null);
    // Both ids share the generated prefix; the newest matching archive wins.
    assert.equal(store.loadContext('context_')?.context_id, second.context_id);
    assert.equal(store.loadContext(second.context_id.slice(0, -3))?.context_id, second.context_id);
    assert.equal(store.loadContext(first.context_id)?.label, 'first');

    fs.writeFileSync(path.join(store.contextDir, 'broken.json'), '{', 'utf8');
    fs.writeFileSync(path.join(store.contextDir, 'no-id.json'), JSON.stringify({ label: 'no id' }), 'utf8');
    fs.writeFileSync(path.join(store.contextDir, 'minimal.json'),
      JSON.stringify({ context_id: 'context_minimal' }), 'utf8');
    fs.writeFileSync(path.join(store.contextIndexDir(), 'bad.json'), '{', 'utf8');
    store._contextIndex = null;
    store._contextsCache = null;
    const rows = store.listContexts();
    const minimal = rows.find((row) => row.context_id === 'context_minimal');
    assert.ok(minimal);
    assert.equal(minimal.label, '');
    assert.equal(minimal.created_at, '');
    assert.equal(minimal.turn_count, 0);
    assert.equal(rows.some((row) => typeof row.context_id !== 'string'), false);

    assert.equal(await store.loadContextAsync(''), null);
    assert.equal(await store.loadContextAsync('no-such-context'), null);
    assert.equal((await store.loadContextAsync(second.context_id)).context_id, second.context_id);
    assert.equal((await store.loadContextAsync(second.context_id.slice(0, -3)))?.context_id,
      second.context_id);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('loadContextAsync parses a large archive through the CPU-worker path', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    const bigText = 'large context payload '.repeat(80000);
    const big = store.saveContext({
      label: 'big archive', sessionId: 's-big', turnFrom: 1, turnTo: 1,
      turns: [{ turn: 1, user: 'question', assistant: 'answer' }], text: bigText, chars: bigText.length,
    });
    const loaded = await store.loadContextAsync(big.context_id);
    assert.equal(loaded.context_id, big.context_id);
    assert.equal(loaded.text.length, bigText.length);
    // The second read serves the warm hot-data cache.
    assert.equal((await store.loadContextAsync(big.context_id)).label, 'big archive');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pruneEmptyContexts reads legacy rows and the async pass reports unlink races', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    const shell = store.saveContext({
      label: 'shell', sessionId: 'legacy', turnFrom: 0, turnTo: 0, turns: [],
      text: '（第 0 轮进行中）', chars: 0, raw_events: [],
    });
    const normal = store.saveContext({
      label: 'normal', sessionId: 'legacy', turnFrom: 1, turnTo: 2,
      turns: [{ turn: 1, user: 'real', assistant: 'content' }], text: 'real content', chars: 12,
    });

    // Remove the cached shell bit so both prune passes must read the body.
    const stripEmptyShell = () => {
      const files = [store.contextIndexFile()];
      if (fs.existsSync(store.contextIndexDir())) {
        for (const name of fs.readdirSync(store.contextIndexDir()).filter((n) => n.endsWith('.json'))) {
          files.push(path.join(store.contextIndexDir(), name));
        }
      }
      for (const file of files) {
        if (!fs.existsSync(file)) continue;
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        for (const entry of Object.values(data.files ?? {})) {
          if (entry && entry.row) delete entry.row.empty_shell;
        }
        fs.writeFileSync(file, JSON.stringify(data), 'utf8');
      }
      store._contextIndex = null;
      store._contextsCache = null;
    };

    store.listContexts();
    stripEmptyShell();
    const preview = store.pruneEmptyContexts({ dryRun: true });
    assert.deepEqual(preview.candidates.map((row) => row.context_id), [shell.context_id]);
    stripEmptyShell();
    const asyncPreview = await store.pruneEmptyContextsAsync({ dryRun: true });
    assert.deepEqual(asyncPreview.candidates.map((row) => row.context_id), [shell.context_id]);

    const removed = await store.pruneEmptyContextsAsync({ dryRun: false });
    assert.deepEqual(removed.deleted.map((row) => row.context_id), [shell.context_id]);
    assert.equal(fs.existsSync(path.join(store.contextDir, `${shell.context_id}.json`)), false);
    assert.ok(store.loadContext(normal.context_id));

    // A candidate that disappears between listing and unlink is reported as
    // missing, not failed; the sync and async paths share the rule.
    const shell2 = store.saveContext({
      label: 'shell2', sessionId: 'legacy2', turnFrom: 0, turnTo: 0, turns: [],
      text: '', chars: 0, raw_events: [],
    });
    stripEmptyShell();
    const originalUnlink = fs.unlinkSync;
    const missingError = () => {
      const error = new Error('gone already');
      error.code = 'ENOENT';
      return error;
    };
    fs.unlinkSync = () => { throw missingError(); };
    try {
      const missing = store.pruneEmptyContexts({ dryRun: false });
      assert.equal(missing.deleted.length, 0);
      assert.equal(missing.failed.length, 0);
      assert.deepEqual(missing.missing.map((row) => row.context_id), [shell2.context_id]);
      const missingAsync = await store.pruneEmptyContextsAsync({ dryRun: false });
      assert.equal(missingAsync.deleted.length, 0);
      assert.equal(missingAsync.failed.length, 0);
      assert.deepEqual(missingAsync.missing.map((row) => row.context_id), [shell2.context_id]);
    } finally {
      fs.unlinkSync = originalUnlink;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('saveContext merges seq-less and growing archives under one id', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    const base = {
      label: 'seqless', sessionId: 's-seq', turnFrom: 1, turnTo: 1,
      turns: [], text: 'same', chars: 4,
    };
    const first = store.saveContext({ ...base, raw_events: [{ type: 'tool/call', data: { n: 1 } }] });
    const second = store.saveContext({
      ...base,
      raw_events: [
        { type: 'tool/call', data: { n: 1 } },
        { type: 'tool/call', data: { n: 2 } },
        { type: 'tool/call', data: { n: 3 } },
      ],
    });
    assert.equal(second.context_id, first.context_id);
    let stored = store.loadContext(first.context_id);
    assert.equal(stored.raw_events.length, 4);
    const third = store.saveContext({
      ...base,
      raw_events: [
        { type: 'tool/call', data: { n: 1 } },
        { type: 'tool/call', data: { n: 2 } },
        { type: 'tool/call', data: { n: 3 } },
      ],
    });
    assert.equal(third.context_id, first.context_id);
    stored = store.loadContext(first.context_id);
    assert.equal(stored.raw_events.length, 4, 'the unchanged seq-less body did not grow');

    // seq-bearing rows merge by identity while text/summary growth still rewrites.
    const seqBase = {
      label: 'grow', sessionId: 's-grow', turnFrom: 5, turnTo: 6,
      turns: [{ turn: 5, user: 'q' }], text: 'abc', chars: 3,
    };
    const rawA = [{ seq: 10, type: 'user/message', data: {} }, { seq: 20, type: 'assistant/message', data: {} }];
    const g1 = store.saveContext({ ...seqBase, raw_events: rawA });
    const g2 = store.saveContext({ ...seqBase, text: 'abcdef', chars: 6, raw_events: rawA });
    assert.equal(g2.context_id, g1.context_id);
    assert.equal(store.loadContext(g1.context_id).text, 'abcdef');
    assert.equal(store.loadContext(g1.context_id).raw_events.length, 2);
    const g3 = store.saveContext({
      ...seqBase, text: 'abcdef', chars: 6, model_summary: 'new summary', raw_events: rawA,
    });
    assert.equal(g3.context_id, g1.context_id);
    stored = store.loadContext(g1.context_id);
    assert.equal(stored.model_summary, 'new summary');
    assert.equal(stored.raw_events.length, 2);
    const g4 = store.saveContext({
      ...seqBase,
      raw_events: [{ seq: 10, type: 'user/message', data: {} }, { type: 'assistant/message', data: { noSeq: true } }, { seq: 30, type: 'user/message', data: {} }],
    });
    assert.equal(g4.context_id, g1.context_id);
    stored = store.loadContext(g1.context_id);
    assert.equal(stored.raw_events.length, 4);
    assert.equal(stored.raw_events.some((event) => event && event.seq === undefined), true);

    // A legacy range row with a minimal stored body still resolves with defaults.
    store._saveContextRangesForSession('s-legacy', {
      's-legacy|1|2': { context_id: 'context_legacy_min' },
    });
    fs.writeFileSync(path.join(store.contextDir, 'context_legacy_min.json'),
      JSON.stringify({ context_id: 'context_legacy_min' }), 'utf8');
    const legacy = store.saveContext({ sessionId: 's-legacy', turnFrom: 1, turnTo: 2, turns: [], text: '', chars: 0 });
    assert.equal(legacy.context_id, 'context_legacy_min');
    assert.equal(legacy.label, 'manual');
    assert.equal(legacy.created_at, '');
    assert.equal(legacy.turn_count, 0);
    assert.equal(legacy.chars, 0);
    assert.equal(legacy.turn_from, 1);
    assert.equal(legacy.turn_to, 2);

    // A bare save uses empty defaults for every optional field.
    const bare = store.saveContext({});
    assert.equal(bare.label, 'manual');
    assert.equal(bare.turn_count, 0);
    assert.equal(store.loadContext(bare.context_id).text, '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('context sidecars drop malformed entries, rebuild headers and sort invalid timestamps last', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    assert.equal(store._contextHeadOf(path.join(store.contextDir, 'missing.json')), null);
    fs.writeFileSync(path.join(store.contextDir, 'context_head_bad.json'),
      '{"context_id":"headx","session_id":"bad\\q","turn_from":1,"turn_to":2}', 'utf8');
    const head = store._contextHeadOf(path.join(store.contextDir, 'context_head_bad.json'));
    assert.equal(head.context_id, 'headx');
    assert.equal(head.session_id, '');
    assert.equal(head.turn_from, 1);

    fs.writeFileSync(store.contextRangesFile(), JSON.stringify({
      'stale|null': null,
      'stale|num': { context_id: 5 },
      'stale|gone': { context_id: 'missing-context' },
    }), 'utf8');
    fs.mkdirSync(store.contextRangesDir(), { recursive: true });
    fs.writeFileSync(path.join(store.contextRangesDir(), 'bad.json'), '[]', 'utf8');
    fs.writeFileSync(path.join(store.contextRangesDir(), 'entries.json'), JSON.stringify({
      'shard|num': { context_id: 9 },
      'shard|gone': { context_id: 'missing-context' },
    }), 'utf8');
    store._saveContextRanges({
      'caller|null': null,
      'caller|gone': { context_id: 'missing-too' },
    });
    assert.deepEqual(store.contextRanges(), {});

    const ctx = store.saveContext({
      label: 'valid', sessionId: 's-side', turnFrom: 1, turnTo: 1,
      turns: [{ turn: 1, user: 'sidecar' }], text: 'sidecar', chars: 7,
    });
    assert.equal(store.contextRanges()['s-side|1|1']?.context_id, ctx.context_id);
    const ranges = JSON.parse(fs.readFileSync(store.contextRangesFile(), 'utf8'));
    ranges['bad|null'] = null;
    ranges['stale|gone'] = { context_id: 'missing-context' };
    fs.writeFileSync(store.contextRangesFile(), JSON.stringify(ranges), 'utf8');
    store._contextRanges = null;
    store._contextRangesMeta = null;
    const indexFile = store.contextIndexFile();
    const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    index.files['gone.json'] = { mtimeMs: 1, size: 1, ctimeMs: 1, row: { context_id: 'gone' } };
    index.files['bad-entry.json'] = { row: null };
    fs.writeFileSync(indexFile, JSON.stringify(index), 'utf8');
    store._contextIndex = null;
    const gaps = store._contextIndexGaps();
    // Malformed entries are skipped without dirtying the range sidecar.
    assert.equal(gaps.ranges['bad|null'], null);
    assert.equal(gaps.ranges['stale|gone'], undefined);
    assert.equal(gaps.rangesDirty, true);
    assert.equal(gaps.index.files['gone.json'], undefined);
    assert.equal(gaps.indexDirty, true);
    assert.ok(gaps.ranges['s-side|1|1']);
    // Re-read before the real drop so it sees the stale entries again.
    store._contextRanges = null;
    store._contextRangesMeta = null;
    store._dropContextIndexGaps();
    store._contextRanges = null;
    store._contextRangesMeta = null;
    assert.equal(store.contextRanges()['bad|null'], undefined);
    assert.equal(store.contextRanges()['stale|gone'], undefined);

    // Rebuild: invalid bounds are skipped and the newest duplicate window wins.
    fs.writeFileSync(path.join(store.contextDir, 'context_invalid_bounds.json'), JSON.stringify({
      context_id: 'context_invalid_bounds', session_id: 's-rebuild',
      turn_from: 'x', turn_to: 2, created_at: '2026-01-01T00:00:00.000Z',
    }), 'utf8');
    fs.writeFileSync(path.join(store.contextDir, 'context_dup_old.json'), JSON.stringify({
      context_id: 'context_dup_old', session_id: 's-rebuild', turn_from: 7, turn_to: 8,
      created_at: '2026-01-01T00:00:00.000Z', turn_count: 1, chars: 1,
    }), 'utf8');
    fs.writeFileSync(path.join(store.contextDir, 'context_dup_new.json'), JSON.stringify({
      context_id: 'context_dup_new', session_id: 's-rebuild', turn_from: 7, turn_to: 8,
      created_at: '2026-01-02T00:00:00.000Z', turn_count: 1, chars: 1,
    }), 'utf8');
    store._contextRanges = null;
    store._contextRangesMeta = null;
    store._contextsCache = null;
    store._contextIndex = null;
    const windows = store.rebuildContextRanges();
    assert.ok(windows >= 1);
    assert.equal(store.contextRanges()['s-rebuild|7|8'].context_id, 'context_dup_new');
    assert.equal(store.contextRanges()['s-rebuild|null|2'], undefined);

    // restorePoints: snapshots and contexts share the timeline, bad dates last.
    const snap = store.snapshot({ name: 'rp', state: { ok: true } });
    fs.writeFileSync(path.join(store.contextDir, 'context_badtime.json'), JSON.stringify({
      context_id: 'context_badtime', label: 'bad', created_at: 'not-a-date', chars: 0, turn_count: 0,
      turn_from: 0, turn_to: 0,
    }), 'utf8');
    fs.writeFileSync(path.join(store.contextDir, 'context_badtime2.json'), JSON.stringify({
      context_id: 'context_badtime2', label: 'bad2', created_at: '', chars: 0, turn_count: 0,
      turn_from: 0, turn_to: 0,
    }), 'utf8');
    store._contextsCache = null;
    store._contextIndex = null;
    const points = store.restorePoints(100);
    assert.ok(points.some((row) => row.kind === 'snapshot' && row.id === snap.snapshot_id));
    assert.ok(points.some((row) => row.kind === 'context' && row.id === ctx.context_id));
    const firstBad = points.findIndex((row) => row.id === 'context_badtime');
    assert.ok(firstBad > points.findIndex((row) => row.id === ctx.context_id));
    assert.equal(store.restorePoints(1).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('store-core helpers cover copy/move fallbacks, ids, clocks, cache checks and estimates', async () => {
  const root = tempRoot();
  try {
    const missing = path.join(root, 'missing-source');
    assert.equal(copyFilePreserving(missing, path.join(root, 'copy-out')), false);
    const src = path.join(root, 'src.txt');
    const dst = path.join(root, 'dst.txt');
    fs.writeFileSync(src, 'data', 'utf8');
    const originalRename = fs.renameSync;
    fs.renameSync = () => {
      const error = new Error('cross-device');
      error.code = 'EXDEV';
      throw error;
    };
    try {
      assert.equal(moveFilePreserving(src, dst), true);
    } finally {
      fs.renameSync = originalRename;
    }
    assert.equal(fs.readFileSync(dst, 'utf8'), 'data');
    assert.equal(fs.existsSync(src), false);
    assert.equal(moveFilePreserving(missing, path.join(root, 'dst2.txt')), false);

    assert.equal(isPlainFileId(''), false);
    assert.equal(isPlainFileId('.'), false);
    assert.equal(isPlainFileId('..'), false);
    assert.equal(isPlainFileId('a/b'), false);
    assert.equal(isPlainFileId('a:b'), false);
    assert.equal(isPlainFileId(null), false);
    assert.equal(isPlainFileId(42), true);
    assert.equal(isPlainFileId('plain-id'), true);

    const tick = nextCreationTick(1700000000000);
    assert.equal(Number.isInteger(tick), true);
    assert.ok(nextCreationTick(1700000000000) > tick);
    assert.ok(nextCreationTick(NaN) > 1700000000000);
    assert.ok(nextCreationTick(undefined) > 1700000000000);

    assert.equal(snapshotCreatedAt({}, 123), 123);
    assert.equal(snapshotCreatedAt({ timestamp: 'not-a-date' }, 5), 5);
    assert.equal(snapshotCreatedAt(null, 9), 9);
    assert.equal(snapshotCreatedAt({ timestamp: ' 2026-01-01T00:00:00.000Z ' }),
      Date.parse('2026-01-01T00:00:00.000Z'));
    const snapA = { createdAt: 1, file: 'b.json', data: {} };
    const snapB = { createdAt: 1, file: 'a.json', data: {} };
    assert.ok(compareSnapshots(snapA, snapB) > 0);
    assert.ok(compareSnapshots(
      { ...snapA, data: { snapshot_id: 'a' } }, { ...snapB, data: { snapshot_id: 'z' } },
    ) < 0);
    assert.ok(compareSnapshots({ ...snapA, createdAt: 2 }, { ...snapB, createdAt: 1 }) > 0);
    assert.equal(fileDigest(missing), '');
    assert.equal(estimateHotBytes(null), 0);
    assert.equal(estimateHotBytes(undefined), 0);
    assert.equal(estimateHotBytes('abc'), 3 * 2 + 64);
    assert.equal(estimateHotBytes(5), 16);
    assert.equal(estimateHotBytes([]), 64);
    assert.equal(estimateHotBytes([1, 'a']), 64 + 16 + (2 + 64));
    assert.equal(estimateHotBytes({ text: 'ab', turns: [1, 2], tags: ['x'] }), 128 + 4 + 64 + 24);
    assert.equal(typeof __hotDataCacheStats(), 'object');

    const store = new MemoryStore(path.join(root, 'fresh'));
    const meta = { mtimeMs: 11, size: 100, ctimeMs: 22, gen: 1 };
    const entry = { mtimeMs: 11, size: 100, ctimeMs: 22, gen: 1, digest: '' };
    assert.equal(store._cacheEntryFresh('missing-file', meta, entry), true);
    assert.equal(store._cacheEntryFresh('missing-file', meta, { ...entry, gen: 2 }), false);
    const big = { mtimeMs: 1, size: FILE_DIGEST_LIMIT_BYTES + 1, ctimeMs: 2, gen: 3 };
    assert.equal(store._cacheEntryFresh('missing-file', big, { ...big }), true);
    assert.equal(store._cacheEntryFresh('missing-file', big, { ...big, mtimeMs: 0 }), false);
    store.close();

    const optionsStore = new MemoryStore(path.join(root, 'opts'), {
      recencyWindowHours: 6, recencyGapFill: 0, storageBackend: 'network',
      migrations: [], schemaVersion: 2, redactSecrets: false,
    });
    assert.equal(optionsStore.recencyWindowHours, 6);
    assert.equal(optionsStore.recencyGapFill, 0);
    assert.equal(optionsStore.storageBackend, 'network');
    assert.equal(optionsStore.knowledgeBackend, 'json');
    assert.equal(optionsStore._migrations.length, 0);
    assert.equal(optionsStore._schemaVersion, 2);
    const token = `ghp_${'a'.repeat(36)}`;
    assert.equal(optionsStore.redactText(token), token);
    assert.equal(optionsStore.redactValue({ nested: token }).nested, token);
    optionsStore.close();
    const normal = new MemoryStore(path.join(root, 'normal'));
    assert.notEqual(normal.redactText(token), token);
    normal.close();

    const parent = path.join(root, 'refresh');
    const child = path.join(parent, 'child');
    fs.mkdirSync(child, { recursive: true });
    const seen = [];
    const good = { refreshAfterExternalChange: async () => { seen.push('good'); } };
    registerLiveStore(child, good);
    await refreshLiveStores(parent);
    assert.deepEqual(seen, ['good']);
    unregisterLiveStore(child, good);
    unregisterLiveStore(path.join(root, 'never-registered'), good);
    const failure = {
      refreshAfterExternalChange: async () => { throw new Error('boom'); },
    };
    registerLiveStore(parent, failure);
    try {
      await assert.rejects(() => refreshLiveStores(parent), /刷新本地索引失败：boom/);
    } finally {
      unregisterLiveStore(parent, failure);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
