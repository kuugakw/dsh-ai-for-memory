#!/usr/bin/env node
/**
 * Chinese external retrieval baseline on C-MTEB DuRetrieval.
 *
 * Dataset: C-MTEB/DuRetrieval (Chinese web-search passage retrieval; 100,001
 * passages, 2,000 queries). It is downloaded separately from the C-MTEB mirror,
 * not committed to this repository. The parquet files are converted to JSONL by
 * docs/external-benchmark.md before running this script.
 *
 * This measures local BM25 and BM25 + Qwen rerank. It deliberately does not
 * claim a dense result: indexing 100k passages with a 4B embedding model on CPU
 * is a separate, much larger run.
 */
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { normalizeExternal } from '../lib/external.js';
import { rerankCandidates } from '../lib/rag.js';
import { search } from '../lib/retrieval.js';

const JSON_OUT = process.argv.includes('--json');
const DATA_DIR = argValue('data-dir', process.env.CMTEB_DATA_DIR ?? '');
const RERANK_BASE = argValue('rerank-base', process.env.AIM_RERANK_BASE_URL ?? '');
const RERANK_MODEL = argValue('rerank-model', process.env.AIM_RERANK_MODEL ?? '');
const DATASET = argValue('dataset', 'C-MTEB DuRetrieval');
const LIMIT = Number(argValue('limit', '0'));
const TOP_K = 10;

if (DATA_DIR === '') {
  console.error('usage: node scripts/bench-cmteb.mjs --data-dir=<jsonl-dir> '
    + '[--rerank-base=<url> --rerank-model=<name>] [--limit=0] [--json]');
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

function relevantId(hit) {
  return String(hit.doc_id);
}

function evaluateHits(hits, relevant) {
  const top = hits.slice(0, TOP_K);
  const topRelevant = top.filter((hit) => relevant.has(relevantId(hit)));
  const first = top.findIndex((hit) => relevant.has(relevantId(hit)));
  const dcg = top.reduce((sum, hit, index) => (
    relevant.has(relevantId(hit)) ? sum + 1 / Math.log2(index + 2) : sum
  ), 0);
  const ideal = Array.from({ length: Math.min(TOP_K, relevant.size) }, (_, index) => (
    1 / Math.log2(index + 2)
  )).reduce((sum, value) => sum + value, 0);
  return {
    rank: first === -1 ? Infinity : first + 1,
    recall1: relevant.size === 0 ? 0 : (relevant.has(relevantId(top[0] ?? {})) ? 1 : 0) / relevant.size,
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

const corpus = readJsonl(path.join(DATA_DIR, 'corpus.jsonl'));
const queries = new Map(readJsonl(path.join(DATA_DIR, 'queries.jsonl'))
  .map((query) => [String(query._id), query]));
const qrels = readQrels(path.join(DATA_DIR, 'qrels.jsonl'));
const selected = [...qrels.entries()]
  .filter(([queryId]) => queries.has(queryId))
  .slice(0, LIMIT > 0 ? LIMIT : undefined);

const docs = corpus.map((doc) => ({
  doc_id: String(doc._id ?? doc.id),
  text: `${doc.title ?? ''}\n${doc.text ?? ''}`.trim(),
  category: 'external_benchmark',
}));
const endpoint = normalizeExternal({
  rerankBaseUrl: RERANK_BASE,
  rerankModel: RERANK_MODEL,
  timeoutMs: 120000,
});

console.error(`${DATASET}: ${docs.length} docs, ${selected.length} test queries`);
const rows = [];
for (const [queryId, relevant] of selected) {
  const query = queries.get(queryId);
  const started = performance.now();
  const hits = search(docs, query.text, {
    mode: 'bm25',
    topK: 40,
    detail: 'full',
    cacheScope: DATA_DIR,
  });
  const ms = performance.now() - started;
  rows.push({ query: queryId, bm25: evaluateHits(hits, relevant), ms });

  if (RERANK_BASE !== '' && RERANK_MODEL !== '') {
    const rerankStarted = performance.now();
    const candidates = hits.slice(0, 20).map((hit) => ({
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
    rows[rows.length - 1].rerankMs = reranked.via === 'rerank' ? performance.now() - rerankStarted : ms;
  }
}

const bm25 = metrics(rows.map((row) => ({ ...row.bm25, ms: row.ms })));
const reranked = rows.some((row) => row.rerank !== undefined)
  ? metrics(rows.map((row) => ({ ...(row.rerank ?? { rank: Infinity, recall1: 0, recall10: 0, ndcg10: 0 }), ms: row.rerankMs ?? row.ms })))
  : null;
const result = { dataset: DATASET, dataDir: DATA_DIR, bm25, rerank: reranked, rows };

if (JSON_OUT) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(`${DATASET}: ${selected.length} queries, top${TOP_K}`);
  console.log('mode      R@1      R@10     MRR      nDCG@10  avg ms');
  for (const [name, value] of [['BM25', bm25], ['rerank', reranked]]) {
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
