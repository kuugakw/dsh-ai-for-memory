# 可选补丁：DSH 内核（默认不应用）

这里的补丁不是本插件的一部分，也不会被 `npm install` / `dsh plugin` 自动应用。它们针对 DSH 本身，供需要的人自行评估、解包、应用。仓库的测试与发布流程不依赖它们。

## 为什么放在这里

2026-12-13 的一次数据丢失（见 [事件复盘](../docs/incident-2026-12-13.md)）暴露了 DSH 的两处薄弱点：

1. **会话日志被删后，追加写直接抛 ENOENT**，正在运行的那一轮失败，会话从列表中消失；
2. **没有策略层阻止一条 shell 命令递归删除用户主目录**。

第 2 点已经可以用独立 bundle [contrib/delete-guard](../contrib/delete-guard) 解决，不需要改内核；第 1 点只能改内核，因此以补丁形式提供，默认不启用。

## 目录

| 补丁 | 目标版本 | 作用 |
|---|---|---|
| `dsh-0.3.0-rc.1/0001-session-log-missing-append.patch` | DSH `0.3.0-rc.1` 的 `@deepseek-ai/dsh-session-persistence-jsonl` | 追加前先确认日志存在；缺失时抛 `SESSION_LOG_MISSING`（带恢复提示），而不是 `ENOENT`，也**不会**静默重建一个没有 header 的新日志 |

## 应用方式

补丁的路径是包内相对路径（`src/index.ts`），需要在**该包目录**里应用：

```bash
# 1. 解包（会得到 asar-out/dsh/node_modules/@deepseek-ai/...）
npx @electron/asar extract "<DSH 安装目录>\resources\app.asar" asar-out

# 2. 进入目标包
cd asar-out/dsh/node_modules/@deepseek-ai/dsh-session-persistence-jsonl

# 3. 先检查，再应用
git apply --check "<repo>/patches/dsh-0.3.0-rc.1/0001-session-log-missing-append.patch"
git apply "<repo>/patches/dsh-0.3.0-rc.1/0001-session-log-missing-append.patch"

# 4. 重新打包并替换（先备份原 app.asar）
npx @electron/asar pack asar-out app.asar
```

源码检出的仓库（版本与补丁目标一致时）也可以直接 `git apply -p1`，路径对应 `packages/.../session-persistence-jsonl/src/index.ts`，此时用 `--directory` 调整前缀。

## 风险与代价

- 应用后需要重启 DSH；升级 DSH 会覆盖 `app.asar`，补丁随之丢失，需要重新应用。
- 行为变化是有意的：日志缺失不再静默重建，而是**明确失败**并提示从备份恢复。如果你更希望“自动重建、丢掉历史继续跑”，不要应用这个补丁。
- 与官方构建的差异会让问题排查多一个变量；上报前请先用原版复现。
- 补丁只覆盖追加写路径；`repair()`、读取路径遇到外部删除仍可能报错。

## 验证

```bash
# 在干净的包目录里
git apply --check /path/to/0001-session-log-missing-append.patch
```

应用后，删除 `session.v4.jsonl.zstd` 再让会话写入，应得到 `SESSION_LOG_MISSING` 而不是 `ENOENT`。
