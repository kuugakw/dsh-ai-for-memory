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
import { SCHEMA_VERSION, errorMessage } from './util.js';

const MODE_MASK = 0o777;
// Windows does not store POSIX permission bits: chmod there only toggles the
// read-only attribute and every check below would read a synthetic 0666. Those
// checks are reported as not-applicable instead of failing forever, which
// buried real findings in noise. Windows privacy comes from the parent
// directory's NTFS ACL, which is outside what this read-only check can assert.
const POSIX = process.platform !== 'win32';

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
    const aclLines = String(out).split(/\r?\n/).filter((line) => /:\s*\(/.test(line));
    if (aclLines.length === 0) return null;
    return aclLines.every((line) => !/\(I\)/.test(line));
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
    // `context` was a typo for `contexts`; `decisions`, `sessions` and
    // `pending` carry conversation text too and were not checked at all.
    for (const name of ['knowledge', 'snapshots', 'contexts', 'decisions', 'sessions', 'pending', 'exports', 'archive', 'staging']) {
      const dir = path.join(root, name);
      const mode = modeOf(dir);
      if (mode === null) continue;
      if (!POSIX) {
        push(`${name}-mode`, true, `${name}/：Windows 权限由 NTFS ACL 决定，跳过 POSIX 位检查`);
        continue;
      }
      push(`${name}-mode`, (mode & 0o077) === 0, `${name}/ 权限 ${octal(mode)}（期望 0700）`);
    }

    // 2. Knowledge files are 0600; sample up to 20 so a big library stays cheap.
    const knowledgeDir = path.join(root, 'knowledge');
    const files = listFiles(knowledgeDir).slice(0, 20);
    if (files.length > 0 && !POSIX) {
      push('knowledge-file-modes', true, `${files.length} 个知识文件：Windows 权限由 NTFS ACL 决定，跳过 POSIX 位检查`);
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
