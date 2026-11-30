import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { auditMemories } from '../lib/audit.mjs';
import {
  AUDIT_REMINDER_BUDGET_RATIO,
  AUDIT_REMINDER_INTERVAL_DAYS,
  AUDIT_REMINDER_MIN_MEMORIES_IF_NEVER_AUDITED,
  buildSessionStartContext,
  evaluateAuditReminder,
} from '../lib/inject.mjs';
import { addMemory, ensureStore, markAuditCompleted, markOnboardingShown, readState } from '../lib/store.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mem-sentinel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('清醒梦哨兵：平时静默、预算超 85% 或满 14 天未体检时触发且严守 maxChars', (t) => {
  const dir = makeTempDir(t);
  ensureStore(dir);
  addMemory(dir, { workspace: 'ws-a', summary: '平时保持轻量化', category: 'lesson' });

  const now = new Date('2026-11-30T12:00:00+08:00');
  markAuditCompleted(dir, new Date('2026-11-25T12:00:00+08:00'));

  // 1. 平时预算 < 85% 且 14 天内体检过 -> 0 字符静默
  const quiet = buildSessionStartContext(dir, {
    cwd: 'ws-a',
    includeAuditReminder: true,
    now,
  });
  assert.doesNotMatch(quiet, /\[清醒梦哨兵\]/);

  // 2. 开场预算 >= 85% 时触发且最终长度严格 <= maxChars
  const tightMax = Math.ceil(quiet.length / AUDIT_REMINDER_BUDGET_RATIO) - 10;
  const budgetAlert = buildSessionStartContext(dir, {
    cwd: 'ws-a',
    maxChars: tightMax,
    includeAuditReminder: true,
    now,
  });
  assert.match(budgetAlert, /\[清醒梦哨兵\]/);
  assert.match(budgetAlert, /开场注入预算已占/);
  assert.ok(budgetAlert.length <= tightMax, `expected <= ${tightMax}, got ${budgetAlert.length}`);

  // 3. 距上次体检 >= 14 天时触发；再次 markAuditCompleted 后恢复静默
  markAuditCompleted(dir, new Date('2026-11-10T12:00:00+08:00'));
  const overdue = buildSessionStartContext(dir, {
    cwd: 'ws-a',
    includeAuditReminder: true,
    now,
  });
  assert.match(overdue, /\[清醒梦哨兵\]/);
  assert.match(overdue, new RegExp(`距上次体检已满 ${AUDIT_REMINDER_INTERVAL_DAYS} 天|距上次体检已满 20 天`));

  markAuditCompleted(dir, now);
  const afterMark = buildSessionStartContext(dir, {
    cwd: 'ws-a',
    includeAuditReminder: true,
    now,
  });
  assert.doesNotMatch(afterMark, /\[清醒梦哨兵\]/);
});

test('清醒梦哨兵：从未体检过的新用户不误打扰，累计 >=15 条且跨度 >=14 天才提醒', () => {
  const now = new Date('2026-11-30T12:00:00+08:00');
  const recent = evaluateAuditReminder({
    injectedChars: 500,
    maxChars: 3200,
    activeMemories: Array.from({ length: 5 }, () => ({ ts: '2026-10-01T10:00:00+08:00' })),
    state: { onboardingShown: true },
    now,
  });
  assert.equal(recent.shouldRemind, false);

  const matureButFresh = evaluateAuditReminder({
    injectedChars: 500,
    maxChars: 3200,
    activeMemories: Array.from(
      { length: AUDIT_REMINDER_MIN_MEMORIES_IF_NEVER_AUDITED },
      () => ({ ts: '2026-11-25T10:00:00+08:00' })
    ),
    state: { onboardingShown: true },
    now,
  });
  assert.equal(matureButFresh.shouldRemind, false);

  const matureAndOld = evaluateAuditReminder({
    injectedChars: 500,
    maxChars: 3200,
    activeMemories: Array.from(
      { length: AUDIT_REMINDER_MIN_MEMORIES_IF_NEVER_AUDITED },
      (_, idx) => ({ ts: idx === 0 ? '2026-11-01T10:00:00+08:00' : '2026-11-29T10:00:00+08:00' })
    ),
    state: { onboardingShown: true },
    now,
  });
  assert.equal(matureAndOld.shouldRemind, true);
  assert.match(matureAndOld.line, /已累计 15 条活跃记忆且超过 14 天未体检/);
});

test('auditMemories 保持严格只读，而 MCP memory_audit 与 SessionStart Hook 端到端闭环生效', (t) => {
  const dir = makeTempDir(t);
  ensureStore(dir);
  markOnboardingShown(dir);
  addMemory(dir, { workspace: 'ws-e2e', summary: '端到端哨兵校验记忆', category: 'workflow' });
  markAuditCompleted(dir, new Date(Date.now() - 20 * 86400000));

  const statePath = path.join(dir, 'state.json');
  const beforeAuditRaw = fs.readFileSync(statePath, 'utf8');
  auditMemories(dir);
  assert.equal(fs.readFileSync(statePath, 'utf8'), beforeAuditRaw);

  // SessionStart 子进程超期应输出 [清醒梦哨兵]
  const hookScript = path.join(REPO_ROOT, 'scripts', 'hook-session-start.mjs');
  const env = { ...process.env, NODE_OPTIONS: '', AGY_MEMORY_HOME: dir };
  const hookOverdue = spawnSync(process.execPath, [hookScript], {
    input: JSON.stringify({ conversationId: 'conv-sentinel-1', cwd: 'ws-e2e' }),
    encoding: 'utf8',
    timeout: 6000,
    env,
  });
  assert.equal(hookOverdue.status, 0, hookOverdue.stderr);
  const out1 = JSON.parse(hookOverdue.stdout).injectSteps[0].systemMessage.systemMessage;
  assert.match(out1, /\[清醒梦哨兵\]/);

  // 通过真实 MCP server 调用 memory_audit 后应更新 lastAuditAt
  const mcpScript = path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs');
  const reqs = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_audit', arguments: {} } }),
  ].join('\n') + '\n';
  const mcpRun = spawnSync(process.execPath, [mcpScript], {
    input: reqs,
    encoding: 'utf8',
    timeout: 6000,
    env,
  });
  assert.equal(mcpRun.status, 0, mcpRun.stderr);
  assert.ok(readState(dir).lastAuditAt);

  // 再次运行 SessionStart 应恢复静默
  const hookClean = spawnSync(process.execPath, [hookScript], {
    input: JSON.stringify({ conversationId: 'conv-sentinel-2', cwd: 'ws-e2e' }),
    encoding: 'utf8',
    timeout: 6000,
    env,
  });
  assert.equal(hookClean.status, 0, hookClean.stderr);
  const out2 = JSON.parse(hookClean.stdout).injectSteps[0].systemMessage.systemMessage;
  assert.doesNotMatch(out2, /\[清醒梦哨兵\]/);
});
