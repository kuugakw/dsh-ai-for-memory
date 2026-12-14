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

### 重要度与 TTL

每条知识都有一个 0–1 的**重要度**，由可解释的信号合成（`lib/importance.js`）：用户确认（最强）、来源（user > authored > model）、证据条数、本对话的最近使用（7 天内全额、之后减半）、被改写次数（越常改写越不稳定）和长期未被确认的年龄。检索命中带 `importance` 与 `importance_factors`，面板和 TTL 用的是同一个数，不会各算一套。

`ttlDays`（默认 0，永久保留）打开后：

- 只有**模型自述**（`provenance: model`，即未确认、来源不可追溯的模型猜测）会写 `expires_at`；用户原话、确认过的事实和可追溯来源的事实都没有期限，确认动作还会清掉旧期限；
- 寿命按重要度缩放：重要度 0 时是配置值的一半，重要度 1 时是 1.5 倍；
- 到期的知识**仍然可检索**（排序乘 0.5），不会突然消失；
- `aim_memory_admin action=sweep` 默认只预演。真正移动还有两道闸：过期后要再等 `sweepGraceDays`（默认 7 天），单次最多移动 `sweepMax`（默认 50）篇，超过必须显式 `force=true`——填错 `ttlDays` 不会一条命令清空知识库；
- `apply=true` 把文件移进 `archive/knowledge-expired/` 并记一行 `knowledge/_expired.json`，**归档而不是删除**；`restore=true` 可以把它们移回主库（已存在的文件不覆盖）。

---
