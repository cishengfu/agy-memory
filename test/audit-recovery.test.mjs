import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { omittedEntry } from '../lib/archive.mjs';
import { addMemory, updateConvGuard, withFileLock } from '../lib/store.mjs';

function temporaryDirectory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-memory-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('owner 发布写入失败不会阻塞同进程的后续记忆写入', (t) => {
  const dir = temporaryDirectory(t);
  const write = fs.writeFileSync;
  const noSpace = Object.assign(new Error('模拟介质写满'), { code: 'ENOSPC' });
  const mock = t.mock.method(fs, 'writeFileSync', (file, content, ...options) => {
    write(file, '', ...options);
    throw noSpace;
  });
  let calls = 0;
  assert.throws(() => withFileLock(dir, () => { calls++; }), err => err === noSpace);
  mock.mock.restore();
  assert.equal(calls, 0);
  assert.equal(withFileLock(dir, () => '再次写入成功', { timeoutMs: 100 }), '再次写入成功');
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('追加记忆分片会保住硬链接快照的逐字节内容', (t) => {
  const root = temporaryDirectory(t);
  const ledger = path.join(root, 'ledger');
  const first = addMemory(ledger, { summary: '快照前的第一条' }).record;
  const shard = path.join(ledger, 'memories', first.deviceId + '.jsonl');
  const before = fs.readFileSync(shard, 'utf8').trimEnd();
  fs.writeFileSync(shard, before);
  const snapshot = path.join(root, 'snapshot.jsonl');
  try {
    fs.linkSync(shard, snapshot);
  } catch (err) {
    if (['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(err.code)) {
      t.skip('当前测试文件系统不支持创建硬链接');
      return;
    }
    throw err;
  }
  const next = addMemory(ledger, { summary: '快照后的第二条' }).record;
  assert.equal(fs.readFileSync(snapshot, 'utf8'), before);
  const rows = fs.readFileSync(shard, 'utf8').trimEnd().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(row => row.id), [first.id, next.id]);
});

test('坏状态下 SessionStart 仍只读注入，/compact 恢复守卫并只注入一次', (t) => {
  const root = temporaryDirectory(t);
  const ledger = path.join(root, 'ledger');
  addMemory(ledger, { summary: '原始账本仍然可读' });
  const stateFile = path.join(ledger, 'state.json');
  const original = Buffer.from('{"existing":');
  fs.writeFileSync(stateFile, original);
  function hook(name, payload) {
    const script = fileURLToPath(new URL('../scripts/hook-' + name + '.mjs', import.meta.url));
    const run = spawnSync(process.execPath, [script], {
      env: { ...process.env, NODE_OPTIONS: '', AGY_MEMORY_HOME: ledger, AGY_MEMORY_BRAIN_DIR: path.join(root, 'brain') },
      input: JSON.stringify(payload),
      encoding: 'utf8',
      timeout: 6000,
    });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  }
  assert.throws(() => updateConvGuard(ledger, 'test', {}), /state\.json/);
  const start = hook('session-start', { conversationId: 'audit-test' });
  assert.match(start.injectSteps[0].systemMessage.systemMessage, /原始账本仍然可读/);
  assert.doesNotMatch(start.injectSteps[0].systemMessage.systemMessage, /首次启用引导/);
  assert.deepEqual(fs.readFileSync(stateFile), original);
  const input = { conversationId: 'audit-test', lastUserInput: '/compact', invocationNum: 3 };
  const compressed = hook('pre-invocation', input);
  assert.match(compressed.injectSteps[0].systemMessage.systemMessage, /原始账本仍然可读/);
  assert.deepEqual(hook('pre-invocation', { ...input, invocationNum: 4 }), {});
  const backups = fs.readdirSync(ledger).filter(name => /^state\.invalid-.*\.bak$/.test(name));
  assert.equal(backups.length, 1);
  assert.deepEqual(fs.readFileSync(path.join(ledger, backups[0])), original);
  assert.ok(omittedEntry([backups[0]], false));
  assert.ok(omittedEntry([backups[0]], true));
});
