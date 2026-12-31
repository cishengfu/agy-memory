import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import zlib from 'node:zlib';
import { checkedPath, ordinaryFile } from './fs-safe.mjs';
import { redactFields, redactText } from './redact.mjs';
import { getSessionPrivacy, isEnvIncognito } from './session-privacy.mjs';
import {
  atomicRenameSync,
  atomicWriteFile,
  ensureDataGitignore,
  getDataDir,
  getDeviceId,
  readGuestModeState,
  readLedgerConfig,
  sanitizeDeviceId,
  withFileLock,
} from './store.mjs';
import {
  buildIdfWeights,
  clipBlockSafe,
  parseSearchQuery,
  scoreQueryMatch,
  tokenizeText,
} from './text.mjs';
import {
  brainDirectory,
  isConversationId,
  transcriptFile,
  transcriptFullFile,
} from './transcript.mjs';
import { formatLocalISO, normalizePath } from './workspace.mjs';

export const L3_SCHEMA_VERSION = 1;
export const DEFAULT_WORKS_KEEP_PLAIN_DAYS = 7;
export const MIN_WORKS_KEEP_PLAIN_DAYS = 7;
const L3_CURSORS_FILE = 'l3-cursors.json';
const MAX_TRACKED_CURSORS = 2000;
const DATE_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl(\.gz)?$/;
const PLAIN_DATE_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const DATE_STR_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseNonNegSafeInt(raw) {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw >= 0 ? raw : NaN;
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return Number.isSafeInteger(n) && n >= 0 ? n : NaN;
  }
  return NaN;
}

/**
 * 解析 L3 主归档根目录（写入与首选读取）：
 * 优先级 opts.l3Dir > AGY_MEMORY_L3_DIR > config.json.l3ArchiveDir > dataDir。
 * @param {string} [dataDir]
 * @param {{ l3Dir?: string }} [opts]
 * @returns {string}
 */
export function resolveL3Root(dataDir = getDataDir(), opts = {}) {
  const cfg = readLedgerConfig(dataDir);
  const raw =
    (typeof opts.l3Dir === 'string' && opts.l3Dir.trim()) ||
    process.env.AGY_MEMORY_L3_DIR?.trim() ||
    cfg.l3ArchiveDir ||
    dataDir;
  return checkedPath(raw);
}

/**
 * 解析 L3 全量检索根目录列表（主根目录 + 环境变量 AGY_MEMORY_L3_EXTRA_DIRS + config.json.l3ExtraDirs + opts.extraL3Dirs）。
 * 自动过滤不存在或非目录路径并按物理路径去重。
 * @param {string} [dataDir]
 * @param {{ l3Dir?: string, extraL3Dirs?: string[] }} [opts]
 * @returns {string[]}
 */
export function resolveL3SearchRoots(dataDir = getDataDir(), opts = {}) {
  const cfg = readLedgerConfig(dataDir);
  const envExtras = String(process.env.AGY_MEMORY_L3_EXTRA_DIRS || '')
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
  const optExtras = Array.isArray(opts.extraL3Dirs)
    ? opts.extraL3Dirs.map((s) => String(s || '').trim()).filter(Boolean)
    : [];

  const candidates = [];
  try {
    candidates.push(resolveL3Root(dataDir, opts));
  } catch {
    // 主路径无效时允许继续尝试其余候选目录
  }
  if (dataDir) candidates.push(dataDir);
  candidates.push(...envExtras, ...(cfg.l3ExtraDirs || []), ...optExtras);

  const out = [];
  const seen = new Set();
  for (const raw of candidates) {
    try {
      const checked = checkedPath(raw);
      const stat = fs.statSync(checked, { throwIfNoEntry: false });
      if (!stat || !stat.isDirectory()) continue;
      const key = process.platform === 'win32' ? checked.toLowerCase() : checked;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(checked);
    } catch {
      // 忽略非法或不可访问的外部目录
    }
  }
  return out;
}

function normalizeL3Timestamp(rawTs) {
  if (rawTs) {
    const parsed = new Date(rawTs);
    if (Number.isFinite(parsed.getTime())) {
      return formatLocalISO(parsed);
    }
  }
  return formatLocalISO(new Date());
}

/**
 * 以 64KB 固定块流式逐行读取 JSONL（原生支持明文 .jsonl 与压缩 .jsonl.gz），避免大文件整份行数组常驻内存。
 * @param {string} filePath
 * @param {(line: string, lineIndex: number) => boolean | void} onLine 返回 false 时提前终止读取
 */
export function forEachJsonlLine(filePath, onLine, { strict = false } = {}) {
  const checked = ordinaryFile(filePath);
  const isGzip = checked.toLowerCase().endsWith('.gz');

  if (isGzip) {
    let uncompressed;
    try {
      const raw = fs.readFileSync(checked);
      uncompressed = zlib.gunzipSync(raw);
    } catch {
      return;
    }
    const decoder = new StringDecoder('utf8');
    const chunkSize = 64 * 1024;
    let leftover = '';
    let lineIndex = 0;
    let stopped = false;

    for (let offset = 0; offset < uncompressed.length && !stopped; offset += chunkSize) {
      const slice = uncompressed.subarray(offset, Math.min(offset + chunkSize, uncompressed.length));
      const chunk = leftover + decoder.write(slice);
      const lines = chunk.split(/\r?\n/);
      leftover = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (onLine(trimmed, lineIndex++) === false) {
          stopped = true;
          break;
        }
      }
    }
    if (!stopped) {
      const tail = (leftover + decoder.end()).trim();
      if (tail) {
        onLine(tail, lineIndex++);
      }
    }
    return;
  }

  let fd;
  try {
    fd = fs.openSync(checked, 'r');
  } catch (err) {
    if (strict) throw err;
    return;
  }
  const buf = Buffer.allocUnsafe(64 * 1024);
  const decoder = new StringDecoder('utf8');
  let leftover = '';
  let lineIndex = 0;
  let stopped = false;

  try {
    while (!stopped) {
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      const chunk = leftover + decoder.write(buf.subarray(0, bytesRead));
      const lines = chunk.split(/\r?\n/);
      leftover = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (onLine(trimmed, lineIndex++) === false) {
          stopped = true;
          break;
        }
      }
    }
    if (!stopped) {
      const tail = (leftover + decoder.end()).trim();
      if (tail) {
        onLine(tail, lineIndex++);
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

function normalizeCursors(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const convMap = src.conversations && typeof src.conversations === 'object' && !Array.isArray(src.conversations)
    ? src.conversations
    : {};
  const entries = Object.entries(convMap)
    .map(([id, val]) => ({
      id,
      val,
      lastStepIndex: parseNonNegSafeInt(val?.lastStepIndex),
    }))
    .filter((item) => isConversationId(item.id) && item.val && typeof item.val === 'object' && Number.isSafeInteger(item.lastStepIndex))
    .sort((a, b) => (Date.parse(b.val.updatedAt || '') || 0) - (Date.parse(a.val.updatedAt || '') || 0))
    .slice(0, MAX_TRACKED_CURSORS)
    .map((item) => [
      item.id,
      {
        lastStepIndex: item.lastStepIndex,
        updatedAt: typeof item.val.updatedAt === 'string' && item.val.updatedAt ? item.val.updatedAt : formatLocalISO(new Date()),
        ...(Array.isArray(item.val.pendingFull) ? { pendingFull: item.val.pendingFull.filter((p) =>
          p && Number.isSafeInteger(p.stepIndex) && p.stepIndex >= 0 && p.stepIndex <= item.lastStepIndex &&
          typeof p.ts === 'string' && DATE_STR_RE.test(p.ts.slice(0, 10)) &&
          typeof p.deviceId === 'string' && p.deviceId && sanitizeDeviceId(p.deviceId) === p.deviceId) } : {}),
      },
    ]);
  return {
    schemaVersion: L3_SCHEMA_VERSION,
    conversations: Object.fromEntries(entries),
  };
}

/**
 * 读取 L3 增量游标文件 l3-cursors.json（损坏或缺失时安全返回空游标）。
 * @param {string} [dataDir]
 * @param {{ strict?: boolean }} [opts] 解除禁归档时拒绝覆盖读坏的游标表。
 * @returns {{ schemaVersion: number, conversations: Record<string, { lastStepIndex: number, updatedAt: string }> }}
 */
export function readL3Cursors(dataDir = getDataDir(), { strict = false } = {}) {
  const cursorPath = ordinaryFile(checkedPath(dataDir, L3_CURSORS_FILE));
  if (!fs.lstatSync(cursorPath, { throwIfNoEntry: false })) {
    return { schemaVersion: L3_SCHEMA_VERSION, conversations: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(cursorPath, 'utf8'));
    if (strict && (!parsed?.conversations || typeof parsed.conversations !== 'object' || Array.isArray(parsed.conversations))) {
      throw new Error('游标表格式错误');
    }
    return normalizeCursors(parsed);
  } catch {
    if (strict) throw new Error('归档游标读取失败，已保留无痕开关');
    return { schemaVersion: L3_SCHEMA_VERSION, conversations: {} };
  }
}

function writeL3CursorsUnlocked(dataDir, cursors, requiredId) {
  const normalized = normalizeCursors(cursors);
  if (requiredId && !normalized.conversations[requiredId]) throw new Error('无法保存当前归档游标，已保留无痕开关');
  const cursorPath = ordinaryFile(checkedPath(dataDir, L3_CURSORS_FILE));
  atomicWriteFile(cursorPath, JSON.stringify(normalized, null, 2) + '\n');
  return normalized;
}

function transcriptStepIndex(row, lineNum) {
  const step = parseNonNegSafeInt(row.step_index);
  return Number.isSafeInteger(step) ? step : lineNum;
}

// 仅在持有账本锁并解除禁归档时调用。沿用普通游标和原有待补全文，不保存跳过区间或正文。
export function advanceL3CursorUnlocked(dataDir, convId, brainDir) {
  const guest = readGuestModeState(dataDir);
  if (guest.isGuest && (guest.unknownHostIds || guest.hostConversationIds.has(convId))) return;
  const file = ordinaryFile(checkedPath(brainDirectory(brainDir), convId, '.system_generated', 'logs', 'transcript.jsonl'));
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return;
  let lastStepIndex = -1;
  forEachJsonlLine(file, (line, lineNum) => {
    let row;
    try { row = JSON.parse(line); } catch { return; }
    if (row && typeof row === 'object' && !Array.isArray(row)) {
      lastStepIndex = Math.max(lastStepIndex, transcriptStepIndex(row, lineNum));
    }
  }, { strict: true });
  const cursors = readL3Cursors(dataDir, { strict: true });
  const previous = cursors.conversations[convId];
  if (lastStepIndex <= (previous?.lastStepIndex ?? -1)) return;
  cursors.conversations[convId] = { ...previous, lastStepIndex, updatedAt: formatLocalISO(new Date()) };
  writeL3CursorsUnlocked(dataDir, cursors, convId);
}

function extractUserRequestText(rawContent) {
  const text = String(rawContent || '');
  const match = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  return (match ? match[1] : text).trim();
}

function hasNonEmptyValue(val) {
  if (val === undefined || val === null) return false;
  if (typeof val === 'string') return val.trim().length > 0;
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === 'object') return Object.keys(val).length > 0;
  return true;
}

function buildL3RowsForStep(rawRow, stepIndex, ctx, ts) {
  const model = typeof rawRow.model === 'string' ? rawRow.model.trim() : '';
  const type = typeof rawRow.type === 'string' ? rawRow.type.trim() : 'UNKNOWN';
  const source = typeof rawRow.source === 'string' ? rawRow.source.trim() : '';
  const status = typeof rawRow.status === 'string' ? rawRow.status.trim() : '';

  let journalRow = null;
  let worksRow = null;

  if (type === 'USER_INPUT' && typeof rawRow.content === 'string') {
    const userText = extractUserRequestText(rawRow.content);
    if (userText) {
      journalRow = {
        schemaVersion: L3_SCHEMA_VERSION,
        ts,
        stepIndex,
        convId: ctx.convId,
        workspace: ctx.workspace,
        workspacePath: ctx.workspacePath,
        deviceId: ctx.deviceId,
        role: 'user',
        model,
        text: redactFields(userText),
      };
    }
    return { journalRow, worksRow };
  }

  if (type === 'PLANNER_RESPONSE') {
    if (typeof rawRow.content === 'string' && rawRow.content.trim()) {
      journalRow = {
        schemaVersion: L3_SCHEMA_VERSION,
        ts,
        stepIndex,
        convId: ctx.convId,
        workspace: ctx.workspace,
        workspacePath: ctx.workspacePath,
        deviceId: ctx.deviceId,
        role: 'assistant',
        model,
        text: redactFields(rawRow.content.trim()),
      };
    }
    const hasTools = Array.isArray(rawRow.tool_calls) && rawRow.tool_calls.length > 0;
    const hasThinking = hasNonEmptyValue(rawRow.thinking);
    if (hasTools || hasThinking) {
      worksRow = {
        schemaVersion: L3_SCHEMA_VERSION,
        ts,
        stepIndex,
        convId: ctx.convId,
        workspace: ctx.workspace,
        workspacePath: ctx.workspacePath,
        deviceId: ctx.deviceId,
        type,
        ...(source ? { source } : {}),
        ...(status ? { status } : {}),
        ...(model ? { model } : {}),
        ...(hasThinking ? { thinking: redactFields(rawRow.thinking) } : {}),
        ...(hasTools ? { toolCalls: redactFields(rawRow.tool_calls) } : {}),
      };
    }
    return { journalRow, worksRow };
  }

  if (type === 'SYSTEM_MESSAGE') {
    return { journalRow, worksRow };
  }

  const hasTools = Array.isArray(rawRow.tool_calls) && rawRow.tool_calls.length > 0;
  const hasThinking = hasNonEmptyValue(rawRow.thinking);
  const hasContent = hasNonEmptyValue(rawRow.content);
  if (hasTools || hasThinking || hasContent) {
    worksRow = {
      schemaVersion: L3_SCHEMA_VERSION,
      ts,
      stepIndex,
      convId: ctx.convId,
      workspace: ctx.workspace,
      workspacePath: ctx.workspacePath,
      deviceId: ctx.deviceId,
      type,
      ...(source ? { source } : {}),
      ...(status ? { status } : {}),
      ...(model ? { model } : {}),
      ...(hasThinking ? { thinking: redactFields(rawRow.thinking) } : {}),
      ...(hasTools ? { toolCalls: redactFields(rawRow.tool_calls) } : {}),
      ...(hasContent ? { content: redactFields(rawRow.content) } : {}),
    };
  }

  return { journalRow, worksRow };
}

function appendJsonlRowsSafe(filePath, rows) {
  if (!rows || rows.length === 0) return;
  const target = ordinaryFile(filePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const previous = fs.statSync(target, { throwIfNoEntry: false });
  const snapshotLinked = previous && previous.nlink > 1;
  const destination = snapshotLinked
    ? `${target}.${crypto.randomBytes(12).toString('hex')}.tmp`
    : target;
  let ownsCopy = false;
  try {
    if (snapshotLinked) {
      fs.copyFileSync(target, destination, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
      ownsCopy = true;
    }
    const fd = fs.openSync(destination, 'a+', 0o600);
    try {
      const { size } = fs.fstatSync(fd);
      const tail = Buffer.alloc(1);
      if (size) fs.readSync(fd, tail, 0, 1, size - 1);
      const sep = size && tail[0] !== 10 ? '\n' : '';
      const payload = rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
      fs.writeFileSync(fd, sep + payload, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (ownsCopy) {
      atomicRenameSync(destination, target);
      ownsCopy = false;
    }
  } finally {
    if (ownsCopy) {
      try {
        fs.unlinkSync(destination);
      } catch {
        // 忽略清理临时文件失败
      }
    }
  }
}

function collectDeltaFromTranscript(transcriptPath, fullTranscriptPath, lastStepIndex, pendingFull, ctx) {
  const pendingSteps = [];
  const neededFullSteps = new Set();
  let maxStepIndex = lastStepIndex;

  forEachJsonlLine(transcriptPath, (line, lineNum) => {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      return;
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) return;
    const stepIndex = transcriptStepIndex(row, lineNum);
    if (stepIndex <= lastStepIndex && !pendingFull.has(stepIndex)) return;
    if (stepIndex > maxStepIndex) maxStepIndex = stepIndex;
    if (Array.isArray(row.truncated_fields) && row.truncated_fields.length > 0) {
      neededFullSteps.add(stepIndex);
    }
    pendingSteps.push({ stepIndex, row });
  });

  if (pendingSteps.length === 0) {
    return { journalRows: [], worksRows: [], maxStepIndex, waiting: [], resolved: new Set() };
  }

  const fullByStep = new Map();
  if (neededFullSteps.size > 0 && fullTranscriptPath) {
    forEachJsonlLine(fullTranscriptPath, (line, lineNum) => {
      let fullRow;
      try {
        fullRow = JSON.parse(line);
      } catch {
        return;
      }
      if (!fullRow || typeof fullRow !== 'object' || Array.isArray(fullRow)) return;
      const stepIndex = transcriptStepIndex(fullRow, lineNum);
      if (neededFullSteps.has(stepIndex)) {
        fullByStep.set(stepIndex, fullRow);
      }
    });
  }

  const journalRows = [];
  const worksRows = [];
  const waiting = [];
  const resolved = new Set();
  for (const { stepIndex, row } of pendingSteps) {
    const fullRow = fullByStep.get(stepIndex);
    const previous = pendingFull.get(stepIndex);
    const required = Array.isArray(row.truncated_fields)
      ? row.truncated_fields.filter((field) => ['content', 'thinking', 'tool_calls'].includes(field))
      : [];
    const incomplete = row.type !== 'SYSTEM_MESSAGE' && required.some((field) =>
      fullRow?.[field] === undefined || (Array.isArray(fullRow?.truncated_fields) && fullRow.truncated_fields.includes(field)));
    if (previous && incomplete) continue;
    const mergedRow = fullRow
      ? {
          ...row,
          ...(fullRow.content !== undefined ? { content: fullRow.content } : {}),
          ...(fullRow.thinking !== undefined ? { thinking: fullRow.thinking } : {}),
          ...(fullRow.tool_calls !== undefined ? { tool_calls: fullRow.tool_calls } : {}),
        }
      : row;
    const deviceId = previous?.deviceId || ctx.deviceId;
    const ts = previous?.ts || normalizeL3Timestamp(row.created_at || row.ts);
    const { journalRow, worksRow } = buildL3RowsForStep(mergedRow, stepIndex, { ...ctx, deviceId }, ts);
    if (incomplete) {
      waiting.push({ stepIndex, ts, deviceId });
      if (journalRow) journalRow.pendingFull = true;
      if (worksRow) worksRow.pendingFull = true;
    }
    if (previous) {
      resolved.add(stepIndex);
      if (journalRow) journalRow.completesPendingFull = true;
      if (worksRow) worksRow.completesPendingFull = true;
    }
    if (journalRow) journalRows.push(journalRow);
    if (worksRow) worksRows.push(worksRow);
  }

  return { journalRows, worksRows, maxStepIndex, waiting, resolved };
}

// 云同步以同日分片的旧字节为前缀。补全也只能追加；
// 若上次已经追加、只差游标提交，本次直接复用该完整行。
function completeShardRows(target, rows) {
  const replacements = new Map(rows.map((row) => [row.stepIndex, row]));
  const convId = rows[0].convId;
  if (fs.existsSync(target)) forEachJsonlLine(target, (line) => {
    let old;
    try { old = JSON.parse(line); } catch { return; }
    if (old?.convId !== convId || old.completesPendingFull !== true) return;
    const row = replacements.get(old.stepIndex);
    if (row && old.ts === row.ts && old.deviceId === row.deviceId) replacements.delete(old.stepIndex);
  });
  appendJsonlRowsSafe(target, [...replacements.values()]);
}

function writeBookRows(root, book, rows, resolved) {
  const groups = new Map();
  for (const row of rows) {
    const date = String(row.ts || '').slice(0, 10);
    if (!DATE_STR_RE.test(date)) continue;
    const key = `${row.deviceId}/${date}`;
    if (!groups.has(key)) groups.set(key, { device: row.deviceId, date, append: [], complete: [] });
    groups.get(key)[resolved.has(row.stepIndex) ? 'complete' : 'append'].push(row);
  }
  for (const group of groups.values()) {
    const target = checkedPath(root, book, group.device, `${group.date}.jsonl`);
    if (group.complete.length) completeShardRows(ordinaryFile(target), group.complete);
    appendJsonlRowsSafe(target, group.append);
  }
}

/**
 * 按会话增量分流追加原生 transcript.jsonl 到 L3 双册（journal + works），支持干跑预览。
 * @param {string} dataDir
 * @param {{
 *   conversationId: string,
 *   transcriptPath: string,
 *   workspace?: string,
 *   workspacePath?: string,
 *   brainDir?: string,
 *   l3Dir?: string,
 *   deviceId?: string,
 *   dryRun?: boolean
 * }} input
 */
export function syncTranscriptToL3(dataDir = getDataDir(), input = {}) {
  const convId = String(input.conversationId || '').trim();
  if (!isConversationId(convId)) {
    return { ok: false, skipped: true, reason: 'invalid_conversation_id', journalAdded: 0, worksAdded: 0 };
  }

  const blocked = () => isEnvIncognito() || getSessionPrivacy(dataDir, convId).skipArchive;
  const skip = { ok: true, skipped: true, reason: 'skip_archive', journalAdded: 0, worksAdded: 0 };
  if (blocked()) return skip;

  const guestState = readGuestModeState(dataDir);
  if (guestState.isGuest && (guestState.unknownHostIds || guestState.hostConversationIds.has(convId))) {
    return { ok: true, skipped: true, reason: 'guest_host_conversation_excluded', journalAdded: 0, worksAdded: 0 };
  }

  const brainDir = brainDirectory(input.brainDir);
  const safeTranscript = transcriptFile(input.transcriptPath, brainDir, convId);
  if (!safeTranscript) {
    return { ok: false, skipped: true, reason: 'missing_transcript', journalAdded: 0, worksAdded: 0 };
  }

  const safeFullTranscript = transcriptFullFile(safeTranscript, brainDir, convId);
  const cursors = readL3Cursors(dataDir);
  const initialLastStep = Number.isSafeInteger(cursors.conversations[convId]?.lastStepIndex)
    ? cursors.conversations[convId].lastStepIndex
    : -1;

  const deviceId = sanitizeDeviceId(input.deviceId || getDeviceId(dataDir)) || 'default';
  const workspace = String(input.workspace || '').trim() || 'global';
  const workspacePath = normalizePath(input.workspacePath || '');

  const pendingFull = new Map((cursors.conversations[convId]?.pendingFull || []).map((p) => [p.stepIndex, p]));
  const delta = collectDeltaFromTranscript(safeTranscript, safeFullTranscript, initialLastStep, pendingFull, {
    convId,
    workspace,
    workspacePath,
    deviceId,
  });

  if (delta.maxStepIndex <= initialLastStep && !delta.resolved.size) {
    return {
      ok: true,
      convId,
      journalAdded: 0,
      worksAdded: 0,
      lastStepIndex: initialLastStep,
    };
  }

  if (input.dryRun) {
    return {
      ok: true,
      dryRun: true,
      convId,
      journalAdded: delta.journalRows.length,
      worksAdded: delta.worksRows.length,
      lastStepIndex: delta.maxStepIndex,
    };
  }

  const l3Root = resolveL3Root(dataDir, { l3Dir: input.l3Dir });
  ensureDataGitignore(dataDir);

  return withFileLock(dataDir, () => {
    if (blocked()) return skip;
    const lockedCursors = readL3Cursors(dataDir);
    const lockedLastStep = Number.isSafeInteger(lockedCursors.conversations[convId]?.lastStepIndex)
      ? lockedCursors.conversations[convId].lastStepIndex
      : -1;

    const stillPending = new Map((lockedCursors.conversations[convId]?.pendingFull || []).map((p) => [p.stepIndex, p]));
    const resolved = new Set([...delta.resolved].filter((step) => stillPending.has(step)));
    if (delta.maxStepIndex <= lockedLastStep && !resolved.size) {
      return {
        ok: true,
        convId,
        journalAdded: 0,
        worksAdded: 0,
        lastStepIndex: lockedLastStep,
      };
    }

    const shouldWrite = (row) => row.stepIndex > lockedLastStep || resolved.has(row.stepIndex);
    const journalToWrite = delta.journalRows.filter(shouldWrite);
    const worksToWrite = delta.worksRows.filter(shouldWrite);
    writeBookRows(l3Root, 'journal', journalToWrite, resolved);
    writeBookRows(l3Root, 'works', worksToWrite, resolved);

    for (const step of resolved) stillPending.delete(step);
    for (const p of delta.waiting) if (p.stepIndex > lockedLastStep) stillPending.set(p.stepIndex, p);
    const lastStepIndex = Math.max(lockedLastStep, delta.maxStepIndex);
    lockedCursors.conversations[convId] = {
      lastStepIndex,
      updatedAt: formatLocalISO(new Date()),
      ...(stillPending.size ? { pendingFull: [...stillPending.values()] } : {}),
    };
    writeL3CursorsUnlocked(dataDir, lockedCursors);

    return {
      ok: true,
      convId,
      l3Root,
      deviceId,
      journalAdded: journalToWrite.length,
      worksAdded: worksToWrite.length,
      lastStepIndex,
    };
  });
}

function collectL3ShardFiles(roots, books, opts = {}) {
  const dateFrom = typeof opts.dateFrom === 'string' && DATE_STR_RE.test(opts.dateFrom) ? opts.dateFrom : '';
  const dateTo = typeof opts.dateTo === 'string' && DATE_STR_RE.test(opts.dateTo) ? opts.dateTo : '';
  const deviceFilter = opts.deviceId ? sanitizeDeviceId(opts.deviceId) : '';
  const files = [];

  for (const root of roots) {
    for (const book of books) {
      const bookDir = checkedPath(root, book);
      const bookStat = fs.lstatSync(bookDir, { throwIfNoEntry: false });
      if (!bookStat || !bookStat.isDirectory() || bookStat.isSymbolicLink()) continue;

      let devEntries;
      try {
        devEntries = fs.readdirSync(bookDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const devDir of devEntries) {
        if (!devDir.isDirectory() || devDir.isSymbolicLink()) continue;
        const devName = devDir.name;
        if (deviceFilter && devName.toLowerCase() !== deviceFilter.toLowerCase()) continue;
        const fullDevDir = checkedPath(bookDir, devName);
        let dayEntries;
        try {
          dayEntries = fs.readdirSync(fullDevDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const dayFile of dayEntries) {
          if (!dayFile.isFile() || dayFile.isSymbolicLink()) continue;
          const m = DATE_FILE_RE.exec(dayFile.name);
          if (!m) continue;
          const date = m[1];
          if (dateFrom && date < dateFrom) continue;
          if (dateTo && date > dateTo) continue;
          try {
            const fullPath = ordinaryFile(checkedPath(fullDevDir, dayFile.name));
            files.push({
              book,
              deviceId: devName,
              date,
              compressed: Boolean(m[2]),
              filePath: fullPath,
            });
          } catch {
            // 忽略异常条目
          }
        }
      }
    }
  }

  return files.sort((a, b) => {
    const dateCmp = b.date.localeCompare(a.date);
    if (dateCmp !== 0) return dateCmp;
    if (a.book !== b.book) return a.book === 'journal' ? -1 : 1;
    return a.deviceId.localeCompare(b.deviceId);
  });
}

function summarizeWorkContent(row) {
  row = redactFields(row);
  const parts = [];
  if (row.type) parts.push(`步骤类型: ${row.type}${row.status ? ` (${row.status})` : ''}`);
  if (row.model) parts.push(`模型: ${row.model}`);
  if (Array.isArray(row.toolCalls) && row.toolCalls.length > 0) {
    const toolSummary = row.toolCalls
      .map((tc) => {
        const name = tc?.name || tc?.function?.name || tc?.type || 'tool';
        const args = tc?.arguments ?? tc?.args ?? tc?.function?.arguments ?? tc?.input ?? '';
        const argText = typeof args === 'string' ? args : args ? JSON.stringify(args) : '';
        return argText ? `${name}(${argText})` : name;
      })
      .join('；');
    parts.push(`工具调用: ${toolSummary}`);
  }
  if (hasNonEmptyValue(row.thinking)) {
    const thinkText = typeof row.thinking === 'string' ? row.thinking : JSON.stringify(row.thinking);
    parts.push(`思考: ${thinkText}`);
  }
  if (hasNonEmptyValue(row.content)) {
    const contentText = typeof row.content === 'string' ? row.content : JSON.stringify(row.content);
    parts.push(`输出: ${contentText}`);
  }
  return parts.join('\n');
}

// 合并后的同一日记步骤可能保留了两份不同原话。首个版本沿用原 key，
// 仅为同键异文追加摘要；不同根目录里的相同副本仍只显示一次。
function journalVariantKey(firstHashes, key, row) {
  const hash = crypto.createHash('sha256').update(String(row.text ?? '')).digest('hex');
  if (!firstHashes.has(key)) firstHashes.set(key, hash);
  return firstHashes.get(key) === hash ? key : `${key}|${hash}`;
}

function* shardDays(files) {
  let day = [];
  for (const file of files) {
    if (day.length && day[0].date !== file.date) {
      yield day;
      day = [];
    }
    day.push(file);
  }
  if (day.length) yield day;
}

// 同日的本机和外接副本一起读。普通行立即交给读端，只暂存明确的待补全行。
function forEachVisibleDay(files, onRow) {
  const pending = new Map();
  const completed = new Set();
  for (const file of files) {
    forEachJsonlLine(file.filePath, (line) => {
      let row;
      try { row = JSON.parse(line); } catch { return; }
      if (!row || typeof row !== 'object' || Array.isArray(row)) return;
      if (row.pendingFull === true || row.completesPendingFull === true) {
        const key = JSON.stringify([file.book, row.deviceId || file.deviceId, row.convId, row.stepIndex, row.role || row.type, row.ts]);
        if (row.completesPendingFull === true) {
          pending.delete(key);
          completed.add(key);
        } else {
          if (!completed.has(key)) {
            if (!pending.has(key)) pending.set(key, []);
            pending.get(key).push({ file, row });
          }
          return;
        }
      }
      onRow(file, row);
    });
  }
  for (const copies of pending.values()) for (const { file, row } of copies) onRow(file, row);
}

function formatL3EntryDisplay(item, maxItemChars) {
  const rawBody = item.book === 'journal' ? String(item.row.text || '') : summarizeWorkContent(item.row);
  const safeBody = redactText(rawBody);
  const rawLen = safeBody.length;
  const clipped = clipBlockSafe(safeBody, maxItemChars);
  const date = String(item.row.ts || item.date).slice(0, 16).replace('T', ' ');
  const dev = item.row.deviceId || item.deviceId;
  const ws = item.row.workspace || 'global';
  const conv = item.row.convId || '';
  const convShort = conv.length > 8 ? conv.slice(0, 8) : conv;
  const step = item.row.stepIndex ?? '?';
  const roleTag = item.book === 'journal'
    ? (item.row.role === 'user' ? '用户' : `助手${item.row.model ? `/${item.row.model}` : ''}`)
    : `事记:${item.row.type || 'STEP'}`;
  const clipNotice = rawLen > maxItemChars ? `（原文 ${rawLen} 字，已切片）` : '';
  return `- [${date}][${dev}][${ws}][${convShort}#${step}][${roleTag}]${clipNotice}\n  ${clipped.replace(/\n/g, '\n  ')}`;
}

/**
 * 流式检索 L3 双册（journal / works），仅在读出给模型时按预算切片控量。
 * @param {string} [dataDir]
 * @param {{
 *   books?: 'journal' | 'works' | 'both',
 *   query?: string,
 *   workspace?: string,
 *   conversationId?: string,
 *   deviceId?: string,
 *   dateFrom?: string,
 *   dateTo?: string,
 *   limit?: number,
 *   maxItemChars?: number,
 *   maxTotalChars?: number,
 *   l3Dir?: string,
 *   extraL3Dirs?: string[]
 * }} [params]
 */
export function searchL3Books(dataDir = getDataDir(), params = {}) {
  const booksMode = params.books === 'works' || params.books === 'both' ? params.books : 'journal';
  const targetBooks = booksMode === 'both' ? ['journal', 'works'] : [booksMode];
  const query = String(params.query || '').trim();
  const workspaceFilter = String(params.workspace || '').trim().toLowerCase();
  const convFilter = String(params.conversationId || '').trim();
  const limit = Number(params.limit) > 0 ? Math.min(Number(params.limit), 30) : 10;
  const defaultItemChars = booksMode === 'works' ? 600 : 800;
  const maxItemChars = Number(params.maxItemChars) > 0 ? Number(params.maxItemChars) : defaultItemChars;
  const maxTotalChars = Number(params.maxTotalChars) > 0 ? Number(params.maxTotalChars) : 8000;

  const roots = resolveL3SearchRoots(dataDir, {
    l3Dir: params.l3Dir,
    extraL3Dirs: params.extraL3Dirs,
  });
  const files = collectL3ShardFiles(roots, targetBooks, {
    dateFrom: params.dateFrom,
    dateTo: params.dateTo,
    deviceId: params.deviceId,
  });

  if (files.length === 0) {
    return {
      found: false,
      totalMatched: 0,
      shownCount: 0,
      books: targetBooks,
      markdown: `### L3 原话归档检索 (${booksMode})\n暂未找到符合条件的 L3 归档分片。`,
    };
  }

  const { terms, tokens: queryTokens } = parseSearchQuery(query);
  const hasQuery = terms.length > 0 || queryTokens.size > 0;
  const seenKeys = new Set();
  const firstJournalHashes = new Map();
  const candidates = [];
  const maxCandidatePool = hasQuery ? Math.max(limit * 8, 120) : Math.max(limit * 3, 40);
  let lastAcceptedDate = '';

  for (const day of shardDays(files)) {
    // 无关键词检索时文件已按日期倒序排列，收集满更晚日期的候选即可提前结束扫描
    if (!hasQuery && candidates.length >= limit && lastAcceptedDate && day[0].date < lastAcceptedDate) {
      break;
    }

    forEachVisibleDay(day, (fileInfo, row) => {
      if (workspaceFilter && String(row.workspace || '').toLowerCase() !== workspaceFilter) return;
      if (convFilter) {
        const cid = String(row.convId || '');
        if (cid !== convFilter && !cid.startsWith(convFilter)) return;
      }

      const dev = String(row.deviceId || fileInfo.deviceId);
      const key = `${fileInfo.book}|${dev}|${row.convId || ''}|${row.stepIndex ?? ''}|${row.role || row.type || ''}|${row.ts || ''}`;
      const dedupKey = fileInfo.book === 'journal' ? journalVariantKey(firstJournalHashes, key, row) : key;
      if (seenKeys.has(dedupKey)) return;

      const hay = fileInfo.book === 'journal'
        ? [row.workspace, row.convId, row.role, row.model, row.text].join(' ')
        : [row.workspace, row.convId, row.type, row.model, summarizeWorkContent(row)].join(' ');

      if (hasQuery) {
        const preliminary = scoreQueryMatch(hay, terms, queryTokens);
        if (preliminary <= 0) return;
        seenKeys.add(dedupKey);
        candidates.push({
          book: fileInfo.book,
          deviceId: dev,
          date: fileInfo.date,
          row,
          hay,
          docTokens: tokenizeText(hay),
          tsMs: Date.parse(row.ts || '') || 0,
        });
      } else {
        seenKeys.add(dedupKey);
        candidates.push({
          book: fileInfo.book,
          deviceId: dev,
          date: fileInfo.date,
          row,
          hay,
          score: 1,
          tsMs: Date.parse(row.ts || '') || 0,
        });
        if (!lastAcceptedDate || fileInfo.date < lastAcceptedDate) {
          lastAcceptedDate = fileInfo.date;
        }
      }
    });

    if (hasQuery && candidates.length >= maxCandidatePool * 3) {
      // 对超大历史库做轻量 IDF 重排时防止候选池无界增长
      const idf = buildIdfWeights(candidates.map((c) => c.docTokens));
      candidates.sort((a, b) => {
        const sa = scoreQueryMatch(a.hay, terms, queryTokens, [], idf);
        const sb = scoreQueryMatch(b.hay, terms, queryTokens, [], idf);
        if (sb !== sa) return sb - sa;
        return b.tsMs - a.tsMs;
      });
      candidates.length = maxCandidatePool;
    }
  }

  if (candidates.length === 0) {
    return {
      found: false,
      totalMatched: 0,
      shownCount: 0,
      books: targetBooks,
      markdown: `### L3 原话归档检索 (${booksMode})\n未查到匹配的 L3 记录。`,
    };
  }

  let ranked = candidates;
  if (hasQuery) {
    const idf = candidates.length >= 2 ? buildIdfWeights(candidates.map((c) => c.docTokens)) : null;
    ranked = candidates
      .map((c) => ({ ...c, score: scoreQueryMatch(c.hay, terms, queryTokens, [], idf) }))
      .filter((c) => c.score > 0)
      .sort((a, b) => (b.score !== a.score ? b.score - a.score : b.tsMs - a.tsMs));
  } else {
    ranked.sort((a, b) => {
      if (b.tsMs !== a.tsMs) return b.tsMs - a.tsMs;
      return Number(b.row.stepIndex ?? 0) - Number(a.row.stepIndex ?? 0);
    });
  }

  const lines = [];
  let totalChars = 0;
  for (const item of ranked.slice(0, limit)) {
    const entryText = formatL3EntryDisplay(item, maxItemChars);
    if (totalChars + entryText.length > maxTotalChars && lines.length > 0) {
      break;
    }
    lines.push(entryText);
    totalChars += entryText.length + 1;
  }

  const header = `### L3 原话归档检索 (${booksMode}｜展示 ${lines.length}/${ranked.length} 条)`;
  return {
    found: true,
    totalMatched: ranked.length,
    shownCount: lines.length,
    books: targetBooks,
    markdown: redactText(`${header}\n${lines.join('\n')}`),
  };
}

/**
 * 跨设备从 L3 journal/ 回退提取指定 conversationId（支持前缀）的对话原话摘要。
 * 供本机 brain/<convId>/transcript.jsonl 缺失时（例如查看副机/借机会话）无缝接续。
 * @param {string} dataDir
 * @param {string} conversationId
 * @param {{ maxTurns?: number, maxChars?: number, l3Dir?: string, extraL3Dirs?: string[] }} [opts]
 */
export function extractL3ConversationExcerpt(dataDir = getDataDir(), conversationId, opts = {}) {
  const target = String(conversationId || '').trim();
  if (!isConversationId(target)) {
    return { found: false, ambiguous: false, candidates: [], excerpt: '' };
  }

  const maxTurns = Number(opts.maxTurns) > 0 ? Number(opts.maxTurns) : 12;
  const maxChars = Number(opts.maxChars) > 0 ? Number(opts.maxChars) : 4000;
  const roots = resolveL3SearchRoots(dataDir, {
    l3Dir: opts.l3Dir,
    extraL3Dirs: opts.extraL3Dirs,
  });
  const files = collectL3ShardFiles(roots, ['journal']);
  if (files.length === 0) {
    return { found: false, ambiguous: false, candidates: [], excerpt: '' };
  }

  const matchedRows = [];
  const matchedIds = new Set();
  const seenKeys = new Set();
  const firstJournalHashes = new Map();

  for (const day of shardDays(files)) {
    forEachVisibleDay(day, (fileInfo, row) => {
      const cid = String(row.convId || '').trim();
      if (!cid) return;
      if (cid !== target && !cid.startsWith(target)) return;
      matchedIds.add(cid);
      const dev = String(row.deviceId || fileInfo.deviceId);
      const key = journalVariantKey(firstJournalHashes, `${dev}|${cid}|${row.stepIndex ?? ''}|${row.role || ''}|${row.ts || ''}`, row);
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      matchedRows.push({ ...row, deviceId: dev });
    });
  }

  if (matchedRows.length === 0) {
    return { found: false, ambiguous: false, candidates: [], excerpt: '' };
  }

  let chosenId = target;
  if (!matchedIds.has(target)) {
    if (matchedIds.size > 1) {
      return {
        found: false,
        ambiguous: true,
        candidates: [...matchedIds].sort().slice(0, 8),
        excerpt: '',
      };
    }
    chosenId = [...matchedIds][0];
  }

  const rowsForConv = matchedRows
    .filter((r) => r.convId === chosenId)
    .sort((a, b) => {
      const ta = Date.parse(a.ts || '') || 0;
      const tb = Date.parse(b.ts || '') || 0;
      if (ta !== tb) return ta - tb;
      return Number(a.stepIndex ?? 0) - Number(b.stepIndex ?? 0);
    });

  const recent = rowsForConv.slice(-maxTurns);
  const formatted = [];
  let total = 0;
  for (let i = recent.length - 1; i >= 0; i--) {
    const item = recent[i];
    const roleLabel = item.role === 'user' ? '用户' : '助手';
    const shortTs = item.ts ? String(item.ts).slice(0, 10) : '';
    const text = redactText(String(item.text || '').trim());
    if (!text) continue;
    const clippedBody = clipBlockSafe(text, 900);
    const block = `[${roleLabel}${shortTs ? ` ${shortTs}` : ''}] ${clippedBody}`;
    if (total + block.length > maxChars && formatted.length > 0) {
      break;
    }
    formatted.unshift(block);
    total += block.length + 2;
  }

  const lastRow = rowsForConv[rowsForConv.length - 1] || {};
  return {
    found: formatted.length > 0,
    ambiguous: false,
    candidates: [chosenId],
    conversationId: chosenId,
    workspace: String(lastRow.workspace || ''),
    deviceId: String(lastRow.deviceId || ''),
    excerpt: redactText(formatted.join('\n\n')).slice(0, maxChars),
  };
}

/**
 * 统计 L3 双册归档文件数、字节体积、设备列表与外部只读目录挂载状态（只读元数据，不读取正文）。
 * @param {string} [dataDir]
 * @param {{ l3Dir?: string, extraL3Dirs?: string[] }} [opts]
 */
export function getL3ArchiveStats(dataDir = getDataDir(), opts = {}) {
  const cfg = readLedgerConfig(dataDir);
  let primaryRoot = dataDir;
  try {
    primaryRoot = resolveL3Root(dataDir, opts);
  } catch {
    primaryRoot = checkedPath(dataDir);
  }

  const searchRoots = resolveL3SearchRoots(dataDir, opts);
  const envExtras = String(process.env.AGY_MEMORY_L3_EXTRA_DIRS || '')
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
  const optExtras = Array.isArray(opts.extraL3Dirs)
    ? opts.extraL3Dirs.map((s) => String(s || '').trim()).filter(Boolean)
    : [];

  const extraSeen = new Set();
  const extraRoots = [];
  for (const raw of [...envExtras, ...(cfg.l3ExtraDirs || []), ...optExtras]) {
    try {
      const checked = checkedPath(raw);
      const key = process.platform === 'win32' ? checked.toLowerCase() : checked;
      if (extraSeen.has(key)) continue;
      extraSeen.add(key);
      const st = fs.statSync(checked, { throwIfNoEntry: false });
      extraRoots.push({
        path: checked,
        exists: Boolean(st && st.isDirectory()),
      });
    } catch {
      // 忽略非法路径配置
    }
  }

  const files = collectL3ShardFiles(searchRoots, ['journal', 'works']);
  const initBook = () => ({
    files: 0,
    compressedFiles: 0,
    bytes: 0,
    earliestDate: '',
    latestDate: '',
    deviceSet: new Set(),
  });
  const bookMap = {
    journal: initBook(),
    works: initBook(),
  };
  const allDevices = new Set();

  for (const f of files) {
    const bucket = bookMap[f.book];
    if (!bucket) continue;
    let size = 0;
    try {
      size = fs.statSync(f.filePath).size;
    } catch {
      size = 0;
    }
    bucket.files += 1;
    if (f.compressed) bucket.compressedFiles += 1;
    bucket.bytes += size;
    bucket.deviceSet.add(f.deviceId);
    allDevices.add(f.deviceId);
    if (!bucket.earliestDate || f.date < bucket.earliestDate) bucket.earliestDate = f.date;
    if (!bucket.latestDate || f.date > bucket.latestDate) bucket.latestDate = f.date;
  }

  const finalizeBook = (b) => ({
    files: b.files,
    compressedFiles: b.compressedFiles,
    bytes: b.bytes,
    earliestDate: b.earliestDate,
    latestDate: b.latestDate,
    devices: [...b.deviceSet].sort(),
  });

  const journal = finalizeBook(bookMap.journal);
  const works = finalizeBook(bookMap.works);

  return {
    primaryRoot,
    searchRoots,
    extraRoots,
    totalFiles: journal.files + works.files,
    totalBytes: journal.bytes + works.bytes,
    devices: [...allDevices].sort(),
    books: { journal, works },
  };
}

/**
 * 流式分页检索 L3 单册记录（供可视化面板「原话档案」Tab 使用，强制脱敏并切片控量）。
 * @param {string} [dataDir]
 * @param {{
 *   book?: 'journal' | 'works',
 *   query?: string,
 *   workspace?: string,
 *   conversationId?: string,
 *   deviceId?: string,
 *   dateFrom?: string,
 *   dateTo?: string,
 *   page?: number,
 *   pageSize?: number,
 *   previewChars?: number,
 *   maxFullChars?: number,
 *   l3Dir?: string,
 *   extraL3Dirs?: string[]
 * }} [params]
 */
export function queryL3Entries(dataDir = getDataDir(), params = {}) {
  const book = params.book === 'works' ? 'works' : 'journal';
  const query = String(params.query || '').trim();
  const workspaceFilter = String(params.workspace || '').trim().toLowerCase();
  const convFilter = String(params.conversationId || '').trim();
  const page = Number.isFinite(Number(params.page)) && Number(params.page) >= 1
    ? Math.floor(Number(params.page))
    : 1;
  const pageSize = Number.isFinite(Number(params.pageSize)) && Number(params.pageSize) >= 1
    ? Math.min(50, Math.floor(Number(params.pageSize)))
    : 20;
  const previewChars = Number(params.previewChars) > 0 ? Number(params.previewChars) : 240;
  const maxFullChars = Number(params.maxFullChars) > 0 ? Number(params.maxFullChars) : 12000;

  const roots = resolveL3SearchRoots(dataDir, {
    l3Dir: params.l3Dir,
    extraL3Dirs: params.extraL3Dirs,
  });
  const files = collectL3ShardFiles(roots, [book], {
    dateFrom: params.dateFrom,
    dateTo: params.dateTo,
    deviceId: params.deviceId,
  });

  if (files.length === 0) {
    return {
      book,
      page,
      pageSize,
      totalMatched: 0,
      hasMore: false,
      items: [],
    };
  }

  const { terms, tokens: queryTokens } = parseSearchQuery(query);
  const hasQuery = terms.length > 0 || queryTokens.size > 0;
  const seenKeys = new Set();
  const firstJournalHashes = new Map();
  const candidates = [];
  const needCount = page * pageSize + 1;
  const maxCandidatePool = hasQuery ? Math.max(page * pageSize + 40, 300) : needCount;
  let lastAcceptedDate = '';
  let earlyStopped = false;

  for (const day of shardDays(files)) {
    if (!hasQuery && !convFilter && candidates.length >= needCount && lastAcceptedDate && day[0].date < lastAcceptedDate) {
      earlyStopped = true;
      break;
    }

    forEachVisibleDay(day, (fileInfo, row) => {
      if (workspaceFilter && String(row.workspace || '').toLowerCase() !== workspaceFilter) return;
      if (convFilter) {
        const cid = String(row.convId || '');
        if (cid !== convFilter && !cid.startsWith(convFilter)) return;
      }

      const dev = String(row.deviceId || fileInfo.deviceId);
      const key = `${fileInfo.book}|${dev}|${row.convId || ''}|${row.stepIndex ?? ''}|${row.role || row.type || ''}|${row.ts || ''}`;
      const dedupKey = fileInfo.book === 'journal' ? journalVariantKey(firstJournalHashes, key, row) : key;
      if (seenKeys.has(dedupKey)) return;

      const hay = fileInfo.book === 'journal'
        ? [row.workspace, row.convId, row.role, row.model, row.text].join(' ')
        : [row.workspace, row.convId, row.type, row.model, summarizeWorkContent(row)].join(' ');

      if (hasQuery) {
        const preliminary = scoreQueryMatch(hay, terms, queryTokens);
        if (preliminary <= 0) return;
        seenKeys.add(dedupKey);
        candidates.push({
          dedupKey,
          book: fileInfo.book,
          deviceId: dev,
          date: fileInfo.date,
          row,
          hay,
          docTokens: tokenizeText(hay),
          tsMs: Date.parse(row.ts || '') || 0,
        });
      } else {
        seenKeys.add(dedupKey);
        candidates.push({
          dedupKey,
          book: fileInfo.book,
          deviceId: dev,
          date: fileInfo.date,
          row,
          hay,
          score: 1,
          tsMs: Date.parse(row.ts || '') || 0,
        });
        if (!lastAcceptedDate || fileInfo.date < lastAcceptedDate) {
          lastAcceptedDate = fileInfo.date;
        }
      }
    });

    if (hasQuery && candidates.length >= maxCandidatePool * 3) {
      const idf = buildIdfWeights(candidates.map((c) => c.docTokens));
      candidates.sort((a, b) => {
        const sa = scoreQueryMatch(a.hay, terms, queryTokens, [], idf);
        const sb = scoreQueryMatch(b.hay, terms, queryTokens, [], idf);
        if (sb !== sa) return sb - sa;
        return b.tsMs - a.tsMs;
      });
      candidates.length = maxCandidatePool;
    }
  }

  if (candidates.length === 0) {
    return {
      book,
      page,
      pageSize,
      totalMatched: 0,
      hasMore: false,
      items: [],
    };
  }

  let ranked = candidates;
  if (hasQuery) {
    const idf = candidates.length >= 2 ? buildIdfWeights(candidates.map((c) => c.docTokens)) : null;
    ranked = candidates
      .map((c) => ({ ...c, score: scoreQueryMatch(c.hay, terms, queryTokens, [], idf) }))
      .filter((c) => c.score > 0)
      .sort((a, b) => (b.score !== a.score ? b.score - a.score : b.tsMs - a.tsMs));
  } else {
    ranked.sort((a, b) => {
      if (b.tsMs !== a.tsMs) return b.tsMs - a.tsMs;
      return Number(b.row.stepIndex ?? 0) - Number(a.row.stepIndex ?? 0);
    });
  }

  const start = (page - 1) * pageSize;
  const pageSlice = ranked.slice(start, start + pageSize);
  const items = pageSlice.map((item) => {
    const rawBody = item.book === 'journal' ? String(item.row.text || '') : summarizeWorkContent(item.row);
    const safeFull = redactText(rawBody);
    return {
      key: item.dedupKey,
      book: item.book,
      ts: String(item.row.ts || item.date),
      date: item.date,
      deviceId: item.deviceId,
      workspace: String(item.row.workspace || 'global'),
      convId: String(item.row.convId || ''),
      stepIndex: item.row.stepIndex ?? null,
      role: String(item.row.role || ''),
      type: String(item.row.type || ''),
      status: String(item.row.status || ''),
      model: String(item.row.model || ''),
      preview: clipBlockSafe(safeFull, previewChars),
      fullText: clipBlockSafe(safeFull, maxFullChars),
      fullLength: safeFull.length,
      truncated: safeFull.length > maxFullChars,
    };
  });

  return {
    book,
    page,
    pageSize,
    totalMatched: ranked.length,
    countEstimated: earlyStopped,
    hasMore: start + items.length < ranked.length,
    items,
  };
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function isValidCalendarDate(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''));
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(year, month - 1, day);
  return d.getFullYear() === year && d.getMonth() === month - 1 && d.getDate() === day;
}

/**
 * 计算 L3 works/ 保持明文的本地自然日起始边界（与 agy-pocket 近 N 天随行完全同口径）。
 * 例如 now=2026-12-13, keepPlainDays=7 -> 返回 '2026-12-07'；仅严格早于该日期（<= 2026-12-06）才可压缩。
 * @param {number} [keepPlainDays]
 * @param {Date|string|number} [now]
 * @returns {string}
 */
export function computeWorksPlainCutoffDate(keepPlainDays = DEFAULT_WORKS_KEEP_PLAIN_DAYS, now = new Date()) {
  const n = Math.max(MIN_WORKS_KEEP_PLAIN_DAYS, Math.floor(Number(keepPlainDays) || DEFAULT_WORKS_KEEP_PLAIN_DAYS));
  const parsedNow = now !== undefined && now !== null ? new Date(now) : new Date();
  const base = Number.isFinite(parsedNow.getTime()) ? parsedNow : new Date();
  const cutoff = new Date(base.getFullYear(), base.getMonth(), base.getDate() - (n - 1));
  const y = cutoff.getFullYear();
  const m = String(cutoff.getMonth() + 1).padStart(2, '0');
  const d = String(cutoff.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * 对超过保留明文天数（默认 7 天，下限 7 天）的 L3 works/*.jsonl 执行无损 gzip 压缩归档。
 * 严格红线：
 * - 仅操作 works/，绝不触碰 journal/；
 * - 严禁删除任何历史记录（近 7 天内保持明文 .jsonl，兼容 agy-pocket 近 7 天随行与 rclone 同步）；
 * - 写临时 .gz 后强制解压回读校验 SHA-256 100% 一致，再原子提交并清理已验证的明文原件；
 * - 若目标 .jsonl.gz 已存在（如旧日期迟到补全），无损合并原 .gz 与新明文后再重压，一条不丢。
 * @param {string} [dataDir]
 * @param {{
 *   l3Dir?: string,
 *   keepPlainDays?: number,
 *   now?: Date|string|number,
 *   dryRun?: boolean
 * }} [opts]
 */
export function compressOldWorksShards(dataDir = getDataDir(), opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const keepPlainDays = Math.max(
    MIN_WORKS_KEEP_PLAIN_DAYS,
    Math.min(365, Math.floor(Number(opts.keepPlainDays) || DEFAULT_WORKS_KEEP_PLAIN_DAYS))
  );
  const cutoffDate = computeWorksPlainCutoffDate(keepPlainDays, opts.now);
  const l3Root = resolveL3Root(dataDir, { l3Dir: opts.l3Dir });
  const worksDir = checkedPath(l3Root, 'works');
  const worksStat = fs.lstatSync(worksDir, { throwIfNoEntry: false });

  const result = {
    ok: true,
    dryRun,
    l3Root,
    keepPlainDays,
    cutoffDate,
    scannedPlainFiles: 0,
    keptRecentFiles: 0,
    compressedCount: 0,
    beforeBytes: 0,
    afterBytes: 0,
    savedBytes: 0,
    files: [],
    warnings: [],
  };

  if (!worksStat || !worksStat.isDirectory() || worksStat.isSymbolicLink()) {
    return result;
  }

  let devEntries;
  try {
    devEntries = fs.readdirSync(worksDir, { withFileTypes: true });
  } catch {
    return result;
  }

  const candidates = [];
  for (const devDir of devEntries) {
    if (!devDir.isDirectory() || devDir.isSymbolicLink()) continue;
    let fullDevDir;
    try {
      fullDevDir = checkedPath(worksDir, devDir.name);
    } catch {
      continue;
    }
    let dayEntries;
    try {
      dayEntries = fs.readdirSync(fullDevDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dayFile of dayEntries) {
      if (!dayFile.isFile() || dayFile.isSymbolicLink()) continue;
      const m = PLAIN_DATE_FILE_RE.exec(dayFile.name);
      if (!m) continue;
      const date = m[1];
      if (!isValidCalendarDate(date)) continue;
      result.scannedPlainFiles += 1;
      // 严守红线：近 7 天（date >= cutoffDate）保持明文，绝不提前压缩
      if (date >= cutoffDate) {
        result.keptRecentFiles += 1;
        continue;
      }
      try {
        const plainPath = ordinaryFile(checkedPath(fullDevDir, dayFile.name));
        const st = fs.lstatSync(plainPath, { throwIfNoEntry: false });
        if (!st || !st.isFile() || st.isSymbolicLink()) continue;
        candidates.push({
          deviceId: devDir.name,
          date,
          relPath: `${devDir.name}/${dayFile.name}`,
          plainPath,
          gzPath: ordinaryFile(checkedPath(fullDevDir, `${date}.jsonl.gz`)),
          beforeBytes: st.size,
        });
      } catch {
        result.warnings.push(`跳过非常规 works 分片：${devDir.name}/${dayFile.name}`);
      }
    }
  }

  candidates.sort((a, b) => a.date.localeCompare(b.date) || a.deviceId.localeCompare(b.deviceId));

  for (const item of candidates) {
    if (dryRun) {
      result.compressedCount += 1;
      result.beforeBytes += item.beforeBytes;
      result.files.push({
        relPath: item.relPath,
        targetRelPath: `${item.relPath}.gz`,
        date: item.date,
        deviceId: item.deviceId,
        beforeBytes: item.beforeBytes,
        afterBytes: null,
        savedBytes: null,
        mergedExistingGz: fs.existsSync(item.gzPath),
      });
      continue;
    }

    let tmpPath = '';
    try {
      const outcome = withFileLock(dataDir, () => {
        const plainPath = ordinaryFile(item.plainPath);
        const gzPath = ordinaryFile(item.gzPath);
        const plainStat = fs.lstatSync(plainPath, { throwIfNoEntry: false });
        if (!plainStat || !plainStat.isFile() || plainStat.isSymbolicLink()) {
          return { skipped: true };
        }
        const plainBuf = fs.readFileSync(plainPath);
        const existingGzStat = fs.lstatSync(gzPath, { throwIfNoEntry: false });
        let mergedPlainBuf = plainBuf;
        let existingGzBytes = 0;
        let mergedExistingGz = false;

        if (existingGzStat) {
          if (!existingGzStat.isFile() || existingGzStat.isSymbolicLink()) {
            throw new Error(`目标压缩路径非常规文件：${item.relPath}.gz`);
          }
          const prevPlain = zlib.gunzipSync(fs.readFileSync(gzPath));
          existingGzBytes = existingGzStat.size;
          mergedExistingGz = true;
          const needSep = prevPlain.length > 0 && prevPlain[prevPlain.length - 1] !== 10 && plainBuf.length > 0;
          mergedPlainBuf = needSep
            ? Buffer.concat([prevPlain, Buffer.from('\n'), plainBuf])
            : Buffer.concat([prevPlain, plainBuf]);
        }

        const expectedHash = sha256Hex(mergedPlainBuf);
        const gzBuf = zlib.gzipSync(mergedPlainBuf, { level: 6 });

        tmpPath = `${gzPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
        fs.writeFileSync(tmpPath, gzBuf, { mode: 0o600 });

        // 强制回读并解压核验 SHA-256 完全一致，杜绝半截/损坏压缩包
        const verifiedPlain = zlib.gunzipSync(fs.readFileSync(tmpPath));
        if (sha256Hex(verifiedPlain) !== expectedHash) {
          throw new Error(`gzip 完整性校验失败：${item.relPath}`);
        }

        atomicRenameSync(tmpPath, gzPath);
        tmpPath = '';

        const committedStat = fs.lstatSync(gzPath, { throwIfNoEntry: false });
        if (!committedStat || !committedStat.isFile() || committedStat.size !== gzBuf.length) {
          throw new Error(`目标压缩包提交后核验失败：${item.relPath}.gz`);
        }

        // 仅在 .jsonl.gz 已完整原子提交且校验通过后，移除明文副本
        fs.unlinkSync(plainPath);

        const totalBefore = plainStat.size + existingGzBytes;
        const totalAfter = committedStat.size;
        return {
          skipped: false,
          beforeBytes: totalBefore,
          afterBytes: totalAfter,
          savedBytes: Math.max(0, totalBefore - totalAfter),
          mergedExistingGz,
        };
      });

      if (outcome.skipped) continue;
      result.compressedCount += 1;
      result.beforeBytes += outcome.beforeBytes;
      result.afterBytes += outcome.afterBytes;
      result.savedBytes += outcome.savedBytes;
      result.files.push({
        relPath: item.relPath,
        targetRelPath: `${item.relPath}.gz`,
        date: item.date,
        deviceId: item.deviceId,
        beforeBytes: outcome.beforeBytes,
        afterBytes: outcome.afterBytes,
        savedBytes: outcome.savedBytes,
        mergedExistingGz: outcome.mergedExistingGz,
      });
    } catch (err) {
      result.warnings.push(`压缩 ${item.relPath} 失败，已保留原明文：${err?.message || '未知错误'}`);
    } finally {
      if (tmpPath && fs.existsSync(tmpPath)) {
        try { fs.unlinkSync(tmpPath); } catch {}
      }
    }
  }

  return result;
}
