# 网络同步（Git）

> 返回 [主 README](../README.md)。

用于多人项目：每台设备是同一份 Git 仓库的工作副本，主机提供 SSH/HTTP remote，其他设备 **上传** 时推送到主机，**拉取** 时从主机取回。

- **默认关闭**：不启用时不会执行任何网络命令；
- **可选自动同步**（默认关闭）：开启后每台设备按自己的间隔（1–1440 分钟，默认 15）在空闲/轮末、启动后和定时检查时先提交本地变化，再 `pull --ff-only`，最后推送；任何一步失败只记录并提示，不自动合并或强制覆盖。自动同步仍受导出权限 `capabilityExport` 控制，且每台设备的开关和间隔单独保存；
- 本机角色可设为「主机」或「非主机」；主机地址填 `ssh://user@host/path/memory.git`、HTTPS Git 地址，或从 `git remote -v` 复制的 `git@host:path/memory.git`；
- 同一局域网设备填同一个「项目组」名称，便于识别；
- 传输层使用已有 SSH/HTTP remote，插件**不启动**未认证的 Git daemon；认证、SSH key、端口由你的 Git 环境管理；
- 同步内容由用户勾选：知识库、共享用户画像、归档、决策、快照、过程记录、上下文、全部对话目录；
- 默认只选知识库、归档、决策、快照；
- `contexts/` 包含完整对话，勾选前请确认网络和权限可信；
- `user/` 只包含根目录的共享用户画像 `user/profile.json`；各对话写在 `sessions/<key>/user/profile.json` 的画像随「全部对话目录」同步；
- `_usage.json`、RAG 索引、`knowledge.sqlite`（含 WAL/SHM）、`compaction_status.json`、`task-state.json`、`prefix-note.json`、`work-state.json`、导出目录、`.sync/` 本地设置，以及 `.generation`、`.index-log`、`.index-snapshot`、锁目录和临时文件不会同步；旧版本已经提交进仓库的这些派生文件会在下一次提交时从索引移除；
- **上传** = 提交本地变化 + `git push`；
- **拉取** = `git fetch` + `git merge --ff-only`；
- 上传因远端 `main` 领先而被拒时，如果本次上传刚创建了本地提交，会撤销这一个新提交并保留工作区改动，避免留下只能手工 rebase/合并的分叉；如果本地原本就有未上传提交，则保留它并明确提示用面板「变基本地提交」、API `action=rebase` 或 Git 的 `pull --rebase`/手动合并恢复；
- **变基本地提交**是显式的分叉恢复操作：先 fetch，确认 `origin/main`，要求工作区干净，然后执行 `git rebase origin/main`；发生冲突或任何 rebase 失败时立即 `git rebase --abort`，本地提交和工作区回到调用前状态，并报告冲突文件。成功后刷新当前进程的 live store，但仍需要再执行一次上传，不会自动 force-push；自动同步仍然只用 fast-forward；
- 同步仓库固定使用 `main` 分支，不继承本机 `init.defaultBranch`；已有仓库若停在 `master`，会明确提示先执行 `git branch -m main`，不会静默推出第二个分支；
- 拉取前先确认 `origin/main` 存在；不存在时列出远端现有分支，并说明是分支名不一致，而不是误报“本地已分叉”；
- 推送失败或远端已有其他分支时，会列出远端分支；
- 面板状态中的 `ahead` / `behind` 来自 `git rev-list --count --left-right HEAD...@{upstream}`，没有 upstream 时为 0；
- 上传被拒或拉取不能 fast-forward 时停止并报告，不自动合并、不覆盖本地；需要恢复分叉时由用户显式点「变基本地提交」或调用 `action=rebase`；
- 主机和普通设备都使用同一个 remote；主机角色只用于组织项目组和操作方向。

Git 仓库建在当前记忆目录根部，本地同步配置放在 `$DSH_HOME/ai-for-memory/sync/<root-hash>.json`（设备本地，不进入同步仓库）。工作区里的 `.sync/config.json` 不再作为信任来源：远端提交可以带进同名文件，但读取时会被忽略。默认记忆目录位于项目仓库内时，初始化会把该目录加入父仓库的 `.git/info/exclude`（只在本机生效、不提交），避免项目 `git add .` 把它当成 embedded repository；不会改写项目的 `.gitignore`。

**记忆根本身已经是一个 Git 仓库时，插件不会直接接管它。** 新建同步仓库会写入 `.sync/owned` 标记；只有本地写入、且没有被 Git 跟踪的标记，或首个提交是 AI for Memory 旧版同步提交的仓库才允许继续。若 `.sync/owned` 来自远端提交，`initSync` / 推送会拒绝。否则请把记忆根移到独立目录——避免往用户项目的 `.git/info/exclude` 写整块规则、把记忆提交叠进项目历史、或把项目已跟踪文件推到同步远端。

取消勾选某个同步层只表示**本机停止上传该层**：提交仍只 stage 当前勾选的层，但不会用 `git rm --cached` 删除该层已跟踪文件，避免下一次其他设备拉取时把共同远端和历史里的文件删除。工作区文件同样保留；需要从远端彻底移除某一层时，请把它作为明确的破坏性操作在 Git 侧处理，并通知其他设备。

上传/初始化/提交/拉取会按记忆根排队串行执行（进程内 FIFO + `$DSH_HOME` 下跨进程锁，操作锁最多等待 120 秒），避免同一仓库的并发 Git 操作争抢 `index.lock` 或 `HEAD`。本机 Git 命令使用 30 秒超时，`fetch` / `push` / `ls-remote` 等网络命令使用 180 秒超时，避免大仓库或慢网络下把正常传输误杀。拉取成功后会让当前进程内同根（含会话子目录）的 live store 失效文档/搜索缓存并重建 SQLite/FTS 镜像，已打开的进程不需要重载插件即可查到远端新知识；如果某个 live store 的 SQLite/FTS 镜像刷新失败，拉取结果会返回 `ok: false`、`pulled: true` 并附带错误原因，不会把本地索引不一致报成成功。

拉取在 `git fetch` 后、`git merge --ff-only` 前，按 `HEAD..origin/main` 实际会被合并替换的路径取得内容写入闸；取消勾选只是停止上传，已跟踪层仍会被拉取更新，因此不再只按当前勾选的层取锁。提交/推送则在 `git add` 前按所选层取得同样的锁。锁集合包括根存储与 `sessions` 下各对话存储的 staging / archive / knowledge / contexts / decisions / snapshots `.write.lock`、`session.json` 文件锁，以及 user 画像文件锁。尚不存在的层目录也会预先取锁；新对话目录的首次创建还要取得 `sessions/.write.lock` 创建闸，与同步的会话枚举互斥。这样慢速 JSONL 追加、决策记录写入或基于旧快照的 `session.json` 改写在提交/拉取期间不会发布空文件、覆盖刚拉取的远端内容或被再次推送传播；Git 操作锁只串行化 Git，本身不替代这些内容写入锁。

**允许所有层都不勾选。** 空集合会原样保存，不会静默恢复默认四项；此时 `commitSync` / `pushSync` / `pullSync` 直接返回 `stopped: true` 和“已停止同步：没有勾选任何同步层”，不再操作仓库或网络。

## 设置

常规设置保存后会自动重载插件并刷新面板，不需要手动重载。如果重载较慢，会显示“仍在自动重载，稍后会刷新”。网络同步设置写入设备本地的 `$DSH_HOME/ai-for-memory/sync/<root-hash>.json`，保存后立即生效，不需要重载插件。

`auto` 与 `autoIntervalMinutes` 也保存在同一份设备本地配置里，不会随仓库上传；多台设备需要分别开启。

最近一次非跳过的自动同步结果（时间、成功/失败、阶段和错误摘要，字段 `autoLastAt` / `autoLastOk` / `autoLastStage` / `autoLastError`）也保存在设备本地配置中，面板网络同步状态里会显示；失败不会阻塞后续定时重试，也不会把错误当作成功静默吞掉。

---

## 相关：外部 HTTP API

Git 同步适合多设备共享同一份仓库；NAS 只是调用方时，可用 0.8.0 的外部 HTTP API
（默认关闭、Bearer token、默认只读），见 [外部 HTTP API](external-api.md)。两者不要
同时写同一个记忆目录：Git 同步和外部 API 的写锁都是本机锁。

## 相关：NAS 存储

NAS 已经以 SMB/NFS 挂载时，可把 `root` 指向该目录并设置 `storageBackend: network`，
使用网络锁心跳与更长的 stale 窗口，见 [NAS 存储](nas-storage.md)。它仍不是分布式
数据库；需要多设备同步时优先用 Git，不要让多台主机同时编辑同一份语料。
