#!/usr/bin/env node
/**
 * True dense retrieval baseline on a C-MTEB DuRetrieval subset.
 *
 * The full DuRetrieval corpus has 100,001 passages. Indexing all of them with a
 * 4B embedding model on CPU is a multi-hour run, so this script builds a
 * controlled subset: all positive passages for the selected queries plus a
 * deterministic sample of negatives. BM25 is evaluated on the same subset, so
 * the lexical/dense comparison is fair even though absolute full-corpus numbers
 * are not comparable.
 *
 * Example:
 *   node scripts/bench-dense.mjs --data-dir=<...>/aim-cmteb-duretrieval \
 *     --embed-base=http://127.0.0.1:51809 \
 *     --embed-model='Qwen3-Embedding-4B-Q4_K_M.gguf' \
 *     --limit=50 --corpus-limit=10000
 */
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { embed, normalizeExternal } from '../lib/external.js';
import { rerankCandidates } from '../lib/rag.js';
import { RRF_K, search } from '../lib/retrieval.js';

const JSON_OUT = process.argv.includes('--json');
const DATA_DIR = argValue('data-dir', process.env.CMTEB_DATA_DIR ?? '');
const EMBED_BASE = argValue('embed-base', process.env.AIM_EMBED_BASE_URL ?? '');
const EMBED_MODEL = argValue('embed-model', process.env.AIM_EMBED_MODEL ?? '');
const RERANK_BASE = argValue('rerank-base', process.env.AIM_RERANK_BASE_URL ?? '');
const RERANK_MODEL = argValue('rerank-model', process.env.AIM_RERANK_MODEL ?? '');
const LIMIT = Number(argValue('limit', '50'));
const CORPUS_LIMIT = Number(argValue('corpus-limit', '10000'));
const BATCH_SIZE = Math.max(1, Math.min(64, Number(argValue('batch-size', '2'))));
const MAX_CHARS = Math.max(64, Number(argValue('max-chars', '512')));
const TOP_K = 10;

if (DATA_DIR === '' || EMBED_BASE === '' || EMBED_MODEL === '') {
  console.error('usage: node scripts/bench-dense.mjs --data-dir=<jsonl-dir> '
    + '--embed-base=<url> --embed-model=<name> [--limit=50] [--corpus-limit=10000]');
  process.exit(2);
}

function argValue(name, fallback) {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

function readJsonl(file) {
  return fs.readFileSync(file, 'utf8').split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

function readQrels(file) {
  const map = new Map();
  for (const row of readJsonl(file)) {
    if (Number(row.score ?? 0) <= 0) continue;
    const key = String(row['query-id'] ?? row.qid);
    const docId = String(row['corpus-id'] ?? row.pid);
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(docId);
  }
  return map;
}

function evaluateHits(hits, relevant) {
  const top = hits.slice(0, TOP_K);
  const topRelevant = top.filter((hit) => relevant.has(String(hit.doc_id)));
  const first = top.findIndex((hit) => relevant.has(String(hit.doc_id)));
  const dcg = top.reduce((sum, hit, index) => (
    relevant.has(String(hit.doc_id)) ? sum + 1 / Math.log2(index + 2) : sum
  ), 0);
  const ideal = Array.from({ length: Math.min(TOP_K, relevant.size) }, (_, index) => (
    1 / Math.log2(index + 2)
  )).reduce((sum, value) => sum + value, 0);
  return {
    rank: first === -1 ? Infinity : first + 1,
    recall1: relevant.size === 0 ? 0 : (relevant.has(String(top[0]?.doc_id)) ? 1 : 0) / relevant.size,
    recall10: relevant.size === 0 ? 0 : topRelevant.length / relevant.size,
    ndcg10: ideal > 0 ? dcg / ideal : 0,
  };
}

function metrics(rows) {
  const n = rows.length || 1;
  return {
    queries: rows.length,
    recall1: rows.reduce((sum, row) => sum + row.recall1, 0) / n,
    recall10: rows.reduce((sum, row) => sum + row.recall10, 0) / n,
    mrr: rows.reduce((sum, row) => sum + (row.rank <= TOP_K ? 1 / row.rank : 0), 0) / n,
    ndcg10: rows.reduce((sum, row) => sum + row.ndcg10, 0) / n,
    avgMs: rows.reduce((sum, row) => sum + row.ms, 0) / n,
  };
}

function normalizeVector(vector) {
  const out = new Float32Array(vector.length);
  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm);
  if (norm === 0) return out;
  for (let index = 0; index < vector.length; index += 1) out[index] = vector[index] / norm;
  return out;
}

function dot(left, right) {
  let sum = 0;
  for (let index = 0; index < left.length; index += 1) sum += left[index] * right[index];
  return sum;
}

async function embedAll(endpoint, texts) {
  const vectors = [];
  for (let start = 0; start < texts.length; start += BATCH_SIZE) {
    const batch = texts.slice(start, start + BATCH_SIZE);
    const result = await embed(endpoint, batch);
    if (!result.ok) throw new Error(`embed failed: ${result.error}`);
    vectors.push(...result.vectors.map((vector) => normalizeVector(vector)));
    if (start === 0 || start % (BATCH_SIZE * 25) === 0) {
      console.error(`  embedded ${Math.min(start + BATCH_SIZE, texts.length)}/${texts.length}`);
    }
  }
  return vectors;
}

function rrfFuse(rankings, limit = 40) {
  const scores = new Map();
  const docs = new Map();
  for (const ranking of rankings) {
    ranking.slice(0, limit).forEach((hit, index) => {
      const id = String(hit.doc_id);
      scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + index + 1));
      docs.set(id, hit);
    });
  }
  return [...scores.entries()]
    .sort((left, right) => right[1] - left[1])
    .map(([id, score]) => ({ ...docs.get(id), score }));
}

const corpus = readJsonl(path.join(DATA_DIR, 'corpus.jsonl'));
const queries = new Map(readJsonl(path.join(DATA_DIR, 'queries.jsonl'))
  .map((query) => [String(query._id), query]));
const qrels = readQrels(path.join(DATA_DIR, 'qrels.jsonl'));
const selected = [...qrels.entries()]
  .filter(([queryId]) => queries.has(queryId))
  .slice(0, LIMIT > 0 ? LIMIT : undefined);
const positives = new Set(selected.flatMap(([, relevant]) => [...relevant]));
const negativeTarget = Math.max(0, CORPUS_LIMIT - positives.size);
const negatives = corpus
  .filter((doc) => !positives.has(String(doc._id ?? doc.id)))
  .sort((left, right) => String(left._id ?? left.id).localeCompare(String(right._id ?? right.id)))
  .slice(0, negativeTarget);
const subset = [
  ...corpus.filter((doc) => positives.has(String(doc._id ?? doc.id))),
  ...negatives,
];
const docs = subset.map((doc) => ({
  doc_id: String(doc._id ?? doc.id),
  text: String(doc.text ?? ''),
  category: 'external_benchmark',
}));

console.error(`C-MTEB DuRetrieval subset: ${docs.length} docs, ${selected.length} queries`
  + ` (${positives.size} positives + ${negatives.length} negatives)`);
const endpoint = normalizeExternal({
  embedBaseUrl: EMBED_BASE,
  embedModel: EMBED_MODEL,
  rerankBaseUrl: RERANK_BASE,
  rerankModel: RERANK_MODEL,
  timeoutMs: 120000,
});

const embedStarted = performance.now();
console.error('embedding corpus...');
const corpusVectors = await embedAll(endpoint, docs.map((doc) => doc.text.slice(0, MAX_CHARS)));
console.error(`corpus embedded in ${((performance.now() - embedStarted) / 1000).toFixed(1)}s`);
const queryIds = selected.map(([queryId]) => queryId);
const queryVectors = await embedAll(endpoint, queryIds.map((queryId) => queries.get(queryId).text.slice(0, MAX_CHARS)));

const rows = [];
for (let index = 0; index < selected.length; index += 1) {
  const [queryId, relevant] = selected[index];
  const query = queries.get(queryId);
  const bm25Started = performance.now();
  const bm25Hits = search(docs, query.text, { mode: 'bm25', topK: 40, detail: 'full', cacheScope: DATA_DIR });
  const bm25Ms = performance.now() - bm25Started;

  const denseStarted = performance.now();
  const denseHits = docs
    .map((doc, docIndex) => ({ doc_id: doc.doc_id, text: doc.text, score: dot(queryVectors[index], corpusVectors[docIndex]) }))
    .filter((hit) => hit.score > 0)
    .sort((left, right) => right.score - left.score)
    .slice(0, 40);
  const denseMs = performance.now() - denseStarted;

  const hybridStarted = performance.now();
  const hybridHits = rrfFuse([bm25Hits, denseHits]);
  const hybridMs = performance.now() - hybridStarted;

  rows.push({
    query: queryId,
    bm25: evaluateHits(bm25Hits, relevant),
    dense: evaluateHits(denseHits, relevant),
    hybrid: evaluateHits(hybridHits, relevant),
    bm25Ms,
    denseMs,
    hybridMs,
  });

  if (RERANK_BASE !== '' && RERANK_MODEL !== '') {
    const rerankStarted = performance.now();
    const candidates = denseHits.slice(0, 20).map((hit) => ({
      doc: { doc_id: hit.doc_id, text: hit.text },
      text: hit.text,
      score: hit.score,
      matched_chunk: null,
    }));
    const reranked = await rerankCandidates(endpoint, query.text, candidates, { topK: 10 });
    if (!reranked.ok) throw new Error(`rerank failed: ${reranked.error}`);
    rows[rows.length - 1].rerank = evaluateHits(
      reranked.hits.map((hit) => ({ doc_id: hit.doc.doc_id })),
      relevant,
    );
    rows[rows.length - 1].rerankMs = reranked.via === 'rerank' ? performance.now() - rerankStarted : denseMs;
  }
}

const summary = {
  bm25: metrics(rows.map((row) => ({ ...row.bm25, ms: row.bm25Ms }))),
  dense: metrics(rows.map((row) => ({ ...row.dense, ms: row.denseMs }))),
  hybrid: metrics(rows.map((row) => ({ ...row.hybrid, ms: row.hybridMs }))),
  rerank: rows.some((row) => row.rerank !== undefined)
    ? metrics(rows.map((row) => ({ ...(row.rerank ?? { rank: Infinity, recall1: 0, recall10: 0, ndcg10: 0 }), ms: row.rerankMs ?? row.denseMs })))
    : null,
};
const result = { dataset: 'C-MTEB DuRetrieval subset', corpus: docs.length, queries: selected.length, ...summary, rows };

if (JSON_OUT) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(`C-MTEB DuRetrieval subset: ${docs.length} docs, ${selected.length} queries, top${TOP_K}`);
  console.log('mode      R@1      R@10     MRR      nDCG@10  avg ms');
  for (const [name, value] of [['BM25', summary.bm25], ['dense', summary.dense], ['hybrid', summary.hybrid], ['rerank', summary.rerank]]) {
    if (!value) continue;
    console.log([
      name.padEnd(8),
      `${(value.recall1 * 100).toFixed(1)}%`.padStart(7),
      `${(value.recall10 * 100).toFixed(1)}%`.padStart(7),
      value.mrr.toFixed(3).padStart(7),
      value.ndcg10.toFixed(3).padStart(7),
      value.avgMs.toFixed(2).padStart(7),
    ].join('  '));
  }
}
