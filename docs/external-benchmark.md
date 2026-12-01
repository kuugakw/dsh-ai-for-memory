# 外部权威检索基准：BEIR SciFact

这份记录用公开的 **BEIR SciFact** 数据集做一次外部对照，避免只在自建的 20/24 条小样本上评估。

## 数据集

- 来源：[BEIR SciFact](https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip)（BEIR 官方数据集分发地址）
- 规模：**5,183 篇文档、300 条带正相关标注的 test 查询**
- 语言：英文科学文献；不是中文记忆语料，因此只用来检验检索管线本身，不直接代表中文项目记忆效果。
- 数据不提交到仓库，下载到临时目录即可。

```bash
curl -L -o scifact.zip \
  https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip
unzip scifact.zip -d scifact
```

## 结果

完整 300 条 test 查询：

| 模式 | R@1 | R@10 | MRR | nDCG@10 |
|---|---:|---:|---:|---:|
| 本地 BM25 | **50.7%** | **79.3%** | **0.598** | **0.645** |
| 本地 hybrid（BM25 + 128 维 token 哈希向量 + RRF） | 31.3% | 75.7% | 0.437 | 0.512 |

前 100 条查询，追加 Qwen 重排（对 BM25 top-20 重排到 top-10）：

| 模式 | R@1 | R@10 | MRR | nDCG@10 |
|---|---:|---:|---:|---:|
| 本地 BM25 | 56.0% | 85.0% | 0.667 | 0.712 |
| 本地 hybrid | 34.0% | 82.0% | 0.479 | 0.560 |
| **BM25 + Qwen3-Reranker-4B** | **69.0%** | **90.0%** | **0.765** | **0.798** |

复跑：

```bash
# 完整 BM25 / hybrid
node scripts/bench-beir.mjs --data-dir=<...>/scifact

# 前 100 条 + Qwen 重排
node scripts/bench-beir.mjs --data-dir=<...>/scifact --limit=100 \
  --rerank-base=http://127.0.0.1:51810 \
  --rerank-model='Qwen3-Reranker-4B-Q4_K_M (1)'
```

## 怎么读

- **BM25 是强基线**：SciFact 有大量精确科学术语，BM25 R@1 50.7%、R@10 79.3%。这也解释了为什么在项目记忆里 BM25 常常比哈希向量可靠。
- **本地 hybrid 反而更差**：SciFact 上 31.3% R@1。因为这里的“vector”只是 token 哈希，不是真正的语义模型；它会把长尾词/同义改写当成弱信号，RRF 把 BM25 的精确排名稀释了。这不是“混合检索没用”，而是“这个零依赖哈希向量在英文科学文献上不够格”。
- **Qwen 重排收益明显**：100 条子集上 R@1 56.0% → 69.0%，R@10 85% → 90%，nDCG 0.712 → 0.798。这是目前项目里最值得保留的“强重排”证据。
- **子集不是全量**：重排只跑了前 100 条（BEIR SciFact 有 300 条 test 查询），因为 4B 重排在 CPU 上约秒级/查询；完整 300 条需要更长运行时间。BM25/hybrid 的 300 条数字是全量。
- **未测真实 dense**：没有把 5,183 篇文档全部用 Qwen embedding 建索引；那需要数小时 CPU。这里只测 lexical 与重排，不能把结果外推成“真实 RAG 已验”。
- **数据集偏差**：英文科学摘要与中文项目记忆不同；SciFact 的 qrels 只有二值相关，指标与业务价值不完全一致。

## 对项目的直接结论

1. **BM25 不能丢**；在权威集上它仍是主召回。
2. **当前哈希向量不适合作为通用 hybrid 的第二路**；在 SciFact 上明显拖后腿。要改善语义召回，应换成真实 Embedding，而不是继续调 RRF。
3. **重排值得投入**：Qwen rerank 在权威集上带来两位数 R@1 提升；它比再调融合权重更有依据。
4. **下一步的外部评测**应补真实 dense 索引（哪怕先用小模型）和中文集（如 C-MTEB 的 T2Retrieval/DuRetrieval），并区分“召回失败”和“排序失败”。
