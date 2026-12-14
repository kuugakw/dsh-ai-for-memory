/**
 * delete-guard — a `tools/pre-execute` policy for shell tools.
 *
 * On 2026-12-13 a session script wrote `$home = Join-Path $env:TEMP 'dsh-old-home'`.
 * In PowerShell `$home` is a case-insensitive alias of the read-only automatic
 * variable `$HOME`, so the assignment was rejected (VariableNotWritable) and the
 * following `Remove-Item -LiteralPath $home -Recurse -Force` ran against
 * `C:\Users\<user>`: `~/.dsh` (sessions, storages, profile) and part of
 * `~/.workbuddy` were destroyed before the call timed out.
 *
 * This plugin denies any shell command that deletes the user profile root, a
 * drive root, or the DSH/SSH state directories. Deleting an explicit
 * subdirectory stays allowed.
 *
 * @module
 */
import { homedir } from 'node:os'
import { join, posix, resolve } from 'node:path'

/** Services this plugin needs before it activates. */
export const inject = ['tools']

/** Shell tools whose `arguments.command` is a PowerShell, POSIX, or cmd command line. */
const SHELL_TOOLS = new Set(['pwsh', 'bash', 'terminal', 'shell'])

/** Delete verbs, including the `Remove-Item` and `ri` aliases and cmd/POSIX counterparts. */
const DELETE_VERB = /(?:^|[\s;&|(])(?:remove-item|ri|rm|del|erase|rd|rmdir)(?=$|[\s;&|)])/i

/** Copy commands that delete destination entries when mirroring. */
const MIRROR_VERB = /(?:^|[\s;&|(])(?:robocopy|rsync)(?=$|[\s;&|)])/i

/** Directory names inside the profile that hold agent state and credentials. */
const STATE_DIRS = ['.dsh', '.ssh', '.workbuddy', '.aws', '.azure', '.gnupg', '.kube', '.config']

/** Home aliases as written on the command line, lower-cased. */
const HOME_ALIASES = new Set([
  '~',
  '$home',
  '${home}',
  '$env:home',
  '${env:home}',
  '$env:userprofile',
  '${env:userprofile}',
  '%userprofile%',
])

function normalizeHome() {
  return comparablePath(homedir())
}

/** Compare Windows and POSIX separators the same way across host platforms. */
function comparablePath(raw) {
  const original = String(raw ?? '').trim()
  if (original === '') return ''
  let value = original.replace(/\\/g, '/').replace(/\/+/g, '/')
  const rooted = value.startsWith('/') || /^[a-z]:\//i.test(value) || /^[a-z]:$/i.test(value)
  if (value.length > 1) value = value.replace(/\/+$/, '')
  if (value === '') return rooted ? '/' : ''
  return value.toLowerCase()
}

/** Strip surrounding quotes and trailing separators so token and home forms compare. */
function normalizeToken(raw) {
  let token = String(raw).trim()
  token = token.replace(/^["'`]+|["'`]+$/g, '')
  token = token.replace(/[;,]+$/, '')
  if (!token) return ''
  return comparablePath(token)
}

/** Split a command line into argument tokens, dropping shell punctuation. */
function commandTokens(command) {
  return command.split(/[\s;|&()]+/).filter(Boolean)
}

function stateDirsFor(homePath) {
  return STATE_DIRS.map((name) => comparablePath(join(homePath, name)))
}

/** True when `candidate` is a strict ancestor of `protectedPath`. */
function isAncestor(candidate, protectedPath) {
  if (!candidate || candidate === protectedPath) return false
  if (candidate === '/') return protectedPath.startsWith('/')
  if (/^[a-z]:$/.test(candidate)) return protectedPath.startsWith(`${candidate}/`)
  return protectedPath.startsWith(`${candidate}/`)
}

/** Collapse `.`/`..` in an absolute token without touching home aliases. */
function collapseComparable(token) {
  const normalized = comparablePath(token)
  if (!normalized.startsWith('/') && !/^[a-z]:\//.test(normalized)) return normalized
  return comparablePath(posix.normalize(normalized))
}

/** Expand a leading home alias plus optional subpath; `~foo` is not an alias. */
function expandHome(token, homePath) {
  const lower = String(token ?? '').toLowerCase()
  for (const alias of HOME_ALIASES) {
    if (lower === alias) return homePath
    if (!lower.startsWith(`${alias}/`) && !lower.startsWith(`${alias}\\`)) continue
    const rest = token.slice(alias.length + 1)
    return comparablePath(resolve(homePath, rest))
  }
  return token
}

/**
 * Classify one token as a protected path.
 * @param {string} token - normalized token.
 * @param {string} homePath - normalized absolute profile root.
 * @returns {string | undefined} a human-readable protection reason.
 */
function protectedReason(token, homePath) {
  if (!token) return undefined
  const expanded = collapseComparable(expandHome(token, homePath))
  if (expanded === homePath) return '用户主目录（$HOME / ~ / %USERPROFILE%）'
  if (HOME_ALIASES.has(token)) return '用户主目录（$HOME / ~ / %USERPROFILE%）'
  if (expanded === '/') return '文件系统根目录 /'
  if (/^[a-z]:$/.test(expanded)) return `盘符根目录 ${expanded.toUpperCase()}`
  const stateDirs = stateDirsFor(homePath)
  for (const dir of stateDirs) {
    if (expanded === dir) return `状态目录 ${dir}`
  }
  // Deleting an ancestor removes the home/state directory along with the
  // subtree. Equality alone let `C:\Users`, `~/..` and `../..` pass through.
  for (const protectedPath of [homePath, ...stateDirs]) {
    if (isAncestor(expanded, protectedPath)) {
      return `包含受保护路径的上级目录 ${expanded}`
    }
  }
  return undefined
}

/** Resolve any relative target against the call's workdir. */
function relativeTarget(token, workdir) {
  if (!workdir || !token) return undefined
  const lower = token.toLowerCase()
  if (/^[a-z]:/.test(lower) || lower.startsWith('/') || lower.startsWith('\\')) return undefined
  if (/^[~$%]/.test(lower) || lower.startsWith('-')) return undefined
  return normalizeToken(resolve(comparablePath(workdir), token))
}

/** A relative target containing `..` cannot be checked safely without workdir. */
function unresolvedTraversal(token) {
  if (!token) return false
  const lower = token.toLowerCase()
  if (/^[a-z]:/.test(lower) || lower.startsWith('/') || lower.startsWith('\\')) return false
  if (/^[~$%]/.test(lower) || lower.startsWith('-')) return false
  return /(^|\/)\.\.(?=$|\/)/.test(lower)
}

/**
 * Evaluate one command line.
 * @param {string} command - the raw command text.
 * @param {string | undefined} workdir - the call's resolved working directory, when known.
 * @returns {{ reason: string, token: string } | undefined} a hit, or undefined to allow.
 */
export function evaluate(command, workdir) {
  if (typeof command !== 'string' || command.length === 0) return undefined
  const homePath = normalizeHome()
  const tokens = commandTokens(command)

  if (DELETE_VERB.test(command)) {
    for (const raw of tokens) {
      const token = normalizeToken(raw)
      const relative = relativeTarget(token, workdir)
      const reason = protectedReason(token, homePath)
        ?? (relative ? protectedReason(relative, homePath) : undefined)
        ?? (!workdir && unresolvedTraversal(token)
          ? '相对路径含上级目录（..），调用未提供 workdir，无法确认目标'
          : undefined)
      if (reason) return { reason, token }
    }
  }

  if (MIRROR_VERB.test(command) && /\/mir\b|--delete\b|--mirror\b/i.test(command)) {
    // robocopy <src> <dst> /MIR and rsync <src> <dst> --delete: only the destination is written.
    const verbMatch = command.match(/(?:robocopy|rsync)\s+([^\s;&|]+)\s+([^\s;&|]+)/i)
    if (verbMatch) {
      const destination = normalizeToken(verbMatch[2])
      const relative = relativeTarget(destination, typeof workdir === 'string' ? workdir : undefined)
      const reason = protectedReason(destination, homePath)
        ?? (relative ? protectedReason(relative, homePath) : undefined)
        ?? (!workdir && unresolvedTraversal(destination)
          ? '相对路径含上级目录（..），调用未提供 workdir，无法确认目标'
          : undefined)
      if (reason) return { reason, token: destination }
    }
  }

  return undefined
}

/**
 * Inspect one pending tool call.
 * @param {{ name?: string, arguments?: unknown }} exec - the pending execution.
 * @returns {{ kind: 'deny', reason: string, info: { name: string, code: string } } | undefined}
 */
export function inspectCall(exec) {
  const name = exec?.name
  if (typeof name !== 'string' || !SHELL_TOOLS.has(name)) return undefined
  const args = exec.arguments
  if (!args || typeof args !== 'object') return undefined
  const command = /** @type {{ command?: unknown, workdir?: unknown }} */ (args).command
  if (typeof command !== 'string') return undefined
  const workdir = /** @type {{ workdir?: unknown }} */ (args).workdir
  const hit = evaluate(command, typeof workdir === 'string' ? workdir : undefined)
  if (!hit) return undefined
  return {
    kind: 'deny',
    reason: [
      `已拦截：这条 ${name} 命令会删除受保护路径（${hit.reason}），目标 token 是 \`${hit.token}\`。`,
      '',
      '常见原因：把变量命名为 `$home`。PowerShell 变量名大小写不敏感，`$home` 就是只读自动变量 `$HOME` 的别名，',
      '赋值会被拒绝（VariableNotWritable），后续 `Remove-Item -LiteralPath $home -Recurse -Force` 会作用在真实主目录上。',
      '',
      '如果确实要清理，请删除一个明确的具体子目录（例如 `~/.dsh/cache`），或由用户在 DSH 之外手动执行。',
    ].join('\n'),
    info: { name: 'DeleteGuard', code: 'PROTECTED_DELETE' },
  }
}

/**
 * Install the policy into the tool pipeline.
 * @param {import('@deepseek-ai/cordis').Context & { on: Function }} ctx - plugin context.
 */
export function apply(ctx) {
  ctx.on('tools/pre-execute', async (exec, next) => {
    let denial
    try {
      denial = inspectCall(exec)
    } catch {
      denial = undefined
    }
    if (denial) return denial
    return next()
  })
}
