const NON_SECRET_LITERALS = /^(?:true|false|null|undefined|none|nil|n\/a|yes|no|on|off|auto|optional|required|enabled|disabled|0|1)$/i;
const DOC_OR_CODE_FILE_RE = /\.(?:json|md|txt|mjs|js|cjs|ts|yml|yaml|toml|ini|log|exe|bat|ps1|sh)$/i;

function unquoteScalar(raw) {
  const s = String(raw || '');
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s.trim();
}

// Free-form, user-authored ledger text. Operational diagnostics use fixed messages.
export function redactText(value) {
  return String(value ?? '')
    .replace(/-----BEGIN (?:[A-Z0-9 ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----[\s\S]*?(?:-----END [^\n]*?-----|$)/gi, '[已隐藏私钥]')
    .replace(/(\b[a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/?#]+@/gi, '$1[已隐藏]@')
    .replace(/(\b(?:authorization|proxy-authorization)\s*[:=]\s*)(?:bearer|basic|digest)\s+[^\r\n]+/gi, '$1[已隐藏]')
    .replace(/(\bbearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[已隐藏]')
    .replace(
      /((?:["']?)(?:api[-_]?key|access[-_]?key|secret(?:[-_]?key)?|(?:access[-_]?|refresh[-_]?|auth[-_]?)?token|password|passwd|pwd|passphrase)["']?\s*[:=]\s*)(\[已隐藏\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&#,;}\]]+)/gi,
      (full, prefix, rawVal) => {
        const val = unquoteScalar(rawVal);
        if (!val || val === '[已隐藏]' || NON_SECRET_LITERALS.test(val) || /[\u4e00-\u9fff]/.test(val)) {
          return full;
        }
        return `${prefix}[已隐藏]`;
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
        return `${prefix}[已隐藏]`;
      }
    )
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{35}|AKIA[A-Z0-9]{16})\b/g, '[已隐藏]');
}

export function redactFields(value) {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(redactFields);
  if (value && typeof value === 'object') {
    const secret = /^(?:authorization|proxy-authorization|password|passwd|pwd|passphrase|(?:(?:api|access|secret)[_-]?key)|(?:access[_-]?|refresh[_-]?|auth[_-]?)?token|client[_-]?secret|密码|口令|密钥|令牌)$/i;
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, secret.test(key) ? (item === null || typeof item === 'boolean' ? item : '[已隐藏]') : redactFields(item)]));
  }
  return value;
}
