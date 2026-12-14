#!/usr/bin/env node
/**
 * Targeted answer-level probes for the two retrieval paths that the fixed
 * 20-question bench-answer dataset cannot exercise:
 * - recency gating: a follow-up query with zero lexical overlap reaches a
 *   recent target only when the recency channel is active;
 * - SQL routing: an aggregation query goes through route=auto and must yield
 *   the SQL count instead of a vector top-K guess.
 *
 * The same model/chat parameters as bench-answer are used; the probe is small
 * and deterministic, not a replacement for the 20-question benchmark.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MemoryStore } from '../lib/store.js';
import { chat, normalizeExternal } from '../lib/external.js';
import {
  buildAnswerMessages, formatAnswerContext, judgeAnswer,
} from './answer-eval.mjs';
import { createTools, memoryContext, normalizeConfig } from '../index.js';
import { writeSource } from '../lib/tools.js';

const argValue = (/** @type {string} */ name, fallback = '') => {
  const prefix = `--${name}=`;
  const found = process.argv.find((value) => value.startsWith(prefix));
  return found === undefined ? fallback : found.slice(prefix.length);
};
const JSON_OUT = process.argv.includes('--json');
if (JSON_OUT) {
  const toStderr = (...args) => process.stderr.write(`${args.join(' ')}\n`);
  console.log = toStderr;
  console.info = toStderr;
}
const DRY_RUN = process.argv.includes('--dry-run');
const CHAT_BASE = argValue('chat-base', process.env.AIM_CHAT_BASE_URL ?? '');
const CHAT_MODEL = argValue('chat-model', process.env.AIM_CHAT_MODEL ?? '');
const CHAT_KEY = argValue('chat-key', process.env.AIM_CHAT_API_KEY ?? '');
const MAX_TOKENS = Math.max(1, Number(argValue('max-tokens', '256')) || 256);
const REASONING = argValue('reasoning-effort', '').trim();
const external = DRY_RUN ? null : normalizeExternal({
  baseUrl: CHAT_BASE,
  model: CHAT_MODEL,
  apiKey: CHAT_KEY,
  timeoutMs: 120000,
});

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-answer-paths-'));
const previousHome = process.env.DSH_HOME;
process.env.DSH_HOME = path.join(work, 'dsh-home');

function writeKnowledgeDoc(root, input) {
  const dir = path.join(root, 'knowledge');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${input.doc_id}.json`), `${JSON.stringify(input)}\n`);
}

function knowledgeDoc(docId, text, updatedAt, category = 'project_facts') {
  return {
    schema_version: 2,
    doc_id: docId,
    text,
    category,
    source: 'user-confirmed',
    tags: [],
    url: '',
    confidence: 0.9,
    provenance: 'user',
    confirmed: true,
    verified: true,
    evidence: [],
    changes: [],
    created_at: updatedAt,
    updated_at: updatedAt,
    revision: 1,
  };
}

function makeSession(root, id) {
  const log = [];
  return {
    id,
    header: { cwd: root },
    ownEvents: () => log.slice(),
    append(type, data) {
      log.push({ seq: log.length, type, data });
      return { seq: log.length - 1 };
    },
  };
}

async function answer(question, context, rubric, prior = []) {
  const messages = buildAnswerMessages(question, context);
  if (prior.length > 0) messages.splice(1, 0, ...prior);
  if (DRY_RUN) return { answer: '', correct: false, contextChars: context.length, dry: true };
  const result = await chat(external, {
    messages,
    temperature: 0,
    maxTokens: MAX_TOKENS,
    ...(REASONING !== '' ? { reasoningEffort: REASONING } : {}),
  });
  if (result.ok !== true) {
    return { answer: '', correct: false, error: result.error ?? 'chat failed', contextChars: context.length };
  }
  const text = String(result.text ?? '').trim();
  return {
    answer: text,
    correct: judgeAnswer(text, rubric).correct,
    contextChars: context.length,
  };
}

const rows = [];
try {
  // 1. Follow-up recency gating: the target has zero overlapping content terms
  // with the query; only the recency channel can bring it into top-K.
  const recencyRoot = path.join(work, 'recency');
  const recent = new Date().toISOString();
  const old = '2026-01-01T00:00:00.000Z';
  writeKnowledgeDoc(recencyRoot, knowledgeDoc(
    'k_recent_fix',
    '端口被占用时，先结束旧进程，再重启本地服务。',
    recent,
    'errors_fixes',
  ));
  for (let index = 0; index < 4; index += 1) {
    writeKnowledgeDoc(recencyRoot, knowledgeDoc(
      `k_old_${index}`,
      `这个问题需要先收集日志，再联系负责人处理，编号 ${index}。`,
      old,
      'errors_fixes',
    ));
  }
  const recencyStore = new MemoryStore(recencyRoot).init();
  const recencyQuestion = '刚才那个问题怎么修？';
  const followRubric = { required: [['结束旧进程|旧进程|重启']], forbidden: [] };
  for (const recencyWeight of [0, 0.35]) {
    const hits = recencyStore.search(recencyQuestion, {
      mode: 'bm25',
      topK: 5,
      recencyWeight,
    });
    const context = formatAnswerContext(hits, { maxDocs: 5 });
    const result = await answer(recencyQuestion, context, followRubric, [
      { role: 'user', content: '端口被占用时怎么处理？' },
    ]);
    rows.push({
      probe: 'followup-recency',
      recencyWeight,
      question: recencyQuestion,
      target: 'k_recent_fix',
      rank: hits.findIndex((hit) => hit.doc_id === 'k_recent_fix') + 1 || null,
      hit: hits.some((hit) => hit.doc_id === 'k_recent_fix'),
      contextDocIds: hits.map((hit) => hit.doc_id),
      ...result,
    });
  }

  // 2. SQL routing: seven project_facts documents; the aggregation answer is 7.
  const routeRoot = path.join(work, 'route');
  const routeConfig = normalizeConfig({ root: routeRoot, toolsMode: 'full' });
  const ctx = {
    effect: (fn) => fn(),
    on: () => () => {},
    get: () => undefined,
  };
  const runtime = {
    counters: new Map(),
    pending: new Map(),
    activity: new Map(),
    citationLedger: new Map(),
  };
  const deps = { registryDir: path.join(work, 'registry'), getService: ctx.get };
  const session = makeSession(work, 'bench-answer-paths');
  const context = memoryContext(routeConfig, { agent: { session } }, deps, runtime);
  const store = writeSource(context, 'session').store;
  const routeFacts = [
    '本地服务端口固定为 8081',
    '发布前必须跑完整测试',
    'SQLite 只是可选镜像',
    'GitHub token 写入前脱敏',
    'MCP 默认关闭',
    '上下文清理先存档',
    'restore 按预算分批',
  ];
  for (let index = 0; index < 7; index += 1) {
    store.remember({
      doc_id: `k_route_session_${index}`,
      text: `路由验收项目事实 ${index}：${routeFacts[index]}。`,
      category: 'project_facts',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
    });
  }
  const searchTool = createTools(routeConfig, deps, runtime).find((tool) => tool.name === 'aim_search');
  if (!searchTool) throw new Error('aim_search missing');
  const routeQuestion = '项目事实有多少条？';
  const routeRubric = { required: [['7|七']], forbidden: [] };
  for (const route of ['auto', 'vector']) {
    const text = await searchTool.execute({
      query: routeQuestion,
      scope: 'session',
      route,
      top_k: 5,
    }, { agent: { session } });
    const result = await answer(routeQuestion, String(text), routeRubric);
    rows.push({
      probe: 'sql-route',
      route,
      question: routeQuestion,
      expectedCount: 7,
      contextDocIds: [],
      ...(DRY_RUN ? { contextPreview: String(text).slice(0, 1200) } : {}),
      ...result,
    });
  }

  const report = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    model: { base: CHAT_BASE, model: CHAT_MODEL },
    dryRun: DRY_RUN,
    rows,
  };
  if (JSON_OUT) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    for (const row of rows) {
      console.log(`${row.probe} ${row.recencyWeight !== undefined ? `recencyWeight=${row.recencyWeight}` : `route=${row.route}`}: `
        + `hit=${row.hit ?? '—'} correct=${row.correct}${row.answer ? ` answer=${JSON.stringify(row.answer.slice(0, 120))}` : ''}`);
    }
  }
} finally {
  if (previousHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previousHome;
  fs.rmSync(work, { recursive: true, force: true });
}
