# AI for Memory — 面向 DSH 的项目级记忆插件

[![tests](https://github.com/kuugakw/dsh-ai-for-memory/actions/workflows/test.yml/badge.svg)](https://github.com/kuugakw/dsh-ai-for-memory/actions/workflows/test.yml)
[![Status](https://img.shields.io/badge/status-stable%200.6.3-brightgreen.svg)]()
[![Version](https://img.shields.io/badge/version-0.6.3-lightgrey.svg)](https://github.com/kuugakw/dsh-ai-for-memory/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

> **0.6.3 是分层边界与备份补丁。** AI for Memory 是面向 DSH 的项目级记忆插件：六层记忆、六个 `aim_*` 工具、Web 面板、对话隔离（跨对话检索与恢复默认关闭，可在面板授权打开）、可恢复的上下文清理、BM25/SQL/RAG 检索、知识库冲突确认和风险决策审查整合为可安装的 DSH bundle；插件本体零外部依赖，只使用 Node 内置模块，所有记忆默认保存在本地。本版把 staging 与 archive 变成同步的 WAL + 物化视图、给决策加显式 review/auto 来源、新增恢复点统一视图，并加入面板一键完整 JSON 快照；从 0.6.0 起发布 tag 使用签名并在 CI 校验。
>
> **发布范围。** 0.5.0 及更早的版本只在 [GitHub Releases](https://github.com/kuugakw/dsh-ai-for-memory/releases)；npm 是早期渠道，从 0.5.1 开始发布（当前 0.6.3）。插件索引这类新渠道从当前版本（0.6.3）起收录，之后发布的版本会跟着更新；首次发布留下的占位版本 `0.0.0-stage` 已标记废弃。
>
> 升级前建议备份记忆目录；数据版本变化会走 `schema.json` 的迁移流程，迁移前自动把要改写的文件备份到 `backups/schema-v<旧版本>-<时间>/`，更详细的规则见 [配置与数据目录](docs/configuration.md#格式版本与迁移)。

**快速入口：** [安装](docs/installation.md) · [功能全览](docs/features.md) · [特点与优点](docs/highlights.md) · [工具参考](docs/tools.md) · [面板](docs/panel.md) · [本地模型/推理引擎](docs/models.md) · [上下文与自动行为](docs/context.md) · [上下文清理机制](docs/context-clearing.md) · [检索与 RAG](docs/search.md) · [默认自动与高质量选项](docs/quality-modes.md) · [知识库](docs/knowledge.md) · [配置](docs/configuration.md) · [隐私](docs/security.md) · [安全架构](docs/security-architecture.md) · [剩余风险](docs/residual-risks.md) · [常见问题](docs/faq.md) · [开发](docs/development.md) · [更新记录](CHANGELOG.md)

---

## 定位

AI for Memory 是面向 DSH 的**项目级记忆插件**。它关注项目工作流中的事实、约定、错误修复、决策和对话上下文，而不是做一个通用的聊天记录收藏夹。

记忆类插件已有不少实现；本项目的重点是把项目记忆放在可审查、可恢复、可迁移的本地数据层上：JSON 是底座，模型写入默认标为未确认，上下文清理前先存档。

---

## 它解决什么问题

用 AI 写代码时，经常会遇到这些情况：

- 上次已经决定过的事，这次又要重新解释；
- 刚修过的错误，过几天又踩一遍；
- 上下文被清理后，之前的讨论和结论找不回来；
- 多个对话各自知道一点，但互相不通气；
- 网页上查到的资料、项目里的约定、模型自己的推测，混在一起分不清。

AI for Memory 把这些信息分开保存、按需取回：

- **对话上下文**：太长的对话可以清掉，但清掉前先完整存档，之后能恢复；
- **项目记忆**：过程记录、归档、快照、知识库、决策和上下文六层；
- **跨对话检索**：内置，可读“本对话 + 已授权开放的其他对话 + 共享层”；新建对话默认不对外开放，需要时在面板授权（指定几个对话或全部）；
- **知识库**：一条一句、带分类和出处，可以检索、提炼、导出；
- **可选增强**：SQL 查询、RAG 语义检索、外部 Embedding / Rerank 服务，以及从 `models/` 启动本地 [llama.cpp](https://github.com/ggml-org/llama.cpp) 引擎（Qwen3 / BGE-M3 / BGE Reranker，不下载权重）。模型或 `llama-server` 不在默认位置时，可在面板「设置 → 模型」填额外模型目录和 llama-server 路径；

默认检索模式是**自动**：没有本地模型时就是本地规则 + 本地检索，不联网、不需要 API Key；已经配置并运行本地模型时自动利用，但当前 RAG 路径仍是 **1:1 RRF**，不是 dense-only，也可以显式 `local` 强制轻量。外部模型默认未配置，RAG 索引默认不存在；自动快照和自动整理默认开启——自动整理每 5 轮或占用达到 70% 时触发，清出前一律先存档，`aim_context restore` 可随时调回，不想要就在面板切「手动」。

---

## 一句话理解六层

| 层 | 你可以把它理解成 | 主要用途 |
|---|---|---|
| 过程记录 `staging` | 工作日志 | 刚发生了什么，先一行一条记下来 |
| 分类归档 `archive` | 整理后的档案 | 把过程记录按错误、决策、界面事实等分类 |
| 快照 `snapshots` | 状态存档 | 保存任意状态对象，之后原样恢复 |
| 知识库 `knowledge` | 项目事实卡片 | 一条一句的结论，可检索、可提炼、可导出 |
| 决策 `decisions` | 决策复盘 + 执行记录 | 高风险操作的正反理由、可逆性和结论；每轮的工具调用与本地文件改动也会自动记一条 |
| 上下文 `contexts` | 对话存档 | 清理前保存完整轮次，之后可以 restore |

数据流大致是：

```text
过程记录 ──归档──► 分类归档
    │                  │
    └──────提炼───────► 知识库 ──► 可选 SQL / RAG 视图
                           ▲
上下文、决策 ───提炼──────┘

快照、上下文：独立保存，按需恢复
```

---

## 对话隔离：默认不串门，需要时可以跨对话

**跨对话是内置能力，只是默认不打开。** `aim_search` 的 `scope=all`、`aim_context restore`、面板合并视图都会跨对话读取——前提是你在面板里把某个对话「开放」给指定的几个对话或全部对话；没授权时它们自然看不到，也不会被误以为没有这个功能。

每个对话都有自己的记忆目录；写入默认只写当前对话。

- **本对话**：当前对话自己的记忆；
- **共享层**：根目录下的一份公共记忆，所有对话都能读；
- **其他对话**：默认不可见；在面板里可以把它开放给**指定的几个对话**（可多选），或者开放给全部对话；
- **全部对话**：本对话 + 本对话被允许读取的其他对话 + 共享层。

`aim_search` 默认范围是 `all`，但“所有”只包含**本对话有权读取**的对话：没开放、或没有授权给本对话的，在检索、恢复和面板合并视图里都不可见。授权是单向的——A 开放给 B，只让 B 能读 A，B 不需要反过来开放给 A。

最近使用权重也只属于文档所在的对话：

- A 检索到 B 的文档，不会把 B 的 `doc_id` 写进 A 的使用记录；
- B 的文档不会因为 A 用过而获得 A 的权重加成；
- 旧的跨对话脏记录会在读取使用记录时自动清掉。

详细的数据布局见 [配置与数据目录](docs/configuration.md)。

---

## 依赖与边界

- **需要 DSH 才成立。** 插件是 DSH bundle，六个 `aim_*` 工具、面板和记忆目录都挂在 DSH 的会话/工作区模型上；离开 DSH 没有独立形态，也不提供独立 CLI 或服务。
- **会话日志体检依赖 DSH 的私有格式。** `aim_repair` 读的是 DSH 的 `session.v4.jsonl.zstd`（zstd 帧 + 它自己的校验器），这套格式是逆向实现的，不是公开 API。DSH 改日志结构时，工具会报「版本不支持」并拒绝写入——不会拿旧规则去改不认识的文件，等插件升级后再修。
- **`engines.dsh` 不设上限。** 0.2.x 是验证过的版本；更高版本仍可安装（不被版本检查拦住），但日志格式若变化，`aim_repair` 只降级成只读报警，其余记忆功能不依赖这套格式。

---

## 三个重要原则

### 1. JSON 是底座

知识库先写 `knowledge/<doc_id>.json`，这个文件就是审查点。SQLite 镜像、RAG 索引和导出文件都从 JSON 派生；派生视图损坏不会反过来破坏 JSON。

### 2. 对话默认不开放给其他对话读取

新建对话默认关闭对外授权（不是关闭跨对话功能）：因为上下文存档包含完整对话，可能包含密钥、内部接口或客户数据；需要跨对话读取时，再在面板里明确打开——可以只勾选允许读取它的那几个对话，也可以开放给全部对话。跨对话检索与恢复本身一直可用，缺的只是这份授权。

### 3. 模型自述不是项目事实

`aim_memory` 是给模型用的工具，模型自己写入的内容（`remember`、`learn`、`incident`）默认是：

```text
provenance: model
verified: false
```

检索时会被降权，面板上会带黄色「模型自述（未确认）」标记。`source` 缺失或拼错时归一为 `unknown`，同样按模型自述处理，不会因为少传一个参数变成已确认事实。显式写 `provenance: user` 也只信任 `context`（用户原话）和 `user-confirmed`（面板确认）两种来源，模型无法自行声明“这是用户事实”。用户确认后才会转成已确认事实。

---

## 快速开始

```bash
dsh plugin --profile <profile> add dsh-ai-for-memory@0.6.3
```

也可以在 DSH **设置 → 插件 → 添加插件** 中填 `dsh-ai-for-memory`。本地开发用目录安装：

```text
plugin_manager action=install_bundle target=<dsh-ai-for-memory 目录>
```

也可以安装后在会话里运行 `aim_memory action=status` 验证。

安装、`.gitignore` 排除、升级和第一次使用示例见 [安装与首次使用](docs/installation.md)。

---

## 六个工具

| 工具 | 一句话用途 | 详情 |
|---|---|---|
| `aim_memory` | 写过程记录、归档、快照、知识库、决策、事故，导出和状态 | [工具参考](docs/tools.md) |
| `aim_context` | 保存、清理、恢复对话上下文 | [工具参考](docs/tools.md) |
| `aim_search` | 跨对话检索知识、过程记录、决策和上下文 | [工具参考](docs/tools.md) |
| `aim_decide` | 高风险/不可逆操作的正反合审查 | [工具参考](docs/tools.md) |
| `aim_ask` | 连接外部模型，做 chat / embed / rerank / probe | [工具参考](docs/tools.md) |
| `aim_repair` | 体检并修复 DSH 打不开的会话日志（`stored log is corrupt`） | [工具参考](docs/tools.md) |

最小用法见 [安装与首次使用](docs/installation.md#第一次使用)；完整参数和返回格式见 [工具参考](docs/tools.md)。

---

## 面板与本地推理

侧栏「AI 记忆」打开面板，包含总览、六层记忆页、插件设置和模型页。面板会显示当前范围、工作区、对话、记忆目录和最近清理状态；工作区分组来自 DSH 的会话分桶，不使用对话中途的 `cwd`。

本地模型配置放在 `$DSH_HOME/ai-for-memory/models/`（默认 `~/.dsh/ai-for-memory/models/`），插件自带的 `models/` 只是可选扫描源。可以放 Qwen3-Embedding / Qwen3-Reranker 或 BGE-M3 / BGE Reranker v2 m3 的 GGUF；`models/Routing/` 是预留分类，扫描器和面板会显示，但当前版本的检索、压缩、提炼都不消费 Routing 模型，也不会为它启动推理，详见 [models/Routing/README.md](models/Routing/README.md)。插件不下载权重，而是按 `model.json` 启动 `llama-server`：

- BGE-M3 Embedding：`--embeddings --pooling cls`；
- Qwen3-Embedding：`--embeddings --pooling last`（模型名含 `qwen3` + `embedding` 且未显式配置时，插件默认就是 `last`；不要写 `cls`）；
- Rerank：`--reranking --pooling rank`；
- 启动后由既有 OpenAI 兼容客户端调用。

参考资源：Qwen3-Embedding-4B Q4 模型约 **2.33GB**；100,001 条中文段落建索引约 **73 分钟**、进程峰值内存约 **4.6GB**、向量缓存约 **1.024GB**。这是 CPU/内存实测，未单独测独显 VRAM；低配机器建议保持本地 BM25，不要为了“默认自动”去下载这些权重。

详细步骤见 [模型与本地推理引擎](docs/models.md)，面板说明见 [面板导览](docs/panel.md)。

### 感谢 llama.cpp

本地推理引擎建立在 [llama.cpp](https://github.com/ggml-org/llama.cpp) 的 `llama-server` 之上。感谢 **ggml-org** 以及所有 llama.cpp 贡献者：他们让普通机器上的本地 Embedding 和 Rerank 成为可能，也让这个插件可以坚持“不下载模型、不依赖云服务”的选择。

---

## 自动行为与上下文

- **每 N 轮**：自动生成轮次摘要、归档，并按相似度清理；
- **上下文占用超过阈值**：任务进行中就在下一次模型请求前硬重置——按**步骤**清出旧的工具步骤（保留当前请求、当前轮最近 `keepRecentSteps` 步（默认 3）和最近 `keepRecentTurns` 轮），注入续接包（当前请求 + 最近进展 + 相关记忆）后继续同一个任务，不用等到轮末；如果这一轮已经结束，则在轮末走同一条路径；
- **自动快照**：每 N 轮保存最近上下文窗口，超限时优先删除相似的旧自动快照；
- **请求锚点**：只在每轮第一步、系统检查点到达、且本步没有新的真实用户请求时，提醒模型上一轮真实请求；后续工具步骤不注入，已被清出的请求也不会被重新写回；一旦有新请求，锚点不注入。
- **便条与真实输入分开**：插件写入的便条仍是模型可见的 `user/message`，但 `source.kind = ai-for-memory`、`source.form = notice`，并用 `source.summary` 标注；真实用户输入的 `source.kind = user`。

完整规则、保留策略和恢复预算见 [上下文与自动行为](docs/context.md)；触发条件、相似度打分与调参见 [上下文清理机制](docs/context-clearing.md)。恢复按 `restoreMaxChars` 从尾部取最近的轮次/事件段；单个工具结果恢复时最多渲染 8 KiB，超出会标记截断，原始事件仍保留在存档里。

---

## 检索与知识库

- **本地检索**：BM25 + 128 维哈希向量，用排名融合；长文档按段落切块、用最匹配的块计分，摘要从命中段落开始；倒排索引按文档原地增量更新、缓存全部 LRU；默认每条只返回摘要，`detail=full` 才取全文；
- **SQL 通道**：计数、分组、精确 id、最近 N 条等问题走只读 SQL；
- **检索方式**：面板可选「本地算法 / Embedding 语义 / Embedding + Rerank / 自动」四种模式，作用于知识库检索和上下文清理；知识库可单独覆盖。Knowledge RAG 索引只是知识库这一入口的实现，结果与 BM25 用 RRF 融合；长文档按块嵌入和重排；
- **知识库**：九类、来源、确认状态、冲突/更新闸门、完整 JSON 文档形状。

详见 [检索与 RAG](docs/search.md) 和 [知识库](docs/knowledge.md)。

---

## 数据、配置与安全

默认记忆目录是工作区下的 `.ai-for-memory/`；根目录是共享层，`sessions/s_*/` 是每个对话自己的六层。目录布局、配置表和远端同步见 [配置与数据目录](docs/configuration.md) 与 [网络同步](docs/network.md)。

安全边界、API Key 处理、跨对话开放和 DNS rebinding 防护见 [隐私与安全](docs/security.md)。常见问题见 [FAQ](docs/faq.md)。

**MCP 出口默认关闭**，需要时在面板「设置 → MCP 出口」打开；开启后才会在 `$DSH_HOME/ai-for-memory/mcp-token` 生成 token，所有 MCP 请求都必须带 `Authorization: Bearer`。它只绑定 DSH 的 loopback 监听器，但仍是一个独立于浏览器会话的本地 HTTP 入口——不用就保持关闭，不要为了省事默认开着。MCP 的 `aim_remember` 固定写共享层并标记 `source: mcp`，仍按模型自述处理。

---

## 更新内容

当前版本 **0.6.3**。版本号规则：本地开发和未发布改动不改版本号；只有正式发布到 GitHub 时才更新 `package.json`、README 徽章和 tag/Release。详细发布流程见 [开发与测试](docs/development.md#版本号与发布)。

近期更新：

- **0.6.3**：分层边界与备份补丁——`stage()` 同步物化分类归档，`archive()` 退化为幂等回填/重分类；决策记录新增显式 `origin=review|auto`，默认视图只看复盘；新增 `aim_memory action=restorepoints` 统一快照/上下文时间线；面板知识页新增「一键完整快照（JSON）」，导出当前范围六层原始 JSON；同时补齐危险面板路由测试、活动风险的包装命令识别和完整 JSON 导出；
- **0.6.2**：检索稳定性补丁——`polarity.js` 不再把 tagged 行当字符串；本地默认 `mode=bm25`；查询变体只补位、不把同义词提权；store 内部索引用 trusted revision，公开 `search()` 仍哈希正文；每轮冻结 `auto` 解析结果；MCP 新增 `mcpTools` 白名单（面板可勾选）并按 root 缓存工具；修正 README 的 Qwen3/BGE pooling 参数；
- **0.6.1**：检索评估与轻量默认补丁——默认检索保持 `auto`（没有模型时自动落到本地，不下载模型/不建索引）；新增真实 dense 中文基准（C-MTEB DuRetrieval 100k 段落 / 2,000 查询，dense R@1 27.2%、R@10 89.1%，BM25 17.3% / 61.7%）；长文 RAG chunk 增加分类/标签/来源上下文头；查询理解只加确定性变体；yes/no 查询增加极性冲突提示；本地 Embedding 批次 16→4，避免长中文块在 2k context 服务上 HTTP 400；
- **0.6.0**：检索策略版——RAG 改为全局“检索方式”，默认覆盖知识库检索和上下文清理，也可按功能单独选择；上下文清理支持 Embedding 话题相似度（不建索引、不需要 Rerank），失败回退本地；RAG 新增全量重建和 `aim_memory action=index full=true`，模型/服务原地升级后可忽略旧向量重新嵌入；归档/提炼/清理明确拆为“处理方式”，不再混进检索排序；发布 tag 从本版起签名并在 publish workflow 中强制校验；
- **0.5.28**：安全加固版——配置不会回显 API Key/MCP token；incidents 不能绕过确认；脱敏修复带引号 env、深层截断和 ReDoS；SQL 派生表 DoS；追加/迁移/导出拒绝链接写穿；RAG 不再返回已删除/旧正文；引擎 binary 限制为 llama-server 且模型包不能自带可执行文件；知识并发写锁、归档锁、MCP token 原子写；
- **0.5.27**：类型严格版——全仓 803 个隐式 any + 85 个 strictNullChecks 错误清零，`tsconfig` 开启完整 `strict`，零预算守卫只降不升；修复 tarball 发布缺少 `gitHead` 时的 provenance 校验，market 会自动补建缺失的 GitHub Release；行为不变；
- **0.5.26**：边界与可验证性版——Windows junction/硬链接路径防线、引擎 argv 白名单、`GET /api/state` 只读、发布 tarball 的 GitHub artifact attestation + npm provenance 自动校验、面板 API 覆盖 67.36%、`api.js` 隐式 any 清零、10k/30k 规模曲线与 [剩余风险](docs/residual-risks.md)；
- **0.5.25**：检索与配置结构版——新增 [记忆召回基准](docs/recall-benchmark.md)（41 条记忆 / 20 条查询，exact、paraphrase、trap、provenance 四类，对比 BM25/vector/hybrid；hybrid R@5 95%、MRR 0.771，未确认说法 top-3 0%）；配置保存入口收敛为 `validateConfig()` 一处判断，非法值统一 400 且不落盘，删除约 400 行重复校验；
- **0.5.24**：安全与可解释版——引擎 `extraArgs` 拒绝覆盖 loopback/端口/权重/静态目录/API key；新增 8 类对抗评测与 [对抗评测文档](docs/adversarial.md)；知识卡片与总览页显示来源判定、证据、变更审计、使用情况；新增 [3000 篇规模压测](docs/benchmarks.md) 与 `scripts/bench-scale.mjs`；`npm run check` 校验 `cordis.patch.yml` 的键与 `DEFAULTS` 一致；
- **0.5.23**：面板默认根修复——测试泄漏的 `agm-test-*` 根不再抢占默认位，`/api/state` 自动清理，测试隔离 `DSH_HOME`；catch 变量迁移并启用 `useUnknownInCatchVariables`（84 个类型错误清零）；
- **0.5.22**：P3 落地——`lib/api.js` 行覆盖 31%→51%，按文件地板 48/40/45；MCP 令牌面板一键轮换（旧令牌立即失效）；market 索引由 workflow 自动提交；面板 state/diagnostics/session-logs/config 路由测试；`tsconfig` 启用五个零错误严格子项；
- **0.5.21**：路线图收口（无功能变化）——P0/P1/P2 标记为已完成并注明对应发布版本；新增 P3 排期（api.js 覆盖率、strict 收紧、MCP token 轮换、market 索引自动提交、剩余路径统一），记录 SQLite authorizer 评估结论；
- **0.5.20**：SQL 只读通道按 FROM 关系计数，不再误杀 `json_each(knowledge_docs.tags)` / 限定列引用；脱敏补 `*_key` 名称（保留 `primary_key`、`api_key_policy` 等结构名）；最低运行时提高到 Node 22.15+，CI 改为 Node 22/24；
- **0.5.19**：安全与工程审计修复——SQL 只读通道拒绝 `sqlite_master`/`pragma_table_info` 等未授权关系；脱敏覆盖 `tags`/`url`/`evidence`、上下文摘要、快照与审计，并补 Cookie、Azure 密钥、空用户名 DSN、截断私钥等；MCP 恢复非浏览器客户端可用；导出权限 0700/0600；发布门禁校验 tag 版本，市场索引在 publish 成功后重建；覆盖率增加按文件地板；
- **0.5.18**：安全收口——脱敏覆盖 `Authorization: Bearer` 与 `x-secret-key` 复合键名；SQL 只读通道允许 `JOIN json_each()/json_tree()`，真实表联接仍拒绝；导出拒绝经 `exports/` 符号链接写外部；会话日志解压上限 1 GiB→256 MiB 并改为硬上限；
- **0.5.17**：配置 schema 严格模式（未知键拒绝并列出允许键）；类型检查改为全量 `checkJs`（index + lib 全部模块）；
- **0.5.16**：工具参数 schema 校验生效（DSH 注册前校验并返回说明；MCP `tools/call` 返回 `-32602`），新增 `lib/schema.js` 与 `test/schema.test.mjs`；
- **0.5.15**：工程规范化——`index.js` 拆成入口 + `lib/tools.js` / `lib/context-management.js` / `lib/config.js`；新增 ESLint、逐文件类型检查、面板冒烟测试、覆盖率门禁与更严格的元数据检查；CI 用 lockfile 跑完整门禁；
- **0.5.14**：破坏性操作改能力令牌（`capabilityExport`/`capabilityForget`/`capabilityRepair`/`capabilityMcp` 默认关闭，拒绝与放行都写审计，面板可开关）；新增只读启动自检（0700/0600 权限、迁移备份、schema 版本、MCP 能力与 token），面板「诊断」页显示「安全体检」；
- **0.5.13**：记忆回灌统一加数据边界（`aim_search`、SQL 结果、`aim_context restore` 注入；伪造结束标记会被替换）；`formatHits`/`formatSnapshotList`/`formatRestoreContext` 返回信任标记，字符串化直接抛错；工具执行加读取台账，出口把「读过库 + 长文本 + 无边界」的结果整段补包；`aim_memory` 的 remember/learn/incident/promote 与 `aim_context list` 回显也统一走 `renderMemoryText`；
- **0.5.12**：v1→v2 迁移不再重写没有密钥的文件（3000 篇实测写阶段 13.6 s→2.4 s，`init` 约 4.4 s）；JSONL 迁移改 temp→fsync→rename；迁移备份目录补 0700、新增 `backupRetentionDays`（0=永不清理）并在面板显示备份占用；跨机器锁按 `foreign` 单独放宽等待窗口；turn 模式空闲释放不再杀新 turn 刚认领的引擎；`promote`/`stage` 回显带数据边界；单个超预算的库不再被逐出检索缓存；
- **0.5.11**：库级缓存加 64 MB 字节预算（条数上限之外再按估算字节逐出）；`recordKnowledgeUsage` 与面板 `session.json` 写改异步锁，同步/异步不再互等；`aim_memory` 的 `remember`/`learn`/`incident` 回显带数据边界；SQL 校验拒绝 CTE 逗号自连接（含 `FROM (x, x)` 表组）；脱敏补上带引号的 JSON 键（`{"api_key": "…"}`、`{'password': '…'}`、`db_password` 前缀）；
- **0.5.10**：v1→v2 迁移把 0.5.7 之前落盘的旧数据全库回填脱敏（备份、幂等、可关）；锁释放前校验 owner，被偷后旧持有者不再删新锁；检索用倒排 postings 生成候选集，不再全库三遍扫；本地引擎空闲停止立即取消加载；`Sec-Fetch-Site: none` 不再放行；端点探测成功长期缓存；插件索引 `engines.dsh` 改用当前 manifest；CI 增加 `npm run check`；
- **0.5.9**：修复 0.5.8 的 Node 20 CI——`node:sqlite` 不可用时 SQL 用例现在正确跳过；产品代码与 0.5.8 相同；
- **0.5.8**：记忆回灌带数据边界（`<<<MEMORY-DATA…>>>`，伪造结束标记会被替换）；新增掉电一致性测试（杀写入进程后 JSON 必须完整、JSONL 撕裂尾行跳过且不粘下一条）；崩溃进程遗留的锁按 owner pid / 空锁 1 秒规则立即接管；
- **0.5.7**：安全收紧——MCP 出口默认关闭（开启才生成 token）、面板 API 拒绝无 Fetch Metadata 的非浏览器请求、`export` 的 `dest` 限制在 `<记忆目录>/exports/`、`aim_repair` 只接受 `sessions/` 内的日志、新文件 0600 / 目录 0700 并一次性修正旧文件、知识/过程记录/决策/上下文落盘前脱敏；SQL 通道拒绝 `load_extension`/`readfile`/`writefile`、拒绝 `JOIN` 与自连接、原始 `SELECT` 强制外层 `LIMIT 50`；`autoDecisionRetentionDays` 默认 90→30 天并加 2000 条上限；
- **0.5.6**：Windows 上锁目录创建/释放瞬间会短暂返回 `EPERM`/`EACCES`/`ENOENT`，之前会被当成错误抛出；现在统一按竞争重试（`LOCK_CONTENTION`），锁释放也改为尽力而为，不会再因为别的进程正在接管锁而让工具调用失败；测试用例会捕获子进程 stderr 便于定位；
- **0.5.5**：新增跨进程写入锁（`withFileLockSync` / `withFileLock`，`mkdir` 原子锁 + 陈旧锁接管），读改写共享文件不再后写覆盖先写；新增 `schema.json` 数据版本与迁移框架（老数据自动迁移，迁移前备份要改写的文件，新版本数据拒绝降级写入）；`engines.dsh` 去掉 `<0.3.0` 上限；`aim_repair` 遇到不认识的会话日志版本时标「版本不支持」并拒绝写入；`doctor` 修复后状态归位 `ok` 并标「已修复」；面板深度体检提示与文档补齐消息身份/`identity` 边界说明；

- **0.5.4**：npm 关键词补上 `ai-memory`、`agent-memory`、`llm-memory`、`mcp-server`（配合已有的 `dsh`、`dsh-plugin`、`memory`），提升在 `npm search memory` / `mcp` 里的命中率；功能与 0.5.3 相同；
- **0.5.3**：新增 `aim_repair action=doctor`（会话日志 / 索引 / 投影缓存三处体检）、对话级「只对指定对话开放」名单、上下文自动整理默认开启；npm 包补上 `test/`（`npm test` 不再 ENOENT）、README 徽章改指 Releases（npm 页面没有 `package.json`，相对链接必然 404）、`0.0.0-stage` 占位版本标记废弃；

- **0.5.2 发布更新**：安装文档改为 npm / `dsh plugin` 优先；新增 tag 触发的 GitHub Actions 发布工作流、npm OIDC provenance、`dsh.compatibility` 和 `engines.dsh`，并补齐 `context`、`compaction`、`repair` 关键词；

- **知识冲突日志**：被冲突闸门拦下的写入记入 `knowledge/conflicts.jsonl`（只做审计，不是队列，不参与检索）；`aim_memory status` 报未确认数，面板知识库页显示最近冲突，确认覆盖后自动标记为已确认；
- **自动活动记录保留**：新增 `autoDecisionRetentionDays`（默认 90 天），只清理 `decision_auto_*` 每轮自动记录，`aim_decide` 审查记录仍默认永不自动删除；
- **稳定性**：用户数据写入 fsync；RAG 索引缓存按 manifest 内容识别代际，避免跨实例读到旧索引；
- **本地引擎运行方式**：设置页可选常闭 / 常开 / 每轮开关；自动拉起前先探测已配置的 Embedding/Rerank 端点，能连上就跳过，不重复起进程；`turn` 在轮末不立即杀进程，空闲约 2 分钟后才释放，短轮次不会把加载中的模型记成启动失败；
- **决策层拆分**：每轮工具活动自动记成「常规」，`aim_decide` 的审查保留在「风险」，面板与 `aim_memory status` 分开计数；
- **自动活动风险分级**：命令行按命令位置识别删除/移动/终止操作，`git log --format`、`grep "rm"` 等只读参数不会被误标成 high；会展开 `sudo`/`env`/`nice`/`timeout`/`busybox`、shell `-c`、`xargs`、`find -exec` 和 `$()`/反引号命令替换。它**不解析 shell alias/function 或未知包装器**，这类命令可能漏报；活动风险是审计提示，不是安全门禁。
- **诊断/用量页**：运行环境、知识命中与权重、对话磁盘占用、批量开放/关闭和面板操作审计集中在一页；
- 知识页支持**分类/来源/确认状态筛选**、**时间/置信度/命中次数/权重排序**、**批量确认**与**撤销确认**；
- 知识、上下文和快照条目可直接**打开 JSON / 下载全文**；context 可**导出 Markdown**，快照可**恢复/并排对比**；知识页还有**一键完整快照（JSON）**，把当前范围六层记忆导出为不依赖插件版本的可读备份；
- **会话日志体检与修复**：总览默认只做快速头部扫描，深度体检需显式点击（异步 zstd、mtime+size 缓存）；诊断页可扫描/修复/重排 DSH 的 `session.v4.jsonl.zstd`，并显示校验器来源和降级原因；
- 总览补齐六层卡片，并显示 tokenMeter 的**实时上下文占用**（阈值单独保留）；
- **MCP 出口**：本机 MCP 客户端可列出记忆根并调用现有 `aim_*` 工具；
- 上下文占用达到阈值时的**全量硬重置**与任务续接；
- 本地 **llama.cpp 推理引擎**：自动发现 GGUF、由用户在面板显式启动/停止 `llama-server`，支持 Qwen3 / BGE-M3 与 BGE Reranker v2 m3；启动失败时面板显示 stderr 尾部、实际命令和针对性修复提示；启动前会把 PID/端口/所属 profile 写入用户模型目录的 `.engine.lock/<模型>.json`（一个模型一个文件，并发启动不会覆盖彼此的锁记录），插件重启后只接管本 profile 的锁，其他 profile 共用 models 目录时不会互相认领；停止前会核对命令行里的模型路径/端口，PID 被系统回收时只清理过期锁、不杀无关进程；面板「llama.cpp → 高级设置（model.json）」可直接改类型、权重路径、ctx-size、端口、pooling、超时、binary 和 `extraArgs`，不用手写配置文件；锁文件丢失时只扫描**当前 DSH 进程直接 spawn** 的 `llama-server` 重新接管，用户手起或别的 profile 启动的进程不会为贪图恢复而认领；停止会确认 PID 退出，探测失败也不会再删锁留下孤儿进程；**插件关闭/重载不会停掉模型**，只有 DSH 正常退出时才停自己启动的子进程；模型存在但没开启时，打开面板会弹一次提醒；
- 设置保存后**自动重载并刷新**，不需要手动重载；
- 工作区分桶在 Windows / POSIX 上的跨平台解码修复；
- 外部模型地址默认留空、探活超时 5 秒，未配置时不再连接本地 8080；
- 网络同步支持 `git@host:path` 式 remote，常见端口并发探测；
- `.gitignore` 缺失或记忆目录未忽略时，状态和面板明确警告；
- 面板导航焦点框、布局和若干稳定性修复。

完整版本记录见 [CHANGELOG.md](CHANGELOG.md)。

---

## 开发与测试

插件运行时要求 **Node.js 22.15+**（`node:sqlite` 与 zstd 都在这个版本可用）。开发（lint）要求 Node 22.15+ / 24+，这是 ESLint 10 的下限。

测试数以 `npm test` 输出为准；依赖 `node:sqlite`、zstd 或平台符号链接/权限能力的用例按运行时能力跳过。CI 覆盖 Linux / Windows / macOS × Node 22 / 24。“全绿”指没有失败，不等于每个平台都跑满同样多的用例。

```bash
npm ci          # 安装 lint 依赖
npm test        # 单元测试
npm run lint    # ESLint（只查正确性，不做格式审查）
npm run check   # lint + typecheck + noImplicitAny ratchet + 元数据/默认检索文档一致性
```

代码结构、质量门禁和发布流程见 [开发与测试](docs/development.md)。

---

## 致谢

- [llama.cpp](https://github.com/ggml-org/llama.cpp) / ggml-org：本地 Embedding 与 Rerank 推理；
- DSH（DeepSeek Harness）与 Cordis：插件运行时、工具和面板 API；
- 所有提交 bug、测试和文档建议的使用者。

本地模型权重由使用者自行提供，本项目不下载、不再分发模型。

---

## License

MIT。见 [LICENSE](LICENSE)。
