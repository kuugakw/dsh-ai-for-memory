# 0.8.0 — 出口、权限与结构地基

**状态**：正式发布；从 `0.7.14` 升级。
**日期**：2026-12-14

0.8.0 没有新的检索算法，处理的是“数据离开记忆根目录之前”和“两个写者同时动一份数据”的边界：出口能力、出口脱敏、迁移互斥、本地引擎接管、会话写回闸，以及一批把重复实现收敛成单一入口的结构整理。下面按“会不会改变你的使用方式”分开写。

## 网络主线：外部 HTTP API（NAS）

新增面向 NAS/常驻设备的独立 REST 监听器，默认关闭、默认只读、所有数据路由要求
Bearer token；绑定非回环地址需要 `externalApiAllowRemote`，写入需要
`externalApiAllowWrites`，并受 `capabilityExternalApi` 二次授权。它不会暴露
export/forget/repair，持有 token 的 NAS 也删不了语料。同一监听器还提供只读
`/webdav/`，供 NAS 直接挂载查看；写操作仍走 REST。完整端点、配置和 curl 示例见
[外部 HTTP API](external-api.md)。

同时支持把记忆根放到已挂载的 NAS 目录：`storageBackend: network` 允许 UNC/网络根，
并启用更长的跨主机锁 stale 窗口与异步锁 owner 心跳。它不是原生 WebDAV 客户端，
WebDAV 需要先挂载成 OS 目录；边界见 [NAS 存储](nas-storage.md)。

## 一并包含的上一批修复

原计划放在 0.7.15、但从未发布的内容现在随 0.8.0 一并交付：

- 面板请求来源信任闸与 DSH 的回环 Host/Origin 规则对齐；
- 任务续接包幂等复用，不再重复注入或把旧进展标成当前进展；
- 配置保存重跑 `apply` 时回滚进程级 worker/缓存/引擎默认值；
- 启动注册失败进入 `/state` 的 `pluginHealth`，检索融合与引擎卸载生命周期修正。

## 升级前必读（行为变化）

1. **`capabilityExport` 覆盖所有正文出口**。除了原有的 `knowledge/export`、`memory/export`，现在还包括 `record/download` 与 Git 同步的 `init/commit/push/pull`（`sessions/`、`contexts/` 在同步白名单里，属于同等敏感的 egress）。能力位关闭时这些请求一律 403，并写能力审计。**之前能直接下载/推送的脚本或习惯流程需要先开这个开关。**
2. **迁移与写入互斥**。升级后首次初始化若需要迁移（v1 → v2，脱敏 0.5.7 之前写入的明文），迁移会持有 `staging`/`archive`/`knowledge`/`contexts` 的写锁直到备份与重写完成。期间其他写操作会等待或失败退出，而不是悄悄写进稍后被旧快照覆盖的文件。大语料首次迁移可能需要更久，请等迁移完成再操作。
3. **迁移备份必须保留到确认无误**。迁移备份落在 `<记忆根目录>/backups/schema-v1-<时间>-<后缀>/`，与语料同体积、含脱敏前明文。确认无误后再手动删除，或设置 `backupRetentionDays` 自动清理。
4. **本地引擎接管时不再带云端 Key**。`effectivePluginConfig` 把 base 换成 `127.0.0.1:<port>` 时，对应的 `external*ApiKey` 会被置空；Key 只发往它被绑定过的 origin。依赖“本地端点也带上 Key 做鉴权”的私有部署需要单独配置端点，而不是复用云端 Key。
5. **会话日志写回默认只预演**。宿主校验器不可用时，`aim_repair` 与面板修复不再默认写回；需要显式打开 `allowLocalValidatorWrite`（面板「破坏性能力」），写回前仍会备份。
6. **派生写失败不再让主写失败**。JSON 落盘成功、SQLite 镜像失败（`SQLITE_BUSY`、WAL 满）时 `remember` 仍然成功，镜像标为待重建；调用方不要再用“重试 remember”来处理镜像错误。
7. **不可读文档不再被当成不存在**。`readJsonState` 区分 absent / unreadable；导入期间遇到损坏或被占用的文档会跳过派生行删除，而不是把 SQLite 里的行 prune 掉。

## 升级步骤

```bash
# 1. 停写：关闭其他 DSH 窗口/面板，避免迁移期间并发写入
# 2. 备份记忆根目录（默认 <workspace>/.ai-for-memory）
# 3. 升级
dsh plugin --profile <profile> add dsh-ai-for-memory@0.8.0
# 4. 重启 DSH，观察首次初始化日志
```

首次启动后确认：

- 日志出现 `记忆数据已从 v1 迁移到 v2`，或 `schema.json` 已是 v2；
- `<记忆根目录>/backups/` 下有本次迁移的备份；
- 面板诊断页没有再报迁移/注册错误。

## 升级后自检

- **注册健康**：诊断页「启动注册失败」卡片应保持为空（`/state` 的 `pluginHealth`）。
- **资源预算**：诊断 API 的 `workers.budget` 同时给出上限与实时占用；确认 `heavyActive`/`sqliteClients` 在预期内。
- **数据体检**：`aim_repair action=doctor` 先跑预演，确认 repair/doctor 判定一致。
- **出口**：在能力位关闭时试一次 `record/download`，应得到 403；开启后再验一次。
- **Git 同步**：`capabilityExport` 关闭时 `network/action` 的 `init/commit/push/pull` 应被拒绝。

## 回滚

- **版本回滚**：旧版插件拒绝打开 `schema.json` 版本高于自身的目录（报“由更新版本的插件写入”）。回滚 0.8.0 需要同时恢复升级前备份的整个记忆根目录，或至少恢复 `schema.json` 与语料文件；只回滚插件版本会得到明确的拒绝，而不是半读状态。
- **迁移备份**：`backups/schema-v1-*` 是回滚点；确认数据无误前不要清空。
- **结构整理无数据影响**：本版的工具拆分、路由前奏收敛、`_mergeStoredKnowledge` 抽离都不改变磁盘格式与工具行为，回滚不需要额外步骤。

## 结构变化（无行为，供维护参考）

| 变化 | 结果 |
|---|---|
| `tools.js` 拆分 | 2651 → 153 行；8 个 `tools-*.js` 工厂 + `episode-hits.js`；注册顺序有契约测试锁定 |
| 出口统一 | `artifact-egress`：原子写 + 出口侧脱敏，SQL 二进制不参与文本脱敏 |
| 迁移互斥 | 迁移持有各层写锁；`saveContext`/`pruneContexts` 共用 `contexts/.write.lock` |
| 知识写入 | `_locateKnowledgeDoc` / `_persistKnowledgeDoc` / `_mergeStoredKnowledge` 三个单一入口 |
| 上下文保存 | 同步/异步共用锁名、ranges 合并与侧车提交 |
| 面板 API | `rootOrReply` / `resolveRootQuiet` / `scopedWriteOrReply` / `runOnStore` / `writeScopeOf` 收敛重复前奏 |
| worker | `worker-supervisor` 统一回收 + `worker-budget` 单一账本 |
| 面板 | 双语字典拆到同包分片 `client.locales.js`（518KB → 387KB）；入口用 `require.async` 等分片到达再注册 slot，兼容 0.2.x 的异步分片 |
| 面板视图 | 总览 / 记忆数据 / 诊断 / 设置提成 `OverviewView` / `LayersView` / `DiagnosticsView` / `SettingsView`；`Dashboard` 6442 → 3677 行，未显示视图不构建 |
| 面板状态 | 108 个 `form*` 收进 `useSettingsFormState()`；23 个设置动作收进 `useSettingsActions()`；诊断状态/effect 收进 `useDiagnosticsState()`；技能与用户层收进 `useSkillLibrary()`；搜索与临时动作收进 `useMemoryActions()`；面板壳状态拆成 `usePanelShellState()`/`useSettingsPanelState()`/`useKnowledgeState()`；两块渲染壳搬进工厂级 renderer；`Dashboard` 的 `useState` 206 → 0，行数 6442 → 2401 |

## 发布后补充验收（2026-12-14）

发布时的证据以单元/集成测试为主，之后补了可复现的网络主线端到端验收：
真实工具层 → 真实 HTTP API（认证、检索、写入、回读）→ 真实只读 WebDAV →
重建监听器后读取 → 两个独立进程向同一网络模式记忆根并发写入 20 条并全部核对。
本机 Node 22/26 与从 npm 安装的 `dsh-ai-for-memory@0.8.0` 包均 5/5 通过。

命令、结果和**没有实机 SMB/NFS**、**不是真实模型回合**的边界见
[网络端到端验收](network-e2e.md)。这不是只对工作区源码成立的验收。

每轮注入量也补了公开测量：[每轮注入量公开测量](injection-measurement.md)
（`npm run bench:injection`）用真实 `agent/pre-step` 钩子与真实追加文本核对账本；
无命中轮次为 0，触发便条约 93–99 tokens / 134–137 字符，用户画像同一会话只注入一次。

引用信号（0.7.12）也补了读数：[引用率](citation-rate.md)。`metrics/citation-rate.json`
分别记录曝光与引用，`/api/state` 的 `live.citation` 与 `/api/diagnostics` 的
`citation` 可直接读取；在本机受控探针中 3 篇曝光、1 篇被引用，读数为 **33.3%**。
这是在线路径的受控读数，不是线上真实用户流量。

答案层也做了当前检索路径的重测：Occamy 本机模型、20 题，BM25 **45%**、hybrid
**55%**、FTS5 **45%**、oracle **100%**（与 2026-12-10 旧 Occamy 基线同模型，但本次
`max_tokens=256`；旧基线 128，不可严格横比）。20 题不覆盖的追问时间序门控与 SQL 路由，
另由 `bench-answer-paths` 单题探针验证（门控关/开：未命中答错/命中答对；SQL
auto/vector：答对/答错）。详见 [端到端答案基准](answer-benchmark.md) 与 `benchmarks/`
下的原始 JSON。旧 Qwen4 的 5%/65%/70%/100% 是 0.7.4 历史基线，不再是当前结论。

详见 [CHANGELOG](../CHANGELOG.md) 的「0.8.0」段、[安全架构](security-architecture.md)、[残留风险](residual-risks.md) 与 [2026-12-13 事故记录](incident-2026-12-13.md)。
