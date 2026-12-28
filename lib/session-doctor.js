/**
 * Session-store doctor.
 *
 * DSH spreads one conversation over three places, and each of them can drift
 * away from the others:
 *
 *   sessions/<bucket>/session-<id>/session.vN.jsonl.zstd   the artifact (source of truth)
 *   storages/workspace.json                                the index the sidebar lists
 *   storages/session_projcache/sessions/session-<id>.json  the cached projection
 *
 * The failure classes seen in practice:
 *
 * - `gap`: the artifact's `seq` is not `0..n-1`. Restoring an older artifact
 *   while a Host process still holds the newer Session in memory makes DSH
 *   append its memory numbering (e.g. 77248) after the restored prefix (53239);
 *   the reader then refuses the whole artifact and the UI shows an empty chat.
 * - `missing`: the index still lists a conversation whose artifact is gone
 *   (deleted state directory). The UI shows a "missing session log" notice.
 * - `stale`: the cached projection is *ahead* of its artifact, or has no
 *   artifact at all, so the sidebar shows numbers the log cannot back.
 * - `open`: the artifact ends inside a turn, i.e. it was cut off mid-write.
 *
 * `doctor` reports all four and repairs the ones that are safe to repair:
 * truncating a gap at the discontinuity (through the same tested path as
 * `aim_repair repair`), moving a stale projection aside, and either writing a
 * placeholder artifact for a missing log (so the conversation opens empty
 * instead of failing) or dropping the dangling index entry.
 */
import fs from 'node:fs';
import path from 'node:path';

import { isSessionActive } from './activity.js';
import { workspaceRegistryEntries, workspaceSessionEntries } from './dsh-workspace.js';
import { encodeWorkspace } from './dsh-workspace.js';
import { dshHome, renameWithRetry } from './fs-primitives.js';
import { errorCode, errorMessage } from './errors.js';
import {
  SESSION_LOG_VERSION, encodeZstdLog, findSessionLogs, formatBytes, readSessionLog,
  repairSessionLog, resolveDshValidator, validateMessageShapes, validateSessionArtifact,
} from './session-repair.js';

/** Artifact file name of the supported format generation. */
export const DOCTOR_LOG_NAME = `session.v${SESSION_LOG_VERSION}.jsonl.zstd`;

/** States a conversation can be in, worst-first for report ordering. */
const SEVERITY = ['missing', 'gap', 'invalid', 'unsupported', 'open', 'active', 'unreadable', 'ok'];

/**
 * Resolve the three stores under one DSH home.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{home: string, sessionsDir: string, workspaceFile: string, projcacheDir: string}}
 */
export function doctorPaths(env = process.env) {
  const home = dshHome(env);
  return {
    home,
    sessionsDir: path.join(home, 'sessions'),
    workspaceFile: path.join(home, 'storages', 'workspace.json'),
    projcacheDir: path.join(home, 'storages', 'session_projcache', 'sessions'),
  };
}

/** `session-<uuid>` → `<uuid>`; anything else is returned unchanged. */
/** @param {any} id */
function bare(id) {
  return String(id ?? '').replace(/^session-/, '');
}

/**
 * What the plugin's own memory store knows about each DSH conversation.
 *
 * The seven-layer store keeps one scope per conversation under
 * `<memory root>/sessions/s_<hash>/` with a `session.json` naming the DSH
 * session id, plus `snapshots/auto-snapshot-t<turn>_*` and
 * `decisions/decision_auto_t<turn>_*`. That is enough to answer two questions a
 * deleted log cannot: did anything survive elsewhere, and how far did the
 * conversation get.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Map<string, {scope: string, lastTurn: number, root: string}>}
 */
export function memorySessions(env = process.env) {
  const out = new Map();
  const registry = path.join(dshHome(env), 'ai-for-memory', 'roots.json');
  let roots;
  try {
    const doc = JSON.parse(fs.readFileSync(registry, 'utf8'));
    roots = Array.isArray(doc?.roots) ? doc.roots : [];
  } catch {
    return out;
  }
  for (const entry of roots) {
    const root = typeof entry?.root === 'string' ? entry.root : '';
    if (root === '') continue;
    const sessionsDir = path.join(root, 'sessions');
    let scopes;
    try {
      scopes = fs.readdirSync(sessionsDir, { withFileTypes: true })
        .filter((scope) => scope.isDirectory())
        .map((scope) => scope.name);
    } catch {
      continue;
    }
    for (const scope of scopes) {
      const dir = path.join(sessionsDir, scope);
      let meta;
      try {
        meta = JSON.parse(fs.readFileSync(path.join(dir, 'session.json'), 'utf8'));
      } catch {
        continue;
      }
      if (typeof meta?.session_id !== 'string' || meta.session_id === '') continue;
      out.set(bare(meta.session_id), { scope, lastTurn: scopeLastTurn(dir), root });
    }
  }
  return out;
}

/**
 * Highest turn a scope's file names mention.
 *
 * Auto snapshots and per-turn decisions carry `t<turn>` in their names, so the
 * answer costs two directory listings instead of parsing multi-megabyte
 * context archives.
 *
 * @param {string} dir
 */
function scopeLastTurn(dir) {
  let last = 0;
  for (const folder of ['snapshots', 'decisions']) {
    let names;
    try {
      names = fs.readdirSync(path.join(dir, folder));
    } catch {
      continue;
    }
    for (const name of names) {
      const match = /[_-]t(\d+)[_.]/.exec(name);
      if (match === null) continue;
      const turn = Number(match[1]);
      if (Number.isSafeInteger(turn) && turn > last) last = turn;
    }
  }
  return last;
}

/** The canonical directory name for a session id. */
/** @param {any} id */
function dirName(id) {
  const value = String(id ?? '');
  return value.startsWith('session-') ? value : `session-${value}`;
}

/**
 * Read the workspace index without insisting on a shape we know.
 *
 * A missing or unparsable file yields an empty index: the doctor must still be
 * able to inspect artifacts, and a broken index is itself reported as a
 * warning instead of aborting the run.
 *
 * @param {string} file
 * @returns {{doc: any|null, bySession: Map<string, {workspace: string, title: string, workspaceId: string}>, problem: string}}
 */
export function readWorkspaceIndex(file) {
  /** @type {{doc: any, bySession: Map<string, any>, problem: string}} */
  const empty = { doc: null, bySession: new Map(), problem: '' };
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return { ...empty, problem: '没有 workspace.json（DSH 还没写过索引）' };
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (error) {
    return { ...empty, problem: `workspace.json 不是合法 JSON：${String(errorMessage(error))}` };
  }
  const bySession = workspaceSessionEntries(doc);
  return { doc, bySession, problem: '' };
}

/**
 * Read one cached projection just far enough to know how far ahead it is.
 *
 * @param {string} file
 * @returns {null | {seq: number, createdAt: number|null, cwd: string, title: string, turns: number}}
 */
export function readProjection(file) {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  const rows = doc?.record?.rows ?? {};
  let seq = -1;
  for (const row of Object.values(rows)) {
    if (Number.isSafeInteger(row?.seq) && row.seq > seq) seq = row.seq;
  }
  const identity = doc?.record?.identity ?? {};
  const title = typeof rows?.title?.val === 'string' ? rows.title.val : '';
  const turns = Array.isArray(rows?.turnOutline?.val?.turns) ? rows.turnOutline.val.turns.length : 0;
  return {
    seq,
    createdAt: Number.isFinite(identity.createdAt) ? identity.createdAt : null,
    cwd: typeof identity.cwd === 'string' ? identity.cwd : '',
    title,
    turns,
  };
}

/**
 * Build the smallest artifact DSH accepts as an empty conversation.
 *
 * It mirrors what DSH itself writes for a brand-new session: the header plus the
 * three presets a session starts with, and no turn. Opening it shows an empty
 * chat instead of a missing-log failure, which is the honest state of a
 * conversation whose log was deleted — the content is gone, the entry need not
 * be broken too.
 *
 * @param {{id: string, createdAt?: number|null, cwd?: string, agentPreset?: string, [key: string]: any}} input
 * @returns {Buffer}
 */
export function placeholderArtifact({ id, createdAt = null, cwd = '', agentPreset = 'standard' }) {
  const time = typeof createdAt === 'number' && Number.isFinite(createdAt) && createdAt > 0 ? createdAt : Date.now();
  const sessionId = dirName(id);
  const header = {
    type: 'session',
    version: SESSION_LOG_VERSION,
    id: sessionId,
    createdAt: time,
    cwd: String(cwd ?? ''),
    isSeeded: false,
    delegationDepth: 0,
    agentPreset,
  };
  const events = [
    { type: 'permission/preset', seq: 0, time, data: { preset: 'workspace-write' } },
    { type: 'sandbox/mode', seq: 1, time, data: { mode: 'workspace-write' } },
    { type: 'approval/policy', seq: 2, time, data: { policy: 'ask' } },
  ];
  return encodeZstdLog([
    `${JSON.stringify(header)}\n`,
    `${events.map((event) => `${JSON.stringify(event)}\n`).join('')}`,
  ]);
}

/** Write a file through a sibling temp name so a crash cannot leave it torn. */
/**
 * @param {string} file
 * @param {Buffer} buffer
 */
function writeAtomic(file, buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(temp, buffer, { mode: 0o600 });
    renameWithRetry(temp, file);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch { /* best effort */ }
    throw error;
  }
}

/**
 * Write only if the target does not exist. The old existsSync() + rename pair
 * let a concurrent creator lose the race and be overwritten unconditionally.
 *
 * @param {string} file
 * @param {Buffer} buffer
 * @returns {boolean} true when this call created the file
 */
function writeAtomicIfAbsent(file, buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    fs.writeFileSync(temp, buffer, { mode: 0o600 });
    try {
      // link() is atomic and refuses an existing destination, unlike rename().
      fs.linkSync(temp, file);
      return true;
    } catch (error) {
      if (errorCode(error) === 'EEXIST') return false;
      // Filesystems without hard links: fall back to an exclusive create.
      let fd;
      let created = false;
      let written = false;
      try {
        fd = fs.openSync(file, 'wx', 0o600);
        created = true;
        fs.writeFileSync(fd, buffer);
        written = true;
        fs.closeSync(fd);
        fd = undefined;
        return true;
      } catch (fallbackError) {
        try { if (fd !== undefined) fs.closeSync(fd); } catch { /* best effort */ }
        // `openSync(..., 'wx')` created the target. If the write did not finish,
        // remove that partial file: leaving it behind turns the next attempt's
        // EEXIST into a silent "already exists" and publishes a broken log or
        // workspace index.
        if (created && !written) {
          try { fs.unlinkSync(file); } catch { /* best effort */ }
        }
        if (errorCode(fallbackError) === 'EEXIST') return false;
        throw fallbackError;
      }
    }
  } finally {
    try { fs.unlinkSync(temp); } catch { /* best effort */ }
  }
}

/** Move a file aside; DSH ignores suffixes other than the artifact name. */
/** @param {string} file */
function moveAside(file) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = `${file}.bak-${stamp}`;
  renameWithRetry(file, target);
  return target;
}

/**
 * Inspect every conversation the log directory, the index, or the projection
 * cache knows about.
 *
 * Read-only unless `apply: true`. `apply` never touches an artifact that is
 * being appended to (that guard lives in {@link repairSessionLog}) and never
 * deletes one: gaps are truncated, projections are renamed aside, and a missing
 * log is replaced by a placeholder only when it is still missing.
 *
 * @param {{[key: string]: any}} [options]
 */
export async function doctorSessions(options = /** @type {any} */ ({})) {
  const paths = doctorPaths(options.env ?? process.env);
  const liveRegistry = options.workspaceRegistry && typeof options.workspaceRegistry.list === 'function'
    ? options.workspaceRegistry
    : null;
  const apply = options.apply === true;
  const ghosts = ['auto', 'placeholder', 'prune', 'keep'].includes(options.ghosts) ? options.ghosts : 'auto';
  const cacheMode = options.cache === 'keep' ? 'keep' : 'clear';
  const repairLogs = options.repairLogs === true;
  const skipRepair = new Set((Array.isArray(options.skipRepairIds) ? options.skipRepairIds : []).map(bare));
  /** @param {any} id */
  const protectedSession = (id) => skipRepair.has(bare(id)) || isSessionActive(null, id);
  // One validator for the whole run, the same one repair plans with: doctor and
  // repair used to disagree ("ok" vs "invalid") on the same artifact.
  const validator = await resolveDshValidator();

  const fileIndex = readWorkspaceIndex(paths.workspaceFile);
  const liveEntries = liveRegistry ? workspaceRegistryEntries(liveRegistry) : null;
  const index = liveEntries === null
    ? fileIndex
    : {
      ...fileIndex,
      // Keep file-only ghost ids for repair while letting live membership win
      // for every session the registry still knows.
      bySession: new Map([...fileIndex.bySession, ...liveEntries]),
      problem: '',
    };
  const logs = findSessionLogs(paths.sessionsDir);
  const logById = new Map(logs.map((entry) => [bare(entry.id), entry]));

  const projections = new Map();
  /** @type {string[]} */
  let projectionFiles;
  try {
    projectionFiles = fs.readdirSync(paths.projcacheDir).filter((name) => /^session-.+\.json$/.test(name));
  } catch {
    projectionFiles = [];
  }
  for (const name of projectionFiles) {
    const id = name.replace(/^session-/, '').replace(/\.json$/, '');
    const file = path.join(paths.projcacheDir, name);
    projections.set(id, { file, ...(readProjection(file) ?? { seq: -1, createdAt: null, cwd: '', title: '', turns: 0 }) });
  }

  // The plugin's own store is the tie-breaker for a conversation whose log is
  // gone: an archived conversation is still worth keeping in the sidebar, an
  // unarchived one leaves nothing behind.
  const memory = memorySessions(options.env ?? process.env);

  const ids = new Set([...logById.keys(), ...index.bySession.keys(), ...projections.keys()]);
  /** @type {any[]} */
  const rows = [];
  const actions = [];
  const warnings = index.problem !== '' ? [index.problem] : [];
  const pruneFrom = [];
  let staleCaches = 0;

  for (const id of ids) {
    const entry = logById.get(id) ?? null;
    const projection = projections.get(id) ?? null;
    const indexed = index.bySession.get(id) ?? null;
    const remembered = memory.get(id) ?? null;
    const row = {
      id: `session-${id}`,
      state: 'ok',
      detail: '',
      workspace: indexed?.workspace ?? entry?.workspace ?? projection?.cwd ?? '',
      title: projection?.title ?? '',
      file: entry?.file ?? '',
      events: /** @type {any} */ (null),
      maxSeq: -1,
      physicalBytes: entry?.physicalBytes ?? 0,
      projectionSeq: projection?.seq ?? null,
      turns: projection?.turns ?? 0,
      remembered: remembered !== null,
      memoryLastTurn: remembered?.lastTurn ?? 0,
      logLastTurn: 0,
      coverageGap: 0,
      repaired: false,
    };

    if (entry === null) {
      row.state = 'missing';
      const archived = remembered === null
        ? '插件记忆里也没有这个对话'
        : remembered.lastTurn > 0
          ? `插件记忆里有存档（最新第 ${remembered.lastTurn} 轮）`
          : '插件记忆里有存档';
      row.detail = projection === null
        ? `索引里有、磁盘上没有日志；${archived}`
        : `日志缺失；投影缓存 seq=${String(projection.seq)}${projection.title === '' ? '' : `「${projection.title}」`}；${archived}`;
    } else {
      try {
        const log = await readSessionLog(entry.file, {
          maxDecodedBytes: options.maxDecodedBytes,
        });
        const events = /** @type {any[]} */ (log.events);
        row.events = events.length;
        row.physicalBytes = log.physicalBytes;
        const badIndex = events.findIndex((event, position) => event?.seq !== position);
        const lastType = events.length > 0 ? events[events.length - 1]?.type : '';
        const lastSeq = events.length > 0 ? events[events.length - 1]?.seq : -1;
        // A gap log's max seq is not `events.length - 1`; the projection must be
        // compared with the largest seq actually present, otherwise a healthy
        // gap log looks older than its projection and gets moved aside.
        row.maxSeq = events.reduce((max, event) => {
          const seq = Number(event?.seq);
          return Number.isSafeInteger(seq) && seq > max ? seq : max;
        }, -1);
        // A session that never started a turn (a brand-new conversation) ends on
        // a preset event, which is a complete artifact, not an interrupted turn.
        const hasTurn = events.some((event) => event?.type === 'turn/start');
        row.logLastTurn = events.reduce((max, event) => {
          const turn = Number(event?.data?.turn);
          return Number.isSafeInteger(turn) && turn > max ? turn : max;
        }, 0);
        if (remembered !== null && remembered.lastTurn > row.logLastTurn) {
          row.coverageGap = remembered.lastTurn - row.logLastTurn;
          row.detail = `日志只到第 ${row.logLastTurn} 轮，插件存档到第 ${remembered.lastTurn} 轮（日志少 ${row.coverageGap} 轮）`;
        }
        const header = /** @type {any} */ (log.header);
        const activeAppend = log.modifiedDuringRead === true;
        if (activeAppend) {
          // DSH appends while the doctor reads; a partial frame is not damage.
          // Do not judge this artifact and do not move its projection cache.
          row.state = 'active';
          row.detail = '日志正在被 DSH 追加，本次跳过损坏判断（不移动投影缓存）';
        } else if (header.version !== SESSION_LOG_VERSION) {
          // A newer DSH may use a format this build never saw. Report it and
          // leave the file alone: repairing it with v4 rules could corrupt a
          // healthy conversation.
          row.state = 'unsupported';
          row.detail = `日志格式 v${String(header.version)}，本版只处理 v${SESSION_LOG_VERSION}`
            + '（这套格式是逆向实现的，DSH 改版后需要升级插件；不会改写未识别的格式）';
        } else if (badIndex >= 0) {
          row.state = 'gap';
          row.detail = `第 ${badIndex + 1} 个事件的 seq=${String(events[badIndex]?.seq)}（应为 ${badIndex}），共 ${events.length} 个事件`;
          if (repairLogs && apply) {
            if (protectedSession(row.id)) {
              actions.push({
                kind: 'skip',
                id: row.id,
                detail: '当前对话或仍在运行的对话，跳过写回（只做预演/报告）',
              });
            } else {
              const report = await repairSessionLog(entry.file, {
                strategy: 'auto',
                apply: true,
                allowLocalValidatorWrite: options.allowLocalValidatorWrite === true,
              });
              actions.push({
                kind: 'truncate',
                id: row.id,
                detail: report.ok === false
                  ? `未能修复：${report.error ?? '未知原因'}`
                  : `截断到断点，事件 ${events.length} → ${report.after?.events ?? '?'}${report.backupPath ? `，备份 ${path.basename(report.backupPath)}` : ''}`,
              });
              if (report.ok !== false) {
                // The report is written after the repair ran: keep the row out of
                // the "still broken" bucket and say so explicitly, otherwise the
                // preview line and the summary counts read as if nothing happened.
                row.repaired = true;
                row.state = 'ok';
                row.detail = `已修复：截断到断点，事件 ${events.length} → ${report.after?.events ?? '?'}`
                  + (report.backupPath ? `，备份 ${path.basename(report.backupPath)}` : '');
              }
            }
          }
        } else {
          // A seq-continuous log can still be refused by the reader: every
          // message must carry its identity (`id`), and a missing one makes the
          // whole conversation unloadable even though the sequence is intact.
          const shapes = validateMessageShapes(events);
          if (!shapes.ok) {
            row.state = 'invalid';
            row.detail = `${shapes.error}；可用 aim_repair action=repair 补齐消息身份（事件不会丢）`;
            if (repairLogs && apply) {
              if (protectedSession(row.id)) {
                actions.push({
                  kind: 'skip',
                  id: row.id,
                  detail: '当前对话或仍在运行的对话，跳过写回（只做预演/报告）',
                });
              } else {
              const report = await repairSessionLog(entry.file, {
                strategy: 'identity',
                apply: true,
                allowLocalValidatorWrite: options.allowLocalValidatorWrite === true,
              });
              actions.push({
                kind: 'identity',
                id: row.id,
                detail: report.ok === false
                  ? `未能修复：${report.error ?? '未知原因'}`
                  : `补齐 ${report.salvaged ?? '?'} 条消息的身份，事件保留 ${report.after?.events ?? '?'} 个`
                    + (report.backupPath ? `，备份 ${path.basename(report.backupPath)}` : ''),
              });
              // The row describes the state after the run, like the truncate
              // branch above: a successful in-place repair is no longer a
              // pending defect.
              if (report.ok === false) {
                // Keep the original detail: the failure is already in actions.
              } else if (report.repaired === false) {
                row.repaired = true;
                row.state = 'ok';
                row.detail = '已修复：日志当前已无需补齐（可能已被其他进程修好）';
              } else {
                row.repaired = true;
                row.state = 'ok';
                row.detail = `已修复：为 ${report.salvaged ?? '?'} 条消息补上身份，事件保留 ${report.after?.events ?? '?'} 个`
                  + (report.backupPath ? `，备份 ${path.basename(report.backupPath)}` : '');
              }
            }
          }
          } else {
            const verdict = await validateSessionArtifact(header, events, validator);
            if (!verdict.ok) {
              row.state = 'invalid';
              row.detail = `${verdict.error}；可用 aim_repair action=repair 预演修复方案`;
            } else if (hasTurn && lastType !== 'turn/end' && lastType !== 'session/end-seed') {
            row.state = 'open';
            row.detail = `最后一个事件是 ${lastType === '' ? '空' : lastType}（seq=${String(lastSeq)}），回合没有收尾`;
            } else {
              row.state = 'ok';
            }
          }
        }
        if (projection !== null && projection.seq > lastSeq && row.state !== 'unsupported') {
          row.detail = [row.detail, `投影 seq=${String(projection.seq)} 比日志末尾 ${String(lastSeq)} 新`]
            .filter((part) => part !== '').join('；');
        }
      } catch (error) {
        row.state = 'unreadable';
        row.detail = String(errorMessage(error));
      }
    }

    if (row.state === 'missing' && ghosts !== 'keep' && apply) {
      const keepGhost = ghosts === 'auto' ? remembered !== null : ghosts === 'placeholder';
      if (!keepGhost) {
        pruneFrom.push(id);
      } else {
        const target = path.join(
          paths.sessionsDir,
          encodeWorkspace(row.workspace === '' ? (indexed?.workspace ?? process.cwd()) : row.workspace),
          dirName(id),
          DOCTOR_LOG_NAME,
        );
        const written = writeAtomicIfAbsent(target, placeholderArtifact({
          id,
          createdAt: projection?.createdAt ?? null,
          cwd: row.workspace,
        }));
        if (!written) {
          actions.push({ kind: 'skip', id: row.id, detail: '已有日志，未覆盖' });
        } else {
          actions.push({
            kind: 'placeholder',
            id: row.id,
            detail: `日志已丢失，内容无法恢复；写入 ${formatBytes(fs.statSync(target).size)} 的占位日志只是让对话能打开（空对话）`
              + (remembered === null ? '' : `；插件记忆里仍有第 ${remembered.lastTurn} 轮之前的存档`),
          });
        }
      }
    }

    const stale = projection !== null
      && entry !== null
      && row.state !== 'active'
      && row.state !== 'unreadable'
      && projection.seq > row.maxSeq;
    if (stale && cacheMode === 'clear') staleCaches += 1;
    if (stale && cacheMode === 'clear' && apply) {
      try {
        const moved = moveAside(projection.file);
        actions.push({ kind: 'cache', id: row.id, detail: `投影缓存改名为 ${path.basename(moved)}` });
      } catch (error) {
        warnings.push(`${row.id}: 无法移动投影缓存：${String(errorMessage(error))}`);
      }
    }

    rows.push(row);
  }

  if (pruneFrom.length > 0 && apply) {
    /** @type {string[]} */
    let filePrune = pruneFrom.slice();
    if (liveRegistry) {
      /** @type {string[]} */
      const handled = [];
      /** @type {string[]} */
      const unresolved = [];
      for (const id of pruneFrom) {
        try {
          const workspace = typeof liveRegistry.resolveBySession === 'function'
            ? liveRegistry.resolveBySession(id)
            : undefined;
          if (workspace && typeof workspace.detachSession === 'function') {
            await workspace.detachSession(id);
            handled.push(id);
          } else {
            unresolved.push(id);
          }
        } catch (error) {
          unresolved.push(id);
          warnings.push(`无法通过 DSH 工作区移除缺日志会话 ${id}：${String(errorMessage(error))}`);
        }
      }
      if (handled.length > 0) {
        actions.push({
          kind: 'prune',
          id: `${String(handled.length)} 个`,
          detail: '通过 DSH workspaceRegistry 服务移除缺日志的会话（兼容 JSON / SQLite 等存储后端）',
        });
      }
      filePrune = unresolved;
    }
    if (filePrune.length > 0) {
    // Re-read immediately before rewriting. Using the snapshot from the start
    // of the scan would drop every session DSH added while the doctor read
    // logs; the removed ids are applied to the current file instead.
    const liveIndex = readWorkspaceIndex(paths.workspaceFile);
    const doc = liveIndex.doc;
    if (doc === null) {
      warnings.push(liveRegistry
        ? 'DSH 工作区由 workspaceRegistry 服务管理，未能通过服务移除剩余缺日志会话，也未改写 workspace.json'
        : 'workspace.json 在扫描后变得不可读，未改写索引；请重新运行体检');
    } else {
      const removed = new Set(filePrune);
      let touched = false;
      /** @type {Record<string, any>} */
      const removedWorkspaces = {};
      /** @type {Record<string, {sessionIds?: any[]}>|undefined} */
      const tables = doc?.tables?.workspaces;
      if (tables !== null && typeof tables === 'object') {
        for (const [workspaceKey, workspace] of Object.entries(tables)) {
          if (!Array.isArray(workspace?.sessionIds)) continue;
          const dropped = workspace.sessionIds.filter((id) => removed.has(bare(id)));
          if (dropped.length === 0) continue;
          removedWorkspaces[workspaceKey] = dropped.map((id) => bare(id));
          workspace.sessionIds = workspace.sessionIds.filter((id) => !removed.has(bare(id)));
          touched = true;
        }
      }
      const global = doc?.global;
      /** @type {Record<string, any>} */
      const removedGlobal = {};
      for (const key of ['archivedSessionIds', 'pinnedSessionIds']) {
        if (!Array.isArray(global?.[key])) continue;
        const dropped = global[key].filter((id) => removed.has(bare(id)));
        if (dropped.length === 0) continue;
        removedGlobal[key] = dropped.map((id) => bare(id));
        global[key] = global[key].filter((id) => !removed.has(bare(id)));
        touched = true;
      }
      let removedBackup;
      if (touched) {
        // A mergeable record of exactly what was removed. Restoring this file by
        // overwriting workspace.json would drop every session DSH wrote since
        // the doctor ran; the ids have to be merged back instead.
        removedBackup = path.join(
          path.dirname(paths.workspaceFile),
          `workspace.removed-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
        );
        writeAtomic(removedBackup, Buffer.from(`${JSON.stringify({
          note: 'doctor 从 workspace.json 移除的缺失日志会话。恢复时把这些 id 合并回 workspace.json；'
            + '不要整体覆盖，否则会丢掉 doctor 之后 DSH 新写入的条目。',
          removedAt: new Date().toISOString(),
          workspaces: removedWorkspaces,
          global: removedGlobal,
        }, null, 2)}\n`, 'utf8'));
        const backup = moveAside(paths.workspaceFile);
        // Do not rename over a file DSH may have created in the gap. link()
        // (inside writeAtomicIfAbsent) refuses an existing target; if DSH won
        // the race, keep its file and report that the prune was not applied.
        const wrote = writeAtomicIfAbsent(paths.workspaceFile, Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, 'utf8'));
        if (!wrote) {
          warnings.push('workspace.json 在改名后被 DSH 重新写入；已保留当前文件，未应用本次移除');
        } else {
          actions.push({
            kind: 'prune',
            id: `${String(filePrune.length)} 个`,
            detail: `从 workspace.json 移除缺日志的会话；整体备份 ${path.basename(backup)}，`
              + `可合并恢复的移除清单 ${path.basename(removedBackup)}`,
          });
        }
      }
    }
    }
  }

  rows.sort((left, right) => {
    const bySeverity = SEVERITY.indexOf(left.state) - SEVERITY.indexOf(right.state);
    return bySeverity !== 0 ? bySeverity : left.id.localeCompare(right.id);
  });

  /** @param {string} state */
  const count = (state) => rows.filter((row) => row.state === state).length;
  const missingRows = rows.filter((row) => row.state === 'missing');
  const plan = {
    keep: missingRows.filter((row) => (ghosts === 'auto' ? row.remembered : ghosts === 'placeholder')).length,
    prune: missingRows.filter((row) => ghosts === 'prune' || (ghosts === 'auto' && !row.remembered)).length,
    coverage: rows.filter((row) => row.coverageGap > 0).length,
    cache: staleCaches,
  };
  return {
    paths,
    apply,
    ghosts,
    cache: cacheMode,
    repairLogs,
    scannedAt: new Date().toISOString(),
    counts: {
      sessions: rows.length,
      ok: count('ok'),
      gap: count('gap'),
      invalid: count('invalid'),
      unsupported: count('unsupported'),
      open: count('open'),
      missing: count('missing'),
      unreadable: count('unreadable'),
      projections: projections.size,
      withMemory: rows.filter((row) => row.remembered).length,
    },
    plan,
    rows,
    actions,
    warnings,
  };
}

/**
 * Render a doctor run as the compact text a tool result (or the panel) shows.
 *
 * @param {Awaited<ReturnType<typeof doctorSessions>>} report
 * @param {{limit?: number, [key: string]: any}} [options]
 */
export function formatDoctorReport(report, options = /** @type {any} */ ({})) {
  const limit = typeof options.limit === 'number' && Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 40;
  const counts = report.counts;
  const lines = [`会话存储体检（DSH_HOME=${report.paths.home}）`];
  lines.push(`会话 ${counts.sessions} 个：正常 ${counts.ok}、序号断层 ${counts.gap}、消息身份缺失 ${counts.invalid}、`
    + `版本不支持 ${counts.unsupported}、回合未收尾 ${counts.open}、缺日志 ${counts.missing}、读不出 ${counts.unreadable}；投影缓存 ${counts.projections} 份；`
    + `插件记忆里有存档 ${counts.withMemory} 个`);
  const notable = report.rows.filter((row) => row.state !== 'ok' || row.repaired || row.coverageGap > 0);
  for (const row of notable.slice(0, limit)) {
    const title = row.title === '' ? '' : `｜「${row.title}」`;
    const events = row.events === null ? '' : `｜${row.events} 个事件/${formatBytes(row.physicalBytes)}`;
    lines.push(`- ${row.repaired ? '已修复' : row.state} ${row.id}${title}${events}｜${row.detail}`);
  }
  if (notable.length > limit) lines.push(`… 另有 ${notable.length - limit} 条同类记录未列出`);
  if (report.warnings.length > 0) {
    lines.push('', '注意事项：');
    for (const warning of report.warnings) lines.push(`- ${warning}`);
  }
  if (report.apply) {
    lines.push('', '已执行：');
    if (report.actions.length === 0) lines.push('- 没有需要写入的修复');
    for (const action of report.actions) lines.push(`- ${action.kind} ${action.id}：${action.detail}`);
    if (report.actions.some((action) => action.kind === 'prune')) {
      lines.push('- 注意：移除的索引条目不能靠整体覆盖 workspace 备份来恢复（会丢掉 doctor 之后的新条目）；'
        + '要用 workspace.removed-*.json 里的 id 合并回去。');
    }
  } else {
    const steps = [];
    if (counts.gap > 0 && report.repairLogs) steps.push(`截断 ${counts.gap} 份断档日志（repairLogs=true）`);
    if (counts.invalid > 0 && report.repairLogs) {
      steps.push(`为 ${counts.invalid} 份「消息缺身份」的日志补 id/role（repairLogs=true，事件不会丢）`);
    }
    if (counts.unsupported > 0) {
      steps.push(`升级插件：${counts.unsupported} 份日志的格式版本本版不认识（只处理 v${SESSION_LOG_VERSION}，不改写）`);
    }
    if (report.plan.keep > 0) {
      steps.push(`为 ${report.plan.keep} 个「缺日志但插件记忆里有存档」的会话写占位日志（日志内容已丢失、无法恢复，只是让对话能打开）`);
    }
    if (report.plan.prune > 0) {
      steps.push(`从 workspace.json 移除 ${report.plan.prune} 个「既没日志、插件记忆里也没存档」的条目`);
    }
    if (report.cache === 'clear' && report.plan.cache > 0) {
      steps.push(`把 ${report.plan.cache} 份比日志新的投影缓存改名归档`);
    }
    lines.push('', '预演：未写入任何文件。apply=true 时的计划：');
    if (steps.length === 0) lines.push('- 无需修复');
    for (const step of steps) lines.push(`- ${step}`);
    if (counts.gap > 0 && !report.repairLogs) {
      lines.push('- 序号断层需要显式传 repairLogs=true（先确认那份会话没有在别的标签页运行）');
    }
    if (counts.invalid > 0 && !report.repairLogs) {
      lines.push('- 消息身份缺失也需要 repairLogs=true；也可以直接 aim_repair action=repair session=<id>');
    }
    if (counts.unsupported > 0) {
      lines.push('- 版本不支持的日志需要升级插件后才能处理；工具不会用旧规则改写它们的任何字节');
    }
    if (report.plan.coverage > 0) {
      lines.push(`- ${report.plan.coverage} 条会话的日志比插件存档少：那些轮次只在记忆存档里，`
        + '需要时用 aim_context restore 调回（日志本身补不回来）');
    }
  }
  return lines.join('\n');
}
