import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { BACKUP_FILE_RE, backupLedger } from '../scripts/backup.mjs';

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
    return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  };

  let httpProxy = '';
  let httpsProxy = '';

  if (rawServer.includes('=')) {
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
  const raw = String(remoteSpec || '').trim().replace(/\/+$/, '');
  const colonIdx = raw.indexOf(':');
  if (colonIdx <= 0) {
    throw new Error(`无效的 rclone 远端路径：${remoteSpec}（应形如 remote:FolderName）`);
  }
  return {
    remoteRoot: raw.slice(0, colonIdx + 1),
    remotePath: raw,
  };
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
  const execRclone = typeof opts.execRclone === 'function' ? opts.execRclone : defaultExecRclone;
  const rcloneBin = opts.execRclone
    ? String(opts.rcloneBin || 'rclone')
    : resolveRcloneBin(opts.rcloneBin);

  const proxyEnv = opts.execRclone ? {} : detectSystemProxyEnv(process.env);
  const mergedEnv = { ...process.env, ...proxyEnv };
  const warnings = [];

  const runRcloneOrThrow = (args, actionDesc) => {
    const res = execRclone(rcloneBin, args, mergedEnv);
    if (!res || res.error || res.status !== 0) {
      const detail =
        res?.error?.message || (res?.stderr || res?.stdout || '').trim() || `exit ${res?.status}`;
      throw new Error(`${actionDesc}失败：${detail}`);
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
      warnings.push(`解析云盘配额失败，降级按完整模式上传：${err?.message || err}`);
    }
  } else {
    const aboutErr =
      aboutRes?.error?.message ||
      (aboutRes?.stderr || aboutRes?.stdout || '').trim() ||
      `exit ${aboutRes?.status}`;
    warnings.push(`查询云盘配额失败，降级按完整模式上传：${aboutErr}`);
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
  let uploadPath = path.resolve(String(opts.localArchivePath || ''));
  let uploadName = opts.localArchiveName || path.basename(uploadPath);
  let uploadSizeBytes =
    typeof opts.localSizeBytes === 'number'
      ? opts.localSizeBytes
      : fs.existsSync(uploadPath)
        ? fs.statSync(uploadPath).size
        : 0;
  let slimTmpDir = '';

  try {
    if (policy.mode === 'slim') {
      slimTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cloud-slim-'));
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

    runRcloneOrThrow(['copyto', uploadPath, `${remotePath}/${uploadName}`], '上传云盘备份');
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
  const listRes = execRclone(rcloneBin, ['lsjson', remotePath, '--files-only'], mergedEnv);
  if (listRes && !listRes.error && listRes.status === 0) {
    try {
      const items = JSON.parse(listRes.stdout || '[]');
      const backups = (Array.isArray(items) ? items : [])
        .filter((it) => it && typeof it.Name === 'string' && BACKUP_FILE_RE.test(it.Name))
        .sort((a, b) => {
          const sa = extractArchiveTimestamp(a.Name);
          const sb = extractArchiveTimestamp(b.Name);
          if (sb !== sa) return sb.localeCompare(sa);
          return String(b.ModTime || '').localeCompare(String(a.ModTime || ''));
        });

      if (backups.length > 0) {
        keptCount = Math.min(backups.length, policy.keep);
      }

      for (const oldItem of backups.slice(policy.keep)) {
        const delRes = execRclone(
          rcloneBin,
          ['deletefile', `${remotePath}/${oldItem.Name}`],
          mergedEnv
        );
        if (delRes && !delRes.error && delRes.status === 0) {
          rotatedRemoved.push(oldItem.Name);
        } else {
          const delErr =
            delRes?.error?.message ||
            (delRes?.stderr || delRes?.stdout || '').trim() ||
            `exit ${delRes?.status}`;
          warnings.push(`清理云盘旧备份 ${oldItem.Name} 失败：${delErr}`);
        }
      }
    } catch (err) {
      warnings.push(`解析云盘备份列表失败，跳过远端轮转：${err?.message || err}`);
    }
  } else {
    const listErr =
      listRes?.error?.message ||
      (listRes?.stderr || listRes?.stdout || '').trim() ||
      `exit ${listRes?.status}`;
    warnings.push(`列出云盘备份列表失败，跳过远端轮转：${listErr}`);
  }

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
