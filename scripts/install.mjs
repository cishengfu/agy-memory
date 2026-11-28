import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile, ensureStore } from '../lib/store.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 解析 CLI 参数中的 --target 和 --data-dir。
 * @param {string[]} argv
 */
function parseArgs(argv) {
  let targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-memory');
  let dataDir = path.join(os.homedir(), '.agy-memory');

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--target' && argv[i + 1]) {
      targetDir = path.resolve(argv[++i]);
    } else if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = path.resolve(argv[++i]);
    }
  }
  return { targetDir, dataDir };
}

/**
 * 复制单个文件到目标路径（自动建目录）。
 * @param {string} src
 * @param {string} dst
 */
function copyFileEnsure(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

/**
 * 递归复制目录。
 * @param {string} srcDir
 * @param {string} dstDir
 */
function copyDirRecursive(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else {
      copyFileEnsure(srcPath, dstPath);
    }
  }
}

/**
 * 生成 Windows/Unix 下均能稳定执行的 hook 命令。
 * 当 node 路径含空格时加上双引号，配合相对脚本路径避免 Windows cmd /c 剥离首尾双引号的坑。
 * @param {string} execPath
 * @param {string} relativeScript
 * @returns {string}
 */
export function formatHookCommand(execPath, relativeScript) {
  const quotedNode = /\s/.test(execPath) ? `"${execPath}"` : execPath;
  return `${quotedNode} ${relativeScript}`;
}

/**
 * 将 agy-memory 安装到指定插件目录并初始化记忆账本目录。
 * @param {{ targetDir?: string, dataDir?: string }} [opts]
 */
export function installPlugin(opts = {}) {
  const targetDir = opts.targetDir || path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-memory');
  const dataDir = opts.dataDir || path.join(os.homedir(), '.agy-memory');

  fs.mkdirSync(targetDir, { recursive: true });

  // 1. 复制插件清单、说明、规则与库代码
  copyFileEnsure(path.join(REPO_ROOT, 'plugin.json'), path.join(targetDir, 'plugin.json'));
  copyFileEnsure(path.join(REPO_ROOT, 'README.md'), path.join(targetDir, 'README.md'));
  copyFileEnsure(path.join(REPO_ROOT, 'rules', 'AGENTS.md'), path.join(targetDir, 'rules', 'AGENTS.md'));
  copyDirRecursive(path.join(REPO_ROOT, 'lib'), path.join(targetDir, 'lib'));
  if (fs.existsSync(path.join(REPO_ROOT, 'assets'))) {
    copyDirRecursive(path.join(REPO_ROOT, 'assets'), path.join(targetDir, 'assets'));
  }
  if (fs.existsSync(path.join(REPO_ROOT, 'ui', 'dashboard.html'))) {
    copyFileEnsure(
      path.join(REPO_ROOT, 'ui', 'dashboard.html'),
      path.join(targetDir, 'ui', 'dashboard.html')
    );
  }

  for (const scriptName of [
    'hook-session-start.mjs',
    'hook-pre-invocation.mjs',
    'hook-stop.mjs',
    'mcp-server.mjs',
    'sync.mjs',
    'backup.mjs',
    'auto-backup.mjs',
  ]) {
    copyFileEnsure(
      path.join(REPO_ROOT, 'scripts', scriptName),
      path.join(targetDir, 'scripts', scriptName)
    );
  }

  // 2. 生成已解析本机绝对路径的 mcp_config.json
  const mcpServerPath = path.join(targetDir, 'scripts', 'mcp-server.mjs');
  const mcpConfig = {
    mcpServers: {
      'agy-memory': {
        command: process.execPath,
        args: [mcpServerPath],
        env: {
          AGY_MEMORY_HOME: dataDir,
        },
        tools: {
          memory_remember: { eager: true },
          memory_recall: { eager: true },
          memory_forget: { eager: true },
          memory_audit: { eager: true },
          memory_topic: { eager: true },
          memory_dashboard: { eager: true },
        },
      },
    },
  };
  atomicWriteFile(path.join(targetDir, 'mcp_config.json'), JSON.stringify(mcpConfig, null, 2) + '\n');

  // 3. 生成指向本机 Node 可执行文件的 hooks.json
  const hooksConfig = {
    'agy-memory': {
      SessionStart: [
        {
          type: 'command',
          command: formatHookCommand(process.execPath, 'scripts/hook-session-start.mjs'),
          timeout: 10,
        },
      ],
      PreInvocation: [
        {
          type: 'command',
          command: formatHookCommand(process.execPath, 'scripts/hook-pre-invocation.mjs'),
          timeout: 10,
        },
      ],
      Stop: [
        {
          type: 'command',
          command: formatHookCommand(process.execPath, 'scripts/hook-stop.mjs'),
          timeout: 10,
        },
      ],
    },
  };
  atomicWriteFile(path.join(targetDir, 'hooks.json'), JSON.stringify(hooksConfig, null, 2) + '\n');

  // 4. 幂等初始化独立记忆目录（绝不覆盖已有数据）
  ensureStore(dataDir);

  return { targetDir, dataDir, mcpServerPath };
}

// 仅作为主脚本直接执行时输出结果
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { targetDir, dataDir } = parseArgs(process.argv.slice(2));
  const res = installPlugin({ targetDir, dataDir });
  console.log(`已安装 agy-memory 插件到: ${res.targetDir}`);
  console.log(`个人记忆账本目录已就绪（未覆盖已有文件）: ${res.dataDir}`);
  console.log('可在 Antigravity 面板的 Customizations 中启用/管理，或新开会话直接体验。');
}
