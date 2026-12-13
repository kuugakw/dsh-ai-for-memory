# 0.7.14

## 更新亮点

- **DSH 0.3 配置表单兼容**：插件配置页不再显示 `unsupported`，按字段类型/范围/枚举生成表单；原有严格校验与默认值行为保持不变。
- **worker 全局预算与低核降级**：按逻辑核与内存限制重任务并发（1–3 个），双核四线程默认只允许 1 个重 worker 任务，SQLite worker 默认最多 1 个、空闲 60 秒回收；`AI_FOR_MEMORY_WORKERS` 等环境变量可覆盖。
- **独立每轮注入量测量**：新增 `metrics/turn-injection.json`，总览与诊断页显示每轮注入 tokens/字符/块数、来源拆分与 0 注入轮次。
- **8GB 消费级机器收紧**：内存预算预留 2→3 GiB，4C8T/8GB 重任务 3→2，语料缓存 4→2 份。
- **workerMode 开关**：`auto|off|max`，面板「检索与模型」可切换；诊断页新增 Worker 预算卡片。
- **更多计算移入 worker 线程**：RAG cosine、BM25/本地向量检索、FTS5 读取、大块 JSON 解析、SQLite 镜像写入、冲突检测分词预热、RAG 文档哈希。
- **低核 IO/引擎槽位跟随预算**：`mapLimit` 并发、`engineParallelSlots`、`UV_THREADPOOL_SIZE` 按机器预算缩放。

## 2026-12-13 数据丢失事件（单独一节，必读）

2026-12-13，开发机上一段会话脚本把 `$home` 当作临时目录变量赋值；`Remove-Item -Recurse -Force $home` 实际删除了主目录，清空 `~/.dsh` 的会话日志、存储与插件 profile。本插件自己的记忆档案（`.ai-for-memory/sessions/*/contexts/` 的上下文快照）成了主要恢复来源：12 个会话的对话正文重建，1 个从副本逐字节还原，9 个没有快照的会话只剩轮次台账。

本版把三条可选防护写进仓库，**全部默认不启用，用不用由用户决定**：

- [patches/](https://github.com/kuugakw/dsh-ai-for-memory/tree/main/patches)：DSH 0.3.0-rc.1 内核补丁，会话日志被外部删除时抛带恢复提示的 `SESSION_LOG_MISSING`，而不是裸 `ENOENT`；
- [contrib/delete-guard](https://github.com/kuugakw/dsh-ai-for-memory/tree/main/contrib/delete-guard)：独立 DSH bundle，在工具执行前拦截递归删除主目录、盘符根、`.dsh`/`.ssh` 等状态目录的命令；
- 给 `~/.dsh` 做只追加镜像的建议（`robocopy /E`，不会跟着源端删除）。

完整复盘：[docs/incident-2026-12-13.md](https://github.com/kuugakw/dsh-ai-for-memory/blob/main/docs/incident-2026-12-13.md)

## 内核补丁：交给用户

DSH 内核（asar）补丁本版**不自动注入**。发布物只包含补丁说明、脚本和公钥校验材料，是否打、什么时候打由用户自己决定；`patches/` 下的改动不会进入 npm 包的默认运行路径，也不改变插件的默认行为。

## 发布密钥轮换（2026-12-13）

维护者的发布签名私钥随 `~/.ssh` 误删而丢失。已生成新的 ed25519 key 并从本版开始使用，指纹 `SHA256:OEzuQTcV8I6AAmYEs5JUEuT/QsbqyRcMKVEYfuxvxe4`；旧 key 退役，旧公钥仍可从仓库历史找回。v0.6.0–v0.7.13 的旧 tag 签名不在当前 `allowed_signers` 的校验范围内。
