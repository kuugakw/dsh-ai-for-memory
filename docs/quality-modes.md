# 默认自动与高质量额外选项

默认 `auto`，但它**不下载模型、不建索引、不配置外部服务**。低配机器没有这些模型时，自动解析结果就是本地检索；想要更高质量，再显式配置额外选项。

## 默认：自动（没有模型时就是本地）

- `retrievalMode: 'auto'`
- 没有本地模型/外部模型时：本地 BM25 + 128 维 token 哈希向量，不调用 Embedding / Rerank
- 本地已有模型时：自动使用可用的 Embedding（必要时 Rerank）
- 不会因为“默认自动”就下载模型或建索引；这些资源本来就要用户自己配置
- 如果想强制锁定轻量路径：`retrievalMode: 'local'`

`aim_search` 默认的本地 `mode=bm25` 只走关键词；`mode=hybrid` 才会加入 128 维本地哈希向量，它不是真实语义模型。

低配用户通常不会下载 4B 模型，所以默认自动实际落到本地；配置了模型的人已经知道自己在做什么，让自动利用现成模型是合理的。

## 额外选项 A：Embedding 语义召回

**效果更好，但需要模型和离线索引。**

- 配置：`retrievalMode: 'embedding'`
- 需要一个 OpenAI 兼容的 Embedding 服务（面板「外部模型」里配置）
- 首次使用要对知识库建 RAG 索引：`aim_memory_admin action=index`
- 如果使用的是本机 llama.cpp Embedding 引擎且索引尚未建立，首次 `aim_search` 语义检索会先回退词面并在后台自动建立本机索引；外部 Embedding 端点仍需显式 `action=index`，不会自动上传知识正文
- 索引是**离线**的；查询时只做向量计算
- 默认排序仍把语义通道与本地 BM25 做 RRF；需要避免词面通道稀释同义改写时，可显式设置 `ragFusion: 'dense'` 只用语义通道（默认不改，短记忆语料应自行实测）

参考成本（本机实测，Qwen3-Embedding-4B Q4，CPU）：

| 项目 | 数值 |
|---|---:|
| 模型体积 | 2.33GB |
| 100k 段落建索引 | 约 73 分钟 |
| 峰值内存 | 约 4.6GB |
| 查询打分 | 约 0.46 秒/查询 |
| 100k 向量缓存 | 约 1.024GB |

参考效果（C-MTEB DuRetrieval 全量 100,001 段落 / 2,000 查询）：

| 模式 | R@1 | R@10 | MRR | nDCG@10 |
|---|---:|---:|---:|---:|
| 默认本地 BM25 | 17.3% | 61.7% | 0.740 | 0.604 |
| **Embedding dense** | **27.2%** | **89.1%** | **0.939** | **0.881** |

这是目前质量收益最大的额外选项；代价是离线建索引的时间和内存。

## 额外选项 B：Embedding + Rerank

**更高成本，不保证比纯 Embedding 更好。**

- 配置：`retrievalMode: 'hybrid'`
- 同时需要 Embedding 和 Rerank 服务
- 对候选 top-20 重排到 top-10，约增加 1 秒/查询

实测（同切片 200 条）：

| 模式 | R@1 | R@10 | nDCG@10 |
|---|---:|---:|---:|
| dense baseline | **30.6%** | 90.0% | **0.890** |
| dense + rerank | 29.9% | 90.2% | 0.886 |
| hybrid baseline | 26.0% | 87.1% | 0.825 |
| hybrid + rerank | 29.0% | **90.4%** | 0.876 |

结论：

- 对 **dense 候选**重排没有提升，R@1 和 nDCG 都略降；
- 对 **hybrid 候选**重排提升明显，但仍不如 dense baseline 的 R@1/nDCG；
- 因此 **Rerank 不作为硬默认**：`auto` 只有在 Embedding 和 Rerank 两个引擎都就绪时才解析到 `hybrid`，否则只用 Embedding 或本地；只有明确使用 hybrid 且更看重 R@10 时才值得接受这个成本。

## 自动模式怎么工作

- `retrievalMode: 'auto'` 是默认值。
- 有本地 Embedding/Rerank 引擎时自动挂载；没有时回退本地。
- 不会自动下载模型或启动未配置的引擎。
- `searchWithRag()` 的 `resolved_mode` 字段记录本次实际解析结果；主会话在 `turn/start` 冻结具体模式、`turn/end` 清理，避免引擎异步启动导致同一轮第一次 local、第二次 hybrid。需要严格可复现时仍可显式固定 local/embedding/hybrid。
- 想永远不碰模型：显式 `retrievalMode: 'local'`。

## 硬件建议

| 机器 | 建议 |
|---|---|
| 低配 / 无独显 / 离线 | 默认 `auto`；不下载模型时就是本地，不会额外调用 |
| 中配 / 能长期跑 4B 模型 | 试 `embedding`；先小范围建索引，确认时间/内存 |
| 高配 / 有 GPU | `embedding` 或 `hybrid`；仍需用评测确认 rerank 是否值得 |
| 只是偶尔检索、机器经常休眠 | `auto` 或显式 `local`；模型不必常驻 |

## 怎么切换

1. 面板「外部模型」填 Embedding（可选再填 Rerank）地址和模型；
2. 对目标知识库执行 `aim_memory_admin action=index`；
3. 把 `retrievalMode` 切到 `embedding` 或 `hybrid`；
4. 用 `aim_search` 验证命中；
5. 效果不理想或资源不足，切回 `local`，索引不影响本地检索。

索引不存在或模型不可用时，工具会给出提示并回退本地检索；默认自动路径不会依赖未配置的外部服务。

## 评测记录

完整数据、命令和失败分析见 [外部权威检索基准](external-benchmark.md)。
