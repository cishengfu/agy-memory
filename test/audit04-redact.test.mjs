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

test('Slice 1A: --flag 与环境变量反引号边界保留、JSON 字符串短路不破坏结构，且单次脱敏严格幂等', t => {
  const mdFlag = '`gemini-api configure --api-key "secret"` saves';
  const mdFlagR1 = redactFields(mdFlag);
  const mdFlagR2 = redactFields(mdFlagR1);
  assert.equal(mdFlagR1, '`gemini-api configure --api-key [已隐藏]` saves');
  assert.equal(mdFlagR2, mdFlagR1);

  const mdEnv = '`export GEMINI_API_KEY=secret`';
  const mdEnvR1 = redactFields(mdEnv);
  const mdEnvR2 = redactFields(mdEnvR1);
  assert.equal(mdEnvR1, '`export GEMINI_API_KEY=[已隐藏]`');
  assert.equal(mdEnvR2, mdEnvR1);

  // 占位符与已脱敏标记在 --flag 后保持原样不误伤定界符
  assert.equal(redactText('`tool --api-key <your-key>`'), '`tool --api-key <your-key>`');
  assert.equal(redactText('`tool --api-key none`'), '`tool --api-key none`');
  assert.equal(redactText('`curl --cookie=sid=abc123`'), '`curl --cookie=[已隐藏]`');

  // 嵌套 JSON 字符串（含反引号与 --api-key）单次脱敏后仍为合法 JSON 且二次完全幂等
  const nestedJson = '{"token":"abc","doc":"`gemini-api configure --api-key \\"def\\"`","env":"`export GEMINI_API_KEY=xyz`"}';
  const jsonR1 = redactFields(nestedJson);
  const jsonR2 = redactFields(jsonR1);
  assert.equal(jsonR2, jsonR1);
  const parsed = JSON.parse(jsonR1);
  assert.equal(parsed.token, '[已隐藏]');
  assert.equal(parsed.doc, '`gemini-api configure --api-key [已隐藏]`');
  assert.equal(parsed.env, '`export GEMINI_API_KEY=[已隐藏]`');

  // 对象键名携带已知密钥前缀时同步脱敏且幂等
  const keyObj = { ['sk-' + 'AbCdEf1234567890GhIj']: 'ok' };
  const keyObjR1 = redactFields(keyObj);
  const keyObjR2 = redactFields(keyObjR1);
  assert.deepEqual(keyObjR1, { '[已隐藏]': 'ok' });
  assert.deepEqual(keyObjR2, keyObjR1);

  // Command output:\n 包装 JSON（非裸 JSON 走 redactText）、bash -c 转义引号、单引号转义与紧贴反引号/引号边界
  const assertMaskAndIdempotent = (input, expected) => {
    const r1 = redactFields(input);
    const r2 = redactFields(r1);
    assert.equal(r1, expected);
    assert.equal(r2, r1);
    assert.equal(redactText(input), expected);
    assert.equal(redactText(r1), r1);
  };

  const wrappedCmdOutput =
    'Command exited with code 0.\n\nCommand output:\n' +
    '{"args":"tool --api-key \\"secret-a\\" --verbose","env":"API_KEY=\\"secret-b\\"","out":"curl --cookie=\\"sid=secret-c\\""}';
  const expectedWrappedCmdOutput =
    'Command exited with code 0.\n\nCommand output:\n' +
    '{"args":"tool --api-key [已隐藏] --verbose","env":"API_KEY=[已隐藏]","out":"curl --cookie=[已隐藏]"}';
  assertMaskAndIdempotent(wrappedCmdOutput, expectedWrappedCmdOutput);
  assert.ok(!expectedWrappedCmdOutput.includes('secret-'));
  assert.deepEqual(JSON.parse(expectedWrappedCmdOutput.split('Command output:\n')[1]), {
    args: 'tool --api-key [已隐藏] --verbose',
    env: 'API_KEY=[已隐藏]',
    out: 'curl --cookie=[已隐藏]',
  });

  assertMaskAndIdempotent(
    'bash -c "tool --api-key \\"secret\\""',
    'bash -c "tool --api-key [已隐藏]"'
  );
  assertMaskAndIdempotent(
    'bash -c "tool --api-key \\\'secret\\\'"',
    'bash -c "tool --api-key [已隐藏]"'
  );
  assertMaskAndIdempotent(
    'bash -c "API_KEY=\\"secret\\" node app.js"',
    'bash -c "API_KEY=[已隐藏] node app.js"'
  );
  assertMaskAndIdempotent(
    'bash -c "curl --cookie=\\"sid=secret\\""',
    'bash -c "curl --cookie=[已隐藏]"'
  );
  assertMaskAndIdempotent(
    "tool --api-key='sec\\'ret' --verbose",
    'tool --api-key=[已隐藏] --verbose'
  );
  assertMaskAndIdempotent('`--api-key secret`', '`--api-key [已隐藏]`');
  assertMaskAndIdempotent('`--cookie sid=secret`', '`--cookie [已隐藏]`');
  assertMaskAndIdempotent(
    'Output: {"args": "--password secret"}',
    'Output: {"args": "--password [已隐藏]"}'
  );

  // 转义引号内的非凭据占位符与文件路径，以及非边界复合词保持原样不误伤
  assertMaskAndIdempotent(
    'bash -c "tool --api-key \\"none\\""',
    'bash -c "tool --api-key \\"none\\""'
  );
  assertMaskAndIdempotent(
    'bash -c "tool --api-key \\"<your-key>\\""',
    'bash -c "tool --api-key \\"<your-key>\\""'
  );
  assertMaskAndIdempotent(
    'bash -c "curl --cookie=\\"cookies.txt\\""',
    'bash -c "curl --cookie=\\"cookies.txt\\""'
  );
  assertMaskAndIdempotent('foo--token secret', 'foo--token secret');
  assertMaskAndIdempotent('fix-bug=1', 'fix-bug=1');

  // 端到端闭环：经 syncTranscriptToL3 写入 works/ 的 JSON 字符串与 Command output 包装输出，可直接通过 syncL3ToRclone 脱敏复检不误拦
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-1a-idempotent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'ledger');
  const brainDir = path.join(root, 'brain');
  const convId = 'slice1a-idempotent-session';
  const logs = path.join(brainDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const transcriptPath = path.join(logs, 'transcript.jsonl');
  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({
        step_index: 0,
        type: 'GENERIC',
        created_at: '2026-12-08T02:00:00Z',
        content: nestedJson,
      }),
      JSON.stringify({
        step_index: 1,
        type: 'GENERIC',
        created_at: '2026-12-08T02:01:00Z',
        content: wrappedCmdOutput,
      }),
    ].join('\n') + '\n',
    'utf8'
  );
  const syncRes = syncTranscriptToL3(dataDir, {
    conversationId: convId,
    brainDir,
    transcriptPath,
    l3Dir: dataDir,
    deviceId: 'test-device',
  });
  assert.equal(syncRes.worksAdded, 2);
  const worksShard = path.join(dataDir, 'works', 'test-device', fs.readdirSync(path.join(dataDir, 'works', 'test-device'))[0]);
  assert.ok(!fs.readFileSync(worksShard, 'utf8').includes('secret-'));

  const uploaded = [];
  const cloudRes = syncL3ToRclone({
    dataDir,
    l3Dir: dataDir,
    remote: 'fixture:archive',
    execRclone: (_bin, args) => {
      if (args[0] === 'copy') uploaded.push(args[2]);
      return { status: 0, stdout: args[0] === 'lsjson' ? '[]' : '{}' };
    },
  });
  assert.equal(cloudRes.ok, true);
  assert.deepEqual(uploaded, ['fixture:archive/works']);
});

test('Slice 2C: 含逗号凭据值、截断未闭引号与 JSON 重复键脱敏无残留且严格幂等', () => {
  const commaCmd = 'cli --password=ABC,FixtureTail42 --user=alice';
  const r1 = redactFields(commaCmd);
  assert.equal(r1, 'cli --password=[已隐藏] --user=alice');
  assert.equal(redactFields(r1), r1);

  const unclosed = 'cli --api-key "FixtureOpen42';
  const u1 = redactFields(unclosed);
  assert.equal(u1.includes('FixtureOpen42'), false);
  assert.equal(u1, 'cli --api-key [已隐藏]');
  assert.equal(redactFields(u1), u1);

  const dupJson = '{"token":"FixtureFirst","token":"[已隐藏]"}';
  const d1 = redactFields(dupJson);
  assert.equal(d1.includes('FixtureFirst'), false);
  assert.deepEqual(JSON.parse(d1), { token: '[已隐藏]' });
  assert.equal(redactFields(d1), d1);
});
