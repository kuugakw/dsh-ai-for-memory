# 知识库

> 返回 [主 README](../README.md)。

## 知识库细节

### 分类

固定九类：

`project_facts`、`ui_facts`、`errors_fixes`、`decisions_reasoning`、`tools_apis`、`workflow_rules`、`external_sources`、`open_questions`、`incidents`。

旧分类名会自动映射到当前分类。

### 来源和确认状态

- `source`：`user`、`user-confirmed`、`web`、`reasoning`、`staging`、`archive`、`context`、`decision`、`incident`、`mcp`、`external-api`、`unknown`；
- `provenance`：
  - `authored`：显式导入 / 迁移且来源可追溯的已确认数据；
  - `user`：从上下文用户原话提炼；显式传 `provenance: user` 时也只信任 `source=context` / `user-confirmed`，其余来源（包括 `mcp`、`staging`）一律按 `model` 处理，避免模型自行声明成用户事实；
  - `model`：模型写入或提炼的内容，默认未确认；来源缺失或拼错统一变成 `unknown`，也归入这一档；
- `verified`：是否已经过用户确认。

工具写入的知识默认是模型自述；面板点「确认这条」后，`verified` 变为 `true`，正文、`doc_id` 和证据链都不变，但 `source` 会改为可追溯的 `user-confirmed`、`provenance` 改为 `user`，并写入独立的 `confirmed: true` 字段，否则来源缺失的文档每次读取都会被重新判回未确认，确认按钮看起来像没生效。即使工具调用时传 `source=user`，它也只是“模型转述用户的话”，不会自动获得 `verified`。`confirmed` 是人的明确表态，来源推断只能影响未确认文档的可信度，不能反过来否决它。

### 上下文提炼范围

`promote` 从上下文存档提炼用户原话时，保留两类：

- **规则**：`必须`、`不要`、`统一`、`以后` 等 durable rule；
- **明确事实**：第一人称/项目主语 + 判断句，例如“我的猫名字叫团子”“我们使用 PostgreSQL 16”“The project is called Foo”。

问题（`吗/怎么/多少/How many`）、命令（`请把…`）、代码块和模型自己的话不进入知识库；事实和规则都带 `source=context`、`provenance=user`、原文引用，仍受冲突闸门和确认流程约束。

### 拆分片段

超过 400 字符的段落会按逗号拆成子句。拆分产生的条目会在 `tags` 里带 `clause`，并从原句第一个逗号前的片段补一个主语前缀（例如「这个网关的超时，必须改成 120 秒」）；前缀只贴给**紧邻且本身没有主语短语**的下一个子句，不会广播给后面换了话题的子句；`confidence` 再降一档，避免无主语的「必须改成 120 秒」被当成独立事实。单个子句达到 400 字符上限时，先按原子句判长度：加前缀会超限就保留原子句，不整条丢弃；原子句仍超限则截断并带 `truncated` 标签/标记。面板会原样显示 `clause` 标签。

### 冲突与更新

- 相似度很高且数字、URL、开关都没变：合并为同一条，追加证据；
- 相似度很高但数字 / URL / 开关变了：视为更新，先询问；
- 开关类变化覆盖开启/关闭、打开/关闭、打开/关掉、保留/删除、内网/公网，以及「是正确的/是错误的」这类完整句式；裸「是/否」不参与匹配（它们会撞上就是、只是、总是、是否等语素）；
- 相似但不完全一样：返回冲突，先问用户；
- 同构句式（例如「服务 svcN 的 HTTP 超时是 X 秒」）彼此相似，第二句起会按「相近但不同」进入更新/冲突闸门；批量导入这类事实前先合并成一条，或按不同维度拆写，不要逐条灌入；
- `promote` 发现值变化时不入队、不覆盖已有正文：结果里列出待确认项，确认后用 `remember` + `confirm=true` 写入，传旧条目的 `doc_id` 会覆盖该条正文、旧正文记入 `changes`；
- `remember` 传入已有条目的 `doc_id` 表示“要改写这一条”：不带 `confirm` 返回更新确认，带 `confirm=true` 才覆盖正文；
- 被拦下的写入会记一条到 `knowledge/conflicts.jsonl`（只做审计，不是待处理队列）：面板「知识库」页和 `aim_memory status` 显示未确认冲突；确认覆盖后该条自动标为已确认。模型没转述时，用户仍能在这里看到；
- 事故跳过普通事实冲突闸门，但仍按未确认模型自述降权。

### 自定义 `doc_id` 与大小写

`doc_id` 默认由正文生成；显式传入时允许字母、数字、`_`、`-`。在 Windows 和默认 macOS 文件系统上，`Foo` 与 `foo` 会指向同一个文件名；写入时若普通文件名已被另一个大小写不同的 id 占用，后者会落到 `<safeStem>_<hash8(doc_id)>.json`，两篇文档、两行 SQLite 主键都保留，不会互相覆盖。

### 文档形状

知识是一条 JSON 文件，核心字段包括：

```json
{
  "doc_id": "k_921036f3",
  "text": "DSH 的压缩阈值默认是 0.8",
  "category": "tools_apis",
  "source": "web",
  "tags": ["compaction"],
  "confidence": 0.7,
  "provenance": "authored",
  "verified": true,
  "evidence": [{ "kind": "web", "ref": "web", "at": "..." }],
  "changes": [],
  "created_at": "...",
  "updated_at": "...",
  "revision": 1
}
```

普通使用不需要手改 JSON；它是给你审查和备份用的。

### 文件绑定与复核

写入知识时可传 `paths`（最多 8 个本地文件；`aim_memory action=remember/learn`）。相对路径在写入时按当前工作区解析，文档记录 `watch_paths`、每个文件的 `watch_state`（`mtimeMs` / `size`）和 `watch_checked_at`。之后每次检索或面板读取都会对比文件系统：

- 文件变化或缺失：检索结果带 `⚠ 关联文件已变化（待复核）`，面板知识卡片显示红色提醒；
- 仍然可读、可搜索、可导出，但**不进入记忆触发便条**，避免把过时约定自动当成当前事实；
- 旧文档没有 `watch_paths` 时行为不变；`ttlDays`/过期语义也不受影响；
- 用 `aim_memory action=revalidate doc_id=...` 可重新扫描并刷新复核时间；`remember` 传原 `doc_id` + `confirm=true` 也会在合并时刷新绑定，显式传 `paths: []` 清除绑定。

检测使用 mtime/size 作为低成本指纹，不读取全文哈希；保留原时间戳的等长改写可能漏检。文件绑定是提醒，不是自动裁决或回滚，旧结论是否仍成立仍需用户确认。

### 重要度与 TTL

每条知识都有一个 0–1 的**重要度**，由可解释的信号合成（`lib/importance.js`）：用户确认（最强）、来源（user > authored > model）、证据条数、本对话的最近使用（7 天内全额、之后减半）、被改写次数（越常改写越不稳定）和长期未被确认的年龄。检索命中带 `importance` 与 `importance_factors`，面板和 TTL 用的是同一个数，不会各算一套。

`ttlDays`（默认 0，永久保留）打开后：

- 只有**模型自述**（`provenance: model`，即未确认、来源不可追溯的模型猜测）会写 `expires_at`；用户原话、确认过的事实和可追溯来源的事实都没有期限，确认动作还会清掉旧期限；
- 寿命按重要度缩放：重要度 0 时是配置值的一半，重要度 1 时是 1.5 倍；
- 到期的知识**仍然可检索**（排序乘 0.5），不会突然消失；
- `aim_memory_admin action=sweep` 默认只预演。真正移动还有两道闸：过期后要再等 `sweepGraceDays`（默认 7 天），单次最多移动 `sweepMax`（默认 50）篇，超过必须显式 `force=true`——填错 `ttlDays` 不会一条命令清空知识库；
- `apply=true` 把文件移进 `archive/knowledge-expired/` 并记一行 `knowledge/_expired.json`，**归档而不是删除**；`restore=true` 可以把它们移回主库（已存在的文件不覆盖）。

### 知识联想：概念、关系与多跳

知识不是孤立卡片。一个记忆根的记忆层下有一张可审查的关系图，保存在
`knowledge/_graph.json`（JSON 是底座，随完整快照/知识导出一起备份；SQLite、RAG、索引都是派生视图，不包含这张图）。

**概念节点**是一类可复用的主题，例如「机电系统」「机械」「电气」：

```json
{
  "id": "c_…",
  "name": "机电系统",
  "aliases": ["机电"],
  "description": "",
  "created_at": "...",
  "updated_at": "..."
}
```

**关系**连接知识或概念，端点写作 `doc:<doc_id>` 或 `concept:<概念 id>`：

```json
{
  "relation_id": "r_…",
  "from": "concept:c_…",
  "to": "doc:k_…",
  "type": "part_of",
  "weight": 0.9,
  "evidence": ["机械属于机电系统"],
  "source": "manual",
  "verified": false,
  "created_at": "...",
  "updated_at": "..."
}
```

关系类型：

- `related_to`（弱相关，对称）
- `part_of`（组成）
- `depends_on`（依赖）
- `causes`（因果）
- `contradicts`（冲突，对称）
- `supersedes`（替换）
- `example_of`（示例）
- `sibling_of`（同属一个概念/同级，对称）

`weight` 只用于排序；它不是事实置信度。`verified` 默认 `false`：模型工具、MCP 和自动候选写出的关系待确认；面板里由用户手动添加的关系视为用户确认，自动候选确认后也转为已确认。自动关联本身不会写回图谱。

**写入与查看**

```text
aim_memory action=concept name=机械 aliases=[机构]
aim_memory action=concept name=机电系统 aliases=[机电]
aim_memory action=relate from=concept:机械 to=concept:机电系统 relation=part_of weight=0.9
aim_memory action=relate from=doc:k_motor to=concept:机械 relation=related_to
aim_memory action=relate from=doc:k_motor to=doc:k_drive relation=related_to evidence=[同属机电系统]
aim_memory action=concept_delete concept_id=c_xxx
aim_memory action=relate_discover method=lexical|embedding|llm
aim_related doc_id=k_motor depth=2
aim_search query=机械 related=true
```

知识库页面提供「知识联想与关系」：按词面/embedding/LLM 发现候选、手动添加、确认/取消确认、删除关系、删除概念、查看概念列表，以及按 `doc_id` 或 `concept:名称` 做一次联想。词面发现只基于**共同标签、共同词面和相同出处**；`embedding` / `llm` 会显式调用已配置的外部模型并发送本次范围内的知识文本，可能产生错误候选；三种方式都只返回候选，不会自动落盘，确认后才写入并标为已确认，用户手动添加的关系直接标为已确认。`aim_related` 的自动关联（`include_auto` 默认 true）是在读取时临时计算的，不改变图谱。

**多跳与边界**

- `depth` 默认 3：例如 `知识 k_motor → 概念 机械 → 概念 电气 → 知识 k_drive`；`depth=1` 只看直接邻居，`depth=4` 可穿过共同父概念（`机械 → 机电系统 → 电气`），边权重按 0.6 衰减；
- 遍历同时沿出边和入边，输出 `via` 关系路径、方向、权重、来源和确认状态，方便解释“为什么带出这条”；
- 自动关联只用于发现/展示，不会把未确认知识升级，也不会替代 `verified`、冲突闸门或证据链；
- 永久删除一篇知识时，同一把知识写锁下清理它的边，避免留下悬挂关系；TTL 归档只移动正文、**保留关系图**，这样 `restore` 后原来的关系仍然可用（遍历会跳过当前不在主库的文档）；概念节点在删除知识后保留（方便后续复用）；删除概念用 `concept_delete`（或面板概念列表的删除按钮），会移除该概念及所有关联边，但保留知识正文；
- 跨对话/共享的图跟随文档所在 store，`aim_related` 只遍历当前调用者有权读取的 store；外部 API 的分类范围 token 可以使用 `/v1/related`，但工具强制带上该分类，图在读取前应用分类节点读过滤（ACL）：只允许该分类的文档、直接连到这些文档或命中其标签的概念，以及两端都在允许集合内的关系；跨分类节点和关系在遍历前被过滤。**这是读路径过滤，不是写授权边界**：概念/关系的增删改按 id/name 操作，由本地面板或主令牌权限保护，外部 API 不暴露图谱写删；
- 路径展开有跳数、结果条数和候选数量上限；自动候选不会把所有共现词都变成关系。

---
