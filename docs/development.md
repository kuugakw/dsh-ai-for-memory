# 开发与测试

> 返回 [主 README](../README.md)。

## 项目定位

AI for Memory 是面向 DSH 的**项目级记忆插件**。记忆类插件已有不少实现，本项目不声称发明了新品类；发布说明统一使用“本插件的第 N 个正式版”，不要写成“首个项目级正式版”或暗示这是同类插件的第一次出现。

## 版本号与发布

从 `0.1.0` 起使用三段式版本号：

| 位置 | 含义 | 示例 |
|---|---|---|
| 第一位 | 重大更新：工具大范围修改、接口或存储格式调整、需要迁移 | `0.1.0` → `1.0.0` |
| 第二位 | 功能更新：新增工具、动作、面板能力，保持向后兼容 | `0.1.0` → `0.2.0` |
| 第三位 | 修复更新：只修 bug，不改变既有接口 | `0.2.0` → `0.2.1` |

版本号以 `package.json` 的 `version` 为准，README 徽章、发布标签和面板显示必须与它一致。每次发布都要同时更新这三处。

Release 标题**只写版本号**（如 `0.1.1`），不写「第 N 个正式版」之类的附加说明；更新频率高，标题保持与 tag 一致即可。正文说明这次是修复、功能还是重大更新，以及主要变化。

**什么时候改版本号：**

- 本地开发、修 bug、未发布的改动：不改版本号；
- 只有准备发布到 GitHub 时才改：更新 `package.json` 的 `version`（必须是 SemVer 三段式）、README 徽章和发布标签/GitHub Release；`check-metadata` 会同时校验 SemVer 格式、package-lock、README/docs/CHANGELOG 引用；
- 普通开发提交（包括只推送到分支、还没有正式发布的提交）不算发布；
- 判断标准：仓库里的 `version` 始终指向最近一次已发布版本。

发布顺序：

1. 本地跑全部门禁：`npm ci && npm test && npm run check && npm run coverage`；
2. 按重大/功能/修复位更新 `package.json`，并同步 README 的两个徽章、安装命令与“当前版本”行，`docs/features.md` 的对应版本，`docs/installation.md` 的安装命令，以及 `CHANGELOG.md` 的当前版本小节；再跑 `npm install --package-lock-only` 让 lockfile 根版本跟上（元数据检查会校验它）；
3. 再跑一次 `npm run check`，提交发布改动，用 `git tag -s` 打签名 `v*` tag（0.6.0 起强制）；
4. 推送提交与 tag：`publish` 先校验 tag 与 `package.json` 版本一致、`git verify-tag` 通过，并确认 tag 提交已经在 `main` 上，再跑 `npm ci && npm run check && npm test`、覆盖率门禁、2 核模拟、e2e 与基准，发布到 npm（带 provenance），并在成功后自动创建或更新 GitHub Release；不需要手工建 Release，也不需要 PAT。`market` 在 `publish` 完成后基于 `main` 重建索引、部署 Pages，并由 bot 自动把 `market/index.json` 提交回 `main`；只有等 npm packument 确实列出该版本后才会创建/修复 GitHub Release，发布失败不会留下指向空版本的 Release；不需要本地再手工提交（失败不会部署旧索引）。

### npm 发布

npm 上的包名是 `dsh-ai-for-memory`；`package.json` 已移除 `private`，并限制 `files` 只打包入口、lib、scripts、docs、test、locale、示例模型 README、`README.md`、`CHANGELOG.md` 和许可证；`models/.engine.lock` 不会进入 tarball。`CHANGELOG.md` 从 0.6.6 起随包发布（此前只留在 GitHub，安装后的目录里查不到更新记录），`scripts/check-metadata.mjs` 把 `CHANGELOG.md` 列进了 `files` 的必需项，删掉它会让 `npm run check` 失败。

首版 `0.5.1` 已手动发布。包现已配置 GitHub Actions Trusted Publisher：仓库 `kuugakw/dsh-ai-for-memory`，workflow 文件名 `publish.yml`，允许 `npm publish`。后续发布只需要推送 `v*` tag，`.github/workflows/publish.yml` 会跑测试并通过 OIDC 发布，自动生成 npm provenance；需要 npm CLI 11.5.1+、Node 22.14+、公开仓库和匹配的 `repository`。workflow 需要 `id-token: write`，不需要 `NODE_AUTH_TOKEN`。

同一个 workflow 在 `npm publish` 成功后用 `GITHUB_TOKEN`（`contents: write`）自动创建或更新 GitHub Release，标题与 tag 一致；`docs/release-notes-<tag>.md` 存在时优先使用，GitHub 生成的正文只作兜底。已有 Release 会被人工说明更新，不会永远停留在自动生成正文；Release 创建在 npm 发布成功之后，发布失败不会留下指向空版本的 Release。

发布后自动跑 `node scripts/verify-release.mjs <version> --require-tag-signature` 和 `gh attestation verify`：前者核对 npm provenance、OIDC trusted publisher、tarball integrity、`gitHead`/provenance commit 与 tag 提交，以及 tag 签名，后者核对实际发布的 tarball 的 GitHub artifact attestation。0.6.0 起未签名 tag 会让发布失败；公钥与本地/CI 配置见 [发布验证](release-verification.md)。

`0.0.0-stage` 是首次发布流程留下的占位版本，已用 `npm deprecate` 标记废弃（该操作需要 npm 账号的一次性验证码，CI 的 OIDC 令牌不能代替）。

本地手工发布仍可用 `npm publish --dry-run` 检查包内容，再 `npm publish`；本地发布必须满足 npm 的 2FA 要求，且不会生成 CI provenance。

## 开发与测试

插件运行时要求 **Node.js 22.15+**；开发（lint）要求 Node 22.15+ / 24+，因为 ESLint 10 的下限如此，且 `node:sqlite` 与 zstd 从 22.5 / 22.15 起才可用。

```bash
npm ci          # 安装 lint 依赖（CI 使用同一条命令）
npm test        # 单元测试（含面板冒烟测试）
npm run lint    # ESLint flat config：只查正确性（未定义名、未用变量、重复键、ASI 陷阱等）
npm run typecheck # tsc --noEmit: index.js + lib/**/*.js，以及 client.core.js / client.theme.js / client.motion.js（checkJs:true、strict:true）
npm run typecheck:client # 只检查客户端分片（DOM lib，独立 tsconfig.client.json）
npm run check   # 并行跑 lint + typecheck + noImplicitAny ratchet + 元数据/默认检索文档一致性
npm run check:serial  # 同上，串行执行，便于定位单个门禁
npm run coverage # 覆盖率门禁：全局行 ≥93%、函数 ≥92%、分支 ≥82%，并按文件设地板（api/index/tools/store 等）
npm run e2e:network # 真实工具层/HTTP/WebDAV/双进程共享根的端到端验收
npm run bench:injection # 每轮实际注入量公开测量（固定语料，真实 pre-step 钩子）
npm run bench:citation # 引用信号曝光/引用率受控探针
npm run bench:answer:paths # 追问时间序门控与 SQL 路由的答案探针（需模型）
npm run dsh:smoke   # 真实 DSH CLI：隔离 DSH_HOME/profile 安装本包并校验插件行（需已安装 dsh）
```

类型检查覆盖 `index.js` + `lib/**/*.js` 全部模块（`checkJs: true`，`npm run typecheck` 应为 0 错误）；面板核心/主题/动效分片 `client.core.js`、`client.theme.js`、`client.motion.js` 由独立的 `tsconfig.client.json` 检查（DOM lib、`checkJs`、`strict`），`npm run typecheck` 和 `npm run check` 都会跑它。`client.js`、`client.locales.js` 以及承载旧 React 视图/ hook 的 `client.components.js` / `client.views.js` / `client.hooks.js` / `client.dashboard.js` 仍不在严格 tsc 范围里——它们依赖宿主 module-loader 和 React 闭包，不是 Node 模块；这些文件由 ESLint `no-undef`、依赖注入清单测试和 VM 冒烟覆盖。CI 在全部矩阵任务里跑 `npm test` 和 `npm run check`；另有 `test-2core` 任务在 Ubuntu 上用 `taskset -c 0,1` 限制到两个 CPU，并设置 `AI_FOR_MEMORY_CPUS=2` / `AI_FOR_MEMORY_MEMORY_GB=4` 跑完整测试，覆盖最常见的 2 核/4 GB NAS 配置。覆盖率在 `tests` 矩阵只在 ubuntu + Node 22 上跑，避免七个矩阵任务重复付费；tag 的 `publish` 工作流会再跑一次 `npm run coverage`，发布不会绕过覆盖门禁。

**真实 DSH 安装冒烟**：`test.yml` 的 `dsh-smoke` 任务在 ubuntu + Node 24.22.3 上安装固定版本 `@deepseek-ai/dsh@0.3.0-rc.5` 与 `pnpm@12.18.0`，运行 `npm run dsh:smoke`。脚本用系统临时目录下的独立 `DSH_HOME` 和 `smoke` profile 执行真实 `dsh plugin --profile smoke add <本仓库>`，核对安装后的版本与 `package.json` 一致，再用 `dsh --profile smoke --dump-config` 确认组合结果包含 `ai-for-memory` 插件行；它不调用模型，也不触碰当前用户的 `.dsh` 配置。本地可用 `DSH_BIN=/path/to/dsh npm run dsh:smoke` 指向别的 CLI 版本，`node scripts/dsh-smoke.mjs --keep` 可保留临时环境排查。

`test/client-smoke.test.mjs` 在 VM 里加载 `client.js` 和 `client.*.js` 真实分片，用假的 `window.__ModuleLoader__` 和**自包含的 React 桩**跑 `factory()` + `apply()`（`apply` 是 async：先等所有分片到达再注册 slot），并执行一次初始组件渲染，断言面板注册了侧栏入口与主面板、双语标题正确、初始树不抛错；初始视图/设置分区注入按 chunk 源文本替换，因此 hooks 搬进 `client.hooks.js` 后仍覆盖所有视图和设置分区矩阵。它不运行 effects，也没有 jsdom/React DOM：SQL 搜索、批量确认/撤销、引擎启停这类交互仍主要靠 API 路由测试和人工检查，是本仓库明确的测试边界。React 是 DSH 客户端模块加载器在运行时提供的，不是本包的 npm 运行时依赖；测试不能 `import 'react'`，否则 `node_modules` 没装齐时会把“面板冒烟”误报成失败。如果宿主没有提供 React，`client.js` 会抛出一条明确的诊断错误，而不是后续随机的 `undefined.createElement`。

**面板入口与分片**：`client.js` 由宿主的 `window.__ModuleLoader__.load({ id, factory })` 注册，一个包只有一个入口；UI 已拆成八个同包分片：`client.locales.js`（双语字典）、`client.core.js`（纯格式化函数与同源 API 封装）、`client.theme.js`（`colors` / `styles` / `badgeStyle`）、`client.motion.js`（motion CSS 与 `installMotionStyles()`）、`client.components.js`（`PanelIcon` / `Empty` / `LogRow` / `EntryRow`）、`client.views.js`（`LayersView` / `OverviewView` / `DiagnosticsView` / `SettingsView` + `EXTERNAL_PRESETS`）、`client.hooks.js`（设置/诊断/技能/搜索/壳/知识 hooks + 两个 render helper）和 `client.dashboard.js`（`Dashboard` 组合）。`files` 必须包含全部八个分片，否则 npm 包缺分片。入口用 `require.async` 并行取八个分片，全部到达后才构建 `create(deps)` 并注册 slot，因此**同时兼容 0.2.x 与 0.3.x**：0.2.0-rc.1 的模块系统只支持异步分片（其 README 明确“entry and chunk outputs cannot synchronously require another relative `client*.js` output”，且该版本实现里没有 `deps` 字段），0.3.x 额外支持 `deps` 同步分片，但这里不需要。分片由宿主按 `/plugins/<包>/client.<name>.js?rev=<rev>` 提供，文件名必须匹配 `client.<name>.js`。**注册分片的 `chunk` 字段必须是裸文件名**（`client.locales.js` / `client.core.js` / `client.theme.js` / `client.motion.js` / `client.components.js` / `client.views.js` / `client.hooks.js` / `client.dashboard.js`）：带 `./` 会被宿主 `CLIENT_CHUNK_FILE` 校验拒绝（`client-modules: invalid package-local chunk "./client.locales.js"`），`require.async` 随之失败、`apply()` 抛错、整个面板不注册。这个坑只在真实浏览器暴露，VM 冒烟此前按名字存 chunk 不校验名字；`test/client-smoke.test.mjs` 与 `test/panel-chunks.test.mjs` 现在都按宿主正则校验注册名。UI 分片不读取入口闭包：每个 chunk 暴露 `create(deps)`，入口在所有值就绪后一次传入 `React` / `h` / `t` / `styles` / `colors` / `callApi` / `currentPanelSessionId` / `requestPanelConfirm` 等稳定引用，`components → views/hooks → dashboard` 依次组合；确认框的 `panelConfirmState` 用共享可变对象保留 Dashboard 与入口的写回语义。`test/client-core.test.mjs` 覆盖核心分片的纯函数与 API 请求/错误分支，`test/client-theme.test.mjs` 覆盖样式令牌与 `badgeStyle` 状态映射，`test/client-motion.test.mjs` 覆盖 motion 样式只注入一次与清理；`test/panel-chunks.test.mjs` 校验八个分片的注册、`files`、异步加载与依赖注入清单；`test/panel-contract.test.mjs` 和 `test/panel-locale.test.mjs` 通过 `test/panel-sources.mjs` 扫描全部分片，分别钉住 `/state` 字段、`/search/hits` 行形状和双语键一致；`test/panel-views.test.mjs` 校验视图自由变量与 Dashboard 调用点。

**面板视图拆分**：总览 / 记忆数据（六个 tab）/ 诊断 / 设置四个视图位于 `client.views.js` 的 `create(deps)` 内，各自的 Dashboard 局部量通过一个 `props` 包传入；`Dashboard` 位于 `client.dashboard.js`，未显示的视图不再每轮构建整棵树。设置视图把原先散落在返回树里的 11 个 `isSettings` 分支收成一个 `React.Fragment`，props 包因此较大（323 个名字）——这是一张显式的依赖清单，不是最终形态。`test/panel-views.test.mjs` 重新计算每个视图体的自由标识符，断言它们都能在视图的 `props` 解构、chunk 内部声明或 `create(deps)` 解构的依赖里找到，并核对 Dashboard 调用点与解构名单一致——漏传一个名字会在该 tab 打开时 ReferenceError，这个测试先拦住。`test/client-smoke.test.mjs` 还会用改写的初始视图把四个视图各渲染一次。

> 下面几段保留 hook 拆分过程中的历史行数记录；当前这些 hook 与 render helper 都位于 `client.hooks.js` 的 `create(deps)` 内，由 `client.dashboard.js` 的 `Dashboard` 组合，行数不再代表当前文件大小。

**设置表单状态**：108 个 `form*` 的 `useState` 已收进工厂级 `useSettingsFormState()`；它必须由 `Dashboard` 调用而不是 `SettingsView`，因为未保存的编辑要在切换 tab 后保留。`Dashboard` 直接解构这些状态，渲染与 `load` 初始化保持原样；`Dashboard` 的 `useState` 从 206 降到 99。

**设置动作**：`useSettingsActions({ formState, load, … })` 收走了全部 23 个设置动作——第一批 12 个（`saveConfig`、`saveLocalPaths`、`testExternal`、`rotateMcpToken`、`saveNetwork`、`runNetwork`、`toggleNetworkPath`、`saveLocalKind`、`saveLocalCtx`、`stopLocalEngine`、`runRetentionCleanup`、`buildRag`），第二批 11 个（`saveLlamaConfig`、`startLlamaModel`、`stopLlamaModel`、`applyLocalModel`、`loadCloudProviders`、`pollCloudSelection`、`selectCloudModel`、`saveCloudLimit`、`saveCloudProvider`、`testCloudProvider`、`removeCloudProvider`）以及云模型轮询的 `useEffect`。调用点在 `load()` 与 `showTool()` 之后、视图元素构建之前（`buildRag` 还要给总览用），这样既没有 TDZ，也不必改调用方。共享状态仍由 `Dashboard` 持有，通过命名参数进入 hook；`formState` 作为单个对象传递，hook 内部只解构用到的名字。移动的函数体逐行比对过（去缩进后与移动前完全一致），`eslint` 的 `no-undef` 保证没有漏传参数。`Dashboard` 降到 **2907 行**。剩下的 `Dashboard` 状态（99 个 `useState`）集中在诊断、技能/用户层、搜索与 UI 状态，要再按 `useDiagnosticsState` / `useSkillLibrary` 分组搬，并连带搬走对应的 `useEffect`。

**诊断状态**：`useDiagnosticsState({ view, selectedRoot, setNotice, setError })` 收走了 11 个诊断状态（`diagnostics`、`diagnosticsBusy`、`securityCheck`、`selectedConversations`、`bulkBusy`、`sessionLogScan`、`sessionLogBusy`、`sessionLogArmed`、`sessionLogPreview`、`sessionLogResult`、`snapshotCompare`）、6 个动作（`refreshDiagnostics`、`openRecord`、`bulkConversations`、`loadSessionLogs`、`runSessionLogRepair`、`sessionLogRow`）和诊断/概览两个加载 effect。`view` 同时用来在 hook 内派生 `isDiagnostics`/`isOverview`；`sessionLogCard` 仍留在 `Dashboard`（它只是渲染外壳，读 hook 返回的 scan）。hook 在 `content` 构建之前调用，`snapshotCompare` 与 `setSelectedConversations` 的 setter 继续解构给 `LayersView`/`DiagnosticsView`。`Dashboard` 降到 **2764 行**，`useState` 99 → 88。

**技能与用户层**：`useSkillLibrary({ view, tab, scope, panelSession, selectedRoot, settingsSection, setNotice })` 收走了 11 个状态（`skillCatalog`、`userLayer`、`userLayerBusy`、`hitRateDetail`、`hitRateBusy`、`skillBusy`、`skillNotice`、`skillImportSource`、`skillImportName`、`skillRootInput`、`skillRead`）、12 个动作（`loadSkills`、`loadHitRate`、`loadUserLayer`、`actOnUserLayer`、`skillOk`、`skillFail`、`importSkillFromPanel`、`readSkillFromPanel`、`removeSkillFromPanel`、`toggleSkillFromPanel`、`mountSkillRoot`、`unmountSkillRoot`）与三个加载 effect（设置里的技能页、诊断页的命中率、用户层 tab）。`isSettings` 由 `view` 在 hook 内派生；`hitRateCard` 与 `sessionLogCard` 一样留在 `Dashboard` 作渲染外壳。`Dashboard` 降到 **2620 行**，`useState` 88 → 77。

**搜索与临时动作**：`useMemoryActions({ selectedRoot, panelSession, panelScope, showTool, load, setNotice, setToolBusy })` 收走了 15 个状态（`query`、`searchHitKeys`、`searchHitQuery`、`sqlQuery`、`deleteArmed`、`contextClearArmed`、`contextPruneArmed`、`pendingBusy`、`memoryAction`、`memoryText`、`memoryName`、`askText`、`askDocs`、`askBusy`、`askResult`，以及只写的 `setAskAction`）与 8 个动作（`runSearch`、`runContextAction`、`restoreContextRow`、`restoreSnapshotRow`、`resolvePendingUpdate`、`forgetKnowledgeDoc`、`runMemoryAction`、`runAskAction`）。工具抽屉仍由 `Dashboard` 持有（所有设置动作都经它汇报），因此 `showTool` 与 `setToolBusy` 作为参数传入。`Dashboard` 降到 **2432 行**，`useState` 77 → 61。

**面板壳状态**：最后 61 个状态按语义拆成三个 hook——`usePanelShellState()`（`data`/`error`/`busy`/`view`/`tab`/`scope`/`notice`/`openRows`/`listLimit`、导出、工具抽屉）、`useSettingsPanelState()`（MCP、RAG/网络、外部 provider、本地模型与 llama、云模型）和 `useKnowledgeState()`（知识选择、校验与行内编辑）。至此 `Dashboard` 的 `useState` **61 → 0**，组件里只剩派生值、动作与渲染。调用点仍要解构 122 个值/setter，三个 hook 比单个大容器更贴近用途，`Dashboard` 行数从 2553 变为 **2401**。

**两块渲染壳**：`sessionLogCard` 与 `hitRateCard` 的构造搬进工厂级 `renderSessionLogCard()` / `renderHitRateCard()`，只接收自己用到的状态与动作；`Dashboard` 保留同名的一行包装，视图 bag 不变。与上面的 hook 拆分合计，`Dashboard` 由 2553 降到 **2401 行**。四个视图的 SSR 与 jsdom 真挂载（宿主真实 `/state` 载荷）继续通过。

当前测试覆盖七层读写、对话隔离、上下文清理/恢复、知识冲突、模型自述确认、事故记录、SQL 路由、RAG 构建、导出、面板数据组装、安全不变量，以及本地引擎的 GGUF 发现和 llama.cpp 启动参数等。规模、召回与最终答案数据见 [规模压测](benchmarks.md)、[记忆召回基准](recall-benchmark.md) 和 [端到端答案基准](answer-benchmark.md)（`npm run bench:scale` / `npm run bench:recall` / `npm run bench:answer`，发布前手动跑）。

网络主线的端到端证据单独记录在 [网络端到端验收](network-e2e.md)：它使用真实工具、
真实 HTTP/WebDAV 监听器和两个独立进程，不等于单元测试里的 mock 路由。

每轮注入量的公开测量见 [注入量测量](injection-measurement.md)（`npm run bench:injection`）。

全套测试数以 `npm test` 输出为准；测试文件由 `node --test test/*.test.mjs` 自动发现，新增测试文件无需再改 `package.json`；`node --test` 默认按文件并行调度，同一文件内的用例保持顺序。`npm run check` 现在是并行门禁（`check:parallel` 的别名），排障时可用 `npm run check:serial`。依赖 `node:sqlite`、zstd 或平台符号链接/权限能力的用例按运行时能力 `skip()`，CI 同时跑 Node 22 与 24。

`strict` 已全局开启：803 个隐式 any 与 85 个 strictNullChecks 错误全部清零，`npm run typecheck` 直接强制。`npm run typecheck:strict` **不是**再开一次 strict；它是 `noImplicitAny` 的零预算 ratchet（名字是历史遗留），只用来阻止隐式 any 增长。`npm run check` 同时跑 `typecheck`（完整 tsc）和这个 ratchet，所以不会只靠 ratchet 代替类型检查。新增代码必须带参数类型与 null/undefined 收窄；不要为了过门禁加 `@ts-ignore` 或上调预算。新用例若依赖运行时能力，用 `t.skip()` 标注原因，保持这条边界可核对。对抗场景单独列在 [对抗评测](adversarial.md)（`test/adversarial.test.mjs`）。

当前 `tsconfig.json` 的严格项是：`strict: true`（含 `noImplicitAny`、`strictNullChecks`、`strictFunctionTypes`、`strictBindCallApply`、`strictPropertyInitialization`、`noImplicitThis`、`alwaysStrict`）、显式 `useUnknownInCatchVariables`、`noImplicitOverride`、`forceConsistentCasingInFileNames`。`skipLibCheck: true` 只跳过依赖 `.d.ts` 的检查，不放宽项目源码。**未开启** `noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、`noPropertyAccessFromIndexSignature`：这些会强制大量索引/可选属性改写，属于后续独立迁移；当前没有静默假装它们已开。历史上 0.5.22 说的“五个零错误严格子项”是当时的增量，不是今天的完整列表。

**插件激活与卸载**：面板保存配置时宿主会在同一进程里重新 `apply` 一次。因此 `apply` 里的进程级设置（worker 模式、检索缓存预算、引擎槽位与超时默认值）都会先快照旧值，再通过 `ctx.effect` 注册撤回函数；卸载或重载时按相反顺序恢复，避免上一个 profile 的预算泄漏到下一次激活。启动期只做一次的工作（安全体检）由模块内的 `activatedOnce` 跳过第二次；工具、上下文钩子或面板路由注册失败不再只写 `console.error`，而是进入 `runtime.health`，由 `/state` 的 `pluginHealth` 返回最近 20 条，排障时能直接看到「少的是哪个工具」。

**质量门禁**：CI 的 `tests` 工作流在 ubuntu/windows/macos × Node 22/24 上执行 `npm ci && npm test && npm run check`，并额外在 `test-2core` 任务中用 2 CPU affinity + 4 GB 预算重跑完整测试；`publish` 工作流在 tag 上先校验 `v<version>` 与 `package.json` 一致、签名通过且 tag 提交在 `main` 上，再跑 `npm ci && npm run check && npm test`、覆盖率门禁、2 核模拟测试、e2e 与基准，然后 `npm publish --provenance`。README 的两个徽章、安装命令、当前版本行、`docs/features.md` 的对应版本、`docs/installation.md` 的安装版本、`package-lock.json` 根版本与 `CHANGELOG.md` 的小节都必须与 `package.json` 一致，否则 `npm run check` 直接失败。Lint 规则只覆盖 correctness，不引入格式审查，避免大范围重排掩盖真实改动。

主要代码（按领域分组；每个 lib 模块都可从这一层找到）：

```text
index.js                        # 插件入口：apply() 与工具注册

lib/tools.js                    # 九个 aim_* 工具定义（createTools/selectTools）
lib/tool-core.js                # 工具层辅助：schema、工作区/范围、格式化、检索、聊天来源
lib/tools-memory.js             # aim_memory：六层记忆写入
lib/tools-search.js             # aim_search：跨对话检索与 SQL 聚合
lib/tools-related.js            # aim_related：知识联想、关系路径与概念展开
lib/tool-names.js               # 模型可见工具名清单（配置/选择器/状态共用）
lib/tools-context.js            # aim_context：上下文存档工具
lib/tools-decide.js             # aim_decide：高风险决策审查
lib/tools-api.js                # aim_api：DSH 云模型供应商与限流
lib/tools-ask.js                # aim_ask：调用 OpenAI 兼容端点
lib/tools-repair.js             # aim_repair：会话日志诊断与修复
lib/tools-skill.js              # aim_skill：本地技能库
lib/tools-user.js               # aim_user：第七层用户画像
lib/schema.js                   # 工具/MCP 参数的 JSON Schema 校验
lib/config.js                   # 默认值、配置校验、能力令牌与审计

lib/context-management.js       # 上下文清理、恢复、自动整理与锚点
lib/context-topical-clear.js    # 按话题相似度选择、存档并替换被清出的轮次
lib/context-engine.js           # 本地引擎启停与空闲释放
lib/context-reset-plan.js       # 前缀重置规划与按主题选择轮次
lib/snapshot.js                 # 自动快照命名与修剪计划
lib/context.js                  # 上下文保存 / 恢复
lib/pressure.js                 # 上下文预算与压力计算
lib/similarity.js               # 主题相似度（词面 + 向量余弦）
lib/turn-activity.js            # 轮次活动摘要
lib/activity.js                 # 进程内会话活动记录
lib/auto.js                     # 自动整理：窗口结束生成 digest
lib/importance.js               # 知识重要性评分与 TTL
lib/query-understanding.js      # 查询理解与指代性补词
lib/polarity.js                 # 是/否问题的保守极性判断
lib/citations.js                # 引用信号：编号结果与助手后续引用
lib/citation-metrics.js         # 引用信号的曝光/引用计数与引用率
lib/corpus-key.js               # worker 语料的逐文档版本键
lib/claims.js                   # 断言级确定性冲突检测
lib/counterfactual.js           # 触发命中率控制器的反事实探针日志
lib/hit-rate.js                 # 触发漏斗命中率（metrics/hit-rate.json）
lib/injection-metrics.js        # 每轮注入记账
lib/latency.js                  # pre-step 耗时与 token 开销 SLO
lib/tool-stats.js               # 工具调用计数
lib/own-events.js               # session.ownEvents() 的按会话缓存
lib/parallel.js                 # 有界并发小工具
lib/artifact-egress.js          # 出口字节的唯一出口：原子写与出口脱敏
lib/retrieval-defaults.js       # 检索默认值的唯一来源
lib/route-journal.js            # 路由误投日志
lib/episode-hits.js             # 上下文（情节）检索辅助：aim_search / aim_context 共用

lib/store.js                    # MemoryStore 最终类（按层继承组合）
lib/store-core.js               # 构造器、缓存、初始化与共享辅助
lib/store-archive.js            # staging/archive 写入与分类
lib/store-retention.js          # 保留策略清理
lib/store-snapshot.js           # 快照读写
lib/store-context.js            # 上下文存档与恢复点
lib/store-decisions.js          # 决策记录
lib/store-knowledge.js          # 知识库读写、检索、提炼、TTL
lib/store-relations.js          # 概念/关系图谱存储、联想查询与自动候选
lib/knowledge-graph.js          # 关系类型、关联打分与图遍历（纯函数）
lib/relation-discovery.js       # embedding/LLM 关系候选发现（显式调用外部模型，不写图）
lib/migrate.js                  # store 布局迁移

lib/knowledge.js                # 知识规范化、冲突、提炼候选
lib/retrieval.js                # 本地 BM25 / 向量 / RRF
lib/hot-swap-cache.js           # 库级索引/向量的内存热交换层（LRU + 常驻下限）
lib/prefetch.js                 # 按对话使用行为预热数据热层（轮次结束、去抖、预算）
lib/trigger.js                  # 确定性记忆触发：线索/失败/改动的判定、去抖与注入便条
lib/retrieval-session.js        # 会话检索模式与冻结/清理
lib/knowledge-query.js          # SQL 路由与只读执行的对外入口
lib/knowledge-query-parse.js    # 计数/标签/分类/范围解析与查询路由
lib/knowledge-query-sql.js      # SQL 翻译与只读安全校验
lib/knowledge-query-runtime.js  # 临时库、行数/字节限制、执行与格式化
lib/knowledge-sqlite.js         # SQLite 只读镜像
lib/rag.js                      # RAG 分片索引
lib/rag-auto.js                 # RAG 自动刷新调度与重试
lib/external-ops.js             # 外部模型归档/知识/摘要管线
lib/vector.js                   # 通用向量余弦
lib/chunking.js                 # 长文本分块

lib/local-engine.js             # 本地引擎对外入口（重导出）
lib/local-engine-base.js        # 共享状态、进程工具与状态投影
lib/local-engine-config.js      # 模型解析、额外参数校验与启动指纹
lib/local-engine-lock.js        # 引擎锁、进程发现/收养与恢复
lib/local-engine-runtime.js     # 启动、健康检查、日志与停止
lib/engine-gate.js              # 外部端点探测缓存（引擎自动启动门）
lib/model-catalog.js            # 本地模型目录扫描/缓存
lib/model-kind.js               # 模型类别推断
lib/model-meta.js               # model.json 读写
lib/model-paths.js              # 模型根目录/安装目录解析
lib/model-routing.js            # 模型路由与插件配置合并
lib/worker-policy.js            # worker 预算中心（模式/并发默认值）
lib/worker-budget.js            # 插件所有有界资源的账本
lib/worker-limiter.js           # 进程级重型任务槽限制
lib/worker-supervisor.js        # worker 线程的唯一所有者
lib/cpu-pool.js                 # CPU 任务 worker 池（哈希/分词）
lib/cpu-worker.js               # SHA-256 文本哈希 worker
lib/retrieval-async.js          # BM25/向量 worker 的主线程门面
lib/retrieval-worker.js         # BM25/向量打分 worker
lib/rag-async.js                # RAG 余弦 worker 的主线程门面
lib/rag-worker.js               # RAG 余弦打分 worker
lib/turn-task.js                # 轮末维护任务（保留清理/快照/决策/digest/知识提炼）
lib/turn-async.js               # 轮末维护 worker 的主线程门面与 inline 回退
lib/turn-worker.js              # 轮末维护 worker 线程入口
lib/sqlite-async.js             # SQLite 镜像 worker 的异步门面
lib/sqlite-worker.js            # 知识 SQLite 镜像的 worker 所有者

lib/api.js                      # 面板 API 安装器：路由组合与回环信任
lib/api-core.js                 # API 公共件：响应、存储/使用摘要、导出路径、信任检查
lib/api-routes-settings.js      # 设置/云模型/MCP/网络/本地引擎/配置路由
lib/api-routes-memory.js        # 记忆/知识/会话/诊断路由
lib/api-routes-state.js         # 面板总览状态路由
lib/ui-state.js                 # 面板快照构建
lib/usage.js                    # 会话级知识使用权重
lib/audit.js                    # 面板审计日志
lib/api-routes-hit-rate.js      # 命中率/触发指标路由
lib/api-routes-skills.js        # 技能库路由
lib/api-routes-user.js          # 用户层路由
lib/external-api.js             # 面向 NAS 的独立 HTTP API（token、网络绑定、读写开关）
lib/network-storage.js          # NAS 网络根的进程级锁策略与回滚

lib/session-repair.js           # 会话日志修复、扫描与报告（对外入口）
lib/session-log-codec.js        # zstd 帧、序列区间、行编解码与日志发现
lib/session-log-validation.js   # DSH 校验器桥接、消息形状、抢救与修复计划
lib/session-log-publish.js      # 备份、原子替换、冲突报告与回滚
lib/session-doctor.js           # 会话日志诊断
lib/session-write-retry.js      # 会话日志追加遇到 Windows EBUSY 时的有界重试
lib/user-statement.js           # 核对当前用户消息，防止模型自证用户陈述
lib/work-state.js               # 长任务结构化工作集（含 todo_write 待办）、关键内容 pin 与续接包渲染
lib/storage-doctor.js           # 记忆根/权限/空间/JSON 层存储自诊断

lib/egress.js                   # 记忆数据边界与信任标记（唯一定义）
lib/safe-path.js                # 允许目录内的路径解析与 realpath 检查
lib/net-guard.js                # 模型可控请求的地址/网络防护
lib/security-check.js           # 只读安全体检
lib/git-sync.js                 # 基于 Git 远端的多设备同步
lib/auto-sync.js                # 可选的设备本地自动 Git 同步调度
lib/memory-import.js            # 完整快照校验、导入、备份与回滚
lib/gitignore.js                # 把记忆目录写进既有 .gitignore
lib/mcp.js                      # MCP 工具暴露
lib/mcp-token.js                # MCP token 生成与校验
lib/cloud-api.js                # 云模型供应商与 API 探测
lib/cloud-rate-limit.js         # 云服务限流/重试与上下文窗口读取
lib/external.js                 # OpenAI 兼容外部服务
lib/export.js                   # 知识库 / SQL / RAG 导出
lib/dsh-workspace.js            # DSH 工作区解析
lib/registry.js                 # 根目录注册表
lib/scopes.js                   # 对话隔离、共享层、工作区分组
lib/decision.js                 # 决策审查
lib/user-profile.js             # 第七层：面向 AI 的用户画像
lib/skill.js                    # 技能库：发现、搜索、读取、导入 SKILL.md
lib/runtime-state.js            # 一次激活共享的可变运行时状态（含 RuntimeState 类型）
lib/util.js                     # 通用工具（锁、JSON、脱敏、权限）
lib/version.js                  # 插件版本唯一来源

test/knowledge.test.mjs         # 知识、冲突、提炼、TTL
test/knowledge-graph.test.mjs   # 概念/关系图、自动关联、多跳联想与工具
test/relation-discovery.test.mjs # embedding/LLM 关系候选发现与端点校验
test/store.test.mjs             # 分层存储、快照、迁移、锁、路径
test/context.test.mjs           # 上下文清理/恢复、锚点、预算
test/hot-swap-cache.test.mjs    # 库级索引内存热交换层与常驻下限
test/prefetch.test.mjs          # 热层预取：排序、预算、存档、调度去抖
test/trigger.test.mjs           # 记忆触发：线索/报错/改动、去抖、预算与注入记账
test/context-engine.test.mjs    # 引擎生命周期工厂（注入式）
test/retrieval.test.mjs         # BM25/SQL/RAG、RRF、查询理解
test/tools.test.mjs             # 工具/面板/MCP/外部模型/引擎
test/external-api.test.mjs      # 外部 HTTP API：token、绑定、读写开关与端点
test/network-storage.test.mjs   # NAS 网络存储：UNC 根校验、网络锁策略与心跳
test/misc.test.mjs              # 其余边界场景
test/security-invariants.test.mjs # 安全不变量
test/session-doctor.test.mjs    # 会话日志诊断
test/session-write-retry.test.mjs # 会话日志追加 EBUSY 重试与热重载引用计数
test/conversation-access.test.mjs # 会话访问授权
test/api-routes.test.mjs        # 面板路由
test/audit-regressions.test.mjs # 审计回归
test/audit-0803.test.mjs        # 0.8.3 桌面审查问题回归
test/audit-0804.test.mjs        # 0.8.4 补充审查问题回归
test/audit-0806.test.mjs        # 0.8.6 拉取锁复查问题回归
test/import-autosync-queue.test.mjs # 完整快照导入、自动同步与知识候选队列
test/review-fixes.test.mjs      # 用户口述来源、共享召回、工作集、待确认队列与稳定引用回归
test/coverage-memory-extra.test.mjs # 记忆工具与管理动作分支
test/coverage-api-extra.test.mjs    # 面板路由分支
test/coverage-api-fuzz.test.mjs     # 面板路由畸形/空请求冒烟
test/coverage-tools-extra.test.mjs  # 模型工具动作与错误分支
test/coverage-core-extra.test.mjs   # 核心检索、外部 API、导入与关系发现分支
test/coverage-misc-extra.test.mjs   # UI 状态、工作集、引用、同步与本地引擎配置分支
test/coverage-context-extra.test.mjs # 上下文生命周期、续接与清理分支
test/coverage-data-extra.test.mjs   # 外部服务、导出、画像、同步与 RAG 分支
test/coverage-store-extra.test.mjs  # 存储层损坏、空集、回退与保留分支
test/longtask.test.mjs          # 长任务锚点持久化、续接包与轮末自动整理回归
test/pollution.test.mjs         # 上下文污染：通知不参与话题打分、锚点/画像去重、记忆边界、同步排除
test/upgrade.test.mjs           # 升级/热重载：运行态复用、旧异步清理取消、旧版锚点迁移
test/adversarial.test.mjs       # 对抗性输入
test/schema.test.mjs            # 参数 schema
test/long-doc.test.mjs          # 长文档分块/索引
test/layer-boundaries.test.mjs  # 分层边界
test/architecture.test.mjs      # 依赖方向、无环、入口独一与面板独立
test/panel-contract.test.mjs    # 面板读取的 /state 字段与 /search/hits 行形状
test/panel-locale.test.mjs      # 面板 zh/en 字典键一致、t.<key> 引用齐全
test/panel-chunks.test.mjs      # 面板分片的文件名、注册 id、files 与 require.async
test/panel-views.test.mjs       # 面板视图的 props 覆盖与调用点一致
test/client-core.test.mjs       # 面板核心分片：格式化纯函数、同源 API header/body/错误分支
test/client-theme.test.mjs      # 面板主题分片：颜色/样式令牌与 badgeStyle 状态映射
test/client-motion.test.mjs     # 面板动效分片：样式注入一次、清理与无 document 回退
test/client-smoke.test.mjs      # 面板冒烟
test/helpers.mjs                # 共享夹具（临时目录、fake session、事件构造）
test/test-home.mjs              # 每个测试文件独占的 DSH_HOME
test/answer-eval.test.mjs       # 检索答案评测夹具与打分
test/citations.test.mjs         # 短稳定句柄/稳定 doc_id 引用与后续引用信号
test/citation-metrics.test.mjs  # 引用曝光/引用率账本
test/corpus-key.test.mjs        # worker 语料键随非最新文档变化
test/delete-guard.test.mjs      # contrib delete-guard 的主目录别名/镜像目标
test/claims.test.mjs            # 断言级冲突检测
test/counterfactual.test.mjs    # 反事实探针日志
test/cpu-pool.test.mjs          # CPU worker 池与回退
test/hit-rate.test.mjs          # 命中率统计与持久化
test/injection-metrics.test.mjs # 注入记账
test/knowledge-sqlite.test.mjs  # SQLite 镜像与查询
test/latency-integration.test.mjs # 延迟采样接入 pre-step
test/latency.test.mjs           # 延迟 SLO 计算
test/local-engine-lock.test.mjs # 引擎锁/收养/恢复
test/own-events.test.mjs        # ownEvents 缓存
test/parallel.test.mjs          # 有界并发
test/perf-bounds.test.mjs       # 性能边界
test/process-defaults.test.mjs  # 进程级默认值与撤回
test/route-regression.test.mjs  # 路由回归
test/skill.test.mjs             # 技能库
test/storage-doctor.test.mjs    # 存储自诊断
test/tool-stats.test.mjs        # 工具调用计数
test/user-profile.test.mjs      # 第七层用户画像
test/worker-policy.test.mjs     # worker 预算策略
test/worker-supervisor.test.mjs # worker 监管
test/turn-async.test.mjs        # 轮末维护 worker：各层结果、失败、inline 回退与重启
```
---
