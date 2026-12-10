import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { auditMemories } from '../lib/audit.mjs';
import {
  applyDreamProposals,
  getDreamStatus,
  proposeDreamActions,
  rejectDreamProposals,
  rollbackDreamSnapshot,
} from '../lib/dream.mjs';
import { buildSessionStartContext } from '../lib/inject.mjs';
import {
  addMemory,
  ensureStore,
  getActiveMemories,
  markAuditCompleted,
  parseProjects,
  readProjects,
  upsertProject,
} from '../lib/store.mjs';
import { readTopic } from '../lib/topics.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(t, prefix = 'agy-mem-dream-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('dream: 提案起草(只写草案与真实before) -> 强制校验 -> 快照落盘 -> SHA-256 完整性防篡改与一键回滚', (t) => {
  const dir = makeTempDir(t);
  ensureStore(dir);

  const longDetail = '历史架构演变与压测细节记录。'.repeat(30); // > 350 字
  upsertProject(dir, {
    workspace: 'ws-demo',
    summary: '项目当前主线进展',
    detail: longDetail,
  });

  const m1 = addMemory(dir, {
    workspace: 'ws-demo',
    summary: '发布流程需要先跑完整单元测试再打 tag 并更新变更日志',
    category: 'workflow',
    tags: ['release'],
  });
  const m2 = addMemory(dir, {
    workspace: 'ws-demo',
    summary: '发布流程务必先跑全量单元测试然后打 tag 和更新日志',
    category: 'workflow',
    tags: ['release'],
  });

  const beforeProjectsRaw = readProjects(dir);
  const beforeAudit = auditMemories(dir);
  assert.equal(beforeAudit.details.longProjectDetails.length, 1);

  // 1. 参数红线校验：超 350 字精简细节或不存在的工作区应拒绝起草
  assert.throws(
    () =>
      proposeDreamActions(dir, [
        {
          kind: 'sink_project_detail',
          payload: {
            workspace: 'ws-demo',
            detail: '长'.repeat(355),
            memories: [{ summary: '沉降记忆' }],
          },
        },
      ]),
    /仍超限/
  );
  assert.throws(
    () =>
      proposeDreamActions(dir, [
        {
          kind: 'update_project',
          payload: { workspace: 'ws-not-exist', summary: '新现状' },
        },
      ]),
    /未找到工作区/
  );

  // 2. 起草 3 条提案：项目细节沉降 + 重复记忆合并 + 新建跨区主题
  const proposed = proposeDreamActions(dir, [
    {
      kind: 'sink_project_detail',
      queueItemId: 'long-project:ws-demo',
      reason: '项目细节已超 350 字，沉降历史细节防覆写丢失',
      payload: {
        workspace: 'ws-demo',
        detail: '当前核心入口已稳定，历史压测与迁移细节已沉入长期记忆。',
        memories: [
          {
            summary: 'ws-demo 历史架构演变与压测关键结论归档',
            detail: '源自项目地图细节沉降',
            category: 'architecture',
            tags: ['ws-demo'],
          },
        ],
      },
    },
    {
      kind: 'merge_memory',
      reason: '合并两条高相似发布流程记忆',
      payload: {
        workspace: 'ws-demo',
        supersedesId: m1.record.id,
        forgetIds: [m2.record.id],
        keepSummary: '发版铁律：先跑全量单元测试，再打 tag 并更新变更日志',
        category: 'workflow',
      },
    },
    {
      kind: 'fix_topic',
      reason: '沉淀发版规范跨区主题',
      payload: {
        name: '发版规范',
        content: '- 发版前先跑全量测试再打 tag（来源:[ws-demo]）',
        workspaces: ['ws-demo'],
      },
    },
  ]);

  assert.equal(proposed.ok, true);
  assert.equal(proposed.created.length, 3);
  assert.equal(proposed.created[0].before.detailLength, longDetail.length);
  // 起草阶段绝不修改正式账本
  assert.equal(readProjects(dir), beforeProjectsRaw);
  assert.equal(getActiveMemories(dir).length, 2);

  // 3. 未传 proposalIds 且未传 applyAll 应拒绝落盘
  assert.throws(() => applyDreamProposals(dir, {}), /请显式指定/);

  // 4. 批准落盘前，检查开场哨兵能检测到待审提案
  markAuditCompleted(dir, new Date('2026-12-10T10:00:00+08:00'));
  const sentinelWithPending = buildSessionStartContext(dir, {
    cwd: 'ws-demo',
    includeAuditReminder: true,
    now: new Date('2026-12-10T12:00:00+08:00'),
  });
  assert.match(sentinelWithPending, /\[清醒梦哨兵\]/);
  assert.match(sentinelWithPending, /有 3 条清醒梦整理提案待审阅/);

  // 5. 批准落盘全部 3 条提案
  const applyRes = applyDreamProposals(dir, {
    proposalIds: proposed.created.map((p) => p.id),
    now: new Date('2026-12-10T12:05:00+08:00'),
  });
  assert.equal(applyRes.ok, true);
  assert.equal(applyRes.applied.length, 3);
  assert.equal(applyRes.failed.length, 0);
  assert.ok(applyRes.snapshotId);

  // 验证落盘效果：项目细节 <=350、体检超长项目归零、活跃记忆为 2（1条沉降 + 1条合并）、主题已创建
  const projAfter = parseProjects(readProjects(dir)).find((p) => p.workspace === 'ws-demo');
  assert.ok(projAfter.detail.length <= 350);
  assert.equal(auditMemories(dir).details.longProjectDetails.length, 0);
  assert.equal(getActiveMemories(dir).length, 2);
  assert.equal(readTopic(dir, '发版规范').found, true);

  // 落盘后待审提案为 0，哨兵恢复静默
  const sentinelQuiet = buildSessionStartContext(dir, {
    cwd: 'ws-demo',
    includeAuditReminder: true,
    now: new Date('2026-12-10T12:10:00+08:00'),
  });
  assert.doesNotMatch(sentinelQuiet, /\[清醒梦哨兵\]/);

  // 6. 防篡改测试：若快照内备份文件被意外改坏，SHA-256 校验应中止回滚
  const snapFile = path.join(dir, 'dream-snapshots', applyRes.snapshotId, 'files', 'f-000.dat');
  const origSnapBytes = fs.readFileSync(snapFile);
  fs.writeFileSync(snapFile, Buffer.from('corrupted'), { mode: 0o600 });
  assert.throws(() => rollbackDreamSnapshot(dir, { snapshotId: applyRes.snapshotId }), /校验和不一致/);
  // 恢复快照完好字节后执行正常一键回滚
  fs.writeFileSync(snapFile, origSnapBytes, { mode: 0o600 });

  const rbRes = rollbackDreamSnapshot(dir, { snapshotId: applyRes.snapshotId });
  assert.equal(rbRes.ok, true);
  assert.equal(readProjects(dir), beforeProjectsRaw);
  assert.equal(getActiveMemories(dir).length, 2);
  assert.equal(readTopic(dir, '发版规范').found, false);
  const statusAfterRb = getDreamStatus(dir);
  assert.ok(statusAfterRb.proposals.every((p) => p.status === 'rolled_back'));
});

test('dream: 同源提案自动替代旧 pending + 驳回提案 + MCP 子进程端到端调用', (t) => {
  const dir = makeTempDir(t, 'agy-mem-dream-mcp-');
  ensureStore(dir);
  upsertProject(dir, {
    workspace: 'ws-mcp',
    summary: 'MCP 端到端测试工作区',
    detail: '测'.repeat(380),
  });

  // 同源 queueItemId 二次起草自动替代旧 pending
  const p1 = proposeDreamActions(dir, [
    {
      kind: 'update_project',
      queueItemId: 'long-project:ws-mcp',
      payload: { workspace: 'ws-mcp', summary: '第一版', detail: '短细节 1' },
    },
  ]);
  const p2 = proposeDreamActions(dir, [
    {
      kind: 'update_project',
      queueItemId: 'long-project:ws-mcp',
      payload: { workspace: 'ws-mcp', summary: '第二版', detail: '短细节 2' },
    },
  ]);
  assert.equal(p2.pendingCount, 1);
  const rej = rejectDreamProposals(dir, [p2.created[0].id], { reason: '暂不修改' });
  assert.equal(rej.pendingCount, 0);
  assert.equal(p1.created.length, 1);

  // 通过真实 MCP server 子进程走完整 memory_dream + memory_ui_* 调用链
  const mcpScript = path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs');
  const env = { ...process.env, NODE_OPTIONS: '', AGY_MEMORY_HOME: dir };
  const rpcCalls = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_dream', arguments: { action: 'maintain', dryRun: false } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memory_dream', arguments: { action: 'status' } } },
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'memory_dream',
        arguments: {
          action: 'propose',
          proposals: [
            {
              kind: 'sink_project_detail',
              queueItemId: 'long-project:ws-mcp',
              payload: {
                workspace: 'ws-mcp',
                detail: '精简后细节',
                memories: [{ summary: 'MCP 沉降记忆测试' }],
              },
            },
          ],
        },
      },
    },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'memory_ui_dream_status', arguments: {} } },
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'memory_ui_dream_action', arguments: { action: 'apply', applyAll: true } } },
    { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'memory_ui_dream_action', arguments: { action: 'rollback' } } },
  ];

  const run = spawnSync(process.execPath, [mcpScript], {
    input: rpcCalls.map((r) => JSON.stringify(r)).join('\n') + '\n',
    encoding: 'utf8',
    timeout: 8000,
    env,
  });
  assert.equal(run.status, 0, run.stderr);
  const responses = run.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  assert.equal(responses.length, 7);

  // id 2: maintain 成功
  assert.match(responses[1].result.content[0].text, /执行完成/);
  // id 3: status 显示活跃待办
  assert.match(responses[2].result.content[0].text, /long-project:ws-mcp/);
  // id 4: propose 生成待审提案
  assert.match(responses[3].result.content[0].text, /已生成 \*\*1\*\* 条清醒梦待审提案/);
  // id 5: ui status 返回结构化 pendingProposalCount = 1
  assert.equal(responses[4].result.structuredContent.pendingProposalCount, 1);
  // id 6: ui apply 落盘成功
  assert.equal(responses[5].result.structuredContent.ok, true);
  assert.equal(responses[5].result.structuredContent.status.pendingProposalCount, 0);
  // id 7: ui rollback 成功还原
  assert.equal(responses[6].result.structuredContent.ok, true);
  assert.equal(parseProjects(readProjects(dir)).find((p) => p.workspace === 'ws-mcp').detail.length, 380);
});
