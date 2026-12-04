import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { syncL3ToRclone } from '../lib/cloud.mjs';
import { parseImportMarkdown } from '../lib/import.mjs';
import { syncTranscriptToL3 } from '../lib/l3.mjs';
import { redactFields, redactText } from '../lib/redact.mjs';
import { addMemory } from '../lib/store.mjs';

const fixtureValue = 'fixture-value-04';
const note = '响应信息 {"Set-Cookie": "sid=' + fixtureValue + '; HttpOnly", "status": "ready"}';
const command = 'curl -H "Cookie: sid=' + fixtureValue + '" --output local.txt';
const expectedCommand = 'curl -H "Cookie: [已隐藏]" --output local.txt';

test('自由文本中的凭据头和 Cookie 参数脱敏，空头与相邻记录各自保留', () => {
  assert.equal(redactText(note), '响应信息 {"Set-Cookie": "[已隐藏]", "status": "ready"}');
  assert.equal(redactText(command), expectedCommand);
  assert.equal(redactText(expectedCommand), expectedCommand);
  assert.equal(redactText('设置 Cookie: \r\n保留这段文字'), '设置 Cookie: \r\n保留这段文字');
  assert.equal(redactText('Authorization: Bearer authentication flow'), 'Authorization: Bearer authentication flow');
  assert.equal(redactText('Authorization: none'), 'Authorization: none');
  assert.equal(redactText('Authorization: optional'), 'Authorization: optional');
  assert.equal(redactText('Authorization: required'), 'Authorization: required');
  assert.equal(redactText('Authorization: Token ' + fixtureValue), 'Authorization: Token [已隐藏]');
  assert.equal(redactText('curl --cookie "sid=' + fixtureValue + '" --verbose'), 'curl --cookie [已隐藏] --verbose');
  assert.equal(redactText('curl --cookie=sid=' + fixtureValue + ' --verbose'), 'curl --cookie=[已隐藏] --verbose');
  assert.equal(redactText('curl --cookie=cookies.txt --verbose'), 'curl --cookie=cookies.txt --verbose');
  assert.deepEqual(redactFields(['curl', '-b', 'sid=' + fixtureValue]), ['curl', '-b', '[已隐藏]']);
  assert.equal(redactText('curl -b cookies.txt'), 'curl -b cookies.txt');
  const preview = parseImportMarkdown('- ' + note + '\n- 正常记录', { mode: 'memories' });
  assert.equal(preview.secretBlockedCount, 1);
  assert.equal(preview.validCount, 1);
  assert.ok(!JSON.stringify(preview).includes(fixtureValue));
});

test('写入保障覆盖记忆入口、L3 日记及工作记录，云出口保留旧明文分片', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-04-header-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'ledger');
  assert.throws(() => addMemory(dataDir, { summary: note }), /凭据/);
  const brainDir = path.join(root, 'brain');
  const conversationId = 'audit04-session';
  const logs = path.join(brainDir, conversationId, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const transcriptPath = path.join(logs, 'transcript.jsonl');
  const params = { conversationId, brainDir, transcriptPath, l3Dir: dataDir, deviceId: 'test-device' };
  const rows = [
    { step_index: 0, type: 'USER_INPUT', content: note },
    { step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'fixture', args: { command } }] },
  ].map(row => ({ ...row, created_at: '2026-12-04T02:00:00Z' }));
  fs.writeFileSync(transcriptPath, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const result = syncTranscriptToL3(dataDir, params);
  assert.equal(result.journalAdded, 1);
  assert.equal(result.worksAdded, 1);
  const shard = book => path.join(dataDir, book, params.deviceId, fs.readdirSync(path.join(dataDir, book, params.deviceId))[0]);
  assert.ok(!fs.readFileSync(shard('journal'), 'utf8').includes(fixtureValue));
  assert.equal(JSON.parse(fs.readFileSync(shard('works'), 'utf8')).toolCalls[0].args.command, expectedCommand);

  const legacy = JSON.stringify({ text: note }) + '\n';
  fs.writeFileSync(shard('journal'), legacy);
  const copied = [];
  const execRclone = (_bin, args) => {
    if (args[0] === 'copy') copied.push(args[2]);
    return { status: 0, stdout: args[0] === 'lsjson' ? '[]' : '{}' };
  };
  assert.throws(() => syncL3ToRclone({ dataDir, l3Dir: dataDir, remote: 'fixture:archive', execRclone }),
    e => e.code === 'L3_UPLOAD_WITHHELD');
  assert.deepEqual(copied, ['fixture:archive/works']);
  assert.equal(fs.readFileSync(shard('journal'), 'utf8'), legacy);
});
