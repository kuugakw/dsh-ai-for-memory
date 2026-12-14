#!/usr/bin/env node
/**
 * Public, dependency-free measurement of what the plugin appends to each turn.
 *
 * It drives the real `agent/pre-step` hooks and the real `MemoryStore`, then
 * reads the same `metrics/turn-injection.json` ledger the panel uses. No model
 * or DSH host is required. Token values are the plugin's estimates (DSH
 * tokenMeter when available, otherwise the documented CJK/Latin heuristic);
 * characters and blocks are exact.
 *
 * Usage:
 *   node scripts/bench-injection.mjs
 *   npm run bench:injection -- --json > injection-report.json
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { installContextManagement, memoryContext, normalizeConfig } from '../index.js';
import { writeSource } from '../lib/tools.js';
import {
  injectionStats, readTurnInjection,
} from '../lib/injection-metrics.js';
import { UserProfile } from '../lib/user-profile.js';

const jsonMode = process.argv.includes('--json');
if (jsonMode) {
  // The plugin's normal logging uses console.info; keep stdout machine-readable.
  const toStderr = (...args) => process.stderr.write(`${args.join(' ')}\n`);
  console.log = toStderr;
  console.info = toStderr;
}
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-injection-bench-'));
const previousHome = process.env.DSH_HOME;
process.env.DSH_HOME = path.join(work, 'dsh-home');

const SURFACE_TYPES = new Set([
  'system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result',
]);

/** Minimal DSH session stand-in: event log, surface nodes, replace operations. */
function makeSession(root, id) {
  const log = [];
  const nodes = [];
  return {
    id,
    header: { cwd: root },
    ownEvents: () => log.slice(),
    surface: { nodes },
    eventAt: (seq) => log[seq],
    deriveEventMessage: (event) => {
      if (!event) return null;
      if (event.type === 'user/message') return event.data;
      if (event.type === 'assistant/message') return event.data.message ?? null;
      return null;
    },
    append(type, data, options = {}) {
      const seq = log.length;
      log.push({ seq, type, data, ...options });
      const op = options.surfaceOp;
      if (op && op.op === 'replace') {
        const start = nodes.indexOf(op.startSeq);
        const end = nodes.indexOf(op.endSeq);
        assert.ok(start >= 0 && end >= start, `replace range ${op.startSeq}-${op.endSeq}`);
        nodes.splice(start, end - start + 1, seq);
      } else if (SURFACE_TYPES.has(type)) {
        nodes.push(seq);
      }
      return { seq };
    },
  };
}

function injectedTextChars(message) {
  const blocks = Array.isArray(message?.content) ? message.content : [];
  let chars = 0;
  let blocksCount = 0;
  for (const block of blocks) {
    if (typeof block?.text === 'string' && block.text !== '') {
      chars += block.text.length;
      blocksCount += 1;
    }
  }
  return { chars, blocks: blocksCount };
}

function makeHarness(memoryRoot, options = {}) {
  const handlers = new Map();
  const ctx = {
    effect: (fn) => fn(),
    on: (event, handler) => { handlers.set(event, handler); return () => {}; },
    get: () => undefined,
  };
  const config = normalizeConfig({
    root: memoryRoot,
    toolsMode: 'full',
    ...options,
  });
  const runtime = { counters: new Map(), pending: new Map(), activity: new Map() };
  installContextManagement(ctx, config, {
    registryDir: path.join(memoryRoot, '..', 'registry'),
    getService: ctx.get,
  }, runtime);
  return { config, handlers, ctx, runtime };
}

async function runTurns({ memoryRoot, scenario, turns, options = {}, seed = null }) {
  const { config, handlers, runtime } = makeHarness(memoryRoot, options);
  const session = makeSession(memoryRoot, `bench-${scenario}`);
  const appended = [];
  const originalAppend = session.append.bind(session);
  session.append = (type, data, extra = {}) => {
    const sourceKind = data?.source?.kind;
    if (sourceKind === 'ai-for-memory') {
      const size = injectedTextChars(data);
      appended.push({
        turn: extra.turn ?? null,
        chars: size.chars,
        blocks: size.blocks,
        summary: data.source?.summary ?? '',
      });
    }
    return originalAppend(type, data, extra);
  };

  const context = memoryContext(config, { agent: { session } }, {
    registryDir: path.join(memoryRoot, '..', 'registry'),
    getService: () => undefined,
  }, runtime);
  const store = writeSource(context, 'session').store;
  if (seed) await seed({ store, config, runtime, session });

  const onSessionEvent = handlers.get('session/event');
  const preStep = handlers.get('agent/pre-step');
  const rows = [];
  for (const [index, question] of turns.entries()) {
    const turn = index + 1;
    const userEvent = {
      role: 'user',
      content: [{ type: 'text', text: question }],
    };
    await onSessionEvent(session, { type: 'turn/start', data: { turn } });
    session.append('user/message', userEvent);
    const before = appended.length;
    await preStep({
      agent: { session },
      messages: [userEvent],
      turn,
      step: 1,
      signal: { aborted: false },
    }, async () => {});
    await onSessionEvent(session, { type: 'turn/end', data: { turn } });
    const newInjected = appended.slice(before);
    // The real ledger is written at turn/end. `store.root` is the session
    // scope root used by recordTurnInjection().
    const samples = readTurnInjection(store.root);
    const sample = samples[samples.length - 1] ?? null;
    if (sample) {
      sample.actualChars = newInjected.reduce((sum, row) => sum + row.chars, 0);
      sample.actualBlocks = newInjected.reduce((sum, row) => sum + row.blocks, 0);
      sample.summaries = [...new Set(newInjected.map((row) => row.summary).filter(Boolean))];
      assert.equal(sample.actualChars, sample.chars,
        `turn ${turn}: ledger chars ${sample.chars} != appended chars ${sample.actualChars}`);
      assert.equal(sample.actualBlocks, sample.blocks,
        `turn ${turn}: ledger blocks ${sample.blocks} != appended blocks ${sample.actualBlocks}`);
      rows.push(sample);
    }
  }
  return {
    scenario,
    config: {
      userProfileInject: config.userProfileInject === true,
      userProfileInjectChars: config.userProfileInjectChars,
      memoryTrigger: config.memoryTrigger !== false,
    },
    samples: rows,
    stats: injectionStats(store.root),
    appended,
  };
}

function seedKnowledge(store, docs) {
  for (const doc of docs) {
    store.remember({
      text: doc.text,
      category: doc.category ?? 'decisions_reasoning',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
    });
  }
}

function makeScenarioRoot(name) {
  const root = path.join(work, name);
  fs.mkdirSync(root, { recursive: true });
  return root;
}

const reports = [];
try {
  reports.push(await runTurns({
    memoryRoot: makeScenarioRoot('no-memory'),
    scenario: 'no-memory',
    turns: [
      '解释一下数据库索引的选择性',
      '晚餐吃火锅还是烧烤',
      '怎么写一个幂等的 HTTP 接口',
      '继续刚才的话题',
    ],
  }));

  const triggerDocs = [
    {
      text: '上下文清理先按相似度选轮次，再写存档，最后替换 surface 节点',
      category: 'decisions_reasoning',
    },
    {
      text: '发布前必须跑完整测试套件、lint、typecheck 和覆盖率门禁',
      category: 'project_facts',
    },
  ];
  reports.push(await runTurns({
    memoryRoot: makeScenarioRoot('trigger'),
    scenario: 'trigger',
    turns: [
      '上次上下文清理是怎么做的，为什么先存档再替换？',
      '发布前要跑哪些测试，为什么？',
      '继续按相似度清理上下文',
      '发布前必须跑什么？',
      '上次那个上下文清理流程再讲一遍',
      '继续刚才的话题',
    ],
    seed: ({ store }) => seedKnowledge(store, triggerDocs),
  }));

  reports.push(await runTurns({
    memoryRoot: makeScenarioRoot('profile'),
    scenario: 'profile',
    options: { userProfileInject: true, userProfileInjectChars: 400 },
    turns: [
      '帮我写发布说明',
      '继续写发布说明',
      '再检查一遍发布说明',
    ],
    seed: ({ config }) => {
      const profile = new UserProfile(config.root);
      profile.remember([
        { text: '用户喜欢先给结论，再给依据', verified: true },
        { text: '回答默认使用中文', verified: true },
      ], { source: 'user' });
    },
  }));

  reports.push(await runTurns({
    memoryRoot: makeScenarioRoot('profile-trigger'),
    scenario: 'profile+trigger',
    options: { userProfileInject: true, userProfileInjectChars: 400 },
    turns: [
      '上次上下文清理是怎么做的，为什么先存档再替换？',
      '发布前要跑哪些测试，为什么？',
      '继续写发布说明',
    ],
    seed: ({ store, config }) => {
      seedKnowledge(store, triggerDocs);
      const profile = new UserProfile(config.root);
      profile.remember([{ text: '用户喜欢先给结论，再给依据', verified: true }], { source: 'user' });
    },
  }));

  const report = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    estimator: 'plugin fallback token estimate (CJK 1 token/char; Latin/code ~4 chars/token)',
    precision: { chars: 'exact', blocks: 'exact', tokens: 'estimated' },
    scenarios: reports,
  };
  if (jsonMode) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    for (const scenario of reports) {
      const stats = scenario.stats;
      console.log(`\n[${scenario.scenario}] samples=${stats.samples} zeroTurns=${stats.zeroTurns} `
        + `tokens(p50/p95/max)=${stats.tokens.p50}/${stats.tokens.p95}/${stats.tokens.max} `
        + `chars(total/max)=${stats.chars.total}/${stats.chars.max}`);
      for (const sample of scenario.samples) {
        const sources = Object.entries(sample.bySource)
          .map(([source, row]) => `${source}:${row.tokens}t/${row.chars}c/${row.blocks}b`)
          .join(' ');
        console.log(`  turn ${sample.turn}: ${sample.tokens}t ${sample.chars}c ${sample.blocks}b`
          + `${sample.actualChars !== undefined ? ` actual=${sample.actualChars}c/${sample.actualBlocks}b` : ''}`
          + `${sources ? ` [${sources}]` : ''}`);
      }
    }
  }
} finally {
  if (previousHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previousHome;
  fs.rmSync(work, { recursive: true, force: true });
}
