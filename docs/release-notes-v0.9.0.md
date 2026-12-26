# 0.9.0 — 注入率修正、长任务续接与结构收口

**状态**：正式发布；从 `0.8.11` 升级。  
**日期**：2026-12-26

0.9.0 是一次以可靠性、可维护性和长任务体验为主的更新：诊断页注入率按真实查看范围读取，学习结果的清空范围不再含糊；长任务续接保留最近用户补充、支持切换回上一任务，超长步骤也有低频提醒；本地引擎运行方式统一为 `engineRuntime`，增加 Docker 容器运行和 GGUF 信任清单；前端改成分片懒加载并按语言加载字典。同时完成检索、RAG、存储、上下文、工具、API 与面板的大量模块拆分，所有客户端分片进入严格类型检查。本次没有记忆存储 schema 迁移，现有记忆根可直接升级。

## 先看这里

### 用户可见变化

- **注入率卡片修正**：`共享`和`全部对话`现在读取正确的账本；`全部对话`汇总当前可见对话，但禁止批量清空学习结果（可见不等于可写），请切到具体对话或共享层清空。清空具体范围后会同步刷新总览缓存；`cue` 线索不再被标记为暂停签名，被暂停跳过的机会单独显示，不再并入分母；没有尝试时显示 `—` 而不是 `0%`。每次进入检索的尝试都会落一个送达结果，检索失败也会计数。
- **长任务续接更稳**：后续追加要求作为“最近用户补充”保留，不覆盖原任务锚点；显式切换新任务后可用“继续上一个任务”恢复上一任务快照；单轮达到 16、32、48… 个工具步骤时追加低频任务提醒，同一窗口只保留一份；`contextResetsPerTurn` 默认改为 `0`（不限），由 20 步冷却负责节流。
- **本地引擎运行方式统一**：`engineRuntime` 统一为 `local` / `isolated` / `docker`；Docker 模式使用你自行准备的镜像，只读挂载当前 GGUF 到 `/models/model.gguf`，端口只发布到宿主 `127.0.0.1`，`engineDockerRunArgs` 采用白名单。启动前始终做 GGUF 结构预检，首次成功启动记录 SHA-256，之后模型文件变化会拒绝启动，确认后用 `npm run gguf:trust -- approve <文件>` 重新批准。
- **面板更轻**：四个视图分片首次打开时按需懒加载；中英文字典按当前语言分片加载；新增真实浏览器面板 E2E（`npm run e2e:panel`），覆盖总览懒加载、检索跳转知识库、知识确认/撤销和上下文页读取。
- **面板文案与设置对齐**：设置页 124 个可保存字段的保存、回填和比较改由同一份映射驱动，减少字段漏传和默认值漂移。

### 是否需要操作

通常不需要恢复语料或修改既有记忆。建议升级前照常备份记忆目录（默认 `<workspace>/.ai-for-memory`），然后执行：

```bash
dsh plugin --profile <profile> add dsh-ai-for-memory@0.9.0
```

升级后重启 DSH 并刷新面板即可。现有 `engineLifecycle` 等配置保持兼容；旧配置里的 `engineSandbox` / `engineSandboxBackend` 会自动迁移到 `engineRuntime`。若要使用 Docker 模式，请先准备好包含 `llama-server` 的镜像，再在面板「模型」或「llama.cpp」设置顶部选择「Docker 容器」并填写镜像名。首次启动 GGUF 时会产生信任记录，属正常现象；替换模型后需显式重新批准。

### 回滚

本次没有记忆存储 schema 迁移，数据格式保持 `schema_version: 2`；回滚到 `0.8.11` 不需要恢复语料。新增的 `task-state.json` 字段和 GGUF 信任清单对旧版本是可选/独立数据，旧版本会忽略它们；若配置中写入了 `engineRuntime` / `engineDocker*` 等 0.9.0 新键，旧版严格配置校验可能拒绝，回滚前请移除这些新键或恢复升级前的配置备份。新能力（最近用户补充、上一任务快照、Docker 运行方式、GGUF 信任检查）在旧版本中不可用。

以下是实现与排查所需的细节。

## 注入率与触发链

- 诊断页 `GET /hit-rate` 按 `scope` 读取：`session` 读当前对话、`shared` 读共享账本、`all` 聚合当前可见对话与共享层；`POST /hit-rate` 对 `all` 返回 400，只允许清空具体对话或共享层。清空后通过 `refreshState` 重新加载总览的 `live.hitRate`。
- `hit-rate.js` 的聚合函数接受单根或多根；`cue` 签名不写入暂停冷却（旧账本残留标记在读取时屏蔽）；统计输出不再把 `suppressed` 错写成暂停签名；无尝试时保持 `0` 的内部值，由 UI 显示 `—`；签名与文档表头使用汇总总数。
- [context-trigger.js](../lib/context-trigger.js) 在每次 `recordTriggerAttempt` 后保证记录一次送达结果：检索异常、便条为空、激活已销毁和注入载体拒绝都落入 `empty`，避免出现只有 attempts 没有结果的悬空计数。
- `docs/release-notes-v0.8.11.md` 之前的触发统计口径不变：注入率是“进入检索的尝试中便条成功送出的比例”，不是模型使用率；模型真实使用仍无法由注入本身证明。

## 长任务、续接与压力清理

- `context-task-state.js` 持久化任务锚点、最新用户补充、最近进展和上一任务快照；`context-pre-step.js` 在锚点未变时刷新补充/进展，显式新任务才替换锚点。上一任务只保留一层快照，不无限堆叠。
- 长步骤提醒与请求锚点共用 `requestAnchor` 开关：单轮工具步骤达到 16 的倍数、本轮未清理且窗口里看不到当前任务时，追加一条明确“非新请求”的低频提醒；同一窗口原地刷新。
- `contextResetsPerTurn` 默认 `0`（不限），`contextResetCooldownSteps` 默认 20；冷却按窗口 `(轮次, 请求)` 判定，换轮次或换请求立即重置。
- 上下文管理按职责拆为 `context-pre-step.js`、`context-trigger.js`、`context-turn-end.js`、`context-session-hooks.js`、`context-surface.js`、`context-clear-flow.js`、`context-notices.js`、`context-turn-metrics.js`、`context-task-state.js`、`context-session-access.js` 与 `context-turn-helpers.js`；运行时状态和注入账本由 orchestrator 注入并在生命周期结束时清理。

## 本地引擎与 GGUF

- 新增 `lib/local-engine-policy.js`、`local-engine-backend.js`、`local-engine-identity.js`、`local-engine-probe.js`：启动计划、宿主/容器身份、健康探测、停止与接管集中在后端边界；Docker 锁使用容器标签与 Runtime 探测而不是 CLI PID，慢加载或 CLI 退出不会误停健康容器。
- Docker 运行参数使用白名单，只读挂载当前 GGUF 到 `/models/model.gguf`，容器内监听 `0.0.0.0`，宿主只发布端口到 `127.0.0.1`；镜像和启动参数进入启动指纹，变更后要求重启。
- GGUF 预检检查 v2/v3 魔数、元数据、字符串/数组/张量数量与维度、张量偏移与重复/路径样式名称，拒绝截断和越界；信任清单保存在 `$DSH_HOME/ai-for-memory/gguf-trust.json`（0600），按完整路径区分（Windows 忽略大小写），并支持 `npm run gguf:trust -- list|approve|forget`。
- 真实 Docker daemon E2E 可用 `AIM_DOCKER_E2E=1 node --test test/local-engine-docker-real.test.mjs` 运行；它默认跳过，不进入常规 `npm test`。

## 结构、缓存与前端

- 前端拆为 19 个同包分片：四个视图按需懒加载，中英字典按语言加载；确认框、六个 hooks、render helpers 和 Dashboard 分片独立。`client.types.d.ts` 提供注入契约，全部客户端分片纳入 `tsconfig.client.json` 严格检查。
- `lib/process-cache.js` 统一注册进程级缓存并在激活卸载时原地清空；`lib/activation-lifecycle.js` 统一应用/回滚默认值、按逆序清理自动同步、写重试、预取、RAG 刷新与 worker 单例；`runtime-state.js` 按空闲/TTL 与数量回收旧 memory root 的运行时状态。
- `store.js` 的八层继承链改为扁平 mixin 组合；检索、RAG 索引、工具核心域、API 路由、知识/上下文 store 与通用工具按职责拆分，公共导出保持不变。`util.js` / `tool-core.js` 等兼容门面只供受控导入，架构测试锁定这条约束。
- `scripts/check-coverage.mjs` 固定串行覆盖率调度并在统计不完整时重试一次；发布工作流 ubuntu Node 22 实测的 `file-io.js` / `redaction.js` / `store-knowledge-ttl.js` 分支与 `context-turn-end.js` 行覆盖率地板已按运行时差异校准，全局门禁不变。`scripts/e2e-panel.mjs` 使用临时 loopback 服务、真实面板分片与 API 会话、本机 Edge/Chrome 做浏览器验收。

## 验证

- `npm run check`：通过。
- `npm test`：1140 项，1133 通过、7 跳过、0 失败。
- `npm run coverage`：全局行 96.15% / 函数 95.22% / 分支 85.44%，逐文件地板全部通过。
- `npm run e2e:panel`：通过（5 步）。
- `npm run e2e:network`：真实工具层 / HTTP API / WebDAV / 重启 / 双进程共享根全部通过。
- `npm run bench:injection`、`npm run bench:citation`：通过（引用率探针 3 条曝光、1 条引用）。

## 升级后自检

- 面板「诊断与修复 → 触发注入率」在 `共享` / 具体对话 / `全部对话` 下显示不同计数；`全部对话` 的清空按钮禁用并指向具体范围。
- 发起一个超长任务并追加要求，上下文清理后续接包应包含“最近用户补充”；显式切换后说“继续上一个任务”应恢复上一任务快照。
- 修改一次 `engineRuntime` 或 GGUF 文件后，确认面板提示需要重启或拒绝启动，并在 `npm run gguf:trust -- list` 中看到信任记录。
