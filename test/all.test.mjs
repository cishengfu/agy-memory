import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  addMemory,
  ensureStore,
  forgetMemory,
  getActiveMemories,
  getDeviceId,
  hasExistingUserData,
  parseProjects,
  readAllMemoriesWithStats,
  readPreferences,
  readProjects,
  readSessions,
  readState,
  sanitizeUserSnippet,
  updateConvGuard,
  upsertPreference,
  upsertProject,
  upsertSession,
  writeState,
} from '../lib/store.mjs';
import {
  buildCompactReinjectContext,
  buildSessionStartContext,
  formatPreferenceRoadmapLines,
  formatProjectRoadmapLines,
  formatTopicRoadmapLines,
} from '../lib/inject.mjs';
import { recallMemories } from '../lib/recall.mjs';
import { evaluatePreInvocation, readTranscriptTailCompactMarker } from '../lib/compact.mjs';
import { auditMemories } from '../lib/audit.mjs';
import { buildDashboardSnapshot } from '../lib/dashboard.mjs';
import { clipBlockSafe, clipSafe, slugifyTopicName } from '../lib/text.mjs';
import { extractWikiLinks, listTopics, readTopic, writeTopic } from '../lib/topics.mjs';
import {
  decideCloudPolicy,
  parseWindowsSystemProxy,
  syncBackupToRclone,
} from '../lib/cloud.mjs';
import { installPlugin } from '../scripts/install.mjs';
import { getSyncStatus, initSyncRepo, syncRepo } from '../scripts/sync.mjs';
import { backupLedger, buildScheduleHint, listBackups, restoreLedger } from '../scripts/backup.mjs';
import { runAutoBackup } from '../scripts/auto-backup.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix = 'agy-memory-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('store: ensureStore 幂等不覆盖已有数据', () => {
  const dir = makeTempDir();
  try {
    ensureStore(dir);
    const prefPath = path.join(dir, 'preferences.md');
    fs.writeFileSync(prefPath, '# 偏好\n\n- 先给结论再展开\n', 'utf8');
    ensureStore(dir);
    assert.match(fs.readFileSync(prefPath, 'utf8'), /先给结论再展开/);
    assert.equal(fs.existsSync(path.join(dir, 'projects.md')), true);
    assert.equal(fs.existsSync(path.join(dir, 'memories.jsonl')), true);
    assert.equal(fs.existsSync(path.join(dir, 'sessions.jsonl')), true);
    const gitignoreText = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
    assert.match(gitignoreText, /\.agy-memory\.lock\//);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: addMemory + supersedes 替代隐藏 + forgetMemory 精确遗忘/防误伤/恢复', () => {
  const dir = makeTempDir();
  try {
    const r1 = addMemory(dir, {
      workspace: 'project-alpha',
      category: 'lesson',
      summary: '旧方案：用 PreInvocation 每轮注入全部历史',
      tags: ['hook', 'inject'],
    });
    const r2 = addMemory(dir, {
      workspace: 'my-workspace',
      category: 'decision',
      summary: '新方案：改用 SessionStart 一次注入 + MCP 按需召回',
      tags: ['hook', 'inject'],
      supersedes: r1.record.id,
    });

    const activeAfterSupersede = getActiveMemories(dir);
    assert.equal(activeAfterSupersede.length, 1);
    assert.equal(activeAfterSupersede[0].id, r2.record.id);

    // 再新增两条包含相同关键词的记录测试防误伤
    const r3 = addMemory(dir, {
      workspace: 'alpha',
      summary: '缓存键必须包含工作区前缀',
      tags: ['cache'],
    });
    const r4 = addMemory(dir, {
      workspace: 'beta',
      summary: '缓存过期时间设为 5 分钟',
      tags: ['cache'],
    });

    const ambig = forgetMemory(dir, { query: '缓存' });
    assert.equal(ambig.ok, false);
    assert.equal(ambig.ambiguous, true);
    assert.equal(ambig.candidates.length, 2);

    // 精确 ID 前缀遗忘 + undo 恢复
    const forgot = forgetMemory(dir, { id: r3.record.id.slice(0, 18), reason: '不再使用' });
    assert.equal(forgot.ok, true);
    assert.equal(forgot.record.forgotten, true);
    assert.equal(
      getActiveMemories(dir).some((m) => m.id === r3.record.id),
      false
    );
    assert.equal(
      getActiveMemories(dir).some((m) => m.id === r4.record.id),
      true
    );

    const restored = forgetMemory(dir, { id: r3.record.id, undo: true });
    assert.equal(restored.ok, true);
    assert.equal(restored.record.forgotten, false);
    assert.equal(
      getActiveMemories(dir).some((m) => m.id === r3.record.id),
      true
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: upsertProject 按工作区原地更新，upsertPreference 去重，upsertSession 裁剪 100 条', () => {
  const dir = makeTempDir();
  try {
    upsertPreference(dir, { summary: '中文沟通、代码标识符保留原文', detail: '先给结论' });
    upsertPreference(dir, { summary: '中文沟通、代码标识符保留原文', detail: '先给结论再展开' });
    const prefText = readPreferences(dir);
    const matches = prefText.match(/中文沟通、代码标识符保留原文/g) || [];
    assert.equal(matches.length, 1);
    assert.match(prefText, /先给结论再展开/);

    upsertProject(dir, {
      workspace: 'project-alpha',
      workspacePath: 'C:\\repo\\project-alpha',
      summary: 'Phase 2 进行中',
      detail: '防串会话已修复',
    });
    upsertProject(dir, {
      workspace: 'project-alpha',
      workspacePath: 'C:\\repo\\project-alpha',
      summary: 'Phase 2 已进入收口',
      detail: '全部单测全绿',
    });
    const projText = readProjects(dir);
    assert.equal((projText.match(/## \[project-alpha\]/g) || []).length, 1);
    assert.match(projText, /全部单测全绿/);
    assert.doesNotMatch(projText, /Phase 2 进行中/);

    // 测试 session 更新计数与 100 条裁剪
    upsertSession(dir, {
      conversationId: 'conv-keep-1',
      workspace: 'my-workspace',
      lastUserInput: '<USER_REQUEST>\n  第一轮问题  \n</USER_REQUEST>',
    });
    upsertSession(dir, {
      conversationId: 'conv-keep-1',
      workspace: 'my-workspace',
      lastUserInput: '<USER_REQUEST>\n第二轮问题\n</USER_REQUEST>',
    });
    let sessions = readSessions(dir);
    assert.equal(sessions[0].turns, 2);
    assert.equal(sessions[0].lastUserInput, '第二轮问题');

    for (let i = 0; i < 105; i++) {
      upsertSession(dir, {
        conversationId: `conv-batch-${i}`,
        workspace: 'batch',
        lastUserInput: `消息 ${i}`,
      });
    }
    sessions = readSessions(dir);
    assert.equal(sessions.length, 100);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inject: 空账本返回空串，有内容带防串台红线且严格受 maxChars 预算控制', () => {
  const dir = makeTempDir();
  try {
    ensureStore(dir);
    const emptyOut = buildSessionStartContext(dir, {
      conversationId: 'c1',
      workspacePaths: ['c:/work/my-workspace'],
    });
    assert.equal(emptyOut, '');

    upsertPreference(dir, { summary: '中文简洁回复' });
    upsertProject(dir, { workspace: 'project-alpha', summary: '示例项目主线' });
    addMemory(dir, {
      workspace: 'project-alpha',
      category: 'lesson',
      summary: '局部遮蔽变量会导致跨区过滤失效',
    });
    upsertSession(dir, {
      conversationId: 'self-conv',
      workspace: 'my-workspace',
      lastUserInput: '当前对话不应注入自己',
    });
    upsertSession(dir, {
      conversationId: 'other-conv',
      workspace: 'project-alpha',
      lastUserInput: '上次聊完 legacy-doc 迁移去向',
    });

    const ctx = buildSessionStartContext(dir, {
      conversationId: 'self-conv',
      workspacePaths: ['c:/work/my-workspace'],
      maxChars: 1200,
    });

    assert.ok(ctx.length > 0 && ctx.length <= 1200);
    assert.match(ctx, /当前工作区：my-workspace/);
    assert.match(ctx, /其他工作区:project-alpha/);
    assert.match(ctx, /切勿当作当前工作区的代码事实/);
    assert.doesNotMatch(ctx, /当前对话不应注入自己/);
    assert.match(ctx, /上次聊完 legacy-doc 迁移去向/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('recall: 关键词检索、工作区过滤、隐藏已遗忘条目及抽取 transcript.jsonl 原话', () => {
  const dir = makeTempDir();
  const brainDir = makeTempDir('agy-brain-test-');
  try {
    addMemory(dir, {
      workspace: 'project-alpha',
      category: 'decision',
      summary: '记忆库只用纯文本 Markdown 和 JSONL',
      tags: ['存储', 'json'],
    });
    const toForget = addMemory(dir, {
      workspace: 'project-alpha',
      category: 'note',
      summary: '临时测试向量库方案',
      tags: ['存储'],
    });
    forgetMemory(dir, { id: toForget.record.id });

    const normalRes = recallMemories(dir, { query: '纯文本', workspace: 'project-alpha' });
    assert.match(normalRes, /纯文本 Markdown/);
    assert.doesNotMatch(normalRes, /临时测试向量库方案/);

    const withForgotten = recallMemories(dir, {
      query: '向量库',
      includeForgotten: true,
    });
    assert.match(withForgotten, /临时测试向量库方案/);
    assert.match(withForgotten, /已遗忘/);

    // 模拟 transcript.jsonl
    const convId = 'conv-abc-123';
    const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const transcriptFile = path.join(logsDir, 'transcript.jsonl');
    const lines = [
      JSON.stringify({
        type: 'USER_INPUT',
        created_at: '2026-11-27T09:20:00Z',
        content: '<USER_REQUEST>\n我们第一版做 4 件套吧\n</USER_REQUEST>',
      }),
      JSON.stringify({
        type: 'GENERIC',
        content: 'X'.repeat(5000),
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-27T09:21:00Z',
        content: '好的，第一版就做三份账本、SessionStart、Stop 和 3 工具 MCP。',
      }),
    ].join('\n');
    fs.writeFileSync(transcriptFile, lines, 'utf8');

    const transcriptRes = recallMemories(dir, {
      conversationId: 'conv-abc',
      brainDir,
    });
    assert.match(transcriptRes, /我们第一版做 4 件套吧/);
    assert.match(transcriptRes, /三份账本、SessionStart、Stop 和 3 工具 MCP/);
    assert.doesNotMatch(transcriptRes, /XXXXXXXXXX/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});

test('hooks 子进程端到端: Stop 与 SessionStart 输出合法 JSON 且非法输入兜底返回 {}', () => {
  const dir = makeTempDir();
  try {
    const env = { ...process.env, AGY_MEMORY_HOME: dir };

    // 1. Stop Hook 写入会话索引
    const stopRes = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'hook-stop.mjs')], {
      input: JSON.stringify({
        conversationId: 'hook-conv-1',
        workspacePaths: ['c:\\work\\my-workspace'],
        transcriptPath: 'c:\\fake\\transcript.jsonl',
        lastUserInput: '<USER_REQUEST>\n测试 Stop Hook\n</USER_REQUEST>',
      }),
      env,
      encoding: 'utf8',
    });
    assert.equal(stopRes.status, 0);
    assert.deepEqual(JSON.parse(stopRes.stdout), {});

    // 2. SessionStart Hook 注入上一步刚记下的会话
    const startRes = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts', 'hook-session-start.mjs')],
      {
        input: JSON.stringify({
          conversationId: 'hook-conv-2',
          workspacePaths: ['c:\\work\\other-project'],
        }),
        env,
        encoding: 'utf8',
      }
    );
    assert.equal(startRes.status, 0);
    const parsedStart = JSON.parse(startRes.stdout);
    assert.ok(Array.isArray(parsedStart.injectSteps));
    const sysMsg = parsedStart.injectSteps[0]?.systemMessage?.systemMessage;
    assert.match(sysMsg, /测试 Stop Hook/);
    assert.match(sysMsg, /当前工作区：other-project/);

    // 3. 非法 stdin 兜底（有账本时优雅降级继续输出合法 JSON；空账本且已过首次引导时输出 {}）
    const badRes = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts', 'hook-session-start.mjs')],
      {
        input: '{broken json',
        env,
        encoding: 'utf8',
      }
    );
    assert.equal(badRes.status, 0);
    assert.ok(Array.isArray(JSON.parse(badRes.stdout).injectSteps));

    // 4. 全新空账本首次运行 SessionStart：触发一次首次启用引导并更新 state.json；第二次运行不再触发
    const emptyDir = makeTempDir('agy-empty-hook-');
    try {
      const firstRun = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, 'scripts', 'hook-session-start.mjs')],
        {
          input: JSON.stringify({ conversationId: 'new-1', workspacePaths: ['c:\\work\\demo'] }),
          env: { ...process.env, AGY_MEMORY_HOME: emptyDir },
          encoding: 'utf8',
        }
      );
      assert.equal(firstRun.status, 0);
      const firstJson = JSON.parse(firstRun.stdout);
      assert.match(
        firstJson.injectSteps[0]?.systemMessage?.systemMessage,
        /首次启用引导.*~\/\.agy-memory\//s
      );
      assert.equal(readState(emptyDir).onboardingShown, true);

      const secondRun = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, 'scripts', 'hook-session-start.mjs')],
        {
          input: '{broken json',
          env: { ...process.env, AGY_MEMORY_HOME: emptyDir },
          encoding: 'utf8',
        }
      );
      assert.equal(secondRun.status, 0);
      assert.deepEqual(JSON.parse(secondRun.stdout), {});
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: 老用户已有数据但无 state.json 时 ensureStore 自动标记 onboardingShown=true 防误打扰', () => {
  const dir = makeTempDir('agy-upgrade-test-');
  try {
    fs.writeFileSync(path.join(dir, 'preferences.md'), '# 偏好\n\n- 老用户偏好\n', 'utf8');
    ensureStore(dir);
    assert.equal(readState(dir).onboardingShown, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mcp-server 子进程端到端: initialize -> tools/list -> remember/recall/forget 全流程', async () => {
  const dir = makeTempDir();
  try {
    const child = spawn(process.execPath, [path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, AGY_MEMORY_HOME: dir },
    });

    const responses = [];
    let buffer = '';
    const waiters = new Map();

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        responses.push(msg);
        const w = waiters.get(msg.id);
        if (w) {
          waiters.delete(msg.id);
          w(msg);
        }
      }
    });

    const rpc = (id, method, params = {}) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`RPC ${method} 超时`)), 4000);
        waiters.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

    const init = await rpc(1, 'initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.serverInfo.name, 'agy-memory');

    // notification 不应回包
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const list = await rpc(2, 'tools/list');
    assert.deepEqual(
      list.result.tools.map((t) => t.name),
      [
        'memory_remember',
        'memory_recall',
        'memory_forget',
        'memory_audit',
        'memory_topic',
        'memory_dashboard',
        'memory_ui_snapshot',
        'memory_ui_forget',
        'memory_ui_audit',
        'memory_ui_topic_detail',
      ]
    );

    const remPref = await rpc(3, 'tools/call', {
      name: 'memory_remember',
      arguments: { kind: 'preference', summary: '始终使用简体中文' },
    });
    assert.match(remPref.result.content[0].text, /长期偏好/);

    const remProj = await rpc(4, 'tools/call', {
      name: 'memory_remember',
      arguments: { kind: 'project', workspace: 'my-workspace', summary: 'V1 已完成单测' },
    });
    assert.match(remProj.result.content[0].text, /项目地图 \[my-workspace\]/);

    const remMem = await rpc(5, 'tools/call', {
      name: 'memory_remember',
      arguments: {
        kind: 'memory',
        workspace: 'my-workspace',
        category: 'decision',
        summary: '工具数量固定为 3 个以节省 schema token',
      },
    });
    const memText = remMem.result.content[0].text;
    assert.match(memText, /mem-\d{8}-[0-9a-f]{6}/);
    const idMatch = memText.match(/mem-\d{8}-[0-9a-f]{6}/);

    const rec = await rpc(6, 'tools/call', {
      name: 'memory_recall',
      arguments: { query: 'schema' },
    });
    assert.match(rec.result.content[0].text, /工具数量固定为 3 个/);

    const fgt = await rpc(7, 'tools/call', {
      name: 'memory_forget',
      arguments: { id: idMatch[0], reason: '测试遗忘' },
    });
    assert.match(fgt.result.content[0].text, /别再提/);

    const recHidden = await rpc(8, 'tools/call', {
      name: 'memory_recall',
      arguments: { query: 'schema' },
    });
    assert.doesNotMatch(recHidden.result.content[0].text, /工具数量固定为 3 个/);

    const undoFgt = await rpc(9, 'tools/call', {
      name: 'memory_forget',
      arguments: { id: idMatch[0], undo: true },
    });
    assert.match(undoFgt.result.content[0].text, /已恢复记忆/);

    const auditCall = await rpc(10, 'tools/call', {
      name: 'memory_audit',
      arguments: {},
    });
    assert.match(auditCall.result.content[0].text, /AGY-Memory 零 LLM 清醒梦体检/);
    assert.match(auditCall.result.content[0].text, /账本总览/);

    const topicWrite = await rpc(11, 'tools/call', {
      name: 'memory_topic',
      arguments: {
        action: 'write',
        name: 'Windows 打包避坑',
        aliases: ['Win打包'],
        workspaces: ['my-workspace'],
        pin: true,
        content: '路径避免空格，与 [[签名规范]] 配合使用（来源:[my-workspace]）。',
      },
    });
    assert.match(topicWrite.result.content[0].text, /Windows 打包避坑/);

    const topicList = await rpc(12, 'tools/call', {
      name: 'memory_topic',
      arguments: { action: 'list' },
    });
    assert.match(topicList.result.content[0].text, /\[\[Windows 打包避坑\]\]/);

    const topicRead = await rpc(13, 'tools/call', {
      name: 'memory_topic',
      arguments: { action: 'read', name: 'Win打包' },
    });
    assert.match(topicRead.result.content[0].text, /路径避免空格/);
    assert.match(topicRead.result.content[0].text, /\[\[签名规范\]\]/);

    child.stdin.end();
    await new Promise((resolve) => child.on('exit', resolve));
    assert.equal(responses.length, 13);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('install.mjs 端到端: 生成完整插件包且二次安装不覆盖用户已有账本', () => {
  const root = makeTempDir('agy-install-test-');
  const targetDir = path.join(root, 'plugins', 'agy-memory');
  const dataDir = path.join(root, 'data');
  try {
    const res1 = installPlugin({ targetDir, dataDir });
    assert.equal(fs.existsSync(path.join(res1.targetDir, 'plugin.json')), true);
    assert.equal(fs.existsSync(path.join(res1.targetDir, 'rules', 'AGENTS.md')), true);
    assert.equal(fs.existsSync(path.join(res1.targetDir, 'hooks.json')), true);
    assert.equal(fs.existsSync(path.join(res1.targetDir, 'mcp_config.json')), true);
    assert.equal(
      fs.existsSync(path.join(res1.targetDir, 'scripts', 'hook-pre-invocation.mjs')),
      true
    );
    assert.equal(fs.existsSync(path.join(res1.targetDir, 'scripts', 'sync.mjs')), true);
    assert.equal(fs.existsSync(path.join(res1.targetDir, 'scripts', 'backup.mjs')), true);
    assert.equal(fs.existsSync(path.join(res1.targetDir, 'scripts', 'auto-backup.mjs')), true);

    const mcpCfg = JSON.parse(fs.readFileSync(path.join(res1.targetDir, 'mcp_config.json'), 'utf8'));
    assert.equal(mcpCfg.mcpServers['agy-memory'].env.AGY_MEMORY_HOME, dataDir);
    assert.equal(mcpCfg.mcpServers['agy-memory'].tools.memory_recall.eager, true);
    assert.equal(mcpCfg.mcpServers['agy-memory'].tools.memory_audit.eager, true);
    assert.equal(mcpCfg.mcpServers['agy-memory'].tools.memory_topic.eager, true);
    assert.equal(mcpCfg.mcpServers['agy-memory'].tools.memory_dashboard.eager, true);
    assert.equal(fs.existsSync(path.join(res1.targetDir, 'ui', 'dashboard.html')), true);

    const hooksCfg = JSON.parse(fs.readFileSync(path.join(res1.targetDir, 'hooks.json'), 'utf8'));
    assert.ok(Array.isArray(hooksCfg['agy-memory'].PreInvocation));
    assert.match(hooksCfg['agy-memory'].PreInvocation[0].command, /hook-pre-invocation\.mjs/);

    // 写入用户数据后再次安装
    upsertPreference(dataDir, { summary: '保留我的个性化偏好' });
    addMemory(dataDir, { workspace: 'demo', summary: '保留我的历史记忆' });

    installPlugin({ targetDir, dataDir });
    assert.match(readPreferences(dataDir), /保留我的个性化偏好/);
    assert.equal(getActiveMemories(dataDir).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('inject V2: 极薄路标投影让 6 个长细节项目零截断且当前工作区置顶，同时 recall 保留完整细节', () => {
  const dir = makeTempDir('agy-roadmap-test-');
  try {
    ensureStore(dir);
    const longDetail = '这是一个非常详尽的踩坑细节说明，包含架构路径、版本哈希和回滚方案。'.repeat(6);
    for (let i = 1; i <= 6; i++) {
      upsertProject(dir, {
        workspace: `ws-${i}`,
        workspacePath: `C:\\work\\ws-${i}`,
        summary: `项目 ws-${i} 核心状态简报`,
        detail: `${longDetail} 专属标记-${i}`,
      });
    }

    const parsed = parseProjects(readProjects(dir));
    assert.equal(parsed.length, 6);

    const roadmap = formatProjectRoadmapLines(readProjects(dir), 'ws-3');
    const roadmapLines = roadmap.split('\n');
    assert.match(roadmapLines[0], /^-\s+\[本区:ws-3\]/);

    const ctx = buildSessionStartContext(dir, {
      conversationId: 'conv-roadmap',
      workspacePaths: ['C:\\work\\ws-3'],
    });
    assert.doesNotMatch(ctx, /\.\.\.（已截断）/);
    assert.doesNotMatch(ctx, /关键经验\/坑/);
    for (let i = 1; i <= 6; i++) {
      assert.match(ctx, new RegExp(`ws-${i}`));
    }

    const recalled = recallMemories(dir, { query: '专属标记-5', workspace: 'ws-5' });
    assert.match(recalled, /专属标记-5/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('compact & PreInvocation: 常规轮次零注入，命中 /compact、步数回落与尾部压缩事件各重注一次且防重复', () => {
  const dir = makeTempDir('agy-compact-test-');
  const transcriptDir = makeTempDir('agy-compact-transcript-');
  try {
    ensureStore(dir);
    upsertPreference(dir, { summary: '中文简洁回复' });
    upsertProject(dir, { workspace: 'demo-app', summary: 'V2 开发中' });
    addMemory(dir, { workspace: 'demo-app', summary: 'PreInvocation 平时不注入以保护 KV-Cache' });

    const transcriptFile = path.join(transcriptDir, 'transcript.jsonl');
    fs.writeFileSync(
      transcriptFile,
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>开始开发</USER_REQUEST>' }) + '\n',
      'utf8'
    );

    const runHook = (payload) =>
      spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'hook-pre-invocation.mjs')], {
        input: typeof payload === 'string' ? payload : JSON.stringify(payload),
        env: { ...process.env, AGY_MEMORY_HOME: dir },
        encoding: 'utf8',
      });

    // 1. 首轮与常规轮次返回 {}
    const r1 = runHook({
      conversationId: 'conv-c1',
      invocationNum: 1,
      initialNumSteps: 10,
      lastUserInput: '<USER_REQUEST>你好</USER_REQUEST>',
      transcriptPath: transcriptFile,
      workspacePaths: ['C:\\work\\demo-app'],
    });
    assert.equal(r1.status, 0);
    assert.deepEqual(JSON.parse(r1.stdout), {});

    const r2 = runHook({
      conversationId: 'conv-c1',
      invocationNum: 2,
      initialNumSteps: 16,
      lastUserInput: '<USER_REQUEST>继续写代码</USER_REQUEST>',
      transcriptPath: transcriptFile,
      workspacePaths: ['C:\\work\\demo-app'],
    });
    assert.deepEqual(JSON.parse(r2.stdout), {});

    // 2. 显式 /compact 触发一次重注且 <= 1800 字符；同轮再次调用不再重复注入
    const rCompact1 = runHook({
      conversationId: 'conv-c1',
      invocationNum: 3,
      initialNumSteps: 18,
      lastUserInput: '<USER_REQUEST>/compact 保留核心记忆</USER_REQUEST>',
      transcriptPath: transcriptFile,
      workspacePaths: ['C:\\work\\demo-app'],
    });
    const parsedCompact1 = JSON.parse(rCompact1.stdout);
    const reinjectMsg = parsedCompact1.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(reinjectMsg, /AGY-Memory 压缩后记忆重注/);
    assert.ok(reinjectMsg.length > 0 && reinjectMsg.length <= 1800);

    const rCompactDup = runHook({
      conversationId: 'conv-c1',
      invocationNum: 4,
      initialNumSteps: 19,
      lastUserInput: '<USER_REQUEST>/compact 保留核心记忆</USER_REQUEST>',
      transcriptPath: transcriptFile,
      workspacePaths: ['C:\\work\\demo-app'],
    });
    assert.deepEqual(JSON.parse(rCompactDup.stdout), {});

    // 新非 /compact 输入后复位标记，且步数骤降时再次触发一次重注
    const rAfterNormal = runHook({
      conversationId: 'conv-c1',
      invocationNum: 5,
      initialNumSteps: 22,
      lastUserInput: '<USER_REQUEST>下一步是什么</USER_REQUEST>',
      transcriptPath: transcriptFile,
      workspacePaths: ['C:\\work\\demo-app'],
    });
    assert.deepEqual(JSON.parse(rAfterNormal.stdout), {});

    const rDrop = runHook({
      conversationId: 'conv-c1',
      invocationNum: 6,
      initialNumSteps: 4,
      lastUserInput: '<USER_REQUEST>继续</USER_REQUEST>',
      transcriptPath: transcriptFile,
      workspacePaths: ['C:\\work\\demo-app'],
    });
    const parsedDrop = JSON.parse(rDrop.stdout);
    assert.match(parsedDrop.injectSteps?.[0]?.systemMessage?.systemMessage || '', /压缩后记忆重注/);

    // 3. transcript.jsonl 尾部出现压缩事件，仅触发一次
    fs.appendFileSync(
      transcriptFile,
      JSON.stringify({
        step_index: 99,
        type: 'SYSTEM_MESSAGE',
        content: 'The conversation has been compacted into a summary.',
      }) + '\n',
      'utf8'
    );
    assert.equal(readTranscriptTailCompactMarker(transcriptFile), 'step:99');

    const rMarker1 = evaluatePreInvocation(dir, {
      conversationId: 'conv-c1',
      invocationNum: 7,
      initialNumSteps: 8,
      lastUserInput: '继续',
      transcriptPath: transcriptFile,
      workspacePaths: ['C:\\work\\demo-app'],
    });
    assert.equal(rMarker1.shouldReinject, true);
    assert.equal(rMarker1.reason, 'transcript-marker');

    const rMarker2 = evaluatePreInvocation(dir, {
      conversationId: 'conv-c1',
      invocationNum: 8,
      initialNumSteps: 9,
      lastUserInput: '再继续',
      transcriptPath: transcriptFile,
      workspacePaths: ['C:\\work\\demo-app'],
    });
    assert.equal(rMarker2.shouldReinject, false);

    // 4. 非法 JSON stdin 优雅兜底 {}
    const rBad = runHook('{bad-json');
    assert.equal(rBad.status, 0);
    assert.deepEqual(JSON.parse(rBad.stdout), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(transcriptDir, { recursive: true, force: true });
  }
});

test('audit: 零 LLM 确定性体检能检出坏行、陈旧项目、重复候选及异常 supersedes 链且严格只读', () => {
  const dir = makeTempDir('agy-audit-test-');
  try {
    ensureStore(dir);

    // 构造一个超期 45 天的项目与一个活跃项目
    fs.writeFileSync(
      path.join(dir, 'projects.md'),
      [
        '# 跨工作区项目地图',
        '',
        '## [old-proj]',
        '- **现状**：历史项目已收尾',
        '- **更新时间**：2026-10-01 10:00',
        '',
        '## [fresh-proj]',
        '- **现状**：活跃推进中',
        '- **更新时间**：2026-11-27 12:00',
        '',
      ].join('\n'),
      'utf8'
    );

    // 构造 3 层 supersedes 链 (m1 <- m2 <- m3)、分叉 (m1 <- m2b)、高相似重复对 (dup1/dup2) 以及悬空+坏行
    const m1 = addMemory(dir, { workspace: 'fresh-proj', summary: '第一版配置方案' });
    const m2 = addMemory(dir, {
      workspace: 'fresh-proj',
      summary: '第二版配置方案',
      supersedes: m1.record.id,
    });
    const m3 = addMemory(dir, {
      workspace: 'fresh-proj',
      summary: '第三版配置方案',
      supersedes: m2.record.id,
    });
    // 分叉：m2b 也替代 m1
    addMemory(dir, {
      workspace: 'fresh-proj',
      summary: '另一条分支替代第一版',
      supersedes: m1.record.id,
    });
    // 高相似重复
    addMemory(dir, {
      workspace: 'fresh-proj',
      summary: 'Windows 打包路径不能包含空格否则命令失败',
      tags: ['windows', 'pack'],
    });
    addMemory(dir, {
      workspace: 'fresh-proj',
      summary: 'Windows 打包路径不要包含空格否则命令容易失败',
      tags: ['windows', 'pack'],
    });

    const memPath = path.join(dir, 'memories.jsonl');
    fs.appendFileSync(
      memPath,
      JSON.stringify({
        id: 'mem-20261128-dead01',
        ts: '2026-11-28T00:00:00+08:00',
        workspace: 'fresh-proj',
        category: 'note',
        summary: '指向不存在旧条目的悬空测试',
        supersedes: 'mem-19990101-missing',
        forgotten: false,
      }) + '\n{broken-jsonl-line\n',
      'utf8'
    );

    const beforeMemRaw = fs.readFileSync(memPath, 'utf8');
    const beforeProjRaw = fs.readFileSync(path.join(dir, 'projects.md'), 'utf8');

    const report = auditMemories(dir, {
      staleDays: 30,
      maxChainLength: 3,
      now: '2026-11-28T01:00:00+08:00',
    });

    assert.equal(report.summary.badLines, 1);
    assert.equal(report.summary.staleCount, 1);
    assert.ok(report.summary.duplicateCount >= 1);
    assert.equal(report.summary.danglingCount, 1);
    assert.equal(report.summary.forkCount, 1);
    assert.equal(report.summary.longChainCount, 1);

    assert.match(report.markdown, /\[old-proj\]/);
    assert.match(report.markdown, /悬空引用/);
    assert.match(report.markdown, /分叉冲突/);
    assert.match(report.markdown, new RegExp(m3.record.id));
    assert.match(report.markdown, /损坏行告警/);

    // 严格只读：所有文件字节未变
    assert.equal(fs.readFileSync(memPath, 'utf8'), beforeMemRaw);
    assert.equal(fs.readFileSync(path.join(dir, 'projects.md'), 'utf8'), beforeProjRaw);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('state.json V2: 兼容无 convGuard 的 V1 状态并在超过 50 个会话时自动裁剪', () => {
  const dir = makeTempDir('agy-state-v2-');
  try {
    ensureStore(dir);
    fs.writeFileSync(
      path.join(dir, 'state.json'),
      JSON.stringify({ schemaVersion: 1, onboardingShown: true }, null, 2),
      'utf8'
    );

    const oldState = readState(dir);
    assert.equal(oldState.onboardingShown, true);
    assert.deepEqual(oldState.convGuard, {});

    for (let i = 1; i <= 55; i++) {
      const sec = String(i).padStart(2, '0');
      updateConvGuard(dir, `conv-${i}`, {
        lastStepCount: i,
        lastSeenAt: `2026-11-28T01:00:${sec}+08:00`,
      });
    }

    const nextState = readState(dir);
    assert.equal(nextState.onboardingShown, true);
    const keys = Object.keys(nextState.convGuard);
    assert.equal(keys.length, 50);
    assert.equal(Boolean(nextState.convGuard['conv-55']), true);
    assert.equal(Boolean(nextState.convGuard['conv-1']), false);

    // 保留未知顶层扩展字段
    writeState(dir, {
      ...nextState,
      customField: { version: 99, tag: 'keep-me' },
    });
    updateConvGuard(dir, 'conv-55', { lastStepCount: 99 });
    const afterUnknown = readState(dir);
    assert.deepEqual(afterUnknown.customField, { version: 99, tag: 'keep-me' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-1 并发写: 8 个子进程并发各 addMemory 5 次，40 条零丢失', async () => {
  const dir = makeTempDir('agy-concurrent-test-');
  try {
    ensureStore(dir);
    const storeUrl = new URL('../lib/store.mjs', import.meta.url).href;
    const code = `import { addMemory } from '${storeUrl}'; const d = process.argv[1]; const tag = process.argv[2]; for (let i = 0; i < 5; i++) { addMemory(d, { workspace: 'conc', summary: '并发-' + tag + '-' + i }); }`;
    const runWorker = (tag) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', code, dir, String(tag)], {
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        let errText = '';
        child.stderr.on('data', (c) => {
          errText += c;
        });
        child.on('exit', (exitCode) => {
          if (exitCode !== 0) reject(new Error(errText || `worker ${tag} exited ${exitCode}`));
          else resolve();
        });
      });

    await Promise.all(Array.from({ length: 8 }, (_, idx) => runWorker(idx)));
    const rows = getActiveMemories(dir);
    assert.equal(rows.length, 40);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-2 钩子防挂死: 宿主写完 JSON 但不关闭 stdin，hook-pre-invocation 仍 <600ms 返回并自动退出', async () => {
  const dir = makeTempDir('agy-hook-open-stdin-');
  try {
    ensureStore(dir);
    const t0 = Date.now();
    const res = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [path.join(REPO_ROOT, 'scripts', 'hook-pre-invocation.mjs')],
        {
          env: { ...process.env, AGY_MEMORY_HOME: dir },
          stdio: ['pipe', 'pipe', 'pipe'],
        }
      );
      let stdout = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (c) => {
        stdout += c;
      });
      const killer = setTimeout(() => {
        child.kill();
        reject(new Error('Hook 进程未自行退出，超时挂起'));
      }, 2500);
      child.on('exit', (code) => {
        clearTimeout(killer);
        resolve({ code, stdout, elapsedMs: Date.now() - t0 });
      });
      // 写入完整 JSON 后故意不调 child.stdin.end()
      child.stdin.write(
        JSON.stringify({
          conversationId: 'open-stdin-conv',
          invocationNum: 2,
          initialNumSteps: 12,
          lastUserInput: '继续检查',
        })
      );
    });

    assert.equal(res.code, 0);
    assert.deepEqual(JSON.parse(res.stdout), {});
    assert.ok(res.elapsedMs < 600, `预期 <600ms 退出，实际 ${res.elapsedMs}ms`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 中文无空格召回与 Emoji 代理对安全截断', () => {
  const dir = makeTempDir('agy-cjk-emoji-');
  try {
    ensureStore(dir);
    addMemory(dir, {
      workspace: 'alpha',
      summary: 'Windows 打包路径不能包含空格否则命令失败',
      tags: 'windows, 打包',
    });

    const hit1 = recallMemories(dir, { query: '打包空格', includeSessions: false });
    const hit2 = recallMemories(dir, { query: 'Windows打包', includeSessions: false });
    assert.match(hit1, /Windows 打包路径/);
    assert.match(hit2, /Windows 打包路径/);

    const emojiInput = '😀'.repeat(100);
    const snip = sanitizeUserSnippet(emojiInput);
    const clipped = clipSafe(emojiInput, 25);
    const blockClipped = clipBlockSafe(emojiInput, 35);
    const loneSurrogateRe = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    assert.equal(loneSurrogateRe.test(snip), false);
    assert.equal(loneSurrogateRe.test(clipped), false);
    assert.equal(loneSurrogateRe.test(blockClipped), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inject V2.1: 12 个 95 字工作区自适应全部保留，24 个超预算时提示剩余工作区且不硬截断', () => {
  const dir = makeTempDir('agy-adaptive-12-');
  try {
    ensureStore(dir);
    const longSummary =
      '哈基秘书已升级至版本阶段包含开场单行路标投影与并发目录锁以及跨区主题双链检索支持和体检工具还有防失忆重注功能。'.repeat(2).slice(0, 90);
    for (let i = 1; i <= 12; i++) {
      upsertProject(dir, {
        workspace: `工作区项目-${i}`,
        summary: `${longSummary} 编号${i}`,
      });
    }

    const ctx12 = buildSessionStartContext(dir, {
      conversationId: 'conv-12',
      workspacePaths: ['C:\\work\\工作区项目-1'],
    });
    assert.doesNotMatch(ctx12, /\.\.\.（已截断）/);
    assert.match(ctx12, /\[本区:工作区项目-1\]/);
    for (let i = 1; i <= 12; i++) {
      assert.match(ctx12, new RegExp(`工作区项目-${i}\\]`));
    }

    // 扩容到 24 个工作区超出 1100 字符上限时，优雅提示另有 N 个工作区
    for (let i = 13; i <= 24; i++) {
      upsertProject(dir, {
        workspace: `工作区项目-${i}`,
        summary: `${longSummary} 编号${i}`,
      });
    }
    const ctx24 = buildSessionStartContext(dir, {
      conversationId: 'conv-24',
      workspacePaths: ['C:\\work\\工作区项目-1'],
    });
    assert.doesNotMatch(ctx24, /\.\.\.（已截断）/);
    assert.match(ctx24, /\[本区:工作区项目-1\]/);
    assert.match(ctx24, /另有 \d+ 个工作区，按需调用 memory_recall 查看/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('topics V2.1: slug 安全映射、代码围栏忽略、别名合并、replace .bak 与 append 合并', () => {
  const dir = makeTempDir('agy-topics-core-');
  try {
    ensureStore(dir);

    assert.equal(slugifyTopicName('CON'), 'con-topic');
    assert.equal(slugifyTopicName('NUL'), 'nul-topic');
    assert.equal(slugifyTopicName('  A/B:C*D? '), 'a-b-c-d');

    const links = extractWikiLinks(
      '正文引用 [[签名规范|别名]] 与 [[节点#小节]]，忽略 `[[行内代码]]` 和\n```\n[[围栏代码块]]\n```'
    );
    assert.deepEqual(
      links.map((l) => l.slug),
      ['签名规范', '节点']
    );

    const w1 = writeTopic(dir, {
      name: 'Android 重打包',
      aliases: ['APK重打包'],
      workspaces: ['old-game'],
      pin: true,
      content: '第一条：对齐 4 字节（来源:[old-game]），关联 [[签名规范]]。',
    });
    assert.equal(w1.action, 'added');

    // 通过别名原地 replace 更新，应生成 .bak
    const w2 = writeTopic(dir, {
      name: 'APK重打包',
      mode: 'replace',
      workspaces: ['mobile-tools'],
      content: '第二版：补充 zipalign 与 [[签名规范]]（来源:[old-game]）。',
    });
    assert.equal(w2.action, 'updated');
    assert.equal(w2.slug, w1.slug);
    assert.equal(fs.existsSync(`${w2.filePath}.bak`), true);

    // append 追加
    writeTopic(dir, {
      name: 'Android 重打包',
      mode: 'append',
      content: '第三条：注意 targetSdk（来源:[old-game]）。',
    });
    const r = readTopic(dir, 'Android 重打包');
    assert.equal(r.found, true);
    assert.match(r.topic.body, /补充 zipalign/);
    assert.match(r.topic.body, /注意 targetSdk/);
    assert.deepEqual(r.topic.workspaces, ['old-game', 'mobile-tools']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('recall V2.1: 命中主题自动 1 跳 [[双链]] 展开、防循环、不越界 2 跳且关联 tags 记忆', () => {
  const dir = makeTempDir('agy-recall-1hop-');
  try {
    ensureStore(dir);
    // A <-> B 互链，B -> C（2 跳外）
    writeTopic(dir, {
      name: '主题甲',
      workspaces: ['ws-a'],
      content: '核心概念 alpha，参考 [[主题乙]]（来源:[ws-a]）。',
    });
    writeTopic(dir, {
      name: '主题乙',
      workspaces: ['ws-b'],
      content: '桥接概念 beta，反向指回 [[主题甲]]，并延伸 [[主题丙]]（来源:[ws-b]）。',
    });
    writeTopic(dir, {
      name: '主题丙',
      workspaces: ['ws-c'],
      content: '远端两跳节点 gamma-secret（来源:[ws-c]）。',
    });
    addMemory(dir, {
      workspace: 'ws-a',
      summary: '记忆条关联主题甲',
      tags: ['主题甲'],
    });

    const out = recallMemories(dir, { query: 'alpha', includeSessions: false });
    assert.match(out, /跨区主题页匹配/);
    assert.match(out, /\[\[主题甲\]\]/);
    assert.match(out, /1 跳关联主题/);
    assert.match(out, /\[\[主题乙\]\]/);
    assert.doesNotMatch(out, /gamma-secret/);

    // 查记忆也通过 tag 自动 1 跳展开主题甲
    const outFromMem = recallMemories(dir, { query: '记忆条关联主题甲', includeSessions: false });
    assert.match(outFromMem, /\[\[主题甲\]\]/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('audit V2.1: 检出断链、孤儿页、超大页、别名冲突与缺来源标注且严格只读', () => {
  const dir = makeTempDir('agy-audit-topics-');
  try {
    ensureStore(dir);
    writeTopic(dir, {
      name: '主题一',
      aliases: ['共用别名'],
      workspaces: ['ws-1'],
      pin: true,
      content: '引用不存在的 [[失踪目标]]（来源:[ws-1]）。',
    });
    writeTopic(dir, {
      name: '主题二',
      aliases: ['共用别名'],
      content: '我是孤儿且缺来源标注的超大正文。' + 'x'.repeat(4050),
    });

    const t1Path = path.join(dir, 'topics', '主题一.md');
    const t2Path = path.join(dir, 'topics', '主题二.md');
    const before1 = fs.readFileSync(t1Path, 'utf8');
    const before2 = fs.readFileSync(t2Path, 'utf8');

    const report = auditMemories(dir);
    assert.equal(report.summary.topicCount, 2);
    assert.equal(report.summary.brokenLinkCount, 1);
    assert.equal(report.summary.orphanTopicCount, 1);
    assert.equal(report.summary.oversizedTopicCount, 1);
    assert.equal(report.summary.aliasConflictCount, 1);
    assert.equal(report.summary.missingSourceTopicCount, 1);
    assert.match(report.markdown, /断链/);
    assert.match(report.markdown, /孤儿页/);
    assert.match(report.markdown, /超大页/);
    assert.match(report.markdown, /别名冲突/);
    assert.match(report.markdown, /缺来源标注/);

    // 严格只读
    assert.equal(fs.readFileSync(t1Path, 'utf8'), before1);
    assert.equal(fs.readFileSync(t2Path, 'utf8'), before2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inject V2.1: 开场主题路标严守无结论红线且无主题时零占用', () => {
  const dir = makeTempDir('agy-topic-roadmap-');
  try {
    ensureStore(dir);
    assert.equal(formatTopicRoadmapLines(dir), '');

    writeTopic(dir, {
      name: '开源合规清单',
      aliases: ['合规'],
      workspaces: ['game-opt'],
      pin: true,
      content: '绝对不能泄露的正文具体结论：不要上传原版APK密钥ABCDEF。（来源:[game-opt]）',
    });

    const ctx = buildSessionStartContext(dir, {
      conversationId: 'c-topic-roadmap',
      workspacePaths: ['C:\\work\\game-opt'],
    });
    assert.match(ctx, /跨区主题路标/);
    assert.match(ctx, /\[\[开源合规清单\]\]/);
    assert.doesNotMatch(ctx, /不要上传原版APK密钥ABCDEF/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dashboard V2.2a: 统计、中文无空格筛选、工作区过滤、替代/遗忘开关与主题双链解析', () => {
  const dir = makeTempDir('agy-dashboard-snap-');
  try {
    ensureStore(dir);
    upsertPreference(dir, { summary: '回复尽量简明', detail: '用中文' });
    upsertProject(dir, {
      workspace: 'alpha',
      workspacePath: 'C:\\work\\alpha',
      summary: '核心引擎重构完成',
    });
    upsertProject(dir, {
      workspace: 'beta',
      summary: '待启动项目',
    });

    const mOld = addMemory(dir, {
      workspace: 'alpha',
      category: 'decision',
      summary: '旧的构建脚本方案',
    });
    const mNew = addMemory(dir, {
      workspace: 'alpha',
      category: 'decision',
      summary: 'Windows 打包路径不能包含空格',
      tags: ['windows', '打包'],
      supersedes: mOld.record.id,
    });
    const mForgot = addMemory(dir, {
      workspace: 'beta',
      category: 'note',
      summary: '已作废的临时备忘',
    });
    forgetMemory(dir, { id: mForgot.record.id, reason: '过时' });

    writeTopic(dir, {
      name: '主题一',
      workspaces: ['alpha'],
      pin: true,
      content: '引用 [[主题二]] 与 [[未建页]]（来源:[alpha]）。',
    });
    writeTopic(dir, {
      name: '主题二',
      workspaces: ['beta'],
      content: '被主题一引用（来源:[beta]）。',
    });

    const baseSnap = buildDashboardSnapshot(dir);
    assert.equal(baseSnap.stats.activeMemoryCount, 1);
    assert.equal(baseSnap.stats.supersededCount, 1);
    assert.equal(baseSnap.stats.forgottenCount, 1);
    assert.equal(baseSnap.stats.projectCount, 2);
    assert.equal(baseSnap.stats.topicCount, 2);
    assert.equal(baseSnap.stats.preferenceCount, 1);
    assert.equal(baseSnap.memories.length, 1);
    assert.equal(baseSnap.memories[0].id, mNew.record.id);
    assert.deepEqual(baseSnap.workspaces, ['alpha', 'beta']);

    const t1 = baseSnap.topics.find((t) => t.title === '主题一');
    const t2 = baseSnap.topics.find((t) => t.title === '主题二');
    assert.ok(t1 && t2);
    assert.equal(t1.outLinks.find((l) => l.title === '主题二')?.exists, true);
    assert.equal(t1.outLinks.find((l) => l.raw === '未建页')?.exists, false);
    assert.equal(t2.inLinks[0]?.title, '主题一');

    // 中文无空格筛选
    const cjkSnap = buildDashboardSnapshot(dir, { query: '打包空格' });
    assert.equal(cjkSnap.memories.length, 1);
    assert.equal(cjkSnap.memories[0].id, mNew.record.id);

    // 工作区过滤 + 含已替代/含已遗忘
    const fullAlpha = buildDashboardSnapshot(dir, {
      workspace: 'alpha',
      includeSuperseded: true,
    });
    assert.equal(fullAlpha.memories.length, 2);
    const oldItem = fullAlpha.memories.find((m) => m.id === mOld.record.id);
    assert.equal(oldItem?.supersededBy, mNew.record.id);

    const withForgotten = buildDashboardSnapshot(dir, {
      workspace: 'beta',
      includeForgotten: true,
    });
    assert.equal(withForgotten.memories.length, 1);
    assert.equal(withForgotten.memories[0].forgotten, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mcp-server MCP App 协议端到端: resources 与 memory_dashboard / memory_ui_* 全流程', async () => {
  const dir = makeTempDir('agy-mcp-app-e2e-');
  try {
    ensureStore(dir);
    const mem = addMemory(dir, { workspace: 'demo', summary: 'MCP App 测试记忆条目' });
    writeTopic(dir, {
      name: '打包规范',
      workspaces: ['demo'],
      content: '单文件打包验证（来源:[demo]）。',
    });

    const child = spawn(process.execPath, [path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, AGY_MEMORY_HOME: dir },
    });

    let buffer = '';
    const waiters = new Map();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const w = waiters.get(msg.id);
        if (w) {
          waiters.delete(msg.id);
          w(msg);
        }
      }
    });

    const rpc = (id, method, params = {}) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`RPC ${method} 超时`)), 4000);
        waiters.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

    const init = await rpc(1, 'initialize', { protocolVersion: '2024-11-05' });
    assert.ok(init.result.capabilities.resources);

    const resList = await rpc(2, 'resources/list');
    assert.equal(resList.result.resources[0].uri, 'ui://agy-memory/dashboard.html');
    assert.equal(resList.result.resources[0].mimeType, 'text/html;profile=mcp-app');

    const resRead = await rpc(3, 'resources/read', { uri: 'ui://agy-memory/dashboard.html' });
    const htmlContent = resRead.result.contents[0];
    assert.equal(htmlContent.mimeType, 'text/html;profile=mcp-app');
    assert.ok(htmlContent.text.length > 1000);
    assert.doesNotMatch(htmlContent.text, /<(?:script|link)[^>]+https?:\/\//i);

    const toolsRes = await rpc(4, 'tools/list');
    const dashTool = toolsRes.result.tools.find((t) => t.name === 'memory_dashboard');
    assert.equal(dashTool._meta.ui.resourceUri, 'ui://agy-memory/dashboard.html');
    assert.deepEqual(
      dashTool._meta['com.google.antigravity/ui'].entrypoints.map((e) => e.type),
      ['aux_pane', 'global']
    );
    for (const uiToolName of [
      'memory_ui_snapshot',
      'memory_ui_forget',
      'memory_ui_audit',
      'memory_ui_topic_detail',
    ]) {
      const toolDef = toolsRes.result.tools.find((t) => t.name === uiToolName);
      assert.deepEqual(toolDef?._meta?.ui?.visibility, ['app']);
    }

    const dashCall = await rpc(5, 'tools/call', {
      name: 'memory_dashboard',
      arguments: { tab: 'topics', workspace: 'demo' },
    });
    assert.equal(dashCall.result.structuredContent.initialTab, 'topics');
    assert.equal(dashCall.result.structuredContent.initialWorkspace, 'demo');
    assert.ok(dashCall.result.structuredContent.initialSnapshot);
    assert.equal(dashCall.result.structuredContent.initialSnapshot.memories.length, 1);

    const snapCall = await rpc(6, 'tools/call', {
      name: 'memory_ui_snapshot',
      arguments: { workspace: 'demo' },
    });
    assert.equal(snapCall.result.structuredContent.memories.length, 1);

    const fgtCall = await rpc(7, 'tools/call', {
      name: 'memory_ui_forget',
      arguments: { id: mem.record.id, reason: '面板测试' },
    });
    assert.equal(fgtCall.result.structuredContent.ok, true);
    assert.equal(fgtCall.result.structuredContent.record.forgotten, true);

    const undoCall = await rpc(8, 'tools/call', {
      name: 'memory_ui_forget',
      arguments: { id: mem.record.id, undo: true },
    });
    assert.equal(undoCall.result.structuredContent.ok, true);
    assert.equal(undoCall.result.structuredContent.record.forgotten, false);

    const auditCall = await rpc(9, 'tools/call', {
      name: 'memory_ui_audit',
      arguments: {},
    });
    assert.ok(auditCall.result.structuredContent.summary);
    assert.ok(auditCall.result.structuredContent.details);

    const topicCall = await rpc(10, 'tools/call', {
      name: 'memory_ui_topic_detail',
      arguments: { name: '打包规范' },
    });
    assert.equal(topicCall.result.structuredContent.found, true);
    assert.equal(topicCall.result.structuredContent.topic.title, '打包规范');

    child.stdin.end();
    await new Promise((resolve) => child.on('exit', resolve));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sharding & tombstone V2.2b: 设备分片双读、跨设备替代、追加式墓碑遗忘/恢复与零改写老账本', () => {
  const dir = makeTempDir('agy-sharding-tombstone-');
  const prevEnvDevice = process.env.AGY_MEMORY_DEVICE_ID;
  try {
    delete process.env.AGY_MEMORY_DEVICE_ID;
    ensureStore(dir);
    const autoDeviceId = getDeviceId(dir);
    assert.match(autoDeviceId, /^d-[0-9a-f]{8}$/);
    assert.equal(getDeviceId(dir), autoDeviceId);

    // 写入老格式 memories.jsonl 模拟存量用户账本
    const legacyRow = {
      id: 'mem-20261120-legacy1',
      ts: '2026-11-20T10:00:00+08:00',
      workspace: 'legacy-app',
      category: 'lesson',
      summary: '老账本里的历史踩坑经验',
      detail: '来自 V1 单文件',
      tags: ['legacy'],
      forgotten: false,
    };
    const legacyPath = path.join(dir, 'memories.jsonl');
    fs.writeFileSync(legacyPath, JSON.stringify(legacyRow) + '\n', 'utf8');
    const legacyBytesBefore = fs.readFileSync(legacyPath, 'utf8');

    // 模拟设备 A 写入记忆
    process.env.AGY_MEMORY_DEVICE_ID = 'd-pc-alpha';
    const memA = addMemory(dir, {
      workspace: 'demo',
      summary: '设备 A 记下的配置规范',
      tags: ['sync'],
    });
    assert.equal(memA.record.deviceId, 'd-pc-alpha');
    const shardAPath = path.join(dir, 'memories', 'd-pc-alpha.jsonl');
    assert.equal(fs.existsSync(shardAPath), true);
    const shardABytesBefore = fs.readFileSync(shardAPath, 'utf8');

    // 模拟设备 B 跨设备替代老账本条目 + 遗忘设备 A 的记忆（不得改动 legacyPath 与 shardAPath）
    process.env.AGY_MEMORY_DEVICE_ID = 'd-laptop-beta';
    const memB = addMemory(dir, {
      workspace: 'legacy-app',
      summary: '设备 B 更新了历史踩坑方案',
      supersedes: legacyRow.id,
    });
    assert.equal(memB.record.deviceId, 'd-laptop-beta');

    const forgotA = forgetMemory(dir, { id: memA.record.id, reason: '在设备 B 标记过时' });
    assert.equal(forgotA.ok, true);
    assert.equal(forgotA.record.forgotten, true);
    assert.equal(forgotA.tombstone?.type, 'forget');

    // 严格校验：老文件与设备 A 分片字节未变
    assert.equal(fs.readFileSync(legacyPath, 'utf8'), legacyBytesBefore);
    assert.equal(fs.readFileSync(shardAPath, 'utf8'), shardABytesBefore);

    // 读取应合并老文件 + 两设备分片：legacy 被替代隐藏，memA 被墓碑遗忘，仅 memB 活跃
    const activeAfterForget = getActiveMemories(dir);
    assert.deepEqual(
      activeAfterForget.map((m) => m.id),
      [memB.record.id]
    );

    // 同一秒内再恢复，必须按顺序重放 unforget
    const restoredA = forgetMemory(dir, { id: memA.record.id, undo: true });
    assert.equal(restoredA.ok, true);
    assert.equal(restoredA.record.forgotten, false);
    const activeAfterRestore = getActiveMemories(dir);
    assert.equal(activeAfterRestore.length, 2);

    const stats = readAllMemoriesWithStats(dir);
    assert.equal(stats.shardCount, 2);
    assert.equal(stats.eventCount, 2);

    // 仅存在分片时 hasExistingUserData 返回 true
    const shardOnlyDir = makeTempDir('agy-shard-only-');
    try {
      ensureStore(shardOnlyDir);
      addMemory(shardOnlyDir, { workspace: 'x', summary: '分片首条' });
      assert.equal(hasExistingUserData(shardOnlyDir), true);
    } finally {
      fs.rmSync(shardOnlyDir, { recursive: true, force: true });
    }
  } finally {
    if (prevEnvDevice === undefined) delete process.env.AGY_MEMORY_DEVICE_ID;
    else process.env.AGY_MEMORY_DEVICE_ID = prevEnvDevice;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sync.mjs V2.2b 端到端: 本地 bare 仓模拟双机并发修改与跨设备遗忘，0 冲突双向同步', () => {
  const root = makeTempDir('agy-sync-e2e-');
  const bareDir = path.join(root, 'remote.git');
  const pcDir = path.join(root, 'pc-ledger');
  const laptopDir = path.join(root, 'laptop-ledger');
  const prevEnvDevice = process.env.AGY_MEMORY_DEVICE_ID;
  try {
    const mkBare = spawnSync('git', ['init', '--bare', bareDir], { encoding: 'utf8' });
    assert.equal(mkBare.status, 0);

    // 1. PC 初始化并推送首版
    process.env.AGY_MEMORY_DEVICE_ID = 'd-pc';
    const initPc = initSyncRepo({ dataDir: pcDir, remoteUrl: bareDir, branch: 'main' });
    assert.equal(initPc.ok, true);
    const mPc1 = addMemory(pcDir, { workspace: 'proj-x', summary: 'PC 第一条初始化记忆' });
    upsertSession(pcDir, { conversationId: 'conv-pc-1', workspace: 'proj-x', lastUserInput: 'PC 本地会话' });
    const syncPc1 = syncRepo({ dataDir: pcDir, branch: 'main' });
    assert.equal(syncPc1.ok, true);
    assert.equal(syncPc1.pushed, true);

    // 2. Laptop 克隆下来并在本机写入会话索引与专属 device.json
    const cloneRes = spawnSync('git', ['clone', bareDir, laptopDir], { encoding: 'utf8' });
    assert.equal(cloneRes.status, 0);
    process.env.AGY_MEMORY_DEVICE_ID = 'd-laptop';
    initSyncRepo({ dataDir: laptopDir, remoteUrl: bareDir, branch: 'main' });
    upsertSession(laptopDir, {
      conversationId: 'conv-laptop-1',
      workspace: 'proj-x',
      lastUserInput: 'Laptop 本地会话',
    });

    // 3. 离线双端各自写：PC 新增一条，Laptop 新增一条 + 遗忘 mPc1
    process.env.AGY_MEMORY_DEVICE_ID = 'd-pc';
    const mPc2 = addMemory(pcDir, { workspace: 'proj-x', summary: 'PC 离线新增记忆' });
    const syncPc2 = syncRepo({ dataDir: pcDir, branch: 'main' });
    assert.equal(syncPc2.ok, true);

    process.env.AGY_MEMORY_DEVICE_ID = 'd-laptop';
    const mLap1 = addMemory(laptopDir, { workspace: 'proj-x', summary: 'Laptop 离线新增记忆' });
    forgetMemory(laptopDir, { id: mPc1.record.id, reason: 'Laptop 觉得过时' });
    const syncLap = syncRepo({ dataDir: laptopDir, branch: 'main' });
    assert.equal(syncLap.ok, true);
    assert.equal(syncLap.conflict, false);

    // 4. PC 拉回合并，两端活跃记忆完全一致（仅 mPc2 与 mLap1）
    process.env.AGY_MEMORY_DEVICE_ID = 'd-pc';
    const syncPc3 = syncRepo({ dataDir: pcDir, branch: 'main', push: false });
    assert.equal(syncPc3.ok, true);

    const pcActiveIds = getActiveMemories(pcDir).map((m) => m.id).sort();
    const laptopActiveIds = getActiveMemories(laptopDir).map((m) => m.id).sort();
    assert.deepEqual(pcActiveIds, [mLap1.record.id, mPc2.record.id].sort());
    assert.deepEqual(laptopActiveIds, pcActiveIds);

    // 验证 device.json 与 sessions.jsonl 未被 Git 跟踪
    const tracked = spawnSync('git', ['-C', pcDir, 'ls-files'], { encoding: 'utf8' }).stdout;
    assert.doesNotMatch(tracked, /device\.json/);
    assert.doesNotMatch(tracked, /sessions\.jsonl/);
    assert.match(tracked, /memories\/d-pc\.jsonl/);
    assert.match(tracked, /memories\/d-laptop\.jsonl/);

    const statusObj = getSyncStatus({ dataDir: pcDir });
    assert.equal(statusObj.initialized, true);
    assert.equal(statusObj.shardCount, 2);
  } finally {
    if (prevEnvDevice === undefined) delete process.env.AGY_MEMORY_DEVICE_ID;
    else process.env.AGY_MEMORY_DEVICE_ID = prevEnvDevice;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('backup.mjs V2.2b 端到端: 中文目标目录冷备份、轮转保留、防误覆盖校验与还原演练', () => {
  const root = makeTempDir('agy-backup-e2e-');
  const dataDir = path.join(root, 'ledger');
  const backupDest = path.join(root, '云盘冷备份目录');
  const nonEmptyTarget = path.join(root, 'non-empty-target');
  const restoreTarget = path.join(root, 'restore-drill');
  try {
    ensureStore(dataDir);
    upsertPreference(dataDir, { summary: '备份测试偏好条目' });
    const mem = addMemory(dataDir, { workspace: 'bak-ws', summary: '需要被冷备份保护的重要经验' });

    const b1 = backupLedger({
      dataDir,
      dest: backupDest,
      keep: 2,
      now: new Date('2026-11-28T10:00:00+08:00'),
    });
    const b2 = backupLedger({
      dataDir,
      dest: backupDest,
      keep: 2,
      now: new Date('2026-11-28T10:00:01+08:00'),
    });
    const b3 = backupLedger({
      dataDir,
      dest: backupDest,
      keep: 2,
      now: new Date('2026-11-28T10:00:02+08:00'),
    });

    assert.equal(b3.ok, true);
    assert.ok(b3.sizeBytes > 0);
    assert.equal(b3.keptCount, 2);
    assert.deepEqual(b3.rotatedRemoved, [b1.archiveName]);

    const listed = listBackups({ dest: backupDest });
    assert.equal(listed.length, 2);
    assert.deepEqual(
      listed.map((x) => x.name),
      [b3.archiveName, b2.archiveName]
    );

    // 非空目录默认拒绝覆盖
    fs.mkdirSync(nonEmptyTarget, { recursive: true });
    fs.writeFileSync(path.join(nonEmptyTarget, 'keep.txt'), 'do-not-overwrite', 'utf8');
    assert.throws(
      () => restoreLedger({ archivePath: b3.archivePath, targetDir: nonEmptyTarget }),
      /目标目录非空/
    );

    // 空目录完整还原并校验内容
    const resRestore = restoreLedger({ archivePath: b3.archivePath, targetDir: restoreTarget });
    assert.equal(resRestore.ok, true);
    assert.match(readPreferences(restoreTarget), /备份测试偏好条目/);
    assert.equal(getActiveMemories(restoreTarget)[0]?.id, mem.record.id);

    const hint = buildScheduleHint({ dest: backupDest, dataDir, time: '22:30', keep: 7 });
    assert.match(hint.windowsSchtasks, /schtasks \/Create/);
    assert.match(hint.windowsSchtasks, /22:30/);
    assert.match(hint.unixCron, /30 22 \* \* \*/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('auto-backup.mjs: 串行执行 Git 同步与冷备份，sync 失败时仍保底完成冷备份并写 backup.log', () => {
  const root = makeTempDir('agy-autobackup-test-');
  const bareDir = path.join(root, 'remote.git');
  const dataDir = path.join(root, 'ledger');
  const destDir = path.join(root, 'backups');
  try {
    // 1. 未绑 Git 仓时也能完成冷备份并记入 backup.log
    ensureStore(dataDir);
    addMemory(dataDir, { workspace: 'ab', summary: '无 Git 仓时保底冷备份' });
    const r1 = runAutoBackup({ dataDir, dest: destDir, keep: 5 });
    assert.equal(r1.ok, true);
    assert.equal(r1.sync.skipped, true);
    assert.equal(fs.existsSync(r1.backup.archivePath), true);
    assert.equal(fs.existsSync(r1.logPath), true);

    // 2. 绑上有效 bare 仓后，同步 + 备份双成功
    assert.equal(spawnSync('git', ['init', '--bare', bareDir], { encoding: 'utf8' }).status, 0);
    initSyncRepo({ dataDir, remoteUrl: bareDir, branch: 'main' });
    addMemory(dataDir, { workspace: 'ab', summary: '带有效远端的自动同步备份' });
    const r2 = runAutoBackup({ dataDir, dest: destDir, keep: 5 });
    assert.equal(r2.ok, true);
    assert.equal(r2.sync.ok, true);
    assert.equal(r2.sync.pushed, true);

    // 3. 破坏远端路径使 sync 失败，仍应保底打出冷备份并记警告
    fs.rmSync(bareDir, { recursive: true, force: true });
    addMemory(dataDir, { workspace: 'ab', summary: '断网/远端失效场景保底冷备份' });
    const r3 = runAutoBackup({ dataDir, dest: destDir, keep: 5 });
    assert.equal(r3.ok, true);
    assert.equal(r3.sync.ok, false);
    assert.ok(r3.warnings.length >= 1);
    assert.equal(fs.existsSync(r3.backup.archivePath), true);

    const logLines = fs.readFileSync(r3.logPath, 'utf8').trim().split(/\r?\n/);
    assert.equal(logLines.length, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('backup.mjs slim 模式: 产出 agy-memory-slim 包、剔除 .git 与本机文件并可完整还原', () => {
  const root = makeTempDir('agy-slim-test-');
  const dataDir = path.join(root, 'ledger');
  const destDir = path.join(root, 'backups');
  const restoreDir = path.join(root, 'restored');
  try {
    ensureStore(dataDir);
    fs.mkdirSync(path.join(dataDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    fs.writeFileSync(path.join(dataDir, 'backup.log'), '{"ok":true}\n', 'utf8');
    upsertPreference(dataDir, { summary: '缩减包测试偏好' });
    const mem = addMemory(dataDir, { workspace: 'slim-ws', summary: '缩减包核心记忆' });

    const res = backupLedger({
      dataDir,
      dest: destDir,
      keep: 5,
      slim: true,
      now: new Date('2026-11-28T15:00:00+08:00'),
    });
    assert.equal(res.slim, true);
    assert.match(res.archiveName, /^agy-memory-slim-20261128-150000-/);

    const listed = listBackups({ dest: destDir });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].kind, 'slim');

    restoreLedger({ archivePath: res.archivePath, targetDir: restoreDir });
    assert.equal(fs.existsSync(path.join(restoreDir, '.git')), false);
    assert.equal(fs.existsSync(path.join(restoreDir, 'backup.log')), false);
    assert.equal(fs.existsSync(path.join(restoreDir, 'state.json')), false);
    assert.equal(fs.existsSync(path.join(restoreDir, 'sessions.jsonl')), false);
    assert.match(readPreferences(restoreDir), /缩减包测试偏好/);
    assert.equal(getActiveMemories(restoreDir)[0]?.id, mem.record.id);

    const hint = buildScheduleHint({
      dest: destDir,
      dataDir,
      rcloneRemote: 'gdrive:AGY-Memory-Backups',
      cloudKeepFull: 30,
      cloudKeepSlim: 7,
    });
    assert.match(hint.windowsSchtasks, /--rclone-remote/);
    assert.match(hint.windowsSchtasks, /--cloud-keep-full 30/);
    assert.match(hint.unixCron, /--cloud-keep-slim 7/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cloud.mjs: 配额自适应判定(full/slim/skip)与 Windows 系统代理解析', () => {
  const TB = 1024 ** 4;
  const GB = 1024 ** 3;
  const MB = 1024 ** 2;

  const pFull = decideCloudPolicy({ total: 5 * TB, used: 300 * MB, free: 5 * TB - 300 * MB });
  assert.equal(pFull.mode, 'full');
  assert.equal(pFull.keep, 30);

  const p15G = decideCloudPolicy({ total: 15 * GB, used: 2 * GB, free: 13 * GB });
  assert.equal(p15G.mode, 'slim');
  assert.equal(p15G.keep, 7);

  const pLowFree = decideCloudPolicy({ total: 5 * TB, used: 5 * TB - 1.5 * GB, free: 1.5 * GB });
  assert.equal(pLowFree.mode, 'slim');
  assert.equal(pLowFree.keep, 7);

  const pTiny = decideCloudPolicy({ total: 15 * GB, used: 15 * GB - 50 * MB, free: 50 * MB });
  assert.equal(pTiny.mode, 'skip');

  const proxySimple = parseWindowsSystemProxy(
    '    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:8899\r\n'
  );
  assert.equal(proxySimple.HTTP_PROXY, 'http://127.0.0.1:8899');
  assert.equal(proxySimple.HTTPS_PROXY, 'http://127.0.0.1:8899');
  assert.equal(proxySimple.NO_PROXY, '127.0.0.1,localhost');

  const proxySplit = parseWindowsSystemProxy(
    '    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    http=127.0.0.1:1080;https=127.0.0.1:1081\r\n'
  );
  assert.equal(proxySplit.HTTP_PROXY, 'http://127.0.0.1:1080');
  assert.equal(proxySplit.HTTPS_PROXY, 'http://127.0.0.1:1081');

  const proxyOff = parseWindowsSystemProxy(
    '    ProxyEnable    REG_DWORD    0x0\r\n    ProxyServer    REG_SZ    127.0.0.1:8899\r\n'
  );
  assert.deepEqual(proxyOff, {});
});

test('cloud.mjs + auto-backup.mjs 端到端模拟: 5TB 完整轮转 / 15GB 缩减轮转 / 极端低空间跳过与故障隔离', () => {
  const root = makeTempDir('agy-cloud-e2e-');
  const dataDir = path.join(root, 'ledger');
  const destDir = path.join(root, 'backups');
  const GB = 1024 ** 3;
  const MB = 1024 ** 2;
  try {
    ensureStore(dataDir);
    addMemory(dataDir, { workspace: 'cloud-ws', summary: '云端自动备份集成测试' });

    const localFull = backupLedger({
      dataDir,
      dest: destDir,
      keep: 14,
      now: new Date('2026-11-28T15:10:00+08:00'),
    });

    // 1. 模拟 15GB 套餐降级：自动生成 slim 包上传并按 keepSlim=2 轮转删旧包
    const slimCalls = [];
    const mockSlimExec = (_bin, args) => {
      slimCalls.push(args);
      if (args[0] === 'about') {
        return {
          status: 0,
          stdout: JSON.stringify({ total: 15 * GB, used: 3 * GB, free: 12 * GB }),
        };
      }
      if (args[0] === 'copyto') {
        assert.match(args[2], /agy-memory-slim-20261128-151000-/);
        assert.equal(fs.existsSync(args[1]), true);
        return { status: 0, stdout: '' };
      }
      if (args[0] === 'lsjson') {
        return {
          status: 0,
          stdout: JSON.stringify([
            { Name: 'agy-memory-slim-20261128-151000-d-test.tar.gz' },
            { Name: 'agy-memory-backup-20261127-220000-d-test.tar.gz' },
            { Name: 'agy-memory-backup-20261126-220000-d-test.tar.gz' },
          ]),
        };
      }
      if (args[0] === 'deletefile') {
        return { status: 0, stdout: '' };
      }
      return { status: 1, stderr: 'unexpected' };
    };

    const resSlim = syncBackupToRclone({
      remote: 'gdrive:AGY-Memory-Backups',
      dataDir,
      localArchivePath: localFull.archivePath,
      keepFull: 30,
      keepSlim: 2,
      now: new Date('2026-11-28T15:10:00+08:00'),
      execRclone: mockSlimExec,
    });
    assert.equal(resSlim.mode, 'slim');
    assert.equal(resSlim.keptCount, 2);
    assert.deepEqual(resSlim.rotatedRemoved, ['agy-memory-backup-20261126-220000-d-test.tar.gz']);
    assert.equal(
      slimCalls.some((c) => c[0] === 'deletefile' && c[1].endsWith('20261126-220000-d-test.tar.gz')),
      true
    );

    // 2. 模拟剩余空间 <100MB：安全跳过且不调用 copyto
    let copiedInSkip = false;
    const resSkip = syncBackupToRclone({
      remote: 'gdrive:AGY-Memory-Backups',
      dataDir,
      localArchivePath: localFull.archivePath,
      execRclone: (_bin, args) => {
        if (args[0] === 'about') {
          return {
            status: 0,
            stdout: JSON.stringify({ total: 15 * GB, used: 15 * GB - 40 * MB, free: 40 * MB }),
          };
        }
        if (args[0] === 'copyto') copiedInSkip = true;
        return { status: 0, stdout: '' };
      },
    });
    assert.equal(resSkip.mode, 'skip');
    assert.equal(resSkip.skipped, true);
    assert.equal(copiedInSkip, false);

    // 3. 串联 auto-backup：rclone 报错绝不阻断本地冷备份，并写入 backup.log
    const resAutoErr = runAutoBackup({
      dataDir,
      dest: destDir,
      keep: 14,
      rcloneRemote: 'gdrive:AGY-Memory-Backups',
      execRclone: () => ({ status: 1, stderr: 'simulated oauth expired' }),
    });
    assert.equal(resAutoErr.ok, true);
    assert.equal(fs.existsSync(resAutoErr.backup.archivePath), true);
    assert.equal(resAutoErr.cloud.ok, false);
    assert.ok(resAutoErr.warnings.some((w) => /simulated oauth expired/.test(w)));

    const lastLog = JSON.parse(fs.readFileSync(resAutoErr.logPath, 'utf8').trim().split(/\r?\n/).pop());
    assert.equal(lastLog.cloud.ok, false);
    assert.equal(lastLog.backup.archiveName, resAutoErr.backup.archiveName);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('inject V2.2: 8 条带长细节的偏好零截断、最新偏好置顶且 recall 仍保留完整细节', () => {
  const dir = makeTempDir('agy-pref-roadmap-test-');
  try {
    ensureStore(dir);
    const longDetail = '这是一段超过两百字的补充说明，用于验证开场注入剥离 detail 仅留 summary 主句。'.repeat(5);
    for (let i = 1; i <= 8; i++) {
      upsertPreference(dir, {
        summary: `协作偏好规则-${i}：保持精简核心口径`,
        detail: `${longDetail} 专属偏好细节-${i}`,
      });
    }

    const roadmap = formatPreferenceRoadmapLines(readPreferences(dir));
    const roadmapLines = roadmap.split('\n');
    assert.equal(roadmapLines.length, 8);
    assert.match(roadmapLines[0], /协作偏好规则-8/);

    const ctx = buildSessionStartContext(dir, {
      conversationId: 'conv-pref-8',
      workspacePaths: ['C:\\work\\demo'],
    });
    assert.doesNotMatch(ctx, /\.\.\.（已截断）/);
    assert.doesNotMatch(ctx, /专属偏好细节-/);
    for (let i = 1; i <= 8; i++) {
      assert.match(ctx, new RegExp(`协作偏好规则-${i}`));
    }

    const recalled = recallMemories(dir, { query: '专属偏好细节-4' });
    assert.match(recalled, /专属偏好细节-4/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inject V2.2: 25 条偏好超预算压测下保住最新偏好、严守预算且零硬截断', () => {
  const dir = makeTempDir('agy-pref-overflow-test-');
  try {
    ensureStore(dir);
    for (let i = 1; i <= 25; i++) {
      upsertPreference(dir, {
        summary: `超量偏好条目-${i}：在多工作区协作时遵守统一规范与安全底线要求`,
        detail: `详细背景说明-${i}`.repeat(20),
      });
    }

    const ctx = buildSessionStartContext(dir, {
      conversationId: 'conv-pref-25',
      workspacePaths: ['C:\\work\\demo'],
    });
    assert.ok(ctx.length > 0 && ctx.length <= 3200);
    assert.doesNotMatch(ctx, /\.\.\.（已截断）/);
    assert.match(ctx, /超量偏好条目-25/);
    assert.match(ctx, /另有 \d+ 条偏好，按需调用 memory_recall 查看/);

    const compactCtx = buildCompactReinjectContext(dir, {
      conversationId: 'conv-pref-25',
      workspacePaths: ['C:\\work\\demo'],
    });
    assert.ok(compactCtx.length > 0 && compactCtx.length <= 1800);
    assert.doesNotMatch(compactCtx, /\.\.\.（已截断）/);
    assert.match(compactCtx, /超量偏好条目-25/);
    assert.match(compactCtx, /另有 \d+ 条偏好，按需调用 memory_recall 查看/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
