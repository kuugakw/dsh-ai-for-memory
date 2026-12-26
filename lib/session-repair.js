/**
 * Session log repair and scan: plans, repairs, target resolution and report formatting.
 *
 * Split out of session-repair.js; the public API stays re-exported there.
 */

import { errorMessage } from './errors.js';
import fs from 'node:fs';
import path from 'node:path';
import { realPathInside } from './safe-path.js';
import { SESSION_LOG_VERSION, OVERSIZE_BYTES, OVERSIZE_EVENTS, LOG_NAME_RE, encodeSeqRanges, encodeRow, readHeaderOnly, findSessionLogs, readSessionLog, readPrefix } from './session-log-codec.js';
import { resolveDshValidator, dshValidatorStatus, validateSessionArtifact, validateMessageShapes, locateFirstBadIndex, buildPlan } from './session-log-validation.js';
import { backupFile, encodeArtifact, snapshotMatches, conflictReport, publishArtifact, restoreAfterFailedPublish } from './session-log-publish.js';
import { processCache } from './process-cache.js';

/** mtime+size keyed scan rows; a panel visit must not re-inflate unchanged logs. */
const SCAN_CACHE = processCache('session-repair.scan');

const SCAN_CACHE_MAX = 200;

/**
 * Repair one artifact, or re-frame a valid one to reclaim physical size.
 *
 * @param {string} file
 * @param {{strategy?: 'auto'|'identity'|'salvage'|'truncate', apply?: boolean,
 *   backup?: boolean, compact?: boolean, maxDecodedBytes?: number,
 *   _beforeWrite?: (file: string) => void|Promise<void>, [key: string]: any}} [options]
 *   `_beforeWrite` is a test-only hook used to inject a concurrent append
 *   between the planning read and the write.
 */
export async function repairSessionLog(file, options = /** @type {any} */ ({})) {
  const absolute = path.resolve(file);
  const strategy = options.strategy ?? 'auto';
  if (!['auto', 'identity', 'salvage', 'truncate'].includes(strategy)) {
    throw new Error(`未知修复策略：${String(strategy)}`);
  }
  if (!fs.existsSync(absolute)) throw new Error(`会话日志不存在：${absolute}`);
  assertPlainLogFile(absolute);
  const log = /** @type {any} */ (await readSessionLog(absolute, {
    maxDecodedBytes: options.maxDecodedBytes,
    fingerprint: true,
  }));
  const validator = await resolveDshValidator();
  const before = {
    physicalBytes: log.physicalBytes,
    logicalBytes: log.logicalBytes,
    events: log.events.length,
    frames: log.frameCount,
  };
  if (log.modifiedDuringRead) return conflictReport(absolute, log, before, '读取');
  // The v4 artifact is a private, reverse-engineered layout. A newer DSH may
  // write v5 with different event shapes; rewriting it with v4 rules would
  // corrupt a healthy conversation, so refuse before any planning happens.
  if (log.header.version !== SESSION_LOG_VERSION) {
    return {
      ok: false,
      file: absolute,
      session: log.header.id,
      version: log.header.version,
      before,
      error: `会话日志格式已变为 v${String(log.header.version)}，本插件只处理 v${SESSION_LOG_VERSION}；`
      + '这套格式是逆向实现的，需要升级插件后再修（未写入任何文件）',
    };
  }
  // The host's validator is the only authority on its private v4 semantics.
  // Without it the plugin can still plan (dry-run) with its own replay, but
  // writing those rules into a newer log could corrupt a healthy conversation.
  const validatorStatus = dshValidatorStatus();
  if (options.apply === true
    && validatorStatus.source !== 'dsh'
    && options.allowLocalValidatorWrite !== true) {
    return {
      ok: false,
      repaired: false,
      file: absolute,
      session: log.header.id,
      before,
      validator: validatorStatus.source,
      error: `宿主会话校验器不可用（${validatorStatus.note}）；`
        + '写回默认被拒绝，避免用插件逆向规则改写新版日志。预演（apply=false）不受影响；'
        + '确认要按本地规则写回时，在配置里设 allowLocalValidatorWrite: true（写回仍会先备份）。',
    };
  }
  if (typeof options._beforeWrite === 'function') await options._beforeWrite(absolute);
  const first = await validateSessionArtifact(log.header, log.events, validator);
  // The format validator cannot see message identity, so check it separately:
  // a log it accepts can still be refused by the reader when a message has no
  // `id`. Without this pass the scan reports such a log as "正常".
  const shapes = validateMessageShapes(log.events);
  const valid = first.ok && shapes.ok;
  if (options.compact === true && !valid) {
    // compact promises "events unchanged"; repairing a corrupt log would
    // truncate at the bad point. Make that a separate explicit `repair`.
    return {
      ok: false,
      repaired: false,
      valid: false,
      file: absolute,
      session: log.header.id,
      before,
      validator: first.source,
      error: `日志结构不完整（${first.ok ? shapes.error : first.error}），compact 只重排有效日志；`
        + '请先用 action=repair 预演修复方案。未写入任何文件。',
    };
  }
  if (valid && options.compact !== true) {
    return {
      ok: true,
      repaired: false,
      valid: true,
      file: absolute,
      session: log.header.id,
      before,
      after: before,
      validator: first.source,
      message: '这份会话日志结构有效，不需要修复。',
    };
  }

  // A valid log can still be physically wasteful: DSH appends one frame per
  // write batch, so a long conversation ends up with tens of thousands of tiny
  // frames. Re-encoding the same rows in larger batches never changes an event.
  if (valid && options.compact === true) {
    const buffer = encodeArtifact(log.headerLine, log.rawRows);
    const frames = Math.ceil(log.rawRows.length / 200) + 1;
    const compact = {
      ok: true,
      repaired: false,
      valid: true,
      file: absolute,
      session: log.header.id,
      strategy: 'compact',
      before,
      after: { ...before, physicalBytes: buffer.length, frames },
      dryRun: options.apply !== true,
      validator: first.source,
      backupPath: '',
      message: '',
    };
    if (buffer.length >= before.physicalBytes) {
      compact.message = `这份日志已经是紧凑布局（${formatBytes(before.physicalBytes)}，${before.frames} 个帧），不需要重排。`;
      return compact;
    }
    if (options.apply !== true) {
      compact.message = `可重排：事件不变，物理 ${formatBytes(before.physicalBytes)} → ${formatBytes(buffer.length)}（帧 ${before.frames} → ${frames}）。`;
      return compact;
    }
    // Check before the backup: a backup of newer bytes must not exist, and a
    // changed file must not be replaced by a stale plan.
    if (!snapshotMatches(absolute, log.fingerprint)) {
      return conflictReport(absolute, log, before, '读取');
    }
    const backupPath = options.backup === false ? '' : backupFile(absolute);
    const published = await publishArtifact(absolute, buffer, validator, log.fingerprint);
    if (!published.ok) {
      if (published.conflict === true) {
        return {
          ...compact,
          ok: false,
          valid: false,
          conflict: true,
          dryRun: false,
          backupPath,
          error: published.error,
        };
      }
      const restored = restoreAfterFailedPublish(absolute, buffer, log.rawBuffer, backupPath);
      return {
        ...compact,
        ok: false,
        valid: false,
        repaired: false,
        dryRun: false,
        backupPath,
        error: restored
          ? `写回后复验失败，已还原原文件：${published.error}`
          : `写回后复验失败，未能自动还原原文件（backup:false 或文件已被并发写入）：${published.error}`,
      };
    }
    const written = published.written;
    return {
      ...compact,
      repaired: true,
      dryRun: false,
      backupPath,
      after: {
        physicalBytes: written.physicalBytes,
        logicalBytes: written.logicalBytes,
        events: written.events.length,
        frames: written.frameCount,
      },
      message: `已重排：事件未改，物理 ${formatBytes(before.physicalBytes)} → ${formatBytes(written.physicalBytes)}`
        + `（帧 ${before.frames} → ${written.frameCount}）。原文件已备份。`,
    };
  }

  const problem = first.ok ? shapes.error : first.error;
  const badIndex = first.ok
    ? shapes.index
    : await locateFirstBadIndex(log.header, log.events, validator, first);
  if (badIndex === null) {
    return {
      ok: false,
      repaired: false,
      valid: false,
      file: absolute,
      session: log.header.id,
      before,
      validator: first.source,
      error: `无法定位损坏事件：${problem}`,
    };
  }

  const plan = await buildPlan(log.header, log.events, badIndex, strategy, validator);
  if (plan === null) {
    return {
      ok: false,
      repaired: false,
      valid: false,
      file: absolute,
      session: log.header.id,
      before,
      validator: first.source,
      error: `第 ${badIndex} 个事件损坏（${problem}），但没有找到能通过校验的修复方案`,
      badIndex,
    };
  }

  const encodeSeqs = /** @type {any} */ (validator?.encodeSeqRanges ?? encodeSeqRanges);
  const rowFor = (/** @type {any} */ event) => encodeRow(event, encodeSeqs);
  const lines = [];
  const keep = typeof plan.keep === 'number' && Number.isInteger(plan.keep) ? plan.keep : plan.events.length;
  for (let index = 0; index < plan.events.length; index += 1) {
    const edited = plan.edits.get(index);
    if (edited !== undefined) lines.push(rowFor(edited));
    else if (index < keep && index < log.rawRows.length) lines.push(log.rawRows[index]);
    else lines.push(rowFor(plan.events[index]));
  }

  const after = {
    physicalBytes: 0,
    logicalBytes: Buffer.byteLength(log.headerLine, 'utf8') + 1
      + lines.reduce((sum, line) => sum + Buffer.byteLength(line, 'utf8') + 1, 0),
    events: plan.events.length,
    frames: Math.ceil(lines.length / 200) + 1,
  };
  const report = {
    ok: true,
    repaired: false,
    valid: false,
    dryRun: options.apply !== true,
    file: absolute,
    session: log.header.id,
    strategy: plan.strategy,
    badIndex,
    before,
    after,
    dropped: plan.dropped,
    salvaged: plan.edits.size,
    validator: first.source,
    originalError: problem,
    backupPath: '',
    message: '',
  };

  if (options.apply !== true) {
    report.message = plan.strategy === 'identity'
      ? `可修复：为 ${plan.edits.size} 条消息补上身份（id/role），事件与内容都不变，保留全部 ${plan.events.length} 个事件。`
      : plan.strategy === 'salvage'
        ? `可修复：把 ${plan.edits.size} 个旧 developer 便条改写成 user 便条，保留全部 ${plan.events.length} 个事件。`
        : `可修复：截断到第 ${badIndex} 个事件之前，并补写 ${plan.closers.length} 个收尾事件，将丢弃 ${plan.dropped} 个事件。`;
    return report;
  }

  if (!snapshotMatches(absolute, log.fingerprint)) {
    return { ...report, ...conflictReport(absolute, log, before, '读取'), strategy: plan.strategy, badIndex };
  }
  if (options.backup !== false) report.backupPath = backupFile(absolute);
  const buffer = encodeArtifact(log.headerLine, lines);
  const published = await publishArtifact(absolute, buffer, validator, log.fingerprint);
  if (!published.ok) {
    if (published.conflict === true) {
      return {
        ...report,
        ok: false,
        valid: false,
        conflict: true,
        dryRun: false,
        error: published.error,
      };
    }
    const restored = restoreAfterFailedPublish(absolute, buffer, log.rawBuffer, report.backupPath);
    return {
      ...report,
      ok: false,
      repaired: false,
      error: restored
        ? `写回后复验失败，已还原原文件：${published.error}`
        : `写回后复验失败，未能自动还原原文件（backup:false 或文件已被并发写入）：${published.error}`,
    };
  }
  const written = published.written;
  after.physicalBytes = written.physicalBytes;
  after.logicalBytes = written.logicalBytes;
  after.events = written.events.length;
  after.frames = written.frameCount;
  return {
    ...report,
    repaired: true,
    valid: true,
    dryRun: false,
    after,
    expected: report.after,
    message: plan.strategy === 'identity'
      ? `已修复：为 ${plan.edits.size} 条消息补上身份（id/role），事件与内容不变，保留全部 ${after.events} 个事件。原文件已备份。`
      : plan.strategy === 'salvage'
        ? `已修复：${plan.edits.size} 个旧 developer 便条改写为 user 便条，保留全部 ${after.events} 个事件。原文件已备份。`
        : `已修复：截断到第 ${badIndex} 个事件之前并补齐收尾事件，丢弃 ${plan.dropped} 个事件。原文件已备份。`,
  };
}

/**
 * Scan every artifact under a DSH sessions directory.
 *
 * Shallow scans read only the header frame (cheap, works on 150 MiB logs);
 * `deep` decodes the body and validates it.
 *
 * @param {string} sessionsDir
 * @param {{deep?: boolean, maxDecodedBytes?: number, limit?: number, [key: string]: any}} [options]
 */
export async function scanSessionLogs(sessionsDir, options = /** @type {any} */ ({})) {
  const deep = options.deep === true;
  const files = findSessionLogs(sessionsDir);
  const limit = typeof options.limit === 'number' && Number.isInteger(options.limit) && options.limit > 0 ? options.limit : files.length;
  const validator = deep ? await resolveDshValidator() : null;
  const validatorStatus = dshValidatorStatus();
  const rows = [];
  for (const entry of /** @type {any[]} */ (files).slice(0, limit)) {
    const cacheKey = `${deep ? 'deep' : 'shallow'}:${entry.file}`;
    const cached = SCAN_CACHE.get(cacheKey);
    if (cached && cached.mtimeMs === entry.mtimeMs && cached.size === entry.physicalBytes) {
      // mtime+size is the cheap freshness proof: an unchanged log cannot have
      // different events, so a panel visit must not inflate it again.
      rows.push({
        ...cached.row,
        anomalies: [...cached.row.anomalies],
        header: cached.row.header ? { ...cached.row.header } : cached.row.header,
      });
      continue;
    }
    /** @type {any} */
    const row = {
      id: entry.id,
      session: entry.id.replace(/^session-/, ''),
      bucket: entry.bucket,
      workspace: entry.workspace,
      file: entry.file,
      version: entry.version,
      physicalBytes: entry.physicalBytes,
      modifiedAt: entry.modifiedAt,
      logicalBytes: null,
      events: null,
      frames: null,
      status: 'unknown',
      error: '',
      anomalies: [],
    };
    try {
      // The header lives in the first frame; a shallow scan must not pull a
      // 150 MiB artifact into memory just to read one line. Fall back to the
      // full file only when the prefix did not contain a complete frame.
      let buffer = readPrefix(entry.file, Math.min(entry.physicalBytes, 1 << 20));
      let header;
      try {
        header = (await readHeaderOnly(entry.file, buffer, {
          maxDecodedBytes: options.maxDecodedBytes,
        })).header;
      } catch {
        // A header frame is normally tiny. Read a bounded prefix rather than
        // pulling a 1 GiB artifact into memory just because the first 1 MiB was
        // not enough for one complete frame.
        buffer = readPrefix(entry.file, Math.min(entry.physicalBytes, 8 << 20));
        header = (await readHeaderOnly(entry.file, buffer, {
          maxDecodedBytes: options.maxDecodedBytes,
        })).header;
      }
      row.header = {
        id: header.id,
        version: header.version,
        createdAt: header.createdAt,
        cwd: header.cwd,
        isSeeded: header.isSeeded,
      };
      if (header.version !== SESSION_LOG_VERSION) {
        row.status = 'unsupported';
        row.error = `格式 v${String(header.version)}，本工具只处理 v${SESSION_LOG_VERSION}`;
      }
      if (deep) {
        const log = await readSessionLog(entry.file, { maxDecodedBytes: options.maxDecodedBytes });
        const validation = await validateSessionArtifact(log.header, log.events, validator);
        // The format validator accepts a message without an `id`; the reader
        // does not. Apply the reader's message rules on top so a log that the
        // conversation would refuse to open is not reported as 正常.
        const shapes = validation.ok ? validateMessageShapes(log.events) : { ok: true };
        row.logicalBytes = log.logicalBytes;
        row.events = log.events.length;
        row.frames = log.frameCount;
        // An unknown format stays "unsupported" even in deep mode: running the
        // v4 validator on it would only repeat "unsupported version" as if the
        // artifact were corrupt.
        if (row.status !== 'unsupported') {
          row.status = validation.ok && shapes.ok ? 'ok' : 'corrupt';
          row.error = validation.ok ? (shapes.ok ? '' : shapes.error) : validation.error;
        }
        row.validator = validation.source;
        if (log.tornStart !== undefined) row.anomalies.push('torn-tail');
        if (log.damagedStart !== undefined) row.anomalies.push('damaged-frame');
        if (row.logicalBytes > OVERSIZE_BYTES) row.anomalies.push('oversized');
        if (row.events > OVERSIZE_EVENTS) row.anomalies.push('many-events');
      }
    } catch (error) {
      row.status = 'unreadable';
      row.error = String(errorMessage(error));
    }
    SCAN_CACHE.set(cacheKey, { mtimeMs: entry.mtimeMs, size: entry.physicalBytes, row });
    if (SCAN_CACHE.size > SCAN_CACHE_MAX) {
      const oldest = SCAN_CACHE.keys().next().value;
      if (oldest !== undefined) SCAN_CACHE.delete(oldest);
    }
    rows.push(row);
  }
  return {
    sessionsDir,
    deep,
    validator: validatorStatus,
    scannedAt: new Date().toISOString(),
    total: rows.length,
    logs: rows,
  };
}

/**
 * True when `target` is strictly inside `dir` (after path normalization).
 *
 * @param {string} dir
 * @param {string} target
 */
function isInside(dir, target) {
  const base = path.resolve(dir);
  const absolute = path.resolve(target);
  const rel = path.relative(base, absolute);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Resolve a user-supplied session id, id prefix, or artifact path to one file.
 *
 * A path argument is model-controllable, so it must point inside the DSH
 * sessions directory: otherwise `aim_repair` would be an arbitrary reader of
 * any `.zstd` file (and, for a file that happens to look like a v4 artifact, an
 * arbitrary rewriter). Ids keep working; paths are only a convenience for the
 * logs this feature owns.
 *
 * @param {string} sessionsDir
 * @param {string} value
 * @returns {{file: string, id: string, workspace?: string}}
 */
/**
 * A repair rewrites the log in place. realpath catches directory links, but a
 * hard link shares the outside file's inode and is invisible to it; Windows
 * users can create hard links without admin rights. Reject both before any
 * planning or write.
 */
/** @param {any} file */
function assertPlainLogFile(file) {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || Number(stat.nlink) > 1) {
    throw new Error(`只能修复普通会话日志文件（符号链接或硬链接会被拒绝）：${file}`);
  }
}

/** @param {any} sessionsDir @param {any} value */
export function resolveSessionLogTarget(sessionsDir, value) {
  const wanted = String(value ?? '').trim();
  if (wanted === '') throw new Error('缺少会话 id 或日志路径');
  if (path.isAbsolute(wanted) || wanted.includes('/') || wanted.includes('\\')) {
    let absolute = path.resolve(wanted);
    if (!fs.existsSync(absolute)) throw new Error(`日志路径不存在：${absolute}`);
    const refuseOutside = () => {
      throw new Error(`只能修复 DSH 会话目录（${path.resolve(sessionsDir)}）里的日志：${absolute}`);
    };
    if (fs.statSync(absolute).isDirectory()) {
      if (!isInside(sessionsDir, absolute)) refuseOutside();
      const names = fs.readdirSync(absolute).filter((name) => LOG_NAME_RE.test(name));
      // Lexicographic order puts v4 after v10; compare the numeric generation.
      /** @param {string} name */
      const versionOf = (name) => {
        const match = LOG_NAME_RE.exec(name);
        return match?.[1] === undefined ? 0 : Number(match[1]);
      };
      names.sort((left, right) => versionOf(left) - versionOf(right));
      if (names.length === 0) throw new Error(`目录里没有会话日志：${absolute}`);
      const latest = names.at(-1);
      if (latest === undefined) throw new Error(`目录里没有会话日志：${absolute}`);
      absolute = path.join(absolute, latest);
    }
    if (!isInside(sessionsDir, absolute)) refuseOutside();
    if (!LOG_NAME_RE.test(path.basename(absolute))) {
      throw new Error(`不是会话日志文件名（应为 session.v<N>.jsonl.zstd）：${absolute}`);
    }
    // A symlink inside the sessions tree must not smuggle in an outside file.
    if (!realPathInside(sessionsDir, absolute)) refuseOutside();
    assertPlainLogFile(absolute);
    return { file: absolute, id: path.basename(path.dirname(absolute)) };
  }
  const logs = findSessionLogs(sessionsDir);
  /** @param {any} id */
  const normalize = (id) => id.replace(/^session-/, '');
  const key = normalize(wanted);
  const hits = logs.filter((entry) => entry.id === wanted || normalize(entry.id) === key);
  const matches = hits.length > 0 ? hits : logs.filter((entry) => normalize(entry.id).startsWith(key));
  if (matches.length === 0) throw new Error(`没有找到会话 ${wanted}；先用 aim_repair action=scan 查看列表`);
  if (matches.length > 1) {
    throw new Error(`会话 id 前缀 ${wanted} 不唯一：${matches.slice(0, 5).map((entry) => entry.id).join('、')}`);
  }
  return { file: matches[0].file, id: matches[0].id, workspace: matches[0].workspace };
}

// ---- reporting -----------------------------------------------------------

/** Human-readable byte size. @param {any} value */
export function formatBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let size = bytes;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size >= 100 || unit === 0 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`;
}

/**
 * Format one repair report for a tool result.
 *
 * @param {any} report
 */
export function formatRepairReport(report) {
  const lines = [];
  const session = report.session ?? '';
  lines.push(`会话：${session}`);
  lines.push(`文件：${report.file}`);
  if (report.before) {
    lines.push(`修复前：物理 ${formatBytes(report.before.physicalBytes)}，逻辑 ${formatBytes(report.before.logicalBytes)}，事件 ${report.before.events}`);
  }
  if (report.valid === true && report.repaired !== true) {
    lines.push(report.message ?? '结构有效，不需要修复。');
    return lines.join('\n');
  }
  if (report.ok === false) {
    lines.push(`修复失败：${report.error}`);
    return lines.join('\n');
  }
  if (report.originalError) lines.push(`检测到的问题：${report.originalError}`);
  if (report.dryRun === true) {
    lines.push('（未写入，这是预演；带 apply=true 才会真正修复）');
  }
  lines.push(report.message);
  if (report.backupPath) lines.push(`备份：${report.backupPath}`);
  lines.push(`校验器：${report.validator === 'dsh' ? 'DSH 安装包内置规则' : '本地生命周期回放'}`);
  return lines.join('\n');
}

/**
 * Format one scan result for a tool result.
 *
 * @param {any} scan
 * @param {{limit?: number, [key: string]: any}} [options]
 */
export function formatScanReport(scan, options = /** @type {any} */ ({})) {
  const limit = typeof options.limit === 'number' && Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 40;
  if (scan.logs.length === 0) return `没有在 ${scan.sessionsDir} 下找到会话日志。`;
  const lines = [
    `会话日志目录：${scan.sessionsDir}`,
    scan.deep
      ? `深度体检 ${scan.total} 份（解压并校验事件结构）`
      : `快速扫描 ${scan.total} 份（只读头部；带 deep=true 才解压校验）`,
  ];
  if (scan.deep && scan.validator?.note) lines.push(`校验器：${scan.validator.note}`);
  for (const row of scan.logs.slice(0, limit)) {
    const size = row.logicalBytes === null
      ? `物理 ${formatBytes(row.physicalBytes)}`
      : `逻辑 ${formatBytes(row.logicalBytes)} / 物理 ${formatBytes(row.physicalBytes)}`;
    const events = row.events === null ? '' : `，${row.events} 个事件`;
    const status = row.status === 'ok' ? '正常'
      : row.status === 'corrupt' ? '结构损坏'
        : row.status === 'unreadable' ? '无法读取'
          : row.status === 'unsupported' ? '版本不支持' : '未体检';
    const flags = row.anomalies.length > 0 ? `，标记：${row.anomalies.join('/')}` : '';
    lines.push(`- ${row.id}｜${status}｜${size}${events}${flags}${row.error ? `｜${row.error}` : ''}`);
  }
  if (scan.logs.length > limit) lines.push(`…还有 ${scan.logs.length - limit} 份未列出`);
  return lines.join('\n');
}

export { SESSION_LOG_SUFFIX, SESSION_LOG_VERSION, OVERSIZE_BYTES, OVERSIZE_EVENTS, DEFAULT_MAX_DECODED_BYTES, zstdAvailable, scanZstdFrames, decodeZstdLog, encodeZstdLog, decodeSeqRanges, encodeSeqRanges, parseSessionLog, expandRow, encodeRow, findSessionLogs, readSessionLog } from './session-log-codec.js';
export { resolveDshValidator, dshValidatorStatus, resetDshValidatorCache, validateSessionArtifact, validateSessionEvents, messageShapeError, validateMessageShapes } from './session-log-validation.js';
