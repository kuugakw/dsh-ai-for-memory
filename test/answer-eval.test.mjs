import test from 'node:test';
import assert from 'node:assert/strict';

import { QUERIES } from '../scripts/recall-dataset.mjs';
import { ANSWER_RUBRICS } from '../scripts/answer-dataset.mjs';
import {
  buildAnswerMessages,
  formatAnswerContext,
  isUnknownAnswer,
  judgeAnswer,
  summarizeAnswerRows,
} from '../scripts/answer-eval.mjs';
import { buildChatBody, normalizeExternal } from '../lib/external.js';

test('answer rubric accepts a negated distractor and rejects the wrong value', () => {
  const rubric = ANSWER_RUBRICS['q-port-exact'];
  assert.equal(judgeAnswer('服务端口是 8081，不是 9090。', rubric).correct, true);
  assert.equal(judgeAnswer('端口是 9090。', rubric).correct, false);
  assert.equal(judgeAnswer('端口是 8081。', rubric).correct, true);
});

test('a refusal that echoes query numbers is still incorrect', () => {
  const rubric = ANSWER_RUBRICS['q-port-exact'];
  assert.equal(judgeAnswer('不知道，没有资料，无法回答端口 8081。', rubric).correct, false);
});

test('answer rubric requires positive evidence for a negative question', () => {
  const rubric = ANSWER_RUBRICS['q-cleanup-para'];
  assert.equal(judgeAnswer('不能恢复，清理会直接丢弃。', rubric).correct, false);
  assert.equal(judgeAnswer('能，清理前会存档，之后可以用 restore 调回。', rubric).correct, true);
});

test('answer rubric catches a wrong MCP default despite mentioning a token', () => {
  const rubric = ANSWER_RUBRICS['q-mcp-trap'];
  assert.equal(judgeAnswer('默认开启，不需要令牌。', rubric).correct, false);
  assert.equal(judgeAnswer('不是默认开启，默认关闭，开启后必须带 Bearer 令牌。', rubric).correct, true);
});

test('answer summary separates hit rate and accuracy conditioned on retrieval', () => {
  const summary = summarizeAnswerRows([
    { correct: true, hit: true, unknown: false, ms: 10, inputTokens: 5, outputTokens: 2 },
    { correct: false, hit: true, unknown: false, ms: 20, inputTokens: 5, outputTokens: 3 },
    { correct: false, hit: false, unknown: true, ms: 30, inputTokens: 5, outputTokens: 1 },
  ]);
  assert.equal(summary.accuracy, 1 / 3);
  assert.equal(summary.hitRate, 2 / 3);
  assert.equal(summary.accuracyWhenHit, 1 / 2);
  assert.equal(summary.accuracyWhenMiss, 0);
  assert.equal(summary.unknownRate, 1 / 3);
  assert.equal(summary.inputTokens, 15);
});

test('answer benchmark rubrics cover every recall query exactly once', () => {
  const ids = QUERIES.map((query) => query.id).sort();
  assert.deepEqual(Object.keys(ANSWER_RUBRICS).sort(), ids);
  for (const query of QUERIES) {
    const rubric = ANSWER_RUBRICS[query.id];
    assert.ok(rubric.reference.length > 0, `${query.id} has no reference`);
    assert.ok(rubric.required.length > 0, `${query.id} has no required facts`);
    assert.equal(judgeAnswer(rubric.reference, rubric).correct, true, `${query.id} reference fails its own rubric`);
  }
});

test('answer prompt labels memory as data and distinguishes no-context runs', () => {
  const withContext = buildAnswerMessages('端口是多少', 'doc_id=k_port_fixed\n8081');
  assert.match(withContext[0].content, /指令/);
  assert.match(withContext[1].content, /<memory>[\s\S]*k_port_fixed[\s\S]*<\/memory>/);
  const closed = buildAnswerMessages('端口是多少', '');
  assert.match(closed[1].content, /没有提供记忆上下文/);
  const prior = buildAnswerMessages('端口是多少', '', { allowPrior: true });
  assert.match(prior[0].content, /已有的知识/);
  assert.equal(isUnknownAnswer('不知道，资料里没有。'), true);
  assert.equal(isUnknownAnswer('服务端口是 8081。'), false);
});

test('chat body forwards an explicit reasoning effort without changing the default body', () => {
  const config = normalizeExternal({ baseUrl: 'http://127.0.0.1:8080', model: 'qwen4' });
  const plain = buildChatBody(config, { messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(Object.hasOwn(plain, 'reasoning_effort'), false);
  const off = buildChatBody(config, {
    messages: [{ role: 'user', content: 'hi' }],
    reasoningEffort: 'off',
    enableThinking: false,
  });
  assert.equal(off.reasoning_effort, 'off');
  assert.equal(off.enable_thinking, false);
});

test('formatted answer context includes traceable ids and category flags', () => {
  const context = formatAnswerContext([
    { doc_id: 'k_port_fixed', category: 'tools_apis', text: '服务端口是 8081', confidence: 0.9 },
    { doc_id: 'k_port_9090', category: 'tools_apis', text: '端口是 9090', unverified: true },
  ], { maxDocs: 2 });
  assert.match(context, /doc_id=k_port_fixed/);
  assert.match(context, /category=tools_apis/);
  assert.match(context, /unverified=true/);
  assert.match(context, /\[1\]/);
});
