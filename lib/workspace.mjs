import path from 'node:path';

/**
 * 统一规范路径格式：将反斜杠转为正斜杠，并去除末尾多余斜杠（保留根目录如 C:/）。
 * @param {string} p
 * @returns {string}
 */
export function normalizePath(p) {
  if (!p || typeof p !== 'string') return '';
  let out = p.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[A-Za-z]:$/.test(out)) {
    out += '/';
  }
  return out;
}

/**
 * 生成用于路径比较的规范化字符串（Windows 下忽略盘符及大小写差异）。
 * @param {string} p
 * @returns {string}
 */
export function normalizePathForCompare(p) {
  const norm = normalizePath(p);
  if (process.platform === 'win32' || /^[A-Za-z]:\//.test(norm)) {
    return norm.toLowerCase();
  }
  return norm;
}

/**
 * 从 hook payload 或工具参数中提取当前工作区短名与规范路径。
 * @param {{ workspacePaths?: string[], cwd?: string, workspace?: string }} [input]
 * @returns {{ name: string, path: string }}
 */
export function detectWorkspace(input = {}) {
  const explicitName = typeof input.workspace === 'string' ? input.workspace.trim() : '';
  const rawPaths = Array.isArray(input.workspacePaths) ? input.workspacePaths : [];
  const rawPath = rawPaths.find((item) => typeof item === 'string' && item.trim()) ||
    (typeof input.cwd === 'string' ? input.cwd.trim() : '');

  const cleanPath = normalizePath(rawPath);
  if (explicitName) {
    return { name: explicitName, path: cleanPath };
  }
  if (!cleanPath) {
    return { name: 'global', path: '' };
  }

  // 提取最后一段作为人类可读的工作区短名
  const trimmed = cleanPath.replace(/\/+$/, '');
  const parts = trimmed.split('/').filter(Boolean);
  const name = parts.length > 0 ? parts[parts.length - 1] : cleanPath;
  return { name: name || 'global', path: cleanPath };
}

/**
 * 返回带本地时区偏移的 ISO 8601 时间字符串（例如 2026-11-27T17:50:00+08:00）。
 * @param {Date} [date]
 * @returns {string}
 */
export function formatLocalISO(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hour = pad(date.getHours());
  const minute = pad(date.getMinutes());
  const second = pad(date.getSeconds());

  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const offH = pad(Math.floor(absMin / 60));
  const offM = pad(absMin % 60);

  return `${year}-${month}-${day}T${hour}:${minute}:${second}${sign}${offH}:${offM}`;
}

/**
 * 从 ISO 字符串或 Date 提取 YYYY-MM-DD 短日期。
 * @param {string|Date} [input]
 * @returns {string}
 */
export function formatShortDate(input) {
  if (!input) return formatLocalISO(new Date()).slice(0, 10);
  if (input instanceof Date) return formatLocalISO(input).slice(0, 10);
  const str = String(input);
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.slice(0, 10);
  const d = new Date(str);
  return Number.isNaN(d.getTime()) ? str.slice(0, 10) : formatLocalISO(d).slice(0, 10);
}
