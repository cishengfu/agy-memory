#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_DATA_GITIGNORE,
  atomicWriteFile,
  ensureStore,
  getDataDir,
  getDeviceId,
  readAllMemoriesWithStats,
} from '../lib/store.mjs';
import { formatLocalISO } from '../lib/workspace.mjs';

function runGit(dataDir, args) {
  return spawnSync('git', ['-C', dataDir, ...args], { encoding: 'utf8' });
}

function ensureGitSuccess(res, actionDesc) {
  if (res.status !== 0) {
    const errDetail = (res.stderr || res.stdout || '').trim() || `exit ${res.status}`;
    throw new Error(`${actionDesc}失败：${errDetail}`);
  }
  return (res.stdout || '').trim();
}

/**
 * 幂等补齐账本目录 .gitignore 中必须排除的本机专属项，保留用户自定义行。
 * @param {string} dataDir
 */
export function ensureDataGitignore(dataDir) {
  const giPath = path.join(dataDir, '.gitignore');
  const required = DEFAULT_DATA_GITIGNORE.split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (!fs.existsSync(giPath)) {
    atomicWriteFile(giPath, DEFAULT_DATA_GITIGNORE);
    return;
  }

  const raw = fs.readFileSync(giPath, 'utf8');
  const existing = raw.split(/\r?\n/).map((s) => s.trim());
  const missing = required.filter((item) => !existing.includes(item));
  if (missing.length > 0) {
    const base = raw.trimEnd();
    const next = (base ? `${base}\n${missing.join('\n')}` : missing.join('\n')) + '\n';
    atomicWriteFile(giPath, next);
  }
}

function ensureLocalGitIdentity(dataDir) {
  const nameRes = runGit(dataDir, ['config', '--get', 'user.name']);
  if (nameRes.status !== 0 || !String(nameRes.stdout || '').trim()) {
    ensureGitSuccess(runGit(dataDir, ['config', 'user.name', 'agy-memory']), '设置本地 git user.name');
  }
  const emailRes = runGit(dataDir, ['config', '--get', 'user.email']);
  if (emailRes.status !== 0 || !String(emailRes.stdout || '').trim()) {
    ensureGitSuccess(runGit(dataDir, ['config', 'user.email', 'agy-memory@local']), '设置本地 git user.email');
  }
}

function getUnmergedFiles(dataDir) {
  const gitDir = path.join(dataDir, '.git');
  const inProgress =
    fs.existsSync(path.join(gitDir, 'MERGE_HEAD')) ||
    fs.existsSync(path.join(gitDir, 'rebase-merge')) ||
    fs.existsSync(path.join(gitDir, 'rebase-apply'));

  const st = runGit(dataDir, ['status', '--porcelain']);
  const conflictFiles = (st.stdout || '')
    .split(/\r?\n/)
    .filter((line) => /^(UU|AA|DD|AU|UA|DU|UD)\s/.test(line))
    .map((line) => line.slice(3).trim());

  return { inProgress, conflictFiles };
}

function buildConflictHint(files) {
  const fileText = files.length > 0 ? files.join(', ') : '请查看 git status';
  return `检测到 Git 合并冲突（${fileText}），已安全中止自动覆盖。请手动检查冲突文件后依次执行：git add . && git rebase --continue（或执行 git rebase --abort 回退）。`;
}

/**
 * 初始化（或加固）账本目录的私有 Git 同步仓库。
 * @param {{ dataDir?: string, remoteUrl?: string, branch?: string }} [opts]
 */
export function initSyncRepo(opts = {}) {
  const dataDir = opts.dataDir ? path.resolve(opts.dataDir) : getDataDir();
  const branch = String(opts.branch || 'main').trim() || 'main';
  const remoteUrl = String(opts.remoteUrl || '').trim();

  fs.mkdirSync(dataDir, { recursive: true });

  const gitDir = path.join(dataDir, '.git');
  if (!fs.existsSync(gitDir)) {
    const initRes = runGit(dataDir, ['init', '-b', branch]);
    if (initRes.status !== 0) {
      ensureGitSuccess(runGit(dataDir, ['init']), '初始化 Git 仓库');
      ensureGitSuccess(runGit(dataDir, ['checkout', '-B', branch]), `切换分支 ${branch}`);
    }
  } else {
    // 若克隆的远端 HEAD 与目标分支不一致导致处于 unborn 状态，先在写模板前尝试检出远端分支
    const hasHead = runGit(dataDir, ['rev-parse', '--verify', 'HEAD']).status === 0;
    if (!hasHead) {
      const hasWorktreeFiles = fs.readdirSync(dataDir).some((f) => f !== '.git');
      const hasRemoteBranch =
        runGit(dataDir, ['rev-parse', '--verify', `origin/${branch}`]).status === 0;
      if (!hasWorktreeFiles && hasRemoteBranch) {
        ensureGitSuccess(
          runGit(dataDir, ['checkout', '-B', branch, `origin/${branch}`]),
          `对齐远端分支 origin/${branch}`
        );
      } else {
        ensureGitSuccess(runGit(dataDir, ['checkout', '-B', branch]), `切换分支 ${branch}`);
      }
    }
  }

  ensureStore(dataDir);
  const deviceId = getDeviceId(dataDir);
  ensureDataGitignore(dataDir);

  ensureLocalGitIdentity(dataDir);

  if (remoteUrl) {
    const existingRemote = runGit(dataDir, ['remote', 'get-url', 'origin']);
    if (existingRemote.status === 0) {
      ensureGitSuccess(runGit(dataDir, ['remote', 'set-url', 'origin', remoteUrl]), '更新 origin 远端');
    } else {
      ensureGitSuccess(runGit(dataDir, ['remote', 'add', 'origin', remoteUrl]), '添加 origin 远端');
    }
  }

  const headRes = runGit(dataDir, ['rev-parse', '--verify', 'HEAD']);
  let initialCommitted = false;
  if (headRes.status !== 0) {
    const porcelain = ensureGitSuccess(runGit(dataDir, ['status', '--porcelain']), '检查 Git 状态');
    if (porcelain) {
      ensureGitSuccess(runGit(dataDir, ['add', '-A']), '暂存初始账本');
      ensureGitSuccess(
        runGit(dataDir, ['commit', '-m', `chore(agy-memory): init ledger (${deviceId})`]),
        '提交初始账本'
      );
      initialCommitted = true;
    }
  }

  const originRes = runGit(dataDir, ['remote', 'get-url', 'origin']);
  return {
    ok: true,
    dataDir,
    deviceId,
    branch,
    remoteUrl: originRes.status === 0 ? originRes.stdout.trim() : '',
    initialCommitted,
  };
}

/**
 * 查看当前账本目录的同步状态。
 * @param {{ dataDir?: string }} [opts]
 */
export function getSyncStatus(opts = {}) {
  const dataDir = opts.dataDir ? path.resolve(opts.dataDir) : getDataDir();
  ensureStore(dataDir);
  const deviceId = getDeviceId(dataDir);
  const memStats = readAllMemoriesWithStats(dataDir);
  const initialized = fs.existsSync(path.join(dataDir, '.git'));

  if (!initialized) {
    return {
      ok: true,
      initialized: false,
      dataDir,
      deviceId,
      shardCount: memStats.shardCount,
      branch: '',
      remoteUrl: '',
      statusShort: '',
    };
  }

  const branchRes = runGit(dataDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const originRes = runGit(dataDir, ['remote', 'get-url', 'origin']);
  const stRes = runGit(dataDir, ['status', '-sb']);

  return {
    ok: true,
    initialized: true,
    dataDir,
    deviceId,
    shardCount: memStats.shardCount,
    branch: branchRes.status === 0 ? branchRes.stdout.trim() : '',
    remoteUrl: originRes.status === 0 ? originRes.stdout.trim() : '',
    statusShort: stRes.status === 0 ? stRes.stdout.trim() : '',
  };
}

/**
 * 执行一次双向同步：先本地提交 -> 再 fetch & pull --rebase -> 最后 push（不强推，遇冲突安全中止）。
 * @param {{ dataDir?: string, branch?: string, message?: string, push?: boolean }} [opts]
 */
export function syncRepo(opts = {}) {
  const dataDir = opts.dataDir ? path.resolve(opts.dataDir) : getDataDir();
  const branch = String(opts.branch || 'main').trim() || 'main';
  const shouldPush = opts.push !== false;

  if (!fs.existsSync(path.join(dataDir, '.git'))) {
    throw new Error('当前账本尚未初始化 Git 同步仓库，请先运行：node scripts/sync.mjs init [remoteUrl]');
  }

  ensureStore(dataDir);
  ensureDataGitignore(dataDir);
  const deviceId = getDeviceId(dataDir);
  ensureLocalGitIdentity(dataDir);

  const preCheck = getUnmergedFiles(dataDir);
  if (preCheck.inProgress || preCheck.conflictFiles.length > 0) {
    return {
      ok: false,
      conflict: true,
      files: preCheck.conflictFiles,
      hint: buildConflictHint(preCheck.conflictFiles),
    };
  }

  let committed = false;
  const porcelain = ensureGitSuccess(runGit(dataDir, ['status', '--porcelain']), '读取本地改动');
  if (porcelain) {
    ensureGitSuccess(runGit(dataDir, ['add', '-A']), '暂存本地记忆改动');
    const commitMsg =
      String(opts.message || '').trim() || `sync(${deviceId}): ${formatLocalISO(new Date())}`;
    ensureGitSuccess(runGit(dataDir, ['commit', '-m', commitMsg]), '提交本地记忆改动');
    committed = true;
  }

  const originRes = runGit(dataDir, ['remote', 'get-url', 'origin']);
  const remoteUrl = originRes.status === 0 ? originRes.stdout.trim() : '';
  let rebased = false;
  let pushed = false;

  if (remoteUrl) {
    ensureGitSuccess(runGit(dataDir, ['fetch', 'origin']), '拉取远端更新 (git fetch)');
    const remoteBranchExists =
      runGit(dataDir, ['rev-parse', '--verify', `origin/${branch}`]).status === 0;

    if (remoteBranchExists) {
      const localHeadExists = runGit(dataDir, ['rev-parse', '--verify', 'HEAD']).status === 0;
      if (localHeadExists) {
        const pullRes = runGit(dataDir, ['pull', '--rebase', 'origin', branch]);
        if (pullRes.status !== 0) {
          const afterCheck = getUnmergedFiles(dataDir);
          if (afterCheck.inProgress || afterCheck.conflictFiles.length > 0) {
            return {
              ok: false,
              conflict: true,
              files: afterCheck.conflictFiles,
              hint: buildConflictHint(afterCheck.conflictFiles),
            };
          }
          ensureGitSuccess(pullRes, `变基同步 origin/${branch}`);
        }
        rebased = true;
      } else {
        ensureGitSuccess(
          runGit(dataDir, ['checkout', '-B', branch, `origin/${branch}`]),
          `检出远端分支 ${branch}`
        );
      }
    }

    if (shouldPush) {
      ensureGitSuccess(
        runGit(dataDir, ['push', '-u', 'origin', `HEAD:${branch}`]),
        `推送至 origin/${branch}`
      );
      pushed = true;
    }
  }

  return {
    ok: true,
    conflict: false,
    dataDir,
    deviceId,
    branch,
    remoteUrl,
    committed,
    rebased,
    pushed,
  };
}

function parseCliArgs(argv) {
  const cmd = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'status';
  const positionals = [];
  const flags = {};

  for (let i = cmd === argv[0] ? 1 : 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--data-dir' && argv[i + 1]) {
      flags.dataDir = argv[++i];
    } else if (a === '--branch' && argv[i + 1]) {
      flags.branch = argv[++i];
    } else if (a === '--message' && argv[i + 1]) {
      flags.message = argv[++i];
    } else if (a === '--no-push') {
      flags.push = false;
    } else if (!a.startsWith('--')) {
      positionals.push(a);
    }
  }
  return { cmd, positionals, flags };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const { cmd, positionals, flags } = parseCliArgs(process.argv.slice(2));
    if (cmd === 'init') {
      const res = initSyncRepo({
        dataDir: flags.dataDir,
        remoteUrl: positionals[0],
        branch: flags.branch,
      });
      console.log(`已就绪同步仓库: ${res.dataDir} (deviceId=${res.deviceId}, branch=${res.branch})`);
      if (res.remoteUrl) console.log(`远端 origin: ${res.remoteUrl}`);
      else console.log('提示: 暂未绑定远端，后续可运行 sync.mjs init <私有仓库URL> 绑定。');
    } else if (cmd === 'status') {
      const st = getSyncStatus({ dataDir: flags.dataDir });
      console.log(
        `账本目录: ${st.dataDir}\n设备 ID: ${st.deviceId}｜记忆分片: ${st.shardCount} 个｜Git 已初始化: ${st.initialized ? '是' : '否'}`
      );
      if (st.initialized) {
        console.log(`分支: ${st.branch || '未知'}｜远端: ${st.remoteUrl || '未绑定'}\n${st.statusShort}`);
      }
    } else if (cmd === 'sync') {
      const res = syncRepo({
        dataDir: flags.dataDir,
        branch: flags.branch,
        message: flags.message,
        push: flags.push,
      });
      if (res.conflict) {
        console.error(res.hint);
        process.exit(2);
      }
      console.log(
        `同步完成 (device=${res.deviceId})｜本地提交: ${res.committed ? '是' : '无新改动'}｜远端拉取: ${res.rebased ? '是' : '跳过'}｜推送远端: ${res.pushed ? '是' : '未推送'}`
      );
    } else {
      console.error(`未知子命令：${cmd}（支持 init / status / sync）`);
      process.exit(1);
    }
  } catch (err) {
    console.error(`[agy-memory:sync] ${err?.message || err}`);
    process.exit(1);
  }
}
