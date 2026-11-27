import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { formatLocalISO, formatShortDate, normalizePath } from './workspace.mjs';

const PREFERENCES_TEMPLATE = `# 跨工作区协作偏好

<!-- 由 agy-memory 维护：记录长期稳定的沟通方式、工作习惯与通用约定，不写单项目临时细节 -->
`;

const PROJECTS_TEMPLATE = `# 跨工作区项目地图

<!-- 由 agy-memory 维护：每个工作区保留简洁一节（当前状态、关键经验与踩坑、路径） -->
`;

/**
 * 获取记忆账本根目录，优先读取环境变量 AGY_MEMORY_HOME。
 * @returns {string}
 */
export function getDataDir() {
  const custom = process.env.AGY_MEMORY_HOME?.trim();
  return custom ? path.resolve(custom) : path.join(os.homedir(), '.agy-memory');
}

/**
 * 原子写文件：写入同目录临时文件后 rename 替换，带 Windows 短暂锁冲突重试。
 * @param {string} filePath
 * @param {string} content
 */
export function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;

  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        lastErr = err;
        // Windows 文件瞬时占用时稍作等待重试
        if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') && attempt < 2) {
          const waitUntil = Date.now() + 25 * (attempt + 1);
          while (Date.now() < waitUntil) {
            // 短暂忙等，避免引入异步依赖导致同步接口变化
          }
          continue;
        }
        throw err;
      }
    }
    if (lastErr) throw lastErr;
  } finally {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // 忽略清理临时文件失败
      }
    }
  }
}

/**
 * 判断账本目录中是否已存在实质性的用户记忆数据（用于老用户升级保护，避免误触发首次引导）。
 * @param {string} dataDir
 * @returns {boolean}
 */
export function hasExistingUserData(dataDir) {
  const prefFile = path.join(dataDir, 'preferences.md');
  if (fs.existsSync(prefFile) && stripTemplateNoise(fs.readFileSync(prefFile, 'utf8'))) {
    return true;
  }
  const projFile = path.join(dataDir, 'projects.md');
  if (fs.existsSync(projFile) && stripTemplateNoise(fs.readFileSync(projFile, 'utf8'))) {
    return true;
  }
  const memFile = path.join(dataDir, 'memories.jsonl');
  if (fs.existsSync(memFile) && readJsonl(memFile).length > 0) {
    return true;
  }
  const sessFile = path.join(dataDir, 'sessions.jsonl');
  if (fs.existsSync(sessFile) && readJsonl(sessFile).length > 0) {
    return true;
  }
  return false;
}

/**
 * 安全读取 state.json 状态文件（预留版本迁移与多端扩展状态位）。
 * @param {string} [dataDir]
 * @returns {{ schemaVersion: number, onboardingShown: boolean, onboardingShownAt?: string }}
 */
export function readState(dataDir = getDataDir()) {
  const statePath = path.join(dataDir, 'state.json');
  if (!fs.existsSync(statePath)) {
    return { schemaVersion: 1, onboardingShown: false };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      return {
        schemaVersion: Number(parsed.schemaVersion) || 1,
        onboardingShown: Boolean(parsed.onboardingShown),
        ...(parsed.onboardingShownAt ? { onboardingShownAt: String(parsed.onboardingShownAt) } : {}),
      };
    }
  } catch {
    // 损坏时返回默认状态，避免阻塞会话启动
  }
  return { schemaVersion: 1, onboardingShown: false };
}

/**
 * 原子写入 state.json。
 * @param {string} dataDir
 * @param {object} state
 */
export function writeState(dataDir = getDataDir(), state = {}) {
  const next = {
    schemaVersion: 1,
    onboardingShown: Boolean(state.onboardingShown),
    ...(state.onboardingShownAt ? { onboardingShownAt: String(state.onboardingShownAt) } : {}),
  };
  atomicWriteFile(path.join(dataDir, 'state.json'), JSON.stringify(next, null, 2) + '\n');
  return next;
}

/**
 * 标记首次会话引导已完成展示。
 * @param {string} [dataDir]
 */
export function markOnboardingShown(dataDir = getDataDir()) {
  const prev = readState(dataDir);
  return writeState(dataDir, {
    ...prev,
    schemaVersion: 1,
    onboardingShown: true,
    onboardingShownAt: formatLocalISO(new Date()),
  });
}

/**
 * 幂等初始化账本目录、4 个基础文件与 state.json，绝不覆盖已有数据。
 * @param {string} [dataDir]
 */
export function ensureStore(dataDir = getDataDir()) {
  fs.mkdirSync(dataDir, { recursive: true });

  const defaults = [
    ['preferences.md', PREFERENCES_TEMPLATE],
    ['projects.md', PROJECTS_TEMPLATE],
    ['memories.jsonl', ''],
    ['sessions.jsonl', ''],
  ];

  for (const [name, initial] of defaults) {
    const full = path.join(dataDir, name);
    if (!fs.existsSync(full)) {
      atomicWriteFile(full, initial);
    }
  }

  const statePath = path.join(dataDir, 'state.json');
  if (!fs.existsSync(statePath)) {
    const alreadyHasData = hasExistingUserData(dataDir);
    writeState(dataDir, {
      schemaVersion: 1,
      onboardingShown: alreadyHasData,
      ...(alreadyHasData ? { onboardingShownAt: formatLocalISO(new Date()) } : {}),
    });
  }
  return dataDir;
}

/**
 * 安全读取 JSONL 文件，跳过空行与损坏行。
 * @param {string} filePath
 * @returns {Array<object>}
 */
export function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8');
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        rows.push(parsed);
      }
    } catch {
      // 跳过损坏行，保证账本整体可读
    }
  }
  return rows;
}

/**
 * 原子写入 JSONL 文件。
 * @param {string} filePath
 * @param {Array<object>} rows
 */
export function writeJsonl(filePath, rows) {
  const text = rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length > 0 ? '\n' : '');
  atomicWriteFile(filePath, text);
}

/**
 * 清理 Markdown 文件中的模板 HTML 注释和首部一级标题，提取实质内容。
 * @param {string} raw
 * @returns {string}
 */
export function stripTemplateNoise(raw) {
  if (!raw) return '';
  const withoutComments = raw.replace(/<!--[\s\S]*?-->/g, '');
  const lines = withoutComments
    .split(/\r?\n/)
    .filter((line, idx) => !(idx === 0 && /^#\s+/.test(line.trim())));
  return lines.join('\n').trim();
}

/**
 * 读取 preferences.md 原文。
 * @param {string} [dataDir]
 * @returns {string}
 */
export function readPreferences(dataDir = getDataDir()) {
  ensureStore(dataDir);
  return fs.readFileSync(path.join(dataDir, 'preferences.md'), 'utf8');
}

/**
 * 新增或去重更新长期偏好条。
 * @param {string} dataDir
 * @param {{ summary: string, detail?: string, tags?: string[] }} input
 */
export function upsertPreference(dataDir = getDataDir(), input) {
  ensureStore(dataDir);
  const summary = String(input?.summary || '').trim().replace(/\s+/g, ' ');
  if (!summary) {
    throw new Error('偏好内容 summary 不能为空');
  }
  const detail = String(input?.detail || '').trim().replace(/\s+/g, ' ');
  const dateStr = formatShortDate(new Date());
  const filePath = path.join(dataDir, 'preferences.md');
  const current = fs.readFileSync(filePath, 'utf8');

  const lineContent = detail
    ? `- ${summary} — ${detail}（更新：${dateStr}）`
    : `- ${summary}（更新：${dateStr}）`;

  const lines = current.split(/\r?\n/);
  const normSummary = summary.toLowerCase();
  let replaced = false;

  const updatedLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('- ')) return line;
    // 提取已有条目的核心文本（去掉尾部日期与说明）做去重匹配
    const body = trimmed
      .slice(2)
      .replace(/（更新：\d{4}-\d{2}-\d{2}）$/, '')
      .split(' — ')[0]
      .trim()
      .toLowerCase();
    if (body === normSummary) {
      replaced = true;
      return lineContent;
    }
    return line;
  });

  if (!replaced) {
    // 保留尾部换行整洁
    while (updatedLines.length > 0 && updatedLines[updatedLines.length - 1] === '') {
      updatedLines.pop();
    }
    updatedLines.push(lineContent);
  }

  atomicWriteFile(filePath, updatedLines.join('\n') + '\n');
  return { ok: true, action: replaced ? 'updated' : 'added', summary, line: lineContent };
}

/**
 * 读取 projects.md 原文。
 * @param {string} [dataDir]
 * @returns {string}
 */
export function readProjects(dataDir = getDataDir()) {
  ensureStore(dataDir);
  return fs.readFileSync(path.join(dataDir, 'projects.md'), 'utf8');
}

/**
 * 原地更新或新增指定工作区在 projects.md 中的唯一一节。
 * @param {string} dataDir
 * @param {{ workspace: string, workspacePath?: string, summary: string, detail?: string }} input
 */
export function upsertProject(dataDir = getDataDir(), input) {
  ensureStore(dataDir);
  const workspace = String(input?.workspace || '').trim() || 'global';
  const summary = String(input?.summary || '').trim();
  if (!summary) {
    throw new Error('项目地图更新 summary 不能为空');
  }
  const detail = String(input?.detail || '').trim();
  const cleanPath = normalizePath(input?.workspacePath || '');
  const updatedStr = formatLocalISO(new Date()).slice(0, 16).replace('T', ' ');

  const sectionLines = [
    `## [${workspace}]`,
    `- **现状**：${summary}`,
  ];
  if (detail) {
    sectionLines.push(`- **关键经验/坑**：${detail}`);
  }
  if (cleanPath) {
    sectionLines.push(`- **路径**：\`${cleanPath}\``);
  }
  sectionLines.push(`- **更新时间**：${updatedStr}`);
  const newBlock = sectionLines.join('\n');

  const filePath = path.join(dataDir, 'projects.md');
  const raw = fs.readFileSync(filePath, 'utf8');
  const headerTarget = `## [${workspace}]`;

  const lines = raw.split(/\r?\n/);
  const startIdx = lines.findIndex((line) => line.trim() === headerTarget);

  let nextText = '';
  if (startIdx >= 0) {
    let endIdx = lines.length;
    for (let i = startIdx + 1; i < lines.length; i++) {
      if (/^##\s+\[/.test(lines[i].trim())) {
        endIdx = i;
        break;
      }
    }
    const before = lines.slice(0, startIdx);
    const after = lines.slice(endIdx);
    const merged = [...before, newBlock, '', ...after]
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trimEnd();
    nextText = merged + '\n';
  } else {
    const trimmed = raw.trimEnd();
    nextText = (trimmed ? `${trimmed}\n\n${newBlock}` : newBlock) + '\n';
  }

  atomicWriteFile(filePath, nextText);
  return { ok: true, action: startIdx >= 0 ? 'updated' : 'added', workspace, block: newBlock };
}

/**
 * 生成唯一的记忆条目 ID。
 * @returns {string}
 */
function createMemoryId() {
  const datePart = formatShortDate(new Date()).replace(/-/g, '');
  const randPart = crypto.randomBytes(3).toString('hex');
  return `mem-${datePart}-${randPart}`;
}

/**
 * 追加一条长期记忆条目（经验/决定/踩坑），支持 supersedes 声明替代旧条目。
 * @param {string} dataDir
 * @param {object} input
 */
export function addMemory(dataDir = getDataDir(), input) {
  ensureStore(dataDir);
  const summary = String(input?.summary || '').trim();
  if (!summary) {
    throw new Error('记忆摘要 summary 不能为空');
  }
  const workspace = String(input?.workspace || '').trim() || 'global';
  const workspacePath = normalizePath(input?.workspacePath || '');
  const category = String(input?.category || 'lesson').trim() || 'lesson';
  const detail = String(input?.detail || '').trim();
  const tags = Array.isArray(input?.tags)
    ? input.tags.map((t) => String(t).trim()).filter(Boolean)
    : [];
  const supersedesInput = typeof input?.supersedes === 'string' ? input.supersedes.trim() : '';

  const filePath = path.join(dataDir, 'memories.jsonl');
  const rows = readJsonl(filePath);

  let resolvedSupersedes = '';
  if (supersedesInput) {
    const matched = rows.filter(
      (r) => r.id === supersedesInput || (typeof r.id === 'string' && r.id.startsWith(supersedesInput))
    );
    if (matched.length === 0) {
      throw new Error(`未找到要替代的旧记忆 ID：${supersedesInput}`);
    }
    if (matched.length > 1) {
      throw new Error(`前缀 ${supersedesInput} 命中多条旧记忆，请提供完整 ID`);
    }
    resolvedSupersedes = matched[0].id;
  }

  const record = {
    id: createMemoryId(),
    ts: formatLocalISO(new Date()),
    workspace,
    workspacePath,
    category,
    summary,
    detail,
    tags,
    supersedes: resolvedSupersedes || undefined,
    forgotten: false,
  };

  // 移除 undefined 字段保持 JSONL 干净
  if (!record.supersedes) delete record.supersedes;

  rows.push(record);
  writeJsonl(filePath, rows);
  return { ok: true, record };
}

/**
 * 获取记忆条目列表；默认过滤掉已遗忘或已被新条目替代的旧记录，按时间倒序返回。
 * @param {string} [dataDir]
 * @param {{ includeForgotten?: boolean, includeSuperseded?: boolean }} [opts]
 * @returns {Array<object>}
 */
export function getActiveMemories(dataDir = getDataDir(), opts = {}) {
  ensureStore(dataDir);
  const { includeForgotten = false, includeSuperseded = false } = opts;
  const rows = readJsonl(path.join(dataDir, 'memories.jsonl'));

  const supersededIds = new Set();
  for (const row of rows) {
    if (row.supersedes && !row.forgotten) {
      supersededIds.add(row.supersedes);
    }
  }

  const filtered = rows.filter((row) => {
    if (!includeForgotten && row.forgotten) return false;
    if (!includeSuperseded && supersededIds.has(row.id)) return false;
    return true;
  });

  // 倒序：越新的排在前面（同时间戳时按文件靠后优先）
  return filtered
    .map((row, idx) => ({ row, idx }))
    .sort((a, b) => {
      const ta = Date.parse(a.row.ts || '') || 0;
      const tb = Date.parse(b.row.ts || '') || 0;
      if (tb !== ta) return tb - ta;
      return b.idx - a.idx;
    })
    .map((item) => item.row);
}

/**
 * 标记一条记忆为“别再提”（forgotten=true），或撤回遗忘（undo=true）。
 * 仅传 query 时，若命中多条则拒绝执行并返回候选列表防误伤。
 * @param {string} dataDir
 * @param {{ id?: string, query?: string, reason?: string, undo?: boolean }} input
 */
export function forgetMemory(dataDir = getDataDir(), input = {}) {
  ensureStore(dataDir);
  const id = typeof input.id === 'string' ? input.id.trim() : '';
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  const undo = Boolean(input.undo);

  if (!id && !query) {
    throw new Error('请提供要处理的记忆 id 或 query 关键词');
  }

  const filePath = path.join(dataDir, 'memories.jsonl');
  const rows = readJsonl(filePath);
  let targetIndexes = [];

  if (id) {
    rows.forEach((row, idx) => {
      if (row.id === id || (typeof row.id === 'string' && row.id.startsWith(id))) {
        targetIndexes.push(idx);
      }
    });
  } else {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    rows.forEach((row, idx) => {
      // 遗忘时只查未遗忘的；恢复时只查已遗忘的
      if (undo ? !row.forgotten : Boolean(row.forgotten)) return;
      const haystack = [row.workspace, row.category, row.summary, row.detail, ...(row.tags || [])]
        .join(' ')
        .toLowerCase();
      if (terms.every((t) => haystack.includes(t))) {
        targetIndexes.push(idx);
      }
    });
  }

  if (targetIndexes.length === 0) {
    return { ok: false, notFound: true };
  }

  if (targetIndexes.length > 1) {
    return {
      ok: false,
      ambiguous: true,
      candidates: targetIndexes.slice(0, 8).map((idx) => ({
        id: rows[idx].id,
        ts: rows[idx].ts,
        workspace: rows[idx].workspace,
        summary: rows[idx].summary,
      })),
    };
  }

  const targetIdx = targetIndexes[0];
  const prev = rows[targetIdx];
  const updated = { ...prev, forgotten: !undo };

  if (undo) {
    delete updated.forgottenAt;
    delete updated.forgottenReason;
  } else {
    updated.forgottenAt = formatLocalISO(new Date());
    if (reason) updated.forgottenReason = reason;
  }

  rows[targetIdx] = updated;
  writeJsonl(filePath, rows);
  return { ok: true, record: updated, undo };
}

/**
 * 清洗并截断最后一条用户输入，便于在会话索引里单行展示。
 * @param {string} raw
 * @returns {string}
 */
export function sanitizeUserSnippet(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let text = raw;
  const reqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch) {
    text = reqMatch[1];
  }
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > 120) {
    return text.slice(0, 117) + '...';
  }
  return text;
}

/**
 * 更新 sessions.jsonl 会话索引（按 conversationId 原地更新，按更新时间倒序保留最近 100 条）。
 * @param {string} dataDir
 * @param {{ conversationId: string, workspace: string, workspacePath?: string, transcriptPath?: string, lastUserInput?: string }} input
 */
export function upsertSession(dataDir = getDataDir(), input) {
  ensureStore(dataDir);
  const conversationId = String(input?.conversationId || '').trim();
  if (!conversationId) {
    return { ok: false, skipped: true };
  }

  const filePath = path.join(dataDir, 'sessions.jsonl');
  const rows = readJsonl(filePath);
  const now = formatLocalISO(new Date());
  const snippet = sanitizeUserSnippet(input?.lastUserInput || '');
  const workspace = String(input?.workspace || '').trim() || 'global';
  const workspacePath = normalizePath(input?.workspacePath || '');
  const transcriptPath = normalizePath(input?.transcriptPath || '');

  const existingIdx = rows.findIndex((r) => r.conversationId === conversationId);
  let record;

  if (existingIdx >= 0) {
    const prev = rows[existingIdx];
    record = {
      ...prev,
      workspace: workspace !== 'global' ? workspace : prev.workspace || 'global',
      workspacePath: workspacePath || prev.workspacePath || '',
      transcriptPath: transcriptPath || prev.transcriptPath || '',
      updatedAt: now,
      turns: Number(prev.turns || 0) + 1,
      lastUserInput: snippet || prev.lastUserInput || '',
    };
    rows.splice(existingIdx, 1);
  } else {
    record = {
      conversationId,
      workspace,
      workspacePath,
      transcriptPath,
      startedAt: now,
      updatedAt: now,
      turns: 1,
      lastUserInput: snippet,
    };
  }

  // 插入顶部并按 updatedAt 倒序裁剪至最多 100 条
  rows.unshift(record);
  rows.sort((a, b) => (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0));
  const trimmed = rows.slice(0, 100);
  writeJsonl(filePath, trimmed);

  return { ok: true, record };
}

/**
 * 读取全部会话索引（按 updatedAt 倒序）。
 * @param {string} [dataDir]
 * @returns {Array<object>}
 */
export function readSessions(dataDir = getDataDir()) {
  ensureStore(dataDir);
  const rows = readJsonl(path.join(dataDir, 'sessions.jsonl'));
  return rows.sort((a, b) => (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0));
}
