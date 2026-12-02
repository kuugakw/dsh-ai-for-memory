# 轻量默认与高质量额外选项

默认只保证低配机器能跑；效果更好的模式全部是**显式可选**，不默认下载模型、不默认建索引、不默认发外部请求。

## 默认：轻量本地检索

- `retrievalMode: 'local'`
- 本地 BM25 + 128 维 token 哈希向量；不调用 Embedding / Rerank 模型
- 不需要建索引，不需要 GPU，不增加网络请求
- 适合低配笔记本、离线环境、首次使用

`aim_search` 默认的本地 `mode=hybrid` 也只是 BM25 + 本地哈希，不是真实语义模型。

## 额外选项 A：Embedding 语义召回

**效果更好，但需要模型和离线索引。**

- 配置：`retrievalMode: 'embedding'`
- 需要一个 OpenAI 兼容的 Embedding 服务（面板「外部模型」里配置）
- 首次使用要对知识库建 RAG 索引：`aim_memory action=index`
- 索引是**离线**的；查询时只做向量计算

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
- 因此 **Rerank 不作为默认**，只有在明确使用 hybrid 且更看重 R@10 时才值得试。

## 额外选项 C：自动模式

- `retrievalMode: 'auto'`
- 有本地模型时自动挂载；没有则本地。
- 这是**显式 opt-in**，不是默认。低配机器不要选它，否则模型一启动就可能增加索引/模型调用。

## 硬件建议

| 机器 | 建议 |
|---|---|
| 低配 / 无独显 / 离线 | 默认 `local`；不建索引、不配模型 |
| 中配 / 能长期跑 4B 模型 | 试 `embedding`；先小范围建索引，确认时间/内存 |
| 高配 / 有 GPU | `embedding` 或 `hybrid`；仍需用评测确认 rerank 是否值得 |
| 只是偶尔检索、机器经常休眠 | 默认 `local`；索引服务/模型不必常驻 |

## 怎么切换

1. 面板「外部模型」填 Embedding（可选再填 Rerank）地址和模型；
2. 对目标知识库执行 `aim_memory action=index`；
3. 把 `retrievalMode` 切到 `embedding` 或 `hybrid`；
4. 用 `aim_search` 验证命中；
5. 效果不理想或资源不足，切回 `local`，索引不影响本地检索。

索引不存在或模型不可用时，工具会给出提示并回退本地检索，不会让低配默认路径依赖外部服务。

## 评测记录

完整数据、命令和失败分析见 [外部权威检索基准](external-benchmark.md)。
