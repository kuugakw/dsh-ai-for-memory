# 每轮实际注入量公开测量

> 返回 [主 README](../README.md)。机制见 [功能说明](features.md#37-每轮注入量独立)，端到端调用链见 [网络端到端验收](network-e2e.md)。

`metrics/turn-injection.json` 会记录每轮注入，但此前仓库里没有一份**可公开复现的
测量结果**。`scripts/bench-injection.mjs` 补上这层：它驱动真实的
`agent/pre-step` 钩子和真实的 `MemoryStore`，不调用模型，也不依赖 DSH 宿主。

## 测量方法

对每个场景：

1. 按真实路径安装 `installContextManagement()`，用真实的 `MemoryStore` 写入固定语料；
2. 逐轮触发 `session/event turn/start`、`agent/pre-step`、`session/event turn/end`；
3. 从本轮实际 `session.append()` 的插件消息统计字符和块数，再与
   `metrics/turn-injection.json` 的账本逐轮核对；脚本会断言两者相等，不相等直接失败；
4. 汇总账本的估算 tokens（DSH `tokenMeter.estimateMessage` 优先，否则用插件文档里的
   CJK/拉丁启发式）、精确字符数和块数。

因此 **chars、blocks 是实际追加文本的精确值；tokens 是估算值**，不是提供方账单，
也不是模型输出。

## 场景与结果

2026-12-14，Windows，Node `v22.24.0` 与 `v26.13.0`，两次结果一致。每个场景的
turn 都按顺序执行；`0` 表示该轮没有任何插件注入。

| 场景 | 轮数 | 0 注入轮 | tokens p50 / p95 / max | chars 总计 / 单轮最大 | 说明 |
|---|---:|---:|---:|---:|---|
| 无记忆 | 4 | 4 | 0 / 0 / 0 | 0 / 0 | 没有命中，也没有用户画像/清理注入 |
| 触发便条 | 6 | 2 | 93 / 99 / 99 | 543 / 137 | 有召回线索才注入；重复或已可见时不注入 |
| 用户画像 | 3 | 2 | 0 / 82 / 82 | 100 / 100 | 同一会话同一画像只注入一次 |
| 画像 + 触发 | 3 | 1 | 93 / 168 / 168 | 351 / 217 | 首轮画像和触发各 1 块 |

逐轮明细（tokens / chars / blocks）：

```text
无记忆          0/0/0   0/0/0   0/0/0   0/0/0
触发便条        99/136/1  93/134/1  0/0/0  96/137/1  99/136/1  0/0/0
用户画像        82/100/1  0/0/0  0/0/0
画像 + 触发     168/217/2  93/134/1  0/0/0
```

这组数直接回答了“每轮实际注入多少”：

- 空的/无命中的轮次完全是 **0**，不是每次都塞固定开销；
- 一次触发便条约 **93–99 tokens、134–137 chars、1 块**；
- 用户画像只在会话首次（或画像变化后）注入，不是每轮重复；
- 画像 + 触发同时发生的轮次约 **168 tokens、217 chars、2 块**。

## 怎么复跑

```bash
npm run bench:injection
npm run bench:injection -- --json > injection-report.json
```

JSON 包含每个场景每轮的 `tokens`、`chars`、`blocks`、`bySource`、`actualChars`、
`actualBlocks` 和汇总 p50/p95/max。`test.yml` 在 Ubuntu / Node 22 上、`publish.yml`
在发布前都会执行这个脚本；脚本内的账本/实际字符断言失败会直接拦住 CI。

## 边界

- 这是**固定合成语料**上的公开对照，不是线上所有对话的分布；真实会话应看面板或
  `metrics/turn-injection.json` 的最近样本；
- tokens 使用与插件账本一致的估算口径，未调用 DSH 的 `tokenMeter`，不能当作提供方
  计费 token；
- 这里测的是自动注入的 `trigger` / `profile` 两条常用路径；`reset` 清理提示和显式的
  `aim_context restore` 是事件性注入，使用同一个账本并分别记在 `reset` / `other`，
  不包含在这组“常规每轮开销”表中。
- 测量的是**注入量**，不是“注入后模型一定答对”；答题效果见
  [端到端答案基准](answer-benchmark.md)。
