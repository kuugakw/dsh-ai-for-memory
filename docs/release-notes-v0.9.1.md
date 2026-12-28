# 0.9.1 — DSH 0.4 适配、检索噪声控制与范围修正

**状态**：正式发布；从 `0.9.0` 升级。  
**日期**：2026-12-28

0.9.1 主要是兼容性与实际使用体验的修复：兼容 DSH `0.4.0-rc.1` 的 workspace v3 存储，补齐只读共享对话、全部对话聚合和功能门禁的边界；本地检索加入词面覆盖检查，减少“没找到却像找到了”的噪声结果。本次没有记忆存储 schema 迁移，现有记忆根可直接升级。

## 先看这里

### 用户可见变化

- **DSH 0.4 适配**：面板、scopes 和 `aim_repair doctor` 优先通过 `workspaceRegistry` 解析会话所属工作区，支持 DSH 0.4 的 workspace v3 目录结构；服务不可用时回退读取 `workspace.json`，并兼容旧版 `path` 和会话目录。真实安装冒烟固定到 `@deepseek-ai/dsh@0.4.0-rc.1`。
- **只读共享对话的边界更清楚**：共享给当前对话但不可写的会话会标记归属状态、禁用主要写操作，并在处理器层拒绝验证、删除、关系、上下文恢复和改名等写入；全部对话视图基于全部可见会话聚合，不再把共享范围误当成当前对话。
- **检索噪声控制**：本地 `aim_search` 在纯本地路径会按查询内容词覆盖度处理结果——有强命中时裁掉覆盖不足 20% 的近零噪声尾部，20%–35% 的候选标“词面弱相关”；没有强命中时不返回低置信候选，而是明确提示“词面相关性偏低”。显式 Rerank、模型改写、上下文补全和带硬过滤的查询不裁剪，只标注弱相关；弱命中不记入使用权重。
- **冲突提示覆盖本地路径**：未启用 RAG 时，本地检索也会把“默认开启/关闭、需要/不需要令牌、唯一性、绑定地址”等相反候选标为极性/语义冲突，并提示 top-1 不是事实裁决；不改变排序。
- **上下文与工具修正**：SQL 路径补充待确认提示、related 联想、引用账本和使用记账，并遵守显式 `top_k`；显式 `mode=bm25/vector/hybrid/fts5` 跳过 RAG；`aim_context restore` 截断在轮次中间时提示 `before=该轮 + 1`，避免恢复时丢掉前半轮；`aim_context` 新任务约束只提取当前及以后轮次。
- **轮末与后台维护**：自动同步改用记忆根而不是会话 store 目录；轮末注入的 token 归入结束轮次并合并采样；导入知识后的本地 RAG 刷新补齐单范围/全部对话和 `aim_memory_admin action=import`。
- **GGUF 预检**：按 ggml 类型表验证首维块对齐、张量数量与偏移，拒绝截断和越界，避免只检查起始偏移而接受损坏模型。

### 是否需要操作

通常不需要恢复语料或修改既有记忆。建议升级前照常备份记忆目录（默认 `<workspace>/.ai-for-memory`），然后执行：

```bash
dsh plugin --profile <profile> add dsh-ai-for-memory@0.9.1
```

升级后重启 DSH 并刷新面板即可。如果在 DSH 0.4 上使用 workspace v3，0.9.1 会通过 `workspaceRegistry` 解析工作区；如果从旧版本升级并遇到 workspace 解析问题，请确认 DSH 版本与插件版本同时更新。

### 回滚

本次没有记忆存储 schema 迁移，数据格式保持 `schema_version: 2`，回滚插件本身不需要恢复语料。但 0.9.0 不包含 DSH 0.4 workspace v3 的服务优先解析：如果在 DSH `0.4.0-rc.1` 上回滚到 0.9.0，面板和 doctor 的工作区归属可能退化，请同时回退 DSH 或保留 0.9.1。

以下是实现与排查所需的细节。

## DSH 0.4 与范围

- `lib/dsh-workspace.js` 与 `lib/scopes.js` 优先使用 DSH 的 `workspaceRegistry` 服务解析会话工作区，兼容 workspace v3 的 `resources` / 环境目录和旧版 `workspace.path`；服务不可用时才读取默认 `workspace.json`。`session-doctor.js` 的缺日志条目清理优先调用服务工作区的 `detachSession`。
- `/state` 增加 `selectedSession.owned` 与每条记录的 `session_owned`；只读共享会话不能通过验证、删除、关系、上下文恢复或改名等写入口修改；全部对话视图的统计、待办、指标和列表只基于全部可见会话，选择器保持有界行数。
- `aim_memory` core schema 补齐 `name` / `limit` / `min_score` 并压缩描述；`aim_search` / `aim_memory_admin` 关闭时分别禁用直接路由 `/search/hits` 与 `/rag/index`；`aim_context` 关闭时不再记录 handoff 或首步锚点；`aim_memory` 关闭时轮末不生成 digest；`aim_search` 关闭时不调度自动 RAG 刷新。

## 检索与调用链

- 本地检索结果逐条评估查询内容词（去掉问句虚词后的多字词/英文词）覆盖度。纯本地且没有显式增强/硬过滤时，强命中存在则裁剪 <20% 尾部，20%–35% 保留并标记弱相关；无强命中时返回低置信提示而不返回候选。显式 Rerank、模型改写、上下文补全仍保留低词面重合候选并标注；弱命中跳过 `_usage` 使用权重记账。
- 本地 BM25/vector/hybrid/FTS5 与 RAG 路径共用极性/claim 冲突检查：top-5 出现已验证但相反的默认状态/令牌/唯一性/绑定地址断言时，结果带 `polarity_conflicts` / `claim_conflicts` 和“top-1 不是事实裁决”的提示；不改变排序。
- SQL/hybrid 路径不再提前返回而丢失待确认提示、related 联想、引用账本和使用记账，遵守显式 `top_k`（含“最近 N 条”）；显式 `mode=bm25/vector/hybrid/fts5` 跳过 RAG。`aim_ask` 普通 chat 不再清空记忆引用账本；`aim_search` 默认本地路径给出的弱命中不污染使用权重。
- `aim_context restore` 截断落在某一轮中间时，分页提示指向 `before=该轮 + 1` 以重取整轮；`aim_context` 新任务约束只提取当前及以后轮次，即使真实 `user/message` 不带 `turn` 字段。

## 上下文、后台与 GGUF

- 自动同步改用记忆根而不是会话 store 目录；轮末自动清理注入的 token 归入结束轮次并合并到同一采样；触发便条的即时采样时序保持。
- 导入知识后的单范围/全部对话与 `aim_memory_admin action=import` 都会触发本地 RAG 刷新，避免新写入知识等待手动重建索引。
- GGUF 预检检查 v2/v3 魔数、元数据、字符串/数组/张量数量与维度、张量偏移与重复/路径样式名称，拒绝截断和越界；不支持的量化类型直接拒绝，避免只检查起始偏移而接受损坏文件。

## 验证

- `npm run check`：通过。
- `npm test`：1160 项，1153 通过、7 跳过、0 失败。
- `npm run coverage`：全局行 96.17% / 函数 95.28% / 分支 85.37%，逐文件地板全部通过。
- 回归覆盖 workspace v3、工具 schema、待确认范围、只读/聚合状态、功能门禁、SQL/RAG/ask、分页、约束归属、轮末注入指标、检索噪声控制、GGUF 边界和导入流程。
