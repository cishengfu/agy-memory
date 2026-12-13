#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDataDir } from '../lib/store.mjs';
import { runMaintenance, shouldRunScheduledMaintenance } from '../lib/maintain.mjs';

function parseCliArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--data-dir' && argv[i + 1]) flags.dataDir = argv[++i];
    else if (a === '--dry-run') flags.dryRun = true;
    else if (a === '--force') flags.force = true;
    else if (a === '--scheduled') flags.scheduled = true;
    else if (a === '--json') flags.json = true;
  }
  return flags;
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const flags = parseCliArgs(process.argv.slice(2));
    const dataDir = flags.dataDir ? path.resolve(flags.dataDir) : getDataDir();

    if (flags.scheduled && !flags.force) {
      const check = shouldRunScheduledMaintenance(dataDir);
      if (!check.due) {
        if (flags.json) {
          console.log(JSON.stringify({ ok: true, skipped: true, schedule: check }, null, 2));
        } else {
          console.log(
            `[agy-memory:maintain] 跳过定期保洁（原因：${check.reason}，周期 ${check.intervalDays} 天` +
              `${check.elapsedDays !== null ? `，已过 ${check.elapsedDays} 天` : ''}）`
          );
        }
        process.exit(0);
      }
    }

    const res = runMaintenance(dataDir, {
      dryRun: Boolean(flags.dryRun),
      trigger: 'cli',
    });

    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      const s = res.summary;
      const modeLabel = s.dryRun ? '只读预览' : '执行完成';
      console.log(
        `清醒梦机械保洁(${modeLabel})：清理 .bak ${s.removedBakCount} 个｜.tmp ${s.removedTmpCount} 个｜` +
          `压缩 L3 works ${s.compressedWorksCount || 0} 片｜` +
          `轮转日志 ${s.rotatedLogCount} 个｜隔离会话坏行 ${s.quarantinedSessionBadLines} 条｜` +
          `修剪过期会话守卫 ${s.prunedConvGuards} 条｜释放 ${formatBytes(s.reclaimedBytes)}｜` +
          `语义待办 ${s.dreamQueueActive}/${s.dreamQueueTotal} 项`
      );
      if (res.warnings.length > 0) {
        for (const w of res.warnings) {
          console.warn(`[警告] ${w}`);
        }
      }
    }
  } catch {
    console.error('[agy-memory:maintain] 机械保洁执行失败，请检查账本目录及权限');
    process.exit(1);
  }
}
