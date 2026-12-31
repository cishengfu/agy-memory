import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { installPlugin } from '../scripts/install.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const cli = path.join(repo, 'scripts', 'install.mjs');
function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-install-r1-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('尚未创建的安装路径与账本若经根目录联接重合，在写入前拒绝', (t) => {
  const root = sandbox(t);
  const actual = path.join(root, 'actual');
  const alias = path.join(root, 'alias');
  fs.mkdirSync(actual);
  try {
    fs.symlinkSync(actual, alias, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return t.skip('环境不支持目录链接');
    throw error;
  }
  const targetDir = path.join(alias, 'plugin');
  assert.throws(() => installPlugin({ targetDir, dataDir: path.join(actual, 'plugin', 'ledger') }), /各自独立/);
  assert.deepEqual(fs.readdirSync(actual), []);
  installPlugin({ targetDir, dataDir: path.join(actual, 'ledger') });
  assert.equal(fs.existsSync(path.join(actual, 'plugin', 'plugin.json')), true);
});

test('CLI 缺少路径值时不写入模拟用户目录', (t) => {
  const root = sandbox(t);
  const env = { ...process.env, USERPROFILE: root, HOME: root };
  for (const args of [['--target'], ['--data-dir', ''], ['--target', '--data-dir', 'ledger']]) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', env });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /需要目录路径/);
  }
  assert.deepEqual(fs.readdirSync(root), []);
});

test('Windows 批处理原样传递含空格、感叹号和百分号的安装目标', { skip: process.platform !== 'win32' }, (t) => {
  const root = sandbox(t);
  const appData = path.join(root, 'appdata');
  const bin = path.join(appData, 'Antigravity', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'agy-node.cmd'), '@echo off\r\n"%TEST_NODE%" %*\r\nexit /b %errorlevel%\r\n');
  const expected = 'chosen ! A%INSTALL_R1_SAMPLE%';
  const env = { ...process.env, APPDATA: appData, HOME: root, USERPROFILE: root,
    TEST_NODE: process.execPath, INSTALL_R1_SAMPLE: 'changed', ELECTRON_RUN_AS_NODE: '' };
  // 通过变量传入实际字符，避免测试调用方在启动批处理前展开路径。
  env.INSTALL_R1_TARGET = expected;
  const command = '""' + path.join(repo, 'install.bat') + '" --no-pause --target "%INSTALL_R1_TARGET%" --data-dir "ledger""';
  const result = spawnSync(process.env.ComSpec, ['/d', '/v:off', '/s', '/c', command], {
    cwd: root, env, windowsVerbatimArguments: true, encoding: 'utf8', timeout: 15000,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.existsSync(path.join(root, expected, 'plugin.json')), true);
  assert.equal(fs.existsSync(path.join(root, 'ledger', 'state.json')), true);
});

test('默认 ~/.agy-memory 安装不在 hook 脚本首行硬编码路径，自定义 --data-dir 才条件注入', (t) => {
  const root = sandbox(t);
  const env = { ...process.env, HOME: root, USERPROFILE: root };
  delete env.AGY_MEMORY_HOME;

  const defaultTarget = path.join(root, 'plugin-default');
  const defaultRes = spawnSync(process.execPath, [cli, '--target', defaultTarget], {
    cwd: root,
    encoding: 'utf8',
    env,
  });
  assert.equal(defaultRes.status, 0, defaultRes.stderr);
  for (const hookName of ['hook-session-start.mjs', 'hook-pre-invocation.mjs', 'hook-stop.mjs']) {
    const hookContent = fs.readFileSync(path.join(defaultTarget, 'scripts', hookName), 'utf8');
    assert.equal(hookContent.includes('AGY_MEMORY_HOME ='), false, `${hookName} 不应硬编码默认路径`);
  }

  const customTarget = path.join(root, 'plugin-custom');
  const customData = path.join(root, 'custom-ledger');
  const customRes = spawnSync(process.execPath, [cli, '--target', customTarget, '--data-dir', customData], {
    cwd: root,
    encoding: 'utf8',
    env,
  });
  assert.equal(customRes.status, 0, customRes.stderr);
  const customHook = fs.readFileSync(path.join(customTarget, 'scripts', 'hook-session-start.mjs'), 'utf8');
  assert.match(customHook.split(/\r?\n/)[0], /^process\.env\.AGY_MEMORY_HOME = /);
  assert.equal(customHook.includes(JSON.stringify(customData)), true);
});

test('升级合并 MCP 和 Hook 自有键，命令行优先于已有绑定，默认沿用旧目录', t => {
  const root = sandbox(t);
  const home = path.join(root, 'profile');
  fs.mkdirSync(home);
  const targetDir = path.join(root, 'plugin');
  const dataDir = path.join(root, 'custom');
  installPlugin({ targetDir, dataDir });
  const mcp = path.join(targetDir, 'mcp_config.json');
  const hooks = path.join(targetDir, 'hooks.json');
  const read = f => JSON.parse(fs.readFileSync(f, 'utf8'));
  const config = read(mcp);
  const own = config.mcpServers['agy-memory'];
  own.env.TEST_OPT = 'keep';
  own.tools.custom = { eager: false };
  own.command = 'old-node';
  config.mcpServers.other = { command: 'other' };
  config.custom = true;
  fs.writeFileSync(mcp, JSON.stringify(config));
  fs.writeFileSync(hooks, JSON.stringify({ other: { Stop: ['keep'] }, 'agy-memory': { custom: ['keep'] } }));
  const run = (...args) => spawnSync(process.execPath, [cli, '--target', targetDir, ...args], {
    cwd: root, encoding: 'utf8', timeout: 10000, env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  assert.equal(run().status, 0);
  const merged = read(mcp);
  assert.equal(merged.custom, true);
  assert.deepEqual(merged.mcpServers.other, config.mcpServers.other);
  const updated = merged.mcpServers['agy-memory'];
  assert.equal(updated.env.AGY_MEMORY_HOME, dataDir);
  assert.equal(updated.env.TEST_OPT, 'keep');
  assert.deepEqual(updated.tools.custom, own.tools.custom);
  assert.equal(updated.tools.memory_remember.eager, true);
  assert.equal(updated.tools.memory_recall.eager, true);
  assert.notEqual(updated.command, 'old-node');
  assert.deepEqual(read(hooks).other, { Stop: ['keep'] });
  assert.deepEqual(read(hooks)['agy-memory'].custom, ['keep']);
  assert.ok(read(hooks)['agy-memory'].Stop[0].command.endsWith('scripts/hook-stop.mjs'));
  assert.equal(fs.existsSync(path.join(home, '.agy-memory')), false);
  const hook = path.join(targetDir, 'scripts', 'hook-stop.mjs');
  assert.ok(fs.readFileSync(hook, 'utf8').split('\n')[0].includes(JSON.stringify(dataDir)));
  const next = path.join(root, 'chosen');
  assert.equal(run('--data-dir', next).status, 0);
  assert.equal(read(mcp).mcpServers['agy-memory'].env.AGY_MEMORY_HOME, next);
  assert.ok(fs.readFileSync(hook, 'utf8').split('\n')[0].includes(JSON.stringify(next)));
});

test('安装目标配置损坏或旧绑定非法，写任何文件前停止', t => {
  const root = sandbox(t);
  const targetDir = path.join(root, 'plugin');
  const dataDir = path.join(root, 'ledger');
  installPlugin({ targetDir, dataDir });
  const file = path.join(targetDir, 'mcp_config.json');
  const hooks = path.join(targetDir, 'hooks.json');
  const readme = path.join(targetDir, 'README.md');
  fs.writeFileSync(readme, '手写稿');
  for (const binding of ['', null, 1, 'relative', readme]) {
    const raw = JSON.stringify({ mcpServers: { 'agy-memory': { env: { AGY_MEMORY_HOME: binding } } } });
    fs.writeFileSync(file, raw);
    assert.throws(() => installPlugin({ targetDir }), /AGY_MEMORY_HOME/);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
  }
  for (const name of [hooks, file]) {
    const before = fs.readFileSync(name);
    fs.writeFileSync(name, '{broken');
    assert.throws(() => installPlugin({ targetDir, dataDir }), /配置/);
    assert.equal(fs.readFileSync(name, 'utf8'), '{broken');
    fs.writeFileSync(name, before);
  }
  assert.equal(fs.readFileSync(readme, 'utf8'), '手写稿');
});
