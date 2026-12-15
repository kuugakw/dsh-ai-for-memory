# 0.8.1 — 知识关联、模型发现与逐工具开关

**状态**：正式发布；从 `0.8.0` 升级。
**日期**：2026-12-15

0.8.1 在 0.8.0 的出口与存储边界之上，补上了知识之间的关系能力，并把“工具是否
给模型看”和“功能是否整体运行”拆成两个独立开关。数据格式没有迁移，升级后现有
记忆根目录可以直接使用；关系图是新增的可选文件 `knowledge/_graph.json`。

## 知识关联图

- 新增概念节点与带类型/方向/权重/证据的关系：`related_to`、`part_of`、
  `depends_on`、`causes`、`contradicts`、`supersedes`、`example_of`、
  `sibling_of`。
- 新增核心工具 `aim_related`，支持从知识、概念或主题出发做最多 4 跳展开，输出
  关系路径、证据、相关概念和自动关联；`aim_search related=true` 可选追加关联区块。
- `aim_memory` 新增 `relate` / `unrelate` / `concept` / `concept_delete` /
  `relate_discover`；模型/MCP 写入的关系默认待确认，面板手动添加或确认候选后转为
  已确认。
- 面板知识库页新增概念列表、概念删除、关系增删/确认、关系发现和联想查询。
- 词面候选基于共同标签/词面/出处；`embedding` 和 `llm` 候选通过
  `aim_memory action=relate_discover method=...` 或面板显式触发，只返回候选，不自动
  写图；调用外部模型时会发送当前范围内的知识文本。
- 删除知识时清理关联边；TTL 归档保留关系图以便恢复；删除概念会连同其边移除，
  知识正文保留。
- 关系图与知识文档共用知识写锁，写图前做密钥脱敏；知识导出、完整快照、MCP
  `aim_related`/`aim_relate` 和外部 API `/v1/related` 都已接入。

## 分类级图 ACL

- 带 `category` 的关系查询会在读取前把图裁剪为分类子图：只保留该分类的文档、
  直接连到这些文档或命中其标签的概念，以及两端都在允许集合内的关系。
- 分类范围的外部 API 令牌现在可以使用 `/v1/related`（仍强制使用自己的分类，
  请求其他分类返回 403）；contexts/status/WebDAV 仍然禁用。
- 分类过滤同时按分类限制起点和终点，不能通过关系边绕过分类边界。

## 逐工具双开关

面板「设置 → 注册给模型的工具」为每个工具提供两个独立开关：

- **模型**（`enabledTools`）：只控制工具 schema 是否发给模型。关闭后功能仍可
  通过面板、MCP、外部 API 和自动流程运行；`[]` 表示不发给模型任何工具。
- **整体**（`disabledFeatures`）：整体停用该功能。不发给模型、拒绝面板/MCP/外部
  API 调用，并关闭对应的自动行为（自动注入、自动清理、预取、决策日志、知识提炼、
  自动快照等）；已有数据保留。

`toolsMode` 仍决定「模型」的默认集合（core 7 个 / full 11 个）。`enabledTools`
可以单独启用 `aim_memory_admin`、`aim_api`、`aim_ask`、`aim_repair`；如果某个工具
同时在 `disabledFeatures` 中，即使列在 `enabledTools` 里也不会注册。

## 一并包含的修复

- TTL 归档不再清理关系边，恢复正文后关系仍可用；
- `aim_related` 补上共享层回退，与 `aim_search` 一致；
- `aim_search related=true` 在共享回退后使用实际检索来源，并尊重标签/来源过滤；
- 概念查询可反向通过文档标签找到知识；
- 关系证据/概念名称/别名写入前脱敏；
- 全部对话的 Markdown 导出包含关系图，导出大小估算计入关系图。

## 升级步骤

```bash
# 1. 备份当前记忆根目录（默认 <workspace>/.ai-for-memory）
# 2. 升级
dsh plugin --profile <profile> add dsh-ai-for-memory@0.8.1
# 3. 重启 DSH 并刷新面板
```

升级后自检：

- 面板设置页能看到每个工具的「模型」「整体」两个开关；
- 知识库页可以创建概念/关系，并能在关系区发现候选；
- 需要 embedding/LLM 候选时，设置页已配置对应外部模型端点；
- 分类范围外部令牌的 `/v1/related` 返回 200，请求其他分类仍返回 403；
- 关闭某工具「整体」后，模型不再看到 schema，面板/MCP 对该工具的操作被拒绝，
  重新开启后已有数据仍在。

## 回滚

本次没有存储 schema 迁移；回滚到 0.8.0 不需要恢复语料。旧版本会忽略
`knowledge/_graph.json`，因此回滚后关系数据仍留在磁盘上，只是不可见。

## 验证

- `npm run check`：lint、typecheck、strict、metadata、docs 全部通过
- `npm test`：760 项，754 通过，6 跳过，0 失败
- `npm run e2e:network`：5/5 通过
