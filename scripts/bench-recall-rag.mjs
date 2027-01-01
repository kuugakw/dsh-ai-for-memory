#!/usr/bin/env node
/**
 * Recall benchmark with a real embedding (and optional rerank) service.
 *
 * The zero-dependency benchmark in bench-recall.mjs compares BM25 / token-hash
 * vector / RRF. This one seeds the same corpus, builds a real RAG index through
 * the plugin's own buildRagIndex(), and measures:
 *
 *   - local:      the existing zero-dependency hybrid baseline
 *   - embedding:  query embedding + cosine over the real index (raw)
 *   - rerank:     the same candidates, reordered by the rerank model (raw)
 *   - rag:        the plugin's real searchWithRag() path: embedding + rerank,
 *                 fused with BM25 and the provenance/confidence priors
 *
 *   node scripts/bench-recall-rag.mjs \
 *     --embed-base=http://127.0.0.1:61430 --embed-model=Qwen3-Embedding-4B-Q4_K_M \
 *     --rerank-base=http://127.0.0.1:61444 --rerank-model='Qwen3-Reranker-4B-Q4_K_M (1)'
 *
 * Optional fusion experiments:
 *   --weights=2 --local-weights=1.5,2 --gate=0.1 --route-default
 *   --fusion=dense   (compare semantic-only ordering with the default 1:1 RRF)
 *
 * This is a benchmark, not a test. Do not put the printed numbers in CI
 * thresholds: model versions and CPU speeds legitimately change them.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { normalizeConfig } from '../lib/config.js';
import { embed, normalizeExternal } from '../lib/external.js';
import {
  buildRagIndex, embeddingIdentity, ragCandidates, ragStats, rerankCandidates,
} from '../lib/rag.js';
import { searchWithRag } from '../lib/tools.js';
import { shouldPreferLocalQuery } from '../lib/query-understanding.js';
import { MemoryStore } from '../lib/store.js';
import { DOCS, QUERIES as DEV_QUERIES } from './recall-dataset.mjs';
import { QUERIES as HELDOUT_QUERIES, QUERIES_WAVE2 as HELDOUT2_QUERIES, QUERIES_WAVE3 as HELDOUT3_QUERIES } from './recall-heldout.mjs';

const JSON_OUT = process.argv.includes('--json');
const TOP_K = Number(argValue('topk', '10'));
const EMBED_BASE = argValue('embed-base', process.env.AIM_EMBED_BASE_URL ?? '');
const EMBED_MODEL = argValue('embed-model', process.env.AIM_EMBED_MODEL ?? '');
const RERANK_BASE = argValue('rerank-base', process.env.AIM_RERANK_BASE_URL ?? '');
const RERANK_MODEL = argValue('rerank-model', process.env.AIM_RERANK_MODEL ?? '');
const HAS_RERANK = RERANK_BASE !== '' && RERANK_MODEL !== '';
const WEIGHTS = (argValue('weights', '') || '')
  .split(',')
  .map((value) => Number(value))
  .filter((value) => Number.isFinite(value) && value > 0);
const GATE = (() => {
  const raw = argValue('gate', '');
  if (raw === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
})();
const LOCAL_WEIGHTS = (argValue('local-weights', '') || '')
  .split(',')
  .map((value) => Number(value))
  .filter((value) => Number.isFinite(value) && value > 0);
const ROUTE_DEFAULT = process.argv.includes('--route-default');
const ROUTE_LOCAL_FIRST = process.argv.includes('--route-local-first');
const FUSION = argValue('fusion', 'rrf');
if (FUSION !== 'rrf' && FUSION !== 'dense') {
  console.error('--fusion must be rrf or dense');
  process.exit(2);
}
const HELDOUT = process.argv.includes('--heldout');
const HELDOUT2 = process.argv.includes('--heldout2');
const HELDOUT3 = process.argv.includes('--heldout3');
const HELDOUT_ALL = process.argv.includes('--heldout-all');
const EVAL_QUERIES = HELDOUT_ALL
  ? [...HELDOUT_QUERIES, ...HELDOUT2_QUERIES, ...HELDOUT3_QUERIES]
  : HELDOUT3
    ? HELDOUT3_QUERIES
    : HELDOUT2
      ? HELDOUT2_QUERIES
      : HELDOUT
        ? HELDOUT_QUERIES
        : DEV_QUERIES;
const EVAL_LABEL = HELDOUT_ALL ? ' (held-out all)' : HELDOUT3 ? ' (held-out wave 3)' : HELDOUT2 ? ' (held-out wave 2)' : HELDOUT ? ' (held-out)' : '';
const KINDS = ['exact', 'paraphrase', 'trap', 'provenance'];

if (EMBED_BASE === '' || EMBED_MODEL === '') {
  console.error('usage: node scripts/bench-recall-rag.mjs --embed-base=<url> --embed-model=<name> '
    + '[--rerank-base=<url> --rerank-model=<name>] [--topk=10] [--weights=1,2] '
    + '[--local-weights=1.5,2] [--gate=0.1] [--fusion=rrf|dense] [--route-default] [--route-local-first] '
    + '[--heldout|--heldout2|--heldout3|--heldout-all] [--json]');
  process.exit(2);
}

function argValue(name, fallback) {
  const hit = process.argv.find((value) => value.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

function rankOf(hits, target) {
  const index = hits.findIndex((hit) => hit.doc_id === target);
  return index === -1 ? Infinity : index + 1;
}

function ndcgAt(hits, target, k) {
  const rank = rankOf(hits, target);
  return rank <= k ? 1 / Math.log2(rank + 1) : 0;
}

function isUnverified(row) {
  if (!row) return false;
  if (row.unverified === true) return true;
  const doc = row.doc ?? row;
  return doc.provenance === 'model' && doc.verified !== true;
}

function topIds(rows) {
  return rows.slice(0, 3).map((row) => row?.doc_id ?? row?.doc?.doc_id).filter(Boolean);
}

function summarize(results) {
  const n = results.length || 1;
  const at = (k) => results.filter((row) => row.rank <= k).length / n;
  return {
    recall1: at(1),
    recall3: at(3),
    recall5: at(5),
    mrr: results.reduce((sum, row) => sum + (row.rank <= TOP_K ? 1 / row.rank : 0), 0) / n,
    ndcg: results.reduce((sum, row) => sum + row.ndcg, 0) / n,
    avgMs: results.reduce((sum, row) => sum + row.ms, 0) / n,
  };
}

function pct(value) {
  return `${(value * 100).toFixed(1)}%`;
}

function seed(root) {
  const dir = path.join(root, 'knowledge');
  fs.mkdirSync(dir, { recursive: true });
  for (const doc of DOCS) {
    fs.writeFileSync(path.join(dir, `${doc.doc_id}.json`), `${JSON.stringify(doc)}\n`);
  }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-recall-rag-'));
try {
  const store = new MemoryStore(root).init();
  seed(root);
  const docs = store.documents();
  if (docs.length !== DOCS.length) throw new Error(`seeded ${docs.length}, expected ${DOCS.length}`);
  const known = new Set(DOCS.map((doc) => doc.doc_id));
  for (const query of EVAL_QUERIES) {
    if (!known.has(query.target)) throw new Error(`${query.id} targets missing doc ${query.target}`);
  }

  const endpoint = normalizeExternal({
    embedBaseUrl: EMBED_BASE,
    embedModel: EMBED_MODEL,
    rerankBaseUrl: RERANK_BASE,
    rerankModel: RERANK_MODEL,
    timeoutMs: 120000,
  });
  const identity = embeddingIdentity(endpoint);
  console.error(`building RAG index: ${docs.length} docs, ${identity.model} @ ${identity.endpoint}`);
  const built = await buildRagIndex(store, endpoint, { force: true });
  if (!built.ok) throw new Error(`RAG index build failed: ${built.error ?? 'unknown'}`);
  const stats = ragStats(store.root);
  console.error(`index: ${stats.docs} docs, ${stats.dim}d, ${stats.model}, deduped=${stats.deduped}`);

  const modes = ['local', 'embedding'];
  if (HAS_RERANK) modes.push('rerank', 'rag');
  if (HAS_RERANK && WEIGHTS.length > 0) {
    for (const weight of WEIGHTS) modes.push(`rw${weight}`);
  }
  if (HAS_RERANK && WEIGHTS.length > 0 && GATE !== null) {
    for (const weight of WEIGHTS) modes.push(`rw${weight}g${GATE}`);
  }
  if (HAS_RERANK && WEIGHTS.length > 0 && LOCAL_WEIGHTS.length > 0) {
    for (const weight of WEIGHTS) {
      for (const localWeight of LOCAL_WEIGHTS) modes.push(`rw${weight}lw${localWeight}`);
    }
  }
  if (HAS_RERANK && ROUTE_LOCAL_FIRST) modes.push('route-local-first');
  if (HAS_RERANK && ROUTE_DEFAULT) {
    if (!WEIGHTS.includes(2)) throw new Error('--route-default requires --weights=2 (the high-RAG arm)');
    modes.push('route-default');
  }
  const perMode = Object.fromEntries(modes.map((mode) => [mode, []]));
  const perQuery = [];

  // The plugin path needs a normalized config; the endpoint fields are the
  // same ones the panel saves.
  const ragConfig = normalizeConfig({
    ragMount: true,
    ragMode: HAS_RERANK ? 'hybrid' : 'embedding',
    defaultTopK: TOP_K,
    externalEmbedBaseUrl: EMBED_BASE,
    externalEmbedModel: EMBED_MODEL,
    externalRerankBaseUrl: RERANK_BASE,
    externalRerankModel: RERANK_MODEL,
    externalTimeoutMs: 120000,
    ragFusion: FUSION,
  });

  for (const query of EVAL_QUERIES) {
    const localStarted = performance.now();
    const localHits = store.search(query.text, { mode: 'hybrid', topK: 40 });
    perMode.local.push({
      query: query.id,
      kind: query.kind,
      mode: 'local',
      target: query.target,
      top: topIds(localHits),
      rank: rankOf(localHits, query.target),
      ms: performance.now() - localStarted,
      ndcg: ndcgAt(localHits, query.target, TOP_K),
      unverifiedTop3: localHits.slice(0, 3).some((hit) => hit.unverified === true),
    });

    const embedStarted = performance.now();
    const embedded = await embed(endpoint, query.text);
    if (!embedded.ok) throw new Error(`${query.id} embedding failed: ${embedded.error}`);
    const vector = embedded.vectors[0];
    const candidates = ragCandidates(store, vector, {
      topK: 40,
      model: identity.model,
      endpoint: identity.endpoint,
      space: identity.space,
    });
    if (!candidates.ok) throw new Error(`${query.id} ragCandidates failed: ${candidates.reason ?? 'unknown'}`);
    const embeddingRows = candidates.candidates.map((row) => ({
      doc_id: row.doc.doc_id,
      doc: row.doc,
      unverified: isUnverified(row),
    }));
    const embeddingMs = performance.now() - embedStarted;
    perMode.embedding.push({
      query: query.id,
      kind: query.kind,
      mode: 'embedding',
      target: query.target,
      top: topIds(embeddingRows),
      rank: rankOf(embeddingRows, query.target),
      ms: embeddingMs,
      ndcg: ndcgAt(embeddingRows, query.target, TOP_K),
      unverifiedTop3: embeddingRows.slice(0, 3).some(isUnverified),
    });

    if (HAS_RERANK) {
      const rerankStarted = performance.now();
      const reranked = await rerankCandidates(endpoint, query.text, candidates.candidates.slice(0, 20), {
        topK: 20,
      });
      if (!reranked.ok) throw new Error(`${query.id} rerank failed: ${reranked.error}`);
      if (reranked.via !== 'rerank') {
        throw new Error(`${query.id} rerank unavailable: ${reranked.rerankError ?? 'unknown'}`);
      }
      const rerankRows = reranked.hits.map((row) => ({
        doc_id: row.doc.doc_id,
        doc: row.doc,
        unverified: isUnverified(row),
      }));
      const rerankMs = performance.now() - rerankStarted;
      perMode.rerank.push({
        query: query.id,
        kind: query.kind,
        mode: 'rerank',
        target: query.target,
        top: topIds(rerankRows),
        rank: rankOf(rerankRows, query.target),
        ms: rerankMs,
        ndcg: ndcgAt(rerankRows, query.target, TOP_K),
        unverifiedTop3: rerankRows.slice(0, 3).some(isUnverified),
      });

      const ragStarted = performance.now();
      const rag = await searchWithRag(
        ragConfig,
        [{ store, label: 'bench', key: 'bench', scope: 'session' }],
        query.text,
        { topK: TOP_K },
      );
      const ragHits = Array.isArray(rag.bench_hits) ? rag.bench_hits : [];
      if (!rag.ok || ragHits.length === 0) throw new Error(`${query.id} searchWithRag failed: ${rag.note ?? 'empty'}`);
      const ragConflicts = Array.isArray(rag.polarity_conflicts) ? rag.polarity_conflicts : [];
      perMode.rag.push({
        query: query.id,
        kind: query.kind,
        mode: 'rag',
        target: query.target,
        top: topIds(ragHits),
        rank: rankOf(ragHits, query.target),
        ms: performance.now() - ragStarted,
        ndcg: ndcgAt(ragHits, query.target, TOP_K),
        unverifiedTop3: ragHits.slice(0, 3).some((hit) => hit.unverified === true),
        polarityConflicts: ragConflicts.length,
      });

      if (WEIGHTS.length > 0) {
        for (const weight of WEIGHTS) {
          const variantStarted = performance.now();
          const variant = await searchWithRag(
            ragConfig,
            [{ store, label: 'bench', key: 'bench', scope: 'session' }],
            query.text,
            { topK: TOP_K, ragWeight: weight },
          );
          const variantHits = Array.isArray(variant.bench_hits) ? variant.bench_hits : [];
          if (!variant.ok || variantHits.length === 0) {
            throw new Error(`${query.id} weighted RAG failed: ${variant.note ?? 'empty'}`);
          }
          perMode[`rw${weight}`].push({
            query: query.id,
            kind: query.kind,
            mode: `rw${weight}`,
            target: query.target,
            top: topIds(variantHits),
            rank: rankOf(variantHits, query.target),
            ms: performance.now() - variantStarted,
            ndcg: ndcgAt(variantHits, query.target, TOP_K),
            unverifiedTop3: variantHits.slice(0, 3).some((hit) => hit.unverified === true),
          });
        }
      }
      if (GATE !== null) {
        for (const weight of WEIGHTS) {
          const variantStarted = performance.now();
          const variant = await searchWithRag(
            ragConfig,
            [{ store, label: 'bench', key: 'bench', scope: 'session' }],
            query.text,
            { topK: TOP_K, ragWeight: weight, unverifiedPenalty: GATE },
          );
          const variantHits = Array.isArray(variant.bench_hits) ? variant.bench_hits : [];
          if (!variant.ok || variantHits.length === 0) {
            throw new Error(`${query.id} gated RAG failed: ${variant.note ?? 'empty'}`);
          }
          perMode[`rw${weight}g${GATE}`].push({
            query: query.id,
            kind: query.kind,
            mode: `rw${weight}g${GATE}`,
            target: query.target,
            top: topIds(variantHits),
            rank: rankOf(variantHits, query.target),
            ms: performance.now() - variantStarted,
            ndcg: ndcgAt(variantHits, query.target, TOP_K),
            unverifiedTop3: variantHits.slice(0, 3).some((hit) => hit.unverified === true),
          });
        }
      }
      if (LOCAL_WEIGHTS.length > 0) {
        for (const weight of WEIGHTS) {
          for (const localWeight of LOCAL_WEIGHTS) {
            const variantStarted = performance.now();
            const variant = await searchWithRag(
              ragConfig,
              [{ store, label: 'bench', key: 'bench', scope: 'session' }],
              query.text,
              { topK: TOP_K, ragWeight: weight, localWeight },
            );
            const variantHits = Array.isArray(variant.bench_hits) ? variant.bench_hits : [];
            if (!variant.ok || variantHits.length === 0) {
              throw new Error(`${query.id} weighted-local RAG failed: ${variant.note ?? 'empty'}`);
            }
            perMode[`rw${weight}lw${localWeight}`].push({
              query: query.id,
              kind: query.kind,
              mode: `rw${weight}lw${localWeight}`,
              target: query.target,
              top: topIds(variantHits),
              rank: rankOf(variantHits, query.target),
              ms: performance.now() - variantStarted,
              ndcg: ndcgAt(variantHits, query.target, TOP_K),
              unverifiedTop3: variantHits.slice(0, 3).some((hit) => hit.unverified === true),
            });
          }
        }
      }
      if (ROUTE_LOCAL_FIRST) {
        // Production-shape route: exact/policy questions stay lexical, open
        // questions use the reranked candidates. This is the same predicate
        // aim_search uses, so the benchmark measures what ships.
        const useLocal = shouldPreferLocalQuery(query.text);
        const chosen = useLocal
          ? perMode.local[perMode.local.length - 1]
          : perMode.rerank[perMode.rerank.length - 1];
        perMode['route-local-first'].push({
          ...chosen,
          mode: useLocal ? 'route-local' : 'route-rerank',
        });
      }
      if (ROUTE_DEFAULT) {
        // Exploratory post-hoc route: default-state questions use the lexical
        // arm; everything else uses the high-RAG arm. This is deliberately not
        // a production default until it is validated on more query sets.
        const useLocal = /默认/.test(query.text);
        const chosen = useLocal
          ? perMode.local[perMode.local.length - 1]
          : perMode.rw2[perMode.rw2.length - 1];
        perMode['route-default'].push({
          ...chosen,
          mode: useLocal ? 'route-local' : 'route-rw2',
        });
      }
    }

    for (const mode of modes) {
      perQuery.push(perMode[mode][perMode[mode].length - 1]);
    }
  }

  const summary = Object.fromEntries(modes.map((mode) => [mode, summarize(perMode[mode])]));
  const byKind = {};
  for (const kind of KINDS) {
    byKind[kind] = Object.fromEntries(modes.map((mode) => [
      mode,
      summarize(perMode[mode].filter((row) => row.kind === kind)),
    ]));
  }
  const actualRows = perMode.rag ?? perMode.embedding;
  const provenanceRows = actualRows.filter((row) => row.kind === 'provenance');
  const unverifiedRate = provenanceRows.length === 0
    ? 0
    : provenanceRows.filter((row) => row.unverifiedTop3).length / provenanceRows.length;

  const result = {
    docs: docs.length,
    queries: EVAL_QUERIES.length,
    topK: TOP_K,
    fusion: FUSION,
    models: {
      embed: { baseUrl: EMBED_BASE, model: EMBED_MODEL, dim: stats.dim },
      rerank: HAS_RERANK ? { baseUrl: RERANK_BASE, model: RERANK_MODEL } : null,
    },
    summary,
    byKind,
    unverifiedTop3Rate: { [perMode.rag ? 'rag' : 'embedding']: unverifiedRate },
    perQuery,
  };

  if (JSON_OUT) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`recall benchmark (real models): ${docs.length} memories, ${EVAL_QUERIES.length} queries, top${TOP_K}${EVAL_LABEL}`);
    console.log(`embedding: ${EMBED_MODEL} (${stats.dim}d) @ ${EMBED_BASE}`);
    if (HAS_RERANK) console.log(`rerank:    ${RERANK_MODEL} @ ${RERANK_BASE}`);
    console.log(`rag fusion: ${FUSION}`);
    console.log('');
    console.log('mode        R@1      R@3      R@5      MRR      nDCG     avg ms');
    for (const mode of modes) {
      const s = summary[mode];
      console.log([
        mode.padEnd(10),
        pct(s.recall1).padStart(7),
        pct(s.recall3).padStart(7),
        pct(s.recall5).padStart(7),
        s.mrr.toFixed(3).padStart(7),
        s.ndcg.toFixed(3).padStart(7),
        s.avgMs.toFixed(2).padStart(7),
      ].join('  '));
    }
    console.log('');
    console.log('by kind');
    for (const kind of KINDS) {
      console.log(`  ${kind}`);
      for (const mode of modes) {
        const s = byKind[kind][mode];
        console.log(`    ${mode.padEnd(10)} R@1 ${pct(s.recall1).padStart(6)}  R@3 ${pct(s.recall3).padStart(6)}  R@5 ${pct(s.recall5).padStart(6)}  MRR ${s.mrr.toFixed(3)}`);
      }
    }
    console.log('');
    console.log(`unverified claims in top-3 (${perMode.rag ? 'rag' : 'embedding'}, provenance queries): ${pct(unverifiedRate)}`);
    for (const mode of ['embedding', 'rerank', 'rag']) {
      if (!perMode[mode]) continue;
      const misses = perMode[mode].filter((row) => row.rank > 5);
      if (misses.length === 0) continue;
      console.log('');
      console.log(`${mode} misses outside top-5:`);
      for (const row of misses) {
        console.log(`  ${row.query} (${row.kind}) rank=${row.rank === Infinity ? 'miss' : row.rank} target=${row.target}`);
      }
    }
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
