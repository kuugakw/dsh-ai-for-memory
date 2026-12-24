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
- `storageBackend: network` 不能与 `knowledgeBackend: sqlite` 同时启用：SQLite 的 WAL 索引依赖同主机共享内存，不支持跨主机网络文件系统。网络根请保持 `knowledgeBackend: json`；需要 SQLite 派生镜像时改用单主机本地根；
- 本地路径也可以显式设置 `storageBackend: network`，但只有确实在共享盘上才需要；
- 没有 `storageBackend: network` 时，UNC 根仍然拒绝，避免把普通记忆目录误放到
  网络共享上。

面板「设置 → 常规与存储」提供本机 / NAS 网络目录开关以及网络锁 stale/等待毫秒；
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
  owner。网络模式下长同步写仍应尽量避免；超过 `networkLockStaleMs` 的同步临界区仍有
  被其他主机接管的风险（同步默认等待限制在 5 秒内，不会为了等锁卡住事件循环 30 秒）；
- 网络文件系统对 `mkdir`、`rename`、`fsync` 的语义取决于 NAS 导出选项；请启用
  SMB2/3 或 NFSv4 的原子 rename，不要使用不支持原子重命名的 WebDAV 映射；
- **仍然不要两台主机同时编辑同一份语料**：网络锁只是降低并发写入风险，不是分布式
  数据库。需要多设备共享时优先用 [Git 同步](network.md)，或在单台主机上用
  [外部 API](external-api.md) 让其他设备调用。

### 时钟、属性缓存与迟到写

- 锁年龄以共享文件系统上的 `lockDir.mtime` 为准；网络模式下还会用同一共享目录里的
  临时探针取得服务端时钟偏移，避免两台主机各自的本地时钟漂移影响接管判断。心跳
  通过原子替换 `owner.json` 让 NAS 服务器刷新目录 mtime，不再用客户端本地的
  `utimes` 覆盖它。
- 判断锁是否来自本机不再只看 hostname：网络模式下会在本机 `$DSH_HOME/ai-for-memory/host-id`
  生成稳定的安装 ID，并写入 `owner.json`。克隆虚拟机/容器等 hostname 重复的环境里，
  来自另一台主机的锁会按 foreign 处理，不会因为本地没有对应 pid 就立即接管；旧版本
  留下的、没有 `hostId` 的锁仍按 hostname 兼容判断。
- NFS/SMB 客户端自己的属性缓存仍可能延迟 mtime 的可见性；真机部署应确认挂载参数
  （例如 NFS 调小 `actimeo`、SMB 关闭激进缓存）并让心跳间隔小于缓存有效期。进程内
  代码无法强制所有客户端旁路内核缓存，因此这仍是环境相关风险，需要真机验收。
- 锁只有互斥，没有数据层 fencing：旧持有者在被接管后若还有迟到 I/O，仍可能覆盖新
  持有者的文件。大语料、断线重连和慢 I/O 场景不要把它当成分布式数据库；需要强一致
  时使用单写者，或通过外部 API / Git 同步把写收口到一台主机。
- 同步锁的默认等待最多阻塞 Node 事件循环 5 秒（`networkLockTimeoutMs` 只约束异步等待；
  明确请求更长同步临界区的存储写锁保留原超时）；
  同目标锁被本进程异步操作持有时，同步路径直接快速失败，不再互等。锁的**临界区**本身
  仍是同步执行，长操作应尽量走异步路径，面板和 HTTP 请求不要与长时间同步写并发。
- 获取锁时必须先成功写入 `owner.json`，写入失败不会进入临界区；网络模式给
  “目录已创建但 owner 还没落盘”的接管宽限为 `staleMs/3`（至少 1 秒、至多 30 秒，
  默认 20 秒），避免慢 NAS 把正在获取的锁误判为崩溃残留。这个宽限只保护获取窗口，
  无法替代属性缓存和 fencing 的边界。

## 首次切换

1. 关闭所有正在使用该记忆目录的 DSH 实例；
2. 把现有记忆目录复制到 NAS（保留目录结构，含 `schema.json` 与各层目录）；
3. 设置 `root` 和 `storageBackend: network`，启动 DSH；
4. 在面板诊断页确认根目录可写、`schema.json` 版本正常；
5. 做一次小规模 `aim_search` / `aim_memory remember` 验证，再恢复常规使用。

切换前备份；Git 同步和外部 API 不要与新的 NAS 根同时写同一份语料。

端到端验收和“没有实机 NAS 时能证明什么”的边界见 [网络端到端验收](network-e2e.md)。
