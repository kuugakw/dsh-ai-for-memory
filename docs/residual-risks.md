# 剩余风险与已接受的边界

这份文档记录**已知但未完全消除**的风险，避免把“做了缓解”写成“已经解决”。评审时如果这些前提变了，需要重新评估，而不是沿用旧结论。

## 1. 推理引擎仍在同一 OS 账户下

**现状**：`llama-server` 是插件 spawn 的子进程，但插件不做张量推理；进程只绑定 `127.0.0.1`，`extraArgs` 有白名单。它不是容器、不是独立用户、也没有 seccomp/Job Object 之类的沙箱。

**残余风险**：恶意 GGUF 或 llama.cpp 自身漏洞可以在同一用户权限下读记忆目录和其他文件；token 泄露也能读。插件能做的只是不把引擎暴露到网络、不让模型配置改绑定/权重路径。

**为什么没做**：跨平台进程沙箱（Windows Job Object、Linux namespaces、macOS sandbox）会改变安装与兼容成本；当前威胁模型是“本机同一用户可信”，不是多租户隔离。需要更强隔离时应把引擎放到独立账户/容器里。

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

## 5. 语义召回仍有明显缺口（paraphrase R@1 50%）

**现状**：默认零依赖检索是 **BM25**；128 维 token 哈希 hybrid 是可选的 `mode=hybrid`，不是默认，也不是真正的语义模型。最近一次 [记忆召回基准](recall-benchmark.md)（41 条记忆 / 20 条查询）里，hybrid 的 paraphrase 分类只有 **R@1 50.0%、R@3 66.7%、R@5 83.3%、MRR 0.640**；`q-engine-prov`（查询说「监听」、目标写「绑定」）甚至没有进入 top-5。但外部 BEIR SciFact 上 hybrid 降到低向量权重后才与 BM25 持平，所以默认仍是 BM25，hybrid 只保留为可选实验。

2026-11-30 又用两个 Qwen 模型实测了一遍：Qwen3-Embedding-4B + Qwen3-Reranker-4B。插件真实 RAG 路径把 paraphrase R@1 从 50% 提到 **66.7%**、R@3 到 100%，整体 R@3 90→95、MRR 0.771→0.788；但**整体 R@1 仍是 65%、R@5 仍是 95%，没有把 top-1 拉上去**。裸 Rerank 能把 paraphrase R@1 推到 83.3%，却让未确认说法进入 top-3 的比例变成 **100%**；加回先验后降到 0%，provenance R@1 又降到 33.3%。`q-engine-prov` 仍 miss（RAG 排名 10）。详细表见 [真实模型实测](recall-benchmark.md#真实-embedding--rerank两个-qwen-的实测)。

加权 RRF 又试了一轮：把 RAG 通道权重调到 2，整体 R@1 能到 **70%**、paraphrase 到 83.3%、MRR 0.830、nDCG 0.872；但 provenance R@1 仍是 **33.3%**，`q-cross-prov` 从本地第 1 掉到第 2。提高 local 权重会把 paraphrase 收益吐回去，把未确认惩罚调到 0/0.1 也没有把 `q-cross-prov` 拉回第 1——竞争项是语义相似、文本错误的已验证项，不是未确认项。**没有找到同时保住 provenance 和 paraphrase 收益的配置**；产品无模型默认是 BM25，但启用真实模型的 RAG 路径目前仍以 1:1 RRF 为基线，不是 dense-only。

按查询类型后验路由（含「默认」→本地，其余→RAG 权重 2）在第一波 12 条上只有 **R@1 58.3%**，本地 hybrid 是 **75%**；第二波 12 条上 RAG 反而 75% 对本地 66.7%，24 条合计本地 70.8% 对 RAG 66.7%。两波方向相反，**没有稳定赢家，路由/加权不接入默认行为**。逐条失败分析显示，trap 主要不是“没召回”，而是 `k_mcp_open`、`k_sqlite_only`、`k_snapshot_archive` 这类**已验证但文本错误的干扰项**排在目标前；未确认惩罚只能压未确认项，救不了它们。见 [基准页的留出验证与失败分析](recall-benchmark.md#留出集验证两波方向不一致)。

已加一个**只告警、不改排序**的极性检查：yes/no 查询的 top-5 若出现“默认开启/关闭、需要/不需要令牌、唯一/非唯一”等相反断言，结果带 `polarity_conflicts` 和“top-1 不是事实裁决”的提示。它能把部分已验证冲突暴露给用户，但不解决 `k_snapshot_archive` 这类没有固定反义词的错误项，也不提高 R@1；RAG 仍不能作为默认检索，重要结论仍要靠证据/引用核对。

**残余风险**：查询与目标没有共享 token 时，BM25 和哈希向量都补不上同义改写；真实 Embedding 能补一部分 paraphrase，但会把“听起来像”的未确认说法排到前面，必须靠先验压回去。用户会把“没召回”理解成“记忆里没有”；反过来，R@1 的低分不代表目标不在候选里——paraphrase 的 R@5 是 100%，但 top-1 不能当作语义等价的证明。真实 dense 约 456 ms/查询（4B 模型 CPU），本地 BM25 更快，不能默认强开。margin 门控（dense top-1/top-2 差小于阈值时才引入词法仲裁）在 200 条 DuRetrieval 上也试过：最好的 0.02 阈值只有 25.9% R@1 / nDCG 0.863，仍输给 dense-only 的 26.8% / 0.872；多一个阈值只证明“少伤一点”，没有证明更好，因此不接入默认。

**为什么没做**：默认路径刻意保留零依赖；真实 Embedding 需要外部模型、网络/本地算力、隐私和部署成本。现在已经测过一版双 Qwen，结论是“有局部收益、整体 R@1 不变、provenance 有退化风险”，所以不能把它写成已解决，也没有直接替换默认检索；默认无模型仍是 BM25。启用真实模型时当前 RAG 路径**仍是 1:1 RRF**，外部基准推荐的 dense-only 尚未接线，这是待验证的代码变更。上下文清理的 Embedding 是另一条路径，不能算进同一个结论。

**明确取舍**：我们已知等权 RRF 在外部基准上劣于纯 BM25（SciFact）和纯 dense（DuRetrieval）；保留 `hybrid`/RAG 的 RRF 只作为短记忆文本上的兼容/实验选项，不是质量默认。它的代价是长文档语料上的排序质量下降。这个取舍写在这里，避免只看 CHANGELOG 里的并列数字误以为默认路径更强；在 RAG 改成 dense-only 之前，文档不能说“有真实 Embedding 时默认 dense”。

**怎么改进**：接入更强 Embedding 后重跑本基准并覆盖表格；对 R@5 候选加 rerank/证据核对；为 provenance 敏感的查询保留 BM25/先验闸门，或按查询类型选择融合权重；继续补无字面重叠的 `q-engine-prov` 这类用例。任何检索改动都必须同时看 paraphrase 与 trap，不能只追 R@1。

## 6. 发布 tag 签名（0.6.0 起已启用）

**现状**：0.6.0 起 `v0.6.0` 使用 SSH 签名，publish workflow 在 npm 发布前执行 `git verify-tag`，0.6.0 及之后的 `verify-release.mjs` 默认要求签名。公钥在 `.github/allowed_signers` / `docs/release-signing-key.pub`；私钥在维护者本机 `~/.ssh/dsh-release-signing`，不在仓库。

**残余风险**：私钥目前是**无口令**的本机文件；拿到这台机器或该文件的人可以签任意 tag、伪造“维护者签名”。它解决的是“发布 tag 有没有密码学签名、是否由 `allowed_signers` 里的 key 签的”，不是“私钥绝不会泄露”。后续应迁到硬件密钥或受口令保护的签名流程；若私钥丢失/泄露，换新 key 并更新 `allowed_signers`，不要重签已发布 tag。

## 7. 活动风险分级是启发式（不是安全门禁）

**现状**：`summarizeTurnActivity()` 用命令位置识别删除/移动/终止操作，并展开常见包装：`sudo` / `env` / `command` / `nohup` / `time` / `eval` / `nice` / `timeout` / `busybox` / `setsid` / `runuser`、shell `-c`、`xargs`（含 `-n 1`、`-I {}` 这类带值选项）、`find -exec` / `-delete`，以及 `$()` / 反引号命令替换。`git log --format`、`grep "rm"` 这类参数不会命中。

**残余风险**：插件拿到的是**原始命令字符串**，不是 shell 展开后的 argv。`myrm` 这类 alias/function、未知包装器（如 `chroot`、`watch`、`su` 的某些形式）和动态生成命令仍可能漏报；这不是执行沙箱，也不能替代 `aim_decide` 或人工确认。测试覆盖见 `test/core.test.mjs` 的 `shell risk uses command position...`。

**为什么没做**：解析 shell alias/function 需要在目标机器上执行/读取 shell 配置，既不跨平台也不可靠；把未知命令一律标 high 会把普通只读命令淹没，反而让审计失去区分度。

## 8. 出网校验不绑定 DNS 解析结果（rebinding 窗口）

**现状**：`lib/net-guard.js` 的 `checkPublicTarget()` 在发请求前解析域名，任一解析结果不是公网地址就拒绝；字面量 IP 直接按网段判定。`aim_api action=test` 因此不能扫回环端口、内网主机或云元数据地址，也不跟随重定向。

**残余风险**：校验用的解析结果没有绑定到实际连接。攻击者若能控制 DNS 且让 TTL 极短，理论上可以在「检查」和「连接」之间把答案从公网地址换成 `127.0.0.1`（DNS rebinding 的经典窗口）。要彻底消除，需要自定义 dispatcher 固定解析结果或直接连 IP 并保留 Host/SNI，这超出了「零外部依赖、只用 Node 内置模块」的边界。

**为什么没做**：当前闸门挡住的是「模型直接给一个字面量内网地址」这条真实、低成本的攻击链（网页里写一句 `base_url=http://169.254.169.254/...` 就能触发）；rebinding 需要攻击者同时控制 DNS 时序，成本高且仍受 `capabilityApi` 与 `redirect: 'manual'` 限制。需要更强保证时应把该能力关掉，而不是依赖单次解析。

**另一边界**：`test` 只拒绝「非公网」，仍可探测**公网**上的任意主机与端口；这不是内网越权，但确实是模型可利用的低速端口扫描。只读、限时 10 秒、结果只回 `/models` 的 JSON。

## 变更规则

新增功能如果触及以上任一边界（引擎参数、SQL 白名单、脱敏规则、规模目标、检索/语义召回、发布流程），需要在本文件更新“现状/残余风险/为什么没做”，并在对应测试里加一条失败用例；不要只在 CHANGELOG 写“加固”。
