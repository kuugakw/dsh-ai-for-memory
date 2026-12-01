# 外部权威检索基准：BEIR SciFact 与 C-MTEB DuRetrieval

这份记录用两个公开检索数据集做外部对照，避免只在自建的 20/24 条小样本上评估：

- **BEIR SciFact**：英文科学文献；
- **C-MTEB DuRetrieval**：中文网页搜索段落检索。

两个数据集都不提交到仓库。

## 一、BEIR SciFact

### 数据集

- 来源：[BEIR SciFact](https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip)（BEIR 官方数据集分发地址）
- 规模：**5,183 篇文档、300 条带正相关标注的 test 查询**
- 语言：英文科学文献；不是中文记忆语料，因此只用来检验检索管线本身，不直接代表中文项目记忆效果。

```bash
curl -L -o scifact.zip \
  https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip
unzip scifact.zip -d scifact
```

### 结果

完整 300 条 test 查询：

| 模式 | R@1 | R@10 | MRR | nDCG@10 |
|---|---:|---:|---:|---:|
| 本地 BM25 | **48.8%** | **77.5%** | **0.598** | **0.634** |
| 本地 hybrid（BM25 + 128 维 token 哈希向量 + RRF） | 30.0% | 73.7% | 0.437 | 0.502 |

前 100 条查询，追加 Qwen 重排（对 BM25 top-20 重排到 top-10）：

| 模式 | R@1 | R@10 | MRR | nDCG@10 |
|---|---:|---:|---:|---:|
| 本地 BM25 | 53.6% | 82.3% | 0.667 | 0.695 |
| 本地 hybrid | 32.3% | 78.6% | 0.479 | 0.543 |
| **BM25 + Qwen3-Reranker-4B** | **60.8%** | **86.0%** | **0.734** | **0.753** |

复跑：

```bash
node scripts/bench-beir.mjs --data-dir=<...>/scifact
node scripts/bench-beir.mjs --data-dir=<...>/scifact --limit=100 \
  --rerank-base=http://127.0.0.1:51810 \
  --rerank-model='Qwen3-Reranker-4B-Q4_K_M (1)'
```

### 怎么读

- **BM25 是强基线**：SciFact 有大量精确科学术语，BM25 R@1 48.8%、R@10 77.5%。
- **本地 hybrid 反而更差**：SciFact 上 30.0% R@1。因为这里的“vector”只是 token 哈希，不是真正的语义模型；它会把长尾词/同义改写当成弱信号，RRF 把 BM25 的精确排名稀释了。这不是“混合检索没用”，而是“这个零依赖哈希向量在英文科学文献上不够格”。
- **Qwen 重排有稳定收益**：100 条子集上 R@1 53.6% → 60.8%，R@10 82.3% → 86.0%，MRR 0.667 → 0.734，nDCG 0.695 → 0.753。提升是真实的，但不是两位数；在 SciFact 这种 lexical 很强的数据上，重排主要修 top-1 排序，不是无中生有。
- **子集不是全量**：重排只跑了前 100 条（BEIR SciFact 有 300 条 test 查询），因为 4B 重排在 CPU 上秒级/查询；完整 300 条需要更长运行时间。BM25/hybrid 的 300 条数字是全量。
- **未测真实 dense**：没有把 5,183 篇文档全部用 Qwen embedding 建索引；那需要数小时 CPU。这里只测 lexical 与重排，不能把结果外推成“真实 RAG 已验”。
- **数据集偏差**：英文科学摘要与中文项目记忆不同；SciFact 的 qrels 只有二值相关，指标与业务价值不完全一致。数据集许可请以 BEIR/SciFact 原仓库为准。

## 二、中文：C-MTEB DuRetrieval

### 数据集

- 来源：[C-MTEB/DuRetrieval](https://huggingface.co/datasets/C-MTEB/DuRetrieval)（中文网页搜索段落检索，C-Pack / C-MTEB 的一部分）
- 镜像下载：[hf-mirror.com/C-MTEB/DuRetrieval](https://hf-mirror.com/datasets/C-MTEB/DuRetrieval)
- 规模：**100,001 条段落、2,000 条查询、9,839 条正相关 qrels**（平均约 4.9 条相关段落/查询）
- 数据不提交；parquet 转 JSONL 后再评测。

```bash
BASE=https://hf-mirror.com/datasets/C-MTEB
curl -L -o corpus.parquet \
  "$BASE/DuRetrieval/resolve/main/data/corpus-00000-of-00001-19b9e924cb33e4d5.parquet"
curl -L -o queries.parquet \
  "$BASE/DuRetrieval/resolve/main/data/queries-00000-of-00001-7c7edb40be6b560c.parquet"
curl -L -o qrels.parquet \
  "$BASE/DuRetrieval-qrels/resolve/main/data/dev-00000-of-00001-d3c385852a7c0c9d.parquet"

python -m pip install pyarrow
python scripts/cmteb-parquet-to-jsonl.py --data-dir=<...>/aim-cmteb-duretrieval

node scripts/bench-cmteb.mjs --data-dir=<...>/aim-cmteb-duretrieval --limit=50
```

### 结果

前 50 条查询（不是完整 2,000 条；BM25 全量 100k 语料在 CPU 上约 8 秒/查询）：

| 模式 | R@1 | R@10 | MRR | nDCG@10 |
|---|---:|---:|---:|---:|
| 本地 BM25 | 15.6% | 58.3% | 0.644 | 0.551 |
| **BM25 + Qwen3-Reranker-4B** | **21.6%** | **63.6%** | **0.742** | **0.640** |

复跑重排：

```bash
node scripts/bench-cmteb.mjs --data-dir=<...>/aim-cmteb-duretrieval --limit=50 \
  --rerank-base=http://127.0.0.1:51810 \
  --rerank-model='Qwen3-Reranker-4B-Q4_K_M (1)'
```

### 怎么读

- **中文 BM25 也能打**：100k 中文段落上 R@10 58.3%、MRR 0.644；R@1 只有 15.6% 很大程度是因为这里每个查询平均有约 5 条相关段落，Recall@1 的分母不是 1。
- **Qwen 重排跨语言仍有收益**：50 条子集 R@1 15.6% → 21.6%，R@10 58.3% → 63.6%，MRR 0.644 → 0.742，nDCG 0.551 → 0.640。nDCG +0.089，比 SciFact 上的 +0.058 更大。
- **延迟高**：100k 段落的 BM25 在 JS 单进程里约 8 秒/查询，重排本身约 4 秒/查询；这是评测环境，不是生产默认。
- **只测 BM25 + 重排**：没有在 100k 中文段落上跑 token 哈希 hybrid，也没有跑真实 dense；两者都需要单独索引和更长时间，不能从这张表外推。
- **子集偏差**：只取 qrels 中前 50 条查询，不是随机抽样；完整 2,000 条查询的绝对指标可能不同。这个数字的用途是验证“中文 + 重排”方向，不是给产品打最终分。

## 三、对项目的直接结论

1. **BM25 不能丢**；两个权威集上它都是可靠的主召回。
2. **当前哈希向量不适合作为通用 hybrid 的第二路**；在 SciFact 上明显拖后腿。要改善语义召回，应换成真实 Embedding，而不是继续调 RRF。
3. **重排值得投入**：英文 +7.2pp R@1，中文 +6.0pp R@1；两个语言方向一致，且中文 nDCG 提升更明显。它比再调融合权重更有依据。
4. **下一步**：在中文 100k 段落上补真实 dense（哪怕先用小模型），并把中文查询扩到 200–500 条随机样本；同时区分“召回失败”和“排序失败”。
