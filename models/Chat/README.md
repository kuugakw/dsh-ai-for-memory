# Chat 模型（可选）

这个目录用于 **对话 / 指令微调模型**（因果语言模型），供插件里需要生成文本的可选能力使用，比如查询改写（`llmRewrite`）。和 Embedding / Rerank 不同，Chat 是**显式开启**的：

- 只把 GGUF 放进 `models/Chat/` 不会自动启动，也不会改变现有端点；
- 在面板「llama.cpp」设置页选中「默认 Chat 模型」并保存后，常开 / 每轮开关模式才会拉起它；
- 启动时不传 `--embeddings` / `--reranking` / `--pooling`，`ctxSize` 默认 8192（要生成文本，2048 不够）。

示例：

```text
models/Chat/
└── qwen3-8b-instruct/
    ├── model.json
    └── qwen3-8b-instruct.gguf
```

```json
{
  "name": "qwen3-8b-instruct",
  "kind": "Chat",
  "modelPath": "qwen3-8b-instruct.gguf",
  "ctxSize": 8192
}
```

文件名里带 `chat` / `chatglm` / `instruct` 的 Loose GGUF 会被推断为 Chat；`instructor-xl` 这类名字不会被误判成 instruct。插件只登记本地服务地址并启动 `llama-server`，不在插件进程内加载权重或运行推理。
