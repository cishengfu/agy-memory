import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildDashboardSnapshot } from '../lib/dashboard.mjs';
import { commitImportData, parseImportMarkdown } from '../lib/import.mjs';
import { getActiveMemories } from '../lib/store.mjs';
import { readTopic, writeTopic } from '../lib/topics.mjs';

function tempStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-import-boundary-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('MCP 导入失败返回可操作的中文提示，原主题保留', t => {
  const server = fileURLToPath(new URL('../scripts/mcp-server.mjs', import.meta.url));
  function call(dir, name, args) {
    const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
    const child = spawnSync(process.execPath, [server], { cwd: dir,
      env: { ...process.env, HOME: dir, USERPROFILE: dir, AGY_MEMORY_HOME: dir },
      input: JSON.stringify(request) + '\n', encoding: 'utf8', timeout: 5000 });
    assert.equal(child.status, 0, child.stderr);
    const { result } = JSON.parse(child.stdout);
    assert.equal(result.isError, true);
    return result.content[0].text;
  }
  const unreadable = tempStore(t);
  fs.writeFileSync(path.join(unreadable, 'topics'), '隔离样本');
  assert.match(call(unreadable, 'memory_ui_import_preview', { mode: 'topic', markdown: '# 主题\n正文' }),
    /无法核对已有主题，请检查主题目录后重新预览/);
  const ledger = tempStore(t);
  const original = writeTopic(ledger, { name: '导入目标', content: '保留这段正文' });
  const bytes = fs.readFileSync(original.filePath);
  assert.match(call(ledger, 'memory_ui_import_commit', { mode: 'topic',
    topic: { name: '导入目标', content: '候选正文', willOverwrite: false } }),
    /预览后出现了同名主题，请重新预览后确认/);
  assert.deepEqual(fs.readFileSync(original.filePath), bytes);
});

test('批量导入先遮蔽跨行内容，保留同批正常项与本来已遮蔽的文字', t => {
  const dir = tempStore(t);
  const marker = 'Only-A-Fixture-Not-Key-Material';
  const text = [
    '- [workflow] 常规检查 #检查',
    '- 值班资料 — -----BEGIN PRIVATE KEY-----',
    '  ' + marker,
    '  -----END PRIVATE KEY-----',
    '- 原始示例 token=[已隐藏]',
  ].join('\n');
  const preview = parseImportMarkdown(text, { mode: 'memories' });
  assert.equal(preview.validCount, 2);
  assert.deepEqual(preview.items.map(row => row.hasSecret), [false, true, false]);
  assert.ok(!JSON.stringify(preview).includes(marker));
  const res = commitImportData(dir, { mode: 'memories', items: preview.items });
  assert.equal(res.importedCount, 2);
  assert.equal(res.skippedSecrets, 1);
  assert.deepEqual(getActiveMemories(dir).map(r => r.summary).sort(),
    ['常规检查', '原始示例 token=[已隐藏]'].sort());
});

test('工作区来自行首或默认参数时，预览同样标记含凭据的条目', () => {
  const workspace = 'token=MockWorkspaceValue';
  for (const [markdown, options] of [
    ['- [' + workspace + '] 检查', { mode: 'memories' }],
    ['- 检查', { mode: 'memories', defaultWorkspace: workspace }],
    ['# 检查\n正文', { mode: 'topic', defaultWorkspace: workspace }],
  ]) {
    const p = parseImportMarkdown(markdown, options);
    assert.equal(p.secretBlockedCount, 1);
    assert.equal(p.validCount, 0);
    assert.ok(!JSON.stringify(p).includes('MockWorkspaceValue'));
  }
});

test('明确赋值的中文或带 #、& 的密码被拦截，正常中文说明和布尔配置可以导入', t => {
  const dir = tempStore(t);
  const fields = [
    ['password=#MockOnly&尾部', '#MockOnly&尾部'],
    ['口令=演示Fixture42', '演示Fixture42'],
    ['{"password": "纯合成中文样本"}', '纯合成中文样本'],
  ];
  for (const [value, marker] of fields) {
    const p = parseImportMarkdown('- 配置示例 ' + value, { mode: 'memories' });
    assert.equal(p.secretBlockedCount, 1);
    assert.ok(!JSON.stringify(p).includes(marker));
    assert.throws(() => commitImportData(dir, { mode: 'memories', items: [{ summary: value }] }), /凭据/);
  }
  const safe = parseImportMarkdown('- 密码：严禁落盘，仅内存态持有\n- secret=true', { mode: 'memories' });
  assert.equal(safe.validCount, 2);
  assert.equal(commitImportData(dir, { mode: 'memories', items: safe.items }).importedCount, 2);
});

test('主题预览不暴露链接的派生名，提交带拦截标记的预览保留原文', t => {
  const dir = tempStore(t);
  const existing = writeTopic(dir, { name: '回归主题', content: '原始正文' });
  const original = fs.readFileSync(existing.filePath);
  const fixture = 'DemoOnlyWikiValue';
  const p = parseImportMarkdown('# 回归主题\n参考 [[password: ' + fixture + ']] 和 [[普通页]]', {
    mode: 'topic', dataDir: dir,
  });
  assert.equal(p.secretBlockedCount, 1);
  assert.ok(!JSON.stringify(p).toLowerCase().includes(fixture.toLowerCase()));
  assert.deepEqual(p.topic.outLinks, [{ raw: '普通页', slug: '普通页' }]);
  assert.throws(() => commitImportData(dir, { mode: 'topic', topic: p.topic }), /凭据/);
  assert.deepEqual(fs.readFileSync(existing.filePath), original);
});

test('主题查重暂时失败时要求重新预览，恢复后提示覆盖', t => {
  const dir = tempStore(t);
  writeTopic(dir, { name: '同步主题', content: '原始正文' });
  const readDir = fs.readdirSync;
  const fault = t.mock.method(fs, 'readdirSync', function (p, ...opts) {
    if (p === path.join(dir, 'topics')) throw new Error('模拟读目录失败');
    return readDir.call(this, p, ...opts);
  });
  const preview = () => parseImportMarkdown('# 同步主题\n新正文', { mode: 'topic', dataDir: dir });
  assert.throws(preview, /重新预览/);
  fault.mock.restore();
  assert.equal(preview().topic.willOverwrite, true);
});

test('新建预览后出现同名页时保留其原文，重新预览可以照常确认覆盖', t => {
  const dir = tempStore(t);
  const markdown = '# 共享笔记\n待导入正文';
  const preview = () => parseImportMarkdown(markdown, { mode: 'topic', dataDir: dir }).topic;
  const initial = preview();
  assert.equal(initial.willOverwrite, false);
  const existing = writeTopic(dir, { name: '共享笔记', content: '期间新增的正文' });
  const original = fs.readFileSync(existing.filePath);
  assert.throws(() => commitImportData(dir, { mode: 'topic', topic: initial }), /重新预览/);
  assert.deepEqual(fs.readFileSync(existing.filePath), original);
  const confirmed = preview();
  assert.equal(confirmed.willOverwrite, true);
  assert.equal(commitImportData(dir, { mode: 'topic', topic: confirmed }).importedCount, 1);
  assert.deepEqual(fs.readFileSync(existing.filePath + '.bak'), original);
});

test('旧主题的派生命名在快照和详情中遮蔽，通过面板 ID 可回读、更新并逐字保留备份', t => {
  const dir = tempStore(t);
  const topics = path.join(dir, 'topics');
  fs.mkdirSync(topics);
  const value = 'DemoOnlyMixedValue';
  const name = 'password: ' + value;
  const file = path.join(topics, 'password-' + value.toLowerCase() + '.md');
  const bytes = Buffer.from('---\r\ntitle: ' + name + '\r\n---\r\n\r\n参考 [[token: ' + value + ']] 和 [[普通页]]\r\n');
  fs.writeFileSync(file, bytes);
  const snap = buildDashboardSnapshot(dir);
  assert.ok(!JSON.stringify(snap).toLowerCase().includes(value.toLowerCase()));
  const slug = snap.topics[0].slug;
  const detail = readTopic(dir, slug);
  assert.equal(detail.found, true);
  assert.equal(readTopic(dir, name).topic.slug, slug);
  assert.deepEqual(detail.resolvedOutLinks.map(l => l.slug), ['普通页']);
  const result = writeTopic(dir, { name: slug, content: '更新正文' });
  assert.equal(result.action, 'updated');
  assert.equal(result.filePath, file);
  assert.deepEqual(fs.readFileSync(file + '.bak'), bytes);
  const oldDiskSlug = path.basename(file, '.md');
  assert.equal(readTopic(dir, oldDiskSlug).topic.slug, slug);
  const oldPreview = parseImportMarkdown('# ' + oldDiskSlug + '\n再次更新', { mode: 'topic', dataDir: dir });
  assert.equal(oldPreview.topic.willOverwrite, true);
  assert.ok(!JSON.stringify(oldPreview).toLowerCase().includes(value.toLowerCase()));
  const previous = fs.readFileSync(file);
  const byOldId = commitImportData(dir, { mode: 'topic', topic: { name: oldDiskSlug, content: '再次更新' } });
  assert.equal(byOldId.results[0].action, 'updated');
  assert.equal(byOldId.results[0].slug, slug);
  assert.ok(!JSON.stringify(byOldId).toLowerCase().includes(value.toLowerCase()));
  assert.deepEqual(fs.readFileSync(file + '.bak'), previous);
});
