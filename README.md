# AI for Memory — 面向 DSH 的项目级记忆插件

[![tests](https://github.com/kuugakw/dsh-ai-for-memory/actions/workflows/test.yml/badge.svg)](https://github.com/kuugakw/dsh-ai-for-memory/actions/workflows/test.yml)
[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/kuugakw/dsh-ai-for-memory)
[![dsh.so risk](https://cdn.dsh.so/badge/dsh-ai-for-memory.svg)](https://www.dsh.so/artifact/dsh-ai-for-memory/?ref=badge)
[![Status](https://img.shields.io/badge/status-stable%200.9.5-brightgreen.svg)]()
[![Version](https://img.shields.io/badge/version-0.9.5-lightgrey.svg)](https://github.com/kuugakw/dsh-ai-for-memory/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

> **项目级记忆，而不是聊天记录收藏夹。** AI for Memory 给 DSH 加上六层准确性记忆、一层面向 AI 的用户画像、十一个 `aim_*` 工具和一块 Web 面板：项目事实一条一句、可审查可迁移；对话上下文清理前先存档，之后能按问题检索、按预算恢复；跨对话读取默认关闭，需要时在面板按对话授权。默认本地优先——不联网、不需要 API Key，JSON 是底座，模型自述默认未确认。
>
> 适合把 AI 当长期协作者的项目：约定、错误修复、决策和上下文需要跨轮次保留，又不想把它们交给不可审查的云端记忆。安装见 [快速开始](#快速开始)；版本与更新见 [CHANGELOG](CHANGELOG.md)。

**快速入口：** [English overview](docs/plugin.en.md) · [日本語概要](docs/plugin.ja.md) · [한국어 개요](docs/plugin.ko.md) · [安装](docs/installation.md) · [功能全览](docs/features.md) · [特点与优点](docs/highlights.md) · [工具参考](docs/tools.md) · [面板](docs/panel.md) · [本地模型/推理引擎](docs/models.md) · [上下文与自动行为](docs/context.md) · [上下文清理机制](docs/context-clearing.md) · [检索与 RAG](docs/search.md) · [默认自动与高质量选项](docs/quality-modes.md) · [知识库](docs/knowledge.md) · [配置](docs/configuration.md) · [外部 HTTP API](docs/external-api.md) · [NAS 存储](docs/nas-storage.md) · [隐私](docs/security.md) · [安全架构](docs/security-architecture.md) · [剩余风险](docs/residual-risks.md) · [常见问题](docs/faq.md) · [开发](docs/development.md) · [事件复盘](docs/incident-2026-12-13.md) · [可选补丁](patches/README.md) · [更新记录](CHANGELOG.md)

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
- **跨对话检索**：内置，可读“本对话 + 已授权开放的其他对话”；`scope=all` 默认同时包含共享层，`include_shared=false` 或 `scope=session` 可排除。新建对话默认不对外开放，需要时在面板授权（指定几个对话或全部）；未授权的对话会在结果中提示数量，避免把“不可见”误判为“没有”；
- **知识库**：一条一句、带分类和出处，可以检索、提炼、导出；每条都有 0–1 的**重要度**（用户确认、来源、证据、最近使用、改写次数、年龄合成），可选 **TTL** 按重要度缩放寿命——只有未确认的模型自述会到期，到期归档不删除；
- **双通道召回**：每条检索同时融合「语义」（BM25 + 向量）和「时间序」两条通道。默认 `recencyWeight=0.35`，只对追问句生效，普通查询不付时间税；明确追问（`刚才说的那个…`）还能按时间补回没有任何共同词的近期文档。两条通道都可调，设 0 即回到纯相关性；
- **可选增强**：SQL 查询、RAG 语义检索、外部 Embedding / Rerank 服务，以及从 `models/` 启动本地 [llama.cpp](https://github.com/ggml-org/llama.cpp) 引擎（Qwen3 / BGE-M3 / BGE Reranker，不下载权重）。模型或 `llama-server` 不在默认位置时，可在面板「设置 → 模型 → 模型与引擎」填额外模型目录和 llama-server 路径；

默认检索模式是**自动**：没有本地模型时就是本地规则 + 本地检索，不联网、不需要 API Key；已经配置并运行本地模型时自动利用，但当前 RAG 路径仍是 **1:1 RRF**，不是 dense-only，也可以显式 `local` 强制轻量。外部模型默认未配置，RAG 索引默认不存在；自动快照和自动整理默认开启——云端模型默认每 5 轮、或占用达到窗口 50%、或单次请求超过 60000 tokens 时触发；本地模型默认使用更宽松的 85% 阈值和 0 绝对上限、不做定期整理、保留更多最近轮次和恢复预算（`contextModelMode` 默认自动区分云端/本地，也可在面板手动指定）。清理前一律先存档，`aim_context search` 可先按问题定位存档，`aim_context restore` 再按预算调回，不想要就在面板切「手动」。

---

## 功能地图

| 能力 | 一句话 |
|---|---|
| 七层记忆 | 过程记录、归档、快照、知识库、决策、上下文六层准确性记忆，加一层面向 AI 的用户画像；每层都有检索、列表和恢复入口（见下节） |
| 对话隔离 | 每个对话默认只读写自己的记忆；`scope=all` 默认含共享层，可用 `include_shared=false` 排除；跨对话读取要在面板按对话授权，结果会明确提示仍未开放的对话数量 |
| 上下文清理与续接 | 每 N 轮或占用超阈值触发，清理前完整存档；任务中途清出会注入续接包（当前请求 + 最近进展 + 已改文件/命令/待办清单/失败项/约束 + 已钉住内容 + 待确认数量 + 相关记忆）继续同一个任务，轮末清出走同一条存档/恢复路径；另有请求锚点与便条边界；历史上下文可按可选语义索引检索并回退词面（[上下文](docs/context.md) · [清理机制](docs/context-clearing.md)） |
| 检索 | 本地 BM25 + 128 维哈希向量排名融合，追问句才启用时间序通道；长文档按块计分、渐进披露、倒排/LRU 缓存；SQL 只读通道回答计数/分组/精确 id；可选 RAG 语义检索与 `fts5`；历史上下文有独立 `context-rag/` 可选语义索引；`related=true` 可附带知识联想（[检索](docs/search.md)） |
| 知识库与联想 | 九类、来源与确认状态、冲突/更新闸门、重要度 + TTL、可选文件绑定与待复核、改正后确认、SQLite 镜像与导出；概念节点 + 带类型/方向/权重/证据的关系图，支持手动关系、词面/embedding/LLM 候选发现、多跳联想、概念删除、分类级图 ACL 与面板审核；`aim_related`（[知识库](docs/knowledge.md)） |
| 十一个工具 | 默认 core 注册 `aim_memory` / `aim_search` / `aim_context` / `aim_user` 四个；`aim_related` / `aim_skill` / `aim_decide` / `aim_memory_admin` / `aim_ask` / `aim_api` / `aim_repair` 需 `toolsMode: 'full'` 或 `enabledTools`；常规决策由自动活动记录承担，每个工具有「模型可见」和「整体停用」两个开关（[工具参考](docs/tools.md)） |
| 技能库 | `aim_skill` 是可选的本地 `SKILL.md` 技能库，按需搜索/读取，不自动注入正文；DSH 原生技能仍用 DSH 自己的技能入口（[工具参考](docs/tools.md)） |
| 面板 | 总览、六层准确性记忆页、用户画像、设置、诊断与修复；含文件操作、操作审计、触发注入率/读缓存命中率、SLO 与存储体检（[面板](docs/panel.md)） |
| 本地模型 | 用 `llama-server` 跑 Embedding / Rerank / 可选 Chat，不下载权重；支持本地、本地隔离和 Docker 容器运行，启动前做 GGUF 结构检查与 SHA-256 信任清单；模型目录、路由与参数见 [模型](docs/models.md) |
| 云模型与外部服务 | `aim_api` 管理 DSH 的云端模型 provider；`aim_ask` 调插件自己的外部 chat/embed/rerank；外部 Embedding/Rerank 也可接（[模型](docs/models.md)） |
| MCP 出口 | 可选、默认关闭；开启后用 Bearer token 暴露记忆工具给 MCP 客户端（[MCP](docs/mcp.md)） |
| 外部 HTTP API | 可选、默认关闭；面向 NAS/常驻设备的 REST API + 只读 `/webdav/`，token 认证、可绑定局域网（[外部 API](docs/external-api.md)） |
| NAS 存储 | 可选、默认关闭；通过已挂载的 SMB/NFS 根目录使用网络存储，跨主机锁带心跳与更长 stale（[NAS 存储](docs/nas-storage.md)） |
| 网络同步 | 可选的 Git 同步（主机 + 其他设备上传/拉取），默认关闭（[网络同步](docs/network.md)） |
| 数据与迁移 | JSON 是底座，SQLite/RAG/导出都是派生视图；`schema.json` 迁移前自动备份，记忆目录布局见 [配置](docs/configuration.md) |
| 质量模式 | 默认自动（没有模型时落到本地）；可显式选本地 / Embedding / Embedding+Rerank，质量与资源按需加码（[默认自动与高质量选项](docs/quality-modes.md)） |

---

## 一句话理解七层（六层准确性 + 用户画像）

| 层 | 你可以把它理解成 | 主要用途 |
|---|---|---|
| 过程记录 `staging` | 工作日志 | 刚发生了什么，先一行一条记下来 |
| 分类归档 `archive` | 整理后的档案 | 把过程记录按错误、决策、界面事实等分类 |
| 快照 `snapshots` | 状态存档 | 保存任意状态对象，之后原样恢复 |
| 知识库 `knowledge` | 项目事实卡片 + 概念关系网 | 一条一句的结论，可检索、可提炼、可导出；概念与有类型的关系把“机械/电气”这类知识连起来，供 `aim_related` 联想 |
| 决策 `decisions` | 决策复盘 + 执行记录 | 高风险操作的正反理由、可逆性和结论；每轮的工具调用与本地文件改动也会自动记一条 |
| 上下文 `contexts` | 对话存档 | 清理前保存完整轮次，之后可 search 定位、restore 调回 |
| 用户画像 `user` | 给 AI 的偏好说明书 | 第七层：偏好、表达风格、习惯、禁忌、环境、目标；每条可选共享（全部对话）、仅本对话，或对特定对话共享（只在本对话和勾选的其他对话生效）；不参与项目事实与六层准确性统计 |

前六层保证「项目事实是什么、为什么、清掉的上下文在哪」；第七层用户画像面向 AI，回答「该怎么和这个人协作」。用户画像保存在根目录 `user/`（共享全部对话）和各对话 `sessions/s_*/user/`（默认仅本对话，也可在面板设置为对特定对话共享）；例如用户只想在本对话玩一个 PR 角色时选「仅本对话」。触发注入率不是层，也不是记忆正文，更不是成功率：它是触发链路的旁路统计（`metrics/hit-rate.json`），用来暂停低注入的签名、过滤冷门文档，并让面板看到缓存与触发效率。

数据流大致是：

```text
过程记录 ──归档──► 分类归档
    │                  │
    └──────提炼───────► 知识库 ──► 概念/关系图 + 可选 SQL / RAG 视图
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
- **全部对话**：本对话 + 本对话被允许读取的其他对话 + 共享层；不想包含共享层时显式传 `include_shared=false`。

`aim_search` 默认范围是 `all`，但“所有”只包含**本对话有权读取**的对话：没开放、或没有授权给本对话的，在检索、恢复和面板合并视图里都不可见。授权是单向的——A 开放给 B，只让 B 能读 A，B 不需要反过来开放给 A。

最近使用权重也只属于文档所在的对话：

- A 检索到 B 的文档，不会把 B 的 `doc_id` 写进 A 的使用记录；
- B 的文档不会因为 A 用过而获得 A 的权重加成；
- 旧的跨对话脏记录会在读取使用记录时自动清掉。

详细的数据布局见 [配置与数据目录](docs/configuration.md)。

---

## 依赖与边界

- **需要 DSH 才成立。** 插件是 DSH bundle，十一个 `aim_*` 工具、面板和记忆目录都挂在 DSH 的会话/工作区模型上；离开 DSH 没有独立形态，也不提供独立 CLI 或服务。
- **会话日志体检依赖 DSH 的私有格式。** `aim_repair` 读的是 DSH 的 `session.v4.jsonl.zstd`（zstd 帧 + 它自己的校验器），这套格式是逆向实现的，不是公开 API。DSH 改日志结构时，工具会报「版本不支持」并拒绝写入——不会拿旧规则去改不认识的文件，等插件升级后再修。
- **`engines.dsh` 不设上限。** 0.2.x、0.3.x 与 0.4.0-rc.1 已验证；0.4 的工作区存储 v3 通过环境资源读取目录（v2 的 `path` 仍兼容），会话桶同时接受 `session-<id>` 与裸 id 目录。面板和 session doctor 优先通过 DSH 的 `workspaceRegistry` 服务按会话解析工作区，因此 `workspace` 存储域即使路由到 SQLite 也能分组和体检；服务不可用时才回退读取默认 `workspace.json`，doctor 移除缺日志条目时也优先调用服务工作区接口。高于 0.4 的版本仍可安装但不保证行为；日志格式若变化，`aim_repair` 只降级成只读报警，其余记忆功能不依赖这套格式。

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

检索时会被降权，面板上会带黄色「模型自述（未确认）」标记。`source` 缺失或拼错时归一为 `unknown`，同样按模型自述处理，不会因为少传一个参数变成已确认事实。显式写 `provenance: user` 也只信任 `context`（用户原话）和 `user-confirmed`（面板确认/当前用户消息核对通过）两种来源，模型无法自行声明“这是用户事实”。`remember` / `learn` / `aim_user remember` 默认会自动核对当前用户消息：原文命中，或带“记住/约定/必须”等明确意图的改写达到更高重合度，才记为已确认；`user_stated=false` 可显式强制为模型自述。用户确认后才会转成已确认事实。

---

## 快速开始

```bash
dsh plugin --profile <profile> add dsh-ai-for-memory@0.9.5
```

也可以在 DSH **设置 → 插件 → 添加插件** 中填 `dsh-ai-for-memory`。本地开发用目录安装：

```text
plugin_manager action=install_bundle target=<dsh-ai-for-memory 目录>
```

也可以安装后在会话里运行 `aim_memory action=status` 验证。

安装、`.gitignore` 排除、升级和第一次使用示例见 [安装与首次使用](docs/installation.md)。

---

## 十一个工具

> 默认 `toolsMode: 'core'` 只注册四个常用工具（`aim_memory`、`aim_search`、`aim_context`、`aim_user`；用户层的自动注入默认关闭）；`aim_related`、`aim_skill`、`aim_decide`、`aim_memory_admin`、`aim_ask`、`aim_api`、`aim_repair` 改成 `toolsMode: 'full'` 或 `enabledTools` 显式包含才注册。常规工具活动仍由自动决策记录写入，`aim_decide` 只保留为按需的书面审查。面板「设置 → 功能与工具」每个工具有两个开关：**「模型」**只决定它的 schema 是否发给模型（关闭后功能仍可通过面板/MCP/自动流程运行），**「整体」**则是整个功能停用（不发给模型、不能通过面板/MCP 调用，并停止对应的自动行为，已有数据保留）。配置分别是 `enabledTools` 和 `disabledFeatures`。

| 工具 | 一句话用途 | 详情 |
|---|---|---|
| `aim_memory` | 写过程记录、归档、知识库、事故和状态，或做存储自诊断 | [工具参考](docs/tools.md) |
| `aim_context` | 保存、清理、恢复对话上下文 | [工具参考](docs/tools.md) |
| `aim_search` | 跨对话检索知识、过程记录、决策和上下文 | [工具参考](docs/tools.md) |
| `aim_related` | 知识联想：沿概念/关系与标签线索返回相关知识、路径和证据；默认在 `full`，或直接用 `aim_search related=true` | [工具参考](docs/tools.md) |
| `aim_decide` | 记录型高风险审查（仅咨询，不构成执行授权；按需在 full/`enabledTools` 启用，常规活动自动记录） | [工具参考](docs/tools.md) |
| `aim_user` | 用户层（第七层，面向 AI）：记录偏好/风格/习惯/禁忌等画像，用于按用户调整回答（默认属于 core，可用 `enabledTools` 关闭；自动注入默认关闭，确认后才注入；不参与六层准确性统计） | [工具参考](docs/tools.md) |
| `aim_skill` | 可选技能库：搜/读本地 `SKILL.md`，可导入本地技能目录；默认在 `full`，不自动注入正文 | [工具参考](docs/tools.md) |
| `aim_memory_admin` | 快照、恢复、列表、提炼、删除、导出、索引和清理（`full`） | [工具参考](docs/tools.md) |
| `aim_ask` | 连接插件自己的外部模型，做 chat / embed / rerank / probe（`full`） | [工具参考](docs/tools.md) |
| `aim_api` | 管理接入 DSH 本体的云端模型 API（`llm-pi-ai` provider，`full`） | [工具参考](docs/tools.md) |
| `aim_repair` | 体检并修复 DSH 打不开的会话日志（`stored log is corrupt`，`full`） | [工具参考](docs/tools.md) |

最小用法见 [安装与首次使用](docs/installation.md#第一次使用)；完整参数和返回格式见 [工具参考](docs/tools.md)。

---

## 面板与本地推理

侧栏「AI 记忆」打开面板，包含总览、记忆资产（知识库、用户画像）、运行记录（过程记录、归档、快照、决策、上下文）、插件设置和诊断与修复。面板会显示当前范围、工作区、对话、记忆目录和最近清理状态；工作区分组来自 DSH 的会话分桶，不使用对话中途的 `cwd`。

本地模型配置放在 `$DSH_HOME/ai-for-memory/models/`（默认 `~/.dsh/ai-for-memory/models/`），插件自带的 `models/` 只是可选扫描源。可以放 Qwen3-Embedding / Qwen3-Reranker 或 BGE-M3 / BGE Reranker v2 m3 的 GGUF；`models/Routing/` 是预留分类，扫描器和面板会显示，但当前版本的检索、压缩、提炼都不消费 Routing 模型，也不会为它启动推理，详见 [models/Routing/README.md](models/Routing/README.md)。插件不下载权重，而是按 `model.json` 启动 `llama-server`：

- BGE-M3 Embedding：`--embeddings --pooling cls`；
- Qwen3-Embedding：`--embeddings --pooling last`（模型名含 `qwen3` + `embedding` 且未显式配置时，插件默认就是 `last`；不要写 `cls`）；
- Rerank：`--reranking --pooling rank`；
- Chat（可选）：普通文本生成，不加 `--embeddings` / `--reranking`，默认不启动；只有面板选中「默认 Chat 模型」后才用于可选的查询改写，未配置外部地址时调用走本机，不产生云端往返；
- 运行方式：`engineRuntime` 默认为 `local`；可选 `isolated`（空临时目录与最小环境变量）或 `docker`（需自备含 `llama-server` 的镜像）。Docker 模式只读挂载当前 GGUF 到 `/models/model.gguf`，只把端口发布到宿主 `127.0.0.1`；启动前始终检查 GGUF 结构并记录 SHA-256，替换模型后需用 `npm run gguf:trust -- approve <文件>` 重新批准；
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
- **上下文占用超过阈值**：任务进行中就在下一次模型请求前硬重置——按**步骤**清出旧的工具步骤（保留当前请求、当前轮最近 `keepRecentSteps` 步（默认 3）和最近 `keepRecentTurns` 轮），注入续接包（当前请求 + 最近进展 + 结构化工作集（已改文件/命令/待办清单/失败项/约束）+ 已钉住内容 + 待确认数量 + 相关记忆）后继续同一个任务，不用等到轮末；如果这一轮已经结束，则在轮末走同一条路径；
- **自动快照**：每 N 轮保存最近上下文窗口，超限时优先删除相似的旧自动快照；
- **请求锚点**：只在每轮第一步、系统检查点到达、且本步没有新的真实用户请求时，提醒模型上一轮真实请求；后续工具步骤不注入；已被清出的请求不会被重新写回；一旦有新请求，锚点不注入。单轮极长时只会在第 16、32、48… 个工具步骤追加一条低频“长步骤任务提醒”，重申原任务、最近用户补充和未完成待办，明确不是新请求，同一窗口只保留一份。
- **便条与真实输入分开**：插件写入的便条仍是模型可见的 `user/message`，但 `source.kind = ai-for-memory`、`source.form = notice`，并用 `source.summary` 标注；真实用户输入的 `source.kind = user`。

完整规则、保留策略和恢复预算见 [上下文与自动行为](docs/context.md)；触发条件、相似度打分与调参见 [上下文清理机制](docs/context-clearing.md)。需要旧对话细节时先 `aim_context search` 定位存档和轮次，再按 `restoreMaxChars` 从尾部取最近的轮次/事件段；单个工具结果恢复时最多渲染 8 KiB，超出会标记截断，原始事件仍保留在存档里。

---

## 检索与知识库

- **本地检索**：BM25 + 128 维哈希向量，用排名融合；长文档按段落切块、用最匹配的块计分，摘要从命中段落开始；倒排索引按文档原地增量更新、缓存全部 LRU；默认每条只返回摘要，`detail=full` 才取全文；`knowledgeBackend=sqlite` 时可选 `mode=fts5` 走 SQLite FTS5 索引（预分词，支持中文双字）；
- **SQL 通道**：计数、分组、精确 id、最近 N 条等问题走只读 SQL；
- **检索方式**：面板可选「本地算法 / Embedding 语义 / Embedding + Rerank / 自动」四种模式，作用于知识库检索和上下文清理；知识库可单独覆盖。Knowledge RAG 索引只是知识库这一入口的实现，结果与 BM25 用 RRF 融合；长文档按块嵌入和重排；
- **知识库**：九类、来源、确认状态、冲突/更新闸门、完整 JSON 文档形状；
- **知识联想**：概念节点、`related_to` / `part_of` / `depends_on` / `causes` / `contradicts` / `supersedes` / `example_of` / `sibling_of` 关系；词面自动候选本地计算，embedding/LLM 候选通过 `aim_memory action=relate_discover` 显式触发，所有候选都不落盘，用户确认后才成为已确认关系；概念可删除，分类过滤应用图节点 ACL；

详见 [检索与 RAG](docs/search.md) 和 [知识库](docs/knowledge.md)。

评测分三层：规模压测看“多快”，[记忆召回基准](docs/recall-benchmark.md) 看“找不找得到”，[端到端答案基准](docs/answer-benchmark.md) 看“模型最后答不答对”。

---

## 数据、配置与安全

默认记忆目录是工作区下的 `.ai-for-memory/`；根目录是共享层，`sessions/s_*/` 是每个对话自己的六层准确性数据，用户层同时有根目录共享画像和 `sessions/s_*/user/` 单对话画像（其中带 `viewers` 的条目只对指定对话共享）。目录布局、配置表和远端同步见 [配置与数据目录](docs/configuration.md) 与 [网络同步](docs/network.md)。

安全边界、API Key 处理、跨对话开放和 DNS rebinding 防护见 [隐私与安全](docs/security.md)。常见问题见 [FAQ](docs/faq.md)。

**MCP 出口默认关闭**，需要时在面板「设置 → 集成 → MCP」打开；开启后才会在 `$DSH_HOME/ai-for-memory/mcp-token` 生成 token，所有 MCP 请求都必须带 `Authorization: Bearer`。它只绑定 DSH 的 loopback 监听器，但仍是一个独立于浏览器会话的本地 HTTP 入口——不用就保持关闭，不要为了省事默认开着。MCP 的 `aim_remember` 固定写共享层并标记 `source: mcp`，仍按模型自述处理。

---

## 版本与更新

当前版本 **0.9.5**。版本号规则：本地开发和未发布改动不改版本号；只有正式发布到 GitHub 时才更新 `package.json`、README 徽章与 tag/Release。

- 完整版本记录：[CHANGELOG.md](CHANGELOG.md)
- 本版发布说明：[0.9.5](docs/release-notes-v0.9.5.md)
- 升级与迁移：[安装与首次使用](docs/installation.md) · [配置与数据目录](docs/configuration.md#格式版本与迁移)
- 发布校验与签名：[发布校验](docs/release-verification.md)

---

## 开发与测试

插件运行时要求 **Node.js 22.15+**（`node:sqlite` 与 zstd 都在这个版本可用）。开发（lint）要求 Node 22.15+ / 24+，这是 ESLint 10 的下限。

测试数以 `npm test` 输出为准；依赖 `node:sqlite`、zstd 或平台符号链接/权限能力的用例按运行时能力跳过。CI 覆盖 Linux / Windows / macOS × Node 22 / 24。“全绿”指没有失败，不等于每个平台都跑满同样多的用例。

```bash
npm ci          # 安装 lint 依赖
npm test        # 单元测试
npm run e2e:network # 真实工具层/HTTP/WebDAV/双进程共享根验收
npm run bench:injection # 每轮实际注入量测量
npm run bench:citation # 引用信号在线路径读数（受控探针）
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
