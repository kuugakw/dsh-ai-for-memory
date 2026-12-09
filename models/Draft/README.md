# 预留分类：Draft（草稿 / 投机解码加速模型）

> 占位目录。**当前版本不消费这里的内容**：扫描器和面板会显示这个分类，但插件不会为它启动推理，也不会把任何调用路由过来。放 `.gguf` 或 `model.json` 都不会影响现有功能。

## 将来用来做什么

给本地 Chat 模型做投机解码（speculative decoding）：用一个小模型先猜 token，大模型批量校验，生成速度可提升约 1.5–2 倍。前提是先有本地 Chat 在跑（`models/Chat/`），并且 `llama-server` 用 `--model-draft`（或 `--draft`）指向草稿模型。

当前 `extraArgs` 白名单不放行 `--model-draft`，所以即使放了草稿模型也用不上；这是等 Chat 实测生成速度不够时再打开的优化项。

## 现在怎么用（不改代码）

- 手动启动：`llama-server --model <chat.gguf> --model-draft <draft.gguf> ...`，然后让插件连接这个已启动的服务（面板「连接已启动的本地服务」填 `baseUrl`）；
- 或者等插件接入后作为 Chat 的加速附件。

```json
{
  "name": "Qwen3-0.6B（草稿，本地服务）",
  "baseUrl": "http://127.0.0.1:8085",
  "model": "qwen3-0.6b"
}
```

## 将来怎么接

参照 `Chat/` 的模式：`kind: "Draft"` → 不单独启动，而是作为某个 Chat 模型的附件（`model.json` 里加 `draftModel`）→ 只允许显式配置。默认关闭，不改变其他模型的行为。
