import { redactFields } from './redact.mjs';
import { isEnvIncognito, listSessionPrivacy } from './session-privacy.mjs';
import {
  ensureStore,
  getDataDir,
  parseProjects,
  readAllMemoriesWithStats,
  readPreferences,
  readProjects,
  readSessions,
  stripTemplateNoise,
} from './store.mjs';
import { parseSearchQuery, scoreQueryMatch } from './text.mjs';
import { listTopics } from './topics.mjs';
import { formatLocalISO } from './workspace.mjs';

/**
 * 解析 preferences.md 列表条目为结构化对象数组。
 * @param {string} raw
 * @returns {Array<{ text: string, detail: string, updatedAt: string, raw: string }>}
 */
export function parsePreferencesList(raw) {
  const body = stripTemplateNoise(raw);
  if (!body) return [];

  const items = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('- ')) continue;
    let content = trimmed.slice(2).trim();
    let updatedAt = '';
    const dateMatch = content.match(/[（(]更新[：:]\s*([^)）]+)[)）]\s*$/);
    if (dateMatch) {
      updatedAt = dateMatch[1].trim();
      content = content.slice(0, dateMatch.index).trim();
    }
    const sepIdx = content.indexOf(' — ');
    const text = sepIdx >= 0 ? content.slice(0, sepIdx).trim() : content;
    const detail = sepIdx >= 0 ? content.slice(sepIdx + 3).trim() : '';
    items.push({ text, detail, updatedAt, raw: trimmed });
  }
  return items;
}

/**
 * 聚合跨工作区账本快照，供原生 MCP App 可视化记忆面板渲染使用。
 * @param {string} [dataDir]
 * @param {{
 *   workspace?: string,
 *   query?: string,
 *   category?: string,
 *   includeForgotten?: boolean,
 *   includeSuperseded?: boolean
 * }} [opts]
 */
export function buildDashboardSnapshot(dataDir = getDataDir(), opts = {}) {
  ensureStore(dataDir);
  const workspaceFilter = String(opts.workspace || '').trim();
  const wfLower = workspaceFilter.toLowerCase();
  const query = String(opts.query || '').trim();
  const categoryFilter = String(opts.category || '').trim().toLowerCase();
  const includeForgotten = Boolean(opts.includeForgotten);
  const includeSuperseded = Boolean(opts.includeSuperseded);
  const { terms, tokens: queryTokens } = parseSearchQuery(query);
  const hasQuery = terms.length > 0 || queryTokens.size > 0;

  const memStats = readAllMemoriesWithStats(dataDir);
  const allMemRows = memStats.rows;
  const allProjects = parseProjects(readProjects(dataDir));
  const allPreferences = parsePreferencesList(readPreferences(dataDir));
  const topicIndex = listTopics(dataDir);
  const allSessions = readSessions(dataDir);

  // 计算反向替代关系（若某条被其他未遗忘记录的 supersedes 指向，则记录 supersededBy）
  const supersededByMap = new Map();
  let forgottenCount = 0;
  for (const row of allMemRows) {
    if (row.forgotten) {
      forgottenCount += 1;
    } else if (row.supersedes && row.id) {
      supersededByMap.set(row.supersedes, row.id);
    }
  }

  let supersededCount = 0;
  let activeMemoryCount = 0;
  const enrichedMemories = allMemRows.map((row, idx) => {
    const supersededBy = supersededByMap.get(row.id) || '';
    if (!row.forgotten) {
      if (supersededBy) supersededCount += 1;
      else activeMemoryCount += 1;
    }
    return {
      idx,
      id: row.id || '',
      ts: row.ts || '',
      deviceId: row.deviceId || '',
      workspace: row.workspace || 'global',
      category: row.category || 'lesson',
      summary: row.summary || '',
      detail: row.detail || '',
      tags: Array.isArray(row.tags) ? row.tags : [],
      supersedes: row.supersedes || '',
      supersededBy,
      forgotten: Boolean(row.forgotten),
      forgottenAt: row.forgottenAt || '',
      forgottenReason: row.forgottenReason || '',
    };
  });

  // 汇总全部去重工作区列表
  const wsSet = new Set();
  for (const p of allProjects) {
    if (p.workspace) wsSet.add(p.workspace);
  }
  for (const m of enrichedMemories) {
    if (m.workspace) wsSet.add(m.workspace);
  }
  for (const t of topicIndex.topics) {
    for (const w of t.workspaces) {
      if (w) wsSet.add(w);
    }
  }
  for (const s of allSessions) {
    if (s.workspace) wsSet.add(s.workspace);
  }
  const workspaces = Array.from(wsSet).sort((a, b) => a.localeCompare(b, 'zh-CN'));

  // 过滤记忆流并按时间倒序
  let memories = enrichedMemories.filter((m) => {
    if (!includeForgotten && m.forgotten) return false;
    if (!includeSuperseded && m.supersededBy) return false;
    if (wfLower && m.workspace.toLowerCase() !== wfLower) return false;
    if (categoryFilter && m.category.toLowerCase() !== categoryFilter) return false;
    if (hasQuery) {
      const hay = [m.id, m.workspace, m.category, m.summary, m.detail, ...(m.tags || [])].join(' ');
      if (scoreQueryMatch(hay, terms, queryTokens, m.tags || []) <= 0) return false;
    }
    return true;
  });
  memories = memories
    .sort((a, b) => {
      const ta = Date.parse(a.ts || '') || 0;
      const tb = Date.parse(b.ts || '') || 0;
      if (tb !== ta) return tb - ta;
      return b.idx - a.idx;
    })
    .map(({ idx: _idx, ...rest }) => rest);

  // 过滤项目地图
  const projects = allProjects
    .filter((p) => {
      if (wfLower && p.workspace.toLowerCase() !== wfLower) return false;
      if (hasQuery) {
        const hay = [p.workspace, p.summary, p.detail, p.workspacePath].join(' ');
        if (scoreQueryMatch(hay, terms, queryTokens) <= 0) return false;
      }
      return true;
    })
    .map((p) => ({
      workspace: p.workspace,
      summary: p.summary,
      detail: p.detail,
      workspacePath: p.workspacePath,
      updatedAt: p.updatedAt,
    }));

  // 过滤偏好列表
  const preferences = allPreferences.filter((pref) => {
    if (!hasQuery) return true;
    return scoreQueryMatch([pref.text, pref.detail].join(' '), terms, queryTokens) > 0;
  });

  // 过滤跨区主题页并补全双链解析信息
  const topics = topicIndex.topics
    .filter((t) => {
      if (wfLower) {
        const matchWs =
          t.workspaces.some((w) => w.toLowerCase() === wfLower) ||
          t.body.toLowerCase().includes(wfLower);
        if (!matchWs) return false;
      }
      if (hasQuery) {
        const hay = [t.title, ...t.aliases, ...t.workspaces, t.body].join(' ');
        if (scoreQueryMatch(hay, terms, queryTokens, [t.title, ...t.aliases]) <= 0) return false;
      }
      return true;
    })
    .map((t) => ({
      slug: t.slug,
      title: t.title,
      aliases: t.aliases,
      workspaces: t.workspaces,
      pin: t.pin,
      updated: t.updated,
      body: t.body,
      parseError: t.parseError,
      inLinks: t.inLinks
        .map((slug) => topicIndex.bySlug.get(slug))
        .filter(Boolean)
        .map((src) => ({ slug: src.slug, title: src.title })),
      outLinks: t.outLinks.map((l) => {
        const target = topicIndex.bySlug.get(l.slug) || topicIndex.aliasMap.get(l.slug);
        return {
          raw: l.raw,
          slug: l.slug,
          exists: Boolean(target),
          title: target?.title || l.raw,
        };
      }),
    }));

  // 过滤会话索引（最多 50 条）
  const sessions = allSessions
    .filter((s) => {
      if (wfLower && (s.workspace || '').toLowerCase() !== wfLower) return false;
      if (hasQuery) {
        const hay = [s.workspace, s.conversationId, s.lastUserInput].join(' ');
        if (scoreQueryMatch(hay, terms, queryTokens) <= 0) return false;
      }
      return true;
    })
    .slice(0, 50)
    .map((s) => ({
      conversationId: s.conversationId || '',
      workspace: s.workspace || 'global',
      workspacePath: s.workspacePath || '',
      startedAt: s.startedAt || '',
      updatedAt: s.updatedAt || '',
      turns: Number(s.turns || 1),
      lastUserInput: s.lastUserInput || '',
    }));

  const privacySessions = listSessionPrivacy(dataDir);
  const envIncognito = isEnvIncognito();

  return redactFields({
    generatedAt: formatLocalISO(new Date()),
    dataDir,
    envIncognito,
    privacySessions,
    stats: {
      projectCount: allProjects.length,
      activeMemoryCount,
      totalMemoryCount: allMemRows.length,
      forgottenCount,
      supersededCount,
      badMemoryLines: memStats.badLines,
      shardCount: memStats.shardCount,
      topicCount: topicIndex.topics.length,
      sessionCount: allSessions.length,
      preferenceCount: allPreferences.length,
    },
    workspaces,
    projects,
    preferences,
    memories,
    topics,
    sessions,
  });
}