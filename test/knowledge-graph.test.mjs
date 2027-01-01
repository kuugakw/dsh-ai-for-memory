import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { MemoryStore } from '../lib/store.js';
import { buildKnowledgeExport } from '../lib/export.js';
import { buildUiState } from '../lib/ui-state.js';
import { createTools, normalizeConfig } from '../index.js';
import { MAX_GRAPH_CONCEPTS } from '../lib/knowledge-graph.js';
import { readJson, writeJson } from '../lib/util.js';
import { fakeExec, tempRoot } from './helpers.mjs';

test('concepts and typed relations connect knowledge across hops', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    store.remember({ doc_id: 'mech', text: '机械传动系统的负载计算', category: 'project_facts', tags: ['机械', '传动'], source: 'reasoning', provenance: 'model' });
    store.remember({ doc_id: 'elec', text: '电气驱动系统的负载匹配', category: 'project_facts', tags: ['电气', '驱动'], source: 'reasoning', provenance: 'model' });
    store.remember({ doc_id: 'auto1', text: '电源纹波测试记录', category: 'project_facts', tags: ['电源', '宽压'], source: 'reasoning', provenance: 'model' });
    store.remember({ doc_id: 'auto2', text: '电源宽压范围复核', category: 'project_facts', tags: ['电源', '宽压'], source: 'reasoning', provenance: 'model' });

    const system = store.upsertConcept({ name: '机电系统', aliases: ['机电'] });
    const mech = store.upsertConcept({ name: '机械' });
    const electrical = store.upsertConcept({ name: '电气' });
    assert.equal(system.created, true);
    assert.ok(mech.concept.id && electrical.concept.id);

    const partMech = store.relate({ from: `concept:${mech.concept.id}`, to: `concept:${system.concept.id}`, type: 'part_of', weight: 0.9, evidence: ['机械属于机电系统'] });
    const partElec = store.relate({ from: `concept:${electrical.concept.id}`, to: `concept:${system.concept.id}`, type: 'part_of', weight: 0.9, evidence: ['电气属于机电系统'] });
    store.relate({ from: `doc:mech`, to: `concept:${mech.concept.id}`, type: 'related_to', weight: 0.8 });
    store.relate({ from: `doc:elec`, to: `concept:${electrical.concept.id}`, type: 'related_to', weight: 0.8 });
    const sibling = store.relate({ from: `concept:${mech.concept.id}`, to: `concept:${electrical.concept.id}`, type: 'sibling_of', weight: 0.75 });
    assert.equal(partMech.created, true);
    assert.equal(partElec.created, true);
    assert.equal(sibling.relation.type, 'sibling_of');

    const deep = store.relatedDocs({ doc_id: 'mech', depth: 3, limit: 10, include_auto: false });
    assert.equal(deep.ok, true);
    const electricalHit = deep.hits.find((row) => row.doc_id === 'elec');
    assert.ok(electricalHit, 'mechanical should reach electrical through concepts');
    assert.ok(electricalHit.via.length >= 3);
    assert.match(electricalHit.via.map((step) => step.type).join(','), /part_of|related_to/);

    const shallow = store.relatedDocs({ doc_id: 'mech', depth: 1, limit: 10, include_auto: false });
    assert.equal(shallow.ok, true);
    assert.equal(shallow.hits.some((row) => row.doc_id === 'elec'), false);

    const auto = store.relatedDocs({ doc_id: 'auto1', depth: 1, limit: 10, include_auto: true });
    const autoHit = auto.hits.find((row) => row.doc_id === 'auto2');
    assert.ok(autoHit, 'shared tags should produce an automatic association');
    assert.equal(autoHit.auto, true);
    assert.ok(autoHit.evidence.some((item) => item.includes('共同标签')));
    const explicitOnly = store.relatedDocs({ doc_id: 'auto1', depth: 1, limit: 10, include_auto: false });
    assert.equal(explicitOnly.hits.some((row) => row.doc_id === 'auto2'), false);

    store.upsertConcept({ name: '电源' });
    const conceptAuto = store.relatedDocs({ concept: '电源', depth: 2, limit: 10, include_auto: true });
    assert.ok(conceptAuto.hits.some((row) => row.doc_id === 'auto1'));
    assert.ok(conceptAuto.hits.some((row) => row.doc_id === 'auto2'));
    const conceptExplicit = store.relatedDocs({ concept: '电源', depth: 2, limit: 10, include_auto: false });
    assert.equal(conceptExplicit.ok, true);
    assert.equal(conceptExplicit.hits.length, 0);

    const candidates = store.discoverRelations({ limit: 20 });
    assert.ok(candidates.candidates.some((row) => (
      (row.from_doc_id === 'auto1' && row.to_doc_id === 'auto2')
      || (row.from_doc_id === 'auto2' && row.to_doc_id === 'auto1')
    )), 'discovery should propose the shared-tag pair');

    store.relate({
      from: 'doc:auto1', to: 'doc:auto2', relation: 'related_to',
      evidence: ['key=sk-ABCDEFGHIJKLMNOPQRSTUV'],
    });
    assert.doesNotMatch(JSON.stringify(store.graphData()), /sk-ABCDEFGHIJKLMNOPQRSTUV/);
    assert.match(store.graphData().relations.find((row) => row.evidence.some((item) => item.includes('[REDACTED'))).evidence.join('\n'), /\[REDACTED:/);

    const snapshot = store.graphSnapshot();
    assert.ok(snapshot.concepts.some((row) => row.name === '机电系统'));
    assert.ok(snapshot.relations.length >= 5);
    assert.ok(snapshot.relations.every((row) => typeof row.from_label === 'string'));
    assert.equal(store.relationStats().concepts, 4);

    const exportBundle = buildKnowledgeExport(store);
    assert.ok(exportBundle.graph.concepts.some((row) => row.name === '机电系统'));
    assert.equal(exportBundle.graph.relations.length, snapshot.relations.length);

    const ui = buildUiState([{ store, scope: 'shared', key: '', sessionId: '', label: '共享' }]);
    assert.ok(ui.knowledgeConcepts.some((row) => row.name === '机械'));
    assert.ok(ui.knowledgeRelations.length >= 5);
    assert.ok(store.status().knowledge.relations.relations >= 5);

    assert.equal(store.verifyRelation(sibling.relation.relation_id, true).ok, true);
    assert.equal(store.graphSnapshot().relations.find((row) => row.relation_id === sibling.relation.relation_id).verified, true);
    assert.equal(store.removeRelation(sibling.relation.relation_id).ok, true);
    assert.equal(store.graphSnapshot().relations.some((row) => row.relation_id === sibling.relation.relation_id), false);

    assert.equal(store.forgetKnowledge('mech').deleted, true);
    assert.equal(store.graphData().relations.some((row) => row.from === 'doc:mech' || row.to === 'doc:mech'), false);
    assert.equal(store.documents().some((row) => row.doc_id === 'mech'), false);
    assert.equal(store.documents().some((row) => row.doc_id === 'auto1'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('graph snapshots reuse the stat-validated parse and return detached rows', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    store.remember({ doc_id: 'graph_cache_doc', text: 'graph cache', category: 'project_facts' });
    const cacheConcept = store.upsertConcept({ name: '缓存概念', aliases: ['缓存'] });
    const concept = store.upsertConcept({ name: '邻接概念' });
    store.relate({
      from: `concept:${cacheConcept.concept.id}`, to: `concept:${concept.concept.id}`, relation: 'related_to',
      evidence: ['原始证据'],
    });
    const first = store.graphSnapshot();
    const cached = store._graphReadCache;
    assert.ok(cached);
    const second = store.graphSnapshot();
    assert.equal(store._graphReadCache, cached, 'unchanged graph file reuses the parsed graph');
    assert.notEqual(second.concepts, first.concepts);
    assert.notEqual(second.relations, first.relations);
    first.concepts[0].name = '被调用方修改';
    first.concepts[0].aliases.push('脏别名');
    first.relations[0].evidence.push('脏证据');
    const third = store.graphSnapshot();
    assert.notEqual(third.concepts[0].name, '被调用方修改');
    assert.equal(third.concepts[0].aliases.includes('脏别名'), false);
    assert.equal(third.relations.some((row) => row.evidence.includes('脏证据')), false);

    const graphFile = store.graphFile();
    const raw = readJson(graphFile);
    raw.concepts[0].name = '外部改名';
    writeJson(graphFile, raw);
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(graphFile, later, later);
    assert.ok(store.graphSnapshot().concepts.some((row) => row.name === '外部改名'));

    fs.writeFileSync(graphFile, '{', 'utf8');
    assert.throws(() => store.graphSnapshot(), /关系图文件无法读取或已损坏/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('memory and related tools manage and expand associations', async () => {
  const root = tempRoot();
  try {
    const config = normalizeConfig({ root });
    const runtime = { counters: new Map(), pending: new Map(), activity: new Map() };
    const tools = createTools(config, {}, runtime);
    const memory = tools.find((tool) => tool.name === 'aim_memory');
    const search = tools.find((tool) => tool.name === 'aim_search');
    const related = tools.find((tool) => tool.name === 'aim_related');
    assert.ok(memory && search && related);
    assert.ok(related.parameters && !Array.isArray(related.parameters));
    const exec = fakeExec(root);

    await memory.execute({
      action: 'remember', doc_id: 'mech_tool', text: '机械传动负载计算', category: 'project_facts', tags: ['机械'],
      provenance: 'model', verified: false,
    }, exec);
    await memory.execute({
      action: 'remember', doc_id: 'elec_tool', text: '电气驱动负载匹配', category: 'project_facts', tags: ['电气'],
      provenance: 'model', verified: false,
    }, exec);
    const concept = await memory.execute({ action: 'concept', name: '机电系统' }, exec);
    assert.match(concept, /已创建概念|已更新概念/);
    const relatedOut = await memory.execute({
      action: 'relate', from: 'concept:机电系统', to: 'doc:mech_tool', relation: 'part_of', weight: 0.9,
      evidence: ['机械属于机电系统'],
    }, exec);
    assert.match(relatedOut, /已创建关系|已更新关系/);
    const relationId = relatedOut.match(/r_[a-f0-9]+/)?.[0];
    assert.ok(relationId, 'the relation id should be shown so it can be reviewed or removed');
    await memory.execute({
      action: 'relate', from: 'concept:机电系统', to: 'doc:elec_tool', relation: 'part_of', weight: 0.9,
    }, exec);

    const relatedOut2 = await related.execute({ doc_id: 'mech_tool', depth: 2, include_auto: false }, exec);
    assert.match(relatedOut2, /elec_tool/);
    assert.match(relatedOut2, /关系路径/);
    const searchOut = await search.execute({ query: '机械', related: true, include_shared: true, mode: 'bm25' }, exec);
    assert.match(searchOut, /相关联想/);
    const sessionExec = { agent: { session: { id: 'session-related-fallback', header: { cwd: root } } } };
    const fallbackOut = await related.execute({ query: '机械', scope: 'all', depth: 2 }, sessionExec);
    assert.match(fallbackOut, /mech_tool/);
    const removeOut = await memory.execute({ action: 'unrelate', relation_id: relationId }, exec);
    assert.match(removeOut, /已删除关系/);
    const graphOut = await memory.execute({ action: 'relate', from: 'concept:不存在', to: 'doc:mech_tool', relation: 'related_to' }, exec);
    assert.match(graphOut, /已创建关系|已更新关系/);
    const discoverOut = await memory.execute({ action: 'relate_discover', method: 'lexical', limit: 5 }, exec);
    assert.match(discoverOut, /关系候选/);
    assert.match(discoverOut, /尚未写入图谱/);
    const deleteConceptOut = await memory.execute({ action: 'concept_delete', name: '不存在' }, exec);
    assert.match(deleteConceptOut, /已删除概念/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('TTL archive keeps graph edges so restore can bring the relations back', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root, { ttlDays: 1, sweepGraceDays: 0 });
    store.remember({
      doc_id: 'expiring', text: '待过期模型知识', category: 'project_facts',
      provenance: 'model', verified: false, source: 'reasoning',
    });
    store.relate({ from: 'doc:expiring', to: 'concept:测试', relation: 'related_to' });
    const file = store.knowledgeFilePath('expiring');
    const data = readJson(file);
    data.expires_at = new Date(Date.now() - 2 * 86400000).toISOString();
    writeJson(file, data);
    store._documentsCache = null;
    store._knowledgeStatsCache = null;
    store._fileCache?.clear?.();

    const swept = store.sweepExpired({ apply: true, graceDays: 0 });
    assert.equal(swept.moved, 1);
    assert.equal(store.documents().some((row) => row.doc_id === 'expiring'), false);
    assert.equal(store.graphData().relations.filter((row) => row.from === 'doc:expiring' || row.to === 'doc:expiring').length, 1);

    const restored = store.restoreExpired();
    assert.equal(restored.restored, 1);
    assert.equal(store.documents().some((row) => row.doc_id === 'expiring'), true);
    const related = store.relatedDocs({ doc_id: 'expiring', depth: 2, include_auto: false });
    assert.equal(related.ok, true);
    assert.ok(related.concepts.some((row) => row.name === '测试'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('concept deletion removes incident edges while keeping knowledge documents', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    store.remember({ doc_id: 'doc_a', text: '机械负载计算', category: 'project_facts', tags: ['机械'] });
    const concept = store.upsertConcept({ name: '传动系统', aliases: ['传动'] });
    store.relate({ from: 'doc:doc_a', to: `concept:${concept.concept.id}`, relation: 'related_to' });
    store.relate({ from: `concept:${concept.concept.id}`, to: 'concept:机械', relation: 'part_of' });
    const result = store.removeConcept(concept.concept.id);
    assert.equal(result.ok, true);
    assert.equal(result.removed_concepts, 1);
    assert.equal(result.removed_relations, 2);
    assert.equal(store.graphData().concepts.some((row) => row.id === concept.concept.id), false);
    assert.equal(store.graphData().relations.some((row) => row.from.includes(concept.concept.id) || row.to.includes(concept.concept.id)), false);
    assert.equal(store.documents().some((row) => row.doc_id === 'doc_a'), true);
    assert.equal(store.removeConcept('不存在的概念').ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('category graph ACL hides other-category documents and concepts', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    store.remember({ doc_id: 'a1', text: '项目机械负载', category: 'project_facts', tags: ['机械'] });
    store.remember({ doc_id: 'a2', text: '项目电气负载', category: 'project_facts', tags: ['电气'] });
    store.remember({ doc_id: 'b1', text: '界面按钮布局', category: 'ui_facts', tags: ['界面'] });
    const shared = store.upsertConcept({ name: '共享概念' });
    const projectOnly = store.upsertConcept({ name: '项目概念' });
    const uiOnly = store.upsertConcept({ name: '界面概念' });
    store.relate({ from: 'doc:a1', to: `concept:${shared.concept.id}`, relation: 'related_to' });
    store.relate({ from: 'doc:b1', to: `concept:${shared.concept.id}`, relation: 'related_to' });
    store.relate({ from: `concept:${shared.concept.id}`, to: `concept:${projectOnly.concept.id}`, relation: 'part_of' });
    store.relate({ from: `concept:${shared.concept.id}`, to: `concept:${uiOnly.concept.id}`, relation: 'part_of' });
    store.relate({ from: 'doc:a1', to: 'doc:a2', relation: 'related_to' });
    store.relate({ from: 'doc:a1', to: 'doc:b1', relation: 'related_to' });

    const scoped = store.relatedDocs({ doc_id: 'a1', category: 'project_facts', depth: 2, limit: 10, include_auto: false });
    assert.equal(scoped.ok, true);
    assert.ok(scoped.hits.some((row) => row.doc_id === 'a2'));
    assert.equal(scoped.hits.some((row) => row.doc_id === 'b1'), false);
    assert.equal(scoped.hits.some((row) => row.doc_id === 'a1'), false);
    assert.equal(JSON.stringify(scoped).includes('界面概念'), false);
    assert.equal(store.relatedDocs({ doc_id: 'b1', category: 'project_facts', include_auto: false }).ok, false);
    assert.equal(store.resolveConcept('界面概念', { category: 'project_facts' }), null);
    assert.equal(store.resolveConcept('界面概念').name, '界面概念');

    const snapshot = store.graphSnapshot('project_facts');
    assert.equal(snapshot.relations.some((row) => row.from === 'doc:b1' || row.to === 'doc:b1'), false);
    assert.equal(snapshot.concepts.some((row) => row.name === '界面概念'), false);

    const discovered = store.discoverRelations({ category: 'project_facts', limit: 20 });
    assert.equal(discovered.ok, true);
    assert.equal(discovered.candidates.some((row) => row.from === 'doc:b1' || row.to === 'doc:b1'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('disabling the related feature also removes the search related section', async () => {
  const root = tempRoot();
  try {
    const config = normalizeConfig({ root, disabledFeatures: ['aim_related'] });
    const runtime = { counters: new Map(), pending: new Map(), activity: new Map() };
    const tools = createTools(config, {}, runtime);
    const memory = tools.find((tool) => tool.name === 'aim_memory');
    const search = tools.find((tool) => tool.name === 'aim_search');
    const exec = fakeExec(root);
    await memory.execute({
      action: 'remember', doc_id: 's1', text: '机械传动负载', category: 'project_facts', tags: ['机械'],
    }, exec);
    await memory.execute({
      action: 'remember', doc_id: 's2', text: '机械齿轮负载', category: 'project_facts', tags: ['机械'],
    }, exec);
    const output = await search.execute({ query: '机械', related: true, include_shared: true, mode: 'bm25' }, exec);
    assert.doesNotMatch(output, /相关联想/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a corrupt graph file is never silently replaced by a graph write', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    store.remember({ doc_id: 'a', text: '文档 A', category: 'project_facts' });
    store.remember({ doc_id: 'b', text: '文档 B', category: 'project_facts' });
    fs.writeFileSync(store.graphFile(), '{broken');
    assert.throws(() => store.graphData(), /无法读取或已损坏/);
    assert.throws(
      () => store.relate({ from: 'doc:a', to: 'doc:b', relation: 'related_to' }),
      /无法读取或已损坏/,
    );
    assert.equal(fs.readFileSync(store.graphFile(), 'utf8'), '{broken');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('graph limits fail closed instead of silently truncating a write', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    store.remember({ doc_id: 'seed', text: '种子文档', category: 'project_facts' });
    const concepts = Array.from({ length: MAX_GRAPH_CONCEPTS }, (_, index) => ({
      id: `c_${index}`,
      name: `概念${index}`,
      aliases: [],
      description: '',
      created_at: '',
      updated_at: '',
    }));
    fs.writeFileSync(store.graphFile(), JSON.stringify({ version: 1, concepts, relations: [] }));
    assert.equal(store.graphData().concepts.length, MAX_GRAPH_CONCEPTS);
    assert.throws(
      () => store.relate({ from: 'doc:seed', to: 'concept:新概念', relation: 'related_to' }),
      /超过上限/,
    );
    assert.equal(store.graphData().concepts.length, MAX_GRAPH_CONCEPTS);
    assert.equal(JSON.parse(fs.readFileSync(store.graphFile(), 'utf8')).concepts.length, MAX_GRAPH_CONCEPTS);
    assert.throws(
      () => store.relate({ from: 'doc:missing', to: 'concept:新概念', relation: 'related_to' }),
      /未找到知识/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an over-limit graph can still be read and repaired by removing concepts', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    store.remember({ doc_id: 'seed', text: '种子文档', category: 'project_facts' });
    const concepts = Array.from({ length: MAX_GRAPH_CONCEPTS + 1 }, (_, index) => ({
      id: `c_${index}`,
      name: `概念${index}`,
      aliases: [],
      description: '',
      created_at: '',
      updated_at: '',
    }));
    fs.writeFileSync(store.graphFile(), JSON.stringify({ version: 1, concepts, relations: [] }));
    assert.equal(store.graphData().concepts.length, MAX_GRAPH_CONCEPTS + 1);
    assert.throws(
      () => store.relate({ from: 'doc:seed', to: 'concept:新概念', relation: 'related_to' }),
      /超过上限/,
    );
    const removed = store.removeConcept('c_0');
    assert.equal(removed.ok, true);
    assert.equal(store.graphData().concepts.length, MAX_GRAPH_CONCEPTS);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
