import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { hasAnyL3Archives, resolveL3PullBooks, syncL3ToRclone } from '../lib/cloud.mjs';
import { parseCliArgs, runAutoBackup } from '../scripts/auto-backup.mjs';
import { backupLedger } from '../scripts/backup.mjs';
import { ensureStore, readLedgerConfig } from '../lib/store.mjs';

const name = 'device/2026-12-01.jsonl';
const digest = data => createHash('md5').update(data).digest('hex');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l3-cloud-check-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'ledger');
  const file = path.join(dataDir, 'journal', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'device.json'), JSON.stringify({ deviceId: 'device' }) + '\n');
  fs.writeFileSync(file, '{"text":"第一条"}\n');
  fs.writeFileSync(path.join(path.dirname(file), 'notes.jsonl'), 'private notes\n');
  return { root, dataDir, file, remote: 'testremote:archive', l3Dir: dataDir };
}

test('分片同步只发送日期文件，新建、补行、重复同步和分歧均保留已归档内容', t => {
  const opts = fixture(t);
  let previous;
  let copies = 0;
  const execRclone = (_bin, args) => {
    switch (args[0]) {
      case 'about': return { status: 0, stdout: '{}' };
      case 'lsjson': return { status: 0, stdout: JSON.stringify(previous
        ? [{ Path: name, Size: previous.length, Hashes: {} }] : []) };
      case 'md5sum': return { status: 0, stdout: digest(previous) + '  2026-12-01.jsonl\n' };
      case 'copy': {
        const list = fs.readFileSync(args[args.indexOf('--files-from-raw') + 1], 'utf8');
        assert.equal(list, name + '\n');
        assert.ok(args.includes(previous ? '--ignore-times' : '--ignore-existing'));
        previous = fs.readFileSync(opts.file);
        copies++;
        return { status: 0 };
      }
      default: assert.fail('意外的 rclone 命令 ' + args[0]);
    }
  };
  const run = () => syncL3ToRclone({ ...opts, execRclone });
  assert.deepEqual(run().syncedBooks, ['journal']);
  fs.appendFileSync(opts.file, '{"text":"第二条"}\n');
  run();
  run();
  assert.equal(copies, 2);
  const kept = Buffer.from(previous);
  fs.writeFileSync(opts.file, '旧\n');
  assert.throws(run, /保留两端原件/);
  fs.writeFileSync(opts.file, Buffer.alloc(kept.length, 120));
  assert.throws(run, /保留两端原件/);
  assert.deepEqual(previous, kept);
  assert.equal(copies, 2);
});

test('用 rclone 的本地别名后端验证首次建册、日内追加和较短本地副本', {
  skip: !process.env.AGY_TEST_RCLONE_BIN && '设置 AGY_TEST_RCLONE_BIN 为 rclone 可执行文件路径可启用',
}, t => {
  const opts = fixture(t);
  const destination = path.join(opts.root, 'remote');
  fs.mkdirSync(destination);
  const config = path.join(opts.root, 'rclone.conf');
  fs.writeFileSync(config, '[testremote]\ntype = alias\nremote = ' + destination + '\n');
  const execRclone = (_bin, args) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^RCLONE_/i.test(key)));
    return spawnSync(process.env.AGY_TEST_RCLONE_BIN, ['--config', config, ...args], {
      env, encoding: 'utf8', timeout: 15000, windowsHide: true,
    });
  };
  const run = () => syncL3ToRclone({ ...opts, execRclone });
  run();
  fs.appendFileSync(opts.file, '{"text":"补行"}\n');
  run();
  const expected = fs.readFileSync(opts.file, 'utf8');
  fs.writeFileSync(opts.file, '旧副本');
  assert.throws(run, /保留两端原件/);
  const remoteFile = path.join(destination, 'archive', 'journal', name);
  assert.equal(fs.readFileSync(remoteFile, 'utf8'), expected);
  assert.deepEqual(fs.readdirSync(path.dirname(remoteFile)), [path.basename(name)]);
});

test('账本内自定义 L3 双册不进入冷备份，其他同名目录仍能恢复', t => {
  const tar = spawnSync('tar', ['--version'], { encoding: 'utf8' });
  if (tar.error?.code === 'ENOENT') return t.skip('冷备份需要 tar');
  const { root, dataDir } = fixture(t);
  ensureStore(dataDir);
  const archive = path.join(dataDir, 'my-archive');
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ l3ArchiveDir: archive }));
  for (const rel of ['my-archive/journal', 'my-archive/works', 'project/works']) {
    fs.mkdirSync(path.join(dataDir, rel), { recursive: true });
    fs.writeFileSync(path.join(dataDir, rel, 'notes.txt'), '测试资料');
  }
  const result = backupLedger({ dataDir, dest: path.join(root, 'backups') });
  const listing = spawnSync('tar', ['-tzf', result.archivePath], { encoding: 'utf8' });
  assert.equal(listing.status, 0);
  assert.ok(listing.stdout.includes('project/works/notes.txt'));
  assert.doesNotMatch(listing.stdout, /my-archive\/(?:journal|works)/);
});

test('旧版未脱敏作品留在本地，同次同步仍可发送其他合格分片', t => {
  const opts = fixture(t);
  const work = path.join(opts.dataDir, 'works', name);
  fs.mkdirSync(path.dirname(work), { recursive: true });
  const row = JSON.stringify({ toolCalls: [{ args: { client_secret: '仅用于测试的旧值' } }] });
  fs.writeFileSync(work, row + '\n');
  const copies = [];
  const execRclone = (_bin, args) => {
    if (args[0] === 'copy') copies.push(args[2]);
    return { status: 0, stdout: args[0] === 'lsjson' ? '[]' : '{}' };
  };
  assert.throws(() => syncL3ToRclone({ ...opts, execRclone }), error =>
    error.code === 'L3_UPLOAD_WITHHELD' && error.message.includes('未脱敏') && !error.message.includes('仅用于测试的旧值'));
  assert.deepEqual(copies, [opts.remote + '/journal']);
  assert.equal(fs.readFileSync(work, 'utf8'), row + '\n');
});

test('Slice 1B: 空副机首次运行 auto-backup 与 syncL3ToRclone 放行拉取主力机 journal，两端皆空才返回 empty', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l3-empty-sub-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'ledger');
  const destDir = path.join(root, 'backups');
  ensureStore(dataDir);
  fs.writeFileSync(path.join(dataDir, 'device.json'), JSON.stringify({ deviceId: 'sub-pc' }) + '\n');
  assert.equal(hasAnyL3Archives(dataDir), false);

  const mainContent = Buffer.from('{"ts":"2026-12-10T10:00:00+08:00","text":"主力机日记"}\n', 'utf8');
  const lsCalls = [];
  const copytoCalls = [];
  const execRclone = (_bin, args) => {
    if (args[0] === 'about') {
      return { status: 0, stdout: JSON.stringify({ total: 5 * 1024 ** 4, free: 4 * 1024 ** 4 }) };
    }
    if (args[0] === 'lsjson' && args[1].endsWith('/journal')) {
      lsCalls.push(args[1]);
      return {
        status: 0,
        stdout: JSON.stringify([
          { Path: 'main-pc/2026-12-10.jsonl', Size: mainContent.length, Hashes: { md5: digest(mainContent) } },
          { Path: 'main-pc/notes.txt', Size: 12, Hashes: {} },
        ]),
      };
    }
    if (args[0] === 'lsjson') return { status: 0, stdout: '[]' };
    if (args[0] === 'copyto' && args[1].includes('main-pc/2026-12-10.jsonl')) {
      copytoCalls.push(args);
      fs.writeFileSync(args[2], mainContent);
      return { status: 0, stdout: '' };
    }
    if (args[0] === 'copyto') return { status: 0, stdout: '' };
    assert.fail('意外的 rclone 调用: ' + args.join(' '));
  };

  const autoRes = runAutoBackup({
    dataDir,
    dest: destDir,
    skipSync: true,
    skipMaintain: true,
    rcloneRemote: 'gdrive:AGY-Memory-Backups',
    execRclone,
  });
  assert.equal(autoRes.ok, true);
  assert.equal(autoRes.l3Cloud.attempted, true);
  assert.equal(autoRes.l3Cloud.ok, true);
  assert.equal(autoRes.l3Cloud.skipped, false);
  assert.equal(autoRes.l3Cloud.pulledCount, 1);
  assert.deepEqual(autoRes.l3Cloud.pulledBooks, ['journal']);
  assert.deepEqual(autoRes.l3Cloud.syncedBooks, ['journal']);
  assert.equal(lsCalls.length, 1);
  assert.equal(copytoCalls.length, 1);
  assert.ok(copytoCalls[0][2].endsWith('.tmp'));

  const pulledPath = path.join(dataDir, 'journal', 'main-pc', '2026-12-10.jsonl');
  assert.deepEqual(fs.readFileSync(pulledPath), mainContent);
  assert.equal(fs.existsSync(path.join(dataDir, 'l3-cursors.json')), false);
  assert.deepEqual(fs.readdirSync(path.dirname(pulledPath)), ['2026-12-10.jsonl']);

  // 两端均无分片时，跑完 Pull + Push 后才返回 mode: 'empty'
  const emptyDir = path.join(root, 'empty-both');
  ensureStore(emptyDir);
  fs.writeFileSync(path.join(emptyDir, 'device.json'), JSON.stringify({ deviceId: 'sub-2' }) + '\n');
  let emptyLsCount = 0;
  const emptyRes = syncL3ToRclone({
    dataDir: emptyDir,
    remote: 'gdrive:AGY-Memory-L3',
    execRclone: (_bin, args) => {
      if (args[0] === 'about') return { status: 0, stdout: '{}' };
      if (args[0] === 'lsjson') {
        emptyLsCount++;
        return { status: 0, stdout: '[]' };
      }
      assert.fail('两端皆空不应触发其他命令: ' + args[0]);
    },
  });
  assert.equal(emptyLsCount, 1);
  assert.equal(emptyRes.mode, 'empty');
  assert.equal(emptyRes.skipped, true);
  assert.equal(emptyRes.pulledCount, 0);
});

test('Slice 1B: 他机增量增长前缀核验原子替换，篡改前缀/坏行/MD5 不符拦截且清理临时文件', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l3-pull-verify-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'ledger');
  ensureStore(dataDir);
  fs.writeFileSync(path.join(dataDir, 'device.json'), JSON.stringify({ deviceId: 'sub-pc' }) + '\n');

  const shardPath = path.join(dataDir, 'journal', 'main-pc', '2026-12-10.jsonl');
  fs.mkdirSync(path.dirname(shardPath), { recursive: true });
  const line1 = '{"text":"第一行"}\n';
  const line2 = '{"text":"第二行"}\n';
  const line3 = '{"text":"第三行"}\n';
  fs.writeFileSync(shardPath, line1, 'utf8');

  // 1. 合法增量追加（带 MD5）：前缀一致 -> 原子落盘
  const v2 = Buffer.from(line1 + line2, 'utf8');
  const res1 = syncL3ToRclone({
    dataDir,
    remote: 'gdrive:AGY-Memory-L3',
    execRclone: (_bin, args) => {
      if (args[0] === 'about') return { status: 0, stdout: '{}' };
      if (args[0] === 'lsjson') {
        return {
          status: 0,
          stdout: JSON.stringify([
            { Path: 'main-pc/2026-12-10.jsonl', Size: v2.length, Hashes: { MD5: digest(v2) } },
          ]),
        };
      }
      if (args[0] === 'copyto') {
        fs.writeFileSync(args[2], v2);
        return { status: 0, stdout: '' };
      }
      assert.fail('意外调用: ' + args.join(' '));
    },
  });
  assert.equal(res1.pulledCount, 1);
  assert.equal(fs.readFileSync(shardPath, 'utf8'), line1 + line2);
  assert.equal(fs.existsSync(path.join(dataDir, 'l3-cursors.json')), false);

  // 2. 合法增量追加（无云端 MD5）：字节数 + 逐行 JSON + 前缀一致 -> 同样原子落盘
  const v3 = Buffer.from(line1 + line2 + line3, 'utf8');
  const res2 = syncL3ToRclone({
    dataDir,
    remote: 'gdrive:AGY-Memory-L3',
    execRclone: (_bin, args) => {
      if (args[0] === 'about') return { status: 0, stdout: '{}' };
      if (args[0] === 'lsjson') {
        return {
          status: 0,
          stdout: JSON.stringify([{ Path: 'main-pc/2026-12-10.jsonl', Size: v3.length, Hashes: {} }]),
        };
      }
      if (args[0] === 'copyto') {
        fs.writeFileSync(args[2], v3);
        return { status: 0, stdout: '' };
      }
      assert.fail('意外调用: ' + args.join(' '));
    },
  });
  assert.equal(res2.pulledCount, 1);
  assert.equal(fs.readFileSync(shardPath, 'utf8'), line1 + line2 + line3);

  // 3. 云端篡改前缀：拦截并保留本地原件，清理 .tmp
  const tamperedPrefix = Buffer.from('{"text":"被改写"}\n' + line2 + line3 + '{"text":"新增"}\n', 'utf8');
  assert.throws(
    () =>
      syncL3ToRclone({
        dataDir,
        remote: 'gdrive:AGY-Memory-L3',
        execRclone: (_bin, args) => {
          if (args[0] === 'about') return { status: 0, stdout: '{}' };
          if (args[0] === 'lsjson') {
            return {
              status: 0,
              stdout: JSON.stringify([
                {
                  Path: 'main-pc/2026-12-10.jsonl',
                  Size: tamperedPrefix.length,
                  Hashes: { md5: digest(tamperedPrefix) },
                },
              ]),
            };
          }
          if (args[0] === 'copyto') {
            fs.writeFileSync(args[2], tamperedPrefix);
            return { status: 0, stdout: '' };
          }
          assert.fail('意外调用: ' + args.join(' '));
        },
      }),
    (err) => err.code === 'L3_UPLOAD_WITHHELD' && err.message.includes('main-pc/2026-12-10.jsonl')
  );
  assert.equal(fs.readFileSync(shardPath, 'utf8'), line1 + line2 + line3);
  assert.deepEqual(fs.readdirSync(path.dirname(shardPath)), ['2026-12-10.jsonl']);

  // 4. 云端含坏 JSON 行：拦截并保留本地原件，清理 .tmp
  const badJsonl = Buffer.from(line1 + line2 + line3 + '{broken-json\n', 'utf8');
  assert.throws(
    () =>
      syncL3ToRclone({
        dataDir,
        remote: 'gdrive:AGY-Memory-L3',
        execRclone: (_bin, args) => {
          if (args[0] === 'about') return { status: 0, stdout: '{}' };
          if (args[0] === 'lsjson') {
            return {
              status: 0,
              stdout: JSON.stringify([
                { Path: 'main-pc/2026-12-10.jsonl', Size: badJsonl.length, Hashes: { md5: digest(badJsonl) } },
              ]),
            };
          }
          if (args[0] === 'copyto') {
            fs.writeFileSync(args[2], badJsonl);
            return { status: 0, stdout: '' };
          }
          assert.fail('意外调用: ' + args.join(' '));
        },
      }),
    (err) => err.code === 'L3_UPLOAD_WITHHELD'
  );
  assert.equal(fs.readFileSync(shardPath, 'utf8'), line1 + line2 + line3);
  assert.deepEqual(fs.readdirSync(path.dirname(shardPath)), ['2026-12-10.jsonl']);

  // 5. 云端 MD5 与下载内容不符：拦截并保留本地原件，清理 .tmp
  const v4 = Buffer.from(line1 + line2 + line3 + '{"text":"第四行"}\n', 'utf8');
  assert.throws(
    () =>
      syncL3ToRclone({
        dataDir,
        remote: 'gdrive:AGY-Memory-L3',
        execRclone: (_bin, args) => {
          if (args[0] === 'about') return { status: 0, stdout: '{}' };
          if (args[0] === 'lsjson') {
            return {
              status: 0,
              stdout: JSON.stringify([
                { Path: 'main-pc/2026-12-10.jsonl', Size: v4.length, Hashes: { md5: '0'.repeat(32) } },
              ]),
            };
          }
          if (args[0] === 'copyto') {
            fs.writeFileSync(args[2], v4);
            return { status: 0, stdout: '' };
          }
          assert.fail('意外调用: ' + args.join(' '));
        },
      }),
    (err) => err.code === 'L3_UPLOAD_WITHHELD'
  );
  assert.equal(fs.readFileSync(shardPath, 'utf8'), line1 + line2 + line3);
  assert.deepEqual(fs.readdirSync(path.dirname(shardPath)), ['2026-12-10.jsonl']);
});

test('Slice 1B: Pull 严检非法设备名与符号链接逃逸，绝不落盘到危险路径', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l3-pull-safe-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'ledger');
  const outsideDir = path.join(root, 'outside');
  ensureStore(dataDir);
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'device.json'), JSON.stringify({ deviceId: 'sub-pc' }) + '\n');

  // 构造符号链接/目录联接指向外部目录
  const journalDir = path.join(dataDir, 'journal');
  fs.mkdirSync(journalDir, { recursive: true });
  const linkDevDir = path.join(journalDir, 'linked-dev');
  fs.symlinkSync(outsideDir, linkDevDir, process.platform === 'win32' ? 'junction' : 'dir');

  let downloadCalls = 0;
  const payload = Buffer.from('{"text":"不应写入"}\n', 'utf8');
  const res = syncL3ToRclone({
    dataDir,
    remote: 'gdrive:AGY-Memory-L3',
    execRclone: (_bin, args) => {
      if (args[0] === 'about') return { status: 0, stdout: '{}' };
      if (args[0] === 'lsjson') {
        return {
          status: 0,
          stdout: JSON.stringify([
            { Path: './2026-12-10.jsonl', Size: payload.length, Hashes: {} },
            { Path: '../2026-12-10.jsonl', Size: payload.length, Hashes: {} },
            { Path: 'con/2026-12-10.jsonl', Size: payload.length, Hashes: {} },
            { Path: 'nul.bak/2026-12-10.jsonl', Size: payload.length, Hashes: {} },
            { Path: 'com1/2026-12-10.jsonl', Size: payload.length, Hashes: {} },
            { Path: 'bad./2026-12-10.jsonl', Size: payload.length, Hashes: {} },
            { Path: 'linked-dev/2026-12-10.jsonl', Size: payload.length, Hashes: {} },
          ]),
        };
      }
      if (args[0] === 'copyto') {
        downloadCalls++;
        return { status: 0, stdout: '' };
      }
      assert.fail('意外调用: ' + args.join(' '));
    },
  });

  assert.equal(downloadCalls, 0);
  assert.equal(res.pulledCount, 0);
  assert.deepEqual(fs.readdirSync(outsideDir), []);
  assert.ok(res.warnings.length >= 6);
});

test('Slice 1B: 未开 Pull 的他机旧分片云端更大时仅跳过记告警，绝不误拦本机分片上传；slim 跳过 works', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l3-foreign-works-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'ledger');
  ensureStore(dataDir);
  fs.writeFileSync(path.join(dataDir, 'device.json'), JSON.stringify({ deviceId: 'sub-pc' }) + '\n');

  // 本机有待上传的新 works 分片，同时本地保留了一份较旧的他机 works 分片
  const ownWork = path.join(dataDir, 'works', 'sub-pc', '2026-12-10.jsonl');
  const foreignOldWork = path.join(dataDir, 'works', 'main-pc', '2026-12-10.jsonl');
  fs.mkdirSync(path.dirname(ownWork), { recursive: true });
  fs.mkdirSync(path.dirname(foreignOldWork), { recursive: true });
  fs.writeFileSync(ownWork, '{"tool":"sub-ok"}\n', 'utf8');
  fs.writeFileSync(foreignOldWork, '{"tool":"old"}\n', 'utf8');

  const uploadedLists = [];
  const res = syncL3ToRclone({
    dataDir,
    remote: 'gdrive:AGY-Memory-L3',
    // 默认 pullBooks = ['journal']，未开 works 拉取
    execRclone: (_bin, args) => {
      if (args[0] === 'about') {
        return { status: 0, stdout: JSON.stringify({ total: 5 * 1024 ** 4, free: 4 * 1024 ** 4 }) };
      }
      if (args[0] === 'lsjson' && args[1].endsWith('/works')) {
        return {
          status: 0,
          stdout: JSON.stringify([
            // 云端他机 works 分片大于本地旧副本
            { Path: 'main-pc/2026-12-10.jsonl', Size: 2048, Hashes: { md5: 'a'.repeat(32) } },
          ]),
        };
      }
      if (args[0] === 'lsjson') return { status: 0, stdout: '[]' };
      if (args[0] === 'copy') {
        const list = fs.readFileSync(args[args.indexOf('--files-from-raw') + 1], 'utf8');
        uploadedLists.push({ dest: args[2], list });
        return { status: 0, stdout: '' };
      }
      assert.fail('意外调用: ' + args.join(' '));
    },
  });

  assert.equal(res.ok, true);
  assert.deepEqual(res.syncedBooks, ['works']);
  assert.equal(uploadedLists.length, 1);
  assert.equal(uploadedLists[0].dest, 'gdrive:AGY-Memory-L3/works');
  assert.equal(uploadedLists[0].list, 'sub-pc/2026-12-10.jsonl\n');
  assert.ok(res.warnings.some((w) => w.includes('main-pc/2026-12-10.jsonl')));

  // slim 模式下即使配置了拉取 works，也跳过 works 的拉取与上传
  const slimLs = [];
  const slimRes = syncL3ToRclone({
    dataDir,
    remote: 'gdrive:AGY-Memory-L3',
    l3PullBooks: ['journal', 'works'],
    execRclone: (_bin, args) => {
      if (args[0] === 'about') {
        return { status: 0, stdout: JSON.stringify({ total: 15 * 1024 ** 3, free: 5 * 1024 ** 3 }) };
      }
      if (args[0] === 'lsjson') {
        slimLs.push(args[1]);
        return { status: 0, stdout: '[]' };
      }
      assert.fail('slim 模式不应调用其他命令: ' + args.join(' '));
    },
  });
  assert.equal(slimRes.mode, 'slim');
  assert.deepEqual(slimRes.skippedBooks, ['works']);
  assert.equal(slimLs.some((dest) => dest.endsWith('/works')), false);
});

test('Slice 1B: readLedgerConfig / resolveL3PullBooks / parseCliArgs 配置与命令行开关闭环', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l3-pull-cfg-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'ledger');
  const destDir = path.join(root, 'backups');
  ensureStore(dataDir);

  // 未配置时默认 ['journal']
  assert.deepEqual(resolveL3PullBooks(readLedgerConfig(dataDir)), ['journal']);

  // 过滤去重非法项
  fs.writeFileSync(
    path.join(dataDir, 'config.json'),
    JSON.stringify({ l3PullEnabled: true, l3PullBooks: ['works', 'invalid', 'journal', 'works'] })
  );
  const cfg1 = readLedgerConfig(dataDir);
  assert.equal(cfg1.l3PullEnabled, true);
  assert.deepEqual(cfg1.l3PullBooks, ['works', 'journal']);
  assert.deepEqual(resolveL3PullBooks(cfg1), ['works', 'journal']);

  // 显式空数组 [] 表示不拉取
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ l3PullBooks: [] }));
  const cfg2 = readLedgerConfig(dataDir);
  assert.deepEqual(cfg2.l3PullBooks, []);
  assert.deepEqual(resolveL3PullBooks(cfg2), []);

  // l3PullEnabled: false 表示关闭拉取
  fs.writeFileSync(
    path.join(dataDir, 'config.json'),
    JSON.stringify({ l3PullEnabled: false, l3PullBooks: ['journal', 'works'] })
  );
  assert.deepEqual(resolveL3PullBooks(readLedgerConfig(dataDir)), []);

  // CLI 解析支持 --l3-pull-books 与 --no-l3-pull
  assert.deepEqual(parseCliArgs(['--l3-pull-books', 'journal,works']).l3PullBooks, ['journal', 'works']);
  assert.deepEqual(parseCliArgs(['--l3-pull-books', '']).l3PullBooks, []);
  assert.equal(parseCliArgs(['--no-l3-pull']).noL3Pull, true);

  // 关闭拉取且本地无 L3 分片时，auto-backup 跳过 L3 云同步不发 lsjson
  let l3Called = false;
  const autoRes = runAutoBackup({
    dataDir,
    dest: destDir,
    skipSync: true,
    skipMaintain: true,
    rcloneRemote: 'gdrive:AGY-Memory-Backups',
    noL3Pull: true,
    execRclone: (_bin, args) => {
      if (args[1] && String(args[1]).includes('AGY-Memory-L3')) l3Called = true;
      if (args[0] === 'about') return { status: 0, stdout: '{}' };
      if (args[0] === 'lsjson') return { status: 0, stdout: '[]' };
      return { status: 0, stdout: '' };
    },
  });
  assert.equal(l3Called, false);
  assert.equal(autoRes.l3Cloud.attempted, false);
});

test('Slice 2C: 借机态统一拦截冷备与云同步、Pull 提交短锁防覆写并发写入、拉取失败不误报 empty 且防大小写别名与他机覆写', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l3-s2c-cloud-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1. 借机标记或同级 .guest-lock.json 拦截 backupLedger / runAutoBackup / syncL3ToRclone
  const guestHome = path.join(root, 'guest-home');
  const guestDataDir = path.join(guestHome, '.agy-memory');
  ensureStore(guestDataDir);
  fs.writeFileSync(
    path.join(guestDataDir, '.guest-mode.json'),
    JSON.stringify({ guest: true, hostConversationIds: ['host-old-01'] }) + '\n'
  );
  assert.throws(() => backupLedger({ dataDir: guestDataDir, dest: path.join(root, 'bak') }), /借机临时模式/);
  let rcloneCalled = false;
  const autoGuest = runAutoBackup({
    dataDir: guestDataDir,
    dest: path.join(root, 'bak'),
    skipSync: true,
    skipMaintain: true,
    rcloneRemote: 'gdrive:AGY-Memory-Backups',
    execRclone: () => {
      rcloneCalled = true;
      return { status: 0, stdout: '[]' };
    },
  });
  assert.equal(autoGuest.skipped, true);
  assert.equal(autoGuest.backup.skipped, true);
  assert.equal(rcloneCalled, false);
  const l3Guest = syncL3ToRclone({
    dataDir: guestDataDir,
    remote: 'gdrive:AGY-Memory-L3',
    execRclone: () => {
      rcloneCalled = true;
      return { status: 0, stdout: '[]' };
    },
  });
  assert.equal(l3Guest.skipped, true);
  assert.equal(rcloneCalled, false);

  // 2. Pull 下载期间本地并发合入新行导致分叉 -> 提交段锁内复核拦截，不丢本地行
  const dataDir = path.join(root, 'main-ledger');
  ensureStore(dataDir);
  fs.writeFileSync(path.join(dataDir, 'device.json'), JSON.stringify({ deviceId: 'main-pc' }) + '\n');
  const shardPath = path.join(dataDir, 'journal', 'sub-pc', '2026-12-12.jsonl');
  fs.mkdirSync(path.dirname(shardPath), { recursive: true });
  const rowA = '{"text":"A"}\n';
  const rowB = '{"text":"B-local-merge"}\n';
  const rowC = '{"text":"C-remote-only"}\n';
  fs.writeFileSync(shardPath, rowA, 'utf8');
  const remoteAC = Buffer.from(rowA + rowC, 'utf8');
  assert.throws(
    () =>
      syncL3ToRclone({
        dataDir,
        remote: 'gdrive:AGY-Memory-L3',
        execRclone: (_bin, args) => {
          if (args[0] === 'about') return { status: 0, stdout: '{}' };
          if (args[0] === 'lsjson') {
            return {
              status: 0,
              stdout: JSON.stringify([
                { Path: 'sub-pc/2026-12-12.jsonl', Size: remoteAC.length, Hashes: { md5: digest(remoteAC) } },
              ]),
            };
          }
          if (args[0] === 'copyto') {
            // 模拟网络下载期间 delta-merge 并发追加 rowB
            fs.appendFileSync(shardPath, rowB, 'utf8');
            fs.writeFileSync(args[2], remoteAC);
            return { status: 0, stdout: '' };
          }
          assert.fail('意外 rclone 调用: ' + args.join(' '));
        },
      }),
    error => error.code === 'L3_UPLOAD_WITHHELD'
  );
  assert.equal(fs.readFileSync(shardPath, 'utf8'), rowA + rowB);

  // 3. Pull 失败不误报 mode=empty 且 ok=false；已有远端他机分片不覆写上传
  const failDir = path.join(root, 'fail-ledger');
  ensureStore(failDir);
  fs.writeFileSync(path.join(failDir, 'device.json'), JSON.stringify({ deviceId: 'sub-2' }) + '\n');
  const failRes = syncL3ToRclone({
    dataDir: failDir,
    remote: 'gdrive:AGY-Memory-L3',
    execRclone: (_bin, args) => {
      if (args[0] === 'about') return { status: 0, stdout: '{}' };
      if (args[0] === 'lsjson') {
        return {
          status: 0,
          stdout: JSON.stringify([{ Path: 'main-pc/2026-12-12.jsonl', Size: 64, Hashes: {} }]),
        };
      }
      if (args[0] === 'copyto') return { status: 1, stderr: 'network error' };
      return { status: 0, stdout: '' };
    },
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.pullFailedCount, 1);
  assert.notEqual(failRes.mode, 'empty');

  const foreignShard = path.join(failDir, 'journal', 'main-pc', '2026-12-12.jsonl');
  fs.mkdirSync(path.dirname(foreignShard), { recursive: true });
  fs.writeFileSync(foreignShard, rowA + rowB, 'utf8');
  let copyCalled = false;
  const noOverwriteRes = syncL3ToRclone({
    dataDir: failDir,
    remote: 'gdrive:AGY-Memory-L3',
    execRclone: (_bin, args) => {
      if (args[0] === 'about') return { status: 0, stdout: '{}' };
      if (args[0] === 'lsjson') {
        return {
          status: 0,
          stdout: JSON.stringify([
            { Path: 'main-pc/2026-12-12.jsonl', Size: Buffer.byteLength(rowA), Hashes: { md5: digest(rowA) } },
          ]),
        };
      }
      if (args[0] === 'copy') {
        copyCalled = true;
        return { status: 0, stdout: '' };
      }
      return { status: 0, stdout: '' };
    },
  });
  assert.equal(copyCalled, false);
  assert.ok(noOverwriteRes.warnings.some((w) => w.includes('跳过覆写云端已存在的他机分片')));
});
