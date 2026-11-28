#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureStore, getDataDir, getDeviceId } from '../lib/store.mjs';

export const BACKUP_FILE_RE = /^agy-memory-(backup|slim)-(\d{8}-\d{6})-(.+)\.tar\.gz$/;

function formatBackupStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

/**
 * 将整个记忆账本打包为 .tar.gz 冷备份，落盘至指定目录并按 keep 份数轮转清理。
 * 通过 os.tmpdir() 纯 ASCII 临时文件避开 Windows 中文输出路径与跨盘符 rename 问题。
 * @param {{ dataDir?: string, dest: string, keep?: number, slim?: boolean, now?: Date }} opts
 */
export function backupLedger(opts = {}) {
  const dataDir = opts.dataDir ? path.resolve(opts.dataDir) : getDataDir();
  const dest = String(opts.dest || '').trim();
  if (!dest) {
    throw new Error('请通过 --dest 指定冷备份输出目录（例如云盘同步目录或移动硬盘路径）');
  }
  const destDir = path.resolve(dest);
  const keep = Number(opts.keep) >= 1 ? Math.floor(Number(opts.keep)) : 14;
  const slim = Boolean(opts.slim);

  ensureStore(dataDir);
  const deviceId = getDeviceId(dataDir);
  fs.mkdirSync(destDir, { recursive: true });

  const stamp = formatBackupStamp(opts.now ? new Date(opts.now) : new Date());
  const prefix = slim ? 'agy-memory-slim' : 'agy-memory-backup';
  const archiveName = `${prefix}-${stamp}-${deviceId}.tar.gz`;
  const archivePath = path.join(destDir, archiveName);
  const tmpTar = path.join(
    os.tmpdir(),
    `agy-backup-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.tar.gz`
  );

  const excludes = ['--exclude=.agy-memory.lock', '--exclude=*.tmp'];
  if (slim) {
    excludes.push(
      '--exclude=.git',
      '--exclude=backup.log',
      '--exclude=state.json',
      '--exclude=sessions.jsonl'
    );
  }

  try {
    const tarRes = spawnSync('tar', ['-czf', tmpTar, ...excludes, '-C', dataDir, '.'], {
      encoding: 'utf8',
    });
    if (tarRes.status !== 0) {
      const msg = (tarRes.stderr || tarRes.stdout || '').trim() || `exit ${tarRes.status}`;
      throw new Error(`tar 打包失败：${msg}`);
    }
    fs.copyFileSync(tmpTar, archivePath);
  } finally {
    if (fs.existsSync(tmpTar)) {
      try {
        fs.unlinkSync(tmpTar);
      } catch {
        // 忽略临时文件清理失败
      }
    }
  }

  const sizeBytes = fs.statSync(archivePath).size;

  // 自动轮转清理超出 keep 份数的旧包
  const allArchives = listBackups({ dest: destDir });
  const rotatedRemoved = [];
  for (const oldItem of allArchives.slice(keep)) {
    try {
      fs.unlinkSync(oldItem.path);
      rotatedRemoved.push(oldItem.name);
    } catch {
      // 忽略单次删除失败
    }
  }

  return {
    ok: true,
    slim,
    dataDir,
    destDir,
    archiveName,
    archivePath,
    sizeBytes,
    keptCount: Math.min(allArchives.length, keep),
    rotatedRemoved,
  };
}

/**
 * 列出指定目录下的全部冷备份包（按时间倒序）。
 * @param {{ dest: string }} opts
 */
export function listBackups(opts = {}) {
  const dest = String(opts.dest || '').trim();
  if (!dest) return [];
  const destDir = path.resolve(dest);
  if (!fs.existsSync(destDir)) return [];

  return fs
    .readdirSync(destDir, { withFileTypes: true })
    .filter((d) => d.isFile() && BACKUP_FILE_RE.test(d.name))
    .map((d) => {
      const fullPath = path.join(destDir, d.name);
      const stat = fs.statSync(fullPath);
      const m = d.name.match(BACKUP_FILE_RE);
      return {
        name: d.name,
        path: fullPath,
        kind: m ? m[1] : 'backup',
        stamp: m ? m[2] : '',
        deviceId: m ? m[3] : '',
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
      };
    })
    .sort((a, b) => {
      if (b.stamp !== a.stamp) return b.stamp.localeCompare(a.stamp);
      return b.mtimeMs - a.mtimeMs;
    });
}

/**
 * 从冷备份归档还原到目标目录（默认拒绝覆盖非空目录，除非显式传 force=true）。
 * @param {{ archivePath: string, targetDir: string, force?: boolean }} opts
 */
export function restoreLedger(opts = {}) {
  const archivePath = path.resolve(String(opts.archivePath || '').trim());
  const targetDir = path.resolve(String(opts.targetDir || '').trim());
  const force = Boolean(opts.force);

  if (!opts.archivePath || !fs.existsSync(archivePath)) {
    throw new Error(`未找到冷备份文件：${opts.archivePath || ''}`);
  }
  if (!opts.targetDir) {
    throw new Error('请通过 --target 指定要还原到的目标目录');
  }

  if (fs.existsSync(targetDir)) {
    const entries = fs.readdirSync(targetDir);
    if (entries.length > 0 && !force) {
      throw new Error(
        `目标目录非空（${targetDir}），为防止覆盖已有数据已中止还原；请改用空目录演练或显式传入 --force`
      );
    }
  }

  fs.mkdirSync(targetDir, { recursive: true });
  const tmpTar = path.join(
    os.tmpdir(),
    `agy-restore-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.tar.gz`
  );

  try {
    fs.copyFileSync(archivePath, tmpTar);
    const tarRes = spawnSync('tar', ['-xzf', tmpTar, '-C', targetDir], { encoding: 'utf8' });
    if (tarRes.status !== 0) {
      const msg = (tarRes.stderr || tarRes.stdout || '').trim() || `exit ${tarRes.status}`;
      throw new Error(`tar 解压还原失败：${msg}`);
    }
  } finally {
    if (fs.existsSync(tmpTar)) {
      try {
        fs.unlinkSync(tmpTar);
      } catch {
        // 忽略临时文件清理失败
      }
    }
  }

  return { ok: true, archivePath, targetDir };
}

/**
 * 生成供用户手动复制执行的定时冷备份系统命令（绝不自动修改系统计划任务）。
 * @param {{
 *   dest: string,
 *   dataDir?: string,
 *   time?: string,
 *   keep?: number,
 *   rcloneRemote?: string,
 *   cloudKeepFull?: number,
 *   cloudKeepSlim?: number
 * }} opts
 */
export function buildScheduleHint(opts = {}) {
  const destDir = path.resolve(String(opts.dest || '').trim() || path.join(os.homedir(), 'agy-memory-backups'));
  const dataDir = opts.dataDir ? path.resolve(opts.dataDir) : getDataDir();
  const time = /^\d{2}:\d{2}$/.test(String(opts.time || '')) ? String(opts.time) : '22:00';
  const keep = Number(opts.keep) >= 1 ? Math.floor(Number(opts.keep)) : 14;
  const rcloneRemote = String(opts.rcloneRemote || '').trim();
  const cloudKeepFull = Number(opts.cloudKeepFull) >= 1 ? Math.floor(Number(opts.cloudKeepFull)) : 30;
  const cloudKeepSlim = Number(opts.cloudKeepSlim) >= 1 ? Math.floor(Number(opts.cloudKeepSlim)) : 7;
  const scriptPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'auto-backup.mjs');

  const winCloudFlags = rcloneRemote
    ? ` --rclone-remote \\"${rcloneRemote}\\" --cloud-keep-full ${cloudKeepFull} --cloud-keep-slim ${cloudKeepSlim}`
    : '';
  const unixCloudFlags = rcloneRemote
    ? ` --rclone-remote "${rcloneRemote}" --cloud-keep-full ${cloudKeepFull} --cloud-keep-slim ${cloudKeepSlim}`
    : '';

  const windowsSchtasks =
    `schtasks /Create /TN "AGY-Memory-AutoBackup" /SC DAILY /ST ${time} /F /TR ` +
    `"\\"${process.execPath}\\" \\"${scriptPath}\\" --data-dir \\"${dataDir}\\" --dest \\"${destDir}\\" --keep ${keep}${winCloudFlags}"`;

  const [hh, mm] = time.split(':');
  const unixCron =
    `${Number(mm)} ${Number(hh)} * * * "${process.execPath}" "${scriptPath}" ` +
    `--data-dir "${dataDir}" --dest "${destDir}" --keep ${keep}${unixCloudFlags}`;

  return { windowsSchtasks, unixCron, destDir, dataDir, time, keep, rcloneRemote };
}

function parseCliArgs(argv) {
  const cmd = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'backup';
  const positionals = [];
  const flags = {};

  for (let i = cmd === argv[0] ? 1 : 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--data-dir' && argv[i + 1]) flags.dataDir = argv[++i];
    else if (a === '--dest' && argv[i + 1]) flags.dest = argv[++i];
    else if (a === '--target' && argv[i + 1]) flags.targetDir = argv[++i];
    else if (a === '--keep' && argv[i + 1]) flags.keep = Number(argv[++i]);
    else if (a === '--time' && argv[i + 1]) flags.time = argv[++i];
    else if (a === '--slim') flags.slim = true;
    else if (a === '--force') flags.force = true;
    else if (a === '--rclone-remote' && argv[i + 1]) flags.rcloneRemote = argv[++i];
    else if (a === '--cloud-keep-full' && argv[i + 1]) flags.cloudKeepFull = Number(argv[++i]);
    else if (a === '--cloud-keep-slim' && argv[i + 1]) flags.cloudKeepSlim = Number(argv[++i]);
    else if (!a.startsWith('--')) positionals.push(a);
  }
  return { cmd, positionals, flags };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const { cmd, positionals, flags } = parseCliArgs(process.argv.slice(2));
    if (cmd === 'backup') {
      const res = backupLedger({
        dataDir: flags.dataDir,
        dest: flags.dest,
        keep: flags.keep,
        slim: flags.slim,
      });
      console.log(
        `冷备份已完成: ${res.archivePath} (${(res.sizeBytes / 1024).toFixed(1)} KB)｜当前保留 ${res.keptCount} 份` +
          (res.rotatedRemoved.length ? `｜已清理旧包 ${res.rotatedRemoved.length} 份` : '')
      );
    } else if (cmd === 'list') {
      const items = listBackups({ dest: flags.dest });
      if (items.length === 0) {
        console.log('暂无备份包。');
      } else {
        for (const it of items) {
          console.log(`- ${it.name} (${(it.sizeBytes / 1024).toFixed(1)} KB)`);
        }
      }
    } else if (cmd === 'restore') {
      const res = restoreLedger({
        archivePath: positionals[0],
        targetDir: flags.targetDir,
        force: flags.force,
      });
      console.log(`已还原冷备份 ${res.archivePath} -> ${res.targetDir}`);
    } else if (cmd === 'schedule-hint') {
      const hint = buildScheduleHint({
        dest: flags.dest,
        dataDir: flags.dataDir,
        time: flags.time,
        keep: flags.keep,
        rcloneRemote: flags.rcloneRemote,
        cloudKeepFull: flags.cloudKeepFull,
        cloudKeepSlim: flags.cloudKeepSlim,
      });
      console.log('### Windows 计划任务注册命令（手动复制到终端按需执行）\n' + hint.windowsSchtasks);
      console.log('\n### macOS / Linux crontab 示例\n' + hint.unixCron);
    } else {
      console.error(`未知子命令：${cmd}（支持 backup / list / restore / schedule-hint）`);
      process.exit(1);
    }
  } catch (err) {
    console.error(`[agy-memory:backup] ${err?.message || err}`);
    process.exit(1);
  }
}
