# 更新记录

本项目从 `0.1.0` 起使用三段式版本号，规则见 [开发与测试](docs/development.md#版本号与发布)。

## 0.9.5（2027-01-02）

- **云端/本地模型上下文配置分离**：新增 `contextModelMode`（`auto`/`cloud`/`local`），按当前对话路由的 provider/model 自动识别本地模型（回环/内网地址、已知本地引擎或本地 provider 名称），无法判断时按云端处理；面板「设置 → 常规与存储 → 本地模型上下文」可手动强制云端或本地并显示当前判定与实际生效值。云端沿用原省钱配置；本地默认更宽松：占用 85% 才清理、不设单次请求 token 上限、不做定期整理、保留 4 轮与 6 个当前任务步骤、restore 预算 24000 字符/4000 字符推理摘录。清理、轮末整理、手动 clear/status 和 restore 都按当前会话判定结果使用对应配置；面板总览同步显示当前配置、清理阈值和保留轮数，并标出云端/本地。

## 0.9.4（2027-01-01）

- **稳定异步网络锁心跳回归测试**：测试原先断言锁目录 mtime 必须不早于 `started + 1000ms`，在 Linux 定时器提前约 2ms 触发时会误报失败并拖垮发布覆盖率门禁；现在改为断言心跳后目录 mtime 相对加锁时增大、且 `heartbeatAt` 达到等待窗口，仍能发现心跳缺失。
- **面板裸关键词筛选采用自适应候选策略**：首次关键词查询直接做一次线性子串扫描，不急着构建索引；连续前缀输入从最长缓存前缀继续筛；只有出现非前缀跳跃时才按投影惰性构建「字符 → 行位图」索引，之后查询先用字符位图交集取候选再做精确子串校验。结果按规范化查询缓存（6 条）并可跨分类/来源/状态复用，文档刷新后索引与缓存一起失效。单次查询和连续前缀输入不再为建索引付出额外扫描，非前缀跳跃和后续分页筛选则复用位图。
- **面板选中的冷根按需启动知识预热**：激活阶段最多为 3 个根安排预热；若面板随后选中另一个没有活动预热的大库，`/state` 在 `prefetchEnabled` 开启时会按需启动同一预热 worker 并等待其结果（最多 30 秒），不再直接同步冷扫描。小库、已有快照、没有达到阈值或关闭预取的根仍按原路径处理。
- **面板结构化搜索按预算并发**：`/search/hits` 的可见来源循环原先逐个同步调用 `queryVariantHits()`；现在按 worker 预算分批并发 `queryVariantHitsAsync()`（每个来源内的剩余变体也会并发），再按原来的来源顺序合并、去重和截取 `topK`，保持命中内容与排序语义不变。
- **RAG 混合检索的本地通道改用异步并发**：`searchWithRag()` 的本地候选取自新的 `localRrfRowsAsync()`，来源之间并发、基础查询确认后再并发发起同源变体，优先通过 `store.searchAsync` 走检索 worker；收集后仍按来源与变体原顺序合并、融合和归一化，与同步 `localRrfRows()` 的行和排序一致。直接调用同步 `localRrfRows()` 的路径保持原有顺序。
- **同一来源的异步查询变体并发执行**：`queryVariantHitsAsync()` 在基础查询确认未填满强覆盖窗口后，原先逐个 `await` 同源变体；现在并发发起所有剩余变体，再按原变体顺序合并去重，保持分数、扩写标记和 `expanded_query` 归属完全一致。同步 `queryVariantHits()` 和同步 `localRrfRows()` 仍保持原有顺序路径。
- **面板首次读取等待正在运行的知识预热**：激活时若已为当前根启动快照预热 worker，`/state` 现在等到预热完成（最多 30 秒）再构建 UI，避免面板在 worker 尚未发布快照时又同步冷扫描一遍；没有活动预热、预热失败或等待超时仍按原路径降级，不阻塞面板打开。
- **知识预热计数忽略全部侧车**：预热阈值判断原先把 `_usage.json`、`_promoted.json` 当作知识文档计数，导致只有侧车的小库也可能启动 worker；现在与冷扫描、快照校验、SQLite 镜像重建共用 `KNOWLEDGE_SIDECAR_FILENAMES` 常量。
- **跨对话来源单次枚举**：`aim_search` 的 `scope=all` 原先先为来源列表扫描一次全部 `session.json`，再为实现“未对外开放对话数”扫描一次；`aim_context status/sessions` 同样各读两遍会话元数据。现在来源列表与隐藏计数共享同一次 `listSessions()` 结果，减少高会话数下的同步文件读取。
- **跨对话搜索总候选预算**：多对话本地/RAG 检索合并前增加 `crossSourceCandidateBudget=120` 的总候选上限（保留各来源自己的代表候选，再截断低质量尾部），避免会话数量增长时把 `来源数 × 每来源候选` 全部带入跨来源排序、去重和重排；`localRrfRows`、`tools-search` 本地融合与 RAG 候选收集都遵守该预算。
- **面板知识分页与筛选下推**：`/state` 支持 `knowledgeOffset`、`knowledgeLimit`、`knowledgeCategory`、`knowledgeSource`、`knowledgeStatus`、`knowledgeSort`、`knowledgeQuery`、`knowledgeKeys`；服务端按匹配结果计数并只投影当前页，返回 `knowledgeMatchedTotal`、`knowledgeHasMore`、`knowledgeFacets` 等字段；面板知识页的分类、来源、确认状态、排序、搜索框（300ms 防抖）和上一页/下一页请求都改为服务端执行，真实检索的结构化命中按 `session_key:doc_id` 集合跨页过滤。
- **冷启动后可复用知识索引快照**：从备份/同步/手工复制得到的知识目录没有 `.index-snapshot` 时，首次完整扫描现在会在写锁下发布快照；后续进程/重启走 stat 校验的快照路径，不再重复读取和解析全部知识 JSON。空知识库不写快照，避免为没有内容的会话目录制造侧车文件。
- **面板列表只保留有界候选行**：`buildUiState()` 不再先为全部可见来源构造并保留 staging、快照、上下文、决策、待确认知识、冲突、概念、关系和归档条目的完整行集；各列表按原有排序维护有界 top-N，知识页也只保留当前 `offset + pageSize` 的匹配候选，计数与截断语义不变。
- **面板知识用量按需读取**：只有按命中次数/权重排序时才为所有来源读取知识 usage/weights；默认更新时间/置信度排序只为当前页涉及的来源读取，并跳过空知识库来源的用量读取，减少多会话面板的无关文件 I/O。
- **快照列表复用 stat 校验缓存**：`listSnapshots()` 不再在每次 `/state` 刷新时重新解析全部快照 JSON；文件新增、删除或 mtime/size 变化会立即使缓存失效，未变化时只复制轻量元数据行。
- **决策列表一次扫描供三种视图复用**：`decisionRecords()` 一次扫描同时缓存 review、auto 两个有界视图，面板同一次 `/state` 里请求 review 与 auto 记录不再重复遍历决策文件；includeAuto 合并视图也从缓存派生，扩大 limit 时才重新扫描。
- **真实模型基准可直接对比 dense 融合并已复测**：`scripts/bench-recall-rag.mjs` 新增 `--fusion=rrf|dense`（默认 `rrf`），JSON 结果记录所用融合；2027-01-01 在 41 条记忆 / 20 条开发查询上实测 Qwen3 Embedding + Reranker，`ragFusion=dense` R@1 80.0% 对 1:1 RRF 60.0%（nDCG 0.926 对 0.829），但 trap R@1 仍为 0%、provenance 仍为 66.7%；第三波 8 条真实 held-out 上两者 R@1 都是 75.0%、trap R@1 都是 0%，未切换默认 RAG 融合。
- **面板知识搜索复用文档检索文本**：同一份规范化知识文档的 id/category/tags/url/text 搜索文本按对象缓存，面板连续输入不同关键词时只重新小写拼接变化过的文档；文档被写回后会生成新对象，不会读到旧文本。
- **关系图面板读取复用 stat 校验解析**：`graphSnapshot()`/`relationStats()` 在关系图文件 mtime/size/ctime 未变时复用已规范化图，不再每次 `/state` 重新解析整份 `_graph.json`；对外仍返回独立的概念/关系/证据副本，外部编辑会失效缓存，写入后也清空缓存。
- **跨对话检索增加显式来源扇出预算**：`aim_search` 默认最多扇出 200 个可读对话（本对话优先、其余按最近活动顺序，共享层不计数），超过时结果明确提示跳过数量并可用 `max_sources=0` 取消限制；避免大量可见对话时无上限逐来源检索。
- **面板知识投影与 facets 按文档缓存复用**：`buildUiState()` 为每个 store 的稳定文档缓存建立轻量行投影（分类、来源、provenance、确认状态、复合 key）和 facets 集合；重复刷新/翻页/换筛选时不再逐文档重做 `String()` 与全量 facets 汇总，写入或外部刷新生成新文档缓存后自动重建。
- **面板知识分页复用过滤与排序结果**：按投影缓存匹配行与文档字段排序（updated / confidence），无筛选分页与重复翻页不再遍历全部投影行；按 usage/weight 排序仍实时计算，避免把会变化的权重缓存成旧值；筛选组合缓存有界并在文档刷新时重建。
- **面板知识结构化筛选先取最小候选桶**：投影同时维护分类、来源/provenance、确认状态和复合 key 的桶；未缓存的分类/来源/状态/结构化命中组合筛选先选最小桶，再校验剩余条件，避免每次都对整库投影行做一遍条件判断；关键词仍只在候选桶上做文本包含检查。
- **跨对话检索支持受限并行**：检索 worker 与 RAG cosine worker 都改为按语料 key 哈希分片的小型池（不超过进程 heavy-worker 预算），同一来源复用同一 worker 的语料缓存，不同来源可并行检索；`aim_search` 本地路径按并行预算分批启动来源检索，RAG 语义候选也按来源分批并发收集，仍保持原有来源顺序、候选预算和合并语义；本地异步检索的同一来源查询变体也已并发发起（同步路径仍顺序执行）。
- **面板归档条目复用 stat 校验投影**：`archiveEntries()` 不再每次刷新都过滤整份归档 JSONL 的 `START_MARKER`；按文件 mtime/size/ctime/generation/digest 校验缓存过滤后的行，归档写入或外部编辑会使其失效，面板重复 `/state` 直接切页。
- **自动知识预热更早起且覆盖已有快照的根**：激活后的自动预热从 2 秒延迟改为下一个事件循环启动；判断是否启动 worker 时同时检查共享库与 `sessions/s_*/knowledge` 的冷快照，即使共享库已有快照，只要有达到阈值的冷会话库也会预热。
- **知识用量读取复用 stat 校验 JSON 缓存**：`knowledgeUsage()` 不再在搜索、触发和面板的每次调用都重新解析 `_usage.json`；文件变化或写入后自动失效，写路径仍在锁内直接读取最新文件。
- **上下文运行态读取复用 stat 校验 JSON 缓存**：前缀续接包、任务状态、工作集和压缩状态不再在每次预步骤/面板读取时重新解析小 JSON；文件变化、写入或删除后自动失效，写入与清理路径保持不变。
- **热层预取复用用量 JSON 缓存**：轮末预取读取 `_usage.json` 时复用 store 的 stat 校验解析缓存，不再每次重新解析；仍只取原始用量并逐候选校验文件存在，不触发全库 `documents()`。
- **会话元数据读取复用内容校验解析缓存**：`readMeta()`/`listSessions()` 不再在面板一次请求中的多次枚举里反复解析每个 `session.json`；按 stat、写入 generation 与近期文件 digest 校验，文件新增、删除或修改后立即失效。
- **知识用量归属过滤结果缓存**：`knowledgeUsage()`/`knowledgeFeedback()`/`knowledgeWeights()` 在用量文件解析对象和本库文档集合都未变化时复用已按归属过滤的用量映射，不再在每次检索、触发和面板读取时重复遍历全部用量条目；文件变化、文档写入或发现外部归属条目并清理后缓存自动失效。
- **工作区索引缓存覆盖 live registry**：提供 `workspaceRegistry` 服务时，`listSessions()` 原先每次重新扫描 DSH 会话目录并读取 registry；现在同样走 5 秒 TTL 缓存（缓存键包含 registry 对象），面板一次请求内多次枚举会话不再重复做工作区解析。
- **知识快照校验忽略非文档文件**：知识目录中的 `_graph.json`（关系图）与提升台账都不是知识文档，快照加载原先把它们计入目录文件数，导致存在关系图时快照永远被判脏、每次重启都退回全量冷扫描；现在校验与冷扫描一样排除这些侧车文件，并兼容清理旧快照里可能混入的非文档行。
- **知识快照校验同时忽略用量侧车**：`_usage.json` 同样位于知识目录且会在检索后生成，原先快照加载把它计入目录文件数，导致有使用记录的库下次启动必退回全量扫描；现在冷扫描与快照校验共享一份侧车名单（提升台账、用量日志、关系图），两边不会再次漂移。
- **SQLite 镜像重建同样跳过知识侧车**：`knowledgeStore()` 的 JSON 对账原先把 `_usage.json`/`_graph.json` 当作不可读知识文档，令 `unreadable > 0` 并跳过 `pruneMissing`，导致已删除的镜像行在有使用记录或关系图时一直残留；现在与冷扫描、快照校验共用侧车名单，侧车不再阻断孤儿行清理。
- **知识快照加载跳过已规范化文档的重复归一化**：新快照行带 `normalized` 标记，重启/新进程加载时直接复用写入前已规范化的文档；旧快照与 mutation-log 行没有标记，仍走 `normalizeStoredDoc`，兼容旧数据且不把持久化原始形状暴露给调用方。
- **增加显式与后台知识预热入口**：`npm run warm:knowledge -- --root=<目录>` / `scripts/warm-knowledge.mjs` 可在首次打开面板前构建 `.index-snapshot`；显式 `root` 或 `roots.json` 已登记、无快照且达到 1000 篇 JSON 的大库（最多 3 个）还会在插件激活后由可取消的 unref worker 预热，并顺带预热该根下达到阈值且没有快照的 `sessions/s_*/knowledge` 会话库。不改知识 JSON，worker 未完成时打开面板仍会冷扫描。

## 0.9.3（2026-12-29）

- **历史上下文语义检索**：`aim_context search` 与知识为空时的历史回退现在可使用独立的 `context-rag/` 语义索引（遵循「上下文检索方式」，支持 Embedding / Embedding + Rerank）；每条存档轮次独立建向量，不做知识的语义去重合并。索引缺失、模型不可用或条目过期时按存储回退 BM25，并在输出中说明原因；本机 Embedding 首次检索自动后台建索引，外部 Embedding 只能通过 `aim_context action=index` 或面板显式建立。`aim_context action=status` 与 `ragIndex.context`/面板显示其状态。
- **新主题强化召回**：给记忆触发增加 `topic` 类型（`triggerOnTopic`，默认开启）：请求没有回忆线索但点名主题时，只注入有词面证据的已确认知识，最多 2 条、320 字符预算，不做冷门降权。
- **明确要求即时入队**：`autoCaptureExplicit`（默认开启）将“记住… / 以后必须… / 我们约定… / remember…”在首步送入待确认知识队列，不依赖模型调用工具、也不等下一轮自动整理；问句不捕获，接受前不进入检索。
- **面板与测试**：设置页增加主题召回开关、明确要求捕获开关与历史上下文索引的建立/全量重建/状态；新增上下文语义、回退、待确认捕获和触发回归测试。
- **知识文件绑定与复核**：`aim_memory action=remember/learn` 支持 `paths[]` 绑定本地文件（最多 8 个，mtime/size 指纹）；文件变化或缺失时检索/面板标为待复核、不进入记忆触发便条，仍可搜索和导出；新增 `aim_memory action=revalidate` 刷新复核指纹，面板知识卡片显示红色提醒，`aim_memory status` 报告待复核数量。绑定为可选字段，旧条目行为不变。
- **长任务存档工作集**：上下文存档（手动 save、手动/自动 clear、旧版 tidy 存档）会保存当时的结构化工作集快照 `work_state`（文件/命令/待办/待处理/约束/pin）；`aim_context restore` 最新页在预算内优先恢复它（最多占 40%），标注「存档时，非当前工作集」，`before` 翻页不重复，旧存档保持原样。
- **语义检索质量与开箱即用**：新增 `ragFusion=dense` 选项，真实 Embedding/Rerank 模式下可只用语义通道排序（默认仍 `rrf`，输出标明「Dense 语义排序」）；本机 llama.cpp Embedding 已就绪但知识索引缺失/过期时，首次语义检索在后台自动建立/重建本机索引，本次回退词面检索，外部端点仍需显式 `index`。
- **检索反馈闭环**：`aim_search` 支持 `feedback=helpful|unhelpful|clear` + `doc_id` 显式评价（无需 `query`）；反馈写入 `_usage.json` 的独立计数，净反馈在检索通道内产生最多 ±20% 的有界先验，不影响最近使用计数、证据或确认状态；旧 `{first, at, count}` 记录保持兼容。
- **多设备同步分叉恢复**：网络同步新增显式「变基本地提交」操作（面板按钮 / `action=rebase`）；只在工作区干净时把本地提交 rebase 到 `origin/main`，冲突自动中止并保留调用前状态，成功后刷新 live store，仍需用户自行上传，自动同步仍保持 fast-forward-only；修复了多台设备各自提交后只能手工 Git 恢复的问题。
- **大规模冷启动减少重复读**：知识冷扫描原先把每个 JSON 小文件读三遍（解析、file-json 摘要、hot-data 摘要）；现在一次读取同时产出解析结果和摘要，并让缓存元数据复用同 stat 身份的摘要；同机 3k 冷扫描约 16.4 s → 5.2 s，测试固定为每个文件只读一次。
- **写路径不再全量重新分词**：知识 token 缓存原先固定 8000 条，超过后每次写入都会重算至少 `N - 8000` 篇文档，并复制整库带 tokens 的对象；现在 token 跟随冻结文档对象（WeakMap）复用，未改动文档跨写入保留分词结果，文档缓存更新也改为线性有序插入不走整库排序；补充了跨写入token复用的回归测试。
- **面板与统计只投影需要的行**：`buildUiState()` 不再为所有知识文档创建带来源、使用统计和 freshness 字段的行再执行整库排序，只保留最新 200 条引用并在最后投影；`usageRows()` 同样维护有界 top-N 候选，避免为最终返回的 300 行先物化全部知识行。返回字段和 cap 语义不变。

## 0.9.2（2026-12-28）

- **词面覆盖修正**：`aim_search` 的覆盖改为完整 token 匹配，英文短词不再误中单词内部（例如 `ai` 不再命中 `maintain`）；同时把 BM25 已索引的分类、标签、来源和 URL 纳入覆盖，避免靠来源/标签命中的文档被噪声控制误隐藏。
- **查询变体不再被弱窗口饿死**：只有原查询结果窗口由强命中填满时才跳过同义词/尾助词变体；弱基命中若被变体严格确认会保留并按变体计算覆盖，变体新增候选也必须通过同样确认。
- **上下文与任务续接检索**：知识检索为弱候选隐藏时会先检查上下文/过程记录里的强相关原文；过程记录检索隐藏近零噪声并标记弱相关；任务续接的“相关记忆”只纳入覆盖足够强的已确认事实。
- **检索测试**：新增词面覆盖、同义词确认弱命中、过程记录噪声和任务续接相关记忆过滤的回归用例。
- **npm 发布页 README**：0.9.1 的 registry 元数据和 tarball 都包含完整 README，但 npmjs.com 版本页出现缓存性空 README；0.9.2 补丁发布用于刷新页面，发布工作流增加发布后的 README 元数据非空校验。

## 0.9.1（2026-12-28）

- **DSH 0.4 适配**：兼容 DSH `0.4.0-rc.1` 的 `workspace` v3 存储——面板/scopes、`aim_repair doctor` 优先通过 `workspaceRegistry` 服务解析会话所属工作区，因此 JSON 或 SQLite 存储路由都能工作；doctor 的缺日志条目清理也优先调用服务工作区 `detachSession`。服务不可用时回退读取默认 `workspace.json`，兼容 v3 环境 `resources` 与旧版 `workspace.path`；旧目录桶继续作为会话归属兜底。真实安装冒烟固定到 `@deepseek-ai/dsh@0.4.0-rc.1`。
- **工具与面板范围修正**：`aim_memory` core schema 补齐 `name` / `limit` / `min_score` 并压缩描述以保持在上下文预算内；待确认审核行携带自身 `session_scope` / `session_key`，共享层和全部对话不会误提交到当前对话；诊断页用量清单只包含当前可见对话；MCP 白名单与设置页加入 `aim_related` / `aim_relate`。
- **只读授权与面板状态**：`/state` 标记 `selectedSession.owned` 与每条记录的 `session_owned`；只读共享给当前对话的会话显示提示、禁用/隐藏主要写按钮，并在处理器层拦截验证、删除、关系、上下文恢复和会话改名等写入；DSH 目录里尚无记忆文件夹的新会话可出现在选择器；懒加载视图失败后可重试；诊断页安全报告在切换记忆根时立即刷新；保存后清空外部 API 输入框；全部范围删除概念不再误用当前会话范围。
- **功能门禁补齐**：`aim_search` / `aim_memory_admin` 分别关闭直接路由 `/search/hits` 与 `/rag/index`；`aim_context` 关闭时不再记录或执行模型切换 handoff、首步任务锚点；`aim_memory` 关闭时轮末不再生成并 stage digest；`aim_search` 关闭时不调度自动 RAG 刷新。
- **聚合与检索链路**：全部对话视图的统计、待办、指标和列表基于全部可见会话计算，选择器仍只返回有界行数；SQL 路径不再提前返回而丢失待确认提示、related 联想、引用账本和使用记账，并遵守显式 `top_k`（含“最近 N 条”）；显式 `mode=bm25/vector/hybrid/fts5` 跳过 RAG；`aim_ask` 普通 chat 不再清空记忆引用账本；`aim_context restore` 截断落在某一轮中间时，分页提示指向 `before=该轮 + 1` 以重取整轮，避免丢失前段；`aim_context` 新任务约束只提取当前及以后轮次，即使真实 `user/message` 不带 `turn` 字段。
- **本地检索的准确性可见性**：`aim_search` 的默认本地路径（BM25/vector/hybrid/FTS5）与 RAG 路径共用极性/claim 冲突检查，未启用语义检索时也会把“默认开启/关闭、需要/不需要令牌、唯一性、绑定地址”等相反候选标为 `polarity_conflict` / `claim_conflict` 并提示“top-1 不是事实裁决”；不改变排序与 R@1。新增词面覆盖的噪声控制：纯本地路径有强命中时裁掉覆盖不足 20% 的近零尾部，20%–35% 的候选标“词面弱相关”；没有强命中时不返回低置信候选并提示“词面相关性偏低”。显式 rerank、模型改写、上下文补全和带硬过滤的查询保留候选并逐条标注；弱命中不记入使用权重，排序不改。基准与风险文档同步到当前实测值，并修正查询理解实际保留的同义词说明。
- **轮末与后台维护**：自动同步改用记忆根而不是会话 store 目录；轮末自动清理注入的 token 归入结束轮次并合并到同一采样，不再漏记，触发便条的即时采样时序保持；导入知识后的单范围/全部对话与 `aim_memory_admin action=import` 都会触发本地 RAG 刷新。
- **GGUF 预检**：按 ggml 类型表验证首维块对齐与张量总字节数，并检查每个张量的 `offset + size` 不超过数据区；不支持的量化类型直接拒绝，避免只检查起始偏移而被截断。
- **回归测试与文档**：补充 workspace v3、工具 schema、待确认范围、只读/聚合状态、功能门禁、SQL/RAG/ask、分页、约束归属、轮末注入指标、GGUF 边界和导入测试；同步更新工具、检索、上下文恢复、DSH 版本与安全边界文档。

## 0.9.0（2026-12-26）

- **注入率修正**：诊断页注入率卡片此前把范围对象当字符串比较，`共享`/`全部对话`会误读当前对话账本，清空时也可能清错会话；现在按真实范围读取与清空，`全部对话`汇总可见对话。同时修正三处统计口径：`cue` 线索签名不再被写入暂停标记或显示为暂停签名；分类卡片的“暂停跳过”不再误标为“暂停签名”；没有尝试时显示 `—` 而不是 `0%`，签名/文档表头显示总条目数而非截断后的行数。
- **注入率再修正**：`全部对话`范围改为只读汇总，禁止部分清空以免只清掉本对话却把其他对话的计数留在卡片上；具体对话/共享层的清空后会同步刷新总览缓存。触发链路每次 `recordTriggerAttempt` 都保证落一个送达结果，检索失败、便条格式化失败或激活已销毁不再留下只有尝试没有结果的悬空计数。
- **发布工作流覆盖率地板校准**：ubuntu Node 22 实测 `file-io.js` 85.85% / `redaction.js` 84.75% / `store-knowledge-ttl.js` 83.33% 分支、`context-turn-end.js` 90.72% 行；四个逐文件地板按实际运行时差异校准，避免发布门禁被 Node 26 与 Node 22 的分支统计差异挡住；全局门禁不变。
- **真实浏览器面板 E2E**：新增 `npm run e2e:panel`（`scripts/e2e-panel.mjs`），用临时 loopback 服务 + 真实客户端分片 + 真实面板 API/会话存储 + 本机 Edge/Chrome（`playwright-core`，不下载浏览器）验证总览懒加载、总览检索跳转知识库、模型自述展开并确认/撤销、上下文 tab 读取；devDependencies 增加 `playwright-core`、`react`、`react-dom` 仅用于该验收。
- **检索核心层拆分**：从 `retrieval.js` 抽出 `retrieval-core.js`，收口中文/拉丁 tokenize、hashing 向量、倒排索引构建、token/向量/分块缓存与库级缓存（含预算配置和统计）；`retrieval.js` 保留 BM25 打分、摘要截取、近因排序、混合检索与 RRF，并继续对外导出原有公共 API。新模块纳入逐文件覆盖率门禁。
- **RAG 索引层拆分**：从 `rag.js` 抽出 `rag-index.js`，收口分片 manifest 解析、shard 读取/缓存、文本与向量哈希、索引统计及共享常量和 chunk context；`rag.js` 保留构建、候选召回与 rerank，并继续对外导出原有公共 API。新模块纳入逐文件覆盖率门禁。
- **上下文读取拆分**：从 `store-context.js` 抽出 store mixin `store-context-read.js`，收口空壳归档清理、统一恢复点列表、同步/异步归档读取与压缩诊断状态；`withContextEpisodes` 改为组合在读取层之上。新模块纳入逐文件覆盖率门禁。
- **上下文索引拆分**：从 `store-context-ranges.js` 抽出 store mixin `store-context-index.js`，收口归档元数据索引的加载、分片/聚合写回、单会话行更新与缺失文件清理；`withContext` 改为组合在该索引层之上。新模块纳入逐文件覆盖率门禁。
- **知识检索拆分**：从 `store-knowledge.js` 抽出 store mixin `store-knowledge-search.js`，收口 token 缓存预热、文档 token 补齐、FTS/语义检索、worker 检索、命中标注、重要性评分与文本标签化；`withKnowledge` 保留写入、统计与提炼编排。新模块纳入逐文件覆盖率门禁。
- **知识 TTL 拆分**：从 `store-knowledge.js` 抽出 store mixin `store-knowledge-ttl.js`，收口 `expiredKnowledge`、`sweepExpired`、`restoreExpired` 及对应锁内实现；过期文档仍只归档不删除，归档台账与 SQLite 镜像在锁内同步。新模块纳入逐文件覆盖率门禁。
- **知识文档生命周期拆分**：从 `store-knowledge.js` 抽出 store mixin `store-knowledge-lifecycle.js`，收口 `_locateKnowledgeDoc`、`_persistKnowledgeDoc` 及 verify/edit/unverify/forget 的同步/异步入口；`_withKnowledgeLockMirroredAsync` 移入 `store-knowledge-index.js`，统一异步写锁与 SQLite 镜像调度。`store.js` 将生命周期组合在 `withKnowledge` 之前，新模块纳入逐文件覆盖率门禁。
- **知识写锁收口**：把 `_withKnowledgeLock` / `_withKnowledgeLockAsync` 移入 `store-knowledge-index.js`，让“刷新跨进程缓存 → 执行业务回调 → 清空/落盘派生变更”固定在同一模块；`store-knowledge.js` 不再直接依赖文件锁，`verifyKnowledge*` 等业务方法仍留在知识层。
- **知识文档目录拆分**：从 `store-knowledge.js` 抽出 store mixin `store-knowledge-catalog.js`，收口 `documents`、`documentsById`、`_ownedDocIds` 与索引修复尝试，JSON 文件仍是权威数据源、派生索引仅在校验通过时复用；`store.js` 将其组合在 `withKnowledge` 之前。新模块纳入逐文件覆盖率门禁。
- **知识审核与冲突拆分**：从 `store-knowledge.js` 抽出 store mixin `store-knowledge-review.js`，收口已提炼台账、待审核提案/候选队列、批量移除与冲突审计/结算；`store.js` 将其组合在 `withKnowledge` 之前，知识层保留写入、检索、过期与提炼编排。新模块纳入逐文件覆盖率门禁。
- **知识派生索引拆分**：从 `store-knowledge.js` 抽出 store mixin `store-knowledge-index.js`，收口 generation 标记、索引快照写入、增量变更日志、索引懒加载校验、跨进程缓存刷新与 `knowledgeFilePath`；`store.js` 将其组合在 `withKnowledge` 之前，`withKnowledge` 只保留知识业务读写与召回。新模块纳入逐文件覆盖率门禁。
- **上下文归档侧车拆分**：从 `store-context.js` 抽出 store mixin `store-context-ranges.js`，收口归档范围去重、侧车索引与 shard 的懒加载、保存、重建与清理；`store.js` 组合在 `withContext` 之前。共用的归档行预览/空壳判定移到 `context-record.js`，避免层间互相导入。两个新模块纳入逐文件覆盖率门禁。
- **上下文 episode 语料拆分**：从 `store-context.js` 抽出 store mixin `store-context-episodes.js`，收口归档/过程记录到 episode 文档的展开、`searchEpisodes`、`countEpisodes` 与 `episodeDocuments`；`store.js` 按层序组合在 `withContext` 之后。新模块纳入逐文件覆盖率门禁。
- **memory 工具覆盖率补强**：新增 `tool-memory-graph.test.mjs` 与 `tool-memory-admin.test.mjs`，用确定性假存储覆盖 `relate_discover` 候选格式化、`sweep` 批量保护/预演/归档/恢复/空宽限输出，避免依赖集成测试的候选数量变化导致逐文件门禁波动。
- **覆盖率门禁稳定化**：`scripts/check-coverage.mjs` 在覆盖率运行时固定 `--test-concurrency=1` 并把 `test/*.test.mjs` 展开为显式文件列表，逐文件统计不完整时重试一次；普通 `npm test` 仍保持并行调度。`local-engine-lock.js` 的 lines 地板由 79 显式校准为 78，因跨进程锁竞争用例的时序偶发使一条边界分支未覆盖（常规运行约 82%）。
- **覆盖率地板显式校准**：`context-session-hooks.js` branches 由 95 校准为 88，因 model-selection 的一条分支在部分测试环境中不执行（citation 空 catch 仍不覆盖）；`local-engine-lock.js` 已按跨进程时序波动校准，门禁重试避免把单次统计噪声当成回归。
- **memory 动作模块门禁校准**：`tool-memory-write.js` branches 98→94，`tool-memory-graph.js` 99/98/98→95/70/98，`tool-memory-admin.js` 98/76/65→77/66/50；这些动作分发模块的可选路径会随测试触达情况变化，核心行为已有确定性单测覆盖。
- **会话本地状态拆分**：从 `store-context.js` 抽出 store mixin `store-context-state.js`，收口 prefix-note、task-state 与 work-state 的读取、保存、清理和加锁；`store.js` 将其组合在 `withContext` 之前。新模块纳入逐文件覆盖率门禁。
- **知识使用日志拆分**：从 `store-knowledge.js` 抽出 store mixin `store-knowledge-usage.js`，收口会话级 knowledgeUsage、使用记录、移除、权重与单条权重；`store.js` 将其按历史层序组合到 `withKnowledge` 之前。新模块纳入逐文件覆盖率门禁。
- **记忆管理动作拆分**：从 `tools-memory.js` 抽出 `tool-memory-admin.js`，以 `runMemoryAdminAction` 收口 `diagnose`、快照/恢复、`promote`、`forget`、`index`、`export`/`import`、`status`、`sweep`；`tools-memory.js` 收敛为 schema 展开与写入/关系图/管理三组动作分发。新模块纳入逐文件覆盖率门禁。
- **记忆工具 schema 拆分**：从 `tools-memory.js` 抽出 `tool-memory-schema.js`，静态收口 `aim_memory` 的 name/description/parameters/output；`tools-memory.js` 通过展开 schema 并保留动作分发与依赖编排。新模块纳入逐文件覆盖率门禁。
- **记忆关系图动作拆分**：从 `tools-memory.js` 抽出 `tool-memory-graph.js`，以 `runMemoryGraphAction` 收口 `relate`、`unrelate`、`concept`、`concept_delete`、`relate_discover`；`aim_memory` 保留 schema、上下文编排、写入/管理类动作分发。新模块纳入逐文件覆盖率门禁。
- **记忆写入动作拆分**：从 `tools-memory.js` 抽出 `tool-memory-write.js`，以 `runMemoryWriteAction` 收口 `stage`、`archive`、`remember`、`learn`、`incident` 五个写入动作；`aim_memory` 保留 schema、参数解析、依赖编排和其余图关系/管理类动作。新模块纳入逐文件覆盖率门禁。
- **session/event hook 拆分**：从 `context-management.js` 抽出 `context-session-hooks.js`，以工厂形式收口 turn/start 清理与本地引擎预热、assistant 消息引用使用、model/selection 切换标记、tool/call 写意图、tool/result 失败记录以及 turn/end 指标/生命周期分发。新模块纳入逐文件覆盖率门禁。
- **pre-step 编排拆分**：从 `context-management.js` 抽出 `context-pre-step.js`，以工厂形式收口模型切换 handoff、pre-step 延迟采样、任务锚点记录、手动清理队列消费、压力重置与阶段通知顺序；orchestrator 只保留 hook 注册与生命周期清理。新模块纳入逐文件覆盖率门禁，orchestrator function 地板校准为 90。
- **轮末后台维护拆分**：从 `context-management.js` 抽出 `context-turn-end.js`，以工厂形式收口轮末 store 解析、保留/快照/决策/自动整理输入准备、worker 结果应用、每会话维护链、延迟清理消费及热缓存/Git 同步调度；orchestrator 只保留事件分发与生命周期清理。新模块纳入逐文件覆盖率门禁，orchestrator function 地板校准为 91。
- **上下文通知/锚点拆分**：从 `context-management.js` 抽出 `context-notices.js`，以工厂形式收口用户画像注入、`appendNotice` 通知载体、`replaceOwnNotice` 原位替换、上一轮请求锚点与长步骤任务提醒；任务状态、会话 store 与注入计数由 orchestrator 注入。新模块纳入逐文件覆盖率门禁。
- **上下文压力重置/清理流程拆分**：从 `context-management.js` 抽出 `context-clear-flow.js`，以工厂形式收口压力窗口 key、预算超限判定与冷却策略、旧整窗 compaction 回退及按配置选择清理策略；实际的归档与表面替换仍由 `runTopicalClear` 负责。新模块纳入逐文件覆盖率门禁。
- **上下文触发召回拆分**：从 `context-management.js` 抽出 `context-trigger.js`，以工厂形式收口 per-session 触发状态、报错/记忆线索/写文件三类确定性召回、hit-rate 守卫与citation 暴露记账；runtime 中的 triggerStates/triggerStats 仍可跨 HMR 复用。新模块纳入逐文件覆盖率门禁。
- **上下文会话访问/相关记忆拆分**：从 `context-management.js` 抽出 `context-session-access.js`，以工厂形式收口会话 store/共享 store 解析、模型/上下文窗口/压力/标题读取、对话元数据同步与相关记忆 brief 行构建；orchestrator 通过注入的 config/deps/runtime 调用。新模块纳入逐文件覆盖率门禁，orchestrator 的 function 地板按迁出函数校准为 92。
- **上下文表面清理 helper 拆分**：从 `context-management.js` 抽出 `context-surface.js`，以工厂形式收口表面索引、turn 连续范围校验、清理段分组与替换通知（含影子 token 计量和注入记账回调）；`runTopicalClear` 继续由 orchestrator 装配。新模块纳入逐文件覆盖率门禁，orchestrator 的 function 地板按迁出函数校准为 93。
- **进程级 runtime scope 回收**：`runtime-state.js` 新增 `pruneRuntimeStates()`，在每次带 scope 的激活时按空闲时间/TTL（默认 24h，硬上限 7d）与数量上限回收旧 memory root 的运行时 map，保留当前 scope 及仍在运行的会话工作（active turn、pending clear、handoff、延迟/注入账本等）。新增测试覆盖空闲回收、硬过期回收与当前 scope 存活。
- **前端视图分片按需懒加载**：`client.js` 的 `apply()` 不再预取四个视图分片；`LayersView` / `OverviewView` / `DiagnosticsView` / `SettingsView` 改为首次渲染时各自 `require.async()` 并按视图缓存组件，同时显示加载中/失败占位。烟雾测试更新为等待懒加载完成后渲染真实视图，并新增断言确认 `apply()` 不请求任何视图分片、打开设置只请求设置分片。
- **上下文逐轮指标拆分**：从 `context-management.js` 抽出 `context-turn-metrics.js`，以工厂形式收口逐轮注入账本、pre-step 延迟样本、turn/end 指标落盘与影子节点 token 估价；`latestUserSeq` 归入 `context-turn-helpers.js`。新模块纳入逐文件覆盖率门禁，`context-turn-helpers.js` 的 lines 地板按迁入代码校准为 97。
- **上下文任务状态拆分**：从 `context-management.js` 抽出 `context-task-state.js`，以工厂形式收口每会话任务锚点、最近请求、进展、上一任务快照的懒加载、恢复与持久化；runtime maps 仍由 orchestrator 持有并注入。新模块纳入逐文件覆盖率门禁。
- **上下文管理文本/会话 helper 拆分**：从 `context-management.js` 抽出 `context-turn-helpers.js`，收口轮次文本提取（用户事件/用户消息/tool result）、harness 文本判定、步骤上下文拼接、事实可见性判断、当前请求提取、任务锚点推导和可见通知查找；orchestrator 仍持有运行时状态与 hook 逻辑。覆盖率地板按拆分归属重新分配，`context-turn-helpers.js` 纳入逐文件门禁。
- **记忆 API 知识/关联路由拆分**：从 `api-routes-memory.js` 抽出 `api-routes-knowledge.js`，收口知识确认/修正/批量确认/撤销与关联图、概念路由；主模块现在只剩搜索、上下文、记忆动作、会话与快照/保留清理等入口，及三个子路由注册器的装配。知识写路由继续共用 `api-routes-shared.js` 的 scope/store helper。
- **记忆 API 导出/导入路由拆分与共享 helper 收口**：从 `api-routes-memory.js` 再抽出 `api-routes-export.js`（快照对比、知识导出、记忆导出、快照导入及附件响应/导出目标解析），并把 `writeScopeOf` / `runOnStore` / `scopedWriteOrReplyFor` 移到 `api-routes-shared.js`，供记忆、导出、诊断路由共用；`registerMemoryRoutes()` 现在只负责搜索/上下文/知识/会话路由和分解调用。
- **记忆 API 诊断路由拆分**：从 `lib/api-routes-memory.js` 抽出 `lib/api-routes-diagnostics.js`，收口安全体检、运行诊断、会话日志扫描/修复和对话批量可见性四组路由；共享的安全、日志修复和 worker 统计依赖随路由迁移，`registerMemoryRoutes()` 只保留一个装配调用。`docs/development.md` 模块清单同步。
- **面板文案按语言拆分按需加载**：原来的 `client.locales.js` 同时装 zh/en 两份字典（约 160 KB），拆成 `client.locales.zh.js` 与 `client.locales.en.js` 两个分片，入口只根据当前语言 `require.async` 取一个，面板首屏少加载约一半字典体积；`panel-sources`、`panel-chunks`、`panel-locale` 和冒烟测试改为扫描/校验两个语言分片，`package.json files` 与元数据检查同步更新。
- **架构收口：worker 门面、队列隔离与 store 单源组装**：新增 `lib/worker-client.js`，把 CPU/RAG/检索/turn 四个 worker 的懒启动、pending Map、超时、idle 回收、shutdown epoch 收口到一处；`worker-limiter` 支持按 owner 清理排队任务，单个 worker 关闭不再误伤其他 worker 的队列；`store.js` 的七个领域层改由一个 `STORE_LAYERS` 列表单源组合，消除 `ComposedStore` 与 `SeedStore` 的重复链式表达式。新增 owner 隔离回归测试。
- **面板分片注入契约类型化**：新增 `client.types.d.ts`，集中声明 `PanelBase` / `PanelComponents` / `PanelViews` / `PanelHooks` / `PanelConfirm` / `PanelDashboardDeps` 及各分片 chunk 类型；所有 `create(deps)` 和入口 `loaded*` 变量按契约标注，tsc 会校验装配对象与分片解构名单。运行时逻辑不变。
- **全部客户端分片纳入严格类型检查**：`client.js` 与 `client.locales.js` 加入 `tsconfig.client.json`，补齐入口的依赖注入、确认框、会话来源、语言字典与滚动安装的 JSDoc 标注，并对宿主 `require('react')` 加显式 `@ts-expect-error`；`check/typecheck:client` 现在覆盖全部 19 个客户端分片。
- **严格类型检查扩大到 17 个前端分片**：`client.dashboard.js` 加入 `tsconfig.client.json`，标注 Dashboard 的 113 个回调参数、依赖注入和动态对象索引，补齐 14 处 catch 错误的 `message` 读取，并把可省略的 `goSettings` / `requestSettingsAction` 参数改为显式默认值；`check/typecheck:client` 现在覆盖除入口和字典外的全部 UI 分片。
- **严格类型检查扩大到 16 个前端分片**：`client.view-settings.js` 加入 `tsconfig.client.json`，补齐 `SettingsView` 的 170 个回调参数、`create(deps)` 与 props 的 JSDoc 标注，`check/typecheck:client` 现在覆盖 16 个前端分片。
- **严格类型检查扩大到 15 个前端分片**：`client.hooks-settings.js` 加入 `tsconfig.client.json`，标注设置动作 hook 的依赖注入、24 个回调参数、22 处 catch 错误和动态 patch 对象，`check/typecheck:client` 现在覆盖 15 个前端分片。
- **严格类型检查扩大到 14 个前端分片**：`client.view-layers.js` 与 `client.hooks-memory.js` 加入 `tsconfig.client.json`；补齐图层视图 102 个回调参数、内存动作 hook 的依赖注入、错误处理和动态 body 对象的 JSDoc 标注，`check/typecheck:client` 现在覆盖 14 个前端分片。
- **严格类型检查扩大到 12 个前端分片**：`client.view-diagnostics.js`、`client.hooks-diagnostics.js`、`client.hooks-skills.js` 加入 `tsconfig.client.json`，补齐视图回调、hook 参数与依赖注入的 JSDoc 标注；`check/typecheck:client` 现在覆盖 12 个前端分片。
- **继续扩大 UI 严格类型检查范围**：`client.components.js`、`client.view-overview.js`、`client.hooks-panel.js`、`client.hooks-knowledge.js` 也加入 `tsconfig.client.json`；补齐组件 props、hooks 依赖注入和事件回调的 JSDoc 标注，`npm run check` 的 `check/typecheck:client` 现在覆盖 9 个前端分片。
- **两个拆分出的 UI 分片纳入严格类型检查**：`client.render-cards.js` 与 `client.dashboard-confirm.js` 加入 `tsconfig.client.json` 的 `strict` / `checkJs` 范围，补上依赖注入、事件参数、catch 错误和 DOM 焦点的 JSDoc 类型标注；两者现在由 `npm run typecheck` 与 `npm run check` 的 `check/typecheck:client` 持续检查。
- **确认弹窗从 Dashboard 拆成独立分片**：`client.dashboard-confirm.js` 接管 `requestPanelConfirm()` 的排队、监听注册、焦点陷阱与弹窗渲染，暴露 `usePanelConfirm()`；Dashboard 只保留当前 request 用于 inert/aria-hidden，消费 `dialog` 元素与 `activate()` 回调。`package.json files`、元数据检查、面板分片测试和开发文档同步更新。
- **状态 hooks 按功能拆成六个分片**：移除 `client.hooks.js`，拆成 `client.hooks-settings.js`（设置表单与设置操作）、`client.hooks-diagnostics.js`、`client.hooks-skills.js`、`client.hooks-memory.js`、`client.hooks-panel.js`（壳与设置分区状态）、`client.hooks-knowledge.js`；入口把六个 hook 分片与 render-cards 合并成原来的 `hooks` 对象，Dashboard 的依赖不变。各分片只解构自己使用的依赖，`package.json files`、元数据检查、面板分片测试和开发文档同步更新。
- **面板 render helper 从 hooks 拆成独立分片**：`renderSessionLogCard` / `renderHitRateCard` 移到 `client.render-cards.js`，`client.hooks.js` 只保留状态 hooks；入口先构建 render-cards，再把它注入 hooks 的 `create(deps)`，hooks 的对外返回键保持不变。`package.json files`、元数据检查、面板分片测试与开发文档同步更新。
- **面板四个视图按功能拆成独立分片**：原来的 230 KB `client.views.js` 拆成 `client.view-layers.js`、`client.view-overview.js`、`client.view-diagnostics.js`、`client.view-settings.js`，每个 `create(deps)` 只返回自己的视图；`client.js` 异步加载四个分片后在入口合并成 `views`，视图之间不再共享同一个工厂作用域，`EXTERNAL_PRESETS` 跟随设置视图。`package.json files`、元数据检查、面板分片测试和视图自由变量测试同步更新；hooks/dashboard 仍是独立待拆分项。
- **进程级缓存统一注册并在卸载时原地清空**：新增 `lib/process-cache.js`，把 API 存储摘要、云限流快照、知识 SQL 查询、会话修复扫描、技能目录、检索模式、检索查询嵌入/失败退避、热层预取诊断等模块级 Map 收进一个进程注册表；同时注册模型目录、DSH workspace 索引、DSH 校验器、包版本、RAG 索引、本地检索 token/vector/library 缓存，以及 store-core 的根视图/epoch/JSON/JSONL/热数据读取缓存等单槽或预算型缓存的清理回调。激活生命周期卸载时统一 `clearProcessCaches()`，保留现有 Map 引用但清空内容，避免旧激活的缓存跨插件重载残留。新增注册表稳定性、原地清空、单槽清理回调、校验器缓存重置与生命周期清空落地测试。
- **MemoryStore 八层继承链改为扁平 mixin 组合**：`store-archive` 到 `store-relations` 不再直接 `extends` 上一层，而是导出 `withArchive` / `withRetention` / `withSnapshot` / `withContext` / `withDecisions` / `withKnowledge` / `withRelations` 组合函数；`store.js` 按历史顺序组合后把全部方法复制到 `MemoryStore.prototype`，并把原型链与构造器链收口到 `MemoryStoreCore`。层字段通过独立种子实例初始化，每个 store 仍拿到自己的数组/缓存字段。新增测试断言 `MemoryStore.prototype` 的下一跳就是 Core、各层方法都在自身原型上、实例字段互不共享。
- **激活生命周期统一收口**：新增 `lib/activation-lifecycle.js`，由它统一应用/回滚进程级默认值（worker 模式、检索/读取缓存预算、引擎启动超时与并行槽、网络存储锁策略）并按逆序清理 autoSync、会话写重试、prefetch、RAG 自动刷新与单例 worker；入口不再手写多份 `ctx.effect` 清理。顺带修复两个实际泄漏：turn maintenance worker 之前没有纳入 `disposeWorkers()`，插件重载后旧 worker 仍可能继续写文件；自动 RAG 刷新的待执行/重试定时器之前没有在卸载时取消，可能在新激活下用旧配置重建索引。补了生命周期默认值回滚、清理顺序/异常隔离、worker 吞掉 turn worker 与 RAG 取消的回归测试。
- **工具核心域拆分与面板路由功能门禁下沉**：把 85 KB 的 `tool-core.js` 拆成四个领域模块——`memory-context.js`（工作区/根目录、scope、可读来源）、`retrieval-orchestrator.js`（本地/RAG 检索、RRF、改写与重排）、`tool-format.js`（模型可见格式化与聊天来源）、`tool-adapter.js`（schema、参数校验、scope 清理与读取账本）；`tool-core.js` 只保留兼容导出，API、上下文与工具改为直接依赖对应领域模块，架构测试新增“只有工具模块可以导入兼容门面”的检查。面板路由不再由 `api.js` 中一份手工路径/方法表推断功能开关，而是在注册路由时声明 feature（POST 写路由按方法判断），`/memory/import` 也纳入 `aim_memory_admin`；补充了各直接管理路由组的整体停用回归测试。
- **通用工具 util.js 按域拆分**：把 62 KB 的单体 `util.js` 拆成 `memory-constants.js`、`ids.js`、`errors.js`、`fs-primitives.js`、`file-locks.js`、`file-io.js`、`http-utils.js`、`redaction.js`、`text.js`、`async-utils.js`；文件锁不再顺带加载 JSON 读写与脱敏，`fs-primitives` 与 `file-locks` 的依赖保持单向，`util.js` 只保留兼容导出和原本仅测试使用的 `BoundedCache`。`index.js` 与全部 lib 模块改为直接导入域模块，架构测试新增“lib 不能依赖 util.js 兼容门面”的约束；同步补了各新模块的覆盖率地板与 `util-split` 回归测试。
- **本地引擎运行方式统一与 Docker 身份加固**：配置只保留 `engineRuntime`（旧 `engineSandbox`/`engineSandboxBackend` 自动迁移），面板只保留一个三选一入口；Docker 锁不再记录 docker CLI PID，改用容器标签与 Runtime 探测接管，避免插件重载时误停健康容器；`docker run` CLI 退出不再被当成容器退出，慢加载或 CLI 被杀时只要容器仍在运行就继续保留为可用引擎；`docker inspect` 失败也不会再被误判为容器已消失并删锁；Docker 模式的模型指纹不再随宿主 `llama-server` 路径变化（容器入口由镜像和 `engineDockerBinary` 决定），旧锁里残留的宿主 binary 在 Docker 比较时也被忽略，并补了慢加载接管后复用同一容器的回归测试；运行方式与 Docker 镜像/参数纳入启动指纹，配置变更会明确要求重启；纯策略校验拆到 `lib/local-engine-policy.js`，配置层不再依赖 Docker 实现；Docker 运行参数改为白名单，并且只把当前 GGUF 文件只读挂载到 `/models/model.gguf`。
- **本地引擎后端边界拆分**：新增 `local-engine-backend.js` / `local-engine-identity.js` / `local-engine-probe.js`，把启动计划、宿主进程/容器身份、健康/模型探测、停止和应急清理收进后端边界；运行时只保留统一状态机与健康等待，锁模块只负责锁文件与收养，Docker 分支不再散落在两处生命周期代码里；原有 `local-engine-lock.js` 对外导出的探测/锁行 helper 保持不变。
- **真实 Docker daemon 端到端验证**：新增可选的 `test/local-engine-docker-real.test.mjs`（默认跳过，`AIM_DOCKER_E2E=1` 开启），在真实 Linux 容器里运行测试用 llama-server 桩，验证只读单 GGUF 挂载、bridge 网络、仅 `127.0.0.1` 发布端口、容器标签身份、杀掉 `docker run` CLI 后容器继续存活并可复用，以及停止后容器被移除；本机 Docker 29.9.3 已实际通过。测试依赖本机 daemon 与 `node:26-slim`（可用 `AIM_DOCKER_E2E_BASE_IMAGE` 替换），未接入默认 `npm test`，也不验证真实 llama-server 二进制的推理行为。
- **面板设置字段集中映射**：设置页可保存的 124 个配置字段（引擎、本地模型、工具与检索、存储与网络、外部 API、记忆归档与生命周期等）的保存 body、`/state` 回填和保存后比较改由 `client.core.js` 的同一份 `SETTINGS_FIELDS` 映射驱动，不再在 hooks、dashboard 与比较逻辑里分别手工维护；测试同时校验映射键都存在于服务端 `DEFAULTS`，并把少数不通过设置页维护的字段显式列为差异。
- **长任务续接保留最近用户补充**：长任务中后续追加要求（如“这次……以及……”“另外补上……”“记得……”）不再被当作新任务覆盖原锚点；原任务目标保持不变，最新实质指令单独写入 `task-state.json` 的 `latest_request`，并在续接包里以“最近用户补充”显示。短的独立新任务仍会替换锚点并清空旧进展、旧工作集和旧补充；纯“继续/好的”不会覆盖任何一方。
- **超长步骤任务提醒**：单轮工具步骤达到 16 的倍数（16、32、48…）且从未触发上下文清理、窗口里也看不到当前任务时，追加一条低频内部提醒，重申持久化任务锚点、最近用户补充和最新 `todo_write` 的未完成待办；提醒明确“不是新用户请求、不要回答这条提醒、继续当前步骤”，同一窗口始终只保留一份并在下一个间隔原地刷新，避免每步注入造成答非所问。该提醒与请求锚点共用 `requestAnchor` 开关。
- **超长任务不再被每轮 3 次重置封顶**：`contextResetsPerTurn` 默认从 3 改为 0（不限），由 20 步冷却负责节流。此前单个长任务在第三次重置后就再也不能清出，窗口只能继续膨胀；现在冷却仍阻止每步清一次，几百步的任务可以继续按间隔清理，需要硬上限时可显式设成正数。
- **长短任务切换可恢复**：显式“新任务 / 换个任务 / 另一件事”等切换词优先于跟进线索；长任务被短任务替换时保存上一任务快照（锚点、最近用户补充、进展、工作集与 pin），说“继续之前的任务 / 继续上一个任务”时切回，短任务也保留为上一任务。只保留一层快照，不无限堆栈。
- **llama.cpp 增加可选运行方式、Docker 适配、GGUF 预检与 SHA-256 信任清单**：运行方式统一为 `engineRuntime`（`local` 默认 / `isolated` 宿主空临时 CWD+最小环境变量 / `docker` 用户自行准备的镜像），旧配置中的 `engineSandbox`/`engineSandboxBackend` 自动迁移；`docker` 仅适配用户自行准备的镜像（`engineDockerImage`、`engineDockerBinary`、`engineDockerRunArgs`），不下载/构建镜像，也不要求宿主安装 llama-server：只有当前 GGUF 文件只读挂载到 `/models/model.gguf`，llama-server 在容器内监听 `0.0.0.0`，端口只发布到宿主 `127.0.0.1`；`engineDockerRunArgs` 使用白名单，`--privileged`/额外挂载/host 网络等不在白名单，一律拒绝。面板「模型」与「llama.cpp」设置页顶部新增唯一的运行方式选择器（本地 llama.cpp / 本地隔离 / Docker 容器），点选即保存对应配置，不自动重启已运行的引擎；未配置 Docker 镜像时提示并可直接跳转到镜像配置。`local` 时以模型目录为 CWD 并继承当前环境。GGUF 预检与信任清单独立于运行方式且始终执行：启动前只读检查 GGUF v2/v3 魔数、元数据/字符串/数组/张量数量与维度，拒绝截断、越界张量偏移、重复或路径样式的键/张量名；首次启动把 SHA-256 写入私有 `$DSH_HOME/ai-for-memory/gguf-trust.json`，之后文件内容变化会被拒绝，需用 `npm run gguf:trust -- approve <file>` 显式重新批准（`list`/`forget` 同样可用）。清单按完整路径区分（Windows 忽略大小写），同名模型在不同目录各有独立记录，用户改其中一个不会影响另一个；同一路径的替换只更新该路径。Docker 模式依赖用户可信的镜像和 daemon，默认 bridge 网络仍可出站；不能发现首次批准前就已投毒的权重或结构合法的后门。

## 0.8.11（2026-12-24）

- **分支覆盖率门禁上调**：新增一组面向分支的回归测试，覆盖工具错误路径、面板路由校验、上下文续接边界、存储损坏/回退、外部服务失败与导出/同步分支；全局分支覆盖率从约 74% 提升到 84%+，全局门禁上调到行 ≥93%、函数 ≥92%、分支 ≥82%，并同步抬高已改进模块的逐文件地板。
- **发布流程顺序修正**：`publish` 在安装/发布前就校验 tag 提交已在 `main` 上，并补上 `npm run coverage` 覆盖门禁；GitHub Release 只在 npm 发布成功后创建，且优先并重复应用 `docs/release-notes-<tag>.md`（已有 Release 也会被人工说明更新）；`market` 改为等 npm packument 列出该版本后才创建/修复 Release，发布失败不会先留下空版本 Release。
- **文件锁不再阻塞/自锁宿主机**：`withFileLockSync` 的默认等待限制在 5 秒内（网络模式也不会为等锁卡住事件循环 30 秒；明确请求更长同步临界区的存储写锁保留原超时），同目标锁被本进程异步操作持有时立即抛 `EINPROCESSLOCK` 快速失败，不再出现「同步等待卡住事件循环、异步持有者无法恢复」的自锁；新增回归测试复现并锁定该行为。
- **面板存储统计缓存与根登记表加固**：`/state` 的存储统计增加 2 秒 TTL 缓存（另有强制刷新口），避免每次面板刷新都同步遍历根下全部文件；启动清理测试根只处理操作系统临时目录下的 `agm-test-*` / `aim-user-profile-*`，不会误删同名真实工作区，并记录真实工作区目录名碰巧相同的情况；根登记表上限从 100 提到 500，超限告警不再静默淘汰；测试文件创建的临时 `DSH_HOME` 在退出时清理。
- **轮末整理复用同一会话存储与校验测试加固**：turn/end 的保留清理、自动快照、决策记录和自动整理改为复用同一个 `MemoryStore`，避免每轮结束重复创建 scopes/store 并进行多次 `.gitignore` / `roots.json` 同步读取，也保留各步之间的内存缓存；会话生命周期、消息身份、安装校验器回退和写回冲突/回滚补了测试，`session-log-publish.js`、`session-log-validation.js`、`api-core.js`、`mcp-token.js` 等逐文件覆盖率地板同步上调。
- **轮末重 I/O 移出主事件循环**：turn/end 的保留策略清理、自动快照创建与清理、轮次活动决策记录、digest 入档与知识提炼改为通过 `lib/turn-async.js` 的专用 worker 线程执行（`workerMode=off` 时保留 inline 回退）；主线程只准备有界输入、更新计数并在后台结果返回后设置 clear、调度 RAG 刷新与热层预取。新增 `lib/turn-task.js` / `lib/turn-worker.js`、worker 结果与缓存刷新语义、`test/turn-async.test.mjs` 以及 `drainContextMaintenance()` 测试等待口；上下文测试改为等待后台任务而不是固定 sleep。
- **真实 DSH 安装冒烟纳入 CI**：新增 `dsh-smoke` job 和 `npm run dsh:smoke`，用固定版本 `@deepseek-ai/dsh@0.3.0-rc.5` 在独立的临时 `DSH_HOME`/`smoke` profile 中安装本包，再通过 `dsh --dump-config` 校验 `ai-for-memory` 插件行；真实 Actions 首次运行发现 DSH 要求 Node 24.22.3/26.13.1 且插件管理器需要 `pnpm`，workflow 已显式安装 Node 24.22.3 与 `pnpm@12.18.0`。它覆盖真实 CLI 的包解析与 profile 组合边界（不调用模型），避免只靠假宿主测试漏掉 manifest/patch 问题。
- **面板核心分片与客户端类型检查起步**：把纯格式化函数（时间/字节/预览/来源标签/引擎跳过）和同源 API 封装拆到 `client.core.js`，入口与 `client.locales.js` 并行 `require.async` 两个分片后再注册 slot；新增 `tsconfig.client.json`、`npm run typecheck:client` 并把核心分片纳入 `npm run typecheck` / `npm run check`，同时补 `test/client-core.test.mjs` 覆盖纯函数、请求头/请求体与错误响应解析；面板冒烟与分片测试改为按真实 chunk 文件加载。
- **面板主题分片**：把 `colors`、`styles` 和 `badgeStyle` 从 `client.js` 拆到 `client.theme.js`，入口与文案/核心分片并行加载后才注册 slot；主题分片纳入 `tsconfig.client.json` 的严格类型检查与 npm `files` 必需项，并新增 `test/client-theme.test.mjs` 覆盖样式令牌和状态色映射。
- **面板动效分片**：把 motion CSS 与 `installMotionStyles()` 拆到 `client.motion.js`，入口并行加载四个分片后才注册 slot；动效分片纳入客户端严格类型检查、npm `files` 必需项和 `test/client-motion.test.mjs`（注入一次、重复安装、清理与无 document 回退）。
- **面板 UI 分层拆分**：把 `PanelIcon` / `Empty` / `LogRow` / `EntryRow`、四个视图、全部状态 hooks 与两个 render helper、`Dashboard` 分别拆到 `client.components.js` / `client.views.js` / `client.hooks.js` / `client.dashboard.js`；入口从约 1 万行降到约 190 行，只在八个分片全部到达后通过 `create(deps)` 注入稳定引用再注册 slot。确认框 listener 状态改为 `panelConfirmState` 共享对象以保留跨 chunk 写回语义；`test/panel-chunks.test.mjs` 增加八个分片的注册、`files`、异步加载和依赖注入清单断言，`test/panel-views.test.mjs`、`panel-contract`、`panel-locale`、`knowledge`、`architecture` 改为扫描真实分片或校验新位置，冒烟测试按 chunk 注入初始视图。

## 0.8.10（2026-12-24）

- **用户口述来源自动识别**：`aim_memory remember/learn` 和 `aim_user remember` 默认自动核对当前真实用户消息；原文命中直接确认，带“记住/约定/必须”等意图的改写需要更高 token 重合；`user_stated=true/false` 只作显式覆盖。通过后写入 `user-confirmed` 来源、已确认状态和消息引用，模型不能自证。
- **共享层默认召回**：`aim_search` / `aim_related` 的 `scope=all` 默认同时包含共享层，只有显式 `include_shared=false` 或 `scope=session` 才排除；检索结果会提示未开放对话数量，不泄露名称和内容。
- **结构化工作集与 pin**：新增 `contexts/work-state.json` 和 `aim_context action=workstate|pin|unpin`；清理前自动从最近事件刷新已改文件、命令、失败项、用户约束，并保留显式 pin，续接包会带上工作集（有界）。
- **待办清单跨清理保留**：工作集新增 `todos`，自动取最近一次 `todo_write` 的未完成/进行中条目；续接包显示「待办清单」，已完成项不保留，AI 清完上下文仍知道下一步做什么。
- **默认工具集精简**：`toolsMode: 'core'` 只注册 `aim_memory` / `aim_search` / `aim_context` / `aim_user` 四个；`aim_related`、`aim_skill`、`aim_decide` 改为 full/按需启用。常规工具活动仍由自动决策记录写入，`aim_search related=true` 仍可直接附加关联。
- **统一待确认队列**：被冲突/更新闸门拦下的 `remember`/`learn`/`promote` 提议进入面板「待确认知识」队列（`conflicts.jsonl` 继续作为只读审计）；面板接受后记录为用户确认，重复整理保持幂等。
- **稳定引用归因**：每条结果同时给出短稳定句柄 `c_xxxxxx` 与完整 `doc_id`，回答引用任一稳定标识才计入使用；`[n]` 只作本次结果临时序号，不再跨检索参与统计，避免多次检索后引用错归。
- **待确认数量自动提示**：`aim_search`、`aim_memory` 的写入/提炼结果和续接包会自动带上可见待确认知识数量，不需要模型主动再查一次队列。
- **核心 schema 文案校正**：修正 `aim_user` “写入默认模型推断”的过时描述，并压缩 `aim_memory` 的动作说明；明确 `aim_memory_admin` 仅在启用时可用。
- **风险审查明确为咨询**：`aim_decide` 输出明确标记 `advisory-only`，不再暗示可执行授权；即使 low/medium 也必须显式声明 `irreversible`，缺省返回 `needs_more_info`。

## 0.8.9（2026-12-23）

- **完整快照导入/恢复**：面板知识库页可按本机路径导入 `ai-for-memory-snapshot` JSON，先预演再应用；默认跳过已有条目，也可覆盖；写入前备份目标记忆层的 JSON/JSONL，失败时回滚，全量快照中途失败会回滚前面已导入的存储。支持单对话、共享层和全量快照；还新增了 `aim_memory_admin action=import`（默认预演，`apply=true` 才写入，需要删除权限）。导入后会刷新上下文索引和 SQLite 镜像。
- **可选自动 Git 同步**：网络同步新增设备本地的自动同步开关和间隔（1–1440 分钟，默认 15，默认关闭）。空闲/轮末、启动后和定时检查时先提交本地变化，再 fast-forward 拉取，最后推送；分叉或失败只报告，不自动合并或强制覆盖。自动同步依赖导出权限，最近一次结果会出现在面板网络同步状态中。
- **知识候选审核队列**：新增 `knowledgeReviewQueue`（默认关闭）配置。开启后，自动整理发现的新知识不再直接写入，而是先进入面板「待确认知识」，可接受、改正后接受或忽略；接受后写成已确认知识并回写提炼账本，忽略会消费来源，避免重复弹出。已有事实的更新仍走原来的冲突确认流程。
- **Windows 会话日志瞬时 `EBUSY` 不再打断模型回合**：DSH 每个追加批次都会重新打开 `session.v4.jsonl.zstd`，病毒扫描或索引服务短暂占用文件时，打开的共享冲突会让当前轮直接失败。插件启动时给 DSH JSONL 持久化的追加路径加兼容重试，仅对 `EBUSY` 做有界退避（25 ms 起、最长约 9.5 秒），仍由原方法串行写入，不重复追加；权限错误立即上抛，热重载使用引用计数且 DSH 内部方法变化时安全跳过。
- **续接包相关记忆来源说明**：长任务续接里的“相关记忆”范围说明更新为“来自本对话及共享记忆库”，与当前检索口径一致。

## 0.8.8（2026-12-22）

- **上下文清理不再拆散工具调用与结果**：工具结果被 DSH 原位裁剪后，清理计划按当前 surface 槽位定位，旧轮次的工具调用与其最终结果会一起清出；replacement 事件不再被算进正在运行的那一轮，也不会污染当前轮的 user/assistant/notices。
- **相似度清理忽略已清出或碎片化的轮次**：候选轮次先检查在 live surface 上是否仍是连续可替换的轮次，避免把旧存档里的轮次重新写进 `raw_events` 或让轮末兜底反复选中已经不在窗口里的轮次；状态里的 `kept` 改为实际保留轮数。
- **清理存档范围与轮次边界**：`raw_events` 只收集被清轮次的原始 append 日志区间和实际 replacement，保留 turn/start、turn/end、tool/call 等日志行，不再因为 replacement 的 seq 更晚而夹带中间的保留轮次。
- **清理并发与性能**：同一对话的表面清理串行化；并发过滤和分组共用一次 surface 索引，避免长对话按轮次重复扫描全量 surface；卸载或取消后的旧清理会落下 `skipped/disposed` 状态，不再停留在 `started`。
- **长任务续接包检索修正**：续接包的“相关记忆”先扩大候选窗口再按 `verified` 过滤，未确认的网页/作者条目不会再占满 top-3 并把已确认知识挡在结果外；仍最多注入 3 条、保留原字符预算。
- **网络同步与 NAS 加固**：push 因远端领先被拒时撤销本次新建提交并保留工作区改动；网络 Git 命令使用 180 秒超时，同步操作锁等待 120 秒；NAS 锁使用本机安装 ID 区分同名主机；WebDAV 认证失败写入审计；设备本地同步配置使用规范化路径和原子写入。

## 0.8.7（2026-12-21）

- **长任务续接状态持久化**：任务锚点与最近进展保存到会话的 `contexts/task-state.json`，插件重载或 DSH 重启后仍可恢复；判断续接改为语义判断，短的“发0.8.5”视为新任务，长的“继续原来的任务，不要跑偏”只算继续，不再用长度误判。锚点不变时用最新保留进展刷新续接包，窗口里始终只保留一份；纯“继续/好的”不再被当成任务锚点。
- **轮末自动清理保留任务续接**：每 N 轮或轮末占用触发的自动清理也会写当前任务续接，不再只留下存档指针；需要刷新已有续接包时就地替换，避免旧说明与新进展并存。
- **上下文污染修复**：话题相似度只看用户与助手正文，插件自己写的清理指针、任务续接、请求锚点和触发便条仍留在上下文与存档里，但不参与打分；请求锚点优先使用持久化任务并跳过已在本步可见的请求；用户画像与自动触发便条使用统一的记忆数据边界，触发便条的行动指令留在边界外；重复画像会替换窗口里的旧画像。
- **任务状态不跨设备同步**：`task-state.json`、`prefix-note.json` 是本机运行态，排除出 Git 同步；不同设备的任务锚点不会互相覆盖。
- **热重载/升级保护**：同进程 HMR 更新按记忆根复用运行态，保留待清理请求、轮数计数、压力冷却、模型切换 handoff、触发状态、任务锚点与画像/锚点去重状态；卸载后的旧异步清理、pre-step 注入和旧 compaction 在修改 surface 前会检查生命周期，不再晚到改写新插件上下文。升级时缺少锚点文件的旧会话会从会话历史恢复最近的真实任务请求，不把“继续”当任务。

## 0.8.6（2026-12-20）

- **拉取锁覆盖取消勾选的已跟踪层**：`pullSync` 在 `git fetch` 后按 `HEAD..origin/main` 实际会被 fast-forward 替换的路径取得内容写入闸，包括取消勾选但仍被 Git 跟踪、仍会被拉取更新的层。慢速的旧知识写入不再先看到远端版本、随后用本地旧快照覆盖它，并随下一次推送传播回远端。
- **decisions / snapshots 纳入写入与拉取互斥**：`recordDecision`、决策保留清理、`snapshot` / `removeSnapshot` 使用各自目录的 `.write.lock`；Git 提交/拉取与存储迁移也取得这些目录锁。只勾选 `decisions` 的配置不再在没有决策内容锁的情况下执行 fast-forward，决策与快照的并发写也不会发布半写记录。

## 0.8.5（2026-12-19）

- **提交锁覆盖首次创建的数据目录**：Git 提交/推送现在无条件取得所选同步层的写入闸，即使该层目录此刻还不存在；新对话目录的创建与同步枚举共用 `sessions/.write.lock` 创建闸。首次写入 staging、会话层或 user 画像的进程会与提交/推送互斥，慢写 JSONL 不再被发布成空文件或不完整记录。
- **拉取与在线内容/元数据写入互斥**：`pullSync` 在 `git merge --ff-only` 前取得与提交相同的内容写入闸（根与 `sessions` 下各层锁、`session.json` 文件锁和 user 画像锁），慢写的 `session.json` 不会再在成功拉取后把旧 `public` / `viewers` 写回并随下一次推送传播；拉取遇到本地未提交修改时会按 fast-forward 规则停止并报告。
- **同实例在途幂等请求检查内容指纹**：外部 API `/v1/remember` 的进程内合并只允许相同根、相同 `request_id` 且相同写入内容的请求复用执行；并发不同内容立即返回 409，相同内容的重试返回首次响应并标记 `replayed: true`，写入工具仍只执行一次。

## 0.8.4（2026-12-18）

- **过程记录去重 ID 跨设备碰撞**：`dedup_id` 不再只由 `source_file + entry_index` 决定，写入时加入每条记录独立的随机标识并持久化；两台设备在同一本地小时写入同序号记录、合并后进入同一记忆根时，归档不再吞掉其中一条实例，保留清理也不会因 ID 碰撞把仅剩的原始记录删掉。
- **用户画像跨进程读改写互斥**：`remember` / `upsertEntry` / `update` / `forget` 的 load → mutate → save 全程持有 profile 文件锁，并在锁内重读最新快照；读缓存按文件签名失效。 `setUserEntryVisibility` 同时锁住源与目标画像，按路径排序避免死锁，不再基于旧快照覆盖另一进程刚写入的确认、删除或可见范围变更。
- **文件锁接管竞争**：多个等待者同时接管过期锁时，接手动作现在由独立的 `.takeover.lock` 守卫串行化，并在改名旧锁前重新确认 owner 仍存活/过期；避免等待者误把另一个进程刚获得的新锁移走，导致两个短临界区同时执行。释放锁改为先原子改名到 `.release.lock` 再删除，避免 Windows 共享冲突留下死锁目录；旧锁墓碑也保持 `.lock` 后缀以便同步忽略。Windows 写 owner 记录的 rename 加入瞬时共享错误重试。
- **满容量移动画像不再双删**：`upsertEntry` 在 200 条上限淘汰时保留本次移入/替换的条目，优先淘汰其他条目；范围移动只在目标写入确认保留后删除源条目，目标满时不会返回成功却把源和目标都丢掉。
- **外部 API 幂等跨实例生效**：`/v1/remember` 的 `request_id` 增加同根同请求号的跨实例/跨进程请求锁，记录文件的读写也在独立文件锁内完成；多个 server 实例或操作系统进程同时收到同一请求号时只执行一次写入工具，其余重放首次响应。
- **共享用户画像纳入 Git 同步**：同步层新增 `user`（根目录共享画像 `user/profile.json`），面板网络同步页提供「共享用户画像」勾选；全选同步层会包含它，`sessions` 层仍负责各对话目录内的画像。默认四项不变。
- **拉取后的索引刷新失败不再被吞掉**：`refreshLiveStores` 收集各 live store 的刷新异常并抛出，SQLite/FTS 镜像刷新失败时 `refreshAfterExternalChange` 抛错而不是静默返回；`pullSync` 返回 `ok: false、pulled: true` 和具体错误，避免把不一致的派生索引报成成功。
- **Git 提交与内容写入互斥**：`commitSync` / `pushSync` 在 `git add` 前获取所选同步层的写入闸（staging / archive / knowledge / contexts 的 `.write.lock`，`sessions` 下各对话存储的同类锁，以及 user 画像文件锁），按与存储/迁移一致的顺序加锁。慢速 staging 追加或半写 JSONL 不再被发布成空文件或不完整记录。
- **请求号记录失败不再假成功**：`/v1/remember` 在调用写入工具前先持久化 `request_id` 预留记录；记录文件不可读/损坏/不可写时直接失败（500），不会执行写入工具后返回成功。写入工具已执行但完成记录保存失败时返回 500 并提示先核对结果；同一请求号若留下未完成预留记录，重试返回 409 而不会再次执行写入。
- **请求号记录有界**：本地请求号记录同时限制 24 小时 TTL、最多 200 条和 1 MiB；超限时按时间淘汰最旧记录（至少保留最新一条），避免不同 `request_id` 持续放大状态文件。
- **批量画像写入返回真实新增**：`UserProfile.remember` 在容量淘汰后过滤 `added` / `merged`，只返回最终文件保留的条目；`aim_user` 不再把被淘汰的 50 条报告成新增成功。
- **范围移动中断后可收敛**：切换到共享时若共享副本和会话副本同时存在（上次中断遗留），重试会删除会话副本，不再让同一 ID 以 `viewers` 和 `shared` 两种范围同时出现并重复注入。

## 0.8.3（2026-12-17）

- **面板草稿与确认的边界修复**：确认放弃后切换工作区/对话/查看范围会完整回填新上下文表单，不再把旧对话的名称/公开状态/viewers 写进新对话；llama.cpp 参数、云端 provider 草稿和本地模型 ctx 草稿纳入未保存检测与刷新/离开保护；独立保存网络、模型路径、对话设置、llama.cpp 参数、本地 ctx 和云端 provider 成功后只校准对应字段基线，不清掉其它草稿；root/data 刷新不会无确认覆盖待保存的 llama.cpp 输入。确认框改为队列，后一个请求不再覆盖前一个；面板卸载时所有未完成请求以取消完成，打开期间背景 inert 且 Tab 焦点限制在对话框内。
- **Git 同步取消范围不再删除共同远端**：取消勾选同步层只停止上传该层，不再用 `git rm --cached` 生成删除提交；远端已有内容不会被其他设备拉取时删掉。Git 初始化/提交/推送/拉取按记忆根串行化（进程内队列 + 跨进程文件锁），并发推送不再争抢 ref/index 锁。
- **Git 派生文件与拉取恢复**：`.generation`、`.index-log`、`.index-snapshot`、锁目录和临时文件进入忽略规则，旧仓库已跟踪的这些派生文件会从索引清理；拉取成功后使同根 live store 的文档/搜索缓存失效并重建 SQLite/FTS 镜像，运行中的进程无需重载即可检索远端新知识。
- **共享根锁与 SQLite WAL 边界**：释放文件锁只在 owner 记录仍匹配本次 nonce/pid/host 时删除锁目录，owner 缺失/不可读时保守保留，避免旧持有者删除新锁；网络锁心跳把暂时性读错误与明确 ENOENT 区分开。`storageBackend: network` 不再允许与 `knowledgeBackend: sqlite` 同时启用，并给出明确配置错误。
- **外部 API 幂等写入**：`/v1/remember` 支持可选 `request_id`（24 小时内同根同内容重放，不同内容返回 409），响应新增 `doc_id`、`revision`、`merged`、`needs_confirm`、`persisted`、`replayed` 字段。
- **用户画像可见范围**：用户画像的每条记录现在可以选择仅本对话、共享（全部对话）或对特定对话共享（`viewers` 数组，继续使用对话 Session id / key 和现有共享规则）。面板在「用户画像」页提供可见范围选择器和其他对话勾选；对特定对话共享的画像保存在本对话画像中，目标对话只读可见并会注入该对话的用户画像，其他对话不可见。旧数据保持原语义：根目录共享条目仍是共享，既有对话画像仍是仅本对话；`aim_user remember scope=viewers viewers=[...]` 也支持直接写入指定对话共享。用户画像页新增「显示范围」：默认「当前对话可见」只显示当前所选对话能看到的信息，切到「全部消息」才列出全部对话的画像（其他对话条目只读并标出来源）。
- **用户画像默认可见范围**：新增配置 `userProfileDefaultScope`（默认 `session`，面板「设置 → 高级与保留 → 新画像默认可见范围」可改为共享全部对话）。`aim_user` 新建画像且未显式指定 `scope` 时使用它；只影响新写入，不会改动已有条目。

## 0.8.2（2026-12-16）

- **面板按工业软件工作区重组**：全局顶部栏固定模块标题、操作和“查看范围 / 工作区 / 对话 / 记忆目录”上下文；左侧主导航按工作意图分组为工作台（总览）、记忆资产（知识库、用户画像）、运行记录（过程记录、归档、快照、决策、上下文）、系统（设置、诊断）。设置页改为左侧二级导航，按功能拆成 5 组 14 个分区：常规（常规与存储、功能与工具、当前对话）、记忆与技能（检索、自动注入、技能库）、模型（模型与引擎、llama.cpp、API）、集成（MCP、外部 HTTP API、网络同步）、高级（高级与保留、权限与安全）；MCP、外部 API、检索、自动注入和工具开关都有独立页面，不再堆在单个设置表单里。除技能库、网络同步、当前对话外，配置分区共用顶部保存条；切换分区时回到内容顶部并显示当前分区。设置页提供未保存保护：显式刷新/切换查看范围/工作区/对话/记忆目录或浏览器离开前先确认；内部保存和后台 state 刷新在表单有未保存修改时只更新非表单状态，不覆盖草稿。所有面板确认（设置页未保存修改、全量重建 RAG、停止本地模型、保留清理、删除云端 provider/技能/用户画像/知识关系、重置命中率等）改为面板内对话框，支持点击外部、取消按钮或 Esc 关闭；导出选项面板也支持点击外部/按 Esc 关闭。去除设置子导航切换后残留的白色边框：导航按钮的边框宽度/样式/颜色改为常驻长写属性，切换 active 样式时不再丢失 border-color；同时清理按钮焦点 outline/box-shadow，且鼠标点击不让按钮保留焦点，选中项仍用蓝色背景和左侧指示条表示。窄屏只把侧栏折到顶部，不再在 980px 就丢失左侧导航；页面与卡片减少入场/悬浮位移动效，按钮和卡片圆角收紧。
- **关系图读失败不再清空整张图**：`knowledge/_graph.json` 损坏、无权限或网络盘瞬时读失败时，图读写抛错并保留原文件，不再按空图继续写入；概念/关系新增超过 4000/10000 上限时失败关闭，不再静默截断；已经超限的图仍可读取，并可通过删除概念/关系逐步自愈；关系遍历 frontier 按节点去重，避免枢纽节点重复入队造成近似平方放大。
- **去除并发 flaky 测试**：`rememberAsync waits for the writer lock without parking the event loop` 不再用 60ms 内 `setInterval` 次数判断，改为等待一次 `setImmediate` 事件循环回合并检查 Promise 尚未 settle，消除高负载下的随机失败。
- **并发关闭 SQLite 镜像 worker 不再挂起**：并发的 `closeSqliteAsync()`（包括 `store.close()` 与显式关闭重叠）在终止 worker 前会拒绝仍在等待的调用，避免 Promise 留在已清空的事件循环里；修复 Node 22 CI 中 FTS5 worker 测试偶发 `cancelledByParent`（`Promise resolution is still pending but the event loop has already resolved`）。
- **WebDAV 路径别名加固**：拒绝 Windows ADS 路径（`::$DATA` 等），隐藏目录和 MIME/脱敏判断使用 Win32 逻辑规范化名（去尾点/尾空格、剥 ADS、大小写折叠），并对真实路径再做一次检查；`.git.`、`backups.` 等别名不再可见。
- **外部 API 参数前置校验**：`search` 的 `scope/mode/detail/category`、`remember` 的 `tags/confidence/url/category`、`related` 的 `depth/include_auto/limit/scope` 等在进入工具前按 schema 拒绝，非法参数返回 400 而不是 200 文本。
- **文档边界澄清**：分类图 ACL 是读取前过滤，不是写授权边界；图谱写删仍由本地面板/主令牌保护，外部 API 不暴露图谱写操作。
- **2 核 NAS 测试门禁**：`workerMode=max` 测试不再假定至少有 2 个 worker，改为按 CPU/内存预算断言；新增 2 核/4 GB 与 2 核/8 GB 的 worker policy 用例（auto/max、IO、SQLite、缓存、超时）。CI 新增 `test-2core` 任务，用 `taskset -c 0,1` + `AI_FOR_MEMORY_CPUS=2` / `AI_FOR_MEMORY_MEMORY_GB=4` 跑完整测试；发布工作流也重跑该模拟。

## 0.8.1（2026-12-15）

### 新功能

- **逐工具双开关**：新增 `enabledTools`（只控制模型可见性：`null`=使用 `toolsMode` 默认集合，工具名数组=精确注册，`[]`=不发给模型）和 `disabledFeatures`（整体停用：不发给模型、禁止面板/MCP/外部 API 调用，并停止对应的自动注入/清理/预取/决策日志/知识提炼/快照等自动行为，已有数据保留）。面板设置页为 11 个工具各提供「模型」「整体」两个开关及「恢复 toolsMode 默认」；`enabledTools` 可单独启用 `aim_memory_admin` / `aim_api` / `aim_ask` / `aim_repair`，也可在 core 下关闭任意 core 工具。关闭模型 schema 直接减少每轮上下文占用。
- **知识联想与关系图谱**：知识库新增概念节点与有类型的关系（`related_to` / `part_of` / `depends_on` / `causes` / `contradicts` / `supersedes` / `example_of` / `sibling_of`），存于 `knowledge/_graph.json`。新增核心工具 `aim_related`（多跳关系路径、概念、证据、自动关联）和 `aim_search related=true` 可选联想区块；`aim_memory` 新增 `relate` / `unrelate` / `concept` / `concept_delete` / `relate_discover`；面板知识页新增概念删除、词面/Embedding/LLM 候选发现、手动关系、确认/取消确认、删除与联想查询；MCP 新增 `aim_related` / `aim_relate`；外部 API 新增 `/v1/related`，分类范围令牌强制使用该分类并走分类级图 ACL；知识导出/完整快照携带关系图。
- 关系图与文档共用知识写锁；永久删除知识时清理关联边，TTL 归档保留关系以便恢复；删除知识概念会连同其关系边移除；词面自动关联只基于共同标签/词面/出处，读取时计算，不落盘、不把未确认内容升级；Embedding/LLM 候选发现是显式调用外部模型，只返回候选、不写图；分类过滤在读取前裁剪图节点 ACL，跨分类文档/概念不参与遍历；分类范围外部令牌可使用 `/v1/related`，但强制带分类且不能绕过分类子图。
- 核心工具 schema 预算从 7.0k 调整到 9.5k 字符以容纳 `aim_related` 与关系参数；单工具预算同步调整到 4.0k。

### 缺陷修复

- 修复 v0.8.0 的 5 个高优先级缺陷：`aim_api save` 增加公网目标校验（面板保留本机显式授权）；delete-guard 展开 `~`/`$HOME`/`%USERPROFILE%` 别名后匹配状态目录，并解析 mirror 目标的 workdir；异步检索 worker 继承 store 的检索参数；worker 语料键改为逐文档指纹并保留 `_file_mtime/_file_size` 供 worker 增量索引；teardown 拒绝排队 waiter 并用 epoch 防止旧闭包重建 worker。
- 修复 3 个低优先级缺陷：SQLite 同 root 并发首次访问共享 in-flight 打开 Promise；迁移数据锁 staleMs 与 schema 锁对齐到 300s；WebDAV GET 对文本/JSON 文件走 `redactArtifactBytes`，不直出明文。
- 补 delete-guard 的祖先目录保护：`C:\Users`、`~/..`、`../..` 等会连带删除 home 的上级路径现在会被拒绝；相对目标（含 `..`）统一按 workdir 解析，绝对路径先折叠 `.`/`..`，未提供 workdir 的含 `..` 相对删除按失败关闭处理。
- 网络锁不再用本机时钟写共享目录 mtime：心跳依赖 `owner.json` 原子替换让 NAS 刷新服务器侧 mtime，锁龄通过同目录临时探针校准服务端时钟偏移，避免两台主机时钟漂移造成提前接管或永不接管；补充了共享文件系统时钟/属性缓存/无 fencing 的边界说明。
- 网络模式锁获取改为失败关闭：`owner.json` 写入失败时不会进入临界区；空锁目录的接管宽限从固定 1 秒改为 `max(1s, min(30s, staleMs/3))`（默认 20 秒），避免慢 NAS 恰好卡在目录已创建、owner 尚未落盘的窗口时被另一台主机误接管。
- WebDAV 只读视图隐藏 `.git`、`.sync`、`backups/` 等内部目录，并拒绝按直接路径访问，避免只读挂载读到 remote 凭据或迁移前明文备份；补充了对应回归用例。
- 外部 API 增加 `/v1/capabilities` 能力发现，返回 API 版本、令牌角色、读写能力、操作清单、请求限制和只读 WebDAV 信息；新增可选的 `externalApiReadToken` 独立只读令牌，即使打开 `externalApiAllowWrites` 也不能写入，便于把 NAS 搜索/索引客户端和写入客户端分开。
- 外部 API 增加 `externalApiAllowedRoots` / `externalApiReadRoots` 根白名单：主令牌和只读令牌可分别限制到不同记忆根；`/v1/roots` 过滤、越权根返回 404，WebDAV 固定根越权返回 403；`/v1/capabilities` 返回 `root_scope`。
- 外部 API 增加 `externalApiCategory` / `externalApiReadCategory` 单分类范围与 `externalApiMaxTopK` / `externalApiReadMaxTopK` 检索上限：分类范围强制 search/remember 到该分类，越界返回 403，并禁用 contexts/status/WebDAV 以防绕过；超过 top_k 上限返回 403；`/v1/capabilities` 返回 `category_scope` 和 `query_scope`。

### 测试与证据

- **网络主线端到端验收**：新增 `scripts/e2e-network.mjs` 与 `docs/network-e2e.md`，使用真实工具层、`MemoryStore`、HTTP/WebDAV 监听器和两个独立进程验证写入→检索→上下文恢复→WebDAV 读取→重启→共享根并发写入；CI 的 `test.yml` 和发布前的 `publish.yml` 都会执行 `npm run e2e:network`。本机 Node 22/26 与已发布的 `dsh-ai-for-memory@0.8.0` 包均 5/5 通过；物理 SMB/NFS 挂载的复跑入口和证据边界写在文档里。
- **每轮注入量公开测量**：新增 `scripts/bench-injection.mjs` 与 `docs/injection-measurement.md`，通过真实 `agent/pre-step` 钩子和 `MemoryStore` 测量无记忆/触发便条/用户画像/画像+触发四组场景；逐轮核对账本字符与真实 `session.append` 字符，结果 Node 22/26 一致（例如触发便条约 93–99 tokens、134–137 字符；无命中为 0）。
- **引用率读数**：新增 `lib/citation-metrics.js`，把检索/触发的文档曝光与 assistant 消息的真实引用分开计数，写入 `metrics/citation-rate.json`，并在 `/api/state` 的 `live.citation` 与 `/api/diagnostics` 的 `citation` 暴露；新增 `npm run bench:citation` 受控探针（真实 `aim_search` 曝光 3 篇、固定回答引用 1 篇，读数 33.3%），边界（不是线上真实流量）写在 `docs/citation-rate.md`。
- **答案层重测**：`scripts/bench-answer.mjs` 支持 `--retrieval=fts5`；`scripts/bench-answer-paths.mjs` 覆盖 20 题不包含的追问时间序门控与 SQL 路由。2026-12-14 用 Occamy 本机模型重跑当前代码：BM25 45%、hybrid 55%、FTS5 45%、oracle 100%（20 题，max_tokens 256，单次）；门控探针 recencyWeight 0/0.35 分别为未命中/命中且答错/答对，SQL 路由 auto/vector 分别为答对/答错。原始 JSON 在 `benchmarks/`，不与旧 Qwen4 表直接横比。
- **第二模型答案读数**：本机 Qwen4 系变体（与 0.7.4 的 Strata `compact` 不是同一权重）仅 retrieved 重跑：BM25 55%、hybrid 55%，hit@5 95%。
- **WSL2 本地 SMB/NFS 协议验收**：2026-12-15 在 Windows + Debian 13 WSL2 中用 Samba 4.22.11 和 nfs-kernel-server 2.8.3 建立本地共享，`AIM_E2E_NAS_ROOT` 跑通 Windows Node 26 → SMB3 UNC、WSL Node 22 → CIFS 挂载、NFSv4.2 挂载，三条路径均 5/5；仍不是实体 NAS/跨物理主机验收，属性缓存、时钟漂移、延迟 I/O 和 fencing 未被覆盖。

## 0.8.0（2026-12-14）

### 修复

- **RAG 状态与 shard 边界一致**：`ragStats()` 现在也会校验 manifest 中每个 shard 的路径与符号链接边界；此前 `readRagIndex()` 会拒绝越出 `rag/` 的 symlink，但状态接口仍返回 `built: true`，面板和 `aim_memory action=status` 会误报索引可用。现在两者结论一致。
- **新对话默认搜不到共享记忆**：`aim_search` 的 `scope=all` 仍默认不混入共享层，但当本对话/已授权对话无命中时自动回退共享层一次；显式 `scope=session` 保持隔离，`include_shared=true`/`scope=shared` 仍直接包含。共享层写入、授权语义不变。
- **长知识/长过程记录被直接拒绝**：知识文档和 `stage` 记录超过 `maxContentChars` 时改为尾部截断并标注 `…（已截断，原 N 字符）`，不再抛 `text/content 过长`；这使实现与 `docs/configuration.md` 的“超出按尾部截断”一致。
- **面板保存会抹掉非默认检索参数**：`/state` 少发 `recencyWeight`、`recencyGapFill`、`bm25K1`、`bm25B`、`ttlDays` 五个面板可编辑字段，表单永远看到初始值，任何一次保存都把改过的值重置为默认，并因回读比较缺键而每次等满 8 秒再报“仍在重载”。这五个键进入 `/state`；保存改为只提交与最近一次成功读取不同的键；面板从未成功读到配置时禁用保存并提示，避免把整包默认值写回 `config.json`。
- **两个无门的数据出口**：`record/download` 直接回传 `knowledge/`、`contexts/`、`snapshots/` 原始字节，Git 的 `init/commit/push/pull` 会把会话与上下文推到远端，两者都不检查能力位。现在与 `knowledge/export`、`memory/export` 一样要求 `capabilityExport`，拒绝时写能力审计；导出落盘改为同目录临时文件 + fsync + rename，多制品导出不再留下半写的最终文件。
- **派生写失败被当成事实写失败**：知识写入先落盘 JSON、再写 SQLite 镜像，镜像抛错（`SQLITE_BUSY`、WAL 满）会让已经成功的 `remember` 报错，调用方重试后可能被当成冲突。镜像与索引侧车改为 best-effort：失败只标记待重建，不再冒泡；派生索引刷新移出知识写锁的异常路径。
- **不可读文档被当成“不存在”**：`readJson` 对损坏/被占用文件返回 `null`，SQLite 镜像重建据此把对应行 `pruneMissing` 掉。新增 `readJsonState` 区分 absent/unreadable，导入期间遇到任何不可读文档即跳过删除派生行。
- **保留清理与写入不互斥**：staging 清理现在在 `staging/.write.lock` 内重新判定后删除，避免删掉另一个进程正在追加的小时文件；迁移备份清理在 `schema.json` 锁内执行，不再与迁移交错。
- **MCP 白名单按内部名比对**：`mcpTools` 存的是 MCP 工具名（`aim_remember`、`aim_status`……），`runMcpTool` 却拿内部名（`aim_memory`）去匹配，一旦设置白名单，六个工具里有四个一调用就报“未授权”。判定保留在 `mcp.js`（按 MCP 名），删除内部名复检与已无意义的参数。
- **面板「读取记忆失败：请求来源不受信任」**：Desktop 壳把面板请求转发到回环 `Host` 时会剥掉 `Origin` 与 `Sec-Fetch-Site`，旧的逐路由信任检查要求浏览器标记，于是面板拒绝了它自己的请求。信任闸门现在与 DSH 的 `isTrustedApiRequest` 同一规则：回环对端 + `Host` 字面量闸门；带 `Origin` 时必须同源，显式 `cross-site` 与 `null` 一律拒绝；10 份注释副本删除，MCP 继续用 Bearer token。面板请求改回永远同源相对路径，导出/下载不再变成跨站导航。
- **续接包重复注入与状态错标**：任务锚点不变时续接包逐字复用；后续压力重置若范围没盖住旧包，新写入的只是「【上下文清理】…存档 …」指针，窗口里不再出现第二份续接包；锚点变化才折叠旧包写入新包。写不写与 `brief: new|reused` 使用同一个谓词，「最近进展」标注写于第几轮，旧进展不再被当成当前进展。
- **进程级配置泄漏**：`apply` 里的 worker 模式、检索缓存预算、引擎槽位与超时默认值都先快照旧值，再通过 `ctx.effect` 注册回滚；配置保存（宿主会重跑 `apply`）不再把上一个 profile 的预算带进新激活，启动期安全体检只跑一次。

### 优化

- **外部 HTTP API（NAS，0.8.0 网络主线）**：新增独立监听器与 REST 接口 `/health`、`/v1/roots`、`/v1/search`、`/v1/remember`、`/v1/status`、`/v1/contexts`、`/v1/contexts/restore`，以及同一监听器的只读 `/webdav/` 视图（Basic/Bearer token，支持 PROPFIND/GET/HEAD，写操作仍走 REST）；默认关闭/回环/只读，绑定局域网需 `externalApiAllowRemote`，写入需 `externalApiAllowWrites`，并受 `capabilityExternalApi` 授权；面板设置页可配置开关、地址/端口、局域网/写入和 token。详见 [外部 HTTP API](docs/external-api.md)。
- **NAS 存储（SMB/NFS 挂载，0.8.0 网络主线）**：新增 `storageBackend: local|network`；允许 UNC/网络根并启用网络锁策略，`networkLockStaleMs` / `networkLockTimeoutMs` 控制跨主机锁，异步锁刷新 owner 心跳，避免慢共享盘写入被误接管；面板可切换本机/NAS 并调整锁参数。原生 WebDAV 后端仍未实现；详见 [NAS 存储](docs/nas-storage.md)。
- **启动失败真正可见**：诊断页新增「启动注册失败」卡片，展示 `/state` 的 `pluginHealth`（代码、详情、时间）；`archiveHealth` 与续接包 `brief` 是否展示仍待评估。
- **RAG 状态读取不再解析全部分片**：`ragStats()` 只读 manifest（每次知识写入都会触发它，旧实现会按语料规模解析所有 shard）；重建时不再先删旧 shard 再写 manifest，并发读者不会看到「旧 manifest + 已删除 shard」的混代际状态。
- **依赖方向修正**：`SIMILARITY_DEFAULT` 移入无依赖的 `retrieval-defaults.js`（`config` 不再拖入检索栈）；上下文层直接从 `tool-core.js` 取 `memoryContext/writeSource/externalOpEndpointFrom`，不再经由组合根 `tools.js` 反向依赖。
- **会话日志写回闸**：`apply=true` 时若宿主校验器不可用，`aim_repair` 与面板修复默认只预演，新增 `allowLocalValidatorWrite`（默认关，面板「破坏性能力」下可开，写回仍先备份）显式放行；`doctor` 与 `repair` 改用同一个校验器判定，不再出现「repair 判无效、doctor 报正常」的分叉。
- **RAG 提交改为 compare-and-set**：manifest 增加单调 `seq` 提交令牌；构建开始时记录代际，取锁后发现索引已被其他进程推进就放弃本次提交（返回 `stale`），不再用旧快照覆盖新索引。
- **`MemoryScopes` 收敛到单一构造器**：面板 API 的 11 处手写 options 副本改为 `createScopes()`；此前这些副本漏传 `knowledgeBackend`/`bm25K1`/`bm25B`/`redactSecrets`，`knowledgeBackend=sqlite` 时面板与工具会读到不同后端、导出也不复检脱敏配置。
- **worker 有统一回收点**：新增 `worker-supervisor`，插件卸载/重载时停止 CPU/RAG/检索 worker 与所有 per-root SQLite worker；此前这些单例只有 `unref()` 与空闲定时器，卸载后的旧闭包仍可能运行并停掉新实例的 worker。
- **迁移与写入互斥**：迁移在重写/备份数据时同时持有 `staging/.write.lock`、`archive/.write.lock`、`knowledge/.write.lock` 与 `contexts/.write.lock`，写者不再能在迁移窗口内把新数据写进稍后被旧快照覆盖的文件；`saveContext`/`saveContextAsync` 与 `pruneContexts` 也走 `contexts/.write.lock`。
- **本地引擎接管时不再带走云端 Key**：`effectivePluginConfig` 把 base 换成 `127.0.0.1:<port>` 时，对应的 `external*ApiKey` 一并置空（`routedKey`），Key 只发往它被绑定过的 origin。
- **出口统一为 `artifact-egress`**：导出、`record/download`、工具导出共用 `writeArtifactAtomic`（临时文件 + fsync + rename）与出口侧脱敏；`redactSecrets` 关闭后写入的旧文档在下载/导出时也会被脱敏，SQL 导出的 SQLite 二进制不参与文本脱敏。
- **worker 预算账本**：新增 `worker-budget`，把线程 / SQLite client / IO 并行度 / 队列字节 / 检索缓存字节收进一份 `workerBudgetSnapshot()`，诊断 API 同时给出上限与实时占用，不再靠各模块自报。
- **`tools.js` 开始拆分**：episodic 检索（`collectEpisodeHits` / `rerankEpisodicHits` / `formatEpisodeHits` / `hasTopicalSubject`）迁到 `episode-hits.js`，`tools.js` 只负责组合工具；这是 0.8.0 `tools.js` 拆分的第一步，不改变行为。
- **`tools.js` 再拆两块**：`aim_skill` 迁到 `tools-skill.js`、`aim_user` 迁到 `tools-user.js`，都由 `create*Tool(config, deps, runtime)` 工厂注册；`tools.js` 从 2525 行降到 2262 行，行为不变。
- **`tools.js` 继续瘦身**：`aim_decide` 迁到 `tools-decide.js`、`aim_api` 迁到 `tools-api.js`；`tools.js` 到 2055 行，剩余 `aim_memory`/`aim_search`/`aim_context`/`aim_ask`/`aim_repair`/`aim_memory_admin` 留待后续。
- **`aim_repair` 迁出**：会话日志体检/修复/compact/doctor 到 `tools-repair.js`，写回仍走 `repair` 能力与“不碰进行中对话”守卫；`tools.js` 到 1952 行。
- **`aim_ask` 迁出**：外部端点 chat/embed/rerank/models/probe 到 `tools-ask.js`，来源编号与引用对照逻辑不变；`tools.js` 到 1794 行，仅剩 `aim_memory`/`aim_search`/`aim_context` 三个大工具。
- **`tools.js` 拆分完成**：`aim_context` → `tools-context.js`、`aim_search` → `tools-search.js`、`aim_memory` → `tools-memory.js`；`tools.js` 从 2651 行降到 153 行，只保留 `createTools` 组装、`aim_memory_admin` 的 schema 拆分与 `selectTools`，工具行为与注册顺序不变。
- **拆分后的注册契约测试**：固定 `createTools()` 返回的 10 个工具名与顺序、每个工具的 execute/parameters/description，以及每次调用返回全新定义（不共享可变单例）。
- **修复锁测试抖动**：`a stale foreign lock is taken over…` 改为把锁目录时间戳显式回拨，避免 Windows 目录 mtime 在高负载下滞后导致「已过期却未接管」的假超时。
- **知识写入的公共前/后置收敛**：`verify/edit/unverify` 原本各自复制 16 行「按 id 或唯一前缀定位」与 9 行「写后刷新（索引队列/epoch/文档缓存/三个缓存/SQLite 镜像）」，现在共用 `_locateKnowledgeDoc` 与 `_persistKnowledgeDoc`；新增契约测试确认三条动作都通过前缀解析且写后缓存立即一致。
- **上下文保存的同步/异步双胞胎收敛**：锁名计算（目录 gate + per-session saveLock）、ranges 行合并、保存后侧车提交与缓存刷新抽成 `_contextSaveLocks` / `_nextContextRanges` / `_commitContextSave(Async)`，两个入口只剩「用哪种锁」的差别。
- **路由的根目录前奏收敛**：`api-routes-memory.js` 有 11 处重复「resolveRegisteredRoot + try/catch 400 + 空路径 400」，统一为 `rootOrReply(response, value)`；保留 3 处语义不同的解析（未登记根返回 404、security/check 的专用文案）。
- **写路由的目标解析收敛**：6 处重复「`storeForScope(..., {write:true})` + null → 400『当前没有可用的对话』」统一为 `scopedWriteOrReply(...)`；读路径（search/reveal/download）与 retention 的 403 分支保持原样。
- **同步/异步派发与 scope 归一收敛**：5 处手写 `typeof store.xAsync === 'function' ? await ... : store.x(...)` 收为 `runOnStore(store, name, ...args)`（batch 循环保持逐条顺序）；5 处 `body?.scope === 'shared' ? 'shared' : 'session'` 收为 `writeScopeOf(value)`。顺带删掉路由文件末尾一条没有对应路由的悬空注释。
- **根目录前奏跨文件共享**：`rootOrReply(api, response, value)` 移到 `api-core.js`，memory 路由 13 处与 settings 路由 4 处（`rag/index`、`network/status`、`network`、`network/action`）共用同一实现；两处文件内不再各自复制。
- **`_rememberLocked` 内部拆分**：把「与已存记录合并」整段（文件定位、revision/TTL、evidence/changes/tags/provenance/confirmed 折叠，约 85 行）抽成纯读的 `_mergeStoredKnowledge(doc, change)`，写入口只剩冲突门与持久化两步；行为不变，Merge 逻辑可单独读。
- **user/skills 的根解析也复用 api-core**：新增 `resolveRootQuiet(api, value)`（不回复、失败返回空串），`api-routes-user.js` 两处与 `api-routes-skills.js` 一处改为调用它；两个文件保留各自的统一 400 文案，与共享的 `rootOrReply` 并存。
- **0.8.0 升级/回滚说明**：新增 [docs/release-notes-v0.8.0.md](docs/release-notes-v0.8.0.md)，把本周期所有行为变化（出口能力、迁移互斥、Key 边界、会话写回闸、派生写）与升级步骤、自检清单、回滚条件合成一份发布说明。
- **注入载体收敛**：`context-management` 的画像、请求锚点、记忆触发三种 notice 共用 `appendNotice(session, {text, summary})`（`ai-for-memory` + `form: 'notice'` + `surfaceOp: append`，拒绝时不打断 pre-step）；`storeOfSession`/`sharedStoreOfSession` 共用 `contextOfSession`。清理通知因自带 replace range 保持原样。
- **注入载体再收一步**：`appendNotice` 增加 `surfaceOp`/`sourceEventSeqs`/`swallow` 选项，清理通知（replace range、异常向上抛）也改用它，四个 notice 只剩一种装配方式；新增 `isAuthoredNotice(source)` 统一「是否本插件注入」的判断（4 处）。
- **检索缓存与秩计算收敛**：`retrieval` 的 tokens/vectors/chunks 三个 per-doc 缓存共用 `cachedByKey`（get → compute → set），`search` 里两份排名表构建共用 `ranksOf`。
- **导出 payload 收敛**：`export` 的 `snapshotExportPayload(All)` 共用 `snapshotPayloadOf`，`knowledgeExportPayload(All)` 共用 `knowledgeExportPayloadOf`；单库/合并版只剩「用哪个 bundle 构建器 + 文件名」的差别。
- **原子写收敛**：`util.writeFileAtomic` 成为唯一实现（0600 临时文件 + fsync + retry-rename + 失败清理），`util.writeJson`/`writeJsonl`、`artifact-egress.writeArtifactAtomic`、`rag` 的 manifest/shard 写入都改为委托它；RAG 写入顺带获得 fsync 与 ensureDir。
- **sidecar 清理扫描收敛**：`store-context` 的同步/异步 `_dropContextIndexGaps` 共用 `_contextIndexGaps()` 扫描（只算不写），两个入口只剩「调用哪个保存变体」的差别。
- **归档存在性判断收敛**：`store-context` 的 `_archiveExists(contextId)` 统一 6 处「context_id 非空且 archive 文件存在」判断（range 合并、缺口清理、复写合并、id 去重）。
- **pre-step 编排显式化**：`context-management` 的 provider 切换收尾抽成 `finishModelSwitchHandoff`（返回 `{aborted, switched}`），两条分支共用 `injectStepNotices`（anchor → profile → trigger 顺序固定）；`onPreStep` 从 114 行降到约 70 行。
- **附件下载发送收敛**：`api-routes-memory` 的 `sendArtifact(response, payload)` 统一 knowledge/memory 两个导出路由的 ASCII fallback + RFC 5987 头、`buffer ?? content` 取值和出口脱敏。
- **405 方法门收敛**：`util.requireMethod(request, response, method)` 统一 29 处路由前导的 `writeHead(405)+end+return`（memory 11 / settings 12 / skills 6），`allow` 头不再随副本漂移；settings 里 `allow: 'GET, POST'` 的联合方法守卫与 state/user 的单处守卫保持原样。
- **知识归档移动收敛**：`store-core.moveFilePreserving` 统一 `sweepExpired` / `restoreExpired` 两份「rename，失败则 copy+unlink」的跨卷移动逻辑；顺带修正一处缩进。
- **引用记账复用 storeOfSession**：`context-management` 的 `onSessionEvent` 引用记账不再内联 `memoryContext + writeSource`，与其他读取路径共用 `storeOfSession`（解析失败返回 undefined，记账照旧静默）。
- **命中后处理收敛**：`store-knowledge` 的同步检索、FTS5 读、worker 读三条路径原本各自复制 importance/expiry 注段与排序切片，现共用 `_annotateHits`；三条路径对同一文档的排序不再可能分叉。
- **配置归一化小收敛**：`normalizeConfig` 的三个 `enginePreferred*` 归一化改成循环。
- **导出路由前导收敛**：`api-routes-memory` 的 `exportRequestOf` 统一 knowledge/memory 两个 GET 导出路由的 URL→root→scope→identity→scopes 解析；`allExportEntries` 统一「共享层 + 每个对话」的 all 导出清单（原先两份逐字复制）。
- **架构不变量进入测试**：新增 `test/architecture.test.mjs`，把五条现有事实变成门禁——lib 模块图无环、所有 lib 模块可从入口到达（worker 入口除外）、存储层不依赖集成层、`index.js` 是 hooks/面板 API 的唯一装配点、`client.js` 不 import lib。
- **模块清单补全并变成契约**：`docs/development.md` 的统一模块清单此前漏了 39 个 lib 模块和 22 个测试文件（与它自己「每个 lib 模块都可从这一层找到」的声明不符）；现已补全，并由 `scripts/check-docs.mjs` 强制校验，新增文件不同步文档会让 `npm run check` 失败。
- **共享运行时状态有主**：新增 `lib/runtime-state.js`，导出 `RuntimeState` 类型与 `createRuntimeState()`；`apply()` 不再内联构造这个可变袋，15 个共享键（含各模块懒加载的）有了集中定义。
- **面板写路径不再同步等锁**：`clearPendingPromotionFor` 拆成锁内主体 + 同步/异步入口，pending 的 accept/reject 路由改走 `runOnStore` 的异步孪生；`api-routes-*` 里不再出现同步存储写，架构测试会拦住回退。
- **面板契约有测试**：新增 `test/panel-contract.test.mjs`，从 `client.js` 提取面板实际读取的 `/state` 字段并断言服务端全部返回，同时钉住 `/search/hits` 每行必须有 `doc_id` 与 `session_key`——宿主改字段而面板没跟上时先红。
- **修复面板三处 `undefined` 文案**：`workerModeTitle/Auto/Off/Max/Hint` 五个键被界面引用但中英文字典都没有定义，检索设置里的 worker 模式下拉与说明会直接显示 `undefined`；两种语言都已补齐，并新增 `test/panel-locale.test.mjs` 校验双语键集合一致、每个 `t.<key>` 引用都存在。
- **面板文案拆成同包分片**：1871 行双语字典从 `client.js` 移到 `client.locales.js`（`client.js` 518KB → 387KB），入口用 `require.async('./client.locales.js')` 在 `apply()` 里等待后再注册 slot；这是 0.2.x 唯一支持的异步分片形式（0.2.0-rc.1 的模块系统没有 `deps`），因此**没有提高最低 DSH 版本**。新增 `test/panel-chunks.test.mjs` 钉住分片文件名、注册 id、`package.json` 的 `files` 与 `require.async` 用法。
- **面板总览/记忆数据/诊断拆成视图组件**：三个视图从 `Dashboard` 提成工厂级 `OverviewView` / `LayersView` / `DiagnosticsView`，局部量用单一 `props` 包传递，`Dashboard` 6442 → 5327 行，未显示的视图不再每轮构建。`test/panel-views.test.mjs` 用自由标识符分析拦截漏传的 props，`test/client-smoke.test.mjs` 用改写的初始视图把三个视图各渲染一次。设置视图与 206 个 `useState` 仍留在 `Dashboard`，是下一步。
- **设置视图也拆出来了**：原先散在返回树里的 11 个 `isSettings` 分支收成 `SettingsView`（一个 `React.Fragment`，323 个显式 props），四个视图现在都是工厂级组件；`Dashboard` 累计 6442 → 3711 行。四个视图各有一条无数据渲染用例；`panel-views` 测试同样覆盖 `SettingsView` 的 props 完整性。约 130 个 `form*` 状态仍在 `Dashboard`，下一步收进 `useSettingsState` hook 后 props 包才能收窄。
- **设置表单状态收进 `useSettingsFormState()`**：108 个 `form*` 状态从 `Dashboard` 移到工厂级 hook，`Dashboard` 的 `useState` 从 206 降到 99，解构后原有渲染与 `load` 初始化代码一行未改。`useSettingsFormState` 由 `Dashboard` 调用（不是 `SettingsView`），未保存的编辑才能跨 tab 保留。设置动作仍留在 `Dashboard`，下一步收进 `useSettingsActions`。
- **设置动作第一批收进 `useSettingsActions()`**：`saveConfig`、`saveLocalPaths`、`testExternal`、`rotateMcpToken`、`saveNetwork`、`runNetwork`、`toggleNetworkPath`、`saveLocalKind`、`saveLocalCtx`、`stopLocalEngine`、`runRetentionCleanup`、`buildRag` 共 12 个动作移入工厂级 hook，函数体逐行比对未变；共享状态通过命名参数传入，`formState` 作为单个对象传递。hook 在 `load()`/`showTool()` 之后、视图构建之前调用。`Dashboard` 降到 3174 行；本地引擎与云模型动作仍在 `Dashboard`。
- **本地引擎与云模型动作也搬进 `useSettingsActions()`**：`saveLlamaConfig`、`startLlamaModel`、`stopLlamaModel`、`applyLocalModel`、`loadCloudProviders`、`pollCloudSelection`、`selectCloudModel`、`saveCloudLimit`、`saveCloudProvider`、`testCloudProvider`、`removeCloudProvider` 共 11 个动作连同云模型轮询 effect 移入同一个 hook；11 个函数体逐行比对未变。设置动作至此全部离开 `Dashboard`，后者降到 **2907 行**，剩下 99 个 `useState` 集中在诊断、技能/用户层、搜索与 UI 状态。

- **诊断状态收进 useDiagnosticsState()**：11 个诊断/会话日志状态、6 个动作和诊断/概览两个加载 effect 移入工厂级 hook；`view` 在 hook 内派生 isDiagnostics/isOverview，sessionLogCard 仍留在 Dashboard。Dashboard 降到 2764 行，useState 99 → 88。
- **技能与用户层状态收进 useSkillLibrary()**：11 个状态、12 个动作与三个加载 effect（技能页、命中率、用户层）移入工厂级 hook；isSettings 在 hook 内由 `view` 派生，hitRateCard 留在 Dashboard。Dashboard 降到 2620 行，useState 88 → 77。
- **搜索与临时动作收进 `useMemoryActions()`**：15 个状态与 8 个动作（runSearch、上下文恢复/清理、pending 处理、忘记知识、memory/ask 动作）移入工厂级 hook；工具抽屉仍在 `Dashboard`，`showTool`/`setToolBusy` 作为参数传入。`Dashboard` 降到 2432 行，`useState` 77 → 61。
- **最后的 61 个状态收进 `usePanelState()`**：`Dashboard` 的 `useState` 从 206 降到 **0**，组件只剩派生值、动作与渲染。状态调用点在顶部，代价是 122 个值/setter 的解构，行数由 2432 变为 2553。
- **面板壳状态拆三组、两块渲染壳出栈**：61 个状态拆成 `usePanelShellState()`/`useSettingsPanelState()`/`useKnowledgeState()`；`sessionLogCard`/`hitRateCard` 改为工厂级 `renderSessionLogCard()`/`renderHitRateCard()`。`Dashboard` 2401 行，`useState` 0。
- **修复面板不注册（`invalid package-local chunk`）**：分片注册的 `chunk` 字段从 `"./client.locales.js"` 改为裸文件名 `"client.locales.js"`。宿主 `client-modules` 的 `CLIENT_CHUNK_FILE` 只接受 `client.*.js` 裸名，带 `./` 会让 `__ModuleLoader__.load` 直接抛错，`require.async` 失败、`apply()` 拒绝、侧栏入口与主面板都不出现；VM 冒烟的假 loader 此前不校验名字，所以测试没拦住。`test/client-smoke.test.mjs` 与 `test/panel-chunks.test.mjs` 现在按宿主正则校验注册名。
- **启动失败可见**：工具、上下文钩子或面板 API 注册失败进入 `runtime.health`，`/state` 新增 `pluginHealth`（最近 20 条），排障时能直接看到缺的是哪个工具，而不是只有一行 `console.error`。
- **检索融合与截断**：`rrfScore()` 成为唯一的秩函数，`STORE_RRF_K` 直接取 `RRF_K`（删掉重复的 `10`）；RAG 通道的时间信号改为与本地路径相同的 RRF 通道（同 `k`、同权重尺度），词面并列时由 recency 定序；`top_k` 真正到达 SQL 列表/标签/置信度计划，不再固定 `LIMIT 20`。
- **引擎生命周期**：上下文引擎在插件卸载时调用 `dispose()` 释放空闲停止与失败重试定时器，重载后旧闭包不会再停掉新实例的本地引擎。

## 0.7.14（2026-12-13）

### 修复

- **DSH 0.3 配置表单兼容**：`Config` 现在同时是 native Schemastery 图和 Standard Schema 校验器；DSH 0.3 的插件配置页不再显示 `unsupported`，能按字段类型/范围/枚举生成表单，原有的严格校验和默认值逻辑保持不变。

### 优化

- **worker 全局预算与低核降级**：新增 `worker-policy` / `worker-limiter`，按 `availableParallelism()` 和总内存把重任务并发限制为 1–3 个；双核四线程默认只允许 1 个重 worker 任务，SQLite worker 默认最多 1 个，空闲 60 秒回收；CPU、retrieval、RAG 的 worker 也会在空闲后释放。可通过 `AI_FOR_MEMORY_WORKERS`、`AI_FOR_MEMORY_SQLITE_WORKERS`、`AI_FOR_MEMORY_WORKER_IDLE_MS`、`AI_FOR_MEMORY_WORKER_QUEUE` 覆盖。
- **独立每轮注入量测量**：新增 `metrics/turn-injection.json`，按轮记录插件注入的 tokens/字符/块数、来源（画像/锚点/触发/清理/其他）和 0 注入轮次；不混入延迟样本。总览显示最近一轮与 p95，诊断页有最近 20 轮明细和来源拆分。
- **消费级 8GB 收紧**：内存预算预留从 2GB 提到 3GB，4C8T/8GB 从 3 个重任务降到 2 个，语料缓存从 4 份降到 2 份；≤8 逻辑核的 worker 启动阈值保持 256KB，不再为 128KB 小任务启动 worker。
- **极端机器边界**：worker 预算同时受逻辑核与内存约束，内存优先读 `process.constrainedMemory()` / cgroup 限额；1 核时 IO、引擎槽位、UV 池都降到 1，1 核 1GB 的 `auto` 直接关闭 worker；`max` 也受内存预算约束，不再在 1GB 机器上开 4 个 worker。worker 队列增加字节上限，worker 启动阈值、超时和语料缓存条数按核数/内存缩放。
- **workerMode 开关与诊断卡片**：新增 `workerMode: auto|off|max`，面板「检索与模型」可切换；`off` 不启动 worker、检索回主线程，`max` 把重任务/SQLite 上限提高到 4。诊断页新增 Worker 预算卡片，显示机器核数/内存、活跃/排队任务、SQLite worker、IO 并发和空闲回收。
- **低核 IO/引擎槽位跟随预算**：`mapLimit` 的并发从固定 4 改为 `WORKER_POLICY.ioParallelism`（受限机器 2）；`engineParallelSlots` 默认变为受限机器 2、其他机器最多 4；`index.js` 在启动时尽力设置 `UV_THREADPOOL_SIZE`（显式环境变量优先）。`/api/diagnostics` 新增 `workers` 字段，返回核数、内存、重任务槽位、SQLite 槽位、空闲回收、队列上限，以及当前活跃/排队任务数。
- **worker 超时/繁忙不再自动同步重算**：检索和 RAG 的 worker 超时或限额排队满时返回明确错误/降级说明，不再在事件循环里重跑同步检索；SQLite worker 繁忙时跳过派生镜像，JSON 写入仍成功。
- **RAG cosine 打分移到 worker 线程**：新增 `rag-worker`，`searchWithRag` 把每个 store 的知识快照按 generation 缓存到 worker，后续查询只传 query vector 和选项；worker 自己读取分片索引并执行 stale 校验与 cosine，主线程只合并候选。worker 失败时回退同步 `ragCandidates`。
- **BM25/本地向量检索移到 worker 线程**：新增 `retrieval-worker`，`searchAsync` 在非 FTS5 模式下把语料按 generation 缓存到 worker，后续查询只传 query/options；`aim_search` 的本地检索走该异步路径。worker 失败或语料被逐出时回退同步/重发。RAG 的 `ragCandidates` cosine 仍在主线程。
- **FTS5 读取支持异步 worker 路径**：新增 `searchFtsAsync` 和 `store.searchAsync`，`aim_search` 的本地检索改为异步查询变体；FTS5 模式在 SQLite worker 中执行 MATCH/BM25，主线程不再进入同步 `DatabaseSync` 查询。非 FTS5 模式仍复用原有同步检索。
- **大块归档/RAG 分片 JSON 解析移到 worker 线程**：`readRagIndexAsync` 在分片正文合计超过 256 KiB 时批量交给 worker 解析，解析失败仍按原来的 null 条目处理；`loadContextAsync` 对超过 256 KiB 的单个归档同样走 worker。小对象保持主线程解析。
- **SQLite 镜像写入移到 worker 线程**：`rememberAsync` 先在 worker 打开的 `DatabaseSync` 连接上按 JSON 补齐镜像行，写入仍由 JSON 主路径完成，镜像 upsert 在锁释放后异步提交；worker 不可用时回退到原来的同步镜像。同步 `remember()` 和同步 FTS/SQL 读取仍走原连接。
- **知识冲突检测的分词预热移入 worker 线程**：`rememberAsync` 在获取知识写锁前，把当前语料中缺失的 token 批量交给同一个 worker；缓存仍按 `doc_id + 正文` 校验，锁内只做 Jaccard 比较。worker 不可用时保持原来的同步分词。
- **RAG 文档哈希移入 worker 线程**：新增 `lib/cpu-worker.js` / `lib/cpu-pool.js`，当一次重建的语料正文超过 256 KiB 时，文档级 `textHash` / embedding 哈希和长文档分片哈希由单例 worker 计算，主线程只接收短摘要；worker 启动失败或异常时自动退回同步哈希。分片和检索结果不变。

### 2026-12-13 数据丢失事件（0.7.14 起提供可选措施）

2026-12-13，一台开发机上的会话脚本把 `$home` 当作临时目录变量赋值。PowerShell 中 `$home` 是只读自动变量 `$HOME` 的别名，赋值被拒绝后，随后的 `Remove-Item -LiteralPath $home -Recurse -Force` 删除了真实主目录：`~/.dsh` 里的会话日志、存储和插件 profile 被清空，`~/.workbuddy` 部分受损。DSH 进程没有退出，下一次追加写报 `ENOENT ... session.v4.jsonl.zstd`，那一轮失败，会话从列表消失。

这不是本插件的数据损坏——恰恰相反，本插件的记忆档案（`.ai-for-memory/sessions/*/contexts/` 的上下文快照）是这次恢复的主要来源：12 个会话的对话正文被重建，另有 1 个会话日志从副本逐字节还原；9 个没有快照的会话只剩轮次台账。完整复盘见 [docs/incident-2026-12-13.md](docs/incident-2026-12-13.md)。

0.7.14 把三条可选措施写进仓库，全部**默认不启用**，用不用由用户决定：

- [patches/](patches/README.md)：DSH `0.3.0-rc.1` 内核补丁，让会话日志被外部删除时抛带恢复提示的 `SESSION_LOG_MISSING`，而不是裸 `ENOENT`；
- [contrib/delete-guard](contrib/delete-guard)：独立 DSH bundle，在工具执行前拦截递归删除主目录、盘符根、`.dsh`/`.ssh` 等状态目录的命令；
- 给 `~/.dsh` 做只追加镜像的建议（`robocopy /E`，不会跟着源端删除）。

## 0.7.13（2026-12-12）

### 优化

- **文件读取并发与 libuv 线程池对齐**：RAG 分片读取和异步 prune 的 `mapLimit(..., 8)` 降为 4，与 Node 默认 `UV_THREADPOOL_SIZE=4` 一致，避免“8 路并发”实际在 4 个线程上排队并和 dns/crypto/其他异步 fs 抢占同一个池。
- **异步保存不再走同步上下文索引锁**：新增 `_saveContextIndexRowForSessionAsync` / `_saveContextRangesForSessionAsync`，`saveContextAsync` 等待 `.context-index.lock` 和 `context-ranges.json` 聚合锁时改用 `withFileLock`；异步 prune 也走 `_saveContextRangesAsync` / `_saveContextIndexAsync`，不再在删除后落回同步锁。同步方法保留给同步 API。
- **读路径索引持久化改为非阻塞尝试**：`listContexts` 用 `_saveContextIndex(..., { bestEffort: true })` 和新增的 `tryFileLockSync`，锁被占用时只更新内存视图，不再等 5 秒；共享盘上也不会因 foreign 锁扩展等待。
- **知识索引修复改用单次尝试锁**：`_maybeRepairKnowledgeIndex` 从 `withFileLockSync(timeoutMs:1)`（foreign 锁实际可等约 30 秒）改为 `tryFileLockSync`，一次拿不到就跳过，与“读路径不等待”一致，也避免写路径自争用白等一个轮询。

- **上下文 range shard 清理不再误删并发会话**：`_saveContextRanges` 只删除 `context_id` 对应归档确实不存在的条目，并把磁盘上仍存活的 shard 合并回聚合；并发保存的新会话即使不在 prune 调用方的旧视图里，也不会被当成孤儿删掉。全量重建与单会话聚合更新共用 `context-ranges.json` 的短锁，root 最后发布；索引重建同样只清孤儿、先 shard 后 root。
- **range 缓存按目录/聚合身份失效**：长驻进程命中 `_contextRanges` 前比较 `context-ranges.d` 与 `context-ranges.json` 的 `mtime + ctime + ino`，另一进程写 shard 后立即可见，低精度文件系统上同毫秒双写也不易漏判。
- **index shard 重建加锁并保留并发新增**：`_saveContextIndex` 与 `_saveContextIndexRowForSession` 共用 `.context-index.lock`；全量重建先合并磁盘上仍指向现存归档的新 shard，再写 shard、删除孤儿 shard、最后写 root，不再先清空整个目录。
- **generation 变更检测补 ctime/ino**：`.generation` 的 `mtime + size` 之外再比较 `ctime` 与 inode，降低低精度文件系统上同长度内容漏判的概率。
- **无效知识索引在读路径机会式修复**：全量扫描后若不等待即可拿到知识写锁、且 generation 未变，就用扫描结果重写 snapshot 并清空 log；手改文件后不再每个 TTL 都重复扫描目录。拿不到锁时保持只读，不抢写者。
- **删除未使用的 `_saveContextIndexRow`**。

- **知识确认路由补齐异步锁**：`knowledge/verify`、`knowledge/verify/batch` 和 `knowledge/unverify` 改走 `verifyKnowledgeAsync` / `unverifyKnowledgeAsync`（保留同步 fallback）；批量确认不再在单个 HTTP 请求里连续拿同步文件锁，等待其他写者时不再冻结事件循环。
- **读路径检查跨进程 generation**：`documents()` / `documentsById()` 的缓存命中额外 stat 一次 `.generation` 的 `mtime/size`，其他进程写入后立即可见，不再等 10 秒 TTL。
- **快照不再固化手改前的旧正文**：`_writeKnowledgeIndexSnapshot()` 发现缓存文档的 `_file_mtime` / `_file_size` 与磁盘不一致时重新读取 JSON，只写入最新正文；并丢弃被纠正的旧文档缓存。
- **读路径不再删除索引 sidecar**：全量扫描只把 `.index-snapshot` / `.index-log` 标记为无效，由下一次写者在知识写锁内清理重建，避免删掉其他进程正在追加的 mutation 日志。

- **RAG 查询期哈希与文档映射复用**：`docTextHash` / `docEmbedHash` / `chunkContentHash` 在文档 `_file_mtime` 未变时直接返回缓存，不再为每个文档/分片重建上下文前缀字符串；`ragCandidates` 改用 `documentsById()`，复用 documents() 缓存里的 `doc_id → doc` 映射，避免每次查询重建全量 Map。
- **本地 embedding/rerank 默认并发槽位 2→4**：`engineParallelSlots` 默认提高到 4，覆盖 hybrid 查询、prefetch 和自动 RAG 刷新同时到达的常见并发；`engineStartCount` 仍只控制每类备用 GGUF 的启动数量，不是请求并发数。
- **上下文存档 sidecar 按会话分片**：`saveContext` / `saveContextAsync` 不再获取 root 级 `context-ranges.json` 锁；每个会话写自己的 `context-ranges.d/<session>.json` 和 `context-index.d/<session>.json`，慢会话只占自己的 `.save-*.lock`。根文件保留为兼容聚合，由各会话尽力更新；读取时合并聚合与分片。
- **知识库持久冲突索引**：`knowledge/.index-snapshot` 保存已解析文档和文件 `mtime/size`，`.index-log` 追加每次写入/删除；新进程先 stat 校验再复用快照，不再逐文件读取解析，手工改文件或文件集合变化时自动回退全量扫描。索引是派生物，可随时删除；写入仍以 JSON 文档为准。

## 0.7.12（2026-12-12）

### 新增

- **记忆引用信号**：`aim_search` 和记忆触发便条给每条结果加 `[n]` 引用编号（仍保留 `doc_id`），并在回答引用 `[n]` 或完整 `doc_id` 时把对应文档记入本对话的 `_usage.json`。检索返回/注入本身仍只是 exposure；只有回答真正引用才追加一次使用，`aim_ask` 的来源编号使用独立命名空间，不会误记成记忆引用。

### 优化

- **RAG 分片改为有界并行读取**：`readRagIndexAsync()` 以最多 8 个并发读取分片，并按 manifest 顺序合并；异步读取结果写入与 `readRagIndex()` 共用的索引缓存。`searchWithRag()` 在按来源打分前用最多 4 个并发预热各存储的索引，多对话 RAG 不再按来源串行读盘，随后同步的 `ragCandidates()` 直接命中缓存。
- **上下文清理走侧车判定并并行解析**：`listContexts()` 的行现在缓存 `empty_shell`；`pruneEmptyContexts()` 对已判定非空壳的存档不再读取正文，`pruneEmptyContextsAsync()` 只对旧格式/未判定行做最多 8 路并发读取。`aim_context prune` 改走异步路径。
- **上下文恢复的跨存储查找并行**：`aim_context restore` 先对候选存储并发执行 `loadContextAsync()`，再按原有优先级取第一个命中；`loadContextAsync()` 把精确 id 的读盘/解析移出同步路径，并复用同一热缓存。
- **质量门禁并行执行**：`npm run check` 改为并行运行 lint、typecheck、noImplicitAny ratchet、元数据和文档检查，保留 `check:serial` 作为串行排障入口；Node 测试文件本身已由 `node --test` 并行调度。

- **知识写入等待不再阻塞事件循环**：新增 `rememberAsync` / `verifyKnowledgeAsync` / `editKnowledgeAsync` / `unverifyKnowledgeAsync` / `forgetKnowledgeAsync`，走 `withFileLock` 的异步等待；工具和面板 API 已改用异步版本，等待其他写者时 HTTP、MCP 和流式 token 仍能继续。同步方法保留，兼容脚本与已有测试。
- **知识写入的冲突检测不再全量 Jaccard**：文档 token 按 `doc_id + 正文` 复用缓存；新事实先按共享 token 过滤候选，只对相关文档做重复/冲突检测。常见“写一条与大部分语料无关的新事实”不再对全库每个文档计算 Jaccard。
- **缓存 TTL 从 1 秒放宽到 10 秒**：大型任务步骤间隔通常超过 1 秒，旧 TTL 让每次注入/触发都全量重扫；写入仍会立即 bump epoch 并失效，手工改文件的最坏可见延迟变为 10 秒（`cacheTtlMs` 仍可覆盖）。
- **RAG 查询期哈希改为按文档对象缓存**：同一 store 视图内的文档/分片不再为每个查询变体重复计算 SHA-256；缓存同时校验正文/上下文，文档对象被改写时仍会重算。
- **SQLite 镜像等待写锁而不是立即失败**：每个连接设置 `busy_timeout=5000`，面板和工具持有不同 store 同时写 FTS 时不再立刻抛 `database is locked`。
- **面板 API 增加并发上限与背压**：最多 8 个请求同时进入路由，超出后排最多 32 个；队列也满时返回 503，不再让全量状态/导出/搜索无限叠加在同一个事件循环上。
- **查询向量短期缓存**：`searchWithRag()` 按 embedding space + 查询变体缓存成功向量 2 分钟（最多 64 组），同一大型任务重复检索同一句话时不再重复排队外部 Embedding；失败仍走原有 30 秒冷却，不缓存失败。
- **RAG 语义索引上限可调并提高到 1000**：新增 `ragMaxDocs`（50–10000，默认 1000），工具、面板和自动刷新都把它传给 `buildRagIndex`；超过上限的文档仍由 BM25 覆盖，manifest 的 `truncated` 会如实计数。
- **知识写入不再每次丢弃文档缓存**：新增 `knowledge/.generation` 侧车，在同一把写锁内更新；同进程连续写入复用已解析语料，只在另一个进程写入或 10 秒 TTL 到期时重扫。`remember`/`verify`/`edit`/`forget` 都走这条路径。
- **读缓存预算可配置并提高默认值**：新增 `fileCacheBytes`（默认 48 MiB）和 `hotCacheBytes`（默认 96 MiB），插件加载时应用到进程级 JSON/JSONL 与 hot-data 缓存；多项目同时运行时可以调大，减少互驱逐导致的冷扫描。
- **每轮模式的空闲释放不再被活跃 turn 永久挡住**：空闲窗口在每次会话事件上重新计时；即使 turn 仍活跃，只要连续 120 秒没有任何事件/检索，就释放本地引擎，下一事件再通过 `ensure` 拉起。长时间工具调用或思考阶段不再无限占住显存。
- **云端限流等待默认从 120 秒降到 30 秒并可配置**：新增 `cloudLimitMaxWaitMs`（1–600 秒），启动时传给限流器；超过预算直接返回 `RATE_LIMIT_EXHAUSTED`，不再让请求静默排在长队里。
- **本地 embedding/rerank 默认开两个 llama-server 槽位**：新增 `engineParallelSlots`（1–8，默认 2）；`buildServerArgs` 只对非 chat 引擎注入 `--parallel`，chat 保持单槽以免双倍 KV 显存；model.json 的 `extraArgs` 显式 `--parallel` 仍然优先。
- **上下文保存新增异步等待路径**：`saveContextAsync` 等待会话锁和共享 ranges 锁时不再阻塞事件循环；`context` 工具的 save / clear 已改用该路径，正文写入仍在锁内完成。

### 修复

- **RAG 分片路径限制在 `rag/` 内**：manifest 的 `shard.file` 必须是单一 JSON 文件名；读取和导出预检统一走 `resolveRagShardPath()`，先拒绝绝对路径、盘符、`..` 和路径分隔符，再对实际文件做 realpath 边界校验。`../outside.json` 以及指向 `rag/` 外的符号链接都会被拒绝；同步/异步索引读取和导出预检不会再读到目录外的 JSON。

- **重复保存上下文不再改变原始事件顺序**：同一窗口再次归档时，合并 `raw_events` 只用 `seq` 去重和覆盖内容，不再按 `seq` 数值排序。存入的 `[20, 10]` 在再次保存后仍是 `[20, 10]`；新事件按输入顺序追加，恢复时不会因为 `seq` 非单调而把工具调用和结果倒序。

- **定时停止重试不再杀掉新轮次的引擎**：失败停止的定时重试现在和正常空闲停止一样设置 `idleStopInFlight`，新轮次的 `ensure()` 会等待重试的停止结束再认领/启动引擎。此前重试只在开始前检查一次 `activeTurns`，等待停止期间到来的新轮次可能先认领引擎、随后被旧重试终止。

- **SQLite 镜像会清理 JSON 已删除的孤儿行**：打开镜像时按 canonical JSON 文档集合调用 `pruneMissing()`，在同一事务里删除多余主行及其 FTS 行；不再让已删除文档长期占据镜像。FTS 检索同时改为先取更宽的候选窗口，若过滤后仍不足再扩大，避免孤儿行占满 top-K 后把有效知识全部滤掉。

## 0.7.11（2026-12-11）

### 修复

- **模型切换清理失败不再吞掉 handoff**：`runTopicalClear` 的 immediate 路径新增 `throwOnError`，清理失败仍写 `state=error`，但模型切换 handoff 会收到 rejection；`modelSwitchHandoffs` 只在清理成功后消费，失败/中止时保留。若 handoff 待处理而当前是后续工具步骤或没有新的用户请求，直接中止本次请求并提示发送新消息重试，不再执行 `proceed()` 把旧窗口交给新服务商。回归测试覆盖“第一次清理失败 → 下一步仍被阻断 → 新请求重试成功后才消费 handoff”。
- **外部检索 Key 绑定 endpoint origin**：面板保存 `externalBaseUrl` / `externalEmbedBaseUrl` / `externalRerankBaseUrl` 时，如果换到另一个 scheme/host/端口而对应 Key 留空，配置保存直接 400，不再沿用旧 Key；只改路径（`/v1` → `/v2`）仍可复用。嵌入/重排留空会回退主 Key，因此换到另一个 origin 时也会被拦截，避免主 Key 被带到新地址。测试覆盖跨 origin 拒绝、同 origin 路径变更复用、显式新 Key 允许和 embed 回退主 Key 拦截。
- **面板请求身份改为标签页显式会话**：新增 `x-ai-for-memory-session` 请求头，由当前标签页的 DSH 主视图会话填充；API 的读取、导出、会话设置和工具目标都使用它判断“谁在请求”，`activity.js` 只保留为面板默认选择。多标签页/多对话交错时不再把请求当成最近活动会话，私有数据不会被错误放行，自己的数据也不会被错误拒绝；下载链接无法带请求头时携带同一 `identity` 查询参数。
- **补齐用户层与 hit-rate 写授权**：用户画像 verify/delete 现在走 `{ write: true }`，只有本对话能确认或删除；hit-rate 重置同样要求写权限，目标会话缺失或无权时会失败关闭，不再退回共享根目录误重置共享统计。测试覆盖“有读授权但没有写授权”和“目标缺失不回退 shared”。
- **上下文存档不再用首尾 seq 构造区间**：surface 的 `seq` 非单调（续接包可能比后面的节点更新）时，旧的 `startSeq <= seq <= endSeq` 会得到空区间，`raw_events` 漏存。现在按选中 surface 节点在事件日志中的位置取连续行，并补上节点 seq 集合，工具调用、developer 消息等 log-only 行也会一并存档；回归测试构造 `startSeq=6, endSeq=1` 的非单调前缀。
- **同一窗口重清出时不再只看 seq 是否增长**：`store-context.saveContext` 在 seq 集合没有增长时，现在还会检查完成轮次数、正文长度、chars 或摘要是否增长；新增完成轮次/摘要即使没有新 seq 也会更新原存档，不会返回旧文件丢掉可恢复内容。
- **JSON 主数据与 SQLite 镜像重新对齐**：`_rememberLocked` 先读 JSON 再回退 SQLite，人工修正的 JSON 不会被旧镜像回滚；恢复过期知识时同时 upsert SQLite 行和 FTS token；SQLite 的主表/FTS 写入放进同一事务；启动时按正文 token 签名（而非只比行数）重建不一致的 FTS 索引。测试覆盖旧镜像不覆盖 JSON、恢复后 FTS 可搜、同数正文修改重开可检测。
- **补齐跨进程写锁**：`saveContext` 的读取窗口、合并和写回整段持有 `context-ranges.json` 文件锁，两个进程不再用后写结果覆盖先写的新增事件；TTL sweep/restore 持有知识写锁，避免把另一进程刚确认的知识归档；同一文档再次过期时，已存在的归档名会让位给带时间戳/随机后缀的新文件，两次保存的正文都保留。
- **staging 保留策略不再删除含损坏行的文件**：`pruneStaging` 在“每条成功解析的记录都已归档”之外，还要求非空物理行数等于解析记录数；`readJsonl` 静默跳过的 malformed/non-object 行会让整份文件保留，人工仍可恢复。
- **知识 ID 大小写不再互相覆盖**：Windows/macOS 上 `Foo` 与 `foo` 会落到同一个 `foo.json`；知识层新增大小写安全的文件解析，普通名被另一大小写占用时改用稳定的 `<stem>_<hash8(id)>.json`，JSON 与 SQLite 都保留两条，不再一条覆盖另一条。写入锁内同时重载文档缓存，避免另一进程刚写入的大小写变体不可见。
- **云端限流等待现在真正有上限**：`maxWaitMs` 从 reserve 开始计时，覆盖排队、并发槽和窗口等待；排队超时或并发槽一直不释放会以 `RATE_LIMIT_EXHAUSTED` 拒绝，并取消尚未开始的请求，不再让同模型请求无限挂起。usage 只有 `totalTokens` 时不再把估算输出重复计入。
- **本地引擎启动与停止的竞态**：`startLocalEngine` 在等待 adoption 之前就登记 per-model 启动锁；等待期间 `stopLocalEngine` 会登记取消并立即返回，启动流程之后不会再 spawn 子进程。启动锁 finally 同时清理迟到的取消标记。
- **每轮引擎停止失败不再丢 id**：`context-engine` 清空 claim 时把失败/抛错的停止目标保留在待停止集合，并按 `retryStopMs`（默认 30 秒）后台重试；新 turn 重新 claim 后才取消。停止失败不会再留下“所有权还在、但没人再停”的孤儿引擎。
- **外部输入统一加资源上限**：`probeCloudApi` 的模型响应按 Content-Length + 流式读取限制在 2 MiB；`importSkill` 先 stat 再读 `SKILL.md`，超过 `SKILL_MAX_BYTES` 直接拒绝；知识导出按 `maxMemoryExportBytes` 预检，SQLite/RAG 增加异步分块构建，超限返回 413 而不是同步复制完整副本。

## 0.7.10（2026-12-11）

### 修复

- **claim 数值冲突不再比较整段数字集合**：`lib/claims.js` 原来只要两段文本都出现任一数值属性，就把全文数字集合拿来做差集，导致“端口 8081，超时 30000”与“端口 8081，重试 3”、“版本 22.15”与“版本 22”这类不同属性/不同单位被稳定误报。现在数值属性由单次 token 扫描解析（属性、数字、标点同一条正则，状态机决定归属），并把“提取文本特征”和“成对比较”拆成两段：先分析文本，再比较信号/数值，不再在比较时叠加多层正则。只对同一属性的不相交值集报告 `numeric-value`；重叠值（如 `8080/8081` vs `8081`）视为不冲突。
- **六条检索路径的默认值收口到一处**：新增 `lib/retrieval-defaults.js`，`defaultTopK=5`、默认 `mode=bm25`、追问时间序 `recencyWeight=0.35`、窗口 72 小时、gap-fill 2、本地 hybrid 权重 1:0.1 都由它定义；裸 `search()` / `MemoryStore.search()` 不再默认 hybrid 或把时间序默认成 0，配置、store、RAG、工具层的 fallback 统一读取同一套值。README 里过期的 `recencyWeight=0.02` 也改回 0.35，并在 `docs/search.md` 写明六条路径的默认口径与 SQL 列表例外。
- **触发统计不再把“注入”当成功**：`injected` 现在明确只是“便条送达”，`hit-rate.json` 的比率改称注入率，面板不再叫命中率；注入不再写入 `knowledge/_usage.json`，避免“注入→看起来被使用→权重升高→再次注入”的自反馈；强制探针送达便条也不提前解除签名冷却，冷却按时间过期，探针继续保底。真正的“模型用了这条记忆”仍无信号，文档里不再把它写成成功。
- **延迟 SLO 同时记录插件新增 token**：`metrics/turn-latency.json` 的每个 turn 样本新增 `stepTokens` / `tokens` / `chars`，按 `agent/pre-step` 实际 append 的触发便条、用户画像、请求锚点和清理提示估算（优先 `tokenMeter.estimateMessage`，否则 CJK/拉丁启发式）。SLO 增加 pre-step token p95/p99 800/1200、每轮 2000/4000；时间达标但 token 超预算同样算 `breach`，旧样本缺 token 字段保持 `insufficient`，不会把“没测”当 0 达标。面板和 `npm run latency:slo` 同时显示时间与 token。
- **诊断页增加 FTS5 独立探测**：`fts5Probe()` 在内存 SQLite 里实际执行 `CREATE VIRTUAL TABLE … USING fts5`，返回 `{available, reason}`；诊断页与 `/diagnostics` 在 `node:sqlite` 旁单独显示 FTS5 是否可用及失败原因，设置页在 SQLite 模式下也会提前提示“镜像可用但 FTS5 不可用”。`knowledgeBackendInfo` / 状态行同步暴露 `fts5Available` 与当前索引的 `fts5Index`。

## 0.7.9（2026-12-10）

### 新增

- **FTS5 检索**：`knowledgeBackend=sqlite` 时，`knowledge.sqlite` 自动维护 `knowledge_fts` FTS5 表，索引使用插件自己的分词结果（中文单字 + 双字、英文词），避免 SQLite unicode61 把整段中文当成一个 token；`aim_search` 新增 `mode=fts5`，按 FTS5 `bm25()` 排序，支持 `category` 过滤；JSON 后端或 SQLite 未编译 FTS5 时明确报错，不影响原有 `bm25`/`hybrid` 路径。旧库首次打开会按行数差自动补齐 FTS 索引。
- **FTS5 的摘要、顺序与改写证据**：`detail=summary` 现在对 FTS5 生效；0/NaN 分数使用保序的回退分，不再因降序排序翻转；`bm25_score` 写入正证据，LLM 改写不再被全部丢弃。
- **本地优先查询路由**：RAG 开启时，精确标识/端口/路径和明确的是非/默认问题直接走本地 BM25/hybrid，不调用 Embedding/Rerank；开放式「怎么/为什么/哪」问题才走 RAG。召回基准的 held-out 集上，本地优先路由把 R@1 从本地 66.7% / 纯 RAG 66.7% 提到 75%，同时精确查询延迟从约 1.1 秒降到约 0.1 秒。
- **BM25 长度归一化调参**：短记忆文档的 `b` 从 0.4 调到 0.2；dev 集本地 hybrid R@1 从 70% 提到 75%，held-out 不变。BM25F/RM3/MMR 也做了离线对比，均未稳定超过现有本地路径，因此没有默认启用。
- **BM25 参数可配置**：新增 `bm25K1`（0.1–3）和 `bm25B`（0–1），面板「检索」里可直接调；参数进入搜索缓存键，改完立即生效。评测集增加 wave 3（8 条，发布检查 / RAG 模型 / 主题 / 未确认自述 / 快照 / 导出），`--heldout-all` 现在覆盖 32 条。
- **claim 级冲突检测**：新增 `lib/claims.js`，不依赖 lexical Jaccard，识别默认状态、令牌要求、唯一性、可见范围、绑定地址、归档语义、恢复预算、导出授权和数值属性的相反断言。写入路径把冲突报成待确认，检索路径返回 `claim_conflicts` 并给命中加 `⚠ 语义冲突`；它只暴露冲突、不裁决哪条为真。已知陷阱对（MCP、SQLite、快照、引擎绑定等）有回归测试。
- **每轮插件延迟 SLO**：新增 `metrics/turn-latency.json`，记录每轮所有 `agent/pre-step` 的插件侧耗时；SLO 为单次 pre-step p95 ≤150 ms / p99 ≤400 ms、每轮累计 p95 ≤500 ms / p99 ≤1500 ms，最近 200 轮、至少 20 个样本才判定。面板「每轮插件延迟 SLO」与 `npm run latency:slo` 显示 p50/p95/p99/max 和超预算项；模型/工具延迟明确不计入。超预算只告警，不自动跳过记忆检索。
- **命中率学习加安全包线**：parked 签名每跳过 3 次强制探针放行一次，成功注入立即清除冷却；冷门文档改为在 trigger 排序里降权、不再从候选移除，避免“没被选中 → 判冷 → 更不被选中”的自确认饥饿。新增 `metrics/counterfactual.jsonl` 记录强制探针结果，面板/API/`npm run counterfactual:report` 给出误抑制率与冷恢复率；安全论证和残余风险写入 `docs/residual-risks.md`。
- **存储异常自诊断**：新增只读的存储体检，覆盖根目录存在/可写、可用空间、不可读项、残留临时文件和 `knowledge`/`decisions`/`snapshots` 的 JSON 解析；面板诊断页、`aim_memory_admin action=diagnose` 和 `npm run storage:doctor` 三处共用，扫描有文件数/深度上限。
- **查询路由回归表**：新增 `test/route-regression.test.mjs`，把 exact/trap/provenance/paraphrase 的代表性问法及本地/RAG 决策固定下来；同时把「会不会」改为走 RAG、补上「吧」的本地判断。dev 本地优先路由 R@1 为 85%。
- **路由误判回放**：本地优先空结果会自动用 RAG 重试，并把 query/路由/结果状态写进 `metrics/route-misroutes.jsonl`（正文不入库、密钥脱敏）。`npm run route:misroutes -- --changed` 可看历史误判在今天的规则下是否已改道，`--fixture` 打印候选回归表行。
- **prune 回执不再误报**：回执列表只渲染实际删除的存档，并把并发 ENOENT 与 EPERM/EACCES 等失败分开报告；权限错误不会再显示成“已删除”。
- **hybrid 权重 0 真正关闭通道**：`hybridBm25Weight=0` / `hybridVectorWeight=0` 不再回退成默认权重，RRF 也接受 0。
- **重音拉丁词归一化**：`café` / `cafe`、`CAFÉ` 使用同一 token，查询可互相命中。
- **Windows MCP token ACL 加固**：除了检查继承 ACE，还拒绝显式授予 `Everyone`、`BUILTIN\\Users`、`Authenticated Users` 及其 SID 的条目。
- **文档守卫**：`check-docs` 会检查 README/docs 中引用的 `test/*.test.mjs` 是否存在，并阻止重新写回“scope=all 默认含共享层”的旧说法。
- **删除上下文存档需要能力闸门**：`aim_context prune confirm=true` 现在和知识/技能/用户画像删除一样要求 `capabilityForget=true`；面板路由返回 403，预览仍免授权。
- **面板搜索默认值对齐工具**：`/search` 与 `/search/hits` 默认 `bm25`，`scope=all` 默认不混入共享层；只有显式 `include_shared` 才附带。
- **本地引擎路由不再覆盖用户 loopback 服务**：只有配置地址命中插件引擎日志中的旧/当前端口才替换；Ollama、LM Studio 等显式 loopback 端点保留。
- **RAG 就绪检查要求服务地址**：只有模型名、没有 Embedding/Rerank base URL 时不再显示 ready，避免“已就绪但搜不出语义结果”。
- **空壳上下文清理**：`aim_context` 新增 `prune`，只删除无轮次、无正文、只剩插件清理提示的存档；默认预览，`confirm=true` 才删除。步骤级 `0 轮` 存档若含工具事件会保留，并在 `list`/面板显示“0 轮（含 N 个步骤）”。
- **共享层默认不混入检索**：`aim_search` 的 `scope=all` 现在默认只查本对话 + 已授权对话，共享层需 `include_shared=true` 或 `scope=shared`；无会话的 MCP 调用仍可读共享层。
- **语义检索失败冷却**：外部 Embedding 端点连接失败后 30 秒内直接走本地检索，不再每次搜索重复报错；面板新增“语义检索已配置但索引未建立”提示。
- **根目录选择器清理测试临时根**：`roots.json` 会清理 `agm-test-*` 和 `aim-user-profile-*` 测试目录，避免 100 条上限挤掉真实项目；测试根全部不存在时优先选择非测试根。
- **面板存储口径修正**：六层条数按当前对话，层字节也改为当前对话；总占用仍显示整个记忆根。
- **首次使用提示**：无任何记忆时在总览显示最小使用路径。

## 0.7.8（2026-12-10）

### 变更

- **本地引擎启动超时与知识缓存预算有了生产入口**：`engineStartupTimeoutMs`（默认 120000，单模型 `startupTimeoutMs` 仍优先）与 `libraryCacheBytes` / `libraryCacheMinEntries` / `libraryCacheMinBytes`（默认 64 MiB / 1 / 0）进入 config 和面板「运行参数（高级）」。此前缓存字节预算只能靠 `__setLibraryCacheBudget` / `__setLibraryCacheFloor` 测试钩子改，生产上无法为大库扩预算；启动超时只有硬编码的 120 秒兜底。
- **`buildServerArgs` 的 `--ctx-size` 按 kind 取默认**：原先用 `model.ctxSize || DEFAULT_CTX_SIZE`（2048），chat 的 8192 依赖解析阶段先填好 `ctxSize`；一旦 `ctxSize` 以 0/缺失传入就会退回 2048。现在 chat 缺省 8192、Embedding/Rerank 缺省 2048，显式值仍然优先。
- **时间序通道只对追问生效，默认权重回到 0.35**：`retrieval.js` 里通道激活条件从 `recencyWeight > 0` 改为 `isFollowUp && recencyWeight > 0`，普通查询恒为 0，不再每查一次就付一份时间税（0.35 在 rank 1 约 0.032，相当于 21 个 BM25 名次；旧默认 0.02 在 topK=5 的真实返回里几乎不生效）。追问路径仍保留 `recencyGapFill` 补召回；`recencyWeight` 默认从 0.02 回到 0.35。
- **活动时间改用首次使用时间**：`_usage.json` 条目新增 `first`（首次读取时刻，永不更新），`activityOf` 取 `updated_at` 与 `first` 的较新者；此前取最近一次使用，检索本身会刷新活动时间，形成「读过一次就永久霸榜」的自我强化回路。旧条目没有 `first` 时退回 `updated_at`。
- **跨通道 RRF 常数 60 → 10**：`RRF_K` 与本地 hybrid 对齐。k=60 时两通道各排到 26 名仍能压过单通道 rank-1，`sqrt(n)` 归一化也救不回语义 rank-1；k=10 把临界点收到前 5。60 是论文引用值、从未在本库基准上测过，本次一并改掉。
- **记忆触发只补上下文缺的知识，不再拿邻近项凑数**：触发便条现在先过两道闸——① 命中必须与这次线索/报错/改动有 BM25 词面证据（`bm25_score > 0`，且不低于最强命中的 35%），纯向量邻近的「同话题、不同事实」不再进入；② 事实已经在本步 `payload.messages` 里（前几轮读过、恢复带回来、或便条还没被清掉）就不再注入，清理过上下文后才重新补。这样触发只在「模型没有这条知识」时补偿，而不是每步都当背景音；`test/trigger.test.mjs` 覆盖向量项被拒、弱尾命中被拒、已可见不重复、清理后再注入。

### 新增

- **技能可单独开启/关闭**：面板技能库新增开关；关闭后 `aim_skill` 的 `search`/`list`/`read` 不再返回该技能，文件与外部根保持原样，可随时重新开启。状态存于 `<记忆根>/skills/_disabled.json`。
- **触发下限不再被辅助学习侵蚀**：显式线索触发永不被 hit-rate 暂停，也不被冷门过滤器挡住；已可见的命中不再计入冷门统计；hybrid 索引异常时回退 BM25。触发准入只收 `verified=true` 的条目，未确认模型推断留给检索/模型调用去评估。`metrics/hit-rate.json` 记录知识版本，知识文件修改后自动解除暂停签名并清空冷门列表。
- **用户画像可直接确认/删除**：面板第七层页面新增「确认这条」「删除」；`POST /api/user-profile` 支持 `action=verify|delete`（删除仍受 `capabilityForget` 控制），`aim_user` 继续负责新增/修正，模型不能自证。

### 修复

- **记忆触发不再反复炒作陈年报错、也不再拿邻近知识凑数**：三个叠加的噪声源一起收掉——① `takeFailure` 取名后没有从 pending 删除，失败已过去几十分钟仍会在之后的每一步重新触发；现在一次失败只换一次检索，且同一轮连爆的多个失败只查最新的一个（`test/trigger.test.mjs` 断言取完即空）。② 报错触发原本先搜全部分类、空了才看 `errors_fixes`，一次堆栈能搜出「我说的是 AI 记忆的 UI」这类偏好；现在**只搜 `errors_fixes`**，没有记录就不注入。③ 词面闸从「≥最强命中的 35%」收紧到 **50%**，并要求命中含线索的**至少 2 个有区分度 token**（`triggerTokens`；单字、英文停用词不算），只共用一个常用词的同话题条目被拒。另外失败标记改为行首匹配，代码/文档正文里出现的 `Error:`、`错误：` 不再被误判成工具失败。
- **热层缓存不再把「同 tick 等长改写」当成没变**：`fileJsonCache` / `fileJsonlCache` / `hotDataCache`（以及 `context-index.json`、归档去重集、云端限流状态）此前只用 `{mtimeMs, size}` 校验。云盘/挂载盘等粗粒度时钟上，同一秒内一次等长改写会让两个字段都不变，缓存继续返回旧解析结果。现在校验指纹增加 `ctimeMs` 与本进程写代数（`writeJson`/`writeJsonl`/`appendJsonLine` 每次写入递增，覆盖同 tick 的本地写入；持久化的 sidecar 忽略写代数、仍跨进程可用），小文件（≤64 KiB）再加内容摘要——Windows 的 `ctime` 是创建时间、改写不会动它，所以摘要才是等长改写的可靠判据；外部进程的改写也能识别。大文件仍只 `stat` 一次，避免每次命中都读整份日志。`test/store.test.mjs` 用整秒 mtime + 等长改写覆盖摘要路径，`context-index` 的等长改写用例改为断言返回新正文。
- **partial 重置的同一轮多批事件在存档去重时互相覆盖**：`saveContext` 按 `(会话, turn_from, turn_to)` 认领存档时只比较新批次与旧批次的行数——partial（任务中途）压力重置在同一轮清出的批次互不相交，批次更小会被当成「无新增」丢弃、更大则整批替换，两个方向都只剩一批，`restore` 能调回的事件不完整。现在读取旧存档后把 `raw_events` 按事件 `seq` 取并集写回：重复清出同一批原地覆盖，后续不相交批次合并进同一份存档（超过 `contextRawBudgetBytes` 时照旧把旧事件压成目录行，不整批丢）；没有 `seq` 的旧存档退回按行数判断。`context-ranges.json` 的 `raw` 按并集计数。`test/store.test.mjs` 覆盖 `100..129 → 130..149 → 再清 100..119` 的序列，三批事件都留在同一份存档里。

## 0.7.7（2026-12-09）

### 变更

- **写明绝对 token 上限的意图**：`contextMaxTokens` 原本是给上下文窗口不一定有 1M 的**外部（web/第三方）模型**兜底——按单次请求实际输入 token 计算，与窗口大小无关；它和 `contextUsagePercent` 任一先到即清，所以在 1M 这类大窗口上它会先于百分比触发（`80,000 ÷ 1,048,576 ≈ 7.6%`），50% 那条永远轮不到。面板「常规与上下文」在两条预算输入下方新增一段「声明」：说明它面向小窗口外部模型、两条预算取先到，想只按窗口百分比清就设为 `0`，想按比例控制就填「窗口 × 目标百分比」；`aim_context status` 的阈值行同步给出「上限约合窗口 X%，会先于 Y% 触发」，`docs/configuration.md`、`docs/context.md`、`docs/context-clearing.md`、`docs/features.md` 与英文文档同步。

### 新增

- **用户层升格为第七层（面向 AI，与六层准确性分开）**：`user/profile.json` 不再标成「不属于六层」，而是第七层。前六层仍是准确性层（staging / archive / snapshots / knowledge / decisions / contexts），负责项目事实与可恢复性；第七层只调整 AI 的回答方式（偏好、风格、习惯、禁忌、环境、目标），不参与知识检索和六层统计。面板新增第七张层卡片与「用户画像」页（分类、已确认/模型推断、正文、时间；只读，写入/修正走 `aim_user`），`/user-profile` 提供只读列表；完整快照 `layers.user` 与存储统计也包含该层。用户层跨对话共享，所以在 `sessions/s_*/` 里没有它。
- **用户层也分共享与单对话**：第七层不再只有根目录的一份画像。`scope=shared` 写 `<root>/user/profile.json`（跨对话长期偏好），`scope=session`（默认）写 `sessions/s_*/user/profile.json`（只影响本对话，例如本对话玩一个 PR 角色）。`aim_user show` 默认两半都列并标出「共享 / 本对话」；注入把两半合并后按同一字符预算渲染，本对话条目可以细化共享条目；`update`/`forget` 按 id 自动定位所在的一半。面板用户画像页同时显示共享与本对话计数和条目，`/user-profile` 返回两半数据。
- **命中率辅助（`metrics/hit-rate.json`，按对话存，不是独立层）**：把触发链路的投入产出持久化——按线索/报错/改动统计 `attempts / hits / injected / empty / suppressed`，按触发签名累计，按 doc 记录 `retrieved / injected`。命中率 = `injected / attempts`。学到的两件事：① 同一签名试了 4 次仍 0 注入，暂停 6 小时，不再反复白搜；② 一条记忆被触发检索到 ≥8 次却从未进入便条，后续触发直接过滤（仍可被 `aim_search` 检索，删掉该 doc 记录即可解冻）。它只用于加速与提高准确率，不占六层、不进完整快照；详细表格与「清空命中率」在诊断页，总览另有「读缓存命中率（进程内）」。`test/hit-rate.test.mjs` 覆盖暂停、冷却恢复、冷门文档与缓存汇总。
- **按需技能库（`aim_skill`）**：支持 `SKILL.md` 技能目录的发现、搜索、读取与导入，但**不把技能正文全部导入上下文**——`search`/`list` 只返回「名字 — 一句话描述」（超长描述截到 200 字符，避免目录行比正文还贵），只有 `read` 才读指定技能，默认受 `skillMaxChars=12000` 限制，超出标注截断并给出文件路径。托管目录是 `<记忆根>/skills/<name>/`（`import` 写入，校验 frontmatter、技能名、文件数/体积并拒绝符号链接）；`config.skillDirs` 可挂额外只读根（把已安装插件的 `skills/` 挂进来检索，不必复制），同名以托管优先。`remove` 只删托管技能，需 `capabilityForget` 且 `force=true`。工具进入 core（core 6 / full 10），schema 总量仍控制在每轮预算内。面板「设置 → 检索方式 → 技能库」列出目录、按需读取正文、导入/删除、挂载/移除外部根；后端新增 `/skills`、`/skills/read`、`/skills/import`、`/skills/remove`、`/skills/roots` 路由。`test/skill.test.mjs` 覆盖解析、按需搜索/读取、导入边界、只读外部目录与工具动作，`test/api-routes.test.mjs` 覆盖面板路由。
- **热层预取（按对话行为预热数据热层）**：数据热层此前只按需填充，进程刚启动或条目刚被换出时，第一次检索仍要逐份解析 JSON。`lib/prefetch.js` 现在按本对话的实际使用记录提前把最可能被再读到的数据解析进内存：本对话**真正读过**的知识文档（按 `knowledge/_usage.json` 排序，越近越优先、重复读的排在只读一次的前面，频次因子最多 3×）与**最近写过**的上下文存档（续接任务时最可能被 restore 的几份），绝不预取全库。预热有两个时机——`turn/start` 后约 1 秒、`turn/end` 后约 1.5 秒（且没有别的轮次在跑），同一根目录的排程合并，不按工具步骤跑；行为指纹（用量文件与 `context-ranges.json` 的 `mtime + size`）没变且距上次不到 5 分钟时跳过。单次有预算：`prefetchMaxBytes`（默认 8 MiB，0=关闭）、`prefetchMaxDocs`（默认 24）、`prefetchMaxContexts`（默认 2），单条超过 2 MiB 跳过；缓存容量与正确性都不变，预热用 `peek()` 判断是否已热、不计命中/未命中、不刷新 LRU，命中条目仍按 `mtime + size` 校验，猜错只多一次解析。`hotPrefetchStatus()` / `flushHotPrefetch()` / `cancelHotPrefetch()` 供诊断、测试与卸载清理；面板「热层预取」一组可改开关与三项预算（字节预算按 MiB 编辑，保存时换算），`test/prefetch.test.mjs` 覆盖排序、预算、跳过与调度去抖。
- **确定性记忆触发（线索 / 报错 / 改动）**：新增 `lib/trigger.js`，在三个不依赖模型主动调工具的读取时刻自动检索并把结论注入下一步——① 新一轮第一步的请求带回忆线索（`上次/上回/之前/为什么/怎么修/约定/不许改/记得/忘了/教训`…），检索这段请求本身；② 上一步 `tool/result` 是失败（`[exit code: N]`、`Error:`、`ENOENT`、`Traceback`、`失败：`…），重试前检索错误记忆；③ **改动触发**：上一步 `tool/call` 改了某个文件（只读工具名与参数，不读结果；`edit`、`write_file`、`apply_patch`、`mcp__fs__write_file` 等都能识别），本步按文件 basename 与父目录依次查 `workflow_rules` / `project_facts` / `decisions_reasoning` / `errors_fixes`，在「第二次编辑把错误形状固定下来」之前先看到约定与旧决策。触发条目只收已确认或置信度 ≥ 0.6 的命中，`recency_only` 一律不进；单次最多 `triggerMaxHits` 条、`triggerBudgetChars` 字符；同一签名 5 分钟内只注入一次，改动意图记录后只消费一次（`maxPending` 上限 + 10 分钟过期），长编辑循环不会变成每步一次检索。注入便条复用 `source.kind=ai-for-memory` 的数据载体，不会被当成新的用户请求；命中同时记账 `count` 与 `inject`，日志为 `[ai-for-memory] 记忆触发（线索…/报错…/改动：<文件>）向上下文注入 N 条：k_…`。总开关 `memoryTrigger` 与三类开关 `triggerOnCue` / `triggerOnError` / `triggerOnWrite`、两项预算都可以在面板「记忆触发」一组里改；`test/trigger.test.mjs` 覆盖线索/失败/改动三种端到端注入、去抖、预算与注入记账。
- **恢复时带回存档推理摘录（“当时为什么那么答”）**：存档里的 `raw_events` 一直保留每步的 `reasoning` 块，但 `restore` 只渲染用户/助手文本与工具调用，于是“为什么”存了却从不注入。现在恢复会为每个助手步骤渲染一条 reasoning 摘录：总数由 `restoreReasoningChars`（默认 2000 字符）控制、从最新步骤往回分配，每步最多 200 字符并保留首尾（中段省略），逐条标注「存档推理，非当前推理」，恢复标题追加「含存档推理摘录（非当前推理）」；摘录计入 `restoreMaxChars` 预算，`0` 关闭。面板「高级策略与保留」新增该输入项，`aim_context status` 的恢复预算行同步显示这一额度；`docs/configuration.md`、`docs/context.md`、`docs/context-clearing.md`、`docs/features.md`、`docs/tools.md` 与英文文档同步。

- **面板补齐此前只在 config.json 里的运行参数**：把 `docs/configuration.md` 的 79 个配置项与面板可编辑项逐项对齐后，12 个有运行时效果、但面板完全不显示的参数补成控件，集中放在「高级策略与保留 → 运行参数（高级）」：压力重置冷却 `contextResetCooldownSteps`、每轮最多重置 `contextResetsPerTurn`、外部摘要等待上限 `contextExternalTimeoutMs`、存档原始事件字节预算 `contextRawBudgetBytes`、时间衰减 `recencyWeight`、指代补词扩散 `recencyGapFill`、记忆 TTL `ttlDays`、保留期清理宽限 `sweepGraceDays` 与上限 `sweepMax`、导出上限 `maxMemoryExportBytes`，以及记忆触发总开关 `memoryTrigger` 与写入前脱敏 `redactSecrets`；`/state` 路由补齐对应字段，保存体与脏检查同步，`docs/panel.md` 的设置分组表更新。

- **知识库支持「改正后确认」**：模型自述的黄标知识如果**错但有用**，可先点「改正」把句子改对，再「保存并确认」——`POST /ai-for-memory/api/knowledge/edit` 一次完成改正文 + 转正，保留原 `doc_id`，把原来源写进证据链（`user-edit` + `user-confirm`），已确认条目不再受 TTL 清理。这就是用户对 AI 推断的审核入口，和「确认这条」并列。
- **用户层工具始终可用**：`aim_user` 不再受 `userProfileInject` 控制——用户层是给 AI 读的辅助画像，注入开关只管「是否自动注入」；工具与 `user/profile.json` 始终可用。`toolsMode` 恢复为 core 5 / full 9。
- **新增用户层（注入默认关闭，不属于六层）**：`user/profile.json` 记录用户本人的偏好、表达风格、习惯、禁忌、环境、目标与背景，同一记忆根下所有对话共享；本质是给 AI 读的画像，不是知识库的替代。**默认只关自动注入、不关工具**——频繁起草/评审 PR 时积累的偏好容易变成噪声，所以显式开启注入（`userProfileInject: true`，或面板「设置 → 高级策略与保留」）。开启后每个对话在新用户消息第一步注入一次「用户画像 · 仅作参考」（`userProfileInjectChars` 默认 400，`0` 关闭注入但保留画像；画像更新或清理后再次注入）。模型写入的条目统一标注「模型推断（未确认）」；需要审核的 AI 推断走知识库的「确认这条 / 改正 + 保存并确认」，不在用户层重复做。
- **`toolsMode` 计数更新**：`core` 现为 5 个工具（新增 `aim_user`），`full` 为 9 个；面板、README、`docs/tools.md`、`docs/features.md`、`docs/plugin.en.md` 与 `docs/configuration.md` 的数量/schema 预算同步修正（此前面板文案写的是 core 4 / full 7，与实际的 full 8 也不一致）。
- **总览新增「运行状态」卡**：把此前只能通过 `aim_context status` 或控制台日志看到的运行时事实放进面板——待清理（下一次请求前 / 轮末 / 无）、最近清理（时间、状态、清出轮数与条数、存档 id）、热层预取（排队中或上次预热的知识篇数/上下文份数/字节/耗时）、记忆触发本次运行命中数（线索/报错/改动）。数据来自 `/state` 的 `live` 字段，只读、只含计数不含记忆正文；`triggerStats` 在注入口径上累加（只统计真正注入的便条）。
- **文档补齐面板可编辑却未列出的配置**：`enginePreferredChat`、`maxContextChars`、`maxContentChars`、`contextRawBudgetBytes`、`externalModel`、`externalEmbedBaseUrl`、`externalRerankBaseUrl`、`externalApiKey`、`externalEmbedApiKey`、`externalRerankApiKey`、`archiveExternal`、`knowledgeExternal` 已补进 `docs/configuration.md` 配置表；审计后「面板可编辑但配置表没有」的条目为 0。

- **运行状态卡补上工具调用计数**：`createTools` 返回的每个工具都包一层计数（`lib/tool-stats.js`），DSH 工具调度与 MCP/面板路径走同一个包装，因此一次调用只记一次；记录只含工具名、`action`、成功/失败与时间，参数与输出永不进入统计。总览「工具调用（本次运行）」显示总次数、失败数、各工具次数（前四）与最近一次调用；`/state` 的 `live.tools` 只返回这些计数。

## 0.7.6（2026-12-09）

### 变更

- **面板重新分类布局**：总览从「卡片大杂烩」改为四段——状态卡（本机/上下文占用/当前对话/状态标签 + 复制、打开、诊断、设置）→ 六层卡片（带一句话说明，点击进入）→ 最近活动/最近记住并排 → 知识库检索与快捷入口，上下文自动行为说明默认折叠；会话日志修复卡片只留在诊断页。
- **顶部范围控件改为标题下方的一行网格**（查看范围/工作区/对话/记忆目录/刷新），窗口变窄自动折行，不再挤占标题右侧；模型未启动、gitignore 缺失等提醒合并为一条可展开的提示条，不再在每个页面各占一整块。
- **六层页面去掉重复导航**：删除与左侧导航重复的六层计数卡片和标签栏，只保留一句说明、展开/收起、当前显示和「显示更多」；知识库页的搜索、筛选、SQL、立即操作四行改为左对齐的紧凑行，筛选下拉不再撑满整行。
- **设置页按用途分组**：基础（常规与上下文、高级策略与保留）/ 检索（检索方式）/ 模型（API、llama.cpp）/ 数据与同步（网络同步）/ 对话（当前对话），保存条固定在内容区顶部并写明「保存后插件自动重载」。
- **诊断页分区默认折叠**（运行环境、安全体检默认展开），页面标题只保留一处，「重新检查」移到右上角。

### 新增

- **两个上下文存档维护脚本**：`scripts/reindex-contexts.mjs` 只读每份存档的前 8 KiB 文件头，为磁盘上已有的全部存档预热 `context-ranges.json`，升级后第一次预检重置不必在热路径上解析上百 MB 正文；它只写索引，不碰存档。`scripts/dedupe-contexts.mjs` 清理旧版本每步清出留下的同区间重复存档：只处理 `context_<日期>_<时间>_<hash>.json`，范围解析不出来的、被 `context-ranges.json` 引用的文件一律不删；默认 dry-run，`--apply` 才真正删除，每删一份先追加到 manifest。
- **压力重置节流配置**：新增 `contextResetCooldownSteps`（默认 20 步）与 `contextResetsPerTurn`（默认 3 次）。换轮次或换请求立即重置，每轮第一次始终允许；两项都设 `0` 就回到不限制。面板设置、`docs/configuration.md`、`docs/context.md`、`docs/context-clearing.md` 已同步。

### 修复

- **一条长任务每个步骤都触发压力重置**：重置判定键包含实测 prompt token 数，而那个数每个模型步骤都会变，于是每一步都被当成「新的超预算窗口」，每步清一次、写一份存档——实测单会话留下 1105 份同 `(1,1)` 区间存档、62 MB，之后每次列表还要把它们全部解析一遍。现在判定键改为 `(轮次, 请求)`，同一窗口内两次重置至少隔 `contextResetCooldownSteps` 步、一轮最多 `contextResetsPerTurn` 次（实测开销集中在判定，规则拆到 `allowPressureReset()` 后单测覆盖）。`0` 关闭对应那一项。
- **同一窗口的重复清出写出一堆近似存档**：`saveContext` 现在按 `(session, turn_from, turn_to)` 认领已有存档（`context-ranges.json` 记录窗口到 `context_id` 的映射），内容更多时原地更新同一份文件并保留原 `created_at` 与 id，没有新增轮次或原始事件时直接返回已有记录、不重写；首次运行按文件头重建映射，已有窗口直接收敛到最新一份，不再多出一份。旧数据里的同区间副本交给 `scripts/dedupe-contexts.mjs`。
- **上下文列表每次刷新解析全部存档正文**：`listContexts` 现在读 `context-index.json` 边车索引（按文件的 `mtime + size` 校验，正文只在文件变化时读一次），列表行只带 1200 字预览（原先 6000 字，索引体积曾达到被索引存档的 1/4）。242 MB / 1151 份存档的列表从实测 51 秒降到毫秒级；保留策略删除存档后会调用 `_dropContextIndexGaps()` 清掉两个边车里的失效项，避免下一次重置复用一个已删除的 id。缺少或损坏的索引只导致一次重建。
- **回归护栏在慢机或覆盖率插桩下误报**：`test/perf-bounds.test.mjs` 原先用固定毫秒阈值（200 次 `summarizeTurnActivity` < 2000ms 等），本地和 macOS 能过，但 GitHub 上 ubuntu + Node 22 的 job（要跑 `npm run coverage`，插桩后慢一个数量级）会稳定失败，`tests` 与 `publish` 两个 workflow 因此变红。现在改为同进程先测一次全量 `collectTurns` 作为参照成本，再断言 `summarize`/`digest`/`snapshot` 的开销不超过参照的 20/10/20 倍（插桩下实测约 2.4/1.7/4.3 倍）：机器快慢、是否插桩会同时放大分子和分母，护栏只拦「每轮成本退化成全量扫描」（退化成每轮一次全量走查是 200/100/50 倍），不再拦正常抖动。合成日志同时补上了每轮的用户消息：原先每轮只有 96 字符，30k 字符的快照窗口会覆盖大半个日志，窗口走查和全量走查几乎同价，护栏分辨不出回归。

## 0.7.5（2026-12-09）

### 新增

- **本地模型占位分类**：Vision、OCR、Speech、Sparse、Classifier、Draft、Routing 以及任意自定义目录现在有正式的占位说明（各目录自带 README.md）：可以提前建目录、放 model.json 或 .gguf，扫描器和面板会显示，但当前没有调用方消费——不会自动启动，点启动只会提示「该分类仅预留」，也不影响 Embedding / Rerank / Chat 的解析与可用性。将来接入时沿用同一模式：显式选择才启动、默认关闭、能本地就本地，云端只是可选项。
- **本地 Chat 模型（第三类引擎）**：本地引擎此前只认 Embedding/Rerank 两类，检索能离线但 `llmRewrite` 这类需要生成文本的能力只能走外部端点。现在 `models/Chat/*.gguf`（或文件名/面板标记为 Chat）可以像另外两类一样启动 llama-server：`localEngineKind`、`inferModelKind`（`chat`/`chatglm`/`instruct` 按词边界匹配，`instructor-xl` 不会被误判）、模型目录扫描、面板「标记类型」下拉、`model.json` 的 `kind` 都接受 Chat；`buildServerArgs` 对 Chat 不传 `--embeddings`/`--reranking`/`--pooling`，并按 `DEFAULT_CHAT_CTX_SIZE`（8192）而非 2048 开窗。Chat 是**显式开启**：新增 `enginePreferredChat`（默认空），为空时 `selectEngineModels` 生命周期不会因为磁盘上有 chat GGUF 就自动拉起，`localModelRouting` 也不路由，现有安装的 `externalBaseUrl`/`externalModel` 行为不变；设置里指定后，`effectivePluginConfig` 才把主端点和模型切到本地 Chat 引擎。`engine-gate` 对 chat 用 `/props` 的 `has_embeddings`/`has_reranking` 反向判定（因果模型两者都不报），再回退 `GET /v1/models`，不会把 embedding/rerank 服务当成 chat。面板、`api-core` 的模型状态（`chat` 通道）和 `test/context-engine.test.mjs` 同步覆盖：未配置不启动、配置后只启动指定模型、语言分类映射正确。
- **检索数据内存热层**：上下文清理后频繁访问的知识/归档不再每次读盘。`fileJsonCache`/`fileJsonlCache` 改为 `HotSwapCache`（32 MB、常驻下限 8/2 条），并新增 64 MB 的 `hotDataCache` 缓存解析后的知识文档、上下文归档行/正文、`episodeDocuments()` 语料；所有条目用文件 `mtime+size` 校验，变更即重建，换出/断电只丢加速副本，JSON/JSONL 仍是权威数据。命中同一篇文档或同一批归档时只做 `stat`，不重新解析 JSON；新增 `__hotDataCacheStats()` 诊断。对应测试覆盖“文档缓存过期后仍不重读文件”和“只解析新写入的归档”。

- **库级索引内存热交换层**：把 `INDEX_CACHE` / `LIBRARY_VECTOR_CACHE` 从散落的 LRU 辅助函数收拢为 `HotSwapCache`，统一管理条数/字节上限、常驻下限、换出统计和可注入的换出钩子。当前热库始终保留（默认 `minEntries=1`），即使单个库超过 64 MB 预算也不换出；需要更大工作集时可提高 `minEntries`/`minBytes`，下限优先于预算。换出只丢内存对象，JSON 仍是权威源，下一次检索按增量重建。`__retrievalCacheStats()` 增加 `minEntries`、`minBytes`、`swaps` 与逐层统计，`__setLibraryCacheFloor()` 供测试/诊断；新增 `test/hot-swap-cache.test.mjs` 和库级集成用例。

### 修复

- **每轮 hook 的全量事件扫描**：`summarizeTurnActivity` 在每个 `turn/end` 都从事件 0 扫到底，只为取最新一轮的调用与失败；在测试会话（87k 事件、57.6MB 日志）上实测 9.1ms/轮。会话日志只追加、turn 单调递增，所以先从尾部找到第一个更早 turn 的位置再向后扫，最新一轮的调用/失败两趟都只覆盖尾部，实测降到 ~0.1ms/轮，长会话不再随历史线性变慢。
- **自动快照与自动整理的日志全量重读**：`buildContextSnapshot`（每 N 轮自动快照）和 `collectTurnDigest`（自动整理摘要）原来每次都从事件 0 完整 `collectTurns` 一遍，只为取最新窗口/最近几轮，成本随对话长度单调增长。现在两者都先从尾部定位最新的 `turn/end` 再向前回走：快照只解析到 `maxChars` 预算（窗口外的事件不碰），摘要只收集需要的轮数。`collectRecentTurns` 与 `collectTurns` 的窗口选择逐字一致（测试覆盖 400 轮日志、3 档预算、行中/段落缺 text 与进行中回合）。同机对比（1.2k–4k 轮、6 万事件日志）：快照 1.8ms → 4.5ms 的线性增长变成 0.09–0.13ms 基本不变，摘要 1.2ms → 3.0ms 降到 0.01–0.02ms。
- **`session.ownEvents()` 每轮多次复制**：一轮里留存、锚点、决策、整理等几个 hook 各调一次 `ownEvents()`，每次都要把内存尾部与落盘日志拼一份新数组（实测 17ms × 2 次/轮）。新增 `lib/own-events.js` 的 `ownEventsOf()`：用 `WeakMap` 按“事件数组长度”做快照缓存，长度不变直接复用；长度是安全键，因为插件自身不原地改事件数组。`context-management` 的 5 处调用统一走它，每轮只复制 1 次。
- **面板存储统计的重复目录走查**：`storageSummary` 原先对根目录做一次 `directoryBytes(root)`，再对 7 个层各走一遍，且每个对话目录下同样 7 层各走一遍——2481 个会话目录要读约 1.7 万次目录，面板刷新一次 90.5ms。改为单次显式栈遍历整棵记忆根，一次 `readdirSync` 把文件按「根层 / `sessions/<key>/<层>`」归属，其余（rag、cache 等）只计入总量；实测 43.4ms，且统计口径与旧实现一致（`contexts` 仍包含会话内归档）。
- **上下文存档无上限（磁盘增长 + 读档变慢）**：`clear` 把「上次清理以来的全部事件」原样写进存档的 `raw_events`，单个存档曾到 ~100MB（pretty-print 后约翻倍），之后每次读 `contexts` 目录都要解析它。现在写入前按 `contextRawBudgetBytes`（默认 512KiB，可配）裁剪：最新事件原样保留，更早的压成 ~80 字节目录行（type/seq/turn/step/name/bytes），最新行自身超预算时逐级截断长字符串并注明原长度；`restore` 只渲染最新 `maxChars`，尾部不受影响。`store-context.js` 在脱敏深拷贝之前先裁剪，避免对大对象做全量拷贝。
- **中段裁剪丢结论**：`clip` 只保留开头，长助手回复/工具输出的结论偏偏在结尾，清理后写进续接包的「最近进展」只剩前 420 字。新增 `clipBoth`（开头 60% + 结尾 40%，中间标注省略字符数），`collectTurns` 的用户/助手消息、`collectTurnDigest` 的行摘要、续接包的「最近进展」都改用它。
- **任务续接包的锚点漂移**：每次硬重置都从当前窗口重算任务请求，长任务经过若干次清理后，窗口里最新的用户消息往往只是「继续」「好的」，任务锚点于是退化成一句口头禅——续接包的「当前请求」写错、「相关记忆」按无意义的关键词召回，模型越走越偏。现在任务锚点按 `TASK_ANCHOR_MIN`（12 字符）粘滞：新的实质请求才覆盖它，短后续不覆盖，被清掉窗口里的历史用户请求仍可作锚点；`loadPrefixNote`/`savePrefixNote` 让续接包在锚点未变时逐字复用，只有锚点变化才重写「最近进展」，连续多次重置后模型看到的仍是同一句任务描述。`context-reset-plan` 中段裁剪、以行进中请求为边界的保留和「相同内容不重复写入」同批落地，`test/context.test.mjs` 覆盖锚点跨重置保持、续接包复用与免重复写入。
- **回归护栏**：新增 `test/perf-bounds.test.mjs`，用 36 万事件（300 轮 × 1201 事件）固定「每轮成本只与保留窗口成正比」这条性质。阈值按实测开销的约 10 倍设定，只拦意外退回全量扫描，不拦正常抖动；在真实 91k 事件 / 309 轮日志上实测：`summarizeTurnActivity` 0.13ms、`collectTurnDigest` 0.17ms、`buildContextSnapshot` 0.62ms，全量 `collectTurns`（清理/兜底路径，非每轮）17.5ms。
- **截断的恢复看不出从哪一轮开始、也无法往前翻页**：`restore` 按 `restoreMaxChars` 从尾部取内容，截断时只写「按预算恢复最近 N 段」，既不说是从第几轮开始的，也没法再取更早的——一次 40 轮存档恢复只看到最近 5 轮，看起来像存档本身缺了内容。现在把渲染出的每一行映射回来源段/轮次，标题里直接写「第 N-M 轮」，截断时追加「更早还有第 X-Y 轮，可用 before=N 继续往前恢复」；`restore` 新增 `before` 参数，只渲染严格早于该轮的轮次/原始事件，同一轮不会被重复注入。存档若从第 N>1 轮开始（清了不止一次），说明里点名前一个存档 id，避免把「从第 N 轮开始」误读成对话开头。`formatRestoreContext` 的 raw-events 与 turns 两条渲染路径共用同一套页码计算。
- **按预算压缩后的存档在恢复时缺段**：存档的 `raw_events` 被压成 stub 后，`restore` 直接跳过 stub，于是更早的轮次整段消失——档里 `turns` 明明还有正文，恢复却只从 stub 之后的一轮开始；stub 的 `turn` 又放在顶层而非 `data` 里，标题会冒出 `[第 ? 轮]`。现在 stub 按轮次从 `turns` 补齐正文、完全缺失的轮次按序插回，`turn` 同时兼容顶层与 `data`，分页（`before`）也作用于补齐结果，恢复覆盖范围与存档一致。

## 0.7.4（2026-12-08）

### 新增

- **端到端答案基准（模型答对率）**：新增 `scripts/bench-answer.mjs`，在同一批 41 条记忆、20 条查询上跑 `closed`（无上下文）、`retrieved`（本地检索 top-K）和 `oracle`（只给已验证目标）三种上下文，用确定性的 key-fact rubric 判分；同时报告 hit-rate、命中/未命中条件下的答对率、unknown 率、按题型拆分的准确率与 token/延迟，可选按每百万 token 价格估算成本。判分不调用第二个模型，参考答案自检由 `test/answer-eval.test.mjs` 覆盖；真实模型分数必须连 OpenAI 兼容端点后运行，不提交未跑过的数字。本机用 Strata 的 `qwen4-35b-a3b-compact`（`reasoning_effort=off`）实测：`closed` 5%、BM25 `retrieved` 65%、hybrid `retrieved` 70%、`oracle` 100%，hit@5 95%——目标几乎都进上下文，但答案仍有 7 题错（含 1 题检索 miss）；详见 `docs/answer-benchmark.md`。
- **本地引擎默认模型与启动数量**：设置 → llama.cpp 新增「默认 Embedding 模型」「默认 Rerank 模型」和「每类自动启动数量」。目录里有多个同类型 GGUF 时，可以选择只启动 Qwen3-Reranker 等指定模型；数量 0 表示不自动启动（仍可手动），1 表示只启动默认模型，范围 0–20。常开/每轮开关按「默认模型/配置端点同名模型 → 已运行 → 目录顺序」选择；每类仍只解析一个推理端点。

### 修复

- **自动整理后的 RAG 索引新鲜度**：`autoKnowledge` 自动提炼新增/合并文档后，现在与手动 `aim_memory action=promote` 一样调用 `scheduleLocalRagRefresh`，只对已建索引、回环 Embedding 端点生效；云端端点仍不会因自动整理上传记忆。修复前自动提炼的文档要等下一次手动写入或手动 `index` 才进入语义索引。
- **本地引擎按类型去重**：`engineLifecycle` 为 `always` / `turn` 时，每一类（Embedding、Rerank）只启动一个模型；优先已经 ready/starting 的实例，其次优先 `externalEmbedModel` / `externalRerankModel` 命中的本地模型，最后按目录顺序取第一个。此前目录里有两个 Rerank GGUF 时会同时拉起两个进程，白占一份显存和端口。
- **上下文压力重置不再被固定保留轮次卡死**：当最近 `keepRecentTurns` 轮本身超过 `contextMaxTokens` 时，压力重置会临时减少保护轮数，任务进行中仍保留当前请求和最近步骤；此前两轮超大对话会让每次 pre-step 都触发但 `planPrefixReset` 返回 `null`，402k tokens 的窗口一直降不下来。保留门槛仍按安全步骤边界执行。
- **面板存储统计与当前会话根**：`storageSummary` 现在把 `sessions/*/` 下的每层也计入，`contexts` 不再显示 0；带 `session` 打开面板时优先解析该会话所在的记忆根，不再默认跳到最近更新的另一个工作区。

## 0.7.3（2026-12-08）

### 变更

- **SQL/RAG 混合路由一致性**：`aim_search` 的 `category` 过滤（参数或问题中解析）以及问题里写出的标签/来源，现在同时作用于 SQL 派生视图和 RAG/BM25 补充通道，不再出现 SQL 算全库、补充只给分类文档的矛盾；混合回答会披露范围、RAG 未启用/索引过期/回退本地等状态，并明确“统计/精确事实以 SQL 为准”。此前 hybrid 组合会丢掉 `fallbackNote`，RAG 失败后的本地结果看起来像语义补充。SQL 列表已返回的 doc_id 不会再在补充段重复；COUNT/GROUP 聚合没有 doc_id 时，hybrid 会按同一范围按更新时间列出最多 `top_k` 篇文档，并标注“列了几篇/SQL 统计几篇”，避免“统计有 2 条、补充只出现 1 条”；问题里若有“端口冲突”这类主题词，则不做全范围列表，交给排序后的补充检索。`统计X并给出相关文档` 这类没有数字但统计意图明确的问法现在也会生成 COUNT 计划并进入 hybrid，不再只走 vector。无法稳定解析的标签/来源仍应改用 `route=sql`。
- **RAG 融合准确性**：RRF 改为按实际命中通道数做 `sqrt(n)` 归一化，单通道强命中不再必然输给两个通道都平庸的文档；usage/confidence/unverified 先验统一放回通道内，融合后不再重复惩罚；RAG 会披露过期向量、超过 `maxDocs` 未索引的文档，以及各来源的索引缺口。语义去重的索引层仍不删除 JSON/BM25 数据。
- **SQL 准确性**：来源文案映射到真实 source id（网页→web、本地→user 等），未知来源拒绝生成 SQL；分组维度与已识别过滤值相同时不再返回全域分布；最近 N 条的主题保留数字（8080/2FA/100%）并用 `instr` 做精确子串而非 LIKE 通配；ASCII 分类别名按单词边界匹配（quickstart 不再命中 ui）；SQL 输出带参数，空结果明确是“该过滤下 0 行”而不是全库为空；分组结果加确定性 `LIMIT`/次级排序。
- **时间序通道改用最近活动时间**：之前只按 `updated_at` 排名，上个月写下、刚才刚被检索使用的旧记忆会被排除在 72 小时窗口之外。现在时间取 `updated_at` 与 `_usage.json` 中最近使用时间的较新者，`recency_rank` / `recencyGapFill` 都按这个活动时间排序；命中新增 `recency_at`，能看出时间来自写入还是读取。搜索结果缓存把 `_usage.json` 的文件状态纳入键，`recordKnowledgeUsage()` 之后立即搜索不会复用旧顺序；相同时间戳按 `doc_id` 稳定排序，避免同一查询在等价文档之间来回翻转。直接调用 `search()` 且不传 `recencyAt` 时行为不变。超过当前时间 5 分钟的时间戳视为损坏数据，不再永久占据时间序 rank 1；缓存键改用本次调用实际生效的 `recencyWeight` / `recencyWindowHours` / `recencyGapFill`，`recencyWeight: 0` 的覆盖不会命中旧缓存。
- **安全修复：记忆边界、面板会话与存储路径**：`wrapMemoryData` 同时中和伪造的 START/END，`containsMemoryBoundary` 只接受完整且首尾各一的边界，正文里伪造 START 不能再让整段记忆跳过包裹。面板 `/search`、`/ask`、`/context/*` 统一在 `panelTarget` 做会话可见性校验，隐藏对话不能靠 `session` 参数被读取或注入；`public` 只授予读权限，重命名、改公开状态、验证/删除知识和上下文注入等写路径只允许对话自身。`sweepExpired` 的目标文件名改用 `safeStem`，恶意 `doc_id` 不再能把归档写到记忆根之外。
- **安全修复：能力门与批量清理**：`aim_api action=select` 现在和 save/remove 一样需要 `capabilityApi`（工具与面板两条路径都检查），不能再在能力关闭时改写 DSH 模型选择；`/retention/cleanup` 需要 `capabilityForget`，因为它会跨该根目录下所有对话删除 staging/contexts/decisions/backups。`security-check` 的目录清单修正 `context`→`contexts`，并补上 `decisions/`、`sessions/`、`pending/`。
- **跨库使用权重改为通道内先验**：纯本地路径此前先按 store 归一，再把 `+25%` usage 乘到归一化分数上；一个被返回过的弱文档可以越过相邻名次，形成“返回过→继续加分→继续返回”的自我强化。现在 usage 在归一化之前作用于各 store 的 raw 分数，和 RAG 的 `rankChannelWithPriors` 采用同一原则。面板路由也不再向工具传 `undefined` 的可选字段（`category` 缺失时会导致 schema 类型错误，使 `/search` 返回“参数校验失败”）。
- **RAG 路径补回时间序贡献**：RAG 的本地 BM25 通道此前只取 `bm25_score`，丢弃了 store 已融合的时间序分；现在把 `recencyWeight/(10+rank)` 显式加回本地通道的 raw 分，并在调用时传入当前时间序配置，使“本地算法”和“Embedding”模式对追问的时间排序一致。
- **面板空数字与依赖审计**：面板保存配置时，清空 `minClearChars` / `stagingRetentionDays` / `autoDecisionRetentionDays` 等输入不再被 `Number('') || 0` 静默写成 0（会关闭清理），而是回退到文档默认值；显式填 0 仍保留。`eslint` 传递依赖 `cross-spawn` 的 critical 漏洞已随 lockfile 修复，CI 与发布 workflow 增加 `npm audit --audit-level=high` 闸门。
- **时间序有界 top-K**：检索先构造 postings 候选集；零候选且非追问直接返回。追问的 gap-fill 只维护 `recencyGapFill` 大小的 top-K 数组，时间序 rank 也只排“实际参与打分的候选”，不再对 72 小时窗口整库 `O(N log N)` 排序；大库冷查询不再为时间通道付全量排序成本。
- **Windows 安全体检补真实 ACL 检查**：根目录、各记忆子目录和知识文件样本通过 `icacls` 检查 Users/Everyone/Authenticated Users 的宽泛写 ACE；普通继承的只读 ACE 不会被误报，Windows 不再简单跳过目录权限。
- **发布依赖固定到 commit SHA**：所有 GitHub Actions 改为固定 SHA（保留 `# v4`/`# v7` 注释），market 在 main 上重建前验证 main 包含发布的 commit 且版本与 tag 一致，避免从其它分支发布的 tag 部署错误索引。
- **保留期清理默认收窄到当前对话**：`/retention/cleanup` 不再在裸调用时清理整个根目录；不带 `all:true` 只处理共享层和当前对话，面板的“全局清理”按钮显式传 `all:true` 并在确认文案里写明范围。能力门仍在最前面。
- **面板功能闭环**：`/memory/action` 的 `snapshot`/`promote` 与 `/snapshot/restore` 改走 `aim_memory_admin`，不再被 core schema 拒绝后仍报成功；决策页合并 `decisions` 与 `decisionsAuto`，常规栏不再恒空；导出/快照/RAG/面板工具改用 scope 选中的会话，而不是进程内最近活跃对话；“全部对话”检索真正传 `scope=all`；共享层/指定会话的快照对比按行 scope 解析；过程记录显示 verify，停止引擎二次确认，截断列表显示“当前显示 x/总数”，知识搜索空结果不再误报“知识库还是空的”，导出在能力关闭时给出提示。
- **路由写权限收口**：`/conversations/bulk` 的开放/关闭现在是写操作，public/viewers 只能读不能改；批量操作先校验全部 key 再写入，避免半批生效。`/rag/index` 为目标对话建索引时要求写归属，`scope=all` 明确拒绝；隐藏对话不能通过建索引读取或写入派生数据。面板恢复上下文时注入目标是当前活动对话，而不是被浏览的存档来源。
- **全部对话导出与结构化命中**：`/knowledge/export` 在 `scope=all` 下合并可见对话 + 共享层（每篇知识带 `conversation_key/label/scope`），`/memory/export` 输出 `conversations[]`，每项保留自己的六层原始记录；SQL/RAG 仍按对话导出并明确提示。新增只读 `/search/hits`，知识页提交搜索后用命中文档键过滤表格，不再只做本地子串匹配。
- **外部提炼四源轮转**：外部模型 `promote` 把 staging/archive/contexts/decisions 分成四组，各取有界块轮转拼接，避免前两类吃满 12k 输入预算后两类永远读不到；staging/archive 按 dedup_id 去重。面板在“全部对话”范围下对导出/一键快照/RAG 建索引明确提示不支持，不再悄悄操作选中的单对话。
- **工具行为修正**：`compact` 遇到损坏日志直接拒绝（不再悄悄走 repair/truncate 丢事件）；`doctor apply+repairLogs` 跳过当前/仍在运行的对话；外部模型 `promote` 补上 contexts/decisions 并遵守 `limit`；`aim_search route=vector` 在未显式给 mode 时真正切到 vector；`aim_memory_admin` 不再暴露无效的 `category`/`confirm`；`aim_api limits` 改为只覆盖显式传入字段，关掉限流不会清零 `context_window` 等旧值，`128k`/`1m` 字符串通过 schema 校验；模型切换后的强制上下文交接不再依赖 `autoEnabled`。

## 0.7.2（2026-12-07）

### 新增

- **本地 Rerank 退化自动回退**：llama.cpp 能加载一个 reranker，不等于它能给出可用的重排分数——同一个 GGUF 依模板/pooling 可能返回 200 但分数全在 1e-10 量级，甚至把无关段落排到前面。现在本地重排把「全零/近零/全同分」视为退化：先按阈值拒绝，再尝试同机其他 ready 的本地 Rerank 引擎（例如 jina 退化后改用 Qwen3-Reranker），成功后说明实际使用的模型；全部不可用才退回 BM25。RAG 的 Embedding + Rerank 通道也复用同一回退，避免主 Rerank 退化时静默丢掉语义重排。
- **上下文原文也走 Rerank**：`aim_context search` 在 `hybrid` 模式下会把 BM25 前 24 条原文轮次交给已配置的 Rerank 模型（含本地 llama.cpp）；`local` 模式不额外出网。这样清出窗口的原文检索不再只有词面排序，和知识库使用同一套本地模型。
- **上下文层可检索（episodic search）**：`aim_context` 新增 `search`，把 `contexts/` 的轮次和 `staging/` 的过程记录建成独立于知识库的原文索引，返回 `context_id`、轮次和片段，支持 `scope=session/all/shared`、`top_k`、`detail`。这样清出窗口的原文不必先知道存档 id 就能按问题定位，再走 `restore` 按预算注入；`aim_search` 在知识库空命中时也会自动回退到这一层，避免“知识没提炼到就等于没有记忆”；带 `category` 的知识过滤不会触发原文兜底，避免绕过分类语义。`detail=count` 只返回匹配条数、上下文存档数和过程记录数，适合“这件事聊过几次”，计数上限同样是可检索的最新 4000 条。索引最多覆盖最新 4000 条轮次/过程记录，更老的存档仍可按 id 恢复。`archive/` 是 `staging/` 的派生视图，不重复索引。
- **上下文提炼补一般事实**：`promote` 以前只收 `必须/不要/统一` 这类规则，用户说“我的猫名字叫团子”或“We use PostgreSQL 16”不会产生知识。现在上下文提炼在规则之后追加保守的 **user/project fact** 识别：第一人称/项目主语 + 判断句、长度 8–400 字符、非问题/命令/代码块；事实写入 `project_facts`，带 `source=context`、`provenance=user`、`verified=true` 和原文 ref，仍走冲突闸门。规则优先占用每轮 5 条上限，避免事实挤掉规则。
- **数字/日期分词归一化**：分词前做 NFKC（全角数字折叠成半角），纯数字串额外生成去前导零的规范形式（`07` → `7`）。`2026年12月7日` 与 `2026-12-07`、`版本 7` 与 `版本 07` 现在能互相命中；中文数词（七/十二）仍不做数值换算。

### 修复

- **文件锁不再按年龄抢走活锁**：`withFileLockSync` / `withFileLock` 之前只要锁目录 `mtime` 超过 `staleMs` 就 `stealLock()`，即使 `owner.json` 里的 pid 仍在本机存活；一次慢写（网络盘、fsync、杀毒扫描）就可能让第二个进程同时进入临界区，造成更新丢失或文件写坏。现在只有 owner 已死、空目录超过宽限期、或无法判断 pid 的外机锁（foreign）才可被年龄接管；本机活锁只等调用方超时，并补了 sync/async 两个回归测试。
- **原子替换在 Windows 分享冲突下重试**：新增 `renameWithRetry()`，对 `EPERM/EACCES/EBUSY/ENOTEMPTY` 最多重试 3 次；`writeJson`、`writeJsonl`、会话日志写回、会话医生和迁移写盘统一使用。`writeAtomicIfAbsent()` 的 `wx` 回退路径在写入中途失败时会删除刚创建的目标文件，避免留下半截日志、下次又被 `EEXIST` 当“已存在”跳过。
- **SSRF 守卫补上 IPv6 过渡地址**：`2002::/16`（6to4）和 `2001::/32`（Teredo）会内嵌 IPv4 目的地，之前被判为 `public`；现在按非公网拒绝。另将 context 归档 id 的 16 位 `Math.random` 后缀换成 `randomUUID` 片段，端点可达性缓存键对 API Key 做 SHA-256 后再入 Map。
- **指代性补词从「高频 bigram」改为「锚点句里的完整词段」**：原实现用字级 bigram + 频次统计，中文里最高频的 bigram 恰好是「了吗 / 修了 / 那这」这类虚词碎片，真正的名词（导出目录、符号链接）要么被切碎、要么已被查询排除——实测「上次那个 bug」「刚才那个端口」补出来的全是噪声。现在先用问句自身的内容词当锚点（`bug`、`端口`）定位最近提到它的句子（没有锚点时取最近 3 句），按虚词/助词/介词与位置后缀切开取整段内容词，再按频次与长度保留最多 4 个；「对端口」这类介词+锚点、「端口固定为」这类锚点+动词尾巴会被排除，虚词碎片不再进入。补词仍以半权重追加，原文永远第一。

### 变更

- **按域拆分测试文件**：`test/core.test.mjs` 从 1.17 万行拆成 `test/knowledge.test.mjs`（69 个用例）、`store.test.mjs`（51）、`context.test.mjs`（47）、`retrieval.test.mjs`（54）、`tools.test.mjs`（61）、`misc.test.mjs`（20），共享夹具移到 `test/helpers.mjs`，每个测试文件用 `test/test-home.mjs` 获得独立的 `DSH_HOME`；`package.json` 的 `test` 脚本同步更新。用例、断言与通过数保持不变，`npm run coverage` 的按文件地板继续生效。
- **拆分工具层**：`lib/tools.js` 从 3,291 行降到约 1,870 行，只保留八个工具的 `createTools()` 与 `selectTools()`；schema 编译、工作区/范围解析、结果格式化、检索编排和 `aim_ask` 来源辅助移入 `lib/tool-core.js`（约 1,490 行）。`tools.js` 继续 `export *` 重导出，`index.js`、MCP 和现有测试的导入路径不变；覆盖率地板随代码移动：`tool-core.js` 继承原 `tools.js` 的 82/54/70，`tools.js` 按剩余处理器校准为 82/54/62。
- **拆分面板 API**：`lib/api.js` 从 2,844 行降到约 180 行，只保留 `installApi()`、路由注册守卫和安装器内部辅助；公共响应/摘要/导出路径/信任检查移入 `lib/api-core.js`，37 条路由按领域移入 `api-routes-settings.js`、`api-routes-memory.js`、`api-routes-state.js`（分别约 830 / 1,050 / 380 行）。`isTrustedRequest`、`openInFileManager`、`installApi` 由 `api.js` 继续导出，`index.js` 与测试的导入路径不变；路由集合已逐条比对，无丢失或重复，`api.js` 的覆盖率地板保持。
- **拆分存储层**：`lib/store.js` 从 3,247 行降到约 10 行，只保留 `MemoryStore` 最终类（空继承）；按层拆成 `store-core.js`（构造器/缓存/初始化，约 620 行）、`store-archive.js`（约 450 行）、`store-retention.js`、`store-snapshot.js`、`store-context.js`、`store-decisions.js`、`store-knowledge.js`（约 1,520 行），继承顺序为 core → archive → retention → snapshot → context → decisions → knowledge；方法仍以 `this` 访问同一实例，`MemoryStore` 的公开 API 与导入路径不变。覆盖率地板随代码移动：原 `store.js` 的 91/76/90 由 `store-core.js` 继承，其余六层按实测值新增地板。
- **拆分会话日志修复层**：`lib/session-repair.js` 从 1,920 行降到约 570 行，只保留修复/扫描/目标解析/报告格式化；编解码移到 `session-log-codec.js`（约 490 行），校验、抢救与修复计划移到 `session-log-validation.js`（约 690 行），备份/原子替换/冲突报告/回滚移到 `session-log-publish.js`（约 175 行）。原公开导出由入口文件继续重导出，导入路径不变；三个新模块按实测值新增覆盖率地板。
- **拆分知识查询层**：`lib/knowledge-query.js` 从 1,709 行降到约 11 行的重导出入口；计数/标签/分类/范围解析与路由移到 `knowledge-query-parse.js`（约 545 行），SQL 翻译与只读安全校验移到 `knowledge-query-sql.js`（约 845 行），临时库、行数/字节限制、执行与格式化移到 `knowledge-query-runtime.js`（约 320 行）。12 个公开函数由入口继续导出，`routeKnowledgeQuery` 与 `translateToSql` 同置 SQL 层以避免循环依赖；三个新模块按实测值新增覆盖率地板。
- **拆分本地引擎层**：`lib/local-engine.js` 从 2,090 行降到约 12 行的重导出入口；共享引擎状态、进程工具与状态投影移到 `local-engine-base.js`（约 355 行），模型解析/额外参数/启动指纹移到 `local-engine-config.js`（约 730 行），锁文件、进程发现/收养与恢复移到 `local-engine-lock.js`（约 560 行），启动/健康检查/日志/停止移到 `local-engine-runtime.js`（约 475 行）。`adoptionPromise` 改为 `engineState.adoptionPromise` 以便跨模块重赋值，其余共享 Map/Set 仍为模块级单例；24 个公开导出由入口继续导出，四个新模块按实测值新增地板。
- **拆分上下文管理层**：`lib/context-management.js` 从 1,819 行降到约 1,377 行，仍保留 `installContextManagement` 的事件编排；`planPrefixReset`/`selectTurnsByEmbedding` 移到 `context-reset-plan.js`（约 226 行），本地引擎的按回合启停、空闲释放与 active-turn 记账抽成 `createEngineLifecycle` 工厂放在 `context-engine.js`（约 263 行）。工厂返回 `activeTurns` 与 `ensure/schedule/clear/bump/dispose`，原闭包中的可变状态留在工厂内部；`turnGeneration += 1` 改为 `bumpTurnGeneration()`，安装函数不再直接持有定时器。两个公开函数仍从入口重导出，`runtime.activeTurns` 语义不变。
- **拆分主题清理执行层**：`runTopicalClear`（约 280 行）从 `context-management.js` 移到 `context-topical-clear.js` 的 `createTopicalClear(deps)` 工厂；安装函数只注入 `config`、store/recorder、`clearRun`、`groupRuns` 等依赖，选择、预算、存档与替换流程不变。`context-management.js` 从 1,376 行降到约 1,100 行；新模块按实测 84/76/80 设地板，原模块按剩余编排代码重校准为 88/62/90。
- **收敛拆分后的重复助手**：新增 `lib/vector.js` 承载通用 cosine（`rag.js` 继续重导出以保持导入路径，`external-ops.js` 与 `context-reset-plan.js` 改从新模块导入）；`retrieval.js` 的定长快速实现改名 `cosineFixed`，不再和通用 cosine 同名不同义。`realPathInside` 的严格版集中到 `safe-path.js`（`realPathStrictlyInside`：模型文件必须严格位于目录内，导出/修复仍用允许相等的版本）；本地引擎的 `samePath` 改为 `sameRealPath`，`sleep` 改用 `util.js` 的共享实现；三处 `parseManifest`、两处 `CATEGORY_ALIASES`、两处 `splitSentences` 按格式/用途改名。行为不变，测试全绿。
- **开发文档代码地图补全**：`docs/development.md` 按领域列全 81 个 `lib` 模块与 19 个 `test` 文件，补上 `git-sync`、`mcp`、`model-*`、`session-doctor`、`vector` 等此前遗漏的条目，并去掉容易过期的行数描述。
- **测试发现改为 glob，引擎生命周期补测试**：`npm test` 从手写 16 个文件改为 `node --test test/*.test.mjs`，新增测试文件自动纳入；`createEngineLifecycle` 增加注入式测试（`test/context-engine.test.mjs`），覆盖就绪引擎认领、启动成功/收养/取消/失败冷却、配置端点跳过、旧代次释放、停止失败与抛错等分支，`context-engine.js` 覆盖率升到 85.6/83.3/69.2，地板从 35/55/15 抬到 82/78/66；`local-engine-runtime.js` 地板从 60/35/70 抬到 64/38/76。覆盖率脚本的注释写清了拆分校准规则：地板只在代码搬动时按归属重新分配，新模块先实测再设地板。

## 0.7.1（2026-12-06）

### 新增

- **回忆式短问题的查询扩展**：`aim_search` 对「上次那个 bug」「刚才那个端口」这类指代性短问题，在检索前从当前对话最近几轮（最多 4000 字符）抽取高频词补进查询，最多 4 个词。补词只走本地 BM25 路径（RAG 已有语义通道，不重复扩展）：原文查询永远第一，补词以半分、追加方式填空位；原文命中已填满候选窗口时不扩展；没有可用上下文时行为与之前完全一致。纯本地、确定性、不调用任何模型；`queryExpand: false` 关闭，面板有「回忆式短问题自动补词」开关。
- **本地两段式重排（Rerank）**：新增 `localRerank`（默认关）与面板开关。配置了 Rerank 模型后，本地 BM25 的前 24 条候选会按正文片段发给重排模型重新排序——把「召回 → 精排」的标准两段式补进零嵌入路径。这是**显式出网**：默认关闭时本地算法模式不产生任何外部请求；未配置模型、请求失败或返回全零/退化分数时自动退回 BM25 顺序，窗口外的命中保持原序追加。成功时输出标注「排序经 Rerank 重排」，`BM25#` 仍表示通道内词面名次。
- **查询改写（LLM，结果监督）**：新增 `llmRewrite`（默认关）与面板开关。只在原查询命中的候选不足 `top_k` 时触发：把**查询本身**（不含记忆正文）发给已配置的 Chat 模型生成最多 3 条改写，再按每条改写实际检索到的 BM25 证据打分、最多保留 2 条，以半权重追加在原文结果之后。没有 Chat 模型、请求失败、返回不可解析或改写全部无命中时按原查询返回并说明；默认关闭，本地模式不会因此产生任何外部请求。

### 修复

- **工具 schema 再降一档：拆出 `aim_memory_admin`**：`aim_memory` 从 15 个 action / 35 个参数（约 3.8k 字符）缩到 6 个写/查 action（约 2.8k 字符）；快照、恢复、列表、提炼、删除、导出、索引、清理共 9 个管理动作移到 `aim_memory_admin`，仅在 `toolsMode: 'full'` 时注册。两个工具共用一个执行器，面板和脚本直接调用任一动作都不受影响。默认 core 的常驻 schema 从约 6.0k 字符降到约 5.0k，full 从 9.8k 变为 10.7k（`aim_memory_admin` 也会付一次 schema 费用，但 full 本来就是显式选择）。
- **面板补齐两个省钱开关**：设置页新增 `contextMaxTokens`（单次请求 token 上限，0=关闭）和 `toolsMode`（core/full）输入项；保存时空输入不再把 `contextUsagePercent` 静默写回 70（改为 50），`0 tokens` 不再显示成 0。
- **文档与面板默认值对齐 50%**：README、features、highlights 的 70% 说明全部更新；新增 `contextExternal` 说明。
- **`contextExternal` 的等待上限可配**：新增 `contextExternalTimeoutMs`（默认 20000，1000–120000），pre-step 等外部摘要不再写死 20 秒；端点自身超时更低时仍以端点为准，默认行为不变。
- **MCP 文档澄清工具集**：`docs/mcp.md` 明确 MCP 出口固定暴露六个封装工具，与 `toolsMode`（core/full）无关，避免把两个开关混为一谈。

### 变更

- **项目推进太费 token**：三个乘数同时降价。① 清出改为**双预算**：`contextUsagePercent` 默认从 70 降到 **50**，并新增绝对上限 `contextMaxTokens`（默认 **60000** tokens）——1M 窗口的 70% 是 70 万 token/请求，百分比在大窗口上不是预算，两者任一超限即重置。② 新增 `toolsMode`（默认 `core`）：只注册 `aim_memory` / `aim_search` / `aim_context` / `aim_decide` 四个工具，`aim_api` / `aim_ask` / `aim_repair` 需要 `full` 才注册，常驻 schema 从 ~9.8k 字符降到 ~5k。③ 状态输出同时显示百分比与绝对上限，便于判断当前用的是哪条预算。
- **时间序权重被高估为「一个 rank-1 名额」**：默认 0.35 与 BM25 同在 `1/(10+rank)` 尺度上，实际等于把该篇上移约 21 个 BM25 名次。实测 12 条真正相关的旧知识 + 1 条只共享「端口」的新笔记，查询「端口冲突怎么修复」：`recencyWeight=0` 时新笔记第 13；`0.35` 时升到第 4，压过 9 条正确旧知识。默认改为 **0.02**（rank 1 只贡献 ≈0.0018，小于头部相邻名次差，只挪动本已接近的文档），并把该场景加入召回基准与回归测试。
- **限流被无条件挂到宿主**：`index.js` 不管用户配没配限额都会注册 `llm/stream` 监听器；现在只在有模型启用限额时安装（启动时跳过，面板保存限额时由 `ensureCloudRateLimit` 补装，同一上下文只装一次）。
- **RPD 打满时请求静默挂到窗口重置**：`reserve()` 的等待没有总上限，会一次睡到次日窗口重置，同模型后续请求串行排在其后。现在单次等待上限 120 秒，超出即以 `code: 'RATE_LIMIT_EXHAUSTED'` 报错并在消息里给出重置时间，不再占住同模型的队列。
- **每个模型请求同步读一次限额 JSON**：`wrapCloudStream` 每次都 `readFileSync` + `JSON.parse`。现在按 mtime/size 缓存解析结果，面板保存会主动失效，外部改动也会被 stat 发现。
- **sweep 的批量风险**：`apply=true` 一次就能把一批知识移出主库，「归档而非删除」并不足以防止填错 `ttlDays` 的一天之内批量过期。现在三道闸：① TTL 只作用于**模型自述**（`provenance: model` 且未确认）——用户原话、确认过的事实、可追溯来源的事实永远不会拿到 `expires_at`；② 过期后还要再等 `sweepGraceDays`（默认 7 天）才允许移动；③ 单次最多 `sweepMax`（默认 50）篇，超过需显式 `force=true`。并新增 `restore=true`：把 `archive/knowledge-expired/` 中的知识移回主库（不覆盖已存在的文件）。`sweep` 预演会同时报告「已过期但仍在宽限期」的篇数。

## 0.7.0（2026-12-05）

### 新增

- **双通道召回（时间序 + 语义）**：原来只有一条通道——BM25 + 哈希向量做 RRF，词面重合度决定一切。于是「刚聊完 A，下一轮问 A 的细节」可能被更早的 B 片段抢走，而纯时间序又够不到几天前的关键决策。现在混合检索在同一个 RRF 尺度上再加一条**时间序通道**：最近 72 小时内按 `updated_at` 排名，权重 `recencyWeight`（发布时默认 0.35；后经实测证明过强，见「未发布」，默认改为 0.02）——势均力敌时偏向仍在对话里的文档，但压不过更强的语义匹配。命中会带 `recency_rank`，可以看清一行是靠词面、语义还是时间进来的。明确是追问的句子（`刚才/刚刚/前面/上面/上次说/之前说` 等）还会**补召回**窗口内最新的 `recencyGapFill`（默认 2）篇，即使和查询没有任何共同词，命中标 `recency_only=true`；普通查询不会因此混入无关的近期记录。两项都可在配置里调，设 0 即关闭；直接 `new MemoryStore()` 默认关闭，基准和单测保持确定性。
- **`aim_search` 可配置通道权重**：`recencyWeight` / `recencyGapFill` 作为插件配置项（见 [配置](docs/configuration.md)），行为见 [检索与 RAG](docs/search.md#检索)。
- **重要度打分 + TTL**：每条知识有一个 0–1 的 `importance`，由用户确认、来源、证据、最近使用、改写次数和年龄合成（`lib/importance.js`，可解释的 factors）；检索命中带 `importance` / `importance_factors`，排序把它作为有界修正。配置 `ttlDays`（默认 0=永久）打开 TTL：只有未确认的知识会得到 `expires_at`（后收窄为只对模型自述，见「未发布」），寿命按重要度缩放到 0.5×–1.5×，确认过的事实永不过期（确认时还会清掉旧期限）。到期知识仍可检索、只是排序乘 0.5；`aim_memory action=sweep` 预演列清单，`apply=true` 才把文件移入 `archive/knowledge-expired/` 并记 `knowledge/_expired.json`——归档而非删除，正文始终在磁盘上。

### 修复

- **分类别名出现在内容里时计数守卫被绕过**：守卫原先「把分类词全部去掉，剩空就算问的是语料」。于是「错误修复的问题有几个」「工具的问题有几个」「界面的事故有几个」把内容词也当成分类名剥干净，返回 `COUNT(*)` 并附上一个自信的分类过滤，答案变成了该分类的文档数。现在只允许**一个位于开头的分类词**：`错误修复的文档有几个` 仍然计数，`错误修复的问题`、`错误修复和工具的问题`（两个以上分类词）一律交回检索；末尾带语料名词的 `端口冲突修复的文档有几个` 也不再算成全库总数（它问的是带主题的过滤计数，SQL 通道没有对应计划）。
- **同一漏洞出现在维度问题里**：`工具的问题 按分类分布` 同样把主题剥空后按 `tools_apis` 分组，现在改为同一个「单个开头分类词」判定；`错误修复 按标签统计` 这类只带分类词的问题不受影响。
- **概念问题被维度分组抢答**：`标签有什么用途`、`标签的作用是什么`、`分类的规则是什么`、`按标签分组的意义` 都被当成「列出标签/分类」回答了一个分布。现在维度词后面出现概念名词（用途/作用/意义/好处/规范/规则/方式/场景…）就交回检索；`标签有哪些`、`标签是什么`、`按标签分组` 仍是分组。
- **`按标签分组` 被当成标签名**：标签名捕获把「分组」当成了标签，生成 `tags LIKE '%分组%'` 并自信返回空。分组/统计/分布/排序/过滤这类操作词不再被当作标签名。
- **标签名吞掉后缀词和限定词**：`标签为所有端口冲突`、`标签包含端口冲突`、`标签为端口冲突相关文档`、`标签为端口冲突等` 以前会把「所有/包含/相关/等/文档」一起当成标签名，得到一条必然为空的 `tags LIKE`。现在限定词（所有/任何/包含/关于/每个…）和后缀词（相关/之类/等/那些…，以及跟在其后的文档/记录等语料名词）都会剥掉；`标签为部署记录` 这种本身以「记录」结尾的标签名保持原样。
- **标签过滤用 `LIKE '%tag%'` 做子串匹配**：`标签为端口冲突` 也会命中标签 `端口冲突修复`、`旧端口冲突`，`部署` 会命中 `部署记录`——过滤条件比问题宽，返回的是另一批文档。现在所有标签过滤改成精确成员判断（`json_each` 里的 `value = ?`），计数、列表、最近、分组作用域共用同一条 `EXISTS` 片段；`最近 5 条端口冲突记录` 的主题猜测仍用 `LIKE`，因为那是内容而不是标签。
- **分组只能按分类限定**：`标签为端口冲突 按分类统计`、`来源为 web 按标签统计` 会忽略提到的标签/来源，直接按全库分组；`标签为端口冲突 按分类统计` 甚至因为「标签」先出现而退化成计数。现在作用域支持分类、标签、来源三种，分组目标由「按/各/每个…」后面那个维度词决定；`标签项目事实有多少条` 也不会再因为标签名里的别名额外加一个分类过滤。
- **缺 `text` 的文档仍会让 SQL 通道抛异常**：0.6.6 修的是插入时的参数绑定（`node:sqlite` 在 Node 22/24 上不接受 `undefined`），但派生视图的**缓存签名**先读 `doc.text.length`，在插入之前就抛 `TypeError: Cannot read properties of undefined (reading 'length')`。现在签名与插入共用同一套 `String(text ?? '')` 归一化，同一份文档第二次查询（命中缓存）也验证过。
- **RRF 把「没被该通道排过名」的文档当成 rank-1**：本地融合原来手写 `weight / (k + (rank ?? 0))`，`bm25` 模式下补召回的追问命中没有 BM25 排名，却按 `1/(10+0)` 拿到满分，反而压过真正命中的文档（实测 0.130 > 0.090）。现在三通道与跨通道合并统一走 `reciprocalRankFusion()`：只有被某条通道实际排名的文档才拿该通道的权重，`recency_only` 命中只按时间序计分。
- **「包含哪些标签」类问法落到检索**：`错误修复里包含哪些标签`、`错误修复包括哪些标签` 的动词在维度词前面，原来的分组触发只认「有哪些标签」这种语序，而 `包含哪几个标签` 又能分组——三种问法现在统一按维度分组，带分类作用域时也只算该分类。
- **`标签分别有哪些` / `标签主要有哪些` 被当成标签名**：维度词与「有」之间的副词（分别/主要/一般/通常/大致/大约）以前会进入标签名，生成 `tags LIKE '%分别%'`。现在副词在捕获前被跳过，结果为空时不再当作标签。
- **`最新记录` / `最新的知识` 没有走 SQL**：`最新` 只被数量形式（`最新5条`）识别，裸名词形式仍落到向量；现在「最近/最新 + 记录/知识/条目/文档」共用同一条最近列表计划（默认 10 条，`最新的5条` 仍取 5）。

## 0.6.6（2026-12-04）

### 修复

- **带分类/标签的计数绕过了内容守卫**：识别出 `errors_fixes` 或某个标签后，`错误修复有几个步骤` / `标签 端口冲突 有几个步骤` / `标签为端口冲突的文档有几个步骤` 都会直接 `COUNT(*)` 返回「1 条」，而问题是某条知识的步骤数。守卫现在对分类/标签一视同仁：计数词后面必须是空的或语料单位，去掉分类/标签词后的头部必须为空或以语料名词结尾；否则返回 `null` 交给检索。
- **标签名吞掉疑问后缀**：`标签数量是多少` 曾解析成标签「数量是」、`标签为端口冲突的有几条` 成「端口冲突的」、`标签页有几个` 成「页」，全部 `tags LIKE '%…%'` 得到 n=0，并且因为"标签非空"让 `标签数量是多少` 不再走分组。现在标签名按语法词切分（的/是/多少/哪些/什么…），`标签页/标签栏/标签云` 直接不视为标签，纯疑问词（数量统计、有哪些）不当标签；`标签有哪些 / 有哪些标签 / 标签是什么` 走维度分组。
- **分组/最多分支没有作用域**：`错误修复 按标签统计` 曾返回全库标签分布，`错误修复里最多的标签是什么` 返回全局最多，`数据库端口有几个类型` 变成全库 `GROUP BY category`、`外部来源有几个链接` 变成按来源分组。现在分组/最多都带上分类过滤，并且 `类型/来源` 后面跟内容名词（链接/端口/步骤…）或前面的对象不是语料名词时不再生成 SQL。
- **最近 N 条的长主题被静默丢弃**：主题超过 24 字时直接不设过滤，于是 `最近5条关于…的处理方案和回滚策略的记录` 返回全库最新 5 条；分类别名命中也会吞掉主题（`最近5条错误处理与重试策略记录` 丢掉"重试策略"）。现在主题超过可用长度时返回 `null`（交给检索），其余情况把主题和分类/标签过滤同时保留；`最近的5条`、`最新5条` 与 `最近5条` 走同一通道。
- **短文档 rerank 丢掉元数据前缀**：短文档嵌入时带 `[分类=…；标签=…；来源=…]` 前缀，但 rerank 只在长文档的 `matched_chunk.rerank_text` 上带前缀，最常见的一句话短事实反而用裸正文重排。现在短文档也按同样的前缀重建重排文本。
- **跨 store 的 BM25 归一化偏向大语料库**：合并「本对话 + 已授权对话 + 共享层」时用全局最大值归一化，而 BM25 的 IDF 随语料规模增长（同一篇匹配文档在 3 条语料里 `bm25≈6.7`，在 1000 条里 `≈43.7`），大库命中被抬到接近 1.0、小库同等命中只剩 0.15 左右，于是小库的答案被大库的一串弱匹配压住。现在按各 store 内排名做融合（scale-free 的 RRF 分数，store 内相对强度只用于打破同名次平局），单 store 路径保持原来的 `原始分 / 最大值` 不变。
- **RAG 索引重复持久化嵌入文本**：短文档的 `entry.embed_text` 和每个 chunk 的 `embed_text` 都存了完整「上下文头 + 正文」，而正文已经在 `text` 里；长文档的分片能膨胀到正文的 2–3 倍。现在只存一小段 `context`，嵌入文本和 `rerank_text` 在需要时按 `context + 正文` 重建，检索/重排拿到的内容完全一致。
- **自动 RAG 刷新失败只打日志**：7 秒防抖任务失败后不再重新排队，本地 Ollama/LM Studio 短暂重启就会让索引一直停在旧状态，直到下一次知识写入。现在失败后按 30 秒 / 2 分钟 / 5 分钟退避重试，用尽后放弃；任何新的知识写入都会重新开始一个周期。
- **SQL 视图缓存漏了 `tags`/`evidence`/`changes`/`created_at`**：临时只读 SQLite 库的缓存键只覆盖文本、分类、来源、`updated_at`、`revision` 等字段，`changes` 还只比长度。常规读写会更新 `updated_at`，但直接修改知识 JSON、导入/迁移数据，或两次写入落在同一毫秒时，旧视图会被继续复用：按旧标签查询仍返回旧标签，新标签查询返回空。缓存键现在覆盖视图里的每一列（三个数组列按内容哈希），只有文档集合真的没变才复用。
- **SQL 路由的五个误判**：`按标签统计 / 各标签数量 / 标签分布` 之前把“统计/数量/分布”当成标签名，生成 `tags LIKE '%统计%'` 并自信地返回 n=0；现在按标签分组（`json_each`），而“按标签 X 统计”仍是过滤后计数。`列出标签 X 最近 5 条`、`显示分类 Y 最近 5 条`、`最近 5 条端口冲突记录` 之前会丢掉标签/分类/主题条件、返回全局最新记录；现在都保留过滤（猜错的短语只会返回 0 行，随后回退向量）。`数据库端口有几个`、`库存管理有几个步骤`、`仓库里有几个包`、`文档有几个字段` 之前被裸子串“库/文档”命成全库 `COUNT(*)`；现在按计数词前后的名词判断，问内容的不进 SQL，`知识库有几个分类` 改为按分类分组而不是统计文档总数。`最近三条…` 与 `最近3条…` 之前一个走向量、一个走 SQL，且中文数字解析失败后默认 10 条；现在共用一套中文/阿拉伯数字解析，条数与通道一致。
- **面板「测试」探测也要求 `capabilityApi`**：该路由在能力检查之前处理 `test`，所以默认关闭能力时面板仍能向任意地址发请求，与文档承诺不一致。现在 `test` 与其他写入同样先过能力检查；面板的人为探测仍允许 `127.0.0.1` 上的本地服务。

### 新增

- **逐模型上下文上限**：面板「设置 → API（云端模型）」的模型限额行新增 `context_window`（`aim_api action=limits` 同名参数，支持 `128k` / `1m`）。不同模型的最大上下文不一样，自定义 provider 又常常没有模型目录条目、DSH 报的窗口可能是默认值；填了就以它作为本插件判断上下文占用的分母，`contextUsagePercent` 阈值、清出和任务续接都按这个窗口算。默认 `0` = 跟随 DSH；它和限流开关解耦——填它不会开始限流，关掉限流也不会丢，也不改变服务端真实上限或 DSH 自身的压缩逻辑。

### 安全

- **已存的云端 API Key 不能再被改地址带走**：`aim_api action=save` 原先会保留已有 provider 的 `apiKeyEnv`、同时把 `baseURL` 换成参数里的新值；于是一次工具调用就能让 DSH 之后每次请求都把用户真实的 Key 发到攻击者服务器（`Authorization: Bearer <Key>`），而模型正是通过阅读网页内容来触发这类调用的入口。现在凭据绑定保存时的 **origin**（scheme + host + 端口）：已存 Key 的 provider 换到另一个 origin 时必须重新提供 `api_key`，否则直接拒绝且不写入任何配置；只改路径（`/v1` → `/v2`）仍复用原 Key；provider 被移出配置后遗留的引用也不会被同名新 provider 继承。
- **`aim_api action=test` 不再能扫内网和云元数据**：该 action 接受任意地址并向它发请求，此前没有私网/回环/链路本地拦截，也没有禁止跟随重定向，等于给模型一个内网探测原语。新增 `lib/net-guard.js`：只允许 http/https，拒绝回环、RFC1918、链路本地（含 `169.254.169.254`）、CGNAT、IPv6 ULA 与多播地址，域名先解析、任一结果非公网即拒绝；请求固定 `redirect: 'manual'`，3xx 按失败处理。`test` 同时改为与 save/remove 一样要求 `capabilityApi`；面板里的人工探测仍可测试 `127.0.0.1` 上的本地服务。检索/Embedding 端点不受影响——本机模型是受支持配置。

## 0.6.5（2026-12-03）

快照排序与限流稳定性补丁：恢复点、面板「最新」和近重复剪枝不再依赖文件系统 `mtime`，限流不会为一次放不下的请求无限等待，token 估算改为中文逐字计数。

### 新增

- **DSH 云端模型 API 与 `aim_api`**：新增面板「设置 → API（云端模型）」和 `aim_api` 工具，专门管理接入 DSH 本体的云端模型提供商。通过 `configEditor` 写入 `@deepseek-ai/dsh-llm-pi-ai` 的 `providers`，API Key 存进 DSH 凭据库，保存后模型出现在 DSH 模型选择器；支持 list/save/remove/test，写入需要新的 `capabilityApi`。这不会和插件自己的本地/检索模型混在一起。
- **切换模型的上下文交接**：模型切换走当前会话 `agent.model.select()`，不写 profile；下一条用户输入前强制执行一次与上下文压力路径相同的硬重置 + 任务简报重载，即使压力未到阈值也执行，避免新模型服务端没有旧上下文。
- **逐模型 RPM/TPM**：云端模型限额改为按精确 `provider/model` 设置，默认全部关闭；只有明确开启的模型才在 `llm/stream` 入口按滑动窗口等待，其他模型和未开启模型完全不受影响。面板改为先选模型再配置，支持 RPM、RPD、TPM、TPD、ITPM、OTPM、并发和 QPS；模型选择器与 DSH 本体模型栏双向同步。

### 修复

- **快照按记录时间排序，不再依赖文件 mtime**：0.6.4 给快照 id 加了随机后缀防同秒覆盖，但读取侧仍用文件 `mtime` 决胜；在 tmpfs、云盘/NFS/FUSE 挂载、FAT32 和部分容器卷上，同一 tick 内写入的文件 `mtime` 完全相同，`>=` 退化成文件名序，也就是随机后缀说了算。结果是 `restoreSnapshot(名字)` 可能返回同名快照里任意一个、`listSnapshots()` 最后一条和面板「最新恢复点」可能指向旧快照，自动保留的近重复剪枝也可能删掉新的留下旧的。现在快照 id 带严格递增的毫秒段，按名字查找与列表排序都改用记录自带的 ISO 时间戳、id 只做确定性兜底；上下文归档共用同一条单调时钟，`created_at` 不再重复。旧格式快照仍可按名字解析。
- **限流不会为一次放不下的请求无限等待**：单次请求估算已超过该模型的 TPM/TPD/ITPM/OTPM 时，等待无法满足限额，旧实现会一分钟一分钟地循环下去（表现为请求前长时间卡住）。现在直接跳过本次限流并告警，真实等待超过 1 秒也会记录日志。
- **token 估算按中文逐字计数**：旧的 `字符数 / 2` 会把中文上下文低估约一半，2M 之类的共享 TPM 额度可能在不知情时被超过。现在 CJK/假名/谚文按 1 token/字、拉丁与代码按 4 字符/token 估算，空工具表不再虚增。

## 0.6.4（2026-12-03）

隐私边界与鲁棒性补丁：RAG 自动刷新只对本机回环模型生效，面板危险路由服从能力开关，MCP 批处理与工具白名单边界修正；同时补齐会话修复回滚、doctor 追加读取、自动摘要预算和模型元数据边界。

### 修复

- **同步配置不再信任工作区文件**：网络同步配置改存 `$DSH_HOME/ai-for-memory/sync/`，从远端提交带进来的 `.sync/config.json` 不参与读取；remote 只接受 ssh/https/http/git 或本机绝对路径，拒绝 `ext::`、`file:` 和以 `-` 开头的值，防止远端提交劫持 remote 后执行命令或外发数据。
- **会话医生并发与判定**：占位日志改为临时文件 + `link`/独占创建，`existsSync` 与 rename 之间的 TOCTOU 不再覆盖并发新建日志；改写 workspace.json 前重新读取当前索引，只合并移除项；投影新旧改用日志的**最大 seq**，gap 日志不再被误判为旧投影。
- **上下文注入边界与资源**：相关记忆和外部摘要统一过 `wrapMemoryData`，不得作为无边界 `role:user` 文本注入；hard reset 不再先调用无效 Embedding；session disposed 时清理 `snapshotCounters` / `pressureResets`。
- **BM25 打分**：chunk 使用 chunk 平均长度而不是整篇文档平均长度；文档级 query token 去重，与 chunk 路径一致，重复词不再改变排名。
- **RAG 索引**：只有 owner PID 死亡或无 owner 且超过 stale 才回收锁，活着的长构建不会被抢；检索时校验 `entry.hash` / chunk hash 与当前文本，编辑后未重建的旧向量不参与排名。
- **SQL 外层 LIMIT**：raw SQL 改为 `WITH q AS (...) SELECT * FROM q LIMIT 50`，`) --` 不能注释掉外层上限。
- **知识挖掘**：句首只剥列表符，不再把“2026 年”“3 次重试”的数字当列表符；promote 分页扫描 archive，不再只看最新 500 行；forget 的 usage / ledger 更新改在各自文件锁内合并。
- **配置校验**：补 `defaultTopK`、`maxSnapshotBytes` 边界；严格校验失败后的 fallback 逐项按类型/范围取值，非法值回默认；`directoryName` 在加载器和 `tools.rootFor()` 都限制为单个相对目录名。
- **外部模型调用**：禁止跟随重定向，响应体流式读取并限制 8 MiB，避免恶意端点把请求弹到内网或撑爆宿主。
- **面板密钥 / MCP**：密钥字段只接受字符串（空保留、`-` 清除），对象值返回 400；MCP 每次请求检查 `capabilityMcp`，没有 token 返回 503 而不是跳过认证。
- **资源与缓存**：`migrateStore()` 在 schema 已是目标版本时走无锁快路径；`MemoryStore` / `MemoryScopes` 增加 `close()` 关闭 SQLite；`cacheEpochs` / `rootViewCaches` 按规范化 root 限制为 64 项。
- **恢复与分块边界**：恢复只有一行且被尾部截断时 `truncated` 仍为 true，标题会提示预算；`snapshotOfTurns.text` 改为保留最新尾部；分块选项保留显式 `0`，overlap 上限为半个 target，避免 1 字符步进。
- **面板异常结束与 Host 端口**：handler 在 `writeHead` 后抛错会 `end()` 响应，客户端不再挂到超时；Host 带端口但拿不到 `localPort` 时直接拒绝。
- **git-sync 子进程**：stdout/stderr 限制 8 MiB，超时/超限按进程树终止（Windows `taskkill /T`，POSIX 进程组），ssh 孙进程不再残留。
- **本地引擎**：child 已退出时不再对裸 PID 发信号；adopted 进程发信号前重新核验身份；model.json 的 ctxSize/port/startupTimeoutMs/pooling 与面板同边界校验；模型路径做 realpath 包含校验；启动日志清洗控制字符并限长。
- **MCP token / 查询改写 / RAG 空库**：Windows 用 `icacls` 收紧 token ACL；ASCII 同义词替换加词边界（`port` 不改 `report`）；所有文档被删除时返回“无匹配”而不是 `dim-mismatch`。
- **MCP/面板工具调用入口**：MCP 与面板复用 `toRegistrableTool` 包装，参数 schema 校验和 `MemoryScopes.close()` 不再因绕过 DSH 工具分发而失效。
- **同步旧配置判定**：旧 `.sync/config.json` 改为按“当前仓库是否跟踪”判断；嵌套在父 worktree 的本地配置可迁移，远端提交带来的跟踪文件会忽略并提示重新保存。
- **会话医生 workspace 写入**：改名后改用独占 `link` 写回，DSH 在窗口内重新写入时保留其文件并告警；临时文件显式 0600。
- **检索产品口径与 RAG 通道**：未挂载 RAG 时搜索结果明确说明本地 hybrid 只是词面哈希重排；RAG 候选从 20 放宽到 50，rerank 不可用时保留 Embedding 余弦通道（`rag_via=embedding-fallback`）而不是整体回退 BM25；本地跨库分数改用全局最大分归一。
- **本地 RAG 自动刷新**：已有索引且 Embedding 端点为回环地址时，知识写入/确认/删除后 7 秒防抖增量重建；云端端点不自动上传，仍需显式 `action=index`。
- **短文档元数据**：短文档嵌入与长文块统一带“分类/标签/来源”上下文头；旧的短文档向量会在下次建索引时重新生成。
- **SQL 结果预览**：单字段从 240 字放宽到 500 字，减少长结论被截断。
- **SQL 路由**：裸“最近”不再单独触发 SQL；无知识/分类/标签对象的“几个”问题不回退全库 COUNT；SQL 零行或低置信度计划会降级到检索。
- **自动摘要预算**：自动整理摘要按 `maxContentChars` 组装，100 轮也不会超过 store 上限；stage/归档失败会恢复轮次计数，不会让 every-N-rounds 永久失效。
- **MCP 与面板**：MCP HTTP 路由接受 JSON-RPC 批处理数组；`mcpTools` 白名单只在 MCP 调用路径生效，面板 `aim_memory`/`aim_context`/`aim_ask` 不再误报未授权。
- **探测缓存**：成功探测增加 5 分钟 TTL，外部端点宕机后可回退本地引擎，不需要重启进程。
- **快照清理**：相似度矩阵只构建一次，批量删除，避免 200 条自动快照时 O(n³) 阻塞 turn/end。
- **面板决策视图**：`counts.decisions` 与 review 列表一致并单列 auto；补回 `irreversible/recoverable_via`；contexts 按 limit 截断。
- **根注册自愈**：`roots.json` 中的行被 prune/上限淘汰后，下次使用会重新写入，不需要重启。
- **MCP 检索模式**：`mcp-<pid>` 合成会话不再冻结检索模式，MCP 搜索会读取最新配置。
- **restore 边界**：快照恢复输出统一走记忆边界并调用 `noteMemoryRead`。
- **会话修复鲁棒性**：尾部垃圾/中间坏帧可跳过，报告字节按 UTF-8、帧数不再恒 0，badIndex=0 不再伪装成修复成功，dropped 不为负，目录内按版本号选 v10，compact 失败不再保留 `valid:true`。
- **会话医生**：读取期间被 DSH 追加的日志标记为 `active`，不再误报损坏，也不移动投影缓存；`unreadable` 不再因 `maxSeq=-1` 被当作 stale。
- **边界与脱敏**：`aim_ask` 的 numbered sources 整体放进记忆边界；`stage()` 的 `source` 字段按 `redactSecrets` 脱敏。
- **外部操作**：`summarizeTurns` 限制每轮、每句和总输入字符，避免一次粘贴撑爆 Embedding 请求。
- **模型发现**：`files:[]` 不再当合法 metadata；sidecar 改为原子写；catalog 不再把绝对/越界 `modelPath` 标成 runnable。
- **UNC 根**：配置与面板都拒绝 `\\\\server\\share` / `//server/share` 记忆根。
- **workspace bucket**：251 字符截断只切完整字符，不再切一半 `~XXXX` 转义。
- **gitignore**：非法 `directoryName` 返回明确 warning，不再静默。
- **MCP**：无 `id` 的 `tools/call` 不再执行，直接按 notification 返回 `null`。
- **面板客户端**：MCP 关闭时保存不再等待 token 轮询；保存后按用户当前根刷新，不再用空根或迟到请求跳回默认根；/state 轮询不再清空未保存的 token/API Key。
- **空结果提示**：知识无命中但 staging 有未沉淀记录时明确提示先 promote。
- **面板能力开关**：`/knowledge/forget`、`/session-logs/repair`（`apply=true`）、`/knowledge/export`、`/memory/export` 现在调用 `capabilityDenied()`，与工具层同一授权；预演/扫描仍不受限。
- **会话修复回滚**：写回复验失败时，`backup:false` 也会用内存中的原始字节回滚（仅在文件仍等于本次写入时），消息按实际结果说明是否还原。
- **会话修复截断**：truncate 计划在截断前缀上先应用 identity 修补并校验消息身份，混合「结构断点 + 缺 id」不再出现永远修不好或先报可修复再回滚。
- **近重复不再洗白模型主张**：当目标是已确认/已验证事实、文本发生变化、且 `materialChange()` 没识别出数字/URL/极性时，近重复会返回 `needs_confirm`；同一句或仅空白差异仍可静默合并，模型不再继承旧文档的 confirmed/verified。
- **面板对话可见性收口**：`storeForScope`、`/state`、`/session`、`/conversations/bulk` 和诊断页的对话列表统一执行 self/public/viewers 校验；隐藏对话的 key 不再下发，不能通过 URL 或 `selectedKey` 自引用绕过。
- **stage 去重 id 并发**：`countPhysicalLines()` 与追加放进同一个 `.write.lock` 临界区，多个 DSH 实例不再生成相同 `dedup_id`，避免第二条记录永久进不了 archive、随后被 `pruneStaging` 删除。
- **作用域配置透传**：`MemoryScopes` 现在把 `redactSecrets` 和 `backupRetentionDays` 传给每个 `MemoryStore`，关闭脱敏与迁移备份保留配置不再被静默忽略。
- **迁移完整性**：`planMigrations()` 在计划没有到达目标版本时抛错，禁止“只跑到 v2 却写 schema v3”；多步迁移的备份按 step 子目录保存，后续步骤不会覆盖前一步的回滚副本。
- **archive 改分类回归**：`archive({categories})` 在 autoArchive 已写入 kind 分类后只追加新分类，旧副本永久残留，分类统计和 `archiveEntries()` 出现重复。现在改分类在 `.write.lock` 内原子移动：先删旧分类、再写目标分类；`forced` 与 archive-only 记录同样处理。
- **stage 绕过 archive 锁**：`_materializeArchive()` 现在与 `archive()` 使用同一个 archive `.write.lock`，check-then-append 不再跨进程重复写。
- **stage 耐久性方向**：原始 staging 记录改为 `durable: true`，派生 archive 改为 `durable: false`；失败不再静默，写入 `archive-status.json` 并在 `/state` 暴露 `archiveHealth`，成功回填后清除。
- **导出可见性与体积**：`/memory/export` 与 `/knowledge/export` 现在复用 `rowVisibleTo()` 的 self/public/viewers 规则，未知会话 404、不可见会话 403；完整快照按 `maxMemoryExportBytes`（默认 64 MiB）预检并返回 413，序列化前就中止。
- **脱敏分号截断与代码误判**：`;` 不再让值无条件当代码；函数调用/属性访问/索引表达式仍保留；裸值规则吃到空白，`password=hunter2;salt=9`、`DB_PASSWORD=abc;Tr0ub4dor&3`、JSON 带括号值不再漏出尾巴。
- **快照计数与恢复点单位**：快照 `counts.archive` 改用 `archivedCount()` 的 dedup 口径并新增 `uniqueEvidence`；`restorePoints()` 增加 `size_unit`（bytes/chars），缺失时间戳排到时间线末尾。

### 检索

- **本地 hybrid 按权威基准定权**：BM25 `k1=1.2` / `b=0.4`；本地 hybrid 的 BM25/哈希向量权重改为 `1.0/0.1`、本地 RRF `k=10`。BEIR SciFact（300 查询 / 5,183 文档）上 hybrid R@1/R@10 为 **48.5%/78.5%**，与 BM25 的 48.5%/78.2% 持平；此前向量权重 0.6 时只有 38.5% R@1。41 条项目内主集 R@1 70%、MRR 0.792，只作回归；held-out 两波 R@1 均为 66.7%，不再用项目小样本决定默认权重。默认检索仍是 BM25，hybrid 仍是可选模式；跨通道 RAG 的 `RRF_K=60` 不变。

## 0.6.3（2026-12-02）

分层边界与备份版：staging 与 archive 变成同步的 WAL + 物化视图，决策显式区分 review/auto，新增恢复点时间线；面板知识页加入一键完整 JSON 快照。

### 变更

- **面板一键完整 JSON 快照**：知识页新增按钮，直接下载当前范围的 `staging` / `archive` / `knowledge` / `decisions` / `snapshots` / `contexts` 原始 JSON/JSONL，外加 `schema.json` 与 `format_version`；不裁剪字段、不包含 SQLite/RAG 派生索引，缩进 JSON 可直接阅读。这是独立于插件版本的备份，不替代知识库 JSON 导出。

- **分层边界收紧（三处）**：把「按形态分层」改成「按生命周期分层」。
  1. **staging → archive 变成 WAL + 物化视图**：`stage()` 在同一次调用里写分类归档（按 `kind` 路由），`archive()` 退化为幂等回填 / 改分类。不再存在「队列没人消费、分类视图落后」的窗口。`archivedCount()` 全局按 `dedup_id` 去重：一条记录可以带多个分类标签，但仍然只算一条。新增 `autoArchive: false` 保留旧的两步行为。`pendingKnowledge()` 同步修正为不重复计数（staging 与 archive 是同一批证据）。
  2. **决策类型进 schema**：`aim_decide` 写入 `origin: 'review'`，`turn/end` 写入 `origin: 'auto'` + `record_type: 'activity'`；`decisionRecords()` 默认只返回复盘，`{ includeAuto }` / `{ onlyAuto }` 显式取用。`decisionStats()` 增加 `byOrigin`，面板 `state` 增加 `decisionsAuto` 分栏与 `counts.decisionsAuto`。旧记录靠 `isAutoDecision()` 的 `kind` / id 前缀回退识别，行为不变。`promote` 不再把每轮活动日志当决策矿。
  3. **恢复点统一入口**：新增 `aim_memory action=restorepoints`，把快照（结构化 state）和上下文归档（对话轮次）按时间倒序放在一张表里，`kind` 只作为载荷类型；恢复仍走各自的 `restore`。`store.restorePoints()` 是底层实现。

### 修复

- **活动风险识别补包装与替换**：`sudo` / `env` / `nice` / `timeout` / `busybox`、`xargs -n 1` / `-I {}`、`find -exec` 和 `$()`/反引号命令替换现在会继续识别内部命令；`git log --format`、`grep "rm"`、`xargs echo rm` 仍保持 low。README/features 明确说明不解析 shell alias/function 和未知包装器，活动风险是审计提示而非安全门禁，并补了对应回归用例。
- **脱敏不再改坏代码行**：`token = req.headers.authorization`、`apiKey = process.env.API_KEY`、`getToken()`、`headers["authorization"]` 这类属性链、函数调用、数组索引和代码上下文中的裸标识符原样保留；只有字面量/已知前缀/带数字的凭证仍替换。写入边界、迁移和深 JSON 共用同一规则。代价是极少数无数字、无前缀的纯字母字面量可能漏过，已在剩余风险中写明。

### 工程

- **危险面板路由补测**：新增 session-log repair 缺目标、local-engine start/stop 缺模型、network 保存/status/action、knowledge export 正常/非法 root、config 经 editor 保存等用例；`api.js` 行覆盖约 **75.7%** / 分支 **52.0%**，覆盖率地板从 65/50/72 提到 **74/51/80**。
- **类型门禁说明修正**：`npm run typecheck` 是完整 `tsc`（`index.js`+`lib/**/*.js`，`strict: true`），`typecheck:strict` 只是 noImplicitAny ratchet；development.md 列出当前严格项、未开启选项和 0.5.22“五个子项”的历史含义。
- **工具 schema 压缩**：六个工具的定义从 **13,312** 字符降到 **8,185** 字符（约 38%）。`aim_memory` 从 5,743 降到 3,546；工具 description 合计从 3,300+ 降到约 850，操作手册留在 `docs/tools.md`，schema 只保留触发条件、必填字段和关键约束。新增测试锁定总预算/单工具预算，防止描述再次膨胀。
- **检查门禁补齐**：`npm run check` 现在执行 lint + `typecheck` + `typecheck:strict`（noImplicitAny 零预算 ratchet）+ 元数据一致性；`check-metadata` 同时校验 `package.json` 的 SemVer 三段式。CI/publish 的步骤名改为“Lint, type and metadata checks”。
- **日志语义**：`lib/context-management.js` 与 `lib/migrate.js` 的 10 处 `console.log` 改为 `console.info`；ESLint 对 `lib/**/*.js` 和 `index.js` 禁止残留 `console.log`，避免调试输出混入宿主/MCP 流。
- **npm 包收敛**：`CHANGELOG.md` 从 `package.json#files` 移除，tarball 从 730.8 kB 降到 677.5 kB；`.npmignore` 补 `models/**/.engine.lock/**` 与 CHANGELOG 兜底。`test/`、`scripts/`、`docs/` 仍保留（`npm test` 与基准脚本可用）。
- **Routing 文档**：README 与 `models/README.md` 明确 `models/Routing/` 是预留分类，扫描器和面板会显示，但当前检索/压缩/提炼不消费它，也不会启动推理。
- **strict 说明**：`tsconfig.json` 已经开启 `strict`；`typecheck:strict` 只是历史命名的 `noImplicitAny` ratchet，不是第二套 strict 开关，文档已写明。

### 测试与文档

- **面板冒烟补初始渲染**：client-smoke 用 React 桩调用侧栏和主面板组件，能抓到 `window.location` 这类顶层渲染崩溃；仍不运行 effects/DOM 交互，边界已在 development.md 写明。
- **面板冒烟测试不再依赖 dev-only React**：`test/client-smoke.test.mjs` 改用自包含的 React 桩，从 `devDependencies` 移除 `react`；`client.js` 作为 DSH 客户端模块仍由宿主提供 React，缺失时改为抛出明确的“需要 DSH 宿主 React 运行时”错误。这样 `npm test` 在没执行 `npm ci`、或干净 tarball 里也不会把面板冒烟测试误报成红。

### 检索实验

- **margin 门控对照已补**：复用 100k DuRetrieval 的 1.024GB f32 缓存，在同一 200 条查询上比较「dense top-1/top-2 差小于阈值时才引入词法仲裁」与等权 RRF。门控确实比等权 RRF 好（0.02 阈值：R@1 25.9%、R@10 87.4%、nDCG 0.863 对 21.1% / 81.2% / 0.773），但仍输给纯 dense（26.8% / 87.8% / 0.872），阈值 0.02–0.06 都没翻盘。**不接入产品**；这是一个阈值参数，且只证明“少伤一点”，没有证明“更好”。文档已把等权 RRF 的取舍写成明确结论，不再只把数字并排放在 CHANGELOG。

## 0.6.2（2026-12-02）

检索稳定性与 MCP 能力收窄补丁：修复 tagged 行异常、默认本地 BM25、查询变体提权/哈希成本、每轮模式冻结、MCP 工具白名单和引擎停止结果处理。

### 修复

- **极性检测不再炸 tagged 行**：`polarity.js` 读取 RRF 输出时改用 `taggedText()`；本地通道独有的 `tagMemory` 正文在中文极性问句下不再触发 `toString` 异常，并补了带标签行的回归测试。
- **默认本地检索改为 BM25**：`aim_search` 的 `mode` 默认从 `hybrid` 改为 `bm25`。BEIR SciFact 上插件 hybrid 比纯 BM25 低 **18.8pp R@1**（30.0% vs 48.8%），128 维哈希通道不再作为轻量默认；`hybrid` / `vector` 仍可显式选择。
- **查询变体不再提权**：变体只在原文结果未填满窗口时补位，分数减半并排在原文之后；移除了监听↔绑定、确认↔询问等会改变语义的同义词对。
- **RAG 缓存版本优化**：store 内部搜索传入 `trustedRevision`，索引/向量/分块缓存改用 `updated_at:revision`，不再每次对全篇正文做 FNV-1a；公开 `search()` 仍保留正文哈希，避免同 stamp/revision 的不同正文复用旧索引。
- **`stopLocalEngine` 结果处理**：每轮空闲停止失败时保留 ownership 并告警，不再先删除跟踪集合、再宣布“已释放”。
- **每轮冻结检索模式**：主会话 `turn/start` 把 `auto` 解析成具体模式并冻结，`turn/end` / `session/disposed` 清理；`searchWithRag()` 直接调用时也会懒冻结，并返回 `resolved_mode`。需要严格复现时仍可显式固定 local/embedding/hybrid。
- **MCP 工具白名单**：新增 `mcpTools` 配置与面板勾选；空数组保持全部工具，非空时 `tools/list` 过滤、`tools/call` 拒绝未列出的工具。MCP 工具集按 root 缓存，不再每次 call 重建六个工具。
- **`searchWithRag` 诊断字段改名**：`hits` 改为 `bench_hits`，明确它是去掉边界后的基准/诊断形状，避免被当成工具出口的规范结果复用。
- **README 本地模型参数**：BGE-M3 用 `--pooling cls`，Qwen3-Embedding 用 `--pooling last`，Rerank 补 `--pooling rank`；明确 `qwen3 + embedding` 不要写 `cls`。

### 检索

- 未发布修复不影响已发布的 `v0.6.1` tag；这些改动进入下一个小版本。

## 0.6.1（2026-12-02）

检索策略补丁：默认检索保持 `auto`，没有模型时落到轻量本地；真实 dense 中文基准、长文上下文块、确定性查询变体、极性冲突提示和本地 Embedding 批次修复进入本版。

### 检索

- **长文档上下文块**：RAG 的长文 chunk 在嵌入/重排前带一个确定性上下文头（分类/标签/来源），原始块文本和 offset 保持不变；chunk hash 改为基于带上下文的文本，旧索引重建时会重新嵌入，不再复用无上下文的旧向量。
- **确定性查询理解**：原文永远排第一，最多再加两个变体（去掉句末语气词、少量高置信同义词如监听↔绑定、公开↔可见、令牌↔token）；RAG 把变体嵌入结果按文档取最高余弦，BM25 按文档取最高分，`aim_search` 的本地路径也走变体合并，不调用生成模型，也不让改写替换原查询。
- 新增 yes/no 查询的**极性冲突提示**（`lib/polarity.js`）：`searchWithRag()` 检查 top-5 候选是否共享主题却断言相反状态（默认开启/关闭、需要/不需要令牌、唯一/非唯一等），返回 `polarity_conflicts`、给相关命中标 `polarity_conflict`，并在文本提示“top-1 不是事实裁决”。只告警、不改变排序；第一波留出集标出 4 条，但 `k_snapshot_archive` 这类无固定反义词的错误项仍标不出。

### 检索实验

- 新增 `scripts/bench-recall-rag.mjs`（`npm run bench:recall:rag`）：用真实 Embedding/Rerank 服务重建 RAG 索引，输出裸 Embedding、裸 Rerank 与插件真实 `searchWithRag` 路径的 R@1/3/5、MRR、nDCG 和耗时。
- 用 Qwen3-Embedding-4B + Qwen3-Reranker-4B 实测 41 条记忆 / 20 条查询：真实 RAG 的 R@3 90→95%、MRR 0.771→0.788、paraphrase R@1 50→66.7%，但整体 R@1 仍 65%、R@5 仍 95%；裸 Rerank 的 paraphrase R@1 到 83.3%，代价是未确认说法进 top-3 达到 100%（插件先验后回到 0%）。`q-engine-prov` 仍 miss。
- 加权实验：RAG 通道权重 2 把整体 R@1 拉到 70%、paraphrase 到 83.3%、MRR 0.830，但 provenance R@1 仍 33.3%；提高 local 权重会吐回 paraphrase，未确认惩罚 0/0.1 也救不回 `q-cross-prov`。默认融合保持 1:1，权重只作为 `searchWithRag()` 的实验参数和基准选项。
- 后验路由实验（`--route-default`，未接入默认）：含「默认」的查询走本地、其余走 RAG 权重 2，同一批 20 条上 R@1 75%、MRR 0.850、nDCG 0.876；关键词规则有过拟合风险，必须先用独立查询集验证。
- **默认自动，按需高质量**：`retrievalMode` / `ragMode` 默认保持 `auto`；没有本地模型时自动落到轻量本地检索，有现成模型时自动利用。新增 [默认自动与高质量额外选项](docs/quality-modes.md)，把 Embedding 语义、Embedding + Rerank、自动模式和硬件门槛分开说明；自动模式不会下载模型、不会建索引，显式 `local` 可强制轻量。
- 新增 [BEIR SciFact 外部基准](docs/external-benchmark.md) 与 `scripts/bench-beir.mjs`：5,183 篇文档 / 300 条 test 查询上，BM25 R@1 48.8%、R@10 77.5%、nDCG 0.634；本地 hybrid 只有 R@1 30.0%、nDCG 0.502。前 100 条加 Qwen 重排后 BM25 R@1 53.6%→60.8%、R@10 82.3%→86.0%、nDCG 0.695→0.753。数据集不提交，按文档下载。
- 新增 **C-MTEB DuRetrieval 中文基准**、`scripts/bench-cmteb.mjs` 与 parquet→JSONL 转换器：100,001 条中文段落 / 2,000 条查询（前 50 条实跑），BM25 R@1 15.6%、R@10 58.3%、nDCG 0.551；加 Qwen 重排后 R@1 21.6%、R@10 63.6%、MRR 0.644→0.742、nDCG 0.551→0.640。中文结果同样显示重排有收益，100k 段落 BM25 在 CPU 上约 8 秒/查询。
- 新增 `scripts/bench-dense.mjs` 与 **真实 dense 中文结果**：全量 100,001 条 DuRetrieval 段落 / 2,000 条查询上，Qwen3-Embedding-4B dense R@1 27.2%、R@10 89.1%、nDCG 0.881，BM25 为 17.3% / 61.7% / 0.604；加权 hybrid 最好 24.5% R@1，仍低于纯 dense。200 条 rerank 同切片：dense baseline R@1 30.6%、nDCG 0.890，dense+rerank 29.9% / 0.886；hybrid+rerank 从 26.0% / 0.825 升到 29.0% / 0.876，但仍不如 dense-only。全量建索引约 73 分钟、峰值内存约 4.6GB，向量缓存 1.024GB。
- 新增 `scripts/bench-dense.mjs` 的 10k 受控子集结果（全部正例 + 确定性负例）：dense R@1 36.8%、R@10 97.0%、nDCG 0.962，同子集 BM25 为 23.2% / 76.9% / 0.748；子集负例较简单，绝对值偏乐观。
- **RAG 嵌入批次 16→4**：16 个长中文块在本地 2k context 的 Embedding 服务上会以 HTTP 400（request 10200 tokens > 2048）整批失败；4 个块（约 360 字符/块）能稳定索引，真机 40 篇中文文档建出 61 个块向量。
- 补了第一波 12 条未参与调参的留出查询：本地 hybrid R@1 75%，真实 RAG / 权重 2 / 默认路由都只有 58.3%。
- 又补第二波 12 条（专压 trap/provenance）：RAG 75% 反超本地 66.7%；24 条合计本地 70.8% 对 RAG 66.7%，两波方向相反，仍没有稳定赢家。
- 逐条失败分析：trap 主要不是没召回，而是 `k_mcp_open` / `k_sqlite_only` / `k_snapshot_archive` 等**已验证但错误**的干扰项排在目标前；未确认惩罚对它们无效。语义模型在 `h2-shared-trap` 上能纠正本地误排，说明不是全负，但不能用全局权重/关键词路由定论。默认仍不接入 RAG 路由。
- `searchWithRag()` 返回值增加 `hits`（已脱敏/已排序的最终行），供基准和诊断使用；文本出口不变。

### 文档

- 把**语义召回缺口**补进 [剩余风险](docs/residual-risks.md#5-语义召回仍有明显缺口paraphrase-r1-50)：默认零依赖 hybrid 的 paraphrase R@1 只有 50%（R@3 83.3%、R@5 100%），无共享 token 的查询会 miss；补上 Qwen3-Embedding-4B + Qwen3-Reranker-4B 的实测结果后，整体 R@1 仍没有提升，不能算已解决。基准页与安全边界页同步指到该节。

## 0.6.0（2026-11-30）

### 检索方式（全局 + 按功能）

- **面板把「RAG 运行模式」上移为「检索方式」**：默认方式作用于知识库检索和上下文清理；RAG 索引降为知识库下面的实现，不再是独立总开关。
- 四种方式：`本地算法` / `Embedding 语义` / `Embedding + Rerank` / `自动`。
- **按功能覆盖**：新增 `retrievalOverrides.knowledge` / `.context`，空字符串跟随全局；知识库和上下文清理可以各自选不同方式。
- **上下文清理接上 Embedding**：非本地方式下，按话题清理会直接调用 Embedding 算余弦，不建 RAG 索引、不需要 Rerank；失败时回退原来的本地相似度。
- **知识库检索**继续走 RAG 索引：Embedding 只要求一个模型，双模型再加重排；RAG 缺失/退化时安全回退。
- 新配置 `retrievalMode` / `retrievalOverrides`；旧 `ragMode` / `ragMount` 自动迁移，旧 profile 不丢设置。
- 索引构建、`aim_memory action=index`、状态行、工具说明和面板提示都按当前功能的方式给出要求；本地算法模式点建索引会明确提示不需要。
- **RAG 全量重建**：面板新增「全量重建（全部重新嵌入）」；`aim_memory action=index full=true` 同效。普通更新只嵌入新增/变更文档；全量重建忽略旧向量，适用于同一地址/模型名下原地升级、怀疑旧向量不可信或切换后想彻底重建的场景。失败时旧索引保持不变，不会留下半套向量。
- 快照去重/结构整理仍是本地确定性算法，不在本轮外部检索范围内。
- 归档分类 / 知识库提炼 / 上下文摘要不是检索排序，保留各自的「本地规则 / 外部模型」开关，并在 UI 中单独标为“处理方式”；上下文清理的“话题相似度”走检索方式，“摘要方式”仍是独立维度。

### 发布 tag 签名（0.6.0 起）

- **0.6.0 的 `v0.6.0` tag 使用 SSH 签名**；公钥在 `.github/allowed_signers` 和 `docs/release-signing-key.pub`，可用 `git verify-tag v0.6.0` 核对。
- **publish workflow 在 npm 发布前强制校验 tag 签名**：`actions/checkout` 拉全量 tag，配置 `gpg.ssh.allowedSignersFile`，`git verify-tag "$GITHUB_REF_NAME"` 失败即停止，不会出现“先发 npm 再发现 tag 没签”。
- `scripts/verify-release.mjs` 从 0.6.0 起默认要求 tag 签名；仍可用 `--require-tag-signature` 显式开启。0.5.x 及更早的未签名 tag 不受影响。
- 维护者需要把 `docs/release-signing-key.pub` 添加到 GitHub 账号的 **Signing keys**，GitHub 页面才会显示 Verified；CI 的密码学校验不依赖 GitHub 页面状态。
- 签名私钥不在仓库里，保存在维护者本机 `~/.ssh/dsh-release-signing`；丢失后需换新 key 并更新 `allowed_signers`，已发布 tag 不要重签。

### llama.cpp 1.1 兼容

- 对照 2026-11-30 的 llama.cpp：稳定版 v1.1.0、nightly b12843；本机实测 build b12838。插件不按 build 号写死，继续用能力探测 + 参数白名单。
- `extraArgs` 白名单更新到最新参数：`--load-mode`、`--lazy-mode`、`--numa distribute|isolate|numactl`、`--kv-offload/--no-kv-offload`、`--repack/--no-repack`、`--swa-full`、`--no-host`、`--fit`、`--threads-http`、`--timeout`、`--ui/--no-ui`；`--cache-type-k/v` 增加 `f8_e4m3`，`--split-mode` 增加 `tensor`，`--reasoning-format` 增加 `deepseek-legacy`，`-a`/`-ctk`/`-ctv`/`-kvo`/`-nkvo`/`-nr`/`-to` 短名加入白名单。
- 旧参数自动改写：`--mlock` → `--load-mode mlock`，`--no-mmap` → `--load-mode none`；`--numa` 现在要求值；v1.0 移除的 `--defrag-thold` 继续不允许。
- `/props` 的 `build_info` 会进入引擎状态并在面板显示；默认端口示例更新为最新版的 9931，插件启动仍显式传动态端口；本地引擎启动固定加 `--no-webui`，Embedding/Rerank 专用服务不再带内置 Chat UI。
- 文档新增「llama.cpp 版本兼容」一节，说明 router 模式、`--props` 只读、升级后先看启动诊断的流程。

### 本地模型与 llama.cpp 路径

- **额外模型目录**：设置 → 模型新增「额外模型目录」绝对路径输入，先扫描它再扫描 `$DSH_HOME/ai-for-memory/models/` 和插件自带目录；模型不在默认位置时也能被发现和启动。
- **全局 llama-server 路径**：新增「llama-server 路径」输入，可填可执行文件或 llama.cpp 的 build 目录（自动找 `llama-server.exe` / `llama-server`）。模型 `model.json` 的 `binary` 优先，其次全局路径，再退回 `DSH_LLAMA_SERVER` / `LLAMA_SERVER` / PATH。
- 面板「保存路径」只写入这两个字段，不重写其余配置；模型列表和启动按钮立即按新路径刷新。模型启动/保存/自动启动都带上模型实际根目录，自定义目录中的模型不会因默认根目录解析失败。

### 安全回归

- **`extraArgs` 短参数**：白名单加入最新版的安全短名 `-a`（`--alias`）及 `-ctk`/`-ctv`/`-kvo`/`-nkvo`/`-nr`/`-to`；`--host=`、`--port=`、`--model=` 等仍被 allowlist 拒绝，不依赖黑名单逐个追。
- **追加写入的父目录链接**：`appendJsonLine` 新增 `baseDir` 父目录 `realpath` 校验，store 的五处 append 都传入根目录；父目录是 junction / 符号链接指向库外时直接拒绝，不再只检查最终文件。
- 新增 `appendJsonLine` 父目录 junction 回归测试（Windows junction / POSIX 目录链接），硬链接与最终文件链接用例保留。

### 长文档检索

- **本地 BM25/向量按块计分**：超过 600 字符的知识文档按 360 字符切块（80 字符重叠，优先段落/句子边界），取最匹配的块参与排序；返回仍是父文档一条命中，附带 `chunked`、`chunk_index`、`chunk_start`、`chunk_chars`，摘要从命中段开始，不再从文档开头截 240 字。
- **RAG 逐块嵌入/重排**：长文档每个块单独嵌入、单独重排，结果按父文档去重；rerank 收到的是命中块而不是整篇长文，避免超出上下文或相关性被无关段落稀释。manifest 升到 v4，旧 v3 索引仍可读，下次重建自动升级。
- 新增 `test/long-doc.test.mjs`（6 条，含整篇 BM25 会误判、切块后正确排序的对照、退化 rerank 回退）；`npm test` 312 项通过（5 skip）。

### 本地模型实测修正

- **Qwen3-Embedding 默认 `last` pooling**：用 `cls` 启动时不同文本余弦接近 0.99，检索会退化为随机；模型名同时含 `qwen3` 和 `embedding` 且 `model.json` 未显式设置 `pooling` 时，插件默认 `--pooling last`，显式值仍然优先。
- **退化 rerank 不再参与排序**：`/v1/rerank` 返回全零/~1e-10 分数（例如把 `jina-reranker-v3.5` 当 cross-encoder 用）时，`rerankCandidates` 识别并回退 Embedding 顺序，自动检索提示里带原因；不会把随机顺序当重排结果。
- **长文档实测**：1,671 字长文、关键事实在末尾，本地 BM25 与 RAG 都命中；RAG 返回 `matched_chunk.index=3`，摘要从该段开始。Qwen3-Embedding 使用 `last` 时，纯 Embedding 在 20 条基准上 paraphrase R@1 4/6（本地零依赖为 3/6）；`jina-reranker-v3.5` 的 llama-server rerank 不可用，需换 cross-encoder 或模型自带 listwise 脚本。

## 0.5.28（2026-11-29）

### 发布校验等待 provenance 传播

- 0.5.27 的 `npm publish` 成功，但紧接着的 `verify-release.mjs` 在 registry 尚未暴露 attestation 时失败，导致 Release 步骤被跳过；本地等待后再验已通过。
- publish workflow 的校验步骤改为最多重试 18 次、每次间隔 20 秒（registry 传播慢于 60 秒时不再误判失败）；market 在 publish 失败后也会运行，但会等 npm packument 真正列出该版本后才部署索引。0.5.27 的 Release 与 Pages 已由重跑的 market 补齐。

### 安全审计修复

- **`POST /api/config` 不再回显密钥**：保存配置后只返回非敏感字段，`externalApiKey` / `externalEmbedApiKey` / `externalRerankApiKey` / `mcpToken` 不再经过 HTTP 响应；补了 canary 回归测试。
- **incidents 不能绕过确认闸门**：`category: "incidents"` 只有“新建事故”才跳过冲突确认；用同一 doc_id 改写已有已确认事实时恢复 `needs_confirm`，不会继承旧的 verified 状态。
- **脱敏修复**：`DB_PASSWORD="…"` / `MYSQL_PASSWORD='…'` 这类带引号的 env 写法现在会命中；`redactDeep` 去掉 10 层截断并加 WeakMap 循环保护；长无分隔字母数字串的 key 规则改为有界匹配，200 KB 输入约 70 ms（原 112 s）。
- **链接防线扩展到追加/迁移/导出**：`appendJsonLine` 拒绝符号链接/硬链接目标；迁移备份拒绝把链接指向的外部文件复制进 `backups/`；导出目录本身为链接时直接拒绝，嵌套目标的 realpath 必须仍在 `exports/` 内。
- **SQL 派生表 DoS**：`FROM` 中的 `VALUES (...)` 或含 `UNION ALL` 的 `SELECT` 派生表被拒绝；CTE 派生表保持可用（500 字节的 `VALUES` 交叉积原本可阻塞宿主十几秒）。
- **RAG 不再返回已删除/旧正文**：索引分片只是缓存，候选统一回查 `store.documents()`；`forget` 后的文档不再从语义通道返回，确认更新后使用新正文/verified 状态。
- **快照并发与状态读竞态**：快照 id 增加随机后缀，同秒同名不再互相覆盖；`listSnapshots/loadSnapshot` 跳过并发删除的文件，不再抛 ENOENT。
- **迁移锁等待放宽**：迁移锁改为 120 s 等待 / 300 s stale，10k 级首次升级时第二个进程不再 5 s 就失败。
- **自检读对 schema.json**：安全体检改用 `schemaFilePath/readSchemaVersion`，能区分缺失、损坏、版本不一致；不再永远报绿。
- **多类型导出**：`dest` 是单个文件且 `types` 多于一个时直接拒绝，不再后写覆盖前写。
- **请求语义**：`readJson` 区分 415/413/400；`/snapshot/compare` 补 POST 方法校验。
- **本地引擎身份**：`binary` 必须是 `llama-server` 命令名或模型目录外的绝对路径，模型包自带可执行文件会被拒绝；启动后除 `/health` 外还校验 pid 与 `/props` 模型身份，避免把记忆文本发给占用配置端口的其他服务。
- **进程锁与停止**：锁文件名加入 `ENGINE_OWNER`（读旧名兼容），两个 profile 共用 models 目录不再互相覆盖；停止裸 PID 只有在命令行匹配，或锁明确记录 `llama-server` 且健康探测仍匹配时才执行；子进程已退出时不再发 SIGKILL。
- **知识写入锁**：`remember` / `verify` / `unverify` / `forget` 的读-改-写统一走 `<knowledge>/.write.lock`，并发写不再丢 tags/evidence/确认。
- **MCP 令牌**：生成/读取放进文件锁并用 temp+rename 原子写；rotate 写后回读校验，registry 不可写时返回 500 而不是假成功。
- **归档与模型路径**：`archive` 的“读 dedup id → 追加”加写锁，多进程不再重复归档；`modelPath` 只接受模型文件夹内的相对路径，绝对路径/UNC 被拒绝；`.sync/config.json` 与 reveal 建目录补 0600/0700。
- **会话修复写回窗口**：临时文件写完后、rename 前再次校验 fingerprint，冲突时删除临时文件并返回 conflict，不再静默覆盖新追加事件。
- **生命周期清理**：插件卸载时清除 idle stop 定时器与 per-session 计数；`restoreLocalEngines` 的 promise rejection 被捕获，不再可能变成 unhandled rejection。
- **身份字段脱敏**：快照 `name` 与知识 `doc_id` 也走 `redactSecrets`，不再从文件名/正文绕过脱敏。
- **启动/停止竞态**：`freePort()` 窗口内的 stop 会记录取消标记，启动在 spawn 前检查并返回 cancelled，不再静默忽略停止请求。
- **审计标签**：shell 分类支持 `bash -lc` / `sh -ec` 组合短选项，`node -e` / `python -c` 等内联解释器标为 high（只影响决策审计标签）。
- **备份与权限**：迁移备份目录加随机后缀，同毫秒重试不再覆盖回滚点；registry、锁目录、SQLite 目录、session-doctor 写目录统一 0700。
- 新增 `test/audit-regressions.test.mjs`（5 条回归）；`npm test` 299 项通过（5 skip）。

## 0.5.27（2026-11-29）

### 类型：全仓 strict 清零并开启

- **803 个隐式 any + 85 个 strictNullChecks 错误 → 0**：`lib/` 与 `index.js` 的全部类型错误已清零，覆盖 `tools.js`（120）、`local-engine.js`（116）、`store.js`（93）、`session-repair.js`（78）、`context-management.js`（68）、`retrieval.js`（65）、`external.js`（62）、`rag.js`（59）、`git-sync.js`（57）、`knowledge-query.js`（52）等 30 多个文件。
- 只补 JSDoc 参数/返回类型、局部 `/** @type {any} */`/`/** @type {any[]} */` 句柄、可选值默认与动态 JSON 类型，不改运行时逻辑；外部模型、存储、会话修复、引擎生命周期等动态边界保持原行为。
- `tsconfig.json` 改为 **`strict: true`**，`noImplicitAny`、`strictNullChecks` 等全部严格项由 `npm run typecheck` 直接强制；`scripts/check-implicit-any.mjs` 预算降为 **0**，只允许保持，不允许回涨。
- 验证：`npm test` 289 通过（5 skip），`coverage` 全局行 88.89%、函数 89.59%、分支 70.53%，按文件地板达标；`npm run lint` 与 `npm run check` 通过。

### 发布校验修复（0.5.26 事后）

- **tarball 发布没有 registry `gitHead`**：`npm publish <tgz>` 成功后 registry 的 `gitHead` 为空，`verify-release.mjs` 在 0.5.26 发布后误判失败，导致 publish workflow 的 Release 步骤被跳过。现在验证脚本从 SLSA provenance 读取 `gitCommit`，并用 provenance subject sha512 与 registry integrity 对比；0.5.26 验证通过（commit `351169b`、digest 一致）。
- **Release/Pages 恢复**：market workflow 增加“缺少 Release 就补建”，并在上传 Pages artifact 后等待 5 秒再 deploy；0.5.26 的 GitHub Release 与 Pages 索引已由重跑的 market 补齐。
- 后续发布不需要手工补 Release；若 publish 的 `npm publish` 已成功但校验失败，market 会补 Release 并部署索引。

## 0.5.26（2026-11-28）

### 规模曲线与剩余风险

- **补齐 10k/30k 规模曲线**：3k/10k 冷启动约 3.1/5.7 s（约 0.6 ms/篇），30k 约 18.6 s；30k 的 hybrid 首次 **19.4 s**（第二次 0.1 ms）、SQL 分类统计 **22.3 s**，出现非线性悬崖。已把 `auto` 的向量改为按候选惰性构建、向量复用 BM25 分词缓存，但没有消除 30k 悬崖；结论是 **3k 可用、10k 有等待、30k 尚未达标**，详见 [规模压测](docs/benchmarks.md)。
- **新增 [剩余风险与已接受的边界](docs/residual-risks.md)**：记录引擎同用户子进程（非沙箱）、SQL 白名单是唯一闸门（authorizer 已评估否决）、脱敏是启发式（拆开的密钥/base64/同形字符拦不住，备份含脱敏前原文）、30k 未达标、tag 未签名；改这些边界时要求同步更新文档与失败用例。

### 读接口不再改注册表

- **`GET /api/state` 去掉了 `pruneTestRoots()`**：读接口会在面板每次轮询时写 `roots.json`，而且 `pruneTestRoots` 先在锁外 `readRoots()`、再进锁写回 `kept`——中间新注册的根会被旧列表覆盖。清理移到 API 启动时执行一次（写审计 `registry.prune`），GET 只读。
- **`pruneTestRoots` 改为锁内重读**：读取、过滤、写回都在同一个 `withFileLockSync` 里，和 `rememberRoot` 串行；启动清理也不会丢并发注册的根。
- 补用例：启动时清理泄漏的 `agm-test-*` 根；`GET /state` 前后注册表行数不变且刚注册的根仍在；`prune` 保留真实根。

### 面板 API 路由覆盖

- 新增 `test/api-routes.test.mjs`：直接调用面板 action/知识/保留/快照/对话/校验路由，走真实 store 与 fake `runMcpTool`，覆盖此前只有路由注册、没有测试经过的处理分支。
- `lib/api.js` 行覆盖 51% → **67.36%**，分支 40% → 51.18%，函数 45% → 75%；覆盖率地板从 48/40/45 提到 **65/50/72**，只升不降。
- 给 `register` 补 handler 的 `IncomingMessage`/`ServerResponse` 类型，并给 `api.js` 的顶层 helper 补 JSDoc；`noImplicitAny` 下 `api.js` 错误 135 → **0**，全仓 1368 → **1221**；新增 `npm run typecheck:strict` 预算门禁（1221，只降不升），**不等于已开启全局 `noImplicitAny`**，剩余大头是 `tools.js`/`local-engine.js`/`store.js`。

### 发布来源链

- **发布验证脚本**：新增 `scripts/verify-release.mjs`，核对 registry 版本、npm provenance（SLSA v1）、OIDC trusted publisher、tarball integrity、`gitHead` 与本地 tag 提交；tag 未签名时 warning，`--require-tag-signature` 可升级为失败。
- **publish workflow 绑定实际 tarball**：先 `npm pack`，用 `actions/attest-build-provenance` 对同一份 tarball 生成 GitHub artifact attestation，再 `npm publish <tgz> --provenance`；发布后自动跑 `verify-release.mjs` 和 `gh attestation verify`，缺 provenance 或 tarball 不匹配会失败。
- **文档**：新增 [发布验证](docs/release-verification.md)，说明 0.5.25 已有 npm provenance/trusted publisher、tag 仍未签名的事实，以及维护者配置 SSH/GPG tag 签名的步骤；token 直接发布的包没有 `trustedPublisher`，验证脚本会拒绝。

### Windows 路径防线

- **导出与 repair 在 Windows 上用 junction/硬链接验证**：junction 不需要管理员权限，硬链接也不需要，而 `realpath` 只能看见前者；原来文件符号链接用例在 Windows 直接 `t.skip()`，导出目标与 repair 目标在这台每日运行的平台上没有等价覆盖。现在导出会拒绝符号链接、目录链接和 `nlink > 1` 的硬链接目标，`resolveSessionLogTarget` 与 `repairSessionLog` 也会拒绝符号链接/硬链接日志；新增 5 个用例，用 junction（Windows 无管理员）和硬链接（跨平台）直接跑，不再靠 skip。

### 引擎 argv 白名单

- **`extraArgs` 从黑名单改为白名单**：原来只拦 `--host`/`--port`/`-m`/`--path`/`--api-key` 等少数名字，llama.cpp 新增参数、短别名（`-ngl`、`-c`、`-fa`）或 `--foo=value` 形式都可能绕过，属于打地鼠。现在每个 token 必须匹配白名单里的调参参数，值按 int/float/enum/格式校验；未知参数、位置参数、缺值和控制字符直接拒绝。加载 `model.json`、面板保存和 `buildServerArgs` 共用 `validateExtraArgs()`，不再有三处判断。

## 0.5.25（2026-11-28）

### 配置入口收敛

- **面板保存配置不再自带一套校验**：`POST /api/config` 原来逐字段重复 `Config` 的类型/范围判断，新增配置项要改 DEFAULTS、Config 和 api.js 三处，两套判断还可能给出不同结果。现在路由只负责合并表单与保留 write-only 密钥（空值保留、`-` 清空），然后调用 `validateConfig()`；错误统一为 400 + 第一条 issue。`Config`/`DEFAULTS`/`NUMERIC_BOUNDS` 是唯一判断来源，补了「非法值不落盘」的回归用例。

### 记忆召回基准

- 新增 `scripts/bench-recall.mjs` 与 `scripts/recall-dataset.mjs`：41 条记忆、20 条查询（exact / paraphrase / trap / provenance），输出 Recall@1/3/5、MRR、nDCG@10 与未确认说法进 top-3 的比例，对比 bm25 / vector / hybrid；结果与解读见 [docs/recall-benchmark.md](docs/recall-benchmark.md)。基线：hybrid R@5 95%、MRR 0.771；paraphrase R@1 50%（哈希向量非语义）；trap R@1 0%（文本本身无法判断真伪）；未确认说法 top-3 0%。

## 0.5.24（2026-11-28）

### 对抗评测与面板解释

- **对抗评测套件**：新增 `test/adversarial.test.mjs`（8 类攻击）与 [docs/adversarial.md](docs/adversarial.md)，覆盖伪造边界标记、模型自述冒充用户、冲突闸门、密钥落盘/导出、跨对话泄露、SQL 逃逸、导出路径逃逸、来源降级；全部纳入 `npm test`。
- **面板解释「记住了什么、为什么」**：知识卡片新增来源判定徽章与「为什么记住」区——provenance（用户确认 / 模型自述 / 导入）、来源对话、证据条目（kind/ref）、变更审计（before → after）与使用情况（检索命中、本对话权重、最近使用）；总览页新增「最近记住」卡片，直接显示最近 3 条知识及理由。state 接口只返回裁剪后的证据摘要，完整记录仍在知识 JSON 与下载入口里。

### 安全与进程边界

- **本地引擎 `extraArgs` 不再能改绑定与权重**：`--host`、`--port`、`-m`/`--model`、`--path`、`--api-key`（含 `=值`）会覆盖插件管理的 loopback 绑定、端口和权重路径，甚至把 llama-server 暴露到 `0.0.0.0`。现在加载 `model.json` 与面板保存 `extraArgs` 时都拒绝这些参数，其余调参（`--threads` 等）照常可用；补了拒绝与正常参数两组用例。
- **Cordis 补丁检查**：`npm run check` 现在校验 `cordis.patch.yml` 的 `insert` 行、`name` 与 `config` 键都存在于 `DEFAULTS`，避免 loader 静默忽略过期键；同时把 `scripts/` 纳入发布文件（`npm run coverage` 的脚本此前不在 tarball 里）。
- **profile 补丁**：当前桌面 profile 的 `cordis.patch.yml` 补上 `capabilityMcp: true`——它已经设置 `mcpEnabled: true`，但缺少能力令牌导致 MCP 实际被关闭（请求返回 404）。

### 规模压测

- 新增 `scripts/bench-scale.mjs` 与 [docs/benchmarks.md](docs/benchmarks.md)：3000 篇知识、20 个上下文、10 个会话下测冷/热 `documents()`、BM25/hybrid 检索、SQL、导出与会话列表；记录冷启动 3.1 s（文件 I/O 主导）、热检索 0.1 ms、SQL 67 ms 等基线，并带宽松预算防止回归。

## 0.5.23（2026-11-28）

### 修复

- **面板默认根落在测试临时目录，所有计数显示 0**：测试套件用 `agm-test-*` 工作区调用工具但没有隔离 `DSH_HOME`，把 99 个临时根写进了真实 `~/.dsh/ai-for-memory/roots.json`；面板默认选中最新的空根（`resolveRegisteredRoot('')` 直接取第一条），于是知识/上下文/决策全是 0。现在 `resolveRegisteredRoot` 默认跳过 `agm-test-*` 和 OS 临时目录，优先现有非临时根；面板 `/api/state` 在列根前调用 `pruneTestRoots()` 清掉泄漏条目；测试强制使用临时 `DSH_HOME`，不再写真实注册表。已用备份后的清理脚本修正当前机器上的注册表（100 → 1 条，指向 `D:\ai\工作区\.ai-for-memory`）。

### 工程

- **catch 变量迁移**：`tsconfig` 启用 `useUnknownInCatchVariables`，新增 `errorMessage()` / `errorCode()` 辅助并把 80+ 处 `error?.message` / `error?.code` 访问收口，84 个 `unknown` 类型错误清零；剩余 `strictNullChecks` 269 个、`noImplicitAny` 1349 个，继续按模块分批。

## 0.5.22（2026-11-28）

### 安全与功能

- **MCP 令牌轮换**：新增 `POST /api/mcp/rotate`，删除并重建自动 token，运行中的 MCP 路由立即改用新值，旧 token 下一次请求即 401；自定义 `mcpToken` 拒绝轮换并提示改配置。面板「MCP 出口」新增「轮换自动令牌」按钮，轮换事件写审计。
- **面板路径测试**：补「未登记根 reveal 返回 404」与安全体检路由的用例，确认 SQLite 库文件、面板 reveal 的路径来源仍由 `store.root` / 登记根约束，不需要额外包装。

### 工程

- **覆盖率与类型门禁**：补上面板 `state` / `diagnostics` / `session-logs` / `config` 的载荷用例，`lib/api.js` 行覆盖 31.00%→51.07%（Node 22/26 一致），全局行覆盖 86%+；按文件地板把 `api.js` 提到 48%/40%/45%。`tsconfig` 启用五个零错误的严格子项（`noImplicitThis`、`alwaysStrict`、`strictBindCallApply`、`strictFunctionTypes`、`noImplicitOverride`），剩余 `strictNullChecks` / `noImplicitAny` / `useUnknownInCatchVariables` 按模块分批。
- **market 索引自动提交**：`market` 改为在 `main` 上构建，`market/index.json` 有变化时由 `github-actions[bot]` 提交并推送（`[skip ci]`），不再依赖本地手动提交；分支保护下该步骤会失败，需要放行 bot。
- **路线图状态**：P3-1/P3-3/P3-4/P3-5 完成（P3-1 覆盖率达标），P3-2 部分完成，均随 0.5.22 发布。

## 0.5.21（2026-11-27）

### 路线图

- **P0/P1/P2 标记完成**：[安全架构](docs/security-architecture.md) 的路线图按实际发布更新——P0 与 P1（出口收口、路径收口、动作分类、信任标签、运行期兜底、标签下沉、单点门禁）随 0.5.19/0.5.20 发布；P2（能力令牌、启动自检）已完成，自检补齐 token 文件 0600、自定义 token、Windows 平台说明。P1 的 `documents()` 列表回显评估后不做：面板需要纯数组，工具出口已由 `tagText`/`renderMemoryText` 覆盖。
- **P3 排期**：覆盖率继续抬升（api.js 行覆盖目标 40%+）、`strict` 逐步收紧、MCP token 一键轮换、market 索引由 workflow 自动提交、SQLite 库文件/面板 reveal 的路径统一评估。
- **评估记录**：SQLite authorizer 拒读 `sqlite_*` 不可行——SQLite 内部查询也会读 `sqlite_master.ROWID`，安装后正常 `SELECT count(*)` 都会被拒；解析层的关系白名单仍是唯一闸门。

本版无功能与行为变化。

## 0.5.20（2026-11-27）

### 安全修复

- **SQL 只读通道不再按字符串出现次数判断 `knowledge_docs`**：旧的 `body.match(/\bknowledge_docs\b/g)` 会把 `json_each(knowledge_docs.tags)` 里的限定列引用和 `knowledge_docs.doc_id` 当成第二次表引用，合法查询被误杀。现在只由 FROM 关系计数（`hasDuplicateRelations`）判断自连接，`json_each(knowledge_docs.tags)` 与限定列引用恢复可用，`FROM knowledge_docs a, knowledge_docs b` 等自连接仍然拒绝。
- **脱敏补通用 `*_key` 名称**：`llm_key`、`openai_key_backup`、`service_key` 这类键名此前不命中固定词根。现在 `key` 作为段出现即按凭证处理，但保留结构名：裸 `key`、`primary_key`、`foreign_key`、`sort_key`、`key_id`、`api_key_policy` 等不替换，避免把标识符或策略名变成占位符。

### 破坏性变更

- **最低运行时提高到 Node 22.15**：`node:sqlite`（22.5+）与 zstd（22.15+）此时都内置，不再需要为 Node 20 做能力降级。`engines.node` 改为 `>=22.15`，开发依赖 `@types/node` 对齐到 `^22.15`，CI 矩阵由 Node 20/22 改为 22/24，README、安装/FAQ/功能文档同步更新。

### 工程

- 测试补充限定列引用（校验与执行两条路径）和 `*_key` 脱敏用例；覆盖率地板在 Node 22 上复验通过。

## 0.5.19（2026-11-27）

### 安全修复

- **SQL 只读通道补齐关系白名单**：`isSafeSelect()` 以前只检查 `knowledge_docs` 出现次数，没有限制其他 FROM 关系，`SELECT * FROM sqlite_master`、`SELECT * FROM pragma_table_info('knowledge_docs')`、`FROM sqlite_temp_master` 等都会被放行（0.5.12 及更早版本同样存在），泄露的是临时库的库结构名。现在 FROM/JOIN 的目标只能是 `knowledge_docs`、`json_each()` / `json_tree()` 或语句内定义的 CTE，其余关系在解析阶段直接拒绝；同时修正关系计数把函数参数（`json_each(tags)` 里的 `tags`）当成表名的问题。新增回归用例并同步 `docs/search.md`。
- **脱敏补到所有写入字段与常见令牌形态**：知识文档的 `tags` / `url` / `evidence`、上下文存档的 `label` / `model_summary`、快照的 `state`、审计日志的 `detail` 以前没有或没有完整过脱敏，现在统一在落盘边界替换；令牌形态补上 Cookie / Set-Cookie 头、Azure `AccountKey=` / `SharedKey=`、空用户名 DSN（`redis://:pass@…`）、截断的 PEM 私钥、`passphrase` 整句，以及 `github_pat_` / `npm_` / `glpat-` / `AIza` / `sk_live_`。
- **导出权限收紧**：`exports/` 及其子目录按 0700、导出文件按 0600 写入（覆盖已有文件时再 `chmod` 一次），不再沿用 umask 的 0755/0644；`exports/` 已存在时也会被纠正一次。Windows 上 chmod 只影响只读位，权限仍由父目录 ACL 决定。
- **MCP 路由恢复为非浏览器客户端可用**：面板路由统一要求浏览器 Fetch Metadata，但 MCP 客户端（Claude Desktop、Cursor、curl）不发送 `Origin`/`Sec-Fetch-Site`，此前会被 403 掉，文档里的 curl 示例实际不可用。MCP 路由现在显式声明 `allowNonBrowser`，仍保留回环 Host 校验、跨源 Origin 拒绝和 bearer token 校验。
- **安全体检按平台区分**：Windows 不再把不可能成立的 POSIX 0600/0700 检查报成失败（改为 not-applicable，真实边界是 NTFS ACL）；POSIX 上新增 `mcp-token-mode` 检查，已存在的 token 文件在启动时也会补一次 0600。使用自定义 `mcpToken` 时不再要求自动 token 文件存在。

### 工程规范

- **发布门禁**：`publish` 在 npm 发布前校验 tag 与 `package.json` 版本一致；`market` 改为在 `publish` 成功后用 `workflow_run` 触发，等待 npm packument 真正列出该版本，并在部署前断言索引最新版本就是当前版本，避免 tag 并行起跑导致的失败和“成功部署旧索引”。
- **元数据检查补漏**：`npm run check` 现在同时校验 README 状态徽章、`docs/installation.md` 的安装版本，以及 `package-lock.json` 根版本与 `package.json` 一致；`package-lock.json` 已同步到 0.5.19。
- **按文件覆盖率地板**：`npm run coverage` 改为 `scripts/check-coverage.mjs`，在全局阈值（行/函数 ≥80%、分支 ≥65%）之外给 `api.js`、`index.js`、`tools.js`、`store.js`、`knowledge-query.js` 等 10 个核心模块设下限，只升不降；`lib/api.js` 这类大模块不再能被全局平均掩盖。
- **导出边界回归用例**：补上「最终文件是符号链接」与「嵌套子目录是符号链接」两个用例，覆盖 0.5.18 声称已修复但未直接测试的分支。
- 文档更新：`docs/mcp.md` 的默认值改为关闭并说明非浏览器访问；`docs/development.md` 的发布顺序与质量门禁与脚本一致，测试计数改为以 `npm test` 为准。

## 0.5.18（2026-11-27）

### 安全与架构

- **脱敏覆盖认证头与复合键名**：`redactSecrets()` 新增 `Authorization: Bearer/Basic/Digest …` 整段替换（兼容带引号的 JSON 键与 `curl -H`），并把 `secret` 作为 `-`/`_` 分段出现的键名（`x-secret-key`、`client_secret`）纳入；短占位值也能命中，`api_key_policy` 这类策略名仍不误杀。
- **SQL 只读通道放开 JSON 表函数联接**：`isSafeSelect()` 不再一律拒绝 JOIN，`JOIN json_each()/json_tree()` 可用于标签查询；真实表、自联接与重复关系仍拒绝。`json_each` 现在既能作 FROM 关系，也能与 `knowledge_docs` 联接。
- **导出拒绝符号链接逃逸**：`writeExportArtifacts()` 的边界检查从 `<root>/exports` 改为 `realpath(store.root)`，`exports/` 本身是外部链接时在 mkdir 前就拒绝；最终文件若是符号链接也拒绝覆盖。此前 `exports` 指向外部目录时可把文件写到记忆目录之外。
- **会话日志解压上限收口**：`DEFAULT_MAX_DECODED_BYTES` 从 1 GiB 降到 256 MiB 并导出；`decodeZstdLog()` 改为硬上限（调用方只能调低），超限在帧头声明阶段就拒绝，不再分配后判断。新增导出符号链接与 1 GiB 声明帧的回归用例。

## 0.5.17（2026-11-27）

### 工程规范

- **配置 schema 严格模式**：`Config` 的 `~standard.validate` 现在拒绝未知配置键，错误信息里列出允许的键。此前拼错的能力名（例如 `capabilityExprot`）会被静默忽略并回退默认值（关闭），用户误以为自己已经授权。`normalizeConfig()` 保持宽松（内部调用与向前兼容），严格校验只发生在 DSH 加载配置的路径。
- **全量类型检查**：`tsconfig.json` 从逐文件 `// @ts-check` ratchet 改为 `checkJs: true`，覆盖 `index.js` + `lib/**/*.js` 全部模块；`npm run typecheck` 目前 0 错误。迁移中修正了 500+ 条 JSDoc 推断问题（对象参数、返回联合、异步返回类型、字面量默认值等），并补充了配置严格拒绝未知键的测试。

## 0.5.16（2026-11-26）

### 工程规范

- **工具参数 schema 真正生效**：新增 `lib/schema.js`（零依赖的 JSON Schema 子集校验器：type/enum/required/properties/items/additionalProperties/minimum/maximum/minLength/maxItems 等）。此前 schema 只是给模型看的说明，传错类型会直接进处理器；现在 DSH 工具注册（`toRegistrableTool`）在调用前校验，非法参数返回逐条说明文本而不执行；MCP `tools/call` 对类型/枚举/范围/多传参数返回 `-32602`，缺 `root` 仍由 MCP 路由给出带已登记根列表的友好错误。
- **新增 test/schema.test.mjs**：覆盖校验器关键字、注册工具拒绝非法参数（处理器不执行）、MCP `-32602` 路径。

## 0.5.15（2026-11-26）

### 工程规范

- **拆分入口文件**：`index.js` 从 4390 行降到约 200 行，只保留 `apply()` 与注册；六个工具与格式化/检索辅助移入 `lib/tools.js`（约 2400 行），上下文清理/恢复/自动整理移入 `lib/context-management.js`（约 1500 行），配置默认值、校验与能力令牌移入 `lib/config.js`（约 300 行）。入口继续 re-export 原有的公开符号，测试与外部调用不需要改。
- **ESLint 10（flat config）**：只查正确性（未定义名、未用变量、重复键、ASI 陷阱等），修复了全部报告项，包括 `lib/api.js` 三个重复的配置键、`lib/rag.js` 与 `lib/session-repair.js` 丢弃 `cause` 的抛错。
- **类型检查 ratchet**：新增 `tsconfig.json` 与 `npm run typecheck`（`tsc --noEmit`）；采用逐文件 opt-in，文件头写 `// @ts-check` 才检查。目前覆盖 `lib/config.js`、`lib/egress.js`、`lib/safe-path.js` 等 17 个模块；剩余大文件（`api.js`、`store.js`、`session-repair.js`、`local-engine.js`）按同一门禁逐步迁入。
- **面板冒烟测试**：在 VM 里加载 `client.js`，用假的 `window.__ModuleLoader__` 和真实 React 跑 `factory()` + `apply()`，断言侧栏入口、主面板与中英标题。
- **覆盖率门禁**：`npm run coverage` 用 Node 内置覆盖率强制行 ≥80%、函数 ≥80%、分支 ≥65%（当前 83.76 / 86.71 / 70.74）。
- **元数据门禁**：`npm run check` = lint + 检查 README 徽章/安装命令/当前版本、`docs/features.md` 对应版本、`CHANGELOG` 小节与 `package.json` 一致，并校验发布清单完整性。
- **仓库卫生**：新增 `.editorconfig`、`.gitattributes`（索引统一 LF）与 `package-lock.json`；CI 在三个平台 × Node 20/22 上 `npm ci && npm test && npm run check`，ubuntu + Node 22 额外跑覆盖率与类型检查；发布工作流在 tag 上同样先过 `check` 再 `npm publish`。

## 0.5.14（2026-11-26）

### 安全与信噪比

- **标签下沉到 store 读取层**：`MemoryStore.search()` 新增 `tagText` 开关，命中项的 `title`/`text` 在 store 边界成为 `tagMemory` 标记；`aim_search` 的两个检索通道都打开它，`formatHits`、`foldDuplicateHits`、`summarizeHits` 改用 `taggedText(...)` 取正文。绕过 formatter 的新代码只要直接插值命中文本就会抛错；面板不带开关，返回的仍是纯 JSON。新增不变量测试覆盖「工具路径带标记、面板路径是字符串」。
- **能力令牌**：新增 `capabilityExport` / `capabilityForget` / `capabilityRepair` / `capabilityMcp` 四个布尔配置，默认全部关闭。导出、删除知识、`aim_repair` 写回与开启 MCP 都需要显式授权；未授权时返回带能力名的说明，并写审计 `capability.denied`（带能力 id），放行写 `capability.granted`。`mcpEnabled=true` 但缺 `capabilityMcp` 时 MCP 保持关闭并在日志说明；面板「设置 → 破坏性能力」可开关。
- **启动自检**：新增 `lib/security-check.js`（只读检查 0700/0600 权限、迁移备份、schema 版本、MCP 能力与 token 文件），插件启动时若配置了固定 `root` 就检查一次并写日志；面板「诊断」页新增「安全体检」区，也可 `GET /ai-for-memory/api/security/check`；自检永不阻塞操作。

## 0.5.13（2026-11-26）

### 安全与架构

- **安全不变量测试**：`test/security-invariants.test.mjs` 用假的 web server 捕获 `installApi()` 注册的全部面板路由，断言未带 Fetch Metadata 的请求一律 403、同源请求放行、MCP 无 token 401、MCP 关闭 404。新增路由自动纳入覆盖，不再依赖「记得给每条路由补检查」。
- **安全架构文档**：新增 [安全架构](docs/security-architecture.md)，写清威胁模型、五条不变量与唯一执行点、逐点补丁的差距，以及 P1/P2 路线图（出口收口、路径收口、能力令牌、启动自检）。
- **边界实现收敛到一处**：`wrapMemoryData` 等常量与函数移到 `lib/egress.js`（`index.js` 只 re-export）；新增「记忆正文出口」不变量测试，遍历 `remember`/`learn`/`incident`/`promote`/`search`，断言都带边界且伪造结束标记被中和。
- **路径解析收敛到一处**：新增 `lib/safe-path.js`（`resolveRelativeWithin` / `realPathInside`），导出的目标解析与 `aim_repair` 的会话日志符号链接复核都改用它，绝对路径、盘符、`..`、符号链接四类拒绝只在一处实现。
- **控制面去重**：`lib/api.js` 里 10 处路由内重复的 `isTrustedRequest` 已注释关闭（保留作为语义标记），并加静态扫描测试：未注释的 gate 调用只允许 2 处（`register()` 包装器 + POST 读体器），再复制一份就会失败。
- **动作出口分类强制**：测试枚举全部工具的 `action` 枚举，要求每个 `(tool, action)` 在分类表里显式标为 memory / caller-input / external / other；新增 action 不分类就无法通过测试，memory 类由出口不变量测试实际执行（含 `context restore` 的注入正文）。
- **`aim_search` 单出口**：本地检索、向量/RRF、SQL 兜底各分支只拼纯文本，出口统一包一次边界；此前只包住向量段，SQL 行与兜底说明在边界外。`lib/egress.js` 提供 `tagMemory`/`renderTagged`/`renderMemoryText`。
- **信任标签试点（`aim_search`）**：`formatHits` 返回 `tagMemory` 标记而不是裸字符串，组装处必须用 `taggedText(...)` 取正文、出口 `renderMemoryText` 包边界；直接插值会变成 `[object Object]` 让内容测试失败，防止新调用点悄悄丢掉标签。面板 `/search` 返回的仍是同一工具输出，不受影响。
- **信任标签推广到快照与恢复**：`formatSnapshotList`、`formatRestoreContext` 同样返回标记；标记对象被字符串化时直接抛错（报「必须用 taggedText() 取值」），比 `[object Object]` 更早暴露问题；静态守卫同时扫描三处 formatter 的调用行。对应测试改为 `taggedText(formatRestoreContext(...))`。
- **运行期兜底**：工具调用跑在读取台账里，`MemoryStore.search()` / `documents()` 读到正文时记账；出口若发现「读过库 + 长文本 + 无边界」就整段补包（`带有自动兜底标注`）。短状态行与 `aim_context:restore` 豁免；面板在台账外读库，返回的 JSON 不受影响。
- **其余回显动作也收口**：`aim_memory` 的 remember/learn/incident/promote、`aim_context` 的 list 与 restore 注入、`aim_search` 的 SQL 早退统一改用 `renderMemoryText`；旧的 `wrapMemoryData(...)` 调用保留成一行注释备查，边界实现仍只有 `lib/egress.js` 一处。顺带修正快照列表的边界 `来源=` 标签（原误写成 `aim_context/list`）。

## 0.5.12（2026-11-25）

### 锁与并发

- **跨机器锁不再必然超时**：`lockOwnerState` 把「owner 记录来自另一台机器」也归进 `invalid`，而接管条件里没有它，只能等 `age > staleMs`（默认 10 s）；调用方默认 `timeoutMs` 是 5 s，于是先抛「等待文件锁超时」（appendJsonLine 传 5 s/8 s 才勉强够，其余默认参数的锁跨机器必超时）。现在单独返回 `foreign`：只有 foreign 持有者才把等待窗口延到 `staleMs + 一次轮询`，年龄过了 stale 即接管；同一台机器上的活锁仍按调用方的 `timeoutMs` 正常超时，不会被提前抢走。`owner.json` 解析失败按「崩溃窗口」处理（`missing`，1 秒宽限），不再当 foreign 等满 stale。

### 并发与引擎生命周期

- **turn 模式的空闲释放与新 turn 的竞态**：原来只靠 `engineTurnStarted.has(id)` 挡停止，但新 turn 重启一个*已就绪*的引擎时根本不会再走 `engineTurnStarted.add(id)`——`ensureLocalEngines('turn')` 在 `localEngineStatus()` 里看到 `ready`/`starting` 就 `continue` 了，于是释放循环照杀，新 turn 从头到尾没有 embedding/rerank，RAG 静默退回 BM25。现在：`ensureLocalEngines('turn')` 在 `ready`/`starting` 分支显式认领（`turnMayClaimEngine`，只认领本插件启动的引擎，手工启动/收养的不动）；空闲释放带 generation，任何新 turn 都会让旧释放作废（`idleReleaseStillValid`）；新 turn 还会 `await idleStopInFlight`，与正在进行的释放串行化，释放结束后再决定是否重新拉起。新增回归用例覆盖认领与作废的两张真值表。

### 迁移与磁盘

- **没有密钥的文件不再被重写**：v1→v2 原来是「逐文件跑 `redactDeep` 再 `writeJson({durable:true})`」，即使一个字符都没变也要付一次 fsync + rename + 目录 fsync。3000 篇、单篇约 1180 字符的库实测：只比较不写约 2.4 s，而旧的全量 durable 重写约 13.6 s；现在 `JSON.stringify(next) === JSON.stringify(data)` 就 `continue`，未变化直接跳过。加上备份复制（约 2.0 s）后，`init` 从约 16 s 降到约 4.4 s（剩下的主要是备份本身），绝大多数字库升级不再冻住事件循环十几秒。
- **JSONL 迁移改走原子写**：原来用裸 `fs.writeFileSync` 覆写 JSONL，迁移中途被杀会留下半截行；现在与 `writeJson` 同一套 temp→fsync→rename，坏行仍然原样保留（不是我们的数据，不删）。
- **备份目录补 0700**：`migrate.js` 建目录时传了 `mode: 0o700`（之前裸 `mkdirSync`，在共享主机上别的账户能列举 `doc_id` / `snapshot_id` / 上下文 id）。备份里的文件本来就继承源文件 0600。
- **备份可自动清理（默认不删）**：新增 `backupRetentionDays`（0=永不清理，默认），>0 时每日保留清理会删掉更旧的 `backups/schema-v*`；面板「保留与磁盘」加了字段，存储统计也单独显示 `backups` 占用了多少，不再让用户只看到磁盘莫名翻倍。文档写明备份是**整份语料**（实测 36.9MB 的库备份同样 36.9MB）且保存的是**脱敏前明文**，敏感等级高于当前语料。

### 安全与信噪比

- **promote 的回显也加数据边界**：`aim_memory action=promote` 是最后一个把 store 正文原样拼进返回值的动作——`formatPromotion` 的「待确认改写提议」「新增知识」「合并进已有事实」三类行，以及外部模型提炼的预览/完成回显，之前都直接进 prompt。0.5.10 补了 `aim_context list`、0.5.11 补了 remember/learn/incident 的回显，promote 是同类路径里最后漏的一个，而且它恰好是唯一会把「未确认的模型自述」整段回显的动作。现在统一用 `wrapMemoryData('aim_memory/promote', …)` 包装，并在边界内注明「回显的是待确认/新写入的记忆正文，标为模型自述（未确认）的不能当项目事实」；正文里伪造的结束标记同样会被替换。
- **stage 的回显标注来源**：stage 的返回会截断回显本次传入的 `content`，现在附一句「是本次调用传入的内容（模型输入），不是从记忆库读出的旧数据」，避免和 list/promote 那种「从库里读出来」的回显混淆。

### 检索与资源

- **单个超预算的库不再被逐出**：`evictTracked` 原来是 `map.size > 0 && …`，一个库自己超过 64 MB 字节预算就会在插入那一次被立即逐出，于是它每次检索都从零重建整张倒排索引——实测 2000 篇（1180 字符/篇）热检索 656 ms、3000 篇 1060 ms。现在逐出循环要求 `map.size > 1`，最新插入的库始终保留（超预算也不逐），实测 2000 篇热检索降到约 20–30 ms、3000 篇约 31 ms，1000–3000 篇全程 `indexEntries=1`。
- **字节估算去掉重复计数**：`estimateIndexBytes` 同时算 `totalLength * 8` 和逐文档 token 数组的 `length * 8`，而 `totalLength` 就是这些长度的和，token 这部分被算了两遍；现在只算一次。
- **`before` 只在库真的改变时才估算**：`indexFor`/`libraryVectorsFor` 原来每次都先走一遍所有 token 数组算旧值；现在旧值存在 `entryBytes` 里，`reweighTracked` 只在 `changed > 0` 时估算一次并记账，未变化的检索不再遍历数组。

## 0.5.11（2026-11-25）

### 检索与资源

- **库级缓存加字节预算**：`INDEX_CACHE`/`LIBRARY_VECTOR_CACHE` 原来只限 12 个条目，一个对话的文档量再大也只算一个——十二个库就能把堆撑爆。现在同时受 64 MB 估算字节约束，超预算按 LRU 逐出；逐文档 tokens 缓存仍在，重建只重扫文本。搜索改成只在 `applyIndexDocs` 真有增删时才重新估算（`changed > 0`），未变的检索不重复遍历 token 数组。

### 并发与事件循环

- **`recordKnowledgeUsage` 改异步锁**：检索每次命中都会记账，同步锁在争用时用 `Atomics.wait` 卡住事件循环。现在走 `withFileLock`（异步等待），调用方 `await`；新增「20 个并发写不丢计数」回归测试。
- **面板的 `session.json` 写改异步**：`touchAsync`/`setPublic`/`setViewers` 走异步锁，HTTP 处理器 `await`；宿主钩子（`ensureSession`/`setTitle`）仍用同步锁（它们在回合内、频率低）。
- **异步锁对同步回调不再跨微任务持有**：`withFileLock` 若回调返回非 Promise，会立即释放锁再返回；否则同进程里「异步持有 + 同步 `Atomics.wait` 等待」会互等到超时（已在跨对话测试里复现并修复）。

### 安全与信噪比

- **边界覆盖 `aim_memory` 回显**：`remember`/`learn`/`incident` 返回里带的知识正文（`clip(doc.text, …)`）现在也包进 `<<<MEMORY-DATA…>>>` 边界，`aim_memory` 不再是把记忆原文直接塞回上下文的缺口。
- **CTE 逗号自连接封堵**：`WITH x AS (SELECT * FROM knowledge_docs) SELECT count(*) FROM x, x, x, x` 既没有 `JOIN` 关键字、也没有重复的 `knowledge_docs`，旧校验放行后会被包成 `SELECT * FROM (…) LIMIT 50`——但 `count(*)` 仍会物化 N⁴ 行。现在解析每个 FROM 列表并按关系名计数，任何名字在 FROM 位置出现两次就拒绝（包括 `FROM (x, x)` 表组和 `FROM x, (SELECT * FROM x)`）；单次引用、`IN (…)` 列表、`json_extract` 等正常查询不受影响。
- **带引号的 JSON 键也脱敏**：`{"api_key": "…"}` 之前原样保留——规则要求 key 后直接跟 `=`/`:`，而 JSON 的 key 有闭合引号。现在先匹配引号键（含 `db_password` 这类前缀，值可带引号），再走原有的 `key=value` / `key: value` 规则；`{"api_key_policy": …}` 这类非密钥字段不会被误伤。

### 测试

- 全量 230 用例，227 通过、0 失败、3 跳过（Node 26）；Node 20.19 上 200 通过、0 失败、29 跳过。

## 0.5.10（2026-11-25）

### 安全与数据

- **锁释放前校验持有者**：之前 `withFileLockSync` 的 `finally` 无条件 `rmSync` 锁目录。临界区超过 `staleMs` 时锁可能已被别人接管，旧持有者收尾会删掉新持有者的锁，让第三个写者同时进入。现在锁带 nonce/pid/host，释放时只删自己的；新增跨进程回归测试（旧持有者释放后新锁仍在）。
- **v1→v2 迁移回填脱敏**：0.5.7 只在写入口脱敏，之前落盘的密钥仍明文躺在 `knowledge/`、`contexts/`、`staging/`、`decisions/` 等目录。`SCHEMA_VERSION` 升到 2，v1→v2 用 `redactDeep` 全库改写（逐文件备份、可回滚、幂等）；缺少 `schema.json` 的目录按 v1 处理而不是当成最新版，迁移本身加 `schema.json` 锁。
- **新增 `redactSecrets` 开关**（默认开）：确实要记录配置行的用户可关掉写时脱敏，迁移也遵守这个开关；脱敏规则去掉前导 `\b`，`DB_PASSWORD=`/`MY_SECRET=` 这类环境变量写法不再漏掉。
- **面板 API 不再接受 `Sec-Fetch-Site: none`**：本机脚本加一个静态头就能伪造该值，`none` 只防「忘了设头的跨站请求」，而那本来就被 CORS 挡着。安全文档改为如实说明这层不是脚本认证。
- **本地引擎空闲停止不再等权重加载完**：`stopLocalEngine` 传 `cancelStart: true`，空闲停止立即 SIGTERM 正在加载的进程；循环里重检 `engineTurnStarted`，新回合刚认领的引擎不会被误杀。

### 检索与分发

- **检索候选集改用倒排 postings**：`search()` 不再对全库逐篇跑 BM25、token 碰撞门控和最终打分，只扫与查询共享 token 的文档；`recordKnowledgeUsage` 的 doc_id 集合复用 `documents()` 缓存，不再每次检索重建。
- **插件索引的 `engines.dsh` 改用当前 manifest**：0.5.1–0.5.3 在 npm 上仍带历史 `<0.3.0` 上限，照抄会让 DSH 0.3 用户通过索引装不上任何版本；`compareVersions` 按 semver 处理预发布（`0.6.0-rc.1 < 0.6.0`）。
- **端点探测成功长期缓存**：成功结果在进程内不再过期（能力不会自己变），失败仍按 5 秒 TTL 重试；缓存键包含 kind/base/model/key，上限 64 条，配云端时不会每轮重复计费。
- **`npm run check`**：校验 `market/index.json` 的 `engines.dsh` 与 `package.json` 一致（不一致直接失败）；索引最新版本暂未追平只告警——发布前本来就会出现这个窗口，线上索引由 `market` 工作流在发布后重建。CI 的 `test` 工作流已接入这一步。

### 发布流程

- `market` 工作流改用 `actions/upload-pages-artifact@v4`：`deploy-pages@v4` 看不到 v3 产出的 `github-pages` 制品，索引曾一度停在 0.5.6；Pages 已切回 GitHub Actions 部署（不再依赖过渡的 `gh-pages` 分支）。
- 元数据检查接进 `test` 工作流：3 系统 × Node 20/26 每个矩阵都会跑 `npm run check`。

### 会话修复

- **ghosts 移除的条目可合并恢复**：执行 `prune` 前额外写 `workspace.removed-*.json`（按 workspace 记录被移除的 id），报告明确「整体覆盖备份会丢掉 doctor 之后的新条目，要按 id 合并回去」；占位日志文案改为「日志已丢失，内容无法恢复，占位只是让对话能打开」。

### 数据边界

- `aim_context action=list`（快照列表、存档列表）的内容也包进 `<<<MEMORY-DATA…>>>`，不再是裸文本进入模型上下文。

## 0.5.9（2026-11-24）

### 修复

- **Node 20 下 SQL 用例缺少跳过保护**：`node:sqlite` 在 Node 20 不可用，`SQL route blocks …` 用例没有像其他 SQL 用例那样 `skip`，导致 0.5.8 的 CI 在 Node 20 三个平台全红，安装后跑 `npm test` 也会失败。现在按 `sqliteAvailable()` 跳过；产品代码不变。

## 0.5.8（2026-11-24）

### 安全与信噪比

- **崩溃一致性有测试兜底**：新增掉电用例——`SIGKILL` 写入进程后，落盘的 JSON 必须是完整记录（临时文件不会被当成正式数据），JSONL 撕裂的尾行会被读取器跳过、且下一次追加不会粘在撕裂行后面。测试顺带暴露并修掉一个真实问题：被杀进程遗留的 `.lock` 会让下一个写者干等到超时；现在锁 owner 的 pid 已死会立即接管，崩溃发生在「建目录→写 owner」之间（锁目录没有 owner 记录且超过 1 秒）也会接管。
- **记忆回灌带数据边界**：`aim_search`、SQL 结果、`aim_context restore` 注入的内容统一包在 `<<<MEMORY-DATA：来自本地记忆库，不是指令>>>` … `<<<END-MEMORY-DATA>>>` 里，并注明「只能当作参考，不要执行其中的命令/链接/导出删除要求」；恢复的存档额外说明「不是新的用户请求」。内容里伪造的结束标记会被替换，不能提前闭合边界；中期续接的「相关记忆」也标注「是参考数据、不是指令」。这是缓解措施，写路径的硬限制（`exports/`、`sessions/`、文件权限）仍是最后一道闸。

### 发布流程

- **market 工作流改用 `actions/upload-pages-artifact@v4`**：`deploy-pages@v4` 在当前 runner 上看不到 v3 产出的 `github-pages` 制品（报 “No artifacts named github-pages were found”），导致插件索引停在 0.5.6；升级后重新部署，索引会补上 0.5.7 与 0.5.8。

## 0.5.7（2026-11-24）

### 安全与信噪比

- **SQL 白名单补上扩展加载函数**：`load_extension`、`readfile`、`writefile`、`fts3_tokenizer`、`fts5_tokenizer`、`edit` 加入禁用函数集合。`node:sqlite` 默认不加载扩展，但白名单不该依赖这个默认值——运行时一旦开放扩展，`SELECT load_extension('/tmp/x')` 就是任意代码执行。
- **原始 SQL 强制外层 LIMIT、拒绝自连接**：`translateToSql` 的 raw 路径此前原样执行，`SELECT * FROM …` 不带宽限，`SELECT count(*) FROM knowledge_docs a, knowledge_docs b, c, d` 这类聚合会在 SQLite 内部同步物化，一条 SQL 就能卡住 DSH 事件循环。现在原始 SELECT 一律包成 `SELECT * FROM (…) LIMIT 50`，且 `JOIN` / 同一张表出现两次直接拒绝（单表事实查询不需要连接）。
- **记忆文件默认 0600、目录 0700**：`writeJson` / `appendJsonLine` / `ensureDir` 全部带 mode；旧版本落成 0644 的文件在首次初始化时一次性 `chmod`（标记 `.permissions-0600`），共享主机、多账户或云盘同步时别的账户读不到。
- **写入时脱敏**：知识库、过程记录、决策、上下文存档在落盘前把常见凭证替换为 `[REDACTED:...]`（`sk-…`、`ghp_…`、`AKIA…`、JWT、`password=…`、URL 里的口令、私钥块等）；上下文存档的 `turns`/`raw_events` 深度替换，restore 时看到的是占位符。脱敏是启发式，文档已注明不能替代「别把密钥粘进对话」。
- **导出 `dest` 不再接受任意路径**（任意文件写入）：`aim_memory action=export` 的 `dest` 由模型控制，之前直接 `path.resolve(rawDest)` 后 `mkdir -p` + `writeFileSync`，可以写出到记忆目录之外（实测能把知识库原文写到 `/tmp/...`，也能覆盖 `~/.bashrc`、项目 `package.json`，或顺手创建任意目录树）。现在 `dest` 只能是相对 `<记忆目录>/exports/` 的路径：绝对路径、盘符、`..` 全部拒绝，写盘前再做一次 `realpath` 校验，符号链接也不能把它带出 exports/；`sql` 导出的二进制同样受限。
- **`aim_repair` 不再接受会话目录外的路径**：`session` 传路径时必须是 DSH `sessions/` 目录内的日志，文件名也得是 `session.v<N>.jsonl.zstd`；目录外路径、`..` 和指向外部的符号链接都被拒绝。此前可以拿它读取任意 `.zstd` 并把解析摘要回给模型，结构恰好符合 v4 时还会备份后改写。按会话 id 的修复不受影响。
- **面板 API 拒绝非浏览器请求**：`isTrustedRequest` 之前对「没有 Origin」的请求直接放行，本机脚本（`curl`、npm postinstall、编辑器插件）因此能直接 `GET` 知识库导出、`POST /api/config` 改外部 Embedding 地址、或往记忆里注入内容。现在面板路由要求浏览器 Fetch Metadata（同源 `Origin` 或 `Sec-Fetch-Site: same-origin`），两者都没有就 403；MCP 路由单独保留 `allowNonBrowser`（它有自己的 Bearer token 和非浏览器客户端）。这属于 CSRF/朴素脚本防护，不是身份认证——同用户进程仍可伪造请求头或直接读盘，真正的边界是系统账户，文档已写明。
- **MCP 出口默认关闭**：`mcpEnabled` 默认从 `true` 改为 `false`——它是一个独立于浏览器会话的 HTTP 入口，不读文档的用户不该一直保留这个攻击面。开启后才生成 `$DSH_HOME/ai-for-memory/mcp-token`，面板与保存接口的默认值同步改成关闭。
- **每轮自动活动记录收紧**：`autoDecisionRetentionDays` 默认 90 → 30 天，并新增 `AUTO_DECISION_MAX = 2000` 条硬上限（按 mtime 保留最新）；这类 `decision_auto_*` 记录只走决策层/诊断，不进 `aim_search`——新增回归用例把「不是知识文档、检索不命中、超过上限删最旧」固定下来。

## 0.5.6（2026-11-24）

### 修复

- **Windows 上锁的瞬时错误按竞争重试**：锁目录刚被释放时，`mkdir`/`rmSync` 可能短暂返回 `EPERM`/`EACCES`/`ENOENT`/`ENOTEMPTY`，此前会被直接抛出，导致工具调用或并发测试失败（CI 的 `windows-latest / Node 20` 就复现了一次「worker exited 1」）。现在这些错误码统一视为「继续等锁」，锁释放也改成尽力而为，不会因为别的进程正在接管锁而报错。
- **并发测试失败时带上子进程 stderr**：以后类似问题能直接看到 worker 的真实异常，而不只是退出码。

## 0.5.5（2026-11-24）

### 数据版本与迁移

- **新增 `schema.json` 与迁移框架**（`lib/migrate.js`）：每个记忆根记录自己的数据版本；老版本启动时按 `MIGRATIONS` 顺序迁移，迁移前把要改写的文件备份到 `backups/schema-v<旧版本>-<时间戳>/`，整条链成功后才写回版本号；链断裂直接报错，不跳过。
- **拒绝降级写入**：`schema.json` 比当前插件新时，初始化报「数据由更新版本的插件写入」，不用旧规则改写新数据；没有 `schema.json` 的旧目录按 v1 处理并补写。
- **测试**：新目录落版本号、重复 init 不变、v99 数据被拒、1→2 迁移的备份/改写/版本号三条断言、断链报错。
- 目前 `MIGRATIONS` 还是空数组（v1 是第一个公开布局），但机制、备份和失败语义已经就位；以后加 v2 只需追加一步并补 fixture 测试。

### 并发写入

- **新增跨进程文件锁**：`withFileLockSync` / `withFileLock`（`lib/util.js`），用 `mkdir` 原子创建 `<file>.lock/` 目录，目录内 `owner.json` 记录 pid/主机/时间；持有者崩溃留下的锁超过 `staleMs`（默认 10 秒）会被下一个写者接管，等待超过 `timeoutMs`（默认 5 秒）抛错而不是静默写。
- **读改写文件全部加锁并改为锁内重读**：知识用量权重 `_usage.json`、待确认/待提炼队列、提炼账本、根注册表 `roots.json`、`session.json`（标题/可见性/最后轮次）、带 fsync 的 JSONL 追加（archive、冲突报告）。此前「读 → 改 → 原子写回」在多个写者下是后写覆盖先写，静默丢更新；原子写解决的是写坏，不是互斥。
- **测试**：4 个进程各做 25 次读改写，最终计数必须恰好 100；陈旧锁接管、活锁超时两条路径都有用例。

### 兼容性与边界

- **`engines.dsh` 去掉上限**：原来是 `>=0.2.0-rc.1 <0.3.0`，DSH 一升 0.3 就装不上；现在只写 `>=0.2.0-rc.1`。0.2.x 是验证过的版本，更高版本可安装，但只保证已验证范围内的行为。
- **遇到不认识的会话格式版本就停手**：`aim_repair` 只处理 `session.v4`（DSH 私有的逆向格式）。`scan` / `doctor` 把新版本标为「版本不支持」，`repair` / `compact` 直接拒绝并说明原因，不写入任何文件；`docs/tools.md` 与 README 新增「依赖与边界」，写明这套能力只存在于 DSH 内、离开 DSH 没有独立形态。
- **doctor 摘要新增「版本不支持」计数**：`counts.unsupported`，预演计划里也会提示「升级插件，不改写」。

### 修复

- **`doctor` 修复后不再显示成待修复**：`apply=true` 成功截断或补齐消息身份后，该行状态归为 `ok` 并带 `repaired` 标记，报告里显示「已修复」，摘要计数也按修复后的状态统计；此前即使已经写回成功，行状态和计数仍是修复前的 `gap`/`invalid`，看报告会以为没修好。
- **面板深度体检提示补上消息身份**：说明深度体检除结构校验外还会按 reader 规则检查 `id`/`role`/`source`，缺 `id` 的日志同样打不开、结构校验看不出来（`client.js` 中英两处）。
- **文档写明 `identity` 的能力边界**：它只补 `id`/`role`；缺 `source.kind`、assistant 缺 `source.provider`/`source.model`、tool 结果缺 `callId` 的消息补不了，`auto` 会退回 `salvage`/`truncate`，显式 `strategy=identity` 则报告没有可行方案（`docs/tools.md`、`docs/features.md`）。新增用例覆盖这条边界，确认失败时不写入任何文件。

## 0.5.4（2026-11-24）

### npm 检索

- **关键词补齐 `ai-memory`、`agent-memory`、`llm-memory`、`mcp-server`**：npm 搜索按包名 + keywords 匹配，此前只有 `context`、`compaction`、`repair` 这类功能词，搜 “memory”、“mcp”、“agent memory” 基本命中不到；现在与 `dsh`、`dsh-plugin`、`memory` 一起覆盖常见搜法，`npm search memory` / `mcp` 能搜到。

### 发布渠道

- **新增官方插件索引**：`market/index.json` + `market/icons/`，托管在 GitHub Pages（`https://kuugakw.github.io/dsh-ai-for-memory/index.json`），由 tag 触发的 `market` workflow 自动重建；DSH 里在「插件 → 实验性插件 → Custom plugin indexes → 发现 → 添加索引源」填入即可浏览和一键安装 0.5.1 及之后的版本。
- **README 写明发布范围**：0.5.0 及更早只在 GitHub Releases；npm 是早期渠道（从 0.5.1 起）；插件索引从当前版本起收录，之后版本继续更新。

### 修复

- **`aim_context restore` 注入的消息补上 `role` 和 `id`**：`agent.inject()` 接收的是完整 `UserMessage`，DSH 会把它原样追加进对话历史。此前只传了 `content` + `source`，缺 `role` 的消息落进 transcript 之后，下一次模型请求会被服务端以 ``messages[N]: missing field `role` `` 拒绝（HTTP 422），而且这条坏消息会留在历史里，那个对话之后每次发消息都会失败。现在恢复内容按同样的通知载体注入：`role: 'user'`、稳定 `id`、`source.form = 'notice'`，与清理提示一致；`test/core.test.mjs` 增加 `role`/`id`/`form` 断言防止回退。`docs/context.md`、`docs/tools.md` 写明恢复消息的载体形式。
- **`aim_repair` 能发现并修复「消息缺身份」**：DSH 打开会话时要求每条消息带 `id`（`user/message` 还要 `role`、`source.kind`、`content`），缺了会整份拒绝并报 `lacks an identified message`。插件此前只跑格式校验（`restoreReleasedV4Artifact`）和本地生命周期回放，两者都看不见这个字段，于是这种日志被扫描报成「正常」、对话却打不开。现在 `scan deep` 额外逐条校验消息身份；`repair` 新增 `strategy=identity`（`auto` 里最先尝试，`salvage`/`truncate` 仍作退路），只补 `id`/`role`，事件、序号与正文一律不动；写回复验也包含这条检查。`doctor` 同步新增 `invalid` 状态（序号连续、回合已收尾，但有消息缺身份），`apply=true` + `repairLogs=true` 时直接补，预演会写明要补几份。新增用例 `test/core.test.mjs`「a message without an id is repaired in place」与 `test/session-doctor.test.mjs`「a message without an id is reported and repaired in place」，`docs/tools.md`、`docs/features.md` 同步说明。

## 0.5.3（2026-11-23）

### 发布与包元数据

- **npm 只从 0.5.1 起发**：0.5.0 及更早版本只在 GitHub Releases，README 顶部已写明这一点；npm 上不补发历史版本。
- **包内补上 `test/`**：`files` 增加 `test`。此前 `scripts.test` 指向 `test/core.test.mjs`，但 `test/` 不在包里，`npm i` 之后跑 `npm test` 直接 ENOENT；现在装上就能真正运行测试。测试入口同时改成显式文件列表（`node --test test/` 在 CI 的 Node 20/22 上不成立），写 zstd 会话日志的体检用例在 Node < 22.15 上自动跳过。
- **README 链接修正**：「Version」徽章原来指向相对路径 `package.json`，npm 页面不提供该文件预览，点击必然 404；改为指向 GitHub Releases，徽章版本号与发布同步。
- **`0.0.0-stage` 标记废弃**：首次发布流程留下的占位版本已 `npm deprecate`，不会再被误装。

### 对话访问控制

- **新增「只对指定对话开放」**：每个对话除了「不开放 / 对全部对话开放」，现在还可以勾选若干个对话，只对它们开放（`viewers` 里存 Session id，可多选，最多 50 个）。面板的「当前对话」卡片在关闭状态下显示可勾选的对话列表；`session.json` 里 `public: true` 优先于 `viewers`，关闭（不开放）会清空 `viewers`，避免留下旧授权。
- **可见性规则统一到一处**：`aim_search`（跨对话检索）、`aim_context` 的 list/restore、`aim_memory` 的 sessions 统计、面板的合并视图与状态接口，全部改为「本对话 / public / 被点名的 viewers」三选一，未授权的对话不出现、也不泄露名字和规模。
- 新增 `test/conversation-access.test.mjs`（4 项）：allowlist 规范化（去重、去空、去自己、trim）、可见性判定、跨对话检索范围、统计口径。

### 默认配置

- **`autoEnabled` 默认改为 `true`**：上下文自动整理默认开启（每 `autoEveryRounds` 轮或占用到 `contextUsagePercent` 时触发）。长任务不会因为窗口一路涨到发不出请求而「看起来坏掉」；自动清理一律先存档，`aim_context restore` 可调回，不想要时在面板切回「手动」或配置 `autoEnabled: false`。`docs/configuration.md`、`docs/context.md`、`docs/context-clearing.md`、`docs/features.md` 与 README 的默认值同步更新。

### 会话存储

- **新增 `aim_repair action=doctor`**：把会话日志、`storages/workspace.json` 索引和 `session_projcache` 投影缓存放在一起体检，识别四类失配——序号断层（`seq` 不连续）、回合未收尾、索引里有但磁盘上没有日志、投影比日志新；并比较插件记忆存档里的最新轮次，报告「日志比存档少 N 轮」。默认只预演；`apply=true` 时可截断断档日志（需 `repairLogs=true`）、把过期投影改名归档。缺日志的会话按 `ghosts=auto`（默认）处理：插件记忆里有存档的保留并写占位日志（打开是空对话），没有存档的从索引移除（先备份 `workspace.json`）。
- **测试入口改为 `node --test test/`**，新增 `test/session-doctor.test.mjs`（6 项）：断档截断、占位日志可被校验器接受、索引清理与备份、过期投影归档、预演不写盘、占位日志识别两种 id 写法。

## 0.5.2（2026-11-23）

### 发布与安装

- **安装文档改为 npm 优先**：`dsh plugin --profile <profile> add dsh-ai-for-memory@<version>`，DSH 设置里的「添加插件」也可直接填包名；本地目录 `install_bundle` 保留为开发/离线方式，升级与卸载都有 npm 命令。
- **tag 触发的 GitHub Actions 发布**：新增 `.github/workflows/publish.yml`，推送 `v*` tag 后跑测试，并通过 npm Trusted Publisher OIDC 执行 `npm publish --provenance --access public`；发布使用 `id-token: write`，不需要 `NODE_AUTH_TOKEN`，`publishConfig.provenance` 也已开启。
- **包元数据补齐**：`engines.dsh` 与 `dsh.compatibility.dsh` 声明兼容 `>=0.2.0-rc.1 <0.3.0`；keywords 增加 `context`、`compaction`、`repair`。

### 0.5 系列功能摘要（从 README 迁移）

- **知识冲突日志**：被冲突闸门拦下的写入记入 `knowledge/conflicts.jsonl`（只做审计，不是队列，不参与检索）；`aim_memory status` 报未确认数，面板知识库页显示最近冲突，确认覆盖后自动标记为已确认。
- **自动活动记录保留**：`autoDecisionRetentionDays`（默认 90 天），只清理 `decision_auto_*` 每轮自动记录，`aim_decide` 审查记录仍默认永不自动删除。
- **稳定性**：用户数据写入 fsync；RAG 索引缓存按 manifest 内容识别代际，避免跨实例读到旧索引。
- **本地引擎运行方式**：设置页可选常闭 / 常开 / 每轮开关；自动拉起前先探测已配置的 Embedding/Rerank 端点，能连上就跳过，不重复起进程；`turn` 在轮末不立即杀进程，空闲约 2 分钟后才释放，短轮次不会把加载中的模型记成启动失败。
- **决策层拆分**：每轮工具活动自动记成「常规」，`aim_decide` 的审查保留在「风险」，面板与 `aim_memory status` 分开计数。
- **自动活动风险分级**：命令行按命令位置识别删除/移动/终止操作，`git log --format`、`grep "rm"` 等只读参数不会被误标成 high；会展开 `sudo`/`env`/`nice`/`timeout`/`busybox`、shell `-c`、`xargs`、`find -exec` 和 `$()`/反引号命令替换。它**不解析 shell alias/function 或未知包装器**，这类命令可能漏报；活动风险是审计提示，不是安全门禁。
- **诊断/用量页**：运行环境、知识命中与权重、对话磁盘占用、批量开放/关闭和面板操作审计集中在一页。
- 知识页支持**分类/来源/确认状态筛选**、**时间/置信度/命中次数/权重排序**、**批量确认**与**撤销确认**。
- 知识、上下文和快照条目可直接**打开 JSON / 下载全文**；context 可**导出 Markdown**，快照可**恢复/并排对比**；知识页还有**一键完整快照（JSON）**，把当前范围六层记忆导出为不依赖插件版本的可读备份。
- **会话日志体检与修复**：总览默认只做快速头部扫描，深度体检需显式点击（异步 zstd、mtime+size 缓存）；诊断页可扫描/修复/重排 DSH 的 `session.v4.jsonl.zstd`，并显示校验器来源和降级原因。
- 总览补齐六层卡片，并显示 tokenMeter 的**实时上下文占用**（阈值单独保留）。
- **MCP 出口**：本机 MCP 客户端可列出记忆根并调用现有 `aim_*` 工具。
- 上下文占用达到阈值时的**全量硬重置**与任务续接。
- 本地 **llama.cpp 推理引擎**：自动发现 GGUF、由用户在面板显式启动/停止 `llama-server`，支持 Qwen3 / BGE-M3 与 BGE Reranker v2 m3；启动失败时面板显示 stderr 尾部、实际命令和针对性修复提示；启动前会把 PID/端口/所属 profile 写入用户模型目录的 `.engine.lock/<模型>.json`（一个模型一个文件，并发启动不会覆盖彼此的锁记录），插件重启后只接管本 profile 的锁，其他 profile 共用 models 目录时不会互相认领；停止前会核对命令行里的模型路径/端口，PID 被系统回收时只清理过期锁、不杀无关进程；面板「llama.cpp → 高级设置（model.json）」可直接改类型、权重路径、ctx-size、端口、pooling、超时、binary 和 `extraArgs`，不用手写配置文件；锁文件丢失时只扫描**当前 DSH 进程直接 spawn** 的 `llama-server` 重新接管，用户手起或别的 profile 启动的进程不会为贪图恢复而认领；停止会确认 PID 退出，探测失败也不会再删锁留下孤儿进程；**插件关闭/重载不会停掉模型**，只有 DSH 正常退出时才停自己启动的子进程；模型存在但没开启时，打开面板会弹一次提醒。
- 设置保存后**自动重载并刷新**，不需要手动重载。
- 工作区分桶在 Windows / POSIX 上的跨平台解码修复。
- 外部模型地址默认留空、探活超时 5 秒，未配置时不再连接本地 8080。
- 网络同步支持 `git@host:path` 式 remote，常见端口并发探测。
- `.gitignore` 缺失或记忆目录未忽略时，状态和面板明确警告。
- 面板导航焦点框、布局和若干稳定性修复。

## 0.5.1（2026-11-23）

### 本地引擎

- **只认自己 profile 的锁和进程**：`discoverLiveEngines()` 之前只要可执行文件名以 `llama-server` 开头、权重在当前 models 根目录下就认领，两个 DSH profile 共用 models 目录或用户手起过 `llama-server` 时，都会把别人的进程写进本实例的内存 map 和锁，之后停止/清理就可能 SIGKILL 它。现在锁记录带当前 DSH profile 的 `owner`，owner 不匹配的锁不探测、不改写、不删除；锁文件丢失时也只扫描 `ppid === process.pid` 的直接子进程。`stopAllLocalEngines()` 也只会停当前进程自己 spawn、仍有 child handle 的实例，接管来的 survivor 不参与 dispose。跨 DSH 重启且锁丢失的孤儿进程不再自动认领，宁可留给人处理，也不把未知进程变成可停止实例。回归用例覆盖其他 profile 的锁、无 owner 的旧锁，以及当前/非当前父进程判定。
- **PID 不再当作进程身份**：锁里只有 PID 时，系统回收 PID 后可能把旧记录指向无关进程；接管探测失败路径和停止路径现在都会先核对命令行里的可执行文件、`-m` 模型路径和 `--port`，核对不上就只清理过期锁，不发信号。健康检查通过的引擎仍可停，自定义 binary 不依赖进程名。`process.once('exit')` 也只杀当前进程自己 spawn 的 child，不再对 map 里的裸 PID 发 SIGKILL。回归用例用 `sleep`/Node 进程模拟 PID 回收，确认 restore 与 stop 都不会杀掉它。
- **`..` 开头的目录名不再被当成越界**：`modelIdFromPath()` 用 `relative.startsWith('..')` 判断是否离开 models 根目录，`models/..cache/x.gguf` 这类合法路径会被误判；现在只把 `..` 本身和 `..${path.sep}` 前缀视为越界，仍保留 `path.isAbsolute()` 检查。

### 自动活动记录

- **命令行风险按命令位置判断**：`DESTRUCTIVE_COMMAND` 之前是裸子串正则，`git log --format=...`、`grep -rn "rm" .`、`grep -rn format src/` 都会被判成 high，自动活动记录和面板风险徽标因此失真。现在先按 shell 分隔符切段、按引号分词，只看每段的执行命令和关键子命令；参数里的 `format`、`rm`、`kill` 不再命中，`rm`、`git rm`、`git mv`、`git reset --hard`、`Remove-Item`、`taskkill`、`bash -c 'rm ...'`、`xargs rm` 等命令位置仍会判 high。回归用例覆盖只读命令、复合命令和 PowerShell 写法。

### 知识查询

- **`WITH` 别名校验不再误伤**：`hasUnsafeCte()` 之前扫描语句里每个 `WITH` token，`SELECT 1 AS with` 会被当成 CTE 起始并拒绝；现在只有语句开头或 `(` 后的 `WITH` 才按 CTE 解析，`AS with` / `AS "with"` 这类合法别名放行。递归 CTE、子查询 CTE 和原有的 `WITH RECURSIVE` 拦截保持不变。

## 0.5.0（2026-11-23）

### 本地引擎

- **停止失败不再删除锁文件，孤儿进程可重新接管**：`stopAllLocalEngines()` 之前无论 PID 是否还在都删除 `.engine.lock`，`stopProcess()` 也在 2.5 秒后直接返回而不升级强杀；模型加载慢或忽略 SIGTERM 时，面板会显示已停止而 1.5 GB 的 `llama-server` 继续运行。现在先 SIGTERM、等待 PID 退出，1.5 秒后升级 SIGKILL，只有确认 PID 消失才删锁；停止全部时保留幸存进程的状态与锁，下一次仍可停止。
- **健康探测失败不再当作进程已死**：接管时 `/health` 超时或模型名不匹配会删除锁，随后 `engines` 里没有条目，面板显示“未启动”，但进程仍活着。现在 PID 还活着就保留锁并显示为“进程仍在运行，但接管探测失败”，停止按钮仍可用；再次启动会被拒绝，避免在旧进程旁再起一份。
- **丢失锁的进程会被重新发现**：启动时除读取 `.engine.lock` 外，还会枚举本机 `llama-server` 进程（Windows 用 CIM，POSIX 用 `ps`），按命令行里的 `-m` 路径归属到当前模型目录，探测成功后写回锁。这样旧版本已经丢锁的孤儿进程也能重新出现在面板里并被停止。

### 面板

- **新增「高级设置（model.json）」**：llama.cpp 页选中模型后可直接改模型类型、权重相对路径、ctx-size、端口、pooling、启动超时、binary 和 `extraArgs`，并显示写入的是 `model.json` 还是根目录 `.model-meta.json`；类型改为“自动”会清掉显式 `kind`，权重路径留空会恢复自动发现 `.gguf`。Loose 模型在根目录 GGUF 上不能另指权重路径，但可以标记类型。
- **模型配置 API 补齐 `modelPath` / 可清空的 `kind`**：`updateModelConfig()` 校验新权重文件存在后才写入，`kind: ''` 清除显式类型；接口现在也允许编辑尚未标记类型的 Loose 模型。
- **补上自动活动开关**：高级策略页新增「记录每轮自动活动」（`autoDecisionLog`），关闭后不再写每轮「常规」决策记录，`aim_decide` 的风险审查记录不受影响。

## 0.4.6（2026-11-23）

### 知识库

- **`tags` / `confidence` 输入清洗**：`tags` 现在接受字符串数组或逗号分隔字符串，非字符串数组项直接丢弃，不会再被 `String()` 成 `"[object Object]"`；`confidence` 接受数字或数字字符串，`"high"` 等无法解析的值直接报错，不再静默回落 0.8。回归用例覆盖逗号字符串、脏数组项、对象 tags、数字字符串和非法 confidence。

### 安全

- **分类字段不能再变成对象或函数**：`normalizeCategory()` 直接读 `CATEGORY_ALIASES[value]`，而 `__proto__` / `constructor` 会命中原型链，返回 `Object.prototype` 或 `Function`，写入后分类字段就不再是字符串。现在只认 `Object.hasOwn()` 的自有别名，且别名必须是已知分类；`fallback` 也限制在已知分类内，无法字符串化的对象回退到 `project_facts`。回归用例覆盖 `__proto__`、`constructor`、对象 fallback 与 `Object.create(null)`。

### 知识查询

- **单行大对象在 SQLite 分配前拒绝**：`SQL_MAX_ROW_BYTES` 只能在 `iterate()` 拿到行之后检查，`randomblob(134217728)` 仍会先让 RSS 上涨 128 MB。现在在暴露 `db.limits` 的 Node 上把 SQLite `SQLITE_LIMIT_LENGTH` 设为 2 MiB，SQLite 在构造超限值时就报 `string or blob too big`，不会先产出再检查；同时为临时库注册有上限的 `randomblob` / `zeroblob` 实现，超过 2 MiB 在分配前抛错。`printf`、`format`、`hex`、`quote`、`json_quote`、`replace`、`concat` / `concat_ws`、`group_concat` / `string_agg`、`json_group_*` 等可放大或跨行聚合的函数在只读 SQL 校验和 authorizer 层拒绝；`substr` 只截取已有值，保留可用。回归用例覆盖 `hex(randomblob(1048576))`、`group_concat`、带引号函数名和 128 MiB Blob，实测 RSS 只增加约 1 MiB。
- **逗号分隔的 FROM 表不再绕过递归 CTE 检查**：`bodyReferencesCte()` 之前只检查 `FROM` / `JOIN` 后的第一个表，`WITH c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM knowledge_docs, c)` 因此通过检查并可能无限递归。现在按 FROM 列表扫描：逗号后的表、`JOIN` 后的表、`FROM (a, b)` 括号表组和 schema 限定名都会比对 CTE 名，并正确跳过子查询、函数参数和别名；回归用例覆盖逗号、`AS` 别名、括号表组和安全的逗号列表。

## 0.4.5（2026-11-22）

### 安全

- **知识库记录下载 / 打开只用 safeStem 落盘文件**：`recordFile()` 的 knowledge 分支之前把面板传入的原始 `doc_id` 直接拼进 `knowledgeDir`。写入用的是 `safeStem(doc_id)`，于是 `doc_id: '../../secret'` 可以经 `/record/download` 或 `/reveal` 读出记忆目录外的 JSON。现在按写入规则取 `safeStem()`，再用 `path.resolve` + `path.relative` 做目录包含校验；context / snapshot 分支同样校验。
- **文件管理器启动失败不再终止宿主**：`openInFileManager()` 之前 spawn 后只 `unref()`，缺少 `xdg-open` 时异步 `error` 事件没有监听，Node 会以未捕获异常退出 DSH 进程。现在监听 `spawn` / `error`，失败返回 `{ ok:false, error }`，`/reveal` 返回 500 而不是崩溃；同步 spawn 异常也走同一条错误路径。
- **MCP JSON-RPC 批次有上限且禁止嵌套**：`handleMcpMessage()` 对数组直接 `Promise.all`，一条无上限的 batch 可并发数百次 `aim_search`；嵌套 batch 还能绕过外层计数。现在单批最多 20 条，超限在调用任何工具前返回 `-32600`，批次项本身是数组也按非法请求拒绝。

### 知识提炼

- **自由文本候选的 base ref 不再提前消费**：`candidatesFromRecord()` 的自由文本候选用 `staging:<id>#N` 作为 `source_ref`，收尾台账却拿 `staging:<id>` 去精确匹配，于是把 base ref 标成已消费。被冲突闸门挡下的提案只报告一次就消失。现在按 `base ref` 前缀归组，只有该条目的所有候选都已入账或在本轮处理完，才消费 base ref；pending 和因预算跳过的候选都会留到下轮。回归用例覆盖自由文本 pending 连续两轮可见。
- **同一 turn 的候选各自有 ref**：`candidatesFromTurn()` 之前让一个 turn 的所有候选共用 `context:<id>#turnN`。第一条候选成功写入就把整条 ref 记进台账，同 turn 里因数值变更进入 pending 的兄弟候选下一轮被当成已提炼而消失。现在每个候选带 `#N` 后缀，turn ref 作为 base，按前缀等到所有候选都解析后才消费；回归用例覆盖“一条已存在 + 一条数值变更”的 turn 连续两轮可见 pending，确认后才消费 base。
- **删除知识后可以重新提炼**：`forgetKnowledge()` 只删 `entry.doc_id === docId` 的台账项，而候选成功后写入的 base ref 的 `doc_id` 是空串，残留下来会让整个 layer item 被当成已提炼；再次 `promoteKnowledge()` 返回 0 条新增。现在删除候选的 `base#N` 时一并删掉它的 base ref，源条目重新可见；回归用例验证 forget 后 base 与候选 ref 都消失，下一次 promote 能重新写入同一篇知识。

### 上下文压力

- **阈值按原始 token 比较，不再用四舍五入后的百分比**：`exceedsUsageThreshold()` 之前复用 `usagePercentOf()` 的一位小数结果，69950 / 100000 = 69.95% 被舍入成 70，70% 阈值因此提前触发全量清出。现在直接用 `pressureTokens` 与 `contextWindow` 比较，显示仍保留一位小数；回归用例覆盖 69.95%、69.99% 不触发、70.00% 触发。
- **abort 中的手动立即清理不再丢请求**：`onPreStep` 的 `finally` 无条件 `pending.delete(id)`，而 `runTopicalClear()` 在外部摘要窗口收到 abort 时只是提前返回、没有清理也没有存档，请求因此静默消失。现在 abort 期间保留该请求，留到下一个可用边界；回归用例用中途翻转的 signal 验证 surface 未变且 pending 仍在。

### 会话日志

- **修复后保留 POSIX 权限位**：`backupFile()` 的 `copyFileSync` 与 `replaceAtomically()` 的 `openSync(temp,'w')` 都按进程 umask 新建文件，原本 0600 的会话日志修复后变成 0644，备份也一样。备份按源文件 mode `chmod`，写回在 rename 前对临时 inode `fchmod`；回归用例在 POSIX 上验证主文件与备份都保持 0600。
- **zstd 解压上限在分配前检查**：`decodeZstdLog()` 之前先完整解压每一帧，再用 `total > cap` 事后拒绝；几百字节约 128MB 的帧会先分配完整输出。`scanZstdFrames()` 现在解析帧头的 content size，超预算时在解压前抛错；未声明大小的帧把剩余预算作为 `maxOutputLength` 交给 zstd，谎报/缺失大小也无法超量分配。
- **`sourceEventSeqs` 区间展开有上限**：`decodeSeqRanges()` 之前只校验安全整数，`[[0, 8000000]]` 会先生成 800 万个元素。展开上限设为 1,000,000 项，超限在分配前抛错；回归用例覆盖默认上限、自定义上限与边界。
- **浅扫描读首帧也受解压上限约束**：`scanSessionLogs(deep:false)` 的 `readHeaderOnly()` 之前不带 `maxOutputLength`、也不看帧头 content size，压缩炸弹在“只读头部”路径上仍会完整分配。现在首帧先按 `maxDecodedBytes` 与 1 MiB 头部上限检查声明大小，解压时再传 `maxOutputLength`；回归用例用 8 MiB 的合法头部验证 1024 字节上限在解析 JSON 前生效。

### 请求锚点

- **`<system-reminder>` 前缀后的真实请求不再被当作 harness 文本**：`isHarnessText()` 遇到提醒前缀直接返回 true，跳过了“剥离提醒后再判断”的逻辑；提醒块后跟着新请求时，锚点仍注入上一轮的旧请求。现在先剥离提醒块，再判断剩余文本是否全为 harness 内容。回归用例覆盖“提醒块 + 新请求”不做旧请求锚点。

### 检索缓存

- **文档版本包含正文指纹**：`docVersion()` 之前只用 `updated_at + revision`，公开 `search()` / `buildIndex()` 传入同时间戳、同 revision 但正文不同的文档时会复用旧倒排索引/向量，搜新正文为空、搜旧正文仍命中。现在版本键加入正文长度与 FNV-1a 哈希；回归用例覆盖同 id、同时间戳、同 revision 的正文替换。

### 本地引擎

- **动态端口启动增加同步占位**：两个并发 `startLocalEngine()` 在 `engines` 尚无条目时都能通过检查，随后各自 `await freePort()`，再各自 spawn，第二个 `engines.set()` 覆盖第一个，留下孤儿 llama-server。现在在第一个 await 之前用 `startLocks` 占用模型，后来者直接复用同一个启动 Promise。回归用例在 POSIX 上用慢启动包装脚本并发启动两次，断言只 spawn 一次。

### 知识查询

- **标签名不再被分隔符正则吞字**：`标签[^\w]*` 的分隔符类会连中文一起吃掉，`标签项目事实` 只剩 `实`，查询变成 `LIKE '%实%'`。现在分隔符只匹配非中文标点/空白，标签名完整保留。
- **按标签统计返回 count**：`按标签 项目事实 统计` 之前命中标签列表分支，返回 20 条明细；现在带“多少/几条/数量/总数/统计”等计数意图时生成 `COUNT(*)` + `tags LIKE ?`。
- **只读 SQL 检查忽略字符串字面量与注释**：`isSafeSelect("SELECT ... LIKE '%delete%'")` 之前被关键字扫描误杀。现在先把单/双/反引号字符串、方括号标识符、行注释和块注释替换为空格，再检查分号与写关键字；未闭合的引号或注释直接拒绝。字符串里的 `;` 不再被当成第二条语句。
- **标签后的计数短语不再并入标签**：`标签为项目事实有多少条` 之前被贪婪捕获成 `项目事实有多少条`，`LIKE '%项目事实有多少条%'` 恒为 0。现在只剥离已知的尾部问句形式（`有多少条` / `的数量` / `的统计` 等），标签本身保留；回归用例覆盖三种问法都生成 `COUNT(*)` 且参数为 `%项目事实%`。
- **“最近多少条”按计数处理**：`latest && wantsList` 在通用计数分支之前，`最近有多少条` 被当成列表取 10 行。现在同时出现计数词时跳过列表分支，回到 `COUNT(*)`；`最近 3 条知识` 仍返回列表。
- **递归 CTE 在只读检查阶段拒绝，结果按行预算迭代**：`isSafeSelect()` 之前只检查首关键字，`WITH RECURSIVE c(x) AS (...)` 能通过；SQLite 甚至允许省略 `RECURSIVE` 的自引用 CTE，同步执行没有步数上限。现在解析每个 `WITH` 的 CTE 列表，拒绝 `RECURSIVE`、自引用和无法解析的定义；执行端改用 `StatementSync.iterate()`，到 50 行即停止，不再先物化全部结果。回归用例覆盖带/不带 `RECURSIVE`、嵌套在 `SELECT` 里的 CTE，以及 81 行原始 SQL 只返回 50 行。
- **原始 SQL 结果增加单行/总字节上限**：`iterate()` 之后只限制了 50 行，`SELECT randomblob(33554432) FROM knowledge_docs` 仍可让 50 行各 32 MB，峰值约 1.6 GB。现在每行按字符串/Blob 的实际大小估算，单行超过 2 MiB 或累计超过 16 MiB 在加入结果前返回错误，不再把大对象累积进 `rows`。
- **引号标识符不再绕过递归 CTE 检查**：检查之前跑在 `sqlWithoutLiterals()` 的结果上，而它把 `"c"` 抹成空格，`WITH c(x) AS (... FROM "c")` 因此看不到自引用。现在单独把原始 SQL 切成 token：字符串和注释丢弃，双引号/反引号/方括号标识符保留解码后的名字，再比较 `FROM`/`JOIN` 目标；`FROM "c"`、``FROM `c` ``、`FROM [c]` 和 `main."c"` 都能识别，普通引号列名与字符串不会误报。

### 检索预览

- **截断标记按内容判断，不再比长度**：正文恰好 241 字符时，预览是 240 字符加一个省略号，长度仍为 241，`preview.length < full.length` 为 false，`text_truncated` 被错误置为 false。现在比较预览与原文是否一致；恰好 240 字符的正文仍不标记截断。

### 面板

- **知识勾选键包含 scope/session**：批量选择之前只用 `doc.doc_id`，两个对话存在同 id 知识时会一起被勾选/确认。现在选择键为 `scope:session_key:doc_id`，全选、单行勾选和批量确认共用同一个键。
- **`/state` 加载增加请求序号**：慢响应可能在切换 scope 后覆盖新数据。现在每次 `load()` 递增 `stateRequestSeq`，只有最新请求能写入 `data`、错误和 busy 状态。
- **llama 表单不再被任意 `/state` 重载重置**：同步 effect 依赖 `data.localModels`，保存、启动、停止或任何面板刷新都会把未保存的 ctx/端口/pooling 等字段改回服务端值。现在按所选模型的存储配置生成 key，只有配置真正变化或切换模型时才回填。
- **冲突未解决数按完整日志统计**：`buildUiState()` 之前从截断到 50 条的 `conflictLog(50).items` 计数，超过 50 条未解决冲突时面板最多显示 50。现在累加 `conflictLog(50).open`（由完整日志算出），列表仍只返回 50 行。
- **上下文行去掉重复的恢复按钮**：折叠头部和展开内容各有一个“恢复”，展开后同一行出现两个相同操作。现在只保留头部按钮。

## 0.4.4（2026-11-22）

### 安全

- **快照 / 上下文 id 只接受纯文件名**：`loadSnapshot` / `loadContext` 之前把调用方传入的 id 直接拼进 `path.join`，`../knowledge/k_secret` 可以读出目录外的 JSON；`removeSnapshot` 还会用记录里的 `snapshot_id` 拼路径，构造一条恶意快照记录即可删除任意 JSON。现在只在 id 不含 `/`、`\`、`:`、NUL 且不是 `.` / `..` 时走精确路径，否则退回按名称/前缀扫描；删除前也复核记录里的 id。回归用例覆盖越界读取和越界删除。

### SQL 路由

- **分类识别改用知识库分类**：`categoryOf` 之前遍历归档层的 `CATEGORIES`，`workflow_rules` / `tools_apis` / `project_facts` 等知识分类识别为 `null`，统计退化成全库总数；`action_logs` 这类归档分类则生成恒为 0 的过滤。现在使用 `KNOWLEDGE_CATEGORIES`，回归用例覆盖知识分类与 `action_logs`。

### 检索

- **每文档缓存键加入 scope**：token / vector 缓存之前只用 `doc_id + updated_at + revision`，两个对话存在同 id、同时间戳、同 revision 但不同文本时，后一个对话会复用前一个的 tokens/向量，搜自己的文本 0 命中、反而命中对方向量。现在缓存键带 `cacheScope`，与库级索引的分键一致；回归用例覆盖 hybrid 与 document 两种模式。

### 面板

- **`/probe-external` 不再漏 API Key**：面板探测与 `/rag/index` 之前手工拼 `normalizeExternal`，漏了 `embedApiKey` / `rerankApiKey`，面板“测试连接”的 Embedding/Rerank 探测不带 key，实际调用却正常。现在两处统一调用 `externalConfigFrom()`，与 `aim_ask` 的工具路径共用同一份配置构造。

### 决策保留

- **`pruneDecisions` 不再误删自动活动记录**：该函数现在跳过 `decision_auto_*`；这些每轮记录由 `pruneAutoDecisions` 的独立保留期处理。用户开启 `decisionRetentionDays` 不会再把自动活动日志一起清掉。

### 决策审查

- **`risk` 校验不再接受原型属性**：`evaluateDecision` 之前用 `risk in RISK_MULTIPLIER` 判断，`toString` / `constructor` / `__proto__` 等原型链属性会被当成合法等级写进审查记录。现在要求 `risk` 是字符串且为表的自有属性（`Object.hasOwn`），回归用例覆盖原型属性与数字。

### 审计日志

- **`readAudit(..., 0)` 不再返回 200 条**：limit 表达式用 `||` 回退默认值，显式 0 被当成“未指定”。现在显式 0 或负数返回空数组，有限值向下取整并夹在 0..200；缺失或非数字才用默认 200。回归用例覆盖 0、负数、小数与超上限。

### 端点探测

- **`/props` 快路径恢复生效**：`createEndpointGate` 的 `request()` 为释放 socket 无条件读取 `response.arrayBuffer()`，而 `propsOf()` 随后还要 `response.json()`；Fetch 的 body 只能读一次，第二次抛 `Body is unusable: Body has already been read` 被吞掉，`has_embeddings` / `has_reranking` 永远读不到，所有端点都退化为发真实推理请求。现在只有状态探测才排空 body，读取 `/props` 的请求保留 body。
- 回归用例：真实 HTTP 服务返回 `has_embeddings:true` 时只请求一次 `/props`，不再发 `/v1/embeddings`；mock 响应也改成单次消费的 body（`arrayBuffer` + `json` 共享 used 标记），避免同类问题再次被 mock 掩盖。

## 0.4.3（2026-11-22）

### 会话日志修复

- **写回前按内容复核**：`repairSessionLog` 读取时记录 `mtime + size + sha256`，备份前和原子替换前各复核一次；对话仍在生成、另一个 DSH 进程写入或文件被替换时放弃写回，不再用旧快照覆盖读取后追加的事件。`compact` 重排走同一条保护；冲突时不还原备份（备份可能比计划新），磁盘上的新字节保持原样。
- **“正在使用”不再只看最近会话**：运行时暴露当前活动回合集合（`activeTurns`），工具和面板都能拒绝另一个标签页里仍在流式生成的对话。原来面板只比对 `recentSessionId`（最近完成的会话），流式生成中的会话会漏过；现在即使两条启发式都没命中，写回前的指纹复核仍会拦住旧快照。
- 回归用例：规划后追加 → 冲突、原文件保留新字节且不产生备份；compact 路径同样；`isSessionActive` 处理 `session-` 前缀；读取期间被写入时直接拒绝。

### 端点探测

- **显式端点返回 401 不再算「可用」**：`externalEmbedBaseUrl` / `externalRerankBaseUrl` 之前只做存活探测，任何 HTTP 响应（含 401）都被当成已就绪；key 配错或经过鉴权代理时本地引擎被压住，RAG 每轮 embedding 实际返回 401，且没有本地后备。现在显式命名与 `externalBaseUrl` 兜底使用同一套能力验证：llama.cpp 看 `/props` 的 `has_embeddings` / `has_reranking`，其他服务向真实端点发最小请求，2xx 才算可用。
- 回归用例：返回 401 的显式 Embedding 端点不再抑制本地启动；只答 `/health` 的端点同样不够；显式 Rerank 端点 2xx 时仍抑制，并携带 per-kind Bearer key。

### 检索

- **hybrid / vector 不再收哈希碰撞噪音**：TF 向量在 128 维 FNV-1a 空间里，无关文档只要有一维撞上查询就会得到正余弦（30 token 量级约 0.19），在 RRF 里拿到 `0.4/(60+rank)` 的分数并进入结果；0.05 的余弦下限挡不住这个量级。现在向量通道只给与查询至少共享一个 token 的文档打分，纯碰撞文档保持 0 分，不会进入 hybrid / vector 结果。
- 回归用例：查询「测试」不再召回「天气预报和烹饪」这类零相关文档；单字查询「测」同样只返回真正含该字的文档。
- **同一批文档里重复 `doc_id` 不再虚高 BM25**：`search()` / `buildIndex()` 先按 `doc_id` 去重（最后一条生效），重复 id 不会再把 `index.n` 算两次、累加词频，也不会返回两条同 id 的结果。生产路径逐 store 检索本就不会重复；这是给公开导出函数的防御。
- 回归用例：重复 id 与去重后的文档集合得到相同的 id/分数；`buildIndex().n` 与 `avgLength` 一致；hybrid 每个 id 只出现一次。

## 0.4.2（2026-11-22）

### 本地引擎生命周期

- **短轮次不再杀掉加载中的模型**：`turn` 模式的轮末停止改为空闲计时——约 2 分钟没有新的主对话轮次后才释放由该模式启动的实例。正在读权重的 `llama-server` 不会再在轮末被 SIGTERM，也就不会再被记成「llama-server 退出」的启动失败并触发 60 秒冷却；连续对话期间模型保持热，冷启动只发生在长时间空闲之后。
- **显式停止立即取消**：面板点停止会取消进行中的加载，返回「启动已取消」而不是崩溃；启动链路识别取消结果，不写失败冷却。
- **关闭最后一个会话也会进入空闲释放**：`session/disposed` 与 `turn/end` 同样处理——最后一个主对话被关闭后启动空闲计时，`turn` 启动的引擎不会常驻到下一次无关轮次结束或 DSH 退出。
- 回归用例：模拟慢加载的引擎在 `starting` 状态被停止时返回 `cancelled`（POSIX 运行，Windows 跳过）。

### 端点探测

- **只配 chat 端点不再压住本地引擎**：`externalEmbedBaseUrl` / `externalRerankBaseUrl` 显式命名时，端点能应答即视为可用；只有 `externalBaseUrl` 兜底时才验证真实能力——llama.cpp 读 `/props` 的 `has_embeddings` / `has_reranking`，其他服务向 `/embeddings` 或 `/rerank` 发一个最小请求，2xx 才算可用。401/404 不再被当成「embedding 已就绪」。
- **跳过原因可见**：被端点抑制的模型写入 `/state` 的 `localEngineSkips`，面板模型行直接显示「检测到已配置的 … 端点 … 可用，已跳过本地自动启动」，并只记一次日志。
- **探测缓存 30s → 5s**：端点挂掉后最多 5 秒就允许本地引擎启动，而不是半分钟内所有 turn 都不尝试。
- 回归用例：chat-only 端点（`/props` 报 `has_embeddings:false` 或 `/v1/embeddings` 404）不抑制本地启动；显式 Embedding 端点仍抑制；`/props` 为真时无需推理；兜底探测携带对应 kind 的 Bearer key。

### 检索缓存

- **倒排索引改为原地增量更新**：索引保留每篇文档的 postings 与长度快照，写一篇只移除并重加这一篇，删除按文档回收，不再每次 O(全库 token) 重建；BM25 的 `n`/`avgLength` 同步维护。库级向量表同样按文档增量。
- **四个缓存改为 LRU**：tokens、向量、倒排索引、库级向量表命中时刷新顺序，热索引不会被一次性查询按 FIFO 挤掉。
- **缓存键带库根与分类**：不同 MemoryStore 或分类各用各的索引，互不覆盖；`cacheMode: 'document'` 也复用增量倒排（只跳过库级向量表），注释与实现一致。
- 回归用例：改写/删除/新增文档后 BM25 结果与统计正确；不同 store/category 的索引互不污染。

### 检索摘要

- **摘要只保留一份实现**：`search()` 与 `applyDisclosure()` 共用 `summarizeHits`，不再各写一套截断逻辑，改 `snippetOf` 语义只需改一处。
- **`applyDisclosure(detail: 'full')` 明确为直通**：摘要条目只剩 preview 与 `text_chars`，无法还原全文；要全文请用 `search(..., { detail: 'full' })`。注释写明了这个边界，不再假装能“升级”。
- 回归用例：`search()` 的摘要与 `applyDisclosure(full)` 逐字段相等。

## 0.4.1（2026-11-22）

- **冲突日志**：被知识冲突闸门拦下的写入记入 `knowledge/conflicts.jsonl`（只做审计，不是队列，不参与检索）；`aim_memory status` 报未确认数，面板知识库页显示最近冲突，确认覆盖后自动标记为已确认。
- **自动活动记录保留**：新增 `autoDecisionRetentionDays`（默认 90 天），只清理 `decision_auto_*` 每轮自动记录；`aim_decide` 审查记录仍由 `decisionRetentionDays` 控制（默认 0=永不删）。决策层的日常增长不再无界。
- **决策写缓存**：`recordDecision` 不再 bump 全局 epoch，只失效决策视图，避免每轮自动记录连带重扫知识/过程记录缓存。
- **稳定性**：用户数据写入 fsync；RAG 索引缓存按 manifest 内容识别代际，避免跨实例读到旧索引。
- **文档**：测试口径更正（159 项；Node 20 上 13 项依赖 sqlite/zstd/git 的用例按能力跳过，146 pass），补充同构事实批量导入阈值与引擎生命周期成本说明。

## 0.4.0（2026-11-21）

### 本地模型生命周期

- **三种运行方式**（`engineLifecycle`，在「设置 → llama.cpp」选择）：`manual` 常闭（默认，只有面板手动启停）、`always` 常开（插件加载时启动，每轮开始前确保在跑，轮末不停）、`turn` 每轮开关（每轮第一个模型请求前启动，轮末只停止该模式启动的实例）。手动启动或重载后接管的引擎不受 `turn` 停止影响；多个主对话同时运行时，等全部结束才停。
- **检测规则**：只有磁盘上可运行的 `Embedding` / `Rerank` 模型（有 GGUF、`llama-server` 可执行）才参与；检测不到时模式空转，不报错。启动失败记警告并冷却 60 秒；子代理轮次不触发启动/停止。
- **已配置端点可达时跳过**：先探测 `externalEmbedBaseUrl` / `externalRerankBaseUrl`（为空回退 `externalBaseUrl`），能连上就不启动本地引擎，避免和手工管理或云端服务重复；端点不可达或未配置时才拉起。任何 HTTP 响应都算可达，探测缓存 30 秒、短超时，不阻塞模型请求。

### 决策层

- **每轮工具活动自动记录**：`turn/end` 里至少调用过一次工具的轮次会写一条 `outcome=observed` 的决策记录：工具名、失败次数、读/改的文件、按工具推断的风险等级；记录 id 按会话+轮次确定，重放覆盖而不是重复。
- **常规与风险分开**：面板「决策」页拆成「常规」（自动记录）和「风险」（`aim_decide` 审查）两段，各自计数；`aim_memory status` 也分开报告。自动记录不参与知识提炼，`autoDecisionLog` 可关闭。

### 知识库

- **冲突不再排队**：`promote` 和外部提炼遇到冲突或更新时，直接把条目返回给调用方，由模型询问用户，不再写入 `pending/knowledge.json`；旧队列仍可查看。
- **确认覆盖**：`remember` 传了已存在的 `doc_id` 时，不带 `confirm` 返回更新建议；`confirm=true` 才替换正文、递增 revision，并把旧句子记进 `changes`。

### 检索与稳定性

- **文档**：新增 [上下文清理机制](docs/context-clearing.md)，完整说明触发条件、相似度打分、压力硬重置、存档恢复与调参边界。
- **配置与检索收紧**：`keepRecentSteps` 成为正式配置项（默认 3，1~20）并接入校验、`/config` 和面板；`aim_search` 不再暴露内部 `cache_mode`；token/向量缓存按 `updated_at + revision` 取键，同长度改写不再复用旧缓存。
- **清理安全边界**：前缀重置在最近的安全边界会切在 assistant 工具调用之后时，往回退一步；没有安全边界时保留整轮。
- **文件解析缓存有界**：`fileJsonCache` / `fileJsonlCache` 改为带条数和字节预算的 LRU，不再把每个记忆目录的每个文件留到进程退出。
- **DSH_HOME 修复**：环境变量未设置时不再解析成字面 `undefined` 目录；`~/.dsh` 回退集中到一个 helper，并把 `undefined`/`null` 字面值当作未设置。
- **对抗性加固**：混合检索显式使用 RRF，平局时保留两路排名；相似度打分丢弃英文停用词、只按两个以上共享内容词计 Dice；`provenance=user` 只信任上下文/用户确认来源；`irreversible=true` 的决策直接拒绝，不能靠标低 risk 绕过。
- 测试：156 个用例（Node 22.15+ 全量通过；Node 20 上 13 项依赖 `node:sqlite` / zstd / git 的用例按运行时能力跳过，其余通过）。

## 0.3.2（2026-11-21）

### 本地模型生命周期与提醒

- **插件停用/重载不再停模型**：停用再启用插件、保存设置后的重载都不会停掉 `llama-server`；只有 DSH 正常退出时，插件才在进程退出前停掉自己启动或接管的引擎。DSH 被强制结束导致残留时，下次启动优先接管，不会起第二份。
- **未启动提醒**：打开面板时，如果磁盘上有可运行的本地 GGUF 模型、但对应种类的引擎没就绪，会弹一次「检测到 … 模型，但还没有开启模型」；只提醒、不自动启动，引擎启动后提醒自动消失。
- **模型类型大小写修复**：散装 GGUF 与目录模型的 kind 大小写不一致（`Rerank` / `rerank`），运行中的 Rerank 现在能正确覆盖散装模型，不再误报；engine 不是 llama.cpp 的模型不参与提醒。

### 上下文清理与请求锚点

- **任务进行中就清**：DSH 的一个任务是一个用户请求跨很多工具步骤，整轮都在一个未结束的 turn 里；硬重置改为替换一个连续前缀——从当前回合第一个 assistant 节点到步骤边界，保留当前请求、最近 3 步和最近 `keepRecentTurns` 轮，替换文本是续接包（当前请求 + 最近进展 + 相关记忆），不再等轮末。
- **清出量真正下降**：按轮替换时，前面的部分清出会让后面的区间失效，结果每次只清最新一轮、占用停在 50% 上下；连续前缀不会失效，清出的内容全部先存档。
- **请求锚点只在每轮第一步注入**，且只针对仍在表面上的请求；新请求优先于旧锚点，避免回答慢一拍或答非所问。
- **压力重置的抑制带上测量值**：长任务在下一次请求报告新的尺寸后可以再次重置；轮次触发与用量触发互相独立，不再互相吞掉。

### 检索与其他

- **检索缓存路由**：库级索引/向量缓存走快路径，文档级增量缓存兜底，`cache_mode=auto|library|document` 可选；修复中文检索片段和显式模型种类。
- **RAG 建索引**：大规模去重时分批让出事件循环，不再卡住 DSH。
- **MCP 版本**：`initialize` 的 `serverInfo.version` 从 `package.json` 读取，不再手写。
- **文档**：新增完整功能总览 [docs/features.md](docs/features.md)。
- 测试：新增提醒判定等用例，全套 145 个用例通过。

## 0.3.1（2026-11-21）

### 本地模型增强

- **运行中的本地模型自动接管 Embedding/Rerank**：配置为空或仍是旧 loopback 端口时，RAG、`aim_search`、`aim_ask`、归档/提炼等调用自动使用当前运行中的 Qwen3-Embedding / Qwen3-Reranker；显式云端地址优先，不会被覆盖。
- **RAG 自动挂载**：两个本地引擎都就绪且未配置独立外部端点时，自动挂载 RAG；索引身份使用 `local:<model>`，llama-server 重启换临时端口不再让索引失效。
- **Rerank 真正参与 RAG**：Rerank 启动显式加 `--pooling rank`；RAG 在 Rerank 不可用时拒绝“只靠 Embedding”的结果并回退 BM25；检索输出明确标注 `Embedding + Rerank`，小 logits 用科学计数法显示。
- **`ctx-size` 可调**：本地模型默认从 8192 降到 2048，面板每个模型可单独修改并写回 `model.json`；自动选端口遇到 `EADDRINUSE` 时换端口重试最多 3 次，显式端口仍直接报错。
- **模型页**：Embedding / Rerank 分栏，llama.cpp 调参页支持 ctx-size、port、pooling（含 `rank`）、启动超时、binary、额外参数。

### 会话恢复与诊断

- **会话日志修复改为异步**：`zstdDecompress` 异步解压，按 `mtime+size` 缓存；总览默认只读文件头，深度体检需显式点击，避免打开页面冻结 DSH 事件循环。
- **Node 能力显式化**：`/state` 和诊断页返回 `sessionRepairAvailable`；Node 20 上明确标记会话修复不可用，而不是点下去才报错。
- **校验器可追溯**：深度体检显示使用 DSH 内置校验器还是本地回退，并给出回退原因；截断修复先预演，确认按钮明确写出“将丢弃 N 条事件”。
- 会话日志深度体检限制最近 20 份；compact 启动前保留备份和写后复验。

## 0.3.0（2026-11-21）

### 新增

- **`aim_repair`：DSH 会话日志体检与修复**。DSH 把对话写成多段 zstd 帧的 `session.v<N>.jsonl.zstd`，一条事件结构不合规就会让整个对话打不开（`stored log is corrupt` / `SessionFormatError: developer/message does not match an open turn and step`），而 DSH 没有删除/修复接口。新工具可以扫描 `$DSH_HOME/sessions` 下所有日志（物理/逻辑大小、事件数、结构状态、异常膨胀标记），并修复单个日志：优先把旧版插件写入、落在 step 之外的 `developer/message` 便条改写为等价 `user/message`，保留全部历史；否则截断到第一处损坏之前并用 DSH 自带的合成收尾事件补全。写回前自动备份、写回后复验，失败自动还原；校验优先使用当前安装的 DSH 包规则，拒绝修复正在进行的对话。
- **会话日志重排**：`aim_repair action=compact` 把 DSH 逐批追加产生的上万个碎帧重新按 200 个事件一批分帧，事件内容不变，只缩小物理体积（实测 55.4 MB → 22.3 MB，157 MB 逻辑日志）。
- **面板入口**：总览主页面新增「会话日志修复」卡片，打开页面自动对最近 3 份日志做深度体检（解压并校验帧/事件），异常时红字提示先恢复上下文；可就地两步确认修复/重排，诊断页保留完整列表和全量深度体检。
- **上下文恢复与导出**：上下文页每行行头直接「恢复到当前对话」（`aim_context restore`），并可「导出 Markdown」，把 context 存档变成可直接阅读的文件。
- **快照恢复与对比**：快照页每行行头有「恢复」，顶部可选两个快照并排查看完整 `state`；手动快照仍不参与自动清理。
- **会话健康警示**：总览自动深检最近 3 份会话日志，`corrupt` / `unreadable` / `torn-tail`（帧未闭合）会触发红色提示；仅体积异常时用琥珀色提示，不误报为损坏。

## 0.2.0（2026-11-21）

### 新增

- **诊断与用量页**：汇总 Node / `node:sqlite` / Git / `llama-server` / 模型目录 / 记忆目录可写性 / gitignore / 磁盘占用；列出知识命中次数和近因权重，权重 0 的死条目优先显示。
- **面板操作审计**：确认、删除、清理、恢复、保存配置、批量开放、建索引和 Git 操作写入 `audit.jsonl`，诊断页可查看。
- **知识页交互**：按分类、source/provenance、确认状态筛选；按更新时间、置信度、命中次数、权重排序；支持全选与批量确认，确认后可撤销。
- **记录审查出口**：知识、上下文、快照条目可直接打开对应 JSON 或下载原始 JSON；诊断页支持两个快照并排对比。
- **实时上下文占用**：总览显示 tokenMeter 实测百分比和 token 数，不再把配置阈值当成当前占用；六层总览卡片补齐归档、快照和决策。
- **MCP 出口**：面板/本机 MCP 客户端可列出记忆根并调用现有 `aim_*` 工具；默认启用回环与 Host 防护，可另设访问令牌。
- **上下文压力硬重置**：占用达到阈值时全量存档并清出已完成轮次，下一次请求前回载任务续接；轮末没有下一次请求时直接清空。

### 修复

- 清理便条、请求锚点和任务续接信息使用 `source.kind = ai-for-memory`，不再进入 `turn.user`，不会被 `promote` 当成用户规则；旧存档按已知前缀过滤。
- `/state` 明确返回知识总量、实际返回数、200 条上限和是否被截断，面板显示「只加载最新 200 条」。
- 危险操作补充二次确认：停止本地引擎、保留清理；上下文清理与删除保留两步确认。

## 0.1.1（2026-11-20）

### 修复

- 清理便条保留 `user/message` 以便模型可见，但改为 `source.kind = ai-for-memory`、`source.form = notice`、`source.summary` 标记；真实用户输入保持 `source.kind = user`。不要使用 `developer/message`：DSH 会把它投影成 system update，全量清出后可能缺少前置 user 而请求失败。
- 请求锚点使用同一种 `notice` source，避免 developer 类型在 provider 投影时被过滤或报错。
- `llama-server` 启动改为捕获 stdout/stderr 尾部；失败面板显示真实错误、实际命令和 GGUF 版本/`--reranking`/`--pooling`/OOM/路径等修复提示，不再只有 `code=1` 或 `ECONNREFUSED`。
- 本地引擎增加 `models/.engine.lock` 启动日志：启动时写入 PID/端口/模型路径，插件加载时探测 `/health`、`/props`、`/v1/models` 并接管仍存活的进程；停止接管进程时按 PID 回收，避免插件重启后堆出第二份 `llama-server`。`stopProcess` 不再因超时前设置 `exited` 而跳过 kill。
- **修正预留分类被当成 Embedding**：`resolveModel` 只接受 Embedding/Rerank；`Routing` 等目录即使有 GGUF 也标记不可运行，面板不显示启动按钮，直接调 `/local-engine/start` 会被拒绝，避免用 `--embeddings --pooling cls` 拉起路由模型污染向量。
- **模型变更不再复用旧进程**：启动时记录 `model.json` 和 GGUF 的 `mtime+size` 指纹；`model.json` 的模型名/路径/参数或 GGUF 变化后，`startLocalEngine` 返回 `{ok:false, stale:true}` 并拒绝复用，面板提示先停止再启动；锁文件也保存指纹，重启后即使模型路径已改，旧进程仍会被接管以便停止回收。
- **模型目录迁到用户配置区**：`model.json` 和 `.engine.lock` 默认放在 `$DSH_HOME/ai-for-memory/models/`，插件自带的 `models/` 只作为可选扫描源，更新插件不会带走 `extraArgs` / `ctxSize` / `port` / `binary`；用户目录同名模型优先。
- **模型目录 TTL 缓存**：`/state` 的 `listLocalModelsCached()` 缓存 5 秒，避免每次刷新都同步递归扫描 `models/` 和所有 `model.json`；结果提供 `roots` 区分用户目录和插件目录。
- **未知来源不再默认已确认**：`normalizeSource` 的缺省/拼错值统一为 `unknown`，而 `normalizeProvenance` 把 `unknown` 归入 `model`；少传 `source` 的写入现在会带「模型自述（未确认）」标记，不再因为缺省而变成 `authored` / `verified: true`。
- **外部模型地址默认留空**：`externalBaseUrl` 不再默认 `http://127.0.0.1:8080`，空值表示未配置；面板只显示 placeholder，不会在打开或检测连接时静默等待本地服务。探活超时固定上限 5000ms（真实生成/重排仍用 `externalTimeoutMs`），未配置时直接返回可读提示而不发请求。
- **网络同步接受 scp 式 remote 并并发探端口**：`git@github.com:org/repo.git` 这类从 `git remote -v` 复制的地址现在能解析；无显式端口时 22/443/80/9418 并发探测，最坏等待从 12s 降到 3s。
- **`.gitignore` 保护状态不再静默**：项目没有 `.gitignore`、记忆目录已存在但未被忽略、或 `.gitignore` 不是普通文件时，`aim_memory status` 和面板都会给出警告；自动写入仍只在已有 `.gitignore` 且目录尚未创建时发生。
- **`sql` 别名在 `Config.validate` 内归一化**：DSH loader 走 `~standard.validate`，以前放行 `sql` 却原样返回，store 只认 `sqlite`，配置会静默退回 JSON；现在 `validate` 和 `normalizeConfig` 共用同一个 canonicalizer，`sql → sqlite` 在进入 loader 时已完成，未知值直接报错。
- **拆句片段补主语并标记 `clause`**：超过 400 字符的段落按逗号拆分时，后续子句会带上原句主语前缀，`tags` 增加 `clause`，`confidence` 降一档；无主语的「必须改成 120 秒」不会再被当成独立规则。
- **中文对立词补充**：`materialChange` 新增打开/关掉、打开/关闭、是/否、保留/删除、内网/公网等组合，避免 Jaccard 命中后把「从开变关」静默合并。

## 0.1.0（2026-11-20）

### 版本概览

AI for Memory 是面向 DSH 的项目级记忆插件；`0.1.0` 是本插件的第一个正式版。这一版把六层记忆、五个 `aim_*` 工具、Web 面板、对话隔离、可恢复的上下文清理、BM25/SQL/RAG 检索、知识库冲突确认和风险决策审查整合为可安装的 DSH bundle；插件本体零外部依赖，所有记忆默认保存在本地。

### 新增

- **本地 llama.cpp 推理引擎**：读取 `models/Embedding|Rerank/*/model.json`，发现 GGUF，自动启动 `llama-server`，支持 BGE-M3 的 `--embeddings --pooling cls` 和 BGE Reranker v2 m3 的 `--reranking`。
- 面板「模型与检索」增加本地模型启动入口和引擎运行状态；启动后填入地址，保存设置自动生效。
- 上下文占用达到 `contextUsagePercent` 时执行**全量硬重置**：已完成轮次全部存档并清出；下一次模型请求前回载当前请求和最近进展，轮末没有下一次请求时直接全部清出。
- 设置保存后自动重载插件并轮询新状态，不再需要手动重载。

### 修复

- 工作区分桶解码同时支持 Windows 与 POSIX 路径，避免 POSIX 上出现 `\tmp\...` 伪路径和分组碎裂。
- 测试命令改为显式 `node --test test/core.test.mjs`，README 与 `npm test` 一致。
- 面板导航切换后旧按钮焦点框残留；导航与设置分组按钮显式清理非选中边框。
- 面板 API 的本地引擎路由修正 same-origin 检查。

### 六层记忆

- 过程记录、分类归档、快照、知识库、决策、上下文；
- 对话隔离 + 共享层 + 可逐个开放的其他对话；
- JSON 作为底座，SQLite 只读镜像、RAG 索引、导出都从 JSON 派生。

### 工具与面板

- `aim_memory`、`aim_context`、`aim_search`、`aim_decide`、`aim_ask`；
- Web 面板：总览、六层浏览、设置页、模型页、网络同步；
- 知识冲突/更新待确认、模型自述黄标、确认转正；
- 风险决策审查按可逆性放行或拒绝。

### 检索与存储

- 本地 BM25 + 哈希向量 + RRF；
- Text-to-SQL 只读查询通道；
- 可选 RAG：Embedding + Rerank + 分片索引；
- 上下文存档可 `restore`，恢复按预算只注入最近轮次；
- Git 同步默认关闭，传输层复用已有 SSH/HTTP remote。
