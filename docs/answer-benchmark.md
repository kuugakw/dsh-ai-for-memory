# 端到端答案基准（模型答对率）

召回基准回答“目标记忆有没有进 top-K”；它**不能**回答“模型最后有没有答对”。一个检索正确的上下文仍可能被模型答反、答成干扰项，或者在有未确认说法时把 9090 当成 8081。本基准补的是最后一层：**在固定上下文和固定判分规则下，模型的答案正确率**。

## 三种上下文

同一批 41 条记忆、20 条查询（与 [记忆召回基准](recall-benchmark.md) 共用数据集），只改变交给模型的上下文：

| 模式 | 上下文 | 用途 |
|---|---|---|
| `closed` | 无记忆 | 闭卷基线；项目事实通常答不出来，用来量化“模型先验” |
| `retrieved` | 本地检索 top-K | 真实路径；同时记录目标是否命中，拆开检索失败和答题失败 |
| `oracle` | 只放已验证目标记忆 | 答案上限；如果 oracle 也低，问题在答题/判分，不在检索 |

`retrieved` 的检索器可选 `bm25` / `vector` / `hybrid`，默认 `bm25`，和产品默认路径一致；真实 Embedding/RAG 路径暂不在这个脚本里，避免把“有没有模型”和“答案对不对”混成一个变量。

## 判分不是“模型再判一次”

每个问题在 `scripts/answer-dataset.mjs` 里有：

- `required`：必须出现的 key facts，组间 ALL、组内 ANY；
- `forbidden`：不能出现的错误断言；正确答法里为了排除干扰项而提到错误值（例如“不是 9090”）可以放行；
- `reference`：给人看的参考答案，不要求模型逐字复述。

判分是确定性的正则/关键词匹配，**不调用第二个模型**。这样同一答案重复跑得到同一分，也能在 CI 和不同模型之间比较。代价是：它只覆盖预先写好的关键事实，不能识别所有同义改写；遇到“答对了但措辞完全不在 rubric 里”时会低估。宁可低估、不把 LLM judge 的偏好当成 ground truth。

否定语境只对被 `forbidden` 的错误值放行（“不是 9090”可以），不会把“不能恢复”这种错误否定当成正确；后者会因为没有命中 required 的肯定事实而失败。

## 指标

```text
mode       accuracy  hit-rate  acc|hit   unknown   avg ms   tokens
closed         —         —        —        —         —        —
retrieved     ...       ...      ...      ...       ...      ...
oracle        ...       ...      ...      ...       ...      ...
```

- **accuracy**：答对率（本页标题里的“模型答对率”）。
- **hit-rate**：`retrieved` 模式下目标记忆是否在上下文；`oracle` 恒为 100%，`closed` 为无。
- **acc|hit**：目标在上下文时答对的比例。偏低说明“检索到了但答题/判分仍有问题”。
- **unknown**：回答“不知道/资料不足”的比例；闭卷下高是诚实，检索命中后仍高则是答题器没有利用上下文。
- **by kind**：`exact` / `paraphrase` / `trap` / `provenance` 分开看。尤其 `trap` 的答对率不能从召回 R@1 推出来。
- **tokens / ms**：每次调用（含 prompt）的总量；`--price-in-per-m` / `--price-out-per-m` 可选估算美元成本。

## 运行

需要一个 OpenAI 兼容的 `/v1/chat/completions` 服务（llama.cpp、Ollama、LM Studio、vLLM、云端 API 均可）：

```bash
node scripts/bench-answer.mjs \
  --chat-base=http://127.0.0.1:8080 \
  --chat-model=Qwen3-4B \
  --retrieval=bm25 --topk=5
```

常用参数：

```bash
# 三种上下文一起跑，输出机器可读结果
node scripts/bench-answer.mjs --chat-base=... --chat-model=... --json > answer.json

# 只跑检索路径；限制前 10 题
node scripts/bench-answer.mjs --chat-base=... --chat-model=... \
  --modes=retrieved --limit=10

# 不连模型，只检查数据集和 prompt
node scripts/bench-answer.mjs --dry-run

# 估算成本（每百万 token 的输入/输出价格）
node scripts/bench-answer.mjs --chat-base=... --chat-model=... \
  --price-in-per-m=0.14 --price-out-per-m=0.28
```

npm 快捷入口：`npm run bench:answer -- --chat-base=... --chat-model=...`。

温度固定为 `0`（可用 `--temperature` 覆盖，但不建议用于回归比较），`max_tokens` 默认 256，超时可调 `--chat-timeout-ms`。`--json` 输出每题答案、缺失的 key fact、命中的 forbidden、检索 rank、上下文 doc_id 和 token 用量。

## 结果怎么读

真实模型分数必须在有模型服务时跑出来再填，**不要在仓库里写没有跑过的数字**。同一模型至少比较三行：

1. `closed` 高、`retrieved` 不高：检索没有提供有效证据，或上下文被忽略。
2. `retrieved` 与 `oracle` 差距大：检索命中率之外，答题器没有用上正确文档，常见于 top-K 混入已验证干扰项。
3. `oracle` 也低：先看 rubric/模型指令，不要继续调 RRF。

这个基准和召回基准不能互相替代：召回 R@1 高、答案准确率低，说明“找得到”不等于“答得对”；反之，答案准确率高但 oracle 与 retrieved 接近，可能只是题目太简单或模型先验太强。

## 已知边界

- 20 条题、41 条记忆，规模小；它适合做回归和失败分析，不适合宣称通用模型能力。
- rubric 是人工关键事实，不是完整语义等价判断；同义改写可能被低估。
- 只测“单轮问答 + 固定上下文”，不测多轮追问、工具调用、冲突闸门或多 store 排序。
- 没有把 RAG/Embedding 路径接进来；启用真实模型检索后应另跑一组，不要把本地 BM25 的答案准确率外推到 RAG。
