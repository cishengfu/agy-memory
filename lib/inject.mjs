import {
  ensureStore,
  getActiveMemories,
  getDataDir,
  parseProjects,
  readPreferences,
  readProjects,
  readSessions,
  stripTemplateNoise,
} from './store.mjs';
import { detectWorkspace, formatShortDate } from './workspace.mjs';

/**
 * 安全截断单行文本，保留可读尾部省略号。
 * @param {string} text
 * @param {number} maxLen
 * @returns {string}
 */
function clipInline(text, maxLen) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean || maxLen <= 0) return '';
  const chars = Array.from(clean);
  if (chars.length <= maxLen) return clean;
  if (maxLen <= 3) return chars.slice(0, maxLen).join('');
  return `${chars.slice(0, maxLen - 3).join('').trimEnd()}...`;
}

/**
 * 在预算内截断多行文本（尽量按完整行截断）。
 * @param {string} text
 * @param {number} maxLen
 * @returns {string}
 */
function clipBlock(text, maxLen) {
  if (!text || maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  if (maxLen <= 20) return text.slice(0, maxLen);

  const slice = text.slice(0, maxLen - 18);
  const lastNewline = slice.lastIndexOf('\n');
  const cut = lastNewline > maxLen * 0.4 ? slice.slice(0, lastNewline) : slice;
  return `${cut.trimEnd()}\n...（已截断）`;
}

/**
 * 将 projects.md 解析为极薄单行路标列表：当前工作区置顶，其余按更新时间倒序，细节留待 memory_recall。
 * @param {string} rawProjects
 * @param {string} currentWorkspaceName
 * @param {{ maxSummaryLen?: number }} [opts]
 * @returns {string}
 */
export function formatProjectRoadmapLines(rawProjects, currentWorkspaceName, opts = {}) {
  const maxSummaryLen = Number(opts.maxSummaryLen) > 0 ? Number(opts.maxSummaryLen) : 95;
  const items = parseProjects(rawProjects);
  if (items.length === 0) return '';

  const parseTs = (raw) => {
    if (!raw) return 0;
    const ms = Date.parse(String(raw).trim().replace(' ', 'T'));
    return Number.isFinite(ms) ? ms : 0;
  };

  const sorted = [...items].sort((a, b) => {
    const aIsCur = a.workspace === currentWorkspaceName ? 1 : 0;
    const bIsCur = b.workspace === currentWorkspaceName ? 1 : 0;
    if (aIsCur !== bIsCur) return bIsCur - aIsCur;
    return parseTs(b.updatedAt) - parseTs(a.updatedAt);
  });

  return sorted
    .map((p) => {
      const scopeTag =
        p.workspace === currentWorkspaceName ? `本区:${p.workspace}` : `其他工作区:${p.workspace}`;
      const shortSummary = clipInline(p.summary || '（暂无现状描述）', maxSummaryLen);
      const dateMatch = String(p.updatedAt || '').match(/\d{4}-(\d{2}-\d{2})/);
      const dateTag = dateMatch ? `（更新:${dateMatch[1]}）` : '';
      return `- [${scopeTag}] ${shortSummary}${dateTag}`;
    })
    .join('\n');
}

/**
 * 按本区优先挑选活跃记忆条目并格式化为单行摘要列表。
 * @param {Array<object>} activeMemories
 * @param {string} currentWorkspaceName
 * @param {{ totalLimit?: number, sameLimit?: number, otherLimit?: number, maxSummaryLen?: number }} [opts]
 * @returns {string}
 */
function formatMemoryDigestLines(activeMemories, currentWorkspaceName, opts = {}) {
  if (!activeMemories.length) return '';
  const totalLimit = Number(opts.totalLimit) > 0 ? Number(opts.totalLimit) : 8;
  const sameLimit = Number(opts.sameLimit) > 0 ? Number(opts.sameLimit) : 4;
  const otherLimit = Number(opts.otherLimit) > 0 ? Number(opts.otherLimit) : 4;
  const maxSummaryLen = Number(opts.maxSummaryLen) > 0 ? Number(opts.maxSummaryLen) : 120;

  const sameWs = activeMemories.filter((m) => m.workspace === currentWorkspaceName);
  const otherWs = activeMemories.filter((m) => m.workspace !== currentWorkspaceName);
  const picked = [...sameWs.slice(0, sameLimit), ...otherWs.slice(0, otherLimit)];

  if (picked.length < totalLimit) {
    const seen = new Set(picked.map((m) => m.id));
    for (const m of activeMemories) {
      if (picked.length >= totalLimit) break;
      if (!seen.has(m.id)) {
        picked.push(m);
        seen.add(m.id);
      }
    }
  }

  return picked
    .map((m) => {
      const dateStr = formatShortDate(m.ts);
      const scopeTag =
        m.workspace === currentWorkspaceName ? `本区:${m.workspace}` : `其他工作区:${m.workspace}`;
      const shortSummary = clipInline(m.summary, maxSummaryLen);
      return `- [${dateStr}][${scopeTag}][${m.category}] ${shortSummary} (id:${m.id})`;
    })
    .join('\n');
}

/**
 * 生成首次启用时的极简引导提示（仅首次会话注入一次，不打扰后续对话）。
 * @returns {string}
 */
export function buildOnboardingNotice() {
  return [
    '这是用户安装「随身哈基米 · AGY Memory」后的首次启用会话（本提示仅出现一次）。请在本次回复末尾用 3–4 行自然友好地向用户说明：',
    '1. 个人记忆账本已独立保存在 `~/.agy-memory/`（与插件代码分离，更新或重装插件不丢数据）；',
    '2. 跨设备同步与备份建议：多机同步推荐把 `~/.agy-memory/` 接入私有 Git 仓库（保留完整变更历史、避免网盘并发冲突），大容量云盘（如 Google Drive）适合用于定时打包冷备份；',
    '3. 以上仅为默认参考方案——如果用户有更习惯的同步或备份方式，随时说明即可按需调整或协助配置。',
  ].join('\n');
}

/**
 * 生成 SessionStart 一次性注入文本，严控篇幅并强制标注工作区防串台边界。
 * 若全部账本尚无任何有效内容且未开启首次引导，返回空字符串以避免无效注入。
 *
 * @param {string} [dataDir]
 * @param {{ conversationId?: string, workspacePaths?: string[], cwd?: string, maxChars?: number, includeOnboarding?: boolean }} [input]
 * @returns {string}
 */
export function buildSessionStartContext(dataDir = getDataDir(), input = {}) {
  ensureStore(dataDir);
  const maxChars = Number(input.maxChars) > 0 ? Number(input.maxChars) : 3200;
  const includeOnboarding = Boolean(input.includeOnboarding);
  const currentWs = detectWorkspace({
    workspacePaths: input.workspacePaths,
    cwd: input.cwd,
  });

  const prefBody = stripTemplateNoise(readPreferences(dataDir));
  const projLines = formatProjectRoadmapLines(readProjects(dataDir), currentWs.name, {
    maxSummaryLen: 95,
  });
  const activeMemories = getActiveMemories(dataDir);
  const sessions = readSessions(dataDir).filter(
    (s) => s.conversationId && s.conversationId !== input.conversationId
  );

  if (!includeOnboarding && !prefBody && !projLines && activeMemories.length === 0 && sessions.length === 0) {
    return '';
  }

  const header = [
    `[AGY-Memory 跨工作区轻量记忆 | 当前工作区：${currentWs.name}]`,
    '边界提醒：以下带 [其他工作区] 的项目路标、经验与会话索引仅作跨区参考，切勿当作当前工作区的代码事实或擅自改动其他工作区文件。需要项目细节、历史原话或更多条目时请调用 `memory_recall`。',
  ].join('\n');

  const sections = [header];
  let used = header.length;

  const tryAppendSection = (title, body, minReserve = 120) => {
    if (!body) return;
    const remain = maxChars - used - 2;
    if (remain < minReserve) return;
    const block = `### ${title}\n${body}`;
    const clipped = clipBlock(block, remain);
    if (clipped) {
      sections.push(clipped);
      used += clipped.length + 2;
    }
  };

  if (includeOnboarding) {
    tryAppendSection('首次启用引导（仅提示一次）', buildOnboardingNotice(), 100);
  }

  if (prefBody) {
    tryAppendSection('长期协作偏好', clipBlock(prefBody, 700), 80);
  }

  if (projLines) {
    tryAppendSection('跨工作区项目地图（路标索引，详情按需 memory_recall）', clipBlock(projLines, 1100), 100);
  }

  if (activeMemories.length > 0) {
    const memText = formatMemoryDigestLines(activeMemories, currentWs.name, {
      totalLimit: 8,
      sameLimit: 4,
      otherLimit: 4,
      maxSummaryLen: 120,
    });
    tryAppendSection('近期高价值经验与决定', memText, 100);
  }

  if (sessions.length > 0) {
    const sessLines = sessions.slice(0, 5).map((s) => {
      const dateStr = formatShortDate(s.updatedAt);
      const wsTag = s.workspace === currentWs.name ? `本区:${s.workspace}` : `其他工作区:${s.workspace}`;
      const snippet = s.lastUserInput ? ` — ${s.lastUserInput}` : '';
      return `- [${dateStr}][${wsTag}] id:${s.conversationId.slice(0, 8)} (${s.turns || 1}轮)${snippet}`;
    });
    tryAppendSection('最近跨工作区会话索引', sessLines.join('\n'), 80);
  }

  return sections.join('\n\n').slice(0, maxChars);
}

/**
 * 生成 /compact 上下文压缩后的更薄重注文本（默认 ≤ 1800 字符，不含引导与冗长会话表）。
 * @param {string} [dataDir]
 * @param {{ conversationId?: string, workspacePaths?: string[], cwd?: string, maxChars?: number }} [input]
 * @returns {string}
 */
export function buildCompactReinjectContext(dataDir = getDataDir(), input = {}) {
  ensureStore(dataDir);
  const maxChars = Number(input.maxChars) > 0 ? Number(input.maxChars) : 1800;
  const currentWs = detectWorkspace({
    workspacePaths: input.workspacePaths,
    cwd: input.cwd,
  });

  const prefBody = stripTemplateNoise(readPreferences(dataDir));
  const projLines = formatProjectRoadmapLines(readProjects(dataDir), currentWs.name, {
    maxSummaryLen: 75,
  });
  const activeMemories = getActiveMemories(dataDir);

  if (!prefBody && !projLines && activeMemories.length === 0) {
    return '';
  }

  const header = [
    `[AGY-Memory 压缩后记忆重注 | 当前工作区：${currentWs.name}]`,
    '会话刚经历上下文压缩，以下为你重新锚定核心偏好、项目路标与近期要点；带 [其他工作区] 仅作参考，切勿当作当前工作区事实，如需细节请调用 `memory_recall`。',
  ].join('\n');

  const sections = [header];
  let used = header.length;

  const tryAppendSection = (title, body, minReserve = 80) => {
    if (!body) return;
    const remain = maxChars - used - 2;
    if (remain < minReserve) return;
    const block = `### ${title}\n${body}`;
    const clipped = clipBlock(block, remain);
    if (clipped) {
      sections.push(clipped);
      used += clipped.length + 2;
    }
  };

  if (prefBody) {
    tryAppendSection('长期协作偏好', clipBlock(prefBody, 500), 80);
  }

  if (projLines) {
    tryAppendSection('跨工作区项目地图（路标）', clipBlock(projLines, 600), 80);
  }

  if (activeMemories.length > 0) {
    const memText = formatMemoryDigestLines(activeMemories, currentWs.name, {
      totalLimit: 6,
      sameLimit: 3,
      otherLimit: 3,
      maxSummaryLen: 100,
    });
    tryAppendSection('近期高价值经验与决定', memText, 80);
  }

  return sections.join('\n\n').slice(0, maxChars);
}
