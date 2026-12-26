/**
 * Storage self-diagnosis.
 *
 * This is the "something is wrong, but the write failed somewhere deep" check:
 * it verifies the root, write access, free disk space, unreadable entries and
 * the JSON layer files that every retrieval path depends on. It is deliberately
 * bounded: a large memory root must not turn a panel refresh into a full-disk
 * scan.
 *
 * It is read-only. Repairs stay explicit (backups, export, re-index, or the
 * session-log repair path); a diagnostic that silently edits user data is worse
 * than no diagnostic.
 */
import fs from 'node:fs';
import path from 'node:path';

import { errorMessage } from './errors.js';

const JSON_LAYERS = new Set(['knowledge', 'decisions', 'snapshots']);
const DEFAULT_MAX_FILES = 5000;
const DEFAULT_MAX_DEPTH = 8;
const DEFAULT_MAX_JSON_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_JSON_FILES = 300;
const DEFAULT_MAX_ISSUES = 100;
const DEFAULT_MIN_FREE_BYTES = 50 * 1024 * 1024;
const DEFAULT_MIN_FREE_RATIO = 0.05;
const STALE_TEMP_MS = 60 * 60 * 1000;

/** @param {number} bytes */
export function formatStorageBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let index = 0;
  let size = value;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size >= 10 || index === 0 ? Math.round(size) : size.toFixed(1)} ${units[index]}`;
}

/**
 * @param {string} root
 * @param {{maxFiles?: number, maxDepth?: number, maxJsonBytes?: number,
 *   maxJsonFiles?: number, maxIssues?: number, minFreeBytes?: number,
 *   minFreeRatio?: number, staleTempMs?: number}} [options]
 * @returns {{version: number, generatedAt: string, root: string, ok: boolean,
 *   healthy: boolean, checks: any, scanned: any, summary: any, issues: any[],
 *   issuesTruncated: boolean}}
 */
export function diagnoseStorage(root, options = {}) {
  const maxFiles = positiveInt(options.maxFiles, DEFAULT_MAX_FILES);
  const maxDepth = positiveInt(options.maxDepth, DEFAULT_MAX_DEPTH);
  const maxJsonBytes = positiveInt(options.maxJsonBytes, DEFAULT_MAX_JSON_BYTES);
  const maxJsonFiles = positiveInt(options.maxJsonFiles, DEFAULT_MAX_JSON_FILES);
  const maxIssues = positiveInt(options.maxIssues, DEFAULT_MAX_ISSUES);
  const minFreeBytes = positiveInt(options.minFreeBytes, DEFAULT_MIN_FREE_BYTES);
  const minFreeRatio = Number.isFinite(options.minFreeRatio)
    ? Number(options.minFreeRatio) : DEFAULT_MIN_FREE_RATIO;
  const staleTempMs = positiveInt(options.staleTempMs, STALE_TEMP_MS);
  const reportRoot = typeof root === 'string' && root.trim() !== ''
    ? path.resolve(root) : '';
  /** @type {any} */
  const report = {
    version: 1,
    generatedAt: new Date().toISOString(),
    root: reportRoot,
    ok: true,
    healthy: true,
    checks: {
      rootExists: false,
      directory: false,
      writable: false,
      freeSpace: 'unavailable',
      freeBytes: null,
      totalBytes: null,
    },
    scanned: {
      files: 0,
      bytes: 0,
      jsonFiles: 0,
      skippedDirs: 0,
      truncated: false,
    },
    summary: { critical: 0, warning: 0, total: 0 },
    issues: [],
    issuesTruncated: false,
  };
  /** @type {any[]} */
  const issues = report.issues;
  /**
   * @param {'critical'|'warning'} severity
   * @param {string} code
   * @param {string} file
   * @param {string} message
   * @param {string} [hint]
   */
  const addIssue = (severity, code, file, message, hint = '') => {
    if (issues.length >= maxIssues) {
      report.issuesTruncated = true;
      return;
    }
    issues.push({
      severity,
      code,
      path: String(file || '.'),
      message: String(message),
      hint: String(hint || ''),
    });
  };

  if (reportRoot === '') {
    addIssue('critical', 'root-missing', '.', '没有解析出记忆根目录。', '检查工作区和 directoryName 配置。');
    return finish(report);
  }

  let stat;
  try {
    stat = fs.statSync(reportRoot);
  } catch (error) {
    addIssue('critical', 'root-missing', '.', `记忆根目录不可访问：${errorMessage(error)}`,
      '确认目录存在；从备份恢复，或修正固定目录配置。');
    return finish(report);
  }
  report.checks.rootExists = true;
  report.checks.directory = stat.isDirectory();
  if (!stat.isDirectory()) {
    addIssue('critical', 'root-not-dir', '.', '记忆根路径不是目录。', '修正固定目录配置。');
    return finish(report);
  }

  try {
    fs.accessSync(reportRoot, fs.constants.W_OK);
    report.checks.writable = true;
  } catch (error) {
    addIssue('critical', 'root-unwritable', '.', `记忆根目录不可写：${errorMessage(error)}`,
      '检查 ACL/只读属性；不要继续写入，先修复权限。');
  }

  try {
    if (typeof fs.statfsSync === 'function') {
      const fsStat = fs.statfsSync(reportRoot);
      const blockSize = Number(fsStat.bsize);
      const freeBytes = Number(fsStat.bavail) * blockSize;
      const totalBytes = Number(fsStat.blocks) * blockSize;
      report.checks.freeSpace = 'ok';
      report.checks.freeBytes = freeBytes;
      report.checks.totalBytes = totalBytes;
      if (freeBytes < minFreeBytes) {
        addIssue('warning', 'low-disk', '.', `可用空间仅 ${formatStorageBytes(freeBytes)}（低于 ${formatStorageBytes(minFreeBytes)}）。`,
          '先清理 backups/contexts 或迁移记忆根；磁盘写满时 JSON 写入会失败。');
      } else if (totalBytes > 0 && freeBytes / totalBytes < minFreeRatio) {
        addIssue('warning', 'low-disk-ratio', '.',
          `可用空间只剩 ${(freeBytes / totalBytes * 100).toFixed(1)}%。`,
          '磁盘即将写满；归档清理或迁移到更大的卷。');
      }
    }
  } catch {
    // statfs is absent on some platforms/filesystems; the writable check still
    // catches the common failure.
    report.checks.freeSpace = 'unavailable';
  }

  /** @type {Array<{dir: string, rel: string, depth: number}>} */
  const stack = [{ dir: reportRoot, rel: '', depth: 0 }];
  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) break;
    let entries;
    try {
      entries = fs.readdirSync(frame.dir, { withFileTypes: true });
    } catch (error) {
      addIssue('critical', 'unreadable-dir', frame.rel || '.',
        `目录不可读：${errorMessage(error)}`, '检查权限或磁盘状态；该层可能无法检索。');
      continue;
    }
    for (const entry of entries) {
      if (report.scanned.files >= maxFiles) {
        report.scanned.truncated = true;
        stack.length = 0;
        break;
      }
      const full = path.join(frame.dir, entry.name);
      const rel = relativePath(reportRoot, full);
      if (entry.isDirectory()) {
        if (frame.depth >= maxDepth) {
          report.scanned.skippedDirs += 1;
          continue;
        }
        stack.push({ dir: full, rel, depth: frame.depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      report.scanned.files += 1;
      let fileStat;
      try {
        fileStat = fs.statSync(full);
      } catch (error) {
        addIssue('warning', 'unreadable-file', rel, `文件不可 stat：${errorMessage(error)}`,
          '可能是并发删除或权限问题；刷新后再看。');
        continue;
      }
      report.scanned.bytes += fileStat.size;

      if (fileStat.size === 0 && entry.name.endsWith('.json')) {
        addIssue('warning', 'empty-json', rel, 'JSON 文件是 0 字节。',
          '空文件会让读取方以为数据存在；确认后删除或从备份恢复。');
      }
      if ((entry.name.endsWith('.tmp') || entry.name.endsWith('.partial'))
        && Date.now() - fileStat.mtimeMs > staleTempMs) {
        addIssue('warning', 'stale-temp', rel, '残留的临时文件超过 1 小时未更新。',
          '确认没有写入进行中后删除；它不会被检索。');
      }

      const parts = rel.split('/');
      if (parts.length >= 2 && JSON_LAYERS.has(parts[0])
        && entry.name.endsWith('.json')
        && fileStat.size > 0
        && fileStat.size <= maxJsonBytes
        && report.scanned.jsonFiles < maxJsonFiles) {
        report.scanned.jsonFiles += 1;
        validateJson(addIssue, full, rel);
      }
    }
  }

  return finish(report);
}

/**
 * @param {(severity: 'critical'|'warning', code: string, file: string, message: string, hint?: string) => void} addIssue
 * @param {string} full
 * @param {string} rel
 */
function validateJson(addIssue, full, rel) {
  try {
    // Editors on Windows may prepend a UTF-8 BOM; the store readers accept
    // that, so the doctor must not report a healthy, readable file as corrupt.
    const text = fs.readFileSync(full, 'utf8').replace(/^\uFEFF/, '');
    JSON.parse(text);
  } catch (error) {
    addIssue('critical', 'invalid-json', rel, `JSON 解析失败：${errorMessage(error)}`,
      '从 backups 恢复该文件，或修复 JSON 后重试；损坏层可能让检索/状态读取失败。');
  }
}

/**
 * @param {string} root
 * @param {string} full
 */
function relativePath(root, full) {
  const rel = path.relative(root, full);
  return rel === '' ? '.' : rel.split(path.sep).join('/');
}

/** @param {unknown} value @param {number} fallback */
function positiveInt(value, fallback) {
  return Number.isInteger(value) && Number(value) > 0 ? Number(value) : fallback;
}

/**
 * @param {any} report
 */
function finish(report) {
  const critical = report.issues
    .filter((/** @type {any} */ issue) => issue.severity === 'critical').length;
  const warning = report.issues.length - critical;
  report.summary = {
    critical,
    warning,
    total: report.issues.length,
  };
  report.ok = critical === 0;
  report.healthy = report.issues.length === 0;
  return report;
}

/**
 * Compact text for a tool result or CLI.
 * @param {any} report
 */
export function formatStorageDiagnosis(report) {
  const lines = [
    `存储自诊断：${report.root || '（无记忆根）'}`,
    report.healthy
      ? '结论：未发现存储异常。'
      : `结论：发现 ${report.issues.length} 个问题（critical ${report.summary?.critical ?? 0}，warning ${report.summary?.warning ?? 0}）。`,
    `检查：根存在=${report.checks?.rootExists === true ? '是' : '否'}`
      + `｜可写=${report.checks?.writable === true ? '是' : '否'}`
      + (report.checks?.freeBytes !== null && report.checks?.freeBytes !== undefined
        ? `｜可用=${formatStorageBytes(report.checks.freeBytes)}`
        : ''),
    `扫描：${report.scanned?.files ?? 0} 个文件 / ${formatStorageBytes(report.scanned?.bytes ?? 0)}`
      + `｜JSON 校验 ${report.scanned?.jsonFiles ?? 0} 个`
      + (report.scanned?.truncated ? '｜已达上限，未扫完' : ''),
  ];
  if (report.issues.length > 0) {
    lines.push('');
    for (const issue of report.issues.slice(0, 30)) {
      lines.push(`- [${issue.severity}] ${issue.code} ${issue.path}：${issue.message}`);
      if (issue.hint) lines.push(`  建议：${issue.hint}`);
    }
    if (report.issuesTruncated || report.issues.length > 30) {
      lines.push(`  还有 ${Math.max(0, report.issues.length - 30)} 条问题未展开。`);
    }
  }
  return lines.join('\n');
}
