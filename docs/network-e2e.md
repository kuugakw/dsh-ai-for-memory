# 0.8.0 网络主线端到端验收

> 返回 [主 README](../README.md)。相关功能见 [外部 HTTP API](external-api.md) 与 [NAS 存储](nas-storage.md)。

0.8.0 发布时的测试主要证明各模块行为；这份验收补的是**真实调用链**：真实工具层、真实
`MemoryStore`、真实 HTTP/WebDAV 监听器，以及跨进程共享同一记忆根的写入。脚本在
`scripts/e2e-network.mjs`，不依赖外部模型或第三方服务。

## 覆盖的链路

一次运行会按顺序做五件事，任何一步失败都以非零退出：

1. **插件工具链**：`aim_memory remember`（确认写入）→ `aim_search` → `aim_context save` →
   `aim_context restore`，并检查 restore 真正调用 `agent.inject`，注入正文带记忆数据边界；
2. **真实 HTTP API**：无凭据请求 401；Bearer 检索已写入事实；带
   `externalApiAllowWrites` 写入新事实；再从 API 检索，确认写入文档是未确认状态；
3. **真实 WebDAV 视图**：`PROPFIND` 列出知识目录，`GET` 读到 API 刚写入的知识文件；
   `PUT` 被 405 拒绝；路径穿越返回 400；
4. **重启读取**：销毁监听器，用新的工具/存储实例和新的服务器重新读取同一记忆根；
5. **跨进程共享根**：启动两个独立的 Node 进程，各自通过插件 `apply()` 把
   `storageBackend` 设为 `network`，并发向同一个记忆根写入 10 条确认知识；父进程再从
   文件和存储层确认 20 条都在、`doc_id` 无重复。

第 5 步的两个进程是真正的进程隔离，不是在同一进程里重入锁。

## 怎么运行

```bash
npm run e2e:network
npm run e2e:network -- --json > e2e-report.json
```

默认使用临时目录，不会碰当前配置的记忆根。要在一台已经挂载 NAS 的机器上运行，把
`AIM_E2E_NAS_ROOT` 指向**专用目录**（脚本会在其下再建一个唯一的子目录）：

```bash
AIM_E2E_NAS_ROOT=/mnt/nas/aim-e2e npm run e2e:network
# Windows:
set AIM_E2E_NAS_ROOT=\\nas\share\aim-e2e
npm run e2e:network
```

脚本不会删除外部 NAS 根下的验收子目录，运行后请自行清理。不要把
`AIM_E2E_NAS_ROOT` 指向当前正在使用的记忆根。

## 本机实测（2026-12-14）

环境：Windows（`win32`），Node `v22.24.0` 和 `v26.13.0`，未挂载物理 NAS。
默认临时根 + 网络锁策略，两次运行都是 **5/5 通过**，耗时约 3.6–3.8 秒。其中跨进程
并发写入约 2.5–2.9 秒，其余检查都在 1 秒内。

| 检查 | Node 22 | Node 26 |
|---|---|---|
| 真实工具链：确认写入 → 检索 → 上下文恢复 | 通过 | 通过 |
| 真实 HTTP API：认证/检索/写入/回读 | 通过 | 通过 |
| 真实 WebDAV 视图：`PROPFIND`/`GET`/只读/穿越 | 通过 | 通过 |
| 监听器重建后读取同一根 | 通过 | 通过 |
| 双进程并发写共享根（20 条全部保留） | 通过 | 通过 |

另外把同一脚本放到从 npm 安装的 **`dsh-ai-for-memory@0.8.0`** 包里运行，五项检查结果
仍为 PASS；也就是说这不是只对工作区源码成立的验收。

本仓库的 `test.yml` 在 Ubuntu / Node 22 上执行 `npm run e2e:network`；`publish.yml`
也会在发布前执行同一步。后续发布如果破坏这条链路，发布会被拦住。

## WSL2 本地 SMB/NFS 协议实测（2026-12-15）

环境：Windows 主机 + Debian 13（trixie）WSL2，内核
`6.18.58.1-microsoft-standard-WSL2`；本地服务为 Samba `4.22.11` 与
`nfs-kernel-server` `2.8.3`。这不是实体 NAS，但走的是真实 SMB/NFS 客户端与内核
挂载路径，而不是“本地目录 + network 锁策略”。

| 客户端路径 | Node | 结果 | 耗时 |
|---|---|---|---|
| Windows → WSL Samba SMB3（UNC 根） | `26.13.0` | **5/5 PASS** | 约 9.9 秒 |
| WSL Linux CIFS 挂载（SMB3，同一 Samba） | `22.24.0` | **5/5 PASS** | 约 6.5 秒 |
| WSL Linux NFSv4.2 挂载 | `22.24.0` | **5/5 PASS** | 约 7.2 秒 |

三次都包含双进程并发写共享根并核对 20 条知识全部保留。Windows UNC 复跑时，需要
在同一次命令会话里先用 `net use` 建立到测试共享的凭据会话，否则 Windows 可能把
连接状态显示为 Disconnected。

本地 SMB 挂载实际显示的缓存选项为 `cache=strict,actimeo=1,closetimeo=1`，
NFSv4.2 挂载为默认属性缓存。这只能说明当前 WSL 客户端组合下协议链路可用，**不能**
替代跨物理主机、不同 NFS/SMB 客户端缓存参数、时钟漂移、掉电/延迟 I/O 和 fencing
的验收。

## 这份证据能说明什么、不能说明什么

**能说明：**

- 外部 API 的路由、认证、读写开关确实会到达真实记忆工具，而不是只到 mock `runTool`；
- 外部 API 写入的文档确实被真实存储落盘，并能被检索、被 WebDAV 读到；
- 上下文恢复确实经过真实 `agent.inject` 路径，注入内容带边界；
- 重启后数据仍在；
- 两个独立插件进程共享一个根时，本机文件锁/网络锁路径不会丢这组并发写入；
- 2026-12-15 起，Windows→WSL SMB3 UNC、WSL CIFS 和 WSL NFSv4.2 三条真实协议/
  挂载路径均跑通 5/5，但仍不是实体 NAS 或多物理主机验收。

**不能说明：**

- **没有实体 NAS / 跨主机证据**：本地 WSL2 共享验证了 SMB/NFS 客户端内核的 rename
  和基本挂载链路，但不能证明不同物理主机的属性缓存、时钟漂移、网络中断和延迟 I/O
  下的行为。真正上 NAS 时仍请设置 `AIM_E2E_NAS_ROOT` 重跑，并保留输出；
- **不是真实模型回合**：没有启动 DSH 会话、模型或工具调用循环；它证明插件调用链，
  不重复[端到端答案基准](answer-benchmark.md)的模型答对率评测；
- WebDAV 目前是只读视图（无 `LOCK`），写路径仍走 REST；HTTP 没有 TLS；
- 样本只覆盖这一条验收路径，不替代 `npm test`、覆盖率和平台矩阵。
