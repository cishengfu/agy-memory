import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { auditMemories, detectForkConflicts, detectForkConflictsFromRows } from '../lib/audit.mjs';
import { buildDashboardSnapshot } from '../lib/dashboard.mjs';
import { readL3Cursors, syncTranscriptToL3 } from '../lib/l3.mjs';
import { backfillBrainToL3 } from '../scripts/l3-backfill.mjs';
import {
  clearSessionPrivacy,
  getSessionPrivacy,
  isEnvIncognito,
  listSessionPrivacy,
  PRIVACY_FILE_NAME,
  setSessionPrivacy,
} from '../lib/session-privacy.mjs';
import {
  addMemory,
  ensureStore,
  forgetMemory,
  readJsonl,
  readState,
  upsertPreference,
} from '../lib/store.mjs';
import { installPlugin } from '../scripts/install.mjs';
import { initSyncRepo, syncRepo } from '../scripts/sync.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_SCRIPT = path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs');
const HOOK_SESSION_START = path.join(REPO_ROOT, 'scripts', 'hook-session-start.mjs');
const HOOK_PRE_INVOCATION = path.join(REPO_ROOT, 'scripts', 'hook-pre-invocation.mjs');
const HOOK_STOP = path.join(REPO_ROOT, 'scripts', 'hook-stop.mjs');
const SYNC_SCRIPT = path.join(REPO_ROOT, 'scripts', 'sync.mjs');

function makeTempDir(t, prefix = 'agy-v010-s2-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runHook(scriptPath, dataDir, payload, extraEnv = {}) {
  const env = {
    ...process.env,
    NODE_OPTIONS: '',
    AGY_MEMORY_HOME: dataDir,
    ...extraEnv,
  };
  if (!Object.hasOwn(extraEnv, 'AGY_MEMORY_INCOGNITO')) {
    delete env.AGY_MEMORY_INCOGNITO;
  }
  const res = spawnSync(process.execPath, [scriptPath], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 10000,
    env,
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse((res.stdout || '{}').trim());
}

function runMcpCalls(dataDir, rpcCalls, extraEnv = {}) {
  const env = {
    ...process.env,
    NODE_OPTIONS: '',
    AGY_MEMORY_HOME: dataDir,
    ...extraEnv,
  };
  if (!Object.hasOwn(extraEnv, 'AGY_MEMORY_INCOGNITO')) {
    delete env.AGY_MEMORY_INCOGNITO;
  }
  const run = spawnSync(process.execPath, [MCP_SCRIPT], {
    input: rpcCalls.map((c) => JSON.stringify(c)).join('\n') + '\n',
    encoding: 'utf8',
    timeout: 10000,
    env,
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function writeFakeTranscript(brainDir, convId, lines) {
  const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const filePath = path.join(logsDir, 'transcript.jsonl');
  fs.writeFileSync(filePath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  return filePath;
}

test('S2-1 session-privacy: set/get/clear/list、优先级、30天过期清理、非法ID与凭据拦截、全false删键与符号链接防护', (t) => {
  const dir = makeTempDir(t, 'agy-s2-privacy-');
  ensureStore(dir);

  // 环境变量探测
  assert.equal(isEnvIncognito({}), false);
  assert.equal(isEnvIncognito({ AGY_MEMORY_INCOGNITO: '0' }), false);
  assert.equal(isEnvIncognito({ AGY_MEMORY_INCOGNITO: 'false' }), false);
  assert.equal(isEnvIncognito({ AGY_MEMORY_INCOGNITO: '1' }), true);
  assert.equal(isEnvIncognito({ AGY_MEMORY_INCOGNITO: 'true' }), true);
  assert.equal(isEnvIncognito({ AGY_MEMORY_INCOGNITO: 'TRUE' }), true);

  const convA = '11111111-2222-3333-4444-555555555555';
  const convB = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const convOld = '00000000-1111-2222-3333-444444444444';

  // 默认严格只读返回 none
  assert.deepEqual(getSessionPrivacy(dir, convA, { env: {} }), {
    skipInject: false,
    skipArchive: false,
    incognito: false,
    source: 'none',
  });
  assert.equal(fs.existsSync(path.join(dir, PRIVACY_FILE_NAME)), false);

  // 环境变量覆盖（即使无 conversationId 也生效）
  assert.deepEqual(getSessionPrivacy(dir, '', { env: { AGY_MEMORY_INCOGNITO: '1' } }), {
    skipInject: true,
    skipArchive: true,
    incognito: true,
    source: 'env',
  });

  // set incognito=true 与显式覆盖优先级（skipArchive: false 优先级高于 incognito: true）
  const t0 = new Date('2026-11-01T10:00:00+08:00');
  const oldSet = setSessionPrivacy(dir, { conversationId: convOld, incognito: true, note: '旧无痕会话' }, { now: t0 });
  assert.equal(oldSet.ok, true);
  assert.equal(oldSet.incognito, true);

  const t1 = new Date('2026-12-10T10:00:00+08:00');
  const setA = setSessionPrivacy(
    dir,
    { conversationId: convA, incognito: true, skipArchive: false, note: '仅禁开场注入' },
    { now: t1 }
  );
  assert.equal(setA.skipInject, true);
  assert.equal(setA.skipArchive, false);
  assert.equal(setA.incognito, false);
  assert.equal(setA.prunedCount, 1); // convOld 已超 30 天被自动清理

  const t2 = new Date('2026-12-12T10:00:00+08:00');
  const setB = setSessionPrivacy(dir, { conversationId: convB, incognito: true, note: '完全无痕测试' }, { now: t2 });
  assert.equal(setB.incognito, true);

  // list 按 updatedAt 倒序，已过滤过期项
  const listed = listSessionPrivacy(dir, { now: t2 });
  assert.deepEqual(
    listed.map((x) => x.conversationId),
    [convB, convA]
  );
  assert.equal(getSessionPrivacy(dir, convOld, { now: t2, env: {} }).source, 'none');

  // 超过 30 天后只读查询与 list 自动视为过期
  const tExpired = new Date('2027-01-20T10:00:00+08:00');
  assert.equal(getSessionPrivacy(dir, convB, { now: tExpired, env: {} }).source, 'none');
  assert.deepEqual(listSessionPrivacy(dir, { now: tExpired }), []);

  // 两者皆 false 自动删除该键保持精简
  const unsetA = setSessionPrivacy(dir, { conversationId: convA, skipInject: false, skipArchive: false }, { now: t2 });
  assert.equal(unsetA.removed, true);
  const rawAfterUnset = JSON.parse(fs.readFileSync(path.join(dir, PRIVACY_FILE_NAME), 'utf8'));
  assert.equal(Object.hasOwn(rawAfterUnset.sessions, convA), false);
  assert.equal(Object.hasOwn(rawAfterUnset.sessions, convB), true);

  // clear 删除指定键
  const clearedB = clearSessionPrivacy(dir, convB, { now: t2 });
  assert.equal(clearedB.ok, true);
  assert.equal(clearedB.existed, true);
  assert.deepEqual(listSessionPrivacy(dir, { now: t2 }), []);

  // 非法 ID 拒绝
  for (const badId of ['', '../evil', 'a/b', 'bad id', '__proto__', 'constructor', 'trailing.', 'x'.repeat(129)]) {
    assert.throws(() => setSessionPrivacy(dir, { conversationId: badId, incognito: true }), /conversationId 格式无效/);
    assert.throws(() => clearSessionPrivacy(dir, badId), /conversationId 格式无效/);
  }

  // 凭据拦截（note 与 conversationId）
  assert.throws(
    () =>
      setSessionPrivacy(dir, {
        conversationId: convA,
        incognito: true,
        note: 'token=ghp_1234567890abcdef123456',
      }),
    /可识别凭据/
  );
  assert.throws(
    () =>
      setSessionPrivacy(dir, {
        conversationId: 'ghp_1234567890abcdef123456',
        incognito: true,
      }),
    /可识别凭据/
  );

  // 损坏 JSON：只读查询安全回退默认不崩，写入可自愈覆盖
  fs.writeFileSync(path.join(dir, PRIVACY_FILE_NAME), '{broken-json', 'utf8');
  assert.equal(getSessionPrivacy(dir, convA, { env: {} }).source, 'none');
  assert.deepEqual(listSessionPrivacy(dir), []);
  const healed = setSessionPrivacy(dir, { conversationId: convA, incognito: true });
  assert.equal(healed.ok, true);
  assert.equal(getSessionPrivacy(dir, convA, { env: {} }).incognito, true);

  // 符号链接 / 目录联接安全防护（优先测文件符号链接；Windows 非提权环境回退测目录联接，确保真实命中防护分支）
  const outsideDir = makeTempDir(t, 'agy-s2-outside-');
  const outsideFile = path.join(outsideDir, 'secret-target.json');
  fs.writeFileSync(
    outsideFile,
    JSON.stringify({
      schemaVersion: 1,
      sessions: { [convA]: { skipInject: true, skipArchive: true, updatedAt: new Date().toISOString() } },
    }),
    'utf8'
  );
  const privacyPath = path.join(dir, PRIVACY_FILE_NAME);
  fs.unlinkSync(privacyPath);
  let linkCreated = false;
  try {
    fs.symlinkSync(outsideFile, privacyPath, 'file');
    linkCreated = true;
  } catch (err) {
    if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(err.code)) throw err;
    if (process.platform === 'win32') {
      fs.symlinkSync(outsideDir, privacyPath, 'junction');
      linkCreated = true;
    }
  }
  assert.equal(linkCreated, true, '测试环境应能创建文件符号链接或目录联接');
  // 只读查询绝不跟随符号链接/联接且不崩 Hook
  assert.equal(getSessionPrivacy(dir, convA, { env: {} }).source, 'none');
  assert.deepEqual(listSessionPrivacy(dir), []);
  // 写入与清除严格拒绝符号链接/联接
  assert.throws(() => setSessionPrivacy(dir, { conversationId: convA, incognito: true }), /符号链接|目录联接|普通文件/);
  assert.throws(() => clearSessionPrivacy(dir, convA), /符号链接|目录联接|普通文件/);
});

test('S2-2 三 Hook 隐私守门: skipInject 零注入不改 onboardingShown、skipArchive 不写 sessions/L3、环境变量全静默', (t) => {
  const dir = makeTempDir(t, 'agy-s2-hooks-');
  const brainDir = makeTempDir(t, 'agy-s2-brain-');
  ensureStore(dir);
  // 写入测试偏好，保证非无痕时 SessionStart/PreInvocation 一定有注入内容
  upsertPreference(dir, { summary: '回复使用简体中文并保持简洁' });
  // 将 onboardingShown 设为 false，验证无痕会话绝不会将其改为 true
  const statePath = path.join(dir, 'state.json');
  fs.writeFileSync(statePath, JSON.stringify({ schemaVersion: 1, onboardingShown: false }, null, 2) + '\n', 'utf8');

  const convSkipInject = 'aaaa1111-2222-3333-4444-555555555555';
  const convSkipArchive = 'bbbb1111-2222-3333-4444-555555555555';
  const convNormal = 'cccc1111-2222-3333-4444-555555555555';

  setSessionPrivacy(dir, { conversationId: convSkipInject, skipInject: true, skipArchive: false });
  setSessionPrivacy(dir, { conversationId: convSkipArchive, skipInject: false, skipArchive: true });

  // 1. skipInject=true -> SessionStart 零注入，且 onboardingShown 仍为 false
  const startSkipped = runHook(HOOK_SESSION_START, dir, { conversationId: convSkipInject, cwd: dir });
  assert.deepEqual(startSkipped, {});
  assert.equal(readState(dir).onboardingShown, false);

  // 2. skipInject=true -> PreInvocation 即使收到 /compact 也零注入且不写 convGuard
  const preSkipped = runHook(HOOK_PRE_INVOCATION, dir, {
    conversationId: convSkipInject,
    userInput: '/compact',
    cwd: dir,
  });
  assert.deepEqual(preSkipped, {});
  assert.equal(Object.hasOwn(readState(dir).convGuard || {}, convSkipInject), false);

  // 3. skipArchive=true -> Stop 不写 sessions.jsonl 也不写 L3（journal/works）
  const tpSkipArchive = writeFakeTranscript(brainDir, convSkipArchive, [
    { type: 'USER_INPUT', step_index: 0, created_at: '2026-12-22T12:00:00+08:00', content: '私密对话绝不归档' },
    { type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-12-22T12:01:00+08:00', content: '私密回复绝不归档' },
  ]);
  const stopSkipped = runHook(
    HOOK_STOP,
    dir,
    {
      conversationId: convSkipArchive,
      transcriptPath: tpSkipArchive,
      lastUserInput: '私密对话绝不归档',
      cwd: dir,
    },
    { AGY_MEMORY_BRAIN_DIR: brainDir }
  );
  assert.deepEqual(stopSkipped, {});
  assert.equal(readJsonl(path.join(dir, 'sessions.jsonl')).length, 0);
  assert.equal(fs.existsSync(path.join(dir, 'journal')), false);
  assert.equal(fs.existsSync(path.join(dir, 'works')), false);

  // 4. AGY_MEMORY_INCOGNITO=1 环境变量全静默（即使无 conversationId 或正常会话也零注入/零归档）
  const tpNormal = writeFakeTranscript(brainDir, convNormal, [
    { type: 'USER_INPUT', step_index: 0, created_at: '2026-12-22T12:10:00+08:00', content: '环境变量无痕测试输入' },
    { type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-12-22T12:11:00+08:00', content: '环境变量无痕测试回复' },
  ]);
  assert.deepEqual(
    runHook(HOOK_SESSION_START, dir, { cwd: dir }, { AGY_MEMORY_INCOGNITO: '1' }),
    {}
  );
  assert.equal(readState(dir).onboardingShown, false);
  assert.deepEqual(
    runHook(HOOK_PRE_INVOCATION, dir, { conversationId: convNormal, userInput: '/compact', cwd: dir }, { AGY_MEMORY_INCOGNITO: 'true' }),
    {}
  );
  assert.deepEqual(
    runHook(
      HOOK_STOP,
      dir,
      { conversationId: convNormal, transcriptPath: tpNormal, lastUserInput: '环境变量无痕测试输入', cwd: dir },
      { AGY_MEMORY_BRAIN_DIR: brainDir, AGY_MEMORY_INCOGNITO: '1' }
    ),
    {}
  );
  assert.equal(readJsonl(path.join(dir, 'sessions.jsonl')).length, 0);
  assert.equal(fs.existsSync(path.join(dir, 'journal')), false);

  // 5. 对照组：正常会话在未开无痕时，SessionStart 正常注入、Stop 正常写会话索引与 L3
  const startNormal = runHook(HOOK_SESSION_START, dir, { conversationId: convNormal, cwd: dir });
  assert.ok(Array.isArray(startNormal.injectSteps) && startNormal.injectSteps.length > 0);
  assert.equal(readState(dir).onboardingShown, true);
  runHook(
    HOOK_STOP,
    dir,
    { conversationId: convNormal, transcriptPath: tpNormal, lastUserInput: '正常会话归档验证', cwd: dir },
    { AGY_MEMORY_BRAIN_DIR: brainDir }
  );
  const sessions = readJsonl(path.join(dir, 'sessions.jsonl'));
  assert.equal(sessions.some((s) => s.conversationId === convNormal), true);
  assert.equal(fs.existsSync(path.join(dir, 'journal')), true);
});

test('S2-3 Lazy MCP memory_privacy stdio 端到端往返、严格 lazy 配置校验与面板一键解除', (t) => {
  // 1. 核验源码 mcp_config.json 与 installPlugin 产物均将 memory_privacy 设为 eager=false
  const srcCfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'mcp_config.json'), 'utf8'));
  assert.deepEqual(srcCfg.mcpServers['agy-memory'].tools.memory_privacy, { eager: false });
  const eagerTools = Object.entries(srcCfg.mcpServers['agy-memory'].tools)
    .filter(([, cfg]) => cfg.eager === true)
    .map(([name]) => name);
  assert.equal(eagerTools.includes('memory_privacy'), false);

  const installRoot = makeTempDir(t, 'agy-s2-install-');
  const installRes = installPlugin({
    targetDir: path.join(installRoot, 'plugin'),
    dataDir: path.join(installRoot, 'ledger'),
  });
  const installedCfg = JSON.parse(fs.readFileSync(path.join(installRes.targetDir, 'mcp_config.json'), 'utf8'));
  assert.deepEqual(installedCfg.mcpServers['agy-memory'].tools.memory_privacy, { eager: false });
  assert.equal(fs.existsSync(path.join(installRes.targetDir, 'lib', 'session-privacy.mjs')), true);

  // 2. stdio 端到端往返（传入 ANTIGRAVITY_CONVERSATION_ID 验证绝不盲读）
  const dir = makeTempDir(t, 'agy-s2-mcp-privacy-');
  ensureStore(dir);
  const targetConv = '230454c6-eee3-4af3-b198-bbe8f90a37f9';
  const envConv = '99999999-8888-7777-6666-555555555555';

  const responses = runMcpCalls(
    dir,
    [
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'memory_privacy', arguments: { action: 'status' } },
      },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'memory_privacy',
          arguments: { action: 'set', conversationId: targetConv, incognito: true, note: '敏感需求评审' },
        },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'memory_privacy',
          arguments: { action: 'status', conversationId: targetConv },
        },
      },
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'memory_privacy', arguments: { action: 'list' } },
      },
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'memory_privacy',
          arguments: { action: 'set', conversationId: targetConv, incognito: true, note: 'sk-secret1234567890abcdef' },
        },
      },
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'memory_ui_snapshot', arguments: {} },
      },
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'memory_ui_privacy_clear', arguments: { conversationId: targetConv } },
      },
      {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'memory_privacy', arguments: { action: 'clear', conversationId: targetConv } },
      },
    ],
    { ANTIGRAVITY_CONVERSATION_ID: envConv }
  );

  // id 1: tools/list 含 memory_privacy 与 memory_ui_privacy_clear
  const toolNames = responses[0].result.tools.map((tool) => tool.name);
  assert.ok(toolNames.includes('memory_privacy'));
  assert.ok(toolNames.includes('memory_ui_privacy_clear'));

  // id 2: 缺少 conversationId 直接报错，绝不盲读 envConv
  assert.equal(responses[1].result.isError, true);
  assert.match(responses[1].result.content[0].text, /必须显式传入 conversationId/);
  assert.doesNotMatch(responses[1].result.content[0].text, new RegExp(envConv));

  // id 3/4/5: set -> status -> list 完整往返
  assert.equal(responses[2].result.isError, undefined);
  assert.match(responses[2].result.content[0].text, /incognito=true/);
  assert.match(responses[3].result.content[0].text, /单会话开关/);
  assert.match(responses[3].result.content[0].text, /敏感需求评审/);
  assert.match(responses[4].result.content[0].text, new RegExp(targetConv));

  // id 6: 含凭据 note 被拦截
  assert.equal(responses[5].result.isError, true);
  assert.match(responses[5].result.content[0].text, /凭据/);

  // id 7: memory_ui_snapshot 附带只读 privacySessions
  const snap = responses[6].result.structuredContent;
  assert.equal(Array.isArray(snap.privacySessions), true);
  assert.equal(snap.privacySessions.length, 1);
  assert.equal(snap.privacySessions[0].conversationId, targetConv);
  assert.equal(snap.privacySessions[0].incognito, true);

  // id 8: memory_ui_privacy_clear 一键解除并返回清空后的列表
  const clearedUi = responses[7].result.structuredContent;
  assert.equal(clearedUi.ok, true);
  assert.equal(clearedUi.existed, true);
  assert.deepEqual(clearedUi.privacySessions, []);

  // id 9: 再次 clear 返回无需清除且不报错
  assert.equal(responses[8].result.isError, undefined);
  assert.match(responses[8].result.content[0].text, /无需清除/);

  // 直接调用 buildDashboardSnapshot 也附带空数组
  const directSnap = buildDashboardSnapshot(dir);
  assert.deepEqual(directSnap.privacySessions, []);
});

test('S2-4 多跳分叉追踪: D02 -> CSV 与 D02 -> YAML -> D05 头节点、演进路径与 Markdown 报告渲染', (t) => {
  const dir = makeTempDir(t, 'agy-s2-fork-multi-');
  ensureStore(dir);

  const legacyPath = path.join(dir, 'memories.jsonl');
  const rows = [
    { id: 'mem-D02', ts: '2026-12-20T10:00:00+08:00', workspace: 'ws-cfg', category: 'decision', summary: 'D02 初始统一使用 JSON 配置', forgotten: false },
    { id: 'mem-CSV', ts: '2026-12-21T10:00:00+08:00', workspace: 'ws-cfg', category: 'decision', summary: '分支 A 改用 CSV 导出', supersedes: 'mem-D02', forgotten: false },
    { id: 'mem-YAML', ts: '2026-12-21T11:00:00+08:00', workspace: 'ws-cfg', category: 'decision', summary: '分支 B 先切到 YAML', supersedes: 'mem-D02', forgotten: false },
    { id: 'mem-D05', ts: '2026-12-22T12:00:00+08:00', workspace: 'ws-cfg', category: 'decision', summary: '分支 B 升级到 D05 TOML+YAML 双模', supersedes: 'mem-YAML', forgotten: false },
  ];
  fs.writeFileSync(legacyPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const detected = detectForkConflicts(dir);
  assert.equal(detected.length, 1);
  const f = detected[0];
  assert.equal(f.oldId, 'mem-D02');
  assert.deepEqual(f.newIds, ['mem-CSV', 'mem-YAML']);
  assert.equal(f.baselineId, 'mem-D02');
  assert.equal(f.baselineSummary, 'D02 初始统一使用 JSON 配置');
  assert.equal(f.baselineForgotten, false);
  assert.equal(f.status, 'unresolved');
  assert.equal(f.branches.length, 2);

  const brCsv = f.branches.find((b) => b.directChildId === 'mem-CSV');
  const brYaml = f.branches.find((b) => b.directChildId === 'mem-YAML');
  assert.deepEqual(brCsv, {
    directChildId: 'mem-CSV',
    headId: 'mem-CSV',
    headSummary: '分支 A 改用 CSV 导出',
    depth: 1,
    path: ['mem-CSV'],
    hasSubFork: false,
  });
  assert.deepEqual(brYaml, {
    directChildId: 'mem-YAML',
    headId: 'mem-D05',
    headSummary: '分支 B 升级到 D05 TOML+YAML 双模',
    depth: 2,
    path: ['mem-YAML', 'mem-D05'],
    hasSubFork: false,
  });

  // auditMemories 复用结果并渲染完整 Markdown
  const report = auditMemories(dir);
  assert.equal(report.summary.forkCount, 1);
  assert.deepEqual(report.summary.forkConflicts, detected);
  assert.deepEqual(report.details.forkConflicts, detected);
  assert.match(report.markdown, /最后无争议基线.*mem-D02/);
  assert.match(report.markdown, /仅作参考，不会自动恢复执行/);
  assert.match(report.markdown, /状态：`unresolved`｜未裁决/);
  assert.match(report.markdown, /mem-D02 → mem-YAML → mem-D05/);
  assert.match(report.markdown, /当前最新头节点 `mem-D05`/);
  assert.match(report.markdown, /当前最新头节点 `mem-CSV`/);
});

test('S2-5 分叉防环、二次分叉 hasSubFork 与已遗忘/缺失基线边界', () => {
  // 1. 环引用：BASE <- C1 <- C2 <- C1 以及 BASE <- C3 <- BASE，严格终止不死循环
  const cyclicRows = [
    { id: 'BASE', ts: '2026-12-20T09:00:00+08:00', summary: '环测基线', forgotten: true },
    { id: 'C1', ts: '2026-12-20T10:00:00+08:00', summary: '分支 C1', supersedes: 'BASE', forgotten: false },
    { id: 'C2', ts: '2026-12-20T11:00:00+08:00', summary: '分支 C2', supersedes: 'C1', forgotten: false },
    // 人工注入回指环（同 id 重复不会伪造新节点，另建 C1_LOOP 指回 C1 构成 C1 <- C2 <- C3_BACK 环）
    { id: 'C3', ts: '2026-12-20T12:00:00+08:00', summary: '分支 C3', supersedes: 'BASE', forgotten: false },
  ];
  // 构造双向互指环 X <-> Y 挂在 BASE 下
  const mutualCycleRows = [
    { id: 'BASE', ts: '2026-12-20T09:00:00+08:00', summary: '已遗忘基线', forgotten: true },
    { id: 'B1', ts: '2026-12-20T10:00:00+08:00', summary: '分支1起点', supersedes: 'BASE', forgotten: false },
    { id: 'B2', ts: '2026-12-20T10:05:00+08:00', summary: '分支2起点', supersedes: 'BASE', forgotten: false },
    { id: 'CYC-A', ts: '2026-12-20T11:00:00+08:00', summary: '环节点 A', supersedes: 'B1', forgotten: false },
    { id: 'CYC-B', ts: '2026-12-20T11:05:00+08:00', summary: '环节点 B', supersedes: 'CYC-A', forgotten: false },
    // 另一条独立环回指测试：B1 既被 CYC-A 替代，也尝试在 CYC-B 后接回 B1（直接把 B1 改写为 superseding CYC-B 在真图里需要单独行，这里再构造两节点互指）
    { id: 'LOOP-1', ts: '2026-12-20T12:00:00+08:00', summary: '互指 1', supersedes: 'LOOP-2', forgotten: false },
    { id: 'LOOP-2', ts: '2026-12-20T12:01:00+08:00', summary: '互指 2', supersedes: 'LOOP-1', forgotten: false },
    { id: 'LOOP-ALT', ts: '2026-12-20T12:02:00+08:00', summary: '互指分叉口', supersedes: 'LOOP-1', forgotten: false },
  ];

  const cyclicConflicts = detectForkConflictsFromRows([...cyclicRows, ...mutualCycleRows]);
  const loopFork = cyclicConflicts.find((x) => x.baselineId === 'LOOP-1');
  assert.ok(loopFork);
  assert.equal(loopFork.branches.length, 2);
  // LOOP-1 被 LOOP-2 和 LOOP-ALT 替代，而 LOOP-1 又替代 LOOP-2，visited 含 baselineId(LOOP-1) 故 LOOP-2 不会回绕到 LOOP-1
  const loopBranch = loopFork.branches.find((b) => b.directChildId === 'LOOP-2');
  assert.deepEqual(loopBranch.path, ['LOOP-2']);

  // 2. 二次分叉：ROOT -> M1 (下有 SUB_OLD(10:00) 和 SUB_NEW(12:00)) 与 ROOT -> M2
  //    外层 ROOT 分叉的 M1 分支应标 hasSubFork: true 且挑最新时间 SUB_NEW 为主头；缺失基线报（记录缺失）
  const subForkRows = [
    { id: 'M1', ts: '2026-12-21T09:00:00+08:00', summary: '主干 M1', supersedes: 'MISSING-ROOT', forgotten: false },
    { id: 'M2', ts: '2026-12-21T09:30:00+08:00', summary: '主干 M2', supersedes: 'MISSING-ROOT', forgotten: false },
    { id: 'SUB_OLD', ts: '2026-12-21T10:00:00+08:00', summary: '较旧二次分支', supersedes: 'M1', forgotten: false },
    { id: 'SUB_NEW', ts: '2026-12-21T12:00:00+08:00', summary: '最新二次分支', supersedes: 'M1', forgotten: false },
    { id: 'SUB_NEW_TAIL', ts: '2026-12-21T13:00:00+08:00', summary: '最新二次分支继续演进', supersedes: 'SUB_NEW', forgotten: false },
  ];
  const subConflicts = detectForkConflictsFromRows(subForkRows);
  const rootFork = subConflicts.find((x) => x.baselineId === 'MISSING-ROOT');
  assert.ok(rootFork);
  assert.equal(rootFork.baselineSummary, '（记录缺失）');
  assert.equal(rootFork.baselineForgotten, false);
  const m1Branch = rootFork.branches.find((b) => b.directChildId === 'M1');
  assert.equal(m1Branch.hasSubFork, true);
  assert.equal(m1Branch.headId, 'SUB_NEW_TAIL');
  assert.deepEqual(m1Branch.path, ['M1', 'SUB_NEW', 'SUB_NEW_TAIL']);
  assert.equal(m1Branch.depth, 3);
});

test('S2-6 sync.mjs 合并远端分叉提交返回 forkWarnings、CLI 输出简洁中文告警且不阻断同步、隔离 session-privacy.json', (t) => {
  const root = makeTempDir(t, 'agy-s2-sync-fork-');
  const bareDir = path.join(root, 'remote.git');
  const pcDir = path.join(root, 'pc-ledger');
  const laptopDir = path.join(root, 'laptop-ledger');
  const prevEnvDevice = process.env.AGY_MEMORY_DEVICE_ID;
  t.after(() => {
    if (prevEnvDevice === undefined) delete process.env.AGY_MEMORY_DEVICE_ID;
    else process.env.AGY_MEMORY_DEVICE_ID = prevEnvDevice;
  });

  assert.equal(spawnSync('git', ['init', '--bare', bareDir], { encoding: 'utf8' }).status, 0);

  // 1. PC 写入共享基线 D02 并推送远端
  process.env.AGY_MEMORY_DEVICE_ID = 'd-pc-fork';
  initSyncRepo({ dataDir: pcDir, remoteUrl: bareDir, branch: 'main' });
  const baseMem = addMemory(pcDir, { workspace: 'ws-sync', summary: '共享基线 D02' });
  // 本机同时写入 session-privacy.json，确认绝不被提交到 Git
  setSessionPrivacy(pcDir, { conversationId: '548c877f-cfa1-4d14-b748-0adab8392e42', incognito: true });
  const initSync = syncRepo({ dataDir: pcDir, branch: 'main' });
  assert.equal(initSync.ok, true);
  assert.deepEqual(initSync.forkWarnings, []);

  // 2. Laptop 克隆下来
  assert.equal(spawnSync('git', ['clone', bareDir, laptopDir], { encoding: 'utf8' }).status, 0);
  process.env.AGY_MEMORY_DEVICE_ID = 'd-lap-fork';
  initSyncRepo({ dataDir: laptopDir, remoteUrl: bareDir, branch: 'main' });

  // 3. PC 离线沿 D02 -> YAML -> D05 推进并推送
  process.env.AGY_MEMORY_DEVICE_ID = 'd-pc-fork';
  const yamlMem = addMemory(pcDir, {
    workspace: 'ws-sync',
    summary: 'PC 分支：切到 YAML',
    supersedes: baseMem.record.id,
  });
  const d05Mem = addMemory(pcDir, {
    workspace: 'ws-sync',
    summary: 'PC 分支：继续升级到 D05',
    supersedes: yamlMem.record.id,
  });
  const pcPush = syncRepo({ dataDir: pcDir, branch: 'main' });
  assert.equal(pcPush.ok, true);
  assert.deepEqual(pcPush.forkWarnings, []);

  // 4. Laptop 离线沿 D02 -> CSV 推进并同步合并，应成功（ok: true）且返回 forkWarnings
  process.env.AGY_MEMORY_DEVICE_ID = 'd-lap-fork';
  const csvMem = addMemory(laptopDir, {
    workspace: 'ws-sync',
    summary: 'Laptop 分支：改用 CSV',
    supersedes: baseMem.record.id,
  });
  const lapSync = syncRepo({ dataDir: laptopDir, branch: 'main' });
  assert.equal(lapSync.ok, true);
  assert.equal(lapSync.conflict, false);
  assert.equal(lapSync.rebased, true);
  assert.equal(lapSync.pushed, true);
  assert.equal(lapSync.forkWarnings.length, 1);
  assert.equal(lapSync.forkWarnings[0].baselineId, baseMem.record.id);
  const headIds = lapSync.forkWarnings[0].branches.map((b) => b.headId).sort();
  assert.deepEqual(headIds, [csvMem.record.id, d05Mem.record.id].sort());

  // 5. PC 通过 CLI 拉取远端分叉合并，验证退出码 0 且 stdout 输出简洁中文告警
  const cliRun = spawnSync(
    process.execPath,
    [SYNC_SCRIPT, 'sync', '--data-dir', pcDir, '--branch', 'main', '--no-push'],
    {
      encoding: 'utf8',
      timeout: 15000,
      env: { ...process.env, NODE_OPTIONS: '', AGY_MEMORY_DEVICE_ID: 'd-pc-fork' },
    }
  );
  assert.equal(cliRun.status, 0, cliRun.stderr);
  assert.match(cliRun.stdout, /同步完成/);
  assert.match(cliRun.stdout, /检测到 1 处更正链分叉/);
  assert.match(cliRun.stdout, new RegExp(baseMem.record.id));
  assert.match(cliRun.stdout, new RegExp(d05Mem.record.id));
  assert.match(cliRun.stdout, new RegExp(csvMem.record.id));
  assert.match(cliRun.stdout, /memory_audit/);

  // 6. 验证 session-privacy.json 未被 Git 跟踪
  const tracked = spawnSync('git', ['-C', pcDir, 'ls-files'], { encoding: 'utf8' }).stdout;
  assert.doesNotMatch(tracked, /session-privacy\.json/);
  // 且如果某条分叉记忆后续被手动遗忘，再次审计分叉消失
  forgetMemory(pcDir, { id: csvMem.record.id, reason: '裁决保留 PC 分支' });
  assert.deepEqual(detectForkConflicts(pcDir), []);
});

function archiveFixture(t, id = 'demo-session') {
  const home = makeTempDir(t);
  const dir = path.join(home, '.agy-memory');
  const brainDir = path.join(home, 'brain');
  const env = { HOME: home, USERPROFILE: home, AGY_MEMORY_BRAIN_DIR: brainDir, AGY_MEMORY_L3_DIR: dir };
  const transcriptPath = writeFakeTranscript(brainDir, id, []);
  const add = (step, text, fields = {}) => fs.appendFileSync(transcriptPath, JSON.stringify({
    type: 'PLANNER_RESPONSE', step_index: step, created_at: '2026-12-01T10:00:00Z',
    content: text, thinking: text + '-work', ...fields,
  }) + '\n');
  const stop = text => runHook(HOOK_STOP, dir, { conversationId: id, transcriptPath, lastUserInput: text }, env);
  const tool = (name, args) => runMcpCalls(dir, [{
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { conversationId: id, ...args } },
  }], env)[0].result;
  const backfill = dryRun => backfillBrainToL3({ dataDir: dir, brainDir, l3Dir: dir, dryRun });
  const book = name => {
    const root = path.join(dir, name);
    const device = path.join(root, fs.readdirSync(root)[0]);
    return fs.readFileSync(path.join(device, fs.readdirSync(device)[0]), 'utf8');
  };
  return { home, dir, brainDir, id, transcriptPath, add, stop, tool, backfill, book };
}

test('禁归档期间 Stop、直接同步、回填及预览均不读取或补写双册，进程覆盖同样生效', t => {
  const f = archiveFixture(t);
  f.add(0, '隐藏段');
  setSessionPrivacy(f.dir, { conversationId: f.id, incognito: true });
  assert.deepEqual(f.stop('隐藏段'), {});
  const input = { conversationId: f.id, brainDir: f.brainDir, transcriptPath: f.transcriptPath, l3Dir: f.dir };
  const check = () => {
    for (const dryRun of [true, false]) {
      assert.equal(syncTranscriptToL3(f.dir, { ...input, dryRun }).skipped, true);
      const result = f.backfill(dryRun);
      assert.deepEqual([result.scanned, result.processed, result.journalAdded, result.worksAdded], [0, 0, 0, 0]);
    }
    for (const name of ['journal', 'works', 'l3-cursors.json']) assert.equal(fs.existsSync(path.join(f.dir, name)), false);
  };
  check();
  const other = archiveFixture(t, 'other');
  other.add(0, '普通日志');
  const previous = process.env.AGY_MEMORY_INCOGNITO;
  try {
    process.env.AGY_MEMORY_INCOGNITO = '1';
    assert.equal(syncTranscriptToL3(other.dir, { conversationId: other.id,
      brainDir: other.brainDir, transcriptPath: other.transcriptPath, l3Dir: other.dir }).skipped, true);
    assert.equal(other.backfill(false).scanned, 0);
    assert.equal(fs.existsSync(other.dir), false);
  } finally {
    if (previous === undefined) delete process.env.AGY_MEMORY_INCOGNITO;
    else process.env.AGY_MEMORY_INCOGNITO = previous;
  }
  assert.equal(other.backfill(false).processed, 1);
});

test('MCP clear、面板解除、set 关闭及仅恢复归档均快进现有游标，Stop 与回填只收后续', t => {
  const cases = [
    ['memory_privacy', { action: 'clear' }],
    ['memory_ui_privacy_clear', {}],
    ['memory_privacy', { action: 'set', incognito: false }],
    ['memory_privacy', { action: 'set', skipArchive: false }],
  ];
  for (const [i, [name, args]] of cases.entries()) {
    const f = archiveFixture(t);
    if (i > 0) {
      f.add(0, '公开前段');
      f.stop('公开前段');
    }
    setSessionPrivacy(f.dir, { conversationId: f.id, incognito: true });
    f.add(i === 0 ? null : '8', '静默段');
    f.stop('静默段');
    f.add(i === 0 ? '' : 12, '解除前最后一行');
    const unlocked = f.tool(name, args);
    assert.ok(!unlocked.isError, unlocked.content[0].text);
    const cursor = readL3Cursors(f.dir).conversations[f.id];
    assert.equal(cursor.lastStepIndex, i === 0 ? 1 : 12);
    assert.deepEqual(Object.keys(cursor).sort(), ['lastStepIndex', 'updatedAt']);
    assert.equal(getSessionPrivacy(f.dir, f.id).skipInject, i === 3);
    assert.equal(f.backfill(true).processed, 0);
    f.add(i === 0 ? null : 13, '公开后段');
    if (i % 2) assert.equal(f.backfill(false).processed, 1);
    f.stop('公开后段');
    assert.equal(f.backfill(false).processed, 0);
    for (const name of ['journal', 'works']) {
      const data = f.book(name);
      assert.doesNotMatch(data, /静默段|解除前最后一行/);
      assert.equal(data.trim().split('\n').length, i === 0 ? 1 : 2);
      assert.match(data, /公开后段/);
      if (i) assert.match(data, /公开前段/);
    }
    assert.doesNotMatch(fs.readFileSync(path.join(f.dir, 'sessions.jsonl'), 'utf8'), /静默段/);
  }
});

test('仅禁注入不吞普通待归档内容，恢复归档保留此前的 pendingFull', t => {
  const f = archiveFixture(t);
  f.add(0, '短稿', { truncated_fields: ['content', 'thinking'] });
  setSessionPrivacy(f.dir, { conversationId: f.id, skipInject: true });
  clearSessionPrivacy(f.dir, f.id, { brainDir: f.brainDir });
  assert.equal(f.backfill(false).processed, 1);
  setSessionPrivacy(f.dir, { conversationId: f.id, skipArchive: true });
  f.add(1, '静默段');
  clearSessionPrivacy(f.dir, f.id, { brainDir: f.brainDir });
  const cursor = readL3Cursors(f.dir).conversations[f.id];
  assert.equal(cursor.lastStepIndex, 1);
  assert.equal(cursor.pendingFull[0].stepIndex, 0);
  fs.writeFileSync(path.join(path.dirname(f.transcriptPath), 'transcript_full.jsonl'),
    JSON.stringify({ step_index: 0, content: '后来补全', thinking: '后来补全' }) + '\n');
  assert.equal(f.backfill(false).processed, 1);
  assert.match(f.book('journal'), /后来补全/);
  assert.doesNotMatch(f.book('works'), /静默段/);
});

test('借机旧会话与未知边界在 Stop 索引前拦截，兼容两种锁名，明确新会话可以归档', t => {
  const f = archiveFixture(t);
  ensureStore(f.dir);
  f.add(0, '借机记录');
  const marker = path.join(f.dir, '.guest-mode.json');
  const blocked = () => {
    assert.deepEqual(f.stop('宿主末句'), {});
    assert.equal(fs.readFileSync(path.join(f.dir, 'sessions.jsonl'), 'utf8'), '');
    assert.equal(f.backfill(false).processed, 0);
    assert.equal(fs.existsSync(path.join(f.dir, 'journal')), false);
  };
  for (const name of ['.agy-pocket-guest.lock', '.agy-pocket/.guest-lock.json']) {
    const lock = path.join(f.home, name);
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, '{}');
    blocked();
    fs.unlinkSync(lock);
  }
  fs.writeFileSync(marker, '{}');
  blocked();
  fs.writeFileSync(marker, JSON.stringify({ hostConversationIds: [f.id] }));
  blocked();
  fs.writeFileSync(marker, JSON.stringify({ hostConversationIds: ['host'] }));
  f.stop('访客末句');
  assert.match(fs.readFileSync(path.join(f.dir, 'sessions.jsonl'), 'utf8'), /访客末句/);
  assert.match(f.book('journal'), /借机记录/);
});

test('快进游标失败时保留禁归档和原始游标文件，可修复后重试', t => {
  const f = archiveFixture(t);
  f.add(2, '禁止补录');
  setSessionPrivacy(f.dir, { conversationId: f.id, skipArchive: true });
  const file = path.join(f.dir, 'l3-cursors.json');
  fs.writeFileSync(file, '{incomplete');
  const clear = () => f.tool('memory_privacy', { action: 'clear' });
  const failed = clear();
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /游标.*保留无痕/);
  assert.equal(getSessionPrivacy(f.dir, f.id).skipArchive, true);
  assert.equal(fs.readFileSync(file, 'utf8'), '{incomplete');
  fs.writeFileSync(file, JSON.stringify({ conversations: { other: { lastStepIndex: 7 } } }));
  assert.ok(!clear().isError);
  const { conversations } = readL3Cursors(f.dir);
  assert.equal(conversations.other.lastStepIndex, 7);
  assert.equal(conversations[f.id].lastStepIndex, 2);
  assert.equal(f.backfill(false).processed, 0);
});
