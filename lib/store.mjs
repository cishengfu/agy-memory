import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ordinaryFile, checkedPath } from './fs-safe.mjs';
import { redactFields, redactText } from './redact.mjs';
import { clipSafe } from './text.mjs';
import { isConversationId } from './transcript.mjs';
import { formatLocalISO, formatShortDate, normalizePath, normalizePathForCompare } from './workspace.mjs';

const PREFERENCES_TEMPLATE = `# 跨工作区协作偏好

<!-- 由 agy-memory 维护：记录长期稳定的沟通方式、工作习惯与通用约定，不写单项目临时细节 -->
`;

const PROJECTS_TEMPLATE = `# 跨工作区项目地图

<!-- 由 agy-memory 维护：每个工作区保留简洁一节（当前状态、关键经验与踩坑、路径） -->
`;

export const DEFAULT_DATA_GITIGNORE = `state.json
device.json
sessions.jsonl
session-privacy.json
config.json
l3-cursors.json
journal/
works/
*.tmp
debug.log
backup.log
maintenance.log
dream-queue.json
dream-proposals.json
dream-snapshots/
quarantine/
.agy-backup-owner
*.bak
.agy-memory.lock/
`;

const REQUIRED_GITIGNORE_ENTRIES = [
  'session-privacy.json',
  'l3-cursors.json',
  'journal/',
  'works/',
  'maintenance.log',
  'dream-queue.json',
  'dream-proposals.json',
  'dream-snapshots/',
  'quarantine/',
];

function listMissingGitignoreEntries(gitignorePath) {
  try {
    const stat = fs.lstatSync(gitignorePath, { throwIfNoEntry: false });
    if (!stat) return [...REQUIRED_GITIGNORE_ENTRIES];
    if (!stat.isFile() || stat.isSymbolicLink()) return [];
    const lines = new Set(
      fs
        .readFileSync(gitignorePath, 'utf8')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    );
    return REQUIRED_GITIGNORE_ENTRIES.filter((entry) => {
      if (lines.has(entry)) return false;
      if (entry.endsWith('/') && lines.has(entry.slice(0, -1))) return false;
      return true;
    });
  } catch {
    return [];
  }
}

function ensureDataGitignoreUnlocked(dataDir) {
  const gitignorePath = ordinaryFile(path.join(dataDir, '.gitignore'));
  if (!fs.existsSync(gitignorePath)) {
    atomicWriteFile(gitignorePath, DEFAULT_DATA_GITIGNORE);
    return true;
  }
  const missing = listMissingGitignoreEntries(gitignorePath);
  if (missing.length === 0) return false;
  const raw = fs.readFileSync(gitignorePath, 'utf8');
  const sep = raw && !raw.endsWith('\n') ? '\n' : '';
  atomicWriteFile(gitignorePath, raw + sep + missing.join('\n') + '\n');
  return true;
}

/**
 * 幂等补齐账本 .gitignore 中的 L3 归档排除规则（绝不覆盖用户原有条目）。
 * @param {string} [dataDir]
 * @returns {boolean} 是否实际写入了缺失条目
 */
export function ensureDataGitignore(dataDir = getDataDir()) {
  const gitignorePath = ordinaryFile(path.join(dataDir, '.gitignore'));
  if (listMissingGitignoreEntries(gitignorePath).length === 0) {
    return false;
  }
  return withFileLock(dataDir, () => ensureDataGitignoreUnlocked(dataDir));
}

/**
 * 只读安全读取 <dataDir>/config.json 中的 L3 与同步扩展配置（绝不跟随符号链接或抛出异常）。
 * @param {string} [dataDir]
 * @returns {{
 *   l3ArchiveDir?: string,
 *   l3ExtraDirs?: string[],
 *   l3Remote?: string,
 *   l3SyncEnabled?: boolean,
 *   l3PullEnabled?: boolean,
 *   l3PullBooks?: string[]
 * }}
 */
export function readLedgerConfig(dataDir = getDataDir()) {
  try {
    const cfgPath = path.join(dataDir, 'config.json');
    const st = fs.lstatSync(cfgPath, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.isSymbolicLink() || st.size > 65536) {
      return {};
    }
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const out = {};
    if (typeof parsed.l3ArchiveDir === 'string' && parsed.l3ArchiveDir.trim()) {
      out.l3ArchiveDir = parsed.l3ArchiveDir.trim();
    }
    if (Array.isArray(parsed.l3ExtraDirs)) {
      const dirs = parsed.l3ExtraDirs
        .filter((item) => typeof item === 'string' && item.trim())
        .map((item) => item.trim());
      if (dirs.length > 0) out.l3ExtraDirs = dirs;
    }
    if (typeof parsed.l3Remote === 'string' && parsed.l3Remote.trim()) {
      out.l3Remote = parsed.l3Remote.trim();
    }
    if (typeof parsed.l3SyncEnabled === 'boolean') {
      out.l3SyncEnabled = parsed.l3SyncEnabled;
    }
    if (typeof parsed.l3PullEnabled === 'boolean') {
      out.l3PullEnabled = parsed.l3PullEnabled;
    }
    if (Array.isArray(parsed.l3PullBooks)) {
      const seen = new Set();
      const books = [];
      for (const item of parsed.l3PullBooks) {
        if (typeof item !== 'string') continue;
        const book = item.trim();
        if ((book === 'journal' || book === 'works') && !seen.has(book)) {
          seen.add(book);
          books.push(book);
        }
      }
      out.l3PullBooks = books;
    }
    if (parsed.maintenance && typeof parsed.maintenance === 'object' && !Array.isArray(parsed.maintenance)) {
      const m = parsed.maintenance;
      const maint = {};
      if (typeof m.enabled === 'boolean') maint.enabled = m.enabled;
      const numClamp = (val, min, max) => {
        const n = Number(val);
        if (!Number.isFinite(n) || n <= 0) return null;
        return Math.max(min, Math.min(max, Math.round(n)));
      };
      const intervalDays = numClamp(m.intervalDays, 1, 90);
      if (intervalDays !== null) maint.intervalDays = intervalDays;
      const bakRetentionDays = numClamp(m.bakRetentionDays, 1, 365);
      if (bakRetentionDays !== null) maint.bakRetentionDays = bakRetentionDays;
      const tmpRetentionMinutes = numClamp(m.tmpRetentionMinutes, 5, 10080);
      if (tmpRetentionMinutes !== null) maint.tmpRetentionMinutes = tmpRetentionMinutes;
      const convGuardRetentionDays = numClamp(m.convGuardRetentionDays, 1, 365);
      if (convGuardRetentionDays !== null) maint.convGuardRetentionDays = convGuardRetentionDays;
      const logMaxBytes = numClamp(m.logMaxBytes, 65536, 20 * 1024 * 1024);
      if (logMaxBytes !== null) maint.logMaxBytes = logMaxBytes;
      const logKeepLines = numClamp(m.logKeepLines, 50, 5000);
      if (logKeepLines !== null) maint.logKeepLines = logKeepLines;
      if (typeof m.worksCompressEnabled === 'boolean') maint.worksCompressEnabled = m.worksCompressEnabled;
      const worksKeepPlainDays = numClamp(m.worksKeepPlainDays, 7, 365);
      if (worksKeepPlainDays !== null) maint.worksKeepPlainDays = worksKeepPlainDays;
      if (typeof m.coldArchiveEnabled === 'boolean') maint.coldArchiveEnabled = m.coldArchiveEnabled;
      if (Object.keys(maint).length > 0) out.maintenance = maint;
    }
    return out;
  } catch {
    return {};
  }
}

const lockWait = new Int32Array(new SharedArrayBuffer(4));
const pendingReleases = new Map();
let ownBirth;
let atomicTmpSeq = 0;

export const ATOMIC_RENAME_RETRY_DELAYS_MS = [5, 15, 35, 75];

// On Linux the kernel exposes a boot UUID and a start tick without spawning.
// On Windows and macOS Node's time origin is an upper bound on the process
// creation time. Only a later OS creation time proves PID reuse. Querying it
// is reserved for a stale, apparently live lock.
function linuxBirth(pid) {
  try {
    const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    const startTicks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    if (/^[a-f0-9-]{36}$/i.test(boot) && /^\d+$/.test(startTicks)) return 'linux:' + boot + '/' + startTicks;
  } catch {}
  return '';
}

function ownerBirth() {
  if (ownBirth === undefined) {
    ownBirth = process.platform === 'linux' ? linuxBirth(process.pid) :
      'node-before:' + Math.ceil(performance.timeOrigin);
  }
  return ownBirth;
}

function differentProcess(pid, recorded) {
  if (!recorded) return false;
  if (process.platform === 'linux') {
    const observed = linuxBirth(pid);
    return Boolean(observed && recorded.startsWith('linux:') && recorded !== observed);
  }
  const stamp = /^node-before:(\d+)$/.exec(recorded);
  if (!stamp) return false;
  // 同 PID 复用的纯内存出生时间对比，不拉起外部系统进程探测跨进程 PID 复用
  return pid === process.pid && recorded !== ownerBirth();
}

function removeEmptyLock(dir) {
  try {
    fs.rmdirSync(dir);
  } catch (err) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err;
  }
}

function finishRelease(dir, owner) {
  checkedPath(dir);
  const marker = path.join(dir, owner);
  const done = path.join(dir, owner.replace(/^owner-/, 'done-'));
  try {
    fs.renameSync(marker, done);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      fs.unlinkSync(marker);
      removeEmptyLock(dir);
      return;
    }
  }
  try {
    fs.unlinkSync(done);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  removeEmptyLock(dir);
}

// A running MCP process must release its lock after a temporary sharing
// violation, even when its next request is served in a different process.
function releaseLock(dir, owner, delay = 40) {
  const key = path.join(dir, owner);
  clearTimeout(pendingReleases.get(key));
  pendingReleases.delete(key);
  try {
    finishRelease(dir, owner);
  } catch {
    const timer = setTimeout(() => releaseLock(dir, owner, Math.min(5000, delay * 2)), delay);
    pendingReleases.set(key, timer.unref());
  }
}

// Only remove a marker for the observed acquisition. Never recursively remove
// a lock directory, which might already belong to its successor.
function recoverLock(dir, staleMs, checkedOwners) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('账本锁路径不安全');
  const entries = fs.readdirSync(dir);
  if (!entries.length) {
    // Includes legacy empty locks and a crash between mkdir and publication.
    if (Date.now() - stat.mtimeMs >= staleMs) removeEmptyLock(dir);
    return;
  }
  if (entries.length !== 1) throw new Error('账本锁包含未知条目');
  const name = entries[0];
  if (pendingReleases.has(path.join(dir, name))) {
    releaseLock(dir, name);
    return;
  }
  const match = /^(owner|done)-(\d+)-([0-9a-f]{32})$/.exec(name);
  if (!match) throw new Error('账本锁包含未知条目');
  if (match[1] === 'owner') {
    const pid = Number(match[2]);
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('无效的锁持有者');
    try {
      process.kill(pid, 0);
      if (Date.now() - stat.mtimeMs < staleMs || checkedOwners.has(name)) return;
      checkedOwners.add(name);
      const marker = ordinaryFile(path.join(dir, name));
      const size = fs.statSync(marker).size;
      if (!size || size > 160) return;
      const recorded = fs.readFileSync(marker, 'utf8');
      if (!differentProcess(pid, recorded)) return;
    } catch (err) {
      if (err.code === 'EPERM') return;
      if (err.code !== 'ESRCH') throw err;
    }
  }
  fs.unlinkSync(path.join(dir, name));
  removeEmptyLock(dir);
}

export function withFileLock(dataDir = getDataDir(), fn, opts = {}) {
  const lockDir = checkedPath(dataDir, '.agy-memory.lock');
  fs.mkdirSync(dataDir, { recursive: true });
  const timeout = Number(opts.timeoutMs);
  const stale = Number(opts.staleMs);
  const timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : 3000;
  const staleMs = Number.isFinite(stale) && stale > 0 ? stale : 5000;
  const birth = ownerBirth();
  const deadline = Date.now() + timeoutMs;
  const checkedOwners = new Set();
  const owner = 'owner-' + process.pid + '-' + crypto.randomBytes(16).toString('hex');
  const marker = path.join(lockDir, owner);
  while (true) {
    try {
      fs.mkdirSync(lockDir);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    try {
      recoverLock(lockDir, staleMs, checkedOwners);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (Date.now() >= deadline) throw new Error('获取记忆账本写锁超时，请稍后重试');
    Atomics.wait(lockWait, 0, 0, Math.min(15, Math.max(1, deadline - Date.now())));
  }
  let ownsMarker = false;
  try {
    const fd = fs.openSync(marker, 'wx', 0o600);
    ownsMarker = true;
    try {
      fs.writeFileSync(fd, birth, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    if (ownsMarker) releaseLock(lockDir, owner);
    else { try { removeEmptyLock(lockDir); } catch {} }
    throw err;
  }

  try {
    return fn();
  } finally {
    releaseLock(lockDir, owner);
  }
}

/**
 * 获取记忆账本根目录，优先读取环境变量 AGY_MEMORY_HOME。
 * @returns {string}
 */
export function getDataDir() {
  const custom = process.env.AGY_MEMORY_HOME?.trim();
  return custom ? checkedPath(custom) : path.join(os.homedir(), '.agy-memory');
}

/**
 * Windows EPERM/EBUSY/EACCES 瞬时占用下的退避重试原子重命名。
 * @param {string} src
 * @param {string} dest
 * @param {{ renameFn?: (a: string, b: string) => void, delaysMs?: number[] }} [opts]
 */
export function atomicRenameSync(src, dest, opts = {}) {
  const renameFn = typeof opts.renameFn === 'function' ? opts.renameFn : fs.renameSync;
  const delays = Array.isArray(opts.delaysMs) ? opts.delaysMs : ATOMIC_RENAME_RETRY_DELAYS_MS;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      renameFn(src, dest);
      return;
    } catch (err) {
      const retryable = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES');
      if (retryable && attempt < delays.length) {
        const waitMs = Math.max(1, Number(delays[attempt]) || 5);
        Atomics.wait(lockWait, 0, 0, waitMs);
        continue;
      }
      throw err;
    }
  }
}

/**
 * 原子写文件：写入同目录临时文件后 rename 替换，带 Windows 短暂锁冲突重试。
 * @param {string} filePath
 * @param {string} content
 */
export function atomicWriteFile(filePath, content) {
  filePath = ordinaryFile(filePath);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${++atomicTmpSeq}.${crypto.randomBytes(3).toString('hex')}.tmp`;

  let ownsTemp = false;
  try {
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    ownsTemp = true;
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    atomicRenameSync(tmpPath, filePath);
    ownsTemp = false;
  } finally {
    if (ownsTemp) {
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

  const devicePath = ordinaryFile(path.join(dataDir, 'device.json'));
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

  const devicePath = ordinaryFile(path.join(dataDir, 'device.json'));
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
 * 识别借机态，优先使用账本内 .guest-mode.json，其次检查用户目录的随身锁（兼容旧名）。
 * 返回借机态标志与借机前宿主已有会话 ID 集合，供冷备/云同步/Stop/回填/召回统一拦截。
 * @param {string} [dataDir]
 * @returns {{ isGuest: boolean, hostConversationIds: Set<string>, unknownHostIds: boolean }}
 */
export function readGuestModeState(dataDir = getDataDir()) {
  const hostConversationIds = new Set();
  const resolved = path.resolve(String(dataDir || getDataDir()));
  const markerPath = path.join(resolved, '.guest-mode.json');
  const markerStat = fs.lstatSync(markerPath, { throwIfNoEntry: false });
  if (markerStat) {
    if (!markerStat.isFile() || markerStat.isSymbolicLink() || markerStat.size > 1024 * 1024) {
      return { isGuest: true, hostConversationIds, unknownHostIds: true };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { isGuest: true, hostConversationIds, unknownHostIds: true };
      }
      if (Array.isArray(parsed.hostConversationIds)) {
        for (const id of parsed.hostConversationIds) {
          if (typeof id === 'string' && id.trim()) {
            hostConversationIds.add(id.trim());
          }
        }
        return { isGuest: true, hostConversationIds, unknownHostIds: false };
      }
      return { isGuest: true, hostConversationIds, unknownHostIds: true };
    } catch {
      return { isGuest: true, hostConversationIds, unknownHostIds: true };
    }
  }

  // 自定义账本也受用户主目录的借机锁保护。保留标准账本同级旧锁兼容。
  const homes = new Set([os.homedir()]);
  if (path.basename(resolved).toLowerCase() === '.agy-memory') homes.add(path.dirname(resolved));
  for (const home of homes) {
    if (fs.lstatSync(path.join(home, '.agy-pocket-guest.lock'), { throwIfNoEntry: false }) ||
        fs.lstatSync(path.join(home, '.agy-pocket', '.guest-lock.json'), { throwIfNoEntry: false })) {
      return { isGuest: true, hostConversationIds, unknownHostIds: true };
    }
  }
  return { isGuest: false, hostConversationIds, unknownHostIds: false };
}

/**
 * 获取指定设备的记忆分片文件路径。
 * @param {string} dataDir
 * @param {string} deviceId
 * @returns {string}
 */
export function getDeviceShardPath(dataDir, deviceId) {
  const safeId = sanitizeDeviceId(deviceId) || 'default';
  return ordinaryFile(path.join(dataDir, 'memories', `${safeId}.jsonl`));
}

/**
 * 判断账本目录中是否已存在实质性的用户记忆数据（用于老用户升级保护，避免误触发首次引导）。
 * @param {string} dataDir
 * @returns {boolean}
 */
export function hasExistingUserData(dataDir) {
  const prefFile = ordinaryFile(path.join(dataDir, 'preferences.md'));
  if (fs.existsSync(prefFile) && stripTemplateNoise(fs.readFileSync(prefFile, 'utf8'))) {
    return true;
  }
  const projFile = ordinaryFile(path.join(dataDir, 'projects.md'));
  if (fs.existsSync(projFile) && stripTemplateNoise(fs.readFileSync(projFile, 'utf8'))) {
    return true;
  }
  if (readAllMemoriesWithStats(dataDir).rows.length > 0) {
    return true;
  }
  const sessFile = ordinaryFile(path.join(dataDir, 'sessions.jsonl'));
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

  const out = [];
  for (const [k, v] of entries) {
    out.push([k, {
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
    }]);
  }
  return Object.fromEntries(out);
}

/**
 * 内部无锁读取 state.json 状态文件（保留未知顶层扩展字段，兼容 V1/V2）。
 * @param {string} [dataDir]
 */
function readStateRaw(dataDir = getDataDir(), forUpdate = false, invalidFallback = { schemaVersion: 1, onboardingShown: true, convGuard: {} }) {
  const statePath = ordinaryFile(path.join(dataDir, 'state.json'));
  if (!fs.existsSync(statePath)) {
    return { schemaVersion: 1, onboardingShown: false, convGuard: {} };
  }
  const source = fs.readFileSync(statePath, 'utf8');
  try {
    const parsed = redactFields(JSON.parse(source));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const { schemaVersion, onboardingShown, onboardingShownAt, lastAuditAt, convGuard, ...extra } = parsed;
      return {
        ...extra,
        schemaVersion: Number(schemaVersion) || 1,
        onboardingShown: Boolean(onboardingShown),
        ...(onboardingShownAt ? { onboardingShownAt: String(onboardingShownAt) } : {}),
        ...(lastAuditAt ? { lastAuditAt: String(lastAuditAt) } : {}),
        convGuard: normalizeConvGuard(convGuard),
      };
    }
  } catch {
    // Read-only consumers can still use defaults.
  }
  if (forUpdate) throw new Error('state.json 格式异常，保留原文件');
  // A damaged existing state is not a new installation. Keep it intact while
  // allowing SessionStart to deliver the user's existing ledger.
  return invalidFallback;
}

/**
 * 安全读取 state.json 状态文件（向后兼容 V1 状态并支持 V2 convGuard 与未知字段）。
 * @param {string} [dataDir]
 */
export function readState(dataDir = getDataDir()) {
  return readStateRaw(dataDir);
}

// PreInvocation needs a writable guard to inject once across multiple calls.
// Save the exact original bytes before replacing an unusable guard.
export function readStateForInvocation(dataDir = getDataDir()) {
  const state = readStateRaw(dataDir, false, null);
  if (state) return state;
  return withFileLock(dataDir, () => {
    const current = readStateRaw(dataDir, false, null);
    if (current) return current;
    const original = fs.readFileSync(ordinaryFile(checkedPath(dataDir, 'state.json')));
    const digest = crypto.createHash('sha256').update(original).digest('hex');
    const backup = ordinaryFile(checkedPath(dataDir, 'state.invalid-' + digest + '.bak'));
    if (fs.existsSync(backup)) {
      if (!fs.readFileSync(backup).equals(original)) throw new Error('损坏状态的备份内容冲突，已保留原文件');
    } else {
      atomicWriteFile(backup, original);
    }
    return writeStateUnlocked(dataDir, { schemaVersion: 1, onboardingShown: true });
  });
}

/**
 * 内部无锁原子写入 state.json（保留未知顶层字段）。
 * @param {string} dataDir
 * @param {object} state
 */
function writeStateUnlocked(dataDir = getDataDir(), state = {}) {
  const { schemaVersion, onboardingShown, onboardingShownAt, lastAuditAt, convGuard: rawGuard, ...extra } = redactFields(state || {});
  const convGuard = normalizeConvGuard(rawGuard);
  const next = {
    ...extra,
    schemaVersion: Number(schemaVersion) || 1,
    onboardingShown: Boolean(onboardingShown),
    ...(onboardingShownAt ? { onboardingShownAt: String(onboardingShownAt) } : {}),
    ...(lastAuditAt ? { lastAuditAt: String(lastAuditAt) } : {}),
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
 * 在目录锁内原子读改写 state.json（保留未知顶层字段与 lastAuditAt）。
 * @param {string} [dataDir]
 * @param {(prev: object) => object} mutator
 */
export function updateState(dataDir = getDataDir(), mutator) {
  if (typeof mutator !== 'function') {
    throw new Error('mutator 必须为函数');
  }
  return withFileLock(dataDir, () => {
    const prev = readStateRaw(dataDir, true);
    const next = mutator(prev);
    return writeStateUnlocked(dataDir, next && typeof next === 'object' ? next : prev);
  });
}

/**
 * 标记首次会话引导已完成展示。
 * @param {string} [dataDir]
 */
export function markOnboardingShown(dataDir = getDataDir()) {
  return withFileLock(dataDir, () => {
    const prev = readStateRaw(dataDir, true);
    return writeStateUnlocked(dataDir, {
      ...prev,
      schemaVersion: prev.schemaVersion || 1,
      onboardingShown: true,
      onboardingShownAt: formatLocalISO(new Date()),
    });
  });
}

/**
 * 记录最近一次执行 memory_audit 的时间（供 SessionStart 清醒梦哨兵判断间隔）。
 * @param {string} [dataDir]
 * @param {Date|string|number} [now]
 */
export function markAuditCompleted(dataDir = getDataDir(), now = new Date()) {
  const parsed = new Date(now);
  const stamp = Number.isFinite(parsed.getTime()) ? parsed : new Date();
  return withFileLock(dataDir, () => {
    const prev = readStateRaw(dataDir, true);
    return writeStateUnlocked(dataDir, {
      ...prev,
      schemaVersion: prev.schemaVersion || 1,
      lastAuditAt: formatLocalISO(stamp),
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
  if (redactText(convId) !== convId) throw new Error('会话标识含可识别凭据');
  return withFileLock(dataDir, () => {
    const prevState = readStateRaw(dataDir, true);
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
  fs.mkdirSync(checkedPath(dataDir, 'memories'), { recursive: true });

  const defaults = [
    ['preferences.md', PREFERENCES_TEMPLATE],
    ['projects.md', PROJECTS_TEMPLATE],
    ['memories.jsonl', ''],
    ['sessions.jsonl', ''],
  ];

  for (const [name, initial] of defaults) {
    const full = ordinaryFile(path.join(dataDir, name));
    if (!fs.existsSync(full)) {
      atomicWriteFile(full, initial);
    }
  }

  ensureDataGitignoreUnlocked(dataDir);

  const statePath = ordinaryFile(path.join(dataDir, 'state.json'));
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
  if (
    required.every((name) =>
      fs.existsSync(name === 'memories' ? checkedPath(dataDir, name) : ordinaryFile(path.join(dataDir, name)))
    ) &&
    listMissingGitignoreEntries(ordinaryFile(path.join(dataDir, '.gitignore'))).length === 0
  ) {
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
  filePath = ordinaryFile(filePath);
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
 * 保留技术符号（+ # . - _ / : 等）的记忆内容指纹，用于防复活墓碑去重（防止 C++ 与 C# 碰撞）。
 * @param {{ workspace?: string, summary?: string, detail?: string }} item
 * @returns {string}
 */
export function computeMemoryContentHash(item = {}) {
  const norm = (v) => String(v ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  const payload = `${norm(item.workspace || 'global')}\0${norm(item.summary)}\0${norm(item.detail)}`;
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 24);
}

/**
 * 合并读取老式 memories.jsonl 与多设备分片 memories/*.jsonl，并按时间与文件顺序重放追加式墓碑事件。
 * @param {string} [dataDir]
 * @returns {{
 *   rows: Array<object>,
 *   badLines: number,
 *   shardCount: number,
 *   eventCount: number,
 *   orphanTombstoneCount: number,
 *   tombstoneCount: number,
 *   activeTombstoneHashes: string[]
 * }}
 */
export function readAllMemoriesWithStats(dataDir = getDataDir()) {
  const stats = replayMemories(dataDir);
  stats.rows = stats.rows.map(publicMemoryRecord);
  return stats;
}

/**
 * 读取当前仍处于已遗忘状态的记忆内容哈希集合（用于防僵尸复活拦截）。
 * @param {string} [dataDir]
 * @returns {Set<string>}
 */
export function getActiveTombstoneHashes(dataDir = getDataDir()) {
  const { activeTombstoneHashes } = replayMemories(dataDir);
  return new Set(activeTombstoneHashes);
}

/**
 * 判断候选记忆是否命中当前活跃的遗忘墓碑。
 * @param {string} dataDir
 * @param {{ workspace?: string, summary?: string, detail?: string }} candidate
 * @returns {boolean}
 */
export function isTombstonedMemory(dataDir = getDataDir(), candidate = {}) {
  const hashes = getActiveTombstoneHashes(dataDir);
  return hashes.has(computeMemoryContentHash(candidate));
}

function idDigest(id) {
  return 'mem-private-' + crypto.createHash('sha256').update(id).digest('hex');
}

function publicMemoryId(id) {
  return typeof id === 'string' && redactText(id) !== id ? idDigest(id) : id;
}

function publicMemoryRecord(row) {
  return {
    ...row,
    id: publicMemoryId(row.id),
    ...(row.supersedes ? { supersedes: publicMemoryId(row.supersedes) } : {}),
  };
}

function replayMemories(dataDir, latestEventTimes) {
  const files = [];
  const legacyFile = ordinaryFile(path.join(dataDir, 'memories.jsonl'));
  if (fs.existsSync(legacyFile)) {
    files.push(legacyFile);
  }

  const shardsDir = checkedPath(dataDir, 'memories');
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
        const group = recordMap.get(row.id);
        if (!group) recordMap.set(row.id, [row]);
        else if (!group.some(existing => isDeepStrictEqual(existing, row))) group.push(row);
      }
    }
  }

  events.sort((a, b) => {
    const ta = Date.parse(a.ts || '') || 0;
    const tb = Date.parse(b.ts || '') || 0;
    if (ta !== tb) return ta - tb;
    return a.seq - b.seq;
  });

  // A tagged digest is resolved independently of current redaction heuristics.
  // Untagged events from older clients always address the literal stored ID.
  const encodedIds = new Map();
  if (events.some(ev => ev.targetIdEncoding === 'sha256')) {
    for (const id of recordMap.keys()) encodedIds.set(idDigest(id), id);
  }
  let orphanTombstoneCount = 0;
  const orphanHashState = new Map();
  for (const ev of events) {
    const id = ev.targetIdEncoding === 'sha256' ? encodedIds.get(ev.targetId) : ev.targetId;
    if (id === undefined) {
      if (ev.type === 'forget') orphanTombstoneCount += 1;
      if (typeof ev.contentHash === 'string' && ev.contentHash) {
        orphanHashState.set(ev.contentHash, ev.type);
      }
      continue;
    }
    latestEventTimes?.set(id, Date.parse(ev.ts || '') || 0);
    const group = recordMap.get(id);
    if (!group || (group.length > 1 && ev.type === 'unforget')) continue;
    for (const target of group) {
      if (ev.type === 'forget') {
        target.forgotten = true;
        target.forgottenAt = ev.ts || formatLocalISO(new Date());
        if (ev.reason) target.forgottenReason = ev.reason;
        else delete target.forgottenReason;
      } else {
        target.forgotten = false;
        delete target.forgottenAt;
        delete target.forgottenReason;
      }
    }
  }

  const rows = Array.from(recordMap.values()).flat();
  const activeTombstoneSet = new Set();
  for (const row of rows) {
    if (row.forgotten) {
      activeTombstoneSet.add(computeMemoryContentHash(row));
    }
  }
  for (const [hash, kind] of orphanHashState.entries()) {
    if (kind === 'forget') activeTombstoneSet.add(hash);
  }

  return {
    rows,
    badLines,
    shardCount: shardFiles.length,
    eventCount: events.length,
    orphanTombstoneCount,
    tombstoneCount: activeTombstoneSet.size,
    activeTombstoneHashes: Array.from(activeTombstoneSet),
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
  return fs.readFileSync(ordinaryFile(path.join(dataDir, 'preferences.md')), 'utf8');
}

/**
 * 新增或去重更新长期偏好条（加锁防并发覆盖）。
 * @param {string} dataDir
 * @param {{ summary: string, detail?: string, tags?: string[] }} input
 */
export function upsertPreference(dataDir = getDataDir(), input) {
  rejectCredentials(input);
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
    const filePath = ordinaryFile(path.join(dataDir, 'preferences.md'));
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
  return fs.readFileSync(ordinaryFile(path.join(dataDir, 'projects.md')), 'utf8');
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
export function upsertProject(dataDir = getDataDir(), input, lock = withFileLock) {
  rejectCredentials(input);
  const workspace = String(input?.workspace || '').trim() || 'global';
  const summary = String(input?.summary || '').replace(/\s+/g, ' ').trim();
  if (!summary) {
    throw new Error('项目地图更新 summary 不能为空');
  }
  const detail = String(input?.detail || '').replace(/\s+/g, ' ').trim();
  const cleanPath = normalizePath(input?.workspacePath || '');
  if (/[\r\n]/.test(workspace) || /[\r\n]/.test(cleanPath)) {
    throw new Error('工作区名称或路径不能生成多段项目地图');
  }
  const updatedStr = formatLocalISO(new Date()).slice(0, 16).replace('T', ' ');

  const header = `## [${workspace}]`;
  const fields = new Map([['现状', summary]]);
  if (input?.detail !== undefined) fields.set('关键经验/坑', detail);
  if (cleanPath) fields.set('路径', `\`${cleanPath}\``);
  fields.set('更新时间', updatedStr);

  return lock(dataDir, (beforeWrite) => {
    ensureStoreRaw(dataDir);
    const filePath = ordinaryFile(path.join(dataDir, 'projects.md'));
    const raw = fs.readFileSync(filePath, 'utf8');
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const lines = raw.split(/\r?\n/);
    const start = lines.findIndex((line) => line.trim().toLowerCase() === header.toLowerCase());
    let end = start + 1;
    const block = [start < 0 ? header : lines[start]];
    if (start >= 0) {
      while (end < lines.length && !/^##\s+\[/.test(lines[end].trim())) {
        const line = lines[end++];
        const match = line.match(/^-\s+\*\*(现状|关键经验\/坑|路径|更新时间)\*\*[：:]\s*(.*)$/);
        const key = match?.[1];
        if (!fields.has(key)) {
          block.push(line);
          continue;
        }
        if (key === '路径') {
          const previous = normalizePathForCompare(match[2].trim().replace(/^`(.*)`$/, '$1'));
          if (previous && previous !== normalizePathForCompare(cleanPath)) {
            return { ok: false, action: 'conflict', workspace,
              warning: `项目地图 [${workspace}] 已绑定不同路径，原段已保留。请显式分名，指定不同的 workspace。` };
          }
        }
        if (fields.get(key)) block.push(`- **${key}**：${fields.get(key)}`);
        fields.delete(key);
      }
    }
    const additions = [...fields].filter(([, value]) => value).map(([key, value]) => `- **${key}**：${value}`);
    let insert = block.length;
    while (insert > 1 && !block[insert - 1].trim()) insert--;
    block.splice(insert, 0, ...additions);
    if (start >= 0) lines.splice(start, end - start, ...block);
    const nextText = start >= 0 ? lines.join(eol) : [raw.trimEnd(), block.join(eol)].filter(Boolean).join(eol + eol) + eol;
    beforeWrite?.(filePath);
    atomicWriteFile(filePath, nextText);
    return { ok: true, action: start >= 0 ? 'updated' : 'added', workspace, block: block.join(eol).trimEnd() };
  });
}

/**
 * 生成唯一的记忆条目 ID。
 * @returns {string}
 */
function createMemoryId() {
  const datePart = formatShortDate(new Date()).replace(/-/g, '');
  const randPart = crypto.randomBytes(16).toString('hex');
  return `mem-${datePart}-${randPart}`;
}

/**
 * 规范化 tags 输入（兼容数组与逗号/空白分隔字符串）：去首尾空白、统一小写并去重保序，防止大小写标签分裂。
 * @param {string[]|string} rawTags
 * @returns {string[]}
 */
export function normalizeTags(rawTags) {
  let items = [];
  if (Array.isArray(rawTags)) {
    items = rawTags.map((t) => String(t ?? '').trim());
  } else if (typeof rawTags === 'string') {
    items = rawTags.split(/[,，\s]+/).map((t) => t.trim());
  }
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!item) continue;
    const lower = item.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(lower);
  }
  return out;
}

function rejectCredentials(input) {
  if (JSON.stringify(input) !== JSON.stringify(redactFields(input))) {
    throw new Error('记忆写入参数含可识别凭据，请先移除');
  }
}

function matchMemoryId(rows, id) {
  const exact = rows.filter(row => row.id === id || publicMemoryId(row.id) === id);
  return exact.length ? exact : rows.filter(row => row.id.startsWith(id) || publicMemoryId(row.id).startsWith(id));
}

/**
 * 追加一条长期记忆条目到本机设备分片（memories/<deviceId>.jsonl），支持跨分片 supersedes 声明替代旧条目（加锁 + 单行 append）。
 * @param {string} dataDir
 * @param {object} input
 */
export function addMemory(dataDir = getDataDir(), input, lock = withFileLock) {
  rejectCredentials(input);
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
  let sourceConversationId = '';
  if (input?.sourceConversationId !== undefined && input?.sourceConversationId !== null) {
    if (typeof input.sourceConversationId !== 'string') {
      throw new Error('sourceConversationId 格式无效，需为有效会话 UUID');
    }
    const trimmedSourceConv = input.sourceConversationId.trim();
    if (trimmedSourceConv) {
      if (trimmedSourceConv.length > 128 || !isConversationId(trimmedSourceConv)) {
        throw new Error('sourceConversationId 格式无效，需为有效会话 UUID');
      }
      sourceConversationId = trimmedSourceConv;
    }
  }

  return lock(dataDir, (beforeWrite) => {
    ensureStoreRaw(dataDir);
    const deviceId = getDeviceIdRaw(dataDir);
    const shardPath = getDeviceShardPath(dataDir, deviceId);

    if (input?.rejectTombstoned === true) {
      const { activeTombstoneHashes } = replayMemories(dataDir);
      const hash = computeMemoryContentHash({ workspace, summary, detail });
      if (activeTombstoneHashes.includes(hash)) {
        throw new Error('该条记忆已被遗忘墓碑拦截，如需恢复请使用 memory_forget(undo=true)');
      }
    }

    let resolvedSupersedes = '';
    if (supersedesInput) {
      const { rows } = readAllMemoriesWithStats(dataDir);
      const matched = matchMemoryId(rows, supersedesInput);
      if (matched.length === 0) {
        throw new Error('未找到要替代的旧记忆 ID');
      }
      if (matched.length > 1) {
        if (matched.every(row => row.id === matched[0].id)) {
          throw new Error('不同历史记录共用同一完整 ID，请先核对原始分片');
        }
        throw new Error('前缀命中多条旧记忆，请提供完整 ID');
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
      sourceConversationId: sourceConversationId || undefined,
      forgotten: false,
    };

    if (!record.supersedes) delete record.supersedes;
    if (!record.sourceConversationId) delete record.sourceConversationId;

    fs.mkdirSync(path.dirname(shardPath), { recursive: true });
    beforeWrite?.(shardPath);
    appendShardRow(shardPath, record);
    return { ok: true, record };
  });
}

// Preserve an imported final line without an LF and isolate partial writes.
function appendShardRow(file, row) {
  const target = ordinaryFile(file);
  const previous = fs.statSync(target, { throwIfNoEntry: false });
  const snapshotLinked = previous && previous.nlink > 1;
  const destination = snapshotLinked
    ? target + '.' + crypto.randomBytes(16).toString('hex') + '.tmp'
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
      const separator = size && tail[0] !== 10 ? '\n' : '';
      fs.writeFileSync(fd, separator + JSON.stringify(row) + '\n');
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
      try { fs.unlinkSync(destination); } catch {}
    }
  }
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

function runSupersededCascade(rowsById, forgottenSet, childrenByOldId, activeTargets, excludeSet) {
  const simHidden = new Set([...forgottenSet, ...activeTargets]);
  const queue = [...activeTargets];
  const cascadedIds = new Set();
  const cascaded = [];
  const excludedIds = new Set();
  const skippedExcluded = [];
  const resurfacedIds = new Set();
  const resurfaced = [];

  const hasProtector = (oldId) => {
    const children = childrenByOldId.get(oldId);
    if (!children || children.length === 0) return false;
    return children.some((child) => !simHidden.has(child.id));
  };

  while (queue.length > 0) {
    const currId = queue.shift();
    const group = rowsById.get(currId) || [];
    for (const row of group) {
      const oldId = typeof row.supersedes === 'string' ? row.supersedes : '';
      if (!oldId || !rowsById.has(oldId) || simHidden.has(oldId)) continue;
      if (hasProtector(oldId)) continue;
      const repRow = rowsById.get(oldId)[0];
      if (excludeSet.has(oldId)) {
        if (!excludedIds.has(oldId)) {
          excludedIds.add(oldId);
          skippedExcluded.push(repRow);
        }
        if (!resurfacedIds.has(oldId)) {
          resurfacedIds.add(oldId);
          resurfaced.push(repRow);
        }
        continue;
      }
      simHidden.add(oldId);
      if (!cascadedIds.has(oldId)) {
        cascadedIds.add(oldId);
        cascaded.push(repRow);
      }
      queue.push(oldId);
    }
  }

  return { cascaded, skippedExcluded, resurfaced };
}

/**
 * 探测或展开隐藏目标记录后的更正链受波及节点（防“剥洋葱”式旧记录回魂，自带分叉保护与环引用防护）。
 * @param {Array<object>} rows 重放后的全量记忆数组
 * @param {string|string[]|Set<string>} targetIds 待隐藏的目标记忆 ID（单个或集合）
 * @param {{ cascadeSuperseded?: boolean, excludeIds?: string[]|Set<string> }} [opts]
 * @returns {{
 *   resurfaced: Array<object>,
 *   cascaded: Array<object>,
 *   skippedExcluded: Array<object>,
 *   excluded: Array<object>,
 *   allChain: Array<object>
 * }}
 */
export function collectSupersededChain(rows, targetIds, opts = {}) {
  const cascadeSuperseded = Boolean(opts?.cascadeSuperseded);
  const rawTargets =
    typeof targetIds === 'string'
      ? [targetIds]
      : targetIds instanceof Set || Array.isArray(targetIds)
        ? Array.from(targetIds)
        : [];
  const targetSet = new Set(
    rawTargets.map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean)
  );

  const rawExcludes =
    opts?.excludeIds instanceof Set || Array.isArray(opts?.excludeIds)
      ? Array.from(opts.excludeIds)
      : typeof opts?.excludeIds === 'string'
        ? [opts.excludeIds]
        : [];
  const excludeSet = new Set(
    rawExcludes
      .map((id) => (typeof id === 'string' ? id.trim() : ''))
      .filter((id) => Boolean(id) && !targetSet.has(id))
  );

  const rowsById = new Map();
  const forgottenSet = new Set();
  const childrenByOldId = new Map();

  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row.id !== 'string' || !row.id) continue;
    const list = rowsById.get(row.id) || [];
    list.push(row);
    rowsById.set(row.id, list);
  }

  for (const [id, group] of rowsById.entries()) {
    if (group.every((r) => Boolean(r.forgotten))) {
      forgottenSet.add(id);
    }
    for (const r of group) {
      if (!r.forgotten && typeof r.supersedes === 'string' && r.supersedes) {
        const children = childrenByOldId.get(r.supersedes) || [];
        children.push(r);
        childrenByOldId.set(r.supersedes, children);
      }
    }
  }

  // 仅原本未遗忘且存在于账本中的目标节点，隐藏后才可能解除对其前驱的遮盖
  const activeTargets = [...targetSet].filter((id) => rowsById.has(id) && !forgottenSet.has(id));
  if (activeTargets.length === 0) {
    return {
      resurfaced: [],
      cascaded: [],
      skippedExcluded: [],
      excluded: [],
      allChain: [],
    };
  }

  const fullProbe = runSupersededCascade(rowsById, forgottenSet, childrenByOldId, activeTargets, new Set());
  const allChain = fullProbe.cascaded;

  if (cascadeSuperseded) {
    const result =
      excludeSet.size === 0
        ? fullProbe
        : runSupersededCascade(rowsById, forgottenSet, childrenByOldId, activeTargets, excludeSet);
    return {
      resurfaced: result.resurfaced,
      cascaded: result.cascaded,
      skippedExcluded: result.skippedExcluded,
      excluded: result.skippedExcluded,
      allChain,
    };
  }

  // 纯探测模式：仅返回只隐藏目标后会立即浮回活跃列表的第一层旧节点
  const hiddenSet = new Set([...forgottenSet, ...activeTargets]);
  const resurfacedIds = new Set();
  const resurfaced = [];
  for (const currId of activeTargets) {
    const group = rowsById.get(currId) || [];
    for (const row of group) {
      const oldId = typeof row.supersedes === 'string' ? row.supersedes : '';
      if (!oldId || !rowsById.has(oldId) || hiddenSet.has(oldId)) continue;
      const children = childrenByOldId.get(oldId) || [];
      if (children.some((child) => !hiddenSet.has(child.id))) continue;
      if (!resurfacedIds.has(oldId)) {
        resurfacedIds.add(oldId);
        resurfaced.push(rowsById.get(oldId)[0]);
      }
    }
  }

  return {
    resurfaced,
    cascaded: [],
    skippedExcluded: [],
    excluded: [],
    allChain,
  };
}

/**
 * 标记一条记忆为“别再提”（forgotten=true），或撤回遗忘（undo=true）。
 * 采用追加式墓碑事件写入本机分片 memories/<deviceId>.jsonl，绝不原地改写老文件或他机分片。
 * 仅传 query 时，若命中多条则拒绝执行并返回候选列表防误伤（加锁）。
 * @param {string} dataDir
 * @param {{
 *   id?: string,
 *   query?: string,
 *   reason?: string,
 *   undo?: boolean,
 *   cascadeSuperseded?: boolean,
 *   excludeIds?: string[]
 * }} input
 */
export function forgetMemory(dataDir = getDataDir(), input = {}, lock = withFileLock) {
  if (input?.reason) rejectCredentials({ reason: input.reason });
  const id = typeof input.id === 'string' ? input.id.trim() : '';
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  const undo = Boolean(input.undo);
  const cascadeSuperseded = !undo && Boolean(input.cascadeSuperseded);
  const rawExcludeIds = !undo && Array.isArray(input.excludeIds)
    ? input.excludeIds.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean)
    : [];

  if (!id && !query) {
    throw new Error('请提供要处理的记忆 id 或 query 关键词');
  }

  return lock(dataDir, (beforeWrite) => {
    ensureStoreRaw(dataDir);
    const latestEventTimes = new Map();
    const { rows } = replayMemories(dataDir, latestEventTimes);
    let matches;

    if (id) {
      matches = matchMemoryId(rows, id);
    } else {
      const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
      matches = rows.filter(row => {
        if (undo ? !row.forgotten : Boolean(row.forgotten)) return false;
        const haystack = [row.workspace, row.category, row.summary, row.detail, ...(Array.isArray(row.tags) ? row.tags : [])]
          .join(' ')
          .toLowerCase();
        return terms.every(t => haystack.includes(t));
      });
      if (matches.length === 1) matches = rows.filter(row => row.id === matches[0].id);
    }

    if (matches.length === 0) {
      return { ok: false, notFound: true };
    }

    if (matches.length > 1) {
      return {
        ok: false,
        ambiguous: true,
        candidates: matches.slice(0, 8).map((row) => redactFields({
          id: publicMemoryId(row.id),
          ts: row.ts,
          workspace: row.workspace,
          summary: row.summary,
        })),
      };
    }

    const prev = matches[0];
    const resolvedExcludeIds = [];
    if (!undo && rawExcludeIds.length > 0) {
      const seenEx = new Set();
      for (const rawEx of rawExcludeIds) {
        const exMatches = matchMemoryId(rows, rawEx);
        if (exMatches.length === 0) continue;
        if (exMatches.length > 1) {
          if (exMatches.every((row) => row.id === exMatches[0].id)) {
            throw new Error('不同历史记录共用同一完整 ID，请先核对原始分片');
          }
          throw new Error('excludeIds 前缀命中多条记忆，请提供完整 ID');
        }
        const resolvedId = exMatches[0].id;
        if (!seenEx.has(resolvedId)) {
          seenEx.add(resolvedId);
          resolvedExcludeIds.push(resolvedId);
        }
      }
    }

    const chain = !undo
      ? collectSupersededChain(rows, [prev.id], {
          cascadeSuperseded,
          excludeIds: resolvedExcludeIds,
        })
      : { resurfaced: [], cascaded: [], skippedExcluded: [] };

    const deviceId = getDeviceIdRaw(dataDir);
    // An observed event must replay after its predecessor even when device
    // clocks lag or legacy timestamps have only second precision.
    const baseMs = Math.max(Date.now(), (latestEventTimes.get(prev.id) || 0) + 1);
    const now = new Date(baseMs).toISOString();
    const shardPath = getDeviceShardPath(dataDir, deviceId);

    const reference = publicMemoryId(prev.id);
    const tombstone = {
      type: undo ? 'unforget' : 'forget',
      targetId: reference,
      contentHash: computeMemoryContentHash(prev),
      ts: now,
      deviceId,
      ...(!undo && reason ? { reason } : {}),
    };

    fs.mkdirSync(path.dirname(shardPath), { recursive: true });
    beforeWrite?.(shardPath);
    appendShardRow(shardPath, reference === prev.id ? tombstone : { ...tombstone, targetIdEncoding: 'sha256' });

    const cascadedIds = [];
    if (!undo && cascadeSuperseded && chain.cascaded.length > 0) {
      let cursorMs = baseMs;
      const cascadeReason = `连带隐藏（原更正链链头 ${reference} 已遗忘）`;
      for (const oldRow of chain.cascaded) {
        cursorMs = Math.max(cursorMs + 1, (latestEventTimes.get(oldRow.id) || 0) + 1);
        const oldTs = new Date(cursorMs).toISOString();
        const oldRef = publicMemoryId(oldRow.id);
        const oldTombstone = {
          type: 'forget',
          targetId: oldRef,
          contentHash: computeMemoryContentHash(oldRow),
          ts: oldTs,
          deviceId,
          reason: cascadeReason,
        };
        appendShardRow(
          shardPath,
          oldRef === oldRow.id ? oldTombstone : { ...oldTombstone, targetIdEncoding: 'sha256' }
        );
        cascadedIds.push(oldRef);
      }
    }

    const skippedExcludedIds = chain.skippedExcluded.map((row) => publicMemoryId(row.id));
    const resurfacedSuperseded = chain.resurfaced.map((row) =>
      redactFields({
        id: publicMemoryId(row.id),
        ts: row.ts,
        workspace: row.workspace,
        summary: row.summary,
      })
    );

    const updated = { ...prev, forgotten: !undo };
    if (undo) {
      delete updated.forgottenAt;
      delete updated.forgottenReason;
    } else {
      updated.forgottenAt = now;
      if (reason) updated.forgottenReason = reason;
      else delete updated.forgottenReason;
    }

    return {
      ok: true,
      record: redactFields(publicMemoryRecord(updated)),
      undo,
      tombstone,
      cascadedIds,
      skippedExcludedIds,
      resurfacedSuperseded,
    };
  });
}

const TRIVIAL_CHATTER_EXACT_RE = /^(?:好的?|好[哒呀啊呢啦嘛的哟哦]*|行[啊呀吧的咯]*|可以[啊呀吧的]*|没问题|嗯+[啊呀呢哦]*|哦+[啊呀呢]*|ok(?:ay)?|yes|yep|yeah|sure|go|done|thanks?|thx|收到|明白|了解|知道了|继续[吧呀啊]?|开始[吧呀啊]?|搞起[来吧]?|来吧|冲[啊呀吧]?|直接做|整[上吧啊呀呗]*|就这[样么]吧?|都行|随便|谢谢[你啦啊]?|辛苦了?|赞|棒|牛|666|不错|挺好的?)$/i;
const TRIVIAL_CHATTER_PREFIX_RE = /^(?:好的?|行|可以|嗯|整上呗|直接整|就这样|就这么办|开始吧|继续吧|没问题)[，,。！!~～\s]+(?:现在这个会话也还行|就这样|直接做|开始吧|继续|搞吧|冲吧|谢谢|辛苦了?)?$/i;

/**
 * 判断一段用户输入是否为纯短口语/附和词（如「好的」「整上呗」「ok」等），避免覆盖或污染会话路标。
 * @param {string} raw
 * @returns {boolean}
 */
export function isTrivialChatterSnippet(raw) {
  if (!raw || typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const stripped = trimmed.replace(/^[\s"'`“”‘’.,，。!！?？~～…、;；:：()（）【】[\]]+|[\s"'`“”‘’.,，。!！?？~～…、;；:：()（）【】[\]]+$/g, '');
  if (!stripped) return true;
  if (stripped.length > 20) return false;
  return TRIVIAL_CHATTER_EXACT_RE.test(stripped) || TRIVIAL_CHATTER_PREFIX_RE.test(stripped);
}

const AUDIT_SUBAGENT_RE = /personal-audit|audit_workflow|data_safety|path_boundary|locks_recovery|四类(?:零容忍)?红线|红线快筛|只读红线快筛|只读深度体检/i;

/**
 * 判断当前会话是否为一次性子代理/审计子会话（如 personal-audit 的 4 路只读审计子会话），
 * 避免其占据 sessions.jsonl 有限的 100 条用户会话索引窗口。
 * @param {{ lastUserInput?: string, transcriptPath?: string }} [input]
 * @returns {boolean}
 */
export function isNoiseSubagentSession(input = {}) {
  const rawInput = sanitizeUserSnippet(input?.lastUserInput || '');
  if (rawInput) {
    if (/^\s*\[(?:personal-audit|audit_workflow)\]/i.test(rawInput)) {
      return true;
    }
    return false;
  }

  const tp = typeof input?.transcriptPath === 'string' ? input.transcriptPath.trim() : '';
  if (!tp) return false;

  let fd;
  try {
    const safeTp = ordinaryFile(tp);
    const st = fs.lstatSync(safeTp, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.isSymbolicLink() || st.size === 0) return false;
    fd = fs.openSync(safeTp, 'r');
    const headLen = Math.min(st.size, 16 * 1024);
    const buf = Buffer.allocUnsafe(headLen);
    const readBytes = fs.readSync(fd, buf, 0, headLen, 0);
    const head = buf.subarray(0, readBytes).toString('utf8');
    if (/"type"\s*:\s*"USER_INPUT"/.test(head)) {
      return false;
    }
    if (/\[Message\]\s+timestamp=/.test(head) || AUDIT_SUBAGENT_RE.test(head)) {
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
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
  return clipSafe(redactText(text), 120);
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
  const rawSnippet = sanitizeUserSnippet(input?.lastUserInput || '');
  const snippet = isTrivialChatterSnippet(rawSnippet) ? '' : rawSnippet;
  const workspace = String(input?.workspace || '').trim() || 'global';
  const workspacePath = normalizePath(input?.workspacePath || '');
  const transcriptPath = normalizePath(input?.transcriptPath || '');

  return withFileLock(dataDir, () => {
    ensureStoreRaw(dataDir);
    const filePath = ordinaryFile(path.join(dataDir, 'sessions.jsonl'));
    const { rows: indexed, badLines } = readJsonlWithStats(filePath);
    if (badLines) throw new Error('会话索引含损坏行，保留原文件');
    const rows = redactFields(indexed);
    const existingIdx = rows.findIndex((r) => r.conversationId === conversationId);
    let record;

    if (existingIdx >= 0) {
      const prev = rows[existingIdx];
      const prevClean = isTrivialChatterSnippet(prev.lastUserInput || '') ? '' : (prev.lastUserInput || '');
      record = {
        ...prev,
        workspace: workspace !== 'global' ? workspace : prev.workspace || 'global',
        workspacePath: workspacePath || prev.workspacePath || '',
        transcriptPath: transcriptPath || prev.transcriptPath || '',
        updatedAt: now,
        turns: Number(prev.turns || 0) + 1,
        lastUserInput: snippet || prevClean || '',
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
    writeJsonl(filePath, redactFields(trimmed));

    return { ok: true, record: redactFields(record) };
  });
}

/**
 * 读取全部会话索引（按 updatedAt 倒序）。
 * @param {string} [dataDir]
 * @returns {Array<object>}
 */
export function readSessions(dataDir = getDataDir()) {
  ensureStore(dataDir);
  const rows = redactFields(readJsonl(path.join(dataDir, 'sessions.jsonl')));
  return rows.sort((a, b) => (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0));
}
