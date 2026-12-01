#!/usr/bin/env python3
"""Convert C-MTEB DuRetrieval parquet files to the JSONL layout used by
scripts/bench-cmteb.mjs.

Usage:
  python scripts/cmteb-parquet-to-jsonl.py --data-dir=<dir>

The directory must contain corpus.parquet, queries.parquet and qrels.parquet.
Outputs corpus.jsonl, queries.jsonl and qrels.jsonl next to them. Passages are
not truncated here; the benchmark script does the retrieval.
"""
import argparse
from pathlib import Path

import pandas as pd


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--data-dir', required=True)
    args = parser.parse_args()
    base = Path(args.data_dir)

    corpus = pd.read_parquet(base / 'corpus.parquet')
    queries = pd.read_parquet(base / 'queries.parquet')
    qrels = pd.read_parquet(base / 'qrels.parquet')

    corpus.rename(columns={'id': '_id'})[['_id', 'text']].to_json(
        base / 'corpus.jsonl', orient='records', lines=True, force_ascii=False,
    )
    queries.rename(columns={'id': '_id'})[['_id', 'text']].to_json(
        base / 'queries.jsonl', orient='records', lines=True, force_ascii=False,
    )
    qrels.rename(columns={'qid': 'query-id', 'pid': 'corpus-id'})[
        ['query-id', 'corpus-id', 'score']
    ].to_json(base / 'qrels.jsonl', orient='records', lines=True, force_ascii=False)

    print(f"corpus={len(corpus)} queries={len(queries)} qrels={len(qrels)} "
          f"-> {base}")


if __name__ == '__main__':
    main()
