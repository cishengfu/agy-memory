import {
  ensureStore,
  getActiveMemories,
  getDataDir,
  readPreferences,
  readProjects,
  readSessions,
  stripTemplateNoise,
} from './store.mjs';
import { detectWorkspace, formatShortDate } from './workspace.mjs';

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
  const projBody = stripTemplateNoise(readProjects(dataDir));
  const activeMemories = getActiveMemories(dataDir);
  const sessions = readSessions(dataDir).filter(
    (s) => s.conversationId && s.conversationId !== input.conversationId
  );

  if (!includeOnboarding && !prefBody && !projBody && activeMemories.length === 0 && sessions.length === 0) {
    return '';
  }

  const header = [
    `[AGY-Memory 跨工作区轻量记忆 | 当前工作区：${currentWs.name}]`,
    '边界提醒：以下带 [其他工作区] 的项目地图、经验与会话索引仅作跨区参考，切勿当作当前工作区的代码事实或擅自改动其他工作区文件。需要深翻某段历史对话或更多条目时请调用 `memory_recall`。',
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

  if (projBody) {
    tryAppendSection('跨工作区项目地图', clipBlock(projBody, 1100), 100);
  }

  if (activeMemories.length > 0) {
    // 当前工作区优先展示，其次展示其他工作区最新条目，合计最多 8 条
    const sameWs = activeMemories.filter((m) => m.workspace === currentWs.name);
    const otherWs = activeMemories.filter((m) => m.workspace !== currentWs.name);
    const picked = [...sameWs.slice(0, 4), ...otherWs.slice(0, 4)];
    if (picked.length < 8) {
      const seen = new Set(picked.map((m) => m.id));
      for (const m of activeMemories) {
        if (picked.length >= 8) break;
        if (!seen.has(m.id)) {
          picked.push(m);
          seen.add(m.id);
        }
      }
    }

    const memLines = picked.map((m) => {
      const dateStr = formatShortDate(m.ts);
      const scopeTag = m.workspace === currentWs.name ? `本区:${m.workspace}` : `其他工作区:${m.workspace}`;
      return `- [${dateStr}][${scopeTag}][${m.category}] ${m.summary} (id:${m.id})`;
    });
    tryAppendSection('近期高价值经验与决定', memLines.join('\n'), 100);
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
