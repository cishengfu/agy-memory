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
  getL3ArchiveStats,
  queryL3Entries,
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
        if (args[0] === 'lsjson') return { status: 0, stdout: '[]' };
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
        if (args[0] === 'lsjson') return { status: 0, stdout: '[]' };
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

test('L3 原话档案面板闭环: getL3ArchiveStats + queryL3Entries 分页脱敏 + MCP 懒加载工具与打包产物校验', async () => {
  const dataDir = makeTempDir('l3-ui-data-');
  const ssdDir = makeTempDir('l3-ui-ssd-');
  const missingExtra = path.join(os.tmpdir(), `agy-l3-missing-${Date.now()}`);
  try {
    ensureStore(dataDir);
    fs.writeFileSync(
      path.join(dataDir, 'config.json'),
      JSON.stringify({ l3ExtraDirs: [ssdDir, missingExtra] }),
      'utf8'
    );
    fs.mkdirSync(path.join(dataDir, 'journal', 'main-pc'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'works', 'main-pc'), { recursive: true });
    fs.mkdirSync(path.join(ssdDir, 'journal', 'sub-pc'), { recursive: true });

    const jRows = [
      {
        schemaVersion: 1,
        ts: '2026-12-01T10:00:00+08:00',
        stepIndex: 0,
        convId: 'conv-ui-001',
        workspace: 'ws-a',
        deviceId: 'main-pc',
        role: 'user',
        model: '',
        text: '第一条测试原话 sk-1234567890abcdef1234567890abcdef',
      },
      {
        schemaVersion: 1,
        ts: '2026-12-01T10:01:00+08:00',
        stepIndex: 1,
        convId: 'conv-ui-001',
        workspace: 'ws-a',
        deviceId: 'main-pc',
        role: 'assistant',
        model: 'gemini-4-neon-high',
        text: '第二条：' + '详细展开正文'.repeat(60),
      },
      {
        schemaVersion: 1,
        ts: '2026-12-01T10:02:00+08:00',
        stepIndex: 2,
        convId: 'conv-ui-002',
        workspace: 'ws-b',
        deviceId: 'main-pc',
        role: 'user',
        model: '',
        text: '第三条关键词命中：哈基秘书档案页',
      },
    ];
    fs.writeFileSync(
      path.join(dataDir, 'journal', 'main-pc', '2026-12-01.jsonl'),
      jRows.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dataDir, 'works', 'main-pc', '2026-12-01.jsonl'),
      JSON.stringify({
        schemaVersion: 1,
        ts: '2026-12-01T10:01:30+08:00',
        stepIndex: 1,
        convId: 'conv-ui-001',
        workspace: 'ws-a',
        deviceId: 'main-pc',
        type: 'PLANNER_RESPONSE',
        toolCalls: [{ name: 'read_file', args: { path: 'demo.js' } }],
      }) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(ssdDir, 'journal', 'sub-pc', '2026-11-30.jsonl'),
      JSON.stringify({
        schemaVersion: 1,
        ts: '2026-11-30T20:00:00+08:00',
        stepIndex: 0,
        convId: 'conv-ssd-999',
        workspace: 'ws-a',
        deviceId: 'sub-pc',
        role: 'user',
        text: '来自随身 SSD 的历史记录',
      }) + '\n',
      'utf8'
    );

    const stats = getL3ArchiveStats(dataDir);
    assert.equal(stats.books.journal.files, 2);
    assert.equal(stats.books.works.files, 1);
    assert.equal(stats.totalFiles, 3);
    assert.equal(stats.devices.includes('main-pc'), true);
    assert.equal(stats.devices.includes('sub-pc'), true);
    assert.equal(stats.extraRoots.find((r) => r.path === ssdDir)?.exists, true);
    assert.equal(stats.extraRoots.find((r) => r.path === missingExtra)?.exists, false);

    // 分页与脱敏检查
    const page1 = queryL3Entries(dataDir, { book: 'journal', page: 1, pageSize: 2, previewChars: 40 });
    assert.equal(page1.totalMatched >= 3, true);
    assert.equal(page1.countEstimated, true);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.items.length, 2);
    assert.equal(page1.items[0].convId, 'conv-ui-002');

    const page2 = queryL3Entries(dataDir, { book: 'journal', page: 2, pageSize: 2, previewChars: 40 });
    assert.equal(page2.totalMatched, 4);
    assert.equal(page2.countEstimated, false);
    assert.equal(page2.items.length, 2);
    assert.equal(page2.hasMore, false);
    const secretItem = page2.items.find((it) => it.convId === 'conv-ui-001' && it.role === 'user');
    assert.ok(secretItem);
    assert.equal(secretItem.fullText.includes('sk-1234567890abcdef'), false);

    // 关键词与 works 切换
    const kwRes = queryL3Entries(dataDir, { book: 'journal', query: '哈基秘书档案页' });
    assert.equal(kwRes.totalMatched, 1);
    assert.equal(kwRes.items[0].convId, 'conv-ui-002');

    const worksRes = queryL3Entries(dataDir, { book: 'works', conversationId: 'conv-ui-001' });
    assert.equal(worksRes.totalMatched, 1);
    assert.match(worksRes.items[0].fullText, /read_file/);

    // MCP Server 端到端测试（不弹窗模式）
    const env = {
      ...process.env,
      AGY_MEMORY_HOME: dataDir,
      AGY_MEMORY_NO_OPEN: '1',
    };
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
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_dashboard', arguments: { tab: 'archive' } } },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'memory_ui_l3_query', arguments: { book: 'journal', conversationId: 'conv-ui', page: 1, pageSize: 10 } },
        },
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'memory_ui_l3_open_dir', arguments: { target: 'journal' } },
        },
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'memory_ui_l3_open_dir', arguments: { target: '../etc' } },
        },
      ]
        .map((m) => JSON.stringify(m))
        .join('\n') + '\n'
    );

    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1800);
      const check = setInterval(() => {
        if (responses.length >= 5) {
          clearInterval(check);
          clearTimeout(timer);
          resolve();
        }
      }, 25);
    });
    child.kill();

    assert.equal(responses.length >= 5, true);
    const dash = responses.find((r) => r.id === 2)?.result?.structuredContent;
    assert.equal(dash?.initialTab, 'archive');
    assert.equal(JSON.stringify(dash?.initialSnapshot || {}).includes('哈基秘书档案页'), false);

    const l3QueryRes = responses.find((r) => r.id === 3)?.result?.structuredContent;
    assert.equal(l3QueryRes?.stats?.totalFiles, 3);
    assert.equal(l3QueryRes?.result?.totalMatched, 3);

    const openOk = responses.find((r) => r.id === 4)?.result?.structuredContent;
    assert.equal(openOk?.opened, true);
    assert.equal(openOk?.simulated, true);
    assert.equal(openOk?.target, 'journal');
    assert.equal(openOk?.path, path.join(dataDir, 'journal'));

    const openBad = responses.find((r) => r.id === 5)?.result;
    assert.equal(openBad?.isError, true);

    // 校验构建后的单文件 HTML
    const builtHtml = fs.readFileSync(path.join(REPO_ROOT, 'ui', 'dashboard.html'), 'utf8');
    const appSource = fs.readFileSync(path.join(REPO_ROOT, 'ui', 'src', 'app.js'), 'utf8');
    assert.equal(builtHtml.includes('原话档案'), true);
    assert.equal(builtHtml.includes('memory_ui_l3_query'), true);
    assert.equal(builtHtml.includes('not found on mcp server'), true);
    assert.equal(appSource.includes('后端 MCP 待重启'), true);
    assert.equal(appSource.includes('未读取'), true);
    assert.equal(/https?:\/\/cdn/i.test(builtHtml), false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(ssdDir, { recursive: true, force: true });
  }
});

test('审计回归: step_index 为 null 或空串时回退行号不丢步，且 L3 根目录兼容 Junction 但拒绝内部符号链接', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-l3-audit-'));
  const dataDir = path.join(dir, 'memory');
  const brainDir = path.join(dir, 'brain');
  const realExtraDir = path.join(dir, 'real-ssd-l3');
  const junctionExtraDir = path.join(dir, 'junction-ssd-l3');
  const linkPrimaryDir = path.join(dir, 'junction-primary-l3');
  const realPrimaryDir = path.join(dir, 'real-primary-l3');
  try {
    ensureStore(dataDir);
    fs.mkdirSync(realExtraDir, { recursive: true });
    fs.mkdirSync(realPrimaryDir, { recursive: true });

    // 1. step_index 为 null / "" 时按行号递增而不全部强转为 0
    const convId = 'conv-null-step-001';
    const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const tPath = path.join(logsDir, 'transcript.jsonl');
    fs.writeFileSync(
      tPath,
      [
        JSON.stringify({ type: 'USER_INPUT', step_index: null, created_at: '2026-12-01T12:00:00Z', content: '第一句 null step' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: '', created_at: '2026-12-01T12:01:00Z', content: '第二句 empty step' }),
      ].join('\n') + '\n',
      'utf8'
    );

    const sync1 = syncTranscriptToL3(dataDir, {
      conversationId: convId,
      transcriptPath: tPath,
      workspace: 'audit-ws',
      brainDir,
      deviceId: 'pc-a',
    });
    assert.equal(sync1.ok, true);
    assert.equal(sync1.journalAdded, 2);
    assert.equal(sync1.lastStepIndex, 1);

    // 追加第 3 行（step_index: null）再增量同步，应补入第 3 行而非被游标 0 跳过
    fs.appendFileSync(
      tPath,
      JSON.stringify({ type: 'USER_INPUT', step_index: null, created_at: '2026-12-01T12:02:00Z', content: '第三句新增' }) + '\n',
      'utf8'
    );
    const sync2 = syncTranscriptToL3(dataDir, {
      conversationId: convId,
      transcriptPath: tPath,
      workspace: 'audit-ws',
      brainDir,
      deviceId: 'pc-a',
    });
    assert.equal(sync2.journalAdded, 1);
    assert.equal(sync2.lastStepIndex, 2);

    const qRes = queryL3Entries(dataDir, { book: 'journal', conversationId: convId });
    assert.equal(qRes.totalMatched, 3);

    // 2. 外部与主 L3 根目录自身使用 Junction/目录链接可正常检索/统计/打开，而内部子目录符号链接仍被拒绝
    const extraShardDir = path.join(realExtraDir, 'journal', 'ssd-dev');
    fs.mkdirSync(extraShardDir, { recursive: true });
    fs.writeFileSync(
      path.join(extraShardDir, '2026-12-01.jsonl'),
      JSON.stringify({
        schemaVersion: 1,
        ts: '2026-12-01T08:00:00',
        stepIndex: 0,
        convId: 'conv-junc-01',
        workspace: 'ssd-ws',
        deviceId: 'ssd-dev',
        role: 'user',
        text: '来自 Junction SSD 根目录的记录',
      }) + '\n',
      'utf8'
    );

    let linkedOk = false;
    try {
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      fs.symlinkSync(realExtraDir, junctionExtraDir, linkType);
      fs.symlinkSync(realPrimaryDir, linkPrimaryDir, linkType);
      linkedOk = true;
    } catch {
      linkedOk = false;
    }

    if (linkedOk) {
      const stats = getL3ArchiveStats(dataDir, { l3Dir: linkPrimaryDir, extraL3Dirs: [junctionExtraDir] });
      assert.equal(stats.extraRoots.some((r) => r.path === junctionExtraDir && r.exists === true), true);
      const juncQuery = queryL3Entries(dataDir, {
        book: 'journal',
        l3Dir: linkPrimaryDir,
        extraL3Dirs: [junctionExtraDir],
        query: 'Junction SSD',
      });
      assert.equal(juncQuery.totalMatched, 1);

      // 内部子目录符号链接必须继续被拒绝（不收录）
      const secretDir = path.join(dir, 'secret-outside');
      fs.mkdirSync(secretDir, { recursive: true });
      fs.writeFileSync(
        path.join(secretDir, '2026-12-01.jsonl'),
        JSON.stringify({ ts: '2026-12-01T09:00:00', convId: 'conv-bad', stepIndex: 0, role: 'user', text: '绝不该被扫描' }) + '\n',
        'utf8'
      );
      try {
        const innerLinkType = process.platform === 'win32' ? 'junction' : 'dir';
        fs.symlinkSync(secretDir, path.join(realPrimaryDir, 'journal', 'bad-link'), innerLinkType);
        const innerRes = queryL3Entries(dataDir, { book: 'journal', l3Dir: linkPrimaryDir, query: '绝不该被扫描' });
        assert.equal(innerRes.totalMatched, 0);
      } catch {
        // 环境不支持时跳过内部链接子断言
      }

      // MCP memory_ui_l3_open_dir 允许主 L3 根目录自身为 Junction
      fs.writeFileSync(
        path.join(dataDir, 'config.json'),
        JSON.stringify({ l3ArchiveDir: linkPrimaryDir }, null, 2),
        'utf8'
      );
      const child = spawn(process.execPath, [path.join(REPO_ROOT, 'scripts', 'mcp-server.mjs')], {
        env: { ...process.env, AGY_MEMORY_HOME: dataDir, AGY_MEMORY_NO_OPEN: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const responses = [];
      let buf = '';
      child.stdout.on('data', (d) => {
        buf += d.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const l of lines) {
          if (l.trim()) responses.push(JSON.parse(l));
        }
      });
      child.stdin.write(
        [
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
          { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_ui_l3_open_dir', arguments: { target: 'primary' } } },
        ]
          .map((m) => JSON.stringify(m))
          .join('\n') + '\n'
      );
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1500);
        const check = setInterval(() => {
          if (responses.length >= 2) {
            clearInterval(check);
            clearTimeout(timer);
            resolve();
          }
        }, 25);
      });
      child.kill();
      const openRes = responses.find((r) => r.id === 2)?.result?.structuredContent;
      assert.equal(openRes?.opened, true);
      assert.equal(openRes?.path, linkPrimaryDir);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hook-stop: stdin 省略 transcriptPath 时自动按 conversationId 兜底补全并触发 L3 归档', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-stop-l3-'));
  const dataDir = path.join(dir, 'memory');
  const brainDir = path.join(dir, 'brain');
  const convId = 'conv-hook-fallback-01';
  const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
  try {
    ensureStore(dataDir);
    fs.mkdirSync(logsDir, { recursive: true });
    const tPath = path.join(logsDir, 'transcript.jsonl');
    fs.writeFileSync(
      tPath,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          step_index: 1,
          created_at: '2026-12-04T02:00:00+08:00',
          content: '测试 Stop Hook 自动兜底路径归档用户原话',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 2,
          created_at: '2026-12-04T02:00:05+08:00',
          tool_calls: [{ name: 'read_file', arguments: { Path: 'README.md' } }],
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const runRes = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'hook-stop.mjs')], {
      input: JSON.stringify({
        conversationId: convId,
        workspacePaths: [dir],
        lastUserInput: '测试 Stop Hook 自动兜底路径归档用户原话',
      }),
      encoding: 'utf8',
      env: {
        ...process.env,
        AGY_MEMORY_HOME: dataDir,
        AGY_MEMORY_BRAIN_DIR: brainDir,
      },
    });
    assert.equal(runRes.status, 0, runRes.stderr);

    const sessionsLines = fs
      .readFileSync(path.join(dataDir, 'sessions.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    const rec = sessionsLines.find((s) => s.conversationId === convId);
    assert.ok(rec);
    assert.equal(rec.transcriptPath.endsWith(`${convId}/.system_generated/logs/transcript.jsonl`), true);

    const journalRes = queryL3Entries(dataDir, { book: 'journal', conversationId: convId });
    assert.equal(journalRes.totalMatched, 1);
    assert.match(journalRes.items[0].fullText, /测试 Stop Hook 自动兜底路径归档用户原话/);

    const worksRes = queryL3Entries(dataDir, { book: 'works', conversationId: convId });
    assert.equal(worksRes.totalMatched, 1);
    assert.match(worksRes.items[0].fullText, /read_file/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hook-stop: 宿主传入 transcript_full.jsonl 或无效路径时回退校验标准 transcript.jsonl 并落盘 L3 双册', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-stop-full-'));
  const dataDir = path.join(dir, 'memory');
  const brainDir = path.join(dir, 'brain');
  const convId = 'conv-hook-full-fallback-01';
  const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
  try {
    ensureStore(dataDir);
    fs.mkdirSync(logsDir, { recursive: true });
    const compactPath = path.join(logsDir, 'transcript.jsonl');
    const fullPath = path.join(logsDir, 'transcript_full.jsonl');
    const rows = [
      {
        type: 'USER_INPUT',
        step_index: 1,
        created_at: '2026-12-08T09:00:00+08:00',
        content: '宿主传入 transcript_full.jsonl 时也必须自动归档双册',
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 2,
        created_at: '2026-12-08T09:00:05+08:00',
        tool_calls: [{ name: 'run_command', arguments: { CommandLine: 'git status' } }],
      },
    ];
    const jsonl = rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
    fs.writeFileSync(compactPath, jsonl, 'utf8');
    fs.writeFileSync(fullPath, jsonl, 'utf8');

    // 1. 宿主传入 transcript_full.jsonl（非 transcript.jsonl），应安全回退命中标准 transcript.jsonl
    const resFull = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'hook-stop.mjs')], {
      input: JSON.stringify({
        conversationId: convId,
        workspacePaths: [dir],
        transcriptPath: fullPath,
        lastUserInput: '宿主传入 transcript_full.jsonl 时也必须自动归档双册',
      }),
      encoding: 'utf8',
      env: {
        ...process.env,
        AGY_MEMORY_HOME: dataDir,
        AGY_MEMORY_BRAIN_DIR: brainDir,
      },
    });
    assert.equal(resFull.status, 0, resFull.stderr);

    const sessionsLines = fs
      .readFileSync(path.join(dataDir, 'sessions.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    const rec = sessionsLines.find((s) => s.conversationId === convId);
    assert.ok(rec);
    assert.equal(rec.transcriptPath.endsWith(`${convId}/.system_generated/logs/transcript.jsonl`), true);

    const journalRes = queryL3Entries(dataDir, { book: 'journal', conversationId: convId });
    assert.equal(journalRes.totalMatched, 1);
    assert.match(journalRes.items[0].fullText, /自动归档双册/);

    const worksRes = queryL3Entries(dataDir, { book: 'works', conversationId: convId });
    assert.equal(worksRes.totalMatched, 1);
    assert.match(worksRes.items[0].fullText, /run_command/);

    // 2. 宿主传入不存在的越界路径时，也只回退到同会话标准 transcript.jsonl
    const convId2 = 'conv-hook-invalid-fallback-02';
    writeTranscript(brainDir, convId2, [
      {
        type: 'USER_INPUT',
        step_index: 0,
        created_at: '2026-12-08T10:00:00+08:00',
        content: '无效路径回退验收',
      },
    ]);
    const resInvalid = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'hook-stop.mjs')], {
      input: JSON.stringify({
        conversationId: convId2,
        workspacePaths: [dir],
        transcriptPath: path.join(dir, 'not-exist', 'other.jsonl'),
        lastUserInput: '无效路径回退验收',
      }),
      encoding: 'utf8',
      env: {
        ...process.env,
        AGY_MEMORY_HOME: dataDir,
        AGY_MEMORY_BRAIN_DIR: brainDir,
      },
    });
    assert.equal(resInvalid.status, 0, resInvalid.stderr);
    const sessionsLines2 = fs
      .readFileSync(path.join(dataDir, 'sessions.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    const rec2 = sessionsLines2.find((s) => s.conversationId === convId2);
    assert.ok(rec2);
    assert.equal(rec2.transcriptPath.endsWith(`${convId2}/.system_generated/logs/transcript.jsonl`), true);
    const journalRes2 = queryL3Entries(dataDir, { book: 'journal', conversationId: convId2 });
    assert.equal(journalRes2.totalMatched, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Slice 2C: 借机态跳过宿主既有旧会话归档，损坏 sessions.jsonl 不阻断 Stop Hook L3 落盘', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-s2c-stop-'));
  const dataDir = path.join(dir, 'memory');
  const brainDir = path.join(dir, 'brain');
  const convOld = 'conv-host-before-guest';
  const convBroken = 'conv-broken-session-idx';
  try {
    ensureStore(dataDir);
    const oldLogs = path.join(brainDir, convOld, '.system_generated', 'logs');
    fs.mkdirSync(oldLogs, { recursive: true });
    const oldTranscript = path.join(oldLogs, 'transcript.jsonl');
    fs.writeFileSync(
      oldTranscript,
      JSON.stringify({ type: 'USER_INPUT', step_index: 1, created_at: '2026-12-12T10:00:00+08:00', content: 'host-old-secret' }) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dataDir, '.guest-mode.json'),
      JSON.stringify({ guest: true, hostConversationIds: [convOld] }) + '\n',
      'utf8'
    );
    const skipRes = syncTranscriptToL3(dataDir, {
      conversationId: convOld,
      transcriptPath: oldTranscript,
      brainDir,
    });
    assert.equal(skipRes.skipped, true);
    assert.equal(skipRes.journalAdded, 0);

    // 移除借机标记后测试损坏 sessions.jsonl 下 hook-stop 仍可归档 L3
    fs.unlinkSync(path.join(dataDir, '.guest-mode.json'));
    fs.writeFileSync(path.join(dataDir, 'sessions.jsonl'), '{broken-json-line\n', 'utf8');
    const brokenLogs = path.join(brainDir, convBroken, '.system_generated', 'logs');
    fs.mkdirSync(brokenLogs, { recursive: true });
    fs.writeFileSync(
      path.join(brokenLogs, 'transcript.jsonl'),
      JSON.stringify({ type: 'USER_INPUT', step_index: 1, created_at: '2026-12-12T11:00:00+08:00', content: 'survives-broken-sessions' }) + '\n',
      'utf8'
    );
    const runRes = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'hook-stop.mjs')], {
      input: JSON.stringify({
        conversationId: convBroken,
        workspacePaths: [dir],
        lastUserInput: 'survives-broken-sessions',
      }),
      env: { ...process.env, AGY_MEMORY_HOME: dataDir, AGY_MEMORY_BRAIN_DIR: brainDir },
      encoding: 'utf8',
    });
    assert.equal(runRes.status, 0);
    const found = queryL3Entries(dataDir, { book: 'journal', conversationId: convBroken });
    assert.equal(found.items.length, 1);
    assert.equal(found.items[0].fullText, 'survives-broken-sessions');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
