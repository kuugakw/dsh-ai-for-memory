# 外部 HTTP API（NAS）

> 返回 [主 README](../README.md)。这是 0.8.0 网络主线的第一个外部接口；Git 同步仍是
> 独立的传输方式，二者不互相替代。

外部 API 是插件自己启动的独立 HTTP 监听器，供 NAS 或其他常驻设备调用。它不是 DSH
面板的同源路由，也不是 MCP：NAS 只需要一个 Bearer token 和 JSON，不需要浏览器、
不需要 DSH 会话，也不需要把 NAS 挂成记忆目录。

## 默认关闭，且需要三次显式打开

```yaml
externalApiEnabled: true          # 启动监听器
capabilityExternalApi: true       # 能力授权；没有它时 API 保持关闭
externalApiAllowRemote: true      # 允许绑定非回环地址（NAS 要连时必须）
externalApiAllowWrites: true      # 可选；只有需要 remember 时打开
externalApiHost: 0.0.0.0          # 或某个局域网 IP
externalApiPort: 8765
externalApiReadToken: ''          # 可选；给只读客户端的独立令牌，留空则不启用
externalApiAllowedRoots: []       # 可选；主令牌可访问的记忆根，留空=全部
externalApiReadRoots: []          # 可选；只读令牌可访问的记忆根，留空=继承主令牌范围
externalApiCategory: ''           # 可选；主令牌只检索/写入一个知识分类
externalApiReadCategory: ''       # 可选；只读令牌的知识分类范围，留空=继承主令牌
externalApiMaxTopK: 50            # 可选；主令牌 search top_k 上限
externalApiReadMaxTopK: 50        # 可选；只读令牌 search top_k 上限
```

- 默认 `externalApiHost: 127.0.0.1`，只允许本机访问；
- 绑定 `0.0.0.0` / `::` / 局域网 IP 必须同时设置 `externalApiAllowRemote: true`；
- 公网 IP 字面量一律拒绝，需要出公网时请放在 TLS 反向代理后面；
- 首次开启后生成 `$DSH_HOME/ai-for-memory/external-api-token`，内容只在本机文件里；
  也可以用 `externalApiToken` 显式指定；
- API 默认**只读**；`remember` 需要 `externalApiAllowWrites: true`。
- 可另设 `externalApiReadToken` 给只读客户端；它与主令牌必须不同，即使打开了
  `externalApiAllowWrites`，该令牌也不能调用 `/v1/remember`。留空表示不启用独立只读令牌。
- `externalApiAllowedRoots` / `externalApiReadRoots` 是可选根白名单：前者约束主令牌，
  后者约束只读令牌；`/v1/roots` 只列出当前令牌可见的根，其他根上的
   `search/related/remember/status/contexts` 返回 404。WebDAV 的固定根也必须落在当前令牌的
  允许范围内，否则返回 403。只读白名单留空时继承主令牌白名单。
- `externalApiCategory` / `externalApiReadCategory` 是可选单分类范围：填写后该令牌的
  `search` 强制只查这个分类，`remember` 只能写到这个分类，`related` 强制使用该分类并
  在分类级图 ACL 子图上遍历；请求其他分类返回 403。为避免绕过分类边界，范围令牌不能
  使用 `status`、`contexts`、`contexts/restore` 和 WebDAV 原始文件视图。只读分类范围
  留空时继承主令牌范围。
- `externalApiMaxTopK` / `externalApiReadMaxTopK` 限制单次检索的 `top_k`，范围 1–50；
  超过上限的请求返回 403。未显式传 `top_k` 而工具默认值超过上限时，自动压到上限。

面板「设置 → 集成 → 外部 HTTP API」也提供外部 HTTP API 开关、监听地址/端口、局域网/写入
开关和 token 设置；保存后自动重载插件。

## 认证

所有 `/v1/*` 路由都需要主令牌或只读令牌：

```http
Authorization: Bearer <token>
```

也接受 `X-API-Key: <token>`。`GET /health` 不需要 token，只返回服务名和版本，不返回
记忆内容。token 比较使用哈希后的常数时间比较；不要在 URL 查询参数里放 token。

主令牌在 `externalApiAllowWrites: true` 时拥有写权限；`externalApiReadToken` 永远只有
读权限。WebDAV 的 Bearer/Basic 认证也接受这两个令牌，但 WebDAV 本身始终只读。

## 端点

| 方法 | 路径 | 作用 |
|---|---|---|
| `GET` | `/health` | 健康检查，不需要 token |
| `GET` | `/v1/capabilities` | 返回 API 版本、当前令牌角色、可读/可写状态、端点能力、限制、根白名单范围和只读 WebDAV 信息 |
| `GET` | `/v1/roots` | 列出已登记的记忆根目录 |
| `POST` | `/v1/search` | 检索知识库；体 `{root, query, scope?, top_k?, mode?, detail?}`，`scope` 默认 `shared` |
| `POST` | `/v1/related` | 知识联想；体 `{root, doc_id?, concept?, query?, depth?, limit?, include_auto?, category?}`，`limit` 受令牌 `max_top_k` 限制；分类范围令牌强制使用该分类，并在分类级图 ACL 子图上遍历 |
| `POST` | `/v1/remember` | 写共享层；体 `{root, text, category?, tags?, url?, confidence?, request_id?}`，需要写开关 |
| `GET` | `/v1/status?root=...` | 记忆状态摘要 |
| `POST` | `/v1/contexts` | 上下文存档列表；体 `{root, scope?}` |
| `POST` | `/v1/contexts/restore` | 恢复上下文；体 `{root, context_id}` |

返回统一是 JSON；工具类结果放在 `text` 字段，保留原有的来源、短稳定引用 `c_xxxxxx` / `doc_id` 和边界提示：

`remember` 还返回结构化字段 `doc_id`、`revision`、`merged`、`needs_confirm`、`persisted` 和 `replayed`。可选 `request_id`（1–200 字符）用于幂等重试：同一个根下相同 `request_id` 与相同写入内容会重放首次响应且不再调用写入工具；相同 `request_id` 配不同内容返回 409。同一 server 实例内正在执行的请求也会核对内容指纹：相同内容的并发重试复用首次响应并标记 `replayed: true`，不同内容立即返回 409，不会借用另一次执行的 200 响应。去重记录按根保存在 `$DSH_HOME` 的本地状态目录中，保留 24 小时，同时限制最多 200 条和 1 MiB（超过时按时间淘汰最旧记录，至少保留最新一条）；同根同请求号的检查和执行由跨实例/跨进程文件锁串行化，多个 server 实例或操作系统进程同时收到同一请求时也只会执行一次写入工具。执行写入工具前会先落盘预留记录：记录路径不可读、损坏或不可写时请求直接失败，不会执行写入；写入工具已执行但完成记录保存失败时返回 500，需先核对写入结果。若同一请求号留下未完成预留（例如进程在工具执行期间退出），重试返回 409 而不会自动再执行一次，请确认结果后换用新的 `request_id`。

```json
{"ok":true,"tool":"aim_search","root":"D:\\project\\.ai-for-memory","text":"..."}
```

示例：

```bash
TOKEN=$(cat ~/.dsh/ai-for-memory/external-api-token)
curl -s http://nas-host:8765/health
curl -s -H "Authorization: Bearer $TOKEN" http://nas-host:8765/v1/capabilities
curl -s -H "Authorization: Bearer $TOKEN" http://nas-host:8765/v1/roots
curl -s -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"root":"D:\\project\\.ai-for-memory","query":"发布前要跑什么"}' \
  http://nas-host:8765/v1/search
```

## WebDAV 只读视图

同一个监听器在 `/webdav/` 提供**只读** WebDAV 视图，NAS 可以直接挂载查看：

```text
http://nas-host:8765/webdav/
```

- 随外部 API 一起开启，同样需要 `externalApiEnabled` + `capabilityExternalApi`；
- 需要固定 `root` 配置；没有固定根目录时返回 503；
- 认证用 HTTP Basic，用户名任意，密码填 `externalApiToken`（或自动生成的
  `external-api-token`）；也接受 Bearer / `X-API-Key`；
- 支持 `OPTIONS`、`PROPFIND`（Depth 0/1）、`GET`、`HEAD`；
- 不支持 `PUT`/`DELETE`/`MKCOL`/`MOVE`/`LOCK`，写操作请走 `/v1/remember` 或面板；
  这样挂载客户端不能绕过记忆层的索引、锁和确认状态直接改原始文件；
- 跳过 `.lock`、临时文件、符号链接，以及 `.git`、`.sync`、`backups/` 等内部
  目录；内部目录不会出现在 `PROPFIND` 列表里，直接按路径访问也返回 404。`.git`
  可能含 remote 凭据，`backups/` 保存迁移前的明文副本，都不应通过只读视图暴露；
  路径越出 `root` 返回 400/403。

这是 NAS 访问记忆目录的 WebDAV 入口，不是“把插件根目录放到 WebDAV 服务器上”的
原生存储后端；后者需要替换存储层的文件系统抽象，见 [NAS 存储](nas-storage.md)。

## NAS 侧建议

- **备份/索引**：定时调用 `/v1/search`、`/v1/contexts` 读取；不要直接对记忆目录做
  多机同时写入。外部 API 和 DSH 在同一个进程里，写锁仍是本机锁。
- **写入**：只在确实需要 NAS 往共享层追加知识时打开 `externalApiAllowWrites`；写入的
  文档是模型/外部来源，默认未确认，检索会降权。
- **网络**：只在 LAN/VPN/Tailscale 内监听；跨公网必须加 TLS 反向代理，并限制来源。
- **凭据**：token 文件按敏感文件管理；不要写进 NAS 的公开配置或日志。
- **单实例**：一个记忆根同一时间只让一个主机进程写；需要多设备同步时继续用
  [Git 同步](network.md)，不要两个进程同时写同一个 NAS 挂载目录。

## 与 MCP 的区别

| | MCP | 外部 HTTP API |
|---|---|---|
| 监听 | DSH 的回环 Web 服务器 | 插件自己的独立监听器 |
| 客户端 | Claude Desktop / Cursor 等 MCP 客户端 | NAS、脚本、任意 HTTP 客户端 |
| 默认网络范围 | 回环 | 回环；局域网需要显式开关 |
| 协议 | MCP JSON-RPC | REST/JSON |
| 工具面 | 可按 `mcpTools` 白名单裁剪 | 固定 read/write 小接口，不暴露 export/forget/repair |

## 已知边界

- 端到端验收（真实工具层 + HTTP + WebDAV + 双进程共享根）见 [网络端到端验收](network-e2e.md)；
- 外部 API 不提供 TLS；明文 HTTP 只适合可信 LAN 或前置 TLS 代理；
- 根白名单/单分类范围/检索上限已按 token 类型约束；仍没有用户身份、子目录级或查询文本级 ACL；
- 知识联想默认按共享层读取；分类范围令牌调用 `/v1/related` 时强制带该分类，图在读取前只保留该分类文档、直接连到这些文档或命中其标签的概念，以及两端都在允许集合内的关系，禁止沿关系边绕过分类边界；请求指定其他分类返回 403；根白名单仍照常约束 `root`；分类图过滤是**读路径 ACL**，图谱写删不在外部 API 暴露，仍由本地管理面保护；
- 没有独立的速率限制和审计 UI；写入会写审计日志，REST 和 WebDAV 的认证失败也会记录；
- NAS 作为**存储**（SMB/NFS 挂载）见 [NAS 存储](nas-storage.md)；它不在这个 HTTP
  API 里实现，二者可以并存但不要同时写同一份语料。
