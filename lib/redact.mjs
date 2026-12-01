const NON_SECRET_LITERALS = /^(?:true|false|null|undefined|none|nil|n\/a|yes|no|on|off|auto|optional|required|enabled|disabled|0|1)$/i;
const DOC_OR_CODE_FILE_RE = /\.(?:json|md|txt|mjs|js|cjs|ts|yml|yaml|toml|ini|log|exe|bat|ps1|sh)$/i;
const CREDENTIAL_FIELD = /^(?:authorization|proxy-authorization|password|passwd|pwd|passphrase|secret|x-api-key|(?:api|access|secret|private)[_-]?key|(?:access[_-]?|refresh[_-]?|auth[_-]?)?token|client[_-]?secret|密码|口令|密钥|令牌)$/i;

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

// 导入器使用临时标记跟踪受影响的条目，先脱敏整篇，再做 Markdown 拆分。
export function maskCredentials(value, mask, keyMask = mask) {
  return String(value ?? '')
    .replace(/-----BEGIN (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----[\s\S]*?(?:-----END [^\n]*?-----|$)/gi, () => keyMask)
    .replace(/(\b[a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/?#]+@/gi, (full, scheme) =>
      full === scheme + '[已隐藏]@' ? full : scheme + mask + '@')
    .replace(/(\b(?:authorization|proxy-authorization)\s*[:=]\s*)(?:bearer|basic|digest)\s+[^\r\n]+/gi, (_full, prefix) => prefix + mask)
    .replace(/(\bbearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, (_full, prefix) => prefix + mask)
    .replace(/(^|\s)(--(?:password|passwd|pwd|passphrase|secret|(?:api|access|secret|private)[_-]?key|(?:access[_-]?|refresh[_-]?|auth[_-]?)?token|client[_-]?secret))([= \t]+)(?!--)("(?:\\.|[^"\\])*"|'[^']*'|[^\s]+)/gi,
      (_full, lead, flag, separator) => lead + flag + separator + mask)
    // 配置赋值、带引号的字段或值可明确区分于中文安全讨论。
    .replace(
      /(^|[\s{[(,;])((["']?)(?:api[-_]?key|access[-_]?key|secret(?:[-_]?key)?|(?:access[-_]?|refresh[-_]?|auth[-_]?)?token|password|passwd|pwd|passphrase|密码|口令|密钥|令牌)\3[ \t]*([=:：])[ \t]*)(\[已隐藏\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/gi,
      (full, lead, prefix, keyQuote, separator, rawVal) => {
        if (separator !== '=' && !keyQuote && !/^["']/.test(rawVal)) return full;
        const val = unquoteScalar(rawVal);
        return !val || val === '[已隐藏]' || NON_SECRET_LITERALS.test(val) ? full : lead + prefix + mask;
      }
    )
    .replace(
      /((?:["']?)(?:api[-_]?key|access[-_]?key|secret(?:[-_]?key)?|(?:access[-_]?|refresh[-_]?|auth[-_]?)?token|password|passwd|pwd|passphrase)["']?\s*[:=]\s*)(\[已隐藏\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&#,;}\]]+)/gi,
      (full, prefix, rawVal) => {
        const val = unquoteScalar(rawVal);
        if (!val || val === '[已隐藏]' || NON_SECRET_LITERALS.test(val) || /[\u4e00-\u9fff]/.test(val)) {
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
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{35}|AKIA[A-Z0-9]{16})\b/g, () => mask);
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
