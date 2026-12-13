import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { auditMemories, MAX_PROJECT_DETAIL_CHARS } from '../lib/audit.mjs';
import {
  AUDIT_REMINDER_BUDGET_RATIO,
  AUDIT_REMINDER_INTERVAL_DAYS,
  AUDIT_REMINDER_MIN_MEMORIES_IF_NEVER_AUDITED,
  buildSessionStartContext,
  DEFAULT_COMPACT_MAX_CHARS,
  DEFAULT_SESSION_MAX_CHARS,
  evaluateAuditReminder,
  MAX_SAFE_COMPACT_CHARS,
  MAX_SAFE_SESSION_CHARS,
  resolveInjectBudgets,
} from '../lib/inject.mjs';
import {
  addMemory,
  ensureStore,
  markAuditCompleted,
  markOnboardingShown,
  readState,
  upsertProject,
} from '../lib/store.mjs';
import { writeTopic } from '../lib/topics.mjs';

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

  // 1. 默认调用 memory_audit 必须严格只读零写盘（不改写 state.json 与 dream-queue.json）
  const mcpScript = path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs');
  const queuePath = path.join(dir, 'dream-queue.json');
  const stateBeforeMcp = fs.readFileSync(statePath, 'utf8');
  const reqReadOnly = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_audit', arguments: {} } }),
  ].join('\n') + '\n';
  const mcpRoRun = spawnSync(process.execPath, [mcpScript], {
    input: reqReadOnly,
    encoding: 'utf8',
    timeout: 6000,
    env,
  });
  assert.equal(mcpRoRun.status, 0, mcpRoRun.stderr);
  assert.equal(fs.readFileSync(statePath, 'utf8'), stateBeforeMcp, '默认 memory_audit 不得改写 state.json');
  assert.equal(fs.existsSync(queuePath), false, '默认 memory_audit 不得创建或改写 dream-queue.json');

  // 2. 显式传入 recordAudit: true 后应更新 lastAuditAt 并刷新待办队列
  const reqs = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_audit', arguments: { recordAudit: true } } }),
  ].join('\n') + '\n';
  const mcpRun = spawnSync(process.execPath, [mcpScript], {
    input: reqs,
    encoding: 'utf8',
    timeout: 6000,
    env,
  });
  assert.equal(mcpRun.status, 0, mcpRun.stderr);
  assert.notEqual(fs.readFileSync(statePath, 'utf8'), stateBeforeMcp);
  assert.ok(readState(dir).lastAuditAt);
  assert.equal(fs.existsSync(queuePath), true);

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

test('清醒梦监控：/compact 重注撞线或截断时 auditMemories 与哨兵均能精准检出', (t) => {
  const dir = makeTempDir(t);
  ensureStore(dir);
  markAuditCompleted(dir, new Date('2026-11-30T10:00:00+08:00'));

  for (let i = 1; i <= 6; i++) {
    addMemory(dir, {
      workspace: 'global',
      summary: `第 ${i} 条用于撑满压缩重注的本区记忆摘要内容，验证截断与高水位告警逻辑是否精准命中，补充足够文本确保超过八百字符阈值`,
      category: 'lesson',
    });
  }
  // 将 compactMaxChars 配小（800，处于安全下限内）触发 /compact 截断，同时开场 4500 仍宽裕
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ compactMaxChars: 800 }), 'utf8');

  const report = auditMemories(dir, { now: new Date('2026-11-30T12:00:00+08:00') });
  assert.equal(report.summary.compactMaxChars, 800);
  assert.equal(report.summary.compactHasTruncation, true);
  assert.match(report.markdown, /`\/compact` 重注实测占用/);
  assert.ok(report.details.tips.some((tip) => tip.includes('/compact')));

  const ctx = buildSessionStartContext(dir, {
    includeAuditReminder: true,
    now: new Date('2026-11-30T12:00:00+08:00'),
  });
  assert.match(ctx, /\[清醒梦哨兵\]/);
  assert.match(ctx, /压缩重注已触发截断/);
});

test('清醒梦监控：跨区主题超 8 条触发子板块溢出告警并点名提示', (t) => {
  const dir = makeTempDir(t);
  ensureStore(dir);
  markAuditCompleted(dir, new Date('2026-11-30T10:00:00+08:00'));

  for (let i = 1; i <= 10; i++) {
    writeTopic(dir, {
      name: `专题-${i}`,
      content: `跨工作区专题正文 ${i}（来源:[ws-${i}]）`,
      workspaces: [`ws-${i}`],
    });
  }

  const report = auditMemories(dir, { now: new Date('2026-11-30T12:00:00+08:00') });
  assert.equal(report.summary.sectionOverflowCount, 1);
  assert.equal(report.details.sectionOverflows[0].section, 'topics');
  assert.equal(report.details.sectionOverflows[0].omitted, 2);
  assert.match(report.markdown, /子板块路标溢出：跨区主题\(省略2条\)/);

  const ctx = buildSessionStartContext(dir, {
    cwd: 'ws-1',
    includeAuditReminder: true,
    now: new Date('2026-11-30T12:00:00+08:00'),
  });
  assert.match(ctx, /\[清醒梦哨兵\]/);
  assert.match(ctx, /跨区主题路标已出现省略/);
});

test('预算配置 config.json：支持安全硬顶钳制、显式覆盖优先，且损坏时无感回退默认值', (t) => {
  const dir = makeTempDir(t);
  ensureStore(dir);

  // 1. 超出安全硬顶的值自动钳制到 MAX_SAFE_*
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ sessionMaxChars: 99999, compactMaxChars: 99999, topicLimit: 999 }),
    'utf8'
  );
  const clamped = resolveInjectBudgets(dir);
  assert.equal(clamped.hasConfigOverride, true);
  assert.equal(clamped.sessionMaxChars, MAX_SAFE_SESSION_CHARS);
  assert.equal(clamped.compactMaxChars, MAX_SAFE_COMPACT_CHARS);
  assert.equal(clamped.topicLimit, 20);

  // 2. 损坏 JSON 时不抛错、回退默认值
  fs.writeFileSync(path.join(dir, 'config.json'), '{bad json', 'utf8');
  const fallback = resolveInjectBudgets(dir);
  assert.equal(fallback.hasConfigOverride, false);
  assert.equal(fallback.sessionMaxChars, DEFAULT_SESSION_MAX_CHARS);
  assert.equal(fallback.compactMaxChars, DEFAULT_COMPACT_MAX_CHARS);
});

test('清醒梦体检：projects.md 细节阈值放宽至 350 字且提示与开场截断解耦', (t) => {
  const dir = makeTempDir(t);
  ensureStore(dir);
  markAuditCompleted(dir, new Date('2026-12-01T10:00:00+08:00'));

  assert.equal(MAX_PROJECT_DETAIL_CHARS, 350);

  upsertProject(dir, {
    workspace: 'ws-316',
    summary: '多仓库基线保持简洁单行现状',
    detail: '测'.repeat(316),
  });
  const okReport = auditMemories(dir, { now: new Date('2026-12-01T12:00:00+08:00') });
  assert.equal(okReport.details.longProjectDetails.length, 0);

  upsertProject(dir, {
    workspace: 'ws-360',
    summary: '多仓库基线保持简洁单行现状',
    detail: '长'.repeat(360),
  });
  const warnReport = auditMemories(dir, { now: new Date('2026-12-01T12:00:00+08:00') });
  assert.equal(warnReport.summary.hasTruncation, false);
  assert.equal(warnReport.details.longProjectDetails.length, 1);
  assert.equal(warnReport.details.longProjectDetails[0].workspace, 'ws-360');
  assert.equal(warnReport.details.longProjectDetails[0].length, 360);
  assert.match(warnReport.markdown, />350 字/);
  assert.ok(warnReport.details.tips.some((tip) => tip.includes('不影响开场预算')));
  assert.ok(!warnReport.details.tips.some((tip) => tip.includes('开场注入已发生截断') || tip.includes('开场存在偏长内容')));
});
