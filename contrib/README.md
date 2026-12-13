# contrib：可选的配套插件

这里的包不属于 `dsh-ai-for-memory`，也不会随它安装。它们是独立 DSH bundle，按需安装。

## delete-guard

在 `tools/pre-execute` 阶段拦截 shell 工具（`pwsh` / `bash` / `terminal` / `shell`）里**递归删除用户主目录、盘符根目录或 DSH/SSH 状态目录**的命令，默认不拦任何子目录删除。

安装：

```bash
dsh plugin --profile <profile> add <本仓库路径>/contrib/delete-guard
```

或直接用 DSH 插件页「添加插件」选择该目录。安装后重启 DSH 生效。

背景见 [事件复盘](../docs/incident-2026-12-13.md)。单测：

```bash
node --test contrib/delete-guard/test/guard.test.mjs
```
