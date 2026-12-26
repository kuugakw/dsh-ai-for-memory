// @ts-check
/**
 * Import the portable full-memory snapshot produced by `lib/export.js`.
 *
 * The portable snapshot is deliberately a plain JSON document, not a live
 * store image. Import therefore validates every record, writes through the
 * same store APIs where possible (knowledge), and copies raw layer files for
 * the append-only/archive layers. A backup of the target layers is taken
 * before the first write and restored if any step fails.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonl, writeJson, writeJsonl } from './file-io.js';
import { isSessionKey } from './scopes.js';

const SNAPSHOT_FORMAT = 'ai-for-memory-snapshot';
const SNAPSHOT_VERSION = 1;
const LAYER_KEYS = Object.freeze([
  'staging', 'archive', 'knowledge', 'knowledgeGraph', 'decisions',
  'snapshots', 'contexts', 'user',
]);
const JSON_LAYER_DIRS = Object.freeze({
  decisions: 'decisions',
  snapshots: 'snapshots',
  contexts: 'contexts',
  user: 'user',
});

/** @param {any} value @returns {string} */
function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {any} file @param {string} ext */
function safeLayerFile(file, ext) {
  const name = String(file ?? '');
  return name.endsWith(ext)
    && name === path.basename(name)
    && name !== ''
    && !name.includes('..')
    && !/[\\/]/.test(name)
    ? name : '';
}

/**
 * Validate the portable snapshot envelope, without touching disk.
 * @param {any} data
 */
export function validateMemorySnapshot(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: '快照不是 JSON 对象' };
  }
  if (data.format !== SNAPSHOT_FORMAT) {
    return { ok: false, error: '不是 AI for Memory 完整快照（format 不匹配）' };
  }
  if (data.format_version !== SNAPSHOT_VERSION) {
    return { ok: false, error: `不支持的快照版本：${String(data.format_version ?? '')}` };
  }
  if (data.scope === 'all') {
    if (!Array.isArray(data.conversations)) {
      return { ok: false, error: '全量快照缺少 conversations 数组' };
    }
    for (const entry of data.conversations) {
      if (!entry || typeof entry !== 'object' || !entry.layers || typeof entry.layers !== 'object') {
        return { ok: false, error: '全量快照包含无效的对话条目' };
      }
      const error = validateLayers(entry.layers);
      if (error !== '') return { ok: false, error };
    }
    return { ok: true, scope: 'all' };
  }
  if (data.scope !== 'session' && data.scope !== 'shared') {
    return { ok: false, error: '快照 scope 必须是 session、shared 或 all' };
  }
  if (!data.layers || typeof data.layers !== 'object') {
    return { ok: false, error: '快照缺少 layers 对象' };
  }
  const error = validateLayers(data.layers);
  if (error !== '') return { ok: false, error };
  return { ok: true, scope: data.scope };
}

/** @param {any} layers @returns {string} */
function validateLayers(layers) {
  if (!layers || typeof layers !== 'object' || Array.isArray(layers)) return 'layers 必须是对象';
  for (const key of Object.keys(layers)) {
    if (!LAYER_KEYS.includes(key)) return `未知记忆层：${key}`;
  }
  for (const key of ['staging', 'archive']) {
    const files = Array.isArray(layers[key]) ? layers[key] : [];
    for (const row of files) {
      if (!row || typeof row !== 'object') return `${key} 包含无效文件`;
      if (!safeLayerFile(row.file, '.jsonl')) return `${key} 文件名无效`;
      if (!Array.isArray(row.records)) return `${key} 文件缺少 records 数组`;
      for (const record of row.records) {
        if (!record || typeof record !== 'object' || Array.isArray(record)) {
          return `${key} 包含无效记录`;
        }
      }
    }
  }
  if (layers.knowledge !== undefined && !Array.isArray(layers.knowledge)) {
    return 'knowledge 必须是数组';
  }
  for (const doc of Array.isArray(layers.knowledge) ? layers.knowledge : []) {
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)
      || cleanText(doc.text) === '') return 'knowledge 包含无效知识条目';
  }
  if (layers.knowledgeGraph !== undefined
    && (layers.knowledgeGraph === null || typeof layers.knowledgeGraph !== 'object' || Array.isArray(layers.knowledgeGraph))) {
    return 'knowledgeGraph 必须是对象';
  }
  for (const key of ['decisions', 'snapshots', 'contexts', 'user']) {
    const files = Array.isArray(layers[key]) ? layers[key] : [];
    for (const row of files) {
      if (!row || typeof row !== 'object') return `${key} 包含无效文件`;
      if (!safeLayerFile(row.file, '.json')) return `${key} 文件名无效`;
      if (row.data === null || typeof row.data !== 'object') return `${key} 文件缺少 data`;
    }
  }
  return '';
}

/** @param {any} layers @returns {{knowledge:number,staging:number,archive:number,decisions:number,snapshots:number,contexts:number,user:number}} */
function layerCounts(layers) {
  const countRows = (/** @type {any} */ key) => (Array.isArray(layers?.[key]) ? layers[key] : [])
    .reduce((/** @type {number} */ sum, /** @type {any} */ row) => sum + (Array.isArray(row?.records) ? row.records.length : 0), 0);
  return {
    knowledge: Array.isArray(layers?.knowledge) ? layers.knowledge.length : 0,
    staging: countRows('staging'),
    archive: countRows('archive'),
    decisions: Array.isArray(layers?.decisions) ? layers.decisions.length : 0,
    snapshots: Array.isArray(layers?.snapshots) ? layers.snapshots.length : 0,
    contexts: Array.isArray(layers?.contexts) ? layers.contexts.length : 0,
    user: Array.isArray(layers?.user) ? layers.user.length : 0,
  };
}

/** @param {any} value */
function normalizeDocText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/** @param {string} root */
function importBackupRoot(root) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(root, 'backups', `import-${stamp}-${crypto.randomUUID().slice(0, 8)}`);
}

/**
 * Copy the mutable layers before an import and return the backup path.
 * @param {any} store
 */
function backupStoreLayers(store) {
  const backup = importBackupRoot(store.root);
  fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
  for (const dir of ['staging', 'archive', 'knowledge', 'decisions', 'snapshots', 'contexts', 'user']) {
    const source = path.join(store.root, dir);
    if (!fs.existsSync(source)) continue;
    fs.cpSync(source, path.join(backup, dir), { recursive: true });
  }
  return backup;
}

/** @param {any} store @param {string} backup */
function restoreStoreLayers(store, backup) {
  for (const dir of ['staging', 'archive', 'knowledge', 'decisions', 'snapshots', 'contexts', 'user']) {
    const source = path.join(backup, dir);
    const target = path.join(store.root, dir);
    fs.rmSync(target, { recursive: true, force: true });
    if (fs.existsSync(source)) fs.cpSync(source, target, { recursive: true });
  }
}

/**
 * Roll back one store to a backup returned by importSnapshotToStore. Kept
 * public for the all-conversation import, which must restore earlier stores
 * when a later one fails.
 * @param {any} store
 * @param {string} backup
 */
export async function rollbackImportBackup(store, backup) {
  if (!backup || !fs.existsSync(backup)) return { ok: false, error: '导入备份不存在' };
  try {
    restoreStoreLayers(store, backup);
    await store.refreshAfterExternalChange();
    if (typeof store.rebuildContextRanges === 'function') store.rebuildContextRanges();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Merge JSONL layer files without losing existing records. `dedup_id` is the
 * identity of a staging/archive row; legacy rows without one are compared by
 * their canonical JSON.
 * @param {string} dir
 * @param {any[]} rows
 * @param {'skip'|'overwrite'} strategy
 */
function importJsonlRows(dir, rows, strategy) {
  let imported = 0;
  for (const row of rows) {
    const file = path.join(dir, row.file);
    const incoming = Array.isArray(row.records) ? row.records : [];
    if (strategy === 'overwrite') {
      writeJsonl(file, incoming);
      imported += incoming.length;
      continue;
    }
    const current = fs.existsSync(file) ? readJsonl(file) : [];
    const seen = new Set(current.map((item) => {
      const id = typeof item?.dedup_id === 'string' ? item.dedup_id : '';
      return id !== '' ? `id:${id}` : `raw:${JSON.stringify(item)}`;
    }));
    const kept = [...current];
    for (const item of incoming) {
      const id = typeof item?.dedup_id === 'string' ? item.dedup_id : '';
      const key = id !== '' ? `id:${id}` : `raw:${JSON.stringify(item)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      kept.push(item);
      imported += 1;
    }
    if (kept.length !== current.length) writeJsonl(file, kept);
  }
  return imported;
}

/** @param {string} dir @param {any[]} rows @param {'skip'|'overwrite'} strategy */
function importJsonFiles(dir, rows, strategy) {
  let imported = 0;
  for (const row of rows) {
    const file = path.join(dir, row.file);
    if (strategy !== 'overwrite' && fs.existsSync(file)) continue;
    writeJson(file, row.data);
    imported += 1;
  }
  return imported;
}

/**
 * Import one store's layers. The caller has already checked scope visibility.
 *
 * @param {any} store
 * @param {any} layers
 * @param {{dryRun?: boolean, strategy?: 'skip'|'overwrite', backupPath?: string, maxBytes?: number}} [options]
 */
export async function importSnapshotToStore(store, layers, options = /** @type {any} */ ({})) {
  const dryRun = options.dryRun === true;
  const strategy = options.strategy === 'overwrite' ? 'overwrite' : 'skip';
  const error = validateLayers(layers);
  if (error !== '') return { ok: false, error };
  store.init();
  const counts = layerCounts(layers);
  const existingDocs = /** @type {any[]} */ (store.documents());
  const existingIds = new Set(existingDocs.map((doc) => String(doc.doc_id ?? '')));
  const existingTexts = new Set(existingDocs.map((doc) => normalizeDocText(doc.text)));
  const knowledge = Array.isArray(layers.knowledge) ? layers.knowledge : [];
  let skipped = 0;
  let knowledgeRows = 0;
  for (const doc of knowledge) {
    const id = cleanText(doc.doc_id);
    const same = (id !== '' && existingIds.has(id)) || existingTexts.has(normalizeDocText(doc.text));
    if (strategy === 'skip' && same) {
      skipped += 1;
      continue;
    }
    knowledgeRows += 1;
  }
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      strategy,
      counts,
      would_import: { ...counts, knowledge: knowledgeRows },
      skipped,
    };
  }
  const backupPath = options.backupPath || backupStoreLayers(store);
  try {
    const imported = /** @type {Record<string, number>} */ ({
      knowledge: 0,
      staging: 0,
      archive: 0,
      decisions: 0,
      snapshots: 0,
      contexts: 0,
      user: 0,
    });
    for (const doc of knowledge) {
      const id = cleanText(doc.doc_id);
      const same = (id !== '' && existingIds.has(id)) || existingTexts.has(normalizeDocText(doc.text));
      if (strategy === 'skip' && same) continue;
      // `remember` performs the normal redaction, conflict audit and SQLite
      // mirror update. `confirm` is deliberate here: the user chose import and
      // the snapshot is the source of truth for this pass.
      await store.remember({
        ...doc,
        doc_id: id !== '' ? id : undefined,
      }, { confirm: true });
      imported.knowledge += 1;
    }
    const graph = layers.knowledgeGraph;
    if (graph && typeof graph === 'object') {
      const graphFile = path.join(store.knowledgeDir, '_graph.json');
      if (strategy === 'overwrite' || !fs.existsSync(graphFile)) {
        writeJson(graphFile, graph);
      }
    }
    imported.staging = importJsonlRows(store.stagingDir, Array.isArray(layers.staging) ? layers.staging : [], strategy);
    imported.archive = importJsonlRows(store.archiveDir, Array.isArray(layers.archive) ? layers.archive : [], strategy);
    for (const key of /** @type {const} */ (['decisions', 'snapshots', 'contexts', 'user'])) {
      const dir = path.join(store.root, JSON_LAYER_DIRS[key]);
      imported[key] = importJsonFiles(dir, Array.isArray(layers[key]) ? layers[key] : [], strategy);
    }
    await store.refreshAfterExternalChange();
    if (imported.contexts > 0 && typeof store.rebuildContextRanges === 'function') {
      store.rebuildContextRanges();
    }
    return {
      ok: true,
      dryRun: false,
      strategy,
      counts,
      imported,
      skipped,
      backup: backupPath,
    };
  } catch (error) {
    try {
      restoreStoreLayers(store, backupPath);
      await store.refreshAfterExternalChange();
      if (typeof store.rebuildContextRanges === 'function') store.rebuildContextRanges();
    } catch {
      // The backup path stays in the error result for manual recovery.
    }
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      backup: backupPath,
    };
  }
}

/**
 * Import a snapshot into one or more stores. A full `scope: 'all'` backup
 * imports each conversation's layers and the shared layer.
 *
 * @param {any} root
 * @param {any} scopes
 * @param {any} bundle
 * @param {{scope?: 'session'|'shared'|'all', session?: string, dryRun?: boolean, strategy?: 'skip'|'overwrite'}} [options]
 */
export async function importMemorySnapshot(root, scopes, bundle, options = /** @type {any} */ ({})) {
  const valid = validateMemorySnapshot(bundle);
  if (!valid.ok) return valid;
  const requestedScope = options.scope ?? (bundle.scope === 'all' ? 'all' : bundle.scope);
  if (bundle.scope === 'all') {
    if (requestedScope !== 'all') {
      return { ok: false, error: '这是全量快照，只能在“全部对话”范围导入' };
    }
    /** @type {any[]} */
    const results = [];
    /** @type {Array<{store: any, backup: string}>} */
    const applied = [];
    for (const entry of bundle.conversations) {
      const scope = entry.scope === 'shared' ? 'shared' : 'session';
      const key = cleanText(entry.key);
      if (scope === 'session' && !isSessionKey(key)) {
        return { ok: false, error: `全量快照包含无效对话 key：${key || '(空)'}` };
      }
      let store;
      if (scope === 'shared') {
        store = scopes.sharedStore();
      } else {
        if (options.dryRun !== true) {
          scopes.touch(key, {
            session_id: cleanText(entry.session_id),
            label: cleanText(entry.label) || key,
          });
        }
        store = scopes.sessionStore(key);
      }
      const result = await importSnapshotToStore(store, entry.layers, {
        dryRun: options.dryRun === true,
        strategy: options.strategy,
      });
      if (!result.ok) {
        const rollback = [];
        for (const previous of applied) {
          rollback.push(await rollbackImportBackup(previous.store, previous.backup));
        }
        return {
          ok: false,
          error: result.error,
          results,
          failed: { key, scope, backup: result.backup },
          rolled_back: rollback.every((row) => row.ok),
        };
      }
      if (result.backup) applied.push({ store, backup: result.backup });
      results.push({ key, scope, ...result });
    }
    return {
      ok: true,
      dryRun: options.dryRun === true,
      scope: 'all',
      results,
    };
  }
  if (requestedScope === 'all') {
    return { ok: false, error: '这是单范围快照，不能按“全部对话”导入' };
  }
  let store;
  if (requestedScope === 'shared') {
    if (bundle.scope !== 'shared') return { ok: false, error: '共享快照才能导入共享层' };
    store = scopes.sharedStore();
  } else {
    if (bundle.scope !== 'session') return { ok: false, error: '对话快照才能导入当前对话' };
    const resolved = scopes.resolve(options.session ?? '');
    if (!resolved?.key) return { ok: false, error: '当前对话不存在或未登记，无法导入' };
    store = scopes.sessionStore(resolved.key);
  }
  return importSnapshotToStore(store, bundle.layers, {
    dryRun: options.dryRun === true,
    strategy: options.strategy,
  });
}

/**
 * Read and import a snapshot file. The size cap uses the same setting as
 * export; symlinks are refused so a link cannot redirect the read.
 *
 * @param {string} file
 * @param {any} root
 * @param {any} scopes
 * @param {{scope?: 'session'|'shared'|'all', session?: string, dryRun?: boolean, strategy?: 'skip'|'overwrite', maxBytes?: number}} [options]
 */
export async function importSnapshotFile(file, root, scopes, options = /** @type {any} */ ({})) {
  const target = cleanText(file);
  if (target === '') return { ok: false, error: '请选择完整快照 JSON 文件' };
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return { ok: false, error: `快照文件不存在或无法读取：${target}` };
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return { ok: false, error: '快照路径必须是普通文件' };
  const maxBytes = Number(options.maxBytes);
  if (Number.isFinite(maxBytes) && maxBytes > 0 && stat.size > maxBytes) {
    return { ok: false, error: `快照超过 ${maxBytes} 字节上限` };
  }
  let data;
  try {
    data = JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch (error) {
    return { ok: false, error: `快照文件不是合法 JSON：${error instanceof Error ? error.message : String(error)}` };
  }
  return importMemorySnapshot(root, scopes, data, options);
}
