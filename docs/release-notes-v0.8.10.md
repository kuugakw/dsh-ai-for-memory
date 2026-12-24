# 0.8.10 — AI 第一视角的记忆与续接优化

**状态**：正式发布；从 `0.8.9` 升级。  
**日期**：2026-12-24

0.8.10 是一次 AI 使用体验与记忆可靠性更新：默认工具集更精简，用户口述来源自动识别，共享层默认参与召回，续接包保留结构化工作集和待办清单，待确认数量自动提示，引用改用更短且稳定的句柄。本次没有记忆存储 schema 迁移，现有记忆根可直接升级。

## 先看这里

### 更适合 AI 直接使用

- **默认工具从 5 个降到 4 个**：core 只注册 `aim_memory` / `aim_search` / `aim_context` / `aim_user`。`aim_decide` 改为 full 或按需启用；常规工具活动仍由自动决策记录写入，不需要模型手动调用。**依赖默认 core 中 `aim_decide` 的自动化脚本，请把 `toolsMode` 设为 `full` 或把 `aim_decide` 加入 `enabledTools`。**
- **用户口述来源自动识别**：`aim_memory remember/learn` 和 `aim_user remember` 默认核对当前真实用户消息；原文命中直接确认，带“记住/约定/必须”等明确意图的改写需要更高重合度。`user_stated=true/false` 只作显式覆盖。
- **共享层默认参与召回**：`aim_search` / `aim_related` 的 `scope=all` 默认包含共享层；`scope=session` 或 `include_shared=false` 才排除。结果仍会提示不可见对话数量，不泄露名称和内容。
- **续接包更能接上工作**：`contexts/work-state.json` 保存已改文件、最近命令、待办清单、失败项、用户约束和显式 pin。待办清单自动取最新 `todo_write` 的未完成/进行中条目；清出上下文后，AI 仍知道下一步做什么。
- **待确认数量自动出现**：`aim_search`、`aim_memory` 的写入/提炼结果和续接包自动显示可见待确认知识数量，不用模型主动再查一次队列。

### 更容易核对引用

- 每条检索或触发结果同时显示短稳定句柄 `c_xxxxxx` 与完整 `doc_id`。回答引用 `[c_xxxxxx]` 或 `[doc_id]` 都能正确记为真实使用；短句柄由 `doc_id` 确定性生成，跨检索、跨重载不变。
- `[n]` 仍只是本次结果从 1 开始的临时序号，下一次检索会重新编号，不再参与跨结果归因。

### 是否需要操作

通常不需要恢复语料或手动修改配置。建议升级前照常备份记忆目录（默认 `<workspace>/.ai-for-memory`），然后执行：

```bash
dsh plugin --profile <profile> add dsh-ai-for-memory@0.8.10
```

升级后重启 DSH 并刷新面板即可。如果依赖 `aim_decide` 的默认 core 可用性，请按上面的说明显式启用。

### 回滚

本次没有记忆存储 schema 迁移；回滚到 `0.8.9` 不需要恢复语料。`work-state.json` 新增的 `todos` 字段是可选字段，旧版本会忽略它；引用句柄是确定性别名，不改变 `doc_id`。回滚后默认 core 恢复为 5 个工具（包含 `aim_decide`），自动决策记录仍按 0.8.9 的行为运行。

以下是技术明细。

## 工具与来源

- core 工具集精简为 4 个；`aim_decide` 的审查仍为记录型、仅咨询，默认只在 `toolsMode: 'full'` 或 `enabledTools` 包含时注册。
- 新增 `lib/user-statement.js`：自动来源推断对最新真实用户消息做保守匹配，显式 `user_stated=false` 可强制按模型自述写入；通过后写入 `user-confirmed`、`verified=true` 和用户消息证据。
- 工具 schema 文案校正：`aim_user` 不再声称所有写入默认都是模型推断；`aim_memory` 精简动作与来源说明，并注明 `aim_memory_admin` 仅在启用时可用。

## 上下文续接

- `contexts/work-state.json` 新增可选 `todos` 字段（最多 12 项）。清理前从最近事件刷新，自动取最新 `todo_write` 中未完成/进行中的条目；`in_progress` 显示为“进行中：…”，已完成/取消项不保留。
- 续接包显示“待办清单”和“待处理”两个不同区块；`aim_context action=status/workstate` 的摘要分别计数。
- `aim_context action=workstate` 可显式写入 `todos`；省略字段和已有 pin 保留。
- 续接包继续带已改文件、最近命令、失败项、用户约束、已钉住内容和可见待确认数量。

## 引用与待确认队列

- 新增 `citationRef()` 短稳定句柄；`citedDocIds()` 同时识别完整 `doc_id` 和 `c_xxxxxx`，回答引用任一稳定标识都会记入本对话使用统计。
- 冲突/更新/自动提炼候选继续进入统一待确认队列；`aim_search`、`aim_memory` 写入与提炼结果、`context-topical-clear` 续接包自动提示待确认数量。

## 验证

- `npm run check`：lint、类型检查、严格隐式 any 检查、元数据和文档检查通过。
- `npm test`：849 项测试，843 通过、6 跳过、0 失败。
- `npm run coverage`：全局行覆盖率 92.25%、函数覆盖率 91.65%、分支覆盖率 73.78%，逐文件下限通过。
- `npm run bench:citation`：引用率探针使用短稳定句柄，通过。
- `npm run e2e:network`：真实工具/HTTP/WebDAV/双进程网络验收通过。
- 新增并扩展 `test/review-fixes.test.mjs`：用户口述自动识别、共享层默认召回、统一待确认队列、结构化工作集/待办清单与续接包。

## 升级后自检

- 默认 core 只看到 4 个工具；需要 `aim_decide` 时确认已设为 full 或显式启用。
- 用户说“记住…”后的 `remember` 结果应标为已确认；模型自行推断仍标为模型自述。
- 执行 `todo_write` 后触发一次上下文清理，续接包应包含“待办清单”且不含已完成项。
- 检索结果同时显示 `doc_id` 与 `c_xxxxxx`；回答引用短句柄也能在使用统计中看到对应文档。
