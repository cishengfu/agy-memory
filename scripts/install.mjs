import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactText } from '../lib/redact.mjs';
import { checkedPath, ordinaryFile } from '../lib/fs-safe.mjs';
import { atomicWriteFile, ensureStore } from '../lib/store.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 解析 CLI 参数中的 --target 和 --data-dir。
 * @param {string[]} argv
 */
function parseArgs(argv) {
  let targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-memory');
  let dataDir;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg !== '--target' && arg !== '--data-dir') continue;
    const value = argv[++i];
    if (!value?.trim() || value.startsWith('--')) throw new Error(arg + ' 需要目录路径');
    if (arg === '--target') targetDir = checkedPath(value);
    else dataDir = checkedPath(value);
  }
  return { targetDir, dataDir };
}

function overlaps(a, b) {
  const rel = path.relative(a, b);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

// 安装前目录可能尚不存在；先解析已有祖先，以便识别 Junction 下的同一位置。
function physicalPath(dir) {
  if (fs.existsSync(dir)) return fs.realpathSync.native(dir);
  const parent = path.dirname(dir);
  if (parent === dir) throw new Error('安装路径所在的根目录不可访问');
  return path.join(physicalPath(parent), path.basename(dir));
}

function isDefaultDataDir(dataDir) {
  const actual = physicalPath(dataDir);
  const expected = physicalPath(path.join(os.homedir(), '.agy-memory'));
  return process.platform === 'win32'
    ? actual.toLowerCase() === expected.toLowerCase()
    : actual === expected;
}

function collectInstallFiles() {
  const files = ['plugin.json', 'README.md', 'rules/AGENTS.md'];
  const visit = (rel) => {
    const dir = checkedPath(REPO_ROOT, rel);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const name = rel + '/' + entry.name;
      if (entry.isDirectory()) visit(name);
      else if (entry.isFile()) files.push(name);
      else throw new Error('插件源目录含有链接或特殊文件');
    }
  };
  visit('lib');
  if (fs.existsSync(checkedPath(REPO_ROOT, 'assets'))) visit('assets');
  if (fs.existsSync(checkedPath(REPO_ROOT, 'skills'))) visit('skills');
  if (fs.existsSync(checkedPath(REPO_ROOT, 'ui', 'dashboard.html'))) files.push('ui/dashboard.html');
  for (const name of ['hook-session-start', 'hook-pre-invocation', 'hook-stop', 'mcp-server',
    'sync', 'backup', 'auto-backup', 'maintain', 'l3-backfill']) files.push('scripts/' + name + '.mjs');
  return files;
}

/**
 * 生成 Windows/Unix 下均能稳定执行的 hook 命令。
 * 当 node 路径含空格时加上双引号，配合相对脚本路径避免 Windows cmd /c 剥离首尾双引号的坑。
 * @param {string} execPath
 * @param {string} relativeScript
 * @returns {string}
 */
export function formatHookCommand(execPath, relativeScript) {
  function shellArgument(value) {
    if (/^[\w.:/\\-]+$/.test(value)) return value;
    if (process.platform === 'win32') {
      if (/[%!"\r\n]/.test(value)) throw new Error('Hook 命令路径含宿主命令行无法可靠表示的字符');
      return '"' + value + '"';
    }
    return "'" + value.replaceAll("'", "'\\''") + "'";
  }
  return shellArgument(execPath) + ' ' + shellArgument(relativeScript);
}

/**
 * 解析当前 Node 运行时（兼容普通 node 与 Antigravity 内置 agy-node）。
 * 当 ELECTRON_RUN_AS_NODE=1 时，process.execPath 为 Antigravity.exe：
 * - MCP 配置需附带 ELECTRON_RUN_AS_NODE=1；
 * - Hook 命令改用 agy-node.cmd（或 agy-node），避免拉起桌面窗口。
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [execPath]
 */
export function resolveNodeRuntime(env = process.env, execPath = process.execPath) {
  if (env?.ELECTRON_RUN_AS_NODE !== '1') {
    return { mcpCommand: execPath, mcpEnvExtra: {}, hookExecPath: execPath };
  }
  let hookExecPath = 'agy-node';
  if (process.platform === 'win32') {
    const appData = env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const candidate = path.join(appData, 'Antigravity', 'bin', 'agy-node.cmd');
    const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (stat && !stat.isSymbolicLink() && stat.isFile()) {
      hookExecPath = candidate;
    }
  }
  return {
    mcpCommand: execPath,
    mcpEnvExtra: { ELECTRON_RUN_AS_NODE: '1' },
    hookExecPath,
  };
}

function readConfig(targetDir, name) {
  const file = ordinaryFile(checkedPath(targetDir, name));
  if (!fs.existsSync(file)) return {};
  let config;
  try { config = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch {}
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`${name} 无法解析为配置对象，请先修复，已保留原文件`);
  }
  return config;
}

function resolveDataDir(explicit, previous) {
  if (explicit !== undefined) return checkedPath(explicit);
  if (previous === undefined) return checkedPath(path.join(os.homedir(), '.agy-memory'));
  const invalid = new Error('旧 AGY_MEMORY_HOME 绑定无效，请检查配置或显式传入 --data-dir');
  if (typeof previous !== 'string' || !path.isAbsolute(previous) || previous.trim() !== previous ||
      previous === path.parse(previous).root) throw invalid;
  let dir;
  try {
    dir = checkedPath(previous);
    if (dir === path.parse(dir).root || (fs.existsSync(dir) && !fs.statSync(dir).isDirectory())) throw invalid;
  } catch { throw invalid; }
  return dir;
}

/**
 * 将 agy-memory 安装到指定插件目录并初始化记忆账本目录。
 * @param {{ targetDir?: string, dataDir?: string }} [opts]
 */
export function installPlugin(opts = {}) {
  const targetDir = checkedPath(opts.targetDir || path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-memory'));
  if (fs.existsSync(targetDir) && fs.readdirSync(targetDir).length > 0) {
    const manifest = ordinaryFile(checkedPath(targetDir, 'plugin.json'));
    let plugin;
    try { plugin = JSON.parse(fs.readFileSync(manifest, 'utf8')); } catch {}
    if (plugin?.name !== 'agy-memory') throw new Error('非空目标没有本插件的安装清单');
  }

  const previous = readConfig(targetDir, 'mcp_config.json');
  const hooks = readConfig(targetDir, 'hooks.json');
  const servers = previous.mcpServers;
  const own = servers?.['agy-memory'];
  for (const section of [servers, own, own?.env, own?.tools, hooks['agy-memory']]) {
    if (section !== undefined && (!section || typeof section !== 'object' || Array.isArray(section))) {
      throw new Error('MCP 或 Hook 配置格式无效，请先修复，已保留原文件');
    }
  }
  const dataDir = resolveDataDir(opts.dataDir, own?.env?.AGY_MEMORY_HOME);
  const [source, target, data] = [REPO_ROOT, targetDir, dataDir].map(physicalPath);
  for (const [a, b] of [[target, data], [source, target], [source, data]]) {
    if (overlaps(a, b) || overlaps(b, a)) throw new Error('插件源、安装目标及记忆账本目录必须各自独立');
  }

  // Preflight every destination before publishing the first file.
  const files = collectInstallFiles();
  const plan = files.map((name) => {
    const source = checkedPath(REPO_ROOT, name);
    if (!fs.lstatSync(source).isFile()) throw new Error('插件源文件类型不正确');
    return { name, source, target: ordinaryFile(checkedPath(targetDir, name)) };
  });

  ensureStore(dataDir);
  const useDefaultDataDir = isDefaultDataDir(dataDir);
  for (const { name, source, target } of plan) {
    const content = fs.readFileSync(source);
    if (name.startsWith('scripts/hook-') && !useDefaultDataDir) {
      // 仅在使用自定义数据目录时显式注入数据目录，默认 ~/.agy-memory 保持零硬编码以便跨机移植。
      atomicWriteFile(
        target,
        'process.env.AGY_MEMORY_HOME = ' + JSON.stringify(dataDir) + ';\n' + content.toString('utf8')
      );
    } else {
      atomicWriteFile(target, content);
    }
  }

  // 2. 生成已解析本机绝对路径的 mcp_config.json
  const runtime = resolveNodeRuntime();
  const mcpServerPath = path.join(targetDir, 'scripts', 'mcp-server.mjs');
  const mcpConfig = {
    ...previous,
    mcpServers: {
      ...servers,
      'agy-memory': {
        ...own,
        command: runtime.mcpCommand,
        args: [mcpServerPath],
        env: {
          ...own?.env,
          ELECTRON_RUN_AS_NODE: undefined,
          AGY_MEMORY_HOME: dataDir,
          ...runtime.mcpEnvExtra,
        },
        tools: {
          ...own?.tools,
          memory_remember: { eager: true },
          memory_recall: { eager: true },
          memory_forget: { eager: false },
          memory_audit: { eager: false },
          memory_dream: { eager: false },
          memory_topic: { eager: false },
          memory_privacy: { eager: false },
          memory_dashboard: { eager: false },
        },
      },
    },
  };
  atomicWriteFile(path.join(targetDir, 'mcp_config.json'), JSON.stringify(mcpConfig, null, 2) + '\n');

  // 3. 生成指向本机 Node 可执行文件的 hooks.json
  const hooksConfig = {
    ...hooks,
    'agy-memory': {
      ...hooks['agy-memory'],
      SessionStart: [
        {
          type: 'command',
          command: formatHookCommand(runtime.hookExecPath, 'scripts/hook-session-start.mjs'),
          timeout: 10,
        },
      ],
      PreInvocation: [
        {
          type: 'command',
          command: formatHookCommand(runtime.hookExecPath, 'scripts/hook-pre-invocation.mjs'),
          timeout: 10,
        },
      ],
      Stop: [
        {
          type: 'command',
          command: formatHookCommand(runtime.hookExecPath, 'scripts/hook-stop.mjs'),
          timeout: 10,
        },
      ],
    },
  };
  atomicWriteFile(path.join(targetDir, 'hooks.json'), JSON.stringify(hooksConfig, null, 2) + '\n');

  return { targetDir, dataDir, mcpServerPath };
}

// 仅作为主脚本直接执行时输出结果
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const { targetDir, dataDir } = parseArgs(process.argv.slice(2));
    const res = installPlugin({ targetDir, dataDir });
    console.log('已安装 agy-memory 插件到: ' + redactText(res.targetDir));
    console.log('个人记忆账本目录已就绪: ' + redactText(res.dataDir));
    console.log('可在 Antigravity 面板的 Customizations 中启用/管理，或新开会话直接体验。');
  } catch (error) {
    console.error('[agy-memory:install] ' + redactText(error.message));
    process.exitCode = 1;
  }
}
