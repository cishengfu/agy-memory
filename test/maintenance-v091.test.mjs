import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { auditMemories } from '../lib/audit.mjs';
import { syncL3ToRclone } from '../lib/cloud.mjs';
import { parseImportMarkdown } from '../lib/import.mjs';
import {
  compressOldWorksShards,
  computeWorksPlainCutoffDate,
  forEachJsonlLine,
  getL3ArchiveStats,
  queryL3Entries,
  searchL3Books,
} from '../lib/l3.mjs';
import { runMaintenance } from '../lib/maintain.mjs';
import {
  addMemory,
  ensureStore,
  getActiveMemories,
  isNoiseSubagentSession,
  isTrivialChatterSnippet,
  normalizeTags,
  readSessions,
  upsertSession,
} from '../lib/store.mjs';
import { MAX_DASHBOARD_BYTES } from '../scripts/build-ui.mjs';
import { installPlugin } from '../scripts/install.mjs';
import { App, applyDocumentTheme, applyHostStyleVariables } from '../ui/src/mcp-app-bridge.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(t, prefix = 'agy-v091-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  return dir;
}

function writeShard(root, book, dev, date, rows) {
  const dir = path.join(root, book, dev);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${date}.jsonl`);
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  return file;
}

test('L3 works/ 7天压缩边界：仅压缩超7天 works/*.jsonl、7天内与 journal/ 保持明文、零删除且支持 .jsonl.gz 无缝检索', (t) => {
  const dir = makeTempDir(t);
  ensureStore(dir);
  const now = new Date('2026-12-13T15:00:00+08:00');
  assert.equal(computeWorksPlainCutoffDate(7, now), '2026-12-07');
  // 强制下限 7 天，传入更小天数不会提前压缩 7 天内明文
  assert.equal(computeWorksPlainCutoffDate(2, now), '2026-12-07');

  const dev = 'd-testdev1';
  const oldRow1 = { schemaVersion: 1, ts: '2026-12-01T10:00:00+08:00', stepIndex: 1, convId: '11111111-1111-1111-1111-111111111111', workspace: 'ws-a', deviceId: dev, type: 'GENERIC', content: 'alpha-legacy-work-token-01 ' + 'X'.repeat(500) };
  const boundaryOldRow = { schemaVersion: 1, ts: '2026-12-06T23:59:00+08:00', stepIndex: 2, convId: '11111111-1111-1111-1111-111111111111', workspace: 'ws-a', deviceId: dev, type: 'GENERIC', content: 'beta-day7-boundary-06 ' + 'Y'.repeat(500) };
  const recent7Row = { schemaVersion: 1, ts: '2026-12-07T00:01:00+08:00', stepIndex: 3, convId: '11111111-1111-1111-1111-111111111111', workspace: 'ws-a', deviceId: dev, type: 'GENERIC', content: 'gamma-recent-plain-07' };
  const todayRow = { schemaVersion: 1, ts: '2026-12-13T12:00:00+08:00', stepIndex: 4, convId: '11111111-1111-1111-1111-111111111111', workspace: 'ws-a', deviceId: dev, type: 'GENERIC', content: 'delta-today-plain-13' };
  const oldJournalRow = { schemaVersion: 1, ts: '2026-12-01T10:00:00+08:00', stepIndex: 0, convId: '11111111-1111-1111-1111-111111111111', workspace: 'ws-a', deviceId: dev, role: 'user', text: 'journal 永远保持明文绝不压缩' };

  const fOld1 = writeShard(dir, 'works', dev, '2026-12-01', [oldRow1]);
  const fOld6 = writeShard(dir, 'works', dev, '2026-12-06', [boundaryOldRow]);
  const fRecent7 = writeShard(dir, 'works', dev, '2026-12-07', [recent7Row]);
  const fToday = writeShard(dir, 'works', dev, '2026-12-13', [todayRow]);
  const fJournalOld = writeShard(dir, 'journal', dev, '2026-12-01', [oldJournalRow]);

  // 干跑只读预演不改写文件
  const dryRes = compressOldWorksShards(dir, { now, keepPlainDays: 3, dryRun: true });
  assert.equal(dryRes.keepPlainDays, 7);
  assert.equal(dryRes.compressedCount, 2);
  assert.equal(dryRes.keptRecentFiles, 2);
  assert.equal(fs.existsSync(fOld1), true);
  assert.equal(fs.existsSync(`${fOld1}.gz`), false);

  // 正式压缩
  const runRes = compressOldWorksShards(dir, { now, keepPlainDays: 7 });
  assert.equal(runRes.ok, true);
  assert.equal(runRes.compressedCount, 2);
  assert.equal(runRes.keptRecentFiles, 2);
  assert.ok(runRes.savedBytes > 0);
  assert.equal(fs.existsSync(fOld1), false);
  assert.equal(fs.existsSync(`${fOld1}.gz`), true);
  assert.equal(fs.existsSync(fOld6), false);
  assert.equal(fs.existsSync(`${fOld6}.gz`), true);
  // 近 7 天与 journal/ 100% 保持明文
  assert.equal(fs.existsSync(fRecent7), true);
  assert.equal(fs.existsSync(`${fRecent7}.gz`), false);
  assert.equal(fs.existsSync(fToday), true);
  assert.equal(fs.existsSync(fJournalOld), true);
  assert.equal(fs.existsSync(`${fJournalOld}.gz`), false);

  // forEachJsonlLine + searchL3Books + queryL3Entries + getL3ArchiveStats 原生无缝读取 .jsonl.gz
  const linesFromGz = [];
  forEachJsonlLine(`${fOld1}.gz`, (line) => { linesFromGz.push(JSON.parse(line)); });
  assert.equal(linesFromGz.length, 1);
  assert.match(linesFromGz[0].content, /alpha-legacy-work-token-01/);

  const searchOld = searchL3Books(dir, { books: 'works', query: 'alpha-legacy-work-token-01' });
  assert.equal(searchOld.found, true);
  assert.match(searchOld.markdown, /alpha-legacy-work-token-01/);

  const queryAll = queryL3Entries(dir, { book: 'works', pageSize: 20 });
  assert.equal(queryAll.items.length, 4, '压缩前后 4 条 works 记录一条不丢');

  const stats = getL3ArchiveStats(dir);
  assert.equal(stats.books.works.files, 4);
  assert.equal(stats.books.works.compressedFiles, 2);
  assert.equal(stats.books.journal.files, 1);
  assert.equal(stats.books.journal.compressedFiles, 0);

  // 若旧日期再次迟到写入明文 .jsonl，再次压缩应无损合并到已有 .jsonl.gz
  const lateRow = { schemaVersion: 1, ts: '2026-12-01T11:00:00+08:00', stepIndex: 9, convId: '11111111-1111-1111-1111-111111111111', workspace: 'ws-a', deviceId: dev, type: 'GENERIC', content: 'late-appended-row-01' };
  writeShard(dir, 'works', dev, '2026-12-01', [lateRow]);
  const mergeRes = compressOldWorksShards(dir, { now, keepPlainDays: 7 });
  assert.equal(mergeRes.compressedCount, 1);
  assert.equal(mergeRes.files[0].mergedExistingGz, true);
  assert.equal(fs.existsSync(fOld1), false);
  const mergedLines = [];
  forEachJsonlLine(`${fOld1}.gz`, (line) => { mergedLines.push(JSON.parse(line)); });
  assert.equal(mergedLines.length, 2, '合并重压后旧记录与迟到记录完整保留');
});

test('maintain 自动联动 L3 works/ 7天压缩并计入释放字节数', (t) => {
  const dir = makeTempDir(t);
  ensureStore(dir);
  const now = new Date('2026-12-13T15:00:00+08:00');
  writeShard(dir, 'works', 'd-maint1', '2026-12-01', [
    { schemaVersion: 1, ts: '2026-12-01T08:00:00+08:00', stepIndex: 1, convId: '22222222-2222-2222-2222-222222222222', workspace: 'ws-m', deviceId: 'd-maint1', type: 'GENERIC', content: 'M'.repeat(2000) },
  ]);
  const res = runMaintenance(dir, { now, trigger: 'manual' });
  assert.equal(res.summary.compressedWorksCount, 1);
  assert.ok(res.summary.compressedWorksSavedBytes > 0);
  assert.ok(res.summary.reclaimedBytes >= res.summary.compressedWorksSavedBytes);
  assert.equal(fs.existsSync(path.join(dir, 'works', 'd-maint1', '2026-12-01.jsonl.gz')), true);
});

test('cloud.mjs: rclone L3 双向同步原生兼容 .jsonl.gz 压缩分片的 Push 与 Pull', (t) => {
  const dir = makeTempDir(t);
  ensureStore(dir);
  const localDev = 'd-local1';
  fs.writeFileSync(path.join(dir, 'device.json'), JSON.stringify({ deviceId: localDev }), 'utf8');

  const localGzDir = path.join(dir, 'works', localDev);
  fs.mkdirSync(localGzDir, { recursive: true });
  const localGzPath = path.join(localGzDir, '2026-12-01.jsonl.gz');
  const localPlain = JSON.stringify({ schemaVersion: 1, ts: '2026-12-01T10:00:00+08:00', stepIndex: 1, convId: '33333333-3333-3333-3333-333333333333', workspace: 'ws-c', deviceId: localDev, type: 'GENERIC', content: 'safe-compressed-work' }) + '\n';
  fs.writeFileSync(localGzPath, zlib.gzipSync(Buffer.from(localPlain, 'utf8')));

  const peerGzBuf = zlib.gzipSync(Buffer.from(
    JSON.stringify({ schemaVersion: 1, ts: '2026-12-02T10:00:00+08:00', stepIndex: 1, convId: '44444444-4444-4444-4444-444444444444', workspace: 'ws-c', deviceId: 'd-peer2', type: 'GENERIC', content: 'peer-compressed-work' }) + '\n',
    'utf8'
  ));
  const peerMd5 = crypto.createHash('md5').update(peerGzBuf).digest('hex');

  const uploadedLists = [];
  const execRclone = (_bin, args) => {
    const cmd = args[0];
    if (cmd === 'about') {
      return { status: 0, stdout: JSON.stringify({ total: 100 * 1024 ** 3, free: 50 * 1024 ** 3 }) };
    }
    if (cmd === 'lsjson') {
      const target = args[1] || '';
      if (target.endsWith('/works')) {
        return {
          status: 0,
          stdout: JSON.stringify([
            { Path: 'd-peer2/2026-12-02.jsonl.gz', Size: peerGzBuf.length, Hashes: { md5: peerMd5 } },
          ]),
        };
      }
      return { status: 0, stdout: '[]' };
    }
    if (cmd === 'copyto') {
      const destFile = args[2];
      fs.writeFileSync(destFile, peerGzBuf);
      return { status: 0, stdout: '' };
    }
    if (cmd === 'copy') {
      const idx = args.indexOf('--files-from-raw');
      if (idx >= 0) uploadedLists.push(fs.readFileSync(args[idx + 1], 'utf8').trim());
      return { status: 0, stdout: '' };
    }
    return { status: 0, stdout: '' };
  };

  const res = syncL3ToRclone({
    remote: 'gdrive:AGY-Memory-L3',
    dataDir: dir,
    l3PullBooks: ['works'],
    execRclone,
  });

  assert.equal(res.ok, true);
  assert.equal(res.pulledCount, 1);
  assert.equal(fs.existsSync(path.join(dir, 'works', 'd-peer2', '2026-12-02.jsonl.gz')), true);
  assert.ok(uploadedLists.some((l) => l.includes(`${localDev}/2026-12-01.jsonl.gz`)));
});

test('配置补齐：源码 mcp_config.json 与 installPlugin 均声明 memory_dream eager=false', (t) => {
  const srcCfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'mcp_config.json'), 'utf8'));
  assert.deepEqual(srcCfg.mcpServers['agy-memory'].tools.memory_dream, { eager: false });

  const base = makeTempDir(t);
  const targetDir = path.join(base, 'installed-plugin');
  const dataDir = path.join(base, 'ledger-data');
  installPlugin({ targetDir, dataDir });
  const installedCfg = JSON.parse(fs.readFileSync(path.join(targetDir, 'mcp_config.json'), 'utf8'));
  assert.deepEqual(installedCfg.mcpServers['agy-memory'].tools.memory_dream, { eager: false });
});

test('标签自动小写归一化：addMemory / parseImportMarkdown 去重小写，且 auditMemories 检出存量大小写冲突', (t) => {
  assert.deepEqual(normalizeTags(['Release', 'release', 'SQLite', '  Windows ', 'windows']), ['release', 'sqlite', 'windows']);

  const dir = makeTempDir(t);
  ensureStore(dir);
  const added = addMemory(dir, {
    workspace: 'ws-tags',
    summary: '验证标签自动小写归一化',
    tags: ['Release', 'release', 'IL2CPP', 'Unity', 'unity'],
  });
  assert.deepEqual(added.record.tags, ['release', 'il2cpp', 'unity']);

  const preview = parseImportMarkdown('- [ws-tags] 导入条目 #SQLite #sqlite #Windows');
  assert.deepEqual(preview.items[0].tags, ['sqlite', 'windows']);

  // 模拟老分片存量大小写冲突，确认 auditMemories 检出
  const legacyFile = path.join(dir, 'memories.jsonl');
  fs.writeFileSync(
    legacyFile,
    [
      JSON.stringify({ id: 'mem-20261128-aaa111', ts: '2026-11-28T10:00:00+08:00', workspace: 'ws-tags', category: 'note', summary: '旧记录A', detail: '', tags: ['BGM'], forgotten: false }),
      JSON.stringify({ id: 'mem-20261128-bbb222', ts: '2026-11-28T10:05:00+08:00', workspace: 'ws-tags', category: 'note', summary: '旧记录B', detail: '', tags: ['bgm'], forgotten: false }),
    ].join('\n') + '\n',
    'utf8'
  );
  const report = auditMemories(dir);
  assert.equal(report.summary.tagCaseConflictCount, 1);
  assert.equal(report.details.caseConflictTags[0].normalized, 'bgm');
});

test('会话噪音过滤：过滤 personal-audit 一次性子会话，且纯短口语不覆盖有效 lastUserInput', (t) => {
  assert.equal(isTrivialChatterSnippet('好的'), true);
  assert.equal(isTrivialChatterSnippet('整上呗'), true);
  assert.equal(isTrivialChatterSnippet('整上呗，现在这个会话也还行。'), true);
  assert.equal(isTrivialChatterSnippet('ok!'), true);
  assert.equal(isTrivialChatterSnippet('排查 L3 压缩与同步冲突'), false);
  assert.equal(isTrivialChatterSnippet('第二轮问题'), false);

  const dir = makeTempDir(t);
  ensureStore(dir);

  // 1. 纯短口语不覆盖上一轮高含金量输入
  upsertSession(dir, {
    conversationId: 'conv-quality-1',
    workspace: 'ws-q',
    lastUserInput: '请重构 agy-memory 的 L3 压缩模块',
  });
  upsertSession(dir, {
    conversationId: 'conv-quality-1',
    workspace: 'ws-q',
    lastUserInput: '整上呗，现在这个会话也还行。',
  });
  const sessions1 = readSessions(dir);
  assert.equal(sessions1.length, 1);
  assert.equal(sessions1[0].turns, 2);
  assert.equal(sessions1[0].lastUserInput, '请重构 agy-memory 的 L3 压缩模块');

  // 2. Stop Hook 端到端跳过 personal-audit 四路只读审计子会话
  const fakeHome = makeTempDir(t, 'agy-fake-home-');
  const convId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const transcriptDir = path.join(fakeHome, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(transcriptDir, { recursive: true });
  const transcriptPath = path.join(transcriptDir, 'transcript.jsonl');
  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({ step_index: 0, source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>personal-audit data_safety 四类红线快筛</SYSTEM_MESSAGE>' }),
      JSON.stringify({ step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: '[Message] timestamp=2026-12-13T06:16:48Z sender=parent' }),
    ].join('\n') + '\n',
    'utf8'
  );
  assert.equal(isNoiseSubagentSession({ lastUserInput: '', transcriptPath }), true);

  const hookScript = path.join(REPO_ROOT, 'scripts', 'hook-stop.mjs');
  const res = spawnSync(process.execPath, [hookScript], {
    input: JSON.stringify({
      conversationId: convId,
      cwd: 'ws-q',
      transcriptPath,
      lastUserInput: '',
    }),
    encoding: 'utf8',
    timeout: 6000,
    env: { ...process.env, NODE_OPTIONS: '', AGY_MEMORY_HOME: dir, USERPROFILE: fakeHome, HOME: fakeHome },
  });
  assert.equal(res.status, 0, res.stderr);
  const afterSessions = readSessions(dir);
  assert.equal(afterSessions.some((s) => s.conversationId === convId), false, '一次性审计子会话不应污染 sessions.jsonl');
});

test('UI 面板瘦身与原生 postMessage 桥接：dashboard.html <= 120 KB、零 zod/ext-apps 残留、协议握手正常', async () => {
  const htmlPath = path.join(REPO_ROOT, 'ui', 'dashboard.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const bytes = Buffer.byteLength(html, 'utf8');
  assert.ok(bytes > 10 * 1024 && bytes <= MAX_DASHBOARD_BYTES, `dashboard.html 应 <= ${MAX_DASHBOARD_BYTES} B，实测 ${bytes} B`);
  assert.equal(MAX_DASHBOARD_BYTES, 120 * 1024);
  assert.equal(html.includes('@modelcontextprotocol/ext-apps'), false);
  assert.equal(html.includes('zod/v4'), false);
  assert.equal(html.includes('Standard JSON Schema'), false);

  // 内存模拟浏览器 window/document 测试原生桥接握手、主题同步与工具调用
  const listeners = new Set();
  const posted = [];
  const styleProps = new Map();
  const attrs = new Map();
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const fakeParent = {
    postMessage(msg) {
      posted.push(msg);
      if (msg.method === 'ui/initialize') {
        queueMicrotask(() => {
          for (const fn of listeners) {
            fn({
              source: fakeParent,
              data: {
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  protocolVersion: '2026-01-26',
                  hostInfo: { name: 'antigravity', version: '2.0' },
                  hostCapabilities: { message: { text: {} } },
                  hostContext: { theme: 'dark', styles: { variables: { '--color-text-primary': '#eee' } } },
                },
              },
            });
          }
        });
      } else if (msg.method === 'tools/call') {
        queueMicrotask(() => {
          for (const fn of listeners) {
            fn({
              source: fakeParent,
              data: { jsonrpc: '2.0', id: msg.id, result: { structuredContent: { ok: true, tool: msg.params.name } } },
            });
          }
        });
      }
    },
  };
  globalThis.window = {
    parent: fakeParent,
    addEventListener(type, fn) { if (type === 'message') listeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'message') listeners.delete(fn); },
  };
  globalThis.document = {
    documentElement: {
      setAttribute(k, v) { attrs.set(k, v); },
      style: {
        colorScheme: '',
        setProperty(k, v) { styleProps.set(k, v); },
      },
    },
  };

  try {
    const app = new App({ name: 'test-ui', version: '0.9.0' }, {}, { autoResize: false });
    let gotTheme = '';
    app.onhostcontextchanged = (ctx) => { gotTheme = ctx.theme || ''; };
    await app.connect();
    assert.equal(app.getHostContext().theme, 'dark');
    assert.equal(Boolean(app.getHostCapabilities().message), true);
    assert.ok(posted.some((m) => m.method === 'ui/notifications/initialized'));

    applyDocumentTheme(app.getHostContext().theme);
    applyHostStyleVariables(app.getHostContext().styles.variables);
    assert.equal(attrs.get('data-theme'), 'dark');
    assert.equal(styleProps.get('--color-text-primary'), '#eee');

    const toolRes = await app.callServerTool({ name: 'memory_ui_snapshot', arguments: {} });
    assert.equal(toolRes.structuredContent.ok, true);

    for (const fn of listeners) {
      fn({ source: fakeParent, data: { jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme: 'light' } } });
    }
    assert.equal(gotTheme, 'light');
    app.close();
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
  }
});

test('成品面板在隐私模式下遮住提案差异，复制成功与失败都不在 Toast 显示原值', async () => {
  const { runInNewContext } = await import('node:vm');
  const html = fs.readFileSync(path.join(REPO_ROOT, 'ui', 'dashboard.html'), 'utf8');
  const elements = new Map();
  function getElementById(id) {
    if (!elements.has(id)) elements.set(id, { addEventListener(type, fn) { this[type] = fn; } });
    return elements.get(id);
  }
  const root = getElementById('root');
  const pathValue = 'C:/fixture/hidden-path';
  const idValue = 'internal-id-123';
  const responses = {
    memory_ui_l3_query: { stats: { primaryRoot: pathValue } },
    memory_ui_audit: { summary: {}, details: {} },
    memory_ui_dream_status: { proposals: [
      { id: 'demo', status: 'pending', kind: 'fix_topic', payload: { name: 'example', content: '提案新正文' } },
    ] },
  };
  const parent = {
    postMessage({ id, method, params }) {
      if (id === undefined) return;
      const result = method === 'ui/initialize' ? {} : { structuredContent: responses[params.name] };
      queueMicrotask(() => window.message({ source: parent, data: { jsonrpc: '2.0', id, result } }));
    },
  };
  const window = { parent, addEventListener(type, fn) { this[type] = fn; } };
  const writes = [];
  let denied = false;
  const clipboard = {
    async writeText(value) {
      writes.push(value);
      if (denied) throw new Error(value);
    },
  };
  runInNewContext(html.match(/<script>([\s\S]+?)<\/script>/)[1], {
    window, document: { getElementById }, navigator: { clipboard }, setTimeout() {}, clearTimeout() {},
  });
  window.message({ source: parent, data: {
    jsonrpc: '2.0', method: 'ui/notifications/tool-result',
    params: { structuredContent: { initialSnapshot: { memories: [] } } },
  } });
  const click = async (action, tab) => {
    const attrs = { 'data-action': action, 'data-tab': tab, 'data-id': idValue };
    await root.click({ target: { closest: () => ({ getAttribute: key => attrs[key] }) } });
    await new Promise(resolve => setImmediate(resolve));
  };
  getElementById('btn-privacy').click();
  assert.match(root.className, /\bprivacy-mode\b/);
  await click('switch-tab', 'audit');
  const content = getElementById('content-area').innerHTML;
  assert.match(content, /dream-diff-box after[\s\S]*提案新正文/);
  const css = html.match(/<style>([\s\S]+?)<\/style>/)[1];
  assert.match(css, /\.privacy-mode \.dream-diff-box\s*[,{][^}]*filter:\s*blur\(/);
  assert.match(css, /\.privacy-mode \.dream-diff-box:hover\s*[,{][^}]*filter:\s*none/);
  await click('switch-tab', 'archive');
  for (const [action, value] of [['copy-id', idValue], ['l3-copy-path', pathValue]]) {
    for (const fail of [false, true]) {
      denied = fail;
      await click(action);
      assert.equal(writes.at(-1), value);
      const toast = getElementById('toast-box').textContent;
      assert.match(toast, denied ? /失败/ : /已复制/);
      assert.ok(!toast.includes(value));
    }
  }
});
