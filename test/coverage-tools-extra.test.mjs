import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { normalizeConfig } from '../lib/config.js';
import { createTools } from '../lib/tools.js';
import { MemoryScopes } from '../lib/scopes.js';
import { MemoryStore } from '../lib/store.js';
import {
  eventsWithMisplacedNotice,
  fakeExec,
  restoreDshHome,
  tempRoot,
  writeSyntheticSessionLog,
  zstdAvailable,
} from './helpers.mjs';

function runtimeState() {
  return { counters: new Map(), pending: new Map(), activity: new Map(), activeTurns: new Set() };
}

function getTool(config, name, deps = {}, runtime = runtimeState()) {
  const tool = createTools(config, deps, runtime).find((candidate) => candidate.name === name);
  assert.ok(tool, `${name} should be registered`);
  return tool;
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function writeSkill(dir, name, description, body, extra = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const frontmatter = ['---', `name: ${name}`];
  if (description !== undefined) frontmatter.push(`description: ${description}`);
  if (Array.isArray(extra.tags)) frontmatter.push(`tags: [${extra.tags.join(', ')}]`);
  frontmatter.push('---', '', body);
  fs.writeFileSync(path.join(dir, 'SKILL.md'), frontmatter.join('\n'), 'utf8');
}

async function withFetch(handler, run) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

test('aim_ask models, probe, embed and rerank cover successful mock responses', async () => {
  const root = tempRoot();
  const seen = [];
  let modelRows = [{ id: 'mock-a' }, { id: 'mock-b' }];
  const handler = async (url, init = {}) => {
    const parsedUrl = new URL(String(url));
    const body = typeof init.body === 'string' && init.body !== '' ? JSON.parse(init.body) : null;
    seen.push({ pathname: parsedUrl.pathname, method: init.method ?? 'POST', body });
    if (parsedUrl.pathname.endsWith('/health')) return jsonResponse({ status: 'ok' });
    if (parsedUrl.pathname.endsWith('/models')) return jsonResponse({ data: modelRows });
    if (parsedUrl.pathname.endsWith('/embeddings')) {
      const inputs = Array.isArray(body?.input) ? body.input : [body?.input];
      return jsonResponse({
        data: inputs.map((_, index) => ({ embedding: [0.1234567 + index, 0.5, 0.25] })),
      });
    }
    if (parsedUrl.pathname.endsWith('/rerank')) {
      return jsonResponse({
        results: [
          { index: 1, relevance_score: 0.0004 },
          { index: 0, relevance_score: 0.5 },
          { index: 9, relevance_score: 0 },
        ],
      });
    }
    return jsonResponse({ error: { message: 'unexpected mock path' } }, 500);
  };
  try {
    const config = normalizeConfig({
      root,
      externalBaseUrl: 'http://127.0.0.1:18099/v1',
      externalModel: 'mock-chat',
      externalEmbedModel: 'mock-embed',
      externalRerankModel: 'mock-rerank',
      externalTimeoutMs: 5000,
    });
    const ask = getTool(config, 'aim_ask');
    await withFetch(handler, async () => {
      const probed = await ask.execute({ action: 'probe', deep: true });
      assert.match(probed, /外部模型可用：API 在线/);
      assert.match(probed, /embeddings：可用/);
      assert.match(probed, /rerank：可用/);
      assert.match(probed, /超时 5000ms/);
      assert.ok(seen.some((row) => row.pathname === '/health'));
      assert.ok(seen.some((row) => row.pathname === '/v1/embeddings'));
      assert.ok(seen.some((row) => row.pathname === '/v1/rerank'));

      const models = await ask.execute({ action: 'models' });
      assert.match(models, /可用模型（2）/);
      assert.match(models, /- mock-a\n- mock-b/);
      modelRows = [];
      assert.match(await ask.execute({ action: 'models' }), /接口在线，但没有列出模型/);

      const embedded = await ask.execute({ action: 'embed', texts: ['first', 'second'] });
      assert.match(embedded, /已取到 2 个向量，维度 3/);
      assert.match(embedded, /首个向量前 6 维：0\.1235, 0\.5, 0\.25/);
      const single = await ask.execute({ action: 'embed', text: 'only' });
      assert.match(single, /已取到 1 个向量，维度 3/);

      const reranked = await ask.execute({
        action: 'rerank',
        query: 'alpha query',
        documents: ['alpha doc', 'beta doc', 'gamma doc'],
        top_n: 2,
      });
      assert.match(reranked, /1\. 分数 0\.5000｜文档 #0：alpha doc/);
      assert.match(reranked, /2\. 分数 4\.000e-4｜文档 #1：beta doc/);
      assert.match(reranked, /3\. 分数 0\.0000｜文档 #9：/);
      const rerankCall = seen.find((row) => row.pathname === '/v1/rerank' && row.body?.query === 'alpha query');
      assert.ok(rerankCall);
      assert.equal(rerankCall.body.top_n, 2);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('aim_ask reports model endpoint failures and rejects unknown actions', async () => {
  const root = tempRoot();
  let healthOk = false;
  let modelsOk = false;
  const handler = async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname.endsWith('/health')) {
      return healthOk ? jsonResponse({ status: 'ok' }) : jsonResponse({ error: 'down' }, 503);
    }
    if (pathname.endsWith('/models')) {
      return modelsOk ? jsonResponse({ data: [{ id: 'm1' }] }) : jsonResponse({ error: { message: 'models down' } }, 500);
    }
    return jsonResponse({ error: { message: 'endpoint down' } }, 500);
  };
  try {
    const config = normalizeConfig({
      root,
      externalBaseUrl: 'http://127.0.0.1:18099/v1',
      externalModel: 'mock-chat',
      externalEmbedModel: 'mock-embed',
      externalRerankModel: 'mock-rerank',
      externalTimeoutMs: 5000,
    });
    const ask = getTool(config, 'aim_ask');
    await withFetch(handler, async () => {
      const failedProbe = await ask.execute({ action: 'probe' });
      assert.match(failedProbe, /外部模型不可用/);
      assert.match(failedProbe, /外部模型返回 500/);

      healthOk = true;
      const failedCapabilities = await ask.execute({ action: 'probe', deep: true });
      assert.match(failedCapabilities, /外部模型可用：API 在线/);
      assert.match(failedCapabilities, /embeddings：不可用（外部模型返回 500/);
      assert.match(failedCapabilities, /rerank：不可用（外部模型返回 500/);

      assert.match(await ask.execute({ action: 'models' }), /列出模型失败：外部模型返回 500/);
      assert.match(await ask.execute({ action: 'embed', text: 'hello' }), /取向量失败：外部模型返回 500/);
      assert.match(await ask.execute({ action: 'embed' }), /取向量失败：embed 的输入不能为空/);
      assert.match(await ask.execute({
        action: 'rerank', query: 'q', documents: ['a'],
      }), /rerank 失败：外部模型返回 500/);
      assert.match(await ask.execute({ action: 'rerank', query: 'q' }), /rerank 失败：rerank 需要非空的 query 和 documents/);
      assert.match(await ask.execute({
        action: 'chat', prompt: 'hello',
      }), /调用外部模型失败：外部模型返回 500/);
      await assert.rejects(() => ask.execute({ action: 'nope' }), /未知 action：nope/);
    });

    const unconfigured = getTool(normalizeConfig({ root }), 'aim_ask');
    await withFetch(async () => { throw new Error('unconfigured endpoint must not fetch'); }, async () => {
      const unavailable = await unconfigured.execute({ action: 'probe' });
      assert.match(unavailable, /外部模型不可用/);
      assert.match(unavailable, /未配置外部模型地址/);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('aim_ask chat covers system-message merging, json sources, legacy citations and truncation', async () => {
  const root = tempRoot();
  const seen = [];
  let reply = '';
  const handler = async (url, init = {}) => {
    const body = JSON.parse(init.body);
    seen.push({ url: String(url), body });
    return jsonResponse({
      id: 'chat-extra',
      model: 'mock-chat',
      choices: [{ message: { content: reply }, finish_reason: 'stop' }],
      usage: { total_tokens: 9 },
    });
  };
  try {
    const config = normalizeConfig({
      root,
      externalBaseUrl: 'http://127.0.0.1:18099/v1',
      externalModel: 'mock-chat',
      externalTimeoutMs: 5000,
    });
    const ask = getTool(config, 'aim_ask');
    const exec = { agent: { session: { id: 'session-ask-extra' } } };
    await withFetch(handler, async () => {
      reply = '答案【1】 [2] [9]';
      const merged = await ask.execute({
        action: 'chat',
        json: true,
        temperature: 0.2,
        max_tokens: 64,
        sources: [
          { id: 'src-one', text: 'first source' },
          { id: 'src-two', text: 'second source', url: 'https://example.test/two' },
        ],
        messages: [
          { role: 'system', content: 'base system' },
          null,
          { role: 'assistant', content: 123 },
          { role: 'user', content: 'question' },
        ],
      }, exec);
      assert.match(merged, /来源对照：传入 2 条，模型引用 2 条/);
      assert.match(merged, /\[1\] ✓ 已引用｜src-one/);
      assert.match(merged, /\[2\] ✓ 已引用｜src-two｜https:\/\/example\.test\/two/);
      const firstBody = seen[0].body;
      assert.equal(firstBody.response_format.type, 'json_object');
      assert.equal(firstBody.temperature, 0.2);
      assert.equal(firstBody.max_tokens, 64);
      assert.equal(firstBody.messages.length, 2);
      assert.equal(firstBody.messages[0].role, 'system');
      assert.match(firstBody.messages[0].content, /不要编造材料之外的事实/);
      assert.match(firstBody.messages[0].content, /base system/);
      assert.equal(firstBody.messages[1].content, 'question');

      reply = '长回答 '.repeat(1100) + '[1]';
      const truncated = await ask.execute({
        action: 'chat',
        prompt: 'long',
        sources: [{ id: 'source-only', text: 'source text' }],
        messages: [{ role: 'user', content: 'please answer' }],
      }, exec);
      assert.match(truncated, /已截断，原文更长/);
      assert.match(truncated, /\[1\] ✓ 已引用｜source-only/);
      assert.equal(seen[1].body.messages[0].role, 'system');
      assert.match(seen[1].body.messages[0].content, /每个结论后必须用 \[1\]/);

      reply = 'ordinary answer';
      const plain = await ask.execute({ action: 'chat', prompt: 'plain', system: 'custom system' });
      assert.match(plain, /ordinary answer/);
      assert.doesNotMatch(plain, /来源对照/);
      assert.equal(seen[2].body.messages[0].role, 'system');
      assert.equal(seen[2].body.messages[0].content, 'custom system');
      assert.equal(seen[2].body.messages[1].content, 'plain');
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('aim_related validates inputs and covers exact, prefix, concept, query and shared-scope paths', async () => {
  const root = tempRoot();
  try {
    const sessionId = 'session-related-extra';
    const scopes = new MemoryScopes(root);
    const session = scopes.sessionStoreFor(sessionId, {}).store;
    session.remember({
      doc_id: 'seed_a', text: '机械传动负载计算', category: 'project_facts', tags: ['机械', '传动'], provenance: 'model',
    });
    session.remember({
      doc_id: 'seed_b', text: '电气驱动负载匹配', category: 'project_facts', tags: ['电气', '驱动'], provenance: 'model',
    });
    session.remember({ doc_id: 'prefix_one', text: '前缀一', category: 'notes', provenance: 'model' });
    session.remember({ doc_id: 'prefix_two', text: '前缀二', category: 'notes', provenance: 'model' });
    session.remember({ doc_id: 'unique_target', text: '唯一前缀目标', category: 'notes', provenance: 'model' });
    const shared = scopes.sharedStore();
    shared.remember({
      doc_id: 'shared_doc', text: '共享宽压电源记录', category: 'project_facts', tags: ['共享电源'], provenance: 'model',
    });
    shared.remember({
      doc_id: 'shared_peer', text: '共享宽压复核记录', category: 'project_facts', tags: ['共享电源'], provenance: 'model',
    });
    const concept = session.upsertConcept({ name: '传动系统', aliases: ['传动'] }).concept;
    const relatedRelation = session.relate({
      from: 'doc:seed_a', to: `concept:${concept.id}`, type: 'related_to', weight: 0.9,
      evidence: ['机械属于传动系统'],
    });
    session.relate({
      from: `concept:${concept.id}`, to: 'doc:seed_b', type: 'part_of', weight: 0.8,
      evidence: ['电气由传动系统带出'],
    });
    assert.equal(session.verifyRelation(relatedRelation.relation.relation_id, true).ok, true);

    const config = normalizeConfig({ root });
    const related = getTool(config, 'aim_related');
    const exec = { agent: { session: { id: sessionId, header: { cwd: root } } } };

    await assert.rejects(() => related.execute({}, exec), /aim_related 需要 doc_id、concept 或 query 之一/);
    const exact = await related.execute({ doc_id: 'seed_a', depth: 3, include_auto: false }, exec);
    assert.match(exact, /seed_b/);
    assert.match(exact, /关系路径/);
    assert.match(exact, /--related_to-->|已确认/);
    assert.match(exact, /<--part_of--|待确认/);

    const prefix = await related.execute({ doc_id: 'unique_tar', include_auto: false }, exec);
    assert.match(prefix, /起点 \[doc\] unique_target：唯一前缀目标/);
    const ambiguous = await related.execute({ doc_id: 'prefix_', include_auto: false }, exec);
    assert.match(ambiguous, /命中 2 篇，请给更完整的 id/);
    assert.match(ambiguous, /说明：/);
    const missing = await related.execute({ doc_id: 'not-there', include_auto: false }, exec);
    assert.match(missing, /没有找到可展开的知识或概念/);

    const conceptOut = await related.execute({ concept: '传动', depth: 2, limit: 5, include_auto: false }, exec);
    assert.match(conceptOut, /seed_a|seed_b/);
    assert.match(conceptOut, /起点 \[concept\]|相关概念/);

    const queryOut = await related.execute({
      query: '机械传动', category: 'project_facts', depth: 1, limit: 2, include_auto: false,
    }, exec);
    assert.match(queryOut, /seed_a/);
    assert.match(queryOut, /知识联想/);

    const defaultRanges = await related.execute({ doc_id: 'seed_b', depth: 99, limit: 999 }, exec);
    assert.match(defaultRanges, /seed_a/);

    const sharedIncluded = await related.execute({ doc_id: 'shared_doc', include_auto: true }, exec);
    assert.match(sharedIncluded, /shared_doc/);
    assert.match(sharedIncluded, /shared_peer/);
    assert.match(sharedIncluded, /自动关联/);
    assert.match(sharedIncluded, /证据：/);
    const sharedExcluded = await related.execute({ doc_id: 'shared_doc', include_shared: false }, exec);
    assert.match(sharedExcluded, /没有找到可展开的知识或概念/);
    assert.doesNotMatch(sharedExcluded, /shared_peer/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('aim_related records store failures and renders concept/hit formatting branches', async () => {
  const root = tempRoot();
  const hadOwnRelatedDocs = Object.hasOwn(MemoryStore.prototype, 'relatedDocs');
  const originalRelatedDocs = MemoryStore.prototype.relatedDocs;
  try {
    const sessionId = 'session-related-errors';
    const session = new MemoryScopes(root).sessionStoreFor(sessionId, {}).store;
    session.remember({
      doc_id: 'related_seed', text: '触发关联的种子', category: 'project_facts', provenance: 'model',
    });
    const config = normalizeConfig({ root });
    const related = getTool(config, 'aim_related');
    const exec = { agent: { session: { id: sessionId, header: { cwd: root } } } };

    MemoryStore.prototype.relatedDocs = function () { return { ok: false, error: '模拟关联失败' }; };
    const failed = await related.execute({ doc_id: 'related_seed' }, exec);
    assert.match(failed, /说明：本对话：模拟关联失败/);

    MemoryStore.prototype.relatedDocs = function () { throw new Error('关联执行异常'); };
    const thrown = await related.execute({ doc_id: 'related_seed' }, exec);
    assert.match(thrown, /说明：本对话：关联执行异常/);

    MemoryStore.prototype.relatedDocs = function () { return { ok: false }; };
    const silent = await related.execute({ doc_id: 'related_seed' }, exec);
    assert.match(silent, /没有找到可展开的知识或概念/);

    MemoryStore.prototype.relatedDocs = function () {
      return {
        ok: true,
        seeds: [{ kind: 'doc', label: '种子标签' }],
        concepts: [
          { id: 'c1', name: '相关概念一', aliases: ['别名一', '别名二'], score: 2 },
          { id: 'c2', name: '无别名概念', aliases: [], score: 1 },
        ],
        hits: [
          {
            doc_id: 'confirmed_hit', category: 'notes', score: 0.9, verified: true, auto: false,
            text: '已确认命中文本',
            via: [
              { from_label: '起点', to_label: '终点', type: 'related_to', direction: 'out', verified: true },
              { from: '反向终点', to: '反向起点', type: 'part_of', direction: 'in', verified: false },
            ],
            evidence: ['证据甲', '证据乙'],
          },
          {
            doc_id: 'auto_hit', category: 'notes', score: 0.5, verified: false, auto: true,
            text: '自动关联命中文本', via: [], evidence: [],
          },
        ],
      };
    };
    const formatted = await related.execute({ doc_id: 'related_seed', limit: 10 }, exec);
    assert.match(formatted, /起点 \[doc\] 种子标签（本对话）/);
    assert.match(formatted, /相关概念（2）：相关概念一（别名一\/别名二）、无别名概念/);
    assert.match(formatted, /\[1\] \[notes\] confirmed_hit/);
    assert.match(formatted, /已确认/);
    assert.match(formatted, /关系路径：起点 --related_to--> 终点（已确认）；反向终点 <--part_of-- 反向起点（待确认）/);
    assert.match(formatted, /证据：证据甲；证据乙/);
    assert.match(formatted, /\[2\] \[notes\] auto_hit/);
    assert.match(formatted, /自动关联/);
  } finally {
    if (hadOwnRelatedDocs) MemoryStore.prototype.relatedDocs = originalRelatedDocs;
    else delete MemoryStore.prototype.relatedDocs;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('aim_skill reports missing inputs, search misses, bad imports, bad removals and unknown actions', async () => {
  const root = tempRoot();
  try {
    const memoryRoot = path.join(root, 'memory');
    const config = normalizeConfig({ root: memoryRoot, capabilityForget: true });
    const skill = getTool(config, 'aim_skill');

    assert.match(await skill.execute({ action: 'list' }), /技能库为空/);
    await assert.rejects(() => skill.execute({ action: 'search', query: '  ' }), /search 需要 query/);
    assert.match(await skill.execute({ action: 'search', query: '缺省关键词' }), /没有匹配的技能（共 0 个）/);
    await assert.rejects(() => skill.execute({ action: 'read', name: '  ' }), /read 需要 name/);
    await assert.rejects(() => skill.execute({ action: 'read', name: 'missing_skill' }), /没有名为 missing_skill 的技能/);
    await assert.rejects(() => skill.execute({ action: 'import', source: '' }), /source/);
    await assert.rejects(() => skill.execute({ action: 'import', source: path.join(root, 'missing-dir') }), /源路径不可读/);
    await assert.rejects(
      () => skill.execute({ action: 'remove', name: 'missing_skill', force: true }),
      /没有名为 missing_skill 的技能/,
    );
    await assert.rejects(() => skill.execute({ action: 'unknown' }), /未知 action：unknown/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('aim_skill imports resources, reads managed and external skills, lists missing descriptions and truncates long catalogs', async () => {
  const root = tempRoot();
  try {
    const memoryRoot = path.join(root, 'memory');
    const externalRoot = path.join(root, 'external-skills');
    const source = path.join(root, 'vendor', 'resource-skill');
    writeSkill(source, 'resource_skill', '带资源的技能', '# 正文\n\n按需读取资源。', { tags: ['resource'] });
    fs.mkdirSync(path.join(source, 'references'), { recursive: true });
    fs.writeFileSync(path.join(source, 'references', 'guide.md'), '# guide\n', 'utf8');
    writeSkill(path.join(externalRoot, 'external_skill'), 'external_skill', undefined, '外部正文');

    const config = normalizeConfig({
      root: memoryRoot,
      capabilityForget: true,
      skillDirs: [externalRoot],
    });
    const skill = getTool(config, 'aim_skill');
    const imported = await skill.execute({ action: 'import', source, name: 'renamed_resource' });
    assert.match(imported, /已导入技能 renamed_resource/);
    await assert.rejects(
      () => skill.execute({ action: 'import', source, name: 'renamed_resource' }),
      /已存在/,
    );
    const importedFromFile = await skill.execute({
      action: 'import', source: path.join(source, 'SKILL.md'), name: 'from_skill_file',
    });
    assert.match(importedFromFile, /已导入技能 from_skill_file/);

    const listed = await skill.execute({ action: 'list' });
    assert.match(listed, /renamed_resource — 带资源的技能/);
    assert.match(listed, /external_skill — （无描述）（外部只读）/);
    assert.match(listed, /技能库 \d+ 个/);

    const readManaged = await skill.execute({ action: 'read', name: 'renamed_resource' });
    assert.match(readManaged, /\[skill\] renamed_resource — 带资源的技能/);
    assert.match(readManaged, /来源：记忆根 skills\//);
    assert.match(readManaged, /按需读取资源/);
    assert.match(readManaged, /资源文件[\s\S]*references\/guide\.md/);

    const readExternal = await skill.execute({ action: 'read', name: 'external_skill' });
    assert.match(readExternal, /\[skill\] external_skill/);
    assert.match(readExternal, /来源：外部只读目录/);
    assert.match(readExternal, /外部正文/);

    for (let index = 0; index < 49; index += 1) {
      writeSkill(
        path.join(memoryRoot, 'skills', `catalog_${String(index).padStart(2, '0')}`),
        `catalog_${String(index).padStart(2, '0')}`,
        `目录技能 ${index}`,
        'catalog body',
      );
    }
    const longCatalog = await skill.execute({ action: 'list' });
    assert.match(longCatalog, /技能库 52 个（只列前 50 个）/);

    const noForce = await skill.execute({ action: 'remove', name: 'renamed_resource' });
    assert.match(noForce, /force=true/);
    const removed = await skill.execute({ action: 'remove', name: 'renamed_resource', force: true });
    assert.match(removed, /已删除技能 renamed_resource/);
    await assert.rejects(() => skill.execute({ action: 'read', name: 'renamed_resource' }), /没有名为 renamed_resource 的技能/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('aim_repair validates arguments and scans or diagnoses an empty DSH home', async () => {
  const root = tempRoot();
  const previousHome = process.env.DSH_HOME;
  try {
    process.env.DSH_HOME = path.join(root, 'dsh-home');
    const config = normalizeConfig({
      root: path.join(root, 'memory'),
      capabilityRepair: true,
    });
    const runtime = runtimeState();
    runtime.activeTurns.add('session-active-other');
    const repair = getTool(config, 'aim_repair', {}, runtime);
    const exec = { agent: { session: { id: 'session-caller', header: { cwd: root } } } };

    const scan = await repair.execute({ action: 'scan' }, exec);
    assert.match(scan, /没有在 .*sessions 下找到会话日志/);
    assert.match(await repair.execute({ action: 'scan', deep: true }, exec), /没有在 .*sessions 下找到会话日志/);
    const doctor = await repair.execute({ action: 'doctor', ghosts: 'keep', cache: 'keep' }, exec);
    assert.match(doctor, /会话存储体检/);
    assert.match(doctor, /会话 0 个/);
    await assert.rejects(() => repair.execute({ action: 'bogus' }, exec), /未知 action：bogus/);
    await assert.rejects(() => repair.execute({ action: 'repair' }, exec), /缺少会话 id 或日志路径/);
    await assert.rejects(() => repair.execute({ action: 'compact', session: '   ' }, exec), /缺少会话 id 或日志路径/);
    await assert.rejects(
      () => repair.execute({ action: 'repair', session: 'session-missing' }, exec),
      /没有找到会话 session-missing/,
    );
  } finally {
    restoreDshHome(previousHome);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('aim_repair scans, previews, compacts and blocks writes to active conversations', async (t) => {
  if (!zstdAvailable) {
    t.skip('node:zlib zstd is unavailable on this Node');
    return;
  }
  const root = tempRoot();
  const previousHome = process.env.DSH_HOME;
  try {
    process.env.DSH_HOME = path.join(root, 'dsh-home');
    const sessionsDir = path.join(process.env.DSH_HOME, 'sessions');
    writeSyntheticSessionLog(sessionsDir, eventsWithMisplacedNotice());
    const config = normalizeConfig({
      root: path.join(root, 'memory'),
      capabilityRepair: true,
    });
    const runtime = runtimeState();
    const repair = getTool(config, 'aim_repair', {}, runtime);
    const caller = { agent: { session: { id: 'session-other', header: { cwd: root } } } };
    const current = { agent: { session: { id: 'session-synthetic', header: { cwd: root } } } };

    const quick = await repair.execute({ action: 'scan' }, caller);
    assert.match(quick, /快速扫描 1 份/);
    const deep = await repair.execute({ action: 'scan', deep: true }, caller);
    assert.match(deep, /深度体检 1 份/);
    assert.match(deep, /结构损坏/);

    const dry = await repair.execute({ action: 'repair', session: 'session-synthetic', strategy: 'salvage' }, caller);
    assert.match(dry, /会话：session-synthetic/);
    assert.match(dry, /未写入，这是预演/);
    const compact = await repair.execute({ action: 'compact', session: 'session-synthetic' }, caller);
    assert.match(compact, /会话：session-synthetic/);
    await assert.rejects(
      () => repair.execute({ action: 'repair', session: 'session-synthetic', strategy: 'bogus' }, caller),
      /未知修复策略/,
    );

    runtime.activeTurns.add('session-synthetic');
    const active = await repair.execute({
      action: 'repair', session: 'session-synthetic', apply: true, strategy: 'salvage',
    }, caller);
    assert.match(active, /拒绝对仍在进行中的对话执行写回/);
    runtime.activeTurns.delete('session-synthetic');
    const self = await repair.execute({
      action: 'compact', session: 'session-synthetic', apply: true,
    }, current);
    assert.match(self, /拒绝对仍在进行中的对话执行写回/);
  } finally {
    restoreDshHome(previousHome);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('aim_context workstate and pin/unpin persist, replace and remove structured state', async () => {
  const root = tempRoot();
  try {
    const sessionId = 'session-workstate-extra';
    const exec = { agent: { session: { id: sessionId, header: { cwd: root } } }, turn: 7 };
    const context = getTool(normalizeConfig({ root }), 'aim_context');

    const empty = await context.execute({ action: 'workstate' }, exec);
    assert.match(empty, /工作集已更新（本对话）/);
    assert.match(empty, /当前工作集为空/);
    const updated = await context.execute({
      action: 'workstate',
      state: {
        files: ['src/release.js'],
        commands: ['npm run check'],
        todos: ['补分支覆盖'],
        pending: ['等待评审'],
        constraints: ['不要修改 lib'],
      },
    }, exec);
    assert.match(updated, /工作集已更新（本对话）/);
    assert.match(updated, /1 个文件、1 条命令、1 项待办、1 项待处理、1 条约束、0 个 pin/);
    assert.match(updated, /已改文件：src\/release\.js/);
    const store = new MemoryScopes(root).sessionStoreFor(sessionId, {}).store;
    assert.deepEqual(store.loadWorkState().files, ['src/release.js']);

    await assert.rejects(() => context.execute({ action: 'pin', text: '   ' }, exec), /pin 需要非空 text/);
    const pinned = await context.execute({ action: 'pin', text: '保留发布脚本' }, exec);
    assert.match(pinned, /已钉住从下一次清理续接包起保留的关键内容（本对话）/);
    const pinId = pinned.match(/pin_[a-f0-9]+/)?.[0];
    assert.ok(pinId);
    assert.equal(store.loadWorkState().pins[0].turn, 7);
    await context.execute({ action: 'pin', text: '零轮次回退到当前轮', turn: 0 }, exec);
    const zeroTurnPin = store.loadWorkState().pins.find((pin) => pin.text === '零轮次回退到当前轮');
    assert.equal(zeroTurnPin?.turn, 7);
    delete exec.turn;
    await context.execute({ action: 'pin', text: '没有轮次信息', turn: 0 }, exec);
    const noTurnPin = store.loadWorkState().pins.find((pin) => pin.text === '没有轮次信息');
    assert.equal(noTurnPin?.turn, null);

    await assert.rejects(() => context.execute({ action: 'unpin' }, exec), /unpin 需要 pin_id 或 text/);
    assert.match(await context.execute({ action: 'unpin', pin_id: pinId }, exec), /已取消 1 个 pin/);
    assert.equal(store.loadWorkState().pins.some((pin) => pin.id === pinId), false);
    assert.match(await context.execute({ action: 'unpin', text: '没有轮次信息' }, exec), /已取消 1 个 pin/);
    assert.match(await context.execute({ action: 'unpin', pin_id: 'missing_pin' }, exec), /没有匹配到要取消的 pin/);

    const status = await context.execute({ action: 'status' }, exec);
    assert.match(status, /工作集：1 个文件、1 条命令、1 项待办、1 项待处理、1 条约束、1 个 pin/);
    assert.match(status, /零轮次回退到当前轮/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('aim_context status covers compaction policy, pressure budgets, pending clears and cleanup records', async () => {
  const root = tempRoot();
  try {
    const sessionId = 'session-status-extra';
    const exec = { agent: { session: { id: sessionId, header: { cwd: root } } } };
    const scopes = new MemoryScopes(root);
    scopes.sessionStoreFor('session-hidden-extra', {});
    const store = scopes.sessionStoreFor(sessionId, {}).store;
    store.saveWorkState({
      files: ['src/status.js'],
      commands: ['npm test'],
      todos: ['查看 status'],
      pending: ['确认预算'],
      constraints: ['不要写 lib'],
      pins: [{ text: '保留这条 pin 的文字', turn: 2 }],
    });
    const runtime = runtimeState();
    let pressureThrows = false;
    const deps = {
      getService(name) {
        if (name === 'compaction') return { compactNow() {} };
        if (name === 'tokenMeter') {
          return {
            contextPressure() {
              if (pressureThrows) throw new Error('meter unavailable');
              return { pressureTokens: 300, contextWindow: 2000 };
            },
          };
        }
        return undefined;
      },
    };
    const config = normalizeConfig({
      root,
      topicalClear: false,
      autoEnabled: false,
      contextMaxTokens: 1000,
      contextUsagePercent: 80,
      restoreMaxChars: 5000,
      restoreReasoningChars: 0,
      stagingRetentionDays: 7,
      contextRetentionDays: 0,
      decisionRetentionDays: 0,
      autoDecisionRetentionDays: 0,
      keepRecentTurns: 2,
      maxClearTurns: 4,
      similarityThreshold: 0.42,
    });
    const context = getTool(config, 'aim_context', deps, runtime);
    let status = await context.execute({ action: 'status' }, exec);
    assert.match(status, /整段压缩（compaction 服务可用）/);
    assert.match(status, /相似度设置：阈值 0\.42，保留最近 2 轮/);
    assert.match(status, /恢复预算：单次 restore 最多注入 5000 字符/);
    assert.match(status, /其中最多 0 字符是存档推理摘录/);
    assert.match(status, /自动整理：关闭/);
    assert.match(status, /上下文占用：15%（300\/2000 tokens）（阈值 80% \/ 1000 tokens；上限约合窗口 50%，会先于 80% 触发）/);
    assert.match(status, /保留策略：staging 7 天/);
    assert.match(status, /contexts 不自动删除/);
    assert.match(status, /decisions 不自动删除/);
    assert.match(status, /自动活动记录 不自动删除/);
    assert.match(status, /当前对话：本对话/);
    assert.match(status, /工作集：1 个文件、1 条命令、1 项待办、1 项待处理、1 条约束、1 个 pin（保留这条 pin 的文字）/);
    assert.match(status, /最近清理：无记录/);
    assert.match(status, /待清理：否/);
    assert.match(status, /另有 1 个未对外开放/);

    runtime.pending.set(sessionId, { kind: 'manual', mode: 'immediate' });
    assert.match(await context.execute({ action: 'status' }, exec), /待清理：是（下一次模型请求前）/);
    runtime.pending.set(sessionId, 'c_pending');
    assert.match(await context.execute({ action: 'status' }, exec), /待清理：是（轮末）/);

    store.writeCompactionStatus({
      state: 'done',
      reason: '话题切换',
      turns: 2,
      cleared: 5,
      chars: 1200,
      kept: 3,
      at: '2026-01-02T03:04:05.000Z',
    });
    status = await context.execute({ action: 'status' }, exec);
    assert.match(status, /最近清理：done（话题切换），清出 2 轮 \/ 5 条 \/ 1200 字符，保留 3 轮 @ 2026-01-02T03:04:05\.000Z/);
    store.writeCompactionStatus({
      state: 'skipped',
      reason: '预算不足',
      compacted: 2,
      tokens: 123,
      noop: true,
      error: '压缩失败',
      at: '',
    });
    status = await context.execute({ action: 'status' }, exec);
    assert.match(status, /最近清理：skipped（预算不足），2 条 \/ 123 tokens，无可压缩历史（压缩失败）/);
    store.writeCompactionStatus({ state: 'idle', at: '' });
    status = await context.execute({ action: 'status' }, exec);
    assert.match(status, /最近清理：idle/);

    pressureThrows = true;
    status = await context.execute({ action: 'status' }, exec);
    assert.match(status, /上下文占用：未知（还没有请求记录）/);

    const noCompaction = getTool(normalizeConfig({
      root,
      topicalClear: false,
      autoEnabled: true,
      contextMaxTokens: 0,
    }), 'aim_context', {}, runtime);
    status = await noCompaction.execute({ action: 'status' }, exec);
    assert.match(status, /整段压缩（compaction 服务不可用）/);
    assert.match(status, /自动整理：开启/);
    assert.match(status, /绝对上限关闭/);
    assert.match(status, /上下文占用：未知（还没有请求记录）/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('aim_user show covers scoped filters, retired rows, tags and viewer sharing labels', async () => {
  const root = tempRoot();
  try {
    const config = normalizeConfig({ root, capabilityForget: true, userProfileInject: true });
    const user = getTool(config, 'aim_user');
    const execA = { agent: { session: { id: 'session-user-extra-a', header: { cwd: root } } } };
    const execB = { agent: { session: { id: 'session-user-extra-b', header: { cwd: root } } } };
    const execC = { agent: { session: { id: 'session-user-extra-c', header: { cwd: root } } } };

    const shared = await user.execute({
      action: 'remember',
      scope: 'shared',
      entries: [
        { text: '共享偏好：回答先给结论', category: 'preferences', confidence: 0.8, tags: ['ui', 'theme'] },
        { text: '共享禁忌：不要编造引用', category: 'boundaries' },
      ],
    }, execA);
    assert.match(shared, /用户层已更新（共享）：新增 2 条，合并 0 条/);
    assert.match(shared, /共享\/偏好/);
    assert.match(shared, /置信度 0\.80/);
    assert.match(shared, /模型推断（待确认）/);
    assert.match(shared, /标签 ui、theme/);
    assert.doesNotMatch(shared, /自动注入当前关闭/);

    const sharedId = shared.match(/u_[a-z0-9_]+/)?.[0];
    assert.ok(sharedId);
    const viewerOwn = await user.execute({
      action: 'remember',
      scope: 'viewers',
      viewers: ['session-user-extra-b'],
      entries: [{ text: '仅向 B 共享的角色设定', category: 'style' }],
    }, execA);
    assert.match(viewerOwn, /用户层已更新（指定共享）/);
    assert.match(viewerOwn, /对 1 个对话共享/);
    const viewerId = viewerOwn.match(/u_[a-z0-9_]+/)?.[0];
    assert.ok(viewerId);
    const sessionOwn = await user.execute({
      action: 'remember',
      scope: 'session',
      entries: [{ text: 'A 的本对话偏好', category: 'preferences' }],
    }, execA);
    assert.match(sessionOwn, /用户层已更新（本对话）/);

    const showViewerB = await user.execute({
      action: 'show', scope: 'viewers', viewers: ['session-user-extra-a'],
    }, execB);
    assert.match(showViewerB, /仅向 B 共享的角色设定/);
    assert.match(showViewerB, /来自「/);
    assert.match(showViewerB, /指定共享\/表达风格/);
    assert.doesNotMatch(showViewerB, /A 的本对话偏好/);
    assert.match(await user.execute({
      action: 'show', scope: 'viewers', viewers: ['session-user-extra-a'],
    }, execC), /用户层还是空的/);

    const showViewerA = await user.execute({
      action: 'show', scope: 'viewers', viewers: ['session-user-extra-b'],
    }, execA);
    assert.match(showViewerA, /仅向 B 共享的角色设定/);
    assert.match(showViewerA, /对 1 个对话共享/);
    assert.doesNotMatch(showViewerA, /共享偏好/);
    const showSessionA = await user.execute({ action: 'show', scope: 'session' }, execA);
    assert.match(showSessionA, /A 的本对话偏好/);
    assert.match(showSessionA, /仅向 B 共享的角色设定/);
    assert.doesNotMatch(showSessionA, /共享偏好/);
    const showSharedA = await user.execute({ action: 'show', scope: 'shared' }, execA);
    assert.match(showSharedA, /共享偏好/);
    assert.doesNotMatch(showSharedA, /A 的本对话偏好/);

    const updated = await user.execute({
      action: 'update', scope: 'shared', doc_id: sharedId, text: '共享偏好：先给结论再解释',
      category: 'style', confidence: 0.95, status: 'retired',
    }, execA);
    assert.match(updated, /已更新用户层条目（共享）/);
    assert.match(updated, /已停用/);
    assert.match(updated, /共享\/表达风格/);
    const hiddenRetired = await user.execute({ action: 'show', scope: 'shared' }, execA);
    assert.doesNotMatch(hiddenRetired, /先给结论再解释/);
    const shownRetired = await user.execute({ action: 'show', scope: 'shared', include_retired: true }, execA);
    assert.match(shownRetired, /共享偏好：先给结论再解释/);
    assert.match(shownRetired, /已停用/);
    const activeAgain = await user.execute({
      action: 'update', scope: 'shared', doc_id: sharedId, status: 'active',
    }, execA);
    assert.doesNotMatch(activeAgain, /已停用/);

    const updatedViewer = await user.execute({
      action: 'update', doc_id: viewerId, text: '仅向 B 共享的更新设定',
    }, execA);
    assert.match(updatedViewer, /已更新用户层条目（指定共享）/);
    assert.match(updatedViewer, /共享\/表达风格/);
    const allScopes = await user.execute({ action: 'show', scope: 'invalid', limit: 1 }, execA);
    assert.match(allScopes, /用户层（共享 \d+ 条 \/ 本对话 \d+ 条 \/ 指定共享 \d+ 条/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('aim_user remember covers rejection, merging, viewer validation, user confirmation and update/forget errors', async () => {
  const root = tempRoot();
  try {
    const config = normalizeConfig({ root, capabilityForget: true });
    const user = getTool(config, 'aim_user');
    const execA = { agent: { session: { id: 'session-user-writes-a', header: { cwd: root } } } };
    const execB = { agent: { session: { id: 'session-user-writes-b', header: { cwd: root } } } };
    const noSession = fakeExec(root);

    await assert.rejects(() => user.execute({ action: 'remember' }, execA), /remember 需要 entries 数组/);
    await assert.rejects(() => user.execute({ action: 'remember', entries: [] }, execA), /remember 需要 entries 数组/);
    const rejectedAll = await user.execute({
      action: 'remember',
      entries: [{ text: '' }, { text: 'x'.repeat(1000) }],
    }, execA);
    assert.match(rejectedAll, /没有写入：2 条为空或超长/);
    const mixed = await user.execute({
      action: 'remember',
      entries: [{ text: '有效偏好', category: 'preferences' }, { text: '' }],
    }, execA);
    assert.match(mixed, /新增 1 条，合并 0 条，拒绝 1 条/);
    assert.match(mixed, /自动注入当前关闭/);
    const merged = await user.execute({
      action: 'remember',
      entries: [{ text: '有效偏好', category: 'style', confidence: 0.9 }],
    }, execA);
    assert.match(merged, /新增 0 条，合并 1 条/);
    assert.match(merged, /（合并）/);

    await assert.rejects(
      () => user.execute({ action: 'remember', scope: 'viewers', viewers: ['other'], entries: [{ text: 'x' }] }, noSession),
      /scope=viewers 需要当前对话/,
    );
    await assert.rejects(
      () => user.execute({
        action: 'remember', scope: 'viewers', viewers: ['session-user-writes-a'], entries: [{ text: 'x' }],
      }, execA),
      /scope=viewers 需要至少一个其他对话/,
    );
    const defaultViewerScope = await user.execute({
      action: 'remember',
      viewers: ['session-user-writes-b'],
      entries: [{ text: '只共享给 B 的默认范围条目', category: 'style' }],
    }, execA);
    assert.match(defaultViewerScope, /用户层已更新（指定共享）/);
    assert.match(await user.execute({ action: 'show' }, execB), /只共享给 B 的默认范围条目/);

    const execWithUserMessage = {
      agent: {
        session: {
          id: 'session-user-writes-a',
          header: { cwd: root },
          ownEvents: () => [{
            seq: 1,
            type: 'user/message',
            data: {
              source: { kind: 'user' },
              content: [{ type: 'text', text: '记住：我喜欢简洁的回答，并且偏好深色主题。' }],
            },
          }],
        },
      },
    };
    const confirmed = await user.execute({
      action: 'remember',
      entries: [
        { text: '我喜欢简洁的回答', category: 'preferences', user_stated: true },
        { text: '偏好深色主题', category: 'preferences', user_stated: false },
      ],
    }, execWithUserMessage);
    assert.match(confirmed, /新增 2 条/);
    assert.match(confirmed, /用户确认/);
    assert.match(confirmed, /模型推断（待确认）/);
    const confirmedRow = await user.execute({ action: 'show', scope: 'session' }, execWithUserMessage);
    assert.match(confirmedRow, /我喜欢简洁的回答/);
    assert.match(confirmedRow, /用户确认/);

    await assert.rejects(() => user.execute({ action: 'update' }, execA), /update 需要 doc_id/);
    await assert.rejects(
      () => user.execute({ action: 'update', doc_id: 'missing_user_id', text: 'x' }, execA),
      /用户层没有条目 missing_user_id/,
    );
    await assert.rejects(() => user.execute({ action: 'forget' }, execA), /forget 需要 doc_id/);
    await assert.rejects(
      () => user.execute({ action: 'forget', doc_id: 'missing_user_id' }, execA),
      /用户层没有条目 missing_user_id/,
    );

    const forgetViewer = await user.execute({
      action: 'forget', doc_id: defaultViewerScope.match(/u_[a-z0-9_]+/)?.[0],
    }, execA);
    assert.match(forgetViewer, /已删除用户层条目 .*（指定共享 user\/profile\.json）/);
    await assert.rejects(
      () => user.execute({ action: 'forget', doc_id: defaultViewerScope.match(/u_[a-z0-9_]+/)?.[0] }, execA),
      /用户层没有条目/,
    );
    await assert.rejects(() => user.execute({ action: 'unknown' }, execA), /未知 action：unknown/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
