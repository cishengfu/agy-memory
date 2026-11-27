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
  readPreferences,
  readProjects,
  readSessions,
  readState,
  upsertPreference,
  upsertProject,
  upsertSession,
} from '../lib/store.mjs';
import { buildSessionStartContext } from '../lib/inject.mjs';
import { recallMemories } from '../lib/recall.mjs';
import { installPlugin } from '../scripts/install.mjs';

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
    const forgot = forgetMemory(dir, { id: r3.record.id.slice(0, 14), reason: '不再使用' });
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
      ['memory_remember', 'memory_recall', 'memory_forget']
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

    child.stdin.end();
    await new Promise((resolve) => child.on('exit', resolve));
    assert.equal(responses.length, 9);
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

    const mcpCfg = JSON.parse(fs.readFileSync(path.join(res1.targetDir, 'mcp_config.json'), 'utf8'));
    assert.equal(mcpCfg.mcpServers['agy-memory'].env.AGY_MEMORY_HOME, dataDir);
    assert.equal(mcpCfg.mcpServers['agy-memory'].tools.memory_recall.eager, true);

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
