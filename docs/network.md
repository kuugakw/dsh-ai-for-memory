# 网络同步（Git）

> 返回 [主 README](../README.md)。

用于多人项目：每台设备是同一份 Git 仓库的工作副本，主机提供 SSH/HTTP remote，其他设备 **上传** 时推送到主机，**拉取** 时从主机取回。

- **默认关闭**：不启用时不会执行任何网络命令；
- 本机角色可设为「主机」或「非主机」；主机地址填 `ssh://user@host/path/memory.git`、HTTPS Git 地址，或从 `git remote -v` 复制的 `git@host:path/memory.git`；
- 同一局域网设备填同一个「项目组」名称，便于识别；
- 传输层使用已有 SSH/HTTP remote，插件**不启动**未认证的 Git daemon；认证、SSH key、端口由你的 Git 环境管理；
- 同步内容由用户勾选：知识库、归档、决策、快照、过程记录、上下文、全部对话目录；
- 默认只选知识库、归档、决策、快照；
- `contexts/` 包含完整对话，勾选前请确认网络和权限可信；
- `_usage.json`、RAG 索引、`knowledge.sqlite`（含 WAL/SHM）、`compaction_status.json`、导出目录和 `.sync/` 本地设置不会同步；
- **上传** = 提交本地变化 + `git push`；
- **拉取** = `git fetch` + `git merge --ff-only`；
- 同步仓库固定使用 `main` 分支，不继承本机 `init.defaultBranch`；已有仓库若停在 `master`，会明确提示先执行 `git branch -m main`，不会静默推出第二个分支；
- 拉取前先确认 `origin/main` 存在；不存在时列出远端现有分支，并说明是分支名不一致，而不是误报“本地已分叉”；
- 推送失败或远端已有其他分支时，会列出远端分支；
- 面板状态中的 `ahead` / `behind` 来自 `git rev-list --count --left-right HEAD...@{upstream}`，没有 upstream 时为 0；
- 上传被拒或拉取不能 fast-forward 时停止并报告，不自动合并、不覆盖本地；
- 主机和普通设备都使用同一个 remote；主机角色只用于组织项目组和操作方向。

Git 仓库建在当前记忆目录根部，本地同步配置放在 `$DSH_HOME/ai-for-memory/sync/<root-hash>.json`（设备本地，不进入同步仓库）。工作区里的 `.sync/config.json` 不再作为信任来源：远端提交可以带进同名文件，但读取时会被忽略。默认记忆目录位于项目仓库内时，初始化会把该目录加入父仓库的 `.git/info/exclude`（只在本机生效、不提交），避免项目 `git add .` 把它当成 embedded repository；不会改写项目的 `.gitignore`。

**记忆根本身已经是一个 Git 仓库时，插件不会直接接管它。** 新建同步仓库会写入 `.sync/owned` 标记；只有本地写入、且没有被 Git 跟踪的标记，或首个提交是 AI for Memory 旧版同步提交的仓库才允许继续。若 `.sync/owned` 来自远端提交，`initSync` / 推送会拒绝。否则请把记忆根移到独立目录——避免往用户项目的 `.git/info/exclude` 写整块规则、把记忆提交叠进项目历史、或把项目已跟踪文件推到同步远端。

取消勾选某个同步层后，下次提交会用 `git rm -r --cached` 把该层已跟踪的文件移出索引（工作区文件不删除），只提交仍勾选的层；不会因为文件已经 tracked 就继续上传。

**允许所有层都不勾选。** 空集合会原样保存，不会静默恢复默认四项；此时 `commitSync` / `pushSync` / `pullSync` 直接返回 `stopped: true` 和“已停止同步：没有勾选任何同步层”，不再操作仓库或网络。

## 设置

常规设置保存后会自动重载插件并刷新面板，不需要手动重载。如果重载较慢，会显示“仍在自动重载，稍后会刷新”。网络同步设置写入设备本地的 `$DSH_HOME/ai-for-memory/sync/<root-hash>.json`，保存后立即生效，不需要重载插件。

---

## 相关：外部 HTTP API

Git 同步适合多设备共享同一份仓库；NAS 只是调用方时，可用 0.8.0 的外部 HTTP API
（默认关闭、Bearer token、默认只读），见 [外部 HTTP API](external-api.md)。两者不要
同时写同一个记忆目录：Git 同步和外部 API 的写锁都是本机锁。

## 相关：NAS 存储

NAS 已经以 SMB/NFS 挂载时，可把 `root` 指向该目录并设置 `storageBackend: network`，
使用网络锁心跳与更长的 stale 窗口，见 [NAS 存储](nas-storage.md)。它仍不是分布式
数据库；需要多设备同步时优先用 Git，不要让多台主机同时编辑同一份语料。
