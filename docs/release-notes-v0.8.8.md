# 0.8.8 — 上下文清理与长任务检索加固

**状态**：正式发布；从 `0.8.7` 升级。  
**日期**：2026-12-22

0.8.8 是缺陷修复版本，重点修复长任务中工具结果被原位裁剪后的清理边界、相似度清理误选已清出轮次、续接包相关记忆被未确认条目占满 top-3，以及网络同步/NAS 锁的几个恢复与超时问题。本次不包含存储 schema 迁移，现有记忆根可直接升级。

## 上下文清理

- **工具调用与裁剪结果一起保留边界**：`collectTurns` 区分原始 append 与 replacement；DSH 裁剪旧 `tool/result` 后，清理计划按最终 surface 槽位定位，避免只清掉 assistant 的 tool-call 却留下 replacement result。
- **replacement 不再进入当前轮文本**：replacement 不写入当前轮的 `seqs`、`user`、`assistant` 或 `notices`，原生 compaction checkpoint 和插件便条不会重新改写正在运行的那一轮。
- **相似度清理只选可见且连续的可清轮次**：已经不在 surface 上、或被历史清理切碎的轮次不再被相似度选择；轮末兜底只处理仍存活的旧轮次，状态 `kept` 报告实际剩余轮数。
- **`raw_events` 不夹带保留轮次**：日志区间只用被清轮次的原始 append 地址计算，replacement 按 seq 单独收集；turn 边界和日志独有事件仍保留，但不会因为 replacement 的 seq 更晚而把中间的保留轮次一起归档。
- **清理并发与性能**：同一对话的 surface 修改串行执行；过滤与分组共用一次 surface 索引，避免长对话的 O(轮次 × surface 节点) 重复建表；取消或插件卸载后的清理落下 `skipped/disposed`，不会长期停留在 `started`。

## 长任务检索

- **续接包相关记忆先扩窗口再过滤**：先拿更宽的候选页，再筛选 `verified` 且非 `recency_only` 的条目。未确认的网页/作者条目不能再占满原来 top-3 并挡住排在后面的已确认知识；最终仍最多 3 条。

## 网络同步与 NAS

- **push 被远端领先拒绝后的恢复**：只撤销本次 push 刚创建的本地提交并保留工作区改动；本地原本已有的未上传提交不撤销，并提示用 `pull --rebase`/手动合并恢复。
- **超时分层**：本地 Git 命令 30 秒，`fetch`/`push`/`ls-remote` 等网络命令 180 秒；跨进程同步操作锁最多等待 120 秒，避免慢网络和大仓库被短超时误杀。
- **NAS 锁识别同名主机**：网络模式在 `$DSH_HOME/ai-for-memory/host-id` 保存稳定安装 ID 并写入锁 owner；同名虚拟机/容器不会被误判为本机，旧锁无 hostId 时仍按 hostname 兼容。
- **WebDAV 审计与设备配置**：WebDAV 认证失败写入 `external-api.auth` 审计；设备本地同步配置按 canonical 路径定位、写临时文件后 rename，并兼容旧路径读取。

## 验证

- `npm run check`：lint、类型检查、严格隐式 any 检查、元数据和文档检查通过。
- `npm test`：834 项测试，828 通过、6 跳过、0 失败。
- `npm run coverage`：全局行覆盖率 92.5%、函数覆盖率 91.9%、分支覆盖率 74.02%，逐文件下限通过。
- `npm run e2e:network`：真实工具/HTTP/WebDAV/双进程网络验收通过。

## 升级步骤

```bash
# 1. 备份当前记忆根目录（默认 <workspace>/.ai-for-memory）
# 2. 升级
dsh plugin --profile <profile> add dsh-ai-for-memory@0.8.8
# 3. 重启 DSH 并刷新面板
```

从 `0.8.7` 升级不需要恢复语料或手动迁移配置；本机任务状态、同步配置和已有上下文存档保持兼容。

升级后自检：

- 长任务经工具结果裁剪、压力重置或轮末清理后，工具调用与结果不会被拆散。
- 续接包的“相关记忆”只包含已确认知识，且不会被未确认条目挡住。
- 两台同名主机共享 NAS 时，锁记录包含稳定安装 ID；WebDAV 认证失败可在审计日志中看到。

## 回滚

本次没有存储 schema 迁移；回滚到 `0.8.7` 不需要恢复语料。新版本写入的 `host-id` 仅用于网络锁，旧版本会忽略。
