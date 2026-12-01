import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { BACKUP_FILE_RE, backupLedger, checkBackupSource, digestFile, ownedArchive, parseBackupRemote } from '../scripts/backup.mjs';

import { checkedPath, ordinaryFile } from './fs-safe.mjs';
import { resolveL3Root } from './l3.mjs';
import { getDeviceId } from './store.mjs';

export const DEFAULT_CLOUD_KEEP_FULL = 30;
export const DEFAULT_CLOUD_KEEP_SLIM = 7;
export const DEFAULT_SLIM_TOTAL_BYTES = 20 * 1024 * 1024 * 1024; // 20 GiB
export const DEFAULT_SLIM_FREE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
export const DEFAULT_MIN_FREE_SKIP_BYTES = 100 * 1024 * 1024; // 100 MiB

/**
 * 解析 Windows 注册表 Internet Settings 查询输出，动态提取系统代理（仅 ProxyEnable=0x1 时返回）。
 * @param {string} regOutput
 * @returns {{ HTTP_PROXY?: string, HTTPS_PROXY?: string, NO_PROXY?: string }}
 */
export function parseWindowsSystemProxy(regOutput) {
  const text = String(regOutput || '');
  const enableMatch = text.match(/ProxyEnable\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)/i);
  if (!enableMatch) return {};
  const enabledVal = Number(enableMatch[1]);
  if (!Number.isFinite(enabledVal) || enabledVal !== 1) return {};

  const serverMatch = text.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
  const rawServer = serverMatch ? serverMatch[1].trim() : '';
  if (!rawServer) return {};

  const normalizeUrl = (val) => {
    const trimmed = String(val || '').trim();
    if (!trimmed) return '';
    if (/[\s\\]/.test(trimmed)) return '';
    const address = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : 'http://' + trimmed;
    try {
      const url = new URL(address);
      return ['http:', 'https:'].includes(url.protocol) && url.hostname && url.pathname === '/' && !url.search && !url.hash ? address : '';
    } catch { return ''; }
  };

  let httpProxy = '';
  let httpsProxy = '';

  if (/(?:^|;)\s*(?:http|https|ftp|socks)\s*=/i.test(rawServer)) {
    for (const part of rawServer.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const proto = part.slice(0, idx).trim().toLowerCase();
      const target = normalizeUrl(part.slice(idx + 1));
      if (!target) continue;
      if (proto === 'http') httpProxy = target;
      else if (proto === 'https') httpsProxy = target;
    }
    if (!httpsProxy && httpProxy) httpsProxy = httpProxy;
    if (!httpProxy && httpsProxy) httpProxy = httpsProxy;
  } else {
    const single = normalizeUrl(rawServer);
    httpProxy = single;
    httpsProxy = single;
  }

  if (!httpProxy && !httpsProxy) return {};
  return {
    ...(httpProxy ? { HTTP_PROXY: httpProxy } : {}),
    ...(httpsProxy ? { HTTPS_PROXY: httpsProxy } : {}),
    NO_PROXY: '127.0.0.1,localhost',
  };
}

/**
 * 若当前环境变量未显式配置代理，在 Windows 下尝试动态读取系统代理以供 rclone 等 CLI 顺利连网。
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @returns {Record<string, string>}
 */
export function detectSystemProxyEnv(baseEnv = process.env) {
  const hasExplicit = Boolean(
    baseEnv.HTTPS_PROXY || baseEnv.HTTP_PROXY || baseEnv.https_proxy || baseEnv.http_proxy
  );
  if (hasExplicit || process.platform !== 'win32') return {};

  try {
    const res = spawnSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', timeout: 3000 }
    );
    if (res.status !== 0) return {};
    return parseWindowsSystemProxy(res.stdout || '');
  } catch {
    return {};
  }
}

/**
 * 解析 rclone 可执行文件路径；在 Windows 计划任务精简 PATH 下回退探测 WinGet 标准软链位置。
 * @param {string} [explicitBin]
 * @returns {string}
 */
export function resolveRcloneBin(explicitBin) {
  const custom = String(explicitBin || '').trim();
  if (custom) return custom;

  const probe = spawnSync('rclone', ['version'], { encoding: 'utf8', timeout: 5000 });
  if (probe.status === 0) return 'rclone';

  if (process.platform === 'win32') {
    const candidates = [
      process.env.LOCALAPPDATA
        ? path.join(process.env.LOCALAPPDATA, 'Programs', 'rclone', 'rclone.exe')
        : '',
      path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'rclone', 'rclone.exe'),
      process.env.LOCALAPPDATA
        ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'rclone.exe')
        : '',
      path.join(os.homedir(), 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links', 'rclone.exe'),
      'C:\\ProgramData\\chocolatey\\bin\\rclone.exe',
      'C:\\Program Files\\rclone\\rclone.exe',
    ].filter(Boolean);

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }

  return 'rclone';
}

/**
 * 拆分 rclone 远端地址（如 gdrive:AGY-Memory-Backups -> remoteRoot=gdrive:, remotePath=gdrive:AGY-Memory-Backups）。
 * @param {string} remoteSpec
 */
export function splitRcloneRemote(remoteSpec) {
  return parseBackupRemote(remoteSpec);
}

/**
 * 根据 rclone about 返回的配额纯逻辑判定云端备份模式（full / slim / skip）。
 * @param {{ total?: number | null, used?: number | null, free?: number | null } | null | undefined} quota
 * @param {{
 *   keepFull?: number,
 *   keepSlim?: number,
 *   slimTotalBytes?: number,
 *   slimFreeBytes?: number,
 *   minFreeSkipBytes?: number
 * }} [opts]
 */
export function decideCloudPolicy(quota, opts = {}) {
  const keepFull =
    Number(opts.keepFull) >= 1 ? Math.floor(Number(opts.keepFull)) : DEFAULT_CLOUD_KEEP_FULL;
  const keepSlim =
    Number(opts.keepSlim) >= 1 ? Math.floor(Number(opts.keepSlim)) : DEFAULT_CLOUD_KEEP_SLIM;
  const slimTotalBytes =
    Number(opts.slimTotalBytes) > 0 ? Number(opts.slimTotalBytes) : DEFAULT_SLIM_TOTAL_BYTES;
  const slimFreeBytes =
    Number(opts.slimFreeBytes) > 0 ? Number(opts.slimFreeBytes) : DEFAULT_SLIM_FREE_BYTES;
  const minFreeSkipBytes =
    Number(opts.minFreeSkipBytes) >= 0 ? Number(opts.minFreeSkipBytes) : DEFAULT_MIN_FREE_SKIP_BYTES;

  const toFinite = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  const totalBytes = toFinite(quota?.total);
  const usedBytes = toFinite(quota?.used);
  let freeBytes = toFinite(quota?.free);
  if (freeBytes == null && totalBytes != null && usedBytes != null) {
    freeBytes = Math.max(0, totalBytes - usedBytes);
  }

  const normalizedQuota = {
    total: totalBytes,
    used: usedBytes,
    free: freeBytes,
  };

  if (freeBytes != null && freeBytes < minFreeSkipBytes) {
    return {
      mode: 'skip',
      keep: keepSlim,
      reason: '云盘剩余空间不足 100 MB，已安全跳过上传以防撑爆账号/Gmail 配额',
      quota: normalizedQuota,
    };
  }

  if (
    (totalBytes != null && totalBytes > 0 && totalBytes <= slimTotalBytes) ||
    (freeBytes != null && freeBytes < slimFreeBytes)
  ) {
    return {
      mode: 'slim',
      keep: keepSlim,
      reason: '检测到云盘总配额 ≤20 GB 或剩余空间 <2 GB，自动切换为缩减型核心包模式',
      quota: normalizedQuota,
    };
  }

  return {
    mode: 'full',
    keep: keepFull,
    reason: '云盘空间充裕，使用完整冷备份模式',
    quota: normalizedQuota,
  };
}

function defaultExecRclone(rcloneBin, args, env) {
  return spawnSync(rcloneBin, args, {
    encoding: 'utf8',
    env,
    timeout: 90000,
  });
}

function extractArchiveTimestamp(fileName) {
  const m = String(fileName || '').match(BACKUP_FILE_RE);
  return m ? m[2] : '';
}

/**
 * 将冷备份同步上传至 rclone 远端，并依据远端真实配额自动切换完整/缩减/安全跳过模式及按份数轮转清理。
 * @param {{
 *   remote: string,
 *   dataDir: string,
 *   localArchivePath: string,
 *   localArchiveName?: string,
 *   localSizeBytes?: number,
 *   rcloneBin?: string,
 *   keepFull?: number,
 *   keepSlim?: number,
 *   slimTotalBytes?: number,
 *   slimFreeBytes?: number,
 *   minFreeSkipBytes?: number,
 *   now?: Date,
 *   execRclone?: (bin: string, args: string[], env: NodeJS.ProcessEnv) => { status: number | null, stdout?: string, stderr?: string, error?: Error }
 * }} opts
 */
export function syncBackupToRclone(opts = {}) {
  const { remoteRoot, remotePath } = splitRcloneRemote(opts.remote);
  const exec = typeof opts.execRclone === 'function' ? opts.execRclone : defaultExecRclone;
  const rcloneBin = opts.execRclone
    ? String(opts.rcloneBin || 'rclone')
    : resolveRcloneBin(opts.rcloneBin);

  const proxyEnv = opts.execRclone ? {} : detectSystemProxyEnv(process.env);
  const mergedEnv = { ...process.env, ...proxyEnv };
  const warnings = [];
  const execRclone = (bin, args, env) => {
    try { return exec(bin, args, env); }
    catch { return { status: null }; }
  };

  const runRcloneOrThrow = (args, actionDesc) => {
    const res = execRclone(rcloneBin, args, mergedEnv);
    if (!res || res.error || res.status !== 0) {
      const status = Number.isInteger(res?.status) ? ' (exit ' + res.status + ')' : '';
      throw new Error(actionDesc + '失败' + status);
    }
    return res.stdout || '';
  };

  // 1. 读取云盘配额并判定策略（若远端不支持 about，则降级按 full 继续上传）
  let policy = decideCloudPolicy(null, opts);
  const aboutRes = execRclone(rcloneBin, ['about', remoteRoot, '--json'], mergedEnv);
  if (aboutRes && !aboutRes.error && aboutRes.status === 0) {
    try {
      const parsedQuota = JSON.parse(aboutRes.stdout || '{}');
      policy = decideCloudPolicy(parsedQuota, opts);
    } catch (err) {
      warnings.push('云盘配额格式无效，已降级为完整备份');
    }
  } else {
    warnings.push('查询云盘配额失败，已降级为完整备份');
  }

  // 2. 极端低空间安全跳过
  if (policy.mode === 'skip') {
    return {
      attempted: true,
      ok: true,
      skipped: true,
      mode: 'skip',
      remote: remotePath,
      reason: policy.reason,
      quota: policy.quota,
      warnings,
    };
  }

  // 3. 决定上传文件（full 复用本地包；slim 临时生成剔除 .git/日志/会话的极简核心包）
  if (!opts.localArchivePath || !opts.dataDir) throw new Error('请指定本地备份文件及账本目录');
  checkBackupSource(opts.dataDir);
  if (String(opts.localArchivePath).split(/[\\/]/).includes('..')) throw new Error('备份文件路径无效');
  let uploadPath = ordinaryFile(checkedPath(opts.localArchivePath));
  let uploadName = opts.localArchiveName || path.basename(uploadPath);
  const deviceId = getDeviceId(opts.dataDir);
  if (uploadName !== path.basename(uploadPath) || !BACKUP_FILE_RE.test(uploadName)) throw new Error('备份文件名无效');
  let uploadSizeBytes = fs.statSync(uploadPath).size;
  let slimTmpDir = '';

  try {
    if (policy.mode === 'slim') {
      slimTmpDir = fs.mkdtempSync(path.join(checkedPath(os.tmpdir()), 'agy-cloud-slim-'));
      const slimRes = backupLedger({
        dataDir: opts.dataDir,
        dest: slimTmpDir,
        keep: 1,
        slim: true,
        ...(opts.now ? { now: opts.now } : {}),
      });
      uploadPath = slimRes.archivePath;
      uploadName = slimRes.archiveName;
      uploadSizeBytes = slimRes.sizeBytes;
    }

    if (!ownedArchive(opts.dataDir, uploadName, deviceId) || digestFile(uploadPath) !== BACKUP_FILE_RE.exec(uploadName)[5]) {
      throw new Error('本地备份的归属或内容无法核验，已取消上传');
    }
    runRcloneOrThrow(['copyto', uploadPath, `${remotePath}/${uploadName}`, '--immutable'], '上传云盘备份');
  } finally {
    if (slimTmpDir && fs.existsSync(slimTmpDir)) {
      try {
        fs.rmSync(slimTmpDir, { recursive: true, force: true });
      } catch {
        // 忽略临时目录清理失败
      }
    }
  }

  // 4. 按时间戳轮转清理远端超出 keep 份数的旧包（失败仅记告警）
  const rotatedRemoved = [];
  let keptCount = 1;
  const listRes = execRclone(rcloneBin, ['lsjson', remotePath, '--files-only', '--hash'], mergedEnv);
  if (listRes && !listRes.error && listRes.status === 0) {
    try {
      const items = JSON.parse(listRes.stdout || '[]');
      if (!Array.isArray(items)) throw new Error();
      const counts = new Map();
      for (const item of items) counts.set(item?.Name, (counts.get(item?.Name) || 0) + 1);
      const verified = items.filter(item => {
        if (!item || typeof item.Name !== 'string' || counts.get(item.Name) !== 1 || item.IsDir ||
            (item.Path != null && item.Path !== item.Name) || !ownedArchive(opts.dataDir, item.Name, deviceId)) return false;
        const parsed = BACKUP_FILE_RE.exec(item.Name);
        if (parsed[1] !== (policy.mode === 'slim' ? 'slim' : 'backup')) return false;
        const md5 = parsed[5];
        return typeof item.Hashes?.MD5 === 'string' && item.Hashes.MD5.toLowerCase() === md5;
      }).sort((a, b) => extractArchiveTimestamp(b.Name).localeCompare(extractArchiveTimestamp(a.Name)) ||
          (a.Name < b.Name ? 1 : a.Name > b.Name ? -1 : 0));
      // Without confirmation of the new object, retain the previous generation.
      if (verified.some(item => item.Name === uploadName)) {
        keptCount = verified.length;
        for (const old of verified.slice(policy.keep).filter(item => item.Name !== uploadName)) {
          const result = execRclone(rcloneBin, ['deletefile', remotePath + '/' + old.Name], mergedEnv);
          if (result?.status === 0 && !result.error) {
            rotatedRemoved.push(old.Name);
            keptCount--;
          } else warnings.push('未能清理一份已核验的云端旧备份');
        }
      } else warnings.push('远端未确认新包的内容摘要，已保留旧包');
    } catch { warnings.push('云盘备份列表无法核验，已保留旧包'); }
  } else warnings.push('列出云盘备份失败，已保留旧包');

  return {
    attempted: true,
    ok: true,
    skipped: false,
    mode: policy.mode,
    remote: remotePath,
    archiveName: uploadName,
    sizeBytes: uploadSizeBytes,
    keep: policy.keep,
    keptCount,
    rotatedRemoved,
    quota: policy.quota,
    reason: policy.reason,
    warnings,
  };
}

/**
 * 基于已配置的备份远端推导独立的 L3 云端目录（如 gdrive:AGY-Memory-Backups -> gdrive:AGY-Memory-L3）。
 * @param {string} rcloneRemote
 * @returns {string}
 */
export function deriveDefaultL3Remote(rcloneRemote) {
  const { remoteRoot } = splitRcloneRemote(rcloneRemote);
  return `${remoteRoot}AGY-Memory-L3`;
}

function hasBookJsonlFiles(l3Root, book) {
  try {
    const bookDir = checkedPath(l3Root, book);
    const stat = fs.lstatSync(bookDir, { throwIfNoEntry: false });
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return false;
    for (const dev of fs.readdirSync(bookDir, { withFileTypes: true })) {
      if (!dev.isDirectory() || dev.isSymbolicLink()) continue;
      const devDir = checkedPath(bookDir, dev.name);
      for (const f of fs.readdirSync(devDir, { withFileTypes: true })) {
        if (f.isFile() && !f.isSymbolicLink() && /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f.name)) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * 判断 L3 根目录是否存在可同步的 journal/ 或 works/ 分片文件。
 * @param {string} dataDir
 * @param {string} [l3Dir]
 * @returns {boolean}
 */
export function hasAnyL3Archives(dataDir, l3Dir) {
  try {
    const root = resolveL3Root(dataDir, { l3Dir });
    return hasBookJsonlFiles(root, 'journal') || hasBookJsonlFiles(root, 'works');
  } catch {
    return false;
  }
}

/**
 * 使用 rclone copy（只增不删，绝不删除他机分片）增量同步 L3 双册至云端独立目录。
 * @param {{
 *   remote: string,
 *   dataDir: string,
 *   l3Dir?: string,
 *   rcloneBin?: string,
 *   slimTotalBytes?: number,
 *   slimFreeBytes?: number,
 *   minFreeSkipBytes?: number,
 *   execRclone?: Function
 * }} opts
 */
export function syncL3ToRclone(opts = {}) {
  const { remoteRoot, remotePath } = splitRcloneRemote(opts.remote);
  if (!opts.dataDir) throw new Error('请指定记忆账本目录');
  const dataDir = checkedPath(opts.dataDir);
  const l3Root = resolveL3Root(dataDir, { l3Dir: opts.l3Dir });

  const hasJournal = hasBookJsonlFiles(l3Root, 'journal');
  const hasWorks = hasBookJsonlFiles(l3Root, 'works');
  if (!hasJournal && !hasWorks) {
    return {
      attempted: true,
      ok: true,
      skipped: true,
      mode: 'empty',
      remote: remotePath,
      syncedBooks: [],
      skippedBooks: [],
      reason: '本地暂无 L3 归档文件',
      warnings: [],
    };
  }

  const exec = typeof opts.execRclone === 'function' ? opts.execRclone : defaultExecRclone;
  const rcloneBin = opts.execRclone
    ? String(opts.rcloneBin || 'rclone')
    : resolveRcloneBin(opts.rcloneBin);
  const proxyEnv = opts.execRclone ? {} : detectSystemProxyEnv(process.env);
  const mergedEnv = { ...process.env, ...proxyEnv };
  const warnings = [];

  const execRclone = (bin, args, env) => {
    try {
      return exec(bin, args, env);
    } catch {
      return { status: null };
    }
  };

  let policy = decideCloudPolicy(null, opts);
  const aboutRes = execRclone(rcloneBin, ['about', remoteRoot, '--json'], mergedEnv);
  if (aboutRes && !aboutRes.error && aboutRes.status === 0) {
    try {
      const parsedQuota = JSON.parse(aboutRes.stdout || '{}');
      policy = decideCloudPolicy(parsedQuota, opts);
    } catch {
      warnings.push('L3 云端配额格式无效，已降级为完整增量模式');
    }
  } else {
    warnings.push('查询 L3 云端配额失败，已降级为完整增量模式');
  }

  if (policy.mode === 'skip') {
    return {
      attempted: true,
      ok: true,
      skipped: true,
      mode: 'skip',
      remote: remotePath,
      syncedBooks: [],
      skippedBooks: [...(hasJournal ? ['journal'] : []), ...(hasWorks ? ['works'] : [])],
      reason: policy.reason,
      quota: policy.quota,
      warnings,
    };
  }

  const syncedBooks = [];
  const skippedBooks = [];
  const joinRemote = (book) => (remotePath.endsWith(':') ? `${remotePath}${book}` : `${remotePath}/${book}`);

  const copyBook = (book) => {
    const localBookDir = checkedPath(l3Root, book);
    const res = execRclone(
      rcloneBin,
      ['copy', localBookDir, joinRemote(book), '--include', '*.jsonl', '--update'],
      mergedEnv
    );
    if (!res || res.error || res.status !== 0) {
      const status = Number.isInteger(res?.status) ? ` (exit ${res.status})` : '';
      throw new Error(`上传 L3 ${book} 失败${status}`);
    }
    syncedBooks.push(book);
  };

  if (hasJournal) copyBook('journal');
  if (hasWorks) {
    if (policy.mode === 'slim') {
      skippedBooks.push('works');
      warnings.push('云盘配额受限（slim 模式），L3 增量同步仅上传 journal/，已跳过 works/');
    } else {
      copyBook('works');
    }
  }

  return {
    attempted: true,
    ok: true,
    skipped: false,
    mode: policy.mode,
    remote: remotePath,
    syncedBooks,
    skippedBooks,
    quota: policy.quota,
    reason: policy.reason,
    warnings,
  };
}
