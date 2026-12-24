# 引用信号与引用率读数

> 返回 [主 README](../README.md)。机制见 [工具说明](tools.md) 与 [功能说明](features.md)。

引用信号把“展示”与“真正引用”分开：`aim_search` / 记忆触发给每条结果标出短稳定句柄 `c_xxxxxx` 和完整 `doc_id`，
模型下一条 assistant 消息引用短句柄（可写成 `[c_xxxxxx]`）或完整 `doc_id` 时，才追加一次真实使用。
短句柄由 `doc_id` 确定性生成，跨检索、跨重载不变。
`[n]` 只是单次结果的临时序号，每次检索都会从 1 重新开始，不再用于跨结果归因。
此前只有单元测试验证这个信号，没有公开的引用率读数。现在补上指标和受控读数。

## 指标定义

`metrics/citation-rate.json` 按记忆根记录：

- **曝光**：一次检索/触发批次中，实际登记给模型的文档事件数；
- **引用**：assistant 消息中命中稳定短句柄或 `doc_id` 的文档事件数；
- `rate = citationEvents / exposureEvents`；
- `uniqueRate = uniqueCited / uniqueExposed`（不同 `doc_id` 数之比）。

没有曝光时 rate 为 `null`，不会写成 0；这避免把“还没测”当成“0% 引用”。
引用事件只在当前会话的账本有效（同轮/20 分钟 TTL），不会把别的会话的引用算到当前文档上。

## 从哪里读线上数据

- `GET /ai-for-memory/api/state` → `live.citation`；
- `GET /ai-for-memory/api/diagnostics` → `citation`；
- 原始账本：记忆根的 `metrics/citation-rate.json`。

读数只包含 `doc_id`、计数、会话标识和时间，不包含记忆正文；它不参与检索排序，也不
写进 `knowledge/_usage.json` 的权重。线上真实会话会随着检索和回答自动累积这些计数。

## 受控在线路径读数（2026-12-14）

发布时没有可公开的线上真实会话样本，因此先用**真实调用链**做一个受控探针，而不是
拿合成数字冒充线上流量：

```bash
npm run bench:citation
npm run bench:citation -- --json > citation-report.json
```

脚本用真实 `aim_search` 暴露 3 篇文档，再用一条固定 assistant 消息引用 `[1]`，
经过与线上相同的 `registerCitationHits()` / `citedDocIds()` / citation-metrics 记录路径：

```text
exposed=3  cited=1  rate=33.3%  uniqueRate=33.3%
```

即这一条受控样本中 **3 篇曝光、1 篇被引用，引用率 33.3%**。`test.yml` 和
`publish.yml` 都会执行该探针。

## 边界

- 这是受控的“真实工具 + 固定回答”读数，不是线上真实用户流量，也不是模型答对率；
- 线上真实引用率需要在实际使用一段时间后，从上面的 API/文件读取；
- 统计的是 `aim_search` 与记忆触发结果中的短稳定句柄/完整 `doc_id` 引用；`aim_ask` 的来源编号是独立命名空间，
  不混入这个引用率；
- `citationEvents` 按文档事件计数，同一文档在多次回答中被再次引用会再次计数；
  `uniqueRate` 按不同文档计数，两者可能不同。
