# 预留分类：Vision（视觉多模态 / VLM）

> 占位目录。**当前版本不消费这里的内容**：扫描器和面板会显示这个分类，但插件不会为它启动推理，也不会把任何调用路由过来。放 `.gguf` 或 `model.json` 都不会影响现有功能。

## 将来用来做什么

给记忆里的截图生成文字描述：会话过程记录里已经保存了截图的 base64 元数据（`kind: screenshot`），将来可以让视觉模型把截图转成一句可检索的描述，写进 staged 记录，检索时就能用文字找回画面。

## 现在怎么用（不改代码）

如果你已经有本地视觉服务（vLLM、Ollama、llama.cpp 的 `llama-server --mmproj`、Xinference 等），把它的地址写进 `model.json`，插件虽然不会主动调用，但你可以自己用它的 OpenAI 兼容接口：

```json
{
  "name": "Qwen3-VL-4B（本地服务）",
  "baseUrl": "http://127.0.0.1:8080",
  "model": "qwen3-vl-4b"
}
```

## 将来怎么接

参照 `Chat/` 的模式：`kind: "Vision"` → `localEngineKind` 映射 → 只允许显式选中后才自动启动 → 有明确消费者（截图描述）才接通。默认关闭，不改变其他模型的行为。
