// @ts-check
import { errorMessage, errorCode } from './errors.js';
import { dshHome } from './fs-primitives.js';
import { hash40 } from './ids.js';
import { withFileLock } from './file-locks.js';
import { refreshLiveStores } from './store-core.js';
/**
 * Git-based project sync over an existing SSH/HTTP remote.
 *
 * The plugin deliberately does not host a Git daemon. The "host" is the device
 * that owns/points at the remote (for example an SSH bare repository); peers use
 * the same remote. This keeps authentication and network exposure in Git/SSH,
 * where operators already know how to manage them.
 *
 * Network settings are device-local (`.sync/config.json`) and are excluded from
 * the sync repository. Nothing runs unless `enabled` is explicitly set.
 */

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { URL } from 'node:url';
import { isSessionKey, sessionCreationGate } from './scopes.js';

export const SYNC_PATHS = Object.freeze([
  'knowledge',
  'user',
  'archive',
  'decisions',
  'snapshots',
  'staging',
  'contexts',
  'sessions',
]);

export const SYNC_DEFAULTS = Object.freeze({
  enabled: false,
  auto: false,
  autoIntervalMinutes: 15,
  role: 'peer',
  remote: '',
  group: '',
  paths: ['knowledge', 'archive', 'decisions', 'snapshots'],
});

const SYNC_DIR = '.sync';
const CONFIG_FILE = 'config.json';
const GIT_TIMEOUT_MS = 30000;
// Fetch/push/ls-remote travel over SSH/HTTP and may legitimately take minutes
// on a large repository or a slow VPN/NAS link. Local Git plumbing stays on the
// shorter timeout.
const GIT_NETWORK_TIMEOUT_MS = 180000;
const GIT_OUTPUT_LIMIT = 8 * 1024 * 1024;
/** Every sync repository uses this branch, regardless of Git's default. */
export const SYNC_BRANCH = 'main';

/**
 * @param {string} root
 * @param {string[]} args
 * @param {any} [options]
 * @returns {Promise<{ok: boolean, code: number, stdout: string, stderr: string}>}
 */
function runGit(root, args, options = /** @type {any} */ ({})) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('git', args, {
        cwd: root,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        // POSIX: become a process-group leader so a timeout can also stop the
        // ssh subprocess git starts. Windows uses taskkill /T below.
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      resolve({ ok: false, code: -1, stdout: '', stderr: String(errorMessage(error)) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    /** @param {any} proc */
    const killTree = (proc) => {
      try {
        if (process.platform === 'win32') {
          const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
          killer.on('error', () => { /* best effort */ });
        } else {
          try { process.kill(-proc.pid, 'SIGTERM'); } catch { /* no group */ }
          try { proc.kill('SIGKILL'); } catch { /* already gone */ }
        }
      } catch { /* best effort */ }
    };
    const finish = (/** @type {boolean} */ ok, /** @type {number} */ code, /** @type {string} */ suffix = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, code, stdout, stderr: `${stderr}${suffix}`.trim() });
    };
    const append = (/** @type {'stdout'|'stderr'} */ stream, /** @type {string} */ text) => {
      if (settled) return;
      if (stdout.length + stderr.length + text.length > GIT_OUTPUT_LIMIT) {
        killTree(child);
        finish(false, -1, `\nGit 输出超过上限（${GIT_OUTPUT_LIMIT} 字节）`);
        return;
      }
      if (stream === 'stdout') stdout += text;
      else stderr += text;
    };
    const timer = setTimeout(() => {
      if (settled) return;
      killTree(child);
      finish(false, -1, `\n操作超时（${GIT_TIMEOUT_MS}ms）`);
    }, options.timeoutMs ?? GIT_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => append('stdout', chunk.toString()));
    child.stderr.on('data', (chunk) => append('stderr', chunk.toString()));
    child.on('error', (error) => {
      finish(false, -1, errorCode(error) === 'ENOENT'
        ? (fs.existsSync(root) ? '找不到 git 命令：请先安装 Git，并加入 PATH' : '记忆根目录不存在')
        : String(errorMessage(error)));
    });
    child.on('close', (code) => finish(code === 0, code ?? -1));
  });
}

/**
 * Run one Git command that talks to the configured remote.
 * @param {string} root
 * @param {string[]} args
 * @param {any} [options]
 * @returns {Promise<{ok: boolean, code: number, stdout: string, stderr: string}>}
 */
function runGitNetwork(root, args, options = /** @type {any} */ ({})) {
  return runGit(root, args, {
    ...options,
    timeoutMs: options.timeoutMs ?? GIT_NETWORK_TIMEOUT_MS,
  });
}

/**
 * @param {any} value
 * @returns {string[]}
 */
function normalizePaths(value) {
  const list = Array.isArray(value) ? value : [];
  const picked = list.filter((item) => SYNC_PATHS.includes(item));
  return [...new Set(picked)];
}

/** @param {string} root
 * @returns {string} */
function syncRootKey(root) {
  let canonical = path.resolve(root);
  try {
    canonical = fs.realpathSync.native(canonical);
  } catch { /* not created yet */ }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

/** @param {string} root
 * @returns {string} */
export function syncConfigPath(root) {
  // Network settings are device-local, not repository content. Keeping them
  // under DSH_HOME means a peer cannot turn a fetched commit into a new remote
  // by shipping `.sync/config.json`; that file is never read for trust.
  return path.join(dshHome(), 'ai-for-memory', 'sync', `${hash40(syncRootKey(root))}.json`);
}

/**
 * Pre-canonicalization config path, kept so an existing device-local setting
 * is not lost when the same directory is first opened through a different
 * case, junction or symlink.
 * @param {string} root
 * @returns {string}
 */
function legacyDeviceConfigPath(root) {
  return path.join(dshHome(), 'ai-for-memory', 'sync', `${hash40(path.resolve(root))}.json`);
}

/** Legacy in-repo location, read only before the root becomes a Git repo.
 * @param {string} root
 * @returns {string} */
function legacySyncConfigPath(root) {
  return path.join(path.resolve(root), SYNC_DIR, CONFIG_FILE);
}

/**
 * Read a JSON object from a config path.
 * @param {string} file
 * @returns {any}
 */
function readConfigFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return /** @type {any} */ ({});
  }
}

/**
 * Whether the legacy in-repo config is local state rather than content fetched
 * from a peer. A parent worktree counts too: the memory root may have no `.git`
 * of its own but still be inside the project repository.
 *
 * @param {string} root
 * @returns {boolean}
 */
function legacyConfigIsLocal(root) {
  try {
    execFileSync('git', ['-C', path.resolve(root), 'rev-parse', '--is-inside-work-tree'], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch {
    // No repository at all: a legacy file can only be local. If a `.git`
    // exists but is not a usable repository, fail closed instead of trusting
    // content a broken/remote checkout left behind.
    return !fs.existsSync(path.join(path.resolve(root), '.git'));
  }
  try {
    const listed = execFileSync('git', ['-C', path.resolve(root), 'ls-files', '--error-unmatch', '.sync/config.json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    return listed.trim() === '';
  } catch {
    // In a repository but not tracked: local legacy settings are safe.
    return true;
  }
}

/**
 * @param {string} root
 * @returns {any}
 */
export function readSyncConfig(root) {
  const file = syncConfigPath(root);
  let data = readConfigFile(file);
  let migrationHint = '';
  if (Object.keys(data).length === 0) {
    const legacyDevice = legacyDeviceConfigPath(root);
    if (legacyDevice !== file && fs.existsSync(legacyDevice)) {
      data = readConfigFile(legacyDevice);
      if (Object.keys(data).length > 0) {
        migrationHint = '检测到旧路径下的网络同步配置；已读取，保存一次即可迁移到当前路径。';
      }
    }
  }
  const legacy = legacySyncConfigPath(root);
  if (Object.keys(data).length === 0 && fs.existsSync(legacy)) {
    if (legacyConfigIsLocal(root)) {
      // One-time import for pre-0.6.3 local setups (including a memory root
      // nested inside a parent worktree). Once tracked by any repository, the
      // file may have arrived through a fetch and is not trusted.
      data = readConfigFile(legacy);
      migrationHint = '检测到旧版 .sync/config.json；已按本地配置读取，请打开同步设置保存一次以迁移到设备本地配置。';
    } else {
      migrationHint = '检测到被 Git 跟踪的 .sync/config.json；已忽略该远端可控配置，请重新保存同步设置。';
    }
  }
  return {
    enabled: data.enabled === true,
    auto: data.auto === true,
    autoIntervalMinutes: Number.isInteger(data.autoIntervalMinutes)
      && data.autoIntervalMinutes >= 1 && data.autoIntervalMinutes <= 1440
      ? data.autoIntervalMinutes : SYNC_DEFAULTS.autoIntervalMinutes,
    autoLastAt: typeof data.autoLastAt === 'string' ? data.autoLastAt : '',
    autoLastOk: data.autoLastOk === true ? true : data.autoLastOk === false ? false : null,
    autoLastStage: typeof data.autoLastStage === 'string' ? data.autoLastStage : '',
    autoLastError: typeof data.autoLastError === 'string' ? data.autoLastError.slice(0, 500) : '',
    role: data.role === 'host' ? 'host' : 'peer',
    remote: typeof data.remote === 'string' ? data.remote.trim() : '',
    group: typeof data.group === 'string' ? data.group.trim().slice(0, 120) : '',
    paths: Array.isArray(data.paths) ? normalizePaths(data.paths) : [...SYNC_DEFAULTS.paths],
    migrationHint,
  };
}

/**
 * @param {string} root
 * @param {any} [patch]
 * @returns {any}
 */
export function writeSyncConfig(root, patch = {}) {
  const current = readSyncConfig(root);
  const next = {
    enabled: patch.enabled === undefined ? current.enabled : patch.enabled === true,
    auto: patch.auto === undefined ? current.auto : patch.auto === true,
    autoIntervalMinutes: patch.autoIntervalMinutes === undefined
      ? current.autoIntervalMinutes
      : Math.max(1, Math.min(1440, Math.floor(Number(patch.autoIntervalMinutes)) || 15)),
    autoLastAt: patch.autoLastAt === undefined ? current.autoLastAt : String(patch.autoLastAt ?? ''),
    autoLastOk: patch.autoLastOk === undefined
      ? current.autoLastOk
      : (patch.autoLastOk === true ? true : patch.autoLastOk === false ? false : null),
    autoLastStage: patch.autoLastStage === undefined ? current.autoLastStage : String(patch.autoLastStage ?? ''),
    autoLastError: patch.autoLastError === undefined
      ? current.autoLastError : String(patch.autoLastError ?? '').slice(0, 500),
    role: patch.role === 'host' ? 'host' : (patch.role === 'peer' ? 'peer' : current.role),
    remote: patch.remote === undefined ? current.remote : String(patch.remote).trim(),
    group: patch.group === undefined ? current.group : String(patch.group).trim().slice(0, 120),
    paths: patch.paths === undefined ? current.paths : normalizePaths(patch.paths),
  };
  fs.mkdirSync(path.dirname(syncConfigPath(root)), { recursive: true, mode: 0o700 });
  // Keep the local marker directory for compatibility; the config itself is
  // device-local, so this directory is not a trust source.
  fs.mkdirSync(path.join(path.resolve(root), SYNC_DIR), { recursive: true, mode: 0o700 });
  const file = syncConfigPath(root);
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch { /* best effort */ }
    throw error;
  }
  return next;
}

/**
 * Git exclude rules: only the selected top-level layers are shareable.
 * @param {string[]} paths
 * @returns {string}
 */
function excludeRules(paths) {
  const rules = [
    '# AI for Memory sync: generated by the plugin; do not commit this file.',
    '*',
    '!.gitattributes',
    '!.gitignore',
    '!/.sync/',
  ];
  for (const top of paths) {
    rules.push(`!${top}/`);
    rules.push(`!${top}/**`);
  }
  rules.push('**/_usage.json');
  rules.push('**/rag/');
  rules.push('**/knowledge.sqlite');
  rules.push('**/knowledge.sqlite-*');
  rules.push('**/.generation');
  rules.push('**/.index-log');
  rules.push('**/.index-snapshot');
  rules.push('**/*.lock');
  rules.push('**/*.lock/');
  rules.push('**/*.tmp');
  rules.push('**/*.tmp-*');
  rules.push('**/compaction_status.json');
  // Per-device task continuation state: syncing it would let another device's
  // task anchor/progress overwrite the live conversation's state.
  rules.push('**/task-state.json');
  rules.push('**/prefix-note.json');
  rules.push('**/work-state.json');
  rules.push('exports/');
  rules.push('.sync/');
  return rules.join('\n') + '\n';
}

/**
 * @param {string} left
 * @param {string} right
 * @returns {boolean}
 */
function sameRoot(left, right) {
  /** @type {(value: string) => string} */
  const canonical = (value) => {
    try {
      return fs.realpathSync.native(value);
    } catch {
      return path.resolve(value);
    }
  };
  const a = canonical(left);
  const b = canonical(right);
  if (a === b) return true;
  return process.platform === 'win32' && a.toLowerCase() === b.toLowerCase();
}

const EXCLUDE_BEGIN = '# >>> AI for Memory sync >>>';
const EXCLUDE_END = '# <<< AI for Memory sync <<<';

/** Keep user-owned exclude rules; replace only our marked block.
 * @param {string} file
 * @param {string[]} paths */
function writeSyncExclude(file, paths) {
  let current;
  try {
    current = fs.readFileSync(file, 'utf8');
  } catch {
    current = '';
  }
  const start = current.indexOf(EXCLUDE_BEGIN);
  const end = start >= 0 ? current.indexOf(EXCLUDE_END, start) : -1;
  if (start >= 0 && end >= start) {
    current = current.slice(0, start) + current.slice(end + EXCLUDE_END.length);
  }
  const prefix = current.trim() === '' ? '' : `${current.trimEnd()}\n\n`;
  const block = `${EXCLUDE_BEGIN}\n${excludeRules(paths)}${EXCLUDE_END}\n`;
  fs.writeFileSync(file, `${prefix}${block}`, 'utf8');
}

/** Ignore a nested memory repository in the parent project, without touching
 * the tracked `.gitignore`. This keeps `git add .` in the project from recording
 * the memory directory as an embedded git repository.
 * @param {string} parentTop
 * @param {string} memoryRoot */
async function ignoreNestedRepo(parentTop, memoryRoot) {
  /** @type {(value: string) => string} */
  const canonical = (value) => {
    try { return fs.realpathSync.native(value); } catch { return path.resolve(value); }
  };
  const parent = canonical(parentTop);
  const memory = canonical(memoryRoot);
  const rel = path.relative(parent, memory).split(path.sep).join('/');
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return;
  const gitPath = await runGit(parentTop, ['rev-parse', '--git-path', 'info/exclude']);
  if (!gitPath.ok) return;
  const file = path.resolve(parentTop, gitPath.stdout.trim());
  let current;
  try {
    current = fs.readFileSync(file, 'utf8');
  } catch {
    current = '';
  }
  const entry = `/${rel}/`;
  if (current.split(/\r?\n/).some((line) => line.trim() === entry)) return;
  const prefix = current.trim() === '' ? '' : `${current.trimEnd()}\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${prefix}${entry}\n`, 'utf8');
}

/** Human-readable remote branch list for an error message.
 * @param {string[]} names
 * @returns {string} */
function branchList(names) {
  return names.length > 0 ? names.join(', ') : '（没有分支）';
}

/** Branches currently present on origin, using the already-fetched refs.
 * @param {string} root
 * @returns {Promise<string[]>} */
async function fetchedRemoteBranches(root) {
  const refs = await runGit(root, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin']);
  if (!refs.ok) return [];
  return refs.stdout.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && line !== 'origin' && line !== 'origin/HEAD')
    .map((line) => line.replace(/^origin\//, ''));
}

/** Branches currently on origin, live. Used when a push fails before refs exist.
 * @param {string} root
 * @returns {Promise<string[]>} */
async function liveRemoteBranches(root) {
  const refs = await runGitNetwork(root, ['ls-remote', '--heads', 'origin']);
  if (!refs.ok) return [];
  return refs.stdout.split(/\r?\n/)
    .map((line) => line.split(/\s+/)[1] ?? '')
    .filter((ref) => ref.startsWith('refs/heads/'))
    .map((ref) => ref.slice('refs/heads/'.length));
}

/** The branch this sync repository must use, or a clear migration instruction.
 * @param {string} root */
async function syncBranch(root) {
  const current = await runGit(root, ['branch', '--show-current']);
  if (!current.ok) return { ok: false, error: current.stderr || '无法读取当前分支' };
  const branch = current.stdout.trim();
  if (branch === SYNC_BRANCH) return { ok: true, branch };
  return {
    ok: false,
    error: `同步仓库当前分支是 ${branch || '（detached HEAD）'}，同步统一使用 ${SYNC_BRANCH}。`
      + `请先执行 git branch -m ${SYNC_BRANCH}，再重新推送/拉取；不要在另一台机器上继续使用 ${branch}。`,
  };
}

/** @param {string} root
 * @returns {Promise<string>} */
async function firstCommitSubject(root) {
  const rootCommit = await runGit(root, ['rev-list', '--max-parents=0', 'HEAD']);
  const sha = rootCommit.ok ? rootCommit.stdout.trim().split(/\s+/)[0] : '';
  if (sha === '') return '';
  const subject = await runGit(root, ['show', '-s', '--format=%s', sha]);
  return subject.ok ? subject.stdout.trim() : '';
}

/** @param {string} root
 * @returns {string} */
function ownedMarkerPath(root) {
  return path.join(root, SYNC_DIR, 'owned');
}

/** @param {string} root
 * @returns {void} */
function writeOwnedMarker(root) {
  const file = ownedMarkerPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify({
    version: 1,
    owner: 'ai-for-memory',
    createdAt: new Date().toISOString(),
  }, null, 2)}\n`, 'utf8');
}

/**
 * @param {string} root
 * @param {any} config
 * @returns {Promise<any>}
 */
async function ensureRepo(root, config) {
  fs.mkdirSync(root, { recursive: true });
  const excludeFile = path.join(root, '.git', 'info', 'exclude');
  // `rev-parse --is-inside-work-tree` is true inside the user's project repo
  // too. Avoid ever adopting a user project's top-level repository: a memory
  // root that is itself an existing repo must carry our ownership marker (or
  // be an old AI for Memory repo whose first commit is ours).
  const top = await runGit(root, ['rev-parse', '--show-toplevel']);
  const topIsRoot = top.ok && sameRoot(top.stdout.trim(), root);
  let owned;
  let markerExists = false;
  if (topIsRoot) {
    markerExists = fs.existsSync(ownedMarkerPath(root));
    owned = markerExists;
    if (markerExists) {
      // The ownership marker is local state too. A peer that commits it must
      // not be able to make us adopt (and rewrite) an existing project repo.
      const trackedMarker = await runGit(root, ['ls-files', '--error-unmatch', '.sync/owned']);
      if (trackedMarker.ok) {
        return {
          ok: false,
          error: '拒绝接管：.sync/owned 来自 Git 提交，而不是本机初始化标记。请在本地重新初始化同步。',
        };
      }
    }
    if (!owned) {
      const firstSubject = await firstCommitSubject(root);
      owned = /^AI for Memory sync\b/.test(firstSubject);
    }
    if (!owned) {
      return {
        ok: false,
        error: `记忆根 ${root} 本身已是一个 Git 仓库，但没有 AI for Memory 的 .sync/owned 标记；`
          + '拒绝接管，以免改写用户项目历史。请把记忆根移到独立目录，不要指向已有项目的仓库顶层。',
      };
    }
  }
  for (const dir of [root, path.join(root, SYNC_DIR)]) fs.mkdirSync(dir, { recursive: true });
  if (!topIsRoot) {
    if (top.ok && top.stdout.trim() !== '') {
      await ignoreNestedRepo(top.stdout.trim(), root);
    }
    const init = await runGit(root, ['init']);
    if (!init.ok) return { ok: false, error: init.stderr || 'git init 失败' };
  }
  if (!markerExists) {
    try {
      writeOwnedMarker(root);
    } catch (error) {
      return { ok: false, error: `无法写入 .sync/owned 标记：${String(errorMessage(error))}` };
    }
  }
  // Never inherit `init.defaultBranch`: a peer whose Git default is `master`
  // would push a second branch while both sides report success. Pin the
  // dedicated memory repository to one branch before the first commit.
  const hasHead = await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!hasHead.ok) {
    const pinned = await runGit(root, ['symbolic-ref', 'HEAD', `refs/heads/${SYNC_BRANCH}`]);
    if (!pinned.ok) return { ok: false, error: pinned.stderr || `无法把同步分支设为 ${SYNC_BRANCH}` };
  } else {
    const branch = await syncBranch(root);
    if (!branch.ok) return branch;
  }
  const excludeDir = path.dirname(excludeFile);
  try {
    fs.mkdirSync(excludeDir, { recursive: true });
    writeSyncExclude(excludeFile, config.paths);
  } catch (error) {
    return { ok: false, error: `无法写入 Git exclude：${String(errorMessage(error))}` };
  }
  // Do not overwrite an identity the user already configured for this repo.
  const name = await runGit(root, ['config', '--get', 'user.name']);
  if (!name.ok || name.stdout.trim() === '') {
    await runGit(root, ['config', 'user.name', 'AI for Memory']);
  }
  const email = await runGit(root, ['config', '--get', 'user.email']);
  if (!email.ok || email.stdout.trim() === '') {
    await runGit(root, ['config', 'user.email', 'ai-for-memory@localhost']);
  }
  if (config.remote !== '') {
    if (!isTrustedRemote(config.remote)) {
      return { ok: false, error: `拒绝不安全的 remote 地址：${config.remote}。只接受 ssh/https/http/git 网络地址或本机绝对路径，不接受 ext::、file: 或以 - 开头的值。` };
    }
    const current = await runGit(root, ['remote', 'get-url', 'origin']);
    if (!current.ok || current.stdout.trim() !== config.remote) {
      const set = current.ok
        ? await runGit(root, ['remote', 'set-url', 'origin', config.remote])
        : await runGit(root, ['remote', 'add', 'origin', config.remote]);
      if (!set.ok) return { ok: false, error: set.stderr || '设置 git remote 失败' };
    }
  }
  return { ok: true };
}

/** @param {string} remote
 * @returns {boolean} */
function isTrustedRemote(remote) {
  const text = String(remote ?? '').trim();
  if (text === '' || text.startsWith('-') || /^[a-z][a-z0-9+.-]*::/i.test(text)) return false;
  // Tests and self-hosted bare repositories use an absolute local path. It
  // cannot trigger Git's remote-helper protocol; paths outside the memory root
  // are still allowed by design for a local bare repo.
  if (path.isAbsolute(text)) return true;
  return parseGitRemote(text) !== null;
}

/** @param {any} config
 * @returns {string} */
function requireEnabled(config) {
  if (config.enabled !== true) return '网络同步未启用：先在面板打开并保存同步设置。';
  if (config.remote === '') return '没有配置主机 remote：请填写 SSH/HTTP Git 地址。';
  if (!isTrustedRemote(config.remote)) {
    return `拒绝不安全的 remote 地址：${config.remote}。只接受 ssh/https/http/git 网络地址或本机绝对路径，不接受 ext::、file: 或以 - 开头的值。`;
  }
  return '';
}

/** Current repository + remote state, without modifying anything.
 * @param {string} root */
export async function syncStatus(root) {
  const config = readSyncConfig(root);
  const version = await runGit(root, ['--version']);
  const base = {
    config,
    gitAvailable: version.ok,
    gitVersion: version.ok ? version.stdout.trim() : '',
    initialized: false,
    remote: config.remote,
    branch: '',
    upstream: '',
    dirty: 0,
    staged: 0,
    ahead: 0,
    behind: 0,
    lastCommit: /** @type {any} */ (null),
    error: '',
  };
  if (!version.ok) return { ...base, error: 'Git 不可用' };
  const top = await runGit(root, ['rev-parse', '--show-toplevel']);
  if (!top.ok || !sameRoot(top.stdout.trim(), root)) return base;
  const status = await runGit(root, ['status', '--porcelain=v1']);
  const branch = await runGit(root, ['branch', '--show-current']);
  const upstream = await runGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  const upstreamName = upstream.ok ? upstream.stdout.trim() : '';
  let ahead = 0;
  let behind = 0;
  if (upstreamName !== '') {
    const counts = await runGit(root, ['rev-list', '--count', '--left-right', `HEAD...${upstreamName}`]);
    if (counts.ok) {
      const [left, right] = counts.stdout.trim().split(/\s+/).map((value) => Number(value) || 0);
      ahead = left ?? 0;
      behind = right ?? 0;
    }
  }
  const log = await runGit(root, ['log', '-1', '--format=%h%x00%s%x00%an%x00%cI']);
  const remote = await runGit(root, ['remote', 'get-url', 'origin']);
  const dirty = status.ok
    ? status.stdout.split(/\r?\n/).filter((line) => line.trim() !== '').length
    : 0;
  const staged = status.ok
    ? status.stdout.split(/\r?\n/).filter((line) => /^[MADRC]/.test(line)).length
    : 0;
  let lastCommit = null;
  if (log.ok && log.stdout.trim() !== '') {
    const [hash, subject, author, at] = log.stdout.trim().split('\0');
    lastCommit = { hash, subject, author, at };
  }
  return {
    ...base,
    initialized: true,
    branch: branch.ok ? branch.stdout.trim() : '',
    upstream: upstreamName,
    dirty,
    staged,
    ahead,
    behind,
    lastCommit,
    remote: remote.ok ? remote.stdout.trim() : config.remote,
    error: '',
  };
}

/** @param {string} root */
function syncOperationKey(root) {
  const key = syncRootKey(root);
  return {
    key,
    lockTarget: path.join(dshHome(), 'ai-for-memory', 'sync', `${hash40(key)}.operation`),
  };
}

/** In-process FIFO plus a cross-process lock for one sync repository. */
/** @type {Map<string, Promise<void>>} */
const syncOperationQueues = new Map();
/** @param {string} root @param {() => Promise<any>} task */
async function withSyncOperation(root, task) {
  const { key, lockTarget } = syncOperationKey(root);
  const previous = syncOperationQueues.get(key) ?? Promise.resolve();
  /** @type {(() => void) | undefined} */
  let releaseQueue;
  /** @type {Promise<void>} */
  const gate = new Promise((resolve) => { releaseQueue = () => resolve(undefined); });
  const tail = previous.catch(() => {}).then(() => gate);
  syncOperationQueues.set(key, tail);
  try {
    await previous.catch(() => {});
    return await withFileLock(lockTarget, task, { timeoutMs: 120000, staleMs: 120000 });
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  } finally {
    if (typeof releaseQueue === 'function') releaseQueue();
    if (syncOperationQueues.get(key) === tail) syncOperationQueues.delete(key);
  }
}

/** @param {string} file */
function isDerivedSyncFile(file) {
  const parts = file.split('/');
  const base = parts[parts.length - 1] ?? '';
  if (['.generation', '.index-log', '.index-snapshot', '.write.lock',
    'knowledge.sqlite', '_usage.json', 'compaction_status.json',
    'task-state.json', 'prefix-note.json', 'work-state.json'].includes(base)) return true;
  if (base.startsWith('knowledge.sqlite-') || base.endsWith('.tmp')
    || base.includes('.tmp-') || base.endsWith('.lock')) return true;
  if (parts.some((part) => part.endsWith('.lock'))) return true;
  return file.startsWith('knowledge/rag/') || file.startsWith('exports/');
}

/** Remove previously tracked generated files from the index; ignore rules alone
 * cannot hide a tracked path. Working copies are left untouched.
 * @param {string} root */
async function removeTrackedDerivedFiles(root) {
  const listed = await runGit(root, ['ls-files', '-z']);
  if (!listed.ok) return { ok: false, error: listed.stderr || 'git ls-files 失败' };
  const files = listed.stdout.split('\0').filter((file) => file !== '' && isDerivedSyncFile(file));
  for (let index = 0; index < files.length; index += 200) {
    const chunk = files.slice(index, index + 200);
    const removed = await runGit(root, ['rm', '-r', '--cached', '--ignore-unmatch', '--', ...chunk]);
    if (!removed.ok) return { ok: false, error: removed.stderr || 'git rm --cached 失败' };
  }
  return { ok: true, removed: files.length };
}

/** Initialize the local repository and write the selected-path excludes.
 * @param {string} root
 * @returns {Promise<any>} */
export async function initSync(root) {
  return withSyncOperation(root, () => initSyncUnlocked(root));
}

/** @param {string} root */
async function initSyncUnlocked(root) {
  const config = readSyncConfig(root);
  const error = requireEnabled(config);
  if (error !== '') return { ok: false, error };
  if (config.paths.length === 0) {
    return { ok: true, initialized: false, stopped: true, message: '已停止同步：没有勾选任何同步层' };
  }
  return ensureRepo(root, config);
}

/** Commit only the selected memory paths, if there is anything to commit.
 * @param {string} root
 * @param {string} [message]
 * @returns {Promise<any>} */
export async function commitSync(root, message = '') {
  return withSyncOperation(root, () => commitSyncUnlocked(root, message));
}

const CONTENT_GATE_LAYERS = Object.freeze(['staging', 'archive', 'knowledge', 'contexts', 'decisions', 'snapshots']);
const CONTENT_LOCK_OPTIONS = Object.freeze({ timeoutMs: 120000, staleMs: 300000 });

/**
 * Lock targets that writers hold while changing selected sync content.
 *
 * A commit reads the working tree while JSONL appends/rewrites may still be in
 * progress. The Git operation lock only serializes Git operations, so a slow
 * staging append could otherwise be committed as an empty or half-written file.
 * Acquire the same directory gates (and profile locks) that content writers
 * hold, in the migration/store order, before `git add` reads any bytes. Missing
 * layer/profile targets are included on purpose: taking the lock creates the
 * parent directory, so a writer that initializes that layer afterwards uses the
 * same already-held lock instead of writing through this commit/pull.
 *
 * @param {string} root
 * @param {string[]} paths
 * @returns {string[]}
 */
function contentLockTargets(root, paths) {
  /** @type {string[]} */
  const targets = [];
  /** @param {string} target */
  const add = (target) => {
    if (!targets.includes(target)) targets.push(target);
  };
  const selected = new Set(paths);
  /** @type {Array<{dir: string, layers: string[]}>} */
  const bases = [{ dir: root, layers: CONTENT_GATE_LAYERS.filter((layer) => selected.has(layer)) }];
  if (selected.has('sessions')) {
    let entries = /** @type {any[]} */ ([]);
    try {
      entries = fs.readdirSync(path.join(root, 'sessions'), { withFileTypes: true });
    } catch { /* no conversation stores yet */ }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isDirectory() || !isSessionKey(entry.name)) continue;
      bases.push({ dir: path.join(root, 'sessions', entry.name), layers: [...CONTENT_GATE_LAYERS] });
    }
  }
  for (const base of bases) {
    for (const layer of base.layers) {
      add(path.join(base.dir, layer, '.write.lock'));
    }
  }
  // Session metadata is a separate read-modify-write file. It is not protected
  // by the store layer gates, so a pull must hold the same file lock as touch().
  if (selected.has('sessions')) {
    for (const base of bases.slice(1)) {
      add(path.join(base.dir, 'session.json'));
    }
  }
  // Profile updates lock the profile file itself. A visibility move holds
  // source and target profile locks; lock them in path order to match it.
  /** @type {string[]} */
  const profiles = [];
  if (selected.has('user')) {
    profiles.push(path.join(root, 'user', 'profile.json'));
  }
  if (selected.has('sessions')) {
    for (const base of bases.slice(1)) {
      profiles.push(path.join(base.dir, 'user', 'profile.json'));
    }
  }
  profiles.sort((left, right) => left.localeCompare(right));
  for (const profile of profiles) add(profile);
  return targets;
}

/**
 * @template T
 * @param {string} root
 * @param {string[]} paths
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withContentWriteLocks(root, paths, fn) {
  /** @param {number} index @param {string[]} targets @returns {Promise<T>} */
  const acquire = async (index, targets) => {
    if (index >= targets.length) return fn();
    return withFileLock(targets[index], () => acquire(index + 1, targets), {
      ...CONTENT_LOCK_OPTIONS,
    });
  };
  const lockCurrentTargets = () => acquire(0, contentLockTargets(root, paths));
  if (!paths.includes('sessions')) return lockCurrentTargets();
  // Creation of a new conversation directory takes the same gate. Holding it
  // across enumeration + the Git operation makes newly-created data visible to
  // this lock set (and impossible to create after enumeration).
  return withFileLock(sessionCreationGate(root), lockCurrentTargets, CONTENT_LOCK_OPTIONS);
}

/**
 * Derive the write-lock layers a pull can replace from the merge diff.
 *
 * Deselecting a sync layer stops local uploads, but already-tracked files in
 * that layer remain in the repository and are still updated by `git merge`.
 * Locking only `config.paths` would therefore miss a deselected layer's writer.
 * The diff covers both modified/deleted files at HEAD and files added by the
 * target; a fresh peer without HEAD falls back to the target tree. If Git cannot
 * report the paths, lock every supported layer rather than run unlocked.
 *
 * @param {string} root
 * @param {string} target
 * @returns {Promise<string[]>}
 */
async function pullContentLockPaths(root, target) {
  const head = await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  const listed = head.ok
    ? await runGit(root, ['diff', '--name-only', '-z', 'HEAD', target])
    : await runGit(root, ['ls-tree', '-r', '-z', '--name-only', target]);
  if (!listed.ok) return [...SYNC_PATHS];
  const affected = new Set();
  for (const file of listed.stdout.split('\0')) {
    if (file === '') continue;
    const top = file.split('/')[0];
    if (SYNC_PATHS.includes(top)) affected.add(top);
  }
  return [...affected];
}

/** @param {string} root @param {string} [message] */
async function commitSyncUnlocked(root, message = '') {
  const config = readSyncConfig(root);
  const error = requireEnabled(config);
  if (error !== '') return { ok: false, error };
  if (config.paths.length === 0) {
    return {
      ok: true,
      committed: false,
      stopped: true,
      message: '已停止同步：没有勾选任何同步层',
    };
  }
  const ensured = await ensureRepo(root, config);
  if (!ensured.ok) return ensured;
  const paths = /** @type {string[]} */ (config.paths);
  return withContentWriteLocks(root, paths, async () => {
    const tracked = await runGit(root, ['ls-files', '-z']);
    if (!tracked.ok) return { ok: false, error: tracked.stderr || 'git ls-files 失败' };
    const trackedFiles = tracked.stdout.split('\0').filter((file) => file !== '');
    // Clean generated sidecars that older versions committed. These files are
    // per-host state, so leaves the working copy intact but removes them from
    // future checkouts.
    const derived = await removeTrackedDerivedFiles(root);
    if (!derived.ok) return derived;
    // Deselecting a local layer only stops uploading it. It must not `git rm`
    // the shared remote copy, or the next peer pull would delete that layer.
    const present = paths.filter((top) => fs.existsSync(path.join(root, top))
      || trackedFiles.some((file) => file === top || file.startsWith(`${top}/`)));
    if (present.length > 0) {
      const add = await runGit(root, ['add', '-A', '--', ...present]);
      if (!add.ok) return { ok: false, error: add.stderr || 'git add 失败' };
    }
    const staged = await runGit(root, ['diff', '--cached', '--quiet']);
    if (staged.ok) return { ok: true, committed: false, message: '没有需要提交的变化' };
    const text = String(message || '').trim() || `AI for Memory sync ${new Date().toISOString()}`;
    const previous = await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    const commit = await runGit(root, ['commit', '-m', text]);
    if (!commit.ok) return { ok: false, error: commit.stderr || 'git commit 失败' };
    const after = await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    return {
      ok: true,
      committed: true,
      message: text,
      // Internal recovery metadata for push: the commit this call created can
      // be undone when a non-fast-forward rejection leaves it as HEAD.
      previousHead: previous.ok ? previous.stdout.trim() : '',
      commitHead: after.ok ? after.stdout.trim() : '',
    };
  });
}

/**
 * Undo only the commit this push created, and only while it is still HEAD.
 * The worktree keeps its edits so the user can pull and retry; an already
 * tracked derived file removed from the index is restored to its prior state.
 * @param {string} root
 * @param {{ok: boolean, stdout: string}} beforeHead
 * @param {{ok: boolean, stdout: string}} afterHead
 */
async function undoCreatedCommit(root, beforeHead, afterHead) {
  if (!afterHead.ok) return { ok: false, error: '无法确认本次创建的提交' };
  const current = await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!current.ok || current.stdout.trim() !== afterHead.stdout.trim()) {
    return { ok: false, error: 'HEAD 已被其他操作改变，保留本次提交' };
  }
  if (beforeHead.ok && beforeHead.stdout.trim() !== '') {
    return runGit(root, ['reset', '--mixed', beforeHead.stdout.trim()]);
  }
  // The push created a root commit (the clone had no history yet).
  const deleted = await runGit(root, ['update-ref', '-d', 'HEAD']);
  if (!deleted.ok) return deleted;
  return runGit(root, ['read-tree', '--empty']);
}

/**
 * Confirm a failed push was caused by a remote main that is ahead. This is a
 * fallback for localized Git error text; it only runs after a push failed.
 * @param {string} root
 */
async function remoteMainAhead(root) {
  const fetched = await runGitNetwork(root, ['fetch', 'origin']);
  if (!fetched.ok) return false;
  const behind = await runGit(root, ['rev-list', '--count', 'HEAD..origin/main']);
  return behind.ok && Number(behind.stdout.trim()) > 0;
}

/** Upload: commit then push to the host remote.
 * @param {string} root
 * @param {string} [message]
 * @returns {Promise<any>} */
export async function pushSync(root, message = '') {
  return withSyncOperation(root, () => pushSyncUnlocked(root, message));
}

/** @param {string} root @param {string} [message] */
async function pushSyncUnlocked(root, message = '') {
  const config = readSyncConfig(root);
  const error = requireEnabled(config);
  if (error !== '') return { ok: false, error };
  if (config.paths.length === 0) {
    return {
      ok: true,
      committed: false,
      stopped: true,
      pushed: false,
      message: '已停止同步：没有勾选任何同步层',
    };
  }
  const committed = await commitSyncUnlocked(root, message);
  if (!committed.ok) return committed;
  if (committed.stopped === true) return { ...committed, pushed: false };
  const beforeHead = {
    ok: typeof committed.previousHead === 'string' && committed.previousHead !== '',
    stdout: committed.previousHead ?? '',
  };
  const afterHead = {
    ok: typeof committed.commitHead === 'string' && committed.commitHead !== '',
    stdout: committed.commitHead ?? '',
  };
  const branch = await syncBranch(root);
  if (!branch.ok) return branch;
  const remoteBranches = await liveRemoteBranches(root);
  if (remoteBranches.length > 0 && !remoteBranches.includes(SYNC_BRANCH)) {
    return {
      ok: false,
      error: `远端已有分支 ${branchList(remoteBranches)}，但没有 ${SYNC_BRANCH}。\n`
        + `为避免两台机器分别把数据推到 master / ${SYNC_BRANCH} 后互相看不见，请先在主机把分支统一为 ${SYNC_BRANCH}`
        + `（git branch -m ${SYNC_BRANCH}），推送后再从这台机器重试。`,
    };
  }
  const push = await runGitNetwork(root, ['push', '-u', 'origin', `HEAD:refs/heads/${SYNC_BRANCH}`]);
  if (!push.ok) {
    const branches = remoteBranches.length > 0 ? remoteBranches : await liveRemoteBranches(root);
    let aheadRejected = /non-fast-forward|fetch first|stale info/i.test(push.stderr);
    if (!aheadRejected) aheadRejected = await remoteMainAhead(root);
    if (aheadRejected && committed.committed === true) {
      const undone = await undoCreatedCommit(root, beforeHead, afterHead);
      if (undone.ok === true) {
        return {
          ok: false,
          error: `${push.stderr || 'git push 失败'}\n远端现有分支：${branchList(branches)}\n`
            + '远端 main 已有本机没有的提交，上传被拒绝；已撤销本次新建的本地提交（工作区改动保留）。'
            + '请先拉取后再重试，不要强制覆盖。',
        };
      }
    }
    const recovery = aheadRejected
      ? '远端 main 已有本机没有的提交，上传被拒绝。请先在本地用 Git 执行 git pull --rebase（或手动合并）后再重试，不要强制覆盖。'
      : '如果远端已有新提交，请先拉取（或按 Git 提示 rebase/合并）后再重试，不要强制覆盖。';
    return {
      ok: false,
      error: `${push.stderr || 'git push 失败'}\n远端现有分支：${branchList(branches)}\n`
        + recovery,
    };
  }
  return { ok: true, pushed: true, branch: SYNC_BRANCH, committed: committed.committed, message: push.stderr.trim() };
}

/** Pull: fast-forward only. Conflicts are reported, never auto-merged.
 * @param {string} root
 * @returns {Promise<any>} */
export async function pullSync(root) {
  return withSyncOperation(root, () => pullSyncUnlocked(root));
}

/**
 * Replay local sync commits on top of the fetched remote main.
 *
 * This is an explicit recovery action, never part of automatic sync. It only
 * runs on a clean worktree; a conflict or any other rebase failure aborts the
 * rebase so the local commits and files return to their pre-call state. The
 * caller still has to push after a successful rebase — we never force-push.
 *
 * @param {string} root
 * @returns {Promise<any>}
 */
export async function rebaseSync(root) {
  return withSyncOperation(root, () => rebaseSyncUnlocked(root));
}

/** @param {string} root */
async function rebaseSyncUnlocked(root) {
  const config = readSyncConfig(root);
  const error = requireEnabled(config);
  if (error !== '') return { ok: false, error };
  if (config.paths.length === 0) {
    return { ok: true, rebased: false, stopped: true, message: '已停止同步：没有勾选任何同步层' };
  }
  const ensured = await ensureRepo(root, config);
  if (!ensured.ok) return ensured;
  const branch = await syncBranch(root);
  if (!branch.ok) return branch;
  const head = await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!head.ok) {
    return {
      ok: false,
      error: '本地还没有提交，无法 rebase；请先执行一次提交，或使用从主机拉取。',
    };
  }
  const status = await runGit(root, ['status', '--porcelain=v1']);
  if (!status.ok) return { ok: false, error: status.stderr || '无法读取工作区状态' };
  if (status.stdout.trim() !== '') {
    return {
      ok: false,
      error: '工作区有未提交改动；rebase 需要干净的工作区。请先提交或清理同步层后再试（本次未改动任何文件）。',
    };
  }
  const fetch = await runGitNetwork(root, ['fetch', 'origin']);
  if (!fetch.ok) return { ok: false, error: fetch.stderr || 'git fetch 失败' };
  const target = `origin/${branch.branch}`;
  const remoteRef = await runGit(root, ['rev-parse', '--verify', '--quiet', target]);
  if (!remoteRef.ok) {
    const branches = await fetchedRemoteBranches(root);
    return {
      ok: false,
      error: `远端没有 ${branch.branch} 分支；远端现有分支：${branchList(branches)}。\n`
        + `这通常不是本地分叉，而是两台机器的分支名不一致。请把主机和这台机器统一为 ${SYNC_BRANCH}。`,
    };
  }
  // Rebase temporarily rewinds and replays local commits, so lock every layer
  // a writer could touch, not only the layers changed by the remote diff.
  const result = await withContentWriteLocks(root, [...SYNC_PATHS], async () => {
    const rebase = await runGit(root, ['rebase', target]);
    if (rebase.ok) return { ok: true, message: rebase.stdout.trim() };
    const conflicts = await runGit(root, ['diff', '--name-only', '--diff-filter=U']);
    const files = conflicts.ok
      ? conflicts.stdout.split(/\r?\n/).map((file) => file.trim()).filter(Boolean)
      : [];
    const abort = await runGit(root, ['rebase', '--abort']);
    return {
      ok: false,
      error: `${rebase.stderr || 'git rebase 失败'}\n`
        + (files.length > 0
          ? `冲突文件：${files.slice(0, 20).join('、')}${files.length > 20 ? ` 等 ${files.length} 个` : ''}\n`
          : '')
        + (abort.ok
          ? '已中止 rebase，本地提交和工作区保持调用前状态；请手动解决冲突后再试，未强制覆盖。'
          : '自动中止 rebase 失败；请立即在仓库中检查 git status / git rebase --abort。'),
    };
  });
  if (!result.ok) return result;
  try {
    await refreshLiveStores(root);
  } catch (error) {
    return {
      ok: false,
      rebased: true,
      branch: branch.branch,
      error: `已 rebase 远端提交，但${errorMessage(error)}。JSON 原文已更新；请查看诊断或重新打开面板以重建 FTS/SQLite 镜像。`,
    };
  }
  return { ok: true, rebased: true, branch: branch.branch, message: result.message };
}

/** @param {string} root */
async function pullSyncUnlocked(root) {
  const config = readSyncConfig(root);
  const error = requireEnabled(config);
  if (error !== '') return { ok: false, error };
  if (config.paths.length === 0) {
    return { ok: true, pulled: false, stopped: true, message: '已停止同步：没有勾选任何同步层' };
  }
  const ensured = await ensureRepo(root, config);
  if (!ensured.ok) return ensured;
  const fetch = await runGitNetwork(root, ['fetch', 'origin']);
  if (!fetch.ok) return { ok: false, error: fetch.stderr || 'git fetch 失败' };
  const branch = await syncBranch(root);
  if (!branch.ok) return branch;
  const target = `origin/${branch.branch}`;
  const remoteRef = await runGit(root, ['rev-parse', '--verify', '--quiet', target]);
  if (!remoteRef.ok) {
    const branches = await fetchedRemoteBranches(root);
    return {
      ok: false,
      error: `远端没有 ${branch.branch} 分支；远端现有分支：${branchList(branches)}。\n`
        + `这通常不是本地分叉，而是两台机器的分支名不一致。请把主机和这台机器统一为 ${SYNC_BRANCH}；`
        + `如果主机用的是 ${branches[0] ?? '另一个分支'}，先在主机执行 git branch -m ${SYNC_BRANCH} 并推送，再重试。`,
    };
  }
  // Hold content/metadata locks across the fast-forward replacement only. The
  // refresh below may initialize/migrate a live store and take those same data
  // locks again, so it runs after releasing them; writers that waited here
  // re-read the merged files inside their own locks before mutating.
  const lockPaths = await pullContentLockPaths(root, target);
  let mergeMessage = '';
  const merged = await withContentWriteLocks(root, lockPaths, async () => {
    const merge = await runGit(root, ['merge', '--ff-only', target]);
    if (!merge.ok) {
      const base = await runGit(root, ['merge-base', 'HEAD', target]);
      const reason = base.ok
        ? '本地与主机已分叉；已停止，不会自动合并或覆盖。'
        : '本地与主机没有共同历史（或本地还没有提交）；已停止，不会自动合并。';
      return { ok: false, error: `${merge.stderr || 'git merge 失败'}\n${reason}` };
    }
    mergeMessage = merge.stdout.trim();
    return { ok: true };
  });
  if (!merged.ok) return merged;
  try {
    await refreshLiveStores(root);
  } catch (error) {
    return {
      ok: false,
      pulled: true,
      branch: branch.branch,
      message: mergeMessage,
      error: `已拉取远端提交，但${errorMessage(error)}。JSON 原文已更新；请查看诊断或重新打开面板以重建 FTS/SQLite 镜像。`,
    };
  }
  return { ok: true, pulled: true, branch: branch.branch, message: mergeMessage };
}

/** Parse the Git remote forms users actually copy: URL, ssh:// and scp-like.
 * @param {any} remote
 * @returns {any} */
export function parseGitRemote(remote) {
  const text = String(remote ?? '').trim();
  if (text === '') return null;
  // `ext::sh -c ...` and other Git remote helpers execute local commands.
  // URL parsing would not catch the scp-like `ext:` form, and `file:` allows
  // reading outside the memory root, so only the network forms we support are
  // accepted here.
  if (text.startsWith('-') || /^[a-z][a-z0-9+.-]*::/i.test(text)) return null;
  try {
    const parsed = new URL(text);
    const protocol = parsed.protocol.toLowerCase();
    if (parsed.hostname !== '' && ['ssh:', 'https:', 'http:', 'git:'].includes(protocol)) {
      return {
        host: parsed.hostname.replace(/^\[|\]$/g, ''),
        port: parsed.port === '' ? null : Number(parsed.port),
        path: parsed.pathname,
      };
    }
    if (parsed.protocol !== '') return null;
  } catch {
    // Fall through to the scp-like form: git@host:path or host:path.
  }
  // Do not mistake a Windows drive path for `host:path`.
  if (/^[A-Za-z]:[\\/]/.test(text)) return null;
  const scp = /^(?:[^@\s/]+@)?(\[[^\]]+\]|[^:\s/]+):(.+)$/.exec(text);
  if (scp === null) return null;
  return {
    host: scp[1].replace(/^\[|\]$/g, ''),
    port: null,
    path: scp[2],
  };
}

/** Optional host probe: only the configured host/common ports, not a subnet scan.
 * @param {any} remote
 * @param {(host: string, port: number) => Promise<{ok: boolean, host?: string, port?: number, error?: string}>} [connector]
 * @returns {Promise<any>} */
export async function probeHost(remote, connector = probePort) {
  const parsed = parseGitRemote(remote);
  if (parsed === null) {
    return {
      ok: false,
      error: 'remote 不是有效地址（支持 ssh://、https://、git:// 以及 git@host:path）',
    };
  }
  const host = parsed.host;
  if (parsed.port !== null && Number.isInteger(parsed.port) && parsed.port > 0) {
    return connector(host, parsed.port);
  }
  const ports = [22, 443, 80, 9418];
  // Probe common ports concurrently: a dead 22 must not add 3s before 443.
  const attempts = ports.map((port) => connector(host, port).then((result) => {
    if (result?.ok === true) return result;
    throw result ?? new Error(`port ${port} unreachable`);
  }));
  try {
    const result = await Promise.any(attempts);
    return { ...result, ports };
  } catch {
    return { ok: false, host, ports, error: `主机 ${host} 的常见 Git 端口均不可达` };
  }
}

/** @param {string} host
 * @param {number} port
 * @returns {Promise<{ok: boolean, host: string, port: number, error: string}>} */
function probePort(host, port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port, timeout: 3000 });
    /** @type {(ok: boolean, error?: string) => void} */
    const finish = (ok, error = '') => {
      socket.destroy();
      resolve({ ok, host, port, error });
    };
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false, '连接超时'));
    socket.once('error', (error) => finish(false, String(errorMessage(error))));
  });
}
