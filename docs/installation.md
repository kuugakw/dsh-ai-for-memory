# 安装、升级与首次使用

> 返回 [主 README](../README.md)。

AI for Memory 是面向 DSH 的项目级记忆插件。下面从排除记忆目录开始，完成安装和第一次使用。

## 安装

### 1. 把记忆目录排除出 Git

默认记忆目录是工作区下的 `.ai-for-memory/`。里面可能有完整对话和内部信息，第一次使用前请在你的项目根目录的 `.gitignore` 中加入：

```gitignore
.ai-for-memory/
```

确认：

```bash
git check-ignore -v .ai-for-memory/
```

如果已经提交过，`.gitignore` 不会删除历史记录；需要先 `git rm -r --cached .ai-for-memory`，再视情况轮换密钥或清理历史。

插件只做一层兜底：默认目录首次创建、且 `.gitignore` 已存在时，会尝试追加这条规则；不新建 `.gitignore`，也不会处理自定义目录。项目没有 `.gitignore`、或目录已存在但未被忽略时，`aim_memory status` 和面板会明确警告，不会静默当作已保护。仍然建议你自己确认。

### 2. 安装 bundle

推荐从 npm 安装：

```bash
dsh plugin --profile <profile> add dsh-ai-for-memory@0.9.5
```

`<profile>` 换成你的 DSH profile（例如 `desktop`）。安装后重启 DSH；工具、侧栏入口和面板由 bundle 自动加载。

也可以在 DSH 的 **设置 → 插件 → 添加插件** 中直接填 npm 包名 `dsh-ai-for-memory` 安装。

### 安装时报 `ERR_PNPM_UNEXPECTED_STORE`

如果日志里出现：

```text
The store at C:\Users\<你>\AppData\Local\pnpm\store\v11 is not used because packages cannot be hard linked from it into this project.
Using the store at D:\.pnpm-store\v11 instead.
[ERR_PNPM_UNEXPECTED_STORE] Unexpected store location
The dependencies at "D:\...\profiles\desktop\node_modules" are currently linked from the store at "C:\...\pnpm\store\v11".
pnpm now wants to use the store at "D:\.pnpm-store\v11"
```

这不是插件包的问题，是 DSH profile 的 `node_modules` 和 pnpm store 不在同一个盘：

- profile 在 `D:`，旧 store 在 `C:`，pnpm 无法跨盘硬链接，于是回退到 `D:\.pnpm-store`；
- 但现有 `node_modules` 仍链接自 `C:` store，pnpm 拒绝在不重装的情况下换 store。

在**那个 profile 目录**里任选一种修法：

**A. 把 store 也放到 D:，重装一次 profile 依赖（推荐，硬链接最快）**

```powershell
cd D:\ai\dsh\home\profiles\desktop
pnpm config set store-dir D:\.pnpm-store --location project
pnpm install
```

然后重试 `dsh plugin --profile desktop add dsh-ai-for-memory@0.5.26`。`pnpm install` 会把现有依赖重新链接到 D: store；不需要删 `pnpm-lock.yaml`。

**B. 保留 C: store，允许跨盘复制**

```powershell
pnpm config set store-dir C:\Users\<你>\AppData\Local\pnpm\store\v11 --global
pnpm config set package-import-method copy --global
```

然后重试安装。复制比硬链接慢、占双份空间，但不用重装整个 profile。

**C. 只修这个 profile、不改全局**

在 `D:\ai\dsh\home\profiles\desktop\.npmrc` 写入：

```ini
store-dir=D:\.pnpm-store
package-import-method=copy
```

再执行 `pnpm install` / 重试安装。

修完后用 `dsh plugin --profile desktop list` 确认插件已加载；如果 profile 目录不是 `D:\ai\dsh\home`，把路径换成你的实际 `DSH_HOME`。不要为了绕过这个错误直接删 `node_modules` 之外的文件；真正的修法是让 store 和 profile 同盘，或显式允许跨盘复制。

**从插件索引安装**（DSH 实验特性）：在 **插件 → 实验性插件** 里开启 **Custom plugin indexes**，进入 **发现 → 添加索引源**，填入：

```text
https://kuugakw.github.io/dsh-ai-for-memory/index.json
```

索引里列出 0.5.1 及之后的全部版本，选中版本确认即可安装，不用手输包名。索引文件本身在仓库的 `market/` 目录，由 tag 触发的 `market` workflow 自动更新并发布到 GitHub Pages。

本地开发或离线安装仍然可以用目录：

```text
plugin_manager action=install_bundle target=<dsh-ai-for-memory 目录>
```

安装后应看到：

- 工具：`aim_memory`、`aim_search`、`aim_context`、`aim_decide`、`aim_ask`、`aim_api`、`aim_repair`；
- 侧栏入口「AI 记忆」；
- 面板页面，包含七层浏览、外部模型和设置。

环境要求：

- **Node.js 22.15+**：`node:sqlite` 与 zstd 内置模块从该版本起可用；
- **DSH 0.2.x–0.4.x**（`engines.dsh` 为 `>=0.2.0-rc.1`，不设上限；当前验证到 `0.4.0-rc.1`，兼容工作区存储 v3 的环境目录与旧 v2 `path`、`session-<id>`/裸 id 会话目录；运行时优先使用 `workspaceRegistry` 服务，所以默认 JSON 之外把 workspace 存储域切到 SQLite 时面板分组和 doctor 仍可用。高于 0.4 能安装但未验证；会话日志体检只按 v4 格式工作，格式变了会报「版本不支持」而不是改坏文件）；
- **SQL 查询和 SQLite 镜像**需要运行时有 `node:sqlite`（Node 22.5+ 起内置）；
- RAG 的三种模型模式：本地算法不需要外部服务；Embedding 语义只需要 Embedding；双模型模式需要 Embedding + Rerank；

### 3. 验证

```text
aim_memory action=status
```

能看到过程记录、归档、快照、知识库、决策、上下文的统计，以及 JSON 底座、SQL 镜像和 RAG 状态，就说明基本可用。

### 4. 升级与卸载

升级前先备份整个记忆目录。

```bash
# 升级到当前 npm 最新版
dsh plugin --profile <profile> add dsh-ai-for-memory@latest
```

安装后重启 DSH。旧 bundle 也可以先在「设置 → 插件」里移除，再重新安装；不建议只替换文件。

卸载：

```bash
dsh plugin --profile <profile> remove dsh-ai-for-memory
```

用 `plugin_manager` 安装的本地目录，仍用 `plugin_manager action=remove_bundle target=dsh-ai-for-memory` 卸载。

旧的根目录数据会留在共享层；旧对话目录会在下次使用或下一轮结束时补上元数据。旧版 RAG 单文件索引不再读取，需要重新建立。

---

## 第一次使用

开始前先知道：插件默认开启自动整理（`autoEnabled: true`）。云端模型默认每 5 轮、上下文占用达到 50% 或单次请求超过 60000 tokens 时自动清理旧上下文；本地模型默认使用独立的宽松配置（85% 阈值、不设 token 上限、不做定期整理、保留更多当前工作），面板 **设置 → 常规与存储 → 本地模型上下文** 可调整或强制指定云端/本地。清理前会先存档；任务进行中会留下“当前请求 + 最近进展 + 已改文件/命令/待办清单/失败项/约束 + 已钉住内容 + 相关记忆”的续接包，但旧消息仍会从当前对话窗口消失。关键步骤可在模型内用 `aim_context action=pin` 钉住，或 `workstate` 保存结构化工作集；不需要自动整理时，到面板 **设置 → 常规与存储 → 自动整理** 切到手动（或配置 `autoEnabled: false`）。自动快照也默认开启，与自动整理分别控制。

下面是一组最小示例。

```text
# 1. 记一条过程记录；verify=pass 的记录才容易被自动提炼
aim_memory action=stage content="修复了导出中文文件名 500 的问题" kind=error verify=pass

# 2. 归档过程记录
aim_memory action=archive

# 3. 写一条知识
aim_memory action=remember text="发布前必须跑 npm test" category=workflow_rules

# 4. 检索
aim_search query="发布前要做什么"

# 5. 预览能从各层提炼出什么，不写盘
aim_memory_admin action=promote dry_run=true

# 6. 上下文清理（先存档，之后可 restore）
aim_context action=save name=before-cleanup
aim_context action=clear
```

注意：第 3 步写入的知识默认是**未确认的模型自述**。到面板知识库页，确认无误后点「确认这条」，它才会变成已确认事实。

---
