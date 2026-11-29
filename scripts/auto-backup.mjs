#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ordinaryFile, checkedPath } from '../lib/fs-safe.mjs';
import { redactFields, redactText } from '../lib/redact.mjs';
import { syncBackupToRclone } from '../lib/cloud.mjs';
import { ensureStore, getDataDir } from '../lib/store.mjs';
import { formatLocalISO } from '../lib/workspace.mjs';
import { syncRepo } from './sync.mjs';
import { backupLedger, checkBackupSource } from './backup.mjs';

/**
 * 无人值守自动备份主流程：
 * 1) 若已初始化 .git 且未传 skipSync，先尝试双向 Git 同步（失败仅记警告，绝不阻断本地冷备份）；
 * 2) 调用 backupLedger 打 .tar.gz 冷备份并按 keep 份数轮转清理；
 * 3) 若传入 rcloneRemote，则自动检测云端剩余/总配额并上传完整包或缩减包（失败仅记警告，绝不阻断前两轨）；
 * 4) 追加一行紧凑 JSON 观测记录到 <dataDir>/backup.log。
 * @param {{
 *   dataDir?: string,
 *   dest: string,
 *   keep?: number,
 *   branch?: string,
 *   skipSync?: boolean,
 *   rcloneRemote?: string,
 *   rcloneBin?: string,
 *   cloudKeepFull?: number,
 *   cloudKeepSlim?: number,
 *   slimTotalBytes?: number,
 *   slimFreeBytes?: number,
 *   minFreeSkipBytes?: number,
 *   execRclone?: Function,
 *   now?: Date
 * }} opts
 */
export function runAutoBackup(opts = {}) {
  const dataDir = checkBackupSource(opts.dataDir || getDataDir());
  const dest = String(opts.dest || '').trim();
  if (!dest) {
    throw new Error('请通过 --dest 指定冷备份输出目录');
  }
  const keep = Number(opts.keep) >= 1 ? Math.floor(Number(opts.keep)) : 14;
  const branch = String(opts.branch || 'main').trim() || 'main';
  const skipSync = Boolean(opts.skipSync);
  const rcloneRemote = String(opts.rcloneRemote || '').trim();

  ensureStore(dataDir);
  const warnings = [];
  let syncSummary = { attempted: false, ok: false, skipped: true };

  if (!skipSync && fs.existsSync(checkedPath(dataDir, '.git'))) {
    syncSummary = { attempted: true, ok: false, skipped: false };
    try {
      const sRes = syncRepo({ dataDir, branch });
      if (sRes.conflict) {
        warnings.push('Git 同步存在冲突，已跳过推送');
        syncSummary = { attempted: true, ok: false, conflict: true, files: (sRes.files || []).map(file => redactText(file)) };
      } else {
        syncSummary = {
          attempted: true,
          ok: true,
          committed: Boolean(sRes.committed),
          pushed: Boolean(sRes.pushed),
        };
      }
    } catch (err) {
      warnings.push('Git 同步异常，已继续执行本地冷备份');
      syncSummary = { attempted: true, ok: false, error: 'Git 同步失败' };
    }
  }

  const backupRes = backupLedger({
    dataDir,
    dest,
    keep,
    ...(opts.now ? { now: opts.now } : {}),
  });

  let cloudSummary = { attempted: false, ok: false, skipped: true };
  if (rcloneRemote) {
    cloudSummary = { attempted: true, ok: false, skipped: false };
    try {
      const cRes = syncBackupToRclone({
        remote: rcloneRemote,
        dataDir,
        localArchivePath: backupRes.archivePath,
        localArchiveName: backupRes.archiveName,
        localSizeBytes: backupRes.sizeBytes,
        rcloneBin: opts.rcloneBin,
        keepFull: opts.cloudKeepFull,
        keepSlim: opts.cloudKeepSlim,
        slimTotalBytes: opts.slimTotalBytes,
        slimFreeBytes: opts.slimFreeBytes,
        minFreeSkipBytes: opts.minFreeSkipBytes,
        execRclone: opts.execRclone,
        ...(opts.now ? { now: opts.now } : {}),
      });
      if (Array.isArray(cRes.warnings) && cRes.warnings.length > 0) {
        warnings.push(...cRes.warnings);
      }
      cloudSummary = {
        attempted: true,
        ok: true,
        skipped: Boolean(cRes.skipped),
        mode: cRes.mode,
        remote: cRes.remote,
        ...(cRes.archiveName ? { archiveName: cRes.archiveName } : {}),
        ...(typeof cRes.sizeBytes === 'number' ? { sizeBytes: cRes.sizeBytes } : {}),
        ...(typeof cRes.keep === 'number' ? { keep: cRes.keep } : {}),
        ...(typeof cRes.keptCount === 'number' ? { keptCount: cRes.keptCount } : {}),
        ...(Array.isArray(cRes.rotatedRemoved) ? { rotatedRemoved: cRes.rotatedRemoved } : {}),
        ...(cRes.reason ? { reason: cRes.reason } : {}),
      };
    } catch (err) {
      const msg = '云端操作失败，请检查远端、认证和配额';
      warnings.push(`云盘(rclone)备份异常（不影响本地与 Git 备份）：${msg}`);
      cloudSummary = { attempted: true, ok: false, remote: '', error: msg };
    }
  }

  const logEntry = {
    ts: formatLocalISO(opts.now ? new Date(opts.now) : new Date()),
    ok: true,
    sync: syncSummary,
    backup: {
      archiveName: backupRes.archiveName,
      destDir: backupRes.destDir,
      sizeBytes: backupRes.sizeBytes,
      keptCount: backupRes.keptCount,
      rotatedRemoved: backupRes.rotatedRemoved,
    },
    ...(rcloneRemote ? { cloud: cloudSummary } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };

  try {
    fs.appendFileSync(ordinaryFile(checkedPath(dataDir, 'backup.log')), JSON.stringify(redactFields(logEntry)) + '\n', { mode: 0o600 });
  } catch {
    // 日志写入失败不影响备份成功结果
  }

  return {
    ok: true,
    sync: syncSummary,
    backup: backupRes,
    cloud: cloudSummary,
    warnings,
    logPath: path.join(dataDir, 'backup.log'),
  };
}

function parseCliArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--data-dir' && argv[i + 1]) flags.dataDir = argv[++i];
    else if (a === '--dest' && argv[i + 1]) flags.dest = argv[++i];
    else if (a === '--keep' && argv[i + 1]) flags.keep = Number(argv[++i]);
    else if (a === '--branch' && argv[i + 1]) flags.branch = argv[++i];
    else if (a === '--skip-sync') flags.skipSync = true;
    else if (a === '--rclone-remote' && argv[i + 1]) flags.rcloneRemote = argv[++i];
    else if (a === '--rclone-bin' && argv[i + 1]) flags.rcloneBin = argv[++i];
    else if (a === '--cloud-keep-full' && argv[i + 1]) flags.cloudKeepFull = Number(argv[++i]);
    else if (a === '--cloud-keep-slim' && argv[i + 1]) flags.cloudKeepSlim = Number(argv[++i]);
  }
  return flags;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const flags = parseCliArgs(process.argv.slice(2));
    const res = runAutoBackup(flags);
    const cloudLabel = !res.cloud.attempted
      ? '未启用'
      : !res.cloud.ok
        ? '已跳过(见告警)'
        : res.cloud.skipped
          ? `安全跳过(${res.cloud.reason})`
          : `成功(${res.cloud.mode === 'slim' ? '缩减型' : '完整型'}, 保留${res.cloud.keptCount}/${res.cloud.keep}份)`;
    console.log(
      `自动备份完成: ${res.backup.archivePath} (${(res.backup.sizeBytes / 1024).toFixed(1)} KB)` +
        `｜Git 同步: ${res.sync.skipped ? '未启用' : res.sync.ok ? '成功' : '已跳过(见告警)'}` +
        `｜云端(rclone): ${cloudLabel}`
    );
    if (res.warnings.length > 0) {
      for (const w of res.warnings) {
        console.warn(`[警告] ${w}`);
      }
    }
  } catch (err) {
    console.error('[agy-memory:auto-backup] 自动备份失败，请检查账本、备份位置及权限');
    process.exit(1);
  }
}
