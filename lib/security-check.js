/**
 * Security self-check: a small, read-only inspection of the memory directory.
 *
 * It answers one question the panel can show: are the on-disk protections the
 * ones this plugin promises (0700 roots, 0600 files, no unexplained MCP egress,
 * backups present, schema current)? It never fails an operation; a failing
 * check is information for the user.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { MCP_TOKEN_FILE } from './mcp-token.js';
import { readSchemaVersion, schemaFilePath } from './migrate.js';
import { SCHEMA_VERSION } from './memory-constants.js';
import { errorMessage } from './errors.js';

const MODE_MASK = 0o777;
// Windows does not store POSIX permission bits: chmod there only toggles the
// read-only attribute and every check below would read a synthetic 0666. Those
// checks are reported as not-applicable instead of failing forever, which
// buried real findings in noise. Windows privacy comes from the parent
// directory's NTFS ACL, which is outside what this read-only check can assert.
const POSIX = process.platform !== 'win32';
const BROAD_ACL_PRINCIPAL = /^(?:BUILTIN\\)?Users$|^Everyone$|^(?:NT AUTHORITY\\)?Authenticated Users$|^(?:NT AUTHORITY\\)?INTERACTIVE$|^S-1-5-32-545$|^S-1-1-0$|^S-1-5-11$|^S-1-5-4$/i;

/**
 * Pure parser for `icacls <file>` output. Exported so the security rule can be
 * tested without mutating a real Windows ACL.
 *
 * @param {string} target
 * @param {string} output
 * @returns {boolean|null}
 */
export function aclRestrictedFromIcacls(target, output) {
  const aclLines = String(output).split(/\r?\n/).filter((line) => /:\s*\(/.test(line));
  if (aclLines.length === 0) return null;
  // Removing inheritance is not enough: an explicit `Everyone:F` ACE still
  // exposes the token. Reject broad principals outright, including localized
  // names and their well-known SIDs.
  return aclLines.every((raw) => {
    let line = raw.trim();
    if (line.toLowerCase().startsWith(String(target).toLowerCase())) {
      line = line.slice(String(target).length).trim();
    }
    const match = /^(.+?):((?:\([^)]*\))+)$/.exec(line);
    if (!match) return false;
    if (/\(I\)/.test(match[2])) return false;
    return !BROAD_ACL_PRINCIPAL.test(match[1].trim());
  });
}

/**
 * Check that a Windows file has no inherited ACEs. `icacls` marks inherited
 * entries with `(I)`; the token writer removes inheritance and grants only the
 * current account. This is a real ACL check, not a POSIX-mode skip.
 * @param {string} target
 * @returns {boolean|null} null when icacls is unavailable/unparseable
 */
function windowsAclRestricted(target) {
  try {
    const out = execFileSync('icacls', [target], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return aclRestrictedFromIcacls(target, out);
  } catch {
    return null;
  }
}

/**
 * Check for a broad write ACE on a directory. Unlike the token file, a memory
 * directory legitimately inherits read ACEs from the user profile; what matters
 * is whether Users/Everyone/Authenticated Users can also modify it.
 * @param {string} target
 * @returns {boolean|null} null when icacls is unavailable/unparseable
 */
function windowsAclBroadWrite(target) {
  try {
    const out = execFileSync('icacls', [target], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const raw of String(out).split(/\r?\n/)) {
      let line = raw.trim();
      // Remove the target prefix explicitly: the path may contain spaces
      // (C:\Users\First Last\...), so splitting path from account on whitespace
      // misattributes the account. Subsequent ACE lines have no path.
      if (line.toLowerCase().startsWith(target.toLowerCase())) {
        line = line.slice(target.length).trim();
      }
      // `ACCOUNT:(I)(OI)(CI)(F)`; account names may contain spaces.
      const match = /^(.+?):((?:\([^)]*\))+)$/.exec(line);
      if (!match || !BROAD_ACL_PRINCIPAL.test(match[1].trim())) continue;
      // F/M/W/D mean the broad principal can modify or delete the directory.
      if (/\((?:F|M|W|D)\)/.test(match[2])) return true;
    }
    return false;
  } catch {
    return null;
  }
}

/** @param {string} target */
function modeOf(target) {
  try {
    return fs.statSync(target).mode & MODE_MASK;
  } catch {
    return null;
  }
}

/** @param {number|null} mode */
function octal(mode) {
  return mode === null ? '?' : `0${mode.toString(8).padStart(3, '0')}`;
}

/** @param {string} dir */
function listFiles(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(dir, entry.name));
  } catch {
    return [];
  }
}

/**
 * @param {{root: string, config: any, registryDir: string}} input
 * @returns {{ok: boolean, checkedAt: string, checks: Array<{id: string, ok: boolean, detail: string}>}}
 */
export function runSecurityCheck(input = /** @type {any} */ ({})) {
  const root = typeof input.root === 'string' ? input.root : '';
  const config = input.config ?? {};
  const registryDir = typeof input.registryDir === 'string' ? input.registryDir : '';
  /** @type {Array<{id: string, ok: boolean, detail: string}>} */
  const checks = [];
  /**
   * @param {string} id
   * @param {boolean} ok
   * @param {string} detail
   */
  const push = (id, ok, detail) => checks.push({ id, ok, detail });

  // 1. The memory root and its sub-directories are private to the account.
  if (root !== '') {
    const rootMode = modeOf(root);
    if (rootMode === null) {
      push('root-mode', true, `记忆目录尚未创建：${root}（首次使用时以 0700 创建）`);
    } else if (!POSIX) {
      push('root-mode', true, 'Windows 无 POSIX mode 可检查（目录隐私由 NTFS ACL 决定）');
    } else {
      push('root-mode', (rootMode & 0o077) === 0, `记忆根目录权限 ${octal(rootMode)}（期望 0700）`);
    }
    if (!POSIX && rootMode !== null) {
      const broad = windowsAclBroadWrite(root);
      push('root-acl', broad !== true,
        broad === true
          ? '记忆根目录对 Users/Everyone/Authenticated Users 可写（NTFS ACL 过宽）'
          : broad === false
            ? '记忆根目录未发现宽泛写 ACE'
            : '无法读取记忆根目录的 NTFS ACL（icacls 不可用）');
    }
    // `context` was a typo for `contexts`; `decisions`, `sessions` and
    // `pending` carry conversation text too and were not checked at all.
    for (const name of ['knowledge', 'snapshots', 'contexts', 'decisions', 'sessions', 'pending', 'exports', 'archive', 'staging']) {
      const dir = path.join(root, name);
      const mode = modeOf(dir);
      if (mode === null) continue;
      if (!POSIX) {
        const broad = windowsAclBroadWrite(dir);
        push(`${name}-mode`, true, `${name}/：Windows 权限由 NTFS ACL 决定，跳过 POSIX 位检查`);
        if (broad !== null) {
          push(`${name}-acl`, broad !== true,
            broad === true
              ? `${name}/ 对 Users/Everyone/Authenticated Users 可写（NTFS ACL 过宽）`
              : `${name}/ 未发现宽泛写 ACE`);
        }
        continue;
      }
      push(`${name}-mode`, (mode & 0o077) === 0, `${name}/ 权限 ${octal(mode)}（期望 0700）`);
    }

    // 2. Knowledge files are 0600; sample up to 20 so a big library stays cheap.
    const knowledgeDir = path.join(root, 'knowledge');
    const files = listFiles(knowledgeDir).slice(0, 20);
    if (files.length > 0 && !POSIX) {
      const broadWrite = files.filter((file) => windowsAclBroadWrite(file) === true);
      push('knowledge-file-modes', true, `${files.length} 个知识文件：Windows 权限由 NTFS ACL 决定，跳过 POSIX 位检查`);
      push('knowledge-file-acl', broadWrite.length === 0,
        broadWrite.length === 0
          ? `${files.length} 个知识文件未发现宽泛写 ACE`
          : `${broadWrite.length}/${files.length} 个知识文件对 Users/Everyone 可写（例如 ${path.basename(broadWrite[0])}）`);
    } else if (files.length > 0) {
      const loose = files.filter((file) => {
        const mode = modeOf(file);
        return mode !== null && (mode & 0o077) !== 0;
      });
      push('knowledge-file-modes', loose.length === 0,
        loose.length === 0
          ? `${files.length} 个知识文件均为 0600`
          : `${loose.length}/${files.length} 个知识文件权限不是 0600（例如 ${path.basename(loose[0])}）`);
    }

    // 3. Backups are rollback, not a failure; only report their presence.
    const backupsDir = path.join(root, 'backups');
    const backups = fs.existsSync(backupsDir)
      ? fs.readdirSync(backupsDir).filter((name) => name.startsWith('schema-v'))
      : [];
    push('backups', true, backups.length === 0
      ? '没有迁移备份（首次升级时创建）'
      : `迁移备份 ${backups.length} 份（含脱敏前明文，确认无误后可删）`);

    // 4. Schema version matches the code; a mismatch means a pending migration.
    try {
      const file = schemaFilePath(root);
      if (!fs.existsSync(file)) {
        push('schema-version', true, '尚无 schema.json（尚未初始化）');
      } else {
        const schema = readSchemaVersion(root);
        if (schema === null) {
          push('schema-version', false, 'schema.json 无法解析或缺少 schema_version');
        } else {
          push('schema-version', schema.version === SCHEMA_VERSION,
            `schema_version=${schema.version}（当前 ${SCHEMA_VERSION}）`);
        }
      }
    } catch (error) {
      push('schema-version', false, `schema.json 无法读取：${errorMessage(error)}`);
    }
  }

  // 5. MCP is a second HTTP surface; it must be granted, not just enabled.
  if (config.mcpEnabled === true) {
    if (config.capabilityMcp !== true) {
      push('mcp-capability', false, 'mcpEnabled=true 但没有 capabilityMcp：MCP 实际不会启动');
    } else {
      const configuredToken = typeof config.mcpToken === 'string' ? config.mcpToken.trim() : '';
      if (configuredToken !== '') {
        push('mcp-token', true, '使用配置的 MCP 令牌（mcpToken），不需要 token 文件');
      } else {
        const tokenFile = registryDir === '' ? '' : path.join(registryDir, MCP_TOKEN_FILE);
        const hasToken = tokenFile !== '' && fs.existsSync(tokenFile);
        push('mcp-token', hasToken, hasToken
          ? `MCP 已启用，token 文件存在（${tokenFile}）`
          : 'MCP 已启用但 token 文件缺失（重启插件后会重新生成）');
        if (hasToken) {
          if (!POSIX) {
            const restricted = windowsAclRestricted(tokenFile);
            push('mcp-token-mode', restricted !== false,
              restricted === true
                ? 'mcp-token 的 NTFS ACL 已去除继承，仅保留本机账户权限'
                : restricted === false
                  ? 'mcp-token 仍含继承 ACL，请重新生成/收紧 token 文件'
                  : '无法读取 mcp-token 的 NTFS ACL（icacls 不可用）');
          } else {
            const mode = modeOf(tokenFile);
            push('mcp-token-mode', mode !== null && (mode & 0o077) === 0,
              `mcp-token 权限 ${octal(mode)}（期望 0600）`);
          }
        }
      }
    }
  } else {
    push('mcp-disabled', true, 'MCP 出口未启用');
  }

  // 6. The audit log holds capability decisions; it must be 0600 as well.
  if (registryDir !== '') {
    const auditFile = path.join(registryDir, 'audit.jsonl');
    const mode = modeOf(auditFile);
    if (mode !== null) {
      if (!POSIX) {
        push('audit-mode', true, 'audit.jsonl：Windows 权限由 NTFS ACL 决定，跳过 POSIX 位检查');
      } else {
        push('audit-mode', (mode & 0o077) === 0, `audit.jsonl 权限 ${octal(mode)}（期望 0600）`);
      }
    }
  }

  return {
    ok: checks.every((check) => check.ok),
    checkedAt: new Date().toISOString(),
    checks,
  };
}
