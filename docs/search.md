# 检索与 RAG

> 返回 [主 README](../README.md)。

## 检索是怎么工作的

### 本地检索

不需要任何外部服务，默认就能用：

- BM25 关键词检索；
- 128 维哈希向量；
- 两者用排名融合（RRF），不再做 min-max 分数线性相加。

向量通道只给与查询至少共享一个 token 的文档打分：FNV-1a 哈希碰撞会让完全无关的文档也得到正余弦相似度（30 token 量级约 0.19，单字查询更明显），这种纯碰撞文档保持 0 分，不会进入 hybrid / vector 结果。

`search()` / `buildIndex()` 对同一批文档按 `doc_id` 去重，最后一条生效：重复 id 不会把 `index.n` 算两次、不会累加词频，BM25/idf 与增量索引对“当前文档”的理解保持一致。生产路径逐 store 检索本就不会出现重复 id，这里保护的是公开导出函数的其他调用方。

倒排索引和文档向量有三层本地缓存，全部是 LRU：逐文档 tokens/向量按 `doc_id/updated_at/revision` 缓存（没有 revision 的旧文档退回哈希正文，同一毫秒内的同长度改写也会换 key）；倒排索引保留每篇文档的 postings 快照，写一篇只移除并重加这一篇，不再每次重建整张倒排；库级向量表同样按文档增量更新。缓存键是 `(库根, 分类)`，不同 MemoryStore 或分类各用各的索引。这是内部性能实现，不暴露为工具参数；`cacheMode` 仅供内部/测试（`document` 只跳过库级向量表）。

**长文档。** 超过 600 字符的文档按 360 字符切块（重叠 80 字符，优先段落/句子边界），BM25 和哈希向量都按“最匹配的块”计分；返回的仍是父文档一条命中，但带 `chunked=true`、`chunk_index`、`chunk_start`、`chunk_chars`，摘要从命中块开始。这样一次命中不会被文档里其余 90% 的无关段落稀释。短文档仍按整篇计分，字段为 `chunked=false`。

默认结果只返回查询附近的摘要和全文长度，避免一次把整篇知识倒进上下文；需要全文时显式传 `detail: "full"`。

适合离线、隐私敏感、没有模型服务的项目。

### SQL 通道

问计数、分组、最近 N 条、标签、置信度、最长文档、未确认模型自述、精确 id 时，插件会把 JSON 文档装进一个临时只读 SQLite 库，翻译成单条 `SELECT` / `WITH`。

- 不允许写操作；`load_extension`、`readfile`、`writefile`、`fts3_tokenizer` 等扩展/文件函数一律拒绝（`node:sqlite` 默认不加载扩展，但白名单不依赖这个默认值）；
- 只允许 `knowledge_docs` 这一张表和 `json_each()` / `json_tree()` 两个 JSON 表函数：其他关系——`sqlite_master`、`sqlite_schema`、`sqlite_temp_master`、`pragma_table_info(...)` 等内部表/表函数、附加 schema——在解析阶段直接拒绝；`JOIN` 只接受上述 JSON 表函数，同一张表出现两次（自连接）也拒绝——`SELECT count(*) FROM knowledge_docs a, knowledge_docs b, …` 会在 SQLite 内部同步物化，一条 SQL 就能卡住宿主事件循环；原始 `SELECT` 一律被外层 `SELECT * FROM (…) LIMIT 50` 包住，不依赖迭代到 50 行就停；
- 最多返回 50 行；单行超过 2 MiB 或结果累计超过 16 MiB 时拒绝返回，避免大 Blob/字符串按行数放大内存；SQLite 暴露 `db.limits` 时同时设置 2 MiB 的值长度硬限制，在构造阶段就拒绝超限值；`randomblob` / `zeroblob` 超过单值上限会在分配前报错，`printf`、`format`、`hex`、`quote`、`json_quote`、`replace`、`concat` / `concat_ws`、`group_concat` / `string_agg`、`json_group_*` 不允许用于原始 SQL（`substr` 只截取输入，保留）；
- 不需要打开持久 SQLite 镜像；
- 临时库按文档集合缓存，文档没变时复用；
- 临时表和持久镜像使用同一套语义列；
- 跨对话时，同一个 `doc_id` 会保留每个来源各一行：`COUNT(*)` 是副本数，`COUNT(DISTINCT doc_id)` 是不同事实数；
- 只有“最多 / 最少”但没有分类、来源等聚合对象的问题，会走向量，不会硬答一个无关统计。

### 检索方式

「检索方式」是插件级设置，决定所有需要检索/相似度的入口怎么工作；RAG 只是知识库的实现，不是独立总开关。面板提供全局默认 + 按功能覆盖：

| 模式 | 需要什么 | 行为 |
|---|---|---|
| 本地算法 | 无 | 本地 BM25 + 哈希向量；不建索引、不调外部模型，离线可用 |
| Embedding 语义 | Embedding 模型 | 语义召回 + 本地 BM25 做 RRF；不需要 Rerank |
| Embedding + Rerank | Embedding + Rerank | 知识库先语义召回再重排；精度最高 |
| 自动 | 视本机模型 | 本地两个引擎都运行用双模型，只有 Embedding 用单模型，否则本地算法 |

可单独覆盖的功能：

- **知识库检索**：`aim_search` / SQL / 知识库搜索；非本地模式使用 RAG 索引；
- **上下文清理**：按话题清理时的相似度；Embedding 直接调用模型，不建索引，也不需要 Rerank。

归档分类、知识库事实提炼、上下文摘要不是检索排序，仍由 `archiveExternal` / `knowledgeExternal` / `contextExternal` 选择“本地规则 / 外部模型”；其中上下文清理同时有两个维度：**话题相似度**走检索方式，**清理摘要**走外部模型开关。快照去重/结构整理仍是本地确定性算法，不在本轮外部检索范围内。

### 知识库语义索引（RAG）

非本地知识库模式才会使用/建立索引：

- RAG 默认只索引最新 `maxDocs=500` 篇知识；manifest 会记录 `considered`（知识库总数）、`truncated`（超过上限、未参与索引）和 `deduped`（同分类余弦 ≥0.95 被语义去重的篇数），面板会分别显示，不再把“500 上限”和“语义去重”混成一个索引数；
- 长文档逐块嵌入；检索和重排使用最匹配的块，结果仍按父文档去重；
- 只在 RAG 索引里被语义去重掉的旧文档，仍由 BM25 通道带回；
- 结果里会标 `RRF=...｜RAG#n｜BM25#m`；
- 先按分类过滤、嵌入召回，再按模式决定是否 rerank；
- Embedding 语义模式只需要 Embedding；双模型/重排服务不可用或返回退化分数时，明确回退并说明原因；
- 各通道先做排名融合；置信度和「未确认」降权在 RRF 之后重新施加，避免纯排名把精细信号吃掉；
- 分片索引按 manifest 的内容哈希缓存（manifest 里带 `built_at` 和全部分片 hash，分片只在内容变化时重写），同一代索引不会在每次检索时重新解析所有分片；不用文件 mtime，避免粗粒度文件系统时钟把两次重建看成同一代；
- 建索引的跨进程写锁是异步等待，不会用 `Atomics.wait` 冻结 Node 事件循环；写锁文件带 pid，写入进程已死亡时会在短延迟后回收。
- **全量重建**：普通「建立/更新」只嵌入新增/变更文档；模型或服务在同地址同名字下原地升级时，点「全量重建」或 `aim_memory action=index full=true`，会忽略旧向量并重新嵌入全部文档/块。失败时旧索引保持不变。

---
