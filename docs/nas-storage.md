# NAS 存储（SMB/NFS 挂载）

> 返回 [主 README](../README.md)。这是 0.8.0 网络主线的第二个阶段：把记忆根目录
> 放到 NAS，而不是让 NAS 调用插件 API。NAS 作为客户端见
> [外部 HTTP API](external-api.md)。

## 先明确边界

第一版支持的是**操作系统已经挂载好的 NAS 目录**：

- Windows：SMB 共享的 UNC 路径，例如 `\\nas\share\ai-for-memory`；
- Linux/macOS：已挂载的 NFS/SMB 目录，例如 `/mnt/nas/ai-for-memory`。

插件不直接实现 SMB/NFS/WebDAV 客户端，也不负责挂载。WebDAV 请先用 OS、NAS 客户端
或 Docker volume 挂成本地目录；**原生 WebDAV 后端不在这一版**，因为记忆存储大量使用
原子 rename、摘要、锁和 fsync，直接换一套 VFS 需要单独的一致性验证。

如果反过来需要 NAS 读取/挂载 DSH 主机上的记忆目录，外部 HTTP API 的
`/webdav/` 提供只读 WebDAV 视图，见 [外部 HTTP API](external-api.md#webdav-只读视图)。

## 配置

```yaml
root: '\\\\nas\\share\\ai-for-memory'   # Windows UNC；Linux 用 /mnt/nas/ai-for-memory
storageBackend: network
networkLockStaleMs: 60000               # 跨主机锁多久无心跳才允许接管
networkLockTimeoutMs: 30000             # 等待锁的最长时间
```

- `root` 是 UNC/网络路径时，必须同时设置 `storageBackend: network`；否则配置校验拒绝；
- 本地路径也可以显式设置 `storageBackend: network`，但只有确实在共享盘上才需要；
- 没有 `storageBackend: network` 时，UNC 根仍然拒绝，避免把普通记忆目录误放到
  网络共享上。

面板「设置 → 常规与上下文」提供本机 / NAS 网络目录开关以及网络锁 stale/等待毫秒；
保存后插件自动重载并应用新策略。

## 锁与一致性

所有读改写仍集中在 `lib/util.js` 的跨进程锁上。网络模式改变两件事：

1. **stale 窗口变长**：`networkLockStaleMs` 覆盖调用方较短的 `staleMs`，避免 SMB/NFS
   的慢 rename 被本机误当成崩溃；
2. **异步锁写 owner 心跳**：持有异步锁期间定时刷新 `owner.json`，其他主机看到
   `owner` 仍在更新，就不会按旧 mtime 接管；锁被接管后旧持有者会因 nonce 不匹配
   停止心跳并放弃释放。

仍有限制：

- **同步锁没有独立心跳**：`withFileLockSync` 在回调期间阻塞事件循环，无法同时定时写
  owner。网络模式下长同步写应尽量避免；超过 `networkLockStaleMs` 的同步临界区仍有
  被其他主机接管的风险；
- 网络文件系统对 `mkdir`、`rename`、`fsync` 的语义取决于 NAS 导出选项；请启用
  SMB2/3 或 NFSv4 的原子 rename，不要使用不支持原子重命名的 WebDAV 映射；
- **仍然不要两台主机同时编辑同一份语料**：网络锁只是降低并发写入风险，不是分布式
  数据库。需要多设备共享时优先用 [Git 同步](network.md)，或在单台主机上用
  [外部 API](external-api.md) 让其他设备调用。

## 首次切换

1. 关闭所有正在使用该记忆目录的 DSH 实例；
2. 把现有记忆目录复制到 NAS（保留目录结构，含 `schema.json` 与各层目录）；
3. 设置 `root` 和 `storageBackend: network`，启动 DSH；
4. 在面板诊断页确认根目录可写、`schema.json` 版本正常；
5. 做一次小规模 `aim_search` / `aim_memory remember` 验证，再恢复常规使用。

切换前备份；Git 同步和外部 API 不要与新的 NAS 根同时写同一份语料。

端到端验收和“没有实机 NAS 时能证明什么”的边界见 [网络端到端验收](network-e2e.md)。
