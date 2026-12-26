/**
 * Secret recognition and redaction for persisted strings and JSON values.
 */

/**
 * Secrets that should never be persisted verbatim.
 *
 * The store is a long-lived local corpus: a key pasted into a chat reaches
 * `contexts/`, `staging/` and (via remember) `knowledge/`, then gets exported
 * and read by MCP clients. Redaction happens at the write boundary so those
 * files never hold the raw value; the replacement keeps a marker so the reader
 * knows something was removed.
 */
/**
 * Key names whose `key` segment is structural, not a credential. `primary_key`
 * and `sort_key` hold identifiers; redacting them loses data for no gain.
 */
const NON_SECRET_KEY_NAMES = new Set([
  'key', 'key_id', 'key_name', 'key_value',
  'primary_key', 'foreign_key', 'public_key', 'sort_key', 'partition_key',
  'routing_key', 'cache_key', 'shard_key', 'index_key', 'idempotency_key',
  'dedupe_key', 'group_key',
]);

/** Segments after `key` that describe the field rather than hold a credential. */
const STRUCTURAL_KEY_TAILS = new Set([
  'policy', 'name', 'id', 'type', 'format', 'algorithm', 'version', 'prefix',
  'suffix', 'header', 'field', 'column', 'path', 'file', 'url', 'endpoint',
  'length', 'size', 'count', 'enabled', 'mode', 'source', 'owner', 'scope',
]);

/** True when a key-like name such as `llm_key` or `openai_key_backup` may hold a credential.
 * @param {any} name
 * @returns {boolean} */
function isSensitiveKeyName(name) {
  const lower = String(name).toLowerCase();
  if (NON_SECRET_KEY_NAMES.has(lower)) return false;
  const segments = lower.split(/[-_]+/).filter(Boolean);
  if (segments.length === 0 || segments[0] === 'key') return false;
  const keyIndex = segments.indexOf('key');
  if (keyIndex < 0) return false;
  // `api_key_policy` names a policy, not a key; `openai_key_backup` is still a
  // credential name because `backup` is not structural.
  return !segments.slice(keyIndex + 1).some((segment) => STRUCTURAL_KEY_TAILS.has(segment));
}

/**
 * True when a value looks like a code reference rather than a credential.
 *
 * `const token = req.headers.authorization` and `token = getToken()` are
 * expressions; redacting them turns a memorable code line into a wrong one.
 * Keep this heuristic deliberately narrow: property chains, function calls,
 * index expressions and declarations stay verbatim. Internal semicolons are
 * treated as credential payload, not as proof of code. Actual credential
 * shapes (digits, known prefixes and quoted random values) are still handled by
 * the explicit rules below.
 *
 * @param {any} value
 * @param {string} [context]
 * @returns {boolean}
 */
function looksLikeCodeReference(value, context = '') {
  const text = String(value).trim();
  if (text === '') return false;
  // Strip a statement terminator before classifying, but do not hide an
  // internal `;`: `req.headers.authorization;` is a code expression, while
  // `abc;Tr0ub4dor&3` is a password. Treating punctuation as an unconditional
  // code marker let both the password and JSON payloads through untouched.
  const codeText = text.replace(/[;,]+$/, '');
  if (codeText.includes(';')) return false;
  if (/[()[\]{}]/.test(codeText)) {
    // Function calls and property/index expressions are code even when the
    // assignment has no declaration keyword (`token = getToken()`).
    if (/^[A-Za-z_$][\w$]*\([^)]*\)$/.test(codeText)) return true;
    if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[[^\]]+\])+$/.test(codeText)) return true;
    return /\b(?:const|let|var|return|await|yield|function|for)\b[^;\n]*$/.test(context);
  }
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(codeText)) return true;
  if (/^[A-Za-z_$][\w$]*$/.test(codeText)) {
    // A bare identifier without digits is only code when the surrounding line
    // declares/returns it. `password=CorrectHorseBattery` is a credential, not
    // a variable just because it is alphabetic.
    return /\b(?:const|let|var|return|await|yield|function|for)\b[^;\n]*$/.test(context);
  }
  return false;
}

const SECRET_RULES = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED:private-key]'],
  // A Cookie/Set-Cookie header carries session tokens; redact the whole value
  // rather than trying to name every cookie. The header may sit after `curl -H`
  // on the same line, so the start is a line boundary or whitespace/quote.
  [/(^|[\s"'])(?:set-)?cookie\s*:\s*([^\r\n"']+)/gi,
    /** @type {(match: string, prefix: string, value: string) => string} */ ((match, prefix, value) => (
      !value.includes('=') && looksLikeCodeReference(value) ? match : `${prefix}[REDACTED:cookie]`
    ))],
  // Azure storage keys are written as `AccountKey=...` inside a connection
  // string, often with no quotes or surrounding key/value punctuation.
  [/\b(accountkey|sharedkey)\s*=\s*[^;\s"']+/gi, '$1=[REDACTED:storage-key]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED:github-token]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED:github-token]'],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, '[REDACTED:npm-token]'],
  [/\bglpat-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED:gitlab-token]'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, '[REDACTED:google-api-key]'],
  [/\bsk_(?:live|test)_[A-Za-z0-9]{10,}\b/g, '[REDACTED:stripe-key]'],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED:api-key]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED:aws-access-key]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED:slack-token]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED:jwt]'],
  // No leading \b: environment-variable style names such as DB_PASSWORD= or
  // MY_SECRET= are adjacent to a word character (_) and would otherwise slip
  // through. Quoted keys come first so `{"api_key": "…"}` sees the closing
  // quote; code references are skipped by looksLikeCodeReference().
  [/(["'])((?:[A-Za-z0-9]{1,64}[_-])*(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key))\1(\s*:\s*)(["'])([^"'\n]{6,})\4/gi,
    /** @type {(match: string, quote: string, name: string, separator: string, valueQuote: string, value: string) => string} */ ((match, quote, name, separator, valueQuote, value) => (
      looksLikeCodeReference(value)
        ? match
        : `${quote}${name}${quote}${separator}${valueQuote}[REDACTED]${valueQuote}`
    ))],
  [/((?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key))(\s*[=:]\s*)(["'])([^"'\n]{6,})\3/gi,
    /** @type {(match: string, name: string, separator: string, quote: string, value: string) => string} */ ((match, name, separator, quote, value) => (
      looksLikeCodeReference(value) ? match : `${name}${separator}${quote}[REDACTED]${quote}`
    ))],
  [/((?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)\s*[=:]\s*)([^\s"',]{6,})/gi,
    /** @type {(match: string, prefix: string, value: string, offset: number, whole: string) => string} */ ((match, prefix, value, offset, whole) => {
      const context = whole.slice(whole.lastIndexOf('\n', offset) + 1, offset);
      return looksLikeCodeReference(value, context) ? match : `${prefix}[REDACTED]`;
    })],
  // A passphrase may be a sentence with spaces, which the word rules above stop
  // at the first token. Redact the rest of the line.
  [/\b(passphrase|passcode)\s*[:=]\s*[^\r\n]+/gi, '$1=[REDACTED]'],
  [/\b([a-z][a-z0-9+.-]*:\/\/[^:@\s/]*):([^@\s/]{3,})@/gi, '$1:[REDACTED]@'],
  // Authorization headers and bearer-style grants. The scheme can sit behind a
  // raw header name or a quoted JSON key (`"authorization": "Bearer ..."`), and
  // the token is the secret even when the key name itself is not in the list
  // above.
  [/\b(authorization\b["']?\s*[:=]\s*["']?)(?:bearer|basic|digest|negotiate|token)\s+[^\s"']{1,}/gi, '$1[REDACTED]'],
  [/\b(bearer|basic|digest|negotiate)\s+(?=[^\s"']*\d)[^\s"']{4,}/gi, '$1 [REDACTED]'],
  // Keys that carry a secret word as one `-`/`_` segment: `x-secret-key`,
  // `client_secret`, `secret_token`. The secret word has to be a segment, so a
  // key that merely mentions a policy after `api_key` (api_key_policy) stays a
  // name, not a credential.
  [/(["'])((?:[A-Za-z0-9]{1,64}[-_])*secret(?:[-_][A-Za-z0-9]{1,64})*)\1(\s*:\s*)(["'])([^"'\n]{1,})\4/gi,
    /** @type {(match: string, quote: string, name: string, separator: string, valueQuote: string, value: string) => string} */ ((match, quote, name, separator, valueQuote, value) => (
      looksLikeCodeReference(value)
        ? match
        : `${quote}${name}${quote}${separator}${valueQuote}[REDACTED]${valueQuote}`
    ))],
  [/((?:[A-Za-z0-9]{1,64}[-_])*secret(?:[-_][A-Za-z0-9]{1,64})*)(\s*[:=]\s*)(["']?)([^"'\s,]{1,})\3/gi,
    /** @type {(match: string, name: string, separator: string, valueQuote: string, value: string, offset: number, whole: string) => string} */ ((match, name, separator, valueQuote, value, offset, whole) => {
      const context = whole.slice(whole.lastIndexOf('\n', offset) + 1, offset);
      return looksLikeCodeReference(value, context) ? match : `${name}${separator}${valueQuote}[REDACTED]${valueQuote}`;
    })],
  // Generic `*_key` names: `llm_key`, `openai_key_backup`, `service_key`.
  // A bare `key` and a few structural names (primary/sort/public key, ...) stay
  // untouched; that trade keeps identifiers readable without letting every
  // provider-specific key name through.
  [/(["']?)((?:[A-Za-z0-9]{1,64}[_-])*key(?:[_-][A-Za-z0-9]{1,64})*)\1(\s*[:=]\s*)(["']?)([^"'\s,]{6,})\4/gi,
    /** @type {(match: string, quote: string, name: string, separator: string, valueQuote: string, value: string, offset: number, whole: string) => string} */ ((match, quote, name, separator, valueQuote, value, offset, whole) => {
      const context = whole.slice(whole.lastIndexOf('\n', offset) + 1, offset);
      return isSensitiveKeyName(name) && !looksLikeCodeReference(value, context)
        ? `${quote}${name}${quote}${separator}${valueQuote}[REDACTED]${valueQuote}`
        : match;
    })],
];

/** Replace recognizable credentials in one string.
 * @param {any} text
 * @returns {string} */
export function redactSecrets(text) {
  let out = String(text ?? '');
  for (const [pattern, replacement] of SECRET_RULES) out = /** @type {any} */ (out.replace)(pattern, replacement);
  return out;
}

/**
 * Deep-copy a JSON value while redacting every string in it. Used for the
 * conversation archive, whose `raw_events` mirror the original messages.
 *
 * The walk has no depth cutoff: a fixed depth silently left deeply nested tool
 * arguments and MCP payloads unredacted. A WeakMap keeps cycles from recursing
 * forever while still returning an independent copy.
 *
 * @param {any} value
 * @returns {any}
 */
export function redactDeep(value) {
  /** @type {WeakMap<object, any>} */
  const seen = new WeakMap();
  /** @param {any} item @returns {any} */
  const walk = (item) => {
    if (typeof item === 'string') return redactSecrets(item);
    if (Array.isArray(item)) {
      if (seen.has(item)) return seen.get(item);
      /** @type {any[]} */
      const out = [];
      seen.set(item, out);
      for (const entry of item) out.push(walk(entry));
      return out;
    }
    if (item !== null && typeof item === 'object') {
      if (seen.has(item)) return seen.get(item);
      /** @type {Record<string, any>} */
      const out = {};
      seen.set(item, out);
      for (const [key, entry] of Object.entries(item)) out[key] = walk(entry);
      return out;
    }
    return item;
  };
  return walk(value);
}
