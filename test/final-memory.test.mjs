import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { syncL3ToRclone } from '../lib/cloud.mjs';
import { extractL3ConversationExcerpt, queryL3Entries, readL3Cursors, searchL3Books, syncTranscriptToL3 } from '../lib/l3.mjs';

const conversationId = 'fixture-conversation';
const created_at = '2026-12-01T12:00:00Z';

function jsonl(rows) {
  return rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
}

function fixture(t, rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-final-memory-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const data = path.join(dir, 'ledger');
  const brainDir = path.join(dir, 'brain');
  const logs = path.join(brainDir, conversationId, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const transcriptPath = path.join(logs, 'transcript.jsonl');
  fs.writeFileSync(transcriptPath, jsonl(rows));
  const priorExtraRoots = process.env.AGY_MEMORY_L3_EXTRA_DIRS;
  delete process.env.AGY_MEMORY_L3_EXTRA_DIRS;
  t.after(() => {
    if (priorExtraRoots !== undefined) process.env.AGY_MEMORY_L3_EXTRA_DIRS = priorExtraRoots;
  });
  const options = { brainDir, conversationId, transcriptPath, l3Dir: data, deviceId: 'fixture-device' };
  const sync = () => syncTranscriptToL3(data, options);
  function shard(book) {
    const root = path.join(data, book, options.deviceId);
    return path.join(root, fs.readdirSync(root)[0]);
  }
  const readBook = (book) => fs.readFileSync(shard(book), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  return { data, logs, sync, shard, readBook };
}

test('迟到的完整正文可在旧游标之后补全，后续步骤照常写入并可检索', (t) => {
  const compact = { step_index: 0, type: 'PLANNER_RESPONSE', created_at,
    content: '摘要片段', thinking: '短', truncated_fields: ['content', 'thinking'] };
  const later = { step_index: 1, type: 'USER_INPUT', created_at, content: '后续用户原话' };
  const f = fixture(t, [compact, later]);
  const first = f.sync();
  assert.deepEqual([first.journalAdded, first.worksAdded, first.lastStepIndex], [2, 1, 1]);
  const journalPrefix = fs.readFileSync(f.shard('journal'));
  const worksPrefix = fs.readFileSync(f.shard('works'));
  assert.equal(f.sync().journalAdded, 0);
  const fullPath = path.join(f.logs, 'transcript_full.jsonl');
  fs.writeFileSync(fullPath, jsonl([{ ...compact, truncated_fields: ['thinking'], content: '完整版正文' }]));
  assert.equal(f.sync().lastStepIndex, 1);
  assert.equal(readL3Cursors(f.data).conversations[conversationId].pendingFull.length, 1);
  fs.writeFileSync(fullPath, jsonl([{ ...compact, truncated_fields: [], content: '完整版正文', thinking: '完整工作过程' }]));
  const cursor = path.join(f.data, 'l3-cursors.json');
  const beforeCommit = fs.readFileSync(cursor);
  f.sync();
  const committed = fs.readFileSync(f.shard('journal'));
  assert.deepEqual(committed.subarray(0, journalPrefix.length), journalPrefix);
  assert.deepEqual(fs.readFileSync(f.shard('works')).subarray(0, worksPrefix.length), worksPrefix);
  assert.equal(f.readBook('works').at(-1).thinking, '完整工作过程');
  fs.writeFileSync(cursor, beforeCommit); // 两册已成功追加，游标尚未提交。
  f.sync();
  assert.deepEqual(fs.readFileSync(f.shard('journal')), committed);
  assert.equal(f.readBook('works').length, 2);
  const secondRoot = path.join(f.data, 'second-copy');
  const secondShard = path.join(secondRoot, 'journal', 'fixture-device', path.basename(f.shard('journal')));
  fs.mkdirSync(path.dirname(secondShard), { recursive: true });
  fs.writeFileSync(secondShard, journalPrefix);
  const lookup = { l3Dir: secondRoot, extraL3Dirs: [f.data] };
  const journalView = queryL3Entries(f.data, { ...lookup, book: 'journal' });
  assert.deepEqual(journalView.items.map((r) => r.fullText).sort(), ['完整版正文', '后续用户原话'].sort());
  assert.equal(searchL3Books(f.data, { ...lookup, query: '摘要片段', books: 'journal' }).found, false);
  const worksView = queryL3Entries(f.data, { ...lookup, book: 'works' });
  assert.equal(worksView.items.length, 1);
  assert.match(worksView.items[0].fullText, /完整工作过程/);
  assert.equal(readL3Cursors(f.data).conversations[conversationId].pendingFull, undefined);
  assert.match(extractL3ConversationExcerpt(f.data, conversationId, { l3Dir: f.data }).excerpt, /完整版正文/);
  assert.equal(f.sync().journalAdded, 0);
});

test('结构化、序列化及命令行工具凭据在 works 落盘和旧分片展示时均隐藏', (t) => {
  const canary = 'fixture-sensitive-value';
  const args = {
    secret: canary, env: { APP_API_KEY: canary },
    headerJson: JSON.stringify({ 'x-api-key': canary }),
    argv: ['tool', '--verbose', '--password', canary, '--token=' + canary],
    command: 'tool --verbose --passphrase "' + canary + '" --output report',
    ordinary: '保留的正常值',
  };
  const f = fixture(t, [{ step_index: 0, type: 'PLANNER_RESPONSE', created_at,
    content: '正常答复', tool_calls: [{ name: 'fixture', args }] }]);
  f.sync();
  const written = fs.readFileSync(f.shard('works'), 'utf8');
  assert.ok(!written.includes(canary));
  assert.match(written, /保留的正常值/);
  const legacy = f.readBook('works')[0];
  legacy.stepIndex = 3;
  legacy.toolCalls[0].args = args;
  fs.appendFileSync(f.shard('works'), jsonl([legacy]));
  const view = queryL3Entries(f.data, { l3Dir: f.data, book: 'works' });
  assert.equal(view.items.length, 2);
  assert.ok(!JSON.stringify(view.items).includes(canary));
  assert.ok(!searchL3Books(f.data, { l3Dir: f.data, books: 'works' }).markdown.includes(canary));
});

test('同一步骤的不同日记原话都可查，相同副本只显示一次', (t) => {
  const f = fixture(t, [{ step_index: 0, type: 'USER_INPUT', created_at, content: '第一个版本' }]);
  f.sync();
  const original = f.readBook('journal')[0];
  fs.appendFileSync(f.shard('journal'), jsonl([{ ...original, text: '第二个版本' }, original]));
  const view = queryL3Entries(f.data, { l3Dir: f.data, book: 'journal' });
  assert.deepEqual(view.items.map((r) => r.fullText).sort(), ['第一个版本', '第二个版本'].sort());
  assert.equal(new Set(view.items.map((r) => r.key)).size, 2);
  const recall = searchL3Books(f.data, { l3Dir: f.data, books: 'journal' });
  assert.equal(recall.shownCount, 2);
  const excerpt = extractL3ConversationExcerpt(f.data, conversationId, { l3Dir: f.data });
  assert.match(excerpt.excerpt, /第一个版本/);
  assert.match(excerpt.excerpt, /第二个版本/);
});

test('USER_INPUT 中的字符串化 JSON 凭据写入 journal 与云出口同源脱敏且不误拦上传', (t) => {
  const secret = 'fixture-json-key';
  const payload = JSON.stringify({ env: { APP_API_KEY: secret }, note: '保留' });
  const f = fixture(t, [{ step_index: 0, type: 'USER_INPUT', created_at, content: payload }]);
  f.sync();
  const written = fs.readFileSync(f.shard('journal'), 'utf8');
  assert.ok(!written.includes(secret));
  const row = f.readBook('journal')[0];
  assert.equal(JSON.parse(row.text).env.APP_API_KEY, '[已隐藏]');
  const copies = [];
  const res = syncL3ToRclone({
    dataDir: f.data,
    l3Dir: f.data,
    remote: 'gdrive:AGY-Memory-L3',
    execRclone: (_bin, args) => {
      if (args[0] === 'copy') copies.push(args[2]);
      return { status: 0, stdout: args[0] === 'lsjson' ? '[]' : '{}' };
    },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(copies, ['gdrive:AGY-Memory-L3/journal']);
});
