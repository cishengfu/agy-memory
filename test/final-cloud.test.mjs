import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { syncL3ToRclone } from '../lib/cloud.mjs';
import { backupLedger } from '../scripts/backup.mjs';
import { ensureStore } from '../lib/store.mjs';

const name = 'device/2026-12-01.jsonl';
const digest = data => createHash('md5').update(data).digest('hex');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l3-cloud-check-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'ledger');
  const file = path.join(dataDir, 'journal', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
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
