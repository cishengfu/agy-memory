import fs from 'node:fs';
import path from 'node:path';
import { checkedPath, ordinaryFile } from './fs-safe.mjs';
import { advanceL3CursorUnlocked } from './l3.mjs';
import { redactText, rejectCredentials } from './redact.mjs';
import { atomicWriteFile, getDataDir, withFileLock } from './store.mjs';
import { isConversationId } from './transcript.mjs';
import { formatLocalISO } from './workspace.mjs';

export const PRIVACY_FILE_NAME = 'session-privacy.json';
export const PRIVACY_TTL_DAYS = 30;
export const PRIVACY_TTL_MS = PRIVACY_TTL_DAYS * 24 * 60 * 60 * 1000;
const MAX_PRIVACY_FILE_BYTES = 1024 * 1024;
const MAX_NOTE_LENGTH = 200;

function resolveNow(now) {
  const d = now !== undefined && now !== null ? new Date(now) : new Date();
  return Number.isFinite(d.getTime()) ? d : new Date();
}

function normalizeConversationId(conversationId) {
  const convId = typeof conversationId === 'string' ? conversationId.trim() : '';
  if (!convId || convId.length > 128 || !isConversationId(convId)) {
    throw new Error('conversationId 格式无效，需为有效会话标识');
  }
  rejectCredentials(convId, '会话标识含可识别凭据，请先移除');
  return convId;
}

function isExpired(updatedAt, nowMs) {
  const ts = Date.parse(String(updatedAt || ''));
  if (!Number.isFinite(ts)) return true;
  return nowMs - ts > PRIVACY_TTL_MS;
}

/**
 * 判断环境变量是否开启全局无痕覆盖。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
export function isEnvIncognito(env = process.env) {
  const raw = env?.AGY_MEMORY_INCOGNITO;
  return raw === '1' || String(raw ?? '').trim().toLowerCase() === 'true';
}

/**
 * 解析原始 sessions 对象并清理超过 30 天或无效条目。
 * @param {unknown} raw
 * @param {number} nowMs
 * @returns {{ sessions: Record<string, { skipInject: boolean, skipArchive: boolean, updatedAt: string, note?: string }>, prunedCount: number }}
 */
function parseAndPruneSessions(raw, nowMs) {
  const sessions = {};
  let prunedCount = 0;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { sessions, prunedCount };
  }
  const source = raw.sessions;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return { sessions, prunedCount };
  }
  for (const [key, entry] of Object.entries(source)) {
    if (!isConversationId(key) || !entry || typeof entry !== 'object' || Array.isArray(entry)) {
      prunedCount += 1;
      continue;
    }
    const skipInject = Boolean(entry.skipInject);
    const skipArchive = Boolean(entry.skipArchive);
    if (!skipInject && !skipArchive) {
      prunedCount += 1;
      continue;
    }
    if (isExpired(entry.updatedAt, nowMs)) {
      prunedCount += 1;
      continue;
    }
    const cleanEntry = {
      skipInject,
      skipArchive,
      updatedAt: String(entry.updatedAt),
    };
    if (typeof entry.note === 'string') {
      const safeNote = redactText(entry.note.trim().replace(/\s+/g, ' ')).slice(0, MAX_NOTE_LENGTH);
      if (safeNote) cleanEntry.note = safeNote;
    }
    sessions[key] = cleanEntry;
  }
  return { sessions, prunedCount };
}

/**
 * 严格只读安全读取隐私控制表：跳过符号链接、异常文件或损坏 JSON，绝不抛出异常阻断 Hook。
 * @param {string} dataDir
 * @param {number} nowMs
 */
function readPrivacySessionsSafe(dataDir, nowMs) {
  try {
    const filePath = ordinaryFile(checkedPath(dataDir, PRIVACY_FILE_NAME));
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_PRIVACY_FILE_BYTES) {
      return {};
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parseAndPruneSessions(parsed, nowMs).sessions;
  } catch {
    return {};
  }
}

/**
 * 在写入前读取现有控制表（严格拒绝符号链接或非常规文件；普通文件若 JSON 损坏则从空表重建）。
 * @param {string} filePath
 * @param {number} nowMs
 */
function readPrivacySessionsForWrite(filePath, nowMs) {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat) {
    return { existedFile: false, sessions: {}, prunedCount: 0 };
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error('需要普通文件');
  }
  if (stat.size > MAX_PRIVACY_FILE_BYTES) {
    return { existedFile: true, sessions: {}, prunedCount: 0 };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const { sessions, prunedCount } = parseAndPruneSessions(parsed, nowMs);
    return { existedFile: true, sessions, prunedCount };
  } catch {
    return { existedFile: true, sessions: {}, prunedCount: 0 };
  }
}

/**
 * 严格只读查询单个会话的无痕/隐私开关状态（优先受环境变量 AGY_MEMORY_INCOGNITO 覆盖）。
 * @param {string} [dataDir]
 * @param {string} [conversationId]
 * @param {{ now?: Date|string|number, env?: NodeJS.ProcessEnv }} [opts]
 * @returns {{ skipInject: boolean, skipArchive: boolean, incognito: boolean, source: 'env'|'session'|'none', updatedAt?: string, note?: string }}
 */
export function getSessionPrivacy(dataDir = getDataDir(), conversationId = '', opts = {}) {
  if (isEnvIncognito(opts.env)) {
    return { skipInject: true, skipArchive: true, incognito: true, source: 'env' };
  }
  const convId = typeof conversationId === 'string' ? conversationId.trim() : '';
  if (!convId || convId.length > 128 || !isConversationId(convId)) {
    return { skipInject: false, skipArchive: false, incognito: false, source: 'none' };
  }
  const nowMs = resolveNow(opts.now).getTime();
  const sessions = readPrivacySessionsSafe(dataDir, nowMs);
  const entry = sessions[convId];
  if (!entry) {
    return { skipInject: false, skipArchive: false, incognito: false, source: 'none' };
  }
  return {
    skipInject: Boolean(entry.skipInject),
    skipArchive: Boolean(entry.skipArchive),
    incognito: Boolean(entry.skipInject && entry.skipArchive),
    source: 'session',
    updatedAt: entry.updatedAt,
    ...(entry.note ? { note: entry.note } : {}),
  };
}

/**
 * 设置单会话的无痕/隐私开关，并在写入时自动清理超过 30 天的过期条目。
 * - 若传入 incognito 布尔值，同时作用于 skipInject 与 skipArchive（显式传入的 skipInject/skipArchive 优先级更高）。
 * - 若最终 skipInject 与 skipArchive 均为 false，直接删除该会话条目以保持文件精简。
 * @param {string} [dataDir]
 * @param {{ conversationId: string, incognito?: boolean, skipInject?: boolean, skipArchive?: boolean, note?: string }} input
 * @param {{ now?: Date|string|number, brainDir?: string }} [opts]
 */
export function setSessionPrivacy(dataDir = getDataDir(), input = {}, opts = {}) {
  const convId = normalizeConversationId(input?.conversationId);
  let hasNoteArg = false;
  let noteValue = '';
  if (Object.hasOwn(input || {}, 'note') && input.note !== undefined && input.note !== null) {
    if (typeof input.note !== 'string') {
      throw new Error('note 必须为字符串');
    }
    hasNoteArg = true;
    const trimmed = input.note.trim().replace(/\s+/g, ' ');
    if (trimmed) {
      rejectCredentials(trimmed, '隐私备注 note 含可识别凭据，请移除后重试');
      noteValue = trimmed.slice(0, MAX_NOTE_LENGTH);
    }
  }

  const nowDate = resolveNow(opts.now);
  const nowMs = nowDate.getTime();
  const nowIso = formatLocalISO(nowDate);

  return withFileLock(dataDir, () => {
    const filePath = ordinaryFile(checkedPath(dataDir, PRIVACY_FILE_NAME));
    const { sessions, prunedCount } = readPrivacySessionsForWrite(filePath, nowMs);
    const prev = sessions[convId];

    const baseInject = typeof input?.incognito === 'boolean' ? input.incognito : Boolean(prev?.skipInject);
    const baseArchive = typeof input?.incognito === 'boolean' ? input.incognito : Boolean(prev?.skipArchive);
    const skipInject = typeof input?.skipInject === 'boolean' ? input.skipInject : baseInject;
    const skipArchive = typeof input?.skipArchive === 'boolean' ? input.skipArchive : baseArchive;

    if (prev?.skipArchive && !skipArchive) advanceL3CursorUnlocked(dataDir, convId, opts.brainDir);

    let removed = false;
    let finalNote = '';
    if (!skipInject && !skipArchive) {
      if (Object.hasOwn(sessions, convId)) {
        delete sessions[convId];
      }
      removed = true;
    } else {
      finalNote = hasNoteArg ? noteValue : prev?.note || '';
      sessions[convId] = {
        skipInject,
        skipArchive,
        updatedAt: nowIso,
        ...(finalNote ? { note: finalNote } : {}),
      };
    }

    const payload = {
      schemaVersion: 1,
      sessions,
    };
    atomicWriteFile(filePath, JSON.stringify(payload, null, 2) + '\n');

    return {
      ok: true,
      conversationId: convId,
      skipInject,
      skipArchive,
      incognito: skipInject && skipArchive,
      removed,
      updatedAt: nowIso,
      ...(finalNote ? { note: finalNote } : {}),
      prunedCount,
    };
  });
}

/**
 * 清除指定会话的无痕/隐私开关条目，并顺带清理超过 30 天的过期项。
 * @param {string} [dataDir]
 * @param {string} conversationId
 * @param {{ now?: Date|string|number, brainDir?: string }} [opts]
 */
export function clearSessionPrivacy(dataDir = getDataDir(), conversationId, opts = {}) {
  const convId = normalizeConversationId(conversationId);
  const nowMs = resolveNow(opts.now).getTime();

  return withFileLock(dataDir, () => {
    const filePath = ordinaryFile(checkedPath(dataDir, PRIVACY_FILE_NAME));
    const { existedFile, sessions, prunedCount } = readPrivacySessionsForWrite(filePath, nowMs);
    const existed = Object.hasOwn(sessions, convId);
    if (existed) {
      if (sessions[convId].skipArchive) advanceL3CursorUnlocked(dataDir, convId, opts.brainDir);
      delete sessions[convId];
    }
    if (existedFile && (existed || prunedCount > 0)) {
      atomicWriteFile(filePath, JSON.stringify({ schemaVersion: 1, sessions }, null, 2) + '\n');
    }
    return {
      ok: true,
      conversationId: convId,
      existed,
      prunedCount,
    };
  });
}

/**
 * 严格只读列出当前未过期的隐私/无痕受控会话（按 updatedAt 倒序）。
 * @param {string} [dataDir]
 * @param {{ now?: Date|string|number }} [opts]
 * @returns {Array<{ conversationId: string, skipInject: boolean, skipArchive: boolean, incognito: boolean, updatedAt: string, note?: string }>}
 */
export function listSessionPrivacy(dataDir = getDataDir(), opts = {}) {
  const nowMs = resolveNow(opts.now).getTime();
  const sessions = readPrivacySessionsSafe(dataDir, nowMs);
  return Object.entries(sessions)
    .map(([conversationId, entry]) => ({
      conversationId,
      skipInject: Boolean(entry.skipInject),
      skipArchive: Boolean(entry.skipArchive),
      incognito: Boolean(entry.skipInject && entry.skipArchive),
      updatedAt: entry.updatedAt,
      ...(entry.note ? { note: entry.note } : {}),
    }))
    .sort((a, b) => {
      const ta = Date.parse(a.updatedAt || '') || 0;
      const tb = Date.parse(b.updatedAt || '') || 0;
      if (tb !== ta) return tb - ta;
      return a.conversationId.localeCompare(b.conversationId);
    });
}
