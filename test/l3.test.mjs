import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_DATA_GITIGNORE,
  ensureDataGitignore,
  ensureStore,
  getDeviceId,
  readLedgerConfig,
} from '../lib/store.mjs';
import {
  extractL3ConversationExcerpt,
  readL3Cursors,
  resolveL3Root,
  resolveL3SearchRoots,
  searchL3Books,
  syncTranscriptToL3,
} from '../lib/l3.mjs';
import { recallMemories } from '../lib/recall.mjs';
import { deriveDefaultL3Remote, syncL3ToRclone } from '../lib/cloud.mjs';
import { backupLedger, buildScheduleHint } from '../scripts/backup.mjs';
import { runAutoBackup } from '../scripts/auto-backup.mjs';
import { backfillBrainToL3 } from '../scripts/l3-backfill.mjs';
import { omittedEntry } from '../lib/archive.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const testProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-l3-test-'));
for (const name of Object.keys(process.env)) {
  if (/^(?:GIT_|AGY_MEMORY_|RCLONE_)/i.test(name)) delete process.env[name];
}
Object.assign(process.env, {
  HOME: testProfile,
  USERPROFILE: testProfile,
  TZ: 'Asia/Shanghai',
  AGY_MEMORY_HOME: path.join(testProfile, 'default-ledger'),
  AGY_MEMORY_BRAIN_DIR: path.join(testProfile, 'brain'),
});
after(() => fs.rmSync(testProfile, { recursive: true, force: true }));

function makeTempDir(prefix = 'l3-case-') {
  return fs.mkdtempSync(path.join(testProfile, prefix));
}

function writeTranscript(brainDir, convId, compactRows, fullRows = null) {
  const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const compactPath = path.join(logsDir, 'transcript.jsonl');
  fs.writeFileSync(
    compactPath,
    compactRows.map((r) => JSON.stringify(r)).join('\n') + '\n',
    'utf8'
  );
  if (fullRows) {
    const fullPath = path.join(logsDir, 'transcript_full.jsonl');
    fs.writeFileSync(
      fullPath,
      fullRows.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8'
    );
  }
  return compactPath;
}

test('L3 护栏: ensureStore 与老用户 .gitignore 幂等补齐 + backup 排除 L3 目录', () => {
  const dir = makeTempDir('l3-guard-');
  const dest = makeTempDir('l3-backup-dest-');
  try {
    // 模拟老用户已有精简版 .gitignore（含自定义规则，不含 L3 规则）
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.gitignore'), 'state.json\ncustom-ignore.txt\n', 'utf8');
    ensureStore(dir);
    const gitignore = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
    assert.match(gitignore, /custom-ignore\.txt/);
    assert.match(gitignore, /^journal\/$/m);
    assert.match(gitignore, /^works\/$/m);
    assert.match(gitignore, /^l3-cursors\.json$/m);

    // 再次补齐应无重复行
    const changedAgain = ensureDataGitignore(dir);
    assert.equal(changedAgain, false);
    assert.match(DEFAULT_DATA_GITIGNORE, /journal\//);

    // omittedEntry 与 backupLedger 均不得打包 L3
    assert.equal(omittedEntry(['journal', 'd-1', '2026-12-01.jsonl'], false), true);
    assert.equal(omittedEntry(['works', 'd-1', '2026-12-01.jsonl'], false), true);
    assert.equal(omittedEntry(['l3-cursors.json'], false), true);

    fs.mkdirSync(path.join(dir, 'journal', 'dev1'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'journal', 'dev1', '2026-12-01.jsonl'), '{"text":"secret"}\n', 'utf8');
    fs.mkdirSync(path.join(dir, 'works', 'dev1'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'works', 'dev1', '2026-12-01.jsonl'), '{"content":"work"}\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'l3-cursors.json'), '{"schemaVersion":1,"conversations":{}}\n', 'utf8');

    const backupRes = backupLedger({ dataDir: dir, dest });
    assert.equal(backupRes.ok, true);
    const tarList = spawnSync('tar', ['-tzf', backupRes.archivePath], { encoding: 'utf8' });
    assert.equal(tarList.status, 0);
    assert.equal(/journal|works|l3-cursors\.json/.test(tarList.stdout), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dest, { recursive: true, force: true });
  }
});

test('L3 双册分流: transcript_full 补全不截断、凭据脱敏、本地时区分片与游标增量幂等', () => {
  const dataDir = makeTempDir('l3-split-data-');
  const brainDir = makeTempDir('l3-split-brain-');
  try {
    ensureStore(dataDir);
    const convId = 'conv-l3-split-1';
    const longPrompt = '请实现双册归档。' + 'A'.repeat(3200) + ' 密钥 sk-TESTSECRETKEY1234567890';
    const longToolOut = 'TOOL_OUTPUT_' + 'B'.repeat(4000) + ' password=SuperSecretPass123!';

    const compactRows = [
      {
        step_index: 0,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        created_at: '2026-12-01T16:30:00Z', // 东八区为 2026-12-02 00:30:00
        content: `<USER_REQUEST>\n${longPrompt.slice(0, 200)}...\n</USER_REQUEST>`,
        truncated_fields: ['content'],
      },
      {
        step_index: 1,
        type: 'SYSTEM_MESSAGE',
        source: 'SYSTEM_SDK',
        created_at: '2026-12-01T16:30:01Z',
        content: '系统注入噪音不应写入 works 或 journal',
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        model: 'gemini-4-neon-high',
        created_at: '2026-12-01T16:30:05Z',
        thinking: '先思考如何拆解',
        tool_calls: [{ name: 'run_command', args: { token: 'ghp_1234567890abcdefghij' } }],
      },
      {
        step_index: 3,
        type: 'GENERIC',
        source: 'MODEL',
        created_at: '2026-12-01T16:30:10Z',
        content: longToolOut.slice(0, 120),
        truncated_fields: ['content'],
      },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        model: 'gemini-4-neon-high',
        created_at: '2026-12-01T16:30:20Z',
        content: '已完成 L3 归档落盘。',
      },
    ];

    const fullRows = [
      { ...compactRows[0], content: `<USER_REQUEST>\n${longPrompt}\n</USER_REQUEST>`, truncated_fields: undefined },
      compactRows[1],
      compactRows[2],
      { ...compactRows[3], content: longToolOut, truncated_fields: undefined },
      compactRows[4],
    ];

    const tPath = writeTranscript(brainDir, convId, compactRows, fullRows);
    const res1 = syncTranscriptToL3(dataDir, {
      conversationId: convId,
      transcriptPath: tPath,
      workspace: 'l3-proj',
      workspacePath: 'C:/work/l3-proj',
      brainDir,
    });

    assert.equal(res1.ok, true);
    assert.equal(res1.journalAdded, 2);
    assert.equal(res1.worksAdded, 2);
    assert.equal(res1.lastStepIndex, 4);

    const devId = getDeviceId(dataDir);
    // 2026-12-01T16:30Z -> Asia/Shanghai 2026-12-02
    const jFile = path.join(dataDir, 'journal', devId, '2026-12-02.jsonl');
    const wFile = path.join(dataDir, 'works', devId, '2026-12-02.jsonl');
    assert.equal(fs.existsSync(jFile), true);
    assert.equal(fs.existsSync(wFile), true);

    const jRows = fs.readFileSync(jFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(jRows.length, 2);
    assert.equal(jRows[0].role, 'user');
    assert.equal(jRows[0].text.includes('A'.repeat(3200)), true);
    assert.equal(jRows[0].text.includes('sk-TESTSECRETKEY1234567890'), false);
    assert.equal(jRows[0].text.includes('[已隐藏]'), true);
    assert.equal(jRows[1].role, 'assistant');
    assert.equal(jRows[1].model, 'gemini-4-neon-high');
    assert.equal(jRows[1].text, '已完成 L3 归档落盘。');

    const wRows = fs.readFileSync(wFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(wRows.length, 2);
    assert.equal(wRows[0].type, 'PLANNER_RESPONSE');
    assert.equal(wRows[0].toolCalls[0].args.token, '[已隐藏]');
    assert.equal(wRows[1].type, 'GENERIC');
    assert.equal(wRows[1].content.includes('B'.repeat(4000)), true);
    assert.equal(wRows[1].content.includes('SuperSecretPass123!'), false);

    // 重复同步幂等 0 新增
    const res2 = syncTranscriptToL3(dataDir, {
      conversationId: convId,
      transcriptPath: tPath,
      workspace: 'l3-proj',
      brainDir,
    });
    assert.equal(res2.journalAdded, 0);
    assert.equal(res2.worksAdded, 0);

    // 追加新 step 后仅增量写新条
    compactRows.push({
      step_index: 5,
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      created_at: '2026-12-01T16:35:00Z',
      content: '<USER_REQUEST>继续第 2 轮</USER_REQUEST>',
    });
    writeTranscript(brainDir, convId, compactRows, fullRows);
    const res3 = syncTranscriptToL3(dataDir, {
      conversationId: convId,
      transcriptPath: tPath,
      workspace: 'l3-proj',
      brainDir,
    });
    assert.equal(res3.journalAdded, 1);
    assert.equal(res3.worksAdded, 0);
    assert.equal(res3.lastStepIndex, 5);
    assert.equal(readL3Cursors(dataDir).conversations[convId].lastStepIndex, 5);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});

test('L3 检索与跨机回退: recallMemories 默认零触碰、books 切片控量、convId 跨设备回退与外部 SSD 目录', () => {
  const dataDir = makeTempDir('l3-recall-data-');
  const ssdDir = makeTempDir('l3-recall-ssd-');
  const brainDir = makeTempDir('l3-recall-brain-');
  try {
    ensureStore(dataDir);
    fs.writeFileSync(
      path.join(dataDir, 'config.json'),
      JSON.stringify({ l3ExtraDirs: [ssdDir] }),
      'utf8'
    );
    assert.equal(readLedgerConfig(dataDir).l3ExtraDirs[0], ssdDir);
    assert.equal(resolveL3Root(dataDir), dataDir);
    assert.equal(resolveL3SearchRoots(dataDir).includes(ssdDir), true);

    // 在本机写入一天 journal + works，在模拟随身萌娘 SSD 写入另一台设备的 journal
    fs.mkdirSync(path.join(dataDir, 'journal', 'main-pc'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'works', 'main-pc'), { recursive: true });
    fs.mkdirSync(path.join(ssdDir, 'journal', 'sub-laptop'), { recursive: true });

    const longAns = '详细解答：' + '哈基米双册档案正文'.repeat(120);
    fs.writeFileSync(
      path.join(dataDir, 'journal', 'main-pc', '2026-12-01.jsonl'),
      JSON.stringify({
        schemaVersion: 1,
        ts: '2026-12-01T10:00:00+08:00',
        stepIndex: 0,
        convId: 'conv-local-01',
        workspace: 'alpha',
        deviceId: 'main-pc',
        role: 'user',
        model: '',
        text: '请问普通检索会触发 L3 吗？',
      }) +
        '\n' +
        JSON.stringify({
          schemaVersion: 1,
          ts: '2026-12-01T10:01:00+08:00',
          stepIndex: 1,
          convId: 'conv-local-01',
          workspace: 'alpha',
          deviceId: 'main-pc',
          role: 'assistant',
          model: 'gemini-4-neon-high',
          text: longAns,
        }) +
        '\n',
      'utf8'
    );

    fs.writeFileSync(
      path.join(dataDir, 'works', 'main-pc', '2026-12-01.jsonl'),
      JSON.stringify({
        schemaVersion: 1,
        ts: '2026-12-01T10:00:30+08:00',
        stepIndex: 2,
        convId: 'conv-local-01',
        workspace: 'alpha',
        deviceId: 'main-pc',
        type: 'GENERIC',
        content: '执行构建脚本 build-ui 发生 EPERM 错误堆栈',
      }) + '\n',
      'utf8'
    );

    fs.writeFileSync(
      path.join(ssdDir, 'journal', 'sub-laptop', '2026-11-30.jsonl'),
      JSON.stringify({
        schemaVersion: 1,
        ts: '2026-11-30T21:15:00+08:00',
        stepIndex: 0,
        convId: 'conv-remote-xyz789',
        workspace: 'beta',
        deviceId: 'sub-laptop',
        role: 'user',
        model: '',
        text: '在副机上拍板使用 1TB 随身萌娘 SSD 挂载外部档案。',
      }) + '\n',
      'utf8'
    );

    // 1. 默认不传 books 时绝不触碰 L3
    const defaultRecall = recallMemories(dataDir, { query: '哈基米双册档案正文', brainDir });
    assert.equal(defaultRecall.includes('L3 原话归档检索'), false);

    // 2. 传 books='journal' 命中并按预算切片
    const jSearch = searchL3Books(dataDir, {
      books: 'journal',
      query: '哈基米双册档案正文',
      maxItemChars: 200,
    });
    assert.equal(jSearch.found, true);
    assert.match(jSearch.markdown, /已切片/);
    assert.equal(jSearch.markdown.includes('EPERM 错误堆栈'), false);

    // 3. 显式 books='works' + 日期范围检索
    const wRecall = recallMemories(dataDir, {
      books: 'works',
      query: 'EPERM',
      dateFrom: '2026-12-01',
      dateTo: '2026-12-01',
      brainDir,
    });
    assert.match(wRecall, /L3 原话归档检索 \(works/);
    assert.match(wRecall, /EPERM 错误堆栈/);

    // 4. 跨机查询外部 SSD 目录 + conversationId 本机无 transcript 时自动回退 L3 journal/
    const ssdRecall = recallMemories(dataDir, {
      books: 'journal',
      query: '随身萌娘',
      deviceId: 'sub-laptop',
      brainDir,
    });
    assert.match(ssdRecall, /sub-laptop/);
    assert.match(ssdRecall, /1TB 随身萌娘 SSD/);

    const fallbackRecall = recallMemories(dataDir, {
      conversationId: 'conv-remote',
      brainDir,
    });
    assert.match(fallbackRecall, /来源:L3归档/);
    assert.match(fallbackRecall, /sub-laptop/);
    assert.match(fallbackRecall, /1TB 随身萌娘 SSD/);

    const excerpt = extractL3ConversationExcerpt(dataDir, 'conv-remote-xyz789');
    assert.equal(excerpt.found, true);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(ssdDir, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});

test('L3 端到端: hook-stop.mjs 子进程自动分流 + l3-backfill.mjs 预览与幂等回填 + mcp-server 校验', async () => {
  const dataDir = makeTempDir('l3-e2e-data-');
  const brainDir = makeTempDir('l3-e2e-brain-');
  try {
    ensureStore(dataDir);
    const env = { ...process.env, AGY_MEMORY_HOME: dataDir, AGY_MEMORY_BRAIN_DIR: brainDir };

    // 准备一个 Stop Hook 会话与一个历史存量会话
    const hookConvPath = writeTranscript(brainDir, 'conv-hook-live', [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-01T12:00:00Z',
        content: '<USER_REQUEST>Stop Hook 自动进 L3</USER_REQUEST>',
      },
      {
        step_index: 1,
        type: 'GENERIC',
        created_at: '2026-12-01T12:00:02Z',
        content: 'hook tool log line',
      },
    ]);

    writeTranscript(brainDir, 'conv-history-old', [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-11-28T09:00:00Z',
        content: '<USER_REQUEST>历史会话补录测试</USER_REQUEST>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        created_at: '2026-11-28T09:01:00Z',
        content: '历史答复原文',
      },
    ]);

    // 1. hook-stop 子进程运行
    const stopRes = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'hook-stop.mjs')], {
      input: JSON.stringify({
        conversationId: 'conv-hook-live',
        workspacePaths: ['C:\\work\\hook-ws'],
        transcriptPath: hookConvPath,
        lastUserInput: '<USER_REQUEST>Stop Hook 自动进 L3</USER_REQUEST>',
      }),
      env,
      encoding: 'utf8',
    });
    assert.equal(stopRes.status, 0);
    assert.deepEqual(JSON.parse(stopRes.stdout), {});
    assert.equal(readL3Cursors(dataDir).conversations['conv-hook-live'].lastStepIndex, 1);

    // 2. backfill dry-run 只统计不写盘（应只算未同步的历史会话）
    const dryRes = backfillBrainToL3({ dataDir, brainDir, dryRun: true });
    assert.equal(dryRes.scanned, 2);
    assert.equal(dryRes.processed, 1);
    assert.equal(dryRes.journalAdded, 2);

    // 3. 正式回填 + 二次运行幂等
    const fillRes = backfillBrainToL3({ dataDir, brainDir });
    assert.equal(fillRes.processed, 1);
    assert.equal(fillRes.journalAdded, 2);

    const fillAgain = backfillBrainToL3({ dataDir, brainDir });
    assert.equal(fillAgain.processed, 0);
    assert.equal(fillAgain.journalAdded, 0);

    // 4. mcp-server 子进程测试 memory_recall books 参数与非法 dateFrom 拦截
    const child = spawn(process.execPath, [path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs')], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const responses = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const parts = buf.split('\n');
      buf = parts.pop() ?? '';
      for (const line of parts) {
        if (line.trim()) responses.push(JSON.parse(line));
      }
    });

    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) +
        '\n' +
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'memory_recall', arguments: { books: 'journal', query: '历史会话补录测试' } },
        }) +
        '\n' +
        JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'memory_recall', arguments: { books: 'journal', dateFrom: '2026/12/01' } },
        }) +
        '\n'
    );

    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1500);
      const check = setInterval(() => {
        if (responses.length >= 3) {
          clearInterval(check);
          clearTimeout(timer);
          resolve();
        }
      }, 25);
    });
    child.kill();

    assert.equal(responses.length >= 3, true);
    const okCall = responses.find((r) => r.id === 2)?.result;
    assert.equal(okCall?.isError, undefined);
    assert.match(okCall?.content?.[0]?.text || '', /历史会话补录测试/);

    const badCall = responses.find((r) => r.id === 3)?.result;
    assert.equal(badCall?.isError, true);
    assert.match(badCall?.content?.[0]?.text || '', /YYYY-MM-DD/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});

test('L3 云同步: deriveDefaultL3Remote + syncL3ToRclone 配额自适应(full/slim/skip) + auto-backup 自动联动', () => {
  const dataDir = makeTempDir('l3-cloud-data-');
  const destDir = makeTempDir('l3-cloud-dest-');
  try {
    ensureStore(dataDir);
    assert.equal(deriveDefaultL3Remote('gdrive:AGY-Memory-Backups'), 'gdrive:AGY-Memory-L3');

    fs.mkdirSync(path.join(dataDir, 'journal', 'dev1'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'journal', 'dev1', '2026-12-01.jsonl'), '{"text":"j"}\n', 'utf8');
    fs.mkdirSync(path.join(dataDir, 'works', 'dev1'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'works', 'dev1', '2026-12-01.jsonl'), '{"content":"w"}\n', 'utf8');

    // 1. full 模式：rclone copy 只增不删，双册同步
    const fullCalls = [];
    const fullRes = syncL3ToRclone({
      remote: 'gdrive:AGY-Memory-L3',
      dataDir,
      execRclone: (_bin, args) => {
        fullCalls.push(args);
        if (args[0] === 'about') {
          return {
            status: 0,
            stdout: JSON.stringify({
              total: 5 * 1024 ** 4,
              used: 100 * 1024 ** 3,
              free: 4.9 * 1024 ** 4,
            }),
          };
        }
        return { status: 0, stdout: '' };
      },
    });
    assert.equal(fullRes.ok, true);
    assert.equal(fullRes.mode, 'full');
    assert.deepEqual(fullRes.syncedBooks, ['journal', 'works']);
    assert.equal(fullCalls.some((c) => c[0] === 'copy' && c[2] === 'gdrive:AGY-Memory-L3/journal'), true);
    assert.equal(fullCalls.some((c) => c[0] === 'copy' && c[2] === 'gdrive:AGY-Memory-L3/works'), true);
    assert.equal(fullCalls.some((c) => c[0] === 'sync' || c.includes('--delete')), false);

    // 2. slim 模式：只上传 journal/，跳过 works/
    const slimCalls = [];
    const slimRes = syncL3ToRclone({
      remote: 'gdrive:AGY-Memory-L3',
      dataDir,
      execRclone: (_bin, args) => {
        slimCalls.push(args);
        if (args[0] === 'about') {
          return {
            status: 0,
            stdout: JSON.stringify({
              total: 15 * 1024 ** 3,
              used: 10 * 1024 ** 3,
              free: 5 * 1024 ** 3,
            }),
          };
        }
        return { status: 0, stdout: '' };
      },
    });
    assert.equal(slimRes.mode, 'slim');
    assert.deepEqual(slimRes.syncedBooks, ['journal']);
    assert.deepEqual(slimRes.skippedBooks, ['works']);
    assert.equal(slimCalls.some((c) => c[0] === 'copy' && c[2].endsWith('/works')), false);

    // 3. skip 模式：极低空间安全跳过
    const skipRes = syncL3ToRclone({
      remote: 'gdrive:AGY-Memory-L3',
      dataDir,
      execRclone: (_bin, args) => {
        if (args[0] === 'about') {
          return { status: 0, stdout: JSON.stringify({ total: 1024 ** 3, free: 50 * 1024 * 1024 }) };
        }
        throw new Error('不应调用 copy');
      },
    });
    assert.equal(skipRes.skipped, true);
    assert.equal(skipRes.mode, 'skip');

    // 4. auto-backup 传 rcloneRemote 时自动推导 gdrive:AGY-Memory-L3；传 noL3Sync 时跳过
    const autoCalls = [];
    const autoRes = runAutoBackup({
      dataDir,
      dest: destDir,
      skipSync: true,
      rcloneRemote: 'gdrive:AGY-Memory-Backups',
      execRclone: (_bin, args) => {
        autoCalls.push(args);
        if (args[0] === 'about') {
          return { status: 0, stdout: JSON.stringify({ total: 5 * 1024 ** 4, free: 4 * 1024 ** 4 }) };
        }
        if (args[0] === 'lsjson') return { status: 0, stdout: '[]' };
        return { status: 0, stdout: '' };
      },
    });
    assert.equal(autoRes.ok, true);
    assert.equal(autoRes.l3Cloud.attempted, true);
    assert.equal(autoRes.l3Cloud.ok, true);
    assert.equal(autoRes.l3Cloud.remote, 'gdrive:AGY-Memory-L3');
    assert.equal(autoCalls.some((c) => c[0] === 'copy' && c[2] === 'gdrive:AGY-Memory-L3/journal'), true);

    const noL3Res = runAutoBackup({
      dataDir,
      dest: destDir,
      skipSync: true,
      rcloneRemote: 'gdrive:AGY-Memory-Backups',
      noL3Sync: true,
      execRclone: (_bin, args) => {
        if (args[0] === 'about') {
          return { status: 0, stdout: JSON.stringify({ total: 5 * 1024 ** 4, free: 4 * 1024 ** 4 }) };
        }
        if (args[0] === 'lsjson') return { status: 0, stdout: '[]' };
        return { status: 0, stdout: '' };
      },
    });
    assert.equal(noL3Res.l3Cloud.attempted, false);

    // 5. buildScheduleHint 支持 --l3-remote
    const hint = buildScheduleHint({
      dataDir,
      dest: destDir,
      rcloneRemote: 'gdrive:AGY-Memory-Backups',
      l3Remote: 'gdrive:Custom-L3',
    });
    assert.match(hint.windowsSchtasks, /--l3-remote \\"gdrive:Custom-L3\\"/);
    assert.match(hint.unixCron, /--l3-remote "gdrive:Custom-L3"/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(destDir, { recursive: true, force: true });
  }
});
