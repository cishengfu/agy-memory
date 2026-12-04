import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { commitImportData, parseImportMarkdown } from '../lib/import.mjs';
import { tokenizeText } from '../lib/text.mjs';
import { readTopic, writeTopic } from '../lib/topics.mjs';

function topicFixture(t, raw) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-topic-preserve-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const topics = path.join(dir, 'topics');
  fs.mkdirSync(topics);
  const file = path.join(topics, 'field-notes.md');
  fs.writeFileSync(file, raw, 'utf8');
  return { dir, file };
}

test('追加历史主题只改指定元数据，手写 Frontmatter、段落缩进和换行保留', t => {
  const body = '\r\n    第一行代码  \r\n    下一行\r\n\r\n';
  const header = [
    '\uFEFF---', 'title: Field Notes', '# 留给下一位读者',
    'source: 纸质笔记', 'aliases:', '  - old', '# 别名说明',
    'workspaces: ["first #1"]', 'pin: false', 'updated: 2024-06-12', '---',
  ].join('\r\n') + '\r\n';
  const { dir, file } = topicFixture(t, header + body);
  const result = writeTopic(dir, {
    name: 'old', mode: 'append', content: '补记 [[相关页]]',
    aliases: ['new'], workspaces: ['second'], pin: true,
  });
  assert.equal(result.action, 'updated');
  assert.equal(result.outLinks.some(link => link.raw === '相关页'), true);
  const after = fs.readFileSync(file, 'utf8');
  assert.ok(after.includes('# 留给下一位读者\r\nsource: 纸质笔记\r\n'));
  assert.ok(after.includes('  - old\r\n# 别名说明\r\n'));
  assert.ok(after.endsWith(body + '补记 [[相关页]]\r\n'));
  const parsed = readTopic(dir, 'new').topic;
  assert.deepEqual(parsed.aliases, ['old', 'new']);
  assert.deepEqual(parsed.workspaces, ['first #1', 'second']);
  assert.equal(parsed.pin, true);
  assert.match(parsed.updated, /^\d{4}-\d{2}-\d{2}$/);
});

test('导入追加无 Frontmatter 的 Markdown 保留首行、尾空格和已有备份', t => {
  const original = '    compute()\n\n手记保留双空格  \n';
  const { dir, file } = topicFixture(t, original);
  const backup = '上一次用户确认过的替换副本\n';
  fs.writeFileSync(file + '.bak', backup);
  const result = commitImportData(dir, {
    mode: 'topic',
    topic: { name: 'field-notes', mode: 'append', content: '新的批注' },
  });
  assert.equal(result.importedCount, 1);
  assert.ok(fs.readFileSync(file, 'utf8').includes(original + '\n新的批注\n'));
  assert.equal(fs.readFileSync(file + '.bak', 'utf8'), backup);
});

test('普通代码标识符、紧邻数字的 C++ 与带 # 的技术名均保留原有召回语义', () => {
  const source = 'ProjectSettings.Compilation_Mode-v2 3C++ C# C++ CLR9# 普通代码';
  const tokens = tokenizeText(source, ['dotnet-sdk']);
  for (const wanted of ['projectsettings.compilation_mode-v2', 'compilation', 'mode',
    'v2', 'c++', 'c#', 'clr9#', '普通', 'dotnet-sdk', '#dotnet-sdk']) {
    assert.ok(tokens.has(wanted), wanted);
  }
  assert.equal(tokens.has('projectsettings++'), false);
});

test('技术词扫描也消费无后缀标识符，避免在同一词中重新寻找起点', t => {
  // 在普通源码文本上直接观测扫描步进，不依赖脆弱的毫秒阈值。
  const source = 'ProjectSettings C++ PatchQueue9 C#';
  const scans = [];
  const matchAll = String.prototype.matchAll;
  t.mock.method(String.prototype, 'matchAll', function (pattern) {
    const iterator = matchAll.call(this, pattern);
    if (String(this) !== source.toLowerCase()) return iterator;
    const matches = Array.from(iterator);
    scans.push(matches.map(match => match[0]));
    return matches.values();
  });
  tokenizeText(source);
  const technicalScan = scans.find(words => words.includes('c++'));
  assert.deepEqual(technicalScan, ['projectsettings', 'c++', 'patchqueue9', 'c#']);
});

test('直接追加与面板往返均保留未指定的置顶状态，显式 false 取消置顶', t => {
  const { dir } = topicFixture(t, '---\ntitle: Field Notes\npin: true\n---\n原正文\n');
  const commit = topic => commitImportData(dir, { mode: 'topic', topic });
  commit({ name: 'Field Notes', mode: 'append', content: '新增说明' });
  assert.equal(readTopic(dir, 'Field Notes').topic.pin, true);

  const preview = markdown => parseImportMarkdown(markdown, { mode: 'topic', dataDir: dir }).topic;
  const implicit = preview('# Field Notes\n正文中的示例\npin: false');
  assert.equal(implicit.pin, true);
  commit(JSON.parse(JSON.stringify(implicit)));
  assert.equal(readTopic(dir, 'Field Notes').topic.pin, true);

  const explicit = preview('---\ntitle: Field Notes\npin: false\n---\n用户取消置顶');
  assert.equal(explicit.pin, false);
  commit(JSON.parse(JSON.stringify(explicit)));
  assert.equal(readTopic(dir, 'Field Notes').topic.pin, false);
  commit({ name: 'Field Notes', mode: 'append', content: '重新置顶', pin: true });
  assert.equal(readTopic(dir, 'Field Notes').topic.pin, true);
});
