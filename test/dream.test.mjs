import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
  upsertPreference,
  upsertProject,
} from '../lib/store.mjs';
import { readTopic, writeTopic } from '../lib/topics.mjs';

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

function applyAll(dir) {
  const result = applyDreamProposals(dir, { applyAll: true });
  assert.equal(result.ok, true, JSON.stringify(result.failed));
  const file = path.join(dir, 'dream-snapshots', result.snapshotId, 'manifest.json');
  return { ...result, file, manifest: JSON.parse(fs.readFileSync(file, 'utf8')) };
}

function tool(dir, name, args) {
  const run = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs')], {
    env: { ...process.env, AGY_MEMORY_HOME: dir }, encoding: 'utf8', timeout: 8000,
    input: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args } }) + '\n',
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout).result;
}

test('项目快照只恢复本次写入，保留之后新增的偏好、分片与主题', t => {
  const dir = makeTempDir(t);
  upsertProject(dir, { workspace: 'demo', summary: '原项目' });
  const before = readProjects(dir);
  proposeDreamActions(dir, [{ kind: 'update_project', payload: { workspace: 'demo', summary: '改项目' } }]);
  const { manifest, snapshotId } = applyAll(dir);
  assert.deepEqual(manifest.files.map(f => f.relPath), ['projects.md']);
  assert.equal(manifest.files[0].postSha256, createHash('sha256').update(readProjects(dir)).digest('hex'));
  const memory = addMemory(dir, { summary: '首次新增' }).record;
  upsertPreference(dir, { summary: '后来新增的偏好' });
  const topic = writeTopic(dir, { name: 'later', content: '新的主题' });
  const files = [topic.filePath, path.join(dir, 'preferences.md'), path.join(dir, 'memories', memory.deviceId + '.jsonl')];
  const contents = files.map(file => fs.readFileSync(file));
  const rolled = rollbackDreamSnapshot(dir, { snapshotId });
  assert.deepEqual(rolled.restoredFiles, ['projects.md']);
  assert.deepEqual(rolled.removedCreatedFiles, []);
  assert.equal(readProjects(dir), before);
  assert.deepEqual(files.map(file => fs.readFileSync(file)), contents);
});

test('后改分片、项目或缺少写后摘要时整批拒绝回滚，不动任何先验通过的文件', t => {
  const dir = makeTempDir(t);
  upsertProject(dir, { workspace: 'demo', summary: '原项目' });
  const memory = addMemory(dir, { summary: '原始记忆' }).record;
  proposeDreamActions(dir, [
    { kind: 'update_project', payload: { workspace: 'demo', summary: '已批' } },
    { kind: 'forget_memory', payload: { targetId: memory.id } },
  ]);
  const { file, manifest, snapshotId } = applyAll(dir);
  const approved = readProjects(dir);
  const shard = path.join(dir, 'memories', memory.deviceId + '.jsonl');
  const approvedShard = fs.readFileSync(shard);
  addMemory(dir, { summary: '后来追加' });
  const later = fs.readFileSync(shard);
  const res = tool(dir, 'memory_ui_dream_action', { action: 'rollback', snapshotId });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /\.dat.*手工比对/);
  assert.equal(readProjects(dir), approved);
  assert.deepEqual(fs.readFileSync(shard), later);
  fs.writeFileSync(shard, approvedShard);
  const project = path.join(dir, 'projects.md');
  fs.appendFileSync(project, '手写补充\n');
  assert.throws(() => rollbackDreamSnapshot(dir, { snapshotId }), /\.dat/);
  assert.equal(readProjects(dir), approved + '手写补充\n');
  fs.unlinkSync(project);
  assert.equal(tool(dir, 'memory_dream', { action: 'rollback', snapshotId }).isError, true);
  assert.equal(fs.existsSync(project), false);
  fs.writeFileSync(project, approved);
  delete manifest.files[0].postSha256;
  fs.writeFileSync(file, JSON.stringify(manifest));
  assert.throws(() => rollbackDreamSnapshot(dir, { snapshotId }), /\.dat/);
  assert.deepEqual(fs.readFileSync(shard), approvedShard);
  assert.equal(readProjects(dir), approved);
});

test('待审时手建同名页或别名页，覆盖和追加均按批准前的真实文件恢复', t => {
  for (const mode of ['replace', 'append']) {
    const dir = makeTempDir(t);
    proposeDreamActions(dir, [{ kind: 'fix_topic', payload: { name: 'guide', content: '批准稿', mode } }]);
    const topic = writeTopic(dir, { name: mode === 'append' ? 'manual' : 'guide', aliases: ['guide'], content: '手建稿' });
    const original = fs.readFileSync(topic.filePath);
    const { applied, snapshotId } = applyAll(dir);
    assert.equal(applied[0].result.created, false);
    assert.match(fs.readFileSync(topic.filePath, 'utf8'), /批准稿/);
    const result = rollbackDreamSnapshot(dir, { snapshotId });
    assert.deepEqual(result.restoredFiles, ['topics/' + path.basename(topic.filePath)]);
    assert.deepEqual(result.removedCreatedFiles, []);
    assert.deepEqual(fs.readFileSync(topic.filePath), original);
  }
});

test('真正的新页可撤销，手改后拒绝删除，重复回滚也不会误删同名新文件', t => {
  const dir = makeTempDir(t);
  proposeDreamActions(dir, [{ kind: 'fix_topic', payload: { name: 'new', content: '批准稿' } }]);
  const { applied, snapshotId } = applyAll(dir);
  assert.equal(applied[0].result.created, true);
  const file = path.join(dir, 'topics', 'new.md');
  const approved = fs.readFileSync(file);
  fs.appendFileSync(file, '用户补记');
  assert.throws(() => rollbackDreamSnapshot(dir, { snapshotId }), /\.dat/);
  assert.match(fs.readFileSync(file, 'utf8'), /用户补记/);
  fs.writeFileSync(file, approved);
  const result = rollbackDreamSnapshot(dir, { snapshotId });
  assert.deepEqual(result.restoredFiles, []);
  assert.deepEqual(result.removedCreatedFiles, ['topics/new.md']);
  assert.equal(fs.existsSync(file), false);
  fs.writeFileSync(file, approved);
  assert.throws(() => rollbackDreamSnapshot(dir, { snapshotId }), /已经回滚/);
  assert.deepEqual(fs.readFileSync(file), approved);
});

test('项目地图局部更新保留手写行与未传字段，同名异路径经 MCP 提示分名', t => {
  const dir = makeTempDir(t);
  upsertProject(dir, { workspace: 'Demo', summary: '旧摘要', workspacePath: 'C:/alpha/demo', detail: '已有经验' });
  const file = path.join(dir, 'projects.md');
  const manual = '<!-- 自定义 -->\r\n- **下一步**：手写\r\n\r\n## [旁支]\r\n- 随笔\r\n';
  fs.writeFileSync(file, readProjects(dir).replace(/\r?\n/g, '\r\n') + manual);
  assert.equal(upsertProject(dir, { workspace: 'demo', summary: '新摘要' }).ok, true);
  const raw = readProjects(dir);
  assert.ok(raw.endsWith(manual));
  const [first] = parseProjects(raw);
  assert.deepEqual([first.summary, first.detail, first.workspacePath], ['新摘要', '已有经验', 'C:/alpha/demo']);
  const args = { kind: 'project', workspacePath: 'C:/beta/demo', summary: '另一个项目' };
  const res = tool(dir, 'memory_remember', args);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /分名/);
  assert.equal(readProjects(dir), raw);
  assert.ok(!tool(dir, 'memory_remember', { ...args, workspace: '另一个 demo' }).isError);
  assert.equal(parseProjects(readProjects(dir)).at(-1).workspacePath, args.workspacePath);
});
