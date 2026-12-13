# AI for Memory — 面向 DSH 的项目级记忆插件

[![tests](https://github.com/kuugakw/dsh-ai-for-memory/actions/workflows/test.yml/badge.svg)](https://github.com/kuugakw/dsh-ai-for-memory/actions/workflows/test.yml)
[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/kuugakw/dsh-ai-for-memory)
[![dsh.so risk](https://cdn.dsh.so/badge/dsh-ai-for-memory.svg)](https://www.dsh.so/artifact/dsh-ai-for-memory/?ref=badge)
[![dsh.so install · dsh 0.2.3-alpha.4](https://cdn.dsh.so/badge/install/dsh-ai-for-memory@0.2.3-alpha.4.svg)](https://www.dsh.so/artifact/dsh-ai-for-memory/?ref=badge-install)
[![dsh.so install · dsh 0.2.2-rc.5](https://cdn.dsh.so/badge/install/dsh-ai-for-memory@0.2.2-rc.5.svg)](https://www.dsh.so/artifact/dsh-ai-for-memory/?ref=badge-install)
[![dsh.so install · dsh 0.2.2-rc.3](https://cdn.dsh.so/badge/install/dsh-ai-for-memory@0.2.2-rc.3.svg)](https://www.dsh.so/artifact/dsh-ai-for-memory/?ref=badge-install)
[![Status](https://img.shields.io/badge/status-stable%200.7.15-brightgreen.svg)]()
[![Version](https://img.shields.io/badge/version-0.7.15-lightgrey.svg)](https://github.com/kuugakw/dsh-ai-for-memory/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

> **0.7.15 是上下文续接与插件生命周期补丁。** AI for Memory 是面向 DSH 的项目级记忆插件：六层准确性记忆 + 一层面向 AI 的用户画像、十个 `aim_*` 工具、Web 面板、对话隔离（跨对话检索与恢复默认关闭，可在面板授权打开）、可恢复的上下文清理、BM25/SQL/RAG 检索、知识库冲突确认和风险决策审查整合为可安装的 DSH bundle；插件本体只依赖一个轻量配置 schema（Schemastery），其余使用 Node 内置模块，所有记忆默认保存在本地。本版让面板信任闸门与 Desktop 壳的转发形状对齐（不再报“请求来源不受信任”），续接包改为幂等（同一任务只保留一份），`apply` 的进程级设置可回滚、启动失败进入 `/state` 的 `pluginHealth`，并统一了检索秩函数与 SQL 截断窗口。0.7.14 的 DSH 0.3 配置表单兼容与 2026-12-13 数据丢失事件的可选措施继续有效（DSH 内核补丁、独立删除护栏 bundle、只追加备份建议默认都不启用），详见 [事件复盘](docs/incident-2026-12-13.md)。从 0.6.0 起发布 tag 使用签名并在 CI 校验，CHANGELOG 随包发布。
>
> **发布范围。** 0.5.0 及更早的版本只在 [GitHub Releases](https://github.com/kuugakw/dsh-ai-for-memory/releases)；npm 是早期渠道，从 0.5.1 开始发布（当前 0.7.15）。插件索引这类新渠道从 0.6.4 起收录，之后发布的版本会跟着更新；首次发布留下的占位版本 `0.0.0-stage` 已标记废弃。
>
> 升级前建议备份记忆目录；数据版本变化会走 `schema.json` 的迁移流程，迁移前自动把要改写的文件备份到 `backups/schema-v<旧版本>-<时间>/`，更详细的规则见 [配置与数据目录](docs/configuration.md#格式版本与迁移)。

**快速入口：** [English overview](docs/plugin.en.md) · [安装](docs/installation.md) · [功能全览](docs/features.md) · [特点与优点](docs/highlights.md) · [工具参考](docs/tools.md) · [面板](docs/panel.md) · [本地模型/推理引擎](docs/models.md) · [上下文与自动行为](docs/context.md) · [上下文清理机制](docs/context-clearing.md) · [检索与 RAG](docs/search.md) · [默认自动与高质量选项](docs/quality-modes.md) · [知识库](docs/knowledge.md) · [配置](docs/configuration.md) · [隐私](docs/security.md) · [安全架构](docs/security-architecture.md) · [剩余风险](docs/residual-risks.md) · [常见问题](docs/faq.md) · [开发](docs/development.md) · [事件复盘](docs/incident-2026-12-13.md) · [可选补丁](patches/README.md) · [更新记录](CHANGELOG.md)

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
- **项目记忆**：过程记录、归档、快照、知识库、决策和上下文构成六层准确性记忆，用户画像是第七层（面向 AI，不保证项目事实）；触发注入率只是辅助统计；
- **跨对话检索**：内置，可读“本对话 + 已授权开放的其他对话”；共享层默认不混入，需要时显式 `include_shared=true` 或 `scope=shared`。新建对话默认不对外开放，需要时在面板授权（指定几个对话或全部）；
- **知识库**：一条一句、带分类和出处，可以检索、提炼、导出；每条都有 0–1 的**重要度**（用户确认、来源、证据、最近使用、改写次数、年龄合成），可选 **TTL** 按重要度缩放寿命——只有未确认知识会到期，到期归档不删除；
- **双通道召回**：每条检索同时融合「语义」（BM25 + 向量）和「时间序」两条通道。默认 `recencyWeight=0.35`，只对追问句生效，普通查询不付时间税；明确追问（`刚才说的那个…`）还能按时间补回没有任何共同词的近期文档。两条通道都可调，设 0 即回到纯相关性；
- **可选增强**：SQL 查询、RAG 语义检索、外部 Embedding / Rerank 服务，以及从 `models/` 启动本地 [llama.cpp](https://github.com/ggml-org/llama.cpp) 引擎（Qwen3 / BGE-M3 / BGE Reranker，不下载权重）。模型或 `llama-server` 不在默认位置时，可在面板「设置 → 模型」填额外模型目录和 llama-server 路径；

默认检索模式是**自动**：没有本地模型时就是本地规则 + 本地检索，不联网、不需要 API Key；已经配置并运行本地模型时自动利用，但当前 RAG 路径仍是 **1:1 RRF**，不是 dense-only，也可以显式 `local` 强制轻量。外部模型默认未配置，RAG 索引默认不存在；自动快照和自动整理默认开启——自动整理每 5 轮、或占用达到窗口 50%、或单次请求超过 60000 tokens 时触发，清出前一律先存档，`aim_context search` 可先按问题定位存档，`aim_context restore` 再按预算调回，不想要就在面板切「手动」。

---

## 一句话理解七层（六层准确性 + 用户画像）

| 层 | 你可以把它理解成 | 主要用途 |
|---|---|---|
| 过程记录 `staging` | 工作日志 | 刚发生了什么，先一行一条记下来 |
| 分类归档 `archive` | 整理后的档案 | 把过程记录按错误、决策、界面事实等分类 |
| 快照 `snapshots` | 状态存档 | 保存任意状态对象，之后原样恢复 |
| 知识库 `knowledge` | 项目事实卡片 | 一条一句的结论，可检索、可提炼、可导出 |
| 决策 `decisions` | 决策复盘 + 执行记录 | 高风险操作的正反理由、可逆性和结论；每轮的工具调用与本地文件改动也会自动记一条 |
| 上下文 `contexts` | 对话存档 | 清理前保存完整轮次，之后可 search 定位、restore 调回 |
| 用户画像 `user` | 给 AI 的偏好说明书 | 第七层：偏好、表达风格、习惯、禁忌、环境、目标；和六层一样分共享与本对话——共享跨对话生效，本对话只影响当前对话（例如本对话想玩一个角色）；不参与项目事实与六层准确性统计 |

前六层保证「项目事实是什么、为什么、清掉的上下文在哪」；第七层用户画像面向 AI，回答「该怎么和这个人协作」。用户画像也分共享与单对话：根目录 `user/` 是跨对话的长期偏好，`sessions/s_*/user/` 只作用于那个对话（例如用户只想在本对话玩一个 PR 角色）。触发注入率不是层，也不是记忆正文，更不是成功率：它是触发链路的旁路统计（`metrics/hit-rate.json`），用来暂停低注入的签名、过滤冷门文档，并让面板看到缓存与触发效率。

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

**跨对话是内置能力，只是默认不打开。** `aim_search` 的 `scope=all`、`aim_context search/restore`、面板合并视图都会跨对话读取——前提是你在面板里把某个对话「开放」给指定的几个对话或全部对话；没授权时它们自然看不到，也不会被误以为没有这个功能。

每个对话都有自己的记忆目录；写入默认只写当前对话。

- **本对话**：当前对话自己的记忆；
- **共享层**：根目录下的一份公共记忆，所有对话都能读；
- **其他对话**：默认不可见；在面板里可以把它开放给**指定的几个对话**（可多选），或者开放给全部对话；
- **全部对话**：本对话 + 本对话被允许读取的其他对话；共享层默认不混入，需要时显式 `include_shared=true` 或 `scope=shared`。

`aim_search` 默认范围是 `all`，但“所有”只包含**本对话有权读取**的对话：没开放、或没有授权给本对话的，在检索、恢复和面板合并视图里都不可见。授权是单向的——A 开放给 B，只让 B 能读 A，B 不需要反过来开放给 A。

最近使用权重也只属于文档所在的对话：

- A 检索到 B 的文档，不会把 B 的 `doc_id` 写进 A 的使用记录；
- B 的文档不会因为 A 用过而获得 A 的权重加成；
- 旧的跨对话脏记录会在读取使用记录时自动清掉。

详细的数据布局见 [配置与数据目录](docs/configuration.md)。

---

## 依赖与边界

- **需要 DSH 才成立。** 插件是 DSH bundle，十个 `aim_*` 工具、面板和记忆目录都挂在 DSH 的会话/工作区模型上；离开 DSH 没有独立形态，也不提供独立 CLI 或服务。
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
dsh plugin --profile <profile> add dsh-ai-for-memory@0.7.15
```

也可以在 DSH **设置 → 插件 → 添加插件** 中填 `dsh-ai-for-memory`。本地开发用目录安装：

```text
plugin_manager action=install_bundle target=<dsh-ai-for-memory 目录>
```

也可以安装后在会话里运行 `aim_memory action=status` 验证。

安装、`.gitignore` 排除、升级和第一次使用示例见 [安装与首次使用](docs/installation.md)。

---

## 十个工具

> 默认 `toolsMode: 'core'` 注册前六个（`aim_user` 始终可用；用户层的自动注入默认关闭）；`aim_memory_admin`、`aim_ask`、`aim_api`、`aim_repair` 改成 `toolsMode: 'full'` 才注册，schema 常驻成本随请求付。

| 工具 | 一句话用途 | 详情 |
|---|---|---|
| `aim_memory` | 写过程记录、归档、知识库、事故和状态 | [工具参考](docs/tools.md) |
| `aim_context` | 保存、清理、恢复对话上下文 | [工具参考](docs/tools.md) |
| `aim_search` | 跨对话检索知识、过程记录、决策和上下文 | [工具参考](docs/tools.md) |
| `aim_decide` | 高风险/不可逆操作的正反合审查 | [工具参考](docs/tools.md) |
| `aim_user` | 用户层（第七层，面向 AI）：记录偏好/风格/习惯/禁忌等画像，用于按用户调整回答（始终可用；自动注入默认关闭，确认后才注入；不参与六层准确性统计） | [工具参考](docs/tools.md) |
| `aim_skill` | 按需技能库：搜/读本地 `SKILL.md`，可导入本地技能目录（不自动注入正文） | [工具参考](docs/tools.md) |
| `aim_memory_admin` | 快照、恢复、列表、提炼、删除、导出、索引和清理（`full`） | [工具参考](docs/tools.md) |
| `aim_ask` | 连接插件自己的外部模型，做 chat / embed / rerank / probe（`full`） | [工具参考](docs/tools.md) |
| `aim_api` | 管理接入 DSH 本体的云端模型 API（`llm-pi-ai` provider，`full`） | [工具参考](docs/tools.md) |
| `aim_repair` | 体检并修复 DSH 打不开的会话日志（`stored log is corrupt`，`full`） | [工具参考](docs/tools.md) |

最小用法见 [安装与首次使用](docs/installation.md#第一次使用)；完整参数和返回格式见 [工具参考](docs/tools.md)。

---

## 面板与本地推理

侧栏「AI 记忆」打开面板，包含总览、七层记忆页、插件设置和模型页。面板会显示当前范围、工作区、对话、记忆目录和最近清理状态；工作区分组来自 DSH 的会话分桶，不使用对话中途的 `cwd`。

本地模型配置放在 `$DSH_HOME/ai-for-memory/models/`（默认 `~/.dsh/ai-for-memory/models/`），插件自带的 `models/` 只是可选扫描源。可以放 Qwen3-Embedding / Qwen3-Reranker 或 BGE-M3 / BGE Reranker v2 m3 的 GGUF；`models/Routing/` 是预留分类，扫描器和面板会显示，但当前版本的检索、压缩、提炼都不消费 Routing 模型，也不会为它启动推理，详见 [models/Routing/README.md](models/Routing/README.md)。插件不下载权重，而是按 `model.json` 启动 `llama-server`：

- BGE-M3 Embedding：`--embeddings --pooling cls`；
- Qwen3-Embedding：`--embeddings --pooling last`（模型名含 `qwen3` + `embedding` 且未显式配置时，插件默认就是 `last`；不要写 `cls`）；
- Rerank：`--reranking --pooling rank`；
- Chat（可选）：普通文本生成，不加 `--embeddings` / `--reranking`，默认不启动；只有面板选中「默认 Chat 模型」后才用于可选的查询改写，未配置外部地址时调用走本机，不产生云端往返；
- 启动后由既有 OpenAI 兼容客户端调用。

参考资源：Qwen3-Embedding-4B Q4 模型约 **2.33GB**；100,001 条中文段落建索引约 **73 分钟**、进程峰值内存约 **4.6GB**、向量缓存约 **1.024GB**。这是 CPU/内存实测，未单独测独显 VRAM；低配机器建议保持本地 BM25，不要为了“默认自动”去下载这些权重。

实测用的两个 Qwen 开源模型，国际版在 Hugging Face，国内版在魔搭社区：

| 模型 | 国际（Hugging Face） | 国内（魔搭社区） |
|---|---|---|
| Qwen3-Embedding-4B | [Qwen/Qwen3-Embedding-4B](https://huggingface.co/Qwen/Qwen3-Embedding-4B) | [Qwen/Qwen3-Embedding-4B](https://modelscope.cn/models/Qwen/Qwen3-Embedding-4B) |
| Qwen3-Reranker-4B | [Qwen/Qwen3-Reranker-4B](https://huggingface.co/Qwen/Qwen3-Reranker-4B) | [Qwen/Qwen3-Reranker-4B](https://modelscope.cn/models/Qwen/Qwen3-Reranker-4B) |

> **注意**：这两个仓库是原始权重（safetensors），插件不能直接加载，需要搭配 [llama.cpp](https://github.com/ggml-org/llama.cpp) 的 `llama-server` 使用，并把模型转成 **GGUF**。仓库里已有 GGUF 就直接用；没有就用 llama.cpp 的 `convert_hf_to_gguf.py` 转换并按需量化。

详细步骤见 [模型与本地推理引擎](docs/models.md)，面板说明见 [面板导览](docs/panel.md)。

### 感谢 llama.cpp

本地推理引擎建立在 [llama.cpp](https://github.com/ggml-org/llama.cpp) 的 `llama-server` 之上。感谢 **ggml-org** 以及所有 llama.cpp 贡献者：他们让普通机器上的本地 Embedding、Rerank 和可选的 Chat 成为可能，也让这个插件可以坚持“不下载模型、不依赖云服务”的选择。

---

## 自动行为与上下文

- **每 N 轮**：自动生成轮次摘要、归档，并按相似度清理；
- **上下文占用超过阈值**：任务进行中就在下一次模型请求前硬重置——按**步骤**清出旧的工具步骤（保留当前请求、当前轮最近 `keepRecentSteps` 步（默认 3）和最近 `keepRecentTurns` 轮），注入续接包（当前请求 + 最近进展 + 相关记忆）后继续同一个任务，不用等到轮末；如果这一轮已经结束，则在轮末走同一条路径；
- **自动快照**：每 N 轮保存最近上下文窗口，超限时优先删除相似的旧自动快照；
- **请求锚点**：只在每轮第一步、系统检查点到达、且本步没有新的真实用户请求时，提醒模型上一轮真实请求；后续工具步骤不注入，已被清出的请求也不会被重新写回；一旦有新请求，锚点不注入。
- **便条与真实输入分开**：插件写入的便条仍是模型可见的 `user/message`，但 `source.kind = ai-for-memory`、`source.form = notice`，并用 `source.summary` 标注；真实用户输入的 `source.kind = user`。

完整规则、保留策略和恢复预算见 [上下文与自动行为](docs/context.md)；触发条件、相似度打分与调参见 [上下文清理机制](docs/context-clearing.md)。需要旧对话细节时先 `aim_context search` 定位存档和轮次，再按 `restoreMaxChars` 从尾部取最近的轮次/事件段；单个工具结果恢复时最多渲染 8 KiB，超出会标记截断，原始事件仍保留在存档里。

---

## 检索与知识库

- **本地检索**：BM25 + 128 维哈希向量，用排名融合；长文档按段落切块、用最匹配的块计分，摘要从命中段落开始；倒排索引按文档原地增量更新、缓存全部 LRU；默认每条只返回摘要，`detail=full` 才取全文；`knowledgeBackend=sqlite` 时可选 `mode=fts5` 走 SQLite FTS5 索引（预分词，支持中文双字）；
- **SQL 通道**：计数、分组、精确 id、最近 N 条等问题走只读 SQL；
- **检索方式**：面板可选「本地算法 / Embedding 语义 / Embedding + Rerank / 自动」四种模式，作用于知识库检索和上下文清理；知识库可单独覆盖。Knowledge RAG 索引只是知识库这一入口的实现，结果与 BM25 用 RRF 融合；长文档按块嵌入和重排；
- **知识库**：九类、来源、确认状态、冲突/更新闸门、完整 JSON 文档形状。

详见 [检索与 RAG](docs/search.md) 和 [知识库](docs/knowledge.md)。

评测分三层：规模压测看“多快”，[记忆召回基准](docs/recall-benchmark.md) 看“找不找得到”，[端到端答案基准](docs/answer-benchmark.md) 看“模型最后答不答对”。

---

## 数据、配置与安全

默认记忆目录是工作区下的 `.ai-for-memory/`；根目录是共享层，`sessions/s_*/` 是每个对话自己的六层准确性数据，用户层同时有根目录共享画像和 `sessions/s_*/user/` 单对话画像。目录布局、配置表和远端同步见 [配置与数据目录](docs/configuration.md) 与 [网络同步](docs/network.md)。

安全边界、API Key 处理、跨对话开放和 DNS rebinding 防护见 [隐私与安全](docs/security.md)。常见问题见 [FAQ](docs/faq.md)。

**MCP 出口默认关闭**，需要时在面板「设置 → MCP 出口」打开；开启后才会在 `$DSH_HOME/ai-for-memory/mcp-token` 生成 token，所有 MCP 请求都必须带 `Authorization: Bearer`。它只绑定 DSH 的 loopback 监听器，但仍是一个独立于浏览器会话的本地 HTTP 入口——不用就保持关闭，不要为了省事默认开着。MCP 的 `aim_remember` 固定写共享层并标记 `source: mcp`，仍按模型自述处理。

---

## 更新内容

当前版本 **0.7.15**。版本号规则：本地开发和未发布改动不改版本号；只有正式发布到 GitHub 时才更新 `package.json`、README 徽章和 tag/Release。详细发布流程见 [开发与测试](docs/development.md#版本号与发布)。

近期更新（0.7.x / 0.6.x）：

- **未发布（0.8.0 基础）**：数据出口与派生写正确性补丁——`/state` 补齐 `recencyWeight`、`recencyGapFill`、`bm25K1`、`bm25B`、`ttlDays` 五个面板字段（保存不再抹掉非默认值、不再误报“仍在重载”），面板保存改为只提交变更键、从未成功读取配置时禁用保存；`record/download` 与 Git `init/commit/push/pull` 纳入 `capabilityExport`，导出落盘改为临时文件 + fsync + rename；知识 SQLite 镜像与派生索引失败降级为 best-effort，不再把已落盘的 `remember` 报成失败，`readJsonState` 区分缺失/不可读、不可读时跳过 `pruneMissing`；staging 清理与迁移备份清理分别在 staging 写锁与 schema 锁内执行；MCP 白名单改按 MCP 工具名判定，诊断页新增「启动注册失败」卡片；
- **0.7.15**：上下文续接与插件生命周期补丁——面板信任闸门与 Desktop 壳转发形状对齐（无 `Origin` 的转发请求按 `Host` 闸门放行，不再报“请求来源不受信任”），面板请求改回同源相对路径；续接包幂等（锚点不变逐字复用，后续压力重置只写存档指针，不再重复注入；`brief: new|reused` 与写入用同一谓词）；`apply` 的进程级设置先快照后注册回滚，配置保存重跑 `apply` 不再泄漏预算，启动失败进入 `/state` 的 `pluginHealth`；统一 `rrfScore()` 与 `RRF_K`（删掉 `STORE_RRF_K=10` 重复），RAG 通道的时间信号改为与本地路径同一 RRF 通道，`top_k` 真正到达 SQL 列表/标签/置信度计划（不再固定 `LIMIT 20`），引擎卸载时释放定时器；
- **0.7.14**：安全与数据保护补丁——修复 DSH 0.3 配置表单兼容（native Schemastery + Standard Schema）；仓库新增可选的 DSH 内核补丁、独立删除护栏 bundle 与 2026-12-13 数据丢失事件复盘，三者默认都不启用；
- **0.7.13**：并发、缓存与跨进程一致性补丁——知识确认路由与上下文保存/prune/列表索引持久化不再走同步锁等待；range/index shard 重建合并并发会话、只清真正孤儿，读缓存按目录/聚合 `mtime+ctime+ino` 失效；归档 snapshot 不再固化手改前正文，知识 generation 检测补 `ctime/ino`；RAG 查询哈希与文档映射复用，embedding/rerank 默认四槽，文件读取并发与 libuv 默认线程池对齐；
- **0.7.12**：并发与缓存补丁——知识写入等待、上下文存档等待和面板 API 从阻塞/串行改为有界并发；知识写入复用已解析语料，读缓存预算与 RAG 语义索引上限可配置，读写缓存默认预算提高；云端限额等待默认 30 秒并可配置，embedding/rerank 默认两个 llama-server 槽位；修复云端限流预算、引擎空闲释放和上下文异步等待等边界；
- **0.7.11**：资源边界与生命周期补丁——云端限流的 `maxWaitMs` 真正覆盖排队、并发槽和窗口等待，usage 只有 `totalTokens` 时不再重复计入估算输出；本地引擎在 adoption 前登记启动锁，停止期间的启动会被取消而不会事后 spawn；每轮空闲停止失败的引擎保留 id 并定时重试；`probeCloudApi`、`aim_skill` 导入和知识/SQLite/RAG 导出补上字节上限，SQLite/RAG 改为异步分块构建；
- **0.7.10**：可观测性与诊断补丁——每轮插件 SLO 新增 token 增量统计与预算（`stepTokens`/`tokens`/`chars`，触发便条、用户画像、请求锚点、清理提示；时间达标但 token 超预算同样报 `breach`）；诊断页与 `/diagnostics` 新增 SQLite FTS5 独立探测（`fts5Probe()` 实际建 FTS5 表并返回失败原因），设置页/状态行提前提示 FTS5 不可用；
- **0.7.9**：检索与信任层补丁——新增 FTS5 检索（`mode=fts5`，SQLite 后端自动维护索引）、本地优先查询路由、可配置 `bm25K1`/`bm25B`；新增 claim 级冲突检测，写入路径把相反断言报成待确认，检索路径返回 `claim_conflicts` 并标注 `⚠ 语义冲突`；新增每轮插件延迟 SLO、注入率学习强制探针与冷恢复指标、只读存储体检；修复共享层默认混入检索、Windows MCP token ACL、`scope=all` 面板默认值、本地引擎覆盖用户 loopback、空壳存档 prune 回执、面板存储口径等边界；
- **0.7.8**：记忆触发下限、用户层审核与技能开关补丁——触发只收已确认条目，显式线索不被注入率暂停、不被冷门过滤挡住，hybrid 异常回退 BM25，知识文件修改自动解冻暂停/冷门状态；用户画像可在面板确认/删除，`aim_skill` 技能库可单条开启/关闭；同时补齐本地引擎启动超时与知识缓存预算、`--ctx-size` 按 kind 取默认、时间序通道只在追问生效、RRF 常数 60→10、活动时间改用首次使用时间、存档合并去重等修复；
- **0.7.7**：知识库修正与用户层补丁——知识库新增「改正后确认」（`POST /api/knowledge/edit`）：模型自述的黄标条目如果错但有用，先改正文再保存并确认，一次完成修正 + 转正，保留原 `doc_id`、检索使用记录与证据链（追加 `user-edit`/`user-confirm`，已确认条目不再受 TTL 清理）；用户层改为始终注册 `aim_user`（`userProfileInject` 只控制自动注入），画像条目统一标注「模型推断（未确认）」，审核入口留在知识库；面板知识库行新增「改正」内联编辑与「保存并确认」；文档与 CHANGELOG 同步；
- **0.7.6**：上下文存档与面板布局补丁——上下文存档按 `(会话, turn_from, turn_to)` 合并到同一份文件（`context-ranges.json` 记录映射），重复清出没有更多轮次/原始事件时不再写盘；列表改走 `context-index.json` 边车索引（按文件 `mtime+size` 校验、列表行只带 1200 字预览，242 MB / 1151 份从实测 51 秒降到毫秒级），保留策略删档后同步清理索引缺口；压力重置判定改为 `(轮次, 请求)` 并加 `contextResetCooldownSteps`（默认 20 步）与 `contextResetsPerTurn`（默认 3 次）节流，修复单会话 1105 份同区间存档、62 MB 的问题；面板总览改为状态/分层/活动/检索四段，顶部范围控件改为标题下方自适应网格、提醒合并为可展开提示条，设置按用途分五组、诊断分区默认折叠；新增 `scripts/dedupe-contexts.mjs`（dry-run 优先）与 `scripts/reindex-contexts.mjs`，`test/perf-bounds.test.mjs` 改为同进程相对成本、不再在慢机/插桩下误报；
- **0.7.5**：性能与本地模型补丁——每轮 hook 从全量事件扫描改为尾部定位（`summarizeTurnActivity` 9.1ms→0.1ms，快照 1.8ms→0.1ms 基本不随历史增长），新增 `HotSwapCache` 承载知识文档/上下文归档/库级索引热层，`ownEvents()` 每轮只复制一次，`storageSummary` 单次遍历整棵记忆根；上下文存档按 `contextRawBudgetBytes`（默认 512KiB）裁剪，`clipBoth` 首尾双端保留、任务锚点按 12 字符粘滞，清理后不再丢结论或漂移；本地引擎新增 Chat 第三类（显式开启）与 Vision/OCR/Speech 等占位分类；新增 `test/perf-bounds.test.mjs` 回归护栏；
- **0.7.4**：上下文预算、本地引擎与答案基准补丁——压力硬重置在最近保留轮次本身超 `contextMaxTokens` 时会临时减少保护轮数，用逐节点 token 估算决定清出范围，任务中仍保留当前请求与最近步骤；上下文存档统计改为按 `sessions/*/<layer>` 汇总，面板带 `session` 打开时优先该会话所在记忆根；本地引擎新增默认 Embedding/Rerank 模型与每类启动数量，多个同类 GGUF 时只启动一个；自动提炼知识会触发回环 RAG 刷新；新增端到端答案基准（closed/BM25/hybrid/oracle 实测 5%/65%/70%/100%）；
- **0.7.3**：SQL/RAG 混合检索与安全修复补丁——SQL 与 RAG/BM25 共用 category/标签/来源硬过滤；SQL 列表文档不再在补充段重复；COUNT/GROUP 聚合按范围补列最新文档并标注覆盖数，带主题词时不做全范围误列；统计意图明确但无数字的问法自动进 hybrid；RRF 按实际命中通道数归一化，usage/confidence 先验回到通道内，并披露过期向量与索引缺口；修复 SQL 来源映射、分组误判、最近主题保留、空结果参数化、时间序活动时间，以及记忆边界、面板会话、能力门、SSRF IPv6 和文件锁问题；
- **0.7.2**：上下文检索与记忆读取补丁——新增 `aim_context search` 原文层检索（`contexts/` 的轮次和 `staging/` 的过程记录，最多 4000 条，支持 `scope` / `top_k` / `detail` / `detail=count`），知识库空命中时 `aim_search` 自动回退；上下文原文在 `hybrid` 下也走可选 Rerank；本地 Rerank 遇到全零/近零/全同分先换同机 ready 引擎、再退回 BM25，RAG 同步复用；`promote` 补一般 user/project fact；全角数字与前导零分词归一化；修复文件锁活锁抢占、Windows 原子替换重试、SSRF 过渡地址和指代补词噪声；
- **0.7.1**：检索精度与 token 预算补丁——新增可选的**本地 Rerank 精排**（`localRerank`：本地 BM25 前 24 条交给已配置的 Rerank 模型重排，未配置/失败/退化分数自动退回）与**结果监督的 LLM 查询改写**（`llmRewrite`：只在原查询命中不足 `top_k` 时触发，只把查询本身发给 Chat 模型，按每条改写实际检索到的 BM25 证据打分、最多保留 2 条、半权重追加），以及指代短句的确定性补词（`queryExpand`，本地、原文优先）；三项默认关闭，本地模式不产生外部请求。默认预算同步收紧：上下文清出阈值 70%→**50%**、新增绝对上限 `contextMaxTokens`（默认 60000）、`toolsMode: core` 只注册四个工具（`aim_memory_admin` 等需 `full`）；时间序权重 `recencyWeight` 默认 0.35→**0.02**；`sweep` 增加 TTL 仅作用于模型自述、宽限期与单次上限三道闸；修复 RPD 耗尽无限等待、限流监听无条件挂载、面板设置项缺失与文档默认值不一致；

- **0.7.0**：检索与知识生命周期版——混合检索从单通道升级为双通道：BM25 + 哈希向量之外再加一条**时间序通道**（最近 72 小时按 `updated_at` 排名，`recencyWeight` 默认 0.35），刚聊完的主题不会被更早但词面更重合的片段挤掉；明确追问（`刚才说的那个…`）还能补召回窗口内最新的、零共同词的近期文档（`recencyGapFill`，命中标 `recency_only`）。本地三通道与跨通道合并统一走 `reciprocalRankFusion()`：只有被某通道实际排名的文档才拿该通道权重。知识库新增**重要度打分**（用户确认、来源、证据、最近使用、改写次数、年龄合成的 0–1 分，检索命中带 `importance` 与 `importance_factors`）与 **TTL**（`ttlDays` 默认 0；仅未确认知识获得 `expires_at`，寿命按重要度缩放到 0.5×–1.5×，确认过的事实永不过期；到期仍可检索但排序乘 0.5，`aim_memory action=sweep` 预演后 `apply=true` 才移入 `archive/knowledge-expired/`，归档不删除）；同时修复计数守卫被分类别名绕过、概念问题被维度分组抢答、标签精确匹配与作用域、缺 `text` 文档击穿 SQL 视图缓存签名、`包含哪些标签` 等语序与 `最新记录` 未覆盖等问题；
- **0.6.6**：SQL 路由与跨库排序补丁——带分类/标签的计数重新受内容守卫约束（`错误修复有几个步骤` 不再被答成「1 条」），标签名不再吞掉疑问后缀（`标签为端口冲突的有几条` 不再生成 `%端口冲突的%`），`标签有哪些 / 有哪些标签` 走维度分组，分组/最多分支带上分类作用域（`错误修复 按标签统计` 只统计该分类）；超长「最近 N 条」主题交给检索而不是返回全库最新 5 条，`最近的5条`、`最新5条` 与 `最近5条` 同通道；跨 store 合并改按各 store 内排名融合，不再被大语料库的 BM25 IDF 压住；RAG 索引不再重复持久化嵌入文本（长文档分片约减半）、短文档重排保留元数据前缀、自动刷新失败按 30 秒/2 分钟/5 分钟退避重试；SQL 视图缓存键覆盖视图里每一列；CHANGELOG 随包发布；
- **0.6.5**：快照排序与限流稳定性补丁——快照 id 带严格递增的毫秒段，按名字恢复、`listSnapshots()` 末条、面板「最新恢复点」和近重复剪枝都改用记录自带的 ISO 时间戳，不再被粗粒度 `mtime` 与随机后缀左右（旧格式快照仍可解析，上下文归档共用同一条单调时钟）；单次请求放不下的 TPM/TPD 限额不再无限等待而是跳过并告警；token 估算改为中文逐字、拉丁与代码 4 字符；
- **0.6.4**：隐私边界与鲁棒性补丁——本地 RAG 索引只在回环 Embedding 端点自动刷新，云端仍需显式建索引；RAG 候选放宽到 50、rerank 失败保留余弦通道；面板 forget/repair/export 执行能力开关；MCP 支持批处理且白名单不再误伤面板；自动摘要按预算组装，doctor 不误报追加中的日志，会话修复支持尾部垃圾/坏帧并正确回滚；
- **0.6.2**：检索稳定性补丁——`polarity.js` 不再把 tagged 行当字符串；本地默认 `mode=bm25`；查询变体只补位、不把同义词提权；store 内部索引用 trusted revision，公开 `search()` 仍哈希正文；每轮冻结 `auto` 解析结果；MCP 新增 `mcpTools` 白名单（面板可勾选）并按 root 缓存工具；修正 README 的 Qwen3/BGE pooling 参数；
- **0.6.1**：检索评估与轻量默认补丁——默认检索保持 `auto`（没有模型时自动落到本地，不下载模型/不建索引）；新增真实 dense 中文基准（C-MTEB DuRetrieval 100k 段落 / 2,000 查询，dense R@1 27.2%、R@10 89.1%，BM25 17.3% / 61.7%）；长文 RAG chunk 增加分类/标签/来源上下文头；查询理解只加确定性变体；yes/no 查询增加极性冲突提示；本地 Embedding 批次 16→4，避免长中文块在 2k context 服务上 HTTP 400；
- **0.6.0**：检索策略版——RAG 改为全局“检索方式”，默认覆盖知识库检索和上下文清理，也可按功能单独选择；上下文清理支持 Embedding 话题相似度（不建索引、不需要 Rerank），失败回退本地；RAG 新增全量重建和 `aim_memory action=index full=true`，模型/服务原地升级后可忽略旧向量重新嵌入；归档/提炼/清理明确拆为“处理方式”，不再混进检索排序；发布 tag 从本版起签名并在 publish workflow 中强制校验；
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
