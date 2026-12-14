#!/usr/bin/env node
/**
 * End-to-end answer benchmark: does the final answer get the question right?
 *
 * Retrieval benchmarks stop at "the target memory is in top K". This one runs a
 * real OpenAI-compatible chat model over the same 41 memories / 20 questions and
 * scores the answer against a deterministic key-fact rubric:
 *
 *   closed     no memory context (parametric baseline)
 *   retrieved  top-K memories from the plugin's local retriever
 *   oracle     only the verified target memory (answer upper bound)
 *
 *   node scripts/bench-answer.mjs \
 *     --chat-base=http://127.0.0.1:8080 \
 *     --chat-model=Qwen3-4B \
 *     --retrieval=bm25 --topk=5
 *
 * Optional: --modes=closed,retrieved,oracle --json --dry-run
 *           --price-in-per-m=... --price-out-per-m=...
 *
 * This is a benchmark, not a CI test: model versions and sampling change the
 * numbers. Use temperature=0 and pin the model/context to compare runs.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { MemoryStore } from '../lib/store.js';
import { chat, normalizeExternal } from '../lib/external.js';
import { DOCS, QUERIES } from './recall-dataset.mjs';
import { ANSWER_RUBRICS } from './answer-dataset.mjs';
import {
  buildAnswerMessages,
  formatAnswerContext,
  isUnknownAnswer,
  judgeAnswer,
  pct,
  summarizeAnswerRows,
  summarizeByKind,
} from './answer-eval.mjs';

const argValue = (/** @type {string} */ name, /** @type {string} */ fallback = '') => {
  const prefix = `--${name}=`;
  const found = process.argv.find((value) => value.startsWith(prefix));
  return found === undefined ? fallback : found.slice(prefix.length);
};

const JSON_OUT = process.argv.includes('--json');
if (JSON_OUT) {
  // Plugin/store diagnostics use console.info; keep stdout valid JSON.
  const toStderr = (...args) => process.stderr.write(`${args.join(' ')}\n`);
  console.log = toStderr;
  console.info = toStderr;
}
const DRY_RUN = process.argv.includes('--dry-run');
const HELP = process.argv.includes('--help') || process.argv.includes('-h');
const TOP_K = Math.max(1, Number(argValue('topk', '5')) || 5);
const LIMIT = Math.max(0, Number(argValue('limit', '0')) || 0);
const RETRIEVAL = argValue('retrieval', 'bm25').trim();
const MODES = (argValue('modes', 'closed,retrieved,oracle') || '')
  .split(',').map((value) => value.trim()).filter(Boolean);
const CHAT_BASE = argValue('chat-base', process.env.AIM_CHAT_BASE_URL ?? '');
const CHAT_MODEL = argValue('chat-model', process.env.AIM_CHAT_MODEL ?? '');
const CHAT_KEY = argValue('chat-key', process.env.AIM_CHAT_API_KEY ?? '');
const MAX_TOKENS = Math.max(1, Number(argValue('max-tokens', '256')) || 256);
const TEMPERATURE = Number(argValue('temperature', '0'));
const TIMEOUT_MS = Math.max(1000, Number(argValue('chat-timeout-ms', '120000')) || 120000);
const PRICE_IN = Math.max(0, Number(argValue('price-in-per-m', '0')) || 0);
const PRICE_OUT = Math.max(0, Number(argValue('price-out-per-m', '0')) || 0);
const REASONING_EFFORT = argValue('reasoning-effort', '').trim();
const VALID_RETRIEVAL = new Set(['bm25', 'vector', 'hybrid', 'fts5']);
const VALID_MODES = new Set(['closed', 'retrieved', 'oracle']);

if (HELP) {
  console.log('usage: node scripts/bench-answer.mjs --chat-base=<url> [--chat-model=<name>] [options]');
  console.log('  --retrieval=bm25|vector|hybrid|fts5   retriever used by the retrieved mode (default bm25)');
  console.log('  --topk=N                         memories in the retrieved context (default 5)');
  console.log('  --modes=closed,retrieved,oracle  default all three');
  console.log('  --limit=N                        evaluate only the first N queries');
  console.log('  --dry-run                        validate the dataset and print prompts, no network');
  console.log('  --reasoning-effort=off           pass reasoning_effort to a thinking model');
  console.log('  --json                           machine-readable output');
  console.log('  --price-in-per-m=N --price-out-per-m=N   optional USD cost estimate');
  process.exit(0);
}
if (!VALID_RETRIEVAL.has(RETRIEVAL)) {
  console.error(`unknown --retrieval=${RETRIEVAL}; expected bm25, vector, hybrid or fts5`);
  process.exit(2);
}
if (MODES.length === 0 || MODES.some((mode) => !VALID_MODES.has(mode))) {
  console.error(`unknown --modes=${MODES.join(',')}; expected closed,retrieved,oracle`);
  process.exit(2);
}
if (!DRY_RUN && CHAT_BASE.trim() === '') {
  console.error('usage: node scripts/bench-answer.mjs --chat-base=<http://host:port> [--chat-model=<name>]');
  console.error('  (use --dry-run to validate the dataset without a model)');
  process.exit(2);
}

/** @param {string} root */
function seed(root) {
  const dir = path.join(root, 'knowledge');
  fs.mkdirSync(dir, { recursive: true });
  for (const doc of DOCS) {
    fs.writeFileSync(path.join(dir, `${doc.doc_id}.json`), `${JSON.stringify(doc)}\n`);
  }
}

/** @param {any} query @param {any[]} hits @param {string} mode */
function contextFor(query, hits, mode) {
  if (mode === 'closed') return '';
  if (mode === 'oracle') {
    const target = hits.find((hit) => hit.doc_id === query.target);
    return target ? formatAnswerContext([target], { maxDocs: 1 }) : '';
  }
  return formatAnswerContext(hits, { maxDocs: TOP_K });
}

/** @param {any} row */
function tokenCount(row) {
  return {
    input: Number(row?.usage?.prompt_tokens ?? row?.usage?.input_tokens ?? 0) || 0,
    output: Number(row?.usage?.completion_tokens ?? row?.usage?.output_tokens ?? 0) || 0,
  };
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-answer-'));
try {
  const store = new MemoryStore(root, {
    knowledgeBackend: RETRIEVAL === 'fts5' ? 'sqlite' : 'json',
  }).init();
  seed(root);
  const docs = store.documents();
  if (docs.length !== DOCS.length) throw new Error(`seeded ${docs.length}, expected ${DOCS.length}`);
  const targetDocs = new Map(docs.map((doc) => [doc.doc_id, doc]));
  const queries = LIMIT > 0 ? QUERIES.slice(0, LIMIT) : QUERIES;
  for (const query of queries) {
    if (!targetDocs.has(query.target)) throw new Error(`${query.id} targets missing doc ${query.target}`);
    if (!ANSWER_RUBRICS[query.id]) throw new Error(`${query.id} has no answer rubric in scripts/answer-dataset.mjs`);
  }

  const external = normalizeExternal({
    baseUrl: CHAT_BASE,
    model: CHAT_MODEL,
    apiKey: CHAT_KEY,
    timeoutMs: TIMEOUT_MS,
  });

  /** @type {any[]} */
  const rows = [];
  for (const mode of MODES) {
    for (const query of queries) {
      const started = performance.now();
      const hits = mode === 'retrieved'
        ? store.search(query.text, { mode: RETRIEVAL, topK: TOP_K })
        : [];
      const oracleHits = mode === 'oracle'
        ? [targetDocs.get(query.target)].filter(Boolean)
        : [];
      const docsForContext = mode === 'oracle' ? oracleHits : hits;
      const context = contextFor(query, docsForContext, mode);
      const messages = buildAnswerMessages(query.text, context, { allowPrior: mode === 'closed' });

      if (DRY_RUN && rows.length === 0) {
        console.log(`[dry-run] mode=${mode} query=${query.id} kind=${query.kind}`);
        console.log(messages.map((message) => `--- ${message.role} ---\n${message.content}`).join('\n'));
        console.log('');
      }

      /** @type {any} */
      let answer = '';
      /** @type {any} */
      let usage = null;
      let error = '';
      if (!DRY_RUN) {
        const result = await chat(external, {
          messages,
          temperature: Number.isFinite(TEMPERATURE) ? TEMPERATURE : 0,
          maxTokens: MAX_TOKENS,
          ...(REASONING_EFFORT !== '' ? { reasoningEffort: REASONING_EFFORT } : {}),
        });
        if (result.ok !== true) {
          error = result.error ?? 'chat failed';
        } else {
          answer = String(result.text ?? '').trim();
          usage = result.usage ?? null;
        }
      }
      const ms = performance.now() - started;
      const rubric = ANSWER_RUBRICS[query.id];
      const judged = judgeAnswer(answer, rubric);
      const tokens = tokenCount({ usage });
      const rank = hits.findIndex((hit) => hit.doc_id === query.target) + 1;
      rows.push({
        mode,
        query: query.id,
        kind: query.kind,
        target: query.target,
        rank: mode === 'retrieved' ? (rank || null) : (mode === 'oracle' ? 1 : null),
        hit: mode === 'closed' ? null : (mode === 'oracle' ? true : rank > 0),
        answer,
        correct: judged.correct,
        missing: judged.missing,
        forbidden: judged.forbidden,
        unknown: isUnknownAnswer(answer),
        error,
        ms,
        inputTokens: tokens.input,
        outputTokens: tokens.output,
        contextDocIds: docsForContext.slice(0, TOP_K).map((hit) => hit.doc_id),
      });
    }
  }

  if (DRY_RUN) {
    console.log(`dry-run ok: ${docs.length} memories, ${queries.length} queries, modes=${MODES.join(',')}`);
    process.exit(0);
  }

  const failed = rows.filter((row) => row.error !== '').length;
  const summary = Object.fromEntries(MODES.map((mode) => [mode, summarizeAnswerRows(rows.filter((row) => row.mode === mode))]));
  const byKind = Object.fromEntries(MODES.map((mode) => [
    mode,
    summarizeByKind(rows.filter((row) => row.mode === mode), ['exact', 'paraphrase', 'trap', 'provenance']),
  ]));
  const estimatedCost = (rows.reduce((sum, row) => sum + row.inputTokens, 0) / 1_000_000) * PRICE_IN
    + (rows.reduce((sum, row) => sum + row.outputTokens, 0) / 1_000_000) * PRICE_OUT;

  if (JSON_OUT) {
    process.stdout.write(`${JSON.stringify({
      benchmark: 'answer',
      generatedAt: new Date().toISOString(),
      docs: docs.length,
      queries: queries.length,
      topK: TOP_K,
      retrieval: RETRIEVAL,
      modes: MODES,
      model: { base: CHAT_BASE, model: CHAT_MODEL },
      pricing: { inputPerM: PRICE_IN, outputPerM: PRICE_OUT, estimatedUsd: estimatedCost },
      failed,
      summary,
      byKind,
      rows,
    }, null, 2)}\n`);
  } else {
    console.log(`answer benchmark: ${docs.length} memories, ${queries.length} queries, top${TOP_K}, retrieval=${RETRIEVAL}`);
    console.log(`model: ${CHAT_MODEL || '(server default)'} @ ${CHAT_BASE}`);
    console.log('');
    console.log('mode       accuracy  hit-rate  acc|hit   unknown   avg ms   tokens');
    for (const mode of MODES) {
      const s = summary[mode];
      console.log([
        mode.padEnd(10),
        pct(s.accuracy).padStart(8),
        (s.hitRate === null ? '—' : pct(s.hitRate)).padStart(8),
        (s.accuracyWhenHit === null ? '—' : pct(s.accuracyWhenHit)).padStart(8),
        pct(s.unknownRate).padStart(8),
        s.avgMs.toFixed(0).padStart(7),
        String(s.inputTokens + s.outputTokens).padStart(8),
      ].join(' '));
    }
    console.log('');
    console.log('by kind (accuracy):');
    console.log('mode       exact     paraphrase trap      provenance');
    for (const mode of MODES) {
      console.log([
        mode.padEnd(10),
        pct(byKind[mode].exact.accuracy).padStart(9),
        pct(byKind[mode].paraphrase.accuracy).padStart(11),
        pct(byKind[mode].trap.accuracy).padStart(10),
        pct(byKind[mode].provenance.accuracy).padStart(11),
      ].join(' '));
    }
    if (PRICE_IN > 0 || PRICE_OUT > 0) {
      console.log('');
      console.log(`estimated cost: $${estimatedCost.toFixed(4)} (input $${PRICE_IN}/M, output $${PRICE_OUT}/M)`);
    }
    if (failed > 0) {
      console.log('');
      console.log(`chat failures: ${failed}/${rows.length} (see --json for per-query errors)`);
    }
    const wrong = rows.filter((row) => row.error === '' && row.correct !== true);
    if (wrong.length > 0) {
      console.log('');
      console.log('wrong / failed answers:');
      for (const row of wrong.slice(0, 10)) {
        const reason = row.missing.length > 0
          ? `missing=${JSON.stringify(row.missing)}`
          : `forbidden=${JSON.stringify(row.forbidden)}`;
        console.log(`- ${row.mode}/${row.query}: ${reason} answer=${JSON.stringify(row.answer.slice(0, 120))}`);
      }
      if (wrong.length > 10) console.log(`- … ${wrong.length - 10} more`);
    }
  }
  process.exit(failed > 0 ? 1 : 0);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
