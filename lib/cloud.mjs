import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { BACKUP_FILE_RE, backupLedger, checkBackupSource, digestFile, ownedArchive, parseBackupRemote } from '../scripts/backup.mjs';

import { checkedPath, ordinaryFile } from './fs-safe.mjs';
import { forEachJsonlLine, resolveL3Root } from './l3.mjs';
import { redactFields, redactText } from './redact.mjs';
import { getDeviceId } from './store.mjs';

function emitProgress(onProgress, event) {
  if (typeof onProgress !== 'function') return;
  try {
    const safeEvent = event && typeof event.message === 'string'
      ? { ...event, message: redactText(event.message) }
      : event;
    onProgress(safeEvent);
  } catch {
    // 进度回调异常绝不阻断备份主流程
  }
}

function extractMd5Hash(hashes) {
  if (!hashes || typeof hashes !== 'object') return '';
  for (const [key, val] of Object.entries(hashes)) {
    if (key.toLowerCase() === 'md5' && typeof val === 'string' && val.trim()) {
      return val.trim().toLowerCase();
    }
  }
  return '';
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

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
  const subcmd = Array.isArray(args) ? String(args[0] || '') : '';
  const timeout = subcmd === 'copy' || subcmd === 'copyto' ? 600000 : 90000;
  return spawnSync(rcloneBin, args, {
    encoding: 'utf8',
    env,
    timeout,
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
 *   onProgress?: (event: Record<string, any>) => void,
 *   execRclone?: (bin: string, args: string[], env: NodeJS.ProcessEnv) => { status: number | null, stdout?: string, stderr?: string, error?: Error }
 * }} opts
 */
export function syncBackupToRclone(opts = {}) {
  const { remoteRoot, remotePath } = splitRcloneRemote(opts.remote);
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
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
  emitProgress(onProgress, {
    phase: 'cloud-backup',
    status: 'progress',
    stage: 'quota',
    message: '正在查询云盘配额...',
  });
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
        l3Dir: opts.l3Dir,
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
    emitProgress(onProgress, {
      phase: 'cloud-backup',
      status: 'progress',
      stage: 'upload',
      mode: policy.mode,
      archiveName: uploadName,
      sizeBytes: uploadSizeBytes,
      message: `正在上传${policy.mode === 'slim' ? '缩减型' : '完整型'}冷备份包 ${uploadName} (${formatBytes(uploadSizeBytes)})...`,
    });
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
  emitProgress(onProgress, {
    phase: 'cloud-backup',
    status: 'progress',
    stage: 'rotate',
    message: '上传完成，正在核验云端备份清单并轮转旧包...',
  });
  const rotatedRemoved = [];
  let keptCount = 1;
  const listRes = execRclone(rcloneBin, ['lsjson', remotePath, '--files-only', '--hash', '--hash-type', 'MD5'], mergedEnv);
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
        return extractMd5Hash(item.Hashes) === md5;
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

function* bookShards(l3Root, book) {
  const bookDir = checkedPath(l3Root, book);
  if (!fs.lstatSync(bookDir, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const dev of fs.readdirSync(bookDir, { withFileTypes: true })) {
    if (!dev.isDirectory() || dev.isSymbolicLink()) continue;
    const devDir = checkedPath(l3Root, book, dev.name);
    for (const day of fs.readdirSync(devDir, { withFileTypes: true })) {
      if (!day.isFile() || !/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(day.name)) continue;
      const file = ordinaryFile(checkedPath(l3Root, book, dev.name, day.name));
      yield { file, relative: dev.name + '/' + day.name };
    }
  }
}

// 日分片只追加。即使本地旧备份恢复后时间较新，也须验证云端字节确实是本地前缀。
function prefixMd5(file, bytes) {
  const hash = createHash('md5');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    while (bytes > 0) {
      const n = fs.readSync(fd, buffer, 0, Math.min(bytes, buffer.length), null);
      if (!n) throw new Error('核验期间本地 L3 分片发生变化，请重试');
      hash.update(buffer.subarray(0, n));
      bytes -= n;
    }
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

function canUploadShard(file) {
  let safe = true;
  let readRow = false;
  forEachJsonlLine(file, line => {
    try {
      const row = JSON.parse(line);
      readRow = true;
      safe = row !== null && typeof row === 'object' && !Array.isArray(row) &&
        JSON.stringify(row) === JSON.stringify(redactFields(row));
    } catch { safe = false; }
    return safe;
  });
  return safe && (readRow || fs.statSync(file).size === 0);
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
    return !bookShards(root, 'journal').next().done || !bookShards(root, 'works').next().done;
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
 *   onProgress?: (event: Record<string, any>) => void,
 *   execRclone?: Function
 * }} opts
 */
export function syncL3ToRclone(opts = {}) {
  const { remoteRoot, remotePath } = splitRcloneRemote(opts.remote);
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  if (!opts.dataDir) throw new Error('请指定记忆账本目录');
  const dataDir = checkedPath(opts.dataDir);
  const l3Root = resolveL3Root(dataDir, { l3Dir: opts.l3Dir });

  const journals = [...bookShards(l3Root, 'journal')];
  const works = [...bookShards(l3Root, 'works')];
  const hasJournal = journals.length > 0;
  const hasWorks = works.length > 0;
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
  emitProgress(onProgress, {
    phase: 'l3-sync',
    status: 'progress',
    stage: 'quota',
    journalCount: journals.length,
    worksCount: works.length,
    message: `本地发现 L3 分片（journal ${journals.length} 个，works ${works.length} 个），正在查询云端配额...`,
  });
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
  const conflicts = [];
  const withheld = [];
  const joinRemote = (book) => (remotePath.endsWith(':') ? `${remotePath}${book}` : `${remotePath}/${book}`);

  const copyBook = (book, shards) => {
    const destination = joinRemote(book);
    emitProgress(onProgress, {
      phase: 'l3-sync',
      status: 'progress',
      stage: 'list',
      book,
      total: shards.length,
      message: `[${book}] 正在读取云端分片清单（本地共 ${shards.length} 个分片）...`,
    });
    const listing = execRclone(rcloneBin,
      ['lsjson', destination, '--recursive', '--files-only', '--hash', '--hash-type', 'MD5'], mergedEnv);
    let objects = [];
    if (listing?.status === 0 && !listing.error) {
      try { objects = JSON.parse(listing.stdout); } catch { throw new Error('无法核验 L3 云端分片清单'); }
      if (!Array.isArray(objects)) throw new Error('L3 云端分片清单格式无效');
    } else if (listing?.status !== 3 || listing.error) {
      throw new Error(`读取 L3 ${book} 云端清单失败`);
    }
    const existing = new Map();
    for (const item of objects) {
      if (!item || typeof item.Path !== 'string') throw new Error('L3 云端对象路径无效');
      existing.set(item.Path, existing.has(item.Path) ? null : item);
    }
    emitProgress(onProgress, {
      phase: 'l3-sync',
      status: 'progress',
      stage: 'verify-start',
      book,
      total: shards.length,
      remoteCount: objects.length,
      message: `[${book}] 云端已有 ${objects.length} 个分片，开始逐片核验（共 ${shards.length} 个）...`,
    });
    const fresh = [], appends = [];
    let upToDate = 0;
    let bookConflicts = 0;
    let bookWithheld = 0;
    let lastReportAt = Date.now();
    const total = shards.length;
    const reportShard = (idx, relative, shardStatus, label, force = false) => {
      const now = Date.now();
      const shouldReport =
        force ||
        total <= 20 ||
        shardStatus !== 'up-to-date' ||
        idx % 5 === 0 ||
        idx === total ||
        now - lastReportAt >= 1500;
      if (!shouldReport) return;
      lastReportAt = now;
      emitProgress(onProgress, {
        phase: 'l3-sync',
        status: shardStatus === 'conflict' || shardStatus === 'withheld' ? 'warn' : 'progress',
        stage: 'verify-shard',
        book,
        current: idx,
        total,
        shard: relative,
        shardStatus,
        message: `[${book}] (${idx}/${total}) ${relative}：${label}`,
      });
    };

    for (let i = 0; i < total; i++) {
      const { file, relative } = shards[i];
      const idx = i + 1;
      const remote = existing.get(relative);
      const stat = fs.statSync(file);
      const size = stat.size;
      if (remote === undefined) {
        if (size >= 512 * 1024 || Date.now() - lastReportAt >= 1500) {
          lastReportAt = Date.now();
          emitProgress(onProgress, {
            phase: 'l3-sync',
            status: 'progress',
            stage: 'verify-shard',
            book,
            current: idx,
            total,
            shard: relative,
            shardStatus: 'checking',
            message: `[${book}] (${idx}/${total}) 正在脱敏核验新分片 ${relative} (${formatBytes(size)})...`,
          });
        }
        if (canUploadShard(file)) {
          fresh.push(relative);
          reportShard(idx, relative, 'fresh', `待新建 (${formatBytes(size)})`);
        } else {
          withheld.push(book + '/' + relative);
          bookWithheld++;
          reportShard(idx, relative, 'withheld', '含未脱敏内容或格式异常，已暂缓上传', true);
        }
        continue;
      }
      if (!remote || !Number.isSafeInteger(remote.Size) || remote.Size < 0 || remote.Size > size) {
        conflicts.push(book + '/' + relative);
        bookConflicts++;
        reportShard(idx, relative, 'conflict', '云端分片大于本地或元数据异常，保留两端原件', true);
        continue;
      }
      let digest = extractMd5Hash(remote.Hashes);
      // 无服务端摘要时，同尺寸且修改时间相同的旧片无需每天整片下载。
      // 对已有对象的任何覆盖仍必须通过字节前缀校验。
      if (!digest && size === remote.Size && Date.parse(remote.ModTime) === stat.mtime.getTime()) {
        upToDate++;
        reportShard(idx, relative, 'up-to-date', '已是最新');
        continue;
      }
      if (!digest) {
        lastReportAt = Date.now();
        emitProgress(onProgress, {
          phase: 'l3-sync',
          status: 'progress',
          stage: 'verify-shard',
          book,
          current: idx,
          total,
          shard: relative,
          shardStatus: 'downloading-md5',
          message: `[${book}] (${idx}/${total}) 云端无 MD5，正在下载摘要核验 ${relative}...`,
        });
        const result = execRclone(rcloneBin, ['md5sum', destination + '/' + relative, '--download'], mergedEnv);
        if (result?.status === 0 && !result.error) digest = result.stdout?.trimStart().split(/\s/)[0];
      } else if (size >= 1024 * 1024 || Date.now() - lastReportAt >= 1500) {
        lastReportAt = Date.now();
        emitProgress(onProgress, {
          phase: 'l3-sync',
          status: 'progress',
          stage: 'verify-shard',
          book,
          current: idx,
          total,
          shard: relative,
          shardStatus: 'checking',
          message: `[${book}] (${idx}/${total}) 正在校验分片 ${relative} (${formatBytes(size)})...`,
        });
      }
      if (!/^[a-f0-9]{32}$/i.test(digest || '') || prefixMd5(file, remote.Size) !== digest.toLowerCase()) {
        conflicts.push(book + '/' + relative);
        bookConflicts++;
        reportShard(idx, relative, 'conflict', '前缀摘要不一致，保留两端原件', true);
        continue;
      }
      if (size > remote.Size) {
        if (size >= 512 * 1024) {
          lastReportAt = Date.now();
          emitProgress(onProgress, {
            phase: 'l3-sync',
            status: 'progress',
            stage: 'verify-shard',
            book,
            current: idx,
            total,
            shard: relative,
            shardStatus: 'checking',
            message: `[${book}] (${idx}/${total}) 正在脱敏核验增量分片 ${relative} (${formatBytes(size)})...`,
          });
        }
        if (canUploadShard(file)) {
          appends.push(relative);
          reportShard(idx, relative, 'append', `待追加 (+${formatBytes(size - remote.Size)})`);
        } else {
          withheld.push(book + '/' + relative);
          bookWithheld++;
          reportShard(idx, relative, 'withheld', '含未脱敏内容或格式异常，已暂缓上传', true);
        }
      } else {
        upToDate++;
        reportShard(idx, relative, 'up-to-date', '已是最新');
      }
    }
    emitProgress(onProgress, {
      phase: 'l3-sync',
      status: 'progress',
      stage: 'verify-done',
      book,
      total,
      freshCount: fresh.length,
      appendCount: appends.length,
      upToDateCount: upToDate,
      conflictCount: bookConflicts,
      withheldCount: bookWithheld,
      message: `[${book}] 核验完成：待新增 ${fresh.length}、待追加 ${appends.length}、已最新 ${upToDate}` +
        (bookConflicts ? `、分歧 ${bookConflicts}` : '') +
        (bookWithheld ? `、暂缓 ${bookWithheld}` : ''),
    });
    if (fresh.length || appends.length) {
      const tmpDir = fs.mkdtempSync(path.join(checkedPath(os.tmpdir()), 'agy-l3-list-'));
      const list = path.join(tmpDir, 'files.txt');
      try {
        for (const [paths, flag, kindLabel] of [
          [fresh, '--ignore-existing', '新增'],
          [appends, '--ignore-times', '增量追加'],
        ]) {
          if (!paths.length) continue;
          emitProgress(onProgress, {
            phase: 'l3-sync',
            status: 'progress',
            stage: 'upload',
            book,
            count: paths.length,
            message: `[${book}] 正在上传 ${paths.length} 个${kindLabel}分片至云端...`,
          });
          fs.writeFileSync(list, paths.join('\n') + '\n', { mode: 0o600 });
          const res = execRclone(rcloneBin,
            ['copy', checkedPath(l3Root, book), destination, '--files-from-raw', list, flag], mergedEnv);
          if (!res || res.error || res.status !== 0) throw new Error(`上传 L3 ${book} 失败`);
        }
      } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
      emitProgress(onProgress, {
        phase: 'l3-sync',
        status: 'progress',
        stage: 'book-done',
        book,
        freshCount: fresh.length,
        appendCount: appends.length,
        upToDateCount: upToDate,
        message: `[${book}] 上传完成（新增 ${fresh.length}，追加 ${appends.length}，已最新 ${upToDate}）`,
      });
    } else {
      emitProgress(onProgress, {
        phase: 'l3-sync',
        status: 'progress',
        stage: 'book-done',
        book,
        freshCount: 0,
        appendCount: 0,
        upToDateCount: upToDate,
        message: `[${book}] 无需上传（已最新 ${upToDate} 个分片）`,
      });
    }
    syncedBooks.push(book);
  };

  if (hasJournal) copyBook('journal', journals);
  if (hasWorks) {
    if (policy.mode === 'slim') {
      skippedBooks.push('works');
      warnings.push('云盘配额受限（slim 模式），L3 增量同步仅上传 journal/，已跳过 works/');
      emitProgress(onProgress, {
        phase: 'l3-sync',
        status: 'skipped',
        stage: 'skip-book',
        book: 'works',
        message: '[works] 云盘配额受限（slim 模式），已跳过 works/',
      });
    } else {
      copyBook('works', works);
    }
  }

  if (conflicts.length || withheld.length) {
    const reasons = [];
    if (conflicts.length) reasons.push(`${conflicts.length} 个分片无法确认可安全追加，请核对 ${conflicts[0]}`);
    if (withheld.length) reasons.push(`${withheld.length} 个分片含未脱敏字段或记录无法校验，已跳过上传，请核对 ${withheld[0]}`);
    throw Object.assign(new Error('L3 已保留两端原件。' + reasons.join('。')), { code: 'L3_UPLOAD_WITHHELD' });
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
