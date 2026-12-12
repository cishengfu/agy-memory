#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureStore, getDataDir, getDeviceId, readGuestModeState, readLedgerConfig, withFileLock } from '../lib/store.mjs';

import { redactText } from '../lib/redact.mjs';
import { checkedPath, ordinaryFile } from '../lib/fs-safe.mjs';
import { copyLedgerEntry, omittedEntry } from '../lib/archive.mjs';

export const BACKUP_FILE_RE = /^agy-memory-(backup|slim)-(\d{8}-\d{6})-([A-Za-z0-9._-]{1,40})(?:\+([a-f0-9]{16})\.([a-f0-9]{32}))?\.tar\.gz$/;

// These local receipts contain only names and hashes, never authentication keys.
function receiptPath(dir, archiveName) {
  return ordinaryFile(checkedPath(dir, '.agy-backup-owner', archiveName));
}

export function ownedArchive(dataDir, name, deviceId) {
  const found = BACKUP_FILE_RE.exec(name);
  if (!found || !found[4] || found[3] !== deviceId) return false;
  const receipt = receiptPath(dataDir, name);
  const stat = fs.lstatSync(receipt, { throwIfNoEntry: false });
  return Boolean(stat && stat.size === Buffer.byteLength(name) && fs.readFileSync(receipt, 'utf8') === name);
}

export function digestFile(file) {
  const fd = fs.openSync(ordinaryFile(file), 'r');
  const chunk = Buffer.allocUnsafe(128 * 1024);
  const hash = crypto.createHash('md5');
  try {
    for (let n; (n = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0;) hash.update(chunk.subarray(0, n));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

function pathInside(base, candidate) {
  const relative = path.relative(base, candidate);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

function walkTree(root, visit, skip = () => false, parts = []) {
  for (const item of fs.readdirSync(checkedPath(root, ...parts), { withFileTypes: true })) {
    const children = [...parts, item.name];
    if (skip(children)) continue;
    const file = checkedPath(root, ...children);
    if (item.isDirectory()) {
      visit(children, file, true);
      walkTree(root, visit, skip, children);
    } else {
      visit(children, ordinaryFile(file), false);
    }
  }
}

function copyTree(source, target, skip) {
  walkTree(source, (parts, file, directory) => {
    const out = checkedPath(target, ...parts);
    if (directory) fs.mkdirSync(out, { mode: 0o700, recursive: true });
    else copyLedgerEntry(parts, file, out);
  }, skip);
}

function cleanPrivate(dir) {
  try { fs.rmSync(checkedPath(dir), { recursive: true, force: true }); } catch { /* private staging only */ }
}

function localPath(value) {
  if (typeof value !== 'string' || !value.trim() || redactText(value) !== value || value.split(/[\\/]/).includes('..') ||
      /^[A-Za-z]:(?![\\/])/.test(value) || (process.platform !== 'win32' && path.win32.isAbsolute(value) && !path.isAbsolute(value))) {
    throw new Error('需要有效的本机路径');
  }
  return checkedPath(path.resolve(value.trim()));
}

function formatBackupStamp(date = new Date()) {
  if (!Number.isFinite(date.getTime())) throw new Error('备份时间无效');
  const pad = n => String(n).padStart(2, '0');
  return [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate()), '-',
    pad(date.getHours()), pad(date.getMinutes()), pad(date.getSeconds())].join('');
}

export function checkBackupSource(dir) {
  const dataDir = localPath(dir);
  if (dataDir === path.parse(dataDir).root || path.relative(os.homedir(), dataDir) === '' ||
      (fs.existsSync(dataDir) && fs.readdirSync(dataDir).length && !hasLedger(dataDir))) {
    throw new Error('备份源不是可识别的独立账本目录');
  }
  return dataDir;
}

export function backupLedger(opts = {}) {
  const dataDir = checkBackupSource(opts.dataDir || getDataDir());
  if (readGuestModeState(dataDir).isGuest) {
    throw new Error('检测到当前账本处于借机临时模式，已拒绝执行宿主机冷备份');
  }
  const destDir = localPath(opts.dest);
  if (pathInside(dataDir, destDir)) throw new Error('请将备份写入账本目录外');
  const keep = Number(opts.keep) >= 1 ? Math.floor(Number(opts.keep)) : 14;
  const slim = Boolean(opts.slim);
  const stamp = formatBackupStamp(opts.now ? new Date(opts.now) : new Date());
  ensureStore(dataDir);
  const deviceId = getDeviceId(dataDir);
  fs.mkdirSync(destDir, { recursive: true });
  const stage = fs.mkdtempSync(path.join(destDir, '.agy-staging-'));
  try {
    const snapshot = path.join(stage, 'snapshot');
    fs.mkdirSync(snapshot, { mode: 0o700 });
    const eligible = withFileLock(dataDir, () => {
      // 自定义 L3 根也可以位于账本内部。仅排除已配置根下的双册。
      const config = readLedgerConfig(dataDir);
      const roots = [opts.l3Dir, process.env.AGY_MEMORY_L3_DIR, config.l3ArchiveDir,
        ...(config.l3ExtraDirs || []), ...(process.env.AGY_MEMORY_L3_EXTRA_DIRS || '').split(path.delimiter)];
      const key = process.platform === 'win32' ? name => name.toLowerCase() : name => name;
      const books = new Set();
      const ledgerPaths = new Set([dataDir, fs.realpathSync.native(dataDir)]);
      for (const root of roots) {
        if (typeof root !== 'string' || !root.trim()) continue;
        const full = path.resolve(root.trim());
        for (const ledger of ledgerPaths) {
          if (!pathInside(ledger, full)) continue;
          const relative = path.relative(ledger, full);
          for (const book of ['journal', 'works']) books.add(key(path.join(relative, book)));
        }
      }
      copyTree(dataDir, snapshot, parts => omittedEntry(parts, slim) || books.has(key(path.join(...parts))));
      return new Set(listBackups({ dest: destDir }).map(item => item.name));
    });
    const packed = path.join(stage, 'archive');
    const fd = fs.openSync(packed, 'wx', 0o600);
    try {
      const res = spawnSync('tar', ['-czf', '-', '-C', snapshot, '.'], {
        stdio: ['ignore', fd, 'ignore'], env: { ...process.env, TAR_OPTIONS: '', COPYFILE_DISABLE: '1' },
      });
      if (res.status !== 0) throw new Error('tar 打包失败');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    const digest = digestFile(packed);
    const stem = ['agy-memory', slim ? 'slim' : 'backup', stamp, deviceId].join('-');
    const body = stem + '+' + crypto.randomBytes(8).toString('hex') + '.' + digest;
    const archiveName = body + '.tar.gz';
    const archivePath = ordinaryFile(checkedPath(destDir, archiveName));
    const sizeBytes = fs.statSync(packed).size;
    return withFileLock(dataDir, () => {
      let older = listBackups({ dest: destDir }).filter(item =>
        item.kind === (slim ? 'slim' : 'backup') && ownedArchive(dataDir, item.name, deviceId));
      if (older.length >= keep) {
        older = older.filter(old => {
          try { return digestFile(old.path) === BACKUP_FILE_RE.exec(old.name)[5]; }
          catch { return false; }
        });
      }
      fs.mkdirSync(checkedPath(dataDir, '.agy-backup-owner'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(receiptPath(dataDir, archiveName), archiveName, { flag: 'wx', mode: 0o600 });
      // Reserve the name without clobbering, then publish on the same volume.
      fs.closeSync(fs.openSync(archivePath, 'wx', 0o600));
      try { fs.renameSync(packed, archivePath); }
      catch (err) { try { fs.unlinkSync(archivePath); } catch {} throw err; }
      const rotatedRemoved = [];
      for (const old of older.slice(keep - 1)) {
        if (!eligible.has(old.name)) continue;
        try { fs.unlinkSync(ordinaryFile(old.path)); rotatedRemoved.push(old.name); }
        catch { /* retained if busy */ }
      }
      const keptCount = 1 + older.length - rotatedRemoved.length;
      return { ok: true, slim, dataDir, destDir, archiveName, archivePath, sizeBytes, keptCount, rotatedRemoved };
    });
  } finally { cleanPrivate(stage); }
}

export function listBackups(opts = {}) {
  if (!opts.dest) return [];
  const destDir = localPath(opts.dest);
  if (!fs.existsSync(destDir)) return [];
  const items = [];
  for (const d of fs.readdirSync(destDir, { withFileTypes: true })) {
    const m = BACKUP_FILE_RE.exec(d.name);
    if (!d.isFile() || !m) continue;
    const file = checkedPath(destDir, d.name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1) continue;
    items.push({ name: d.name, path: file, kind: m[1], stamp: m[2], deviceId: m[3], sizeBytes: stat.size, mtimeMs: stat.mtimeMs });
  }
  return items.sort((a, b) => b.stamp.localeCompare(a.stamp) || b.mtimeMs - a.mtimeMs);
}

function hasLedger(dir) {
  const types = ['memories.jsonl', 'preferences.md', 'projects.md', 'memories', 'topics'].map(name => {
    const stat = fs.lstatSync(checkedPath(dir, name), { throwIfNoEntry: false });
    return name === 'memories' || name === 'topics' ? stat?.isDirectory() : stat?.isFile();
  });
  return Boolean(types[0] || types[3] || types[4] || (types[1] && types[2]));
}

function sameBytes(left, right) {
  if (fs.statSync(left).size !== fs.statSync(right).size) return false;
  const a = fs.openSync(left, 'r');
  try {
    const b = fs.openSync(right, 'r');
    const x = Buffer.allocUnsafe(64 * 1024), y = Buffer.allocUnsafe(x.length);
    try {
      for (;;) {
        const n = fs.readSync(a, x, 0, x.length, null);
        if (fs.readSync(b, y, 0, y.length, null) !== n) return false;
        if (!n) return true;
        if (!x.subarray(0, n).equals(y.subarray(0, n))) return false;
      }
    } finally { fs.closeSync(b); }
  } finally { fs.closeSync(a); }
}

export function restoreLedger(opts = {}) {
  const archivePath = ordinaryFile(localPath(opts.archivePath));
  const targetDir = localPath(opts.targetDir);
  if (!fs.existsSync(archivePath) || targetDir === path.parse(targetDir).root || pathInside(targetDir, archivePath)) {
    throw new Error('需要独立的归档和还原目录');
  }
  const parent = path.dirname(targetDir);
  fs.mkdirSync(parent, { recursive: true });
  const stage = fs.mkdtempSync(path.join(parent, '.agy-restore-'));
  try {
    const fd = fs.openSync(archivePath, 'r');
    let res;
    try {
      res = spawnSync(process.execPath, [fileURLToPath(new URL('../lib/archive.mjs', import.meta.url)), stage], {
        stdio: [fd, 'ignore', 'ignore'],
      });
    } finally { fs.closeSync(fd); }
    if (res.status !== 0 || !hasLedger(stage)) throw new Error('归档损坏、含不安全条目或缺少账本文件');
    if (!fs.existsSync(targetDir)) {
      fs.renameSync(stage, targetDir);
    } else {
      withFileLock(targetDir, () => {
        const entries = fs.readdirSync(targetDir).filter(name => name !== '.agy-memory.lock');
        if (entries.length && (!opts.force || !hasLedger(targetDir))) {
          throw new Error('目标目录非空。请指定空目录，或对已有账本显式使用 --force');
        }
        const directories = [], files = [];
        walkTree(stage, (parts, file, isDir) => {
          const dest = checkedPath(targetDir, ...parts);
          if (isDir) {
            if (fs.existsSync(dest) && !fs.lstatSync(dest).isDirectory()) throw new Error('现有文件与还原目录冲突');
            directories.push(dest);
          } else {
            ordinaryFile(dest);
            files.push({ parts, file, dest });
          }
        });
        const missing = [];
        for (const f of files) {
          if (!fs.existsSync(f.dest)) missing.push(f);
          else if (!sameBytes(f.file, f.dest)) {
            throw new Error('现有账本内容与归档不同，已停止还原。请改用新的空目录');
          }
        }
        for (const dir of directories) fs.mkdirSync(dir, { recursive: true });
        // The complete source is staged next to the target. Linking publishes it
        // atomically without replacing a name that appeared after preflight.
        for (const f of missing) {
          try { fs.linkSync(f.file, f.dest); }
          catch (err) {
            if (!['ENOTSUP','EOPNOTSUPP','EPERM','EXDEV','ENOSYS'].includes(err.code)) throw err;
            fs.copyFileSync(f.file, f.dest, fs.constants.COPYFILE_EXCL);
          }
          fs.unlinkSync(f.file);
        }
      });
    }
    return { ok: true, archivePath, targetDir };
  } finally { cleanPrivate(stage); }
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
export function parseBackupRemote(spec) {
  const value = String(spec || '').trim();
  const colon = value.indexOf(':');
  const alias = value.slice(0, colon), folder = value.slice(colon + 1).replace(/\/+$/, '');
  if (redactText(value) !== value || colon < 1 || value[colon + 1] === '/' || !/^[A-Za-z0-9_][A-Za-z0-9_ .-]*$/.test(alias) || /^[A-Za-z]$/.test(alias) ||
      /[. ]$/.test(alias) || /[\x00-\x1f\\:"?*|<>@=#%;&$!\x27\x60]/.test(folder) ||
      (folder && folder.split('/').some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part)))) {
    throw new Error('需要有效的 rclone 已配置远端及相对子目录');
  }
  return { remoteRoot: alias + ':', remotePath: alias + ':' + folder };
}

export function buildScheduleHint(opts = {}) {
  const destDir = path.resolve(String(opts.dest || '').trim() || path.join(os.homedir(), 'agy-memory-backups'));
  const dataDir = opts.dataDir ? path.resolve(opts.dataDir) : getDataDir();
  const time = /^\d{2}:\d{2}$/.test(String(opts.time || '')) ? String(opts.time) : '22:00';
  const keep = Number(opts.keep) >= 1 ? Math.floor(Number(opts.keep)) : 14;
  const rcloneRemote = String(opts.rcloneRemote || '').trim();
  const l3Remote = String(opts.l3Remote || '').trim();
  const cloudKeepFull = Number(opts.cloudKeepFull) >= 1 ? Math.floor(Number(opts.cloudKeepFull)) : 30;
  const cloudKeepSlim = Number(opts.cloudKeepSlim) >= 1 ? Math.floor(Number(opts.cloudKeepSlim)) : 7;
  const scriptPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'auto-backup.mjs');

  if (rcloneRemote) parseBackupRemote(rcloneRemote);
  if (l3Remote) parseBackupRemote(l3Remote);
  for (const value of [dataDir, destDir, process.execPath, scriptPath, rcloneRemote, l3Remote]) {
    if (/[\x00-\x1f\x22\x27\x60$%!&|<>^()]/.test(value)) throw new Error('路径含有无法安全写入计划命令的字符');
  }
  const winCloudFlags =
    (rcloneRemote
      ? ` --rclone-remote \\"${rcloneRemote}\\" --cloud-keep-full ${cloudKeepFull} --cloud-keep-slim ${cloudKeepSlim}`
      : '') +
    (l3Remote ? ` --l3-remote \\"${l3Remote}\\"` : '');
  const unixCloudFlags =
    (rcloneRemote
      ? ` --rclone-remote "${rcloneRemote}" --cloud-keep-full ${cloudKeepFull} --cloud-keep-slim ${cloudKeepSlim}`
      : '') +
    (l3Remote ? ` --l3-remote "${l3Remote}"` : '');

  const windowsSchtasks =
    `schtasks /Create /TN "AGY-Memory-AutoBackup" /SC DAILY /ST ${time} /F /TR ` +
    `"\\"${process.execPath}\\" \\"${scriptPath}\\" --data-dir \\"${dataDir}\\" --dest \\"${destDir}\\" --keep ${keep}${winCloudFlags}"`;

  const [hh, mm] = time.split(':');
  const unixCron =
    `${Number(mm)} ${Number(hh)} * * * "${process.execPath}" "${scriptPath}" ` +
    `--data-dir "${dataDir}" --dest "${destDir}" --keep ${keep}${unixCloudFlags}`;

  return { windowsSchtasks, unixCron, destDir, dataDir, time, keep, rcloneRemote, l3Remote };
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
    else if (a === '--l3-remote' && argv[i + 1]) flags.l3Remote = argv[++i];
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
        l3Remote: flags.l3Remote,
        cloudKeepFull: flags.cloudKeepFull,
        cloudKeepSlim: flags.cloudKeepSlim,
      });
      console.log('### Windows 计划任务注册命令（手动复制到终端按需执行）\n' + hint.windowsSchtasks);
      console.log('\n### macOS / Linux crontab 示例\n' + hint.unixCron);
    } else {
      console.error('未知子命令（支持 backup / list / restore / schedule-hint）');
      process.exit(1);
    }
  } catch (err) {
    console.error('[agy-memory:backup] 操作失败，请检查路径、归档、目标现有内容及权限');
    process.exit(1);
  }
}
