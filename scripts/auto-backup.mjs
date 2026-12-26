#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ordinaryFile, checkedPath } from '../lib/fs-safe.mjs';
import { redactFields, redactText } from '../lib/redact.mjs';
import {
  deriveDefaultL3Remote,
  hasAnyL3Archives,
  resolveL3PullBooks,
  splitRcloneRemote,
  syncBackupToRclone,
  syncL3ToRclone,
} from '../lib/cloud.mjs';
import { ensureStore, getDataDir, readGuestModeState, readLedgerConfig } from '../lib/store.mjs';
import { runMaintenance, shouldRunScheduledMaintenance } from '../lib/maintain.mjs';
import { formatLocalISO } from '../lib/workspace.mjs';
import { syncRepo } from './sync.mjs';
import { backupLedger, checkBackupSource } from './backup.mjs';

export const TERMINAL_TITLE = '哈基秘书 · 定时自动备份';
const TOTAL_STEPS = 5;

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

function formatSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDuration(ms) {
  const safeMs = Number.isFinite(ms) && ms >= 0 ? ms : 0;
  const totalSec = safeMs / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)} 秒`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.round(totalSec % 60);
  return secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分`;
}

export function formatLocalTime(date = new Date()) {
  const d = date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date();
  return formatLocalISO(d).slice(11, 19);
}

/**
 * 在交互式终端（TTY）中输出 ANSI OSC 序列设置窗口/标签页标题；非 TTY 静默跳过以避免污染管道日志。
 * @param {string} title
 * @param {{ isTTY?: boolean, write?: Function }} [stream]
 * @returns {boolean}
 */
export function writeTerminalTitle(title, stream = process.stdout) {
  if (!stream || !stream.isTTY || typeof stream.write !== 'function') return false;
  const cleanTitle = redactText(String(title || ''))
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleanTitle) return false;
  if (stream === process.stdout && process.platform === 'win32') {
    try {
      process.title = cleanTitle;
    } catch {
      // 忽略不支持设置进程标题的受限环境
    }
  }
  stream.write(`\x1b]0;${cleanTitle}\x07`);
  return true;
}

/**
 * 将结构化进度事件格式化为带本地时间戳的脱敏中文单行文本。
 * @param {{ step?: number, totalSteps?: number, sub?: boolean, message?: string }} event
 * @param {Date} [date]
 * @returns {string}
 */
export function formatProgressLine(event, date = new Date()) {
  const time = formatLocalTime(date);
  const msg = redactText(String(event?.message || '')).replace(/[\r\n]+/g, ' ').trim();
  if (event?.sub) {
    return `[${time}]   ↳ ${msg}`;
  }
  if (Number.isInteger(event?.step) && event.step >= 1) {
    const total = Number.isInteger(event?.totalSteps) && event.totalSteps >= 1 ? event.totalSteps : TOTAL_STEPS;
    return `[${time}] [${event.step}/${total}] ${msg}`;
  }
  return `[${time}] ${msg}`;
}

/**
 * 无人值守自动备份主流程：
 * 1) 若已初始化 .git 且未传 skipSync，先尝试双向 Git 同步（失败仅记警告，绝不阻断本地冷备份）；
 * 2) 调用 backupLedger 打 .tar.gz 冷备份并按 keep 份数轮转清理；
 * 3) 若传入 rcloneRemote，则自动检测云端剩余/总配额并上传完整包或缩减包（失败仅记警告，绝不阻断前两轨）；
 * 4) 若启用 L3 云端远端，则增量同步 L3 原话归档双册；
 * 5) 按周期或 --maintain 联动执行零 LLM 机械保洁，最后追加一行紧凑 JSON 观测记录到 <dataDir>/backup.log。
 * @param {{
 *   dataDir?: string,
 *   dest: string,
 *   keep?: number,
 *   branch?: string,
 *   skipSync?: boolean,
 *   rcloneRemote?: string,
 *   l3Remote?: string,
 *   l3Dir?: string,
 *   noL3Sync?: boolean,
 *   l3PullBooks?: string[] | string,
 *   noL3Pull?: boolean,
 *   rcloneBin?: string,
 *   cloudKeepFull?: number,
 *   cloudKeepSlim?: number,
 *   slimTotalBytes?: number,
 *   slimFreeBytes?: number,
 *   minFreeSkipBytes?: number,
 *   maintain?: boolean,
 *   skipMaintain?: boolean,
 *   onProgress?: (event: Record<string, any>) => void,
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
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  const report = (step, phase, status, message, extra = {}) => {
    emitProgress(onProgress, {
      step,
      totalSteps: TOTAL_STEPS,
      phase,
      status,
      message,
      ...extra,
    });
  };

  if (readGuestModeState(dataDir).isGuest) {
    const reason = '检测到借机临时模式，已跳过宿主机自动备份、云端同步与维护';
    report(1, 'guest-guard', 'skipped', reason);
    return {
      ok: true,
      skipped: true,
      reason,
      dataDir,
      dest,
      sync: { attempted: false, ok: false, skipped: true },
      backup: { skipped: true },
      cloud: { attempted: false, ok: false, skipped: true },
      l3Cloud: { attempted: false, ok: false, skipped: true },
      maintain: { attempted: false, ok: false, skipped: true },
      warnings: [reason],
    };
  }

  ensureStore(dataDir);
  const warnings = [];
  let syncSummary = { attempted: false, ok: false, skipped: true };

  // [1/5] Git 同步
  if (!skipSync && fs.existsSync(checkedPath(dataDir, '.git'))) {
    syncSummary = { attempted: true, ok: false, skipped: false };
    report(1, 'git-sync', 'start', `Git 同步：正在拉取并推送记忆仓库（分支 ${branch}）...`);
    try {
      const sRes = syncRepo({ dataDir, branch });
      if (sRes.conflict) {
        warnings.push('Git 同步存在冲突，已跳过推送');
        syncSummary = { attempted: true, ok: false, conflict: true, files: (sRes.files || []).map(file => redactText(file)) };
        report(1, 'git-sync', 'warn', 'Git 同步：检测到冲突，已跳过推送并继续后续备份');
      } else {
        syncSummary = {
          attempted: true,
          ok: true,
          committed: Boolean(sRes.committed),
          pushed: Boolean(sRes.pushed),
        };
        report(
          1,
          'git-sync',
          'done',
          `Git 同步：完成（${syncSummary.committed ? '已提交新改动' : '无新改动'}，${syncSummary.pushed ? '已推送远端' : '无需推送'}）`
        );
      }
    } catch (err) {
      warnings.push('Git 同步异常，已继续执行本地冷备份');
      syncSummary = { attempted: true, ok: false, error: 'Git 同步失败' };
      report(1, 'git-sync', 'warn', 'Git 同步：执行异常，已跳过并继续执行本地冷备份');
    }
  } else {
    const skipReason = skipSync ? '已按 --skip-sync 跳过' : '未初始化 Git 仓库';
    report(1, 'git-sync', 'skipped', `Git 同步：未启用或已跳过（${skipReason}）`);
  }

  // [2/5] 本地冷备份打包与轮转
  report(2, 'local-backup', 'start', '本地冷备份：正在打包账本并执行份数轮转...');
  const backupRes = backupLedger({
    dataDir,
    dest,
    keep,
    l3Dir: opts.l3Dir,
    ...(opts.now ? { now: opts.now } : {}),
  });
  const localRotatedNote =
    Array.isArray(backupRes.rotatedRemoved) && backupRes.rotatedRemoved.length > 0
      ? `，清理旧包 ${backupRes.rotatedRemoved.length} 份`
      : '';
  report(
    2,
    'local-backup',
    'done',
    `本地冷备份：完成（${backupRes.archiveName}，${formatSize(backupRes.sizeBytes)}，保留 ${backupRes.keptCount}/${keep} 份${localRotatedNote}）`
  );

  // [3/5] 云端备份包上传与轮转（rclone）
  let cloudSummary = { attempted: false, ok: false, skipped: true };
  let cloudNetworkUnreachable = false;
  let cloudRemoteRoot = '';
  if (rcloneRemote) {
    try {
      cloudRemoteRoot = splitRcloneRemote(rcloneRemote).remoteRoot;
    } catch {
      cloudRemoteRoot = '';
    }
    cloudSummary = { attempted: true, ok: false, skipped: false };
    report(3, 'cloud-backup', 'start', '云端备份上传（rclone）：正在检查云端配额并准备上传...');
    try {
      const cRes = syncBackupToRclone({
        remote: rcloneRemote,
        dataDir,
        l3Dir: opts.l3Dir,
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
        ...(onProgress
          ? {
              onProgress: (subEvent) => {
                report(3, 'cloud-backup', subEvent?.status || 'progress', subEvent?.message || '', {
                  ...subEvent,
                  sub: true,
                });
              },
            }
          : {}),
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
      if (cloudSummary.skipped) {
        report(3, 'cloud-backup', 'skipped', `云端备份上传（rclone）：已安全跳过（${cRes.reason || '配额受限'}）`);
      } else {
        const modeLabel = cloudSummary.mode === 'slim' ? '缩减型' : '完整型';
        const cloudRotatedNote =
          Array.isArray(cRes.rotatedRemoved) && cRes.rotatedRemoved.length > 0
            ? `，清理旧包 ${cRes.rotatedRemoved.length} 份`
            : '';
        report(
          3,
          'cloud-backup',
          'done',
          `云端备份上传（rclone）：完成（${modeLabel}，${cRes.archiveName}，${formatSize(cRes.sizeBytes)}，保留 ${cRes.keptCount}/${cRes.keep} 份${cloudRotatedNote}）`
        );
      }
    } catch (err) {
      cloudNetworkUnreachable = Boolean(err?.networkUnreachable || err?.code === 'CLOUD_UNREACHABLE');
      const msg = cloudNetworkUnreachable
        ? '云端网络不可达或连接超时，已快速失败'
        : '云端操作失败，请检查远端、认证和配额';
      warnings.push(`云盘(rclone)备份异常（不影响本地与 Git 备份）：${msg}`);
      cloudSummary = { attempted: true, ok: false, remote: '', error: msg };
      report(3, 'cloud-backup', 'warn', `云端备份上传（rclone）：异常，已跳过（${msg}）`);
    }
  } else {
    report(3, 'cloud-backup', 'skipped', '云端备份上传（rclone）：未配置远端，已跳过');
  }

  // [4/5] L3 原话归档云端增量同步
  const cfg = readLedgerConfig(dataDir);
  const effectivePullBooks = resolveL3PullBooks(cfg, opts);
  const explicitL3Remote = String(opts.l3Remote || cfg.l3Remote || '').trim();
  let effectiveL3Remote = '';
  let l3SkipReason = '';
  if (opts.noL3Sync) {
    l3SkipReason = '已按 --no-l3-sync 跳过';
  } else if (cfg.l3SyncEnabled === false) {
    l3SkipReason = '配置已关闭 L3 云端同步';
  } else if (explicitL3Remote) {
    effectiveL3Remote = explicitL3Remote;
  } else if (rcloneRemote) {
    if (effectivePullBooks.length > 0 || hasAnyL3Archives(dataDir, opts.l3Dir)) {
      try {
        effectiveL3Remote = deriveDefaultL3Remote(rcloneRemote);
      } catch {
        effectiveL3Remote = '';
        l3SkipReason = '无法推导默认 L3 云端目录';
      }
    } else {
      l3SkipReason = '本地暂无 L3 归档分片且未启用跨机拉取';
    }
  } else {
    l3SkipReason = '未配置云端远端';
  }

  let l3CloudSummary = { attempted: false, ok: false, skipped: true };
  let l3RemoteRoot = '';
  if (effectiveL3Remote) {
    try {
      l3RemoteRoot = splitRcloneRemote(effectiveL3Remote).remoteRoot;
    } catch {
      l3RemoteRoot = '';
    }
  }
  if (effectiveL3Remote && cloudNetworkUnreachable && cloudRemoteRoot && l3RemoteRoot === cloudRemoteRoot) {
    const reason = '同远端云盘刚因网络不可达超时失败，已熔断跳过 L3 重复等待';
    warnings.push(`云盘(rclone) L3 同步已跳过：${reason}`);
    l3CloudSummary = { attempted: true, ok: false, skipped: true, remote: '', reason };
    report(4, 'l3-sync', 'skipped', `L3 原话归档云端同步：${reason}`);
  } else if (effectiveL3Remote) {
    l3CloudSummary = { attempted: true, ok: false, skipped: false };
    report(4, 'l3-sync', 'start', 'L3 原话归档云端同步：开始校验并增量同步双册分片（耗时较长，请耐心等待）...');
    try {
      const l3Res = syncL3ToRclone({
        remote: effectiveL3Remote,
        dataDir,
        l3Dir: opts.l3Dir,
        ...(opts.l3PullBooks !== undefined ? { l3PullBooks: opts.l3PullBooks } : {}),
        ...(opts.noL3Pull ? { noL3Pull: true } : {}),
        rcloneBin: opts.rcloneBin,
        slimTotalBytes: opts.slimTotalBytes,
        slimFreeBytes: opts.slimFreeBytes,
        minFreeSkipBytes: opts.minFreeSkipBytes,
        execRclone: opts.execRclone,
        ...(onProgress
          ? {
              onProgress: (subEvent) => {
                report(4, 'l3-sync', subEvent?.status || 'progress', subEvent?.message || '', {
                  ...subEvent,
                  sub: true,
                });
              },
            }
          : {}),
      });
      if (Array.isArray(l3Res.warnings) && l3Res.warnings.length > 0) {
        warnings.push(...l3Res.warnings);
      }
      l3CloudSummary = {
        attempted: true,
        ok: Boolean(l3Res.ok),
        skipped: Boolean(l3Res.skipped),
        mode: l3Res.mode,
        remote: l3Res.remote,
        syncedBooks: l3Res.syncedBooks,
        skippedBooks: l3Res.skippedBooks,
        pulledCount: l3Res.pulledCount || 0,
        ...(l3Res.pullFailedCount > 0 ? { pullFailedCount: l3Res.pullFailedCount } : {}),
        ...(Array.isArray(l3Res.pulledBooks) && l3Res.pulledBooks.length > 0
          ? { pulledBooks: l3Res.pulledBooks }
          : {}),
        ...(l3Res.reason ? { reason: l3Res.reason } : {}),
      };
      if (l3CloudSummary.skipped) {
        report(4, 'l3-sync', 'skipped', `L3 原话归档云端同步：已安全跳过（${l3Res.reason || '无须同步'}）`);
      } else {
        const syncedLabel = (l3Res.syncedBooks || []).join('+') || '无';
        const pulledNote = l3Res.pulledCount > 0 ? `，拉取他机 ${l3Res.pulledCount} 片` : '';
        const skippedBooksNote =
          Array.isArray(l3Res.skippedBooks) && l3Res.skippedBooks.length > 0
            ? `，跳过 ${l3Res.skippedBooks.join('+')}`
            : '';
        report(4, 'l3-sync', 'done', `L3 原话归档云端同步：完成（已同步 ${syncedLabel}${pulledNote}${skippedBooksNote}）`);
      }
    } catch (error) {
      const msg = error?.code === 'L3_UPLOAD_WITHHELD' ? redactText(error.message)
        : 'L3 云端增量同步失败，请检查远端、认证和配额';
      warnings.push(`云盘(rclone) L3 同步异常（不影响本地与 Git 备份）：${msg}`);
      l3CloudSummary = { attempted: true, ok: false, remote: '', error: msg };
      report(4, 'l3-sync', 'warn', `L3 原话归档云端同步：异常，已跳过（${msg}）`);
    }
  } else {
    report(4, 'l3-sync', 'skipped', `L3 原话归档云端同步：未启用或已跳过（${l3SkipReason || '未配置'}）`);
  }

  // [5/5] 本地冷备份已落盘后，按周期（默认 7 天）或 --maintain 联动执行一次零 LLM 机械保洁；失败仅记告警，绝不阻断备份
  let maintenanceSummary = { attempted: false, ok: false, skipped: true, reason: 'disabled' };
  if (!opts.skipMaintain) {
    const forceMaintain = Boolean(opts.maintain);
    const schedule = shouldRunScheduledMaintenance(dataDir, {
      ...(opts.now ? { now: opts.now } : {}),
    });
    if (forceMaintain || schedule.due) {
      maintenanceSummary = { attempted: true, ok: false, skipped: false };
      report(5, 'maintenance', 'start', '定期机械保洁：正在清理冗余临时/备份文件并巡检健康状态...');
      try {
        const mRes = runMaintenance(dataDir, {
          trigger: 'auto-backup',
          ...(opts.now ? { now: opts.now } : {}),
        });
        if (Array.isArray(mRes.warnings) && mRes.warnings.length > 0) {
          warnings.push(...mRes.warnings);
        }
        maintenanceSummary = {
          attempted: true,
          ok: true,
          skipped: false,
          removedBakCount: mRes.summary.removedBakCount,
          removedTmpCount: mRes.summary.removedTmpCount,
          rotatedLogCount: mRes.summary.rotatedLogCount,
          quarantinedSessionBadLines: mRes.summary.quarantinedSessionBadLines,
          prunedConvGuards: mRes.summary.prunedConvGuards,
          reclaimedBytes: mRes.summary.reclaimedBytes,
          dreamQueueActive: mRes.summary.dreamQueueActive,
          overallHealth: mRes.summary.overallHealth,
        };
        const cleanedCount = maintenanceSummary.removedBakCount + maintenanceSummary.removedTmpCount;
        report(
          5,
          'maintenance',
          'done',
          `定期机械保洁：完成（清理 ${cleanedCount} 件，回收 ${formatSize(maintenanceSummary.reclaimedBytes)}，待办 ${maintenanceSummary.dreamQueueActive} 项，健康度 ${maintenanceSummary.overallHealth}）`
        );
      } catch {
        warnings.push('定期机械保洁执行异常（不影响本地、Git 与云端备份）');
        maintenanceSummary = { attempted: true, ok: false, skipped: false, error: '机械保洁失败' };
        report(5, 'maintenance', 'warn', '定期机械保洁：执行异常，已跳过（不影响备份）');
      }
    } else {
      maintenanceSummary = {
        attempted: false,
        ok: true,
        skipped: true,
        reason: schedule.reason,
        intervalDays: schedule.intervalDays,
        elapsedDays: schedule.elapsedDays,
      };
      const skipDetail =
        schedule.reason === 'disabled'
          ? '配置已关闭机械保洁'
          : typeof schedule.elapsedDays === 'number' && typeof schedule.intervalDays === 'number'
            ? `未到期，距上次约 ${schedule.elapsedDays} 天 / 周期 ${schedule.intervalDays} 天`
            : schedule.reason || '未到期';
      report(5, 'maintenance', 'skipped', `定期机械保洁：已跳过（${skipDetail}）`);
    }
  } else {
    maintenanceSummary = { attempted: false, ok: true, skipped: true, reason: 'flag-skipped' };
    report(5, 'maintenance', 'skipped', '定期机械保洁：已跳过（已按 --no-maintain 关闭）');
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
    ...(effectiveL3Remote ? { l3Cloud: l3CloudSummary } : {}),
    maintenance: maintenanceSummary,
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
    l3Cloud: l3CloudSummary,
    maintenance: maintenanceSummary,
    warnings,
    logPath: path.join(dataDir, 'backup.log'),
  };
}

export function parseCliArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--data-dir' && argv[i + 1]) flags.dataDir = argv[++i];
    else if (a === '--dest' && argv[i + 1]) flags.dest = argv[++i];
    else if (a === '--keep' && argv[i + 1]) flags.keep = Number(argv[++i]);
    else if (a === '--branch' && argv[i + 1]) flags.branch = argv[++i];
    else if (a === '--skip-sync') flags.skipSync = true;
    else if (a === '--rclone-remote' && argv[i + 1]) flags.rcloneRemote = argv[++i];
    else if (a === '--l3-remote' && argv[i + 1]) flags.l3Remote = argv[++i];
    else if (a === '--l3-dir' && argv[i + 1]) flags.l3Dir = argv[++i];
    else if (a === '--no-l3-sync') flags.noL3Sync = true;
    else if (a === '--l3-pull-books' && i + 1 < argv.length) {
      const rawBooks = String(argv[++i] || '').trim();
      flags.l3PullBooks = rawBooks
        ? rawBooks.split(',').map((s) => s.trim()).filter(Boolean)
        : [];
    }
    else if (a === '--no-l3-pull') flags.noL3Pull = true;
    else if (a === '--rclone-bin' && argv[i + 1]) flags.rcloneBin = argv[++i];
    else if (a === '--cloud-keep-full' && argv[i + 1]) flags.cloudKeepFull = Number(argv[++i]);
    else if (a === '--cloud-keep-slim' && argv[i + 1]) flags.cloudKeepSlim = Number(argv[++i]);
    else if (a === '--maintain') flags.maintain = true;
    else if (a === '--no-maintain') flags.skipMaintain = true;
    else if (a === '--quiet' || a === '-q') flags.quiet = true;
  }
  return flags;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const flags = parseCliArgs(process.argv.slice(2));
  const quiet = Boolean(flags.quiet);
  const startedAt = Date.now();
  try {
    if (!quiet) {
      writeTerminalTitle(TERMINAL_TITLE, process.stdout);
      console.log(
        `[${formatLocalTime()}] [哈基秘书自动备份] 定时备份已启动，完成后窗口会自动关闭，请勿手动中断...`
      );
    }
    const onProgress = quiet
      ? undefined
      : (event) => {
          if (!event?.sub && Number.isInteger(event?.step) && event.step >= 1 && event.status === 'start') {
            writeTerminalTitle(`${TERMINAL_TITLE} [${event.step}/${event.totalSteps || TOTAL_STEPS}]`, process.stdout);
          }
          console.log(formatProgressLine(event));
        };
    const res = runAutoBackup({ ...flags, ...(onProgress ? { onProgress } : {}) });
    const cloudLabel = !res.cloud.attempted
      ? '未启用'
      : !res.cloud.ok
        ? '已跳过(见告警)'
        : res.cloud.skipped
          ? `安全跳过(${res.cloud.reason})`
          : `成功(${res.cloud.mode === 'slim' ? '缩减型' : '完整型'}, 保留${res.cloud.keptCount}/${res.cloud.keep}份)`;
    const l3Label = !res.l3Cloud.attempted
      ? '未启用'
      : !res.l3Cloud.ok
        ? '已跳过(见告警)'
        : res.l3Cloud.skipped
          ? `安全跳过(${res.l3Cloud.reason})`
          : `成功(${(res.l3Cloud.syncedBooks || []).join('+')}${res.l3Cloud.pulledCount > 0 ? `, 拉取${res.l3Cloud.pulledCount}片` : ''})`;
    const maintLabel = !res.maintenance?.attempted
      ? `跳过(${res.maintenance?.reason || '未到期'})`
      : !res.maintenance.ok
        ? '异常(见告警)'
        : `完成(清理${res.maintenance.removedBakCount + res.maintenance.removedTmpCount}件, 待办${res.maintenance.dreamQueueActive}项)`;
    const elapsedText = formatDuration(Date.now() - startedAt);
    if (!quiet) {
      writeTerminalTitle(`${TERMINAL_TITLE} [完成]`, process.stdout);
    }
    console.log(
      redactText(
        `${quiet ? '' : `[${formatLocalTime()}] [哈基秘书自动备份] 全部流程完成（耗时 ${elapsedText}）｜`}自动备份完成: ${res.backup.archivePath} (${(res.backup.sizeBytes / 1024).toFixed(1)} KB)` +
          `｜Git 同步: ${res.sync.skipped ? '未启用' : res.sync.ok ? '成功' : '已跳过(见告警)'}` +
          `｜云端(rclone): ${cloudLabel}` +
          `｜L3 增量: ${l3Label}` +
          `｜定期保洁: ${maintLabel}`
      )
    );
    if (res.warnings.length > 0) {
      for (const w of res.warnings) {
        console.warn(`[警告] ${redactText(w)}`);
      }
    }
  } catch (err) {
    if (!quiet) {
      writeTerminalTitle(`${TERMINAL_TITLE} [失败]`, process.stdout);
    }
    console.error('[agy-memory:auto-backup] 自动备份失败，请检查账本、备份位置及权限');
    process.exit(1);
  }
}
