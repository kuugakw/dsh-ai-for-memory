# 配置与数据目录

> 返回 [主 README](../README.md)。

## 数据目录

默认：

```text
<workspace>/.ai-for-memory/
├── schema.json     # 数据版本与迁移记录
├── context-index.json   # 上下文存档列表索引（缓存，可删，按文件 mtime+size 重建）
├── context-ranges.d/    # 每会话窗口索引分片（写入路径；根 context-ranges.json 是兼容聚合）
├── context-index.d/     # 每会话列表索引分片（写入路径；根 context-index.json 是兼容聚合）
├── context-ranges.json  # 上下文窗口 → 存档 id 映射（缓存，可删，按存档文件头重建）
├── staging/        # 过程记录
├── archive/        # 分类归档
├── snapshots/      # 快照
├── knowledge/      # 知识库 JSON + _graph.json（概念/关系图）；可选 SQLite 镜像和 _usage.json；.index-snapshot/.index-log 是可删的派生索引
├── decisions/      # 决策审查
├── contexts/       # 上下文存档
├── metrics/        # 辅助统计：hit-rate.json、counterfactual.jsonl、turn-latency.json、turn-injection.json、citation-rate.json（触发/降权/探针/每轮延迟、独立注入量与引用曝光/引用率；不是一层）
├── user/           # 第七层：profile.json（面向 AI 的用户画像，默认跨对话共享；条目可设可见范围）
├── exports/        # 导出目录（按需创建）
├── sessions/
│   └── s_<hash>/
│       ├── session.json
│       └── staging/ archive/ snapshots/ knowledge/ decisions/ contexts/ metrics/ user/ rag/
└── rag/            # 共享层 RAG 索引
```

根目录是共享层，`sessions/s_*/` 是每个对话自己的六层准确性数据；第七层 `user/` 在根目录是跨对话共享画像，在每个会话目录里是仅该对话生效的画像。目录名使用 Session id 的稳定哈希，不直接暴露真实 id。

会话的 `contexts/` 下还可能有本机运行态文件：`task-state.json`（任务锚点/最近用户补充/最近进展/上一任务快照）、`prefix-note.json` 和 `work-state.json`（结构化工作集与 pin）。它们不参与 Git 同步，也不属于可跨设备恢复的记忆层；`work-state.json` 可由 `aim_context action=workstate/pin` 更新，清理前自动刷新（包括最新 `todo_write` 的未完成清单）并写入续接包。上下文存档自身另存一份存档时刻的 `work_state` 快照，随存档文件导出/恢复；它不是实时的 `work-state.json`。

记忆目录可以改：

- `root` 留空：跟随工作区，放在 `.ai-for-memory/`；
- `root` 绝对路径：所有项目共用这个目录；
- 相对路径：相对工作区解析。
- `root` 是 UNC/网络路径时必须设置 `storageBackend: network`，见 [NAS 存储](nas-storage.md)。

用过的根目录会登记到 `$DSH_HOME/ai-for-memory/roots.json`，面板的“记忆地址”下拉从这里读取。登记表最多保留最近 500 条；超过上限时会告警并移出最旧条目，重新在那个工作区写入记忆会重新登记。启动清理只移除操作系统临时目录下 `agm-test-*` / `aim-user-profile-*` 的测试根，真实工作区即使目录名碰巧相同也不会被删。

### 并发写入

同一份记忆目录可能同时被 DSH 宿主、Web 面板的 API 进程和 MCP 客户端写。原子写（临时文件 + rename）只保证单个文件不会写坏，不保证两次读改写不互相覆盖；所以所有**读改写**的共享文件都加了跨进程锁：

- 锁是数据文件旁的 `<file>.lock/` 目录（`mkdir` 原子创建，目录里的 `owner.json` 记录 pid/主机/时间），进程结束即删；
- 写者发现锁超过 10 秒没更新，会认定持有者已崩溃并接管（`staleMs`）；如果锁的 owner 记录里是同一台机器上已经不存在的 pid，则立即接管；如果锁目录里根本没有 owner 记录（崩溃发生在「建目录」和「写 owner」之间）且已存在超过 1 秒，也会被接管；异步锁等待超过 5 秒仍未拿到锁会抛错，而不是静默写入（`timeoutMs`）；释放前会校验 owner 的 nonce/pid/host，锁被接管后旧持有者不会删掉新锁；
- **跨机器共享需要显式网络模式**：默认本地模式下，锁的存活判断依赖同机 pid 和本机时钟，不能把记忆目录直接放到 NFS/SMB。设置 `storageBackend: network` 后允许 UNC/网络根，异步锁会刷新 owner 心跳并使用更长的 stale 窗口；这降低了误接管风险，但仍不是分布式数据库，见 [NAS 存储](nas-storage.md)。多台主机仍不要同时编辑同一份语料；
- 覆盖范围：知识用量权重 `_usage.json`、待确认/待提炼队列、提炼账本、`roots.json`、`session.json`、上下文存档的每会话 `context-ranges.d/` / `context-index.d/` 分片读改写、过期知识 sweep/restore、以及带 fsync 的 JSONL 追加；根 `context-ranges.json` / `context-index.json` 只是兼容聚合，不参与存档锁；`staging` 这类高频日志仍走无锁追加（单行 O_APPEND，读侧容忍半行）。
- **上下文存档按会话分锁并分片**：归档正文、`context-ranges.d/<session>.json` 和 `context-index.d/<session>.json` 都写在自己的 `.save-<hash>.lock` 下，不同会话可以并行；根 `context-ranges.json` / `context-index.json` 仅作为兼容聚合无锁尽力更新，不再让 A 会话的整段存档或 sidecar 写回阻塞 B 会话。
- **同步锁与异步锁**：宿主钩子（`ensureSession`/`setTitle`）和迁移、登记表用同步锁；检索热路径（`recordKnowledgeUsage`）、知识写入（`rememberAsync` 等）和面板写（`session.json` 的 `touchAsync`/`setPublic`/`setViewers`）改用异步锁，等待时不再用 `Atomics.wait` 卡住事件循环。同步锁的**默认**阻塞等待有上限（5 秒，即使网络模式允许异步等 30 秒也不会更长）；明确请求更长同步临界区的调用（例如存储层的 30 秒写入锁）仍按请求等待。如果同目标锁正被**本进程的异步操作**持有（可能挂在 `await` 上），同步路径立即抛 `EINPROCESSLOCK`，不再用阻塞睡眠造成「同进程异步持有 + 同步等待」的互等/卡住宿主事件循环。
- **未加锁的部分**：RAG 索引重建不做整段锁——它要调外部 Embedding 服务，锁可能被持有几分钟；分片和 manifest 都是原子替换，并发重建以最后一次为准。SQLite 镜像由 SQLite 自己加锁。

### 格式版本与迁移

每个记忆根都有一个 `schema.json`（`{"schema_version": 2, "updated_at": "…"}`），记录这份数据是按哪一版布局写的。规则：

- **老数据自动迁移**：插件启动时读 `schema.json`，比当前版本旧就按 `lib/migrate.js` 里的 `MIGRATIONS` 顺序执行迁移；每一步只跑一次，整条链成功后才把版本号写回，链断了（缺某一步）会直接报错而不是跳过。v1→v2 是「把 0.5.7 之前落盘的旧数据全库脱敏」，逐文件备份、幂等，并遵守 `redactSecrets` 开关。
- **迁移前自动备份**：每一步声明它要改写的文件，迁移开始前先把这些文件复制到 `backups/schema-v<旧版本>-<时间戳>/`（保留相对路径）。多步迁移会再按 `step-v<from>-to-v<to>/` 分开，避免后一步覆盖前一步的回滚副本；迁移中途失败可以按备份还原，不需要你提前手工备份。
- **备份的体积与内容**：备份是整份语料的完整副本——一份 3000 篇知识（约 1180 字符/篇）+ 20 个上下文存档 + 21MB archive 的库实测约 36.9MB，迁移完成后磁盘占用直接翻倍。更要注意：备份保存的是**脱敏前**的原文，`backups/schema-v1-*/` 里可能还有明文密钥/口令（迁移的目的正是把它们清出语料），敏感等级高于当前语料本身。确认迁移成功后可手动删除；把 `backupRetentionDays` 设成正数（默认 0=永不清理）则保留清理会顺带删掉过期备份。
- **迁移是同步且幂等的**：v1→v2 在 `Store.init()` 里同步执行并持锁，期间事件循环暂停、第二个 DSH 窗口会在锁上等待；自 0.5.12 起内容没有变化的文件不再重写（绝大多数字库没有密钥），JSONL 也改走 temp→fsync→rename，不会因中途被杀留下半截行。备份目录与记忆根一样是 0700。
- **新数据拒绝降级**：`schema.json` 的版本比当前插件新时（例如从 0.6 回到 0.5），初始化直接报「数据由更新版本的插件写入」，宁可打不开也不按旧规则改写。
- **没有 `schema.json` 的旧目录**：视为 v1（已知最早布局）并跑完整条迁移链，而不是当成最新版——迁移是幂等的，跳过才可能留下旧布局。
- **加新迁移**：在 `lib/migrate.js` 的 `MIGRATIONS` 里追加 `{ from, to, description, files(store), run(store) }`，把 `SCHEMA_VERSION` 加一，并补一个用 v1 fixture 跑通迁移的测试（参考 `test/store.test.mjs` 的 migration 用例）。


---

## 常用配置

| 配置 | 默认 | 说明 |
|---|---|---|
| `root` | 空 | 记忆目录；空=跟随工作区 |
| `storageBackend` | `local` | 记忆根存储：`local` 只接受本机路径；`network` 用于已挂载的 NAS SMB/NFS 目录，UNC 根必须配合它 |
| `networkLockStaleMs` | `60000` | 网络存储模式下跨主机锁的 stale 窗口（5000–600000）；异步锁期间会刷新 owner 心跳 |
| `networkLockTimeoutMs` | `30000` | 网络存储模式下异步等待文件锁的最长时间（1000–300000）；同步默认等待另封顶 5000ms |
| `directoryName` | `.ai-for-memory` | 跟随工作区时使用的目录名；必须是单个相对目录名，不能是 `.`、`..` 或含斜杠/盘符 |
| `defaultTopK` | 5 | 默认返回条数，1–50 |
| `bm25K1` | 1.2 | BM25 词频饱和参数（0.1–3）；越高越奖励重复词，短记忆库通常不需要调 |
| `bm25B` | 0.2 | BM25 长度归一化（0–1）；记忆文档偏短且已分块，默认低于经典 0.75，避免长存档被过度惩罚 |
| `recencyWeight` | 0.35 | 时间序通道在混合检索里的权重（0–2，0=关闭，只看相关性）。**只对追问句生效**（`刚才/前面/上次说/…`），普通查询恒为 0，不付时间税；时间取 `updated_at` 与 `_usage.json` 中**首次**使用时间中较新的一个（重复读取不刷新自己的时间）。与 BM25 同处 `1/(10+rank)` 尺度，0.35 在追问路径约等于 21 个 BM25 名次；关闭或普通查询下结果纯相关性 |
| `recencyGapFill` | 2 | 追问句（`刚才/前面/上次说` 等）最多补召回几篇「没有任何共同词」的近期文档（0–10，0=不补） |
| `ttlDays` | 0 | 知识 TTL（天）：0=永久保留（默认）。非 0 时**只有模型自述**（`provenance: model`、未确认）会得到 `expires_at`，寿命按重要度缩放 0.5×–1.5×；用户原话、确认过的事实和可追溯来源的事实永远不会过期 |
| `sweepGraceDays` | 7 | 过期后还要再等几天才允许归档（0–365）：填错 `ttlDays` 时先被宽限期挡住 |
| `sweepMax` | 50 | 单次 `sweep apply=true` 最多移动多少篇（1–5000）；超过需显式 `force=true`，避免一条命令清空知识库 |
| `maxSnapshotBytes` | 262144 | 单个快照字节上限，1 KiB–64 MiB |
| `knowledgeBackend` | `json` | `json` 或 `sqlite`；`sqlite` 会同时维护 `knowledge_fts` FTS5 索引，供 `aim_search mode=fts5` 使用；诊断页会探测 FTS5 是否真的可用（含失败原因） |
| `localModelsRoot` | 空 | 额外模型目录（绝对路径）；先于 `$DSH_HOME/ai-for-memory/models/` 扫描 |
| `localLlamaServer` | 空 | `llama-server` 可执行文件或 llama.cpp build 目录；模型 `model.json` 的 `binary` 优先 |
| `engineRuntime` | `'local'` | 本地引擎唯一的运行方式：`local` 直接启动（以模型目录为 CWD、继承当前环境）；`isolated` 在宿主使用空临时 CWD + 最小环境变量；`docker` 在用户准备的 Docker 镜像里运行 llama-server。隔离/容器式启动会增加兼容与性能成本。GGUF 结构预检和 SHA-256 信任校验始终执行，不随该值关闭。旧配置中的 `engineSandbox`/`engineSandboxBackend` 会在读取时自动迁移到该字段 |
| `engineDockerImage` | `''` | Docker 模式必填：已包含 llama-server（或与 `engineDockerBinary` 对应命令）的镜像名。插件不下载、不构建镜像 |
| `engineDockerBinary` | `'llama-server'` | Docker 镜像内通过 `--entrypoint` 启动的 llama-server 路径/命令名 |
| `engineDockerRunArgs` | `[]` | 追加给 `docker run` 的参数项（面板每行一项），例如 `--gpus=all`、`--memory=8g`。采用白名单，仅允许 GPU/资源/环境/降权类选项（`--gpus`、`--memory`、`--cpus`、`--env`、`--cap-drop`、`--platform`、`--init`、`--read-only` 等）；`--name`/`--network`/`-p`/`-v`/`--mount`/`--entrypoint`/`--privileged`/`--device`/`--cap-add` 等不在白名单，一律拒绝 |
| `retrievalMode` | `auto` | 全局检索方式：`auto`（默认；有本地模型时自动利用，没有则本地）/ `local`（强制轻量）/ `embedding`（真实语义，需索引）/ `hybrid`（+重排，最高成本） |
| `retrievalOverrides` | `{}` | 按功能覆盖：`knowledge`、`context`；空字符串=跟随全局 |
| `ragMode` / `ragMount` | 派生 | 旧版字段；由 `retrievalMode` / `retrievalOverrides.knowledge` 派生，保留兼容 |
| `redactSecrets` | `true` | 写入前脱敏（`sk-…`/`ghp_…`/`password=…` 等）；确实要记录配置行时可关 |
| `defaultPublic` | `false` | 新对话是否默认对其他对话开放 |
| `reviewHighRiskOnly` | `true` | `true`=只审查 high，medium 直接放行；设为 `false` 才审查 medium |
| `workerMode` | `auto` | worker 执行模式：`auto` 跟随机器预算（1 核 1GB 自动关闭 worker）；`off` 不启动 worker，检索与轮末维护都回主线程；`max` 在内存预算内把重任务/SQLite 上限提高到 4，不是忽略内存 |
| `toolsMode` | `core` | 注册给模型的默认工具集：`core` 注册 `aim_memory` / `aim_search` / `aim_context` / `aim_user`；`full` 再加 `aim_related` / `aim_skill` / `aim_decide` / `aim_memory_admin` / `aim_api` / `aim_ask` / `aim_repair`。schema 每个请求都随附：core 4 个 / full 11 个 |
| `enabledTools` | `null` | **只控制模型可见性**：`null`=使用 `toolsMode` 默认集合；工具名数组=只把这些工具 schema 注册给模型（`[]` 不发给模型任何工具）。列表可包含 `aim_related` / `aim_skill` / `aim_decide` / `aim_memory_admin` / `aim_api` / `aim_ask` / `aim_repair`，会覆盖 `toolsMode`；关闭后功能本身仍可通过面板、MCP、自动流程运行。面板「设置 → 功能与工具」的「模型」开关写此字段 |
| `disabledFeatures` | `[]` | **整体停用的功能**：工具名数组。停用后不发给模型、不能通过面板/MCP/外部 API 调用（包括直接路由 `/search/hits`→`aim_search`、`/rag/index`→`aim_memory_admin`），并停止该功能对应的自动行为（如 `aim_context` 的模型切换 handoff/任务锚点、`aim_memory` 的轮末 digest 入队、`aim_search` 的自动 RAG 刷新、自动注入、自动清理、自动决策/知识提炼、预取等）；已有数据保留。与 `enabledTools` 独立，`enabledTools` 即使列出了它也不会注册。面板的「整体」开关写此字段 |
| `autoEnabled` | `true` | 自动整理总开关 |
| `autoEveryRounds` | 5 | 每几轮自动整理 |
| `contextModelMode` | `auto` | 上下文配置档：`auto` 按当前对话路由的 provider/model 自动判断云端/本地；`cloud` 强制云端（省钱优先）；`local` 强制本地（完成工作优先）。自动判断把回环/内网地址、已知本地引擎视为本地，无法判断时按云端 |
| `localContextUsagePercent` | 85 | **仅本地模型**使用的上下文占用清理阈值（%）；云端仍用 `contextUsagePercent` |
| `localContextMaxTokens` | 0 | **仅本地模型**使用的单次请求 token 上限；0=不设绝对上限，只按窗口百分比清理 |
| `localContextAutoEveryRounds` | 0 | **仅本地模型**使用的自动整理间隔；0=不做定期整理，只在占用达到阈值时清理 |
| `localContextKeepRecentTurns` / `localContextKeepRecentSteps` | 4 / 6 | **仅本地模型**保留的最近轮数和当前任务步骤数 |
| `localContextRestoreMaxChars` / `localContextRestoreReasoningChars` | 24000 / 4000 | **仅本地模型**的 restore 字符预算和存档推理摘录预算 |
| `engineLifecycle` | `manual` | 本地引擎运行方式：`manual` 常闭（面板手动启停）、`always` 常开、`turn` 每轮开始启动、空闲约 2 分钟后释放由该模式启动的实例 |
| `enginePreferredEmbedding` | 空 | 常开/每轮开关时优先启动的 Embedding 模型 id（如 `Loose/xxx.gguf` 或 `Embedding/<folder>`）；空=已运行优先，否则按目录 |
| `enginePreferredRerank` | 空 | 同上，针对 Rerank 模型 |
| `enginePreferredChat` | 空 | 同上，针对 Chat 模型（外部模型改写/提炼时的本地替代） |
| `engineStartCount` | 1 | 每类（Embedding、Rerank）最多自动启动几个模型；`0`=不自动启动（仍可手动启动），`1`=只启动默认模型，范围 0–20 |
| `engineStartupTimeoutMs` | 120000 | 本地引擎启动超时的**全局默认**（毫秒，1000–600000）；`model.json`/面板里的单模型 `startupTimeoutMs` 优先。慢盘冷加载可调大，快速失败可调小 |
| `libraryCacheBytes` | 67108864 | 知识索引/向量缓存（llama.cpp 检索路径）的常驻字节预算（1 MiB–1 GiB）；超出后按 LRU 换出，换出的条目下次搜索重新解析。此前只有测试钩子能改 |
| `libraryCacheMinEntries` | 1 | 缓存最少驻留条目（1–64）；用于钉住活跃索引，宁可超预算也不换出 |
| `libraryCacheMinBytes` | 0 | 缓存最少驻留字节（0–256 MiB）；与 `libraryCacheMinEntries` 一起构成驻留下限 |
| `fileCacheBytes` | 50331648 | 进程级 JSON/JSONL 解析缓存预算（4–512 MiB）；多项目同时运行时调大可减少冷重扫 |
| `cloudLimitMaxWaitMs` | 30000 | 单个云端请求等待限流的预算（1–600 秒）；超过后直接返回 `RATE_LIMIT_EXHAUSTED`，不再静默排队两分钟 |
| `engineParallelSlots` | 1 核 1，受限机器 2，其他 4 | 本地 embedding/rerank 的 llama-server 槽位数（1–8）；1 会让并发检索在服务端串行。默认跟随 worker 预算：1 核为 1，双核四线程/低内存机器为 2，更大的机器为 4（不会超过逻辑核数）。`engineStartCount` 只控制备用 GGUF 的启动数量，不是请求并发数 |
| `hotCacheBytes` | 100663296 | 进程级 hot-data（已解析文档/上下文）预算（4 MiB–1 GiB）；与 `fileCacheBytes` 一起构成读缓存总预算 |
| `contextUsagePercent` | 50 | 上下文占用达到多少百分比触发全量重置；分母默认取 DSH 为当前模型报告的窗口，可按模型用 `context_window` 覆盖（见 [工具参考](tools.md#aim_api-dsh-云端模型-api)） |
| `contextMaxTokens` | 60000 | 单次请求输入的**绝对** token 上限，与窗口大小无关；和 `contextUsagePercent` 任一超限即重置。大窗口模型上百分比不是预算（1M 窗口的 50% 仍是 50 万 token/请求），`0` 关闭该项。**它原本是给上下文窗口较小的外部（web/第三方）模型兜底**：大窗口上会先于百分比触发（如 1M 窗口的 80,000 只占 7.6%），只按百分比预算时设为 `0` |
| `maxContextChars` | 30000 | 单份上下文存档/续接包的最大字符数；超出按尾部截断并标注 |
| `maxContentChars` | 20000 | 单条知识或记录的最大字符数；超出按尾部截断并标注 |
| `contextRawBudgetBytes` | 524288 | 单份上下文存档中 `raw_events` 的字节预算；超预算时旧事件压成 stub（轮次正文仍在 `turns`），最新事件优先保留原文 |
| `contextResetCooldownSteps` | 20 | 同一个轮次（同一请求）内，两次压力重置之间至少间隔多少个步骤；`0` 关闭冷却。任务进行中窗口会持续超预算，没有冷却就会每个步骤都清一次、写一份存档 |
| `contextResetsPerTurn` | 0 | 同一个轮次最多重置几次；默认 `0` 不限，由 `contextResetCooldownSteps` 负责节流；设成正数可显式封顶。下一次用户提问会清零计数，所以每轮第一次重置始终允许 |
| `autoKnowledge` | `true` | 自动整理时顺带提炼知识 |
| `knowledgeReviewQueue` | `false` | 自动整理发现的新知识先进入待确认队列；`false` 保持直接写入未确认知识的旧行为。被冲突/更新闸门拦下的写入无论此开关如何都会进入同一待确认队列（只审计的 `conflicts.jsonl` 仍保留） |
| `autoKnowledgeLimit` | 10 | 每次自动提炼上限 |
| `contextExternal` | `false` | 清出时让本地/外部 embedding 模型给被清内容写摘要（写入续接包）；开启后每次清出会多一次 embedding 请求，pre-step 最多等 `contextExternalTimeoutMs` 秒，失败则退回规则摘要 |
| `contextExternalTimeoutMs` | 20000 | `contextExternal` 的等待上限（毫秒，1000–120000）；端点自身超时更低时以端点为准 |
| `queryExpand` | `true` | 指代性短问题（「上次那个 bug」）检索前从最近几轮补词；只走本地 BM25、原文优先、补词半分填空 |
| `localRerank` | `false` | 本地 BM25 候选（前 24 条）交给已配置的 Rerank 模型重排；显式出网，失败自动退回 BM25 顺序 |
| `llmRewrite` | `false` | 召回不足时用 Chat 模型改写查询（只发查询、不发正文）；按实际 BM25 证据筛选改写，失败退回原查询 |
| `autoSnapshot` | `true` | 自动快照 |
| `autoSnapshotEvery` | 5 | 每几轮快照 |
| `autoSnapshotMax` | 10 | 自动快照上限 |
| `topicalClear` | `true` | 按话题相似度清理手动/每轮触发；关掉则用整段压缩（占用阈值仍走全量重置） |
| `similarityThreshold` | 0.05 | 话题相似度阈值 |
| `keepRecentTurns` | 2 | 始终保留最近几轮 |
| `keepRecentSteps` | 3 | 硬重置时保留当前轮最近几个工具步骤 |
| `maxClearTurns` | 8 | 单次最多清出轮数 |
| `minClearChars` | 200 | 少于这个字符数不清理 |
| `maxClearChars` | 120000 | 单次清出字符上限 |
| `maxMemoryExportBytes` | 67108864 | 一键完整快照和知识/SQLite/RAG 导出的字节上限（快照含六层准确性层 + 用户层原始文件）；超限返回 413，避免同步读取/序列化冻结宿主进程 |
| `restoreMaxChars` | 12000 | 单次 restore 最多注入字符数 |
| `restoreReasoningChars` | 2000 | 单次 restore 中存档推理摘录的总字符预算（从最新步骤往回分配，每步最多 200 字符；`0` 关闭）。存档里的 `reasoning` 是“当时为什么那么答”的记录，摘录会逐条标注“存档推理，非当前推理” |
| `stagingRetentionDays` | 30 | 旧过程记录保留天数；只删已归档文件 |
| `contextRetentionDays` | 0 | 上下文存档保留天数；0=不自动删 |
| `requestAnchor` | `true` | 检查点到达且本步没有新用户请求时，加一条“上一轮请求参考”；超长步骤（16 的倍数）另加一条低频“长步骤任务提醒”（含最近用户补充与未完成待办），有新请求则不注入；设为 `false` 两者都关闭 |
| `userProfileInject` | `false` | 用户层**自动注入**开关（默认关）。`aim_user` 默认属于 core 工具集（可用 `enabledTools` 关闭）：它本质是知识库的修正通道，不依赖这个开关；开启后才会在新用户消息第一步注入一次「用户画像 · 仅作参考」（≤`userProfileInjectChars` 字，同一对话只注入一次，画像更新或清理后再次注入） |
| `userProfileInjectChars` | 400 | 开启后每次注入的字符上限（0–4000）；`0`=保留画像但不注入 |
| `userProfileDefaultScope` | `session` | 新写入的用户画像条目未显式指定 `scope` 时的默认可见范围：`session`=仅本对话、`shared`=共享全部对话。只影响新写入/未指定范围的写入，不改动现有条目；面板「设置 → 高级与保留 → 新画像默认可见范围」可改 |
| `mcpEnabled` | `false` | 是否启用 `/ai-for-memory/mcp` MCP 出口（默认关闭；开启后才生成 `mcp-token`，且仍受回环 Host 校验） |
| `mcpToken` | 空 | 可选的 MCP Bearer 令牌；空=用开启时自动生成的 token 文件，面板不回显明文 |
| `mcpTools` | `[]` | MCP 工具白名单；空=全部八个封装工具（含 `aim_related` / `aim_relate`，向后兼容），非空只暴露列出的工具，`tools/list` 和 `tools/call` 同时受限 |
| `externalApiEnabled` | `false` | 是否启动面向 NAS 的独立外部 HTTP API；默认关闭，开启后才生成 `external-api-token` |
| `externalApiHost` | `127.0.0.1` | 外部 API 监听地址；必须是 IP 字面量，默认只回环。绑定局域网地址需同时打开 `externalApiAllowRemote` |
| `externalApiPort` | `8765` | 外部 API 监听端口（1–65535） |
| `externalApiToken` | 空 | 可选的外部 API Bearer 令牌；空=用开启时自动生成的 token 文件，面板不回显明文 |
| `externalApiReadToken` | 空 | 可选的独立只读令牌；可读取 capabilities/roots/search/related/status/contexts 和只读 WebDAV，不能 remember；留空=不启用，面板不回显明文 |
| `externalApiAllowedRoots` | `[]` | 主令牌允许访问的记忆根白名单；留空=所有已登记根。只限制外部 API，不影响插件自身；WebDAV 固定根也必须在此范围内 |
| `externalApiReadRoots` | `[]` | 只读令牌允许访问的记忆根白名单；留空=继承 `externalApiAllowedRoots`，两者都为空=所有已登记根 |
| `externalApiCategory` | 空 | 主令牌的知识分类范围；填一个已知分类 ID 后 search/related/remember 都限定在该分类（related 走分类级图 ACL），contexts/status/WebDAV 会被禁用；留空=全部分类 |
| `externalApiReadCategory` | 空 | 只读令牌的知识分类范围；留空=继承 `externalApiCategory` |
| `externalApiMaxTopK` | `50` | 主令牌单次 search 的 `top_k` / related 的 `limit` 上限（1–50）；超过返回 403 |
| `externalApiReadMaxTopK` | `50` | 只读令牌单次 search 的 `top_k` / related 的 `limit` 上限（1–50）；超过返回 403 |
| `externalApiAllowRemote` | `false` | 是否允许监听非回环地址；为 `false` 时 NAS/其他设备无法直接连接 |
| `externalApiAllowWrites` | `false` | 外部 API 是否允许 `remember` 写入；默认只读，打开后写入共享层并标 `source=external-api` |
| `skillDirs` | `[]` | 额外技能根目录（数组，最多 20 个；绝对路径或相对工作区）。每个根下按 `<name>/SKILL.md` 发现技能，只读；托管目录 `<记忆根>/skills` 始终生效且同名优先。用于把已装插件的 `skills/` 挂进来检索，不必复制正文 |
| `skillMaxChars` | 12000 | `aim_skill action=read` 一次返回的技能正文字符上限（1000–60000）；超出标注截断并给出文件路径，避免一整份长技能挤占上下文 |
| `capabilityExport` | `false` | 允许 `aim_memory_admin action=export`、面板的 knowledge/memory 导出、`record/download`，以及 Git 同步的 `init/commit/push/pull`（同步白名单含 `sessions/`、`contexts/`）；默认关闭，只有显式设为 `true` 才生效 |
| `capabilityForget` | `false` | 允许 `aim_memory_admin action=forget`、面板删除知识，以及按保留期批量清理（`/retention/cleanup`；默认只清当前对话，面板的全局清理显式传 `all:true`，会跨该根目录下所有对话删除 staging/contexts/decisions/backups）；默认关闭 |
| `capabilityRepair` | `false` | 允许 `aim_repair` 与面板会话日志修复在 `apply=true` 时写回（`scan` 与预演不受限）；默认关闭 |
| `allowLocalValidatorWrite` | `false` | 宿主会话校验器不可用时，是否允许 `aim_repair` 按插件逆向规则写回（仍会先备份）。默认关闭：此时只做预演，避免 DSH 改版后旧规则改写新日志 |
| `capabilityMcp` | `false` | 允许真正开启 MCP 出口；`mcpEnabled=true` 但未授权时 MCP 保持关闭并在日志说明 |
| `capabilityExternalApi` | `false` | 允许真正开启外部 HTTP API；`externalApiEnabled=true` 但未授权时 API 保持关闭并在日志说明 |
| `capabilityApi` | `false` | 允许 `aim_api` 的 save/remove/test/select 与面板「API（云端模型）」写入 DSH 的 `llm-pi-ai` 配置、凭据或当前模型选择；`list` / `models` 只读不受限。`test` 会向调用方给出的地址发请求，因此和写入一样需要授权 |
| `decisionRetentionDays` | 0 | 决策记录保留天数；0=不自动删 |
| `autoDecisionRetentionDays` | 30 | 每轮自动活动记录（`decision_auto_*`）保留天数；只删这类记录，0=只看数量上限；`aim_decide` 审查记录不受它影响 |
| `backupRetentionDays` | 0 | 迁移备份（`backups/schema-v*`）保留天数；0=永不自动清理，>0 时保留清理会删掉更旧的备份。备份含迁移前明文，确认迁移成功后建议清理 |
| `autoDecisionLog` | `true` | 每轮把工具调用和本地文件改动自动记入决策层（outcome=observed，不进知识库）；不依赖模型调用 `aim_decide`，后者默认只在 full 注册 |
| `prefetchEnabled` | `true` | 轮次结束后按本对话的使用记录预热内存热层（延迟约 1.5 秒、无其他轮次运行时）；只加快速度，JSON 仍是权威数据。详见[数据热层](features.md#631-数据热层) |
| `prefetchMaxBytes` | 8388608 | 单次预热的内存预算（0–256 MiB）；`0` 关闭预热 |
| `prefetchMaxDocs` | 24 | 单次最多预热多少篇本对话读过的知识文档（0–500） |
| `prefetchMaxContexts` | 2 | 单次最多预热多少个最近的上下文存档（0–20） |
| `memoryTrigger` | `true` | 记忆触发总开关：命中回忆线索或上一步工具失败时，自动检索并把结论注入本步（不经过模型决定）。只补上下文里没有的知识（已可见的条目不重复注入，清理后重新补），且命中要有 BM25 词面证据，详见[记忆触发](features.md#34-记忆触发什么时候必须读一次) |
| `triggerOnCue` | `true` | 本次请求自带回忆线索（“上次/为什么/约定/不许改”）时触发检索 |
| `triggerOnError` | `true` | 上一步工具调用失败时，在重试前检索相关错误记忆 |
| `triggerOnWrite` | `true` | 上一步改动了文件、本步即将读或改它时，按该文件检索约定与旧决策（`workflow_rules` / `project_facts` / `decisions_reasoning` / `errors_fixes`） |
| `triggerOnTopic` | `true` | 新一轮的第一步没有线索时，按请求主题召回已确认知识（最多 2 条、320 字符、需 BM25 词面证据） |
| `autoCaptureExplicit` | `true` | 用户明确说“记住… / 以后必须… / 约定…”时，首步进入待确认知识队列；接受前不检索 |
| `triggerMaxHits` | 3 | 单次触发最多注入几条（1–5） |
| `triggerBudgetChars` | 480 | 单次触发注入的字符预算（160–2000）；只收已确认条目 |
| `ragMaxDocs` | 1000 | 每个存储进入语义索引的最大文档数（50–10000）；知识库与历史上下文语义索引共用该上限，BM25 仍覆盖全部知识，调低可减少 Embedding 成本 |
| `ragFusion` | `rrf` | 真实语义模式下的最终排序：`rrf`（默认，与本地 BM25 按名次融合）或 `dense`（只用语义通道，不融合本地 BM25；适合同义改写，但可能让词面精确命中让位，属显式质量选项） |
| `ragMount` | 派生 | 旧版布尔开关；由知识库检索方式派生，保留兼容 |
| `externalBaseUrl` | 空 | 外部模型主地址；空=未配置，不发起探活或请求。示例见面板 placeholder |
| `externalModel` | 空 | 外部 Chat 模型 id（改写/路由/提炼时使用） |
| `externalEmbedBaseUrl` | 空 | Embedding 专用地址；空=跟随 `externalBaseUrl` |
| `externalRerankBaseUrl` | 空 | Rerank 专用地址；空=跟随 `externalBaseUrl` |
| `externalApiKey` | 空 | 外部主模型凭据；面板不回显明文，只写不读；绑定 `externalBaseUrl` 的 origin，换 scheme/host/端口必须重填 |
| `externalEmbedApiKey` | 空 | Embedding 凭据；空=跟随 `externalApiKey`；绑定生效 Embedding 地址的 origin，换地址必须重填 |
| `externalRerankApiKey` | 空 | Rerank 凭据；空=跟随 `externalApiKey`；绑定生效 Rerank 地址的 origin，换地址必须重填 |
| `archiveExternal` | `false` | 归档整理时允许调用外部模型做分类/摘要；默认关闭，保持本地规则 |
| `knowledgeExternal` | `false` | 知识提炼时允许调用外部模型；默认关闭 |
| `externalEmbedModel` | 空 | Embedding 模型 |
| `externalRerankModel` | 空 | Rerank 模型 |
| `externalTimeoutMs` | 60000 | 真实外部请求超时；探活固定上限 5000ms |

完整配置可以直接编辑插件配置；面板会覆盖最常用的设置，其中「热层预取」「记忆触发」两组开关和预算也可以直接在面板里改（预取预算在面板里按 MiB 编辑，保存时换算成 `prefetchMaxBytes` 的字节数）。

> **Docker 运行方式（可选，默认 `local`）**：插件只做适配，不安装 Docker、不构建/下载镜像，也不要求宿主安装 llama-server。用户需自行准备 Docker CLI（在 PATH 上）和一个包含 `llama-server` 的镜像，例如：
> ```yaml
> engineRuntime: docker
> engineDockerImage: your-name/llama-server:latest
> engineDockerBinary: llama-server
> engineDockerRunArgs: ["--gpus=all"]
> ```
> 插件会以 `--entrypoint` 启动镜像内的 llama-server，只把当前模型 GGUF 文件只读挂载到 `/models/model.gguf`，在容器内监听 `0.0.0.0`，只把端口发布到宿主 `127.0.0.1`；宿主其他目录（包括其他模型和记忆目录）不挂载。镜像必须能处理插件传入的 llama-server 参数；GPU 支持由镜像和你的 `docker run` 参数决定。`--gpus=all`、`--memory=8g` 等可放在 `engineDockerRunArgs`，每个数组项是一个完整参数，但只接受白名单中的选项；`--name`、`--network`、`-p`、`-v`、`--mount`、`--entrypoint`、`--privileged` 等由插件管理或不在白名单，一律拒绝。

> **本地 GGUF 信任清单**：首次成功启动某个 GGUF 时，插件把 SHA-256 记录到 `$DSH_HOME/ai-for-memory/gguf-trust.json`（0600）。之后文件内容与记录不一致会拒绝启动；确认是你自己替换了模型后，用 `npm run gguf:trust -- approve <model.gguf>` 重新批准，`npm run gguf:trust -- list` 查看，`forget <model.gguf>` 移除后下次按首次使用重新记录。清单以完整路径区分（Windows 忽略大小写），不同目录下同名的 GGUF 模型不会互相覆盖；同一路径的用户替换只影响该路径，`approve` 也只更新该路径。它检测替换/篡改，不等于验证权重来源或发现模型后门。

> **声明（绝对 token 上限的意图）**：`contextMaxTokens` 按单次请求的实际输入 token 数判断，面向上下文窗口不一定有 1M 的**外部（web/第三方）模型**，与本地窗口大小无关。两条预算先到先清，所以在 1M 这类大窗口上它通常先于 `contextUsagePercent` 触发：`80,000 ÷ 1,048,576 ≈ 7.6%`，百分比那条永远轮不到。想只按窗口比例清理就把它设为 `0`（等于只保留百分比预算）；想按比例保留一个绝对上限，就填「窗口 × 目标百分比」。

---
### 极端机器的默认值

| 机器 | 重任务 | SQLite | IO | 引擎槽位 | 说明 |
|---|---:|---:|---:|---:|---|
| 1 核 / 1GB | 1（auto 实际关闭） | 0–1 | 1 | 1 | worker 不增加单核吞吐，内存优先 |
| 1 核 / 4GB | 1 | 1 | 1 | 1 | 保留一个 worker 避免阻塞主线程 |
| 4 线程 / 8GB | 1 | 1 | 2 | 2 | 默认受限档 |
| 4C8T / 8GB | 2 | 2 | 4 | 3 | 消费级 8GB 收紧，语料缓存 2 份 |
| 4C8T / 16GB | 4 | 2 | 4 | 4 | 常见消费级默认 |
| 1000 核 / 1TB | 4 | 2 | 4 | 4 | 不随核数开千线程 |
| 1000 核 / 1GB | 1 | 1 | 4 | 2 | 内存预算压过核数 |

内存上限优先使用 `process.constrainedMemory()` 和 cgroup 限额，而不是只看 `os.totalmem()`；容器里宿主机内存很大但 cgroup 只有 1GB 时，worker 数会按 1GB 计算。消费级 8GB 机器预留 3GB 给系统/主进程，4C8T 只给 2 个重任务；worker 启动阈值在 ≤8 逻辑核保持 256KB，避免为小任务启动 worker。
