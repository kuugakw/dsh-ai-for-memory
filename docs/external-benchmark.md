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
| 本地 BM25 | 48.5% | 78.2% | 0.597 | 0.635 |
| 本地 hybrid（BM25 + 128 维 token 哈希向量 + RRF） | **48.5%** | **78.5%** | **0.598** | **0.636** |

前 100 条查询，追加 Qwen 重排（对 BM25 top-20 重排到 top-10；下表重排数字是旧参数实测，BM25/hybrid 行已按新参数重跑，不能直接横比）：

| 模式 | R@1 | R@10 | MRR | nDCG@10 |
|---|---:|---:|---:|---:|
| 本地 BM25（旧参数） | 53.6% | 82.3% | 0.667 | 0.695 |
| 本地 hybrid（旧参数） | 32.3% | 78.6% | 0.479 | 0.543 |
| **BM25 + Qwen3-Reranker-4B** | **60.8%** | **86.0%** | **0.734** | **0.753** |

复跑：

```bash
node scripts/bench-beir.mjs --data-dir=<...>/scifact
node scripts/bench-beir.mjs --data-dir=<...>/scifact --limit=100 \
  --rerank-base=http://127.0.0.1:51810 \
  --rerank-model='Qwen3-Reranker-4B-Q4_K_M (1)'
```

### 怎么读

- **BM25 是强基线**：SciFact 有大量精确科学术语，BM25 R@1 48.5%、R@10 78.2%。
- **哈希 hybrid 只能当 tie-breaker**：当前权重（BM25 1.0 / 哈希向量 0.1）在 SciFact 上 R@1 与 BM25 持平（48.5%），R@10 略高（78.5%），MRR/nDCG 基本持平。此前向量权重 0.6 时 R@1 掉到 38.5%——不是“混合检索没用”，而是这个零依赖 token 哈希在英文科学文献上不足以独立支撑语义通道；调参后不再让 RRF 稀释 BM25 的精确排名。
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
- **只测 BM25 + 重排**：这一节没有在完整 100k 中文段落上跑 token 哈希 hybrid；2026-12-03 额外抽 20 条查询做 sanity check，低权重 hybrid 的 top-1 与 BM25 相同、R@10 基本持平，没有出现可复现的 R@1 收益，因此本地 hybrid 的默认权重改由 BEIR SciFact 决定，不用这 20 条反推。
- **子集偏差**：只取 qrels 中前 50 条查询，不是随机抽样；完整 2,000 条查询的绝对指标可能不同。这个数字的用途是验证“中文 + 重排”方向，不是给产品打最终分。

### 真实 dense（10k 段落受控子集）

完整 100k 段落用 Qwen3-Embedding-4B 在 CPU 上建索引需要数小时；这里用受控子集：

- 50 条查询的**全部正例**（211 条）+ **9,789 条确定性负例** = **10,000 条段落**；
- Qwen3-Embedding-4B（2560 维），文档截断到 512 字符，batch=2；
- BM25 / dense 在**同一 10k 子集**上比较，语料更小、负例更简单，**绝对值偏乐观，不能直接对比 100k 全量**；
- dense 用余弦相似度；hybrid 用等权 RRF；rerank 对 dense top-20 重排到 top-10。

| 模式 | R@1 | R@10 | MRR | nDCG@10 |
|---|---:|---:|---:|---:|
| 本地 BM25（同一子集） | 23.2% | 76.9% | 0.805 | 0.748 |
| **Qwen3-Embedding-4B dense** | **36.8%** | **97.0%** | **0.969** | **0.962** |
| BM25 + dense 等权 RRF | 26.8% | 92.2% | 0.895 | 0.874 |
| dense + Qwen3-Reranker-4B | 30.8% | 97.0% | 0.938 | 0.939 |

命令：

```bash
node scripts/bench-dense.mjs --data-dir=<...>/aim-cmteb-duretrieval \
  --embed-base=http://127.0.0.1:51809 \
  --embed-model='Qwen3-Embedding-4B-Q4_K_M.gguf' \
  --limit=50 --corpus-limit=10000 --max-chars=512 --batch-size=2
```

怎么读：

- **真实 dense 明显强于同子集 BM25**：R@1 23.2% → 36.8%，R@10 76.9% → 97.0%，nDCG 0.748 → 0.962。中文语义匹配在这个子集上确实有大幅收益。
- **这个数字偏乐观**：子集保留全部正例、负例按 id 排序取确定性样本，没有全量 100k 的困难负例；97% R@10 不能当作完整 DuRetrieval 的结果。
- **等权 hybrid 反而稀释 dense**：RRF 后 R@1 26.8%，低于 dense 36.8%。BM25 的精确排名和 dense 的语义排名等权融合，在 dense 明显更强时会拉低 top-1；这是基准结论，`RAG` 当前实现的 1:1 仍是待替换的兼容默认（见结论 #6），不是“被证明应保留”的质量默认。
- **rerank 在 dense 上反而掉点**：36.8% → 30.8%，nDCG 0.962 → 0.939；R@10 不变。一个合理解释是 Qwen reranker 更偏 lexical 证据，而 dense 已经按语义把正确段落排上来，重排把“字面不够像”的正例压下去了。这是观察，不是定论；需要看具体 query 和分数分布。
- **延迟**：10k 段落 dense 打分约 77ms/查询；建索引 10k 条约 476 秒（CPU）；rerank 约 1 秒/查询。100k 全量 dense 的成本高得多。

### 全量 100k / 200 条随机查询（已跑）

2026-12-01 实测：**全部 100,001 条中文段落**，200 条随机 test 查询，Qwen3-Embedding-4B（2560 维），文档截断 384 字符，batch=4。

| 模式 | R@1 | R@10 | MRR | nDCG@10 | 平均 ms |
|---|---:|---:|---:|---:|---:|
| 本地 BM25 | 16.7% | 62.1% | 0.742 | 0.608 | 3276 |
| **Qwen3-Embedding-4B dense** | **26.8%** | **87.8%** | **0.932** | **0.872** | 457 |
| BM25 + dense 1:1 RRF | 21.1% | 81.2% | 0.849 | 0.773 | 0.19 |
| BM25 + dense 1:2 RRF | 22.3% | 84.9% | 0.880 | 0.811 | 0.19 |
| BM25 + dense 1:3 RRF | 23.1% | 85.9% | 0.890 | 0.824 | 0.19 |

建索引耗时 **4360.9 秒（约 73 分钟，CPU）**；索引阶段 100k 条向量常驻内存。

前 50 条查询的 rerank 候选源对比（**只在这 50 条切片上比较；同切片基线未在同一进程重算**）：

| 候选源 | R@1 | R@10 | MRR | nDCG@10 |
|---|---:|---:|---:|---:|
| dense top-20 | 23.7% | 91.6% | 0.937 | 0.896 |
| 1:2 hybrid top-20 | 23.3% | 92.1% | 0.937 | 0.896 |

命令：

```bash
node --max-old-space-size=4096 scripts/bench-dense.mjs \
  --data-dir=<...>/aim-cmteb-duretrieval \
  --embed-base=http://127.0.0.1:51809 \
  --embed-model='Qwen3-Embedding-4B-Q4_K_M.gguf' \
  --limit=200 --corpus-limit=0 --sample=1 \
  --max-chars=384 --batch-size=4 \
  --rerank-limit=50 --rerank-sources=dense,hybrid2 \
  --rerank-base=http://127.0.0.1:51810 \
  --rerank-model='Qwen3-Reranker-4B-Q4_K_M (1)'
```

怎么读：

- **全量 dense 仍然明显强于 BM25**：R@1 16.7% → 26.8%，R@10 62.1% → 87.8%，nDCG 0.608 → 0.872；但比 10k 受控子集的 97% R@10 低很多，证明子集确实偏乐观。
- **加权 hybrid 比等权好，但仍不如纯 dense**：1:3 RRF 到 23.1% R@1，dense 26.8%；1:1 只有 21.1%。基准建议 dense 单独使用或给更高权重；线上 RAG 目前仍是 1:1 兼容默认，迁移是待办，不是“已采用 benchmark 最优”。
- **rerank 的候选源差异很小**：dense 和 1:2 hybrid 在同一个 50 条切片上都是 nDCG 0.896，hybrid R@10 略高、R@1 略低。没有足够证据选型；需要 `rerankBaseline` 同切片基线（脚本已输出）再下结论。
- **10k 受控子集上 dense 后 rerank 是掉点的**（36.8→30.8 R@1）；全量这里看不出提升，因为缺少同切片基线。因此**基准建议**是：先保留 dense-only，把 rerank 作为候选级实验，不要默认叠加；线上 RAG 仍按当前 1:1 路径运行，不能把这条建议当成已接线。
- **成本**：全量 100k 建索引 73 分钟、峰值内存约 4.6GB；BM25 约 3.3 秒/查询，dense 约 0.46 秒/查询。这不是在线延迟，是离线评测成本。

### 全量 100k / 2,000 条查询（最终）

2026-12-02 实测：全部 100,001 条段落、**全部 2,000 条 test 查询**；Qwen3-Embedding-4B，文档截断 384 字符，batch=4；向量缓存 1.024GB。

| 模式 | R@1 | R@10 | MRR | nDCG@10 | 平均 ms |
|---|---:|---:|---:|---:|---:|
| 本地 BM25 | 17.3% | 61.7% | 0.740 | 0.604 | 3224 |
| **Qwen3-Embedding-4B dense** | **27.2%** | **89.1%** | **0.939** | **0.881** | 456 |
| BM25 + dense 1:1 RRF | 22.1% | 82.6% | 0.871 | 0.786 | 0.17 |
| BM25 + dense 1:2 RRF | 23.9% | 85.4% | 0.899 | 0.822 | 0.17 |
| BM25 + dense 1:3 RRF | 24.5% | 86.6% | 0.908 | 0.837 | 0.17 |

建索引 **4376.1 秒（约 73 分钟）**；缓存文件 `*.f32` **1,024,010,240 字节**。

**同切片 rerank 对比**（200 条查询，脚本输出 `base:*` 与 `rr:*`）：

| 候选源 | R@1 | R@10 | MRR | nDCG@10 |
|---|---:|---:|---:|---:|
| dense baseline | **30.6%** | 90.0% | **0.943** | **0.890** |
| dense + rerank | 29.9% | **90.2%** | 0.931 | 0.886 |
| 1:2 hybrid baseline | 26.0% | 87.1% | 0.886 | 0.825 |
| 1:2 hybrid + rerank | 29.0% | **90.4%** | 0.921 | 0.876 |

怎么读：

- **dense-only 是总体最优**：2,000 条全量 R@1 27.2%、R@10 89.1%、nDCG 0.881，均高于 BM25 和所有加权 hybrid。
- **rerank 不是稳定增益**：dense 候选上 R@1 30.6→29.9、nDCG 0.890→0.886，只有 R@10 +0.2；hybrid 候选上提升明显（26.0→29.0 R@1、nDCG 0.825→0.876），但仍低于 dense baseline 的 R@1/nDCG。
- **候选源比 rerank 本身更重要**：dense baseline 30.6% R@1 已经高于 hybrid+rerank 的 29.0%；先保证 dense 召回，再谈重排。
- **hybrid 权重仍然救不回来**：1:3 是加权 hybrid 最好，但 24.5% R@1 仍低于 dense 27.2%。**基准结论**是不建议把 BM25 和 dense 默认 1:1/1:3 融合；线上实现目前仍是 RAG 1:1，不能把“不建议”误读成“已切换”。

复跑命令：

```bash
node --max-old-space-size=6144 scripts/bench-dense.mjs \
  --data-dir=<...>/aim-cmteb-duretrieval \
  --embed-base=http://127.0.0.1:64837 \
  --embed-model='Qwen3-Embedding-4B-Q4_K_M.gguf' \
  --limit=0 --corpus-limit=0 \
  --max-chars=384 --batch-size=4 \
  --cache=<...>/aim-cmteb-dense-100k-384 \
  --rerank-limit=200 --rerank-sources=dense,hybrid2 \
  --rerank-base=http://127.0.0.1:64838 \
  --rerank-model='Qwen3-Reranker-4B-Q4_K_M (1)'
```

## 三、Margin 门控 vs 等权 RRF（复用 1.024GB 缓存）

在 100k 语料的同一批 200 条查询上，用 dense 的 top-1/top-2 余弦差作为门控信号：

- margin < 阈值：改用词法通道仲裁（等权 RRF 或 dense 2:1 RRF）；
- 否则完全使用 dense 排序。

| 模式 | R@1 | R@10 | MRR | nDCG@10 |
|---|---:|---:|---:|---:|
| dense-only | **26.8%** | **87.8%** | **0.932** | **0.872** |
| 等权 hybrid | 21.1% | 81.2% | 0.849 | 0.773 |
| gate 0.02（等权仲裁） | 25.7% | 86.6% | 0.921 | 0.854 |
| gate 0.02（dense 2:1） | 25.9% | 87.4% | 0.929 | 0.863 |
| gate 0.03（dense 2:1） | 25.9% | 87.1% | 0.927 | 0.857 |
| gate 0.05（dense 2:1） | 25.3% | 86.1% | 0.916 | 0.843 |

200 条查询的 dense margin：p10 **0.0041**、p50 **0.0343**、p90 **0.0957**；阈值 0.03 时 92/200 条会切到词法仲裁。

复跑：

```bash
node --max-old-space-size=6144 scripts/bench-dense.mjs \
  --data-dir=<...>/aim-cmteb-duretrieval \
  --embed-base=http://127.0.0.1:64837 \
  --embed-model='Qwen3-Embedding-4B-Q4_K_M.gguf' \
  --limit=200 --corpus-limit=0 --sample=1 \
  --max-chars=384 --batch-size=4 \
  --cache=<...>/aim-cmteb-dense-100k-384 \
  --margin-thresholds=0.02,0.03,0.04,0.05,0.06
```

结论：

- margin 门控**确实比等权 RRF 好**：25.9% / 87.4% / nDCG 0.863 对 21.1% / 81.2% / 0.773；
- 但它**仍然输给纯 dense**：26.8% / 87.8% / nDCG 0.872；阈值从 0.02 调到 0.06 都没有翻盘；
- 因此当前不把 margin 门控接入产品。它需要新增一个阈值参数，而在这份外部数据上只证明“少伤一点”，没有证明“更好”。等权 RRF 的问题不是缺一个门控，而是词法通道在 dense 已经排好时仍会添噪。

## 四、对项目的直接结论

1. **BM25 不能丢**；两个权威集上它都是可靠的主召回。
2. **当前哈希向量不适合作为通用 hybrid 的第二路**；在 SciFact 上 hybrid 比纯 BM25 低 **18.8pp R@1**（30.0% vs 48.8%），nDCG 低 0.132。轻量路径默认因此改为 `mode=bm25`；`hybrid` 仍可显式选择，但要预期被高频共享 token 的噪声稀释。
3. **真实 dense 是当前最优主召回**：100k 中文段落 / 2,000 条查询上 dense R@1 27.2%、R@10 89.1%、nDCG 0.881，高于 BM25 的 17.3% / 61.7% / 0.604。加权 hybrid 最好也只有 24.5% R@1。
4. **rerank 不默认叠加**：dense 候选上同切片略掉点，hybrid 候选上提升但仍不如 dense-only。候选源选择优先于 reranker。
5. **生产形态**：dense 索引离线构建并持久化缓存；无模型时在线默认 BM25。启用真实模型时当前 RAG 路径仍是 **dense 召回 + 本地 BM25 的 1:1 RRF**；通道权重为 1:1，但每个文档按“实际命中通道数的平方根”归一化，且 usage/confidence/unverified 先验已放回通道内。它不是 dense-only，也不能直接套用下面旧基准的等权 RRF 数字。当前 73 分钟建索引、4.6GB 峰值内存决定它不能放在请求路径里。
6. **关于保留 hybrid/RRF 的明确取舍**：旧基准上等权 RRF **劣于纯 dense，也劣于纯 BM25**（SciFact hybrid 30.0% R@1 vs BM25 48.8%；DuRetrieval 21.1% vs dense 27.2%）。这些数字来自未做 coverage 归一化的 `rrfFuse`，不能当作当前实现的新结论；当前实现至少修掉了“单通道 rank 1 必输给双通道 rank 40”的结构性缺陷，但 dense-only 是否更好仍需用同一测试集重跑。产品默认保持：无模型用 BM25；有真实 Embedding 时进入 RAG RRF（不是 dense-only）；`hybrid` 保留用于短记忆文本兼容与可选实验。41 条记忆集上本地 hybrid 70.8% 略高于旧 RAG 66.7%，样本太小且两波方向相反，不足以推翻这条取舍。
