import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildOnboardingNotice, buildSessionStartContext } from '../lib/inject.mjs';
import { ensureStore, readState } from '../lib/store.mjs';
import { installPlugin } from '../scripts/install.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeSandbox(t, prefix = 'agy-mem-guide-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedDummyPlugins(pluginsDir, ids) {
  for (const id of ids) {
    const dir = path.join(pluginsDir, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({ name: id }), 'utf8');
  }
}

test('buildOnboardingNotice: 单装 agy-memory 时只保留单插件引导且不提及套装字样', (t) => {
  const pluginsDir = makeSandbox(t, 'agy-single-plugins-');
  seedDummyPlugins(pluginsDir, ['agy-memory']);

  const text = buildOnboardingNotice({ pluginsDir });
  assert.match(text, /哈基秘书/);
  assert.match(text, /~\/\.agy-memory\//);
  assert.match(text, /哈基教程/);
  assert.doesNotMatch(text, /哈基家族套装|哈基老师|随身哈基米/);
});

test('buildOnboardingNotice: 轻量 8 插件模式输出名片级极简轻提示（<=500字，不刷屏）', (t) => {
  const pluginsDir = makeSandbox(t, 'agy-lite-plugins-');
  seedDummyPlugins(pluginsDir, [
    'agy-memory',
    'agy-scratchpad',
    'agy-ctx-guard',
    'agy-engineer',
    'farsight',
    'zh-cn-output',
    'auto-grill-me',
    'personal-audit',
  ]);

  const text = buildOnboardingNotice({ pluginsDir });
  assert.equal(text.length <= 500, true, `期望 <= 500 字，实际 ${text.length}`);
  assert.match(text, /8 位/);
  assert.match(text, /~\/\.agy-memory\//);
  assert.match(text, /2 分钟入职建档/);
  assert.match(text, /哈基教程/);
  assert.match(text, /不烧 Token/);
  assert.doesNotMatch(text, /哈基老师|随身哈基米|游戏创作/);
});

test('hook-session-start: 全套 17 插件首轮对话弹出极简轻卡片，次轮静默 (0 Token)', (t) => {
  const root = makeSandbox(t, 'agy-full-e2e-');
  const dataDir = path.join(root, 'data');
  const pluginsDir = path.join(root, 'plugins');
  ensureStore(dataDir);
  assert.equal(readState(dataDir).onboardingShown, false);

  seedDummyPlugins(pluginsDir, [
    'agy-memory',
    'agy-scratchpad',
    'agy-ctx-guard',
    'agy-engineer',
    'agy-teacher',
    'agy-pulse',
    'agy-pocket',
    'farsight',
    'zh-cn-output',
    'auto-grill-me',
    'personal-audit',
    'haji-ui-craft',
    'haji-game-craft',
    'haji-music-craft',
    'haji-video-craft',
    'haji-writing-craft',
    'haji-family-brand',
  ]);

  const hookScript = path.join(REPO_ROOT, 'scripts', 'hook-session-start.mjs');
  const env = {
    ...process.env,
    NODE_OPTIONS: '',
    AGY_MEMORY_HOME: dataDir,
    AGY_PLUGINS_DIR: pluginsDir,
  };

  const first = spawnSync(process.execPath, [hookScript], {
    input: JSON.stringify({ conversationId: 'conv-first-1', cwd: root }),
    env,
    encoding: 'utf8',
  });
  assert.equal(first.status, 0, first.stderr);
  const firstJson = JSON.parse(first.stdout);
  const msg = firstJson.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(msg, /首次启用引导/);
  assert.match(msg, /17 位/);
  assert.match(msg, /~\/\.agy-memory\//);
  assert.match(msg, /哈基教程/);
  assert.equal(msg.length <= 700, true, `首轮整包注入期望 <= 700 字，实际 ${msg.length}`);
  assert.equal(readState(dataDir).onboardingShown, true);

  const second = spawnSync(process.execPath, [hookScript], {
    input: JSON.stringify({ conversationId: 'conv-second-2', cwd: root }),
    env,
    encoding: 'utf8',
  });
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(JSON.parse(second.stdout), {});
});

test('buildSessionStartContext: 全套 17 插件引导不被截断', (t) => {
  const root = makeSandbox(t, 'agy-budget-17-');
  const dataDir = path.join(root, 'data');
  const pluginsDir = path.join(root, 'plugins');
  ensureStore(dataDir);
  seedDummyPlugins(pluginsDir, [
    'agy-memory',
    'agy-scratchpad',
    'agy-ctx-guard',
    'agy-engineer',
    'agy-teacher',
    'agy-pulse',
    'agy-pocket',
    'farsight',
    'zh-cn-output',
    'auto-grill-me',
    'personal-audit',
    'haji-ui-craft',
    'haji-game-craft',
    'haji-music-craft',
    'haji-video-craft',
    'haji-writing-craft',
    'haji-family-brand',
  ]);

  const ctx = buildSessionStartContext(dataDir, {
    includeOnboarding: true,
    pluginsDir,
  });
  assert.equal(ctx.includes('...（已截断）'), false);
  assert.match(ctx, /Antigravity 怎么汉化/);
});

test('installPlugin: 安装目标必须包含 skills/haji-family-guide/SKILL.md', (t) => {
  const root = makeSandbox(t, 'agy-install-skill-');
  const targetDir = path.join(root, 'plugin');
  const dataDir = path.join(root, 'data');
  installPlugin({ targetDir, dataDir });
  assert.equal(fs.existsSync(path.join(targetDir, 'skills', 'haji-family-guide', 'SKILL.md')), true);
});
