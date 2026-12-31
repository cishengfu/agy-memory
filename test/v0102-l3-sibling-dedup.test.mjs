import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { syncL3ToRclone } from '../lib/cloud.mjs';
import { ensureStore } from '../lib/store.mjs';
import { runAutoBackup } from '../scripts/auto-backup.mjs';

function makeTempLedger(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'ledger');
  ensureStore(dataDir);
  fs.writeFileSync(path.join(dataDir, 'device.json'), JSON.stringify({ deviceId: 'dev-a' }) + '\n');
  return { root, dataDir };
}

test('v0.10.2: 云端已有同日非空明文 .jsonl 时跳过重复上传压缩 .jsonl.gz，不触发旧文本 L3_UPLOAD_WITHHELD 误报', t => {
  const { dataDir } = makeTempLedger(t, 'l3-sibling-dedup-');
  const relPlain = 'dev-a/2026-11-24.jsonl';
  const relGz = 'dev-a/2026-11-24.jsonl.gz';
  const gzPath = path.join(dataDir, 'works', relGz);
  fs.mkdirSync(path.dirname(gzPath), { recursive: true });
  // 故意写入会触发新版 redactFields 二次脱敏差异的测试文本
  const legacyRow = JSON.stringify({ toolCalls: [{ args: { client_secret: 'old-synthetic-value' } }] }) + '\n';
  fs.writeFileSync(gzPath, zlib.gzipSync(Buffer.from(legacyRow, 'utf8')));

  const copied = [];
  const res = syncL3ToRclone({
    dataDir,
    remote: 'gdrive:AGY-Memory-L3',
    execRclone: (_bin, args) => {
      if (args[0] === 'about') return { status: 0, stdout: '{}' };
      if (args[0] === 'lsjson' && args[1].endsWith('/works')) {
        return {
          status: 0,
          stdout: JSON.stringify([{ Path: relPlain, Size: legacyRow.length, Hashes: {} }]),
        };
      }
      if (args[0] === 'lsjson') return { status: 0, stdout: '[]' };
      if (args[0] === 'copy') {
        copied.push(args);
        return { status: 0, stdout: '' };
      }
      assert.fail('意外调用 rclone: ' + args.join(' '));
    },
  });

  assert.equal(res.ok, true);
  assert.deepEqual(res.syncedBooks, ['works']);
  assert.equal(copied.length, 0);
  assert.match(res.warnings.join('\n'), /同日.*冲突/);
});

test('v0.10.2: 云端同日明文 .jsonl 为 0 字节或不存在时，仍严格走 canUploadShard 拦截未脱敏分片', t => {
  const { dataDir } = makeTempLedger(t, 'l3-sibling-zero-');
  const relPlain = 'dev-a/2026-11-24.jsonl';
  const relGz = 'dev-a/2026-11-24.jsonl.gz';
  const gzPath = path.join(dataDir, 'works', relGz);
  fs.mkdirSync(path.dirname(gzPath), { recursive: true });
  const legacyRow = JSON.stringify({ toolCalls: [{ args: { client_secret: 'old-synthetic-value' } }] }) + '\n';
  fs.writeFileSync(gzPath, zlib.gzipSync(Buffer.from(legacyRow, 'utf8')));

  for (const remoteItems of [[{ Path: relPlain, Size: 0, Hashes: {} }], []]) {
    assert.throws(
      () =>
        syncL3ToRclone({
          dataDir,
          remote: 'gdrive:AGY-Memory-L3',
          execRclone: (_bin, args) => {
            if (args[0] === 'about') return { status: 0, stdout: '{}' };
            if (args[0] === 'lsjson' && args[1].endsWith('/works')) {
              return { status: 0, stdout: JSON.stringify(remoteItems) };
            }
            if (args[0] === 'lsjson') return { status: 0, stdout: '[]' };
            return { status: 0, stdout: '' };
          },
        }),
      (err) => err?.code === 'L3_UPLOAD_WITHHELD'
    );
  }
});

test('v0.10.2: [3/5] 云端备份因网络不可达超时失败时，同远端 [4/5] L3 同步熔断跳过不重复等待', t => {
  const { root, dataDir } = makeTempLedger(t, 'l3-net-breaker-');
  const jPath = path.join(dataDir, 'journal', 'dev-a', '2026-12-26.jsonl');
  fs.mkdirSync(path.dirname(jPath), { recursive: true });
  fs.writeFileSync(jPath, '{"text":"测试"}\n', 'utf8');

  const calls = [];
  const res = runAutoBackup({
    dataDir,
    dest: path.join(root, 'backups'),
    skipSync: true,
    skipMaintain: true,
    rcloneRemote: 'gdrive:AGY-Memory-Backups',
    execRclone: (_bin, args) => {
      calls.push(args[0]);
      if (args[0] === 'about') {
        const err = new Error('spawnSync rclone ETIMEDOUT');
        err.code = 'ETIMEDOUT';
        return { status: null, error: err, stderr: 'dial tcp: i/o timeout' };
      }
      assert.fail('网络不可达熔断后不应再调用: ' + args.join(' '));
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.cloud.ok, false);
  assert.equal(res.l3Cloud.skipped, true);
  assert.match(res.l3Cloud.reason, /熔断跳过/);
  assert.deepEqual(calls, ['about']);
});

test('同日压缩与明文双向碰撞，等长异文、缺尾和无等价证据的同文都告警，保留两端', t => {
  const first = '{"text":"A"}\n';
  const second = '{"text":"B"}\n';
  for (const [local, remote] of [[first, second], [first + second, first], [first, first]]) {
    for (const pull of [false, true]) {
      const { dataDir } = makeTempLedger(t, 'l3-sibling-conflict-');
      const rel = (pull ? 'dev-b' : 'dev-a') + '/2026-12-01.jsonl';
      const file = path.join(dataDir, 'works', rel + (pull ? '' : '.gz'));
      const bytes = pull ? Buffer.from(local) : zlib.gzipSync(local);
      const other = pull ? zlib.gzipSync(remote) : Buffer.from(remote);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, bytes);
      const events = [];
      const calls = [];
      const res = syncL3ToRclone({
        dataDir, remote: 'fixture:archive', l3PullBooks: pull ? ['works'] : [],
        onProgress: event => events.push(event),
        execRclone: (_bin, args) => {
          calls.push(args[0]);
          if (args[0] === 'about') return { status: 0, stdout: '{}' };
          if (args[0] !== 'lsjson') return { status: 1 };
          return { status: 0, stdout: JSON.stringify([{ Path: rel + (pull ? '.gz' : ''), Size: other.length }]) };
        },
      });
      assert.ok(calls.every(op => op === 'about' || op === 'lsjson'));
      assert.equal(res.pulledCount, 0);
      assert.match(res.warnings.join('\n'), /冲突.*核对/);
      const verify = events.find(e => e.stage === 'verify-done' && e.book === 'works');
      assert.deepEqual([verify.conflictCount, verify.upToDateCount], [1, 0]);
      assert.ok(events.some(e => e.shardStatus === 'conflict'));
      assert.deepEqual(fs.readFileSync(file), bytes);
      assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
    }
  }
});
