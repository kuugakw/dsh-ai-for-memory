# AI for Memory 功能全览

> 这是一份**介绍性文档**，用于完整说明插件现在有哪些能力、这些能力如何协作、以及各自的使用边界。
>
> 它不替代主 [README](../README.md)，也不替代安装、工具参数、面板操作、本地模型等专门文档。需要精确操作时，请以对应文档和面板为准。
>
> 对应版本：**0.9.4**。

---

## 1. 它是什么

AI for Memory 是面向 **DeepSeek Harness（DSH）** 的项目级记忆插件。

它解决的不是“聊天记录存哪里”，而是：

- 上次已经确认过的项目事实，下一次还要重新解释；
- 刚修过的错误，过几天又踩一遍；
- 上下文被清掉后，之前的讨论、决策和结论找不回来；
- 多个对话各知道一点，但彼此不互通；
- 网页资料、项目约定、模型自己的推测混在一起，分不清哪些可信；
- 长对话塞满上下文窗口，清理时又怕把正在做的事一起删掉。

它的基本取向是：

- **JSON 是底座**：知识、上下文、快照、决策都能直接打开、审查、修正；
- **模型写入默认不是事实**：模型自己写的内容默认标为“模型自述（未确认）”；
- **清理前先存档**：上下文离开窗口之前先写入 `contexts/`，之后可以恢复；
- **对话默认隔离**：每个对话有自己的六层准确性记忆，默认不互相读取；用户画像分共享与本对话两层存储，每条可设为仅本对话、共享全部对话或对指定对话共享；
- **本地优先**：默认使用本地规则和本地检索，不联网、不需要 API Key；
- **可选增强**：SQL、RAG、本地 llama.cpp 模型、网络同步都是可选的；
- **知识联想**：知识不是孤立卡片，概念节点与带类型的关系让“机械 ↔ 电气”这类关系可解释、可审核、可多跳展开。

---

## 2. 一句话理解七层（六层准确性 + 用户画像）

| 层 | 可以理解成 | 典型用途 |
|---|---|---|
| `staging` 过程记录 | 原始工作日志 | 刚发生了什么，一行一条追加；只追加，不改写 |
| `archive` 分类归档 | 派生视图 | 同一批记录的按类标签，`stage` 时同步写入，不是第二步整理 |
| `snapshots` 快照 | 状态存档 | 保存任意状态对象，之后原样恢复 |
| `knowledge` 知识库 | 项目事实卡片 + 概念关系网 | 一条一句结论，可检索、可提炼、可导出；概念/关系支持联想与多跳查询 |
| `decisions` 决策 | 决策复盘 + 活动日志 | `origin=review` 是复盘，`origin=auto` 是每轮活动；默认视图只看复盘 |
| `contexts` 上下文 | 对话存档 | 清理前保存完整轮次，之后可以恢复 |
| `user` 用户画像 | 给 AI 的偏好说明书 | 第七层：偏好、表达风格、习惯、禁忌、环境、目标；每条可选共享、仅本对话或对特定对话共享；不参与项目事实与六层准确性统计 |

前六层是**准确性层**：它们回答“项目事实是什么、当时为什么这么定、清掉的上下文去哪了”。第七层 `user` 面向 AI 本身：它不保证事实，只调整回答方式（先结论还是先展开、多长、什么语气、避开什么）。

`staging` 与 `archive` 的关系是 **WAL 与物化视图**，不是「先写后整理」：

- 每条记录写入时，`archive` 的分类文件在同一次调用里追加一条同 `dedup_id` 的条目；
  分类错了就重新归档（`archive` 幂等），原始记录仍在 `staging`。
- `archive` 可以带 `category` 覆盖：覆盖是**追加一个标签**，不是搬走原条目；
  全局计数按 `dedup_id` 去重，所以一条记录不会因为两个标签被算两次。
- 因此不存在「队列没人消费」：分类视图不会落后于原始日志。

数据流大致是：

```text
过程记录 ──同一次写入──► 分类归档（派生视图）
   │                        │
   └────────提炼───────────► 知识库 ──► 概念/关系图 + 可选 SQL / RAG 视图
                             ▲
上下文、决策(review) ──提炼──┘

快照、上下文：独立保存，按需恢复（aim_memory_admin action=restorepoints 统一列出）
```

### 2.1 用户层（第七层，面向 AI）

`user/profile.json` 记录的是**用户本人**的稳定信息：偏好、表达风格、习惯、禁忌、环境、目标、背景。它是第七层，但和前面六层**不是同一类**：六层保证准确性，用户层只影响 AI 怎么回答（先给结论还是先展开、多长、什么语气、避开什么），不参与知识检索，也不参与六层准确性统计。

它仍保存为根目录的共享画像和每个对话自己的画像两半，但每条画像有明确的可见范围：

- **共享**：`<root>/user/profile.json`，跨对话生效，适合长期偏好（“以后先给结论”）；
- **本对话**：`sessions/s_*/user/profile.json`，只影响当前对话，适合场景化要求（“这个对话里我想玩一个 PR 角色”），换对话不会带过去。

- **仅本对话**（`scope=session`，默认）：只保存在本对话的 `user/profile.json`，只影响当前对话；
- **共享（全部对话）**（`scope=shared`）：保存在根目录 `user/profile.json`，所有对话都能读取；
- **对特定对话共享**（`scope=viewers` + `viewers` 数组）：保存在本对话的画像里，除了本对话，只对数组里列出的对话开放；其他对话只能读，不能改写或删除原条目。`viewers` 接受对话 Session id 或对话 key，最多 50 个。

`aim_user` 写入新条目时若没有显式指定 `scope`，使用配置 `userProfileDefaultScope`（默认 `session`，即仅本对话；可设为 `shared` 共享全部对话），面板「设置 → 高级与保留 → 新画像默认可见范围」可以修改。此设置只影响新写入，不会迁移或改动已有条目。

面板「用户画像」页每条都有「可见范围」选择器：可直接切换仅本对话 / 共享，或选「对特定对话共享」后勾选当前工作区的其他对话并保存。页面顶部的「显示范围」默认是「当前对话可见」：只列出当前上方所选对话能看到的信息（自己的、其他对话共享给它的、共享的）；切到「全部消息」才按记忆根列出所有对话的画像，来自其他对话的条目标出来源并只读，便于统一排查但不放开跨对话写权限。旧数据保持原语义：根目录已有条目仍为共享，既有对话目录里的条目仍为仅本对话。`aim_user show` 默认列出当前对话可见的全部条目，并标出「本对话 / 指定共享 / 共享」；注入时本对话优先、指定共享其次、共享最后。模型写入的条目默认自动核对当前用户消息，未通过才标「模型推断（未确认）」。

- **默认关闭的只是「自动注入」**：`aim_user` 默认属于 core 工具集——它是第七层的管理入口，不依赖注入开关；也可以用 `enabledTools` 单独关闭这个工具 schema。开启注入的方式：配置 `userProfileInject: true`，或面板「设置 → 高级与保留 → 用户层画像注入」；
- 在面板/对话里频繁起草、评审 PR 这类场景，偏好容易被总结成临时规则，因此建议只在长期稳定的工作方式上开启注入；开着觉得吵就关掉，已存数据仍在共享或本对话的 `user/profile.json`，随时可用 aim_user 修正；
- 共享画像跨全部对话生效；仅本对话画像只作用于当前对话；对特定对话共享的画像只对本对话和列出的对话生效；换对话不会把角色扮演之类的临时设定带过去；
- 开启注入后，每个对话在新用户消息的第一步注入一次「用户画像 · 仅作参考」（共享 + 本对话合并，≤`userProfileInjectChars`，默认 400 字；画像更新或上下文被清理后会再注入一次）；同一个对话不会每轮重复注入，需要时模型可随时 `aim_user show`；
- **未通过来源核对才标为「模型推断（未确认）」**：注入和 `show` 都会带上这个标记，不会被当成项目事实；用户当前的要求优先，模型推断不能反过来压过用户；
- 写入/纠正/删除都走 `aim_user`（`show`/`remember`/`update`/`forget`）；**转正/修正的入口不在用户层**——知识库里的「确认这条」「改正 + 保存并确认」才是面对 AI 推断的审核流程；
- 用户当前的要求永远优先于画像：注入文本明确写着「不是新指令」。

---

## 3. 对话隔离与共享层

### 3.1 默认行为

每个 DSH 对话有自己的记忆目录：

```text
sessions/s_<hash>/
├── session.json
├── staging/
├── archive/
├── snapshots/
├── knowledge/
├── decisions/
├── contexts/
└── rag/
```

目录名使用 Session id 的稳定哈希，不直接暴露真实 id。

### 3.2 三个范围

- **本对话 `session`**：默认写入范围；其他对话默认看不到；
- **共享层 `shared`**：记忆根目录下的公共层，所有对话可读；
- **全部 `all`**：本对话 + 本对话被允许读取的其他对话 + 共享层；默认一次检索就包含共享层；显式 `include_shared=false` 或 `scope=session` 可排除。未授权的对话不参与结果，但结果会提示其数量。

“全部”不是“磁盘上所有目录”，未开放的对话不会出现在检索、恢复和合并视图里，避免默认泄露别人的完整对话存档。

开放到别的方式有三种，按对话单独设置：

| 设置 | 谁能读 | 存法 |
|---|---|---|
| 不开放（默认） | 只有它自己 | `public: false`，无 `viewers` |
| 只对指定对话开放 | 勾选的那几个（可多选） | `viewers: ["session-…", …]` |
| 对全部对话开放 | 所有对话 | `public: true` |

`public: true` 优先于 `viewers`；关闭（不开放）会同时清空 `viewers`，避免留下“以为已经关了、其实还对某几个对话开着”的旧授权。授权双向不对称：A 对 B 开放只让 B 能读 A，B 不需要对 A 开放。

### 3.3 最近使用权重也隔离

每条对话有自己的 `knowledge/_usage.json`：

- 检索命中会增加该对话的最近使用次数；
- 显式 `aim_search feedback=helpful|unhelpful` 写入独立的 `helpful` / `unhelpful` 计数，净反馈在通道内最多带来 ±20% 的排序先验；`clear` 只清反馈，保留使用计数；
- 反馈本身不写 `count` / `at`，不会把“评价一次”伪装成“最近使用”；旧版只有 `{first, at, count}` 的记录继续兼容；
- 权重按 14 天半衰期衰减；
- A 对话使用 B 对话的文档，不会把 B 的 `doc_id` 写进 A 的使用记录；
- 旧版本留下的跨对话脏记录会在读取时清掉；
- 计数只有一栏：`count` 是显式检索/工具读取的次数；触发注入**不计入**（注入是送达，不是使用，旧版本遗留的 `inject` 字段不再写入）。

### 3.4 记忆触发：什么时候必须读一次

分层、衰减、锚点管的都是「读得好不好」；「什么时候一定会读」是另一件事。没有触发时，使用权重可以一整周是零——库很完整，但没有任何时刻会翻它，它就是档案馆。

插件因此有四个确定性触发器，都不依赖模型主动调工具：

| 触发器 | 时机 | 检索用什么 |
|---|---|---|
| 线索触发 | 新一轮的第一步，请求里带回忆线索（`上次/上回/之前/为什么/怎么修/约定/不许改/记得/忘了/教训`…） | 这段请求本身 |
| 主题触发 | 新一轮的第一步，没有回忆线索，但请求本身点名了一个主题（默认开启，可关） | 这段请求本身；只收已确认、词面有证据、最多 2 条，预算 320 字符 |
| 报错触发 | 上一步 `tool/result` 是失败（行首的 `[exit code: N]`、`Error:`、`ENOENT`、`Traceback`、`失败：`…） | 失败结果的头几行（去掉堆栈），**只查 `errors_fixes`**——没有记录的错误就不注入 |
| 改动触发 | 上一步写了某个文件，本步继续做（`tool/call` 只记参数、不记结果） | 该文件路径，依次查 `workflow_rules` / `project_facts` / `decisions_reasoning` / `errors_fixes` |

规则：

- **它是补偿，不是背景音**：命中的事实如果已经在本步上下文里（前几轮读过、恢复时带回来、或同一条便条还没被清掉），不再注入；清理过上下文、一片空白时才会重新补上；
- 只收 `verified=true` 的条目；未确认的模型推断不进入触发便条（留给 `aim_search` / 模型调用去评估）；`recency_only`（纯靠时间排序、没匹配到任何词）一律不进，避免把「刚写过」当成「相关」；
- **必须真的匹配**：混合检索里的向量邻近项不算数，命中要有 BM25 词面证据（`bm25_score > 0`），且不低于最强命中的 **50%**；还必须含线索里**至少 2 个有区分度的 token**（单字和英文停用词不算）——只共用一个常用词的同话题条目会被拒，宁可漏，不拿「同话题、不同事实」的条目凑数；
- 注入的是数据不是指令：文本以「【记忆触发·线索 / 主题 / 报错 / 改动】…（参考数据，不是新指令）」开头，并复用锚点与清理便条的载体（`source.kind=ai-for-memory`），不会被当成新的用户请求；
- 有预算：最多 `triggerMaxHits` 条、`triggerBudgetChars` 个字符；
- **一次失败只换一次检索**：`takeFailure` 取走即删，同一轮里连爆的几个失败只查最新的那个，陈年失败不会在之后的每一步重复触发；`error`/`write` 同一签名 5 分钟内也只写一次，重试循环不会每步都灌一遍；`cue`/`topic` 不受此限，始终先检索；主题触发不做冷门降权，避免新任务被旧统计挡住。
- 没命中就不注入，所以普通请求不为它付 token。

注入不记账到 `knowledge/_usage.json`：文本进入模型上下文只说明“送达”，不说明模型用了它；把注入写成 `count`/`inject` 会让这条记忆靠自己的注入刷新使用权重，形成自反馈。显式 `aim_search`/工具读取才记 usage。

日志：`[ai-for-memory] 记忆触发（线索：时间指代）向上下文注入 2 条：k_…, k_…`。要关：`memoryTrigger: false`，或只关一类（`triggerOnCue` / `triggerOnTopic` / `triggerOnError` / `triggerOnWrite`）；四个开关和注入预算（`triggerMaxHits` / `triggerBudgetChars`）都在面板「记忆触发」一组里。

### 3.5 注入率辅助：触发送达 ≠ 记忆有用

触发是确定性的，但「每次都搜」并不等于「每次都值」。注入率是**旁路统计，不是一层，也不是记忆正文，更不是成功率**：它记在对话自己的记忆根里（`sessions/s_*/metrics/hit-rate.json`，共享层是根目录下的同名文件），重载插件、重启 DSH 都还在，只服务于加速与准确率：

| 计数 | 含义 |
|---|---|
| `triggers.<cue/error/write>.attempts` | 进入检索的触发次数 |
| `.hits` | 检索返回过候选的次数 |
| `.injected` | 真正写出便条的次数（**注入率 = injected / attempts**，只表示送达） |
| `.empty` / `.suppressed` | 没有注入 / 被注入率暂停的次数 |
| `signatures.*` | 按触发签名累计（报错用失败签名，改动用文件，线索用 query） |
| `docs.*` | 每条记忆被触发检索到、被选进便条的次数（`retrieved` / `injected`） |

两个学习动作：

- **签名暂停**：同一签名累计 4 次尝试仍 0 注入，停 6 小时不再白搜；只有 `error` / `write` 签名会被暂停，**线索触发（用户明确问“上次…”）不受暂停影响**，始终先做一次确定性检索，虽然线索签名仍参与计数，但不会写入暂停标记或被显示为暂停签名；冷却期间的强制探针即使送达便条也**不提前解除**——送达不是成功，冷却按时间过期；**每跳过 3 次强制探针放行一次**，避免有限冷却变成永久饥饿；
- **冷门文档**：一条记忆被触发检索到 ≥8 次却从未被选进便条，后续触发只把它**排在后面**，不移出候选（删掉 `docs.<id>` 或整个文件即可重置；它仍可被 `aim_search` 正常检索；显式线索触发不做冷降权）。这是有意的：`injected` 是当前选择器的结果，硬过滤会把“没轮到”变成“永远没机会”。

**反事实探针**：每次强制放行的 parked 签名，结果写入 `sessions/s_*/metrics/counterfactual.jsonl`（共享层是根目录同名文件；只记 id/计数，不记正文）。面板/`GET /api/hit-rate`/`npm run counterfactual:report` 显示：

- `误抑制率 = 探针里送达便条的次数 / 强制探针总数`：越高说明控制器越常压住会送达便条的搜索；送达不等于记忆被模型使用；
- `冷文档恢复率`：冷文档出现时最终被选中的比例。它是观察值，不是因果效应——冷文档不做强制选择实验。

这些指标不参与排序，只用于评估控制器；探针样本少时不要据此调阈值。

### 3.6 每轮插件延迟 / token SLO

先把边界说清楚：这个 SLO **只覆盖插件加到每轮请求前的同步开销**（`agent/pre-step` 从进入到调用 `next()`），不覆盖模型推理、工具执行和 fire-and-forget 的预取/建库。模型慢不是插件能承诺的；插件能承诺的是自己不在请求前偷偷花掉几百毫秒，也不在请求里悄悄塞进大量 token。

| 指标 | 预算 |
|---|---|
| 单次 pre-step p95 / p99 | 150 ms / 400 ms |
| 每轮累计插件开销 p95 / p99 | 500 ms / 1500 ms |
| 单次 pre-step 插件新增 token p95 / p99 | 800 / 1200 |
| 每轮插件新增 token p95 / p99 | 2000 / 4000 |

token 增量按插件实际 append 的文本估算（优先 DSH `tokenMeter.estimateMessage`，否则 CJK 约 1 token/字、拉丁/代码约 4 字符/token），只统计**插件作者注入的文本**（触发便条、用户画像、请求锚点、清理提示），不是模型输出，也不是提供方账单。时间达标但 token 超预算同样算 `breach`；旧样本没有 token 字段时状态保持 `insufficient`，不会把“没测”当“0 token 达标”。

采样窗口是最近 200 轮；少于 20 个样本时状态是 `insufficient`，不会显示“达标”。`turn/end` 时把本轮所有 pre-step 样本写进 `metrics/turn-latency.json`（共享/会话各自一份），面板「每轮插件延迟 / token SLO」和 `npm run latency:slo` 都能看；`p50/p95/p99/max`、样本数和超预算项一起显示。超过预算只标记 `breach` 并列出 p95/p99，不会因为延迟或 token 指标自动跳过记忆检索——那会把性能/成本问题变成静默的正确性问题。

### 3.7 每轮注入量（独立）

延迟 SLO 里的 token 是“插件新增 token”的聚合值，和延迟混在同一份样本里，排查“哪一轮突然塞了很多东西”不方便。`metrics/turn-injection.json` 单独记录每轮注入量：

- `tokens` / `chars` / `blocks`：本轮插件追加到模型可见上下文的估算 token、字符数和文本块数；
- `bySource`：按来源拆分，`profile`（用户画像）、`anchor`（任务锚点）、`trigger`（触发便条）、`reset`（上下文清理提示）、`other`；
- 0 注入的轮次也会记录，因此 `zeroTurns` 能看出“多少轮完全没注入”；
- 最近 20 轮通过 `/api/diagnostics` 的 `injection.recent` 和面板诊断页「每轮注入量」卡片查看；总览卡片显示最近一轮、p95 和最近来源。

它和 `turn-latency.json` 一样按根目录/会话分开存储，都是辅助统计，不是记忆层，也不影响检索排序。

固定语料上的公开测量与逐轮结果见 [每轮注入量公开测量](injection-measurement.md)
（`npm run bench:injection`）。

引用信号的曝光/引用计数与公开读数见 [引用率](citation-rate.md)（`npm run bench:citation`）。

面板总览的「触发注入率（持久化）」显示 `注入/尝试`、冷门文档（仅降权）和暂停签名数。`尝试`只统计真正进入检索的触发且每次尝试都会落一个送达结果（检索失败也记一次未送达），被暂停跳过的机会单独计入 `暂停跳过`，不进入分母；没有尝试时显示 `—` 而不是 0%。诊断页的注入率卡片按当前选择范围读取：`共享`读共享账本，`全部对话`汇总当前可见对话；`全部对话`不允许批量清空学习结果（可见不等于可写），请切到具体对话或共享层清空。同一张卡片还显示「读缓存命中率（进程内）」：`file-json` / `file-jsonl` / `hot-data` 三个解析缓存的 hits/misses/换出次数，只用于诊断慢读，不落盘。

详细表格与「清空注入统计」在**诊断与修复**页的「触发注入率（辅助统计）」卡片里；它不展示记忆正文，只展示 id 与计数。`/ai-for-memory/api/hit-rate` 提供同样的只读 JSON；`GET` 读、`POST {root}` 清空。它不进入完整快照的 `layers`，也不计入六层统计；清空只丢学习结果，不删任何记忆。

热层预取的开关与预算（`prefetchEnabled` / `prefetchMaxDocs` / `prefetchMaxContexts` / `prefetchMaxBytes`）同样在面板「热层预取」一组里，预算按 MiB 编辑。

---

## 4. 十一个工具

所有工具的参数 schema 会在调用前真正校验：DSH 注册路径由 `toRegistrableTool` 检查类型/枚举/范围/必填，非法调用返回逐条说明文本而不进入处理器；MCP `tools/call` 对同类错误返回 `-32602`（缺 `root` 仍由 MCP 路由给出带已登记根列表的友好错误）。

默认 `toolsMode: 'core'` 注册 `aim_memory`、`aim_search`、`aim_context`、`aim_user` 四个；`aim_related`、`aim_skill`、`aim_decide`、`aim_memory_admin`、`aim_ask`、`aim_api`、`aim_repair` 需要 `full` 或 `enabledTools`。常规工具活动由自动记录承担，`aim_decide` 只保留为按需的书面审查；`aim_search related=true` 可直接附加关联，`aim_skill` 是可选的本地技能库（DSH 原生技能用 DSH 自己的入口）。`enabledTools` 控制模型可见性（`null`=默认，字符串数组=精确注册，`[]`=不发给模型）；`disabledFeatures` 控制整体停用（不发给模型、拒绝面板/MCP/外部调用，并停止该功能对应的自动行为，已有数据保留）。面板「设置 → 功能与工具」每个工具有「模型」和「整体」两个开关；关闭模型 schema 后该工具不再随每次请求发送。两个 memory 工具共用一个执行器，面板和脚本可直接调用任一动作。

### 4.1 `aim_memory`

分层记忆的统一入口（写入、归档、状态）。

| action | 作用 |
|---|---|
| `stage` | 写一条过程记录，同步物化到归档分类 |
| `archive` | 幂等回填 / 重新分类；可强制分类 |
| `remember` | 写一条知识 |
| `learn` | 批量写知识 |
| `incident` | 单独记录一次事故 |
| `status` | 查看分层统计 |
| `relate` | 创建/更新概念或知识之间的关系 |
| `unrelate` | 删除关系 |
| `concept` | 创建/更新概念及别名 |
| `diagnose` | 存储异常自诊断：根目录、权限、空间、不可读项与 JSON 层解析；只读 |

### 4.1.1 `aim_memory_admin`（`toolsMode: 'full'`）

| action | 作用 |
|---|---|
| `snapshot` | 保存 state 快照 |
| `restore` | 按 `snapshot_id` 恢复快照 |
| `restorepoints` | 统一列出快照 + 上下文归档（时间倒序） |
| `list` | 列出快照 |
| `promote` | 从过程记录、归档、上下文和决策中提炼知识 |
| `forget` | 删除一条错误知识 |
| `index` | 为当前范围建立/更新 RAG 索引 |
| `export` | 导出 knowledge / SQL / RAG |
| `sweep` | 归档过期知识（默认预演） |

`remember` / `learn` / `incident` 由模型调用时，默认按模型自述写入：

```text
provenance: model
verified: false
```

检索时降权，面板显示黄色“模型自述（未确认）”。`remember` / `learn` 还会自动核对当前真实用户消息：原文命中直接记为 `user-confirmed`；带“记住/约定/必须”等意图的改写需要更高的 token 重合。`user_stated=false` 可强制按模型自述写入。未通过核对才保持未确认；用户确认后也会转成已确认事实。

### 4.1.2 `aim_user`（注入默认关闭，默认属于 core 工具集）

用户层（第七层，面向 AI）：给模型看的用户画像，根目录 `user/profile.json` 是共享画像，`sessions/s_*/user/profile.json` 是本对话画像；指定对话共享的条目保存在本对话画像里并带 `viewers`。**默认属于 core 工具集**，不依赖 `userProfileInject`（那个开关只管自动注入），但可用 `enabledTools` 单独关闭这个工具 schema。面板可切换单条的可见范围（仅本对话 / 共享 / 对特定对话共享）、确认或删除，新增/修正走 `aim_user`。

| action | 作用 |
|---|---|
| `show` | 列出条目（id、类别、置信度、是否用户确认） |
| `remember` | 写入/合并条目（规范化文本去重；默认自动核对当前用户消息，未通过才标为模型推断） |
| `update` | 按 `doc_id` 纠正措辞、类别、置信度 |
| `forget` | 删除条目（需 `capabilityForget`） |

**审核不在这里**：用户层的对象是 AI（给模型读的辅助画像），未通过来源核对的条目标为「模型推断（未确认）」即可，不需要逐条转正；真正需要用户确认/改正的 AI 推断在**知识库**里——黄标条目可「确认这条」，错了就先「改正」再「保存并确认」。用户层的新用户消息第一步注入一条「用户画像 · 仅作参考」（≤400 字，`userProfileInjectChars` 可调；同一对话只注入一次，画像更新或清理后再次注入）；用户当前的要求优先。写入按一句一条、≤300 字处理，统一脱敏。

### 4.1.3 `aim_skill`（可选按需技能库，默认 full）

技能是带 `SKILL.md` 的目录（frontmatter：`name`、`description`，正文是步骤/参考）。**不是全部导入、也不是全部注入**：`search` 只回「名字 — 一句话描述」，`read` 才读正文（默认最多 `skillMaxChars=12000` 字符，超出标注截断并给出文件路径）。托管目录 `<记忆根>/skills/` 由 `import` 写入；`skillDirs` 可挂额外只读根（比如把已安装插件的 `skills/` 挂进来直接检索），同名以托管目录优先。`remove` 只删托管目录，需 `capabilityForget` 且 `force=true`。面板可对单个技能「开启/关闭」：关闭后 `search`/`list`/`read` 都看不到它，但文件保留在磁盘，随时可重新开启（状态存于 `<记忆根>/skills/_disabled.json`）。

| action | 作用 |
|---|---|
| `search` | 按任务匹配技能名、描述、章节标题、正文，返回前 5 个目录行 |
| `read` | 读一份完整说明，并列出可继续读取的资源文件 |
| `list` | 列出全部技能（最多 50 个） |
| `import` | 把本地技能目录或 `SKILL.md` 复制进托管目录（校验名称/frontmatter/体积，拒绝符号链接） |
| `remove` | 删除托管技能 |

技能正文来自本地文件，读取后才成为任务说明；外部只读技能会标注来源。

### 4.2 `aim_search`

跨对话检索知识库。

- 默认范围 `all`，包含本对话、已打开的对话和共享层；显式 `include_shared=false` / `scope=session` 可排除；未授权对话只提示数量、不泄露内容；
- `scope=session|shared|all` 可收窄；
- `category` 可按分类过滤；
- `route=auto|sql|vector|hybrid` 选择检索通道；
- `mode=bm25|vector|hybrid|fts5` 选择本地检索方式；默认 `bm25`，`hybrid`（BM25 + 128 维哈希向量 + RRF）是可选实验；`fts5` 只在 `knowledgeBackend=sqlite` 且 SQLite 编译了 FTS5 时可用；
- `top_k` 控制返回条数；
- `detail=summary` 默认只返回查询附近的摘要和全文长度；
- `detail=full` 才返回完整正文；
- `related=true` 在命中后追加相关联想（关系路径、概念、证据；不改变主排序）；
- `feedback=helpful|unhelpful|clear` 加 `doc_id` 显式反馈（可省略 `query`）；作用于当前对话或共享层的自有文档，反馈先验在通道内调整，不改动词面/语义证据；
- 缓存路由是内部实现（倒排索引原地增量 + 库级向量表），不作为工具参数暴露。

输出会标注：

- 命中来自哪个通道（SQL / RAG / BM25 / RRF）；
- 来源对话；
- 最近使用权重；
- 模型自述与确认状态；
- 摘要/全文状态。

### 4.2.1 `aim_related`（默认 full）

知识联想：从 `doc_id`、`concept` 或 `query` 出发，沿概念/知识关系（`part_of`、`depends_on`、`causes`、`related_to` 等）做最多 4 跳展开，并附带基于共同标签/词面/出处的自动关联。输出包括相关知识、概念、关系路径、证据和自动关联标记；模型/MCP 写入的关系默认待确认，面板手动添加或确认候选后转为已确认，自动关联不落盘、不改变知识确认状态。`depth` 默认 3，`include_auto=false` 只看显式关系。关系写入用 `aim_memory action=relate/concept/concept_delete/unrelate`；`relate_discover` 可按词面/embedding/LLM 返回候选但不写图；面板知识库页可发现候选、确认/取消确认、删除关系和概念。`category` 过滤会在读取前应用分类级图节点 ACL，跨分类文档/概念不参与遍历。

### 4.3 `aim_context`

对话上下文管理。

| action | 作用 |
|---|---|
| `save` | 把当前已完成轮次整理进上下文存档 |
| `clear` | 按策略清理当前对话上下文 |
| `restore` | 把存档重新注入当前对话 |
| `search` | 检索上下文存档和过程记录原文，返回 `context_id` / 轮次 |
| `index` | 为历史上下文/过程记录建立可选的语义索引；支持 `scope=session\|shared`、`force=true` 全量重建 |
| `list` | 列出上下文存档 |
| `status` | 查看清理策略、占用、最近状态 |
| `sessions` | 列出所有对话及记忆规模 |

`save` 是“先存档”；`clear` 是“存档后再清出”；`restore` 不是整份倒回，而是按 `restoreMaxChars` 从尾部取最近的轮次/事件段，避免再次塞满窗口。恢复还会按步骤附带存档中的 `reasoning` 摘录（总数由 `restoreReasoningChars` 控制，默认 2000 字符、每步 ≤200、最新步骤优先），逐条标注「存档推理，非当前推理」——那是当时的“为什么”，不是当前推理。存档同时保存当时的工作集快照（`work_state`）；`restore` 最新页会优先恢复它（最多占本次预算的 40%），明确标为「存档时，非当前工作集」，`before` 翻页时不重复，旧存档无此字段时保持原样。

`search` 的语义通道按「上下文检索方式」解析，并且只给 `context`/`staging` 的原文建立独立索引（`context-rag/`）；知识库索引（`rag/`）不受影响。本机 Embedding 模型在首次语义检索时后台建立索引，外部模型必须由 `index` 或面板显式建立；索引缺失、模型不可用或条目过期时按存储回退词面 BM25，输出会说明回退原因。索引仍受 `ragMaxDocs` 上限控制，默认只收最新的若干条。

### 4.4 `aim_decide`（默认 full，记录型审查）

对高风险或不可逆操作做正反合记录；它**只提供咨询，不构成实际执行授权**。常规活动不需要模型调用这个工具，默认由 4.4.1 的自动记录接管。

- `risk=low/medium` 在显式声明 `irreversible=false` 后只记录；缺少 `irreversible` 返回 `needs_more_info`；
- `risk=high` 不再按理由字数放行；
- `irreversible=true` 直接拒绝（任何风险等级）；
- `irreversible=false` 必须给出 `recoverable_via`；
- 缺字段返回 `needs_more_info`；
- 结果写入 `decisions`，包含正题、反题、结论、风险、可逆性、恢复路径和 `authorization: 'advisory-only'`；
- `risk` 是调用方自己的标注，审查门只能校验结构化字段是否自洽；把不可逆操作同时标成 `low` 和 `irreversible=false` 属于威胁模型边界（审查记录仍保留声明的 risk 与 auto 闸门）。

### 4.4.1 自动执行记录

除了 `aim_decide` 的正反合审查，每次 `turn/end` 只要本轮调用过工具，就会自动往 `decisions` 写一条 `outcome: observed` 的记录：

- `decision`：第 N 轮、工具调用次数与名称分布、修改了哪些本地文件、失败次数；
- `reason`：完整工具/文件清单与风险推断说明；
- `tools` / `files`：结构化的工具计数（含失败数）和读取/修改文件列表；
- `risk_level`：按工具类型和 shell 命令位置推断（`rm`、`git rm` / `git mv`、`Remove-Item` 等删除/移动/终止操作 = high，写文件 = medium，只读 = low）。参数里的 `format`、`rm`、`kill` 不会命中；会展开 `sudo`/`env`/`nice`/`timeout`/`busybox`、shell `-c`、`xargs`、`find -exec` 和 `$()`/反引号替换。**不解析 shell alias/function 或未知包装器**，可能漏报；活动风险是审计提示，不是安全门禁；

它是“做了什么”的执行审计，不占用正反合审查，也不会被 `promote` 提炼进知识库；同一轮重复落库会按 `session + turn` 覆盖同一条。`autoDecisionLog: false` 可关闭。

两类记录靠**显式字段**区分，不靠文件名前缀：

```json
{ "origin": "review", "record_type": "review" }   // aim_decide 写入
{ "origin": "auto",   "record_type": "activity" }  // turn/end 写入
```

- `store.decisionRecords()` 默认只返回 `review`；`{ includeAuto: true }` 看全部，`{ onlyAuto: true }` 只看活动。
- `decisionStats()` 返回 `byOrigin: { review, auto }`；`status.decisions.byOrigin` 同形。
- 旧记录没有 `origin` 时按 `kind: 'turn-activity'` 或 `decision_auto_` id 前缀识别（`isAutoDecision()`），行为不变。
- 保留策略仍是两套：`decisionRetentionDays` 只管复盘，`autoDecisionRetentionDays` 只管活动日志。

面板「决策」页按两类分栏展示：**常规**（`origin: auto` 的自动执行记录）与**风险**（`origin: review` 的正反合审查）。两类共用 `decisions/` 目录，但类型在数据里，不在路径里。

### 4.5 `aim_ask`

调用任何 OpenAI 兼容 HTTP API。

| action | 作用 |
|---|---|
| `chat` | 一次性补全 |
| `embed` | 取文本向量 |
| `rerank` | 按 query 给候选文档打分排序 |
| `models` | 列出服务端模型 |
| `probe` | 连通性检查；`deep=true` 顺带探测 embed/rerank |

`chat` 可通过参数 `sources` 带编号来源，结果附来源对照和调用记录；`sources` 不是 action。

它主要服务于 Embedding / Rerank：

- 三层记忆的“外部模型”模式靠 embed + rerank 工作；
- RAG 也靠它们；
- `chat` 默认走外部端点；若在面板显式选中了本地 Chat 模型，也可由本地 `llama-server` 提供，但不会为它自动下载或启动模型。

### 4.6 `aim_repair`

DSH 会话日志体检与修复。

DSH 把每个对话写成 `session.v4.jsonl.zstd`。其中一条事件结构不合规，DSH 的 reader 会拒绝整个对话，常见报错是 `stored log is corrupt`。

| action | 作用 |
|---|---|
| `scan` | 扫描会话日志；默认只读头部 |
| `repair` | 备份后修复一份日志 |
| `compact` | 只重排**结构有效**日志的 zstd 帧，缩小物理体积；事件不改 |
| `doctor` | 跨日志 / workspace 索引 / 投影缓存体检，可选批量修复 |

修复策略：

- **identity**（`auto` 里最先尝试）：只给缺身份的消息补 `id`/`role`，事件、序号与正文一律不动；缺 `source`/provider 这类补不了的日志会退回 `salvage`/`truncate`，不会造内容；
- **salvage**：把旧版插件写入的游离 `developer/message` 改写成等价的 `user/message` notice；
- **truncate**：截断到第一处结构违规之前，并补写 DSH 自己的收尾事件。

深度体检除了格式校验，还会按 DSH reader 的规则逐条检查消息身份（`id`、`role`、`source.kind`、`content`）：格式校验器接受没有 `id` 的消息，只看它会把这种日志报成「正常」，而对话打开时会被拒（`lacks an identified message`）。

安全措施：

- 修复前先备份；
- 原子替换；
- 写回后复验；
- 正在进行的对话拒绝就地修复：当前对话和另一个标签页里仍在生成的对话都算，面板按运行时的活动回合判断；
- 写回前按内容指纹（`mtime + size + sha256`）复核，规划期间被追加/替换/删除就放弃，不用旧快照覆盖新事件；`compact` 同样受保护；
- 默认只预演，`apply=true` 才写回；
- 截断确认会明确显示“将丢弃 N 条事件”；
- 深度体检是显式动作，不是打开页面自动跑；
- zstd 解压使用异步路径，避免冻结事件循环；
- 扫描结果按 `mtime + size` 缓存；
- 诊断页显示实际使用的是 DSH 内置校验器还是本地回退校验器，以及回退原因。

会话日志修复依赖 Node 的 zstd，插件要求 **Node 22.15+**，因此该功能默认可用；诊断页仍会在运行时缺少 zstd 时明确标记。

---

### 4.7 `aim_api`

管理接入 DSH 本体的云端模型 API，而不是插件自己的检索模型。它通过 DSH 的 `configEditor` 写入 `@deepseek-ai/dsh-llm-pi-ai` 的 `providers`，并把 API Key 存进 DSH 凭据库；保存后 provider 会出现在 DSH 模型选择器，适合中转站、公司网关和有限额/并发限制的云服务。`list` / `models` 只读可直接用，`save` / `remove` / `limits` / `select` / `test` 需要 `capabilityApi`。限额按精确 `provider/model` 设置，默认关闭；可从模型下拉框选中一个模型后单独配置 RPM、RPD、TPM、TPD、ITPM、OTPM、并发和 QPS，只有开启的模型才在 `llm/stream` 入口等待，其他模型完全不受影响。同一行还能填**上下文上限**（tokens，默认 0 = 跟随 DSH）：不同模型的最大上下文不一样，而自定义 provider 往往没有模型目录条目，DSH 报告的窗口可能是默认值；填了就以它作为本插件判断上下文占用的分母（达到 `contextUsagePercent` 时清出并载入任务续接包）。它和限流互相独立——填它不会开始限流，关掉限流也不会丢。切换模型时走当前会话的 `agent.model.select()`，不写部署默认值；下一条用户输入前强制走一次与 50% 上下文相同的硬重置 + 任务简报重载，把当前任务交给新模型，即使压力条件未满足也执行。面板「设置 → 模型 → API（云端模型）」还提供与 DSH 本体模型栏双向同步的模型选择器。

## 5. 上下文清理与恢复

### 5.1 手动 `clear`

手动清理按话题相似度选择：

- 最近 `keepRecentTurns` 轮始终保留，当前轮最近 `keepRecentSteps` 步也始终保留；
- 老轮次按话题相似度选择，低相似度才清出；
- 当轮仍在执行时，绝不作为清理候选；
- 清理前先完整存档；
- 被清出的轮次随时可用 `restore` 调回；
- 单次受 `maxClearTurns`、`minClearChars`、`maxClearChars` 约束。

### 5.2 每 N 轮自动整理

`autoEnabled=true` 时，每个 `turn/end` 检查：

- 每 `autoEveryRounds` 轮触发一次；
- 执行轮次摘要、归档；
- 可选提炼知识；
- 再按话题相似度清理。

完整机制（相似度打分、存档与恢复、调参、能力边界）见 [上下文清理机制](context-clearing.md)。

### 5.3 上下文占用阈值

当实测上下文占用达到 `contextUsagePercent` 时，走**硬重置**：

- 在下一次模型请求前，把已完成轮次全部存档并清出；
- 当轮仍在进行时不会被清；
- 工具调用/结果对不会被拆开；
- 只重新载入当前请求和最近进展；
- 如果这一轮已经结束、没有下一次请求，则在 `turn/end` 直接全部清出；
- 硬重置不受 `minClearChars`、`maxClearTurns` 的常规裁剪限制；
- 手动 `clear` 仍按相似度选择，不强制全清。

自动触发需要 `autoEnabled=true`。

### 5.3.1 云端模型与本地模型的上下文配置

云端模型按 token 计费，上下文策略优先省钱；本地模型没有按 token 计费的压力，优先保留足够的工作上下文。`contextModelMode` 默认 `auto`：按当前对话路由的模型判断，provider 的 base URL 是本机/内网地址或来自已知本地引擎时应用本地配置，其余应用云端配置，无法判断时按云端处理；也可在面板「设置 → 常规与存储 → 本地模型上下文」强制云端或本地。云端沿用 `autoEveryRounds=5`、`contextUsagePercent=50`、`contextMaxTokens=60000`、`keepRecentTurns=2`、`keepRecentSteps=3`、`restoreMaxChars=12000`；本地默认 `localContextUsagePercent=85`、`localContextMaxTokens=0`、`localContextAutoEveryRounds=0`（只按占用阈值清理）、`localContextKeepRecentTurns=4`、`localContextKeepRecentSteps=6`、`localContextRestoreMaxChars=24000`、`localContextRestoreReasoningChars=4000`。两套配置按会话当前模型分别生效，`aim_context status` 显示当前判定与预算，面板总览标出当前云端/本地档位并用实际生效的清理阈值与保留轮数显示。

### 5.4 任务续接

自动清理后，不是只留一条“已清理”的空提示，而是重新载入：

- 当前请求；
- 最近进展（会随保留的新进展刷新，不冻结在第一次清理时）；
- 结构化工作集（已改文件/最近命令/待办清单/待处理/用户约束）和已钉住内容；
- 可见范围内待确认知识的数量（有才出现，并说明不自动写入）；
- 以及必要的任务锚点。

任务锚点、最近实质用户补充、最近进展和上一任务快照保存在会话的 `contexts/task-state.json`，结构化工作集和 pin 保存在 `contexts/work-state.json`，插件重载后仍能恢复；短的独立新任务会替换锚点并清空旧补充、旧进展和旧工作集，但旧任务及其工作集/pin 会保存为上一任务快照，显式“继续之前的任务 / 上一个任务”可以切回，短任务也保留为上一任务。纯“继续/不要跑偏”不会覆盖原任务；显式“新任务 / 换个任务 / 另一件事”优先于跟进线索；长任务中引用当前任务的追加要求（“这次……以及……”“另外……”“记得……”）保留原锚点并显示为“最近用户补充”。工作集包含已改文件、最近命令、待办清单（取最新 `todo_write` 的未完成项）、失败/待处理和用户约束，每次清理前从会话事件自动刷新，也可用 `aim_context action=workstate/pin` 显式补充；清理/保存存档时会把当时的工作集写入存档记录，之后恢复旧存档（包括切换到另一任务后）仍能看到当时的工作现场，而不是只拿到当前任务的工作集。这样清理完还能继续当前任务，而不是从零开始。

### 5.5 请求锚点

当系统检查点消息到达、而当前步骤没有新的真实用户请求时，插件会追加一条很短的内部提示，提醒模型上一轮真实用户请求，避免答非所问或重复历史回答。

有新的真实用户输入时，不注入旧锚点。

单轮工具步骤达到 16 的倍数（16、32、48…）且本轮没有清理、窗口里也看不到当前任务时，另加一条低频“长步骤任务提醒”，重申持久化任务锚点、最近用户补充和未完成待办；它明确不是新请求，只保留一份并在下个间隔原地刷新。该提醒与请求锚点共用 `requestAnchor` 开关。

### 5.6 便条不是用户原话

清理便条、请求锚点、任务续接都由插件写入：

```text
source.kind = ai-for-memory
form = notice
```

它们对模型可见，但：

- 不进入 `turn.user`；
- 不会被 `promote` 当成用户规则；
- 不会被知识库误当成“用户确认过的事实”；
- 旧存档里没有 source 标签的已知便条前缀也会在提炼时过滤。

### 5.7 自动快照

`autoSnapshot` 默认开启：

- 每 `autoSnapshotEvery` 轮保存最近上下文窗口；
- 超过 `autoSnapshotMax` 时按相似度清理旧快照；
- 相似度高的旧快照先删，差异大的保留；
- 自动快照与自动整理开关独立。

### 5.8 保留策略

- `stagingRetentionDays`：删除已归档的旧过程记录文件；
- `contextRetentionDays`：上下文存档保留天数，0=不自动删除；
- `decisionRetentionDays`：决策记录保留天数；
- `autoDecisionRetentionDays`：只删除 `decision_auto_*` 每轮自动活动记录（默认 30 天，另保留最多 2000 条），审查记录不受影响；这类记录不进入检索结果；
- 保留清理每天检查一次，即使自动整理关闭也会执行。

### 5.9 历史上下文语义检索

`aim_context search` 和 `aim_search` 在知识为空时的历史回退，先在「上下文检索方式」允许时查询 `context-rag/`，再回退词面 BM25。索引按存档轮次/过程记录建块，不使用知识的去重合并，保证近似轮次也能单独找回；每条结果仍指向 `context_id`/轮次，可直接 `restore`。索引分片只保存向量、哈希和位置，不复制对话正文；本机 Embedding 的索引会自动建立/刷新；外部 Embedding 只由显式 `aim_context action=index`（或面板「历史上下文语义索引」）建立，避免写记忆时静默上传原文。

---

## 6. 检索

### 6.1 本地检索

没有模型时的本地默认：

- **BM25**：关键词精确匹配；
- **128 维哈希向量**：无需模型，确定性地做近似语义匹配；
- **RRF**：两路结果按排名融合，而不是把不同量纲的分数直接相加；
- 置信度、来源确认状态、最近使用权重作为有界修正。

面板另有只读 `/search/hits`：返回命中文档的 `session_key`、`doc_id`、分数和分类，供知识表格按结构化命中过滤；模型工具 `/search` 仍返回带披露和来源说明的文本。

### 6.2 渐进披露

默认只返回查询附近的摘要：

```text
text          摘要
text_chars    全文长度
text_truncated 是否截断
```

只有显式 `detail=full` 才返回完整正文，避免一次把多篇全文倒进模型上下文。

摘要定位优先使用多字词/中文二元组，避免被单个汉字拉到文档开头。

`applyDisclosure` 只做降级：`search()` 与它共用同一份 `summarizeHits`，对已经是摘要的结果幂等；`detail: 'full'` 是直通——摘要里只有 preview 和 `text_chars`，无法还原全文，需要全文时用 `search(..., { detail: 'full' })`。

### 6.3 缓存

检索缓存全部是 LRU（命中会刷新顺序），分三层：

- **逐文档 tokens/向量**：按 `doc_id + updated_at + revision` 缓存；写一篇只重算受影响的一篇；
- **倒排索引原地增量更新**：索引保留每篇文档的 postings 快照，写一篇只移除并重加这一篇的 postings，删除同样按文档回收，不再每次 O(全库 token) 重建；
- **库级向量表**：由逐文档向量拼装，同样按文档增量更新。

两个库级缓存由内存热交换层（[`lib/hot-swap-cache.js`](../lib/hot-swap-cache.js)）管理：同时受条数（12）和字节预算（64 MB，估算值）约束，超预算按 LRU 换出，下一次检索再从 JSON 文档重建（逐文档 tokens 缓存仍在，重建只重扫一遍文本）。

热交换层有**常驻下限**：至少保留当前正在用的库（`minEntries` 默认 1），即使它自己就超过字节预算也不会被换出；否则每次检索都要重建整张倒排索引，延迟会从几十毫秒退化到秒级。需要更大工作集时可提高下限，代价是 `stats().bytes` 可能高于 `budget`——下限优先于预算，这是有意的。换出只丢弃内存对象，不做磁盘序列化，JSON 源始终是权威副本。

缓存键是 `(库根, 分类)`，不同 MemoryStore 或分类各用各的索引，不会互相覆盖。`cacheMode` 是内部/测试开关：`document` 只跳过库级向量表，倒排索引在所有模式下都走增量。

#### 6.3.1 数据热层

上面是“索引”加速；知识正文和上下文归档还有一层**数据热层**，解决上下文清出后频繁 `aim_search` / `aim_context search` 反复读文件的问题：

- `fileJsonCache` / `fileJsonlCache`：解析后的 JSON/JSONL 对象，各 32 MB，常驻下限 8 / 2 条；
- `hotDataCache`：64 MB，缓存解析后的知识文档、上下文归档列表行、完整归档记录和 `episodeDocuments()` 语料；
- 所有条目都带文件的校验指纹：`mtime + size + ctime` 加本进程写代数；小文件（≤64 KiB）再加内容摘要（Windows 的 `ctime` 是创建时间，改写不会动它，所以摘要才是等长改写的可靠判据）。同一次 `mtime` tick 里的等长改写不会让缓存继续返回旧解析结果；文件被本地写入、导入或外部编辑后，下一次访问只重建变化的那一条；
- 命中时不再解析 JSON；大文件只做一次 `stat`，小文件多读一次字节算摘要；未命中才落回磁盘。换出、进程退出或突然断电都只丢这层加速副本，`knowledge/*.json`、`contexts/*.json`、`staging/*.jsonl` 仍是权威数据；
- 这一层不参与写入、不做持久化，也不改变检索结果；它只减少重复 I/O 和重复解析。`__hotDataCacheStats()` 可查看命中/换出情况。

数据热层默认是**按需填充**：进程刚启动、或条目刚被换出后的第一次读取仍要解析 JSON。`lib/prefetch.js` 因此加了一个**按用户行为预取**的前置步骤：

- 预热有两个时机：`turn/start` 后约 1 秒（模型还在想第一步时，上一次读过的东西最可能被第一步工具重新检索）；`turn/end` 后约 1.5 秒（此时归档刚写完，最新的存档最可能被 restore），且不再有别的轮次在跑；同一根目录的排程会合并，不会每个工具步骤都跑；
- 预热内容只有两类，按 `knowledge/_usage.json` 与本对话的 `context-ranges.json` 推导：本对话**实际读过**的知识文档（时间越近越优先，重复读的排在只读一次的前面；频次因子最多 3×，旧热点不会压过刚用过的内容），以及**最近写过**的上下文存档（续接/继续任务时最可能被 restore 的几份）；
- 单次有预算：`prefetchMaxBytes`（默认 8 MiB，0=关闭）、`prefetchMaxDocs`（默认 24）、`prefetchMaxContexts`（默认 2）；单条超过 2 MiB 的直接跳过。预算不是缓存容量，缓存仍是原来的 64 MB；
- 预热用 `peek()` 判断是否已热，不计命中/未命中、不刷新 LRU 顺序——预热不是一次真实读取；命中条目的 `mtime + size` 不符合的仍会被重建，guess 错了只多一次解析，不影响正确性；
- 行为指纹（用量文件与 `context-ranges.json` 的 `mtime + size`）没变且距上次预热不到 5 分钟时会跳过，避免连续短轮次重复解析同一批文件；
- `hotPrefetchStatus()` 返回每个根目录的上一次预热结果（篇数、字节、耗时）与待执行队列；`flushHotPrefetch(root)` 可立即执行（测试/退出前），`cancelHotPrefetch()` 在插件卸载时清理定时器。

### 6.4 SQL 通道

`aim_search` 的 `route` 可以走只读 SQL：

- 计数、分组、精确 doc_id、最近 N 条等问题走 SQL；
- 模糊/开放性问题走向量/BM25；
- 混合问题用 SQL 出统计、向量补相关文档；`category` 参数（或问题里明确写出的分类）以及问题里写出的标签/来源，会同时约束 SQL 视图和 RAG/BM25 补充通道，范围会在输出里说明；
- 混合输出明确“统计/精确事实以 SQL 为准”，并披露 RAG 未启用、索引过期或回退本地的原因；
- SQL 翻译失败回退向量，向量零命中可反向用 SQL 兜底。

混合路由的硬过滤边界：问题里能解析出的 `category`/标签/来源会同时应用于 SQL 和补充检索；工具参数只提供 `category`（没有独立的 tag/source 参数）。无法稳定解析的标签/来源不要靠 hybrid 猜测，直接用 `route=sql` 或更明确的问法。SQL 列表已返回的文档不会再在补充段重复；COUNT/GROUP 聚合没有 `doc_id` 时，会按同一范围列出最多 `top_k` 篇最新文档并标注覆盖数，避免“统计有 2 条、补充只出现 1 条”；问题里若有“端口冲突”这类主题词，则不做全范围列表，交给排序后的补充检索。`统计X并给出相关文档` 这类没有数字但统计意图明确的问法会生成 COUNT 计划并进入 hybrid，不需要显式 `route=sql`。

输出会带 SQL 参数，空结果明确写“该过滤条件下 0 行”，不把参数写错伪装成“知识库为空”。来源过滤把网页/本地等文案映射到真实 `source` id（web/user…），未知来源不生成 SQL；分组按实际维度加确定性 `LIMIT`。最近 N 条的主题保留数字，用 `instr` 精确匹配而不是 LIKE 通配。JSON 仍是底座，SQL 只是派生视图。

### 6.5 RAG

RAG 索引建立在知识库上：

- 四种检索方式：本地算法（BM25 + 哈希向量）、Embedding 语义（单模型）、Embedding + Rerank（双模型）、自动（按本机模型选择）；全局默认，知识库/上下文清理可单独覆盖；
- 分片存储，只在内容变化时重写对应分片；
- 支持 Embedding + Rerank；
- 启用 RAG 时（真实 Embedding/Rerank 模型）默认用 RRF 与本地 BM25 融合；每个文档按实际命中通道数做平方根归一化，避免单通道强命中被双通道平庸命中压掉；usage/confidence/unverified 先验在通道内应用。无模型默认 BM25，不走 RRF。外部基准的旧等权 RRF 数字不能直接套到当前实现；`ragFusion=dense` 已接线，可显式切换为只用语义通道（不融合本地 BM25），默认仍是 `rrf`。2027-01-01 的真实 Qwen 开发集复核里 dense 的 R@1 为 80% 对 RRF 60%，但随后 8 条 held-out wave 3 上 dense 与 RRF 的 R@1 都是 75%、trap R@1 都是 0%，dense 没有稳定优势，因此尚未切换默认；
- 索引按 embedding 空间记录模型与地址，避免混用不同模型/维度的向量；
- 本地 Embedding 使用稳定的 `local:<model>` 身份，llama-server 重启换临时端口不会让索引失效；
- 超过 600 字符的长文档按 360 字符切块（相邻块重叠 80 字符，优先段落/句子边界），每个块单独嵌入；
- 检索时返回父文档，但只用最匹配的块参与排序、重排和摘要定位；
- 索引 manifest 版本 4；版本 3 的旧索引仍可读，下次重建自动升级，不会因升级把已有索引读空；
- 语义去重是索引级过滤，不改知识库本体，BM25 仍然看得到全部文档；
- 去重比较使用单位向量点积，并在长循环中主动让出事件循环。

### 6.6 长文档切块/去重

知识库大多是短结论，但导入的报告、事故日志和 wiki 页面可能长达数千字符。长文档不再作为一个整体参与排序：

- 超过 600 字符按 360 字符切块，优先在段落/句子边界切开，相邻块保留 80 字符重叠；
- 本地 BM25 用最匹配的块计算词频和长度归一化，避免“一段命中被整篇稀释”；
- 哈希向量也按块计算，取与查询最接近的块；摘要从命中块开始，而不是从文档开头；
- RAG 逐块嵌入、逐块重排，最终仍按父文档返回一条结果，并带 `chunk_index` / `chunk_start`；
- 语义去重仍按整篇文档做，保留最新代表；
- 知识库里不删除任何重复文档。

---

## 7. 知识库

### 7.1 分类

归档层固定 7 类：

```text
ui_facts
action_logs
decisions_reasoning
ui_maps
errors_fixes
behavior_tristate
snapshots
```

知识分类可以自由填写；`incidents` 是独立事故类型；网页来源会归到 `external_sources`。

### 7.2 一条一句

知识库要求：

- 一条一句可复用的结论；
- 必带分类；
- 尽量带出处 `url` 或 `source`；
- 不写密钥、令牌或用户没说过的事实；
- 标签最多 8 个；可传字符串数组或逗号分隔字符串，非字符串项会丢弃；
- 置信度 0~1；接受数字或数字字符串，无法解析的值会报错。

### 7.3 来源与确认

- 用户给的：来源 `user`，可直接视为已确认；
- 网页/推理：来源 `web` / `reasoning`；
- 模型自己写的：`provenance=model`、`verified=false`，检索降权；
- `source` 缺失或拼错归一为 `unknown`，按模型自述处理，不会因为少传参数变成已确认事实。

### 7.4 冲突与更新

新知识可能与已有知识相近但不同：

- 高度相似、数字/URL/开关都没变：合并为同一条，追加证据；
- 高度相似但数字/URL/开关变了：视为更新，先询问；
- 相似但不完全一样，或 Subject 相同但断言相反（默认开关、令牌要求、唯一性、可见范围、绑定地址、归档语义、恢复预算、导出授权）：返回冲突，先问用户。后者由 `lib/claims.js` 的确定性 claim 检查补充，不要求 lexical Jaccard 达到 0.55；
- 检索时顶层候选若仍有历史遗留的相反断言，结果带 `claim_conflicts`（含冲突类型与共享 Subject），相关命中标 `⚠ 语义冲突`；本地 BM25/vector/hybrid/FTS5 与 RAG 融合路径都会检查并提示，这是**未解决的冲突**，不是让排序选边；
- `promote` 发现值变化时只在结果里列出，不自动改写；同时把提议放进面板「待确认知识」队列，避免等用户决定时提议随上下文一起消失；
- 被拦下的写入记一条到 `knowledge/conflicts.jsonl`（只读审计），同时进入面板「待确认知识」队列：知识库页显示最近冲突与未确认数，`aim_memory status` 报未确认数；确认覆盖后自动标记为已确认；
- 用户确认后，传原 `doc_id` + `confirm=true` 覆盖正文，并写入 `changes` 审计。
- 可选审核队列（`knowledgeReviewQueue: true`，默认关闭）：自动整理发现的新知识不直接写入，而是进入面板「待确认知识」，可接受、改正后接受或忽略；接受后写入已确认知识并复用同一 `source_ref` 账本，忽略则消费该来源，重复整理不会再次弹出同一条候选。已有事实的更新、`remember`/`learn` 被冲突闸门拦下的写入也进入同一待确认队列（`conflicts.jsonl` 仍只做审计），用户可在之后的面板会话中处理。
- **明确要求的即时捕获**（`autoCaptureExplicit: true`，默认开启）：用户说“记住… / 以后必须… / 我们约定… / remember…”时，首步就进入同一待确认队列，不依赖模型调用 `aim_memory`、也不等下一轮自动整理；只在用户消息里匹配明确要求，问句不捕获；接受前不可检索，接受后按用户确认事实写入。

### 7.5 删除与确认

- `forget` 按 doc_id 或前缀删除错误知识；
- 确认一条知识会保留原 id 与证据链，清除“模型自述”标记；
- 面板支持单条确认、批量确认、撤销确认；
- 支持按分类、来源、确认状态、时间、置信度、命中次数、权重筛选和排序。

### 7.6 导出

`aim_memory_admin action=export`：

- `knowledge`：JSON 或 Markdown；
- `sql`：完整 SQLite 数据库；
- `rag`：RAG 向量索引；
- 可多选；
- 可导出到另一块盘的目录，避免磁盘满时先写本机。

JSON 导出是无损副本，保留证据、来源、确认、变更等全部字段。面板的“全部对话”范围可合并导出所有可见对话 + 共享层：知识文件每篇带 `conversation_key/label/scope`；SQL/RAG 仍要求单个对话或共享层。

完整快照可在面板按本机文件路径导入：先预演，再选择跳过或覆盖已有条目；写入前会备份目标记忆层的 JSON/JSONL，写失败时回滚。全量快照会逐个导入其中列出的对话与共享层，如果后面的对话失败，前面已导入的存储会按各自备份回滚；SQLite/RAG 属于派生视图，导入后会按现有配置重建。`aim_memory_admin action=import` 提供同样的后台入口，但只针对当前对话/共享层，且默认预演，需 `apply=true` 和删除权限。

**完整快照**：面板知识页的「一键完整快照（JSON）」不经过 `aim_memory_admin action=export`，直接下载当前范围的原始 JSON/JSONL：六个准确性层（`staging`、`archive`、`knowledge`、`decisions`、`snapshots`、`contexts`）加用户层 `user`（共享范围是该记忆根的共享画像，每个对话范围是该对话自己的画像），外加 `schema.json` 和 `format_version`。它不在导出时裁剪字段，不包含 SQLite/RAG 派生索引，文件是缩进过的纯 JSON，脱离插件版本也能读；在“全部对话”范围，顶层是 `scope: "all"` 和 `conversations[]`，每项保留自己的六层记录。快照可能包含完整对话和配置上下文，按敏感数据保管。导出沿用会话可见性规则（self/public/viewers），超过 `maxMemoryExportBytes`（默认 64 MiB）时返回 413，不会同步构建超大对象。`counts.archive` 与面板一样按 `dedup_id` 去重；`counts.staging` 是原始层大小，去重后的证据总数看 `counts.uniqueEvidence`，不要把 staging 与 archive 直接相加。

### 7.7 SQLite 镜像

`knowledgeBackend=sqlite` 时：

- JSON 仍是 canonical 底座；JSON 人工修正优先于镜像，恢复过期知识会同步重建 SQL/FTS 行；
- SQLite 是派生只读镜像，用于 SQL 查询；主表和 FTS 的写入在同一事务里，启动时按正文 token 签名检测并重建不一致的 FTS，而不是只比较行数；
- 镜像同时维护 `knowledge_fts` FTS5 表（预分词：中文单字 + 双字、英文词），`aim_search` 可用 `mode=fts5` 走这个索引，中文双字查询也能命中；
- 没有 `node:sqlite` 或 SQLite 未编译 FTS5 时自动回退 JSON；诊断页会分别探测 `node:sqlite` 和 FTS5（含失败原因），`mode=fts5` 会明确报错，提示改用 `knowledgeBackend=sqlite` 或 `bm25`。

### 7.8 文件绑定与事实复核

`aim_memory action=remember/learn` 可带 `paths[]`（最多 8 个本地文件），记录 `watch_paths`、`watch_state`（mtime/size）和 `watch_checked_at`。检索时文件变化或缺失的条目会带「关联文件已变化（待复核）」标记，面板知识卡片显示红标；条目仍可搜索，但**不会进入记忆触发便条**，避免过时约定被自动当成当前事实。`aim_memory action=revalidate doc_id=...` 刷新复核指纹，不改正文和修订号；`remember` 确认更新、或传 `paths: []` 可刷新/清除绑定。检测是低成本 mtime/size 启发式，不保证发现保留时间戳的等长改写，也不自动改写结论。

---

## 8. 本地模型与推理引擎

### 8.1 模型目录

用户配置从：

```text
$DSH_HOME/ai-for-memory/models/
```

读取。插件自带的 `models/` 只是可选扫描源；更新插件不会保留里面的 `model.json`。

模型不在默认位置时，在「设置 → 模型 → 模型与引擎」填「额外模型目录」（绝对路径），插件会先扫描它。`llama-server` 不在 PATH 时，同一个区域可以填可执行文件或 llama.cpp 的 build 目录；模型 `model.json` 里的 `binary` 优先于这个全局值。

目录结构：

```text
models/
├── Embedding/bge-m3/
│   ├── model.json
│   └── bge-m3.gguf
├── Rerank/bge-reranker/
│   ├── model.json
│   └── reranker.gguf
├── Chat/qwen3-8b-instruct/
│   ├── model.json
│   └── qwen3-8b-instruct.gguf
└── Loose/
    └── some-model.gguf
```

`Vision`、`OCR`、`Speech`、`Sparse`、`Classifier`、`Draft`、`Routing` 以及任意自定义目录都是**预留占位分类**：可以提前建目录、放 `model.json` 或 `.gguf` 占位，扫描器和面板会显示，但当前没有调用方消费，插件不会为它们启动推理，也不影响 Embedding / Rerank / Chat 的解析与可用性。

### 8.2 本地引擎

插件不下载权重，也不在 Node 进程里做张量推理。它按 `model.json` 启动 `llama-server`：

- Embedding：`--embeddings --pooling cls`；
- Rerank：`--reranking --pooling rank`；
- Chat（可选）：不传 `--embeddings` / `--reranking` / `--pooling`，按因果模型生成文本；
- 支持 `ctxSize`、`port`、`binary`、`startupTimeoutMs`、`extraArgs`；
- `ctxSize` 默认 2048（Chat 默认 8192，因为要生成文本），可在面板调整；过大的 ctx 会白占常驻 KV cache；
- 自动端口冲突时换端口重试最多 3 次；显式端口不重试；
- 启动前写 `.engine.lock/<model>.json`（含本 profile 的 `owner`），插件重启后只接管本 profile 的锁；锁文件丢失时只扫描当前 DSH 进程直接 spawn 的 `llama-server` 重新接管，用户手起或别的 profile 启动的进程不会被认领；Docker 运行方式的锁不记录 docker CLI 的 PID，而由容器名 + 插件标签确认身份，避免重载时把健康容器当成宿主机进程处理；宿主进程停止会先核对命令行里的模型路径和端口，PID 被系统回收时只清理过期锁、不杀无关进程；确认身份后才 SIGTERM / SIGKILL，只有确认死亡才删锁；
- 本地引擎由单一 `engineRuntime` 选择运行方式（`local` 默认 / `isolated` 宿主空临时 CWD+最小环境变量 / `docker` 用户准备的 Docker 镜像；隔离/容器式启动会增加兼容与性能成本）。面板「模型」与「llama.cpp」设置页顶部有唯一的运行方式选择器（本地 llama.cpp / 本地隔离 / Docker 容器），点选立即保存；它不会自动停止/重启已运行的引擎，未配置镜像时会提示并可跳转配置。GGUF 结构预检和 SHA-256 信任清单独立于此开关，始终执行：启动 `llama-server` 前先对权重做只读结构预检（`lib/gguf-guard.js`）：只接受 v2/v3，限制元数据键、字符串、数组、张量数量与维度，拒绝截断、越界张量偏移、重复/路径样式的键和张量名；首次启动会把 SHA-256 记录到私有信任清单 `$DSH_HOME/ai-for-memory/gguf-trust.json`，之后文件内容变化会拒绝启动，确认替换来源后用 `npm run gguf:trust -- approve <file>` 重新批准（`list` / `forget` 可查看/移除）。信任清单以模型文件的**完整路径**为键（Windows 忽略大小写），不是模型显示名或文件名：同名但不同目录的两个模型各有独立记录，用户改其中一个不会影响另一个；同一路径被用户替换时需显式重新批准。Docker 模式下插件只调用 `docker` CLI，不下载/构建镜像也不要求宿主安装 llama-server；只有当前模型 GGUF 文件只读挂载到 `/models/model.gguf`，llama-server 以 `--host 0.0.0.0` 在容器内监听、端口仅发布到宿主 `127.0.0.1`，其他宿主文件（包括其他模型和记忆目录）不会挂进容器。用户须自行准备镜像（含 llama-server）和白名单内的运行参数（如 `--gpus=all`、`--memory=8g`）；`--privileged`、额外挂载、host 网络等不在白名单，一律拒绝。`local` 时以模型目录为 CWD 并继承当前环境。`isolated` 仍只是启动/进程层面的隔离；Docker 模式提供容器文件系统边界，但依赖 Docker、镜像与 daemon 的安全，且默认 bridge 网络仍可能出站访问，不能发现首次批准前就已投毒的权重或结构合法的后门；
- 面板「llama.cpp → 高级设置（model.json）」可改模型类型、权重相对路径、ctx-size、端口、pooling、启动超时、binary 和 `extraArgs`，不用手写配置文件；
- 启动失败保留 stderr/stdout 尾部和实际启动命令，面板显示诊断提示。

### 8.3 自动路由

当运行中的本地 Embedding / Rerank 引擎存在时：

- 对应端点配置为空，或指向本插件启动日志里记录的旧 loopback 端口：自动使用运行中的本地引擎；
- 显式配置的云端地址优先，不会被本地覆盖；用户显式填写的其他 loopback 服务（如 Ollama 11434、LM Studio 1234）也保留，插件只在能确认该地址是自己旧引擎端口时才替换；
- 两个本地模型都运行、且没有配置外部端点时，自动模式使用 RAG；只有 Embedding 运行时用单模型语义通道；
- 本机 Embedding 引擎就绪但知识索引尚未建立时，首次 `aim_search` 语义检索会先回退词面，并在后台自动建立本机索引（只针对 llama.cpp 本机引擎；外部端点仍需显式 `index`，不会自动上传）；
- `aim_ask`、RAG、promote/archive 等走 Embedding/Rerank 的路径都会使用这套路由。

本地模型可以是 Embedding、Rerank 或 Chat，三者互不冒充：Embedding/Rerank 引擎不会被当成 chat 端点，chat 引擎也不会被当成向量服务。Chat 是显式开启项——在「llama.cpp」设置页选中「默认 Chat 模型」之前，磁盘上的 Chat GGUF 不会被自动拉起，`aim_ask chat` 仍走外部端点。

### 8.4 会话日志修复的 Node 要求

- 插件本体：Node 22.15+；
- 会话日志修复：Node 22.15+（zstd）；
- `node:sqlite` 与 zstd 随 Node 22.15+ 提供，不再需要为旧运行时降级；

---

## 9. 面板

侧栏「AI 记忆」打开面板。

### 9.1 总览

- 七层规模卡片；
- 当前范围、工作区、对话、记忆目录；
- 上下文实时占用；
- RAG / 网络 / 知识存储状态；
- 最近过程记录；
- 会话日志健康摘要；
- 快速入口。

### 9.2 七层页面

每层有列表、详情、搜索、展开/收起、分页、导出、恢复等操作。

### 9.3 设置页

设置按功能分成五组、十四个分区：

- **常规与存储**：记忆目录、目录名、自动整理、自动快照、SQL、默认开放、上下文清理、SMB/NFS 网络根与网络锁等；
- **功能与工具**：toolsMode 与每个工具的「模型 / 整体」双开关；
- **当前对话**：对话名称、是否对其他对话开放、记忆文件夹；
- **检索**：全局检索方式与覆盖、RAG 索引、查询扩展、本地 rerank、LLM 改写；
- **自动注入**：热层预取、记忆触发（线索 / 报错 / 改动、命中上限、预算）；
- **技能库**：技能清单与读取、单条开关、导入本地目录、挂载/移除外部技能根；
- **模型与引擎**：额外模型目录、llama-server 路径、外部模型、Embedding/Rerank/Chat、连接测试、处理方式；
- **llama.cpp**：选择模型，调整 ctx-size、端口、pooling、启动超时、binary、额外参数；
- **API（云端模型）**：provider 列表、当前模型、token 限额、保存/测试/移除、API 能力开关；
- **MCP**：MCP 出口、工具白名单、地址、token、轮换与 MCP 能力开关；
- **外部 HTTP API**：开关、监听地址/端口、局域网/写入、主/只读 token、根与分类范围、top_k、外部 API 能力开关；
- **网络同步**：Git 同步开关、角色、remote、同步内容、初始化/提交/推送/拉取/探测；
- **高级与保留**：上下文预算、清理预算、知识上限、快照上限、保留天数、请求锚点、运行参数等；
- **权限与安全**：导出/删除/修复能力、本地会话校验器写入。

设置保存后自动重载插件并刷新，不需要手动重载。

### 9.4 诊断页

- Node 版本、`node:sqlite` 与 SQLite FTS5 探测（含失败原因）、Git、`llama-server`、模型目录、记忆目录可写性、gitignore、磁盘占用；
- **存储自诊断**：检查根目录、写权限、可用空间、不可读目录/文件、残留临时文件和 JSON 层解析错误；只读，不自动改数据。面板显示问题列表，也可用 `aim_memory_admin action=diagnose` 或 `npm run storage:doctor` 在工具/终端里运行；
- 知识命中次数与当前权重；
- 未命中条目优先显示，便于发现死条目；
- 对话磁盘占用与批量开放/关闭；
- 面板操作审计；
- 会话日志健康、校验器来源与回退原因；
- 快照并排对比。

### 9.5 文件操作

知识、上下文、快照条目可以直接：

- **打开 JSON**：在文件管理器中定位到具体文件；
- **下载全文**：下载原始 JSON，不受面板摘要截断影响。

### 9.6 操作审计

关键面板操作写入 `$DSH_HOME/ai-for-memory/audit.jsonl`：

- 确认/删除知识；
- 接受/拒绝待确认更新；
- 上下文保存/清理/恢复；
- 快照恢复；
- 保存配置；
- 批量开放/关闭；
- 清理保留期；
- 建 RAG 索引；
- Git 同步操作；
- 本地模型参数保存。

诊断页显示最近记录。

---

## 10. MCP 出口

面板可启用/停用 MCP：

```text
http://127.0.0.1:<DSH 端口>/ai-for-memory/mcp
```

- 只接受回环地址与可信 Host；
- 默认生成 `$DSH_HOME/ai-for-memory/mcp-token`，请求必须带 `Authorization: Bearer`；
- 也支持在面板设置自定义 token；
- 工具：`aim_roots`、`aim_search`、`aim_remember`、`aim_status`、`aim_context_list`、`aim_context_restore`；
- `aim_remember` 固定写共享层，标记 `source: mcp`，仍按模型自述处理；
- MCP 的 `serverInfo.version` 来自 `package.json`，不再手写版本常量；
- 不需要时在面板关闭 MCP 开关。

## 10.1 外部 HTTP API（NAS）

0.8.0 起提供面向 NAS/常驻设备的外部 REST API，使用独立监听器，不复用 MCP 的回环
Web 服务器：

- 默认关闭；需要 `externalApiEnabled`、`capabilityExternalApi`，绑定非回环地址还要
  `externalApiAllowRemote`；
- 首次开启生成 `external-api-token`，所有 `/v1/*` 路由要求 Bearer token；
- 默认只读；`remember` 需要 `externalApiAllowWrites`；可另设只读令牌 `externalApiReadToken`，并可用根白名单、单分类范围和 `top_k` 上限进一步约束；`GET /v1/capabilities` 可查询版本、角色和能力；分类范围令牌的 `/v1/related` 强制使用该分类并在分类子图上遍历；
- 端点：`/health`、`/v1/roots`、`/v1/search`、`/v1/related`、`/v1/remember`、`/v1/status`、
  `/v1/contexts`、`/v1/contexts/restore`；
- 同一监听器的 `/webdav/` 提供只读 WebDAV 视图，供 NAS 挂载查看；写操作仍走 REST；
- 不暴露 export/forget/repair，NAS 持有 token 也不能删除语料。

完整配置、curl 示例和 NAS 侧建议见 [外部 HTTP API](external-api.md)。

## 10.2 NAS 存储（SMB/NFS 挂载）

0.8.0 支持把记忆根放到已经挂载的 NAS 目录：

- `storageBackend: network` 才允许 UNC/网络根，并启用网络锁策略；
- `networkLockStaleMs` / `networkLockTimeoutMs` 控制跨主机锁的 stale 与等待上限；
- 异步锁会刷新 owner 心跳，避免慢 SMB/NFS 写入被其他主机误接管；
- 原生 WebDAV 后端不在这一版；WebDAV 请先挂载成 OS 目录；
- 仍然不是分布式数据库，多台主机不要同时编辑同一份语料。

配置与一致性边界见 [NAS 存储](nas-storage.md)。

---

## 11. 网络同步

每个记忆根目录可以单独配置 Git 同步：

- 启用/停用；
- 同步角色；
- remote（支持 `git@host:path`）；
- 可选的同步内容（避免把完整上下文存档推到远端）；
- 初始化仓库；
- 提交；
- 推送；
- 拉取；
- 变基本地提交（仅本地与主机分叉时显式恢复：干净工作区、冲突自动中止且不覆盖本地，成功后仍需上传）；
- 探测远端端口。

另有设备本地的可选自动同步（默认关闭）：每台设备可设置 1–1440 分钟的间隔，空闲/轮末、启动后和定时检查时先提交本地变化，再拉取（fast-forward only），最后推送；失败只提示、不自动合并。自动同步依赖导出权限，开关和间隔不会写入同步仓库。

同步配置保存在设备本地，不随记忆目录上传。

---

## 12. 数据目录

默认：

```text
<workspace>/.ai-for-memory/
├── staging/
├── archive/
├── snapshots/
├── knowledge/
├── decisions/
├── contexts/
├── exports/
├── sessions/
│   └── s_<hash>/
│       ├── session.json
│       └── staging/ archive/ snapshots/ knowledge/ decisions/ contexts/ rag/
└── rag/
```

`root` 可以：

- 留空：跟随工作区，使用 `.ai-for-memory/`；
- 绝对路径：所有项目共用一个目录；
- 相对路径：相对工作区解析。

用过的根目录登记到 `$DSH_HOME/ai-for-memory/roots.json`。

写入方式：

- 用户数据（知识文档、确认/撤销、快照、上下文存档、决策记录、归档）走临时文件 + 原子替换，并在替换前后 `fsync`：先刷文件数据再 rename，POSIX 上再刷目录，掉电最多丢「正在进行的那一次操作」，不会留下半截文件；归档追加同样刷盘。
- 派生/高频数据（知识使用计数、promote 账本、旧 pending 队列、压缩状态、staging 事件）只做原子替换、不强制 `fsync`，掉电最多丢最后一条计数；它们都能从知识库重建或本来就不影响事实。
- RAG 索引分片同样是临时文件 + rename，但索引可重建，不额外刷盘。

---

## 13. 常用配置

| 配置 | 默认 | 说明 |
|---|---|---|
| `root` | 空 | 记忆目录；空=跟随工作区 |
| `directoryName` | `.ai-for-memory` | 跟随工作区时的目录名 |
| `defaultTopK` | 5 | 默认返回条数 |
| `knowledgeBackend` | `json` | `json` 或 `sqlite` |
| `defaultPublic` | `false` | 新对话是否默认对其他对话开放 |
| `reviewHighRiskOnly` | `true` | 只审查 high，medium 直接放行；false 才审查 medium |
| `autoEnabled` | `true` | 自动整理总开关 |
| `autoEveryRounds` | 5 | 每几轮自动整理 |
| `contextModelMode` | `auto` | 上下文配置档：`auto` 自动区分云端/本地模型，`cloud` 强制云端，`local` 强制本地 |
| `localContextUsagePercent` / `localContextMaxTokens` | 85 / 0 | **仅本地模型**：占用到 85% 清理，不设单次请求 token 上限 |
| `localContextAutoEveryRounds` | 0 | **仅本地模型**：不做定期整理，只在占用达到阈值时清理 |
| `localContextKeepRecentTurns` / `localContextKeepRecentSteps` | 4 / 6 | **仅本地模型**保留的最近轮数与当前任务步骤 |
| `localContextRestoreMaxChars` / `localContextRestoreReasoningChars` | 24000 / 4000 | **仅本地模型**的 restore 预算与推理摘录预算 |
| `engineLifecycle` | `manual` | 本地引擎运行方式：常闭 / 常开 / 每轮开关（空闲约 2 分钟后释放） |
| `enginePreferredEmbedding` / `enginePreferredRerank` | 空 | 常开/每轮开关时优先启动的同类模型 id；空=已运行优先，否则按目录 |
| `engineStartCount` | 1 | 每类自动启动的备用模型数量：0=不自动启动，1=只启动默认模型，范围 0–20；它不控制并发请求数 |
| `engineParallelSlots` | 1 核 1，受限机器 2，其他 4 | embedding/rerank 的 llama-server 并发槽位，1–8；默认跟随 worker 预算：1 核为 1，低核机器为 2，其他为 4；并发检索超过槽位才在服务端排队 |
| `contextUsagePercent` | 50 | 占用达到多少百分比触发全量重置 |
| `contextMaxTokens` | 60000 | 单次请求输入的绝对 token 上限（0=关闭）；与百分比任一超限即重置。本意是给上下文窗口较小的外部（web）模型兜底，大窗口上会先于百分比触发（80,000 ≈ 1M 窗口的 7.6%） |
| `contextResetCooldownSteps` | 20 | 同一轮次内两次压力重置之间最少隔多少步（0=关闭冷却） |
| `contextResetsPerTurn` | 0 | 同一轮次最多重置几次（默认 0=不限，由冷却节流；下一轮清零） |
| `contextExternal` | `false` | 清出时用 embedding 模型写摘要；失败退回规则摘要 |
| `contextExternalTimeoutMs` | 20000 | 外部摘要等待上限（毫秒） |
| `queryExpand` | `true` | 指代性短问题检索前从最近几轮补词（本地 BM25，原文优先） |
| `localRerank` | `false` | 本地 BM25 前 24 条交给 Rerank 模型重排（显式出网，失败退回） |
| `llmRewrite` | `false` | 召回不足时用 Chat 模型改写查询（只发查询、不发正文；按检索证据筛选） |
| `workerMode` | `auto` | `auto` 跟随机器预算（1 核 1GB 自动关闭）/ `off` 回主线程 / `max` 在内存预算内提高上限 |
| `toolsMode` | `core` | 注册给模型的默认工具：`core`（4 个：`aim_memory`/`aim_search`/`aim_context`/`aim_user`）/ `full`（11 个，含 `aim_related`/`aim_skill`/`aim_decide`/`aim_memory_admin`/`aim_ask`/`aim_api`/`aim_repair`）；逐项覆盖见 `enabledTools` |
| `enabledTools` | `null` | 模型可见性：精确工具名数组覆盖默认集合；`null`=用 `toolsMode`，`[]`=不发给模型任何工具；面板「模型」开关写入此字段 |
| `disabledFeatures` | `[]` | 整体停用的功能名数组；停用后不发给模型、不能通过面板/MCP/外部调用，并停止对应自动行为；面板「整体」开关写入此字段 |
| `autoKnowledge` | `true` | 自动整理时顺带提炼知识 |
| `autoKnowledgeLimit` | 10 | 每次自动提炼上限 |
| `triggerOnTopic` | `true` | 新任务的第一步没有回忆线索时，按请求主题召回已确认知识（最多 2 条、320 字符、需词面证据） |
| `autoCaptureExplicit` | `true` | 用户明确说“记住/以后必须/约定…”时，首步进入待确认知识队列 |
| `autoSnapshot` | `true` | 自动快照 |
| `autoSnapshotEvery` | 5 | 每几轮快照 |
| `autoSnapshotMax` | 10 | 自动快照上限 |
| `topicalClear` | `true` | 按话题相似度清理；关掉则用整段压缩（占用阈值仍全量重置） |
| `similarityThreshold` | 0.05 | 话题相似度阈值 |
| `keepRecentTurns` | 2 | 始终保留最近几轮 |
| `keepRecentSteps` | 3 | 硬重置时保留当前轮最近几个工具步骤 |
| `maxClearTurns` | 8 | 单次最多清出轮数 |
| `minClearChars` | 200 | 少于这个字符数不清理 |
| `maxClearChars` | 120000 | 单次清出字符上限 |
| `restoreMaxChars` | 12000 | 单次 restore 最多注入字符数 |
| `restoreReasoningChars` | 2000 | 单次 restore 的存档推理摘录总预算（最新步骤优先、每步 ≤200 字符；0=关闭） |
| `stagingRetentionDays` | 30 | 旧过程记录保留天数；只删已归档文件 |
| `contextRetentionDays` | 0 | 上下文存档保留天数；0=不自动删 |
| `decisionRetentionDays` | 0 | 决策记录保留天数；0=不自动删 |
| `autoDecisionLog` | `true` | 每轮把工具调用和本地文件改动自动记入决策层（outcome=observed） |
| `requestAnchor` | `true` | 检查点到且本步无新请求时注入上一轮请求锚点；超长步骤按 16 步档位追加一条任务提醒 |
| `mcpEnabled` | `false` | 是否启用 MCP 出口（默认关闭，开启仍需 `capabilityMcp`） |
| `mcpToken` | 空 | 可选自定义 Bearer 令牌；空=自动生成本机令牌 |
| `retrievalMode` | `auto` | 全局检索方式：`auto`（默认；有本地模型时自动利用，没有则本地）/ `local`（强制轻量）/ `embedding`（真实语义，需索引）/ `hybrid`（+重排，最高成本）；`retrievalOverrides` 可按知识库、上下文清理单独覆盖 |
| `ragFusion` | `rrf` | 真实语义模式下的排序：`rrf`（默认，语义通道与本地 BM25 融合）/ `dense`（只用语义通道，不融合本地 BM25；显式质量选项，需按语料实测） |
| `externalBaseUrl` | 空 | 外部模型主地址；空=未配置 |
| `externalEmbedModel` | 空 | Embedding 模型 |
| `externalRerankModel` | 空 | Rerank 模型 |
| `externalTimeoutMs` | 60000 | 外部请求超时；探活固定上限 5000ms |

完整配置与目录细节见 [配置与数据目录](configuration.md)。

---

## 14. 安全与隐私

- 默认不联网；MCP 只绑定 DSH 的 loopback 监听器；
- API Key 只保存在本机，面板只显示“是否已保存”，不回显明文；Key 绑定保存时的 endpoint origin（scheme + host + 端口），换地址留空会被拒绝，只改路径可复用；
- 知识、上下文、快照、决策都是本地 JSON；
- 上下文存档包含完整对话，可能含密钥、内部接口或客户数据，默认不对外开放；
- MCP 启用后生成 Bearer token；任何能访问 loopback 端口的本机进程仍可能读写，不要把监听器暴露到公网；
- 不应把完整上下文存档提交到 Git；网络同步可以选择只同步知识等层；
- 本地模型权重由用户自行提供，本插件不下载、不再分发权重。

---

## 15. 已知边界

- 默认本地检索是 BM25；128 维哈希向量是可选 `mode=hybrid|vector`，不等同于真正的语义模型；RAG 才是语义增强；
- RAG 的语义去重是 O(n²) 比较；已经用单位向量点积、精确文本短路和事件循环让出降低影响，但超大知识库仍建议控制 `maxDocs`；
- 本地 llama.cpp 引擎依赖用户自己放置的 GGUF 和可用的 `llama-server`；
- 会话日志修复依赖 Node 22.15+ 的 zstd；插件最低版本即包含该能力；
- MCP 是本地 HTTP 入口，不是浏览器会话；安全边界依赖 loopback + token，不依赖 DSH 登录态；
- 自动整理的触发依赖 DSH 的 `agent/pre-step` 与 `turn/end` 事件；当前进行中的超长轮次可能只在下一个边界生效。

---

## 16. 典型工作流

### 第一次使用

```text
plugin_manager action=install_bundle target=<dsh-ai-for-memory 目录>
aim_memory action=status
```

### 记录一条项目事实

```text
aim_memory action=remember
  text="发布前必须跑完整测试套件"
  category=project_facts
  scope=shared
```

模型写入默认未确认；用户确认后才会变成已确认事实。

### 检索历史约定

```text
aim_search query="发布流程" scope=all detail=summary top_k=5
```

需要全文时再 `detail=full`。

### 清理上下文

```text
aim_context action=clear
```

清理前自动存档；之后可用 `aim_context restore` 调回。

### 高风险操作审查

```text
aim_decide decision="删除生产数据库" risk=high irreversible=true
```

不可逆操作直接拒绝。

### 本地模型增强

1. 把 GGUF 和 `model.json` 放到 `$DSH_HOME/ai-for-memory/models/`，或在「设置 → 模型 → 模型与引擎」填额外模型目录；
2. 在面板「模型」或「llama.cpp」页启动 Embedding / Rerank；
3. 启动 Embedding（需要重排再启动 Rerank），在「检索方式」选 Embedding 语义或双模型；
4. 需要时在面板建立/更新 RAG 索引。

### 会话日志损坏

```text
aim_repair action=scan deep=true
aim_repair action=repair session=<id> apply=false
aim_repair action=repair session=<id> apply=true
```

先预演，看清将丢弃多少事件，再写回。

---

## 17. 相关文档

- [主 README](../README.md)
- [安装与首次使用](installation.md)
- [工具参考](tools.md)
- [面板导览](panel.md)
- [上下文与自动行为](context.md)
- [上下文清理机制](context-clearing.md)
- [检索与 RAG](search.md)
- [知识库](knowledge.md)
- [本地模型/推理引擎](models.md)
- [MCP 出口](mcp.md)
- [网络同步](network.md)
- [配置与数据目录](configuration.md)
- [隐私与安全](security.md)
- [FAQ](faq.md)
- [开发与测试](development.md)
- [更新记录](../CHANGELOG.md)
