const NON_SECRET_LITERALS = /^(?:true|false|null|undefined|none|nil|n\/a|yes|no|on|off|auto|optional|required|enabled|disabled|0|1)$/i;
const DOC_OR_CODE_FILE_RE = /\.(?:json|md|txt|mjs|js|cjs|ts|yml|yaml|toml|ini|log|exe|bat|ps1|sh)$/i;
const CREDENTIAL_FIELD = /^(?:authorization|proxy-authorization|cookie|set-cookie|password|passwd|pwd|passphrase|secret|x-api-key|(?:api|access|secret|private)[_-]?key|(?:access[_-]?|refresh[_-]?|auth[_-]?)?token|client[_-]?secret|密码|口令|密钥|令牌)$/i;

/**
 * 常见技术说明/文档占位词白名单（严格克制，绝不放行 Mock/Demo/fixture 等测试样例词）。
 */
const GENERIC_BEARER_WORDS = new Set([
  'authentication',
  'authorization',
  'credentials',
  'credential',
  'header',
  'headers',
  'scheme',
  'schemes',
  'token',
  'tokens',
  'format',
  'prefix',
  'flow',
  'middleware',
  'strategy',
  'placeholder',
  'example',
  'sample',
  'redacted',
  '[已隐藏]',
  '••••',
  '****',
  '...',
]);

const KNOWN_KEY_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|AIza[A-Za-z0-9_-]{35}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;

function isGenericPlaceholder(val) {
  const s = String(val || '').trim();
  if (!s) return false;
  if (/^<[A-Za-z0-9_.-]{1,40}>$/.test(s)) return true;
  return GENERIC_BEARER_WORDS.has(s.toLowerCase());
}

function isCredentialField(key) {
  return CREDENTIAL_FIELD.test(key) || /^[A-Z][A-Z0-9_]*_(?:API_KEY|ACCESS_KEY|SECRET_KEY|PRIVATE_KEY|TOKEN|PASSWORD|CLIENT_SECRET)$/i.test(key);
}

function unquoteScalar(raw) {
  const s = String(raw || '');
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s.trim();
}

// Free-form, user-authored ledger text. Operational diagnostics use fixed messages.
export function redactText(value) {
  return maskCredentials(value, '[已隐藏]', '[已隐藏私钥]');
}

/**
 * 旁路日志与查询预览脱敏：先做凭据脱敏，再额外隐藏邮箱与 11 位手机号，最后折叠空白裁剪长度。
 * @param {string} value
 * @param {number} [maxLen]
 * @returns {string}
 */
export function sanitizeQueryPreview(value, maxLen = 120) {
  const masked = redactText(value)
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[已隐藏邮箱]')
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[已隐藏手机号]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!masked || maxLen <= 0) return '';
  if (masked.length <= maxLen) return masked;
  if (maxLen <= 3) return masked.slice(0, maxLen);
  return masked.slice(0, maxLen - 3).trimEnd() + '...';
}

// 导入器使用临时标记跟踪受影响的条目，先脱敏整篇，再做 Markdown 拆分。
export function maskCredentials(value, mask, keyMask = mask) {
  return String(value ?? '')
    .replace(/-----BEGIN (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----[\s\S]*?(?:-----END [^\n]*?-----|$)/gi, () => keyMask)
    .replace(/(\b[a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/?#]+@/gi, (full, scheme) =>
      full === scheme + '[已隐藏]@' ? full : scheme + mask + '@')
    .replace(/(\b(?:authorization|proxy-authorization)\s*[:=]\s*(?:bearer|basic|digest)\s+)([^\r\n]+)/gi, (full, prefix, rest) => {
      const trimmed = rest.trim();
      const firstWord = trimmed.split(/\s+/)[0] || '';
      if (isGenericPlaceholder(trimmed) || (isGenericPlaceholder(firstWord) && !KNOWN_KEY_RE.test(trimmed) && !/[A-Za-z0-9._~+/=-]{16,}/.test(trimmed.slice(firstWord.length)))) {
        KNOWN_KEY_RE.lastIndex = 0;
        return full;
      }
      KNOWN_KEY_RE.lastIndex = 0;
      return prefix + mask;
    })
    .replace(/(\b(?:set-)?cookie\s*:\s*)([^\r\n]+)/gi, (full, prefix, rest) => {
      const trimmed = rest.trim();
      if (!trimmed || trimmed === '[已隐藏]' || isGenericPlaceholder(trimmed) || NON_SECRET_LITERALS.test(trimmed)) {
        return full;
      }
      return prefix + mask;
    })
    .replace(/(\bbearer\s+)(<[A-Za-z0-9_.-]{1,40}>|[A-Za-z0-9._~+/=-]{12,})/gi, (full, prefix, tok) =>
      isGenericPlaceholder(tok) ? full : prefix + mask)
    .replace(/(^|\s)(--(?:password|passwd|pwd|passphrase|secret|(?:api|access|secret|private)[_-]?key|(?:access[_-]?|refresh[_-]?|auth[_-]?)?token|client[_-]?secret))([= \t]+)(?!--)("(?:\\.|[^"\\])*"|'[^']*'|[^\s]+)/gi,
      (_full, lead, flag, separator) => lead + flag + separator + mask)
    // 配置赋值、带引号的字段或值可明确区分于中文安全讨论。
    .replace(
      /(^|[\s{[(,;])((["']?)(?:api[-_]?key|access[-_]?key|secret(?:[-_]?key)?|(?:access[-_]?|refresh[-_]?|auth[-_]?)?token|password|passwd|pwd|passphrase|密码|口令|密钥|令牌)\3[ \t]*([=:：])[ \t]*)(\[已隐藏\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/gi,
      (full, lead, prefix, keyQuote, separator, rawVal) => {
        if (separator !== '=' && !keyQuote && !/^["']/.test(rawVal)) return full;
        const val = unquoteScalar(rawVal);
        return !val || val === '[已隐藏]' || NON_SECRET_LITERALS.test(val) || /^<[A-Za-z0-9_.-]{1,40}>$/.test(val) ? full : lead + prefix + mask;
      }
    )
    .replace(
      /((?:["']?)(?:api[-_]?key|access[-_]?key|secret(?:[-_]?key)?|(?:access[-_]?|refresh[-_]?|auth[-_]?)?token|password|passwd|pwd|passphrase)["']?\s*[:=]\s*)(\[已隐藏\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&#,;}\]]+)/gi,
      (full, prefix, rawVal) => {
        const val = unquoteScalar(rawVal);
        if (!val || val === '[已隐藏]' || NON_SECRET_LITERALS.test(val) || /^<[A-Za-z0-9_.-]{1,40}>$/.test(val) || /[\u4e00-\u9fff]/.test(val)) {
          return full;
        }
        return prefix + mask;
      }
    )
    .replace(
      /((?:["']?)(?:密码|口令|密钥|令牌)["']?\s*[:=：]\s*)(\[已隐藏\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&#,;}\]]+)/gi,
      (full, prefix, rawVal) => {
        const val = unquoteScalar(rawVal);
        if (
          !val ||
          val === '[已隐藏]' ||
          /[\u4e00-\u9fff]/.test(val) ||
          DOC_OR_CODE_FILE_RE.test(val) ||
          !/^[\x21-\x7e]{8,}$/.test(val) ||
          !/[A-Za-z]/.test(val) ||
          !/[0-9_\-+/=.$!@#%^&*]/.test(val)
        ) {
          return full;
        }
        return prefix + mask;
      }
    )
    .replace(KNOWN_KEY_RE, () => mask);
}

export function redactFields(value) {
  if (typeof value === 'string') {
    // Tool protocols also carry arguments encoded as a JSON string.
    if (/^\s*[\[{]/.test(value)) {
      try {
        const parsed = JSON.parse(value);
        const masked = redactFields(parsed);
        if (JSON.stringify(parsed) !== JSON.stringify(masked)) return JSON.stringify(masked);
      } catch {
        // 普通文本仍按下方自由文本规则处理。
      }
    }
    return redactText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item, i) => {
      const flag = value[i - 1];
      if (typeof item === 'string' && typeof flag === 'string' && flag.startsWith('--') &&
          isCredentialField(flag.slice(2)) && !item.startsWith('--')) return '[已隐藏]';
      return redactFields(item);
    });
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, isCredentialField(key) ? (item === null || typeof item === 'boolean' ? item : '[已隐藏]') : redactFields(item)]));
  }
  return value;
}
