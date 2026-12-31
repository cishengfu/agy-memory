import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  inspectMaintenance,
  readDreamQueue,
  readMaintenanceStatus,
  runMaintenance,
  setDreamQueueItemDismissed,
  shouldRunScheduledMaintenance,
} from '../lib/maintain.mjs';
import {
  addMemory,
  ensureStore,
  markAuditCompleted,
  readJsonlWithStats,
  readState,
  updateConvGuard,
  upsertProject,
} from '../lib/store.mjs';
import { runAutoBackup } from '../scripts/auto-backup.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(t, prefix = 'agy-mem-maint-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setFileAge(filePath, targetMs) {
  const sec = targetMs / 1000;
  fs.utimesSync(filePath, sec, sec);
}

test('maintain: 只读预演不写盘，正式保洁清理超期 bak/tmp、轮转日志、隔离坏会话、修剪过期 convGuard 且保留 lastAuditAt', (t) => {
  const dir = makeTempDir(t);
  ensureStore(dir);

  const now = new Date('2026-12-10T12:00:00+08:00');
  const nowMs = now.getTime();
  const oldAudit = new Date('2026-12-01T08:00:00+08:00');
  markAuditCompleted(dir, oldAudit);

  // 写入活跃记忆与偏长项目地图
  const added = addMemory(dir, { workspace: 'ws-a', summary: '保洁绝不触碰活跃记忆分片', category: 'lesson' });
  upsertProject(dir, {
    workspace: 'ws-long',
    summary: '测试超长细节项目',
    detail: '细'.repeat(390),
  });

  // 构造超期与近期 .bak / .tmp
  fs.mkdirSync(path.join(dir, 'topics'), { recursive: true });
  const oldBak = path.join(dir, `state.invalid-${'a'.repeat(64)}.bak`);
  const oldTopicBak = path.join(dir, 'topics', 'guide.md.bak');
  const freshBak = path.join(dir, `state.invalid-${'b'.repeat(64)}.bak`);
  const oldTmp = path.join(dir, 'memories', `dev-a.jsonl.${'c'.repeat(32)}.tmp`);
  const freshTmp = path.join(dir, 'state.json.35.1760000000000.1.abcdef.tmp');
  const oldAtomic = path.join(dir, 'topics', 'guide.md.35.1760000000000.2.12fedd.tmp');
  fs.writeFileSync(oldAtomic, 'stale');
  setFileAge(oldAtomic, nowMs - 90 * 60000);
  const personal = ['projects.md.bak', 'notes.tmp', 'topics/sketch.tmp', 'topics/handwritten.bak',
    'memories/stale.tmp', 'memories/manual.bak', 'manual.35.1760000000000.3.a0bfec.tmp', 'state.invalid-short.bak'];
  for (const name of personal) {
    fs.writeFileSync(path.join(dir, name), 'keep');
    setFileAge(path.join(dir, name), nowMs - 20 * 86400000);
  }

  fs.writeFileSync(oldBak, 'old-bak', 'utf8');
  fs.writeFileSync(oldTopicBak, 'old-topic-bak', 'utf8');
  fs.writeFileSync(freshBak, 'fresh-bak', 'utf8');
  fs.writeFileSync(oldTmp, 'old-tmp', 'utf8');
  fs.writeFileSync(freshTmp, 'fresh-tmp', 'utf8');

  setFileAge(oldBak, nowMs - 20 * 86400000);
  setFileAge(oldTopicBak, nowMs - 15 * 86400000);
  setFileAge(freshBak, nowMs - 2 * 86400000);
  setFileAge(oldTmp, nowMs - 90 * 60000);
  setFileAge(freshTmp, nowMs - 5 * 60000);

  // 构造超体积 debug.log（> 65536 字节，测试低阈值轮转）
  const debugLog = path.join(dir, 'debug.log');
  const logLines = Array.from({ length: 1200 }, (_, i) => JSON.stringify({ idx: i, pad: 'x'.repeat(60) }));
  fs.writeFileSync(debugLog, logLines.join('\n') + '\n', 'utf8');

  // 构造含损坏行的 sessions.jsonl
  const sessionsPath = path.join(dir, 'sessions.jsonl');
  fs.writeFileSync(
    sessionsPath,
    [
      JSON.stringify({ conversationId: 'conv-good-1', workspace: 'ws-a', updatedAt: '2026-12-09T10:00:00+08:00' }),
      '{broken-json-line',
      JSON.stringify({ conversationId: 'conv-good-2', workspace: 'ws-a', updatedAt: '2026-12-10T10:00:00+08:00' }),
    ].join('\n') + '\n',
    'utf8'
  );

  // 构造一个超期 convGuard 和一个活跃 convGuard
  updateConvGuard(dir, 'conv-old', { lastSeenAt: '2026-10-01T10:00:00+08:00', lastStepCount: 5 });
  updateConvGuard(dir, 'conv-fresh', { lastSeenAt: '2026-12-09T10:00:00+08:00', lastStepCount: 8 });

  const stateBefore = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
  const memFilesBefore = fs.readdirSync(path.join(dir, 'memories')).filter((f) => f.endsWith('.jsonl'));
  const memContentBefore = memFilesBefore.map((f) => fs.readFileSync(path.join(dir, 'memories', f), 'utf8'));

  // 1. 只读预演绝不改动任何文件
  const preview = inspectMaintenance(dir, {
    now,
    config: { logMaxBytes: 65536, logKeepLines: 60 },
  });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.summary.removedBakCount, 1);
  assert.equal(preview.summary.removedTmpCount, 2);
  for (const name of [...personal, 'topics/guide.md.bak']) {
    assert.ok(preview.warnings.some((warning) => warning.includes(name)));
  }
  assert.equal(preview.summary.rotatedLogCount, 1);
  assert.equal(preview.summary.quarantinedSessionBadLines, 1);
  assert.equal(preview.summary.prunedConvGuards, 1);
  assert.equal(preview.summary.dreamQueueActive, 1);
  assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), stateBefore);
  assert.equal(fs.existsSync(oldBak), true);
  assert.equal(fs.existsSync(path.join(dir, 'dream-queue.json')), false);

  // 2. 正式执行保洁
  const res = runMaintenance(dir, {
    now,
    trigger: 'manual',
    config: { logMaxBytes: 65536, logKeepLines: 60 },
  });
  assert.equal(res.ok, true);
  assert.equal(res.dryRun, false);
  assert.equal(fs.existsSync(oldBak), false);
  assert.equal(fs.readFileSync(oldTopicBak, 'utf8'), 'old-topic-bak');
  assert.equal(fs.existsSync(oldAtomic), false);
  for (const name of personal) assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), 'keep');
  assert.equal(fs.existsSync(freshBak), true);
  assert.equal(fs.existsSync(oldTmp), false);
  assert.equal(fs.existsSync(freshTmp), true);

  // 日志已轮转至 60 行
  const rotatedLines = fs.readFileSync(debugLog, 'utf8').trim().split(/\r?\n/);
  assert.equal(rotatedLines.length, 60);
  assert.match(rotatedLines.at(-1), /"idx":1199/);

  // sessions.jsonl 坏行被隔离进 quarantine/ 且合法行恢复正常
  const sessStats = readJsonlWithStats(sessionsPath);
  assert.equal(sessStats.badLines, 0);
  assert.equal(sessStats.rows.length, 2);
  assert.ok(res.actions.quarantinedSessions.quarantineFile.startsWith('quarantine/sessions-'));
  assert.equal(fs.existsSync(path.join(dir, res.actions.quarantinedSessions.quarantineFile)), true);

  // convGuard 超期项已裁剪、活跃项保留，且 lastAuditAt 原样不动
  const stateAfter = readState(dir);
  assert.equal(Boolean(stateAfter.convGuard['conv-old']), false);
  assert.equal(Boolean(stateAfter.convGuard['conv-fresh']), true);
  assert.equal(stateAfter.lastAuditAt, JSON.parse(stateBefore).lastAuditAt);
  assert.ok(stateAfter.lastMaintenanceAt);

  // 活跃记忆分片字节完全未变
  const memContentAfter = memFilesBefore.map((f) => fs.readFileSync(path.join(dir, 'memories', f), 'utf8'));
  assert.deepEqual(memContentAfter, memContentBefore);
  assert.ok(added.record.id);

  // dream-queue.json 已生成且忽略状态可跨次保留
  const q1 = readDreamQueue(dir);
  assert.equal(q1.items.length, 1);
  assert.equal(q1.items[0].id, 'long-project:ws-long');
  assert.equal(q1.items[0].dismissed, false);

  const dismissRes = setDreamQueueItemDismissed(dir, 'long-project:ws-long', true);
  assert.equal(dismissRes.ok, true);

  const res2 = runMaintenance(dir, { now: new Date(nowMs + 3600000), trigger: 'manual' });
  assert.equal(res2.summary.dreamQueueTotal, 1);
  assert.equal(res2.summary.dreamQueueActive, 0);
  assert.equal(readDreamQueue(dir).items[0].dismissed, true);

  // readMaintenanceStatus 读取完整状态和日志历史
  const status = readMaintenanceStatus(dir, { now: new Date(nowMs + 7200000) });
  assert.equal(status.schedule.due, false);
  assert.equal(status.history.length, 2);
  assert.equal(status.lastAuditAt, JSON.parse(stateBefore).lastAuditAt);
});

test('maintain: auto-backup 联动遵循先备份后保洁、7 天周期节流与 --no-maintain 开关', (t) => {
  const dir = makeTempDir(t, 'agy-mem-abm-');
  const dest = makeTempDir(t, 'agy-mem-dest-');
  ensureStore(dir);
  addMemory(dir, { workspace: 'ws-b', summary: '验证自动备份联动保洁', category: 'workflow' });

  const day1 = new Date('2026-12-01T10:00:00+08:00');
  const oldBak = path.join(dir, `state.invalid-${'a'.repeat(64)}.bak`);
  const manual = path.join(dir, 'legacy.bak');
  fs.writeFileSync(manual, 'my-backup');
  setFileAge(manual, day1.getTime() - 20 * 86400000);
  fs.writeFileSync(oldBak, 'stale-bak', 'utf8');
  setFileAge(oldBak, day1.getTime() - 20 * 86400000);

  // 第 1 天：从未跑过保洁 -> 备份完成后自动触发保洁
  const r1 = runAutoBackup({ dataDir: dir, dest, skipSync: true, now: day1 });
  assert.equal(r1.ok, true);
  assert.equal(r1.maintenance.attempted, true);
  assert.equal(r1.maintenance.ok, true);
  assert.equal(r1.maintenance.removedBakCount, 1);
  assert.equal(fs.existsSync(oldBak), false);
  assert.equal(fs.readFileSync(manual, 'utf8'), 'my-backup');

  // 第 3 天：未满 7 天 -> 自动跳过保洁
  const day3 = new Date('2026-12-03T10:00:00+08:00');
  const r2 = runAutoBackup({ dataDir: dir, dest, skipSync: true, now: day3 });
  assert.equal(r2.ok, true);
  assert.equal(r2.maintenance.attempted, false);
  assert.equal(r2.maintenance.skipped, true);
  assert.equal(r2.maintenance.reason, 'not-due');

  // 第 9 天：超过 7 天周期 -> 若传 skipMaintain 则跳过；否则自动触发
  const day9 = new Date('2026-12-09T10:00:00+08:00');
  const r3 = runAutoBackup({ dataDir: dir, dest, skipSync: true, skipMaintain: true, now: day9 });
  assert.equal(r3.maintenance.attempted, false);
  assert.equal(r3.maintenance.reason, 'flag-skipped');

  const r4 = runAutoBackup({ dataDir: dir, dest, skipSync: true, now: day9 });
  assert.equal(r4.maintenance.attempted, true);
  assert.equal(r4.maintenance.ok, true);

  // 验证 shouldRunScheduledMaintenance 对 disabled 配置生效
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ maintenance: { enabled: false } }), 'utf8');
  const disabledCheck = shouldRunScheduledMaintenance(dir, { now: new Date('2027-01-01T10:00:00+08:00') });
  assert.equal(disabledCheck.due, false);
  assert.equal(disabledCheck.reason, 'disabled');
});

test('maintain CLI: scripts/maintain.mjs 支持 --dry-run、正式执行与 --scheduled 周期跳过', (t) => {
  const dir = makeTempDir(t, 'agy-mem-cli-');
  ensureStore(dir);
  const script = path.join(REPO_ROOT, 'scripts', 'maintain.mjs');
  const env = { ...process.env, NODE_OPTIONS: '' };

  const dry = spawnSync(process.execPath, [script, '--data-dir', dir, '--dry-run', '--json'], {
    encoding: 'utf8',
    timeout: 6000,
    env,
  });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).dryRun, true);

  const real = spawnSync(process.execPath, [script, '--data-dir', dir, '--scheduled', '--json'], {
    encoding: 'utf8',
    timeout: 6000,
    env,
  });
  assert.equal(real.status, 0, real.stderr);
  assert.equal(JSON.parse(real.stdout).dryRun, false);

  const skipped = spawnSync(process.execPath, [script, '--data-dir', dir, '--scheduled', '--json'], {
    encoding: 'utf8',
    timeout: 6000,
    env,
  });
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.equal(JSON.parse(skipped.stdout).skipped, true);
});
