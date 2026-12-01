#!/usr/bin/env node
/**
 * Evaluate the plugin's lexical and hybrid retrieval on an external BEIR run.
 *
 * BEIR is an established retrieval benchmark; SciFact is a small scientific
 * corpus (5,183 documents, 300 test queries with positive qrels). The dataset is
 * not committed to this repository. Download it separately:
 *
 *   https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip
 *
 * Then:
 *   node scripts/bench-beir.mjs --data-dir=<...>/scifact \
 *     --rerank-base=http://127.0.0.1:51810 \
 *     --rerank-model='Qwen3-Reranker-4B-Q4_K_M (1)'
 *
 * This measures the local BM25/hash-vector paths and an optional reranker over
 * the BM25 candidate page. It does not embed the whole corpus, so it is not a
 * dense-retrieval benchmark; dense evaluation needs a separate precomputed
 * embedding index.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { normalizeExternal } from '../lib/external.js';
import { rerankCandidates } from '../lib/rag.js';
import { search } from '../lib/retrieval.js';
import { MemoryStore } from '../lib/store.js';

const JSON_OUT = process.argv.includes('--json');
const DATA_DIR = argValue('data-dir', process.env.BEIR_DATA_DIR ?? '');
const RERANK_BASE = argValue('rerank-base', process.env.AIM_RERANK_BASE_URL ?? '');
const RERANK_MODEL = argValue('rerank-model', process.env.AIM_RERANK_MODEL ?? '');
const LIMIT = Number(argValue('limit', '0'));
const TOP_K = 10;

if (DATA_DIR === '') {
  console.error('usage: node scripts/bench-beir.mjs --data-dir=<scifact-dir> '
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
  const rows = fs.readFileSync(file, 'utf8').split('\n')
    .filter((line) => line.trim() !== '')
    .slice(1)
    .map((line) => line.split('\t'))
    .filter((parts) => parts.length >= 3 && Number(parts[2]) > 0);
  const map = new Map();
  for (const [queryId, docId] of rows) {
    const key = String(queryId);
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(String(docId));
  }
  return map;
}

function seed(root, corpus) {
  const dir = path.join(root, 'knowledge');
  fs.mkdirSync(dir, { recursive: true });
  const at = '2026-01-01T00:00:00.000Z';
  for (const doc of corpus) {
    const id = String(doc._id);
    const payload = {
      schema_version: 2,
      doc_id: `scifact_${id}`,
      text: `${doc.title ?? ''}\n${doc.text ?? ''}`.trim(),
      category: 'project_facts',
      source: 'beir-scifact',
      tags: [],
      url: '',
      confidence: 0.9,
      provenance: 'authored',
      confirmed: true,
      verified: true,
      evidence: [{ kind: 'authored', ref: 'BEIR SciFact' }],
      changes: [],
      created_at: at,
      updated_at: at,
      revision: 1,
    };
    fs.writeFileSync(path.join(dir, `${payload.doc_id}.json`), `${JSON.stringify(payload)}\n`);
  }
}

function relevantId(hit) {
  return String(hit.doc_id).replace(/^scifact_/, '');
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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-beir-'));
try {
  const corpus = readJsonl(path.join(DATA_DIR, 'corpus.jsonl'));
  const queries = new Map(readJsonl(path.join(DATA_DIR, 'queries.jsonl'))
    .map((query) => [String(query._id), query]));
  const qrels = readQrels(path.join(DATA_DIR, 'qrels', 'test.tsv'));
  const selected = [...qrels.entries()]
    .filter(([queryId]) => queries.has(queryId))
    .slice(0, LIMIT > 0 ? LIMIT : undefined);

  console.error(`BEIR SciFact: ${corpus.length} docs, ${selected.length} test queries`);
  seed(root, corpus);
  const store = new MemoryStore(root).init();
  // Read the documents once. MemoryStore.search() reloads the JSON directory on
  // every call; a 5k-document benchmark would otherwise spend minutes in
  // directory I/O rather than retrieval.
  const docs = store.documents();
  const endpoint = normalizeExternal({
    rerankBaseUrl: RERANK_BASE,
    rerankModel: RERANK_MODEL,
    timeoutMs: 120000,
  });

  const rows = [];
  for (const [queryId, relevant] of selected) {
    const query = queries.get(queryId);
    const bm25Started = performance.now();
    const bm25Hits = search(docs, query.text, {
      mode: 'bm25',
      topK: 40,
      detail: 'full',
      cacheScope: root,
    });
    const bm25Ms = performance.now() - bm25Started;
    const hybridStarted = performance.now();
    const hybridHits = search(docs, query.text, {
      mode: 'hybrid',
      topK: 40,
      detail: 'full',
      cacheScope: root,
    });
    const hybridMs = performance.now() - hybridStarted;
    rows.push({
      query: queryId,
      bm25: evaluateHits(bm25Hits, relevant),
      hybrid: evaluateHits(hybridHits, relevant),
      bm25Ms,
      hybridMs,
    });

    if (RERANK_BASE !== '' && RERANK_MODEL !== '') {
      const rerankStarted = performance.now();
      const candidates = bm25Hits.slice(0, 20).map((hit) => ({
        doc: { doc_id: `scifact_${String(hit.doc_id).replace(/^scifact_/, '')}`, text: hit.text },
        text: hit.text,
        score: hit.score,
        matched_chunk: null,
      }));
      const reranked = await rerankCandidates(endpoint, query.text, candidates, { topK: 10 });
      if (!reranked.ok) throw new Error(`rerank failed: ${reranked.error}`);
      const rerankHits = reranked.hits.map((hit) => ({ doc_id: hit.doc.doc_id }));
      rows[rows.length - 1].rerank = evaluateHits(rerankHits, relevant);
      rows[rows.length - 1].rerankMs = reranked.via === 'rerank' ? performance.now() - rerankStarted : bm25Ms;
    }
  }

  const bm25 = metrics(rows.map((row) => ({ ...row.bm25, ms: row.bm25Ms })));
  const hybrid = metrics(rows.map((row) => ({ ...row.hybrid, ms: row.hybridMs })));
  const reranked = rows.some((row) => row.rerank !== undefined)
    ? metrics(rows.map((row) => ({ ...(row.rerank ?? { rank: Infinity, recall1: 0, recall10: 0, ndcg10: 0 }), ms: row.rerankMs ?? row.bm25Ms })))
    : null;
  const result = { dataset: 'BEIR SciFact', dataDir: DATA_DIR, bm25, hybrid, rerank: reranked, rows };

  if (JSON_OUT) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`BEIR SciFact: ${selected.length} queries, top${TOP_K}`);
    console.log('mode      R@1      R@10     MRR      nDCG@10  avg ms');
    for (const [name, value] of [['BM25', bm25], ['hybrid', hybrid], ['rerank', reranked]]) {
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
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
