import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { clipSafe } from './text.mjs';
import { formatLocalISO, formatShortDate, normalizePath } from './workspace.mjs';

const PREFERENCES_TEMPLATE = `# 跨工作区协作偏好

<!-- 由 agy-memory 维护：记录长期稳定的沟通方式、工作习惯与通用约定，不写单项目临时细节 -->
`;

const PROJECTS_TEMPLATE = `# 跨工作区项目地图

<!-- 由 agy-memory 维护：每个工作区保留简洁一节（当前状态、关键经验与踩坑、路径） -->
`;

export const DEFAULT_DATA_GITIGNORE = `state.json
device.json
sessions.jsonl
*.tmp
debug.log
backup.log
*.bak
.agy-memory.lock/
`;

/**
 * 极简跨进程目录锁（fs.mkdirSync 原子抢锁 + 过期锁强拆），防并发写入丢更新。
 * 注意：调用方必须确保 fn 内部不再嵌套调用 withFileLock，以免自死锁。
 * @template T
 * @param {string} dataDir
 * @param {() => T} fn
 * @param {{ timeoutMs?: number, staleMs?: number }} [opts]
 * @returns {T}
 */
export function withFileLock(dataDir = getDataDir(), fn, opts = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const lockDir = path.join(dataDir, '.agy-memory.lock');
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 3000;
  const staleMs = Number(opts.staleMs) > 0 ? Number(opts.staleMs) : 5000;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      fs.mkdirSync(lockDir);
      break;
    } catch (err) {
      if (err && (err.code === 'EEXIST' || err.code === 'EPERM' || err.code === 'EACCES')) {
        try {
          const stat = fs.statSync(lockDir);
          if (Date.now() - stat.mtimeMs > staleMs) {
            fs.rmSync(lockDir, { recursive: true, force: true });
            continue;
          }
        } catch {
          // 锁已被其他进程释放，立即重试
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error('获取记忆账本写锁超时，请稍后重试');
        }
        const jitter = 5 + Math.floor(Math.random() * 16);
        const waitUntil = Date.now() + jitter;
        while (Date.now() < waitUntil) {
          // 短暂忙等，保持同步接口
        }
        continue;
      }
      throw err;
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.rmSync(lockDir, { recursive: true, force: true });
    } catch {
      // 忽略释放锁异常
    }
  }
}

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
 * 规范化设备标识，仅保留安全文件名字符。
 * @param {string} raw
 * @returns {string}
 */
export function sanitizeDeviceId(raw) {
  return String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 40);
}

/**
 * 内部无锁获取或初始化本机设备 ID（优先读取环境变量 AGY_MEMORY_DEVICE_ID）。
 * @param {string} [dataDir]
 * @returns {string}
 */
function getDeviceIdRaw(dataDir = getDataDir()) {
  const envId = sanitizeDeviceId(process.env.AGY_MEMORY_DEVICE_ID || '');
  if (envId) return envId;

  const devicePath = path.join(dataDir, 'device.json');
  if (fs.existsSync(devicePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(devicePath, 'utf8'));
      const existing = sanitizeDeviceId(parsed?.deviceId || '');
      if (existing) return existing;
    } catch {
      // 损坏时重新生成
    }
  }

  const created = `d-${crypto.randomBytes(4).toString('hex')}`;
  atomicWriteFile(
    devicePath,
    JSON.stringify({ deviceId: created, createdAt: formatLocalISO(new Date()) }, null, 2) + '\n'
  );
  return created;
}

/**
 * 获取或持久化本机设备 ID（加锁防并发重复生成）。
 * @param {string} [dataDir]
 * @returns {string}
 */
export function getDeviceId(dataDir = getDataDir()) {
  const envId = sanitizeDeviceId(process.env.AGY_MEMORY_DEVICE_ID || '');
  if (envId) return envId;

  const devicePath = path.join(dataDir, 'device.json');
  if (fs.existsSync(devicePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(devicePath, 'utf8'));
      const existing = sanitizeDeviceId(parsed?.deviceId || '');
      if (existing) return existing;
    } catch {
      // 走加锁重建
    }
  }

  return withFileLock(dataDir, () => getDeviceIdRaw(dataDir));
}

/**
 * 获取指定设备的记忆分片文件路径。
 * @param {string} dataDir
 * @param {string} deviceId
 * @returns {string}
 */
export function getDeviceShardPath(dataDir, deviceId) {
  const safeId = sanitizeDeviceId(deviceId) || 'default';
  return path.join(dataDir, 'memories', `${safeId}.jsonl`);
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
  if (readAllMemoriesWithStats(dataDir).rows.length > 0) {
    return true;
  }
  const sessFile = path.join(dataDir, 'sessions.jsonl');
  if (fs.existsSync(sessFile) && readJsonl(sessFile).length > 0) {
    return true;
  }
  return false;
}

/**
 * 裁剪并规范化 convGuard 映射，按 lastSeenAt 倒序最多保留 50 条会话状态。
 * @param {Record<string, object>} rawGuard
 * @returns {Record<string, object>}
 */
function normalizeConvGuard(rawGuard) {
  if (!rawGuard || typeof rawGuard !== 'object' || Array.isArray(rawGuard)) {
    return {};
  }
  const entries = Object.entries(rawGuard)
    .filter(([k, v]) => typeof k === 'string' && k.trim() && v && typeof v === 'object')
    .sort((a, b) => (Date.parse(b[1].lastSeenAt || '') || 0) - (Date.parse(a[1].lastSeenAt || '') || 0))
    .slice(0, 50);

  const out = {};
  for (const [k, v] of entries) {
    out[k] = {
      ...(Number.isFinite(Number(v.lastStepCount)) && Number(v.lastStepCount) > 0
        ? { lastStepCount: Number(v.lastStepCount) }
        : {}),
      ...(v.lastCompactMarker ? { lastCompactMarker: String(v.lastCompactMarker) } : {}),
      ...(v.compactInputActive ? { compactInputActive: true } : {}),
      ...(Number.isFinite(Number(v.lastReinjectedSteps)) && Number(v.lastReinjectedSteps) > 0
        ? { lastReinjectedSteps: Number(v.lastReinjectedSteps) }
        : {}),
      ...(Number(v.reinjectedCount) > 0 ? { reinjectedCount: Number(v.reinjectedCount) } : {}),
      ...(v.lastSeenAt ? { lastSeenAt: String(v.lastSeenAt) } : {}),
    };
  }
  return out;
}

/**
 * 内部无锁读取 state.json 状态文件（保留未知顶层扩展字段，兼容 V1/V2）。
 * @param {string} [dataDir]
 */
function readStateRaw(dataDir = getDataDir()) {
  const statePath = path.join(dataDir, 'state.json');
  if (!fs.existsSync(statePath)) {
    return { schemaVersion: 1, onboardingShown: false, convGuard: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const { schemaVersion, onboardingShown, onboardingShownAt, convGuard, ...extra } = parsed;
      return {
        ...extra,
        schemaVersion: Number(schemaVersion) || 1,
        onboardingShown: Boolean(onboardingShown),
        ...(onboardingShownAt ? { onboardingShownAt: String(onboardingShownAt) } : {}),
        convGuard: normalizeConvGuard(convGuard),
      };
    }
  } catch {
    // 损坏时返回默认状态，避免阻塞会话启动
  }
  return { schemaVersion: 1, onboardingShown: false, convGuard: {} };
}

/**
 * 安全读取 state.json 状态文件（向后兼容 V1 状态并支持 V2 convGuard 与未知字段）。
 * @param {string} [dataDir]
 */
export function readState(dataDir = getDataDir()) {
  return readStateRaw(dataDir);
}

/**
 * 内部无锁原子写入 state.json（保留未知顶层字段）。
 * @param {string} dataDir
 * @param {object} state
 */
function writeStateUnlocked(dataDir = getDataDir(), state = {}) {
  const { schemaVersion, onboardingShown, onboardingShownAt, convGuard: rawGuard, ...extra } = state || {};
  const convGuard = normalizeConvGuard(rawGuard);
  const next = {
    ...extra,
    schemaVersion: Number(schemaVersion) || 1,
    onboardingShown: Boolean(onboardingShown),
    ...(onboardingShownAt ? { onboardingShownAt: String(onboardingShownAt) } : {}),
    ...(Object.keys(convGuard).length > 0 ? { convGuard } : {}),
  };
  atomicWriteFile(path.join(dataDir, 'state.json'), JSON.stringify(next, null, 2) + '\n');
  return { ...next, convGuard };
}

/**
 * 原子写入 state.json（带跨进程目录锁）。
 * @param {string} dataDir
 * @param {object} state
 */
export function writeState(dataDir = getDataDir(), state = {}) {
  return withFileLock(dataDir, () => writeStateUnlocked(dataDir, state));
}

/**
 * 标记首次会话引导已完成展示。
 * @param {string} [dataDir]
 */
export function markOnboardingShown(dataDir = getDataDir()) {
  return withFileLock(dataDir, () => {
    const prev = readStateRaw(dataDir);
    return writeStateUnlocked(dataDir, {
      ...prev,
      schemaVersion: prev.schemaVersion || 1,
      onboardingShown: true,
      onboardingShownAt: formatLocalISO(new Date()),
    });
  });
}

/**
 * 更新指定会话在 state.json 中的压缩重注防重状态。
 * @param {string} dataDir
 * @param {string} conversationId
 * @param {object} patch
 */
export function updateConvGuard(dataDir = getDataDir(), conversationId, patch = {}) {
  const convId = String(conversationId || '').trim();
  if (!convId) return readStateRaw(dataDir);
  return withFileLock(dataDir, () => {
    const prevState = readStateRaw(dataDir);
    const prevEntry = prevState.convGuard?.[convId] || {};
    const nextEntry = {
      ...prevEntry,
      ...patch,
      lastSeenAt: patch.lastSeenAt || formatLocalISO(new Date()),
    };
    return writeStateUnlocked(dataDir, {
      ...prevState,
      convGuard: {
        ...(prevState.convGuard || {}),
        [convId]: nextEntry,
      },
    });
  });
}

/**
 * 内部无锁幂等初始化账本目录与基础文件，绝不覆盖已有数据。
 * @param {string} [dataDir]
 */
function ensureStoreRaw(dataDir = getDataDir()) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'memories'), { recursive: true });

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

  const gitignorePath = path.join(dataDir, '.gitignore');
  if (!fs.existsSync(gitignorePath)) {
    atomicWriteFile(gitignorePath, DEFAULT_DATA_GITIGNORE);
  }

  const statePath = path.join(dataDir, 'state.json');
  if (!fs.existsSync(statePath)) {
    const alreadyHasData = hasExistingUserData(dataDir);
    writeStateUnlocked(dataDir, {
      schemaVersion: 1,
      onboardingShown: alreadyHasData,
      ...(alreadyHasData ? { onboardingShownAt: formatLocalISO(new Date()) } : {}),
    });
  }
  return dataDir;
}

/**
 * 幂等初始化账本目录、基础文件、.gitignore 与 state.json，绝不覆盖已有数据。
 * 若全部文件已存在则快速返回不加锁，缺失时加锁初始化防并发冲突。
 * @param {string} [dataDir]
 */
export function ensureStore(dataDir = getDataDir()) {
  const required = [
    'preferences.md',
    'projects.md',
    'memories.jsonl',
    'sessions.jsonl',
    'state.json',
    '.gitignore',
    'memories',
  ];
  if (required.every((name) => fs.existsSync(path.join(dataDir, name)))) {
    return dataDir;
  }
  return withFileLock(dataDir, () => ensureStoreRaw(dataDir));
}

/**
 * 安全读取 JSONL 文件并返回坏行统计。
 * @param {string} filePath
 * @returns {{ rows: Array<object>, badLines: number }}
 */
export function readJsonlWithStats(filePath) {
  if (!fs.existsSync(filePath)) return { rows: [], badLines: 0 };
  const raw = fs.readFileSync(filePath, 'utf8');
  const rows = [];
  let badLines = 0;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rows.push(parsed);
      } else {
        badLines += 1;
      }
    } catch {
      badLines += 1;
    }
  }
  return { rows, badLines };
}

/**
 * 合并读取老式 memories.jsonl 与多设备分片 memories/*.jsonl，并按时间与文件顺序重放追加式墓碑事件。
 * @param {string} [dataDir]
 * @returns {{ rows: Array<object>, badLines: number, shardCount: number, eventCount: number }}
 */
export function readAllMemoriesWithStats(dataDir = getDataDir()) {
  const files = [];
  const legacyFile = path.join(dataDir, 'memories.jsonl');
  if (fs.existsSync(legacyFile)) {
    files.push(legacyFile);
  }

  const shardsDir = path.join(dataDir, 'memories');
  let shardFiles = [];
  if (fs.existsSync(shardsDir)) {
    shardFiles = fs
      .readdirSync(shardsDir, { withFileTypes: true })
      .filter(
        (d) =>
          d.isFile() &&
          d.name.toLowerCase().endsWith('.jsonl') &&
          !d.name.toLowerCase().endsWith('.tmp') &&
          !d.name.toLowerCase().endsWith('.bak')
      )
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b));
    for (const name of shardFiles) {
      files.push(path.join(shardsDir, name));
    }
  }

  const recordMap = new Map();
  const events = [];
  let badLines = 0;
  let seq = 0;

  for (const fp of files) {
    const stats = readJsonlWithStats(fp);
    badLines += stats.badLines;
    for (const row of stats.rows) {
      if ((row.type === 'forget' || row.type === 'unforget') && typeof row.targetId === 'string' && row.targetId) {
        events.push({ ...row, seq: seq++ });
      } else if (typeof row.id === 'string' && row.id) {
        recordMap.set(row.id, { ...row });
      }
    }
  }

  events.sort((a, b) => {
    const ta = Date.parse(a.ts || '') || 0;
    const tb = Date.parse(b.ts || '') || 0;
    if (ta !== tb) return ta - tb;
    return a.seq - b.seq;
  });

  for (const ev of events) {
    const target = recordMap.get(ev.targetId);
    if (!target) continue;
    if (ev.type === 'forget') {
      target.forgotten = true;
      target.forgottenAt = ev.ts || formatLocalISO(new Date());
      if (ev.reason) target.forgottenReason = ev.reason;
      else delete target.forgottenReason;
    } else if (ev.type === 'unforget') {
      target.forgotten = false;
      delete target.forgottenAt;
      delete target.forgottenReason;
    }
  }

  return {
    rows: Array.from(recordMap.values()),
    badLines,
    shardCount: shardFiles.length,
    eventCount: events.length,
  };
}

/**
 * 安全读取 JSONL 文件，跳过空行与损坏行。
 * @param {string} filePath
 * @returns {Array<object>}
 */
export function readJsonl(filePath) {
  return readJsonlWithStats(filePath).rows;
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
 * 新增或去重更新长期偏好条（加锁防并发覆盖）。
 * @param {string} dataDir
 * @param {{ summary: string, detail?: string, tags?: string[] }} input
 */
export function upsertPreference(dataDir = getDataDir(), input) {
  const summary = String(input?.summary || '').trim().replace(/\s+/g, ' ');
  if (!summary) {
    throw new Error('偏好内容 summary 不能为空');
  }
  const detail = String(input?.detail || '').trim().replace(/\s+/g, ' ');
  const dateStr = formatShortDate(new Date());
  const lineContent = detail
    ? `- ${summary} — ${detail}（更新：${dateStr}）`
    : `- ${summary}（更新：${dateStr}）`;
  const normSummary = summary.toLowerCase();

  return withFileLock(dataDir, () => {
    ensureStoreRaw(dataDir);
    const filePath = path.join(dataDir, 'preferences.md');
    const current = fs.readFileSync(filePath, 'utf8');
    const lines = current.split(/\r?\n/);
    let replaced = false;

    const updatedLines = lines.map((line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('- ')) return line;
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
      while (updatedLines.length > 0 && updatedLines[updatedLines.length - 1] === '') {
        updatedLines.pop();
      }
      updatedLines.push(lineContent);
    }

    atomicWriteFile(filePath, updatedLines.join('\n') + '\n');
    return { ok: true, action: replaced ? 'updated' : 'added', summary, line: lineContent };
  });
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
 * 解析 projects.md 中的各工作区区块为结构化对象列表。
 * @param {string} raw
 * @returns {Array<{ workspace: string, summary: string, detail: string, workspacePath: string, updatedAt: string, rawSection: string }>}
 */
export function parseProjects(raw) {
  const body = stripTemplateNoise(raw);
  if (!body) return [];

  const sections = body
    .split(/\n(?=##\s+\[)/)
    .map((s) => s.trim())
    .filter(Boolean);

  const items = [];
  for (const sec of sections) {
    const lines = sec.split(/\r?\n/);
    const headerMatch = lines[0]?.trim().match(/^##\s+\[([^\]]+)\]/);
    if (!headerMatch) continue;

    const workspace = headerMatch[1].trim();
    const rest = lines.slice(1).join('\n');
    const summaryMatch = rest.match(/^-\s+\*\*现状\*\*[：:]\s*(.+)$/m);
    const detailMatch = rest.match(/^-\s+\*\*关键经验\/坑\*\*[：:]\s*(.+)$/m);
    const pathMatch = rest.match(/^-\s+\*\*路径\*\*[：:]\s*`?([^`\r\n]+)`?$/m);
    const updatedMatch = rest.match(/^-\s+\*\*更新时间\*\*[：:]\s*(.+)$/m);

    let summary = summaryMatch ? summaryMatch[1].trim() : '';
    if (!summary) {
      const fallbackLine = lines
        .slice(1)
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith('#'));
      if (fallbackLine) {
        summary = fallbackLine.replace(/^-\s+/, '').trim();
      }
    }

    items.push({
      workspace,
      summary,
      detail: detailMatch ? detailMatch[1].trim() : '',
      workspacePath: pathMatch ? pathMatch[1].trim() : '',
      updatedAt: updatedMatch ? updatedMatch[1].trim() : '',
      rawSection: sec,
    });
  }
  return items;
}

/**
 * 原地更新或新增指定工作区在 projects.md 中的唯一一节（折叠空白 + 不区分大小写匹配 + 加锁）。
 * @param {string} dataDir
 * @param {{ workspace: string, workspacePath?: string, summary: string, detail?: string }} input
 */
export function upsertProject(dataDir = getDataDir(), input) {
  const workspace = String(input?.workspace || '').trim() || 'global';
  const summary = String(input?.summary || '').replace(/\s+/g, ' ').trim();
  if (!summary) {
    throw new Error('项目地图更新 summary 不能为空');
  }
  const detail = String(input?.detail || '').replace(/\s+/g, ' ').trim();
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
  const headerLower = `## [${workspace}]`.toLowerCase();

  return withFileLock(dataDir, () => {
    ensureStoreRaw(dataDir);
    const filePath = path.join(dataDir, 'projects.md');
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split(/\r?\n/);
    const startIdx = lines.findIndex((line) => line.trim().toLowerCase() === headerLower);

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
  });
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
 * 规范化 tags 输入（兼容数组与逗号/空白分隔字符串）。
 * @param {string[]|string} rawTags
 * @returns {string[]}
 */
function normalizeTags(rawTags) {
  if (Array.isArray(rawTags)) {
    return rawTags.map((t) => String(t).trim()).filter(Boolean);
  }
  if (typeof rawTags === 'string') {
    return rawTags
      .split(/[,，\s]+/)
      .map((t) => t.trim())
      .filter(Boolean);
  }
  return [];
}

/**
 * 追加一条长期记忆条目到本机设备分片（memories/<deviceId>.jsonl），支持跨分片 supersedes 声明替代旧条目（加锁 + 单行 append）。
 * @param {string} dataDir
 * @param {object} input
 */
export function addMemory(dataDir = getDataDir(), input) {
  const summary = String(input?.summary || '').trim();
  if (!summary) {
    throw new Error('记忆摘要 summary 不能为空');
  }
  const workspace = String(input?.workspace || '').trim() || 'global';
  const workspacePath = normalizePath(input?.workspacePath || '');
  const category = String(input?.category || 'lesson').trim() || 'lesson';
  const detail = String(input?.detail || '').trim();
  const tags = normalizeTags(input?.tags);
  const supersedesInput = typeof input?.supersedes === 'string' ? input.supersedes.trim() : '';

  return withFileLock(dataDir, () => {
    ensureStoreRaw(dataDir);
    const deviceId = getDeviceIdRaw(dataDir);
    const shardPath = getDeviceShardPath(dataDir, deviceId);

    let resolvedSupersedes = '';
    if (supersedesInput) {
      const { rows } = readAllMemoriesWithStats(dataDir);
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
      deviceId,
      workspace,
      workspacePath,
      category,
      summary,
      detail,
      tags,
      supersedes: resolvedSupersedes || undefined,
      forgotten: false,
    };

    if (!record.supersedes) delete record.supersedes;

    fs.mkdirSync(path.dirname(shardPath), { recursive: true });
    fs.appendFileSync(shardPath, JSON.stringify(record) + '\n', 'utf8');
    return { ok: true, record };
  });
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
  const { rows } = readAllMemoriesWithStats(dataDir);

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
 * 采用追加式墓碑事件写入本机分片 memories/<deviceId>.jsonl，绝不原地改写老文件或他机分片。
 * 仅传 query 时，若命中多条则拒绝执行并返回候选列表防误伤（加锁）。
 * @param {string} dataDir
 * @param {{ id?: string, query?: string, reason?: string, undo?: boolean }} input
 */
export function forgetMemory(dataDir = getDataDir(), input = {}) {
  const id = typeof input.id === 'string' ? input.id.trim() : '';
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  const undo = Boolean(input.undo);

  if (!id && !query) {
    throw new Error('请提供要处理的记忆 id 或 query 关键词');
  }

  return withFileLock(dataDir, () => {
    ensureStoreRaw(dataDir);
    const { rows } = readAllMemoriesWithStats(dataDir);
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

    const prev = rows[targetIndexes[0]];
    const deviceId = getDeviceIdRaw(dataDir);
    const now = formatLocalISO(new Date());
    const shardPath = getDeviceShardPath(dataDir, deviceId);

    const tombstone = {
      type: undo ? 'unforget' : 'forget',
      targetId: prev.id,
      ts: now,
      deviceId,
      ...(!undo && reason ? { reason } : {}),
    };

    fs.mkdirSync(path.dirname(shardPath), { recursive: true });
    fs.appendFileSync(shardPath, JSON.stringify(tombstone) + '\n', 'utf8');

    const updated = { ...prev, forgotten: !undo };
    if (undo) {
      delete updated.forgottenAt;
      delete updated.forgottenReason;
    } else {
      updated.forgottenAt = now;
      if (reason) updated.forgottenReason = reason;
    }

    return { ok: true, record: updated, undo, tombstone };
  });
}

/**
 * 清洗并按 Unicode 码点安全截断最后一条用户输入（绝不切断 Emoji 代理对）。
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
  return clipSafe(text, 120);
}

/**
 * 更新 sessions.jsonl 会话索引（按 conversationId 原地更新，按更新时间倒序保留最近 100 条，加锁）。
 * @param {string} dataDir
 * @param {{ conversationId: string, workspace: string, workspacePath?: string, transcriptPath?: string, lastUserInput?: string }} input
 */
export function upsertSession(dataDir = getDataDir(), input) {
  const conversationId = String(input?.conversationId || '').trim();
  if (!conversationId) {
    return { ok: false, skipped: true };
  }

  const now = formatLocalISO(new Date());
  const snippet = sanitizeUserSnippet(input?.lastUserInput || '');
  const workspace = String(input?.workspace || '').trim() || 'global';
  const workspacePath = normalizePath(input?.workspacePath || '');
  const transcriptPath = normalizePath(input?.transcriptPath || '');

  return withFileLock(dataDir, () => {
    ensureStoreRaw(dataDir);
    const filePath = path.join(dataDir, 'sessions.jsonl');
    const rows = readJsonl(filePath);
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

    rows.unshift(record);
    rows.sort((a, b) => (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0));
    const trimmed = rows.slice(0, 100);
    writeJsonl(filePath, trimmed);

    return { ok: true, record };
  });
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
