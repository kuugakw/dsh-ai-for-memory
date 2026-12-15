import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { MemoryStore } from '../lib/store.js';
import { buildKnowledgeExport } from '../lib/export.js';
import { buildUiState } from '../lib/ui-state.js';
import { createTools, normalizeConfig } from '../index.js';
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
