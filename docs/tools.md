# 工具参考

> 返回 [主 README](../README.md)。

## 十一个工具

> 默认（`toolsMode: 'core'`）注册 `aim_memory`、`aim_search`、`aim_context`、`aim_user` 四个；`aim_related`、`aim_skill`、`aim_decide`、`aim_memory_admin`（快照/恢复/列表/导出/索引/清理/诊断）、`aim_api`、`aim_ask`、`aim_repair` 属于进阶/管理/出网/修复工具，改成 `toolsMode: 'full'` 或 `enabledTools` 显式包含才注册。常规工具活动由自动决策记录写入，不需要模型手动调用 `aim_decide`；它只保留为按需的书面审查。`aim_search related=true` 可直接附带关联，不需要单独的 `aim_related`；`aim_skill` 是可选的本地技能库，DSH 原生技能仍走 DSH 自己的技能入口。`enabledTools` 只控制**模型可见性**（`null`=默认；`[]`=不发给模型；也可在 core 下单独开启 full 工具）；`disabledFeatures` 控制**整体停用**（不发给模型、拒绝面板/MCP/外部调用、停止对应的自动行为，已有数据保留）。面板「设置 → 功能与工具」每个工具都有「模型」和「整体」两个开关。schema 每个请求都随附；core 约 7.6k 字符（加入工具关联层前约 5k）。`aim_memory` 与 `aim_memory_admin` 共用一个执行器；面板和脚本按 action 选择对应工具（`snapshot/restore/promote/...` 管理动作走 `aim_memory_admin`，schema 会拒绝走错工具的调用）。

> 工具的 `description`/参数说明只保留触发条件和关键约束；完整操作手册在本页。它们会随每轮请求进入上下文，所以不要把本页内容复制回 schema。`test/tools.test.mjs` 用一个总字符预算和单工具预算锁住体积。

### `aim_memory`：记忆写入口

最常用的工具，负责写入、归档和查看状态。

| action | 主要参数 | 作用 |
|---|---|---|
| `stage` | `content`；可选 `kind`、`source`、`risk`、`verify` | 追加一条过程记录，并同步写入归档分类（status 显示「已同步归档」） |
| `archive` | 可选 `category` | 幂等回填 / 重新分类；已归档的记录只会补缺失的标签 |
| `remember` | `text`；可选分类、标签、URL、置信度、`user_stated`、`paths[]` | 写入一条知识；`user_stated=true` 时必须匹配当前用户消息，才记为已确认；`paths` 为可选的本地文件绑定 |
| `learn` | `items`（可逐条带 `user_stated`、`paths[]`） | 批量写入知识，最多 100 条 |
| `incident` | `title` 等 | 记录一次事故，归入 `incidents` |
| `status` | — | 查看各层统计和运行状态 |
| `diagnose` | — | 存储异常自诊断：根目录、权限、空间、不可读项和 JSON 层解析；只读 |
| `revalidate` | `doc_id` | 重新扫描该条绑定文件的 mtime/size，刷新复核时间；不改写正文和修订号 |
| `relate` | `from`、`to`、`relation`；可选 `weight`、`evidence` | 创建/更新一条概念或知识之间的关系；端点用 `doc_id` 或 `concept:名称`，`concept:` 不存在时自动创建概念；模型写入默认待确认 |
| `unrelate` | `relation_id` | 删除一条关系 |
| `concept` | `name`；可选 `aliases`、`description`、`concept_id` | 创建/更新概念节点（别名用于“机械/机构”这类同义入口） |
| `concept_delete` | `concept_id` 或 `name` | 删除概念节点及所有与它相连的关系边；知识正文保留 |
| `relate_discover` | 可选 `method`（`lexical` 默认 / `embedding` / `llm`）、`category`；面板/HTTP 路由还可传 `limit`、`min_score` | 只返回候选关系，不写入图谱；`embedding`/`llm` 显式调用已配置外部模型并发送本次范围内的知识文本 |

`remember` / `learn` 默认自动核对当前真实用户消息：原文命中直接确认；带“记住/约定/必须”等意图的改写需要更高 token 重合。通过后写入 `user-confirmed` 来源、`verified=true` 和用户消息引用。`user_stated=true` 可强制走核对，`user_stated=false` 可强制按模型自述写入。自动或显式核对失败时仍按模型自述降权写入，并在显式要求核对时说明原因。模型不能只靠填写布尔值把自己的推断变成用户事实。

`paths[]` 最多 8 个文件，相对路径按当前工作区解析并保存为绝对路径；显式传空数组清除绑定。文件变化或缺失时，该条仍可检索，但会带 `⚠ 关联文件已变化（待复核）`，不会自动进入记忆触发便条；面板知识卡片显示同一提醒。重新核对后执行 `revalidate`（或 `remember` 传原 `doc_id` + `confirm=true`）刷新指纹；文件变化并不等于事实一定错误，是否改写正文仍由用户决定。

### `aim_user`：用户层（第七层，面向 AI）

给模型看的用户画像：偏好、表达风格、习惯、禁忌、环境、目标、背景。它是第七层、面向 AI，不参与知识检索和六层准确性统计，只用于调整回答方式。存储仍分两半：共享 `user/profile.json`（全部对话可见）与本对话 `sessions/s_*/user/profile.json`（默认只影响当前对话）；但每条可以设置可见范围：仅本对话（`session`）、共享全部对话（`shared`），或对本对话和 `viewers` 列出的特定对话开放（`viewers`）。**默认属于 core 工具集**（可用 `enabledTools` 关闭）；`userProfileInject: true` 只控制自动注入：每个对话在新用户消息的第一步注入一次「用户画像 · 仅作参考」（本对话 + 其他对话共享给本对话的条目 + 共享画像；画像或共享范围变化、清理后会再注入；受 `userProfileInjectChars` 控制），用户当前的要求始终优先。

| action | 主要参数 | 作用 |
|---|---|---|
| `show` | 可选 `scope`（`session` / `shared` / `viewers`） | 列出当前对话可见条目（含 id、类别、置信度、是否用户确认），并标出「本对话 / 共享 / 指定共享」；不传 `scope` 看全部，传 `session` 看本对话自己的条目（含指定共享），`viewers` 看所有指定共享条目（含其他对话共享给本对话的只读条目） |
| `remember` | `entries[]`：每条 `{text, category?, confidence?, user_stated?}`；可选 `scope`、`viewers[]` | 写入或合并（同一句话按规范化文本去重；`user_stated=true` 需匹配当前用户消息才记为已确认，否则仍是模型推断）；省略 `scope` 时用 `userProfileDefaultScope` 配置（默认 `session`）；`session` 只写本对话，`shared` 写共享，`viewers` + `viewers[]` 只对本对话和指定对话开放（会话 id 或 key，最多 50 个） |
| `update` | `doc_id`；可选 `text`、`category`、`confidence` | 纠正措辞；不改变确认状态；按 id 自动定位自己的条目（共享或本对话；其他对话共享给本对话的只读条目不在此列） |
| `forget` | `doc_id` | 删除条目（需要 `capabilityForget`）；按 id 自动定位自己的条目（其他对话共享给本对话的只读条目不可删除） |

未通过来源核对的条目标注为「模型推断（未确认）」，注入与 `show` 都会带上标记，不会被当成事实。**转正/修正入口在知识库**：黄标知识条目可「确认这条」；推断错但有用时先「改正」再「保存并确认」（`POST /knowledge/edit`，保留 `doc_id` 与证据链）。

写入原则：一句一条、≤300 字；只记稳定偏好，不推断性格，不写密钥（写入时统一脱敏）。来源默认自动核对当前用户消息；`user_stated=true/false` 可显式覆盖。通过后该条记为已确认，否则仍标记为模型推断。`userProfileInject` 默认关闭：即使写入成功，条目也不会自动进入上下文，工具结果会提示这一点。

### `aim_skill`：可选的按需技能库（默认 full）

技能是带 `SKILL.md` 的目录（frontmatter 里至少 `name`、`description`，正文是步骤/参考）。它是可选工具：默认不进 core；DSH 原生技能仍走 DSH 自己的技能入口，需要本插件的外部技能根/导入功能时再设 `toolsMode: 'full'` 或 `enabledTools: ['aim_skill']`。**默认不把任何技能正文注入上下文**，且面板关闭的技能不会出现在 `search`/`list`/`read`：`search` 只返回「名字 — 一句话描述」（超过 200 字截断），需要时才 `read` 指定技能。内容和记忆数据分开存：托管目录是 `<记忆根>/skills/<name>/`；`config.skillDirs`（数组，绝对路径或相对工作区）可以挂额外的只读技能根——例如把已装插件的 `skills/` 目录挂进来检索，而不必复制。同名技能以托管目录优先。

| action | 主要参数 | 作用 |
|---|---|---|
| `search` | `query` | 按任务描述匹配技能名、描述、章节标题与正文，返回前 5 个目录行（不含正文） |
| `read` | `name` | 读一份完整说明（受 `skillMaxChars` 限制，超出标注截断并给出文件路径），同时列出可再读取的资源文件 |
| `list` | — | 列出全部技能（最多 50 个） |
| `import` | `source`；可选 `name` | 把本地技能目录（或单个 `SKILL.md`）复制进托管目录；校验 frontmatter、技能名、文件数与体积，拒绝符号链接；同名默认拒绝，先 `remove` 再导入 |
| `remove` | `name`、`force` | 删除托管目录里的技能；外部只读目录不会被删；需要 `capabilityForget` 且 `force=true` |

技能正文来自本地文件，读取后才成为任务说明；来自外部只读目录的技能会在结果里标注来源，按其中步骤执行前先核对适用条件。

### `aim_memory_admin`：记忆管理动作（默认 `toolsMode: 'full'`，或 `enabledTools` 显式包含）

| action | 主要参数 | 作用 |
|---|---|---|
| `snapshot` | `name`；可选 `state` | 保存状态快照 |
| `restore` | `snapshot_id` | 恢复快照；接受 id、名称或唯一前缀 |
| `restorepoints` | 可选 `limit` | 统一列出快照 + 上下文归档，按时间倒序；恢复仍走各自的 restore |
| `list` | — | 列出快照 |
| `promote` | `dry_run`、`limit` | 从过程记录 / 归档 / 上下文 / 决策提炼知识 |
| `forget` | `doc_id` | 删除一条知识；接受精确 id 或唯一前缀 |
| `index` | — | 为当前范围建立 / 更新 RAG 索引 |
| `export` | `types`、`format`、`dest` | 导出知识库、SQL 镜像或 RAG 索引 |
| `import` | `file`；可选 `strategy`（`skip` / `overwrite`）、`apply`、`dry_run` | 导入完整快照 JSON（本机路径）；默认预演，`apply=true` 才写入；需要删除权限，写入前备份，失败回滚目标存储；写入知识后按现有本地索引触发 RAG 刷新 |
| `sweep` | 可选 `apply`、`force`、`restore` | 列出已过期知识（默认预演，且只列超过宽限期的）；`apply=true` 移入 `archive/knowledge-expired/`（超过 `sweepMax` 需 `force=true`），`restore=true` 移回主库，正文不删除 |
| `diagnose` | — | 存储异常自诊断：根目录、权限、空间、不可读项与 JSON 层解析；只读 |

`repair` / `compact` 的 `session` 可以给会话 id（`session-<uuid>`、裸 uuid 或唯一前缀），也可以给 **DSH sessions 目录内**日志的绝对路径；目录外路径一律拒绝，符号链接也不允许把它带出 sessions 目录。这样 `aim_repair` 只读它该读的那批文件，不会变成任意 `.zstd` 的读取器。

`export` 的 `dest` 是模型可控参数，因此被限制为**相对 `<记忆目录>/exports/` 的路径**：绝对路径、盘符和 `..` 一律拒绝，写盘前还会校验一次符号链接，导出内容不会落到记忆目录之外（避免被网页注入的模型把知识库原文写到 `~/.bashrc`、项目清单等任意位置）。

写入范围：

- `scope=session`（默认）：写当前对话；
- `scope=shared`：写共享层，所有对话可读。

#### 写知识时会发生什么

- `text` 必填，一条一句结论，单条最多约 2000 字符；
- 不写 `category` 时默认 `project_facts`；带 `url` 时默认归到 `external_sources`；
- `doc_id` 默认由正文生成；传已有条目的 `doc_id` 表示“要改写这一条”：不带 `confirm` 返回更新确认，带 `confirm=true` 覆盖正文并保留 `changes` 审计；
- 与已有知识相近但不同，会返回 `needs_confirm`，先问用户；
- 被拦下的写入会记一条到 `knowledge/conflicts.jsonl`（只做审计，不会自动应用）；`status` 显示未确认冲突数，面板「知识库」页也能看到，模型忘了转述时用户仍可发现；确认覆盖后该条自动标为已确认；
- 数字、URL、开关发生变化，会当成“更新”而不是普通重复；
- 更新会保留 `changes` 审计，不会悄悄覆盖旧内容。

#### `promote` 是什么

`promote` 会从过程记录、分类归档、上下文存档和决策记录里提炼知识：

- 只自动提炼 `verify=pass` 的过程记录和归档；
- 上下文只提炼用户原话：规则（`必须/不要/统一` 等）和明确的自述/项目事实（“我的…叫…”“我们使用…”“The project is…”）；问题、命令、代码块不收；
- 决策提炼“决策 + 理由”；
- 提炼不会覆盖已有正文；发现值变化时只在结果里列出并进入待确认队列，不自动改写；确认后用 `remember` + `confirm=true`（传旧条目 `doc_id`）覆盖；
- 提炼台账会记住处理过的条目，不重复挖；旧台账版本失效时整体重扫；
- `dry_run=true` 只预览，不写盘。

#### 事故记录 `incident`

`incident` 用于记录文件损坏、数据丢失、严重误操作等事件，单独归入 `incidents`。

- `title` 必填；
- 可选 `what_happened`、`impact`、`cause`、`fix`、`prevention`、`severity`、`status`、`occurred_at`；
- 会生成一条紧凑的单行摘要，不会把六行模板塞进知识库；
- 默认 `provenance: model`、`verified: false`、置信度 `0.55`；
- 事故跳过普通事实冲突闸门，但仍会在检索时降权并显示黄标，确认后才转正。

#### 导出

`export` 支持三种类型：

- `knowledge`：JSON（无损）或 Markdown（按分类、便于阅读）；
- `sql`：完整 SQLite 数据库；
- `rag`：当前 RAG 索引的合并副本。

JSON 导出保留 `provenance`、`verified`、`changes`、`confidence`、`evidence` 等完整字段；Markdown 会显示确认状态和 provenance；SQL 导出表也包含这些列。备份或迁移后，确认状态和黄标信息不会丢。

### `aim_context`：上下文保存、清理和恢复

| action | 作用 |
|---|---|
| `save` | 保存当前已完成的轮次 |
| `clear` | 按话题相似度清理，默认在下一次模型请求前执行 |
| `restore` | 把存档重新注入当前会话 |
| `search` | 检索上下文存档和过程记录原文，返回 `context_id` / 轮次 |
| `index` | 建立/更新历史上下文语义索引（`scope=session` 或 `shared`，`force=true` 全量重建）；外部 Embedding 必须显式调用 |
| `list` | 列出上下文存档 |
| `status` | 查看清理策略、上下文占用和最近状态 |
| `sessions` | 列出所有对话及其记忆规模 |
| `prune` | 清理空壳存档：无轮次、无正文、且只有插件清理提示的存档；默认只预览，`confirm=true` 才删除，并需要 `capabilityForget=true`。含步骤事件的存档会保留 |
| `workstate` | 写入当前任务的结构化工作集 `{files?, commands?, todos?, pending?, constraints?}`；数组替换对应字段，省略的字段和 pin 保留。清理时会自动用最近事件刷新（`todos` 取最新 `todo_write` 的未完成项），写入续接包，并把当时的快照存进上下文存档 |
| `pin` | 钉住一段关键内容（`text`，可选 `turn`），之后每次续接包都会带上，直到 `unpin` 或新任务清空 |
| `unpin` | 按 `pin_id` 或 `text` 取消 pin |

`prune` 只处理没有可恢复内容的空壳；步骤级清理留下的 `0 轮` 存档如果含工具调用，`list` 会显示
“0 轮（含 N 个步骤）”，不会被误删。

`search` 是原文层的召回入口：它不把存档变成知识，也不代替 `aim_search`。典型链路是
`aim_context search query=...` 找到 `context_id` 和轮次，再 `aim_context restore context_id=...`
把相关存档按预算注入；也可以直接引用命中片段回答。检索/列表默认本对话；`restore` 默认按 id 查本对话及已授权对话，`scope=shared` 只查共享层；`scope=all/shared` 仍只遍历已授权对话。过程记录按 `staging/` 原文检索，`archive/` 是它的派生视图，不重复索引。
`hybrid` 检索模式下，原文 BM25 前 24 条会交给已配置的 Rerank 模型（含本地 llama.cpp）重排；
主模型分数退化时会尝试同机另一个 ready 的 Rerank 引擎，再退回 BM25。`detail=count` 不返回片段，
只返回匹配条数、上下文存档数和过程记录数；计数覆盖可检索的最新 4000 条轮次/过程记录，适合
“这件事我们聊过几次”这类问题，不等于全量历史总数。

「上下文检索方式」为 Embedding / Embedding + Rerank 时，`search` 会先查独立的 `context-rag/`
语义索引；索引缺失、模型不可用或条目过期时按存储回退词面 BM25，并在结果里说明原因。本机
Embedding 首次语义检索会后台建立索引；外部 Embedding 不自动上传历史，需先执行
`aim_context action=index`（或面板「历史上下文语义索引」）显式建立。`detail=count` 仍是词面计数。

特点：

- 最近 `keepRecentTurns` 轮始终保留，当前轮最近 `keepRecentSteps` 步也始终保留；
- 旧轮次按话题相似度选择，低相似度才清出；
- 清理前先完整存档，`restore` 可以调回；
- 恢复不会整份塞回去，按 `restoreMaxChars` 从尾部取最近的轮次/事件段；截断时说明里会点名最前面那轮，并给出 `before=<轮次>`，用它再 `restore` 一次即可往前翻页。整轮保留时同一轮不会重复注入；若预算截在某一轮中间，提示会自动加一，重新取该轮全文，宁可重叠边界轮也不丢失前段；
- 存档会附带存档时刻的工作集（`work_state`：已改文件/命令/待办/待处理/约束/pin）。`restore` 的最新页在当前预算内优先恢复它（最多占 40%），标注「存档时，非当前工作集」；用 `before` 往前翻页时不重复，旧存档没有该字段时行为不变；
- 恢复按步骤附带存档里的 `reasoning` 摘录（`restoreReasoningChars`，默认 2000 字符、最新步骤优先、每步 ≤200 字符），逐条标「存档推理，非当前推理」——那是当时的“为什么”，不是当前推理；
- 恢复内容作为一条带通知标记的 `user/message` 注入（`role: 'user'`、`source.kind = ai-for-memory`、`source.form = notice`），下一步生效，不是新的用户请求；
- `clear` 登记后在下一次模型请求前执行，不会等到轮末；
- 当轮正在进行时，本轮的上下文不会被清掉。

### `aim_search`：跨对话检索

| 参数 | 说明 |
|---|---|
| `query` | 检索词或自然语言问题，必填 |
| `scope` | `all`（默认）/ `session` / `shared`；`all` 默认包含共享层 |
| `include_shared` | `scope=all` 时是否包含共享层，默认 `true`；显式 `false` 才排除 |
| `max_sources` | 一次跨对话检索最多扇出的可读对话数，默认 `200`；`0` 表示不限；共享层不计入预算，超限时结果会说明跳过的对话数 |
| `route` | `auto`（默认）/ `sql` / `vector` / `hybrid` |
| `mode` | `bm25`（默认）叠加追问时间序通道 / `vector`（纯语义）/ `hybrid`（+哈希向量）/ `fts5`（SQLite FTS5，需 `knowledgeBackend=sqlite`）；省略且 RAG 可用时按配置走 RAG；显式传任何一个 mode 只走对应本地通道，即使 RAG 已启用也不调用 RAG；`recencyWeight=0` 可关掉时间序 |
| `category` | 只搜某个分类 |
| `top_k` | 返回条数，默认 5，最大 50；显式传值时也会截断 SQL 列表（包括明确写出的“最近 N 条”），未显式传时 SQL 最近列表默认 10 条、其他列表默认 20 条 |
| `detail` | `summary`（默认，查询附近摘要 + 全文长度）/ `full`（完整正文） |
| `related` | 是否在命中后附带相关知识联想，默认 `false`；联想只追加在结果末尾，不改变主排序 |

它会自动选择通道：

- 问“多少条、按分类/来源/标签统计、某个 `k_...` id” → SQL；
- 问“怎么做、为什么、相关背景” → 本地检索或 RAG；
- 两者兼有 → hybrid；
- SQL 翻译不了 → 回退向量；
- 向量没有命中 → 用 SQL 兜底；
- 知识库没有命中 → 自动检索一次 `contexts/` 和 `staging/` 原文，返回 `context_id` / 轮次 / 片段；需要完整轮次再走 `aim_context restore`。这条兜底只在知识为空时触发，不会把原文混进知识排序；带 `category` 过滤时不触发，因为原文没有知识分类。

检索结果和触发便条里的每条记忆都显示本次序号和两个稳定引用：短句柄 `c_xxxxxx` 与完整 `doc_id`。**回答引用时写 `[c_xxxxxx]` 或 `[doc_id]`**，两者都跨检索稳定；短句柄由 `doc_id` 确定性生成，重载后也不变。`[n]` 只是本次结果从 1 开始的临时序号，下一次检索会重新编号，不能用作跨结果引用。模型下一条 assistant 消息里出现的稳定句柄或完整 `doc_id` 才会作为**真实引用信号**写入本对话的 `_usage.json`。这和“检索返回/注入到上下文”不同：只有回答真的引用到，才额外记一次使用；未引用的返回仍按原有检索使用记账，不会因为注入本身再次加权。`aim_ask action=chat` 的 `[n]` 来源引用使用独立命名空间，不会误记成记忆引用。

如果本次可见范围里存在待确认知识，结果末尾会自动附带“待确认知识：N 条”，并提示在面板处理；SQL/hybrid 路径也同样附带。模型不需要额外调用一次队列查询。写入、提炼和上下文续接包也带同样的数量提示。面板在共享层或全部对话范围审核时，每条待确认行都携带自己的 `session_scope` / `session_key`，不会误用当前选中的对话。

真实 Embedding/Rerank 模式下，知识检索默认仍把语义通道与本地 BM25 做 RRF。配置 `ragFusion=dense` 时只按语义通道排序（含使用/确认/置信度先验），输出为「Dense 语义排序」且不再显示 `RAG#/BM25#`，可避免词面通道稀释同义改写；代价是词面精确命中可能让位，所以默认仍为 `rrf`。本机 llama.cpp Embedding 引擎已就绪但知识索引缺失时，首次语义检索会在后台自动建立/重建本机索引（外部端点仍需显式 `aim_memory_admin action=index`，不会自动上传），本次先回退词面检索。

引用信号单独的曝光/引用计数、公开读数和边界见 [引用率](citation-rate.md)。

检索反馈闭环：`aim_search ({ feedback: 'helpful' | 'unhelpful' | 'clear', doc_id: 'k_...', scope?: 'session' | 'shared' })` 可以显式评价一条知识，不需要 `query`。`scope=all` 时的反馈作用于当前对话自有文档；共享层文档用 `scope=shared`，跨对话文档请到所属对话反馈。`helpful` / `unhelpful` 分别累计，净反馈以最多 ±20% 的乘数作用在该文档所属检索通道内（local BM25、BM25/vector/hybrid 与 RAG 通道都生效），不修改知识正文、证据或确认状态，也不写入最近使用的 `count` / `at`；`clear` 只清除反馈计数，保留普通使用记录。

混合检索里有三条通道：BM25、哈希向量、时间序。时间序**只对追问句生效**（`刚才说的…`），普通查询锁 0、不付时间税；最近 72 小时按 `updated_at` 与 `_usage.json` **首次**使用时间中较新的一个排名（重复读取不刷新自身时间）。结果带 `bm25_rank` / `vector_rank` / `recency_rank` / `recency_at`，追问句还可能带回与查询零共同词、但刚写下或刚被使用的文档（`recency_only=true`）。`recencyWeight` 默认 0.35：它和 BM25 同处 `1/(10+rank)` 尺度，在追问路径约等于 21 个 BM25 名次；普通查询不调用这条通道。

SQL 通道的边界（都是确定性规则，不是模型猜的）：

| 说法 | 走法 |
|---|---|
| `按标签统计` / `各标签数量` / `标签分布` / `标签占比` / `按标签排行` | `GROUP BY` 标签（`json_each`），不是把“统计”“数量”当成标签名 |
| `标签有哪些` / `有哪些标签` / `标签是什么` / `分类有哪些` | 同样按维度分组（列出取值），不再被当成标签名或落到向量 |
| `错误修复里包含哪些标签` / `错误修复包括哪些标签` / `包含哪几个标签` | 动词在维度词前面也按维度分组（三种语序统一），带分类时只统计该分类 |
| `标签分别有哪些` / `标签主要有哪些` | 同样分组；维度词与「有」之间的副词（分别/主要/一般/通常/大致/大约）不会被当成标签名 |
| `最新记录` / `最新的知识` / `最近记录` | 最近列表（默认 10 条）；`最新的5条`、`最新5条` 取 5 条 |
| `按标签 X 统计` / `标签 X 有多少条` | 按标签 X **精确匹配**后计数（`json_each` 成员判断，不再用 `LIKE '%X%'`，所以 `端口冲突` 不会命中 `端口冲突修复`）；`X` 不会被贪婪吞掉后半句（`标签数量是多少`、`标签为 X 的有几条` 都能正确切出名字） |
| `列出标签 X 最近 5 条` / `显示分类 Y 最近 5 条` | `WHERE` 精确标签/分类 + `ORDER BY updated_at DESC LIMIT 5`，不丢过滤条件 |
| `最近 5 条端口冲突记录` | 用剩余短语做 `tags LIKE ? OR text LIKE ?` 过滤；这是**主题猜测**而非标签过滤，猜错只会返回 0 行，随后回退向量 |
| 主题太长（`最近5条关于…的完整记录`） | 不生成 SQL：主题超过可用的过滤长度时，与其返回全库最新几条（答非所问），不如交给检索 |
| `最近5条错误处理与重试策略记录` | 分类过滤 + 主题过滤同时保留，不会因为“错误”命中了分类就把“重试策略”丢掉 |
| `最近三条…` 与 `最近3条…`、`最近的5条`、`最新5条` | 同一通道、同一条数（中文数字与阿拉伯数字共用一套解析） |
| `知识库有几个分类` / `记忆有几个类型` | 按分类分组统计，而不是全库 `COUNT(*)` |
| `错误修复 按标签统计` / `错误修复里最多的标签是什么` | 分组/最多带上分类作用域，只统计该分类内的标签 |
| `标签为端口冲突 按分类统计` / `来源为 web 按标签统计` / `来源为网页 的最近5条` | 作用域不再只有分类：标签与来源同样可以限定分布、最多和最近列表（分组目标由「按/各…」后面那个维度词决定，`标签为 X 按分类统计` 分组的是分类，X 是过滤条件） |
| `错误修复有几个步骤` / `标签 端口冲突 有几个步骤` | 不生成 SQL：识别出分类/标签也**不跳过内容守卫**，问的是某条知识的步骤数 |
| `错误修复的问题有几个` / `工具的问题有几个` / `错误修复和工具的问题有几个` | 不生成 SQL：内容里出现分类别名时，只有**位于开头的那一个分类词**才算分类（`错误修复的文档有几个` 仍计数），多个分类词或无分类词的主题一律交给检索 |
| `端口冲突修复的文档有几个` | 不生成 SQL：末尾的「文档」不是全库总数的授权，头部还带主题（`错误修复的文档有几个` 才按分类计数） |
| `工具的问题 按分类分布` | 不生成 SQL：维度问题同样只接受单个开头分类词（`错误修复 按标签统计` 仍按该分类作用域分组） |
| `标签有什么用途` / `标签的作用是什么` / `分类的规则是什么` / `按标签分组的意义` | 不生成 SQL：维度词后面跟概念名词时问的是「怎么用/规则是什么」，不是取值分布，交给检索 |
| `按标签分组` / `按标签统计` | 按标签分组统计；「分组/统计/分布/排序/过滤」是操作词，不会被当成标签名（曾生成 `tags LIKE '%分组%'`） |
| `标签为所有端口冲突` / `标签包含端口冲突` / `标签为端口冲突相关文档` / `标签为端口冲突等` | 标签名只取 `端口冲突`：限定词（所有/包含/关于/每个…）与后缀词（相关/之类/等/那些…）会剥掉；`标签为部署记录` 这类本身以语料词结尾的标签名保持不变 |
| `数据库端口有几个` / `库存管理有几个步骤` / `文档有几个字段` | 不生成 SQL（问的是内容），交给检索 |
| `数据库端口有几个类型` / `外部来源有几个链接` | 不生成 SQL：`类型`/`来源` 在这类句子里是内容对象，不是知识维度 |

检索结果会标出来源对话、分类、来源、最近使用权重和未确认标记。跨对话的相同内容会折叠成一条，其他来源写成“另见”，不重复占返回名额。

`related=true` 时会从命中条目出发做最多 2 跳的关联（知识→概念→知识），也把基于共同标签/词面/出处的自动关联作为“相关联想”追加在末尾；结果会标明关系路径或证据，且不会把自动关联写回图谱。

`scope=all` 只遍历**本对话有权读取**的其他对话：对方必须 `public: true`，或它的 `viewers` 里点名了本对话（面板「仅对这些对话开放」）。没授权的不出现在结果里，也不会泄露名字和规模；本对话自己的记忆永远可读。

### `aim_related`：知识联想

从一条知识、一个概念或一个主题出发，沿显式关系和自动关联返回相关知识、概念、关系路径与证据。

| 参数 | 说明 |
|---|---|
| `doc_id` | 起点知识 id，支持唯一前缀 |
| `concept` | 起点概念 id、名称或别名 |
| `query` | 起点主题或问题；用本地 BM25 取前几条作为起点 |
| `scope` | `all`（默认）/ `session` / `shared` |
| `include_shared` | `scope=all` 时是否包含共享层，默认 `true`；显式 `false` 才排除，语义同 `aim_search` |
| `category` | 只返回该分类的关联知识；同时在读取前过滤图节点和关系，跨分类文档/概念不参与遍历 |
| `depth` | 关系跳数，默认 3（知识→概念→知识或知识→概念→概念→知识），最大 4；穿过共同父概念时用 4 |
| `limit` | 返回条数，默认 10，最大 50 |
| `include_auto` | 是否包含共同标签/词面/出处的自动关联，默认 `true`；`false` 只看显式关系 |

`aim_related` 的输出是**联想数据**，不是事实裁决：模型/MCP 写入的关系默认 `verified=false`，面板手动添加或确认候选后转为已确认；自动关联每次读取临时计算，不落盘、不改变知识确认状态。`depth=1` 只看直接邻居（例如知识→概念），要看到“机械→机电系统→电气”需要 `depth=3`；如果只有两条 `part_of` 指向共同父概念，可以给 `depth=4`。关系写入用 `aim_memory action=relate/concept/concept_delete/unrelate`；候选发现可用 `aim_memory action=relate_discover` 或面板「知识库」页审核，语义/LLM 候选同样不会自动写入。

### `aim_decide`：高风险审查（记录型，仅咨询，默认 full）

用于给不可逆或高风险操作做正反合记录和可逆性检查。它**不是执行闸门，也不会授权实际操作**；`approved` 只表示本次书面审查通过，实际是否执行仍由用户和真实工具权限决定。

参数：

- `decision`：要做的决策，必填；
- `risk`：`low` / `medium` / `high`；
- `thesis`：支持理由；
- `antithesis`：反对理由；
- `irreversible`：是否不可逆；必须显式提供，缺省会返回 `needs_more_info`；
- `recoverable_via`：如果可逆，如何恢复；
- `scope`：写本对话或共享层。

结果只有三种：

- `approved`：可以执行；
- `rejected`：拒绝；
- `needs_more_info`：信息不足，补充理由或恢复路径。

审查看的是**可逆性**，不是理由字数。高风险且不可逆会直接拒绝；可逆但没有恢复路径也不会放行。

`reviewHighRiskOnly` 默认 `true`：这个默认值表示 medium 风险在显式声明 `irreversible=false` 后只需记录，只有 high 走完整正反合审查。想让 medium 也审查，把它设为 `false`。这个开关会改变流程，不是只影响显示。即使 low/medium 也至少要显式声明可逆性，不能让模型用默认值绕过。

### `aim_ask`：连接外部模型

只连接插件配置的外部服务，不写记忆。

| action | 用途 |
|---|---|
| `chat` | 一次性对话补全；可带来源材料 |
| `embed` | 取文本向量 |
| `rerank` | 按 query 给候选文档重排 |
| `models` | 列出服务端模型 |
| `probe` | 检查连通性；可顺带探测 Embedding / Rerank |

`chat` 可以传 `sources`，结果会要求模型用 `[n]` 标注依据，并附调用记录和来源对照，便于追溯一次回答来自哪些材料。

### `aim_api`: DSH 云端模型 API

管理**接入 DSH 本体**的云端模型提供商，写入 DSH 的 `@deepseek-ai/dsh-llm-pi-ai` 配置，而不是本插件的检索/Embedding 端点。保存后模型会出现在 DSH 的模型选择器，请求由 DSH 的 pi-ai 适配器发出；API Key 存进 DSH 凭据库，不写入配置文件。

| action | 主要参数 | 作用 |
|---|---|---|
| `list` | — | 列出当前 DSH 云端 provider、模型数量、Key 是否已保存 |
| `models` | — | 列出 DSH 本体模型、当前选择和逐模型限额 |
| `save` | `provider`、`base_url`、`models`；可选 `display_name`、`api`、`api_key` | 新建或更新 provider；`models` 至少一个 |
| `remove` | `provider` | 从 DSH 配置删除 provider，并删除其所有模型限额与 Key |
| `limits` | `provider`、`model`；可选 `enabled`、`rpm`、`rpd`、`tpm`、`tpd`、`itpm`、`otpm`、`concurrency`、`qps`、`context_window` | 设置**一个精确模型**的限额；默认 `enabled=false`，不影响其他模型 |
| `select` | `provider`、`model` | 切换 DSH 默认模型，与本体模型栏同步；下一条用户输入前强制执行一次上下文交接。需要 `capabilityApi`（和 save/remove 一样会写 DSH 配置） |
| `test` | `base_url`；可选 `api`、`api_key` | `GET {base_url}/models` 探测端点；需要 `capabilityApi`，只探测公网地址 |

**凭据绑定在服务器上。** `api_key` 存进 DSH 凭据库后，只对保存时的 **scheme + host + 端口** 有效：已保存 Key 的 provider 换到另一个 origin 时，`save` 必须重新提供 `api_key`，否则直接拒绝写入（配置和 Key 都不动）。只改路径（`/v1` → `/v2`）仍复用原 Key。这条规则是给模型设的闸：`save` 能被模型调用，如果允许「沿用旧凭据、只换地址」，一段被注入的网页就能把用户的 Key 指向攻击者的服务器。

**`test` 是模型可触达的出网点，因此按出网闸门处理。** 只接受 `http`/`https`；回环（`127.0.0.0/8`、`::1`）、RFC1918（`10/8`、`172.16/12`、`192.168/16`）、链路本地（`169.254/16`，含 `169.254.169.254`）、CGNAT（`100.64/10`）、IPv6 ULA（`fc00::/7`）与多播地址一律拒绝；域名会先解析，任一解析结果不是公网地址也拒绝；不跟随重定向（3xx 直接算失败）。面板里的同名字段由本机用户手动操作，允许探测 `127.0.0.1` 上的 LM Studio / llama.cpp，工具路径不允许。

`limits` 覆盖厂商常见口径：RPM/QPS（秒级与分钟级请求）、RPD（每日请求）、TPM/TPD（输入+输出合计）、ITPM/OTPM（输入/输出分开）、`concurrency`（同时在飞）。全部默认关闭；只有 `enabled=true` 的精确 `provider/model` 才会在 `llm/stream` 入口等待，未配置的模型完全不受影响。`0` 表示该项不限。

限流器的行为边界：**没有启用任何限额时不会挂到宿主**（启动时跳过，面板启用限额的那一刻再安装）；单次请求的 120 秒等待上限覆盖**排队、并发槽和所有窗口等待**，不是只包住窗口 sleep——RPD/TPD 打满、前一个请求占住并发槽或队列时，请求都不会静默挂住，而是以 `RATE_LIMIT_EXHAUSTED` 明确报错并且不占住同模型的后续请求；限额文件按 mtime/size 缓存，只有真正变化时才重新解析。

**上下文上限（`context_window`）** 也在同一行，但语义不同：它描述这个模型能装多少 token，默认 `0` = 跟随 DSH 为当前路由模型报告的窗口。因为每个模型的最大上下文不一样，而自定义 provider 常常没有模型目录条目、DSH 报的可能是默认值，所以可以在这里按模型覆盖。它只影响本插件判断上下文占用（`contextUsagePercent` 达到阈值时清出 + 载入任务续接包），**不改变服务端真实上限，也不向 DSH 自身的压缩逻辑传递**。它和 `enabled` 解耦：关掉限流不会丢失这个值，填这个值也不会开始限流。支持 `128k` / `1m` 这类写法。

### `aim_repair`：会话日志体检与修复

DSH 把每个对话写成 `~/.dsh/sessions/<工作区分桶>/<会话>/session.v<N>.jsonl.zstd`（多段 zstd 帧，逐批追加）。只要某一段完整帧里有一条事件违反当前会话格式，DSH 读取时就会整体拒绝，报 `stored session ... is corrupt` / `SessionFormatError`；DSH 自身没有删除或修复接口，于是这个对话再也打不开。

> **格式边界。** 本工具只处理 `v${4}`（当前 DSH 的 `session.v4`）。这套日志是 DSH 私有的、逆向实现的格式，不是公开 API：DSH 一旦改成 `session.v5` 或调整事件结构，`scan` / `doctor` 会把日志标成「版本不支持」，`repair` / `compact` 直接拒绝，**不会用旧规则改写不认识的字节**；等插件跟进新格式后再修。**离开 DSH 没有独立形态**——体检、修复、占位日志都依赖 DSH 的目录与格式，不能单独使用。

| action | 主要参数 | 作用 |
|---|---|---|
| `scan` | 可选 `deep` | 列出所有会话日志：物理/逻辑大小、事件数、结构状态、异常膨胀标记。`deep=true` 会解压并逐个事件校验（含消息身份，大日志较慢） |
| `repair` | `session` 必填；可选 `strategy`（`auto`/`identity`/`salvage`/`truncate`）、`apply` | 修复一份日志。默认只预演；`apply=true` 才写回 |
| `compact` | `session` 必填；可选 `apply` | 只对结构有效的日志重排 zstd 帧（DSH 每次追加一批就写一个帧，长对话会积累上万个碎帧）；事件一个不改，只缩小物理体积；结构损坏时拒绝，要求先用 `repair` |
| `doctor` | 可选 `apply`、`ghosts`、`cache`、`repairLogs` | 跨「日志 / 工作区索引 / 投影缓存」三处体检并修复：序号断层、缺日志、投影比日志新、回合没写成收尾；工作区成员优先通过 DSH `workspaceRegistry` 服务读取，默认 JSON 为兜底 |

`session` 接受 `session-<uuid>`、裸 uuid、唯一前缀，或 `.zstd` 的绝对路径。

#### `doctor`：三处存储对不上时先体检

DSH 把一个对话摊在三处，任何一处落后都会表现成「对话打不开 / 显示空白 / 侧栏有但点开报缺少日志」：

| 位置 | 作用 | 失配时的界面表现 |
|---|---|---|
| `sessions/<分桶>/<会话>/session.v<N>.jsonl.zstd` | 正文（唯一真源） | — |
| DSH `workspaceRegistry`（默认 JSON 后端为 `storages/workspace.json`） | 侧栏列出的会话索引 | 列出但打不开（缺日志） |
| `storages/session_projcache/sessions/<会话>.json` | 投影缓存 | 侧栏/统计里的轮次、token 与日志对不上 |

`doctor` 取三处的并集，给每个会话一个状态：

- `ok`：序号连续，且回合已收尾（本来就是空对话也算 ok）；
- `gap`：`seq` 不连续。典型成因是「把旧日志复制回来」时，仍在运行的 DSH 宿主用内存里的编号（例如 77248）接在恢复的前缀（53239）后面，于是整份日志被读取器拒绝；
- `invalid`：序号连续、回合也收尾了，但有消息缺身份（`id`/`role`/`source`）。DSH 打开时会报 `lacks an identified message`，而序号检查看不出来；
- `open`：日志停在回合中间（写入被打断）；
- `missing`：索引里有、磁盘上没有日志；
- `unreadable`：解压或解析失败。

对「日志还在」的会话，`doctor` 还会比一次**覆盖度**：从插件记忆存档的文件名里取最新轮次（`auto-snapshot-t<轮>`、`decision_auto_t<轮>`），日志比存档少时直接写明「日志只到第 N 轮，插件存档到第 M 轮」。这类缺口只能用 `aim_context restore` 把存档调回，日志本身补不回来。

默认只预演，参数含义：

| 参数 | 取值 | 含义 |
|---|---|---|
| `apply` | `true` | 真正写盘 |
| `repairLogs` | `true` | 截断 `gap` 日志到断点、给 `invalid` 日志补消息身份，与 `repair` 共用同一条「先备份、写后复验、冲突即放弃」的路径；默认只报告，避免碰到另一个标签页正在写的会话 |
| `ghosts` | `auto`（默认）/ `placeholder` / `prune` / `keep` | 缺日志时：`auto` 以插件记忆存档为准——有存档就保留并写占位日志，没有就移除条目；`placeholder` 全部保留（占位日志打开是空对话）；`prune` 全部移除（运行时优先通过 `workspaceRegistry` 服务工作区移除，服务不可用或未命中时才改写 JSON 并先备份 `workspace.json.bak-<时间戳>`）；`keep` 只报告 |
| `cache` | `clear`（默认）/ `keep` | 把比日志新的投影缓存改名成 `.bak-<时间戳>`，让 DSH 重新生成；`keep` 只报告 |

`doctor` 不删除任何会话日志，也不覆盖已存在的日志：占位日志只写在没有日志的会话目录里。`apply=true` 且修复成功时，本次报告里该行状态归为 `ok` 并带「已修复」标记（`rows[].repaired`），摘要计数按修复后的状态统计；失败的行保留原状态并在「已执行」里写明原因。

修复策略：

- `identity`（`auto` 里最先尝试）：只给缺身份的消息补 `id`/`role`，事件、序号和正文一个不改。DSH 打开会话时要求每条消息带 `id`（`user/message` 还要 `role`、`source.kind`、`content`），缺了会整份拒绝并报 `lacks an identified message`；
  - 能力边界：它只能补 `id`/`role`。缺 `source.kind`、`assistant/message` 缺 `source.provider`/`source.model`、`tool/result` 缺 `source.callId`（或与 `toolCallId` 不一致）的消息它补不了——`auto` 会继续尝试 `salvage`/`truncate`，显式 `strategy=identity` 则报告「没有找到能通过校验的修复方案」，不会凭空造内容；
- `salvage`：把旧版插件写入、却落在 step 之外的 `developer/message` 请求锚点/清理便条改写为等价的 `user/message` 便条，**保留全部历史事件**。当前版本已经改用 `user/message`，所以这些只是历史遗留的载体；
- `truncate`（兜底）：截断到第一处结构损坏之前，并用 DSH 自带的合成收尾事件（未完成工具结果、`step/end`、`turn/end`）补全回合；会丢弃损坏点之后的事件，报告里写明丢了多少。

`scan deep=true` 除了格式校验，还会逐条检查消息身份：格式校验器（`restoreReleasedV4Artifact`）和本地生命周期回放都接受缺 `id` 的消息，只看它们会把这种日志报成「正常」，而对话打开时照样被拒——所以这条检查是单独加上去的。

安全约束：

- 写回前先把原文件备份成 `session.v<N>.jsonl.zstd.bak-<时间戳>`，写回后立即复验，复验失败会自动还原。
- 校验优先使用**当前安装的 DSH 包**（`restoreReleasedV4Artifact` + `KNOWN_SESSION_EVENT_TYPES`），解析不到时退回本地生命周期回放。**写回**（`apply=true`）只接受宿主校验器：宿主包不可用时默认只做预演，确认要用本地规则写回需显式把 `allowLocalValidatorWrite` 设为 `true`（面板「设置 → 高级 → 权限与安全」下有开关，写回仍先备份）。`doctor` 的健康判定与 `repair` 使用同一个校验器，不会再出现两者结论相反。
- 拒绝修复**仍在进行中的对话**（当前对话，或另一个标签页里正在生成的对话）；只做预演不受影响。修完要重新打开该对话才会重新加载。
- 写回前按内容复核：读取时记录 `mtime + size + sha256`，备份前和原子替换前各复核一次。会话日志在规划期间被追加、替换或删除（DSH 正在写、另一个 DSH 进程、或同一注册目录里的其他写入者）就放弃本次写回并报告冲突，磁盘上的新事件不会被旧快照覆盖；`compact` 重排走同一条保护。
- 写入是临时文件 + 原子替换；目标被占用时直接报错，不会截断。

关于大小：DSH 的会话日志是只追加的，逻辑大小（解压后）通常约等于物理大小的 3 倍。一个 150 MB / 5 万事件的日志说明对话非常长，而不是损坏；`scan` 会给这种日志打 `oversized` / `many-events` 标记，但只有结构损坏才需要修复。修复重写时按 200 个事件一批重新分帧，通常还能顺带缩掉一部分物理体积。

读取和改写会话日志需要运行时的 zstd 支持（Node 22.15+ / 23.8+ 的 `node:zlib`）。更老的运行时会直接报告「当前 Node 不支持 zstd」，不会改动任何文件。

---
