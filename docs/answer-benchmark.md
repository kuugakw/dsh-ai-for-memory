# 端到端答案基准（模型答对率）

召回基准回答“目标记忆有没有进 top-K”；它**不能**回答“模型最后有没有答对”。一个检索正确的上下文仍可能被模型答反、答成干扰项，或者在有未确认说法时把 9090 当成 8081。本基准补的是最后一层：**在固定上下文和固定判分规则下，模型的答案正确率**。

## 三种上下文

同一批 41 条记忆、20 条查询（与 [记忆召回基准](recall-benchmark.md) 共用数据集），只改变交给模型的上下文：

| 模式 | 上下文 | 用途 |
|---|---|---|
| `closed` | 无记忆 | 闭卷基线；项目事实通常答不出来，用来量化“模型先验” |
| `retrieved` | 本地检索 top-K | 真实路径；同时记录目标是否命中，拆开检索失败和答题失败 |
| `oracle` | 只放已验证目标记忆 | 答案上限；如果 oracle 也低，问题在答题/判分，不在检索 |

`retrieved` 的检索器可选 `bm25` / `vector` / `hybrid` / `fts5`，默认 `bm25`，和产品默认路径一致；真实 Embedding/RAG 路径暂不在这个脚本里，避免把“有没有模型”和“答案对不对”混成一个变量。`fts5` 会自动使用 `knowledgeBackend=sqlite` 的临时库。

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

# 走 SQLite FTS5 检索
node scripts/bench-answer.mjs --chat-base=... --chat-model=... \
  --retrieval=fts5 --modes=retrieved

# 不连模型，只检查数据集和 prompt
node scripts/bench-answer.mjs --dry-run

# 估算成本（每百万 token 的输入/输出价格）
node scripts/bench-answer.mjs --chat-base=... --chat-model=... \
  --price-in-per-m=0.14 --price-out-per-m=0.28
```

npm 快捷入口：`npm run bench:answer -- --chat-base=... --chat-model=...`。

固定 20 题里的查询没有追问句、也没有 SQL 聚合问题，因此另有两个针对性的答案探针：

```bash
npm run bench:answer:paths -- --chat-base=... --chat-model=...
```

它测 `recencyWeight` 门控（追问句、零词面重叠的目标）和 `route=auto` 的 SQL
聚合路由；小型探针用于证明路径被接上，不替代 20 题总体准确率。

思考模型建议显式关掉思考或给小预算，否则 `max_tokens` 可能被推理内容吃满、`content` 为空。例如 Strata：

```bash
npm run bench:answer -- \
  --chat-base=http://127.0.0.1:8080 \
  --chat-model=qwen4-35b-a3b-compact \
  --reasoning-effort=off --max-tokens=128
```

温度固定为 `0`（可用 `--temperature` 覆盖，但不建议用于回归比较），`max_tokens` 默认 256，超时可调 `--chat-timeout-ms`。`--json` 输出每题答案、缺失的 key fact、命中的 forbidden、检索 rank、上下文 doc_id 和 token 用量。

## 当前检索路径重测（2026-12-14，工作区 main）

检索路径在 0.7.4 之后改过 RRF_K、时间序门控、FTS5 和路由；这次用同一模型
`Occamy-1.0.APEX-I-MiniPlus-V2.1-Abliterated`、本机 `llama.cpp`、20 题、top-5、
`temperature=0`、`reasoning_effort=off` 重跑。模型和 2026-12-10 的 Occamy 基线相同；
本次 `max_tokens=256`（128 在本机容易只出空答案），因此和旧基线不是严格同参数。

| 模式 | 答对率 | hit@5 | 命中时答对率 | 不知道 | tokens 输入/输出 |
|---|---:|---:|---:|---:|---:|
| `closed` | **0.0%** | — | — | 80% | 2050 / 242 |
| `retrieved`（BM25） | **45.0%** | 95.0% | 42.1% | 35% | 5697 / 708 |
| `retrieved`（hybrid，RRF_K=10） | **55.0%** | 95.0% | 52.6% | 35% | 5724 / 714 |
| `retrieved`（FTS5） | **45.0%** | 85.0% | 41.2% | 30% | 5087 / 670 |
| `oracle` | **100.0%** | 100% | 100% | 0% | 2825 / 460 |

与 2026-12-10 的同模型基线相比（旧基线是 `max_tokens=128`）：BM25 **50% → 45%**、
hybrid **55% → 55%**、oracle **95% → 100%**；FTS5 是新增读数 **45%**。20 题、单次运行，
5pp 只差一题，不能据此宣称改默认检索或已回退。

两条 20 题数据集覆盖不到的路径用 `bench-answer-paths` 单独测（同模型，结果在
`benchmarks/answer-paths-20261214.json`）：

| 探针 | 设置 | 检索结果 | 答对 |
|---|---|---|---:|
| 时间序门控 | 追问句「刚才那个问题怎么修？」，目标与查询无词面重叠，`recencyWeight=0` | 目标未命中，答案「不知道」 | 否 |
| 时间序门控 | 同上，`recencyWeight=0.35` | 目标 rank 5，进入上下文 | **是** |
| SQL 路由 | 「项目事实有多少条？」，`route=auto` | SQL 返回 7 条，答案 7 | **是** |
| SQL 路由 | 同上，`route=vector` 对照 | 只返回 top-5 文档，模型答 5 | 否 |

这说明门控和路由确实接到答案链路；它们是**单题探针**，不是总体准确率。20 题原始结果
在 `benchmarks/answer-20261214-bm25.json`、`benchmarks/answer-20261214-hybrid.json`、
`benchmarks/answer-20261214-fts5.json`。

另用本机 Qwen4 系变体（`Qwen4-35B-A3B-VAL-APEX-NanoPlus-V3-Abliterated`，
`max_tokens=128`，仅 `retrieved`）重跑：BM25 **55%**、hybrid **55%**，hit@5 均为 95%
（`benchmarks/answer-20261214-qwen4-*.json`）。它不是 0.7.4 的 Strata
`qwen4-35b-a3b-compact` 同一权重，不能当成 65%/70% 的回退证据，只作为当前代码的另一
模型读数。

## 历史基线（0.7.4，2026-12-08）

模型是 Strata 的本地 `qwen4-35b-a3b-compact`，通过 Strata 的 OpenAI 兼容端点调用；`reasoning_effort=off`（否则思考会吃满输出预算）、`temperature=0`、`max_tokens=128`、`topk=5`。20 题全部跑完，无接口错误。

| 模式 | 答对率 | hit@5 | 命中时答对率 | 不知道 | 平均耗时 | tokens |
|---|---:|---:|---:|---:|---:|---:|
| `closed` | **5.0%** | — | — | 50% | 5.7 s | 3,798 |
| `retrieved`（BM25） | **65.0%** | 95.0% | 63.2% | 5% | 4.4 s | 6,517 |
| `retrieved`（hybrid） | **70.0%** | 95.0% | 68.4% | 5% | 4.5 s | 6,569 |
| `oracle` | **100.0%** | 100% | 100% | 0% | 3.3 s | 3,615 |

BM25 检索按题型：

| 类型 | 答对率 | hit@5 |
|---|---:|---:|
| exact | 62.5% | 100% |
| paraphrase | 66.7% | 83.3% |
| trap | 100% | 100% |
| provenance | 33.3% | 100% |

闭卷 5% 的唯一正例是 `q-sqlite-trap` 的通用回答“SQLite 并非唯一数据源”；其余项目事实要么答成通用教程，要么直接说不知道。这说明这组题不是在考常识，而是在考项目记忆。

这组数字最值得看的是 **hit@5 95% 对答对率 65%**：目标记忆几乎都进了上下文，但模型仍在 7 题上答错；其中只有 `q-engine-para` 是真正的检索 miss，其余 6 题是“看得到正确证据，但仍然答错/答成干扰项”。`oracle` 100% 说明答题器本身能用目标文档答对，差距主要来自上下文里的已验证干扰项和未确认冲突，而不是模型不会答。

具体失败模式：

- `q-mcp-exact`：目标是“MCP 默认关闭”，模型答“默认开启，本机不需要 Bearer”，复述了 `k_mcp_open` 干扰项。
- `q-engine-prov`：目标是 127.0.0.1，模型答 `0.0.0.0:8080`，采信了未确认说法。
- `q-cross-prov`：目标在上下文里，模型看到两条相反规则后拒答“无法确定”。
- `q-conflict-para`：模型把 `k_conflict_confirm` 和 `k_conflict_overwrite` 并列成“两种策略，取决于配置”。
- `q-engine-exact`：主体正确，但补了一句“若需局域网访问，可绑定 0.0.0.0”，被 forbidden 判错。
- `q-cleanup-exact` / `q-cleanup-para`：主体正确，但补了“restore 整份存档、不受预算”或“只能恢复最近一次归档”的错误说法，被 forbidden 判错。
- `q-cleanup-exact` 等“主体正确 + 补一句错误断言”的判错是刻意的：答案基准不奖励“说对了七成但附带危险错误”。

hybrid 70% 比 BM25 65% 高 5pp，只差一题，样本太小，**不能据此改默认检索**；召回基准里 hybrid 也没有稳定胜出。这里的用途是给出端到端回归基线，不是给产品选默认权重。

## 结果怎么读

真实模型分数必须在有模型服务时跑出来再填，**不要在仓库里写没有跑过的数字**。同一模型至少比较三行：

1. `closed` 高、`retrieved` 不高：检索没有提供有效证据，或上下文被忽略。
2. `retrieved` 与 `oracle` 差距大：检索命中率之外，答题器没有用上正确文档，常见于 top-K 混入已验证干扰项。
3. `oracle` 也低：先看 rubric/模型指令，不要继续调 RRF。

这个基准和召回基准不能互相替代：召回 R@1 高、答案准确率低，说明“找得到”不等于“答得对”；反之，答案准确率高但 oracle 与 retrieved 接近，可能只是题目太简单或模型先验太强。

## 已知边界

- 20 条题、41 条记忆，规模小；它适合做回归和失败分析，不适合宣称通用模型能力。
- rubric 是人工关键事实，不是完整语义等价判断；同义改写可能被低估。
- 20 题主基准只测“单轮问答 + 固定上下文”；追问时间序门控和 SQL 路由由
  `bench-answer-paths` 的两组单题探针额外覆盖，但不构成总体准确率；工具调用、
  冲突闸门和多 store 排序仍不在本基准内。
- 没有把 RAG/Embedding 路径接进来；启用真实模型检索后应另跑一组，不要把本地 BM25 的答案准确率外推到 RAG。

### 2026-12-10 重跑（Occamy，不可与上表直接横比）

这次先尝试用同一台机器上的本地 `llama.cpp` 加载 Qwen4 分片，但当前二进制报 `unknown pre-tokenizer type: 'qwen4'`（源码支持，现有的 `llama-server.exe` 不支持）；Strata 端点当时也没在监听。为了不停下回归，改用本机可加载的 `Occamy-1.0.APEX-I-MiniPlus-V2.1-Abliterated`，`temperature=0`、`max_tokens=128`、`topk=5`、`reasoning=off`，20 题全部跑完，0 个接口错误。

| 模式 | 答对率 | hit@5 | 命中时答对率 | 不知道 | 平均耗时 |
|---|---:|---:|---:|---:|---:|
| `closed` | **0.0%** | — | — | 80% | 3.4 s |
| `retrieved`（BM25） | **50.0%** | 95.0% | 47.4% | 25% | 5.8 s |
| `retrieved`（hybrid） | **55.0%** | 95.0% | 52.6% | 25% | 4.9 s |
| `oracle` | **95.0%** | 100% | 95.0% | 5% | 3.0 s |

分类型（retrieved BM25 / hybrid）：

| 类型 | BM25 | hybrid |
|---|---:|---:|
| exact | 75.0% | 75.0% |
| paraphrase | 66.7% | 66.7% |
| trap | **0.0%** | **0.0%** |
| provenance | **0.0%** | **33.3%** |

**读法**：这是“本机可加载模型”的回归基线，不是 Qwen4 的重现。trap 两档都 0、provenance 仍然低，和上面的诊断一致：模型在冲突候选前会拒答或选错，冲突检测不会自动把答案改对；要恢复 2026-12-08 的可比性，需要先让 Qwen4 在 Strata 端点重新上线。JSON 结果在 `bench-answer-20261210.json` 与 `bench-answer-hybrid-20261210.json`。
