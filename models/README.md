# 本地模型目录（手动放置）

插件本身不下载权重。这个目录是插件自带的**示例/可选扫描源**；真正属于你的配置应放在 `$DSH_HOME/ai-for-memory/models/`（默认 `~/.dsh/ai-for-memory/models/`），更新插件时不会丢失。

支持的布局（用户目录和插件目录都适用）：

```text
models/
├── Embedding/          # 已接入：检索 / RAG 的向量
│   └── bge-m3/
├── Rerank/             # 已接入：BM25 候选精排
│   └── bge-reranker-v2-m3/
├── Chat/               # 已接入（可选、默认关闭）：查询改写等文本生成
│   └── qwen3-1.7b-instruct/
├── —— 以下为预留占位（当前不消费，只占位）——
├── Vision/             # 视觉多模态（VLM）
├── OCR/                # 文字识别
├── Speech/             # 语音识别 / 合成
├── Sparse/             # 稀疏检索（SPLADE 等）
├── Classifier/         # 判别 / NLI / 情感
├── Draft/              # 草稿模型（投机解码加速）
└── Routing/            # 路由模型
```

用户目录中的同名模型优先于插件自带的 `models/`。

## 预留分类（占位符）

`Vision/`、`OCR/`、`Speech/`、`Sparse/`、`Classifier/`、`Draft/`、`Routing/` 都是**预留分类**：扫描器和面板会识别并显示它们，但当前版本没有任何调用方消费这些模型——插件不会自动启动它们，启动按钮只会得到「该分类仅预留」的提示，它们也不会影响 Embedding / Rerank / Chat 的解析和可用性。

占位目录的意义是：将来接入某类能力时，目录结构、`model.json` 写法和面板展示都已经就位，不需要迁移模型文件。每类目录里的 `README.md` 写明了「将来用来做什么、现在怎么接自建服务、将来怎么接插件」。这些目录**留空也不影响任何功能**，放一个 `.gguf` 或 `model.json` 也不会被消耗。

原则是**能本地就本地**：云端接口只是可选项和后备，不是唯一路径。已接入的三类（Embedding / Rerank / Chat）都支持「连接已启动的本地服务」或「插件托管 `llama-server`」；预留类将来接入时也沿用同一模式（显式选择才启动、默认关闭、不改变现有行为）。

## model.json

### 直接连接已启动的服务

```json
{
  "name": "bge-m3（本地服务）",
  "baseUrl": "http://127.0.0.1:8080",
  "model": "bge-m3"
}
```

### 由插件启动本地引擎

```json
{
  "name": "BGE-M3（GGUF）",
  "engine": "llama.cpp",
  "model": "bge-m3",
  "pooling": "cls",
  "modelPath": "bge-m3-Q8_0.gguf"
}
```

- `engine`：目前支持 `llama.cpp`。有 `.gguf` 时默认即为它。
- `kind`：`Embedding` / `Rerank` / `Chat` 之一；省略时按目录名或文件名推断。
- `modelPath`：相对于模型文件夹的 GGUF 路径；省略时自动查找文件夹里的 `.gguf`。
- `binary`：`llama-server` 可执行文件；省略时用 `DSH_LLAMA_SERVER` / `LLAMA_SERVER` 环境变量，再退回 PATH 里的 `llama-server`。
- `pooling`：Embedding 模型的池化方式，BGE-M3 建议 `cls`；Rerank 固定 `rank`；Chat 不使用。
- `ctxSize`：上下文长度，Embedding / Rerank 默认 8192，Chat 默认 4096。
- `port`：指定端口；省略时自动选一个空闲的 loopback 端口。
- `extraArgs`：额外传给 `llama-server` 的参数数组。
- `startupTimeoutMs`：启动等待时间，默认 120 秒。

面板「模型与检索」里的本地模型卡片会显示「已发现 GGUF（本地引擎）」，点击「启动引擎并填入」后，插件会启动：

```text
llama-server -m <gguf> --host 127.0.0.1 --port <空闲端口> --ctx-size 8192 \
  --embeddings --pooling cls
```

Rerank 模型使用 `--reranking`，例如：

```json
{
  "name": "BGE Reranker v2 m3（GGUF）",
  "engine": "llama.cpp",
  "model": "bge-reranker-v2-m3",
  "modelPath": "bge-reranker-v2-m3-Q8_0.gguf"
}
```

Chat 模型不加 `--embeddings` / `--reranking`，走普通文本生成，且**只有面板选中「默认 Chat 模型」后才会被自动启动**；示例：

```json
{
  "name": "Qwen3-1.7B-Instruct（GGUF）",
  "engine": "llama.cpp",
  "kind": "Chat",
  "model": "qwen3-1.7b-instruct",
  "modelPath": "qwen3-1.7b-instruct-Q4_K_M.gguf"
}
```

启动完成后填入地址和模型名，**仍需要点一次「保存设置」**；保存会自动重载插件。

## 为什么不在 Node 里做张量推理

BGE-M3 是 5 亿级参数模型，纯 JS 推理既慢又需要自己实现 tokenizer、RoPE、attention 和权重加载；本插件选择管理成熟的 [llama.cpp](https://github.com/ggml-org/llama.cpp) `llama-server` 进程，再走已有的 OpenAI 兼容 Embedding/Rerank/Chat 客户端。插件不会下载权重，也不会把大文件提交到仓库。

感谢 ggml-org 和所有 llama.cpp 贡献者：本地推理能力建立在他们长期维护的推理引擎之上。
