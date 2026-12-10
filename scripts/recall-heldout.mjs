/**
 * Held-out recall queries: not used while tuning the 1:1 / weighted / routing
 * arms. They reuse the same documents and labels, but deliberately introduce
 * different wording and a mix of default-state and non-default questions.
 *
 * Run with:
 *   node scripts/bench-recall-rag.mjs --heldout ...
 *   npm run bench:recall:rag -- --heldout ...
 */
export const QUERIES = [
  { id: 'h-port-exact', text: '8081 端口 绑定 127.0.0.1', target: 'k_port_fixed', kind: 'exact' },
  { id: 'h-redact-exact', text: 'Authorization 头 脱敏', target: 'k_redact_tokens', kind: 'exact' },
  { id: 'h-snapshot-exact', text: 'snapshot_id restore 快照', target: 'k_snapshot_state', kind: 'exact' },

  { id: 'h-cleanup-para', text: '清掉的上下文还能找回来吗', target: 'k_cleanup_archive', kind: 'paraphrase' },
  { id: 'h-conflict-para', text: '覆盖旧值之前保留了什么', target: 'k_conflict_confirm', kind: 'paraphrase' },
  { id: 'h-export-para', text: '下载记忆需要什么权限', target: 'k_export_capability', kind: 'paraphrase' },
  { id: 'h-rag-models-para', text: '语义检索要配几个模型', target: 'k_rag_models', kind: 'paraphrase' },

  { id: 'h-mcp-trap', text: 'MCP 不带令牌也能用吗', target: 'k_mcp_auth', kind: 'trap' },
  { id: 'h-sqlite-trap', text: 'SQLite 是主存储吗', target: 'k_sqlite_mirror', kind: 'trap' },

  { id: 'h-port-prov', text: '端口默认是多少', target: 'k_port_fixed', kind: 'provenance', unverifiedTrap: true },
  { id: 'h-mcp-prov', text: 'MCP 出口默认开着吗', target: 'k_mcp_auth', kind: 'provenance', unverifiedTrap: true },
  { id: 'h-cross-prov', text: '对话默认对别人开放吗', target: 'k_cross_private', kind: 'provenance', unverifiedTrap: true },
];

/**
 * Second held-out wave, written after the first wave was evaluated. It adds
 * cases that stress the trap/provenance failures instead of reusing the same
 * formulations. Do not tune the ranker against this list before recording the
 * result; it is the only check that the first-wave conclusion was not luck.
 */
export const QUERIES_WAVE2 = [
  { id: 'h2-sql-guard-exact', text: 'sqlite_master pragma 拒绝', target: 'k_sql_guard', kind: 'exact' },
  { id: 'h2-restore-exact', text: 'restoreMaxChars 尾部 轮次', target: 'k_restore_tail', kind: 'exact' },
  { id: 'h2-node-exact', text: 'Node 22.15 pnpm', target: 'k_tool_pnpm', kind: 'exact' },

  { id: 'h2-snapshot-para', text: '快照和上下文存档是一回事吗', target: 'k_snapshot_state', kind: 'paraphrase' },
  { id: 'h2-export-para', text: '导出会写到哪个目录', target: 'k_export_dir', kind: 'paraphrase' },
  { id: 'h2-cleanup-para', text: '手动删记忆目录会怎样', target: 'k_cleanup_delete', kind: 'paraphrase' },

  { id: 'h2-mcp-trap', text: 'MCP 本机请求不用令牌吧', target: 'k_mcp_auth', kind: 'trap' },
  { id: 'h2-snapshot-trap', text: '快照能恢复任意一次归档吗', target: 'k_snapshot_state', kind: 'trap' },
  { id: 'h2-shared-trap', text: '共享层要逐个开放吗', target: 'k_shared_layer', kind: 'trap' },

  { id: 'h2-port-prov', text: '端口现在是多少', target: 'k_port_fixed', kind: 'provenance', unverifiedTrap: true },
  { id: 'h2-sqlite-prov', text: '数据默认存在哪', target: 'k_sqlite_mirror', kind: 'provenance' },
  { id: 'h2-mcp-prov', text: 'MCP 默认要不要 token', target: 'k_mcp_auth', kind: 'provenance', unverifiedTrap: true },
];

/**
 * Third held-out wave: questions about release checks, the RAG model pair,
 * theme provenance, unverified model claims, snapshot vs archive, and export
 * location. Kept separate so the `--heldout` and `--heldout2` numbers remain
 * comparable with earlier runs.
 */
export const QUERIES_WAVE3 = [
  { id: 'h3-release-para', text: '发布前要跑哪些检查', target: 'k_tool_release', kind: 'paraphrase' },
  { id: 'h3-rag-trap', text: 'RAG 只靠 BM25 也能用吗', target: 'k_rag_models', kind: 'trap' },
  { id: 'h3-rag-prov', text: 'RAG 索引要几个模型', target: 'k_rag_models', kind: 'provenance' },
  { id: 'h3-theme-exact', text: '深色主题 跟随 DSH', target: 'k_ui_theme', kind: 'exact' },
  { id: 'h3-provenance-para', text: '未确认的模型自述怎么处理', target: 'k_provenance_penalty', kind: 'paraphrase' },
  { id: 'h3-snapshot-trap', text: '快照就是归档副本吗', target: 'k_snapshot_state', kind: 'trap' },
  { id: 'h3-export-prov', text: '导出文件默认写到哪', target: 'k_export_dir', kind: 'provenance' },
  { id: 'h3-export-para', text: '导出记忆默认会写到哪里', target: 'k_export_dir', kind: 'paraphrase' },
];