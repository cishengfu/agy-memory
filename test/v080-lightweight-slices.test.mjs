import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { auditMemories, HEALTH_STATUS } from '../lib/audit.mjs';
import { commitImportData, parseImportMarkdown } from '../lib/import.mjs';
import { evaluateRecallGates, recallMemories, selectAdaptiveHits } from '../lib/recall.mjs';
import { redactText, sanitizeQueryPreview } from '../lib/redact.mjs';
import {
  addMemory,
  atomicRenameSync,
  computeMemoryContentHash,
  ensureStore,
  forgetMemory,
  getActiveMemories,
  getActiveTombstoneHashes,
  isTombstonedMemory,
} from '../lib/store.mjs';
import { tokenizeText } from '../lib/text.mjs';

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mem-v080-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('4E-1 切片①：凭据脱敏补齐 hf_/xoxb-/JWT/sk_live_，技术词白名单防误杀，查询预览隐藏邮箱与手机号', () => {
  const hf = 'hf_' + 'AbCdEf1234567890GhIjKl';
  const slack = 'xoxb-' + '1234567890-abcdef123456';
  const stripe = 'sk_live_' + '9876543210abcdef1234';
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.sig_abcdef1234567890';

  const masked = redactText(`keys: ${hf} ${slack} ${stripe} ${jwt}`);
  assert.ok(!masked.includes(hf));
  assert.ok(!masked.includes(slack));
  assert.ok(!masked.includes(stripe));
  assert.ok(!masked.includes(jwt));

  // 技术说明词与尖括号占位符不被误杀
  const docs = [
    'Use Bearer authentication for API requests.',
    'Header: Authorization: Bearer <token>',
    'Docs: Authorization: Bearer authentication flow',
    'Config example: api_key=<your_api_key>',
  ];
  for (const line of docs) {
    assert.equal(redactText(line), line);
  }

  // 查询预览额外隐藏邮箱与手机号
  const preview = sanitizeQueryPreview(
    `联系 alice@example.com 或 13812345678，携带 ${hf}`
  );
  assert.ok(!preview.includes('alice@example.com'));
  assert.ok(!preview.includes('13812345678'));
  assert.ok(!preview.includes(hf));
  assert.match(preview, /\[已隐藏邮箱\]/);
  assert.match(preview, /\[已隐藏手机号\]/);
  assert.match(preview, /\[已隐藏\]/);

  // Cookie / Set-Cookie 凭据脱敏与技术占位放行
  const cookieMasked = redactText('Cookie: session=abc999xyz; csrf=token123\nSet-Cookie: sid=topsecret; HttpOnly');
  assert.ok(!cookieMasked.includes('abc999xyz'));
  assert.ok(!cookieMasked.includes('topsecret'));
  assert.equal(redactText('Header: Cookie: <cookie>'), 'Header: Cookie: <cookie>');
});

test('4E-2 切片②：保留技术符号 C++/C#，三道召回闸门按真实胜出者计算 margin，0.35 尾噪截断与严格静默', (t) => {
  // 1. C++ 与 C# 分词及内容指纹绝不碰撞
  const cppTokens = tokenizeText('C++ 内存对齐指南');
  const csTokens = tokenizeText('C# 内存对齐指南');
  assert.equal(cppTokens.has('c++'), true);
  assert.equal(cppTokens.has('c#'), false);
  assert.equal(csTokens.has('c#'), true);
  assert.equal(csTokens.has('c++'), false);

  const hCpp = computeMemoryContentHash({ workspace: 'ws', summary: 'C++ 内存模型' });
  const hCs = computeMemoryContentHash({ workspace: 'ws', summary: 'C# 内存模型' });
  assert.notEqual(hCpp, hCs);

  // 2. 假阳性 scored[0] 被 coverage 淘汰时，margin 必须按真实胜出者计算而非被淘汰者
  const gateRes = evaluateRecallGates(
    [
      { score: 9.5, coverage: 0.1, totalEffective: 3, exactTermHits: 0 }, // 假阳性高分低覆盖，将被闸门②淘汰
      { score: 8.8, coverage: 0.9, totalEffective: 3, exactTermHits: 2 }, // 真实胜出者
      { score: 4.0, coverage: 0.6, totalEffective: 3, exactTermHits: 1 }, // 次优候选（与真实胜出者分差很大）
    ],
    { totalCorpus: 12, strictMargin: true }
  );
  assert.equal(gateRes.passed.length, 2);
  assert.equal(gateRes.passed[0].score, 8.8);

  // 3. 低分差双峰非独峰在 strictMargin 下静默返回空；高覆盖独峰放行
  const fuzzyBlocked = evaluateRecallGates(
    [
      { score: 5.0, coverage: 0.45, totalEffective: 3, exactTermHits: 1 },
      { score: 4.9, coverage: 0.45, totalEffective: 3, exactTermHits: 1 },
    ],
    { totalCorpus: 6, strictMargin: true }
  );
  assert.equal(fuzzyBlocked.passed.length, 0);
  assert.equal(fuzzyBlocked.blockedBy, 'margin');

  const soloPeakPass = evaluateRecallGates(
    [
      { score: 5.0, coverage: 0.85, totalEffective: 3, exactTermHits: 2 },
      { score: 4.9, coverage: 0.40, totalEffective: 3, exactTermHits: 1 },
    ],
    { totalCorpus: 6, strictMargin: true }
  );
  assert.equal(soloPeakPass.passed.length, 2);

  // 4. 自适应 0.35 尾部截断
  const adaptive = selectAdaptiveHits(
    [
      { id: '1', score: 10 },
      { id: '2', score: 6 },
      { id: '3', score: 4 },
      { id: '4', score: 2 },
      { id: '5', score: 1 },
    ],
    { minLimit: 2, maxLimit: 8, scoreRatio: 0.35 }
  );
  assert.deepEqual(
    adaptive.map((x) => x.id),
    ['1', '2', '3']
  );

  // 5. 端到端 strict gating 无关问句返回空串（0 字节静默）且 C++/C# 检索互不串台
  const dir = makeTempDir(t);
  ensureStore(dir);
  addMemory(dir, { workspace: 'lang', summary: 'C++ RAII 析构时自动释放资源', tags: ['c++'] });
  addMemory(dir, { workspace: 'lang', summary: 'C# using 语句实现 IDisposable 释放', tags: ['c#'] });

  const silentOut = recallMemories(dir, {
    query: '请问 今天 晚饭 吃什么 比较好',
    gating: 'strict',
    includeSessions: false,
  });
  assert.equal(silentOut, '');

  const cppOut = recallMemories(dir, { query: 'C++', gating: 'strict', includeSessions: false });
  assert.match(cppOut, /RAII/);
  assert.doesNotMatch(cppOut, /IDisposable/);
});

test('4E-3 切片③：防复活墓碑拦截二次导入与 undo 解除、5 维只读健康探针、Windows 原子写退避重试', (t) => {
  const dir = makeTempDir(t);
  ensureStore(dir);

  // 1. 防复活墓碑：写入 -> 遗忘 -> 二次导入被拦截 -> undo 后解除拦截
  const added = addMemory(dir, {
    workspace: 'proj-tomb',
    category: 'lesson',
    summary: '已废弃旧方案：全量轮询脚本',
    detail: '消耗过多 CPU',
  });
  forgetMemory(dir, { id: added.record.id, reason: '已升级为事件驱动' });

  assert.equal(
    isTombstonedMemory(dir, {
      workspace: 'proj-tomb',
      summary: '已废弃旧方案：全量轮询脚本',
      detail: '消耗过多 CPU',
    }),
    true
  );
  assert.equal(getActiveTombstoneHashes(dir).size, 1);

  const importMd = [
    '- [lesson] [proj-tomb] 已废弃旧方案：全量轮询脚本 — 消耗过多 CPU',
    '- [decision] [proj-tomb] 全新有效决策：采用 fs.watch 监听变更',
  ].join('\n');
  const preview = parseImportMarkdown(importMd, { mode: 'memories', dataDir: dir });
  assert.equal(preview.tombstoneBlockedCount, 1);
  assert.equal(preview.validCount, 1);
  assert.equal(preview.items[0].tombstoneBlocked, true);

  const committed = commitImportData(dir, { mode: 'memories', items: preview.items });
  assert.equal(committed.importedCount, 1);
  assert.equal(committed.skippedTombstones, 1);
  assert.equal(
    getActiveMemories(dir).some((m) => m.summary.includes('全量轮询脚本')),
    false
  );

  // rejectTombstoned=true 直接拒绝 addMemory 重写
  assert.throws(
    () =>
      addMemory(dir, {
        workspace: 'proj-tomb',
        summary: '已废弃旧方案：全量轮询脚本',
        detail: '消耗过多 CPU',
        rejectTombstoned: true,
      }),
    /遗忘墓碑拦截/
  );

  // undo 恢复后墓碑指纹自动退出集合
  forgetMemory(dir, { id: added.record.id, undo: true });
  assert.equal(getActiveTombstoneHashes(dir).size, 0);

  // 2. 五维只读健康探针（严格 readOnly: true, userDataModified: false，文件零修改）
  const beforeFiles = new Map();
  for (const name of ['preferences.md', 'projects.md', 'memories.jsonl', 'sessions.jsonl', 'state.json']) {
    const fp = path.join(dir, name);
    beforeFiles.set(name, fs.readFileSync(fp, 'utf8'));
  }

  const report = auditMemories(dir);
  assert.equal(report.summary.readOnly, true);
  assert.equal(report.summary.userDataModified, false);
  assert.equal(report.details.healthProbes.length, 5);
  assert.deepEqual(
    report.details.healthProbes.map((p) => p.id),
    ['storage', 'budget', 'tombstones', 'lineage', 'topics']
  );
  assert.equal(report.details.healthProbes.find((p) => p.id === 'topics').status, HEALTH_STATUS.PENDING);
  assert.equal(report.details.healthProbes.find((p) => p.id === 'tombstones').status, HEALTH_STATUS.OK);
  assert.match(report.markdown, /五维只读健康探针/);

  for (const [name, content] of beforeFiles.entries()) {
    assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), content);
  }

  // 3. Windows 原子写退避重试：模拟前 2 次 EPERM / EBUSY，第 3 次成功
  let attempts = 0;
  const srcFile = path.join(dir, 'atomic-src.tmp');
  const destFile = path.join(dir, 'atomic-dest.txt');
  fs.writeFileSync(srcFile, 'payload-v080', 'utf8');

  atomicRenameSync(srcFile, destFile, {
    delaysMs: [1, 2, 3],
    renameFn: (a, b) => {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error('locked');
        err.code = 'EPERM';
        throw err;
      }
      if (attempts === 2) {
        const err = new Error('busy');
        err.code = 'EBUSY';
        throw err;
      }
      fs.renameSync(a, b);
    },
  });
  assert.equal(attempts, 3);
  assert.equal(fs.readFileSync(destFile, 'utf8'), 'payload-v080');
});
