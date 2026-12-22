import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyDreamProposals,
  proposeDreamActions,
  rollbackDreamSnapshot,
} from '../lib/dream.mjs';
import { syncTranscriptToL3 } from '../lib/l3.mjs';
import { recallMemories } from '../lib/recall.mjs';
import {
  addMemory,
  collectSupersededChain,
  ensureStore,
  forgetMemory,
  getActiveMemories,
  getDeviceId,
  readAllMemoriesWithStats,
  upsertSession,
} from '../lib/store.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_SCRIPT = path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs');

function makeTempDir(t, prefix = 'agy-mem-v010-s1-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runMcpCalls(dataDir, rpcCalls, extraEnv = {}) {
  const env = {
    ...process.env,
    NODE_OPTIONS: '',
    AGY_MEMORY_HOME: dataDir,
    ...extraEnv,
  };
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

test('S1-1 sourceConversationId: 合法写入与召回附注、非法拒绝抛错、缺省不写字段向后兼容', (t) => {
  const dir = makeTempDir(t, 'agy-s1-src-');
  ensureStore(dir);

  const validUuid = '548c877f-cfa1-4d14-b748-0adab8392e42';
  const withSrc = addMemory(dir, {
    workspace: 'ws-trace',
    category: 'decision',
    summary: '采用方案 B 纯本家演进路线',
    sourceConversationId: `  ${validUuid}  `,
  });
  assert.equal(withSrc.ok, true);
  assert.equal(withSrc.record.sourceConversationId, validUuid);

  const withoutSrc = addMemory(dir, {
    workspace: 'ws-trace',
    category: 'lesson',
    summary: '缺省不传来源会话时完全兼容老账本',
  });
  assert.equal(Object.hasOwn(withoutSrc.record, 'sourceConversationId'), false);

  const blankSrc = addMemory(dir, {
    workspace: 'ws-trace',
    category: 'note',
    summary: '空白字符串也不写入 sourceConversationId 字段',
    sourceConversationId: '   ',
  });
  assert.equal(Object.hasOwn(blankSrc.record, 'sourceConversationId'), false);

  // 检查物理分片 JSONL：无 sourceConversationId 的记录绝不序列化该字段
  const shardPath = path.join(dir, 'memories', `${getDeviceId(dir)}.jsonl`);
  const rawLines = fs.readFileSync(shardPath, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(rawLines[0].sourceConversationId, validUuid);
  assert.equal(Object.hasOwn(rawLines[1], 'sourceConversationId'), false);
  assert.equal(Object.hasOwn(rawLines[2], 'sourceConversationId'), false);

  // 非法格式必须直接抛清晰中文错误
  const invalidValues = [
    '../evil',
    'bad id with space',
    'a/b/c',
    'a\\b',
    '__proto__',
    'constructor',
    'trailing-dot.',
    'bad@id',
    'x'.repeat(129),
    12345,
    { id: validUuid },
  ];
  for (const bad of invalidValues) {
    assert.throws(
      () =>
        addMemory(dir, {
          workspace: 'ws-trace',
          summary: '非法来源会话测试',
          sourceConversationId: bad,
        }),
      /sourceConversationId 格式无效/
    );
  }

  // 召回展示中带来源会话附注
  const recalled = recallMemories(dir, { query: '纯本家演进', workspace: 'ws-trace' });
  assert.match(recalled, new RegExp(`来源会话:${validUuid}`));
});

test('S1-2 memory_remember MCP stdio 端到端透传 sourceConversationId 且不盲读环境变量', (t) => {
  const dir = makeTempDir(t, 'agy-s1-mcp-remember-');
  ensureStore(dir);

  const convId = '1147a55d-3cac-412d-a9a7-a0e16b32a399';
  const envConvId = '99999999-aaaa-bbbb-cccc-dddddddddddd';
  const responses = runMcpCalls(
    dir,
    [
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'memory_remember',
          arguments: {
            workspace: 'ws-mcp',
            category: 'architecture',
            summary: '显式传入来源会话进行原话溯源',
            sourceConversationId: convId,
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'memory_remember',
          arguments: {
            workspace: 'ws-mcp',
            summary: '未传 sourceConversationId 时绝不盲读进程环境变量',
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'memory_remember',
          arguments: {
            workspace: 'ws-mcp',
            summary: '非法来源会话经 MCP 拒绝',
            sourceConversationId: '../escape',
          },
        },
      },
    ],
    { ANTIGRAVITY_CONVERSATION_ID: envConvId }
  );

  // tools/list 包含 sourceConversationId
  const rememberTool = responses[0].result.tools.find((tool) => tool.name === 'memory_remember');
  assert.ok(rememberTool.inputSchema.properties.sourceConversationId);

  // id 2: 成功写入并返回附注
  assert.equal(responses[1].result.isError, undefined);
  assert.match(responses[1].result.content[0].text, new RegExp(`已关联来源会话：${convId}`));

  // id 3: 未传时绝不沾染 ANTIGRAVITY_CONVERSATION_ID
  assert.equal(responses[2].result.isError, undefined);
  assert.doesNotMatch(responses[2].result.content[0].text, /已关联来源会话/);
  const active = getActiveMemories(dir);
  const envLess = active.find((m) => m.summary.includes('绝不盲读'));
  assert.ok(envLess);
  assert.equal(Object.hasOwn(envLess, 'sourceConversationId'), false);

  // id 4: 非法格式跨 RPC 返回白名单明确报错
  assert.equal(responses[3].result.isError, true);
  assert.match(responses[3].result.content[0].text, /sourceConversationId 格式无效/);
});

test('S1-3 recallMemories(conversationId) 本地与 L3 回退的会话级克制关联提示与隐私脱敏', (t) => {
  const dir = makeTempDir(t, 'agy-s1-recall-conv-');
  const brainDir = makeTempDir(t, 'agy-s1-brain-');
  ensureStore(dir);

  const localConvId = '548c877f-cfa1-4d14-b748-0adab8392e42';
  const l3OnlyConvId = '22222222-3333-4444-5555-666666666666';
  const otherConvId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

  writeFakeTranscript(brainDir, localConvId, [
    {
      type: 'USER_INPUT',
      step_index: 0,
      created_at: '2026-12-22T10:00:00+08:00',
      content: '<USER_REQUEST>\n本地会话原话第一轮\n</USER_REQUEST>',
    },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      created_at: '2026-12-22T10:01:00+08:00',
      content: '好的，我们确认了四条结论。',
    },
  ]);
  upsertSession(dir, {
    conversationId: localConvId,
    workspace: 'ws-local',
    lastUserInput: '本地会话原话第一轮',
  });

  // 为本地会话写入：有效 + 被单条替代 + 被双分支替代 + 已遗忘（私密）
  const mValid = addMemory(dir, {
    workspace: 'ws-local',
    summary: '有效结论：保留纯文本账本',
    sourceConversationId: localConvId,
  });
  const mOldSingle = addMemory(dir, {
    workspace: 'ws-local',
    summary: '旧结论：单链已被替代',
    sourceConversationId: localConvId,
  });
  const mNewSingle = addMemory(dir, {
    workspace: 'ws-local',
    summary: '新结论：替代单链旧结论',
    supersedes: mOldSingle.record.id,
  });
  const mOldBranch = addMemory(dir, {
    workspace: 'ws-local',
    summary: '旧结论：多分支同时替代',
    sourceConversationId: localConvId,
  });
  const mBranch1 = addMemory(dir, {
    workspace: 'ws-local',
    summary: '分支新结论 1',
    supersedes: mOldBranch.record.id,
  });
  const mBranch2 = addMemory(dir, {
    workspace: 'ws-local',
    summary: '分支新结论 2',
    supersedes: mOldBranch.record.id,
  });
  const mBranchForgotten = addMemory(dir, {
    workspace: 'ws-local',
    summary: '已遗忘的第三分支替代者',
    supersedes: mOldBranch.record.id,
  });
  forgetMemory(dir, { id: mBranchForgotten.record.id, reason: '废弃该分支' });
  const mForgotten = addMemory(dir, {
    workspace: 'ws-local',
    summary: '绝密隐私内容不应在默认召回中泄露',
    sourceConversationId: localConvId,
  });
  forgetMemory(dir, { id: mForgotten.record.id, reason: '用户要求遗忘' });

  // 另一条无关会话的记忆，绝对不能被混入
  const mOther = addMemory(dir, {
    workspace: 'ws-other',
    summary: '其他会话的记录绝不应出现在本会话关联块',
    sourceConversationId: otherConvId,
  });

  // 1. 本地命中（测试前缀命中也能拿到唯一完整 resolvedId）+ includeForgotten=false
  const localOut = recallMemories(dir, {
    conversationId: localConvId.slice(0, 8),
    brainDir,
    includeSessions: false,
  });
  assert.match(localOut, /本地会话原话第一轮/);
  assert.match(
    localOut,
    /（会话级关联：仅表示该会话曾沉淀过以下记录，单条是否仍有效或已被后续替代以各自状态为准，不代表整段会话已作废）/
  );
  assert.match(localOut, new RegExp(`- ${mValid.record.id}｜有效结论：保留纯文本账本｜状态：有效`));
  assert.match(
    localOut,
    new RegExp(`- ${mOldSingle.record.id}｜旧结论：单链已被替代｜状态：已被 ${mNewSingle.record.id} 替代`)
  );
  assert.match(
    localOut,
    new RegExp(
      `- ${mOldBranch.record.id}｜旧结论：多分支同时替代｜状态：已被 ${mBranch1.record.id}, ${mBranch2.record.id} 替代`
    )
  );
  assert.doesNotMatch(localOut, new RegExp(mBranchForgotten.record.id));
  assert.match(localOut, new RegExp(`- ${mForgotten.record.id}｜已遗忘记录｜状态：已遗忘`));
  assert.doesNotMatch(localOut, /绝密隐私内容不应在默认召回中泄露/);
  assert.doesNotMatch(localOut, new RegExp(`- ${mOther.record.id}｜`));

  // 2. includeForgotten=true 时可展示原摘要并仍标记已遗忘
  const localOutWithForgotten = recallMemories(dir, {
    conversationId: localConvId,
    brainDir,
    includeForgotten: true,
    includeSessions: false,
  });
  assert.match(
    localOutWithForgotten,
    new RegExp(`- ${mForgotten.record.id}｜绝密隐私内容不应在默认召回中泄露｜状态：已遗忘`)
  );

  // 3. L3 归档回退场景（先归档再删掉本地 brain 目录，迫使 recall 回退 L3）
  const l3TranscriptPath = writeFakeTranscript(brainDir, l3OnlyConvId, [
    {
      type: 'USER_INPUT',
      step_index: 0,
      created_at: '2026-12-22T11:00:00+08:00',
      content: '<USER_REQUEST>\n副机 L3 会话原话证据\n</USER_REQUEST>',
    },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      created_at: '2026-12-22T11:01:00+08:00',
      content: '已沉淀到跨设备账本。',
    },
  ]);
  const syncRes = syncTranscriptToL3(dir, {
    conversationId: l3OnlyConvId,
    transcriptPath: l3TranscriptPath,
    workspace: 'ws-l3',
    brainDir,
  });
  assert.equal(syncRes.ok, true);
  assert.ok(syncRes.journalAdded > 0);
  // 移除本地 transcript，确认触发 L3 回退
  fs.rmSync(path.join(brainDir, l3OnlyConvId), { recursive: true, force: true });

  const l3MemActive = addMemory(dir, {
    workspace: 'ws-l3',
    summary: 'L3 关联有效结论',
    sourceConversationId: l3OnlyConvId,
  });
  const l3MemOld = addMemory(dir, {
    workspace: 'ws-l3',
    summary: 'L3 关联已替代结论',
    sourceConversationId: l3OnlyConvId,
  });
  const l3MemReplacement = addMemory(dir, {
    workspace: 'ws-l3',
    summary: 'L3 替代新结论',
    supersedes: l3MemOld.record.id,
  });
  const l3MemForgot = addMemory(dir, {
    workspace: 'ws-l3',
    summary: 'L3 关联敏感已遗忘内容',
    sourceConversationId: l3OnlyConvId,
  });
  forgetMemory(dir, { id: l3MemForgot.record.id });

  const l3Out = recallMemories(dir, {
    conversationId: l3OnlyConvId.slice(0, 8),
    brainDir,
    includeSessions: false,
  });
  assert.match(l3Out, /来源:L3归档/);
  assert.match(l3Out, /副机 L3 会话原话证据/);
  assert.match(l3Out, new RegExp(`- ${l3MemActive.record.id}｜L3 关联有效结论｜状态：有效`));
  assert.match(
    l3Out,
    new RegExp(`- ${l3MemOld.record.id}｜L3 关联已替代结论｜状态：已被 ${l3MemReplacement.record.id} 替代`)
  );
  assert.match(l3Out, new RegExp(`- ${l3MemForgot.record.id}｜已遗忘记录｜状态：已遗忘`));
  assert.doesNotMatch(l3Out, /L3 关联敏感已遗忘内容/);
});

test('S1-4 更正链防“剥洋葱”：C -> B -> A 探测、整链连带隐藏、excludeIds 保底与 undo 兼容', (t) => {
  // 场景 1：不开 cascadeSuperseded 隐藏 C，仅隐藏 C 并准确报告 resurfacedSuperseded = [B]
  {
    const dir = makeTempDir(t, 'agy-s1-chain-probe-');
    ensureStore(dir);
    const a = addMemory(dir, { workspace: 'ws-chain', summary: '第一版认知 A' });
    const b = addMemory(dir, { workspace: 'ws-chain', summary: '第二版认知 B', supersedes: a.record.id });
    const c = addMemory(dir, { workspace: 'ws-chain', summary: '第三版认知 C', supersedes: b.record.id });

    const { rows } = readAllMemoriesWithStats(dir);
    const probe = collectSupersededChain(rows, c.record.id, { cascadeSuperseded: false });
    assert.deepEqual(
      probe.resurfaced.map((r) => r.id),
      [b.record.id]
    );
    assert.deepEqual(probe.cascaded, []);
    assert.deepEqual(
      probe.allChain.map((r) => r.id),
      [b.record.id, a.record.id]
    );

    const fRes = forgetMemory(dir, { id: c.record.id, reason: 'C 已过时' });
    assert.equal(fRes.ok, true);
    assert.deepEqual(fRes.cascadedIds, []);
    assert.deepEqual(fRes.skippedExcludedIds, []);
    assert.deepEqual(
      fRes.resurfacedSuperseded.map((r) => r.id),
      [b.record.id]
    );

    // 活跃列表仅重浮 B，A 依然被未遗忘的 B 遮盖
    assert.deepEqual(
      getActiveMemories(dir).map((r) => r.id),
      [b.record.id]
    );

    // undo 恢复 C（忽略 cascadeSuperseded）
    const undoRes = forgetMemory(dir, { id: c.record.id, undo: true, cascadeSuperseded: true });
    assert.equal(undoRes.ok, true);
    assert.equal(undoRes.undo, true);
    assert.deepEqual(
      getActiveMemories(dir).map((r) => r.id),
      [c.record.id]
    );
  }

  // 场景 2：开启 cascadeSuperseded: true 隐藏 C -> 一次性隐藏 C、B、A，活跃列表 0 残留
  {
    const dir = makeTempDir(t, 'agy-s1-chain-cascade-');
    ensureStore(dir);
    const a = addMemory(dir, { workspace: 'ws-chain', summary: '第一版认知 A' });
    const b = addMemory(dir, { workspace: 'ws-chain', summary: '第二版认知 B', supersedes: a.record.id });
    const c = addMemory(dir, { workspace: 'ws-chain', summary: '第三版认知 C', supersedes: b.record.id });

    const fRes = forgetMemory(dir, { id: c.record.id, reason: '整条路线废弃', cascadeSuperseded: true });
    assert.equal(fRes.ok, true);
    assert.deepEqual(fRes.cascadedIds, [b.record.id, a.record.id]);
    assert.deepEqual(fRes.skippedExcludedIds, []);
    assert.deepEqual(fRes.resurfacedSuperseded, []);
    assert.deepEqual(getActiveMemories(dir), []);

    // 验证重放后的 forgotten 状态与连带原因
    const { rows } = readAllMemoriesWithStats(dir);
    for (const id of [c.record.id, b.record.id, a.record.id]) {
      const row = rows.find((r) => r.id === id);
      assert.equal(row.forgotten, true);
    }
    assert.match(rows.find((r) => r.id === b.record.id).forgottenReason, new RegExp(`链头 ${c.record.id}`));
    assert.match(rows.find((r) => r.id === a.record.id).forgottenReason, new RegExp(`链头 ${c.record.id}`));
  }

  // 场景 3：开启 cascadeSuperseded: true 且 excludeIds: [B前缀, 不存在前缀] -> C 隐藏，B 保底重浮，A 不被误伤
  {
    const dir = makeTempDir(t, 'agy-s1-chain-exclude-');
    ensureStore(dir);
    const a = addMemory(dir, { workspace: 'ws-chain', summary: '第一版认知 A' });
    const b = addMemory(dir, { workspace: 'ws-chain', summary: '第二版认知 B', supersedes: a.record.id });
    const c = addMemory(dir, { workspace: 'ws-chain', summary: '第三版认知 C', supersedes: b.record.id });

    const fRes = forgetMemory(dir, {
      id: c.record.id,
      cascadeSuperseded: true,
      excludeIds: [b.record.id.slice(0, 18), 'mem-not-exist-prefix'],
    });
    assert.equal(fRes.ok, true);
    assert.deepEqual(fRes.cascadedIds, []);
    assert.deepEqual(fRes.skippedExcludedIds, [b.record.id]);
    assert.deepEqual(
      fRes.resurfacedSuperseded.map((r) => r.id),
      [b.record.id]
    );

    // 活跃列表仅 B 重浮，且 A 仍未遗忘（受 B 遮盖）
    assert.deepEqual(
      getActiveMemories(dir).map((r) => r.id),
      [b.record.id]
    );
    const { rows } = readAllMemoriesWithStats(dir);
    assert.equal(rows.find((r) => r.id === c.record.id).forgotten, true);
    assert.equal(rows.find((r) => r.id === b.record.id).forgotten, false);
    assert.equal(rows.find((r) => r.id === a.record.id).forgotten, false);

    // 模糊 excludeIds 前缀命中多条记录应抛出明确错误
    assert.throws(
      () =>
        forgetMemory(dir, {
          id: b.record.id,
          cascadeSuperseded: true,
          excludeIds: ['mem-'],
        }),
      /excludeIds 前缀命中多条记忆/
    );
  }
});

test('S1-5 分叉保护（单层/深层）、环引用防死循环与敏感老 ID 级联脱敏', (t) => {
  // 1. 分叉保护：C -> B 且 D -> B，隐藏 C（false/true）绝不波及 B 且 B 不重浮
  {
    const dir = makeTempDir(t, 'agy-s1-branch-');
    ensureStore(dir);
    const b = addMemory(dir, { workspace: 'ws-branch', summary: '共享旧基线 B' });
    const c = addMemory(dir, { workspace: 'ws-branch', summary: '分支 C', supersedes: b.record.id });
    const d = addMemory(dir, { workspace: 'ws-branch', summary: '分支 D', supersedes: b.record.id });

    const { rows } = readAllMemoriesWithStats(dir);
    const pFalse = collectSupersededChain(rows, c.record.id, { cascadeSuperseded: false });
    const pTrue = collectSupersededChain(rows, c.record.id, { cascadeSuperseded: true });
    assert.deepEqual(pFalse.resurfaced, []);
    assert.deepEqual(pTrue.cascaded, []);
    assert.deepEqual(pTrue.resurfaced, []);

    const fRes = forgetMemory(dir, { id: c.record.id, cascadeSuperseded: true });
    assert.equal(fRes.ok, true);
    assert.deepEqual(fRes.cascadedIds, []);
    assert.deepEqual(fRes.resurfacedSuperseded, []);

    const activeIds = getActiveMemories(dir).map((r) => r.id);
    assert.deepEqual(activeIds, [d.record.id]);
    const afterRows = readAllMemoriesWithStats(dir).rows;
    assert.equal(afterRows.find((r) => r.id === b.record.id).forgotten, false);

    // 另一分支 C 已遗忘后，此时仅剩 D 保护 B；若再对已遗忘的 C 重复调用 cascadeSuperseded 绝不误伤；
    // 而当隐藏最后一个活跃保护者 D 时，B 会被正确识别为受波及并连带隐藏
    const dupC = forgetMemory(dir, { id: c.record.id, cascadeSuperseded: true });
    assert.equal(dupC.ok, true);
    assert.deepEqual(dupC.cascadedIds, []);
    assert.deepEqual(dupC.resurfacedSuperseded, []);

    const forgetD = forgetMemory(dir, { id: d.record.id, cascadeSuperseded: true });
    assert.equal(forgetD.ok, true);
    assert.deepEqual(forgetD.cascadedIds, [b.record.id]);
    assert.deepEqual(getActiveMemories(dir), []);
  }

  // 2. 深层分叉保护：C -> B -> A 且 D -> A，连带隐藏 C 只隐藏 B，绝不误伤受 D 保护的 A
  {
    const dir = makeTempDir(t, 'agy-s1-deep-branch-');
    ensureStore(dir);
    const a = addMemory(dir, { workspace: 'ws-branch', summary: '底层基线 A' });
    const b = addMemory(dir, { workspace: 'ws-branch', summary: '中间版本 B', supersedes: a.record.id });
    const c = addMemory(dir, { workspace: 'ws-branch', summary: '顶层版本 C', supersedes: b.record.id });
    const d = addMemory(dir, { workspace: 'ws-branch', summary: '独立活跃分支 D', supersedes: a.record.id });

    const fRes = forgetMemory(dir, { id: c.record.id, cascadeSuperseded: true });
    assert.equal(fRes.ok, true);
    assert.deepEqual(fRes.cascadedIds, [b.record.id]);
    assert.deepEqual(fRes.resurfacedSuperseded, []);
    assert.deepEqual(
      getActiveMemories(dir).map((r) => r.id),
      [d.record.id]
    );
    assert.equal(readAllMemoriesWithStats(dir).rows.find((r) => r.id === a.record.id).forgotten, false);
  }

  // 3. 环引用（手工构造 X -> Y -> X 与自环 Z -> Z）安全结束不死循环
  {
    const dir = makeTempDir(t, 'agy-s1-cycle-');
    ensureStore(dir);
    const legacyFile = path.join(dir, 'memories.jsonl');
    const cyclicRows = [
      { id: 'mem-cycle-x', ts: '2026-12-20T10:00:00+08:00', workspace: 'ws-cyc', summary: '节点 X', supersedes: 'mem-cycle-y', forgotten: false },
      { id: 'mem-cycle-y', ts: '2026-12-20T10:01:00+08:00', workspace: 'ws-cyc', summary: '节点 Y', supersedes: 'mem-cycle-x', forgotten: false },
      { id: 'mem-cycle-z', ts: '2026-12-20T10:02:00+08:00', workspace: 'ws-cyc', summary: '自环 Z', supersedes: 'mem-cycle-z', forgotten: false },
    ];
    fs.writeFileSync(legacyFile, cyclicRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const { rows } = readAllMemoriesWithStats(dir);
    const probeX = collectSupersededChain(rows, 'mem-cycle-x', { cascadeSuperseded: true });
    assert.deepEqual(
      probeX.cascaded.map((r) => r.id),
      ['mem-cycle-y']
    );
    const probeZ = collectSupersededChain(rows, 'mem-cycle-z', { cascadeSuperseded: true });
    assert.deepEqual(probeZ.cascaded, []);

    const fCycle = forgetMemory(dir, { id: 'mem-cycle-x', cascadeSuperseded: true });
    assert.equal(fCycle.ok, true);
    assert.deepEqual(fCycle.cascadedIds, ['mem-cycle-y']);
    const fSelf = forgetMemory(dir, { id: 'mem-cycle-z', cascadeSuperseded: true });
    assert.equal(fSelf.ok, true);
    assert.deepEqual(fSelf.cascadedIds, []);
  }

  // 4. 敏感老 ID 链连带隐藏：分片与返回值均走 publicMemoryId + targetIdEncoding: 'sha256'，零凭据泄露
  {
    const dir = makeTempDir(t, 'agy-s1-secret-chain-');
    ensureStore(dir);
    const oldSecretId = 'ghp_' + 'oldSecretChainValue1234'.slice(0, 24);
    const newSecretId = 'ghp_' + 'newSecretChainValue5678'.slice(0, 24);
    const legacy = path.join(dir, 'memories.jsonl');
    const records = [
      { id: oldSecretId, ts: '2026-12-20T09:00:00+08:00', workspace: 'old', summary: 'token=old_secret_val', forgotten: false },
      { id: newSecretId, ts: '2026-12-20T09:01:00+08:00', workspace: 'old', summary: 'token=new_secret_val', supersedes: oldSecretId, forgotten: false },
    ];
    fs.writeFileSync(legacy, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const activeBefore = getActiveMemories(dir);
    assert.equal(activeBefore.length, 1);
    const publicHeadId = activeBefore[0].id;
    assert.match(publicHeadId, /^mem-private-[a-f0-9]{64}$/);

    const fRes = forgetMemory(dir, { id: publicHeadId, cascadeSuperseded: true });
    assert.equal(fRes.ok, true);
    assert.equal(fRes.cascadedIds.length, 1);
    assert.match(fRes.cascadedIds[0], /^mem-private-[a-f0-9]{64}$/);
    assert.deepEqual(getActiveMemories(dir), []);

    const shardText = fs.readFileSync(path.join(dir, 'memories', `${getDeviceId(dir)}.jsonl`), 'utf8');
    assert.equal(shardText.includes(oldSecretId), false);
    assert.equal(shardText.includes(newSecretId), false);
    assert.equal(shardText.includes('old_secret_val'), false);
    assert.equal(shardText.includes('new_secret_val'), false);
    assert.match(shardText, /"targetIdEncoding":"sha256"/);
  }
});

test('S1-6 memory_dream(propose + apply + rollback): 准确探测 willResurface 与连带隐藏整链', (t) => {
  const dir = makeTempDir(t, 'agy-s1-dream-cascade-');
  ensureStore(dir);

  const a = addMemory(dir, { workspace: 'ws-dream', summary: '旧方案 A' });
  const b = addMemory(dir, { workspace: 'ws-dream', summary: '旧方案 B', supersedes: a.record.id });
  const c = addMemory(dir, { workspace: 'ws-dream', summary: '新方案 C', supersedes: b.record.id });

  // 1. 不开 cascadeSuperseded 起草提案：before.willResurface 须准确探测到 B（而非仅看 activeMemories 漏掉）
  const pWarn = proposeDreamActions(dir, [
    {
      kind: 'forget_memory',
      reason: '不再沿用该方向',
      payload: { targetId: c.record.id },
    },
  ]);
  assert.equal(pWarn.ok, true);
  assert.deepEqual(
    pWarn.created[0].before.willResurface.map((x) => x.id),
    [b.record.id]
  );
  assert.equal(pWarn.created[0].before.willCascade, undefined);
  assert.match(pWarn.created[0].title, /⚠️ 会重浮 1 条旧记录/);

  // 2. 开启 cascadeSuperseded: true 起草提案：before.willCascade 为 [B, A]，willResurface 为 []
  const pCascade = proposeDreamActions(dir, [
    {
      kind: 'forget_memory',
      reason: '整条方案链彻底废弃',
      payload: { targetId: c.record.id, cascadeSuperseded: true },
    },
  ]);
  assert.equal(pCascade.ok, true);
  assert.deepEqual(
    pCascade.created[0].before.willCascade.map((x) => x.id),
    [b.record.id, a.record.id]
  );
  assert.deepEqual(pCascade.created[0].before.willResurface, []);
  assert.match(pCascade.created[0].title, /连带隐藏 2 条/);

  // 3. 批准落盘连带隐藏提案，整条链一次性隐藏
  const applied = applyDreamProposals(dir, { proposalIds: [pCascade.created[0].id] });
  assert.equal(applied.ok, true);
  assert.equal(applied.applied.length, 1);
  assert.equal(applied.applied[0].result.cascadedCount, 2);
  assert.deepEqual(applied.applied[0].result.cascadedIds, [b.record.id, a.record.id]);
  assert.deepEqual(getActiveMemories(dir), []);

  // 4. 一键回滚后恢复 C 为活跃记录且 B/A 恢复未遗忘
  const rolled = rollbackDreamSnapshot(dir, { snapshotId: applied.snapshotId });
  assert.equal(rolled.ok, true);
  assert.deepEqual(
    getActiveMemories(dir).map((r) => r.id),
    [c.record.id]
  );

  // 5. 带 excludeIds 的连带隐藏提案：保底 B 重浮，A 不被误伤
  const pWithExclude = proposeDreamActions(dir, [
    {
      kind: 'forget_memory',
      reason: '撤回 C 但保底 B',
      payload: {
        targetId: c.record.id,
        cascadeSuperseded: true,
        excludeIds: [b.record.id.slice(0, 18)],
      },
    },
  ]);
  assert.deepEqual(pWithExclude.created[0].before.willCascade, []);
  assert.deepEqual(
    pWithExclude.created[0].before.willResurface.map((x) => x.id),
    [b.record.id]
  );
  const appliedEx = applyDreamProposals(dir, { proposalIds: [pWithExclude.created[0].id] });
  assert.equal(appliedEx.ok, true);
  assert.deepEqual(
    getActiveMemories(dir).map((r) => r.id),
    [b.record.id]
  );
  assert.equal(readAllMemoriesWithStats(dir).rows.find((r) => r.id === a.record.id).forgotten, false);
});

test('S1-7 memory_forget 与 memory_ui_forget MCP stdio 端到端提示与结构化字段校验', (t) => {
  const dir = makeTempDir(t, 'agy-s1-mcp-forget-');
  ensureStore(dir);

  // 链 1：用于 memory_forget 默认重浮提醒
  const a1 = addMemory(dir, { workspace: 'ws-mcp', summary: '链一旧版 A1' });
  const b1 = addMemory(dir, { workspace: 'ws-mcp', summary: '链一中版 B1', supersedes: a1.record.id });
  const c1 = addMemory(dir, { workspace: 'ws-mcp', summary: '链一新版 C1', supersedes: b1.record.id });

  // 链 2：用于 memory_forget cascadeSuperseded: true 整链隐藏
  const a2 = addMemory(dir, { workspace: 'ws-mcp', summary: '链二旧版 A2' });
  const b2 = addMemory(dir, { workspace: 'ws-mcp', summary: '链二中版 B2', supersedes: a2.record.id });
  const c2 = addMemory(dir, { workspace: 'ws-mcp', summary: '链二新版 C2', supersedes: b2.record.id });

  // 链 3：用于 memory_ui_forget cascadeSuperseded + excludeIds
  const a3 = addMemory(dir, { workspace: 'ws-mcp', summary: '链三旧版 A3' });
  const b3 = addMemory(dir, { workspace: 'ws-mcp', summary: '链三中版 B3', supersedes: a3.record.id });
  const c3 = addMemory(dir, { workspace: 'ws-mcp', summary: '链三新版 C3', supersedes: b3.record.id });

  const responses = runMcpCalls(dir, [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'memory_forget',
        arguments: { id: c1.record.id, reason: '先只隐藏链头测试重浮警告' },
      },
    },
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'memory_forget',
        arguments: { id: c2.record.id, reason: '整链废弃', cascadeSuperseded: true },
      },
    },
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'memory_ui_forget',
        arguments: {
          id: c3.record.id,
          reason: '面板保底 B3',
          cascadeSuperseded: true,
          excludeIds: [b3.record.id],
        },
      },
    },
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'memory_forget',
        arguments: {
          id: b1.record.id,
          cascadeSuperseded: true,
          excludeIds: ['mem-'],
        },
      },
    },
  ]);

  // id 1: memory_forget 重浮提醒
  const text1 = responses[0].result.content[0].text;
  assert.match(text1, /⚠️ 隐藏本条后将有 1 条旧替代记录重新浮回活跃列表：/);
  assert.match(text1, new RegExp(b1.record.id));
  assert.match(text1, /链一中版 B1/);
  assert.match(text1, /cascadeSuperseded: true/);
  assert.match(text1, /excludeIds/);

  // id 2: memory_forget 整链连带隐藏汇报
  const text2 = responses[1].result.content[0].text;
  assert.match(text2, /已连带隐藏整条更正链旧版本 2 条/);
  assert.match(text2, new RegExp(b2.record.id));
  assert.match(text2, new RegExp(a2.record.id));
  assert.doesNotMatch(text2, /⚠️ 隐藏本条后/);

  // id 3: memory_ui_forget structuredContent 字段完整
  const sc3 = responses[2].result.structuredContent;
  assert.equal(sc3.ok, true);
  assert.deepEqual(sc3.cascadedIds, []);
  assert.deepEqual(sc3.skippedExcludedIds, [b3.record.id]);
  assert.deepEqual(
    sc3.resurfacedSuperseded.map((r) => r.id),
    [b3.record.id]
  );

  // id 4: excludeIds 前缀歧义跨 RPC 返回白名单错误
  assert.equal(responses[3].result.isError, true);
  assert.match(responses[3].result.content[0].text, /excludeIds 前缀命中多条记忆/);

  // 补充验证 memory_dream(propose + apply) 经 MCP stdio 展示重浮风险与实际连带隐藏数量
  const a4 = addMemory(dir, { workspace: 'ws-mcp', summary: '链四旧版 A4' });
  const b4 = addMemory(dir, { workspace: 'ws-mcp', summary: '链四中版 B4', supersedes: a4.record.id });
  const c4 = addMemory(dir, { workspace: 'ws-mcp', summary: '链四新版 C4', supersedes: b4.record.id });
  const dreamRes = runMcpCalls(dir, [
    {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'memory_dream',
        arguments: {
          action: 'propose',
          proposals: [
            {
              kind: 'forget_memory',
              reason: 'MCP 清醒梦整链清理',
              payload: { targetId: c4.record.id, cascadeSuperseded: true },
            },
          ],
        },
      },
    },
    {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'memory_dream',
        arguments: { action: 'apply', applyAll: true },
      },
    },
  ]);
  assert.match(dreamRes[0].result.content[0].text, /连带隐藏 2 条/);
  assert.match(dreamRes[1].result.content[0].text, /实际连带隐藏 2 条旧版本/);
});
