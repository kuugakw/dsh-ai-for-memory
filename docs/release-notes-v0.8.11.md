# 0.8.11 — 面板分层与轮末异步维护

**状态**：正式发布；从 `0.8.10` 升级。  
**日期**：2026-12-24

0.8.11 是一次性能与可靠性更新：Web 面板从约 1 万行的单文件入口拆成八个可并行加载的分片；`turn/end` 的保留清理、自动快照、决策记录、归档和知识提炼移到专用 worker 线程；同步文件锁的等待被限制为 5 秒；生产构建增加真实 DSH CLI 安装冒烟。本次没有记忆存储 schema 迁移，现有记忆根可直接升级。

## 先看这里

### 用户可见变化

- **面板更轻**：`client.js` 从约 1 万行降到约 190 行，组件、视图、hooks 和 Dashboard 分到独立分片；全部通过 `require.async` 并行加载，加载完成后才注册入口。面板仍兼容支持异步分片的 DSH 0.2.x 与 0.3.x。
- **轮末不再同步做重活**：一轮结束时的保留策略清理、自动快照创建/清理、活动决策记录、digest 入档、知识提炼和 legacy context 归档交给后台 worker；模型回合结束不再等待这些磁盘/SQLite 操作。
- **锁等待不再卡住宿主机**：同步文件锁默认最多等待 5 秒；同一进程里的异步写操作持锁时，同步等待会立即以 `EINPROCESSLOCK` 失败，避免主事件循环自锁。
- **面板刷新更省**：`/state` 的存储统计有 2 秒缓存；根登记表从 100 上限提高到 500，超限不再静默淘汰。
- **CI 更接近真实安装**：新增真实 DSH 安装冒烟 job；发布 workflow 在 tag 提交不在 `main` 上时会在发布前失败，并补上覆盖率门禁；GitHub Release 只在 npm 确认发布成功后创建或更新。

### 是否需要操作

通常不需要修改配置或恢复语料。建议升级前照常备份记忆目录（默认 `<workspace>/.ai-for-memory`），然后执行：

```bash
dsh plugin --profile <profile> add dsh-ai-for-memory@0.8.11
```

升级后重启 DSH 并刷新面板即可。若显式设置了 `workerMode: 'off'`，轮末维护仍会回退到主线程 inline 执行，以保留该模式的无 worker 语义。

### 回滚

本次没有记忆存储 schema 迁移；回滚到 `0.8.10` 不需要恢复语料。worker 只执行原有的存储方法，不引入新的持久化格式；分片只是 Web 面板的加载拆分，旧版本仍可使用未分片的入口。

以下是给排查问题和评估实现用的技术明细。

## Web 面板分层

- 新增同包分片：
  - `client.components.js`：`PanelIcon` / `Empty` / `LogRow` / `EntryRow`
  - `client.views.js`：`LayersView` / `OverviewView` / `DiagnosticsView` / `SettingsView` 与 `EXTERNAL_PRESETS`
  - `client.hooks.js`：全部状态 hooks 与两个 render helper
  - `client.dashboard.js`：`Dashboard` 组合层
- 每个 UI 分片暴露 `create(deps)`，入口在八个分片全部到达后按 `components → views/hooks → dashboard` 注入稳定引用；分片不读取入口闭包。
- 确认框的共享 listener 状态改为 `panelConfirmState` 对象，保留 Dashboard 与入口之间的写回语义。
- 新增 `test/panel-sources.mjs` 统一扫描全部分片；`panel-chunks` 校验八个分片的裸文件名注册、`files` 清单、异步加载与依赖注入清单；`panel-views` 校验视图自由变量与 Dashboard 调用点；smoke 使用真实分片覆盖全部视图和设置分区。
- 原有 `client.locales.js` / `client.core.js` / `client.theme.js` / `client.motion.js` 保持不变；入口合计加载八个分片。

## 轮末维护 worker

- 新增 `lib/turn-task.js`（维护任务执行器）、`lib/turn-worker.js`（worker 入口）和 `lib/turn-async.js`（worker 门面、超时、重启与 inline 回退）。
- turn/end 只准备有界输入、更新轮次/快照计数并挂入按会话串行的任务链；worker 完成后才记录结果、失效主线程 store 缓存、设置 pending clear、调度 RAG 刷新、热层预取与可选 Git 同步。
- 主线程 store 在 worker 写入后调用 `refreshAfterExternalChange()` 刷新派生缓存；worker 每个任务先调用 `invalidateCachedViews()`，避免两个 isolate 之间读到旧视图。
- 任一层失败不会吞掉其它层的结果；发布前按层的错误语义与旧实现一致。`workerMode: 'off'` 保留 inline 兼容路径。
- 新增 `drainContextMaintenance(runtime)` 测试等待口；上下文、存储、工具与升级测试改为等待后台任务，不再依赖固定 sleep。

## 锁与存储

- `withFileLockSync` 的默认等待上限降为 5 秒；显式请求更长同步临界区的写锁仍保留原超时。
- 当同一进程的异步操作持有同目标锁时，同步等待立即抛出 `EINPROCESSLOCK`，避免同步等待占住事件循环、导致异步持有者无法释放。
- `/state` 存储统计增加 2 秒 TTL 缓存与强制刷新口；根登记表上限从 100 提高到 500，并记录真实工作区目录名与保留测试名称相同的情况。
- 启动清理只处理操作系统临时目录下的 `agm-test-*` / `aim-user-profile-*` 测试根；测试文件创建的临时 `DSH_HOME` 在退出时清理。

## 发布与 CI

- `test.yml` 新增 `dsh-smoke` job：Node 24.22.3、`@deepseek-ai/dsh@0.3.0-rc.5`、`pnpm@12.18.0`，在独立临时 `DSH_HOME` 中安装本包并通过 `--dump-config` 校验插件行。
- 真实 GitHub Actions 首次运行发现 DSH 的 Node 版本要求与插件管理器对 `pnpm` 的依赖，workflow 已按真实环境显式固定；修复后的 `DSH 0.3.0-rc.5 install smoke` job 通过。
- `publish.yml` 在安装/发布前校验 tag 提交已在 `main` 上，并运行覆盖率门禁；npm 发布成功后才创建或更新 GitHub Release，已有 Release 会用 `docs/release-notes-<tag>.md` 重新更新。
- `market.yml` 等 npm packument 确认版本存在后才创建/修复 Release，再构建索引与部署 Pages。

## 验证

- `npm ci`、`npm test`、`npm run check`、`npm run coverage` 全部通过。
- `npm test`：1058 项测试，1052 通过，6 跳过（平台限制），0 失败。
- 覆盖率：全局行 95.81% / 函数 94.58% / 分支 84.51%，逐文件地板全部达标。
- 真实 GitHub Actions：DSH 安装冒烟 job 成功；本地 `npm run dsh:smoke` 通过。
