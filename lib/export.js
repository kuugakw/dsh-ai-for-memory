// @ts-check
/**
 * Knowledge-base export.
 *
 * This exists for the "the machine must not forget" case: a knowledge base can
 * be fully necessary, already compressed as far as it goes, and still larger
 * than the disk has room for. Forgetting damages precision, so the answer is to
 * export the whole thing (every field, including evidence) to a portable file
 * and move it elsewhere — nothing is dropped from the export.
 *
 * Two formats:
 * - `json` is lossless: the exact documents plus metadata, suitable for backup,
 *   diffing, and a future `import`;
 * - `markdown` is for humans: one section per category, every fact with its
 *   source/url/tags/evidence, so the file can be read without any tool.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CATEGORIES } from './memory-constants.js';
import { errorMessage } from './errors.js';
import { listJsonFiles, listJsonlFiles, readJson, readJsonl } from './file-io.js';
import { isTextArtifactMime, redactArtifactBytes, writeArtifactAtomic } from './artifact-egress.js';
import { ragManifestPath, readRagIndex, readRagIndexAsync, resolveRagShardPath } from './rag.js';
import { realPathInside, resolveRelativeWithin } from './safe-path.js';

export const EXPORT_VERSION = 1;
export const EXPORT_FORMATS = Object.freeze(['json', 'markdown']);
/** Default ceiling for one complete export artifact (config can raise it). */
export const DEFAULT_EXPORT_MAX_BYTES = 64 * 1024 * 1024;

/** @param {any} options */
function exportMaxBytes(options) {
  const configured = Number(options?.maxBytes);
  return Number.isFinite(configured) && configured > 0
    ? Math.floor(configured) : DEFAULT_EXPORT_MAX_BYTES;
}

/** @param {number} maxBytes */
function exportTooLarge(maxBytes) {
  const error = new Error(`导出超过 ${maxBytes} 字节上限，已拒绝构建`);
  /** @type {any} */ (error).code = 'EXPORT_TOO_LARGE';
  return error;
}

/** @param {any} value */
function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/** Normalize a user-supplied format name. */
/** @param {any} value */
export function normalizeExportFormat(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (text === 'md' || text === 'markdown') return 'markdown';
  if (text === '' || text === 'json') return 'json';
  return '';
}

/** One knowledge document in the portable export shape. @param {any} doc */
function exportKnowledgeDoc(doc) {
  return {
    doc_id: doc.doc_id,
    text: doc.text,
    category: doc.category,
    source: doc.source,
    tags: Array.isArray(doc.tags) ? doc.tags : [],
    url: typeof doc.url === 'string' ? doc.url : '',
    confidence: typeof doc.confidence === 'number' ? doc.confidence : 0.8,
    provenance: typeof doc.provenance === 'string' ? doc.provenance : 'authored',
    verified: doc.verified === true,
    changes: Array.isArray(doc.changes) ? doc.changes : [],
    evidence: Array.isArray(doc.evidence) ? doc.evidence : [],
    created_at: typeof doc.created_at === 'string' ? doc.created_at : '',
    updated_at: typeof doc.updated_at === 'string' ? doc.updated_at : '',
    revision: Number.isInteger(doc.revision) ? doc.revision : 1,
  };
}

/**
 * Portable relation graph for one store. Derived labels are deliberately not
 * exported: they depend on current document text and are rebuilt on read.
 * @param {any} store
 */
function exportKnowledgeGraph(store) {
  if (typeof store?.graphData !== 'function') return { concepts: [], relations: [] };
  const graph = store.graphData();
  return {
    concepts: Array.isArray(graph?.concepts) ? graph.concepts : [],
    relations: Array.isArray(graph?.relations) ? graph.relations : [],
  };
}

/** Full, lossless export of one store's knowledge layer. */
/** @param {any} store */
export function buildKnowledgeExport(store, options = /** @type {any} */ ({})) {
  const maxBytes = exportMaxBytes(options);
  let estimated = 0;
  const docs = (/** @type {any[]} */ (store.documents())).map((doc) => {
    const value = exportKnowledgeDoc(doc);
    estimated += jsonBytes(value);
    if (estimated > maxBytes) throw exportTooLarge(maxBytes);
    return value;
  });
  const graph = exportKnowledgeGraph(store);
  estimated += jsonBytes(graph);
  if (estimated > maxBytes) throw exportTooLarge(maxBytes);
  return {
    kind: 'ai-for-memory-knowledge',
    version: EXPORT_VERSION,
    exported_at: new Date().toISOString(),
    scope: options.scope === 'shared' ? 'shared' : 'session',
    label: String(options.label ?? ''),
    session_id: String(options.sessionId ?? ''),
    counts: { total: docs.length },
    graph,
    docs,
  };
}

/**
 * Lossless knowledge export across several conversation stores.
 *
 * Each document carries its conversation key/label/scope so a merged file can
 * still be traced back. The shared layer is just another entry.
 *
 * @param {Array<{store: any, key?: string, label?: string, scope?: string, sessionId?: string}>} entries
 * @param {any} [options]
 */
export function buildKnowledgeExportAll(entries, options = /** @type {any} */ ({})) {
  const docs = [];
  const conversations = [];
  const graphs = [];
  const maxBytes = exportMaxBytes(options);
  let estimated = 0;
  for (const entry of Array.isArray(entries) ? entries : []) {
    const store = entry?.store;
    if (!store) continue;
    const scope = entry.scope === 'shared' ? 'shared' : 'session';
    const key = String(entry.key ?? '');
    const label = String(entry.label ?? '');
    const sessionId = String(entry.sessionId ?? '');
    const storeDocs = (/** @type {any[]} */ (store.documents())).map((doc) => {
      const value = exportKnowledgeDoc(doc);
      estimated += jsonBytes(value);
      if (estimated > maxBytes) throw exportTooLarge(maxBytes);
      return value;
    });
    const graph = exportKnowledgeGraph(store);
    estimated += jsonBytes(graph);
    if (estimated > maxBytes) throw exportTooLarge(maxBytes);
    conversations.push({ key, label, scope, session_id: sessionId, docs: storeDocs.length });
    graphs.push({
      conversation_key: key,
      conversation_label: label,
      conversation_scope: scope,
      graph,
    });
    for (const doc of storeDocs) {
      docs.push({ ...doc, conversation_key: key, conversation_label: label, conversation_scope: scope });
    }
  }
  return {
    kind: 'ai-for-memory-knowledge',
    version: EXPORT_VERSION,
    exported_at: new Date().toISOString(),
    scope: 'all',
    label: String(options.label ?? '全部对话'),
    session_id: '',
    conversations,
    graphs,
    counts: { total: docs.length, conversations: conversations.length },
    docs,
  };
}

/**
 * Build a portable, human-readable snapshot of all six memory layers.
 *
 * Unlike the knowledge artifact, this is not tied to the knowledge export
 * schema: it carries the raw JSON/JSONL records of the selected scope so a
 * future plugin version (or a plain text editor) can still read the backup.
 * RAG indexes, SQLite mirrors and internal bookkeeping are deliberately left
 * out; they are derived views/derived indexes, not project memory.
 *
 * @param {any} store
 * @param {any} [options]
 */
export function buildMemorySnapshot(store, options = /** @type {any} */ ({})) {
  const maxBytes = Number(options.maxBytes);
  if (Number.isFinite(maxBytes) && maxBytes > 0) {
    let total = 0;
    for (const dir of [store.stagingDir, store.archiveDir, store.knowledgeDir, store.decisionDir, store.snapshotDir, store.contextDir, path.join(store.root, 'user')]) {
      for (const file of [...listJsonFiles(dir), ...listJsonlFiles(dir)]) {
        try {
          total += fs.statSync(file).size;
        } catch {
          // A file disappearing during the preflight should not bypass the cap;
          // it will be skipped by the actual reader too.
        }
        if (total > maxBytes) {
          const error = new Error(`完整快照超过 ${maxBytes} 字节上限`);
          /** @type {any} */ (error).code = 'EXPORT_TOO_LARGE';
          throw error;
        }
      }
    }
  }
  /** @param {string} dir */
  const readJsonLayer = (dir) => listJsonFiles(dir)
    .map((file) => ({ file: path.basename(file), data: readJson(file) }))
    .filter((row) => row.data !== null && row.data !== undefined);
  /** @param {string} dir */
  const readJsonlLayer = (dir) => listJsonlFiles(dir)
    .map((file) => ({
      file: path.basename(file),
      records: readJsonl(file).filter((row) => row?.type !== 'START_MARKER'),
    }))
    .filter((row) => row.records.length > 0);

  const knowledge = /** @type {any[]} */ (store.documents());
  const staging = readJsonlLayer(store.stagingDir);
  const archive = readJsonlLayer(store.archiveDir);
  const decisions = readJsonLayer(store.decisionDir);
  const snapshots = readJsonLayer(store.snapshotDir);
  const contexts = readJsonLayer(store.contextDir);
  // Seventh layer: user profile. Root-wide, so only the shared/root store has
  // one; a session-scoped bundle simply carries an empty list.
  const user = readJsonLayer(path.join(store.root, 'user'));
  const scope = options.scope === 'shared' ? 'shared' : 'session';
  const label = String(options.label ?? '') || scope;
  const schema = readJson(path.join(store.root, 'schema.json'));
  const countStaging = staging.reduce((sum, file) => sum + file.records.length, 0);
  // staging and archive are the same evidence once stage() materialises the
  // derived view. Report both layer sizes, but give callers one deduplicated
  // number they can compare with pendingKnowledge()/archivedCount().
  const evidenceIds = new Set();
  for (const file of [...staging, ...archive]) {
    for (const row of file.records) {
      if (row && typeof row.dedup_id === 'string' && row.dedup_id !== '') evidenceIds.add(row.dedup_id);
    }
  }
  return {
    format: 'ai-for-memory-snapshot',
    format_version: 1,
    exported_at: new Date().toISOString(),
    scope,
    label,
    session_id: String(options.sessionId ?? ''),
    schema,
    counts: {
      knowledge: knowledge.length,
      staging: countStaging,
      archive: store.archivedCount(),
      uniqueEvidence: evidenceIds.size,
      decisions: decisions.length,
      snapshots: snapshots.length,
      contexts: contexts.length,
      user: user.length,
    },
    layers: {
      staging,
      archive,
      knowledge,
      knowledgeGraph: exportKnowledgeGraph(store),
      decisions,
      snapshots,
      contexts,
      user,
    },
  };
}

/**
 * Merge several conversation stores into one portable snapshot.
 *
 * A per-store page keeps the JSON/JSONL layers intact. The shared layer is one
 * entry, just like a conversation; `scope: 'all'` tells the reader that
 * `conversations` is the index and there is no single top-level `layers`.
 *
 * @param {Array<{store: any, key?: string, label?: string, scope?: string, sessionId?: string}>} entries
 * @param {any} [options]
 */
export function buildMemorySnapshotAll(entries, options = /** @type {any} */ ({})) {
  const maxBytes = Number(options.maxBytes);
  if (Number.isFinite(maxBytes) && maxBytes > 0) {
    let total = 0;
    for (const entry of Array.isArray(entries) ? entries : []) {
      const store = entry?.store;
      if (!store) continue;
      for (const dir of [store.stagingDir, store.archiveDir, store.knowledgeDir, store.decisionDir, store.snapshotDir, store.contextDir, path.join(store.root, 'user')]) {
        for (const file of [...listJsonFiles(dir), ...listJsonlFiles(dir)]) {
          try {
            total += fs.statSync(file).size;
          } catch {
            // Disappearing files are skipped by the reader too.
          }
          if (total > maxBytes) {
            const error = new Error(`完整快照超过 ${maxBytes} 字节上限`);
            /** @type {any} */ (error).code = 'EXPORT_TOO_LARGE';
            throw error;
          }
        }
      }
    }
  }
  const conversations = [];
  /** @type {Record<string, number>} */
  const totals = { knowledge: 0, staging: 0, archive: 0, uniqueEvidence: 0, decisions: 0, snapshots: 0, contexts: 0 };
  let schema = null;
  for (const entry of Array.isArray(entries) ? entries : []) {
    const store = entry?.store;
    if (!store) continue;
    const scope = entry.scope === 'shared' ? 'shared' : 'session';
    const label = String(entry.label ?? '') || (scope === 'shared' ? '共享' : scope);
    const bundle = buildMemorySnapshot(store, {
      scope,
      label,
      sessionId: entry.sessionId ?? '',
    });
    if (schema === null && bundle.schema) schema = bundle.schema;
    const counts = /** @type {Record<string, number>} */ (bundle.counts ?? {});
    for (const key of Object.keys(totals)) {
      totals[key] += Number(counts[key] ?? 0);
    }
    conversations.push({
      key: String(entry.key ?? ''),
      label,
      scope,
      session_id: String(entry.sessionId ?? ''),
      counts: bundle.counts,
      layers: bundle.layers,
    });
  }
  return {
    format: 'ai-for-memory-snapshot',
    format_version: 1,
    exported_at: new Date().toISOString(),
    scope: 'all',
    label: String(options.label ?? '全部对话'),
    session_id: '',
    schema,
    counts: { ...totals, conversations: conversations.length },
    conversations,
  };
}

/** Pretty JSON is intentional: a backup should be readable without tooling. */
/**
 * One JSON snapshot payload from a bundle builder.
 *
 * Single-store and merged exports differ only in which builder runs and how the
 * file is named; the cap, content shape and error mapping are identical.
 *
 * @param {() => any} build
 * @param {(bundle: any) => string} filenameOf
 * @param {any} options
 */
function snapshotPayloadOf(build, filenameOf, options) {
  try {
    const bundle = build();
    const content = `${JSON.stringify(bundle, null, 2)}\n`;
    const bytes = Buffer.byteLength(content, 'utf8');
    const maxBytes = Number(options.maxBytes);
    if (Number.isFinite(maxBytes) && maxBytes > 0 && bytes > maxBytes) {
      return { ok: false, status: 413, error: `完整快照超过 ${maxBytes} 字节上限` };
    }
    return {
      ok: true,
      type: 'snapshot',
      format: 'json',
      filename: filenameOf(bundle),
      mime: 'application/json; charset=utf-8',
      content,
      bytes,
      counts: bundle.counts,
    };
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'EXPORT_TOO_LARGE') {
      return { ok: false, status: 413, error: errorMessage(error) };
    }
    return { ok: false, status: 500, error: `生成完整快照失败：${errorMessage(error)}` };
  }
}

/** @param {any} store @param {any} [options] */
export function snapshotExportPayload(store, options = /** @type {any} */ ({})) {
  return snapshotPayloadOf(
    () => buildMemorySnapshot(store, options),
    (bundle) => `memory-snapshot-${safeName(String(bundle.label ?? bundle.scope))}-${stampOf(bundle.exported_at)}.json`,
    options,
  );
}

/** Content + filename for a merged, all-conversations memory snapshot. */
/** @param {Array<any>} entries @param {any} [options] */
export function snapshotExportPayloadAll(entries, options = /** @type {any} */ ({})) {
  return snapshotPayloadOf(
    () => buildMemorySnapshotAll(entries, options),
    (bundle) => `memory-snapshot-all-${stampOf(bundle.exported_at)}.json`,
    options,
  );
}

/** JSON export: compact, lossless, import-friendly. */
/** @param {any} bundle */
export function formatExportJson(bundle) {
  return `${JSON.stringify(bundle)}\n`;
}

/** @param {any} value */
function yamlValue(value) {
  const text = String(value ?? '');
  return /[:"\n]/.test(text) ? JSON.stringify(text) : text;
}

/** @param {string[]} lines @param {any} graph @param {string} [title] */
function appendKnowledgeGraphMarkdown(lines, graph, title = '知识关联') {
  if (!graph || (!Array.isArray(graph.concepts) || graph.concepts.length === 0)
    && (!Array.isArray(graph.relations) || graph.relations.length === 0)) return;
  lines.push(`## ${title}`);
  lines.push('');
  if (Array.isArray(graph.concepts) && graph.concepts.length > 0) {
    lines.push('### 概念');
    lines.push('');
    for (const concept of graph.concepts) {
      lines.push(`- ${concept.id}：${concept.name}`
        + (Array.isArray(concept.aliases) && concept.aliases.length > 0 ? `（别名：${concept.aliases.join('、')}）` : '')
        + (concept.description ? `｜${concept.description}` : ''));
    }
    lines.push('');
  }
  if (Array.isArray(graph.relations) && graph.relations.length > 0) {
    lines.push('### 关系');
    lines.push('');
    for (const relation of graph.relations) {
      lines.push(`- ${relation.relation_id ?? relation.id}：${relation.from} --${relation.type}--> ${relation.to}`
        + `｜权重 ${relation.weight}`
        + `｜${relation.verified === true ? '已确认' : '待确认'}`
        + (Array.isArray(relation.evidence) && relation.evidence.length > 0
          ? `｜证据：${relation.evidence.join('；')}` : ''));
    }
    lines.push('');
  }
}

/** Markdown export: readable, grouped by category, evidence included. */
/** @param {any} bundle */
export function formatExportMarkdown(bundle) {
  const lines = [];
  lines.push('# 知识库导出 / Knowledge base export');
  lines.push('');
  lines.push(`- 导出时间（exported_at）：${bundle.exported_at}`);
  lines.push(`- 范围（scope）：${bundle.scope}${bundle.label ? `（${bundle.label}）` : ''}`);
  if (bundle.session_id !== '') lines.push(`- 对话（session_id）：${bundle.session_id}`);
  lines.push(`- 知识总数（total）：${bundle.counts?.total ?? 0}`);
  if (bundle.scope === 'all') {
    lines.push(`- 对话数（conversations）：${bundle.counts?.conversations ?? bundle.conversations?.length ?? 0}`);
  }
  lines.push(`- 格式版本（version）：${bundle.version}`);
  lines.push('');
  const byCategory = new Map(CATEGORIES.map((category) => /** @type {[string, any[]]} */ ([category, []])));
  for (const doc of bundle.docs) {
    if (!byCategory.has(doc.category)) byCategory.set(doc.category, []);
    byCategory.get(doc.category)?.push(doc);
  }
  for (const [category, docs] of byCategory) {
    if (docs.length === 0) continue;
    lines.push(`## ${category}（${docs.length}）`);
    lines.push('');
    for (const doc of docs) {
      lines.push(`### ${doc.doc_id}`);
      lines.push('');
      lines.push(doc.text);
      lines.push('');
      const meta = [];
      if (doc.conversation_label || doc.conversation_key) {
        meta.push(`对话 ${yamlValue(doc.conversation_label || doc.conversation_key)}`);
      }
      meta.push(`来源 ${yamlValue(doc.source)}`);
      if (doc.url !== '') meta.push(`出处 ${doc.url}`);
      if (doc.tags.length > 0) meta.push(`标签 ${doc.tags.join('、')}`);
      meta.push(`置信度 ${doc.confidence}`);
      meta.push(`确认状态 ${doc.verified ? '已确认' : '未确认'}｜provenance ${doc.provenance}`);
      if (doc.changes.length > 0) meta.push(`已更新×${doc.changes.length}`);
      if (doc.created_at !== '') meta.push(`创建 ${doc.created_at}`);
      if (doc.updated_at !== '') meta.push(`更新 ${doc.updated_at}`);
      lines.push(`- ${meta.join('｜')}`);
      if (doc.evidence.length > 0) {
        const refs = (/** @type {any[]} */ (doc.evidence))
          .map((item) => {
            if (item && typeof item === 'object') {
              const parts = [item.kind, item.ref, item.at].filter((part) => typeof part === 'string' && part !== '');
              return parts.join(':');
            }
            return String(item);
          })
          .filter((text) => text !== '');
        if (refs.length > 0) lines.push(`- 证据：${refs.join('；')}`);
      }
      lines.push('');
    }
  }
  if (bundle.docs.length === 0) {
    lines.push('（知识库为空 / empty knowledge base）');
    lines.push('');
  }
  appendKnowledgeGraphMarkdown(lines, bundle.graph);
  for (const entry of Array.isArray(bundle.graphs) ? bundle.graphs : []) {
    const label = String(entry?.conversation_label ?? entry?.conversation_key ?? '');
    appendKnowledgeGraphMarkdown(lines, entry?.graph, label !== '' ? `知识关联 · ${label}` : '知识关联');
  }
  return `${lines.join('\n')}\n`;
}

/** @param {any} iso */
function stampOf(iso) {
  return String(iso).replace(/[:.]/g, '-').replace('T', '_').replace('Z', '');
}

/** @param {any} text */
function safeName(text) {
  const clean = String(text ?? '')
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return clean !== '' ? clean : 'knowledge';
}

/** Suggested attachment name, e.g. `knowledge-本对话-2026-11-17_22-00-00.json`. */
/**
 * @param {any} bundle
 * @param {string} format
 */
export function defaultExportFileName(bundle, format) {
  const ext = format === 'markdown' ? 'md' : 'json';
  const label = safeName(bundle.label !== '' ? bundle.label : bundle.scope);
  return `knowledge-${label}-${stampOf(bundle.exported_at)}.${ext}`;
}

/** Content + filename for the panel download and the API route. */
/**
 * One knowledge export payload (content, filename, mime, byte cap) from a
 * bundle builder. Single-store and merged exports differ only there.
 *
 * @param {() => any} build
 * @param {any} options
 */
function knowledgeExportPayloadOf(build, options) {
  const format = normalizeExportFormat(options.format);
  if (format === '') {
    return { ok: false, error: 'format 只支持 json 或 markdown' };
  }
  let bundle;
  try {
    bundle = build();
  } catch (error) {
    return { ok: false, status: 413, error: errorMessage(error) };
  }
  const content = format === 'markdown' ? formatExportMarkdown(bundle) : formatExportJson(bundle);
  const maxBytes = exportMaxBytes(options);
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > maxBytes) {
    return { ok: false, status: 413, error: `导出超过 ${maxBytes} 字节上限，已拒绝构建` };
  }
  return {
    ok: true,
    filename: defaultExportFileName(bundle, format),
    mime: format === 'markdown' ? 'text/markdown; charset=utf-8' : 'application/json; charset=utf-8',
    format,
    content,
    bytes,
    docs: bundle.docs.length,
    bundle,
  };
}

/** @param {any} store */
export function knowledgeExportPayload(store, options = /** @type {any} */ ({})) {
  return knowledgeExportPayloadOf(() => buildKnowledgeExport(store, options), options);
}

/** Content + filename for a merged, all-conversations knowledge export. */
/** @param {Array<any>} entries @param {any} [options] */
export function knowledgeExportPayloadAll(entries, options = /** @type {any} */ ({})) {
  return knowledgeExportPayloadOf(() => buildKnowledgeExportAll(entries, options), options);
}

/**
 * Write an export to disk.
 *
 * Kept for the single-artifact callers; `dest` follows the same rule as
 * {@link writeExportArtifacts}: a relative path under `<store.root>/exports/`,
 * never an absolute path or `..`. An export that must leave the memory root is
 * the user's job (copy/download), not the model's.
 */
/** @param {any} store */
export function writeKnowledgeExport(store, options = /** @type {any} */ ({})) {
  const payload = knowledgeExportPayload(store, options);
  if (payload.ok !== true) return payload;
  const written = /** @type {any} */ (writeExportArtifacts(store, { ...options, types: ['knowledge'] }));
  if (written.ok !== true) return { ok: false, error: written.error };
  const row = /** @type {any[]} */ (written.files)[0];
  return {
    ok: true,
    path: row.path,
    bytes: row.bytes,
    docs: row.docs,
    format: payload.format,
    filename: row.filename,
  };
}

/** The three things that can be exported from the knowledge layer. */
export const EXPORT_TYPES = Object.freeze(['knowledge', 'sql', 'rag']);

/** Normalize one export type (`sqlite`/`db`/`index` aliases accepted). */
/** @param {any} value */
export function normalizeExportType(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (text === 'sql' || text === 'sqlite' || text === 'db') return 'sql';
  if (text === 'rag' || text === 'index' || text === 'vector') return 'rag';
  if (text === '' || text === 'knowledge' || text === 'json' || text === 'md' || text === 'markdown') {
    return 'knowledge';
  }
  return '';
}

/** Normalize a multi-selection of export types; `[]` means invalid input. */
/** @param {any} value */
export function normalizeExportTypeList(value) {
  const list = Array.isArray(value) ? value : [value ?? 'knowledge'];
  /** @type {string[]} */
  const out = [];
  for (const item of list) {
    const type = normalizeExportType(item);
    if (type === '') return [];
    if (!out.includes(type)) out.push(type);
  }
  return out;
}

/** Build a complete, queryable SQLite copy directly from the JSON base. */
/** @param {any} store */
export function knowledgeSqlitePayload(store, options = /** @type {any} */ ({})) {
  const builtin = typeof process.getBuiltinModule === 'function'
    ? process.getBuiltinModule('node:sqlite') : null;
  if (!builtin || typeof builtin.DatabaseSync !== 'function') {
    return { ok: false, error: '当前 Node 不支持 node:sqlite（需要 Node 22.5+），无法导出 SQLite。' };
  }
  const maxBytes = exportMaxBytes(options);
  const docs = store.documents();
  let estimated = 0;
  for (const doc of docs) {
    estimated += jsonBytes(doc);
    if (estimated > maxBytes) return { ok: false, status: 413, error: `导出超过 ${maxBytes} 字节上限，已拒绝构建` };
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-export-sql-'));
  const file = path.join(dir, 'knowledge.sqlite');
  try {
    const db = new builtin.DatabaseSync(file);
    db.exec(`CREATE TABLE knowledge_docs (
      doc_id TEXT PRIMARY KEY, text TEXT NOT NULL, category TEXT NOT NULL,
      source TEXT NOT NULL, url TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '[]',
      confidence REAL NOT NULL DEFAULT 0.8, provenance TEXT NOT NULL DEFAULT 'authored',
      verified INTEGER NOT NULL DEFAULT 1, changes TEXT NOT NULL DEFAULT '[]',
      evidence TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '',
      revision INTEGER NOT NULL DEFAULT 1
    );`);
    const insert = db.prepare(`INSERT INTO knowledge_docs
      (doc_id, text, category, source, url, tags, confidence, provenance, verified,
       changes, evidence, created_at, updated_at, revision)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    db.exec('BEGIN');
    for (const doc of docs) {
      insert.run(
        doc.doc_id,
        doc.text,
        doc.category,
        doc.source,
        doc.url,
        JSON.stringify(doc.tags ?? []),
        doc.confidence ?? 0.8,
        doc.provenance ?? 'authored',
        doc.verified === true ? 1 : 0,
        JSON.stringify(doc.changes ?? []),
        JSON.stringify(doc.evidence ?? []),
        doc.created_at ?? '',
        doc.updated_at ?? '',
        doc.revision ?? 1,
      );
    }
    db.exec('COMMIT');
    db.exec('CREATE INDEX knowledge_docs_updated ON knowledge_docs(updated_at);');
    db.close();
    if (fs.statSync(file).size > maxBytes) {
      return { ok: false, status: 413, error: `导出超过 ${maxBytes} 字节上限，已拒绝构建` };
    }
    const buffer = fs.readFileSync(file);
    return { ok: true, type: 'sql', buffer, bytes: buffer.length, docs: docs.length };
  } catch (error) {
    return { ok: false, error: `生成 SQLite 导出失败：${errorMessage(error)}` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Async SQLite export: the database API is synchronous, but the host gets a
 * chance to run between row batches and the finished file is read with
 * `fs.promises`, so a large corpus does not occupy one uninterrupted turn.
 *
 * @param {any} store
 * @param {any} [options]
 */
export async function knowledgeSqlitePayloadAsync(store, options = /** @type {any} */ ({})) {
  const builtin = typeof process.getBuiltinModule === 'function'
    ? process.getBuiltinModule('node:sqlite') : null;
  if (!builtin || typeof builtin.DatabaseSync !== 'function') {
    return { ok: false, error: '当前 Node 不支持 node:sqlite（需要 Node 22.5+），无法导出 SQLite。' };
  }
  const maxBytes = exportMaxBytes(options);
  const docs = store.documents();
  let estimated = 0;
  for (const doc of docs) {
    estimated += jsonBytes(doc);
    if (estimated > maxBytes) return { ok: false, status: 413, error: `导出超过 ${maxBytes} 字节上限，已拒绝构建` };
  }
  let dir;
  try {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'aim-export-sql-'));
  } catch (error) {
    return { ok: false, error: `生成 SQLite 导出失败：${errorMessage(error)}` };
  }
  const file = path.join(dir, 'knowledge.sqlite');
  try {
    const db = new builtin.DatabaseSync(file);
    db.exec(`CREATE TABLE knowledge_docs (
      doc_id TEXT PRIMARY KEY, text TEXT NOT NULL, category TEXT NOT NULL,
      source TEXT NOT NULL, url TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '[]',
      confidence REAL NOT NULL DEFAULT 0.8, provenance TEXT NOT NULL DEFAULT 'authored',
      verified INTEGER NOT NULL DEFAULT 1, changes TEXT NOT NULL DEFAULT '[]',
      evidence TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '',
      revision INTEGER NOT NULL DEFAULT 1
    );`);
    const insert = db.prepare(`INSERT INTO knowledge_docs
      (doc_id, text, category, source, url, tags, confidence, provenance, verified,
       changes, evidence, created_at, updated_at, revision)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    db.exec('BEGIN');
    for (let index = 0; index < docs.length; index += 1) {
      const doc = docs[index];
      insert.run(
        doc.doc_id,
        doc.text,
        doc.category,
        doc.source,
        doc.url,
        JSON.stringify(doc.tags ?? []),
        doc.confidence ?? 0.8,
        doc.provenance ?? 'authored',
        doc.verified === true ? 1 : 0,
        JSON.stringify(doc.changes ?? []),
        JSON.stringify(doc.evidence ?? []),
        doc.created_at ?? '',
        doc.updated_at ?? '',
        doc.revision ?? 1,
      );
      if (index > 0 && index % 100 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    db.exec('COMMIT');
    db.exec('CREATE INDEX knowledge_docs_updated ON knowledge_docs(updated_at);');
    db.close();
    const stat = await fs.promises.stat(file);
    if (stat.size > maxBytes) {
      return { ok: false, status: 413, error: `导出超过 ${maxBytes} 字节上限，已拒绝构建` };
    }
    const buffer = await fs.promises.readFile(file);
    return { ok: true, type: 'sql', buffer, bytes: buffer.length, docs: docs.length };
  } catch (error) {
    return { ok: false, error: `生成 SQLite 导出失败：${errorMessage(error)}` };
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** @param {any} root */
function ragExportSourceBytes(root, maxBytes = DEFAULT_EXPORT_MAX_BYTES) {
  const manifestFile = ragManifestPath(root);
  let total = 0;
  try { total += fs.statSync(manifestFile).size; } catch { return 0; }
  // Do not parse an unbounded manifest just to discover that it is too large.
  if (total > maxBytes) return total;
  const manifest = readJson(manifestFile);
  for (const shard of Array.isArray(manifest?.shards) ? manifest.shards : []) {
    if (!shard || typeof shard.file !== 'string') continue;
    const file = resolveRagShardPath(root, shard.file);
    if (file === null) continue;
    try { total += fs.statSync(file).size; } catch { /* deleted shard */ }
  }
  return total;
}

/**
 * The RAG vector index as one portable JSON file.
 *
 * On disk the index is sharded; export merges it into one self-contained JSON
 * shape so the vectors + text can be moved as a single file.
 */
/** @param {any} store @param {any} [options] */
export function ragIndexPayload(store, options = /** @type {any} */ ({})) {
  const maxBytes = exportMaxBytes(options);
  if (ragExportSourceBytes(store.root, maxBytes) > maxBytes) {
    return { ok: false, status: 413, error: `导出超过 ${maxBytes} 字节上限，已拒绝构建` };
  }
  const index = readRagIndex(store.root);
  if (!index) {
    return { ok: false, error: 'RAG 索引还没建立（先在面板点「建立/更新 RAG 索引」或 aim_memory action=index）。' };
  }
  const content = `${JSON.stringify(index)}\n`;
  if (Buffer.byteLength(content, 'utf8') > maxBytes) {
    return { ok: false, status: 413, error: `导出超过 ${maxBytes} 字节上限，已拒绝构建` };
  }
  return { ok: true, type: 'rag', buffer: Buffer.from(content, 'utf8'), bytes: Buffer.byteLength(content, 'utf8') };
}

/** Async shard-by-shard RAG export for the panel/tool path. */
/** @param {any} store @param {any} [options] */
export async function ragIndexPayloadAsync(store, options = /** @type {any} */ ({})) {
  const maxBytes = exportMaxBytes(options);
  if (ragExportSourceBytes(store.root, maxBytes) > maxBytes) {
    return { ok: false, status: 413, error: `导出超过 ${maxBytes} 字节上限，已拒绝构建` };
  }
  const index = await readRagIndexAsync(store.root);
  if (!index) {
    return { ok: false, error: 'RAG 索引还没建立（先在面板点「建立/更新 RAG 索引」或 aim_memory action=index）。' };
  }
  const content = `${JSON.stringify(index)}\n`;
  if (Buffer.byteLength(content, 'utf8') > maxBytes) {
    return { ok: false, status: 413, error: `导出超过 ${maxBytes} 字节上限，已拒绝构建` };
  }
  return { ok: true, type: 'rag', buffer: Buffer.from(content, 'utf8'), bytes: Buffer.byteLength(content, 'utf8') };
}

/**
 * Build one artifact of any supported type.
 *
 * `knowledge` honours `format` (json/markdown); `sql` is a complete `.sqlite`
 * built from the JSON base; `rag` is the vector index file as-is. Binary types
 * return `buffer`, text types return `content`, so callers can pick the right
 * writer/transport.
 */
/** @param {any} store */
export function exportArtifact(store, options = /** @type {any} */ ({})) {
  const type = normalizeExportType(options.type);
  const label = options.label !== undefined && String(options.label) !== '' ? String(options.label) : 'knowledge';
  const stamp = stampOf(new Date().toISOString());
  if (type === '') return { ok: false, error: 'type 只支持 knowledge / sql / rag' };
  if (type === 'knowledge') {
    const payload = knowledgeExportPayload(store, options);
    if (payload.ok !== true) return payload;
    return {
      ok: true,
      type,
      filename: payload.filename,
      mime: payload.mime,
      content: payload.content,
      bytes: payload.bytes,
      docs: payload.docs,
    };
  }
  if (type === 'sql') {
    const payload = knowledgeSqlitePayload(store, options);
    if (!payload.ok) return payload;
    return {
      ...payload,
      filename: `knowledge-${safeName(label)}-${stamp}.sqlite`,
      mime: 'application/vnd.sqlite3',
      content: /** @type {any} */ (undefined),
    };
  }
  const payload = ragIndexPayload(store, options);
  if (!payload.ok) return payload;
  return {
    ...payload,
    filename: `knowledge-rag-index-${stamp}.json`,
    mime: 'application/json; charset=utf-8',
    content: /** @type {any} */ (undefined),
  };
}

/**
 * Resolve where an export may land.
 *
 * `dest` is model-controlled, so it must never reach outside the store's
 * `exports/` directory: an absolute path (or `..`) would let a prompt-injected
 * model overwrite `~/.bashrc`, a project manifest or anything else on disk.
 * Absolute paths, drive letters and `..` segments are rejected; the resolved
 * target is verified to stay under `<root>/exports` after normalization.
 *
 * @returns {{ok: true, exportsDir: string, dir: string, file: string|null} | {ok: false, error: string}}
 * @param {string} root
 * @param {string} rawDest
 */
function resolveExportTarget(root, rawDest) {
  const exportsDir = path.join(root, 'exports');
  const resolved = resolveRelativeWithin(exportsDir, rawDest);
  if (resolved.ok !== true) {
    return { ok: false, error: `${resolved.error}——导出目标必须是相对 <记忆目录>/exports/ 的路径` };
  }
  const destIsFile = /\.[a-z0-9]+$/i.test(rawDest);
  const full = resolved.full;
  return { ok: true, exportsDir, dir: destIsFile ? path.dirname(full) : full, file: destIsFile ? full : null };
}

/**
 * Resolve the destination and reject unsafe exports before any artifact is
 * built. Shared by the sync and async writers so their path rules cannot drift.
 * @param {any} store
 * @param {any} options
 * @returns {any}
 */
function prepareExportWrite(store, options) {
  const types = normalizeExportTypeList(options.types ?? options.type ?? 'knowledge');
  if (types.length === 0) return { ok: false, error: 'types 只支持 knowledge / sql / rag' };
  const rawDest = typeof options.dest === 'string' ? options.dest.trim() : '';
  const target = resolveExportTarget(store.root, rawDest);
  if (target.ok !== true) return { ok: false, error: target.error };
  if (types.length > 1 && target.file !== null) {
    return { ok: false, error: '同时导出多种类型时 dest 必须是目录，不能是单个文件名' };
  }
  // Anchor the symlink check at the real store root, not at `<root>/exports`:
  // when `exports` itself is a symlink to an outside directory, the target's
  // real path is "inside" the symlinked exports dir and the old check passed.
  let realRoot;
  try {
    realRoot = fs.realpathSync(store.root);
  } catch {
    return { ok: false, error: `记忆目录不可用：${store.root}` };
  }
  // Fail before creating anything: when `exports/` already exists as a link
  // that resolves outside the memory root, mkdir must not run through it.
  try {
    if (fs.existsSync(target.exportsDir)) {
      if (fs.lstatSync(target.exportsDir).isSymbolicLink()) {
        return { ok: false, error: `导出目录不能是符号链接：${target.exportsDir}` };
      }
      if (!realPathInside(realRoot, target.exportsDir)) {
        return { ok: false, error: `导出目录经符号链接指向记忆目录之外：${target.exportsDir}` };
      }
    }
  } catch {
    // Existence raced; the per-file check below still guards the write.
  }
  // The exports directory is part of the private tree: an old 0755 export
  // directory must not stay world-readable after the next export. chmod is a
  // no-op on Windows, where access is governed by the parent directory's ACL.
  try {
    if (fs.existsSync(target.exportsDir)) fs.chmodSync(target.exportsDir, 0o700);
  } catch {
    // A read-only filesystem can still export; the file mode below is best effort.
  }
  return { ok: true, types, target, rawDest };
}

/**
 * Write one already-built artifact with the same symlink/hard-link checks.
 * @param {any} target
 * @param {any} artifact
 * @param {string} rawDest
 * @param {string} type
 * @param {any[]} files
 */
function writeOneExportArtifact(target, artifact, rawDest, type, files, redactSecrets = true) {
  const file = target.file ?? path.join(target.dir, artifact.filename);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // Re-check after creating the directory: a symlink in `exports/` (or the
    // exports directory itself) must not turn a "safe" relative path into an
    // arbitrary write outside the memory directory.
    const realExports = fs.realpathSync(target.exportsDir);
    if (!realPathInside(realExports, path.dirname(file))) {
      return { ok: false, error: `导出目标经符号链接指向 exports 之外：${rawDest}`, files };
    }
    try {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || stat.isDirectory()) {
        return { ok: false, error: `导出目标是符号链接或目录，拒绝覆盖：${rawDest}`, files };
      }
      // A hard link is invisible to realpath/lstat identity checks but still
      // shares the outside inode. Windows allows creating one without admin
      // rights, so reject any target with a second link.
      if (Number(stat.nlink) > 1) {
        return { ok: false, error: `导出目标是硬链接，拒绝覆盖：${rawDest}`, files };
      }
    } catch {
      // The file does not exist yet: the normal case.
    }
    // One exit for every artifact: exit-time redaction, then temp + fsync +
    // rename. Callers that already redacted get an idempotent second pass.
    const raw = artifact.buffer ?? artifact.content;
    // The SQL artifact is a binary SQLite file; only re-serialize text.
    const safe = isTextArtifactMime(artifact.mime) ? redactArtifactBytes({ redactSecrets }, raw) : raw;
    writeArtifactAtomic(file, safe, { mode: 0o600 });
    // An existing file keeps its old mode on overwrite; tighten it explicitly
    // (POSIX only; no-op on Windows).
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // Best effort, same as the mkdir mode.
    }
  } catch (error) {
    return { ok: false, error: `写导出文件失败：${errorMessage(error)}`, files };
  }
  files.push({
    type,
    path: file,
    filename: path.basename(file),
    bytes: artifact.bytes,
    docs: artifact.docs ?? 0,
  });
  return { ok: true };
}

/**
 * Write any selection of artifacts to disk.
 *
 * With exactly one type a `dest` that ends in a known extension is used as the
 * file name; otherwise `dest` is a subdirectory. Both are relative to
 * `<store.root>/exports` and can never leave it (see {@link resolveExportTarget}).
 */
/** @param {any} store */
export function writeExportArtifacts(store, options = /** @type {any} */ ({})) {
  const plan = prepareExportWrite(store, options);
  if (plan.ok !== true) return plan;
  /** @type {any[]} */
  const files = [];
  for (const type of plan.types) {
    const artifact = /** @type {any} */ (exportArtifact(store, { ...options, type }));
    if (!artifact.ok) return { ok: false, error: artifact.error, files };
    const written = writeOneExportArtifact(plan.target, artifact, plan.rawDest, type, files, store.redactSecrets !== false);
    if (written.ok !== true) return written;
  }
  return {
    ok: true,
    files,
    bytes: files.reduce((sum, row) => sum + row.bytes, 0),
  };
}

/**
 * Async export build/write for panel and tool paths. SQLite and RAG are built
 * chunk-by-chunk/with `fs.promises`; knowledge formatting remains bounded by
 * `maxBytes`.
 */
/** @param {any} store @param {any} [options] */
export async function writeExportArtifactsAsync(store, options = /** @type {any} */ ({})) {
  const plan = prepareExportWrite(store, options);
  if (plan.ok !== true) return plan;
  /** @type {any[]} */
  const files = [];
  for (const type of plan.types) {
    const artifact = /** @type {any} */ (await exportArtifactAsync(store, { ...options, type }));
    if (!artifact.ok) return { ok: false, error: artifact.error, files };
    const written = writeOneExportArtifact(plan.target, artifact, plan.rawDest, type, files, store.redactSecrets !== false);
    if (written.ok !== true) return written;
  }
  return {
    ok: true,
    files,
    bytes: files.reduce((sum, row) => sum + row.bytes, 0),
  };
}

/** Async counterpart of {@link exportArtifact}. */
/** @param {any} store @param {any} [options] */
export async function exportArtifactAsync(store, options = /** @type {any} */ ({})) {
  const type = normalizeExportType(options.type);
  const label = options.label !== undefined && String(options.label) !== '' ? String(options.label) : 'knowledge';
  const stamp = stampOf(new Date().toISOString());
  if (type === '') return { ok: false, error: 'type 只支持 knowledge / sql / rag' };
  if (type === 'knowledge') return exportArtifact(store, options);
  if (type === 'sql') {
    const payload = await knowledgeSqlitePayloadAsync(store, options);
    if (!payload.ok) return payload;
    return {
      ...payload,
      filename: `knowledge-${safeName(label)}-${stamp}.sqlite`,
      mime: 'application/vnd.sqlite3',
      content: /** @type {any} */ (undefined),
    };
  }
  const payload = await ragIndexPayloadAsync(store, options);
  if (!payload.ok) return payload;
  return {
    ...payload,
    filename: `knowledge-rag-index-${stamp}.json`,
    mime: 'application/json; charset=utf-8',
    content: /** @type {any} */ (undefined),
  };
}
