#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_DATA_GITIGNORE, atomicWriteFile, ensureStore, getDataDir, getDeviceId,
  readAllMemoriesWithStats, withFileLock,
} from '../lib/store.mjs';
import { checkedPath, ordinaryFile } from '../lib/fs-safe.mjs';
import { detectForkConflicts } from '../lib/audit.mjs';
import { detectSystemProxyEnv } from '../lib/cloud.mjs';
import { redactFields, redactText } from '../lib/redact.mjs';
import { formatLocalISO } from '../lib/workspace.mjs';

function hasExplicitGitProxy(dir, env) {
  if (
    env.HTTPS_PROXY || env.HTTP_PROXY || env.https_proxy || env.http_proxy ||
    env.ALL_PROXY || env.all_proxy
  ) {
    return true;
  }
  const probe = spawnSync('git', ['-C', dir, 'config', '--get-regexp', '^http\\.(?:.*\\.)?proxy$'], {
    encoding: 'utf8',
    env,
    timeout: 3000,
  });
  return probe.status === 0 && Boolean((probe.stdout || '').trim());
}

function runGit(dir, args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' };
  for (const k of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']) delete env[k];
  const config = ['-c', 'core.hooksPath=/dev/null', '-c', 'rebase.updateRefs=false',
    '-c', 'rebase.autoStash=false'];
  const options = { encoding: 'utf8', env };
  if (args[0] === 'fetch' || args[0] === 'push') {
    if (!hasExplicitGitProxy(dir, env)) {
      Object.assign(env, detectSystemProxyEnv(env));
    }
    const configured = Number(env.AGY_MEMORY_GIT_NETWORK_TIMEOUT_MS);
    const timeout = Number.isSafeInteger(configured) && configured > 0 && configured <= 2147483647
      ? configured : 120000;
    // Backups can proceed even if a remote transport descendant outlives Git.
    // Unattended network steps do not consume stdin or return command output.
    Object.assign(options, { timeout, killSignal: 'SIGKILL', stdio: 'ignore' });
    config.push('-c', 'http.lowSpeedLimit=1', '-c',
      'http.lowSpeedTime=' + Math.min(30, Math.ceil(timeout / 1000)));
  }
  return spawnSync('git', ['-C', dir, ...config, ...args], options);
}

function git(dir, args, action) {
  const result = runGit(dir, args);
  if (result.error?.code === 'ETIMEDOUT') throw new Error(action + '超时；远端状态待下次同步核对');
  if (result.status !== 0) throw new Error(action + '失败（Git ' + (result.status ?? '无法运行') + '）');
  return result.stdout;
}

function isSafeRemote(value) {
  const forInspection = value.replace(/^ssh:\/\/[\w.-]+@/i, 'ssh://');
  if (redactText(forInspection) !== forInspection) return false;
  if (/^[\s-]|[\x00-\x1f\x7f?#]|::/.test(value)) return false;
  if (value.includes('://')) {
    try {
      const u = new URL(value);
      return ['https:', 'http:', 'ssh:', 'git:', 'file:'].includes(u.protocol) &&
        !u.password && (!u.username || u.protocol === 'ssh:') &&
        !/[\\]/.test(value) && !u.search && !u.hash;
    } catch { return false; }
  }
  // Git also accepts local paths and scp-style SSH addresses.
  if (/^[A-Za-z]:[\\/]/.test(value) || /^[./~\\]/.test(value)) return true;
  return !value.includes('@') || /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^@]+$/.test(value);
}

function validatedRemote(value) {
  if (!isSafeRemote(value)) throw new Error('远端地址不安全；请使用无内嵌凭据的地址及 Git 凭据管理器或 SSH');
  return value;
}

function remoteInfo(dir, strict) {
  const list = git(dir, ['remote'], '读取远端配置').trim().split(/\r?\n/);
  if (!list.includes('origin')) return '';
  const urls = ['url', 'pushurl'].flatMap((key) => {
    const cfg = runGit(dir, ['config', '--null', '--get-all', 'remote.origin.' + key]);
    if (cfg.status !== 0 && cfg.status !== 1) throw new Error('读取远端配置失败');
    return (cfg.stdout || '').split('\0').filter(Boolean);
  });
  for (const push of [false, true]) {
    const value = git(dir, ['remote', 'get-url', '--all', ...(push ? ['--push'] : []), 'origin'], '读取远端地址').trim();
    urls.push(...value.split(/\r?\n/));
  }
  if (urls.some((url) => !isSafeRemote(url))) {
    if (strict) throw new Error('配置中含有不安全的远端地址；请先更新 origin 地址及推送地址');
    return '[已隐藏不安全的远端地址]';
  }
  return redactText(git(dir, ['remote', 'get-url', 'origin'], '读取远端地址').trim());
}

function isLedgerFile(name) {
  return ['.gitignore', 'preferences.md', 'projects.md', 'memories.jsonl'].includes(name) ||
    /^memories\/[^/]+\.jsonl$/.test(name) || /^topics\/[^/]+\.md$/.test(name);
}

function privateGitPath(name) {
  return name.split('/').some((part) =>
    /^(?:state\.json|device\.json|sessions\.jsonl|session-privacy\.json|\.agy-backup-owner|\.agy-memory\.lock.*|\.env(?:\..*)?|\.git(?:attributes|modules))$/i.test(part) ||
    /\.(?:tmp|log|bak)$/i.test(part));
}

function checkTree(dir, ref) {
  const entries = git(dir, ['ls-tree', '-r', '-z', ref], '检查账本提交').split('\0').filter(Boolean);
  const names = new Set();
  for (const entry of entries) {
    const tab = entry.indexOf('\t');
    const name = entry.slice(tab + 1);
    if (!/^100(?:644|755) blob /.test(entry.slice(0, tab)) || privateGitPath(name)) {
      throw new Error('提交含设备私有项、Git 控制文件或链接；已中止同步');
    }
    ordinaryFile(checkedPath(dir, name));
    names.add(name);
  }
  return names;
}

function checkRepo(dir) {
  const meta = checkedPath(dir, '.git');
  const stat = fs.lstatSync(meta, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory()) throw new Error('需要账本目录本身的独立 Git 仓库');
  for (const name of ['config', 'index', 'HEAD', 'packed-refs', 'FETCH_HEAD', 'ORIG_HEAD']) {
    ordinaryFile(checkedPath(meta, name));
  }
  if (fs.existsSync(checkedPath(meta, 'commondir'))) throw new Error('账本必须使用独立 Git 元数据');
  const top = git(dir, ['rev-parse', '--show-toplevel'], '核对工作区').trim();
  if (path.relative(dir, top) !== '') throw new Error('Git 工作区与账本目录不一致');
  return true;
}

function validateBranch(dir, branch) {
  if (redactText(branch) !== branch || branch.startsWith('-') || runGit(dir, ['check-ref-format', 'refs/heads/' + branch]).status !== 0) {
    throw new Error('分支名称无效');
  }
}

export function ensureDataGitignore(dataDir) {
  const file = ordinaryFile(checkedPath(dataDir, '.gitignore'));
  const required = DEFAULT_DATA_GITIGNORE.trimEnd().split(/\r?\n/);
  const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const lines = raw.split(/\r?\n/);
  const missing = required.filter((name) => !lines.includes(name));
  if (missing.length) atomicWriteFile(file, [raw.trimEnd(), ...missing].filter(Boolean).join('\n') + '\n');
}

function ensureIdentity(dir) {
  for (const [key, value] of [['user.name', 'agy-memory'], ['user.email', 'agy-memory@local']]) {
    if (!runGit(dir, ['config', '--get', key]).stdout?.trim()) git(dir, ['config', '--local', key, value], '设置提交身份');
  }
}

function listLedgerPaths(dir) {
  const names = git(dir, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], '检查账本索引')
    .split('\0').filter(Boolean);
  const allowed = [...new Set(names.filter(isLedgerFile))];
  for (const name of allowed) ordinaryFile(checkedPath(dir, name));
  return allowed;
}

function stageCommit(dir, message) {
  const tracked = git(dir, ['ls-files', '--cached', '-z'], '读取账本索引').split('\0').filter(Boolean);
  if (tracked.some(privateGitPath)) throw new Error('索引中存在本机私有文件；请先检查 Git 跟踪项');
  // Preserve unrelated, explicitly tracked content in existing private repos.
  // Never turn a user's pending manual staging into part of an automatic commit.
  const staged = git(dir, ['diff', '--cached', '--name-only', '-z'], '检查已暂存文件').split('\0').filter(Boolean);
  if (staged.some((name) => !isLedgerFile(name))) throw new Error('暂存区有非账本改动；请先完成手动提交');
  const paths = listLedgerPaths(dir);
  // Use fixed directory/file pathspecs rather than expanding a large ledger into argv.
  const roots = [...new Set(paths.map((name) => name.split('/')[0]))];
  if (roots.length) git(dir, ['add', '-A', '--', ...roots.flatMap((name) =>
    name === 'memories' ? [':(glob)memories/*.jsonl'] : name === 'topics' ? [':(glob)topics/*.md'] : [name])], '暂存账本');
  const changes = runGit(dir, ['diff', '--cached', '--quiet']);
  if (changes.status === 0) return false;
  if (changes.status !== 1) throw new Error('检查暂存区失败');
  git(dir, ['commit', '-m', message], '提交本地账本');
  return true;
}

function existingConflict(dir) {
  const files = git(dir, ['diff', '--name-only', '--diff-filter=U', '-z'], '检查冲突').split('\0').filter(Boolean);
  return files.length || ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']
    .some((name) => fs.existsSync(checkedPath(dir, '.git', name))) ? {
      ok: false, conflict: true, files: files.map(redactText), hint: '本地仓库已有未完成的 Git 操作；请先处理现有操作。',
    } : null;
}

export function initSyncRepo(opts = {}) {
  const dataDir = checkedPath(opts.dataDir || getDataDir());
  const branch = String(opts.branch || 'main').trim() || 'main';
  const url = validatedRemote(String(opts.remoteUrl || '').trim());
  fs.mkdirSync(dataDir, { recursive: true });
  withFileLock(dataDir, () => {
    validateBranch(dataDir, branch);
    if (!checkRepo(dataDir)) {
      git(dataDir, ['init'], '初始化 Git 仓库');
    }
    if (!checkRepo(dataDir)) throw new Error('未能建立独立 Git 仓库');
    const hasHead = runGit(dataDir, ['rev-parse', '--verify', 'HEAD']).status === 0;
    if (!hasHead) {
      const desired = 'refs/heads/' + branch;
      if (runGit(dataDir, ['rev-parse', '--verify', desired]).status === 0) throw new Error('目标分支已存在，请先手动检出');
      const remoteRef = 'refs/remotes/origin/' + branch;
      const empty = fs.readdirSync(dataDir).every((n) => n === '.git' || n.startsWith('.agy-memory.lock'));
      git(dataDir, ['symbolic-ref', 'HEAD', desired], '指定初始分支');
      if (empty && runGit(dataDir, ['rev-parse', '--verify', remoteRef]).status === 0) {
        checkTree(dataDir, remoteRef);
        git(dataDir, ['checkout', '--no-overwrite-ignore', '-B', branch, remoteRef], '检出空账本的远端分支');
      }
    }
    if (url) {
      const exists = git(dataDir, ['remote'], '读取远端配置').trim().split(/\r?\n/).includes('origin');
      git(dataDir, exists ? ['remote', 'set-url', 'origin', url] : ['remote', 'add', 'origin', url], '配置远端');
    }
    remoteInfo(dataDir, true);
    ensureIdentity(dataDir);
  });
  ensureStore(dataDir);
  const deviceId = getDeviceId(dataDir);
  return withFileLock(dataDir, () => {
    ensureDataGitignore(dataDir);
    const initialCommitted = runGit(dataDir, ['rev-parse', '--verify', 'HEAD']).status !== 0 &&
      stageCommit(dataDir, 'chore(agy-memory): init ledger (' + deviceId + ')');
    return { ok: true, dataDir, deviceId, branch, remoteUrl: remoteInfo(dataDir, true), initialCommitted };
  });
}

export function getSyncStatus(opts = {}) {
  const dataDir = checkedPath(opts.dataDir || getDataDir());
  const initialized = checkRepo(dataDir);
  ensureStore(dataDir);
  const deviceId = getDeviceId(dataDir);
  const { shardCount } = readAllMemoriesWithStats(dataDir);
  const branchResult = initialized ? runGit(dataDir, ['rev-parse', '--abbrev-ref', 'HEAD']) : null;
  const branch = branchResult?.status === 0 ? redactText(branchResult.stdout.trim()) : '';
  const remoteUrl = initialized ? remoteInfo(dataDir, false) : '';
  const statusShort = initialized ? redactText(git(dataDir, ['status', '-sb'], '读取状态').trim()) : '';
  return { ok: true, initialized, dataDir, deviceId, shardCount, branch, remoteUrl, statusShort };
}

function preserveRows(dir, preview) {
  const shards = fs.existsSync(checkedPath(dir, 'memories'))
    ? fs.readdirSync(checkedPath(dir, 'memories')).filter((n) => n.endsWith('.jsonl')).map((n) => 'memories/' + n) : [];
  for (const name of ['memories.jsonl', ...shards]) {
    const current = ordinaryFile(checkedPath(dir, name));
    if (!fs.existsSync(current)) continue;
    const candidate = ordinaryFile(checkedPath(preview, name));
    const original = fs.readFileSync(current, 'utf8').split(/\r?\n/).filter(Boolean);
    if (!original.length) continue;
    const next = fs.existsSync(candidate) ? fs.readFileSync(candidate, 'utf8').split(/\r?\n/) : [];
    let i = 0;
    for (const row of next) if (i < original.length && row === original[i]) i++;
    if (i !== original.length) throw new Error('远端版本会移除或改写已有分片记录；本地账本已保留');
  }
}

function integrate(dir, local, remote, branch) {
  const localNames = checkTree(dir, local);
  checkTree(dir, remote);
  const scratch = fs.mkdtempSync(path.join(checkedPath(os.tmpdir()), 'agy-rebase-'));
  const preview = path.join(scratch, 'ledger');
  try {
    git(dir, ['worktree', 'add', '--detach', preview, local], '建立隔离工作区');
    const result = runGit(preview, ['rebase', remote]);
    if (result.status !== 0) {
      const files = git(preview, ['diff', '--name-only', '--diff-filter=U', '-z'], '读取冲突路径').split('\0').filter(Boolean);
      if (!files.length) throw new Error('隔离变基失败；本地账本已保留');
      return { ok: false, conflict: true, files: files.map(redactText), hint: '本地改动已提交，冲突发生在隔离副本。请另建副本处理分支冲突，再重新同步。' };
    }
    const candidate = git(preview, ['rev-parse', 'HEAD'], '读取候选提交').trim();
    withFileLock(dir, () => {
      if (git(dir, ['rev-parse', 'HEAD'], '核对本地提交').trim() !== local ||
          git(dir, ['symbolic-ref', '--short', 'HEAD'], '核对本地分支').trim() !== branch ||
          git(dir, ['status', '--porcelain', '--', 'preferences.md', 'projects.md', 'memories.jsonl',
            'memories', 'topics', '.gitignore'], '核对发布前工作区').trim()) {
        throw new Error('同步期间账本有新改动；本地内容已保留，请重试');
      }
      const candidateNames = checkTree(dir, candidate);
      for (const name of candidateNames) {
        if (!localNames.has(name) && fs.existsSync(checkedPath(dir, name))) {
          throw new Error('远端新增文件与本机未跟踪文件重名；本地内容已保留');
        }
      }
      preserveRows(dir, preview);
      git(dir, ['reset', '--keep', candidate], '发布已核验的账本');
    });
    return { candidate };
  } finally {
    // This is a unique, operation-owned empty parent. Git removes the worktree itself.
    runGit(dir, ['worktree', 'remove', '--force', preview]);
    try { fs.rmdirSync(scratch); } catch {}
  }
}

function checkOutgoingHistory(dir, head, upstream) {
  // The first push publishes the whole reachable history. Subsequent checks only
  // inspect commits the fetched destination has not already received.
  const range = upstream ? [head, '^' + upstream] : [head];
  const log = ['log', '--full-history', '-m', '-1', '--format=%H'];
  const localOnly = ['state.json', 'sessions.jsonl', 'session-privacy.json', 'device.json', 'backup.log', 'debug.log',
    '.agy-backup-owner', '.agy-memory.lock', '*.tmp', '*.bak'];
  const withPrivate = git(dir, [...log, '--diff-filter=ACMRT', ...range, '--', ...localOnly], '检查待推送历史');
  if (withPrivate.trim()) throw new Error('待推送历史中存在本机私有文件，请先处理本地历史');
  // Limit content inspection to observable Git HTTP authentication syntax.
  // POSIX ERE is used by Git; skip already-redacted bracketed placeholders.
  const auth = 'https?://([^][/?#@[:space:]]+@|[^[:space:]]*[?&](access_token|token|password)=[a-zA-Z0-9_%.-]+)';
  const ledger = ['memories.jsonl', 'preferences.md', 'projects.md', 'memories', 'topics'];
  const withUrl = git(dir, [...log, '-i', '-G' + auth, ...range, '--', ...ledger], '检查账本历史中的认证地址');
  const message = git(dir, [...log, '-i', '--extended-regexp', '--grep=' + auth, ...range], '检查提交说明');
  if (withUrl.trim() || message.trim()) throw new Error('待推送历史中含有 HTTP 认证地址，请先处理本地历史');
}

export function syncRepo(opts = {}) {
  const dataDir = checkedPath(opts.dataDir || getDataDir());
  const branch = String(opts.branch || 'main').trim() || 'main';
  if (!checkRepo(dataDir)) throw new Error('当前账本尚未初始化独立 Git 同步仓库');
  validateBranch(dataDir, branch);
  const conflict = existingConflict(dataDir);
  if (conflict) return conflict;
  const remoteUrl = remoteInfo(dataDir, true);
  ensureStore(dataDir);
  const deviceId = getDeviceId(dataDir);
  const snapshot = withFileLock(dataDir, () => {
    if (git(dataDir, ['symbolic-ref', '--short', 'HEAD'], '读取分支').trim() !== branch) throw new Error('当前分支与同步目标不一致');
    ensureDataGitignore(dataDir);
    ensureIdentity(dataDir);
    const committed = stageCommit(dataDir, redactText(String(opts.message || '').trim()) || 'sync(' + deviceId + '): ' + formatLocalISO(new Date()));
    const head = git(dataDir, ['rev-parse', '--verify', 'HEAD'], '读取本地提交').trim();
    checkTree(dataDir, head);
    return { committed, head };
  });
  let candidate = snapshot.head;
  let rebased = false;
  let pushed = false;
  if (remoteUrl) {
    git(dataDir, ['fetch', '--no-tags', '--no-recurse-submodules', '--prune', 'origin',
      '+refs/heads/*:refs/remotes/origin/*'], '拉取远端更新');
    const remote = runGit(dataDir, ['rev-parse', '--verify', 'refs/remotes/origin/' + branch]);
    if (remote.status === 0 && remote.stdout.trim() !== snapshot.head) {
      const merge = integrate(dataDir, snapshot.head, remote.stdout.trim(), branch);
      if (merge.conflict) return merge;
      candidate = merge.candidate;
      rebased = true;
    } else if (remote.status === 0) rebased = true;
    if (opts.push !== false) {
      checkOutgoingHistory(dataDir, candidate, remote.status === 0 ? remote.stdout.trim() : '');
      git(dataDir, ['push', 'origin', candidate + ':refs/heads/' + branch], '推送远端');
      runGit(dataDir, ['branch', '--set-upstream-to', 'origin/' + branch, branch]);
      pushed = true;
    }
  }
  let forkWarnings = [];
  if (rebased) {
    try {
      forkWarnings = redactFields(detectForkConflicts(dataDir));
    } catch {
      forkWarnings = [];
    }
  }
  return { ok: true, conflict: false, dataDir, deviceId, branch, remoteUrl, committed: snapshot.committed, rebased, pushed, forkWarnings };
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
      if (Array.isArray(res.forkWarnings) && res.forkWarnings.length > 0) {
        const brief = res.forkWarnings
          .map((fw) => {
            const heads = (fw.branches || []).map((b) => b.headId).join(', ') || (fw.newIds || []).join(', ');
            return `基线 ${fw.baselineId || fw.oldId} -> 分支头 [${heads}]`;
          })
          .join('；');
        console.log(
          `⚠️ 合并后检测到 ${res.forkWarnings.length} 处更正链分叉（${redactText(brief)}），请运行 memory_audit 查看详情并裁决。`
        );
      }
    } else {
      console.error(`未知子命令（支持 init / status / sync）`);
      process.exit(1);
    }
  } catch (err) {
    console.error(`[agy-memory:sync] ${redactText(err?.message || err)}`);
    process.exit(1);
  }
}