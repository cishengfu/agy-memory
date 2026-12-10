import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { syncBackupToRclone, syncL3ToRclone } from '../lib/cloud.mjs';
import { backupLedger } from '../scripts/backup.mjs';
import { ensureStore } from '../lib/store.mjs';
import {
  TERMINAL_TITLE,
  formatProgressLine,
  parseCliArgs,
  runAutoBackup,
  writeTerminalTitle,
} from '../scripts/auto-backup.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AUTO_BACKUP_SCRIPT = path.join(REPO_ROOT, 'scripts', 'auto-backup.mjs');

function md5(buf) {
  return createHash('md5').update(buf).digest('hex');
}

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('writeTerminalTitle 与 formatProgressLine: TTY 写 OSC 标题、非 TTY 静默且强制脱敏防注入', () => {
  const chunks = [];
  const fakeTty = { isTTY: true, write: (s) => chunks.push(s) };
  assert.equal(writeTerminalTitle(TERMINAL_TITLE, fakeTty), true);
  assert.deepEqual(chunks, [`\x1b]0;${TERMINAL_TITLE}\x07`]);

  // 控制字符与凭据会被剥离或脱敏
  chunks.length = 0;
  writeTerminalTitle('标题\x07\x1b]2;evil\nBearer sk-abcdef1234567890abcd', fakeTty);
  assert.equal(chunks.length, 1);
  assert.ok(chunks[0].startsWith('\x1b]0;'));
  assert.ok(chunks[0].endsWith('\x07'));
  assert.equal(chunks[0].includes('sk-abcdef1234567890abcd'), false);
  assert.equal(chunks[0].slice(4, -1).includes('\x07'), false);

  // 非 TTY 绝不写入控制符
  const nonTtyChunks = [];
  assert.equal(writeTerminalTitle(TERMINAL_TITLE, { isTTY: false, write: (s) => nonTtyChunks.push(s) }), false);
  assert.equal(nonTtyChunks.length, 0);

  // formatProgressLine 支持主阶段与子进度且对敏感文本脱敏
  const fixedDate = new Date('2026-12-10T22:05:09+08:00');
  const mainLine = formatProgressLine(
    { step: 2, totalSteps: 5, message: '本地冷备份：完成 token=sk-abcdef1234567890abcd' },
    fixedDate
  );
  assert.match(mainLine, /^\[\d{2}:\d{2}:\d{2}\] \[2\/5\] 本地冷备份：完成 token=\[已隐藏\]$/);

  const subLine = formatProgressLine(
    { step: 4, totalSteps: 5, sub: true, message: '[journal] (1/2) dev1/2026-12-10.jsonl：待新建' },
    fixedDate
  );
  assert.match(subLine, /^\[\d{2}:\d{2}:\d{2}\]   ↳ \[journal\] \(1\/2\) dev1\/2026-12-10\.jsonl：待新建$/);

  // parseCliArgs 解析 --quiet / -q
  assert.equal(parseCliArgs(['--dest', 'D:/bak', '--quiet']).quiet, true);
  assert.equal(parseCliArgs(['--dest', 'D:/bak', '-q']).quiet, true);
  assert.equal(parseCliArgs(['--dest', 'D:/bak']).quiet, undefined);
});

test('syncL3ToRclone(onProgress): 实时上报清单、逐片核验、新增/追加上传进度，且回调异常不阻断同步', (t) => {
  const root = makeTempDir(t, 'l3-progress-');
  const dataDir = path.join(root, 'ledger');
  ensureStore(dataDir);

  const j1 = path.join(dataDir, 'journal', 'devA', '2026-12-09.jsonl');
  const j2 = path.join(dataDir, 'journal', 'devA', '2026-12-10.jsonl');
  const w1 = path.join(dataDir, 'works', 'devA', '2026-12-10.jsonl');
  fs.mkdirSync(path.dirname(j1), { recursive: true });
  fs.mkdirSync(path.dirname(w1), { recursive: true });
  const oldContent = '{"text":"已同步"}\n';
  fs.writeFileSync(j1, oldContent);
  fs.writeFileSync(j2, '{"text":"新分片"}\n');
  fs.writeFileSync(w1, '{"tool":"ok"}\n');

  const events = [];
  const execRclone = (_bin, args) => {
    if (args[0] === 'about') {
      return { status: 0, stdout: JSON.stringify({ total: 5 * 1024 ** 4, free: 4 * 1024 ** 4 }) };
    }
    if (args[0] === 'lsjson' && args[1].endsWith('/journal')) {
      return {
        status: 0,
        stdout: JSON.stringify([
          { Path: 'devA/2026-12-09.jsonl', Size: Buffer.byteLength(oldContent), Hashes: { MD5: md5(oldContent) } },
        ]),
      };
    }
    if (args[0] === 'lsjson') return { status: 0, stdout: '[]' };
    if (args[0] === 'copy') return { status: 0, stdout: '' };
    return { status: 0, stdout: '' };
  };

  const res = syncL3ToRclone({
    remote: 'gdrive:AGY-Memory-L3',
    dataDir,
    execRclone,
    onProgress: (ev) => events.push(ev),
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.syncedBooks, ['journal', 'works']);

  const messages = events.map((e) => e.message);
  assert.ok(messages.some((m) => m.includes('本地发现 L3 分片')));
  assert.ok(messages.some((m) => m.includes('[journal] 正在读取云端分片清单')));
  assert.ok(messages.some((m) => m.includes('devA/2026-12-09.jsonl：已是最新')));
  assert.ok(messages.some((m) => m.includes('devA/2026-12-10.jsonl：待新建')));
  assert.ok(messages.some((m) => m.includes('[journal] 正在上传 1 个新增分片至云端')));
  assert.ok(messages.some((m) => m.includes('[works] 上传完成')));

  // 回调抛出异常时绝不阻断 L3 同步
  const resWithBadCallback = syncL3ToRclone({
    remote: 'gdrive:AGY-Memory-L3',
    dataDir,
    execRclone,
    onProgress: () => {
      throw new Error('模拟 UI 回调崩溃');
    },
  });
  assert.equal(resWithBadCallback.ok, true);
});

test('runAutoBackup(onProgress): 覆盖 [1/5]~[5/5] 全阶段与子进度，默认静默且不改变 backup.log JSON 格式', (t) => {
  const root = makeTempDir(t, 'auto-backup-progress-');
  const dataDir = path.join(root, 'ledger');
  const destDir = path.join(root, 'backups');
  ensureStore(dataDir);

  const j1 = path.join(dataDir, 'journal', 'dev1', '2026-12-10.jsonl');
  fs.mkdirSync(path.dirname(j1), { recursive: true });
  fs.writeFileSync(j1, '{"text":"hello"}\n');

  const mockRclone = (_bin, args) => {
    if (args[0] === 'about') {
      return { status: 0, stdout: JSON.stringify({ total: 5 * 1024 ** 4, free: 4.5 * 1024 ** 4 }) };
    }
    if (args[0] === 'copyto' || args[0] === 'copy') return { status: 0, stdout: '' };
    if (args[0] === 'lsjson') return { status: 0, stdout: '[]' };
    return { status: 0, stdout: '' };
  };

  const events = [];
  const res = runAutoBackup({
    dataDir,
    dest: destDir,
    keep: 7,
    skipSync: true,
    rcloneRemote: 'gdrive:AGY-Memory-Backups',
    execRclone: mockRclone,
    onProgress: (ev) => events.push(ev),
  });

  assert.equal(res.ok, true);
  // 验证 1~5 主阶段全部上报
  for (const step of [1, 2, 3, 4, 5]) {
    assert.ok(
      events.some((e) => e.step === step && !e.sub),
      `缺少第 ${step}/5 阶段主进度事件`
    );
  }
  // 验证第 3、4 阶段透传了 rclone / L3 子进度
  assert.ok(events.some((e) => e.step === 3 && e.sub && e.stage === 'upload'));
  assert.ok(events.some((e) => e.step === 4 && e.sub && e.stage === 'verify-shard'));

  // 验证 backup.log 仍为紧凑单行 JSON 且不含进度事件杂项字段
  const logLines = fs.readFileSync(res.logPath, 'utf8').trim().split('\n');
  assert.equal(logLines.length, 1);
  const parsed = JSON.parse(logLines[0]);
  assert.equal(parsed.ok, true);
  assert.ok(parsed.ts && parsed.sync && parsed.backup && parsed.cloud && parsed.l3Cloud && parsed.maintenance);
  assert.equal('progress' in parsed, false);

  // 验证不传 onProgress 时完全静默（不输出 stdout）
  const origWrite = process.stdout.write;
  let captured = '';
  process.stdout.write = (chunk) => {
    captured += String(chunk);
    return true;
  };
  try {
    const silentRes = runAutoBackup({
      dataDir,
      dest: destDir,
      keep: 7,
      skipSync: true,
      skipMaintain: true,
    });
    assert.equal(silentRes.ok, true);
  } finally {
    process.stdout.write = origWrite;
  }
  assert.equal(captured, '');
});

test('auto-backup CLI 子进程: 默认输出开场说明与 [1/5]~[5/5] 实时进度，--quiet 关闭实时进度', (t) => {
  const root = makeTempDir(t, 'auto-backup-cli-');
  const dataDir = path.join(root, 'ledger');
  const destDir = path.join(root, 'backups');
  ensureStore(dataDir);

  const normal = spawnSync(
    process.execPath,
    [AUTO_BACKUP_SCRIPT, '--data-dir', dataDir, '--dest', destDir, '--skip-sync', '--no-maintain'],
    { encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(normal.status, 0, normal.stderr);
  assert.ok(normal.stdout.includes('[哈基秘书自动备份] 定时备份已启动，完成后窗口会自动关闭，请勿手动中断...'));
  assert.ok(normal.stdout.includes('[1/5] Git 同步'));
  assert.ok(normal.stdout.includes('[2/5] 本地冷备份：正在打包'));
  assert.ok(normal.stdout.includes('[2/5] 本地冷备份：完成'));
  assert.ok(normal.stdout.includes('[3/5] 云端备份上传'));
  assert.ok(normal.stdout.includes('[4/5] L3 原话归档云端同步'));
  assert.ok(normal.stdout.includes('[5/5] 定期机械保洁'));
  assert.ok(normal.stdout.includes('全部流程完成'));
  // 非 TTY 管道不得输出 ANSI OSC 标题控制符
  assert.equal(normal.stdout.includes('\x1b]0;'), false);

  const quiet = spawnSync(
    process.execPath,
    [AUTO_BACKUP_SCRIPT, '--data-dir', dataDir, '--dest', destDir, '--skip-sync', '--no-maintain', '--quiet'],
    { encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.equal(quiet.stdout.includes('定时备份已启动'), false);
  assert.equal(quiet.stdout.includes('[1/5]'), false);
  assert.equal(quiet.stdout.includes('[5/5]'), false);
  assert.ok(quiet.stdout.includes('自动备份完成:'));
});

test('cloud.mjs 回归: 兼容 rclone 返回的小写 Hashes.md5，云端轮转与 L3 校验不再误触发全量下载', (t) => {
  const root = makeTempDir(t, 'cloud-lowercase-md5-');
  const dataDir = path.join(root, 'ledger');
  const destDir = path.join(root, 'backups');
  ensureStore(dataDir);

  // 1. syncBackupToRclone：小写 Hashes.md5 也能确认新包并正常轮转旧包
  const oldBak = backupLedger({ dataDir, dest: destDir, now: new Date('2026-12-09T22:00:00+08:00') });
  const newBak = backupLedger({ dataDir, dest: destDir, now: new Date('2026-12-10T22:00:00+08:00') });
  const toLowerMd5Item = (b) => ({
    Name: b.archiveName,
    Path: b.archiveName,
    IsDir: false,
    Hashes: { md5: b.archiveName.split('.').at(-3) },
  });
  const bakRes = syncBackupToRclone({
    remote: 'gdrive:AGY-Memory-Backups',
    dataDir,
    localArchivePath: newBak.archivePath,
    keepFull: 1,
    execRclone: (_bin, args) => {
      if (args[0] === 'about') return { status: 0, stdout: '{}' };
      if (args[0] === 'lsjson') {
        return { status: 0, stdout: JSON.stringify([toLowerMd5Item(oldBak), toLowerMd5Item(newBak)]) };
      }
      return { status: 0, stdout: '' };
    },
  });
  assert.deepEqual(bakRes.rotatedRemoved, [oldBak.archiveName]);
  assert.equal(bakRes.warnings.some((w) => w.includes('未确认新包')), false);

  // 2. syncL3ToRclone：即使 ModTime 差 1ms，命中服务端小写 Hashes.md5 也不应调用 md5sum --download
  const shardPath = path.join(dataDir, 'journal', 'dev1', '2026-11-24.jsonl');
  fs.mkdirSync(path.dirname(shardPath), { recursive: true });
  const body = '{"text":"已归档"}\n';
  fs.writeFileSync(shardPath, body);
  const mtimeMs = fs.statSync(shardPath).mtime.getTime();
  let downloadedMd5 = false;
  const l3Res = syncL3ToRclone({
    remote: 'gdrive:AGY-Memory-L3',
    dataDir,
    execRclone: (_bin, args) => {
      if (args[0] === 'about') return { status: 0, stdout: '{}' };
      if (args[0] === 'lsjson') {
        return {
          status: 0,
          stdout: JSON.stringify([
            {
              Path: 'dev1/2026-11-24.jsonl',
              Size: Buffer.byteLength(body),
              ModTime: new Date(mtimeMs - 1).toISOString(),
              Hashes: { md5: md5(body) },
            },
          ]),
        };
      }
      if (args[0] === 'md5sum') {
        downloadedMd5 = true;
        return { status: 1, stdout: '' };
      }
      return { status: 0, stdout: '' };
    },
  });
  assert.equal(l3Res.ok, true);
  assert.equal(downloadedMd5, false);
});
