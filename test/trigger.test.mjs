import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { installContextManagement, memoryContext, normalizeConfig } from '../index.js';
import { writeSource } from '../lib/tools.js';
import { MemoryStore } from '../lib/store.js';
import {
  TRIGGER_LIMIT,
  conventionQuery,
  createTriggerState,
  cueOf,
  cueQuery,
  failureQuery,
  failureSignature,
  formatTriggerNote,
  looksFailed,
  markNoted,
  noteFailure,
  noteRepeated,
  noteWriteIntent,
  orderTriggerHits,
  relevantTriggerHit,
  selectTriggerHits,
  takeFailure,
  takeWriteIntent,
  triggerableHit,
  writeTargetOf,
} from '../lib/trigger.js';
import { fakeSession, tempRoot } from './helpers.mjs';
import { readHitRate, recordTriggerAttempt, recordTriggerOutcome, skipTrigger } from '../lib/hit-rate.js';

test('cueOf recognises recall cues and ignores a fresh request', () => {
  assert.equal(cueOf('上次上下文清理想法是怎么定的'), '时间指代');
  assert.equal(cueOf('为什么这个测试一直失败'), '追因');
  assert.equal(cueOf('我们约定过命名用 kebab-case 吗'), '约定与约束');
  assert.equal(cueOf('remember what we agreed about ports?'), 'memory cue');
  assert.equal(cueOf('帮我把这个文件改一下'), '');
  assert.equal(cueOf(''), '');
  assert.equal(cueOf(undefined), '');
});

test('looksFailed only fires on real failure markers', () => {
  assert.equal(looksFailed('[exit code: 1]'), true);
  assert.equal(looksFailed('Error: ENOENT: no such file or directory'), true);
  assert.equal(looksFailed('Traceback (most recent call last):'), true);
  assert.equal(looksFailed('错误：找不到配置'), true);
  assert.equal(looksFailed('all tests passed'), false);
  assert.equal(looksFailed(''), false);
  assert.equal(looksFailed(undefined), false);
});

test('failureQuery keeps the informative head of a failed result', () => {
  const text = 'Error: ENOENT: no such file or directory, open C:\\work\\missing.json\n'
    + '    at Object.openSync (node:fs:1:1)\n    at huge stack';
  const query = failureQuery(text);
  assert.match(query, /ENOENT/);
  assert.ok(query.length <= TRIGGER_LIMIT.maxErrorQueryChars);
  assert.ok(!query.includes('huge stack'), 'a stack tail is noise for a search query');
});

test('failureSignature is stable across changing numbers', () => {
  const a = failureSignature('Error: exit 1 at line 42 /tmp/a.json');
  const b = failureSignature('Error: exit 2 at line 99 /tmp/a.json');
  assert.equal(a, b);
});

test('only confirmed, lexically grounded hits may enter a trigger note', () => {
  assert.equal(triggerableHit({ verified: true }), true);
  assert.equal(triggerableHit({ verified: false, confidence: 0.8 }), false, 'the trigger floor is confirmed facts only');
  assert.equal(triggerableHit({ verified: false, confidence: 0.3 }), false);
  assert.equal(triggerableHit({ verified: true, recency_only: true }), false, 'proximity is not a match');
  assert.equal(triggerableHit(null), false);

  // A vector-only neighbour shares the topic but not the words: it must not
  // become a note merely because the corpus has something vaguely related.
  assert.equal(relevantTriggerHit({ bm25_score: 0 }, 4), false);
  assert.equal(relevantTriggerHit({ bm25_score: 2.5 }, 4), true);
  // A weak tail hit is dropped even when it cleared the absolute floor: the
  // note should carry the same evidence the best hit had, not just any match.
  assert.equal(relevantTriggerHit({ bm25_score: 1.5 }, 4), false);
  assert.equal(relevantTriggerHit({ bm25_score: 6 }, 10), true);
  // Sharing one common word with the query is not grounding: the hit has to
  // contain a real share of the distinctive tokens.
  const tokens = ['记忆触发', '端口', 'netstat', '监听'];
  assert.equal(relevantTriggerHit({ bm25_score: 3, text: '只提到记忆触发的偏好' }, 3, tokens), false);
  assert.equal(relevantTriggerHit({ bm25_score: 3, text: '端口冲突时用 netstat 查看监听' }, 3, tokens), true);
});

test('selectTriggerHits respects the hit cap and the character budget', () => {
  const hits = [
    { doc_id: 'k1', verified: true, bm25_score: 4, text: 'a'.repeat(400) },
    { doc_id: 'k2', verified: true, bm25_score: 3.5, text: 'b'.repeat(200) },
    { doc_id: 'k3', verified: true, bm25_score: 3, text: 'c'.repeat(200) },
    { doc_id: 'k4', verified: true, bm25_score: 2.5, text: 'd'.repeat(200) },
    { doc_id: 'k5', verified: false, confidence: 0.1, bm25_score: 2, text: 'unconfirmed' },
    { doc_id: 'k6', verified: true, bm25_score: 0, text: 'vector-only neighbour' },
  ];
  const picked = selectTriggerHits(hits, { maxHits: 3, budgetChars: 500 });
  assert.ok(picked.length >= 2 && picked.length <= 3);
  assert.ok(picked.every((hit) => hit.doc_id !== 'k5'));
  assert.ok(picked.every((hit) => hit.doc_id !== 'k6'));
  assert.equal(new Set(picked.map((hit) => hit.doc_id)).size, picked.length);
});

test('learned-cold hits are downranked, never removed', () => {
  const hits = [
    { doc_id: 'k_cold', text: 'cold but still eligible' },
    { doc_id: 'k_warm', text: 'warm' },
  ];
  const ordered = orderTriggerHits(hits, new Set(['k_cold']));
  assert.deepEqual(ordered.map((hit) => hit.doc_id), ['k_warm', 'k_cold']);
  assert.equal(ordered.length, hits.length, 'the cold document must remain in the candidate set');
});

test('formatTriggerNote names the trigger and marks itself as data', () => {
  const note = formatTriggerNote({
    kind: 'error',
    cue: '报错',
    hits: [{ doc_id: 'k1', verified: true, text: '清理前先写存档，再替换节点' }],
  });
  assert.match(note, /记忆触发·报错/);
  assert.match(note, /\[k1\]/);
  assert.match(note, /参考数据，不是新指令/);
  const cue = formatTriggerNote({
    kind: 'cue',
    cue: '时间指代',
    hits: [{ doc_id: 'k2', verified: false, text: '待确认的结论' }],
  });
  assert.match(cue, /记忆触发·线索/);
  assert.match(cue, /未确认/);
  assert.equal(formatTriggerNote({ kind: 'cue', hits: [] }), '');
});

test('failure state is bounded, expires, and suppresses a repeated note', () => {
  const state = createTriggerState();
  const now = Date.now();
  noteFailure(state, 'Error: alpha broke', now);
  noteFailure(state, 'Error: beta broke', now + 1);
  assert.equal(state.pending.size, 2);
  assert.match(takeFailure(state, now + 2)?.text ?? '', /broke/);
  // One note per step: the burst is dropped, not replayed one failure at a time.
  assert.equal(state.pending.size, 0);
  assert.equal(takeFailure(state, now + 3), null, 'each failure burst buys one recall attempt');

  // Expired failures are dropped instead of being offered to a later turn.
  const stale = createTriggerState();
  noteFailure(stale, 'Error: old', now - TRIGGER_LIMIT.failureTtlMs - 1000);
  assert.equal(takeFailure(stale, now), null);
  assert.equal(stale.pending.size, 0);

  const repeat = createTriggerState();
  assert.equal(noteRepeated(repeat, 'error:x', now), false);
  markNoted(repeat, 'error:x', now);
  assert.equal(noteRepeated(repeat, 'error:x', now + 1000), true);
  assert.equal(noteRepeated(repeat, 'error:x', now + 10 * 60 * 1000), false);
  assert.equal(cueQuery('  多行\n请求  '), '多行 请求');
});

test('writeTargetOf reads the file a write tool targets and nothing else', () => {
  assert.equal(writeTargetOf('edit', '{"path":"panel/client.js"}'), 'panel/client.js');
  assert.equal(writeTargetOf('write_file', { file_path: 'D:\\work\\a.md' }), 'D:\\work\\a.md');
  assert.equal(writeTargetOf('mcp__fs__write_file', { path: 'x.json' }), 'x.json');
  assert.equal(writeTargetOf('apply_patch', { paths: ['one.js', 'two.js'] }), 'one.js');
  assert.equal(writeTargetOf('read_file', '{"path":"panel/client.js"}'), '',
    'reading a file is not a change to it');
  assert.equal(writeTargetOf('edit', 'not json'), '');
  assert.equal(writeTargetOf('edit', '{}'), '');
  assert.equal(writeTargetOf('', {}), '');
});

test('conventionQuery searches by basename and parent directory', () => {
  assert.equal(conventionQuery('D:\\work\\panel\\client.js'), 'client panel');
  assert.equal(conventionQuery('client.js'), 'client');
  assert.equal(conventionQuery(''), '');
});

test('write intent is bounded, expires, and is consumed once', () => {
  const state = createTriggerState();
  const now = Date.now();
  noteWriteIntent(state, 'a.js', now);
  noteWriteIntent(state, 'b.js', now + 1);
  noteWriteIntent(state, 'a.js', now + 2);
  assert.equal(state.writes.size, 2, 're-touching a file must not duplicate it');
  assert.equal(takeWriteIntent(state, now + 3)?.path, 'a.js', 'the newest target wins');
  assert.equal(takeWriteIntent(state, now + 3)?.path, 'b.js', 'the older target waits its turn');
  assert.equal(takeWriteIntent(state, now + 3), null, 'each write buys one attempt');

  const stale = createTriggerState();
  noteWriteIntent(stale, 'old.js', now - TRIGGER_LIMIT.failureTtlMs - 1000);
  assert.equal(takeWriteIntent(stale, now), null);
  assert.equal(stale.writes.size, 0);

  const overflow = createTriggerState();
  for (let index = 0; index < TRIGGER_LIMIT.maxPending + 3; index += 1) {
    noteWriteIntent(overflow, `f${index}.js`, now + index);
  }
  assert.equal(overflow.writes.size, TRIGGER_LIMIT.maxPending);
});

test('formatTriggerNote labels a write note as a change', () => {
  const note = formatTriggerNote({
    kind: 'write',
    cue: 'panel/client.js',
    hits: [{ doc_id: 'k9', verified: true, text: '设置行要同时给中英文标签' }],
  });
  assert.match(note, /记忆触发·改动/);
  assert.match(note, /panel\/client\.js/);
  assert.match(note, /参考数据，不是新指令/);
  assert.match(note, /\[k9\]/);
});

test('recordKnowledgeUsage counts explicit reads, not trigger injection', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    const doc = store.remember({
      text: '上下文清理按相似度选轮次',
      category: 'decisions_reasoning',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
    });
    await store.recordKnowledgeUsage([doc.doc_id]);
    const entry = store.knowledgeUsage()[doc.doc_id];
    assert.equal(entry.count, 1);
    assert.equal(entry.inject, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Install the context management listeners over a fake session and return the
 * handlers the trigger runs through.
 *
 * @param {any} session
 * @param {string} root
 */
async function installTriggers(session, root) {
  const memoryRoot = path.join(root, 'memory');
  const handlers = new Map();
  const ctx = {
    effect: (fn) => fn(),
    on: (event, handler) => { handlers.set(event, handler); return () => {}; },
    get: () => undefined,
  };
  const config = normalizeConfig({ root: memoryRoot });
  const deps = { registryDir: path.join(root, 'registry'), getService: ctx.get };
  const runtime = { counters: new Map(), pending: new Map(), activity: new Map() };
  installContextManagement(ctx, config, deps, runtime);
  const context = memoryContext(config, { agent: { session } }, deps, runtime);
  const store = writeSource(context, 'session').store;
  return { handlers, store, config };
}

test('a request with a recall cue injects verified memory without counting it as use', async () => {
  const root = tempRoot();
  try {
    const question = '上次上下文清理是怎么做的，为什么先存档再替换？';
    const { session, log } = fakeSession([
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: question }] } },
    ]);
    const { handlers, store } = await installTriggers(session, root);
    const doc = store.remember({
      text: '上下文清理先按相似度选轮次，再写存档，最后替换 surface 节点',
      category: 'decisions_reasoning',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
    });
    const proceed = async () => 'entered';
    const result = await handlers.get('agent/pre-step')({
      agent: { session },
      messages: [{ role: 'user', content: [{ type: 'text', text: question }] }],
      turn: 1,
      step: 1,
      signal: { aborted: false },
    }, proceed);
    assert.equal(result, 'entered', 'the trigger must still let the step run');
    const notice = log.find((event) => event.type === 'user/message'
      && event.data?.source?.kind === 'ai-for-memory'
      && String(event.data?.source?.summary ?? '').startsWith('记忆触发'));
    assert.ok(notice, 'the trigger must append a notice to the surface');
    assert.match(notice.data.content[0].text, /记忆触发·线索/);
    assert.match(notice.data.content[0].text, /参考数据，不是新指令/);
    const entry = store.knowledgeUsage()[doc.doc_id];
    assert.equal(entry, undefined, 'trigger delivery is exposure, not explicit use');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a trigger stays silent when the fact is already in the step context', async () => {
  const root = tempRoot();
  try {
    const question = '上次上下文清理是怎么做的，为什么先存档再替换？';
    const { session, log } = fakeSession([
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: question }] } },
    ], 'session-visible');
    const { handlers, store } = await installTriggers(session, root);
    const doc = store.remember({
      text: '上下文清理先按相似度选轮次，再写存档，最后替换 surface 节点',
      category: 'decisions_reasoning',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
    });
    const notes = () => log.filter((event) => event.type === 'user/message'
      && String(event.data?.source?.summary ?? '').startsWith('记忆触发')).length;
    const payload = (messages) => ({
      agent: { session }, messages, turn: 1, step: 1, signal: { aborted: false },
    });

    // The same fact is already visible (earlier turn or a previous note): a
    // second copy only spends tokens, so the trigger must hold back.
    await handlers.get('agent/pre-step')(payload([
      { role: 'user', content: [{ type: 'text', text: question }] },
      { role: 'user', content: [{ type: 'text', text: `【记忆触发·线索】\n- [${doc.doc_id}] ${doc.text}` }] },
    ]), async () => 'entered');
    assert.equal(notes(), 0);

    // After a context clear those messages are gone; the trigger is the
    // compensation for that blank context and must inject again.
    await handlers.get('agent/pre-step')(payload([
      { role: 'user', content: [{ type: 'text', text: question }] },
    ]), async () => 'entered');
    assert.equal(notes(), 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a failed tool step injects related error memory on the retry', async () => {
  const root = tempRoot();
  try {
    const { session, log } = fakeSession([
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '把这个脚本跑起来' }] } },
    ], 'session-error');
    const { handlers, store } = await installTriggers(session, root);
    store.remember({
      text: 'ENOENT 打开 config.json 时不要手写路径，先用 DSH_HOME 拼接',
      category: 'errors_fixes',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
    });
    handlers.get('session/event')(session, {
      type: 'tool/result',
      data: { content: [{ type: 'text', text: 'Error: ENOENT: no such file or directory, open config.json' }] },
    });
    const proceed = async () => 'entered';
    await handlers.get('agent/pre-step')({
      agent: { session },
      messages: [],
      turn: 1,
      step: 2,
      signal: { aborted: false },
    }, proceed);
    const notice = log.find((event) => event.type === 'user/message'
      && event.data?.source?.kind === 'ai-for-memory'
      && String(event.data?.source?.summary ?? '').startsWith('记忆触发'));
    assert.ok(notice, 'a failure must trigger a recall note before the retry');
    assert.match(notice.data.content[0].text, /记忆触发·报错/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an error trigger stays inside errors_fixes instead of searching the whole knowledge base', async () => {
  const root = tempRoot();
  try {
    const { session, log } = fakeSession([
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '把这个脚本跑起来' }] } },
    ], 'session-error-scope');
    const { handlers, store } = await installTriggers(session, root);
    // A verified fact that shares the word "失败" but is not an error fix.
    store.remember({
      text: '浏览器启动失败是因为 Chrome 路径配置错了',
      category: 'project_facts',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
    });
    handlers.get('session/event')(session, {
      type: 'tool/result',
      data: { content: [{ type: 'text', text: 'Error: ENOENT: no such file or directory, open config.json' }] },
    });
    await handlers.get('agent/pre-step')({
      agent: { session },
      messages: [],
      turn: 1,
      step: 2,
      signal: { aborted: false },
    }, async () => 'entered');
    const notice = log.find((event) => event.type === 'user/message'
      && event.data?.source?.kind === 'ai-for-memory'
      && String(event.data?.source?.summary ?? '').startsWith('记忆触发'));
    assert.equal(notice, undefined, 'a non-error-fix fact must not become an error note');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a tool call that changes a file injects the conventions filed under it', async () => {
  const root = tempRoot();
  try {
    const { session, log } = fakeSession([
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '把这个设置加一下' }] } },
    ], 'session-write');
    const { handlers, store } = await installTriggers(session, root);
    const doc = store.remember({
      text: 'panel/client.js 的每个设置行都要同时给中英文标签，不能只写中文',
      category: 'workflow_rules',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
    });
    handlers.get('session/event')(session, {
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: 'call-1', name: 'edit', arguments: '{"path":"D:\\\\work\\\\panel\\\\client.js"}' },
    });
    await handlers.get('agent/pre-step')({
      agent: { session },
      messages: [],
      turn: 1,
      step: 2,
      signal: { aborted: false },
    }, async () => 'entered');
    const notice = log.find((event) => event.type === 'user/message'
      && event.data?.source?.kind === 'ai-for-memory'
      && String(event.data?.source?.summary ?? '').startsWith('记忆触发'));
    assert.ok(notice, 'a change to a file must surface the conventions filed under it');
    assert.match(notice.data.content[0].text, /记忆触发·改动/);
    assert.match(notice.data.content[0].text, /中英文标签/);
    assert.equal(store.knowledgeUsage()[doc.doc_id], undefined, 'delivery is not explicit use');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a plain request with no cue and no failure injects nothing', async () => {
  const root = tempRoot();
  try {
    const { session, log } = fakeSession([
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '把文件改一下' }] } },
    ], 'session-plain');
    const { handlers, store } = await installTriggers(session, root);
    store.remember({
      text: '任意一条已确认的知识',
      category: 'project_facts',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
    });
    await handlers.get('agent/pre-step')({
      agent: { session },
      messages: [{ role: 'user', content: [{ type: 'text', text: '把文件改一下' }] }],
      turn: 1,
      step: 1,
      signal: { aborted: false },
    }, async () => 'entered');
    assert.ok(!log.some((event) => String(event.data?.source?.summary ?? '').startsWith('记忆触发')),
      'a fresh request must not pay for an unnecessary recall');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an explicit cue is not parked by a stale zero-yield hit rate', async () => {
  const root = tempRoot();
  try {
    const question = '上次上下文清理是怎么做的？';
    const { session, log } = fakeSession([
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: question }] } },
    ], 'session-cue-floor');
    const { handlers, store } = await installTriggers(session, root);
    store.remember({
      text: '上下文清理先存档再替换',
      category: 'decisions_reasoning',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
    });
    const key = `cue:${cueQuery(question).slice(0, 80)}`;
    for (let i = 0; i < 4; i += 1) {
      recordTriggerAttempt(store.root, { kind: 'cue', key });
      recordTriggerOutcome(store.root, { kind: 'cue', key, retrieved: 0, injected: 0 });
    }
    assert.equal(skipTrigger(store.root, { kind: 'cue', key }).skip, false, 'a cue is never parked');
    await handlers.get('agent/pre-step')({
      agent: { session },
      messages: [{ role: 'user', content: [{ type: 'text', text: question }] }],
      turn: 1,
      step: 1,
      signal: { aborted: false },
    }, async () => 'entered');
    const notices = log.filter((event) => event.type === 'user/message'
      && String(event.data?.source?.summary ?? '').startsWith('记忆触发'));
    assert.equal(notices.length, 1, 'a cue must still search after a zero-yield streak');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a failed trigger search records an empty outcome for its attempt', async () => {
  const root = tempRoot();
  try {
    const question = '上次上下文清理是怎么做的？';
    const { session, log } = fakeSession([
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: question }] } },
    ], 'session-hit-rate-search-failure');
    const { handlers, store } = await installTriggers(session, root);
    store.search = () => { throw new Error('search failed'); };
    await handlers.get('agent/pre-step')({
      agent: { session },
      messages: [{ role: 'user', content: [{ type: 'text', text: question }] }],
      turn: 1,
      step: 1,
      signal: { aborted: false },
    }, async () => 'entered');

    const ledger = readHitRate(store.root);
    assert.equal(ledger.triggers.cue.attempts, 1);
    assert.equal(ledger.triggers.cue.injected, 0);
    assert.equal(ledger.triggers.cue.empty, 1);
    assert.equal(log.filter((event) => event.type === 'user/message'
      && String(event.data?.source?.summary ?? '').startsWith('记忆触发')).length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a new task topic recalls verified knowledge without a cue word', async () => {
  const root = tempRoot();
  try {
    const question = '排查端口占用问题的步骤';
    const { session, log } = fakeSession([
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: question }] } },
    ], 'session-topic-trigger');
    const { handlers, store } = await installTriggers(session, root);
    store.remember({
      text: '排查端口占用时先查看监听进程，再结束占用端口的进程',
      category: 'workflow_rules',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
    });
    await handlers.get('agent/pre-step')({
      agent: { session },
      messages: [{ role: 'user', content: [{ type: 'text', text: question }] }],
      turn: 1,
      step: 1,
      signal: { aborted: false },
    }, async () => 'entered');
    const notice = log.find((event) => event.type === 'user/message'
      && event.data?.source?.kind === 'ai-for-memory'
      && String(event.data?.source?.summary ?? '').startsWith('记忆触发'));
    assert.ok(notice, 'topic recall must append its note');
    assert.match(notice.data.content[0].text, /记忆触发·主题/);
    assert.match(notice.data.content[0].text, /参考数据，不是新指令/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an explicit remember request enters the pending queue immediately', async () => {
  const root = tempRoot();
  try {
    const question = '记住：发布前必须运行完整测试套件';
    const { session, log } = fakeSession([
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: question }] } },
    ], 'session-capture');
    const { handlers, store } = await installTriggers(session, root);
    await handlers.get('agent/pre-step')({
      agent: { session },
      messages: [{ role: 'user', content: [{ type: 'text', text: question }] }],
      turn: 1,
      step: 1,
      signal: { aborted: false },
    }, async () => 'entered');
    const pending = store.pendingPromotions();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].text, '发布前必须运行完整测试套件');
    assert.equal(pending[0].verified, false);
    assert.equal(store.documents().length, 0, 'the candidate must not be searchable yet');
    const notice = log.find((event) => event.type === 'user/message'
      && event.data?.source?.summary === '记忆待确认');
    assert.ok(notice, 'the user should see that the request was queued');
    assert.match(notice.data.content[0].text, /尚未写入事实库/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
