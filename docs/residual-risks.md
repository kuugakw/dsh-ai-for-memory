# 剩余风险与已接受的边界

这份文档记录**已知但未完全消除**的风险，避免把“做了缓解”写成“已经解决”。评审时如果这些前提变了，需要重新评估，而不是沿用旧结论。

## 1. 推理引擎仍在同一 OS 账户下

**现状**：`llama-server` 是插件 spawn 的子进程，但插件不做张量推理；进程只绑定 `127.0.0.1`，`extraArgs` 有白名单。GGUF 结构预检（`lib/gguf-guard.js`）与 SHA-256 信任清单始终执行：只接受 v2/v3，限制元数据/字符串/数组/张量数量与维度，按量化类型的块大小与字节数验证每个张量的 `offset + size`，拒绝截断、越界张量、第一维不满足块对齐、未收录的 ggml 类型、重复或路径样式的名称；首次启动把 SHA-256 记录到私有 `gguf-trust.json`，之后文件内容变化会拒绝启动，需 `npm run gguf:trust -- approve <file>` 显式重新批准（这挡替换/篡改，但不验证权重语义）。结构合法但含未知量化类型的模型会被安全预检拒绝，这是有意的保守边界。运行方式由 `engineRuntime` 选择（默认 `local`）：`local` 以模型目录为 CWD 并继承当前环境；`isolated` 在宿主上使用空临时 CWD 和最小环境变量（`lib/local-engine-safety.js`）；`docker` 由用户提供含 llama-server 的镜像，插件只调用 `docker` CLI，只有当前 GGUF 文件只读挂载到 `/models/model.gguf`、端口发布到 `127.0.0.1`，`docker run` 参数采用白名单，额外挂载/host 网络/privileged 等不支持（`lib/local-engine-docker.js`）。无论哪种方式都保留上述预检/信任。Docker 模式仍依赖用户准备的镜像、Docker daemon 与运行参数；默认 bridge 网络可以出站，镜像本身若不可信也无法防护，不能发现首次批准前就已投毒的权重或结构合法的后门。local 模式不是 OS 级文件沙箱。

**残余风险**：结构合法但权重被投毒/后门（尤其是首次批准前就被投毒）、恶意 GGUF 触发的 llama.cpp 原生解析器漏洞，或 llama.cpp 自身漏洞，仍可以在同一用户权限下读记忆目录和其他文件；token 泄露也能读。预检只验证容器形状，SHA-256 清单只发现批准后的内容替换，不能证明权重来源或语义可信，也不是 OS 隔离；它只能减少畸形容器、超大元数据、替换和容易放大的环境继承，不能阻止原生代码执行任意读。启动与运行之间仍有文件被替换的 TOCTOU 窗口，同用户攻击者也能改信任清单；清单的假设是 DSH 数据目录比模型目录更可信。

**为什么没做**：跨平台进程沙箱（Windows Job Object/AppContainer、Linux namespaces、macOS sandbox）会改变安装与兼容成本；当前威胁模型是“本机同一用户可信”，不是多租户隔离。需要更强隔离时应把引擎放到独立账户/容器里。结构预检和启动外壳只是可移植的缓冲层，不应当被当作完整沙箱。

## 2. SQL 白名单是唯一闸门

**现状**：`isSafeSelect()` 是 SQL 通道唯一的静态闸门：拒绝 `sqlite_master`/`pragma`/写语句/自连接/`ATTACH`/扩展函数，只允许 `knowledge_docs`、JSON 表函数和 CTE。对抗用例覆盖了已知逃逸。

**已评估但否决**：SQLite `authorizer` 回调曾作为第二道闸门评估，因覆盖范围/兼容性/维护成本被否决；当前选择是“单闸门 + 解析层测试 + 只读内存库”，而不是两个半吊子判断。

**残余风险**：白名单解析器本身的漏洞就是唯一失败点；SQLite 版本升级引入新函数时需要补白名单/测试。改动 `isSafeSelect` 必须同时更新对抗用例，不能只加允许项。

## 3. 脱敏是启发式，不是数据丢失防护

**现状**：`redactSecrets()` 用正则匹配已知前缀（`ghp_`、`sk-`、JWT、私钥、`Authorization`、`password=` 等），在写入边界和深层 JSON 上执行；迁移会回填旧数据。代码/命令也是记忆语料，不能因为变量名叫 `token` 就把右侧表达式改掉：属性链（`req.headers.authorization`）、函数调用（`getToken()`）、数组索引和代码上下文里的裸标识符会原样保留；只有带数字/已知前缀/引号赋值的字面量仍按凭证处理。

**残余风险**：

- 形如 `token=abcdefghijklmnop` 的全字母字面量只有在 `const`/`let`/`var`/`return` 等代码上下文中才会保留；没有代码上下文的裸值现在按凭证处理。仍有无 key 名、无已知前缀的非常规密钥可能漏过。
- 散文里拆开的密钥（`ghp_` 和后半段分开写）；
- 没有已知前缀的 base64 blob / 高熵字符串；
- 同形字符（Cyrillic/Greek lookalike）拼出的关键字；
- 用户自己把 `redactSecrets: false` 打开，或把密钥写进图片/附件；
- 迁移备份保存的是**脱敏前**原文（`backups/schema-v1-*`），敏感级别高于当前语料。

**结论**：脱敏降低“密钥被顺手写进长期语料”的概率，不承诺“任何形态的密钥都不会落盘”；同时**不能以脱敏为理由改坏代码行**。真正的边界是不要把密钥粘进对话；备份要按敏感数据管理。

## 4. 规模只验证到 3k 可用

**现状**：3k / 10k / 30k 曲线见 [规模压测](benchmarks.md)。3k 冷启动约 3.1 s，10k 约 5.7 s，30k 约 18.6 s；30k 的 hybrid 首次约 19.4 s、SQL 分类统计约 22.3 s，出现非线性悬崖，第二次 hybrid 又回到 0.1 ms。

**结论**：3k 是当前可接受规模；10k 冷启动已明显；**30k 还不能算支持**，hybrid/SQL 需要单独 profiling 和优化。面板首次打开 10k 库会有数秒等待，这是已知体验成本。

## 5. 语义召回仍有明显缺口（paraphrase R@1 66.7%）

**现状**：默认零依赖检索是 **BM25**；128 维 token 哈希 hybrid 是可选的 `mode=hybrid`，不是默认，也不是真正的语义模型。最近一次 [记忆召回基准](recall-benchmark.md)（41 条记忆 / 20 条查询）里，hybrid 的 paraphrase 分类为 **R@1 66.7%、R@3 66.7%、R@5 83.3%、MRR 0.724**；BM25 的 paraphrase R@1 同为 66.7%，`q-engine-para`（查询说「监听」、目标写「绑定」）排第 7、`q-redact-para` 排第 5。三波 held-out 合并后本地 BM25/hybrid R@1 为 68.8%。但外部 BEIR SciFact 上 hybrid 降到低向量权重后才与 BM25 持平，所以默认仍是 BM25，hybrid 只保留为可选实验。

2026-11-30 又用两个 Qwen 模型实测了一遍（当时本地对照为旧参数、paraphrase R@1 50%）：Qwen3-Embedding-4B + Qwen3-Reranker-4B。插件真实 RAG 路径把 paraphrase R@1 从当时的 50% 提到 **66.7%**、R@3 到 100%，整体 R@3 90→95、MRR 0.771→0.788；但**整体 R@1 仍是 65%、R@5 仍是 95%，没有把 top-1 拉上去**。裸 Rerank 能把 paraphrase R@1 推到 83.3%，却让未确认说法进入 top-3 的比例变成 **100%**；加回先验后降到 0%，provenance R@1 又降到 33.3%。`q-engine-prov` 仍 miss（RAG 排名 10）。详细表见 [真实模型实测](recall-benchmark.md#真实-embedding--rerank两个-qwen-的实测)。

加权 RRF 又试了一轮：把 RAG 通道权重调到 2，整体 R@1 能到 **70%**、paraphrase 到 83.3%、MRR 0.830、nDCG 0.872；但 provenance R@1 仍是 **33.3%**，`q-cross-prov` 从本地第 1 掉到第 2。提高 local 权重会把 paraphrase 收益吐回去，把未确认惩罚调到 0/0.1 也没有把 `q-cross-prov` 拉回第 1——竞争项是语义相似、文本错误的已验证项，不是未确认项。**没有找到同时保住 provenance 和 paraphrase 收益的配置**；产品无模型默认是 BM25，但启用真实模型的 RAG 路径目前仍以 1:1 RRF 为基线，不是 dense-only。

按查询类型后验路由（含「默认」→本地，其余→RAG 权重 2）在第一波 12 条上只有 **R@1 58.3%**，本地 hybrid 是 **75%**；第二波 12 条上 RAG 反而 75% 对本地 66.7%，24 条合计本地 70.8% 对 RAG 66.7%。两波方向相反，**没有稳定赢家，路由/加权不接入默认行为**。逐条失败分析显示，trap 主要不是“没召回”，而是 `k_mcp_open`、`k_sqlite_only`、`k_snapshot_archive` 这类**已验证但文本错误的干扰项**排在目标前；未确认惩罚只能压未确认项，救不了它们。见 [基准页的留出验证与失败分析](recall-benchmark.md#留出集验证两波方向不一致)。

已加一个**只告警、不改排序**的极性/claim 检查：yes/no 查询的 top-5 若出现“默认开启/关闭、需要/不需要令牌、唯一/非唯一、绑定地址”等相反断言，结果带 `polarity_conflicts` / `claim_conflicts` 和“top-1 不是事实裁决”的提示。**本地 BM25/vector/hybrid/FTS5 与 RAG 路径都会执行这套检查**；它能把部分已验证冲突暴露给用户，但不解决 `k_snapshot_archive` 这类没有固定反义词的错误项，也不提高 R@1；RAG 仍不能作为默认检索，重要结论仍要靠证据/引用核对。

**残余风险**：查询与目标没有共享 token 时，BM25 和哈希向量都补不上同义改写；真实 Embedding 能补一部分 paraphrase，但会把“听起来像”的未确认说法排到前面，必须靠先验压回去。用户会把“没召回”理解成“记忆里没有”；反过来，R@1 的低分不代表目标不在候选里——本地 paraphrase R@5 是 83.3%，历史真实 RAG 可达 100%，但 top-1 不能当作语义等价的证明。真实 dense 约 456 ms/查询（4B 模型 CPU），本地 BM25 更快，不能默认强开。margin 门控（dense top-1/top-2 差小于阈值时才引入词法仲裁）在 200 条 DuRetrieval 上也试过：最好的 0.02 阈值只有 25.9% R@1 / nDCG 0.863，仍输给 dense-only 的 26.8% / 0.872；多一个阈值只证明“少伤一点”，没有证明更好，因此不接入默认。

**为什么没做**：默认路径刻意保留零依赖；真实 Embedding 需要外部模型、网络/本地算力、隐私和部署成本。现在已经测过一版双 Qwen，结论是“有局部收益、整体 R@1 不变、provenance 有退化风险”，所以不能把它写成已解决，也没有直接替换默认检索；默认无模型仍是 BM25。启用真实模型时当前 RAG 路径**仍是 1:1 RRF**，外部基准推荐的 dense-only 尚未接线，这是待验证的代码变更。上下文清理的 Embedding 是另一条路径，不能算进同一个结论。

**明确取舍**：我们已知等权 RRF 在外部基准上劣于纯 BM25（SciFact）和纯 dense（DuRetrieval）；保留 `hybrid`/RAG 的 RRF 只作为短记忆文本上的兼容/实验选项，不是质量默认。它的代价是长文档语料上的排序质量下降。这个取舍写在这里，避免只看 CHANGELOG 里的并列数字误以为默认路径更强；在 RAG 改成 dense-only 之前，文档不能说“有真实 Embedding 时默认 dense”。

**怎么改进**：接入更强 Embedding 后重跑本基准并覆盖表格；对 R@5 候选加 rerank/证据核对；为 provenance 敏感的查询保留 BM25/先验闸门，或按查询类型选择融合权重；继续补无字面重叠的 `q-engine-prov` 这类用例。任何检索改动都必须同时看 paraphrase 与 trap，不能只追 R@1。

## 6. 发布 tag 签名（0.6.0 起已启用）

**现状**：0.6.0 起 `v0.6.0` 使用 SSH 签名，publish workflow 在 npm 发布前执行 `git verify-tag`，0.6.0 及之后的 `verify-release.mjs` 默认要求签名。公钥在 `.github/allowed_signers` / `docs/release-signing-key.pub`；私钥在维护者本机 `~/.ssh/dsh-release-signing`，不在仓库。

**残余风险**：私钥目前是**无口令**的本机文件；拿到这台机器或该文件的人可以签任意 tag、伪造“维护者签名”。它解决的是“发布 tag 有没有密码学签名、是否由 `allowed_signers` 里的 key 签的”，不是“私钥绝不会泄露”。后续应迁到硬件密钥或受口令保护的签名流程；若私钥丢失/泄露，换新 key 并更新 `allowed_signers`，不要重签已发布 tag。

## 7. 活动风险分级是启发式（不是安全门禁）

**现状**：`summarizeTurnActivity()` 用命令位置识别删除/移动/终止操作，并展开常见包装：`sudo` / `env` / `command` / `nohup` / `time` / `eval` / `nice` / `timeout` / `busybox` / `setsid` / `runuser`、shell `-c`、`xargs`（含 `-n 1`、`-I {}` 这类带值选项）、`find -exec` / `-delete`，以及 `$()` / 反引号命令替换。`git log --format`、`grep "rm"` 这类参数不会命中。

**残余风险**：插件拿到的是**原始命令字符串**，不是 shell 展开后的 argv。`myrm` 这类 alias/function、未知包装器（如 `chroot`、`watch`、`su` 的某些形式）和动态生成命令仍可能漏报；这不是执行沙箱，也不能替代 `aim_decide` 或人工确认。测试覆盖见 `test/misc.test.mjs` 的 `shell risk uses command position...`。

**为什么没做**：解析 shell alias/function 需要在目标机器上执行/读取 shell 配置，既不跨平台也不可靠；把未知命令一律标 high 会把普通只读命令淹没，反而让审计失去区分度。

## 8. 出网校验不绑定 DNS 解析结果（rebinding 窗口）

**现状**：`lib/net-guard.js` 的 `checkPublicTarget()` 在发请求前解析域名，任一解析结果不是公网地址就拒绝；字面量 IP 直接按网段判定。`aim_api action=test` 因此不能扫回环端口、内网主机或云元数据地址，也不跟随重定向。

**残余风险**：校验用的解析结果没有绑定到实际连接。攻击者若能控制 DNS 且让 TTL 极短，理论上可以在「检查」和「连接」之间把答案从公网地址换成 `127.0.0.1`（DNS rebinding 的经典窗口）。要彻底消除，需要自定义 dispatcher 固定解析结果或直接连 IP 并保留 Host/SNI，这超出了「零外部依赖、只用 Node 内置模块」的边界。

**为什么没做**：当前闸门挡住的是「模型直接给一个字面量内网地址」这条真实、低成本的攻击链（网页里写一句 `base_url=http://169.254.169.254/...` 就能触发）；rebinding 需要攻击者同时控制 DNS 时序，成本高且仍受 `capabilityApi` 与 `redirect: 'manual'` 限制。需要更强保证时应把该能力关掉，而不是依赖单次解析。

**另一边界**：`test` 只拒绝「非公网」，仍可探测**公网**上的任意主机与端口；这不是内网越权，但确实是模型可利用的低速端口扫描。只读、限时 10 秒、结果只回 `/models` 的 JSON。

## 变更规则

新增功能如果触及以上任一边界（引擎参数、SQL 白名单、脱敏规则、规模目标、检索/语义召回、发布流程），需要在本文件更新“现状/残余风险/为什么没做”，并在对应测试里加一条失败用例；不要只在 CHANGELOG 写“加固”。

## 9. 注入率辅助学习是启发式反馈控制器，不是已证明的控制器

**现状**：`metrics/hit-rate.json` 记录 trigger 的 `attempts → retrieved → injected`，并用它做两类动作：

- `skipTrigger()`：同一签名连续多次没有注入后，冷却 6 小时；
- `coldDocIds()`：文档被检索多次但从未选中后，在 trigger 排序里降权。

这是闭环：观测（是否送达便条）改变动作（是否跳过/降权），动作又改变下一次观测。`injected` 不是“这条记忆是否正确/有用”的标签，而是“当前选择器有没有把便条送出去”；它连“模型有没有用这条便条”都不代表。选择器本身受降权影响，所以存在**自确认**风险：文档因为排序靠后被判冷，降权后又更难被选中，最后被当成“无用”而不是“没轮到”。

**已加的运行时安全包线**：

- **fail-open**：hit-rate 文件缺失/损坏按空账本读取；指标永远不能阻断一次搜索；
- **有限冷却 + 探索**：冷却最多 6 小时；每跳过 `probeEvery` 次强制放行一次探针，避免有限冷却变成永久饥饿；
- **反事实记录**：强制探针的结果写入 `metrics/counterfactual.jsonl`，面板/`GET /api/hit-rate`/`npm run counterfactual:report` 给出 `误抑制率 = 探针送达便条 / 强制探针`；冷文档只记录“出现时是否恢复”，不做强制选择实验；
- **投递不解除冷却**：探针或正常路径送达便条后，签名仍保持 parked，直到冷却自然过期；送达只是检索恢复，不是记忆使用成功，不能提前解除；
- **冷文档只降权、不移除**：`orderTriggerHits()` 把冷文档排到后面，但仍留在候选里；显式记忆问题（`kind=cue`）完全绕过冷降权；
- **语料变化重置**：知识文件 mtime 变化后重开所有 parked 签名/冷文档，避免旧结论压住刚写入的修复；
- **可观测/可撤销**：面板显示计数与冷文档，`POST /hit-rate` 可清空，文件只是 metrics，不承载知识；
- **注入不记 usage**：注入不会写 `knowledge/_usage.json`，避免“注入→看起来被用过→权重上升→再次注入”的自反馈；显式搜索/工具读取才记 usage。

这些是**运行时的安全论证**，不是统计证明：没有 A/B、没有 regret/误抑制率上界，也没有“任何文档在 N 次机会内一定被重新考虑”的强 liveness 保证（冷文档仍可能因预算/排序一直轮不到）。它也不是安全关键路径的授权机制：显式 `cue` 会绕过，但错误/改动触发仍可能被冷却。`counterfactual.jsonl` 的探针样本也有选择偏差：只有达到 `probeEvery` 的 parked 签名才被记录，冷文档恢复率则完全没有对照。

**残余风险**：

- `injected` 是投递代理指标，不是成功率；真正的“模型用了这条记忆”仍未度量；
- 冷文档降权后仍可能永远选不中；探针只保证签名有机会，不保证文档有机会；
- 语料版本是 mtime 启发式，时钟回拨/同 tick 编辑可能漏重置；
- 冷却期间如果用户需求变化而重试次数不足，探针不会发生；
- 没有按“安全关键/普通”分类，不能把“被控制器放行”当成正确性证明。

**为什么保留**：它减少的是重复失败搜索的成本，不是对记忆正确性的裁决；所有动作都可清空、可观察、会在语料变化时失效。已加**反事实探针日志**和**误抑制率**，但它们只支持“观察到多少次压制是错的”，还不是置信区间或 regret 上界；下一步应积累样本并做按触发类型的置信区间/停止规则，而不是继续调阈值。测试见 `test/hit-rate.test.mjs` 的 delivery-does-not-clear-cooldown / forced-probe，`test/counterfactual.test.mjs` 的 journal/stats，以及 `test/trigger.test.mjs` 的 cold-downrank。

## 10. 每轮延迟 / token SLO 只覆盖插件侧，token 是估算

**现状**：`metrics/turn-latency.json` 在 `turn/end` 记录该轮所有 `agent/pre-step` 的同步耗时（从 hook 进入到调用 `next()`）以及插件实际 append 的文本 token 估算，并在 `lib/latency.js` 里按最近 200 轮计算 p50/p95/p99/max。时间 SLO：单次 pre-step p95 ≤150 ms、p99 ≤400 ms；每轮累计 p95 ≤500 ms、p99 ≤1500 ms。token SLO：单次 pre-step 新增 800/1200、每轮 2000/4000；至少 20 个样本才判定，否则状态是 `insufficient`。

**边界**：这不承诺端到端每轮延迟或真实账单。模型推理、网络、工具执行、`turn/end` 清理、fire-and-forget 的预取/建库都不在计时范围内；token 只统计插件作者注入的文本（触发便条、用户画像、请求锚点、清理提示），不包含模型输出、工具 schema/projection 或提供方自己的系统提示。优先用 DSH `tokenMeter.estimateMessage`，缺失时用 CJK/拉丁字符启发式，因此数字是**成本代理**，不是 tokenizer 精确值。

**残余风险**：

- 采样只在 `turn/end` 落盘；进程崩溃/强制结束会丢掉该轮样本，长 turn 没有 `turn/end` 也永远不结算；
- 只有 200 轮的滚动窗口，长期缓慢退化可能被窗口尾部掩盖；
- 旧样本没有 `stepTokens` 字段时保持 `insufficient`，不会把未测当成 0；新样本的估算在无 `tokenMeter` 时可能高估或低估，不能直接当提供方账单；
- 超预算只标记 `breach`，不自动降级；没有“超预算就跳过 trigger/prefetch”的控制器，避免把性能/成本问题变成静默的正确性问题；
- Windows 上 `performance.now()` 的分辨率/调度抖动会进入样本，阈值不是硬实时保证。

**怎么改进**：要承诺端到端 SLO，应把模型/工具的 request/step 时间和真实 usage 也纳入，并按 provider/model 分层；要做自动降级，应先定义“跳过什么、如何恢复、如何证明没漏记忆”，不能只按 p95 一刀切。token 预算若要成为硬成本门，应先换成提供方 tokenizer 并单独标定中文/代码误差。

**2026-12-10 补了 claim 级冲突检测，但没有把 R@1 变成新结论。** `lib/claims.js` 不再依赖 Jaccard ≥0.55：它识别同一 Subject 下的默认状态、令牌要求、唯一性、可见范围、绑定地址、归档语义、恢复预算、导出授权和数值属性冲突；写入路径 `findConflicts` 会把这些报成待确认冲突，检索路径输出 `claim_conflicts` 并给相关命中加语义冲突标记。它能覆盖本基准里的 `k_mcp_auth`/`k_mcp_open`、`k_sqlite_mirror`/`k_sqlite_only`、`k_snapshot_state`/`k_snapshot_archive`、引擎绑定等已知陷阱。

**仍然不是“排序层解决了”。** 检测器不知道两条已确认文本哪条为真，也不会为了 R@1 把未确认项抬到已验证项前面；对历史遗留的两条 `verified:true` 冲突，它只能暴露冲突，不能裁决。真正的修复是**写入时不让第二条未解决冲突变成 verified**（现在会被 gate 拦下并记录），以及冲突确认后保留 `changes`/证据，而不是让检索器猜。没有证据的情况下，把 verified 自动降级为“不可信”同样会制造新的错误；这条边界必须保留。

## 11. 外部 HTTP API（NAS）的安全边界

**现状**：0.8.0 新增独立外部 HTTP 监听器，默认关闭；只有同时打开
`externalApiEnabled` 与 `capabilityExternalApi` 才启动。非回环绑定还要
`externalApiAllowRemote`，写入还要 `externalApiAllowWrites`；所有 `/v1/*` 路由要求
Bearer token，token 用哈希后的常数时间比较。只暴露 roots/search/related/remember/status/
contexts/restore，不暴露 export/forget/repair；公网 IP 字面量直接拒绝。
知识联想 `/v1/related` 对分类范围令牌开放，但调用工具时强制带上该分类；图在读取
前按分类做节点 ACL：只有该分类的文档，以及直接连到这些文档或命中其标签的概念可见，
跨分类的文档/概念和关系在遍历前就被过滤掉。

**残余风险**：

- **没有 TLS**：token 和记忆正文在 LAN 上是明文，必须在可信 LAN/VPN 内使用，出公网
  请加 TLS 反向代理；
- **根权限是白名单而非目录级 ACL**：主令牌和只读令牌可分别用
  `externalApiAllowedRoots` / `externalApiReadRoots` 限制到若干根目录，但同一令牌一旦
  被允许某个根，就能访问该根下所有共享层内容；`externalApiCategory` /
  `externalApiReadCategory` 可进一步把知识读写限制到一个分类，
  `externalApiMaxTopK` / `externalApiReadMaxTopK` 限制单次检索条数，但仍没有子目录级、
  文档级或查询文本级 ACL。
- **没有速率限制/独立审计 UI**：认证失败和写入会写审计日志，但不会自动封禁来源；
- **写入仍是未确认知识**：`remember` 写共享层并标 `source=external-api`，检索会按
  模型/外部来源降权，用户仍需在面板确认；
- **多机写同一挂载目录仍不安全**：外部 API 的锁是本机锁；NAS 存储模式虽有网络锁心跳
  和更长 stale，但同步锁没有独立心跳，仍不是分布式数据库。NAS 只作为调用方没问题，
  多台主机同时把记忆目录挂到 NAS 上写仍应避免。

**为什么保留**：NAS 需要一个不需要 DSH 会话、不需要浏览器、能用 curl 调用的接口；
默认回环 + 两次显式开启 + 只读默认已经把“误暴露”变成需要用户主动选择。真正需要
更强保证时，应在前面加 TLS 和来源限制，或只给 NAS 只读 token。

## 12. 知识关联图是排序辅助，不是事实裁决

**现状**：知识联想使用 `knowledge/_graph.json` 中的概念和关系；关系有
`type`、`weight`、`evidence`、`source`、`verified`。词面自动候选由共同标签、共同词面和
相同出处计算，`aim_related` 还会在读取时临时计算自动关联；另外可以通过
`aim_memory action=relate_discover method=embedding|llm` 显式调用已配置的外部
embedding/对话模型，生成可复核的关系候选。所有这些自动结果都不写回图谱，也不会
改变知识的 `verified`。

**残余风险**：

- **自动关联会共现即相关**：共享标签/词面可能把“同话题不同事实”连在一起；“机械”
  与“电气”只有在共享标签/概念/证据或显式关系时才会被带出，不会被自动声明为等价；
- **多跳会放大噪声**：每跳权重乘 0.6 衰减，但 3–4 跳仍可能带出弱相关文档；默认只
  追加在 `related` 区块，不改变主检索排序，用户应按关系路径和证据判断；
- **语义/LLM 候选可能错误**：embedding 余弦相似度、尤其是 LLM 抽取可能把相关文本
  连成错误类型或编造概念；它们只是候选，需要用户确认，且 `relate_discover` 显式
  调用外部模型时会发送该范围内的知识文本（词面发现不发送）；
- **分类 ACL 只保护分类范围，且只作用在读路径**：关系图跟随 store 的对话隔离，并按文档分类做读取前
  过滤；拥有整根权限的主令牌仍能看到整个根的图，概念本身没有独立于文档的权限
  主体。`graphSnapshot(category)`/`relatedDocs({category})` 会应用分类子图，
  其他直接读图或导出入口仍按完整权限处理；`relate`/`removeRelation`/`verifyRelation`/
  `removeConcept` 等写操作不按 category 授权（外部 API 不暴露这些写操作），不要把它
  当成写入隔离边界；
- **规模未单独评测**：自动候选发现是 O(候选对) 的倒排收集，图遍历有深度/结果上限，
  但 3k/10k/30k 下的图延迟和候选质量还没有像检索基准那样的公开数据；
- **概念名/别名可能重复**：不同拼写会创建多个概念，用户可在面板或工具里用别名合并
  （`aim_memory action=concept`），也可删除概念及其关系边
  （`aim_memory action=concept_delete` 或面板概念列表）；目前仍没有自动实体消歧。

**为什么保留**：知识之间的关系是用户要求的能力，也是多跳问题的入口；但关联必须
可解释、可撤销、默认不污染主排序。所有自动关联只在读取时计算，模型辅助候选也要
用户确认，关系可通过面板确认/取消确认/删除；永久删除知识会在同一把锁下清理边，
TTL 归档保留关系以便恢复，删除概念会连同它的边一起移除。
