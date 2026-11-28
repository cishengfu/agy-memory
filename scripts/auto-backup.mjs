#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureStore, getDataDir } from '../lib/store.mjs';
import { formatLocalISO } from '../lib/workspace.mjs';
import { syncRepo } from './sync.mjs';
import { backupLedger } from './backup.mjs';

/**
 * 无人值守自动备份主流程：
 * 1) 若已初始化 .git 且未传 skipSync，先尝试双向 Git 同步（失败仅记警告，绝不阻断本地冷备份）；
 * 2) 调用 backupLedger 打 .tar.gz 冷备份并按 keep 份数轮转清理；
 * 3) 追加一行紧凑 JSON 观测记录到 <dataDir>/backup.log。
 * @param {{
 *   dataDir?: string,
 *   dest: string,
 *   keep?: number,
 *   branch?: string,
 *   skipSync?: boolean,
 *   now?: Date
 * }} opts
 */
export function runAutoBackup(opts = {}) {
  const dataDir = opts.dataDir ? path.resolve(opts.dataDir) : getDataDir();
  const dest = String(opts.dest || '').trim();
  if (!dest) {
    throw new Error('请通过 --dest 指定冷备份输出目录');
  }
  const keep = Number(opts.keep) >= 1 ? Math.floor(Number(opts.keep)) : 14;
  const branch = String(opts.branch || 'main').trim() || 'main';
  const skipSync = Boolean(opts.skipSync);

  ensureStore(dataDir);
  const warnings = [];
  let syncSummary = { attempted: false, ok: false, skipped: true };

  if (!skipSync && fs.existsSync(path.join(dataDir, '.git'))) {
    syncSummary = { attempted: true, ok: false, skipped: false };
    try {
      const sRes = syncRepo({ dataDir, branch });
      if (sRes.conflict) {
        warnings.push(sRes.hint || 'Git 同步存在冲突，已跳过推送');
        syncSummary = { attempted: true, ok: false, conflict: true, files: sRes.files || [] };
      } else {
        syncSummary = {
          attempted: true,
          ok: true,
          committed: Boolean(sRes.committed),
          pushed: Boolean(sRes.pushed),
        };
      }
    } catch (err) {
      warnings.push(`Git 同步异常（已继续执行本地冷备份）：${err?.message || err}`);
      syncSummary = { attempted: true, ok: false, error: err?.message || String(err) };
    }
  }

  const backupRes = backupLedger({
    dataDir,
    dest,
    keep,
    ...(opts.now ? { now: opts.now } : {}),
  });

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
    ...(warnings.length > 0 ? { warnings } : {}),
  };

  try {
    fs.appendFileSync(path.join(dataDir, 'backup.log'), JSON.stringify(logEntry) + '\n', 'utf8');
  } catch {
    // 日志写入失败不影响备份成功结果
  }

  return {
    ok: true,
    sync: syncSummary,
    backup: backupRes,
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
  }
  return flags;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const flags = parseCliArgs(process.argv.slice(2));
    const res = runAutoBackup(flags);
    console.log(
      `自动备份完成: ${res.backup.archivePath} (${(res.backup.sizeBytes / 1024).toFixed(1)} KB)` +
        `｜Git 同步: ${res.sync.skipped ? '未启用' : res.sync.ok ? '成功' : '已跳过(见告警)'}`
    );
    if (res.warnings.length > 0) {
      for (const w of res.warnings) {
        console.warn(`[警告] ${w}`);
      }
    }
  } catch (err) {
    console.error(`[agy-memory:auto-backup] ${err?.message || err}`);
    process.exit(1);
  }
}
